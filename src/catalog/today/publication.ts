import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Database } from 'better-sqlite3';
import { CommandError, executeCommandInWriter } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition, Data } from '../../platform/commands.js';
import { exact, isUuid } from '../../stock/schema.js';
import { localPhotoHash, todayPhotoPath } from './photo-path.js';
import { todayPublicationStore } from './publication-store.js';
import { decimal, snapshotFor } from './snapshot.js';
import type { Publication, Scope, TodaySource } from './snapshot.js';

export const todayPublicationTypes = {
  draft: 'today.publication.draft',
  approve: 'today.publication.approve',
  publish: 'today.publication.publish',
  unpublish: 'today.publication.unpublish',
} as const;

type Action = keyof typeof todayPublicationTypes;
type OfferDraft = Readonly<{
  offerId: string; cardId?: string; variantId: string; variantRevision: string; bouquetId: string;
  title: string; sizeLabel: string | null; priceMinor: string | null;
}>;
// Structurally matches the catalog repository port. Keep private approval records out of the public DTO.
type PhotoKey = Readonly<{ scope: Scope; offerId: string; generation: string; revision: string }>;
type ApprovedPhoto = Readonly<PhotoKey & {
  source: Readonly<{ mediaId: string; targetKind: string; targetId: string; hash: string }>;
  photoUrl: string; approvedBy: string;
}>;
type PhotoRecord = Readonly<{ state: 'approved'; approval: ApprovedPhoto }> |
  Readonly<{ state: 'revoked'; approval: ApprovedPhoto; revokedBy: string }>;
type ReviewedOffer = Readonly<{ offer: OfferDraft; photo: ApprovedPhoto }>;
type PublicSnapshot = NonNullable<ReturnType<typeof snapshotFor>>;
type Draft = Readonly<{
  revision: string; base: string | null; offers: readonly OfferDraft[]; reviewed: readonly ReviewedOffer[] | null;
}>;
type Live = Readonly<{ snapshot: PublicSnapshot; reviewed: readonly ReviewedOffer[] }>;
export type TodayPublicationState = Readonly<{ version: number; draft: Draft | null; live: Live | null }>;

type ReadOwnerAccountId = (db: Database, point: Pick<Scope, 'tenantId' | 'locationId'>) => string | null;
type PublicationAccess = Readonly<{
  requireTodayPublicationAccess(db: Database, actor: CommandContext, readOwnerAccountId: ReadOwnerAccountId): void;
  readOwnerAccountId: ReadOwnerAccountId;
  // Read durable grants and tombstones from either the writer or a deferred read snapshot.
  readApproval(db: Database, key: PhotoKey): PhotoRecord | null;
  catalog?: Readonly<{
    validate(offers: unknown): boolean;
    resolve(db: Database, actor: CommandContext, offers: unknown): readonly OfferDraft[];
    check(db: Database, actor: CommandContext, offers: readonly OfferDraft[]): void;
  }>;
}>;
type Options = Readonly<{
  scope: Scope; publicationId: string; generation: string; snapshotTtlMs: number; now?: () => number;
}>;

const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const sameScope = (a: Scope, b: Scope) => a.origin === b.origin && a.siteId === b.siteId && a.profile === b.profile &&
  a.tenantId === b.tenantId && a.locationId === b.locationId;
const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };
const denied = (): never => { throw new CommandError('FORBIDDEN'); };

function validOffers(value: unknown): value is OfferDraft[] {
  if (!Array.isArray(value) || !value.every((offer): offer is OfferDraft =>
    exact(offer, ['offerId', 'variantId', 'variantRevision', 'bouquetId', 'title', 'sizeLabel', 'priceMinor',
      ...(offer && Object.hasOwn(offer, 'cardId') ? ['cardId'] : [])]) &&
    (!Object.hasOwn(offer, 'cardId') || isUuid(offer.cardId)) &&
    text(offer.offerId) && offer.offerId === offer.offerId.trim() && text(offer.variantId) &&
    decimal(offer.variantRevision) && isUuid(offer.bouquetId) && text(offer.title) &&
    (offer.sizeLabel === null || text(offer.sizeLabel)) && (offer.priceMinor === null || decimal(offer.priceMinor)))) return false;
  const privateIds = new Set(value.flatMap(offer => [offer.bouquetId, offer.variantId.toLowerCase(), ...(offer.cardId ? [offer.cardId] : [])]));
  return new Set(value.map(offer => offer.offerId)).size === value.length &&
    value.every(offer => !privateIds.has(offer.offerId.toLowerCase()));
}

function liveFrom(revision: string, point: string, capturedAt: string, expiresAt: string, reviewed: readonly ReviewedOffer[]): Live {
  return { reviewed, snapshot: { schemaVersion: '1.0', locationId: point, revision, capturedAt, expiresAt,
    offers: reviewed.map(({ offer, photo }) => ({
      offerId: offer.offerId, title: offer.title, sizeLabel: offer.sizeLabel,
      price: offer.priceMinor === null ? null : { minor: offer.priceMinor, currency: 'RUB' }, photoUrl: photo.photoUrl,
    })),
  } };
}

// Public command outcomes use the existing conflict convention. The reviewer owns the approval itself.
type MediaApprovalOutcome = Readonly<{ outcome: 'approved' | 'replayed'; approval: ApprovedPhoto }> |
  Readonly<{ outcome: 'stale' }> | Readonly<{ outcome: 'revoked' }>;
export function todayPublicationPhotoOutcome(result: MediaApprovalOutcome) {
  if (result.outcome === 'stale') return { outcome: 'version_conflict', code: 'STALE_VERSION' } as const;
  if (result.outcome === 'revoked') return denied();
  return { outcome: result.outcome };
}

export function createTodayPublication(options: Options, access: PublicationAccess) {
  const scope = Object.freeze({ ...options.scope });
  const { publicationId, generation, snapshotTtlMs, now = Date.now } = options;
  const origin = URL.parse(scope.origin);
  if (!origin || origin.origin !== scope.origin || origin.protocol !== 'https:' ||
      scope.profile !== 'standalone_smfb' || !text(scope.siteId) || !text(scope.tenantId) || !text(scope.locationId) ||
      !isUuid(publicationId) || !/^[A-Za-z0-9._-]+$/.test(generation) ||
      !Number.isSafeInteger(snapshotTtlMs) || snapshotTtlMs <= 0) throw new Error('INVALID_TODAY_SCOPE');

  const readState = (db: Database) => todayPublicationStore.read(db, scope, publicationId, generation);
  const inReadSnapshot = <T>(db: Database, read: () => T): T =>
    db.inTransaction ? read() : db.transaction(read).deferred();
  const photoKey = (offerId: string, revision: string): PhotoKey => ({ scope, offerId, revision, generation });
  function checkedPhoto(db: Database, key: PhotoKey): ApprovedPhoto | null {
    const record = access.readApproval(db, key);
    if (record?.state !== 'approved') return null;
    const { approval } = record;
    if (!sameScope(approval.scope, scope) || approval.offerId !== key.offerId ||
        approval.generation !== generation || approval.revision !== key.revision ||
        !text(approval.approvedBy) || !localPhotoHash(approval.photoUrl, scope.origin, scope.locationId)) return null;
    return approval;
  }
  const grantsCurrent = (db: Database, reviewed: readonly ReviewedOffer[]) => reviewed.every(({ photo }) =>
    isDeepStrictEqual(checkedPhoto(db, photoKey(photo.offerId, photo.revision)), photo));

  function advance(db: Database, actor: CommandContext, action: Action, payload: Data): void {
    const previous = readState(db);
    const version = (previous?.version ?? 0) + 1;
    const revision = String(version);
    const base = previous?.live?.snapshot.revision ?? null;
    let draft = previous?.draft ?? null;
    let live = previous?.live ?? null;
    switch (action) {
      case 'draft': {
        const offers = access.catalog ? access.catalog.resolve(db, actor, payload.offers) : payload.offers;
        if (!validOffers(offers)) return invalid();
        draft = { revision, base, offers, reviewed: null };
        break;
      }
      case 'approve':
        if (!draft || draft.revision !== payload.draftRevision || draft.base !== base || draft.reviewed) return invalid();
        draft = { ...draft, reviewed: draft.offers.map(offer => {
          const key = photoKey(offer.offerId, String(payload.draftRevision));
          const photo = checkedPhoto(db, key);
          if (!photo) return denied();
          return { offer, photo };
        }) };
        break;
      case 'publish': {
        if (!draft?.reviewed || draft.revision !== payload.draftRevision || draft.base !== base) return invalid();
        access.catalog?.check(db, actor, draft.offers);
        if (!grantsCurrent(db, draft.reviewed)) return denied();
        const captured = now();
        live = liveFrom(revision, scope.locationId, new Date(captured).toISOString(),
          new Date(captured + snapshotTtlMs).toISOString(), draft.reviewed);
        draft = null;
        break;
      }
      case 'unpublish':
        if (!live || base !== payload.liveRevision ||
            !live.reviewed.some(({ offer }) => offer.offerId === payload.offerId)) return invalid();
        live = liveFrom(revision, scope.locationId, live.snapshot.capturedAt, live.snapshot.expiresAt,
          live.reviewed.filter(({ offer }) => offer.offerId !== payload.offerId));
        break;
    }
    todayPublicationStore.write(db, scope, publicationId, generation, { version, draft, live });
  }

  function definition(action: Action, validate: CommandDefinition['validate']): CommandDefinition {
    return {
      type: todayPublicationTypes[action], validate(payload) { return payload.generation === generation && validate(payload); },
      authorize(db, actor, command) {
        if (command.objectId !== publicationId || actor.tenantId !== scope.tenantId || actor.locationId !== scope.locationId) return false;
        access.requireTodayPublicationAccess(db, actor, access.readOwnerAccountId);
        // Reject a misbound publication identity even on the platform receipt replay path.
        readState(db);
        return true;
      },
      read(db) {
        const state = readState(db);
        return state && { version: state.version, data: { draftRevision: state.draft?.revision ?? null,
          reviewed: state.draft?.reviewed != null, liveRevision: state.live?.snapshot.revision ?? null } };
      },
      apply(db, actor, command) { advance(db, actor, action, command.payload); },
      project(_db, _actor, _command, data) { return data; },
    };
  }
  const forDraftRevision = (payload: Data) => exact(payload, ['generation', 'draftRevision']) && decimal(payload.draftRevision);
  const commands = {
    draft: definition('draft', p => exact(p, ['generation', 'offers']) && (access.catalog?.validate(p.offers) ?? validOffers(p.offers))),
    approve: definition('approve', forDraftRevision),
    publish: definition('publish', forDraftRevision),
    unpublish: definition('unpublish', p => exact(p, ['generation', 'liveRevision', 'offerId']) && decimal(p.liveRevision) && text(p.offerId)),
  };

  function readLive(db: Database, requested: Scope) {
    if (!sameScope(scope, requested)) return null;
    return inReadSnapshot(db, () => {
      const live = readState(db)?.live;
      return live && grantsCurrent(db, live.reviewed) ? live : null;
    });
  }
  function publication(live: Live): Publication {
    return { scope, enabled: true, generation, minimumRevision: live.snapshot.revision,
      published: { generation, snapshot: live.snapshot, photoUrls: new Set(live.snapshot.offers.map(offer => offer.photoUrl)) } };
  }
  function readAuthority(db: Database, requested: Scope) {
    if (!sameScope(scope, requested)) return null;
    return inReadSnapshot(db, () => {
      const live = readState(db)?.live;
      return { enabled: true, generation, minimumRevision: live?.snapshot.revision ?? '0',
        photoUrls: new Set(live && grantsCurrent(db, live.reviewed) ? live.snapshot.offers.map(offer => offer.photoUrl) : []) };
    });
  }
  function source(db: Database, projection: TodaySource): TodaySource {
    const { origin, siteId, profile } = scope;
    const read: TodaySource['read'] = requested => inReadSnapshot(db, () => {
      const live = readLive(db, requested);
      const materialized = live && projection.read(requested);
      const current = materialized && sameScope(scope, materialized.scope) && materialized.generation === generation
        && snapshotFor(materialized, scope.locationId, now());
      return live && isDeepStrictEqual(current, live.snapshot) ? publication(live) : null;
    });
    return {
      origin, siteId, profile, read,
      readCoreOfferBindings(requested, version) {
        const live = readLive(db, requested);
        if (!live || version.generation !== generation || version.revision !== live.snapshot.revision) return null;
        return { scope, ...version,
          bouquetIdByOfferId: new Map(live.reviewed.map(({ offer }) => [offer.offerId, offer.bouquetId])) };
      },
      readPhoto(requested, hash, version) {
        return inReadSnapshot(db, () => {
          const current = read(requested);
          const snapshot = current && snapshotFor(current, scope.locationId, now());
          const url = origin + todayPhotoPath(scope.locationId, hash);
          if (!snapshot || !version || version.generation !== generation || version.revision !== snapshot.revision ||
              !snapshot.offers.some(offer => offer.photoUrl === url)) return null;
          return projection.readPhoto?.(requested, hash, version) ?? null;
        });
      },
    };
  }

  function withdrawRevokedPhoto(db: Database, actor: CommandContext, key: PhotoKey) {
    if (!db.inTransaction) throw new CommandError('INTERNAL_ERROR');
    if (!sameScope(scope, key.scope) || key.generation !== generation) return denied();
    const previous = readState(db);
    const live = previous?.live;
    const bound = live?.reviewed.find(({ photo }) => photo.offerId === key.offerId && photo.revision === key.revision);
    if (!previous || !live || !bound) return;
    const revoked = access.readApproval(db, key);
    if (revoked?.state !== 'revoked' || !isDeepStrictEqual(revoked.approval, bound.photo)) return denied();
    const result = executeCommandInWriter(db, actor, {
      schemaVersion: 1, commandId: randomUUID(), type: commands.unpublish.type, objectId: publicationId,
      expectedVersion: previous.version, payload: { generation, liveRevision: live.snapshot.revision, offerId: key.offerId },
    }, commands.unpublish);
    if (result.outcome !== 'applied') throw new CommandError('INTERNAL_ERROR');
  }

  // Internal snapshot; the staff HTTP adapter exposes a narrower view without approval records.
  return { commands, readAuthority, source, withdrawRevokedPhoto, readState, readDraftOffer(db: Database, requested: Scope, offerId: string) {
    if (!sameScope(scope, requested)) return null;
    const state = readState(db);
    const draft = state?.draft;
    if (!draft || draft.base !== (state.live?.snapshot.revision ?? null)) return null;
    const offer = draft.offers.find(item => item.offerId === offerId);
    return offer ? { ...photoKey(offerId, draft.revision), offer } : null;
  }, readApproved(db: Database, requested: Scope) {
    const live = readLive(db, requested);
    return live ? publication(live) : null;
  } };
}
