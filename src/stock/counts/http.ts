import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../../access/policy.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { CommandError } from '../../platform/commands.js';
import type { DiagnosticSink } from '../../platform/logging.js';
import { isUuid } from '../schema.js';
import { countNotifications, countOptions, readCount, stockCountCommand } from './store.js';

export function installStockCounts(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink): void {
  const noQuery = (query: unknown) => {
    if (Object.keys(query as object).length) throw new CommandError('VALIDATION_ERROR');
  };
  api.get<{ Params: { id: string } }>('/stock/lots/:id/count-options', request => {
    noQuery(request.query);
    if (!isUuid(request.params.id)) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, context => countOptions(db, context, request.params.id));
  });
  api.get<{ Params: { id: string } }>('/stock/counts/:id', request => {
    noQuery(request.query);
    if (!isUuid(request.params.id)) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, context => readCount(db, context, request.params.id));
  });
  api.get<{ Querystring: { after?: unknown } }>('/stock/count-notifications', request => {
    const { after } = request.query;
    if ((after !== undefined && !isUuid(after)) || Object.keys(request.query).some(key => key !== 'after')) {
      throw new CommandError('VALIDATION_ERROR');
    }
    return withSessionAccess(db, request.session.sessionId, locationId, context => countNotifications(db, context, after));
  });
  api.post('/stock/counts/commands', (request, reply) => {
    noQuery(request.query);
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, stockCountCommand,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
