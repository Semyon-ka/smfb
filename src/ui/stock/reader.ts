import { isUuid, money, record, timestamp } from '../../stock/schema.js';

export type Lot = Readonly<{ id: string; version: number; receivedAt: string; quantityBasis: 'counted' | 'estimated'; retailPriceMinor: string; purchasePriceMinor?: string | null; balances: Readonly<Record<'free' | 'assembly' | 'reserved' | 'transit', number>> }>;
export type Page = Readonly<{ lots: readonly Lot[]; hasMore: boolean; quantityStatus: 'ledger' | 'untracked' | 'awaiting_opening'; openingConfirmedZero?: true }>;
const invalid = (): never => { throw Error('invalid_response'); };
export function readLots(value: unknown, productId: string, locationId: string, after: string, canPurchase: boolean): Page {
  if (!record(value) || !record(value.product) || value.product.id !== productId || !Array.isArray(value.lots) || value.lots.length > 100 || typeof value.hasMore !== 'boolean' || (value.quantityStatus !== 'ledger' && value.quantityStatus !== 'untracked' && value.quantityStatus !== 'awaiting_opening')) return invalid();
  if ((value.quantityStatus === 'untracked' || value.quantityStatus === 'awaiting_opening') && (value.lots.length !== 0 || value.hasMore || value.balances !== null || Object.hasOwn(value, 'openingConfirmedZero'))) return invalid();
  if (value.quantityStatus === 'awaiting_opening' && after !== '') return invalid();
  if (Object.hasOwn(value, 'openingConfirmedZero') && (value.openingConfirmedZero !== true || value.quantityStatus !== 'ledger' || value.lots.length !== 0 || value.hasMore || after !== '')) return invalid();
  let previous = after;
  const lots = value.lots.map(raw => {
    if (!record(raw) || !isUuid(raw.id) || raw.id <= previous || raw.productId !== productId || raw.locationId !== locationId || !Number.isSafeInteger(raw.version) || (raw.version as number) < 1 || !timestamp(raw.receivedAt) || (raw.quantityBasis !== 'counted' && raw.quantityBasis !== 'estimated') || !money(raw.retailPriceMinor) || !record(raw.balances)) return invalid();
    previous = raw.id;
    const b = raw.balances;
    if (!['free','assembly','reserved','transit'].every(k => Number.isSafeInteger(b[k]) && (b[k] as number) >= 0)) return invalid();
    const hasPurchase = Object.hasOwn(raw, 'purchasePriceMinor');
    if (hasPurchase && (!canPurchase || (raw.purchasePriceMinor !== null && !money(raw.purchasePriceMinor)))) return invalid();
    return Object.freeze({ id: raw.id, version: raw.version as number, receivedAt: raw.receivedAt as string, quantityBasis: raw.quantityBasis, retailPriceMinor: raw.retailPriceMinor as string, ...(hasPurchase ? { purchasePriceMinor: raw.purchasePriceMinor as string | null } : {}), balances: Object.freeze({ free: b.free as number, assembly: b.assembly as number, reserved: b.reserved as number, transit: b.transit as number }) });
  });
  if (value.hasMore && lots.length === 0) return invalid();
  return Object.freeze({ lots: Object.freeze(lots), hasMore: value.hasMore, quantityStatus: value.quantityStatus, ...(value.openingConfirmedZero === true ? { openingConfirmedZero: true as const } : {}) });
}
