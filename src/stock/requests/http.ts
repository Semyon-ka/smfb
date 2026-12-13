import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../../access/policy.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { CommandError } from '../../platform/commands.js';
import type { DiagnosticSink } from '../../platform/logging.js';
import { readRequest, requestHistory, searchRequests, searchRequestCatalog, requestCommands } from './store.js';
import { requestPhotoTargets, requestPhotos } from './photos.js';

export function installStockRequests(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink): void {
  api.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/stock/requests/:id/photo-targets', request => {
    if (Object.keys(request.query).length) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => requestPhotoTargets(db, ctx, request.params.id));
  });
  api.get<{ Params: { id: string }; Querystring: { after?: string } }>('/stock/requests/:id/photos', request => {
    if (Object.keys(request.query).some(k => k !== 'after')) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => requestPhotos(db, ctx, request.params.id, request.query.after ?? ''));
  });
  api.get<{ Params: { id: string } }>('/stock/requests/:id', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => readRequest(db, ctx, request.params.id)));
  api.get<{ Params: { id: string }; Querystring: { after?: string } }>('/stock/requests/:id/history', request => {
    const after = request.query.after ?? '0';
    if (!/^(0|[1-9][0-9]{0,15})$/.test(after) || Object.keys(request.query).some(k => k !== 'after')) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => requestHistory(db, ctx, request.params.id, Number(after)));
  });
  // Read-only POST avoids putting internal text in URLs/history. Origin/session guards still apply.
  api.post('/stock/requests/search', request => withSessionAccess(db, request.session.sessionId, locationId, ctx => searchRequests(db, ctx, request.body)));
  api.post('/stock/requests/catalog', request => withSessionAccess(db, request.session.sessionId, locationId, ctx => searchRequestCatalog(db, ctx, request.body)));
  api.post('/stock/requests/commands', (request, reply) => {
    const type = request.body !== null && typeof request.body === 'object' && 'type' in request.body ? request.body.type : undefined;
    if (typeof type !== 'string' || !Object.hasOwn(requestCommands, type)) throw new CommandError('VALIDATION_ERROR');
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, requestCommands[type]!,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
