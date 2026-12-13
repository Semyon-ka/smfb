import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../access/policy.js';
import { CommandError } from '../platform/commands.js';
import type { Command, CommandContext, CommandDefinition, Data } from '../platform/commands.js';
import { exact, isUuid } from '../stock/schema.js';
import { pricingCommands } from '../orders/pricing/applications.js';
import { readPriceCalculationReceipt } from '../orders/pricing/receipts.js';
import { readReadyBouquets } from '../orders/ready-bouquets.js';
import { readOrder } from '../orders/store.js';
import { readCatalogVariant } from './variant-price-store.js';

type Selection = { lineId: string; cardId: string; variantId: string; priceVersion: number };
const base = pricingCommands['order.pricing.apply']!;
function standardPayload({ calculationId, items, confirmPrice }: Data): Data {
  return { calculationId: calculationId!, items: items!, confirmPrice: confirmPrice! };
}

function validSelections(value: unknown): value is Selection[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 100 && value.every(item =>
    exact(item, ['lineId', 'cardId', 'variantId', 'priceVersion']) && isUuid(item.lineId) &&
    isUuid(item.cardId) && isUuid(item.variantId) && typeof item.priceVersion === 'number' &&
    Number.isSafeInteger(item.priceVersion) && item.priceVersion > 0) &&
    new Set(value.map(item => item.lineId)).size === value.length;
}

// Opt-in application boundary. executeSessionCommand fingerprints the full payload, including
// the selections. The existing command still owns the applied price, version and receipt.
export const catalogPricingApplication: CommandDefinition = {
  ...base,
  validate(payload) {
    return exact(payload, ['calculationId', 'items', 'confirmPrice', 'variants']) &&
      base.validate(standardPayload(payload)) && validSelections(payload.variants);
  },
  authorize(db, ctx, cmd) {
    requirePermissions(db, ctx, ['section.stock', 'stock.read']);
    return base.authorize(db, ctx, cmd);
  },
  apply(db, ctx, cmd, current) {
    const calculation = readPriceCalculationReceipt(db, ctx, cmd.payload.calculationId as string).data;
    const lines = (calculation.snapshot as Data).lines as readonly Data[];
    const selections = cmd.payload.variants as unknown as readonly Selection[];
    const ready = readReadyBouquets(db, ctx, cmd.objectId).data.items as readonly Data[];
    const prices = selections.map(selection => {
      if (ready.some(item => item.lineId === selection.lineId)) throw new CommandError('VALIDATION_ERROR');
      const price = readCatalogVariant(db, ctx, selection.cardId, selection.variantId);
      const line = lines.find(item => item.lineId === selection.lineId);
      if (!price || price.priceVersion !== selection.priceVersion || line?.unitPriceMinor !== price.unitPriceMinor) {
        throw new CommandError('VALIDATION_ERROR');
      }
      return price;
    });
    const nativeCommand: Command = { ...cmd, payload: standardPayload(cmd.payload) };
    base.apply(db, ctx, nativeCommand, current);
    const insert = db.prepare(`INSERT INTO order_catalog_variant_prices
      (tenant_id,location_id,order_id,applied_version,line_id,variant_id,price_version) VALUES (?,?,?,?,?,?,?)`);
    for (const [index, selection] of selections.entries()) {
      const price = prices[index]!;
      insert.run(ctx.tenantId, ctx.locationId, cmd.objectId, cmd.expectedVersion + 1, selection.lineId, price.variantId, price.priceVersion);
    }
  },
};

type SavedPrice = {
  calculationId: string; lineId: string; cardId: string; variantId: string;
  sizeLabel: string; priceVersion: number; unitPriceMinor: string;
};

// Access follows the order. The immutable revision supplies the historical price even after archive.
export function readOrderCatalogPrices(db: Database, ctx: CommandContext, orderId: string, appliedVersion: number) {
  readOrder(db, ctx, orderId);
  if (!Number.isSafeInteger(appliedVersion) || appliedVersion < 2) throw new CommandError('VALIDATION_ERROR');
  return db.prepare<[string, string, string, number], SavedPrice>(`
    SELECT a.calculation_id AS calculationId, p.line_id AS lineId, r.card_id AS cardId, r.variant_id AS variantId,
      r.size_label AS sizeLabel, r.version AS priceVersion, r.unit_price_minor AS unitPriceMinor
    FROM order_catalog_variant_prices p
    JOIN order_price_applications a ON a.tenant_id=p.tenant_id AND a.location_id=p.location_id
      AND a.order_id=p.order_id AND a.version=p.applied_version
    JOIN catalog_variant_revisions r ON r.tenant_id=p.tenant_id AND r.location_id=p.location_id
      AND r.variant_id=p.variant_id AND r.version=p.price_version
    WHERE p.tenant_id=? AND p.location_id=? AND p.order_id=? AND p.applied_version=?
    ORDER BY p.line_id`).all(ctx.tenantId, ctx.locationId, orderId, appliedVersion);
}
