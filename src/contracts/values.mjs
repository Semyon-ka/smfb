// Integer minor units across API/DB; decimal strings at JSON boundaries.
export function rublesToMinorUnits(decimal) {
  if (typeof decimal !== 'string' || !/^(0|[1-9]\d*)(\.\d{1,2})?$/.test(decimal)) throw new Error('INVALID_MONEY');
  const [whole, fraction = ''] = decimal.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}

export function parseMinorUnits(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) throw new Error('INVALID_MINOR_UNITS');
  return sqliteInteger(BigInt(value));
}

export function orderDiscount(value) {
  if (![0n, 5n, 10n, 15n, 20n].includes(value)) throw new Error('UNSUPPORTED_ORDER_DISCOUNT');
  return value;
}

export function roundRatio(amount, numerator, denominator) {
  if ([amount, numerator, denominator].some((v) => typeof v !== 'bigint') || amount < 0n || numerator < 0n || denominator <= 0n) throw new Error('INVALID_RATIO');
  // Half-up for non-negative retail totals; reversals refer to the original amount.
  return (amount * numerator * 2n + denominator) / (2n * denominator);
}

export function pricedTotal(goods, postcard, delivery, discountPercent = 0n) {
  if ([goods, postcard, delivery, discountPercent].some((v) => typeof v !== 'bigint' || v < 0n) || discountPercent > 100n) throw new Error('INVALID_TOTAL');
  return roundRatio(goods, 100n - discountPercent, 100n) + postcard + delivery;
}

export function quantity(value, scale = 1n) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value) || typeof scale !== 'bigint' || scale <= 0n) throw new Error('INVALID_QUANTITY');
  return { units: BigInt(value), scale };
}

export function sqliteInteger(value) {
  if (typeof value !== 'bigint' || value < -9223372036854775808n || value > 9223372036854775807n) throw new Error('INTEGER_OUT_OF_RANGE');
  return value;
}
