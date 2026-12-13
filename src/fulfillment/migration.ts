// Separate append-only execution facts: finalized orders/prices remain immutable.
export default {version:34,name:'fulfillment_admission',sql:`
CREATE TABLE fulfillment_events (
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,order_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
 order_version INTEGER NOT NULL CHECK(order_version>=2),
 action TEXT NOT NULL CHECK(action IN('admit','admit_unpaid','take','continue')),
 old_stage TEXT NOT NULL CHECK(old_stage IN('agreed','ready_for_assembly','executing')),
 stage TEXT NOT NULL CHECK(stage IN('ready_for_assembly','executing')),
 old_executor_id TEXT,executor_id TEXT,
 admission TEXT NOT NULL CHECK(json_valid(admission) AND json_type(admission)='object'),
 comment TEXT NOT NULL CHECK(length(comment)<=900),
 actor_id TEXT NOT NULL,command_id TEXT NOT NULL,occurred_at TEXT NOT NULL,
 PRIMARY KEY(tenant_id,order_id,version),UNIQUE(tenant_id,command_id),
 CHECK((stage='ready_for_assembly' AND executor_id IS NULL) OR (stage='executing' AND executor_id IS NOT NULL)),
 FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,executor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,old_executor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
) STRICT, WITHOUT ROWID;
CREATE TRIGGER fulfillment_event_no_replace BEFORE INSERT ON fulfillment_events
 WHEN EXISTS(SELECT 1 FROM fulfillment_events WHERE tenant_id=NEW.tenant_id AND
 ((order_id=NEW.order_id AND version=NEW.version) OR command_id=NEW.command_id))
 BEGIN SELECT RAISE(ABORT,'fulfillment history immutable'); END;
CREATE TRIGGER fulfillment_event_no_update BEFORE UPDATE ON fulfillment_events
 BEGIN SELECT RAISE(ABORT,'fulfillment history immutable'); END;
CREATE TRIGGER fulfillment_event_no_delete BEFORE DELETE ON fulfillment_events
 BEGIN SELECT RAISE(ABORT,'fulfillment history retained'); END;
CREATE TRIGGER fulfillment_event_current BEFORE INSERT ON fulfillment_events
 WHEN NEW.version<>coalesce((SELECT max(version)+1 FROM fulfillment_events WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id),1)
 OR NEW.order_version<>(SELECT version FROM order_current WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND id=NEW.order_id)
 OR 'agreed'<>(SELECT effective_stage FROM order_current WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND id=NEW.order_id)
 BEGIN SELECT RAISE(ABORT,'fulfillment source mismatch'); END;
`};
