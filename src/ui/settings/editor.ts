import { validConfiguration, validSettingsPayload } from '../../settings/schema.js';
import type { SettingsConfiguration } from '../../settings/schema.js';
import { readSettings } from './reader.js';
import type { Settings } from './reader.js';
import type { Command } from '../../platform/commands.js';

type Draft = { configuration: SettingsConfiguration; reason: string };
export type EditorState = {
  phase: 'editing' | 'confirming' | 'saving' | 'unknown' | 'conflict' | 'saved' | 'rejected' | 'denied' | 'disposed';
  base: Settings | null; draft: Draft | null; current: Settings | null;
  commandId: string | null; issue: 'validation' | 'unknown' | 'rejected' | null;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function frozen<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); }
  return value;
}
// Stored receipts can reorder object keys; configuration arrays keep their order.
function settingsContent(configuration: unknown): string {
  return JSON.stringify(configuration, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map(key => [key, fields[key]]));
  });
}
function checkedSettings(value: unknown): Settings | null {
  const settings = readSettings({ settings: value });
  if (settings && !uuid.test(settings.data.id)) throw new Error('INVALID_SETTINGS_ID');
  return frozen(structuredClone(settings));
}
const empty = (phase: EditorState['phase']): EditorState =>
  ({ phase, base: null, draft: null, current: null, commandId: null, issue: null });

// Preparatory controller, deliberately NOT connected to the live page yet. One instance belongs to
// one freshly verified account/point scope. No local persistence, background retry or auto-submit.
// SettingsSession owns incomplete input and scoped recovery above page unmounts. The future page
// must perform a fresh GET after terminal results before a new edit.
export class SettingsEditor {
  #state: EditorState;
  #listeners = new Set<() => void>();
  #active: boolean;
  #request: AbortController | null = null;
  #command: Command | null = null;
  #body: string | null = null;
  constructor(permissions: readonly string[], base: Settings | null, private readonly denied: () => void,
    private readonly request: typeof fetch = (input, init) => globalThis.fetch(input, init),
    private readonly scopeAvailable: () => boolean = () => true) {
    this.#active = ['section.access', 'access.manage'].every(right => permissions.includes(right));
    this.#state = frozen(this.#active ? { ...empty('editing'), base: checkedSettings(base) } : empty('denied'));
  }
  get snapshot(): EditorState { return this.#state; }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #publish(state: EditorState) { this.#state = frozen(state); for (const listener of this.#listeners) listener(); }
  #valid(configuration: unknown, reason: string): configuration is SettingsConfiguration {
    return validConfiguration(configuration) && validSettingsPayload({ configuration, reason });
  }
  // Only a complete valid proposal enters confirmation. No zero tariff or implicit policy defaults.
  prepare(configuration: SettingsConfiguration, reason: string): boolean {
    if (!this.#active || this.#state.phase !== 'editing') return false;
    if (!this.#valid(configuration, reason)) { this.#publish({ ...this.#state, issue: 'validation' }); return false; }
    this.#publish({ ...this.#state, phase: 'confirming', draft: structuredClone({ configuration, reason }), issue: null });
    return true;
  }
  back(): void {
    if (this.#active && this.#state.phase === 'confirming') this.#publish({ ...this.#state, phase: 'editing' });
  }
  cancel(): void {
    if (this.#active && ['editing', 'confirming'].includes(this.#state.phase))
      this.#publish({ ...empty('editing'), base: this.#state.base });
  }
  // The caller must display both current and draft, then ask which complete configuration to use.
  // Resolution prepares a NEW confirmation; it neither sends nor silently merges/rebases a write.
  resolveConflict(configuration: SettingsConfiguration, reason: string): boolean {
    if (!this.#active || this.#state.phase !== 'conflict' || !this.#state.current) return false;
    if (!this.#valid(configuration, reason)) { this.#publish({ ...this.#state, issue: 'validation' }); return false; }
    this.#command = null; this.#body = null;
    this.#publish({ ...empty('editing'), base: this.#state.current });
    return this.prepare(configuration, reason);
  }
  acceptCurrent(): void {
    if (this.#active && this.#state.phase === 'conflict') {
      this.#command = null; this.#body = null;
      this.#publish({ ...empty('editing'), base: this.#state.current });
    }
  }
  async confirm(): Promise<void> {
    if (!this.#active || this.#state.phase !== 'confirming' || !this.#state.draft) return;
    this.#command = frozen({ schemaVersion: 1, commandId: crypto.randomUUID(), type: 'settings.replace',
      objectId: this.#state.base?.data.id ?? crypto.randomUUID(), expectedVersion: this.#state.base?.version ?? 0,
      payload: this.#state.draft });
    this.#body = JSON.stringify(this.#command);
    await this.#send();
  }
  async retry(): Promise<void> {
    // An explicit retry only. Keep exactly the same serialized command after an unknown outcome.
    if (this.#active && this.#state.phase === 'unknown') await this.#send();
  }
  #deny(): void {
    this.#active = false; this.#request?.abort(); this.#command = null; this.#body = null;
    this.#publish(empty('denied')); this.denied();
  }
  // Only the owning session may resume after Workspace verifies the same complete scope.
  // Abort does not prove the server rolled back: retain the exact command for explicit retry.
  suspend(): void {
    this.#active = false;
    const request = this.#request; this.#request = null; request?.abort();
    if (this.#state.phase === 'saving') this.#publish({ ...this.#state, phase: 'unknown', issue: 'unknown' });
  }
  resume(): void {
    if (!['denied', 'disposed'].includes(this.#state.phase)) this.#active = true;
  }
  dispose(): void {
    this.#active = false; this.#request?.abort(); this.#command = null; this.#body = null;
    this.#publish(empty('disposed')); this.#listeners.clear();
  }
  async #send(): Promise<void> {
    const command = this.#command, body = this.#body;
    if (!command || !body) return;
    const controller = this.#request = new AbortController();
    const live = () => this.#active && this.scopeAvailable() && this.#request === controller;
    this.#publish({ ...this.#state, phase: 'saving', commandId: command.commandId, issue: null });
    if (!live()) return;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
    try {
      const response = await this.request('/settings/commands', { method: 'POST', credentials: 'same-origin',
        cache: 'no-store', headers: { 'content-type': 'application/json' }, body, signal });
      if (!live()) return;
      // There is only one immutable document per point. Two initial editors have different UUIDs;
      // the losing POST is forbidden, not a version-conflict receipt. A separate live authorized
      // read can establish this collision without weakening the command's server policy.
      if (response.status === 403 && command.expectedVersion === 0) {
        const latest = await this.request('/settings/current', { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal });
        if (!live()) return;
        if (latest.status === 401 || latest.status === 403) { this.#deny(); return; }
        if (latest.status !== 200) throw new Error('INITIAL_SETTINGS_UNAVAILABLE');
        const input: unknown = await latest.json();
        if (!live()) return;
        const current = checkedSettings(readSettings(input));
        // Same ID could be our already-applied command with a lost response: only its unchanged
        // retry can settle that outcome. Never invent a second mutation from an ambiguous GET.
        if (!current || current.data.id === command.objectId) throw new Error('INITIAL_RESULT_UNKNOWN');
        this.#publish({ ...this.#state, phase: 'conflict', current }); return;
      }
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      const input: unknown = await response.json();
      if (!live()) return;
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_RESULT');
      const result = input as Record<string, unknown>;
      if ((response.status === 400 && result.error === 'VALIDATION_ERROR') ||
          (response.status === 404 && result.error === 'NOT_FOUND')) {
        this.#publish({ ...this.#state, phase: 'rejected', issue: 'rejected' }); return;
      }
      const applied = response.status === 200 && result.outcome === 'applied';
      const conflict = response.status === 409 && result.outcome === 'version_conflict';
      if ((!applied && !conflict) || result.commandId !== command.commandId || result.objectId !== command.objectId)
        throw new Error('INVALID_RESULT');
      const current = checkedSettings({ version: result.version, data: result.data });
      if (!current || current.data.id !== command.objectId ||
          (applied ? current.version !== command.expectedVersion + 1 : current.version === command.expectedVersion))
        throw new Error('INVALID_RESULT');
      if (applied && settingsContent(current.data.configuration) !== settingsContent(command.payload.configuration))
        throw new Error('INVALID_RESULT');
      this.#publish({ ...this.#state, phase: applied ? 'saved' : 'conflict', current });
    } catch {
      if (live()) this.#publish({ ...this.#state, phase: 'unknown', issue: 'unknown' });
    }
  }
}
