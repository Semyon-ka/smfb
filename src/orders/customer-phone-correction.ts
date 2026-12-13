import type { KeyObject } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { readAccess, requirePermissions } from '../access/policy.js';
import { exact, isUuid, normalizePhone } from '../customers/schema.js';
import { customerContact } from '../customers/store.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, CommandDefinition } from '../platform/commands.js';
import { isOrderTimestamp } from './client.js';
import { readOrder } from './store.js';
import { recipientRestoreCutoff } from './validation/recipient-archive.js';

const correctionType = 'order.customer.phone.correct';
const readRight = 'orders.recipient.contact.read';
const maxTimestamp = Date.parse('9999-12-31T23:59:59.999Z');
type Selection = { customerId: string; version: number };
type Contact = { version: number; customer_id: string; selection_version: number; phone: string | null; expires_at: number | null };

function selectedCustomer(db: Database, ctx: CommandContext, id: string, order: ReturnType<typeof readOrder>): Selection | null {
  if (order.data.stage === 'cancelled' || !isUuid(order.data.customerId)) return null;
  const row = db.prepare<[string, string, string], {version:number}>(`SELECT coalesce(max(version),1) AS version
    FROM order_customer_revisions WHERE tenant_id=? AND location_id=? AND order_id=?`).get(ctx.tenantId,ctx.locationId,id)!;
  return {customerId:order.data.customerId,version:row.version};
}

function storedContact(db: Database, ctx: CommandContext, id: string): Contact | undefined {
  return db.prepare<[string,string,string],Contact>(`SELECT version,customer_id,selection_version,phone,expires_at
    FROM order_customer_phone_corrections WHERE tenant_id=? AND location_id=? AND order_id=?`).get(ctx.tenantId,ctx.locationId,id);
}

function active(contact: Contact | undefined, selection: Selection | null, now: number): contact is Contact & { phone: string; expires_at: number } {
  return !!selection && contact?.customer_id===selection.customerId && contact.selection_version===selection.version &&
    typeof contact.phone==='string' && typeof contact.expires_at==='number' && contact.expires_at>now;
}

export function orderCustomerPhoneCorrectionCommand(intentKey: KeyObject, maxLifetimeMs: number, now: () => number): CommandDefinition {
  return Object.freeze({
    type: correctionType,
    intentKey,
    validate(payload) {
      return exact(payload,['phone','expiresAt','orderVersion','customerId']) && !!normalizePhone(payload.phone) &&
        isUuid(payload.customerId) && isOrderTimestamp(payload.expiresAt) &&
        Number.isSafeInteger(payload.orderVersion) && (payload.orderVersion as number)>0;
    },
    authorize(db,ctx,cmd) {
      requirePermissions(db,ctx,['section.orders','orders.read','orders.write']);
      const order=readOrder(db,ctx,cmd.objectId), selection=selectedCustomer(db,ctx,cmd.objectId,order);
      if (!selection || selection.customerId!==cmd.payload.customerId ||
          selection.version>(cmd.payload.orderVersion as number)) throw new CommandError('VALIDATION_ERROR');
      // An exact historical acknowledgement may survive finishing or expiry. It cannot apply a new effect.
      if (db.prepare(`SELECT 1 FROM commands WHERE tenant_id=? AND location_id=? AND actor_id=?
        AND object_id=? AND command_id=? AND type=?`)
        .get(ctx.tenantId,ctx.locationId,ctx.actorId,cmd.objectId,cmd.commandId,correctionType)) return true;
      if (order.data.stage!=='draft' || order.version!==cmd.payload.orderVersion ||
          customerContact(db,ctx,selection.customerId).phoneMissing!==false) throw new CommandError('VALIDATION_ERROR');
      const expiresAt=Date.parse(cmd.payload.expiresAt as string), clock=now();
      if (!Number.isSafeInteger(clock) || expiresAt<=clock || expiresAt-clock>maxLifetimeMs ||
          expiresAt<=(recipientRestoreCutoff(db,ctx)??0)) throw new CommandError('VALIDATION_ERROR');
      return true;
    },
    read(db,ctx,cmd) {
      const row=storedContact(db,ctx,cmd.objectId);
      return row ? {version:row.version,data:{contactVersion:row.version}} : null;
    },
    apply(db,ctx,cmd) {
      const selection=selectedCustomer(db,ctx,cmd.objectId,readOrder(db,ctx,cmd.objectId));
      if (!selection) throw new CommandError('VALIDATION_ERROR');
      db.prepare(`INSERT INTO order_customer_phone_corrections
        (tenant_id,location_id,order_id,version,customer_id,selection_version,phone,expires_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,order_id) DO UPDATE SET
          version=excluded.version,customer_id=excluded.customer_id,selection_version=excluded.selection_version,
          phone=excluded.phone,expires_at=excluded.expires_at`)
        .run(ctx.tenantId,ctx.locationId,cmd.objectId,cmd.expectedVersion+1,selection.customerId,selection.version,
          normalizePhone(cmd.payload.phone),Date.parse(cmd.payload.expiresAt as string));
    },
    project(_db,_ctx,_cmd,data) { return {contactVersion:data.contactVersion!}; },
  } satisfies CommandDefinition);
}

export function readOrderCustomerPhoneCorrectionState(db:Database,ctx:CommandContext,id:string,now:number,maxLifetimeMs:number) {
  const order=readOrder(db,ctx,id), permissions=readAccess(db,ctx).permissions;
  const canWrite=order.data.stage==='draft' && permissions.includes('orders.write');
  if (!canWrite && !permissions.includes(readRight)) throw new CommandError('FORBIDDEN');
  const selection=selectedCustomer(db,ctx,id,order), contact=storedContact(db,ctx,id);
  const exists=active(contact,selection,now);
  const canAdd=canWrite && !!selection &&
    customerContact(db,ctx,selection.customerId).phoneMissing===false;
  return {version:contact?.version??0,orderVersion:order.version,exists,
    canAdd,canRead:exists&&permissions.includes(readRight),expiresAt:new Date(Math.min(now+maxLifetimeMs,maxTimestamp)).toISOString()};
}

export function readOrderCustomerPhoneCorrection(db:Database,ctx:CommandContext,id:string,version:number,now:number) {
  const order=readOrder(db,ctx,id), permissions=readAccess(db,ctx).permissions;
  const audit=(outcome:'read'|'denied'|'unavailable') => db.prepare(`INSERT INTO order_customer_phone_correction_reads
    (tenant_id,location_id,order_id,actor_id,contact_version,occurred_at,outcome) VALUES(?,?,?,?,?,?,?)`)
    .run(ctx.tenantId,ctx.locationId,id,ctx.actorId,version,now,outcome);
  if (!permissions.includes(readRight)) {
    audit('denied'); return {status:403 as const,data:{error:'FORBIDDEN'}};
  }
  const contact=storedContact(db,ctx,id), selection=selectedCustomer(db,ctx,id,order);
  if (!active(contact,selection,now) || contact.version!==version) {
    audit('unavailable'); return {status:404 as const,data:{error:'NOT_FOUND'}};
  }
  audit('read');
  return {status:200 as const,data:{version,phone:contact.phone,expiresAt:new Date(contact.expires_at).toISOString()}};
}
