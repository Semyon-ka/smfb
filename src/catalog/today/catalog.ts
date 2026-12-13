import type { Database } from 'better-sqlite3';
import { readCatalogVariant } from '../variant-price-store.js';
import { eligibleReadyBouquetIds } from '../../orders/ready-bouquets.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext } from '../../platform/commands.js';
import { exact, isUuid } from '../../stock/schema.js';

type Selection = Readonly<{
  offerId: string; cardId: string; variantId: string; variantRevision: string; bouquetId: string;
}>;

function validSelection(value: unknown): value is Selection[] {
  return Array.isArray(value) && value.every(item =>
    exact(item, ['offerId', 'cardId', 'variantId', 'variantRevision', 'bouquetId']) &&
    typeof item.offerId === 'string' && item.offerId.length > 0 && item.offerId.length <= 128 &&
    item.offerId.trim() === item.offerId && isUuid(item.cardId) && isUuid(item.variantId) &&
    isUuid(item.bouquetId) && typeof item.variantRevision === 'string' && /^[1-9][0-9]{0,15}$/.test(item.variantRevision)) &&
    new Set(value.map(item => item.bouquetId)).size === value.length;
}

function resolve(db: Database, actor: CommandContext, value: unknown) {
  if (!validSelection(value)) throw new CommandError('VALIDATION_ERROR');
  const ready = eligibleReadyBouquetIds(db, actor, value.map(item => item.bouquetId));
  return value.map(item => {
    const variant = readCatalogVariant(db, actor, item.cardId, item.variantId);
    if (!variant || String(variant.priceVersion) !== item.variantRevision || !ready.has(item.bouquetId)) {
      throw new CommandError('VALIDATION_ERROR');
    }
    return { ...item, title: variant.title, sizeLabel: variant.sizeLabel, priceMinor: variant.unitPriceMinor };
  });
}

export const todayCatalog = {
  validate: validSelection, resolve,
  check(db: Database, actor: CommandContext, offers: readonly (Omit<Selection, 'cardId'> & {
    cardId?: string; title: string; sizeLabel: string | null; priceMinor: string | null;
  })[]) {
    const current = resolve(db, actor, offers.map(({ offerId, cardId, variantId, variantRevision, bouquetId }) =>
      ({ offerId, cardId, variantId, variantRevision, bouquetId })));
    if (current.some((item, index) => {
      const expected = offers[index];
      return !expected || item.title !== expected.title || item.sizeLabel !== expected.sizeLabel || item.priceMinor !== expected.priceMinor;
    })) throw new CommandError('VALIDATION_ERROR');
  },
};
