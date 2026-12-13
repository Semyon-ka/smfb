import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { openDatabase } from '../src/database/open.mjs';
import { setup, context, command, definition, run } from './command-fixture.mjs';

function fixture(t) {
  mkdirSync('.local/tests', { recursive: true });
  const path = join(mkdtempSync(resolve('.local/tests/commands-')), 'test.sqlite');
  const db = openDatabase(path, { initialize: true }); setup(db);
  t.after(() => { if (db.open) db.close(); });
  return { path, db };
}
const next = patch => ({ ...command, commandId: randomUUID(), ...patch });
const totals = db => ({ commands: db.prepare('SELECT count(*) n FROM commands').get().n, effects: db.prepare('SELECT count(*) n FROM command_test_effects').get().n });
const fails = (work, code) => assert.throws(work, error => error.code === code && error.message === code);

test('durable command identity uses normalized JSON and returns its original result after later writes', t => {
  const { db, path } = fixture(t);
  const input = { ...command, payload: { value: 1, metadata: { b: 2, a: 1 } } };
  const original = run(db, input);
  assert.equal(original.outcome, 'applied'); assert.equal(original.version, 1);
  assert.deepEqual(run(db, { ...input, payload: { metadata: { a: 1, b: 2 }, value: 1 } }), original);
  run(db, next({ expectedVersion: 1, payload: { value: 2 } }));
  db.close();
  const reopened = openDatabase(path);
  try { assert.deepEqual(run(reopened, input), original); assert.deepEqual(totals(reopened), { commands: 2, effects: 2 }); }
  finally { reopened.close(); }
});

test('changed payload/type/object/version under an existing key is rejected without effects', t => {
  const { db } = fixture(t); run(db);
  for (const patch of [{ payload: { value: 2 } }, { expectedVersion: 1 }, { objectId: randomUUID() }, { type: 'synthetic.other.v1' }]) {
    const input = { ...command, ...patch };
    fails(() => run(db, input, context, { ...definition(), type: input.type }), 'IDEMPOTENCY_MISMATCH');
  }
  assert.deepEqual(totals(db), { commands: 1, effects: 1 });
});

test('stale and create-over-existing commands store a conflict, never silently overwrite', t => {
  const { db } = fixture(t); run(db);
  const stale = next({ expectedVersion: 0, payload: { value: 9 } });
  const conflict = run(db, stale);
  assert.deepEqual(conflict, { commandId: stale.commandId, objectId: stale.objectId, version: 1, outcome: 'version_conflict', data: { value: 1, privateNote: 'SYNTHETIC_PRIVATE' } });
  run(db, next({ expectedVersion: 1, payload: { value: 2 } }));
  assert.deepEqual(run(db, stale), conflict);
  assert.equal(run(db, next({ expectedVersion: 1 })).version, 2);
  assert.deepEqual(totals(db), { commands: 4, effects: 2 });
  fails(() => run(db, next({ objectId: randomUUID(), expectedVersion: 1 })), 'NOT_FOUND');
});

test('another actor/location cannot obtain a result; identical IDs in another tenant are isolated', t => {
  const { db } = fixture(t), original = run(db);
  fails(() => run(db, command, { ...context, actorId: 'staff-b' }), 'FORBIDDEN');
  fails(() => run(db, command, { ...context, locationId: 'warehouse-1' }), 'FORBIDDEN');
  const other = run(db, { ...command, payload: { value: 8 } }, { ...context, tenantId: 'tenant-b' });
  assert.equal(other.data.value, 8); assert.equal(run(db).data.value, original.data.value);
  assert.deepEqual(totals(db), { commands: 2, effects: 2 });
});

test('current authorization and field projection run again before revealing a stored outcome', t => {
  const { db } = fixture(t); run(db);
  db.exec("UPDATE command_test_access SET can_write=0 WHERE actor_id='staff-a'");
  fails(() => run(db), 'FORBIDDEN');
  db.exec("UPDATE command_test_access SET can_write=1,can_read_private=0 WHERE actor_id='staff-a'");
  assert.deepEqual(run(db).data, { value: 1 });
  assert.deepEqual(totals(db), { commands: 1, effects: 1 });
});

test('validation/authorization failure does not consume the key or accept payload authority', t => {
  const { db } = fixture(t);
  for (const patch of [{ operationId: command.commandId }, { tenantId: 'tenant-b' }, { actorId: 'staff-b' }, { expectedVersion: -1 }, { expectedVersion: 0.5 }, { expectedVersion: Number.MAX_SAFE_INTEGER + 1 }, { commandId: 'not-an-id' }, { payload: { value: 1, tenantId: 'tenant-b' } }, { payload: { value: -1 } }]) {
    fails(() => run(db, { ...command, ...patch }), 'VALIDATION_ERROR');
  }
  for (const metadata of [undefined, Infinity, NaN, 1n, new Date(), new Array(1)]) fails(() => run(db, { ...command, payload: { value: 1, metadata } }), 'VALIDATION_ERROR');
  const cycle = {}; cycle.self = cycle;
  fails(() => run(db, { ...command, payload: { value: 1, metadata: cycle } }), 'VALIDATION_ERROR');
  db.exec('UPDATE command_test_access SET can_write=0'); fails(() => run(db), 'FORBIDDEN');
  assert.deepEqual(totals(db), { commands: 0, effects: 0 });
  db.exec('UPDATE command_test_access SET can_write=1'); assert.equal(run(db).version, 1);
});

test('failure after the business write rolls back effects and result together', t => {
  const { db } = fixture(t);
  db.exec("CREATE TRIGGER command_fault BEFORE INSERT ON commands BEGIN SELECT RAISE(ABORT,'synthetic failure must not escape'); END;");
  fails(() => run(db), 'INTERNAL_ERROR');
  assert.deepEqual(totals(db), { commands: 0, effects: 0 });
  assert.equal(db.prepare('SELECT count(*) n FROM command_test_objects').get().n, 0);
  db.exec('DROP TRIGGER command_fault'); assert.equal(run(db).version, 1);
});

test('bounded inputs and database constraints reject malformed command receipts', t => {
  const { db } = fixture(t);
  let deep = {}; for (let n = 0; n < 40; n++) deep = { child: deep };
  for (const metadata of [deep, 'x'.repeat(1024 * 1024)]) fails(() => run(db, { ...command, payload: { value: 1, metadata } }), 'VALIDATION_ERROR');
  assert.deepEqual(totals(db), { commands: 0, effects: 0 });
  run(db);
  assert.throws(() => db.prepare('UPDATE commands SET location_id=?').run('unknown-location'), /FOREIGN KEY/);
  assert.throws(() => db.prepare('UPDATE commands SET result_version=0').run(), /CHECK/);
  assert.throws(() => db.prepare('UPDATE commands SET result_data=?').run('invalid-json'), /CHECK|malformed/);
  assert.equal(run(db).version, 1);
});

test('every hook must be synchronous; invalid results and missing version increments roll back', t => {
  const { db } = fixture(t);
  for (const name of ['validate', 'authorize', 'read', 'apply', 'project']) {
    let entered = false;
    fails(() => run(db, command, context, { ...definition(), [name]: async () => { entered = true; } }), 'INTERNAL_ERROR');
    assert.equal(entered, false);
    fails(() => run(db, command, context, { ...definition(), [name]: () => ({ then() {} }) }), 'INTERNAL_ERROR');
    assert.deepEqual(totals(db), { commands: 0, effects: 0 });
  }
  fails(() => run(db, command, context, { ...definition(), project: () => ({ invalid: undefined }) }), 'INTERNAL_ERROR');
  fails(() => run(db, command, context, { ...definition(), apply() {} }), 'INTERNAL_ERROR');
  assert.deepEqual(totals(db), { commands: 0, effects: 0 });
  assert.equal(run(db).version, 1);
});

function child(t, path, mode, input = command) {
  const worker = fork(new URL('./command-worker.mjs', import.meta.url), [path, mode, JSON.stringify(input), JSON.stringify(context)], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const messages = [], exited = once(worker, 'exit'); let errors = '';
  worker.on('message', m => messages.push(m)); worker.stderr.on('data', m => { errors += m; });
  t.after(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill(); await exited; });
  return { worker, messages, exited, async wait(phase) {
    const until = Date.now() + 10000;
    while (!messages.some(m => m.phase === phase)) {
      if (worker.exitCode !== null || worker.signalCode !== null || Date.now() > until) throw new Error(`Missing ${phase}: ${errors}`);
      await new Promise(done => setTimeout(done, 5));
    }
  } };
}

for (const phase of ['before_commit', 'audit_before_commit', 'after_commit']) {
  test(`command recovers from real process death ${phase} before its response`, { timeout: 20000 }, async t => {
    const { db, path } = fixture(t), stopped = child(t, path, phase);
    await stopped.wait(phase); stopped.worker.kill('SIGKILL'); await stopped.exited;
    assert.deepEqual(totals(db), phase !== 'after_commit' ? { commands: 0, effects: 0 } : { commands: 1, effects: 1 });
    assert.equal(db.prepare('SELECT count(*) n FROM command_audit').get().n, phase === 'after_commit' ? 1 : 0);
    const retry = child(t, path, 'execute'); assert.equal((await retry.exited)[0], 0);
    assert.equal(retry.messages.find(m => m.phase === 'result').result.version, 1);
    assert.deepEqual(totals(db), { commands: 1, effects: 1 });
    assert.equal(db.prepare('SELECT count(*) n FROM command_audit').get().n, 1);
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  });
}

for (const scenario of ['same', 'changed', 'stale', 'revoked']) {
  test(`two real command writers serialize: ${scenario}`, { timeout: 20000 }, async t => {
    const { db, path } = fixture(t);
    const competing = scenario === 'changed' ? { ...command, payload: { value: 5 } } : scenario === 'stale' ? next({}) : command;
    const first = child(t, path, 'hold'); await first.wait('holding');
    const second = child(t, path, 'contend', competing);
    second.worker.send('start'); await second.wait('contended');
    assert.equal(second.messages[0].error, 'TEMPORARILY_BUSY');
    writeFileSync(path + '.release', 'release'); assert.equal((await first.exited)[0], 0);
    if (scenario === 'revoked') db.exec('UPDATE command_test_access SET can_write=0');
    second.worker.send('retry'); assert.equal((await second.exited)[0], 0);
    const result = second.messages.filter(m => m.phase === 'result').at(-1);
    if (scenario === 'same') assert.deepEqual(result.result, first.messages.find(m => m.phase === 'result').result);
    if (scenario === 'changed') assert.equal(result.error, 'IDEMPOTENCY_MISMATCH');
    if (scenario === 'stale') assert.equal(result.result.outcome, 'version_conflict');
    if (scenario === 'revoked') assert.equal(result.error, 'FORBIDDEN');
    assert.deepEqual(totals(db), { commands: scenario === 'stale' ? 2 : 1, effects: 1 });
    assert.equal(db.prepare('SELECT count(*) n FROM command_audit').get().n, 1);
  });
}
