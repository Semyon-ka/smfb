import { exact, isUuid } from '../../customers/schema.js';
import { frozen, readIncomingPhotoRef } from './protocol.js';
import type { IncomingPhotoRef } from './protocol.js';
import type { Command } from '../../platform/commands.js';

// Stateless, bounded transport for the existing MediaService. ChatSession owns intent/lifecycle.
export const photoLimit = 10 * 1024 * 1024;
export class PhotoError extends Error {
  constructor(readonly code: 'denied' | 'rejected' | 'unavailable') { super(code); }
}
const invalid = (): never => { throw new PhotoError('unavailable'); };
export const photoPath = (id: string, identityId: string): string => `/media/${id}/content/chat-identity/${identityId}`;
export const incomingPhotoKey = (ref: IncomingPhotoRef): string => `incoming:${ref.sequence}:${ref.revision}:${ref.mediaIndex}`;
export function incomingPhotoPath(identityId: string, input: IncomingPhotoRef): string {
  if (!isUuid(identityId)) return invalid();
  const ref = readIncomingPhotoRef(input);
  return `/ui/chats/conversations/${identityId}/incoming-media/${ref.sequence}/${ref.revision}/${ref.mediaIndex}`;
}
export async function photoHash(bytes: ArrayBuffer, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const digest = await crypto.subtle.digest('SHA-256', bytes); signal.throwIfAborted();
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
export function mediaCommand(type: 'media.prepare' | 'media.link', id: string, payload: Command['payload']): Command {
  return frozen({ schemaVersion: 1, commandId: crypto.randomUUID(), objectId: id, type, expectedVersion: type === 'media.prepare' ? 0 : 2, payload });
}
async function body(response: Response, signal: AbortSignal, maximum: number, mime: string): Promise<Uint8Array<ArrayBuffer>> {
  const length = response.headers.get('content-length');
  if (response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== mime || !response.body ||
    length !== null && (!/^\d+$/.test(length) || Number(length) > maximum)) {
    void response.body?.cancel().catch(() => {}); return invalid();
  }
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
  } catch (error) { void reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
}
function denied(response: Response): void {
  if (response.status === 401 || response.status === 403) {
    void response.body?.cancel().catch(() => {}); throw new PhotoError('denied');
  }
}
async function json(response: Response, signal: AbortSignal): Promise<unknown> {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await body(response, signal, 16384, 'application/json')));
}
export type PhotoMetadata = Readonly<{ id: string; targetKind: 'chat-identity'; targetId: string;
  state: 'pending' | 'ready' | 'linked' | 'expired'; version: number; width: number | null; height: number | null; bytes: number }>;
function metadata(v: unknown, id: string, identityId: string): PhotoMetadata {
  const int = (n: unknown, min: number, max: number) => Number.isSafeInteger(n) && Number(n) >= min && Number(n) <= max;
  if (!exact(v, ['id', 'targetKind', 'targetId', 'state', 'version', 'width', 'height', 'bytes']) || v.id !== id || v.targetKind !== 'chat-identity' ||
    v.targetId !== identityId || !['pending', 'ready', 'linked', 'expired'].includes(String(v.state)) || !int(v.bytes, 0, photoLimit) ||
    v.version !== (v.state === 'pending' ? 1 : v.state === 'ready' ? 2 : v.state === 'linked' ? 3 : v.version) || !int(v.version, 1, 3)) return invalid();
  if (v.state === 'pending' || v.state === 'expired') {
    if (v.width !== null || v.height !== null || v.bytes !== 0) return invalid();
  } else if (!int(v.width, 1, 12000) || !int(v.height, 1, 12000) || Number(v.width) * Number(v.height) > 24000000 || Number(v.bytes) < 12) return invalid();
  return frozen(structuredClone(v) as PhotoMetadata);
}
export async function photoWrite(request: typeof fetch, identityId: string, id: string, command: Command, blob: Blob | null, signal: AbortSignal): Promise<PhotoMetadata> {
  signal.throwIfAborted();
  const response = await request(blob ? `/media/${id}/content` : '/media/commands', {
    method: blob ? 'PUT' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
    headers: { 'content-type': blob ? 'application/octet-stream' : 'application/json' }, body: blob ?? JSON.stringify(command) });
  signal.throwIfAborted(); denied(response);
  const v = await json(response, signal); signal.throwIfAborted();
  const errors: Record<number, string[]> = { 400: ['VALIDATION_ERROR', 'REQUEST_REJECTED'], 404: ['NOT_FOUND'],
    409: ['IDEMPOTENCY_MISMATCH'], 413: ['FILE_TOO_LARGE', 'REQUEST_REJECTED'], 415: ['ENCODING_REJECTED', 'REQUEST_REJECTED'] };
  if (exact(v, ['error']) && typeof v.error === 'string' && errors[response.status]?.includes(v.error)) throw new PhotoError('rejected');
  // Complete's commandId belongs to the server's durable intent, not to the browser.
  if (response.status !== 200 || !exact(v, ['commandId', 'objectId', 'version', 'outcome', 'data']) || !isUuid(v.commandId) ||
    !blob && v.commandId !== command.commandId || v.objectId !== id || v.outcome !== 'applied') return invalid();
  const data = metadata(v.data, id, identityId), expected = blob ? 'ready' : command.type === 'media.prepare' ? 'pending' : 'linked';
  if (data.state !== expected || v.version !== data.version) return invalid(); return data;
}
export async function photoStatus(request: typeof fetch, identityId: string, id: string, signal: AbortSignal): Promise<PhotoMetadata> {
  const response = await request(`/media/${id}/status`, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
  signal.throwIfAborted(); denied(response); if (response.status !== 200) return invalid();
  const v = await json(response, signal); signal.throwIfAborted();
  if (!exact(v, ['id', 'targetKind', 'targetId', 'state', 'version', 'width', 'height', 'bytes', 'availability', 'expiresAt'])) return invalid();
  const { availability, expiresAt, ...raw } = v, data = metadata(raw, id, identityId);
  if (availability !== 'available' || !['ready', 'linked'].includes(data.state) ||
    (data.state === 'linked' ? expiresAt !== null : !Number.isSafeInteger(expiresAt) || Number(expiresAt) < 0)) return invalid();
  return data;
}
export async function photoContent(request: typeof fetch, identityId: string, id: string, signal: AbortSignal): Promise<string> {
  return normalizedContent(request, photoPath(id, identityId), signal);
}
export async function incomingPhotoContent(request: typeof fetch, identityId: string, ref: IncomingPhotoRef, signal: AbortSignal): Promise<void> {
  await normalizedContent(request, incomingPhotoPath(identityId, ref), signal);
}
async function normalizedContent(request: typeof fetch, path: string, signal: AbortSignal): Promise<string> {
  const response = await request(path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
  signal.throwIfAborted(); denied(response); if (response.status !== 200) return invalid();
  const bytes = await body(response, signal, photoLimit, 'image/webp'), ascii = (a: number, b: number) => String.fromCharCode(...bytes.subarray(a, b));
  if (bytes.length < 12 || ascii(0, 4) !== 'RIFF' || ascii(8, 12) !== 'WEBP' || new DataView(bytes.buffer).getUint32(4, true) + 8 !== bytes.length) return invalid();
  return photoHash(bytes.buffer, signal);
}
