export default {
  version: 44,
  name: 'chat_employee_read_state',
  sql: `CREATE TABLE chat_read_events (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, actor_id TEXT NOT NULL, identity_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991), command_id TEXT NOT NULL,
    seen TEXT NOT NULL CHECK(json_valid(seen) AND json_type(seen)='array' AND json_array_length(seen) BETWEEN 1 AND 100),
    PRIMARY KEY(tenant_id,location_id,actor_id,identity_id,version), UNIQUE(tenant_id,command_id),
    UNIQUE(tenant_id,location_id,actor_id,identity_id,command_id),
    FOREIGN KEY(tenant_id,location_id,identity_id) REFERENCES chat_identities(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE chat_seen_messages (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, actor_id TEXT NOT NULL, identity_id TEXT NOT NULL,
    first_sequence INTEGER NOT NULL, revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991), command_id TEXT NOT NULL,
    PRIMARY KEY(tenant_id,location_id,actor_id,identity_id,first_sequence,revision),
    FOREIGN KEY(tenant_id,location_id,actor_id,identity_id,command_id)
      REFERENCES chat_read_events(tenant_id,location_id,actor_id,identity_id,command_id) ON DELETE RESTRICT,
    FOREIGN KEY(first_sequence) REFERENCES chat_inbox_events(sequence) ON DELETE RESTRICT
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER chat_read_events_no_replace BEFORE INSERT ON chat_read_events
    WHEN EXISTS(SELECT 1 FROM chat_read_events WHERE (tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
      OR (tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND actor_id=NEW.actor_id AND identity_id=NEW.identity_id AND version=NEW.version))
    BEGIN SELECT RAISE(ABORT,'read state immutable'); END;
  CREATE TRIGGER chat_read_events_chain BEFORE INSERT ON chat_read_events
    WHEN NEW.version != (SELECT coalesce(max(version),0)+1 FROM chat_read_events WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND actor_id=NEW.actor_id AND identity_id=NEW.identity_id)
    BEGIN SELECT RAISE(ABORT,'read state version'); END;
  CREATE TRIGGER chat_read_events_existing_receipt BEFORE INSERT ON chat_read_events
    WHEN EXISTS(SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
      AND NOT EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id
        AND c.location_id=NEW.location_id AND c.actor_id=NEW.actor_id AND c.object_id=NEW.identity_id
        AND c.type='chat.read.seen' AND c.outcome='applied' AND c.expected_version=NEW.version-1 AND c.result_version=NEW.version)
    BEGIN SELECT RAISE(ABORT,'read state receipt'); END;
  CREATE TRIGGER chat_read_events_observations BEFORE INSERT ON chat_read_events
    WHEN EXISTS(SELECT 1 FROM json_each(NEW.seen) j WHERE json_type(j.value)!='object'
      OR (SELECT count(*) FROM json_each(j.value))!=2 OR json_type(j.value,'$.sequence')!='integer' OR json_type(j.value,'$.revision')!='integer'
      OR NOT EXISTS(SELECT 1 FROM chat_messages m JOIN chat_inbox_events e ON e.sequence=m.first_sequence
        WHERE m.identity_id=NEW.identity_id AND m.first_sequence=json_extract(j.value,'$.sequence') AND m.revision=json_extract(j.value,'$.revision')
          AND m.state!='deleted' AND e.identity_id=NEW.identity_id AND e.kind='message' AND e.handling='applied'))
      OR (SELECT count(*) FROM json_each(NEW.seen)) != (SELECT count(DISTINCT json_extract(value,'$.sequence')) FROM json_each(NEW.seen))
    BEGIN SELECT RAISE(ABORT,'read state observations'); END;
  CREATE TRIGGER chat_seen_messages_binding BEFORE INSERT ON chat_seen_messages
    WHEN NOT EXISTS(SELECT 1 FROM chat_read_events r,json_each(r.seen) j WHERE r.tenant_id=NEW.tenant_id AND r.location_id=NEW.location_id
      AND r.actor_id=NEW.actor_id AND r.identity_id=NEW.identity_id AND r.command_id=NEW.command_id
      AND json_extract(j.value,'$.sequence')=NEW.first_sequence AND json_extract(j.value,'$.revision')=NEW.revision)
    BEGIN SELECT RAISE(ABORT,'read state observation binding'); END;
  CREATE TRIGGER chat_seen_messages_no_replace BEFORE INSERT ON chat_seen_messages
    WHEN EXISTS(SELECT 1 FROM chat_seen_messages WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND actor_id=NEW.actor_id
      AND identity_id=NEW.identity_id AND first_sequence=NEW.first_sequence AND revision=NEW.revision)
    BEGIN SELECT RAISE(ABORT,'read state immutable'); END;
  CREATE TRIGGER chat_read_command_receipt AFTER INSERT ON commands
    WHEN ((NEW.type='chat.read.seen' AND NEW.outcome='applied') OR EXISTS(SELECT 1 FROM chat_read_events WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id))
      AND NOT EXISTS(SELECT 1 FROM chat_read_events r WHERE r.tenant_id=NEW.tenant_id AND r.command_id=NEW.command_id
        AND r.location_id=NEW.location_id AND r.actor_id=NEW.actor_id AND r.identity_id=NEW.object_id
        AND NEW.type='chat.read.seen' AND NEW.outcome='applied' AND r.version=NEW.result_version AND r.version=NEW.expected_version+1
        AND json_extract(NEW.result_data,'$.identityId')=r.identity_id
        AND json_type(NEW.result_data,'$.seen')='array' AND json_array_length(NEW.result_data,'$.seen')=json_array_length(r.seen)
        AND NOT EXISTS(SELECT 1 FROM json_each(r.seen) j WHERE NOT EXISTS(
          SELECT 1 FROM chat_seen_messages s WHERE s.tenant_id=r.tenant_id AND s.location_id=r.location_id AND s.actor_id=r.actor_id
            AND s.identity_id=r.identity_id AND s.first_sequence=json_extract(j.value,'$.sequence') AND s.revision=json_extract(j.value,'$.revision')))
        AND NOT EXISTS(SELECT 1 FROM json_each(r.seen) j WHERE NOT EXISTS(
          SELECT 1 FROM json_each(NEW.result_data,'$.seen') k WHERE json_extract(k.value,'$.sequence')=json_extract(j.value,'$.sequence')
            AND json_extract(k.value,'$.revision')=json_extract(j.value,'$.revision'))))
    BEGIN SELECT RAISE(ABORT,'read state receipt'); END;
  CREATE TRIGGER chat_read_events_no_update BEFORE UPDATE ON chat_read_events BEGIN SELECT RAISE(ABORT,'read state immutable'); END;
  CREATE TRIGGER chat_read_events_no_delete BEFORE DELETE ON chat_read_events BEGIN SELECT RAISE(ABORT,'read state immutable'); END;
  CREATE TRIGGER chat_seen_messages_no_update BEFORE UPDATE ON chat_seen_messages BEGIN SELECT RAISE(ABORT,'read state immutable'); END;
  CREATE TRIGGER chat_seen_messages_no_delete BEFORE DELETE ON chat_seen_messages BEGIN SELECT RAISE(ABORT,'read state immutable'); END;`,
} as const;
