import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../access/policy.js';
import { executeSessionCommand } from '../access/sessions.js';
import { CommandError } from '../platform/commands.js';
import type { DiagnosticSink } from '../platform/logging.js';
import { readCurrentSettings, readSettingsRevision, readSettingsHistory, settingsCommand } from './store.js';

export function installSettings(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink): void {
  api.get('/settings/current', request => withSessionAccess(db, request.session.sessionId, locationId, ctx =>
    ({ settings: readCurrentSettings(db, ctx) })));
  api.get<{ Params: { id: string; version: string } }>('/settings/:id/versions/:version', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      if (!/^[1-9][0-9]{0,15}$/.test(request.params.version)) throw new CommandError('VALIDATION_ERROR');
      return readSettingsRevision(db, ctx, request.params.id, Number(request.params.version));
    }));
  api.get<{ Params: { id: string }; Querystring: { after?: string } }>('/settings/:id/history', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      const after = request.query.after ?? '0';
      if (Object.keys(request.query).some(key => key !== 'after') || typeof after !== 'string' ||
          !/^(0|[1-9][0-9]{0,15})$/.test(after)) throw new CommandError('VALIDATION_ERROR');
      return readSettingsHistory(db, ctx, request.params.id, Number(after));
    }));
  api.post('/settings/commands', (request, reply) => {
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, settingsCommand,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
