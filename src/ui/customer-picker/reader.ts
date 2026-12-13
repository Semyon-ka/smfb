export type SearchKind = 'name' | 'phone' | 'telegram';
export type TelegramCandidate = Readonly<{ dialogId: string; username: string | null; displayName: string;
  available: boolean; linkedCustomerId: string | null }>;
export type Candidate = Readonly<{ id: string; firstName: string; lastName: string; phones: readonly string[] }>;
export type SelectedCustomer = Candidate & Readonly<{ version: number; telegram: readonly Readonly<{
  dialogId: string; username: string | null; displayName: string; available: boolean;
}>[] }>;
export type PickerState = Readonly<{ phase: 'idle' | 'loading' | 'ready' | 'empty' | 'error' | 'denied';
  kind: SearchKind; query: string; customers: readonly Candidate[]; dialogs: readonly TelegramCandidate[]; hasMore: boolean; error: string;
  selection: 'closed' | 'loading' | 'ready' | 'error'; selected: SelectedCustomer | null }>;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const text = (value: unknown, max: number, empty = false): value is string => typeof value === 'string' && value.length <= max &&
  (empty || value.length > 0) && !/[\u0000-\u001f\u007f]/.test(value);
function candidate(input: unknown): Candidate {
  if (!record(input) || !uuid(input.id) || !text(input.firstName, 120) || !text(input.lastName, 120, true) ||
      !Array.isArray(input.phones) || input.phones.length > 8 || !input.phones.every(phone => typeof phone === 'string' && /^\+[1-9][0-9]{6,14}$/.test(phone)) ||
      new Set(input.phones).size !== input.phones.length) throw new Error('INVALID_CUSTOMER_RESPONSE');
  return Object.freeze({ id: input.id, firstName: input.firstName, lastName: input.lastName, phones: Object.freeze([...input.phones]) });
}
export function readCandidates(input: unknown): Pick<PickerState, 'customers' | 'hasMore'> {
  if (!record(input) || !Array.isArray(input.customers) || input.customers.length > 20 || typeof input.hasMore !== 'boolean' ||
      input.hasMore && input.customers.length !== 20) throw new Error('INVALID_CUSTOMER_RESPONSE');
  const customers = input.customers.map(candidate);
  if (new Set(customers.map(item => item.id)).size !== customers.length) throw new Error('INVALID_CUSTOMER_RESPONSE');
  return { customers: Object.freeze(customers), hasMore: input.hasMore };
}
export function readTelegramCandidates(input: unknown): Pick<PickerState, 'dialogs' | 'hasMore'> {
  if (!record(input) || !Array.isArray(input.dialogs) || input.dialogs.length > 20 || typeof input.hasMore !== 'boolean' ||
      input.hasMore && input.dialogs.length !== 20) throw new Error('INVALID_CUSTOMER_RESPONSE');
  const dialogs = input.dialogs.map(item => {
    if (!record(item) || !uuid(item.dialogId) || !(item.username === null || text(item.username, 128)) ||
        !text(item.displayName, 240, true) || typeof item.available !== 'boolean' ||
        !(item.linkedCustomerId === null || uuid(item.linkedCustomerId))) throw new Error('INVALID_CUSTOMER_RESPONSE');
    return Object.freeze({ dialogId: item.dialogId, username: item.username, displayName: item.displayName,
      available: item.available, linkedCustomerId: item.linkedCustomerId });
  });
  if (new Set(dialogs.map(item => item.dialogId)).size !== dialogs.length) throw new Error('INVALID_CUSTOMER_RESPONSE');
  return { dialogs: Object.freeze(dialogs), hasMore: input.hasMore };
}
export function readSelected(input: unknown, id: string, showChat: boolean): SelectedCustomer {
  if (!record(input) || typeof input.version !== 'number' || !Number.isSafeInteger(input.version) || input.version < 1 || !record(input.data))
    throw new Error('INVALID_CUSTOMER_RESPONSE');
  const customer = candidate(input.data), links = input.data.telegram;
  if (customer.id !== id || !Array.isArray(links) || links.length > 32) throw new Error('INVALID_CUSTOMER_RESPONSE');
  const telegram = links.map(item => {
    if (!record(item) || !uuid(item.dialogId) || !(item.username === null || text(item.username, 128)) ||
        !text(item.displayName, 240, true) || typeof item.available !== 'boolean') throw new Error('INVALID_CUSTOMER_RESPONSE');
    return Object.freeze({ dialogId: item.dialogId, username: item.username, displayName: item.displayName, available: item.available });
  });
  if (new Set(telegram.map(item => item.dialogId)).size !== telegram.length) throw new Error('INVALID_CUSTOMER_RESPONSE');
  // Do not retain notes, timestamps, external IDs or any unrequested server fields in the picker.
  return Object.freeze({ ...customer, version: input.version, telegram: Object.freeze(showChat ? telegram : []) });
}
const initial = (): PickerState => ({ phase: 'idle', kind: 'name', query: '', customers: [], dialogs: [], hasMore: false, error: '', selection: 'closed', selected: null });
const hidden: PickerState = Object.freeze({ ...initial(), customers: Object.freeze([]), dialogs: Object.freeze([]) });

// One instance per verified shell scope. Read-only requests, memory only; no command, merge,
// automatic choice or order eligibility. The future order must recheck contact inside its transaction.
export class CustomerPickerReader {
  #state: PickerState = initial();
  #listeners = new Set<() => void>();
  #active = false;
  #revision: number | null = null;
  #draft: Pick<PickerState, 'kind' | 'query'> | null = null;
  #epoch = 0;
  #current: AbortController | null = null;
  readonly canRead: boolean;
  readonly canReadChat: boolean;
  constructor(permissions: readonly string[], private readonly denied: () => void,
    private readonly request: typeof fetch = (input, init) => globalThis.fetch(input, init),
    private readonly scopeRevision: () => number | null = () => 0) {
    this.canRead = ['section.orders', 'orders.read'].every(right => permissions.includes(right));
    this.canReadChat = ['section.chat', 'chat.read'].every(right => permissions.includes(right));
  }
  #liveScope() { return this.#active && this.#revision !== null && this.#revision === this.scopeRevision(); }
  get snapshot() { return this.#active && !this.#liveScope() ? hidden : this.#state; }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #publish(state: PickerState) { this.#state = state; for (const listener of this.#listeners) listener(); }
  #cancel() { this.#epoch++; this.#current?.abort(); this.#current = null; }
  #live(epoch: number) { return this.#liveScope() && epoch === this.#epoch; }
  #deny() { this.#draft = null; this.#cancel(); this.#publish({ ...initial(), phase: 'denied' }); this.denied(); }
  start() {
    const revision = this.scopeRevision(); if (revision === null) return;
    if (this.#active && this.#revision === revision) return;
    if (this.#active) this.suspend();
    if (this.scopeRevision() !== revision) return;
    this.#revision = revision;
    this.#active = true;
    if (!this.canRead) { this.#deny(); return; }
    if (this.#draft) { const draft = this.#draft; this.#draft = null; this.edit(draft.kind, draft.query); }
  }
  // Keep only unfinished input privately during a same-scope shell check, never customer DTOs.
  suspend() {
    if (this.#active && this.#state.phase !== 'denied') this.#draft = { kind: this.#state.kind, query: this.#state.query };
    this.#active = false; this.#cancel(); this.#publish(initial());
  }
  dispose() { this.#draft = null; this.#active = false; this.#cancel(); this.#publish(initial()); }
  edit(kind: SearchKind, query: string) {
    if (!this.#liveScope() || this.#state.phase === 'denied') return;
    if (!['name', 'phone', 'telegram'].includes(kind) || kind === 'telegram' && !this.canReadChat ||
        typeof query !== 'string' || query.length > 200) throw new Error('INVALID_CUSTOMER_QUERY');
    this.#cancel(); this.#publish({ ...initial(), kind, query });
  }
  #options(controller: AbortController): RequestInit {
    return { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) };
  }
  async search(): Promise<void> {
    if (!this.#liveScope() || !this.canRead || ['denied', 'loading'].includes(this.#state.phase)) return;
    const { kind, query } = this.#state, value = query.trim();
    const normalized = value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
    const valid = text(value, 200, kind === 'telegram') && (kind === 'phone' ?
      value.length <= 48 && /^\+[0-9 ()-]+$/.test(value) && /^\+[1-9][0-9]{6,14}$/.test(value.replace(/[ ()-]/g, '')) :
      normalized.length >= 2 || (kind === 'name' ? normalized.length === 1 : !normalized));
    this.#cancel(); const epoch = this.#epoch;
    if (!valid) {
      this.#publish({ ...initial(), kind, query, phase: 'error', error: kind === 'phone' ? 'Введите полный номер с кодом страны, начиная с +.' :
        kind === 'telegram' ? 'Введите не менее двух символов имени или username.' : 'Введите имя или фамилию.' });
      return;
    }
    const controller = this.#current = new AbortController();
    this.#publish({ ...initial(), kind, query, phase: 'loading' });
    if (!this.#live(epoch)) return;
    try {
      const response = await this.request(kind === 'telegram' ? '/customers/telegram/search' : '/customers/search', { ...this.#options(controller), method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(kind === 'telegram' ? { query: value } : { kind, query: value }) });
      if (!this.#live(epoch)) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      if (!response.ok) throw new Error('CUSTOMERS_UNAVAILABLE');
      const input: unknown = await response.json();
      if (!this.#live(epoch)) return;
      const found = kind === 'telegram' ? readTelegramCandidates(input) : readCandidates(input);
      const count = 'dialogs' in found ? found.dialogs.length : found.customers.length;
      this.#publish({ ...this.#state, ...found, phase: count ? 'ready' : 'empty' });
    } catch {
      if (this.#live(epoch)) this.#publish({ ...this.#state, phase: 'error', error: 'Поиск недоступен. Повторите запрос.' });
    }
  }
  async select(id: string): Promise<void> {
    if (!this.#liveScope() || this.#state.kind === 'telegram' || this.#state.phase !== 'ready' || this.#state.selection === 'loading' || !this.#state.customers.some(item => item.id === id)) return;
    await this.#loadCustomer(id);
  }
  async selectTelegram(dialogId: string): Promise<void> {
    if (!this.#liveScope() || !this.canReadChat || this.#state.kind !== 'telegram' || this.#state.phase !== 'ready' || this.#state.selection === 'loading') return;
    const dialog = this.#state.dialogs.find(item => item.dialogId === dialogId);
    if (dialog?.linkedCustomerId) await this.#loadCustomer(dialog.linkedCustomerId, dialogId);
  }
  async #loadCustomer(id: string, dialogId?: string): Promise<void> {
    this.#cancel(); const epoch = this.#epoch, controller = this.#current = new AbortController();
    this.#publish({ ...this.#state, selection: 'loading', selected: null, error: '' });
    if (!this.#live(epoch)) return;
    try {
      const response = await this.request(`/customers/${encodeURIComponent(id)}`, { ...this.#options(controller), method: 'GET' });
      if (!this.#live(epoch)) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      if (!response.ok) throw new Error('CUSTOMER_UNAVAILABLE');
      const input: unknown = await response.json();
      if (!this.#live(epoch)) return;
      const selected = readSelected(input, id, this.canReadChat);
      // Catalog results are suggestions, not a durable identity binding. Refuse a stale
      // association instead of silently selecting a different person after unlink/relink.
      if (dialogId && !selected.telegram.some(item => item.dialogId === dialogId)) {
        this.#publish({ ...initial(), kind: this.#state.kind, query: this.#state.query, phase: 'error', selection: 'error',
          error: 'Связь диалога изменилась. Повторите поиск.' });
        return;
      }
      this.#publish({ ...this.#state, selection: 'ready', selected });
    } catch {
      if (this.#live(epoch)) this.#publish({ ...this.#state, selection: 'error', selected: null, error: 'Не удалось проверить карточку. Выберите клиента повторно.' });
    }
  }
}
