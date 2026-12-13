import type { ShellContext } from '../shell/workspace.js';
import { requestSignal } from '../request-signal.js';
import { priceJson } from '../lot-prices/client.js';
import { readReceiptCatalog } from '../receipt-editor/client.js';
import type { CatalogItem } from '../receipt-editor/client.js';
import { readLots } from './reader.js';
import type { Page } from './reader.js';
import { WriteoffSession } from './writeoff-session.js';
import { CountSession } from './count-session.js';
import { OpeningSession } from './opening-session.js';
import { StockCatalogSession } from './catalog-session.js';

type Lease = Readonly<object>;
type Pending = Readonly<{ kind: 'catalog' | 'lots'; controller: AbortController }>;
type State = Readonly<{ phase: 'inactive' | 'ready' | 'disposed'; query: string; products: readonly CatalogItem[]; searched: boolean; more: boolean; selected: CatalogItem | null; page: Page | null; busy: boolean; issue: string | null }>;
const empty = (phase: State['phase']): State => Object.freeze({ phase, query: '', products: [], searched: false, more: false, selected: null, page: null, busy: false, issue: null });
const hidden = empty('inactive');
export class StockReadSession {
  readonly actions;
  #state = empty('inactive'); #lease: Lease | null = null; #revision: number | null = null; #terminal = false; #closing = false; #disposeRequested = false;
  #pending: Pending | null = null; #listeners = new Set<() => void>();
  readonly canRead: boolean; readonly canPurchase: boolean;
  #writeoff: WriteoffSession;
  #count: CountSession;
  #opening: OpeningSession;
  #catalog: StockCatalogSession;
  constructor(private readonly context: ShellContext, private readonly denied: () => void, private readonly verified: () => number | null, private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    const rights = context.access.permissions;
    this.canRead = ['section.stock','stock.read'].every(r => rights.includes(r)) && (context.location.kind !== 'warehouse' || rights.includes('stock.hidden.read'));
    this.canPurchase = rights.includes('purchase.read');
    this.#writeoff = new WriteoffSession(context, denied, verified, fetcher,
      () => this.#opening?.active || !['ready','applied','inactive','disposed'].includes(this.#count.snapshot.phase),
      () => this.#refreshMovementBalances());
    this.#count = new CountSession(context, denied, verified, fetcher, () => this.#opening?.active || !['ready','applied','inactive','disposed'].includes(this.#writeoff.snapshot.phase) || !!this.#writeoff.actions.correction && !['inactive','ready','applied','disposed'].includes(this.#writeoff.actions.correction.snapshot.phase) || !!this.#writeoff.actions.photo && !['inactive','ready','applied','disposed'].includes(this.#writeoff.actions.photo.snapshot.phase), () => this.#refreshMovementBalances());
    this.#opening = new OpeningSession(context, denied, verified, fetcher, () => !['ready','applied','inactive','disposed'].includes(this.#count.snapshot.phase) || !['ready','applied','inactive','disposed'].includes(this.#writeoff.snapshot.phase) || !!this.#writeoff.actions.correction && !['inactive','ready','applied','disposed'].includes(this.#writeoff.actions.correction.snapshot.phase) || !!this.#writeoff.actions.photo && !['inactive','ready','applied','disposed'].includes(this.#writeoff.actions.photo.snapshot.phase), () => this.#refreshBalances('refresh'));
    this.#catalog = new StockCatalogSession(context, () => this.lease, () => { try { this.suspend(); } finally { this.denied(); } }, fetcher);
    const self = this;
    this.actions = Object.freeze({ get snapshot() { return self.snapshot; }, get lease() { return self.lease; }, get catalog() { return self.#catalog.canRead ? self.#catalog : null; }, get opening() { return self.#opening.canWrite ? self.#opening.actions : null; }, get writeoff() { return self.#writeoff.canWrite ? self.#writeoff.actions : null; }, get count() { return self.#count.canWrite ? self.#count.actions : null; }, subscribe: this.subscribe, refresh: (lease: Lease | null) => this.refresh(lease), query: (value: string, lease: Lease | null) => this.query(value, lease), search: (lease: Lease | null, next = false) => this.search(lease, next), select: (id: string, lease: Lease | null) => this.select(id, lease), next: (lease: Lease | null) => this.next(lease) });
  }
  #live() { return !this.#terminal && this.#lease !== null && this.#revision !== null && this.#revision === this.verified(); }
  #allowed(lease: Lease | null) { return !!lease && lease === this.#lease && this.#live() && this.canRead; }
  get lease() { return this.#live() ? this.#lease : null; }
  get snapshot() { return this.#terminal || this.#live() ? this.#state : hidden; }
  subscribe = (fn: () => void) => { if (this.#terminal) return () => {}; this.#listeners.add(fn); return () => { this.#listeners.delete(fn); }; };
  #publish(patch: Partial<State>) { this.#state = Object.freeze({ ...this.#state, ...patch }); const state = this.#state; let failure: unknown;
    for (const fn of this.#listeners) { if (this.#state !== state) break; try { fn(); } catch (error) { failure ??= error; } } if (failure) throw failure; }
  activate() { if (this.#terminal || this.#closing || this.#lease || !this.canRead) return; const revision = this.verified(); if (revision === null) return; this.#revision = revision; this.#lease = Object.freeze({}); this.#state = empty('ready'); this.#writeoff.activate(); this.#count.activate(); this.#opening.activate(); this.#publish({}); }
  suspend() {
    if (this.#terminal || this.#closing) return;
    this.#closing = true;
    try {
      const pending = this.#pending; this.#pending = null; this.#lease = null; this.#revision = null; this.#state = empty('inactive'); pending?.controller.abort();
      try { try { this.#catalog.reset(); } finally { this.#opening.suspend(); } } finally { try { this.#writeoff.suspend(); } finally { try { this.#count.suspend(); } finally { this.#publish({}); } } }
    } finally {
      this.#closing = false;
      if (this.#disposeRequested) { this.#disposeRequested = false; this.dispose(); }
    }
  }
  dispose() {
    if (this.#terminal) return;
    if (this.#closing) { this.#disposeRequested = true; return; }
    this.#closing = true;
    this.#terminal = true;
    try {
      const pending = this.#pending; this.#pending = null; this.#lease = null; this.#revision = null; this.#state = empty('disposed'); pending?.controller.abort();
      try { try { this.#catalog.reset(); } finally { this.#opening.dispose(); } } finally { try { this.#writeoff.dispose(); } finally { try { this.#count.dispose(); } finally { try { this.#publish({}); } finally { this.#listeners.clear(); } } } }
    } finally { this.#closing = false; }
  }
  #refreshMovementBalances() {
    if (!this.lease || !this.#state.selected) return;
    if (this.#pending?.kind === 'catalog') {
      this.#publish({ page: null });
      return;
    }
    this.#refreshBalances(null);
  }
  #refreshBalances(issue: 'refresh' | null) {
    const lease = this.lease, selected = this.#state.selected;
    if (!lease) return;
    const pending = this.#pending; this.#pending = null; pending?.controller.abort();
    try { this.#publish({ page: null, busy: false, issue }); }
    finally { if (selected && this.#allowed(lease) && this.#state.selected === selected && !this.#pending) void this.#lots(selected, '', lease).catch(() => {}); }
  }
  refresh(lease: Lease | null) { if (this.#allowed(lease)) this.#refreshMovementBalances(); }
  query(value: string, lease: Lease | null) { if (!this.#allowed(lease) || this.#pending || value.length > 200) return; this.#publish({ query: value, searched: false, products: [], more: false, selected: null, page: null, issue: null }); }
  async #get<T>(path: string, kind: Pending['kind'], lease: Lease | null, decode: (raw: unknown) => T, apply: (value: T) => void) {
    if (!this.#allowed(lease) || this.#pending) return; const pending: Pending = { kind, controller: new AbortController() }; this.#pending = pending; this.#publish({ busy: true, issue: null });
    const live = () => this.#pending === pending && this.#allowed(lease); if (!live()) return;
    const signal = requestSignal(pending.controller.signal, 10000);
    try { const response = await this.fetcher(path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }); signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) { void response.body?.cancel().catch(() => {}); if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; }
      if (response.status !== 200) { void response.body?.cancel().catch(() => {}); throw Error('unavailable'); }
      const value = decode(await priceJson(response, signal)); signal.throwIfAborted(); if (!live()) return; this.#pending = null; this.#publish({ busy: false }); if (!this.#pending && this.#allowed(lease)) apply(value);
    } catch { if (!live()) return; this.#pending = null; this.#publish({ busy: false, issue: 'unavailable', products: [], searched: false, more: false, selected: null, page: null }); }
  }
  async search(lease: Lease | null, next = false) { if (!this.#allowed(lease) || next && !this.#state.more) return; const after = next ? this.#state.products.at(-1)?.id ?? '' : ''; const query = this.#state.query;
    await this.#get('/stock/receipts/catalog?search=' + encodeURIComponent(query) + '&after=' + encodeURIComponent(after), 'catalog', lease, readReceiptCatalog, page => this.#publish({ products: page.products, searched: true, more: page.hasMore, selected: null, page: null })); }
  async select(id: string, lease: Lease | null) { if (!this.#allowed(lease) || this.#pending) return; const selected = this.#state.products.find(p => p.id === id); if (!selected) return; this.#publish({ selected, page: null }); await this.#lots(selected, '', lease); }
  async next(lease: Lease | null) { const selected = this.#state.selected, page = this.#state.page; if (!selected || !page?.hasMore) return; await this.#lots(selected, page.lots.at(-1)?.id ?? '', lease); }
  async #lots(selected: CatalogItem, after: string, lease: Lease | null) { await this.#get('/stock/products/' + encodeURIComponent(selected.id) + '/lots' + (after ? '?after=' + encodeURIComponent(after) : ''), 'lots', lease, raw => readLots(raw, selected.id, this.context.location.id, after, this.canPurchase), page => this.#publish({ page })); }
}
