import type { ShellContext } from '../ui/shell/workspace.js';
import { isUuid } from '../customers/schema.js';
import { orderClientScope as scope } from './client-scope.js';
import { OrderReads, OrderReadError } from './client-reads.js';
import type { OrderDrafts, OrderHistory } from './client-reads.js';
import type { OrderSnapshot } from './client.js';

type Lease = Readonly<object>;
export type VerifiedOrderScope = Readonly<{ context: ShellContext; revision: number }>;
type Intent = Readonly<{ kind: 'current'; id: string } | { kind: 'number'; number: number } | { kind: 'drafts'; afterNumber: number } | { kind: 'history'; id: string }>;
export type OrderReadState = Readonly<{ phase: 'inactive' | 'ready' | 'denied' | 'disposed'; intent: Intent | null;
  order: OrderSnapshot | null; drafts: OrderDrafts | null; history: OrderHistory | null;
  loading: Intent['kind'] | null; error: OrderReadError['code'] | null }>;
const initial = (phase: OrderReadState['phase']): OrderReadState => Object.freeze({ phase, intent: null,
  order: null, drafts: null, history: null, loading: null, error: null });
const hidden = initial('inactive');

// Unmounted read-only owner. Only a verified lifecycle caller supplies complete context
// and revision; this identity/shape guard is NEVER server authorization. No automatic IO.
export class OrderReadSession {
  readonly actions;
  #scope: ReturnType<typeof scope>;
  #reads: OrderReads;
  #active = false;
  #revision: number | null = null;
  #lease: Lease | null = null;
  #terminal: 'denied' | 'disposed' | null = null;
  #state = hidden;
  #recovery: Intent | null = null;
  #request: AbortController | null = null;
  #turn = 0;
  #readingScope = false;
  #listeners = new Set<() => void>();
  constructor(context: ShellContext, private readonly denied: () => void,
    private readonly verified: () => VerifiedOrderScope | null,
    fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    this.#scope = scope(context); this.#reads = new OrderReads(fetcher);
    const owner = this;
    this.actions = Object.freeze({ get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; },
      subscribe: this.subscribe,
      loadOrder: (id: string, lease: Lease | null) => this.loadOrder(id, lease),
      loadOrderByNumber: (number: number, lease: Lease | null) => this.loadOrderByNumber(number, lease),
      loadOrderByNumberInput: (raw: unknown, lease: Lease | null) => this.loadOrderByNumberInput(raw, lease),
      loadDrafts: (afterNumber: number, lease: Lease | null) => this.loadDrafts(afterNumber, lease),
      loadHistory: (id: string, lease: Lease | null) => this.loadHistory(id, lease),
      reload: (lease: Lease | null) => this.reload(lease), clear: (lease: Lease | null) => this.clear(lease) });
  }
  get canRead(): boolean { return this.#scope.canRead; }
  #sync(): Readonly<{ key: string; revision: number }> | null {
    if (this.#terminal || this.#readingScope) return null;
    const turn = this.#turn; let current: Readonly<{ key: string; revision: number }> | null = null;
    this.#readingScope = true;
    try { const value = this.verified(), revision = value?.revision;
      if (value && revision !== undefined && Number.isSafeInteger(revision) && revision >= 0)
        current = { key: scope(value.context).key, revision }; }
    catch { /* Malformed/unverified callback is fail-closed. */ }
    finally { this.#readingScope = false; }
    if (this.#terminal || this.#turn !== turn) return null;
    if (current && current.key !== this.#scope.key) { this.dispose(); return null; }
    if (this.#active && (!current || this.#revision !== current.revision)) {
      this.suspend(); if (this.#turn !== turn + 1) return null;
    }
    return current;
  }
  #allowed(lease: Lease | null): boolean {
    return !!this.#sync() && !!lease && lease === this.#lease && this.#active && !this.#terminal && this.canRead;
  }
  get lease(): Lease | null { return this.#sync() && this.#active ? this.#lease : null; }
  get snapshot(): OrderReadState {
    if (this.#terminal) return this.#state;
    const current = this.#sync(); return this.#terminal ? this.#state : current && this.#active ? this.#state : hidden;
  }
  subscribe = (listener: () => void) => {
    if (this.#terminal === 'disposed') return () => {};
    this.#listeners.add(listener); return () => { this.#listeners.delete(listener); };
  };
  #notify(turn: number): void { for (const listener of this.#listeners) { if (this.#turn !== turn) break; listener(); } }
  #replace(state: OrderReadState, request: AbortController | null = null): number {
    const previous = this.#request, turn = ++this.#turn;
    this.#request = request; this.#state = Object.freeze(state); previous?.abort(); return turn;
  }
  activate(): void {
    const current = this.#sync(); if (!current || this.#terminal || this.#active) return;
    const turn = this.#turn, again = this.#sync();
    if (!again || this.#turn !== turn || again.key !== current.key || again.revision !== current.revision) return;
    if (!this.canRead) { this.#deny(); return; }
    const intent = this.#recovery; this.#recovery = null;
    this.#active = true; this.#revision = current.revision; this.#lease = Object.freeze({});
    const next = this.#replace({ ...initial('ready'), intent }); if (this.#turn === next) this.#notify(next);
  }
  suspend(): void {
    if (!this.#active || this.#terminal) return;
    // Retain only read intent, not stale DTOs. Same-key activate requires explicit fresh reload.
    this.#recovery = this.#state.intent; this.#active = false; this.#revision = null; this.#lease = null;
    const turn = this.#replace(hidden); if (this.#turn === turn) this.#notify(turn);
  }
  #erase(phase: 'denied' | 'disposed'): void {
    this.#terminal = phase; this.#active = false; this.#revision = null; this.#lease = null; this.#recovery = null;
    const turn = this.#replace(initial(phase)); if (this.#turn === turn) this.#notify(turn);
  }
  dispose(): void { if (this.#terminal === 'disposed') return; try { this.#erase('disposed'); } finally { this.#listeners.clear(); } }
  #deny(): void { if (this.#terminal) return; try { this.#erase('denied'); } finally { this.denied(); } }
  async #read<T>(lease: Lease | null, intent: Intent, read: (signal: AbortSignal) => Promise<T>,
    ready: (value: T) => OrderReadState): Promise<void> {
    if (!this.#allowed(lease)) return;
    const before = this.#state, request = new AbortController(); this.#recovery = null;
    const turn = this.#replace({ ...initial('ready'), intent, loading: intent.kind }, request);
    const live = () => this.#request === request && this.#allowed(lease) && this.#request === request && this.#turn === turn;
    if (!live()) return;
    try { this.#notify(turn); }
    catch (error) {
      if (live()) {
        this.#request = null;
        // Replacement already cancelled the previous read; never revive its loading state.
        this.#state = before.loading ? Object.freeze({ ...before, loading: null, error: 'aborted' }) : before;
        this.#turn++; request.abort();
      }
      throw error; // Observer failure is not an HTTP result; nothing was invoked.
    }
    if (!live()) return;
    try { const value = await read(request.signal); if (!live()) return;
      this.#state = Object.freeze({ ...ready(value), loading: null, error: null }); }
    catch (error) {
      if (!live()) return;
      const code = error instanceof OrderReadError ? error.code : 'unavailable';
      if (code === 'denied') this.#deny(); else this.#state = Object.freeze({ ...this.#state, loading: null, error: code });
    } finally { if (this.#request === request) this.#request = null; }
    // Publications and observer exceptions remain separate from transport error handling.
    if (this.#turn === turn && this.#allowed(lease)) this.#notify(turn);
  }
  async loadOrder(id: string, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease)) return; if (!isUuid(id)) throw new OrderReadError('invalid_query');
    const intent = Object.freeze({ kind: 'current' as const, id });
    await this.#read(lease, intent, signal => this.#reads.get(id, signal), order => ({ ...initial('ready'), intent, order }));
  }
  async loadOrderByNumber(number: number, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease)) return; if (!Number.isSafeInteger(number) || number <= 0) throw new OrderReadError('invalid_query');
    const intent = Object.freeze({ kind: 'number' as const, number });
    await this.#read(lease, intent, signal => this.#reads.byNumber(number, signal), order => ({ ...initial('ready'), intent, order }));
  }
  async loadOrderByNumberInput(raw: unknown, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease)) return;
    if (typeof raw !== 'string' || raw.length > 16 || !/^[1-9][0-9]*$/.test(raw)) throw new OrderReadError('invalid_query');
    const number = Number(raw);
    // Exact round-trip also rejects final LF, which the regexp's $ anchor permits.
    if (!Number.isSafeInteger(number) || number <= 0 || String(number) !== raw) throw new OrderReadError('invalid_query');
    await this.loadOrderByNumber(number, lease);
  }
  async loadDrafts(afterNumber: number, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease)) return; if (!Number.isSafeInteger(afterNumber) || afterNumber < 0) throw new OrderReadError('invalid_query');
    const intent = Object.freeze({ kind: 'drafts' as const, afterNumber });
    await this.#read(lease, intent, signal => this.#reads.drafts(afterNumber, signal), drafts => ({ ...initial('ready'), intent, drafts }));
  }
  async loadHistory(id: string, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease)) return; if (!isUuid(id)) throw new OrderReadError('invalid_query');
    const intent = Object.freeze({ kind: 'history' as const, id });
    await this.#read(lease, intent, signal => this.#reads.history(id, signal), history => ({ ...initial('ready'), intent, history }));
  }
  async reload(lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || !this.#state.intent) return;
    const intent = this.#state.intent;
    if (intent.kind === 'current') await this.loadOrder(intent.id, lease);
    else if (intent.kind === 'number') await this.loadOrderByNumber(intent.number, lease);
    else if (intent.kind === 'drafts') await this.loadDrafts(intent.afterNumber, lease);
    else await this.loadHistory(intent.id, lease);
  }
  clear(lease: Lease | null): void {
    if (!this.#allowed(lease)) return; this.#recovery = null;
    const turn = this.#replace(initial('ready')); if (this.#turn === turn && this.#allowed(lease)) this.#notify(turn);
  }
}
