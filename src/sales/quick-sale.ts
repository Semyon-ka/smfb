import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../access/policy.js';
import { admitCashLedgerFact, canRecordOrderCash, cashRecordingPermissions } from '../cash/ledger.js';
import { activeCashWorkday } from '../cash/period.js';
import { ledgerCommands } from '../money/ledger.js';
import { validMinorAmount, validMoney } from '../money/schema.js';
import { CommandError, executeCommandInWriter } from '../platform/commands.js';
import type { CommandContext, CommandDefinition, Data, Json } from '../platform/commands.js';
import { validConfiguration } from '../settings/schema.js';

export const onboardingSaleType = 'quick.sale.onboarding.record';
const paymentType = 'money.payment.record';
const saleRights = ['section.orders', 'orders.read', 'orders.write', 'payments.record'] as const;
type Sale = { id: string; location_id: string; actor_id: string; workday_id: string; work_date: string;
  recorded_at: string; settings_document_id: string; settings_version: number; total_minor: string; policy_mode: 'onboarding'; stock_accounting: 'unknown'; lines: string };

function exact(value: Data, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function descriptive(value: unknown): value is Data {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { description, quantity } = value as Data;
  return typeof description === 'string' && description.trim().length > 0 && description.length <= 160
    && typeof quantity === 'number' && Number.isSafeInteger(quantity) && quantity > 0;
}

function validLine(value: unknown): boolean {
  if (!descriptive(value)) return false;
  if (value.kind === 'ready_bouquet' || value.kind === 'single_flower') return exact(value, ['kind', 'description', 'quantity']);
  return value.kind === 'assembled_bouquet' && exact(value, ['kind', 'description', 'quantity', 'components'])
    && Array.isArray(value.components) && value.components.length >= 1 && value.components.length <= 30
    && value.components.every(item => descriptive(item) && exact(item, ['description', 'quantity']));
}

function payments(p: Data): readonly Data[] {
  return p.payments as readonly Data[];
}

function saleRecord(db: Database, ctx: CommandContext, id: string): Sale | undefined {
  return db.prepare<[string, string], Sale>(`SELECT id,location_id,actor_id,workday_id,work_date,recorded_at,
    settings_document_id,settings_version,CAST(total_minor AS TEXT) total_minor,policy_mode,stock_accounting,lines
    FROM quick_sales WHERE tenant_id=? AND id=?`).get(ctx.tenantId, id);
}

function readPolicy(db: Database, ctx: CommandContext) {
  const row = db.prepare<[string, string], { document_id: string; version: number; configuration: string }>(
    `SELECT r.document_id,r.version,r.configuration FROM settings_revisions r
      JOIN locations l ON l.tenant_id=r.tenant_id AND l.id=r.location_id AND l.kind='store'
      WHERE r.tenant_id=? AND r.location_id=? ORDER BY r.version DESC LIMIT 1`)
    .get(ctx.tenantId, ctx.locationId);
  if (!row) return null;
  const config: unknown = JSON.parse(row.configuration);
  if (!validConfiguration(config)) throw new CommandError('INTERNAL_ERROR');
  return { enabled: config.compositionRequired === false, documentId: row.document_id, version: row.version };
}

export function readQuickSaleOptions(db: Database, ctx: CommandContext) {
  const { permissions } = requirePermissions(db, ctx, saleRights);
  const policy = readPolicy(db, ctx);
  const workdayActive = !!activeCashWorkday(db, ctx);
  return { enabled: policy?.enabled === true,
    settings: policy ? { documentId: policy.documentId, version: policy.version } : null,
    workdayActive, canRecordCash: workdayActive && canRecordOrderCash(db, ctx, permissions) };
}

const ledgerPayment = ledgerCommands({
  resolve(db, ctx, id) {
    const row = saleRecord(db, ctx, id);
    return row?.actor_id === ctx.actorId ? { tenantId: ctx.tenantId, locationId: row.location_id, id: row.id } : null;
  },
  admit: admitCashLedgerFact,
})[paymentType]!;

export const onboardingSale: CommandDefinition = {
  type: onboardingSaleType,
  validate(p) {
    return exact(p, ['totalMinor', 'lines', 'payments']) && validMinorAmount(p.totalMinor)
      && Array.isArray(p.lines) && p.lines.length >= 1 && p.lines.length <= 30 && p.lines.every(validLine)
      && Array.isArray(p.payments) && p.payments.length >= 1 && p.payments.length <= 8
      && p.payments.every(item => !!item && typeof item === 'object' && !Array.isArray(item) && validMoney(paymentType, item as Data))
      && payments(p).reduce((sum, item) => sum + BigInt(item.amountMinor as string), 0n) === BigInt(p.totalMinor);
  },
  authorize(db, ctx, cmd) {
    requirePermissions(db, ctx, saleRights);
    if (cmd.expectedVersion !== 0) throw new CommandError('VALIDATION_ERROR');
    if (payments(cmd.payload).some(item => item.method === 'cash')) requirePermissions(db, ctx, cashRecordingPermissions);
    const existing = saleRecord(db, ctx, cmd.objectId);
    return !existing || (existing.location_id === ctx.locationId && existing.actor_id === ctx.actorId);
  },
  read(db, ctx, cmd) {
    const row = saleRecord(db, ctx, cmd.objectId);
    if (!row) return null;
    return { version: 1, data: { actorId: row.actor_id, locationId: row.location_id, workdayId: row.workday_id,
      workDate: row.work_date, recordedAt: row.recorded_at, settings: { documentId: row.settings_document_id, version: row.settings_version },
      totalMinor: row.total_minor, currency: 'RUB', policyMode: row.policy_mode, stockAccounting: row.stock_accounting, lines: JSON.parse(row.lines) as Json } };
  },
  apply(db, ctx, cmd) {
    const workday = activeCashWorkday(db, ctx);
    const policy = readPolicy(db, ctx);
    const parts = payments(cmd.payload);
    if (!workday || !policy?.enabled || (parts.some(p => p.method === 'cash')
      && !canRecordOrderCash(db, ctx, requirePermissions(db, ctx, cashRecordingPermissions).permissions))) {
      throw new CommandError('QUICK_SALE_NOT_READY');
    }
    if (db.prepare('SELECT 1 FROM orders WHERE tenant_id=? AND id=?').get(ctx.tenantId, cmd.objectId)
      || db.prepare('SELECT 1 FROM money_facts WHERE tenant_id=? AND obligation_id=?').get(ctx.tenantId, cmd.objectId)) {
      throw new CommandError('FORBIDDEN');
    }
    const p = cmd.payload;
    db.prepare(`INSERT INTO quick_sales(tenant_id,location_id,id,command_id,actor_id,workday_id,work_date,recorded_at,
      settings_document_id,settings_version,policy_mode,stock_accounting,total_minor,lines) VALUES(?,?,?,?,?,?,?,?,?,?,'onboarding','unknown',?,?)`)
      .run(ctx.tenantId, ctx.locationId, cmd.objectId, cmd.commandId, ctx.actorId, workday.id, workday.declared_work_date,
        new Date().toISOString(), policy.documentId, policy.version, BigInt(p.totalMinor as string), JSON.stringify(p.lines));
    // The outer command owns COMMIT. Each payment reuses the native ledger command, audit and cash admission.
    for (const [expectedVersion, pay] of parts.entries()) {
      const result = executeCommandInWriter(db, ctx, { schemaVersion: 1, commandId: randomUUID(), type: paymentType,
        objectId: cmd.objectId, expectedVersion, payload: pay }, ledgerPayment);
      if (result.outcome !== 'applied') throw new CommandError('INTERNAL_ERROR');
    }
  },
  project: (_db, _ctx, _cmd, data) => data,
};
