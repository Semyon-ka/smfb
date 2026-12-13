import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { CommandError, executeCommand } from '../platform/commands.js';
import type { CommandContext, CommandDefinition, Data, Snapshot } from '../platform/commands.js';
import { permissionList, requirePermissions, requireObject, ROLE_TEMPLATES, isTodayManagedPermission } from './policy.js';
import { requireTodayOwner } from './today-publication.js';
import type { ReadOwnerAccountId } from './today-publication.js';
import type { Role, Permission } from './policy.js';

type AssignmentInput = { accountId: string; role: Role; enabled: boolean; allow: Permission[]; deny: Permission[]; reason: string };
type Row = { id: string; tenant_id: string; location_id: string; account_id: string; role: Role; enabled: number;
  version: number; allow_extra: string; denies: string };
function valid(data: Data): boolean {
  return Object.keys(data).length === 6 && ['accountId', 'role', 'enabled', 'allow', 'deny', 'reason'].every(key => Object.hasOwn(data, key)) &&
    typeof data.accountId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(data.accountId) &&
    typeof data.role === 'string' && Object.hasOwn(ROLE_TEMPLATES, data.role) && typeof data.enabled === 'boolean' &&
    permissionList(data.allow) && permissionList(data.deny) && typeof data.reason === 'string' && data.reason.trim().length > 0 && data.reason.length <= 1000;
}
function row(db: Database, context: CommandContext, id: string): Row | undefined {
  return db.prepare<[string, string], Row>('SELECT * FROM staff_assignments WHERE tenant_id=? AND id=?').get(context.tenantId, id);
}
function snapshot(record: Row): Snapshot {
  return { version: record.version, data: { accountId: record.account_id, role: record.role, enabled: record.enabled === 1,
    allow: JSON.parse(record.allow_extra), deny: JSON.parse(record.denies) } };
}
export function readAssignment(db: Database, context: CommandContext, id: string): Snapshot {
  requirePermissions(db, context, ['section.access', 'access.manage']);
  const record = row(db, context, id);
  requireObject(context, id, record ? { id: record.id, tenantId: record.tenant_id, locationId: record.location_id } : null);
  return snapshot(record!);
}
const baseAssignmentCommand: CommandDefinition = Object.freeze({
  type: 'access.assignment.set',
  validate: valid,
  authorize(db, context, command) {
    requirePermissions(db, context, ['section.access', 'access.manage']);
    const data = command.payload as AssignmentInput, existing = row(db, context, command.objectId);
    if (!db.prepare('SELECT 1 FROM staff_accounts WHERE tenant_id=? AND id=?').get(context.tenantId, data.accountId)) return false;
    if (existing) {
      requireObject(context, command.objectId, { id: existing.id, tenantId: existing.tenant_id, locationId: existing.location_id });
      if (existing.account_id !== data.accountId) return false; // Never repoint an assignment's identity/history.
    } else if (db.prepare('SELECT 1 FROM staff_assignments WHERE tenant_id=? AND location_id=? AND account_id=?').get(context.tenantId, context.locationId, data.accountId)) return false;
    return true;
  },
  read(db, context, command) {
    const existing = row(db, context, command.objectId);
    if (!existing) return null;
    requireObject(context, command.objectId, { id: existing.id, tenantId: existing.tenant_id, locationId: existing.location_id });
    return snapshot(existing);
  },
  apply(db, context, command, current) {
    const data = command.payload as AssignmentInput;
    // The writer reaches apply only for a new effect; exact replay keeps its historical result.
    if (!current && data.enabled && !db.prepare('SELECT 1 FROM staff_accounts WHERE tenant_id=? AND id=? AND disabled=0')
      .get(context.tenantId, data.accountId)) throw new CommandError('FORBIDDEN');
    const grants = JSON.stringify([...new Set([...ROLE_TEMPLATES[data.role], ...data.allow])].sort());
    const extra = JSON.stringify([...data.allow].sort()), denies = JSON.stringify([...data.deny].sort());
    if (current) db.prepare(`UPDATE staff_assignments SET role=?,enabled=?,grants=?,allow_extra=?,denies=?,version=version+1,template_version=1
      WHERE tenant_id=? AND location_id=? AND id=?`).run(data.role, data.enabled ? 1 : 0, grants, extra, denies, context.tenantId, context.locationId, command.objectId);
    else db.prepare(`INSERT INTO staff_assignments (tenant_id,location_id,id,account_id,role,enabled,grants,allow_extra,denies,version,template_version)
      VALUES (?,?,?,?,?,?,?,?,?,1,1)`).run(context.tenantId, context.locationId, command.objectId, data.accountId, data.role, data.enabled ? 1 : 0, grants, extra, denies);
  },
  // Authorization is rechecked before every replay. An administrator can revoke their own assignment;
  // acknowledging exactly this saved configuration does not re-grant access for subsequent requests.
  project: (_db, _context, _command, data) => data,
  auditReason: payload => (payload.reason as string).trim(),
});

export function assignmentCommandWithTodayOwner(readOwnerAccountId?: ReadOwnerAccountId): CommandDefinition {
  return Object.freeze<CommandDefinition>({
    ...baseAssignmentCommand,
    authorize(db, context, command) {
      if (!baseAssignmentCommand.authorize(db, context, command)) return false;
      const data = command.payload as AssignmentInput;
      const existing = row(db, context, command.objectId);
      if (data.allow.some(isTodayManagedPermission) || data.deny.some(isTodayManagedPermission) ||
          (existing && [existing.allow_extra, existing.denies].some(value =>
            (JSON.parse(value) as Permission[]).some(isTodayManagedPermission)))) {
        requireTodayOwner(db, context, readOwnerAccountId);
      }
      return true;
    },
  });
}

export const assignmentCommand = assignmentCommandWithTodayOwner();

// Trusted one-time provisioning ONLY, no HTTP route/default credentials. Works only before the first
// assignment in the explicitly selected point; disabling everyone does not reopen bootstrap. The
// operator provisions each initial store/warehouse separately; no inherited organization-wide role.
// Uses normal command/audit and the same writer lock as subsequent changes.
export function bootstrapAdministrator(db: Database, context: CommandContext, reason: string,
  options: Parameters<typeof executeCommand>[4] = {}) {
  return executeCommand(db, context, { schemaVersion: 1, commandId: randomUUID(), objectId: randomUUID(), expectedVersion: 0,
    type: assignmentCommand.type, payload: { accountId: context.actorId, role: 'admin', enabled: true, allow: [], deny: [], reason } }, {
    ...assignmentCommand,
    authorize(connection, actor) {
      return !!connection.prepare('SELECT 1 FROM staff_accounts WHERE tenant_id=? AND id=? AND disabled=0').get(actor.tenantId, actor.actorId) &&
        !!connection.prepare('SELECT 1 FROM locations WHERE tenant_id=? AND id=?').get(actor.tenantId, actor.locationId) &&
        !connection.prepare('SELECT 1 FROM staff_assignments WHERE tenant_id=? AND location_id=?').get(actor.tenantId, actor.locationId);
    },
  }, options);
}
