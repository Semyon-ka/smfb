import type { Database } from 'better-sqlite3';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { withSessionAccess } from '../access/policy.js';
import { CommandError } from '../platform/commands.js';
import type { DiagnosticSink } from '../platform/logging.js';
import { MEDIA_LIMITS } from './image.js';
import type { CheckedImage } from './image.js';
import { MediaService } from './store.js';
import type { MediaTarget } from './store.js';

// ponytail: one-process bounded HTTP buffers, no queue/multipart/chunk storage. Revisit against
// measured multi-process load; a restart must not reset the durable per-actor request budget.
export const MEDIA_HTTP_LIMITS = Object.freeze({ uploads: 2, downloads: 4, deadlineMs: 10000, requestsPerMinute: 120, uploadsPerMinute: 30 });
let uploads = 0, downloads = 0;
function reserve(db: Database, sessionId: string, locationId: string, upload: boolean): boolean {
  return withSessionAccess(db, sessionId, locationId, ctx => {
    const now = Date.now();
    for (const bucket of upload ? ['request', 'upload'] : ['request']) {
      const limit = bucket === 'upload' ? MEDIA_HTTP_LIMITS.uploadsPerMinute : MEDIA_HTTP_LIMITS.requestsPerMinute;
      const result = db.prepare(`INSERT INTO media_http_limits (tenant_id,actor_id,bucket,attempts,expires_at) VALUES (?,?,?,1,?)
        ON CONFLICT (tenant_id,actor_id,bucket) DO UPDATE SET
          attempts=CASE WHEN expires_at<=? THEN 1 ELSE attempts+1 END,
          expires_at=CASE WHEN expires_at<=? THEN excluded.expires_at ELSE expires_at END
        WHERE expires_at<=? OR attempts<?`).run(ctx.tenantId, ctx.actorId, bucket, now + 60000, now, now, now, limit);
      if (!result.changes) return false;
    }
    return true;
  });
}
function responseSlot(reply: FastifyReply, free: () => void) {
  let released = false;
  const timer = setTimeout(() => reply.raw.destroy(), MEDIA_HTTP_LIMITS.deadlineMs).unref();
  const release = () => { if (!released) { released = true; clearTimeout(timer); free(); } };
  reply.raw.once('finish', release); reply.raw.once('close', release); reply.raw.once('error', release);
  return release;
}

function sendMediaImage(reply: FastifyReply, read: () => CheckedImage) {
  if (downloads >= MEDIA_HTTP_LIMITS.downloads) throw new CommandError('TEMPORARILY_BUSY');
  downloads++;
  const release = responseSlot(reply, () => { downloads--; });
  try {
    const image = read();
    return reply.header('content-type', image.mime).header('content-disposition', 'inline; filename="image.webp"')
      .header('cross-origin-resource-policy', 'same-origin').header('content-security-policy', "default-src 'none'; sandbox").send(image.bytes);
  } catch (error) { release(); throw error; }
}

export function sendMediaPreview(db: Database, sessionId: string, locationId: string, reply: FastifyReply, read: () => CheckedImage) {
  if (!reserve(db, sessionId, locationId, false)) {
    return reply.code(429).header('retry-after', '60').send({ error: 'MEDIA_TEMPORARILY_LIMITED' });
  }
  return sendMediaImage(reply, read);
}

export function installMedia(api: FastifyInstance, db: Database, locationId: string, targets: readonly MediaTarget[], diagnosticSink?: DiagnosticSink): void {
  if (!targets.length) return; // Production domains register their own actual object/child lookup later.
  const media = new MediaService(db, targets);
  api.register(async scope => {
    const active = new WeakMap<object, { controller: AbortController; deadline: number; working: boolean; release: () => void }>();
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MEDIA_LIMITS.inputBytes }, (_request, body, done) => done(null, body));
    scope.addHook('preParsing', async (request, reply, payload) => {
      const upload = request.routeOptions.config.mediaUpload === true;
      if (!reserve(db, request.session.sessionId, locationId, upload)) {
        await reply.code(429).header('retry-after', '60').send({ error: 'MEDIA_TEMPORARILY_LIMITED' }); return payload;
      }
      if (!upload) return payload;
      if (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity') {
        await reply.code(415).send({ error: 'ENCODING_REJECTED' }); return payload;
      }
      const expected = media.uploadSize(request.session.sessionId, locationId, (request.params as { id: string }).id);
      const length = request.headers['content-length'];
      if (length !== undefined && Number(length) > MEDIA_LIMITS.inputBytes) { await reply.code(413).send({ error: 'FILE_TOO_LARGE' }); return payload; }
      if (length !== undefined && (!/^\d+$/.test(length) || Number(length) !== expected)) { await reply.code(400).send({ error: 'FILE_SIZE_MISMATCH' }); return payload; }
      if (uploads >= MEDIA_HTTP_LIMITS.uploads) throw new CommandError('TEMPORARILY_BUSY');
      uploads++;
      let released = false;
      const state = { controller: new AbortController(), deadline: Date.now() + MEDIA_HTTP_LIMITS.deadlineMs, working: false, release: () => {
        if (!released) { released = true; clearTimeout(timer); uploads--; }
      } };
      const cancel = () => { state.controller.abort(); if (!state.working) state.release(); };
      const timer = setTimeout(() => { cancel(); request.raw.destroy(); reply.raw.destroy(); }, MEDIA_HTTP_LIMITS.deadlineMs).unref();
      request.raw.once('aborted', cancel);
      reply.raw.once('close', () => { if (!reply.raw.writableFinished) cancel(); else if (!state.working) state.release(); });
      reply.raw.once('error', cancel);
      reply.raw.once('finish', () => { if (!state.working) state.release(); });
      active.set(request, state);
      return payload;
    });
    scope.post('/media/commands', (request, reply) => {
      const body = request.body;
      if (!body || typeof body !== 'object' || !('type' in body) || !['media.prepare', 'media.link'].includes(String(body.type))) throw new CommandError('VALIDATION_ERROR');
      const options = { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) };
      const result = body.type === 'media.prepare' ? media.prepare(request.session.sessionId, locationId, body, options) : media.link(request.session.sessionId, locationId, body, options);
      return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
    });
    scope.put<{ Params: { id: string } }>('/media/:id/content', { config: { mediaUpload: true }, bodyLimit: MEDIA_LIMITS.inputBytes }, async (request, reply) => {
      const state = active.get(request);
      if (!state || state.controller.signal.aborted || !Buffer.isBuffer(request.body)) throw new CommandError('VALIDATION_ERROR');
      state.working = true;
      try {
        const result = await media.complete(request.session.sessionId, locationId, request.params.id, request.body,
          { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) }, { signal: state.controller.signal, deadline: state.deadline });
        return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
      } finally { state.working = false; state.release(); }
    });
    scope.get<{ Params: { id: string } }>('/media/:id/status', request => media.status(request.session.sessionId, locationId, request.params.id));
    scope.get<{ Params: { id: string; targetKind: string; targetId: string } }>('/media/:id/content/:targetKind/:targetId', (request, reply) =>
      sendMediaImage(reply, () => media.read(request.session.sessionId, locationId, request.params.id, request.params.targetKind, request.params.targetId)));
  });
}
