import { StockRequestReadError } from './reader.js';
import { StockPrivateHoldReads } from './private-reader.js';
import type { PrivateHoldSnapshot, PrivateHoldHistory } from './private-reader.js';

type Lease = Readonly<object>;
type ReadIntent = Readonly<{ kind: 'snapshot'; lotId: string } | { kind: 'history'; afterVersion: number }>;
export type StockPrivateHoldState = Readonly<{ phase: 'inactive' | 'ready' | 'denied' | 'disposed';
  snapshot: PrivateHoldSnapshot | null; history: PrivateHoldHistory | null;
  afterVersion: number; nextAfterVersion: number | null; readIntent: ReadIntent | null;
  loading: 'snapshot' | 'history' | null; error: StockRequestReadError['code'] | null }>;
const initial = (phase: StockPrivateHoldState['phase']): StockPrivateHoldState => Object.freeze({ phase,
  snapshot: null, history: null, afterVersion: 0, nextAfterVersion: null, readIntent: null, loading: null, error: null });

// Memory-only private owner, not a mounted screen or authorization boundary. Its lifecycle
// caller must supply the verified COMPLETE warehouse scope and dispose on any scope mismatch.
export class StockPrivateHoldSession {
  readonly actions;
  readonly canRead: boolean;
  #reads: StockPrivateHoldReads;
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
    this.#reads = new StockPrivateHoldReads(location.id, fetcher);
    const owner = this;
    this.actions = Object.freeze({ get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; },
      subscribe: this.subscribe, load: (lotId: string, lease: Lease | null) => this.load(lotId, lease),
      loadHistory: (lease: Lease | null, afterVersion = 0) => this.loadHistory(lease, afterVersion),
      clear: (lease: Lease | null) => this.clear(lease) });
  }
  #syncScope(): void {
    if (this.#active && !this.#terminal && this.#revision !== this.scopeRevision()) this.suspend();
  }
  #allowed(lease: Lease | null): boolean {
    this.#syncScope(); return !!lease && lease === this.#lease && this.#active && !this.#terminal && this.canRead;
  }
  get lease(): Lease | null { this.#syncScope(); return this.#active && !this.#terminal ? this.#lease : null; }
  get snapshot(): StockPrivateHoldState { this.#syncScope(); return this.#state; }
  subscribe = (listener: () => void) => {
    if (this.#terminal === 'disposed') return () => {};
    this.#listeners.add(listener); return () => { this.#listeners.delete(listener); };
  };
  #notify(turn: number): void {
    for (const listener of this.#listeners) { if (this.#turn !== turn) break; listener(); }
  }
  #replace(state: StockPrivateHoldState, request: AbortController | null = null): number {
    const turn = ++this.#turn, previous = this.#request;
    // Clear/replace before abort callbacks can synchronously start another intent.
    this.#request = request; this.#state = Object.freeze(state); previous?.abort(); return turn;
  }
  #reset(phase: StockPrivateHoldState['phase']): void {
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
  async #read<T>(lease: Lease | null, state: StockPrivateHoldState, read: (signal: AbortSignal) => Promise<T>,
    ready: (value: T) => StockPrivateHoldState): Promise<void> {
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
    // Observer exceptions are not read errors and must not overwrite a safe result.
    if (this.#turn === turn && this.#allowed(lease)) this.#notify(turn);
  }
  async load(lotId: string, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease)) return;
    if (typeof lotId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(lotId))
      throw new StockRequestReadError('invalid_query');
    await this.#read(lease, { ...initial('ready'), loading: 'snapshot', readIntent: Object.freeze({ kind: 'snapshot', lotId }) },
      signal => this.#reads.get(lotId, signal), snapshot => ({ ...this.#state, snapshot }));
  }
  async loadHistory(lease: Lease | null, afterVersion = 0): Promise<void> {
    if (!this.#allowed(lease) || !this.#state.snapshot) return;
    const retry = this.#state.error !== null && this.#state.readIntent?.kind === 'history' &&
      afterVersion === this.#state.readIntent.afterVersion;
    if (!Number.isSafeInteger(afterVersion) || afterVersion < 0 ||
      afterVersion !== 0 && afterVersion !== this.#state.nextAfterVersion && !retry) throw new StockRequestReadError('invalid_query');
    const lotId = this.#state.snapshot.data.lotId;
    await this.#read(lease, { ...this.#state, history: null, afterVersion, nextAfterVersion: null,
      loading: 'history', error: null, readIntent: Object.freeze({ kind: 'history', afterVersion }) },
      signal => this.#reads.history(lotId, afterVersion, signal), history => ({ ...this.#state, history,
        nextAfterVersion: history.hasMore ? history.events.at(-1)!.version : null }));
  }
  clear(lease: Lease | null): void {
    if (!this.#allowed(lease)) return;
    const turn = this.#replace(initial('ready')); if (this.#turn === turn && this.#allowed(lease)) this.#notify(turn);
  }
}
