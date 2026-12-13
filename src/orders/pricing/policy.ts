import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext } from '../../platform/commands.js';
import { validConfiguration } from '../../settings/schema.js';

const orderRights = ['section.orders', 'orders.read', 'orders.write'] as const;
export type OrderPricingPolicy = Readonly<{ settingsDocumentId: string; settingsVersion: number; postcardPriceMinor: string;
  enabledDiscountPercentages: readonly number[]; deliveryTariffs: readonly Readonly<{ code: string; label: string; priceMinor: string }>[] }>;

// Internal domain read, inside the caller's existing writer transaction and live actor scope.
// This is not the administrative settings DTO, an HTTP endpoint, or permission cached for later use.
// Resolve only when adding a new priced item/service: do not reprice an existing order from this value.
function currentOrderSettings(db: Database, ctx: CommandContext) {
  requirePermissions(db, ctx, orderRights);
  const document = db.prepare<[string, string], { id: string }>(
    'SELECT id FROM settings_documents WHERE tenant_id=? AND location_id=?').get(ctx.tenantId, ctx.locationId);
  if (!document) return null; // Unconfigured is not an implicit 50-ruble card or free delivery.
  const revision = db.prepare<[string, string, string], { version: number; configuration: string }>(`SELECT version,configuration
    FROM settings_revisions WHERE tenant_id=? AND location_id=? AND document_id=? ORDER BY version DESC LIMIT 1`)
    .get(ctx.tenantId, ctx.locationId, document.id);
  if (!revision || !Number.isSafeInteger(revision.version) || revision.version < 1) throw new CommandError('INTERNAL_ERROR');
  let configuration: unknown;
  try { configuration = JSON.parse(revision.configuration); } catch { throw new CommandError('INTERNAL_ERROR'); }
  if (!validConfiguration(configuration)) throw new CommandError('INTERNAL_ERROR');
  return { settingsDocumentId: document.id, settingsVersion: revision.version, configuration };
}

export function readOrderDistrictSettings(db: Database, ctx: CommandContext) {
  const settings = currentOrderSettings(db, ctx);
  if (!settings) return null;
  const { settingsDocumentId, settingsVersion, configuration } = settings;
  return { settingsDocumentId, settingsVersion, codes: configuration.deliveryRules?.districts.map(district => district.code) ?? [] };
}

export function readOrderDeliveryRuleSettings(db: Database, ctx: CommandContext) {
  const settings = currentOrderSettings(db, ctx);
  if (!settings?.configuration.deliveryRules) return null;
  const { settingsDocumentId, settingsVersion, configuration } = settings;
  return { settingsDocumentId, settingsVersion, rules: settings.configuration.deliveryRules, tariffs: configuration.deliveryTariffs };
}

export function readOrderPricingPolicy(db: Database, ctx: CommandContext): OrderPricingPolicy | null {
  const settings = currentOrderSettings(db, ctx);
  if (!settings) return null;
  const { settingsDocumentId, settingsVersion, configuration } = settings;
  return Object.freeze({ settingsDocumentId, settingsVersion,
    postcardPriceMinor: configuration.postcardPriceMinor,
    enabledDiscountPercentages: Object.freeze([...configuration.discountPercentages]),
    deliveryTariffs: Object.freeze(configuration.deliveryTariffs.map(tariff => Object.freeze({
      code: tariff.code, label: tariff.label, priceMinor: tariff.priceMinor }))) });
}

// A separate live guard for a future explicit manual-price effect, not a role-name exception.
// The producer must call this in the same transaction as that effect and check its target object too.
export function requireManualPriceRight(db: Database, ctx: CommandContext): void {
  requirePermissions(db, ctx, [...orderRights, 'prices.write']);
}
