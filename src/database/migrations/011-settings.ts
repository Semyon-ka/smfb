export default {
  version: 11,
  name: 'settings_revisions',
  sql: `CREATE TABLE settings_documents (
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    id TEXT NOT NULL,
    PRIMARY KEY (tenant_id,id),
    UNIQUE (tenant_id,location_id),
    UNIQUE (tenant_id,location_id,id),
    FOREIGN KEY (tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TABLE settings_revisions (
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    configuration TEXT NOT NULL CHECK (json_valid(configuration) AND json_type(configuration)='object'),
    actor_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (tenant_id,document_id,version),
    UNIQUE (tenant_id,command_id),
    FOREIGN KEY (tenant_id,location_id,document_id) REFERENCES settings_documents(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE TRIGGER settings_documents_no_replace BEFORE INSERT ON settings_documents
  WHEN EXISTS (SELECT 1 FROM settings_documents WHERE tenant_id=NEW.tenant_id AND (id=NEW.id OR location_id=NEW.location_id))
  BEGIN SELECT RAISE(ABORT,'settings immutable'); END;
  CREATE TRIGGER settings_revisions_no_replace BEFORE INSERT ON settings_revisions
  WHEN EXISTS (SELECT 1 FROM settings_revisions WHERE tenant_id=NEW.tenant_id AND
    ((document_id=NEW.document_id AND version=NEW.version) OR command_id=NEW.command_id))
  BEGIN SELECT RAISE(ABORT,'settings immutable'); END;
  CREATE TRIGGER settings_documents_no_update BEFORE UPDATE ON settings_documents BEGIN SELECT RAISE(ABORT,'settings immutable'); END;
  CREATE TRIGGER settings_documents_no_delete BEFORE DELETE ON settings_documents BEGIN SELECT RAISE(ABORT,'settings immutable'); END;
  CREATE TRIGGER settings_revisions_no_update BEFORE UPDATE ON settings_revisions BEGIN SELECT RAISE(ABORT,'settings immutable'); END;
  CREATE TRIGGER settings_revisions_no_delete BEFORE DELETE ON settings_revisions BEGIN SELECT RAISE(ABORT,'settings immutable'); END;`,
} as const;
