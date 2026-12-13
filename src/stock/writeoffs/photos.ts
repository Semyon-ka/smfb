import type { Database } from 'better-sqlite3';
import { requireObject, requirePermissions } from '../../access/policy.js';
import type { MediaTarget } from '../../media/store.js';
import type { CommandContext, Data } from '../../platform/commands.js';
import { readLot } from '../core.js';
import { appliedWriteoff } from './facts.js';

const kind = 'stock-writeoff';
const readPermissions = ['section.stock', 'stock.read'] as const;

export const stockWriteoffPhotoTarget: MediaTarget = Object.freeze<MediaTarget>({
  kind,
  readPermissions,
  writePermissions: [...readPermissions, 'stock.writeoff'],
  resolve(db, context, id) {
    const row = appliedWriteoff(db, context, id);
    if (!row) return null;
    readLot(db, context, row.lot_id);
    return { tenantId: row.tenant_id, locationId: row.location_id, id: row.id };
  },
});

export function writeoffPhotos(db: Database, context: CommandContext, id: string, after = ''): Data {
  requirePermissions(db, context, [...readPermissions, 'media.read']);
  requireObject(context, id, stockWriteoffPhotoTarget.resolve(db, context, id));
  const rows = db.prepare<[string, string, string, string, string, string], { id: string; state: string; version: number }>(
    `SELECT id,state,version FROM media_uploads WHERE tenant_id=? AND location_id=? AND target_kind=? AND target_id=?
      AND (state='linked' OR actor_id=?) AND id>? ORDER BY id LIMIT 101`)
    .all(context.tenantId, context.locationId, kind, id, context.actorId, after);
  return { photos: rows.slice(0, 100).map(row => ({ id: row.id, targetId: id, recordedState: row.state, version: row.version })),
    hasMore: rows.length > 100 };
}
