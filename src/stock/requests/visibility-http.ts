import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../../access/policy.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { CommandError } from '../../platform/commands.js';
import type { DiagnosticSink } from '../../platform/logging.js';
import { listSources, listSourceLinks, sourceAvailability, sourceProduct, readPrivateHold, privateHoldHistory, searchPrivateLots, readSourceLink, readSourceLinkBySource, visibilityCommands } from './visibility.js';

export function installStockVisibility(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink): void {
  api.get<{ Querystring: { after?: string } }>('/stock/source-links', request => {
    if (Object.keys(request.query).some(k => k !== 'after')) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => listSourceLinks(db, ctx, request.query.after ?? ''));
  });
  api.get<{ Querystring: { after?: string } }>('/stock/sources', request => {
    if (Object.keys(request.query).some(k => k !== 'after')) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => listSources(db, ctx, request.query.after ?? ''));
  });
  api.get<{ Params: { id: string; productId: string } }>('/stock/sources/:id/products/:productId', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => sourceProduct(db, ctx, request.params.id, request.params.productId)));
  api.post<{ Params: { id: string } }>('/stock/sources/:id/search', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => sourceAvailability(db, ctx, request.params.id, request.body)));
  api.get<{ Params: { sourceId: string } }>('/stock/source-links/by-source/:sourceId', request => {
    if (Object.keys(request.query as object).length) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => readSourceLinkBySource(db, ctx, request.params.sourceId));
  });
  api.get<{ Params: { id: string } }>('/stock/source-links/:id', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => readSourceLink(db, ctx, request.params.id)));
  api.post('/stock/private-holds/search', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => searchPrivateLots(db, ctx, request.body)));
  api.get<{ Params: { id: string } }>('/stock/private-holds/:id', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => readPrivateHold(db, ctx, request.params.id)));
  api.get<{ Params: { id: string }; Querystring: { after?: string } }>('/stock/private-holds/:id/history', request => {
    const after = request.query.after ?? '0';
    if (!/^(0|[1-9][0-9]{0,15})$/.test(after) || Object.keys(request.query).some(k => k !== 'after')) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => privateHoldHistory(db, ctx, request.params.id, Number(after)));
  });
  for (const [path, type] of [['source-links', 'stock.source.set'], ['private-holds', 'stock.hold.set']] as const) {
    api.post(`/stock/${path}/commands`, (request, reply) => {
      const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, visibilityCommands[type]!,
        { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
      return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
    });
  }
}
