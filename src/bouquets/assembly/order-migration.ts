import assemblyMigration from './migration.js';
// Preserve every business column and immutable fact, but remove SQLite's second (rowid)
// identity. BEFORE INSERT cannot distinguish an implicit rowid sentinel from explicit -1.
const immutableTables=assemblyMigration.sql.replaceAll('bouquet_assemblies','bouquet_assemblies_v35')
 .replaceAll('bouquet_components','bouquet_components_v35').replaceAll('bouquet_assembly_','bouquet_assembly_v35_')
 .replaceAll('bouquet_component_','bouquet_component_v35_').replaceAll(') STRICT;',') STRICT, WITHOUT ROWID;');
// New order binding plus lossless removal of the old implicit-rowid REPLACE bypass.
export default {version:35,name:'bouquet_order_units',sql:`
PRAGMA defer_foreign_keys=ON;
${immutableTables}
INSERT INTO bouquet_assemblies_v35 SELECT * FROM bouquet_assemblies;
INSERT INTO bouquet_components_v35 SELECT * FROM bouquet_components;
DROP TABLE bouquet_components;
DROP TABLE bouquet_assemblies;
ALTER TABLE bouquet_assemblies_v35 RENAME TO bouquet_assemblies;
ALTER TABLE bouquet_components_v35 RENAME TO bouquet_components;
CREATE TABLE bouquet_order_units (
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,bouquet_id TEXT NOT NULL,
 order_id TEXT NOT NULL,line_id TEXT NOT NULL,unit_number TEXT NOT NULL
 CHECK(length(unit_number) BETWEEN 1 AND 19 AND unit_number NOT GLOB '*[^0-9]*'
 AND substr(unit_number,1,1) BETWEEN '1' AND '9' AND CAST(CAST(unit_number AS INTEGER) AS TEXT)=unit_number),
 order_version INTEGER NOT NULL CHECK(order_version>=2),fulfillment_version INTEGER NOT NULL CHECK(fulfillment_version>=1),
 actor_id TEXT NOT NULL,command_id TEXT NOT NULL,
 PRIMARY KEY(tenant_id,bouquet_id),UNIQUE(tenant_id,order_id,line_id,unit_number),UNIQUE(tenant_id,command_id),
 FOREIGN KEY(tenant_id,location_id,bouquet_id) REFERENCES bouquet_assemblies(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,order_id,fulfillment_version) REFERENCES fulfillment_events(tenant_id,order_id,version) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
) STRICT, WITHOUT ROWID;
CREATE TRIGGER bouquet_order_unit_no_replace BEFORE INSERT ON bouquet_order_units
 WHEN EXISTS(SELECT 1 FROM bouquet_order_units WHERE tenant_id=NEW.tenant_id AND
 (bouquet_id=NEW.bouquet_id OR command_id=NEW.command_id OR (order_id=NEW.order_id AND line_id=NEW.line_id AND unit_number=NEW.unit_number)))
 BEGIN SELECT RAISE(ABORT,'order assembly immutable'); END;
CREATE TRIGGER bouquet_order_unit_no_update BEFORE UPDATE ON bouquet_order_units BEGIN SELECT RAISE(ABORT,'order assembly immutable'); END;
CREATE TRIGGER bouquet_order_unit_no_delete BEFORE DELETE ON bouquet_order_units BEGIN SELECT RAISE(ABORT,'order assembly retained'); END;
`};
