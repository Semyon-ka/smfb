import type { ShellContext } from '../shell/workspace.js';
import { requestSignal } from '../request-signal.js';
import { boundedBytes, photoJson, readPhotos, readPhotoStatus } from '../receipt-editor/photos.js';
import type { ReceiptPhoto } from '../receipt-editor/photos.js';
import { isUuid, record } from '../../stock/schema.js';

type Lease = Readonly<object>;
type Operation = 'prepare' | 'complete' | 'link';
type Intent = Readonly<{ operation: Operation; id: string; commandId: string; body: string }>;
type State = Readonly<{ phase: 'inactive' | 'ready' | 'hashing' | 'prepared' | 'saving' | 'unknown' | 'checking' | 'linked' | 'error' | 'disposed'; items: readonly ReceiptPhoto[]; hasMore: boolean; url: string | null; issue: string | null }>;
const empty = (phase: State['phase']): State => Object.freeze({ phase, items: [], hasMore: false, url: null, issue: null });
const hidden = empty('inactive');
const makeIntent = (operation: 'prepare' | 'link', id: string, targetId: string, source?: { bytes: number; hash: string }): Intent => {
  const commandId = crypto.randomUUID();
  const command = { schemaVersion: 1, commandId, objectId: id, expectedVersion: operation === 'prepare' ? 0 : 2, type: `media.${operation}`, payload: operation === 'prepare' ? { targetKind: 'stock-writeoff', targetId, sourceBytes: source!.bytes, sourceHash: source!.hash } : {} };
  return Object.freeze({ operation, id, commandId, body: JSON.stringify(command) });
};
export class WriteoffPhotoSession {
  readonly actions; readonly canRead: boolean; readonly canWrite: boolean;
  #state = empty('inactive'); #lease: Lease | null = null; #revision: number | null = null; #terminal = false; #pending: AbortController | null = null;
  #contentPending: AbortController | null = null;
  #target: string | null = null; #intent: Intent | null = null; #blob: Blob | null = null; #recovery = false; #listeners = new Set<() => void>();
  #composerClosed = false;
  constructor(context: ShellContext, private readonly denied: () => void, private readonly verified: () => number | null, private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init), mode: 'edit' | 'read' = 'edit') {
    const rights = context.access.permissions; this.canRead = ['section.stock','stock.read','media.read'].every(r => rights.includes(r)); this.canWrite = mode === 'edit' && this.canRead && ['stock.writeoff','media.write'].every(r => rights.includes(r));
    const self = this; this.actions = Object.freeze({ get snapshot() { return self.snapshot; }, get lease() { return self.lease; }, get canWrite() { return self.canWrite && !self.#composerClosed; }, subscribe: this.subscribe, file: (file: Blob, lease: Lease | null) => this.file(file, lease), add: (lease: Lease | null) => this.add(lease), leave: (lease: Lease | null) => this.leave(lease), closePreview: (lease: Lease | null) => this.closePreview(lease), list: (lease: Lease | null, next = false) => this.list(lease, next), content: (id: string, lease: Lease | null) => this.content(id, lease) });
  }
  #live() { return !this.#terminal && this.#lease !== null && this.#revision !== null && this.#revision === this.verified(); }
  #allowed(lease: Lease | null, write = false) { return !!lease && lease === this.#lease && this.#live() && this.canRead && (!write || this.canWrite && !this.#composerClosed); }
  get lease() { return this.#live() ? this.#lease : null; }
  get snapshot() { return this.#terminal || this.#live() ? this.#state : hidden; }
  subscribe = (fn: () => void) => { if (this.#terminal) return () => {}; this.#listeners.add(fn); return () => { this.#listeners.delete(fn); }; };
  #publish(patch: Partial<State>) { this.#state = Object.freeze({ ...this.#state, ...patch }); const state = this.#state; let failure: unknown; for (const fn of this.#listeners) { if (state !== this.#state) break; try { fn(); } catch (error) { failure ??= error; } } if (failure) throw failure; }
  #dropUrl() { if (this.#state.url) URL.revokeObjectURL(this.#state.url); }
  activate(target: string) { if (this.#terminal || this.#lease || !this.canRead || !isUuid(target)) return; const revision = this.verified(); if (revision === null || this.#target && this.#target !== target) return; this.#target = target; this.#revision = revision; this.#lease = Object.freeze({}); this.#state = empty(this.#recovery ? 'unknown' : 'ready'); this.#recovery = false; this.#publish({}); }
  suspend() { if (this.#terminal || !this.#lease) return; const pending = this.#pending; this.#recovery = ['saving','unknown','checking'].includes(this.#state.phase) && !!this.#intent; this.#pending = null; this.#contentPending = null; this.#lease = null; this.#revision = null; this.#dropUrl(); if (!this.#recovery) { this.#intent = null; this.#blob = null; } this.#state = empty('inactive'); pending?.abort(); this.#publish({}); }
  dispose() { if (this.#terminal) return; const pending = this.#pending; this.#terminal = true; this.#pending = null; this.#contentPending = null; this.#lease = null; this.#revision = null; this.#dropUrl(); this.#intent = null; this.#blob = null; this.#target = null; this.#recovery = false; this.#state = empty('disposed'); pending?.abort(); try { this.#publish({}); } finally { this.#listeners.clear(); } }
  leave(lease: Lease | null) { if (!this.#allowed(lease, true) || this.#pending || this.#state.phase !== 'unknown') return; this.#composerClosed = true; this.#intent = null; this.#blob = null; this.#recovery = false; this.#publish({ phase: 'ready', issue: null }); }
  closePreview(lease: Lease | null) { if (!this.#allowed(lease)) return; const pending = this.#contentPending; this.#contentPending = null; if (pending && this.#pending === pending) this.#pending = null; this.#dropUrl(); if (pending || this.#state.url) this.#publish({ phase: pending ? 'ready' : this.#state.phase, url: null }); pending?.abort(); }
  async file(file: Blob, lease: Lease | null) {
    if (!this.#allowed(lease, true) || this.#pending || !this.#target || ['saving','unknown','checking'].includes(this.#state.phase)) return;
    const pending = new AbortController(); this.#pending = pending; this.#intent = null; this.#blob = null; this.#dropUrl(); this.#publish({ phase: 'hashing', url: null, issue: null }); const live = () => this.#pending === pending && this.#allowed(lease, true);
    try { const blob = Blob.prototype.slice.call(file, 0); if (blob.size < 12 || blob.size > 10 * 1024 * 1024) throw Error(); const bytes = await blob.arrayBuffer(); pending.signal.throwIfAborted(); const header = new Uint8Array(bytes); if (header[0] !== 255 || header[1] !== 216 || header[2] !== 255) throw Error();
      const digest = await crypto.subtle.digest('SHA-256', bytes); pending.signal.throwIfAborted(); if (!live()) return; const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join(''); this.#blob = blob; this.#intent = makeIntent('prepare', crypto.randomUUID(), this.#target, { bytes: blob.size, hash }); this.#pending = null; this.#publish({ phase: 'prepared' });
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'error', issue: 'Выберите JPEG от 12 байт до 10 МБ.' }); }
  }
  async add(lease: Lease | null) {
    if (!this.#allowed(lease, true) || this.#pending || !this.#target || !this.#intent || !['prepared','unknown'].includes(this.#state.phase)) return;
    while (this.#allowed(lease, true) && this.#intent && !this.#pending) {
      const intent: Intent = this.#intent, pending = new AbortController(), wasUnknown = this.#state.phase === 'unknown'; this.#pending = pending; this.#publish({ phase: 'saving', issue: null }); const live = () => this.#pending === pending && this.#allowed(lease, true); if (!live()) return; const signal = requestSignal(pending.signal, 10000);
      try { const response = await this.fetcher(intent.operation === 'complete' ? '/media/' + intent.id + '/content' : '/media/commands', { method: intent.operation === 'complete' ? 'PUT' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal, headers: { 'content-type': intent.operation === 'complete' ? 'application/octet-stream' : 'application/json' }, body: intent.operation === 'complete' ? this.#blob : intent.body }); signal.throwIfAborted();
        if ([401,403].includes(response.status)) { void response.body?.cancel().catch(() => {}); if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; }
        const raw = await photoJson(response, signal); signal.throwIfAborted(); if (!record(raw)) throw Error();
        const rejected: Record<number, readonly string[]> = { 400: ['VALIDATION_ERROR','FILE_SIZE_MISMATCH','REQUEST_REJECTED'], 404: ['NOT_FOUND'], 409: ['IDEMPOTENCY_MISMATCH'], 413: ['FILE_TOO_LARGE','REQUEST_REJECTED'], 415: ['ENCODING_REJECTED','REQUEST_REJECTED'] };
        if (!wasUnknown && typeof raw.error === 'string' && rejected[response.status]?.includes(raw.error)) { if (!live()) return; this.#pending = null; this.#intent = null; this.#blob = null; this.#publish({ phase: 'error', issue: 'Сервер отклонил фото. Проверьте файл и попробуйте снова.' }); return; }
        if (response.status !== 200 || raw.outcome !== 'applied' || raw.objectId !== intent.id || (intent.operation !== 'complete' && raw.commandId !== intent.commandId) || !record(raw.data) || raw.data.targetKind !== 'stock-writeoff' || raw.data.targetId !== this.#target) throw Error();
        const expected = intent.operation === 'prepare' ? 'pending' : intent.operation === 'complete' ? 'ready' : 'linked', version = intent.operation === 'prepare' ? 1 : intent.operation === 'complete' ? 2 : 3;
        const parsed = readPhotoStatus({ ...raw.data, targetKind: 'stock-receipt', availability: expected === 'pending' ? 'pending' : 'available', expiresAt: expected === 'linked' ? null : 0 }, { id: intent.id, targetId: this.#target, recordedState: 'pending', version: 1 });
        if (raw.version !== version || parsed.version !== version || parsed.recordedState !== expected) throw Error(); if (!live()) return;
        this.#pending = null;
        if (intent.operation === 'prepare') this.#intent = Object.freeze({ ...intent, operation: 'complete' });
        else if (intent.operation === 'complete') { this.#publish({ phase: 'checking' }); await this.#linkAfterStatus(intent.id, lease); return; }
        else { this.#intent = null; this.#blob = null; this.#publish({ phase: 'linked', issue: null }); return; }
        if (wasUnknown && !this.#allowed(lease, true)) return;
      } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'unknown', issue: 'Ответ не подтверждён. Повторите то же действие с фото.' }); return; }
    }
  }
  async #linkAfterStatus(id: string, lease: Lease | null) {
    if (!this.#allowed(lease, true) || !this.#target || this.#pending) return; const pending = new AbortController(); this.#pending = pending; const live = () => this.#pending === pending && this.#allowed(lease, true); const signal = requestSignal(pending.signal, 10000);
    try { const response = await this.fetcher('/media/' + id + '/status', { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }); signal.throwIfAborted(); if ([401,403].includes(response.status)) { if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; } if (response.status !== 200) throw Error();
      const raw = await photoJson(response, signal); if (!record(raw) || raw.targetKind !== 'stock-writeoff') throw Error(); const parsed = readPhotoStatus({ ...raw, targetKind: 'stock-receipt' }, { id, targetId: this.#target, recordedState: 'ready', version: 2 });
      if (parsed.recordedState !== 'ready' || parsed.version !== 2 || parsed.availability !== 'available') throw Error(); if (!live()) return; this.#pending = null; this.#intent = makeIntent('link', id, this.#target); this.#state = Object.freeze({ ...this.#state, phase: 'prepared' }); await this.add(lease);
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'unknown', issue: 'Фото загружено, но не прикреплено. Повторите то же действие.' }); }
  }
  async list(lease: Lease | null, next = false) {
    if (!this.#allowed(lease) || this.#pending || !this.#target || ['hashing','prepared','saving','unknown','checking'].includes(this.#state.phase) || next && !this.#state.hasMore) return;
    const after = next ? this.#state.items.at(-1)?.id ?? '' : '', pending = new AbortController(); this.#pending = pending; this.#dropUrl(); this.#publish({ phase: 'checking', url: null, issue: null }); const live = () => this.#pending === pending && this.#allowed(lease); const signal = requestSignal(pending.signal, 10000);
    try { const response = await this.fetcher('/stock/writeoffs/' + this.#target + '/photos' + (after ? '?after=' + after : ''), { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }); signal.throwIfAborted(); if ([401,403].includes(response.status)) { if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; } if (response.status !== 200) throw Error();
      const page = readPhotos(await photoJson(response, signal), this.#target, after); if (!live()) return; this.#pending = null; this.#publish({ phase: 'ready', items: page.photos, hasMore: page.hasMore });
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'error', items: [], hasMore: false, issue: 'Не удалось получить список фото.' }); }
  }
  async content(id: string, lease: Lease | null) {
    if (!this.#allowed(lease) || this.#pending || !this.#target || !this.#state.items.some(p => p.id === id && p.recordedState === 'linked') || ['hashing','prepared','saving','unknown','checking'].includes(this.#state.phase)) return;
    const pending = new AbortController(); this.#pending = pending; this.#contentPending = pending; this.#dropUrl(); this.#publish({ phase: 'checking', url: null, issue: null }); const live = () => this.#pending === pending && this.#allowed(lease); if (!live()) return; const signal = requestSignal(pending.signal, 10000);
    try { const response = await this.fetcher('/media/' + id + '/content/stock-writeoff/' + this.#target, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }); signal.throwIfAborted(); if ([401,403].includes(response.status)) { if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; } if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0]?.trim() !== 'image/webp') throw Error();
      const bytes = await boundedBytes(response, signal, 10 * 1024 * 1024); if (bytes.length < 12 || String.fromCharCode(...bytes.slice(0,4)) !== 'RIFF' || String.fromCharCode(...bytes.slice(8,12)) !== 'WEBP' || new DataView(bytes.buffer).getUint32(4,true) + 8 !== bytes.length) throw Error(); if (!live()) return; const url = URL.createObjectURL(new Blob([bytes], { type: 'image/webp' })); if (!live()) { URL.revokeObjectURL(url); return; } this.#pending = null; this.#contentPending = null; this.#publish({ phase: 'ready', url });
    } catch { if (!live()) return; this.#pending = null; this.#contentPending = null; this.#publish({ phase: 'error', url: null, issue: 'Не удалось открыть фото.' }); }
  }
}
