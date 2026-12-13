import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { requirePermissions, requireTransaction } from '../../access/policy.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition } from '../../platform/commands.js';
import { exact, isUuid } from '../../customers/schema.js';
import { recordTelegramDialog } from '../../customers/telegram.js';

export type Identity = { id: string; tenant_id: string; location_id: string; source_id: string; peer_id: string; chat_id: string; display_name: string; version: number };
export type Source = { id: string; tenant_id: string; location_id: string; platform: string; account_id: string; capabilities: string };
export function observeIdentity(db: Database, source: Source, chatId: string, peerId: string, displayName: string): Identity {
  requireTransaction(db);
  const old = db.prepare<[string, string, string], Identity>('SELECT * FROM chat_identities WHERE source_id=? AND (peer_id=? OR chat_id=?)').all(source.id, peerId, chatId);
  if (old.length && (old.length !== 1 || old[0]!.peer_id !== peerId || old[0]!.chat_id !== chatId)) throw new CommandError('IDEMPOTENCY_MISMATCH');
  let id = old[0]?.id;
  if (source.platform === 'telegram') {
    const dialog = db.prepare<[string, string, string, string], { id: string; peer_id: string; chat_id: string; username: string | null }>(
      'SELECT id,peer_id,chat_id,username FROM telegram_dialogs WHERE tenant_id=? AND connection_id=? AND (peer_id=? OR chat_id=?)').all(source.tenant_id, source.id, peerId, chatId);
    if (dialog.length && (dialog.length !== 1 || dialog[0]!.peer_id !== peerId || dialog[0]!.chat_id !== chatId)) throw new CommandError('IDEMPOTENCY_MISMATCH');
    id ??= dialog[0]?.id ?? randomUUID();
    recordTelegramDialog(db, { tenantId: source.tenant_id, locationId: source.location_id }, {
      id, connectionId: source.id, peerId, chatId, username: dialog[0]?.username ?? null, displayName, available: true,
    });
  }
  id ??= randomUUID();
  if (old.length) db.prepare('UPDATE chat_identities SET display_name=? WHERE id=?').run(displayName, id);
  else db.prepare('INSERT INTO chat_identities(id,tenant_id,location_id,source_id,peer_id,chat_id,display_name) VALUES(?,?,?,?,?,?,?)')
    .run(id, source.tenant_id, source.location_id, source.id, peerId, chatId, displayName);
  return db.prepare<[string], Identity>('SELECT * FROM chat_identities WHERE id=?').get(id)!;
}
export function visibleIdentity(db: Database, ctx: CommandContext, id: string): Identity {
  requirePermissions(db, ctx, ['section.chat', 'chat.read']);
  if (!isUuid(id)) throw new CommandError('VALIDATION_ERROR');
  const identity = db.prepare<[string, string, string], Identity>('SELECT * FROM chat_identities WHERE tenant_id=? AND location_id=? AND id=?').get(ctx.tenantId, ctx.locationId, id);
  if (!identity) throw new CommandError('FORBIDDEN');
  return identity;
}
export function linkedCustomer(db: Database, identity: Identity): string | null {
  requireTransaction(db);
  const source = db.prepare<[string], Source>('SELECT * FROM chat_sources WHERE id=?').get(identity.source_id)!;
  const sql = source.platform === 'telegram'
    ? 'SELECT customer_id FROM customer_telegram_links WHERE tenant_id=? AND location_id=? AND dialog_id=?'
    : 'SELECT customer_id FROM chat_identity_links WHERE tenant_id=? AND location_id=? AND identity_id=?';
  return db.prepare<[string, string, string], { customer_id: string }>(sql).get(identity.tenant_id, identity.location_id, identity.id)?.customer_id ?? null;
}
// Telegram uses the existing customer.telegram.link command/version/history. This command supplies
// the same explicit confirmation for synthetic non-Telegram identities; no name/phone auto-match.
const linkDefinition: CommandDefinition = {
  type: 'chat.identity.link',
  validate: p => exact(p, ['customerId', 'confirmLink']) && isUuid(p.customerId) && p.confirmLink === true,
  authorize(db, ctx, cmd) {
    requirePermissions(db, ctx, ['section.chat', 'chat.read', 'chat.reply', 'section.orders', 'orders.read', 'orders.write']);
    const identity = visibleIdentity(db, ctx, cmd.objectId);
    const source = db.prepare<[string], Source>('SELECT * FROM chat_sources WHERE id=?').get(identity.source_id)!;
    if (source.platform === 'telegram' || !db.prepare('SELECT 1 FROM customers WHERE tenant_id=? AND location_id=? AND id=?').get(ctx.tenantId, ctx.locationId, cmd.payload.customerId)) throw new CommandError('FORBIDDEN');
    return true;
  },
  read(db, ctx, cmd) { const row = visibleIdentity(db, ctx, cmd.objectId); return { version: row.version, data: { identityId: row.id, customerId: linkedCustomer(db, row) } }; },
  apply(db, ctx, cmd) {
    if (linkedCustomer(db, visibleIdentity(db, ctx, cmd.objectId))) throw new CommandError('VALIDATION_ERROR');
    db.prepare('INSERT INTO chat_identity_links VALUES(?,?,?,?)').run(ctx.tenantId, ctx.locationId, cmd.objectId, cmd.payload.customerId);
    db.prepare('UPDATE chat_identities SET version=version+1 WHERE id=?').run(cmd.objectId);
  },
  project(db, ctx, cmd) { const identity = visibleIdentity(db, ctx, cmd.objectId); return { identityId: identity.id, customerId: linkedCustomer(db, identity) }; },
};
export function linkIdentity(db: Database, sessionId: string, locationId: string, input: unknown) {
  return executeSessionCommand(db, sessionId, locationId, input, linkDefinition);
}
