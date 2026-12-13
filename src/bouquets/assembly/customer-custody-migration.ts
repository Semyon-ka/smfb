import markdowns from './markdown-migration.js';
import disassembly from './disassembly-migration.js';
import { customerCustodySql } from './customer-return-migration.js';

function definition(start: string, end: string, sql: string = markdowns.sql): string {
  const from = sql.indexOf(start);
  const to = sql.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error('BOUQUET_CUSTOMER_CUSTODY_SOURCE_CHANGED');
  return sql.slice(from, to);
}

const localPlacement = definition('CREATE VIEW bouquet_current_placement AS', 'DROP TRIGGER bouquet_edit_scope;')
  .replace('CREATE VIEW bouquet_current_placement AS', 'CREATE VIEW bouquet_local_placement AS');
const markdownScope = definition('CREATE TRIGGER bouquet_markdown_scope', 'CREATE TRIGGER bouquet_markdown_no_update')
  .replace('FROM bouquet_order_binding', 'FROM bouquet_stock_action_binding');
const editScope = definition('CREATE TRIGGER bouquet_edit_scope', 'DROP TRIGGER bouquet_disassembly_complete;')
  .replace('FROM bouquet_order_units', 'FROM bouquet_stock_action_binding');
const disassemblyScope = definition('CREATE TRIGGER bouquet_disassembly_local_stock', 'CREATE TRIGGER bouquet_disassembly_no_update', disassembly.sql)
  .replace('FROM bouquet_order_units', 'FROM bouquet_stock_action_binding');

export default { version: 50, name: 'bouquet_customer_custody', sql: `
 ${customerCustodySql}
 ${localPlacement}
 DROP VIEW bouquet_current_placement;
 CREATE VIEW bouquet_current_placement AS
 SELECT p.tenant_id,p.bouquet_id,p.origin_location_id,
  max(p.version,coalesce(r.placement_version,i.placement_version,1)) AS version,
  p.location_id,p.source_location_id,p.destination_location_id,p.transfer_id,
  CASE WHEN r.issue_id IS NULL THEN i.issue_id END AS customer_issue_id
 FROM bouquet_local_placement p LEFT JOIN bouquet_customer_issues i
  ON i.tenant_id=p.tenant_id AND i.bouquet_id=p.bouquet_id AND i.placement_version=(
   SELECT max(q.placement_version) FROM bouquet_customer_issues q WHERE q.tenant_id=p.tenant_id AND q.bouquet_id=p.bouquet_id)
 LEFT JOIN bouquet_customer_returns r ON r.tenant_id=i.tenant_id AND r.issue_id=i.issue_id;

 -- A returned item can be reserved afresh; order pricing/history still uses the original line.
 DROP VIEW bouquet_active_order_binding;
 CREATE VIEW bouquet_active_order_binding AS
 SELECT u.tenant_id,u.location_id,u.bouquet_id,u.order_id,u.line_id,u.unit_number,NULL AS reserved_at_instance_version
 FROM bouquet_order_units u
 WHERE NOT EXISTS(SELECT 1 FROM order_assembled_bouquet_releases r WHERE r.tenant_id=u.tenant_id AND r.bouquet_id=u.bouquet_id)
  AND NOT EXISTS(SELECT 1 FROM bouquet_customer_issues i JOIN bouquet_customer_returns r
    ON r.tenant_id=i.tenant_id AND r.issue_id=i.issue_id
    WHERE i.tenant_id=u.tenant_id AND i.order_id=u.order_id AND i.line_id=u.line_id AND i.unit_number=u.unit_number AND i.bouquet_id=u.bouquet_id)
 UNION ALL
 SELECT u.tenant_id,u.location_id,u.bouquet_id,u.order_id,u.line_id,'1',u.instance_version
 FROM order_active_ready_bouquets u
 WHERE NOT EXISTS(SELECT 1 FROM bouquet_customer_issues i JOIN bouquet_customer_returns r
   ON r.tenant_id=i.tenant_id AND r.issue_id=i.issue_id WHERE i.tenant_id=u.tenant_id AND i.order_id=u.order_id
    AND i.line_id=u.line_id AND i.unit_number='1' AND i.bouquet_id=u.bouquet_id);

 -- Pre-issue releases keep the old lineage rules. Actual returns restore stock actions for that exact binding.
 CREATE VIEW bouquet_stock_action_binding AS
 SELECT b.* FROM bouquet_order_binding b
 WHERE NOT EXISTS(SELECT 1 FROM bouquet_customer_issues i JOIN bouquet_customer_returns r
  ON r.tenant_id=i.tenant_id AND r.issue_id=i.issue_id
  WHERE i.tenant_id=b.tenant_id AND i.order_id=b.order_id AND i.line_id=b.line_id AND i.unit_number=b.unit_number AND i.bouquet_id=b.bouquet_id);
 DROP TRIGGER bouquet_edit_scope;
 ${editScope}
 DROP TRIGGER bouquet_disassembly_local_stock;
 ${disassemblyScope}
 DROP TRIGGER bouquet_markdown_scope;
 ${markdownScope}
 DROP TRIGGER reserved_bouquet_no_disassembly;
 CREATE TRIGGER reserved_bouquet_no_disassembly BEFORE INSERT ON bouquet_disassemblies
 WHEN EXISTS(SELECT 1 FROM bouquet_stock_action_binding b WHERE b.tenant_id=NEW.tenant_id AND b.bouquet_id=NEW.bouquet_id)
 BEGIN SELECT RAISE(ABORT,'ready bouquet reserved'); END;
 DROP TRIGGER reserved_bouquet_no_edit;
 CREATE TRIGGER reserved_bouquet_no_edit BEFORE INSERT ON bouquet_component_edits
 WHEN EXISTS(SELECT 1 FROM bouquet_stock_action_binding b WHERE b.tenant_id=NEW.tenant_id AND b.bouquet_id=NEW.bouquet_id)
 BEGIN SELECT RAISE(ABORT,'ready bouquet reserved'); END;
 CREATE TRIGGER customer_bouquet_no_reserve BEFORE INSERT ON order_ready_bouquets
 WHEN EXISTS(SELECT 1 FROM bouquet_current_placement p WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id AND p.customer_issue_id IS NOT NULL)
 BEGIN SELECT RAISE(ABORT,'bouquet is with customer'); END;
 CREATE TRIGGER customer_bouquet_no_disassembly BEFORE INSERT ON bouquet_disassemblies
 WHEN EXISTS(SELECT 1 FROM bouquet_current_placement p WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id AND p.customer_issue_id IS NOT NULL)
 BEGIN SELECT RAISE(ABORT,'bouquet is with customer'); END;
 CREATE TRIGGER customer_bouquet_no_edit BEFORE INSERT ON bouquet_component_edits
 WHEN EXISTS(SELECT 1 FROM bouquet_current_placement p WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id AND p.customer_issue_id IS NOT NULL)
 BEGIN SELECT RAISE(ABORT,'bouquet is with customer'); END;
 CREATE TRIGGER customer_bouquet_no_markdown BEFORE INSERT ON bouquet_markdowns
 WHEN EXISTS(SELECT 1 FROM bouquet_current_placement p WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id AND p.customer_issue_id IS NOT NULL)
 BEGIN SELECT RAISE(ABORT,'bouquet is with customer'); END;
 CREATE TRIGGER customer_bouquet_no_transfer_line BEFORE INSERT ON stock_bouquet_transfer_lines
 WHEN EXISTS(SELECT 1 FROM bouquet_current_placement p WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id AND p.customer_issue_id IS NOT NULL)
 BEGIN SELECT RAISE(ABORT,'bouquet is with customer'); END;
 CREATE TRIGGER customer_bouquet_no_transfer BEFORE INSERT ON bouquet_placement_events
 WHEN EXISTS(SELECT 1 FROM bouquet_current_placement p WHERE p.tenant_id=NEW.tenant_id AND p.bouquet_id=NEW.bouquet_id AND p.customer_issue_id IS NOT NULL)
 BEGIN SELECT RAISE(ABORT,'bouquet is with customer'); END;
 CREATE TRIGGER customer_bouquet_no_stock_movement BEFORE INSERT ON stock_movements
 WHEN EXISTS(SELECT 1 FROM bouquet_current_placement p WHERE p.tenant_id=NEW.tenant_id AND p.customer_issue_id IS NOT NULL
   AND (p.bouquet_id=NEW.bouquet_id OR (NEW.from_kind IN('assembly','transit') AND p.bouquet_id=NEW.from_ref)
     OR (NEW.to_kind IN('assembly','transit') AND p.bouquet_id=NEW.to_ref)))
 BEGIN SELECT RAISE(ABORT,'bouquet is with customer'); END;
 CREATE TRIGGER issued_ready_bouquet_no_legacy_release BEFORE INSERT ON order_ready_bouquet_releases
 WHEN EXISTS(SELECT 1 FROM bouquet_customer_issues i WHERE i.tenant_id=NEW.tenant_id AND i.order_id=NEW.order_id AND i.line_id=NEW.line_id)
 BEGIN SELECT RAISE(ABORT,'issued bouquet requires the customer return action'); END;
 CREATE TRIGGER issued_assembled_bouquet_no_legacy_release BEFORE INSERT ON order_assembled_bouquet_releases
 WHEN EXISTS(SELECT 1 FROM bouquet_customer_issues i WHERE i.tenant_id=NEW.tenant_id AND i.order_id=NEW.order_id AND i.bouquet_id=NEW.bouquet_id)
 BEGIN SELECT RAISE(ABORT,'issued bouquet requires the customer return action'); END;
 ` } as const;
