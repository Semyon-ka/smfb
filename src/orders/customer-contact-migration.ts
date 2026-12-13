export default {version:61,name:'order_customer_contacts',sql:`
CREATE TABLE order_customer_contacts (
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
  dialog_id TEXT NOT NULL,
  phone TEXT,
  expires_at INTEGER,
  CHECK((phone IS NULL AND expires_at IS NULL) OR
    (phone IS NOT NULL AND expires_at IS NOT NULL AND length(phone) BETWEEN 1 AND 48 AND
      expires_at BETWEEN 1 AND 9007199254740991)),
  PRIMARY KEY(tenant_id,order_id),
  FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX order_customer_contact_expiry ON order_customer_contacts(tenant_id,location_id,expires_at) WHERE phone IS NOT NULL;
CREATE TABLE order_customer_contact_reads (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  contact_version INTEGER NOT NULL CHECK(contact_version BETWEEN 1 AND 9007199254740991),
  occurred_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('read','denied','unavailable')),
  FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT
) STRICT;
CREATE TRIGGER order_customer_contact_cancel AFTER UPDATE OF stage ON orders
WHEN NEW.stage='cancelled' AND OLD.stage<>NEW.stage
BEGIN
  UPDATE order_customer_contacts SET phone=NULL,expires_at=NULL
  WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND order_id=NEW.id;
END;
`} as const;
