import { money } from '../stock/schema.js';

type VariantKey = Readonly<{
  tenantId: string;
  locationId: string;
  cardId: string;
  variantId: string;
}>;

type VariantPrice = Readonly<VariantKey & {
  sizeLabel: string;
  archived: boolean;
  priceVersion: number;
  unitPriceMinor: string;
}>;

export type ReadVariantPrice = (key: VariantKey) => VariantPrice | null;

// The server supplies the authorized shop scope and a single current catalog read.
// Keep the returned values with the order line when its price is agreed.
export function snapshotVariantPrice(read: ReadVariantPrice, key: VariantKey) {
  const { tenantId, locationId, cardId, variantId } = key;
  const variant = read({ tenantId, locationId, cardId, variantId });
  if (!variant || variant.tenantId !== tenantId || variant.locationId !== locationId ||
      variant.cardId !== cardId || variant.variantId !== variantId || variant.archived !== false ||
      !Number.isSafeInteger(variant.priceVersion) || variant.priceVersion < 1 ||
      !money(variant.unitPriceMinor)) return null;

  return Object.freeze({
    cardId,
    variantId,
    sizeLabel: variant.sizeLabel,
    priceVersion: variant.priceVersion,
    unitPriceMinor: variant.unitPriceMinor,
  });
}
