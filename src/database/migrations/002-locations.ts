export default {
  version: 2,
  name: 'locations',
  sql: `CREATE TABLE locations (
    tenant_id TEXT NOT NULL,
    id TEXT NOT NULL CHECK (length(trim(id)) BETWEEN 1 AND 128),
    kind TEXT NOT NULL CHECK (kind IN ('store','warehouse')),
    name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id) REFERENCES organizations(id) ON DELETE RESTRICT
  ) STRICT;`,
} as const;
