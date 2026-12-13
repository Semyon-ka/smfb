export default {
  version: 63,
  name: 'chat_outbound_attention',
  sql: `CREATE TABLE chat_outbound_attention (
    message_id TEXT NOT NULL REFERENCES chat_outbound_messages(id),
    incoming_sequence INTEGER NOT NULL REFERENCES chat_inbox_events(sequence),
    incoming_revision INTEGER NOT NULL CHECK(incoming_revision BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY(message_id,incoming_sequence,incoming_revision)
  ) STRICT;
  CREATE INDEX chat_outbound_attention_incoming ON chat_outbound_attention(incoming_sequence,incoming_revision);
  CREATE TRIGGER chat_outbound_attention_before_first_revision BEFORE INSERT ON chat_outbound_attention
    WHEN EXISTS(SELECT 1 FROM chat_outbound_revisions WHERE message_id=NEW.message_id) OR EXISTS(
      SELECT 1 FROM chat_outbound_attention WHERE message_id=NEW.message_id AND incoming_sequence=NEW.incoming_sequence
    )
    BEGIN SELECT RAISE(ABORT,'OUTBOUND_ATTENTION_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_attention_no_update BEFORE UPDATE ON chat_outbound_attention
    BEGIN SELECT RAISE(ABORT,'OUTBOUND_ATTENTION_IMMUTABLE'); END;
  CREATE TRIGGER chat_outbound_attention_no_delete BEFORE DELETE ON chat_outbound_attention
    BEGIN SELECT RAISE(ABORT,'OUTBOUND_ATTENTION_IMMUTABLE'); END;`,
} as const;
