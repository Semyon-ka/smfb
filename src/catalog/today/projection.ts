import type { Database } from 'better-sqlite3';
import type { ContextSelection } from '../../app/context.js';
import { migrate } from '../../database/migrate.js';
import { transaction } from '../../database/transaction.js';
import { digest, MEDIA_LIMITS, normalizeImage } from '../../media/image.js';
import { todayPhotoPath, photoHash, localPhotoHash } from './photo-path.js';
import { decimal, snapshotFor } from './snapshot.js';
import type { Publication, Scope, Site, TodaySource } from './snapshot.js';

const migrations = [{
  version: 1,
  name: 'today_projection',
  sql: `CREATE TABLE today_publications (
    scope TEXT NOT NULL,
    generation TEXT NOT NULL,
    revision TEXT NOT NULL,
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
    PRIMARY KEY (scope, generation)
  ) STRICT;`,
}, {
  version: 2,
  name: 'today_public_photos',
  sql: `CREATE TABLE today_public_photos (
    scope TEXT NOT NULL,
    generation TEXT NOT NULL,
    hash TEXT NOT NULL CHECK(length(hash)=64),
    body BLOB NOT NULL CHECK(length(body)>0),
    PRIMARY KEY (scope, generation, hash)
  ) STRICT;`,
}] as const;

type Authority = Readonly<Pick<Publication, 'enabled' | 'generation' | 'minimumRevision'> & {
  photoUrls: ReadonlySet<string>;
}>;
type Row = Readonly<{ revision: string; snapshot: string }>;

const scopeKey = (scope: Scope) =>
  JSON.stringify([scope.tenantId, scope.siteId, scope.profile, scope.locationId]);

// The caller opens a dedicated projection DB, outside any restored product snapshot.
export function openTodayProjection(
  db: Database,
  selection: ContextSelection,
  site: Site,
  readAuthority: (scope: Scope) => Authority | null,
) {
  migrate(db, migrations);
  const scope = Object.freeze({ ...site, tenantId: selection.tenantId, locationId: selection.locationId });
  const key = scopeKey(scope);
  const latest = db.prepare<[string, string], Row>(
    'SELECT revision, snapshot FROM today_publications WHERE scope=? AND generation=?',
  );
  const save = db.prepare(`INSERT INTO today_publications(scope, generation, revision, snapshot) VALUES (?, ?, ?, ?)
    ON CONFLICT(scope, generation) DO UPDATE SET revision=excluded.revision, snapshot=excluded.snapshot`);

  const photos = db.prepare<[string, string, string, number], { body: Buffer }>(
    'SELECT body FROM today_public_photos WHERE scope=? AND generation=? AND hash=? AND length(body)<=?',
  );
  const exists = db.prepare<[string, string, string]>(
    'SELECT 1 FROM today_public_photos WHERE scope=? AND generation=? AND hash=?',
  );
  const approvedPhotos = (authority: Authority) => new Set([...authority.photoUrls].filter(url => {
    const hash = localPhotoHash(url, scope.origin, scope.locationId);
    return !hash || !!exists.get(key, authority.generation, hash);
  }));
  const savePhoto = db.prepare(`INSERT INTO today_public_photos(scope, generation, hash, body) VALUES (?, ?, ?, ?)
    ON CONFLICT(scope, generation, hash) DO NOTHING`);
  const photoUrl = (hash: string) => scope.origin + todayPhotoPath(scope.locationId, hash);

  const source: TodaySource = Object.freeze({
    ...site,
    read(requested) {
      if (requested.origin !== scope.origin || scopeKey(requested) !== key) return null;
      const authority = readAuthority(scope);
      if (!authority?.enabled || !decimal(authority.minimumRevision)) return null;
      const row = latest.get(key, authority.generation);
      if (row && !decimal(row.revision)) return null;
      const snapshot: unknown = row ? JSON.parse(row.snapshot) : null;
      if (row && (!snapshot || typeof snapshot !== 'object' ||
          !('revision' in snapshot) || snapshot.revision !== row.revision)) return null;
      return { scope, enabled: true, generation: authority.generation, minimumRevision: authority.minimumRevision,
        published: row ? { generation: authority.generation, snapshot, photoUrls: approvedPhotos(authority) } : null };
    },
    readPhoto(requested, hash, version) {
      if (!photoHash(hash)) return null;
      return db.transaction(() => {
        const publication = source.read(requested);
        const snapshot = publication && snapshotFor(publication, scope.locationId, Date.now());
        if (!publication || !snapshot?.offers.some(offer => offer.photoUrl === photoUrl(hash)) ||
            (version && (publication.generation !== version.generation || snapshot.revision !== version.revision))) return null;
        const row = photos.get(key, publication.generation, hash, MEDIA_LIMITS.outputBytes);
        return row && digest(row.body) === hash ? row.body : null;
      })();
    },
  });

  // Only the authorized publication owner may call this. There is no public write route.
  const publish = (generation: string, candidate: unknown) => transaction(db, () => {
    const authority = readAuthority(scope);
    if (!authority?.enabled || generation !== authority.generation) return 'unavailable';
    const snapshot = snapshotFor({ scope, ...authority,
      published: { generation, snapshot: candidate, photoUrls: approvedPhotos(authority) } }, scope.locationId, Date.now());
    if (!snapshot) return 'invalid';
    const row = latest.get(key, generation);
    if (row && !decimal(row.revision)) throw new Error('TODAY_PROJECTION_CORRUPT');
    const body = JSON.stringify(snapshot);
    if (row) {
      if (BigInt(snapshot.revision) < BigInt(row.revision)) return 'stale';
      if (snapshot.revision === row.revision) return row.snapshot === body ? 'replayed' : 'conflict';
    }
    save.run(key, generation, snapshot.revision, body);
    return 'applied';
  });

  // Internal staging only. The authorization owner still controls public URL admission.
  const stagePhoto = async (generation: string, input: Buffer) => {
    const allowed = () => {
      const authority = readAuthority(scope);
      return authority?.enabled && authority.generation === generation;
    };
    if (!allowed()) return null;
    const image = await normalizeImage(input);
    return transaction(db, () => {
      if (!allowed()) return null;
      savePhoto.run(key, generation, image.hash, image.bytes);
      return photoUrl(image.hash);
    });
  };

  return Object.freeze({ source, publish, stagePhoto });
}
