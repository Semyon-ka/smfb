const immutable=(table:string,identity:string)=>`
  CREATE TRIGGER ${table}_no_replace BEFORE INSERT ON ${table}
    WHEN EXISTS(SELECT 1 FROM ${table} WHERE tenant_id=NEW.tenant_id AND (${identity}))
    BEGIN SELECT RAISE(ABORT,'partial receipt immutable'); END;
  CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'partial receipt immutable'); END;
  CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'partial receipt immutable'); END;`;

export default {version:32,name:'stock_partial_receipts',sql:`
  CREATE TABLE stock_receipt_sheets (
    tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,id TEXT NOT NULL,title TEXT NOT NULL,
    prepared_by TEXT NOT NULL,command_id TEXT NOT NULL,
    prepared_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,location_id,id),UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,prepared_by) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,prepared_by,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE TABLE stock_receipt_sheet_lines (
    tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,sheet_id TEXT NOT NULL,id TEXT NOT NULL,
    line_number INTEGER NOT NULL CHECK(line_number BETWEEN 0 AND 49),product_id TEXT NOT NULL,
    product_snapshot TEXT NOT NULL CHECK(json_valid(product_snapshot) AND json_type(product_snapshot)='object'),
    quantity_input TEXT NOT NULL CHECK(json_valid(quantity_input) AND json_type(quantity_input)='object'),
    expected_units INTEGER NOT NULL CHECK(expected_units BETWEEN 1 AND 2147483647),retail_price_minor TEXT NOT NULL,
    PRIMARY KEY(tenant_id,sheet_id,id),UNIQUE(tenant_id,id),UNIQUE(tenant_id,sheet_id,line_number),UNIQUE(tenant_id,location_id,sheet_id,id),
    FOREIGN KEY(tenant_id,location_id,sheet_id) REFERENCES stock_receipt_sheets(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,product_id) REFERENCES stock_products(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TABLE stock_receipt_sheet_events (
    tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,sheet_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    action TEXT NOT NULL CHECK((action='prepared' AND version=1) OR (action='confirmed' AND version>1)),
    actor_id TEXT NOT NULL,command_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,sheet_id,version),UNIQUE(tenant_id,command_id),
    UNIQUE(tenant_id,location_id,sheet_id,version,actor_id,command_id),
    FOREIGN KEY(tenant_id,location_id,sheet_id) REFERENCES stock_receipt_sheets(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE TABLE stock_receipt_sheet_confirmations (
    tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,sheet_id TEXT NOT NULL,line_id TEXT NOT NULL,
    version INTEGER NOT NULL,lot_id TEXT NOT NULL CHECK(lot_id=line_id),
    quantity_input TEXT NOT NULL CHECK(json_valid(quantity_input) AND json_type(quantity_input)='object'),
    received_units INTEGER NOT NULL CHECK(received_units BETWEEN 1 AND 2147483647),
    good_units INTEGER NOT NULL CHECK(good_units BETWEEN 0 AND 2147483647),
    defect_units INTEGER NOT NULL CHECK(defect_units BETWEEN 0 AND 2147483647),
    defect_reason TEXT,settings_document_id TEXT,settings_version INTEGER,received_at TEXT NOT NULL,
    retail_price_minor TEXT NOT NULL,actor_id TEXT NOT NULL,command_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    CHECK(good_units+defect_units=received_units),
    CHECK((defect_units=0 AND defect_reason IS NULL AND settings_document_id IS NULL AND settings_version IS NULL)
      OR (defect_units>0 AND defect_reason IS NOT NULL AND json_valid(defect_reason) AND json_type(defect_reason)='object'
        AND settings_document_id IS NOT NULL AND settings_version IS NOT NULL AND settings_version>0)),
    PRIMARY KEY(tenant_id,sheet_id,line_id),UNIQUE(tenant_id,line_id),UNIQUE(tenant_id,lot_id),
    FOREIGN KEY(tenant_id,location_id,sheet_id,line_id) REFERENCES stock_receipt_sheet_lines(tenant_id,location_id,sheet_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,sheet_id,version,actor_id,command_id) REFERENCES stock_receipt_sheet_events(tenant_id,location_id,sheet_id,version,actor_id,command_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,lot_id) REFERENCES stock_lots(tenant_id,origin_location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,settings_document_id,settings_version) REFERENCES settings_revisions(tenant_id,document_id,version) ON DELETE RESTRICT
  ) STRICT;
  ${immutable('stock_receipt_sheets','id=NEW.id OR command_id=NEW.command_id')}
  ${immutable('stock_receipt_sheet_lines','id=NEW.id OR (sheet_id=NEW.sheet_id AND line_number=NEW.line_number)')}
  ${immutable('stock_receipt_sheet_events','command_id=NEW.command_id OR (sheet_id=NEW.sheet_id AND version=NEW.version)')}
  ${immutable('stock_receipt_sheet_confirmations','line_id=NEW.line_id OR lot_id=NEW.lot_id')}
`} as const;
