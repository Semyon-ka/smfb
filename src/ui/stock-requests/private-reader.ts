import { StockRequestReadError } from './reader.js';

// Private read transport, NOT a public availability projection or mounted scope owner.
// A future owner must hold a verified warehouse scope/lease and discard superseded responses.
export type PrivateHoldSnapshot = Readonly<{ version: number; data: Readonly<{ lotId: string; productId: string;
  locationId: string; freeQuantity: number; heldQuantity: number; availableQuantity: number; comment: string;
  actorId: string | null; commandId: string | null; occurredAt: string | null }> }>;
export type PrivateHoldEvent = Readonly<{ version: number; quantity: number; comment: string;
  actorId: string; commandId: string; occurredAt: string }>;
export type PrivateHoldHistory = Readonly<{ events: readonly PrivateHoldEvent[]; hasMore: boolean }>;
const invalid = (): never => { throw new StockRequestReadError('invalid_response'); };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(); return value as Record<string, unknown>;
}
function id(value: unknown): string { if (typeof value !== 'string' || !uuid.test(value)) return invalid(); return value; }
function text(value: unknown, maximum: number): string { if (typeof value !== 'string' || value.length > maximum) return invalid(); return value; }
function integer(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) return invalid(); return value;
}
function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return invalid();
  const date = new Date(value); if (!Number.isFinite(date.valueOf()) || date.toISOString() !== value) return invalid(); return value;
}
function location(value: unknown): string {
  const result = text(value, 128); if (!result.trim() || result === '.' || result === '..') return invalid();
  try { encodeURIComponent(result); } catch { return invalid(); } return result;
}
function input<T>(validate: () => T): T { try { return validate(); } catch { throw new StockRequestReadError('invalid_query'); } }
export function readPrivateHoldSnapshot(value: unknown, locationId: string, expectedId: string): PrivateHoldSnapshot {
  const raw = object(value), data = object(raw.data), version = integer(raw.version, 1);
  const lotId = id(data.lotId), productId = id(data.productId), point = location(data.locationId);
  if (lotId !== id(expectedId) || point !== location(locationId)) return invalid();
  const freeQuantity = integer(data.freeQuantity), heldQuantity = integer(data.heldQuantity, 0, 2147483647);
  const availableQuantity = integer(data.availableQuantity), comment = text(data.comment, 1000);
  if (heldQuantity > freeQuantity || availableQuantity !== freeQuantity - heldQuantity) return invalid();
  const actorId = data.actorId === null ? null : id(data.actorId), commandId = data.commandId === null ? null : id(data.commandId);
  const occurredAt = data.occurredAt === null ? null : timestamp(data.occurredAt);
  if ((actorId === null) !== (commandId === null) || (actorId === null) !== (occurredAt === null) ||
    (actorId === null && (heldQuantity !== 0 || comment !== ''))) return invalid();
  return Object.freeze({ version, data: Object.freeze({ lotId, productId, locationId: point, freeQuantity, heldQuantity,
    availableQuantity, comment, actorId, commandId, occurredAt }) });
}
export function readPrivateHoldHistory(value: unknown, afterVersion: number): PrivateHoldHistory {
  const raw = object(value), values = raw.events; let previous = integer(afterVersion);
  if (!Array.isArray(values) || values.length > 100 || typeof raw.hasMore !== 'boolean' || (raw.hasMore && values.length !== 100)) return invalid();
  const events = values.map(value => {
    const event = object(value), version = integer(event.version, 1);
    // Lot versions also advance for physical operations: hold history need not be consecutive.
    if (version <= previous) return invalid(); previous = version;
    return Object.freeze({ version, quantity: integer(event.quantity, 0, 2147483647), comment: text(event.comment, 1000),
      actorId: id(event.actorId), commandId: id(event.commandId), occurredAt: timestamp(event.occurredAt) });
  });
  return Object.freeze({ events: Object.freeze(events), hasMore: raw.hasMore });
}
export async function readPrivateJson(response: Response, signal: AbortSignal, maximum = 1048576, cancelOnAbort = false): Promise<unknown> {
  // 100 server-valid 1000-code-unit comments can each be JSON-escaped to 6000 bytes.
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximum)) {
    void response.body?.cancel().catch(() => {}); return invalid();
  }
  if (!response.body) return invalid();
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  // Preserve existing GET consumption; the standalone command opts into aborting stalled bodies.
  if (cancelOnAbort) signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read(); signal.throwIfAborted(); if (done) break;
      size += value.byteLength; if (size > maximum) return invalid(); chunks.push(value.slice());
    }
    if (length !== null && Number(length) !== size) return invalid();
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return invalid(); }
  } catch (error) {
    void reader.cancel().catch(() => {}); signal.throwIfAborted();
    if (error instanceof StockRequestReadError) throw error; throw new StockRequestReadError('unavailable');
  } finally { signal.removeEventListener('abort', abort); reader.releaseLock(); }
}
export class StockPrivateHoldReads {
  constructor(readonly locationId: string, private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    input(() => location(locationId));
  }
  private async read<T>(path: string, caller: AbortSignal, decode: (value: unknown) => T): Promise<T> {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)]); signal.throwIfAborted();
    let response: Response;
    try { response = await this.fetcher(path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }); }
    catch { signal.throwIfAborted(); throw new StockRequestReadError('unavailable'); }
    signal.throwIfAborted();
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new StockRequestReadError(response.status === 401 || response.status === 403 ? 'denied' :
        response.status === 404 ? 'not_found' : response.status === 400 ? 'invalid_query' : 'unavailable');
    }
    if (response.status !== 200 || response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      void response.body?.cancel().catch(() => {}); return invalid();
    }
    const value = await readPrivateJson(response, signal); signal.throwIfAborted(); return decode(value);
  }
  async get(lotId: string, signal: AbortSignal): Promise<PrivateHoldSnapshot> {
    const lot = input(() => id(lotId));
    return this.read(`/stock/private-holds/${lot}`, signal, value => readPrivateHoldSnapshot(value, this.locationId, lot));
  }
  async history(lotId: string, afterVersion: number, signal: AbortSignal): Promise<PrivateHoldHistory> {
    const query = input(() => ({ lot: id(lotId), after: integer(afterVersion) }));
    return this.read(`/stock/private-holds/${query.lot}/history?after=${query.after}`, signal, value => readPrivateHoldHistory(value, query.after));
  }
}
