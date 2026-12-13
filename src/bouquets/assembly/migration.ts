// Initial composition is immutable. Subsequent replacement/markdown/reservation has its own
// future domain operation; none may rewrite this original physical and price provenance.
export default {version:31,name:'bouquet_assemblies',sql:`
  CREATE TABLE bouquet_assemblies (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version=1), name TEXT NOT NULL, repeat_of TEXT,
    input TEXT NOT NULL CHECK(json_valid(input) AND json_type(input)='object'),
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
    actor_id TEXT NOT NULL, command_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id), UNIQUE(tenant_id,command_id),
    CHECK(repeat_of IS NULL OR repeat_of!=id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,repeat_of) REFERENCES bouquet_assemblies(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE TABLE bouquet_components (
    tenant_id TEXT NOT NULL, bouquet_id TEXT NOT NULL, line_number INTEGER NOT NULL CHECK(line_number BETWEEN 0 AND 99),
    lot_id TEXT NOT NULL, lot_version INTEGER NOT NULL CHECK(lot_version>0),
    retail_price_version INTEGER NOT NULL CHECK(retail_price_version>0), retail_price_minor TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 2147483647),
    was_assembled INTEGER NOT NULL CHECK(was_assembled IN(0,1)),
    kind TEXT NOT NULL CHECK(kind IN('flower','greenery','packaging')),
    included_in_decoration INTEGER NOT NULL CHECK(included_in_decoration IN(0,1)),
    PRIMARY KEY(tenant_id,bouquet_id,line_number), UNIQUE(tenant_id,bouquet_id,lot_id,was_assembled),
    CHECK(included_in_decoration=0 OR kind='packaging'),
    FOREIGN KEY(tenant_id,bouquet_id) REFERENCES bouquet_assemblies(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,lot_id) REFERENCES stock_lots(tenant_id,id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TRIGGER bouquet_assembly_no_replace BEFORE INSERT ON bouquet_assemblies
    WHEN EXISTS(SELECT 1 FROM bouquet_assemblies WHERE tenant_id=NEW.tenant_id AND (id=NEW.id OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'assembly immutable'); END;
  CREATE TRIGGER bouquet_assembly_no_update BEFORE UPDATE ON bouquet_assemblies BEGIN SELECT RAISE(ABORT,'assembly immutable'); END;
  CREATE TRIGGER bouquet_assembly_no_delete BEFORE DELETE ON bouquet_assemblies BEGIN SELECT RAISE(ABORT,'assembly immutable'); END;
  CREATE TRIGGER bouquet_component_no_replace BEFORE INSERT ON bouquet_components
    WHEN EXISTS(SELECT 1 FROM bouquet_components WHERE tenant_id=NEW.tenant_id AND bouquet_id=NEW.bouquet_id
      AND (line_number=NEW.line_number OR (lot_id=NEW.lot_id AND was_assembled=NEW.was_assembled)))
    BEGIN SELECT RAISE(ABORT,'component immutable'); END;
  CREATE TRIGGER bouquet_component_no_update BEFORE UPDATE ON bouquet_components BEGIN SELECT RAISE(ABORT,'component immutable'); END;
  CREATE TRIGGER bouquet_component_no_delete BEFORE DELETE ON bouquet_components BEGIN SELECT RAISE(ABORT,'component immutable'); END;
`} as const;
