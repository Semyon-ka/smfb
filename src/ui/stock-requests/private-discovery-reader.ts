import { StockRequestReadError } from './reader.js';
import type { CatalogSearch } from './reader.js';

// Private discovery transport only. The future owner must capture a verified warehouse
// scope/lease, clear metadata during access checks and discard superseded responses.
export type PrivateLot = Readonly<{ lotId: string; productId: string; locationId: string;
  name: string; unit: 'piece' | 'sheet'; receivedAt: string }>;
export type PrivateLots = Readonly<{ lots: readonly PrivateLot[]; hasMore: boolean }>;
const invalid = (): never => { throw new StockRequestReadError('invalid_response'); };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(); return value as Record<string, unknown>;
}
function id(value: unknown): string { if (typeof value !== 'string' || !uuid.test(value)) return invalid(); return value; }
function cursor(value: unknown): string { return value === '' ? '' : id(value); }
function text(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum) return invalid(); return value;
}
function point(value: unknown): string {
  const result = text(value, 128); if (!result.trim() || result === '.' || result === '..') return invalid();
  try { encodeURIComponent(result); } catch { return invalid(); } return result;
}
function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return invalid();
  const date = new Date(value); if (!Number.isFinite(date.valueOf()) || date.toISOString() !== value) return invalid(); return value;
}
function input<T>(validate: () => T): T { try { return validate(); } catch { throw new StockRequestReadError('invalid_query'); } }
export function readPrivateLots(value: unknown, locationId: string, afterId = ''): PrivateLots {
  const raw = object(value), values = raw.lots, expectedPoint = point(locationId); let previous = cursor(afterId);
  if (!Array.isArray(values) || values.length > 100 || typeof raw.hasMore !== 'boolean' || (raw.hasMore && values.length !== 100)) return invalid();
  const lots = values.map(value => {
    const lot = object(value), lotId = id(lot.lotId), locationId = point(lot.locationId), name = text(lot.name, 200);
    // Canonical lowercase UUIDs use the same ordering as the server's SQLite BINARY keyset.
    if (lotId <= previous || locationId !== expectedPoint || !name.trim() || (lot.unit !== 'piece' && lot.unit !== 'sheet')) return invalid();
    previous = lotId;
    // Never retain quantities, purchase prices or private comments/history from the wire.
    return Object.freeze({ lotId, productId: id(lot.productId), locationId, name, unit: lot.unit, receivedAt: timestamp(lot.receivedAt) });
  });
  return Object.freeze({ lots: Object.freeze(lots), hasMore: raw.hasMore });
}
async function jsonBody(response: Response, signal: AbortSignal): Promise<unknown> {
  // 100 names of 200 UTF-16 code units, even fully JSON-escaped, fit within 256KiB.
  const maximum = 262144, length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximum)) {
    void response.body?.cancel().catch(() => {}); return invalid();
  }
  if (!response.body) return invalid();
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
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
    cancel(); signal.throwIfAborted();
    if (error instanceof StockRequestReadError) throw error; throw new StockRequestReadError('unavailable');
  } finally { signal.removeEventListener('abort', cancel); reader.releaseLock(); }
}
export class StockPrivateLotReads {
  constructor(readonly locationId: string, private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    input(() => point(locationId));
  }
  async search(search: CatalogSearch, caller: AbortSignal): Promise<PrivateLots> {
    const query = input(() => {
      const raw = object(search);
      if (Object.keys(raw).length !== 2 || Object.keys(raw).some(key => key !== 'query' && key !== 'afterId')) return invalid();
      return Object.freeze({ query: text(raw.query, 200), afterId: cursor(raw.afterId) });
    });
    const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)]); signal.throwIfAborted();
    let response: Response;
    try { response = await this.fetcher('/stock/private-holds/search', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
      redirect: 'error', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(query) }); }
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
    const value = await jsonBody(response, signal); signal.throwIfAborted(); return readPrivateLots(value, this.locationId, query.afterId);
  }
}
