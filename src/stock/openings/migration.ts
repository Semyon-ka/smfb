import corrections from '../writeoffs/correction-migration.js';

function section(sql: string, start: string, end?: string): string {
  const first = sql.indexOf(start), last = end ? sql.indexOf(end, first + start.length) : sql.length;
  if (first < 0 || last < 0) throw new Error('STOCK_OPENING_LEDGER_SOURCE_CHANGED');
  return sql.slice(first, last);
}
function replaceOnce(sql: string, marker: string, replacement: string): string {
  if (sql.split(marker).length !== 2) throw new Error('STOCK_OPENING_LEDGER_SOURCE_CHANGED');
  return sql.replace(marker, replacement);
}

// Keep the v57 ledger, indexes and prior guards. The two later migrations
// do not reference stock_movements. The external correction guards are restored below.
const previous = section(corrections.sql, 'DROP TRIGGER stock_count_requires_complete_facts;', 'CREATE INDEX stock_counts_by_lot_group');
const ledger = replaceOnce(replaceOnce(previous,
  "kind TEXT NOT NULL CHECK(kind IN('write_off_correction'",
  "kind TEXT NOT NULL CHECK(kind IN('stock_opening','write_off_correction'"),
  "(kind='stock_count_gain' AND from_kind IS NULL AND to_kind='free')",
  `(kind='stock_count_gain' AND from_kind IS NULL AND to_kind='free')
     OR (kind='stock_opening' AND from_kind IS NULL AND to_kind='free' AND to_used=0)`);
const correctionOrigin = section(corrections.sql, 'CREATE TRIGGER stock_writeoff_correction_requires_origin',
  'CREATE TRIGGER stock_writeoff_correction_no_replace');
const correctionMovements = section(corrections.sql, 'CREATE TRIGGER stock_writeoff_correction_movement_requires_act');

export default { version: 60, name: 'stock_openings', sql: `
  DROP TRIGGER stock_writeoff_correction_requires_origin;
  DROP TRIGGER stock_writeoff_correction_requires_complete_facts;
  ${ledger}
  ${correctionOrigin}
  ${correctionMovements}

  CREATE TABLE stock_opening_classifications (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, product_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    item_group TEXT NOT NULL CHECK(item_group IN('flowers','packaging')), command_id TEXT NOT NULL, actor_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,location_id,product_id,version), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,product_id) REFERENCES stock_products(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE stock_openings (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL, command_id TEXT NOT NULL,
    item_group TEXT NOT NULL CHECK(item_group IN('flowers','packaging')),
    line_count INTEGER NOT NULL CHECK(line_count BETWEEN 1 AND 100),
    actor_id TEXT NOT NULL, occurred_at TEXT NOT NULL,
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE stock_opening_lines (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, opening_id TEXT NOT NULL,
    line_number INTEGER NOT NULL CHECK(line_number BETWEEN 0 AND 99), product_id TEXT NOT NULL, classification_version INTEGER NOT NULL,
    actual_units INTEGER NOT NULL CHECK(actual_units BETWEEN 0 AND 2147483647),
    retail_price_minor TEXT NOT NULL CHECK(length(retail_price_minor) BETWEEN 1 AND 19
      AND retail_price_minor NOT GLOB '*[^0-9]*' AND (retail_price_minor='0' OR substr(retail_price_minor,1,1)<>'0')
      AND (length(retail_price_minor)<19 OR retail_price_minor<='9223372036854775807')),
    lot_id TEXT,
    PRIMARY KEY(tenant_id,opening_id,line_number), UNIQUE(tenant_id,location_id,product_id), UNIQUE(tenant_id,lot_id),
    CHECK((actual_units=0 AND lot_id IS NULL) OR (actual_units>0 AND lot_id IS NOT NULL)),
    FOREIGN KEY(tenant_id,location_id,opening_id) REFERENCES stock_openings(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,product_id) REFERENCES stock_products(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,product_id,classification_version) REFERENCES stock_opening_classifications(tenant_id,location_id,product_id,version) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,lot_id) REFERENCES stock_lots(tenant_id,origin_location_id,id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;

  CREATE TRIGGER stock_opening_classification_requires_open_product BEFORE INSERT ON stock_opening_classifications
    WHEN NEW.version<>coalesce((SELECT max(k.version) FROM stock_opening_classifications k
      WHERE k.tenant_id=NEW.tenant_id AND k.location_id=NEW.location_id AND k.product_id=NEW.product_id),0)+1
      OR EXISTS(SELECT 1 FROM stock_opening_classifications k WHERE k.tenant_id=NEW.tenant_id AND k.command_id=NEW.command_id)
      OR EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id)
      OR NOT EXISTS(SELECT 1 FROM stock_products p WHERE p.tenant_id=NEW.tenant_id AND p.id=NEW.product_id AND p.unit IS NOT NULL)
      OR EXISTS(SELECT 1 FROM stock_opening_lines l WHERE l.tenant_id=NEW.tenant_id AND l.location_id=NEW.location_id AND l.product_id=NEW.product_id)
    BEGIN SELECT RAISE(ABORT,'stock opening classification not editable'); END;
  CREATE TRIGGER stock_opening_classification_no_update BEFORE UPDATE ON stock_opening_classifications
    BEGIN SELECT RAISE(ABORT,'stock opening classification immutable'); END;
  CREATE TRIGGER stock_opening_classification_no_delete BEFORE DELETE ON stock_opening_classifications
    BEGIN SELECT RAISE(ABORT,'stock opening classification immutable'); END;
  CREATE TRIGGER stock_opening_classification_receipt_requires_fact BEFORE INSERT ON commands
    WHEN ((NEW.type='stock.opening.classify' AND NEW.outcome='applied')
      OR EXISTS(SELECT 1 FROM stock_opening_classifications k WHERE k.tenant_id=NEW.tenant_id AND k.command_id=NEW.command_id))
      AND NOT EXISTS(
        SELECT 1 FROM stock_opening_classifications k
        WHERE NEW.type='stock.opening.classify' AND NEW.outcome='applied'
          AND k.tenant_id=NEW.tenant_id AND k.location_id=NEW.location_id AND k.product_id=NEW.object_id
          AND k.actor_id=NEW.actor_id AND k.command_id=NEW.command_id
          AND k.version=NEW.result_version AND k.version=NEW.expected_version+1
      ) BEGIN SELECT RAISE(ABORT,'incomplete stock opening classification'); END;

  CREATE TRIGGER stock_opening_no_replace BEFORE INSERT ON stock_openings
    WHEN EXISTS(SELECT 1 FROM stock_openings o WHERE o.tenant_id=NEW.tenant_id AND (o.id=NEW.id OR o.command_id=NEW.command_id))
      OR EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id)
    BEGIN SELECT RAISE(ABORT,'stock opening immutable'); END;
  CREATE TRIGGER stock_opening_no_update BEFORE UPDATE ON stock_openings
    BEGIN SELECT RAISE(ABORT,'stock opening immutable'); END;
  CREATE TRIGGER stock_opening_no_delete BEFORE DELETE ON stock_openings
    BEGIN SELECT RAISE(ABORT,'stock opening immutable'); END;

  CREATE TRIGGER stock_opening_line_requires_eligible_product BEFORE INSERT ON stock_opening_lines
    WHEN NOT EXISTS (
      SELECT 1 FROM stock_openings o JOIN stock_products p ON p.tenant_id=o.tenant_id AND p.id=NEW.product_id
      WHERE o.tenant_id=NEW.tenant_id AND o.location_id=NEW.location_id AND o.id=NEW.opening_id
        AND NEW.line_number<o.line_count AND p.unit IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=o.tenant_id AND c.command_id=o.command_id)
    ) OR EXISTS (
      SELECT 1 FROM stock_opening_lines l WHERE l.tenant_id=NEW.tenant_id AND
        ((l.location_id=NEW.location_id AND l.product_id=NEW.product_id)
          OR (l.opening_id=NEW.opening_id AND l.line_number=NEW.line_number) OR l.lot_id=NEW.lot_id)
    ) OR EXISTS (
      SELECT 1 FROM stock_lots l WHERE l.tenant_id=NEW.tenant_id AND l.product_id=NEW.product_id
        AND (l.origin_location_id=NEW.location_id OR EXISTS(
          SELECT 1 FROM stock_movements m WHERE m.tenant_id=l.tenant_id AND m.location_id=NEW.location_id AND m.lot_id=l.id))
    ) BEGIN SELECT RAISE(ABORT,'stock opening product not eligible'); END;
  CREATE TRIGGER stock_opening_line_requires_classification BEFORE INSERT ON stock_opening_lines
    WHEN NOT EXISTS(
      SELECT 1 FROM stock_openings o JOIN stock_opening_classifications k
        ON k.tenant_id=o.tenant_id AND k.location_id=o.location_id AND k.item_group=o.item_group
      JOIN command_audit a ON a.tenant_id=k.tenant_id AND a.location_id=k.location_id AND a.command_id=k.command_id
        AND a.type='stock.opening.classify' AND a.actor_id=k.actor_id AND a.object_id=k.product_id AND a.to_version=k.version
      WHERE o.tenant_id=NEW.tenant_id AND o.location_id=NEW.location_id AND o.id=NEW.opening_id
        AND k.product_id=NEW.product_id AND k.version=NEW.classification_version
        AND k.version=(SELECT max(latest.version) FROM stock_opening_classifications latest
          WHERE latest.tenant_id=k.tenant_id AND latest.location_id=k.location_id AND latest.product_id=k.product_id)
    ) BEGIN SELECT RAISE(ABORT,'stock opening requires current local classification'); END;
  CREATE TRIGGER stock_opening_line_no_update BEFORE UPDATE ON stock_opening_lines
    BEGIN SELECT RAISE(ABORT,'stock opening line immutable'); END;
  CREATE TRIGGER stock_opening_line_no_delete BEFORE DELETE ON stock_opening_lines
    BEGIN SELECT RAISE(ABORT,'stock opening line immutable'); END;

  CREATE TRIGGER stock_opening_movement_requires_act BEFORE INSERT ON stock_movements
    WHEN NEW.kind='stock_opening' AND NOT EXISTS (
      SELECT 1 FROM stock_openings o JOIN stock_opening_lines a ON a.tenant_id=o.tenant_id AND a.opening_id=o.id
      JOIN stock_lots l ON l.tenant_id=a.tenant_id AND l.id=a.lot_id
      WHERE o.tenant_id=NEW.tenant_id AND o.command_id=NEW.command_id AND o.actor_id=NEW.actor_id
        AND o.location_id=NEW.location_id AND o.location_id=NEW.command_location_id
        AND a.lot_id=NEW.lot_id AND a.line_number=NEW.line_number AND a.actual_units=NEW.quantity
        AND l.origin_location_id=o.location_id AND l.product_id=a.product_id AND l.version=1 AND NEW.lot_version=1
        AND l.received_at=o.occurred_at AND l.received_quantity=a.actual_units AND l.quantity_basis='counted'
        AND l.retail_price_minor=a.retail_price_minor AND l.purchase_price_minor IS NULL
        AND NOT EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=o.tenant_id AND c.command_id=o.command_id)
    ) BEGIN SELECT RAISE(ABORT,'stock opening movement requires matching open act'); END;

  CREATE TRIGGER stock_opening_receipt_requires_complete_facts BEFORE INSERT ON commands
    WHEN ((NEW.type='stock.opening.confirm' AND NEW.outcome='applied')
      OR EXISTS(SELECT 1 FROM stock_openings o WHERE o.tenant_id=NEW.tenant_id AND o.command_id=NEW.command_id))
      AND NOT EXISTS(
        SELECT 1 FROM stock_openings o
        WHERE NEW.type='stock.opening.confirm' AND NEW.outcome='applied' AND NEW.expected_version=0 AND NEW.result_version=1
          AND o.tenant_id=NEW.tenant_id AND o.id=NEW.object_id AND o.command_id=NEW.command_id
          AND o.actor_id=NEW.actor_id AND o.location_id=NEW.location_id
          AND (SELECT count(*) FROM stock_opening_lines a WHERE a.tenant_id=o.tenant_id AND a.opening_id=o.id)=o.line_count
          AND (SELECT count(*) FROM stock_movements m WHERE m.tenant_id=o.tenant_id AND m.command_id=o.command_id)
            =(SELECT count(*) FROM stock_opening_lines a WHERE a.tenant_id=o.tenant_id AND a.opening_id=o.id AND a.actual_units>0)
          AND NOT EXISTS(SELECT 1 FROM stock_movements m WHERE m.tenant_id=o.tenant_id AND m.command_id=o.command_id AND m.kind<>'stock_opening')
      ) BEGIN SELECT RAISE(ABORT,'incomplete stock opening'); END;
  CREATE TRIGGER stock_opening_receipt_no_replace BEFORE INSERT ON commands
    WHEN EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id
      AND c.type IN('stock.opening.confirm','stock.opening.classify'))
    BEGIN SELECT RAISE(ABORT,'stock opening receipt immutable'); END;
  CREATE TRIGGER stock_opening_receipt_no_update BEFORE UPDATE ON commands
    WHEN OLD.type IN('stock.opening.confirm','stock.opening.classify') OR NEW.type IN('stock.opening.confirm','stock.opening.classify')
    BEGIN SELECT RAISE(ABORT,'stock opening receipt immutable'); END;
  CREATE TRIGGER stock_opening_receipt_no_delete BEFORE DELETE ON commands
    WHEN OLD.type IN('stock.opening.confirm','stock.opening.classify')
    BEGIN SELECT RAISE(ABORT,'stock opening receipt immutable'); END;
` } as const;
