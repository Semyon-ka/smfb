export default {
  version: 64,
  name: 'order_draft_reference_lines',
  sql: `CREATE TABLE order_draft_reference_lines (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, order_id TEXT NOT NULL, line_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 2 AND 9007199254740991), media_id TEXT NOT NULL,
    command_id TEXT NOT NULL, actor_id TEXT NOT NULL, occurred_at TEXT NOT NULL,
    PRIMARY KEY(tenant_id,order_id,line_id), UNIQUE(tenant_id,order_id,version), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,media_id) REFERENCES order_inbox_photos(tenant_id,media_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE TRIGGER order_draft_reference_line_scope BEFORE INSERT ON order_draft_reference_lines
    WHEN NOT EXISTS(SELECT 1 FROM orders o JOIN order_inbox_photos a
      ON a.tenant_id=o.tenant_id AND a.location_id=o.location_id AND a.order_id=o.id
      JOIN media_uploads m ON m.tenant_id=a.tenant_id AND m.location_id=a.location_id AND m.id=a.media_id
      WHERE o.tenant_id=NEW.tenant_id AND o.location_id=NEW.location_id AND o.id=NEW.order_id
        AND o.stage='draft' AND o.version=NEW.version AND a.line_id=NEW.line_id AND a.media_id=NEW.media_id AND a.command_id=NEW.command_id
        AND m.actor_id=NEW.actor_id AND m.state='linked')
      OR EXISTS(SELECT 1 FROM order_draft_reference_lines WHERE tenant_id=NEW.tenant_id AND
        (command_id=NEW.command_id OR (order_id=NEW.order_id AND (line_id=NEW.line_id OR version=NEW.version))))
    BEGIN SELECT RAISE(ABORT,'draft reference line scope'); END;
  CREATE TRIGGER order_draft_reference_line_no_update BEFORE UPDATE ON order_draft_reference_lines
    BEGIN SELECT RAISE(ABORT,'draft reference line immutable'); END;
  CREATE TRIGGER order_draft_reference_line_no_delete BEFORE DELETE ON order_draft_reference_lines
    BEGIN SELECT RAISE(ABORT,'draft reference line retained'); END;
  CREATE TABLE order_draft_reference_line_discards (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, order_id TEXT NOT NULL, line_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 3 AND 9007199254740991), command_id TEXT NOT NULL,
    actor_id TEXT NOT NULL, occurred_at TEXT NOT NULL,
    PRIMARY KEY(tenant_id,order_id,line_id), UNIQUE(tenant_id,order_id,version), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,order_id,line_id) REFERENCES order_draft_reference_lines(tenant_id,order_id,line_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE TRIGGER order_draft_reference_discard_scope BEFORE INSERT ON order_draft_reference_line_discards
    WHEN NOT EXISTS(SELECT 1 FROM orders o JOIN order_draft_reference_lines d
      ON d.tenant_id=o.tenant_id AND d.location_id=o.location_id AND d.order_id=o.id
      WHERE o.tenant_id=NEW.tenant_id AND o.location_id=NEW.location_id AND o.id=NEW.order_id
        AND o.stage='draft' AND o.version=NEW.version AND d.line_id=NEW.line_id AND d.version<NEW.version
        AND NOT EXISTS(SELECT 1 FROM order_price_applications p,json_each(p.items) item
          WHERE p.tenant_id=d.tenant_id AND p.location_id=d.location_id AND p.order_id=d.order_id AND p.version>d.version
            AND json_extract(item.value,'$.lineId')=d.line_id))
      OR EXISTS(SELECT 1 FROM order_draft_reference_line_discards WHERE tenant_id=NEW.tenant_id AND
        (command_id=NEW.command_id OR (order_id=NEW.order_id AND (line_id=NEW.line_id OR version=NEW.version))))
    BEGIN SELECT RAISE(ABORT,'draft reference discard scope'); END;
  CREATE TRIGGER order_draft_reference_discard_no_update BEFORE UPDATE ON order_draft_reference_line_discards
    BEGIN SELECT RAISE(ABORT,'draft reference discard immutable'); END;
  CREATE TRIGGER order_draft_reference_discard_no_delete BEFORE DELETE ON order_draft_reference_line_discards
    BEGIN SELECT RAISE(ABORT,'draft reference discard retained'); END;`,
} as const;
