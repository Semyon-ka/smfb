export default {
  version: 13,
  name: 'stock_core',
  sql: `CREATE TABLE stock_products (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    name TEXT NOT NULL, description TEXT NOT NULL, category TEXT NOT NULL, properties TEXT NOT NULL CHECK(json_valid(properties)),
    unit TEXT CHECK(unit IN('piece','sheet')), created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id) REFERENCES organizations(id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TABLE stock_lots (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, origin_location_id TEXT NOT NULL, product_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991), received_at TEXT NOT NULL,
    received_quantity INTEGER NOT NULL CHECK(received_quantity BETWEEN 1 AND 2147483647),
    quantity_basis TEXT NOT NULL CHECK(quantity_basis IN('counted','estimated')),
    retail_price_minor TEXT NOT NULL, purchase_price_minor TEXT,
    created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,origin_location_id,id),
    FOREIGN KEY(tenant_id,origin_location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,product_id) REFERENCES stock_products(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE INDEX stock_lot_product ON stock_lots(tenant_id,origin_location_id,product_id,received_at,id);
  CREATE UNIQUE INDEX commands_stock_identity ON commands(tenant_id,command_id,actor_id,location_id);
  CREATE TABLE stock_movements (
    sequence INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, lot_id TEXT NOT NULL,
    command_id TEXT NOT NULL, actor_id TEXT NOT NULL, lot_version INTEGER NOT NULL CHECK(lot_version > 0),
    line_number INTEGER NOT NULL DEFAULT 0 CHECK(line_number BETWEEN 0 AND 9999),
    kind TEXT NOT NULL CHECK(kind IN('receipt','allocate','release','dispatch','write_off')),
    quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 2147483647), input_quantity TEXT NOT NULL CHECK(json_valid(input_quantity)),
    from_kind TEXT CHECK(from_kind IN('free','assembly','reserved','transit')), from_ref TEXT, from_used INTEGER CHECK(from_used IN(0,1)),
    to_kind TEXT CHECK(to_kind IN('free','assembly','reserved','transit')), to_ref TEXT, to_used INTEGER CHECK(to_used IN(0,1)),
    reason TEXT NOT NULL, occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    CHECK((from_kind IS NULL AND from_ref IS NULL AND from_used IS NULL) OR (from_kind IS NOT NULL AND from_used IS NOT NULL AND ((from_kind='free' AND from_ref IS NULL) OR (from_kind!='free' AND from_ref IS NOT NULL)))),
    CHECK((to_kind IS NULL AND to_ref IS NULL AND to_used IS NULL) OR (to_kind IS NOT NULL AND to_used IS NOT NULL AND ((to_kind='free' AND to_ref IS NULL) OR (to_kind!='free' AND to_ref IS NOT NULL)))),
    CHECK(coalesce((kind='receipt' AND from_kind IS NULL AND to_kind='free') OR (kind='write_off' AND from_kind IS NOT NULL AND to_kind IS NULL) OR (kind IN('allocate','release','dispatch') AND from_kind IS NOT NULL AND to_kind IS NOT NULL),0)),
    UNIQUE(tenant_id,command_id,line_number), UNIQUE(tenant_id,lot_id,lot_version,line_number),
    FOREIGN KEY(tenant_id,lot_id) REFERENCES stock_lots(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE INDEX stock_movement_lot ON stock_movements(tenant_id,location_id,lot_id,sequence);
  CREATE TRIGGER stock_product_no_replace BEFORE INSERT ON stock_products
    WHEN EXISTS(SELECT 1 FROM stock_products WHERE tenant_id=NEW.tenant_id AND id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'stock product identity immutable'); END;
  CREATE TRIGGER stock_product_identity BEFORE UPDATE OF tenant_id,id,unit,created_at ON stock_products
    BEGIN SELECT RAISE(ABORT,'stock product identity immutable'); END;
  CREATE TRIGGER stock_product_no_delete BEFORE DELETE ON stock_products
    BEGIN SELECT RAISE(ABORT,'stock product history immutable'); END;
  CREATE TRIGGER stock_lot_no_replace BEFORE INSERT ON stock_lots
    WHEN EXISTS(SELECT 1 FROM stock_lots WHERE tenant_id=NEW.tenant_id AND id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'stock lot identity immutable'); END;
  CREATE TRIGGER stock_lot_identity BEFORE UPDATE OF tenant_id,id,origin_location_id,product_id,received_at,received_quantity,quantity_basis,retail_price_minor,purchase_price_minor,created_at ON stock_lots
    BEGIN SELECT RAISE(ABORT,'stock lot origin immutable'); END;
  CREATE TRIGGER stock_lot_no_delete BEFORE DELETE ON stock_lots
    BEGIN SELECT RAISE(ABORT,'stock lot history immutable'); END;
  CREATE TRIGGER stock_movement_no_replace BEFORE INSERT ON stock_movements
    WHEN EXISTS(SELECT 1 FROM stock_movements WHERE sequence=NEW.sequence OR (tenant_id=NEW.tenant_id AND line_number=NEW.line_number AND (command_id=NEW.command_id OR (lot_id=NEW.lot_id AND lot_version=NEW.lot_version))))
    BEGIN SELECT RAISE(ABORT,'stock movement immutable'); END;
  CREATE TRIGGER stock_movement_no_update BEFORE UPDATE ON stock_movements
    BEGIN SELECT RAISE(ABORT,'stock movement immutable'); END;
  CREATE TRIGGER stock_movement_no_delete BEFORE DELETE ON stock_movements
    BEGIN SELECT RAISE(ABORT,'stock movement immutable'); END;`,
} as const;
