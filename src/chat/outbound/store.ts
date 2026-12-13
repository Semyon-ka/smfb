import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { requirePermissions, requireTransaction, withSessionAccess } from '../../access/policy.js';
import { executeSessionCommand } from '../../access/sessions.js';
import type { ContextSelection } from '../../app/context.js';
import { exact, isUuid } from '../../customers/schema.js';
import { transaction } from '../../database/transaction.js';
import type { MediaTarget } from '../../media/store.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition, Data } from '../../platform/commands.js';
import { Outbox } from '../../platform/outbox.js';
import type { JobReference, OutboxDefinition, Settlement } from '../../platform/outbox.js';
import type { OutboxHandler } from '../../worker/core.js';
import { visibleIdentity } from '../identity/store.js';
import { recordReplyCoverage } from '../attention/store.js';

type Attachment = { id: string; version: number; hash: string };
type Message = { id: string; tenant_id: string; location_id: string; identity_id: string; source_id: string;
  original_author: string; version: number; text: string; attachments: string };
type Revision = { version: number; command_id: string; confirmer_id: string; route_revision: number; previous_job_id: string | null; decision: string; reconciliation_id: string | null };
type Job = { id: string; actor_id: string; state: string; outcome: string | null; external_ref: string | null; object_version: number; attempt: number };
type Content = { messageId: string; version: number; identityId: string; sourceId: string; text: string; attachments: { id: string; bytes: Buffer; hash: string }[] };
const kind = 'chat.outbound.send';
const permissions = ['section.chat', 'chat.read', 'chat.reply'] as const;
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const fail = (code: 'FORBIDDEN' | 'VALIDATION_ERROR' | 'NOT_FOUND' | 'INTERNAL_ERROR'): never => { throw new CommandError(code); };
const refs = (v: unknown): v is Attachment[] => Array.isArray(v) && v.length <= 16 && v.every(a => exact(a, ['id', 'version', 'hash']) &&
  isUuid(a.id) && Number.isSafeInteger(a.version) && Number(a.version)>0 && typeof a.hash === 'string' && /^[a-f0-9]{64}$/.test(a.hash)) && new Set(v.map(a => a.id)).size === v.length;
const bodyText = (v: unknown): v is string => typeof v === 'string' && v.length <= 16000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
const message = (db: Database, ctx: CommandContext, id: string) => db.prepare<[string, string, string], Message>(
  'SELECT * FROM chat_outbound_messages WHERE tenant_id=? AND location_id=? AND id=?').get(ctx.tenantId, ctx.locationId, id);
const revision = (db: Database, id: string, version: number) => db.prepare<[string, number], Revision>(
  'SELECT * FROM chat_outbound_revisions WHERE message_id=? AND version=?').get(id, version);

function route(db: Database, ctx: CommandContext, identityId: string): { sourceId: string; revision: number } {
  const identity = visibleIdentity(db, ctx, identityId);
  const row = db.prepare<[string, string, string], { revision: number; platform: string }>(`SELECT r.revision,s.platform FROM chat_outbound_routes r
    JOIN chat_sources s ON s.id=r.source_id WHERE s.id=? AND s.tenant_id=? AND s.location_id=? AND r.enabled=1`)
    .get(identity.source_id, ctx.tenantId, ctx.locationId);
  if (!row) return fail('FORBIDDEN');
  if (row.platform === 'telegram' && !db.prepare(`SELECT 1 FROM telegram_connections c JOIN telegram_dialogs d ON d.connection_id=c.id
    WHERE c.tenant_id=? AND c.location_id=? AND c.id=? AND c.available=1 AND d.id=? AND d.available=1 AND d.peer_id=? AND d.chat_id=?`)
    .get(ctx.tenantId, ctx.locationId, identity.source_id, identity.id, identity.peer_id, identity.chat_id)) return fail('FORBIDDEN');
  return { sourceId: identity.source_id, revision: row.revision };
}
function attachments(db: Database, ctx: CommandContext, identityId: string, input: Attachment[]): Content['attachments'] {
  if (input.length) {
    requirePermissions(db, ctx, ['media.read']);
    if (!db.prepare(`SELECT 1 FROM chat_identities i JOIN chat_sources s ON s.id=i.source_id
      WHERE i.id=? AND i.tenant_id=? AND i.location_id=? AND json_extract(s.capabilities,'$.media')=1`).get(identityId, ctx.tenantId, ctx.locationId)) return fail('FORBIDDEN');
  }
  return input.map(a => {
    const row = db.prepare<[string, string, string, string], { version: number; body_hash: string; body: Buffer | null }>(`SELECT version,body_hash,body FROM media_uploads
      WHERE tenant_id=? AND location_id=? AND id=? AND target_kind='chat-identity' AND target_id=? AND state='linked'`)
      .get(ctx.tenantId, ctx.locationId, a.id, identityId);
    if (!row?.body || row.version !== a.version || row.body_hash !== a.hash || hash(row.body) !== a.hash) return fail('FORBIDDEN');
    return { id: a.id, bytes: Buffer.from(row.body), hash: a.hash };
  });
}
function content(db: Database, ctx: CommandContext, job: JobReference): Content {
  requireTransaction(db);
  const m = message(db, ctx, job.objectId), r = m && revision(db, m.id, job.objectVersion);
  if (!m || !r || m.version !== job.objectVersion || r.command_id !== job.id || r.confirmer_id !== ctx.actorId) return fail('FORBIDDEN');
  const current = route(db, ctx, m.identity_id);
  if (current.sourceId !== m.source_id || String(current.revision) !== job.routeRevision || current.revision !== r.route_revision) return fail('FORBIDDEN');
  return { messageId: m.id, version: r.version, identityId: m.identity_id, sourceId: m.source_id, text: m.text,
    attachments: attachments(db, ctx, m.identity_id, JSON.parse(m.attachments) as Attachment[]) };
}
export const outboundDefinition: OutboxDefinition = { kind, permissions, authorize(db, ctx, job) { content(db, ctx, job); return true; } };

// Existing private upload/link service owns bytes and access; this is its actual chat target.
export const outboundMediaTarget: MediaTarget = { kind: 'chat-identity', readPermissions: ['section.chat', 'chat.read'],
  writePermissions: permissions, resolve(db, ctx, id) { const i = visibleIdentity(db, ctx, id); return { tenantId: i.tenant_id, locationId: i.location_id, id: i.id }; } };

// Binding composes this with source registration; fixtures keep the same transaction boundary.
export function setChatOutboundRoute(db: Database, sourceId: string, enabled: boolean): number {
  requireTransaction(db);
  if (!isUuid(sourceId) || typeof enabled !== 'boolean') return fail('VALIDATION_ERROR');
  if (!db.prepare('SELECT 1 FROM chat_sources WHERE id=?').get(sourceId)) return fail('FORBIDDEN');
  const old = db.prepare<[string], { revision: number; enabled: number }>('SELECT * FROM chat_outbound_routes WHERE source_id=?').get(sourceId);
  if (!old) db.prepare('INSERT INTO chat_outbound_routes VALUES(?,1,?)').run(sourceId, Number(enabled));
  else if (old.enabled !== Number(enabled)) db.prepare('UPDATE chat_outbound_routes SET revision=revision+1,enabled=? WHERE source_id=?').run(Number(enabled), sourceId);
  return db.prepare<[string], { revision: number }>('SELECT revision FROM chat_outbound_routes WHERE source_id=?').get(sourceId)!.revision;
}

// Trusted synthetic composition only. No route/login/credential/transport administration endpoint.
export function setFakeOutboundRoute(db: Database, sourceId: string, enabled: boolean): number {
  return transaction(db, () => setChatOutboundRoute(db, sourceId, enabled));
}

function status(db: Database, ctx: CommandContext, m: Message, jobId?: string): Data {
  visibleIdentity(db, ctx, m.identity_id);
  const r = (jobId ? db.prepare<[string, string], Revision>('SELECT * FROM chat_outbound_revisions WHERE message_id=? AND command_id=?').get(m.id, jobId) : undefined) ?? revision(db, m.id, m.version);
  if (!r) return fail('INTERNAL_ERROR');
  const j = db.prepare<[string, string], Job>('SELECT * FROM outbox_jobs WHERE tenant_id=? AND id=?').get(ctx.tenantId, r.command_id);
  if (!j) return fail('INTERNAL_ERROR');
  const state = j.state === 'accepted' || j.state === 'unknown' ? j.state : ['blocked', 'dead_letter'].includes(j.state) ? 'failed' : 'queued';
  const history = db.prepare<[string], { version: number; command_id: string; confirmer_id: string; previous_job_id: string | null; decision: string;
    state: string; reason: string; attempt: number; generation: number; occurred_at: number }>(`SELECT r.version,r.command_id,r.confirmer_id,r.previous_job_id,r.decision,
    e.state,e.reason,e.attempt,e.generation,e.occurred_at FROM chat_outbound_revisions r JOIN outbox_events e ON e.job_id=r.command_id
    WHERE r.message_id=? ORDER BY r.version,e.version`).all(m.id);
  return { messageId: m.id, identityId: m.identity_id, version: r.version, originalAuthor: m.original_author, confirmer: r.confirmer_id,
    jobId: r.command_id, previousJobId: r.previous_job_id, state, phase: j.state, attempt: j.attempt, externalRef: j.external_ref, history };
}

export class ChatOutbound {
  readonly outbox: Outbox;
  constructor(private readonly db: Database, context: ContextSelection) { this.outbox = new Outbox(db, context, [outboundDefinition]); }
  send(sessionId: string, locationId: string, input: unknown, options?: Parameters<typeof executeSessionCommand>[5]) {
    const definition: CommandDefinition = {
      type: 'chat.outbound.send', validate: p => exact(p, ['identityId', 'text', 'attachments', 'confirm']) && isUuid(p.identityId) && bodyText(p.text) &&
        refs(p.attachments) && (p.text.trim().length > 0 || p.attachments.length > 0) && p.confirm === true,
      authorize: (_db, ctx, cmd) => {
        requirePermissions(this.db, ctx, permissions); visibleIdentity(this.db, ctx, cmd.payload.identityId as string);
        const old = message(this.db, ctx, cmd.objectId);
        if (old && (old.identity_id !== cmd.payload.identityId || old.original_author !== ctx.actorId)) return fail('FORBIDDEN');
        return true;
      },
      read: (_db, ctx, cmd) => { const m = message(this.db, ctx, cmd.objectId); return m ? { version: m.version, data: { messageId: m.id } } : null; },
      apply: (_db, ctx, cmd, current) => {
        if (current) return fail('VALIDATION_ERROR');
        const identityId = cmd.payload.identityId as string, r = route(this.db, ctx, identityId);
        attachments(this.db, ctx, identityId, cmd.payload.attachments as Attachment[]);
        this.db.prepare('INSERT INTO chat_outbound_messages VALUES(?,?,?,?,?,?,1,?,?,?)').run(cmd.objectId, ctx.tenantId, ctx.locationId, identityId,
          r.sourceId, ctx.actorId, cmd.payload.text, JSON.stringify(cmd.payload.attachments), Date.now());
        recordReplyCoverage(this.db, ctx, identityId, cmd.objectId);
        this.db.prepare('INSERT INTO chat_outbound_revisions VALUES(?,1,?,?,?,NULL,\'send\',NULL,?)').run(cmd.objectId, cmd.commandId, ctx.actorId, r.revision, Date.now());
        this.outbox.enqueue(ctx, cmd, kind, String(r.revision));
      },
      project: (_db, ctx, cmd) => status(this.db, ctx, message(this.db, ctx, cmd.objectId)!, cmd.commandId),
    };
    return executeSessionCommand(this.db, sessionId, locationId, input, definition, options);
  }
  decide(sessionId: string, locationId: string, input: unknown, options?: Parameters<typeof executeSessionCommand>[5]) {
    const definition: CommandDefinition = {
      type: 'chat.outbound.decide', validate: p => exact(p, ['previousJobId', 'decision', 'reconciliationId', 'confirm']) && isUuid(p.previousJobId) &&
        ['resume_blocked', 'retry_reconciled_not_sent'].includes(String(p.decision)) && (p.reconciliationId === null || isUuid(p.reconciliationId)) && p.confirm === true,
      authorize: (_db, ctx, cmd) => { requirePermissions(this.db, ctx, permissions); const m = message(this.db, ctx, cmd.objectId); if (!m) return fail('FORBIDDEN'); visibleIdentity(this.db, ctx, m.identity_id); return true; },
      read: (_db, ctx, cmd) => { const m = message(this.db, ctx, cmd.objectId); return m ? { version: m.version, data: { messageId: m.id } } : null; },
      apply: (_db, ctx, cmd) => {
        const m = message(this.db, ctx, cmd.objectId)!, old = revision(this.db, m.id, m.version)!;
        const j = this.db.prepare<[string, string], Job>('SELECT * FROM outbox_jobs WHERE tenant_id=? AND id=?').get(ctx.tenantId, old.command_id)!;
        if (old.command_id !== cmd.payload.previousJobId) return fail('VALIDATION_ERROR');
        if (cmd.payload.decision === 'resume_blocked') {
          if (j.state !== 'blocked' || cmd.payload.reconciliationId !== null) return fail('VALIDATION_ERROR');
        } else if (j.state !== 'unknown' || !this.db.prepare("SELECT 1 FROM chat_outbound_reconciliations WHERE id=? AND job_id=? AND outcome='not_sent'").get(cmd.payload.reconciliationId, j.id)) return fail('VALIDATION_ERROR');
        const r = route(this.db, ctx, m.identity_id); attachments(this.db, ctx, m.identity_id, JSON.parse(m.attachments) as Attachment[]);
        this.db.prepare('UPDATE chat_outbound_messages SET version=version+1 WHERE id=?').run(m.id);
        this.db.prepare('INSERT INTO chat_outbound_revisions VALUES(?,?,?,?,?,?,?,?,?)').run(m.id, m.version+1, cmd.commandId, ctx.actorId, r.revision,
          old.command_id, cmd.payload.decision, cmd.payload.reconciliationId, Date.now());
        this.outbox.enqueue(ctx, cmd, kind, String(r.revision));
      },
      project: (_db, ctx, cmd) => status(this.db, ctx, message(this.db, ctx, cmd.objectId)!, cmd.commandId),
    };
    return executeSessionCommand(this.db, sessionId, locationId, input, definition, options);
  }
  read(sessionId: string, locationId: string, id: string): Data {
    if (!isUuid(id)) return fail('VALIDATION_ERROR');
    return withSessionAccess(this.db, sessionId, locationId, ctx => { const m = message(this.db, ctx, id); if (!m) return fail('FORBIDDEN'); return status(this.db, ctx, m); });
  }
}

// Synthetic effect ledger is the fake provider's durable truth, separate from outbox settlement.
// Admission captures immutable bytes under the writer lock; late revoke cannot erase that admission.
export function createFakeOutboundHandler(db: Database): OutboxHandler {
  const admitted = new Map<string, Content>();
  return { kind, permissions, authorize(connection, ctx, job) {
    const snapshot = content(connection, ctx, job);
    if (connection.prepare("SELECT 1 FROM outbox_jobs WHERE id=? AND state='leased'").get(job.id)) admitted.set(job.id, snapshot);
    return true;
  }, dispatch(job) {
    const snapshot = admitted.get(job.id); admitted.delete(job.id);
    if (!snapshot) throw new Error('FAKE_ADMISSION_REQUIRED');
    const externalRef = randomUUID();
    transaction(db, () => db.prepare('INSERT INTO chat_outbound_fake_effects VALUES(?,?,?,?,?,?)').run(job.id, externalRef,
      snapshot.messageId, snapshot.version, hash(JSON.stringify({ text: snapshot.text, attachments: snapshot.attachments.map(a => ({ id: a.id, hash: a.hash })) })), Date.now()));
    return { outcome: 'accepted', externalRef };
  } };
}

// Separate pilot composition. It can admit at most one attempt per designated author in this chat.
export function createTelegramTextOutboundHandler(scope: Readonly<{
  sourceId: string; botId: string; chatId: string; firstActorId: string; helperActorId: string; firstText?: string; helperText?: string;
}>, send: (chatId: string, text: string, signal: AbortSignal) => Promise<Settlement>): OutboxHandler {
  const { sourceId, botId, chatId, firstActorId, helperActorId } = scope;
  if (!isUuid(sourceId) || !/^[1-9][0-9]{0,15}$/.test(botId) || !/^[1-9][0-9]{0,15}$/.test(chatId) ||
    !firstActorId || !helperActorId || firstActorId === helperActorId) throw new Error('TELEGRAM_PILOT_SCOPE_INVALID');
  const admitted = new Map<string, string>();
  return { kind, permissions, authorize(connection, ctx, job) {
    const snapshot = content(connection, ctx, job);
    if (snapshot.sourceId !== sourceId || ![firstActorId, helperActorId].includes(ctx.actorId) ||
      snapshot.attachments.length || !snapshot.text.trim() || Array.from(snapshot.text).length > 4096) return false;
    const expectedText = ctx.actorId === firstActorId ? scope.firstText : scope.helperText;
    if (expectedText !== undefined && snapshot.text !== expectedText) return false;
    const target = connection.prepare(`SELECT 1 FROM chat_identities i JOIN chat_sources s ON s.id=i.source_id
      WHERE i.id=? AND s.id=? AND s.tenant_id=? AND s.location_id=? AND s.platform='telegram' AND s.account_id=? AND i.chat_id=? AND i.peer_id=?`)
      .get(snapshot.identityId, sourceId, ctx.tenantId, ctx.locationId, botId, chatId, chatId);
    if (!target) return false;
    if (connection.prepare("SELECT 1 FROM outbox_jobs WHERE tenant_id=? AND id=? AND state='leased'").get(ctx.tenantId, job.id)) {
      const prior = connection.prepare<[string, string, string, string, string], { actor_id: string; state: string }>(`
        SELECT j.actor_id,j.state FROM outbox_jobs j JOIN chat_outbound_messages m
          ON m.id=j.object_id AND m.tenant_id=j.tenant_id AND m.location_id=j.location_id
        WHERE j.tenant_id=? AND j.location_id=? AND j.kind=? AND m.source_id=? AND m.identity_id=? AND j.attempt>0`)
        .all(ctx.tenantId, ctx.locationId, kind, sourceId, snapshot.identityId);
      if (ctx.actorId === firstActorId ? prior.length !== 0 :
        prior.length !== 1 || prior[0]?.actor_id !== firstActorId || prior[0].state !== 'accepted') return false;
      admitted.set(job.id, snapshot.text);
    }
    return true;
  }, dispatch(job, signal) {
    const text = admitted.get(job.id); admitted.delete(job.id);
    return text === undefined ? { outcome: 'unknown' } : send(chatId, text, signal);
  } };
}

// Closing the fake provider operation atomically proves no effect can arrive later for this key.
// This provider-specific reconciliation fence is not another permission/start gate or real-channel claim.
export function reconcileFakeNotSent(db: Database, jobId: string): string {
  if (!isUuid(jobId)) return fail('VALIDATION_ERROR');
  return transaction(db, () => {
    if (!db.prepare("SELECT 1 FROM outbox_jobs WHERE id=? AND kind=? AND state='unknown'").get(jobId, kind) ||
      db.prepare('SELECT 1 FROM chat_outbound_fake_effects WHERE job_id=?').get(jobId)) return fail('VALIDATION_ERROR');
    const prior = db.prepare<[string], { id: string }>('SELECT id FROM chat_outbound_reconciliations WHERE job_id=?').get(jobId);
    if (prior) return prior.id;
    const id = randomUUID(); db.prepare("INSERT INTO chat_outbound_reconciliations VALUES(?,?,'not_sent',?)").run(id, jobId, Date.now()); return id;
  });
}
