export default {version:45,name:'bouquet_disassembly',sql:`
 CREATE TABLE bouquet_disassemblies (
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,bouquet_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,command_id TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK(json_valid(disposition) AND json_type(disposition)='array'),
  PRIMARY KEY(tenant_id,bouquet_id),UNIQUE(tenant_id,command_id),
  FOREIGN KEY(tenant_id,location_id,bouquet_id) REFERENCES bouquet_assemblies(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT,WITHOUT ROWID;
 CREATE TRIGGER bouquet_disassembly_no_replace BEFORE INSERT ON bouquet_disassemblies
  WHEN EXISTS(SELECT 1 FROM bouquet_disassemblies WHERE tenant_id=NEW.tenant_id AND (bouquet_id=NEW.bouquet_id OR command_id=NEW.command_id))
  OR EXISTS(SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
  BEGIN SELECT RAISE(ABORT,'bouquet disposition already recorded'); END;
 CREATE TRIGGER bouquet_disassembly_local_stock BEFORE INSERT ON bouquet_disassemblies
  WHEN NOT EXISTS(SELECT 1 FROM bouquet_current_placement p WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id
    AND p.origin_location_id=NEW.location_id AND p.location_id=NEW.location_id)
   OR EXISTS(SELECT 1 FROM bouquet_order_units WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id)
  BEGIN SELECT RAISE(ABORT,'bouquet is outside local storefront stock'); END;
 CREATE TRIGGER bouquet_disassembly_no_update BEFORE UPDATE ON bouquet_disassemblies
  BEGIN SELECT RAISE(ABORT,'bouquet disposition immutable'); END;
 CREATE TRIGGER bouquet_disassembly_no_delete BEFORE DELETE ON bouquet_disassemblies
  BEGIN SELECT RAISE(ABORT,'bouquet disposition immutable'); END;
 CREATE TRIGGER bouquet_disassembly_no_dispatch BEFORE INSERT ON stock_bouquet_transfer_lines
  WHEN EXISTS(SELECT 1 FROM bouquet_disassemblies WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id)
  BEGIN SELECT RAISE(ABORT,'disassembled bouquet cannot be transferred'); END;
 CREATE TRIGGER bouquet_disassembly_no_order_binding BEFORE INSERT ON bouquet_order_units
  WHEN EXISTS(SELECT 1 FROM bouquet_disassemblies WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id)
  BEGIN SELECT RAISE(ABORT,'disassembled bouquet cannot be linked to an order'); END;

 DROP TRIGGER stock_bouquet_account_owner;
 CREATE TRIGGER stock_bouquet_account_owner BEFORE INSERT ON stock_movements WHEN NEW.bouquet_transfer_id IS NULL
  AND EXISTS(SELECT 1 FROM bouquet_assemblies b WHERE b.tenant_id=NEW.tenant_id AND
   ((NEW.from_kind IN('assembly','transit') AND NEW.from_ref=b.id) OR (NEW.to_kind IN('assembly','transit') AND NEW.to_ref=b.id)))
  AND NOT EXISTS(SELECT 1 FROM bouquet_assemblies b WHERE b.tenant_id=NEW.tenant_id AND b.id=NEW.to_ref AND b.command_id=NEW.command_id
   AND b.location_id=NEW.location_id AND NEW.kind='allocate' AND NEW.from_kind='free' AND NEW.to_kind='assembly')
  AND NOT EXISTS(
   SELECT 1 FROM bouquet_disassemblies d
   JOIN bouquet_components c ON c.tenant_id=d.tenant_id AND c.bouquet_id=d.bouquet_id AND c.lot_id=NEW.lot_id
   JOIN json_each(d.disposition) line ON json_extract(line.value,'$.lineNumber')=c.line_number
   WHERE d.tenant_id=NEW.tenant_id AND d.bouquet_id=NEW.from_ref AND d.location_id=NEW.location_id
    AND d.location_id=NEW.command_location_id AND d.command_id=NEW.command_id AND d.actor_id=NEW.actor_id
    AND NOT EXISTS(SELECT 1 FROM commands WHERE tenant_id=d.tenant_id AND command_id=d.command_id)
    AND NEW.from_kind='assembly' AND NEW.from_used=c.was_assembled
    AND ((NEW.kind='release' AND NEW.line_number=c.line_number*2 AND NEW.to_kind='free' AND NEW.to_used=1
          AND NEW.quantity=json_extract(line.value,'$.returnUnits') AND NEW.reason='')
      OR (NEW.kind='write_off' AND NEW.line_number=c.line_number*2+1 AND NEW.to_kind IS NULL
          AND NEW.quantity=json_extract(line.value,'$.writeOffUnits') AND NEW.reason=json_extract(line.value,'$.movementReason')))
  ) BEGIN SELECT RAISE(ABORT,'canonical bouquet requires owning command'); END;

 CREATE TRIGGER bouquet_disassembly_complete BEFORE INSERT ON commands
  WHEN (NEW.type='bouquet.disassemble' AND NEW.outcome='applied'
    OR EXISTS(SELECT 1 FROM bouquet_disassemblies WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id))
  AND NOT EXISTS(
   SELECT 1 FROM bouquet_disassemblies d WHERE d.tenant_id=NEW.tenant_id AND d.command_id=NEW.command_id
    AND d.bouquet_id=NEW.object_id AND d.actor_id=NEW.actor_id AND d.location_id=NEW.location_id
    AND NEW.type='bouquet.disassemble' AND NEW.outcome='applied' AND NEW.expected_version=1 AND NEW.result_version=2
    AND EXISTS(SELECT 1 FROM bouquet_components WHERE tenant_id=d.tenant_id AND bouquet_id=d.bouquet_id)
    AND NOT EXISTS(SELECT 1 FROM stock_movements m WHERE m.tenant_id=d.tenant_id AND m.command_id=d.command_id
     AND (m.from_kind IS NOT 'assembly' OR m.from_ref IS NOT d.bouquet_id OR m.location_id!=d.location_id
       OR m.bouquet_transfer_id IS NOT NULL))
    AND NOT EXISTS(SELECT 1 FROM bouquet_components c
     WHERE c.tenant_id=d.tenant_id AND c.bouquet_id=d.bouquet_id AND c.quantity!=coalesce((
      SELECT sum(m.quantity) FROM stock_movements m WHERE m.tenant_id=d.tenant_id AND m.command_id=d.command_id
       AND m.line_number IN(c.line_number*2,c.line_number*2+1) AND m.lot_id=c.lot_id
       AND m.from_kind='assembly' AND m.from_ref=d.bouquet_id AND m.from_used=c.was_assembled
       AND m.kind IN('release','write_off')),0))
  ) BEGIN SELECT RAISE(ABORT,'incomplete bouquet disassembly'); END;
`} as const;
