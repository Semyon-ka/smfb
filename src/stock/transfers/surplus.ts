import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition, Data } from '../../platform/commands.js';
import { exact, isUuid, MAX_QUANTITY } from '../schema.js';
import { readTransfer } from './store.js';

type Observation = { id: string; transfer_id: string; line_id: string; transfer_version: number; units: number;
  comment: string; location_id: string; actor_id: string; command_id: string; recorded_at: string };

function destination(db: Database, context: CommandContext, transferId: string) {
  const transfer = readTransfer(db, context, transferId);
  if (transfer.data.destinationLocationId !== context.locationId) throw new CommandError('FORBIDDEN');
  return transfer;
}

function result(row: Observation): Data {
  return { id: row.id, transferId: row.transfer_id, lineId: row.line_id, transferVersion: row.transfer_version,
    units: row.units, comment: row.comment, destinationLocationId: row.location_id,
    actorId: row.actor_id, commandId: row.command_id, recordedAt: row.recorded_at };
}

export const transferSurplusCommand: CommandDefinition = {
  type: 'stock.transfer.surplus',
  validate(input) {
    return exact(input, ['transferId', 'lineId', 'transferVersion', 'units', 'comment']) &&
      isUuid(input.transferId) && isUuid(input.lineId) && typeof input.transferVersion === 'number' &&
      Number.isSafeInteger(input.transferVersion) && input.transferVersion > 0 && typeof input.units === 'number' &&
      Number.isInteger(input.units) && input.units > 0 && input.units <= MAX_QUANTITY &&
      typeof input.comment === 'string' && input.comment.length <= 1000 && !/[\u0000-\u001f\u007f]/.test(input.comment);
  },
  authorize(db, context, command) {
    requirePermissions(db, context, ['stock.intake']);
    destination(db, context, command.payload.transferId as string);
    if (command.expectedVersion !== 0) throw new CommandError('VALIDATION_ERROR');
    return true;
  },
  read(db, context, command) {
    const row = db.prepare<[string, string], Observation>(`SELECT * FROM stock_transfer_surplus_observations
      WHERE tenant_id=? AND id=?`).get(context.tenantId, command.objectId);
    if (!row) return null;
    if (row.location_id !== context.locationId || row.transfer_id !== command.payload.transferId ||
        row.line_id !== command.payload.lineId) throw new CommandError('FORBIDDEN');
    return { version: 1, data: result(row) };
  },
  apply(db, context, command) {
    const input = command.payload;
    const transfer = destination(db, context, input.transferId as string);
    if (transfer.version !== input.transferVersion ||
        !(transfer.data.lines as Data[]).some(line => line.id === input.lineId)) throw new CommandError('VALIDATION_ERROR');
    db.prepare(`INSERT INTO stock_transfer_surplus_observations
      (tenant_id,id,transfer_id,line_id,transfer_version,location_id,actor_id,command_id,units,comment)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(context.tenantId, command.objectId, input.transferId, input.lineId,
      input.transferVersion, context.locationId, context.actorId, command.commandId, input.units, input.comment);
  },
  project: (_db, _context, _command, data) => data,
  auditReason: input => (input.comment as string).trim() || null,
};

export function listTransferSurpluses(db: Database, context: CommandContext, transferId: string, after = ''): Data {
  destination(db, context, transferId);
  if (after !== '' && !isUuid(after)) throw new CommandError('VALIDATION_ERROR');
  const rows = db.prepare<[string, string, string, string], Observation>(`SELECT * FROM stock_transfer_surplus_observations
    WHERE tenant_id=? AND transfer_id=? AND location_id=? AND id>? ORDER BY id LIMIT 101`)
    .all(context.tenantId, transferId, context.locationId, after);
  const page = rows.slice(0, 100), hasMore = rows.length > page.length;
  return { observations: page.map(result), hasMore, nextAfter: hasMore ? page.at(-1)!.id : null };
}
