import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { assertSchema } from '../database/migrate.js';
import { resolveContext } from './context.js';
import type { ContextSelection } from './context.js';
import { emitDiagnostic } from '../platform/logging.js';
import type { DiagnosticSink } from '../platform/logging.js';
import { installAuth } from '../access/http.js';
import type { AuthOptions } from '../access/http.js';
import { installPolicy } from '../access/policy-http.js';
import type { ReadOwnerAccountId } from '../access/today-publication.js';
import { CommandError } from '../platform/commands.js';
import { installMedia } from '../media/http.js';
import type { MediaTarget } from '../media/store.js';
import { installShell } from '../ui/shell/http.js';
import { installSettings } from '../settings/http.js';
import { installSyntheticProvider } from '../ai/admin/http.js';
import type { SyntheticProviderRuntime } from '../ai/admin/provider-connection.js';
import { installTelegramSettings } from '../chat/telegram/settings-http.js';
import type { TelegramT07Options } from '../chat/telegram/runtime.js';
import { installCustomers } from '../customers/http.js';
import { installOrders } from '../orders/http.js';
import type { RecipientReceiptOptions } from '../orders/validation/recipient-store.js';
import { installStockRequests } from '../stock/requests/http.js';
import { installStockVisibility } from '../stock/requests/visibility-http.js';
import { installCatalogVariants } from '../catalog/http.js';
import { installStockPrices } from '../stock/prices/http.js';
import { installStockBalances } from '../stock/balances-http.js';
import { installStockWriteoffs } from '../stock/writeoffs/http.js';
import { installStockCounts } from '../stock/counts/http.js';
import { installStockOpenings } from '../stock/openings/http.js';
import { stockWriteoffPhotoTarget } from '../stock/writeoffs/photos.js';
import { installStockReceipts } from '../stock/receipts/http.js';
import { installPartialReceipts } from '../stock/partial-receipts/http.js';
import { receiptPhotoTarget } from '../stock/receipts/photos.js';
import { stockRequestPhotoTarget } from '../stock/requests/photos.js';
import { installChats } from '../ui/chats/http.js';
import { outboundMediaTarget } from '../chat/outbound/store.js';
import { orderInboxMediaTarget } from '../orders/inbox-photo.js';
import { installChatWorkspace } from './chat-workspace.js';
import { installQuickSales } from '../sales/quick-sale-http.js';
import { installCash } from '../cash/http.js';
import { installManualPayments } from '../staff/manual-payments/http.js';
import { installAssembly } from '../bouquets/assembly/http.js';
import { installToday } from '../catalog/today/http.js';
import type { TodaySource } from '../catalog/today/http.js';
import { createTodayPhotoStaff } from '../catalog/today/photo-staff.js';
import type { TodayPhotoStaffOptions } from '../catalog/today/photo-staff.js';
import type { createStandaloneToday } from '../catalog/today/standalone.js';
import { installFulfillment } from '../fulfillment/http.js';
import { installStockTransfers } from '../stock/transfers/http.js';
import { installStorePair } from '../store-pair/http.js';
import type { StorePairOptions } from '../store-pair/http.js';
import { isStaffV71Path, STAFF_API_V71 } from '../ui/shell/staff-api.js';

export function buildApi(db: Database, selection: ContextSelection, diagnosticSink?: DiagnosticSink, authOptions?: AuthOptions,
  mediaTargets: readonly MediaTarget[] = [], recipientReceipts?: RecipientReceiptOptions, today?: TodaySource,
  storePair?: StorePairOptions, requireStaffV71 = false, telegramCredentialKey?: KeyObject, telegramTrial?: TelegramT07Options,
  cashTimeZone?: string,
  readTodayOwnerAccountId?: ReadOwnerAccountId, todayPhotoStaff?: TodayPhotoStaffOptions,
  todayPublicationStaff?: Pick<ReturnType<typeof createStandaloneToday>, 'installStaff' | 'canOpenStaff'>,
  syntheticAiProvider?: SyntheticProviderRuntime) {
  if (telegramTrial && (!telegramCredentialKey || !authOptions || !requireStaffV71)) throw new Error('TELEGRAM_STAFF_CONFIGURATION_REQUIRED');
  assertSchema(db);
  const context = resolveContext(db, selection);
  if (syntheticAiProvider && (!requireStaffV71 || authOptions?.localHttp !== true ||
      context.locationKind !== 'store' || !syntheticAiProvider.matchesPoint(context))) {
    throw new Error('INVALID_SYNTHETIC_AI_PROVIDER_SCOPE');
  }
  if (todayPhotoStaff && (!readTodayOwnerAccountId || context.locationKind !== 'store' ||
      todayPhotoStaff.scope.tenantId !== context.tenantId || todayPhotoStaff.scope.locationId !== context.locationId)) {
    throw new Error('INVALID_TODAY_PHOTO_STAFF_SCOPE');
  }
  if (todayPublicationStaff && (!today || !todayPhotoStaff)) throw new Error('INVALID_TODAY_PUBLICATION_STAFF_SCOPE');
  const photoStaff = todayPhotoStaff && readTodayOwnerAccountId && createTodayPhotoStaff(db, todayPhotoStaff, readTodayOwnerAccountId);
  const api = Fastify({ logger: false, requestIdHeader: false, genReqId: () => randomUUID(),
    bodyLimit: 16 * 1024, requestTimeout: 10000, connectionTimeout: 10000, trustProxy: false,
    rewriteUrl(request) {
      const path = request.url ?? '/';
      return isStaffV71Path(path) ? path.slice(STAFF_API_V71.length) : path;
    },
    // Router failures precede normal hooks; Fastify's default response can reflect the raw URL.
    frameworkErrors(error, request, reply) {
      const status = error.code === 'FST_ERR_MAX_PARAM_LENGTH' ? 414 : 400;
      reply.raw.once('finish', () => { emitDiagnostic({ event: 'http_completed', correlationId: request.id, statusCode: status }, diagnosticSink); });
      // There is no route schema/lifecycle here. Send only a fixed response, never the framework error.
      reply.hijack();
      reply.raw.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-correlation-id': request.id });
      reply.raw.end('{"error":"REQUEST_REJECTED"}');
      return reply;
    },
  });
  api.addHook('onRequest', async (request, reply) => {
    reply.header('x-correlation-id', request.id).header('cache-control', 'no-store').header('x-content-type-options', 'nosniff');
  });
  api.addHook('onResponse', async (request, reply) => {
    emitDiagnostic({ event: 'http_completed', correlationId: request.id, statusCode: reply.statusCode }, diagnosticSink);
  });
  // Keep raw Fastify logging disabled. Neither error details nor request URLs/body/headers are copied.
  api.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'NOT_FOUND' }));
  api.setErrorHandler((error, _request, reply) => {
    let status = 500;
    try {
      const rawCode: unknown = error !== null && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
      if (typeof rawCode === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(rawCode)) {
        return reply.code(503).send({ error: 'TEMPORARILY_BUSY' });
      }
      if (error instanceof CommandError) {
        const codes = { AUTHENTICATION_REQUIRED: 401, FORBIDDEN: 403, NOT_FOUND: 404, VALIDATION_ERROR: 400,
          IDEMPOTENCY_MISMATCH: 409, STOCK_COUNT_REVIEW_REQUIRED: 409, QUICK_SALE_NOT_READY: 409, TEMPORARILY_BUSY: 503, INTERNAL_ERROR: 500 } as const;
        const raw: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value;
        const code = typeof raw === 'string' && Object.hasOwn(codes, raw) ? raw as keyof typeof codes : 'INTERNAL_ERROR';
        return reply.code(codes[code]).send({ error: code });
      }
      const value: unknown = error !== null && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'statusCode')?.value : undefined;
      if (typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 500) status = value;
    } catch { /* Unknown exceptions still produce only a fixed internal error. */ }
    return reply.code(status).send({ error: status < 500 ? 'REQUEST_REJECTED' : 'INTERNAL_ERROR' });
  });
  api.get('/health', async () => ({ status: 'ok' }));
  if (storePair) installStorePair(api, db, storePair, context.tenantId, context.locationId);
  api.get('/ready', async (_request, reply) => {
    try {
      assertSchema(db);
      resolveContext(db, context);
      return { status: 'ready' };
    } catch { return reply.code(503).send({ status: 'unavailable' }); }
  });
  const accountIntentKey = installAuth(api, db, context.tenantId, authOptions, requireStaffV71);
  installPolicy(api, db, context.locationId, diagnosticSink, accountIntentKey, readTodayOwnerAccountId);
  installSettings(api, db, context.locationId, diagnosticSink);
  if (syntheticAiProvider) installSyntheticProvider(api, db, context.locationId, syntheticAiProvider);
  installTelegramSettings(api, db, context, telegramCredentialKey, diagnosticSink, telegramTrial);
  installCustomers(api, db, context.locationId, diagnosticSink);
  installOrders(api, db, context.locationId, diagnosticSink, recipientReceipts);
  installChats(api, db, context, diagnosticSink);
  installChatWorkspace(api, db, context.locationId);
  installCash(api, db, context.locationId, diagnosticSink, context.locationKind === 'store' ? cashTimeZone : undefined);
  if (context.locationKind === 'store' && requireStaffV71 && accountIntentKey) {
    installManualPayments(api, db, context.locationId, accountIntentKey, diagnosticSink);
  }
  if (context.locationKind === 'store') installQuickSales(api, db, context.locationId, diagnosticSink, accountIntentKey);
  installAssembly(api, db, context.locationId, diagnosticSink);
  installFulfillment(api, db, context.locationId, diagnosticSink);
  installStockRequests(api, db, context.locationId, diagnosticSink);
  installStockVisibility(api, db, context.locationId, diagnosticSink);
  installCatalogVariants(api, db, context.locationId, diagnosticSink);
  installStockPrices(api, db, context.locationId, diagnosticSink);
  installStockBalances(api, db, context.locationId);
  installStockWriteoffs(api, db, context.locationId, diagnosticSink);
  installStockCounts(api, db, context.locationId, diagnosticSink);
  installStockOpenings(api, db, context.locationId, diagnosticSink);
  installStockReceipts(api, db, context.locationId, diagnosticSink);
  installPartialReceipts(api, db, context.locationId, diagnosticSink);
  installStockTransfers(api, db, context.locationId, diagnosticSink);
  installMedia(api, db, context.locationId, [stockRequestPhotoTarget, outboundMediaTarget, receiptPhotoTarget, stockWriteoffPhotoTarget, orderInboxMediaTarget,
    ...(photoStaff ? [photoStaff.mediaTarget] : []), ...mediaTargets], diagnosticSink);
  if (photoStaff) photoStaff.install(api);
  todayPublicationStaff?.installStaff(api);
  installShell(api, db, context.locationId, todayPublicationStaff?.canOpenStaff);
  if (today) installToday(api, db, context, today);
  // Browsers do not need Expect. Node otherwise sends 100 before our session/origin/body guards.
  const rejectExpectation = (_request: unknown, response: import('node:http').ServerResponse) => {
    response.writeHead(417, { 'connection': 'close', 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    response.end('{"error":"EXPECTATION_REJECTED"}');
  };
  api.server.on('checkContinue', rejectExpectation);
  api.server.on('checkExpectation', rejectExpectation);
  api.addHook('onClose', async () => { if (db.open) db.close(); });
  return api;
}
