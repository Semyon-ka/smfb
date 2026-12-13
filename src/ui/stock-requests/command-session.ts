import { StockRequestCommands, prepareRequestCommand, StockRequestProposalError } from './commands.js';
import type { PreparedRequestCommand } from './commands.js';
import { StockRequestReads, StockRequestReadError } from './reader.js';
import type { RequestSnapshot } from './reader.js';
import type { Data } from '../../platform/commands.js';
import { uuid } from '../../stock/requests/schema.js';
import { copyCreateInput, createInputPayload, emptyCreateInput } from './create-input.js';
import type { StockRequestCreateInput } from './create-input.js';
import { copyStateInput, emptyStateInput } from './state-input.js';
import type { StockRequestStateInput } from './state-input.js';
import { copyProgressInput, progressInputFor, progressInputPayload } from './progress-input.js';
import type { StockRequestProgressInput } from './progress-input.js';

type Lease = Readonly<object>;
type CommandType = Parameters<typeof prepareRequestCommand>[1];
type Scope = PreparedRequestCommand['scope'];
type Phase = 'inactive' | 'closed' | 'loading' | 'editing' | 'confirming' | 'saving' | 'unknown' |
  'applied' | 'conflict' | 'rejected' | 'error' | 'not_found' | 'denied' | 'disposed';
export type StockRequestCommandState = Readonly<{ phase: Phase; targetId: string | null;
  base: RequestSnapshot | null; draft: Data | null; proposal: PreparedRequestCommand | null;
  createInput: StockRequestCreateInput | null;
  commentInput: string | null;
  stateInput: StockRequestStateInput | null;
  // The sentinel records progress mode before a successful GET, never an editable draft.
  progressInput: StockRequestProgressInput | 'awaiting_base' | null;
  current: RequestSnapshot | null; issue: 'validation' | 'unavailable' | 'unknown' | 'VALIDATION_ERROR' |
    'NOT_FOUND' | 'IDEMPOTENCY_MISMATCH' | null }>;
type Pending = Readonly<{ controller: AbortController; previouslyUnknown: boolean }> & { invoked: boolean };
const blank = (phase: Phase): StockRequestCommandState => Object.freeze({ phase, targetId: null,
  base: null, draft: null, proposal: null, createInput: null, commentInput: null, stateInput: null, progressInput: null, current: null, issue: null });
const hidden = blank('inactive');

// Unmounted memory-only consumer. The accepted Workspace must recreate this owner on ANY
// complete tenant/actor/point/assignment/version/permissions mismatch, and invalidate its
// verified revision BEFORE suspend. Pages get only actions with a lease captured at render.
// A receipt, including409, can be historical: another edit requires an explicit fresh GET.
export class StockRequestCommandSession {
  readonly actions;
  readonly canWrite: boolean;
  #scope: Scope;
  #reads: StockRequestReads;
  #commands: StockRequestCommands;
  #active = false;
  #revision: number | null = null;
  #lease: Lease | null = null;
  #terminal: 'denied' | 'disposed' | null = null;
  #state: StockRequestCommandState = hidden;
  #recovery: StockRequestCommandState | null = null;
  #pending: Pending | null = null;
  #epoch = 0;
  #listeners = new Set<() => void>();
  constructor(scope: Scope, permissions: readonly string[], private readonly denied: () => void,
    private readonly scopeRevision: () => number | null,
    request: typeof fetch = (input, init) => globalThis.fetch(input, init)) {
    const copy = structuredClone(scope);
    if (!uuid(copy.actorId) || typeof copy.locationId !== 'string' || !copy.locationId.trim() || copy.locationId.length > 128)
      throw new StockRequestProposalError();
    this.#scope = Object.freeze({ actorId: copy.actorId, locationId: copy.locationId });
    this.canWrite = ['section.stock', 'stock.read', 'stock.requests.write'].every(right => permissions.includes(right));
    this.#reads = new StockRequestReads(copy.locationId, request); this.#commands = new StockRequestCommands(request);
    const owner = this;
    this.actions = Object.freeze({
      get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; }, subscribe: this.subscribe,
      openNew: (lease: Lease | null) => this.openNew(lease),
      open: (id: string, lease: Lease | null) => this.open(id, lease),
      openState: (id: string, lease: Lease | null) => this.openState(id, lease),
      openProgress: (id: string, lease: Lease | null) => this.openProgress(id, lease),
      reload: (lease: Lease | null) => this.reload(lease),
      prepare: (type: CommandType, payload: unknown, lease: Lease | null) => this.prepare(type, payload, lease),
      setCreateInput: (input: unknown, lease: Lease | null) => this.setCreateInput(input, lease),
      prepareCreate: (lease: Lease | null) => this.prepareCreate(lease),
      setCommentInput: (input: unknown, lease: Lease | null) => this.setCommentInput(input, lease),
      prepareComment: (lease: Lease | null) => this.prepareComment(lease),
      setStateInput: (input: unknown, lease: Lease | null) => this.setStateInput(input, lease),
      prepareState: (lease: Lease | null) => this.prepareState(lease),
      setProgressInput: (input: unknown, lease: Lease | null) => this.setProgressInput(input, lease),
      prepareProgress: (lease: Lease | null) => this.prepareProgress(lease),
      back: (lease: Lease | null) => this.back(lease), close: (lease: Lease | null) => this.close(lease),
      confirm: (lease: Lease | null) => this.confirm(lease), retry: (lease: Lease | null) => this.retry(lease),
    });
  }
  #liveScope(): boolean { return this.#active && !this.#terminal && this.#revision !== null && this.#revision === this.scopeRevision(); }
  #allowed(lease: Lease | null): boolean { return !!lease && lease === this.#lease && this.#liveScope() && this.canWrite; }
  get lease(): Lease | null { return this.#liveScope() ? this.#lease : null; }
  get snapshot(): StockRequestCommandState { return this.#terminal || this.#liveScope() ? this.#state : hidden; }
  subscribe = (listener: () => void) => { if (this.#terminal === 'disposed') return () => {};
    this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #notify(): void { for (const listener of this.#listeners) listener(); }
  #publish(state: StockRequestCommandState): void { this.#state = Object.freeze(state); this.#notify(); }
  activate(): void {
    if (this.#terminal) return;
    const revision = this.scopeRevision(); if (revision === null || this.#active && this.#revision === revision) return;
    if (this.#active) {
      const epoch = this.#epoch + 1; this.suspend();
      if (this.#epoch !== epoch) return;
    }
    if (this.#terminal || this.scopeRevision() !== revision) return;
    if (!this.canWrite) { this.#erase('denied'); this.denied(); return; }
    const recovery = this.#recovery; this.#recovery = null;
    this.#epoch++; this.#active = true; this.#revision = revision; this.#lease = Object.freeze({});
    this.#publish(recovery ?? blank('closed'));
  }
  suspend(): void {
    if (this.#terminal || !this.#active) return;
    const pending = this.#pending, epoch = ++this.#epoch;
    const uncertain = pending?.invoked || pending?.previouslyUnknown;
    // Recovery and hidden public state exist BEFORE synchronous abort/notification callbacks.
    // No invoked POST can be assumed rolled back; before transport invocation it is safe to confirm again.
    this.#recovery = Object.freeze({ ...this.#state,
      ...(this.#state.phase === 'saving' ? { phase: uncertain ? 'unknown' as const : 'confirming' as const,
        issue: uncertain ? 'unknown' as const : null } :
        this.#state.phase === 'loading' ? { phase: 'error' as const, issue: 'unavailable' as const } : {}) });
    this.#pending = null; this.#active = false; this.#lease = null; this.#revision = null; this.#state = hidden;
    pending?.controller.abort();
    if (this.#epoch === epoch) this.#notify();
  }
  #erase(phase: 'denied' | 'disposed'): void {
    const pending = this.#pending;
    this.#epoch++; this.#terminal = phase; this.#active = false; this.#revision = null; this.#lease = null;
    this.#pending = null; this.#recovery = null; this.#state = blank(phase);
    pending?.controller.abort(); this.#notify();
  }
  dispose(): void { if (this.#terminal === 'disposed') return; this.#erase('disposed'); this.#listeners.clear(); }
  #live(pending: Pending, lease: Lease | null): boolean { return this.#pending === pending && this.#allowed(lease); }
  openNew(lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'closed') return false;
    this.#publish({ ...blank('editing'), createInput: emptyCreateInput() });
    return this.#allowed(lease) && this.snapshot.phase === 'editing';
  }
  setCreateInput(input: unknown, lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing' || this.#state.base !== null || !this.#state.createInput) return false;
    const before = this.#state;
    let copy: StockRequestCreateInput;
    try { copy = copyCreateInput(input); } catch { return false; }
    // Caller accessors and subscribers may replace/suspend this owner synchronously.
    if (!this.#allowed(lease) || this.#state !== before) return false;
    this.#publish({ ...before, createInput: copy, draft: null, proposal: null, issue: null });
    return this.#allowed(lease) && this.#state.createInput === copy;
  }
  prepareCreate(lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing' || this.#state.base !== null || !this.#state.createInput) return false;
    let payload: Data;
    try { payload = createInputPayload(this.#state.createInput); }
    catch { this.#publish({ ...this.#state, issue: 'validation' }); return false; }
    return this.prepare('stock.request.create', payload, lease);
  }
  async open(id: string, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || this.#state.phase !== 'closed' || !uuid(id)) return;
    await this.#load(id, lease, '');
  }
  async openState(id: string, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || this.#state.phase !== 'closed' || !uuid(id)) return;
    await this.#load(id, lease, null, emptyStateInput());
  }
  async openProgress(id: string, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || this.#state.phase !== 'closed' || !uuid(id)) return;
    await this.#load(id, lease, null, null, 'awaiting_base');
  }
  async reload(lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || !this.#state.targetId ||
      !['error', 'not_found', 'applied', 'conflict', 'rejected'].includes(this.#state.phase)) return;
    // A confirmed comment must not become the next draft. Conflict/rejected/failed GET
    // retain the unsent raw text, but always discard the previous proposal/version.
    await this.#load(this.#state.targetId, lease,
      this.#state.phase === 'applied' && this.#state.commentInput !== null ? '' : this.#state.commentInput,
      this.#state.phase === 'applied' && this.#state.stateInput !== null ? emptyStateInput() : this.#state.stateInput,
      this.#state.phase === 'applied' && this.#state.progressInput !== null ? 'awaiting_base' : this.#state.progressInput);
  }
  setCommentInput(input: unknown, lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing' || !this.#state.base || this.#state.commentInput === null || typeof input !== 'string') return false;
    const before = this.#state;
    // Preserve unfinished/invalid text. The accepted command schema validates on prepare,
    // not while typing. Primitives cannot execute caller accessors or mutate a detached draft.
    const next = { ...before, commentInput: input, draft: null, proposal: null, issue: null };
    this.#publish(next);
    return this.#allowed(lease) && this.#state === next;
  }
  prepareComment(lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing' || !this.#state.base || this.#state.commentInput === null) return false;
    return this.prepare('stock.request.comment', { comment: this.#state.commentInput }, lease);
  }
  setStateInput(input: unknown, lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing' || !this.#state.base || !this.#state.stateInput ||
      ['closed', 'cancelled'].includes(this.#state.base.data.status)) return false;
    const before = this.#state;
    let copy: StockRequestStateInput;
    try { copy = copyStateInput(input); } catch { return false; }
    // A caller getter or synchronous listener may replace the state or verified scope.
    if (!this.#allowed(lease) || this.#state !== before) return false;
    const next = { ...before, stateInput: copy, draft: null, proposal: null, issue: null };
    this.#publish(next);
    return this.#allowed(lease) && this.#state === next;
  }
  prepareState(lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing' || !this.#state.base || !this.#state.stateInput) return false;
    return this.prepare('stock.request.state', this.#state.stateInput, lease);
  }
  setProgressInput(input: unknown, lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing' || !this.#state.base ||
      !this.#state.progressInput || this.#state.progressInput === 'awaiting_base' ||
      ['closed', 'cancelled'].includes(this.#state.base.data.status)) return false;
    const before = this.#state;
    let copy: StockRequestProgressInput;
    try { copy = copyProgressInput(input); } catch { return false; }
    if (!this.#allowed(lease) || this.#state !== before) return false;
    const next = { ...before, progressInput: copy, draft: null, proposal: null, issue: null };
    this.#publish(next);
    return this.#allowed(lease) && this.#state === next;
  }
  prepareProgress(lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing' || !this.#state.base ||
      !this.#state.progressInput || this.#state.progressInput === 'awaiting_base') return false;
    let payload: Data;
    try { payload = progressInputPayload(this.#state.progressInput); }
    catch { this.#publish({ ...this.#state, issue: 'validation' }); return false; }
    return this.prepare('stock.request.progress', payload, lease);
  }
  async #load(id: string, lease: Lease | null, commentInput: string | null, stateInput: StockRequestStateInput | null = null,
    progressInput: StockRequestCommandState['progressInput'] = null): Promise<void> {
    const previous = this.#pending;
    const pending: Pending = this.#pending = { controller: new AbortController(), previouslyUnknown: false, invoked: false };
    this.#epoch++;
    const draft = this.#state.draft;
    this.#state = Object.freeze({ ...blank('loading'), targetId: id, draft, commentInput, stateInput, progressInput });
    previous?.controller.abort(); if (!this.#live(pending, lease)) return;
    this.#notify(); if (!this.#live(pending, lease)) return;
    try {
      pending.invoked = true;
      const base = await this.#reads.get(id, pending.controller.signal);
      if (this.#live(pending, lease)) this.#publish({ ...this.#state, phase: 'editing', base, issue: null,
        progressInput: progressInput === 'awaiting_base' ? progressInputFor(base) : progressInput });
    } catch (error) {
      if (!this.#live(pending, lease)) return;
      const code = error instanceof StockRequestReadError ? error.code : 'unavailable';
      if (code === 'denied') { this.#erase('denied'); this.denied(); }
      else this.#publish({ ...this.#state, phase: code === 'not_found' ? 'not_found' : 'error', issue: 'unavailable' });
    } finally { if (this.#pending === pending) this.#pending = null; }
  }
  prepare(type: CommandType, payload: unknown, lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing') return false;
    const before = this.#state;
    let proposal: PreparedRequestCommand;
    try { proposal = prepareRequestCommand(this.#scope, type, payload, before.base); }
    catch { if (this.#allowed(lease) && this.#state === before) this.#publish({ ...before, issue: 'validation' }); return false; }
    // Caller accessors may revoke/suspend while structuredClone observes the proposed fields.
    if (!this.#allowed(lease) || this.#state !== before) return false;
    this.#publish({ ...this.#state, phase: 'confirming', draft: proposal.command.payload, proposal, issue: null });
    return this.#allowed(lease) && this.#state.proposal === proposal && this.snapshot.phase === 'confirming';
  }
  back(lease: Lease | null): void {
    if (this.#allowed(lease) && this.#state.phase === 'confirming')
      this.#publish({ ...this.#state, phase: 'editing', proposal: null, issue: null });
  }
  close(lease: Lease | null): boolean {
    if (!this.#allowed(lease) || !['closed', 'editing', 'confirming', 'applied', 'rejected', 'error', 'not_found'].includes(this.#state.phase)) return false;
    const pending = this.#pending; this.#pending = null; const epoch = ++this.#epoch;
    this.#state = blank('closed'); pending?.controller.abort();
    if (this.#epoch === epoch && this.#allowed(lease)) this.#notify();
    return this.#epoch === epoch && this.#allowed(lease) && this.#state.phase === 'closed';
  }
  async confirm(lease: Lease | null): Promise<void> {
    if (this.#allowed(lease) && this.#state.phase === 'confirming') await this.#send(lease);
  }
  async retry(lease: Lease | null): Promise<void> {
    if (this.#allowed(lease) && this.#state.phase === 'unknown') await this.#send(lease);
  }
  async #send(lease: Lease | null): Promise<void> {
    const proposal = this.#state.proposal; if (!proposal) return;
    const pending: Pending = this.#pending = { controller: new AbortController(), previouslyUnknown: this.#state.phase === 'unknown', invoked: false };
    this.#epoch++; this.#publish({ ...this.#state, phase: 'saving', issue: null });
    if (!this.#live(pending, lease)) return;
    try {
      pending.invoked = true;
      const result = await this.#commands.send(proposal, pending.controller.signal);
      if (!this.#live(pending, lease)) return;
      if (result.outcome === 'denied') { this.#erase('denied'); this.denied(); }
      else if (result.outcome === 'applied' || result.outcome === 'version_conflict')
        this.#publish({ ...this.#state, phase: result.outcome === 'applied' ? 'applied' : 'conflict',
          targetId: proposal.command.objectId, current: result.snapshot, issue: null });
      // A later rejection/pre-abort is about THIS attempt, not proof that the earlier unknown
      // POST never committed. Only a matching applied/conflict receipt resolves that uncertainty.
      else if (result.outcome === 'rejected') this.#publish({ ...this.#state,
        phase: pending.previouslyUnknown ? 'unknown' : 'rejected', issue: result.code });
      else {
        const unknown = result.outcome !== 'not_sent' || pending.previouslyUnknown;
        this.#publish({ ...this.#state, phase: unknown ? 'unknown' : 'confirming', issue: unknown ? 'unknown' : null });
      }
    } finally { if (this.#pending === pending) this.#pending = null; }
  }
}
