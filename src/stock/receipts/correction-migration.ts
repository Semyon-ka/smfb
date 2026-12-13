import stock from '../../database/migrations/013-stock.js';

// Keep the reviewed old columns/keys/FKs/guards literally, extending only the allowed ledger kind
// and its from/to shape. No ALTER of migration013 or second balance journal.
const tableStart = stock.sql.indexOf('CREATE TABLE stock_movements ('), indexStart = stock.sql.indexOf('CREATE INDEX stock_movement_lot ');
const table = stock.sql.slice(tableStart, indexStart);
function replaceOnce(text: string, old: string, replacement: string): string {
  if (text.split(old).length !== 2) throw new Error('STOCK_LEDGER_MIGRATION_SOURCE_CHANGED');
  return text.replace(old, replacement);
}
let extended = replaceOnce(table, 'CREATE TABLE stock_movements (', 'CREATE TABLE stock_movements_next (');
extended = replaceOnce(extended, "kind IN('receipt','allocate','release','dispatch','write_off')", "kind IN('receipt','allocate','release','dispatch','write_off','receipt_correction')");
extended = replaceOnce(extended, "(kind IN('allocate','release','dispatch') AND from_kind IS NOT NULL AND to_kind IS NOT NULL)",
  "(kind IN('allocate','release','dispatch') AND from_kind IS NOT NULL AND to_kind IS NOT NULL) OR (kind='receipt_correction' AND ((from_kind IS NULL AND to_kind='free' AND to_used=0) OR (from_kind='free' AND from_used=0 AND to_kind IS NULL)))");
const index = stock.sql.slice(indexStart, stock.sql.indexOf('CREATE TRIGGER stock_product_no_replace'));
const guards = stock.sql.slice(stock.sql.indexOf('CREATE TRIGGER stock_movement_no_replace'));
export default { version: 30, name: 'stock_receipt_corrections', sql: `
  ${extended}
  INSERT INTO stock_movements_next SELECT * FROM stock_movements;
  DROP TRIGGER stock_movement_no_replace;
  DROP TRIGGER stock_movement_no_update;
  DROP TRIGGER stock_movement_no_delete;
  DROP TABLE stock_movements;
  ALTER TABLE stock_movements_next RENAME TO stock_movements;
  ${index}
  ${guards}
  CREATE TABLE stock_receipt_corrections (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, receipt_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 2 AND 9007199254740991),
    lot_version INTEGER NOT NULL CHECK(lot_version BETWEEN 2 AND 9007199254740991),
    old_data TEXT NOT NULL CHECK(json_valid(old_data) AND json_type(old_data)='object'),
    new_data TEXT NOT NULL CHECK(json_valid(new_data) AND json_type(new_data)='object'),
    correction_reason TEXT NOT NULL CHECK(json_valid(correction_reason) AND json_type(correction_reason)='object'),
    settings_document_id TEXT NOT NULL, settings_version INTEGER NOT NULL,
    actor_id TEXT NOT NULL, command_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,receipt_id,version), UNIQUE(tenant_id,receipt_id,lot_version), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,receipt_id) REFERENCES stock_receipts(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(tenant_id,settings_document_id,settings_version) REFERENCES settings_revisions(tenant_id,document_id,version) ON DELETE RESTRICT
  ) STRICT;
  CREATE TRIGGER stock_receipt_correction_no_replace BEFORE INSERT ON stock_receipt_corrections
    WHEN EXISTS(SELECT 1 FROM stock_receipt_corrections WHERE tenant_id=NEW.tenant_id AND (command_id=NEW.command_id OR (receipt_id=NEW.receipt_id AND (version=NEW.version OR lot_version=NEW.lot_version))))
    BEGIN SELECT RAISE(ABORT,'stock receipt correction immutable'); END;
  CREATE TRIGGER stock_receipt_correction_no_update BEFORE UPDATE ON stock_receipt_corrections BEGIN SELECT RAISE(ABORT,'stock receipt correction immutable'); END;
  CREATE TRIGGER stock_receipt_correction_no_delete BEFORE DELETE ON stock_receipt_corrections BEGIN SELECT RAISE(ABORT,'stock receipt correction immutable'); END;
` } as const;
