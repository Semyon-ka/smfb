import corrections from '../receipts/correction-migration.js';
import stock from '../../database/migrations/013-stock.js';

function replaceOnce(text: string, from: string, to: string): string {
  if (text.split(from).length !== 2) throw new Error('TRANSFER_LEDGER_MIGRATION_SOURCE_CHANGED');
  return text.replace(from, to);
}
let ledger = corrections.sql.slice(corrections.sql.indexOf('CREATE TABLE stock_movements_next ('), corrections.sql.indexOf('INSERT INTO stock_movements_next'));
ledger = replaceOnce(ledger, 'command_id TEXT NOT NULL, actor_id TEXT NOT NULL,', 'command_id TEXT NOT NULL, actor_id TEXT NOT NULL, command_location_id TEXT NOT NULL, transfer_id TEXT, transfer_line_id TEXT,');
ledger = replaceOnce(ledger, "'write_off','receipt_correction'", "'write_off','receipt_correction','transfer_out','transfer_in','transfer_return','transfer_loss'");
ledger = replaceOnce(ledger, "(kind='receipt' AND from_kind IS NULL AND to_kind='free')", "(kind IN('receipt','transfer_in') AND from_kind IS NULL AND to_kind='free')");
ledger = replaceOnce(ledger, "(kind='write_off' AND from_kind IS NOT NULL AND to_kind IS NULL)", "(kind IN('write_off','transfer_out','transfer_loss') AND from_kind IS NOT NULL AND to_kind IS NULL) OR (kind='transfer_return' AND from_kind='transit' AND to_kind='free')");
ledger = replaceOnce(ledger, 'FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands', `CHECK((transfer_id IS NULL AND transfer_line_id IS NULL AND command_location_id=location_id AND kind NOT LIKE 'transfer_%') OR
      (transfer_id IS NOT NULL AND transfer_line_id IS NOT NULL AND kind IN('dispatch','transfer_out','transfer_in','transfer_return','transfer_loss'))),
    FOREIGN KEY(tenant_id,transfer_id,transfer_line_id,lot_id) REFERENCES stock_transfer_lines(tenant_id,transfer_id,id,lot_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,transfer_id,command_id) REFERENCES stock_transfer_events(tenant_id,transfer_id,command_id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(tenant_id,command_id,actor_id,command_location_id) REFERENCES commands`);
const columns = 'sequence,tenant_id,location_id,lot_id,command_id,actor_id,lot_version,line_number,kind,quantity,input_quantity,from_kind,from_ref,from_used,to_kind,to_ref,to_used,reason,occurred_at';
const index = stock.sql.slice(stock.sql.indexOf('CREATE INDEX stock_movement_lot '), stock.sql.indexOf('CREATE TRIGGER stock_product_no_replace'));
const guards = stock.sql.slice(stock.sql.indexOf('CREATE TRIGGER stock_movement_no_replace'));
const immutable = (table: string, exists: string) => `
  CREATE TRIGGER ${table}_no_replace BEFORE INSERT ON ${table} WHEN EXISTS(SELECT 1 FROM ${table} WHERE ${exists}) BEGIN SELECT RAISE(ABORT,'transfer fact immutable'); END;
  CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'transfer fact immutable'); END;
  CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'transfer fact immutable'); END;`;
export default { version: 36, name: 'stock_material_transfers', sql: `
  CREATE TABLE stock_transfers (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, source_location_id TEXT NOT NULL, destination_location_id TEXT NOT NULL,
    actor_id TEXT NOT NULL, command_id TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    CHECK(source_location_id!=destination_location_id), PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,source_location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,destination_location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,source_location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE stock_transfer_lines (
    tenant_id TEXT NOT NULL, transfer_id TEXT NOT NULL, id TEXT NOT NULL, lot_id TEXT NOT NULL,
    units INTEGER NOT NULL CHECK(units BETWEEN 1 AND 2147483647), was_assembled INTEGER NOT NULL CHECK(was_assembled IN(0,1)),
    product_snapshot TEXT NOT NULL CHECK(json_valid(product_snapshot) AND json_type(product_snapshot)='object'),
    PRIMARY KEY(tenant_id,transfer_id,id), UNIQUE(tenant_id,transfer_id,id,lot_id), UNIQUE(tenant_id,transfer_id,lot_id,was_assembled),
    FOREIGN KEY(tenant_id,transfer_id) REFERENCES stock_transfers(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,lot_id) REFERENCES stock_lots(tenant_id,id) ON DELETE RESTRICT
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE stock_transfer_events (
    tenant_id TEXT NOT NULL, transfer_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    action TEXT NOT NULL CHECK(action IN('dispatch','receive','resolve')), input TEXT NOT NULL CHECK(json_valid(input)),
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
    actor_id TEXT NOT NULL, command_id TEXT NOT NULL, command_location_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,transfer_id,version), UNIQUE(tenant_id,command_id), UNIQUE(tenant_id,transfer_id,command_id),
    FOREIGN KEY(tenant_id,transfer_id) REFERENCES stock_transfers(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,command_location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER stock_transfer_route BEFORE INSERT ON stock_transfers
    WHEN NOT EXISTS(SELECT 1 FROM locations a JOIN locations b ON b.tenant_id=a.tenant_id AND a.kind!=b.kind
      WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.source_location_id AND b.id=NEW.destination_location_id)
    BEGIN SELECT RAISE(ABORT,'transfer route invalid'); END;
  ${immutable('stock_transfers', 'tenant_id=NEW.tenant_id AND (id=NEW.id OR command_id=NEW.command_id)')}
  ${immutable('stock_transfer_lines', 'tenant_id=NEW.tenant_id AND transfer_id=NEW.transfer_id AND (id=NEW.id OR (lot_id=NEW.lot_id AND was_assembled=NEW.was_assembled))')}
  ${immutable('stock_transfer_events', 'tenant_id=NEW.tenant_id AND (command_id=NEW.command_id OR (transfer_id=NEW.transfer_id AND version=NEW.version))')}
  ${ledger}
  INSERT INTO stock_movements_next(${columns},command_location_id,transfer_id,transfer_line_id) SELECT ${columns},location_id,NULL,NULL FROM stock_movements;
  DROP TRIGGER stock_movement_no_replace; DROP TRIGGER stock_movement_no_update; DROP TRIGGER stock_movement_no_delete;
  DROP TABLE stock_movements; ALTER TABLE stock_movements_next RENAME TO stock_movements;
  ${index} ${guards}
  CREATE TRIGGER stock_transfer_event_chain BEFORE INSERT ON stock_transfer_events
    WHEN NEW.version!=coalesce((SELECT max(version)+1 FROM stock_transfer_events WHERE tenant_id=NEW.tenant_id AND transfer_id=NEW.transfer_id),1)
      OR (NEW.version=1)!=(NEW.action='dispatch') OR NOT EXISTS(SELECT 1 FROM stock_transfers t WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.transfer_id
        AND NEW.command_location_id=CASE WHEN NEW.action='dispatch' THEN t.source_location_id ELSE t.destination_location_id END)
      OR EXISTS(SELECT 1 FROM stock_movements m WHERE m.tenant_id=NEW.tenant_id AND m.command_id=NEW.command_id AND
        ((NEW.action='dispatch' AND m.kind!='dispatch') OR (NEW.action='receive' AND m.kind NOT IN('transfer_out','transfer_in','transfer_loss')) OR
         (NEW.action='resolve' AND m.kind NOT IN('transfer_return','transfer_loss'))))
    BEGIN SELECT RAISE(ABORT,'transfer event invalid'); END;
  CREATE TRIGGER stock_transfer_movement_shape BEFORE INSERT ON stock_movements WHEN NEW.transfer_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM stock_transfers t JOIN stock_transfer_lines l ON l.tenant_id=t.tenant_id AND l.transfer_id=t.id
    WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.transfer_id AND l.id=NEW.transfer_line_id AND l.lot_id=NEW.lot_id AND NOT EXISTS(
      SELECT 1 FROM stock_transfer_events e WHERE e.tenant_id=NEW.tenant_id AND e.command_id=NEW.command_id AND
        ((e.action='dispatch' AND NEW.kind!='dispatch') OR (e.action='receive' AND NEW.kind NOT IN('transfer_out','transfer_in','transfer_loss')) OR
         (e.action='resolve' AND NEW.kind NOT IN('transfer_return','transfer_loss')))) AND (
      (NEW.kind='dispatch' AND NEW.command_location_id=t.source_location_id AND NEW.location_id=t.source_location_id AND NEW.from_kind='free' AND NEW.to_kind='transit' AND NEW.to_ref=t.id AND NEW.from_used=l.was_assembled AND NEW.to_used=l.was_assembled) OR
      (NEW.kind IN('transfer_out','transfer_loss','transfer_return') AND NEW.command_location_id=t.destination_location_id AND NEW.location_id=t.source_location_id AND NEW.from_kind='transit' AND NEW.from_ref=t.id AND NEW.from_used=l.was_assembled AND
        ((NEW.kind='transfer_return' AND NEW.to_kind='free' AND NEW.to_used=l.was_assembled) OR (NEW.kind!='transfer_return' AND NEW.to_kind IS NULL))) OR
      (NEW.kind='transfer_in' AND NEW.command_location_id=t.destination_location_id AND NEW.location_id=t.destination_location_id AND NEW.from_kind IS NULL AND NEW.to_kind='free' AND NEW.to_used=l.was_assembled)))
    BEGIN SELECT RAISE(ABORT,'transfer ledger ownership invalid'); END;
` } as const;
