// Bundled migration 18. The application registers this unchanged SQL after versions 1–17.
// Explicit migrate() applies it; reads, API construction and bootstrap never migrate implicitly.
export default {
  version: 18,
  name: 'order_drafts',
  sql: `CREATE TABLE order_numbers (
    tenant_id TEXT PRIMARY KEY,
    last_number INTEGER NOT NULL CHECK(last_number BETWEEN 0 AND 9007199254740991),
    FOREIGN KEY(tenant_id) REFERENCES organizations(id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TABLE orders (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL,
    number INTEGER NOT NULL CHECK(number BETWEEN 1 AND 9007199254740991),
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    stage TEXT NOT NULL CHECK(stage IN('draft','cancelled')),
    customer_id TEXT,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL,
    cancelled_by TEXT, cancelled_at TEXT, cancel_reason TEXT, cancel_comment TEXT,
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id), UNIQUE(tenant_id,number),
    CHECK((stage='draft' AND cancelled_by IS NULL AND cancelled_at IS NULL AND cancel_reason IS NULL AND cancel_comment IS NULL)
      OR (stage='cancelled' AND cancelled_by IS NOT NULL AND cancelled_at IS NOT NULL
        AND cancel_reason IS NOT NULL AND cancel_reason IN('price','payment_not_received','cannot_fulfil','customer_changed_mind','created_by_mistake','other')
        AND cancel_comment IS NOT NULL AND length(cancel_comment)<=900
        AND (cancel_reason!='other' OR length(trim(cancel_comment))>0))),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,customer_id) REFERENCES customers(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,created_by) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,cancelled_by) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE INDEX order_draft_list ON orders(tenant_id,location_id,stage,number);
  CREATE TABLE order_events (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, order_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    command_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('created','cancelled')),
    actor_id TEXT NOT NULL, occurred_at TEXT NOT NULL, reason TEXT, comment TEXT,
    PRIMARY KEY(tenant_id,order_id,version), UNIQUE(tenant_id,command_id),
    CHECK((kind='created' AND version=1 AND reason IS NULL AND comment IS NULL)
      OR (kind='cancelled' AND version>1 AND reason IS NOT NULL
        AND reason IN('price','payment_not_received','cannot_fulfil','customer_changed_mind','created_by_mistake','other')
        AND comment IS NOT NULL AND length(comment)<=900 AND (reason!='other' OR length(trim(comment))>0))),
    FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE TRIGGER order_numbers_no_replace BEFORE INSERT ON order_numbers
    WHEN EXISTS(SELECT 1 FROM order_numbers WHERE tenant_id=NEW.tenant_id)
    BEGIN SELECT RAISE(ABORT,'order counter immutable'); END;
  CREATE TRIGGER order_numbers_monotonic BEFORE UPDATE ON order_numbers
    WHEN NEW.tenant_id!=OLD.tenant_id OR NEW.last_number!=OLD.last_number+1
    BEGIN SELECT RAISE(ABORT,'order counter monotonic'); END;
  CREATE TRIGGER order_numbers_no_delete BEFORE DELETE ON order_numbers
    BEGIN SELECT RAISE(ABORT,'order counter retained'); END;
  CREATE TRIGGER order_no_replace BEFORE INSERT ON orders
    WHEN EXISTS(SELECT 1 FROM orders WHERE tenant_id=NEW.tenant_id AND (id=NEW.id OR number=NEW.number))
    BEGIN SELECT RAISE(ABORT,'order identity immutable'); END;
  CREATE TRIGGER order_identity_immutable BEFORE UPDATE OF tenant_id,location_id,id,number,created_by,created_at ON orders
    BEGIN SELECT RAISE(ABORT,'order identity immutable'); END;
  CREATE TRIGGER order_no_delete BEFORE DELETE ON orders
    BEGIN SELECT RAISE(ABORT,'numbered order retained'); END;
  CREATE TRIGGER order_event_no_replace BEFORE INSERT ON order_events
    WHEN EXISTS(SELECT 1 FROM order_events WHERE tenant_id=NEW.tenant_id AND
      ((order_id=NEW.order_id AND version=NEW.version) OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'order history immutable'); END;
  CREATE TRIGGER order_event_no_update BEFORE UPDATE ON order_events
    BEGIN SELECT RAISE(ABORT,'order history immutable'); END;
  CREATE TRIGGER order_event_no_delete BEFORE DELETE ON order_events
    BEGIN SELECT RAISE(ABORT,'order history immutable'); END;`,
} as const;
