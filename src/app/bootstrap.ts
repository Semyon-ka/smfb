import { resolve } from 'node:path';
import { openDatabase } from '../database/open.mjs';
import { assertSchema } from '../database/migrate.js';
import { resolveContext } from './context.js';
import { assertRecoveredAccessReady } from '../access/recovery-authorization.js';
import type { ContextSelection } from './context.js';

export type Configuration = ContextSelection & Readonly<{ databasePath: string }>;
export const developmentDatabasePath = resolve('.local/development.sqlite');
export function localConfiguration(): Configuration {
  return {
    databasePath: process.env['CM_DATABASE_PATH'] ?? developmentDatabasePath,
    tenantId: process.env['CM_TENANT_ID'] ?? 'synthetic-org',
    locationId: process.env['CM_LOCATION_ID'] ?? 'store-1',
  };
}

export function bootstrap(configuration: Configuration) {
  const db = openDatabase(configuration.databasePath);
  try {
    assertSchema(db);
    assertRecoveredAccessReady(db);
    const context = resolveContext(db, configuration);
    return { db, context };
  } catch (error) { db.close(); throw error; }
}
