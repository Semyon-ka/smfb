import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../access/policy.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, CommandDefinition } from '../platform/commands.js';
import { exact, isUuid, money } from '../stock/schema.js';
import { textField } from '../customers/schema.js';
import { snapshotVariantPrice } from './variant-price.js';

type PriceRow = {
  tenantId: string; locationId: string; cardId: string; variantId: string; title: string;
  priceVersion: number; sizeLabel: string; unitPriceMinor: string; archived: 0 | 1;
};

function priceRow(db: Database, ctx: CommandContext, variantId: string, version: number | null = null) {
  return db.prepare<[string, string, string, number | null, number | null], PriceRow>(`
    SELECT r.tenant_id AS tenantId,r.location_id AS locationId,r.card_id AS cardId,r.variant_id AS variantId,
      c.title,r.version AS priceVersion,r.size_label AS sizeLabel,r.unit_price_minor AS unitPriceMinor,r.archived
    FROM catalog_variant_revisions r JOIN catalog_cards c
      ON c.tenant_id=r.tenant_id AND c.location_id=r.location_id AND c.id=r.card_id
    WHERE r.tenant_id=? AND r.location_id=? AND r.variant_id=? AND (? IS NULL OR r.version=?)
    ORDER BY r.version DESC LIMIT 1`).get(ctx.tenantId, ctx.locationId, variantId, version, version);
}

function checkCatalogAccess(db: Database, ctx: CommandContext) {
  requirePermissions(db, ctx, ['section.stock', 'stock.read']);
  if (!db.prepare("SELECT 1 FROM locations WHERE tenant_id=? AND id=? AND kind='store'").get(ctx.tenantId, ctx.locationId)) {
    throw new CommandError('FORBIDDEN');
  }
}

function project(row: Omit<PriceRow, 'tenantId' | 'locationId'>) {
  const { cardId, variantId, title, sizeLabel, unitPriceMinor, priceVersion, archived } = row;
  return { cardId, variantId, title, sizeLabel, unitPriceMinor, priceVersion, archived: archived === 1 };
}

// Internal read for Today and order selection. Run inside a live access transaction.
export function readCatalogVariant(db: Database, ctx: CommandContext, cardId: string, variantId: string) {
  checkCatalogAccess(db, ctx);
  const row = priceRow(db, ctx, variantId);
  if (!row) return null;
  const price = snapshotVariantPrice(() => ({ ...row, archived: row.archived === 1 }),
    { tenantId: ctx.tenantId, locationId: ctx.locationId, cardId, variantId });
  return price ? { ...price, title: row.title } : null;
}

export function readCatalogVariantRevision(db: Database, ctx: CommandContext, cardId: string, variantId: string, version: number) {
  checkCatalogAccess(db, ctx);
  const row = priceRow(db, ctx, variantId, version);
  return row?.cardId === cardId ? project(row) : null;
}

export function listCatalogVariantOptions(db: Database, ctx: CommandContext, after: string) {
  checkCatalogAccess(db, ctx);
  const rows = db.prepare<[string, string, string], Omit<PriceRow, 'tenantId' | 'locationId' | 'archived'>>(`
    SELECT r.card_id AS cardId,r.variant_id AS variantId,c.title,r.size_label AS sizeLabel,
      r.unit_price_minor AS unitPriceMinor,r.version AS priceVersion
    FROM catalog_variant_revisions r JOIN catalog_cards c
      ON c.tenant_id=r.tenant_id AND c.location_id=r.location_id AND c.id=r.card_id
    WHERE r.tenant_id=? AND r.location_id=? AND r.variant_id>? AND r.archived=0
      AND NOT EXISTS (SELECT 1 FROM catalog_variant_revisions newer WHERE newer.tenant_id=r.tenant_id
        AND newer.location_id=r.location_id AND newer.variant_id=r.variant_id AND newer.version>r.version)
    ORDER BY r.variant_id LIMIT 51`).all(ctx.tenantId, ctx.locationId, after);
  const options = rows.slice(0, 50);
  return { options, nextAfter: rows.length > 50 ? options.at(-1)!.variantId : null };
}

export function listCatalogCards(db: Database, ctx: CommandContext, after: string) {
  checkCatalogAccess(db, ctx);
  const rows = db.prepare<[string, string, string], { id: string; title: string }>(`
    SELECT id,title FROM catalog_cards
    WHERE tenant_id=? AND location_id=? AND id>? ORDER BY id LIMIT 51`).all(ctx.tenantId, ctx.locationId, after);
  const cards = rows.slice(0, 50);
  return { cards, nextAfter: rows.length > 50 ? cards.at(-1)!.id : null };
}

export function listCatalogCardVariants(db: Database, ctx: CommandContext, cardId: string, after: string) {
  checkCatalogAccess(db, ctx);
  const card = db.prepare('SELECT 1 FROM catalog_cards WHERE tenant_id=? AND location_id=? AND id=?')
    .get(ctx.tenantId, ctx.locationId, cardId);
  if (!card) throw new CommandError('NOT_FOUND');
  const rows = db.prepare<[string, string, string, string], Omit<PriceRow, 'tenantId' | 'locationId'>>(`
    SELECT r.card_id AS cardId,r.variant_id AS variantId,c.title,r.size_label AS sizeLabel,
      r.unit_price_minor AS unitPriceMinor,r.version AS priceVersion,r.archived
    FROM catalog_variant_revisions r JOIN catalog_cards c
      ON c.tenant_id=r.tenant_id AND c.location_id=r.location_id AND c.id=r.card_id
    WHERE r.tenant_id=? AND r.location_id=? AND r.card_id=? AND r.variant_id>?
      AND NOT EXISTS (SELECT 1 FROM catalog_variant_revisions newer WHERE newer.tenant_id=r.tenant_id
        AND newer.location_id=r.location_id AND newer.variant_id=r.variant_id AND newer.version>r.version)
    ORDER BY r.variant_id LIMIT 51`).all(ctx.tenantId, ctx.locationId, cardId, after);
  const variants = rows.slice(0, 50).map(project);
  return { variants, nextAfter: rows.length > 50 ? variants.at(-1)!.variantId : null };
}

const createCard: CommandDefinition = {
  type: 'catalog.card.create',
  validate: payload => exact(payload, ['title']) && textField(payload.title, 200),
  authorize(db, ctx) {
    checkCatalogAccess(db, ctx);
    requirePermissions(db, ctx, ['stock.intake']);
    return true;
  },
  read(db, ctx, cmd) {
    const row = db.prepare<[string, string, string], { id: string; title: string }>(
      'SELECT id,title FROM catalog_cards WHERE tenant_id=? AND location_id=? AND id=?',
    ).get(ctx.tenantId, ctx.locationId, cmd.objectId);
    return row ? { version: 1, data: row } : null;
  },
  apply(db, ctx, cmd, current) {
    if (current) throw new CommandError('VALIDATION_ERROR');
    db.prepare('INSERT INTO catalog_cards VALUES (?,?,?,?)').run(ctx.tenantId, ctx.locationId, cmd.objectId, cmd.payload.title);
  },
  project: (_db, _ctx, _cmd, data) => data,
};

function variantCommand(action: 'create' | 'price' | 'archive'): CommandDefinition {
  return {
    type: `catalog.variant.${action}`,
    validate(payload) {
      if (!isUuid(payload.cardId)) return false;
      switch (action) {
        case 'create': return exact(payload, ['cardId', 'sizeLabel', 'unitPriceMinor']) &&
          textField(payload.sizeLabel, 80) && money(payload.unitPriceMinor);
        case 'price': return exact(payload, ['cardId', 'unitPriceMinor']) && money(payload.unitPriceMinor);
        case 'archive': return exact(payload, ['cardId']);
      }
    },
    authorize(db, ctx, cmd) {
      checkCatalogAccess(db, ctx);
      requirePermissions(db, ctx, ['prices.write']);
      const current = priceRow(db, ctx, cmd.objectId);
      const card = db.prepare('SELECT 1 FROM catalog_cards WHERE tenant_id=? AND location_id=? AND id=?')
        .get(ctx.tenantId, ctx.locationId, cmd.payload.cardId);
      if (!card || (current && current.cardId !== cmd.payload.cardId) || (!current && action !== 'create')) {
        throw new CommandError('FORBIDDEN');
      }
      return true;
    },
    read(db, ctx, cmd) {
      const row = priceRow(db, ctx, cmd.objectId);
      return row ? { version: row.priceVersion, data: project(row) } : null;
    },
    apply(db, ctx, cmd, current) {
      if (current?.data.archived || (action === 'create' && current)) throw new CommandError('VALIDATION_ERROR');
      db.prepare(`INSERT INTO catalog_variant_revisions
        (tenant_id,location_id,card_id,variant_id,version,size_label,unit_price_minor,archived)
        VALUES (?,?,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, cmd.payload.cardId, cmd.objectId, cmd.expectedVersion + 1,
        action === 'create' ? cmd.payload.sizeLabel : current!.data.sizeLabel,
        action === 'archive' ? current!.data.unitPriceMinor : cmd.payload.unitPriceMinor, Number(action === 'archive'));
    },
    project: (_db, _ctx, _cmd, data) => data,
  };
}

export const catalogVariantCommands = Object.freeze({
  'catalog.card.create': createCard,
  'catalog.variant.create': variantCommand('create'),
  'catalog.variant.price': variantCommand('price'),
  'catalog.variant.archive': variantCommand('archive'),
});
