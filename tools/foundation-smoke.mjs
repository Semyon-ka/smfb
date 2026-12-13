// Local synthetic acceptance only; never reads CM_DATABASE_PATH or starts a real channel.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/database/open.mjs';
import { assertSchema, migrate } from '../dist/database/migrate.js';
import { seedSynthetic } from '../dist/database/seed.js';
import { buildApi } from '../dist/app/api.js';

const unavailable = error => /^(?:SQLITE_(?:CANTOPEN|BUSY|LOCKED|READONLY|IOERR)(?:_|$)|ENOENT$|EACCES$|EPERM$)/.test(error.code ?? '') || /fileMustExist|directory does not exist/.test(error.message);
const failure = error => unavailable(error) ? { status: 'blocked', reason: 'DB_UNAVAILABLE' } : { status: 'failed', reason: 'SMOKE_FAILED' };
function probe(path) {
  let db;
  try { db = openDatabase(path); }
  catch (error) { return failure(error); }
  try {
    assertSchema(db);
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    return { status: 'passed', reason: 'SCHEMA_AND_DATABASE_VALID' };
  } catch (error) { return unavailable(error) ? failure(error) : { status: 'failed', reason: 'SCHEMA_INVALID' }; }
  finally { db.close(); }
}
async function smoke() {
  let db, api;
  try {
    mkdirSync('.local/tests', { recursive: true });
    const path = join(mkdtempSync(resolve('.local/tests/smoke-')), 'synthetic.sqlite');
    db = openDatabase(path, { initialize: true });
    migrate(db); seedSynthetic(db);
    const result = probe(path);
    if (result.status !== 'passed') return result;
    api = buildApi(db, { tenantId: 'synthetic-org', locationId: 'store-1' });
    const address = await api.listen({ host: '127.0.0.1', port: 0 });
    for (const [route, body] of [['health', { status: 'ok' }], ['ready', { status: 'ready' }]]) {
      const response = await fetch(`${address}/${route}`, { signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200); assert.deepEqual(await response.json(), body);
    }
    const worker = spawnSync(process.execPath, ['dist/app/worker.js', '--check'], {
      env: { ...process.env, CM_DATABASE_PATH: path, CM_TENANT_ID: 'synthetic-org', CM_LOCATION_ID: 'store-1' }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(worker.status, 0);
    assert.deepEqual(JSON.parse(worker.stdout), { status: 'ready', mode: 'preflight_only', jobsEnabled: false });
    assert.equal(db.prepare('SELECT count(*) n FROM outbox_jobs').get().n, 0);
    return { status: 'passed', reason: 'FRESH_DATABASE_API_WORKER_PREFLIGHT', externalEffectsEnabled: false };
  } catch (error) { return failure(error); }
  finally { if (api) await api.close(); if (db?.open) db.close(); }
}

const args = process.argv.slice(2);
let result;
if (args.length === 2 && args[0] === '--probe') result = probe(args[1]);
else if (!args.length) result = await smoke();
else result = { status: 'failed', reason: 'INVALID_ARGUMENTS' };
console.log(JSON.stringify(result));
process.exitCode = result.status === 'passed' ? 0 : result.status === 'blocked' ? 2 : 1;
