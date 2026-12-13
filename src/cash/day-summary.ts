import type {Database} from 'better-sqlite3';
import type {Access} from '../access/policy.js';
import type {CommandContext} from '../platform/commands.js';
import type {Method} from '../money/schema.js';

type CustomerTotals = Readonly<{receivedMinor: string; refundedMinor: string}>;
type InternalTotals = Readonly<{depositMinor: string; withdrawalMinor: string; expenseMinor: string}>;
type PayoutKind = 'staff' | 'supplier' | 'courier';
export type PayoutTotals = Readonly<{registerMinor: string; otherCashMinor: string; transferMinor: string}>;
type PayoutSummary = Readonly<{recorded: boolean} & Partial<Record<PayoutKind, PayoutTotals>>>;
export type CashDaySummary = Readonly<{
  date: string;
  timeZone: string;
  customer: Readonly<Record<Method, CustomerTotals>>;
  internal: Readonly<Record<'cash' | 'transfer', InternalTotals>>;
  payouts?: PayoutSummary;
}>;
export type CashDayCalendar = Intl.DateTimeFormat;

export function cashDayCalendar(timeZone: string): CashDayCalendar {
  if (timeZone.length > 100 || !/^(?:UTC|[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(timeZone)) {
    throw new Error('INVALID_CASH_TIME_ZONE');
  }
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, calendar: 'iso8601', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
  });
}

function calendarDate(calendar: CashDayCalendar, at: Date): string {
  const parts = calendar.formatToParts(at);
  const year = parts.find(part => part.type === 'year')!.value.padStart(4, '0');
  const month = parts.find(part => part.type === 'month')!.value;
  const day = parts.find(part => part.type === 'day')!.value;
  return `${year}-${month}-${day}`;
}

const dayMs = 86_400_000;
type CustomerEntry = {method: Method; direction: 'payment' | 'refund'; amount: string; occurredAt: string};
type InternalEntry = {method: 'cash' | 'transfer'; kind: 'deposit' | 'withdrawal' | 'expense'; amount: string; occurredAt: string};
type DayScope = [string, string, string, string];
type PayoutEntry = {kind: PayoutKind; channel: 'register' | 'otherCash' | 'transfer'; amount: string | null; occurredAt: string};

function readDayPayouts(db: Database, scope: DayScope, calendar: CashDayCalendar, date: string, access: Access): PayoutSummary | undefined {
  const canRead = {
    staff: access.role === 'admin' && access.permissions.includes('payroll.read'),
    supplier: access.role === 'admin' && access.permissions.includes('purchase.read'),
    courier: access.role === 'admin' && access.permissions.includes('orders.read') && access.permissions.includes('delivery.courierExpense.read'),
  };
  // Readers without the category grant get presence only, even when there is a single payout.
  const entries = db.prepare<[number, number, number, ...DayScope], PayoutEntry>(`
    SELECT kind, CASE WHEN source='register' THEN 'register' WHEN method='cash' THEN 'otherCash' ELSE 'transfer' END AS channel,
      CASE WHEN (kind='staff' AND ?) OR (kind='supplier' AND ?) OR (kind='courier' AND ?)
        THEN CAST(amount_minor AS TEXT) END AS amount, occurred_at AS occurredAt
    FROM staff_manual_payment_entries WHERE tenant_id=? AND location_id=? AND occurred_at>=? AND occurred_at<?
      AND kind IN ('staff','supplier','courier')
  `).iterate(Number(canRead.staff), Number(canRead.supplier), Number(canRead.courier), ...scope);
  const totals: Partial<Record<PayoutKind, {register: bigint; otherCash: bigint; transfer: bigint}>> = {};
  let recorded = false;
  for (const entry of entries) {
    if (calendarDate(calendar, new Date(entry.occurredAt)) !== date) continue;
    recorded = true;
    if (entry.amount === null) continue;
    const category = totals[entry.kind] ??= {register: 0n, otherCash: 0n, transfer: 0n};
    category[entry.channel] += BigInt(entry.amount);
  }
  const visible: Partial<Record<PayoutKind, PayoutTotals>> = {};
  for (const kind of ['staff', 'supplier', 'courier'] as const) {
    const category = totals[kind];
    if (category) visible[kind] = {
      registerMinor: String(category.register), otherCashMinor: String(category.otherCash), transferMinor: String(category.transfer),
    };
  }
  return recorded ? {recorded, ...visible} : undefined;
}

export function readCashDaySummary(db: Database, context: CommandContext, calendar: CashDayCalendar, access: Access): CashDaySummary {
  const date = calendarDate(calendar, new Date());
  const midnightUtc = Date.parse(date + 'T00:00:00.000Z');
  // The wide UTC range covers all named zone offsets. Compare civil dates inside it so
  // a UTC offset or DST transition never forces the local day to be 24 hours long.
  const scope: DayScope = [context.tenantId, context.locationId,
    new Date(midnightUtc - dayMs).toISOString(), new Date(midnightUtc + 2 * dayMs).toISOString()];

  const sales = {
    cash: {payment: 0n, refund: 0n}, card: {payment: 0n, refund: 0n},
    qr: {payment: 0n, refund: 0n}, transfer: {payment: 0n, refund: 0n},
  };
  // Corrections amend the original fact's date and classification.
  const facts = db.prepare<typeof scope, CustomerEntry>(`
    SELECT head.method, head.direction, CAST(head.amount_minor AS TEXT) AS amount, root.recorded_at AS occurredAt
    FROM money_facts root
    JOIN money_facts head ON head.tenant_id=root.tenant_id AND head.location_id=root.location_id
      AND head.obligation_id=root.obligation_id AND head.root_id=root.id
    WHERE root.tenant_id=? AND root.location_id=? AND root.recorded_at>=? AND root.recorded_at<?
      AND root.replaces_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM money_facts next WHERE next.tenant_id=head.tenant_id AND next.replaces_id=head.id)
  `).iterate(...scope);
  for (const fact of facts) {
    if (calendarDate(calendar, new Date(fact.occurredAt)) === date) sales[fact.method][fact.direction] += BigInt(fact.amount);
  }

  const movements = {
    cash: {deposit: 0n, withdrawal: 0n, expense: 0n},
    transfer: {deposit: 0n, withdrawal: 0n, expense: 0n},
  };
  const entries = db.prepare<typeof scope, InternalEntry>(`
    SELECT method, kind, CAST(amount_minor AS TEXT) AS amount, occurred_at AS occurredAt
    FROM cash_internal_movements
    WHERE tenant_id=? AND location_id=? AND occurred_at>=? AND occurred_at<?
      AND kind IN ('deposit','withdrawal','expense')
  `).iterate(...scope);
  for (const entry of entries) {
    if (calendarDate(calendar, new Date(entry.occurredAt)) === date) movements[entry.method][entry.kind] += BigInt(entry.amount);
  }

  const customerTotals = ({payment, refund}: typeof sales.cash): CustomerTotals => ({
    receivedMinor: String(payment), refundedMinor: String(refund),
  });
  const internalTotals = ({deposit, withdrawal, expense}: typeof movements.cash): InternalTotals => ({
    depositMinor: String(deposit), withdrawalMinor: String(withdrawal), expenseMinor: String(expense),
  });
  const payouts = readDayPayouts(db, scope, calendar, date, access);
  return {
    date, timeZone: calendar.resolvedOptions().timeZone!,
    customer: {cash: customerTotals(sales.cash), card: customerTotals(sales.card),
      qr: customerTotals(sales.qr), transfer: customerTotals(sales.transfer)},
    internal: {cash: internalTotals(movements.cash), transfer: internalTotals(movements.transfer)},
    ...(payouts ? {payouts} : {}),
  };
}
