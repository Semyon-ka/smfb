import type { Database } from 'better-sqlite3';
import { requirePermissions, withSessionAccess } from '../access/policy.js';
import { linkedCustomer, visibleIdentity } from '../chat/identity/store.js';
import { readIncomingPhotoInSession } from '../chat/inbox/store.js';
import { exact, isUuid } from '../customers/schema.js';
import type { MediaTarget } from '../media/store.js';
import { MediaService } from '../media/store.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, Data } from '../platform/commands.js';
import { readOrderPricing } from './pricing/applications.js';
import { readReadyBouquets, releasedPriceLineIds } from './ready-bouquets.js';
import { addInboxLine, knownOrderLine, pendingInboxLineIds } from './inbox-draft-line.js';
import { readOrder } from './store.js';

const kind = 'order-line-inbox-photo';
const readRights = ['section.orders', 'orders.read'] as const;
const writeRights = [...readRights, 'orders.write'] as const;
const importRights = [...writeRights, 'media.read', 'media.write'] as const;
const fail = (code: 'FORBIDDEN' | 'NOT_FOUND' | 'VALIDATION_ERROR'): never => { throw new CommandError(code); };
type Line = { lineId: string; title: string };

export const orderInboxMediaTarget: MediaTarget = {
  kind, importOnly: true, readPermissions: readRights, writePermissions: writeRights,
  resolve(db, ctx, id) {
    return db.prepare<[string, string, string], {tenantId: string; locationId: string; id: string}>(`
      SELECT a.tenant_id AS tenantId,a.location_id AS locationId,a.media_id AS id
      FROM order_inbox_photos a JOIN orders o ON o.tenant_id=a.tenant_id AND o.location_id=a.location_id AND o.id=a.order_id
      WHERE a.tenant_id=? AND a.location_id=? AND a.media_id=?`).get(ctx.tenantId, ctx.locationId, id) ?? null;
  },
};

function customer(db: Database, ctx: CommandContext, identityId: string): string {
  requirePermissions(db, ctx, importRights);
  return linkedCustomer(db, visibleIdentity(db, ctx, identityId)) ?? fail('NOT_FOUND');
}

export function referenceOrders(db: Database, ctx: CommandContext, identityId: string, after: number) {
  const customerId = customer(db, ctx, identityId);
  const rows = db.prepare<[string, string, string, number], { id: string; number: number }>(`
    SELECT id,number FROM order_current WHERE tenant_id=? AND location_id=? AND customer_id=? AND
    effective_stage='draft' AND number>? ORDER BY number LIMIT 51`).all(ctx.tenantId, ctx.locationId, customerId, after);
  const orders = rows.slice(0, 50);
  return { orders, next: rows.length > 50 ? orders.at(-1)!.number : null };
}

export function referenceLines(db: Database, ctx: CommandContext, identityId: string, orderId: string, requireDraft = true) {
  const customerId = customer(db, ctx, identityId);
  const order = readOrderPricing(db, ctx, orderId);
  if (order.data.customerId !== customerId) return fail('FORBIDDEN');
  if (requireDraft && order.data.stage !== 'draft') return fail('NOT_FOUND');
  const price = order.data.pricing as { items: Line[] } | null;
  const items = price?.items ?? [];
  const released = new Set(releasedPriceLineIds(db, ctx, orderId, items));
  const lines = new Map(items.filter(item => !released.has(item.lineId)).map(({lineId, title}) => [lineId, {lineId, title}]));
  const ready = readReadyBouquets(db, ctx, orderId);
  for (const { lineId, name } of ready.data.items) if (!lines.has(lineId)) lines.set(lineId, { lineId, title: name });
  for (const lineId of pendingInboxLineIds(db, ctx, orderId)) lines.set(lineId, {lineId, title: 'Позиция с фото'});
  return { orderVersion: order.version, lines: [...lines.values()] };
}

export function referenceAttachments(db: Database, sessionId: string, locationId: string, orderId: string) {
  return withSessionAccess(db, sessionId, locationId, ctx => {
    requirePermissions(db, ctx, ['media.read', ...readRights]);
    readOrder(db, ctx, orderId);
    return { photos: db.prepare<[string, string, string], {id: string; lineId: string; actorId: string}>(`
      SELECT a.media_id AS id,a.line_id AS lineId,m.actor_id AS actorId
      FROM order_inbox_photos a JOIN media_uploads m ON m.tenant_id=a.tenant_id AND m.location_id=a.location_id AND m.id=a.media_id
      WHERE a.tenant_id=? AND a.location_id=? AND a.order_id=? AND m.state='linked'
      ORDER BY m.created_at,a.media_id`).all(ctx.tenantId, ctx.locationId, orderId) };
  });
}

export function referenceReceipt(db: Database, media: MediaService, sessionId: string, locationId: string,
  orderId: string, mediaId: string, commandId: string) {
  if (!isUuid(orderId) || !isUuid(mediaId) || !isUuid(commandId)) return fail('VALIDATION_ERROR');
  const receipt = withSessionAccess(db, sessionId, locationId, ctx => {
    requirePermissions(db, ctx, ['media.read', ...readRights]);
    readOrder(db, ctx, orderId);
    return db.prepare<[string, string, string, string, string, string], {id: string; lineId: string}>(`
      SELECT a.media_id AS id,a.line_id AS lineId
      FROM order_inbox_photos a JOIN media_uploads m ON m.tenant_id=a.tenant_id AND m.location_id=a.location_id AND m.id=a.media_id
      WHERE a.tenant_id=? AND a.location_id=? AND a.order_id=? AND a.media_id=? AND a.command_id=? AND
        m.actor_id=? AND m.state='linked'`).get(ctx.tenantId, ctx.locationId, orderId, mediaId, commandId, ctx.actorId) ?? fail('NOT_FOUND');
  });
  const photo = media.status(sessionId, locationId, receipt.id);
  if (photo.state !== 'linked' || photo.targetKind !== kind || photo.targetId !== receipt.id) return fail('NOT_FOUND');
  if (photo.availability !== 'available') throw new CommandError('INTERNAL_ERROR');
  return receipt;
}

const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const keys = ['identityId','sequence','revision','mediaIndex','orderId','lineId','orderVersion'];
const valid = (payload: Data): boolean => (Object.hasOwn(payload, 'createLine') ? payload.createLine === true && exact(payload, [...keys,'createLine']) : exact(payload, keys)) &&
  isUuid(payload.identityId) && isUuid(payload.orderId) && isUuid(payload.lineId) &&
  positive(payload.sequence) && positive(payload.revision) && positive(payload.orderVersion) &&
  Number.isInteger(payload.mediaIndex) && Number(payload.mediaIndex) >= 0 && Number(payload.mediaIndex) <= 15;

export function importOrderInboxPhoto(db: Database, media: MediaService, sessionId: string, locationId: string,
  identityId: string, input: unknown, cancellation: Readonly<{ signal: AbortSignal; deadline: number }>, correlationId: string) {
  return media.importLinked(sessionId, locationId, input, kind, payload => valid(payload) && payload.identityId === identityId,
    (ctx, { payload }) => {
      const current = referenceLines(db, ctx, identityId, payload.orderId as string, false);
      if (!payload.createLine && !current.lines.some(line => line.lineId === payload.lineId)) return fail('NOT_FOUND');
      return readIncomingPhotoInSession(db, ctx, { identityId, sequence: payload.sequence as number,
        revision: payload.revision as number, mediaIndex: payload.mediaIndex as number });
    },
    (ctx, { commandId, objectId, payload }, source) => {
      // Only a new attachment needs the picker snapshot version; the exact retry still checks current access and membership.
      const current = readOrder(db, ctx, payload.orderId as string);
      const orderId = payload.orderId as string, lineId = payload.lineId as string;
      if (current.data.stage !== 'draft' || current.version !== payload.orderVersion ||
          payload.createLine && knownOrderLine(db, ctx, orderId, lineId)) fail('VALIDATION_ERROR');
      db.prepare(`INSERT INTO order_inbox_photos (tenant_id,location_id,media_id,order_id,line_id,identity_id,
        message_sequence,message_revision,media_index,source_sequence,command_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(ctx.tenantId, ctx.locationId, objectId, payload.orderId, payload.lineId, identityId,
          payload.sequence, payload.revision, payload.mediaIndex, source.eventSequence, commandId);
      if (payload.createLine) addInboxLine(db, ctx, orderId, lineId, current.version, objectId, commandId);
    }, cancellation, { correlationId });
}
