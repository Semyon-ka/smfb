export default {
  version: 3,
  name: 'commands',
  sql: `CREATE TABLE commands (
    tenant_id TEXT NOT NULL,
    command_id TEXT NOT NULL CHECK (length(command_id)=36),
    actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
    location_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL CHECK (length(fingerprint)=64),
    type TEXT NOT NULL,
    object_id TEXT NOT NULL,
    expected_version INTEGER NOT NULL CHECK (expected_version BETWEEN 0 AND 9007199254740991),
    outcome TEXT NOT NULL CHECK (outcome IN ('applied','version_conflict')),
    result_version INTEGER NOT NULL CHECK (result_version BETWEEN 1 AND 9007199254740991),
    result_data TEXT NOT NULL CHECK (json_valid(result_data) AND json_type(result_data)='object'),
    occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (tenant_id,command_id),
    FOREIGN KEY (tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;`,
} as const;
