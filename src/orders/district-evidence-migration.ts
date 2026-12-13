import type { Migration } from '../database/migrate.js';

export default {
  version: 76,
  name: 'order_district_evidence',
  sql: `CREATE TABLE order_district_evidence (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, order_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    recipient_version INTEGER NOT NULL, origin_command_id TEXT NOT NULL,
    settings_document_id TEXT NOT NULL, settings_version INTEGER NOT NULL,
    decision TEXT NOT NULL, code TEXT, command_id TEXT NOT NULL,
    PRIMARY KEY (tenant_id,order_id,version), UNIQUE (tenant_id,command_id),
    CHECK ((decision='confirm' AND code IS NOT NULL) OR (decision='revoke' AND code IS NULL)),
    FOREIGN KEY (tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id),
    FOREIGN KEY (tenant_id,order_id,recipient_version) REFERENCES order_recipient_revisions(tenant_id,order_id,version),
    FOREIGN KEY (tenant_id,origin_command_id) REFERENCES order_creation_origins(tenant_id,command_id),
    FOREIGN KEY (tenant_id,location_id,settings_document_id) REFERENCES settings_documents(tenant_id,location_id,id),
    FOREIGN KEY (tenant_id,settings_document_id,settings_version) REFERENCES settings_revisions(tenant_id,document_id,version),
    FOREIGN KEY (tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE TRIGGER order_district_evidence_append BEFORE INSERT ON order_district_evidence
    WHEN NEW.version<>1+coalesce((SELECT max(version) FROM order_district_evidence
      WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id),0)
    OR EXISTS (SELECT 1 FROM order_district_evidence WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
    OR NOT EXISTS (SELECT 1 FROM order_creation_origins WHERE tenant_id=NEW.tenant_id
      AND location_id=NEW.location_id AND order_id=NEW.order_id AND command_id=NEW.origin_command_id)
    BEGIN SELECT RAISE(ABORT,'invalid district evidence append'); END;
  CREATE TRIGGER order_district_evidence_no_update BEFORE UPDATE ON order_district_evidence
    BEGIN SELECT RAISE(ABORT,'district evidence immutable'); END;
  CREATE TRIGGER order_district_evidence_no_delete BEFORE DELETE ON order_district_evidence
    BEGIN SELECT RAISE(ABORT,'district evidence retained'); END;`,
} satisfies Migration;
