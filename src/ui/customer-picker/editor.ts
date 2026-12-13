import { exact, isUuid, normalizePhone, textField } from '../../customers/schema.js';
import type { Command } from '../../platform/commands.js';

export type CustomerProfile = Readonly<{ firstName: string; lastName: string; phones: readonly string[]; note: string }>;
export type CustomerProfileSnapshot = Readonly<{ id: string; version: number; profile: CustomerProfile }>;
export type CustomerProfileEditorState = Readonly<{
  phase: 'editing' | 'confirming' | 'saving' | 'unknown' | 'conflict' | 'saved' | 'rejected' | 'denied' | 'disposed' | 'suspended';
  base: CustomerProfileSnapshot | null; draft: CustomerProfile | null; current: CustomerProfileSnapshot | null;
  commandId: string | null; issue: 'validation' | 'unknown' | 'rejected' | null;
}>;
function frozen<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); }
  return value;
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const empty = (phase: CustomerProfileEditorState['phase']): CustomerProfileEditorState =>
  ({ phase, base: null, draft: null, current: null, commandId: null, issue: null });

// Same profile contract as the server, but TextEncoder keeps validation browser-safe (no Buffer).
export function validProfileInput(value: unknown): value is CustomerProfile {
  if (!exact(value, ['firstName', 'lastName', 'phones', 'note']) || !textField(value.firstName, 120) ||
      !textField(value.lastName, 120, true) || typeof value.note !== 'string' || value.note.length > 4000 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value.note) ||
      !Array.isArray(value.phones) || value.phones.length > 8 ||
      new TextEncoder().encode(JSON.stringify(value)).byteLength > 12 * 1024) return false;
  const phones = Array.from(value.phones, normalizePhone);
  return phones.every(phone => phone !== null) && new Set(phones).size === phones.length;
}
// A full fresh /customers/:id DTO is required, NOT the picker's deliberately note-free projection.
// Keep only editable fields; channel identities, timestamps and unknown fields never enter state.
export function readProfile(value: unknown): CustomerProfileSnapshot {
  if (!record(value) || !Number.isSafeInteger(value.version) || (value.version as number) < 1 ||
      !record(value.data) || !isUuid(value.data.id)) throw new Error('INVALID_CUSTOMER_PROFILE');
  const profile = { firstName: value.data.firstName, lastName: value.data.lastName, phones: value.data.phones, note: value.data.note };
  if (!validProfileInput(profile) || !profile.phones.every(phone => normalizePhone(phone) === phone))
    throw new Error('INVALID_CUSTOMER_PROFILE');
  return frozen({ id: value.data.id, version: value.version as number, profile: structuredClone(profile) });
}
function appliedProfileMatches(actual: CustomerProfile, draft: CustomerProfile): boolean {
  return actual.firstName === draft.firstName && actual.lastName === draft.lastName && actual.note === draft.note &&
    actual.phones.length === draft.phones.length && actual.phones.every((phone, i) => phone === normalizePhone(draft.phones[i]));
}

// Standalone command controller, not yet mounted in the product. One owner per verified complete
// account/point scope; no storage/autosave/automatic retry. That owner must dispose on scope change,
// and may resume only after a fresh verification of exactly the same scope. Terminal receipts can
// be historical: a fresh full GET and a new editor are required before another profile edit.
export class CustomerProfileEditor {
  #state: CustomerProfileEditorState;
  #listeners = new Set<() => void>();
  #active: boolean;
  #request: AbortController | null = null;
  #command: Command | null = null;
  #body: string | null = null;
  #recovery: CustomerProfileEditorState | null = null;
  constructor(permissions: readonly string[], base: unknown | null, private readonly denied: () => void,
    private readonly request: typeof fetch = (input, init) => globalThis.fetch(input, init),
    private readonly scopeAvailable: () => boolean = () => true) {
    this.#active = ['section.orders', 'orders.read', 'orders.write'].every(right => permissions.includes(right));
    this.#state = frozen(this.#active ? { ...empty('editing'), base: base === null ? null : readProfile(base) } : empty('denied'));
  }
  get snapshot(): CustomerProfileEditorState { return this.#state; }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #publish(state: CustomerProfileEditorState): void { this.#state = frozen(state); for (const listener of this.#listeners) listener(); }
  prepare(profile: unknown): boolean {
    if (!this.#active || this.#state.phase !== 'editing') return false;
    if (!validProfileInput(profile)) { this.#publish({ ...this.#state, issue: 'validation' }); return false; }
    this.#publish({ ...this.#state, phase: 'confirming', draft: structuredClone(profile), issue: null }); return true;
  }
  back(): void {
    if (this.#active && this.#state.phase === 'confirming') this.#publish({ ...this.#state, phase: 'editing' });
  }
  cancel(): void {
    if (this.#active && ['editing', 'confirming'].includes(this.#state.phase))
      this.#publish({ ...empty('editing'), base: this.#state.base });
  }
  // Resolution is another complete proposal and confirmation, not a hidden merge or write.
  resolveConflict(profile: unknown): boolean {
    if (!this.#active || this.#state.phase !== 'conflict' || !this.#state.current) return false;
    if (!validProfileInput(profile)) { this.#publish({ ...this.#state, issue: 'validation' }); return false; }
    this.#command = null; this.#body = null;
    this.#publish({ ...empty('editing'), base: this.#state.current }); return this.prepare(profile);
  }
  acceptCurrent(): void {
    if (this.#active && this.#state.phase === 'conflict') {
      this.#command = null; this.#body = null;
      this.#publish({ ...empty('editing'), base: this.#state.current });
    }
  }
  async confirm(): Promise<void> {
    if (!this.#active || this.#state.phase !== 'confirming' || !this.#state.draft) return;
    const base = this.#state.base, profile = this.#state.draft;
    this.#command = frozen({ schemaVersion: 1, commandId: crypto.randomUUID(), type: base ? 'customer.update' : 'customer.create',
      objectId: base?.id ?? crypto.randomUUID(), expectedVersion: base?.version ?? 0,
      payload: base ? { profile, confirmProfileChange: true } : { profile } });
    this.#body = JSON.stringify(this.#command); await this.#send();
  }
  async retry(): Promise<void> {
    if (this.#active && this.#state.phase === 'unknown') await this.#send();
  }
  #deny(): void {
    this.#active = false;
    const request = this.#request; this.#request = null; request?.abort();
    this.#command = null; this.#body = null; this.#recovery = null;
    this.#publish(empty('denied')); this.denied();
  }
  suspend(): void {
    if (['denied', 'disposed', 'suspended'].includes(this.#state.phase)) return;
    this.#active = false;
    const request = this.#request; this.#request = null; request?.abort();
    this.#recovery = this.#state.phase === 'saving' ? frozen({ ...this.#state, phase: 'unknown', issue: 'unknown' }) : this.#state;
    this.#publish(empty('suspended'));
  }
  resume(): void {
    if (this.#state.phase !== 'suspended' || !this.#recovery) return;
    const recovery = this.#recovery; this.#recovery = null; this.#active = true; this.#publish(recovery);
  }
  dispose(): void {
    this.#active = false;
    const request = this.#request; this.#request = null; request?.abort();
    this.#command = null; this.#body = null; this.#recovery = null;
    this.#publish(empty('disposed')); this.#listeners.clear();
  }
  async #send(): Promise<void> {
    const command = this.#command, body = this.#body, draft = this.#state.draft;
    if (!command || !body || !draft) return;
    const controller = this.#request = new AbortController();
    const live = () => this.#active && this.scopeAvailable() && this.#request === controller;
    this.#publish({ ...this.#state, phase: 'saving', commandId: command.commandId, issue: null });
    if (!live()) return; // A synchronous scope cleanup subscriber can run before fetch.
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
      const response = await this.request('/customers/commands', { method: 'POST', credentials: 'same-origin',
        cache: 'no-store', headers: { 'content-type': 'application/json' }, body, signal });
      if (!live()) return;
      // Unlike initial settings, a customer403 is never an initial-document collision.
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      const input: unknown = await response.json();
      if (!live()) return;
      if (!record(input)) throw new Error('INVALID_RESULT');
      if ((response.status === 400 && input.error === 'VALIDATION_ERROR') ||
          (response.status === 404 && input.error === 'NOT_FOUND')) {
        this.#publish({ ...this.#state, phase: 'rejected', issue: 'rejected' }); return;
      }
      const applied = response.status === 200 && input.outcome === 'applied';
      const conflict = response.status === 409 && input.outcome === 'version_conflict';
      if ((!applied && !conflict) || input.commandId !== command.commandId || input.objectId !== command.objectId)
        throw new Error('INVALID_RESULT');
      const current = readProfile({ version: input.version, data: input.data });
      if (current.id !== command.objectId || (applied ? current.version !== command.expectedVersion + 1 ||
          !appliedProfileMatches(current.profile, draft) : current.version <= command.expectedVersion)) throw new Error('INVALID_RESULT');
      this.#publish({ ...this.#state, phase: applied ? 'saved' : 'conflict', current });
    } catch {
      if (live()) this.#publish({ ...this.#state, phase: 'unknown', issue: 'unknown' });
    }
  }
}
