import { createCipheriv, createDecipheriv, createHash, createHmac, createSecretKey, randomBytes } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import type { ContextSelection } from '../../app/context.js';
import { requirePermissions, withSessionAccess } from '../../access/policy.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { exact } from '../../customers/schema.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition } from '../../platform/commands.js';
import type { DiagnosticSink } from '../../platform/logging.js';
import { confirmPairingType, disableReplacedTelegramBinding, openPairingType, readTelegramPairing, telegramPairingCommands,
  telegramSettingsPermissions as permissions } from './pairing.js';
import { TelegramT07Runtime } from './runtime.js';
import type { TelegramT07Options } from './runtime.js';

const path = '/settings/channels/telegram';
const commandType = 'settings.telegram.token.save';
const validToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]{0,15}:[A-Za-z0-9_-]{20,128}$/.test(value) &&
  Number.isSafeInteger(Number(value.split(':', 1)[0]));

function objectId(ctx: CommandContext): string {
  const hex = createHash('sha256').update(JSON.stringify(['telegram-channel', ctx.tenantId, ctx.locationId])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const aad = (ctx: ContextSelection, version: number) =>
  Buffer.from(JSON.stringify(['smfb-telegram-token-v1', ctx.tenantId, ctx.locationId, version]));

function readSealed<T>(db: Database, ctx: ContextSelection, encryptionKey: Buffer,
  project: (version: number, botId: string, bytes: Buffer) => T): T | null {
  const row = db.prepare<[string, string], { version: number; nonce: Buffer; ciphertext: Buffer; tag: Buffer }>(`
    SELECT version,nonce,ciphertext,tag FROM telegram_channel_credentials WHERE tenant_id=? AND location_id=?
  `).get(ctx.tenantId, ctx.locationId);
  if (!row) return null;
  let bytes: Buffer | undefined;
  try {
    const cipher = createDecipheriv('aes-256-gcm', encryptionKey, row.nonce, { authTagLength: 16 });
    cipher.setAAD(aad(ctx, row.version));
    cipher.setAuthTag(row.tag);
    // Authenticate sealed state before displaying it or accepting an overwrite.
    bytes = cipher.update(row.ciphertext);
    cipher.final().fill(0);
    const delimiter = bytes.indexOf(58); // ASCII colon between the bot ID and its token.
    if (delimiter < 1 || delimiter > 16) throw new CommandError('INTERNAL_ERROR');
    return project(row.version, bytes.toString('ascii', 0, delimiter), bytes);
  } catch {
    throw new CommandError('INTERNAL_ERROR');
  } finally {
    bytes?.fill(0);
  }
}
const readCredential = (db: Database, ctx: ContextSelection, encryptionKey: Buffer) =>
  readSealed(db, ctx, encryptionKey, (version, botId) => ({ version, botId }));

function tokenCommand(key: KeyObject, encryptionKey: Buffer): CommandDefinition {
  return {
    type: commandType,
    intentKey: createSecretKey(createHmac('sha256', key).update('smfb-telegram-intent-key-v1').digest()),
    validate: payload => exact(payload, ['token']) && validToken(payload.token),
    authorize(db, ctx, command) {
      requirePermissions(db, ctx, permissions);
      if (command.objectId !== objectId(ctx)) throw new CommandError('NOT_FOUND');
      return true;
    },
    read(db, ctx) {
      const version = readCredential(db, ctx, encryptionKey)?.version ?? 0;
      return version ? { version, data: { state: 'saved' } } : null;
    },
    apply(db, ctx, command) {
      const version = command.expectedVersion + 1;
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', encryptionKey, nonce, { authTagLength: 16 });
      cipher.setAAD(aad(ctx, version));
      const ciphertext = Buffer.concat([cipher.update(command.payload.token as string, 'ascii'), cipher.final()]);
      const saved = db.prepare(`
        INSERT INTO telegram_channel_credentials(tenant_id,location_id,version,nonce,ciphertext,tag)
        VALUES(?,?,?,?,?,?) ON CONFLICT(tenant_id,location_id) DO UPDATE SET
          version=excluded.version,nonce=excluded.nonce,ciphertext=excluded.ciphertext,tag=excluded.tag
        WHERE telegram_channel_credentials.version=?
      `).run(ctx.tenantId, ctx.locationId, version, nonce, ciphertext, cipher.getAuthTag(), command.expectedVersion);
      if (saved.changes !== 1) throw new CommandError('INTERNAL_ERROR');
      // Preserve old route and history, but make its queued jobs inapplicable to the replacement.
      disableReplacedTelegramBinding(db, ctx, command.expectedVersion);
    },
    project(db, ctx, _command, data) {
      requirePermissions(db, ctx, permissions);
      return data;
    },
  };
}

export function installTelegramSettings(api: FastifyInstance, db: Database, scope: ContextSelection,
  key?: KeyObject, diagnosticSink?: DiagnosticSink, trial?: TelegramT07Options): void {
  const { locationId } = scope;
  if (key && (key.type !== 'secret' || key.symmetricKeySize !== 32)) throw new Error('INVALID_TELEGRAM_CREDENTIAL_KEY');
  const encryptionKey = key && createHmac('sha256', key).update('smfb-telegram-sealing-key-v1').digest();
  const definition = key && encryptionKey ? tokenCommand(key, encryptionKey) : undefined;
  const runtime = encryptionKey && trial && new TelegramT07Runtime(db, scope, () =>
    readSealed(db, scope, encryptionKey, (version, botId, bytes) => ({ version, botId, token: bytes.toString('ascii') })),
    () => readCredential(db, scope, encryptionKey)?.version, trial);
  if (runtime && trial) {
    if (trial.createApi) api.addHook('onReady', async () => { runtime.start(); });
    else api.addHook('onListen', async () => { runtime.start(); });
    api.addHook('preClose', async () => { await runtime.close(); });
  }
  const pairing = encryptionKey && telegramPairingCommands((connection, ctx) => readCredential(connection, ctx, encryptionKey),
    runtime ? (version, chatId, openedAt) => runtime.allowsPairing(version, chatId, openedAt) : undefined);

  api.get(path, request => withSessionAccess(db, request.session.sessionId, locationId, ctx => {
    requirePermissions(db, ctx, permissions);
    if (!encryptionKey) return { state: 'unavailable' };
    const version = readCredential(db, ctx, encryptionKey)?.version ?? 0;
    return { id: objectId(ctx), version, state: version ? 'saved' : 'empty', ...(runtime ? { pairingEnabled: true } : {}) };
  }));
  api.post(path + '/commands', (request, reply) => {
    if (!definition) {
      withSessionAccess(db, request.session.sessionId, locationId, ctx => requirePermissions(db, ctx, permissions));
      return reply.code(503).send({ error: 'TELEGRAM_SETTINGS_UNAVAILABLE' });
    }
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, definition,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
  api.get(path + '/pairing', request => withSessionAccess(db, request.session.sessionId, locationId, ctx => {
    requirePermissions(db, ctx, permissions);
    const credential = encryptionKey && readCredential(db, ctx, encryptionKey);
    const pairingStatus = credential ? readTelegramPairing(db, ctx) : { state: 'unavailable' };
    return runtime ? { credentialVersion: credential ? credential.version : 0, pairing: pairingStatus, transport: runtime.snapshot() } : pairingStatus;
  }));
  api.post(path + '/pairing/commands', (request, reply) => {
    if (!pairing) {
      withSessionAccess(db, request.session.sessionId, locationId, ctx => requirePermissions(db, ctx, permissions));
      return reply.code(503).send({ error: 'TELEGRAM_SETTINGS_UNAVAILABLE' });
    }
    const type = (request.body as { type?: unknown } | null)?.type;
    const command = type === openPairingType ? pairing.open : type === confirmPairingType ? pairing.confirm : null;
    if (!command) throw new CommandError('VALIDATION_ERROR');
    const result = executeSessionCommand(db, request.session.sessionId, locationId, request.body, command,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
