import type { TodayStaffState } from '../../catalog/today/standalone.js';
import type { Command } from '../../platform/commands.js';
import type { CatalogOption } from '../order-editor/client.js';
import { staffFetch } from '../shell/staff-api.js';

export type TodaySelection = { offerId: string; cardId: string; variantId: string; variantRevision: string; bouquetId: string };
export type TodayVariantPage = { options: CatalogOption[]; nextAfter: string | null };
export type TodayBouquetPage = { bouquets: { id: string; name: string }[]; nextAfter: string | null };
type Action = 'draft' | 'approve' | 'publish' | 'unpublish';
export type TodayPhotoKey = { offerId: string; generation: string; revision: string };
export type TodayPhotoChoice = TodayPhotoKey & { file: File };
const publication = '/today/publication';
const photoCommands = '/today/photo-commands';
export const photoLimit = 10 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export class TodayRequestError extends Error {
  constructor(readonly status: number) { super('TODAY_REQUEST_FAILED'); }
}
export function todayClient(fetcher: typeof fetch = staffFetch) {
  async function send<T>(path: string, signal: AbortSignal, method: 'GET' | 'POST' | 'PUT' = 'GET', body?: object): Promise<T> {
    signal.throwIfAborted();
    const response = await fetcher(path, {
      method, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), credentials: 'same-origin',
      cache: 'no-store', redirect: 'error',
      ...(method === 'GET' ? {} : { headers: { 'content-type': method === 'PUT' ? 'application/octet-stream' : 'application/json' },
        body: method === 'PUT' ? body as Blob : JSON.stringify(body) }),
    });
    if (!response.ok) throw new TodayRequestError(response.status);
    const data: unknown = await response.json();
    signal.throwIfAborted();
    if (!data || typeof data !== 'object') throw new TodayRequestError(502);
    return data as T;
  }
  const command = (type: string, objectId: string, expectedVersion: number, payload: Command['payload']): Command => ({
    schemaVersion: 1, commandId: crypto.randomUUID(), type, objectId, expectedVersion, payload,
  });
  const action = (name: 'prepare' | 'approve', key: TodayPhotoKey, signal: AbortSignal) =>
    send<{ outcome: string; targetKind?: string; targetId?: string }>(photoCommands, signal, 'POST', { action: name, ...key });
  async function upload(key: TodayPhotoKey, file: File, signal: AbortSignal) {
    if (file.size < 12 || file.size > photoLimit) throw new TodayRequestError(413);
    const blob = file.slice();
    const bytes = await blob.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const sourceHash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    const prepared = await action('prepare', key, signal);
    const { targetKind, targetId } = prepared;
    if (prepared.outcome !== 'prepared' || targetKind !== 'today-offer-photo' || !targetId || !uuid.test(targetId)) {
      throw new TodayRequestError(502);
    }
    const mediaId = crypto.randomUUID();
    await send('/media/commands', signal, 'POST',
      command('media.prepare', mediaId, 0, { targetKind, targetId, sourceBytes: blob.size, sourceHash }));
    await send('/media/' + mediaId + '/content', signal, 'PUT', blob);
    await send('/media/commands', signal, 'POST', command('media.link', mediaId, 2, {}));
  }
  const after = (cursor: string | null) => cursor ? '?after=' + encodeURIComponent(cursor) : '';
  return {
    read: (signal: AbortSignal) => send<TodayStaffState>(publication, signal),
    variants: (cursor: string | null, signal: AbortSignal) =>
      send<TodayVariantPage>(publication + '/variants' + after(cursor), signal),
    bouquets: (cursor: string | null, signal: AbortSignal) =>
      send<TodayBouquetPage>('/bouquets/assembly/storefront' + after(cursor), signal),
    change(action: Action, state: TodayStaffState, payload: Command['payload'], signal: AbortSignal) {
      return send(publication + '/commands', signal, 'POST',
        command('today.publication.' + action, state.publicationId, state.version, { ...payload, generation: state.generation }));
    },
    async previewPhoto(key: TodayPhotoKey, signal: AbortSignal) {
      const response = await fetcher('/today/photo-preview?' + new URLSearchParams(key), {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      if (!response.ok) throw new TodayRequestError(response.status);
      const blob = await response.blob();
      signal.throwIfAborted();
      if (blob.type !== 'image/webp' || blob.size === 0 || blob.size > photoLimit) throw new TodayRequestError(502);
      return blob;
    },
    approvePhoto: (key: TodayPhotoKey, signal: AbortSignal) => action('approve', key, signal),
    upload,
  };
}
