import { requestSignal } from '../request-signal.js';
import type { ShellContext } from '../shell/workspace.js';
import { record } from '../../stock/schema.js';
import { freeze, priceCatalog, priceSnapshot, priceHistory, priceJson, proposal, rubleInput } from './client.js';
import type { LotChoice, PriceSnapshot, PriceHistory, PriceProposal } from './client.js';

type Lease = Readonly<object>;
type Phase = 'inactive' | 'ready' | 'editing' | 'confirming' | 'saving' | 'unknown' | 'applied' | 'conflict' | 'rejected' | 'disposed';
export type LotPriceState = Readonly<{ phase: Phase; query: string; searched: boolean; lots: readonly LotChoice[]; more: boolean; selected: LotChoice | null;
  current: PriceSnapshot | null; receipt: PriceSnapshot | null; field: 'retail' | 'purchase'; input: string; unknown: boolean; proposal: PriceProposal | null;
  history: PriceHistory | null; historyAfter: number; busy: 'catalog' | 'read' | 'history' | 'write' | null; issue: string | null }>;
const initial = (phase: Phase): LotPriceState => freeze({ phase, query: '', searched: false, lots: [], more: false, selected: null, current: null, receipt: null,
  field: 'retail', input: '', unknown: false, proposal: null, history: null, historyAfter: 0, busy: null, issue: null });
type Pending = { controller: AbortController; write: boolean; invoked: boolean; wasUnknown: boolean };
const hidden = initial('inactive');
const scopeChanged = Symbol('lot_price_scope_changed');

// The existing Workspace alone owns activation/suspension and complete-scope disposal.
// This owner never sends on mount, navigation, activation, or receipt observation.
export class LotPriceSession {
  readonly actions;
  #state = initial('inactive'); #recovery: LotPriceState | null = null;
  #lease: Lease | null = null; #revision: number | null = null; #terminal = false;
  #pending: Pending | null = null; #listeners = new Set<() => void>();
  readonly canRead: boolean; readonly canRetail: boolean; readonly canPurchaseRead: boolean; readonly canPurchaseWrite: boolean;
  constructor(context: ShellContext, private readonly denied: (reason: 'forbidden' | 'scope_changed') => void, private readonly verified: () => number | null,
    private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    const rights = context.access.permissions;
    this.canRead = ['section.stock', 'stock.read'].every(r => rights.includes(r)) &&
      (context.location.kind !== 'warehouse' || rights.includes('stock.hidden.read'));
    this.canRetail = this.canRead && rights.includes('prices.write');
    this.canPurchaseRead = this.canRead && rights.includes('purchase.read');
    this.canPurchaseWrite = this.canPurchaseRead && rights.includes('purchase.write');
    const owner = this;
    this.actions = Object.freeze({ get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; }, subscribe: this.subscribe,
      get canRetail() { return owner.canRetail; }, get canPurchaseRead() { return owner.canPurchaseRead; }, get canPurchaseWrite() { return owner.canPurchaseWrite; },
      query: (value: string, lease: Lease | null) => this.query(value, lease), search: (lease: Lease | null, next = false) => this.search(lease, next),
      select: (id: string, lease: Lease | null) => this.select(id, lease), read: (lease: Lease | null) => this.read(lease),
      edit: (field: 'retail' | 'purchase', lease: Lease | null) => this.edit(field, lease), input: (value: string, unknown: boolean, lease: Lease | null) => this.input(value, unknown, lease),
      prepare: (lease: Lease | null) => this.prepare(lease), back: (lease: Lease | null) => this.back(lease),
      confirm: (lease: Lease | null) => this.confirm(lease), retry: (lease: Lease | null) => this.retry(lease),
      history: (lease: Lease | null, next = false) => this.history(lease, next) });
  }
  #live() { return !this.#terminal && this.#lease !== null && this.#revision !== null && this.#revision === this.verified(); }
  #allowed(lease: Lease | null) { return !!lease && lease === this.#lease && this.#live() && this.canRead; }
  get lease() { return this.#live() ? this.#lease : null; }
  get snapshot() { return this.#terminal || this.#live() ? this.#state : hidden; }
  subscribe = (fn: () => void) => { if (this.#terminal) return () => {}; this.#listeners.add(fn); return () => { this.#listeners.delete(fn); }; };
  #notify() { const state = this.#state; let failure: unknown;
    for (const fn of this.#listeners) { if (this.#state !== state) break; try { fn(); } catch (error) { failure ??= error; } } if (failure) throw failure; }
  #publish(patch: Partial<LotPriceState>) { this.#state = freeze({ ...this.#state, ...patch }); this.#notify(); }
  activate() {
    if (this.#terminal || this.#lease || !this.canRead) return;
    const revision = this.verified(); if (revision === null) return;
    this.#revision = revision; this.#lease = Object.freeze({}); this.#state = this.#recovery ?? initial('ready'); this.#recovery = null; this.#notify();
  }
  suspend() {
    if (this.#terminal || !this.#lease) return;
    const pending = this.#pending, unknown = this.#state.phase === 'unknown' || !!(pending?.write && (pending.invoked || pending.wasUnknown));
    this.#recovery = freeze({ ...this.#state, phase: unknown ? 'unknown' : ['editing', 'confirming', 'rejected'].includes(this.#state.phase) ? 'editing' : 'ready', lots: [], searched: false, more: false, current: null, receipt: null,
      history: null, historyAfter: 0, proposal: unknown ? this.#state.proposal : null, busy: null, issue: unknown ? 'unknown' : null });
    this.#lease = null; this.#revision = null; this.#pending = null; this.#state = initial('inactive'); pending?.controller.abort(); this.#notify();
  }
  dispose() {
    if (this.#terminal) return;
    const pending = this.#pending; this.#terminal = true; this.#lease = null; this.#revision = null; this.#pending = null;
    this.#recovery = null; this.#state = initial('disposed'); pending?.controller.abort(); try { this.#notify(); } finally { this.#listeners.clear(); }
  }
  #deny() { try { this.dispose(); } finally { this.denied('forbidden'); } }
  #recheckScope(lease: Lease | null) {
    try { this.denied('scope_changed'); }
    finally { if (this.#allowed(lease)) this.suspend(); }
  }
  #purchaseProjection<T>(decode: (purchase: boolean) => T): T | typeof scopeChanged {
    try { return decode(this.canPurchaseRead); }
    catch (error) {
      if (!this.canPurchaseRead) throw error;
      // A valid redacted response is only a signal to verify scope. Never publish it with the old rights.
      decode(false); return scopeChanged;
    }
  }
  #browsable(lease: Lease | null) { return this.#allowed(lease) && !this.#pending && !['saving', 'unknown', 'confirming', 'editing'].includes(this.#state.phase); }
  query(value: string, lease: Lease | null) {
    if (!this.#browsable(lease) || typeof value !== 'string' || value.length > 200) return;
    this.#publish({ query: value, searched: false, lots: [], more: false, selected: null, current: null, receipt: null, history: null, issue: null, phase: 'ready' });
  }
  async #get<T>(path: string, busy: 'catalog' | 'read' | 'history', decode: (v: unknown) => T | typeof scopeChanged, accept: (v: T) => void, lease: Lease | null) {
    if (!this.#allowed(lease) || this.#pending) return;
    const pending: Pending = { controller: new AbortController(), invoked: false, write: false, wasUnknown: false }; this.#pending = pending;
    try { this.#publish({ busy, issue: null }); } catch (error) { if (this.#pending === pending) { this.#pending = null; this.#state = freeze({ ...this.#state, busy: null }); } throw error; }
    const live = () => this.#pending === pending && this.#allowed(lease); if (!live()) return;
    const signal = requestSignal(pending.controller.signal, 10000);
    let result: { value: T | typeof scopeChanged } | { error: string };
    try {
      const response = await this.fetcher(path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }); signal.throwIfAborted();
      if (response.status !== 200) { void response.body?.cancel().catch(() => {}); result = { error: [401, 403].includes(response.status) ? 'denied' : response.status === 404 ? 'not_found' : 'unavailable' }; }
      else { const raw = await priceJson(response, signal); signal.throwIfAborted(); result = { value: decode(raw) }; }
    } catch { result = { error: signal.aborted ? 'unavailable' : 'invalid_response' }; }
    if (!live()) return; this.#pending = null;
    if ('error' in result) { if (result.error === 'denied') this.#deny(); else this.#publish({ busy: null, issue: result.error }); }
    else if (result.value === scopeChanged) {
      // Verify before erasing a possibly unchanged Workspace. A detached consumer must still hide the old data.
      this.#recheckScope(lease);
    }
    else { this.#state = freeze({ ...this.#state, busy: null }); accept(result.value); }
  }
  async search(lease: Lease | null, next = false) {
    if (!this.#browsable(lease) || next && !this.#state.more) return;
    const after = next ? this.#state.lots.at(-1)?.id ?? '' : '';
    await this.#get('/stock/lots/prices/catalog?search=' + encodeURIComponent(this.#state.query) + '&after=' + encodeURIComponent(after), 'catalog',
      v => priceCatalog(v, after), page => this.#publish({ searched: true, lots: page.lots, more: page.hasMore, selected: null, current: null, receipt: null, history: null, phase: 'ready' }), lease);
  }
  select(id: string, lease: Lease | null) {
    if (!this.#browsable(lease)) return;
    const lot = this.#state.lots.find(l => l.id === id); if (lot) this.#publish({ selected: lot, current: null, receipt: null, history: null, issue: null, phase: 'ready' });
  }
  async read(lease: Lease | null) {
    if (!this.#allowed(lease) || this.#pending || ['saving', 'unknown', 'confirming'].includes(this.#state.phase) || !this.#state.selected) return;
    const selected = this.#state.selected, id = selected.id, editing = this.#state.phase === 'editing';
    this.#publish({ phase: editing ? 'editing' : 'ready', current: null, receipt: null, history: null, proposal: null, issue: null });
    // Publication may synchronously select another lot or clear the search. Never read A
    // beneath B's heading, nor turn A's DTO into B's review/confirmation.
    if (!this.#allowed(lease) || this.#pending || this.#state.selected !== selected) return;
    await this.#get('/stock/lots/' + id + '/prices', 'read', v => this.#purchaseProjection(purchase => priceSnapshot(v, id, purchase)), current => {
      if (this.#state.selected === selected) this.#publish({ phase: editing ? 'editing' : 'ready', current });
    }, lease);
  }
  edit(field: 'retail' | 'purchase', lease: Lease | null) {
    if (!this.#browsable(lease) || this.#state.phase !== 'ready' || !this.#state.current || !['retail', 'purchase'].includes(field) || (field === 'retail' ? !this.canRetail : !this.canPurchaseWrite)) return;
    const minor = field === 'retail' ? this.#state.current.data.retailPriceMinor : this.#state.current.data.purchasePriceMinor!;
    this.#publish({ phase: 'editing', field, input: rubleInput(minor), unknown: minor === null, proposal: null, issue: null });
  }
  input(value: string, unknown: boolean, lease: Lease | null) {
    if (!this.#allowed(lease) || this.#pending || this.#state.phase !== 'editing' || typeof value !== 'string' || value.length > 32 || typeof unknown !== 'boolean') return;
    this.#publish({ input: value, unknown: this.#state.field === 'purchase' && unknown, issue: null });
  }
  prepare(lease: Lease | null) {
    if (!this.#allowed(lease) || this.#pending || this.#state.phase !== 'editing' || !this.#state.current) return;
    const p = proposal(this.#state.current, this.#state.field, this.#state.input, this.#state.unknown);
    if (p) this.#publish({ phase: 'confirming', proposal: p, issue: null }); else this.#publish({ issue: 'invalid_money' });
  }
  back(lease: Lease | null) {
    if (!this.#allowed(lease) || this.#pending || !['editing', 'confirming', 'rejected'].includes(this.#state.phase)) return;
    this.#publish({ phase: this.#state.phase === 'confirming' ? 'editing' : 'ready', proposal: null, issue: null });
  }
  confirm(lease: Lease | null) { return this.#state.phase === 'confirming' ? this.#send(lease) : Promise.resolve(); }
  retry(lease: Lease | null) { return this.#state.phase === 'unknown' ? this.#send(lease) : Promise.resolve(); }
  async #send(lease: Lease | null) {
    const p = this.#state.proposal;
    if (!this.#allowed(lease) || this.#pending || !p || (p.field === 'retail' ? !this.canRetail : !this.canPurchaseWrite)) return;
    const pending: Pending = { controller: new AbortController(), invoked: false, write: true, wasUnknown: this.#state.phase === 'unknown' }; this.#pending = pending;
    try { this.#publish({ phase: 'saving', busy: 'write', issue: null }); }
    catch (error) { if (this.#pending === pending) { this.#pending = null; this.#state = freeze({ ...this.#state, phase: pending.wasUnknown ? 'unknown' : 'confirming', busy: null }); } throw error; }
    const live = () => this.#pending === pending && this.#allowed(lease); if (!live()) return;
    const signal = requestSignal(pending.controller.signal, 10000);
    let result: { phase: 'applied' | 'conflict'; receipt: PriceSnapshot } | { phase: 'unknown' | 'rejected'; issue: string } | { denied: true } | typeof scopeChanged;
    try {
      pending.invoked = true;
      const response = await this.fetcher(`/stock/lots/prices/${p.field}/commands`, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal, headers: { 'content-type': 'application/json' }, body: p.body }); signal.throwIfAborted();
      if ([401, 403].includes(response.status)) { void response.body?.cancel().catch(() => {}); result = { denied: true }; }
      else {
        const raw = await priceJson(response, signal); signal.throwIfAborted(); if (!record(raw)) throw Error('invalid_response');
        if (response.status === 400 && raw.error === 'VALIDATION_ERROR' || response.status === 409 && raw.error === 'IDEMPOTENCY_MISMATCH')
          result = { phase: pending.wasUnknown ? 'unknown' : 'rejected', issue: 'rejected' };
        else {
          const applied = response.status === 200 && raw.outcome === 'applied', conflict = response.status === 409 && raw.outcome === 'version_conflict';
          if ((!applied && !conflict) || raw.commandId !== p.command.commandId || raw.objectId !== p.command.objectId) throw Error('invalid_response');
          const decode = (purchase: boolean) => {
            const current = priceSnapshot({ version: raw.version, data: raw.data }, p.command.objectId, purchase);
            if (conflict && current.version === p.command.expectedVersion) throw Error('invalid_response');
            if (applied) {
              const key = p.field === 'retail' ? 'retailPriceMinor' : 'purchasePriceMinor', versionKey = p.field === 'retail' ? 'retailPriceVersion' : 'purchasePriceVersion';
              const showsChangedField = p.field === 'retail' || purchase;
              if (current.version !== p.command.expectedVersion + 1 ||
                  (showsChangedField && (current.data[key] !== p.command.payload[key] || current.data[versionKey] !== current.version)) ||
                  (p.field === 'purchase' && current.data.retailPriceMinor !== p.base.data.retailPriceMinor) ||
                  (p.field === 'retail' && purchase && current.data.purchasePriceMinor !== p.base.data.purchasePriceMinor)) throw Error('invalid_response');
            }
            return current;
          };
          const receipt = this.#purchaseProjection(decode);
          result = receipt === scopeChanged ? scopeChanged : { phase: applied ? 'applied' : 'conflict', receipt };
        }
      }
    } catch { result = { phase: 'unknown', issue: 'unknown' }; }
    if (!live()) return;
    if (result === scopeChanged) { this.#recheckScope(lease); return; }
    this.#pending = null;
    if ('denied' in result) this.#deny();
    else if ('receipt' in result) this.#publish({ ...result, current: null, proposal: null, history: null, busy: null, issue: null });
    else this.#publish({ ...result, busy: null });
  }
  async history(lease: Lease | null, next = false) {
    const price = this.#state.current ?? this.#state.receipt;
    if (!this.#browsable(lease) || !price || next && !this.#state.history?.hasMore) return;
    const id = price.data.id, after = next ? this.#state.history!.nextSequence : 0;
    await this.#get(`/stock/lots/${id}/prices/history?after=${after}`, 'history', v => this.#purchaseProjection(purchase => priceHistory(v, purchase, after)), history => this.#publish({ history, historyAfter: after }), lease);
  }
}
