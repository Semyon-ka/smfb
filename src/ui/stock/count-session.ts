import type { ShellContext } from '../shell/workspace.js';
import { requestSignal } from '../request-signal.js';
import { priceJson } from '../lot-prices/client.js';
import { isUuid, MAX_QUANTITY, record, timestamp } from '../../stock/schema.js';

type Lease = Readonly<object>;
type Options = Readonly<{
  lotVersion: number;
  free: Readonly<{ unused: number; previouslyAssembled: number }>;
  hasSalesWithUnknownStockUsage: boolean;
}>;
type Proposal = Readonly<{ commandId: string; lotId: string; version: number; wasAssembled: boolean; actual: number; reason: string; before: number; body: string }>;
type Count = Readonly<{ previousUnits: number; actualUnits: number; deltaUnits: number; wasAssembled: boolean; reason: string; occurredAt: string }>;
type Draft = Readonly<{ lotId: string; bucket: string; actual: string; reason: string }>;
type Phase = 'inactive' | 'ready' | 'restore' | 'loading' | 'editing' | 'confirming' | 'saving' | 'unknown' | 'applied' | 'conflict' | 'validation' | 'error' | 'disposed';
type State = Readonly<{ phase: Phase; lotId: string | null; options: Options | null; proposal: Proposal | null; count: Count | null; draft: Draft | null }>;
const empty = (phase: Phase): State => Object.freeze({ phase, lotId: null, options: null, proposal: null, count: null, draft: null });
const hidden = empty('inactive');
const units = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_QUANTITY;
function parseOptions(raw: unknown): Options {
  if (!record(raw) || !units(raw.lotVersion) || raw.lotVersion < 1 || !record(raw.free) || !units(raw.free.unused) ||
      !units(raw.free.previouslyAssembled) || typeof raw.hasSalesWithUnknownStockUsage !== 'boolean') throw Error('invalid_response');
  return Object.freeze({ lotVersion: raw.lotVersion, free: Object.freeze({ unused: raw.free.unused, previouslyAssembled: raw.free.previouslyAssembled }),
    hasSalesWithUnknownStockUsage: raw.hasSalesWithUnknownStockUsage });
}
export class CountSession {
  readonly actions; readonly canWrite: boolean;
  #state = empty('inactive'); #recovery: Proposal | null = null; #draft: Draft | null = null; #lease: Lease | null = null; #revision: number | null = null; #pending: AbortController | null = null; #terminal = false; #listeners = new Set<() => void>();
  constructor(private readonly context: ShellContext, private readonly denied: () => void, private readonly verified: () => number | null, private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init), private readonly otherBlocked: () => boolean = () => false, private readonly applied: () => void = () => {}) {
    this.canWrite = context.access.permissions.includes('stock.correct'); const self = this;
    this.actions = Object.freeze({ get snapshot() { return self.snapshot; }, get lease() { return self.lease; }, subscribe: this.subscribe, open: (id: string, lease: Lease | null) => this.open(id, lease), draft: (bucket: string, actual: string, reason: string, lease: Lease | null) => this.setDraft(bucket, actual, reason, lease), cancel: (lease: Lease | null) => this.cancel(lease), prepare: (bucket: string, actual: string, reason: string, lease: Lease | null) => this.prepare(bucket, actual, reason, lease), back: (lease: Lease | null) => this.back(lease), confirm: (lease: Lease | null) => this.send(lease, false), retry: (lease: Lease | null) => this.send(lease, true) });
  }
  #live() { return !this.#terminal && this.#lease !== null && this.#revision !== null && this.#revision === this.verified(); }
  #allowed(lease: Lease | null) { return !!lease && lease === this.#lease && this.#live() && this.canWrite; }
  get lease() { return this.#live() ? this.#lease : null; }
  get snapshot() { return this.#terminal || this.#live() ? this.#state : hidden; }
  subscribe = (fn: () => void) => { if (this.#terminal) return () => {}; this.#listeners.add(fn); return () => { this.#listeners.delete(fn); }; };
  #publish(patch: Partial<State>) { this.#state = Object.freeze({ ...this.#state, ...patch }); const state = this.#state; let failure: unknown; for (const fn of this.#listeners) { if (state !== this.#state) break; try { fn(); } catch (error) { failure ??= error; } } if (failure) throw failure; }
  activate() { if (this.#terminal || this.#lease || !this.canWrite) return; const rev = this.verified(); if (rev === null) return; this.#revision = rev; this.#lease = Object.freeze({}); this.#state = this.#recovery ? Object.freeze({ ...empty('unknown'), lotId: this.#recovery.lotId, proposal: this.#recovery, draft: this.#draft }) : this.#draft ? Object.freeze({ ...empty('restore'), lotId: this.#draft.lotId, draft: this.#draft }) : empty('ready'); this.#recovery = null; this.#publish({}); }
  suspend() { if (this.#terminal) return; const pending = this.#pending; if (this.#state.phase !== 'inactive') { this.#recovery = ['saving','unknown'].includes(this.#state.phase) ? this.#state.proposal : null; this.#draft = this.#state.draft; } this.#pending = null; this.#lease = null; this.#revision = null; this.#state = empty('inactive'); pending?.abort(); this.#publish({}); }
  dispose() { if (this.#terminal) return; const pending = this.#pending; this.#terminal = true; this.#pending = null; this.#lease = null; this.#revision = null; this.#recovery = null; this.#draft = null; this.#state = empty('disposed'); pending?.abort(); try { this.#publish({}); } finally { this.#listeners.clear(); } }
  async open(id: string, lease: Lease | null) {
    if (!this.#allowed(lease) || this.otherBlocked() || this.#pending || !isUuid(id) || ['unknown','saving','confirming'].includes(this.#state.phase)) return;
    const draft = this.#state.draft;
    if (draft && draft.lotId !== id && (draft.bucket || draft.actual || draft.reason)) return;
    const pending = new AbortController(); this.#pending = pending; try { this.#publish({ phase: 'loading', lotId: id, options: null, proposal: null, count: null, draft: this.#state.draft?.lotId === id ? this.#state.draft : null }); } catch (error) { if (this.#pending === pending) { this.#pending = null; this.#state = empty('error'); } throw error; }
    const live = () => this.#pending === pending && this.#allowed(lease), signal = requestSignal(pending.signal, 10000); if (!live()) return;
    try { const response = await this.fetcher('/stock/lots/' + id + '/count-options', { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }); signal.throwIfAborted();
      if ([401,403].includes(response.status)) { void response.body?.cancel().catch(() => {}); if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; }
      if (response.status !== 200) throw Error('unavailable'); const options = parseOptions(await priceJson(response, signal)); signal.throwIfAborted(); if (!live()) return; this.#pending = null; this.#publish({ phase: 'editing', options });
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'error', options: null }); }
  }
  cancel(lease: Lease | null) { if (!this.#allowed(lease) || this.#pending || !this.#state.draft || !['editing','restore','conflict','validation','error','confirming'].includes(this.#state.phase)) return; this.#draft = null; this.#publish({ ...empty('ready') }); }
  setDraft(bucket: string, actual: string, reason: string, lease: Lease | null) { const lotId = this.#state.lotId; if (!this.#allowed(lease) || this.#pending || this.#state.phase !== 'editing' || !lotId || bucket.length > 32 || actual.length > 10 || reason.length > 1000) return; this.#publish({ draft: Object.freeze({ lotId, bucket, actual, reason }) }); }
  prepare(bucket: string, actualText: string, reason: string, lease: Lease | null) {
    const { options, lotId } = this.#state; if (!this.#allowed(lease) || this.#pending || this.#state.phase !== 'editing' || !options || !lotId || !['unused','previouslyAssembled'].includes(bucket) || !/^(0|[1-9][0-9]{0,9})$/.test(actualText) || !units(Number(actualText)) || !reason.trim() || reason.length > 1000 || /[\u0000-\u001f\u007f]/.test(reason)) return;
    const commandId = crypto.randomUUID(), wasAssembled = bucket === 'previouslyAssembled', actual = Number(actualText), trimmed = reason.trim();
    const body = JSON.stringify({ schemaVersion: 1, commandId, objectId: lotId, expectedVersion: options.lotVersion, type: 'stock.count', payload: { wasAssembled, actualUnits: actual, reason: trimmed } });
    this.#publish({ phase: 'confirming', draft: Object.freeze({ lotId, bucket, actual: actualText, reason }), proposal: Object.freeze({ commandId, lotId, version: options.lotVersion, wasAssembled, actual, reason: trimmed, before: options.free[bucket as keyof Options['free']], body }) });
  }
  back(lease: Lease | null) { if (this.#allowed(lease) && !this.#pending && this.#state.phase === 'confirming') this.#publish({ phase: 'editing', proposal: null }); }
  async send(lease: Lease | null, retry: boolean) {
    const proposal = this.#state.proposal; if (!this.#allowed(lease) || this.#pending || !proposal || this.#state.phase !== (retry ? 'unknown' : 'confirming')) return;
    const pending = new AbortController(); this.#pending = pending; try { this.#publish({ phase: 'saving' }); } catch (error) { if (this.#pending === pending) { this.#pending = null; this.#state = Object.freeze({ ...this.#state, phase: retry ? 'unknown' : 'confirming' }); } throw error; }
    const live = () => this.#pending === pending && this.#allowed(lease), signal = requestSignal(pending.signal, 10000); if (!live()) return;
    try { const response = await this.fetcher('/stock/counts/commands', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal, headers: { 'content-type': 'application/json' }, body: proposal.body }); signal.throwIfAborted();
      if ([401,403].includes(response.status)) { void response.body?.cancel().catch(() => {}); if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; }
      const raw = await priceJson(response, signal); signal.throwIfAborted(); if (!record(raw)) throw Error('invalid_response');
      if (response.status === 200 && raw.outcome === 'applied' && raw.commandId === proposal.commandId && raw.objectId === proposal.lotId && raw.version === proposal.version + 1 && record(raw.data) && raw.data.lotId === proposal.lotId && record(raw.data.count)) {
        const c = raw.data.count;
        if (c.id !== proposal.commandId || c.lotId !== proposal.lotId || c.lotVersion !== raw.version || c.wasAssembled !== proposal.wasAssembled || c.previousUnits !== proposal.before || c.actualUnits !== proposal.actual || c.deltaUnits !== proposal.actual - proposal.before || c.surplusLotId !== (proposal.actual > proposal.before ? proposal.commandId : null) || c.reason !== proposal.reason || c.actorId !== this.context.actorId || !timestamp(c.occurredAt)) throw Error('invalid_response');
        if (!live()) return;
        this.#pending = null;
        this.#draft = null;
        try {
          this.#publish({ phase: 'applied', options: null, proposal: null, draft: null, count: Object.freeze({ previousUnits: proposal.before, actualUnits: proposal.actual, deltaUnits: proposal.actual - proposal.before, wasAssembled: proposal.wasAssembled, reason: proposal.reason, occurredAt: c.occurredAt as string }) });
        } finally {
          this.applied();
        }
        return;
      }
      if (!retry && response.status === 400 && raw.error === 'VALIDATION_ERROR' && Object.keys(raw).length === 1) { if (!live()) return; this.#pending = null; this.#publish({ phase: 'validation', options: null }); return; }
      if (response.status === 409 && raw.outcome === 'version_conflict' && raw.commandId === proposal.commandId && raw.objectId === proposal.lotId && units(raw.version) && raw.version > 0 && raw.version !== proposal.version && record(raw.data) && raw.data.lotId === proposal.lotId) { if (!live()) return; this.#pending = null; this.#publish({ phase: 'conflict', options: null }); return; }
      throw Error('unknown');
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'unknown', options: null }); }
  }
}
