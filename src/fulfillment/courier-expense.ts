import type {Database} from 'better-sqlite3';
import {requirePermissions} from '../access/policy.js';
import {parseMinorUnits} from '../contracts/values.mjs';
import {exact} from '../customers/schema.js';
import {readOrder} from '../orders/store.js';
import type {CommandContext, CommandDefinition, Snapshot} from '../platform/commands.js';

const latestRevision = `FROM courier_expense_revisions
  WHERE tenant_id=? AND location_id=? AND order_id=? ORDER BY version DESC LIMIT 1`;

function latestVersion(db: Database, ctx: CommandContext, orderId: string): number {
  return db.prepare<[string, string, string], {version: number}>(`SELECT version ${latestRevision}`)
    .get(ctx.tenantId, ctx.locationId, orderId)?.version ?? 0;
}

function requireCourierExpenseWrite(db: Database, ctx: CommandContext, orderId: string): void {
  requirePermissions(db, ctx, ['delivery.courierExpense.write']);
  readOrder(db, ctx, orderId);
}

export function readCourierExpenseEditContext(db: Database, ctx: CommandContext, orderId: string): {expectedVersion: number} {
  requireCourierExpenseWrite(db, ctx, orderId);
  return {expectedVersion: latestVersion(db, ctx, orderId)};
}

export function readCourierExpense(db: Database, ctx: CommandContext, orderId: string): Snapshot {
  requirePermissions(db, ctx, ['delivery.courierExpense.read']);
  readOrder(db, ctx, orderId);
  const revision = db.prepare<[string, string, string], {version: number; amountMinor: string | null}>(
    `SELECT version, CAST(amount_minor AS TEXT) AS amountMinor ${latestRevision}`).get(ctx.tenantId, ctx.locationId, orderId);
  return {version: revision?.version ?? 0, data: {amountMinor: revision?.amountMinor ?? null}};
}

export const setCourierExpense: CommandDefinition = Object.freeze({
  type: 'fulfillment.delivery.courierexpense.set',
  validate(payload) {
    if (!exact(payload, ['amountMinor'])) return false;
    if (payload.amountMinor === null) return true;
    if (typeof payload.amountMinor !== 'string' || payload.amountMinor.length > 19) return false;
    try { parseMinorUnits(payload.amountMinor); return true; }
    catch { return false; }
  },
  authorize(db, ctx, command) {
    requireCourierExpenseWrite(db, ctx, command.objectId);
    return true;
  },
  read(db, ctx, command) {
    const version = latestVersion(db, ctx, command.objectId);
    return version === 0 ? null : {version, data: {}};
  },
  apply(db, ctx, command) {
    const amount = command.payload.amountMinor;
    db.prepare(`
      INSERT INTO courier_expense_revisions(tenant_id,location_id,order_id,version,amount_minor,actor_id,command_id)
      VALUES (?,?,?,?,?,?,?)
    `).run(ctx.tenantId, ctx.locationId, command.objectId, command.expectedVersion + 1,
      amount === null ? null : parseMinorUnits(amount), ctx.actorId, command.commandId);
  },
  // Authorization was checked inside this transaction before any stored receipt was loaded.
  // Even a conflict or retry discloses only the command envelope and version.
  project: () => ({}),
});
