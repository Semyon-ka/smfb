import type { Migration } from '../migrate.js';

export default {
  version: 4,
  name: 'command_audit',
  sql: `CREATE TABLE command_audit (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT CHECK (sequence > 0),
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    type TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    from_version INTEGER NOT NULL CHECK (from_version >= 0),
    to_version INTEGER NOT NULL CHECK (to_version = from_version + 1 AND to_version <= 9007199254740991),
    occurred_at TEXT NOT NULL,
    correlation_id TEXT NOT NULL CHECK (length(correlation_id) = 36),
    reason TEXT CHECK (reason IS NULL OR length(reason) <= 1000),
    UNIQUE (tenant_id,command_id),
    FOREIGN KEY (tenant_id,command_id) REFERENCES commands (tenant_id,command_id)
  ) STRICT;
  CREATE INDEX command_audit_object ON command_audit (tenant_id,location_id,object_id,sequence);
  CREATE TRIGGER command_audit_no_update BEFORE UPDATE ON command_audit
    BEGIN SELECT RAISE(ABORT,'AUDIT_IMMUTABLE'); END;
  CREATE TRIGGER command_audit_no_delete BEFORE DELETE ON command_audit
    BEGIN SELECT RAISE(ABORT,'AUDIT_IMMUTABLE'); END;
  -- REPLACE can skip delete triggers with recursive_triggers=OFF. Guard both unique keys before insertion.
  CREATE TRIGGER command_audit_no_replace BEFORE INSERT ON command_audit
    WHEN EXISTS (SELECT 1 FROM command_audit WHERE sequence=NEW.sequence
      OR (tenant_id=NEW.tenant_id AND command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'AUDIT_IMMUTABLE'); END;
  CREATE TRIGGER command_audit_requires_receipt BEFORE INSERT ON command_audit
    WHEN NOT EXISTS (SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id
      AND location_id=NEW.location_id AND actor_id=NEW.actor_id AND type=NEW.type AND object_id=NEW.object_id
      AND expected_version=NEW.from_version AND result_version=NEW.to_version AND occurred_at=NEW.occurred_at
      AND outcome='applied')
    BEGIN SELECT RAISE(ABORT,'AUDIT_RECEIPT_REQUIRED'); END;`,
} satisfies Migration;
