import { SettingsEditor } from './editor.js';
import type { EditorState } from './editor.js';
import { createSettingsFields, validateSettingsFields } from './fields.js';
import type { SettingsFields } from './fields.js';
import type { Settings } from './reader.js';

type Lease = Readonly<object>;
type TelegramSave = Readonly<{ id: string; version: number; body: string; commandId: string }>;
export type TelegramPairingDraft = Readonly<{
  id: string; proof: string; credentialVersion: number; pending: (TelegramSave & { type: 'open' | 'confirm' }) | null;
}>;
type Snapshot = Readonly<{ fields: SettingsFields | null; editor: EditorState | null;
  errors: Readonly<Record<string, string>> }>;
const hidden: Snapshot = Object.freeze({ fields: null, editor: null, errors: Object.freeze({}) });
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

// Memory-only owner, one per Workspace, never per route or module. Workspace alone supplies the
// lifecycle: erase on any complete scope mismatch, suspend during checks, activate only verified
// workspace permissions. No editor reference escapes; all page actions pass the availability gate.
export class SettingsSession {
  readonly actions;
  #available = false;
  #revision: number | null = null;
  #lease: Lease | null = null;
  #permissions: readonly string[] = [];
  #editor: SettingsEditor | null = null;
  #unsubscribe: (() => void) | null = null;
  #fields: SettingsFields | null = null;
  #errors: Readonly<Record<string, string>> = hidden.errors;
  #snapshot: Snapshot = hidden;
  #telegramSave: TelegramSave | null = null;
  #telegramPairing: TelegramPairingDraft | null = null;
  #listeners = new Set<() => void>();
  constructor(private readonly denied: () => void, private readonly request?: typeof fetch,
    private readonly scopeRevision: () => number | null = () => 0) {
    const owner = this;
    this.actions = Object.freeze({
      get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; },
      subscribe: this.subscribe, open: (base: Settings | null, lease: Lease | null) => this.open(base, lease),
      restart: (base: Settings | null, lease: Lease | null) => this.restart(base, lease),
      close: () => this.close(),
      accessLost: () => { if (this.#liveScope()) { this.clear(); this.denied(); } },
      pendingTelegram: (lease: Lease) => this.lease === lease ? this.#telegramSave : null,
      prepareTelegram: (lease: Lease, request: TelegramSave): boolean => {
        if (this.lease !== lease || this.#telegramSave) return false;
        this.#telegramSave = Object.freeze(request);
        return true;
      },
      finishTelegram: (lease: Lease, request: TelegramSave) => {
        if (this.lease === lease && this.#telegramSave === request) this.#telegramSave = null;
      },
      telegramPairing: (lease: Lease, credentialVersion: number) =>
        this.lease === lease && this.#telegramPairing?.credentialVersion === credentialVersion ? this.#telegramPairing : null,
      setTelegramPairing: (lease: Lease, draft: TelegramPairingDraft | null): boolean => {
        if (this.lease !== lease) return false;
        this.#telegramPairing = draft && Object.freeze(draft);
        return true;
      },
      change: (fields: SettingsFields) => this.change(fields), prepare: () => this.prepare(),
      resolveConflict: () => this.resolveConflict(), back: () => this.back(), cancel: () => this.cancel(),
      acceptCurrent: () => this.acceptCurrent(), confirm: () => this.confirm(), retry: () => this.retry(),
    });
  }
  #liveScope(): boolean { return this.#available && this.#revision !== null && this.#revision === this.scopeRevision(); }
  get snapshot(): Snapshot { return this.#liveScope() ? this.#snapshot : hidden; }
  // Capture before a page's GET; a check/erase invalidates late initialization even in the same scope.
  get lease(): Lease | null { return this.#liveScope() ? this.#lease : null; }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #publish(): void {
    this.#snapshot = this.#liveScope() ? Object.freeze({ fields: this.#fields, editor: this.#editor?.snapshot ?? null,
      errors: this.#errors }) : hidden;
    for (const listener of this.#listeners) listener();
  }
  activate(permissions: readonly string[]): void {
    if (!['section.access', 'access.manage'].every(right => permissions.includes(right))) { this.clear(); return; }
    const revision = this.scopeRevision(); if (revision === null) return;
    if (this.#available && this.#revision === revision) return;
    if (this.#available) this.suspend();
    if (this.scopeRevision() !== revision) return;
    this.#revision = revision;
    this.#permissions = permissions; this.#available = true; this.#lease = Object.freeze({});
    this.#editor?.resume(); this.#publish();
  }
  suspend(): void {
    this.#available = false; this.#lease = null;
    this.#editor?.suspend(); this.#publish();
  }
  clear(): void {
    this.#available = false; this.#lease = null; this.#permissions = [];
    this.#telegramSave = null;
    this.#telegramPairing = null;
    this.#unsubscribe?.(); this.#unsubscribe = null;
    const editor = this.#editor; this.#editor = null; this.#fields = null; this.#errors = hidden.errors;
    editor?.dispose(); this.#publish();
  }
  open(base: Settings | null, lease: Lease | null): boolean {
    if (!this.#liveScope() || !lease || lease !== this.#lease || this.#editor) return false;
    const editor: SettingsEditor = this.#editor = new SettingsEditor(this.#permissions, base, () => { this.clear(); this.denied(); }, this.request,
      () => this.#editor === editor && this.#liveScope());
    this.#fields = freeze(createSettingsFields(this.#editor.snapshot.base?.data.configuration ?? null));
    this.#unsubscribe = this.#editor.subscribe(() => {
      if (this.#editor?.snapshot.phase === 'denied') this.clear();
      else this.#publish();
    });
    this.#publish(); return true;
  }
  // Only a fresh authorized GET followed by an explicit new edit may replace a terminal result.
  restart(base: Settings | null, lease: Lease | null): boolean {
    if (!this.#liveScope() || !lease || lease !== this.#lease || !this.#editor ||
        !['saved', 'rejected'].includes(this.#editor.snapshot.phase)) return false;
    const next = new SettingsEditor(this.#permissions, base, () => { this.clear(); this.denied(); }, this.request,
      () => this.#editor === next && this.#liveScope());
    this.#unsubscribe?.(); this.#editor.dispose(); this.#editor = next;
    this.#fields = freeze(createSettingsFields(next.snapshot.base?.data.configuration ?? null));
    this.#errors = hidden.errors;
    this.#unsubscribe = next.subscribe(() => {
      if (next.snapshot.phase === 'denied') this.clear(); else this.#publish();
    });
    this.#publish(); return true;
  }
  close(): boolean {
    if (!this.#liveScope() || !this.#editor || !['editing', 'saved', 'rejected'].includes(this.#editor.snapshot.phase)) return false;
    this.#unsubscribe?.(); this.#unsubscribe = null;
    const editor = this.#editor; this.#editor = null; this.#fields = null; this.#errors = hidden.errors;
    editor.dispose(); this.#publish(); return true;
  }
  change(fields: SettingsFields): void {
    if (!this.#editable()) return;
    this.#fields = freeze(structuredClone(fields)); this.#errors = hidden.errors; this.#publish();
  }
  #editable(): boolean {
    return this.#liveScope() && !!this.#editor && ['editing', 'conflict'].includes(this.#editor.snapshot.phase);
  }
  #proposal() {
    if (!this.#editable() || !this.#fields) return null;
    const result = validateSettingsFields(this.#fields);
    this.#errors = freeze(result.errors); this.#publish(); return result.payload;
  }
  prepare(): boolean {
    if (this.#editor?.snapshot.phase !== 'editing') return false;
    const proposal = this.#proposal();
    return !!proposal && this.#liveScope() && !!this.#editor?.prepare(proposal.configuration, proposal.reason);
  }
  resolveConflict(): boolean {
    if (this.#editor?.snapshot.phase !== 'conflict') return false;
    const proposal = this.#proposal();
    return !!proposal && this.#liveScope() && !!this.#editor?.resolveConflict(proposal.configuration, proposal.reason);
  }
  back(): void { if (this.#liveScope()) this.#editor?.back(); }
  cancel(): void {
    if (!this.#liveScope() || !this.#editor || !['editing', 'confirming'].includes(this.#editor.snapshot.phase)) return;
    this.#fields = freeze(createSettingsFields(this.#editor.snapshot.base?.data.configuration ?? null));
    this.#errors = hidden.errors; this.#editor.cancel();
  }
  acceptCurrent(): void {
    if (!this.#liveScope() || this.#editor?.snapshot.phase !== 'conflict') return;
    this.#fields = freeze(createSettingsFields(this.#editor.snapshot.current?.data.configuration ?? null));
    this.#errors = hidden.errors; this.#editor.acceptCurrent();
  }
  async confirm(): Promise<void> { if (this.#liveScope()) await this.#editor?.confirm(); }
  async retry(): Promise<void> { if (this.#liveScope()) await this.#editor?.retry(); }
}
