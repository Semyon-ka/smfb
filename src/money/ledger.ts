import type { Database } from 'better-sqlite3';
import { requireObject, requirePermissions, requireTransaction } from '../access/policy.js';
import { CommandError } from '../platform/commands.js';
import type { Command, CommandContext, CommandDefinition, Data, Snapshot } from '../platform/commands.js';
import { uuid, validMoney } from './schema.js';
import type { Direction, Method } from './schema.js';

export type MoneyFact = Readonly<{
  id: string; obligationId: string; version: number; rootId: string; replacesId: string | null;
  action: 'record' | 'correction'; direction: Direction; paymentId: string | null;
  amountMinor: string; currency: 'RUB'; method: Method; verificationBasis: string; reason: string | null;
  source: 'manual_staff'; actorId: string; recordedAt: string;
}>;
export type ProposedFact = Omit<MoneyFact, 'recordedAt' | 'version'>;
// Internal synchronous DB adapter, NOT browser input. The owner of the obligation must resolve its
// actual tenant/point relation. Admission must enforce live cash/period/closed-day policy and compose
// any required cash effects in THIS transaction. No network, COMMIT or async work in either hook.
// No adapter is installed in the application yet; omitted adapter denies all reads and writes.
export type LedgerBoundary = Readonly<{
  resolve: (db: Database, context: CommandContext, obligationId: string) => Readonly<{ tenantId: string; locationId: string; id: string }> | null;
  admit: (db: Database, context: CommandContext, fact: ProposedFact, previous: MoneyFact | null) => boolean;
}>;
type Row = {
  id: string; obligation_id: string; version: number; root_id: string; replaces_id: string | null;
  direction: Direction; payment_id: string | null; amount_minor: string; method: Method;
  verification_basis: string; reason: string | null; actor_id: string; recorded_at: string;
};
const columns = `f.id,f.obligation_id,f.version,f.root_id,f.replaces_id,f.direction,f.payment_id,
  CAST(f.amount_minor AS TEXT) amount_minor,f.method,f.verification_basis,f.reason,f.actor_id,f.recorded_at`;
const scope = 'f.tenant_id=? AND f.location_id=? AND f.obligation_id=?';
const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };
function sync<T>(value: T): T {
  if (value !== null && (typeof value === 'object' || typeof value === 'function') && 'then' in value) {
    void Promise.resolve(value).catch(() => {}); throw new CommandError('INTERNAL_ERROR');
  }
  return value;
}
function checkedBoundary(boundary?: LedgerBoundary): LedgerBoundary {
  if (!boundary) throw new CommandError('FORBIDDEN');
  if ([boundary.resolve, boundary.admit].some(fn => typeof fn !== 'function' || ['AsyncFunction', 'AsyncGeneratorFunction'].includes(fn.constructor.name)))
    throw new CommandError('INTERNAL_ERROR');
  return boundary;
}
function access(db: Database, ctx: CommandContext, id: string, boundary?: LedgerBoundary): LedgerBoundary {
  requireTransaction(db);
  requirePermissions(db, ctx, ['section.orders', 'orders.read']);
  if (!uuid(id)) invalid();
  const adapter = checkedBoundary(boundary);
  requireObject(ctx, id, sync(adapter.resolve(db, ctx, id)));
  return adapter;
}
function fact(row: Row): MoneyFact {
  return Object.freeze({ id: row.id, obligationId: row.obligation_id, version: row.version,
    rootId: row.root_id, replacesId: row.replaces_id, action: row.replaces_id === null ? 'record' : 'correction',
    direction: row.direction, paymentId: row.payment_id, amountMinor: row.amount_minor, currency: 'RUB', method: row.method,
    verificationBasis: row.verification_basis, reason: row.reason, source: 'manual_staff', actorId: row.actor_id, recordedAt: row.recorded_at });
}
function byId(db: Database, ctx: CommandContext, obligationId: string, id: string): MoneyFact | null {
  const row = db.prepare<[string, string, string, string], Row>(`SELECT ${columns} FROM money_facts f WHERE ${scope} AND f.id=?`)
    .get(ctx.tenantId, ctx.locationId, obligationId, id);
  return row ? fact(row) : null;
}
function heads(db: Database, ctx: CommandContext, id: string): IterableIterator<Row> {
  return db.prepare<[string, string, string], Row>(`SELECT ${columns} FROM money_facts f WHERE ${scope}
    AND NOT EXISTS(SELECT 1 FROM money_facts next WHERE next.tenant_id=f.tenant_id AND next.replaces_id=f.id)`)
    .iterate(ctx.tenantId, ctx.locationId, id);
}
function snapshot(db: Database, ctx: CommandContext, id: string): Snapshot | null {
  const latest = db.prepare<[string, string, string], Row>(`SELECT ${columns} FROM money_facts f WHERE ${scope} ORDER BY f.version DESC LIMIT 1`)
    .get(ctx.tenantId, ctx.locationId, id);
  if (!latest) return null;
  let received = 0n, refunded = 0n;
  // Aggregate in BigInt, not JS number or SQLite SUM (which can overflow even valid individual facts).
  for (const row of heads(db, ctx, id)) {
    if (row.direction === 'payment') received += BigInt(row.amount_minor); else refunded += BigInt(row.amount_minor);
  }
  return { version: latest.version, data: { lastFact: fact(latest), totals: {
    currency: 'RUB', receivedMinor: String(received), refundedMinor: String(refunded), netMinor: String(received - refunded),
  } } };
}
export function readLedger(db: Database, ctx: CommandContext, obligationId: string, boundary?: LedgerBoundary): Snapshot | null {
  access(db, ctx, obligationId, boundary); return snapshot(db, ctx, obligationId);
}
export function readLedgerHistory(db: Database, ctx: CommandContext, obligationId: string, afterVersion = 0, boundary?: LedgerBoundary): Data {
  access(db, ctx, obligationId, boundary);
  if (!Number.isSafeInteger(afterVersion) || afterVersion < 0) invalid();
  const rows = db.prepare<[string, string, string, number], Row>(`SELECT ${columns} FROM money_facts f WHERE ${scope} AND f.version>? ORDER BY f.version LIMIT 101`)
    .all(ctx.tenantId, ctx.locationId, obligationId, afterVersion);
  return { facts: rows.slice(0, 100).map(fact), hasMore: rows.length > 100 };
}
export function readRefundablePayments(db: Database, ctx: CommandContext, obligationId: string, boundary: LedgerBoundary) {
  access(db, ctx, obligationId, boundary);
  requirePermissions(db, ctx, ['payments.refund']);
  const returned = new Map<string, bigint>();
  const payments: Row[] = [];
  for (const row of heads(db, ctx, obligationId)) {
    if (row.direction === 'payment') payments.push(row);
    else if (row.payment_id !== null) {
      returned.set(row.payment_id, (returned.get(row.payment_id) ?? 0n) + BigInt(row.amount_minor));
    }
  }
  return payments.sort((left, right) => left.version - right.version).flatMap(row => {
    const balance = BigInt(row.amount_minor) - (returned.get(row.root_id) ?? 0n);
    if (balance < 0n) throw new CommandError('INTERNAL_ERROR');
    return balance === 0n ? [] : [{paymentId: row.root_id, method: row.method, refundableMinor: String(balance)}];
  });
}
function previousFact(db: Database, ctx: CommandContext, cmd: Command): MoneyFact | null {
  if (cmd.type !== 'money.fact.correct') return null;
  const previous = byId(db, ctx, cmd.objectId, cmd.payload.replacesId as string);
  if (!previous) invalid();
  return previous;
}
function authorize(db: Database, ctx: CommandContext, cmd: Command, boundary?: LedgerBoundary): boolean {
  access(db, ctx, cmd.objectId, boundary);
  // Before returning replayed/conflicted data, re-check the right for the original direction.
  const previous = previousFact(db, ctx, cmd);
  requirePermissions(db, ctx, [(previous?.direction ?? (cmd.type === 'money.refund.record' ? 'refund' : 'payment')) === 'refund' ? 'payments.refund' : 'payments.record']);
  return true;
}
function proposal(ctx: CommandContext, cmd: Command, previous: MoneyFact | null): ProposedFact {
  return Object.freeze({ id: cmd.commandId, obligationId: cmd.objectId,
    rootId: previous?.rootId ?? cmd.commandId, replacesId: previous?.id ?? null, action: previous ? 'correction' : 'record',
    direction: previous?.direction ?? (cmd.type === 'money.refund.record' ? 'refund' : 'payment'),
    paymentId: previous?.paymentId ?? (cmd.type === 'money.refund.record' ? cmd.payload.paymentId as string : null),
    amountMinor: cmd.payload.amountMinor as string, currency: 'RUB', method: cmd.payload.method as Method,
    verificationBasis: cmd.payload.verificationBasis as string, reason: previous ? cmd.payload.reason as string : null,
    source: 'manual_staff', actorId: ctx.actorId });
}
function checkReplacementAndRefunds(db: Database, ctx: CommandContext, proposed: ProposedFact, previous: MoneyFact | null): void {
  if (previous && db.prepare('SELECT 1 FROM money_facts WHERE tenant_id=? AND replaces_id=?').get(ctx.tenantId, previous.id)) invalid();
  // Refunds belong to the stable original payment, not to another obligation or a correction ID.
  const paymentRoot = proposed.direction === 'payment' ? proposed.rootId : proposed.paymentId!;
  if (proposed.direction === 'refund') {
    const root = byId(db, ctx, proposed.obligationId, paymentRoot);
    if (!root || root.direction !== 'payment' || root.rootId !== root.id) invalid();
  }
  let paid = proposed.direction === 'payment' ? BigInt(proposed.amountMinor) : 0n;
  let returned = proposed.direction === 'refund' ? BigInt(proposed.amountMinor) : 0n;
  for (const row of heads(db, ctx, proposed.obligationId)) {
    if (row.root_id === proposed.rootId) continue;
    if (row.direction === 'payment' && row.root_id === paymentRoot) paid = BigInt(row.amount_minor);
    if (row.direction === 'refund' && row.payment_id === paymentRoot) returned += BigInt(row.amount_minor);
  }
  if (returned > paid) invalid();
}
export function ledgerCommands(boundary?: LedgerBoundary): Readonly<Record<string, CommandDefinition>> {
  // Capture the installed callbacks; later mutation of a registry object cannot change this command.
  const adapter = boundary ? Object.freeze({ resolve: boundary.resolve, admit: boundary.admit }) : undefined;
  const output: Record<string, CommandDefinition> = {};
  for (const type of ['money.payment.record', 'money.refund.record', 'money.fact.correct']) {
    output[type] = Object.freeze({
      type, validate: (p: Data) => validMoney(type, p),
      authorize: (db: Database, ctx: CommandContext, cmd: Command) => authorize(db, ctx, cmd, adapter),
      read: (db: Database, ctx: CommandContext, cmd: Command) => snapshot(db, ctx, cmd.objectId),
      apply(db: Database, ctx: CommandContext, cmd: Command) {
        const previous = previousFact(db, ctx, cmd), proposed = proposal(ctx, cmd, previous);
        checkReplacementAndRefunds(db, ctx, proposed, previous);
        if (sync(checkedBoundary(adapter).admit(db, ctx, proposed, previous)) !== true) throw new CommandError('FORBIDDEN');
        db.prepare(`INSERT INTO money_facts(tenant_id,location_id,id,obligation_id,version,root_id,replaces_id,direction,payment_id,
          amount_minor,method,verification_basis,reason,actor_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(ctx.tenantId, ctx.locationId, proposed.id, proposed.obligationId, cmd.expectedVersion + 1, proposed.rootId,
            proposed.replacesId, proposed.direction, proposed.paymentId, BigInt(proposed.amountMinor), proposed.method,
            proposed.verificationBasis, proposed.reason, ctx.actorId);
      },
      project(db: Database, ctx: CommandContext, cmd: Command, data: Data) {
        authorize(db, ctx, cmd, adapter); return { lastFact: data.lastFact!, totals: data.totals! };
      },
      auditReason: (p: Data) => type === 'money.fact.correct' ? p.reason as string : null,
    });
  }
  return Object.freeze(output);
}
