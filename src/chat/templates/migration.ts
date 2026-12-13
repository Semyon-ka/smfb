export default {
  version: 26,
  name: 'chat_templates',
  sql: `CREATE TABLE chat_template_catalogs (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL,
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id), UNIQUE(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE chat_template_revisions (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, catalog_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    templates TEXT NOT NULL CHECK(json_valid(templates) AND json_type(templates)='array'),
    actor_id TEXT NOT NULL, command_id TEXT NOT NULL,
    PRIMARY KEY(tenant_id,catalog_id,version), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,catalog_id) REFERENCES chat_template_catalogs(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER chat_template_catalogs_no_replace BEFORE INSERT ON chat_template_catalogs
    WHEN EXISTS(SELECT 1 FROM chat_template_catalogs WHERE tenant_id=NEW.tenant_id AND (id=NEW.id OR location_id=NEW.location_id))
    BEGIN SELECT RAISE(ABORT,'chat templates immutable'); END;
  CREATE TRIGGER chat_template_revisions_no_replace BEFORE INSERT ON chat_template_revisions
    WHEN EXISTS(SELECT 1 FROM chat_template_revisions WHERE tenant_id=NEW.tenant_id AND
      ((catalog_id=NEW.catalog_id AND version=NEW.version) OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'chat templates immutable'); END;
  CREATE TRIGGER chat_template_catalogs_no_update BEFORE UPDATE ON chat_template_catalogs BEGIN SELECT RAISE(ABORT,'chat templates immutable'); END;
  CREATE TRIGGER chat_template_catalogs_no_delete BEFORE DELETE ON chat_template_catalogs BEGIN SELECT RAISE(ABORT,'chat templates immutable'); END;
  CREATE TRIGGER chat_template_revisions_no_update BEFORE UPDATE ON chat_template_revisions BEGIN SELECT RAISE(ABORT,'chat templates immutable'); END;
  CREATE TRIGGER chat_template_revisions_no_delete BEFORE DELETE ON chat_template_revisions BEGIN SELECT RAISE(ABORT,'chat templates immutable'); END;`,
} as const;
