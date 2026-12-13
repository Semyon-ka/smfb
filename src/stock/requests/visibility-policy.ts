import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext } from '../../platform/commands.js';

export function warehouse(db: Database, ctx: CommandContext): boolean {
  const row = db.prepare<[string, string], { kind: string }>('SELECT kind FROM locations WHERE tenant_id=? AND id=?').get(ctx.tenantId, ctx.locationId);
  if (!row) throw new CommandError('FORBIDDEN');
  return row.kind === 'warehouse';
}
// Raw warehouse history (including old receipts) exposes physical stock. It therefore always needs
// administrative detail rights, even when today's hold is zero. Role names are not capabilities.
export function requireWarehouseDetails(db: Database, ctx: CommandContext): void {
  if (warehouse(db, ctx)) requirePermissions(db, ctx, ['stock.hidden.read']);
}
export function freeQuantity(db: Database, ctx: CommandContext, lotId: string): number {
  return db.prepare<[string, string, string], { n: number }>(`SELECT coalesce(SUM(
    CASE WHEN to_kind='free' THEN quantity ELSE 0 END - CASE WHEN from_kind='free' THEN quantity ELSE 0 END),0) n
    FROM stock_movements WHERE tenant_id=? AND location_id=? AND lot_id=?`).get(ctx.tenantId, ctx.locationId, lotId)!.n;
}
export function heldQuantity(db: Database, ctx: CommandContext, lotId: string): number {
  return db.prepare<[string, string, string], { quantity: number }>(`SELECT quantity FROM stock_private_holds
    WHERE tenant_id=? AND location_id=? AND lot_id=? ORDER BY lot_version DESC LIMIT 1`).get(ctx.tenantId, ctx.locationId, lotId)?.quantity ?? 0;
}
