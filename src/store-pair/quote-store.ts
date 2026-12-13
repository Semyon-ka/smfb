import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { transaction } from '../database/transaction.js';
import { pricePickupEstimate } from './quote.js';
import type { PickupEstimate, QuotePriceSource, QuoteScope } from './quote.js';
import { isStoreSessionRevoked } from './revocation.js';
import type { verifyStoreCustomerProof } from './service-proof.js';

type Customer = ReturnType<typeof verifyStoreCustomerProof>;
type Quote = ReturnType<typeof pricePickupEstimate> & Readonly<{
  schemaVersion: 1; requestId: string; quoteRef: string; quoteVersion: number; expiresAt: string; consentVersion: string;
}>;
type Row = { issuer: string; subject: string; intent_sha256: string; quote_json: string };

// RFC 8785 on this validated wire shape: ASCII keys/IDs and safe integer numbers only.
function quoteCommandJson(estimate: PickupEstimate): string {
  return JSON.stringify({
    estimate: { fulfillment: { mode: 'pickup' }, lines: estimate.lines.map(line => ({
      lineId: line.lineId, offerId: line.offerId, offerKind: line.offerKind, quantity: line.quantity, variantId: line.variantId,
    })), requestRevision: estimate.requestRevision, supplements: [] },
    requestId: estimate.requestId, schemaVersion: 1,
  });
}

export function createStoreQuote(db: Database, customer: Customer, estimate: PickupEstimate,
  source: QuotePriceSource, now: () => number = Date.now) {
  return transaction(db, () => {
    if (isStoreSessionRevoked(db, customer)) return { status: 401 } as const;
    const key = [customer.tenantId, customer.storefrontId, estimate.requestId] as const;
    const resolution = db.prepare<[string, string, string, string, string, string], { issuer: string; subject: string }>(
      'SELECT issuer,subject FROM store_pair_order_links WHERE tenant_id=? AND storefront_id=? AND request_id=? UNION ALL SELECT issuer,subject FROM store_pair_order_rejections WHERE tenant_id=? AND storefront_id=? AND request_id=?').get(...key,...key);
    if (resolution) return { status: resolution.issuer === customer.issuer && resolution.subject === customer.subject ? 409 : 404 } as const;
    const old = db.prepare<[string, string, string], Row>(`SELECT issuer,subject,intent_sha256,quote_json FROM store_pair_quotes
      WHERE tenant_id=? AND storefront_id=? AND request_id=?`).get(...key);
    if (old && (old.issuer !== customer.issuer || old.subject !== customer.subject)) return { status: 404 } as const;
    const intent = createHash('sha256').update(quoteCommandJson(estimate)).digest('hex');
    if (old && old.intent_sha256 !== intent) return { status: 409 } as const;
    const previous = old ? JSON.parse(old.quote_json) as Quote : undefined;
    const asOf = now();
    if (previous && asOf < Date.parse(previous.expiresAt)) return { status: 200, quote: previous } as const;
    const scope: QuoteScope = { tenantId: customer.tenantId, storefrontId: customer.storefrontId };
    const quote: Quote = { schemaVersion: 1, requestId: estimate.requestId, quoteRef: randomUUID(),
      quoteVersion: (previous?.quoteVersion ?? 0) + 1, expiresAt: new Date(asOf + 5 * 60_000).toISOString(),
      consentVersion: 'pickup-v1', ...pricePickupEstimate(estimate, scope, source) };
    db.prepare(`INSERT INTO store_pair_quotes (tenant_id,storefront_id,request_id,issuer,subject,intent_sha256,issued_at_ms,quote_json)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,storefront_id,request_id) DO UPDATE
      SET quote_json=excluded.quote_json,issued_at_ms=excluded.issued_at_ms`)
      .run(...key, customer.issuer, customer.subject, intent, asOf, JSON.stringify(quote));
    return { status: previous ? 200 : 201, quote } as const;
  });
}
