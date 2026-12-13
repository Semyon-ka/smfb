export default {
  version: 17,
  name: 'money_ledger',
  sql: `CREATE TABLE money_facts (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL CHECK(length(id)=36),
    obligation_id TEXT NOT NULL CHECK(length(obligation_id)=36), version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    root_id TEXT NOT NULL, replaces_id TEXT, direction TEXT NOT NULL CHECK(direction IN('payment','refund')), payment_id TEXT,
    amount_minor INTEGER NOT NULL CHECK(amount_minor>=0), currency TEXT NOT NULL DEFAULT 'RUB' CHECK(currency='RUB'),
    method TEXT NOT NULL CHECK(method IN('cash','card','qr','transfer')),
    verification_basis TEXT NOT NULL CHECK(length(trim(verification_basis)) BETWEEN 1 AND 1000),
    reason TEXT, source TEXT NOT NULL DEFAULT 'manual_staff' CHECK(source='manual_staff'), actor_id TEXT NOT NULL,
    recorded_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,obligation_id,version), UNIQUE(tenant_id,replaces_id),
    UNIQUE(tenant_id,location_id,obligation_id,id),
    CHECK((direction='payment' AND payment_id IS NULL) OR (direction='refund' AND payment_id IS NOT NULL)),
    CHECK((replaces_id IS NULL AND root_id=id AND reason IS NULL AND amount_minor>0)
      OR (replaces_id IS NOT NULL AND root_id!=id AND replaces_id!=id AND reason IS NOT NULL AND length(trim(reason)) BETWEEN 1 AND 1000)),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(tenant_id,location_id,obligation_id,root_id) REFERENCES money_facts(tenant_id,location_id,obligation_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,obligation_id,replaces_id) REFERENCES money_facts(tenant_id,location_id,obligation_id,id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,location_id,obligation_id,payment_id) REFERENCES money_facts(tenant_id,location_id,obligation_id,id) ON DELETE RESTRICT
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX money_facts_root ON money_facts(tenant_id,obligation_id,root_id);
  CREATE TRIGGER money_fact_no_replace BEFORE INSERT ON money_facts
    WHEN EXISTS(SELECT 1 FROM money_facts WHERE tenant_id=NEW.tenant_id AND
      (id=NEW.id OR (obligation_id=NEW.obligation_id AND version=NEW.version) OR replaces_id=NEW.replaces_id))
    BEGIN SELECT RAISE(ABORT,'money fact immutable'); END;
  CREATE TRIGGER money_fact_sequence BEFORE INSERT ON money_facts
    WHEN NEW.version!=coalesce((SELECT MAX(version)+1 FROM money_facts WHERE tenant_id=NEW.tenant_id AND obligation_id=NEW.obligation_id),1)
      OR EXISTS(SELECT 1 FROM money_facts WHERE tenant_id=NEW.tenant_id AND obligation_id=NEW.obligation_id AND location_id!=NEW.location_id)
    BEGIN SELECT RAISE(ABORT,'money fact sequence'); END;
  CREATE TRIGGER money_fact_lineage BEFORE INSERT ON money_facts
    WHEN (NEW.replaces_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM money_facts WHERE tenant_id=NEW.tenant_id
      AND id=NEW.replaces_id AND root_id=NEW.root_id AND direction=NEW.direction AND payment_id IS NEW.payment_id))
      OR (NEW.payment_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM money_facts WHERE tenant_id=NEW.tenant_id
        AND id=NEW.payment_id AND direction='payment' AND root_id=id))
    BEGIN SELECT RAISE(ABORT,'money fact lineage'); END;
  CREATE TRIGGER money_fact_no_update BEFORE UPDATE ON money_facts BEGIN SELECT RAISE(ABORT,'money fact immutable'); END;
  CREATE TRIGGER money_fact_no_delete BEFORE DELETE ON money_facts BEGIN SELECT RAISE(ABORT,'money fact immutable'); END;`,
} as const;
