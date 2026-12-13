import componentEdit from '../../bouquets/assembly/component-edit-migration.js';
import markdown from '../../bouquets/assembly/markdown-migration.js';
import custody from '../../bouquets/assembly/customer-custody-migration.js';
import { customerCustodySql } from '../../bouquets/assembly/customer-return-migration.js';

function section(sql: string, start: string, end: string): string {
  const first = sql.indexOf(start), last = sql.indexOf(end, first + start.length);
  if (first < 0 || last < 0) throw new Error('TRANSFER_REVERSAL_MIGRATION_SOURCE_CHANGED');
  return sql.slice(first, last);
}
function replace(sql: string, from: string, to: string): string {
  if (sql.split(from).length !== 2) throw new Error('TRANSFER_REVERSAL_MIGRATION_SOURCE_CHANGED');
  return sql.replace(from, to);
}
function trigger(sql: string, name: string): string {
  const start = `CREATE TRIGGER ${name} `, first = sql.indexOf(start);
  if (first < 0) throw new Error('TRANSFER_REVERSAL_MIGRATION_SOURCE_CHANGED');
  const body = sql.slice(first + start.length);
  const end = body.search(/\n[ \t]*(?:CREATE (?:TRIGGER|INDEX|UNIQUE INDEX|VIEW|TABLE)|DROP (?:TRIGGER|VIEW|TABLE)|ALTER TABLE) /);
  const definition = start + (end < 0 ? body : body.slice(0, end)).trimEnd();
  if (!definition.endsWith('END;')) throw new Error('TRANSFER_REVERSAL_MIGRATION_SOURCE_CHANGED');
  return definition;
}

const kind = 'transfer_receipt_reversal';
const ledger = section(componentEdit.sql, 'CREATE TABLE stock_movements_next (', 'INSERT INTO stock_movements_next SELECT');
const table = replace(replace(replace(ledger,
  "'transfer_return','transfer_loss','bouquet_transfer_dispatch'", `'transfer_return','transfer_loss','${kind}','bouquet_transfer_dispatch'`),
  "'transfer_in','transfer_return','transfer_loss'))))", `'transfer_in','transfer_return','transfer_loss','${kind}'))))`),
  "(kind='bouquet_transfer_dispatch' AND", `(kind='${kind}' AND ((from_kind='free' AND to_kind IS NULL) OR
    (from_kind IS NULL AND to_kind='transit'))) OR
    (kind='bouquet_transfer_dispatch' AND`);
const ledgerIndexesAndGuards = section(componentEdit.sql, 'CREATE INDEX stock_movement_lot ', 'CREATE TRIGGER stock_transfer_event_chain');
const bouquetIndex = section(componentEdit.sql, 'CREATE UNIQUE INDEX bouquet_transfer_component_effect', 'CREATE TRIGGER bouquet_transfer_movement_shape');
const external = [
  [componentEdit.sql, 'bouquet_transfer_event_chain'], [componentEdit.sql, 'bouquet_placement_chain'],
  [componentEdit.sql, 'bouquet_edit_complete'], [markdown.sql, 'bouquet_disassembly_complete'],
  [markdown.sql, 'bouquet_markdown_complete'], [customerCustodySql, 'bouquet_customer_command_without_payment_or_stock'],
] as const;
const stockTriggers = [
  [componentEdit.sql, 'bouquet_transfer_movement_shape'], [componentEdit.sql, 'stock_bouquet_account_owner'],
  [markdown.sql, 'bouquet_markdown_no_stock_movement'], [customerCustodySql, 'bouquet_customer_no_component_fact'],
  [custody.sql, 'customer_bouquet_no_stock_movement'],
] as const;
const firstClosingReceipt = (receipt: string) => `${receipt}.action='receive'
  AND json_extract(${receipt}.input,'$.finish')=1 AND json_extract(${receipt}.snapshot,'$.finished')=1
  AND NOT EXISTS(SELECT 1 FROM stock_transfer_events prior
    WHERE prior.tenant_id=${receipt}.tenant_id AND prior.transfer_id=${receipt}.transfer_id AND prior.version<${receipt}.version
      AND json_extract(prior.snapshot,'$.finished')=1)`;
const closingLotVersionMatches = (receipt: string, version: string) => `EXISTS(
  SELECT 1 FROM json_each(${receipt}.snapshot,'$.lines') received
  WHERE json_extract(received.value,'$.id')=l.id AND json_extract(received.value,'$.lotId')=l.lot_id
    AND json_type(received.value,'$.lotVersion')='integer' AND json_extract(received.value,'$.lotVersion')=${version})`;
const transferShape = replace(trigger(componentEdit.sql, 'stock_transfer_movement_shape'),
  "AND NEW.to_kind='free' AND NEW.to_used=l.was_assembled)))",
  `AND NEW.to_kind='free' AND NEW.to_used=l.was_assembled) OR
  (NEW.kind='${kind}' AND NEW.command_location_id=t.destination_location_id
    AND NOT EXISTS(SELECT 1 FROM commands c WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id)
    AND EXISTS(SELECT 1 FROM stock_transfer_events original
      JOIN stock_lots lot ON lot.tenant_id=l.tenant_id AND lot.id=l.lot_id
      WHERE original.tenant_id=t.tenant_id AND original.transfer_id=t.id
        AND original.version=(SELECT max(version) FROM stock_transfer_events WHERE tenant_id=t.tenant_id AND transfer_id=t.id)
        AND ${firstClosingReceipt('original')} AND ${closingLotVersionMatches('original', 'lot.version')}
        AND NEW.lot_version=lot.version+1) AND (
    (NEW.line_number=0 AND NEW.location_id=t.destination_location_id AND NEW.from_kind='free'
      AND NEW.from_used=l.was_assembled AND NEW.to_kind IS NULL) OR
    (NEW.line_number=1 AND NEW.location_id=t.source_location_id AND NEW.from_kind IS NULL
      AND NEW.to_kind='transit' AND NEW.to_ref=t.id AND NEW.to_used=l.was_assembled)))))`);
const decrease = (row: string) => `json_type(${row}.input,'$.previousGoodUnits')='integer'
  AND json_type(${row}.input,'$.goodUnits')='integer'
  AND json_extract(${row}.input,'$.goodUnits')>=0
  AND json_extract(${row}.input,'$.previousGoodUnits')>json_extract(${row}.input,'$.goodUnits')`;
const transferChain = replace(trigger(componentEdit.sql, 'stock_transfer_event_chain'),
  "(NEW.action='receive' AND m.kind NOT IN('transfer_out','transfer_in','transfer_loss'))",
  `(NEW.action='receive' AND m.kind NOT IN('transfer_out','transfer_in','transfer_loss')
    AND NOT (m.kind='${kind}' AND coalesce((${decrease('NEW')}),0)))`);

export default { version: 52, name: 'stock_transfer_receipt_reversals', sql: `
  ${external.map(([, name]) => `DROP TRIGGER ${name};`).join('\n')}
  DROP TRIGGER stock_transfer_event_chain;
  ${table}
  INSERT INTO stock_movements_next SELECT * FROM stock_movements;
  DROP TABLE stock_movements;
  ALTER TABLE stock_movements_next RENAME TO stock_movements;
  ${ledgerIndexesAndGuards}
  ${bouquetIndex}
  ${stockTriggers.map(([sql, name]) => trigger(sql, name)).join('\n')}
  ${transferShape}
  ${transferChain}
  ${external.map(([sql, name]) => trigger(sql, name)).join('\n')}

  CREATE TRIGGER stock_transfer_receipt_reversal_complete BEFORE INSERT ON commands
  WHEN (EXISTS(SELECT 1 FROM stock_movements WHERE tenant_id=NEW.tenant_id AND command_id=NEW.command_id AND kind='${kind}')
    OR (NEW.type='stock.transfer.correct' AND NEW.outcome='applied' AND EXISTS(
      SELECT 1 FROM stock_transfer_events e WHERE e.tenant_id=NEW.tenant_id AND e.command_id=NEW.command_id AND ${decrease('e')})))
  AND NOT EXISTS(
    SELECT 1 FROM stock_transfer_events e JOIN stock_transfer_events original
      ON original.tenant_id=e.tenant_id AND original.transfer_id=e.transfer_id AND original.version=NEW.expected_version
    JOIN stock_transfer_lines l ON l.tenant_id=e.tenant_id AND l.transfer_id=e.transfer_id AND l.id=json_extract(e.input,'$.lineId')
    JOIN stock_movements debit ON debit.tenant_id=e.tenant_id AND debit.command_id=e.command_id AND debit.line_number=0
    JOIN stock_movements credit ON credit.tenant_id=e.tenant_id AND credit.command_id=e.command_id AND credit.line_number=1
    JOIN stock_lots lot ON lot.tenant_id=l.tenant_id AND lot.id=l.lot_id AND lot.version=debit.lot_version
    WHERE NEW.type='stock.transfer.correct' AND NEW.outcome='applied' AND e.tenant_id=NEW.tenant_id
      AND e.transfer_id=NEW.object_id AND e.command_id=NEW.command_id AND e.version=NEW.result_version
      AND e.version=original.version+1
      AND e.actor_id=NEW.actor_id AND e.command_location_id=NEW.location_id AND e.action='receive' AND ${decrease('e')}
      AND json_extract(e.input,'$.receiptVersion')=original.version AND ${firstClosingReceipt('original')}
      AND json_type(e.input,'$.lotVersion')='integer' AND ${closingLotVersionMatches('original', "json_extract(e.input,'$.lotVersion')")}
      AND EXISTS(SELECT 1 FROM json_each(original.input,'$.lines') p WHERE json_extract(p.value,'$.id')=l.id
        AND json_extract(p.value,'$.goodUnits')=json_extract(e.input,'$.previousGoodUnits'))
      AND debit.kind='${kind}' AND credit.kind='${kind}' AND debit.transfer_id=e.transfer_id AND credit.transfer_id=e.transfer_id
      AND debit.transfer_line_id=l.id AND credit.transfer_line_id=l.id AND debit.lot_version=credit.lot_version
      AND debit.lot_version=json_extract(e.input,'$.lotVersion')+1 AND debit.quantity=credit.quantity
      AND debit.quantity=json_extract(e.input,'$.previousGoodUnits')-json_extract(e.input,'$.goodUnits')
      AND (SELECT count(*) FROM stock_movements WHERE tenant_id=e.tenant_id AND command_id=e.command_id)=2)
  BEGIN SELECT RAISE(ABORT,'incomplete transfer receipt reversal'); END;
`} as const;
