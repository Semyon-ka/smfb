import { exact, isUuid, textField } from '../../customers/schema.js';

export const outboundAuthorHeader = 'x-smfb-chat-author-id';

export type Conversation = Readonly<{ id: string; displayName: string; platform: 'telegram' | 'whatsapp' | 'max' }>;
export type Cursor = Readonly<{ position: number; sequence: number }>;
export type SeenMessage = Readonly<{sequence: number; revision: number}>;
export type ChatReadState = Readonly<{version: number; unreadCount: number; firstUnread: Cursor | null}>;
export type ConversationList = Readonly<{ conversations: readonly Conversation[]; hasMore: boolean; next: string | null }>;
export type Outgoing = Readonly<{ messageId: string; identityId: string; version: number; jobId: string;
  state: 'queued' | 'accepted' | 'failed' | 'unknown'; phase: 'queued' | 'leased' | 'sending' | 'retry_wait' | 'accepted' | 'blocked' | 'dead_letter' | 'unknown'; attempt: number }>;
export type Attention = Readonly<{ attentionVersion: number; responsibleStaffId: string | null; spam: boolean; needsReply: boolean }>;
export type Attachment = Readonly<{ id: string; version: number; hash: string }>;
export type OutgoingMessage = Readonly<{ messageId: string; text: string; attachments: readonly Attachment[] | null;
  createdAt: number; authorStaffId?: string; status: Outgoing }>;
export type OutgoingCursor = Readonly<{ createdAt: number; messageId: string }>;
export type OutgoingPage = Readonly<{ outgoing: readonly OutgoingMessage[]; hasMore: boolean; next: OutgoingCursor | null }>;
export type IncomingPhotoRef = Readonly<{ sequence: number; revision: number; mediaIndex: number }>;
export type IncomingMessage = Readonly<{ sequence: number; position: number; revision: number; text: string;
  state: 'received' | 'edited' | 'deleted' | 'needs_reconciliation'; occurredAt: string | null;
  media: readonly Readonly<{ kind: 'photo' | 'file'; state: 'available' | 'pending' | 'unsupported' | 'unavailable'; photoRef: IncomingPhotoRef | null }>[] }>;
export type ConversationPage = Conversation & Readonly<{ customerId: string | null; needsReply?: boolean; attentionVersion?: number; responsibleStaffId?: string | null; spam?: boolean; mediaSupported: boolean; messages: readonly IncomingMessage[]; hasMore: boolean; next: Cursor | null;
  unresolved: number; unsupported: readonly Readonly<{ sequence: number; kind: string; description: string }>[];
  outgoing: readonly OutgoingMessage[]; outgoingHasMore: boolean }>;
export type ChatTemplate = Readonly<{ id: string; title: string; text: string }>;
export type TemplateCatalog = Readonly<{ version: number; data: Readonly<{ id: string; templates: readonly ChatTemplate[] }> }>;
export function validTemplates(v: unknown): v is readonly ChatTemplate[] {
  return Array.isArray(v) && v.length <= 100 && v.every(t => exact(t, ['id', 'title', 'text']) && isUuid(t.id) &&
    textField(t.title, 120) && chatText(t.text) && t.text.trim().length > 0) && new Set(v.map(t => t.id)).size === v.length &&
    v.reduce((n, t) => n + t.title.length + t.text.length, 0) <= 128000;
}
export function readTemplateCatalog(v: unknown): TemplateCatalog {
  if (!exact(v, ['version', 'data']) || !integer(v.version, 1) || !exact(v.data, ['id', 'templates']) ||
    !isUuid(v.data.id) || !validTemplates(v.data.templates)) return invalid();
  return frozen(structuredClone(v) as TemplateCatalog);
}
const invalid = (): never => { throw new Error('INVALID_CHAT_RESPONSE'); };
const integer = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && Number(v) >= min;
export function readChatReadState(v: unknown): ChatReadState {
  if (!exact(v, ['version', 'unreadCount', 'firstUnread']) || !integer(v.version) || !integer(v.unreadCount) ||
    (v.unreadCount === 0 ? v.firstUnread !== null : !exact(v.firstUnread, ['position', 'sequence']) ||
      !integer(v.firstUnread.position, 1) || !integer(v.firstUnread.sequence, 1))) return invalid();
  return frozen(structuredClone(v) as ChatReadState);
}
export function readSeenReceipt(v: unknown, command: import('../../platform/commands.js').Command, status: number): number {
  if (![200, 409].includes(status) || !exact(v, ['commandId', 'objectId', 'version', 'outcome', 'data']) ||
    v.commandId !== command.commandId || v.objectId !== command.objectId || !integer(v.version, 1) ||
    v.outcome !== (status === 200 ? 'applied' : 'version_conflict') ||
    (status === 200 ? v.version !== command.expectedVersion + 1 : v.version <= command.expectedVersion) ||
    !exact(v.data, ['identityId', 'seen']) || v.data.identityId !== command.objectId || !Array.isArray(v.data.seen) ||
    !v.data.seen.length || v.data.seen.length > 100 || !v.data.seen.every(m => exact(m, ['sequence', 'revision']) &&
      integer(m.sequence, 1) && integer(m.revision, 1)) || new Set(v.data.seen.map(m => m.sequence)).size !== v.data.seen.length) return invalid();
  const proposed = command.payload.seen as readonly SeenMessage[];
  if (status === 200 && (v.data.seen.length !== proposed.length || v.data.seen.some((m,n) =>
    m.sequence !== proposed[n]!.sequence || m.revision !== proposed[n]!.revision))) return invalid();
  return v.version;
}
export function readIncomingPhotoRef(v: unknown): IncomingPhotoRef {
  if (!exact(v, ['sequence', 'revision', 'mediaIndex']) || !integer(v.sequence, 1) || !integer(v.revision, 1) || !integer(v.mediaIndex) || v.mediaIndex >= 16) return invalid();
  return frozen({ sequence: v.sequence, revision: v.revision, mediaIndex: v.mediaIndex });
}
export function readAttachments(v: unknown): readonly Attachment[] {
  if (!Array.isArray(v) || v.length > 16 || !v.every(a => exact(a, ['id', 'version', 'hash']) && isUuid(a.id) && integer(a.version, 1) &&
    typeof a.hash === 'string' && /^[a-f0-9]{64}$/.test(a.hash)) || new Set(v.map(a => a.id)).size !== v.length) return invalid();
  return frozen(structuredClone(v) as Attachment[]);
}
export const chatText = (v: unknown): v is string => typeof v === 'string' && v.length <= 16000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
export function frozen<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); }
  return value;
}
function conversation(v: Record<string, unknown>): boolean {
  return isUuid(v.id) && textField(v.displayName, 240, true) && ['telegram', 'whatsapp', 'max'].includes(String(v.platform));
}
export function readList(v: unknown): ConversationList {
  if (!exact(v, ['conversations', 'hasMore', 'next']) || !Array.isArray(v.conversations) || v.conversations.length > 100 ||
    !v.conversations.every(c => exact(c, ['id', 'displayName', 'platform']) && conversation(c)) ||
    new Set(v.conversations.map(c => c.id)).size !== v.conversations.length || typeof v.hasMore !== 'boolean' ||
    (v.hasMore ? v.conversations.length !== 100 || v.next !== v.conversations.at(-1)?.id : v.next !== null)) return invalid();
  return frozen(structuredClone(v) as ConversationList);
}
export function readOutgoing(v: unknown): Outgoing {
  if (!exact(v, ['messageId', 'identityId', 'version', 'jobId', 'state', 'phase', 'attempt']) ||
    ![v.messageId, v.identityId, v.jobId].every(isUuid) || !integer(v.version, 1) || !integer(v.attempt) ||
    !['queued', 'accepted', 'failed', 'unknown'].includes(String(v.state)) ||
    !['queued', 'leased', 'sending', 'retry_wait', 'accepted', 'blocked', 'dead_letter', 'unknown'].includes(String(v.phase))) return invalid();
  const state = v.phase === 'accepted' || v.phase === 'unknown' ? v.phase : ['blocked', 'dead_letter'].includes(String(v.phase)) ? 'failed' : 'queued';
  if (state !== v.state) return invalid();
  return frozen(structuredClone(v) as Outgoing);
}
function validAttention(v: Record<string, unknown>): v is Record<string, unknown> & Attention {
  return integer(v.attentionVersion) && (v.responsibleStaffId === null || isUuid(v.responsibleStaffId)) &&
    typeof v.spam === 'boolean' && typeof v.needsReply === 'boolean' && (!v.spam || !v.needsReply);
}
export function readOutgoingWithAttention(v: unknown): Readonly<{ status: Outgoing; attention: Attention }> {
  if (!exact(v, ['status', 'attention']) || !exact(v.attention, ['attentionVersion', 'responsibleStaffId', 'spam', 'needsReply']) ||
    !validAttention(v.attention)) return invalid();
  return frozen({ status: readOutgoing(v.status), attention: { ...v.attention } });
}
const outgoingMessageKeys = ['messageId', 'text', 'attachments', 'createdAt', 'status'];
const authoredOutgoingMessageKeys = [...outgoingMessageKeys, 'authorStaffId'];
function checkOutgoingMessage(m: unknown, identityId: unknown): void {
  if ((!exact(m, outgoingMessageKeys) && (!exact(m, authoredOutgoingMessageKeys) || !isUuid(m.authorStaffId))) ||
    !isUuid(m.messageId) || !chatText(m.text) || !integer(m.createdAt)) return invalid();
  if (m.attachments !== null) readAttachments(m.attachments);
  const status = readOutgoing(m.status);
  if (status.messageId !== m.messageId || status.identityId !== identityId) return invalid();
}
export function readConversationPage(v: unknown): ConversationPage {
  const keys = ['id', 'displayName', 'platform', 'customerId', 'mediaSupported', 'messages', 'hasMore', 'next', 'unresolved', 'unsupported', 'outgoing', 'outgoingHasMore'];
  const hasAttention = v !== null && typeof v === 'object' && Object.hasOwn(v, 'needsReply');
  const workflow = ['attentionVersion', 'responsibleStaffId', 'spam'];
  const hasWorkflow = v !== null && typeof v === 'object' && workflow.some(key => Object.hasOwn(v, key));
  if (!exact(v, [...keys, ...(hasAttention ? ['needsReply'] : []), ...(hasWorkflow ? workflow : [])]) || !conversation(v) ||
    (hasAttention && typeof v.needsReply !== 'boolean') || (hasWorkflow && !validAttention(v)) ||
    !(v.customerId === null || isUuid(v.customerId)) || typeof v.mediaSupported !== 'boolean' ||
    !Array.isArray(v.messages) || v.messages.length > 100 || !v.messages.every(m => exact(m, ['sequence', 'position', 'revision', 'text', 'state', 'occurredAt', 'media']) &&
      integer(m.sequence, 1) && integer(m.position, 1) && integer(m.revision, 1) && chatText(m.text) &&
      ['received', 'edited', 'deleted', 'needs_reconciliation'].includes(String(m.state)) &&
      (m.occurredAt === null || typeof m.occurredAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(m.occurredAt) && Number.isFinite(Date.parse(m.occurredAt))) &&
      Array.isArray(m.media) && m.media.length <= 16 && m.media.every((a, index) => {
        if (!exact(a, ['kind', 'state', 'photoRef']) || !['photo', 'file'].includes(String(a.kind)) || !['available', 'pending', 'unsupported', 'unavailable'].includes(String(a.state))) return false;
        if (a.photoRef === null) return true;
        const ref = readIncomingPhotoRef(a.photoRef);
        return a.kind === 'photo' && a.state === 'available' && m.state !== 'deleted' && ref.sequence === m.sequence && ref.revision === m.revision && ref.mediaIndex === index;
      })) ||
    new Set(v.messages.map(m => m.sequence)).size !== v.messages.length ||
    typeof v.hasMore !== 'boolean' || !integer(v.unresolved) || !Array.isArray(v.unsupported) || v.unsupported.length > 100 ||
    !v.unsupported.every(u => exact(u, ['sequence', 'kind', 'description']) && integer(u.sequence, 1) && textField(u.kind, 80) && textField(u.description, 240)) ||
    !Array.isArray(v.outgoing) || v.outgoing.length > 100 || typeof v.outgoingHasMore !== 'boolean') return invalid();
  const last = v.messages.at(-1);
  if (v.hasMore ? v.messages.length !== 100 || !exact(v.next, ['position', 'sequence']) || v.next.position !== last.position || v.next.sequence !== last.sequence : v.next !== null) return invalid();
  for (let n = 1; n < v.messages.length; n++) {
    const a = v.messages[n - 1]!, b = v.messages[n]!;
    if (a.position > b.position || a.position === b.position && a.sequence >= b.sequence) return invalid();
  }
  for (const m of v.outgoing) checkOutgoingMessage(m, v.id);
  if (new Set(v.outgoing.map(m => m.messageId)).size !== v.outgoing.length || v.outgoingHasMore && v.outgoing.length !== 100) return invalid();
  return frozen(structuredClone(v) as ConversationPage);
}

export function readOutgoingPage(v: unknown, identityId: string): OutgoingPage {
  if (!exact(v, ['outgoing', 'hasMore', 'next']) || !Array.isArray(v.outgoing) || v.outgoing.length > 100 || typeof v.hasMore !== 'boolean') return invalid();
  for (const m of v.outgoing) checkOutgoingMessage(m, identityId);
  if (new Set(v.outgoing.map(m => m.messageId)).size !== v.outgoing.length) return invalid();
  for (let n = 1; n < v.outgoing.length; n++) {
    const a = v.outgoing[n - 1]!, b = v.outgoing[n]!;
    if (a.createdAt > b.createdAt || a.createdAt === b.createdAt && a.messageId >= b.messageId) return invalid();
  }
  const first = v.outgoing[0];
  if (v.hasMore ? v.outgoing.length !== 100 || !exact(v.next, ['createdAt', 'messageId']) ||
    v.next.createdAt !== first.createdAt || v.next.messageId !== first.messageId : v.next !== null) return invalid();
  return frozen(structuredClone(v) as OutgoingPage);
}
