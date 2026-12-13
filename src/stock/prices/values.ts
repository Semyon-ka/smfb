import type { Database } from 'better-sqlite3';

type Initial = { tenant_id: string; id: string; retail_price_minor: string; purchase_price_minor: string | null };
// Initial lot facts stay immutable. Each independent field takes its latest explicit revision;
// a purchase revision to null means unknown, never fallback to the original known purchase price.
export function lotPrices(db: Database, row: Initial, atVersion=Number.MAX_SAFE_INTEGER) {
  const revisions = db.prepare<[string,string,number,number], { field: 'retail' | 'purchase'; lot_version: number; new_price_minor: string | null }>(
    `SELECT field,lot_version,new_price_minor FROM stock_price_revisions r WHERE tenant_id=? AND lot_id=? AND lot_version<=?
     AND NOT EXISTS(SELECT 1 FROM stock_price_revisions newer WHERE newer.tenant_id=r.tenant_id AND newer.lot_id=r.lot_id
       AND newer.field=r.field AND newer.lot_version>r.lot_version AND newer.lot_version<=?)`).all(row.tenant_id, row.id,atVersion,atVersion);
  const retail = revisions.find(item => item.field === 'retail'), purchase = revisions.find(item => item.field === 'purchase');
  return { retailPriceMinor: retail ? retail.new_price_minor! : row.retail_price_minor, retailPriceVersion: retail?.lot_version ?? 1,
    purchasePriceMinor: purchase ? purchase.new_price_minor : row.purchase_price_minor, purchasePriceVersion: purchase?.lot_version ?? 1 };
}
