export default {
  version: 51,
  name: 'delivery_calendar',
  sql: `CREATE TABLE delivery_calendar_documents (
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    id TEXT NOT NULL,
    PRIMARY KEY (tenant_id,id),
    UNIQUE (tenant_id,location_id),
    UNIQUE (tenant_id,location_id,id),
    FOREIGN KEY (tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TABLE delivery_calendar_revisions (
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    schedule TEXT NOT NULL CHECK (json_valid(schedule) AND json_type(schedule)='array' AND length(CAST(schedule AS BLOB))<=12288),
    actor_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    PRIMARY KEY (tenant_id,document_id,version),
    UNIQUE (tenant_id,command_id),
    FOREIGN KEY (tenant_id,location_id,document_id) REFERENCES delivery_calendar_documents(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,command_id) REFERENCES command_audit(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  -- The command runner inserts the revision before its receipt and audit. A committed revision
  -- needs the audit row, which already checks the applied receipt and both versions.
  CREATE TRIGGER delivery_calendar_revision_audit_scope BEFORE INSERT ON delivery_calendar_revisions
  WHEN EXISTS (SELECT 1 FROM command_audit a WHERE a.tenant_id=NEW.tenant_id AND a.command_id=NEW.command_id AND
    (a.type<>'settings.delivery.calendar.replace' OR a.location_id<>NEW.location_id OR a.object_id<>NEW.document_id
      OR a.actor_id<>NEW.actor_id OR a.to_version<>NEW.version))
  BEGIN SELECT RAISE(ABORT,'DELIVERY_CALENDAR_AUDIT_MISMATCH'); END;
  CREATE TRIGGER delivery_calendar_audit_scope BEFORE INSERT ON command_audit
  WHEN EXISTS (SELECT 1 FROM delivery_calendar_revisions r WHERE r.tenant_id=NEW.tenant_id AND r.command_id=NEW.command_id AND
    (NEW.type<>'settings.delivery.calendar.replace' OR NEW.location_id<>r.location_id OR NEW.object_id<>r.document_id
      OR NEW.actor_id<>r.actor_id OR NEW.to_version<>r.version))
  BEGIN SELECT RAISE(ABORT,'DELIVERY_CALENDAR_AUDIT_MISMATCH'); END;
  -- Audit facts are immutable. Protect calendar receipts from insertion onward, also when audit is copied before its revision.
  CREATE TRIGGER delivery_calendar_command_no_replace BEFORE INSERT ON commands
  WHEN EXISTS (SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id
    AND c.type='settings.delivery.calendar.replace')
  BEGIN SELECT RAISE(ABORT,'DELIVERY_CALENDAR_COMMAND_IMMUTABLE'); END;
  CREATE TRIGGER delivery_calendar_command_no_update BEFORE UPDATE ON commands
  WHEN OLD.type='settings.delivery.calendar.replace' OR NEW.type='settings.delivery.calendar.replace' OR
    EXISTS (SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id
      AND c.type='settings.delivery.calendar.replace')
  BEGIN SELECT RAISE(ABORT,'DELIVERY_CALENDAR_COMMAND_IMMUTABLE'); END;
  CREATE TRIGGER delivery_calendar_command_no_delete BEFORE DELETE ON commands
  WHEN OLD.type='settings.delivery.calendar.replace'
  BEGIN SELECT RAISE(ABORT,'DELIVERY_CALENDAR_COMMAND_IMMUTABLE'); END;
  CREATE TRIGGER delivery_calendar_document_no_replace BEFORE INSERT ON delivery_calendar_documents
  WHEN EXISTS (SELECT 1 FROM delivery_calendar_documents WHERE tenant_id=NEW.tenant_id AND (id=NEW.id OR location_id=NEW.location_id))
  BEGIN SELECT RAISE(ABORT,'delivery calendar document immutable'); END;
  CREATE TRIGGER delivery_calendar_revision_no_replace BEFORE INSERT ON delivery_calendar_revisions
  WHEN EXISTS (SELECT 1 FROM delivery_calendar_revisions WHERE tenant_id=NEW.tenant_id AND
    ((document_id=NEW.document_id AND version=NEW.version) OR command_id=NEW.command_id))
  BEGIN SELECT RAISE(ABORT,'delivery calendar revision immutable'); END;
  CREATE TRIGGER delivery_calendar_revision_sequence BEFORE INSERT ON delivery_calendar_revisions
  WHEN NEW.version<>1+coalesce((SELECT max(version) FROM delivery_calendar_revisions
    WHERE tenant_id=NEW.tenant_id AND document_id=NEW.document_id),0)
  BEGIN SELECT RAISE(ABORT,'delivery calendar revision sequence'); END;
  CREATE TRIGGER delivery_calendar_document_no_update BEFORE UPDATE ON delivery_calendar_documents BEGIN SELECT RAISE(ABORT,'delivery calendar document immutable'); END;
  CREATE TRIGGER delivery_calendar_document_no_delete BEFORE DELETE ON delivery_calendar_documents BEGIN SELECT RAISE(ABORT,'delivery calendar document retained'); END;
  CREATE TRIGGER delivery_calendar_revision_no_update BEFORE UPDATE ON delivery_calendar_revisions BEGIN SELECT RAISE(ABORT,'delivery calendar revision immutable'); END;
  CREATE TRIGGER delivery_calendar_revision_no_delete BEFORE DELETE ON delivery_calendar_revisions BEGIN SELECT RAISE(ABORT,'delivery calendar revision retained'); END;`,
} as const;
