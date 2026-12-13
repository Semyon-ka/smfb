import type { Database } from 'better-sqlite3';
import { requireObject, requirePermissions } from '../../access/policy.js';
import { exact, isUuid, textField } from '../../customers/schema.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition, Snapshot } from '../../platform/commands.js';

const readRights = ['section.chat', 'chat.read'] as const;
const manage = (db: Database, ctx: CommandContext) => requirePermissions(db, ctx, [...readRights, 'section.access', 'access.manage']);
function validTemplates(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 100 && value.every(t => exact(t, ['id', 'title', 'text']) && isUuid(t.id) &&
    textField(t.title, 120) && typeof t.text === 'string' && t.text.length <= 16000 && t.text.trim().length > 0 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(t.text)) &&
    new Set(value.map(t => t.id)).size === value.length && value.reduce((n, t) => n + t.title.length + t.text.length, 0) <= 128000;
}
type Catalog = { tenant_id: string; location_id: string; id: string };
function document(db: Database, ctx: CommandContext, id: string): Catalog | undefined {
  return db.prepare<[string, string], Catalog>('SELECT * FROM chat_template_catalogs WHERE tenant_id=? AND id=?').get(ctx.tenantId, id);
}
function catalogAtPoint(db: Database, ctx: CommandContext): Catalog | undefined {
  return db.prepare<[string, string], Catalog>('SELECT * FROM chat_template_catalogs WHERE tenant_id=? AND location_id=?').get(ctx.tenantId, ctx.locationId);
}
function snapshot(db: Database, ctx: CommandContext, id: string): Snapshot {
  const row = db.prepare<[string, string, string], { version: number; templates: string }>(`SELECT version,templates FROM chat_template_revisions
    WHERE tenant_id=? AND location_id=? AND catalog_id=? ORDER BY version DESC LIMIT 1`).get(ctx.tenantId, ctx.locationId, id);
  if (!row) throw new CommandError('INTERNAL_ERROR');
  const templates: unknown = JSON.parse(row.templates);
  if (!validTemplates(templates)) throw new CommandError('INTERNAL_ERROR');
  return { version: row.version, data: { id, templates: templates as { id: string; title: string; text: string }[] } };
}
export function readChatTemplates(db: Database, ctx: CommandContext): Snapshot | null {
  requirePermissions(db, ctx, readRights);
  const row = catalogAtPoint(db, ctx);
  return row ? snapshot(db, ctx, row.id) : null;
}
export const chatTemplatesCommand: CommandDefinition = Object.freeze({
  type: 'chat.templates.replace',
  validate: payload => exact(payload, ['templates']) && validTemplates(payload.templates),
  authorize(db, ctx, command) {
    manage(db, ctx);
    const row = document(db, ctx, command.objectId);
    if (row) requireObject(ctx, command.objectId, { tenantId: row.tenant_id, locationId: row.location_id, id: row.id });
    else if (command.expectedVersion !== 0 && catalogAtPoint(db, ctx)) return false;
    return true;
  },
  read(db, ctx, command) {
    // Two administrators may both have read an empty point. Return only this authorized point's
    // current basis as an ordinary initial-version conflict, never a spurious permission denial.
    const row = document(db, ctx, command.objectId) ?? (command.expectedVersion === 0 ? catalogAtPoint(db, ctx) : undefined);
    if (!row) return null;
    requireObject(ctx, row.id, { tenantId: row.tenant_id, locationId: row.location_id, id: row.id });
    return snapshot(db, ctx, row.id);
  },
  apply(db, ctx, command, current) {
    if (!current) db.prepare('INSERT INTO chat_template_catalogs VALUES(?,?,?)').run(ctx.tenantId, ctx.locationId, command.objectId);
    db.prepare('INSERT INTO chat_template_revisions VALUES(?,?,?,?,?,?,?)').run(ctx.tenantId, ctx.locationId, command.objectId,
      command.expectedVersion + 1, JSON.stringify(command.payload.templates), ctx.actorId, command.commandId);
  },
  project(db, ctx, _command, data) { manage(db, ctx); return data; },
});
