import { executeCommand } from '../dist/platform/commands.js';
import { migrate } from '../dist/database/migrate.js';
import { seedSynthetic } from '../dist/database/seed.js';

export const context = { tenantId: 'synthetic-org', locationId: 'store-1', actorId: 'staff-a' };
export const command = {
  schemaVersion: 1, commandId: '00000000-0000-4000-8000-000000000001',
  type: 'synthetic.adjust.v1', objectId: '00000000-0000-4000-8000-000000000010',
  expectedVersion: 0, payload: { value: 1 },
};

export function setup(db) {
  migrate(db); seedSynthetic(db);
  db.exec(`CREATE TABLE command_test_objects (
    tenant_id TEXT, location_id TEXT, id TEXT, version INTEGER, value INTEGER,
    PRIMARY KEY(tenant_id,location_id,id)
  ) STRICT;
  CREATE TABLE command_test_access (
    tenant_id TEXT, location_id TEXT, actor_id TEXT, can_write INTEGER, can_read_private INTEGER,
    PRIMARY KEY(tenant_id,location_id,actor_id)
  ) STRICT;
  CREATE TABLE command_test_effects (tenant_id TEXT, object_id TEXT) STRICT;`);
  db.prepare('INSERT INTO organizations (id,name) VALUES (?,?)').run('tenant-b', 'Synthetic B');
  db.prepare('INSERT INTO locations (tenant_id,id,kind,name) VALUES (?,?,?,?)').run('tenant-b', 'store-1', 'store', 'Synthetic B');
  for (const [tenant, location, actor] of [['synthetic-org', 'store-1', 'staff-a'], ['synthetic-org', 'store-1', 'staff-b'], ['synthetic-org', 'warehouse-1', 'staff-a'], ['tenant-b', 'store-1', 'staff-a']]) {
    db.prepare('INSERT INTO command_test_access VALUES (?,?,?,1,1)').run(tenant, location, actor);
  }
}

export function definition(afterEffect = () => {}) {
  return {
    type: command.type,
    validate(payload) {
      return Number.isSafeInteger(payload.value) && payload.value >= 0 && Object.keys(payload).every(k => ['value', 'metadata'].includes(k));
    },
    authorize(db, actor) {
      return db.prepare('SELECT can_write n FROM command_test_access WHERE tenant_id=? AND location_id=? AND actor_id=?').get(actor.tenantId, actor.locationId, actor.actorId)?.n === 1;
    },
    read(db, actor, input) {
      const row = db.prepare('SELECT version,value FROM command_test_objects WHERE tenant_id=? AND location_id=? AND id=?').get(actor.tenantId, actor.locationId, input.objectId);
      return row ? { version: row.version, data: { value: row.value, privateNote: 'SYNTHETIC_PRIVATE' } } : null;
    },
    apply(db, actor, input, current) {
      if (current) db.prepare('UPDATE command_test_objects SET value=?,version=version+1 WHERE tenant_id=? AND location_id=? AND id=?').run(input.payload.value, actor.tenantId, actor.locationId, input.objectId);
      else db.prepare('INSERT INTO command_test_objects VALUES (?,?,?,1,?)').run(actor.tenantId, actor.locationId, input.objectId, input.payload.value);
      db.prepare('INSERT INTO command_test_effects VALUES (?,?)').run(actor.tenantId, input.objectId);
      afterEffect();
    },
    project(db, actor, _input, data) {
      const allowed = db.prepare('SELECT can_read_private n FROM command_test_access WHERE tenant_id=? AND location_id=? AND actor_id=?').get(actor.tenantId, actor.locationId, actor.actorId)?.n === 1;
      return allowed ? data : { value: data.value };
    },
  };
}
export function run(db, input = command, actor = context, handler = definition()) {
  return executeCommand(db, actor, input, handler);
}
