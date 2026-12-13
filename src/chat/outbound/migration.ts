export default {
  version: 24,
  name: 'chat_outbound',
  sql: `CREATE TABLE chat_outbound_routes (
    source_id TEXT PRIMARY KEY REFERENCES chat_sources(id), revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
    enabled INTEGER NOT NULL CHECK(enabled IN(0,1))
  ) STRICT;
  CREATE TABLE chat_outbound_messages (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, identity_id TEXT NOT NULL,
    source_id TEXT NOT NULL, original_author TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
    text TEXT NOT NULL, attachments TEXT NOT NULL CHECK(json_valid(attachments)),
    created_at INTEGER NOT NULL, UNIQUE(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,location_id,identity_id) REFERENCES chat_identities(tenant_id,location_id,id),
    FOREIGN KEY(source_id,identity_id) REFERENCES chat_identities(source_id,id),
    FOREIGN KEY(tenant_id,original_author) REFERENCES staff_accounts(tenant_id,id)
  ) STRICT;
  CREATE TABLE chat_outbound_revisions (
    message_id TEXT NOT NULL REFERENCES chat_outbound_messages(id), version INTEGER NOT NULL,
    command_id TEXT NOT NULL UNIQUE, confirmer_id TEXT NOT NULL, route_revision INTEGER NOT NULL,
    previous_job_id TEXT UNIQUE, decision TEXT NOT NULL CHECK(decision IN('send','resume_blocked','retry_reconciled_not_sent')),
    reconciliation_id TEXT, occurred_at INTEGER NOT NULL,
    PRIMARY KEY(message_id,version)
  ) STRICT;
  CREATE TABLE chat_outbound_fake_effects (
    job_id TEXT PRIMARY KEY, external_ref TEXT NOT NULL UNIQUE, message_id TEXT NOT NULL,
    message_version INTEGER NOT NULL, content_hash TEXT NOT NULL CHECK(length(content_hash)=64), occurred_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE chat_outbound_reconciliations (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, outcome TEXT NOT NULL CHECK(outcome='not_sent'), occurred_at INTEGER NOT NULL
  ) STRICT;
  CREATE TRIGGER chat_outbound_route_version BEFORE UPDATE ON chat_outbound_routes
    WHEN NEW.source_id<>OLD.source_id OR NEW.revision<>OLD.revision+1
    BEGIN SELECT RAISE(ABORT,'OUTBOUND_ROUTE_VERSION'); END;
  CREATE TRIGGER chat_outbound_route_no_delete BEFORE DELETE ON chat_outbound_routes BEGIN SELECT RAISE(ABORT,'OUTBOUND_ROUTE_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_route_no_replace BEFORE INSERT ON chat_outbound_routes WHEN EXISTS(SELECT 1 FROM chat_outbound_routes WHERE source_id=NEW.source_id)
    BEGIN SELECT RAISE(ABORT,'OUTBOUND_ROUTE_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_connection_revision AFTER UPDATE OF available ON telegram_connections WHEN NEW.available<>OLD.available
    BEGIN UPDATE chat_outbound_routes SET revision=revision+1 WHERE source_id=NEW.id; END;
  CREATE TRIGGER chat_outbound_dialog_revision AFTER UPDATE OF available ON telegram_dialogs WHEN NEW.available<>OLD.available
    BEGIN UPDATE chat_outbound_routes SET revision=revision+1 WHERE source_id=NEW.connection_id; END;
  CREATE TRIGGER chat_outbound_message_immutable BEFORE UPDATE ON chat_outbound_messages WHEN
    NEW.id<>OLD.id OR NEW.tenant_id<>OLD.tenant_id OR NEW.location_id<>OLD.location_id OR NEW.identity_id<>OLD.identity_id OR
    NEW.source_id<>OLD.source_id OR NEW.original_author<>OLD.original_author OR NEW.text<>OLD.text OR NEW.attachments<>OLD.attachments OR
    NEW.created_at<>OLD.created_at OR NEW.version<>OLD.version+1
    BEGIN SELECT RAISE(ABORT,'OUTBOUND_MESSAGE_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_message_no_replace BEFORE INSERT ON chat_outbound_messages WHEN EXISTS(SELECT 1 FROM chat_outbound_messages WHERE id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'OUTBOUND_MESSAGE_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_revision_no_update BEFORE UPDATE ON chat_outbound_revisions BEGIN SELECT RAISE(ABORT,'OUTBOUND_HISTORY_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_revision_no_delete BEFORE DELETE ON chat_outbound_revisions BEGIN SELECT RAISE(ABORT,'OUTBOUND_HISTORY_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_revision_no_replace BEFORE INSERT ON chat_outbound_revisions WHEN EXISTS(SELECT 1 FROM chat_outbound_revisions WHERE command_id=NEW.command_id OR (message_id=NEW.message_id AND version=NEW.version))
    BEGIN SELECT RAISE(ABORT,'OUTBOUND_HISTORY_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_effect_no_update BEFORE UPDATE ON chat_outbound_fake_effects BEGIN SELECT RAISE(ABORT,'OUTBOUND_EFFECT_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_effect_no_delete BEFORE DELETE ON chat_outbound_fake_effects BEGIN SELECT RAISE(ABORT,'OUTBOUND_EFFECT_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_effect_no_replace BEFORE INSERT ON chat_outbound_fake_effects WHEN EXISTS(SELECT 1 FROM chat_outbound_fake_effects WHERE job_id=NEW.job_id OR external_ref=NEW.external_ref)
    BEGIN SELECT RAISE(ABORT,'OUTBOUND_EFFECT_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_effect_reconciled BEFORE INSERT ON chat_outbound_fake_effects WHEN EXISTS(SELECT 1 FROM chat_outbound_reconciliations WHERE job_id=NEW.job_id)
    BEGIN SELECT RAISE(ABORT,'FAKE_OPERATION_CLOSED'); END;
  CREATE TRIGGER chat_outbound_reconciliation_effect BEFORE INSERT ON chat_outbound_reconciliations WHEN EXISTS(SELECT 1 FROM chat_outbound_fake_effects WHERE job_id=NEW.job_id)
    BEGIN SELECT RAISE(ABORT,'FAKE_EFFECT_EXISTS'); END;
  CREATE TRIGGER chat_outbound_reconciliation_no_update BEFORE UPDATE ON chat_outbound_reconciliations BEGIN SELECT RAISE(ABORT,'OUTBOUND_RECONCILIATION_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_reconciliation_no_delete BEFORE DELETE ON chat_outbound_reconciliations BEGIN SELECT RAISE(ABORT,'OUTBOUND_RECONCILIATION_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_reconciliation_no_replace BEFORE INSERT ON chat_outbound_reconciliations WHEN EXISTS(SELECT 1 FROM chat_outbound_reconciliations WHERE id=NEW.id OR job_id=NEW.job_id)
    BEGIN SELECT RAISE(ABORT,'OUTBOUND_RECONCILIATION_IMMUTABLE'); END;`,
} as const;
