import type { Database } from 'better-sqlite3';
import type { CommandContext, CommandDefinition, Data, Snapshot } from '../../platform/commands.js';
import { CommandError } from '../../platform/commands.js';
import { requireObject, requirePermissions } from '../../access/policy.js';
import { validConfiguration } from '../../settings/schema.js';
import { appendStockMovement, readProduct, stockCommands } from '../core.js';
import { requireWarehouseDetails } from '../requests/visibility-policy.js';
import { searchRequestCatalog } from '../requests/store.js';
import { quantity, isUuid } from '../schema.js';
import { validReceipt } from './schema.js';

type Row = { tenant_id: string; location_id: string; id: string; version: number; product_id: string; product_snapshot: string;
  quantity_input: string; received_units: number; good_units: number; defect_units: number; defect_reason: string | null;
  settings_document_id: string | null; settings_version: number | null; actor_id: string; command_id: string; created_at: string;
  received_at: string; retail_price_minor: string; purchase_price_minor: string | null; lot_version: number };
const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };
function readable(db: Database, ctx: CommandContext): void { requirePermissions(db, ctx, ['section.stock', 'stock.read']); requireWarehouseDetails(db, ctx); }
function row(db: Database, ctx: CommandContext, id: string): Row | undefined {
  return db.prepare<[string, string], Row>(`SELECT r.*,l.received_at,l.retail_price_minor,l.purchase_price_minor,l.version AS lot_version FROM stock_receipts r
    JOIN stock_lots l ON l.tenant_id=r.tenant_id AND l.origin_location_id=r.location_id AND l.id=r.id WHERE r.tenant_id=? AND r.id=?`).get(ctx.tenantId, id);
}
function own(ctx: CommandContext, id: string, value: Row | undefined): asserts value is Row {
  requireObject(ctx, id, value ? { tenantId: value.tenant_id, locationId: value.location_id, id: value.id } : null);
}
function snapshot(value: Row): Snapshot {
  return { version: value.version, data: { id: value.id, lotId: value.id, productId: value.product_id, product: JSON.parse(value.product_snapshot) as Data,
    receivedAt: value.received_at, quantity: JSON.parse(value.quantity_input) as Data, receivedUnits: value.received_units, goodUnits: value.good_units,
    defectUnits: value.defect_units, defectReason: value.defect_reason === null ? null : JSON.parse(value.defect_reason) as Data,
    policy: value.settings_document_id === null ? null : { documentId: value.settings_document_id, version: value.settings_version },
    retailPriceMinor: value.retail_price_minor, purchasePriceMinor: value.purchase_price_minor,
    actorId: value.actor_id, commandId: value.command_id, createdAt: value.created_at, receiptVersion: 1 } };
}
export function projectReceipt(db: Database, ctx: CommandContext, id: string, data: Data): Data {
  readable(db, ctx); own(ctx, id, row(db, ctx, id));
  const { purchasePriceMinor, ...publicData } = data;
  return requirePermissions(db, ctx, ['section.stock', 'stock.read']).permissions.includes('purchase.read') ? { ...publicData, purchasePriceMinor: purchasePriceMinor! } : publicData;
}
export function readReceipt(db: Database, ctx: CommandContext, id: string): Snapshot {
  const value = receiptSnapshot(db, ctx, id);
  return { version: value.version, data: projectReceipt(db, ctx, id, value.data) };
}
// Trusted domain snapshot; HTTP and stored replay always use projectReceipt with current field rights.
export function receiptSnapshot(db: Database, ctx: CommandContext, id: string): Snapshot {
  readable(db, ctx); if (!isUuid(id)) return invalid(); const current = row(db, ctx, id); own(ctx, id, current);
  const initial = snapshot(current), latest = db.prepare<[string, string], { version: number; new_data: string }>(
    'SELECT version,new_data FROM stock_receipt_corrections WHERE tenant_id=? AND receipt_id=? ORDER BY version DESC LIMIT 1').get(ctx.tenantId, id);
  return { version: current.lot_version, data: { ...initial.data, ...(latest ? JSON.parse(latest.new_data) as Data : {}), receiptVersion: latest?.version ?? 1 } };
}
export function receiptPolicy(db: Database, ctx: CommandContext) {
  const current = db.prepare<[string, string], { document_id: string; version: number; configuration: string }>(
    'SELECT document_id,version,configuration FROM settings_revisions WHERE tenant_id=? AND location_id=? ORDER BY version DESC LIMIT 1').get(ctx.tenantId, ctx.locationId);
  if (!current) return null;
  let configuration: unknown; try { configuration = JSON.parse(current.configuration); } catch { throw new CommandError('INTERNAL_ERROR'); }
  if (!validConfiguration(configuration)) throw new CommandError('INTERNAL_ERROR');
  return { reference: { documentId: current.document_id, version: current.version }, reasons: configuration.reasonSets.stockWriteOff, corrections: configuration.reasonSets.recordCorrection };
}
export function receiptOptions(db: Database, ctx: CommandContext): Data {
  readable(db, ctx); requirePermissions(db, ctx, ['stock.intake', 'prices.write']); const current = receiptPolicy(db, ctx);
  return { configured: current !== null, policy: current?.reference ?? null, stockWriteOff: current?.reasons ?? [] };
}
export function receiptCatalog(db: Database, ctx: CommandContext, input: unknown): Data {
  readable(db, ctx); return searchRequestCatalog(db, ctx, input);
}
export function receiptHistory(db: Database, ctx: CommandContext, id: string, after = 0): Data {
  readReceipt(db, ctx, id); if (!Number.isSafeInteger(after) || after < 0) return invalid(); const current = row(db, ctx, id)!;
  const audit = db.prepare<[string, string, string, string], { command_id: string; actor_id: string; occurred_at: string }>(`SELECT a.command_id,a.actor_id,a.occurred_at FROM command_audit a
    JOIN commands c ON c.tenant_id=a.tenant_id AND c.command_id=a.command_id AND c.actor_id=a.actor_id AND c.location_id=a.location_id
    WHERE a.tenant_id=? AND a.location_id=? AND a.object_id=? AND a.command_id=? AND a.type='stock.receipt.confirm' AND a.from_version=0 AND a.to_version=1
      AND c.type=a.type AND c.object_id=a.object_id AND c.outcome='applied' AND c.expected_version=0 AND c.result_version=1 AND c.occurred_at=a.occurred_at`).get(ctx.tenantId, ctx.locationId, id, current.command_id);
  if (!audit || audit.actor_id !== current.actor_id) throw new CommandError('INTERNAL_ERROR');
  const initial = snapshot(current).data, events: Data[] = after === 0 ? [{ version: 1, lotVersion: 1, action: 'confirmed', actorId: audit.actor_id, commandId: audit.command_id,
    occurredAt: audit.occurred_at, data: projectReceipt(db, ctx, id, initial) }] : [];
  const changes = db.prepare<[string, string, number], { version: number; lot_version: number; old_data: string; new_data: string; correction_reason: string; actor_id: string; command_id: string; occurred_at: string; audit_id: string | null }>(
    `SELECT r.*,a.command_id AS audit_id FROM stock_receipt_corrections r LEFT JOIN command_audit a ON a.tenant_id=r.tenant_id AND a.location_id=r.location_id
      AND a.command_id=r.command_id AND a.object_id=r.receipt_id AND a.type='stock.receipt.correct' AND a.actor_id=r.actor_id AND a.to_version=r.lot_version
    WHERE r.tenant_id=? AND r.receipt_id=? AND r.version>? ORDER BY r.version LIMIT 101`).all(ctx.tenantId, id, after);
  for (const change of changes.slice(0, 100)) {
    if (!change.audit_id) throw new CommandError('INTERNAL_ERROR');
    const data = { ...initial, ...JSON.parse(change.new_data) as Data, receiptVersion: change.version };
    events.push({ version: change.version, lotVersion: change.lot_version, action: 'corrected', actorId: change.actor_id, commandId: change.command_id,
      occurredAt: change.occurred_at, old: JSON.parse(change.old_data) as Data, new: JSON.parse(change.new_data) as Data,
      correctionReason: JSON.parse(change.correction_reason) as Data, data: projectReceipt(db, ctx, id, data) });
  }
  return { events, hasMore: changes.length > 100, nextVersion: changes.slice(0, 100).at(-1)?.version ?? Math.max(after, 1) };
}
export const receiptCommand: CommandDefinition = Object.freeze({
  type: 'stock.receipt.confirm', validate: validReceipt,
  authorize(db, ctx, command) {
    readable(db, ctx); requirePermissions(db, ctx, ['stock.intake', 'prices.write']);
    const existing = row(db, ctx, command.objectId); if (existing) own(ctx, command.objectId, existing);
    const lot = db.prepare<[string, string], { tenant_id: string; origin_location_id: string; id: string }>(
      'SELECT tenant_id,origin_location_id,id FROM stock_lots WHERE tenant_id=? AND id=?').get(ctx.tenantId, command.objectId);
    if (lot) requireObject(ctx, command.objectId, { tenantId: lot.tenant_id, locationId: lot.origin_location_id, id: lot.id });
    if ((command.payload.defectUnits as number) > 0) requirePermissions(db, ctx, ['stock.writeoff']);
    if (command.payload.purchasePriceMinor !== null) requirePermissions(db, ctx, ['purchase.write']);
    return true;
  },
  read(db, ctx, command) { const current = row(db, ctx, command.objectId); return current ? receiptSnapshot(db, ctx, command.objectId) : null; },
  apply(db, ctx, command, current) {
    if (current || command.expectedVersion !== 0) return invalid();
    const p = command.payload, selected = p.product as Data, amount = quantity(p.quantity)!;
    let reason: Data | null = null;
    if ((p.defectUnits as number) > 0) {
      const active = receiptPolicy(db, ctx), expected = p.policy as Data, input = p.defectReason as Data;
      if (!active || active.reference.documentId !== expected.documentId || active.reference.version !== expected.version) return invalid();
      const chosen = active.reasons.find(item => item.code === input.code);
      if (!chosen || (chosen.requiresComment && !(input.comment as string).trim())) return invalid();
      reason = { ...chosen, comment: (input.comment as string).trim() };
    }
    const productId = selected.id as string;
    if (Object.hasOwn(selected, 'new')) {
      if (db.prepare('SELECT 1 FROM stock_products WHERE tenant_id=? AND id=?').get(ctx.tenantId, productId)) return invalid();
      const create = { ...command, type: 'stock.product.create', objectId: productId, payload: { product: selected.new! } };
      const producer = stockCommands[create.type]!; producer.authorize(db, ctx, create); producer.apply(db, ctx, create, null);
    }
    const product = readProduct(db, ctx, productId).data;
    if (db.prepare('SELECT 1 FROM stock_lots WHERE tenant_id=? AND id=?').get(ctx.tenantId, command.objectId)) return invalid();
    const receive = { ...command, type: 'stock.lot.receive', payload: { productId, receivedAt: p.receivedAt!, quantity: p.quantity!, retailPriceMinor: p.retailPriceMinor!, purchasePriceMinor: p.purchasePriceMinor! } };
    const producer = stockCommands[receive.type]!; producer.authorize(db, ctx, receive); producer.apply(db, ctx, receive, null);
    if ((p.defectUnits as number) > 0) appendStockMovement(db, ctx, command.objectId, command.commandId, 1, 'write_off', { units: p.defectUnits! },
      { kind: 'free', referenceId: null, wasAssembled: false }, null, `${reason!.label}${reason!.comment ? ': ' + reason!.comment : ''}`, 1);
    const ref = p.policy as Data | null;
    db.prepare(`INSERT INTO stock_receipts(tenant_id,location_id,id,version,product_id,product_snapshot,quantity_input,received_units,good_units,defect_units,defect_reason,settings_document_id,settings_version,actor_id,command_id)
      VALUES(?,?,?,1,?,?,?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, command.objectId, productId, JSON.stringify(product), JSON.stringify(p.quantity), amount.units,
        p.goodUnits, p.defectUnits, reason === null ? null : JSON.stringify(reason), ref?.documentId ?? null, ref?.version ?? null, ctx.actorId, command.commandId);
  },
  project: (db, ctx, command, data) => projectReceipt(db, ctx, command.objectId, data),
});
