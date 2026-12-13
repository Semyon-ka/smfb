import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { openDatabase } from '../src/database/open.mjs';
import { migrate, migrations, assertSchema } from '../dist/database/migrate.js';
import orderMigration from '../dist/orders/migration.js';
import { readOrder, readOrderHistory, listOrderDrafts, CANCEL_REASONS } from '../dist/orders/store.js';
import { withSessionAccess } from '../dist/access/policy.js';
import { bootstrapAdministrator } from '../dist/access/assignments.js';
import { setupAccess, assign, assignment, staffId, adminId, tenantId, otherTenant, command, quiet } from './access-fixture.mjs';
import { createCustomer, saveCustomer } from './customers-fixture.mjs';
import { createOrder, cancelOrder, saveOrder } from './orders-fixture.mjs';

function setup(t) {
  mkdirSync('.local/tests', { recursive: true });
  const path = join(mkdtempSync('.local/tests/orders-'), 'test.sqlite');
  const db = openDatabase(path, { initialize: true }), sessions = setupAccess(db);
  assertSchema(db);
  t.after(() => { if (db.open) db.close(); });
  return { db, sessions, path };
}
const fails = code => error => error.code === code;
const read = (db, session, id, point = 'store-1') => withSessionAccess(db, session, point, ctx => readOrder(db, ctx, id));
const history = (db, session, id, point = 'store-1') => withSessionAccess(db, session, point, ctx => readOrderHistory(db, ctx, id));
const list = (db, session, after = 0, point = 'store-1') => withSessionAccess(db, session, point, ctx => listOrderDrafts(db, ctx, after));
const counts = db => Object.fromEntries(['orders', 'order_numbers', 'order_events', 'commands', 'command_audit', 'outbox_jobs', 'stock_movements', 'money_facts']
  .map(table => [table, db.prepare(`SELECT count(*) n FROM ${table}`).get().n]));

test('registered migration18 is repeatable, preserves foundation and passes the strict app schema guard', t => {
  const { db } = setup(t);
  assert.deepEqual(migrations.map(migration => migration.version), Array.from({length: migrations.length}, (_, index) => index + 1)); assert.equal(migrations[17], orderMigration); assert.equal(orderMigration.version, 18);
  const ledger = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
  assert.deepEqual(migrate(db), []);
  assert.deepEqual(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all(), ledger);
  assertSchema(db);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
});

test('empty server draft survives reopen; resume/list are read-only and do not issue another number', t => {
  const { db, sessions, path } = setup(t), input = createOrder(), result = saveOrder(db, sessions.admin, input);
  assert.equal(result.outcome, 'applied'); assert.equal(result.version, 1);
  assert.equal(result.data.number, 1); assert.equal(result.data.stage, 'draft'); assert.equal(result.data.customerId, null);
  assert.equal(result.data.createdBy, adminId); assert.match(result.data.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  const before = counts(db), reopened = openDatabase(path); t.after(() => reopened.close());
  for (let index = 0; index < 3; index++) assert.deepEqual(read(reopened, sessions.admin, result.objectId), { version: 1, data: result.data });
  assert.equal(list(reopened, sessions.admin).orders[0].number, 1);
  assert.deepEqual(counts(reopened), before);
  assert.deepEqual(history(reopened, sessions.admin, result.objectId).events, [{ version: 1, commandId: input.commandId,
    kind: 'created', actorId: adminId, occurredAt: result.data.createdAt, reason: null, comment: null }]);
});

test('double tap and lost-response retry reuse one server order, counter, durable receipt and audit', t => {
  const { db, sessions, path } = setup(t), input = createOrder(), result = saveOrder(db, sessions.admin, input);
  const before = counts(db);
  assert.deepEqual(saveOrder(db, sessions.admin, input), result);
  const reopened = openDatabase(path); t.after(() => reopened.close());
  assert.deepEqual(saveOrder(reopened, sessions.admin, input), result); assert.deepEqual(counts(db), before);
  assert.equal(db.prepare('SELECT last_number FROM order_numbers WHERE tenant_id=?').get(tenantId).last_number, 1);
  const duplicateId = saveOrder(db, sessions.admin, createOrder(null, result.objectId));
  assert.equal(duplicateId.outcome, 'version_conflict'); assert.equal(duplicateId.data.number, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM order_events').get().n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM command_audit WHERE type='order.create'").get().n, 1);
});

test('two separate orders of one selected customer remain independent; cancel is not delete, refund or stock movement', t => {
  const { db, sessions } = setup(t), customer = saveCustomer(db, sessions.admin, createCustomer());
  const a = saveOrder(db, sessions.admin, createOrder(customer.objectId)), b = saveOrder(db, sessions.admin, createOrder(customer.objectId));
  assert.notEqual(a.objectId, b.objectId); assert.equal(a.data.number, 1); assert.equal(b.data.number, 2);
  const otherBefore = read(db, sessions.admin, b.objectId), effectsBefore = counts(db), customerBefore = db.prepare('SELECT * FROM customers').all();
  const input = cancelOrder(a.objectId, 1), cancelled = saveOrder(db, sessions.admin, input);
  assert.equal(cancelled.data.stage, 'cancelled'); assert.equal(cancelled.version, 2);
  assert.equal(cancelled.data.number, 1); assert.equal(cancelled.data.cancelledBy, adminId);
  assert.equal(cancelled.data.cancelReason, 'created_by_mistake'); assert.equal(cancelled.data.cancelComment, '');
  assert.deepEqual(saveOrder(db, sessions.admin, input), cancelled);
  assert.deepEqual(read(db, sessions.admin, b.objectId), otherBefore); assert.deepEqual(db.prepare('SELECT * FROM customers').all(), customerBefore);
  assert.deepEqual(list(db, sessions.admin).orders.map(order => order.id), [b.objectId]);
  const events = history(db, sessions.admin, a.objectId).events;
  assert.equal(events.length, 2); assert.equal(events[1].commandId, input.commandId);
  assert.equal(events[1].reason, 'created_by_mistake'); assert.equal(events[1].occurredAt, cancelled.data.cancelledAt);
  assert.equal(db.prepare('SELECT reason FROM command_audit WHERE command_id=?').get(input.commandId).reason, 'Создан по ошибке');
  for (const table of ['orders', 'outbox_jobs', 'stock_movements', 'money_facts']) assert.equal(counts(db)[table], effectsBefore[table]);
  assert.equal(saveOrder(db, sessions.admin, createOrder(customer.objectId)).data.number, 3);
});

test('cancel requires explicit confirmation and approved reason; other requires a bounded nonempty comment', t => {
  const { db, sessions } = setup(t), first = saveOrder(db, sessions.admin, createOrder()), before = counts(db);
  for (const payload of [{ reason: '', comment: '', confirmCancel: true }, { reason: 'deleted', comment: '', confirmCancel: true },
    { reason: 'constructor', comment: '', confirmCancel: true }, { reason: 'other', comment: '', confirmCancel: true },
    { reason: 'other', comment: '  ', confirmCancel: true }, { reason: 'other', comment: 'x\u0000', confirmCancel: true },
    { reason: 'other', comment: 'x'.repeat(901), confirmCancel: true }, { reason: 'created_by_mistake', comment: '', confirmCancel: false },
    { reason: 'created_by_mistake', comment: '', confirmCancel: true, refund: true }])
    assert.throws(() => saveOrder(db, sessions.admin, command('order.cancel', first.objectId, 1, payload)), fails('VALIDATION_ERROR'));
  assert.deepEqual(counts(db), before);
  for (const reason of Object.keys(CANCEL_REASONS)) {
    const order = saveOrder(db, sessions.admin, createOrder());
    assert.equal(saveOrder(db, sessions.admin, cancelOrder(order.objectId, 1, reason, reason === 'other' ? 'Учебная причина' : '')).data.cancelReason, reason);
  }
  assert.equal(read(db, sessions.admin, first.objectId).data.stage, 'draft');
});

test('strict create rejects forged number/state/recipient, wrong versions and a reused key with another meaning', t => {
  const { db, sessions } = setup(t), before = counts(db);
  for (const payload of [{}, { customerId: 'not-uuid' }, { customerId: null, number: 7 }, { customerId: null, stage: 'agreed' },
    { customerId: null, recipient: { name: 'Учебный получатель' } }, { customerId: null, tenantId: otherTenant }])
    assert.throws(() => saveOrder(db, sessions.admin, command('order.create', randomUUID(), 0, payload)), fails('VALIDATION_ERROR'));
  assert.throws(() => saveOrder(db, sessions.admin, { ...createOrder(), expectedVersion: 1 }), fails('NOT_FOUND'));
  assert.deepEqual(counts(db), before); // No response/no effect means no server number was issued.
  const input = createOrder(), first = saveOrder(db, sessions.admin, input), customer = saveCustomer(db, sessions.admin, createCustomer());
  assert.throws(() => saveOrder(db, sessions.admin, { ...input, payload: { customerId: customer.objectId } }), fails('IDEMPOTENCY_MISMATCH'));
  assert.deepEqual(saveOrder(db, sessions.admin, input), first);
});

test('old receipt after cancellation is historical only; stale/new cancellation never revives or duplicates the order', t => {
  const { db, sessions } = setup(t), input = createOrder(), first = saveOrder(db, sessions.admin, input);
  const cancelled = saveOrder(db, sessions.admin, cancelOrder(first.objectId, 1));
  assert.deepEqual(saveOrder(db, sessions.admin, input), first);
  assert.deepEqual(read(db, sessions.admin, first.objectId), { version: 2, data: cancelled.data });
  const staleInput = cancelOrder(first.objectId, 1, 'customer_changed_mind'), stale = saveOrder(db, sessions.admin, staleInput);
  assert.equal(stale.outcome, 'version_conflict'); assert.equal(stale.version, 2); assert.deepEqual(stale.data, cancelled.data);
  assert.deepEqual(saveOrder(db, sessions.admin, staleInput), stale);
  assert.throws(() => saveOrder(db, sessions.admin, cancelOrder(first.objectId, 2)), fails('VALIDATION_ERROR'));
  assert.equal(history(db, sessions.admin, first.objectId).events.length, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM command_audit WHERE type='order.cancel'").get().n, 1);
});

test('live action permissions are separate; revocation prevents replay but read-only resume remains allowed', t => {
  const { db, sessions } = setup(t), a = assign(db, sessions.admin, assignment(staffId)), input = createOrder();
  const order = saveOrder(db, sessions.staff, input);
  assign(db, sessions.admin, assignment(staffId, 'florist', [], ['orders.write']), a.objectId, 1);
  assert.equal(read(db, sessions.staff, order.objectId).data.stage, 'draft');
  assert.throws(() => saveOrder(db, sessions.staff, input), fails('FORBIDDEN'));
  const cancelled = saveOrder(db, sessions.staff, cancelOrder(order.objectId, 1));
  assert.equal(cancelled.data.cancelledBy, staffId);
  assign(db, sessions.admin, assignment(staffId, 'florist', [], ['orders.cancel']), a.objectId, 2);
  assert.throws(() => saveOrder(db, sessions.staff, cancelOrder(order.objectId, 2)), fails('FORBIDDEN'));
  assign(db, sessions.admin, assignment(staffId, 'florist', [], ['section.orders']), a.objectId, 3);
  for (const fn of [read, history]) assert.throws(() => fn(db, sessions.staff, order.objectId), fails('FORBIDDEN'));
  assert.throws(() => list(db, sessions.staff), fails('FORBIDDEN'));
});

test('tenant, location, customer and original command actor cannot be forged, including resume/history/replay', t => {
  const { db, sessions } = setup(t); assign(db, sessions.admin, assignment(staffId));
  bootstrapAdministrator(db, { tenantId, actorId: adminId, locationId: 'store-2' }, 'Synthetic second point', quiet);
  bootstrapAdministrator(db, { tenantId: otherTenant, actorId: staffId, locationId: 'store-1' }, 'Synthetic other tenant', quiet);
  const customer = saveCustomer(db, sessions.admin, createCustomer()), input = createOrder(customer.objectId), first = saveOrder(db, sessions.admin, input);
  for (const [session, point] of [[sessions.admin, 'store-2'], [sessions.other, 'store-1']]) {
    for (const fn of [read, history]) assert.throws(() => fn(db, session, first.objectId, point), fails('FORBIDDEN'));
    assert.deepEqual(list(db, session, 0, point).orders, []);
    assert.throws(() => saveOrder(db, session, createOrder(customer.objectId), point), fails('FORBIDDEN'));
    assert.throws(() => saveOrder(db, session, input, point), fails('FORBIDDEN'));
  }
  assert.throws(() => saveOrder(db, sessions.staff, input), fails('FORBIDDEN'));
  assert.throws(() => saveOrder(db, sessions.admin, createOrder(randomUUID())), fails('FORBIDDEN'));
  assert.equal(counts(db).orders, 1);
  assert.equal(saveOrder(db, sessions.other, createOrder()).data.number, 1);
  assert.equal(saveOrder(db, sessions.admin, createOrder(), 'store-2').data.number, 2); // Tenant-wide, independent of point.
});

test('disabled account or expired session cannot resume/create/cancel/replay; authored history survives', t => {
  const { db, sessions } = setup(t); assign(db, sessions.admin, assignment(staffId));
  const input = createOrder(), order = saveOrder(db, sessions.staff, input);
  db.prepare('UPDATE staff_accounts SET disabled=1 WHERE tenant_id=? AND id=?').run(tenantId, staffId);
  for (const action of [() => read(db, sessions.staff, order.objectId), () => saveOrder(db, sessions.staff, input),
    () => saveOrder(db, sessions.staff, cancelOrder(order.objectId, 1))]) assert.throws(action, fails('AUTHENTICATION_REQUIRED'));
  assert.equal(history(db, sessions.admin, order.objectId).events[0].actorId, staffId);
  db.prepare('UPDATE staff_sessions SET issued_at=1,expires_at=2 WHERE account_id=?').run(adminId);
  assert.throws(() => read(db, sessions.admin, order.objectId), fails('AUTHENTICATION_REQUIRED'));
});

test('numbered orders, counter, creation identity and event history cannot be deleted or replaced', t => {
  const { db, sessions } = setup(t), input = createOrder(), order = saveOrder(db, sessions.admin, input);
  for (const table of ['orders', 'order_numbers', 'order_events']) assert.throws(() => db.exec(`DELETE FROM ${table}`), /retained|immutable/);
  assert.throws(() => db.prepare('UPDATE orders SET number=10 WHERE id=?').run(order.objectId), /immutable/);
  assert.throws(() => db.prepare('UPDATE order_numbers SET last_number=0 WHERE tenant_id=?').run(tenantId), /monotonic/);
  assert.throws(() => db.exec('UPDATE order_events SET actor_id=actor_id'), /immutable/);
  assert.throws(() => db.exec('INSERT OR REPLACE INTO orders SELECT * FROM orders'), /immutable/);
  assert.throws(() => db.exec('INSERT OR REPLACE INTO order_numbers SELECT * FROM order_numbers'), /immutable/);
  assert.throws(() => db.exec('INSERT OR REPLACE INTO order_events SELECT * FROM order_events'), /immutable/);
  assert.throws(() => db.prepare("UPDATE orders SET stage='cancelled',cancelled_by=?,cancelled_at='2026-10-08T00:00:00.000Z',cancel_reason=NULL,cancel_comment='' WHERE id=?")
    .run(adminId, order.objectId), /CHECK/);
  assert.deepEqual(read(db, sessions.admin, order.objectId), { version: 1, data: order.data });
});

test('draft listing is bounded, stable and validates its cursor; cancellation does not renumber later drafts', t => {
  const { db, sessions } = setup(t);
  for (let index = 0; index < 52; index++) saveOrder(db, sessions.admin, createOrder());
  const first = list(db, sessions.admin); assert.equal(first.orders.length, 50); assert.equal(first.hasMore, true);
  const second = list(db, sessions.admin, first.orders.at(-1).number);
  assert.deepEqual(second.orders.map(order => order.number), [51, 52]); assert.equal(second.hasMore, false);
  for (const after of [-1, NaN, Infinity, 0.1, '0']) assert.throws(() => list(db, sessions.admin, after), fails('VALIDATION_ERROR'));
  saveOrder(db, sessions.admin, cancelOrder(first.orders[0].id, 1));
  assert.equal(list(db, sessions.admin).orders[0].number, 2);
});

test('failed receipt/audit insertion rolls back order, event and number allocation without false saved result', t => {
  const { db, sessions } = setup(t), before = counts(db), input = createOrder();
  db.exec("CREATE TEMP TRIGGER fail_order_audit BEFORE INSERT ON command_audit WHEN NEW.type='order.create' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END");
  assert.throws(() => saveOrder(db, sessions.admin, input), fails('INTERNAL_ERROR'));
  assert.deepEqual(counts(db), before);
  db.exec('DROP TRIGGER fail_order_audit');
  const first = saveOrder(db, sessions.admin, input); assert.equal(first.data.number, 1);
  const cancel = cancelOrder(first.objectId, 1), preCancel = counts(db);
  db.exec("CREATE TEMP TRIGGER fail_order_receipt BEFORE INSERT ON commands WHEN NEW.type='order.cancel' BEGIN SELECT RAISE(ABORT,'synthetic receipt failure'); END");
  assert.throws(() => saveOrder(db, sessions.admin, cancel), fails('INTERNAL_ERROR'));
  assert.deepEqual(counts(db), preCancel); assert.equal(read(db, sessions.admin, first.objectId).data.stage, 'draft');
  db.exec('DROP TRIGGER fail_order_receipt');
  assert.equal(saveOrder(db, sessions.admin, cancel).data.stage, 'cancelled');
});

function child(t, path, mode) {
  const worker = fork(new URL('./orders-worker.mjs', import.meta.url), [path, mode], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const exited = once(worker, 'exit'), messages = []; let wake = () => {}, stderr = '';
  worker.stderr.on('data', value => stderr += value);
  worker.on('message', value => { messages.push(value); wake(); });
  t.after(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL'); await exited; });
  return { worker, exited, wait(phase) { return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Missing order worker phase ' + phase + ' ' + stderr)), 12000);
    wake = () => { const index = messages.findIndex(message => message.phase === phase); if (index < 0) return;
      clearTimeout(timer); resolve(messages.splice(index, 1)[0]); }; wake();
  }); } };
}

for (const mode of ['same-command', 'same-object', 'new-order']) test(`independent writers ${mode}: no duplicate or reused committed number`, { timeout: 25000 }, async t => {
  const { db, sessions, path } = setup(t), first = createOrder(), writer = child(t, path, 'hold'), contender = child(t, path, 'contend');
  await Promise.all([writer.wait('ready'), contender.wait('ready')]);
  writer.worker.send({ sessionId: sessions.admin, command: first }); await writer.wait('holding');
  const second = mode === 'same-command' ? first : createOrder(null, mode === 'same-object' ? first.objectId : randomUUID());
  contender.worker.send({ sessionId: sessions.admin, command: second }); assert.equal((await contender.wait('result')).error, 'TEMPORARILY_BUSY');
  writeFileSync(path + '.hold.release', 'synthetic barrier'); const applied = (await writer.wait('result')).result; await writer.exited;
  contender.worker.send('retry'); const result = (await contender.wait('result')).result; await contender.exited;
  assert.equal(result.outcome, mode === 'same-object' ? 'version_conflict' : 'applied');
  if (mode === 'same-command') assert.deepEqual(result, applied);
  assert.equal(result.data.number, mode === 'new-order' ? 2 : 1);
  for (const table of ['orders', 'order_events']) assert.equal(counts(db)[table], mode === 'new-order' ? 2 : 1);
  assert.equal(db.prepare('SELECT last_number FROM order_numbers WHERE tenant_id=?').get(tenantId).last_number, mode === 'new-order' ? 2 : 1);
});

test('concurrent cancellations of one version keep one reason and one event, with explicit conflict for the loser', { timeout: 25000 }, async t => {
  const { db, sessions, path } = setup(t), order = saveOrder(db, sessions.admin, createOrder()), writer = child(t, path, 'hold'), contender = child(t, path, 'contend');
  await Promise.all([writer.wait('ready'), contender.wait('ready')]);
  const winner = cancelOrder(order.objectId, 1, 'created_by_mistake'), loser = cancelOrder(order.objectId, 1, 'customer_changed_mind');
  writer.worker.send({ sessionId: sessions.admin, command: winner }); await writer.wait('holding');
  contender.worker.send({ sessionId: sessions.admin, command: loser }); assert.equal((await contender.wait('result')).error, 'TEMPORARILY_BUSY');
  writeFileSync(path + '.hold.release', 'synthetic barrier'); await writer.wait('result'); await writer.exited;
  contender.worker.send('retry'); const result = (await contender.wait('result')).result; await contender.exited;
  assert.equal(result.outcome, 'version_conflict'); assert.equal(result.data.cancelReason, 'created_by_mistake');
  assert.equal(history(db, sessions.admin, order.objectId).events.length, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM command_audit WHERE type='order.cancel'").get().n, 1);
});

for (const phase of ['before_commit', 'audit_before_commit', 'after_commit']) for (const action of ['create', 'cancel'])
  test(`killed ${action} writer ${phase}: order/counter/event/receipt/audit are atomic`, { timeout: 25000 }, async t => {
    const { db, sessions, path } = setup(t), first = action === 'cancel' ? saveOrder(db, sessions.admin, createOrder()) : null;
    const input = first ? cancelOrder(first.objectId, 1) : createOrder(), writer = child(t, path, phase);
    await writer.wait('ready'); writer.worker.send({ sessionId: sessions.admin, command: input }); await writer.wait(phase);
    writer.worker.kill('SIGKILL'); await writer.exited;
    const reopened = openDatabase(path); t.after(() => reopened.close());
    const committed = phase === 'after_commit';
    for (const table of ['commands', 'command_audit', 'order_events'])
      assert.equal(reopened.prepare(`SELECT count(*) n FROM ${table} WHERE command_id=?`).get(input.commandId).n, Number(committed));
    assert.equal(counts(reopened).orders, first || committed ? 1 : 0);
    if (first) assert.equal(read(reopened, sessions.admin, first.objectId).data.stage, committed ? 'cancelled' : 'draft');
    else assert.equal(reopened.prepare('SELECT last_number FROM order_numbers WHERE tenant_id=?').get(tenantId)?.last_number ?? 0, committed ? 1 : 0);
    const result = saveOrder(reopened, sessions.admin, input);
    assert.equal(result.outcome, 'applied'); assert.equal(result.data.number, 1);
    assert.equal(result.data.stage, first ? 'cancelled' : 'draft');
    assert.equal(db.prepare('SELECT last_number FROM order_numbers WHERE tenant_id=?').get(tenantId).last_number, 1);
    assert.equal(reopened.pragma('integrity_check', { simple: true }), 'ok'); assert.deepEqual(reopened.pragma('foreign_key_check'), []);
  });
