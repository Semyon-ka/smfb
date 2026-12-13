import { isAbsolute } from 'node:path';
import type { ContextSelection } from './context.js';
import { exact, isUuid } from '../stock/schema.js';

export function configuredToday(text: string, context: ContextSelection) {
  const invalid = () => { throw new Error('INVALID_TODAY_CONFIGURATION'); };
  if (text.length > 4096 || context.tenantId !== 'synthetic-org' ||
      context.locationId !== 'store-1') return invalid();
  const data: unknown = JSON.parse(text);
  if (!exact(data, ['projectionDatabasePath', 'siteId', 'origin', 'publicationId', 'generation']) ||
      typeof data.projectionDatabasePath !== 'string' || !isAbsolute(data.projectionDatabasePath) ||
      typeof data.siteId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(data.siteId) ||
      typeof data.generation !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(data.generation) ||
      typeof data.origin !== 'string' || !isUuid(data.publicationId)) return invalid();
  const url = URL.parse(data.origin);
  if (!url || url.origin !== data.origin || url.protocol !== 'https:' ||
      !['today.example.test', '127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return invalid();

  const { tenantId, locationId } = context;
  return { projectionDatabasePath: data.projectionDatabasePath, publicationId: data.publicationId,
    generation: data.generation, snapshotTtlMs: 300000,
    scope: { tenantId, locationId, origin: data.origin, siteId: data.siteId, profile: 'standalone_smfb' as const } };
}
