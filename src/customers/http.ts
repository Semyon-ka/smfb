import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../access/policy.js';
import { executeSessionCommand } from '../access/sessions.js';
import { CommandError } from '../platform/commands.js';
import type { DiagnosticSink } from '../platform/logging.js';
import { customerCommands, customerContact, readCustomer, searchCustomers } from './store.js';
import { searchTelegramDialogs } from './catalog.js';

export function installCustomers(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink): void {
  api.get<{ Params: { id: string } }>('/customers/:id', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => readCustomer(db, ctx, request.params.id)));
  api.get<{ Params: { id: string } }>('/customers/:id/contact', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => customerContact(db, ctx, request.params.id)));
  // Read-only POST keeps phone/name out of URLs/browser history; normal Origin/session checks still apply.
  api.post('/customers/search', request => withSessionAccess(db, request.session.sessionId, locationId, ctx => searchCustomers(db, ctx, request.body)));
  api.post('/customers/telegram/search', request => withSessionAccess(db, request.session.sessionId, locationId, ctx => searchTelegramDialogs(db, ctx, request.body)));
  api.post('/customers/commands', (request, reply) => {
    const type = request.body !== null && typeof request.body === 'object' && 'type' in request.body ? request.body.type : undefined;
    if (typeof type !== 'string' || !Object.hasOwn(customerCommands, type)) throw new CommandError('VALIDATION_ERROR');
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, customerCommands[type]!,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
