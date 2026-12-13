import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition } from '../../platform/commands.js';
import { appendStockMovement, openingUnitsAtPoint, readProduct, trackedAtPoint } from '../core.js';
import { hasSalesWithUnknownStockUsage } from '../counts/store.js';
import { requireWarehouseDetails } from '../requests/visibility-policy.js';
import { exact, isUuid, MAX_QUANTITY, money } from '../schema.js';

type Line = { productId: string; actualUnits: number; retailPriceMinor: string };
type Group = 'flowers' | 'packaging';
const reason = 'Открывающая ревизия';

function validGroup(group: unknown): group is Group {
  return group === 'flowers' || group === 'packaging';
}

function requireOpeningAdmin(db: Database, ctx: CommandContext): void {
  const access = requirePermissions(db, ctx, ['section.stock', 'stock.read', 'stock.correct']);
  if (access.role !== 'admin') throw new CommandError('FORBIDDEN');
  requireWarehouseDetails(db, ctx);
}

function classification(db: Database, ctx: CommandContext, productId: string) {
  return db.prepare<[string, string, string], { group: Group; version: number }>(`
    SELECT item_group AS "group",version FROM stock_opening_classifications
    WHERE tenant_id=? AND location_id=? AND product_id=? ORDER BY version DESC LIMIT 1
  `).get(ctx.tenantId, ctx.locationId, productId);
}

export function readOpeningClassification(db: Database, ctx: CommandContext, productId: string) {
  requireOpeningAdmin(db, ctx);
  const quantitative = readProduct(db, ctx, productId).data.unit !== null;
  const current = classification(db, ctx, productId);
  return {
    productId, locationId: ctx.locationId, group: current?.group ?? null, version: current?.version ?? 0,
    canChange: quantitative && openingUnitsAtPoint(db, ctx, productId) === undefined,
    canOpen: quantitative && !!current && !trackedAtPoint(db, ctx, productId),
  };
}

export function readOpeningCoverage(db: Database, ctx: CommandContext) {
  requireOpeningAdmin(db, ctx);
  const totals = db.prepare<[string, string], { group: Group; classified: number; opened: number }>(`
    SELECT c.item_group AS "group", COUNT(*) AS classified, COUNT(o.id) AS opened
    FROM stock_opening_classifications c
    LEFT JOIN stock_opening_lines l
      ON l.tenant_id=c.tenant_id AND l.location_id=c.location_id AND l.product_id=c.product_id AND l.classification_version=c.version
    LEFT JOIN stock_openings o
      ON o.tenant_id=l.tenant_id AND o.location_id=l.location_id AND o.id=l.opening_id AND o.item_group=c.item_group
    WHERE c.tenant_id=? AND c.location_id=?
      AND c.version=(SELECT max(latest.version) FROM stock_opening_classifications latest
        WHERE latest.tenant_id=c.tenant_id AND latest.location_id=c.location_id AND latest.product_id=c.product_id)
    GROUP BY c.item_group
  `).all(ctx.tenantId, ctx.locationId);
  const groups: Group[] = ['flowers', 'packaging'];
  return {
    locationId: ctx.locationId,
    hasSalesWithUnknownStockUsage: hasSalesWithUnknownStockUsage(db, ctx),
    groups: groups.map(group => totals.find(row => row.group === group) ?? { group, classified: 0, opened: 0 }),
  };
}

export const stockOpeningClassificationCommand: CommandDefinition = {
  type: 'stock.opening.classify',
  validate(input) { return exact(input, ['group']) && validGroup(input.group); },
  authorize(db, ctx, cmd) {
    requireOpeningAdmin(db, ctx);
    if (readProduct(db, ctx, cmd.objectId).data.unit === null) throw new CommandError('VALIDATION_ERROR');
    return true;
  },
  read(db, ctx, cmd) {
    const current = classification(db, ctx, cmd.objectId);
    return current ? { version: current.version, data: { productId: cmd.objectId, locationId: ctx.locationId, group: current.group } } : null;
  },
  apply(db, ctx, cmd) {
    const nextVersion = cmd.expectedVersion + 1;
    if (!Number.isSafeInteger(nextVersion) || openingUnitsAtPoint(db, ctx, cmd.objectId) !== undefined) throw new CommandError('VALIDATION_ERROR');
    db.prepare(`INSERT INTO stock_opening_classifications(tenant_id,location_id,product_id,version,item_group,command_id,actor_id)
      VALUES(?,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, cmd.objectId, nextVersion, cmd.payload.group, cmd.commandId, ctx.actorId);
  },
  project(_db, _ctx, _cmd, data) { return data; },
  auditReason() { return 'Классификация для открытия складского учёта'; },
};

export const stockOpeningCommand: CommandDefinition = {
  type: 'stock.opening.confirm',
  validate(input) {
    if (!exact(input, ['group', 'lines']) || !validGroup(input.group) ||
      !Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > 100) return false;
    const products = new Set<string>();
    for (const row of input.lines) {
      if (!exact(row, ['productId', 'actualUnits', 'retailPriceMinor']) || !isUuid(row.productId) ||
        typeof row.actualUnits !== 'number' || !Number.isSafeInteger(row.actualUnits) || row.actualUnits < 0 ||
        row.actualUnits > MAX_QUANTITY || !money(row.retailPriceMinor) || products.has(row.productId)) return false;
      products.add(row.productId);
    }
    return true;
  },
  authorize(db, ctx, cmd) {
    requireOpeningAdmin(db, ctx);
    if (cmd.expectedVersion !== 0) throw new CommandError('VALIDATION_ERROR');
    if (db.prepare('SELECT 1 FROM stock_openings WHERE tenant_id=? AND id=? AND location_id<>?')
      .get(ctx.tenantId, cmd.objectId, ctx.locationId)) throw new CommandError('FORBIDDEN');
    return true;
  },
  read(db, ctx, cmd) {
    const header = db.prepare<[string, string, string], { group: string; actorId: string; occurredAt: string }>(`
      SELECT item_group AS "group",actor_id AS actorId,occurred_at AS occurredAt FROM stock_openings
      WHERE tenant_id=? AND location_id=? AND id=?
    `).get(ctx.tenantId, ctx.locationId, cmd.objectId);
    if (!header) return null;
    const lines = db.prepare<[string, string, string], Line & { lotId: string | null }>(`
      SELECT product_id AS productId,actual_units AS actualUnits,retail_price_minor AS retailPriceMinor,lot_id AS lotId
      FROM stock_opening_lines WHERE tenant_id=? AND location_id=? AND opening_id=? ORDER BY line_number
    `).all(ctx.tenantId, ctx.locationId, cmd.objectId);
    return { version: 1, data: { id: cmd.objectId, locationId: ctx.locationId, ...header, lines } };
  },
  apply(db, ctx, cmd) {
    const lines = (cmd.payload.lines as unknown as Line[]).map(line => {
      const product = readProduct(db, ctx, line.productId);
      const current = classification(db, ctx, line.productId);
      if (product.data.unit === null || !current || current.group !== cmd.payload.group || trackedAtPoint(db, ctx, line.productId)) {
        throw new CommandError('VALIDATION_ERROR');
      }
      return { ...line, classificationVersion: current.version };
    });
    const at = new Date().toISOString();
    db.prepare(`INSERT INTO stock_openings(tenant_id,location_id,id,command_id,item_group,line_count,actor_id,occurred_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, cmd.objectId, cmd.commandId, cmd.payload.group, lines.length, ctx.actorId, at);
    const addLine = db.prepare(`INSERT INTO stock_opening_lines(tenant_id,location_id,opening_id,line_number,product_id,classification_version,actual_units,retail_price_minor,lot_id)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    const addLot = db.prepare(`INSERT INTO stock_lots(tenant_id,id,origin_location_id,product_id,version,received_at,received_quantity,quantity_basis,retail_price_minor,purchase_price_minor)
      VALUES(?,?,?,?,1,?,?,'counted',?,NULL)`);
    for (const [index, line] of lines.entries()) {
      const lotId = line.actualUnits > 0 ? randomUUID() : null;
      addLine.run(ctx.tenantId, ctx.locationId, cmd.objectId, index, line.productId, line.classificationVersion,
        line.actualUnits, line.retailPriceMinor, lotId);
      if (lotId === null) continue;
      addLot.run(ctx.tenantId, lotId, ctx.locationId, line.productId, at, line.actualUnits, line.retailPriceMinor);
      appendStockMovement(db, ctx, lotId, cmd.commandId, 1, 'stock_opening', { units: line.actualUnits },
        null, { kind: 'free', referenceId: null, wasAssembled: false }, reason, index);
    }
  },
  project(_db, _ctx, _cmd, data) { return data; },
  auditReason() { return reason; },
};
