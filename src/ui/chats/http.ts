import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { readAccess, requirePermissions, withSessionAccess } from '../../access/policy.js';
import type { ContextSelection } from '../../app/context.js';
import { readConversation } from '../../chat/inbox/store.js';
import { chatAttentionCommand, readConversationAttention } from '../../chat/attention/actions.js';
import { linkedCustomer, visibleIdentity } from '../../chat/identity/store.js';
import { ChatOutbound } from '../../chat/outbound/store.js';
import { chatTemplatesCommand, readChatTemplates } from '../../chat/templates/store.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { isUuid } from '../../customers/schema.js';
import { CommandError } from '../../platform/commands.js';
import type { Data } from '../../platform/commands.js';
import type { DiagnosticSink } from '../../platform/logging.js';
import { outboundAuthorHeader, readAttachments, readConversationPage, readList, readOutgoing } from './protocol.js';
import type { Cursor } from './protocol.js';
import { chatSeenCommand, readChatReadState } from './read-state.js';

type OutgoingRow = { id: string; text: string; attachments: string; created_at: number; original_author: string };

const fail = (): never => { throw new CommandError('VALIDATION_ERROR'); };
function query(input: unknown, allowed: readonly string[]): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.entries(input).some(([key, value]) => !allowed.includes(key) || typeof value !== 'string')) return fail();
  return input as Record<string, string>;
}
function cursor(input: unknown): (Cursor & Readonly<{inclusive?: true}>) | null {
  const q = query(input, ['position', 'sequence', 'inclusive']);
  if (!Object.keys(q).length) return null;
  if (Object.keys(q).length !== (q.inclusive === undefined ? 2 : 3) || q.inclusive !== undefined && q.inclusive !== '1' || ![q.position, q.sequence].every(v => typeof v === 'string' && /^[1-9][0-9]{0,15}$/.test(v) && Number.isSafeInteger(Number(v)))) return fail();
  return { position: Number(q.position), sequence: Number(q.sequence), ...(q.inclusive === '1' ? {inclusive: true as const} : {}) };
}
function outgoing(data: Data) {
  // No external provider reference, routing IDs, private notes or generic producer history blob.
  return readOutgoing({ messageId: data.messageId, identityId: data.identityId, version: data.version,
    jobId: data.jobId, state: data.state, phase: data.phase, attempt: data.attempt });
}

// Thin UI bridge. Existing auth hooks must be installed by buildApi: this is not a new auth stack,
// source registration endpoint or real-channel adapter. Each producer retains its own transaction.
export function installChats(api: FastifyInstance, db: Database, context: ContextSelection, diagnosticSink?: DiagnosticSink): void {
  const producer = new ChatOutbound(db, context), locationId = context.locationId;
  api.get<{ Params: { id: string } }>('/ui/chats/conversations/:id/read-state', request => {
    query(request.query, []);
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => readChatReadState(db, ctx, request.params.id));
  });
  api.post<{ Params: { id: string } }>('/ui/chats/conversations/:id/seen', (request, reply) => {
    query(request.query, []);
    const body = request.body;
    if (!body || typeof body !== 'object' || !('objectId' in body) || body.objectId !== request.params.id) return fail();
    const result = executeSessionCommand(db, request.session.sessionId, locationId, body, chatSeenCommand,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
  api.post<{ Params: { id: string } }>('/ui/chats/conversations/:id/attention', (request, reply) => {
    query(request.query, []);
    const body = request.body;
    if (!body || typeof body !== 'object' || !('objectId' in body) || body.objectId !== request.params.id) return fail();
    const result = executeSessionCommand(db, request.session.sessionId, locationId, body, chatAttentionCommand,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
  api.get('/ui/chats/templates', request => {
    query(request.query, []);
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => ({ catalog: readChatTemplates(db, ctx) }));
  });
  // Only this administrative catalog may exceed the ordinary outbound-message body limit.
  api.post('/ui/chats/templates/commands', { bodyLimit: 1024 * 1024 }, (request, reply) => {
    query(request.query, []);
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, chatTemplatesCommand,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
  api.get('/ui/chats/conversations', request => {
    const q = query(request.query, ['after', 'spam']);
    if (q.after !== undefined && !isUuid(q.after) || q.spam !== undefined && q.spam !== '1') return fail();
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      requirePermissions(db, ctx, ['section.chat', 'chat.read']);
      const rows = db.prepare<[string, string, string, number], { id: string; display_name: string; platform: string }>(`SELECT i.id,i.display_name,s.platform
        FROM chat_identities i JOIN chat_sources s ON s.id=i.source_id
        LEFT JOIN chat_attention_spam spam ON spam.tenant_id=i.tenant_id AND spam.location_id=i.location_id AND spam.identity_id=i.id
        WHERE i.tenant_id=? AND i.location_id=? AND i.id>? AND (spam.identity_id IS NOT NULL)=?
        ORDER BY i.id LIMIT 101`).all(ctx.tenantId, ctx.locationId, q.after ?? '', Number(q.spam === '1'));
      return readList({ conversations: rows.slice(0, 100).map(r => ({ id: r.id, displayName: r.display_name, platform: r.platform })),
        hasMore: rows.length > 100, next: rows.length > 100 ? rows[99]!.id : null });
    });
  });
  api.get<{ Params: { id: string } }>('/ui/chats/conversations/:id', request => {
    const sessionId = request.session.sessionId, id = request.params.id;
    const incoming = readConversation(db, sessionId, locationId, id, cursor(request.query));
    const rows = withSessionAccess(db, sessionId, locationId, ctx => {
      const identity = visibleIdentity(db, ctx, id);
      const source = db.prepare<[string], { platform: string }>('SELECT platform FROM chat_sources WHERE id=?').get(identity.source_id)!;
      const messages = db.prepare<[string, string, string], OutgoingRow>(`SELECT id,text,attachments,created_at,original_author FROM chat_outbound_messages
        WHERE tenant_id=? AND location_id=? AND identity_id=? ORDER BY created_at DESC,id DESC LIMIT 101`).all(ctx.tenantId, ctx.locationId, id);
      return { platform: source.platform, messages };
    });
    const selected = rows.messages.slice(0, 100).reverse();
    const sent = selected.map(m => ({ messageId: m.id, text: m.text, createdAt: m.created_at, authorStaffId: m.original_author,
      status: outgoing(producer.read(sessionId, locationId, m.id)) }));
    // No awaits between these reads. Recheck live access after all independently timed producer
    // snapshots; do not advertise this assembled history as one atomic combined snapshot.
    return withSessionAccess(db, sessionId, locationId, ctx => {
      const identity = visibleIdentity(db, ctx, id);
      const mediaRead = readAccess(db, ctx).permissions.includes('media.read');
      const source = db.prepare<[string], { capabilities: string }>('SELECT capabilities FROM chat_sources WHERE id=?').get(identity.source_id)!;
      const { version: attentionVersion, ...attention } = readConversationAttention(db, ctx, identity.id);
      return readConversationPage({ id: incoming.id, displayName: incoming.displayName, platform: rows.platform,
        customerId: linkedCustomer(db, identity), attentionVersion, ...attention, mediaSupported: JSON.parse(source.capabilities).media === true,
        messages: incoming.messages.map(m => ({ sequence: m.sequence, position: m.position, revision: m.revision, text: m.text,
          state: m.state, occurredAt: m.occurredAt, media: m.media.map((a, mediaIndex) => ({ kind: a.kind, state: a.state,
            photoRef: mediaRead && m.state !== 'deleted' && a.kind === 'photo' && a.state === 'available' ? { sequence: m.sequence, revision: m.revision, mediaIndex } : null })) })),
        hasMore: incoming.hasMore, next: incoming.next, unresolved: incoming.unresolved, unsupported: incoming.unsupported,
        outgoing: sent.map((m, n) => ({ ...m, attachments: mediaRead ? readAttachments(JSON.parse(selected[n]!.attachments)) : null })), outgoingHasMore: rows.messages.length > 100 });
    });
  });
  api.get<{Params:{id:string}}>('/ui/chats/conversations/:id/outgoing',request=>{
    const q=query(request.query,['beforeCreatedAt','beforeMessageId','inclusive']);
    const before=q.beforeCreatedAt===undefined?null:Number(q.beforeCreatedAt);
    if(Object.keys(q).length&&(!/^(0|[1-9][0-9]{0,15})$/.test(q.beforeCreatedAt??'')||
      !Number.isSafeInteger(before)||!isUuid(q.beforeMessageId)||
      (q.inclusive!==undefined&&q.inclusive!=='1')))return fail();
    const sessionId=request.session.sessionId,id=request.params.id;
    const rows=withSessionAccess(db,sessionId,locationId,ctx=>{
      visibleIdentity(db,ctx,id);
      return db.prepare<[string,string,string,number|null,number|null,number|null,string],OutgoingRow>(
        `SELECT id,text,attachments,created_at,original_author FROM chat_outbound_messages WHERE tenant_id=? AND location_id=? AND identity_id=?
         AND (? IS NULL OR created_at<? OR (created_at=? AND id${q.inclusive==='1'?'<=':'<'}?)) ORDER BY created_at DESC,id DESC LIMIT 101`)
        .all(ctx.tenantId,ctx.locationId,id,before,before,before,q.beforeMessageId??'');
    });
    const selected=rows.slice(0,100).reverse();
    const messages=selected.map(m=>({messageId:m.id,text:m.text,createdAt:m.created_at,authorStaffId:m.original_author,
      status:outgoing(producer.read(sessionId,locationId,m.id))}));
    // Independently timed status reads are not one atomic history snapshot. Recheck access last.
    return withSessionAccess(db,sessionId,locationId,ctx=>{
      visibleIdentity(db,ctx,id);const first=messages[0], mediaRead=readAccess(db,ctx).permissions.includes('media.read');
      return {outgoing:messages.map((m,n)=>({...m,attachments:mediaRead?readAttachments(JSON.parse(selected[n]!.attachments)):null})),hasMore:rows.length>100,
        next:rows.length>100&&first?{createdAt:first.createdAt,messageId:first.messageId}:null};
    });
  });
  api.post('/ui/chats/outbound', (request, reply) => {
    query(request.query, []);
    const result = producer.send(request.session.sessionId, locationId, request.body, { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    if (result.outcome === 'applied' && isUuid(result.data.originalAuthor)) reply.header(outboundAuthorHeader, result.data.originalAuthor);
    return reply.code(result.outcome === 'applied' ? 200 : 409).send({ commandId: result.commandId, objectId: result.objectId,
      version: result.version, outcome: result.outcome, data: outgoing(result.data) });
  });
  api.get<{ Params: { id: string } }>('/ui/chats/outbound/:id', request => {
    const q = query(request.query, ['attention']);
    if (q.attention !== undefined && q.attention !== '1') return fail();
    const sessionId = request.session.sessionId;
    const status = outgoing(producer.read(sessionId, locationId, request.params.id));
    if (q.attention === undefined) return status;
    // Attention can change without a new outbound version. Read it with current access to the resolved conversation.
    return withSessionAccess(db, sessionId, locationId, ctx => {
      const { id } = visibleIdentity(db, ctx, status.identityId);
      const { version: attentionVersion, ...attention } = readConversationAttention(db, ctx, id);
      return { status, attention: { attentionVersion, ...attention } };
    });
  });
}
