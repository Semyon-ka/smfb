import type { KeyObject } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { readAccess, TODAY_PUBLICATION_PERMISSION, withSessionAccess } from './policy.js';
import { requireTodayPublicationAccess } from './today-publication.js';
import { CommandError } from '../platform/commands.js';
import { assignmentCommandWithTodayOwner, readAssignment } from './assignments.js';
import type { ReadOwnerAccountId } from './today-publication.js';
import { executeSessionCommand } from './sessions.js';
import type { DiagnosticSink } from '../platform/logging.js';
import { installStaffAccounts } from './staff-accounts.js';

export function installPolicy(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink,
  accountIntentKey?: KeyObject, readTodayOwnerAccountId?: ReadOwnerAccountId): void {
  const assignmentCommand = assignmentCommandWithTodayOwner(readTodayOwnerAccountId);
  // Selected point is server configuration in this first-store foundation. Neither body nor query
  // controls its tenant/actor/location. The DB assignment still gates even a trusted selected point.
  api.get('/access/me', request => withSessionAccess(db, request.session.sessionId, locationId, ctx => {
    const access = readAccess(db, ctx);
    const permissions = access.permissions.filter(right => right !== TODAY_PUBLICATION_PERMISSION);
    if (readTodayOwnerAccountId) {
      try {
        requireTodayPublicationAccess(db, ctx, readTodayOwnerAccountId);
        return { ...access, permissions: [...permissions, TODAY_PUBLICATION_PERMISSION] };
      } catch (error) {
        if (!(error instanceof CommandError) || error.code !== 'FORBIDDEN') throw error;
      }
    }
    return { ...access, permissions };
  }));
  api.get<{ Params: { id: string } }>('/access/assignments/:id', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => readAssignment(db, ctx, request.params.id)));
  api.post('/access/commands', (request, reply) => {
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, assignmentCommand,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
  if (accountIntentKey) installStaffAccounts(api, db, locationId, accountIntentKey, diagnosticSink);
}
