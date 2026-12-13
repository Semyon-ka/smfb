import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { requirePermissions, TODAY_PHOTO_ATTACH_PERMISSION, withSessionAccess } from '../../access/policy.js';
import type { ReadOwnerAccountId } from '../../access/today-publication.js';
import { MediaService } from '../../media/store.js';
import { sendMediaPreview } from '../../media/http.js';
import type { MediaTarget } from '../../media/store.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext } from '../../platform/commands.js';
import { exact, isUuid, record } from '../../stock/schema.js';
import { createTodayPhotoApproval } from './photo-approval.js';
import type { TodayPhotoKey } from './photo-approval.js';
import { bindTodayPhotoSource, ensureTodayPhotoSource, insertTodayPhotoApproval, readTodayPhotoApproval,
  readTodayPhotoSource, readTodayPhotoTarget, revokeTodayPhotoApproval, TODAY_PHOTO_TARGET } from './photo-approval-store.js';
import type { openTodayProjection } from './projection.js';
import { decimal } from './snapshot.js';
import { todayPublicationPhotoOutcome } from './publication.js';
import type { Scope } from './snapshot.js';

export type TodayPhotoStaffOptions = Readonly<{
  scope: Scope;
  readDraftOffer(db: Database, scope: Scope, offerId: string): TodayPhotoKey | null;
  projection: Pick<ReturnType<typeof openTodayProjection>, 'stagePhoto'>;
  publication?: Readonly<{
    withdrawRevokedPhoto(db: Database, actor: CommandContext, key: TodayPhotoKey): void;
    materialize(): void;
  }>;
}>;

const readPermissions = ['section.stock', 'bouquets.read'] as const;
const writePermissions = ['section.stock', TODAY_PHOTO_ATTACH_PERMISSION] as const;
const sameScope = (a: Scope, b: Scope) => a.tenantId === b.tenantId && a.locationId === b.locationId &&
  a.siteId === b.siteId && a.profile === b.profile && a.origin === b.origin;

export function createTodayPhotoStaff(db: Database, options: TodayPhotoStaffOptions, readOwnerAccountId: ReadOwnerAccountId) {
  const scope = Object.freeze({ ...options.scope });
  if (scope.profile !== 'standalone_smfb' || URL.parse(scope.origin)?.origin !== scope.origin ||
      !scope.origin.startsWith('https://') || !scope.siteId.trim()) throw new Error('INVALID_TODAY_SCOPE');

  function current(connection: Database, requested: Scope, offerId: string) {
    if (!sameScope(requested, scope)) return null;
    const draft = options.readDraftOffer(connection, scope, offerId);
    return draft && sameScope(draft.scope, scope) && draft.offerId === offerId ? draft : null;
  }

  const mediaTarget: MediaTarget = {
    kind: TODAY_PHOTO_TARGET, readPermissions, writePermissions,
    resolve(connection, context, id) {
      if (context.tenantId !== scope.tenantId || context.locationId !== scope.locationId) return null;
      const row = readTodayPhotoTarget(connection, scope.tenantId, id);
      if (!row || row.location_id !== scope.locationId || row.site_id !== scope.siteId ||
          row.profile !== scope.profile || row.origin !== scope.origin) return null;
      const draft = current(connection, scope, row.offer_id);
      return draft?.generation === row.generation && draft.revision === row.revision
        ? { tenantId: scope.tenantId, locationId: scope.locationId, id: row.id } : null;
    },
    onLink(connection, context, targetId, mediaId) {
      const row = readTodayPhotoTarget(connection, context.tenantId, targetId);
      if (!row) throw new CommandError('FORBIDDEN');
      bindTodayPhotoSource(connection, row, mediaId, context.actorId);
    },
  };
  const media = new MediaService(db, [mediaTarget]);
  const approval = createTodayPhotoApproval(db, {
    scope, readOwnerAccountId, media, projection: options.projection,
    repository: {
      readCurrentOffer(connection, requested, offerId) {
        const draft = current(connection, requested, offerId);
        if (!draft) return null;
        const row = readTodayPhotoSource(connection, draft);
        const source = row?.media_id ? { mediaId: row.media_id, targetKind: TODAY_PHOTO_TARGET, targetId: row.id } : null;
        return { ...draft, source };
      },
      readApproval: readTodayPhotoApproval, insertApproval: insertTodayPhotoApproval,
      markRevoked(connection, key, actorId) {
        revokeTodayPhotoApproval(connection, key, actorId);
        options.publication?.withdrawRevokedPhoto(connection, { tenantId: scope.tenantId, locationId: scope.locationId, actorId }, key);
      },
    },
  });

  function install(api: FastifyInstance) {
    api.get<{ Querystring: Record<string, unknown> }>('/today/photo-preview', (request, reply) => {
      const key = request.query;
      if (Object.keys(key).length !== 3 || !['offerId', 'generation', 'revision'].every(field => Object.hasOwn(key, field)) ||
          typeof key.offerId !== 'string' ||
          key.offerId.length > 128 || typeof key.generation !== 'string' || key.generation.length > 128 ||
          typeof key.revision !== 'string' || key.revision.length > 128) throw new CommandError('VALIDATION_ERROR');
      const { offerId, generation, revision } = key;
      const sessionId = request.session.sessionId;
      return sendMediaPreview(db, sessionId, scope.locationId, reply,
        () => approval.preview(sessionId, { offerId, generation, revision }));
    });
    api.post('/today/photo-commands', async (request, reply) => {
      const body = request.body;
      const base = ['action', 'offerId', 'generation', 'revision'];
      if (!record(body)) throw new CommandError('VALIDATION_ERROR');
      const action = body.action;
      const withMedia = action === 'approve' && Object.hasOwn(body, 'mediaId');
      if ((action !== 'approve' && action !== 'prepare' && action !== 'revoke') ||
        !exact(body, withMedia ? [...base, 'mediaId'] : base) ||
        typeof body.offerId !== 'string' || body.offerId.length > 128 || !body.offerId || body.offerId !== body.offerId.trim() ||
        typeof body.generation !== 'string' || body.generation.length > 128 || !/^[A-Za-z0-9._-]+$/.test(body.generation) ||
        !decimal(body.revision) || body.revision.length > 128 || (withMedia && !isUuid(body.mediaId))) {
        throw new CommandError('VALIDATION_ERROR');
      }
      const key = { scope, offerId: body.offerId, generation: body.generation, revision: body.revision };
      const sessionId = request.session.sessionId;
      if (action === 'approve') {
        const result = await approval.approve(sessionId, key, withMedia ? body.mediaId as string : undefined);
        if (options.publication) {
          const outcome = todayPublicationPhotoOutcome(result);
          return reply.code(outcome.outcome === 'version_conflict' ? 409 : 200).send(outcome);
        }
        return reply.code(result.outcome === 'stale' || result.outcome === 'revoked' ? 409 : 200).send({ outcome: result.outcome });
      }
      if (action === 'revoke') {
        const result = approval.revoke(sessionId, key);
        if (result.outcome !== 'not_found') options.publication?.materialize();
        return reply.code(result.outcome === 'not_found' ? 404 : 200).send(result);
      }
      const result = withSessionAccess(db, sessionId, scope.locationId, context => {
        if (context.tenantId !== scope.tenantId) throw new CommandError('FORBIDDEN');
        requirePermissions(db, context, [...writePermissions, 'media.write']);
        const draft = current(db, scope, key.offerId);
        if (!draft || draft.generation !== key.generation || draft.revision !== key.revision) return { outcome: 'stale' };
        return { outcome: 'prepared', targetKind: TODAY_PHOTO_TARGET,
          targetId: ensureTodayPhotoSource(db, key, context.actorId) };
      });
      return reply.code(result.outcome === 'stale' ? 409 : 200).send(result);
    });
  }

  return { mediaTarget, install };
}
