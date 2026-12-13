import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { transaction } from '../database/transaction.js';
import { CommandError } from '../platform/commands.js';

// OWASP scrypt profile: N=2^15,r=8,p=3. Async standard-library KDF, at most two per process.
const kdfOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 } as const;
let activeKdfs = 0;
async function derive(password: string, salt: string): Promise<Buffer> {
  if (activeKdfs >= 2) throw new AuthBusyError();
  activeKdfs++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, Buffer.from(salt, 'hex'), 64, kdfOptions, (error, key) => error ? reject(error) : resolve(key));
    });
  } finally { activeKdfs--; }
}
export class AuthBusyError extends Error {
  constructor() { super('LOGIN_TEMPORARILY_LIMITED'); }
}
export function normalizeLogin(login: string): string { return login.trim().toLowerCase(); }
const validLogin = (login: string) => /^[a-z0-9][a-z0-9._-]{2,63}$/.test(login);
type AccountRow = { id: string; tenant_id: string; password_hash: string; disabled: number; session_epoch: number };
export type VerifiedCredentials = Readonly<{ actorId: string; tenantId: string; epoch: number; passwordHash: string }>;

export function validAccountCredentials(login: string, password: string): boolean {
  return validLogin(login) && password.length >= 15 && password.length <= 128;
}
type PreparedAccount = Readonly<{ login: string; passwordHash: string }>;
export async function prepareAccountCredentials(login: string, password: string): Promise<PreparedAccount> {
  if (!validAccountCredentials(login, password)) throw new Error('INVALID_ACCOUNT_INPUT');
  const salt = randomBytes(16).toString('hex'), key = await derive(password, salt);
  return Object.freeze({ login, passwordHash: `scrypt-v1:${salt}:${key.toString('hex')}` });
}

// Persistence primitives for trusted provisioning or an already authorized administrative command.
export function insertPreparedAccount(db: Database, tenantId: string, actorId: string, account: PreparedAccount): void {
  if (!db.inTransaction) throw new CommandError('INTERNAL_ERROR');
  db.prepare('INSERT INTO staff_accounts (tenant_id,id,login,password_hash,created_at) VALUES (?,?,?,?,?)')
    .run(tenantId, actorId, account.login, account.passwordHash, Date.now());
}
export async function createAccount(db: Database, input: Readonly<{ tenantId: string; login: string; password: string }>) {
  if (!input.tenantId.trim()) throw new Error('INVALID_ACCOUNT_INPUT');
  const account = await prepareAccountCredentials(normalizeLogin(input.login), input.password), actorId = randomUUID();
  transaction(db, () => insertPreparedAccount(db, input.tenantId, actorId, account));
  return Object.freeze({ actorId, tenantId: input.tenantId });
}

export async function verifyCredentials(db: Database, tenantId: string, rawLogin: string, password: string): Promise<VerifiedCredentials | null> {
  if (typeof rawLogin !== 'string' || typeof password !== 'string' || rawLogin.length > 128 || password.length > 128) return null;
  const login = normalizeLogin(rawLogin);
  const row = validLogin(login) ? db.prepare<[string, string], AccountRow>('SELECT id,tenant_id,password_hash,disabled,session_epoch FROM staff_accounts WHERE tenant_id=? AND login=?').get(tenantId, login) : undefined;
  const parts = row?.password_hash.match(/^scrypt-v1:([0-9a-f]{32}):([0-9a-f]{128})$/);
  // Unknown/disabled accounts do the same bounded expensive work and produce the same public error.
  const key = await derive(password, parts?.[1] ?? '0'.repeat(32));
  const matches = timingSafeEqual(key, Buffer.from(parts?.[2] ?? '0'.repeat(128), 'hex'));
  if (!row || !parts || !matches || row.disabled) return null;
  return Object.freeze({ actorId: row.id, tenantId: row.tenant_id, epoch: row.session_epoch, passwordHash: row.password_hash });
}

export function setAccountDisabledInWriter(db: Database, tenantId: string, actorId: string, disabled: boolean): void {
  if (!db.inTransaction) throw new CommandError('INTERNAL_ERROR');
  if (typeof disabled !== 'boolean') throw new Error('INVALID_ACCOUNT_INPUT');
  const updated = db.prepare('UPDATE staff_accounts SET disabled=?,session_epoch=session_epoch+1 WHERE tenant_id=? AND id=?').run(disabled ? 1 : 0, tenantId, actorId);
  if (updated.changes !== 1) throw new CommandError('NOT_FOUND');
  db.prepare('UPDATE staff_sessions SET revoked_at=coalesce(revoked_at,?) WHERE tenant_id=? AND account_id=?').run(Date.now(), tenantId, actorId);
}
export function setAccountDisabled(db: Database, tenantId: string, actorId: string, disabled: boolean): void {
  if (typeof disabled !== 'boolean') throw new Error('INVALID_ACCOUNT_INPUT');
  transaction(db, () => setAccountDisabledInWriter(db, tenantId, actorId, disabled));
}

export const LIMIT_WINDOW_MS = 15 * 60 * 1000;
export function reserveLoginAttempt(db: Database, input: Readonly<{ tenantId: string; login: string; ip: string }>, now = Date.now()): boolean {
  // Reservations are committed BEFORE awaiting the KDF; parallel processes cannot each consume the last slot.
  // Account + tenant-wide ceilings also bound IPv6 rotation and random-login spraying, independent of cookies.
  const buckets = [
    { parts: ['tenant', input.tenantId], max: 120 },
    { parts: ['ip', input.tenantId, input.ip], max: 30 },
    { parts: ['account', input.tenantId, normalizeLogin(input.login)], max: 5 },
  ].map(item => ({ key: createHash('sha256').update(JSON.stringify(item.parts)).digest('hex'), max: item.max }));
  return transaction(db, () => {
    db.prepare('DELETE FROM login_limits WHERE expires_at<=?').run(now);
    const read = db.prepare<[string], { attempts: number }>('SELECT attempts FROM login_limits WHERE key_hash=?');
    if (buckets.some(bucket => (read.get(bucket.key)?.attempts ?? 0) >= bucket.max)) return false;
    const reserve = db.prepare('INSERT INTO login_limits VALUES (?,1,?) ON CONFLICT(key_hash) DO UPDATE SET attempts=attempts+1');
    for (const bucket of buckets) reserve.run(bucket.key, now + LIMIT_WINDOW_MS);
    return true;
  });
}
