import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { todayCatalog } from './catalog.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { readAccess, TODAY_PHOTO_ATTACH_PERMISSION, withSessionAccess } from '../../access/policy.js';
import type { CommandContext } from '../../platform/commands.js';
import { listCatalogVariantOptions } from '../variant-price-store.js';
import { eligibleReadyBouquetIds } from '../../orders/ready-bouquets.js';
import { isUuid } from '../../stock/schema.js';
import { requireTodayPublicationAccess } from '../../access/today-publication.js';
import type { ReadOwnerAccountId } from '../../access/today-publication.js';
import { CommandError, parseCommand } from '../../platform/commands.js';
import { readTodayPhotoApproval, readTodayPhotoSource } from './photo-approval-store.js';
import type { TodayPhotoStaffOptions } from './photo-staff.js';
import { openTodayProjection } from './projection.js';
import { createTodayPublication, todayPublicationTypes } from './publication.js';
import { requireDistinctTodayFiles } from './projection-files.js';
import { snapshotFor } from './snapshot.js';

type PublicationOptions = Parameters<typeof createTodayPublication>[0];

// Opt-in standalone composition. The caller owns both connections and the recovery admission.
export function createStandaloneToday(db: Database, projectionDb: Database, options: PublicationOptions,
  readOwnerAccountId: ReadOwnerAccountId) {
  requireDistinctTodayFiles(db, projectionDb);
  const scope = Object.freeze({ ...options.scope });
  const now = options.now ?? Date.now;
  const publication = createTodayPublication({ ...options, scope }, {
    requireTodayPublicationAccess, readOwnerAccountId, readApproval: readTodayPhotoApproval, catalog: todayCatalog,
  });
  const projection = openTodayProjection(projectionDb, scope, scope, requested => publication.readAuthority(db, requested));

  function materialize(): void {
    if (db.inTransaction) throw new CommandError('INTERNAL_ERROR');
    const approved = publication.readApproved(db, scope);
    const snapshot = approved && snapshotFor(approved, scope.locationId, now());
    if (!approved || !snapshot) return;
    const outcome = projection.publish(approved.generation, snapshot);
    if (outcome !== 'applied' && outcome !== 'replayed') throw new CommandError('TEMPORARILY_BUSY');
  }

  const photoStaff: TodayPhotoStaffOptions = {
    scope, readDraftOffer: publication.readDraftOffer, projection,
    publication: { withdrawRevokedPhoto: publication.withdrawRevokedPhoto, materialize },
  };
  function execute(sessionId: string, action: keyof typeof publication.commands, command: unknown,
    commandOptions?: Parameters<typeof executeSessionCommand>[5]) {
    const result = executeSessionCommand(db, sessionId, scope.locationId, command, publication.commands[action], commandOptions);
    if (result.outcome === 'applied' && (action === 'publish' || action === 'unpublish')) materialize();
    return result;
  }

  const source = publication.source(db, projection.source);
  function capabilities(actor: CommandContext) {
    if (actor.tenantId !== scope.tenantId || actor.locationId !== scope.locationId) throw new CommandError('FORBIDDEN');
    const { permissions } = readAccess(db, actor);
    let manage = true;
    try { requireTodayPublicationAccess(db, actor, readOwnerAccountId); }
    catch (error) {
      if (!(error instanceof CommandError) || error.code !== 'FORBIDDEN') throw error;
      manage = false;
    }
    const has = (required: readonly (typeof permissions)[number][]) => required.every(right => permissions.includes(right));
    return {
      manage,
      edit: manage && has(['section.stock', 'stock.read', 'bouquets.read']),
      attach: has(['section.stock', TODAY_PHOTO_ATTACH_PERMISSION, 'media.write']),
      approvePhoto: manage && has(['section.stock', 'bouquets.read', 'media.read']),
    };
  }
  const canOpenStaff = (actor: CommandContext) => {
    const rights = capabilities(actor);
    return rights.manage || rights.attach;
  };
  function readStaff(actor: CommandContext) {
    const rights = capabilities(actor);
    if (!rights.manage && !rights.attach) throw new CommandError('FORBIDDEN');
    const current = publication.readState(db);
    const draft = current?.draft;
    const live = rights.manage ? current?.live : null;
    const scopeLive = current?.live?.snapshot.revision ?? null;
    const ready = eligibleReadyBouquetIds(db, scope, live?.reviewed.map(({ offer }) => offer.bouquetId) ?? []);
    return {
      publicationId: options.publicationId, generation: options.generation, version: current?.version ?? 0, rights,
      draft: draft ? { revision: draft.revision, reviewed: draft.reviewed !== null, stale: draft.base !== scopeLive,
        offers: draft.offers.map(offer => {
          const key = { scope, offerId: offer.offerId, generation: options.generation, revision: draft.revision };
          const approval = readTodayPhotoApproval(db, key);
          const photo: 'approved' | 'revoked' | 'linked' | 'missing' =
            approval?.state ?? (readTodayPhotoSource(db, key)?.media_id ? 'linked' : 'missing');
          const { offerId, cardId, variantId, variantRevision, bouquetId, title, sizeLabel, priceMinor } = offer;
          return { offerId, title, sizeLabel, priceMinor: rights.edit ? priceMinor : null, photo,
            selection: rights.edit && cardId ? { offerId, cardId, variantId, variantRevision, bouquetId } : null };
        }),
      } : null,
      live: live ? { revision: live.snapshot.revision, available: source.read(scope) !== null,
        offers: live.reviewed.map(({ offer }) => ({ offerId: offer.offerId, title: offer.title, sizeLabel: offer.sizeLabel,
          priceMinor: offer.priceMinor, available: ready.has(offer.bouquetId) })),
      } : null,
    };
  }
  return {
    source, photoStaff, materialize, execute, canOpenStaff, readStaff,
    installStaff(api: FastifyInstance) {
      api.get('/today/publication', request => withSessionAccess(db, request.session.sessionId, scope.locationId, actor => {
        if (Object.keys(request.query as object).length) throw new CommandError('VALIDATION_ERROR');
        return readStaff(actor);
      }));
      api.get<{ Querystring: Record<string, unknown> }>('/today/publication/variants', request =>
        withSessionAccess(db, request.session.sessionId, scope.locationId, actor => {
          if (!capabilities(actor).edit) throw new CommandError('FORBIDDEN');
          const after = request.query.after ?? '';
          if (Object.keys(request.query).some(key => key !== 'after') || (after !== '' && !isUuid(after))) {
            throw new CommandError('VALIDATION_ERROR');
          }
          return listCatalogVariantOptions(db, actor, after);
        }));
      api.post('/today/publication/commands', (request, reply) => {
        const command = parseCommand(request.body);
        const action = (Object.keys(todayPublicationTypes) as (keyof typeof todayPublicationTypes)[])
          .find(key => todayPublicationTypes[key] === command.type);
        if (!action) throw new CommandError('VALIDATION_ERROR');
        const result = execute(request.session.sessionId, action, command, { correlationId: request.id });
        return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
      });
    },
  };
}

export type TodayStaffState = ReturnType<ReturnType<typeof createStandaloneToday>['readStaff']>;
