import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition, Data } from '../../platform/commands.js';
import { accountBalance, appendStockMovement, readLot } from '../core.js';
import { requireWarehouseDetails } from '../requests/visibility-policy.js';
import { stockAdministratorRecipients } from '../administrators.js';
import { exact, MAX_QUANTITY } from '../schema.js';

type Count = { id: string; lot_id: string; lot_version: number; was_assembled: number; previous_units: number;
  actual_units: number; delta_units: number; surplus_lot_id: string | null; reason: string; actor_id: string; occurred_at: string };
const readRights = ['section.stock', 'stock.read'] as const;
const freeAccount = (wasAssembled: boolean) => ({ kind: 'free' as const, referenceId: null, wasAssembled });
const dto = (row: Count) => ({ id: row.id, lotId: row.lot_id, lotVersion: row.lot_version, wasAssembled: row.was_assembled === 1,
  previousUnits: row.previous_units, actualUnits: row.actual_units, deltaUnits: row.delta_units, surplusLotId: row.surplus_lot_id,
  reason: row.reason, actorId: row.actor_id, occurredAt: row.occurred_at });

function countRow(db: Database, context: CommandContext, id: string): Count | undefined {
  return db.prepare<[string, string, string], Count>('SELECT * FROM stock_counts WHERE tenant_id=? AND location_id=? AND id=?')
    .get(context.tenantId, context.locationId, id);
}

function free(db: Database, context: CommandContext, id: string) {
  return { unused: accountBalance(db, context, id, freeAccount(false)), previouslyAssembled: accountBalance(db, context, id, freeAccount(true)) };
}

export function hasSalesWithUnknownStockUsage(db: Database, context: CommandContext): boolean {
  const history = db.prepare<[string, string], { found: 0 | 1 }>(`SELECT EXISTS(
    SELECT 1 FROM quick_sales WHERE tenant_id=? AND location_id=? AND policy_mode='onboarding' AND stock_accounting='unknown'
  ) AS found`).get(context.tenantId, context.locationId)!;
  return history.found === 1;
}

// A count observes the chosen free group. Other accounts and the warehouse hold are handled by their owning flows.
export function countOptions(db: Database, context: CommandContext, lotId: string): Data {
  requirePermissions(db, context, ['stock.correct']);
  const lot = readLot(db, context, lotId);
  return { lotVersion: lot.version, free: free(db, context, lotId), hasSalesWithUnknownStockUsage: hasSalesWithUnknownStockUsage(db, context) };
}

export function readCount(db: Database, context: CommandContext, id: string): Data {
  requirePermissions(db, context, readRights);
  const row = countRow(db, context, id);
  if (!row) throw new CommandError('FORBIDDEN');
  readLot(db, context, row.lot_id);
  return dto(row);
}

export function countNotifications(db: Database, context: CommandContext, after = ''): Data {
  const access = requirePermissions(db, context, readRights);
  if (access.role !== 'admin') throw new CommandError('FORBIDDEN');
  requireWarehouseDetails(db, context);
  const rows = db.prepare<[string, string, string, string], Count>(`SELECT d.* FROM stock_count_notifications n
    JOIN stock_counts d ON d.tenant_id=n.tenant_id AND d.location_id=n.location_id AND d.id=n.count_id
    WHERE n.tenant_id=? AND n.location_id=? AND n.recipient_id=? AND n.count_id>?
    ORDER BY n.count_id LIMIT 101`).all(context.tenantId, context.locationId, context.actorId, after);
  return { counts: rows.slice(0, 100).map(dto), hasMore: rows.length > 100 };
}

function notifyAdmins(db: Database, context: CommandContext, countId: string): void {
  const add = db.prepare('INSERT INTO stock_count_notifications(tenant_id,location_id,count_id,recipient_id) VALUES(?,?,?,?)');
  for (const recipient of stockAdministratorRecipients(db, context)) {
    add.run(context.tenantId, context.locationId, countId, recipient);
  }
}

export const stockCountCommand: CommandDefinition = {
  type: 'stock.count',
  validate(payload) {
    return exact(payload, ['wasAssembled', 'actualUnits', 'reason']) && typeof payload.wasAssembled === 'boolean' &&
      typeof payload.actualUnits === 'number' && Number.isSafeInteger(payload.actualUnits) && payload.actualUnits >= 0 &&
      payload.actualUnits <= MAX_QUANTITY && typeof payload.reason === 'string' && payload.reason.length <= 1000 &&
      !!payload.reason.trim() && !/[\u0000-\u001f\u007f]/.test(payload.reason);
  },
  authorize(db, context, command) {
    requirePermissions(db, context, ['stock.correct']);
    readLot(db, context, command.objectId);
    return true;
  },
  read(db, context, command) {
    const lot = readLot(db, context, command.objectId);
    const count = countRow(db, context, command.commandId);
    return { version: lot.version, data: { lotId: command.objectId, free: free(db, context, command.objectId),
      ...(count ? { count: dto(count) } : {}) } };
  },
  apply(db, context, command) {
    const sourceLotId = command.objectId, lot = readLot(db, context, sourceLotId);
    const input = command.payload, bucket = freeAccount(input.wasAssembled === true);
    const actual = input.actualUnits as number, reason = (input.reason as string).trim();
    const before = accountBalance(db, context, sourceLotId, bucket), delta = actual - before;
    if (!Number.isSafeInteger(before) || before < 0 || before > MAX_QUANTITY) throw new CommandError('VALIDATION_ERROR');
    const version = command.expectedVersion + 1;
    const surplus = delta > 0 ? command.commandId : null;
    const at = new Date().toISOString();
    if (surplus) {
      // The confirmed extra stems have no purchase provenance. Their current retail starts at the source lot's retail.
      if (db.prepare('SELECT 1 FROM stock_lots WHERE tenant_id=? AND id=?').get(context.tenantId, surplus)) {
        throw new CommandError('VALIDATION_ERROR');
      }
      db.prepare(`INSERT INTO stock_lots(tenant_id,id,origin_location_id,product_id,version,received_at,received_quantity,quantity_basis,retail_price_minor,purchase_price_minor)
        VALUES(?,?,?,?,1,?,?,'counted',?,NULL)`).run(context.tenantId, surplus, context.locationId, lot.data.productId, at, delta, lot.data.retailPriceMinor);
    }
    db.prepare(`INSERT INTO stock_counts(tenant_id,location_id,id,lot_id,lot_version,was_assembled,previous_units,actual_units,surplus_lot_id,reason,actor_id,occurred_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(context.tenantId, context.locationId, command.commandId, sourceLotId, version,
      Number(bucket.wasAssembled), before, actual, surplus, reason, context.actorId, at);
    if (delta < 0) {
      appendStockMovement(db, context, sourceLotId, command.commandId, version, 'stock_count_shortage', { units: -delta }, bucket, null, reason);
    } else if (surplus) {
      appendStockMovement(db, context, surplus, command.commandId, 1, 'stock_count_gain', { units: delta }, null, bucket, reason);
    }
    db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=?').run(context.tenantId, sourceLotId);
    if (delta !== 0) notifyAdmins(db, context, command.commandId);
  },
  project(_db, _context, _command, data) { return data; },
  auditReason(payload) { return (payload.reason as string).trim(); },
};
