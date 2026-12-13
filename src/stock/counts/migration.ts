import transferReceiptReversals from '../transfers/receipt-reversal-migration.js';

function replaceOnce(sql: string, marker: string, replacement: string): string {
  if (sql.split(marker).length !== 2) throw new Error('STOCK_COUNT_LEDGER_SOURCE_CHANGED');
  return sql.replace(marker, replacement);
}

// Reuse the exact v52 ledger rebuild, including all indexes and dependent consumers.
// Its final receipt-completeness trigger is already installed on a v55 database.
const ledger = replaceOnce(replaceOnce(transferReceiptReversals.sql,
  "kind TEXT NOT NULL CHECK(kind IN('receipt','allocate'",
  "kind TEXT NOT NULL CHECK(kind IN('stock_count_shortage','stock_count_gain','receipt','allocate'"),
  "(kind='transfer_return' AND from_kind='transit' AND to_kind='free')",
  `(kind='transfer_return' AND from_kind='transit' AND to_kind='free')
     OR (kind='stock_count_shortage' AND from_kind='free' AND to_kind IS NULL)
     OR (kind='stock_count_gain' AND from_kind IS NULL AND to_kind='free')`);

export default { version: 56, name: 'stock_physical_counts', sql: `
  DROP TRIGGER stock_transfer_receipt_reversal_complete;
  ${ledger}

  CREATE TABLE stock_counts (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL, lot_id TEXT NOT NULL,
    lot_version INTEGER NOT NULL CHECK(lot_version BETWEEN 2 AND 9007199254740991),
    was_assembled INTEGER NOT NULL CHECK(was_assembled IN(0,1)),
    previous_units INTEGER NOT NULL CHECK(previous_units BETWEEN 0 AND 2147483647),
    actual_units INTEGER NOT NULL CHECK(actual_units BETWEEN 0 AND 2147483647),
    delta_units INTEGER GENERATED ALWAYS AS (actual_units-previous_units) STORED,
    surplus_lot_id TEXT,
    reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 1000), actor_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (tenant_id,id), UNIQUE (tenant_id,location_id,id),
    CHECK((delta_units>0 AND surplus_lot_id IS id AND lot_id<>surplus_lot_id)
      OR (delta_units<=0 AND surplus_lot_id IS NULL)),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,lot_id) REFERENCES stock_lots(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,surplus_lot_id) REFERENCES stock_lots(tenant_id,origin_location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE stock_count_notifications (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, count_id TEXT NOT NULL, recipient_id TEXT NOT NULL,
    PRIMARY KEY(tenant_id,location_id,recipient_id,count_id),
    FOREIGN KEY(tenant_id,location_id,count_id) REFERENCES stock_counts(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,recipient_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX stock_count_notification_count ON stock_count_notifications(tenant_id,location_id,count_id);

  CREATE TRIGGER stock_count_requires_new_command BEFORE INSERT ON stock_counts
    WHEN EXISTS(SELECT 1 FROM stock_counts d WHERE d.tenant_id=NEW.tenant_id AND d.id=NEW.id)
      OR EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'stock count immutable'); END;
  CREATE TRIGGER stock_count_no_update BEFORE UPDATE ON stock_counts
    BEGIN SELECT RAISE(ABORT,'stock count immutable'); END;
  CREATE TRIGGER stock_count_no_delete BEFORE DELETE ON stock_counts
    BEGIN SELECT RAISE(ABORT,'stock count immutable'); END;

  CREATE TRIGGER stock_count_notification_requires_open_command BEFORE INSERT ON stock_count_notifications
    WHEN EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.count_id)
      OR EXISTS(SELECT 1 FROM stock_count_notifications n WHERE n.tenant_id=NEW.tenant_id AND n.location_id=NEW.location_id
        AND n.count_id=NEW.count_id AND n.recipient_id=NEW.recipient_id)
    BEGIN SELECT RAISE(ABORT,'stock count notification immutable'); END;
  CREATE TRIGGER stock_count_notification_no_update BEFORE UPDATE ON stock_count_notifications
    BEGIN SELECT RAISE(ABORT,'stock count notification immutable'); END;
  CREATE TRIGGER stock_count_notification_no_delete BEFORE DELETE ON stock_count_notifications
    BEGIN SELECT RAISE(ABORT,'stock count notification immutable'); END;

  CREATE TRIGGER stock_count_movement_requires_act BEFORE INSERT ON stock_movements
  WHEN NEW.kind IN('stock_count_shortage','stock_count_gain') AND NOT EXISTS (
    SELECT 1 FROM stock_counts d WHERE d.tenant_id=NEW.tenant_id AND d.id=NEW.command_id
      AND d.location_id=NEW.location_id AND d.location_id=NEW.command_location_id AND d.actor_id=NEW.actor_id
      AND NEW.line_number=0 AND NEW.reason=d.reason AND NEW.quantity=abs(d.delta_units)
      AND NOT EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=d.tenant_id AND c.command_id=d.id)
      AND ((d.delta_units<0 AND NEW.kind='stock_count_shortage' AND NEW.lot_id=d.lot_id
          AND NEW.lot_version=d.lot_version AND NEW.from_used=d.was_assembled)
        OR (d.delta_units>0 AND NEW.kind='stock_count_gain' AND NEW.lot_id=d.surplus_lot_id
          AND NEW.lot_version=1 AND NEW.to_used=d.was_assembled))
  ) BEGIN SELECT RAISE(ABORT,'stock count movement requires matching open act'); END;

  CREATE TRIGGER stock_count_command_no_replace BEFORE INSERT ON commands
    WHEN EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id AND c.type='stock.count')
    BEGIN SELECT RAISE(ABORT,'stock count receipt immutable'); END;
  CREATE TRIGGER stock_count_command_no_update BEFORE UPDATE ON commands
    WHEN OLD.type='stock.count' OR NEW.type='stock.count'
    BEGIN SELECT RAISE(ABORT,'stock count receipt immutable'); END;
  CREATE TRIGGER stock_count_command_no_delete BEFORE DELETE ON commands WHEN OLD.type='stock.count'
    BEGIN SELECT RAISE(ABORT,'stock count receipt immutable'); END;

  CREATE TRIGGER stock_count_requires_complete_facts BEFORE INSERT ON commands
  WHEN ((NEW.type='stock.count' AND NEW.outcome='applied')
      OR EXISTS(SELECT 1 FROM stock_counts d WHERE d.tenant_id=NEW.tenant_id AND d.id=NEW.command_id))
    AND NOT EXISTS (
      SELECT 1 FROM stock_counts d JOIN stock_lots l ON l.tenant_id=d.tenant_id AND l.id=d.lot_id
      WHERE NEW.type='stock.count' AND NEW.outcome='applied' AND d.tenant_id=NEW.tenant_id AND d.id=NEW.command_id
        AND d.lot_id=NEW.object_id AND d.actor_id=NEW.actor_id AND d.location_id=NEW.location_id
        AND d.lot_version=NEW.result_version AND d.lot_version=NEW.expected_version+1 AND l.version=d.lot_version
        AND (SELECT count(*) FROM stock_movements m WHERE m.tenant_id=d.tenant_id AND m.command_id=d.id)
          = CASE WHEN d.delta_units=0 THEN 0 ELSE 1 END
        AND (d.delta_units=0 OR EXISTS (
          SELECT 1 FROM stock_movements m WHERE m.tenant_id=d.tenant_id AND m.command_id=d.id
            AND m.kind=CASE WHEN d.delta_units<0 THEN 'stock_count_shortage' ELSE 'stock_count_gain' END))
        AND (d.delta_units<=0 OR EXISTS (
          SELECT 1 FROM stock_lots s WHERE s.tenant_id=d.tenant_id AND s.id=d.surplus_lot_id AND s.origin_location_id=d.location_id
            AND s.product_id=l.product_id AND s.version=1 AND s.received_quantity=d.delta_units
            AND s.quantity_basis='counted' AND s.purchase_price_minor IS NULL))
    ) BEGIN SELECT RAISE(ABORT,'incomplete stock count'); END;
` } as const;
