import { routesFor } from '../navigation/routes.js';
import type { Section } from '../navigation/routes.js';
import { SettingsSession } from '../settings/session.js';
import { CustomerPickerReader } from '../customer-picker/reader.js';
import { CustomerProfileSession } from '../customer-picker/session.js';
import { CustomerTelegramSession } from '../customer-picker/telegram-session.js';
import { StockRequestSession } from '../stock-requests/session.js';
import { StockReadSession } from '../stock/session.js';
import { StockNoticeSession } from '../stock/notice-session.js';
import { StockRequestCommandSession } from '../stock-requests/command-session.js';
import { StockRequestPhotoSession } from '../stock-requests/photo-session.js';
import { StockRequestPhotoUploadSession } from '../stock-requests/photo-upload-session.js';
import { StockSourceSession } from '../stock-requests/source-session.js';
import { StockSourceLinkSession } from '../stock-requests/source-link-session.js';
import { StockSourceLinkCommandSession } from '../stock-requests/source-link-command-session.js';
import { StockPrivateHoldSession } from '../stock-requests/private-session.js';
import { StockPrivateLotSession } from '../stock-requests/private-discovery-session.js';
import { StockPrivateHoldCommandSession } from '../stock-requests/private-command-session.js';
import { OrderReadSession } from '../../orders/client-session.js';
import { OrderCommandSession } from '../../orders/client-command-session.js';
import { OrderEditorSession } from '../order-editor/session.js';
import { ChatSession } from '../chats/session.js';
import type { ReferencePicker } from '../chats/reference.js';
import { OrderChatSession } from '../order-editor/chat-session.js';
import { ReceiptSession } from '../receipt-editor/session.js';
import { LotPriceSession } from '../lot-prices/session.js';
import { ReceiptProgressSession } from '../receipt-progress/session.js';
import { IncomingTransferSession } from '../stock-transfers/session.js';
import { CashSession } from '../cash/session.js';
import { QuickSaleSession } from '../quick-sale/session.js';
import type { BouquetAttemptOwner } from '../bouquets/page.js';

export type ShellContext = Readonly<{ actorId: string; tenantId: string; login: string;
  location: Readonly<{ id: string; name: string; kind: 'store' | 'warehouse' }>;
  today?: true;
  access: Readonly<{ assignmentId: string; version: number; role: 'admin' | 'florist' | 'manager'; permissions: readonly string[] }> }>;
export type Phase = 'checking' | 'signed_out' | 'choose_point' | 'workspace' | 'unavailable' | 'forbidden' | 'incompatible';
type Snapshot = Readonly<{ phase: Phase; context: ShellContext | null; route: Section | null }>;

// This is a client shape guard, never authorization. Only /ui/context may supply the snapshot.
function readContext(input: unknown): ShellContext {
  if (!input || typeof input !== 'object') throw new Error('INVALID_SHELL_CONTEXT');
  const data = input as ShellContext, location = data.location, access = data.access;
  const text = (value: unknown, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max;
  if (![data.actorId, data.tenantId, data.login].every(value => text(value)) || !location ||
      !text(location.id) || !text(location.name) || !['store', 'warehouse'].includes(location.kind) || !access ||
      !text(access.assignmentId) || !Number.isSafeInteger(access.version) || access.version < 1 ||
      !['admin', 'florist', 'manager'].includes(access.role) || !Array.isArray(access.permissions) ||
      access.permissions.length > 128 || !access.permissions.every(value => text(value, 80))) throw new Error('INVALID_SHELL_CONTEXT');
  return Object.freeze({ actorId: data.actorId, tenantId: data.tenantId, login: data.login,
    ...(data.today === true && location.kind === 'store' ? { today: true as const } : {}),
    location: Object.freeze({ id: location.id, name: location.name, kind: location.kind }),
    access: Object.freeze({ assignmentId: access.assignmentId, version: access.version, role: access.role,
      permissions: Object.freeze([...new Set(access.permissions)].sort()) }) });
}
function scope(context: ShellContext): string {
  // Point kind determines private-stock eligibility; a same-id kind change is not the same scope.
  return JSON.stringify([context.tenantId, context.actorId, context.location.id, context.location.kind, context.access.assignmentId,
    context.access.version, context.access.role, context.access.permissions, context.today === true]);
}

// ponytail: memory-only unfinished inputs for navigation. Durable/offline drafts and domain versions
// belong to the later sync stage; this class never claims a server save, issues a number or sends work.
export class Workspace {
  #bouquetAttempt: BouquetAttemptOwner = {pending:null};
  get bouquetAttempt(){return this.#bouquetAttempt;}
  #cash: CashSession | null = null;
  get cash() { return this.#cash?.actions ?? null; }
  #quickSale: QuickSaleSession | null = null;
  get quickSale() { return this.#quickSale?.actions ?? null; }
  #settings: SettingsSession;
  get settings() { return this.#settings.actions; }
  #customerPicker: CustomerPickerReader | null = null;
  get customerPicker() { return this.#customerPicker; }
  #customerProfile: CustomerProfileSession | null = null;
  get customerProfile() { return this.#customerProfile?.actions ?? null; }
  #customerTelegram: CustomerTelegramSession | null = null;
  get customerTelegram() { return this.#customerTelegram?.actions ?? null; }
  #stockRequests: StockRequestSession | null = null;
  get stockRequests() { return this.#stockRequests?.actions ?? null; }
  #incomingTransfers: IncomingTransferSession | null = null;
  get incomingTransfers() { return this.#incomingTransfers; }
  #stockReceipts: ReceiptSession | null = null;
  #stockRead: StockReadSession | null = null;
  #stockNotices: StockNoticeSession | null = null;
  get stockNotices() { return this.#stockNotices?.actions ?? null; }
  get stockRead() { return this.#stockRead?.actions ?? null; }
  get stockReceipts() { return this.#stockReceipts?.actions ?? null; }
  #lotPrices: LotPriceSession | null = null;
  get lotPrices() { return this.#lotPrices?.actions ?? null; }
  #receiptProgress: ReceiptProgressSession | null = null;
  get receiptProgress() { return this.#receiptProgress?.actions ?? null; }
  #stockRequestCommands: StockRequestCommandSession | null = null;
  get stockRequestCommands() { return this.#stockRequestCommands?.actions ?? null; }
  #stockRequestPhotos: StockRequestPhotoSession | null = null;
  get stockRequestPhotos() { return this.#stockRequestPhotos?.actions ?? null; }
  #stockRequestPhotoUploads: StockRequestPhotoUploadSession | null = null;
  get stockRequestPhotoUploads() { return this.#stockRequestPhotoUploads?.actions ?? null; }
  #stockSources: StockSourceSession | null = null;
  get stockSources() { return this.#stockSources?.actions ?? null; }
  #stockSourceLinks: StockSourceLinkSession | null = null;
  get stockSourceLinks() { return this.#stockSourceLinks?.actions ?? null; }
  #stockSourceLinkCommands: StockSourceLinkCommandSession | null = null;
  get stockSourceLinkCommands() { return this.#stockSourceLinkCommands?.actions ?? null; }
  #stockPrivateHolds: StockPrivateHoldSession | null = null;
  get stockPrivateHolds() { return this.#stockPrivateHolds?.actions ?? null; }
  #stockPrivateLots: StockPrivateLotSession | null = null;
  get stockPrivateLots() { return this.#stockPrivateLots?.actions ?? null; }
  #stockPrivateHoldCommands: StockPrivateHoldCommandSession | null = null;
  get stockPrivateHoldCommands() { return this.#stockPrivateHoldCommands?.actions ?? null; }
  #orderReads: OrderReadSession | null = null;
  get orderReads() { return this.#orderReads?.actions ?? null; }
  #orderCommands: OrderCommandSession | null = null;
  get orderCommands() { return this.#orderCommands?.actions ?? null; }
  #orderEditor: OrderEditorSession | null = null;
  get orderEditor() { return this.#orderEditor?.actions ?? null; }
  #chats: ChatSession | null = null;
  #pendingPhotoReferences = new Map<string, ReferencePicker>();
  get chats() { return this.#chats?.actions ?? null; }
  #orderChat: OrderChatSession | null = null;
  get orderChat() { return this.#orderChat?.actions ?? null; }
  #accessRecheckListeners = new Set<(generation?: number) => void>();
  subscribeAccessRecheck = (listener: (generation?: number) => void) => {
    this.#accessRecheckListeners.add(listener); return () => { this.#accessRecheckListeners.delete(listener); };
  };
  subscribeCustomerAccessLost = this.subscribeAccessRecheck;
  #requestAccessRecheck(generation?: number) {
    for (const listener of this.#accessRecheckListeners) {
      if (generation !== undefined && (this.#generation !== generation || this.#snapshot.phase !== 'checking')) return;
      listener(generation);
    }
  }
  #snapshot: Snapshot = Object.freeze({ phase: 'checking', context: null, route: null });
  #saved: ShellContext | null = null;
  #entered = false;
  #route: Section | null = null;
  #generation = 0;
  #verifiedGeneration: number | null = null;
  #ownerRevision = 0;
  #inputs = new Map<Section, Map<string, string>>();
  #listeners = new Set<() => void>();
  constructor(private readonly settingsRequest?: typeof fetch) {
    this.#settings = this.#newSettings();
  }
  #newSettings(): SettingsSession {
    const owner = new SettingsSession(() => {
      if (this.#settings === owner) this.fail(this.#generation, 'forbidden');
    }, this.settingsRequest, () => this.#settings === owner ? this.#verifiedOwnerRevision() : null);
    return owner;
  }
  get snapshot(): Snapshot { return this.#snapshot; }
  #verifiedOwnerRevision(): number | null {
    return this.#verifiedGeneration === this.#generation ? this.#ownerRevision : null;
  }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #publish(phase: Phase, context: ShellContext | null = null) {
    const previous = this.#snapshot, generation = this.#generation;
    const canReadChat = phase === 'workspace' && context &&
      ['section.chat', 'chat.read'].every(right => context.access.permissions.includes(right));
    const canReadOrders = phase === 'workspace' && context &&
      ['section.orders', 'orders.read'].every(right => context.access.permissions.includes(right));
    const canReadStock = phase === 'workspace' && context &&
      ['section.stock', 'stock.read'].every(right => context.access.permissions.includes(right));
    const canReadCash = phase === 'workspace' && context &&
      ['section.cash', 'cash.read'].every(right => context.access.permissions.includes(right));
    const canQuickSale = canReadCash && context && ['section.orders','orders.read','orders.write','payments.record'].every(right => context.access.permissions.includes(right));
    const boundaryFailure: { first?: { error: unknown } } = {};
    const current = () => this.#snapshot === previous && this.#generation === generation;
    const attempt = (run: () => void) => {
      try { run(); } catch (error) { boundaryFailure.first ??= { error }; }
    };
    // One subscriber failure cannot prevent sibling owners from closing. A reentrant
    // verification may renew them, so check the snapshot and generation every time.
    const suspend = (owner: { suspend(): void } | null) => {
      if (owner && current()) attempt(() => owner.suspend());
    };

    const canReadReceipts = canReadStock &&
      (context.location.kind !== 'warehouse' || context.access.permissions.includes('stock.hidden.read'));
    const canReadNotices = canReadReceipts && context.access.role === 'admin';
    const canReadSources = canReadStock && context.access.permissions.includes('stock.sources.read');
    const canReadSourceLinks = canReadSources && context.access.permissions.includes('stock.sources.manage');
    const canCommandOrders = canReadOrders;
    const canEditCustomer = canReadOrders && context.access.permissions.includes('orders.write');
    const canLinkTelegram = canEditCustomer &&
      ['section.chat', 'chat.read'].every(right => context.access.permissions.includes(right));
    const canWriteStockRequest = canReadStock && context.access.permissions.includes('stock.requests.write');
    const canReadPhotos = canReadStock && context.access.permissions.includes('media.read');
    const canUploadPhotos = canReadPhotos && canWriteStockRequest && context.access.permissions.includes('media.write');
    const canReadPrivateHolds = canReadStock && context.location.kind === 'warehouse' &&
      context.access.permissions.includes('stock.hidden.read');
    const canManagePrivateHolds = canReadPrivateHolds && context.access.permissions.includes('stock.hidden.manage');

    try {
    if (!canReadNotices) suspend(this.#stockNotices);
    if (!canReadReceipts) {
      suspend(this.#stockRead);
      suspend(this.#receiptProgress);
      suspend(this.#lotPrices);
      suspend(this.#stockReceipts);
    }
    if (!canReadChat || !canReadOrders) suspend(this.#orderChat);
    if (!canReadChat) suspend(this.#chats);
    if (!canReadOrders) suspend(this.#orderEditor);
    if (!canReadStock) suspend(this.#incomingTransfers);
    if (!canReadCash) suspend(this.#cash);
    if (!canQuickSale) suspend(this.#quickSale);
    if (!canReadSourceLinks) {
      suspend(this.#stockSourceLinkCommands);
      suspend(this.#stockSourceLinks);
    }
    if (!canReadOrders) suspend(this.#orderReads);
    if (!canCommandOrders) suspend(this.#orderCommands);

    if (!current()) return;
    if (canReadOrders) {
      if (!this.#customerPicker) {
        const owner = new CustomerPickerReader(context.access.permissions, () => {
          if (this.#customerPicker !== owner) return;
          this.fail(this.#generation, 'forbidden');
          this.#requestAccessRecheck();
        }, this.settingsRequest, () => this.#customerPicker === owner ? this.#verifiedOwnerRevision() : null);
        this.#customerPicker = owner;
      }
      this.#customerPicker.start();
    } else suspend(this.#customerPicker);

    if (!canEditCustomer) suspend(this.#customerProfile);
    if (!canLinkTelegram) suspend(this.#customerTelegram);
    if (!canReadStock) suspend(this.#stockRequests);
    if (!canWriteStockRequest) suspend(this.#stockRequestCommands);
    if (!canReadPhotos) suspend(this.#stockRequestPhotos);
    else if (current() && this.#route !== 'stock') this.#stockRequestPhotos?.actions.close(this.#stockRequestPhotos.actions.lease);
    if (!canUploadPhotos) suspend(this.#stockRequestPhotoUploads);
    if (!canReadSources) suspend(this.#stockSources);
    if (!canReadPrivateHolds) {
      suspend(this.#stockPrivateHolds);
      suspend(this.#stockPrivateLots);
    }
    if (!canManagePrivateHolds) suspend(this.#stockPrivateHoldCommands);
    if (!current()) return;

    let published = this.#snapshot = Object.freeze({ phase, context, route: phase === 'workspace' ? this.#route : null });
    if (phase === 'workspace' && context) this.#settings.activate(context.access.permissions);
    else attempt(() => this.#settings.suspend());
    if (phase === 'checking' && boundaryFailure.first && this.#snapshot === published && this.#generation === generation) {
      published = this.#snapshot = Object.freeze({ ...published, phase: 'unavailable' });
    }
    if (canReadChat && this.#snapshot === published && this.#generation === generation) {
      if (!this.#chats) {
        const owner = new ChatSession(() => {
          if (this.#chats === owner) this.fail(this.#generation, 'forbidden');
        }, this.settingsRequest, () => this.#chats === owner ? this.#verifiedOwnerRevision() : null, this.#pendingPhotoReferences);
        this.#chats = owner;
      }
      this.#chats.activate(context.access.permissions);
    }
    // Owner notifications are synchronous and may start another check/clear. Do not activate
    // this consumer if settings already invalidated the publication. Every later consumer
    // must also recheck the publication and generation after its predecessor's notifications.
    if (canEditCustomer && this.#snapshot === published && this.#generation === generation) {
      if (!this.#customerProfile) {
        const owner = new CustomerProfileSession(() => {
          if (this.#customerProfile !== owner) return;
          this.fail(this.#generation, 'forbidden');
          this.#requestAccessRecheck();
        }, this.settingsRequest, () => this.#customerProfile === owner ? this.#verifiedOwnerRevision() : null);
        this.#customerProfile = owner;
      }
      this.#customerProfile.activate(context.access.permissions);
    }
    if (canLinkTelegram && this.#snapshot === published && this.#generation === generation) {
      if (!this.#customerTelegram) {
        const owner = new CustomerTelegramSession(() => {
          if (this.#customerTelegram !== owner) return;
          this.fail(this.#generation, 'forbidden');
          this.#requestAccessRecheck();
        }, this.settingsRequest, () => this.#customerTelegram === owner ? this.#verifiedOwnerRevision() : null);
        this.#customerTelegram = owner;
      }
      this.#customerTelegram.activate(context.access.permissions);
    }
    // Real Workspace supplies complete verified context/revision. Pages receive only actions;
    // mounting, navigation and recovery never load an order, create, cancel or retry.
    if (canReadOrders && this.#snapshot === published && this.#generation === generation) {
      if (!this.#orderReads) {
        const owner = new OrderReadSession(context, () => {
          if (this.#orderReads === owner) this.fail(this.#generation, 'forbidden');
        }, () => {
          const revision = this.#verifiedOwnerRevision();
          return this.#orderReads === owner && revision !== null &&
            this.#snapshot.phase === 'workspace' && this.#saved ? { context: this.#saved, revision } : null;
        }, this.settingsRequest);
        this.#orderReads = owner;
      }
      this.#orderReads.activate();
    }
    if (canCommandOrders && this.#snapshot === published && this.#generation === generation) {
      if (!this.#orderCommands) {
        const owner = new OrderCommandSession(context, () => {
          if (this.#orderCommands === owner) this.fail(this.#generation, 'forbidden');
        }, () => {
          const revision = this.#verifiedOwnerRevision();
          return this.#orderCommands === owner && revision !== null &&
            this.#snapshot.phase === 'workspace' && this.#saved ? { context: this.#saved, revision } : null;
        }, this.settingsRequest);
        this.#orderCommands = owner;
      }
      this.#orderCommands.activate();
    }
    if (canReadOrders && this.#snapshot === published && this.#generation === generation) {
      if (!this.#orderEditor) {
        const owner = new OrderEditorSession(context, () => {
          if (this.#orderEditor === owner) this.fail(this.#generation, 'forbidden');
        }, () => {
          const revision = this.#verifiedOwnerRevision();
          return this.#orderEditor === owner && revision !== null &&
            this.#snapshot.phase === 'workspace' && this.#saved ? { context: this.#saved, revision } : null;
        }, this.settingsRequest);
        this.#orderEditor = owner;
      }
      this.#orderEditor.activate();
    }
    if (canReadOrders && canReadChat && this.#snapshot === published && this.#generation === generation && this.#orderEditor && this.#chats) {
      if (!this.#orderChat) {
        const owner = new OrderChatSession(this.#orderEditor.actions, this.#chats.actions, () => {
          if (this.#orderChat === owner) this.fail(this.#generation, 'forbidden');
        }, () => this.#orderChat === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#orderChat = owner;
      }
      this.#orderChat.activate();
    }
    if (canReadStock && this.#snapshot === published && this.#generation === generation) {
      if (!this.#incomingTransfers) {
        const owner = new IncomingTransferSession(context.location.id, context.access.permissions.includes('stock.intake'),
          context.access.permissions.includes('stock.transfer') && (context.location.kind !== 'warehouse' ||
            context.access.role === 'admin' && context.access.permissions.includes('stock.hidden.read')),
          () => this.#incomingTransfers === owner ? this.#verifiedOwnerRevision() : null,
          () => { if (this.#incomingTransfers === owner) this.fail(this.#generation, 'forbidden'); }, this.settingsRequest,
          context.access.permissions.includes('bouquets.read'), context.access.role === 'admin', context.actorId);
        this.#incomingTransfers = owner;
      }
      this.#incomingTransfers.activate();
    }
    // The stock facade is owned by the same complete scope, not by a route or React mount.
    // Earlier consumers may invalidate this publication synchronously; never activate stale data.
    if (canReadNotices && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockNotices) {
        const owner = new StockNoticeSession(context, () => {
          if (this.#stockNotices === owner) this.fail(this.#generation, 'forbidden');
        }, () => this.#stockNotices === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#stockNotices = owner;
      }
      this.#stockNotices.activate();
    }
    if (canReadReceipts && this.#snapshot === published && this.#generation === generation) {
      if (!this.#receiptProgress) {
        const owner = new ReceiptProgressSession(context, () => {
          if (this.#receiptProgress === owner) this.fail(this.#generation, 'forbidden');
        }, () => this.#receiptProgress === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#receiptProgress = owner;
      }
      this.#receiptProgress.activate();
    }
    if (canReadReceipts && this.#snapshot === published && this.#generation === generation) {
      if (!this.#lotPrices) {
        const owner = new LotPriceSession(context, reason => {
          if (this.#lotPrices !== owner) return;
          if (reason === 'scope_changed') this.#requestAccessRecheck(this.beginCheck());
          else this.fail(this.#generation, 'forbidden');
        }, () => this.#lotPrices === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#lotPrices = owner;
      }
      this.#lotPrices.activate();
    }
    if (canReadReceipts && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockRead) {
        const owner = new StockReadSession(context, () => {
          if (this.#stockRead === owner) this.fail(this.#generation, 'forbidden');
        }, () => this.#stockRead === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#stockRead = owner;
      }
      this.#stockRead.activate();
      if (!this.#stockReceipts) {
        const owner = new ReceiptSession(context, () => {
          if (this.#stockReceipts === owner) this.fail(this.#generation, 'forbidden');
        }, () => this.#stockReceipts === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#stockReceipts = owner;
      }
      this.#stockReceipts.activate();
    }
    if (canReadStock && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockRequests) {
        const owner = new StockRequestSession(context.location.id, context.access.permissions, () => {
          if (this.#stockRequests === owner) this.fail(this.#generation, 'forbidden');
        }, () => this.#stockRequests === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#stockRequests = owner;
        let selected = owner.snapshot.selected;
        let parent = selected.request;
        owner.subscribe(() => {
          if (this.#stockRequests !== owner) return;
          const selection = owner.snapshot.selected, current = selection.request;
          if (selection === selected) return;
          const changed = current !== parent;
          selected = selection;
          parent = current;
          // A verification pause hides the parent, not the original upload intent. Only an
          // explicit verified parent change discards it; recovery never sends automatically.
          if (this.#verifiedOwnerRevision() !== null) {
            this.#stockRequestPhotoUploads?.actions.close(this.#stockRequestPhotoUploads.actions.lease);
            if (this.#stockRequests !== owner || owner.snapshot.selected !== selection || this.#verifiedOwnerRevision() === null) return;
          }
          // Close before later route subscribers can observe a replaced/closed parent.
          if (changed) this.#stockRequestPhotos?.actions.close(this.#stockRequestPhotos.actions.lease);
        });
      }
      this.#stockRequests.activate();
    }
    // Keep writes separate from the read facade. Scope invalidation hides the proposal before
    // any sibling callback; navigation/activation alone never GETs, confirms or retries a command.
    if (canWriteStockRequest && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockRequestCommands) {
        const owner = new StockRequestCommandSession({ actorId: context.actorId, locationId: context.location.id },
          context.access.permissions, () => {
            if (this.#stockRequestCommands === owner) this.fail(this.#generation, 'forbidden');
          }, () => this.#stockRequestCommands === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#stockRequestCommands = owner;
        owner.subscribe(() => {
          if (this.#stockRequestCommands !== owner) return;
          const current = owner.snapshot;
          if (current.phase === 'closed') return;
          if (this.#verifiedOwnerRevision() !== null) {
            this.#stockRequestPhotoUploads?.actions.close(this.#stockRequestPhotoUploads.actions.lease);
            if (this.#stockRequestCommands !== owner || owner.snapshot !== current || this.#verifiedOwnerRevision() === null) return;
          }
          this.#stockRequestPhotos?.actions.close(this.#stockRequestPhotos.actions.lease);
        });
      }
      this.#stockRequestCommands.activate();
    }
    if (canReadPhotos && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockRequestPhotos) {
        const owner = new StockRequestPhotoSession(context.location.id, context.access.permissions, () => {
          if (this.#stockRequestPhotos === owner) this.fail(this.#generation, 'forbidden');
        }, () => this.#stockRequestPhotos === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#stockRequestPhotos = owner;
      }
      this.#stockRequestPhotos.activate();
    }
    // Unmounted upload owner: complete-scope lifecycle is private to Workspace. Same-scope
    // navigation retains explicit intent/native bytes, but never confirms or retries it.
    if (canUploadPhotos && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockRequestPhotoUploads) {
        const owner = new StockRequestPhotoUploadSession({ actorId: context.actorId, locationId: context.location.id },
          context.access.permissions, () => {
            if (this.#stockRequestPhotoUploads === owner) this.fail(this.#generation, 'forbidden');
          }, () => this.#stockRequestPhotoUploads === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#stockRequestPhotoUploads = owner;
      }
      this.#stockRequestPhotoUploads.activate();
    }
    // Availability is a separate read owner. No load or source selection on activation.
    if (canReadSources && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockSources) {
        const owner = new StockSourceSession(context.location.id, context.access.permissions, () => {
          if (this.#stockSources === owner) this.fail(this.#generation, 'forbidden');
        }, () => this.#stockSources === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#stockSources = owner;
        let selected = owner.snapshot.source;
        owner.subscribe(() => {
          if (this.#stockSources !== owner) return;
          const selection = owner.snapshot, source = selection.source;
          if (source === selected) return;
          selected = source;
          const links = this.#stockSourceLinks, shell = this.#snapshot, revision = this.#verifiedOwnerRevision();
          // The parent changes BEFORE later Page subscribers. Revoke the old read lease,
          // clear the snapshot and abort pending work; a newer reentrant selection wins.
          links?.suspend();
          if (links && this.#stockSourceLinks === links && this.#stockSources === owner &&
              owner.snapshot === selection && this.#snapshot === shell && revision !== null &&
              this.#verifiedOwnerRevision() === revision) links.activate();
        });
      }
      this.#stockSources.activate();
    }
    if (canReadSourceLinks && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockSourceLinks) {
        const owner = new StockSourceLinkSession(context, () => {
          if (this.#stockSourceLinks === owner) this.fail(this.#generation, 'forbidden');
        }, () => {
          const revision = this.#verifiedOwnerRevision();
          return this.#stockSourceLinks === owner && revision !== null &&
            this.#snapshot.phase === 'workspace' && this.#saved ? { context: this.#saved, revision } : null;
        }, this.settingsRequest);
        this.#stockSourceLinks = owner;
      }
      this.#stockSourceLinks.activate();
    }
    if (canReadSourceLinks && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockSourceLinkCommands) {
        const owner = new StockSourceLinkCommandSession(context, () => {
          if (this.#stockSourceLinkCommands === owner) this.fail(this.#generation, 'forbidden');
        }, () => {
          const revision = this.#verifiedOwnerRevision();
          return this.#stockSourceLinkCommands === owner && revision !== null &&
            this.#snapshot.phase === 'workspace' && this.#saved ? { context: this.#saved, revision } : null;
        }, this.settingsRequest);
        this.#stockSourceLinkCommands = owner;
      }
      this.#stockSourceLinkCommands.activate();
    }
    // Separate private read facade: no route mount, public projection, command or implicit GET.
    if (canReadPrivateHolds && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockPrivateHolds) {
        const owner = new StockPrivateHoldSession(context.location, context.access.permissions, () => {
          if (this.#stockPrivateHolds === owner) this.fail(this.#generation, 'forbidden');
        }, () => this.#stockPrivateHolds === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#stockPrivateHolds = owner;
      }
      this.#stockPrivateHolds.activate();
    }
    // Discovery owns only one metadata page; activation never searches or selects a known lot.
    // Its predecessor can synchronously invalidate this publication, so recheck before activation.
    if (canReadPrivateHolds && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockPrivateLots) {
        const owner = new StockPrivateLotSession(context.location, context.access.permissions, () => {
          if (this.#stockPrivateLots === owner) this.fail(this.#generation, 'forbidden');
        }, () => this.#stockPrivateLots === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#stockPrivateLots = owner;
      }
      this.#stockPrivateLots.activate();
    }
    // Separate command owner: complete verified scope, not a Page DTO or route lifecycle.
    // A preceding private reader can synchronously invalidate this exact publication.
    if (canManagePrivateHolds && this.#snapshot === published && this.#generation === generation) {
      if (!this.#stockPrivateHoldCommands) {
        const owner = new StockPrivateHoldCommandSession(context, () => {
          if (this.#stockPrivateHoldCommands === owner) this.fail(this.#generation, 'forbidden');
        }, () => {
          const revision = this.#verifiedOwnerRevision();
          return this.#stockPrivateHoldCommands === owner && revision !== null &&
            this.#snapshot.phase === 'workspace' && this.#saved ? { context: this.#saved, revision } : null;
        }, this.settingsRequest);
        this.#stockPrivateHoldCommands = owner;
      }
      this.#stockPrivateHoldCommands.activate();
    }
    if (canQuickSale && this.#snapshot === published && this.#generation === generation) {
      if (!this.#quickSale) {
        const owner = new QuickSaleSession(context, () => { if (this.#quickSale === owner) this.fail(this.#generation, 'forbidden'); },
          () => this.#quickSale === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#quickSale = owner;
      }
      this.#quickSale.activate();
    }
    if (canReadCash && this.#snapshot === published && this.#generation === generation) {
      if (!this.#cash) {
        const owner = new CashSession(context, () => {
          if (this.#cash === owner) this.fail(this.#generation, 'forbidden');
        }, () => this.#cash === owner ? this.#verifiedOwnerRevision() : null, this.settingsRequest);
        this.#cash = owner;
      }
      const owner = this.#cash;
      owner.activate();
      if (this.#cash === owner && this.#snapshot === published && this.#generation === generation) {
        void owner.offer(owner.lease).catch(() => {});
      }
    }
    for (const listener of this.#listeners) {
      if (phase === 'workspace') listener();
      else {
        if (this.#snapshot !== published || this.#generation !== generation) break;
        attempt(listener);
      }
    }
    } finally { if (boundaryFailure.first) throw boundaryFailure.first.error; }
  }
  #erase(keepPendingPhotoReferences = false) {
    this.#verifiedGeneration = null; this.#ownerRevision++;
    if (!keepPendingPhotoReferences) this.#pendingPhotoReferences.clear();
    this.#bouquetAttempt.pending=null; this.#bouquetAttempt={pending:null};
    const transfers = this.#incomingTransfers, cash = this.#cash, quickSale = this.#quickSale, notices = this.#stockNotices;
    this.#stockNotices = null;
    const picker = this.#customerPicker, profile = this.#customerProfile, telegram = this.#customerTelegram,
      stock = this.#stockRequests, stockRead = this.#stockRead, receipts = this.#stockReceipts, prices = this.#lotPrices, progress = this.#receiptProgress, commands = this.#stockRequestCommands, photos = this.#stockRequestPhotos,
      uploads = this.#stockRequestPhotoUploads, sources = this.#stockSources, sourceLinks = this.#stockSourceLinks,
      sourceLinkCommands = this.#stockSourceLinkCommands,
      privateHolds = this.#stockPrivateHolds, privateLots = this.#stockPrivateLots,
      privateHoldCommands = this.#stockPrivateHoldCommands, settings = this.#settings,
      orderReads = this.#orderReads, orderCommands = this.#orderCommands, chats = this.#chats, editor = this.#orderEditor, orderChat = this.#orderChat;
    this.#customerPicker = null; this.#customerProfile = null; this.#customerTelegram = null;
    this.#stockRequests = null; this.#stockRequestCommands = null; this.#stockRequestPhotos = null;
    this.#incomingTransfers = null;
    this.#cash = null;
    this.#quickSale = null;
    this.#stockReceipts = null;
    this.#stockRead = null;
    this.#lotPrices = null;
    this.#receiptProgress = null;
    this.#stockRequestPhotoUploads = null;
    this.#stockSources = null;
    this.#stockSourceLinks = null;
    this.#stockSourceLinkCommands = null;
    this.#stockPrivateHolds = null;
    this.#stockPrivateLots = null;
    this.#stockPrivateHoldCommands = null;
    this.#orderReads = null; this.#orderCommands = null;
    this.#orderEditor = null;
    this.#chats = null;
    this.#orderChat = null;
    this.#saved = null; this.#entered = false; this.#route = null; this.#inputs.clear();
    this.#settings = this.#newSettings();
    // Detach/reset first: old-owner callbacks may synchronously verify and enter a NEW scope.
    // Only dispose the captured old instances; never clear fields belonging to that new scope.
    try { try { notices?.dispose(); } finally { try { quickSale?.dispose(); } finally { try { cash?.dispose(); } finally { transfers?.dispose(); } } } } finally { try { stockRead?.dispose(); } finally { try { prices?.dispose(); } finally { try { progress?.dispose(); } finally { try { receipts?.dispose(); }
    finally { try { orderChat?.dispose(); }
    finally { try { chats?.dispose(); }
    finally { try { editor?.dispose(); } finally { try {
      picker?.dispose(); profile?.dispose(); telegram?.dispose(); stock?.dispose(); commands?.dispose(); photos?.dispose(); uploads?.dispose(); sources?.dispose(); privateHolds?.dispose(); privateLots?.dispose(); settings.clear();
    } finally {
      // An earlier observer exception must not retain this private command/recovery or POST.
      // Dispose only the detached captured instance, never a newly entered scope's owner.
      try { sourceLinkCommands?.dispose(); }
      finally {
        try { sourceLinks?.dispose(); }
        finally {
          try { privateHoldCommands?.dispose(); }
          finally { try { orderReads?.dispose(); } finally { orderCommands?.dispose(); } }
        }
      }
    } } } } } } } } }
  }
  clear(): void {
    const generation = ++this.#generation;
    try { this.#erase(); }
    finally { if (generation === this.#generation) this.#publish('signed_out'); }
  }
  beginCheck(): number {
    const generation = ++this.#generation; this.#verifiedGeneration = null; this.#ownerRevision++;
    this.#publish('checking'); return generation;
  }
  accept(generation: number, input: unknown): boolean {
    if (generation !== this.#generation) return false;
    let context: ShellContext;
    try { context = readContext(input); }
    catch (error) {
      this.#erase(); if (generation === this.#generation) this.#publish('unavailable'); throw error;
    }
    const previous = this.#saved;
    if (!previous || scope(previous) !== scope(context)) {
      // Only a sent photo command can survive a rights change within the same employee and point.
      this.#erase(!!previous && previous.tenantId === context.tenantId && previous.actorId === context.actorId &&
        previous.location.id === context.location.id && previous.location.kind === context.location.kind);
    }
    if (generation !== this.#generation) return false;
    this.#saved = context;
    this.#verifiedGeneration = generation;
    this.#publish(this.#entered ? 'workspace' : 'choose_point', context);
    return true;
  }
  fail(generation: number, reason: 'signed_out' | 'unavailable' | 'forbidden' | 'incompatible'): boolean {
    if (generation !== this.#generation) return false;
    this.#verifiedGeneration = null; this.#ownerRevision++;
    let current = false;
    try { if (reason !== 'unavailable') this.#erase(); }
    finally { current = generation === this.#generation; if (current) this.#publish(reason); }
    return current;
  }
  enter(section?: string): boolean {
    if (this.#verifiedGeneration !== this.#generation || this.#snapshot.phase !== 'choose_point' || !this.#saved) return false;
    const allowed = routesFor(this.#saved.access.permissions, this.#saved.today);
    this.#entered = true; this.#route = allowed.find(route => route.id === section)?.id ?? allowed[0]?.id ?? null;
    this.#publish('workspace', this.#saved); return true;
  }
  navigate(section: Section): boolean {
    if (!this.#canUse(section)) return false;
    if (this.#route === 'orders' && section !== 'orders') {
      const before = this.#snapshot;
      this.#orderEditor?.leaveOrders();
      if (this.#snapshot !== before || !this.#canUse(section)) return false;
    }
    if (section === 'orders' && this.#route !== 'orders') this.#orderEditor?.enterOrders();
    this.#route = section; this.#publish('workspace', this.#saved); return true;
  }
  #canUse(section: Section): boolean {
    // Invalidation starts before owner notifications, while the old snapshot may still be visible.
    return this.#verifiedGeneration === this.#generation && this.#snapshot.phase === 'workspace' &&
      !!this.#saved && routesFor(this.#saved.access.permissions, this.#saved.today).some(route => route.id === section);
  }
  input(section: Section, field: string): string { return this.#canUse(section) ? this.#inputs.get(section)?.get(field) ?? '' : ''; }
  setInput(section: Section, field: string, value: string): void {
    if (!this.#canUse(section)) throw new Error('SECTION_UNAVAILABLE');
    if (!field || field.length > 128 || typeof value !== 'string' || value.length > 10000) throw new Error('INVALID_INPUT');
    const fields = this.#inputs.get(section) ?? new Map<string, string>();
    if (!fields.has(field) && fields.size >= 64) throw new Error('INPUT_LIMIT');
    fields.set(field, value); this.#inputs.set(section, fields);
    this.#publish('workspace', this.#saved);
  }
}
