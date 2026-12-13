import type { Data, Json } from '../platform/commands.js';

// Only these server-understood options can be edited. Money is canonical decimal minor-unit text,
// never a floating price. Empty delivery tariffs mean unknown pricing, not free delivery.
export const cashCommentKinds = ['deposit', 'withdrawal', 'expense', 'discrepancy'] as const;
const reasonKinds = ['orderCancellation', 'stockWriteOff', 'recordCorrection'] as const;
const deliverySources = ['site', 'offline', 'messenger'] as const;
type DeliverySource = typeof deliverySources[number];
type AmountRule<Mode extends 'inherit' | 'disabled'> = { mode: Mode } | { mode: 'value'; minor: string };
type DeliveryThresholds<Mode extends 'inherit' | 'disabled'> = {
  minimum: AmountRule<Mode>;
  freeThreshold: AmountRule<Mode>;
};
type DeliveryRules = {
  common: DeliveryThresholds<'disabled'>;
  sources: Record<DeliverySource, DeliveryThresholds<'inherit' | 'disabled'>>;
  // These rules reference existing tariff rows. District admission is resolved separately.
  districts: {
    code: string;
    freeThresholdAllowed: boolean;
    sourceTariffs: Record<DeliverySource, AmountRule<'inherit'>>;
  }[];
};
export type SettingsConfiguration = {
  postcardPriceMinor: string;
  deliveryTariffs: { code: string; label: string; priceMinor: string }[];
  deliveryRules?: DeliveryRules;
  discountPercentages: number[];
  compositionRequired: boolean;
  cashCommentRequired: Record<typeof cashCommentKinds[number], boolean>;
  reasonSets: Record<typeof reasonKinds[number], { code: string; label: string; requiresComment: boolean }[]>;
};
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const shape = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => record(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value === value.trim() &&
  value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const code = (value: unknown) => typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(value);
function money(value: unknown): boolean {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
}
function list(value: unknown, keys: readonly string[], validate: (item: Record<string, unknown>) => boolean): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.length <= 30 && value.every(item => shape(item, keys) && code(item.code) && text(item.label, 120) && validate(item)) &&
    new Set(value.map(item => item.code)).size === value.length;
}
function amountRule(value: unknown, modes: readonly string[]): boolean {
  if (shape(value, ['mode', 'minor'])) return value.mode === 'value' && money(value.minor);
  return shape(value, ['mode']) && typeof value.mode === 'string' && modes.includes(value.mode);
}
function thresholds(value: unknown, modes: readonly string[]): boolean {
  return shape(value, ['minimum', 'freeThreshold']) &&
    amountRule(value.minimum, modes) && amountRule(value.freeThreshold, modes);
}
function validDeliveryRules(value: unknown, tariffs: readonly Record<string, unknown>[]): boolean {
  if (!shape(value, ['common', 'sources', 'districts']) || !thresholds(value.common, ['disabled']) ||
      !shape(value.sources, deliverySources) || !Object.values(value.sources).every(source => thresholds(source, ['inherit', 'disabled'])) ||
      !Array.isArray(value.districts) || value.districts.length > tariffs.length) return false;
  const districtCodes = new Set(tariffs.map(tariff => tariff.code));
  return value.districts.every(district =>
    shape(district, ['code', 'freeThresholdAllowed', 'sourceTariffs']) && districtCodes.delete(district.code) &&
    typeof district.freeThresholdAllowed === 'boolean' && shape(district.sourceTariffs, deliverySources) &&
    Object.values(district.sourceTariffs).every(tariff => amountRule(tariff, ['inherit'])));
}
const settingsKeys = ['postcardPriceMinor', 'deliveryTariffs', 'discountPercentages', 'compositionRequired', 'cashCommentRequired', 'reasonSets'];
export function validConfiguration(value: unknown): value is SettingsConfiguration {
  if (!shape(value, settingsKeys) && !shape(value, [...settingsKeys, 'deliveryRules'])) return false;
  if (!money(value.postcardPriceMinor) || !list(value.deliveryTariffs, ['code', 'label', 'priceMinor'], item => money(item.priceMinor)) ||
      !Array.isArray(value.discountPercentages) || value.discountPercentages.length > 4 ||
      !value.discountPercentages.every(item => [5, 10, 15, 20].includes(item)) ||
      new Set(value.discountPercentages).size !== value.discountPercentages.length || typeof value.compositionRequired !== 'boolean') return false;
  if (Object.hasOwn(value, 'deliveryRules') && !validDeliveryRules(value.deliveryRules, value.deliveryTariffs)) return false;
  if (!shape(value.cashCommentRequired, cashCommentKinds) || !Object.values(value.cashCommentRequired).every(item => typeof item === 'boolean') ||
      !shape(value.reasonSets, reasonKinds)) return false;
  for (const kind of reasonKinds) {
    const reasons = value.reasonSets[kind];
    if (!list(reasons, ['code', 'label', 'requiresComment'], item => typeof item.requiresComment === 'boolean') ||
        !reasons.some(item => item.code === 'other' && item.requiresComment === true)) return false;
  }
  return new TextEncoder().encode(JSON.stringify(value)).byteLength <= 12 * 1024;
}
export function validSettingsPayload(payload: Data): boolean {
  return shape(payload, ['configuration', 'reason']) && validConfiguration(payload.configuration) && text(payload.reason, 1000);
}
export function visibleExceptions(configuration: Data): Data {
  const comments = configuration.cashCommentRequired as Record<string, Json>;
  return { saleWithoutComposition: configuration.compositionRequired === false,
    optionalCashComments: cashCommentKinds.filter(kind => comments[kind] === false) };
}
