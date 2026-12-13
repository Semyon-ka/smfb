import { readRequestPhotos } from './reader.js';
import type { RequestPhotoTargets, RequestPhoto } from './reader.js';
import { readRequestPhotoMediaStatus } from './photo-media-reader.js';
import type { RequestPhotoMediaStatus } from './photo-media-reader.js';
import type { Command } from '../../platform/commands.js';

type Scope = Readonly<{ locationId: string; actorId: string }>;
type Proposal = Readonly<{ scope: Scope; requestId: string; targetId: string; lineId: string; command: Command; body: string }>;
export type PreparedRequestPhotoUpload = Proposal;
export type PreparedRequestPhotoLink = Proposal;
export type RequestPhotoReceipt = RequestPhoto & Readonly<{ width: number | null; height: number | null; bytes: number }>;
export type RequestPhotoWriteOutcome = Readonly<{ outcome: 'applied' | 'version_conflict'; receipt: RequestPhotoReceipt }> |
  Readonly<{ outcome: 'not_sent' | 'unknown' | 'denied' }> |
  Readonly<{ outcome: 'rejected'; code: 'VALIDATION_ERROR' | 'NOT_FOUND' | 'IDEMPOTENCY_MISMATCH' | 'FILE_TOO_LARGE' | 'REQUEST_REJECTED' | 'ENCODING_REJECTED' }>;
export class RequestPhotoProposalError extends Error {
  readonly code = 'invalid_proposal';
  constructor() { super('invalid_proposal'); this.name = 'RequestPhotoProposalError'; }
}
const invalid = (): never => { throw new RequestPhotoProposalError(); };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maximum = 10 * 1024 * 1024;
const uploads = new WeakMap<Proposal, Blob>(), links = new WeakMap<Proposal, RequestPhotoMediaStatus>();
function scopeCopy(value: Scope): Scope {
  const copy = structuredClone(value);
  if (!copy || Object.keys(copy).length !== 2 || typeof copy.locationId !== 'string' || !copy.locationId.trim() ||
      copy.locationId.length > 128 || typeof copy.actorId !== 'string' || !uuid.test(copy.actorId)) return invalid();
  return Object.freeze({ locationId: copy.locationId, actorId: copy.actorId });
}
function target(scope: Scope, input: RequestPhotoTargets, lineId: string, id: string): RequestPhoto {
  if (input.locationId !== scope.locationId) return invalid();
  const chosen = input.targets.find(t => t.lineId === lineId);
  if (!chosen) return invalid();
  return readRequestPhotos({ photos: [{ id, targetId: chosen.id, lineId, recordedState: 'pending', version: 1 }], hasMore: false }, input, '').photos[0]!;
}
function proposal(scope: Scope, context: RequestPhotoTargets, photo: RequestPhoto, type: 'media.prepare' | 'media.link', payload: Command['payload']): Proposal {
  const command: Command = Object.freeze({ schemaVersion: 1, commandId: crypto.randomUUID(), objectId: photo.id, type,
    expectedVersion: type === 'media.prepare' ? 0 : 2, payload: Object.freeze(payload) });
  return Object.freeze({ scope, requestId: context.requestId, targetId: photo.targetId, lineId: photo.lineId, command, body: JSON.stringify(command) });
}
// Local preparation only; an eventual verified owner must guard lease/generation on both sides
// of await. Native slice detaches immutable bytes and drops File name/metadata. MIME is not trusted:
// the accepted server performs the bounded signature/decode/normalization before readiness.
export async function prepareRequestPhotoUpload(inputScope: Scope, inputContext: RequestPhotoTargets, lineId: string, file: Blob,
  signal: AbortSignal): Promise<PreparedRequestPhotoUpload> {
  signal.throwIfAborted();
  try {
    const scope = scopeCopy(inputScope), context = structuredClone(inputContext);
    const photo = target(scope, context, lineId, crypto.randomUUID());
    const blob = Blob.prototype.slice.call(file, 0); // Throws for forged Blob-like objects.
    if (blob.size < 12 || blob.size > maximum) return invalid();
    const bytes = await blob.arrayBuffer(); signal.throwIfAborted();
    const digest = await crypto.subtle.digest('SHA-256', bytes); signal.throwIfAborted();
    const sourceHash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    const prepared = proposal(scope, context, photo, 'media.prepare', { targetKind: 'stock-request-line', targetId: photo.targetId,
      sourceBytes: blob.size, sourceHash });
    uploads.set(prepared, blob); return prepared;
  } catch { signal.throwIfAborted(); return invalid(); }
}
// A fresh explicit status GET must precede a NEW link proposal. A receipt is historical and
// is not proof of current availability. The eventual owner enforces freshness/confirmation.
export function prepareRequestPhotoLink(inputScope: Scope, inputContext: RequestPhotoTargets, inputStatus: RequestPhotoMediaStatus): PreparedRequestPhotoLink {
  try {
    const scope = scopeCopy(inputScope), context = structuredClone(inputContext), raw = structuredClone(inputStatus);
    const photo = target(scope, context, raw.lineId, raw.id);
    if (raw.targetId !== photo.targetId) return invalid();
    const status = readRequestPhotoMediaStatus({ ...raw, targetKind: 'stock-request-line', state: raw.recordedState }, photo);
    if (status.recordedState !== 'ready' || status.availability !== 'available' || status.version !== 2) return invalid();
    const prepared = proposal(scope, context, photo, 'media.link', {}); links.set(prepared, status); return prepared;
  } catch { return invalid(); }
}
function receipt(value: unknown, prepared: Proposal): RequestPhotoReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const raw = value as Record<string, unknown>;
  const integer = (v: unknown, min: number, max: number): number => {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) return invalid(); return v;
  };
  if (raw.id !== prepared.command.objectId || raw.targetKind !== 'stock-request-line' || raw.targetId !== prepared.targetId ||
      !['pending', 'ready', 'linked', 'expired'].includes(raw.state as string)) return invalid();
  const recordedState = raw.state as RequestPhoto['recordedState'], version = integer(raw.version, 1, 3);
  const versions = { pending: [1], ready: [2], linked: [3], expired: [2, 3] };
  if (!versions[recordedState].includes(version)) return invalid();
  const width = raw.width === null ? null : integer(raw.width, 1, 12000), height = raw.height === null ? null : integer(raw.height, 1, 12000);
  const bytes = integer(raw.bytes, 0, maximum), empty = recordedState === 'pending' || recordedState === 'expired';
  if (empty ? width !== null || height !== null || bytes !== 0 : width === null || height === null || width * height > 24000000 || bytes < 12) return invalid();
  return Object.freeze({ id: prepared.command.objectId, targetId: prepared.targetId, lineId: prepared.lineId, recordedState, version, width, height, bytes });
}
async function jsonBody(response: Response, signal: AbortSignal): Promise<Record<string, unknown>> {
  const length = response.headers.get('content-length');
  if (response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
      (length !== null && (!/^\d+$/.test(length) || Number(length) > 16384)) || !response.body) {
    void response.body?.cancel().catch(() => {}); return invalid();
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); signal.throwIfAborted(); if (done) break;
      size += value.byteLength; if (size > 16384) return invalid(); chunks.push(value.slice());
    }
    if (length !== null && Number(length) !== size) return invalid();
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid(); return body as Record<string, unknown>;
  } catch (error) { void reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
}
// Unmounted, stateless write transport. No GET, storage, URLs, subscriptions or automatic retry.
// Each operation is explicit. Abort AFTER invocation is unknown, never proof of rollback.
// PUT's durable commandId is server-owned and not exposed by prepare/status; validate its UUID,
// object/target/state/version rather than inventing a client complete command.
export class StockRequestPhotoUploads {
  constructor(private readonly fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init)) {}
  private async send(prepared: Proposal, caller: AbortSignal, complete: boolean): Promise<RequestPhotoWriteOutcome> {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)]);
    if (signal.aborted) return Object.freeze({ outcome: 'not_sent' });
    try {
      const response = await this.fetcher(complete ? `/media/${prepared.command.objectId}/content` : '/media/commands', {
        method: complete ? 'PUT' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
        headers: { 'content-type': complete ? 'application/octet-stream' : 'application/json' },
        body: complete ? uploads.get(prepared)! : prepared.body });
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) { void response.body?.cancel().catch(() => {}); return Object.freeze({ outcome: 'denied' }); }
      if (![200, 400, 404, 409, 413, 415].includes(response.status)) { void response.body?.cancel().catch(() => {}); return Object.freeze({ outcome: 'unknown' }); }
      const body = await jsonBody(response, signal); signal.throwIfAborted();
      const errors: Record<number, readonly string[]> = { 400: ['VALIDATION_ERROR','REQUEST_REJECTED'], 404: ['NOT_FOUND'],
        409: ['IDEMPOTENCY_MISMATCH'], 413: ['FILE_TOO_LARGE','REQUEST_REJECTED'], 415: ['ENCODING_REJECTED','REQUEST_REJECTED'] };
      if (typeof body.error === 'string' && errors[response.status]?.includes(body.error))
        return Object.freeze({ outcome: 'rejected', code: body.error as Extract<RequestPhotoWriteOutcome, { outcome: 'rejected' }>['code'] });
      const applied = response.status === 200 && body.outcome === 'applied', conflict = response.status === 409 && body.outcome === 'version_conflict';
      if ((!applied && !conflict) || typeof body.commandId !== 'string' || !uuid.test(body.commandId) ||
          (!complete && body.commandId !== prepared.command.commandId) || body.objectId !== prepared.command.objectId) return invalid();
      const data = receipt(body.data, prepared), version = complete ? 1 : prepared.command.expectedVersion;
      if (body.version !== data.version || (conflict ? data.version <= version : data.version !== version + 1)) return invalid();
      if (applied) {
        const expectedState = complete ? 'ready' : prepared.command.type === 'media.prepare' ? 'pending' : 'linked';
        if (data.recordedState !== expectedState) return invalid();
        const base = links.get(prepared);
        if (base && (data.width !== base.width || data.height !== base.height || data.bytes !== base.bytes)) return invalid();
      }
      return Object.freeze({ outcome: applied ? 'applied' : 'version_conflict', receipt: data });
    } catch { return Object.freeze({ outcome: 'unknown' }); }
  }
  prepare(prepared: PreparedRequestPhotoUpload, signal: AbortSignal): Promise<RequestPhotoWriteOutcome> {
    if (!uploads.has(prepared)) return invalid(); return this.send(prepared, signal, false);
  }
  complete(prepared: PreparedRequestPhotoUpload, signal: AbortSignal): Promise<RequestPhotoWriteOutcome> {
    if (!uploads.has(prepared)) return invalid(); return this.send(prepared, signal, true);
  }
  link(prepared: PreparedRequestPhotoLink, signal: AbortSignal): Promise<RequestPhotoWriteOutcome> {
    if (!links.has(prepared)) return invalid(); return this.send(prepared, signal, false);
  }
}
