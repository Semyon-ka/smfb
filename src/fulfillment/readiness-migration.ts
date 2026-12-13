import type {Migration} from '../database/migrate.js';

export default {
  version: 59,
  name: 'fulfillment_readiness',
  sql: `CREATE TABLE fulfillment_readiness_events (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, order_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
    action TEXT NOT NULL CHECK(action IN('confirm','reopen')),
    order_version INTEGER NOT NULL CHECK(order_version>=2),
    fulfillment_version INTEGER NOT NULL CHECK(fulfillment_version>=1),
    basis_token TEXT NOT NULL CHECK(length(basis_token)=64 AND basis_token NOT GLOB '*[^0-9a-f]*'),
    basis TEXT NOT NULL CHECK(json_valid(basis) AND json_type(basis)='object'),
    photo_confirmed INTEGER NOT NULL CHECK(photo_confirmed IN(0,1)),
    reason TEXT,
    actor_id TEXT NOT NULL, command_id TEXT NOT NULL, occurred_at TEXT NOT NULL,
    CHECK((action='confirm' AND reason IS NULL) OR
      (action='reopen' AND photo_confirmed=0 AND reason IS NOT NULL AND length(trim(reason)) BETWEEN 1 AND 200)),
    PRIMARY KEY(tenant_id,location_id,order_id,version),
    UNIQUE(tenant_id,command_id),
    FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id),
    FOREIGN KEY(tenant_id,order_id,fulfillment_version) REFERENCES fulfillment_events(tenant_id,order_id,version),
    FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id),
    FOREIGN KEY(tenant_id,command_id) REFERENCES command_audit(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER fulfillment_readiness_no_update BEFORE UPDATE ON fulfillment_readiness_events
    BEGIN SELECT RAISE(ABORT,'FULFILLMENT_READINESS_IMMUTABLE'); END;
  CREATE TRIGGER fulfillment_readiness_no_delete BEFORE DELETE ON fulfillment_readiness_events
    BEGIN SELECT RAISE(ABORT,'FULFILLMENT_READINESS_IMMUTABLE'); END;
  CREATE TRIGGER fulfillment_readiness_append BEFORE INSERT ON fulfillment_readiness_events
    WHEN NEW.version<>(SELECT coalesce(max(version),0)+1 FROM fulfillment_readiness_events
      WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND order_id=NEW.order_id)
      OR EXISTS(SELECT 1 FROM fulfillment_readiness_events WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
      OR EXISTS(SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id)
      OR NOT EXISTS(SELECT 1 FROM order_current WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id
        AND id=NEW.order_id AND version=NEW.order_version AND effective_stage='agreed')
      OR NOT EXISTS(SELECT 1 FROM fulfillment_events f WHERE f.tenant_id=NEW.tenant_id AND f.location_id=NEW.location_id
        AND f.order_id=NEW.order_id AND f.version=NEW.fulfillment_version AND f.stage='executing' AND f.executor_id=NEW.actor_id
        AND NOT EXISTS(SELECT 1 FROM fulfillment_events later WHERE later.tenant_id=f.tenant_id AND later.order_id=f.order_id
          AND later.version>f.version))
    BEGIN SELECT RAISE(ABORT,'FULFILLMENT_READINESS_APPEND_REQUIRED'); END;
  CREATE TRIGGER fulfillment_readiness_receipt BEFORE INSERT ON commands
    WHEN (NEW.type IN('fulfillment.readiness.confirm','fulfillment.readiness.reopen') AND NEW.outcome='applied' AND NOT EXISTS(
      SELECT 1 FROM fulfillment_readiness_events e WHERE e.tenant_id=NEW.tenant_id AND e.command_id=NEW.command_id
        AND NEW.type='fulfillment.readiness.'||e.action AND NEW.object_id=e.order_id AND NEW.location_id=e.location_id
        AND NEW.actor_id=e.actor_id AND NEW.result_version=e.version AND NEW.expected_version+1=e.version
        AND json_extract(NEW.result_data,'$.basisToken')=e.basis_token))
    OR EXISTS(SELECT 1 FROM fulfillment_readiness_events WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id
      AND (NEW.type NOT IN('fulfillment.readiness.confirm','fulfillment.readiness.reopen') OR NEW.outcome<>'applied'))
    BEGIN SELECT RAISE(ABORT,'FULFILLMENT_READINESS_RECEIPT_REQUIRED'); END;
  CREATE TRIGGER fulfillment_readiness_receipt_no_replace BEFORE INSERT ON commands
    WHEN EXISTS(SELECT 1 FROM commands WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id
      AND type IN('fulfillment.readiness.confirm','fulfillment.readiness.reopen'))
    BEGIN SELECT RAISE(ABORT,'FULFILLMENT_READINESS_IMMUTABLE'); END;
  CREATE TRIGGER fulfillment_readiness_receipt_no_update BEFORE UPDATE ON commands
    WHEN OLD.type IN('fulfillment.readiness.confirm','fulfillment.readiness.reopen')
      OR NEW.type IN('fulfillment.readiness.confirm','fulfillment.readiness.reopen')
    BEGIN SELECT RAISE(ABORT,'FULFILLMENT_READINESS_IMMUTABLE'); END;
  CREATE TRIGGER fulfillment_readiness_receipt_no_delete BEFORE DELETE ON commands
    WHEN OLD.type IN('fulfillment.readiness.confirm','fulfillment.readiness.reopen')
    BEGIN SELECT RAISE(ABORT,'FULFILLMENT_READINESS_IMMUTABLE'); END;`,
} satisfies Migration;
