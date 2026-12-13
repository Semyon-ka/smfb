import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition, Data } from '../../platform/commands.js';
import { accountBalance, appendStockMovement, readLot } from '../core.js';
import { heldQuantity } from '../requests/visibility-policy.js';
import { validReason } from '../receipts/schema.js';
import { receiptPolicy } from '../receipts/store.js';
import { exact, isUuid, quantity } from '../schema.js';

const freeAccount = (wasAssembled: boolean) => ({ kind: 'free' as const, referenceId: null, wasAssembled });

function writableLot(db: Database, context: CommandContext, id: string) {
  requirePermissions(db, context, ['stock.writeoff']);
  return readLot(db, context, id);
}

export function writeoffAvailability(db: Database, context: CommandContext, id: string) {
  const unused = accountBalance(db, context, id, freeAccount(false));
  const previouslyAssembled = accountBalance(db, context, id, freeAccount(true));
  const available = Math.max(0, unused + previouslyAssembled - heldQuantity(db, context, id));
  return { unused: Math.min(unused, available), previouslyAssembled: Math.min(previouslyAssembled, available) };
}

export function writeoffOptions(db: Database, context: CommandContext, id: string): Data {
  const lot = writableLot(db, context, id);
  const policy = receiptPolicy(db, context);
  return { lotVersion: lot.version, available: writeoffAvailability(db, context, id),
    policy: policy?.reference ?? null, stockWriteOff: policy?.reasons ?? [] };
}

type Movement = { quantity: number; from_used: number; reason: string; actor_id: string; occurred_at: string };

export const stockWriteoffCommand: CommandDefinition = {
  type: 'stock.writeoff',
  validate(payload) {
    return exact(payload, ['quantity', 'wasAssembled', 'reason', 'policy']) &&
      exact(payload.quantity, ['units']) && quantity(payload.quantity) !== null &&
      typeof payload.wasAssembled === 'boolean' && validReason(payload.reason) &&
      exact(payload.policy, ['documentId', 'version']) && isUuid(payload.policy.documentId) &&
      typeof payload.policy.version === 'number' && Number.isSafeInteger(payload.policy.version) && payload.policy.version > 0;
  },
  authorize(db, context, command) {
    writableLot(db, context, command.objectId);
    return true;
  },
  read(db, context, command) {
    const lot = readLot(db, context, command.objectId);
    const data = { lotId: command.objectId, remainingFree: (lot.data.balances as Data).free! };
    const movement = db.prepare<[string, string, string, string], Movement>(`SELECT quantity,from_used,reason,actor_id,occurred_at
      FROM stock_movements WHERE tenant_id=? AND location_id=? AND lot_id=? AND command_id=? AND kind='write_off'`)
      .get(context.tenantId, context.locationId, command.objectId, command.commandId);
    if (!movement) return { version: lot.version, data };
    return { version: lot.version, data: { ...data, notice: { commandId: command.commandId, units: movement.quantity,
      wasAssembled: movement.from_used === 1, reason: JSON.parse(movement.reason) as Data, policy: command.payload.policy!,
      actorId: movement.actor_id, occurredAt: movement.occurred_at } } };
  },
  apply(db, context, command) {
    const input = command.payload, expected = input.policy as Data, reason = input.reason as Data;
    const policy = receiptPolicy(db, context);
    if (!policy || policy.reference.documentId !== expected.documentId || policy.reference.version !== expected.version) {
      throw new CommandError('VALIDATION_ERROR');
    }
    const selected = policy.reasons.find(item => item.code === reason.code), comment = (reason.comment as string).trim();
    if (!selected || (selected.requiresComment && !comment)) throw new CommandError('VALIDATION_ERROR');

    appendStockMovement(db, context, command.objectId, command.commandId, command.expectedVersion + 1, 'write_off',
      input.quantity as Data, freeAccount(input.wasAssembled === true), null, JSON.stringify({ ...selected, comment }));
    db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=?').run(context.tenantId, command.objectId);
  },
  project(_db, _context, _command, data) { return data; },
  auditReason(payload) {
    const reason = payload.reason as Data;
    return (reason.comment as string).trim() || (reason.code as string);
  },
};
