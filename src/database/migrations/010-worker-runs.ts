export default {
  version: 10,
  name: 'worker-runs',
  sql: `
CREATE TABLE worker_runs (
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  id TEXT NOT NULL CHECK(length(id)=36),
  state TEXT NOT NULL CHECK(state IN ('running','draining','stopped','failed')),
  reason TEXT NOT NULL CHECK(reason IN ('active','stop_requested','deadline','internal_error')),
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  PRIMARY KEY(tenant_id,location_id,id),
  FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id)
) STRICT;
CREATE INDEX worker_runs_status ON worker_runs(tenant_id,location_id,state,heartbeat_at);
`,
} as const;
