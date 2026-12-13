import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../../access/policy.js';
import type { ContextSelection } from '../../app/context.js';
import { exact } from '../../customers/schema.js';
import { recordTelegramConnection } from '../../customers/telegram.js';
import { transaction } from '../../database/transaction.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition } from '../../platform/commands.js';
import { registerChatSource } from '../inbox/store.js';
import { setChatOutboundRoute } from '../outbound/store.js';

export const telegramSettingsPermissions = ['section.access', 'access.manage'] as const;
export const openPairingType = 'settings.telegram.pairing.open';
export const confirmPairingType = 'settings.telegram.pairing.confirm';
const pairingWindowMs = 10 * 60_000;
type Credential = Readonly<{ version: number; botId: string }>;
type Row = { id: string; actor_id: string; bot_id: string; chat_id: string | null; source_id: string | null; opened_at: number; expires_at: number };
type State = 'waiting' | 'observed' | 'bound' | 'expired';
export type TrustedBot = Readonly<ContextSelection & { credentialVersion: number; botId: string }>;

const positiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const currentRows = `SELECT p.id,p.actor_id,p.bot_id,p.chat_id,p.source_id,p.opened_at,p.expires_at
  FROM telegram_channel_pairings p JOIN telegram_channel_credentials c USING(tenant_id,location_id)
  WHERE p.tenant_id=? AND p.location_id=? AND p.credential_version=c.version`;

function ownedRow(db: Database, ctx: CommandContext, id: string): Row | undefined {
  return db.prepare<[string, string, string, string], Row>(`${currentRows} AND p.id=? AND p.actor_id=?`)
    .get(ctx.tenantId, ctx.locationId, id, ctx.actorId);
}

function state(row: Row, now = Date.now()): State {
  return row.source_id ? 'bound' : row.expires_at <= now ? 'expired' : row.chat_id ? 'observed' : 'waiting';
}

function project(row: Row, now = Date.now()) {
  const phase = state(row, now);
  return { id: row.id, state: phase, version: row.source_id ? 3 : row.chat_id ? 2 : 1,
    expiresAt: row.expires_at, chatId: phase === 'expired' ? null : row.chat_id };
}

export function readTelegramPairing(db: Database, ctx: CommandContext) {
  requirePermissions(db, ctx, telegramSettingsPermissions);
  const now = Date.now();
  const row = db.prepare<[string, string, number], Row>(`${currentRows} AND (p.source_id IS NOT NULL OR p.expires_at>?)
    ORDER BY p.opened_at DESC LIMIT 1`).get(ctx.tenantId, ctx.locationId, now);
  if (!row) return { state: 'none' };
  if (row.actor_id !== ctx.actorId) return { state: 'owned_elsewhere' };
  return project(row, now);
}

export function telegramPairingCommands(readCredential: (db: Database, ctx: CommandContext) => Credential | null,
  allowsPairing?: (credentialVersion: number, chatId?: string, openedAt?: number) => boolean) {
  const authorize: CommandDefinition['authorize'] = (db, ctx) => {
    requirePermissions(db, ctx, telegramSettingsPermissions);
    return true;
  };
  const receipt: CommandDefinition['project'] = (db, ctx, _cmd, data) => {
    requirePermissions(db, ctx, telegramSettingsPermissions);
    return data;
  };
  const open: CommandDefinition = {
    type: openPairingType, authorize, project: receipt,
    validate: data => exact(data, ['challengeHash', 'credentialVersion']) && positiveId(data.credentialVersion) &&
      typeof data.challengeHash === 'string' && /^[a-f0-9]{64}$/.test(data.challengeHash),
    read(db, ctx, cmd) {
      const row = ownedRow(db, ctx, cmd.objectId);
      return row ? { version: 1, data: { state: 'waiting' } } : null;
    },
    apply(db, ctx, cmd) {
      const credential = readCredential(db, ctx), now = Date.now();
      if (!credential || credential.version !== cmd.payload.credentialVersion || (allowsPairing && !allowsPairing(credential.version)) ||
        db.prepare(`${currentRows} AND (p.source_id IS NOT NULL OR p.expires_at>? OR p.challenge_hash=?)`)
        .get(ctx.tenantId, ctx.locationId, now, cmd.payload.challengeHash)) throw new CommandError('FORBIDDEN');
      db.prepare(`INSERT INTO telegram_channel_pairings
        (id,tenant_id,location_id,credential_version,actor_id,bot_id,challenge_hash,opened_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(cmd.objectId, ctx.tenantId, ctx.locationId, credential.version, ctx.actorId, credential.botId,
          cmd.payload.challengeHash, now, now + pairingWindowMs);
    },
  };
  const confirm: CommandDefinition = {
    type: confirmPairingType, authorize, project: receipt,
    validate: data => exact(data, ['confirm', 'chatId', 'credentialVersion']) && data.confirm === true && positiveId(data.credentialVersion) && typeof data.chatId === 'string' &&
      /^[1-9][0-9]{0,15}$/.test(data.chatId) && positiveId(Number(data.chatId)),
    read(db, ctx, cmd) {
      const row = ownedRow(db, ctx, cmd.objectId);
      if (!row) throw new CommandError('NOT_FOUND');
      const visible = project(row);
      return { version: visible.version, data: { state: visible.state } };
    },
    apply(db, ctx, cmd) {
      const row = ownedRow(db, ctx, cmd.objectId);
      const credential = readCredential(db, ctx);
      if (!row || !row.chat_id || state(row) !== 'observed' || credential?.botId !== row.bot_id ||
        credential.version !== cmd.payload.credentialVersion || row.chat_id !== cmd.payload.chatId ||
        (allowsPairing && !allowsPairing(credential.version, row.chat_id, row.opened_at))) {
        throw new CommandError('FORBIDDEN');
      }
      // Reconnecting the same bot may retain this chat's source. Never repoint an existing source.
      const prior = db.prepare<[string, string, string], Pick<Row, 'source_id' | 'chat_id'>>(`SELECT source_id,chat_id FROM telegram_channel_pairings
        WHERE tenant_id=? AND location_id=? AND bot_id=? AND source_id IS NOT NULL ORDER BY credential_version DESC LIMIT 1`)
        .get(ctx.tenantId, ctx.locationId, row.bot_id);
      if (prior && prior.chat_id !== row.chat_id) throw new CommandError('FORBIDDEN');
      const sourceId = prior?.source_id ?? randomUUID();
      registerChatSource(db, { tenantId: ctx.tenantId, locationId: ctx.locationId, id: sourceId, platform: 'telegram',
        accountId: row.bot_id, capabilities: { edit: false, delete: false, media: false } });
      if (prior) recordTelegramConnection(db, ctx, { id: sourceId, available: true });
      setChatOutboundRoute(db, sourceId, true);
      const write = db.prepare('UPDATE telegram_channel_pairings SET source_id=? WHERE id=? AND source_id IS NULL').run(sourceId, row.id);
      if (write.changes !== 1) throw new CommandError('INTERNAL_ERROR');
    },
  };
  return { open, confirm };
}

export function disableReplacedTelegramBinding(db: Database, ctx: ContextSelection, version: number): void {
  const previous = db.prepare<[string, string, number], { source_id: string }>(`SELECT source_id FROM telegram_channel_pairings
    WHERE tenant_id=? AND location_id=? AND credential_version=? AND source_id IS NOT NULL`)
    .get(ctx.tenantId, ctx.locationId, version);
  if (!previous) return;
  recordTelegramConnection(db, ctx, { id: previous.source_id, available: false });
  setChatOutboundRoute(db, previous.source_id, false);
}

// Only a provider transport with a verified bot identity calls this boundary. Staff HTTP cannot claim a chat.
export function observeTelegramPairing(db: Database, bot: TrustedBot, update: unknown, openedSince = 0): boolean {
  if (!privateTextUpdate(update)) return false;
  const { message } = update;
  const proof = /^\/start ([A-Za-z0-9_-]{32})$/.exec(message.text)?.[1];
  if (!proof) return false;
  const hash = createHash('sha256').update(proof, 'ascii').digest('hex');
  return transaction(db, () => {
    const now = Date.now();
    if (message.date * 1000 > now + 60_000) return false;
    const row = db.prepare<[string, string, number, string, string, number, number, number], Row>(
      `${currentRows} AND p.credential_version=? AND p.bot_id=? AND p.challenge_hash=?
        AND p.expires_at>? AND p.opened_at<? AND p.opened_at>=? AND p.source_id IS NULL`)
      .get(bot.tenantId, bot.locationId, bot.credentialVersion, bot.botId, hash, now, (message.date + 1) * 1000, openedSince);
    if (!row) return false;
    const chatId = String(message.chat.id);
    if (row.chat_id !== null) return row.chat_id === chatId;
    return db.prepare('UPDATE telegram_channel_pairings SET chat_id=? WHERE id=? AND chat_id IS NULL').run(chatId, row.id).changes === 1;
  });
}

type StartUpdate = { message: { date: number; text: string; chat: { id: number } } };
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function privateTextUpdate(value: unknown): value is StartUpdate {
  if (!object(value) || !Number.isSafeInteger(value.update_id) || Number(value.update_id) < 0 || !object(value.message)) return false;
  const { message } = value;
  return positiveId(message.message_id) && positiveId(message.date) && message.date <= 253402300799 &&
    typeof message.text === 'string' && object(message.chat) && message.chat.type === 'private' && positiveId(message.chat.id) &&
    object(message.from) && message.from.is_bot === false && message.from.id === message.chat.id;
}

export function readBoundTelegramChat(db: Database, bot: TrustedBot, openedSince = 0) {
  const row = db.prepare<[string, string, number, string, number], Row>(
    `${currentRows} AND p.credential_version=? AND p.bot_id=? AND p.source_id IS NOT NULL AND p.opened_at>=?`)
    .get(bot.tenantId, bot.locationId, bot.credentialVersion, bot.botId, openedSince);
  return row?.source_id && row.chat_id ? { accountId: row.bot_id, sourceId: row.source_id, chatId: row.chat_id } : null;
}
