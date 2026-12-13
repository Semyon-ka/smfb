import { StockRequestReadError } from './reader.js';
import type { CatalogSearch } from './reader.js';

// Read transport only. The mounted owner must capture the verified scope/lease and discard
// superseded reads. Construction does not fetch, cache, retry, reserve or change hidden stock.
export type StockSource = Readonly<{ id: string; name: string; kind: 'store' | 'warehouse' }>;
export type StockSources = Readonly<{ sources: readonly StockSource[]; hasMore: boolean }>;
export type SourceProduct = Readonly<{ id: string; name: string; unit: 'piece' | 'sheet' | null;
  availableQuantity: number | null; quantityStatus: 'ledger' | 'untracked' }>;
export type SourceProducts = Readonly<{ products: readonly SourceProduct[]; hasMore: boolean }>;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const invalid = (): never => { throw new StockRequestReadError('invalid_response'); };
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown, max: number, required = true): string {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) return invalid();
  try { encodeURIComponent(value); } catch { return invalid(); }
  return value;
}
function sourceId(value: unknown): string {
  const id = text(value, 128);
  if (id === '.' || id === '..') return invalid();
  return id;
}
function productId(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) return invalid(); return value;
}
export function validateSourceProductId(value: unknown): void { input(() => productId(value)); }
// SQLite BINARY orders UTF-8 identifiers by code point, not UTF-16 surrogate code units.
function compareIds(a: string, b: string): number {
  const left = Array.from(a), right = Array.from(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const difference = left[i]!.codePointAt(0)! - right[i]!.codePointAt(0)!;
    if (difference) return difference;
  }
  return left.length - right.length;
}
function page<T>(raw: Record<string, unknown>, key: string, after: string, decode: (value: unknown) => T, id: (value: T) => string) {
  const values = raw[key];
  if (!Array.isArray(values) || values.length > 100 || typeof raw.hasMore !== 'boolean' || (raw.hasMore && values.length !== 100)) return invalid();
  const items = values.map(decode); let previous = after;
  for (const item of items) { const current = id(item); if (compareIds(current, previous) <= 0) return invalid(); previous = current; }
  return { items: Object.freeze(items), hasMore: raw.hasMore };
}
export function readStockSources(value: unknown, afterId = ''): StockSources {
  const result = page(object(value), 'sources', afterId, value => {
    const raw = object(value);
    if (raw.kind !== 'store' && raw.kind !== 'warehouse') return invalid();
    return Object.freeze({ id: sourceId(raw.id), name: text(raw.name, 256), kind: raw.kind });
  }, item => item.id);
  return Object.freeze({ sources: result.items, hasMore: result.hasMore });
}
export function readSourceProduct(value: unknown, expectedId?: string): SourceProduct {
  const raw = object(value), id = productId(raw.id);
  if (expectedId !== undefined && id !== expectedId) return invalid();
  if (raw.unit !== null && raw.unit !== 'piece' && raw.unit !== 'sheet') return invalid();
  if (raw.unit === null ? raw.quantityStatus !== 'untracked' || raw.availableQuantity !== null :
    raw.quantityStatus !== 'ledger' || typeof raw.availableQuantity !== 'number' ||
    !Number.isSafeInteger(raw.availableQuantity) || raw.availableQuantity < 0) return invalid();
  // Explicit allowlist: extra wire fields never enter a public DTO, even for an administrator.
  return Object.freeze({ id, name: text(raw.name, 200), unit: raw.unit,
    availableQuantity: raw.availableQuantity as number | null, quantityStatus: raw.quantityStatus as SourceProduct['quantityStatus'] });
}
export function readSourceProducts(value: unknown, afterId = ''): SourceProducts {
  const result = page(object(value), 'products', afterId, value => {
    const product = readSourceProduct(value);
    if (product.quantityStatus !== 'ledger' || product.availableQuantity! <= 0) return invalid();
    return product;
  }, item => item.id);
  return Object.freeze({ products: result.items, hasMore: result.hasMore });
}
function input<T>(validate: () => T): T {
  try { return validate(); } catch { throw new StockRequestReadError('invalid_query'); }
}
async function jsonBody(response: Response, signal: AbortSignal): Promise<unknown> {
  const maximum = 262144, length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximum)) {
    void response.body?.cancel().catch(() => {}); return invalid();
  }
  if (!response.body) return invalid();
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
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
  } finally { reader.releaseLock(); }
}
export class StockSourceReads {
  constructor(readonly locationId: string, private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    input(() => sourceId(locationId));
  }
  private async read<T>(path: string, body: CatalogSearch | undefined, caller: AbortSignal, decode: (value: unknown) => T): Promise<T> {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)]); signal.throwIfAborted();
    let response: Response;
    try { response = await this.fetcher(path, { method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }); }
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
    const value = await jsonBody(response, signal); signal.throwIfAborted(); return decode(value);
  }
  async sources(afterId: string, signal: AbortSignal): Promise<StockSources> {
    const after = input(() => afterId === '' ? '' : sourceId(afterId));
    return this.read(`/stock/sources${after ? `?after=${encodeURIComponent(after)}` : ''}`, undefined, signal, value => readStockSources(value, after));
  }
  async search(source: string, search: CatalogSearch, signal: AbortSignal): Promise<SourceProducts> {
    const query = input(() => {
      sourceId(source); const raw = object(search);
      if (Object.keys(raw).length !== 2 || Object.keys(raw).some(key => key !== 'query' && key !== 'afterId')) invalid();
      return Object.freeze({ query: text(raw.query, 200, false), afterId: raw.afterId === '' ? '' : productId(raw.afterId) });
    });
    return this.read(`/stock/sources/${encodeURIComponent(source)}/search`, query, signal, value => readSourceProducts(value, query.afterId));
  }
  async product(source: string, id: string, signal: AbortSignal): Promise<SourceProduct> {
    input(() => sourceId(source)); validateSourceProductId(id);
    return this.read(`/stock/sources/${encodeURIComponent(source)}/products/${id}`, undefined, signal, value => readSourceProduct(value, id));
  }
}
