import type { ShellContext } from '../shell/workspace.js';
import { requestSignal } from '../request-signal.js';
import { priceJson } from '../lot-prices/client.js';
import { isUuid, MAX_QUANTITY, record, timestamp } from '../../stock/schema.js';
import { WriteoffPhotoSession } from './photo-session.js';
import { WriteoffCorrectionSession } from './correction-session.js';
import { WriteoffHistorySession } from './writeoff-history-session.js';

type Lease = Readonly<object>;
type Reason = Readonly<{ code: string; label: string; requiresComment: boolean }>;
type Options = Readonly<{ lotVersion: number; available: Readonly<{ unused: number; previouslyAssembled: number }>; policy: Readonly<{ documentId: string; version: number }> | null; stockWriteOff: readonly Reason[] }>;
type Proposal = Readonly<{ commandId: string; objectId: string; expectedVersion: number; body: string; units: number; wasAssembled: boolean; reason: string; reasonLabel: string; comment: string; policy: NonNullable<Options['policy']> }>;
type State = Readonly<{ phase: 'inactive' | 'ready' | 'loading' | 'editing' | 'confirming' | 'saving' | 'unknown' | 'applied' | 'conflict' | 'error' | 'disposed'; lotId: string | null; options: Options | null; proposal: Proposal | null }>;
const empty = (phase: State['phase']): State => Object.freeze({ phase, lotId: null, options: null, proposal: null });
const hidden = empty('inactive');
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
function parseOptions(raw: unknown): Options {
  if (!record(raw) || !integer(raw.lotVersion) || raw.lotVersion < 1 || !record(raw.available) || !integer(raw.available.unused) || !integer(raw.available.previouslyAssembled) || !Array.isArray(raw.stockWriteOff) || raw.stockWriteOff.length > 30) throw Error('invalid_response');
  const policy = raw.policy;
  if (policy !== null && (!record(policy) || !isUuid(policy.documentId) || !integer(policy.version) || policy.version < 1)) throw Error('invalid_response');
  const reasons = raw.stockWriteOff.map(item => {
    if (!record(item) || typeof item.code !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(item.code) || typeof item.label !== 'string' || !item.label.trim() || item.label.length > 120 || typeof item.requiresComment !== 'boolean') throw Error('invalid_response');
    return Object.freeze({ code: item.code, label: item.label, requiresComment: item.requiresComment });
  });
  if (new Set(reasons.map(reason => reason.code)).size !== reasons.length || (policy === null && reasons.length)) throw Error('invalid_response');
  return Object.freeze({ lotVersion: raw.lotVersion, available: Object.freeze({ unused: raw.available.unused, previouslyAssembled: raw.available.previouslyAssembled }), policy: policy === null ? null : Object.freeze({ documentId: (policy as { documentId: string }).documentId, version: (policy as { version: number }).version }), stockWriteOff: Object.freeze(reasons) });
}
export class WriteoffSession {
  readonly actions; readonly canWrite: boolean;
  #state = empty('inactive'); #recovery: Proposal | null = null; #lease: Lease | null = null; #revision: number | null = null; #pending: AbortController | null = null; #terminal = false; #listeners = new Set<() => void>();
  #photo: WriteoffPhotoSession | null = null; #correction: WriteoffCorrectionSession | null = null; #applied: Readonly<{ commandId: string; lotId: string; units: number; wasAssembled: boolean; source: 'current' | 'history' }> | null = null;
  #history: WriteoffHistorySession;
  constructor(private readonly context: ShellContext, private readonly denied: () => void, private readonly verified: () => number | null,
    private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init), private readonly otherBlocked: () => boolean = () => false,
    private readonly applied: () => void = () => {}) {
    this.canWrite = context.access.permissions.includes('stock.writeoff'); this.#history = new WriteoffHistorySession(context, denied, verified, fetcher); const self = this;
    this.actions = Object.freeze({ get snapshot() { return self.snapshot; }, get lease() { return self.lease; }, get history() { return self.#live() && self.#history.canRead ? self.#history.actions : null; }, get receipt() { return self.#live() && self.#state.phase === 'applied' ? self.#applied : null; }, get correction() { return self.#live() && self.#state.phase === 'applied' && self.#correction?.canCorrect ? self.#correction.actions : null; }, get photo() { return self.#live() && self.#state.phase === 'applied' && self.#photo?.canRead ? self.#photo.actions : null; }, subscribe: this.subscribe, selectHistory: (id: string, historyLease: Lease | null, lease: Lease | null) => this.selectHistory(id, historyLease, lease), cancelDraft: (lease: Lease | null) => this.cancelDraft(lease), cancelCorrection: (lease: Lease | null) => this.cancelCorrection(lease), cancelPhotoDraft: (lease: Lease | null) => this.cancelPhotoDraft(lease), open: (id: string, lease: Lease | null) => this.open(id, lease), prepare: (bucket: string, units: string, reason: string, comment: string, lease: Lease | null) => this.prepare(bucket, units, reason, comment, lease), back: (lease: Lease | null) => this.back(lease), confirm: (lease: Lease | null) => this.send(lease, false), retry: (lease: Lease | null) => this.send(lease, true) });
  }
  #live() { return !this.#terminal && this.#lease !== null && this.#revision !== null && this.#revision === this.verified(); }
  #allowed(lease: Lease | null) { return !!lease && lease === this.#lease && this.#live() && this.canWrite; }
  #replacementBlocked() { return this.otherBlocked() || !!this.#pending || ['loading','editing','unknown','saving','confirming'].includes(this.#state.phase) || !!this.#photo && ['hashing','prepared','saving','unknown','checking'].includes(this.#photo.snapshot.phase) || !!this.#correction && ['loading','editing','saving','unknown','confirming'].includes(this.#correction.snapshot.phase); }
  get lease() { return this.#live() ? this.#lease : null; }
  get snapshot() { return this.#terminal || this.#live() ? this.#state : hidden; }
  subscribe = (fn: () => void) => { if (this.#terminal) return () => {}; this.#listeners.add(fn); return () => { this.#listeners.delete(fn); }; };
  #publish(patch: Partial<State>) { this.#state = Object.freeze({ ...this.#state, ...patch }); const state = this.#state; let failure: unknown; for (const fn of this.#listeners) { if (state !== this.#state) break; try { fn(); } catch (error) { failure ??= error; } } if (failure) throw failure; }
  activate() { if (this.#terminal || this.#lease || !this.canWrite) return; const rev = this.verified(); if (rev === null) return; this.#revision = rev; this.#lease = Object.freeze({}); this.#state = this.#recovery ? Object.freeze({ ...empty('unknown'), lotId: this.#recovery.objectId, proposal: this.#recovery }) : this.#applied ? Object.freeze({ ...empty('applied'), lotId: this.#applied.lotId }) : empty('ready'); this.#recovery = null; if (this.#applied) { this.#photo?.activate(this.#applied.commandId); this.#correction?.activate(); } this.#history.activate(); this.#publish({}); }
  suspend() { if (this.#terminal) return; const pending = this.#pending; if (this.#state.phase !== 'inactive') this.#recovery = ['saving','unknown'].includes(this.#state.phase) ? this.#state.proposal : null; this.#pending = null; this.#lease = null; this.#revision = null; this.#state = empty('inactive'); pending?.abort(); try { this.#photo?.suspend(); } finally { try { this.#correction?.suspend(); } finally { try { this.#history.suspend(); } finally { this.#publish({}); } } } }
  dispose() { if (this.#terminal) return; const pending = this.#pending; this.#terminal = true; this.#pending = null; this.#lease = null; this.#revision = null; this.#recovery = null; this.#applied = null; this.#state = empty('disposed'); pending?.abort(); try { this.#photo?.dispose(); } finally { this.#photo = null; try { this.#correction?.dispose(); } finally { this.#correction = null; try { this.#history.dispose(); } finally { try { this.#publish({}); } finally { this.#listeners.clear(); } } } } }
  async selectHistory(id: string, historyLease: Lease | null, lease: Lease | null) {
    if (!this.#allowed(lease) || this.#replacementBlocked()) return;
    const row = this.#history.claim(id, historyLease); if (!row) return;
    this.#photo?.dispose(); this.#photo = null; this.#correction?.dispose();
    if (!this.#allowed(lease)) return;
    this.#applied = Object.freeze({ commandId: row.id, lotId: row.lotId, units: row.originalUnits, wasAssembled: row.wasAssembled, source: 'history' });
    this.#photo = new WriteoffPhotoSession(this.context, this.denied, this.verified, this.fetcher, 'read');
    this.#photo.activate(row.id);
    const correction = new WriteoffCorrectionSession(this.context, this.#applied, this.denied, this.verified, this.fetcher, this.applied); this.#correction = correction; correction.activate();
    this.#publish({ phase: 'applied', lotId: row.lotId, options: null, proposal: null }); if (this.#allowed(lease) && this.#correction === correction) await correction.actions.open(correction.actions.lease);
  }
  cancelDraft(lease: Lease | null) { if (this.#allowed(lease) && !this.#pending && this.#state.phase === 'editing') this.#publish({ phase: 'ready', lotId: null, options: null, proposal: null }); }
  cancelCorrection(lease: Lease | null) {
    if (!this.#allowed(lease) || this.#state.phase !== 'applied' || !this.#applied || !this.#correction || this.#correction.snapshot.phase !== 'editing') return;
    this.#correction.dispose();
    this.#correction = new WriteoffCorrectionSession(this.context, this.#applied, this.denied, this.verified, this.fetcher, this.applied);
    this.#correction.activate();
    this.#publish({});
  }
  cancelPhotoDraft(lease: Lease | null) { if (!this.#allowed(lease) || this.#state.phase !== 'applied' || !this.#applied || !this.#photo || !['hashing','prepared'].includes(this.#photo.snapshot.phase)) return; this.#photo.dispose(); this.#photo = new WriteoffPhotoSession(this.context, this.denied, this.verified, this.fetcher); this.#photo.activate(this.#applied.commandId); this.#publish({}); }
  async open(id: string, lease: Lease | null) {
    if (!this.#allowed(lease) || this.otherBlocked() || !isUuid(id) || this.#replacementBlocked()) return;
    this.#photo?.dispose(); this.#photo = null; this.#correction?.dispose(); this.#correction = null; this.#applied = null;
    const pending = new AbortController(); this.#pending = pending;
    try { this.#publish({ phase: 'loading', lotId: id, options: null, proposal: null }); } catch (error) { if (this.#pending === pending) { this.#pending = null; this.#state = empty('error'); } throw error; }
    const live = () => this.#pending === pending && this.#allowed(lease); if (!live()) return;
    const signal = requestSignal(pending.signal, 10000);
    try { const response = await this.fetcher('/stock/lots/' + id + '/writeoff-options', { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }); signal.throwIfAborted();
      if ([401,403].includes(response.status)) { void response.body?.cancel().catch(() => {}); if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; }
      if (response.status !== 200) { void response.body?.cancel().catch(() => {}); throw Error('unavailable'); }
      const options = parseOptions(await priceJson(response, signal)); signal.throwIfAborted(); if (!live()) return; this.#pending = null; this.#publish({ phase: 'editing', options });
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'error', options: null }); }
  }
  prepare(bucket: string, unitsText: string, reason: string, comment: string, lease: Lease | null) {
    const { options, lotId } = this.#state; if (!this.#allowed(lease) || this.#pending || this.#state.phase !== 'editing' || !options?.policy || !lotId || !['unused','previouslyAssembled'].includes(bucket) || !/^[1-9][0-9]{0,9}$/.test(unitsText)) return;
    const units = Number(unitsText), selected = options.stockWriteOff.find(r => r.code === reason);
    if (!selected || !Number.isSafeInteger(units) || units > MAX_QUANTITY || units > options.available[bucket as keyof Options['available']] || typeof comment !== 'string' || comment.length > 1000 || /[\u0000-\u001f\u007f]/.test(comment) || (selected.requiresComment && !comment.trim())) return;
    const commandId = crypto.randomUUID(), wasAssembled = bucket === 'previouslyAssembled';
    const command = { schemaVersion: 1, commandId, objectId: lotId, expectedVersion: options.lotVersion, type: 'stock.writeoff', payload: { quantity: { units }, wasAssembled, reason: { code: reason, comment: comment.trim() }, policy: options.policy } };
    this.#publish({ phase: 'confirming', proposal: Object.freeze({ commandId, objectId: lotId, expectedVersion: options.lotVersion, body: JSON.stringify(command), units, wasAssembled, reason, reasonLabel: selected.label, comment: comment.trim(), policy: options.policy }) });
  }
  back(lease: Lease | null) { if (this.#allowed(lease) && !this.#pending && this.#state.phase === 'confirming') this.#publish({ phase: 'editing', proposal: null }); }
  async send(lease: Lease | null, retry: boolean) {
    const proposal = this.#state.proposal; if (!this.#allowed(lease) || this.#pending || !proposal || this.#state.phase !== (retry ? 'unknown' : 'confirming')) return;
    const pending = new AbortController(); this.#pending = pending;
    try { this.#publish({ phase: 'saving' }); } catch (error) { if (this.#pending === pending) { this.#pending = null; this.#state = Object.freeze({ ...this.#state, phase: retry ? 'unknown' : 'confirming' }); } throw error; }
    const live = () => this.#pending === pending && this.#allowed(lease); if (!live()) return;
    const signal = requestSignal(pending.signal, 10000);
    try { const response = await this.fetcher('/stock/writeoffs/commands', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal, headers: { 'content-type': 'application/json' }, body: proposal.body }); signal.throwIfAborted();
      if ([401,403].includes(response.status)) { void response.body?.cancel().catch(() => {}); if (live()) { this.#pending = null; this.suspend(); this.denied(); } return; }
      const raw = await priceJson(response, signal); signal.throwIfAborted(); if (!record(raw)) throw Error('invalid_response');
      if (response.status === 200 && raw.outcome === 'applied' && raw.commandId === proposal.commandId &&
          raw.objectId === proposal.objectId && raw.version === proposal.expectedVersion + 1 &&
          record(raw.data) && raw.data.lotId === proposal.objectId && integer(raw.data.remainingFree) &&
          record(raw.data.notice) && raw.data.notice.commandId === proposal.commandId &&
          raw.data.notice.actorId === this.context.actorId && raw.data.notice.units === proposal.units &&
          raw.data.notice.wasAssembled === proposal.wasAssembled && record(raw.data.notice.policy) &&
          raw.data.notice.policy.documentId === proposal.policy.documentId && raw.data.notice.policy.version === proposal.policy.version &&
          record(raw.data.notice.reason) && raw.data.notice.reason.code === proposal.reason &&
          raw.data.notice.reason.label === proposal.reasonLabel && raw.data.notice.reason.comment === proposal.comment &&
          timestamp(raw.data.notice.occurredAt)) {
        if (!live()) return;
        this.#pending = null;
        this.#applied = Object.freeze({ commandId: proposal.commandId, lotId: proposal.objectId, units: proposal.units, wasAssembled: proposal.wasAssembled, source: 'current' });
        this.#photo = new WriteoffPhotoSession(this.context, this.denied, this.verified, this.fetcher);
        this.#photo.activate(proposal.commandId);
        this.#correction = new WriteoffCorrectionSession(this.context, this.#applied, this.denied, this.verified, this.fetcher, this.applied);
        this.#correction.activate();
        try { this.#publish({ phase: 'applied', options: null, proposal: null }); }
        finally { this.applied(); }
        return;
      }
      if (!retry && response.status === 400 && raw.error === 'VALIDATION_ERROR') { if (!live()) return; this.#pending = null; this.#publish({ phase: 'error', options: null, proposal: null }); return; }
      if (response.status === 409 && raw.outcome === 'version_conflict' && raw.commandId === proposal.commandId && raw.objectId === proposal.objectId && integer(raw.version) && raw.version > 0 && raw.version !== proposal.expectedVersion && record(raw.data) && raw.data.lotId === proposal.objectId && integer(raw.data.remainingFree)) { if (!live()) return; this.#pending = null; this.#publish({ phase: 'conflict', options: null, proposal: null }); return; }
      throw Error('unknown');
    } catch { if (!live()) return; this.#pending = null; this.#publish({ phase: 'unknown', options: null }); }
  }
}
