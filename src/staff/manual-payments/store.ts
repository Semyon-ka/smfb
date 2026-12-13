import type {KeyObject} from 'node:crypto';
import type {Database} from 'better-sqlite3';
import {readAccess, requirePermissions} from '../../access/policy.js';
import type {Permission} from '../../access/policy.js';
import {appendCashEvent, requireCashPayoutPeriod} from '../../cash/period.js';
import {privateCashMovementType} from '../../cash/schema.js';
import {readOrder} from '../../orders/store.js';
import {CommandError} from '../../platform/commands.js';
import type {Command, CommandContext, CommandDefinition} from '../../platform/commands.js';
import {accrueManualPayment, recordManualPayment, validAccrual, validPayout} from './schema.js';
import type {ManualPayout} from './schema.js';

type Entry = {
  object_id: string; version: number; command_id: string; actor_id: string;
  kind: 'accrual' | ManualPayout['kind']; employee_id: string | null; from_date: string | null; through_date: string | null;
  recipient_name: string | null; order_id: string | null; amount_minor: string;
  method: ManualPayout['method'] | null; source: ManualPayout['source'] | null;
  purpose: string; comment: string; cash_period_id: string | null; occurred_at: string;
};
const columns = `object_id,version,command_id,actor_id,kind,employee_id,from_date,through_date,recipient_name,order_id,
  CAST(amount_minor AS TEXT) AS amount_minor,method,source,purpose,comment,cash_period_id,occurred_at`;
const forbidden = (): never => { throw new CommandError('FORBIDDEN'); };
const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };
const cashRights = ['section.cash', 'cash.read', 'cash.record'] as const;

function root(db: Database, ctx: CommandContext, id: string): Entry | undefined {
  const row = db.prepare<[string, string], Entry & {location_id: string}>(`
    SELECT location_id,${columns} FROM staff_manual_payment_entries WHERE tenant_id=? AND object_id=? AND version=1
  `).get(ctx.tenantId, id);
  if (row && row.location_id !== ctx.locationId) forbidden();
  return row;
}
function administrator(db: Database, ctx: CommandContext, permission: Permission): void {
  if (requirePermissions(db, ctx, [permission]).role !== 'admin') forbidden();
}
function authorizeExternal(db: Database, ctx: CommandContext, kind: 'supplier' | 'courier', orderId: string | null, write: boolean): void {
  if (kind === 'supplier') administrator(db, ctx, write ? 'purchase.write' : 'purchase.read');
  else {
    administrator(db, ctx, write ? 'delivery.courierExpense.write' : 'delivery.courierExpense.read');
    readOrder(db, ctx, orderId!);
  }
}
function staffTotals(db: Database, ctx: CommandContext, accrual: Entry) {
  const {version, paid} = db.prepare<[string, string, string], {version: number; paid: string}>(`
    SELECT COALESCE(MAX(version),1) AS version, CAST(COALESCE(SUM(amount_minor),0) AS TEXT) AS paid
    FROM staff_manual_payment_entries WHERE tenant_id=? AND location_id=? AND object_id=? AND kind='staff'
  `).get(ctx.tenantId, ctx.locationId, accrual.object_id)!;
  return {version, accruedMinor: accrual.amount_minor, paidMinor: paid, outstandingMinor: String(BigInt(accrual.amount_minor) - BigInt(paid))};
}
function payoutDto(entry: Entry) {
  return {version: entry.version, kind: entry.kind, amountMinor: entry.amount_minor, method: entry.method,
    source: entry.source, purpose: entry.purpose, comment: entry.comment, actorId: entry.actor_id,
    occurredAt: entry.occurred_at, cashPeriodId: entry.cash_period_id};
}

export function readManualPayment(db: Database, ctx: CommandContext, id: string, after: number) {
  const entry = root(db, ctx, id);
  if (!entry || entry.kind === 'staff') return forbidden();
  if (entry.kind !== 'accrual') {
    authorizeExternal(db, ctx, entry.kind, entry.order_id, false);
    if (after !== 0) return invalid();
    return {id, recipientName: entry.recipient_name, orderId: entry.order_id, payout: payoutDto(entry)};
  }
  if (entry.employee_id !== ctx.actorId) administrator(db, ctx, 'payroll.read');
  else readAccess(db, ctx);
  const payouts = db.prepare<[string, string, string, number], Entry>(`
    SELECT ${columns} FROM staff_manual_payment_entries
    WHERE tenant_id=? AND location_id=? AND object_id=? AND kind='staff' AND version>? ORDER BY version LIMIT 101
  `).all(ctx.tenantId, ctx.locationId, id, after);
  return {id, employeeId: entry.employee_id, fromDate: entry.from_date, throughDate: entry.through_date,
    purpose: entry.purpose, ...staffTotals(db, ctx, entry), payouts: payouts.slice(0, 100).map(payoutDto), hasMore: payouts.length>100};
}

export function readOwnAccruals(db: Database, ctx: CommandContext, after: string) {
  readAccess(db, ctx);
  const rows = db.prepare<[string, string, string, string], Entry>(`
    SELECT ${columns} FROM staff_manual_payment_entries
    WHERE tenant_id=? AND location_id=? AND employee_id=? AND kind='accrual' AND object_id>?
    ORDER BY object_id LIMIT 101
  `).all(ctx.tenantId, ctx.locationId, ctx.actorId, after);
  const accruals = rows.slice(0, 100).map(entry => ({id: entry.object_id, fromDate: entry.from_date, throughDate: entry.through_date,
    ...staffTotals(db, ctx, entry)}));
  return {accruals, next: rows.length>100 ? accruals.at(-1)!.id : null};
}

export function readManualPaymentOptions(db: Database, ctx: CommandContext, employeeId?: string) {
  administrator(db, ctx, 'payroll.write');
  if (!employeeId) {
    const employees = db.prepare<[string, string], {id: string; login: string}>(`
      SELECT a.id,a.login FROM staff_assignments s
      JOIN staff_accounts a ON a.tenant_id=s.tenant_id AND a.id=s.account_id
      WHERE s.tenant_id=? AND s.location_id=? AND s.enabled=1 AND a.disabled=0 ORDER BY a.login,a.id
    `).all(ctx.tenantId, ctx.locationId);
    return {employees};
  }
  const canRead = readAccess(db, ctx).permissions.includes('payroll.read');
  const accruals = db.prepare<[number, string, string, string], {
    id: string; fromDate: string; throughDate: string; version: number; outstandingMinor: string | null;
  }>(`
    SELECT a.object_id AS id,a.from_date AS fromDate,a.through_date AS throughDate,
      COALESCE(MAX(p.version),1) AS version,
      CASE WHEN ? THEN CAST(a.amount_minor-COALESCE(SUM(p.amount_minor),0) AS TEXT) END AS outstandingMinor
    FROM staff_manual_payment_entries a LEFT JOIN staff_manual_payment_entries p
      ON p.tenant_id=a.tenant_id AND p.object_id=a.object_id AND p.kind='staff'
    WHERE a.tenant_id=? AND a.location_id=? AND a.employee_id=? AND a.kind='accrual'
    GROUP BY a.object_id HAVING a.amount_minor>COALESCE(SUM(p.amount_minor),0)
    ORDER BY a.through_date DESC,a.object_id
  `).all(Number(canRead), ctx.tenantId, ctx.locationId, employeeId);
  return {accruals};
}

function authorizePayout(db: Database, ctx: CommandContext, input: Command): boolean {
  const payment = input.payload;
  if (!validPayout(payment)) return false;
  const entry = root(db, ctx, input.objectId);
  if (payment.kind === 'staff') {
    if (!entry || entry.kind !== 'accrual') return false;
    const access = readAccess(db, ctx);
    const ownCash = access.role === 'florist' && entry.employee_id === ctx.actorId && payment.source === 'register';
    if (!ownCash && !(access.role === 'admin' && access.permissions.includes('payroll.write'))) return false;
  } else {
    if (entry && entry.kind !== payment.kind) return false;
    authorizeExternal(db, ctx, payment.kind, payment.kind === 'courier' ? payment.orderId : null, true);
    if (entry?.kind === 'courier') readOrder(db, ctx, entry.order_id!);
  }
  if (payment.source === 'register') requirePermissions(db, ctx, cashRights);
  return true;
}

function readVersion(db: Database, ctx: CommandContext, input: Command) {
  const entry = root(db, ctx, input.objectId);
  if (!entry) return null;
  return {version: entry.kind === 'accrual' ? staffTotals(db, ctx, entry).version : 1, data: {}};
}

export function manualPaymentCommands(intentKey: KeyObject): Readonly<Record<string, CommandDefinition>> {
  const accrue: CommandDefinition = {
    type: accrueManualPayment, intentKey, validate: validAccrual,
    authorize(db, ctx, input) {
      administrator(db, ctx, 'payroll.write');
      const entry = root(db, ctx, input.objectId);
      return !entry || entry.kind === 'accrual';
    },
    read: readVersion,
    apply(db, ctx, input, current) {
      if (current || !validAccrual(input.payload)) return invalid();
      const p = input.payload;
      const employee = db.prepare(`SELECT 1 FROM staff_assignments s
        JOIN staff_accounts a ON a.tenant_id=s.tenant_id AND a.id=s.account_id
        WHERE s.tenant_id=? AND s.location_id=? AND s.account_id=? AND s.enabled=1 AND a.disabled=0
      `).get(ctx.tenantId, ctx.locationId, p.employeeId);
      if (!employee) return forbidden();
      if (db.prepare(`SELECT 1 FROM staff_manual_payment_entries WHERE tenant_id=? AND location_id=? AND employee_id=?
        AND kind='accrual' AND from_date<=? AND through_date>=?`)
        .get(ctx.tenantId, ctx.locationId, p.employeeId, p.throughDate, p.fromDate)) return invalid();
      db.prepare(`INSERT INTO staff_manual_payment_entries(tenant_id,location_id,object_id,version,command_id,actor_id,
        kind,employee_id,from_date,through_date,amount_minor,purpose,comment,occurred_at)
        VALUES(?,?,?,1,?,?,'accrual',?,?,?,?,?,'',?)`)
        .run(ctx.tenantId, ctx.locationId, input.objectId, input.commandId, ctx.actorId, p.employeeId, p.fromDate,
          p.throughDate, BigInt(p.amountMinor), p.purpose.trim(), new Date().toISOString());
    },
    project: () => ({}),
  };

  const record: CommandDefinition = {
    type: recordManualPayment, intentKey, validate: validPayout, authorize: authorizePayout, read: readVersion,
    apply(db, ctx, input, current) {
      const p = input.payload;
      if (!validPayout(p)) return invalid();
      const entry = root(db, ctx, input.objectId);
      if (p.kind === 'staff') {
        if (!entry || BigInt(p.amountMinor) > BigInt(staffTotals(db, ctx, entry).outstandingMinor)) return invalid();
      } else if (current) return invalid();
      const cash = p.cashPeriodId ? requireCashPayoutPeriod(db, ctx, p.cashPeriodId, p.comment) : null;
      const at = new Date().toISOString();
      db.prepare(`INSERT INTO staff_manual_payment_entries(tenant_id,location_id,object_id,version,command_id,actor_id,
        kind,employee_id,recipient_name,order_id,amount_minor,method,source,purpose,comment,cash_period_id,occurred_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(ctx.tenantId, ctx.locationId, input.objectId, input.expectedVersion+1, input.commandId, ctx.actorId, p.kind,
          entry?.employee_id ?? null, p.kind === 'staff' ? null : p.recipientName.trim(), p.kind === 'courier' ? p.orderId : null,
          BigInt(p.amountMinor), p.method, p.source, p.purpose.trim(), p.comment, p.cashPeriodId, at);
      if (cash) appendCashEvent(db, ctx, {...cash, kind: privateCashMovementType, commandId: input.commandId, at});
    },
    project: () => ({}),
  };
  return Object.freeze({[accrue.type]: Object.freeze(accrue), [record.type]: Object.freeze(record)});
}
