import { createHash } from 'node:crypto';
import { digest, MEDIA_LIMITS } from '../../media/image.js';
import type { Database } from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { LocalContext } from '../../app/context.js';
import { eligibleReadyBouquetIds } from '../../orders/ready-bouquets.js';
import { isUuid } from '../../stock/schema.js';
import { snapshotFor } from './snapshot.js';
import type { Scope, TodaySource } from './snapshot.js';
import { TODAY_PHOTO_ROUTE, photoHash, todayPhotoPath } from './photo-path.js';
import { todayPage } from './page.js';
import { todayCss, todayScript } from './page-assets.js';
export type { TodaySource } from './snapshot.js';

const TODAY_PATH = '/public/today/:locationId';
const PAGE_PATH = '/points/:locationId';
const assets = [['/public/today.css', 'text/css; charset=utf-8', todayCss],
  ['/public/today.js', 'text/javascript; charset=utf-8', todayScript]] as const;

const sameScope = (left: Scope, right: Scope) => left.tenantId === right.tenantId && left.locationId === right.locationId &&
  left.siteId === right.siteId && left.profile === right.profile && left.origin === right.origin;

export function isPublicTodayPath(path: string, method: string): boolean {
  return (method === 'GET' || method === 'HEAD') &&
    (path === TODAY_PATH || path === TODAY_PHOTO_ROUTE || path === PAGE_PATH || assets.some(([asset]) => asset === path));
}

export function installToday(api: FastifyInstance, db: Database, context: LocalContext, source: TodaySource): void {
  const { origin, siteId, profile, read, readCoreOfferBindings } = source;
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || !siteId.trim() ||
      (profile !== 'standalone_smfb' && profile !== 'connected_store') ||
      (readCoreOfferBindings && profile !== 'standalone_smfb') ||
      context.locationKind !== 'store') throw new Error('INVALID_TODAY_SCOPE');
  const scope = Object.freeze({ origin, siteId, profile, tenantId: context.tenantId, locationId: context.locationId });

  if (profile === 'standalone_smfb') for (const [path, type, body] of assets) {
    api.get(path, (request, reply) => request.headers.host?.toLowerCase() === url.host
      ? reply.type(type).send(body) : reply.code(404).send({ error: 'NOT_FOUND' }));
  }

  const currentSnapshot = (now: number) => {
    try {
      const publication = read(scope);
      if (!publication || !sameScope(scope, publication.scope)) return null;
      const snapshot = snapshotFor(publication, scope.locationId, now);
      if (!snapshot) return null;
      const version = Object.freeze({ generation: publication.generation, revision: snapshot.revision });
      if (!readCoreOfferBindings) return { version, snapshot };
      const bindings = readCoreOfferBindings(scope, version);
      if (!bindings || !sameScope(scope, bindings.scope) ||
          bindings.generation !== version.generation || bindings.revision !== version.revision) return null;
      const bouquetIds = snapshot.offers.map(offer => bindings.bouquetIdByOfferId.get(offer.offerId));
      if (!bouquetIds.every(isUuid)) return null;
      const privateIds = new Set(Array.from(bindings.bouquetIdByOfferId.values(), id => id.toLowerCase()));
      if (snapshot.offers.some(offer => privateIds.has(offer.offerId.trim().toLowerCase()))) return null;
      const eligible = eligibleReadyBouquetIds(db, scope, bouquetIds);
      return { version, snapshot: { ...snapshot, offers: snapshot.offers.filter((_, index) => eligible.has(bouquetIds[index]!)) } };
    } catch { return null; }
  };

  type TodayRoute = { Params: { locationId: string }; Querystring: Record<string, unknown> };
  const handler = (request: FastifyRequest<TodayRoute>, reply: FastifyReply) => {
    const page = request.routeOptions.url === PAGE_PATH;
    if (request.headers.host?.toLowerCase() !== url.host ||
        request.params.locationId !== scope.locationId || Object.keys(request.query).length) {
      return reply.code(404).send({ error: 'NOT_FOUND' });
    }
    const now = Date.now();
    const render = (snapshot: ReturnType<typeof snapshotFor>) => {
      const origins = [...new Set(snapshot?.offers.map(offer => new URL(offer.photoUrl).origin)
        .filter(photoOrigin => !photoOrigin.includes(';')).map(photoOrigin => photoOrigin === origin ? "'self'" : photoOrigin))];
      const imgPolicy = origins.length ? origins.join(' ') : "'none'";
      const csp = "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; " +
        "img-src " + imgPolicy + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
      return reply.code(snapshot ? 200 : 503).header('content-security-policy', csp)
        .header('referrer-policy', 'no-referrer').header('x-frame-options', 'DENY').type('text/html; charset=utf-8')
        .send(todayPage(snapshot, now, '/points/' + encodeURIComponent(scope.locationId), origin));
    };
    const unavailable = () => page ? render(null) : reply.code(503).send({ error: 'TODAY_UNAVAILABLE' });
    const current = currentSnapshot(now);
    if (!current) return unavailable();
    const { version, snapshot } = current;
    if (page) return render(snapshot);

    const etag = '"' + createHash('sha256').update(JSON.stringify([scope, version.generation, snapshot])).digest('hex') + '"';
    reply.header('x-smfb-publication-generation', version.generation).header('etag', etag);
    const match = request.headers['if-none-match']?.split(',').map(value => value.trim());
    return match?.some(value => value === etag || value === 'W/' + etag)
      ? reply.code(304).send()
      : reply.send(snapshot);
  };
  const readPhoto = source.readPhoto;
  let photoDownloads = 0;
  if (readPhoto) api.get<{ Params: { locationId: string; hash: string }; Querystring: Record<string, unknown> }>(
    TODAY_PHOTO_ROUTE, (request, reply) => {
      const missing = () => reply.code(404).send({ error: 'NOT_FOUND' });
      const { locationId, hash } = request.params;
      if (request.headers.host?.toLowerCase() !== url.host || locationId !== scope.locationId ||
          !photoHash(hash) || Object.keys(request.query).length) return missing();
      if (photoDownloads >= 4) return reply.code(503).send({ error: 'TODAY_UNAVAILABLE' });
      const current = currentSnapshot(Date.now());
      const photoUrl = origin + todayPhotoPath(locationId, hash);
      if (!current?.snapshot.offers.some(offer => offer.photoUrl === photoUrl)) return missing();
      let bytes: Buffer | null;
      try { bytes = readPhoto(scope, hash, readCoreOfferBindings ? current.version : undefined); }
      catch { return reply.code(503).send({ error: 'TODAY_UNAVAILABLE' }); }
      if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > MEDIA_LIMITS.outputBytes ||
          bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP' ||
          digest(bytes) !== hash) return missing();
      photoDownloads++;
      const timer = setTimeout(() => reply.raw.destroy(), 10000).unref();
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        photoDownloads--;
      };
      reply.raw.once('finish', release).once('close', release).once('error', release);
      return reply.header('referrer-policy', 'no-referrer').type('image/webp').send(bytes);
    });
  api.get<TodayRoute>(TODAY_PATH, handler);
  if (profile === 'standalone_smfb') api.get<TodayRoute>(PAGE_PATH, handler);
}
