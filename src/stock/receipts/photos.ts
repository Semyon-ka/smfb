import type { Database } from 'better-sqlite3';
import type { CommandContext, Data } from '../../platform/commands.js';
import { CommandError } from '../../platform/commands.js';
import { requirePermissions } from '../../access/policy.js';
import type { MediaTarget } from '../../media/store.js';
import { requireWarehouseDetails } from '../requests/visibility-policy.js';
import { isUuid } from '../schema.js';
import { readReceipt } from './store.js';

export const receiptPhotoTarget: MediaTarget = Object.freeze<MediaTarget>({
  kind: 'stock-receipt', readPermissions: ['section.stock', 'stock.read'], writePermissions: ['section.stock', 'stock.read', 'stock.intake'],
  resolve(db, ctx, id) {
    requireWarehouseDetails(db, ctx);
    const row = db.prepare<[string, string], { tenant_id: string; location_id: string; id: string }>(`SELECT r.tenant_id,r.location_id,r.id FROM stock_receipts r JOIN stock_lots l
      ON l.tenant_id=r.tenant_id AND l.origin_location_id=r.location_id AND l.id=r.id WHERE r.tenant_id=? AND r.id=?`).get(ctx.tenantId, id);
    return row ? { tenantId: row.tenant_id, locationId: row.location_id, id: row.id } : null;
  },
});
export function receiptPhotos(db: Database, ctx: CommandContext, id: string, after = ''): Data {
  readReceipt(db, ctx, id); requirePermissions(db, ctx, ['media.read']); if (after !== '' && !isUuid(after)) throw new CommandError('VALIDATION_ERROR');
  const rows = db.prepare<[string, string, string, string, string], { id: string; state: string; version: number }>(
    `SELECT id,state,version FROM media_uploads WHERE tenant_id=? AND location_id=? AND target_kind='stock-receipt' AND target_id=?
      AND (state='linked' OR actor_id=?) AND id>? ORDER BY id LIMIT 101`).all(ctx.tenantId, ctx.locationId, id, ctx.actorId, after);
  return { photos: rows.slice(0, 100).map(row => ({ id: row.id, targetId: id, recordedState: row.state, version: row.version })), hasMore: rows.length > 100 };
}
