import type { Database } from 'better-sqlite3';
import { requireTransaction } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext } from '../../platform/commands.js';

// An accepted reply covers only the exact incoming revisions recorded when it was queued.
const uncovered = `SELECT m.identity_id,m.first_sequence,m.revision FROM chat_messages m
  WHERE m.identity_id=@identityId AND m.state!='deleted' AND NOT EXISTS (
    SELECT 1 FROM chat_outbound_attention a
    JOIN chat_outbound_messages reply ON reply.id=a.message_id
    JOIN chat_outbound_revisions r ON r.message_id=reply.id
    JOIN outbox_events e ON e.tenant_id=reply.tenant_id AND e.job_id=r.command_id
    WHERE a.incoming_sequence=m.first_sequence AND a.incoming_revision=m.revision
      AND reply.tenant_id=@tenantId AND reply.location_id=@locationId AND reply.identity_id=m.identity_id
      AND e.state='accepted' AND e.reason='accepted'
  ) AND NOT EXISTS (
    SELECT 1 FROM chat_attention_dismissals d
    JOIN chat_attention_actions a ON a.tenant_id=d.tenant_id AND a.command_id=d.command_id
    WHERE a.tenant_id=@tenantId AND a.location_id=@locationId AND a.identity_id=m.identity_id
      AND d.incoming_sequence=m.first_sequence AND d.incoming_revision=m.revision
  )`;

// Both effects stop at the first unobserved, uncovered message in this conversation.
export type AttentionObservation = Readonly<{ sequence: number; revision: number }>;

const explicitMatches = `SELECT 1 FROM json_each(@visible) v
  WHERE json_extract(v.value,'$.sequence')=m.first_sequence AND json_extract(v.value,'$.revision')=m.revision`;
const seenPrefix = `WITH remaining AS (${uncovered}), first_unseen AS (
  SELECT MIN(m.first_sequence) sequence FROM remaining m WHERE NOT EXISTS (
    SELECT 1 FROM chat_seen_messages s
    WHERE s.tenant_id=@tenantId AND s.location_id=@locationId AND s.actor_id=@actorId
      AND s.identity_id=m.identity_id AND s.first_sequence=m.first_sequence AND s.revision=m.revision
      AND (@visible IS NULL OR EXISTS(${explicitMatches}))
  )
)`;
const prefixFacts = `m.first_sequence,m.revision FROM remaining m,first_unseen u
  WHERE u.sequence IS NULL OR m.first_sequence<u.sequence`;

export function recordReplyCoverage(db: Database, ctx: CommandContext, identityId: string, messageId: string): void {
  requireTransaction(db);
  db.prepare(`${seenPrefix}
    INSERT INTO chat_outbound_attention(message_id,incoming_sequence,incoming_revision)
    SELECT @messageId,${prefixFacts}`).run({ ...ctx, identityId, messageId, visible: null });
}

export function recordDismissedCoverage(db: Database, ctx: CommandContext, identityId: string, commandId: string,
  observations: readonly AttentionObservation[]): number {
  requireTransaction(db);
  const params = { ...ctx, identityId, commandId, visible: JSON.stringify(observations) };
  // Same-user observations from another screen cannot expand this command's submitted scope.
  const current = db.prepare<[typeof params], { count: number }>(`SELECT COUNT(*) count FROM chat_messages m
    JOIN chat_seen_messages s ON s.identity_id=m.identity_id AND s.first_sequence=m.first_sequence AND s.revision=m.revision
    WHERE m.identity_id=@identityId AND m.state!='deleted' AND s.tenant_id=@tenantId AND s.location_id=@locationId
      AND s.actor_id=@actorId AND EXISTS(${explicitMatches})`).get(params)!;
  if (current.count !== observations.length) throw new CommandError('VALIDATION_ERROR');
  return db.prepare(`${seenPrefix}
    INSERT INTO chat_attention_dismissals(tenant_id,command_id,incoming_sequence,incoming_revision)
    SELECT @tenantId,@commandId,${prefixFacts}`).run(params).changes;
}

export function readNeedsReply(db: Database, ctx: CommandContext, identityId: string): boolean {
  requireTransaction(db);
  const { tenantId, locationId } = ctx;
  return db.prepare<[{ tenantId: string; locationId: string; identityId: string }], { needs_reply: number }>(`
    SELECT EXISTS(${uncovered}) needs_reply`).get({ tenantId, locationId, identityId })!.needs_reply === 1;
}
