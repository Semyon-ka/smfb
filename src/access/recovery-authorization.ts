import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { transaction } from '../database/transaction.js';

const sha256 = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const cutoffSql = 'SELECT tenant_id,location_id,reject_through FROM order_recipient_restore_cutoffs ORDER BY tenant_id,location_id';
type Attempt = { attempt_id: string; proof_sha256: string | null; cutoffs_sha256: string | null };
const attempt = (db: Database) => db.prepare<[],Attempt>(
  'SELECT attempt_id,proof_sha256,cutoffs_sha256 FROM recipient_recovery_authorization ORDER BY generation DESC LIMIT 1').get();
const cutoffs = (db: Database) => db.prepare(cutoffSql).all();
const cutoffHash = (rows: unknown[]) => digest(Buffer.from(JSON.stringify(rows)));

export function markRecipientRecoveryPending(db: Database): void {
  if (!db.inTransaction) throw new Error('RECOVERY_TRANSACTION_REQUIRED');
  db.prepare('INSERT INTO recipient_recovery_authorization(attempt_id) VALUES(?)').run(randomUUID());
}

export function assertRecoveredAccessReady(db: Database): void {
  const rows = cutoffs(db), current = attempt(db);
  if (!rows.length && !current) return;
  if (!rows.length || !current?.proof_sha256 || current.cutoffs_sha256 !== cutoffHash(rows)) {
    throw new Error('RECIPIENT_RECOVERY_AUTHORIZATION_REQUIRED');
  }
}

// These three tables define current login and permission facts. Session tokens are
// deliberately not imported. Use exact integers when transferring SQLite rows.
const facts = [
  { table:'staff_accounts', columns:'tenant_id,id,login,password_hash,disabled,session_epoch,created_at', order:'tenant_id,id',
    update:' ON CONFLICT(tenant_id,id) DO UPDATE SET login=excluded.login,password_hash=excluded.password_hash,'+
      'disabled=excluded.disabled,session_epoch=excluded.session_epoch,created_at=excluded.created_at' },
  { table:'staff_assignments', columns:'tenant_id,location_id,id,account_id,role,enabled,grants,allow_extra,denies,version,template_version',
    order:'tenant_id,id', update:'' },
  { table:'login_limits', columns:'key_hash,attempts,expires_at', order:'key_hash', update:'' },
] as const;

function readAccessFacts(db: Database) {
  return facts.map(({table,columns,order})=>db.prepare<[],unknown[]>(
    'SELECT '+columns+' FROM '+table+' ORDER BY '+order).safeIntegers().raw().all());
}
function accessFactsHash(rows: ReturnType<typeof readAccessFacts>): string {
  const hash=createHash('sha256').update('smfb-recovery-authorization/v1\n');
  for (const [index, {table}] of facts.entries()) {
    hash.update(table+'\n');
    for (const row of rows[index]!) {
      hash.update(JSON.stringify(row,(_key,value:unknown)=>typeof value==='bigint'?value.toString():value)+'\n');
    }
  }
  return hash.digest('hex');
}
export function recoveryAuthorizationFactsSha256(db: Database): string {
  return accessFactsHash(readAccessFacts(db));
}

function restoreAccessFacts(db: Database, rows: ReturnType<typeof readAccessFacts>): void {
  // An older actor can still own historical records. A missing authoritative actor
  // requires a recovery decision; never discard that history or guess a login state.
  const known = new Set(rows[0]!.map(row=>JSON.stringify(row.slice(0,2))));
  const existing = db.prepare<[],unknown[]>('SELECT tenant_id,id FROM staff_accounts').raw().all();
  if (existing.some(row=>!known.has(JSON.stringify(row)))) throw new Error('RECOVERY_ACCOUNT_HISTORY_CONFLICT');
  for (const [index,{table,columns,update}] of facts.entries()) {
    if (index!==0) db.prepare('DELETE FROM '+table).run();
    const values=columns.split(',').map(()=>'?').join(',');
    const insert=db.prepare('INSERT INTO '+table+'('+columns+') VALUES('+values+')'+update);
    for (const row of rows[index]!) insert.run(...row);
  }
}


export function pendingRecoveryAuthorization(db: Database): Readonly<{ attemptId: string; cutoffsSha256: string }> {
  const rows = cutoffs(db), current = attempt(db);
  if (!rows.length || !current || current.proof_sha256) throw new Error('NO_PENDING_RECOVERY_AUTHORIZATION');
  return {attemptId:current.attempt_id,cutoffsSha256:cutoffHash(rows)};
}

export function readPinnedRecoveryAuthorization(bytes: Uint8Array, trustedSha256: string) {
  if (bytes.byteLength>4096 || !sha256.test(trustedSha256) || digest(bytes)!==trustedSha256) {
    throw new Error('RECOVERY_AUTHORIZATION_PIN_MISMATCH');
  }
  const canonical=Buffer.from(bytes), value:unknown=JSON.parse(canonical.toString('utf8'));
  const fields=['schemaVersion','attemptId','databaseSha256','accessFactsSha256','cutoffsSha256','stoppedSourceSha256'];
  if (!value || typeof value!=='object' || Object.keys(value).length!==fields.length ||
      !fields.every(k=>Object.hasOwn(value,k)) || !Buffer.from(JSON.stringify(value)+'\n').equals(canonical)) {
    throw new Error('INVALID_RECOVERY_AUTHORIZATION_PROOF');
  }
  const shape=value as Record<string,unknown>;
  const {schemaVersion,attemptId,databaseSha256,accessFactsSha256,cutoffsSha256,stoppedSourceSha256}=shape;
  if (schemaVersion!==1 || typeof attemptId!=='string' || !uuid.test(attemptId) ||
      typeof databaseSha256!=='string' || !sha256.test(databaseSha256) ||
      typeof accessFactsSha256!=='string' || !sha256.test(accessFactsSha256) ||
      typeof cutoffsSha256!=='string' || !sha256.test(cutoffsSha256) ||
      typeof stoppedSourceSha256!=='string' || !sha256.test(stoppedSourceSha256) || stoppedSourceSha256===databaseSha256) {
    throw new Error('INVALID_RECOVERY_AUTHORIZATION_PROOF');
  }
  return {attemptId,databaseSha256,accessFactsSha256,cutoffsSha256,stoppedSourceSha256};
}

// Offline on an isolated file only. The caller pins the two physical database
// copies independently, and verifies their identities, before accepting the proof.
export function reconcileRecipientRecovery(db: Database, stoppedSource: Database, bytes: Uint8Array, trustedSha256: string,
  databaseSha256: string, stoppedSourceSha256: string) {
  const proof=readPinnedRecoveryAuthorization(bytes,trustedSha256);
  if (db===stoppedSource || db.name===stoppedSource.name || databaseSha256!==proof.databaseSha256 ||
      stoppedSourceSha256!==proof.stoppedSourceSha256) throw new Error('RECOVERY_DATABASE_BINDING_MISMATCH');
  return transaction(db,()=>{
    const rows=cutoffs(db), current=attempt(db);
    if (!rows.length || current?.attempt_id!==proof.attemptId || cutoffHash(rows)!==proof.cutoffsSha256) {
      throw new Error('RECOVERY_ATTEMPT_MISMATCH');
    }
    if (current.proof_sha256) {
      if (current.proof_sha256!==trustedSha256 || current.cutoffs_sha256!==proof.cutoffsSha256) {
        throw new Error('RECOVERY_AUTHORIZATION_ALREADY_VERIFIED');
      }
      return {status:'already_verified',revokedSessions:0} as const;
    }
    const authorized=stoppedSource.transaction(()=>readAccessFacts(stoppedSource)).deferred();
    if (accessFactsHash(authorized)!==proof.accessFactsSha256) throw new Error('RECOVERY_AUTHORIZATION_FACTS_MISMATCH');
    restoreAccessFacts(db,authorized);
    if (recoveryAuthorizationFactsSha256(db)!==proof.accessFactsSha256) throw new Error('RECOVERY_ACCESS_SYNC_MISMATCH');
    const revokedSessions=db.prepare('UPDATE staff_sessions SET revoked_at=? WHERE revoked_at IS NULL').run(Date.now()).changes;
    db.prepare('UPDATE staff_accounts SET session_epoch=session_epoch+1').run();
    const sealed=db.prepare('UPDATE recipient_recovery_authorization SET proof_sha256=?,cutoffs_sha256=? WHERE attempt_id=? AND proof_sha256 IS NULL')
      .run(trustedSha256,proof.cutoffsSha256,current.attempt_id);
    if (sealed.changes!==1) throw new Error('RECOVERY_ATTEMPT_CHANGED');
    return {status:'verified',revokedSessions} as const;
  });
}
