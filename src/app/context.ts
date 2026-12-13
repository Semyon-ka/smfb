import type { Database } from 'better-sqlite3';

export type ContextSelection = Readonly<{ tenantId: string; locationId: string }>;
export type LocalContext = ContextSelection & Readonly<{ locationKind: 'store' | 'warehouse' }>;

// Trusted local startup configuration, NOT user authorization.
// The server must derive per-request actor/context from a validated server session.
export function resolveContext(db: Database, selection: ContextSelection): LocalContext {
  if (![selection.tenantId, selection.locationId].every((id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 128)) throw new Error('INVALID_CONTEXT');
  const location = db.prepare<[string, string], { kind: 'store' | 'warehouse' }>('SELECT kind FROM locations WHERE tenant_id=? AND id=?').get(selection.tenantId, selection.locationId);
  if (!location) throw new Error('INVALID_CONTEXT');
  return Object.freeze({ tenantId: selection.tenantId, locationId: selection.locationId, locationKind: location.kind });
}
