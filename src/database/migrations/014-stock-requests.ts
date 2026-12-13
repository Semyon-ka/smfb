export default {
  version: 14,
  name: 'stock_requests',
  sql: `CREATE TABLE stock_requests (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL,
    lines TEXT NOT NULL CHECK(coalesce(json_valid(lines) AND json_type(lines)='array' AND json_array_length(lines) BETWEEN 1 AND 50,0)),
    name_search TEXT NOT NULL, needed_at TEXT,
    created_by TEXT NOT NULL, command_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,created_by) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,created_by,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE stock_request_events (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, request_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    action TEXT NOT NULL CHECK(action IN('create','comment','state','progress')),
    status TEXT NOT NULL CHECK(status IN('open','in_progress','closed','cancelled')),
    fulfilled TEXT NOT NULL CHECK(coalesce(json_valid(fulfilled) AND json_type(fulfilled)='array' AND json_array_length(fulfilled) BETWEEN 1 AND 50,0)),
    comment TEXT NOT NULL CHECK(length(comment)<=2000), actor_id TEXT NOT NULL, command_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,request_id,version), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,request_id) REFERENCES stock_requests(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX stock_request_point ON stock_requests(tenant_id,location_id,id);
  CREATE TRIGGER stock_request_no_replace BEFORE INSERT ON stock_requests
    WHEN EXISTS(SELECT 1 FROM stock_requests WHERE tenant_id=NEW.tenant_id AND (id=NEW.id OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'request immutable'); END;
  CREATE TRIGGER stock_request_event_no_replace BEFORE INSERT ON stock_request_events
    WHEN EXISTS(SELECT 1 FROM stock_request_events WHERE tenant_id=NEW.tenant_id AND
      ((request_id=NEW.request_id AND version=NEW.version) OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'request event immutable'); END;
  CREATE TRIGGER stock_request_event_sequence BEFORE INSERT ON stock_request_events
    WHEN NEW.version != coalesce((SELECT MAX(version)+1 FROM stock_request_events WHERE tenant_id=NEW.tenant_id AND request_id=NEW.request_id),1)
      OR (NEW.version=1 AND (NEW.action!='create' OR NEW.status!='open' OR NOT EXISTS(SELECT 1 FROM stock_requests
        WHERE tenant_id=NEW.tenant_id AND id=NEW.request_id AND command_id=NEW.command_id AND created_by=NEW.actor_id)))
      OR (NEW.version>1 AND NEW.action='create')
    BEGIN SELECT RAISE(ABORT,'request event sequence'); END;
  CREATE TRIGGER stock_request_no_update BEFORE UPDATE ON stock_requests BEGIN SELECT RAISE(ABORT,'request immutable'); END;
  CREATE TRIGGER stock_request_no_delete BEFORE DELETE ON stock_requests BEGIN SELECT RAISE(ABORT,'request immutable'); END;
  CREATE TRIGGER stock_request_event_no_update BEFORE UPDATE ON stock_request_events BEGIN SELECT RAISE(ABORT,'request event immutable'); END;
  CREATE TRIGGER stock_request_event_no_delete BEFORE DELETE ON stock_request_events BEGIN SELECT RAISE(ABORT,'request event immutable'); END;`,
} as const;
