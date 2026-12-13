import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { Signer } from '@fastify/cookie';
import { openDatabase } from '../src/database/open.mjs';
import { setupAccess, assign, assignment, staffId, adminId, tenantId, otherTenant, command, quiet } from './access-fixture.mjs';
import { bootstrapAdministrator } from '../dist/access/assignments.js';
import { withSessionAccess } from '../dist/access/policy.js';
import { transaction } from '../dist/database/transaction.js';
import { buildApi } from '../dist/app/api.js';
import { migrate, migrations, assertSchema } from '../dist/database/migrate.js';
import { profile, createCustomer, updateCustomer, saveCustomer, telegramFixture } from './customers-fixture.mjs';
import { readCustomer, searchCustomers, customerContact, customerCommands } from '../dist/customers/store.js';
import { recordTelegramConnection, recordTelegramDialog } from '../dist/customers/telegram.js';

function setup(t) {
  mkdirSync('.local/tests', { recursive: true });
  const path = join(mkdtempSync('.local/tests/customers-'), 'test.sqlite');
  const db = openDatabase(path, { initialize: true }), sessions = setupAccess(db);
  t.after(() => { if (db.open) db.close(); });
  return { db, sessions, path };
}
const fails = code => error => error.code === code;
const read = (db, session, id, point = 'store-1') => withSessionAccess(db, session, point, ctx => readCustomer(db, ctx, id));
const search = (db, session, kind, query, point = 'store-1') => withSessionAccess(db, session, point, ctx => searchCustomers(db, ctx, { kind, query }));
const contact = (db, session, id) => withSessionAccess(db, session, 'store-1', ctx => customerContact(db, ctx, id));
const link = (id, version, dialogId) => command('customer.telegram.link', id, version, { dialogId, confirmLink: true });

test('name/phone matches only suggest customers; late phone explicitly updates one profile without altering receipts', t => {
  const { db, sessions, path } = setup(t), input = createCustomer(profile({ phones: ['+7 (000) 000-01-01'] }));
  const first = saveCustomer(db, sessions.admin, input), second = saveCustomer(db, sessions.admin, createCustomer(profile({ phones: ['+70000000101'] })));
  assert.notEqual(first.objectId, second.objectId);
  assert.deepEqual(first.data.phones, ['+70000000101']);
  assert.equal(search(db, sessions.admin, 'phone', '+7 (000) 000-01-01').customers.length, 2);
  assert.equal(search(db, sessions.admin, 'name', 'ТЕСТОВЫЙ').customers.length, 2);
  const receiptBefore = db.prepare('SELECT result_data FROM commands WHERE command_id=?').get(input.commandId).result_data;
  const updated = updateCustomer(first.objectId, 1, profile({ phones: ['+70000000101', '+70000000102'], note: 'Внутренняя тестовая заметка' }));
  assert.equal(saveCustomer(db, sessions.admin, updated).version, 2);
  assert.deepEqual(read(db, sessions.admin, second.objectId).data.phones, ['+70000000101']);
  assert.equal(db.prepare('SELECT result_data FROM commands WHERE command_id=?').get(input.commandId).result_data, receiptBefore);
  const reopened = openDatabase(path); t.after(() => reopened.close());
  assert.deepEqual(saveCustomer(reopened, sessions.admin, input), first);
  assert.deepEqual(saveCustomer(reopened, sessions.admin, updated), saveCustomer(db, sessions.admin, updated));
  const stale = saveCustomer(db, sessions.admin, updateCustomer(first.objectId, 1, profile()));
  assert.equal(stale.outcome, 'version_conflict'); assert.equal(stale.version, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM customers').get().n, 2);
  // No order/recipient/consent/message is created by this customer-only foundation.
  assert.equal(db.prepare('SELECT count(*) n FROM outbox_jobs').get().n, 0);
});

test('strict customer schema rejects invented Telegram/recipient fields and requires explicit profile confirmation', t => {
  const { db, sessions } = setup(t);
  for (const value of [profile({ firstName: '' }), profile({ firstName: 'x\u0000' }), profile({ phones: ['@somebody'] }),
    profile({ phones: ['123456789'] }), profile({ phones: ['+0000000'] }), profile({ phones: ['+70000000101', '+7 (000) 000-01-01'] }),
    profile({ phones: ['+1'.repeat(100)] }), profile({ note: 'x'.repeat(4001) }), profile({ username: 'fake' }),
    profile({ available: true }), profile({ recipient: true }), profile({ consent: true }), profile({ phones: null })]) {
    assert.throws(() => saveCustomer(db, sessions.admin, createCustomer(value)), fails('VALIDATION_ERROR'));
  }
  const input = createCustomer(); saveCustomer(db, sessions.admin, input);
  for (const confirmProfileChange of [false, null, 'true']) assert.throws(() => saveCustomer(db, sessions.admin,
    command('customer.update', input.objectId, 1, { profile: profile(), confirmProfileChange })), fails('VALIDATION_ERROR'));
  assert.throws(() => saveCustomer(db, sessions.admin, { ...createCustomer(), tenantId: otherTenant }), fails('VALIDATION_ERROR'));
  assert.equal(read(db, sessions.admin, input.objectId).version, 1);
});

test('bounded literal Unicode search has no auto-selection, private note search, wildcards or unlimited listing', t => {
  const { db, sessions } = setup(t);
  for (let index = 0; index < 22; index++) saveCustomer(db, sessions.admin, createCustomer(profile({ lastName: 'Учебный', note: 'секретнаязаметка' })));
  const result = search(db, sessions.admin, 'name', 'учЕбный');
  assert.equal(result.customers.length, 20); assert.equal(result.hasMore, true);
  assert.deepEqual(search(db, sessions.admin, 'name', 'учЕбный'), result);
  assert.equal(search(db, sessions.admin, 'name', 'секретнаязаметка').customers.length, 0);
  assert.equal(search(db, sessions.admin, 'name', '%_').customers.length, 0);
  assert.equal(JSON.stringify(result).includes('note'), false);
  assert.deepEqual(search(db, sessions.admin, 'name', 'x'), { customers: [], hasMore: false });
  for (const query of ['', 'x'.repeat(201)]) assert.throws(() => search(db, sessions.admin, 'name', query), fails('VALIDATION_ERROR'));
});

test('customer action and field visibility use live permissions, tenant and point, including replay', t => {
  const { db, sessions } = setup(t), a = assign(db, sessions.admin, assignment(staffId));
  bootstrapAdministrator(db, { tenantId, actorId: adminId, locationId: 'store-2' }, 'Synthetic second point', quiet);
  bootstrapAdministrator(db, { tenantId: otherTenant, actorId: staffId, locationId: 'store-1' }, 'Synthetic other tenant', quiet);
  const input = createCustomer(), own = saveCustomer(db, sessions.staff, input);
  assert.throws(() => read(db, sessions.admin, own.objectId, 'store-2'), fails('FORBIDDEN'));
  assert.throws(() => read(db, sessions.other, own.objectId), fails('FORBIDDEN'));
  assert.equal(search(db, sessions.admin, 'name', 'Тестовый', 'store-2').customers.length, 0);
  assert.equal(search(db, sessions.other, 'name', 'Тестовый').customers.length, 0);
  assign(db, sessions.admin, assignment(staffId, 'florist', [], ['orders.write']), a.objectId, 1);
  assert.equal(read(db, sessions.staff, own.objectId).version, 1);
  assert.throws(() => saveCustomer(db, sessions.staff, input), fails('FORBIDDEN'));
  assign(db, sessions.admin, assignment(staffId, 'florist', [], ['section.orders']), a.objectId, 2);
  assert.throws(() => read(db, sessions.staff, own.objectId), fails('FORBIDDEN'));
  assert.throws(() => search(db, sessions.staff, 'name', 'Тестовый'), fails('FORBIDDEN'));
});

test('only server-observed scoped identity may be linked; username/phone never establishes identity', t => {
  const { db, sessions } = setup(t), first = saveCustomer(db, sessions.admin, createCustomer());
  const source = telegramFixture(db), foreign = telegramFixture(db, { point: 'store-2' }), other = telegramFixture(db, { tenant: otherTenant });
  assert.deepEqual(contact(db, sessions.admin, first.objectId), { usable: false, phoneMissing: true, telegramDialogIds: [] });
  for (const id of [randomUUID(), foreign.dialog.id, other.dialog.id]) assert.throws(() => saveCustomer(db, sessions.admin, link(first.objectId, 1, id)), fails('FORBIDDEN'));
  assert.throws(() => saveCustomer(db, sessions.admin, command('customer.telegram.link', first.objectId, 1,
    { dialogId: source.dialog.id, confirmLink: true, peerId: 'forged', available: true, phone: '+70000000999' })), fails('VALIDATION_ERROR'));
  const linked = saveCustomer(db, sessions.admin, link(first.objectId, 1, source.dialog.id));
  assert.equal(linked.version, 2);
  assert.deepEqual(contact(db, sessions.admin, first.objectId), { usable: true, phoneMissing: true, telegramDialogIds: [source.dialog.id] });
  assert.deepEqual(read(db, sessions.admin, first.objectId).data.phones, []);
  assert.equal(search(db, sessions.admin, 'telegram', source.dialog.id).customers[0].id, first.objectId);
  transaction(db, () => recordTelegramDialog(db, source.scope, { ...source.dialog, username: 'renamed_person' }));
  assert.equal(read(db, sessions.admin, first.objectId).data.telegram[0].username, 'renamed_person');
  assert.equal(read(db, sessions.admin, first.objectId).version, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_dialogs WHERE tenant_id=? AND location_id=?').get(tenantId, 'store-1').n, 1);
});

test('availability and chat rights are rechecked live; contact results never send a request or invent a phone', t => {
  const { db, sessions } = setup(t), a = assign(db, sessions.admin, assignment(staffId));
  const source = telegramFixture(db), first = saveCustomer(db, sessions.staff, createCustomer());
  const input = link(first.objectId, 1, source.dialog.id); saveCustomer(db, sessions.staff, input);
  transaction(db, () => recordTelegramConnection(db, source.scope, { ...source.connection, available: false }));
  assert.equal(contact(db, sessions.staff, first.objectId).usable, false);
  assert.equal(saveCustomer(db, sessions.staff, input).data.telegram[0].available, false);
  transaction(db, () => { recordTelegramConnection(db, source.scope, source.connection); recordTelegramDialog(db, source.scope, { ...source.dialog, available: false }); });
  assert.equal(contact(db, sessions.staff, first.objectId).usable, false);
  transaction(db, () => recordTelegramDialog(db, source.scope, source.dialog));
  assert.equal(contact(db, sessions.staff, first.objectId).usable, true);
  assign(db, sessions.admin, assignment(staffId, 'florist', [], ['chat.read']), a.objectId, 1);
  assert.deepEqual(read(db, sessions.staff, first.objectId).data.telegram, []);
  assert.equal(contact(db, sessions.staff, first.objectId).usable, false);
  assert.throws(() => saveCustomer(db, sessions.staff, input), fails('FORBIDDEN'));
  assert.throws(() => search(db, sessions.staff, 'telegram', source.dialog.id), fails('FORBIDDEN'));
  saveCustomer(db, sessions.staff, updateCustomer(first.objectId, 2, profile({ phones: ['+70000000101'] })));
  assert.equal(contact(db, sessions.staff, first.objectId).usable, true);
  assert.equal(db.prepare('SELECT count(*) n FROM outbox_jobs').get().n, 0);
});

test('one dialog cannot silently move between customers; several explicitly linked contacts and connections are supported', t => {
  const { db, sessions } = setup(t), source = telegramFixture(db), secondSource = telegramFixture(db);
  const one = saveCustomer(db, sessions.admin, createCustomer()), two = saveCustomer(db, sessions.admin, createCustomer());
  saveCustomer(db, sessions.admin, link(one.objectId, 1, source.dialog.id));
  assert.throws(() => saveCustomer(db, sessions.admin, link(two.objectId, 1, source.dialog.id)), fails('VALIDATION_ERROR'));
  saveCustomer(db, sessions.admin, link(one.objectId, 2, secondSource.dialog.id));
  assert.equal(read(db, sessions.admin, one.objectId).data.telegram.length, 2);
  const unlink = command('customer.telegram.unlink', one.objectId, 3, { dialogId: source.dialog.id, confirmUnlink: true });
  saveCustomer(db, sessions.admin, unlink);
  assert.equal(read(db, sessions.admin, one.objectId).data.telegram.length, 1);
  assert.equal(saveCustomer(db, sessions.admin, link(two.objectId, 1, source.dialog.id)).outcome, 'applied');
  assert.equal(db.prepare('SELECT count(*) n FROM customers').get().n, 2);
  assert.throws(() => transaction(db, () => recordTelegramDialog(db, source.scope, { ...source.dialog, peerId: 'replacement-person' })), fails('VALIDATION_ERROR'));
  assert.throws(() => recordTelegramConnection(db, source.scope, source.connection), fails('INTERNAL_ERROR'));
});

test('customer HTTP enforces Origin/live session/schema and conflict; no public observed-identity writer exists', async t => {
  const { db, sessions } = setup(t), secret = randomBytes(32).toString('hex'), origin = 'http://127.0.0.1:4397';
  const api = buildApi(db, { tenantId, locationId: 'store-1' }, () => {}, { origin, secret, localHttp: true });
  t.after(() => api.close());
  const headers = { origin, cookie: 'cm-local-session='+encodeURIComponent(new Signer(secret).sign(sessions.admin)) };
  const input = createCustomer();
  assert.equal((await api.inject({ method: 'POST', url: '/customers/commands', headers: { origin }, payload: input })).statusCode, 401);
  assert.equal((await api.inject({ method: 'POST', url: '/customers/commands', headers: { ...headers, origin: 'https://invalid.test' }, payload: input })).statusCode, 403);
  const saved = await api.inject({ method: 'POST', url: '/customers/commands', headers, payload: input });
  assert.equal(saved.statusCode, 200);
  const edited = updateCustomer(input.objectId, 1, profile({ lastName: 'Новая' }));
  assert.equal((await api.inject({ method: 'POST', url: '/customers/commands', headers, payload: edited })).statusCode, 200);
  const conflict = await api.inject({ method: 'POST', url: '/customers/commands', headers, payload: updateCustomer(input.objectId, 1, profile()) });
  assert.equal(conflict.statusCode, 409); assert.equal(conflict.json().outcome, 'version_conflict');
  const found = await api.inject({ method: 'POST', url: '/customers/search', headers, payload: { kind: 'name', query: 'новая' } });
  assert.equal(found.json().customers.length, 1); assert.equal(found.headers['cache-control'], 'no-store');
  assert.equal((await api.inject({ method: 'GET', url: '/customers/'+input.objectId, headers })).json().version, 2);
  assert.equal((await api.inject({ method: 'POST', url: '/customers/commands', headers, payload: { ...input, type: 'telegram.observe' } })).statusCode, 400);
  assert.equal((await api.inject({ method: 'POST', url: '/customers/telegram-observations', headers, payload: {} })).statusCode, 404);
});

test('customer contact HTTP isolates organizations and points and projects live chat access without writes', async t => {
  const { db, sessions } = setup(t);
  const staff = assign(db, sessions.admin, assignment(staffId));
  bootstrapAdministrator(db, { tenantId, actorId: adminId, locationId: 'store-2' }, 'Synthetic second point', quiet);
  bootstrapAdministrator(db, { tenantId: otherTenant, actorId: staffId, locationId: 'store-1' }, 'Synthetic other tenant', quiet);
  const own = saveCustomer(db, sessions.admin, createCustomer(profile({ note: 'Synthetic private note' })));
  const foreign = saveCustomer(db, sessions.other, createCustomer(profile({ phones: ['+70000000102'] })));
  const secondPoint = saveCustomer(db, sessions.admin, createCustomer(profile({ phones: ['+70000000103'] })), 'store-2');
  const { dialog } = telegramFixture(db);
  saveCustomer(db, sessions.admin, link(own.objectId, own.version, dialog.id));

  const secret = randomBytes(32).toString('hex'), origin = 'http://127.0.0.1:4397';
  const api = buildApi(db, { tenantId, locationId: 'store-1' }, () => {}, { origin, secret, localHttp: true });
  t.after(() => api.close());
  const signer = new Signer(secret);
  const changes = () => db.prepare('SELECT total_changes() AS count').get().count;
  const outbox = () => db.prepare('SELECT count(*) AS count FROM outbox_jobs').get().count;
  const check = async (id, session, statusCode, body) => {
    const before = changes(), jobs = outbox();
    const headers = session ? { cookie: 'cm-local-session=' + encodeURIComponent(signer.sign(session)) } : {};
    const result = await api.inject({ method: 'GET', url: '/customers/' + id + '/contact', headers });
    assert.equal(result.statusCode, statusCode);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.deepEqual(result.json(), body);
    assert.equal(changes(), before);
    assert.equal(outbox(), jobs);
  };

  await check(own.objectId, null, 401, { error: 'AUTHENTICATION_REQUIRED' });
  await check(own.objectId, sessions.staff, 200, { usable: true, phoneMissing: true, telegramDialogIds: [dialog.id] });
  await check(foreign.objectId, sessions.staff, 403, { error: 'FORBIDDEN' });
  await check(secondPoint.objectId, sessions.staff, 403, { error: 'FORBIDDEN' });
  assign(db, sessions.admin, assignment(staffId, 'florist', [], ['chat.read']), staff.objectId, 1);
  await check(own.objectId, sessions.staff, 200, { usable: false, phoneMissing: true, telegramDialogIds: [] });
});

test('migration 12 upgrades existing schema without changing historical migrations or seeding customer identities', t => {
  mkdirSync('.local/tests', { recursive: true });
  const db = openDatabase(join(mkdtempSync('.local/tests/customer-upgrade-'), 'test.sqlite'), { initialize: true });
  t.after(() => db.close()); migrate(db, migrations.slice(0, 11));
  const before = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
  assert.deepEqual(migrate(db, migrations.slice(0, 12)), [12]);
  assert.deepEqual(migrate(db), migrations.slice(12).map(item => item.version)); assertSchema(db); assert.deepEqual(migrate(db), []);
  assert.deepEqual(db.prepare('SELECT * FROM schema_migrations WHERE version<=11 ORDER BY version').all(), before);
  assert.equal(db.prepare('SELECT count(*) n FROM customers').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_connections').get().n, 0);
});

test('SQL REPLACE and UPSERT cannot repoint an unlinked customer/connection/dialog identity or its natural keys', t => {
  const { db, sessions } = setup(t), source = telegramFixture(db), one = saveCustomer(db, sessions.admin, createCustomer());
  for (const recursive of [0, 1]) {
    db.pragma(`recursive_triggers=${recursive}`);
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO customers(tenant_id,location_id,id,version,first_name,last_name,name_search,note)
      VALUES(?,'store-2',?,1,'Changed','','changed','')`).run(tenantId, one.objectId), /immutable/);
    const bare = telegramFixture(db); // Its dialog is unlinked, so a same-key replacement has no link FK protection.
    assert.throws(() => db.prepare('INSERT OR REPLACE INTO telegram_connections(tenant_id,location_id,id,available) VALUES(?,?,?,?)')
      .run(tenantId, 'store-1', bare.connection.id, 0), /immutable/);
    const replace = db.prepare(`INSERT OR REPLACE INTO telegram_dialogs(tenant_id,location_id,id,connection_id,peer_id,chat_id,username,display_name,available) VALUES(?,?,?,?,?,?,NULL,'Changed',1)`);
    assert.throws(() => replace.run(tenantId, 'store-1', source.dialog.id, source.connection.id, 'other-peer', 'other-chat'), /immutable/);
    assert.throws(() => replace.run(tenantId, 'store-1', randomUUID(), source.connection.id, source.dialog.peerId, 'other-chat'), /immutable/);
    assert.throws(() => replace.run(tenantId, 'store-1', randomUUID(), source.connection.id, 'other-peer', source.dialog.chatId), /immutable/);
    assert.throws(() => db.prepare(`INSERT INTO telegram_dialogs(tenant_id,location_id,id,connection_id,peer_id,chat_id,username,display_name,available)
      VALUES(?,?,?,?,?,?,NULL,'Changed',1) ON CONFLICT(tenant_id,id) DO UPDATE SET peer_id=excluded.peer_id`)
      .run(tenantId, 'store-1', source.dialog.id, source.connection.id, 'other-peer', 'other-chat'), /immutable/);
    assert.throws(() => db.prepare('UPDATE telegram_dialogs SET peer_id=? WHERE tenant_id=? AND id=?').run('other-peer', tenantId, source.dialog.id), /immutable/);
  }
  assert.equal(db.prepare('SELECT peer_id FROM telegram_dialogs WHERE tenant_id=? AND id=?').get(tenantId, source.dialog.id).peer_id, source.dialog.peerId);
  assert.equal(read(db, sessions.admin, one.objectId).version, 1);
});

function child(t, path, mode) {
  const worker = fork(new URL('./customers-worker.mjs', import.meta.url), [path, mode], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const exited = once(worker, 'exit'), messages = []; let wake = () => {}, stderr = '';
  worker.stderr.on('data', value => stderr += value);
  worker.on('message', value => { messages.push(value); wake(); });
  t.after(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL'); await exited; });
  return { worker, exited, wait(phase) { return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Missing customer worker phase '+phase+' '+stderr)), 12000);
    wake = () => { const index = messages.findIndex(message => message.phase === phase); if (index < 0) return;
      clearTimeout(timer); resolve(messages.splice(index, 1)[0]); };
    wake();
  }); } };
}

for (const sameCommand of [false, true]) test(`independent customer writers: ${sameCommand ? 'duplicate' : 'stale'} creation has one customer and audit`, { timeout: 25000 }, async t => {
  const { db, sessions, path } = setup(t), first = createCustomer(), writer = child(t, path, 'hold'), contender = child(t, path, 'contend');
  await Promise.all([writer.wait('ready'), contender.wait('ready')]);
  writer.worker.send({ sessionId: sessions.admin, command: first }); await writer.wait('holding');
  contender.worker.send({ sessionId: sessions.admin, command: sameCommand ? first : createCustomer(profile(), first.objectId) });
  assert.equal((await contender.wait('result')).error, 'TEMPORARILY_BUSY');
  writeFileSync(path+'.hold.release', 'synthetic barrier'); const applied = (await writer.wait('result')).result; await writer.exited;
  contender.worker.send('retry'); const result = (await contender.wait('result')).result; await contender.exited;
  assert.equal(result.outcome, sameCommand ? 'applied' : 'version_conflict');
  if (sameCommand) assert.deepEqual(result, applied);
  assert.equal(db.prepare('SELECT count(*) n FROM customers').get().n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM command_audit WHERE type='customer.create'").get().n, 1);
});

test('two independent staff commands cannot claim the same dialog for different customers', { timeout: 25000 }, async t => {
  const { db, sessions, path } = setup(t), source = telegramFixture(db);
  const one = saveCustomer(db, sessions.admin, createCustomer()), two = saveCustomer(db, sessions.admin, createCustomer());
  const writer = child(t, path, 'hold'), contender = child(t, path, 'contend');
  await Promise.all([writer.wait('ready'), contender.wait('ready')]);
  writer.worker.send({ sessionId: sessions.admin, command: link(one.objectId, 1, source.dialog.id) }); await writer.wait('holding');
  contender.worker.send({ sessionId: sessions.admin, command: link(two.objectId, 1, source.dialog.id) });
  assert.equal((await contender.wait('result')).error, 'TEMPORARILY_BUSY');
  writeFileSync(path+'.hold.release', 'synthetic barrier');
  assert.equal((await writer.wait('result')).result.outcome, 'applied'); await writer.exited;
  contender.worker.send('retry'); assert.equal((await contender.wait('result')).error, 'VALIDATION_ERROR'); await contender.exited;
  assert.equal(read(db, sessions.admin, one.objectId).version, 2); assert.equal(read(db, sessions.admin, two.objectId).version, 1);
  assert.equal(search(db, sessions.admin, 'telegram', source.dialog.id).customers[0].id, one.objectId);
  assert.equal(db.prepare("SELECT count(*) n FROM command_audit WHERE type='customer.telegram.link'").get().n, 1);
});

test('two independent profile edits return 409 semantics, never mix one name with another phone', { timeout: 25000 }, async t => {
  const { db, sessions, path } = setup(t), one = saveCustomer(db, sessions.admin, createCustomer());
  const writer = child(t, path, 'hold'), contender = child(t, path, 'contend');
  await Promise.all([writer.wait('ready'), contender.wait('ready')]);
  const winning = updateCustomer(one.objectId, 1, profile({ firstName: 'Первый', phones: ['+70000000101'] }));
  writer.worker.send({ sessionId: sessions.admin, command: winning }); await writer.wait('holding');
  contender.worker.send({ sessionId: sessions.admin, command: updateCustomer(one.objectId, 1, profile({ firstName: 'Второй', phones: ['+70000000102'] })) });
  assert.equal((await contender.wait('result')).error, 'TEMPORARILY_BUSY');
  writeFileSync(path+'.hold.release', 'synthetic barrier'); await writer.wait('result'); await writer.exited;
  contender.worker.send('retry'); const conflict = (await contender.wait('result')).result; await contender.exited;
  assert.equal(conflict.outcome, 'version_conflict'); assert.equal(conflict.data.firstName, 'Первый'); assert.deepEqual(conflict.data.phones, ['+70000000101']);
  assert.equal(read(db, sessions.admin, one.objectId).version, 2);
  assert.equal(search(db, sessions.admin, 'phone', '+70000000102').customers.length, 0);
});

for (const phase of ['before_commit', 'audit_before_commit', 'after_commit']) test(`killed customer writer ${phase}: profile/phones/receipt/audit remain atomic`, { timeout: 25000 }, async t => {
  const { db, sessions, path } = setup(t), input = createCustomer(profile({ phones: ['+70000000101'] })), writer = child(t, path, phase);
  await writer.wait('ready'); writer.worker.send({ sessionId: sessions.admin, command: input }); await writer.wait(phase);
  writer.worker.kill('SIGKILL'); await writer.exited;
  const reopened = openDatabase(path); t.after(() => reopened.close());
  const expected = phase === 'after_commit' ? 1 : 0;
  for (const table of ['customers', 'customer_phones']) assert.equal(reopened.prepare(`SELECT count(*) n FROM ${table}`).get().n, expected);
  for (const table of ['commands', 'command_audit']) assert.equal(reopened.prepare(`SELECT count(*) n FROM ${table} WHERE command_id=?`).get(input.commandId).n, expected);
  assert.equal(saveCustomer(reopened, sessions.admin, input).outcome, 'applied');
  assert.equal(db.prepare('SELECT count(*) n FROM customers').get().n, 1);
  assert.equal(reopened.pragma('integrity_check', { simple: true }), 'ok'); assert.deepEqual(reopened.pragma('foreign_key_check'), []);
});
