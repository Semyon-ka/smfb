export default {
  version: 12,
  name: 'customer_contacts',
  sql: `CREATE TABLE customers (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    first_name TEXT NOT NULL, last_name TEXT NOT NULL, name_search TEXT NOT NULL, note TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TABLE customer_phones (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, customer_id TEXT NOT NULL, phone TEXT NOT NULL,
    position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 7),
    PRIMARY KEY(tenant_id,customer_id,phone), UNIQUE(tenant_id,customer_id,position),
    FOREIGN KEY(tenant_id,location_id,customer_id) REFERENCES customers(tenant_id,location_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE INDEX customer_phone_search ON customer_phones(tenant_id,location_id,phone,customer_id);
  CREATE INDEX customer_point_search ON customers(tenant_id,location_id,id);
  CREATE TABLE telegram_connections (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL, available INTEGER NOT NULL CHECK(available IN(0,1)),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TABLE telegram_dialogs (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL, connection_id TEXT NOT NULL,
    peer_id TEXT NOT NULL, chat_id TEXT NOT NULL, username TEXT, display_name TEXT NOT NULL,
    available INTEGER NOT NULL CHECK(available IN(0,1)),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id),
    UNIQUE(tenant_id,connection_id,peer_id), UNIQUE(tenant_id,connection_id,chat_id),
    FOREIGN KEY(tenant_id,location_id,connection_id) REFERENCES telegram_connections(tenant_id,location_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TABLE customer_telegram_links (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, customer_id TEXT NOT NULL, dialog_id TEXT NOT NULL,
    PRIMARY KEY(tenant_id,dialog_id),
    FOREIGN KEY(tenant_id,location_id,customer_id) REFERENCES customers(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,dialog_id) REFERENCES telegram_dialogs(tenant_id,location_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE INDEX customer_link_search ON customer_telegram_links(tenant_id,customer_id,dialog_id);
  CREATE TRIGGER customer_no_replace BEFORE INSERT ON customers
    WHEN EXISTS(SELECT 1 FROM customers WHERE tenant_id=NEW.tenant_id AND id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'customer identity immutable'); END;
  CREATE TRIGGER telegram_connection_no_replace BEFORE INSERT ON telegram_connections
    WHEN EXISTS(SELECT 1 FROM telegram_connections WHERE tenant_id=NEW.tenant_id AND id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'connection identity immutable'); END;
  CREATE TRIGGER telegram_dialog_no_replace BEFORE INSERT ON telegram_dialogs
    WHEN EXISTS(SELECT 1 FROM telegram_dialogs WHERE tenant_id=NEW.tenant_id AND
      (id=NEW.id OR (connection_id=NEW.connection_id AND (peer_id=NEW.peer_id OR chat_id=NEW.chat_id))))
    BEGIN SELECT RAISE(ABORT,'dialog identity immutable'); END;
  CREATE TRIGGER customer_link_no_replace BEFORE INSERT ON customer_telegram_links
    WHEN EXISTS(SELECT 1 FROM customer_telegram_links WHERE tenant_id=NEW.tenant_id AND dialog_id=NEW.dialog_id)
    BEGIN SELECT RAISE(ABORT,'customer link immutable'); END;
  CREATE TRIGGER customer_link_no_update BEFORE UPDATE ON customer_telegram_links
    BEGIN SELECT RAISE(ABORT,'customer link immutable'); END;
  CREATE TRIGGER customer_scope_immutable BEFORE UPDATE OF tenant_id,location_id,id ON customers
    BEGIN SELECT RAISE(ABORT,'customer scope immutable'); END;
  CREATE TRIGGER telegram_connection_scope_immutable BEFORE UPDATE OF tenant_id,location_id,id ON telegram_connections
    BEGIN SELECT RAISE(ABORT,'connection scope immutable'); END;
  CREATE TRIGGER telegram_identity_immutable BEFORE UPDATE OF tenant_id,location_id,id,connection_id,peer_id,chat_id ON telegram_dialogs
    BEGIN SELECT RAISE(ABORT,'dialog identity immutable'); END;`,
} as const;
