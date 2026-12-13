import {enqueueContactRecoveryMarker} from './contact-marker.js';
import type {Database} from 'better-sqlite3';
import type {KeyObject} from 'node:crypto';
import {CommandError} from '../../platform/commands.js';
import type {Command, CommandContext, CommandDefinition, Data, Snapshot} from '../../platform/commands.js';
import {requirePermissions} from '../../access/policy.js';
import {customerContact, readCustomer} from '../../customers/store.js';
import {readOrder} from '../store.js';
import {confirmedOrderField} from '../confirmed-edit-values.js';
import {normalizePhone} from '../../customers/schema.js';
import {validRecipientInput, validateRecipientBlock} from './recipient.js';
import type {RecipientInput, RecipientResolved} from './recipient.js';
import {hasKnownDeliveryAddress} from './requirements-input.js';
import {ARCHIVED_RECIPIENT_FINGERPRINT, LEGACY_RECIPIENT_COMMAND, RECIPIENT_CONTACT_COMMAND, recipientRestoreCutoff} from './recipient-archive.js';
export {RECIPIENT_CONTACT_COMMAND};
type Block = {input: RecipientInput; resolved: RecipientResolved};
type Revision = {version: number; input: string; resolved: string; contact_managed: 0 | 1; archived: 0 | 1};
type Contact = {recipient_version: number; phone: string; expires_at: number};
const MAX_WIRE_TIMESTAMP = Date.parse('9999-12-31T23:59:59.999Z');
function latestRevision(db: Database, ctx: CommandContext, id: string): Revision | undefined {
  // A legacy receipt is read in the same transaction before its command row is inserted.
  return db.prepare<[string,string,string,string,string],Revision>(`SELECT r.version,r.input,r.resolved,
   coalesce(c.type=?,0) AS contact_managed,coalesce(c.fingerprint=?,0) AS archived
   FROM order_recipient_revisions r LEFT JOIN commands c ON c.tenant_id=r.tenant_id AND c.command_id=r.command_id
   WHERE r.tenant_id=? AND r.location_id=? AND r.order_id=? ORDER BY r.version DESC LIMIT 1`)
   .get(RECIPIENT_CONTACT_COMMAND,ARCHIVED_RECIPIENT_FINGERPRINT,ctx.tenantId,ctx.locationId,id);
}
function block(db: Database, ctx: CommandContext, id: string, row: Revision | undefined): Block | null {
  if(!row)return null;
  const input=JSON.parse(row.input) as RecipientInput;
  // A changed order role is not a CRM profile edit. Keep the old immutable recipient fact,
  // but require explicit confirmation of a customer-derived recipient for the new selection.
  if(input.isCustomer&&db.prepare(`SELECT 1 FROM order_customer_revisions
   WHERE tenant_id=? AND location_id=? AND order_id=? AND version>? AND customer_id IS NOT previous_customer_id LIMIT 1`)
   .get(ctx.tenantId,ctx.locationId,id,row.version))return null;
  const resolved=JSON.parse(row.resolved) as RecipientResolved;
  return row.archived === 1 || row.contact_managed === 1
    ? {input:{...input,phone:''},resolved:{...resolved,phone:''}} : {input,resolved};
}
// Internal address revision for a caller that has authorized the draft. No contact is projected.
export function readDraftAddressVersion(db: Database, ctx: CommandContext, id: string) {
  const revision = latestRevision(db, ctx, id);
  return revision ? { version: revision.version, known: hasKnownDeliveryAddress(block(db, ctx, id, revision)?.input) } : null;
}

function snapshot(order: Snapshot, recipient: Block | null): Snapshot {
  return {version:order.version,data:{...order.data,recipient:recipient ? JSON.parse(JSON.stringify(recipient)) as Data : null}};
}
export function readOrderRecipient(db: Database, ctx: CommandContext, id: string, now = Date.now(),
  view: 'legacy' | 'contact-v2' = 'contact-v2', maxLifetimeMs?: number, protectedContact = false): Snapshot {
  const order = readOrder(db, ctx, id);
  const {revision, recipient:saved, phoneStatus} = recipientFacts(db, ctx, id, now, protectedContact);
  let recipient = saved;
  if (saved && order.data.stage === 'agreed') {
    const name = confirmedOrderField(db,ctx,id,'recipientName');
    const address = confirmedOrderField(db,ctx,id,'address');
    if (name!==undefined || address!==undefined) {
      recipient = {input:{...saved.input,...(name===undefined?{}:{name}),
        ...(address===undefined?{}:{address,addressToConfirm:false})},resolved:{...saved.resolved,name:name??saved.resolved.name}};
    }
  }
  const current = snapshot(order, recipient);
  const customerId=current.data.customerId as string | null;
  const usable=customerId !== null && customerContact(db,ctx,customerId).usable === true;
  const customer=customerId === null ? null : readCustomer(db,ctx,customerId).data;
  // Live form preview only. Never replace the immutable resolved recipient with later CRM data.
  const currentCustomer=customer === null ? null : {name:`${customer.firstName} ${customer.lastName}`.trim(),
    phone:(protectedContact && revision !== undefined) || revision?.contact_managed === 1 || revision?.archived === 1 || recipientRestoreCutoff(db,ctx) !== undefined
      ? '' : (customer.phones as string[])[0] ?? ''};
  const showContactVersion = view === 'contact-v2' && revision?.contact_managed === 1;
  const errors=recipient ? validateRecipientBlock(recipient.input,recipient.resolved,usable,view === 'legacy' ? undefined : phoneStatus) : ['recipient.choice'];
  const contactPolicy = maxLifetimeMs === undefined ? {} : {contactPolicy:{
    expiresAt:new Date(Math.min(now+maxLifetimeMs,MAX_WIRE_TIMESTAMP)).toISOString(),
    recipientVersion:showContactVersion && recipient ? revision.version : null,
    phoneStatus:recipient && (protectedContact || showContactVersion || revision?.archived === 1) ? phoneStatus ?? 'missing' : null,
  }};
  return {version:current.version,data:{...current.data,currentCustomer,customerUsable:usable,errors,
    ...(showContactVersion && maxLifetimeMs === undefined ? {recipientVersion:revision.version} : {}),...contactPolicy,
    readonlyFields:recipient?.input.isCustomer === true ? ['name','phone'] : [],
    blockReady:current.data.stage === 'draft' && errors.length === 0,wholeOrderReady:false}};
}

function authorizeUpdate(db: Database, ctx: CommandContext, command: Command): boolean {
  requirePermissions(db,ctx,['section.orders','orders.read','orders.write']);
  readOrder(db,ctx,command.objectId);
  return true;
}

function resolveRecipient(db: Database, ctx: CommandContext, id: string, input: RecipientInput): RecipientResolved {
  if (input.isCustomer !== true) return {name: input.name, phone: input.phone};
  const customerId = readOrder(db, ctx, id).data.customerId;
  if (typeof customerId !== 'string') throw new CommandError('VALIDATION_ERROR');
  const customer = readCustomer(db, ctx, customerId).data;
  return {name: `${customer.firstName} ${customer.lastName}`.trim(), phone: (customer.phones as string[])[0] ?? ''};
}

function appendRevision(db: Database, ctx: CommandContext, command: Command,
  input: RecipientInput, resolved: RecipientResolved): number {
  const changed=db.prepare(`UPDATE orders SET version=version+1 WHERE tenant_id=? AND location_id=? AND id=? AND version=? AND stage='draft'`)
    .run(ctx.tenantId,ctx.locationId,command.objectId,command.expectedVersion);
  if(changed.changes!==1)throw new CommandError('INTERNAL_ERROR');
  const version = command.expectedVersion + 1;
  db.prepare(`INSERT INTO order_recipient_revisions
    (tenant_id,location_id,order_id,version,command_id,actor_id,occurred_at,input,resolved)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,command.objectId,version,command.commandId,ctx.actorId,
      new Date().toISOString(),JSON.stringify(input),JSON.stringify(resolved));
  return version;
}

function currentContact(db: Database, ctx: CommandContext, id: string): Contact | undefined {
  return db.prepare<[string,string,string],Contact>(`SELECT recipient_version,phone,expires_at FROM order_recipient_contacts
    WHERE tenant_id=? AND location_id=? AND order_id=?`).get(ctx.tenantId,ctx.locationId,id);
}

function recipientFacts(db: Database, ctx: CommandContext, id: string, now: number, protectedContact = false) {
  const revision = latestRevision(db, ctx, id);
  const saved = block(db, ctx, id, revision);
  // Old rows may still await archive. Their phone has no provable deadline.
  const recipient = protectedContact && saved && revision?.contact_managed !== 1
    ? {input:{...saved.input,phone:''},resolved:{...saved.resolved,phone:''}} : saved;
  const contact = recipient && revision?.contact_managed === 1 ? currentContact(db, ctx, id) : undefined;
  const phoneStatus = revision?.contact_managed !== 1 ? protectedContact && recipient ? 'missing' as const : undefined :
    contact && contact.recipient_version === revision.version && Number.isSafeInteger(now) && contact.expires_at > now
      ? normalizePhone(contact.phone) ? 'valid' as const : 'invalid' as const : 'missing' as const;
  return {revision, recipient, phoneStatus};
}

export function readRecipientForCompleteness(db: Database, ctx: CommandContext, id: string, now: number, protectedContact = false) {
  readOrder(db, ctx, id);
  return recipientFacts(db, ctx, id, now, protectedContact);
}

export function readRecipientContact(db: Database, ctx: CommandContext, id: string, version: number, now: number) {
  const order = readOrder(db, ctx, id);
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(version) || version < 2) throw new CommandError('VALIDATION_ERROR');
  const record = (outcome: 'read' | 'denied' | 'unavailable') => db.prepare(`INSERT INTO order_recipient_contact_reads
    (tenant_id,location_id,order_id,actor_id,recipient_version,occurred_at,outcome) VALUES(?,?,?,?,?,?,?)`)
    .run(ctx.tenantId,ctx.locationId,id,ctx.actorId,version,now,outcome);
  try {
    requirePermissions(db, ctx, ['orders.recipient.contact.read']);
  } catch (error) {
    if (!(error instanceof CommandError) || error.code !== 'FORBIDDEN') throw error;
    record('denied');
    return {status: 403 as const, data: {error: 'FORBIDDEN'}};
  }
  const revision = latestRevision(db, ctx, id);
  const contact = order.data.stage !== 'cancelled' && revision?.contact_managed === 1 && revision.version === version &&
    block(db, ctx, id, revision) ? currentContact(db, ctx, id) : undefined;
  if (contact?.recipient_version !== version || now >= contact.expires_at) {
    record('unavailable');
    return {status: 404 as const, data: {error: 'NOT_FOUND'}};
  }
  record('read');
  return {status: 200 as const, data: {recipientVersion: version, phone: contact.phone, expiresAt: new Date(contact.expires_at).toISOString()}};
}

const update: CommandDefinition = Object.freeze({type:LEGACY_RECIPIENT_COMMAND,
  validate:validRecipientInput,
  authorize(db,ctx,command){
    authorizeUpdate(db,ctx,command);
    // An order already using the protected store cannot fall back to a legacy write or receipt.
    const revision = latestRevision(db,ctx,command.objectId);
    if (revision?.contact_managed === 1 || revision?.archived === 1 || recipientRestoreCutoff(db,ctx) !== undefined) {
      throw new CommandError('VALIDATION_ERROR');
    }
    return true;
  },
  read(db,ctx,command){
    const order = readOrder(db,ctx,command.objectId);
    const revision = latestRevision(db,ctx,command.objectId);
    return snapshot(order, block(db,ctx,command.objectId,revision));
  },
  apply(db,ctx,command,current){
    if (!current || current.data.stage !== 'draft') throw new CommandError('VALIDATION_ERROR');
    const input=command.payload as unknown as RecipientInput;
    appendRevision(db,ctx,command,input,resolveRecipient(db,ctx,command.objectId,input));
  },
  // Historical receipt is not readiness or a current read. Current authorization still applies on replay.
  project(db,ctx,command,data){readOrder(db,ctx,command.objectId);return data;},
});
export const recipientCommands: Readonly<Record<string,CommandDefinition>>=Object.freeze({[LEGACY_RECIPIENT_COMMAND]:update});

export type RecipientReceiptOptions = Readonly<{
  intentKey: KeyObject;
  maxLifetimeMs: number;
  now?: () => number;
}>;

function receiptDeadline(value: Data[string] | undefined): number {
  if (typeof value !== 'string' || value.length !== 24) return NaN;
  const deadline = Date.parse(value);
  return Number.isFinite(deadline) && new Date(deadline).toISOString() === value ? deadline : NaN;
}

// The command engine stores read().data for both success and conflict.
// Read only the fields the versioned acknowledgement may retain.
export function recipientReceiptCommand(options: RecipientReceiptOptions): CommandDefinition {
  const {intentKey, maxLifetimeMs, now = Date.now} = options;
  if (intentKey.type !== 'secret' || (intentKey.symmetricKeySize ?? 0) < 32 ||
      !Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs <= 0) throw new Error('INVALID_RECIPIENT_RECEIPT_OPTIONS');
  return Object.freeze({
    type: RECIPIENT_CONTACT_COMMAND,
    intentKey,
    validate(payload) {
      const {expiresAt, keepContact, replacementPhone, ...input} = payload;
      return Number.isFinite(receiptDeadline(expiresAt)) && validRecipientInput(input) &&
        (keepContact === undefined || keepContact === true && input.phone === '') &&
        (replacementPhone === undefined || keepContact === undefined && input.phone === '' &&
          typeof replacementPhone === 'string' && replacementPhone.length <= 48 && !!normalizePhone(replacementPhone));
    },
    authorize(db, ctx, command) {
      authorizeUpdate(db, ctx, command);
      const clock = now();
      const deadline = receiptDeadline(command.payload.expiresAt);
      if (!Number.isSafeInteger(clock) || !(deadline > clock && deadline - clock <= maxLifetimeMs)) {
        throw new CommandError('VALIDATION_ERROR');
      }
      const cutoff = recipientRestoreCutoff(db,ctx);
      // Preserve existing acknowledgements. The engine still verifies the full intent and actor.
      if (cutoff !== undefined && deadline <= cutoff && !db.prepare(`
        SELECT 1 FROM commands WHERE tenant_id=? AND location_id=? AND object_id=? AND command_id=? AND type=?
      `).get(ctx.tenantId,ctx.locationId,command.objectId,command.commandId,RECIPIENT_CONTACT_COMMAND)) {
        throw new CommandError('VALIDATION_ERROR');
      }
      return true;
    },
    read(db, ctx, command) {
      const order = readOrder(db, ctx, command.objectId);
      const row = db.prepare<[string, string, string], {version: number | null}>(`
        SELECT max(version) AS version FROM order_recipient_revisions
        WHERE tenant_id=? AND location_id=? AND order_id=?
      `).get(ctx.tenantId, ctx.locationId, command.objectId);
      return {version: order.version, data: {receiptVersion: 2, recipientVersion: row?.version ?? null, stage: order.data.stage!}};
    },
    apply(db, ctx, command, current) {
      if (!current || current.data.stage !== 'draft') throw new CommandError('VALIDATION_ERROR');
      const {expiresAt, keepContact, replacementPhone, ...payload} = command.payload;
      const input = payload as unknown as RecipientInput;
      const id = command.objectId;
      const prior = latestRevision(db, ctx, id);
      const previous = block(db, ctx, id, prior);
      const contact = currentContact(db, ctx, id);
      if (contact && (prior?.contact_managed !== 1 || contact.recipient_version !== prior.version)) throw new CommandError('INTERNAL_ERROR');
      const sameRecipient = previous !== null && previous.input.isCustomer === input.isCustomer && previous.input.name === input.name;
      if (keepContact && (!sameRecipient || prior?.contact_managed !== 1)) throw new CommandError('VALIDATION_ERROR');
      // An unchanged customer role must not restore an unverified or expired phone from CRM.
      const sameCustomer = previous?.input.isCustomer === true && input.isCustomer === true;
      if (replacementPhone !== undefined && (!(sameCustomer || sameRecipient && prior?.contact_managed === 1) || !previous || contact && contact.expires_at > now())) {
        throw new CommandError('VALIDATION_ERROR');
      }
      const resolved = typeof replacementPhone === 'string' && previous
        ? {...previous.resolved, phone:replacementPhone}
        : (keepContact || sameCustomer) && previous
        ? {...previous.resolved, phone: contact?.phone ?? ''}
        : resolveRecipient(db, ctx, id, input);
      const deadline = replacementPhone === undefined && contact && (normalizePhone(contact.phone) ?? contact.phone) === (normalizePhone(resolved.phone) ?? resolved.phone)
        ? contact.expires_at : receiptDeadline(expiresAt);
      const version = appendRevision(db,ctx,command,{...input,phone:''},{...resolved,phone:''});
      if (resolved.phone) {
        const saved = db.prepare(`INSERT INTO order_recipient_contacts(tenant_id,location_id,order_id,recipient_version,phone,expires_at)
          VALUES(?,?,?,?,?,?) ON CONFLICT(tenant_id,order_id) DO UPDATE SET
          recipient_version=excluded.recipient_version,phone=excluded.phone,expires_at=excluded.expires_at
          WHERE location_id=excluded.location_id AND recipient_version=?`)
          .run(ctx.tenantId,ctx.locationId,id,version,resolved.phone,deadline,contact?.recipient_version ?? null);
        if (saved.changes !== 1) throw new CommandError('INTERNAL_ERROR');
      } else if (contact) {
        const removed = db.prepare(`DELETE FROM order_recipient_contacts
          WHERE tenant_id=? AND location_id=? AND order_id=? AND recipient_version=?`)
          .run(ctx.tenantId,ctx.locationId,id,contact.recipient_version);
        if (removed.changes !== 1) throw new CommandError('INTERNAL_ERROR');
      }
      if (contact) enqueueContactRecoveryMarker(db,ctx,id,contact.recipient_version);
    },
    project(db, ctx, command, data) {
      readOrder(db, ctx, command.objectId);
      if (data.receiptVersion !== 2 || (data.recipientVersion !== null &&
          (typeof data.recipientVersion !== 'number' || !Number.isSafeInteger(data.recipientVersion))) ||
          typeof data.stage !== 'string') throw new CommandError('INTERNAL_ERROR');
      return {receiptVersion: 2, recipientVersion: data.recipientVersion, stage: data.stage};
    },
  } satisfies CommandDefinition);
}
