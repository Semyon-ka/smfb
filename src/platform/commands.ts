import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { transaction } from '../database/transaction.js';
import { emitDiagnostic, isCorrelationId, isErrorCode } from './logging.js';
import type { DiagnosticCode, DiagnosticSink } from './logging.js';

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type Data = { readonly [key: string]: Json };
export type CommandContext = Readonly<{ tenantId: string; locationId: string; actorId: string }>;
export type Command = Readonly<{
  schemaVersion: 1; commandId: string; type: string; objectId: string;
  expectedVersion: number; payload: Data;
}>;
export type Snapshot = Readonly<{ version: number; data: Data }>;
export type CommandResult = Readonly<{
  commandId: string; objectId: string; version: number;
  outcome: 'applied' | 'version_conflict'; data: Data;
}>;
export type CommandErrorCode = DiagnosticCode;
export class CommandError extends Error {
  constructor(readonly code: CommandErrorCode) { super(code); this.name = 'CommandError'; }
}

// Trusted, synchronous server code; no network, COMMIT, async work or external side effects.
// Session handlers supply live session/action/object/field authorization. There is no allow-all default.
export type CommandDefinition = Readonly<{
  type: string;
  intentKey?: KeyObject;
  validate: (payload: Data) => boolean;
  authorize: (db: Database, context: CommandContext, command: Command) => boolean;
  read: (db: Database, context: CommandContext, command: Command) => Snapshot | null;
  apply: (db: Database, context: CommandContext, command: Command, current: Snapshot | null) => void;
  project: (db: Database, context: CommandContext, command: Command, data: Data) => Data;
  auditReason?: (payload: Data) => string | null;
}>;
type Stored = {
  actor_id: string; location_id: string; fingerprint: string;
  outcome: CommandResult['outcome']; result_version: number; result_data: string;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const fail = (code: CommandErrorCode): never => { throw new CommandError(code); };

// JSON-only, sorted object keys, bounded depth/size; reject silent JSON data loss (NaN/undefined/etc).
function serialize(value: unknown, code: CommandErrorCode): string {
  const parents = new Set<object>(); let budget = 1024 * 1024;
  function part(text: string): string { budget -= Buffer.byteLength(text); if (budget < 0) fail(code); return text; }
  function encode(item: unknown, depth: number): string {
    if (depth > 32) return fail(code);
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return part(JSON.stringify(item));
    if (typeof item === 'number' && Number.isFinite(item) && Math.abs(item) <= Number.MAX_SAFE_INTEGER) return part(JSON.stringify(item));
    if (!Array.isArray(item) && !isRecord(item)) return fail(code);
    if (parents.has(item)) return fail(code);
    parents.add(item);
    let text: string;
    if (Array.isArray(item)) text = part('[') + Array.from(item, value => encode(value, depth + 1)).join(part(',')) + part(']');
    else text = part('{') + Object.keys(item).sort().map(key => part(JSON.stringify(key) + ':') + encode(item[key], depth + 1)).join(part(',')) + part('}');
    parents.delete(item); return text;
  }
  const text = encode(value, 0);
  if (Buffer.byteLength(text) > 1024 * 1024) return fail(code);
  return text;
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
export function parseCommand(input: unknown): Command {
  const keys = ['schemaVersion', 'commandId', 'type', 'objectId', 'expectedVersion', 'payload'];
  if (!isRecord(input) || Object.keys(input).length !== keys.length || !keys.every(key => Object.hasOwn(input, key)) ||
      input.schemaVersion !== 1 || typeof input.commandId !== 'string' || !uuid.test(input.commandId) ||
      typeof input.objectId !== 'string' || !uuid.test(input.objectId) || typeof input.type !== 'string' ||
      !/^[a-z][a-z0-9.]{1,95}$/.test(input.type) || !Number.isSafeInteger(input.expectedVersion) ||
      (input.expectedVersion as number) < 0 || !isRecord(input.payload)) return fail('VALIDATION_ERROR');
  return freeze(JSON.parse(serialize(input, 'VALIDATION_ERROR')) as Command);
}
function sync<T>(work: () => T): T {
  const result = work();
  if (result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
    // Reject async work, but observe accidental rejection without leaking it to process stderr.
    void Promise.resolve(result).catch(() => {});
    return fail('INTERNAL_ERROR');
  }
  return result;
}
function checkedSnapshot(value: Snapshot | null): Snapshot | null {
  if (value === null) return null;
  if (!isRecord(value) || !Number.isSafeInteger(value.version) || value.version < 1 || !isRecord(value.data)) return fail('INTERNAL_ERROR');
  return freeze(JSON.parse(serialize(value, 'INTERNAL_ERROR')) as Snapshot);
}

// commandId is the operationId named in the execution plan, not a second key/alias.
// Never expose this function directly over HTTP with a context/definition supplied by a client.
export function executeCommand(db: Database, actor: CommandContext, input: unknown, definition: CommandDefinition,
  options: Readonly<{ correlationId?: string; diagnosticSink?: DiagnosticSink }> = {}): CommandResult {
  return runCommand(db, actor, input, definition, options, false);
}

/** Compose a native command with another durable effect in an already-held synchronous writer.
 * A savepoint rolls back this command if its caller catches an error; diagnostics wait for the outer owner.
 */
export function executeCommandInWriter(db: Database, actor: CommandContext, input: unknown, definition: CommandDefinition): CommandResult {
  if (!db.inTransaction) return fail('INTERNAL_ERROR');
  return runCommand(db, actor, input, definition, {}, true);
}

function runCommand(db: Database, actor: CommandContext, input: unknown, definition: CommandDefinition,
  options: Readonly<{ correlationId?: string; diagnosticSink?: DiagnosticSink }>, inWriter: boolean): CommandResult {
  // This option is server-owned (e.g. request.id), never a body/header-provided identifier.
  const correlationId = isCorrelationId(options.correlationId) ? options.correlationId : randomUUID();
  let replayed = false;
  try {
    const command = parseCommand(input);
    if (!actor || ![actor.tenantId, actor.locationId, actor.actorId].every(value => typeof value === 'string' && value.trim().length > 0 && value.length <= 128)) return fail('AUTHENTICATION_REQUIRED');
    const context = Object.freeze({ tenantId: actor.tenantId, locationId: actor.locationId, actorId: actor.actorId });
    const hooks = definition && [definition.validate, definition.authorize, definition.read, definition.apply, definition.project, ...(definition.auditReason === undefined ? [] : [definition.auditReason])];
    if (!hooks || hooks.some(hook => typeof hook !== 'function' || hook.constructor.name === 'AsyncFunction' || hook.constructor.name === 'AsyncGeneratorFunction')) return fail('INTERNAL_ERROR');
    if (definition.type !== command.type) return fail('VALIDATION_ERROR');
    const { schemaVersion, type, objectId, expectedVersion, payload } = command;
    const intent = { schemaVersion, type, objectId, expectedVersion, payload };
    const intentKey = definition.intentKey;
    const fingerprint = intentKey
      ? createHmac('sha256', intentKey).update('smfb-command-intent-v2\0')
        .update(serialize({ ...intent, context, commandId: command.commandId }, 'VALIDATION_ERROR')).digest('hex')
      : createHash('sha256').update(serialize(intent, 'VALIDATION_ERROR')).digest('hex');
    if (sync(() => definition.validate(payload)) !== true) return fail('VALIDATION_ERROR');
    // ponytail: SQLite serializes writers; move the same command boundary to row locks if measured load requires it.
    const work = (): CommandResult => {
      if (sync(() => definition.authorize(db, context, command)) !== true) return fail('FORBIDDEN');
      const stored = db.prepare<[string, string], Stored>('SELECT actor_id,location_id,fingerprint,outcome,result_version,result_data FROM commands WHERE tenant_id=? AND command_id=?').get(context.tenantId, command.commandId);
      let outcome: CommandResult['outcome'], state: Snapshot, dataText: string;
      if (stored) {
        replayed = true;
        if (stored.actor_id !== context.actorId || stored.location_id !== context.locationId) return fail('FORBIDDEN');
        const sameIntent = intentKey
          ? stored.fingerprint.length === fingerprint.length &&
            timingSafeEqual(Buffer.from(stored.fingerprint, 'ascii'), Buffer.from(fingerprint, 'ascii'))
          : stored.fingerprint === fingerprint;
        if (!sameIntent) return fail('IDEMPOTENCY_MISMATCH');
        outcome = stored.outcome;
        state = checkedSnapshot({ version: stored.result_version, data: JSON.parse(stored.result_data) as Data })!;
        dataText = stored.result_data;
      } else {
        const current = checkedSnapshot(sync(() => definition.read(db, context, command)));
        if (!current && expectedVersion !== 0) return fail('NOT_FOUND');
        if (current && current.version !== expectedVersion) {
          outcome = 'version_conflict'; state = current;
        } else {
          sync(() => definition.apply(db, context, command, current));
          const updated = checkedSnapshot(sync(() => definition.read(db, context, command)));
          if (!updated || updated.version !== expectedVersion + 1) return fail('INTERNAL_ERROR');
          outcome = 'applied'; state = updated;
        }
        dataText = serialize(state.data, 'INTERNAL_ERROR');
      }
      // Re-project even an immutable previous outcome using current field rights, before commit/response.
      const projected = sync(() => definition.project(db, context, command, state.data));
      if (!isRecord(projected)) return fail('INTERNAL_ERROR');
      const data = JSON.parse(serialize(projected, 'INTERNAL_ERROR')) as Data;
      if (!stored) {
        db.prepare(`INSERT INTO commands
          (tenant_id,command_id,actor_id,location_id,fingerprint,type,object_id,expected_version,outcome,result_version,result_data)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(context.tenantId, command.commandId, context.actorId, context.locationId, fingerprint, type, objectId, expectedVersion, outcome, state.version, dataText);
        if (outcome === 'applied') {
          const reason = definition.auditReason ? sync(() => definition.auditReason!(payload)) : null;
          if (reason !== null && (typeof reason !== 'string' || reason.length > 1000)) return fail('INTERNAL_ERROR');
          const inserted = db.prepare(`INSERT INTO command_audit
            (tenant_id,location_id,command_id,object_id,type,actor_id,from_version,to_version,occurred_at,correlation_id,reason)
            SELECT tenant_id,location_id,command_id,object_id,type,actor_id,expected_version,result_version,occurred_at,?,?
            FROM commands WHERE tenant_id=? AND command_id=? AND outcome='applied'`).run(correlationId, reason, context.tenantId, command.commandId);
          if (inserted.changes !== 1) return fail('INTERNAL_ERROR');
        }
      }
      return { commandId: command.commandId, objectId, version: state.version, outcome, data };
    };
    const result = inWriter ? db.transaction(work)() : transaction(db, work);
    if (!inWriter) emitDiagnostic({ event: replayed ? 'command_replayed' : result.outcome === 'applied' ? 'command_applied' : 'command_conflict', correlationId }, options.diagnosticSink);
    return result;
  } catch (error) {
    let code: CommandErrorCode = 'INTERNAL_ERROR';
    try {
      const raw: unknown = error !== null && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
      if (error instanceof CommandError && isErrorCode(raw)) code = raw;
      else if (typeof raw === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(raw)) code = 'TEMPORARILY_BUSY';
    } catch { /* A hostile exception/accessor is not diagnostic data. */ }
    if (!inWriter) emitDiagnostic({ event: 'command_rejected', correlationId, code }, options.diagnosticSink);
    return fail(code); // Fresh fixed error: no exception message, SQL, path, stack or domain data.
  }
}
