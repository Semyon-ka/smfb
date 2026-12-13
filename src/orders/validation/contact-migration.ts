export default {version: 38, name: 'order_recipient_contacts', sql: `
CREATE TABLE order_recipient_contacts (
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  recipient_version INTEGER NOT NULL,
  phone TEXT NOT NULL CHECK(length(phone) BETWEEN 1 AND 48),
  expires_at INTEGER NOT NULL CHECK(expires_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY(tenant_id,order_id),
  FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,order_id,recipient_version) REFERENCES order_recipient_revisions(tenant_id,order_id,version) ON DELETE RESTRICT
) STRICT;
CREATE INDEX order_recipient_contact_expiry ON order_recipient_contacts(expires_at);
CREATE TABLE order_recipient_contact_reads (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  recipient_version INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('read','denied','unavailable')),
  FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT
) STRICT;
`} as const;
