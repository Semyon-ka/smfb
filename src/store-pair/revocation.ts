import type { Database } from 'better-sqlite3';
import { transaction } from '../database/transaction.js';
import { assertStorePairAvailable } from './replay.js';
import type { ServiceProof } from './service-proof.js';

export type Revocation = Readonly<{ revocationId: string; sessionId: string; epoch: 1 }>;
type Session = Readonly<{ tenantId: string; storefrontId: string; sessionId: string; epoch: number }>;

/** Call inside the same writer transaction as the protected effect or receipt lookup. */
export function isStoreSessionRevoked(db: Database, session: Session): boolean {
  if (!db.inTransaction) throw new Error('STORE_SESSION_REQUIRES_TRANSACTION');
  assertStorePairAvailable(db);
  return !!db.prepare(`SELECT 1 FROM store_pair_revocations
    WHERE tenant_id=? AND storefront_id=? AND session_id=? AND epoch=? LIMIT 1`)
    .get(session.tenantId, session.storefrontId, session.sessionId, session.epoch);
}

export function revokeStoreSession(db: Database, service: ServiceProof, input: Revocation): 200 | 201 | 409 {
  return transaction(db, () => {
    assertStorePairAvailable(db);
    const old = db.prepare<[string], { tenant_id: string; storefront_id: string; issuer: string; session_id: string; epoch: number }>(
      'SELECT tenant_id,storefront_id,issuer,session_id,epoch FROM store_pair_revocations WHERE revocation_id=?'
    ).get(input.revocationId);
    if (old) return old.tenant_id === service.tenantId && old.storefront_id === service.storefrontId
      && old.issuer === service.issuer && old.session_id === input.sessionId && old.epoch === input.epoch ? 200 : 409;
    db.prepare('INSERT INTO store_pair_revocations (revocation_id,tenant_id,storefront_id,issuer,session_id,epoch) VALUES (?,?,?,?,?,?)')
      .run(input.revocationId, service.tenantId, service.storefrontId, service.issuer, input.sessionId, input.epoch);
    return 201;
  });
}
