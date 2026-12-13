import { exact, isUuid, normalizePhone, textField } from '../../customers/schema.js';
import { CustomerProfileEditor, readProfile, validProfileInput } from './editor.js';
import type { CustomerProfile, CustomerProfileEditorState } from './editor.js';

type Lease = Readonly<object>;
type Errors = Readonly<Record<string, string>>;
type Phase = 'inactive' | 'closed' | 'loading' | 'ready' | 'error' | 'not_found' | 'denied' | 'disposed';
type Snapshot = Readonly<{ phase: Phase; targetId: string | null; fields: CustomerProfile | null;
  editor: CustomerProfileEditorState | null; errors: Errors }>;
const noErrors: Errors = Object.freeze({});
const hidden: Snapshot = Object.freeze({ phase: 'inactive', targetId: null, fields: null, editor: null, errors: noErrors });
const blank = (): CustomerProfile => ({ firstName: '', lastName: '', phones: [], note: '' });
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

// Raw inputs are not a valid profile yet. Keep blanks/spacing/partial phones until an explicit
// preparation. Do not discard an empty added phone row, guess a country code, or trim a note.
export function validateCustomerFields(fields: CustomerProfile): Readonly<{ profile: CustomerProfile | null; errors: Errors }> {
  const errors: Record<string, string> = {};
  const profile = { ...fields, firstName: fields.firstName.trim(), lastName: fields.lastName.trim() };
  if (!textField(profile.firstName, 120)) errors.firstName = 'Введите имя: от 1 до 120 символов, без переносов строк.';
  if (!textField(profile.lastName, 120, true)) errors.lastName = 'Фамилия: не более 120 символов, без переносов строк.';
  if (fields.phones.length > 8) errors.phones = 'Можно указать не более восьми телефонов.';
  const seen = new Set<string>();
  fields.phones.forEach((phone, i) => {
    const normalized = normalizePhone(phone);
    if (!normalized) errors[`phones.${i}`] = 'Введите полный номер с кодом страны, начиная с +, или удалите строку.';
    else if (seen.has(normalized)) errors[`phones.${i}`] = 'Этот номер уже указан в карточке.';
    else seen.add(normalized);
  });
  if (fields.note.length > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(fields.note))
    errors.note = 'Заметка: не более 4000 символов, без служебных знаков.';
  if (!Object.keys(errors).length && !validProfileInput(profile)) errors.profile = 'Карточка превышает допустимый размер. Сократите текст.';
  return freeze({ profile: Object.keys(errors).length ? null : structuredClone(profile), errors });
}

// Workspace owns one instance per complete verified scope: suspend BEFORE hiding the shell,
// activate only after same-scope verification, and dispose/replace on any scope mismatch.
// The page is not mounted yet. No route owns lifecycle; no storage or automatic GET.
// The page gets only actions, not activation/disposal or a mutable editor reference.
export class CustomerProfileSession {
  readonly actions;
  #available = false;
  #revision: number | null = null;
  #terminal: 'denied' | 'disposed' | null = null;
  #permissions: readonly string[] = [];
  #lease: Lease | null = null;
  #phase: Phase = 'closed';
  #targetId: string | null = null;
  #editor: CustomerProfileEditor | null = null;
  #unsubscribe: (() => void) | null = null;
  #fields: CustomerProfile | null = null;
  #errors: Errors = noErrors;
  #request: AbortController | null = null;
  #epoch = 0;
  #listeners = new Set<() => void>();
  #snapshot: Snapshot = freeze({ phase: 'inactive', targetId: null, fields: null, editor: null, errors: noErrors });
  constructor(private readonly denied: () => void,
    private readonly request: typeof fetch = (input, init) => globalThis.fetch(input, init),
    private readonly scopeRevision: () => number | null = () => 0) {
    const owner = this;
    this.actions = Object.freeze({
      get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; }, subscribe: this.subscribe,
      openNew: (lease: Lease | null) => this.openNew(lease),
      openCustomer: (id: string, lease: Lease | null) => this.openCustomer(id, lease),
      reload: (lease: Lease | null) => this.reload(lease), close: () => this.close(),
      change: (fields: CustomerProfile) => this.change(fields), prepare: () => this.prepare(),
      resolveConflict: () => this.resolveConflict(), acceptCurrent: () => this.acceptCurrent(),
      back: () => { if (this.#liveScope()) this.#editor?.back(); }, cancel: () => this.cancel(),
      confirm: async () => { if (this.#liveScope()) await this.#editor?.confirm(); },
      retry: async () => { if (this.#liveScope()) await this.#editor?.retry(); },
    });
  }
  #liveScope(): boolean { return this.#available && this.#revision !== null && this.#revision === this.scopeRevision(); }
  get snapshot(): Snapshot { return this.#available && !this.#liveScope() ? hidden : this.#snapshot; }
  get lease(): Lease | null { return this.#liveScope() ? this.#lease : null; }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #publish(): void {
    this.#snapshot = this.#liveScope() ? freeze({ phase: this.#phase, targetId: this.#targetId,
      fields: this.#fields, editor: this.#editor?.snapshot ?? null, errors: this.#errors }) :
      freeze({ phase: this.#terminal ?? 'inactive', targetId: null, fields: null, editor: null, errors: noErrors });
    for (const listener of this.#listeners) listener();
  }
  activate(permissions: readonly string[]): void {
    if (this.#terminal) return;
    if (!['section.orders', 'orders.read', 'orders.write'].every(right => permissions.includes(right))) {
      this.dispose(); return;
    }
    const revision = this.scopeRevision(); if (revision === null) return;
    if (this.#available && this.#revision === revision) return;
    // A nested accept can resume before the outer publisher reaches this owner. Rotate its
    // lease/epoch even then; a dynamic availability flag alone would revive old requests.
    if (this.#available) this.suspend();
    if (this.scopeRevision() !== revision || this.#terminal) return;
    this.#revision = revision;
    this.#permissions = Object.freeze([...permissions]); this.#available = true; this.#lease = Object.freeze({});
    this.#editor?.resume(); this.#publish();
  }
  #cancelRead(): void { this.#epoch++; this.#request?.abort(); this.#request = null; }
  suspend(): void {
    if (this.#terminal) return;
    this.#available = false; this.#lease = null; this.#cancelRead();
    if (this.#phase === 'loading') this.#phase = 'error';
    this.#editor?.suspend(); this.#publish();
  }
  #dropEditor(): void {
    this.#unsubscribe?.(); this.#unsubscribe = null;
    const editor = this.#editor; this.#editor = null; editor?.dispose();
    this.#fields = null; this.#errors = noErrors;
  }
  #erase(phase: 'denied' | 'disposed'): void {
    this.#available = false; this.#terminal = phase; this.#lease = null; this.#permissions = [];
    this.#cancelRead(); this.#dropEditor(); this.#targetId = null; this.#publish();
  }
  dispose(): void { this.#erase('disposed'); this.#listeners.clear(); }
  #deny(): void {
    if (this.#terminal) return;
    this.#erase('denied'); this.denied();
  }
  #validLease(lease: Lease | null): boolean { return this.#liveScope() && !!lease && lease === this.#lease; }
  #install(base: unknown | null): void {
    this.#dropEditor();
    const editor: CustomerProfileEditor = this.#editor = new CustomerProfileEditor(this.#permissions, base, () => this.#deny(), this.request,
      () => this.#editor === editor && this.#liveScope());
    this.#fields = freeze(structuredClone(editor.snapshot.base?.profile ?? blank())); this.#phase = 'ready';
    this.#unsubscribe = editor.subscribe(() => {
      if (editor.snapshot.phase === 'denied') this.#deny(); else this.#publish();
    });
    this.#publish();
  }
  openNew(lease: Lease | null): boolean {
    if (!this.#validLease(lease) || this.#phase !== 'closed') return false;
    this.#targetId = null; this.#install(null); return true;
  }
  async openCustomer(id: string, lease: Lease | null): Promise<void> {
    if (!this.#validLease(lease) || this.#phase !== 'closed' || !isUuid(id)) return;
    await this.#load(id, lease!);
  }
  async reload(lease: Lease | null): Promise<void> {
    if (!this.#validLease(lease)) return;
    const phase = this.#editor?.snapshot.phase;
    if (!['error', 'not_found'].includes(this.#phase) && phase !== 'saved' && phase !== 'rejected') return;
    const id = this.#editor?.snapshot.current?.id ?? this.#targetId;
    if (id) await this.#load(id, lease!);
  }
  async #load(id: string, lease: Lease): Promise<void> {
    this.#cancelRead(); this.#dropEditor(); this.#targetId = id; this.#phase = 'loading';
    const epoch = this.#epoch, controller = this.#request = new AbortController();
    const live = () => this.#validLease(lease) && this.#epoch === epoch && this.#request === controller;
    this.#publish(); if (!live()) return;
    try {
      const response = await this.request(`/customers/${encodeURIComponent(id)}`, { method: 'GET', credentials: 'same-origin',
        cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
      if (!live()) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      if (response.status === 404) { this.#phase = 'not_found'; this.#publish(); return; }
      if (response.status !== 200) throw new Error('CUSTOMER_UNAVAILABLE');
      const input: unknown = await response.json(); if (!live()) return;
      const base = readProfile(input); if (base.id !== id) throw new Error('INVALID_CUSTOMER_PROFILE');
      this.#install({ version: base.version, data: { id: base.id, ...base.profile } });
    } catch {
      if (live()) { this.#phase = 'error'; this.#publish(); }
    } finally { if (this.#request === controller) this.#request = null; }
  }
  close(): boolean {
    if (!this.#liveScope() || this.#editor && !['editing', 'confirming', 'saved', 'rejected'].includes(this.#editor.snapshot.phase)) return false;
    this.#cancelRead(); this.#dropEditor(); this.#targetId = null; this.#phase = 'closed'; this.#publish(); return true;
  }
  #editable(): boolean { return this.#liveScope() && !!this.#editor && ['editing', 'conflict'].includes(this.#editor.snapshot.phase); }
  change(fields: CustomerProfile): void {
    if (!this.#editable()) return;
    if (!exact(fields, ['firstName', 'lastName', 'phones', 'note']) ||
      ![fields.firstName, fields.lastName, fields.note].every(value => typeof value === 'string' && value.length <= 10000) ||
      !Array.isArray(fields.phones) || fields.phones.length > 8 || !fields.phones.every(value => typeof value === 'string' && value.length <= 200))
      throw new Error('INVALID_CUSTOMER_FIELDS');
    this.#fields = freeze(structuredClone(fields)); this.#errors = noErrors; this.#publish();
  }
  #proposal(): CustomerProfile | null {
    if (!this.#editable() || !this.#fields) return null;
    const result = validateCustomerFields(this.#fields); this.#errors = result.errors; this.#publish(); return result.profile;
  }
  prepare(): boolean {
    if (this.#editor?.snapshot.phase !== 'editing') return false;
    const profile = this.#proposal(); return !!profile && this.#liveScope() && !!this.#editor?.prepare(profile);
  }
  resolveConflict(): boolean {
    if (this.#editor?.snapshot.phase !== 'conflict') return false;
    const profile = this.#proposal(); return !!profile && this.#liveScope() && !!this.#editor?.resolveConflict(profile);
  }
  cancel(): void {
    if (!this.#liveScope() || !this.#editor || !['editing', 'confirming'].includes(this.#editor.snapshot.phase)) return;
    this.#fields = freeze(structuredClone(this.#editor.snapshot.base?.profile ?? blank())); this.#errors = noErrors; this.#editor.cancel();
  }
  acceptCurrent(): void {
    if (!this.#liveScope() || this.#editor?.snapshot.phase !== 'conflict') return;
    this.#fields = freeze(structuredClone(this.#editor.snapshot.current!.profile)); this.#errors = noErrors; this.#editor.acceptCurrent();
  }
}
