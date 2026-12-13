import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { resolveContext } from '../app/context.js';
import type { ContextSelection } from '../app/context.js';
import { transaction } from '../database/transaction.js';
import { permissionList, requirePermissions, requireTransaction } from '../access/policy.js';
import type { Permission } from '../access/policy.js';
import { CommandError } from './commands.js';
import type { Command, CommandContext } from './commands.js';

export type OutboxState = 'queued' | 'leased' | 'sending' | 'retry_wait' | 'accepted' | 'unknown' | 'blocked' | 'dead_letter';
export type JobReference = Readonly<{
  id: string; kind: string; objectId: string; objectVersion: number; routeRevision: string;
}>;
export type OutboxDefinition = Readonly<{
  kind: string; permissions: readonly Permission[];
  // Trusted synchronous server code: check real object, version, attachments and current route in DB.
  // No network, async callbacks, COMMIT or client-provided authority. Empty registry denies everything.
  authorize: (db: Database, context: CommandContext, job: JobReference) => boolean;
}>;
export type ChatDispatchScope = Readonly<{
  sourceId: string;
  isCurrent: (db: Database) => boolean;
}>;
export type Lease = Readonly<{
  id: string; tenantId: string; locationId: string; owner: string; token: string; generation: number;
}>;
export type Admission = Lease & Readonly<{ attempt: number; job: JobReference }>;
export type Settlement = Readonly<{ outcome: 'accepted'; externalRef: string }> |
  Readonly<{ outcome: 'not_sent_retryable' | 'not_sent_permanent' | 'unknown' }>;
type Job = {
  tenant_id: string; location_id: string; id: string; actor_id: string; command_type: string; kind: string;
  object_id: string; object_version: number; route_revision: string; assignment_id: string; assignment_version: number; account_epoch: number;
  state: OutboxState; version: number; attempt: number; generation: number; created_at: number; available_at: number;
  lease_owner: string | null; lease_token: string | null; lease_until: number | null;
  outcome: Settlement['outcome'] | null; external_ref: string | null;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const validLabel = (value: unknown, limit: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\s\x00-\x1f\x7f]/.test(value);
const reference = (job: Job): JobReference => Object.freeze({ id: job.id, kind: job.kind, objectId: job.object_id, objectVersion: job.object_version, routeRevision: job.route_revision });
const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };
// ponytail: technical bounded defaults, not a configurable queue framework. One job per business command.
const LEASE_MS = 30_000, MAX_ATTEMPTS = 3, RECOVERY_BATCH = 100;
const chatDispatchScope = `AND j.kind='chat.outbound.send' AND EXISTS(
  SELECT 1 FROM chat_outbound_messages m WHERE m.id=j.object_id AND m.tenant_id=j.tenant_id
    AND m.location_id=j.location_id AND m.source_id=@chatSource)`;

/** Internal transactional store only. No provider calls, HTTP endpoints, dispatcher or delivery claims. */
export class Outbox {
  private readonly context: ContextSelection;
  private readonly definitions = new Map<string, OutboxDefinition>();
  constructor(private readonly db: Database, context: ContextSelection, definitions: readonly OutboxDefinition[] = []) {
    this.context = resolveContext(db, context);
    for (const definition of definitions) {
      if (!definition || !/^[a-z][a-z0-9.]{1,95}$/.test(definition.kind) || this.definitions.has(definition.kind) ||
          !permissionList(definition.permissions) || !definition.permissions.some(p => p.startsWith('section.')) ||
          !definition.permissions.some(p => !p.startsWith('section.')) || typeof definition.authorize !== 'function' ||
          ['AsyncFunction', 'AsyncGeneratorFunction'].includes(definition.authorize.constructor.name)) invalid();
      this.definitions.set(definition.kind, Object.freeze({ ...definition, permissions: Object.freeze([...definition.permissions]) }));
    }
  }

  private read(id: string): Job | undefined {
    return this.db.prepare<[string, string, string], Job>('SELECT * FROM outbox_jobs WHERE tenant_id=? AND location_id=? AND id=?')
      .get(this.context.tenantId, this.context.locationId, id);
  }
  private history(job: Job, reason: string, now: number): void {
    this.db.prepare(`INSERT INTO outbox_events(tenant_id,job_id,version,state,reason,attempt,generation,worker_id,external_ref,occurred_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(job.tenant_id, job.id, job.version, job.state, reason, job.attempt, job.generation, job.lease_owner, job.external_ref, now);
  }
  private save(job: Job, reason: string, now: number): void {
    job.version++;
    this.db.prepare(`UPDATE outbox_jobs SET state=?,version=?,attempt=?,generation=?,available_at=?,lease_owner=?,lease_token=?,lease_until=?,outcome=?,external_ref=?
      WHERE tenant_id=? AND location_id=? AND id=?`).run(job.state, job.version, job.attempt, job.generation, job.available_at, job.lease_owner,
      job.lease_token, job.lease_until, job.outcome, job.external_ref, job.tenant_id, job.location_id, job.id);
    this.history(job, reason, now);
  }
  private authorize(job: Job, checkSnapshot: boolean): { assignmentId: string; version: number; epoch: number } {
    const definition = this.definitions.get(job.kind);
    if (!definition) throw new CommandError('FORBIDDEN');
    const context = Object.freeze({ tenantId: job.tenant_id, locationId: job.location_id, actorId: job.actor_id });
    const access = requirePermissions(this.db, context, definition.permissions);
    const account = this.db.prepare<[string, string], { session_epoch: number }>('SELECT session_epoch FROM staff_accounts WHERE tenant_id=? AND id=? AND disabled=0').get(job.tenant_id, job.actor_id);
    if (!account || (checkSnapshot && (access.assignmentId !== job.assignment_id || access.version !== job.assignment_version || account.session_epoch !== job.account_epoch))) throw new CommandError('FORBIDDEN');
    const allowed: unknown = definition.authorize(this.db, context, reference(job));
    if (allowed !== null && (typeof allowed === 'object' || typeof allowed === 'function') && 'then' in allowed) {
      void Promise.resolve(allowed).catch(() => {});
      throw new CommandError('INTERNAL_ERROR');
    }
    if (allowed !== true) throw new CommandError('FORBIDDEN');
    return { assignmentId: access.assignmentId, version: access.version, epoch: account.session_epoch };
  }

  // Called ONLY within an authorized command's apply(), after changing its object/version.
  // Its deferred FK and receipt trigger bind the reference to that exact applied fact at commit.
  enqueue(context: CommandContext, command: Command, kind: string, routeRevision: string): void {
    requireTransaction(this.db);
    if (context.tenantId !== this.context.tenantId || context.locationId !== this.context.locationId ||
        !validId(command.commandId) || !validId(command.objectId) || !Number.isSafeInteger(command.expectedVersion) ||
        command.expectedVersion < 0 || command.expectedVersion >= Number.MAX_SAFE_INTEGER || !validLabel(routeRevision, 128)) invalid();
    const now = Date.now();
    const job: Job = { tenant_id: context.tenantId, location_id: context.locationId, id: command.commandId, actor_id: context.actorId,
      command_type: command.type, kind, object_id: command.objectId, object_version: command.expectedVersion + 1, route_revision: routeRevision,
      assignment_id: '', assignment_version: 0, account_epoch: 0, state: 'queued', version: 1, attempt: 0, generation: 0,
      created_at: now, available_at: now, lease_owner: null, lease_token: null, lease_until: null, outcome: null, external_ref: null };
    const access = this.authorize(job, false);
    job.assignment_id = access.assignmentId; job.assignment_version = access.version; job.account_epoch = access.epoch;
    this.db.prepare(`INSERT INTO outbox_jobs(tenant_id,location_id,id,actor_id,command_type,kind,object_id,object_version,route_revision,
      assignment_id,assignment_version,account_epoch,state,version,attempt,generation,created_at,available_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(job.tenant_id, job.location_id, job.id, job.actor_id, job.command_type, job.kind,
      job.object_id, job.object_version, job.route_revision, job.assignment_id, job.assignment_version, job.account_epoch,
      job.state, job.version, job.attempt, job.generation, job.created_at, job.available_at);
    this.history(job, 'enqueued', now);
  }

  private recover(now: number, chatSource: string | null): void {
    const expired = this.db.prepare<{ tenant: string; point: string; now: number; chatSource: string | null; limit: number }, Job>(
      `SELECT j.* FROM outbox_jobs j WHERE j.tenant_id=@tenant AND j.location_id=@point
        AND j.state IN ('leased','sending') AND j.lease_until<=@now
        ${chatSource === null ? '' : chatDispatchScope} ORDER BY j.lease_until,j.id LIMIT @limit`)
      .all({ tenant: this.context.tenantId, point: this.context.locationId, now, chatSource, limit: RECOVERY_BATCH });
    for (const job of expired) {
      if (job.state === 'leased') {
        job.state = 'queued'; job.lease_owner = null; job.lease_token = null; job.lease_until = null;
        this.save(job, 'preparation_expired', now);
      } else {
        job.state = 'unknown'; job.outcome = 'unknown';
        this.save(job, 'admission_expired', now);
      }
    }
  }
  claim(owner: string, chatScope: ChatDispatchScope | null = null): Lease | null {
    if (!validId(owner) || (chatScope && !validId(chatScope.sourceId))) invalid();
    return transaction(this.db, () => {
      // A replaced credential cannot claim or recover jobs for a re-enabled source.
      if (chatScope && chatScope.isCurrent(this.db) !== true) return null;
      const chatSource = chatScope?.sourceId ?? null;
      const now = Date.now(); // AFTER acquiring the writer, never before a busy wait.
      this.recover(now, chatSource);
      const job = this.db.prepare<{ tenant: string; point: string; now: number; chatSource: string | null }, Job>(
        `SELECT j.* FROM outbox_jobs j WHERE j.tenant_id=@tenant AND j.location_id=@point AND j.state IN ('queued','retry_wait')
          AND j.available_at<=@now ${chatSource === null ? '' : chatDispatchScope} ORDER BY j.available_at,j.created_at,j.id LIMIT 1`)
        .get({ tenant: this.context.tenantId, point: this.context.locationId, now, chatSource });
      if (!job) return null;
      job.state = 'leased'; job.generation++; job.lease_owner = owner; job.lease_token = randomUUID(); job.lease_until = now + LEASE_MS;
      job.outcome = null; job.external_ref = null;
      this.save(job, 'claimed', now);
      return Object.freeze({ id: job.id, tenantId: job.tenant_id, locationId: job.location_id, owner, token: job.lease_token, generation: job.generation });
    });
  }
  private owned(lease: Lease): Job | undefined {
    if (!lease || lease.tenantId !== this.context.tenantId || lease.locationId !== this.context.locationId || !validId(lease.id) ||
        !validId(lease.owner) || !validId(lease.token) || !Number.isSafeInteger(lease.generation)) return undefined;
    const job = this.read(lease.id);
    return job && job.lease_owner === lease.owner && job.lease_token === lease.token && job.generation === lease.generation ? job : undefined;
  }
  admit(lease: Lease): Admission | null {
    return transaction(this.db, () => {
      const now = Date.now(), job = this.owned(lease);
      if (!job || job.state !== 'leased' || job.lease_until! <= now) return null;
      try { this.authorize(job, true); }
      catch (error) {
        if (!(error instanceof CommandError) || !['FORBIDDEN', 'NOT_FOUND'].includes(error.code)) throw error;
        job.state = 'blocked'; this.save(job, 'authority_or_target_changed', now); return null;
      }
      const admittedAt = Date.now();
      if (job.lease_until! <= admittedAt) return null;
      job.state = 'sending'; job.attempt++; job.lease_until = admittedAt + LEASE_MS;
      this.save(job, 'admitted', admittedAt);
      // This is durable permission, NOT proof that any external call happened. Never return it twice.
      return Object.freeze({ ...lease, attempt: job.attempt, job: reference(job) });
    });
  }
  settle(admission: Admission, result: Settlement): OutboxState | null {
    if (!result || !['accepted', 'not_sent_retryable', 'not_sent_permanent', 'unknown'].includes(result.outcome) ||
        (result.outcome === 'accepted' ? !validLabel(result.externalRef, 256) || Object.keys(result).length !== 2 : Object.keys(result).length !== 1)) invalid();
    return transaction(this.db, () => {
      const now = Date.now(), job = this.owned(admission);
      if (!job || job.attempt !== admission.attempt) return null;
      const externalRef = result.outcome === 'accepted' ? result.externalRef : null;
      if (job.outcome === result.outcome && job.external_ref === externalRef) return job.state;
      // A late, trusted acceptance may reconcile unknown; it NEVER grants permission for a new call.
      if (job.state !== 'sending' && !(job.state === 'unknown' && result.outcome === 'accepted')) return null;
      job.outcome = result.outcome; job.external_ref = externalRef;
      if (result.outcome === 'accepted') job.state = 'accepted';
      else if (result.outcome === 'unknown') job.state = 'unknown';
      else if (result.outcome === 'not_sent_retryable' && job.attempt < MAX_ATTEMPTS) {
        job.state = 'retry_wait'; job.available_at = now + Math.min(60_000, 1000 * 2 ** (job.attempt - 1));
      } else job.state = 'dead_letter';
      this.save(job, result.outcome, now);
      return job.state;
    });
  }
}
