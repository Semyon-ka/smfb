import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition, Data } from '../../platform/commands.js';
import { stockAdministratorRecipients } from '../administrators.js';
import { accountBalance, appendStockMovement, readLot } from '../core.js';
import { validReason } from '../receipts/schema.js';
import { receiptPolicy } from '../receipts/store.js';
import { requireWarehouseDetails } from '../requests/visibility-policy.js';
import { exact, isUuid, MAX_QUANTITY, record } from '../schema.js';
import { appliedWriteoff, ownWriteoffPage } from './facts.js';
import { writeoffAvailability } from './store.js';

const correctionRights = ['section.stock', 'stock.read', 'stock.writeoff', 'stock.correct'] as const;

type Correction = { id: string; writeoff_id: string; lot_id: string; lot_version: number; was_assembled: number; previous_units: number;
  actual_units: number; delta_units: number; reason: string; settings_document_id: string; settings_version: number; actor_id: string; occurred_at: string };
const dto = (row: Correction) => ({
  id: row.id, writeoffId: row.writeoff_id, lotId: row.lot_id, lotVersion: row.lot_version, wasAssembled: row.was_assembled === 1,
  previousUnits: row.previous_units, actualUnits: row.actual_units, deltaUnits: row.delta_units, reason: JSON.parse(row.reason) as Data,
  policy: { documentId: row.settings_document_id, version: row.settings_version }, actorId: row.actor_id, occurredAt: row.occurred_at,
});

function ownWriteoff(db: Database, context: CommandContext, id: string) {
  requirePermissions(db, context, correctionRights);
  const source = appliedWriteoff(db, context, id);
  if (!source || source.actor_id !== context.actorId) throw new CommandError('FORBIDDEN');
  return { source, lot: readLot(db, context, source.lot_id) };
}

function latest(db: Database, context: CommandContext, id: string): Correction | undefined {
  return db.prepare<[string, string, string], Correction>(`SELECT * FROM stock_writeoff_corrections
    WHERE tenant_id=? AND location_id=? AND writeoff_id=? ORDER BY lot_version DESC LIMIT 1`).get(context.tenantId, context.locationId, id);
}

function laterCount(db: Database, source: NonNullable<ReturnType<typeof appliedWriteoff>>): boolean {
  return !!db.prepare(`SELECT 1 FROM stock_counts WHERE tenant_id=? AND location_id=? AND lot_id=? AND was_assembled=?
    AND lot_version>? LIMIT 1`).get(source.tenant_id, source.location_id, source.lot_id, source.from_used, source.lot_version);
}

export function writeoffHistory(db: Database, context: CommandContext, before?: string): Data {
  requirePermissions(db, context, correctionRights);
  requireWarehouseDetails(db, context);
  const cursor = before === undefined ? undefined : appliedWriteoff(db, context, before);
  if (before !== undefined && cursor?.actor_id !== context.actorId) throw new CommandError('FORBIDDEN');

  const rows = ownWriteoffPage(db, context, cursor?.sequence ?? null), displayed = rows.slice(0, 100);
  const writeoffs = displayed.map(source => {
    const current = latest(db, context, source.id);
    const reason: unknown = JSON.parse(source.reason);
    if (!record(reason) || typeof reason.code !== 'string' || typeof reason.label !== 'string') throw new CommandError('INTERNAL_ERROR');
    return { id: source.id, lotId: source.lot_id, originalUnits: source.quantity, actualUnits: current?.actual_units ?? source.quantity,
      wasAssembled: source.from_used === 1, reason: { code: reason.code, label: reason.label }, occurredAt: source.occurred_at,
      corrected: current !== undefined, blockedByCount: laterCount(db, source) };
  });
  const hasMore = rows.length > displayed.length;
  return { writeoffs, hasMore, nextBefore: hasMore ? displayed.at(-1)!.id : null };
}

export function writeoffCorrectionOptions(db: Database, context: CommandContext, id: string): Data {
  const { source, lot } = ownWriteoff(db, context, id);
  const policy = receiptPolicy(db, context);
  const wasAssembled = source.from_used === 1;
  const available = writeoffAvailability(db, context, source.lot_id);
  return { writeoffId: id, lotId: source.lot_id, lotVersion: lot.version, originalUnits: source.quantity,
    previousUnits: latest(db, context, id)?.actual_units ?? source.quantity, wasAssembled,
    remainingFree: (lot.data.balances as Data).free!, availableInGroup: wasAssembled ? available.previouslyAssembled : available.unused,
    policy: policy?.reference ?? null, recordCorrection: policy?.corrections ?? [],
    blockedByCount: laterCount(db, source) };
}

export function writeoffCorrectionNotifications(db: Database, context: CommandContext, after = ''): Data {
  const access = requirePermissions(db, context, ['section.stock', 'stock.read']);
  if (access.role !== 'admin') throw new CommandError('FORBIDDEN');
  requireWarehouseDetails(db, context);
  const rows = db.prepare<[string, string, string, string], Correction>(`SELECT r.* FROM stock_writeoff_correction_notifications n
    JOIN stock_writeoff_corrections r ON r.tenant_id=n.tenant_id AND r.location_id=n.location_id AND r.id=n.correction_id
    WHERE n.tenant_id=? AND n.location_id=? AND n.recipient_id=? AND n.correction_id>?
    ORDER BY n.correction_id LIMIT 101`).all(context.tenantId, context.locationId, context.actorId, after);
  return { corrections: rows.slice(0, 100).map(dto), hasMore: rows.length > 100 };
}

export const stockWriteoffCorrectionCommand: CommandDefinition = {
  type: 'stock.writeoff.correct',
  validate(payload) {
    return exact(payload, ['actualUnits', 'correctionReason', 'policy']) &&
      typeof payload.actualUnits === 'number' && Number.isSafeInteger(payload.actualUnits) && payload.actualUnits >= 0 &&
      payload.actualUnits <= MAX_QUANTITY && validReason(payload.correctionReason) &&
      exact(payload.policy, ['documentId', 'version']) && isUuid(payload.policy.documentId) &&
      typeof payload.policy.version === 'number' && Number.isSafeInteger(payload.policy.version) && payload.policy.version > 0;
  },
  authorize(db, context, command) {
    ownWriteoff(db, context, command.objectId);
    return true;
  },
  read(db, context, command) {
    const { source, lot } = ownWriteoff(db, context, command.objectId);
    const current = latest(db, context, source.id);
    return { version: lot.version, data: { writeoffId: source.id, lotId: source.lot_id, remainingFree: (lot.data.balances as Data).free!,
      previousUnits: current?.actual_units ?? source.quantity, blockedByCount: laterCount(db, source),
      ...(current?.id === command.commandId ? { correction: dto(current) } : {}) } };
  },
  apply(db, context, command) {
    const { source } = ownWriteoff(db, context, command.objectId);
    if (laterCount(db, source)) throw new CommandError('STOCK_COUNT_REVIEW_REQUIRED');
    const policy = receiptPolicy(db, context), input = command.payload, expected = input.policy as Data;
    if (!policy || policy.reference.documentId !== expected.documentId || policy.reference.version !== expected.version) {
      throw new CommandError('VALIDATION_ERROR');
    }
    const reason = input.correctionReason as Data, selected = policy.corrections.find(item => item.code === reason.code);
    const comment = (reason.comment as string).trim();
    if (!selected || (selected.requiresComment && !comment)) throw new CommandError('VALIDATION_ERROR');
    const savedReason = JSON.stringify({ ...selected, comment });
    const previous = latest(db, context, source.id)?.actual_units ?? source.quantity;
    const actual = input.actualUnits as number, delta = previous - actual, version = command.expectedVersion + 1;
    const bucket = { kind: 'free' as const, referenceId: null, wasAssembled: source.from_used === 1 };
    if (delta === 0 || (delta > 0 && accountBalance(db, context, source.lot_id, bucket) + delta > MAX_QUANTITY)) {
      throw new CommandError('VALIDATION_ERROR');
    }

    db.prepare(`INSERT INTO stock_writeoff_corrections(tenant_id,location_id,id,writeoff_id,lot_id,lot_version,was_assembled,
      previous_units,actual_units,reason,settings_document_id,settings_version,actor_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(context.tenantId, context.locationId, command.commandId, source.id, source.lot_id, version, source.from_used,
        previous, actual, savedReason, policy.reference.documentId, policy.reference.version, context.actorId);
    appendStockMovement(db, context, source.lot_id, command.commandId, version, 'write_off_correction', { units: Math.abs(delta) },
      delta < 0 ? bucket : null, delta > 0 ? bucket : null, savedReason);
    db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=?').run(context.tenantId, source.lot_id);
    const notify = db.prepare('INSERT INTO stock_writeoff_correction_notifications(tenant_id,location_id,correction_id,recipient_id) VALUES(?,?,?,?)');
    for (const recipient of stockAdministratorRecipients(db, context)) {
      notify.run(context.tenantId, context.locationId, command.commandId, recipient);
    }
  },
  project(_db, _context, _command, data) { return data; },
  auditReason(payload) {
    const reason = payload.correctionReason as Data;
    return (reason.comment as string).trim() || (reason.code as string);
  },
};
