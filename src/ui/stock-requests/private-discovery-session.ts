import { StockRequestReadError } from './reader.js';
import { StockPrivateLotReads } from './private-discovery-reader.js';
import type { PrivateLots } from './private-discovery-reader.js';

type Lease = Readonly<object>;
type ReadIntent = Readonly<{ query: string; afterId: string }>;
export type StockPrivateLotState = Readonly<{ phase: 'inactive' | 'ready' | 'denied' | 'disposed';
  query: string; page: PrivateLots | null; afterId: string; nextAfterId: string;
  readIntent: ReadIntent | null; loading: boolean; error: StockRequestReadError['code'] | null }>;
const initial = (phase: StockPrivateLotState['phase']): StockPrivateLotState => Object.freeze({ phase,
  query: '', page: null, afterId: '', nextAfterId: '', readIntent: null, loading: false, error: null });

// Memory-only discovery owner, not a mounted screen or authorization boundary. The
// lifecycle caller must supply the verified COMPLETE warehouse scope and dispose on mismatch.
export class StockPrivateLotSession {
  readonly actions;
  readonly canRead: boolean;
  #reads: StockPrivateLotReads;
  #active = false;
  #revision: number | null = null;
  #lease: Lease | null = null;
  #terminal: 'denied' | 'disposed' | null = null;
  #state = initial('inactive');
  #request: AbortController | null = null;
  #turn = 0;
  #listeners = new Set<() => void>();
  constructor(location: Readonly<{ id: string; kind: 'store' | 'warehouse' }>, permissions: readonly string[],
    private readonly denied: () => void, private readonly scopeRevision: () => number | null,
    fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    this.canRead = location.kind === 'warehouse' &&
      ['section.stock', 'stock.read', 'stock.hidden.read'].every(right => permissions.includes(right));
    this.#reads = new StockPrivateLotReads(location.id, fetcher);
    const owner = this;
    this.actions = Object.freeze({ get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; },
      subscribe: this.subscribe, editQuery: (query: string, lease: Lease | null) => this.editQuery(query, lease),
      search: (lease: Lease | null, afterId = '') => this.search(lease, afterId),
      retry: (lease: Lease | null) => this.retry(lease), clear: (lease: Lease | null) => this.clear(lease) });
  }
  #syncScope(): void {
    if (this.#active && !this.#terminal && this.#revision !== this.scopeRevision()) this.suspend();
  }
  #allowed(lease: Lease | null): boolean {
    this.#syncScope(); return !!lease && lease === this.#lease && this.#active && !this.#terminal && this.canRead;
  }
  get lease(): Lease | null { this.#syncScope(); return this.#active && !this.#terminal ? this.#lease : null; }
  get snapshot(): StockPrivateLotState { this.#syncScope(); return this.#state; }
  subscribe = (listener: () => void) => {
    if (this.#terminal === 'disposed') return () => {};
    this.#listeners.add(listener); return () => { this.#listeners.delete(listener); };
  };
  #notify(turn: number): void {
    for (const listener of this.#listeners) { if (this.#turn !== turn) break; listener(); }
  }
  #replace(state: StockPrivateLotState, request: AbortController | null = null): number {
    const turn = ++this.#turn, previous = this.#request;
    // Clear/replace before abort callbacks can synchronously start another intent.
    this.#request = request; this.#state = Object.freeze(state); previous?.abort(); return turn;
  }
  #reset(phase: StockPrivateLotState['phase']): void {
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
  editQuery(query: string, lease: Lease | null): void {
    if (!this.#allowed(lease)) return;
    // POST JSON accepts lone surrogates; do not trim/rewrite the user's bounded intent.
    if (typeof query !== 'string' || query.length > 200) throw new StockRequestReadError('invalid_query');
    const turn = this.#replace({ ...initial('ready'), query });
    if (this.#turn === turn && this.#allowed(lease)) this.#notify(turn);
  }
  async search(lease: Lease | null, afterId = ''): Promise<void> {
    if (!this.#allowed(lease)) return;
    const query = this.#state.query, intent = this.#state.readIntent;
    const retry = this.#state.error !== null && intent?.query === query && intent.afterId === afterId;
    if (typeof afterId !== 'string' || afterId !== '' &&
      (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(afterId) || afterId !== this.#state.nextAfterId && !retry))
      throw new StockRequestReadError('invalid_query');
    const request = new AbortController(), turn = this.#replace({ ...initial('ready'), query, afterId,
      loading: true, readIntent: Object.freeze({ query, afterId }) }, request);
    const live = () => this.#allowed(lease) && this.#request === request && this.#turn === turn;
    if (!live()) return; this.#notify(turn); if (!live()) return;
    try {
      const page = await this.#reads.search({ query, afterId }, request.signal); if (!live()) return;
      this.#state = Object.freeze({ ...this.#state, page, nextAfterId: page.hasMore ? page.lots.at(-1)!.lotId : '', loading: false });
    } catch (error) {
      if (!live()) return;
      const code = error instanceof StockRequestReadError ? error.code : 'unavailable';
      if (code === 'denied') this.#deny();
      else { this.#state = Object.freeze({ ...this.#state, loading: false, error: code }); this.#notify(turn); }
      return;
    } finally { if (this.#request === request) this.#request = null; }
    // Observer exceptions are not transport errors and must not overwrite a safe page.
    if (this.#turn === turn && this.#allowed(lease)) this.#notify(turn);
  }
  async retry(lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || this.#state.error === null || !this.#state.readIntent) return;
    await this.search(lease, this.#state.readIntent.afterId);
  }
  clear(lease: Lease | null): void {
    if (!this.#allowed(lease)) return;
    const turn = this.#replace(initial('ready')); if (this.#turn === turn && this.#allowed(lease)) this.#notify(turn);
  }
}
