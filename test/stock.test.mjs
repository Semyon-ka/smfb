import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { openDatabase } from '../src/database/open.mjs';
import { setupAccess, assign, assignment, staffId, tenantId, adminId, command, quiet } from './access-fixture.mjs';
import { withSessionAccess } from '../dist/access/policy.js';
import { bootstrapAdministrator } from '../dist/access/assignments.js';
import { migrate, migrations, assertSchema } from '../dist/database/migrate.js';
import { readProduct, readLot, readStock, readMovements, stockCommands } from '../dist/stock/core.js';
import { product, createProduct, receipt, account, move, saveStock } from './stock-fixture.mjs';

function fixture(t) { mkdirSync('.local/tests', { recursive: true }); const path = join(mkdtempSync('.local/tests/stock-'), 'test.sqlite'); const db = openDatabase(path, { initialize: true }); t.after(() => { if (db.open) db.close(); }); const sessions = setupAccess(db); assign(db, sessions.admin, assignment(staffId)); return { db, sessions, path }; }
const error = code => e => e.code === code;
const read = (db, session, fn, id, point = 'store-1') => withSessionAccess(db, session, point, ctx => fn(db, ctx, id));
function lot(db, session, changes = {}, value = product()) {
  const p = saveStock(db, session, createProduct(value));
  const input = receipt(p.objectId, changes); const r = saveStock(db, session, input); return { p, input, r };
}

test('stock: pack conversion is one receipt; partial allocations and independent reserved/transit balances', t => {
  const { db, sessions: s } = fixture(t); const { r, input } = lot(db, s.admin);
  assert.equal(r.data.balances.free, 25);
  assert.deepEqual(saveStock(db, s.admin, input), r);
  const assembly = account('assembly', randomUUID());
  const first = move(r.objectId, 1, account(), assembly, 3);
  assert.equal(saveStock(db, s.admin, first).data.balances.free, 22);
  assert.equal(saveStock(db, s.admin, first).data.balances.free, 22);
  saveStock(db, s.admin, move(r.objectId, 2, account(), account('reserved', randomUUID()), 4));
  const transit = saveStock(db, s.admin, move(r.objectId, 3, account(), account('transit', randomUUID()), 5, 'dispatch'));
  assert.deepEqual(transit.data.balances, { free: 13, assembly: 3, reserved: 4, transit: 5 });
  assert.equal(read(db, s.admin, readMovements, r.objectId).movements.length, 4);
  assert.equal(db.prepare('SELECT count(*) n FROM command_audit WHERE object_id=?').get(r.objectId).n, 4);
});

test('stock: same product/name keeps separate batches, initial prices and original receipt dates', t => {
  const { db, sessions: s } = fixture(t); const { p, r } = lot(db, s.admin, { quantity: { units: 10 } });
  const second = saveStock(db, s.admin, receipt(p.objectId, { quantity: { units: 10 }, retailPriceMinor: '40000', purchasePriceMinor: '0', receivedAt: '2026-09-03T10:00:00.000Z' }));
  assert.notEqual(second.objectId, r.objectId);
  assert.equal(read(db, s.admin, readLot, r.objectId).data.retailPriceMinor, '30000');
  assert.equal(read(db, s.admin, readLot, r.objectId).data.purchasePriceMinor, null);
  assert.equal(second.data.purchasePriceMinor, '0');
  assert.equal(read(db, s.admin, readStock, p.objectId).lots.length, 2);
  const other = saveStock(db, s.admin, createProduct()); assert.notEqual(other.objectId, p.objectId);
  assert.equal(read(db, s.admin, readStock, other.objectId).lots.length, 0);
});

test('stock: optional metadata, sheets and untracked ribbons do not invent zero inventory', t => {
  const { db, sessions: s } = fixture(t);
  const sheets = lot(db, s.admin, { quantity: { packs: 2, unitsPerPack: 10, estimate: true } }, product({ name: 'Учебная плёнка', unit: 'sheet', properties: { sheetSize: '50 × 50 см' } }));
  assert.equal(sheets.r.data.balances.free, 20); assert.equal(sheets.r.data.quantityBasis, 'estimated');
  const p = saveStock(db, s.admin, createProduct(product({ name: 'Учебная лента', unit: null })));
  const result = read(db, s.admin, readStock, p.objectId);
  assert.equal(result.quantityStatus, 'untracked'); assert.equal(result.balances, null); assert.deepEqual(result.lots, []);
  assert.throws(() => saveStock(db, s.admin, receipt(p.objectId)), error('VALIDATION_ERROR'));
  const edit = command('stock.product.update', p.objectId, 1, { product: product({ name: 'Лента', unit: null, properties: { manufacturer: 'Учебный' } }) });
  saveStock(db, s.admin, edit); assert.equal(read(db, s.admin, readProduct, p.objectId).data.name, 'Лента');
  assert.throws(() => saveStock(db, s.admin, { ...edit, commandId: randomUUID(), expectedVersion: 2, payload: { product: product() } }), error('VALIDATION_ERROR'));
});

test('stock: scope, live permissions and purchase field checks before writes and replays', t => {
  const { db, sessions: s } = fixture(t); const { r, input } = lot(db, s.admin);
  assert.equal(Object.hasOwn(read(db, s.staff, readLot, r.objectId).data, 'purchasePriceMinor'), false);
  assert.throws(() => saveStock(db, s.staff, receipt(r.data.productId, { purchasePriceMinor: '10000' })), error('FORBIDDEN'));
  bootstrapAdministrator(db, { tenantId, locationId: 'store-2', actorId: adminId }, 'Учебный второй магазин', quiet);
  assert.throws(() => read(db, s.admin, readLot, r.objectId, 'store-2'), error('FORBIDDEN'));
  assert.throws(() => saveStock(db, s.admin, move(r.objectId, 1, account(), null, 1, 'write_off'), 'store-2'), error('FORBIDDEN'));
  assert.throws(() => saveStock(db, s.other, input), error('FORBIDDEN'));
  const p = saveStock(db, s.staff, createProduct()); const i = receipt(p.objectId); const received = saveStock(db, s.staff, i);
  const a = db.prepare('SELECT id,version FROM staff_assignments WHERE account_id=? AND location_id=?').get(staffId, 'store-1');
  assign(db, s.admin, assignment(staffId, 'florist', [], ['stock.intake']), a.id, a.version);
  assert.throws(() => saveStock(db, s.staff, i), error('FORBIDDEN'));
  assert.equal(read(db, s.admin, readLot, received.objectId).data.balances.free, 25);
});

test('stock: command replay/conflict reprojects purchase fields, actor and fingerprint are still checked', t => {
  const { db, sessions: s } = fixture(t); const { r, input } = lot(db, s.admin, { purchasePriceMinor: '10000' });
  const a = db.prepare('SELECT id,version FROM staff_assignments WHERE account_id=? AND location_id=?').get(adminId, 'store-1');
  assign(db, s.admin, assignment(adminId, 'admin', [], ['purchase.read']), a.id, a.version);
  const replay = saveStock(db, s.admin, input); assert.equal(Object.hasOwn(replay.data, 'purchasePriceMinor'), false);
  const conflict = saveStock(db, s.admin, { ...input, commandId: randomUUID() });
  assert.equal(conflict.outcome, 'version_conflict'); assert.equal(Object.hasOwn(conflict.data, 'purchasePriceMinor'), false);
  assert.throws(() => saveStock(db, s.staff, { ...input, payload: { ...input.payload, purchasePriceMinor: null } }), error('FORBIDDEN'));
  assert.throws(() => saveStock(db, s.admin, { ...input, payload: { ...input.payload, quantity: { units: 3 } } }), error('IDEMPOTENCY_MISMATCH'));
  assert.equal(read(db, s.admin, readLot, r.objectId).data.balances.free, 25);
});

test('stock: persisted unit/lot provenance and every ledger conflict key resist SQL replacement', t => {
  const { db, sessions: s } = fixture(t); const { r, p } = lot(db, s.admin);
  for (const recursive of [0, 1]) {
    db.pragma(`recursive_triggers=${recursive}`);
    assert.throws(() => db.prepare('UPDATE stock_products SET unit=? WHERE id=?').run('sheet', p.objectId), /immutable/);
    assert.throws(() => db.prepare('UPDATE stock_lots SET origin_location_id=? WHERE id=?').run('warehouse-1', r.objectId), /immutable/);
    assert.throws(() => db.prepare('DELETE FROM stock_movements WHERE lot_id=?').run(r.objectId), /immutable/);
    for (const table of ['stock_products', 'stock_lots', 'stock_movements']) {
      const row = db.prepare(`SELECT * FROM ${table} LIMIT 1`).get(), keys = Object.keys(row);
      const insert = db.prepare(`INSERT OR REPLACE INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`);
      assert.throws(() => insert.run(...Object.values(row)), /immutable/);
      if (table === 'stock_movements') {
        for (const changed of [{ command_id: randomUUID(), lot_version: 2 }, { sequence: 999, lot_version: 2 }, { sequence: 999, command_id: randomUUID() }])
          assert.throws(() => insert.run(...keys.map(k => changed[k] ?? row[k])), /immutable/);
        const upsert = db.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')}) ON CONFLICT(tenant_id,command_id,line_number) DO UPDATE SET quantity=1`);
        assert.throws(() => upsert.run(...Object.values(row)), /immutable/);
        assert.throws(() => db.exec('UPDATE stock_movements SET quantity=1'), /immutable/);
      }
    }
  }
  assert.equal(read(db, s.admin, readLot, r.objectId).data.balances.free, 25);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('stock: 12 to 13 migration preserves old ledger; latest migration and restart are idempotent', t => {
  mkdirSync('.local/tests', { recursive: true }); const path = join(mkdtempSync('.local/tests/stock-upgrade-'), 'test.sqlite');
  const db = openDatabase(path, { initialize: true }); t.after(() => { if (db.open) db.close(); });
  migrate(db, migrations.slice(0, 12)); const before = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
  assert.deepEqual(migrate(db, migrations.slice(0, 13)), [13]);
  assert.deepEqual(migrate(db), migrations.slice(13).map(item => item.version)); assertSchema(db);
  assert.deepEqual(db.prepare('SELECT * FROM schema_migrations WHERE version<=12 ORDER BY version').all(), before);
  assert.deepEqual(migrate(db), []); db.close(); const reopened = openDatabase(path); t.after(() => reopened.close());
  assertSchema(reopened); assert.deepEqual(migrate(reopened), []);
  for (const table of ['stock_products', 'stock_lots', 'stock_movements']) assert.equal(reopened.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
});

test('stock: faulty trusted adapter cannot drift movement author from durable command author', t => {
  const { db, sessions: s } = fixture(t); const p = saveStock(db, s.admin, createProduct()); const input = receipt(p.objectId), original = stockCommands[input.type];
  assert.throws(() => saveStock(db, s.admin, input, 'store-1', { ...original, apply(connection, ctx, cmd, current) {
    original.apply(connection, { ...ctx, actorId: staffId }, cmd, current);
  } }), error('INTERNAL_ERROR'));
  assert.equal(db.prepare('SELECT count(*) n FROM stock_lots WHERE id=?').get(input.objectId).n, 0);
  for (const table of ['stock_movements', 'commands', 'command_audit']) assert.equal(db.prepare(`SELECT count(*) n FROM ${table} WHERE command_id=?`).get(input.commandId).n, 0);
  assert.equal(saveStock(db, s.admin, input).data.balances.free, 25);
});

test('stock: SQL receipt shape rejects NULL destination instead of accepting UNKNOWN CHECK', t => {
  const { db, sessions: s } = fixture(t); const { r, p, input } = lot(db, s.admin);
  const m = db.prepare('SELECT * FROM stock_movements WHERE command_id=?').get(input.commandId);
  const next = { ...m, sequence: m.sequence + 100, command_id: p.commandId, lot_version: 2, to_kind: null, to_ref: null, to_used: null };
  const keys = Object.keys(next);
  assert.throws(() => db.prepare(`INSERT INTO stock_movements(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`).run(...keys.map(k => next[k])), /CHECK constraint failed/);
  assert.equal(read(db, s.admin, readMovements, r.objectId).movements.length, 1);
});

function child(t, path, mode) {
  const worker = fork(new URL('./stock-worker.mjs', import.meta.url), [path, mode], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const exited = once(worker, 'exit'), messages = []; let wake = () => {}, stderr = '';
  worker.stderr.on('data', value => stderr += value);
  worker.on('message', value => { messages.push(value); wake(); });
  t.after(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL'); await exited; });
  return { worker, exited, wait(phase) { return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Missing stock worker phase '+phase+' '+stderr)), 12000);
    wake = () => { const index = messages.findIndex(message => message.phase === phase); if (index < 0) return;
      clearTimeout(timer); resolve(messages.splice(index, 1)[0]); }; wake();
  }); } };
}

for (const sameCommand of [false, true]) test(`stock independent writers ${sameCommand ? 'retry same move' : 'compete for last unit'}: one movement`, { timeout: 25000 }, async t => {
  const { db, sessions: s, path } = fixture(t), { r } = lot(db, s.admin, { quantity: { units: 1 } });
  const first = move(r.objectId, 1, account(), account('reserved', randomUUID()), 1);
  const second = sameCommand ? first : move(r.objectId, 1, account(), account('reserved', randomUUID()), 1);
  const writer = child(t, path, 'hold'), contender = child(t, path, 'contend'); await Promise.all([writer.wait('ready'), contender.wait('ready')]);
  writer.worker.send({ sessionId: s.admin, command: first }); await writer.wait('holding');
  contender.worker.send({ sessionId: s.admin, command: second }); assert.equal((await contender.wait('result')).error, 'TEMPORARILY_BUSY');
  writeFileSync(path+'.hold.release', 'synthetic barrier'); const applied = (await writer.wait('result')).result; await writer.exited;
  contender.worker.send('retry'); const result = (await contender.wait('result')).result; await contender.exited;
  assert.equal(result.outcome, sameCommand ? 'applied' : 'version_conflict'); if (sameCommand) assert.deepEqual(result, applied);
  assert.deepEqual(read(db, s.admin, readLot, r.objectId).data.balances, { free: 0, assembly: 0, reserved: 1, transit: 0 });
  assert.equal(db.prepare('SELECT count(*) n FROM stock_movements WHERE lot_id=?').get(r.objectId).n, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM command_audit WHERE object_id=?').get(r.objectId).n, 2);
});

for (const phase of ['before_commit', 'audit_before_commit', 'after_commit']) test(`stock killed writer ${phase}: movement/version/receipt/audit atomic and retry once`, { timeout: 25000 }, async t => {
  const { db, sessions: s, path } = fixture(t), { r } = lot(db, s.admin);
  const input = move(r.objectId, 1, account(), null, 2, 'write_off'), writer = child(t, path, phase);
  await writer.wait('ready'); writer.worker.send({ sessionId: s.admin, command: input }); await writer.wait(phase);
  writer.worker.kill('SIGKILL'); await writer.exited;
  const reopened = openDatabase(path); t.after(() => reopened.close()); const expected = phase === 'after_commit' ? 1 : 0;
  for (const table of ['stock_movements', 'commands', 'command_audit']) assert.equal(reopened.prepare(`SELECT count(*) n FROM ${table} WHERE command_id=?`).get(input.commandId).n, expected);
  assert.equal(read(reopened, s.admin, readLot, r.objectId).version, 1 + expected);
  assert.equal(read(reopened, s.admin, readLot, r.objectId).data.balances.free, expected ? 23 : 25);
  assert.equal(saveStock(reopened, s.admin, input).outcome, 'applied'); assert.equal(read(db, s.admin, readLot, r.objectId).data.balances.free, 23);
  assert.equal(reopened.pragma('integrity_check', { simple: true }), 'ok'); assert.deepEqual(reopened.pragma('foreign_key_check'), []);
});

test('stock: no overspend, owner-ref substitution, old version, negative/overflow/non-integer quantities or price coercion', t => {
  const { db, sessions: s } = fixture(t); const { r } = lot(db, s.admin);
  for (const units of [0, -1, 1.2, 2147483648, '2']) assert.throws(() => saveStock(db, s.admin, move(r.objectId, 1, account(), null, units, 'write_off')), error('VALIDATION_ERROR'));
  assert.throws(() => saveStock(db, s.admin, move(r.objectId, 1, account(), null, 26, 'write_off')), error('VALIDATION_ERROR'));
  const ref = account('assembly', randomUUID()); saveStock(db, s.admin, move(r.objectId, 1, account(), ref, 2));
  assert.throws(() => saveStock(db, s.admin, move(r.objectId, 2, account('assembly', randomUUID()), account('free', null, true), 1, 'release')), error('VALIDATION_ERROR'));
  const stale = saveStock(db, s.admin, move(r.objectId, 1, account(), null, 1, 'write_off'));
  assert.equal(stale.outcome, 'version_conflict'); assert.equal(stale.data.balances.free, 23);
  const released = saveStock(db, s.admin, move(r.objectId, 2, ref, account('free', null, true), 1, 'release'));
  assert.equal(released.data.balances.free, 24); assert.equal(released.data.receivedAt, r.data.receivedAt);
  for (const price of [0, -1, '01', '1.1', '9223372036854775808']) assert.throws(() => saveStock(db, s.admin, receipt(r.data.productId, { retailPriceMinor: price })), error('VALIDATION_ERROR'));
  const tooLarge = receipt(r.data.productId, { quantity: { packs: 2147483647, unitsPerPack: 25, estimate: false } });
  assert.throws(() => saveStock(db, s.admin, tooLarge), error('VALIDATION_ERROR'));
  assert.equal(read(db, s.admin, readMovements, r.objectId).movements.length, 3);
});
