export default {version:48,name:'order_assembled_bouquet_releases',sql:`
 CREATE TABLE order_assembled_bouquet_releases (
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,order_id TEXT NOT NULL,bouquet_id TEXT NOT NULL,
  instance_version INTEGER NOT NULL CHECK(instance_version>=1),
  version INTEGER NOT NULL CHECK(version>=2),actor_id TEXT NOT NULL,command_id TEXT NOT NULL,occurred_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,bouquet_id),UNIQUE(tenant_id,command_id),UNIQUE(tenant_id,order_id,version),
  FOREIGN KEY(tenant_id,bouquet_id) REFERENCES bouquet_order_units(tenant_id,bouquet_id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT,WITHOUT ROWID;
 CREATE TRIGGER assembled_bouquet_release_guard BEFORE INSERT ON order_assembled_bouquet_releases WHEN
  EXISTS(SELECT 1 FROM order_assembled_bouquet_releases
   WHERE tenant_id=NEW.tenant_id AND (bouquet_id=NEW.bouquet_id OR command_id=NEW.command_id
     OR (order_id=NEW.order_id AND version=NEW.version)))
  OR EXISTS(SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
  OR NOT EXISTS(SELECT 1 FROM bouquet_order_units u
   JOIN order_current o ON o.tenant_id=u.tenant_id AND o.location_id=u.location_id AND o.id=u.order_id
   JOIN locations l ON l.tenant_id=o.tenant_id AND l.id=o.location_id AND l.kind='store'
   JOIN bouquet_current_placement p ON p.tenant_id=u.tenant_id AND p.bouquet_id=u.bouquet_id
   WHERE u.tenant_id=NEW.tenant_id AND u.location_id=NEW.location_id AND u.order_id=NEW.order_id AND u.bouquet_id=NEW.bouquet_id
    AND o.effective_stage='cancelled' AND o.version=NEW.version-1
    AND p.location_id=NEW.location_id AND p.version=NEW.instance_version AND p.transfer_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM bouquet_disassemblies d WHERE d.tenant_id=u.tenant_id AND d.bouquet_id=u.bouquet_id))
  BEGIN SELECT RAISE(ABORT,'assembled bouquet release unavailable'); END;
 CREATE TRIGGER assembled_bouquet_release_no_update BEFORE UPDATE ON order_assembled_bouquet_releases
  BEGIN SELECT RAISE(ABORT,'assembled bouquet release immutable'); END;
 CREATE TRIGGER assembled_bouquet_release_no_delete BEFORE DELETE ON order_assembled_bouquet_releases
  BEGIN SELECT RAISE(ABORT,'assembled bouquet release retained'); END;

 -- Read authority for historical composition and transfers remains in bouquet_order_binding.
 CREATE VIEW bouquet_active_order_binding AS
 SELECT u.tenant_id,u.location_id,u.bouquet_id,u.order_id,u.line_id,u.unit_number,NULL AS reserved_at_instance_version
 FROM bouquet_order_units u
 WHERE NOT EXISTS(SELECT 1 FROM order_assembled_bouquet_releases r WHERE r.tenant_id=u.tenant_id AND r.bouquet_id=u.bouquet_id)
 UNION ALL
 SELECT tenant_id,location_id,bouquet_id,order_id,line_id,'1',instance_version FROM order_active_ready_bouquets;

 DROP TRIGGER ready_bouquet_reserve_available;
 CREATE TRIGGER ready_bouquet_reserve_available BEFORE INSERT ON order_ready_bouquets WHEN
  EXISTS(SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
  OR NOT EXISTS(SELECT 1 FROM order_current o WHERE o.tenant_id=NEW.tenant_id AND o.location_id=NEW.location_id
    AND o.id=NEW.order_id AND o.version=NEW.version AND o.effective_stage='draft'
    AND EXISTS(SELECT 1 FROM locations l WHERE l.tenant_id=o.tenant_id AND l.id=o.location_id AND l.kind='store'))
  OR NOT EXISTS(SELECT 1 FROM bouquet_current_placement p
    WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id
    AND p.location_id=NEW.location_id AND p.version=NEW.instance_version)
  OR EXISTS(SELECT 1 FROM bouquet_disassemblies d WHERE d.tenant_id=NEW.tenant_id AND d.bouquet_id=NEW.bouquet_id)
  OR EXISTS(SELECT 1 FROM bouquet_active_order_binding b WHERE b.tenant_id=NEW.tenant_id AND
    (b.bouquet_id=NEW.bouquet_id OR (b.order_id=NEW.order_id AND b.line_id=NEW.line_id)))
  BEGIN SELECT RAISE(ABORT,'ready bouquet unavailable'); END;

 DROP TRIGGER order_finalized_root_guard;
 CREATE TRIGGER order_finalized_root_guard BEFORE UPDATE ON orders
  WHEN EXISTS(SELECT 1 FROM order_finalizations WHERE tenant_id=OLD.tenant_id AND order_id=OLD.id)
  AND NOT(NEW.version=OLD.version+1 AND NEW.customer_id IS OLD.customer_id AND
   ((OLD.stage='draft' AND NEW.stage='cancelled') OR
    (OLD.stage='cancelled' AND NEW.stage='cancelled'
     AND NEW.cancelled_by IS OLD.cancelled_by AND NEW.cancelled_at IS OLD.cancelled_at
     AND NEW.cancel_reason IS OLD.cancel_reason AND NEW.cancel_comment IS OLD.cancel_comment
     AND (EXISTS(SELECT 1 FROM order_ready_bouquet_releases
       WHERE tenant_id=OLD.tenant_id AND location_id=OLD.location_id AND order_id=OLD.id AND version=NEW.version)
      OR EXISTS(SELECT 1 FROM order_assembled_bouquet_releases
       WHERE tenant_id=OLD.tenant_id AND location_id=OLD.location_id AND order_id=OLD.id AND version=NEW.version)))))
  BEGIN SELECT RAISE(ABORT,'finalized order requires an explicit supported transition'); END;

 CREATE TRIGGER assembled_bouquet_release_effect BEFORE INSERT ON commands WHEN
  EXISTS(SELECT 1 FROM order_assembled_bouquet_releases r WHERE r.tenant_id=NEW.tenant_id AND r.command_id=NEW.command_id
    AND (NEW.type<>'order.bouquet.unit.release' OR NEW.outcome<>'applied' OR NEW.object_id<>r.order_id
      OR NEW.actor_id<>r.actor_id OR NEW.location_id<>r.location_id OR NEW.result_version<>r.version
      OR NEW.expected_version+1<>r.version
      OR NOT EXISTS(SELECT 1 FROM orders o WHERE o.tenant_id=r.tenant_id AND o.location_id=r.location_id
        AND o.id=r.order_id AND o.version=r.version AND o.stage='cancelled')))
  OR (NEW.type='order.bouquet.unit.release' AND NEW.outcome='applied'
    AND NOT EXISTS(SELECT 1 FROM order_assembled_bouquet_releases WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id))
  BEGIN SELECT RAISE(ABORT,'assembled bouquet release effect mismatch'); END;
 `};
