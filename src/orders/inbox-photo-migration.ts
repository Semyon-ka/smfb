export default {
  version: 62,
  name: 'order_inbox_photos',
  sql: `CREATE TABLE order_inbox_photos (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, media_id TEXT NOT NULL,
    order_id TEXT NOT NULL, line_id TEXT NOT NULL, identity_id TEXT NOT NULL,
    message_sequence INTEGER NOT NULL CHECK(message_sequence>0),
    message_revision INTEGER NOT NULL CHECK(message_revision>0),
    media_index INTEGER NOT NULL CHECK(media_index BETWEEN 0 AND 15),
    source_sequence INTEGER NOT NULL REFERENCES chat_inbox_events(sequence) ON DELETE RESTRICT,
    command_id TEXT NOT NULL,
    PRIMARY KEY(tenant_id,media_id), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,identity_id) REFERENCES chat_identities(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,media_id) REFERENCES media_uploads(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE INDEX order_inbox_photo_order ON order_inbox_photos(tenant_id,location_id,order_id,line_id,media_id);
  CREATE TRIGGER order_inbox_photo_no_replace BEFORE INSERT ON order_inbox_photos
    WHEN EXISTS(SELECT 1 FROM order_inbox_photos WHERE tenant_id=NEW.tenant_id AND (media_id=NEW.media_id OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'reference immutable'); END;
  CREATE TRIGGER order_inbox_photo_no_update BEFORE UPDATE ON order_inbox_photos
    BEGIN SELECT RAISE(ABORT,'reference immutable'); END;
  CREATE TRIGGER order_inbox_photo_no_delete BEFORE DELETE ON order_inbox_photos
    BEGIN SELECT RAISE(ABORT,'reference retained'); END;`,
} as const;
