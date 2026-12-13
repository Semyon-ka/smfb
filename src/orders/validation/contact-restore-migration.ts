export default {version: 39, name: 'order_recipient_restore_cutoffs', sql: `
CREATE TABLE order_recipient_restore_cutoffs (
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  reject_through INTEGER NOT NULL CHECK(reject_through BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY(tenant_id,location_id),
  FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
) STRICT;
`} as const;
