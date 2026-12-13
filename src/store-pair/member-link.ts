import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { transaction } from '../database/transaction.js';
import { isStoreSessionRevoked } from './revocation.js';
import type { verifyStoreCustomerProof } from './service-proof.js';

type Customer = ReturnType<typeof verifyStoreCustomerProof>;
type Invite = { member_id: string; expires_at_ms: number };
type Link = { tenant_id: string; customer_issuer: string; customer_subject: string; member_id: string; receipt_id: string };

export function redeemStoreMemberInvite(db: Database, customer: Customer, proof: string, clock = Date.now) {
  const digest = createHash('sha256').update(proof).digest('hex');
  return transaction(db, () => {
    if (isStoreSessionRevoked(db, customer)) return { status: 401 } as const;
    const invite = db.prepare<[string, string, string, string, string], Invite>(`
      SELECT i.member_id,i.expires_at_ms FROM store_pair_member_invites i
      JOIN store_pair_members m ON m.tenant_id=i.tenant_id AND m.member_id=i.member_id
      WHERE i.proof_sha256=? AND i.tenant_id=? AND i.storefront_id=? AND i.customer_issuer=? AND i.customer_subject=? AND m.enabled=1
    `).get(digest, customer.tenantId, customer.storefrontId, customer.issuer, customer.subject);
    if (!invite) return { status: 404 } as const;
    const memberId = invite.member_id;
    const link = db.prepare<[string], Link>(
      'SELECT tenant_id,customer_issuer,customer_subject,member_id,receipt_id FROM store_pair_member_links WHERE proof_sha256=?').get(digest);
    if (link) return link.tenant_id === customer.tenantId && link.customer_issuer === customer.issuer
      && link.customer_subject === customer.subject && link.member_id === memberId
      ? { status: 200, receipt: { schemaVersion: 1, receiptId: link.receipt_id, memberId } } as const
      : { status: 404 } as const;
    if (clock() >= invite.expires_at_ms) return { status: 404 } as const;
    const receiptId = randomUUID();
    const result = db.prepare(`INSERT INTO store_pair_member_links
      (tenant_id,customer_issuer,customer_subject,member_id,proof_sha256,receipt_id)
      VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(customer.tenantId, customer.issuer, customer.subject, memberId, digest, receiptId);
    if (result.changes !== 1) return { status: 404 } as const;
    return { status: 201, receipt: { schemaVersion: 1, receiptId, memberId } } as const;
  });
}
