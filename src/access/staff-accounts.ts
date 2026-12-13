import type { KeyObject } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { CommandError, executeCommandInWriter } from '../platform/commands.js';
import type { CommandContext, CommandDefinition, CommandResult, Snapshot } from '../platform/commands.js';
import type { DiagnosticSink } from '../platform/logging.js';
import { AuthBusyError, insertPreparedAccount, normalizeLogin, prepareAccountCredentials,
  setAccountDisabledInWriter, validAccountCredentials } from './auth.js';
import { requirePermissions, withSessionAccess } from './policy.js';
import { executeSessionCommand } from './sessions.js';

const createType = 'access.account.create';
const disableType = 'access.account.disable';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Account = { id: string; login: string; disabled: number; session_epoch: number };
type Receipt = { type: typeof createType | typeof disableType; version: number; outcome: CommandResult['outcome'] };

function exactInput(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function requireAdministrator(db: Database, context: CommandContext): void {
  if (requirePermissions(db, context, ['section.access', 'access.manage']).role !== 'admin') throw new CommandError('FORBIDDEN');
}

function snapshot(row: Account): Snapshot {
  return { version: row.session_epoch + 1, data: { login: row.login, disabled: row.disabled === 1 } };
}

function readAccount(db: Database, context: CommandContext, id: string): Snapshot | null {
  const row = db.prepare<[string, string], Account>('SELECT id,login,disabled,session_epoch FROM staff_accounts WHERE tenant_id=? AND id=?')
    .get(context.tenantId, id);
  return row ? snapshot(row) : null;
}

// An explicit local assignment or the durable creation audit anchors the account to a point.
// This also permits administering a new account before its first assignment, without listing tenant orphans.
const accountPoints = `SELECT location_id FROM staff_assignments WHERE tenant_id=@tenantId AND account_id=@accountId
  UNION SELECT location_id FROM command_audit WHERE tenant_id=@tenantId AND object_id=@accountId AND type='${createType}'`;
const listAccounts = `SELECT a.id,a.login,a.disabled,a.session_epoch FROM staff_accounts a WHERE a.tenant_id=@tenantId AND (
  EXISTS (SELECT 1 FROM staff_assignments p WHERE p.tenant_id=a.tenant_id AND p.account_id=a.id AND p.location_id=@locationId)
  OR EXISTS (SELECT 1 FROM command_audit c WHERE c.tenant_id=a.tenant_id AND c.object_id=a.id AND c.location_id=@locationId AND c.type='${createType}'))
  ORDER BY a.login`;

function canDisableAccount(db: Database, context: CommandContext, accountId: string): boolean {
  requireAdministrator(db, context);
  const points = db.prepare<{ tenantId: string; accountId: string }, { location_id: string }>(accountPoints)
    .all({ tenantId: context.tenantId, accountId });
  // The acting administrator remains enabled in every affected point under this same writer.
  if (context.actorId === accountId || !points.some(point => point.location_id === context.locationId)) return false;
  for (const point of points) requireAdministrator(db, { ...context, locationId: point.location_id });
  return true;
}

const disableAccount: CommandDefinition = {
  type: disableType,
  validate: payload => Object.keys(payload).length === 0,
  authorize: (db, context, command) => canDisableAccount(db, context, command.objectId),
  read: (db, context, command) => readAccount(db, context, command.objectId),
  apply(db, context, command, current) {
    if (current?.data.disabled !== false) throw new CommandError('VALIDATION_ERROR');
    setAccountDisabledInWriter(db, context.tenantId, command.objectId, true);
  },
  project: (_db, _context, _command, data) => data,
  auditReason: () => 'staff_account_disabled',
};

export function installStaffAccounts(api: FastifyInstance, db: Database, locationId: string, intentKey: KeyObject,
  diagnosticSink?: DiagnosticSink): void {
  api.get('/access/accounts', request => withSessionAccess(db, request.session.sessionId, locationId, context => {
    requireAdministrator(db, context);
    const accounts = db.prepare<{ tenantId: string; locationId: string }, Account>(listAccounts)
      .all({ tenantId: context.tenantId, locationId: context.locationId })
      .map(row => ({ id: row.id, login: row.login, disabled: row.disabled === 1, version: row.session_epoch + 1 }));
    return { accounts };
  }));

  api.get<{ Params: { id: string; commandId: string }; Querystring: Record<string, unknown> }>(
    '/access/accounts/:id/receipts/:commandId', request => withSessionAccess(db, request.session.sessionId, locationId, context => {
      const { id, commandId } = request.params;
      if (!uuid.test(id) || !uuid.test(commandId) || Object.keys(request.query).length) throw new CommandError('VALIDATION_ERROR');
      requireAdministrator(db, context);
      // Read only the original outcome. Neither current account state nor the replay fingerprint belongs in this response.
      const receipt = db.prepare<[string, string, string, string, string], Receipt>(`SELECT type, result_version AS version, outcome
        FROM commands WHERE tenant_id=? AND location_id=? AND actor_id=? AND object_id=? AND command_id=?
          AND type IN ('${createType}','${disableType}')`).get(context.tenantId, context.locationId, context.actorId, id, commandId);
      if (!receipt) throw new CommandError('NOT_FOUND');
      if (receipt.type === disableType && !canDisableAccount(db, context, id)) throw new CommandError('FORBIDDEN');
      return { schemaVersion: 1, commandId, objectId: id, type: receipt.type, version: receipt.version, outcome: receipt.outcome };
    }));

  api.post('/access/accounts', async (request, reply) => {
    const body = request.body;
    if (!exactInput(body, ['commandId', 'login', 'password']) || typeof body.commandId !== 'string' || !uuid.test(body.commandId) ||
        typeof body.login !== 'string' || body.login.length > 128 || typeof body.password !== 'string') {
      throw new CommandError('VALIDATION_ERROR');
    }
    const { commandId, password } = body, login = normalizeLogin(body.login);
    const credentialText = password.toLowerCase();
    if (!validAccountCredentials(login, password) || login.includes(credentialText) || commandId.includes(credentialText)) {
      throw new CommandError('VALIDATION_ERROR');
    }
    const sessionId = request.session.sessionId;
    withSessionAccess(db, sessionId, locationId, context => requireAdministrator(db, context));
    const account = await prepareAccountCredentials(login, password).catch((error: unknown) => {
      if (error instanceof AuthBusyError) throw new CommandError('TEMPORARILY_BUSY');
      throw error;
    });
    // KDF completes outside the SQLite writer. Check the original session and grants again inside the writer.
    const result = withSessionAccess(db, sessionId, locationId, context => {
      requireAdministrator(db, context);
      const previous = db.prepare('SELECT 1 FROM commands WHERE tenant_id=? AND command_id=?').get(context.tenantId, commandId);
      if (!previous && db.prepare('SELECT 1 FROM staff_accounts WHERE tenant_id=? AND (id=? OR login=?)')
        .get(context.tenantId, commandId, login)) return null;
      return executeCommandInWriter(db, context, { schemaVersion: 1, commandId, type: createType,
        objectId: commandId, expectedVersion: 0, payload: { login, password } }, {
        type: createType, intentKey,
        validate: payload => payload.login === login && payload.password === password,
        authorize(connection, actor) { requireAdministrator(connection, actor); return true; },
        read: (connection, actor, command) => readAccount(connection, actor, command.objectId),
        apply(connection, actor, command) { insertPreparedAccount(connection, actor.tenantId, command.objectId, account); },
        project: (_connection, _actor, _command, data) => data,
        auditReason: () => 'staff_account_created',
      });
    });
    return result ?? reply.code(409).send({ error: 'STAFF_ACCOUNT_CONFLICT' });
  });

  api.post<{ Params: { id: string } }>('/access/accounts/:id/disable', (request, reply) => {
    const body = request.body;
    if (!uuid.test(request.params.id) || !exactInput(body, ['commandId', 'expectedVersion']) ||
        typeof body.commandId !== 'string' || !uuid.test(body.commandId) || typeof body.expectedVersion !== 'number' ||
        !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1) throw new CommandError('VALIDATION_ERROR');
    const result = executeSessionCommand(db, request.session.sessionId, locationId,
      { schemaVersion: 1, commandId: body.commandId, type: disableType, objectId: request.params.id,
        expectedVersion: body.expectedVersion, payload: {} }, disableAccount,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
