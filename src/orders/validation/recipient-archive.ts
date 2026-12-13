import { markRecipientRecoveryPending } from '../../access/recovery-authorization.js';
import type {Database} from 'better-sqlite3';
import {transaction} from '../../database/transaction.js';
import {requirePermissions} from '../../access/policy.js';
import {isUuid} from '../../customers/schema.js';
import {CommandError} from '../../platform/commands.js';
import type {CommandContext,CommandResult} from '../../platform/commands.js';
import {readOrder} from '../store.js';
import {quarantineRestoredStorePair} from '../../store-pair/replay.js';

export const LEGACY_RECIPIENT_COMMAND = 'order.recipient.update';
export const RECIPIENT_CONTACT_COMMAND = 'order.recipient.update.v2';
// Reserved non-hex value keeps the command ID occupied and cannot match a SHA-256 intent.
export const ARCHIVED_RECIPIENT_FINGERPRINT = 'recipient-v1-archived'.padEnd(64,':');

const inputShape = {isCustomer:'true|false|null',name:'text',phone:'text',contactViaCustomer:'true|false',
  fulfilment:'text|null',address:'text',addressToConfirm:'true|false'};
const resolvedShape = {name:'text',phone:'text'};
const receiptShape = {id:'text',number:'integer',stage:'text',customerId:'text|null',createdBy:'text',createdAt:'text',
  cancelledBy:'text|null',cancelledAt:'text|null',cancelReason:'text|null',cancelComment:'text|null',recipient:'object|null'};
const receiptV2Shape = {receiptVersion:'integer',recipientVersion:'integer|null',stage:'text'};
const buyerShape = {id:'text',version:'integer',firstName:'text',lastName:'text',phones:'array',contactKind:'text',telegramDialogIds:'array'};
const scoped = 'c.tenant_id=@tenantId AND c.location_id=@locationId';
const legacy = `${scoped} AND c.type=@type`;
const fromRecipient = (row: 'r' | 'f') => `${row}.tenant_id=@tenantId AND ${row}.location_id=@locationId AND EXISTS (
  SELECT 1 FROM order_recipient_revisions source JOIN commands c
    ON c.tenant_id=source.tenant_id AND c.command_id=source.command_id
  WHERE source.tenant_id=${row}.tenant_id AND source.location_id=${row}.location_id
    AND source.order_id=${row}.order_id AND source.version=${row === 'r' ? 'r.version' : 'f.recipient_version'}
    AND ${scoped} AND c.type IN (@type,@additionalType))`;

function invalidShape(column: string, path: string, shape: Readonly<Record<string,string>>): string {
  // All SQL identifiers and JSON paths are closed, source-owned constants.
  const fields = Object.entries(shape);
  const cases = fields.map(([key,types]) => `WHEN '${key}' THEN type IN (${types.split('|').map(type=>`'${type}'`).join(',')})`).join(' ');
  return `json_type(${column},'${path}') IS NOT 'object' OR (
    SELECT count(*)<>${fields.length} OR count(DISTINCT key)<>${fields.length} OR min(CASE key ${cases} ELSE 0 END)=0
    FROM json_each(${column},'${path}'))`;
}

const guards = [
  {name:'order_recipient_no_update',table:'order_recipient_revisions',error:'recipient history immutable'},
  {name:'order_finalization_no_update',table:'order_finalizations',error:'finalization immutable'},
] as const;
const normalizedSql = (sql: string) => sql.replace(/\s+/g,' ').trim();

type Scope = Pick<CommandContext,'tenantId'|'locationId'>;
export function recipientRestoreCutoff(db: Database, scope: Scope): number | undefined {
  return db.prepare<[string,string],{reject_through:number}>(
    'SELECT reject_through FROM order_recipient_restore_cutoffs WHERE tenant_id=? AND location_id=?'
  ).get(scope.tenantId,scope.locationId)?.reject_through;
}

function archiveInTransaction(db: Database, scope: Scope, restoring: boolean) {
  const bindings = {...scope,type:LEGACY_RECIPIENT_COMMAND,v2:RECIPIENT_CONTACT_COMMAND,
    additionalType:restoring ? RECIPIENT_CONTACT_COMMAND : LEGACY_RECIPIENT_COMMAND,archived:ARCHIVED_RECIPIENT_FINGERPRINT};
  const invalidLink = db.prepare(`SELECT 1 FROM order_recipient_revisions r
    LEFT JOIN commands c ON c.tenant_id=r.tenant_id AND c.command_id=r.command_id
    WHERE r.tenant_id=@tenantId AND r.location_id=@locationId AND (
      c.type IS NULL OR c.type NOT IN (@type,@v2) OR c.outcome<>'applied' OR
      c.location_id<>r.location_id OR c.object_id<>r.order_id OR c.actor_id<>r.actor_id OR c.result_version<>r.version
    ) LIMIT 1`).get(bindings);
  if (invalidLink) throw new Error('UNRECOGNIZED_LEGACY_RECIPIENT_ARCHIVE');
  const unknown = db.prepare(`SELECT 1 WHERE EXISTS (
    SELECT 1 FROM commands c WHERE ${legacy} AND (
      ${invalidShape('c.result_data','$',receiptShape)} OR
      coalesce(json_extract(c.result_data,'$.stage'),'') NOT IN ('draft','agreed','cancelled') OR
      (json_type(c.result_data,'$.recipient') IS NOT 'null' AND (
        ${invalidShape('c.result_data','$.recipient',{input:'object',resolved:'object'})} OR
        ${invalidShape('c.result_data','$.recipient.input',inputShape)} OR
        ${invalidShape('c.result_data','$.recipient.resolved',resolvedShape)})))
  ) OR EXISTS (
    SELECT 1 FROM commands c WHERE ${scoped} AND c.type=@v2 AND c.type=@additionalType AND (
      ${invalidShape('c.result_data','$',receiptV2Shape)} OR
      json_extract(c.result_data,'$.receiptVersion') IS NOT 2 OR
      coalesce(json_extract(c.result_data,'$.stage'),'') NOT IN ('draft','agreed','cancelled'))
  ) OR EXISTS (
    SELECT 1 FROM order_recipient_revisions r WHERE ${fromRecipient('r')} AND (
      ${invalidShape('r.input','$',inputShape)} OR ${invalidShape('r.resolved','$',resolvedShape)})
  ) OR EXISTS (
    SELECT 1 FROM order_finalizations f WHERE ${fromRecipient('f')} AND (
      ${invalidShape('f.customer_snapshot','$',buyerShape)} OR
      EXISTS (SELECT 1 FROM json_each(f.customer_snapshot,'$.phones') WHERE type<>'text') OR
      EXISTS (SELECT 1 FROM json_each(f.customer_snapshot,'$.telegramDialogIds') WHERE type<>'text'))
  )`).get(bindings);
  if (unknown) throw new Error('UNRECOGNIZED_LEGACY_RECIPIENT_ARCHIVE');

  // BEGIN IMMEDIATE keeps the two original guards present for every other writer. A failure
  // rolls back both the scoped phone erasure and the transient DDL, including guard restoration.
  const guardSql = guards.map(({name,table,error}) => {
    const stored = db.prepare<[string,string],{sql:string}>(
      "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=? AND tbl_name=?").get(name,table)?.sql;
    const expected = `CREATE TRIGGER ${name} BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'${error}'); END`;
    if (!stored || normalizedSql(stored) !== expected) throw new Error('LEGACY_RECIPIENT_GUARD_MISMATCH');
    return stored;
  });
  for (const {name} of guards) db.exec(`DROP TRIGGER ${name}`);
  const revisions = db.prepare(`UPDATE order_recipient_revisions AS r
    SET input=json_replace(r.input,'$.phone',''),resolved=json_replace(r.resolved,'$.phone','')
    WHERE ${fromRecipient('r')} AND (json_extract(r.input,'$.phone')<>'' OR json_extract(r.resolved,'$.phone')<>'')`).run(bindings).changes;
  const receipts = db.prepare(`UPDATE commands AS c SET fingerprint=@archived,
    result_data=json_replace(c.result_data,'$.recipient.input.phone','','$.recipient.resolved.phone','')
    WHERE ${legacy} AND (fingerprint<>@archived OR json_extract(result_data,'$.recipient.input.phone')<>'' OR
      json_extract(result_data,'$.recipient.resolved.phone')<>'')`).run(bindings).changes;
  const finalizations = db.prepare(`UPDATE order_finalizations AS f
    SET customer_snapshot=json_replace(f.customer_snapshot,'$.phones',json('[]'))
    WHERE ${fromRecipient('f')} AND json_array_length(f.customer_snapshot,'$.phones')>0`).run(bindings).changes;
  for (const sql of guardSql) db.exec(sql);
  return {revisions,receipts,finalizations};
}

/** Offline data migration candidate. Apply to a verified isolated copy before opening its API. */
export function archiveLegacyRecipientContacts(db: Database, scope: Scope) {
  return transaction(db, () => archiveInTransaction(db,scope,false));
}

/** Before exposing a restored scope, suppress contacts whose post-backup history cannot be verified. */
export function prepareRestoredRecipientContacts(db: Database, scope: Scope, rejectThrough: number) {
  if (!Number.isSafeInteger(rejectThrough) || rejectThrough <= 0) throw new Error('INVALID_RECIPIENT_RESTORE_CUTOFF');
  return transaction(db, () => {
    const summary = archiveInTransaction(db,scope,true);
    // The older file alone cannot prove which version survived later deletions or replacements.
    const unverified = db.prepare('DELETE FROM order_recipient_contacts WHERE tenant_id=@tenantId AND location_id=@locationId')
      .run(scope).changes;
    db.prepare(`UPDATE order_customer_contacts SET phone=NULL,expires_at=NULL
      WHERE tenant_id=@tenantId AND location_id=@locationId AND phone IS NOT NULL`).run(scope);
    db.prepare(`UPDATE order_customer_phone_corrections SET phone=NULL,expires_at=NULL
      WHERE tenant_id=@tenantId AND location_id=@locationId AND phone IS NOT NULL`).run(scope);
    db.prepare(`INSERT INTO order_recipient_restore_cutoffs(tenant_id,location_id,reject_through) VALUES(?,?,?)
      ON CONFLICT(tenant_id,location_id) DO UPDATE SET reject_through=max(reject_through,excluded.reject_through)`)
      .run(scope.tenantId,scope.locationId,rejectThrough);
    markRecipientRecoveryPending(db);
    quarantineRestoredStorePair(db);
    return {...summary,unverified};
  });
}

export function readArchivedRecipientReceipt(db: Database, ctx: CommandContext, id: string, commandId: string): CommandResult {
  requirePermissions(db,ctx,['section.orders','orders.read','orders.write']);
  readOrder(db,ctx,id);
  if (!isUuid(commandId)) throw new CommandError('VALIDATION_ERROR');
  const row = db.prepare<{tenant:string;point:string;id:string;commandId:string;actor:string;v2:string;v1:string;fingerprint:string},
    {outcome:CommandResult['outcome'];result_version:number;stage:string;type:string;recipient_version:number|null}>(`
    SELECT outcome,result_version,type,json_extract(result_data,'$.stage') AS stage,
      CASE WHEN type=@v2 THEN json_extract(result_data,'$.recipientVersion') END AS recipient_version FROM commands
    WHERE tenant_id=@tenant AND location_id=@point AND object_id=@id AND command_id=@commandId AND actor_id=@actor
      AND (type=@v2 OR (type=@v1 AND fingerprint=@fingerprint))
    `).get({tenant:ctx.tenantId,point:ctx.locationId,id,commandId,actor:ctx.actorId,
      v2:RECIPIENT_CONTACT_COMMAND,v1:LEGACY_RECIPIENT_COMMAND,fingerprint:ARCHIVED_RECIPIENT_FINGERPRINT});
  if (!row) throw new CommandError('NOT_FOUND');
  if (!['draft','agreed','cancelled'].includes(row.stage)) throw new CommandError('INTERNAL_ERROR');
  const data = row.type===RECIPIENT_CONTACT_COMMAND
    ? {receiptVersion:2,recipientVersion:row.recipient_version,stage:row.stage}
    : {receiptVersion:1,stage:row.stage};
  return {commandId,objectId:id,version:row.result_version,outcome:row.outcome,data};
}
