import type { Database } from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { consumeStoreServiceProof } from './replay.js';
import { revokeStoreSession } from './revocation.js';
import { parseStoreObject, storeUuid, verifyStoreCustomerProof, verifyStoreServiceProof } from './service-proof.js';
import type { StoreProofTrust } from './service-proof.js';
import { readPickupEstimate, StoreQuoteError } from './quote.js';
import type { QuotePriceSource } from './quote.js';
import { createStoreQuote } from './quote-store.js';
import { acceptStoreOrder, cancelStoreOrder, lookupStoreOrder, lookupStoreOrderV2, readIntake, resolveStoreOrderV2, storeOrderReceiptV2 } from './order-link.js';
import { exact, isUuid } from '../stock/schema.js';
import { redeemStoreMemberInvite } from './member-link.js';

export const STORE_REVOCATION_PATH = '/internal/store/v1/session-revocations';
export const STORE_QUOTE_PATH = '/internal/store/v1/quotes';
export const STORE_ORDER_PATH = '/internal/store/v1/order-links';
export const STORE_ORDER_PATH_V2 = '/internal/store/v2/order-links';
export const STORE_CANCEL_PATH = STORE_ORDER_PATH + '/cancel';
export const STORE_LOOKUP_PATH = STORE_ORDER_PATH + '/:requestId';
export const STORE_MEMBER_PATH = '/internal/store/v1/member-links/redeem';
export type StorePairOptions = StoreProofTrust & Readonly<{
  quote?: Readonly<{ customerTrust: StoreProofTrust; price: QuotePriceSource }>;
  orderActorId?: string;
  memberEnabled?: boolean;
}>;

function authorize(db: Database, pinned: StoreProofTrust, path: string, request: FastifyRequest,
  reply: FastifyReply, customerTrust?: StoreProofTrust, method: 'GET' | 'POST' = 'POST') {
  const reject = (status: number, error: string) => { void reply.code(status).send({ error }); return null; };
  const raw = request.raw;
  const names = raw.rawHeaders.filter((_value, index) => index % 2 === 0).map(name => name.toLowerCase());
  const auth = request.headers.authorization;
  const customerToken = request.headers['x-smfb-customer-proof'];
  const body = method === 'GET' ? Buffer.alloc(0) : request.body;
  if (raw.url !== path || raw.method !== method || !Buffer.isBuffer(body)
    || (method === 'GET' && (request.headers['transfer-encoding'] !== undefined ||
      (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')))
    || (!customerTrust && names.includes('x-smfb-customer-proof'))) return reject(400, 'INVALID_ENVELOPE');
  if (names.filter(name => name === 'authorization').length !== 1
    || typeof auth !== 'string' || !/^Bearer [A-Za-z0-9_.-]+$/.test(auth)) return reject(401, 'INVALID_PROOF');
  let service, customer;
  try {
    const bytes = { method: raw.method, path: raw.url, body };
    const now = Math.floor(Date.now() / 1000);
    service = verifyStoreServiceProof(auth.slice(7), pinned, bytes, now);
    if (customerTrust) {
      if (names.filter(name => name === 'x-smfb-customer-proof').length !== 1 || typeof customerToken !== 'string') {
        return reject(401, 'INVALID_PROOF');
      }
      customer = verifyStoreCustomerProof(customerToken, customerTrust, bytes, now, service);
    }
  } catch { return reject(401, 'INVALID_PROOF'); }
  try {
    if (!consumeStoreServiceProof(db, service)) return reject(401, 'INVALID_PROOF');
  } catch { return reject(503, 'AUTHORITY_UNAVAILABLE'); }
  try { return { service, customer, input: method === 'POST' ? parseStoreObject(body) : null }; }
  catch { return reject(400, 'INVALID_ENVELOPE'); }
}

export function installStorePair(api: FastifyInstance, db: Database, trust: StorePairOptions, tenantId: string, locationId: string): void {
  const { quote, orderActorId, memberEnabled, ...service } = trust;
  const pinned = Object.freeze(service);
  const customerTrust = quote && Object.freeze({ ...quote.customerTrust });
  const price = quote?.price;
  if (pinned.tenantId !== tenantId || !pinned.storefrontId) throw new Error('INVALID_STORE_PAIR_SCOPE');
  if (customerTrust && (customerTrust.tenantId !== pinned.tenantId || customerTrust.storefrontId !== pinned.storefrontId
    || typeof price !== 'function')) throw new Error('INVALID_STORE_PAIR_SCOPE');
  if (orderActorId !== undefined && (!customerTrust || !orderActorId.trim() || orderActorId.length > 128)) throw new Error('INVALID_STORE_PAIR_SCOPE');
  void api.register(async scoped => {
    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scoped.post(STORE_REVOCATION_PATH, { bodyLimit: 2048, config: { storePairSigned: true } }, (request, reply) => {
      const auth = authorize(db, pinned, STORE_REVOCATION_PATH, request, reply);
      if (!auth) return reply;
      const { input, service } = auth;
      if (!input) return reply.code(400).send({ error: 'INVALID_ENVELOPE' });
      const { schemaVersion, revocationId, sessionId, epoch } = input;
      if (schemaVersion !== 1 || epoch !== 1 || Object.keys(input).length !== 4
        || typeof revocationId !== 'string' || !storeUuid.test(revocationId)
        || typeof sessionId !== 'string' || !storeUuid.test(sessionId)) {
        return reply.code(400).send({ error: 'INVALID_ENVELOPE' });
      }
      const command = { revocationId: revocationId.toLowerCase(), sessionId: sessionId.toLowerCase(), epoch } as const;
      let status;
      try { status = revokeStoreSession(db, service, command); }
      catch { return reply.code(503).send({ error: 'AUTHORITY_UNAVAILABLE' }); }
      if (status === 409) return reply.code(409).send({ error: 'CHANGED_INTENT' });
      return reply.code(status).send({ schemaVersion, ...command, state: 'revoked' });
    });
    if (customerTrust && orderActorId) {
      const options = { config: { storePairSigned: true } };
      const authority = Object.freeze({ actorId: orderActorId, locationId });
      const respond = (reply: FastifyReply, work: () => ReturnType<typeof resolveStoreOrderV2>, v2Customer?: Parameters<typeof lookupStoreOrder>[1]) => {
        try {
          const outcome = work();
          if ('rejection' in outcome) return reply.code(outcome.status).send(outcome.rejection);
          if ('receipt' in outcome) return reply.code(outcome.status).send(v2Customer ? storeOrderReceiptV2(db, v2Customer, outcome.receipt) : outcome.receipt);
          const errors = { 401: 'INVALID_PROOF', 404: 'NOT_FOUND', 409: 'CHANGED_INTENT' } as const;
          return reply.code(outcome.status).send({ error: errors[outcome.status] });
        } catch { return reply.code(503).send({ error: 'AUTHORITY_UNAVAILABLE' }); }
      };
      for (const basePath of [STORE_ORDER_PATH, STORE_ORDER_PATH_V2]) {
        const v2 = basePath !== STORE_ORDER_PATH;
        scoped.post(basePath, options, (request, reply) => {
          const auth = authorize(db, pinned, basePath, request, reply, customerTrust);
          if (!auth?.customer) return reply;
          const command = readIntake(auth.input);
          if (!command) return reply.code(400).send({ error: 'INVALID_ENVELOPE' });
          return respond(reply, () => (v2 ? resolveStoreOrderV2 : acceptStoreOrder)(db, auth.customer!, command, authority), v2 ? auth.customer : undefined);
        });
        scoped.post(basePath + '/cancel', options, (request, reply) => {
          const auth = authorize(db, pinned, basePath + '/cancel', request, reply, customerTrust);
          if (!auth?.customer) return reply;
          const input = auth.input;
          if (!exact(input, ['schemaVersion','requestId']) || input.schemaVersion !== 1 || !isUuid(input.requestId)) {
            return reply.code(400).send({ error: 'INVALID_ENVELOPE' });
          }
          const id = input.requestId;
          return respond(reply, () => cancelStoreOrder(db, auth.customer!, id), v2 ? auth.customer : undefined);
        });
        scoped.get<{ Params: { requestId: string } }>(basePath + '/:requestId', { ...options, exposeHeadRoute: false }, (request, reply) => {
          const id = request.params.requestId;
          if (!isUuid(id)) return reply.code(404).send({ error: 'NOT_FOUND' });
          const auth = authorize(db, pinned, basePath + '/' + id, request, reply, customerTrust, 'GET');
          if (!auth?.customer) return reply;
          return respond(reply, () => (v2 ? lookupStoreOrderV2 : lookupStoreOrder)(db, auth.customer!, id), v2 ? auth.customer : undefined);
        });
      }
    }
    if (customerTrust && price) scoped.post(STORE_QUOTE_PATH, { config: { storePairSigned: true } }, (request, reply) => {
      const auth = authorize(db, pinned, STORE_QUOTE_PATH, request, reply, customerTrust);
      if (!auth?.customer) return reply;
      try {
        const outcome = createStoreQuote(db, auth.customer, readPickupEstimate(auth.input), price);
        if ('quote' in outcome) return reply.code(outcome.status).send(outcome.quote);
        const errors = { 401: 'INVALID_PROOF', 404: 'NOT_FOUND', 409: 'CHANGED_INTENT' } as const;
        return reply.code(outcome.status).send({ error: errors[outcome.status] });
      } catch (error) {
        const code = error instanceof StoreQuoteError ? error.code : 'AUTHORITY_UNAVAILABLE';
        const statuses = { INVALID_ENVELOPE: 400, UNSUPPORTED_ESTIMATE_SCOPE: 422, OFFER_UNAVAILABLE: 404,
          AUTHORITY_UNAVAILABLE: 503 } as const;
        return reply.code(statuses[code]).send({ error: code });
      }
    });
    if (customerTrust && memberEnabled === true) scoped.post(STORE_MEMBER_PATH,
      { bodyLimit: 8192, config: { storePairSigned: true } }, (request, reply) => {
        const auth = authorize(db, pinned, STORE_MEMBER_PATH, request, reply, customerTrust);
        if (!auth?.customer) return reply;
        const input = auth.input;
        if (!exact(input, ['schemaVersion','inviteProof']) || input.schemaVersion !== 1 ||
          typeof input.inviteProof !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(input.inviteProof)) {
          return reply.code(400).send({ error: 'INVALID_ENVELOPE' });
        }
        try {
          const outcome = redeemStoreMemberInvite(db, auth.customer, input.inviteProof);
          if ('receipt' in outcome) return reply.code(outcome.status).send(outcome.receipt);
          return reply.code(outcome.status).send({ error: outcome.status === 404 ? 'NOT_FOUND' : 'INVALID_PROOF' });
        } catch { return reply.code(503).send({ error: 'AUTHORITY_UNAVAILABLE' }); }
      });
  });
}
