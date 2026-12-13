// Versioned working-card changes are separate facts. Agreement and its sources stay frozen.
export default {version:54,name:'order_confirmed_edits',sql:`
CREATE TABLE order_confirmed_edit_events (
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,order_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
 order_version INTEGER NOT NULL CHECK(order_version>=2),
 kind TEXT NOT NULL CHECK(kind IN('publish','acknowledge')),
 published_version INTEGER NOT NULL CHECK(published_version BETWEEN 1 AND version),
 changes TEXT CHECK(changes IS NULL OR (json_valid(changes) AND json_type(changes)='object')),
 requires_ack INTEGER CHECK(requires_ack IN(0,1)),
 actor_id TEXT NOT NULL,command_id TEXT NOT NULL,occurred_at TEXT NOT NULL,
 CHECK((kind='publish' AND published_version=version AND changes IS NOT NULL AND requires_ack IS NOT NULL)
 OR (kind='acknowledge' AND published_version<version AND changes IS NULL AND requires_ack IS NULL)),
 PRIMARY KEY(tenant_id,order_id,version),UNIQUE(tenant_id,command_id),
 FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,order_id,published_version) REFERENCES order_confirmed_edit_events(tenant_id,order_id,version) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX order_confirmed_edit_ack_unique
 ON order_confirmed_edit_events(tenant_id,order_id,published_version,actor_id) WHERE kind='acknowledge';
CREATE TRIGGER order_confirmed_edit_no_replace BEFORE INSERT ON order_confirmed_edit_events
 WHEN EXISTS(SELECT 1 FROM order_confirmed_edit_events
 WHERE tenant_id=NEW.tenant_id AND (command_id=NEW.command_id OR (order_id=NEW.order_id AND
 (version=NEW.version OR (kind='acknowledge' AND NEW.kind=kind AND published_version=NEW.published_version AND actor_id=NEW.actor_id)))))
 BEGIN SELECT RAISE(ABORT,'confirmed order edit immutable'); END;
CREATE TRIGGER order_confirmed_edit_no_update BEFORE UPDATE ON order_confirmed_edit_events
 BEGIN SELECT RAISE(ABORT,'confirmed order edit immutable'); END;
CREATE TRIGGER order_confirmed_edit_no_delete BEFORE DELETE ON order_confirmed_edit_events
 BEGIN SELECT RAISE(ABORT,'confirmed order edit retained'); END;
CREATE TRIGGER order_confirmed_edit_current BEFORE INSERT ON order_confirmed_edit_events
 WHEN NOT EXISTS(SELECT 1 FROM order_current WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id
   AND id=NEW.order_id AND version=NEW.order_version AND effective_stage='agreed')
 OR NEW.version<>coalesce((SELECT max(version)+1 FROM order_confirmed_edit_events
   WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id),1)
 OR (NEW.kind='acknowledge' AND ((SELECT executor_id FROM fulfillment_events
   WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND order_id=NEW.order_id
   ORDER BY version DESC LIMIT 1) IS NOT NEW.actor_id OR NOT EXISTS(SELECT 1 FROM order_confirmed_edit_events published
   WHERE published.tenant_id=NEW.tenant_id AND published.location_id=NEW.location_id AND published.order_id=NEW.order_id
     AND published.kind='publish' AND (published.requires_ack=1 OR published.actor_id<>NEW.actor_id)
     AND published.version=NEW.published_version AND published.version=(SELECT max(version) FROM order_confirmed_edit_events
       WHERE tenant_id=NEW.tenant_id AND order_id=NEW.order_id AND kind='publish'))))
 BEGIN SELECT RAISE(ABORT,'confirmed order edit source mismatch'); END;
`} as const;
