import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../../access/policy.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { CommandError } from '../../platform/commands.js';
import type { DiagnosticSink } from '../../platform/logging.js';
import { readPrices, priceHistory, stockPriceCommands, priceCatalog } from './store.js';

export function installStockPrices(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink): void {
  api.get<{ Querystring: { search?: string; after?: string } }>('/stock/lots/prices/catalog', request => {
    if (Object.keys(request.query).some(key => key !== 'search' && key !== 'after')) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => priceCatalog(db, ctx, request.query.search, request.query.after));
  });
  api.get<{ Params: { id: string } }>('/stock/lots/:id/prices', request => {
    if (Object.keys(request.query as object).length) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => readPrices(db, ctx, request.params.id));
  });
  api.get<{ Params: { id: string }; Querystring: { after?: string } }>('/stock/lots/:id/prices/history', request => {
    const after = request.query.after ?? '0';
    if (Object.keys(request.query).some(key => key !== 'after') || !/^(0|[1-9][0-9]{0,15})$/.test(after) || !Number.isSafeInteger(Number(after))) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => priceHistory(db, ctx, request.params.id, Number(after)));
  });
  for (const field of ['retail', 'purchase']) api.post(`/stock/lots/prices/${field}/commands`, (request, reply) => {
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, stockPriceCommands[`stock.lot.${field}.set`]!,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
