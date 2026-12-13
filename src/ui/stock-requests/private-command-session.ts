import type { ShellContext } from '../shell/workspace.js';
import { uuid } from '../../stock/requests/schema.js';
import { StockPrivateHoldReads } from './private-reader.js';
import type { PrivateHoldSnapshot } from './private-reader.js';
import { StockRequestReadError } from './reader.js';
import { preparePrivateHoldCommand, StockPrivateHoldCommands, StockPrivateHoldProposalError } from './private-commands.js';
import type { PreparedPrivateHoldCommand, PrivateHoldCommandOutcome } from './private-commands.js';
import { copyPrivateHoldInput, privateHoldInputFor, privateHoldInputPayload } from './private-command-input.js';
import type { StockPrivateHoldInput } from './private-command-input.js';

type Lease = Readonly<object>;
export type VerifiedPrivateHoldScope = Readonly<{ context: ShellContext; revision: number }>;
type Phase = 'inactive' | 'closed' | 'loading' | 'editing' | 'confirming' | 'saving' | 'unknown' |
  'applied' | 'conflict' | 'rejected' | 'error' | 'not_found' | 'denied' | 'disposed';
export type StockPrivateHoldCommandState = Readonly<{ phase: Phase; lotId: string | null;
  base: PrivateHoldSnapshot | null; input: StockPrivateHoldInput | null;
  proposal: PreparedPrivateHoldCommand | null; current: PrivateHoldSnapshot | null;
  issue: 'validation' | 'unavailable' | 'unknown' | 'VALIDATION_ERROR' | 'NOT_FOUND' | 'IDEMPOTENCY_MISMATCH' | null }>;
type Pending = { controller: AbortController; invoked: boolean; previouslyUnknown: boolean; turn: number };
const blank = (phase: Phase): StockPrivateHoldCommandState => Object.freeze({ phase, lotId: null, base: null, input: null, proposal: null, current: null, issue: null });
const hidden = blank('inactive');
const rights = ['section.stock', 'stock.read', 'stock.hidden.read', 'stock.hidden.manage'];
function scope(input: ShellContext) {
  const c = structuredClone(input), l = c?.location, a = c?.access;
  const text = (v: unknown, max = 256) => typeof v === 'string' && !!v.trim() && v.length <= max;
  if (!text(c?.tenantId) || !uuid(c?.actorId) || !l || !text(l.id, 128) || !['store', 'warehouse'].includes(l.kind) ||
      !a || !text(a.assignmentId) || !Number.isSafeInteger(a.version) || a.version < 1 || !Array.isArray(a.permissions) ||
      a.permissions.length > 128 || !a.permissions.every(v => text(v, 80))) throw new StockPrivateHoldProposalError();
  const permissions = [...new Set(a.permissions)].sort();
  return Object.freeze({ actorId: c.actorId, locationId: l.id,
    key: JSON.stringify([c.tenantId, c.actorId, l.id, l.kind, a.assignmentId, a.version, permissions]),
    canWrite: l.kind === 'warehouse' && rights.every(r => permissions.includes(r)) });
}

// Unmounted, memory-only owner. The callback must come from a verified lifecycle caller,
// not Page inputs. Shape/identity checks are not server authorization. No automatic GET/POST.
export class StockPrivateHoldCommandSession {
  readonly actions;
  #scope: ReturnType<typeof scope>;
  #reads: StockPrivateHoldReads;
  #commands: StockPrivateHoldCommands;
  #active = false;
  #revision: number | null = null;
  #lease: Lease | null = null;
  #terminal: 'denied' | 'disposed' | null = null;
  #state = hidden;
  #recovery: StockPrivateHoldCommandState | null = null;
  #pending: Pending | null = null;
  #turn = 0;
  #readingScope = false;
  #listeners = new Set<() => void>();
  constructor(context: ShellContext, private readonly denied: () => void,
    private readonly verified: () => VerifiedPrivateHoldScope | null,
    fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    this.#scope = scope(context);
    this.#reads = new StockPrivateHoldReads(this.#scope.locationId, fetcher);
    this.#commands = new StockPrivateHoldCommands(fetcher);
    const owner = this;
    this.actions = Object.freeze({ get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; },
      subscribe: this.subscribe, open: (lotId: string, lease: Lease | null) => this.open(lotId, lease),
      reload: (lease: Lease | null) => this.reload(lease), prepare: (payload: unknown, lease: Lease | null) => this.prepare(payload, lease),
      setInput: (input: unknown, lease: Lease | null) => this.setInput(input, lease),
      prepareInput: (lease: Lease | null) => this.prepareInput(lease),
      back: (lease: Lease | null) => this.back(lease), close: (lease: Lease | null) => this.close(lease),
      confirm: (lease: Lease | null) => this.confirm(lease), retry: (lease: Lease | null) => this.retry(lease) });
  }
  get canWrite(): boolean { return this.#scope.canWrite; }
  #sync(): Readonly<{ key: string; revision: number }> | null {
    if (this.#terminal || this.#readingScope) return null;
    const turn = this.#turn; let current: Readonly<{ key: string; revision: number }> | null = null;
    this.#readingScope = true;
    try {
      const value = this.verified();
      const revision = value?.revision;
      if (value && Number.isSafeInteger(revision) && revision !== undefined && revision >= 0)
        current = { key: scope(value.context).key, revision };
    } catch { /* Unverified/malformed context is fail-closed, never a grant. */ }
    finally { this.#readingScope = false; }
    if (this.#terminal || this.#turn !== turn) return null;
    if (current && current.key !== this.#scope.key) { this.dispose(); return null; }
    if (this.#active && (!current || this.#revision !== current.revision)) {
      this.suspend(); if (this.#turn !== turn + 1) return null;
    }
    return current;
  }
  #allowed(lease: Lease | null): boolean {
    return !!this.#sync() && !!lease && lease === this.#lease && this.#active && !this.#terminal && this.canWrite;
  }
  get lease(): Lease | null { return this.#sync() && this.#active ? this.#lease : null; }
  get snapshot(): StockPrivateHoldCommandState {
    if (this.#terminal) return this.#state;
    const current = this.#sync();
    return this.#terminal ? this.#state : current && this.#active ? this.#state : hidden;
  }
  subscribe = (listener: () => void) => {
    if (this.#terminal === 'disposed') return () => {};
    this.#listeners.add(listener); return () => { this.#listeners.delete(listener); };
  };
  #notify(turn: number): void { for (const listener of this.#listeners) { if (this.#turn !== turn) break; listener(); } }
  #publish(state: StockPrivateHoldCommandState): void { this.#state = Object.freeze(state); this.#notify(++this.#turn); }
  activate(): void {
    const current = this.#sync(); if (!current || this.#terminal || this.#active) return;
    const turn = this.#turn, again = this.#sync();
    if (!again || this.#turn !== turn || again.key !== current.key || again.revision !== current.revision) return;
    if (!this.canWrite) { this.#deny(); return; }
    const state = this.#recovery ?? blank('closed'); this.#recovery = null;
    this.#active = true; this.#revision = current.revision; this.#lease = Object.freeze({}); this.#publish(state);
  }
  suspend(): void {
    if (!this.#active || this.#terminal) return;
    const pending = this.#pending, turn = ++this.#turn;
    const uncertain = pending?.invoked || pending?.previouslyUnknown;
    this.#recovery = Object.freeze({ ...this.#state,
      ...(this.#state.phase === 'saving' ? { phase: uncertain ? 'unknown' as const : 'confirming' as const,
        issue: uncertain ? 'unknown' as const : null } :
        this.#state.phase === 'loading' ? { phase: 'error' as const, issue: 'unavailable' as const } : {}) });
    // Hidden state, invalid lease and recovery precede synchronous abort/listener callbacks.
    this.#active = false; this.#revision = null; this.#lease = null; this.#pending = null; this.#state = hidden;
    pending?.controller.abort(); if (this.#turn === turn) this.#notify(turn);
  }
  #erase(phase: 'denied' | 'disposed'): void {
    const pending = this.#pending, turn = ++this.#turn;
    this.#terminal = phase; this.#active = false; this.#revision = null; this.#lease = null;
    this.#pending = null; this.#recovery = null; this.#state = blank(phase);
    pending?.controller.abort(); if (this.#turn === turn) this.#notify(turn);
  }
  dispose(): void { if (this.#terminal === 'disposed') return; try { this.#erase('disposed'); } finally { this.#listeners.clear(); } }
  #deny(): void { if (this.#terminal) return; try { this.#erase('denied'); } finally { this.denied(); } }
  #live(pending: Pending, lease: Lease | null): boolean {
    return this.#pending === pending && this.#allowed(lease) && this.#pending === pending && this.#turn === pending.turn;
  }
  #begin(state: StockPrivateHoldCommandState, lease: Lease | null): Pending | null {
    const before = this.#state;
    const pending: Pending = { controller: new AbortController(), invoked: false, previouslyUnknown: before.phase === 'unknown', turn: ++this.#turn };
    this.#pending = pending; this.#state = Object.freeze(state);
    try { this.#notify(pending.turn); }
    catch (error) {
      if (this.#live(pending, lease)) { this.#pending = null; this.#state = before; this.#turn++; pending.controller.abort(); }
      throw error; // Observer exceptions are not HTTP failures; nothing was invoked.
    }
    return this.#live(pending, lease) ? pending : null;
  }
  async open(lotId: string, lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || this.#state.phase !== 'closed' || !uuid(lotId)) return;
    await this.#load(lotId, lease);
  }
  async reload(lease: Lease | null): Promise<void> {
    if (!this.#allowed(lease) || !this.#state.lotId || !['applied', 'conflict', 'rejected', 'error', 'not_found'].includes(this.#state.phase)) return;
    // Retain unconfirmed text across a conflict/rejected/failed GET. A confirmed
    // write is historical: seed the next edit only from the new full GET.
    await this.#load(this.#state.lotId, lease, this.#state.phase === 'applied' ? null : this.#state.input);
  }
  async #load(lotId: string, lease: Lease | null, input: StockPrivateHoldInput | null = null): Promise<void> {
    const pending = this.#begin({ ...blank('loading'), lotId, input }, lease); if (!pending) return;
    let next: StockPrivateHoldCommandState;
    try { pending.invoked = true; const base = await this.#reads.get(lotId, pending.controller.signal);
      next = { ...blank('editing'), lotId, base, input: input ?? privateHoldInputFor(base) }; }
    catch (error) {
      if (!this.#live(pending, lease)) return;
      if (error instanceof StockRequestReadError && error.code === 'denied') { this.#deny(); return; }
      next = { ...blank(error instanceof StockRequestReadError && error.code === 'not_found' ? 'not_found' : 'error'), lotId, input, issue: 'unavailable' };
    }
    if (!this.#live(pending, lease)) return;
    this.#pending = null; this.#publish(next);
  }
  setInput(input: unknown, lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing' || !this.#state.base || !this.#state.input) return false;
    const before = this.#state; let copy: StockPrivateHoldInput;
    try { copy = copyPrivateHoldInput(input); } catch { return false; }
    // Clone accessors and synchronous subscribers may invalidate scope/lease or
    // replace this edit. Never overwrite their publication with the captured input.
    if (!this.#allowed(lease) || this.#state !== before) return false;
    const next = { ...before, input: copy, proposal: null, issue: null };
    this.#publish(next); return this.#allowed(lease) && this.#state === next;
  }
  prepareInput(lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing' || !this.#state.base || !this.#state.input) return false;
    const before = this.#state; let payload: ReturnType<typeof privateHoldInputPayload>;
    try { payload = privateHoldInputPayload(before.input); }
    catch { if (this.#allowed(lease) && this.#state === before) this.#publish({ ...before, issue: 'validation' }); return false; }
    if (!this.#allowed(lease) || this.#state !== before) return false;
    return this.prepare(payload, lease);
  }
  prepare(payload: unknown, lease: Lease | null): boolean {
    if (!this.#allowed(lease) || this.#state.phase !== 'editing' || !this.#state.base) return false;
    const before = this.#state; let proposal: PreparedPrivateHoldCommand;
    try { proposal = preparePrivateHoldCommand({ actorId: this.#scope.actorId, locationId: this.#scope.locationId }, payload, before.base); }
    catch { if (this.#allowed(lease) && this.#state === before) this.#publish({ ...before, issue: 'validation' }); return false; }
    if (!this.#allowed(lease) || this.#state !== before) return false;
    const confirming: StockPrivateHoldCommandState = { ...before, phase: 'confirming', proposal, issue: null };
    this.#publish(confirming);
    return this.#allowed(lease) && this.#state === confirming;
  }
  back(lease: Lease | null): void {
    if (this.#allowed(lease) && this.#state.phase === 'confirming') this.#publish({ ...this.#state, phase: 'editing', proposal: null, issue: null });
  }
  close(lease: Lease | null): boolean {
    if (!this.#allowed(lease) || !['closed', 'editing', 'confirming', 'applied', 'conflict', 'rejected', 'error', 'not_found'].includes(this.#state.phase)) return false;
    this.#publish(blank('closed')); return this.#allowed(lease) && this.#state.phase === 'closed';
  }
  async confirm(lease: Lease | null): Promise<void> { if (this.#allowed(lease) && this.#state.phase === 'confirming') await this.#send(lease); }
  async retry(lease: Lease | null): Promise<void> { if (this.#allowed(lease) && this.#state.phase === 'unknown') await this.#send(lease); }
  async #send(lease: Lease | null): Promise<void> {
    const proposal = this.#state.proposal; if (!proposal) return;
    const pending = this.#begin({ ...this.#state, phase: 'saving', issue: null }, lease); if (!pending) return;
    let result: PrivateHoldCommandOutcome;
    try { pending.invoked = true; result = await this.#commands.send(proposal, pending.controller.signal); }
    catch { result = { outcome: 'unknown' }; }
    if (!this.#live(pending, lease)) return;
    if (result.outcome === 'denied') { this.#deny(); return; }
    let next: StockPrivateHoldCommandState;
    if (result.outcome === 'applied' || result.outcome === 'version_conflict') next = { ...this.#state,
      phase: result.outcome === 'applied' ? 'applied' : 'conflict', current: result.snapshot, issue: null };
    else if (result.outcome === 'rejected') next = { ...this.#state,
      phase: pending.previouslyUnknown ? 'unknown' : 'rejected', issue: result.code };
    else { const unknown = result.outcome !== 'not_sent' || pending.previouslyUnknown;
      next = { ...this.#state, phase: unknown ? 'unknown' : 'confirming', issue: unknown ? 'unknown' : null }; }
    this.#pending = null; this.#publish(next);
  }
}
