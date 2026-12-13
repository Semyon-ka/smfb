export default {
  version: 43,
  name: 'recipient_contact_recovery_markers',
  sql: `CREATE TABLE recipient_contact_recovery_markers (
    sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991),
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    recipient_version INTEGER NOT NULL CHECK(recipient_version>0),
    kind TEXT NOT NULL CHECK(kind IN ('deleted','revoked')),
    PRIMARY KEY(tenant_id,location_id,sequence),
    UNIQUE(tenant_id,location_id,order_id,recipient_version)
  ) WITHOUT ROWID, STRICT;
  CREATE TRIGGER recipient_marker_no_update BEFORE UPDATE ON recipient_contact_recovery_markers
    BEGIN SELECT RAISE(ABORT,'RECIPIENT_MARKER_IMMUTABLE'); END;
  CREATE TRIGGER recipient_marker_no_delete BEFORE DELETE ON recipient_contact_recovery_markers
    BEGIN SELECT RAISE(ABORT,'RECIPIENT_MARKER_IMMUTABLE'); END;
  CREATE TRIGGER recipient_marker_no_replace BEFORE INSERT ON recipient_contact_recovery_markers
    WHEN EXISTS (SELECT 1 FROM recipient_contact_recovery_markers
      WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND
        (sequence=NEW.sequence OR (order_id=NEW.order_id AND recipient_version=NEW.recipient_version)))
    BEGIN SELECT RAISE(ABORT,'RECIPIENT_MARKER_IMMUTABLE'); END;`,
} as const;
