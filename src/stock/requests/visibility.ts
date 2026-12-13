import type { Database } from 'better-sqlite3';
import { requireObject, requirePermissions } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition, Data, Snapshot } from '../../platform/commands.js';
import { keys, uuid, validSearch } from './schema.js';
import { freeQuantity, warehouse } from './visibility-policy.js';

const forbidden = (): never => { throw new CommandError('FORBIDDEN'); };
const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };
const readRight = (db: Database, ctx: CommandContext) => requirePermissions(db, ctx, ['section.stock', 'stock.read', 'stock.sources.read']);
type Link = { tenant_id: string; location_id: string; id: string; source_location_id: string };
type Revision = { version: number; enabled: number; actor_id: string; command_id: string; occurred_at: string };
type Lot = { tenant_id: string; origin_location_id: string; id: string; product_id: string; version: number };
type Hold = { lot_version: number; quantity: number; comment: string; actor_id: string; command_id: string; occurred_at: string };
function linkRow(db: Database, ctx: CommandContext, id: string): Link | undefined {
  return db.prepare<[string, string], Link>('SELECT * FROM stock_source_links WHERE tenant_id=? AND id=?').get(ctx.tenantId, id);
}
function sourceManage(db: Database, ctx: CommandContext, sourceId: string): void {
  requirePermissions(db, ctx, ['section.stock', 'stock.read', 'stock.sources.manage']);
  if (!db.prepare('SELECT 1 FROM locations WHERE tenant_id=? AND id=?').get(ctx.tenantId, sourceId)) return forbidden();
  // Configuring a directed connection requires independent authority at BOTH ends, never a union
  // of unrelated assignments. Reading an already allowed source does not grant work there.
  requirePermissions(db, { ...ctx, locationId: sourceId }, ['section.stock', 'stock.read', 'stock.sources.manage']);
}
function linkScope(ctx: CommandContext, id: string, row: Link | undefined): asserts row is Link {
  requireObject(ctx, id, row ? { tenantId: row.tenant_id, locationId: row.location_id, id: row.id } : null);
}
function linkSnapshot(db: Database, row: Link): Snapshot {
  const rev = db.prepare<[string, string], Revision>('SELECT * FROM stock_source_revisions WHERE tenant_id=? AND link_id=? ORDER BY version DESC LIMIT 1').get(row.tenant_id, row.id);
  if (!rev) throw new CommandError('INTERNAL_ERROR');
  return { version: rev.version, data: { id: row.id, locationId: row.location_id, sourceLocationId: row.source_location_id,
    enabled: rev.enabled === 1, actorId: rev.actor_id, commandId: rev.command_id, occurredAt: rev.occurred_at } };
}
export function readSourceLink(db: Database, ctx: CommandContext, id: string): Snapshot {
  requirePermissions(db, ctx, ['section.stock', 'stock.read', 'stock.sources.manage']);
  const row = linkRow(db, ctx, id); linkScope(ctx, id, row); sourceManage(db, ctx, row.source_location_id);
  return linkSnapshot(db, row);
}
// Administrative discovery of EXISTING connections only. Authorization precedes pagination:
// a forbidden endpoint contributes neither metadata nor a hasMore/cursor hint.
export function listSourceLinks(db: Database, ctx: CommandContext, afterId = ''): Data {
  requirePermissions(db, ctx, ['section.stock', 'stock.read', 'stock.sources.manage']);
  if (afterId !== '' && !uuid(afterId)) return invalid();
  const links: Data[] = [];
  const rows = db.prepare<[string, string, string], { id: string; source_location_id: string; name: string; kind: string; enabled: number }>(
    `SELECT l.id,l.source_location_id,p.name,p.kind,r.enabled FROM stock_source_links l
     JOIN locations p ON p.tenant_id=l.tenant_id AND p.id=l.source_location_id
     JOIN stock_source_revisions r ON r.tenant_id=l.tenant_id AND r.link_id=l.id AND r.version=
       (SELECT MAX(v.version) FROM stock_source_revisions v WHERE v.tenant_id=l.tenant_id AND v.link_id=l.id)
     WHERE l.tenant_id=? AND l.location_id=? AND l.id>? ORDER BY l.id`).iterate(ctx.tenantId, ctx.locationId, afterId);
  for (const row of rows) {
    try { sourceManage(db, ctx, row.source_location_id); }
    catch (error) { if (error instanceof CommandError && error.code === 'FORBIDDEN') continue; throw error; }
    links.push({ id: row.id, sourceLocationId: row.source_location_id, name: row.name, kind: row.kind, enabled: row.enabled === 1 });
    if (links.length === 101) break;
  }
  return { links: links.slice(0, 100), hasMore: links.length > 100 };
}
// Resolve only an EXISTING directed link in the selected point. The public source ID is not
// a management UUID. Lookup and the unchanged BOTH-end object policy share the caller's transaction.
export function readSourceLinkBySource(db: Database, ctx: CommandContext, sourceId: string): Snapshot {
  requirePermissions(db, ctx, ['section.stock', 'stock.read', 'stock.sources.manage']);
  if (typeof sourceId !== 'string' || !sourceId.trim() || sourceId.length > 128) return invalid();
  const row = db.prepare<[string, string, string], { id: string }>(
    'SELECT id FROM stock_source_links WHERE tenant_id=? AND location_id=? AND source_location_id=?')
    .get(ctx.tenantId, ctx.locationId, sourceId);
  if (!row) return forbidden();
  return readSourceLink(db, ctx, row.id);
}
function privateRight(db: Database, ctx: CommandContext): void {
  requirePermissions(db, ctx, ['section.stock', 'stock.read', 'stock.hidden.read']);
  if (!warehouse(db, ctx)) return forbidden();
}
function lotRow(db: Database, ctx: CommandContext, id: string): Lot {
  const row = db.prepare<[string, string], Lot>('SELECT tenant_id,id,origin_location_id,product_id,version FROM stock_lots WHERE tenant_id=? AND id=?').get(ctx.tenantId, id);
  requireObject(ctx, id, row ? { tenantId: row.tenant_id, locationId: row.origin_location_id, id: row.id } : null);
  return row!;
}
function holdSnapshot(db: Database, ctx: CommandContext, lot: Lot): Snapshot {
  const h = db.prepare<[string, string], Hold>('SELECT * FROM stock_private_holds WHERE tenant_id=? AND lot_id=? ORDER BY lot_version DESC LIMIT 1').get(ctx.tenantId, lot.id);
  const free = freeQuantity(db, ctx, lot.id), held = h?.quantity ?? 0;
  return { version: lot.version, data: { lotId: lot.id, productId: lot.product_id, locationId: ctx.locationId,
    freeQuantity: free, heldQuantity: held, availableQuantity: free - held, comment: h?.comment ?? '',
    actorId: h?.actor_id ?? null, commandId: h?.command_id ?? null, occurredAt: h?.occurred_at ?? null } };
}
export function readPrivateHold(db: Database, ctx: CommandContext, id: string): Snapshot {
  privateRight(db, ctx); return holdSnapshot(db, ctx, lotRow(db, ctx, id));
}
export function privateHoldHistory(db: Database, ctx: CommandContext, id: string, afterVersion = 0): Data {
  privateRight(db, ctx); lotRow(db, ctx, id);
  if (!Number.isSafeInteger(afterVersion) || afterVersion < 0) return invalid();
  const rows = db.prepare<[string, string, number], Hold>(`SELECT * FROM stock_private_holds
    WHERE tenant_id=? AND lot_id=? AND lot_version>? ORDER BY lot_version LIMIT 101`).all(ctx.tenantId, id, afterVersion);
  return { events: rows.slice(0, 100).map(h => ({ version: h.lot_version, quantity: h.quantity, comment: h.comment,
    actorId: h.actor_id, commandId: h.command_id, occurredAt: h.occurred_at })), hasMore: rows.length > 100 };
}

function searchText(db: Database, input: Data): string {
  db.function('stock_visibility_lower', { deterministic: true }, (text: unknown) => typeof text === 'string' ? text.toLocaleLowerCase('ru-RU') : '');
  return (input.query as string).trim().toLocaleLowerCase('ru-RU');
}
// Discovery is private even when a lot has no hold or free stock. It supplies identities for a
// separate explicit snapshot read, never quantities, prices, comments or cross-point authority.
export function searchPrivateLots(db: Database, ctx: CommandContext, input: unknown): Data {
  privateRight(db, ctx); if (!validSearch(input, false)) return invalid();
  const query = searchText(db, input);
  const rows = db.prepare<[string, string, string, string], {
    id: string; product_id: string; name: string; unit: 'piece' | 'sheet'; received_at: string;
  }>(`SELECT l.id,l.product_id,p.name,p.unit,l.received_at FROM stock_lots l
    JOIN stock_products p ON p.tenant_id=l.tenant_id AND p.id=l.product_id
    WHERE l.tenant_id=? AND l.origin_location_id=? AND l.id>?
      AND instr(stock_visibility_lower(p.name),?)>0 ORDER BY l.id LIMIT 101`)
    .all(ctx.tenantId, ctx.locationId, input.afterId as string, query);
  return { lots: rows.slice(0, 100).map(l => ({ lotId: l.id, productId: l.product_id, locationId: ctx.locationId,
    name: l.name, unit: l.unit, receivedAt: l.received_at })), hasMore: rows.length > 100 };
}

const enabledLink = `EXISTS(SELECT 1 FROM stock_source_links l WHERE l.tenant_id=p.tenant_id AND l.source_location_id=p.id AND l.location_id=?
  AND (SELECT r.enabled FROM stock_source_revisions r WHERE r.tenant_id=l.tenant_id AND r.link_id=l.id ORDER BY r.version DESC LIMIT 1)=1)`;
function sourceRight(db: Database, ctx: CommandContext, sourceId: string): void {
  readRight(db, ctx);
  if (sourceId === ctx.locationId) return;
  if (!db.prepare(`SELECT 1 FROM locations p WHERE p.tenant_id=? AND p.id=? AND ${enabledLink}`).get(ctx.tenantId, sourceId, ctx.locationId)) return forbidden();
}
export function listSources(db: Database, ctx: CommandContext, afterId = ''): Data {
  readRight(db, ctx);
  if (typeof afterId !== 'string' || afterId.length > 128) return invalid();
  const rows = db.prepare<[string, string, string], { id: string; name: string; kind: string }>(`SELECT p.id,p.name,p.kind FROM locations p
    WHERE p.tenant_id=? AND p.id>? AND ${enabledLink} ORDER BY p.id LIMIT 101`).all(ctx.tenantId, afterId, ctx.locationId);
  return { sources: rows.slice(0, 100).map(p => ({ id: p.id, name: p.name, kind: p.kind })), hasMore: rows.length > 100 };
}
// Aggregate all lots BEFORE pagination. No partially paginated totals, purchase/received quantities,
// lot versions or private notes reach this projection. Assembly/reservations/transit aren't available.
// Actual incoming transfer credits establish local presence; source stock/holds stay source-local.
const availability = `WITH lot_available AS (
  SELECT l.product_id,
    coalesce((SELECT SUM(CASE WHEN m.to_kind='free' THEN m.quantity ELSE 0 END - CASE WHEN m.from_kind='free' THEN m.quantity ELSE 0 END)
      FROM stock_movements m WHERE m.tenant_id=l.tenant_id AND m.location_id=@point AND m.lot_id=l.id),0) -
    coalesce((SELECT h.quantity FROM stock_private_holds h WHERE h.tenant_id=l.tenant_id AND h.location_id=@point AND h.lot_id=l.id ORDER BY h.lot_version DESC LIMIT 1),0) n
  FROM stock_lots l WHERE l.tenant_id=@tenant AND (l.origin_location_id=@point OR EXISTS(
    SELECT 1 FROM stock_movements m WHERE m.tenant_id=l.tenant_id AND m.lot_id=l.id AND m.location_id=@point AND m.kind='transfer_in'))
), product_available AS (SELECT product_id,SUM(n) n FROM lot_available GROUP BY product_id)
SELECT p.id,p.name,p.unit,coalesce(a.n,0) n FROM stock_products p LEFT JOIN product_available a ON a.product_id=p.id
WHERE p.tenant_id=@tenant`;
type PublicRow = { id: string; name: string; unit: 'piece' | 'sheet' | null; n: bigint };
function publicProduct(row: PublicRow): Data {
  if (row.n < 0n || row.n > BigInt(Number.MAX_SAFE_INTEGER)) throw new CommandError('INTERNAL_ERROR');
  return { id: row.id, name: row.name, unit: row.unit, availableQuantity: row.unit === null ? null : Number(row.n), quantityStatus: row.unit === null ? 'untracked' : 'ledger' };
}
export function sourceAvailability(db: Database, ctx: CommandContext, sourceId: string, input: unknown): Data {
  sourceRight(db, ctx, sourceId); if (!validSearch(input, false)) return invalid();
  const query = searchText(db, input);
  const rows = db.prepare<{ tenant: string; point: string; after: string; query: string }, PublicRow>(availability +
    ' AND p.unit IS NOT NULL AND a.n>0 AND p.id>@after AND instr(stock_visibility_lower(p.name),@query)>0 ORDER BY p.id LIMIT 101')
    .safeIntegers().all({ tenant: ctx.tenantId, point: sourceId, after: input.afterId as string, query });
  return { products: rows.slice(0, 100).map(publicProduct), hasMore: rows.length > 100 };
}
export function sourceProduct(db: Database, ctx: CommandContext, sourceId: string, productId: string): Data {
  sourceRight(db, ctx, sourceId);
  const row = db.prepare<{ tenant: string; point: string; product: string }, PublicRow>(availability + ' AND p.id=@product')
    .safeIntegers().get({ tenant: ctx.tenantId, point: sourceId, product: productId });
  if (!row) return forbidden();
  // A known catalog entry with no available stock is 0 both for a fully hidden and an absent lot.
  return publicProduct(row);
}

const sourceCommand: CommandDefinition = Object.freeze({
  type: 'stock.source.set',
  validate: p => keys(p, ['sourceLocationId', 'enabled']) && typeof p.sourceLocationId === 'string' &&
    p.sourceLocationId.length > 0 && p.sourceLocationId.length <= 128 && typeof p.enabled === 'boolean',
  authorize(db, ctx, cmd) {
    sourceManage(db, ctx, cmd.payload.sourceLocationId as string);
    const row = linkRow(db, ctx, cmd.objectId);
    if (row) { linkScope(ctx, cmd.objectId, row); if (row.source_location_id !== cmd.payload.sourceLocationId) return forbidden(); }
    return true;
  },
  read(db, ctx, cmd) { const row = linkRow(db, ctx, cmd.objectId); return row ? linkSnapshot(db, row) : null; },
  apply(db, ctx, cmd, current) {
    if (ctx.locationId === cmd.payload.sourceLocationId) return invalid();
    if (!current) {
      if (db.prepare('SELECT 1 FROM stock_source_links WHERE tenant_id=? AND location_id=? AND source_location_id=?').get(ctx.tenantId, ctx.locationId, cmd.payload.sourceLocationId)) return invalid();
      db.prepare('INSERT INTO stock_source_links(tenant_id,location_id,id,source_location_id) VALUES(?,?,?,?)').run(ctx.tenantId, ctx.locationId, cmd.objectId, cmd.payload.sourceLocationId);
    }
    db.prepare('INSERT INTO stock_source_revisions(tenant_id,location_id,link_id,version,enabled,actor_id,command_id) VALUES(?,?,?,?,?,?,?)')
      .run(ctx.tenantId, ctx.locationId, cmd.objectId, cmd.expectedVersion + 1, Number(cmd.payload.enabled), ctx.actorId, cmd.commandId);
  },
  project(db, ctx, _cmd, d) {
    sourceManage(db, ctx, d.sourceLocationId as string);
    return { id: d.id!, locationId: d.locationId!, sourceLocationId: d.sourceLocationId!, enabled: d.enabled!, actorId: d.actorId!, commandId: d.commandId!, occurredAt: d.occurredAt! };
  },
});
const holdCommand: CommandDefinition = Object.freeze({
  type: 'stock.hold.set',
  validate: p => keys(p, ['quantity', 'comment']) && typeof p.quantity === 'number' && Number.isInteger(p.quantity) &&
    p.quantity >= 0 && p.quantity <= 2147483647 && typeof p.comment === 'string' && p.comment.length <= 1000,
  authorize(db, ctx, cmd) {
    privateRight(db, ctx); requirePermissions(db, ctx, ['stock.hidden.manage']); lotRow(db, ctx, cmd.objectId); return true;
  },
  read(db, ctx, cmd) { return holdSnapshot(db, ctx, lotRow(db, ctx, cmd.objectId)); },
  apply(db, ctx, cmd) {
    if ((cmd.payload.quantity as number) > freeQuantity(db, ctx, cmd.objectId)) return invalid();
    db.prepare('INSERT INTO stock_private_holds(tenant_id,location_id,lot_id,lot_version,quantity,comment,actor_id,command_id) VALUES(?,?,?,?,?,?,?,?)')
      .run(ctx.tenantId, ctx.locationId, cmd.objectId, cmd.expectedVersion + 1, cmd.payload.quantity, cmd.payload.comment, ctx.actorId, cmd.commandId);
    // Share the lot version with physical operations: a concurrent hold/spend cannot both win.
    db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=?').run(ctx.tenantId, cmd.objectId);
  },
  project(db, ctx, _cmd, d) {
    privateRight(db, ctx);
    return { lotId: d.lotId!, productId: d.productId!, locationId: d.locationId!, freeQuantity: d.freeQuantity!, heldQuantity: d.heldQuantity!,
      availableQuantity: d.availableQuantity!, comment: d.comment!, actorId: d.actorId!, commandId: d.commandId!, occurredAt: d.occurredAt! };
  },
  // Private comments belong only to protected hold history, never the generic audit reason.
});
export const visibilityCommands: Readonly<Record<string, CommandDefinition>> = Object.freeze({ 'stock.source.set': sourceCommand, 'stock.hold.set': holdCommand });
