import physicalCounts from '../counts/migration.js';

function section(sql: string, start: string, end?: string): string {
  const first = sql.indexOf(start), last = end ? sql.indexOf(end, first + start.length) : sql.length;
  if (first < 0 || last < 0) throw new Error('WRITEOFF_CORRECTION_LEDGER_SOURCE_CHANGED');
  return sql.slice(first, last);
}
function replaceOnce(sql: string, marker: string, replacement: string): string {
  if (sql.split(marker).length !== 2) throw new Error('WRITEOFF_CORRECTION_LEDGER_SOURCE_CHANGED');
  return sql.replace(marker, replacement);
}

const countLedger = section(physicalCounts.sql, 'DROP TRIGGER stock_transfer_receipt_reversal_complete;', 'CREATE TABLE stock_counts (');
const ledger = replaceOnce(replaceOnce(countLedger,
  "kind TEXT NOT NULL CHECK(kind IN('stock_count_shortage'",
  "kind TEXT NOT NULL CHECK(kind IN('write_off_correction','stock_count_shortage'"),
  "(kind='stock_count_gain' AND from_kind IS NULL AND to_kind='free')",
  `(kind='stock_count_gain' AND from_kind IS NULL AND to_kind='free')
     OR (kind='write_off_correction' AND ((from_kind IS NULL AND to_kind='free') OR (from_kind='free' AND to_kind IS NULL)))`);
const countMovement = section(physicalCounts.sql, 'CREATE TRIGGER stock_count_movement_requires_act', 'CREATE TRIGGER stock_count_command_no_replace');
const countCompletion = section(physicalCounts.sql, 'CREATE TRIGGER stock_count_requires_complete_facts');

export default { version: 57, name: 'stock_writeoff_corrections', sql: `
  DROP TRIGGER stock_count_requires_complete_facts;
  ${ledger}
  ${countMovement}
  ${countCompletion}

  CREATE INDEX stock_counts_by_lot_group ON stock_counts(tenant_id,location_id,lot_id,was_assembled,lot_version);

  CREATE TABLE stock_writeoff_corrections (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL, writeoff_id TEXT NOT NULL, lot_id TEXT NOT NULL,
    lot_version INTEGER NOT NULL CHECK(lot_version BETWEEN 2 AND 9007199254740991),
    was_assembled INTEGER NOT NULL CHECK(was_assembled IN(0,1)),
    previous_units INTEGER NOT NULL CHECK(previous_units BETWEEN 0 AND 2147483647),
    actual_units INTEGER NOT NULL CHECK(actual_units BETWEEN 0 AND 2147483647),
    delta_units INTEGER GENERATED ALWAYS AS (previous_units-actual_units) STORED CHECK(delta_units<>0),
    reason TEXT NOT NULL CHECK(json_valid(reason) AND json_type(reason)='object'),
    settings_document_id TEXT NOT NULL, settings_version INTEGER NOT NULL CHECK(settings_version>0),
    actor_id TEXT NOT NULL, occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id), UNIQUE(tenant_id,location_id,writeoff_id,lot_version),
    FOREIGN KEY(tenant_id,lot_id) REFERENCES stock_lots(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,writeoff_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(tenant_id,location_id,settings_document_id) REFERENCES settings_documents(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,settings_document_id,settings_version) REFERENCES settings_revisions(tenant_id,document_id,version) ON DELETE RESTRICT
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE stock_writeoff_correction_notifications (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, correction_id TEXT NOT NULL, recipient_id TEXT NOT NULL,
    PRIMARY KEY(tenant_id,location_id,recipient_id,correction_id),
    FOREIGN KEY(tenant_id,location_id,correction_id) REFERENCES stock_writeoff_corrections(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,recipient_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX stock_writeoff_correction_notifications_by_correction
    ON stock_writeoff_correction_notifications(tenant_id,location_id,correction_id);

  CREATE TRIGGER stock_writeoff_correction_requires_origin BEFORE INSERT ON stock_writeoff_corrections
    WHEN NOT EXISTS (
      SELECT 1 FROM commands c JOIN stock_movements m ON m.tenant_id=c.tenant_id AND m.command_id=c.command_id
        AND m.location_id=c.location_id AND m.command_location_id=c.location_id AND m.actor_id=c.actor_id
        AND m.lot_id=c.object_id AND m.lot_version=c.result_version AND m.line_number=0
        AND m.kind='write_off' AND m.from_kind='free' AND m.to_kind IS NULL
      JOIN command_audit a ON a.tenant_id=c.tenant_id AND a.command_id=c.command_id AND a.location_id=c.location_id
        AND a.actor_id=c.actor_id AND a.object_id=c.object_id AND a.type=c.type AND a.from_version=c.expected_version
        AND a.to_version=c.result_version AND a.occurred_at=c.occurred_at
      WHERE c.tenant_id=NEW.tenant_id AND c.location_id=NEW.location_id AND c.command_id=NEW.writeoff_id
        AND c.type='stock.writeoff' AND c.outcome='applied' AND c.actor_id=NEW.actor_id AND c.object_id=NEW.lot_id
        AND m.from_used=NEW.was_assembled AND NEW.lot_version>m.lot_version
        AND NEW.previous_units=coalesce((
          SELECT r.actual_units FROM stock_writeoff_corrections r WHERE r.tenant_id=NEW.tenant_id AND r.location_id=NEW.location_id
            AND r.writeoff_id=NEW.writeoff_id ORDER BY r.lot_version DESC LIMIT 1),m.quantity)
        AND NOT EXISTS(SELECT 1 FROM stock_counts d WHERE d.tenant_id=NEW.tenant_id AND d.location_id=NEW.location_id
          AND d.lot_id=NEW.lot_id AND d.was_assembled=NEW.was_assembled AND d.lot_version>m.lot_version)
    ) BEGIN SELECT RAISE(ABORT,'writeoff correction requires matching own origin and unreconciled history'); END;

  CREATE TRIGGER stock_writeoff_correction_no_replace BEFORE INSERT ON stock_writeoff_corrections
    WHEN EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.id)
      OR EXISTS(SELECT 1 FROM stock_writeoff_corrections r WHERE r.tenant_id=NEW.tenant_id
        AND (r.id=NEW.id OR (r.location_id=NEW.location_id AND r.writeoff_id=NEW.writeoff_id AND r.lot_version>=NEW.lot_version)))
    BEGIN SELECT RAISE(ABORT,'writeoff correction immutable'); END;
  CREATE TRIGGER stock_writeoff_correction_no_update BEFORE UPDATE ON stock_writeoff_corrections
    BEGIN SELECT RAISE(ABORT,'writeoff correction immutable'); END;
  CREATE TRIGGER stock_writeoff_correction_no_delete BEFORE DELETE ON stock_writeoff_corrections
    BEGIN SELECT RAISE(ABORT,'writeoff correction immutable'); END;

  CREATE TRIGGER stock_writeoff_correction_notice_no_replace BEFORE INSERT ON stock_writeoff_correction_notifications
    WHEN EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.correction_id)
      OR EXISTS(SELECT 1 FROM stock_writeoff_correction_notifications n WHERE n.tenant_id=NEW.tenant_id
        AND n.location_id=NEW.location_id AND n.correction_id=NEW.correction_id AND n.recipient_id=NEW.recipient_id)
    BEGIN SELECT RAISE(ABORT,'writeoff correction notification immutable'); END;
  CREATE TRIGGER stock_writeoff_correction_notice_no_update BEFORE UPDATE ON stock_writeoff_correction_notifications
    BEGIN SELECT RAISE(ABORT,'writeoff correction notification immutable'); END;
  CREATE TRIGGER stock_writeoff_correction_notice_no_delete BEFORE DELETE ON stock_writeoff_correction_notifications
    BEGIN SELECT RAISE(ABORT,'writeoff correction notification immutable'); END;

  CREATE TRIGGER stock_writeoff_receipt_no_replace BEFORE INSERT ON commands
    WHEN EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id
      AND c.type IN('stock.writeoff','stock.writeoff.correct'))
    BEGIN SELECT RAISE(ABORT,'writeoff receipt immutable'); END;
  CREATE TRIGGER stock_writeoff_receipt_no_update BEFORE UPDATE ON commands
    WHEN OLD.type IN('stock.writeoff','stock.writeoff.correct') OR NEW.type IN('stock.writeoff','stock.writeoff.correct')
    BEGIN SELECT RAISE(ABORT,'writeoff receipt immutable'); END;
  CREATE TRIGGER stock_writeoff_receipt_no_delete BEFORE DELETE ON commands
    WHEN OLD.type IN('stock.writeoff','stock.writeoff.correct')
    BEGIN SELECT RAISE(ABORT,'writeoff receipt immutable'); END;

  CREATE TRIGGER stock_writeoff_correction_movement_requires_act BEFORE INSERT ON stock_movements
  WHEN NEW.kind='write_off_correction' AND NOT EXISTS (
    SELECT 1 FROM stock_writeoff_corrections r WHERE r.tenant_id=NEW.tenant_id AND r.id=NEW.command_id
      AND r.location_id=NEW.location_id AND r.location_id=NEW.command_location_id AND r.actor_id=NEW.actor_id
      AND r.lot_id=NEW.lot_id AND r.lot_version=NEW.lot_version AND NEW.line_number=0
      AND NEW.reason=r.reason AND NEW.quantity=abs(r.delta_units)
      AND NOT EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=r.tenant_id AND c.command_id=r.id)
      AND ((r.delta_units>0 AND NEW.from_kind IS NULL AND NEW.to_kind='free' AND NEW.to_used=r.was_assembled)
        OR (r.delta_units<0 AND NEW.from_kind='free' AND NEW.from_used=r.was_assembled AND NEW.to_kind IS NULL))
  ) BEGIN SELECT RAISE(ABORT,'writeoff correction movement requires matching open act'); END;

  CREATE TRIGGER stock_writeoff_correction_requires_complete_facts BEFORE INSERT ON commands
    WHEN ((NEW.type='stock.writeoff.correct' AND NEW.outcome='applied')
        OR EXISTS(SELECT 1 FROM stock_writeoff_corrections r WHERE r.tenant_id=NEW.tenant_id AND r.id=NEW.command_id))
      AND NOT EXISTS (
        SELECT 1 FROM stock_writeoff_corrections r JOIN stock_lots l ON l.tenant_id=r.tenant_id AND l.id=r.lot_id
        WHERE NEW.type='stock.writeoff.correct' AND NEW.outcome='applied' AND r.tenant_id=NEW.tenant_id AND r.id=NEW.command_id
          AND r.actor_id=NEW.actor_id AND r.location_id=NEW.location_id AND r.writeoff_id=NEW.object_id
          AND r.lot_version=NEW.result_version AND r.lot_version=NEW.expected_version+1 AND l.version=r.lot_version
          AND (SELECT count(*) FROM stock_movements m WHERE m.tenant_id=r.tenant_id AND m.command_id=r.id)=1
          AND EXISTS(SELECT 1 FROM stock_movements m WHERE m.tenant_id=r.tenant_id AND m.command_id=r.id AND m.kind='write_off_correction')
      ) BEGIN SELECT RAISE(ABORT,'incomplete writeoff correction'); END;
` } as const;
