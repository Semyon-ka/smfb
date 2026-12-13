import { orderDiscount, parseMinorUnits, pricedTotal, sqliteInteger } from '../../contracts/values.mjs';
import { exact, isUuid } from '../../customers/schema.js';

type PostcardSnapshot = Readonly<{ text: string; withoutText: boolean; quantity: string; unitPriceMinor: string; totalMinor: string }>;
type LineSnapshot = Readonly<{ lineId: string; priceId: string; priceVersion: number; quantity: string;
  unitPriceMinor: string; goodsMinor: string; postcard: PostcardSnapshot | null }>;
export type PriceSnapshot = Readonly<{ schemaVersion: 1; settingsVersion: number; lines: readonly LineSnapshot[];
  discountPercent: number; goodsBeforeDiscountMinor: string; goodsAfterDiscountMinor: string; discountMinor: string;
  postcardsMinor: string; deliveryMinor: string | null; knownTotalMinor: string; totalMinor: string | null }>;

const version = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const identity = (value: unknown): value is string => typeof value === 'string' && value.length === 36 && isUuid(value);
function invalid(): never { throw new Error('INVALID_PRICING_INPUT'); }
function minor(value: unknown): bigint {
  // Bound the parser before BigInt, not just its eventual SQL64 result.
  if (typeof value !== 'string' || value.length > 19) invalid();
  return parseMinorUnits(value);
}
function postcard(value: unknown, count: bigint, price: bigint): PostcardSnapshot | null {
  if (value === null) return null;
  if (!exact(value, ['text', 'withoutText']) || typeof value.text !== 'string' || typeof value.withoutText !== 'boolean' ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value.text) ||
      (value.withoutText ? value.text !== '' : value.text.trim().length === 0)) invalid();
  return Object.freeze({ text: value.text, withoutText: value.withoutText, quantity: count.toString(),
    unitPriceMinor: price.toString(), totalMinor: sqliteInteger(price * count).toString() });
}

// Internal calculation ONLY: prices/versions/settings must be resolved by a server command,
// never passed through from a browser. This is not an API, a durable receipt, live authorization,
// discount-confirmation UI, or finalization. The future producer must check those in its transaction.
// Each line is an eligible bouquet at its current (possibly already marked-down) selling price.
// This kernel does not infer composition, repeat a markdown or allocate discount among lines.
export function calculateOrderPrice(input: unknown): PriceSnapshot {
  if (!exact(input, ['settingsVersion', 'postcardPriceMinor', 'enabledDiscountPercentages', 'lines', 'deliveryMinor', 'discount']) ||
      !version(input.settingsVersion) || !Array.isArray(input.enabledDiscountPercentages) || !Array.isArray(input.lines)) invalid();
  const enabled = input.enabledDiscountPercentages;
  for (const option of enabled) if (typeof option !== 'number' || ![5, 10, 15, 20].includes(option)) invalid();
  if (new Set(enabled).size !== enabled.length) invalid();
  let percent = 0;
  if (input.discount !== null) {
    if (!exact(input.discount, ['percent', 'confirmed']) || input.discount.confirmed !== true ||
        typeof input.discount.percent !== 'number' || !Number.isSafeInteger(input.discount.percent)) invalid();
    percent = input.discount.percent;
  }
  const discount = orderDiscount(BigInt(percent));
  if (percent !== 0 && !enabled.includes(percent)) invalid();
  const cardPrice = minor(input.postcardPriceMinor);
  const delivery = input.deliveryMinor === null ? null : minor(input.deliveryMinor);
  let goods = 0n, cards = 0n;
  const ids = new Set<string>();
  const lines = Array.from(input.lines, (value: unknown): LineSnapshot => {
    if (!exact(value, ['lineId', 'priceId', 'priceVersion', 'quantity', 'unitPriceMinor', 'postcard']) ||
        !identity(value.lineId) || !identity(value.priceId) || !version(value.priceVersion) || ids.has(value.lineId)) invalid();
    ids.add(value.lineId);
    const count = minor(value.quantity), unitPrice = minor(value.unitPriceMinor);
    if (count === 0n) invalid();
    const lineGoods = sqliteInteger(unitPrice * count), selectedCard = postcard(value.postcard, count, cardPrice);
    goods = sqliteInteger(goods + lineGoods);
    cards = sqliteInteger(cards + (selectedCard === null ? 0n : minor(selectedCard.totalMinor)));
    return Object.freeze({ lineId: value.lineId, priceId: value.priceId, priceVersion: value.priceVersion,
      quantity: count.toString(), unitPriceMinor: unitPrice.toString(), goodsMinor: lineGoods.toString(), postcard: selectedCard });
  });
  const discountedGoods = sqliteInteger(pricedTotal(goods, 0n, 0n, discount));
  const knownTotal = sqliteInteger(discountedGoods + cards + (delivery ?? 0n));
  return Object.freeze({ schemaVersion: 1, settingsVersion: input.settingsVersion, lines: Object.freeze(lines), discountPercent: percent,
    goodsBeforeDiscountMinor: goods.toString(), goodsAfterDiscountMinor: discountedGoods.toString(), discountMinor: (goods - discountedGoods).toString(),
    postcardsMinor: cards.toString(), deliveryMinor: delivery?.toString() ?? null, knownTotalMinor: knownTotal.toString(),
    totalMinor: delivery === null ? null : knownTotal.toString() });
}
