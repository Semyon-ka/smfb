import type { ShellContext } from '../shell/workspace.js';
import { requestSignal } from '../request-signal.js';
import { priceJson } from '../lot-prices/client.js';
import { isUuid, MAX_QUANTITY, record, timestamp } from '../../stock/schema.js';

type Lease = Readonly<object>;
export type HistoryRow = Readonly<{ id: string; lotId: string; originalUnits: number; actualUnits: number; wasAssembled: boolean; reason: Readonly<{ code: string; label: string }>; occurredAt: string; corrected: boolean; blockedByCount: boolean }>;
type State = Readonly<{ phase: 'inactive' | 'ready' | 'loading' | 'error' | 'disposed'; listed: boolean; rows: readonly HistoryRow[]; nextBefore: string | null }>;
const empty = (phase: State['phase']): State => Object.freeze({ phase, listed: false, rows: [], nextBefore: null });
const hidden = empty('inactive');
const units = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_QUANTITY;
function parsePage(raw: unknown, before: string | null) {
  if (!record(raw) || !Array.isArray(raw.writeoffs) || raw.writeoffs.length > 100 || typeof raw.hasMore !== 'boolean') throw Error('invalid_response');
  const rows = raw.writeoffs.map(item => {
    if (!record(item) || !isUuid(item.id) || item.id === before || !isUuid(item.lotId) || !units(item.originalUnits) || item.originalUnits === 0 || !units(item.actualUnits) || typeof item.wasAssembled !== 'boolean' || !record(item.reason) || typeof item.reason.code !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(item.reason.code) || typeof item.reason.label !== 'string' || !item.reason.label.trim() || item.reason.label.length > 120 || !timestamp(item.occurredAt) || typeof item.corrected !== 'boolean' || typeof item.blockedByCount !== 'boolean') throw Error('invalid_response');
    return Object.freeze({ id: item.id, lotId: item.lotId, originalUnits: item.originalUnits, actualUnits: item.actualUnits, wasAssembled: item.wasAssembled, reason: Object.freeze({ code: item.reason.code, label: item.reason.label }), occurredAt: item.occurredAt as string, corrected: item.corrected, blockedByCount: item.blockedByCount });
  });
  if (new Set(rows.map(row => row.id)).size !== rows.length || (raw.hasMore ? !rows.length || raw.nextBefore !== rows.at(-1)?.id : raw.nextBefore !== null)) throw Error('invalid_response');
  return Object.freeze({ rows: Object.freeze(rows), nextBefore: raw.hasMore ? raw.nextBefore as string : null });
}
export class WriteoffHistorySession {
  readonly actions; readonly canRead: boolean;
  #state = empty('inactive'); #lease: Lease | null = null; #revision: number | null = null; #pending: AbortController | null = null; #terminal = false; #listeners = new Set<() => void>();
  constructor(context: ShellContext, private readonly denied: () => void, private readonly verified: () => number | null, private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    this.canRead = ['section.stock','stock.read','stock.writeoff','stock.correct'].every(right => context.access.permissions.includes(right)); const self = this;
    this.actions = Object.freeze({ get snapshot() { return self.snapshot; }, get lease() { return self.lease; }, subscribe: this.subscribe, load: (lease: Lease | null, next = false) => this.load(lease, next) });
  }
  #live() { return !this.#terminal && this.#lease !== null && this.#revision !== null && this.#revision === this.verified(); }
  #allowed(lease: Lease | null) { return !!lease && lease === this.#lease && this.#live() && this.canRead; }
  get lease() { return this.#live() ? this.#lease : null; }
  get snapshot() { return this.#terminal || this.#live() ? this.#state : hidden; }
  subscribe = (fn: () => void) => { if (this.#terminal) return () => {}; this.#listeners.add(fn); return () => { this.#listeners.delete(fn); }; };
  #publish(patch: Partial<State>) { this.#state = Object.freeze({ ...this.#state, ...patch }); const state = this.#state; let failure: unknown; for (const fn of this.#listeners) { if (state !== this.#state) break; try { fn(); } catch (error) { failure ??= error; } } if (failure) throw failure; }
  activate() { if (this.#terminal || this.#lease || !this.canRead) return; const rev = this.verified(); if (rev === null) return; this.#revision = rev; this.#lease = Object.freeze({}); this.#state = empty('ready'); this.#publish({}); }
  suspend() { if (this.#terminal) return; const pending = this.#pending; this.#pending = null; this.#lease = null; this.#revision = null; this.#state = empty('inactive'); pending?.abort(); this.#publish({}); }
  dispose() { if (this.#terminal) return; const pending = this.#pending; this.#terminal = true; this.#pending = null; this.#lease = null; this.#revision = null; this.#state = empty('disposed'); pending?.abort(); try { this.#publish({}); } finally { this.#listeners.clear(); } }
  claim(id: string, lease: Lease | null): HistoryRow | null { return this.#allowed(lease) && !this.#pending ? this.#state.rows.find(row => row.id === id) ?? null : null; }
  async load(lease: Lease | null, next = false) {
    if (!this.#allowed(lease) || this.#pending || (next && !this.#state.nextBefore)) return; const before = next ? this.#state.nextBefore : null;
    const pending = new AbortController(); this.#pending = pending; try { this.#publish({ phase: 'loading', rows: [], nextBefore: null }); } catch (error) { if (this.#pending === pending) { this.#pending = null; this.#state = empty('error'); } throw error; }
    const live = () => this.#pending === pending && this.#allowed(lease); if (!live()) return; const signal = requestSignal(pending.signal, 10000);
    try { const response = await this.fetcher('/stock/writeoffs' + (before ? '?before=' + before : ''), { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }); signal.throwIfAborted();
      if ([401,403].includes(response.status)) { void response.body?.cancel().catch(() => {}); if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; }
      if (response.status !== 200) { void response.body?.cancel().catch(() => {}); throw Error(); }
      const page = parsePage(await priceJson(response, signal), before); signal.throwIfAborted(); if (!live()) return; this.#pending = null; this.#publish({ phase: 'ready', listed: true, rows: page.rows, nextBefore: page.nextBefore });
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'error', listed: false, rows: [], nextBefore: null }); }
  }
}
