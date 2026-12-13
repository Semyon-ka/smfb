// Draft reservations and explicit returns are immutable order revisions.
function retain(table: string) {
 return `CREATE TRIGGER ${table}_no_replace BEFORE INSERT ON ${table}
 WHEN EXISTS(SELECT 1 FROM ${table} WHERE tenant_id=NEW.tenant_id AND
  ((order_id=NEW.order_id AND (line_id=NEW.line_id OR version=NEW.version)) OR command_id=NEW.command_id))
 BEGIN SELECT RAISE(ABORT,'ready bouquet history immutable'); END;
 CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'ready bouquet history immutable'); END;
 CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'ready bouquet history retained'); END;`;
}
export default {version:47,name:'order_ready_bouquets',sql:`
 CREATE TABLE order_ready_bouquets (
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,order_id TEXT NOT NULL,line_id TEXT NOT NULL,
  bouquet_id TEXT NOT NULL,instance_version INTEGER NOT NULL CHECK(instance_version>=1),
  name TEXT NOT NULL,total_minor TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>=2),actor_id TEXT NOT NULL,command_id TEXT NOT NULL,occurred_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,order_id,line_id),UNIQUE(tenant_id,command_id),UNIQUE(tenant_id,order_id,version),
  FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,bouquet_id) REFERENCES bouquet_assemblies(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT, WITHOUT ROWID;
 CREATE INDEX ready_bouquet_reservation_lookup ON order_ready_bouquets(tenant_id,bouquet_id);
 CREATE TABLE order_ready_bouquet_releases (
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,order_id TEXT NOT NULL,line_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>=2),actor_id TEXT NOT NULL,command_id TEXT NOT NULL,occurred_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,order_id,line_id),UNIQUE(tenant_id,command_id),UNIQUE(tenant_id,order_id,version),
  FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,order_id,line_id) REFERENCES order_ready_bouquets(tenant_id,order_id,line_id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT, WITHOUT ROWID;
 CREATE VIEW order_active_ready_bouquets AS SELECT r.* FROM order_ready_bouquets r
 WHERE NOT EXISTS(SELECT 1 FROM order_ready_bouquet_releases d
  WHERE d.tenant_id=r.tenant_id AND d.order_id=r.order_id AND d.line_id=r.line_id);
 CREATE VIEW bouquet_order_binding AS
 SELECT tenant_id,location_id,bouquet_id,order_id,line_id,unit_number,NULL AS reserved_at_instance_version FROM bouquet_order_units
 UNION ALL
 SELECT tenant_id,location_id,bouquet_id,order_id,line_id,'1',instance_version FROM order_active_ready_bouquets;
 ${retain('order_ready_bouquets')}
 ${retain('order_ready_bouquet_releases')}
 CREATE TRIGGER ready_bouquet_reserve_available BEFORE INSERT ON order_ready_bouquets WHEN
  EXISTS(SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
  OR NOT EXISTS(SELECT 1 FROM order_current o WHERE o.tenant_id=NEW.tenant_id AND o.location_id=NEW.location_id
    AND o.id=NEW.order_id AND o.version=NEW.version AND o.effective_stage='draft'
    AND EXISTS(SELECT 1 FROM locations l WHERE l.tenant_id=o.tenant_id AND l.id=o.location_id AND l.kind='store'))
  OR NOT EXISTS(SELECT 1 FROM bouquet_current_placement p
    WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id
    AND p.location_id=NEW.location_id AND p.version=NEW.instance_version)
  OR EXISTS(SELECT 1 FROM bouquet_disassemblies d WHERE d.tenant_id=NEW.tenant_id AND d.bouquet_id=NEW.bouquet_id)
  OR EXISTS(SELECT 1 FROM bouquet_order_binding b WHERE b.tenant_id=NEW.tenant_id AND
    (b.bouquet_id=NEW.bouquet_id OR (b.order_id=NEW.order_id AND b.line_id=NEW.line_id)))
 BEGIN SELECT RAISE(ABORT,'ready bouquet unavailable'); END;
 CREATE TRIGGER ready_bouquet_release_available BEFORE INSERT ON order_ready_bouquet_releases WHEN
  EXISTS(SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
  OR NOT EXISTS(SELECT 1 FROM order_current o WHERE o.tenant_id=NEW.tenant_id AND o.location_id=NEW.location_id
    AND o.id=NEW.order_id AND o.version=NEW.version-1 AND o.effective_stage IN('draft','cancelled'))
  OR NOT EXISTS(SELECT 1 FROM order_active_ready_bouquets r
    JOIN bouquet_current_placement p ON p.tenant_id=r.tenant_id AND p.bouquet_id=r.bouquet_id
    WHERE r.tenant_id=NEW.tenant_id AND r.order_id=NEW.order_id AND r.line_id=NEW.line_id
      AND r.version<NEW.version AND p.location_id=NEW.location_id)
 BEGIN SELECT RAISE(ABORT,'ready bouquet release unavailable'); END;
 DROP TRIGGER order_finalized_root_guard;
 CREATE TRIGGER order_finalized_root_guard BEFORE UPDATE ON orders
 WHEN EXISTS(SELECT 1 FROM order_finalizations WHERE tenant_id=OLD.tenant_id AND order_id=OLD.id)
 AND NOT(NEW.version=OLD.version+1 AND NEW.customer_id IS OLD.customer_id AND
  ((OLD.stage='draft' AND NEW.stage='cancelled') OR
   (OLD.stage='cancelled' AND NEW.stage='cancelled'
    AND NEW.cancelled_by IS OLD.cancelled_by AND NEW.cancelled_at IS OLD.cancelled_at
    AND NEW.cancel_reason IS OLD.cancel_reason AND NEW.cancel_comment IS OLD.cancel_comment
    AND EXISTS(SELECT 1 FROM order_ready_bouquet_releases
     WHERE tenant_id=OLD.tenant_id AND location_id=OLD.location_id AND order_id=OLD.id AND version=NEW.version))))
 BEGIN SELECT RAISE(ABORT,'finalized order requires an explicit supported transition'); END;
 CREATE VIEW ready_bouquet_command_effects AS
 SELECT tenant_id,location_id,order_id,command_id,version,'order.bouquet.reserve' AS effect_type FROM order_ready_bouquets
 UNION ALL
 SELECT tenant_id,location_id,order_id,command_id,version,'order.bouquet.release' FROM order_ready_bouquet_releases;
 CREATE TRIGGER ready_bouquet_command_effect BEFORE INSERT ON commands
 WHEN EXISTS(
  SELECT 1 FROM ready_bouquet_command_effects effect
  WHERE effect.tenant_id=NEW.tenant_id AND effect.command_id=NEW.command_id
   AND (effect.effect_type<>NEW.type OR effect.order_id<>NEW.object_id OR NEW.outcome<>'applied'
    OR effect.version<>NEW.result_version OR effect.version<>NEW.expected_version+1
    OR NOT EXISTS(SELECT 1 FROM orders WHERE tenant_id=effect.tenant_id AND location_id=effect.location_id
     AND id=effect.order_id AND version=effect.version))
 )
 OR (NEW.outcome='applied' AND NEW.type IN('order.bouquet.reserve','order.bouquet.release')
  AND NOT EXISTS(SELECT 1 FROM ready_bouquet_command_effects WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id))
 BEGIN SELECT RAISE(ABORT,'ready bouquet command effect mismatch'); END;
 CREATE TRIGGER reserved_bouquet_no_disassembly BEFORE INSERT ON bouquet_disassemblies
 WHEN EXISTS(SELECT 1 FROM order_active_ready_bouquets WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id)
 BEGIN SELECT RAISE(ABORT,'ready bouquet reserved'); END;
 CREATE TRIGGER reserved_bouquet_no_edit BEFORE INSERT ON bouquet_component_edits
 WHEN EXISTS(SELECT 1 FROM order_active_ready_bouquets WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id)
 BEGIN SELECT RAISE(ABORT,'ready bouquet reserved'); END;
 CREATE TRIGGER reserved_bouquet_no_order_assembly BEFORE INSERT ON bouquet_order_units
 WHEN EXISTS(SELECT 1 FROM order_active_ready_bouquets WHERE tenant_id=NEW.tenant_id AND
  (bouquet_id=NEW.bouquet_id OR (order_id=NEW.order_id AND line_id=NEW.line_id)))
 BEGIN SELECT RAISE(ABORT,'ready bouquet reserved'); END;
`};
