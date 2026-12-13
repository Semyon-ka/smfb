const immutable=['cash_counts','cash_work_starts','cash_work_finishes','cash_participations','cash_events','cash_movements','cash_ledger_receipts','cash_notifications'];
export default{version:28,name:'cash_periods',sql:`
 CREATE TABLE cash_registers(
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,id TEXT NOT NULL CHECK(length(id)=36),version INTEGER NOT NULL CHECK(version BETWEEN 0 AND 9007199254740991),
  current_period_id TEXT,responsible_id TEXT,
  PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,location_id),UNIQUE(tenant_id,location_id,id),
  FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,responsible_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT
 ) STRICT;
 CREATE TABLE cash_periods(
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,id TEXT NOT NULL CHECK(length(id)=36),register_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN('open','closed')),opened_by TEXT NOT NULL,opened_at TEXT NOT NULL,closed_at TEXT,
  PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,location_id,id),CHECK((state='open' AND closed_at IS NULL) OR(state='closed' AND closed_at IS NOT NULL)),
  FOREIGN KEY(tenant_id,location_id,register_id) REFERENCES cash_registers(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,opened_by) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,id,opened_by,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT;
 CREATE UNIQUE INDEX cash_one_open_period ON cash_periods(tenant_id,location_id) WHERE state='open';
 CREATE TRIGGER cash_period_origin_no_update BEFORE UPDATE ON cash_periods WHEN OLD.tenant_id IS NOT NEW.tenant_id OR OLD.location_id IS NOT NEW.location_id OR OLD.id IS NOT NEW.id OR OLD.register_id IS NOT NEW.register_id OR OLD.opened_by IS NOT NEW.opened_by OR OLD.opened_at IS NOT NEW.opened_at BEGIN SELECT RAISE(ABORT,'cash opening history immutable'); END;
 CREATE TRIGGER cash_period_no_delete BEFORE DELETE ON cash_periods BEGIN SELECT RAISE(ABORT,'cash opening history immutable'); END;
 CREATE TRIGGER cash_period_no_replace BEFORE INSERT ON cash_periods WHEN EXISTS(SELECT 1 FROM cash_periods WHERE tenant_id=NEW.tenant_id AND id=NEW.id) BEGIN SELECT RAISE(ABORT,'cash opening history immutable'); END;
 CREATE TABLE cash_work_starts(
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,id TEXT NOT NULL,register_id TEXT NOT NULL,period_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,declared_work_date TEXT NOT NULL CHECK(length(declared_work_date)=10),mode TEXT NOT NULL CHECK(mode IN('helper','responsible')),started_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,location_id,id),
  FOREIGN KEY(tenant_id,location_id,register_id) REFERENCES cash_registers(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id,period_id) REFERENCES cash_periods(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT;
 CREATE TABLE cash_work_finishes(
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,id TEXT NOT NULL,start_id TEXT NOT NULL,actor_id TEXT NOT NULL,finished_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,start_id),
  FOREIGN KEY(tenant_id,location_id,start_id) REFERENCES cash_work_starts(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT;
 CREATE TABLE cash_participations(
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,period_id TEXT NOT NULL,actor_id TEXT NOT NULL,workday_id TEXT NOT NULL,command_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN('helper','responsible')),joined_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,period_id,actor_id,workday_id),UNIQUE(tenant_id,command_id),
  FOREIGN KEY(tenant_id,location_id,period_id) REFERENCES cash_periods(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id,workday_id) REFERENCES cash_work_starts(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT;
 CREATE TABLE cash_ledger_receipts(
  sequence INTEGER PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,money_fact_id TEXT NOT NULL,period_id TEXT,
  UNIQUE(tenant_id,money_fact_id),
  FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id,period_id) REFERENCES cash_periods(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,money_fact_id) REFERENCES money_facts(tenant_id,id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT;
 CREATE TABLE cash_movements(
  sequence INTEGER PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,register_id TEXT NOT NULL,period_id TEXT NOT NULL,
  money_fact_id TEXT NOT NULL,actor_id TEXT NOT NULL,delta_minor INTEGER NOT NULL,reporting_only INTEGER NOT NULL CHECK(reporting_only IN(0,1)),occurred_at TEXT NOT NULL,
  UNIQUE(tenant_id,money_fact_id),
  FOREIGN KEY(tenant_id,location_id,register_id) REFERENCES cash_registers(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id,period_id) REFERENCES cash_periods(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,money_fact_id) REFERENCES money_facts(tenant_id,id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(tenant_id,money_fact_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT;
 CREATE TABLE cash_counts(
  sequence INTEGER PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,id TEXT NOT NULL,register_id TEXT NOT NULL,period_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN('open','count','handover','close')),expected_minor TEXT,actual_minor TEXT NOT NULL,difference_minor TEXT,
  movement_cursor INTEGER NOT NULL CHECK(movement_cursor>=0),ledger_cursor INTEGER NOT NULL CHECK(ledger_cursor>=0),comment TEXT NOT NULL CHECK(length(comment)<=1000),settings_document_id TEXT,settings_version INTEGER,occurred_at TEXT NOT NULL,
  UNIQUE(tenant_id,id),UNIQUE(tenant_id,location_id,id),CHECK((expected_minor IS NULL AND difference_minor IS NULL) OR(expected_minor IS NOT NULL AND difference_minor IS NOT NULL)),
  FOREIGN KEY(tenant_id,location_id,register_id) REFERENCES cash_registers(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id,period_id) REFERENCES cash_periods(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(tenant_id,settings_document_id,settings_version) REFERENCES settings_revisions(tenant_id,document_id,version) ON DELETE RESTRICT
 ) STRICT;
 CREATE TABLE cash_events(
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,register_id TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>0),command_id TEXT NOT NULL,actor_id TEXT NOT NULL,
  kind TEXT NOT NULL,period_id TEXT NOT NULL,count_id TEXT,workday_id TEXT,occurred_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,register_id,version),UNIQUE(tenant_id,command_id),
  FOREIGN KEY(tenant_id,location_id,register_id) REFERENCES cash_registers(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id,period_id) REFERENCES cash_periods(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id,count_id) REFERENCES cash_counts(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id,workday_id) REFERENCES cash_work_starts(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT;
 CREATE TABLE cash_notifications(
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,count_id TEXT NOT NULL,recipient_id TEXT NOT NULL,created_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,count_id,recipient_id),
  FOREIGN KEY(tenant_id,location_id,count_id) REFERENCES cash_counts(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,recipient_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT
 ) STRICT;
 ${immutable.map(table=>`CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'cash history immutable'); END;
 CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'cash history immutable'); END;`).join('\n')}
 CREATE TRIGGER cash_counts_no_replace BEFORE INSERT ON cash_counts WHEN EXISTS(SELECT 1 FROM cash_counts WHERE(tenant_id=NEW.tenant_id AND id=NEW.id) OR sequence=NEW.sequence) BEGIN SELECT RAISE(ABORT,'cash history immutable'); END;
 CREATE TRIGGER cash_work_starts_no_replace BEFORE INSERT ON cash_work_starts WHEN EXISTS(SELECT 1 FROM cash_work_starts WHERE tenant_id=NEW.tenant_id AND id=NEW.id) BEGIN SELECT RAISE(ABORT,'cash history immutable'); END;
 CREATE TRIGGER cash_work_finishes_no_replace BEFORE INSERT ON cash_work_finishes WHEN EXISTS(SELECT 1 FROM cash_work_finishes WHERE tenant_id=NEW.tenant_id AND(id=NEW.id OR start_id=NEW.start_id)) BEGIN SELECT RAISE(ABORT,'cash history immutable'); END;
 CREATE TRIGGER cash_participations_no_replace BEFORE INSERT ON cash_participations WHEN EXISTS(SELECT 1 FROM cash_participations WHERE tenant_id=NEW.tenant_id AND(command_id=NEW.command_id OR(period_id=NEW.period_id AND actor_id=NEW.actor_id AND workday_id=NEW.workday_id))) BEGIN SELECT RAISE(ABORT,'cash history immutable'); END;
 CREATE TRIGGER cash_movements_no_replace BEFORE INSERT ON cash_movements WHEN EXISTS(SELECT 1 FROM cash_movements WHERE(tenant_id=NEW.tenant_id AND money_fact_id=NEW.money_fact_id) OR sequence=NEW.sequence) BEGIN SELECT RAISE(ABORT,'cash history immutable'); END;
 CREATE TRIGGER cash_ledger_receipts_no_replace BEFORE INSERT ON cash_ledger_receipts WHEN EXISTS(SELECT 1 FROM cash_ledger_receipts WHERE(tenant_id=NEW.tenant_id AND money_fact_id=NEW.money_fact_id) OR sequence=NEW.sequence) BEGIN SELECT RAISE(ABORT,'cash history immutable'); END;
 CREATE TRIGGER cash_events_no_replace BEFORE INSERT ON cash_events WHEN EXISTS(SELECT 1 FROM cash_events WHERE tenant_id=NEW.tenant_id AND(command_id=NEW.command_id OR(register_id=NEW.register_id AND version=NEW.version))) BEGIN SELECT RAISE(ABORT,'cash history immutable'); END;
 CREATE TRIGGER cash_notifications_no_replace BEFORE INSERT ON cash_notifications WHEN EXISTS(SELECT 1 FROM cash_notifications WHERE tenant_id=NEW.tenant_id AND count_id=NEW.count_id AND recipient_id=NEW.recipient_id) BEGIN SELECT RAISE(ABORT,'cash history immutable'); END;
 CREATE TRIGGER cash_work_starts_no_overlap BEFORE INSERT ON cash_work_starts WHEN EXISTS(SELECT 1 FROM cash_work_starts s WHERE s.tenant_id=NEW.tenant_id AND s.location_id=NEW.location_id AND s.actor_id=NEW.actor_id AND NOT EXISTS(SELECT 1 FROM cash_work_finishes f WHERE f.tenant_id=s.tenant_id AND f.start_id=s.id)) BEGIN SELECT RAISE(ABORT,'cash workday already active'); END;
` }as const;
