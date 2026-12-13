import type { Database } from 'better-sqlite3';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, CommandDefinition, Data, Snapshot } from '../platform/commands.js';
import { readAccess, requireObject, requirePermissions } from '../access/policy.js';
import { exact, isUuid, normalizePhone, searchText, textField, validCustomerPayload } from './schema.js';
import type { Profile } from './schema.js';

type Row = { tenant_id: string; location_id: string; id: string; version: number; first_name: string; last_name: string; note: string; created_at: string };
const readRight = (db: Database, ctx: CommandContext) => requirePermissions(db, ctx, ['section.orders', 'orders.read']);
const writeRight = (db: Database, ctx: CommandContext) => requirePermissions(db, ctx, ['section.orders', 'orders.read', 'orders.write']);
const chatRight = (db: Database, ctx: CommandContext) => requirePermissions(db, ctx, ['section.chat', 'chat.read']);
function hasChat(db: Database, ctx: CommandContext): boolean {
  const { permissions } = readAccess(db, ctx); return permissions.includes('section.chat') && permissions.includes('chat.read');
}
function row(db: Database, ctx: CommandContext, id: string): Row | undefined {
  return db.prepare<[string, string], Row>('SELECT * FROM customers WHERE tenant_id=? AND id=?').get(ctx.tenantId, id);
}
function inPoint(ctx: CommandContext, id: string, customer: Row | undefined): asserts customer is Row {
  requireObject(ctx, id, customer ? { tenantId: customer.tenant_id, locationId: customer.location_id, id: customer.id } : null);
}
function phones(db: Database, ctx: CommandContext, id: string): string[] {
  return db.prepare<[string, string, string], { phone: string }>('SELECT phone FROM customer_phones WHERE tenant_id=? AND location_id=? AND customer_id=? ORDER BY position')
    .all(ctx.tenantId, ctx.locationId, id).map(item => item.phone);
}
function snapshot(db: Database, ctx: CommandContext, customer: Row): Snapshot {
  const links = db.prepare<[string, string, string], { dialog_id: string }>('SELECT dialog_id FROM customer_telegram_links WHERE tenant_id=? AND location_id=? AND customer_id=? ORDER BY dialog_id')
    .all(ctx.tenantId, ctx.locationId, customer.id).map(item => item.dialog_id);
  return { version: customer.version, data: { id: customer.id, firstName: customer.first_name, lastName: customer.last_name,
    phones: phones(db, ctx, customer.id), note: customer.note, createdAt: customer.created_at, dialogIds: links } };
}
function ensureDialog(db: Database, ctx: CommandContext, id: string): void {
  chatRight(db, ctx);
  if (!isUuid(id) || !db.prepare('SELECT 1 FROM telegram_dialogs WHERE tenant_id=? AND location_id=? AND id=?').get(ctx.tenantId, ctx.locationId, id)) throw new CommandError('FORBIDDEN');
}
function project(db: Database, ctx: CommandContext, data: Data): Data {
  readRight(db, ctx);
  // Only current, explicitly linked and visible dialogs enrich a saved command result. A stale replay
  // cannot resurrect a removed link or a previous availability flag. External peer/chat IDs stay internal.
  const telegram: Data[] = [];
  if (hasChat(db, ctx)) for (const dialogId of data.dialogIds as readonly string[]) {
    const source = db.prepare<[string, string, string, string], { id: string; username: string | null; display_name: string; available: number }>(`SELECT d.id,d.username,d.display_name,(d.available=1 AND c.available=1) available
      FROM customer_telegram_links l JOIN telegram_dialogs d ON d.tenant_id=l.tenant_id AND d.location_id=l.location_id AND d.id=l.dialog_id
      JOIN telegram_connections c ON c.tenant_id=d.tenant_id AND c.location_id=d.location_id AND c.id=d.connection_id
      WHERE l.tenant_id=? AND l.location_id=? AND l.customer_id=? AND l.dialog_id=?`).get(ctx.tenantId, ctx.locationId, data.id as string, dialogId);
    if (source) telegram.push({ dialogId: source.id, username: source.username, displayName: source.display_name, available: source.available === 1 });
  }
  return { id: data.id!, firstName: data.firstName!, lastName: data.lastName!, phones: data.phones!, note: data.note!, createdAt: data.createdAt!, telegram };
}
export function readCustomer(db: Database, ctx: CommandContext, id: string): Snapshot {
  readRight(db, ctx); const customer = row(db, ctx, id); inPoint(ctx, id, customer);
  const state = snapshot(db, ctx, customer); return { version: state.version, data: project(db, ctx, state.data) };
}
// A contact eligibility check, not an order confirmation, consent, delivery validation or message.
// Future order commands call this inside their own transaction; never trust a prior browser result.
export function customerContact(db: Database, ctx: CommandContext, id: string): Data {
  const current = readCustomer(db, ctx, id).data, hasPhone = (current.phones as readonly string[]).length > 0;
  const telegramDialogIds = (current.telegram as readonly Data[]).filter(item => item.available === true).map(item => item.dialogId!);
  return { usable: hasPhone || telegramDialogIds.length > 0, phoneMissing: !hasPhone, telegramDialogIds };
}
export function searchCustomers(db: Database, ctx: CommandContext, input: unknown): Data {
  readRight(db, ctx);
  if (!exact(input, ['kind', 'query']) || !textField(input.query, 200)) throw new CommandError('VALIDATION_ERROR');
  let predicate: string, value: string;
  switch (input.kind) {
    case 'name':
      value = searchText(input.query);
      if (!value) throw new CommandError('VALIDATION_ERROR');
      predicate = [...value].length === 1 ? 'c.name_search=?' : 'instr(c.name_search,?)>0'; break;
    case 'phone': {
      const normalized = normalizePhone(input.query); if (!normalized) throw new CommandError('VALIDATION_ERROR'); value = normalized;
      predicate = 'EXISTS(SELECT 1 FROM customer_phones p WHERE p.tenant_id=c.tenant_id AND p.location_id=c.location_id AND p.customer_id=c.id AND p.phone=?)'; break;
    }
    case 'telegram':
      ensureDialog(db, ctx, input.query); value = input.query;
      predicate = 'EXISTS(SELECT 1 FROM customer_telegram_links l WHERE l.tenant_id=c.tenant_id AND l.location_id=c.location_id AND l.customer_id=c.id AND l.dialog_id=?)'; break;
    default: throw new CommandError('VALIDATION_ERROR');
  }
  // The predicate is a server constant; all user values are bound.
  const found = db.prepare<[string, string, string], Row>(`SELECT c.* FROM customers c WHERE c.tenant_id=? AND c.location_id=? AND ${predicate} ORDER BY c.id LIMIT 21`)
    .all(ctx.tenantId, ctx.locationId, value);
  return { customers: found.slice(0, 20).map(item => ({ id: item.id, firstName: item.first_name, lastName: item.last_name, phones: phones(db, ctx, item.id) })), hasMore: found.length > 20 };
}
function applyProfile(db: Database, ctx: CommandContext, id: string, value: Profile, exists: boolean): void {
  const name = searchText(`${value.firstName} ${value.lastName}`);
  if (exists) db.prepare('UPDATE customers SET first_name=?,last_name=?,name_search=?,note=?,version=version+1 WHERE tenant_id=? AND location_id=? AND id=?')
    .run(value.firstName, value.lastName, name, value.note, ctx.tenantId, ctx.locationId, id);
  else db.prepare('INSERT INTO customers(tenant_id,location_id,id,version,first_name,last_name,name_search,note) VALUES(?,?,?,1,?,?,?,?)')
    .run(ctx.tenantId, ctx.locationId, id, value.firstName, value.lastName, name, value.note);
  db.prepare('DELETE FROM customer_phones WHERE tenant_id=? AND location_id=? AND customer_id=?').run(ctx.tenantId, ctx.locationId, id);
  for (const [position, phone] of value.phones.entries()) db.prepare('INSERT INTO customer_phones(tenant_id,location_id,customer_id,phone,position) VALUES(?,?,?,?,?)')
    .run(ctx.tenantId, ctx.locationId, id, normalizePhone(phone), position);
}
function definition(type: string): CommandDefinition {
  return Object.freeze({ type,
    validate: payload => validCustomerPayload(type, payload),
    authorize(db, ctx, command) {
      writeRight(db, ctx);
      const customer = row(db, ctx, command.objectId);
      if (type !== 'customer.create' || customer) inPoint(ctx, command.objectId, customer);
      if (type.startsWith('customer.telegram.')) ensureDialog(db, ctx, command.payload.dialogId as string);
      return true;
    },
    read(db, ctx, command) {
      const customer = row(db, ctx, command.objectId); if (!customer) return null;
      inPoint(ctx, command.objectId, customer); return snapshot(db, ctx, customer);
    },
    apply(db, ctx, command, current) {
      if (type === 'customer.create') {
        if (current) throw new CommandError('VALIDATION_ERROR');
        applyProfile(db, ctx, command.objectId, command.payload.profile as Profile, false); return;
      }
      if (type === 'customer.update') { applyProfile(db, ctx, command.objectId, command.payload.profile as Profile, true); return; }
      const dialogId = command.payload.dialogId as string;
      const existing = db.prepare<[string, string], { customer_id: string }>('SELECT customer_id FROM customer_telegram_links WHERE tenant_id=? AND dialog_id=?').get(ctx.tenantId, dialogId);
      if (existing && existing.customer_id !== command.objectId) throw new CommandError('VALIDATION_ERROR');
      if (type === 'customer.telegram.link') {
        if (!existing) {
          const count = db.prepare<[string, string], { n: number }>('SELECT count(*) n FROM customer_telegram_links WHERE tenant_id=? AND customer_id=?').get(ctx.tenantId, command.objectId)!.n;
          if (count >= 32) throw new CommandError('VALIDATION_ERROR');
          db.prepare('INSERT INTO customer_telegram_links(tenant_id,location_id,customer_id,dialog_id) VALUES(?,?,?,?)').run(ctx.tenantId, ctx.locationId, command.objectId, dialogId);
        }
      } else {
        if (!existing) throw new CommandError('VALIDATION_ERROR');
        db.prepare('DELETE FROM customer_telegram_links WHERE tenant_id=? AND customer_id=? AND dialog_id=?').run(ctx.tenantId, command.objectId, dialogId);
      }
      db.prepare('UPDATE customers SET version=version+1 WHERE tenant_id=? AND location_id=? AND id=?').run(ctx.tenantId, ctx.locationId, command.objectId);
    },
    project: (db, ctx, _command, data) => project(db, ctx, data),
  });
}
export const customerCommands: Readonly<Record<string, CommandDefinition>> = Object.freeze(Object.fromEntries(
  ['customer.create', 'customer.update', 'customer.telegram.link', 'customer.telegram.unlink'].map(type => [type, definition(type)])));
