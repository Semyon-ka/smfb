export default {
  version: 6,
  name: 'access_policy',
  sql: `CREATE TABLE staff_assignments (
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','florist','manager')),
    enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
    grants TEXT NOT NULL CHECK (json_valid(grants) AND json_type(grants)='array'),
    allow_extra TEXT NOT NULL CHECK (json_valid(allow_extra) AND json_type(allow_extra)='array'),
    denies TEXT NOT NULL CHECK (json_valid(denies) AND json_type(denies)='array'),
    version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    template_version INTEGER NOT NULL CHECK (template_version=1),
    PRIMARY KEY (tenant_id,id),
    UNIQUE (tenant_id,location_id,account_id),
    FOREIGN KEY (tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,account_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;`,
} as const;
