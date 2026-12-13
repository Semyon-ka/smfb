import {pricingCalculationSchema} from './receipts.js';

// Register the existing immutable calculation SQL without changing its bytes.
// Applications are append-only revisions; this stage supplies only initial application.
export default {version:21,name:'order_price_applications',sql:pricingCalculationSchema+`
CREATE TABLE order_price_applications (
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,order_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version BETWEEN 2 AND 9007199254740991),
 calculation_id TEXT NOT NULL,items TEXT NOT NULL CHECK(json_valid(items) AND json_type(items)='array'),
 actor_id TEXT NOT NULL,command_id TEXT NOT NULL,occurred_at TEXT NOT NULL,
 PRIMARY KEY(tenant_id,order_id,version),UNIQUE(tenant_id,command_id),UNIQUE(tenant_id,calculation_id),
 FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,location_id,calculation_id) REFERENCES order_price_calculations(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER order_price_application_no_replace BEFORE INSERT ON order_price_applications
 WHEN EXISTS(SELECT 1 FROM order_price_applications WHERE tenant_id=NEW.tenant_id AND
 ((order_id=NEW.order_id AND version=NEW.version) OR command_id=NEW.command_id OR calculation_id=NEW.calculation_id))
 BEGIN SELECT RAISE(ABORT,'applied price immutable'); END;
CREATE TRIGGER order_price_application_no_update BEFORE UPDATE ON order_price_applications
 BEGIN SELECT RAISE(ABORT,'applied price immutable'); END;
CREATE TRIGGER order_price_application_no_delete BEFORE DELETE ON order_price_applications
 BEGIN SELECT RAISE(ABORT,'applied price retained'); END;
`} as const;
