import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { CommandContext, Data } from '../../platform/commands.js';
import { CommandError } from '../../platform/commands.js';
import { requireObject, requirePermissions } from '../../access/policy.js';
import type { MediaTarget } from '../../media/store.js';

type Target = { tenant_id: string; location_id: string; id: string; line_id: string };
const kind = 'stock-request-line';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Check both actual parent identity and child membership, not caller-supplied location/line IDs.
const relation = `FROM stock_request_photo_targets t JOIN stock_requests r
  ON r.tenant_id=t.tenant_id AND r.location_id=t.location_id AND r.id=t.request_id`;
const membership = `EXISTS(SELECT 1 FROM json_each(r.lines) l WHERE json_extract(l.value,'$.id')=t.line_id)`;

// Internal helper, called only after request INSERT inside the same command transaction.
// A line ID is local to its request. An opaque handle avoids accidental cross-request reuse.
export function createRequestPhotoTargets(db: Database, ctx: CommandContext, requestId: string, lines: readonly { id: string }[]): void {
  if (!db.inTransaction) throw new CommandError('INTERNAL_ERROR');
  const add = db.prepare('INSERT INTO stock_request_photo_targets(tenant_id,location_id,id,request_id,line_id) VALUES(?,?,?,?,?)');
  for (const line of lines) add.run(ctx.tenantId, ctx.locationId, randomUUID(), requestId, line.id);
}

export const stockRequestPhotoTarget: MediaTarget = Object.freeze<MediaTarget>({
  kind, readPermissions: ['section.stock', 'stock.read'],
  writePermissions: ['section.stock', 'stock.read', 'stock.requests.write'],
  resolve(db, ctx, id) {
    const target = db.prepare<[string, string], Target>(`SELECT t.tenant_id,t.location_id,t.id,t.line_id ${relation}
      WHERE t.tenant_id=? AND t.id=? AND ${membership}`).get(ctx.tenantId, id);
    return target ? { tenantId: target.tenant_id, locationId: target.location_id, id: target.id } : null;
  },
});

function readableRequest(db: Database, ctx: CommandContext, id: string): void {
  requirePermissions(db, ctx, ['section.stock', 'stock.read']);
  if (typeof id !== 'string' || !uuid.test(id)) throw new CommandError('VALIDATION_ERROR');
  const row = db.prepare<[string, string], { tenant_id: string; location_id: string; id: string }>(
    'SELECT tenant_id,location_id,id FROM stock_requests WHERE tenant_id=? AND id=?').get(ctx.tenantId, id);
  requireObject(ctx, id, row ? { tenantId: row.tenant_id, locationId: row.location_id, id: row.id } : null);
}

export function requestPhotoTargets(db: Database, ctx: CommandContext, requestId: string): Data {
  readableRequest(db, ctx, requestId);
  // At most 50 immutable request lines; IDs are not file access capabilities.
  const rows = db.prepare<[string, string, string], Target>(`SELECT t.id,t.line_id ${relation}
    WHERE t.tenant_id=? AND t.location_id=? AND t.request_id=? AND ${membership} ORDER BY t.line_id`)
    .all(ctx.tenantId, ctx.locationId, requestId);
  return { targets: rows.map(row => ({ id: row.id, lineId: row.line_id })) };
}

export function requestPhotos(db: Database, ctx: CommandContext, requestId: string, afterId = ''): Data {
  readableRequest(db, ctx, requestId); requirePermissions(db, ctx, ['media.read']);
  if (typeof afterId !== 'string' || (afterId !== '' && !uuid.test(afterId))) throw new CommandError('VALIDATION_ERROR');
  type Photo = { id: string; target_id: string; line_id: string; state: string; version: number };
  const rows = db.prepare<[string, string, string, string, string, string], Photo>(`SELECT m.id,m.target_id,t.line_id,m.state,m.version ${relation}
    JOIN media_uploads m ON m.tenant_id=t.tenant_id AND m.location_id=t.location_id AND m.target_kind=? AND m.target_id=t.id
    WHERE t.tenant_id=? AND t.location_id=? AND t.request_id=? AND ${membership}
      AND (m.state='linked' OR m.actor_id=?) AND m.id>? ORDER BY m.id LIMIT 101`)
    .all(kind, ctx.tenantId, ctx.locationId, requestId, ctx.actorId, afterId);
  // A durable workflow fact, not a claim that bytes still exist/pass integrity/TTL checks.
  // Use the existing media status/content operations for live availability and safe file delivery.
  return { photos: rows.slice(0, 100).map(row => ({ id: row.id, targetId: row.target_id, lineId: row.line_id,
    recordedState: row.state, version: row.version })), hasMore: rows.length > 100 };
}
