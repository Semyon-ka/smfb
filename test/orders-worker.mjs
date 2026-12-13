import { existsSync } from 'node:fs';
import { openDatabase } from '../src/database/open.mjs';
import { saveOrder } from './orders-fixture.mjs';
import { orderCommands } from '../dist/orders/store.js';
import {recipientCommands} from '../dist/orders/validation/recipient-store.js';
import {requirementsCommands} from '../dist/orders/validation/requirements-store.js';
import {pricingCommands} from '../dist/orders/pricing/applications.js';
import {finishCommands} from '../dist/orders/validation/finish.js';
import {customerCommands} from '../dist/customers/store.js';
import {customerCommands as orderCustomerCommands} from '../dist/orders/customer.js';

const [path, mode] = process.argv.slice(2), db = openDatabase(path);
function park(phase) {
  process.send({ phase }); const deadline = Date.now() + 15000;
  while (!existsSync(path + '.' + mode + '.release')) {
    if (Date.now() > deadline) throw new Error('ORDER_TEST_BARRIER_TIMEOUT');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
if (mode === 'audit_before_commit') {
  db.function('order_hold', () => { park(mode); return 0; });
  db.exec('CREATE TEMP TRIGGER order_audit_barrier AFTER INSERT ON main.command_audit BEGIN SELECT order_hold(); END');
}
let input;
process.send({ phase: 'ready' });
process.on('message', message => {
  const retry = message === 'retry'; if (!retry) input = message;
  db.pragma(`busy_timeout=${mode === 'contend' && !retry ? 0 : 5000}`);
  const original = ({...orderCommands,...recipientCommands,...requirementsCommands,...pricingCommands,...finishCommands,...customerCommands,...orderCustomerCommands})[input.command.type];
  const definition = { ...original, apply(...args) { original.apply(...args);
    if (mode === 'hold') park('holding'); if (mode === 'before_commit') park(mode); } };
  try {
    const result = saveOrder(db, input.sessionId, input.command, 'store-1', definition);
    if (mode === 'after_commit') park(mode);
    process.send({ phase: 'result', result });
  } catch (error) { process.send({ phase: 'result', error: error.code ?? 'TEST_FAILED' }); }
  if (mode !== 'contend' || retry) { db.close(); process.disconnect(); }
});
