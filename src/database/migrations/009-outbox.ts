import type { Migration } from '../migrate.js';

export default {
  version: 9,
  name: 'outbox',
  sql: `CREATE TABLE outbox_jobs (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL CHECK(length(id)=36),
    actor_id TEXT NOT NULL, command_type TEXT NOT NULL, kind TEXT NOT NULL,
    object_id TEXT NOT NULL, object_version INTEGER NOT NULL CHECK(object_version BETWEEN 1 AND 9007199254740991),
    route_revision TEXT NOT NULL CHECK(length(route_revision) BETWEEN 1 AND 128),
    assignment_id TEXT NOT NULL, assignment_version INTEGER NOT NULL CHECK(assignment_version>0),
    account_epoch INTEGER NOT NULL CHECK(account_epoch>=0),
    state TEXT NOT NULL CHECK(state IN ('queued','leased','sending','retry_wait','accepted','unknown','blocked','dead_letter')),
    version INTEGER NOT NULL CHECK(version>0), attempt INTEGER NOT NULL CHECK(attempt BETWEEN 0 AND 3),
    generation INTEGER NOT NULL CHECK(generation>=0),
    created_at INTEGER NOT NULL, available_at INTEGER NOT NULL,
    lease_owner TEXT, lease_token TEXT, lease_until INTEGER,
    outcome TEXT CHECK(outcome IN ('accepted','not_sent_retryable','not_sent_permanent','unknown')),
    external_ref TEXT CHECK(external_ref IS NULL OR length(external_ref) BETWEEN 1 AND 256),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id),
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id),
    -- enqueue runs inside apply(), before the command receipt is inserted, never in a second commit.
    FOREIGN KEY(tenant_id,id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED,
    CHECK((lease_owner IS NULL AND lease_token IS NULL AND lease_until IS NULL) OR
      (length(lease_owner)=36 AND length(lease_token)=36 AND lease_until IS NOT NULL)),
    CHECK(state NOT IN ('leased','sending') OR lease_token IS NOT NULL),
    CHECK((outcome='accepted' AND external_ref IS NOT NULL) OR (outcome IS NOT 'accepted' AND external_ref IS NULL))
  ) STRICT;
  CREATE INDEX outbox_due ON outbox_jobs(tenant_id,location_id,state,available_at,created_at,id);
  CREATE INDEX outbox_expired ON outbox_jobs(tenant_id,location_id,state,lease_until,id);
  CREATE TRIGGER outbox_no_replace BEFORE INSERT ON outbox_jobs
    WHEN EXISTS(SELECT 1 FROM outbox_jobs WHERE tenant_id=NEW.tenant_id AND id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'OUTBOX_IMMUTABLE_IDENTITY'); END;
  CREATE TRIGGER outbox_identity BEFORE UPDATE ON outbox_jobs WHEN
    NEW.tenant_id<>OLD.tenant_id OR NEW.location_id<>OLD.location_id OR NEW.id<>OLD.id OR
    NEW.actor_id<>OLD.actor_id OR NEW.command_type<>OLD.command_type OR NEW.kind<>OLD.kind OR
    NEW.object_id<>OLD.object_id OR NEW.object_version<>OLD.object_version OR NEW.route_revision<>OLD.route_revision OR
    NEW.assignment_id<>OLD.assignment_id OR NEW.assignment_version<>OLD.assignment_version OR
    NEW.account_epoch<>OLD.account_epoch OR NEW.created_at<>OLD.created_at
    BEGIN SELECT RAISE(ABORT,'OUTBOX_IMMUTABLE_IDENTITY'); END;
  CREATE TRIGGER outbox_requires_new_command BEFORE INSERT ON outbox_jobs
    WHEN EXISTS(SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'OUTBOX_REQUIRES_NEW_COMMAND'); END;
  CREATE TRIGGER outbox_receipt_identity BEFORE INSERT ON commands
    WHEN EXISTS(SELECT 1 FROM outbox_jobs WHERE tenant_id=NEW.tenant_id AND id=NEW.command_id AND
      (actor_id<>NEW.actor_id OR location_id<>NEW.location_id OR command_type<>NEW.type OR object_id<>NEW.object_id OR
       object_version<>NEW.result_version OR object_version<>NEW.expected_version+1 OR NEW.outcome<>'applied'))
    BEGIN SELECT RAISE(ABORT,'OUTBOX_RECEIPT_MISMATCH'); END;
  CREATE TABLE outbox_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL, job_id TEXT NOT NULL, version INTEGER NOT NULL,
    state TEXT NOT NULL, reason TEXT NOT NULL, attempt INTEGER NOT NULL, generation INTEGER NOT NULL,
    worker_id TEXT, external_ref TEXT, occurred_at INTEGER NOT NULL,
    UNIQUE(tenant_id,job_id,version),
    FOREIGN KEY(tenant_id,job_id) REFERENCES outbox_jobs(tenant_id,id)
  ) STRICT;
  CREATE TRIGGER outbox_events_no_update BEFORE UPDATE ON outbox_events
    BEGIN SELECT RAISE(ABORT,'OUTBOX_HISTORY_IMMUTABLE'); END;
  CREATE TRIGGER outbox_events_no_delete BEFORE DELETE ON outbox_events
    BEGIN SELECT RAISE(ABORT,'OUTBOX_HISTORY_IMMUTABLE'); END;
  CREATE TRIGGER outbox_events_no_replace BEFORE INSERT ON outbox_events
    WHEN EXISTS(SELECT 1 FROM outbox_events WHERE sequence=NEW.sequence OR
      (tenant_id=NEW.tenant_id AND job_id=NEW.job_id AND version=NEW.version))
    BEGIN SELECT RAISE(ABORT,'OUTBOX_HISTORY_IMMUTABLE'); END;
  CREATE TRIGGER outbox_events_current BEFORE INSERT ON outbox_events
    WHEN NOT EXISTS(SELECT 1 FROM outbox_jobs WHERE tenant_id=NEW.tenant_id AND id=NEW.job_id AND version=NEW.version
      AND state=NEW.state AND attempt=NEW.attempt AND generation=NEW.generation
      AND lease_owner IS NEW.worker_id AND external_ref IS NEW.external_ref)
    BEGIN SELECT RAISE(ABORT,'OUTBOX_HISTORY_MISMATCH'); END;`,
} satisfies Migration;
