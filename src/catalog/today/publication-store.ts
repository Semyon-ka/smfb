import type { Database } from 'better-sqlite3';
import { CommandError } from '../../platform/commands.js';
import type { TodayPublicationState } from './publication.js';
import type { Scope } from './snapshot.js';

type Key = Scope & { publicationId: string; generation: string };
type Row = { location_id: string; site_id: string; profile: string; origin: string; publication_id: string; generation: string;
  version: number; draft_json: string | null; live_json: string | null };
const scopeWhere = 'tenant_id=@tenantId AND location_id=@locationId AND site_id=@siteId AND profile=@profile';
const identityWhere = scopeWhere + ' AND origin=@origin AND publication_id=@publicationId AND generation=@generation';
const encode = (value: object | null) => value === null ? null : JSON.stringify(value);
function decode<T>(value: string | null): T | null {
  return value === null ? null : JSON.parse(value) as T;
}

export const todayPublicationStore = Object.freeze({
  read(db: Database, scope: Scope, publicationId: string, generation: string): TodayPublicationState | null {
    const row = db.prepare<Key, Row>(`SELECT location_id,site_id,profile,origin,publication_id,generation,version,draft_json,live_json
      FROM today_publication_state WHERE (${scopeWhere}) OR (tenant_id=@tenantId AND publication_id=@publicationId)`)
      .get({ ...scope, publicationId, generation });
    if (!row) return null;
    if (row.location_id !== scope.locationId || row.site_id !== scope.siteId || row.profile !== scope.profile ||
        row.origin !== scope.origin || row.publication_id !== publicationId || row.generation !== generation)
      throw new CommandError('FORBIDDEN');
    return { version: row.version, draft: decode(row.draft_json), live: decode(row.live_json) };
  },

  // The caller supplies the same open product writer as the command receipt and audit.
  write(db: Database, scope: Scope, publicationId: string, generation: string, state: TodayPublicationState): void {
    if (!db.inTransaction) throw new CommandError('INTERNAL_ERROR');
    const inputs = { ...scope, publicationId, generation, version: state.version,
      previousVersion: state.version - 1, draft: encode(state.draft), live: encode(state.live) };
    const result = state.version === 1
      ? db.prepare(`INSERT INTO today_publication_state (tenant_id,location_id,site_id,profile,origin,publication_id,generation,version,draft_json,live_json)
          VALUES (@tenantId,@locationId,@siteId,@profile,@origin,@publicationId,@generation,@version,@draft,@live)`).run(inputs)
      : db.prepare(`UPDATE today_publication_state SET version=@version,draft_json=@draft,live_json=@live
          WHERE ${identityWhere} AND version=@previousVersion`).run(inputs);
    if (result.changes !== 1) throw new CommandError('INTERNAL_ERROR');
  },
});
