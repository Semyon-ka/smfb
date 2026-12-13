export default {
  version: 16,
  name: 'stock_request_photos',
  sql: `CREATE TABLE stock_request_photo_targets (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL,
    request_id TEXT NOT NULL, line_id TEXT NOT NULL,
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,request_id,line_id),
    FOREIGN KEY(tenant_id,location_id,request_id) REFERENCES stock_requests(tenant_id,location_id,id) ON DELETE RESTRICT
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER stock_request_photo_no_replace BEFORE INSERT ON stock_request_photo_targets
    WHEN EXISTS(SELECT 1 FROM stock_request_photo_targets WHERE tenant_id=NEW.tenant_id AND
      (id=NEW.id OR (request_id=NEW.request_id AND line_id=NEW.line_id)))
    BEGIN SELECT RAISE(ABORT,'request photo target immutable'); END;
  CREATE TRIGGER stock_request_photo_line BEFORE INSERT ON stock_request_photo_targets
    WHEN NOT EXISTS(SELECT 1 FROM stock_requests r, json_each(r.lines) l
      WHERE r.tenant_id=NEW.tenant_id AND r.location_id=NEW.location_id AND r.id=NEW.request_id AND json_extract(l.value,'$.id')=NEW.line_id)
    BEGIN SELECT RAISE(ABORT,'request photo line missing'); END;
  CREATE TRIGGER stock_request_photo_no_update BEFORE UPDATE ON stock_request_photo_targets
    BEGIN SELECT RAISE(ABORT,'request photo target immutable'); END;
  CREATE TRIGGER stock_request_photo_no_delete BEFORE DELETE ON stock_request_photo_targets
    BEGIN SELECT RAISE(ABORT,'request photo target immutable'); END;
  -- Technical handles only: no upload, permission grant, request event or stock movement.
  INSERT INTO stock_request_photo_targets(tenant_id,location_id,id,request_id,line_id)
    SELECT r.tenant_id,r.location_id,
      lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-8'||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6))),
      r.id,json_extract(l.value,'$.id') FROM stock_requests r,json_each(r.lines) l;`,
} as const;
