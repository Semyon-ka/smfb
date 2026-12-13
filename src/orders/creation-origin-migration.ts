import type { Migration } from '../database/migrate.js';

export default {
  version: 75,
  name: 'order_creation_origins',
  sql: `CREATE TABLE order_creation_origins (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, order_id TEXT NOT NULL, command_id TEXT NOT NULL,
    kind TEXT NOT NULL, source_id TEXT, identity_id TEXT,
    PRIMARY KEY (tenant_id,order_id), UNIQUE (tenant_id,command_id),
    CHECK ((kind='staff_manual' AND source_id IS NULL AND identity_id IS NULL)
      OR (kind='staff_conversation' AND source_id IS NOT NULL AND identity_id IS NOT NULL)),
    FOREIGN KEY (tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,command_id) REFERENCES order_events(tenant_id,command_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,location_id,source_id) REFERENCES chat_sources(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY (source_id,identity_id) REFERENCES chat_identities(source_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TRIGGER order_creation_origin_only_create BEFORE INSERT ON order_creation_origins
    WHEN NOT EXISTS (SELECT 1 FROM order_events WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id
      AND order_id=NEW.order_id AND command_id=NEW.command_id AND kind='created')
      OR EXISTS (SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
      OR EXISTS (SELECT 1 FROM order_creation_origins WHERE tenant_id=NEW.tenant_id
        AND (order_id=NEW.order_id OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'order creation origin requires a new create event'); END;
  CREATE TRIGGER order_creation_origin_no_update BEFORE UPDATE ON order_creation_origins
    BEGIN SELECT RAISE(ABORT,'order creation origin immutable'); END;
  CREATE TRIGGER order_creation_origin_no_delete BEFORE DELETE ON order_creation_origins
    BEGIN SELECT RAISE(ABORT,'order creation origin retained'); END;`,
} satisfies Migration;
