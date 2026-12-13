import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { bootstrap, developmentDatabasePath, localConfiguration } from './bootstrap.js';
import { openDatabase } from '../database/open.mjs';
import { migrate } from '../database/migrate.js';
import { seedSynthetic } from '../database/seed.js';
import { expireRecipientContacts } from '../orders/validation/contact-expiry.js';

const action = process.argv[2];
let db: ReturnType<typeof openDatabase> | undefined;
try {
  if (process.argv.length !== 3 || !['migrate', 'seed', 'expire-recipient-contacts'].includes(action ?? '')) {
    throw new Error('INVALID_DATABASE_ACTION');
  }
  if (action === 'expire-recipient-contacts') {
    const resources = bootstrap(localConfiguration());
    db = resources.db;
    console.log(JSON.stringify({ status: 'expired_recipient_contacts', deleted: expireRecipientContacts(db,resources.context) }));
  } else {
    // Seed deliberately cannot target a configured DB path. No implicit migrate/seed at server startup.
    const path = action === 'seed' ? developmentDatabasePath : localConfiguration().databasePath;
    if (action === 'seed' && process.env['CM_DATABASE_PATH']) throw new Error('SEED_PATH_OVERRIDE_FORBIDDEN');
    if (path === developmentDatabasePath) mkdirSync(dirname(path), { recursive: true });
    db = openDatabase(path, { initialize: action === 'migrate' });
    if (action === 'migrate') console.log(JSON.stringify({ status: 'migrated', applied: migrate(db) }));
    else { seedSynthetic(db); console.log(JSON.stringify({ status: 'seeded', synthetic: true })); }
  }
} catch { console.error('DATABASE_ACTION_FAILED'); process.exitCode = 1; }
finally { if (db?.open) db.close(); }
