import {requestSignal} from '../ui/request-signal.js';
import type { Command } from '../platform/commands.js';
import { exact, isUuid, textField } from '../customers/schema.js';

export const ORDER_CANCEL_REASONS = Object.freeze(['price', 'payment_not_received', 'cannot_fulfil', 'customer_changed_mind', 'created_by_mistake', 'other'] as const);
const reasons = ORDER_CANCEL_REASONS;
type Reason = typeof reasons[number];
type Scope = Readonly<{ actorId: string; locationId: string }>;
export type StoreOrderOrigin = Readonly<{ source: 'store'; fulfillment: 'pickup'; currency: 'RUB'; totalMinor: string;
  lines: readonly Readonly<{ offerId: string; variantId: string | null; quantity: number; unitMinor: string; totalMinor: string }>[] }>;
export type OrderSnapshot = Readonly<{ version: number; data: Readonly<{
  id: string; number: number; stage: 'draft' | 'agreed' | 'cancelled'; customerId: string | null; createdBy: string; createdAt: string;
  cancelledBy: string | null; cancelledAt: string | null; cancelReason: Reason | null; cancelComment: string | null;
  storeOrigin?: StoreOrderOrigin;
}> }>;
export type PreparedOrderCommand = Readonly<{ command: Command; body: string; scope: Scope; base: OrderSnapshot | null }>;
export type OrderCommandOutcome = Readonly<{ outcome: 'applied' | 'version_conflict'; receipt: OrderSnapshot }> |
  Readonly<{ outcome: 'unknown' | 'denied' | 'not_sent' }> |
  Readonly<{ outcome: 'rejected'; code: 'VALIDATION_ERROR' | 'NOT_FOUND' | 'IDEMPOTENCY_MISMATCH' }>;
const dataKeys = ['id', 'number', 'stage', 'customerId', 'createdBy', 'createdAt', 'cancelledBy', 'cancelledAt', 'cancelReason', 'cancelComment'];
const proposals = new WeakSet<PreparedOrderCommand>();
const invalid = (): never => { throw new Error('INVALID_ORDER_PROPOSAL'); };
const storeOfferId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const minor = (v: unknown): v is string => typeof v === 'string' && /^(0|[1-9]\d{0,18})$/.test(v)
  && BigInt(v) <= 9223372036854775807n;
function storeOrigin(input: unknown): void {
  if (!exact(input, ['source','fulfillment','currency','totalMinor','lines']) || input.source !== 'store'
    || input.fulfillment !== 'pickup' || input.currency !== 'RUB' || !minor(input.totalMinor)
    || !Array.isArray(input.lines) || !input.lines.length) return invalid();
  let total = 0n;
  for (const line of input.lines) {
    if (!exact(line, ['offerId','variantId','quantity','unitMinor','totalMinor']) || !storeOfferId(line.offerId)
      || !(line.variantId === null || storeOfferId(line.variantId)) || typeof line.quantity !== 'number'
      || !Number.isSafeInteger(line.quantity) || line.quantity < 1 || !minor(line.unitMinor) || !minor(line.totalMinor)
      || BigInt(line.unitMinor) * BigInt(line.quantity) !== BigInt(line.totalMinor)) return invalid();
    total += BigInt(line.totalMinor);
    Object.freeze(line);
  }
  if (total !== BigInt(input.totalMinor)) return invalid();
  Object.freeze(input.lines);
  Object.freeze(input);
}
function copy(input: unknown): unknown { try { return structuredClone(input); } catch { return invalid(); } }
export const isOrderTimestamp = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
function scope(input: Scope): Scope {
  const s = copy(input);
  if (!exact(s, ['actorId', 'locationId']) || !isUuid(s.actorId) || !textField(s.locationId, 128)) return invalid();
  return Object.freeze({ actorId: s.actorId, locationId: s.locationId });
}

// Shape/projection only: not freshness, authorization or an order-contact snapshot.
export function readOrderSnapshot(input: unknown, id: string): OrderSnapshot {
  const raw = copy(input);
  if (!isUuid(id) || !exact(raw, ['version', 'data']) || typeof raw.version !== 'number' ||
      !Number.isSafeInteger(raw.version) || raw.version < 1 ||
      !(exact(raw.data, dataKeys) || exact(raw.data, [...dataKeys, 'storeOrigin']))) return invalid();
  const d = raw.data;
  if (Object.hasOwn(d, 'storeOrigin')) storeOrigin(d.storeOrigin);
  if (d.id !== id || typeof d.number !== 'number' || !Number.isSafeInteger(d.number) || d.number < 1 ||
      !(d.customerId === null || isUuid(d.customerId)) || !isUuid(d.createdBy) || !isOrderTimestamp(d.createdAt)) return invalid();
  if (d.stage === 'draft' || d.stage === 'agreed') {
    if (d.stage === 'agreed' && raw.version < 2) return invalid();
    if ([d.cancelledBy, d.cancelledAt, d.cancelReason, d.cancelComment].some(v => v !== null)) return invalid();
  } else if (d.stage === 'cancelled') {
    if (!isUuid(d.cancelledBy) || !isOrderTimestamp(d.cancelledAt) || typeof d.cancelReason !== 'string' ||
        !reasons.includes(d.cancelReason as Reason) || !textField(d.cancelComment, 900, d.cancelReason !== 'other')) return invalid();
  } else return invalid();
  return Object.freeze({ version: raw.version, data: Object.freeze(d as OrderSnapshot['data']) });
}
function prepared(s: Scope, type: 'order.create' | 'order.cancel', objectId: string, version: number,
  payload: Command['payload'], base: OrderSnapshot | null): PreparedOrderCommand {
  const command: Command = Object.freeze({ schemaVersion: 1, commandId: crypto.randomUUID(), type, objectId,
    expectedVersion: version, payload: Object.freeze(payload) });
  const p = Object.freeze({ command, body: JSON.stringify(command), scope: s, base }); proposals.add(p); return p;
}
// Local UUID intent has NO saved order number. A future verified full-scope/lease owner
// invokes send in the same explicit New Order action, without an extra confirmation.
export function prepareCreateOrder(inputScope: Scope, customerId: unknown, conversationId?: string): PreparedOrderCommand {
  const s = scope(inputScope); if (!(customerId === null || isUuid(customerId))) return invalid();
  if (conversationId !== undefined && (customerId === null || !isUuid(conversationId))) return invalid();
  return prepared(s, 'order.create', crypto.randomUUID(), 0, { customerId, ...(conversationId !== undefined && { conversationId }) }, null);
}
// Preparing does not confirm/cancel. Only the future owner's separate explicit confirmation
// may call send. Caller must supply a fresh validated GET, never a historical create receipt.
export function prepareCancelOrder(inputScope: Scope, inputBase: unknown, reason: unknown, comment: unknown): PreparedOrderCommand {
  const s = scope(inputScope), raw = copy(inputBase);
  if (!exact(raw, ['version', 'data']) || !exact(raw.data, dataKeys) || !isUuid(raw.data.id)) return invalid();
  const base = readOrderSnapshot(raw, raw.data.id);
  if (!['draft','agreed'].includes(base.data.stage) || base.version >= Number.MAX_SAFE_INTEGER || typeof reason !== 'string' ||
      !reasons.includes(reason as Reason) || !textField(comment, 900, reason !== 'other')) return invalid();
  return prepared(s, 'order.cancel', base.data.id, base.version, { reason, comment, confirmCancel: true }, base);
}
function receipt(p: PreparedOrderCommand, value: unknown, status: number): OrderCommandOutcome {
  if (exact(value, ['error'])) {
    if (status === 400 && value.error === 'VALIDATION_ERROR' || status === 404 && value.error === 'NOT_FOUND' ||
        status === 409 && value.error === 'IDEMPOTENCY_MISMATCH') return Object.freeze({ outcome: 'rejected', code: value.error });
    return invalid();
  }
  if (!exact(value, ['commandId', 'objectId', 'version', 'outcome', 'data']) ||
      value.commandId !== p.command.commandId || value.objectId !== p.command.objectId) return invalid();
  const applied = status === 200 && value.outcome === 'applied', conflict = status === 409 && value.outcome === 'version_conflict';
  if (!applied && !conflict) return invalid();
  if (!exact(value.data, dataKeys)) return invalid();
  const matched = readOrderSnapshot({ version: value.version, data: value.data }, p.command.objectId), d = matched.data;
  if (applied ? matched.version !== p.command.expectedVersion + 1 : matched.version <= p.command.expectedVersion) return invalid();
  if (p.base && (d.number !== p.base.data.number || d.createdBy !== p.base.data.createdBy || d.createdAt !== p.base.data.createdAt)) return invalid();
  if (applied && (p.base ? d.stage !== 'cancelled' || d.customerId !== p.base.data.customerId || d.cancelledBy !== p.scope.actorId ||
      d.cancelReason !== p.command.payload.reason || d.cancelComment !== p.command.payload.comment :
      d.stage !== 'draft' || d.customerId !== p.command.payload.customerId || d.createdBy !== p.scope.actorId)) return invalid();
  // Both applied AND persisted conflict receipts can be historical on retry. Neither
  // becomes a current base, automatic resume/rebase or substitute for a fresh GET.
  return Object.freeze({ outcome: applied ? 'applied' : 'version_conflict', receipt: matched });
}
export async function readOrderJson(response: Response, signal: AbortSignal, maximum = 16384): Promise<unknown> {
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 1048576) return invalid();
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximum)) return invalid();
  if (!response.body) return invalid();
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) { const { done, value } = await reader.read(); signal.throwIfAborted(); if (done) break;
      size += value.byteLength; if (size > maximum) return invalid(); chunks.push(value.slice()); }
    if (length !== null && Number(length) !== size) return invalid();
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { signal.removeEventListener('abort', abort); void reader.cancel().catch(() => {}); reader.releaseLock(); }
}
// No owner, UI, storage, queue, subscription or automatic request/retry. Caller guards full
// verified tenant/actor/point/assignment/permissions/revision + lease before send/publication.
// not_sent/rejected after a previous unknown NEVER prove that earlier POST rolled back.
export class OrderCommandTransport {
  constructor(private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {}
  async send(p: PreparedOrderCommand, caller: AbortSignal): Promise<OrderCommandOutcome> {
    if (!proposals.has(p)) return invalid();
    const signal = requestSignal(caller, 10000);
    if (signal.aborted) return Object.freeze({ outcome: 'not_sent' });
    let response: Response | undefined;
    try {
      response = await this.fetcher('/orders/commands', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'content-type': 'application/json' }, body: p.body, signal });
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => {}); return Object.freeze({ outcome: 'denied' });
      }
      if (response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return invalid();
      const value = await readOrderJson(response, signal); signal.throwIfAborted(); return receipt(p, value, response.status);
    } catch {
      try { void response?.body?.cancel().catch(() => {}); } catch { /* Never reflect raw data or errors. */ }
      return Object.freeze({ outcome: 'unknown' });
    }
  }
}
