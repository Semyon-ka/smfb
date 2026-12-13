import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../../access/policy.js';
import { exact, isUuid } from '../../customers/schema.js';
import { readOrder } from '../../orders/store.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition } from '../../platform/commands.js';
import { instancePlacement } from '../../stock/transfers/instances.js';

const rights = ['section.stock', 'stock.read', 'bouquets.read', 'bouquets.assemble'] as const;
const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };

type OrderIssue = Readonly<{
  issueId: string;
  bouquetId: string;
  instanceVersion: number;
  commandId: string;
  source: Readonly<{ kind: 'order'; id: string; lineId: string; unitNumber: string }>;
}>;
type Issue = {
  issue_id: string;
  bouquet_id: string;
  order_id: string;
  placement_version: number;
  return_version: number | null;
};

// Only call inside the authenticated writer for the actual handover.
export function recordBouquetCustomerIssue(db: Database, ctx: CommandContext, input: OrderIssue): void {
  const { issueId, bouquetId, instanceVersion, commandId, source } = input;
  requirePermissions(db, ctx, rights);
  if (![issueId, bouquetId, commandId, source.id, source.lineId].every(isUuid) || source.kind !== 'order' ||
      !/^[1-9][0-9]{0,18}$/.test(source.unitNumber) || !Number.isSafeInteger(instanceVersion) || instanceVersion < 1) return invalid();
  if (readOrder(db, ctx, source.id).data.stage !== 'agreed') return invalid();
  const placement = instancePlacement(db, ctx, bouquetId);
  if (placement.disassembled || placement.customer_issue_id !== null || placement.location_id !== ctx.locationId ||
      placement.version !== instanceVersion || !Number.isSafeInteger(placement.version + 1)) return invalid();
  const unit = db.prepare<[string, string, string, string, string, string], { composition_version: number }>(`
    SELECT coalesce((SELECT max(r.version) FROM bouquet_revisions r
      WHERE r.tenant_id=u.tenant_id AND r.bouquet_id=u.bouquet_id), b.version) AS composition_version
    FROM bouquet_active_order_binding u JOIN bouquet_assemblies b ON b.tenant_id=u.tenant_id AND b.id=u.bouquet_id
    WHERE u.tenant_id=? AND u.location_id=? AND u.order_id=? AND u.line_id=? AND u.unit_number=? AND u.bouquet_id=?
  `).get(ctx.tenantId, ctx.locationId, source.id, source.lineId, source.unitNumber, bouquetId);
  if (!unit) return invalid();
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO bouquet_customer_issues
    (tenant_id,issue_id,bouquet_id,location_id,order_id,line_id,unit_number,placement_version,composition_version,actor_id,command_id,occurred_at,recorded_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId, issueId, bouquetId, ctx.locationId, source.id, source.lineId, source.unitNumber,
    placement.version + 1, unit.composition_version, ctx.actorId, commandId, at, at);
}

function getIssue(db: Database, ctx: CommandContext, id: string): Issue {
  if (!isUuid(id)) return invalid();
  const issue = db.prepare<[string, string, string], Issue>(`
    SELECT i.issue_id,i.bouquet_id,i.order_id,i.placement_version,r.placement_version AS return_version
    FROM bouquet_customer_issues i LEFT JOIN bouquet_customer_returns r ON r.tenant_id=i.tenant_id AND r.issue_id=i.issue_id
    WHERE i.tenant_id=? AND i.location_id=? AND i.issue_id=?
  `).get(ctx.tenantId, ctx.locationId, id);
  if (!issue) throw new CommandError('FORBIDDEN');
  return issue;
}

export const returnBouquetFromCustomer: CommandDefinition = Object.freeze({
  type: 'bouquet.customer.return',
  validate(payload) { return exact(payload, []); },
  authorize(db, ctx, command) {
    requirePermissions(db, ctx, rights);
    readOrder(db, ctx, getIssue(db, ctx, command.objectId).order_id);
    return true;
  },
  read(db, ctx, command) {
    const issue = getIssue(db, ctx, command.objectId);
    return { version: issue.return_version === null ? 1 : 2,
      data: { issueId: issue.issue_id, bouquetId: issue.bouquet_id, instanceVersion: issue.return_version ?? issue.placement_version } };
  },
  apply(db, ctx, command) {
    const issue = getIssue(db, ctx, command.objectId);
    const placement = instancePlacement(db, ctx, issue.bouquet_id);
    if (placement.disassembled || placement.customer_issue_id !== issue.issue_id || placement.location_id !== ctx.locationId ||
        !Number.isSafeInteger(placement.version + 1)) return invalid();
    const at = new Date().toISOString();
    db.prepare(`INSERT INTO bouquet_customer_returns
      (tenant_id,issue_id,placement_version,actor_id,command_id,location_id,occurred_at,recorded_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run(ctx.tenantId, issue.issue_id, placement.version + 1, ctx.actorId, command.commandId, ctx.locationId, at, at);
  },
  project(db, ctx, command, data) {
    const issue = getIssue(db, ctx, command.objectId);
    if (!exact(data, ['issueId', 'bouquetId', 'instanceVersion']) || data.issueId !== issue.issue_id ||
        data.bouquetId !== issue.bouquet_id || typeof data.instanceVersion !== 'number' ||
        ![issue.placement_version, issue.return_version].includes(data.instanceVersion)) {
      throw new CommandError('INTERNAL_ERROR');
    }
    return data;
  },
});
