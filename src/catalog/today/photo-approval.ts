import type { Database } from 'better-sqlite3';
import { withSessionAccess } from '../../access/policy.js';
import type { MediaService } from '../../media/store.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext } from '../../platform/commands.js';
import { isUuid } from '../../stock/schema.js';
import { requireTodayPublicationAccess } from '../../access/today-publication.js';
import type { ReadOwnerAccountId } from '../../access/today-publication.js';
import { localPhotoHash } from './photo-path.js';
import type { openTodayProjection } from './projection.js';
import { decimal } from './snapshot.js';
import type { Scope } from './snapshot.js';

export type TodayPhotoKey = Readonly<{
  scope: Scope; offerId: string; generation: string; revision: string;
}>;
export type TodayPrivatePhoto = Readonly<{ mediaId: string; targetKind: string; targetId: string }>;
export type TodayPhotoApproval = Readonly<TodayPhotoKey & {
  source: Readonly<TodayPrivatePhoto & { hash: string }>;
  photoUrl: string;
  approvedBy: string;
}>;
export type TodayPhotoApprovalRecord =
  | Readonly<{ state: 'approved'; approval: TodayPhotoApproval }>
  | Readonly<{ state: 'revoked'; approval: TodayPhotoApproval; revokedBy: string }>;

// All calls run inside the same product writer transaction as the policy check.
// The repository owns the offer/revision relation, source admission and durable audit.
// Key by the entire TodayPhotoKey, with one approval or tombstone per exact key.
export type TodayPhotoApprovalRepository = Readonly<{
  readCurrentOffer(db: Database, scope: Scope, offerId: string): Readonly<TodayPhotoKey & {
    source: TodayPrivatePhoto | null;
  }> | null;
  readApproval(db: Database, key: TodayPhotoKey): TodayPhotoApprovalRecord | null;
  insertApproval(db: Database, approval: TodayPhotoApproval): void;
  markRevoked(db: Database, key: TodayPhotoKey, revokedBy: string): void;
}>;

type Dependencies = Readonly<{
  scope: Scope;
  readOwnerAccountId: ReadOwnerAccountId;
  repository: TodayPhotoApprovalRepository;
  media: Pick<MediaService, 'readLinked'>;
  projection: Pick<ReturnType<typeof openTodayProjection>, 'stagePhoto'>;
}>;
type ExpectedOffer = Omit<TodayPhotoKey, 'scope'>;

const sameScope = (a: Scope, b: Scope) => a.tenantId === b.tenantId && a.locationId === b.locationId &&
  a.siteId === b.siteId && a.profile === b.profile && a.origin === b.origin;
const sameRevision = (a: TodayPhotoKey, b: TodayPhotoKey) => sameScope(a.scope, b.scope) &&
  a.offerId === b.offerId && a.generation === b.generation && a.revision === b.revision;
const sameSource = (a: TodayPrivatePhoto, b: TodayPrivatePhoto) => a.mediaId === b.mediaId &&
  a.targetKind === b.targetKind && a.targetId === b.targetId;

export function createTodayPhotoApproval(db: Database, dependencies: Dependencies) {
  const { repository, media, projection, readOwnerAccountId } = dependencies;
  const scope = Object.freeze({ ...dependencies.scope });
  if (scope.profile !== 'standalone_smfb') throw new CommandError('VALIDATION_ERROR');

  function keyFor({ offerId, generation, revision }: ExpectedOffer): TodayPhotoKey {
    if (typeof offerId !== 'string' || !offerId.trim() || typeof generation !== 'string' ||
      !/^[A-Za-z0-9._-]+$/.test(generation) || !decimal(revision)) throw new CommandError('VALIDATION_ERROR');
    return Object.freeze({ scope, offerId, generation, revision });
  }

  function authorize<T>(sessionId: string, work: (context: CommandContext) => T): T {
    return withSessionAccess(db, sessionId, scope.locationId, context => {
      if (context.tenantId !== scope.tenantId) throw new CommandError('FORBIDDEN');
      requireTodayPublicationAccess(db, context, readOwnerAccountId);
      return work(context);
    });
  }

  function current(key: TodayPhotoKey) {
    const offer = repository.readCurrentOffer(db, scope, key.offerId);
    if (offer && (!sameScope(offer.scope, scope) || offer.offerId !== key.offerId)) throw new CommandError('FORBIDDEN');
    return offer && sameRevision(offer, key) ? offer : null;
  }

  function approvalFor(key: TodayPhotoKey) {
    const record = repository.readApproval(db, key);
    if (record && (!sameRevision(record.approval, key) ||
      !localPhotoHash(record.approval.photoUrl, scope.origin, scope.locationId))) throw new CommandError('INTERNAL_ERROR');
    return record;
  }

  return Object.freeze({
    preview(sessionId: string, expected: ExpectedOffer) {
      const key = keyFor(expected);
      return authorize(sessionId, context => {
        const source = current(key)?.source;
        if (!source) throw new CommandError('NOT_FOUND');
        return media.readLinked(context, source.mediaId, source.targetKind, source.targetId);
      });
    },
    async approve(sessionId: string, expected: ExpectedOffer, mediaId?: string) {
      const key = keyFor(expected);
      if (mediaId !== undefined && !isUuid(mediaId)) throw new CommandError('VALIDATION_ERROR');
      const inspect = (context: CommandContext) => {
        const offer = current(key);
        if (!offer) return { outcome: 'stale' } as const;
        const source = offer.source;
        if (!source || (mediaId !== undefined && source.mediaId !== mediaId)) throw new CommandError('FORBIDDEN');
        const image = media.readLinked(context, source.mediaId, source.targetKind, source.targetId);
        const binding = { ...source, hash: image.hash };
        const prior = approvalFor(key);
        if (prior?.state === 'revoked') return { outcome: 'revoked' } as const;
        if (prior?.state === 'approved') {
          if (!sameSource(prior.approval.source, binding) || prior.approval.source.hash !== binding.hash) {
            return { outcome: 'stale' } as const;
          }
          return { outcome: 'replayed', approval: prior.approval } as const;
        }
        return { outcome: 'ready', source: binding, image } as const;
      };
      const initial = authorize(sessionId, inspect);
      if (initial.outcome !== 'ready') return initial;
      const photoUrl = await projection.stagePhoto(key.generation, initial.image.bytes);
      if (photoUrl !== null && !localPhotoHash(photoUrl, scope.origin, scope.locationId)) throw new CommandError('INTERNAL_ERROR');

      return authorize(sessionId, context => {
        const latest = inspect(context);
        if (latest.outcome !== 'ready') return latest;
        if (!photoUrl || !sameSource(initial.source, latest.source) || initial.source.hash !== latest.source.hash) {
          return { outcome: 'stale' } as const;
        }
        const approval: TodayPhotoApproval = Object.freeze({
          ...key, source: Object.freeze(latest.source), photoUrl, approvedBy: context.actorId,
        });
        repository.insertApproval(db, approval);
        return { outcome: 'approved', approval } as const;
      });
    },

    revoke(sessionId: string, expected: ExpectedOffer) {
      const key = keyFor(expected);
      return authorize(sessionId, context => {
        const record = approvalFor(key);
        if (!record) return { outcome: 'not_found' } as const;
        if (record.state === 'revoked') return { outcome: 'replayed' } as const;
        repository.markRevoked(db, key, context.actorId);
        return { outcome: 'revoked' } as const;
      });
    },
  });
}
