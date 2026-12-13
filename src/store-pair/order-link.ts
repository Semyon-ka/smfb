import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { transaction } from '../database/transaction.js';
import { orderCommands } from '../orders/store.js';
import { executeCommandInWriter } from '../platform/commands.js';
import { exact, isUuid } from '../stock/schema.js';
import { isStoreSessionRevoked } from './revocation.js';
import type { verifyStoreCustomerProof } from './service-proof.js';

type Customer = ReturnType<typeof verifyStoreCustomerProof>;
type Intake = Readonly<{ acceptedAt: string; consentRef: string; consentVersion: string; quoteRef: string;
  quoteVersion: number; requestId: string; schemaVersion: 1 }>;
type OrderAuthority = Readonly<{ actorId: string; locationId: string }>;
type Owned = { issuer: string; subject: string };
type Link = Owned & { state: 'accepted' | 'cancelled'; business_order_id: string | null; receipt_id: string; intent_sha256: string | null };
type Quote = Owned & { quote_json: string; issued_at_ms: number };
type Receipt = Readonly<{ schemaVersion: 1; requestId: string; state: 'accepted' | 'cancelled' | 'already_accepted';
  businessOrderId: string | null; receiptId: string; revision: 1 }>;
type Failure = { status: 401 | 404 | 409 };
type Success = { status: 200 | 201; receipt: Receipt };
type Rejected = { status: 200; rejection: { schemaVersion: 2; requestId: string; intentSha256: string; state: 'rejected'; revision: 1; reasonCode: 'QUOTE_EXPIRED' } };
const rejection = (requestId: string, intentSha256: string): Rejected => ({ status: 200, rejection: { schemaVersion: 2, requestId, intentSha256, state: 'rejected', revision: 1, reasonCode: 'QUOTE_EXPIRED' } });
const owned = (row: Owned, customer: Customer) => row.issuer === customer.issuer && row.subject === customer.subject;
const key = (customer: Customer, requestId: string) => [customer.tenantId, customer.storefrontId, requestId] as const;
const getRejection = (db: Database, customer: Customer, requestId: string) =>
  db.prepare<[string,string,string], Owned & { intent_sha256: string }>('SELECT issuer,subject,intent_sha256 FROM store_pair_order_rejections WHERE tenant_id=? AND storefront_id=? AND request_id=?').get(...key(customer, requestId));
const getLink = (db: Database, customer: Customer, requestId: string) =>
  db.prepare<[string, string, string], Link>(`SELECT issuer,subject,state,business_order_id,receipt_id,intent_sha256
    FROM store_pair_order_links WHERE tenant_id=? AND storefront_id=? AND request_id=?`).get(...key(customer, requestId));
const getQuote = (db: Database, customer: Customer, requestId: string) =>
  db.prepare<[string, string, string], Quote>(`SELECT issuer,subject,quote_json,issued_at_ms FROM store_pair_quotes
    WHERE tenant_id=? AND storefront_id=? AND request_id=?`).get(...key(customer, requestId));
const receipt = (requestId: string, row: Link, state: Receipt['state'] = row.state): Receipt => ({
  schemaVersion: 1, requestId, state, businessOrderId: row.business_order_id, receiptId: row.receipt_id, revision: 1,
});

export function readIntake(input: unknown): Intake | null {
  if (!exact(input, ['schemaVersion','requestId','quoteRef','quoteVersion','consentRef','consentVersion','acceptedAt'])
    || input.schemaVersion !== 1 || !isUuid(input.requestId) || !isUuid(input.quoteRef) || !isUuid(input.consentRef)
    || typeof input.quoteVersion !== 'number' || !Number.isSafeInteger(input.quoteVersion) || input.quoteVersion < 1
    || typeof input.consentVersion !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(input.consentVersion)
    || typeof input.acceptedAt !== 'string') return null;
  const at = Date.parse(input.acceptedAt);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== input.acceptedAt) return null;
  // ASCII keys in RFC 8785 order; no untrusted or unknown fields.
  return { acceptedAt: input.acceptedAt, consentRef: input.consentRef, consentVersion: input.consentVersion,
    quoteRef: input.quoteRef, quoteVersion: input.quoteVersion, requestId: input.requestId, schemaVersion: 1 };
}

function decideStoreOrder(db: Database, customer: Customer, intake: Intake, authority: OrderAuthority,
  clock: () => number, recordExpiry: boolean): Failure | Success | Rejected {
  return transaction(db, () => {
    if (isStoreSessionRevoked(db, customer)) return { status: 401 };
    const { requestId } = intake;
    const consentJson = JSON.stringify(intake);
    const intent = createHash('sha256').update(consentJson).digest('hex');
    const previous = getLink(db, customer, requestId);
    if (previous) {
      if (!owned(previous, customer)) return { status: 404 };
      if (previous.state === 'cancelled') return { status: 409 };
      return previous.intent_sha256 === intent ? { status: 200, receipt: receipt(requestId, previous) } : { status: 409 };
    }
    const rejected = getRejection(db, customer, requestId);
    if (rejected) {
      if (!owned(rejected, customer)) return { status: 404 };
      return recordExpiry && rejected.intent_sha256 === intent ? rejection(requestId, intent) : { status: 409 };
    }
    const liveQuote = getQuote(db, customer, requestId);
    if (!liveQuote || !owned(liveQuote, customer)) return { status: 404 };
    const live = JSON.parse(liveQuote.quote_json) as { quoteRef: string; quoteVersion: number; consentVersion: string; expiresAt: string };
    const archived = recordExpiry && live.quoteRef !== intake.quoteRef;
    const quote = archived
      ? db.prepare<[string,string,string,string], Quote>(`SELECT issuer,subject,quote_json,issued_at_ms
        FROM store_pair_quote_history WHERE tenant_id=? AND storefront_id=? AND request_id=? AND quote_ref=?`)
        .get(...key(customer, requestId), intake.quoteRef)
      : liveQuote;
    if (!quote || !owned(quote, customer)) return { status: 409 };
    const saved = archived ? JSON.parse(quote.quote_json) as typeof live : live;
    const now = clock(), consentTime = Date.parse(intake.acceptedAt), expires = Date.parse(saved.expiresAt);
    if (saved.quoteRef !== intake.quoteRef || saved.quoteVersion !== intake.quoteVersion
      || saved.consentVersion !== intake.consentVersion || !(quote.issued_at_ms <= consentTime && consentTime <= now && consentTime < expires)
      || db.prepare('SELECT 1 FROM store_pair_order_links WHERE consent_ref=?').get(intake.consentRef)) return { status: 409 };
    if (archived || now >= expires) {
      if (!recordExpiry) return { status: 409 };
      db.prepare('INSERT INTO store_pair_order_rejections VALUES (?,?,?,?,?,?)')
        .run(...key(customer, requestId), customer.issuer, customer.subject, intent);
      return rejection(requestId, intent);
    }
    const businessOrderId = randomUUID(), receiptId = randomUUID();
    const definition = orderCommands['order.create'];
    if (!definition) throw new Error('STORE_PAIR_AUTHORITY_UNAVAILABLE');
    const order = executeCommandInWriter(db, { tenantId: customer.tenantId, locationId: authority.locationId, actorId: authority.actorId },
      { schemaVersion: 1, type: 'order.create', commandId: receiptId, objectId: businessOrderId, expectedVersion: 0,
        payload: { customerId: null } }, definition);
    if (order.outcome !== 'applied') throw new Error('STORE_PAIR_AUTHORITY_UNAVAILABLE');
    db.prepare(`INSERT INTO store_pair_order_links (tenant_id,storefront_id,request_id,issuer,subject,state,business_order_id,
      receipt_id,consent_ref,intent_sha256,consent_json,quote_json) VALUES (?,?,?,?,?,'accepted',?,?,?,?,?,?)`)
      .run(...key(customer, requestId), customer.issuer, customer.subject, businessOrderId, receiptId,
        intake.consentRef, intent, consentJson, quote.quote_json);
    return { status: 201, receipt: { schemaVersion: 1, requestId, state: 'accepted', businessOrderId, receiptId, revision: 1 } };
  });
}

export function acceptStoreOrder(db: Database, customer: Customer, intake: Intake, authority: OrderAuthority,
  clock: () => number = Date.now): Failure | Success {
  const outcome = decideStoreOrder(db, customer, intake, authority, clock, false);
  if ('rejection' in outcome) throw new Error('UNEXPECTED_ORDER_REJECTION');
  return outcome;
}

export const resolveStoreOrderV2 = (db: Database, customer: Customer, intake: Intake, authority: OrderAuthority,
  clock: () => number = Date.now) => decideStoreOrder(db, customer, intake, authority, clock, true);

export function cancelStoreOrder(db: Database, customer: Customer, requestId: string): Failure | Success {
  return transaction(db, () => {
    if (isStoreSessionRevoked(db, customer)) return { status: 401 };
    const previous = getLink(db, customer, requestId);
    if (previous) return owned(previous, customer)
      ? { status: 200, receipt: receipt(requestId, previous, previous.state === 'accepted' ? 'already_accepted' : 'cancelled') }
      : { status: 404 };
    const rejected = getRejection(db, customer, requestId);
    if (rejected) return { status: owned(rejected, customer) ? 409 : 404 };
    const quote = getQuote(db, customer, requestId);
    if (!quote || !owned(quote, customer)) return { status: 404 };
    const receiptId = randomUUID();
    db.prepare(`INSERT INTO store_pair_order_links (tenant_id,storefront_id,request_id,issuer,subject,state,receipt_id)
      VALUES (?,?,?,?,?,'cancelled',?)`).run(...key(customer, requestId), customer.issuer, customer.subject, receiptId);
    return { status: 201, receipt: { schemaVersion: 1, requestId, state: 'cancelled', businessOrderId: null, receiptId, revision: 1 } };
  });
}

export function lookupStoreOrder(db: Database, customer: Customer, requestId: string): Failure | Success {
  return transaction(db, () => {
    if (isStoreSessionRevoked(db, customer)) return { status: 401 };
    const previous = getLink(db, customer, requestId);
    return previous && owned(previous, customer) ? { status: 200, receipt: receipt(requestId, previous) } : { status: 404 };
  });
}

export function lookupStoreOrderV2(db: Database, customer: Customer, requestId: string): Failure | Success | Rejected {
  return transaction(db, () => {
    if (isStoreSessionRevoked(db, customer)) return { status: 401 };
    const previous = getLink(db, customer, requestId);
    if (previous) return owned(previous, customer)
      ? { status: 200, receipt: receipt(requestId, previous) } : { status: 404 };
    const rejected = getRejection(db, customer, requestId);
    return rejected && owned(rejected, customer) ? rejection(requestId, rejected.intent_sha256) : { status: 404 };
  });
}

export function storeOrderReceiptV2(db: Database, customer: Customer, current: Receipt) {
  const base = { schemaVersion: 2, requestId: current.requestId, revision: 1 } as const;
  if (current.state === 'cancelled') return { ...base, state: 'cancelled', receipt: current };
  const link = getLink(db, customer, current.requestId);
  if (!link || !owned(link, customer) || link.state !== 'accepted' || link.receipt_id !== current.receiptId ||
    !link.intent_sha256 || !/^[a-f0-9]{64}$/.test(link.intent_sha256)) throw new Error('ORDER_RECEIPT_MISMATCH');
  return { ...base, state: 'accepted', intentSha256: link.intent_sha256, receipt: { ...current, state: 'accepted' } };
}