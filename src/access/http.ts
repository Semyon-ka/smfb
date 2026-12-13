import { createHmac, createSecretKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import cookie from '@fastify/cookie';
import session from '@fastify/session';
import type { Database } from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AuthBusyError, reserveLoginAttempt, verifyCredentials } from './auth.js';
import { issueSession, readPrincipal, revokeAllSessions, SESSION_TTL_MS, SqliteSessionStore } from './sessions.js';
import { CommandError } from '../platform/commands.js';
import { isPublicShellPath } from '../ui/shell/paths.js';
import { isStaffV71Path } from '../ui/shell/staff-api.js';
import { isPublicTodayPath } from '../catalog/today/http.js';
import { STORE_CANCEL_PATH, STORE_LOOKUP_PATH, STORE_MEMBER_PATH, STORE_ORDER_PATH, STORE_ORDER_PATH_V2, STORE_QUOTE_PATH, STORE_REVOCATION_PATH } from '../store-pair/http.js';

declare module 'fastify' {
  interface Session { authenticated?: boolean }
  interface FastifyContextConfig { mediaUpload?: boolean; storePairSigned?: boolean }
}
export type AuthOptions = Readonly<{ origin: string; secret: string; localHttp?: boolean }>;
function authConfiguration(options: AuthOptions) {
  // Trusted configuration still has an exact shape; do not evaluate accessors or retain mutable caller objects.
  try {
    if (!options || Object.getPrototypeOf(options) !== Object.prototype || Object.keys(options).some(key => !['origin', 'secret', 'localHttp'].includes(key))) throw new Error();
    const own = Object.getOwnPropertyDescriptors(options);
    if (Object.values(own).some(value => !Object.hasOwn(value, 'value'))) throw new Error();
    const origin: unknown = own.origin?.value, secret: unknown = own.secret?.value, localHttp: unknown = own.localHttp?.value;
    if (typeof origin !== 'string' || typeof secret !== 'string' || (Object.hasOwn(own, 'localHttp') && typeof localHttp !== 'boolean')) throw new Error();
    const url = new URL(origin);
    const local = localHttp === true && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.origin !== origin || url.username || url.password || (!local && url.protocol !== 'https:') ||
        (localHttp === true && !local) || !/^[0-9a-f]{64}$/i.test(secret)) throw new Error();
    return Object.freeze({ origin, secret, secure: !local, cookieName: local ? 'cm-local-session' : '__Host-cm-session' });
  } catch { throw new Error('INVALID_AUTH_CONFIGURATION'); }
}
export function validateAuthOptions(options: AuthOptions) {
  const { secure, cookieName } = authConfiguration(options);
  return { secure, cookieName };
}

export function installAuth(api: FastifyInstance, db: Database, tenantId: string, options?: AuthOptions, requireStaffV71 = false): KeyObject | undefined {
  const settings = options ? authConfiguration(options) : null;
  if (settings) {
    api.register(cookie);
    api.register(session, { secret: settings.secret, cookieName: settings.cookieName,
      cookie: { path: '/', httpOnly: true, sameSite: 'strict', secure: settings.secure },
      store: new SqliteSessionStore(db), rolling: false, saveUninitialized: false,
    });
  }
  const authorize = (request: FastifyRequest, reply: FastifyReply) => {
    const path = request.routeOptions.url;
    if (!path) return;
    const staffV71 = isStaffV71Path(request.originalUrl);
    // This route authenticates the exact raw request with the separately pinned Store key.
    const signedStore = request.routeOptions.config.storePairSigned === true && (
      (request.method === 'POST' && [STORE_REVOCATION_PATH, STORE_QUOTE_PATH, STORE_ORDER_PATH, STORE_CANCEL_PATH, STORE_MEMBER_PATH, STORE_ORDER_PATH_V2, STORE_ORDER_PATH_V2 + '/cancel'].includes(path)) ||
      (request.method === 'GET' && [STORE_LOOKUP_PATH, STORE_ORDER_PATH_V2 + '/:requestId'].includes(path)));
    if (signedStore || (['/health', '/ready'].includes(path) && ['GET', 'HEAD'].includes(request.method)) ||
        isPublicShellPath(path, request.method) || isPublicTodayPath(path, request.method)) {
      if (staffV71) return reply.code(404).send({ error: 'NOT_FOUND' });
      return;
    }
    // The prefix selects a wire contract; it grants no authentication or authorization.
    if (requireStaffV71 && !staffV71) return reply.code(409).send({ error: 'STAFF_CLIENT_VERSION_REQUIRED' });
    if (!settings) return reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
    if (settings.secure && request.protocol !== 'https') return reply.code(403).send({ error: 'SECURE_TRANSPORT_REQUIRED' });
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      // Browser-only API: same-site is not enough. No fallback to Host/proxy headers.
      if (request.headers.origin !== settings.origin) return reply.code(403).send({ error: 'ORIGIN_REJECTED' });
      const upload = request.method === 'PUT' && path === '/media/:id/content' && request.routeOptions.config.mediaUpload === true;
      const contentType = request.headers['content-type'] ?? '';
      if (upload ? !/^application\/octet-stream$/i.test(contentType) : !/^application\/json(?:\s*;|$)/i.test(contentType)) {
        return reply.code(415).send({ error: upload ? 'BINARY_REQUIRED' : 'JSON_REQUIRED' });
      }
    }
    if (path === '/auth/login' && request.method === 'POST') return;
    const principal = readPrincipal(db, request.session.sessionId);
    if (!principal || principal.tenantId !== tenantId) return reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
  };
  // Sessions load in onRequest. Reject before buffering, then re-check after a slow upload.
  api.addHook('preParsing', async (request, reply, payload) => { await authorize(request, reply); return payload; });
  api.addHook('preHandler', async (request, reply) => authorize(request, reply));
  if (!settings) return; // Explicitly closed unless a trusted origin + signing secret are supplied.

  api.post('/auth/login', async (request, reply) => {
    const data = request.body;
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 2 ||
        !('login' in data) || !('password' in data) || typeof data.login !== 'string' || typeof data.password !== 'string' ||
        data.login.length > 128 || data.password.length > 128) return reply.code(400).send({ error: 'INVALID_LOGIN_INPUT' });
    if (!reserveLoginAttempt(db, { tenantId, login: data.login, ip: request.ip })) return reply.code(429).send({ error: 'LOGIN_TEMPORARILY_LIMITED' });
    try {
      const verified = await verifyCredentials(db, tenantId, data.login, data.password);
      if (!verified) return reply.code(401).send({ error: 'INVALID_CREDENTIALS' });
      await request.session.regenerate(); // A successful login never adopts a previous (possibly fixed) id.
      const now = Date.now();
      issueSession(db, request.session.sessionId, verified, now);
      request.session.set('authenticated', true);
      request.session.options({ expires: new Date(now + SESSION_TTL_MS) });
      await request.session.save();
      return { actorId: verified.actorId, tenantId: verified.tenantId };
    } catch (error) {
      if (error instanceof AuthBusyError) return reply.code(429).send({ error: 'LOGIN_TEMPORARILY_LIMITED' });
      if (error instanceof CommandError && error.code === 'AUTHENTICATION_REQUIRED') return reply.code(401).send({ error: 'INVALID_CREDENTIALS' });
      throw error;
    }
  });
  api.get('/auth/me', (request, reply) => {
    const principal = readPrincipal(db, request.session.sessionId);
    return principal ?? reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
  });
  for (const all of [false, true]) {
    api.post(all ? '/auth/logout-all' : '/auth/logout', async (request, reply) => {
      if (all) {
        const principal = readPrincipal(db, request.session.sessionId);
        if (!principal) return reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
        revokeAllSessions(db, principal.tenantId, principal.actorId, request.session.sessionId);
      }
      await request.session.destroy();
      reply.clearCookie(settings.cookieName, { path: '/', httpOnly: true, sameSite: 'strict', secure: settings.secure });
      // Browser stores introduced later must clear user-scoped drafts on logout/login (SEC-02, UI task).
      return { status: 'signed_out' };
    });
  }
  // Keep staff-account intent fingerprints independent of the cookie-signing use of this root key.
  return createSecretKey(createHmac('sha256', Buffer.from(settings.secret, 'hex')).update('smfb-staff-account-intent-key-v1\0').digest());
}
