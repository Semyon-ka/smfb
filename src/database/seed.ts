import type { Database } from 'better-sqlite3';
import { assertSchema } from './migrate.js';
import { transaction } from './transaction.js';

const organizations = [{ id: 'synthetic-org', name: 'Учебная организация — не реальные данные' }];
const locations = [
  { tenant_id: 'synthetic-org', id: 'store-1', kind: 'store', name: 'Учебный магазин' },
  { tenant_id: 'synthetic-org', id: 'warehouse-1', kind: 'warehouse', name: 'Учебный склад' },
];

export function seedSynthetic(db: Database): void {
  transaction(db, () => {
    assertSchema(db);
    const existingOrganizations = db.prepare('SELECT id,name FROM organizations ORDER BY id').all();
    const existingLocations = db.prepare('SELECT tenant_id,id,kind,name FROM locations ORDER BY tenant_id,id').all();
    if (existingOrganizations.length || existingLocations.length) {
      if (JSON.stringify(existingOrganizations) === JSON.stringify(organizations) && JSON.stringify(existingLocations) === JSON.stringify(locations)) return;
      throw new Error('SEED_CONFLICT');
    }
    const addOrganization = db.prepare('INSERT INTO organizations (id,name) VALUES (@id,@name)');
    const addLocation = db.prepare('INSERT INTO locations (tenant_id,id,kind,name) VALUES (@tenant_id,@id,@kind,@name)');
    organizations.forEach((row) => addOrganization.run(row));
    locations.forEach((row) => addLocation.run(row));
  });
}
