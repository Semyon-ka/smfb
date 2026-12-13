import type { Command } from '../../platform/commands.js';
import { readSelected, readTelegramCandidates } from './reader.js';
import type { SelectedCustomer, TelegramCandidate } from './reader.js';

type Phase = 'editing' | 'confirming' | 'saving' | 'unknown' | 'conflict' | 'applied' | 'rejected' | 'denied' | 'suspended' | 'disposed';
type Proposal = Readonly<{ kind: 'link' | 'unlink'; dialog: TelegramCandidate }>;
export type CustomerTelegramEditorState = Readonly<{
  phase: Phase; base: SelectedCustomer | null; proposal: Proposal | null; current: SelectedCustomer | null;
  commandId: string | null; appliedVersion: number | null; issue: 'validation' | 'unknown' | 'rejected' | null;
}>;
const record = (input: unknown): input is Record<string, unknown> => !!input && typeof input === 'object' && !Array.isArray(input);
function freeze<T>(input: T): T {
  if (input && typeof input === 'object') { for (const value of Object.values(input)) freeze(value); Object.freeze(input); }
  return input;
}
const empty = (phase: Phase): CustomerTelegramEditorState => freeze({ phase, base: null, proposal: null, current: null,
  commandId: null, appliedVersion: null, issue: null });
const hidden = empty('suspended');

// Unmounted command controller. A verified Workspace owner must provide a fresh full GET,
// the selected catalog response, scope revocation and same-scope suspend/resume. No lookup,
// automatic identity/link, creation, order, persistence or message is performed here.
export class CustomerTelegramEditor {
  #state: CustomerTelegramEditorState;
  #active: boolean;
  #listeners = new Set<() => void>();
  #command: Command | null = null;
  #body: string | null = null;
  #request: AbortController | null = null;
  #recovery: CustomerTelegramEditorState | null = null;
  constructor(permissions: readonly string[], base: unknown, private readonly denied: () => void,
    private readonly request: typeof fetch = (input, init) => globalThis.fetch(input, init),
    private readonly scopeAvailable: () => boolean = () => true) {
    this.#active = ['section.orders', 'orders.read', 'orders.write', 'section.chat', 'chat.read'].every(right => permissions.includes(right));
    if (!this.#active) { this.#state = empty('denied'); return; }
    if (!record(base) || !record(base.data) || typeof base.data.id !== 'string') throw new Error('INVALID_CUSTOMER_RESPONSE');
    this.#state = freeze({ ...empty('editing'), base: readSelected(base, base.data.id, true) });
  }
  #usable(): boolean { return this.#active && this.scopeAvailable(); }
  get snapshot(): CustomerTelegramEditorState { return this.#active && !this.scopeAvailable() ? hidden : this.#state; }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #publish(state: CustomerTelegramEditorState): void { this.#state = freeze(state); for (const listener of this.#listeners) listener(); }
  #invalid(): false { this.#publish({ ...this.#state, issue: 'validation' }); return false; }
  prepareLink(catalog: unknown, dialogId: string): boolean {
    if (!this.#usable() || this.#state.phase !== 'editing' || !this.#state.base) return false;
    const base = this.#state.base;
    let dialogs: readonly TelegramCandidate[];
    try { dialogs = readTelegramCandidates(catalog).dialogs; } catch { return this.#invalid(); }
    const dialog = dialogs.find(item => item.dialogId === dialogId);
    if (!dialog || dialog.linkedCustomerId !== null && dialog.linkedCustomerId !== base.id ||
        base.telegram.length >= 32 || base.telegram.some(item => item.dialogId === dialogId)) return this.#invalid();
    this.#publish({ ...this.#state, phase: 'confirming', proposal: { kind: 'link', dialog }, issue: null }); return true;
  }
  prepareUnlink(dialogId: string): boolean {
    if (!this.#usable() || this.#state.phase !== 'editing' || !this.#state.base) return false;
    const dialog = this.#state.base.telegram.find(item => item.dialogId === dialogId);
    if (!dialog) return this.#invalid();
    this.#publish({ ...this.#state, phase: 'confirming', proposal: { kind: 'unlink', dialog: { ...dialog, linkedCustomerId: this.#state.base.id } }, issue: null }); return true;
  }
  back(): void {
    if (this.#usable() && this.#state.phase === 'confirming') this.#publish({ ...this.#state, phase: 'editing' });
  }
  cancel(): void {
    if (this.#usable() && ['editing', 'confirming'].includes(this.#state.phase)) this.#publish({ ...empty('editing'), base: this.#state.base });
  }
  // No automatic rebase/resubmission: inspect current, then select and confirm a new action.
  acceptCurrent(): void {
    if (!this.#usable() || this.#state.phase !== 'conflict' || !this.#state.current) return;
    this.#command = null; this.#body = null;
    this.#publish({ ...empty('editing'), base: this.#state.current });
  }
  async confirm(): Promise<void> {
    if (!this.#usable() || this.#state.phase !== 'confirming' || !this.#state.proposal || !this.#state.base) return;
    const { kind, dialog } = this.#state.proposal;
    this.#command = freeze({ schemaVersion: 1, commandId: crypto.randomUUID(), type: `customer.telegram.${kind}`,
      objectId: this.#state.base.id, expectedVersion: this.#state.base.version,
      payload: kind === 'link' ? { dialogId: dialog.dialogId, confirmLink: true } : { dialogId: dialog.dialogId, confirmUnlink: true } });
    this.#body = JSON.stringify(this.#command); await this.#send();
  }
  async retry(): Promise<void> { if (this.#usable() && this.#state.phase === 'unknown') await this.#send(); }
  #clear(): void {
    this.#active = false; const request = this.#request; this.#request = null; request?.abort();
    this.#command = null; this.#body = null; this.#recovery = null;
  }
  #deny(): void { this.#clear(); this.#publish(empty('denied')); this.denied(); }
  suspend(): void {
    if (['denied', 'disposed', 'suspended'].includes(this.#state.phase)) return;
    this.#active = false; const request = this.#request; this.#request = null; request?.abort();
    this.#recovery = this.#state.phase === 'saving' ? freeze({ ...this.#state, phase: 'unknown', issue: 'unknown' }) : this.#state;
    this.#publish(empty('suspended'));
  }
  resume(): void {
    if (this.#state.phase !== 'suspended' || !this.#recovery || !this.scopeAvailable()) return;
    const recovery = this.#recovery; this.#recovery = null; this.#active = true; this.#publish(recovery);
  }
  dispose(): void { this.#clear(); this.#publish(empty('disposed')); this.#listeners.clear(); }
  async #send(): Promise<void> {
    const command = this.#command, body = this.#body;
    if (!command || !body) return;
    const controller = this.#request = new AbortController();
    const live = () => this.#usable() && this.#request === controller;
    this.#publish({ ...this.#state, phase: 'saving', commandId: command.commandId, issue: null });
    if (!live()) return; // Reentrant scope cleanup can run before transport starts.
    try {
      const response = await this.request('/customers/commands', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
      if (!live()) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      const input: unknown = await response.json(); if (!live()) return;
      if (!record(input)) throw new Error('INVALID_RESULT');
      if (response.status === 400 && input.error === 'VALIDATION_ERROR' || response.status === 404 && input.error === 'NOT_FOUND') {
        this.#publish({ ...this.#state, phase: 'rejected', issue: 'rejected' }); return;
      }
      const applied = response.status === 200 && input.outcome === 'applied';
      const conflict = response.status === 409 && input.outcome === 'version_conflict';
      if ((!applied && !conflict) || input.commandId !== command.commandId || input.objectId !== command.objectId) throw new Error('INVALID_RESULT');
      const current = readSelected({ version: input.version, data: input.data }, command.objectId, true);
      if (applied ? current.version !== command.expectedVersion + 1 : current.version <= command.expectedVersion) throw new Error('INVALID_RESULT');
      // The server enriches a historical receipt with current visible links. A replay after a
      // concurrent unlink still proves this command applied, not that its link exists now.
      // Terminal applied requires a fresh GET before another operation; never promote receipt
      // data into a live base or automatically repeat/reverse the business operation.
      this.#publish({ ...this.#state, phase: applied ? 'applied' : 'conflict', current: conflict ? current : null,
        appliedVersion: applied ? current.version : null });
    } catch {
      if (live()) this.#publish({ ...this.#state, phase: 'unknown', issue: 'unknown' });
    } finally { if (this.#request === controller) this.#request = null; }
  }
}
