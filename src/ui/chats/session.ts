import { getReferenceLines, getReferenceOrders, recoverReference, referenceCommand, sendReference } from './reference.js';
import type { ReferencePicker } from './reference.js';
import { requestSignal } from '../request-signal.js';
import { exact, isUuid } from '../../customers/schema.js';
import type { Command } from '../../platform/commands.js';
import { chatText, frozen, outboundAuthorHeader, readChatReadState, readSeenReceipt, readConversationPage, readIncomingPhotoRef, readList, readOutgoing, readOutgoingPage, readOutgoingWithAttention, readTemplateCatalog, validTemplates } from './protocol.js';
import type { ConversationList, ConversationPage, Cursor, Outgoing, OutgoingMessage, OutgoingCursor, OutgoingPage, ChatTemplate, TemplateCatalog } from './protocol.js';
import type { Attachment, IncomingPhotoRef } from './protocol.js';
import type { Attention, ChatReadState, SeenMessage } from './protocol.js';
import { incomingPhotoContent, incomingPhotoKey, incomingPhotoPath, mediaCommand, photoContent, PhotoError, photoHash, photoLimit, photoPath, photoStatus, photoWrite } from './attachments.js';

type Lease = Readonly<object>;
type Pending = Readonly<{ commandId: string; text: string; phase: 'sending' | 'unknown' }>;
type Intent = { command: Command; body: string; text: string; phase: Pending['phase']; requested: boolean; edit: number; attachments: readonly Attachment[] };
type PhotoSelection = { phase: 'invalid'; issue: null } | { blob: Blob; phase: 'selected' | 'attaching' | 'unknown' | 'error'; step: 'prepare' | 'upload' | 'verify' | 'link' | 'linked';
  prepare: Command | null; link: Command | null; hash: string | null; issue: string | null };
type Preview = Readonly<{ phase: 'loading' | 'ready' | 'unavailable'; src: string | null }>;
type ProjectedOutgoing = Omit<OutgoingMessage, 'createdAt'> & Readonly<{ createdAt: number | null }>;
type Viewport = Readonly<{ sequence: number; offset: number }>;
type SentViewport = Readonly<{ messageId: string; offset: number }>;
type HistoryCursor = Cursor & Readonly<{inclusive?: true}>;
type HistoryPage = { cursor: HistoryCursor | null; page: ConversationPage };
type SeenPhase = 'idle' | 'loading' | 'sending' | 'unknown' | 'conflict' | 'error';
type CommandIntent = Readonly<{ command: Command; body: string }>;
type AttentionAction = 'takeover' | 'no_reply' | 'spam' | 'restore';
type AttentionPhase = 'idle' | 'sending' | 'refresh' | 'unknown' | 'rejected';
function attentionOf(page: ConversationPage | null): Attention | null {
  if (!page || !('attentionVersion' in page) || typeof page.attentionVersion !== 'number' ||
    !Number.isSafeInteger(page.attentionVersion) || page.attentionVersion < 0 ||
    !('responsibleStaffId' in page) || !(page.responsibleStaffId === null || isUuid(page.responsibleStaffId)) ||
    !('spam' in page) || typeof page.spam !== 'boolean' || typeof page.needsReply !== 'boolean') return null;
  return { attentionVersion: page.attentionVersion, responsibleStaffId: page.responsibleStaffId, spam: page.spam, needsReply: page.needsReply };
}
const seenKey = (item: SeenMessage) => item.sequence + ':' + item.revision;
type SentCursor = OutgoingCursor & Readonly<{ inclusive?: true }>;
type SentPage = { page: OutgoingPage };
type Templates = { canManage: boolean; phase: 'idle' | 'loading' | 'ready' | 'error'; catalog: TemplateCatalog | null;
  draft: readonly ChatTemplate[] | null; prepared: boolean; writePhase: 'idle' | 'sending' | 'unknown' | 'conflict'; issue: string | null };
const emptyTemplates = (): Templates => ({ canManage: false, phase: 'idle', catalog: null, draft: null, prepared: false, writePhase: 'idle', issue: null });
type Entry = { draft: string; edit: number; pending: Intent | null; outgoing: Map<string, ProjectedOutgoing>; issue: string | null;
  attentionPhase: AttentionPhase; attentionIntent: CommandIntent | null;
  customerId: string | null;
  photo: PhotoSelection | null; attachments: readonly Attachment[]; previews: Map<string, Preview>; reference: ReferencePicker | null;
  pages: HistoryPage[]; previous: (HistoryCursor | null)[]; viewport: Viewport | null;
  restoreCursor: HistoryCursor | null; viewportCursor: HistoryCursor | null;
  readState: ChatReadState | null; seenPhase: SeenPhase; seenIntent: CommandIntent | null; observed: Map<number, SeenMessage>; confirmed: Set<string>;
  sentPages: SentPage[]; sentLater: SentCursor[]; sentViewport: SentViewport | null; sentRestore: SentCursor | null;
  sentPhase: 'idle' | 'loading' | 'ready' | 'error'; sentView: number; missingOrderPeriod: number | null };
type Snapshot = Readonly<{ phase: 'inactive' | 'ready' | 'denied' | 'disposed'; canReply: boolean; canAttach: boolean; canReference: boolean; reference: ReferencePicker | null; templates: Readonly<Templates>;
  spamFolder: boolean; attention: Attention | null; attentionPhase: AttentionPhase; canDismissAttention: boolean;
  photo: Readonly<{ phase: PhotoSelection['phase']; issue: string | null }> | null; attachments: readonly Attachment[]; previews: Readonly<Record<string, Preview>>;
  listPhase: 'idle' | 'loading' | 'ready' | 'error'; list: ConversationList | null; after: string | null;
  selectedId: string | null; detailPhase: 'idle' | 'loading' | 'ready' | 'error'; detail: ConversationPage | null;
  draft: string; pending: Pending | null; localOutgoing: readonly ProjectedOutgoing[]; issue: string | null; statusBusy: string | null; canCheckStatus: boolean;
  viewport: Viewport | null; hasEarlier: boolean; canLoadEarlier: boolean; canLoadLater: boolean;
  readState: ChatReadState | null; seenPhase: SeenPhase; incomingView: number;
  outgoingViewport: SentViewport | null; outgoingPhase: Entry['sentPhase']; outgoingHasLater: boolean; canEarlierOutgoing: boolean; canLaterOutgoing: boolean; outgoingView: number;
  missingOrderPeriod: number | null }>;
const hidden = (phase: Snapshot['phase']): Snapshot => frozen({ phase, canReply: false, canAttach: false, canReference: false, reference: null, photo: null, attachments: [], previews: {}, templates: emptyTemplates(), listPhase: 'idle', list: null, after: null,
  spamFolder: false, attention: null, attentionPhase: 'idle', canDismissAttention: false,
  selectedId: null, detailPhase: 'idle', detail: null, draft: '', pending: null, localOutgoing: [], issue: null, statusBusy: null, canCheckStatus: false,
  viewport: null, hasEarlier: false, canLoadEarlier: false, canLoadLater: false, readState: null, seenPhase: 'idle', incomingView: 0,
  outgoingViewport: null, outgoingPhase: 'idle', outgoingHasLater: false, canEarlierOutgoing: false, canLaterOutgoing: false, outgoingView: 0,
  missingOrderPeriod: null });
const inactive = hidden('inactive');
export { inactive as inactiveChatSnapshot };

function newerStatus(known: Outgoing, incoming: Outgoing): Outgoing {
  if (known.version !== incoming.version) return incoming.version > known.version ? incoming : known;
  if (known.jobId !== incoming.jobId) throw Error('INCONSISTENT_CHAT_JOB');
  // Same-job accepted is final; unknown/failed never reopen the job as queued. A later explicit
  // decision is a HIGHER business version, handled above. These are existing producer transitions,
  // not a new send/retry gate. A real accepted receipt may resolve the same job's unknown state.
  for (const state of ['accepted', 'unknown', 'failed'] as const) {
    if (known.state === state) return known;
    if (incoming.state === state) return incoming;
  }
  if (known.attempt !== incoming.attempt) return incoming.attempt > known.attempt ? incoming : known;
  const phase = ['queued', 'leased', 'sending', 'retry_wait'];
  return phase.indexOf(incoming.phase) > phase.indexOf(known.phase) ? incoming : known;
}

// One memory-only owner per complete verified account/point/assignment scope. Workspace, never the
// page, activates/suspends/disposes it. Nothing here subscribes to online, retries, storage or timers.
export class ChatSession {
  readonly actions;
  #active = false;
  #terminal: 'denied' | 'disposed' | null = null;
  #revision: number | null = null;
  #lease: Lease | null = null;
  #canReply = false;
  #mediaRead = false;
  #mediaWrite = false;
  #canReference = false;
  #templates = emptyTemplates();
  #templateBase: TemplateCatalog | null = null;
  #templateEdit = 0;
  #templateIntent: { command: Command; body: string; edit: number } | null = null;
  #templateRead: AbortController | null = null;
  #entries = new Map<string, Entry>();
  #selectedId: string | null = null;
  #list: ConversationList | null = null;
  #spamFolder = false;
  #listPhase: Snapshot['listPhase'] = 'idle';
  #after: string | null = null;
  #detail: ConversationPage | null = null;
  #detailPhase: Snapshot['detailPhase'] = 'idle';
  #cursor: HistoryCursor | null = null;
  #incomingView = 0;
  #attentionObserved = new Set<string>();
  #seenController: AbortController | null = null;
  #read: AbortController | null = null;
  #readEpoch = 0;
  #writes = new Set<AbortController>();
  #statusBusy: string | null = null;
  #listeners = new Set<() => void>();
  #snapshot: Snapshot = hidden('inactive');
  constructor(private readonly denied: () => void,
    private readonly request: typeof fetch = (input, init) => globalThis.fetch(input, init),
    private readonly scopeRevision: () => number | null = () => 0,
    private readonly pendingPhotoReferences = new Map<string, ReferencePicker>()) {
    const owner = this;
    this.actions = Object.freeze({ get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; }, subscribe: this.subscribe,
      list: (lease: Lease | null, after: string | null = null) => this.list(lease, after),
      openFolder: (spam: boolean, lease: Lease | null) => this.openFolder(spam, lease),
      actAttention: (action: AttentionAction, lease: Lease | null) => this.actAttention(action, lease),
      retryAttention: (lease: Lease | null) => this.retryAttention(lease),
      open: (id: string, lease: Lease | null) => this.open(id, lease), close: (lease: Lease | null) => this.close(lease),
      refresh: (lease: Lease | null) => this.refresh(lease), next: (lease: Lease | null) => this.next(lease),
      previous: (lease: Lease | null) => this.previous(lease),
      rememberViewport: (viewport: Viewport, lease: Lease | null) => this.rememberViewport(viewport, lease),
      observeIncoming: (id: string, seen: readonly SeenMessage[], lease: Lease | null, view?: number) => this.observeIncoming(id, seen, lease, view),
      retrySeen: (lease: Lease | null) => this.retrySeen(lease), firstUnread: (lease: Lease | null) => this.firstUnread(lease),
      showOrderPeriod: (id: string, order: number, incoming: Cursor | null, outgoing: OutgoingCursor | null, lease: Lease | null) =>
        this.showOrderPeriod(id, order, incoming, outgoing, lease),
      earlierOutgoing: (lease: Lease | null) => this.earlierOutgoing(lease), laterOutgoing: (lease: Lease | null) => this.laterOutgoing(lease),
      latestOutgoing: (lease: Lease | null) => this.latestOutgoing(lease),
      rememberOutgoingViewport: (viewport: SentViewport, lease: Lease | null) => this.rememberOutgoingViewport(viewport, lease),
      change: (value: string, lease: Lease | null) => this.change(value, lease), send: (lease: Lease | null) => this.send(lease),
      restoreFailed: (id: string, lease: Lease | null) => this.restoreFailed(id, lease),
      choosePhoto: (file: Blob, lease: Lease | null) => this.choosePhoto(file, lease), attachPhoto: (lease: Lease | null) => this.attachPhoto(lease),
      removePhoto: (id: string | null, lease: Lease | null) => this.removePhoto(id, lease),
      showPhoto: (id: string, lease: Lease | null) => this.showPhoto(id, lease), photoUnavailable: (id: string, lease: Lease | null) => this.photoUnavailable(id, lease),
      showIncomingPhoto: (ref: IncomingPhotoRef, lease: Lease | null) => this.showIncomingPhoto(ref, lease),
      openReference: (ref: IncomingPhotoRef, lease: Lease | null) => this.openReference(ref, lease),
      moreReferenceOrders: (lease: Lease | null) => this.moreReferenceOrders(lease),
      selectReferenceOrder: (id: string, lease: Lease | null) => this.selectReferenceOrder(id, lease),
      selectReferenceLine: (id: string, lease: Lease | null) => this.selectReferenceLine(id, lease),
      newReferenceLine: (lease: Lease | null) => this.newReferenceLine(lease),
      submitReference: (lease: Lease | null) => this.submitReference(lease),
      closeReference: (lease: Lease | null) => this.closeReference(lease),
      loadTemplates: (lease: Lease | null) => this.loadTemplates(lease), insertTemplate: (id: string, lease: Lease | null) => this.insertTemplate(id, lease),
      editTemplates: (lease: Lease | null) => this.editTemplates(lease), cancelTemplates: (lease: Lease | null) => this.cancelTemplates(lease),
      addTemplate: (lease: Lease | null) => this.addTemplate(lease), removeTemplate: (id: string, lease: Lease | null) => this.removeTemplate(id, lease),
      changeTemplate: (id: string, field: 'title' | 'text', value: string, lease: Lease | null) => this.changeTemplate(id, field, value, lease),
      prepareTemplates: (lease: Lease | null) => this.prepareTemplates(lease), saveTemplates: (lease: Lease | null) => this.saveTemplates(lease),
      retryTemplates: (lease: Lease | null) => this.retryTemplates(lease), rebaseTemplates: (lease: Lease | null) => this.rebaseTemplates(lease),
      retry: (lease: Lease | null) => this.retry(lease), checkStatus: (id: string, lease: Lease | null) => this.checkStatus(id, lease) });
  }
  #live(): boolean { return this.#active && this.#revision !== null && this.#revision === this.scopeRevision() && !this.#terminal; }
  #valid(lease: Lease | null): lease is Lease { return this.#live() && lease !== null && lease === this.#lease; }
  get lease(): Lease | null { return this.#live() ? this.#lease : null; }
  get snapshot(): Snapshot { return this.#active && !this.#live() ? inactive : this.#snapshot; }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #entry(id: string): Entry {
    let entry = this.#entries.get(id);
    if (!entry) { entry = { draft: '', edit: 0, pending: null, outgoing: new Map(), issue: null, photo: null, attachments: [], previews: new Map(), reference: null,
      attentionPhase: 'idle', attentionIntent: null, customerId: null,
      pages: [], previous: [], viewport: null, restoreCursor: null, viewportCursor: null,
      readState: null, seenPhase: 'idle', seenIntent: null, observed: new Map(), confirmed: new Set(),
      sentPages: [], sentLater: [], sentViewport: null, sentRestore: null, sentPhase: 'idle', sentView: 0,
      missingOrderPeriod: null }; this.#entries.set(id, entry); }
    const pending = this.#canReference && entry.customerId !== null && this.pendingPhotoReferences.get(id + ':' + entry.customerId);
    if (!entry.reference && pending) entry.reference = {...pending};
    return entry;
  }
  #mergeOutgoing(entry: Entry, messages: readonly ProjectedOutgoing[]): void {
    const cache = new Map(entry.outgoing);
    for (const message of messages) {
      const known = cache.get(message.messageId);
      if (known && (known.text !== message.text || known.status.identityId !== message.status.identityId ||
        known.authorStaffId && message.authorStaffId && known.authorStaffId !== message.authorStaffId ||
        known.createdAt !== null && message.createdAt !== null && known.createdAt !== message.createdAt)) throw Error('INCONSISTENT_CHAT_MESSAGE');
      if (known?.attachments && message.attachments && (known.attachments.length !== message.attachments.length ||
        known.attachments.some((a, n) => a.id !== message.attachments![n]!.id || a.version !== message.attachments![n]!.version || a.hash !== message.attachments![n]!.hash))) throw Error('INCONSISTENT_CHAT_ATTACHMENTS');
      cache.set(message.messageId, known ? frozen({ ...known, ...message, createdAt: known.createdAt ?? message.createdAt,
        status: newerStatus(known.status, message.status) }) : frozen(message));
    }
    entry.outgoing = cache;
  }
  #publish(): void {
    const e = this.#selectedId ? this.#entry(this.#selectedId) : null, p = e?.pending;
    const photo = e?.photo;
    const sent = e?.sentPages.length ? e.sentPages.flatMap(p => p.page.outgoing) : this.#detail?.outgoing ?? [];
    const detail = this.#detail && e ? frozen({ ...this.#detail, outgoing: sent.map(m => {
      const known = e.outgoing.get(m.messageId);
      return frozen({ ...m, ...(known?.authorStaffId ? { authorStaffId: known.authorStaffId } : {}),
        attachments: this.#mediaRead ? m.attachments : null, status: known?.status ?? m.status });
    }), outgoingHasMore: e.sentPages[0]?.page.hasMore ?? this.#detail.outgoingHasMore }) : this.#detail;
    const attention = this.#detailPhase === 'ready' && detail?.id === this.#selectedId ? attentionOf(detail) : null;
    const canReference = this.#canReference && detail?.customerId != null && this.#detailPhase === 'ready';
    // Only receipts from this tab lack a server timestamp. History rows come from the verified page.
    const localOutgoing = [...(e?.outgoing.values() ?? [])].filter(m => m.createdAt === null);
    this.#snapshot = this.#live() ? frozen({ phase: 'ready', canReply: this.#canReply,
      spamFolder: this.#spamFolder, attention, attentionPhase: e?.attentionPhase ?? 'idle',
      canDismissAttention: !!e && this.#canReply && attention?.needsReply === true && !attention.spam &&
        e.attentionPhase === 'idle' && e.seenPhase === 'idle' && this.#attentionPairs(e).length > 0,
      canReference, reference: canReference && e?.reference ? structuredClone(e.reference) : null,
      canAttach: this.#canReply && this.#mediaRead && this.#mediaWrite && detail?.mediaSupported === true && this.#detailPhase === 'ready',
      photo: photo && (this.#mediaRead || photo.phase === 'invalid') ? { phase: photo.phase, issue: photo.issue } : null,
      attachments: this.#mediaRead ? e?.attachments ?? [] : [],
      previews: this.#mediaRead ? Object.fromEntries(e?.previews ?? []) : {},
      templates: structuredClone(this.#templates), listPhase: this.#listPhase, list: this.#list,
      after: this.#after, selectedId: this.#selectedId, detailPhase: this.#detailPhase, detail,
      draft: e?.draft ?? '', pending: p ? { commandId: p.command.commandId, text: p.text, phase: p.phase } : null,
      localOutgoing: localOutgoing.map(m => this.#mediaRead ? m : frozen({ ...m, attachments: null })), issue: e?.issue ?? null, statusBusy: this.#statusBusy, canCheckStatus: this.#canCheckStatus,
      viewport: e?.viewport ?? null, hasEarlier: (e?.previous.length ?? 0) > 0 || e?.pages[0]?.cursor?.inclusive === true,
      readState: e?.readState ?? null, seenPhase: e?.seenPhase ?? 'idle', incomingView: this.#incomingView,
      canLoadEarlier: e ? this.#canShift(e, 'earlier') : false, canLoadLater: e ? this.#canShift(e, 'later') : false,
      outgoingViewport: e?.sentViewport ?? null, outgoingPhase: e?.sentPhase ?? 'idle', outgoingHasLater: Boolean(e?.sentLater.length),
      canEarlierOutgoing: e ? this.#canShiftSent(e, 'earlier') : false, canLaterOutgoing: e ? this.#canShiftSent(e, 'later') : false, outgoingView: e?.sentView ?? 0,
      missingOrderPeriod: e?.missingOrderPeriod ?? null }) : hidden(this.#terminal ?? 'inactive');
    for (const listener of this.#listeners) listener();
  }
  activate(permissions: readonly string[]): void {
    if (this.#terminal) return;
    if (!['section.chat', 'chat.read'].every(p => permissions.includes(p))) { this.dispose(); return; }
    const revision = this.scopeRevision(); if (revision === null) return;
    if (this.#live() && this.#revision === revision) return;
    if (this.#active) this.suspend();
    if (this.#terminal || this.scopeRevision() !== revision) return;
    this.#revision = revision; this.#lease = Object.freeze({}); this.#canReply = permissions.includes('chat.reply');
    this.#canReference = ['section.orders','orders.read','orders.write','media.read','media.write'].every(p => permissions.includes(p));
    if (!this.#canReference) for (const entry of this.#entries.values()) entry.reference = null;
    this.#mediaRead = permissions.includes('media.read'); this.#mediaWrite = permissions.includes('media.write');
    this.#templates.canManage = ['section.access', 'access.manage'].every(p => permissions.includes(p)); this.#active = true; this.#publish();
  }
  #cancelRead(): void {
    this.#readEpoch++; this.#read?.abort(); this.#read = null; this.#statusBusy = null;
    if (this.#listPhase === 'loading') this.#listPhase = 'error';
    if (this.#detailPhase === 'loading') this.#detailPhase = 'error';
    if (this.#selectedId) { const e = this.#entry(this.#selectedId); if (e.sentPhase === 'loading') e.sentPhase = 'error'; }
  }
  suspend(): void {
    if (this.#terminal) return;
    this.#cancelSeen();
    this.#resetAttentionView();
    this.#active = false; this.#lease = null; this.#cancelRead();
    this.#templateRead?.abort(); this.#templateRead = null;
    this.#templates.catalog = null; this.#templates.phase = 'idle';
    if (this.#templates.writePhase === 'sending') this.#templates.writePhase = 'unknown';
    for (const request of this.#writes) request.abort(); this.#writes.clear();
    for (const e of this.#entries.values()) if (e.pending?.phase === 'sending') {
      if (e.pending.requested) e.pending.phase = 'unknown';
      else e.pending = null;
    }
    // Previously read content is not a fresh verified projection after returning. Retain raw/intent,
    // not stale history. The user explicitly reopens/refreshes; no request is triggered by resume.
    this.#list = null; this.#detail = null; this.#listPhase = 'idle'; this.#detailPhase = 'idle';
    for (const e of this.#entries.values()) {
      if (e.attentionPhase === 'sending') e.attentionPhase = 'unknown';
      e.previews.clear();
      if (e.reference?.phase === 'sending') e.reference.phase = 'unknown';
      if (e.reference?.phase !== 'unknown') e.reference = null;
      if (e.photo?.phase === 'attaching') e.photo.phase = 'unknown';
      const index = e.pages.findIndex(p => JSON.stringify(p.cursor) === JSON.stringify(e.restoreCursor));
      if (index > 0) e.previous.push(...e.pages.slice(0, index).map(p => p.cursor));
      e.pages = [];
      this.#clearSentPages(e); e.sentPhase = 'idle';
    }
    this.#publish();
  }
  #erase(phase: 'denied' | 'disposed'): void {
    this.#cancelSeen();
    this.#resetAttentionView();
    this.#terminal = phase; this.#active = false; this.#lease = null; this.#cancelRead();
    this.#templateRead?.abort(); this.#templateRead = null;
    this.#templates = emptyTemplates(); this.#templateBase = null; this.#templateIntent = null;
    for (const request of this.#writes) request.abort(); this.#writes.clear();
    this.#entries.clear(); this.#selectedId = null; this.#list = null; this.#detail = null; this.#canReply = false; this.#publish();
  }
  dispose(): void { try { if (this.#terminal !== 'disposed') this.#erase('disposed'); } finally { this.#listeners.clear(); } }
  #deny(): void { if (!this.#terminal) { try { this.#erase('denied'); } finally { this.denied(); } } }
  async #get(url: string, lease: Lease, accept: (input: unknown) => void, reject: () => void): Promise<void> {
    const epoch = this.#readEpoch, controller = this.#read = new AbortController();
    const live = () => this.#valid(lease) && epoch === this.#readEpoch && this.#read === controller;
    this.#publish(); if (!live()) { controller.abort(); if (this.#read === controller) this.#read = null; return; }
    try {
      const response = await this.request(url, { method: 'GET', credentials: 'same-origin', cache: 'no-store',
        signal: requestSignal(controller.signal, 10000) });
      if (!live()) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      if (response.status !== 200) throw Error('CHAT_READ_UNAVAILABLE');
      const input: unknown = await response.json(); if (!live()) return;
      accept(input);
    } catch { if (live()) reject(); }
    finally { if (this.#read === controller) { this.#read = null; this.#statusBusy = null; } }
    if (live()) this.#publish();
    else if (this.#valid(lease) && epoch === this.#readEpoch) this.#publish();
  }
  async list(lease: Lease | null, after: string | null = null): Promise<void> {
    if (!this.#valid(lease) || this.#listPhase === 'loading' || after !== null && !isUuid(after)) return;
    this.#cancelRead(); this.#listPhase = 'loading'; this.#list = null; this.#after = after;
    const query = new URLSearchParams();
    if (after) query.set('after', after);
    if (this.#spamFolder) query.set('spam', '1');
    await this.#get('/ui/chats/conversations' + (query.size ? '?' + query : ''), lease,
      input => { this.#list = readList(input); this.#listPhase = 'ready'; }, () => { this.#listPhase = 'error'; });
  }
  async openFolder(spam: boolean, lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || typeof spam !== 'boolean' || spam === this.#spamFolder) return;
    this.#spamFolder = spam;
    this.close(lease);
    await this.list(lease);
  }
  #removeOutsideFolder(id: string, spam: boolean): void {
    const list = this.#list;
    if (!list || this.#spamFolder === spam || !list.conversations.some(row => row.id === id)) return;
    this.#list = frozen({ ...list, conversations: list.conversations.filter(row => row.id !== id) });
  }
  #resetAttentionView(): void {
    this.#incomingView++;
    this.#attentionObserved.clear();
  }
  async open(id: string, lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !isUuid(id)) return;
    this.#cancelSeen();
    this.#resetAttentionView();
    this.#cancelRead();
    this.#selectedId = id; this.#cursor = this.#entry(id).restoreCursor; await this.#load(lease);
  }
  close(lease: Lease | null): void { if (this.#valid(lease)) { this.#cancelSeen(); this.#resetAttentionView(); this.#cancelRead(); this.#selectedId = null; this.#detail = null; this.#detailPhase = 'idle'; this.#publish(); } }
  async refresh(lease: Lease | null): Promise<void> {
    if (this.#valid(lease) && this.#selectedId && this.#detailPhase !== 'loading') {
      this.#cursor = this.#entry(this.#selectedId).restoreCursor; await this.#load(lease);
    }
  }
  #attentionPairs(entry: Entry): readonly SeenMessage[] {
    return (this.#detail?.messages ?? []).filter(message => {
      const key = seenKey(message);
      return message.state !== 'deleted' && entry.confirmed.has(key) && this.#attentionObserved.has(key);
    }).sort((a, b) => a.sequence - b.sequence).slice(0, 100).map(({ sequence, revision }) => ({ sequence, revision }));
  }
  async actAttention(action: AttentionAction, lease: Lease | null): Promise<void> {
    const id = this.#selectedId, detail = this.#detail, attention = this.snapshot.attention;
    if (!this.#valid(lease) || !id || !detail || !attention || !this.#canReply ||
      !['takeover', 'no_reply', 'spam', 'restore'].includes(action) || attention.spam !== (action === 'restore')) return;
    const entry = this.#entry(id);
    if (entry.attentionPhase !== 'idle' || action === 'no_reply' && !this.snapshot.canDismissAttention) return;
    const command: Command = frozen({ schemaVersion: 1, commandId: crypto.randomUUID(), type: 'chat.attention.act', objectId: id,
      expectedVersion: attention.attentionVersion,
      payload: action === 'no_reply' ? { action, confirm: true, seen: this.#attentionPairs(entry) } : { action, confirm: true } });
    entry.attentionIntent = { command, body: JSON.stringify(command) };
    await this.#sendAttention(id, detail, entry, lease, false);
  }
  async retryAttention(lease: Lease | null): Promise<void> {
    const id = this.#selectedId, detail = this.#detail;
    if (!this.#valid(lease) || !id || !detail || !this.snapshot.attention || !this.#canReply) return;
    const entry = this.#entry(id);
    if (entry.attentionPhase === 'unknown') await this.#sendAttention(id, detail, entry, lease, true);
  }
  async #sendAttention(id: string, detail: ConversationPage, entry: Entry, lease: Lease, replay: boolean): Promise<void> {
    const intent = entry.attentionIntent;
    if (!intent) return;
    const { command, body } = intent;
    const { action } = command.payload;
    const controller = new AbortController();
    const view = this.#incomingView;
    const detailForView = () => this.#selectedId === id && this.#incomingView === view && this.#detailPhase === 'ready' &&
      this.#detail?.messages === detail.messages ? this.#detail : null;
    const live = () => this.#valid(lease) && this.#canReply && this.#writes.has(controller) &&
      this.#entries.get(id) === entry && entry.attentionIntent === intent;
    entry.attentionPhase = 'sending';
    this.#writes.add(controller);
    let requested = false;
    try {
      this.#publish();
      if (!live()) return;
      if (!detailForView()) return;
      const signal = requestSignal(controller.signal, 10000);
      requested = true;
      const response = await this.request(`/ui/chats/conversations/${id}/attention`, { method: 'POST', credentials: 'same-origin',
        cache: 'no-store', headers: { 'content-type': 'application/json' }, body, signal });
      if (!live()) return;
      if (response.status === 401 || response.status === 403 && detailForView()) { this.#deny(); return; }
      if (response.status === 403) {
        entry.attentionIntent = null;
        entry.attentionPhase = 'refresh';
        return;
      }
      const input: unknown = await response.json();
      if (!live()) return;
      if (response.status === 400 && exact(input, ['error']) && input.error === 'VALIDATION_ERROR') {
        entry.attentionIntent = null;
        entry.attentionPhase = 'rejected';
        return;
      }
      if (![200, 409].includes(response.status) || !exact(input, ['commandId', 'objectId', 'version', 'outcome', 'data']) ||
        input.commandId !== command.commandId || input.objectId !== id || typeof input.version !== 'number' || !Number.isSafeInteger(input.version) ||
        !exact(input.data, ['needsReply', 'responsibleStaffId', 'spam']) || typeof input.data.needsReply !== 'boolean' || typeof input.data.spam !== 'boolean' ||
        !(input.data.responsibleStaffId === null || isUuid(input.data.responsibleStaffId))) throw Error('INVALID_ATTENTION_RECEIPT');
      if (response.status === 409 && input.outcome === 'version_conflict' && input.version > command.expectedVersion) {
        entry.attentionIntent = null;
        entry.attentionPhase = 'refresh';
        return;
      }
      if (response.status !== 200 || input.outcome !== 'applied' || input.version !== command.expectedVersion + 1 ||
        input.data.spam !== (action === 'spam')) throw Error('INVALID_ATTENTION_RECEIPT');
      entry.attentionIntent = null;
      const current = detailForView(), attention = attentionOf(current);
      if (!replay && current && attention) {
        if (input.version > attention.attentionVersion) this.#detail = frozen({ ...current, ...input.data, attentionVersion: input.version });
        entry.attentionPhase = 'idle';
      } else entry.attentionPhase = 'refresh';
      // The list can already reflect a newer conversation state after the history was refreshed.
      const selected = this.#detailPhase === 'ready' && this.#selectedId === id && this.#detail?.id === id ? attentionOf(this.#detail) : null;
      const spam = selected && selected.attentionVersion >= input.version ? selected.spam : input.data.spam;
      if (!replay && (action === 'spam' || action === 'restore')) this.#removeOutsideFolder(id, spam);
    } catch { /* The same command remains recoverable below. */ }
    finally {
      if (live() && entry.attentionPhase === 'sending') {
        if (replay || requested) entry.attentionPhase = 'unknown';
        else { entry.attentionIntent = null; entry.attentionPhase = 'idle'; }
      }
      this.#writes.delete(controller);
      if (this.#valid(lease)) this.#publish();
    }
  }
  async next(lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || this.#detailPhase !== 'ready' || !this.#detail?.next) return;
    if (!this.#canShift(this.#entry(this.#selectedId!), 'later')) return;
    this.#cursor = this.#detail.next; await this.#load(lease, 'later');
  }
  async previous(lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#selectedId || this.#detailPhase !== 'ready') return;
    const entry = this.#entry(this.#selectedId);
    if (!entry.previous.length) {
      if (!entry.pages[0]?.cursor?.inclusive) return;
      // An inclusive jump has no adjacent earlier page. Restart the verified history rather
      // than prepending an overlapping first page and duplicating the unread target.
      entry.pages = []; entry.viewport = null; entry.restoreCursor = null; entry.viewportCursor = null; this.#cursor = null; this.#resetAttentionView();
      await this.#load(lease); return;
    }
    if (!this.#canShift(entry, 'earlier')) return;
    this.#cursor = entry.previous.at(-1)!; await this.#load(lease, 'earlier');
  }
  #canShift(entry: Entry, direction: 'earlier' | 'later'): boolean {
    if (direction === 'earlier' && !entry.previous.length && entry.pages[0]?.cursor?.inclusive) return true;
    const candidate = direction === 'later' ? entry.pages[0] : entry.pages.at(-1);
    return entry.pages.length < 3 || !entry.viewport || !candidate?.page.messages.some(m => m.sequence === entry.viewport!.sequence);
  }
  rememberViewport(viewport: Viewport, lease: Lease | null): void {
    if (!this.#valid(lease) || !this.#selectedId || !Number.isSafeInteger(viewport.sequence) || viewport.sequence < 1 ||
      !Number.isFinite(viewport.offset) || Math.abs(viewport.offset) > 1000000) return;
    const entry = this.#entry(this.#selectedId), page = entry.pages.find(p => p.page.messages.some(m => m.sequence === viewport.sequence));
    const message = page?.page.messages.find(m => m.sequence === viewport.sequence);
    if (!page || !message) return;
    if (entry.viewport?.sequence === viewport.sequence && entry.viewport.offset === viewport.offset) return;
    entry.viewport = frozen({ ...viewport }); entry.restoreCursor = page.cursor;
    entry.viewportCursor = frozen({ position: message.position, sequence: message.sequence, inclusive: true });
    this.#publish();
  }
  #canShiftSent(entry: Entry, direction: 'earlier' | 'later'): boolean {
    const candidate = direction === 'later' ? entry.sentPages[0] : entry.sentPages.at(-1);
    return entry.sentPages.length < 3 || !entry.sentViewport || !candidate?.page.outgoing.some(m => m.messageId === entry.sentViewport!.messageId);
  }
  #clearSentPages(entry: Entry): void {
    const index = entry.sentViewport ? entry.sentPages.findIndex(p => p.page.outgoing.some(m => m.messageId === entry.sentViewport!.messageId)) : entry.sentPages.length - 1;
    if (index >= 0) entry.sentLater.push(...entry.sentPages.slice(index + 1).reverse().map(p => this.#sentCursor(p)));
    entry.sentPages = [];
  }
  #sentCursor(page: SentPage): SentCursor {
    const last = page.page.outgoing.at(-1)!;
    return frozen({ createdAt: last.createdAt, messageId: last.messageId, inclusive: true });
  }
  rememberOutgoingViewport(viewport: SentViewport, lease: Lease | null): void {
    if (!this.#valid(lease) || !this.#selectedId || !isUuid(viewport.messageId) || !Number.isFinite(viewport.offset) || Math.abs(viewport.offset) > 1000000) return;
    const e = this.#entry(this.#selectedId), page = e.sentPages.find(p => p.page.outgoing.some(m => m.messageId === viewport.messageId));
    if (!page || e.sentViewport?.messageId === viewport.messageId && e.sentViewport.offset === viewport.offset) return;
    e.sentViewport = frozen({ ...viewport }); e.sentRestore = this.#sentCursor(page); this.#publish();
  }
  async earlierOutgoing(lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#selectedId || this.#detailPhase !== 'ready') return;
    const e = this.#entry(this.#selectedId), cursor = e.sentPages[0]?.page.next;
    if (!cursor || e.sentPhase === 'loading' || !this.#canShiftSent(e, 'earlier')) return;
    await this.#loadSent(lease, cursor, 'earlier');
  }
  async laterOutgoing(lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#selectedId || this.#detailPhase !== 'ready') return;
    const e = this.#entry(this.#selectedId);
    if (!e.sentLater.length || e.sentPhase === 'loading' || !this.#canShiftSent(e, 'later')) return;
    await this.#loadSent(lease, e.sentLater.at(-1)!, 'later');
  }
  async latestOutgoing(lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#selectedId || this.#detailPhase !== 'ready' || this.#entry(this.#selectedId).sentPhase === 'loading') return;
    await this.#loadSent(lease, null, 'latest');
  }
  async #loadSent(lease: Lease, cursor: SentCursor | null, direction: 'earlier' | 'later' | 'restore' | 'latest'): Promise<boolean> {
    const id = this.#selectedId!, e = this.#entry(id); this.#cancelRead(); e.sentPhase = 'loading';
    const epoch = this.#readEpoch;
    const suffix = cursor ? `?beforeCreatedAt=${cursor.createdAt}&beforeMessageId=${cursor.messageId}` + (cursor.inclusive ? '&inclusive=1' : '') : '';
    await this.#get(`/ui/chats/conversations/${id}/outgoing${suffix}`, lease, input => {
      const page = readOutgoingPage(input, id), last = page.outgoing.at(-1);
      if (cursor && last && (last.createdAt > cursor.createdAt || last.createdAt === cursor.createdAt &&
          (last.messageId > cursor.messageId || last.messageId === cursor.messageId && !cursor.inclusive))) {
        throw Error('OUTGOING_CHAT_CURSOR_EXCEEDED');
      }
      this.#mergeOutgoing(e, page.outgoing);
      const item = { page };
      if (direction === 'latest') {
        // Refresh/reopen preserves the saved reading page. Only this explicit action leaves it
        // for the fresh tail; retain its anchor when the latest server page still contains it.
        const keepAnchor = e.sentViewport && page.outgoing.some(m => m.messageId === e.sentViewport!.messageId);
        e.sentPages = [item]; e.sentLater = [];
        if (!keepAnchor) { e.sentViewport = null; e.sentView++; }
        e.sentRestore = keepAnchor ? this.#sentCursor(item) : null;
      } else if (direction === 'earlier') {
        e.sentPages.unshift(item);
        if (e.sentPages.length > 3) e.sentLater.push(this.#sentCursor(e.sentPages.pop()!));
      } else if (direction === 'later') {
        e.sentLater.pop(); e.sentPages.push(item);
        if (e.sentPages.length > 3) e.sentPages.shift();
      } else e.sentPages = [item];
      e.sentPhase = 'ready';
    }, () => { e.sentPhase = 'error'; });
    return this.#valid(lease) && this.#selectedId === id && this.#readEpoch === epoch && this.snapshot.outgoingPhase === 'ready';
  }
  async #load(lease: Lease, direction: 'replace' | 'earlier' | 'later' = 'replace', anchorRetry: HistoryCursor | null = null): Promise<boolean> {
    const id = this.#selectedId!, entry = this.#entry(id); this.#cancelRead();
    const epoch = this.#readEpoch, anchor = direction === 'replace' ? entry.viewportCursor : null;
    if (direction === 'replace') {
      this.#detail = null;
      for (const key of entry.previews.keys()) if (key.startsWith('incoming:')) entry.previews.delete(key);
    }
    this.#detailPhase = 'loading';
    const cursor = this.#cursor, suffix = cursor ? `?position=${cursor.position}&sequence=${cursor.sequence}` + (cursor.inclusive ? '&inclusive=1' : '') : '';
    let displaced = false;
    await this.#get('/ui/chats/conversations/' + id + suffix, lease, input => {
      const page = readConversationPage(input); if (page.id !== id) throw Error('WRONG_CONVERSATION');
      if (cursor && page.messages.some(m => m.position < cursor.position || m.position === cursor.position && (cursor.inclusive ? m.sequence < cursor.sequence : m.sequence <= cursor.sequence))) throw Error('NON_ADVANCING_CHAT_CURSOR');
      if (anchor && !page.messages.some(m => m.sequence === anchor.sequence)) {
        if (anchorRetry) throw Error('CHAT_HISTORY_ANCHOR_MISSING');
        const next = page.next;
        if (next && (anchor.position > next.position || anchor.position === next.position && anchor.sequence > next.sequence)) {
          entry.pages = [];
          displaced = true; return;
        }
      }
      const sentPage = direction === 'replace' || !entry.sentPages.length ? readOutgoingPage({ outgoing: page.outgoing, hasMore: page.outgoingHasMore,
        next: page.outgoingHasMore ? { createdAt: page.outgoing[0]!.createdAt, messageId: page.outgoing[0]!.messageId } : null }, id) : null;
      this.#mergeOutgoing(entry, page.outgoing);
      if (sentPage) {
        this.#clearSentPages(entry);
        entry.sentPages = [{ page: sentPage }];
        entry.sentPhase = 'ready';
      }
      const item = { cursor, page };
      if (direction === 'later') {
        entry.pages.push(item);
        if (entry.pages.length > 3) entry.previous.push(entry.pages.shift()!.cursor);
      } else if (direction === 'earlier') {
        entry.previous.pop(); entry.pages.unshift(item);
        if (entry.pages.length > 3) entry.pages.pop();
      } else {
        // Only the freshly verified anchor page returns after a recheck or explicit refresh.
        // Cursor breadcrumbs have no message text. New reads revalidate edits/tombstones.
        if (anchorRetry) {
          entry.restoreCursor = anchorRetry;
          entry.previous = []; // The refreshed boundary invalidates earlier page cursors.
        } else {
          const index = entry.pages.findIndex(p => JSON.stringify(p.cursor) === JSON.stringify(cursor));
          if (index > 0) entry.previous.push(...entry.pages.slice(0, index).map(p => p.cursor));
        }
        entry.pages = [item];
      }
      const pages = entry.pages.map(p => p.page), last = pages.at(-1)!;
      if (entry.customerId !== page.customerId) entry.reference = null;
      entry.customerId = page.customerId;
      this.#detail = frozen({ ...page, messages: pages.flatMap(p => p.messages), hasMore: last.hasMore, next: last.next });
      if (page.spam !== undefined) this.#removeOutsideFolder(id, page.spam);
      const currentPairs = new Set(this.#detail.messages.map(m => m.sequence + ':' + m.revision));
      for (const key of entry.confirmed) if (!currentPairs.has(key)) entry.confirmed.delete(key);
      for (const key of this.#attentionObserved) if (!currentPairs.has(key)) this.#attentionObserved.delete(key);
      for (const [sequence, m] of entry.observed) if (!currentPairs.has(sequence + ':' + m.revision)) entry.observed.delete(sequence);
      for (const key of entry.previews.keys()) if (key.startsWith('incoming:') && !this.#detail.messages.some(m => m.media.some(a => a.photoRef && incomingPhotoKey(a.photoRef) === key))) entry.previews.delete(key);
      this.#detailPhase = 'ready';
      if (direction === 'replace' && entry.attentionIntent === null) entry.attentionPhase = 'idle';
    }, () => { this.#detailPhase = 'error'; });
    if (!this.#valid(lease) || epoch !== this.#readEpoch || this.#selectedId !== id) return false;
    if (displaced && anchor) {
      this.#cursor = anchor;
      return this.#load(lease, 'replace', anchor);
    }
    if (direction === 'replace' && entry.sentRestore && this.snapshot.detailPhase === 'ready') {
      await this.#loadSent(lease, entry.sentRestore, 'restore');
    }
    return this.#valid(lease) && this.#selectedId === id && this.snapshot.detailPhase === 'ready';
  }
  #cancelSeen(): void {
    this.#seenController?.abort(); this.#seenController = null;
    if (this.#selectedId) {
      const e = this.#entry(this.#selectedId);
      if (e.seenPhase === 'sending') e.seenPhase = 'unknown';
      else if (e.seenPhase === 'loading') e.seenPhase = 'error';
    }
  }
  async observeIncoming(id: string, seen: readonly SeenMessage[], lease: Lease | null, view?: number): Promise<void> {
    if (!this.#valid(lease) || id !== this.#selectedId || this.#detailPhase !== 'ready' || !Array.isArray(seen) || seen.length > 100 ||
      view !== undefined && view !== this.#incomingView) return;
    const e = this.#entry(id);
    let newlyObserved = false;
    for (const item of seen) {
      if (!exact(item, ['sequence', 'revision']) || typeof item.sequence !== 'number' || typeof item.revision !== 'number' || !this.#detail?.messages.some(m => m.sequence === item.sequence && m.revision === item.revision && m.state !== 'deleted')) continue;
      const key = seenKey({ sequence: item.sequence, revision: item.revision });
      if (view === this.#incomingView && !this.#attentionObserved.has(key)) {
        this.#attentionObserved.add(key);
        newlyObserved = true;
      }
      if (e.confirmed.has(key)) continue;
      e.observed.set(item.sequence, frozen({sequence:item.sequence,revision:item.revision}));
    }
    if (e.observed.size && e.seenPhase === 'idle' && !this.#seenController) await this.#flushSeen(id, e, lease);
    else if (newlyObserved) this.#publish();
  }
  async retrySeen(lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#selectedId || this.#detailPhase !== 'ready') return;
    const id = this.#selectedId, e = this.#entry(id);
    if (!['unknown', 'conflict', 'error'].includes(e.seenPhase) || this.#seenController) return;
    if (e.seenPhase === 'unknown' && e.seenIntent) await this.#flushSeen(id, e, lease, true);
    else if (await this.#fetchReadState(id, e, lease) && this.#valid(lease) && this.#selectedId === id) await this.#flushSeen(id, e, lease);
  }
  async #fetchReadState(id: string, e: Entry, lease: Lease): Promise<boolean> {
    const controller = this.#seenController = new AbortController(); e.seenPhase = 'loading';
    const live = () => this.#valid(lease) && this.#selectedId === id && this.#seenController === controller;
    try {
      this.#publish(); if (!live()) { controller.abort(); return false; }
      const response = await this.request(`/ui/chats/conversations/${id}/read-state`, {method:'GET',credentials:'same-origin',cache:'no-store',
        signal:requestSignal(controller.signal, 10000)});
      if (!live()) return false;
      if (response.status === 401 || response.status === 403) { this.#deny(); return false; }
      if (response.status !== 200) throw Error('READ_STATE_UNAVAILABLE');
      const input: unknown = await response.json(); if (!live()) return false;
      const state = readChatReadState(input);
      if (state.version < (e.readState?.version ?? 0)) throw Error('STALE_READ_STATE');
      e.readState = state; e.seenPhase = 'idle'; return true;
    } catch { if (live()) e.seenPhase = 'error'; return false; }
    finally { if (this.#seenController === controller) { this.#seenController = null; if (this.#valid(lease)) this.#publish(); } }
  }
  async #flushSeen(id: string, e: Entry, lease: Lease, replay = false): Promise<void> {
    if (!replay) {
      if (!e.observed.size || !e.readState && !await this.#fetchReadState(id, e, lease)) return;
      if (!this.#valid(lease) || this.#selectedId !== id || e.seenPhase !== 'idle' || this.#seenController) return;
      const seen = [...e.observed.values()].filter(item => this.#detail?.messages.some(m => m.sequence === item.sequence && m.revision === item.revision && m.state !== 'deleted')).slice(0,100);
      if (!seen.length) return;
      const command: Command = frozen({schemaVersion:1,commandId:crypto.randomUUID(),type:'chat.read.seen',objectId:id,
        expectedVersion:e.readState!.version,payload:{seen}});
      e.seenIntent = {command,body:JSON.stringify(command)};
    }
    const intent = e.seenIntent; if (!intent) return;
    const controller = this.#seenController = new AbortController(); e.seenPhase = 'sending';
    const live = () => this.#valid(lease) && this.#selectedId === id && this.#seenController === controller && e.seenIntent === intent;
    let applied = false, sent = false;
    try {
      this.#publish(); if (!live()) { controller.abort(); return; }
      sent = true;
      const response = await this.request(`/ui/chats/conversations/${id}/seen`, {method:'POST',credentials:'same-origin',cache:'no-store',
        headers:{'content-type':'application/json'},body:intent.body,signal:requestSignal(controller.signal, 10000)});
      if (!live()) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      const input: unknown = await response.json(); if (!live()) return;
      if (response.status === 400 && exact(input,['error']) && input.error === 'VALIDATION_ERROR') {
        e.seenIntent = null; e.seenPhase = 'error'; return;
      }
      const version = readSeenReceipt(input,intent.command,response.status);
      if (e.readState) e.readState = frozen({...e.readState,version:Math.max(version,e.readState.version)});
      e.seenIntent = null;
      if (response.status === 409) { e.seenPhase = 'conflict'; return; }
      for (const item of intent.command.payload.seen as readonly SeenMessage[]) {
        if (this.#detail?.messages.some(m => m.sequence === item.sequence && m.revision === item.revision)) e.confirmed.add(item.sequence+':'+item.revision);
        if (e.observed.get(item.sequence)?.revision === item.revision) e.observed.delete(item.sequence);
      }
      e.seenPhase = 'idle'; applied = true;
    } catch { if (live()) { e.seenPhase = sent ? 'unknown' : 'error'; if (!sent) e.seenIntent = null; } }
    finally { if (this.#seenController === controller) { this.#seenController = null; if (this.#valid(lease)) this.#publish(); } }
    // Receipts contain historical observations, never a current unread count. Refresh it and
    // drain only the already-observed queue; focus/online/remount do not retry unknown intents.
    if (applied && this.#valid(lease) && this.#selectedId === id && await this.#fetchReadState(id,e,lease) &&
      this.#valid(lease) && this.#selectedId === id && e.observed.size) await this.#flushSeen(id,e,lease);
  }
  async firstUnread(lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#selectedId || this.#detailPhase !== 'ready') return;
    const id = this.#selectedId, e = this.#entry(id);
    if (e.seenPhase !== 'idle' || this.#seenController || !await this.#fetchReadState(id,e,lease) || !this.#valid(lease) || this.#selectedId !== id) return;
    const target = e.readState?.firstUnread; if (!target) return;
    this.#cursor = frozen({...target,inclusive:true}); e.restoreCursor = this.#cursor; e.viewportCursor = this.#cursor;
    e.pages = []; e.previous = []; e.viewport = frozen({sequence:target.sequence,offset:0}); this.#resetAttentionView();
    await this.#load(lease);
  }
  async showOrderPeriod(id: string, order: number, incoming: Cursor | null, outgoing: OutgoingCursor | null, lease: Lease | null): Promise<boolean> {
    if (!this.#valid(lease) || this.#selectedId !== id || this.#detailPhase !== 'ready') return false;
    const entry = this.#entry(id);
    entry.missingOrderPeriod = incoming || outgoing ? null : order;
    if (!incoming && !outgoing) { this.#publish(); return true; }

    // Select a new period in the same conversation. Prior order anchors must not refill either direction.
    entry.sentRestore = null;
    entry.sentViewport = null;
    entry.sentLater = [];
    entry.sentView++;
    this.#cursor = incoming && frozen({ ...incoming, inclusive: true });
    entry.restoreCursor = this.#cursor;
    entry.viewportCursor = this.#cursor;
    entry.pages = [];
    entry.previous = [];
    entry.viewport = incoming && frozen({ sequence: incoming.sequence, offset: 0 });
    this.#resetAttentionView();
    if (!await this.#load(lease) || incoming && !this.snapshot.detail?.messages.some(message =>
      message.sequence === incoming.sequence && message.position === incoming.position && message.state !== 'deleted')) return false;
    if (!outgoing) return true;

    const cursor: SentCursor = frozen({ ...outgoing, inclusive: true });
    if (!await this.#loadSent(lease, cursor, 'restore') || !entry.sentPages.some(item => item.page.outgoing.some(message =>
      message.messageId === outgoing.messageId && message.createdAt === outgoing.createdAt))) return false;
    entry.sentRestore = cursor;
    entry.sentViewport = frozen({ messageId: outgoing.messageId, offset: 0 });
    this.#publish();
    return true;
  }
  change(value: string, lease: Lease | null): void {
    if (!this.#valid(lease) || !this.#canReply || !this.#selectedId || typeof value !== 'string' || value.length > 16000) return;
    const entry = this.#entry(this.#selectedId); entry.draft = value; entry.edit++; entry.issue = null; this.#publish();
  }
  restoreFailed(id: string, lease: Lease | null): void {
    if (!this.#valid(lease) || !this.#canReply || !this.#mediaRead || !this.#selectedId || this.#detailPhase !== 'ready') return;
    const entry = this.#entry(this.#selectedId), message = entry.outgoing.get(id);
    if (!message || message.status.identityId !== this.#selectedId || message.status.state !== 'failed' || message.status.phase !== 'dead_letter' ||
      message.attachments === null || entry.draft !== '' || entry.attachments.length || entry.photo || entry.pending ||
      message.attachments.length && !this.snapshot.canAttach) return;
    // Prepare a separate message only. Blocked jobs need a producer decision; unknown needs reconciliation.
    entry.draft = message.text; entry.attachments = frozen([...message.attachments]); entry.edit++; entry.issue = null;
    for (const attachment of entry.attachments) entry.previews.delete(attachment.id);
    this.#publish();
  }
  choosePhoto(file: Blob, lease: Lease | null): void {
    if (!this.#valid(lease) || !this.#selectedId || !this.snapshot.canAttach) return;
    const e = this.#entry(this.#selectedId);
    if (e.pending || e.photo?.phase === 'attaching' || e.photo?.phase === 'unknown' || e.attachments.length >= 16) return;
    try {
      const blob = Blob.prototype.slice.call(file, 0);
      if (blob.size < 12 || blob.size > photoLimit) throw Error('INVALID_PHOTO');
      e.photo = { blob, phase: 'selected', step: 'prepare', prepare: null, link: null, hash: null, issue: null };
    } catch {
      e.photo = { phase: 'invalid', issue: null };
    }
    this.#publish();
  }
  removePhoto(id: string | null, lease: Lease | null): void {
    if (!this.#valid(lease) || !this.#selectedId || !this.#canReply) return;
    const e = this.#entry(this.#selectedId); if (e.pending || e.photo?.phase === 'attaching' || e.photo?.phase === 'unknown') return;
    if (id === null) e.photo = null;
    else { e.attachments = e.attachments.filter(a => a.id !== id); e.previews.delete(id); }
    this.#publish();
  }
  async attachPhoto(lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#selectedId || !this.snapshot.canAttach) return;
    const id = this.#selectedId, e = this.#entry(id), p = e.photo;
    if (!p || p.phase === 'invalid' || p.phase === 'attaching' || e.pending || e.attachments.length >= 16) return;
    p.phase = 'attaching'; p.issue = null;
    const controller = new AbortController(); this.#writes.add(controller);
    const signal = requestSignal(controller.signal, 30000);
    const live = () => this.#valid(lease) && this.#writes.has(controller) && this.#entries.get(id) === e && e.photo === p;
    const check = () => { signal.throwIfAborted(); if (!live()) throw Error('STALE_PHOTO'); };
    try {
      this.#publish();
      check();
      if (!p.prepare) {
        const source = await p.blob.arrayBuffer(); check();
        const sourceHash = await photoHash(source, signal); check();
        p.prepare = mediaCommand('media.prepare', crypto.randomUUID(), { targetKind: 'chat-identity', targetId: id, sourceBytes: p.blob.size, sourceHash });
      }
      const mediaId = p.prepare.objectId;
      if (p.step === 'prepare') { await photoWrite(this.request, id, mediaId, p.prepare, null, signal); check(); p.step = 'upload'; }
      if (p.step === 'upload') { await photoWrite(this.request, id, mediaId, p.prepare, p.blob, signal); check(); p.step = 'verify'; }
      if (p.step === 'verify') {
        const status = await photoStatus(this.request, id, mediaId, signal); check();
        if (status.state !== 'ready') throw Error('WRONG_PHOTO_STATE');
        p.hash = await photoContent(this.request, id, mediaId, signal); check();
        p.link = mediaCommand('media.link', mediaId, {}); p.step = 'link';
      }
      if (p.step === 'link') { await photoWrite(this.request, id, mediaId, p.link!, null, signal); check(); p.step = 'linked'; }
      const status = await photoStatus(this.request, id, mediaId, signal); check();
      if (status.state !== 'linked' || status.version !== 3 || !p.hash) throw Error('WRONG_LINKED_PHOTO');
      e.attachments = frozen([...e.attachments, { id: mediaId, version: status.version, hash: p.hash }]);
      e.previews.set(mediaId, frozen({ phase: 'ready', src: photoPath(mediaId, id) })); e.photo = null;
    } catch (error) {
      if (live()) {
        if (error instanceof PhotoError && error.code === 'denied') { this.#deny(); return; }
        p.phase = error instanceof PhotoError && error.code === 'rejected' ? 'error' : 'unknown'; p.issue = p.phase;
      }
    } finally { this.#writes.delete(controller); if (this.#valid(lease)) this.#publish(); }
  }
  async showPhoto(mediaId: string, lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#selectedId || !this.#mediaRead || this.#detailPhase !== 'ready') return;
    const id = this.#selectedId, e = this.#entry(id);
    const ref = [...e.attachments, ...[...e.outgoing.values()].flatMap(m => m.attachments ?? [])].find(a => a.id === mediaId);
    if (!ref || e.previews.has(mediaId) && e.previews.get(mediaId)!.phase !== 'unavailable') return;
    const controller = new AbortController(); this.#writes.add(controller);
    const signal = requestSignal(controller.signal, 10000);
    const live = () => this.#valid(lease) && this.#writes.has(controller) && this.#entries.get(id) === e;
    try {
      e.previews.set(mediaId, frozen({ phase: 'loading', src: null })); this.#publish();
      if (!live()) return;
      const status = await photoStatus(this.request, id, mediaId, signal); if (!live()) return;
      if (status.state !== 'linked' || status.version !== ref.version) throw Error('WRONG_PHOTO_VERSION');
      const hash = await photoContent(this.request, id, mediaId, signal); if (!live()) return;
      if (hash !== ref.hash) throw Error('WRONG_PHOTO_HASH');
      e.previews.set(mediaId, frozen({ phase: 'ready', src: photoPath(mediaId, id) }));
    } catch (error) {
      if (live()) {
        if (error instanceof PhotoError && error.code === 'denied') { this.#deny(); return; }
        e.previews.set(mediaId, frozen({ phase: 'unavailable', src: null }));
      }
    } finally { this.#writes.delete(controller); if (this.#valid(lease)) this.#publish(); }
  }
  photoUnavailable(id: string, lease: Lease | null): void {
    if (!this.#valid(lease) || !this.#selectedId) return;
    const e = this.#entry(this.#selectedId); if (e.previews.get(id)?.phase !== 'ready') return;
    e.previews.set(id, frozen({ phase: 'unavailable', src: null })); this.#publish();
  }
  #currentReference(lease: Lease | null) {
    if (!this.#valid(lease) || !this.#canReference || !this.#selectedId || this.#detailPhase !== 'ready' || this.#detail?.customerId == null) return null;
    const id = this.#selectedId, entry = this.#entry(id);
    return {id, entry, customerId: this.#detail.customerId};
  }
  async openReference(input: IncomingPhotoRef, lease: Lease | null): Promise<void> {
    const current = this.#currentReference(lease);
    if (!current || current.entry.reference?.phase === 'sending' || current.entry.reference?.phase === 'unknown') return;
    let ref: IncomingPhotoRef; try { ref = readIncomingPhotoRef(input); } catch { return; }
    if (!this.#detail?.messages.some(m => m.sequence === ref.sequence && m.revision === ref.revision &&
        m.media[ref.mediaIndex]?.photoRef?.mediaIndex === ref.mediaIndex)) return;
    current.entry.reference = {ref, orders: [], next: null, orderId: '', orderVersion: 0, lines: [], lineId: '', createLine: false, phase: 'orders', command: null};
    await this.moreReferenceOrders(lease, 0);
  }
  async moreReferenceOrders(lease: Lease | null, first?: 0): Promise<void> {
    const current = this.#currentReference(lease), picker = current?.entry.reference;
    if (!current || !picker || first === undefined && (picker.next === null || picker.phase !== 'ready')) return;
    const after = first ?? picker.next!;
    picker.phase = 'orders';
    await this.#runReference(current, picker, lease, async signal => {
      const result = await getReferenceOrders(this.request, current.id, signal, after);
      picker.orders = [...picker.orders, ...result.orders];
      picker.next = result.next;
      picker.phase = 'ready';
    });
  }
  async selectReferenceOrder(orderId: string, lease: Lease | null): Promise<void> {
    const current = this.#currentReference(lease), picker = current?.entry.reference;
    if (!current || !picker || picker.phase !== 'ready' || !picker.orders.some(order => order.id === orderId)) return;
    Object.assign(picker, {orderId, orderVersion: 0, lineId: '', createLine: false, lines: [], phase: 'lines'});
    await this.#runReference(current, picker, lease, async signal => {
      Object.assign(picker, await getReferenceLines(this.request, current.id, orderId, signal), {phase: 'ready'});
    });
  }
  selectReferenceLine(lineId: string, lease: Lease | null): void {
    const picker = this.#currentReference(lease)?.entry.reference;
    if (!picker || picker.phase !== 'ready' || !picker.lines.some(line => line.lineId === lineId)) return;
    picker.lineId = lineId;
    picker.createLine = false;
    this.#publish();
  }
  newReferenceLine(lease: Lease | null): void {
    const picker = this.#currentReference(lease)?.entry.reference;
    if (!picker || picker.phase !== 'ready' || !picker.orderVersion || picker.createLine) return;
    picker.lineId = crypto.randomUUID();
    picker.createLine = true;
    this.#publish();
  }
  async submitReference(lease: Lease | null): Promise<void> {
    const current = this.#currentReference(lease), picker = current?.entry.reference;
    if (!current || !picker || !picker.lineId || picker.phase !== 'ready' && picker.phase !== 'unknown') return;
    picker.command ??= referenceCommand(current.id, picker);
    const command = picker.command, retrying = picker.phase === 'unknown';
    picker.phase = 'sending';
    await this.#runReference(current, picker, lease, async signal => {
      const live = () => this.#valid(lease) && current.entry.reference === picker;
      const key = current.id + ':' + current.customerId;
      this.pendingPhotoReferences.set(key, {...picker, orders: [], lines: [], next: null, phase: 'unknown'});
      const result = await sendReference(this.request, current.id, command, signal);
      if (!live()) return;
      const phase = retrying && result === 'rejected' ? await recoverReference(this.request, command, signal) : result;
      if (!live()) return;
      picker.phase = phase;
      if (phase !== 'unknown') this.pendingPhotoReferences.delete(key);
    });
  }
  closeReference(lease: Lease | null): void {
    const current = this.#currentReference(lease), picker = current?.entry.reference;
    if (!current || !picker || picker.phase === 'sending' || picker.phase === 'unknown') return;
    current.entry.reference = null;
    this.#publish();
  }
  async #runReference(current: {id: string; entry: Entry}, picker: ReferencePicker, lease: Lease | null,
    work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    this.#writes.add(controller);
    this.#publish();
    try {
      if (!this.#valid(lease) || current.entry.reference !== picker) return;
      await work(requestSignal(controller.signal, 10000));
    } catch {
      if (this.#valid(lease) && current.entry.reference === picker) picker.phase = picker.command ? 'unknown' : 'error';
    } finally {
      this.#writes.delete(controller);
      if (this.#valid(lease) && current.entry.reference === picker) this.#publish();
    }
  }
  async showIncomingPhoto(input: IncomingPhotoRef, lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#selectedId || !this.#mediaRead || this.#detailPhase !== 'ready') return;
    let ref: IncomingPhotoRef; try { ref = readIncomingPhotoRef(input); } catch { return; }
    const id = this.#selectedId, e = this.#entry(id), key = incomingPhotoKey(ref);
    const current = () => this.#selectedId === id && this.#detailPhase === 'ready' && this.#detail?.messages.some(m => m.sequence === ref.sequence && m.revision === ref.revision && m.state !== 'deleted' &&
      m.media[ref.mediaIndex]?.kind === 'photo' && m.media[ref.mediaIndex]?.state === 'available' && m.media[ref.mediaIndex]?.photoRef && incomingPhotoKey(m.media[ref.mediaIndex]!.photoRef!) === key);
    if (!current() || e.previews.has(key) && e.previews.get(key)!.phase !== 'unavailable') return;
    const controller = new AbortController(); this.#writes.add(controller);
    const signal = requestSignal(controller.signal, 10000);
    const pending: Preview = frozen({ phase: 'loading', src: null });
    const live = () => this.#valid(lease) && this.#writes.has(controller) && this.#entries.get(id) === e && e.previews.get(key) === pending && current();
    try {
      e.previews.set(key, pending); this.#publish(); if (!live()) return;
      await incomingPhotoContent(this.request, id, ref, signal); if (!live()) return;
      e.previews.set(key, frozen({ phase: 'ready', src: incomingPhotoPath(id, ref) }));
    } catch (error) {
      if (live()) {
        if (error instanceof PhotoError && error.code === 'denied') { this.#deny(); return; }
        e.previews.set(key, frozen({ phase: 'unavailable', src: null }));
      }
    } finally {
      this.#writes.delete(controller);
      if (e.previews.get(key) === pending) e.previews.delete(key);
      if (this.#valid(lease)) this.#publish();
    }
  }
  async loadTemplates(lease: Lease | null): Promise<void> {
    const t = this.#templates;
    if (!this.#valid(lease) || t.phase === 'loading' || t.draft !== null && t.writePhase !== 'conflict' || this.#templateIntent) return;
    const controller = this.#templateRead = new AbortController(); t.phase = 'loading'; t.catalog = null; t.issue = null;
    const live = () => this.#valid(lease) && this.#templateRead === controller;
    this.#publish(); if (!live()) return;
    try {
      const response = await this.request('/ui/chats/templates', { method: 'GET', credentials: 'same-origin', cache: 'no-store',
        signal: requestSignal(controller.signal, 10000) });
      if (!live()) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      if (response.status !== 200) throw Error('TEMPLATES_UNAVAILABLE');
      const input: unknown = await response.json(); if (!live()) return;
      if (!exact(input, ['catalog'])) throw Error('INVALID_TEMPLATES');
      t.catalog = input.catalog === null ? null : readTemplateCatalog(input.catalog); t.phase = 'ready';
    } catch { if (live()) t.phase = 'error'; }
    finally { if (this.#templateRead === controller) this.#templateRead = null; if (this.#valid(lease)) this.#publish(); }
  }
  insertTemplate(id: string, lease: Lease | null): void {
    if (!this.#valid(lease) || !this.#canReply || !this.#selectedId || this.#detailPhase !== 'ready' || this.#templates.phase !== 'ready') return;
    const e = this.#entry(this.#selectedId), template = this.#templates.catalog?.data.templates.find(t => t.id === id);
    if (!template || e.pending) return;
    const value = e.draft + (e.draft ? '\n' : '') + template.text;
    if (value.length > 16000) { this.#templates.issue = 'insert_too_large'; this.#publish(); return; }
    this.#templates.issue = null; this.change(value, lease);
  }
  editTemplates(lease: Lease | null): void {
    const t = this.#templates;
    if (!this.#valid(lease) || !t.canManage || t.phase !== 'ready' || t.draft !== null || this.#templateIntent) return;
    this.#templateBase = t.catalog; t.draft = structuredClone(t.catalog?.data.templates ?? []); t.prepared = false; t.issue = null; this.#templateEdit++; this.#publish();
  }
  cancelTemplates(lease: Lease | null): void {
    if (!this.#valid(lease) || !this.#templates.canManage || this.#templateIntent) return;
    this.#templates.draft = null; this.#templates.prepared = false; this.#templates.writePhase = 'idle'; this.#templates.issue = null; this.#publish();
  }
  #changeTemplates(lease: Lease | null, update: (draft: readonly ChatTemplate[]) => readonly ChatTemplate[]): void {
    const t = this.#templates;
    if (!this.#valid(lease) || !t.canManage || t.draft === null) return;
    t.draft = update(t.draft); t.prepared = false; t.issue = null; this.#templateEdit++; this.#publish();
  }
  addTemplate(lease: Lease | null): void {
    this.#changeTemplates(lease, draft => draft.length < 100 ? [...draft, { id: crypto.randomUUID(), title: '', text: '' }] : draft);
  }
  removeTemplate(id: string, lease: Lease | null): void { this.#changeTemplates(lease, draft => draft.filter(t => t.id !== id)); }
  changeTemplate(id: string, field: 'title' | 'text', value: string, lease: Lease | null): void {
    if (!['title', 'text'].includes(field) || typeof value !== 'string' || value.length > (field === 'title' ? 120 : 16000)) return;
    this.#changeTemplates(lease, draft => draft.map(t => t.id === id ? { ...t, [field]: value } : t));
  }
  prepareTemplates(lease: Lease | null): void {
    const t = this.#templates;
    if (!this.#valid(lease) || !t.canManage || t.draft === null || t.writePhase !== 'idle' || this.#templateIntent) return;
    t.prepared = validTemplates(t.draft); t.issue = t.prepared ? null : 'validation'; this.#publish();
  }
  async saveTemplates(lease: Lease | null): Promise<void> {
    const t = this.#templates;
    if (!this.#valid(lease) || !t.canManage || !t.prepared || t.draft === null || t.writePhase !== 'idle' || this.#templateIntent || !validTemplates(t.draft)) return;
    const command: Command = frozen({ schemaVersion: 1, commandId: crypto.randomUUID(), type: 'chat.templates.replace',
      objectId: this.#templateBase?.data.id ?? crypto.randomUUID(), expectedVersion: this.#templateBase?.version ?? 0, payload: { templates: structuredClone(t.draft) } });
    const body = JSON.stringify(command);
    if (new TextEncoder().encode(body).byteLength > 1024 * 1024) { t.issue = 'too_large'; this.#publish(); return; }
    this.#templateIntent = { command, body, edit: this.#templateEdit }; await this.#saveTemplates(lease);
  }
  async retryTemplates(lease: Lease | null): Promise<void> {
    if (this.#valid(lease) && this.#templates.canManage && this.#templates.writePhase === 'unknown' && this.#templateIntent) await this.#saveTemplates(lease);
  }
  rebaseTemplates(lease: Lease | null): void {
    const t = this.#templates;
    if (!this.#valid(lease) || !t.canManage || t.writePhase !== 'conflict' || t.phase !== 'ready' || !t.catalog) return;
    this.#templateBase = t.catalog; t.writePhase = 'idle'; t.prepared = false; t.issue = null; this.#publish();
  }
  async #saveTemplates(lease: Lease): Promise<void> {
    const intent = this.#templateIntent; if (!intent) return;
    const t = this.#templates, controller = new AbortController(); this.#writes.add(controller); t.writePhase = 'sending'; t.prepared = false; t.issue = null;
    const live = () => this.#valid(lease) && this.#writes.has(controller) && this.#templateIntent === intent;
    this.#publish(); if (!live()) { controller.abort(); this.#writes.delete(controller); return; }
    try {
      const response = await this.request('/ui/chats/templates/commands', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body: intent.body, signal: requestSignal(controller.signal, 10000) });
      if (!live()) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      const input: unknown = await response.json(); if (!live()) return;
      if (exact(input, ['error']) && (response.status === 400 && input.error === 'VALIDATION_ERROR' || response.status === 413 && input.error === 'REQUEST_REJECTED')) {
        this.#templateIntent = null; t.writePhase = 'idle'; t.issue = 'rejected'; return;
      }
      if (![200, 409].includes(response.status) || !exact(input, ['commandId', 'objectId', 'version', 'outcome', 'data']) ||
        input.commandId !== intent.command.commandId || input.objectId !== intent.command.objectId ||
        input.outcome !== (response.status === 200 ? 'applied' : 'version_conflict')) throw Error('TEMPLATES_UNCONFIRMED');
      const catalog = readTemplateCatalog({ version: input.version, data: input.data });
      const proposed = intent.command.payload.templates as readonly ChatTemplate[];
      if (catalog.data.id !== intent.command.objectId && !(response.status === 409 && intent.command.expectedVersion === 0) || (response.status === 200 ? catalog.version !== intent.command.expectedVersion + 1 ||
        catalog.data.templates.length !== proposed.length || catalog.data.templates.some((v, n) =>
          v.id !== proposed[n]!.id || v.title !== proposed[n]!.title || v.text !== proposed[n]!.text) : catalog.version <= intent.command.expectedVersion)) throw Error('WRONG_TEMPLATES_RECEIPT');
      t.catalog = catalog; t.phase = 'ready'; this.#templateIntent = null;
      if (response.status === 409) t.writePhase = 'conflict';
      else { t.writePhase = 'idle'; this.#templateBase = catalog; if (this.#templateEdit === intent.edit) t.draft = null; }
    } catch { if (live()) t.writePhase = 'unknown'; }
    finally { this.#writes.delete(controller); if (this.#valid(lease)) this.#publish(); }
  }
  async send(lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#canReply || !this.#selectedId || this.#detailPhase !== 'ready') return;
    const id = this.#selectedId, entry = this.#entry(id); if (entry.pending || entry.photo) return;
    if (!chatText(entry.draft) || !entry.draft.trim() && !entry.attachments.length) { entry.issue = 'validation'; this.#publish(); return; }
    if (entry.attachments.length && !this.snapshot.canAttach) return;
    const command: Command = frozen({ schemaVersion: 1, commandId: crypto.randomUUID(), type: 'chat.outbound.send',
      objectId: crypto.randomUUID(), expectedVersion: 0, payload: { identityId: id, text: entry.draft, attachments: entry.attachments, confirm: true } });
    const body = JSON.stringify(command);
    // Fastify has a 16 KiB body limit. Check actual UTF-8 envelope, not merely JS string length.
    if (new TextEncoder().encode(body).byteLength > 16 * 1024) { entry.issue = 'too_large'; this.#publish(); return; }
    entry.pending = { command, body, text: entry.draft, phase: 'sending', requested: false, edit: entry.edit, attachments: entry.attachments };
    await this.#send(id, entry, lease);
  }
  async retry(lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#canReply || !this.#selectedId) return;
    const id = this.#selectedId, entry = this.#entry(id);
    if (entry.pending?.phase === 'unknown') await this.#send(id, entry, lease);
  }
  async #send(id: string, entry: Entry, lease: Lease): Promise<void> {
    const intent = entry.pending; if (!intent) return;
    intent.phase = 'sending'; entry.issue = null;
    const controller = new AbortController(); this.#writes.add(controller);
    const live = () => this.#valid(lease) && this.#writes.has(controller) && this.#entries.get(id) === entry && entry.pending === intent;
    try {
      this.#publish(); if (!live()) { controller.abort(); return; }
      const signal = requestSignal(controller.signal, 10000);
      intent.requested = true;
      const response = await this.request('/ui/chats/outbound', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body: intent.body, signal });
      if (!live()) return;
      if (response.status === 401 || response.status === 403) { this.#deny(); return; }
      const input: unknown = await response.json(); if (!live()) return;
      if (response.status === 400 && exact(input, ['error']) && input.error === 'VALIDATION_ERROR') { entry.pending = null; entry.issue = 'rejected'; return; }
      if (response.status !== 200 || !exact(input, ['commandId', 'objectId', 'version', 'outcome', 'data']) || input.commandId !== intent.command.commandId ||
        input.objectId !== intent.command.objectId || input.version !== 1 || input.outcome !== 'applied') throw Error('CHAT_SEND_UNCONFIRMED');
      const status = readOutgoing(input.data);
      if (status.messageId !== intent.command.objectId || status.identityId !== id || status.jobId !== intent.command.commandId || status.version !== 1) throw Error('WRONG_CHAT_RECEIPT');
      const authorStaffId = response.headers?.get(outboundAuthorHeader);
      // The receipt does not contain server created_at. Recovery time is not creation time.
      this.#mergeOutgoing(entry, [frozen({ messageId: status.messageId, text: intent.text, attachments: intent.attachments, createdAt: null,
        ...(isUuid(authorStaffId) ? { authorStaffId } : {}), status })]);
      if (entry.edit === intent.edit && status.state !== 'failed') { entry.draft = ''; entry.edit++; }
      if (status.state !== 'failed') entry.attachments = entry.attachments.filter(a => !intent.attachments.some(sent => sent.id === a.id));
      entry.pending = null;
    } catch {
      if (live()) {
        if (intent.requested) intent.phase = 'unknown';
        else entry.pending = null;
      }
    }
    finally { this.#writes.delete(controller); if (this.#valid(lease)) this.#publish(); }
  }
  get #canCheckStatus(): boolean {
    return this.#read === null && this.#detailPhase !== 'loading';
  }

  async checkStatus(id: string, lease: Lease | null): Promise<void> {
    if (!this.#valid(lease) || !this.#selectedId || !this.#canCheckStatus || !isUuid(id)) return;
    const identityId = this.#selectedId, entry = this.#entry(identityId);
    const message = entry.outgoing.get(id);
    if (!message || message.createdAt !== null && !this.snapshot.detail?.outgoing.some(m => m.messageId === id)) return;
    const detail = this.#detailPhase === 'ready' && this.#detail?.id === identityId ? this.#detail : null;
    const currentAttention = attentionOf(detail);
    this.#statusBusy = id;
    await this.#get('/ui/chats/outbound/' + id + (currentAttention ? '?attention=1' : ''), lease, input => {
      const { status, attention } = currentAttention ? readOutgoingWithAttention(input) : { status: readOutgoing(input), attention: null };
      if (status.messageId !== id || status.identityId !== identityId) throw Error('WRONG_CHAT_STATUS');
      const known = entry.outgoing.get(id); if (!known) throw Error('UNKNOWN_CHAT_MESSAGE');
      this.#mergeOutgoing(entry, [frozen({ ...known, status })]);
      if (detail && this.#detail === detail && currentAttention && attention && attention.attentionVersion >= currentAttention.attentionVersion) {
        this.#detail = frozen({ ...detail, ...attention });
        this.#removeOutsideFolder(identityId, attention.spam);
      }
      entry.issue = null;
    }, () => { entry.issue = 'status_unavailable'; });
  }
}
