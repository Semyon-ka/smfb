import { validConfiguration } from '../../settings/schema.js';
import type { SettingsConfiguration } from '../../settings/schema.js';

export type Settings = { version: number; data: { id: string; configuration: SettingsConfiguration;
  createdBy: string; createdAt: string } };
export type Revision = { version: number; actorId: string; occurredAt: string; reason: string | null };
type History = { phase: 'closed' | 'loading' | 'ready' | 'error'; after: number; revisions: Revision[]; hasMore: boolean };
export type SettingsState = { phase: 'loading' | 'ready' | 'empty' | 'error' | 'denied';
  settings: Settings | null; history: History };
const closed = (): History => ({ phase: 'closed', after: 0, revisions: [], hasMore: false });
const initial = (phase: SettingsState['phase']): SettingsState => ({ phase, settings: null, history: closed() });
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = 256): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const version = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
const time = (value: unknown): value is string => text(value, 40) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value));
export function readSettings(input: unknown): Settings | null {
  if (!record(input) || !Object.hasOwn(input, 'settings')) throw new Error('INVALID_SETTINGS_RESPONSE');
  if (input.settings === null) return null;
  const snapshot = input.settings;
  if (!record(snapshot) || !version(snapshot.version) || !record(snapshot.data)) throw new Error('INVALID_SETTINGS_RESPONSE');
  const data = snapshot.data;
  if (!text(data.id) || !text(data.createdBy) || !time(data.createdAt) || !validConfiguration(data.configuration)) throw new Error('INVALID_SETTINGS_RESPONSE');
  return { version: snapshot.version, data: { id: data.id, configuration: data.configuration,
    createdBy: data.createdBy, createdAt: data.createdAt } };
}
function readHistory(input: unknown, after: number, showReason: boolean): Pick<History, 'revisions' | 'hasMore'> {
  if (!record(input) || !Array.isArray(input.revisions) || input.revisions.length > 100 || typeof input.hasMore !== 'boolean' ||
      (input.hasMore && input.revisions.length !== 100)) throw new Error('INVALID_HISTORY_RESPONSE');
  let previous = after;
  const revisions = input.revisions.map(item => {
    if (!record(item) || !version(item.version) || item.version <= previous || !text(item.actorId) || !time(item.occurredAt) ||
        !(item.reason === null || text(item.reason, 1000))) throw new Error('INVALID_HISTORY_RESPONSE');
    previous = item.version;
    return { version: item.version, actorId: item.actorId, occurredAt: item.occurredAt, reason: showReason ? item.reason : null };
  });
  return { revisions, hasMore: input.hasMore };
}

// One reader per mounted, verified shell scope. No persistence, mutation commands or shared cache.
// Aborting is not enough: both late response headers and late JSON bodies must fail the epoch check.
export class SettingsReader {
  #state: SettingsState = initial('loading');
  #listeners = new Set<() => void>();
  #active = false;
  #epoch = 0;
  #current: AbortController | null = null;
  #history: AbortController | null = null;
  readonly canRead: boolean;
  readonly canReadHistory: boolean;
  readonly canReadReason: boolean;
  constructor(permissions: readonly string[], private readonly denied: () => void, private readonly request: typeof fetch = (input, init) => globalThis.fetch(input, init)) {
    this.canRead = ['section.access', 'access.manage'].every(right => permissions.includes(right));
    this.canReadHistory = this.canRead && permissions.includes('audit.read');
    this.canReadReason = this.canReadHistory && permissions.includes('audit.reason');
  }
  get snapshot(): SettingsState { return this.#state; }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #publish(state: SettingsState) { this.#state = state; for (const listener of this.#listeners) listener(); }
  #cancel() { this.#epoch++; this.#current?.abort(); this.#history?.abort(); }
  #live(epoch: number): boolean { return this.#active && this.#epoch === epoch; }
  #deny() { this.#cancel(); this.#publish(initial('denied')); this.denied(); }
  start(): void { this.#active = true; void this.refresh(); }
  dispose(): void { this.#active = false; this.#cancel(); this.#publish(initial('loading')); }
  #options(controller: AbortController): RequestInit {
    return { method: 'GET', credentials: 'same-origin', cache: 'no-store',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) };
  }
  async refresh(): Promise<void> {
    if (!this.#active) return;
    if (!this.canRead) { this.#deny(); return; }
    this.#cancel(); const epoch = this.#epoch, controller = this.#current = new AbortController();
    this.#publish(initial('loading'));
    try {
      const response = await this.request('/settings/current', this.#options(controller));
      if (!this.#live(epoch)) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      if (!response.ok) throw new Error('SETTINGS_UNAVAILABLE');
      const input: unknown = await response.json();
      if (!this.#live(epoch)) return;
      const settings = readSettings(input);
      this.#publish({ phase: settings ? 'ready' : 'empty', settings, history: closed() });
    } catch { if (this.#live(epoch)) this.#publish(initial('error')); }
  }
  async history(after = 0): Promise<void> {
    if (!this.#active || !this.canReadHistory || this.#state.phase !== 'ready' || !this.#state.settings ||
        this.#state.history.phase === 'loading' || !Number.isSafeInteger(after) || after < 0) return;
    const epoch = this.#epoch, id = this.#state.settings.data.id, controller = this.#history = new AbortController();
    this.#publish({ ...this.#state, history: { phase: 'loading', after, revisions: [], hasMore: false } });
    try {
      const response = await this.request(`/settings/${encodeURIComponent(id)}/history?after=${after}`, this.#options(controller));
      if (!this.#live(epoch)) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      if (!response.ok) throw new Error('HISTORY_UNAVAILABLE');
      const input: unknown = await response.json();
      if (!this.#live(epoch)) return;
      this.#publish({ ...this.#state, history: { phase: 'ready', after, ...readHistory(input, after, this.canReadReason) } });
    } catch {
      if (this.#live(epoch)) this.#publish({ ...this.#state, history: { phase: 'error', after, revisions: [], hasMore: false } });
    }
  }
}
