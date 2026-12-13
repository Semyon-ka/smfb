import type {Database} from 'better-sqlite3';
import {CommandError} from '../platform/commands.js';
import type {CommandContext} from '../platform/commands.js';
import {privateCashMovementType} from './schema.js';

export function cashPayoutsAfterCount(db: Database, context: CommandContext, countId: string): bigint {
  const scope: [string, string] = [context.tenantId, context.locationId];
  const present = db.prepare(`SELECT 1 FROM cash_events WHERE tenant_id=? AND location_id=? AND kind=? LIMIT 1`)
    .get(...scope, privateCashMovementType);
  if (!present) return 0n;
  // Counts and private movements share the register version. Existing counts keep their persisted values.
  const anchor = db.prepare<[string, string, string], {version: number}>(`
    SELECT version FROM cash_events WHERE tenant_id=? AND location_id=? AND count_id=?
  `).get(...scope, countId);
  if (!anchor) throw new CommandError('INTERNAL_ERROR');
  const rows = db.prepare<[string, string, string, number], {amount: string | null}>(`
    SELECT CAST(p.amount_minor AS TEXT) AS amount
    FROM cash_events e LEFT JOIN staff_manual_payment_entries p
      ON p.tenant_id=e.tenant_id AND p.location_id=e.location_id AND p.command_id=e.command_id
      AND p.actor_id=e.actor_id AND p.cash_period_id=e.period_id AND p.method='cash' AND p.source='register'
    WHERE e.tenant_id=? AND e.location_id=? AND e.kind=? AND e.version>?
  `).iterate(...scope, privateCashMovementType, anchor.version);
  let total = 0n;
  for (const {amount} of rows) {
    if (amount === null) throw new CommandError('INTERNAL_ERROR');
    total += BigInt(amount);
  }
  return total;
}
