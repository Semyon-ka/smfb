import { createHash, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

type Scope = Readonly<{ tenantId: string; storefrontId: string }>;
export type StoreProofTrust = Readonly<{ kid: string; issuer: string; publicKey: KeyObject }> & Scope;
export type ServiceProof = Readonly<{ jti: string; issuer: string }> & Scope;
type RequestBytes = Readonly<{ method: string; path: string; body: Uint8Array }>;

function decode(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error('INVALID_SERVICE_PROOF');
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) throw new Error('INVALID_SERVICE_PROOF');
  return bytes;
}

export function parseStoreObject(bytes: Buffer): Record<string, unknown> {
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value: unknown = JSON.parse(json);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_SERVICE_PROOF');
  const objects: Set<string>[] = [];
  for (const match of json.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (match[0] === '{') { objects.push(new Set()); continue; }
    if (match[0] === '}') { objects.pop(); continue; }
    if (!/^\s*:/.test(json.slice(match.index + match[0].length))) continue;
    const name: string = JSON.parse(match[0]);
    const names = objects.at(-1);
    if (!names || names.has(name)) throw new Error('INVALID_SERVICE_PROOF');
    names.add(name);
  }
  return value as Record<string, unknown>;
}

export const storeUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function verifyClaims(token: string, trust: StoreProofTrust, request: RequestBytes, nowSeconds: number): Record<string, unknown> {
    if (token.length > 8192 || !Number.isSafeInteger(nowSeconds)
      || !/^[A-Z]+$/.test(request.method) || !/^\/[A-Za-z0-9_/-]+$/.test(request.path)
      || (request.method === 'GET' && request.body.byteLength !== 0)) throw Error();
    const parts = token.split('.');
    const [headerSegment, payloadSegment, signatureSegment] = parts;
    if (parts.length !== 3 || !headerSegment || !payloadSegment || !signatureSegment) throw Error();
    const header = parseStoreObject(decode(headerSegment));
    const signature = decode(signatureSegment);
    if (Object.keys(header).length !== 3 || header.alg !== 'ES256' || header.typ !== 'JWT' || header.kid !== trust.kid
        || trust.publicKey.type !== 'public' || trust.publicKey.asymmetricKeyType !== 'ec'
        || trust.publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1' || signature.length !== 64) throw Error();
    if (!verify('sha256', Buffer.from(headerSegment + '.' + payloadSegment, 'ascii'),
      { key: trust.publicKey, dsaEncoding: 'ieee-p1363' }, signature)) throw Error();
    const claims = parseStoreObject(decode(payloadSegment));
    const { iat, exp } = claims;
    if (claims.iss !== trust.issuer
        || typeof iat !== 'number' || typeof exp !== 'number' || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)
        || iat > nowSeconds || exp <= nowSeconds || exp <= iat || exp - iat > 60
        || claims.method !== request.method || claims.path !== request.path
        || claims.bodySha256 !== createHash('sha256').update(request.body).digest('hex')) throw Error();
    return claims;
}

export function verifyStoreServiceProof(token: string, trust: StoreProofTrust, request: RequestBytes, nowSeconds: number): ServiceProof {
  try {
    const claims = verifyClaims(token, trust, request, nowSeconds);
    if (Object.keys(claims).length !== 8 || claims.aud !== 'smfb-store-service-v1'
      || typeof claims.jti !== 'string' || !storeUuid.test(claims.jti)) throw Error();
    return { jti: claims.jti.toLowerCase(), issuer: trust.issuer, tenantId: trust.tenantId, storefrontId: trust.storefrontId };
  } catch {
    throw new Error('INVALID_SERVICE_PROOF');
  }
}

export function verifyStoreCustomerProof(token: string, trust: StoreProofTrust, request: RequestBytes, nowSeconds: number,
  service: ServiceProof): Readonly<{ issuer: string; subject: string; sessionId: string; epoch: number }> & Scope {
  try {
    const claims = verifyClaims(token, trust, request, nowSeconds);
    const { sub, sid, epoch } = claims;
    if (Object.keys(claims).length !== 11 || claims.aud !== 'smfb-store-customer-v1'
      || trust.tenantId !== service.tenantId || trust.storefrontId !== service.storefrontId
      || typeof claims.serviceJti !== 'string' || claims.serviceJti.toLowerCase() !== service.jti
      || typeof sub !== 'string' || !sub || sub.length > 256
      || typeof sid !== 'string' || !storeUuid.test(sid) || epoch !== 1) throw Error();
    return { issuer: trust.issuer, tenantId: trust.tenantId, storefrontId: trust.storefrontId,
      subject: sub, sessionId: sid.toLowerCase(), epoch };
  } catch {
    throw new Error('INVALID_CUSTOMER_PROOF');
  }
}
