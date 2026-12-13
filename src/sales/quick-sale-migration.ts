export default {
  version: 58,
  name: 'onboarding_quick_sales',
  sql: `CREATE TABLE quick_sales (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL CHECK(length(id)=36),
    command_id TEXT NOT NULL, actor_id TEXT NOT NULL, workday_id TEXT NOT NULL,
    work_date TEXT NOT NULL CHECK(length(work_date)=10), recorded_at TEXT NOT NULL,
    settings_document_id TEXT NOT NULL, settings_version INTEGER NOT NULL,
    policy_mode TEXT NOT NULL CHECK(policy_mode='onboarding'),
    stock_accounting TEXT NOT NULL CHECK(stock_accounting='unknown'),
    total_minor INTEGER NOT NULL CHECK(total_minor > 0),
    lines TEXT NOT NULL CHECK(json_valid(lines) AND json_type(lines)='array' AND json_array_length(lines) > 0),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,workday_id) REFERENCES cash_work_starts(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,location_id,settings_document_id) REFERENCES settings_documents(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,settings_document_id,settings_version) REFERENCES settings_revisions(tenant_id,document_id,version),
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id),
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id)
      REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE TRIGGER quick_sale_no_replace BEFORE INSERT ON quick_sales
    WHEN EXISTS(SELECT 1 FROM quick_sales WHERE tenant_id=NEW.tenant_id AND (id=NEW.id OR command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'quick sale immutable'); END;
  CREATE TRIGGER quick_sale_no_update BEFORE UPDATE ON quick_sales
    BEGIN SELECT RAISE(ABORT,'quick sale immutable'); END;
  CREATE TRIGGER quick_sale_no_delete BEFORE DELETE ON quick_sales
    BEGIN SELECT RAISE(ABORT,'quick sale immutable'); END;
  CREATE TRIGGER quick_sale_obligation_owner BEFORE INSERT ON quick_sales
    WHEN EXISTS(SELECT 1 FROM orders WHERE tenant_id=NEW.tenant_id AND id=NEW.id)
      OR EXISTS(SELECT 1 FROM money_facts WHERE tenant_id=NEW.tenant_id AND obligation_id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'money obligation already owned'); END;
  CREATE TRIGGER order_obligation_not_quick_sale BEFORE INSERT ON orders
    WHEN EXISTS(SELECT 1 FROM quick_sales WHERE tenant_id=NEW.tenant_id AND id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'money obligation already owned'); END;`,
} as const;
