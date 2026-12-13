export default {
  version: 65,
  name: 'chat_attention_actions',
  sql: `CREATE TABLE chat_attention_actions (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, identity_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    command_id TEXT NOT NULL, actor_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN('takeover','no_reply','spam','restore')),
    PRIMARY KEY(tenant_id,location_id,identity_id,version), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,identity_id) REFERENCES chat_identities(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id),
    FOREIGN KEY(tenant_id,command_id) REFERENCES command_audit(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE VIEW chat_attention_spam AS
    SELECT a.tenant_id,a.location_id,a.identity_id FROM chat_attention_actions a
    WHERE a.action='spam' AND NOT EXISTS(
      SELECT 1 FROM chat_attention_actions newer
      WHERE newer.tenant_id=a.tenant_id AND newer.location_id=a.location_id AND newer.identity_id=a.identity_id
        AND newer.version>a.version AND newer.action IN('spam','restore')
    );
  CREATE TABLE chat_attention_dismissals (
    tenant_id TEXT NOT NULL, command_id TEXT NOT NULL,
    incoming_sequence INTEGER NOT NULL REFERENCES chat_inbox_events(sequence),
    incoming_revision INTEGER NOT NULL CHECK(incoming_revision BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY(tenant_id,command_id,incoming_sequence,incoming_revision),
    FOREIGN KEY(tenant_id,command_id) REFERENCES chat_attention_actions(tenant_id,command_id)
  ) STRICT;
  CREATE INDEX chat_attention_dismissal_incoming ON chat_attention_dismissals(tenant_id,incoming_sequence,incoming_revision);
  CREATE TRIGGER chat_attention_action_no_replace BEFORE INSERT ON chat_attention_actions
    WHEN EXISTS(SELECT 1 FROM command_audit WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
      OR EXISTS(SELECT 1 FROM chat_attention_actions WHERE tenant_id=NEW.tenant_id AND
      (command_id=NEW.command_id OR (location_id=NEW.location_id AND identity_id=NEW.identity_id AND version=NEW.version)))
    BEGIN SELECT RAISE(ABORT,'CHAT_ATTENTION_ACTION_IMMUTABLE'); END;
  CREATE TRIGGER chat_attention_same_action_audit BEFORE INSERT ON command_audit
    WHEN EXISTS(SELECT 1 FROM chat_attention_actions a
      WHERE a.tenant_id=NEW.tenant_id AND a.command_id=NEW.command_id AND (
        NEW.type<>'chat.attention.act' OR NEW.location_id<>a.location_id OR NEW.object_id<>a.identity_id
        OR NEW.actor_id<>a.actor_id OR NEW.to_version<>a.version OR NEW.reason IS NOT a.action
      ))
    BEGIN SELECT RAISE(ABORT,'CHAT_ATTENTION_AUDIT_SCOPE'); END;
  CREATE TRIGGER chat_attention_action_no_update BEFORE UPDATE ON chat_attention_actions
    BEGIN SELECT RAISE(ABORT,'CHAT_ATTENTION_ACTION_IMMUTABLE'); END;
  CREATE TRIGGER chat_attention_action_no_delete BEFORE DELETE ON chat_attention_actions
    BEGIN SELECT RAISE(ABORT,'CHAT_ATTENTION_ACTION_IMMUTABLE'); END;
  CREATE TRIGGER chat_attention_dismissal_requires_active_command BEFORE INSERT ON chat_attention_dismissals
    WHEN NOT EXISTS(SELECT 1 FROM chat_attention_actions WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id AND action='no_reply')
      OR EXISTS(SELECT 1 FROM command_audit WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
    BEGIN SELECT RAISE(ABORT,'CHAT_ATTENTION_DISMISSAL_IMMUTABLE'); END;
  CREATE TRIGGER chat_attention_dismissal_no_update BEFORE UPDATE ON chat_attention_dismissals
    BEGIN SELECT RAISE(ABORT,'CHAT_ATTENTION_DISMISSAL_IMMUTABLE'); END;
  CREATE TRIGGER chat_attention_dismissal_no_delete BEFORE DELETE ON chat_attention_dismissals
    BEGIN SELECT RAISE(ABORT,'CHAT_ATTENTION_DISMISSAL_IMMUTABLE'); END;`,
} as const;
