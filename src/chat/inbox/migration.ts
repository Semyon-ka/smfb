export default {
  version: 23,
  name: 'chat_inbox',
  sql: `CREATE TABLE chat_sources (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, location_id TEXT NOT NULL,
    platform TEXT NOT NULL CHECK(platform IN('telegram','whatsapp','max')), account_id TEXT NOT NULL,
    capabilities TEXT NOT NULL CHECK(json_valid(capabilities)),
    UNIQUE(tenant_id,location_id,platform,account_id), UNIQUE(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id)
  ) STRICT;
  CREATE TABLE chat_identities (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, source_id TEXT NOT NULL,
    peer_id TEXT NOT NULL, chat_id TEXT NOT NULL, display_name TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1 CHECK(version BETWEEN 1 AND 9007199254740991),
    UNIQUE(source_id,peer_id), UNIQUE(source_id,chat_id), UNIQUE(tenant_id,location_id,id), UNIQUE(source_id,id),
    FOREIGN KEY(tenant_id,location_id,source_id) REFERENCES chat_sources(tenant_id,location_id,id)
  ) STRICT;
  CREATE TABLE chat_identity_links (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, identity_id TEXT NOT NULL, customer_id TEXT NOT NULL,
    PRIMARY KEY(identity_id),
    FOREIGN KEY(tenant_id,location_id,identity_id) REFERENCES chat_identities(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,location_id,customer_id) REFERENCES customers(tenant_id,location_id,id)
  ) STRICT;
  CREATE TABLE chat_inbox_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL REFERENCES chat_sources(id),
    event_id TEXT NOT NULL, identity_id TEXT NOT NULL, message_id TEXT,
    revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991), kind TEXT NOT NULL CHECK(kind IN('message','edit','delete','media','unsupported')), fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
    payload TEXT NOT NULL CHECK(json_valid(payload)), body BLOB, body_hash TEXT,
    handling TEXT NOT NULL CHECK(handling IN('applied','unsupported','conflict')),
    occurred_at TEXT, received_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE(source_id,event_id), FOREIGN KEY(source_id,identity_id) REFERENCES chat_identities(source_id,id)
  ) STRICT;
  CREATE INDEX chat_inbox_message ON chat_inbox_events(identity_id,message_id,revision,sequence);
  CREATE TABLE chat_messages (
    identity_id TEXT NOT NULL REFERENCES chat_identities(id), message_id TEXT NOT NULL,
    first_sequence INTEGER NOT NULL, position INTEGER NOT NULL, revision INTEGER NOT NULL,
    text TEXT NOT NULL, media TEXT NOT NULL CHECK(json_valid(media)),
    state TEXT NOT NULL CHECK(state IN('received','edited','deleted','needs_reconciliation')),
    occurred_at TEXT, PRIMARY KEY(identity_id,message_id)
  ) STRICT;
  CREATE TRIGGER chat_source_immutable BEFORE UPDATE ON chat_sources BEGIN SELECT RAISE(ABORT,'source immutable'); END;
  CREATE TRIGGER chat_source_no_replace BEFORE INSERT ON chat_sources WHEN EXISTS(SELECT 1 FROM chat_sources WHERE id=NEW.id OR (tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND platform=NEW.platform AND account_id=NEW.account_id)) BEGIN SELECT RAISE(ABORT,'source immutable'); END;
  CREATE TRIGGER chat_identity_immutable BEFORE UPDATE OF id,tenant_id,location_id,source_id,peer_id,chat_id ON chat_identities BEGIN SELECT RAISE(ABORT,'identity immutable'); END;
  CREATE TRIGGER chat_link_immutable BEFORE UPDATE ON chat_identity_links BEGIN SELECT RAISE(ABORT,'link immutable'); END;`,
} as const;
