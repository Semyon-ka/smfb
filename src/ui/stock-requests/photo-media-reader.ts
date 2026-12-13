import { StockRequestReadError, readRequestPhotos } from './reader.js';
import type { RequestPhoto, RequestPhotoTargets } from './reader.js';

// Transport only. A future owner must discard old scope/generations and release any displayed Blob URL.
// There is no cache, URL creation, upload, subscription or automatic status/content request here.
export type RequestPhotoMediaStatus = Readonly<{ id: string; targetId: string; lineId: string;
  recordedState: RequestPhoto['recordedState']; version: number;
  availability: 'pending' | 'available' | 'expired' | 'unavailable';
  expiresAt: number | null; width: number | null; height: number | null; bytes: number }>;
export type RequestPhotoContent = Readonly<{ id: string; targetId: string; lineId: string; blob: Blob }>;
const outputBytes = 10 * 1024 * 1024;
const invalid = (): never => { throw new StockRequestReadError('invalid_response'); };
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(); return value as Record<string, unknown>;
};
function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return invalid(); return value;
}
function photo(input: RequestPhoto, context: RequestPhotoTargets, locationId: string): RequestPhoto {
  try {
    if (context.locationId !== locationId) invalid();
    return readRequestPhotos({ photos: [input], hasMore: false }, context, '').photos[0]!;
  } catch { throw new StockRequestReadError('invalid_query'); }
}
export function readRequestPhotoMediaStatus(value: unknown, expected: RequestPhoto): RequestPhotoMediaStatus {
  const raw = object(value);
  if (raw.id !== expected.id || raw.targetKind !== 'stock-request-line' || raw.targetId !== expected.targetId ||
      !['pending', 'ready', 'linked', 'expired'].includes(raw.state as string)) return invalid();
  const recordedState = raw.state as RequestPhoto['recordedState'];
  const allowed = recordedState === 'pending' ? ['pending', 'expired'] : recordedState === 'expired' ? ['expired'] :
    recordedState === 'linked' ? ['available', 'unavailable'] : ['available', 'unavailable', 'expired'];
  if (!allowed.includes(raw.availability as string)) return invalid();
  const width = raw.width === null ? null : integer(raw.width, 1, 12000);
  const height = raw.height === null ? null : integer(raw.height, 1, 12000);
  const bytes = integer(raw.bytes, 0, outputBytes);
  if ((width === null) !== (height === null) || (width !== null && height !== null && width * height > 24000000) ||
      (recordedState === 'pending' && (width !== null || bytes !== 0)) ||
      (recordedState === 'expired' && (width !== null || bytes !== 0)) ||
      (raw.availability === 'available' && (width === null || bytes < 12))) return invalid();
  const expiresAt = recordedState === 'linked' ? (raw.expiresAt === null ? null : invalid()) : integer(raw.expiresAt, 0, Number.MAX_SAFE_INTEGER);
  // A fresh media version/state need not equal the earlier collection or request version.
  return Object.freeze({ id: expected.id, targetId: expected.targetId, lineId: expected.lineId, recordedState,
    version: integer(raw.version, 1, Number.MAX_SAFE_INTEGER), availability: raw.availability as RequestPhotoMediaStatus['availability'],
    expiresAt, width, height, bytes });
}
async function boundedBody(response: Response, signal: AbortSignal, maximum: number): Promise<Uint8Array> {
  const length = response.headers.get('content-length');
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
    return bytes;
  } catch (error) {
    void reader.cancel().catch(() => {}); signal.throwIfAborted();
    if (error instanceof StockRequestReadError) throw error; throw new StockRequestReadError('unavailable');
  } finally { reader.releaseLock(); }
}
export class StockRequestPhotoMediaReads {
  constructor(private readonly locationId: string, private readonly fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init)) {
    if (typeof locationId !== 'string' || !locationId.trim()) throw new StockRequestReadError('invalid_query');
  }
  private async read(path: string, caller: AbortSignal, content: boolean): Promise<Uint8Array> {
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
    if (response.status !== 200 || response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
        (content ? 'image/webp' : 'application/json')) { void response.body?.cancel().catch(() => {}); return invalid(); }
    const bytes = await boundedBody(response, signal, content ? outputBytes : 16384); signal.throwIfAborted(); return bytes;
  }
  async status(context: RequestPhotoTargets, input: RequestPhoto, signal: AbortSignal): Promise<RequestPhotoMediaStatus> {
    const expected = photo(input, context, this.locationId);
    const bytes = await this.read(`/media/${expected.id}/status`, signal, false);
    let value: unknown; try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return invalid(); }
    signal.throwIfAborted(); return readRequestPhotoMediaStatus(value, expected);
  }
  async content(context: RequestPhotoTargets, input: RequestPhoto, signal: AbortSignal): Promise<RequestPhotoContent> {
    const expected = photo(input, context, this.locationId);
    const bytes = await this.read(`/media/${expected.id}/content/stock-request-line/${expected.targetId}`, signal, true);
    const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
    if (bytes.byteLength < 12 || ascii(0, 4) !== 'RIFF' || ascii(8, 12) !== 'WEBP' ||
        new DataView(bytes.buffer).getUint32(4, true) + 8 !== bytes.byteLength) return invalid();
    signal.throwIfAborted(); return Object.freeze({ id: expected.id, targetId: expected.targetId, lineId: expected.lineId,
      blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'image/webp' }) });
  }
}
