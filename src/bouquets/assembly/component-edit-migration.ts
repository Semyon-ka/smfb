import disassembly from './disassembly-migration.js';
import ready from '../../stock/transfers/ready-migration.js';

function section(sql:string,start:string,end:string):string {
  const first=sql.indexOf(start),last=sql.indexOf(end,first+start.length);
  if(first<0||last<0)throw new Error('BOUQUET_EDIT_MIGRATION_SOURCE_CHANGED');
  return sql.slice(first,last);
}

const movementTable=section(ready.sql,'CREATE TABLE stock_movements_next (','INSERT INTO stock_movements_next(')
  .replace('REFERENCES bouquet_components(tenant_id,bouquet_id,line_number,lot_id)','REFERENCES bouquet_component_identities(tenant_id,bouquet_id,line_number,lot_id)');
const movementIndexes=section(ready.sql,'CREATE INDEX stock_movement_lot ','CREATE TRIGGER bouquet_transfer_movement_shape');
const transferGuards=section(ready.sql,'CREATE TRIGGER bouquet_transfer_movement_shape','CREATE TRIGGER stock_bouquet_account_owner')
  .replaceAll('bouquet_components','bouquet_active_components');
const placement=section(ready.sql,'CREATE VIEW bouquet_current_placement','CREATE UNIQUE INDEX bouquet_component_transfer_identity')
  .replace('coalesce(p.version,1) AS version',`max(coalesce(p.version,1),coalesce((SELECT max(e.placement_version)
    FROM bouquet_component_edits e WHERE e.tenant_id=b.tenant_id AND e.bouquet_id=b.id),1)) AS version`);
const owner=section(disassembly.sql,'CREATE TRIGGER stock_bouquet_account_owner','CREATE TRIGGER bouquet_disassembly_complete');
const disassemblyComplete=disassembly.sql.slice(disassembly.sql.indexOf('CREATE TRIGGER bouquet_disassembly_complete'))
  .replaceAll('bouquet_components','bouquet_active_components')
  .replace('SELECT sum(m.quantity) FROM stock_movements m WHERE',`SELECT sum(m.quantity) FROM stock_movements m
       JOIN json_each(d.disposition) line ON json_extract(line.value,'$.lineNumber')=c.line_number WHERE`)
  .replaceAll('c.line_number*2','CAST(line.key AS INTEGER)*2')
  .replace('NEW.expected_version=1 AND NEW.result_version=2',`NEW.expected_version=coalesce((SELECT max(e.version)
       FROM bouquet_component_edits e WHERE e.tenant_id=d.tenant_id AND e.bouquet_id=d.bouquet_id),1)
     AND NEW.result_version=NEW.expected_version+1`);
const moneyField=(document:string,path:string)=>`coalesce((json_type(${document},'${path}')='text'
  AND length(json_extract(${document},'${path}')) BETWEEN 1 AND 19
  AND json_extract(${document},'${path}') NOT GLOB '*[^0-9]*'),0)`;
const editAllowed=`
   SELECT 1 FROM bouquet_component_edits e
   JOIN bouquet_component_identities c ON c.tenant_id=e.tenant_id AND c.bouquet_id=e.bouquet_id AND c.line_number=e.removed_line
   WHERE e.tenant_id=NEW.tenant_id AND e.command_id=NEW.command_id AND e.actor_id=NEW.actor_id
    AND e.location_id=NEW.location_id AND e.location_id=NEW.command_location_id AND NEW.quantity=1
    AND NOT EXISTS(SELECT 1 FROM commands WHERE tenant_id=e.tenant_id AND command_id=e.command_id)
    AND EXISTS(SELECT 1 FROM stock_lots WHERE tenant_id=NEW.tenant_id AND id=NEW.lot_id AND version+1=NEW.lot_version)
    AND (SELECT coalesce(sum(
      CASE WHEN m.to_kind=NEW.from_kind AND m.to_ref IS NEW.from_ref AND m.to_used=NEW.from_used THEN m.quantity ELSE 0 END-
      CASE WHEN m.from_kind=NEW.from_kind AND m.from_ref IS NEW.from_ref AND m.from_used=NEW.from_used THEN m.quantity ELSE 0 END),0)
     FROM stock_movements m WHERE m.tenant_id=NEW.tenant_id AND m.location_id=NEW.location_id AND m.lot_id=NEW.lot_id)>=NEW.quantity
    AND (NEW.from_kind!='free' OR (SELECT coalesce(sum(
      CASE WHEN m.to_kind='free' THEN m.quantity ELSE 0 END-CASE WHEN m.from_kind='free' THEN m.quantity ELSE 0 END),0)
     FROM stock_movements m WHERE m.tenant_id=NEW.tenant_id AND m.location_id=NEW.location_id AND m.lot_id=NEW.lot_id)
     -coalesce((SELECT h.quantity FROM stock_private_holds h WHERE h.tenant_id=NEW.tenant_id AND h.location_id=NEW.location_id
      AND h.lot_id=NEW.lot_id ORDER BY h.lot_version DESC LIMIT 1),0)>=NEW.quantity)
    AND ((NEW.line_number=0 AND NEW.kind='write_off' AND NEW.from_kind='assembly' AND NEW.from_ref=e.bouquet_id
      AND NEW.lot_id=c.lot_id AND NEW.from_used=c.was_assembled AND NEW.reason=e.movement_reason)
     OR (NEW.line_number=1 AND NEW.kind='allocate' AND NEW.from_kind='free' AND NEW.to_kind='assembly' AND NEW.to_ref=e.bouquet_id
      AND NEW.lot_id=json_extract(e.replacement,'$.lotId') AND NEW.from_used=json_extract(e.replacement,'$.wasAssembled')
      AND NEW.to_used=NEW.from_used AND NEW.reason=''))`;

export default {version:46,name:'bouquet_component_edits',sql:`
 CREATE TABLE bouquet_component_identities (
  tenant_id TEXT NOT NULL,bouquet_id TEXT NOT NULL,line_number INTEGER NOT NULL CHECK(line_number BETWEEN 0 AND 9007199254740991),
  lot_id TEXT NOT NULL,was_assembled INTEGER NOT NULL CHECK(was_assembled IN(0,1)),
  PRIMARY KEY(tenant_id,bouquet_id,line_number),UNIQUE(tenant_id,bouquet_id,line_number,lot_id),
  FOREIGN KEY(tenant_id,bouquet_id) REFERENCES bouquet_assemblies(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,lot_id) REFERENCES stock_lots(tenant_id,id) ON DELETE RESTRICT
 ) STRICT,WITHOUT ROWID;
 INSERT INTO bouquet_component_identities SELECT tenant_id,bouquet_id,line_number,lot_id,was_assembled FROM bouquet_components;
 CREATE TABLE bouquet_component_edits (
  tenant_id TEXT NOT NULL,bouquet_id TEXT NOT NULL,version INTEGER NOT NULL CHECK(version BETWEEN 2 AND 9007199254740893),
  placement_version INTEGER NOT NULL CHECK(placement_version>=2),location_id TEXT NOT NULL,removed_line INTEGER NOT NULL,
  replacement TEXT CHECK(replacement IS NULL OR (json_valid(replacement) AND json_type(replacement)='object')),
  movement_reason TEXT NOT NULL,reason TEXT NOT NULL CHECK(json_valid(reason)),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),actor_id TEXT NOT NULL,command_id TEXT NOT NULL,
  PRIMARY KEY(tenant_id,bouquet_id,version),UNIQUE(tenant_id,command_id),
  FOREIGN KEY(tenant_id,location_id,bouquet_id) REFERENCES bouquet_assemblies(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,bouquet_id,removed_line) REFERENCES bouquet_component_identities(tenant_id,bouquet_id,line_number) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT,WITHOUT ROWID;
 CREATE INDEX bouquet_edits_removed_line ON bouquet_component_edits(tenant_id,bouquet_id,removed_line);
 CREATE VIEW bouquet_active_components AS
  WITH sources AS (
   SELECT tenant_id,bouquet_id,line_number,lot_id,quantity,was_assembled FROM bouquet_components
   UNION ALL SELECT tenant_id,bouquet_id,version+98,json_extract(replacement,'$.lotId'),1,
    json_extract(replacement,'$.wasAssembled') FROM bouquet_component_edits WHERE replacement IS NOT NULL
  ), counted AS (
   SELECT c.tenant_id,c.bouquet_id,c.line_number,c.lot_id,c.was_assembled,c.quantity-(SELECT count(*) FROM bouquet_component_edits e
    WHERE e.tenant_id=c.tenant_id AND e.bouquet_id=c.bouquet_id AND e.removed_line=c.line_number) quantity FROM sources c
  ) SELECT * FROM counted WHERE quantity>0;

 CREATE TRIGGER bouquet_register_initial_component AFTER INSERT ON bouquet_components
  BEGIN INSERT INTO bouquet_component_identities VALUES(NEW.tenant_id,NEW.bouquet_id,NEW.line_number,NEW.lot_id,NEW.was_assembled); END;
 CREATE TRIGGER bouquet_identity_no_replace BEFORE INSERT ON bouquet_component_identities
  WHEN EXISTS(SELECT 1 FROM bouquet_component_identities WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id AND line_number=NEW.line_number)
  BEGIN SELECT RAISE(ABORT,'bouquet component identity immutable'); END;
 CREATE TRIGGER bouquet_identity_no_update BEFORE UPDATE ON bouquet_component_identities
  BEGIN SELECT RAISE(ABORT,'bouquet component identity immutable'); END;
 CREATE TRIGGER bouquet_identity_no_delete BEFORE DELETE ON bouquet_component_identities
  BEGIN SELECT RAISE(ABORT,'bouquet component identity immutable'); END;
 CREATE TRIGGER bouquet_edit_scope BEFORE INSERT ON bouquet_component_edits WHEN
   NEW.version!=coalesce((SELECT max(version) FROM bouquet_component_edits WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id),1)+1
   OR EXISTS(SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
   OR EXISTS(SELECT 1 FROM bouquet_component_edits WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
   OR NOT EXISTS(SELECT 1 FROM bouquet_current_placement p WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id
     AND p.location_id=NEW.location_id AND p.origin_location_id=NEW.location_id AND p.version+1=NEW.placement_version)
   OR EXISTS(SELECT 1 FROM bouquet_disassemblies WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id)
   OR EXISTS(SELECT 1 FROM bouquet_order_units WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id)
   OR NOT EXISTS(SELECT 1 FROM bouquet_active_components WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id AND line_number=NEW.removed_line)
  BEGIN SELECT RAISE(ABORT,'bouquet edit source changed'); END;
 CREATE TRIGGER bouquet_edit_no_update BEFORE UPDATE ON bouquet_component_edits
  BEGIN SELECT RAISE(ABORT,'bouquet edit immutable'); END;
 CREATE TRIGGER bouquet_edit_no_delete BEFORE DELETE ON bouquet_component_edits
  BEGIN SELECT RAISE(ABORT,'bouquet edit immutable'); END;
 CREATE TRIGGER bouquet_register_replacement AFTER INSERT ON bouquet_component_edits WHEN NEW.replacement IS NOT NULL
  BEGIN INSERT INTO bouquet_component_identities VALUES(NEW.tenant_id,NEW.bouquet_id,NEW.version+98,
    json_extract(NEW.replacement,'$.lotId'),json_extract(NEW.replacement,'$.wasAssembled')); END;

 DROP TRIGGER stock_transfer_event_chain;
 DROP TRIGGER bouquet_transfer_event_chain;
 DROP TRIGGER bouquet_placement_chain;
 DROP TRIGGER bouquet_disassembly_complete;
 DROP VIEW bouquet_current_placement;
 ${placement}
 ${movementTable}
 INSERT INTO stock_movements_next SELECT * FROM stock_movements;
 DROP TABLE stock_movements;
 ALTER TABLE stock_movements_next RENAME TO stock_movements;
 ${movementIndexes}
 ${transferGuards}
 ${owner.replaceAll('bouquet_components','bouquet_active_components').replaceAll('c.line_number*2','CAST(line.key AS INTEGER)*2').replace(
   ") BEGIN SELECT RAISE(ABORT,'canonical bouquet requires owning command'); END;",
   `) AND NOT EXISTS(${editAllowed}) BEGIN SELECT RAISE(ABORT,'canonical bouquet requires owning command'); END;`)}
 ${disassemblyComplete}
 CREATE TRIGGER bouquet_edit_complete BEFORE INSERT ON commands
  WHEN (NEW.type='bouquet.component.replace' AND NEW.outcome='applied'
   OR EXISTS(SELECT 1 FROM bouquet_component_edits WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id))
  AND NOT EXISTS(SELECT 1 FROM bouquet_component_edits e WHERE e.tenant_id=NEW.tenant_id AND e.command_id=NEW.command_id
    AND e.bouquet_id=NEW.object_id AND e.actor_id=NEW.actor_id AND e.location_id=NEW.location_id
    AND NEW.type='bouquet.component.replace' AND NEW.outcome='applied' AND e.version=NEW.result_version AND e.version=NEW.expected_version+1
    AND json_type(e.snapshot,'$.name')='text' AND json_type(e.snapshot,'$.packagingRecorded') IN('true','false')
    AND json_type(e.snapshot,'$.decoration.description')='text' AND json_type(e.snapshot,'$.decoration.includesPackaging') IN('true','false')
    AND ${moneyField('e.snapshot','$.decoration.priceMinor')} AND ${moneyField('e.snapshot','$.materialsMinor')}
    AND ${moneyField('e.snapshot','$.includedPackagingMinor')} AND ${moneyField('e.snapshot','$.totalMinor')}
    AND json_type(e.snapshot,'$.components')='array' AND json_array_length(e.snapshot,'$.components') BETWEEN 1 AND 100
    AND json_array_length(e.snapshot,'$.components')=(SELECT count(*) FROM bouquet_active_components WHERE tenant_id=e.tenant_id AND bouquet_id=e.bouquet_id)
    AND json_array_length(e.snapshot,'$.components')=(SELECT count(DISTINCT json_extract(j.value,'$.lineNumber')) FROM json_each(e.snapshot,'$.components') j)
    AND NOT EXISTS(SELECT 1 FROM json_each(e.snapshot,'$.components') j WHERE j.type!='object'
     OR json_type(j.value,'$.lineNumber') IS NOT 'integer' OR json_type(j.value,'$.units') IS NOT 'integer'
     OR json_type(j.value,'$.lotVersion') IS NOT 'integer' OR json_type(j.value,'$.retailPriceVersion') IS NOT 'integer'
     OR json_type(j.value,'$.productId') IS NOT 'text' OR json_type(j.value,'$.productName') IS NOT 'text'
     OR coalesce(json_extract(j.value,'$.kind') NOT IN('flower','greenery','packaging'),1)
     OR coalesce(json_extract(j.value,'$.unit') NOT IN('piece','sheet'),1)
     OR coalesce(json_type(j.value,'$.wasAssembled') NOT IN('true','false'),1)
     OR coalesce(json_type(j.value,'$.includedInDecoration') NOT IN('true','false'),1)
     OR NOT ${moneyField('j.value','$.retailPriceMinor')} OR NOT ${moneyField('j.value','$.lineMinor')} OR NOT EXISTS(
     SELECT 1 FROM bouquet_active_components c WHERE c.tenant_id=e.tenant_id AND c.bouquet_id=e.bouquet_id
       AND c.line_number=json_extract(j.value,'$.lineNumber') AND c.lot_id=json_extract(j.value,'$.lotId')
       AND c.quantity=json_extract(j.value,'$.units') AND c.was_assembled=json_extract(j.value,'$.wasAssembled')))
    AND NOT EXISTS(SELECT fullkey FROM json_tree(e.snapshot) GROUP BY fullkey HAVING count(*)>1)
    AND NOT EXISTS(SELECT fullkey FROM json_tree(NEW.result_data) GROUP BY fullkey HAVING count(*)>1)
    AND NOT EXISTS(SELECT fullkey,type,atom FROM json_tree(e.snapshot) EXCEPT SELECT fullkey,type,atom FROM json_tree(NEW.result_data))
    AND NOT EXISTS(SELECT fullkey,type,atom FROM json_tree(NEW.result_data) EXCEPT SELECT fullkey,type,atom FROM json_tree(e.snapshot))
    AND NOT EXISTS(SELECT 1 FROM stock_movements m JOIN stock_lots l ON l.tenant_id=m.tenant_id AND l.id=m.lot_id
     WHERE m.tenant_id=e.tenant_id AND m.command_id=e.command_id AND m.lot_version!=l.version)
    AND (SELECT count(*) FROM stock_movements m WHERE m.tenant_id=e.tenant_id AND m.command_id=e.command_id)=1+(e.replacement IS NOT NULL)
    AND EXISTS(SELECT 1 FROM stock_movements m WHERE m.tenant_id=e.tenant_id AND m.command_id=e.command_id AND m.line_number=0
     AND m.kind='write_off' AND m.from_kind='assembly' AND m.from_ref=e.bouquet_id)
    AND (e.replacement IS NULL OR EXISTS(SELECT 1 FROM stock_movements m WHERE m.tenant_id=e.tenant_id AND m.command_id=e.command_id
     AND m.line_number=1 AND m.kind='allocate' AND m.to_kind='assembly' AND m.to_ref=e.bouquet_id)))
  BEGIN SELECT RAISE(ABORT,'incomplete bouquet component edit'); END;
`} as const;
