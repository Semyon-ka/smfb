import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../../access/policy.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { CommandError } from '../../platform/commands.js';
import type { DiagnosticSink } from '../../platform/logging.js';
import { isUuid } from '../schema.js';
import { stockWriteoffCommand, writeoffOptions } from './store.js';
import { writeoffPhotos } from './photos.js';
import { stockWriteoffCorrectionCommand, writeoffCorrectionNotifications, writeoffCorrectionOptions, writeoffHistory } from './correction.js';

export function installStockWriteoffs(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink): void {
  api.get<{ Querystring: { before?: unknown } }>('/stock/writeoffs', request => {
    const { before } = request.query;
    if ((before !== undefined && !isUuid(before)) || Object.keys(request.query).some(key => key !== 'before')) {
      throw new CommandError('VALIDATION_ERROR');
    }
    return withSessionAccess(db, request.session.sessionId, locationId, context => writeoffHistory(db, context, before));
  });
  api.get<{ Params: { id: string } }>('/stock/lots/:id/writeoff-options', request => {
    if (!isUuid(request.params.id) || Object.keys(request.query as object).length) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, context => writeoffOptions(db, context, request.params.id));
  });
  api.get<{ Params: { id: string }; Querystring: { after?: unknown } }>('/stock/writeoffs/:id/photos', request => {
    const { id } = request.params;
    const { after } = request.query;
    if (!isUuid(id) || (after !== undefined && !isUuid(after)) || Object.keys(request.query).some(key => key !== 'after')) {
      throw new CommandError('VALIDATION_ERROR');
    }
    return withSessionAccess(db, request.session.sessionId, locationId, context => writeoffPhotos(db, context, id, after));
  });
  api.get<{ Params: { id: string } }>('/stock/writeoffs/:id/correction-options', request => {
    if (!isUuid(request.params.id) || Object.keys(request.query as object).length) throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, context => writeoffCorrectionOptions(db, context, request.params.id));
  });
  api.get<{ Querystring: { after?: unknown } }>('/stock/writeoff-correction-notifications', request => {
    const { after } = request.query;
    if ((after !== undefined && !isUuid(after)) || Object.keys(request.query).some(key => key !== 'after')) {
      throw new CommandError('VALIDATION_ERROR');
    }
    return withSessionAccess(db, request.session.sessionId, locationId, context => writeoffCorrectionNotifications(db, context, after));
  });
  api.post('/stock/writeoffs/correction/commands', (request, reply) => {
    if (Object.keys(request.query as object).length) throw new CommandError('VALIDATION_ERROR');
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, stockWriteoffCorrectionCommand,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
  api.post('/stock/writeoffs/commands', (request, reply) => {
    if (Object.keys(request.query as object).length) throw new CommandError('VALIDATION_ERROR');
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, stockWriteoffCommand,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
