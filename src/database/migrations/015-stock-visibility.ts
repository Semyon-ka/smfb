export default {
  version: 15,
  name: 'stock_visibility',
  sql: `CREATE TABLE stock_source_links (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL, source_location_id TEXT NOT NULL,
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id), UNIQUE(tenant_id,location_id,source_location_id),
    CHECK(location_id!=source_location_id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,source_location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE stock_source_revisions (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, link_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    enabled INTEGER NOT NULL CHECK(enabled IN(0,1)), actor_id TEXT NOT NULL, command_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,link_id,version), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,link_id) REFERENCES stock_source_links(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE stock_private_holds (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, lot_id TEXT NOT NULL,
    lot_version INTEGER NOT NULL CHECK(lot_version BETWEEN 2 AND 9007199254740991),
    quantity INTEGER NOT NULL CHECK(quantity BETWEEN 0 AND 2147483647),
    comment TEXT NOT NULL CHECK(length(comment)<=1000), actor_id TEXT NOT NULL, command_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,lot_id,lot_version), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,lot_id) REFERENCES stock_lots(tenant_id,origin_location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER stock_source_link_no_replace BEFORE INSERT ON stock_source_links
    WHEN EXISTS(SELECT 1 FROM stock_source_links WHERE tenant_id=NEW.tenant_id AND
      (id=NEW.id OR (location_id=NEW.location_id AND source_location_id=NEW.source_location_id)))
    BEGIN SELECT RAISE(ABORT,'stock source immutable'); END;
  CREATE TRIGGER stock_source_revision_no_replace BEFORE INSERT ON stock_source_revisions
    WHEN EXISTS(SELECT 1 FROM stock_source_revisions WHERE tenant_id=NEW.tenant_id AND
      ((link_id=NEW.link_id AND version=NEW.version) OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'stock source revision immutable'); END;
  CREATE TRIGGER stock_source_revision_sequence BEFORE INSERT ON stock_source_revisions
    WHEN NEW.version!=coalesce((SELECT MAX(version)+1 FROM stock_source_revisions WHERE tenant_id=NEW.tenant_id AND link_id=NEW.link_id),1)
    BEGIN SELECT RAISE(ABORT,'stock source revision sequence'); END;
  CREATE TRIGGER stock_private_hold_no_replace BEFORE INSERT ON stock_private_holds
    WHEN EXISTS(SELECT 1 FROM stock_private_holds WHERE tenant_id=NEW.tenant_id AND
      ((lot_id=NEW.lot_id AND lot_version=NEW.lot_version) OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'stock hold immutable'); END;
  CREATE TRIGGER stock_private_hold_sequence BEFORE INSERT ON stock_private_holds
    WHEN NOT EXISTS(SELECT 1 FROM stock_lots l JOIN locations p ON p.tenant_id=l.tenant_id AND p.id=l.origin_location_id
      WHERE l.tenant_id=NEW.tenant_id AND l.id=NEW.lot_id AND l.origin_location_id=NEW.location_id
        AND l.version+1=NEW.lot_version AND p.kind='warehouse')
    BEGIN SELECT RAISE(ABORT,'stock hold scope/version'); END;
  CREATE TRIGGER stock_source_link_no_update BEFORE UPDATE ON stock_source_links BEGIN SELECT RAISE(ABORT,'stock source immutable'); END;
  CREATE TRIGGER stock_source_link_no_delete BEFORE DELETE ON stock_source_links BEGIN SELECT RAISE(ABORT,'stock source immutable'); END;
  CREATE TRIGGER stock_source_revision_no_update BEFORE UPDATE ON stock_source_revisions BEGIN SELECT RAISE(ABORT,'stock source revision immutable'); END;
  CREATE TRIGGER stock_source_revision_no_delete BEFORE DELETE ON stock_source_revisions BEGIN SELECT RAISE(ABORT,'stock source revision immutable'); END;
  CREATE TRIGGER stock_private_hold_no_update BEFORE UPDATE ON stock_private_holds BEGIN SELECT RAISE(ABORT,'stock hold immutable'); END;
  CREATE TRIGGER stock_private_hold_no_delete BEFORE DELETE ON stock_private_holds BEGIN SELECT RAISE(ABORT,'stock hold immutable'); END;`,
} as const;
