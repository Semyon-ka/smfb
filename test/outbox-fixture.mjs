import { mkdtempSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../src/database/open.mjs';
import { Outbox } from '../dist/platform/outbox.js';
import { executeSessionCommand } from '../dist/access/sessions.js';
import { setupAccess, assign, assignment, command, itemDefinition, storedItem, tenantId, staffId, itemId, quiet } from './access-fixture.mjs';

export const context = Object.freeze({ tenantId, locationId: 'store-1' });
export const kind = 'synthetic.item.notify';
export const definitions = [{ kind, permissions: ['section.stock', 'stock.correct'], authorize(db, ctx, job) {
  const item = storedItem(db, ctx, job.objectId);
  return !!item && item.locationId === ctx.locationId && item.version === job.objectVersion && job.routeRevision === 'synthetic-route-v1';
} }];
export function fixture(t, observer) {
  const observe = stage => { try { if (typeof observer === 'function') observer(stage); } catch {} };
  observe('setup.begin');
  mkdirSync('.local/tests', { recursive: true });
  const dir = mkdtempSync(resolve('.local/tests/outbox-')), path = resolve(dir, 'test.sqlite');
  try { observer?.setDatabase?.(path); } catch {}
  observe('setup.directory'); observe('setup.open.begin');
  const db = openDatabase(path, { initialize: true }); observe('setup.open.end');
  t.after(() => { observe('cleanup.db.begin'); if (db.open) db.close(); observe('cleanup.db.end'); });
  const sessions = setupAccess(db, observe);
  const assignmentId = randomUUID();
  observe('setup.assign.begin'); assign(db, sessions.admin, assignment(staffId), assignmentId); observe('setup.assign.end');
  observe('outbox.begin'); const outbox = new Outbox(db, context, definitions); observe('outbox.end'); observe('setup.end');
  return { db, dir, path, sessions, assignmentId, outbox };
}
export function enqueue(f, options = {}) {
  const cmd = options.command ?? command('stock.test.edit', itemId, 1, { name: 'synthetic queued edit' });
  const definition = itemDefinition();
  const apply = definition.apply;
  definition.apply = (db, ctx, input) => {
    apply(db, ctx, input);
    f.outbox.enqueue(ctx, options.sourceCommand ? options.sourceCommand(input) : input, kind, options.routeRevision ?? 'synthetic-route-v1');
    options.afterEnqueue?.();
  };
  if (options.project) definition.project = options.project;
  return { cmd, result: executeSessionCommand(f.db, f.sessions.staff, 'store-1', cmd, definition, quiet) };
}
export const row = (db, id) => db.prepare('SELECT * FROM outbox_jobs WHERE tenant_id=? AND id=?').get(tenantId, id);
export function expire(db, id) {
  db.prepare('UPDATE outbox_jobs SET lease_until=1 WHERE tenant_id=? AND id=?').run(tenantId, id);
}
