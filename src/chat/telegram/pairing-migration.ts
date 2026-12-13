export default {
  version: 68,
  name: 'telegram_channel_pairing',
  sql: `CREATE TABLE telegram_channel_pairings (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    credential_version INTEGER NOT NULL CHECK(credential_version BETWEEN 1 AND 9007199254740991),
    actor_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    challenge_hash TEXT NOT NULL CHECK(length(challenge_hash)=64),
    opened_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK(expires_at>opened_at),
    chat_id TEXT,
    source_id TEXT,
    CHECK(source_id IS NULL OR chat_id IS NOT NULL),
    UNIQUE(tenant_id,location_id,credential_version,challenge_hash),
    FOREIGN KEY(tenant_id,location_id) REFERENCES telegram_channel_credentials(tenant_id,location_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,source_id) REFERENCES chat_sources(tenant_id,location_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE UNIQUE INDEX telegram_pairing_active_source ON telegram_channel_pairings(tenant_id,location_id,credential_version)
    WHERE source_id IS NOT NULL;`,
} as const;
