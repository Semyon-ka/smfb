import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../access/policy.js';
import { CommandError } from '../platform/commands.js';
import { readStock } from './core.js';
import { isUuid } from './schema.js';

export function installStockBalances(api: FastifyInstance, db: Database, locationId: string): void {
  api.get<{ Params: { id: string }; Querystring: { after?: unknown } }>('/stock/products/:id/lots', request => {
    const { id } = request.params;
    const { after } = request.query;
    if (!isUuid(id) || (after !== undefined && !isUuid(after)) || Object.keys(request.query).some(key => key !== 'after')) {
      throw new CommandError('VALIDATION_ERROR');
    }
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => readStock(db, ctx, id, after, 'origin-only'));
  });
}
