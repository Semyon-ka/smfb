import type { ShellContext } from '../shell/workspace.js';
import { requestSignal } from '../request-signal.js';
import { priceJson } from '../lot-prices/client.js';
import { isUuid, MAX_QUANTITY, timestamp } from '../../stock/schema.js';

type Item = Readonly<{ id: string; lotId: string; previousUnits: number; actualUnits: number; occurredAt: string }>;
type List = Readonly<{ items: readonly Item[]; more: boolean; loaded: boolean; busy: boolean; error: boolean }>;
type Kind = 'counts' | 'corrections';
type State = Readonly<Record<Kind, List>>;
const emptyList = (): List => Object.freeze({ items: [], more: false, loaded: false, busy: false, error: false });
const empty = (): State => Object.freeze({ counts: emptyList(), corrections: emptyList() });
const units = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_QUANTITY;

export class StockNoticeSession {
  #state = empty(); #lease: object | null = null; #revision: number | null = null; #disposed = false;
  #pending: Partial<Record<Kind, AbortController>> = {}; #listeners = new Set<() => void>();
  readonly actions;
  readonly canRead: boolean;
  constructor(context: ShellContext, private readonly denied: () => void, private readonly verified: () => number | null, private readonly fetcher: typeof fetch = globalThis.fetch) {
    this.canRead = context.access.role === 'admin' && ['section.stock', 'stock.read'].every(r => context.access.permissions.includes(r)) &&
      (context.location.kind !== 'warehouse' || context.access.permissions.includes('stock.hidden.read'));
    const self = this;
    this.actions = Object.freeze({ get snapshot() { return self.snapshot; }, get lease() { return self.lease; }, subscribe: this.subscribe, load: (kind: Kind, lease: object | null, next = false) => this.load(kind, lease, next) });
  }
  #live() { return !this.#disposed && this.#lease !== null && this.#revision !== null && this.#revision === this.verified(); }
  get lease() { return this.#live() ? this.#lease : null; }
  get snapshot() { return this.#live() ? this.#state : hidden; }
  subscribe = (fn: () => void) => { this.#listeners.add(fn); return () => { this.#listeners.delete(fn); }; };
  #publish(kind: Kind, value: List) { this.#state = Object.freeze({ ...this.#state, [kind]: Object.freeze(value) }); for (const fn of this.#listeners) fn(); }
  activate() { if (this.#disposed || this.#lease || !this.canRead) return; const revision = this.verified(); if (revision === null) return; this.#revision = revision; this.#lease = Object.freeze({}); this.#state = empty(); }
  suspend() { this.#lease = null; this.#revision = null; for (const p of Object.values(this.#pending)) p?.abort(); this.#pending = {}; this.#state = empty(); for (const fn of this.#listeners) fn(); }
  dispose() { this.#disposed = true; this.suspend(); this.#listeners.clear(); }
  async load(kind: Kind, lease: object | null, next = false) {
    if (!lease || lease !== this.lease || this.#pending[kind] || next && !this.#state[kind].more) return;
    const old = this.#state[kind], after = next ? old.items.at(-1)?.id : undefined;
    if (next && !after) return;
    const pending = new AbortController(); this.#pending[kind] = pending;
    this.#publish(kind, { ...old, busy: true, error: false });
    const live = () => this.#pending[kind] === pending && lease === this.lease;
    if (!live()) return;
    const signal = requestSignal(pending.signal, 10000);
    try {
      const path = kind === 'counts' ? '/stock/count-notifications' : '/stock/writeoff-correction-notifications';
      const response = await this.fetcher(path + (after ? '?after=' + encodeURIComponent(after) : ''), { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) { if (live()) { this.suspend(); this.denied(); } return; }
      if (response.status !== 200) throw Error('unavailable');
      const raw = await priceJson(response, signal) as Record<string, unknown>; signal.throwIfAborted();
      const items = raw[kind];
      if (!Array.isArray(items) || items.length > 100 || typeof raw.hasMore !== 'boolean' || raw.hasMore && !items.length) throw Error('invalid');
      let previous = after ?? '';
      const parsed = items.map((item: unknown): Item => {
        if (!item || typeof item !== 'object') throw Error('invalid');
        const row = item as Record<string, unknown>;
        if (!isUuid(row.id) || row.id <= previous || !isUuid(row.lotId) || !units(row.previousUnits) || !units(row.actualUnits) || typeof row.occurredAt !== 'string' || !timestamp(row.occurredAt)) throw Error('invalid');
        previous = row.id;
        return Object.freeze({ id: row.id, lotId: row.lotId, previousUnits: row.previousUnits as number, actualUnits: row.actualUnits as number, occurredAt: row.occurredAt });
      });
      if (!live()) return; delete this.#pending[kind];
      this.#publish(kind, { items: next ? [...old.items, ...parsed] : parsed, more: raw.hasMore, loaded: true, busy: false, error: false });
    } catch { if (!live()) return; delete this.#pending[kind]; this.#publish(kind, { ...old, busy: false, error: true }); }
  }
}
const hidden = empty();
