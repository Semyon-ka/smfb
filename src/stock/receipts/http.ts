import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../../access/policy.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { CommandError } from '../../platform/commands.js';
import type { DiagnosticSink } from '../../platform/logging.js';
import { readReceipt, receiptHistory, receiptOptions, receiptCatalog, receiptCommand } from './store.js';
import { correctionCommand, correctionOptions } from './correction.js';
import { receiptPhotos } from './photos.js';

export function installStockReceipts(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink): void {
  const noQuery = (query: unknown) => { if (Object.keys(query as object).length) throw new CommandError('VALIDATION_ERROR'); };
  api.get('/stock/receipts/options', request => { noQuery(request.query); return withSessionAccess(db, request.session.sessionId, locationId, ctx => receiptOptions(db, ctx)); });
  api.get<{ Querystring: { after?: string; search?: string } }>('/stock/receipts/catalog', request => {
    if (Object.keys(request.query).some(key => !['after', 'search'].includes(key))) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => receiptCatalog(db, ctx, { query: request.query.search ?? '', afterId: request.query.after ?? '' }));
  });
  api.get<{ Params: { id: string } }>('/stock/receipts/:id', request => { noQuery(request.query); return withSessionAccess(db, request.session.sessionId, locationId, ctx => readReceipt(db, ctx, request.params.id)); });
  api.get<{ Params: { id: string }; Querystring: { after?: string } }>('/stock/receipts/:id/history', request => {
    const after = request.query.after ?? '0'; if (Object.keys(request.query).some(key => key !== 'after') || !/^(0|[1-9][0-9]{0,15})$/.test(after)) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => receiptHistory(db, ctx, request.params.id, Number(after)));
  });
  api.get<{ Params: { id: string } }>('/stock/receipts/:id/correction-options', request => { noQuery(request.query); return withSessionAccess(db, request.session.sessionId, locationId, ctx => correctionOptions(db, ctx, request.params.id)); });
  api.get<{ Params: { id: string }; Querystring: { after?: string } }>('/stock/receipts/:id/photos', request => {
    if (Object.keys(request.query).some(key => key !== 'after')) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => receiptPhotos(db, ctx, request.params.id, request.query.after ?? ''));
  });
  api.post('/stock/receipts/correction/commands', (request, reply) => {
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, correctionCommand,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
  api.post('/stock/receipts/commands', (request, reply) => {
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, receiptCommand,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
