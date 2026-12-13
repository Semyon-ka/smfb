export default { version: 29, name: 'stock_standalone_receipts', sql: `
  CREATE TABLE stock_receipts (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version=1), product_id TEXT NOT NULL,
    product_snapshot TEXT NOT NULL CHECK(json_valid(product_snapshot) AND json_type(product_snapshot)='object'),
    quantity_input TEXT NOT NULL CHECK(json_valid(quantity_input) AND json_type(quantity_input)='object'),
    received_units INTEGER NOT NULL CHECK(received_units BETWEEN 1 AND 2147483647),
    good_units INTEGER NOT NULL CHECK(good_units BETWEEN 0 AND 2147483647),
    defect_units INTEGER NOT NULL CHECK(defect_units BETWEEN 0 AND 2147483647),
    defect_reason TEXT, settings_document_id TEXT, settings_version INTEGER,
    actor_id TEXT NOT NULL, command_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    CHECK(good_units+defect_units=received_units),
    CHECK((defect_units=0 AND defect_reason IS NULL AND settings_document_id IS NULL AND settings_version IS NULL)
      OR (defect_units>0 AND defect_reason IS NOT NULL AND json_valid(defect_reason) AND json_type(defect_reason)='object'
        AND settings_document_id IS NOT NULL AND settings_version IS NOT NULL AND settings_version>0)),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,id) REFERENCES stock_lots(tenant_id,origin_location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,product_id) REFERENCES stock_products(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(tenant_id,settings_document_id,settings_version) REFERENCES settings_revisions(tenant_id,document_id,version) ON DELETE RESTRICT
  ) STRICT;
  CREATE TRIGGER stock_receipt_no_replace BEFORE INSERT ON stock_receipts
    WHEN EXISTS(SELECT 1 FROM stock_receipts WHERE tenant_id=NEW.tenant_id AND (id=NEW.id OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'stock receipt immutable'); END;
  CREATE TRIGGER stock_receipt_no_update BEFORE UPDATE ON stock_receipts BEGIN SELECT RAISE(ABORT,'stock receipt immutable'); END;
  CREATE TRIGGER stock_receipt_no_delete BEFORE DELETE ON stock_receipts BEGIN SELECT RAISE(ABORT,'stock receipt immutable'); END;
` } as const;
