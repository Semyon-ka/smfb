export default { version: 55, name: 'stock_transfer_surplus_observations', sql: `
  CREATE TABLE stock_transfer_surplus_observations (
    tenant_id TEXT NOT NULL, id TEXT NOT NULL, transfer_id TEXT NOT NULL, line_id TEXT NOT NULL,
    transfer_version INTEGER NOT NULL CHECK(transfer_version BETWEEN 1 AND 9007199254740991),
    location_id TEXT NOT NULL, actor_id TEXT NOT NULL, command_id TEXT NOT NULL,
    units INTEGER NOT NULL CHECK(units BETWEEN 1 AND 2147483647),
    comment TEXT NOT NULL CHECK(length(comment)<=1000),
    recorded_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (tenant_id,id), UNIQUE (tenant_id,command_id),
    FOREIGN KEY (tenant_id,transfer_id,line_id) REFERENCES stock_transfer_lines(tenant_id,transfer_id,id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,transfer_id,transfer_version) REFERENCES stock_transfer_events(tenant_id,transfer_id,version) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX stock_transfer_surplus_list ON stock_transfer_surplus_observations(tenant_id,transfer_id,id);
  CREATE TRIGGER stock_transfer_surplus_destination BEFORE INSERT ON stock_transfer_surplus_observations
    WHEN NOT EXISTS (SELECT 1 FROM stock_transfers WHERE tenant_id=NEW.tenant_id AND id=NEW.transfer_id
      AND destination_location_id=NEW.location_id)
    BEGIN SELECT RAISE(ABORT,'transfer surplus destination required'); END;
  CREATE TRIGGER stock_transfer_surplus_no_replace BEFORE INSERT ON stock_transfer_surplus_observations
    WHEN EXISTS (SELECT 1 FROM stock_transfer_surplus_observations WHERE tenant_id=NEW.tenant_id
      AND (id=NEW.id OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'transfer surplus immutable'); END;
  CREATE TRIGGER stock_transfer_surplus_no_update BEFORE UPDATE ON stock_transfer_surplus_observations
    BEGIN SELECT RAISE(ABORT,'transfer surplus immutable'); END;
  CREATE TRIGGER stock_transfer_surplus_no_delete BEFORE DELETE ON stock_transfer_surplus_observations
    BEGIN SELECT RAISE(ABORT,'transfer surplus immutable'); END;
` } as const;
