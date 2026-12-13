import { StockRequestReads, StockRequestReadError } from './reader.js';
import type { RequestStatus, RequestPage, RequestSnapshot, RequestHistory, RequestCatalog } from './reader.js';

type Lease = Readonly<object>;
type ErrorCode = StockRequestReadError['code'];
type PageState<T> = Readonly<{ phase: 'idle' | 'loading' | 'ready' | 'empty' | 'error'; page: T | null; error: ErrorCode | null }>;
type Query = Readonly<{ query: string; status: RequestStatus | null }>;
export type StockRequestState = Readonly<{ phase: 'inactive' | 'ready' | 'denied' | 'disposed'; query: Query;
  list: PageState<RequestPage> & Readonly<{ afterId: string }>;
  selected: Readonly<{ phase: 'closed' | 'loading' | 'ready' | 'error' | 'not_found'; id: string | null; request: RequestSnapshot | null; error: ErrorCode | null }>;
  history: Readonly<{ phase: 'closed' | 'loading' | 'ready' | 'empty' | 'error'; afterVersion: number; page: RequestHistory | null; error: ErrorCode | null }>;
  catalog: PageState<RequestCatalog> & Readonly<{ query: string; afterId: string }> }>;
type Lane = 'list' | 'detail' | 'history' | 'catalog';
const lanes: readonly Lane[] = ['list', 'detail', 'history', 'catalog'];
const blankQuery: Query = Object.freeze({ query: '', status: null });
const closed = Object.freeze({ phase: 'closed' as const, id: null, request: null, error: null });
const closedHistory = Object.freeze({ phase: 'closed' as const, afterVersion: 0, page: null, error: null });
const idle = Object.freeze({ phase: 'idle' as const, page: null, error: null, afterId: '' });
const idleCatalog = Object.freeze({ ...idle, query: '' });
const initial = (phase: StockRequestState['phase']): StockRequestState => Object.freeze({ phase, query: blankQuery,
  list: idle, selected: closed, history: closedHistory, catalog: idleCatalog });
const hidden = initial('inactive');
const freeze = (state: StockRequestState): StockRequestState => {
  // DTOs have already been deeply frozen and allowlisted by the accepted transport.
  Object.values(state).forEach(value => { if (value && typeof value === 'object') Object.freeze(value); });
  return Object.freeze(state);
};
function validQuery(query: string, status: RequestStatus | null = null): void {
  if (typeof query !== 'string' || query.length > 200 ||
      status !== null && !['open', 'in_progress', 'closed', 'cancelled'].includes(status)) throw new StockRequestReadError('invalid_query');
}

// Unmounted memory-only owner. The eventual Workspace must replace it on a COMPLETE scope
// mismatch and invalidate scopeRevision BEFORE suspend. Routes get actions only, not lifecycle.
// Capture lease at render; old handlers cannot use a later activation, even in the same scope.
export class StockRequestSession {
  readonly actions;
  readonly canRead: boolean;
  #reads: StockRequestReads;
  #active = false;
  #revision: number | null = null;
  #lease: Lease | null = null;
  #terminal: 'denied' | 'disposed' | null = null;
  #state: StockRequestState = hidden;
  #draft: Readonly<{ query: Query; catalogQuery: string }> | null = null;
  #requests: Record<Lane, AbortController | null> = { list: null, detail: null, history: null, catalog: null };
  #turn = 0;
  #listeners = new Set<() => void>();
  constructor(locationId: string, permissions: readonly string[], private readonly denied: () => void,
    private readonly scopeRevision: () => number | null,
    request: typeof fetch = (input, init) => globalThis.fetch(input, init)) {
    this.canRead = ['section.stock', 'stock.read'].every(right => permissions.includes(right));
    this.#reads = new StockRequestReads(locationId, request);
    const owner = this;
    this.actions = Object.freeze({
      get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; }, subscribe: this.subscribe,
      editSearch: (query: string, status: RequestStatus | null, lease: Lease | null) => this.editSearch(query, status, lease),
      editCatalog: (query: string, lease: Lease | null) => this.editCatalog(query, lease),
      search: (lease: Lease | null, afterId = '') => this.search(lease, afterId),
      searchCatalog: (lease: Lease | null, afterId = '') => this.searchCatalog(lease, afterId),
      open: (id: string, lease: Lease | null) => this.open(id, lease),
      history: (lease: Lease | null, afterVersion = 0) => this.history(lease, afterVersion),
      close: (lease: Lease | null) => this.close(lease),
    });
  }
  #liveScope(): boolean { return this.#active && !this.#terminal && this.#revision !== null && this.#revision === this.scopeRevision(); }
  #allowed(lease: Lease | null): boolean { return !!lease && lease === this.#lease && this.#liveScope() && this.canRead; }
  get lease(): Lease | null { return this.#liveScope() ? this.#lease : null; }
  get snapshot(): StockRequestState { return this.#terminal ? this.#state : this.#liveScope() ? this.#state : hidden; }
  subscribe = (listener: () => void) => { if (this.#terminal === 'disposed') return () => {};
    this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #publish(state: StockRequestState): void {
    this.#state = freeze(state);
    this.#notify();
  }
  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
  #detach(names: readonly Lane[]): (AbortController | null)[] {
    return names.map(name => { const request = this.#requests[name]; this.#requests[name] = null; return request; });
  }
  activate(): void {
    if (this.#terminal) return;
    const revision = this.scopeRevision(); if (revision === null || this.#active && this.#revision === revision) return;
    if (this.#active) {
      const suspendedTurn = this.#turn + 1;
      this.suspend();
      // The inactive publication may already have activated/changed/suspended a newer owner.
      if (this.#turn !== suspendedTurn) return;
    }
    if (this.#terminal || this.scopeRevision() !== revision) return;
    if (!this.canRead) { this.#deny(); return; }
    const draft = this.#draft; this.#draft = null;
    this.#turn++; this.#revision = revision; this.#active = true; this.#lease = Object.freeze({});
    this.#publish({ ...initial('ready'), query: draft?.query ?? blankQuery,
      catalog: { ...idleCatalog, query: draft?.catalogQuery ?? '' } });
  }
  suspend(): void {
    if (this.#terminal) return;
    if (this.#active) this.#draft = Object.freeze({ query: this.#state.query, catalogQuery: this.#state.catalog.query });
    this.#reset('inactive');
  }
  dispose(): void {
    if (this.#terminal === 'disposed') return;
    this.#terminal = 'disposed'; this.#draft = null; this.#reset('disposed'); this.#listeners.clear();
  }
  #reset(phase: StockRequestState['phase']): void {
    const turn = ++this.#turn;
    this.#active = false; this.#lease = null; this.#revision = null; this.#state = initial(phase);
    this.#detach(lanes).forEach(request => request?.abort());
    if (this.#turn === turn) this.#publish(this.#state);
  }
  #deny(): void {
    if (this.#terminal) return;
    this.#terminal = 'denied'; this.#draft = null;
    try { this.#reset('denied'); } finally { this.denied(); }
  }
  #change(lease: Lease | null, names: readonly Lane[], state: (current: StockRequestState) => StockRequestState): void {
    if (!this.#allowed(lease)) return;
    const pending = this.#detach(names);
    const next = this.#state = freeze(state(this.#state));
    // Install the cleared state before abort callbacks. Independent lane changes then merge
    // with this state; a newer overlapping change wins. Never leave an aborted lane loading.
    pending.forEach(request => request?.abort());
    if (this.#state === next && this.#allowed(lease)) this.#notify();
  }
  editSearch(query: string, status: RequestStatus | null, lease: Lease | null): void {
    if (!this.#allowed(lease)) return; validQuery(query, status);
    this.#change(lease, ['list', 'detail', 'history'], current => ({ ...current,
      query: { query, status }, list: idle, selected: { ...closed }, history: closedHistory }));
  }
  editCatalog(query: string, lease: Lease | null): void {
    if (!this.#allowed(lease)) return; validQuery(query);
    this.#change(lease, ['catalog'], current => ({ ...current, catalog: { ...idleCatalog, query } }));
  }
  close(lease: Lease | null): void {
    // A distinct immutable selection records explicit parent closure even after a check
    // already hid the card. Independent catalog/history publications retain its identity.
    this.#change(lease, ['detail', 'history'], current => ({ ...current, selected: { ...closed }, history: closedHistory }));
  }
  #live(lane: Lane, request: AbortController, lease: Lease | null): boolean {
    return this.#allowed(lease) && this.#requests[lane] === request;
  }
  async #read<T>(lane: Lane, lease: Lease | null, cancel: readonly Lane[],
    loading: (state: StockRequestState) => StockRequestState, read: (signal: AbortSignal) => Promise<T>,
    ready: (value: T, state: StockRequestState) => StockRequestState,
    failed: (error: ErrorCode, state: StockRequestState) => StockRequestState): Promise<void> {
    if (!this.#allowed(lease)) return;
    const pending = this.#detach(cancel);
    const request = this.#requests[lane] = new AbortController();
    this.#state = freeze(loading(this.#state));
    pending.forEach(previous => previous?.abort());
    if (!this.#live(lane, request, lease)) return;
    this.#notify();
    if (!this.#live(lane, request, lease)) return;
    try {
      const value = await read(request.signal);
      if (this.#live(lane, request, lease)) this.#publish(ready(value, this.#state));
    } catch (error) {
      if (!this.#live(lane, request, lease)) return;
      const code = error instanceof StockRequestReadError ? error.code : 'unavailable';
      if (code === 'denied') this.#deny(); else this.#publish(failed(code, this.#state));
    } finally { if (this.#requests[lane] === request) this.#requests[lane] = null; }
  }
  async search(lease: Lease | null, afterId = ''): Promise<void> {
    if (!this.#allowed(lease) || this.#state.list.phase === 'loading') return;
    const query = { ...this.#state.query, afterId };
    await this.#read('list', lease, ['list', 'detail', 'history'], current => ({ ...current,
      list: { phase: 'loading', page: null, error: null, afterId }, selected: { ...closed }, history: closedHistory }),
      signal => this.#reads.search(query, signal),
      (page, current) => ({ ...current, list: { phase: page.requests.length ? 'ready' : 'empty', page, error: null, afterId } }),
      (error, current) => ({ ...current, list: { phase: 'error', page: null, error, afterId } }));
  }
  async searchCatalog(lease: Lease | null, afterId = ''): Promise<void> {
    if (!this.#allowed(lease) || this.#state.catalog.phase === 'loading') return;
    const query = this.#state.catalog.query;
    await this.#read('catalog', lease, ['catalog'], current => ({ ...current, catalog: { query, afterId, phase: 'loading', page: null, error: null } }),
      signal => this.#reads.catalog({ query, afterId }, signal),
      (page, current) => ({ ...current, catalog: { query, afterId, phase: page.products.length ? 'ready' : 'empty', page, error: null } }),
      (error, current) => ({ ...current, catalog: { query, afterId, phase: 'error', page: null, error } }));
  }
  async open(id: string, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || this.#state.selected.phase === 'loading' && this.#state.selected.id === id) return;
    await this.#read('detail', lease, ['detail', 'history'], current => ({ ...current,
      selected: { phase: 'loading', id, request: null, error: null }, history: closedHistory }),
      signal => this.#reads.get(id, signal),
      (request, current) => ({ ...current, selected: { phase: 'ready', id, request, error: null } }),
      (error, current) => ({ ...current, selected: { phase: error === 'not_found' ? 'not_found' : 'error', id, request: null, error } }));
  }
  async history(lease: Lease | null, afterVersion = 0): Promise<void> {
    if (!this.#allowed(lease) || this.#state.selected.phase !== 'ready' || !this.#state.selected.id || this.#state.history.phase === 'loading') return;
    const id = this.#state.selected.id;
    await this.#read('history', lease, ['history'], current => ({ ...current, history: { phase: 'loading', afterVersion, page: null, error: null } }),
      signal => this.#reads.history(id, afterVersion, signal),
      (page, current) => ({ ...current, history: { phase: page.events.length ? 'ready' : 'empty', afterVersion, page, error: null } }),
      (error, current) => ({ ...current, history: { phase: 'error', afterVersion, page: null, error } }));
  }
}
