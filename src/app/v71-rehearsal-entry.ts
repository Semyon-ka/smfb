import { createSecretKey } from 'node:crypto';
import { bootstrap, localConfiguration } from './bootstrap.js';
import { buildApi } from './api.js';
import { telegramT07Scope } from '../chat/telegram/runtime.js';
import { configuredTodayOwner } from '../access/today-publication.js';
import { configuredToday } from './today-startup.js';
import { createStandaloneToday } from '../catalog/today/standalone.js';
import { openTodayProjectionFile, requireDistinctTodayPaths } from '../catalog/today/projection-files.js';
import { CommandError } from '../platform/commands.js';

type StandaloneRehearsal = Readonly<{ profile: 'standalone_smfb'; databasePath: string; recipientKey: string }>;

export async function startServer(rehearsal?: StandaloneRehearsal) {
  let api: ReturnType<typeof buildApi> | undefined;
  let db: ReturnType<typeof bootstrap>['db'] | undefined;
  let projectionDb: ReturnType<typeof openTodayProjectionFile> | undefined;
  try {
    if (rehearsal && rehearsal.profile !== 'standalone_smfb') throw new Error('INVALID_REHEARSAL_PROFILE');
    const portText = rehearsal ? '0' : process.env['CM_PORT'] ?? '4192';
    if (!/^(0|[1-9]\d{0,4})$/.test(portText) || Number(portText) > 65535 || [4187, 4190].includes(Number(portText))) throw new Error('INVALID_PORT');
    const secret = rehearsal ? undefined : process.env['CM_SESSION_SECRET'];
    const origin = rehearsal ? undefined : process.env['CM_AUTH_ORIGIN'];
    if ((secret === undefined) !== (origin === undefined)) throw new Error('INVALID_AUTH_CONFIGURATION');
    const key = rehearsal ? rehearsal.recipientKey : process.env['CM_RECIPIENT_INTENT_KEY_BASE64URL'];
    const lifetimeText = rehearsal ? '60000' : process.env['CM_RECIPIENT_MAX_LIFETIME_MS'];
    // Never select the legacy recipient writer on the native entrypoint.
    if (!key || !/^[A-Za-z0-9_-]{43}$/.test(key) || !lifetimeText || !/^[1-9]\d*$/.test(lifetimeText)) throw new Error('RECIPIENT_POLICY_REQUIRED');
    const keyBytes = Buffer.from(key, 'base64url');
    const sessionKeyBytes = secret === undefined ? null : /^[a-fA-F0-9]{64}$/.test(secret) ? Buffer.from(secret, 'hex')
      : /^[A-Za-z0-9+/_-]{43}=?$/.test(secret) ? Buffer.from(secret, 'base64url') : Buffer.from(secret, 'utf8');
    const maxLifetimeMs = Number(lifetimeText), latestFourDigitDate = Date.parse('9999-12-31T23:59:59.999Z');
    if (keyBytes.length !== 32 || keyBytes.toString('base64url') !== key || sessionKeyBytes?.equals(keyBytes) ||
        !Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs > latestFourDigitDate - Date.now()) throw new Error('INVALID_RECIPIENT_POLICY');
    const recipientReceipts = { intentKey: createSecretKey(keyBytes), maxLifetimeMs };
    const telegramSetting = rehearsal ? undefined : process.env['CM_TELEGRAM_CREDENTIAL_KEY_BASE64URL'];
    const telegramKey = telegramSetting === undefined ? undefined : Buffer.from(telegramSetting, 'base64url');
    if (telegramKey && (telegramKey.length !== 32 || telegramKey.toString('base64url') !== telegramSetting ||
        telegramKey.equals(keyBytes) || sessionKeyBytes?.equals(telegramKey))) throw new Error('INVALID_TELEGRAM_CREDENTIAL_KEY');
    const staffProtocol = rehearsal ? 'v71' : process.env['CM_STAFF_API_PROTOCOL'];
    if (staffProtocol !== undefined && staffProtocol !== 'v71') throw new Error('INVALID_STAFF_PROTOCOL');
    if (telegramKey && (staffProtocol !== 'v71' || !secret || !origin || !process.env['CM_DATABASE_PATH'])) {
      throw new Error('TELEGRAM_STAFF_CONFIGURATION_REQUIRED');
    }
    const trialText = rehearsal ? undefined : process.env['CM_TELEGRAM_T07_SCOPE_JSON'];
    const telegramTrial = trialText === undefined ? undefined : { scope: telegramT07Scope(JSON.parse(trialText)) };
    const cashTimeZone = rehearsal ? undefined : process.env['CM_CASH_TIME_ZONE'];
    if (telegramTrial && !telegramKey) throw new Error('TELEGRAM_CREDENTIAL_KEY_REQUIRED');
    const local = rehearsal
      ? { databasePath: rehearsal.databasePath, tenantId: 'synthetic-org', locationId: 'store-1' }
      : localConfiguration();
    const todayText = rehearsal ? undefined : process.env['CM_TODAY_STARTUP_JSON'];
    const todayConfiguration = todayText === undefined ? undefined : configuredToday(todayText, local);
    if (todayConfiguration) {
      if (!process.env['CM_DATABASE_PATH'] || !secret || !origin || staffProtocol !== 'v71') throw new Error('INVALID_TODAY_CONFIGURATION');
      requireDistinctTodayPaths(local.databasePath, todayConfiguration.projectionDatabasePath);
    }
    const resources = bootstrap(local);
    db = resources.db;
    const todayOwner = rehearsal ? undefined : configuredTodayOwner(process.env['CM_TODAY_OWNER_BINDING_JSON'], resources.context);
    let today: ReturnType<typeof createStandaloneToday> | undefined;
    if (todayConfiguration) {
      if (resources.context.locationKind !== 'store' || !todayOwner?.(db, resources.context)) throw new Error('INVALID_TODAY_CONFIGURATION');
      projectionDb = openTodayProjectionFile(db, todayConfiguration.projectionDatabasePath);
      today = createStandaloneToday(db, projectionDb, todayConfiguration, todayOwner);
      try { today.materialize(); }
      catch (error) {
        if (!(error instanceof CommandError) || error.code !== 'TEMPORARILY_BUSY') throw error;
        console.error('TODAY_MATERIALIZATION_PENDING');
      }
    }
    api = buildApi(db, resources.context, undefined, secret !== undefined && origin !== undefined ? { secret, origin, localHttp: true } : undefined,
      [], recipientReceipts, today?.source, undefined, staffProtocol === 'v71', telegramKey && createSecretKey(telegramKey),
      telegramTrial, cashTimeZone, todayOwner, today?.photoStaff, today);
    api.addHook('onClose', async () => { if (projectionDb?.open) projectionDb.close(); });
    // No host override: no LAN/public exposure until authentication and permission tasks.
    const address = await api.listen({ host: '127.0.0.1', port: Number(portText) });
    const close = async () => {
      try { await api?.close(); process.disconnect?.(); }
      catch { console.error('API_STOP_FAILED'); process.exitCode = 1; }
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    // Only a parent process that forked THIS server can send its shutdown message.
    if (process.send) process.once('message', (message) => { if (message === 'stop') void close(); });
    console.log(JSON.stringify({ status: 'listening', address, mode: rehearsal?.profile ?? 'local_foundation_only' }));
  } catch {
    if (api) await api.close();
    else if (db?.open) db.close();
    if (projectionDb?.open) projectionDb.close();
    console.error('API_START_FAILED');
    process.exitCode = 1;
  }
}
