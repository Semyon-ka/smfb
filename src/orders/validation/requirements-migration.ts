// Append-only migration20; shipped SQL18/19 stay unchanged.
export default {version:20,name:'order_requirements_revisions',sql:`
CREATE TABLE order_requirements_revisions (
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,order_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version BETWEEN 2 AND 9007199254740991),
 command_id TEXT NOT NULL,actor_id TEXT NOT NULL,occurred_at TEXT NOT NULL,
 input TEXT NOT NULL CHECK(json_valid(input) AND json_type(input)='object' AND length(input)<=16000),
 PRIMARY KEY(tenant_id,order_id,version),UNIQUE(tenant_id,command_id),
 FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER order_requirements_no_replace BEFORE INSERT ON order_requirements_revisions
 WHEN EXISTS(SELECT 1 FROM order_requirements_revisions WHERE tenant_id=NEW.tenant_id AND
 ((order_id=NEW.order_id AND version=NEW.version) OR command_id=NEW.command_id))
 BEGIN SELECT RAISE(ABORT,'requirements history immutable'); END;
CREATE TRIGGER order_requirements_no_update BEFORE UPDATE ON order_requirements_revisions
 BEGIN SELECT RAISE(ABORT,'requirements history immutable'); END;
CREATE TRIGGER order_requirements_no_delete BEFORE DELETE ON order_requirements_revisions
 BEGIN SELECT RAISE(ABORT,'requirements history retained'); END;
` } as const;
