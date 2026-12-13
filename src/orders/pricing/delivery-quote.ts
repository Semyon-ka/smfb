import { parseMinorUnits } from '../../contracts/values.mjs';
import type { PriceSnapshot } from './calculate.js';
import type { OrderPricingPolicy } from './policy.js';
import type { SettingsConfiguration } from '../../settings/schema.js';

type DistrictTariff = OrderPricingPolicy['deliveryTariffs'][number];

export type DeliveryQuoteContext = Readonly<{
  availability: 'available' | 'unavailable' | 'unresolved';
  minimumMinor: string | null;
  freeFromMinor: string | null;
  district: Readonly<{
    general: DistrictTariff | null;
    sourceOverride?: DistrictTariff;
    freeThresholdAllowed: boolean;
  }> | null;
}>;

type Rules = NonNullable<SettingsConfiguration['deliveryRules']>;
type Threshold = Rules['sources'][keyof Rules['sources']]['minimum'];

function threshold(rule: Threshold, common: Rules['common']['minimum']): string | null {
  const effective = rule.mode === 'inherit' ? common : rule;
  return effective.mode === 'value' ? effective.minor : null;
}

export function deliveryQuoteContextForSource(rules: Rules, tariffs: readonly DistrictTariff[],
  source: keyof Rules['sources'], code: string | null): DeliveryQuoteContext {
  const limits = rules.sources[source];
  const district = rules.districts.find(rule => rule.code === code);
  const general = district && tariffs.find(tariff => tariff.code === district.code);
  const override = district?.sourceTariffs[source];
  return {
    availability: district && general ? 'available' : 'unresolved',
    minimumMinor: threshold(limits.minimum, rules.common.minimum),
    freeFromMinor: threshold(limits.freeThreshold, rules.common.freeThreshold),
    district: district && general ? {
      general, freeThresholdAllowed: district.freeThresholdAllowed,
      ...(override?.mode === 'value' ? { sourceOverride: { ...general, priceMinor: override.minor } } : {}),
    } : null,
  };
}

export function chooseDeliveryTariff(
  goods: Pick<PriceSnapshot, 'goodsBeforeDiscountMinor' | 'goodsAfterDiscountMinor'>, context: DeliveryQuoteContext,
) {
  const afterDiscount = parseMinorUnits(goods.goodsAfterDiscountMinor);
  if (context.availability === 'unavailable' ||
      (context.minimumMinor !== null && afterDiscount < parseMinorUnits(context.minimumMinor))) {
    return { kind: 'unavailable' } as const;
  }
  if (context.availability === 'unresolved' || context.district === null) {
    return { kind: 'unknown' } as const;
  }

  const district = context.district;
  const tariff = district.sourceOverride ?? district.general;
  if (tariff === null) return { kind: 'unknown' } as const;

  const price = parseMinorUnits(tariff.priceMinor);
  const free = price > 0n && district.freeThresholdAllowed && context.freeFromMinor !== null &&
    parseMinorUnits(goods.goodsBeforeDiscountMinor) >= parseMinorUnits(context.freeFromMinor);
  return { kind: 'quoted', tariff: { ...tariff, priceMinor: free ? '0' : tariff.priceMinor } } as const;
}
