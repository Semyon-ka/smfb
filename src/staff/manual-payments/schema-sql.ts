import type {Database} from 'better-sqlite3';
import {privateCashMovementType} from '../../cash/schema.js';
import type {Migration} from '../../database/migrate.js';
import {accrueManualPayment, recordManualPayment} from './schema.js';

const manualPaymentsSql = `
  CREATE TABLE staff_manual_payment_entries (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, object_id TEXT NOT NULL CHECK(length(object_id)=36),
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    command_id TEXT NOT NULL, actor_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('accrual','staff','supplier','courier')),
    employee_id TEXT, from_date TEXT, through_date TEXT, recipient_name TEXT, order_id TEXT,
    amount_minor INTEGER NOT NULL CHECK(amount_minor>0),
    method TEXT CHECK(method IN ('cash','transfer')), source TEXT CHECK(source IN ('register','shop','owner')),
    purpose TEXT NOT NULL CHECK(length(trim(purpose)) BETWEEN 1 AND 1000 AND instr(purpose,char(0))=0),
    comment TEXT NOT NULL CHECK(length(comment)<=1000 AND instr(comment,char(0))=0),
    cash_period_id TEXT, occurred_at TEXT NOT NULL,
    PRIMARY KEY(tenant_id,object_id,version), UNIQUE(tenant_id,command_id),
    CHECK((kind='accrual' AND version=1 AND employee_id IS NOT NULL AND from_date IS NOT NULL
       AND through_date IS NOT NULL AND from_date<=through_date AND method IS NULL AND source IS NULL AND comment='')
      OR (kind='staff' AND version>1 AND employee_id IS NOT NULL AND from_date IS NULL
       AND through_date IS NULL AND method IS NOT NULL AND source IS NOT NULL)
      OR (kind IN ('supplier','courier') AND version=1 AND employee_id IS NULL AND from_date IS NULL
       AND through_date IS NULL AND method IS NOT NULL AND source IS NOT NULL)),
    CHECK((kind IN ('supplier','courier') AND recipient_name IS NOT NULL AND length(trim(recipient_name)) BETWEEN 1 AND 200)
      OR (kind IN ('accrual','staff') AND recipient_name IS NULL)),
    CHECK((kind='courier' AND order_id IS NOT NULL) OR (kind<>'courier' AND order_id IS NULL)),
    CHECK((cash_period_id IS NOT NULL AND source IS 'register' AND method IS 'cash')
      OR (cash_period_id IS NULL AND source IS NOT 'register')),
    FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id),
    FOREIGN KEY(tenant_id,employee_id) REFERENCES staff_accounts(tenant_id,id),
    FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,location_id,cash_period_id) REFERENCES cash_periods(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id)
      DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(tenant_id,command_id) REFERENCES command_audit(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX staff_manual_payment_employee ON staff_manual_payment_entries(tenant_id,location_id,employee_id,from_date)
    WHERE kind='accrual';

  CREATE TRIGGER staff_manual_payment_append BEFORE INSERT ON staff_manual_payment_entries
    WHEN EXISTS (SELECT 1 FROM staff_manual_payment_entries WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
      OR EXISTS (SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
      OR NEW.version<>COALESCE((SELECT MAX(version)+1 FROM staff_manual_payment_entries
        WHERE tenant_id=NEW.tenant_id AND object_id=NEW.object_id),1)
      OR (NEW.kind='accrual' AND EXISTS (SELECT 1 FROM staff_manual_payment_entries
        WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND employee_id=NEW.employee_id AND kind='accrual'
          AND from_date<=NEW.through_date AND through_date>=NEW.from_date))
      OR (NEW.kind='staff' AND NOT EXISTS (SELECT 1 FROM staff_manual_payment_entries a
        WHERE a.tenant_id=NEW.tenant_id AND a.location_id=NEW.location_id AND a.object_id=NEW.object_id
          AND a.kind='accrual' AND a.employee_id=NEW.employee_id
          AND NEW.amount_minor<=a.amount_minor-COALESCE((SELECT SUM(p.amount_minor) FROM staff_manual_payment_entries p
            WHERE p.tenant_id=a.tenant_id AND p.object_id=a.object_id AND p.kind='staff'),0)))
    BEGIN SELECT RAISE(ABORT,'MANUAL_PAYMENT_APPEND_REQUIRED'); END;
  CREATE TRIGGER staff_manual_payment_no_update BEFORE UPDATE ON staff_manual_payment_entries
    BEGIN SELECT RAISE(ABORT,'MANUAL_PAYMENT_IMMUTABLE'); END;
  CREATE TRIGGER staff_manual_payment_no_delete BEFORE DELETE ON staff_manual_payment_entries
    BEGIN SELECT RAISE(ABORT,'MANUAL_PAYMENT_IMMUTABLE'); END;

  CREATE TRIGGER staff_manual_payment_receipt BEFORE INSERT ON commands
    WHEN (NEW.type IN ('${accrueManualPayment}','${recordManualPayment}') AND NEW.outcome='applied' AND NOT EXISTS (
      SELECT 1 FROM staff_manual_payment_entries p WHERE p.tenant_id=NEW.tenant_id AND p.command_id=NEW.command_id
        AND p.location_id=NEW.location_id AND p.actor_id=NEW.actor_id AND p.object_id=NEW.object_id
        AND p.version=NEW.result_version AND p.version=NEW.expected_version+1
        AND (p.kind='accrual')=(NEW.type='${accrueManualPayment}')
        AND ((p.cash_period_id IS NULL AND NOT EXISTS (SELECT 1 FROM cash_events e
          WHERE e.tenant_id=p.tenant_id AND e.command_id=p.command_id))
          OR EXISTS (SELECT 1 FROM cash_events e
          WHERE e.tenant_id=p.tenant_id AND e.location_id=p.location_id AND e.command_id=p.command_id
            AND e.actor_id=p.actor_id AND e.period_id=p.cash_period_id
            AND e.kind='${privateCashMovementType}' AND e.occurred_at=p.occurred_at))
    )) OR ((NEW.type NOT IN ('${accrueManualPayment}','${recordManualPayment}') OR NEW.outcome<>'applied') AND EXISTS (
      SELECT 1 FROM staff_manual_payment_entries WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id
    )) OR (NEW.type IN ('${accrueManualPayment}','${recordManualPayment}') AND NEW.result_data<>'{}')
    BEGIN SELECT RAISE(ABORT,'MANUAL_PAYMENT_RECEIPT_REQUIRED'); END;
  CREATE TRIGGER staff_manual_payment_receipt_no_replace BEFORE INSERT ON commands
    WHEN EXISTS (SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id
      AND type IN ('${accrueManualPayment}','${recordManualPayment}'))
    BEGIN SELECT RAISE(ABORT,'MANUAL_PAYMENT_IMMUTABLE'); END;
  CREATE TRIGGER staff_manual_payment_receipt_no_update BEFORE UPDATE ON commands
    WHEN OLD.type IN ('${accrueManualPayment}','${recordManualPayment}') OR NEW.type IN ('${accrueManualPayment}','${recordManualPayment}')
    BEGIN SELECT RAISE(ABORT,'MANUAL_PAYMENT_IMMUTABLE'); END;
  CREATE TRIGGER staff_manual_payment_receipt_no_delete BEFORE DELETE ON commands
    WHEN OLD.type IN ('${accrueManualPayment}','${recordManualPayment}')
    BEGIN SELECT RAISE(ABORT,'MANUAL_PAYMENT_IMMUTABLE'); END;
`;

export default {version:74, name:'staff_manual_payments', sql:manualPaymentsSql} satisfies Migration;

export function assertManualPaymentsSchema(db: Database): void {
  db.prepare(`SELECT tenant_id,location_id,object_id,version,command_id,actor_id,kind,employee_id,from_date,through_date,
    recipient_name,order_id,amount_minor,method,source,purpose,comment,cash_period_id,occurred_at
    FROM staff_manual_payment_entries LIMIT 0`).all();
}
