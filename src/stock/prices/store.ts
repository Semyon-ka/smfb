import type { Database } from 'better-sqlite3';
import type { CommandContext, CommandDefinition, Data, Snapshot } from '../../platform/commands.js';
import { CommandError } from '../../platform/commands.js';
import { requirePermissions } from '../../access/policy.js';
import { readLot } from '../core.js';
import { lotPrices } from './values.js';
import { isUuid } from '../schema.js';
import { requireWarehouseDetails } from '../requests/visibility-policy.js';

// Discovery for the actual price editor; never expose procurement, quantities or hidden holds.
export function priceCatalog(db: Database, ctx: CommandContext, search: unknown = '', after: unknown = ''): Data {
  requirePermissions(db, ctx, ['section.stock', 'stock.read']); requireWarehouseDetails(db, ctx);
  if (typeof search !== 'string' || search.length > 200 || typeof after !== 'string' || (after !== '' && !isUuid(after)))
    throw new CommandError('VALIDATION_ERROR');
  db.function('lot_price_lower', { deterministic: true }, (value: unknown) => typeof value === 'string' ? value.toLowerCase() : '');
  const rows = db.prepare<[string, string, string, string], { id: string; name: string; unit: string; received_at: string }>(
    `SELECT l.id,p.name,p.unit,l.received_at FROM stock_lots l JOIN stock_products p ON p.tenant_id=l.tenant_id AND p.id=l.product_id
     WHERE l.tenant_id=? AND l.origin_location_id=? AND l.id>? AND instr(lot_price_lower(p.name),?)>0 ORDER BY l.id LIMIT 101`)
    .all(ctx.tenantId, ctx.locationId, after, search.trim().toLowerCase());
  return { lots: rows.slice(0, 100).map(row => ({ id: row.id, name: row.name, unit: row.unit, receivedAt: row.received_at })), hasMore: rows.length > 100 };
}

const money = (value: unknown): boolean => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
function priceOrigin(db: Database, ctx: CommandContext, id: string): void {
  readLot(db, ctx, id);
  if (!db.prepare('SELECT 1 FROM stock_lots WHERE tenant_id=? AND id=? AND origin_location_id=?').get(ctx.tenantId,id,ctx.locationId)) throw new CommandError('FORBIDDEN');
}
function snapshot(db: Database, ctx: CommandContext, id: string): Snapshot {
  priceOrigin(db, ctx, id);
  const lot = readLot(db, ctx, id);
  const row = db.prepare<[string, string], { tenant_id: string; id: string; retail_price_minor: string; purchase_price_minor: string | null }>(
    'SELECT tenant_id,id,retail_price_minor,purchase_price_minor FROM stock_lots WHERE tenant_id=? AND id=?').get(ctx.tenantId, id)!;
  return { version: lot.version, data: { id, ...lotPrices(db, row) } };
}
function project(db: Database, ctx: CommandContext, id: string, data: Data): Data {
  priceOrigin(db, ctx, id); // Receiving stock does not grant authority over global origin prices/history.
  const rights = requirePermissions(db, ctx, ['section.stock', 'stock.read']).permissions;
  const out: Record<string, Data[string]> = { id: data.id!, retailPriceMinor: data.retailPriceMinor!, retailPriceVersion: data.retailPriceVersion! };
  if (rights.includes('purchase.read')) {
    out.purchasePriceMinor = data.purchasePriceMinor!; out.purchasePriceVersion = data.purchasePriceVersion!;
    out.purchaseComparison = data.purchasePriceMinor === null ? 'unknown' : BigInt(data.retailPriceMinor as string) < BigInt(data.purchasePriceMinor as string) ? 'below' : 'not_below';
  }
  // No per-lot comparison flag/margin/unknown marker without purchase.read: it is a cost oracle.
  return out;
}
export function readPrices(db: Database, ctx: CommandContext, id: string): Snapshot {
  const current = snapshot(db, ctx, id); return { version: current.version, data: project(db, ctx, id, current.data) };
}
type Revision = { sequence: number; lot_version: number; field: 'retail' | 'purchase'; old_price_minor: string | null; new_price_minor: string | null; actor_id: string; command_id: string; occurred_at: string };
export function priceHistory(db: Database, ctx: CommandContext, id: string, after = 0): Data {
  priceOrigin(db, ctx, id);
  if (!Number.isSafeInteger(after) || after < 0) throw new CommandError('VALIDATION_ERROR');
  const purchaseRead = requirePermissions(db, ctx, ['section.stock', 'stock.read']).permissions.includes('purchase.read');
  // Filter before pagination: hidden purchase changes must not affect public rows or hasMore.
  const rows = db.prepare<[string, string, number, number], Revision>(`SELECT * FROM stock_price_revisions
    WHERE tenant_id=? AND lot_id=? AND sequence>? AND (?=1 OR field='retail') ORDER BY sequence LIMIT 101`).all(ctx.tenantId, id, after, Number(purchaseRead));
  const retail: Data[] = [], purchase: Data[] = [];
  if (after === 0) {
    const initial = db.prepare<[string, string], { retail_price_minor: string; purchase_price_minor: string | null; actor_id: string; command_id: string; occurred_at: string }>(
      `SELECT l.retail_price_minor,l.purchase_price_minor,m.actor_id,m.command_id,m.occurred_at FROM stock_lots l JOIN stock_movements m
       ON m.tenant_id=l.tenant_id AND m.lot_id=l.id AND m.kind IN('receipt','stock_count_gain','stock_opening') AND m.lot_version=1 WHERE l.tenant_id=? AND l.id=?`).get(ctx.tenantId, id);
    if (!initial) throw new CommandError('INTERNAL_ERROR');
    const fact = { sequence: 0, version: 1, actorId: initial.actor_id, commandId: initial.command_id, occurredAt: initial.occurred_at, oldPriceMinor: null };
    retail.push({ ...fact, newPriceMinor: initial.retail_price_minor });
    if (purchaseRead) purchase.push({ ...fact, newPriceMinor: initial.purchase_price_minor });
  }
  for (const row of rows.slice(0, 100)) (row.field === 'retail' ? retail : purchase).push({ sequence: row.sequence, version: row.lot_version,
    oldPriceMinor: row.old_price_minor, newPriceMinor: row.new_price_minor, actorId: row.actor_id, commandId: row.command_id, occurredAt: row.occurred_at });
  return { retail, ...(purchaseRead ? { purchase } : {}), hasMore: rows.length > 100, nextSequence: rows.slice(0, 100).at(-1)?.sequence ?? after };
}
function definition(field: 'retail' | 'purchase'): CommandDefinition {
  const key = field === 'retail' ? 'retailPriceMinor' : 'purchasePriceMinor';
  return Object.freeze({ type: `stock.lot.${field}.set`,
    validate: payload => Object.keys(payload).length === 1 && Object.hasOwn(payload, key) && (money(payload[key]) || (field === 'purchase' && payload[key] === null)),
    authorize(db, ctx, command) { priceOrigin(db, ctx, command.objectId); requirePermissions(db, ctx, [field === 'retail' ? 'prices.write' : 'purchase.write']); return true; },
    read: (db, ctx, command) => snapshot(db, ctx, command.objectId),
    apply(db, ctx, command, current) {
      db.prepare(`INSERT INTO stock_price_revisions(tenant_id,location_id,lot_id,lot_version,field,old_price_minor,new_price_minor,actor_id,command_id)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, command.objectId, command.expectedVersion + 1, field, current!.data[key], command.payload[key], ctx.actorId, command.commandId);
      db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=?').run(ctx.tenantId, command.objectId);
    },
    project: (db, ctx, command, data) => project(db, ctx, command.objectId, data),
  });
}
export const stockPriceCommands: Readonly<Record<string, CommandDefinition>> = Object.freeze(Object.fromEntries(['retail', 'purchase'].map(field => {
  const command = definition(field as 'retail' | 'purchase'); return [command.type, command];
})));
