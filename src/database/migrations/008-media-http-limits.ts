export default {
  version: 8,
  name: 'media_http_limits',
  sql: `CREATE TABLE media_http_limits (
    tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL,
    bucket TEXT NOT NULL CHECK (bucket IN ('request','upload')),
    attempts INTEGER NOT NULL CHECK (attempts BETWEEN 1 AND 120), expires_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id,actor_id,bucket),
    FOREIGN KEY (tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE CASCADE
  ) STRICT;`,
} as const;
