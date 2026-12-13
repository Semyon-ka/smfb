import type { Database } from 'better-sqlite3';
import { transaction } from '../database/transaction.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, Data, Json } from '../platform/commands.js';
import { readPrincipal } from './sessions.js';
import type { Principal } from './sessions.js';

// Finite server-owned vocabulary. Unknown rights never match, including for an administrator.
export const TODAY_PUBLICATION_PERMISSION = 'today.publication.manage';
export const TODAY_PHOTO_ATTACH_PERMISSION = 'today.photo.attach';
export const PERMISSIONS = Object.freeze([
  'section.orders', 'section.chat', 'section.stock', 'section.cash', 'section.access',
  'orders.read', 'orders.write', 'orders.cancel', 'orders.recipient.contact.read', 'chat.read', 'chat.reply',
  'bouquets.read', 'bouquets.assemble', 'stock.read', 'stock.intake', 'stock.writeoff', 'stock.correct', 'stock.transfer',
  'stock.requests.write', 'stock.sources.read', 'stock.sources.manage', 'stock.hidden.read', 'stock.hidden.manage',
  'prices.write', 'cash.read', 'cash.record', 'cash.correctClosed', 'payments.record', 'payments.refund',
  'purchase.read', 'purchase.write', 'payroll.read', 'payroll.write', 'audit.read', 'audit.reason',
  'delivery.courierExpense.read', 'delivery.courierExpense.write',
  'export.read', 'media.read', 'media.write', 'access.manage', TODAY_PUBLICATION_PERMISSION, TODAY_PHOTO_ATTACH_PERMISSION,
] as const);
export type Permission = typeof PERMISSIONS[number];
export function isTodayManagedPermission(permission: Permission): boolean {
  return permission === TODAY_PUBLICATION_PERMISSION || permission === TODAY_PHOTO_ATTACH_PERMISSION;
}
export type Role = 'admin' | 'florist' | 'manager';
// Templates are applied explicitly when an assignment is saved. Persist the effective grants: changing
// this list in a later release cannot silently grant rights to an existing employee (template v1).
const common: readonly Permission[] = ['section.orders', 'section.chat', 'section.stock', 'orders.read', 'orders.write',
  'orders.cancel', 'chat.read', 'chat.reply', 'bouquets.read', 'stock.read', 'payments.record', 'payments.refund', 'media.read', 'media.write'];
export const ROLE_TEMPLATES: Readonly<Record<Role, readonly Permission[]>> = Object.freeze({
  admin: Object.freeze(PERMISSIONS.filter(permission => !isTodayManagedPermission(permission) &&
    permission !== 'orders.recipient.contact.read' && permission !== 'payroll.write' &&
    permission !== 'delivery.courierExpense.read' && permission !== 'delivery.courierExpense.write')),
  florist: Object.freeze([...common, 'section.cash', 'cash.read', 'cash.record', 'bouquets.assemble',
    'stock.intake', 'stock.writeoff', 'stock.correct', 'stock.requests.write', 'stock.sources.read', 'prices.write'] as Permission[]),
  // Cash/stock modification can be explicitly allowed here by an administrator; login is not a grant.
  manager: Object.freeze([...common]),
});
export function isPermission(value: unknown): value is Permission { return typeof value === 'string' && (PERMISSIONS as readonly string[]).includes(value); }
export function permissionList(value: unknown): value is Permission[] {
  return Array.isArray(value) && value.length <= PERMISSIONS.length && value.every(isPermission) && new Set(value).size === value.length;
}
export type Access = Readonly<{ assignmentId: string; version: number; role: Role; permissions: readonly Permission[] }>;
export function requireTransaction(db: Database): void { if (!db.inTransaction) throw new CommandError('INTERNAL_ERROR'); }

// Called inside the same transaction as the read/effect. Never accept this snapshot from a browser/cache.
export function readAccess(db: Database, context: CommandContext): Access {
  requireTransaction(db);
  const row = db.prepare<[string, string, string], { id: string; version: number; role: Role; grants: string; denies: string }>(`SELECT p.id,p.version,p.role,p.grants,p.denies
    FROM staff_assignments p JOIN staff_accounts a ON a.tenant_id=p.tenant_id AND a.id=p.account_id
    WHERE p.tenant_id=? AND p.location_id=? AND p.account_id=? AND p.enabled=1 AND a.disabled=0`)
    .get(context.tenantId, context.locationId, context.actorId);
  if (!row) throw new CommandError('FORBIDDEN');
  let grants: unknown, denies: unknown;
  try { grants = JSON.parse(row.grants); denies = JSON.parse(row.denies); } catch { throw new CommandError('FORBIDDEN'); }
  if (!permissionList(grants) || !permissionList(denies)) throw new CommandError('FORBIDDEN');
  const excluded = new Set(denies);
  return Object.freeze({ assignmentId: row.id, version: row.version, role: row.role,
    permissions: Object.freeze(grants.filter(value => !excluded.has(value))) });
}
export function requirePermissions(db: Database, context: CommandContext, required: readonly Permission[]): Access {
  const access = readAccess(db, context);
  if (!Array.isArray(required) || !required.every(value => isPermission(value) && access.permissions.includes(value))) throw new CommandError('FORBIDDEN');
  return access;
}

// The object must come from a tenant-scoped DB lookup, not from request attributes. Check every child
// (including its relation to the parent) too; this function doesn't invent cross-location visibility.
export function requireObject(context: CommandContext, requestedId: string,
  object: Readonly<{ tenantId: string; locationId: string; id: string }> | null): void {
  if (!object || object.tenantId !== context.tenantId || object.locationId !== context.locationId || object.id !== requestedId) throw new CommandError('FORBIDDEN');
}

// Explicit scalar DTO allowlist. Project nested entities separately; permitting a parent blob would
// leak newly added procurement/secret fields. This boundary deliberately has no '*' or object spread.
export type FieldPolicy = Readonly<Record<string, readonly Permission[]>>;
const scalar = (value: Json): boolean => value === null || typeof value === 'string' || typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER);
export function projectFields(db: Database, context: CommandContext, data: Data, fields: FieldPolicy): Data {
  const access = readAccess(db, context), output: Record<string, Json> = {};
  for (const [key, required] of Object.entries(fields)) {
    if (!Object.hasOwn(data, key) || !required.every(value => isPermission(value) && access.permissions.includes(value))) continue;
    const value = data[key]!;
    if (!scalar(value)) throw new CommandError('INTERNAL_ERROR');
    Object.defineProperty(output, key, { value, enumerable: true });
  }
  return output;
}
export function assertWritableFields(db: Database, context: CommandContext, data: Data, fields: FieldPolicy): void {
  const access = readAccess(db, context);
  for (const [key, value] of Object.entries(data)) {
    if (!Object.hasOwn(fields, key) || !scalar(value) || !fields[key]!.every(right => isPermission(right) && access.permissions.includes(right))) throw new CommandError('FORBIDDEN');
  }
}

function synchronous<T>(work: (context: CommandContext) => T, context: CommandContext): T {
  const value = work(context);
  if (value !== null && (typeof value === 'object' || typeof value === 'function') && 'then' in value) {
    // Observe accidental rejections without diagnostics; this cannot cancel asynchronous side effects.
    // Domain callbacks remain trusted synchronous code, not a sandbox for plugins or user functions.
    void Promise.resolve(value).catch(() => {});
    throw new CommandError('INTERNAL_ERROR');
  }
  return value;
}
function validWork(work: Function): void {
  if (typeof work !== 'function' || ['AsyncFunction', 'AsyncGeneratorFunction'].includes(work.constructor.name)) throw new CommandError('INTERNAL_ERROR');
}
// Internal worker boundary: principal comes from a durable, server-recorded initiator, never job-body
// claims from a browser. Only synchronous DB work here; outbox/external sending is a later task.
export function withActorAccess<T>(db: Database, principal: Principal, locationId: string, work: (context: CommandContext) => T): T {
  validWork(work);
  return transaction<unknown>(db, () => {
    const context = Object.freeze({ tenantId: principal.tenantId, actorId: principal.actorId, locationId });
    readAccess(db, context);
    return synchronous(work, context);
  }) as T; // synchronous() checked the runtime value before commit.
}
export function withSessionAccess<T>(db: Database, sessionId: string, locationId: string, work: (context: CommandContext) => T): T {
  validWork(work);
  // ponytail: use the existing writer boundary for policy + data coherence; optimize only after measuring contention.
  return transaction<unknown>(db, () => {
    const principal = readPrincipal(db, sessionId);
    if (!principal) throw new CommandError('AUTHENTICATION_REQUIRED');
    const context = Object.freeze({ ...principal, locationId });
    readAccess(db, context);
    return synchronous(work, context);
  }) as T;
}
