import type { Database } from 'better-sqlite3';
import type { CommandContext } from '../../platform/commands.js';

type Writeoff = { tenant_id: string; location_id: string; id: string; lot_id: string; actor_id: string;
  lot_version: number; quantity: number; from_used: number; sequence: number; reason: string; occurred_at: string };

const appliedFacts = `SELECT c.tenant_id,c.location_id,c.command_id AS id,c.object_id AS lot_id,
    c.actor_id,m.lot_version,m.quantity,m.from_used,m.sequence,m.reason,c.occurred_at
  FROM commands c JOIN command_audit a ON a.tenant_id=c.tenant_id AND a.command_id=c.command_id
    AND a.location_id=c.location_id AND a.actor_id=c.actor_id AND a.type=c.type AND a.object_id=c.object_id
    AND a.from_version=c.expected_version AND a.to_version=c.result_version AND a.occurred_at=c.occurred_at
  JOIN stock_movements m ON m.tenant_id=c.tenant_id AND m.command_id=c.command_id
    AND m.location_id=c.location_id AND m.command_location_id=c.location_id AND m.actor_id=c.actor_id
    AND m.lot_id=c.object_id AND m.lot_version=c.result_version AND m.line_number=0
    AND m.kind='write_off' AND m.from_kind='free' AND m.to_kind IS NULL
  WHERE c.tenant_id=? AND c.location_id=? AND c.type='stock.writeoff' AND c.outcome='applied'`;

export function appliedWriteoff(db: Database, context: CommandContext, id: string): Writeoff | undefined {
  return db.prepare<[string, string, string], Writeoff>(`${appliedFacts} AND c.command_id=?`).get(context.tenantId, context.locationId, id);
}

export function ownWriteoffPage(db: Database, context: CommandContext, before: number | null): Writeoff[] {
  return db.prepare<[string, string, string, number | null, number | null], Writeoff>(
    `${appliedFacts} AND c.actor_id=? AND (? IS NULL OR m.sequence<?) ORDER BY m.sequence DESC LIMIT 101`)
    .all(context.tenantId, context.locationId, context.actorId, before, before);
}
