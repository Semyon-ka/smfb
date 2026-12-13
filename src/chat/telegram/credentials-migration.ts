export default {
  version: 67,
  name: 'telegram_channel_credentials',
  sql: `CREATE TABLE telegram_channel_credentials (
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    nonce BLOB NOT NULL CHECK(length(nonce)=12),
    ciphertext BLOB NOT NULL CHECK(length(ciphertext) BETWEEN 22 AND 145),
    tag BLOB NOT NULL CHECK(length(tag)=16),
    PRIMARY KEY (tenant_id,location_id),
    FOREIGN KEY (tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;`,
} as const;
