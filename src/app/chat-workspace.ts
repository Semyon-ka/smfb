import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { requirePermissions, withSessionAccess } from '../access/policy.js';
import { readCustomerInbox, readIncomingPhoto } from '../chat/inbox/store.js';
import { linkedCustomer, visibleIdentity } from '../chat/identity/store.js';
import { normalizeImage } from '../media/image.js';
import { MEDIA_HTTP_LIMITS } from '../media/http.js';
import { listCustomerOrders, readCustomerOrderPeriod } from '../orders/store.js';
import { MediaService } from '../media/store.js';
import { importOrderInboxPhoto, orderInboxMediaTarget, referenceAttachments, referenceLines, referenceOrders, referenceReceipt } from '../orders/inbox-photo.js';
import { CommandError } from '../platform/commands.js';

let incomingDownloads = 0;
let inboxImports = 0;

const fail = (code: 'VALIDATION_ERROR' | 'NOT_FOUND'): never => { throw new CommandError(code); };
function integer(value: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!/^(0|[1-9][0-9]{0,15})$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum || Number(value) > maximum) return fail('VALIDATION_ERROR');
  return Number(value);
}
function noQuery(query: unknown): void {
  if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).length) fail('VALIDATION_ERROR');
}

// Actual App composition over existing producers. No source registration, raw provider IDs,
// new auth/storage or external adapter: incoming bytes are decoded to a fresh static raster.
export function installChatWorkspace(api: FastifyInstance, db: Database, locationId: string): void {
  const orderMedia = new MediaService(db, [orderInboxMediaTarget]);
  api.get<{ Params: {id: string}; Querystring: {after?: string} }>('/ui/chats/conversations/:id/reference-orders', request => {
    const query = request.query;
    if (Object.keys(query).some(key => key !== 'after') || query.after !== undefined && typeof query.after !== 'string') return fail('VALIDATION_ERROR');
    const after = integer(query.after ?? '0', 0);
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => referenceOrders(db, ctx, request.params.id, after));
  });
  api.get<{ Params: {id: string; orderId: string} }>('/ui/chats/conversations/:id/reference-orders/:orderId', request => {
    noQuery(request.query);
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => referenceLines(db, ctx, request.params.id, request.params.orderId));
  });
  api.post<{ Params: {id: string} }>('/ui/chats/conversations/:id/order-photo-references', {bodyLimit: 8192}, async (request, reply) => {
    noQuery(request.query);
    if (inboxImports >= MEDIA_HTTP_LIMITS.uploads) throw new CommandError('TEMPORARILY_BUSY');
    const controller = new AbortController();
    const deadline = Date.now() + MEDIA_HTTP_LIMITS.deadlineMs;
    const abort = () => controller.abort();
    const timer = setTimeout(abort, MEDIA_HTTP_LIMITS.deadlineMs).unref();
    reply.raw.once('close', abort);
    request.raw.once('aborted', abort);
    inboxImports++;
    try {
      const result = await importOrderInboxPhoto(db, orderMedia, request.session.sessionId, locationId, request.params.id, request.body,
        {signal: controller.signal, deadline}, request.id);
      return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
    } finally {
      clearTimeout(timer);
      reply.raw.off('close', abort);
      request.raw.off('aborted', abort);
      inboxImports--;
    }
  });
  api.get<{ Params: {id: string} }>('/orders/:id/inbox-photo-references', request => {
    noQuery(request.query);
    return referenceAttachments(db, request.session.sessionId, locationId, request.params.id);
  });
  api.get<{ Params: {id: string; mediaId: string}; Querystring: {commandId?: string} }>(
    '/orders/:id/inbox-photo-references/:mediaId', request => {
      if (Object.keys(request.query).length !== 1 || typeof request.query.commandId !== 'string') return fail('VALIDATION_ERROR');
      return referenceReceipt(db, orderMedia, request.session.sessionId, locationId, request.params.id, request.params.mediaId, request.query.commandId);
    });
  api.get<{Params: {id: string}; Querystring: {afterNumber?: unknown; afterArchive?: unknown}}>(
    '/ui/chats/conversations/:id/orders', request => {
      if (Object.keys(request.query).some(key => key !== 'afterNumber' && key !== 'afterArchive')) return fail('VALIDATION_ERROR');
      const cursor = request.query.afterNumber ?? '0';
      const afterArchive = request.query.afterArchive;
      if (typeof cursor !== 'string' || afterArchive !== undefined && (afterArchive !== '1' || cursor === '0')) return fail('VALIDATION_ERROR');
      const afterNumber = integer(cursor, 0);
      return withSessionAccess(db, request.session.sessionId, locationId, ctx => {
        requirePermissions(db, ctx, ['section.orders', 'orders.read']);
        const identity = visibleIdentity(db, ctx, request.params.id);
        const customerId = linkedCustomer(db, identity);
        if (customerId === null) return { customerId: null, orders: [], hasMore: false };
        return { customerId, ...listCustomerOrders(db, ctx, customerId, afterNumber, afterArchive === '1') };
      });
    });
  api.get<{Params: {id: string; number: string}}>('/ui/chats/conversations/:id/orders/:number/archive', request => {
    noQuery(request.query);
    const orderNumber = integer(request.params.number, 1);
    return withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      requirePermissions(db, ctx, ['section.orders', 'orders.read']);
      const identity = visibleIdentity(db, ctx, request.params.id);
      const customerId = linkedCustomer(db, identity);
      if (customerId === null) return fail('NOT_FOUND');
      const { start, end } = readCustomerOrderPeriod(db, ctx, customerId, orderNumber);
      // Project existing cursor keys only. Messages before capture, deleted text and unknown times
      // cannot supply an anchor. The ordinary chat pages still control the visible history.
      const incoming = db.prepare<[string, string, string], { position: number; sequence: number }>(`
        SELECT position, first_sequence AS sequence FROM chat_messages
        WHERE identity_id=? AND state<>'deleted' AND occurred_at BETWEEN ? AND ?
        ORDER BY occurred_at, first_sequence LIMIT 1
      `).get(identity.id, start, end);
      const outgoing = db.prepare<[string, string, string, number, number], { createdAt: number; messageId: string }>(`
        SELECT created_at AS createdAt, id AS messageId FROM chat_outbound_messages
        WHERE tenant_id=? AND location_id=? AND identity_id=? AND created_at BETWEEN ? AND ?
        ORDER BY created_at DESC, id DESC LIMIT 1
      `).get(ctx.tenantId, ctx.locationId, identity.id, Date.parse(start), Date.parse(end));
      return { incoming: incoming ?? null, outgoing: outgoing ?? null };
    });
  });
  api.get<{Params: {id: string}}>('/ui/chats/customers/:id', request => {
    noQuery(request.query);
    const sessionId = request.session.sessionId, customerId = request.params.id;
    const inbox = readCustomerInbox(db, sessionId, locationId, customerId);
    return withSessionAccess(db, sessionId, locationId, ctx => {
      requirePermissions(db, ctx, ['section.orders', 'orders.read', 'section.chat', 'chat.read']);
      return { customerId, conversations: inbox.conversations.map(conversation => {
        const identity = visibleIdentity(db, ctx, conversation.id);
        if (linkedCustomer(db, identity) !== customerId) return fail('NOT_FOUND');
        const source = db.prepare<[string], {platform: string}>('SELECT platform FROM chat_sources WHERE id=?').get(identity.source_id)!;
        return {id: identity.id, displayName: identity.display_name, platform: source.platform};
      }) };
    });
  });
  api.get<{Params: {id: string; sequence: string; revision: string; mediaIndex: string}}>(
    '/ui/chats/conversations/:id/incoming-media/:sequence/:revision/:mediaIndex', async (request, reply) => {
      noQuery(request.query);
      const { id, sequence, revision, mediaIndex } = request.params;
      const target = { identityId: id, sequence: integer(sequence, 1), revision: integer(revision, 1), mediaIndex: integer(mediaIndex, 0, 15) };
      const readPhoto = () => readIncomingPhoto(db, request.session.sessionId, locationId, target);
      const original = readPhoto();
      if (incomingDownloads >= MEDIA_HTTP_LIMITS.downloads) throw new CommandError('TEMPORARILY_BUSY');
      incomingDownloads++;
      let released = false;
      const release = () => { if (!released) { released = true; clearTimeout(timer); incomingDownloads--; } };
      const timer = setTimeout(() => reply.raw.destroy(), MEDIA_HTTP_LIMITS.deadlineMs).unref();
      reply.raw.once('finish', release); reply.raw.once('close', release); reply.raw.once('error', release);
      try {
        const image = await normalizeImage(original.bytes);
        const current = readPhoto();
        if (JSON.stringify(current.provenance) !== JSON.stringify(original.provenance) || !current.bytes.equals(original.bytes)) return fail('NOT_FOUND');
        return reply.type(image.mime).header('content-disposition', 'inline; filename="image.webp"')
          .header('cross-origin-resource-policy', 'same-origin').header('content-security-policy', "default-src 'none'; sandbox").send(image.bytes);
      } catch (error) { release(); throw error; }
    });
}
