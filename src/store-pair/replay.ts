import type { Database } from 'better-sqlite3';
import type { ServiceProof } from './service-proof.js';

export function quarantineRestoredStorePair(db: Database): void {
  db.exec('INSERT INTO store_pair_restore_quarantine VALUES (1) ON CONFLICT DO NOTHING');
}

export function assertStorePairAvailable(db: Database): void {
  if (db.prepare('SELECT 1 FROM store_pair_restore_quarantine WHERE singleton=1').get()) {
    throw new Error('STORE_PAIR_AUTHORITY_UNAVAILABLE');
  }
}

/** Burn the authenticated transport proof before any business write.
 * Business retries use a fresh proof and the same requestId, even after a crash.
 */
export function consumeStoreServiceProof(db: Database, proof: ServiceProof): boolean {
  if (db.inTransaction) throw new Error('STORE_PROOF_REQUIRES_AUTOCOMMIT');
  const inserted = db.prepare(`INSERT INTO store_pair_service_proofs (issuer,jti)
    SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM store_pair_restore_quarantine WHERE singleton=1)
    ON CONFLICT (issuer,jti) DO NOTHING`).run(proof.issuer, proof.jti).changes === 1;
  if (!inserted) assertStorePairAvailable(db);
  return inserted;
}
