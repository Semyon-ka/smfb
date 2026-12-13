import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { requirePermissions, withSessionAccess } from '../../access/policy.js';
import { exact } from '../../customers/schema.js';
import { CommandError } from '../../platform/commands.js';
import { syntheticProviderId } from './provider-connection.js';
import type { SyntheticProviderRuntime } from './provider-connection.js';

const path = '/settings/ai/provider';

export function installSyntheticProvider(api: FastifyInstance, db: Database, locationId: string, runtime: SyntheticProviderRuntime): void {
  function authorized<T>(sessionId: string, work: () => T): T {
    return withSessionAccess(db, sessionId, locationId, context => {
      const access = requirePermissions(db, context, ['section.access', 'access.manage']);
      if (!runtime.canManage(context, access)) throw new CommandError('FORBIDDEN');
      return work();
    });
  }

  api.get(path, request => authorized(request.session.sessionId, () => runtime.read()));
  api.post(path + '/configure', async (request, reply) => {
    const sessionId = request.session.sessionId;
    const input = request.body;
    const expected = authorized(sessionId, () => {
      if (!exact(input, ['providerId', 'expectedVersion']) || input.providerId !== syntheticProviderId ||
          typeof input.expectedVersion !== 'number' || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) {
        throw new CommandError('VALIDATION_ERROR');
      }
      return input.expectedVersion;
    });
    if (runtime.read().connectionVersion !== expected) return reply.code(409).send({ error: 'VERSION_CONFLICT' });
    // The test provider runs outside the SQLite transaction. Authorize again before exposing
    // either outcome or moving the in-memory version.
    const accepted = await runtime.probe();
    const result = authorized(sessionId, () => {
      if (runtime.read().connectionVersion !== expected) return { status: 409, data: { error: 'VERSION_CONFLICT' } };
      if (!accepted) return { status: 422, data: { error: 'PROBE_REJECTED' } };
      const next = runtime.activate(expected);
      return next ? { status: 200, data: next } : { status: 409, data: { error: 'VERSION_CONFLICT' } };
    });
    return reply.code(result.status).send(result.data);
  });
}
