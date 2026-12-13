import { StockRequestReads, StockRequestReadError, readRequestSnapshot } from './reader.js';
import type { RequestSnapshot, RequestPhotoTargets, RequestPhotos, RequestPhoto } from './reader.js';
import { StockRequestPhotoMediaReads } from './photo-media-reader.js';
import type { RequestPhotoMediaStatus } from './photo-media-reader.js';

type Lease = Readonly<object>;
type Operation = 'targets' | 'photos' | 'status' | 'content';
type ErrorCode = StockRequestReadError['code'];
type PhotoUrls = Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'>;
export type StockRequestPhotoState = Readonly<{ phase: 'inactive' | 'ready' | 'denied' | 'disposed';
  context: RequestPhotoTargets | null; lineId: string | null;
  page: RequestPhotos | null; afterId: string; nextAfterId: string;
  selected: RequestPhoto | null; status: RequestPhotoMediaStatus | null; contentUrl: string | null;
  loading: Operation | null; error: ErrorCode | null }>;
const initial = (phase: StockRequestPhotoState['phase']): StockRequestPhotoState => Object.freeze({
  phase, context: null, lineId: null, page: null, afterId: '', nextAfterId: '', selected: null,
  status: null, contentUrl: null, loading: null, error: null,
});

// Unmounted, memory-only owner. Workspace must replace it on COMPLETE scope mismatch,
// invalidate scopeRevision before suspend, and close/open it when its parent detail changes.
// Routes receive actions only and capture lease at render, never lifecycle or write commands.
export class StockRequestPhotoSession {
  readonly actions;
  readonly canRead: boolean;
  #reads: StockRequestReads;
  #media: StockRequestPhotoMediaReads;
  #active = false;
  #revision: number | null = null;
  #lease: Lease | null = null;
  #terminal: 'denied' | 'disposed' | null = null;
  #state = initial('inactive');
  #request: AbortController | null = null;
  #turn = 0;
  #listeners = new Set<() => void>();
  constructor(private readonly locationId: string, permissions: readonly string[], private readonly denied: () => void,
    private readonly scopeRevision: () => number | null,
    fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init),
    private readonly urls: PhotoUrls = { createObjectURL: blob => URL.createObjectURL(blob), revokeObjectURL: url => URL.revokeObjectURL(url) }) {
    this.canRead = ['section.stock', 'stock.read', 'media.read'].every(right => permissions.includes(right));
    this.#reads = new StockRequestReads(locationId, fetcher);
    this.#media = new StockRequestPhotoMediaReads(locationId, fetcher);
    const owner = this;
    this.actions = Object.freeze({
      get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; }, subscribe: this.subscribe,
      open: (request: RequestSnapshot, lineId: string, lease: Lease | null) => this.open(request, lineId, lease),
      selectLine: (lineId: string, lease: Lease | null) => this.selectLine(lineId, lease),
      loadPhotos: (lease: Lease | null, afterId = '') => this.loadPhotos(lease, afterId),
      select: (photoId: string, lease: Lease | null) => this.select(photoId, lease),
      readStatus: (lease: Lease | null) => this.readStatus(lease),
      readContent: (lease: Lease | null) => this.readContent(lease),
      close: (lease: Lease | null) => this.close(lease),
    });
  }
  #syncScope(): void {
    if (this.#active && !this.#terminal && this.#revision !== this.scopeRevision()) this.suspend();
  }
  #allowed(lease: Lease | null): boolean {
    this.#syncScope(); return !!lease && lease === this.#lease && this.#active && !this.#terminal && this.canRead;
  }
  get lease(): Lease | null { this.#syncScope(); return this.#active && !this.#terminal ? this.#lease : null; }
  get snapshot(): StockRequestPhotoState { this.#syncScope(); return this.#state; }
  subscribe = (listener: () => void) => {
    if (this.#terminal === 'disposed') return () => {};
    this.#listeners.add(listener); return () => { this.#listeners.delete(listener); };
  };
  #notify(turn: number): void {
    for (const listener of this.#listeners) { if (this.#turn !== turn) break; listener(); }
  }
  #revoke(url: string | null): void { if (url !== null) this.urls.revokeObjectURL(url); }
  #replace(state: StockRequestPhotoState, request: AbortController | null = null): number {
    const turn = ++this.#turn, previous = this.#request, url = this.#state.contentUrl;
    // Clear DTOs/URL and install the new generation BEFORE abort/revoke callbacks.
    // Reentrant close/suspend or a newer explicit operation must win over this transition.
    this.#request = request; this.#state = Object.freeze(state);
    try { previous?.abort(); } finally { this.#revoke(url); }
    return turn;
  }
  #reset(phase: StockRequestPhotoState['phase']): void {
    this.#active = false; this.#revision = null; this.#lease = null;
    const turn = this.#replace(initial(phase));
    if (this.#turn === turn) this.#notify(turn);
  }
  activate(): void {
    if (this.#terminal) return;
    const revision = this.scopeRevision(); if (revision === null || this.#active && this.#revision === revision) return;
    if (this.#active) {
      const turn = this.#turn + 1; this.suspend(); if (this.#turn !== turn) return;
    }
    if (this.#terminal || this.scopeRevision() !== revision) return;
    if (!this.canRead) { this.#deny(); return; }
    this.#revision = revision; this.#active = true; this.#lease = Object.freeze({});
    const turn = this.#replace(initial('ready')); if (this.#turn === turn) this.#notify(turn);
  }
  suspend(): void { if (!this.#terminal) this.#reset('inactive'); }
  dispose(): void {
    if (this.#terminal === 'disposed') return;
    this.#terminal = 'disposed'; try { this.#reset('disposed'); } finally { this.#listeners.clear(); }
  }
  #deny(): void {
    if (this.#terminal) return;
    this.#terminal = 'denied'; try { this.#reset('denied'); } finally { this.denied(); }
  }
  #change(lease: Lease | null, state: StockRequestPhotoState): void {
    if (!this.#allowed(lease)) return;
    const turn = this.#replace(state); if (this.#turn === turn && this.#allowed(lease)) this.#notify(turn);
  }
  #live(request: AbortController, turn: number, lease: Lease | null): boolean {
    return this.#allowed(lease) && this.#request === request && this.#turn === turn;
  }
  async #read<T>(lease: Lease | null, state: StockRequestPhotoState, read: (signal: AbortSignal) => Promise<T>,
    ready: (value: T, live: () => boolean) => StockRequestPhotoState | null): Promise<void> {
    if (!this.#allowed(lease)) return;
    const request = new AbortController(), turn = this.#replace(state, request);
    const live = () => this.#live(request, turn, lease);
    if (!live()) return; this.#notify(turn); if (!live()) return;
    try {
      const value = await read(request.signal); if (!live()) return;
      const next = ready(value, live); if (next === null || !live()) return;
      this.#state = Object.freeze({ ...next, loading: null, error: null });
    } catch (error) {
      if (!live()) return;
      const code = error instanceof StockRequestReadError ? error.code : 'unavailable';
      if (code === 'denied') this.#deny();
      else { this.#state = Object.freeze({ ...this.#state, loading: null, contentUrl: null, error: code }); this.#notify(turn); }
      return;
    } finally { if (this.#request === request) this.#request = null; }
    // An observer exception is not a transport failure. Keep a published URL owned so
    // close/suspend/dispose can revoke it; never erase the only cleanup reference.
    if (this.#turn === turn && this.#allowed(lease)) this.#notify(turn);
  }
  async open(request: RequestSnapshot, lineId: string, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease)) return;
    let verified: RequestSnapshot;
    try {
      verified = readRequestSnapshot(request, this.locationId);
      if (!verified.data.lines.some(line => line.id === lineId)) throw new StockRequestReadError('invalid_query');
    } catch { throw new StockRequestReadError('invalid_query'); }
    await this.#read(lease, { ...initial('ready'), lineId, loading: 'targets' },
      signal => this.#reads.photoTargets(verified, signal), context => ({ ...this.#state, context }));
  }
  selectLine(lineId: string, lease: Lease | null): void {
    if (!this.#allowed(lease) || !this.#state.context) return;
    if (!this.#state.context.targets.some(target => target.lineId === lineId)) throw new StockRequestReadError('invalid_query');
    this.#change(lease, { ...initial('ready'), context: this.#state.context, lineId });
  }
  async loadPhotos(lease: Lease | null, afterId = ''): Promise<void> {
    if (!this.#allowed(lease) || !this.#state.context || !this.#state.lineId) return;
    const context = this.#state.context, lineId = this.#state.lineId;
    await this.#read(lease, { ...initial('ready'), context, lineId, afterId, loading: 'photos' },
      signal => this.#reads.photos(context, afterId, signal), page => ({ ...this.#state,
        // Cursor and hasMore belong to the whole request. An empty filtered line can still
        // have another page; never derive its next cursor from the visible photos alone.
        nextAfterId: page.photos.at(-1)?.id ?? '',
        page: Object.freeze({ photos: Object.freeze(page.photos.filter(photo => photo.lineId === lineId)), hasMore: page.hasMore }) }));
  }
  select(photoId: string, lease: Lease | null): void {
    if (!this.#allowed(lease)) return;
    const selected = this.#state.page?.photos.find(photo => photo.id === photoId);
    if (!selected || selected.lineId !== this.#state.lineId) throw new StockRequestReadError('invalid_query');
    this.#change(lease, { ...this.#state, selected, status: null, contentUrl: null, loading: null, error: null });
  }
  async readStatus(lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || !this.#state.context || !this.#state.selected) return;
    const context = this.#state.context, selected = this.#state.selected;
    await this.#read(lease, { ...this.#state, status: null, contentUrl: null, loading: 'status', error: null },
      signal => this.#media.status(context, selected, signal), status => ({ ...this.#state, status }));
  }
  async readContent(lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || !this.#state.context || !this.#state.selected) return;
    const context = this.#state.context, selected = this.#state.selected;
    await this.#read(lease, { ...this.#state, status: null, contentUrl: null, loading: 'content', error: null },
      signal => this.#media.content(context, selected, signal), (content, live) => {
        const contentUrl = this.urls.createObjectURL(content.blob);
        if (!live()) { this.#revoke(contentUrl); return null; }
        return { ...this.#state, contentUrl };
      });
  }
  close(lease: Lease | null): void { this.#change(lease, initial('ready')); }
}
