import type { ShellContext } from '../shell/workspace.js';
import { requestSignal } from '../request-signal.js';
import { priceJson } from '../lot-prices/client.js';
import { isUuid, MAX_QUANTITY, record, timestamp } from '../../stock/schema.js';

type Lease = Readonly<object>;
type Reason = Readonly<{ code: string; label: string; requiresComment: boolean }>;
type Policy = Readonly<{ documentId: string; version: number }>;
type Options = Readonly<{ writeoffId: string; lotId: string; lotVersion: number; originalUnits: number; previousUnits: number; wasAssembled: boolean; remainingFree: number; availableInGroup: number; policy: Policy | null; recordCorrection: readonly Reason[]; blockedByCount: boolean }>;
type Proposal = Readonly<{ commandId: string; body: string; expectedVersion: number; actualUnits: number; previousUnits: number; remainingFree: number; wasAssembled: boolean; reason: string; reasonLabel: string; comment: string; policy: Policy }>;
type State = Readonly<{ phase: 'inactive' | 'ready' | 'loading' | 'editing' | 'confirming' | 'saving' | 'unknown' | 'applied' | 'conflict' | 'review' | 'error' | 'disposed'; options: Options | null; proposal: Proposal | null }>;
const empty = (phase: State['phase']): State => Object.freeze({ phase, options: null, proposal: null });
const hidden = empty('inactive');
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_QUANTITY;
const balance = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
export function correctionUnits(input: string, options: Options): number | null {
  if (!/^(0|[1-9][0-9]{0,9})$/.test(input)) return null;
  const units = Number(input);
  const additional = units - options.previousUnits;
  return integer(units) && additional !== 0 && additional <= options.availableInGroup ? units : null;
}

type Target = Readonly<{ commandId: string; lotId: string; units: number; wasAssembled: boolean }>;
function parseOptions(raw: unknown, target: Target): Options {
  if (!record(raw) || raw.writeoffId !== target.commandId || raw.lotId !== target.lotId || !Number.isSafeInteger(raw.lotVersion) || (raw.lotVersion as number) < 1 || raw.originalUnits !== target.units || raw.wasAssembled !== target.wasAssembled || !integer(raw.previousUnits) || !balance(raw.remainingFree) || typeof raw.blockedByCount !== 'boolean' || !Array.isArray(raw.recordCorrection) || raw.recordCorrection.length > 30) throw Error('invalid_response');
  if (!balance(raw.availableInGroup) || raw.availableInGroup > raw.remainingFree) throw Error('invalid_response');
  const policy = raw.policy;
  if (policy !== null && (!record(policy) || !isUuid(policy.documentId) || !Number.isSafeInteger(policy.version) || (policy.version as number) < 1)) throw Error('invalid_response');
  const reasons = raw.recordCorrection.map(item => { if (!record(item) || typeof item.code !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(item.code) || typeof item.label !== 'string' || !item.label.trim() || item.label.length > 120 || typeof item.requiresComment !== 'boolean') throw Error('invalid_response'); return Object.freeze({ code: item.code, label: item.label, requiresComment: item.requiresComment }); });
  if (new Set(reasons.map(r => r.code)).size !== reasons.length || (policy === null && reasons.length)) throw Error('invalid_response');
  return Object.freeze({ writeoffId: target.commandId, lotId: target.lotId, lotVersion: raw.lotVersion as number, originalUnits: target.units, previousUnits: raw.previousUnits, wasAssembled: target.wasAssembled, remainingFree: raw.remainingFree, availableInGroup: raw.availableInGroup, policy: policy === null ? null : Object.freeze({ documentId: (policy as Policy).documentId, version: (policy as Policy).version }), recordCorrection: Object.freeze(reasons), blockedByCount: raw.blockedByCount });
}
export class WriteoffCorrectionSession {
  readonly actions; readonly canCorrect: boolean;
  #state = empty('inactive'); #recovery: Proposal | null = null; #lease: Lease | null = null; #revision: number | null = null; #pending: AbortController | null = null; #terminal = false; #listeners = new Set<() => void>();
  constructor(private readonly context: ShellContext, private readonly target: Target, private readonly denied: () => void, private readonly verified: () => number | null,
    private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init), private readonly applied: () => void = () => {}) {
    this.canCorrect = ['section.stock','stock.read','stock.writeoff','stock.correct'].every(right => context.access.permissions.includes(right)); const self = this;
    this.actions = Object.freeze({ get snapshot() { return self.snapshot; }, get lease() { return self.lease; }, subscribe: this.subscribe, open: (lease: Lease | null) => this.open(lease), prepare: (units: string, reason: string, comment: string, lease: Lease | null) => this.prepare(units, reason, comment, lease), back: (lease: Lease | null) => this.back(lease), confirm: (lease: Lease | null) => this.send(lease, false), retry: (lease: Lease | null) => this.send(lease, true) });
  }
  #live() { return !this.#terminal && this.#lease !== null && this.#revision !== null && this.#revision === this.verified(); }
  #allowed(lease: Lease | null) { return !!lease && lease === this.#lease && this.#live() && this.canCorrect; }
  get lease() { return this.#live() ? this.#lease : null; }
  get snapshot() { return this.#terminal || this.#live() ? this.#state : hidden; }
  subscribe = (fn: () => void) => { if (this.#terminal) return () => {}; this.#listeners.add(fn); return () => { this.#listeners.delete(fn); }; };
  #publish(patch: Partial<State>) { this.#state = Object.freeze({ ...this.#state, ...patch }); const state = this.#state; let failure: unknown; for (const fn of this.#listeners) { if (state !== this.#state) break; try { fn(); } catch (error) { failure ??= error; } } if (failure) throw failure; }
  activate() { if (this.#terminal || this.#lease || !this.canCorrect) return; const rev = this.verified(); if (rev === null) return; this.#revision = rev; this.#lease = Object.freeze({}); this.#state = this.#recovery ? Object.freeze({ ...empty('unknown'), proposal: this.#recovery }) : empty('ready'); this.#recovery = null; this.#publish({}); }
  suspend() { if (this.#terminal) return; const pending = this.#pending; if (this.#state.phase !== 'inactive') this.#recovery = ['saving','unknown'].includes(this.#state.phase) ? this.#state.proposal : null; this.#pending = null; this.#lease = null; this.#revision = null; this.#state = empty('inactive'); pending?.abort(); this.#publish({}); }
  dispose() { if (this.#terminal) return; const pending = this.#pending; this.#terminal = true; this.#pending = null; this.#lease = null; this.#revision = null; this.#recovery = null; this.#state = empty('disposed'); pending?.abort(); try { this.#publish({}); } finally { this.#listeners.clear(); } }
  async open(lease: Lease | null) {
    if (!this.#allowed(lease) || this.#pending || ['unknown','saving','confirming'].includes(this.#state.phase)) return;
    const pending = new AbortController(); this.#pending = pending; try { this.#publish({ phase: 'loading', options: null, proposal: null }); } catch (error) { if (this.#pending === pending) { this.#pending = null; this.#state = empty('error'); } throw error; }
    const live = () => this.#pending === pending && this.#allowed(lease); if (!live()) return; const signal = requestSignal(pending.signal, 10000);
    try { const response = await this.fetcher('/stock/writeoffs/' + this.target.commandId + '/correction-options', { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }); signal.throwIfAborted();
      if ([401,403].includes(response.status)) { void response.body?.cancel().catch(() => {}); if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; }
      if (response.status !== 200) { void response.body?.cancel().catch(() => {}); throw Error(); }
      const options = parseOptions(await priceJson(response, signal), this.target); signal.throwIfAborted(); if (!live()) return; this.#pending = null; this.#publish({ phase: options.blockedByCount ? 'review' : 'editing', options });
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'error', options: null }); }
  }
  prepare(input: string, reason: string, comment: string, lease: Lease | null) {
    const options = this.#state.options; if (!this.#allowed(lease) || this.#pending || this.#state.phase !== 'editing' || !options?.policy || options.blockedByCount) return;
    const units = correctionUnits(input, options), selected = options.recordCorrection.find(r => r.code === reason);
    if (units === null || !selected || typeof comment !== 'string' || comment.length > 1000 || /[\u0000-\u001f\u007f]/.test(comment) || (selected.requiresComment && !comment.trim())) return;
    const commandId = crypto.randomUUID(); const command = { schemaVersion: 1, commandId, objectId: this.target.commandId, expectedVersion: options.lotVersion, type: 'stock.writeoff.correct', payload: { actualUnits: units, correctionReason: { code: reason, comment: comment.trim() }, policy: options.policy } };
    this.#publish({ phase: 'confirming', proposal: Object.freeze({ commandId, body: JSON.stringify(command), expectedVersion: options.lotVersion, actualUnits: units, previousUnits: options.previousUnits, remainingFree: options.remainingFree, wasAssembled: options.wasAssembled, reason, reasonLabel: selected.label, comment: comment.trim(), policy: options.policy }) });
  }
  back(lease: Lease | null) { if (this.#allowed(lease) && !this.#pending && this.#state.phase === 'confirming') this.#publish({ phase: 'editing', proposal: null }); }
  async send(lease: Lease | null, retry: boolean) {
    const proposal = this.#state.proposal; if (!this.#allowed(lease) || this.#pending || !proposal || this.#state.phase !== (retry ? 'unknown' : 'confirming')) return;
    const pending = new AbortController(); this.#pending = pending; try { this.#publish({ phase: 'saving' }); } catch (error) { if (this.#pending === pending) { this.#pending = null; this.#state = Object.freeze({ ...this.#state, phase: retry ? 'unknown' : 'confirming' }); } throw error; }
    const live = () => this.#pending === pending && this.#allowed(lease); if (!live()) return; const signal = requestSignal(pending.signal, 10000);
    try { const response = await this.fetcher('/stock/writeoffs/correction/commands', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal, headers: { 'content-type': 'application/json' }, body: proposal.body }); signal.throwIfAborted();
      if ([401,403].includes(response.status)) { void response.body?.cancel().catch(() => {}); if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; }
      const raw = await priceJson(response, signal); signal.throwIfAborted(); if (!record(raw)) throw Error();
      if (response.status === 200 && raw.outcome === 'applied' && raw.commandId === proposal.commandId &&
          raw.objectId === this.target.commandId && raw.version === proposal.expectedVersion + 1 && record(raw.data) &&
          raw.data.writeoffId === this.target.commandId && raw.data.lotId === this.target.lotId &&
          raw.data.remainingFree === proposal.remainingFree + proposal.previousUnits - proposal.actualUnits &&
          raw.data.previousUnits === proposal.actualUnits && record(raw.data.correction)) {
        const correction = raw.data.correction;
        if (correction.id !== proposal.commandId || correction.writeoffId !== this.target.commandId ||
            correction.lotId !== this.target.lotId || correction.lotVersion !== raw.version ||
            correction.previousUnits !== proposal.previousUnits || correction.actualUnits !== proposal.actualUnits ||
            correction.deltaUnits !== proposal.previousUnits - proposal.actualUnits || correction.wasAssembled !== proposal.wasAssembled ||
            correction.actorId !== this.context.actorId || !record(correction.reason) || correction.reason.code !== proposal.reason ||
            correction.reason.label !== proposal.reasonLabel || correction.reason.comment !== proposal.comment ||
            !record(correction.policy) || correction.policy.documentId !== proposal.policy.documentId ||
            correction.policy.version !== proposal.policy.version || !timestamp(correction.occurredAt)) throw Error('unknown');
        if (!live()) return;
        this.#pending = null;
        try { this.#publish({ phase: 'applied', options: null, proposal: null }); }
        finally { this.applied(); }
        return;
      }
      if (response.status === 409 && raw.error === 'STOCK_COUNT_REVIEW_REQUIRED') { if (!live()) return; this.#pending = null; this.#publish({ phase: 'review', options: null, proposal: null }); return; }
      if (response.status === 409 && raw.outcome === 'version_conflict' && raw.commandId === proposal.commandId && raw.objectId === this.target.commandId && Number.isSafeInteger(raw.version) && (raw.version as number) > 0 && raw.version !== proposal.expectedVersion && record(raw.data) && raw.data.writeoffId === this.target.commandId && raw.data.lotId === this.target.lotId && balance(raw.data.remainingFree) && integer(raw.data.previousUnits) && typeof raw.data.blockedByCount === 'boolean') { if (!live()) return; this.#pending = null; this.#publish({ phase: raw.data.blockedByCount ? 'review' : 'conflict', options: null, proposal: null }); return; }
      if (!retry && response.status === 400 && raw.error === 'VALIDATION_ERROR') { if (!live()) return; this.#pending = null; this.#publish({ phase: 'error', options: null, proposal: null }); return; }
      throw Error();
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'unknown', options: null }); }
  }
}
