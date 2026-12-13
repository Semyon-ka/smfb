import type { Database } from 'better-sqlite3';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, CommandDefinition, Data, Snapshot } from '../platform/commands.js';
import { requireObject, requirePermissions } from '../access/policy.js';
import { validConfiguration, validSettingsPayload, visibleExceptions } from './schema.js';
import type { SettingsConfiguration } from './schema.js';

type Document = { tenant_id: string; location_id: string; id: string };
type Revision = { version: number; configuration: string; actor_id: string; created_at: string };
const manage = (db: Database, ctx: CommandContext) => requirePermissions(db, ctx, ['section.access', 'access.manage']);
function document(db: Database, ctx: CommandContext, id: string): Document | undefined {
  return db.prepare<[string, string], Document>('SELECT * FROM settings_documents WHERE tenant_id=? AND id=?').get(ctx.tenantId, id);
}
function inPoint(ctx: CommandContext, id: string, row: Document | undefined): void {
  requireObject(ctx, id, row ? { tenantId: row.tenant_id, locationId: row.location_id, id: row.id } : null);
}
function revision(db: Database, ctx: CommandContext, id: string, version?: number): Snapshot | null {
  const row = version === undefined
    ? db.prepare<[string, string, string], Revision>(`SELECT * FROM settings_revisions WHERE tenant_id=? AND location_id=? AND document_id=? ORDER BY version DESC LIMIT 1`).get(ctx.tenantId, ctx.locationId, id)
    : db.prepare<[string, string, string, number], Revision>(`SELECT * FROM settings_revisions WHERE tenant_id=? AND location_id=? AND document_id=? AND version=?`).get(ctx.tenantId, ctx.locationId, id, version);
  if (!row) return null;
  const configuration: unknown = JSON.parse(row.configuration);
  if (!validConfiguration(configuration)) throw new CommandError('INTERNAL_ERROR');
  return { version: row.version, data: { id, configuration, exceptions: visibleExceptions(configuration),
    createdBy: row.actor_id, createdAt: row.created_at } };
}
// Admin endpoints only. Future domain commands read/capture a server-side revision inside their own
// transaction; a browser-supplied snapshot is never permission or an accepted price.
export function readCurrentSettings(db: Database, ctx: CommandContext): Snapshot | null {
  manage(db, ctx);
  const row = db.prepare<[string, string], Document>('SELECT * FROM settings_documents WHERE tenant_id=? AND location_id=?').get(ctx.tenantId, ctx.locationId);
  if (!row) return null; // Explicitly unconfigured. No implicit production tariffs/policies.
  const result = revision(db, ctx, row.id);
  if (!result) throw new CommandError('INTERNAL_ERROR');
  return result;
}
export function readSettingsRevision(db: Database, ctx: CommandContext, id: string, version: number): Snapshot {
  manage(db, ctx);
  if (!Number.isSafeInteger(version) || version < 1) throw new CommandError('VALIDATION_ERROR');
  inPoint(ctx, id, document(db, ctx, id));
  const result = revision(db, ctx, id, version);
  if (!result) throw new CommandError('NOT_FOUND');
  return result;
}
export function readSettingsHistory(db: Database, ctx: CommandContext, id: string, afterVersion = 0) {
  const access = requirePermissions(db, ctx, ['section.access', 'access.manage', 'audit.read']);
  if (!Number.isSafeInteger(afterVersion) || afterVersion < 0) throw new CommandError('VALIDATION_ERROR');
  inPoint(ctx, id, document(db, ctx, id));
  // Domain identity is more than a shared UUID. A missing/mismatched audit is an integrity error,
  // not an empty history or a redacted reason. Policy and this query share the caller's transaction.
  const rows = db.prepare<[number, string, string, string, number], {
    version: number; actor_id: string; audit_command_id: string | null; occurred_at: string | null; reason: string | null;
  }>(`SELECT r.version,r.actor_id,a.command_id AS audit_command_id,a.occurred_at,
      CASE WHEN ? THEN a.reason ELSE NULL END AS reason
    FROM settings_revisions r LEFT JOIN command_audit a ON
      a.tenant_id=r.tenant_id AND a.location_id=r.location_id AND a.command_id=r.command_id
      AND a.object_id=r.document_id AND a.type='settings.replace' AND a.actor_id=r.actor_id
      AND a.from_version=r.version-1 AND a.to_version=r.version
    WHERE r.tenant_id=? AND r.location_id=? AND r.document_id=? AND r.version>?
    ORDER BY r.version LIMIT 101`)
    .all(access.permissions.includes('audit.reason') ? 1 : 0, ctx.tenantId, ctx.locationId, id, afterVersion);
  if (rows.some(row => row.audit_command_id === null)) throw new CommandError('INTERNAL_ERROR');
  return { revisions: rows.slice(0, 100).map(row => ({ version: row.version, actorId: row.actor_id,
    occurredAt: row.occurred_at, reason: row.reason })), hasMore: rows.length > 100 };
}
export const settingsCommand: CommandDefinition = Object.freeze({
  type: 'settings.replace',
  validate: validSettingsPayload,
  authorize(db, ctx, command) {
    manage(db, ctx);
    const existing = document(db, ctx, command.objectId);
    if (existing) inPoint(ctx, command.objectId, existing);
    else if (db.prepare('SELECT 1 FROM settings_documents WHERE tenant_id=? AND location_id=?').get(ctx.tenantId, ctx.locationId)) return false;
    return true;
  },
  read(db, ctx, command) {
    const existing = document(db, ctx, command.objectId);
    if (!existing) return null;
    inPoint(ctx, command.objectId, existing);
    const result = revision(db, ctx, command.objectId);
    if (!result) throw new CommandError('INTERNAL_ERROR');
    return result;
  },
  apply(db, ctx, command, current) {
    const configuration = command.payload.configuration as SettingsConfiguration;
    const previous = current?.data.configuration as SettingsConfiguration | undefined;
    // Older editors submit a full document without the new block. Reject an implicit removal.
    if (previous?.deliveryRules && !configuration.deliveryRules) throw new CommandError('VALIDATION_ERROR');
    if (!current) db.prepare('INSERT INTO settings_documents (tenant_id,location_id,id) VALUES (?,?,?)').run(ctx.tenantId, ctx.locationId, command.objectId);
    db.prepare(`INSERT INTO settings_revisions (tenant_id,location_id,document_id,version,configuration,actor_id,command_id) VALUES (?,?,?,?,?,?,?)`)
      .run(ctx.tenantId, ctx.locationId, command.objectId, command.expectedVersion + 1, JSON.stringify(configuration), ctx.actorId, command.commandId);
  },
  project(db, ctx, _command, data: Data) { manage(db, ctx); return data; },
  auditReason: payload => payload.reason as string,
});
