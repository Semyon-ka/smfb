// Register after 71 in the integrated candidate. Earlier migration files remain unchanged.
export default {
  version: 72,
  name: 'catalog_variant_prices',
  sql: `
CREATE TABLE catalog_cards (
  tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL,
  title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 200),
  PRIMARY KEY(tenant_id,location_id,id),
  FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TABLE catalog_variant_revisions (
  tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, card_id TEXT NOT NULL, variant_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
  size_label TEXT NOT NULL CHECK(length(trim(size_label)) BETWEEN 1 AND 80),
  unit_price_minor TEXT NOT NULL CHECK(length(unit_price_minor) BETWEEN 1 AND 19
    AND unit_price_minor NOT GLOB '*[^0-9]*'
    AND CAST(CAST(unit_price_minor AS INTEGER) AS TEXT)=unit_price_minor),
  archived INTEGER NOT NULL CHECK(archived IN (0,1)),
  PRIMARY KEY(tenant_id,location_id,variant_id,version),
  FOREIGN KEY(tenant_id,location_id,card_id) REFERENCES catalog_cards(tenant_id,location_id,id) ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TRIGGER catalog_variant_append BEFORE INSERT ON catalog_variant_revisions
WHEN EXISTS(SELECT 1 FROM catalog_variant_revisions WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id
      AND variant_id=NEW.variant_id AND version=NEW.version)
  OR (NEW.version=1 AND NEW.archived<>0)
  OR (NEW.version>1 AND NOT EXISTS(SELECT 1 FROM catalog_variant_revisions WHERE tenant_id=NEW.tenant_id
      AND location_id=NEW.location_id AND variant_id=NEW.variant_id AND version=NEW.version-1
      AND card_id=NEW.card_id AND size_label=NEW.size_label AND archived=0
      AND (NEW.archived=0 OR unit_price_minor=NEW.unit_price_minor)))
BEGIN SELECT RAISE(ABORT,'invalid catalog revision'); END;
CREATE TRIGGER catalog_variant_no_update BEFORE UPDATE ON catalog_variant_revisions
BEGIN SELECT RAISE(ABORT,'catalog revision immutable'); END;
CREATE TRIGGER catalog_variant_no_delete BEFORE DELETE ON catalog_variant_revisions
BEGIN SELECT RAISE(ABORT,'catalog revision retained'); END;

CREATE TABLE order_catalog_variant_prices (
  tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, order_id TEXT NOT NULL, applied_version INTEGER NOT NULL,
  line_id TEXT NOT NULL, variant_id TEXT NOT NULL, price_version INTEGER NOT NULL,
  PRIMARY KEY(tenant_id,order_id,applied_version,line_id),
  FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,order_id,applied_version) REFERENCES order_price_applications(tenant_id,order_id,version) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id,variant_id,price_version)
    REFERENCES catalog_variant_revisions(tenant_id,location_id,variant_id,version) ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;
CREATE TRIGGER order_catalog_variant_insert BEFORE INSERT ON order_catalog_variant_prices
WHEN NOT EXISTS (
  SELECT 1 FROM order_price_applications a
  JOIN order_price_calculations c ON c.tenant_id=a.tenant_id AND c.id=a.calculation_id
  JOIN catalog_variant_revisions v ON v.tenant_id=NEW.tenant_id AND v.location_id=NEW.location_id
    AND v.variant_id=NEW.variant_id AND v.version=NEW.price_version
  JOIN json_each(c.snapshot,'$.lines') line
  WHERE a.tenant_id=NEW.tenant_id AND a.location_id=NEW.location_id
    AND a.order_id=NEW.order_id AND a.version=NEW.applied_version AND v.archived=0
    AND json_extract(line.value,'$.lineId')=NEW.line_id
    AND json_extract(line.value,'$.unitPriceMinor')=v.unit_price_minor
    AND NOT EXISTS(SELECT 1 FROM commands WHERE tenant_id=a.tenant_id AND command_id=a.command_id)
)
BEGIN SELECT RAISE(ABORT,'invalid catalog order price binding'); END;
CREATE TRIGGER order_catalog_variant_no_update BEFORE UPDATE ON order_catalog_variant_prices
BEGIN SELECT RAISE(ABORT,'catalog order price immutable'); END;
CREATE TRIGGER order_catalog_variant_no_delete BEFORE DELETE ON order_catalog_variant_prices
BEGIN SELECT RAISE(ABORT,'catalog order price retained'); END;
`,
} as const;
