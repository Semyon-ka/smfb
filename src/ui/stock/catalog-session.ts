import type { Command } from '../../platform/commands.js';
import type { ShellContext } from '../shell/workspace.js';
import { textField } from '../../customers/schema.js';
import { record } from '../../stock/schema.js';
import { priceJson, rubleInput } from '../lot-prices/client.js';
import { requestSignal } from '../request-signal.js';
import { parseRubles } from '../settings/fields.js';
import { cards, variants, receipt } from './catalog-client.js';
import type { Card, Variant, Page } from './catalog-client.js';

type Lease = Readonly<object>;
type Editor =
  | { kind: 'card'; title: string }
  | { kind: 'size'; label: string; price: string }
  | { kind: 'price'; base: Variant; price: string }
  | { kind: 'archive'; base: Variant };
type Issue = 'unavailable' | 'invalid_title' | 'invalid_label' | 'invalid_price' | 'unknown' |
  'conflict' | 'archived' | 'rejected' | 'mismatch';
type State = Readonly<{
  cards: Page<Card> | null; selected: Card | null; variants: Page<Variant> | null;
  editor: Editor | null; busy: boolean; issue: Issue | null; saved: string | null;
}>;
const empty: State = Object.freeze({ cards: null, selected: null, variants: null, editor: null, busy: false, issue: null, saved: null });

export class StockCatalogSession {
  readonly canRead: boolean;
  readonly canCreate: boolean;
  readonly canPrice: boolean;
  #state = empty;
  #pending: AbortController | null = null;
  #proposal: Command | null = null;
  #conflict: Variant | null = null;
  #listeners = new Set<() => void>();

  constructor(context: ShellContext, private readonly stockLease: () => Lease | null,
    private readonly denied: () => void, private readonly fetcher: typeof fetch) {
    const rights = context.access.permissions;
    this.canRead = context.location.kind === 'store' && rights.includes('section.stock') && rights.includes('stock.read');
    this.canCreate = this.canRead && rights.includes('stock.intake');
    this.canPrice = this.canRead && rights.includes('prices.write');
  }

  get lease() { return this.canRead ? this.stockLease() : null; }
  get snapshot() { return this.lease ? this.#state : empty; }
  subscribe = (fn: () => void) => { this.#listeners.add(fn); return () => { this.#listeners.delete(fn); }; };
  #publish(patch: Partial<State>) {
    const state = this.#state = Object.freeze({ ...this.#state, ...patch });
    for (const fn of this.#listeners) {
      if (this.#state !== state) break;
      fn();
    }
  }

  reset() {
    const pending = this.#pending;
    this.#pending = null;
    this.#proposal = null;
    this.#conflict = null;
    pending?.abort();
    this.#publish(empty);
  }

  #ready(lease: Lease | null) { return lease !== null && this.lease === lease && !this.#pending; }

  async #request(lease: Lease | null, path: string, command: Command | null, accept: (data: unknown, conflict: boolean) => void) {
    if (!this.#ready(lease)) return;
    const pending = new AbortController();
    this.#pending = pending;
    const live = () => this.#pending === pending && this.lease === lease;
    this.#publish({ busy: true, issue: null, saved: null });
    if (!live()) return;
    const signal = requestSignal(pending.signal, 10000);
    try {
      const response = await this.fetcher(path, {
        method: command ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
        ...(command ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(command) } : {}),
      });
      signal.throwIfAborted();
      if (!live()) { void response.body?.cancel().catch(() => {}); return; }
      if ([401, 403].includes(response.status)) {
        void response.body?.cancel().catch(() => {});
        this.denied();
        return;
      }
      if (response.status === 200 || (command && response.status === 409)) {
        const data = await priceJson(response, signal);
        signal.throwIfAborted();
        if (!live()) return;
        if (response.status === 409 && record(data) && data.error === 'IDEMPOTENCY_MISMATCH') {
          this.#proposal = null;
          this.#publish({ issue: 'mismatch' });
        } else accept(data, response.status === 409);
      } else {
        void response.body?.cancel().catch(() => {});
        if (command && [400, 404].includes(response.status)) {
          this.#proposal = null;
          this.#publish({ issue: 'rejected' });
        } else this.#publish({ issue: command ? 'unknown' : 'unavailable' });
      }
    } catch {
      if (live()) this.#publish({ issue: command ? 'unknown' : 'unavailable' });
    } finally {
      if (live()) {
        this.#pending = null;
        this.#publish({ busy: false });
      }
    }
  }

  async loadCards(lease: Lease | null, next = false) {
    if (!this.#ready(lease) || this.#state.editor || (next && !this.#state.cards?.next)) return;
    const after = next ? this.#state.cards!.next! : '';
    await this.#request(lease, '/catalog/cards' + cursor(after), null, data => {
      const page = cards(data, after);
      const old = this.#state.cards;
      this.#publish({ cards: next && old ? { rows: merge(old.rows, page.rows, row => row.id), next: page.next } : page,
        ...(!next ? { selected: null, variants: null } : {}) });
    });
  }

  async select(id: string, lease: Lease | null) {
    if (!this.#ready(lease) || this.#state.editor) return;
    const selected = this.#state.cards?.rows.find(row => row.id === id);
    if (!selected) return;
    this.#publish({ selected, variants: null, issue: null, saved: null });
    await this.loadVariants(lease);
  }

  async loadVariants(lease: Lease | null, next = false) {
    const selected = this.#state.selected;
    if (!this.#ready(lease) || !selected || this.#state.editor || (next && !this.#state.variants?.next)) return;
    const after = next ? this.#state.variants!.next! : '';
    await this.#request(lease, variantPath(selected.id, after), null, data => {
      const page = variants(data, selected.id, after);
      const old = this.#state.variants;
      this.#publish({ variants: next && old ? { rows: merge(old.rows, page.rows, row => row.variantId), next: page.next } : page });
    });
  }

  edit(kind: Editor['kind'], lease: Lease | null, variantId?: string) {
    if (!this.#ready(lease) || this.#state.editor || (kind === 'card' ? !this.canCreate || !this.#state.cards : !this.canPrice || !this.#state.selected || !this.#state.variants)) return;
    let editor: Editor;
    if (kind === 'card') editor = { kind, title: '' };
    else if (kind === 'size') editor = { kind, label: '', price: '' };
    else {
      const base = this.#state.variants?.rows.find(row => row.variantId === variantId);
      if (!base || base.archived) return;
      editor = kind === 'price' ? { kind, base, price: rubleInput(base.unitPriceMinor) } : { kind, base };
    }
    this.#publish({ editor, issue: null, saved: null });
  }

  input(field: 'title' | 'label' | 'price', value: string, lease: Lease | null) {
    const editor = this.#state.editor;
    if (!this.#ready(lease) || this.#proposal || !editor || !Object.hasOwn(editor, field) ||
        value.length > (field === 'title' ? 200 : field === 'label' ? 80 : 24)) return;
    this.#publish({ editor: { ...editor, [field]: value },
      issue: ['invalid_title', 'invalid_label', 'invalid_price'].includes(this.#state.issue ?? '') ? null : this.#state.issue });
  }

  cancel(lease: Lease | null) {
    if (!this.#ready(lease) || this.#proposal) return;
    this.#conflict = null;
    this.#publish({ editor: null, issue: null });
  }

  async save(lease: Lease | null) {
    const { editor, selected, issue } = this.#state;
    if (!this.#ready(lease) || !editor || this.#proposal || this.#conflict || issue === 'mismatch' ||
        ('base' in editor && editor.base.archived)) return;
    let type: string, objectId: string, expectedVersion = 0, payload: Command['payload'];
    if (editor.kind === 'card') {
      if (!this.canCreate) return;
      if (!textField(editor.title, 200)) { this.#publish({ issue: 'invalid_title' }); return; }
      type = 'catalog.card.create'; objectId = crypto.randomUUID(); payload = { title: editor.title };
    } else {
      if (!this.canPrice || !selected) return;
      if (editor.kind === 'size' && !textField(editor.label, 80)) { this.#publish({ issue: 'invalid_label' }); return; }
      type = 'catalog.variant.' + (editor.kind === 'size' ? 'create' : editor.kind);
      objectId = 'base' in editor ? editor.base.variantId : crypto.randomUUID();
      expectedVersion = 'base' in editor ? editor.base.priceVersion : 0;
      payload = { cardId: selected.id };
      if (editor.kind !== 'archive') {
        const minor = parseRubles(editor.price);
        if (minor === null) { this.#publish({ issue: 'invalid_price' }); return; }
        payload = { ...payload, unitPriceMinor: minor, ...(editor.kind === 'size' ? { sizeLabel: editor.label } : {}) };
      }
    }
    this.#proposal = { schemaVersion: 1, commandId: crypto.randomUUID(), type, objectId, expectedVersion, payload };
    await this.#send(lease);
  }

  async retry(lease: Lease | null) {
    if (this.#state.issue === 'unknown') await this.#send(lease);
  }

  async #send(lease: Lease | null) {
    const command = this.#proposal;
    if (!this.#ready(lease) || !command) return;
    await this.#request(lease, '/catalog/commands', command, (data, conflict) => {
      const row = receipt(data, command, conflict);
      this.#proposal = null;
      if (conflict) {
        this.#conflict = 'variantId' in row && this.#state.editor && 'base' in this.#state.editor ? row : null;
        this.#publish({ issue: this.#conflict ? 'conflict' : 'mismatch' });
      } else if ('variantId' in row) {
        const previous = this.#state.variants!;
        this.#publish({ variants: { ...previous, rows: merge(previous.rows, [row], r => r.variantId) },
          editor: null, saved: row.archived ? 'Размер в архиве' : 'Цена сохранена' });
      } else {
        const previous = this.#state.cards ?? { rows: [], next: null };
        this.#publish({ cards: { ...previous, rows: merge(previous.rows, [row], r => r.id) },
          selected: row, variants: { rows: [], next: null }, editor: null, saved: 'Карточка создана' });
      }
    });
  }

  async refreshConflict(lease: Lease | null) {
    const conflict = this.#conflict, editor = this.#state.editor, page = this.#state.variants;
    if (!this.#ready(lease) || !conflict || !editor || !('base' in editor) || !page) return;
    // Query just before the affected row so updates work on a later page as well.
    const after = page.rows.filter(row => row.variantId < conflict.variantId).at(-1)?.variantId ?? '';
    await this.#request(lease, variantPath(conflict.cardId, after), null, data => {
      const current = variants(data, conflict.cardId, after).rows.find(row => row.variantId === conflict.variantId);
      if (!current || current.priceVersion < conflict.priceVersion) throw Error('missing_conflicting_variant');
      this.#conflict = null;
      this.#publish({ variants: { ...page, rows: merge(page.rows, [current], row => row.variantId) },
        editor: { ...editor, base: current }, issue: current.archived ? 'archived' : null,
        saved: current.archived ? null : 'Версия обновлена. Проверьте цену перед сохранением.' });
    });
    if (this.#ready(lease) && this.#conflict === conflict) this.#publish({ issue: 'conflict' });
  }
}

const cursor = (after: string) => after ? '?after=' + after : '';
const variantPath = (id: string, after: string) => '/catalog/cards/' + id + '/variants' + cursor(after);

function merge<T>(rows: readonly T[], items: readonly T[], id: (row: T) => string): T[] {
  const values = new Map(rows.map(row => [id(row), row]));
  for (const item of items) values.set(id(item), item);
  return [...values.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) => row);
}
