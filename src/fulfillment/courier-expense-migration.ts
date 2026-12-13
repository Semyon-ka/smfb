import type {Migration} from '../database/migrate.js';

export default {
  version: 53,
  name: 'courier_expense_revisions',
  sql: `CREATE TABLE courier_expense_revisions (
    tenant_id TEXT NOT NULL,
    location_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    amount_minor INTEGER CHECK(amount_minor >= 0),
    actor_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    PRIMARY KEY(tenant_id,location_id,order_id,version),
    UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id),
    FOREIGN KEY(tenant_id,command_id) REFERENCES command_audit(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER courier_expense_no_update BEFORE UPDATE ON courier_expense_revisions
    BEGIN SELECT RAISE(ABORT,'COURIER_EXPENSE_IMMUTABLE'); END;
  CREATE TRIGGER courier_expense_no_delete BEFORE DELETE ON courier_expense_revisions
    BEGIN SELECT RAISE(ABORT,'COURIER_EXPENSE_IMMUTABLE'); END;
  -- The command writer inserts the revision before the receipt and audits both in one transaction.
  CREATE TRIGGER courier_expense_append BEFORE INSERT ON courier_expense_revisions
    WHEN NEW.version<>(SELECT COALESCE(MAX(version),0)+1 FROM courier_expense_revisions
      WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND order_id=NEW.order_id)
      OR EXISTS (SELECT 1 FROM courier_expense_revisions WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
      OR EXISTS (SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
    BEGIN SELECT RAISE(ABORT,'COURIER_EXPENSE_APPEND_REQUIRED'); END;
  CREATE TRIGGER courier_expense_receipt BEFORE INSERT ON commands
    WHEN (NEW.type='fulfillment.delivery.courierexpense.set' AND
      (NEW.result_data<>'{}' OR NEW.outcome='applied' AND NOT EXISTS (
        SELECT 1 FROM courier_expense_revisions WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id
          AND location_id=NEW.location_id AND actor_id=NEW.actor_id AND order_id=NEW.object_id
          AND version=NEW.result_version AND version=NEW.expected_version+1)))
      OR ((NEW.type<>'fulfillment.delivery.courierexpense.set' OR NEW.outcome<>'applied') AND EXISTS (
        SELECT 1 FROM courier_expense_revisions WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id))
    BEGIN SELECT RAISE(ABORT,'COURIER_EXPENSE_RECEIPT_REQUIRED'); END;
  CREATE TRIGGER courier_expense_receipt_no_replace BEFORE INSERT ON commands
    WHEN EXISTS (SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id
      AND type='fulfillment.delivery.courierexpense.set')
    BEGIN SELECT RAISE(ABORT,'COURIER_EXPENSE_IMMUTABLE'); END;
  CREATE TRIGGER courier_expense_receipt_no_update BEFORE UPDATE ON commands
    WHEN OLD.type='fulfillment.delivery.courierexpense.set' OR NEW.type='fulfillment.delivery.courierexpense.set'
    BEGIN SELECT RAISE(ABORT,'COURIER_EXPENSE_IMMUTABLE'); END;
  CREATE TRIGGER courier_expense_receipt_no_delete BEFORE DELETE ON commands
    WHEN OLD.type='fulfillment.delivery.courierexpense.set'
    BEGIN SELECT RAISE(ABORT,'COURIER_EXPENSE_IMMUTABLE'); END;`,
} satisfies Migration;
