import type { Database } from 'better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import type { CommandContext } from '../../platform/commands.js';
import { readOrderDistrictEvidence } from '../district-evidence.js';
import { readOrder, readOrderCreationOrigin } from '../store.js';
import { readDraftAddressVersion } from '../validation/recipient-store.js';
import { deliveryQuoteContextForSource } from './delivery-quote.js';
import { readOrderDeliveryRuleSettings } from './policy.js';

type QuoteProof = {
  recipientVersion: number; originCommandId: string; bindingVersion: number | null; buyerVersion: number;
  districtVersion: number | null; settingsDocumentId: string; settingsVersion: number;
};

function activeBindingVersion(db: Database, ctx: CommandContext, origin: { identityId: string; sourceId: string }, customerId: string) {
  // Every insertion advances the private link version. Existing links start at zero. A missing
  // link fails immediately; unlinking and restoring the same buyer cannot reuse the old version.
  const binding = db.prepare<[Record<string, string>], { version: number }>(`SELECT coalesce(v.version,0) AS version
    FROM chat_identities i JOIN chat_sources s ON s.tenant_id=i.tenant_id AND s.location_id=i.location_id AND s.id=i.source_id
    LEFT JOIN telegram_dialogs d ON d.tenant_id=i.tenant_id AND d.location_id=i.location_id AND d.id=i.id AND d.connection_id=s.id
    LEFT JOIN customer_telegram_links t ON t.tenant_id=d.tenant_id AND t.location_id=d.location_id AND t.dialog_id=d.id
    LEFT JOIN chat_identity_links l ON l.tenant_id=i.tenant_id AND l.location_id=i.location_id AND l.identity_id=i.id
    LEFT JOIN order_chat_binding_versions v ON v.tenant_id=i.tenant_id AND v.location_id=i.location_id AND v.identity_id=i.id
      AND v.family=CASE WHEN s.platform='telegram' THEN 'telegram' ELSE 'chat' END
    WHERE i.tenant_id=@tenant AND i.location_id=@point AND i.id=@identity AND s.id=@source
      AND CASE WHEN s.platform='telegram' THEN t.customer_id ELSE l.customer_id END=@buyer`)
    .get({ tenant:ctx.tenantId, point:ctx.locationId, identity:origin.identityId, source:origin.sourceId, buyer:customerId });
  return binding?.version ?? null;
}

export function readStaffDeliveryQuote(db: Database, ctx: CommandContext, id: string,
  settings = readOrderDeliveryRuleSettings(db, ctx)) {
  const order = readOrder(db, ctx, id);
  if (!settings || order.data.stage !== 'draft') return null;
  const origin = readOrderCreationOrigin(db, ctx, id), address = readDraftAddressVersion(db, ctx, id);
  if (origin?.kind !== 'staff_conversation' || !address) return null;
  const bindingVersion = typeof order.data.customerId === 'string' ? activeBindingVersion(db, ctx, origin, order.data.customerId) : null;
  const buyer = db.prepare<[string, string, string], { version: number }>(`SELECT coalesce(max(version),1) AS version
    FROM order_customer_revisions WHERE tenant_id=? AND location_id=? AND order_id=? AND customer_id IS NOT previous_customer_id`)
    .get(ctx.tenantId, ctx.locationId, id)!;
  const district = bindingVersion === null ? null : readOrderDistrictEvidence(db, ctx, id);
  const proof: QuoteProof = { originCommandId: origin.commandId, bindingVersion, buyerVersion: buyer.version,
    recipientVersion: address.version, districtVersion: district?.version ?? null,
    settingsDocumentId: settings.settingsDocumentId, settingsVersion: settings.settingsVersion };
  const context = bindingVersion === null ? null :
    deliveryQuoteContextForSource(settings.rules, settings.tariffs, 'messenger', district?.code ?? null);
  return { context, proof };
}

export function saveAutomaticDeliveryProof(db: Database, ctx: CommandContext, id: string, calculationId: string, proof: QuoteProof) {
  // The settings reference lives on the immutable calculation receipt, in the same writer.
  db.prepare(`INSERT INTO order_automatic_delivery_quotes(tenant_id,location_id,calculation_id,order_id,recipient_version,
    origin_command_id,binding_version,buyer_version,district_version) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(ctx.tenantId, ctx.locationId, calculationId, id, proof.recipientVersion, proof.originCommandId,
      proof.bindingVersion, proof.buyerVersion, proof.districtVersion);
}

export function automaticDeliveryStillCurrent(db: Database, ctx: CommandContext, id: string, calculationId: string): boolean {
  const saved = db.prepare<[string, string, string, string], QuoteProof>(`SELECT q.recipient_version AS recipientVersion,
    q.origin_command_id AS originCommandId,q.binding_version AS bindingVersion,q.buyer_version AS buyerVersion,
    q.district_version AS districtVersion,c.settings_document_id AS settingsDocumentId,c.settings_version AS settingsVersion
    FROM order_automatic_delivery_quotes q JOIN order_price_calculations c
      ON c.tenant_id=q.tenant_id AND c.location_id=q.location_id AND c.id=q.calculation_id
    WHERE q.tenant_id=? AND q.location_id=? AND q.order_id=? AND q.calculation_id=?`)
    .get(ctx.tenantId, ctx.locationId, id, calculationId);
  return saved === undefined || isDeepStrictEqual(saved, readStaffDeliveryQuote(db, ctx, id)?.proof);
}
