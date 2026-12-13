import type { LocalContext } from '../../app/context.js';
import { exact } from '../../stock/schema.js';
import { localPhotoHash } from './photo-path.js';

export type Site = Readonly<{
  origin: string;
  siteId: string;
  profile: 'standalone_smfb' | 'connected_store';
}>;
export type Scope = Readonly<Site & Pick<LocalContext, 'tenantId' | 'locationId'>>;
type PublicationVersion = Readonly<{ generation: string; revision: string }>;
export type Publication = Readonly<{
  scope: Scope;
  enabled: boolean;
  generation: string;
  minimumRevision: string;
  published: Readonly<{
    generation: string;
    snapshot: unknown;
    // Exact URLs from the public media registry for this scope and publication.
    photoUrls: ReadonlySet<string>;
  }> | null;
}>;

export type TodaySource = Readonly<Site & {
  // Resolve configuration, revision floor, snapshot and media in one trusted read.
  read(scope: Scope): Publication | null;
  // Standalone Core-bound mode. Resolve private instance bindings for this exact publication.
  readCoreOfferBindings?(scope: Scope, version: PublicationVersion): Readonly<PublicationVersion & {
    scope: Scope;
    bouquetIdByOfferId: ReadonlyMap<string, string>;
  }> | null;
  // Trusted local bytes. Recheck scope, publication, generation, expiry and URL admission atomically with retrieval.
  // If version is supplied, read only from that exact generation and revision.
  // Return only normalized WebP for the exact hash. The route also verifies membership, type, size and digest.
  readPhoto?(scope: Scope, hash: string, version?: PublicationVersion): Buffer | null;
}>;

export const decimal = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value);
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

function utc(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : NaN;
}

function publicPhoto(value: unknown, urls: ReadonlySet<string>, scope: Scope): value is string {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#]/.test(value) || !urls.has(value) ||
      !/^[\x21-\x7e]+$/.test(value) || /[\\<>"{}|^`]|%(?![0-9a-f]{2})/i.test(value)) return false;
  const url = URL.parse(value);
  return !!url && !url.username && !url.password && !url.hash &&
    (url.origin !== scope.origin || localPhotoHash(value, scope.origin, scope.locationId) !== null);
}

export function snapshotFor(publication: Publication, locationId: string, now: number) {
  const { enabled, generation, minimumRevision, published } = publication;
  if (!enabled || !published || published.generation !== generation ||
      !/^[A-Za-z0-9._-]+$/.test(generation) || !decimal(minimumRevision)) return null;

  const body = published.snapshot;
  if (!exact(body, ['schemaVersion', 'locationId', 'revision', 'capturedAt', 'expiresAt', 'offers']) ||
      body.schemaVersion !== '1.0' || body.locationId !== locationId || !decimal(body.revision) ||
      BigInt(body.revision) < BigInt(minimumRevision) || typeof body.capturedAt !== 'string' ||
      typeof body.expiresAt !== 'string' || !(utc(body.capturedAt) <= now && now < utc(body.expiresAt)) ||
      !Array.isArray(body.offers)) return null;

  const seen = new Set<string>();
  const offers: { offerId: string; title: string; sizeLabel: string | null; photoUrl: string;
    price: { minor: string; currency: 'RUB' } | null }[] = [];
  for (const offer of body.offers) {
    if (!exact(offer, ['offerId', 'title', 'sizeLabel', 'photoUrl', 'price']) || !text(offer.offerId) ||
        seen.has(offer.offerId) || !text(offer.title) || !(offer.sizeLabel === null || text(offer.sizeLabel)) ||
        !publicPhoto(offer.photoUrl, published.photoUrls, publication.scope)) return null;
    let price: { minor: string; currency: 'RUB' } | null = null;
    if (offer.price !== null) {
      if (!exact(offer.price, ['minor', 'currency']) || !decimal(offer.price.minor) || offer.price.currency !== 'RUB') return null;
      price = { minor: offer.price.minor, currency: 'RUB' };
    }
    seen.add(offer.offerId);
    offers.push({ offerId: offer.offerId, title: offer.title, sizeLabel: offer.sizeLabel, photoUrl: offer.photoUrl,
      price });
  }
  return { schemaVersion: '1.0', locationId, revision: body.revision, capturedAt: body.capturedAt, expiresAt: body.expiresAt, offers };
}
