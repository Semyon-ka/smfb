import {createHmac, createSecretKey} from 'node:crypto';
import type {KeyObject} from 'node:crypto';
import type {Database} from 'better-sqlite3';
import type {FastifyInstance} from 'fastify';
import {withSessionAccess} from '../../access/policy.js';
import {executeSessionCommand} from '../../access/sessions.js';
import {uuid} from '../../money/schema.js';
import {CommandError} from '../../platform/commands.js';
import type {DiagnosticSink} from '../../platform/logging.js';
import {manualPaymentCommands, readManualPayment, readManualPaymentOptions, readOwnAccruals} from './store.js';

export function installManualPayments(api: FastifyInstance, db: Database, locationId: string, key: KeyObject,
  diagnosticSink?: DiagnosticSink): void {
  const intentKey = createSecretKey(createHmac('sha256', key).update('smfb-manual-payment-intent-v1\0').digest());
  const commands = manualPaymentCommands(intentKey);
  const path = '/staff/manual-payments';

  api.get<{Querystring: Record<string, unknown>}>(path + '/entry-options', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      const employeeId = request.query['employeeId'];
      if (Object.keys(request.query).some(key => key !== 'employeeId') || (employeeId !== undefined && !uuid(employeeId)))
        throw new CommandError('VALIDATION_ERROR');
      return readManualPaymentOptions(db, ctx, employeeId);
    }));
  api.get<{Querystring: Record<string, unknown>}>(path + '/mine', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      const after = request.query['after'] ?? '';
      if (Object.keys(request.query).some(key => key !== 'after') || (after !== '' && !uuid(after)))
        throw new CommandError('VALIDATION_ERROR');
      return readOwnAccruals(db, ctx, after);
    }));
  api.get<{Params: {id: string}; Querystring: Record<string, unknown>}>(path + '/:id', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      const after = request.query['after'] ?? '0';
      if (!uuid(request.params.id) || Object.keys(request.query).some(key => key !== 'after') ||
          typeof after !== 'string' || !/^(?:0|[1-9]\d{0,15})$/.test(after) || !Number.isSafeInteger(Number(after)))
        throw new CommandError('VALIDATION_ERROR');
      return readManualPayment(db, ctx, request.params.id, Number(after));
    }));
  api.post(path + '/commands', (request, reply) => {
    const body = request.body;
    const type = body !== null && typeof body === 'object' && 'type' in body ? body.type : undefined;
    if (typeof type !== 'string' || !Object.hasOwn(commands, type)) throw new CommandError('VALIDATION_ERROR');
    const result = executeSessionCommand(db, request.session.sessionId, locationId, body, commands[type]!,
      {correlationId: request.id, ...(diagnosticSink ? {diagnosticSink} : {})});
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
