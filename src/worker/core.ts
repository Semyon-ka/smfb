import { randomUUID } from 'node:crypto';
import { setTimeout as delay, setImmediate as yieldTurn } from 'node:timers/promises';
import type { Database } from 'better-sqlite3';
import { resolveContext } from '../app/context.js';
import type { ContextSelection } from '../app/context.js';
import { transaction } from '../database/transaction.js';
import { isUuid } from '../customers/schema.js';
import { Outbox } from '../platform/outbox.js';
import type { Admission, ChatDispatchScope, JobReference, OutboxDefinition, OutboxState, Settlement } from '../platform/outbox.js';

export type OutboxHandler = OutboxDefinition & Readonly<{
  chatDispatchScope?: ChatDispatchScope;
  // Trusted, bundled code only. Resolve after ALL work for this call ends. Rejection/abort is NOT no-effect.
  // No automatic retries inside an adapter; only a proven terminal acknowledgement may be accepted.
  dispatch: (job: JobReference, signal: AbortSignal) => Settlement | Promise<Settlement>;
}>;
type Options = Readonly<{ deadlineMs?: number; pollMs?: number }>;
type RunState = 'running' | 'draining' | 'stopped' | 'failed';
type Reason = 'active' | 'stop_requested' | 'deadline' | 'internal_error';
// ponytail: one in-flight call per process, existing SQLite, no broker or configurable scheduling framework.
const HEARTBEAT_MS = 1000, STALE_MS = 30_000;
const unknown = (): Settlement => ({ outcome: 'unknown' });
function resultOf(value: unknown): Settlement {
  // Invalid adapter output never becomes success/retry, and raw errors/content never reach diagnostics.
  try {
    if (!value || typeof value !== 'object') return unknown();
    const result = value as Settlement;
    if (result.outcome === 'accepted' && Object.keys(value).length === 2 && typeof result.externalRef === 'string' &&
        result.externalRef.length > 0 && result.externalRef.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(result.externalRef)) {
      return { outcome: 'accepted', externalRef: result.externalRef };
    }
    if (Object.keys(value).length === 1 && ['unknown', 'not_sent_retryable', 'not_sent_permanent'].includes(result.outcome)) return { outcome: result.outcome } as Settlement;
  } catch { /* Malformed trusted adapter result is still an unknown external outcome. */ }
  return unknown();
}

/** No network/provider is bundled. The closed registry is injected by trusted server composition. */
export class OutboxWorker {
  private readonly context: ContextSelection;
  private readonly outbox: Outbox;
  private readonly handlers = new Map<string, OutboxHandler>();
  private readonly owner = randomUUID();
  private readonly deadlineMs: number;
  private readonly pollMs: number;
  private readonly chatDispatchScope: ChatDispatchScope | null;
  private started = false;
  private phase: RunState = 'running';
  private reason: Reason = 'active';

  constructor(private readonly db: Database, selection: ContextSelection, handlers: readonly OutboxHandler[] = [], options: Options = {}) {
    this.context = resolveContext(db, selection);
    this.outbox = new Outbox(db, this.context, handlers);
    this.deadlineMs = options.deadlineMs ?? 15_000;
    this.pollMs = options.pollMs ?? 250;
    const scope = handlers.find(handler => handler.chatDispatchScope !== undefined)?.chatDispatchScope;
    if (scope && (!isUuid(scope.sourceId) || typeof scope.isCurrent !== 'function' ||
      ['AsyncFunction', 'AsyncGeneratorFunction'].includes(scope.isCurrent.constructor.name) ||
      handlers.length !== 1 || handlers[0]?.kind !== 'chat.outbound.send')) {
      throw new Error('INVALID_WORKER_CLAIM_SCOPE');
    }
    this.chatDispatchScope = scope ? Object.freeze({ ...scope }) : null;
    if (!Number.isInteger(this.deadlineMs) || this.deadlineMs < 1 || this.deadlineMs > 15_000 ||
        !Number.isInteger(this.pollMs) || this.pollMs < 1 || this.pollMs > 1000) throw new Error('INVALID_WORKER_OPTIONS');
    for (const handler of handlers) {
      if (typeof handler.dispatch !== 'function') throw new Error('INVALID_WORKER_HANDLER');
      this.handlers.set(handler.kind, Object.freeze({ ...handler }));
    }
  }
  private heartbeat(): void {
    transaction(this.db, () => {
      const changed = this.db.prepare(`UPDATE worker_runs SET state=?,reason=?,heartbeat_at=?
        WHERE tenant_id=? AND location_id=? AND id=? AND state IN ('running','draining')`)
        .run(this.phase, this.reason, Date.now(), this.context.tenantId, this.context.locationId, this.owner).changes;
      if (changed !== 1) throw new Error('WORKER_HEARTBEAT_LOST');
    });
  }
  private settle(admission: Admission, result: Settlement): void {
    if (this.outbox.settle(admission, result) === null) throw new Error('WORKER_SETTLEMENT_UNCONFIRMED');
  }
  private async dispatch(admission: Admission, signal: AbortSignal): Promise<boolean> {
    const handler = this.handlers.get(admission.job.kind);
    if (!handler) throw new Error('WORKER_HANDLER_MISSING');
    const controller = new AbortController();
    const deadline = performance.now() + this.deadlineMs;
    let latched: 'stop_requested' | 'deadline' | undefined;
    let wake!: () => void;
    const interrupted = new Promise<void>(resolve => { wake = resolve; });
    const latch = (reason: 'stop_requested' | 'deadline') => { latched ??= reason; wake(); };
    const stop = () => latch('stop_requested');
    const timer = setTimeout(() => latch('deadline'), this.deadlineMs);
    signal.addEventListener('abort', stop, { once: true });
    let pending: Promise<Settlement> | undefined;
    try {
      if (signal.aborted) stop();
      // No await between this final local stop check and the single invocation; admission is already durable.
      if (!latched) {
        try { pending = Promise.resolve(handler.dispatch(admission.job, controller.signal)).then(resultOf, unknown); }
        catch { pending = Promise.resolve(unknown()); }
      }
      const result = pending ? await Promise.race([pending, interrupted]) : undefined;
      // SQLite busy waits / synchronous trusted code can delay timers. Time is checked at the boundary too.
      if (performance.now() >= deadline) latch('deadline');
      if (signal.aborted) stop();
      if (latched) {
        this.phase = 'draining'; this.reason = latched;
        // Latch precedes DB writes. A late no-effect must NEVER enable retry after this point, even on DB failure.
        this.settle(admission, unknown());
        this.heartbeat();
        controller.abort();
        const late = await pending;
        if (late?.outcome === 'accepted') this.settle(admission, late);
        return false; // A late acknowledgement cannot restart this run.
      }
      this.settle(admission, result ?? unknown());
      return true;
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', stop);
      controller.abort();
      // Also drain after storage failure. Returning is NOT allowed to leave callbacks writing to a closed DB.
      // An uncooperative adapter can stay here: the independent monitor shows draining/stale, not a clean stop.
      await pending;
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    if (this.started) throw new Error('WORKER_ALREADY_STARTED');
    this.started = true;
    if (!this.handlers.size) throw new Error('WORKER_HANDLERS_DISABLED');
    if (signal.aborted) return;
    transaction(this.db, () => {
      const now = Date.now();
      this.db.prepare('INSERT INTO worker_runs(tenant_id,location_id,id,state,reason,started_at,heartbeat_at) VALUES(?,?,?,?,?,?,?)')
        .run(this.context.tenantId, this.context.locationId, this.owner, 'running', 'active', now, now);
    });
    const fault = new AbortController(), stop = AbortSignal.any([signal, fault.signal]);
    let heartbeatFailed = false;
    const timer = setInterval(() => {
      try { this.heartbeat(); }
      catch { heartbeatFailed = true; clearInterval(timer); fault.abort(); }
    }, HEARTBEAT_MS);
    try {
      while (!stop.aborted) {
        const lease = this.outbox.claim(this.owner, this.chatDispatchScope);
        if (stop.aborted) break;
        const admission = lease ? this.outbox.admit(lease) : null;
        if (admission && !await this.dispatch(admission, stop)) break;
        // A fast/synchronous backlog must not starve heartbeat, signals or IPC in an endless microtask chain.
        if (admission) await yieldTurn();
        if (!admission) await delay(this.pollMs, undefined, { signal: stop }).catch(() => {});
      }
      if (heartbeatFailed) throw new Error('WORKER_HEARTBEAT_FAILED');
      this.phase = 'stopped';
      if (this.reason === 'active') this.reason = 'stop_requested';
      this.heartbeat();
    } catch {
      this.phase = 'failed'; this.reason = 'internal_error';
      try { this.heartbeat(); } catch { /* No durable stop claim: an independent reader will see stale/unavailable. */ }
      throw new Error('WORKER_RUN_FAILED');
    } finally { clearInterval(timer); }
  }
}

/** Local operator read, NOT a public/user endpoint and NOT permission to take over a live external session. */
export function workerStatus(db: Database, selection: ContextSelection) {
  const context = resolveContext(db, selection), now = Date.now();
  type Count = { category: 'worker' | 'job' | 'overdue'; state: string; count: number; time: number | null };
  // One read statement/snapshot, no writer lock or recovery side effects, including when the worker is wedged.
  const rows = db.prepare<[number, string, string, string, string, number, string, string], Count>(`
    SELECT 'worker' category, CASE WHEN state IN ('running','draining') AND heartbeat_at<=? THEN 'stalled' ELSE state END state,
      count(*) count,max(heartbeat_at) time FROM worker_runs WHERE tenant_id=? AND location_id=? GROUP BY 2
    UNION ALL SELECT 'job',state,count(*),min(created_at) FROM outbox_jobs WHERE tenant_id=? AND location_id=? GROUP BY state
    UNION ALL SELECT 'overdue',state,count(*),NULL FROM outbox_jobs WHERE lease_until<=? AND tenant_id=? AND location_id=?
      AND state IN ('leased','sending') GROUP BY state`)
    .all(now - STALE_MS, context.tenantId, context.locationId, context.tenantId, context.locationId, now, context.tenantId, context.locationId);
  const workers = { running: 0, draining: 0, stopped: 0, failed: 0, stalled: 0 };
  const jobs: Record<OutboxState, number> = { queued: 0, leased: 0, sending: 0, retry_wait: 0, accepted: 0, unknown: 0, blocked: 0, dead_letter: 0 };
  const overdue = { leased: 0, sending: 0 };
  let lastHeartbeatAt: number | null = null, oldestPendingAt: number | null = null;
  for (const row of rows) {
    if (row.category === 'worker') {
      workers[row.state as keyof typeof workers] = row.count;
      lastHeartbeatAt = Math.max(lastHeartbeatAt ?? 0, row.time ?? 0);
    } else if (row.category === 'overdue') overdue[row.state as keyof typeof overdue] = row.count;
    else {
      jobs[row.state as OutboxState] = row.count;
      if (['queued', 'retry_wait', 'leased', 'sending'].includes(row.state)) oldestPendingAt = Math.min(oldestPendingAt ?? Infinity, row.time ?? Infinity);
    }
  }
  const attention = workers.draining + workers.failed + workers.stalled + jobs.unknown + jobs.blocked + jobs.dead_letter + overdue.leased + overdue.sending > 0;
  const status = attention ? 'attention' : workers.running ? 'running' : workers.stopped ? 'stopped' : 'not_started';
  return { status, sampledAt: now, lastHeartbeatAt, oldestPendingAt, workers, jobs, overdue };
}
