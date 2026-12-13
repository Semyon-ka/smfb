import material from './migration.js';
import stock from '../../database/migrations/013-stock.js';

function replaceOnce(value:string,from:string,to:string):string{
 if(value.split(from).length!==2)throw new Error('READY_TRANSFER_MIGRATION_SOURCE_CHANGED');return value.replace(from,to);
}
let ledger=material.sql.slice(material.sql.indexOf('CREATE TABLE stock_movements_next ('),material.sql.indexOf('INSERT INTO stock_movements_next'));
ledger=replaceOnce(ledger,"kind TEXT NOT NULL CHECK(kind IN('receipt','allocate','release','dispatch','write_off','receipt_correction','transfer_out','transfer_in','transfer_return','transfer_loss'))",
 "kind TEXT NOT NULL CHECK(kind IN('receipt','allocate','release','dispatch','write_off','receipt_correction','transfer_out','transfer_in','transfer_return','transfer_loss','bouquet_transfer_dispatch','bouquet_transfer_out','bouquet_transfer_in'))");
ledger=replaceOnce(ledger,"reason TEXT NOT NULL, occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),",
 "reason TEXT NOT NULL, occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),\n    bouquet_transfer_id TEXT,bouquet_transfer_line_id TEXT,bouquet_id TEXT,bouquet_component_line_number INTEGER,");
ledger=replaceOnce(ledger,',0)),\n    UNIQUE(tenant_id,command_id,line_number)',`,0) OR
      (kind='bouquet_transfer_dispatch' AND from_kind='assembly' AND to_kind='transit') OR
      (kind='bouquet_transfer_out' AND from_kind='transit' AND to_kind IS NULL) OR
      (kind='bouquet_transfer_in' AND from_kind IS NULL AND to_kind='assembly')),
    UNIQUE(tenant_id,command_id,line_number)`);
const oldBoundary=`CHECK((transfer_id IS NULL AND transfer_line_id IS NULL AND command_location_id=location_id AND kind NOT LIKE 'transfer_%') OR
      (transfer_id IS NOT NULL AND transfer_line_id IS NOT NULL AND kind IN('dispatch','transfer_out','transfer_in','transfer_return','transfer_loss')))`;
ledger=replaceOnce(ledger,oldBoundary,`CHECK((bouquet_transfer_id IS NULL AND bouquet_transfer_line_id IS NULL AND bouquet_id IS NULL AND bouquet_component_line_number IS NULL
      AND kind NOT LIKE 'bouquet_transfer_%' AND (${oldBoundary.slice(6,-1)})) OR
      (transfer_id IS NULL AND transfer_line_id IS NULL AND bouquet_transfer_id IS NOT NULL AND bouquet_transfer_line_id IS NOT NULL
       AND bouquet_id IS NOT NULL AND bouquet_component_line_number IS NOT NULL AND kind IN('bouquet_transfer_dispatch','bouquet_transfer_out','bouquet_transfer_in'))),
    FOREIGN KEY(tenant_id,bouquet_transfer_id,bouquet_transfer_line_id,bouquet_id) REFERENCES stock_bouquet_transfer_lines(tenant_id,transfer_id,id,bouquet_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,bouquet_id,bouquet_component_line_number,lot_id) REFERENCES bouquet_components(tenant_id,bouquet_id,line_number,lot_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,bouquet_transfer_id,command_id) REFERENCES stock_bouquet_transfer_events(tenant_id,transfer_id,command_id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(tenant_id,bouquet_id,command_id) REFERENCES bouquet_placement_events(tenant_id,bouquet_id,command_id) DEFERRABLE INITIALLY DEFERRED`);
const columns='sequence,tenant_id,location_id,lot_id,command_id,actor_id,command_location_id,transfer_id,transfer_line_id,lot_version,line_number,kind,quantity,input_quantity,from_kind,from_ref,from_used,to_kind,to_ref,to_used,reason,occurred_at';
const indexes=stock.sql.slice(stock.sql.indexOf('CREATE INDEX stock_movement_lot '),stock.sql.indexOf('CREATE TRIGGER stock_product_no_replace'));
const immutableStock=stock.sql.slice(stock.sql.indexOf('CREATE TRIGGER stock_movement_no_replace'));
const materialGuards=material.sql.slice(material.sql.indexOf('CREATE TRIGGER stock_transfer_event_chain'));
const immutable=(table:string,identity:string)=>`
 CREATE TRIGGER ${table}_no_replace BEFORE INSERT ON ${table} WHEN EXISTS(SELECT 1 FROM ${table} WHERE ${identity}) BEGIN SELECT RAISE(ABORT,'ready transfer immutable'); END;
 CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'ready transfer immutable'); END;
 CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'ready transfer retained'); END;`;

export default {version:37,name:'ready_bouquet_transfers',sql:`
 CREATE TABLE stock_bouquet_transfers (
  tenant_id TEXT NOT NULL,id TEXT NOT NULL,source_location_id TEXT NOT NULL,destination_location_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,command_id TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,command_id),CHECK(source_location_id!=destination_location_id),
  FOREIGN KEY(tenant_id,source_location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,destination_location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,source_location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT,WITHOUT ROWID;
 CREATE TABLE stock_bouquet_transfer_lines (
  tenant_id TEXT NOT NULL,transfer_id TEXT NOT NULL,id TEXT NOT NULL,bouquet_id TEXT NOT NULL,
  instance_version INTEGER NOT NULL CHECK(instance_version BETWEEN 1 AND 9007199254740990),
  PRIMARY KEY(tenant_id,transfer_id,id),UNIQUE(tenant_id,transfer_id,bouquet_id),UNIQUE(tenant_id,transfer_id,id,bouquet_id),
  FOREIGN KEY(tenant_id,transfer_id) REFERENCES stock_bouquet_transfers(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,bouquet_id) REFERENCES bouquet_assemblies(tenant_id,id) ON DELETE RESTRICT
 ) STRICT,WITHOUT ROWID;
 CREATE TABLE stock_bouquet_transfer_events (
  tenant_id TEXT NOT NULL,transfer_id TEXT NOT NULL,version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
  action TEXT NOT NULL CHECK(action IN('dispatch','receive')),input TEXT NOT NULL CHECK(json_valid(input) AND json_type(input)='object'),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),actor_id TEXT NOT NULL,command_id TEXT NOT NULL,command_location_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(tenant_id,transfer_id,version),UNIQUE(tenant_id,command_id),UNIQUE(tenant_id,transfer_id,command_id),
  FOREIGN KEY(tenant_id,transfer_id) REFERENCES stock_bouquet_transfers(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,command_location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT,WITHOUT ROWID;
 CREATE TABLE bouquet_placement_events (
  tenant_id TEXT NOT NULL,bouquet_id TEXT NOT NULL,version INTEGER NOT NULL CHECK(version BETWEEN 2 AND 9007199254740991),
  transfer_id TEXT NOT NULL,transfer_line_id TEXT NOT NULL,action TEXT NOT NULL CHECK(action IN('dispatch','receive')),
  actor_id TEXT NOT NULL,command_id TEXT NOT NULL,command_location_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(tenant_id,bouquet_id,version),UNIQUE(tenant_id,bouquet_id,command_id),
  FOREIGN KEY(tenant_id,transfer_id,transfer_line_id,bouquet_id) REFERENCES stock_bouquet_transfer_lines(tenant_id,transfer_id,id,bouquet_id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,transfer_id,command_id) REFERENCES stock_bouquet_transfer_events(tenant_id,transfer_id,command_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(tenant_id,command_id,actor_id,command_location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
 ) STRICT,WITHOUT ROWID;
 CREATE VIEW bouquet_current_placement AS SELECT b.tenant_id,b.id AS bouquet_id,b.location_id AS origin_location_id,
  coalesce(p.version,1) AS version,CASE WHEN p.action='dispatch' THEN NULL ELSE coalesce(t.destination_location_id,b.location_id) END AS location_id,
  CASE WHEN p.action='dispatch' THEN t.source_location_id END AS source_location_id,
  CASE WHEN p.action='dispatch' THEN t.destination_location_id END AS destination_location_id,
  CASE WHEN p.action='dispatch' THEN p.transfer_id END AS transfer_id
  FROM bouquet_assemblies b LEFT JOIN bouquet_placement_events p ON p.tenant_id=b.tenant_id AND p.bouquet_id=b.id
   AND p.version=(SELECT max(q.version) FROM bouquet_placement_events q WHERE q.tenant_id=b.tenant_id AND q.bouquet_id=b.id)
  LEFT JOIN stock_bouquet_transfers t ON t.tenant_id=p.tenant_id AND t.id=p.transfer_id;
 CREATE UNIQUE INDEX bouquet_component_transfer_identity ON bouquet_components(tenant_id,bouquet_id,line_number,lot_id);
 CREATE TRIGGER stock_bouquet_transfer_route BEFORE INSERT ON stock_bouquet_transfers
  WHEN NOT EXISTS(SELECT 1 FROM locations a JOIN locations b ON b.tenant_id=a.tenant_id AND a.kind!=b.kind
   WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.source_location_id AND b.id=NEW.destination_location_id)
  BEGIN SELECT RAISE(ABORT,'ready transfer route invalid'); END;
 ${immutable('stock_bouquet_transfers','tenant_id=NEW.tenant_id AND (id=NEW.id OR command_id=NEW.command_id)')}
 ${immutable('stock_bouquet_transfer_lines','tenant_id=NEW.tenant_id AND transfer_id=NEW.transfer_id AND (id=NEW.id OR bouquet_id=NEW.bouquet_id)')}
 ${immutable('stock_bouquet_transfer_events','tenant_id=NEW.tenant_id AND (command_id=NEW.command_id OR (transfer_id=NEW.transfer_id AND version=NEW.version))')}
 ${immutable('bouquet_placement_events','tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id AND (version=NEW.version OR command_id=NEW.command_id)')}
 ${ledger}
 INSERT INTO stock_movements_next(${columns}) SELECT ${columns} FROM stock_movements;
 DROP TRIGGER stock_transfer_event_chain;DROP TRIGGER stock_transfer_movement_shape;
 DROP TRIGGER stock_movement_no_replace;DROP TRIGGER stock_movement_no_update;DROP TRIGGER stock_movement_no_delete;
 DROP TABLE stock_movements;ALTER TABLE stock_movements_next RENAME TO stock_movements;
 ${indexes} ${immutableStock}
 ${materialGuards}
 CREATE UNIQUE INDEX bouquet_transfer_component_effect ON stock_movements(tenant_id,command_id,bouquet_id,bouquet_component_line_number,kind) WHERE bouquet_transfer_id IS NOT NULL;
 CREATE TRIGGER bouquet_transfer_movement_shape BEFORE INSERT ON stock_movements WHEN NEW.bouquet_transfer_id IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM stock_bouquet_transfers t JOIN stock_bouquet_transfer_lines l ON l.tenant_id=t.tenant_id AND l.transfer_id=t.id
   JOIN bouquet_components c ON c.tenant_id=l.tenant_id AND c.bouquet_id=l.bouquet_id
  WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.bouquet_transfer_id AND l.id=NEW.bouquet_transfer_line_id AND l.bouquet_id=NEW.bouquet_id
   AND c.line_number=NEW.bouquet_component_line_number AND c.lot_id=NEW.lot_id AND c.quantity=NEW.quantity
   AND NOT EXISTS(SELECT 1 FROM stock_bouquet_transfer_events e WHERE e.tenant_id=NEW.tenant_id AND e.command_id=NEW.command_id AND
    ((e.action='dispatch' AND NEW.kind!='bouquet_transfer_dispatch') OR (e.action='receive' AND NEW.kind NOT IN('bouquet_transfer_out','bouquet_transfer_in')))) AND (
    (NEW.kind='bouquet_transfer_dispatch' AND NEW.command_location_id=t.source_location_id AND NEW.location_id=t.source_location_id
     AND NEW.from_kind='assembly' AND NEW.from_ref=l.bouquet_id AND NEW.from_used=c.was_assembled
     AND NEW.to_kind='transit' AND NEW.to_ref=l.bouquet_id AND NEW.to_used=c.was_assembled) OR
    (NEW.kind='bouquet_transfer_out' AND NEW.command_location_id=t.destination_location_id AND NEW.location_id=t.source_location_id
     AND NEW.from_kind='transit' AND NEW.from_ref=l.bouquet_id AND NEW.from_used=c.was_assembled AND NEW.to_kind IS NULL) OR
    (NEW.kind='bouquet_transfer_in' AND NEW.command_location_id=t.destination_location_id AND NEW.location_id=t.destination_location_id
     AND NEW.from_kind IS NULL AND NEW.to_kind='assembly' AND NEW.to_ref=l.bouquet_id AND NEW.to_used=c.was_assembled)))
  BEGIN SELECT RAISE(ABORT,'ready transfer component ownership invalid'); END;
 CREATE TRIGGER bouquet_transfer_event_chain BEFORE INSERT ON stock_bouquet_transfer_events
  WHEN NEW.version!=coalesce((SELECT max(version)+1 FROM stock_bouquet_transfer_events WHERE tenant_id=NEW.tenant_id AND transfer_id=NEW.transfer_id),1)
   OR (NEW.version=1)!=(NEW.action='dispatch') OR NOT EXISTS(SELECT 1 FROM stock_bouquet_transfers t WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.transfer_id
    AND NEW.command_location_id=CASE WHEN NEW.action='dispatch' THEN t.source_location_id ELSE t.destination_location_id END)
   OR EXISTS(SELECT 1 FROM stock_movements m WHERE m.tenant_id=NEW.tenant_id AND m.command_id=NEW.command_id AND
    (m.bouquet_transfer_id IS NOT NEW.transfer_id OR (NEW.action='dispatch' AND m.kind!='bouquet_transfer_dispatch') OR
     (NEW.action='receive' AND m.kind NOT IN('bouquet_transfer_out','bouquet_transfer_in'))))
  BEGIN SELECT RAISE(ABORT,'ready transfer event invalid'); END;
 CREATE TRIGGER bouquet_placement_chain BEFORE INSERT ON bouquet_placement_events WHEN NOT EXISTS(
  SELECT 1 FROM bouquet_current_placement p JOIN stock_bouquet_transfers t ON t.tenant_id=p.tenant_id AND t.id=NEW.transfer_id
   JOIN stock_bouquet_transfer_lines l ON l.tenant_id=t.tenant_id AND l.transfer_id=t.id AND l.id=NEW.transfer_line_id AND l.bouquet_id=p.bouquet_id
   JOIN stock_bouquet_transfer_events e ON e.tenant_id=t.tenant_id AND e.transfer_id=t.id AND e.command_id=NEW.command_id
  WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id AND NEW.version=p.version+1 AND e.action=NEW.action
   AND e.actor_id=NEW.actor_id AND e.command_location_id=NEW.command_location_id
   AND ((NEW.action='dispatch' AND p.location_id=t.source_location_id AND l.instance_version=p.version AND NEW.command_location_id=t.source_location_id) OR
    (NEW.action='receive' AND p.location_id IS NULL AND p.transfer_id=t.id AND NEW.command_location_id=t.destination_location_id))
   AND EXISTS(SELECT 1 FROM bouquet_components c WHERE c.tenant_id=NEW.tenant_id AND c.bouquet_id=NEW.bouquet_id)
   AND NOT EXISTS(SELECT 1 FROM bouquet_components c WHERE c.tenant_id=NEW.tenant_id AND c.bouquet_id=NEW.bouquet_id AND
    ((SELECT count(*) FROM stock_movements m WHERE m.tenant_id=c.tenant_id AND m.bouquet_id=c.bouquet_id AND m.bouquet_component_line_number=c.line_number
     AND m.command_id=NEW.command_id AND m.bouquet_transfer_id=t.id AND m.bouquet_transfer_line_id=l.id)!=CASE WHEN NEW.action='dispatch' THEN 1 ELSE 2 END)))
  BEGIN SELECT RAISE(ABORT,'ready placement or component set invalid'); END;
 CREATE TRIGGER stock_bouquet_account_owner BEFORE INSERT ON stock_movements WHEN NEW.bouquet_transfer_id IS NULL
  AND EXISTS(SELECT 1 FROM bouquet_assemblies b WHERE b.tenant_id=NEW.tenant_id AND
   ((NEW.from_kind IN('assembly','transit') AND NEW.from_ref=b.id) OR (NEW.to_kind IN('assembly','transit') AND NEW.to_ref=b.id)))
  AND NOT EXISTS(SELECT 1 FROM bouquet_assemblies b WHERE b.tenant_id=NEW.tenant_id AND b.id=NEW.to_ref AND b.command_id=NEW.command_id
   AND b.location_id=NEW.location_id AND NEW.kind='allocate' AND NEW.from_kind='free' AND NEW.to_kind='assembly')
  BEGIN SELECT RAISE(ABORT,'canonical bouquet requires owning command'); END;
`} as const;
