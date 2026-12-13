import type { Database } from 'better-sqlite3';
import { CommandError } from '../platform/commands.js';
import { requireTransaction } from '../access/policy.js';
import { exact, isUuid, textField } from './schema.js';

type Scope = Readonly<{ tenantId: string; locationId: string }>;
type Connection = { id: string; available: boolean };
type Dialog = { id: string; connectionId: string; peerId: string; chatId: string; username: string | null; displayName: string; available: boolean };
function scopeExists(db: Database, scope: Scope): void {
  requireTransaction(db);
  if (!scope || !textField(scope.tenantId, 128) || !textField(scope.locationId, 128) ||
    !db.prepare('SELECT 1 FROM locations WHERE tenant_id=? AND id=?').get(scope.tenantId, scope.locationId)) throw new CommandError('FORBIDDEN');
}
// INTERNAL adapter boundary, not a public provisioning API. No HTTP route, session credential,
// network client or number extraction is provided. Only synthetic fixtures call it in this phase.
// Future S03 must authenticate/serialize source observations and invalidate availability on disconnect
// or stale source state before wiring this boundary. A browser cannot declare a dialog available.
export function recordTelegramConnection(db: Database, scope: Scope, value: Connection): void {
  scopeExists(db, scope);
  if (!exact(value, ['id', 'available']) || !isUuid(value.id) || typeof value.available !== 'boolean') throw new CommandError('VALIDATION_ERROR');
  const old = db.prepare<[string, string], { location_id: string }>('SELECT location_id FROM telegram_connections WHERE tenant_id=? AND id=?').get(scope.tenantId, value.id);
  if (old && old.location_id !== scope.locationId) throw new CommandError('FORBIDDEN');
  if (old) db.prepare('UPDATE telegram_connections SET available=? WHERE tenant_id=? AND id=?').run(Number(value.available), scope.tenantId, value.id);
  else db.prepare('INSERT INTO telegram_connections(tenant_id,location_id,id,available) VALUES(?,?,?,?)').run(scope.tenantId, scope.locationId, value.id, Number(value.available));
}
export function recordTelegramDialog(db: Database, scope: Scope, value: Dialog): void {
  scopeExists(db, scope);
  if (!exact(value, ['id', 'connectionId', 'peerId', 'chatId', 'username', 'displayName', 'available']) || !isUuid(value.id) || !isUuid(value.connectionId) ||
    !textField(value.peerId, 128) || !textField(value.chatId, 128) || !(value.username === null || textField(value.username, 128)) ||
    !textField(value.displayName, 240, true) || typeof value.available !== 'boolean') throw new CommandError('VALIDATION_ERROR');
  if (!db.prepare('SELECT 1 FROM telegram_connections WHERE tenant_id=? AND location_id=? AND id=?').get(scope.tenantId, scope.locationId, value.connectionId)) throw new CommandError('FORBIDDEN');
  const old = db.prepare<[string, string], { location_id: string; connection_id: string; peer_id: string; chat_id: string }>(
    'SELECT location_id,connection_id,peer_id,chat_id FROM telegram_dialogs WHERE tenant_id=? AND id=?').get(scope.tenantId, value.id);
  if (old && old.location_id !== scope.locationId) throw new CommandError('FORBIDDEN');
  if (old && (old.connection_id !== value.connectionId || old.peer_id !== value.peerId || old.chat_id !== value.chatId)) throw new CommandError('VALIDATION_ERROR');
  if (old) db.prepare('UPDATE telegram_dialogs SET username=?,display_name=?,available=? WHERE tenant_id=? AND id=?').run(value.username, value.displayName, Number(value.available), scope.tenantId, value.id);
  else {
    if (db.prepare('SELECT 1 FROM telegram_dialogs WHERE tenant_id=? AND connection_id=? AND (peer_id=? OR chat_id=?)').get(scope.tenantId, value.connectionId, value.peerId, value.chatId)) throw new CommandError('VALIDATION_ERROR');
    db.prepare('INSERT INTO telegram_dialogs(tenant_id,location_id,id,connection_id,peer_id,chat_id,username,display_name,available) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(scope.tenantId, scope.locationId, value.id, value.connectionId, value.peerId, value.chatId, value.username, value.displayName, Number(value.available));
  }
}
