import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { SessionStore } from '@fastify/session';
import type { Session } from 'fastify';
import { transaction } from '../database/transaction.js';
import { CommandError, executeCommand } from '../platform/commands.js';
import type { CommandDefinition } from '../platform/commands.js';
import type { VerifiedCredentials } from './auth.js';

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
type SessionRow = { tenant_id: string; account_id: string; issued_at: number; expires_at: number };
const liveSql = `SELECT s.tenant_id,s.account_id,s.issued_at,s.expires_at FROM staff_sessions s
  JOIN staff_accounts a ON a.tenant_id=s.tenant_id AND a.id=s.account_id
  WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND a.disabled=0 AND a.session_epoch=s.session_epoch`;
export type Principal = Readonly<{ tenantId: string; actorId: string }>;
export function readPrincipal(db: Database, sessionId: string, now = Date.now()): Principal | null {
  if (typeof sessionId !== 'string' || sessionId.length < 24 || sessionId.length > 256) return null;
  const row = db.prepare<[string, number], SessionRow>(liveSql).get(digest(sessionId), now);
  return row ? Object.freeze({ tenantId: row.tenant_id, actorId: row.account_id }) : null;
}

export function issueSession(db: Database, sessionId: string, verified: VerifiedCredentials, now = Date.now()): void {
  if (typeof sessionId !== 'string' || sessionId.length < 24 || sessionId.length > 256 || !verified) throw new CommandError('AUTHENTICATION_REQUIRED');
  transaction(db, () => {
    // Password verification ran outside the writer lock; disable/revoke/password changes win if committed first.
    const active = db.prepare('SELECT 1 FROM staff_accounts WHERE tenant_id=? AND id=? AND disabled=0 AND session_epoch=? AND password_hash=?')
      .get(verified.tenantId, verified.actorId, verified.epoch, verified.passwordHash);
    if (!active) throw new CommandError('AUTHENTICATION_REQUIRED');
    db.prepare('DELETE FROM staff_sessions WHERE expires_at<=?').run(now);
    db.prepare('INSERT INTO staff_sessions (token_hash,tenant_id,account_id,session_epoch,issued_at,expires_at) VALUES (?,?,?,?,?,?)')
      .run(digest(sessionId), verified.tenantId, verified.actorId, verified.epoch, now, now + SESSION_TTL_MS);
  });
}

export function revokeAllSessions(db: Database, tenantId: string, actorId: string, authenticatedSessionId?: string): void {
  transaction(db, () => {
    if (authenticatedSessionId !== undefined) {
      const live = readPrincipal(db, authenticatedSessionId);
      if (!live || live.tenantId !== tenantId || live.actorId !== actorId) throw new CommandError('AUTHENTICATION_REQUIRED');
    }
    const updated = db.prepare('UPDATE staff_accounts SET session_epoch=session_epoch+1 WHERE tenant_id=? AND id=?').run(tenantId, actorId);
    if (updated.changes !== 1) throw new CommandError('NOT_FOUND');
    db.prepare('UPDATE staff_sessions SET revoked_at=coalesce(revoked_at,?) WHERE tenant_id=? AND account_id=?').run(Date.now(), tenantId, actorId);
  });
}

// No generic session JSON, credentials, roles or raw bearer token in SQLite. Only issueSession INSERTs.
// The plugin may call set again from a stale response: update/no-op-only lifecycle cannot resurrect it.
export class SqliteSessionStore implements SessionStore {
  constructor(private readonly db: Database) {}
  get(sessionId: string, callback: (error: Error | null, session?: Session | null) => void): void {
    try {
      const row = this.db.prepare<[string, number], SessionRow>(liveSql).get(digest(sessionId), Date.now());
      callback(null, row ? { authenticated: true, cookie: { expires: new Date(row.expires_at), originalExpires: new Date(row.expires_at) } } as unknown as Session : null);
    } catch { callback(new Error('SESSION_STORE_UNAVAILABLE')); }
  }
  set(_sessionId: string, _session: Session, callback: (error?: Error) => void): void {
    // Immutable, fixed-expiry session facts are already committed by issueSession. Never upsert or extend.
    callback();
  }
  destroy(sessionId: string, callback: (error?: Error) => void): void {
    try {
      this.db.prepare('UPDATE staff_sessions SET revoked_at=coalesce(revoked_at,?) WHERE token_hash=?').run(Date.now(), digest(sessionId));
      callback();
    } catch { callback(new Error('SESSION_STORE_UNAVAILABLE')); }
  }
}

// locationId is a selection, NOT permission. The supplied domain definition must still authorize it.
// HTTP callers take sessionId from the library-managed cookie, never from a request body/actor header.
export function executeSessionCommand(db: Database, sessionId: string, locationId: string, input: unknown, definition: CommandDefinition,
  options: Parameters<typeof executeCommand>[4] = {}) {
  // Preserve executeCommand's original callback guard: the wrapper must not disguise an async authorizer.
  if (typeof definition?.authorize !== 'function' || ['AsyncFunction', 'AsyncGeneratorFunction'].includes(definition.authorize.constructor.name)) {
    throw new CommandError('INTERNAL_ERROR');
  }
  const principal = readPrincipal(db, sessionId);
  if (!principal) throw new CommandError('AUTHENTICATION_REQUIRED');
  return executeCommand(db, { ...principal, locationId }, input, { ...definition,
    authorize(connection, context, command) {
      const live = readPrincipal(connection, sessionId);
      if (!live || live.actorId !== context.actorId || live.tenantId !== context.tenantId) throw new CommandError('AUTHENTICATION_REQUIRED');
      return definition.authorize(connection, context, command);
    },
  }, options);
}
