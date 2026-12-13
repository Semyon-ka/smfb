import type { Database } from 'better-sqlite3';
import type { CommandContext, CommandDefinition, Data } from '../../platform/commands.js';
import { CommandError } from '../../platform/commands.js';
import { requirePermissions } from '../../access/policy.js';
import { appendStockMovement } from '../core.js';
import { quantity } from '../schema.js';
import { validCorrection } from './schema.js';
import { receiptPolicy, receiptSnapshot, projectReceipt, readReceipt } from './store.js';

const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };
function rights(db: Database, ctx: CommandContext, id: string): void { readReceipt(db, ctx, id); requirePermissions(db, ctx, ['stock.intake', 'stock.correct']); }
function independentActivity(db: Database, ctx: CommandContext, id: string): boolean {
  return !!db.prepare(`SELECT 1 FROM stock_movements m JOIN stock_receipts r ON r.tenant_id=m.tenant_id AND r.id=m.lot_id
    WHERE m.tenant_id=? AND m.lot_id=? AND m.command_id!=r.command_id AND NOT EXISTS(
      SELECT 1 FROM stock_receipt_corrections c WHERE c.tenant_id=m.tenant_id AND c.receipt_id=m.lot_id AND c.command_id=m.command_id AND m.kind='receipt_correction') LIMIT 1`).get(ctx.tenantId, id) ||
    !!db.prepare('SELECT 1 FROM stock_private_holds WHERE tenant_id=? AND lot_id=? LIMIT 1').get(ctx.tenantId, id);
}
export function correctionOptions(db: Database, ctx: CommandContext, id: string): Data {
  rights(db, ctx, id); const current = readReceipt(db, ctx, id), active = receiptPolicy(db, ctx), blocked = independentActivity(db, ctx, id);
  return { ...current, configured: active !== null, policy: active?.reference ?? null, recordCorrection: active?.corrections ?? [], stockWriteOff: active?.reasons ?? [],
    canCorrect: !blocked && active !== null, blockedReason: blocked ? 'subsequent-stock-activity' : null };
}
const facts = (data: Data): Data => ({ quantity: data.quantity!, receivedUnits: data.receivedUnits!, goodUnits: data.goodUnits!, defectUnits: data.defectUnits!, defectReason: data.defectReason!, policy: data.policy! });
export const correctionCommand: CommandDefinition = Object.freeze({
  type: 'stock.receipt.correct', validate: validCorrection,
  authorize(db, ctx, command) { rights(db, ctx, command.objectId); if ((command.payload.defectUnits as number) > 0) requirePermissions(db, ctx, ['stock.writeoff']); return true; },
  read: (db, ctx, command) => receiptSnapshot(db, ctx, command.objectId),
  apply(db, ctx, command, current) {
    // STOCK124 is not yet elaborated. No balance-only shortcut after independent movement/hold.
    if (independentActivity(db, ctx, command.objectId)) return invalid();
    const p = command.payload, active = receiptPolicy(db, ctx), expected = p.policy as Data;
    if (!active || active.reference.documentId !== expected.documentId || active.reference.version !== expected.version) return invalid();
    const correction = p.correctionReason as Data, selected = active.corrections.find(item => item.code === correction.code);
    if (!selected || (selected.requiresComment && !(correction.comment as string).trim())) return invalid();
    const reason = { ...selected, comment: (correction.comment as string).trim() };
    let defect: Data | null = null;
    if ((p.defectUnits as number) > 0) {
      const input = p.defectReason as Data, chosen = active.reasons.find(item => item.code === input.code);
      if (!chosen || (chosen.requiresComment && !(input.comment as string).trim())) return invalid();
      defect = { ...chosen, comment: (input.comment as string).trim() };
    }
    const amount = quantity(p.quantity)!, unit = (current!.data.product as Data).unit;
    if (unit === null || (amount.estimated && unit !== 'sheet')) return invalid();
    const old = facts(current!.data), next: Data = { quantity: p.quantity!, receivedUnits: amount.units, goodUnits: p.goodUnits!, defectUnits: p.defectUnits!, defectReason: defect, policy: active.reference };
    if (JSON.stringify(old) === JSON.stringify(next)) return invalid();
    const delta = (p.goodUnits as number) - (current!.data.goodUnits as number), lotVersion = command.expectedVersion + 1;
    if (delta !== 0) appendStockMovement(db, ctx, command.objectId, command.commandId, lotVersion, 'receipt_correction', { units: Math.abs(delta) },
      delta < 0 ? { kind: 'free', referenceId: null, wasAssembled: false } : null,
      delta > 0 ? { kind: 'free', referenceId: null, wasAssembled: false } : null, `${reason.label}${reason.comment ? ': ' + reason.comment : ''}`);
    db.prepare('INSERT INTO stock_receipt_corrections(tenant_id,location_id,receipt_id,version,lot_version,old_data,new_data,correction_reason,settings_document_id,settings_version,actor_id,command_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(ctx.tenantId, ctx.locationId, command.objectId, (current!.data.receiptVersion as number) + 1, lotVersion, JSON.stringify(old), JSON.stringify(next), JSON.stringify(reason), active.reference.documentId, active.reference.version, ctx.actorId, command.commandId);
    db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=?').run(ctx.tenantId, command.objectId);
  },
  project: (db, ctx, command, data) => projectReceipt(db, ctx, command.objectId, data),
});
