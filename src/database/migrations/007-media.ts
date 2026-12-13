export default {
  version: 7,
  name: 'private_media',
  sql: `CREATE TABLE media_uploads (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL, actor_id TEXT NOT NULL,
    target_kind TEXT NOT NULL, target_id TEXT NOT NULL,
    source_bytes INTEGER NOT NULL CHECK (source_bytes BETWEEN 1 AND 10485760),
    source_hash TEXT NOT NULL CHECK (length(source_hash)=64),
    complete_command_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','ready','linked','expired')),
    version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    body BLOB, body_hash TEXT, width INTEGER, height INTEGER,
    PRIMARY KEY (tenant_id,id), UNIQUE (tenant_id,complete_command_id),
    FOREIGN KEY (tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    CHECK ((state IN ('pending','expired') AND body IS NULL AND body_hash IS NULL AND width IS NULL AND height IS NULL)
      OR (state IN ('ready','linked') AND body IS NOT NULL AND length(body) BETWEEN 1 AND 10485760
        AND body_hash IS NOT NULL AND length(body_hash)=64 AND width IS NOT NULL AND height IS NOT NULL
        AND width BETWEEN 1 AND 12000 AND height BETWEEN 1 AND 12000 AND width*height<=24000000))
  ) STRICT;
  CREATE INDEX media_target ON media_uploads(tenant_id,location_id,target_kind,target_id,state);
  CREATE INDEX media_expiry ON media_uploads(state,expires_at);
  CREATE TABLE media_expirations (
    tenant_id TEXT NOT NULL, media_id TEXT NOT NULL, previous_state TEXT NOT NULL CHECK (previous_state IN ('pending','ready')),
    expired_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id,media_id),
    FOREIGN KEY (tenant_id,media_id) REFERENCES media_uploads(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;`,
} as const;
