import type { Database } from 'better-sqlite3';
import { requirePermissions, requireTransaction } from '../../access/policy.js';
import { exact } from '../../customers/schema.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition } from '../../platform/commands.js';
import { visibleIdentity } from '../identity/store.js';
import { readNeedsReply, recordDismissedCoverage } from './store.js';
import type { AttentionObservation } from './store.js';

const actions = ['takeover', 'no_reply', 'spam', 'restore'] as const;
type Scope = { tenantId: string; locationId: string; identityId: string };
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
function validObservations(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.length <= 100 &&
    value.every(item => exact(item, ['sequence', 'revision']) && positive(item.sequence) && positive(item.revision)) &&
    new Set(value.map(item => item.sequence)).size === value.length;
}

function firstResponsible(db: Database, scope: Scope): string | null {
  // Admission alone and an unknown outcome do not assign a conversation. A retried reply
  // retains its original author; the confirmer of the first accepted attempt takes responsibility.
  return db.prepare<[Scope], { actor_id: string }>(`SELECT r.confirmer_id actor_id
    FROM chat_outbound_messages m JOIN chat_outbound_revisions r ON r.message_id=m.id
    JOIN outbox_events e ON e.tenant_id=m.tenant_id AND e.job_id=r.command_id
    WHERE m.tenant_id=@tenantId AND m.location_id=@locationId AND m.identity_id=@identityId
      AND e.state='accepted' AND e.reason='accepted'
    ORDER BY e.sequence LIMIT 1`).get(scope)?.actor_id ?? null;
}

export function readConversationAttention(db: Database, ctx: CommandContext, identityId: string) {
  requireTransaction(db);
  const { tenantId, locationId } = ctx;
  const scope = { tenantId, locationId, identityId };
  const local = db.prepare<[Scope], { version: number; takeover: string | null; spam: number }>(`SELECT
    COALESCE((SELECT version FROM chat_attention_actions
      WHERE tenant_id=@tenantId AND location_id=@locationId AND identity_id=@identityId ORDER BY version DESC LIMIT 1),0) version,
    (SELECT actor_id FROM chat_attention_actions
      WHERE tenant_id=@tenantId AND location_id=@locationId AND identity_id=@identityId AND action='takeover'
      ORDER BY version DESC LIMIT 1) takeover,
    EXISTS(SELECT 1 FROM chat_attention_spam WHERE tenant_id=@tenantId AND location_id=@locationId AND identity_id=@identityId) spam`).get(scope)!;
  const spam = local.spam === 1;
  return { version: local.version, responsibleStaffId: local.takeover ?? firstResponsible(db, scope),
    spam, needsReply: !spam && readNeedsReply(db, ctx, identityId) };
}

export const chatAttentionCommand: CommandDefinition = {
  type: 'chat.attention.act',
  validate(payload) {
    if (payload.confirm !== true || !actions.some(action => action === payload.action)) return false;
    return payload.action === 'no_reply' ? exact(payload, ['action', 'confirm', 'seen']) && validObservations(payload.seen)
      : exact(payload, ['action', 'confirm']);
  },
  authorize(db, ctx, cmd) {
    visibleIdentity(db, ctx, cmd.objectId);
    requirePermissions(db, ctx, ['chat.reply']);
    return true;
  },
  read(db, ctx, cmd) {
    const { version, ...data } = readConversationAttention(db, ctx, cmd.objectId);
    return version ? { version, data } : null;
  },
  apply(db, ctx, cmd, current) {
    const { action } = cmd.payload;
    const spam = current?.data.spam === true;
    if (action === 'spam' && spam || action === 'restore' && !spam) throw new CommandError('VALIDATION_ERROR');
    db.prepare(`INSERT INTO chat_attention_actions(tenant_id,location_id,identity_id,version,command_id,actor_id,action)
      VALUES(?,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, cmd.objectId, cmd.expectedVersion + 1, cmd.commandId, ctx.actorId, action);
    if (action === 'no_reply' && !recordDismissedCoverage(db, ctx, cmd.objectId, cmd.commandId,
      cmd.payload.seen as readonly AttentionObservation[])) {
      throw new CommandError('VALIDATION_ERROR');
    }
  },
  project: (_db, _ctx, _cmd, data) => data,
  auditReason: payload => payload.action as string,
};
