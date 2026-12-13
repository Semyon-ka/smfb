import { randomBytes, randomUUID } from 'node:crypto';
import { migrate } from '../dist/database/migrate.js';
import { seedSynthetic } from '../dist/database/seed.js';
import { issueSession, executeSessionCommand } from '../dist/access/sessions.js';
import { bootstrapAdministrator, assignmentCommand } from '../dist/access/assignments.js';
import { requirePermissions, requireObject, projectFields, assertWritableFields } from '../dist/access/policy.js';

export const tenantId = 'synthetic-org', otherTenant = 'synthetic-other';
export const adminId = '50000000-0000-0000-0000-000000000001';
export const staffId = '50000000-0000-0000-0000-000000000002';
export const itemId = '60000000-0000-0000-0000-000000000001';
export const hiddenId = '60000000-0000-0000-0000-000000000002';
export const quiet = { diagnosticSink: () => {} };
export const command = (type, objectId, expectedVersion, payload) => ({ schemaVersion: 1, commandId: randomUUID(), type, objectId, expectedVersion, payload });
export function setupAccess(db, observer) {
  // Optional synchronous test observation must not change setup results or errors.
  const observe = stage => { try { if (typeof observer === 'function') observer(stage); } catch {} };
  observe('setup.migrate.begin'); migrate(db); observe('setup.migrate.end');
  observe('setup.seed.begin'); seedSynthetic(db); observe('setup.seed.end');
  observe('setup.scaffold.begin');
  db.prepare('INSERT INTO organizations VALUES (?,?)').run(otherTenant, 'Synthetic other');
  db.prepare('INSERT INTO locations VALUES (?,?,?,?)').run(tenantId, 'store-2', 'store', 'Synthetic second');
  db.prepare('INSERT INTO locations VALUES (?,?,?,?)').run(otherTenant, 'store-1', 'store', 'Synthetic other store');
  observe('setup.scaffold.end');
  const sessions = {}; observe('setup.sessions.begin');
  for (const [key, tenant, id] of [['admin', tenantId, adminId], ['staff', tenantId, staffId], ['other', otherTenant, staffId]]) {
    // These synthetic internal principals cannot log in with a password. HTTP password behavior is tested separately.
    const hash = 'SYNTHETIC_NO_HTTP_PASSWORD';
    db.prepare('INSERT INTO staff_accounts (tenant_id,id,login,password_hash,created_at) VALUES (?,?,?,?,?)').run(tenant, id, key+'.staff', hash, Date.now());
    const token = randomBytes(32).toString('hex'); sessions[key] = token;
    issueSession(db, token, { tenantId: tenant, actorId: id, epoch: 0, passwordHash: hash });
  }
  observe('setup.sessions.end'); observe('setup.bootstrap.begin');
  bootstrapAdministrator(db, { tenantId, locationId: 'store-1', actorId: adminId }, 'Synthetic initial administrator', quiet);
  observe('setup.bootstrap.end'); observe('setup.items.begin');
  db.exec(`CREATE TABLE policy_test_items (
    tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
    name TEXT NOT NULL, retail INTEGER NOT NULL, purchase INTEGER NOT NULL,
    PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,location_id) REFERENCES locations(tenant_id,id)
  ) STRICT;`);
  for (const [tenant, location, id, name] of [[tenantId,'store-1',itemId,'visible'], [tenantId,'store-2',hiddenId,'other-point'], [otherTenant,'store-1',itemId,'other-tenant']]) {
    db.prepare('INSERT INTO policy_test_items VALUES (?,?,?,1,?,300,100)').run(tenant, location, id, name);
  }
  observe('setup.items.end');
  return sessions;
}
export const assignment = (accountId, role = 'florist', allow = [], deny = [], enabled = true) => ({ accountId, role, allow, deny, enabled, reason: 'Synthetic assignment change' });
export function assign(db, sessionId, payload, id = randomUUID(), version = 0) {
  return executeSessionCommand(db, sessionId, 'store-1', command('access.assignment.set', id, version, payload), assignmentCommand, quiet);
}
export function storedItem(db, context, id) {
  const row = db.prepare('SELECT * FROM policy_test_items WHERE tenant_id=? AND id=?').get(context.tenantId, id);
  return row ? { id: row.id, tenantId: row.tenant_id, locationId: row.location_id, version: row.version, data: { name: row.name, retail: row.retail, purchase: row.purchase } } : null;
}
export const itemFields = Object.freeze({ name: [], retail: [], purchase: ['purchase.read'] });
export function itemDefinition(onApply) {
  return {
    type: 'stock.test.edit',
    validate: payload => Object.values(payload).every(value => typeof value === 'number' || typeof value === 'string'),
    authorize(db, ctx, cmd) {
      requirePermissions(db, ctx, ['section.stock', 'stock.correct']);
      requireObject(ctx, cmd.objectId, storedItem(db, ctx, cmd.objectId));
      assertWritableFields(db, ctx, cmd.payload, { name: [], retail: ['prices.write'], purchase: ['purchase.write'] });
      return true;
    },
    read: (db, ctx, cmd) => { const row = storedItem(db, ctx, cmd.objectId); return row ? { version: row.version, data: row.data } : null; },
    apply(db, ctx, cmd) {
      db.prepare('UPDATE policy_test_items SET version=version+1,name=coalesce(?,name),retail=coalesce(?,retail),purchase=coalesce(?,purchase) WHERE tenant_id=? AND location_id=? AND id=?')
        .run(cmd.payload.name ?? null, cmd.payload.retail ?? null, cmd.payload.purchase ?? null, ctx.tenantId, ctx.locationId, cmd.objectId);
      onApply?.();
    },
    project: (db, ctx, cmd, data) => projectFields(db, ctx, data, itemFields),
  };
}
