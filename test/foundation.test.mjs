import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { openDatabase } from '../src/database/open.mjs';
import { migrate, assertSchema, migrations } from '../dist/database/migrate.js';
import { transaction } from '../dist/database/transaction.js';
import { seedSynthetic } from '../dist/database/seed.js';
import { resolveContext } from '../dist/app/context.js';
import { buildApi } from '../dist/app/api.js';
import { bootstrap } from '../dist/app/bootstrap.js';

function fixture(t, initialize = true) {
  mkdirSync('.local/tests', { recursive: true });
  const path = join(mkdtempSync(resolve('.local/tests/foundation-')), 'test.sqlite');
  const db = openDatabase(path, { initialize });
  t.after(() => { if (db.open) db.close(); });
  return { path, db };
}
const schema = (db) => db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
const history = (db) => db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
const nativeRecipientPolicy = {
  CM_RECIPIENT_INTENT_KEY_BASE64URL: randomBytes(32).toString('base64url'),
  CM_RECIPIENT_MAX_LIFETIME_MS: '120000',
};

test('fresh, repeat and real v1 -> current upgrade converge without deleting old facts', (t) => {
  const fresh = fixture(t), upgraded = fixture(t);
  assert.deepEqual(migrate(fresh.db), migrations.map(item => item.version));
  const initialHistory = history(fresh.db);
  assert.deepEqual(migrate(fresh.db), []);
  assert.deepEqual(history(fresh.db), initialHistory);
  migrate(upgraded.db, migrations.slice(0, 1));
  upgraded.db.prepare('INSERT INTO organizations (id,name) VALUES (?,?)').run('synthetic-old', 'Synthetic existing organization');
  assert.throws(() => assertSchema(upgraded.db), /MIGRATION_REQUIRED/);
  assert.deepEqual(migrate(upgraded.db), migrations.slice(1).map(item => item.version));
  assert.deepEqual(schema(fresh.db), schema(upgraded.db));
  assert.equal(upgraded.db.prepare('SELECT name FROM organizations WHERE id=?').get('synthetic-old').name, 'Synthetic existing organization');
  assert.deepEqual(migrate(upgraded.db), []);
  assertSchema(upgraded.db);
  assert.deepEqual(upgraded.db.pragma('foreign_key_check'), []);
  assert.equal(upgraded.db.pragma('integrity_check', { simple: true }), 'ok');
});

test('SQL error rolls back pending DDL, data and ledger together', (t) => {
  const { db } = fixture(t);
  migrate(db, migrations.slice(0, 1));
  const before = history(db);
  const broken = { version: migrations.length + 1, name: 'broken', sql: "INSERT INTO organizations (id,name) VALUES ('test-error','Synthetic'); CREATE TABLE bad_table (id TEXT) STRICT; INSERT INTO missing_table VALUES (1);" };
  assert.throws(() => migrate(db, [...migrations, broken]), /missing_table/);
  assert.deepEqual(history(db), before);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name IN ('locations','commands','bad_table')").get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM organizations').get().n, 0);
  assert.deepEqual(migrate(db), migrations.slice(1).map(item => item.version));
});

test('v2 foundation upgrades to durable commands without losing organization/location facts', t => {
  const { db } = fixture(t);
  migrate(db, migrations.slice(0, 2));
  db.exec("INSERT INTO organizations (id,name) VALUES ('v2-tenant','Synthetic existing'); INSERT INTO locations (tenant_id,id,kind,name) VALUES ('v2-tenant','v2-store','store','Synthetic existing store');");
  const before = history(db);
  assert.throws(() => assertSchema(db), /MIGRATION_REQUIRED/);
  assert.deepEqual(migrate(db), migrations.slice(2).map(item => item.version));
  assert.deepEqual(history(db).slice(0, 2), before);
  assert.equal(db.prepare('SELECT name FROM locations WHERE tenant_id=? AND id=?').get('v2-tenant', 'v2-store').name, 'Synthetic existing store');
  assert.equal(db.prepare('SELECT count(*) n FROM commands').get().n, 0);
  assert.deepEqual(migrate(db), []); assertSchema(db);
});

test('unknown, reordered or edited migration history fails closed; unrelated DB is not adopted', (t) => {
  const { db } = fixture(t);
  migrate(db);
  const original = schema(db);
  assert.throws(() => migrate(db, migrations.slice(0, 1)), /MIGRATION_HISTORY_MISMATCH/);
  assert.throws(() => migrate(db, [migrations[1], migrations[0]]), /INVALID_MIGRATION_SEQUENCE/);
  assert.throws(() => migrate(db, [{ ...migrations[0], sql: migrations[0].sql + '\n-- edited' }, migrations[1]]), /MIGRATION_HISTORY_MISMATCH/);
  assert.deepEqual(schema(db), original);
  db.prepare('UPDATE schema_migrations SET checksum=? WHERE version=1').run('0'.repeat(64));
  assert.throws(() => assertSchema(db), /MIGRATION_HISTORY_MISMATCH/);
  assert.throws(() => migrate(db), /MIGRATION_HISTORY_MISMATCH/);
  const foreign = fixture(t);
  foreign.db.exec('CREATE TABLE other_product (id TEXT) STRICT');
  assert.throws(() => migrate(foreign.db), /UNMANAGED_DATABASE/);
  assert.equal(foreign.db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='schema_migrations'").get().n, 0);
});

function childWorker(t, path, mode) {
  const child = fork(new URL('./foundation-worker.mjs', import.meta.url), [path, mode], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const messages = [], exited = once(child, 'exit');
  let errors = '';
  child.on('message', (m) => messages.push(m));
  child.stderr.on('data', (part) => { errors += part; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
  return { child, exited, async wait(phase) {
    const deadline = Date.now() + 10000;
    while (!messages.some((m) => m.phase === phase)) {
      if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) throw new Error(`Missing ${phase}: ${errors}`);
      await new Promise((done) => setTimeout(done, 5));
    }
  } };
}

for (const phase of ['before_commit', 'after_commit']) {
  test(`migration recovery after real child termination ${phase}`, { timeout: 20000 }, async (t) => {
    const { path, db } = fixture(t);
    migrate(db, migrations.slice(0, 1));
    db.prepare('INSERT INTO organizations (id,name) VALUES (?,?)').run('old-fact', 'Synthetic preserved');
    db.close();
    const worker = childWorker(t, path, phase);
    await worker.wait(phase);
    worker.child.kill('SIGKILL');
    await worker.exited;
    const recovered = openDatabase(path);
    try {
      const expected = phase === 'before_commit' ? 1 : 2;
      assert.equal(history(recovered).length, expected);
      assert.equal(recovered.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='locations'").get().n, expected - 1);
      const custom = [migrations[0], { ...migrations[1], sql: migrations[1].sql + '\nSELECT migration_checkpoint();' }];
      recovered.function('migration_checkpoint', () => 0);
      assert.deepEqual(migrate(recovered, custom), expected === 1 ? [2] : []);
      assert.deepEqual(migrate(recovered, custom), []);
      assert.equal(recovered.prepare('SELECT name FROM organizations WHERE id=?').get('old-fact').name, 'Synthetic preserved');
      assert.equal(recovered.pragma('integrity_check', { simple: true }), 'ok');
    } finally { recovered.close(); }
  });
}

test('two migrator processes serialize and commit one copy of each version', { timeout: 20000 }, async (t) => {
  const { db, path } = fixture(t);
  migrate(db, migrations.slice(0, 1));
  db.close();
  const first = childWorker(t, path, 'hold'), second = childWorker(t, path, 'contend');
  await first.wait('holding');
  second.child.send('start');
  await second.wait('contended');
  first.child.send('release');
  assert.equal((await first.exited)[0], 0);
  second.child.send('retry');
  assert.equal((await second.exited)[0], 0);
  const restored = openDatabase(path);
  try { assert.equal(history(restored).length, migrations.length); assert.equal(restored.pragma('integrity_check', { simple: true }), 'ok'); }
  finally { restored.close(); }
});

test('synthetic seed is explicit, idempotent and never overwrites different existing data', (t) => {
  const { db } = fixture(t);
  migrate(db);
  assert.equal(db.prepare('SELECT count(*) n FROM organizations').get().n, 0);
  seedSynthetic(db);
  const before = db.prepare('SELECT * FROM locations ORDER BY tenant_id,id').all();
  seedSynthetic(db);
  assert.deepEqual(db.prepare('SELECT * FROM locations ORDER BY tenant_id,id').all(), before);
  db.prepare('UPDATE organizations SET name=? WHERE id=?').run('Changed synthetic name', 'synthetic-org');
  assert.throws(() => seedSynthetic(db), /SEED_CONFLICT/);
  assert.equal(db.prepare('SELECT name FROM organizations WHERE id=?').get('synthetic-org').name, 'Changed synthetic name');
});

test('server context requires an existing tenant/location pair; DB rejects orphan or invalid kind', (t) => {
  const { db } = fixture(t); migrate(db); seedSynthetic(db);
  assert.deepEqual(resolveContext(db, { tenantId: 'synthetic-org', locationId: 'store-1' }), { tenantId: 'synthetic-org', locationId: 'store-1', locationKind: 'store' });
  assert.throws(() => resolveContext(db, { tenantId: 'other-org', locationId: 'store-1' }), /INVALID_CONTEXT/);
  assert.throws(() => resolveContext(db, { tenantId: 'synthetic-org', locationId: 'missing' }), /INVALID_CONTEXT/);
  assert.throws(() => db.prepare('INSERT INTO locations (tenant_id,id,kind,name) VALUES (?,?,?,?)').run('other-org', 'store-1', 'store', 'Synthetic'), /FOREIGN KEY/);
  assert.throws(() => db.prepare('INSERT INTO locations (tenant_id,id,kind,name) VALUES (?,?,?,?)').run('synthetic-org', 'bad', 'unrestricted', 'Synthetic'), /CHECK/);
  db.prepare('INSERT INTO organizations (id,name) VALUES (?,?)').run('tenant-b', 'Synthetic second tenant');
  db.prepare('INSERT INTO locations (tenant_id,id,kind,name) VALUES (?,?,?,?)').run('tenant-b', 'store-1', 'warehouse', 'Synthetic separate location');
  assert.equal(resolveContext(db, { tenantId: 'tenant-b', locationId: 'store-1' }).locationKind, 'warehouse');
  assert.equal(resolveContext(db, { tenantId: 'synthetic-org', locationId: 'store-1' }).locationKind, 'store');
});

test('transaction errors never return successful write results; async callbacks are rejected before work', (t) => {
  const { db } = fixture(t); migrate(db);
  let started = false;
  assert.throws(() => transaction(db, async () => { started = true; }), /ASYNC_TRANSACTION/);
  assert.equal(started, false);
  assert.throws(() => transaction(db, () => { db.prepare('INSERT INTO organizations (id,name) VALUES (?,?)').run('rolled-back', 'Synthetic'); throw new Error('abort'); }), /abort/);
  assert.equal(db.prepare('SELECT count(*) n FROM organizations').get().n, 0);
  db.pragma('query_only=ON');
  assert.throws(() => transaction(db, () => { db.prepare('INSERT INTO organizations (id,name) VALUES (?,?)').run('read-only', 'Synthetic'); return 'written'; }), /readonly/);
  assert.equal(db.prepare('SELECT count(*) n FROM organizations').get().n, 0);
  db.close();
  assert.throws(() => transaction(db, () => 'written'));
});

test('API readiness reflects DB failure without leaking configuration or pretending a business write succeeded', async (t) => {
  const { db } = fixture(t); migrate(db); seedSynthetic(db);
  const api = buildApi(db, { tenantId: 'synthetic-org', locationId: 'store-1' });
  t.after(() => api.close());
  const ready = await api.inject({ url: '/ready', headers: { 'x-tenant-id': 'attacker', 'x-store-id': 'attacker' } });
  assert.equal(ready.statusCode, 200);
  assert.deepEqual(ready.json(), { status: 'ready' });
  const rejected = await api.inject({ method: 'POST', url: '/orders', payload: { tenantId: 'synthetic-org' } });
  assert.equal(rejected.statusCode, 404);
  assert.equal(db.prepare('SELECT count(*) n FROM organizations').get().n, 1);
  db.close();
  const unavailable = await api.inject('/ready');
  assert.equal(unavailable.statusCode, 503);
  assert.deepEqual(unavailable.json(), { status: 'unavailable' });
  assert.equal((await api.inject('/health')).statusCode, 200);
});

test('bootstrap refuses missing or old DB and does not run migrations/seed itself', (t) => {
  const { db, path } = fixture(t); migrate(db, migrations.slice(0, 1)); db.close();
  assert.throws(() => bootstrap({ databasePath: path, tenantId: 'synthetic-org', locationId: 'store-1' }), /MIGRATION_REQUIRED/);
  const missing = path + '.missing';
  assert.throws(() => bootstrap({ databasePath: missing, tenantId: 'synthetic-org', locationId: 'store-1' }));
  assert.equal(existsSync(missing), false);
  const failed = spawnSync(process.execPath, ['dist/app/server.js'], { env: { ...process.env, ...nativeRecipientPolicy, CM_DATABASE_PATH: missing }, encoding: 'utf8', timeout: 10000 });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.equal(failed.stderr.trim(), 'API_START_FAILED');
  assert.equal(failed.stderr.includes(missing), false);
});

test('worker preflight succeeds without domain handlers, messages or data writes', (t) => {
  const { db, path } = fixture(t); migrate(db); seedSynthetic(db);
  const before = history(db);
  const result = spawnSync(process.execPath, ['dist/app/worker.js', '--check'], { env: { ...process.env, CM_DATABASE_PATH: path, CM_TENANT_ID: 'synthetic-org', CM_LOCATION_ID: 'store-1' }, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { status: 'ready', mode: 'preflight_only', jobsEnabled: false });
  assert.deepEqual(history(db), before);
  const denied = spawnSync(process.execPath, ['dist/app/worker.js'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(denied.status, 1);
  assert.equal(denied.stderr.trim(), 'WORKER_CHECK_ONLY');
});

test('native server rejects an otherwise valid startup without the contact policy', (t) => {
  const { db, path } = fixture(t); migrate(db); seedSynthetic(db); db.close();
  const denied = spawnSync(process.execPath, ['dist/app/server.js'], {
    env: { ...process.env, CM_DATABASE_PATH: path, CM_TENANT_ID: 'synthetic-org', CM_LOCATION_ID: 'store-1', CM_PORT: '0',
      CM_SESSION_SECRET: randomBytes(32).toString('hex'), CM_AUTH_ORIGIN: 'http://127.0.0.1',
      CM_RECIPIENT_INTENT_KEY_BASE64URL: '', CM_RECIPIENT_MAX_LIFETIME_MS: '' },
    encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(denied.error);
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  assert.equal(denied.stderr.trim(), 'API_START_FAILED');
});

test('real loopback server starts, rejects port takeover, stops gracefully and restarts', { timeout: 25000 }, async (t) => {
  const { db, path } = fixture(t); migrate(db); seedSynthetic(db); db.close();
  const env = { ...process.env, ...nativeRecipientPolicy, CM_DATABASE_PATH: path, CM_TENANT_ID: 'synthetic-org',
    CM_LOCATION_ID: 'store-1', CM_PORT: '0' };
  async function launch() {
    const child = fork(new URL('../dist/app/server.js', import.meta.url), [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const exited = once(child, 'exit');
    let output = '', errors = '';
    child.stdout.on('data', (part) => { output += part; });
    child.stderr.on('data', (part) => { errors += part; });
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
    const deadline = Date.now() + 10000;
    while (!output.includes('\n')) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Server did not start: ${errors}`);
      await new Promise((done) => setTimeout(done, 5));
    }
    const info = JSON.parse(output.trim()), url = new URL(info.address);
    assert.equal(url.hostname, '127.0.0.1');
    assert.deepEqual(await (await fetch(new URL('/ready', url))).json(), { status: 'ready' });
    return { child, exited, url };
  }
  const first = await launch();
  const busy = spawnSync(process.execPath, ['dist/app/server.js'], { env: { ...env, CM_PORT: first.url.port }, encoding: 'utf8', timeout: 10000 });
  assert.equal(busy.status, 1);
  assert.equal(busy.stdout, '');
  assert.equal(busy.stderr.trim(), 'API_START_FAILED');
  assert.equal((await fetch(new URL('/health', first.url))).status, 200);
  first.child.send('stop');
  assert.equal((await first.exited)[0], 0);
  const second = await launch();
  second.child.send('stop');
  assert.equal((await second.exited)[0], 0);
});
