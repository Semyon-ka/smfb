import type { Database } from 'better-sqlite3';
import { readOrder } from './store.js';
import type { CommandContext, Json, Snapshot } from '../platform/commands.js';

/** Extend only the staff detail read. Stored consent and Store customer identifiers stay private. */
export function readOrderDetail(db: Database, context: CommandContext, id: string): Snapshot {
  return withStoreOrigin(db, context, id, readOrder(db, context, id));
}

/** Apply after the original read authorizes the order, inside the same session transaction. */
export function withStoreOrigin(db: Database, context: CommandContext, id: string, order: Snapshot): Snapshot {
  const row = db.prepare<[string, string], { quote_json: string }>(
    "SELECT quote_json FROM store_pair_order_links WHERE tenant_id=? AND business_order_id=? AND state='accepted'"
  ).get(context.tenantId, id);
  if (!row) return order;
  const quote = JSON.parse(row.quote_json) as {
    currency: 'RUB'; totalMinor: string;
    lines: Array<{ offerId: string; variantId: string | null; quantity: number; unitMinor: string; totalMinor: string }>;
  };
  const lines: Json[] = quote.lines.map(({ offerId, variantId, quantity, unitMinor, totalMinor }) =>
    ({ offerId, variantId, quantity, unitMinor, totalMinor }));
  return { version: order.version, data: { ...order.data, storeOrigin: {
    source: 'store', fulfillment: 'pickup', currency: quote.currency, totalMinor: quote.totalMinor, lines,
  } } };
}
