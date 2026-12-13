import type {Migration} from '../database/migrate.js';

export default {
  version: 70,
  name: 'cash_internal_movements',
  sql: `ALTER TABLE cash_counts ADD COLUMN internal_movement_cursor INTEGER NOT NULL DEFAULT 0
    CHECK(internal_movement_cursor BETWEEN 0 AND 9007199254740991);

  CREATE TABLE cash_internal_movements (
    sequence INTEGER PRIMARY KEY CHECK(sequence BETWEEN 1 AND 9007199254740991),
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    register_id TEXT NOT NULL,
    period_id TEXT NOT NULL,
    workday_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('deposit','withdrawal','expense')),
    method TEXT NOT NULL CHECK(method IN ('cash','transfer')),
    amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
    purpose TEXT NOT NULL CHECK(length(trim(purpose)) BETWEEN 1 AND 1000 AND instr(purpose,char(0))=0),
    comment TEXT NOT NULL CHECK(length(comment)<=1000 AND instr(comment,char(0))=0),
    settings_document_id TEXT NOT NULL,
    settings_version INTEGER NOT NULL,
    occurred_at TEXT NOT NULL,
    UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,register_id) REFERENCES cash_registers(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,location_id,period_id) REFERENCES cash_periods(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,period_id,actor_id,workday_id) REFERENCES cash_participations(tenant_id,period_id,actor_id,workday_id),
    FOREIGN KEY(tenant_id,location_id,settings_document_id) REFERENCES settings_documents(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,settings_document_id,settings_version) REFERENCES settings_revisions(tenant_id,document_id,version),
    FOREIGN KEY(tenant_id,command_id) REFERENCES cash_events(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(tenant_id,command_id) REFERENCES command_audit(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE INDEX cash_internal_movements_scope ON cash_internal_movements(tenant_id,location_id,sequence);

  CREATE TRIGGER cash_internal_movement_no_update BEFORE UPDATE ON cash_internal_movements
    BEGIN SELECT RAISE(ABORT,'CASH_INTERNAL_MOVEMENT_IMMUTABLE'); END;
  CREATE TRIGGER cash_internal_movement_no_delete BEFORE DELETE ON cash_internal_movements
    BEGIN SELECT RAISE(ABORT,'CASH_INTERNAL_MOVEMENT_IMMUTABLE'); END;
  CREATE TRIGGER cash_internal_movement_append BEFORE INSERT ON cash_internal_movements
    WHEN EXISTS (SELECT 1 FROM cash_internal_movements WHERE sequence=NEW.sequence)
      OR EXISTS (SELECT 1 FROM cash_internal_movements WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
      OR EXISTS (SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
    BEGIN SELECT RAISE(ABORT,'CASH_INTERNAL_MOVEMENT_APPEND_REQUIRED'); END;

  CREATE TRIGGER cash_internal_movement_receipt BEFORE INSERT ON commands
    WHEN (NEW.type='cash.movement.record' AND NEW.outcome='applied' AND NOT EXISTS (
      SELECT 1 FROM cash_internal_movements m
      JOIN cash_events e ON e.tenant_id=m.tenant_id AND e.command_id=m.command_id
        AND e.location_id=m.location_id AND e.register_id=m.register_id AND e.period_id=m.period_id
        AND e.actor_id=m.actor_id AND e.workday_id=m.workday_id AND e.occurred_at=m.occurred_at
      WHERE m.tenant_id=NEW.tenant_id AND m.command_id=NEW.command_id AND m.actor_id=NEW.actor_id
        AND m.location_id=NEW.location_id AND m.register_id=NEW.object_id
        AND e.kind=NEW.type AND e.version=NEW.result_version AND e.version=NEW.expected_version+1
    )) OR ((NEW.type<>'cash.movement.record' OR NEW.outcome<>'applied') AND EXISTS (
      SELECT 1 FROM cash_internal_movements WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id
    ))
    BEGIN SELECT RAISE(ABORT,'CASH_INTERNAL_MOVEMENT_RECEIPT_REQUIRED'); END;
  CREATE TRIGGER cash_internal_movement_receipt_no_replace BEFORE INSERT ON commands
    WHEN EXISTS (SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id
      AND type='cash.movement.record')
    BEGIN SELECT RAISE(ABORT,'CASH_INTERNAL_MOVEMENT_IMMUTABLE'); END;
  CREATE TRIGGER cash_internal_movement_receipt_no_update BEFORE UPDATE ON commands
    WHEN OLD.type='cash.movement.record' OR NEW.type='cash.movement.record'
    BEGIN SELECT RAISE(ABORT,'CASH_INTERNAL_MOVEMENT_IMMUTABLE'); END;
  CREATE TRIGGER cash_internal_movement_receipt_no_delete BEFORE DELETE ON commands
    WHEN OLD.type='cash.movement.record'
    BEGIN SELECT RAISE(ABORT,'CASH_INTERNAL_MOVEMENT_IMMUTABLE'); END;`,
} satisfies Migration;
