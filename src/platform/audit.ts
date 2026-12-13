import type { Database } from 'better-sqlite3';
import { transaction } from '../database/transaction.js';
import { CommandError } from './commands.js';
import type { CommandContext } from './commands.js';

export type AuditFact = Readonly<{
  sequence: number; command_id: string; object_id: string; type: string; actor_id: string;
  from_version: number; to_version: number; occurred_at: string; correlation_id: string; reason: string | null;
}>;
// Trusted server policy, re-evaluated on every read; ordinary write permission does not grant this right.
export type AuditReadPolicy = (db: Database, context: CommandContext, objectId: string) => { readHistory: boolean; readReason: boolean };

export function readCommandHistory(db: Database, actor: CommandContext, objectId: string, policy: AuditReadPolicy,
  page: Readonly<{ afterSequence: number; limit: number }> = { afterSequence: 0, limit: 50 }): AuditFact[] {
  if (!actor || ![actor.tenantId, actor.locationId, actor.actorId].every(value => typeof value === 'string' && value.trim().length > 0 && value.length <= 128)) throw new CommandError('AUTHENTICATION_REQUIRED');
  if (typeof objectId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(objectId) ||
      !page || !Number.isSafeInteger(page.afterSequence) || page.afterSequence < 0 || !Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 100) throw new CommandError('VALIDATION_ERROR');
  if (typeof policy !== 'function' || ['AsyncFunction', 'AsyncGeneratorFunction'].includes(policy.constructor.name)) throw new CommandError('FORBIDDEN');
  const context = Object.freeze({ tenantId: actor.tenantId, locationId: actor.locationId, actorId: actor.actorId });
  const { afterSequence, limit } = page;
  try {
    // ponytail: reuse the writer lock for one policy+page snapshot; use read transactions if measured contention requires it.
    return transaction(db, () => {
      const access = policy(db, context, objectId);
      if (access !== null && (typeof access === 'object' || typeof access === 'function') && 'then' in access) {
        void Promise.resolve(access).catch(() => {});
        throw new CommandError('FORBIDDEN');
      }
      if (!access || typeof access !== 'object' || access.readHistory !== true) throw new CommandError('FORBIDDEN');
      return db.prepare<[number, string, string, string, number, number], AuditFact>(`SELECT sequence,command_id,object_id,type,actor_id,
        from_version,to_version,occurred_at,correlation_id,CASE WHEN ?=1 THEN reason ELSE NULL END AS reason
        FROM command_audit WHERE tenant_id=? AND location_id=? AND object_id=? AND sequence>?
        ORDER BY sequence LIMIT ?`).all(access.readReason === true ? 1 : 0, context.tenantId, context.locationId, objectId, afterSequence, limit);
    });
  } catch (error) {
    let forbidden = false;
    try { forbidden = error instanceof CommandError && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'FORBIDDEN'; }
    catch { /* A hostile exception descriptor must not escape the history boundary. */ }
    throw new CommandError(forbidden ? 'FORBIDDEN' : 'INTERNAL_ERROR');
  }
}
