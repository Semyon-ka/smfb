import type { Database } from 'better-sqlite3';
import { readAccess, requirePermissions } from '../access/policy.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, CommandDefinition } from '../platform/commands.js';
import type { Data } from '../platform/commands.js';
import { exact, isUuid } from '../customers/schema.js';
import { readOrder } from './store.js';

// A line ceases to be a placeholder when its own ID first reaches the ordinary pricing ledger.
const pending = `FROM order_draft_reference_lines d WHERE d.tenant_id=? AND d.location_id=? AND d.order_id=?
  AND NOT EXISTS(SELECT 1 FROM order_draft_reference_line_discards x
    WHERE x.tenant_id=d.tenant_id AND x.order_id=d.order_id AND x.line_id=d.line_id)
  AND NOT EXISTS(SELECT 1 FROM order_price_applications p,json_each(p.items) item
    WHERE p.tenant_id=d.tenant_id AND p.location_id=d.location_id AND p.order_id=d.order_id AND p.version>d.version
      AND json_extract(item.value,'$.lineId')=d.line_id)`;

export function pendingInboxLineIds(db: Database, ctx: CommandContext, orderId: string): string[] {
  return db.prepare<[string, string, string], {line_id: string}>(`SELECT d.line_id ${pending} ORDER BY d.version`)
    .all(ctx.tenantId, ctx.locationId, orderId).map(row => row.line_id);
}

export function knownOrderLine(db: Database, ctx: CommandContext, orderId: string, lineId: string): boolean {
  const identity = {tenant: ctx.tenantId, point: ctx.locationId, orderId, lineId};
  return !!db.prepare(`
    SELECT 1 FROM order_draft_reference_lines WHERE tenant_id=@tenant AND location_id=@point AND order_id=@orderId AND line_id=@lineId
    UNION ALL SELECT 1 FROM order_ready_bouquets WHERE tenant_id=@tenant AND location_id=@point AND order_id=@orderId AND line_id=@lineId
    UNION ALL SELECT 1 FROM order_price_applications p,json_each(p.items) item
      WHERE p.tenant_id=@tenant AND p.location_id=@point AND p.order_id=@orderId AND json_extract(item.value,'$.lineId')=@lineId
    LIMIT 1`).get(identity);
}

export function containsDiscardedInboxLine(db: Database, ctx: CommandContext, orderId: string, lines: readonly Data[]): boolean {
  return !!db.prepare(`SELECT 1 FROM order_draft_reference_line_discards
    WHERE tenant_id=? AND location_id=? AND order_id=? AND line_id IN (SELECT value FROM json_each(?)) LIMIT 1`)
    .get(ctx.tenantId, ctx.locationId, orderId, JSON.stringify(lines.map(line => line.lineId)));
}

function advanceDraftVersion(db: Database, ctx: CommandContext, orderId: string, version: number) {
  const updated = db.prepare(`UPDATE orders SET version=version+1 WHERE tenant_id=? AND location_id=? AND id=? AND version=? AND stage='draft'`)
    .run(ctx.tenantId, ctx.locationId, orderId, version);
  if (updated.changes !== 1) throw new CommandError('VALIDATION_ERROR');
}

export function addInboxLine(db: Database, ctx: CommandContext, orderId: string, lineId: string, version: number, mediaId: string, commandId: string) {
  advanceDraftVersion(db, ctx, orderId, version);
  db.prepare(`INSERT INTO order_draft_reference_lines (tenant_id,location_id,order_id,line_id,version,media_id,command_id,actor_id,occurred_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, orderId, lineId, version + 1, mediaId, commandId, ctx.actorId, new Date().toISOString());
}

export const discardInboxLine: CommandDefinition = {
  type: 'order.reference.line.discard',
  validate: payload => exact(payload, ['lineId']) && isUuid(payload.lineId),
  authorize(db, ctx, cmd) {
    requirePermissions(db, ctx, ['section.orders','orders.read','orders.write']);
    readOrder(db, ctx, cmd.objectId);
    return true;
  },
  read: (db, ctx, cmd) => readOrder(db, ctx, cmd.objectId),
  apply(db, ctx, cmd, current) {
    const lineId = cmd.payload.lineId as string;
    if (current?.data.stage !== 'draft' || !pendingInboxLineIds(db, ctx, cmd.objectId).includes(lineId)) {
      throw new CommandError('VALIDATION_ERROR');
    }
    advanceDraftVersion(db, ctx, cmd.objectId, cmd.expectedVersion);
    db.prepare(`INSERT INTO order_draft_reference_line_discards (tenant_id,location_id,order_id,line_id,version,command_id,actor_id,occurred_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, cmd.objectId, lineId, cmd.expectedVersion + 1,
        cmd.commandId, ctx.actorId, new Date().toISOString());
  },
  project(db, ctx, cmd, data) {
    readOrder(db, ctx, cmd.objectId);
    return data;
  },
};

export function orderInboxLineReferences(db: Database, ctx: CommandContext, orderId: string, itemIds: readonly string[]): Data[] {
  const unpriced = new Set(pendingInboxLineIds(db, ctx, orderId));
  const readable = readAccess(db, ctx).permissions.includes('media.read');
  const latest = db.prepare<[string, string, string, string], { id: string }>(`
    SELECT r.media_id AS id FROM order_inbox_photos r
    JOIN media_uploads m ON m.tenant_id=r.tenant_id AND m.location_id=r.location_id AND m.id=r.media_id
    WHERE r.tenant_id=? AND r.location_id=? AND r.order_id=? AND r.line_id=? AND m.state='linked'
    ORDER BY m.created_at DESC,r.media_id DESC LIMIT 1`);
  const result: Data[] = [];
  for (const lineId of new Set([...itemIds, ...unpriced])) {
    const photoId = readable ? latest.get(ctx.tenantId, ctx.locationId, orderId, lineId)?.id ?? null : null;
    if (photoId || unpriced.has(lineId)) result.push({lineId, draft: unpriced.has(lineId), photoId});
  }
  return result;
}
