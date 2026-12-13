export const customerCustodySql = `
 CREATE TABLE bouquet_customer_issues (
  tenant_id TEXT NOT NULL,issue_id TEXT NOT NULL,bouquet_id TEXT NOT NULL,location_id TEXT NOT NULL,
  order_id TEXT NOT NULL,line_id TEXT NOT NULL,unit_number TEXT NOT NULL,
  placement_version INTEGER NOT NULL CHECK(placement_version BETWEEN 2 AND 9007199254740991),
  composition_version INTEGER NOT NULL CHECK(composition_version BETWEEN 1 AND 9007199254740991),
  actor_id TEXT NOT NULL,command_id TEXT NOT NULL,occurred_at TEXT NOT NULL,recorded_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,issue_id),UNIQUE(tenant_id,command_id),
  UNIQUE(tenant_id,order_id,line_id,unit_number),
  CHECK(strftime('%Y-%m-%dT%H:%M:%fZ',occurred_at) IS occurred_at
    AND strftime('%Y-%m-%dT%H:%M:%fZ',recorded_at) IS recorded_at AND occurred_at<=recorded_at),
  FOREIGN KEY(tenant_id,bouquet_id) REFERENCES bouquet_assemblies(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,order_id) REFERENCES order_finalizations(tenant_id,order_id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id)
    DEFERRABLE INITIALLY DEFERRED
 ) STRICT,WITHOUT ROWID;
 CREATE INDEX bouquet_customer_issue_history ON bouquet_customer_issues(tenant_id,bouquet_id,placement_version);

 CREATE TABLE bouquet_customer_returns (
  tenant_id TEXT NOT NULL,issue_id TEXT NOT NULL,placement_version INTEGER NOT NULL
    CHECK(placement_version BETWEEN 3 AND 9007199254740991),
  actor_id TEXT NOT NULL,command_id TEXT NOT NULL,location_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,recorded_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,issue_id),UNIQUE(tenant_id,command_id),
  CHECK(strftime('%Y-%m-%dT%H:%M:%fZ',occurred_at) IS occurred_at
    AND strftime('%Y-%m-%dT%H:%M:%fZ',recorded_at) IS recorded_at AND occurred_at<=recorded_at),
  FOREIGN KEY(tenant_id,issue_id) REFERENCES bouquet_customer_issues(tenant_id,issue_id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,command_id,actor_id,location_id) REFERENCES commands(tenant_id,command_id,actor_id,location_id)
    DEFERRABLE INITIALLY DEFERRED
 ) STRICT,WITHOUT ROWID;

 CREATE TRIGGER bouquet_customer_issue_guard BEFORE INSERT ON bouquet_customer_issues WHEN
  EXISTS(SELECT 1 FROM bouquet_customer_issues i WHERE i.tenant_id=NEW.tenant_id
    AND (i.issue_id=NEW.issue_id OR i.command_id=NEW.command_id
      OR (i.order_id=NEW.order_id AND i.line_id=NEW.line_id AND i.unit_number=NEW.unit_number)))
  OR EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id)
  OR EXISTS(SELECT 1 FROM bouquet_customer_issues i WHERE i.tenant_id=NEW.tenant_id AND i.bouquet_id=NEW.bouquet_id
    AND NOT EXISTS(SELECT 1 FROM bouquet_customer_returns r WHERE r.tenant_id=i.tenant_id AND r.issue_id=i.issue_id))
  OR NOT EXISTS(SELECT 1 FROM bouquet_active_order_binding b
    JOIN order_current o ON o.tenant_id=b.tenant_id AND o.location_id=b.location_id AND o.id=b.order_id
    JOIN locations l ON l.tenant_id=b.tenant_id AND l.id=b.location_id AND l.kind='store'
    JOIN bouquet_current_placement p ON p.tenant_id=b.tenant_id AND p.bouquet_id=b.bouquet_id
    JOIN bouquet_assemblies a ON a.tenant_id=b.tenant_id AND a.id=b.bouquet_id
    WHERE b.tenant_id=NEW.tenant_id AND b.location_id=NEW.location_id AND b.order_id=NEW.order_id
      AND b.bouquet_id=NEW.bouquet_id AND b.line_id=NEW.line_id AND b.unit_number=NEW.unit_number
      AND o.effective_stage='agreed' AND p.location_id=NEW.location_id AND p.transfer_id IS NULL
      AND NEW.placement_version=p.version+1 AND NEW.composition_version=coalesce((
        SELECT max(v.version) FROM bouquet_revisions v WHERE v.tenant_id=a.tenant_id AND v.bouquet_id=a.id
      ),a.version)
      AND NOT EXISTS(SELECT 1 FROM bouquet_disassemblies d WHERE d.tenant_id=b.tenant_id AND d.bouquet_id=b.bouquet_id))
  BEGIN SELECT RAISE(ABORT,'bouquet issue unavailable'); END;
 CREATE TRIGGER bouquet_customer_issue_no_update BEFORE UPDATE ON bouquet_customer_issues
  BEGIN SELECT RAISE(ABORT,'bouquet issue immutable'); END;
 CREATE TRIGGER bouquet_customer_issue_no_delete BEFORE DELETE ON bouquet_customer_issues
  BEGIN SELECT RAISE(ABORT,'bouquet issue retained'); END;

 CREATE TRIGGER bouquet_customer_return_guard BEFORE INSERT ON bouquet_customer_returns WHEN
  EXISTS(SELECT 1 FROM bouquet_customer_returns r WHERE r.tenant_id=NEW.tenant_id
    AND (r.issue_id=NEW.issue_id OR r.command_id=NEW.command_id))
  OR EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id)
  OR NOT EXISTS(SELECT 1 FROM bouquet_customer_issues i
    JOIN bouquet_current_placement p ON p.tenant_id=i.tenant_id AND p.bouquet_id=i.bouquet_id
    WHERE i.tenant_id=NEW.tenant_id AND i.issue_id=NEW.issue_id AND i.location_id=NEW.location_id
      AND p.location_id=NEW.location_id AND p.transfer_id IS NULL AND p.customer_issue_id=i.issue_id AND i.placement_version=p.version
      AND NEW.placement_version=p.version+1 AND NEW.occurred_at>=i.occurred_at
      AND NOT EXISTS(SELECT 1 FROM bouquet_disassemblies d WHERE d.tenant_id=i.tenant_id AND d.bouquet_id=i.bouquet_id))
  BEGIN SELECT RAISE(ABORT,'bouquet return unavailable'); END;
 CREATE TRIGGER bouquet_customer_return_no_update BEFORE UPDATE ON bouquet_customer_returns
  BEGIN SELECT RAISE(ABORT,'bouquet return immutable'); END;
 CREATE TRIGGER bouquet_customer_return_no_delete BEFORE DELETE ON bouquet_customer_returns
  BEGIN SELECT RAISE(ABORT,'bouquet return retained'); END;

 CREATE TRIGGER bouquet_customer_command_without_payment_or_stock BEFORE INSERT ON commands
 WHEN NEW.type IN('bouquet.customer.issue','bouquet.customer.return')
  AND (EXISTS(SELECT 1 FROM money_facts f WHERE f.tenant_id=NEW.tenant_id AND f.id=NEW.command_id)
   OR EXISTS(SELECT 1 FROM stock_movements m WHERE m.tenant_id=NEW.tenant_id AND m.command_id=NEW.command_id))
 BEGIN SELECT RAISE(ABORT,'bouquet custody command cannot move money or components'); END;
 CREATE TRIGGER bouquet_customer_no_money_fact BEFORE INSERT ON money_facts
 WHEN EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.id
   AND c.type IN('bouquet.customer.issue','bouquet.customer.return'))
 BEGIN SELECT RAISE(ABORT,'bouquet custody command cannot move money'); END;
 CREATE TRIGGER bouquet_customer_no_component_fact BEFORE INSERT ON stock_movements
 WHEN EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id
   AND c.type IN('bouquet.customer.issue','bouquet.customer.return'))
 BEGIN SELECT RAISE(ABORT,'bouquet custody command cannot move components'); END;
 CREATE TRIGGER bouquet_customer_issue_effect BEFORE INSERT ON commands WHEN
  EXISTS(SELECT 1 FROM bouquet_customer_issues i WHERE i.tenant_id=NEW.tenant_id AND i.command_id=NEW.command_id
    AND (NEW.type<>'bouquet.customer.issue' OR NEW.outcome<>'applied' OR NEW.object_id<>i.issue_id
      OR NEW.actor_id<>i.actor_id OR NEW.location_id<>i.location_id OR NEW.expected_version<>0 OR NEW.result_version<>1))
  OR (NEW.type='bouquet.customer.issue' AND NEW.outcome='applied'
    AND NOT EXISTS(SELECT 1 FROM bouquet_customer_issues i WHERE i.tenant_id=NEW.tenant_id AND i.command_id=NEW.command_id))
  BEGIN SELECT RAISE(ABORT,'bouquet issue effect mismatch'); END;

 CREATE TRIGGER bouquet_customer_return_effect BEFORE INSERT ON commands WHEN
  EXISTS(SELECT 1 FROM bouquet_customer_returns r WHERE r.tenant_id=NEW.tenant_id AND r.command_id=NEW.command_id
    AND (NEW.type<>'bouquet.customer.return' OR NEW.outcome<>'applied' OR NEW.object_id<>r.issue_id
      OR NEW.actor_id<>r.actor_id OR NEW.location_id<>r.location_id OR NEW.expected_version<>1 OR NEW.result_version<>2
      OR (SELECT count(*) FROM json_each(NEW.result_data))<>3
      OR json_extract(NEW.result_data,'$.issueId') IS NOT r.issue_id
      OR json_extract(NEW.result_data,'$.instanceVersion') IS NOT r.placement_version
      OR json_type(NEW.result_data,'$.instanceVersion') IS NOT 'integer'
      OR json_extract(NEW.result_data,'$.bouquetId') IS NOT (SELECT i.bouquet_id FROM bouquet_customer_issues i
        WHERE i.tenant_id=r.tenant_id AND i.issue_id=r.issue_id)))
  OR (NEW.type='bouquet.customer.return' AND NEW.outcome='applied'
    AND NOT EXISTS(SELECT 1 FROM bouquet_customer_returns r WHERE r.tenant_id=NEW.tenant_id AND r.command_id=NEW.command_id))
  BEGIN SELECT RAISE(ABORT,'bouquet return effect mismatch'); END;

 CREATE TRIGGER bouquet_customer_command_no_replace BEFORE INSERT ON commands WHEN
  EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id
    AND c.type IN('bouquet.customer.issue','bouquet.customer.return'))
  BEGIN SELECT RAISE(ABORT,'bouquet custody command immutable'); END;
 CREATE TRIGGER bouquet_customer_command_no_update BEFORE UPDATE ON commands WHEN
  OLD.type IN('bouquet.customer.issue','bouquet.customer.return') OR NEW.type IN('bouquet.customer.issue','bouquet.customer.return')
  BEGIN SELECT RAISE(ABORT,'bouquet custody command immutable'); END;
 CREATE TRIGGER bouquet_customer_command_no_delete BEFORE DELETE ON commands WHEN
  OLD.type IN('bouquet.customer.issue','bouquet.customer.return')
  BEGIN SELECT RAISE(ABORT,'bouquet custody command retained'); END;
`;
