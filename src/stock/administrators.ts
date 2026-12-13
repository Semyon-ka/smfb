import type { Database } from 'better-sqlite3';
import { readAccess } from '../access/policy.js';
import type { CommandContext } from '../platform/commands.js';
import { warehouse } from './requests/visibility-policy.js';

export function stockAdministratorRecipients(db: Database, context: CommandContext): string[] {
  const candidates = db.prepare<[string, string], { account_id: string }>(`SELECT p.account_id FROM staff_assignments p
    JOIN staff_accounts a ON a.tenant_id=p.tenant_id AND a.id=p.account_id
    WHERE p.tenant_id=? AND p.location_id=? AND p.enabled=1 AND p.role='admin' AND a.disabled=0`)
    .all(context.tenantId, context.locationId);
  const readRights = ['section.stock', 'stock.read'] as const;
  const required = warehouse(db, context) ? [...readRights, 'stock.hidden.read'] as const : readRights;
  return candidates.map(row => row.account_id).filter(actorId => {
    const access = readAccess(db, { ...context, actorId });
    return required.every(right => access.permissions.includes(right));
  });
}
