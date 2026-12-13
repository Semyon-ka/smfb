export default {
  version: 69,
  name: 'telegram_t07_runtime_runs',
  sql: `CREATE TABLE telegram_t07_runtime_runs (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    CHECK(finished_at IS NULL OR finished_at>=started_at),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE UNIQUE INDEX telegram_t07_runtime_owner ON telegram_t07_runtime_runs(tenant_id,location_id)
    WHERE finished_at IS NULL;
  CREATE UNIQUE INDEX telegram_t07_runtime_bot ON telegram_t07_runtime_runs(bot_id)
    WHERE finished_at IS NULL;`,
} as const;
