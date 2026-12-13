export default {
  version: 27,
  name: 'stock_price_revisions',
  sql: `CREATE TABLE stock_price_revisions (
    sequence INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, lot_id TEXT NOT NULL,
    lot_version INTEGER NOT NULL CHECK(lot_version BETWEEN 2 AND 9007199254740991),
    field TEXT NOT NULL CHECK(field IN('retail','purchase')),
    old_price_minor TEXT, new_price_minor TEXT,
    actor_id TEXT NOT NULL, command_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    CHECK(field='purchase' OR (old_price_minor IS NOT NULL AND new_price_minor IS NOT NULL)),
    CHECK(old_price_minor IS NULL OR (length(old_price_minor) BETWEEN 1 AND 19 AND old_price_minor NOT GLOB '*[^0-9]*' AND (length(old_price_minor)=1 OR substr(old_price_minor,1,1)!='0') AND (length(old_price_minor)<19 OR old_price_minor<='9223372036854775807'))),
    CHECK(new_price_minor IS NULL OR (length(new_price_minor) BETWEEN 1 AND 19 AND new_price_minor NOT GLOB '*[^0-9]*' AND (length(new_price_minor)=1 OR substr(new_price_minor,1,1)!='0') AND (length(new_price_minor)<19 OR new_price_minor<='9223372036854775807'))),
    UNIQUE(tenant_id,lot_id,lot_version), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,lot_id) REFERENCES stock_lots(tenant_id,origin_location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE INDEX stock_price_lot ON stock_price_revisions(tenant_id,lot_id,field,lot_version);
  CREATE TRIGGER stock_price_no_replace BEFORE INSERT ON stock_price_revisions
    WHEN EXISTS(SELECT 1 FROM stock_price_revisions WHERE sequence=NEW.sequence OR (tenant_id=NEW.tenant_id AND (command_id=NEW.command_id OR (lot_id=NEW.lot_id AND lot_version=NEW.lot_version))))
    BEGIN SELECT RAISE(ABORT,'stock price history immutable'); END;
  CREATE TRIGGER stock_price_no_update BEFORE UPDATE ON stock_price_revisions
    BEGIN SELECT RAISE(ABORT,'stock price history immutable'); END;
  CREATE TRIGGER stock_price_no_delete BEFORE DELETE ON stock_price_revisions
    BEGIN SELECT RAISE(ABORT,'stock price history immutable'); END;`,
} as const;
