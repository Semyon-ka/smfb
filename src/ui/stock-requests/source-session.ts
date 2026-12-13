import { StockRequestReadError } from './reader.js';
import { StockSourceReads, validateSourceProductId } from './source-reader.js';
import type { StockSource, StockSources, SourceProduct, SourceProducts } from './source-reader.js';

type Lease = Readonly<object>;
type Operation = 'sources' | 'search' | 'product';
type ReadIntent = Readonly<{ kind: 'sources' } | { kind: 'search'; sourceId: string } |
  { kind: 'product'; sourceId: string; productId: string }>;
export type StockSourceState = Readonly<{ phase: 'inactive' | 'ready' | 'denied' | 'disposed';
  query: string; sources: StockSources | null; sourcesAfterId: string; nextSourcesAfterId: string;
  source: StockSource | null; page: SourceProducts | null; afterId: string; nextAfterId: string;
  product: SourceProduct | null; readIntent: ReadIntent | null; loading: Operation | null; error: StockRequestReadError['code'] | null }>;
const initial = (phase: StockSourceState['phase'], query = ''): StockSourceState => Object.freeze({
  phase, query, sources: null, sourcesAfterId: '', nextSourcesAfterId: '', source: null,
  page: null, afterId: '', nextAfterId: '', product: null, readIntent: null, loading: null, error: null,
});
const withoutProducts = (state: StockSourceState): StockSourceState => ({ ...state,
  page: null, afterId: '', nextAfterId: '', product: null, readIntent: null, loading: null, error: null });

// Memory-only owner, not a mounted page. Workspace owns the COMPLETE scope and replaces
// this instance on any mismatch. Routes capture a lease and receive only the read facade.
export class StockSourceSession {
  readonly actions;
  readonly canRead: boolean;
  #reads: StockSourceReads;
  #active = false;
  #revision: number | null = null;
  #lease: Lease | null = null;
  #terminal: 'denied' | 'disposed' | null = null;
  #state = initial('inactive');
  #query = '';
  #request: AbortController | null = null;
  #turn = 0;
  #listeners = new Set<() => void>();
  constructor(locationId: string, permissions: readonly string[], private readonly denied: () => void,
    private readonly scopeRevision: () => number | null,
    fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    this.canRead = ['section.stock', 'stock.read', 'stock.sources.read'].every(right => permissions.includes(right));
    this.#reads = new StockSourceReads(locationId, fetcher);
    const owner = this;
    this.actions = Object.freeze({
      get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; }, subscribe: this.subscribe,
      loadSources: (lease: Lease | null, afterId = '') => this.loadSources(lease, afterId),
      selectSource: (sourceId: string, lease: Lease | null) => this.selectSource(sourceId, lease),
      editQuery: (query: string, lease: Lease | null) => this.editQuery(query, lease),
      search: (lease: Lease | null, afterId = '') => this.search(lease, afterId),
      readProduct: (productId: string, lease: Lease | null) => this.readProduct(productId, lease),
      clear: (lease: Lease | null) => this.clear(lease),
    });
  }
  #syncScope(): void {
    if (this.#active && !this.#terminal && this.#revision !== this.scopeRevision()) this.suspend();
  }
  #allowed(lease: Lease | null): boolean {
    this.#syncScope(); return !!lease && lease === this.#lease && this.#active && !this.#terminal && this.canRead;
  }
  get lease(): Lease | null { this.#syncScope(); return this.#active && !this.#terminal ? this.#lease : null; }
  get snapshot(): StockSourceState { this.#syncScope(); return this.#state; }
  subscribe = (listener: () => void) => {
    if (this.#terminal === 'disposed') return () => {};
    this.#listeners.add(listener); return () => { this.#listeners.delete(listener); };
  };
  #notify(turn: number): void {
    for (const listener of this.#listeners) { if (this.#turn !== turn) break; listener(); }
  }
  #replace(state: StockSourceState, request: AbortController | null = null): number {
    const turn = ++this.#turn, previous = this.#request;
    // New/cleared state wins BEFORE synchronous abort callbacks can issue another intent.
    this.#request = request; this.#state = Object.freeze(state); previous?.abort(); return turn;
  }
  #reset(phase: StockSourceState['phase']): void {
    this.#active = false; this.#revision = null; this.#lease = null;
    const turn = this.#replace(initial(phase)); if (this.#turn === turn) this.#notify(turn);
  }
  activate(): void {
    if (this.#terminal) return;
    const revision = this.scopeRevision(); if (revision === null || this.#active && this.#revision === revision) return;
    if (this.#active) { const turn = this.#turn + 1; this.suspend(); if (this.#turn !== turn) return; }
    if (this.#terminal || this.scopeRevision() !== revision) return;
    if (!this.canRead) { this.#deny(); return; }
    this.#revision = revision; this.#active = true; this.#lease = Object.freeze({});
    const turn = this.#replace(initial('ready', this.#query)); if (this.#turn === turn) this.#notify(turn);
  }
  suspend(): void { if (!this.#terminal) this.#reset('inactive'); }
  dispose(): void {
    if (this.#terminal === 'disposed') return;
    this.#terminal = 'disposed'; this.#query = '';
    try { this.#reset('disposed'); } finally { this.#listeners.clear(); }
  }
  #deny(): void {
    if (this.#terminal) return;
    this.#terminal = 'denied'; this.#query = ''; try { this.#reset('denied'); } finally { this.denied(); }
  }
  #change(lease: Lease | null, state: StockSourceState): void {
    if (!this.#allowed(lease)) return;
    const turn = this.#replace(state); if (this.#turn === turn && this.#allowed(lease)) this.#notify(turn);
  }
  async #read<T>(lease: Lease | null, state: StockSourceState, read: (signal: AbortSignal) => Promise<T>,
    ready: (value: T) => StockSourceState): Promise<void> {
    if (!this.#allowed(lease)) return;
    const request = new AbortController(), turn = this.#replace(state, request);
    const live = () => this.#allowed(lease) && this.#request === request && this.#turn === turn;
    if (!live()) return; this.#notify(turn); if (!live()) return;
    try {
      const value = await read(request.signal); if (!live()) return;
      this.#state = Object.freeze({ ...ready(value), loading: null, error: null });
    } catch (error) {
      if (!live()) return;
      const code = error instanceof StockRequestReadError ? error.code : 'unavailable';
      if (code === 'denied') this.#deny();
      else { this.#state = Object.freeze({ ...this.#state, loading: null, error: code }); this.#notify(turn); }
      return;
    } finally { if (this.#request === request) this.#request = null; }
    // Observer exceptions are not transport failures; keep the safe published state.
    if (this.#turn === turn && this.#allowed(lease)) this.#notify(turn);
  }
  async loadSources(lease: Lease | null, afterId = ''): Promise<void> {
    if (!this.#allowed(lease)) return;
    if (afterId !== '' && (!this.#state.sources?.hasMore || afterId !== this.#state.nextSourcesAfterId)) throw new StockRequestReadError('invalid_query');
    await this.#read(lease, { ...initial('ready', this.#query), sourcesAfterId: afterId, loading: 'sources',
      readIntent: Object.freeze({ kind: 'sources' }) },
      signal => this.#reads.sources(afterId, signal), sources => ({ ...this.#state, sources,
        nextSourcesAfterId: sources.hasMore ? sources.sources.at(-1)!.id : '' }));
  }
  selectSource(sourceId: string, lease: Lease | null): void {
    if (!this.#allowed(lease)) return;
    const source = this.#state.sources?.sources.find(item => item.id === sourceId);
    if (!source) throw new StockRequestReadError('invalid_query');
    this.#change(lease, { ...withoutProducts(this.#state), source });
  }
  editQuery(query: string, lease: Lease | null): void {
    if (!this.#allowed(lease)) return;
    if (typeof query !== 'string' || query.length > 200) throw new StockRequestReadError('invalid_query');
    try { encodeURIComponent(query); } catch { throw new StockRequestReadError('invalid_query'); }
    this.#query = query; this.#change(lease, { ...withoutProducts(this.#state), query });
  }
  async search(lease: Lease | null, afterId = ''): Promise<void> {
    if (!this.#allowed(lease) || !this.#state.source) return;
    if (afterId !== '' && (!this.#state.page?.hasMore || afterId !== this.#state.nextAfterId)) throw new StockRequestReadError('invalid_query');
    const source = this.#state.source.id, query = this.#query;
    await this.#read(lease, { ...withoutProducts(this.#state), afterId, loading: 'search',
      readIntent: Object.freeze({ kind: 'search', sourceId: source }) },
      signal => this.#reads.search(source, { query, afterId }, signal), page => ({ ...this.#state, page,
        nextAfterId: page.hasMore ? page.products.at(-1)!.id : '' }));
  }
  async readProduct(productId: string, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || !this.#state.source) return;
    // Retain only a bounded, validated ID; route unmounts cannot lose an explicit retry.
    validateSourceProductId(productId);
    const source = this.#state.source.id;
    await this.#read(lease, { ...withoutProducts(this.#state), loading: 'product',
      readIntent: Object.freeze({ kind: 'product', sourceId: source, productId }) },
      signal => this.#reads.product(source, productId, signal), product => ({ ...this.#state, product }));
  }
  clear(lease: Lease | null): void {
    if (!this.#allowed(lease)) return;
    this.#query = ''; this.#change(lease, initial('ready'));
  }
}
