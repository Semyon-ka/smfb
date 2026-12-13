// Additive lifecycle fact. Shipped SQL18–21 and their populated tables stay unchanged.
// The effective stage is authoritative; a later CRM/settings change cannot undo agreement.
export default {version:22,name:'order_finalizations',sql:`
CREATE TABLE order_finalizations (
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,order_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version BETWEEN 2 AND 9007199254740991),
 recipient_version INTEGER NOT NULL CHECK(recipient_version>=2 AND recipient_version<version),
 requirements_version INTEGER NOT NULL CHECK(requirements_version>=2 AND requirements_version<version),
 pricing_version INTEGER NOT NULL CHECK(pricing_version>=2 AND pricing_version<version),
 customer_snapshot TEXT NOT NULL CHECK(json_valid(customer_snapshot) AND json_type(customer_snapshot)='object' AND length(customer_snapshot)<=16000),
 command_id TEXT NOT NULL,actor_id TEXT NOT NULL,occurred_at TEXT NOT NULL,
 PRIMARY KEY(tenant_id,order_id),UNIQUE(tenant_id,command_id),
 FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,order_id,recipient_version) REFERENCES order_recipient_revisions(tenant_id,order_id,version) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,order_id,requirements_version) REFERENCES order_requirements_revisions(tenant_id,order_id,version) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,order_id,pricing_version) REFERENCES order_price_applications(tenant_id,order_id,version) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER order_finalization_no_replace BEFORE INSERT ON order_finalizations
 WHEN EXISTS(SELECT 1 FROM order_finalizations WHERE tenant_id=NEW.tenant_id AND (order_id=NEW.order_id OR command_id=NEW.command_id))
 BEGIN SELECT RAISE(ABORT,'finalization immutable'); END;
CREATE TRIGGER order_finalization_no_update BEFORE UPDATE ON order_finalizations
 BEGIN SELECT RAISE(ABORT,'finalization immutable'); END;
CREATE TRIGGER order_finalization_no_delete BEFORE DELETE ON order_finalizations
 BEGIN SELECT RAISE(ABORT,'finalization retained'); END;
CREATE TRIGGER order_finalization_current BEFORE INSERT ON order_finalizations
 WHEN NOT EXISTS(SELECT 1 FROM orders WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND id=NEW.order_id
  AND stage='draft' AND version=NEW.version AND customer_id=json_extract(NEW.customer_snapshot,'$.id'))
 OR NEW.recipient_version<>(SELECT max(version) FROM order_recipient_revisions WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id)
 OR NEW.requirements_version<>(SELECT max(version) FROM order_requirements_revisions WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id)
 OR NEW.pricing_version<>(SELECT max(version) FROM order_price_applications WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id)
 BEGIN SELECT RAISE(ABORT,'finalization source mismatch'); END;
CREATE VIEW order_current AS SELECT o.*,
 CASE WHEN o.stage='cancelled' THEN 'cancelled' WHEN f.order_id IS NOT NULL THEN 'agreed' ELSE 'draft' END effective_stage
 FROM orders o LEFT JOIN order_finalizations f ON f.tenant_id=o.tenant_id AND f.order_id=o.id;
CREATE TRIGGER order_finalized_root_guard BEFORE UPDATE ON orders
 WHEN EXISTS(SELECT 1 FROM order_finalizations WHERE tenant_id=OLD.tenant_id AND order_id=OLD.id)
 AND NOT(OLD.stage='draft' AND NEW.stage='cancelled' AND NEW.version=OLD.version+1 AND NEW.customer_id IS OLD.customer_id)
 BEGIN SELECT RAISE(ABORT,'finalized order requires an explicit supported transition'); END;
CREATE TRIGGER order_finalized_recipient_guard BEFORE INSERT ON order_recipient_revisions
 WHEN EXISTS(SELECT 1 FROM order_finalizations WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id)
 BEGIN SELECT RAISE(ABORT,'finalized recipient retained'); END;
CREATE TRIGGER order_finalized_requirements_guard BEFORE INSERT ON order_requirements_revisions
 WHEN EXISTS(SELECT 1 FROM order_finalizations WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id)
 BEGIN SELECT RAISE(ABORT,'finalized requirements retained'); END;
CREATE TRIGGER order_finalized_calculation_guard BEFORE INSERT ON order_price_calculations
 WHEN EXISTS(SELECT 1 FROM order_finalizations WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id)
 BEGIN SELECT RAISE(ABORT,'finalized price retained'); END;
CREATE TRIGGER order_finalized_price_guard BEFORE INSERT ON order_price_applications
 WHEN EXISTS(SELECT 1 FROM order_finalizations WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id)
 BEGIN SELECT RAISE(ABORT,'finalized price retained'); END;
CREATE TRIGGER order_finalized_event_guard BEFORE INSERT ON order_events
 WHEN EXISTS(SELECT 1 FROM order_finalizations WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id)
 AND NOT(NEW.kind='cancelled' AND EXISTS(SELECT 1 FROM orders WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id
  AND id=NEW.order_id AND stage='cancelled' AND version=NEW.version))
 BEGIN SELECT RAISE(ABORT,'finalized history retained'); END;
`} as const;
