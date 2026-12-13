import type { Migration } from '../../database/migrate.js';

export default {
  version: 77,
  name: 'order_automatic_delivery_quotes',
  sql: `CREATE TABLE order_chat_binding_versions (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, identity_id TEXT NOT NULL,
    family TEXT NOT NULL CHECK(family IN ('telegram','chat')),
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (tenant_id,location_id,identity_id,family),
    FOREIGN KEY (tenant_id,location_id) REFERENCES locations(tenant_id,id)
  ) STRICT;
  CREATE TRIGGER order_telegram_binding_version AFTER INSERT ON customer_telegram_links BEGIN
    INSERT INTO order_chat_binding_versions VALUES(NEW.tenant_id,NEW.location_id,NEW.dialog_id,'telegram',1)
    ON CONFLICT(tenant_id,location_id,identity_id,family) DO UPDATE SET version=version+1;
  END;
  CREATE TRIGGER order_chat_binding_version AFTER INSERT ON chat_identity_links BEGIN
    INSERT INTO order_chat_binding_versions VALUES(NEW.tenant_id,NEW.location_id,NEW.identity_id,'chat',1)
    ON CONFLICT(tenant_id,location_id,identity_id,family) DO UPDATE SET version=version+1;
  END;
  CREATE TABLE order_automatic_delivery_quotes (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, calculation_id TEXT NOT NULL, order_id TEXT NOT NULL,
    recipient_version INTEGER NOT NULL, origin_command_id TEXT NOT NULL,
    binding_version INTEGER CHECK(binding_version BETWEEN 0 AND 9007199254740991),
    buyer_version INTEGER NOT NULL CHECK(buyer_version BETWEEN 1 AND 9007199254740991),
    district_version INTEGER,
    PRIMARY KEY (tenant_id,calculation_id),
    CHECK (binding_version IS NOT NULL OR district_version IS NULL),
    FOREIGN KEY (tenant_id,location_id,calculation_id) REFERENCES order_price_calculations(tenant_id,location_id,id),
    FOREIGN KEY (tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id),
    FOREIGN KEY (tenant_id,order_id,recipient_version) REFERENCES order_recipient_revisions(tenant_id,order_id,version),
    FOREIGN KEY (tenant_id,origin_command_id) REFERENCES order_creation_origins(tenant_id,command_id),
    FOREIGN KEY (tenant_id,order_id,district_version) REFERENCES order_district_evidence(tenant_id,order_id,version)
  ) STRICT;
  CREATE TRIGGER order_automatic_delivery_quote_append BEFORE INSERT ON order_automatic_delivery_quotes
    WHEN EXISTS (SELECT 1 FROM order_automatic_delivery_quotes WHERE tenant_id=NEW.tenant_id AND calculation_id=NEW.calculation_id)
    OR NOT EXISTS (SELECT 1 FROM order_price_calculations c
      JOIN order_creation_origins o ON o.tenant_id=c.tenant_id AND o.location_id=c.location_id AND o.order_id=c.order_id
      WHERE c.tenant_id=NEW.tenant_id AND c.location_id=NEW.location_id AND c.id=NEW.calculation_id AND c.order_id=NEW.order_id
        AND o.command_id=NEW.origin_command_id AND o.kind='staff_conversation'
        AND NOT EXISTS (SELECT 1 FROM commands WHERE tenant_id=c.tenant_id AND command_id=c.command_id)
        AND ((NEW.district_version IS NULL AND c.delivery_tariff IS NULL) OR EXISTS (
          SELECT 1 FROM order_district_evidence d WHERE d.tenant_id=c.tenant_id AND d.location_id=c.location_id
          AND d.order_id=c.order_id AND d.version=NEW.district_version AND d.decision='confirm'
          AND d.recipient_version=NEW.recipient_version AND d.origin_command_id=NEW.origin_command_id
          AND d.settings_document_id=c.settings_document_id AND d.settings_version=c.settings_version
          AND d.code=json_extract(c.delivery_tariff,'$.code')
        )))
    BEGIN SELECT RAISE(ABORT,'invalid automatic delivery proof'); END;
  CREATE TRIGGER order_automatic_delivery_quote_no_update BEFORE UPDATE ON order_automatic_delivery_quotes
    BEGIN SELECT RAISE(ABORT,'automatic delivery proof immutable'); END;
  CREATE TRIGGER order_automatic_delivery_quote_no_delete BEFORE DELETE ON order_automatic_delivery_quotes
    BEGIN SELECT RAISE(ABORT,'automatic delivery proof retained'); END;`,
} satisfies Migration;
