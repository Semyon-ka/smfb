import { createHmac, createSecretKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../access/policy.js';
import { executeSessionCommand } from '../access/sessions.js';
import { CommandError } from '../platform/commands.js';
import type { DiagnosticSink } from '../platform/logging.js';
import { onboardingSale, readQuickSaleOptions } from './quick-sale.js';

export function installQuickSales(api: FastifyInstance, db: Database, locationId: string,
  diagnosticSink?: DiagnosticSink, intentKey?: KeyObject): void {
  api.get<{ Querystring: Record<string, unknown> }>('/quick-sales/options', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      if (Object.keys(request.query).length) throw new CommandError('VALIDATION_ERROR');
      return readQuickSaleOptions(db, ctx);
    }));
  const definition = intentKey ? { ...onboardingSale,
    intentKey: createSecretKey(createHmac('sha256', intentKey).update('smfb-quick-sale-intent-v1\0').digest()),
  } : onboardingSale;
  api.post('/quick-sales/commands', (request, reply) => {
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, definition,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
