import componentEdits from './component-edit-migration.js';

function definition(start:string,end:string):string{
  const from=componentEdits.sql.indexOf(start);
  const to=componentEdits.sql.indexOf(end,from+start.length);
  if(from<0||to<0)throw new Error('BOUQUET_MARKDOWN_MIGRATION_SOURCE_CHANGED');
  return componentEdits.sql.slice(from,to);
}

const placement=definition('CREATE VIEW bouquet_current_placement','CREATE TABLE stock_movements_next')
  .replace('FROM bouquet_component_edits e WHERE','FROM bouquet_revisions e WHERE');
const componentScope=definition('CREATE TRIGGER bouquet_edit_scope','CREATE TRIGGER bouquet_edit_no_update')
  .replace('FROM bouquet_component_edits WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id',
    'FROM bouquet_revisions WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id');
const disassembly=definition('CREATE TRIGGER bouquet_disassembly_complete','CREATE TRIGGER bouquet_edit_complete')
  .replace('FROM bouquet_component_edits e WHERE','FROM bouquet_revisions e WHERE');

export default {version:49,name:'bouquet_markdowns',sql:`
 CREATE TABLE bouquet_markdowns(
  tenant_id TEXT NOT NULL,bouquet_id TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>1),
  placement_version INTEGER NOT NULL CHECK(placement_version>1),location_id TEXT NOT NULL,
  amount_minor TEXT NOT NULL CHECK(length(amount_minor) BETWEEN 1 AND 19 AND amount_minor NOT GLOB '*[^0-9]*'
    AND CAST(CAST(amount_minor AS INTEGER) AS TEXT)=amount_minor AND CAST(amount_minor AS INTEGER)>0),
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 1000),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
  actor_id TEXT NOT NULL,command_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(tenant_id,bouquet_id,version),UNIQUE(tenant_id,command_id),
  FOREIGN KEY(tenant_id,location_id,bouquet_id) REFERENCES bouquet_assemblies(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT,WITHOUT ROWID;
 CREATE VIEW bouquet_revisions AS
  SELECT e.tenant_id,e.bouquet_id,e.version,e.placement_version,e.location_id,e.snapshot,e.actor_id,e.command_id,c.occurred_at AS created_at,
    'component_price_recorded' AS event FROM bouquet_component_edits e
   LEFT JOIN commands c ON c.tenant_id=e.tenant_id AND c.command_id=e.command_id
  UNION ALL
  SELECT tenant_id,bouquet_id,version,placement_version,location_id,snapshot,actor_id,command_id,created_at,
    'markdown_recorded' AS event FROM bouquet_markdowns;

 DROP VIEW bouquet_current_placement;
 ${placement}
 DROP TRIGGER bouquet_edit_scope;
 ${componentScope}
 DROP TRIGGER bouquet_disassembly_complete;
 ${disassembly}

 CREATE TRIGGER bouquet_markdown_scope BEFORE INSERT ON bouquet_markdowns WHEN
  NEW.version!=coalesce((SELECT max(version) FROM bouquet_revisions WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id),1)+1
  OR EXISTS(SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
  OR EXISTS(SELECT 1 FROM bouquet_markdowns WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
  OR NOT EXISTS(SELECT 1 FROM bouquet_current_placement p JOIN locations l ON l.tenant_id=p.tenant_id AND l.id=p.location_id
   WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id AND l.kind='store'
    AND p.location_id=NEW.location_id AND p.origin_location_id=NEW.location_id AND p.version+1=NEW.placement_version)
  OR EXISTS(SELECT 1 FROM bouquet_disassemblies WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id)
  OR EXISTS(SELECT 1 FROM bouquet_order_binding WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id)
 BEGIN SELECT RAISE(ABORT,'bouquet markdown unavailable'); END;
 CREATE TRIGGER bouquet_markdown_no_update BEFORE UPDATE ON bouquet_markdowns
 BEGIN SELECT RAISE(ABORT,'bouquet markdown immutable'); END;
 CREATE TRIGGER bouquet_markdown_no_delete BEFORE DELETE ON bouquet_markdowns
 BEGIN SELECT RAISE(ABORT,'bouquet markdown immutable'); END;
 CREATE TRIGGER bouquet_markdown_no_stock_movement BEFORE INSERT ON stock_movements WHEN
  EXISTS(SELECT 1 FROM bouquet_markdowns WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
 BEGIN SELECT RAISE(ABORT,'bouquet markdown cannot move stock'); END;
 CREATE TRIGGER bouquet_markdown_complete BEFORE INSERT ON commands WHEN
  (NEW.type='bouquet.price.markdown' AND NEW.outcome='applied') OR EXISTS(
   SELECT 1 FROM bouquet_markdowns WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
 BEGIN
  SELECT CASE WHEN NOT EXISTS(
   SELECT 1 FROM bouquet_markdowns m
   JOIN (SELECT tenant_id,bouquet_id,version,snapshot FROM bouquet_revisions
    UNION ALL SELECT tenant_id,id,version,snapshot FROM bouquet_assemblies) p
      ON p.tenant_id=m.tenant_id AND p.bouquet_id=m.bouquet_id AND p.version=m.version-1
   WHERE m.tenant_id=NEW.tenant_id AND m.command_id=NEW.command_id AND m.actor_id=NEW.actor_id
    AND m.location_id=NEW.location_id AND m.bouquet_id=NEW.object_id AND NEW.type='bouquet.price.markdown'
    AND NEW.outcome='applied' AND m.version=NEW.result_version AND m.version=NEW.expected_version+1
    AND CAST(m.amount_minor AS INTEGER)<CAST(json_extract(p.snapshot,'$.totalMinor') AS INTEGER)
    AND json_extract(m.snapshot,'$.totalMinor')=CAST(CAST(json_extract(p.snapshot,'$.totalMinor') AS INTEGER)-CAST(m.amount_minor AS INTEGER) AS TEXT)
    AND json_remove(m.snapshot,'$.totalMinor','$.purchaseComparison','$.priceWarning','$.markdown')
       =json_remove(p.snapshot,'$.totalMinor','$.purchaseComparison','$.priceWarning','$.markdown')
    AND json_extract(m.snapshot,'$.markdown.amountMinor')=m.amount_minor
    AND json_extract(m.snapshot,'$.markdown.reason')=m.reason
    AND json_extract(m.snapshot,'$.purchaseComparison')=CASE
     WHEN json_type(p.snapshot,'$.purchaseTotalMinor')='text' THEN CASE WHEN
      CAST(json_extract(m.snapshot,'$.totalMinor') AS INTEGER)<CAST(json_extract(p.snapshot,'$.purchaseTotalMinor') AS INTEGER)
      THEN 'below' ELSE 'not_below' END ELSE 'unknown' END
    AND NOT EXISTS(SELECT 1 FROM stock_movements s WHERE s.tenant_id=m.tenant_id AND s.command_id=m.command_id)
    AND NOT EXISTS(SELECT fullkey FROM json_tree(m.snapshot) GROUP BY fullkey HAVING count(*)>1)
    AND NOT EXISTS(SELECT fullkey FROM json_tree(NEW.result_data) GROUP BY fullkey HAVING count(*)>1)
    AND NOT EXISTS(SELECT fullkey,type,atom FROM json_tree(json_remove(m.snapshot,'$.materialState'))
     EXCEPT SELECT fullkey,type,atom FROM json_tree(json_remove(NEW.result_data,'$.materialState','$.id','$.locationId','$.actorId','$.commandId','$.createdAt')))
    AND NOT EXISTS(SELECT fullkey,type,atom FROM json_tree(json_remove(NEW.result_data,'$.materialState','$.id','$.locationId','$.actorId','$.commandId','$.createdAt'))
     EXCEPT SELECT fullkey,type,atom FROM json_tree(json_remove(m.snapshot,'$.materialState')))
  ) THEN RAISE(ABORT,'incomplete bouquet markdown') END;
 END;
`} as const;
