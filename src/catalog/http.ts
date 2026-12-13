import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../access/policy.js';
import { executeSessionCommand } from '../access/sessions.js';
import { CommandError } from '../platform/commands.js';
import type { DiagnosticSink } from '../platform/logging.js';
import { isUuid } from '../stock/schema.js';
import { catalogVariantCommands, listCatalogCards, listCatalogCardVariants } from './variant-price-store.js';

function readCursor(query: Record<string, unknown>) {
  const after = query.after;
  if (Object.keys(query).some(key => key !== 'after') || (after !== undefined && !isUuid(after))) {
    throw new CommandError('VALIDATION_ERROR');
  }
  return after ?? '';
}

export function installCatalogVariants(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink): void {
  api.get<{ Querystring: Record<string, unknown> }>('/catalog/cards', request => {
    const after = readCursor(request.query);
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => listCatalogCards(db, ctx, after));
  });
  api.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/catalog/cards/:id/variants', request => {
    const { id } = request.params;
    if (!isUuid(id)) throw new CommandError('VALIDATION_ERROR');
    const after = readCursor(request.query);
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => listCatalogCardVariants(db, ctx, id, after));
  });
  api.post<{ Body: { type?: unknown } | null }>('/catalog/commands', (request, reply) => {
    const type = request.body?.type;
    if (typeof type !== 'string' || !Object.hasOwn(catalogVariantCommands, type)) throw new CommandError('VALIDATION_ERROR');
    const definition = catalogVariantCommands[type as keyof typeof catalogVariantCommands];
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, definition,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
