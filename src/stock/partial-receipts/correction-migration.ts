export default {version:33,name:'stock_partial_receipt_corrections',sql:`
  CREATE TABLE stock_receipt_sheet_corrections (
    tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,sheet_id TEXT NOT NULL,line_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 2 AND 9007199254740991),
    lot_version INTEGER NOT NULL CHECK(lot_version BETWEEN 2 AND 9007199254740991),
    old_data TEXT NOT NULL CHECK(json_valid(old_data) AND json_type(old_data)='object'),
    new_data TEXT NOT NULL CHECK(json_valid(new_data) AND json_type(new_data)='object'),
    correction_reason TEXT NOT NULL CHECK(json_valid(correction_reason) AND json_type(correction_reason)='object'),
    settings_document_id TEXT NOT NULL,settings_version INTEGER NOT NULL,
    actor_id TEXT NOT NULL,command_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,sheet_id,version),UNIQUE(tenant_id,command_id),UNIQUE(tenant_id,line_id,lot_version),
    FOREIGN KEY(tenant_id,sheet_id,line_id) REFERENCES stock_receipt_sheet_confirmations(tenant_id,sheet_id,line_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,sheet_id,line_id) REFERENCES stock_receipt_sheet_lines(tenant_id,location_id,sheet_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,line_id) REFERENCES stock_lots(tenant_id,origin_location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(tenant_id,settings_document_id,settings_version) REFERENCES settings_revisions(tenant_id,document_id,version) ON DELETE RESTRICT
  ) STRICT;
  CREATE TRIGGER stock_receipt_sheet_correction_no_replace BEFORE INSERT ON stock_receipt_sheet_corrections
    WHEN EXISTS(SELECT 1 FROM stock_receipt_sheet_corrections WHERE tenant_id=NEW.tenant_id AND
      (command_id=NEW.command_id OR (sheet_id=NEW.sheet_id AND version=NEW.version) OR (line_id=NEW.line_id AND lot_version=NEW.lot_version)))
    BEGIN SELECT RAISE(ABORT,'partial correction immutable'); END;
  CREATE TRIGGER stock_receipt_sheet_correction_no_update BEFORE UPDATE ON stock_receipt_sheet_corrections
    BEGIN SELECT RAISE(ABORT,'partial correction immutable'); END;
  CREATE TRIGGER stock_receipt_sheet_correction_no_delete BEFORE DELETE ON stock_receipt_sheet_corrections
    BEGIN SELECT RAISE(ABORT,'partial correction immutable'); END;
  -- Original events keep their old table/guards. Together both immutable journals own one
  -- sheet version sequence and one command identity; neither side may shadow the other.
  CREATE TRIGGER stock_receipt_sheet_correction_event_identity BEFORE INSERT ON stock_receipt_sheet_corrections
    WHEN EXISTS(SELECT 1 FROM stock_receipt_sheet_events WHERE tenant_id=NEW.tenant_id AND
      (command_id=NEW.command_id OR (sheet_id=NEW.sheet_id AND version=NEW.version)))
    BEGIN SELECT RAISE(ABORT,'partial event identity conflict'); END;
  CREATE TRIGGER stock_receipt_sheet_event_correction_identity BEFORE INSERT ON stock_receipt_sheet_events
    WHEN EXISTS(SELECT 1 FROM stock_receipt_sheet_corrections WHERE tenant_id=NEW.tenant_id AND
      (command_id=NEW.command_id OR (sheet_id=NEW.sheet_id AND version=NEW.version)))
    BEGIN SELECT RAISE(ABORT,'partial event identity conflict'); END;
`} as const;
