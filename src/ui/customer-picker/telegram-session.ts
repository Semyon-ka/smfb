import { CustomerTelegramEditor } from './telegram-editor.js';
import type { CustomerTelegramEditorState } from './telegram-editor.js';
import { readSelected, readTelegramCandidates } from './reader.js';
import type { TelegramCandidate } from './reader.js';

type Lease = Readonly<object>;
type Catalog = Readonly<{ phase: 'idle' | 'loading' | 'ready' | 'empty' | 'error'; query: string;
  dialogs: readonly TelegramCandidate[]; hasMore: boolean }>;
type Snapshot = Readonly<{ phase: 'inactive' | 'closed' | 'loading' | 'ready' | 'error' | 'not_found' | 'denied' | 'disposed';
  targetId: string | null; editor: CustomerTelegramEditorState | null; catalog: Catalog }>;
const emptyCatalog = (query = ''): Catalog => Object.freeze({ phase: 'idle', query, dialogs: Object.freeze([]), hasMore: false });
const hidden: Snapshot = Object.freeze({ phase: 'inactive', targetId: null, editor: null, catalog: emptyCatalog() });
const uuid = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);

// Prepared, unmounted Workspace consumer. Workspace must recreate it on any complete-scope
// change and supply its verified revision; only that owner gets lifecycle methods. The page
// gets the frozen action facade, not permissions, lifecycle or caller-supplied customer DTOs.
export class CustomerTelegramSession {
  #phase: Snapshot['phase'] = 'closed';
  #targetId: string | null = null;
  #catalog: Catalog = emptyCatalog();
  #editor: CustomerTelegramEditor | null = null;
  #unsubscribe: (() => void) | null = null;
  #available = false;
  #revision: number | null = null;
  #permissions: readonly string[] = [];
  #lease: Lease | null = null;
  #epoch = 0;
  #request: AbortController | null = null;
  #listeners = new Set<() => void>();
  #snapshot: Snapshot = hidden;
  #transitioning = false;
  #suspension = 0;
  #pendingActivation: Readonly<{ revision: number; permissions: readonly string[] }> | null = null;
  constructor(private readonly denied: () => void,
    private readonly request: typeof fetch = (input, init) => globalThis.fetch(input, init),
    private readonly scopeRevision: () => number | null = () => null) {}
  readonly actions = (() => {
    const owner = this;
    return Object.freeze({
      get snapshot() { return owner.snapshot; }, get lease() { return owner.#liveScope() ? owner.#lease : null; },
      subscribe: (listener: () => void) => owner.subscribe(listener),
      openCustomer: (id: string, lease: Lease | null) => owner.openCustomer(id, lease),
      reload: (lease: Lease | null) => owner.reload(lease), close: (lease: Lease | null) => owner.close(lease),
      searchDialogs: (query: string, lease: Lease | null) => owner.searchDialogs(query, lease),
      prepareLink: (id: string, lease: Lease | null) => owner.#validLease(lease) && owner.#catalog.phase === 'ready' &&
        !!owner.#editor?.prepareLink(owner.#catalog, id),
      prepareUnlink: (id: string, lease: Lease | null) => owner.#validLease(lease) && !!owner.#editor?.prepareUnlink(id),
      back: (lease: Lease | null) => { if (owner.#validLease(lease)) owner.#editor?.back(); },
      cancel: (lease: Lease | null) => { if (owner.#validLease(lease)) owner.#editor?.cancel(); },
      acceptCurrent: (lease: Lease | null) => { if (owner.#validLease(lease)) {
        if (owner.#editor?.snapshot.phase !== 'conflict') return;
        owner.#cancelRead(); owner.#catalog = emptyCatalog(owner.#catalog.query); owner.#editor?.acceptCurrent(); owner.#publish();
      } },
      confirm: async (lease: Lease | null) => { if (owner.#validLease(lease)) await owner.#editor?.confirm(); },
      retry: async (lease: Lease | null) => { if (owner.#validLease(lease)) await owner.#editor?.retry(); },
    });
  })();
  #liveScope(): boolean { return this.#available && this.#revision !== null && this.#revision === this.scopeRevision(); }
  #validLease(lease: Lease | null): boolean { return this.#liveScope() && lease !== null && lease === this.#lease; }
  #terminal(): boolean { return this.#phase === 'denied' || this.#phase === 'disposed'; }
  get snapshot(): Snapshot {
    return this.#terminal() || this.#liveScope() ? this.#snapshot : hidden;
  }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #publish(): void {
    this.#snapshot = this.#liveScope() ? Object.freeze({ phase: this.#phase, targetId: this.#targetId,
      editor: this.#editor?.snapshot ?? null, catalog: this.#catalog }) : this.#terminal() ? Object.freeze({ ...hidden, phase: this.#phase }) : hidden;
    for (const listener of this.#listeners) listener();
  }
  #cancelRead(): number { const epoch = ++this.#epoch, request = this.#request; this.#request = null; request?.abort(); return epoch; }
  #dropEditor(): void {
    const editor = this.#editor; this.#editor = null; this.#unsubscribe?.(); this.#unsubscribe = null; editor?.dispose();
  }
  #erase(phase: 'denied' | 'disposed'): void {
    this.#available = false; this.#lease = null; this.#revision = null; this.#permissions = [];
    this.#suspension++; this.#pendingActivation = null;
    // Abort listeners run synchronously. Terminal state and empty public snapshot must exist
    // before they can attempt reactivation or inspect any customer/catalog data.
    this.#phase = phase; this.#targetId = null; this.#catalog = emptyCatalog(); this.#snapshot = Object.freeze({ ...hidden, phase });
    this.#cancelRead(); this.#dropEditor(); this.#publish();
  }
  #deny(): void { this.#erase('denied'); this.denied(); }
  activate(permissions: readonly string[]): void {
    if (this.#terminal()) return;
    if (!['section.orders', 'orders.read', 'orders.write', 'section.chat', 'chat.read'].every(right => permissions.includes(right))) {
      this.dispose(); return;
    }
    const revision = this.scopeRevision(); if (revision === null) return;
    // A POST abort callback runs before the accepted editor finishes building recovery.
    // Defer only lifecycle, never business work; a page has no lease during this transition.
    if (this.#transitioning) {
      this.#pendingActivation = Object.freeze({ revision, permissions: Object.freeze([...permissions]) }); return;
    }
    if (this.#available && this.#revision === revision) return;
    if (this.#available) {
      const suspension = this.#suspension;
      this.suspend();
      // Synchronous cleanup may already activate verified newer work. Its lease/request
      // belongs to that nested publication; do not replace it with this older activation.
      if (this.#available || this.#suspension !== suspension + 1) return;
    }
    if (this.scopeRevision() !== revision || this.#terminal()) return;
    this.#permissions = Object.freeze([...permissions]); this.#revision = revision;
    this.#available = true; this.#lease = Object.freeze({}); this.#editor?.resume(); this.#publish();
  }
  suspend(): void {
    if (this.#phase === 'denied' || this.#phase === 'disposed') return;
    const suspension = ++this.#suspension;
    this.#available = false; this.#lease = null;
    if (this.#transitioning) { this.#pendingActivation = null; return; }
    // Stage all read state before invoking callbacks. Abort ONLY the captured old request
    // after editor recovery is complete, so its listener may safely start newer work.
    const epoch = ++this.#epoch, request = this.#request; this.#request = null;
    if (this.#phase === 'loading') this.#phase = 'error';
    this.#catalog = emptyCatalog(this.#catalog.query); this.#transitioning = true;
    try { this.#editor?.suspend(); }
    finally {
      this.#transitioning = false;
      const pending = this.#pendingActivation; this.#pendingActivation = null;
      if (pending && suspension === this.#suspension && pending.revision === this.scopeRevision() && !this.#terminal()) {
        this.activate(pending.permissions);
      }
    }
    request?.abort();
    if (epoch === this.#epoch && suspension === this.#suspension) this.#publish();
  }
  dispose(): void { this.#erase('disposed'); this.#listeners.clear(); }
  #install(base: unknown): void {
    const editor = new CustomerTelegramEditor(this.#permissions, base, () => {
      if (this.#editor === editor && this.#liveScope()) this.#deny();
    }, this.request, () => this.#editor === editor && this.#liveScope());
    this.#editor = editor; this.#phase = 'ready';
    this.#unsubscribe = editor.subscribe(() => {
      if (this.#editor !== editor) return;
      if (editor.snapshot.phase === 'denied' && this.#liveScope()) this.#deny(); else this.#publish();
    }); this.#publish();
  }
  async openCustomer(id: string, lease: Lease | null): Promise<void> {
    if (this.#validLease(lease) && this.#phase === 'closed' && uuid(id)) await this.#load(id, lease!);
  }
  async reload(lease: Lease | null): Promise<void> {
    if (!this.#validLease(lease) || !this.#targetId || !(['error', 'not_found'].includes(this.#phase) ||
        this.#editor && ['applied', 'rejected'].includes(this.#editor.snapshot.phase))) return;
    await this.#load(this.#targetId, lease!);
  }
  async #load(id: string, lease: Lease): Promise<void> {
    const epoch = this.#cancelRead(); if (epoch !== this.#epoch || !this.#validLease(lease)) return;
    this.#dropEditor(); this.#catalog = emptyCatalog(); this.#targetId = id; this.#phase = 'loading';
    const controller = this.#request = new AbortController();
    const live = () => this.#validLease(lease) && epoch === this.#epoch && this.#request === controller;
    this.#publish(); if (!live()) return;
    try {
      const response = await this.request(`/customers/${encodeURIComponent(id)}`, { method: 'GET', credentials: 'same-origin',
        cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
      if (!live()) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      if (response.status === 404) { this.#phase = 'not_found'; this.#publish(); return; }
      if (response.status !== 200) throw new Error('CUSTOMER_UNAVAILABLE');
      const input: unknown = await response.json(); if (!live()) return;
      const base = readSelected(input, id, true); this.#install({ version: base.version, data: base });
    } catch { if (live()) { this.#phase = 'error'; this.#publish(); } }
    finally { if (this.#request === controller) this.#request = null; }
  }
  close(lease: Lease | null): boolean {
    if (!this.#validLease(lease) || this.#editor && !['editing', 'confirming', 'applied', 'rejected'].includes(this.#editor.snapshot.phase)) return false;
    const epoch = this.#cancelRead(); if (epoch !== this.#epoch || !this.#validLease(lease)) return false;
    this.#dropEditor(); this.#targetId = null; this.#catalog = emptyCatalog(); this.#phase = 'closed'; this.#publish(); return true;
  }
  async searchDialogs(query: string, lease: Lease | null): Promise<void> {
    if (!this.#validLease(lease) || this.#editor?.snapshot.phase !== 'editing' || this.#catalog.phase === 'loading') return;
    if (typeof query !== 'string' || query.length > 200) throw new Error('INVALID_CUSTOMER_QUERY');
    const value = query.trim(), normalized = value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
    const epoch = this.#cancelRead(); if (epoch !== this.#epoch || !this.#validLease(lease)) return;
    this.#catalog = emptyCatalog(query);
    if (/[\u0000-\u001f\u007f]/.test(value) || normalized.length === 1) {
      this.#catalog = Object.freeze({ ...this.#catalog, phase: 'error' }); this.#publish(); return;
    }
    const controller = this.#request = new AbortController();
    const live = () => this.#validLease(lease) && epoch === this.#epoch && this.#request === controller;
    this.#catalog = Object.freeze({ ...this.#catalog, phase: 'loading' }); this.#publish(); if (!live()) return;
    try {
      const response = await this.request('/customers/telegram/search', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: value }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
      if (!live()) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      if (response.status !== 200) throw new Error('CATALOG_UNAVAILABLE');
      const input: unknown = await response.json(); if (!live()) return;
      const found = readTelegramCandidates(input);
      this.#catalog = Object.freeze({ ...found, query, phase: found.dialogs.length ? 'ready' : 'empty' }); this.#publish();
    } catch { if (live()) { this.#catalog = Object.freeze({ ...emptyCatalog(query), phase: 'error' }); this.#publish(); } }
    finally { if (this.#request === controller) this.#request = null; }
  }
}
