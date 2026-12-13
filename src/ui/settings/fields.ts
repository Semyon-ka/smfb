import { cashCommentKinds, validConfiguration, validSettingsPayload } from '../../settings/schema.js';
import type { SettingsConfiguration } from '../../settings/schema.js';

export const percentages = [5, 10, 15, 20] as const;
export const reasonKinds = ['orderCancellation', 'stockWriteOff', 'recordCorrection'] as const;
export type Choice = '' | 'true' | 'false';
type Tariff = { key: string; code: string; label: string; price: string };
type Reason = { key: string; code: string; label: string; comment: Choice };
export type SettingsFields = {
  postcardPrice: string; tariffs: Tariff[]; discounts: Record<typeof percentages[number], Choice>;
  deliveryRules?: NonNullable<SettingsConfiguration['deliveryRules']>;
  composition: Choice; cash: Record<typeof cashCommentKinds[number], Choice>;
  reasons: Record<typeof reasonKinds[number], Reason[]>; reason: string;
};
export const newTariff = (): Tariff => ({ key: crypto.randomUUID(), code: '', label: '', price: '' });
export const newReason = (): Reason => ({ key: crypto.randomUUID(), code: '', label: '', comment: '' });
const choice = (value: boolean): Choice => value ? 'true' : 'false';
const rubles = (minor: string) => `${BigInt(minor) / 100n},${String(BigInt(minor) % 100n).padStart(2, '0')}`;

// Incomplete input is deliberately distinct from the server configuration. No implicit zero,
// production policy defaults, persistence, commands or automatic replacement on incoming updates.
export function createSettingsFields(configuration: SettingsConfiguration | null): SettingsFields {
  if (configuration !== null && !validConfiguration(configuration)) throw new Error('INVALID_SETTINGS_CONFIGURATION');
  return {
    postcardPrice: configuration ? rubles(configuration.postcardPriceMinor) : '',
    ...(configuration?.deliveryRules ? { deliveryRules: structuredClone(configuration.deliveryRules) } : {}),
    tariffs: configuration?.deliveryTariffs.map(row => ({ key: crypto.randomUUID(), code: row.code, label: row.label, price: rubles(row.priceMinor) })) ?? [],
    discounts: Object.fromEntries(percentages.map(n => [n, configuration ? choice(configuration.discountPercentages.includes(n)) : ''])) as SettingsFields['discounts'],
    composition: configuration ? choice(configuration.compositionRequired) : '',
    cash: Object.fromEntries(cashCommentKinds.map(kind => [kind, configuration ? choice(configuration.cashCommentRequired[kind]) : ''])) as SettingsFields['cash'],
    reasons: Object.fromEntries(reasonKinds.map(kind => [kind, configuration ? configuration.reasonSets[kind].map(row =>
      ({ key: crypto.randomUUID(), code: row.code, label: row.label, comment: choice(row.requiresComment) })) :
      [{ key: crypto.randomUUID(), code: 'other', label: 'Другое', comment: 'true' }]])) as SettingsFields['reasons'],
    reason: '',
  };
}

export function parseRubles(input: string): string | null {
  if (!/^[0-9]{1,17}(?:[,.][0-9]{1,2})?$/.test(input)) return null;
  const [whole, fraction = ''] = input.replace(',', '.').split('.');
  const minor = BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0'));
  return minor <= 9223372036854775807n ? String(minor) : null;
}

export function validateSettingsFields(fields: SettingsFields) {
  const errors: Record<string, string> = {};
  const money = (key: string, value: string) => {
    const parsed = parseRubles(value);
    if (parsed === null) errors[key] = 'Укажите сумму в рублях: от 0 до 92233720368547758,07, не более двух знаков после запятой.';
    return parsed ?? '';
  };
  const boolean = (key: string, value: Choice) => {
    if (value !== 'true' && value !== 'false') errors[key] = 'Выберите правило явно.';
    return value === 'true';
  };
  const text = (key: string, value: string, max: number) => {
    if (!value || value !== value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value))
      errors[key] = `Укажите одну строку от 1 до ${max} символов без пробелов по краям.`;
    return value;
  };
  function rows(group: string, values: { code: string; label: string }[]) {
    if (values.length > 30) errors[group] = 'Допустимо не более 30 строк.';
    values.forEach((row, i) => {
      if (!/^[a-z][a-z0-9-]{0,47}$/.test(row.code)) errors[`${group}.${i}.code`] = 'Код: латинская буква, затем буквы, цифры или дефис; до 48 символов.';
      else if (values.some((other, j) => j !== i && other.code === row.code)) errors[`${group}.${i}.code`] = 'Код повторяется в этом списке.';
      text(`${group}.${i}.label`, row.label, 120);
    });
  }
  rows('tariffs', fields.tariffs);
  const configuration: SettingsConfiguration = {
    postcardPriceMinor: money('postcardPrice', fields.postcardPrice),
    ...(fields.deliveryRules ? { deliveryRules: structuredClone(fields.deliveryRules) } : {}),
    deliveryTariffs: fields.tariffs.map((row, i) => ({ code: row.code, label: row.label, priceMinor: money(`tariffs.${i}.price`, row.price) })),
    discountPercentages: percentages.filter(n => boolean(`discounts.${n}`, fields.discounts[n])),
    compositionRequired: boolean('composition', fields.composition),
    cashCommentRequired: Object.fromEntries(cashCommentKinds.map(kind => [kind, boolean(`cash.${kind}`, fields.cash[kind])])) as SettingsConfiguration['cashCommentRequired'],
    reasonSets: Object.fromEntries(reasonKinds.map(kind => {
      const group = `reasons.${kind}`;
      rows(group, fields.reasons[kind]);
      if (!fields.reasons[kind].some(row => row.code === 'other' && row.comment === 'true')) errors[group] = 'Нужна причина с кодом other и обязательным комментарием.';
      return [kind, fields.reasons[kind].map((row, i) => ({ code: row.code, label: row.label, requiresComment: boolean(`${group}.${i}.comment`, row.comment) }))];
    })) as SettingsConfiguration['reasonSets'],
  };
  if (fields.deliveryRules?.districts.some(district => !fields.tariffs.some(tariff => tariff.code === district.code))) {
    errors.tariffs = 'Сначала уберите правила для удалённого или переименованного района.';
  }
  if (fields.deliveryRules) {
    const check = (key: string, rule: { mode: string; minor?: string }) => {
      if (rule.mode === 'value' && (typeof rule.minor !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(rule.minor) ||
          BigInt(rule.minor) > 9223372036854775807n)) {
        errors[key] = 'Укажите целое число копеек от 0 до 9223372036854775807.';
      }
    };
    const rules = fields.deliveryRules;
    check('Общий минимум доставки-amount', rules.common.minimum);
    check('Общий порог бесплатной доставки-amount', rules.common.freeThreshold);
    for (const [source, label] of [['site', 'Сайт'], ['offline', 'Магазин'], ['messenger', 'Мессенджеры']] as const) {
      check(label + ' · минимум доставки-amount', rules.sources[source].minimum);
      check(label + ' · порог бесплатной доставки-amount', rules.sources[source].freeThreshold);
      for (const district of rules.districts) check('district-tariff:' + district.code + ':' + source + '-amount', district.sourceTariffs[source]);
    }
  }
  const payload = { configuration, reason: text('reason', fields.reason, 1000) };
  if (Object.keys(errors).length === 0 && !validSettingsPayload(payload)) errors.form = 'Настройки не прошли проверку. Общий размер конфигурации — не более 12 КБ.';
  return { errors, payload: Object.keys(errors).length === 0 ? payload : null };
}
