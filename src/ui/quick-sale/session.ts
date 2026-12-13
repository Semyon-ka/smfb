import type { ShellContext } from '../shell/workspace.js';
import { requestSignal } from '../request-signal.js';
import { priceJson } from '../lot-prices/client.js';
import { record } from '../../stock/schema.js';
import { options, prepare, receipt } from './client.js';
import type { ComponentInput, Input, Proposal } from './client.js';
import { freeze } from '../receipt-editor/client.js';

type Lease = Readonly<object>;
type Phase = 'inactive' | 'ready' | 'checking' | 'disabled' | 'available' | 'editing' | 'confirming' | 'saving' | 'unknown' | 'applied' | 'conflict' | 'rejected' | 'disposed';
type State = Readonly<{ phase: Phase; draft: Input; proposal: Proposal | null; issue: string | null; cashReady: boolean }>;
const emptyDraft = (): Input => ({ total: '', lines: [{ kind: '', description: '', quantity: '', components: [] }], payments: [{ amount: '', method: '', verificationBasis: '' }] });
const empty = (phase: Phase): State => freeze({ phase, draft: emptyDraft(), proposal: null, issue: null, cashReady: false });
const hidden = empty('inactive');
type Pending = { controller: AbortController; write: boolean; invoked: boolean; wasUnknown: boolean };
export class QuickSaleSession {
  readonly actions; readonly canRead: boolean; readonly canCash: boolean;
  #state = empty('inactive'); #lease: Lease | null = null; #revision: number | null = null; #terminal = false; #pending: Pending | null = null; #recovery: State | null = null; #listeners = new Set<() => void>();
  constructor(private readonly context: ShellContext, private readonly denied: () => void, private readonly verified: () => number | null, private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    const rights = context.access.permissions; this.canRead = ['section.orders','orders.read','orders.write','payments.record'].every(r => rights.includes(r)); this.canCash = ['section.cash','cash.read','cash.record'].every(r => rights.includes(r));
    const self = this; this.actions = Object.freeze({ get snapshot() { return self.snapshot; }, get lease() { return self.lease; }, get canCash() { return self.#live() && self.canCash && self.#state.cashReady; }, subscribe: this.subscribe, read: (lease: Lease | null) => this.read(lease), start: (lease: Lease | null) => this.start(lease), edit: (input: Input, lease: Lease | null) => this.edit(input, lease), prepare: (lease: Lease | null) => this.prepare(lease), back: (lease: Lease | null) => this.back(lease), confirm: (lease: Lease | null) => this.send(lease, false), retry: (lease: Lease | null) => this.send(lease, true) });
  }
  #live() { return !this.#terminal && this.#lease !== null && this.#revision !== null && this.#revision === this.verified(); }
  #allowed(lease: Lease | null) { return !!lease && lease === this.#lease && this.#live() && this.canRead; }
  get lease() { return this.#live() ? this.#lease : null; }
  get snapshot() { return this.#terminal || this.#live() ? this.#state : hidden; }
  subscribe = (fn: () => void) => { if (this.#terminal) return () => {}; this.#listeners.add(fn); return () => { this.#listeners.delete(fn); }; };
  #publish(patch: Partial<State>) { this.#state = freeze({ ...this.#state, ...patch }); const state = this.#state; let failure: unknown; for (const fn of this.#listeners) { if (state !== this.#state) break; try { fn(); } catch (error) { failure ??= error; } } if (failure) throw failure; }
  activate() { if (this.#terminal || this.#lease || !this.canRead) return; const revision = this.verified(); if (revision === null) return; this.#revision = revision; this.#lease = Object.freeze({}); this.#state = this.#recovery ?? empty('ready'); this.#recovery = null; this.#publish({}); }
  suspend() { if (this.#terminal || !this.#lease) return; const p = this.#pending, unknown = this.#state.phase === 'unknown' || !!(p?.write && (p.invoked || p.wasUnknown)); const phase = unknown ? 'unknown' : this.#state.phase === 'applied' ? 'applied' : this.#state.phase === 'conflict' ? 'conflict' : 'ready'; this.#recovery = freeze({ ...this.#state, phase, draft: phase === 'applied' ? emptyDraft() : this.#state.draft, proposal: unknown ? this.#state.proposal : null, issue: unknown ? 'unknown' : this.#state.issue, cashReady: false }); this.#pending = null; this.#lease = null; this.#revision = null; this.#state = empty('inactive'); p?.controller.abort(); this.#publish({}); }
  dispose() { if (this.#terminal) return; const p = this.#pending; this.#terminal = true; this.#pending = null; this.#lease = null; this.#revision = null; this.#recovery = null; this.#state = empty('disposed'); p?.controller.abort(); try { this.#publish({}); } finally { this.#listeners.clear(); } }
  async read(lease: Lease | null) {
    if (!this.#allowed(lease) || this.#pending || !['ready','disabled','available','editing','rejected','conflict','applied'].includes(this.#state.phase)) return;
    const p: Pending = { controller: new AbortController(), write: false, invoked: false, wasUnknown: false }, draft = this.#state.phase === 'applied' ? emptyDraft() : this.#state.draft; this.#pending = p; try { this.#publish({ phase: 'checking', draft, proposal: null, issue: null }); } catch (error) { if (this.#pending === p) { this.#pending = null; this.#state = freeze({ ...this.#state, phase: 'ready' }); } throw error; }
    const live = () => this.#pending === p && this.#allowed(lease); if (!live()) return; const signal = requestSignal(p.controller.signal, 10000);
    try { const response = await this.fetcher('/quick-sales/options', { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }); signal.throwIfAborted();
      if ([401,403].includes(response.status)) { void response.body?.cancel().catch(() => {}); if (live()) { this.suspend(); this.denied(); } return; }
      if (response.status !== 200) { void response.body?.cancel().catch(() => {}); throw Error(); }
      const current = options(await priceJson(response, signal)); signal.throwIfAborted(); if (!live()) return; this.#pending = null; this.#publish({ phase: current.enabled && current.workdayActive ? 'available' : 'disabled', issue: current.enabled ? current.workdayActive ? null : 'workday' : 'policy', cashReady: current.canRecordCash });
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'ready', issue: 'unavailable' }); }
  }
  start(lease: Lease | null) { if (this.#allowed(lease) && !this.#pending && this.#state.phase === 'available') this.#publish({ phase: 'editing', issue: null }); }
  edit(input: Input, lease: Lease | null) { if (!this.#allowed(lease) || this.#pending || this.#state.phase !== 'editing' || !input || !Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > 30 || !Array.isArray(input.payments) || input.payments.length < 1 || input.payments.length > 8 || typeof input.total !== 'string' || input.total.length > 21 || input.lines.some(line => !line || typeof line.description !== 'string' || line.description.length > 160 || typeof line.quantity !== 'string' || line.quantity.length > 16 || !['','ready_bouquet','single_flower','assembled_bouquet'].includes(line.kind) || !Array.isArray(line.components) || line.components.length > 30 || line.components.some((component: ComponentInput) => !component || typeof component.description !== 'string' || component.description.length > 160 || typeof component.quantity !== 'string' || component.quantity.length > 16)) || input.payments.some(payment => !payment || typeof payment.amount !== 'string' || payment.amount.length > 21 || typeof payment.method !== 'string' || payment.method.length > 20 || typeof payment.verificationBasis !== 'string' || payment.verificationBasis.length > 1000)) return; this.#publish({ draft: structuredClone(input), issue: null }); }
  prepare(lease: Lease | null) { if (!this.#allowed(lease) || this.#pending || this.#state.phase !== 'editing') return; const proposal = prepare(this.#state.draft, this.canCash && this.#state.cashReady); if (!proposal || proposal === 'too_large') { this.#publish({ issue: proposal === 'too_large' ? 'too_large' : 'invalid' }); return; } this.#publish({ phase: 'confirming', proposal, issue: null }); }
  back(lease: Lease | null) { if (this.#allowed(lease) && !this.#pending && this.#state.phase === 'confirming') this.#publish({ phase: 'editing', proposal: null, issue: null }); }
  async send(lease: Lease | null, retry: boolean) {
    const proposal = this.#state.proposal; if (!this.#allowed(lease) || this.#pending || !proposal || this.#state.phase !== (retry ? 'unknown' : 'confirming')) return;
    const p: Pending = { controller: new AbortController(), write: true, invoked: false, wasUnknown: retry }; this.#pending = p; try { this.#publish({ phase: 'saving', issue: null }); } catch (error) { if (this.#pending === p) { this.#pending = null; this.#state = Object.freeze({ ...this.#state, phase: retry ? 'unknown' : 'confirming' }); } throw error; }
    const live = () => this.#pending === p && this.#allowed(lease); if (!live()) return; const signal = requestSignal(p.controller.signal, 10000);
    try { signal.throwIfAborted(); p.invoked = true; const response = await this.fetcher('/quick-sales/commands', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal, headers: { 'content-type': 'application/json' }, body: proposal.body }); signal.throwIfAborted();
      if ([401,403].includes(response.status)) { void response.body?.cancel().catch(() => {}); if (live()) { this.suspend(); this.denied(); } return; }
      const raw = await priceJson(response, signal); signal.throwIfAborted(); if (!record(raw)) throw Error();
      if (response.status === 200) { receipt(raw, proposal, this.context.actorId, this.context.location.id); if (!live()) return; this.#pending = null; this.#publish({ phase: 'applied', proposal: null, issue: null }); return; }
      if (response.status === 409 && raw.error === 'QUICK_SALE_NOT_READY') { if (!live()) return; this.#pending = null; this.#publish({ phase: 'rejected', proposal: null, issue: 'not_ready', cashReady: false }); return; }
      if (response.status === 409 && raw.outcome === 'version_conflict' && raw.commandId === proposal.commandId && raw.objectId === proposal.objectId && Number.isSafeInteger(raw.version) && (raw.version as number) > 0) { if (!live()) return; this.#pending = null; this.#publish({ phase: 'conflict', proposal: null, issue: 'conflict' }); return; }
      if (!retry && response.status === 413 && raw.error === 'REQUEST_REJECTED' && Object.keys(raw).length === 1) { if (!live()) return; this.#pending = null; this.#publish({ phase: 'editing', proposal: null, issue: 'too_large' }); return; }
      if (!retry && response.status === 400 && raw.error === 'VALIDATION_ERROR') { if (!live()) return; this.#pending = null; this.#publish({ phase: 'rejected', proposal: null, issue: 'rejected' }); return; }
      throw Error();
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'unknown', issue: 'unknown' }); }
  }
}
