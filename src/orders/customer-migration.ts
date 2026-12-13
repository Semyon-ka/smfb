// Additive migration25; SQL1–24 and all prior facts remain unchanged.
export default {version:25,name:'order_customer_revisions',sql:`
CREATE TABLE order_customer_revisions (
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,order_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version BETWEEN 2 AND 9007199254740991),
 previous_customer_id TEXT,customer_id TEXT,command_id TEXT NOT NULL,actor_id TEXT NOT NULL,occurred_at TEXT NOT NULL,
 PRIMARY KEY(tenant_id,order_id,version),UNIQUE(tenant_id,command_id),
 FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,location_id,previous_customer_id) REFERENCES customers(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,location_id,customer_id) REFERENCES customers(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
) STRICT, WITHOUT ROWID;
CREATE TRIGGER order_customer_no_replace BEFORE INSERT ON order_customer_revisions
 WHEN EXISTS(SELECT 1 FROM order_customer_revisions WHERE tenant_id=NEW.tenant_id AND
 ((order_id=NEW.order_id AND version=NEW.version) OR command_id=NEW.command_id))
 BEGIN SELECT RAISE(ABORT,'customer selection history immutable'); END;
CREATE TRIGGER order_customer_no_update BEFORE UPDATE ON order_customer_revisions
 BEGIN SELECT RAISE(ABORT,'customer selection history immutable'); END;
CREATE TRIGGER order_customer_no_delete BEFORE DELETE ON order_customer_revisions
 BEGIN SELECT RAISE(ABORT,'customer selection history retained'); END;
CREATE TRIGGER order_customer_current BEFORE INSERT ON order_customer_revisions
 WHEN NOT EXISTS(SELECT 1 FROM order_current WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id
 AND id=NEW.order_id AND version=NEW.version AND effective_stage='draft' AND customer_id IS NEW.customer_id)
 BEGIN SELECT RAISE(ABORT,'customer selection source mismatch'); END;
`} as const;
