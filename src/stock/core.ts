import type { Database, Statement } from 'better-sqlite3';
import { CommandError } from '../platform/commands.js';
import type { Command, CommandContext, CommandDefinition, Data, Snapshot } from '../platform/commands.js';
import { requireObject, requirePermissions } from '../access/policy.js';
import type { Permission } from '../access/policy.js';
import { parseProduct, quantity, validPayload } from './schema.js';
import type { Account } from './schema.js';
import { requireWarehouseDetails, freeQuantity, heldQuantity } from './requests/visibility-policy.js';
import { lotPrices } from './prices/values.js';

type ProductRow = { tenant_id: string; id: string; version: number; name: string; description: string; category: string; properties: string; unit: 'piece' | 'sheet' | null; created_at: string };
type LotRow = { tenant_id: string; id: string; origin_location_id: string; product_id: string; version: number; received_at: string; received_quantity: number; quantity_basis: 'counted' | 'estimated'; retail_price_minor: string; purchase_price_minor: string | null; created_at: string; count_origin_id: string | null };
const lotColumns = `l.*, (SELECT command_id FROM stock_movements m WHERE m.tenant_id=l.tenant_id AND m.lot_id=l.id
  AND m.lot_version=1 AND m.line_number=0 AND m.kind='stock_count_gain') AS count_origin_id`;
const readRight = (db: Database, ctx: CommandContext) => requirePermissions(db, ctx, ['section.stock', 'stock.read']);
const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };
function productRow(db: Database, ctx: CommandContext, id: string): ProductRow | undefined {
  return db.prepare<[string, string], ProductRow>('SELECT * FROM stock_products WHERE tenant_id=? AND id=?').get(ctx.tenantId, id);
}
function lotRow(db: Database, ctx: CommandContext, id: string): LotRow | undefined {
  return db.prepare<[string, string], LotRow>(`SELECT ${lotColumns} FROM stock_lots l WHERE l.tenant_id=? AND l.id=?`).get(ctx.tenantId, id);
}
function inPoint(db: Database, ctx: CommandContext, id: string, row: LotRow | undefined): asserts row is LotRow {
  // A dispatch document is not destination stock. Only actual ledger credit establishes presence.
  const arrived = row && db.prepare("SELECT 1 FROM stock_movements WHERE tenant_id=? AND location_id=? AND lot_id=? AND kind IN('transfer_in','bouquet_transfer_in') LIMIT 1").get(ctx.tenantId, ctx.locationId, id);
  requireObject(ctx, id, row && (row.origin_location_id === ctx.locationId || arrived) ? { tenantId: row.tenant_id, locationId: ctx.locationId, id: row.id } : null);
}
function productSnapshot(row: ProductRow): Snapshot {
  return { version: row.version, data: { id: row.id, name: row.name, description: row.description, category: row.category,
    properties: JSON.parse(row.properties) as Data, unit: row.unit, createdAt: row.created_at } };
}
function balances(db: Database, ctx: CommandContext, lotId: string): Record<Account['kind'], number> {
  const output = { free: 0, assembly: 0, reserved: 0, transit: 0 };
  const rows = db.prepare<[string, string, string, string, string, string], { kind: Account['kind']; units: number }>(`SELECT kind,SUM(delta) units FROM (
    SELECT to_kind kind,quantity delta FROM stock_movements WHERE tenant_id=? AND location_id=? AND lot_id=? AND to_kind IS NOT NULL
    UNION ALL SELECT from_kind kind,-quantity delta FROM stock_movements WHERE tenant_id=? AND location_id=? AND lot_id=? AND from_kind IS NOT NULL
  ) GROUP BY kind`).all(ctx.tenantId, ctx.locationId, lotId, ctx.tenantId, ctx.locationId, lotId);
  for (const row of rows) output[row.kind] = row.units;
  return output;
}
export function accountBalance(db: Database, ctx: CommandContext, lotId: string, value: Account,locationId=ctx.locationId): number {
  return db.prepare<[string, string | null, number, string, string | null, number, string, string, string], { n: number }>(`SELECT coalesce(SUM(
    CASE WHEN to_kind=? AND to_ref IS ? AND to_used=? THEN quantity ELSE 0 END -
    CASE WHEN from_kind=? AND from_ref IS ? AND from_used=? THEN quantity ELSE 0 END),0) n
    FROM stock_movements WHERE tenant_id=? AND location_id=? AND lot_id=?`)
    .get(value.kind, value.referenceId, Number(value.wasAssembled), value.kind, value.referenceId, Number(value.wasAssembled), ctx.tenantId, locationId, lotId)!.n;
}
function lotSnapshot(db: Database, ctx: CommandContext, row: LotRow): Snapshot {
  const received = row.origin_location_id === ctx.locationId ? row.received_quantity : db.prepare<[string, string, string], { n: number }>(
    `SELECT coalesce(sum(CASE WHEN kind='transfer_receipt_reversal' THEN -quantity ELSE quantity END),0) n FROM stock_movements
      WHERE tenant_id=? AND location_id=? AND lot_id=? AND (kind IN('transfer_in','bouquet_transfer_in')
        OR (kind='transfer_receipt_reversal' AND from_kind='free'))`).get(ctx.tenantId, ctx.locationId, row.id)!.n;
  return { version: row.version, data: { id: row.id, productId: row.product_id, locationId: ctx.locationId,
    receivedAt: row.received_at, receivedQuantity: received, ...(row.origin_location_id === ctx.locationId ? {} : { receivedQuantityBasis: 'cumulative_transfer_arrivals' }), quantityBasis: row.quantity_basis, createdAt: row.created_at,
    ...(row.count_origin_id && row.origin_location_id === ctx.locationId ? { countOriginId: row.count_origin_id } : {}), ...lotPrices(db, row), balances: balances(db, ctx, row.id) } };
}
function projectLot(db: Database, ctx: CommandContext, d: Data, includePurchase = true): Data {
  const rights = readRight(db, ctx).permissions;
  requireWarehouseDetails(db, ctx);
  const out: Record<string, Data[string]> = { id: d.id!, productId: d.productId!, locationId: d.locationId!, receivedAt: d.receivedAt!,
    receivedQuantity: d.receivedQuantity!, ...(d.receivedQuantityBasis === undefined ? {} : { receivedQuantityBasis: d.receivedQuantityBasis }), quantityBasis: d.quantityBasis!, createdAt: d.createdAt!, retailPriceMinor: d.retailPriceMinor!,
    ...(d.retailPriceVersion === undefined ? {} : { retailPriceVersion: d.retailPriceVersion }),
    ...(d.countOriginId === undefined ? {} : { countOriginId: d.countOriginId }), balances: d.balances! };
  if (includePurchase && rights.includes('purchase.read')) out.purchasePriceMinor = d.purchasePriceMinor!;
  return out;
}
export function readProduct(db: Database, ctx: CommandContext, id: string): Snapshot {
  readRight(db, ctx); const row = productRow(db, ctx, id); if (!row) throw new CommandError('FORBIDDEN'); return productSnapshot(row);
}
export function readLot(db: Database, ctx: CommandContext, id: string): Snapshot {
  readRight(db, ctx); requireWarehouseDetails(db, ctx); const row = lotRow(db, ctx, id); inPoint(db, ctx, id, row);
  const snapshot = lotSnapshot(db, ctx, row); return { version: snapshot.version, data: projectLot(db, ctx, snapshot.data) };
}
// Internal point coverage reads. Callers authorize the product and point in their transaction.
export function openingUnitsAtPoint(db: Database, ctx: CommandContext, productId: string): number | undefined {
  return db.prepare<[string, string, string], { actual_units: number }>(`
    SELECT actual_units FROM stock_opening_lines WHERE tenant_id=? AND location_id=? AND product_id=?
  `).get(ctx.tenantId, ctx.locationId, productId)?.actual_units;
}
export function trackedAtPoint(db: Database, ctx: CommandContext, productId: string): boolean {
  return !!db.prepare(`
    SELECT 1 FROM stock_opening_lines WHERE tenant_id=@tenant AND location_id=@point AND product_id=@product
    UNION ALL
    SELECT 1 FROM stock_lots l WHERE l.tenant_id=@tenant AND l.product_id=@product
      AND (l.origin_location_id=@point OR EXISTS(
        SELECT 1 FROM stock_movements m WHERE m.tenant_id=l.tenant_id AND m.location_id=@point AND m.lot_id=l.id))
    LIMIT 1
  `).get({ tenant: ctx.tenantId, point: ctx.locationId, product: productId });
}
function hasAuditedOpeningClassification(db: Database, ctx: CommandContext, productId: string): boolean {
  return !!db.prepare(`
    SELECT 1 FROM (
      SELECT command_id,actor_id,version FROM stock_opening_classifications
      WHERE tenant_id=@tenant AND location_id=@point AND product_id=@product ORDER BY version DESC LIMIT 1
    ) k JOIN command_audit a ON a.tenant_id=@tenant AND a.location_id=@point AND a.command_id=k.command_id
      AND a.type='stock.opening.classify' AND a.actor_id=k.actor_id AND a.object_id=@product
      AND a.from_version=k.version-1 AND a.to_version=k.version
  `).get({ tenant: ctx.tenantId, point: ctx.locationId, product: productId });
}

// Catalog is tenant-wide; quantities and history are strictly this authorized point. Ledger balance is
// a recorded quantity, NOT a promise of physical accuracy / a later unknown-composition reconciliation.
export function readStock(db: Database, ctx: CommandContext, productId: string, afterId = '', purchaseScope: 'visible-lots' | 'origin-only' = 'visible-lots'): Data {
  const p = readProduct(db, ctx, productId);
  requireWarehouseDetails(db, ctx);
  if (p.data.unit === null) return { product: p.data, quantityStatus: 'untracked', balances: null, lots: [], hasMore: false };
  if (hasAuditedOpeningClassification(db, ctx, productId) && !trackedAtPoint(db, ctx, productId)) {
    return { product: p.data, quantityStatus: 'awaiting_opening', balances: null, lots: [], hasMore: false };
  }
  const rows = db.prepare<[string, string, string, string, string], LotRow>(`SELECT ${lotColumns} FROM stock_lots l WHERE l.tenant_id=? AND
    (origin_location_id=? OR EXISTS(SELECT 1 FROM stock_movements m WHERE m.tenant_id=l.tenant_id AND m.lot_id=l.id AND m.location_id=? AND m.kind IN('transfer_in','bouquet_transfer_in')))
    AND product_id=? AND id>? ORDER BY id LIMIT 101`).all(ctx.tenantId, ctx.locationId, ctx.locationId, productId, afterId);
  // Deliberately no partial-page grand total. Each lot has its own balances; an empty list is not an inventory count.
  const lots = rows.slice(0, 100).map(row => {
    const includePurchase = purchaseScope === 'visible-lots' || row.origin_location_id === ctx.locationId;
    return { version: row.version, ...projectLot(db, ctx, lotSnapshot(db, ctx, row).data, includePurchase) };
  });
  const openingConfirmedZero = afterId === '' && lots.length === 0 && openingUnitsAtPoint(db, ctx, productId) === 0;
  return { product: p.data, quantityStatus: 'ledger', lots, hasMore: rows.length > 100,
    ...(openingConfirmedZero ? { openingConfirmedZero: true } : {}) };
}
export function readMovements(db: Database, ctx: CommandContext, lotId: string, afterSequence = 0): Data {
  readLot(db, ctx, lotId); if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) return invalid();
  const rows = db.prepare<[string, string, string, number], { sequence: number; command_id: string; command_location_id: string; transfer_id: string | null; transfer_line_id: string | null; actor_id: string; lot_version: number; line_number: number; kind: string; quantity: number; input_quantity: string; from_kind: string | null; from_ref: string | null; from_used: number | null; to_kind: string | null; to_ref: string | null; to_used: number | null; reason: string; occurred_at: string }>(
    'SELECT * FROM stock_movements WHERE tenant_id=? AND location_id=? AND lot_id=? AND sequence>? ORDER BY sequence LIMIT 101').all(ctx.tenantId, ctx.locationId, lotId, afterSequence);
  return { movements: rows.slice(0, 100).map(row => ({ sequence: row.sequence, commandId: row.command_id, actorId: row.actor_id, version: row.lot_version,
    lineNumber: row.line_number, kind: row.kind, quantity: row.quantity, inputQuantity: JSON.parse(row.input_quantity) as Data,
    from: row.from_kind === null ? null : { kind: row.from_kind, referenceId: row.from_ref, wasAssembled: row.from_used === 1 },
    to: row.to_kind === null ? null : { kind: row.to_kind, referenceId: row.to_ref, wasAssembled: row.to_used === 1 },
    reason: row.reason, occurredAt: row.occurred_at, ...(row.transfer_id === null ? {} : { transferId: row.transfer_id,transferLineId: row.transfer_line_id,commandLocationId: row.command_location_id }) })), hasMore: rows.length > 100 };
}
// Internal domain composition only: caller owns authorization and the existing command transaction.
// Multiple initial receipt lines share one lot version, but never a ledger identity/line number.
type TransferReference=Readonly<{id:string;lineId:string;stockLocationId:string}&({kind?:'material'}|{kind:'bouquet';bouquetId:string;componentLineNumber:number})>;
const movementInserts = new WeakMap<Database, Statement<unknown[]>>();
export function appendStockMovement(db: Database, ctx: CommandContext, lotId: string, commandId: string, version: number, kind: string, input: Data, from: Account | null, to: Account | null, reason: string, lineNumber = 0,
  transfer?: TransferReference): void {
  if (!db.inTransaction) throw new CommandError('INTERNAL_ERROR');
  const amount = quantity(input)!;
  // Ledger point and command author are distinct, explicit facts. Never impersonate source access.
  const stockLocationId=transfer?.stockLocationId??ctx.locationId,ready=transfer?.kind==='bouquet'?transfer:null;
  if (from && accountBalance(db, ctx, lotId, from,stockLocationId) < amount.units) return invalid();
  // Held stock is not a new physical account. Releasing its visibility restriction is explicit;
  // generic allocation/dispatch/write-off cannot consume it, including for an administrator.
  if (from?.kind === 'free' && (stockLocationId!==ctx.locationId||freeQuantity(db, ctx, lotId) - amount.units < heldQuantity(db, ctx, lotId))) return invalid();
  let insert = movementInserts.get(db);
  if (!insert) {
    insert = db.prepare(`INSERT INTO stock_movements(tenant_id,location_id,lot_id,command_id,actor_id,lot_version,line_number,kind,quantity,input_quantity,from_kind,from_ref,from_used,to_kind,to_ref,to_used,reason,command_location_id,transfer_id,transfer_line_id,bouquet_transfer_id,bouquet_transfer_line_id,bouquet_id,bouquet_component_line_number)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    movementInserts.set(db, insert);
  }
  insert.run(ctx.tenantId, stockLocationId, lotId, commandId, ctx.actorId, version, lineNumber, kind, amount.units, JSON.stringify(input),
      from?.kind ?? null, from?.referenceId ?? null, from ? Number(from.wasAssembled) : null, to?.kind ?? null, to?.referenceId ?? null, to ? Number(to.wasAssembled) : null, reason,ctx.locationId,
      ready?null:transfer?.id??null,ready?null:transfer?.lineId??null,ready?.id??null,ready?.lineId??null,ready?.bouquetId??null,ready?.componentLineNumber??null);
}
function movementRights(p: Data): readonly Permission[] {
  if (p.kind === 'write_off') return ['stock.writeoff'];
  if (p.kind === 'dispatch') return ['stock.transfer'];
  const account = (p.kind === 'release' ? p.from : p.to) as Account;
  return account.kind === 'assembly' ? ['bouquets.assemble'] : ['orders.write'];
}
// Internal synchronous primitive for an authorized owning receipt domain. The caller must
// commit its provenance with these stock facts; this is not a generic HTTP endpoint.
export function receiveStockLot(db: Database, ctx: CommandContext, command: Command, lineNumber = 0): void {
  if (!db.inTransaction) throw new CommandError('INTERNAL_ERROR');
  const p = command.payload;
  if (!validPayload('stock.lot.receive', p) || lotRow(db, ctx, command.objectId)) return invalid();
  requirePermissions(db, ctx, ['section.stock', 'stock.read', 'stock.intake', 'prices.write']);
  requireWarehouseDetails(db, ctx);
  if (p.purchasePriceMinor !== null) requirePermissions(db, ctx, ['purchase.write']);
  const product = readProduct(db, ctx, p.productId as string).data, amount = quantity(p.quantity)!;
  if (product.unit === null || (amount.estimated && product.unit !== 'sheet')) return invalid();
  db.prepare(`INSERT INTO stock_lots(tenant_id,id,origin_location_id,product_id,version,received_at,received_quantity,quantity_basis,retail_price_minor,purchase_price_minor)
    VALUES(?,?,?,?,1,?,?,?,?,?)`).run(ctx.tenantId, command.objectId, ctx.locationId, p.productId, p.receivedAt, amount.units, amount.estimated ? 'estimated' : 'counted', p.retailPriceMinor, p.purchasePriceMinor);
  appendStockMovement(db, ctx, command.objectId, command.commandId, 1, 'receipt', p.quantity as Data, null, { kind: 'free', referenceId: null, wasAssembled: false }, '', lineNumber);
}
// INTERNAL core commands, deliberately not installed as HTTP routes. Future receipt/assembly/order/
// transfer handlers must validate their owning domain object and commit it WITH these stock facts,
// rather than exposing arbitrary account/reference IDs from a browser or calling two transactions.
function definition(type: string): CommandDefinition {
  const isProduct = type.startsWith('stock.product.');
  return Object.freeze({ type, validate: p => validPayload(type, p),
    authorize(db, ctx, cmd) {
      readRight(db, ctx);
      requirePermissions(db, ctx, isProduct ? ['stock.intake'] : type === 'stock.lot.receive' ? ['stock.intake', 'prices.write'] : movementRights(cmd.payload));
      if (isProduct) {
        if (type !== 'stock.product.create' && !productRow(db, ctx, cmd.objectId)) throw new CommandError('FORBIDDEN');
      } else {
        if(type==='stock.lot.move'&&[cmd.payload.from,cmd.payload.to].some(value=>{
          const account=value as Account|null;
          return account&&['assembly','transit'].includes(account.kind)&&db.prepare('SELECT 1 FROM bouquet_assemblies WHERE tenant_id=? AND id=?').get(ctx.tenantId,account.referenceId);
        }))return invalid();
        requireWarehouseDetails(db, ctx);
        const row = lotRow(db, ctx, cmd.objectId);
        if (row || type !== 'stock.lot.receive') inPoint(db, ctx, cmd.objectId, row);
        if (type === 'stock.lot.receive') {
          if (!productRow(db, ctx, cmd.payload.productId as string)) throw new CommandError('FORBIDDEN');
          if (cmd.payload.purchasePriceMinor !== null) requirePermissions(db, ctx, ['purchase.write']);
        }
      }
      return true;
    },
    read(db, ctx, cmd) {
      if (isProduct) { const row = productRow(db, ctx, cmd.objectId); return row ? productSnapshot(row) : null; }
      const row = lotRow(db, ctx, cmd.objectId); return row ? lotSnapshot(db, ctx, row) : null;
    },
    apply(db, ctx, cmd, current) {
      const p = cmd.payload;
      if (isProduct) {
        const value = parseProduct(p.product)!;
        if (type === 'stock.product.create') {
          if (current) return invalid();
          db.prepare('INSERT INTO stock_products(tenant_id,id,version,name,description,category,properties,unit) VALUES(?,?,1,?,?,?,?,?)')
            .run(ctx.tenantId, cmd.objectId, value.name, value.description, value.category, JSON.stringify(value.properties), value.unit);
        } else {
          if (current!.data.unit !== value.unit) return invalid();
          db.prepare('UPDATE stock_products SET version=version+1,name=?,description=?,category=?,properties=? WHERE tenant_id=? AND id=?')
            .run(value.name, value.description, value.category, JSON.stringify(value.properties), ctx.tenantId, cmd.objectId);
        }
      } else if (type === 'stock.lot.receive') {
        if (current) return invalid();
        receiveStockLot(db, ctx, cmd);
      } else {
        appendStockMovement(db, ctx, cmd.objectId, cmd.commandId, cmd.expectedVersion + 1, p.kind as string, p.quantity as Data, p.from as Account, p.to as Account | null, p.reason as string);
        db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=?').run(ctx.tenantId, cmd.objectId);
      }
    },
    project(db, ctx, _cmd, data) { readRight(db, ctx); return isProduct ? data : projectLot(db, ctx, data); },
    auditReason: p => typeof p.reason === 'string' ? p.reason : null,
  });
}
export const stockCommands: Readonly<Record<string, CommandDefinition>> = Object.freeze(Object.fromEntries(
  ['stock.product.create', 'stock.product.update', 'stock.lot.receive', 'stock.lot.move'].map(type => [type, definition(type)])));
