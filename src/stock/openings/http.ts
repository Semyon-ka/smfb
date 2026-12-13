import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../../access/policy.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { CommandError } from '../../platform/commands.js';
import type { DiagnosticSink } from '../../platform/logging.js';
import { isUuid } from '../schema.js';
import { readOpeningClassification, readOpeningCoverage, stockOpeningClassificationCommand, stockOpeningCommand } from './store.js';

export function installStockOpenings(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink): void {
  api.get('/stock/openings/coverage', request => {
    if (Object.keys(request.query as object).length) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => readOpeningCoverage(db, ctx));
  });
  api.get<{ Params: { productId: string } }>('/stock/openings/classifications/:productId', request => {
    if (Object.keys(request.query as object).length || !isUuid(request.params.productId)) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => readOpeningClassification(db, ctx, request.params.productId));
  });
  for (const [path, command] of [
    ['/stock/openings/commands', stockOpeningCommand],
    ['/stock/openings/classifications/commands', stockOpeningClassificationCommand],
  ] as const) {
    api.post(path, (request, reply) => {
      if (Object.keys(request.query as object).length) throw new CommandError('VALIDATION_ERROR');
      const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, command,
        { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
      return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
    });
  }
}
