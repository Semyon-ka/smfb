import { exact, isUuid, record } from '../stock/schema.js';

type Offer = Readonly<{ offerKind: 'catalog_variant' | 'ready_instance'; offerId: string; variantId: string | null }>;
type EstimateLine = Offer & Readonly<{ lineId: string; quantity: number }>;
export type PickupEstimate = Readonly<{ requestId: string; requestRevision: number; lines: readonly EstimateLine[] }>;
export type QuoteScope = Readonly<{ tenantId: string; storefrontId: string }>;
// The SMFB-owned resolver maps the exact Store tuple to a live, scoped SMFB price.
export type QuotePriceSource = (scope: QuoteScope, offer: Offer) => string | null;
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const MAX_MINOR = 9223372036854775807n;

export class StoreQuoteError extends Error {
  constructor(readonly code: 'INVALID_ENVELOPE' | 'UNSUPPORTED_ESTIMATE_SCOPE' | 'OFFER_UNAVAILABLE' | 'AUTHORITY_UNAVAILABLE') {
    super(code);
  }
}
const invalid = (): never => { throw new StoreQuoteError('INVALID_ENVELOPE'); };
const unsupported = (): never => { throw new StoreQuoteError('UNSUPPORTED_ESTIMATE_SCOPE'); };

export function readPickupEstimate(input: unknown): PickupEstimate {
  if (!exact(input, ['schemaVersion', 'requestId', 'estimate']) || input.schemaVersion !== 1 || !isUuid(input.requestId)) return invalid();
  const value = input.estimate;
  if (!exact(value, ['requestRevision', 'lines', 'fulfillment', 'supplements']) || !positive(value.requestRevision)
    || !Array.isArray(value.lines) || value.lines.length === 0
    || !record(value.fulfillment) || typeof value.fulfillment.mode !== 'string' || !Array.isArray(value.supplements)) return invalid();
  if (value.fulfillment.mode !== 'pickup' || !exact(value.fulfillment, ['mode']) || value.supplements.length) return unsupported();
  const seen = new Set<string>();
  const readyIds = new Set<string>();
  const lines = value.lines.map((line: unknown): EstimateLine => {
    if (!exact(line, ['lineId', 'offerKind', 'offerId', 'variantId', 'quantity']) || !id(line.lineId) || seen.has(line.lineId)
      || !id(line.offerId) || !positive(line.quantity) || typeof line.offerKind !== 'string') return invalid();
    if (line.offerKind !== 'catalog_variant' && line.offerKind !== 'ready_instance') return unsupported();
    if (line.offerKind === 'catalog_variant' ? !id(line.variantId) : line.variantId !== null || line.quantity !== 1 || readyIds.has(line.offerId)) return invalid();
    seen.add(line.lineId);
    if (line.offerKind === 'ready_instance') readyIds.add(line.offerId);
    return { lineId: line.lineId, offerKind: line.offerKind, offerId: line.offerId, variantId: line.variantId as string | null, quantity: line.quantity };
  });
  return { requestId: input.requestId, requestRevision: value.requestRevision, lines };
}

export function pricePickupEstimate(estimate: PickupEstimate, scope: QuoteScope, resolve: QuotePriceSource) {
  let total = 0n;
  const lines = estimate.lines.map(line => {
    const unitMinor = resolve(scope, { offerKind: line.offerKind, offerId: line.offerId, variantId: line.variantId });
    if (unitMinor === null) throw new StoreQuoteError('OFFER_UNAVAILABLE');
    if (typeof unitMinor !== 'string' || !/^(?:0|[1-9][0-9]{0,18})$/.test(unitMinor) || BigInt(unitMinor) > MAX_MINOR) {
      throw new StoreQuoteError('AUTHORITY_UNAVAILABLE');
    }
    const lineTotal = BigInt(unitMinor) * BigInt(line.quantity);
    total += lineTotal;
    if (total > MAX_MINOR) return unsupported();
    return { ...line, unitMinor, totalMinor: lineTotal.toString() };
  });
  return { lines, totalMinor: total.toString(), currency: 'RUB' as const };
}
