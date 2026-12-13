import { randomUUID } from 'node:crypto';
import { command, quiet } from './access-fixture.mjs';
import { executeSessionCommand } from '../dist/access/sessions.js';
import { orderCommands } from '../dist/orders/store.js';

export const createOrder = (customerId = null, id = randomUUID()) => command('order.create', id, 0, { customerId });
export const cancelOrder = (id, version, reason = 'created_by_mistake', comment = '') =>
  command('order.cancel', id, version, { reason, comment, confirmCancel: true });
export const saveOrder = (db, session, input, point = 'store-1', definition = orderCommands[input.type]) =>
  executeSessionCommand(db, session, point, input, definition, quiet);

// SQLite v52/v53 predate chat draft lines (v64) and automatic delivery quotes (v77).
// Model empty reads only on this connection while seeding through current order commands.
export function withEmptyLegacyOrderInputs(db, populate) {
  db.exec(`CREATE TEMP VIEW order_draft_reference_lines AS
      SELECT NULL tenant_id,NULL location_id,NULL order_id,NULL line_id,NULL version WHERE 0;
    CREATE TEMP VIEW order_draft_reference_line_discards AS
      SELECT NULL tenant_id,NULL location_id,NULL order_id,NULL line_id WHERE 0;
    CREATE TEMP VIEW order_automatic_delivery_quotes AS
      SELECT NULL tenant_id,NULL location_id,NULL order_id,NULL calculation_id,NULL recipient_version,
        NULL origin_command_id,NULL binding_version,NULL buyer_version,NULL district_version WHERE 0;`);
  try {
    return populate();
  } finally {
    db.exec(`DROP VIEW temp.order_automatic_delivery_quotes;
      DROP VIEW temp.order_draft_reference_lines; DROP VIEW temp.order_draft_reference_line_discards`);
  }
}
