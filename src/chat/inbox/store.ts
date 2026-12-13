import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { transaction } from '../../database/transaction.js';
import { withSessionAccess, requirePermissions, requireTransaction } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext } from '../../platform/commands.js';
import { exact, isUuid, textField } from '../../customers/schema.js';
import { recordTelegramConnection } from '../../customers/telegram.js';
import { linkedCustomer, observeIdentity, visibleIdentity } from '../identity/store.js';
import type { Identity, Source } from '../identity/store.js';

type Capabilities = { edit: boolean; delete: boolean; media: boolean };
type Descriptor = { id: string; kind: 'photo' | 'file'; mime: string };
type Payload = { text: string; position: number; media: Descriptor[] };
type Event = { eventId: string; chatId: string; peerId: string; displayName: string; messageId: string | null;
  revision: number; occurredAt: string | null; kind: 'message' | 'edit' | 'delete' | 'media' | 'unsupported'; payload: Record<string, unknown> };
type StoredEvent = { sequence: number; revision: number; kind: Event['kind']; payload: string; body: Buffer | null; body_hash: string | null; handling: string; occurred_at: string | null };
type Message = { identity_id: string; message_id: string; first_sequence: number; position: number; revision: number; text: string; media: string; state: string; occurred_at: string | null };
type Cursor = Readonly<{ position: number; sequence: number; inclusive?: true }>;
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const fail = (code: 'VALIDATION_ERROR' | 'FORBIDDEN' | 'IDEMPOTENCY_MISMATCH' | 'NOT_FOUND' | 'INTERNAL_ERROR'): never => { throw new CommandError(code); };
const validMime = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(v) && v.length <= 100;
const validText = (v: unknown): v is string => typeof v === 'string' && v.length <= 16000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
function descriptors(v: unknown): v is Descriptor[] {
  return Array.isArray(v) && v.length <= 16 && v.every(d => exact(d, ['id', 'kind', 'mime']) && textField(d.id, 128) && ['photo', 'file'].includes(String(d.kind)) && validMime(d.mime)) && new Set(v.map(d => d.id)).size === v.length;
}
function parse(input: unknown): { event: Event; payload: string; body: Buffer | null } {
  if (!exact(input, ['eventId', 'chatId', 'peerId', 'displayName', 'messageId', 'revision', 'occurredAt', 'kind', 'payload']) ||
    !textField(input.eventId, 128) || !textField(input.chatId, 128) || !textField(input.peerId, 128) || !textField(input.displayName, 240, true) ||
    !integer(input.revision) || !(input.occurredAt === null || (typeof input.occurredAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(input.occurredAt) && Number.isFinite(Date.parse(input.occurredAt)))) ||
    !['message', 'edit', 'delete', 'media', 'unsupported'].includes(String(input.kind)) || !(input.messageId === null ? input.kind === 'unsupported' : textField(input.messageId, 128))) return fail('VALIDATION_ERROR');
  const p = input.payload; let normalized: Record<string, unknown>, body: Buffer | null = null;
  if (input.kind === 'message' || input.kind === 'edit') {
    if (!exact(p, ['text', 'position', 'media']) || !validText(p.text) || !integer(p.position) || !descriptors(p.media) || (input.kind === 'message' && input.revision !== 1)) return fail('VALIDATION_ERROR');
    normalized = { text: p.text, position: p.position, media: p.media.map(d => ({ id: d.id, kind: d.kind, mime: d.mime })) };
  } else if (input.kind === 'media') {
    if (!exact(p, ['id', 'mime', 'body']) || !textField(p.id, 128) || !validMime(p.mime) || !(p.body === null || (Buffer.isBuffer(p.body) && p.body.length > 0 && p.body.length <= 1024 * 1024))) return fail('VALIDATION_ERROR');
    body = p.body === null ? null : Buffer.from(p.body as Buffer);
    normalized = { id: p.id, mime: p.mime, state: body ? 'available' : 'unavailable', hash: body ? hash(body) : null };
  } else if (input.kind === 'delete') {
    if (!exact(p, [])) return fail('VALIDATION_ERROR'); normalized = {};
  } else {
    if (!exact(p, ['type', 'description']) || !textField(p.type, 80) || !textField(p.description, 240)) return fail('VALIDATION_ERROR');
    normalized = { type: p.type, description: p.description };
  }
  const event = { ...input, payload: normalized } as Event;
  return { event, payload: JSON.stringify(normalized), body };
}

type SourceRegistration = Readonly<{ tenantId: string; locationId: string; id: string; platform: string; accountId: string; capabilities: Capabilities }>;

// Used after a trusted binding or by a synthetic fixture inside its writer transaction.
export function registerChatSource(db: Database, input: SourceRegistration): void {
  requireTransaction(db);
  if (!exact(input, ['tenantId', 'locationId', 'id', 'platform', 'accountId', 'capabilities']) || !textField(input.tenantId, 128) || !textField(input.locationId, 128) ||
    !isUuid(input.id) || !['telegram', 'whatsapp', 'max'].includes(input.platform) || !textField(input.accountId, 128) ||
    !exact(input.capabilities, ['edit', 'delete', 'media']) || Object.values(input.capabilities).some(v => typeof v !== 'boolean')) return fail('VALIDATION_ERROR');
  if (!db.prepare('SELECT 1 FROM locations WHERE tenant_id=? AND id=?').get(input.tenantId, input.locationId)) return fail('FORBIDDEN');
  const caps = JSON.stringify({ edit: input.capabilities.edit, delete: input.capabilities.delete, media: input.capabilities.media });
  const old = db.prepare<[string], Source>('SELECT * FROM chat_sources WHERE id=?').get(input.id);
  if (old) {
    if (old.tenant_id !== input.tenantId || old.location_id !== input.locationId || old.platform !== input.platform || old.account_id !== input.accountId || old.capabilities !== caps) return fail('IDEMPOTENCY_MISMATCH');
    return;
  }
  if (db.prepare('SELECT 1 FROM chat_sources WHERE tenant_id=? AND location_id=? AND platform=? AND account_id=?').get(input.tenantId, input.locationId, input.platform, input.accountId)) return fail('IDEMPOTENCY_MISMATCH');
  if (input.platform === 'telegram') recordTelegramConnection(db, { tenantId: input.tenantId, locationId: input.locationId }, { id: input.id, available: true });
  db.prepare('INSERT INTO chat_sources VALUES(?,?,?,?,?,?)').run(input.id, input.tenantId, input.locationId, input.platform, input.accountId, caps);
}

// Trusted synthetic setup only. No HTTP route, credential, login, webhook or network client.
export function registerFakeSource(db: Database, input: SourceRegistration): void {
  transaction(db, () => registerChatSource(db, input));
}

// Recompute one message from durable, source-revision-ordered facts. Missing originals stay unresolved;
// deleted content never reappears when an older original/edit/media arrives after its tombstone.
// ponytail: per-message replay is sufficient here; add a projection cursor only after measured pressure.
function project(db: Database, identityId: string, messageId: string): void {
  const events = db.prepare<[string, string], StoredEvent>('SELECT * FROM chat_inbox_events WHERE identity_id=? AND message_id=? ORDER BY revision,sequence').all(identityId, messageId);
  const applied = events.filter(e => e.handling === 'applied'), original = applied.find(e => e.kind === 'message');
  const deleted = applied.some(e => e.kind === 'delete');
  if (deleted) db.prepare("UPDATE chat_inbox_events SET payload=json_object('position',json_extract(payload,'$.position')),body=NULL WHERE identity_id=? AND message_id=? AND kind IN('message','edit','media')").run(identityId, messageId);
  if (!original) return;
  const mutations = applied.filter(e => e.kind === 'message' || e.kind === 'edit'), latest = mutations.at(-1)!;
  const content = JSON.parse(latest.payload) as Payload, first = JSON.parse(original.payload) as Payload;
  const state = deleted ? 'deleted' : events.some(e => e.handling === 'conflict') ? 'needs_reconciliation' : latest.kind === 'edit' ? 'edited' : 'received';
  const source = db.prepare<[string], { capabilities: string }>('SELECT s.capabilities FROM chat_sources s JOIN chat_identities i ON i.source_id=s.id WHERE i.id=?').get(identityId)!;
  const canMedia = (JSON.parse(source.capabilities) as Capabilities).media;
  const media = deleted ? [] : content.media.map(d => {
    const update = applied.filter(e => e.kind === 'media').findLast(e => { const p = JSON.parse(e.payload); return p.id === d.id && p.mime === d.mime; });
    return { ...d, state: !canMedia ? 'unsupported' : update ? JSON.parse(update.payload).state : 'pending', eventSequence: update?.sequence ?? null };
  });
  db.prepare(`INSERT INTO chat_messages VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(identity_id,message_id) DO UPDATE SET
    revision=excluded.revision,text=excluded.text,media=excluded.media,state=excluded.state`)
    .run(identityId, messageId, original.sequence, first.position ?? content.position ?? 1, latest.revision, deleted ? '' : content.text, JSON.stringify(media), state, original.occurred_at);
}

export class InboxAdapter {
  constructor(private readonly db: Database, private readonly sourceId: string,
    private readonly expectedSource?: Readonly<Pick<Source, 'platform' | 'account_id'>>,
    private readonly allowSource?: () => boolean) {
    if (!isUuid(sourceId) || !db.prepare('SELECT 1 FROM chat_sources WHERE id=?').get(sourceId)) fail('FORBIDDEN');
  }
  receive(input: unknown): { sequence: number; conversationId: string; duplicate: boolean; handling: string } {
    const { event, payload, body } = parse(input);
    const fingerprint = hash(JSON.stringify({ eventId: event.eventId, chatId: event.chatId, peerId: event.peerId, displayName: event.displayName,
      messageId: event.messageId, revision: event.revision, occurredAt: event.occurredAt, kind: event.kind, payload: event.payload }));
    return transaction(this.db, () => {
      const source = this.db.prepare<[string], Source>('SELECT * FROM chat_sources WHERE id=?').get(this.sourceId);
      if (!source || (this.expectedSource && (source.platform !== this.expectedSource.platform || source.account_id !== this.expectedSource.account_id))) return fail('FORBIDDEN');
      if (this.allowSource && !this.allowSource()) return fail('FORBIDDEN');
      const prior = this.db.prepare<[string, string], { sequence: number; identity_id: string; fingerprint: string; handling: string }>('SELECT sequence,identity_id,fingerprint,handling FROM chat_inbox_events WHERE source_id=? AND event_id=?').get(source.id, event.eventId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) return fail('IDEMPOTENCY_MISMATCH');
        return { sequence: prior.sequence, conversationId: prior.identity_id, duplicate: true, handling: prior.handling };
      }
      const identity = observeIdentity(this.db, source, event.chatId, event.peerId, event.displayName), caps = JSON.parse(source.capabilities) as Capabilities;
      let handling = event.kind === 'unsupported' || (event.kind !== 'message' && !caps[event.kind as keyof Capabilities]) ? 'unsupported' : 'applied';
      if (handling === 'applied' && ['message', 'edit', 'delete'].includes(event.kind)) {
        const same = this.db.prepare<[string, string | null, number], { kind: string; payload: string; fingerprint: string }>("SELECT kind,payload,fingerprint FROM chat_inbox_events WHERE identity_id=? AND message_id=? AND revision=? AND kind IN('message','edit','delete') AND handling='applied' LIMIT 1").get(identity.id, event.messageId, event.revision);
        const tombstone = this.db.prepare("SELECT 1 FROM chat_inbox_events WHERE identity_id=? AND message_id=? AND kind='delete' AND handling='applied'").get(identity.id, event.messageId);
        if (same && !tombstone && (same.kind !== event.kind || same.payload !== payload)) handling = 'conflict';
      }
      if (handling === 'applied' && event.kind === 'media') {
        const same = this.db.prepare<[string, string | null, number, unknown], { payload: string }>("SELECT payload FROM chat_inbox_events WHERE identity_id=? AND message_id=? AND revision=? AND kind='media' AND json_extract(payload,'$.id')=? AND handling='applied' LIMIT 1").get(identity.id, event.messageId, event.revision, event.payload.id);
        if (same && same.payload !== payload) handling = 'conflict';
      }
      const receipt = this.db.prepare('INSERT INTO chat_inbox_events(source_id,event_id,identity_id,message_id,revision,kind,fingerprint,payload,body,body_hash,handling,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(source.id, event.eventId, identity.id, event.messageId, event.revision, event.kind, fingerprint, payload, body, body ? hash(body) : null, handling, event.occurredAt);
      if (event.messageId !== null) project(this.db, identity.id, event.messageId);
      return { sequence: Number(receipt.lastInsertRowid), conversationId: identity.id, duplicate: false, handling };
    }); // Receipt is returned only after COMMIT, including media/projection/identity.
  }
}

export { InboxAdapter as FakeInboxAdapter };

function history(db: Database, identity: Identity, cursor: Cursor | null) {
  const rows = db.prepare<[string, number, number, number], Message>(`SELECT * FROM chat_messages WHERE identity_id=? AND (position>? OR (position=? AND first_sequence${cursor?.inclusive ? '>=' : '>'}?)) ORDER BY position,first_sequence LIMIT 101`).all(identity.id, cursor?.position ?? 0, cursor?.position ?? 0, cursor?.sequence ?? 0);
  return { messages: rows.slice(0, 100).map(row => ({ id: row.message_id, sequence: row.first_sequence, position: row.position, revision: row.revision,
    text: row.text, state: row.state, occurredAt: row.occurred_at, media: (JSON.parse(row.media) as { id: string; kind: string; mime: string; state: string; eventSequence: number | null }[]).map(m => {
      let state = m.state;
      if (state === 'available') { const data = db.prepare<[number], { body: Buffer | null; body_hash: string | null }>('SELECT body,body_hash FROM chat_inbox_events WHERE sequence=?').get(m.eventSequence!); if (!data?.body || hash(data.body) !== data.body_hash) state = 'unavailable'; }
      return { id: m.id, kind: m.kind, mime: m.mime, state };
    }) })), hasMore: rows.length > 100, next: rows.length > 100 ? { position: rows[99]!.position, sequence: rows[99]!.first_sequence } : null,
    unresolved: db.prepare<[string], { n: number }>(`SELECT count(*) n FROM chat_inbox_events e WHERE e.identity_id=? AND e.message_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM chat_messages m WHERE m.identity_id=e.identity_id AND m.message_id=e.message_id)`).get(identity.id)!.n,
    unsupported: db.prepare<[string], { sequence: number; kind: string; payload: string }>("SELECT sequence,kind,payload FROM chat_inbox_events WHERE identity_id=? AND handling='unsupported' ORDER BY sequence DESC LIMIT 100").all(identity.id).map(e => ({ sequence: e.sequence, kind: e.kind, description: e.kind === 'unsupported' ? (JSON.parse(e.payload) as { description: string }).description : 'Возможность не поддерживается адаптером' })) };
}
export function readConversation(db: Database, sessionId: string, locationId: string, id: string, cursor: Cursor | null = null) {
  const value: unknown = cursor;
  if (value !== null && (!(exact(value, ['position', 'sequence']) || exact(value, ['position', 'sequence', 'inclusive']) && value.inclusive === true) || !integer(value.position) || !integer(value.sequence))) return fail('VALIDATION_ERROR');
  return withSessionAccess(db, sessionId, locationId, ctx => {
    const identity = visibleIdentity(db, ctx, id);
    return { id: identity.id, peerId: identity.peer_id, chatId: identity.chat_id, displayName: identity.display_name, customerId: linkedCustomer(db, identity), ...history(db, identity, cursor) };
  });
}
export function readCustomerInbox(db: Database, sessionId: string, locationId: string, customerId: string) {
  return withSessionAccess(db, sessionId, locationId, ctx => {
    requirePermissions(db, ctx, ['section.chat', 'chat.read', 'section.orders', 'orders.read']);
    if (!isUuid(customerId) || !db.prepare('SELECT 1 FROM customers WHERE tenant_id=? AND location_id=? AND id=?').get(ctx.tenantId, ctx.locationId, customerId)) return fail('FORBIDDEN');
    const identities = db.prepare<[string, string], Identity>('SELECT * FROM chat_identities WHERE tenant_id=? AND location_id=? ORDER BY id').all(ctx.tenantId, ctx.locationId).filter(i => linkedCustomer(db, i) === customerId);
    const conversations = identities.map(i => ({ id: i.id, ...history(db, i, null) }));
    return { customerId, conversations, messages: conversations.flatMap(c => c.messages.map(m => ({ conversationId: c.id, ...m }))).sort((a, b) => a.sequence - b.sequence) };
  });
}

// Server-only photo snapshot. Resolve current access, projection and the exact source event together.
export type IncomingPhotoTarget = Readonly<{ identityId: string; sequence: number; revision: number; mediaIndex: number }>;

export function readIncomingPhoto(db: Database, sessionId: string, locationId: string, target: IncomingPhotoTarget) {
  return withSessionAccess(db, sessionId, locationId, ctx => readIncomingPhotoInSession(db, ctx, target));
}

export function readIncomingPhotoInSession(db: Database, ctx: CommandContext, target: IncomingPhotoTarget) {
  const { identityId, sequence, revision, mediaIndex } = target;
  if (!integer(sequence) || !integer(revision) || !Number.isInteger(mediaIndex) || mediaIndex < 0 || mediaIndex > 15) return fail('VALIDATION_ERROR');
  requirePermissions(db, ctx, ['section.chat', 'chat.read', 'media.read']);
  const identity = visibleIdentity(db, ctx, identityId);
  const message = db.prepare<[string, number], Pick<Message, 'message_id' | 'revision' | 'state' | 'media'>>(
    'SELECT message_id,revision,state,media FROM chat_messages WHERE identity_id=? AND first_sequence=?').get(identity.id, sequence);
  if (!message || message.revision !== revision || message.state === 'deleted') return fail('NOT_FOUND');
  const projected = JSON.parse(message.media) as (Descriptor & { state: string; eventSequence: number | null })[] | null;
  const media = projected?.[mediaIndex];
  if (!media || media.kind !== 'photo' || media.state !== 'available' || !integer(media.eventSequence)) return fail('NOT_FOUND');
  const event = db.prepare<[number, string, string, string], {
    event_id: string; revision: number; fingerprint: string; payload: string; body: Buffer | null; body_hash: string | null;
  }>(`SELECT event_id,revision,fingerprint,payload,body,body_hash FROM chat_inbox_events
    WHERE sequence=? AND source_id=? AND identity_id=? AND message_id=? AND kind='media' AND handling='applied'`)
    .get(media.eventSequence, identity.source_id, identity.id, message.message_id);
  if (!event?.body || !event.body_hash || hash(event.body) !== event.body_hash) return fail('NOT_FOUND');
  const payload = JSON.parse(event.payload) as { id: string; mime: string; state: string; hash: string } | null;
  if (!payload || payload.id !== media.id || payload.mime !== media.mime || payload.state !== 'available' || payload.hash !== event.body_hash) return fail('NOT_FOUND');
  return {
    bytes: Buffer.from(event.body),
    provenance: {
      tenantId: ctx.tenantId, locationId: ctx.locationId, identityId: identity.id, sourceId: identity.source_id,
      messageId: message.message_id, sequence, revision, messageState: message.state,
      mediaIndex, mediaId: media.id, mime: media.mime, eventSequence: media.eventSequence,
      eventId: event.event_id, eventRevision: event.revision, eventFingerprint: event.fingerprint, bodyHash: event.body_hash,
    },
  };
}

export function readInboxMedia(db: Database, sessionId: string, locationId: string, conversationId: string, messageId: string, mediaId: string): Buffer {
  return withSessionAccess(db, sessionId, locationId, (ctx: CommandContext) => {
    requirePermissions(db, ctx, ['section.chat', 'chat.read', 'media.read']);
    const identity = visibleIdentity(db, ctx, conversationId);
    if (!textField(messageId, 128) || !textField(mediaId, 128)) return fail('VALIDATION_ERROR');
    const row = db.prepare<[string, string], Message>('SELECT * FROM chat_messages WHERE identity_id=? AND message_id=?').get(identity.id, messageId);
    if (!row || row.state === 'deleted') return fail('NOT_FOUND');
    const media = (JSON.parse(row.media) as { id: string; state: string; eventSequence: number | null }[]).find(m => m.id === mediaId);
    if (media?.state !== 'available') return fail('NOT_FOUND');
    const data = db.prepare<[number], { body: Buffer | null; body_hash: string | null }>('SELECT body,body_hash FROM chat_inbox_events WHERE sequence=?').get(media.eventSequence!);
    if (!data?.body || hash(data.body) !== data.body_hash) return fail('NOT_FOUND');
    return Buffer.from(data.body);
  });
}
