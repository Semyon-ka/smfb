import type { Database } from 'better-sqlite3';
import type { CommandContext } from '../../platform/commands.js';

type ShortageRow = {
  productId: string; occurredAt: string; units: number;
};

// The caller checks live stock rights. Only a committed count with its actual ledger deduction is eligible.
export function readCountShortage(db: Database, context: CommandContext, countId: string) {
  return db.prepare<[string, string, string], ShortageRow>(`
    SELECT l.product_id AS productId,
      d.occurred_at AS occurredAt, m.quantity AS units
    FROM stock_counts d
    JOIN commands c ON c.tenant_id=d.tenant_id AND c.location_id=d.location_id AND c.command_id=d.id
      AND c.type='stock.count' AND c.outcome='applied'
    JOIN stock_movements m ON m.tenant_id=d.tenant_id AND m.location_id=d.location_id AND m.command_id=d.id
      AND m.lot_id=d.lot_id AND m.line_number=0 AND m.from_used=d.was_assembled AND m.kind='stock_count_shortage' AND m.quantity=-d.delta_units
    JOIN stock_lots l ON l.tenant_id=d.tenant_id AND l.id=d.lot_id
    WHERE d.tenant_id=? AND d.location_id=? AND d.id=? AND d.delta_units<0
  `).get(context.tenantId, context.locationId, countId);
}
