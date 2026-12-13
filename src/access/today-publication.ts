import type { Database } from 'better-sqlite3';
import type { ContextSelection } from '../app/context.js';
import { readAccess, permissionList, TODAY_PUBLICATION_PERMISSION } from './policy.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext } from '../platform/commands.js';
import { exact, isUuid } from '../stock/schema.js';

// Trusted server configuration or a synchronous owner lookup. Null means the owner cannot be confirmed.
export type ReadOwnerAccountId = (db: Database, point: ContextSelection) => string | null;

// Immutable selection from the local launcher. Verify the account and its point on every use.
export function configuredTodayOwner(text: string | undefined, point: ContextSelection): ReadOwnerAccountId | undefined {
  if (text === undefined || text.length > 1024) return undefined;
  let binding: unknown;
  try { binding = JSON.parse(text); } catch { return undefined; }
  if (!exact(binding, ['tenantId', 'locationId', 'accountId']) || binding.tenantId !== point.tenantId ||
      binding.locationId !== point.locationId || !isUuid(binding.accountId)) return undefined;

  const { tenantId, locationId, accountId } = binding;
  return (db, requested) => {
    if (requested.tenantId !== tenantId || requested.locationId !== locationId) return null;
    const active = db.prepare(`SELECT 1 FROM staff_accounts a JOIN staff_assignments p
      ON p.tenant_id=a.tenant_id AND p.account_id=a.id
      WHERE a.tenant_id=? AND p.location_id=? AND a.id=? AND a.disabled=0 AND p.enabled=1`)
      .get(tenantId, locationId, accountId);
    return active ? accountId : null;
  };
}

function ownerAtStore(db: Database, context: CommandContext, readOwnerAccountId?: ReadOwnerAccountId): string | null {
  const { tenantId, locationId } = context;
  const store = db.prepare("SELECT 1 FROM locations WHERE tenant_id=? AND id=? AND kind='store'").get(tenantId, locationId);
  if (!store || !readOwnerAccountId) return null;
  const ownerId = readOwnerAccountId(db, { tenantId, locationId });
  return typeof ownerId === 'string' && ownerId.length > 0 ? ownerId : null;
}

export function requireTodayOwner(db: Database, context: CommandContext, readOwnerAccountId?: ReadOwnerAccountId): void {
  readAccess(db, context);
  if (ownerAtStore(db, context, readOwnerAccountId) !== context.actorId) throw new CommandError('FORBIDDEN');
}

export function requireTodayPublicationAccess(db: Database, context: CommandContext, readOwnerAccountId: ReadOwnerAccountId): void {
  const access = readAccess(db, context);
  const ownerId = ownerAtStore(db, context, readOwnerAccountId);
  if (ownerId === context.actorId) return;
  if (ownerId && access.permissions.includes(TODAY_PUBLICATION_PERMISSION)) {
    const row = db.prepare<[string, string, string], { allow_extra: string }>(
      'SELECT allow_extra FROM staff_assignments WHERE tenant_id=? AND location_id=? AND id=?',
    ).get(context.tenantId, context.locationId, access.assignmentId);
    let explicit: unknown;
    try { explicit = row && JSON.parse(row.allow_extra); } catch { throw new CommandError('FORBIDDEN'); }
    if (permissionList(explicit) && explicit.includes(TODAY_PUBLICATION_PERMISSION)) return;
  }
  throw new CommandError('FORBIDDEN');
}
