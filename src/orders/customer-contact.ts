import type { KeyObject } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { readAccess, requirePermissions } from '../access/policy.js';
import { exact, normalizePhone } from '../customers/schema.js';
import { customerContact } from '../customers/store.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, CommandDefinition } from '../platform/commands.js';
import { readOrder } from './store.js';
import { recipientRestoreCutoff } from './validation/recipient-archive.js';

const addType = 'order.customer.contact.add';
const contactRead = 'orders.recipient.contact.read';
const chatRights = ['section.chat', 'chat.read'] as const;
const maxTimestamp = Date.parse('9999-12-31T23:59:59.999Z');
type Contact = { version: number; dialog_id: string; phone: string | null; expires_at: number | null };

function deadline(value: unknown): number {
  if (typeof value !== 'string' || value.length !== 24) return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : NaN;
}

function storedContact(db: Database, ctx: CommandContext, id: string): Contact | undefined {
  return db.prepare<[string, string, string], Contact>(`SELECT version,dialog_id,phone,expires_at FROM order_customer_contacts
    WHERE tenant_id=? AND location_id=? AND order_id=?`).get(ctx.tenantId, ctx.locationId, id);
}

function currentDialogs(db: Database, ctx: CommandContext, id: string, order: ReturnType<typeof readOrder>): string[] {
  if (order.data.stage !== 'agreed' || typeof order.data.customerId !== 'string') return [];
  const row = db.prepare<[string, string, string], { customer_snapshot: string }>(`SELECT customer_snapshot
    FROM order_finalizations WHERE tenant_id=? AND location_id=? AND order_id=?`).get(ctx.tenantId, ctx.locationId, id);
  if (!row) return [];
  const archived = JSON.parse(row.customer_snapshot);
  if (archived.id !== order.data.customerId || archived.contactKind !== 'telegram' || !Array.isArray(archived.telegramDialogIds)) return [];
  const live = customerContact(db, ctx, order.data.customerId).telegramDialogIds;
  return Array.isArray(live) ? live.filter((dialog): dialog is string =>
    typeof dialog === 'string' && archived.telegramDialogIds.includes(dialog)).sort() : [];
}

function usable(contact: Contact | undefined, now: number): contact is Contact & { phone: string; expires_at: number } {
  return typeof contact?.phone === 'string' && typeof contact.expires_at === 'number' && contact.expires_at > now;
}

export function orderCustomerContactCommand(intentKey: KeyObject, maxLifetimeMs: number, now: () => number): CommandDefinition {
  return Object.freeze({
    type: addType,
    intentKey,
    validate(payload) {
      return exact(payload, ['phone', 'expiresAt', 'orderVersion']) && !!normalizePhone(payload.phone) &&
        Number.isSafeInteger(payload.orderVersion) && (payload.orderVersion as number) > 0 && Number.isFinite(deadline(payload.expiresAt));
    },
    authorize(db, ctx, cmd) {
      requirePermissions(db, ctx, ['section.orders', 'orders.read', 'orders.write', ...chatRights]);
      const order = readOrder(db, ctx, cmd.objectId);
      if (order.version !== cmd.payload.orderVersion) throw new CommandError('VALIDATION_ERROR');
      const dialogs = currentDialogs(db, ctx, cmd.objectId, order);
      const current = storedContact(db, ctx, cmd.objectId);
      if (!dialogs.length || (current?.phone && !dialogs.includes(current.dialog_id))) throw new CommandError('FORBIDDEN');
      // The command engine checks the exact intent before returning a stored receipt.
      if (db.prepare(`SELECT 1 FROM commands
        WHERE tenant_id=? AND location_id=? AND actor_id=? AND object_id=? AND command_id=? AND type=?`)
        .get(ctx.tenantId, ctx.locationId, ctx.actorId, cmd.objectId, cmd.commandId, addType)) return true;
      const expiresAt = deadline(cmd.payload.expiresAt), clock = now();
      if (!Number.isSafeInteger(clock) || expiresAt <= clock || expiresAt - clock > maxLifetimeMs) throw new CommandError('VALIDATION_ERROR');
      const cutoff = recipientRestoreCutoff(db, ctx);
      if (cutoff !== undefined && expiresAt <= cutoff) throw new CommandError('VALIDATION_ERROR');
      return true;
    },
    read(db, ctx, cmd) {
      const contact = storedContact(db, ctx, cmd.objectId);
      return contact ? {version: contact.version, data: {contactVersion: contact.version}} : null;
    },
    apply(db, ctx, cmd) {
      const contact = storedContact(db, ctx, cmd.objectId);
      if (usable(contact, now())) throw new CommandError('VALIDATION_ERROR');
      const dialog = currentDialogs(db, ctx, cmd.objectId, readOrder(db, ctx, cmd.objectId))[0];
      if (!dialog) throw new CommandError('FORBIDDEN');
      db.prepare(`INSERT INTO order_customer_contacts(tenant_id,location_id,order_id,version,dialog_id,phone,expires_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant_id,order_id) DO UPDATE SET
          version=excluded.version,dialog_id=excluded.dialog_id,phone=excluded.phone,expires_at=excluded.expires_at`)
        .run(ctx.tenantId, ctx.locationId, cmd.objectId, cmd.expectedVersion + 1, dialog, normalizePhone(cmd.payload.phone), deadline(cmd.payload.expiresAt));
    },
    project(_db, _ctx, _cmd, data) { return {contactVersion: data.contactVersion!}; },
  } satisfies CommandDefinition);
}

export function readOrderCustomerContactState(db: Database, ctx: CommandContext, id: string, now: number, maxLifetimeMs: number) {
  const order = readOrder(db, ctx, id), access = readAccess(db, ctx).permissions;
  if (!chatRights.every(right => access.includes(right))) throw new CommandError('FORBIDDEN');
  const dialogs = currentDialogs(db, ctx, id, order);
  const contact = storedContact(db, ctx, id), active = usable(contact, now);
  if (!dialogs.length || (active && !dialogs.includes(contact.dialog_id))) throw new CommandError('NOT_FOUND');
  return {version: contact?.version ?? 0, orderVersion: order.version, exists: active,
    canAdd: access.includes('orders.write') && !active, canRead: access.includes(contactRead) && active,
    expiresAt: new Date(Math.min(now + maxLifetimeMs, maxTimestamp)).toISOString()};
}

export function readOrderCustomerContact(db: Database, ctx: CommandContext, id: string, version: number, now: number) {
  const order = readOrder(db, ctx, id), access = readAccess(db, ctx).permissions;
  const audit = (outcome: 'read' | 'denied' | 'unavailable') => db.prepare(`INSERT INTO order_customer_contact_reads
    (tenant_id,location_id,order_id,actor_id,contact_version,occurred_at,outcome) VALUES(?,?,?,?,?,?,?)`)
    .run(ctx.tenantId, ctx.locationId, id, ctx.actorId, version, now, outcome);
  if (!chatRights.every(right => access.includes(right)) || !access.includes(contactRead)) {
    audit('denied'); return {status: 403 as const, data: {error: 'FORBIDDEN'}};
  }
  const contact = storedContact(db, ctx, id);
  if (!usable(contact, now) || contact.version !== version || !currentDialogs(db, ctx, id, order).includes(contact.dialog_id)) {
    audit('unavailable'); return {status: 404 as const, data: {error: 'NOT_FOUND'}};
  }
  audit('read');
  return {status: 200 as const, data: {version, phone: contact.phone, expiresAt: new Date(contact.expires_at).toISOString()}};
}
