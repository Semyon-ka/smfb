import type { Database } from 'better-sqlite3';
import type { OutboxHandler } from '../../worker/core.js';
import { createTelegramTextOutboundHandler } from '../outbound/store.js';
import { checkTelegramSecret, createTelegramBotInbound } from './inbound.js';
import { observeTelegramPairing, readBoundTelegramChat } from './pairing.js';
import type { TrustedBot } from './pairing.js';

export function createTelegramChannelInbox(db: Database, bot: TrustedBot, webhookSecret: string, openedSince = 0) {
  const authenticate = checkTelegramSecret(webhookSecret);
  return (secretHeader: unknown, update: unknown) => {
    authenticate(secretHeader);
    const bound = readBoundTelegramChat(db, bot, openedSince);
    if (!bound) return { pairingObserved: observeTelegramPairing(db, bot, update, openedSince), delivery: null };
    const receive = createTelegramBotInbound(db, { ...bound, webhookSecret },
      () => readBoundTelegramChat(db, bot, openedSince)?.sourceId === bound.sourceId);
    return { pairingObserved: false, delivery: receive(secretHeader, update) };
  };
}

// T07 uses the existing first-author and helper dispatch limit in the worker.
export function createBoundTelegramTextOutbox(db: Database, bot: TrustedBot,
  actors: { firstActorId: string; helperActorId: string; firstText?: string; helperText?: string },
  send: Parameters<typeof createTelegramTextOutboundHandler>[1]): OutboxHandler {
  const binding = readBoundTelegramChat(db, bot);
  if (!binding) throw new Error('TELEGRAM_CHAT_NOT_BOUND');
  const current = (connection: Database) => readBoundTelegramChat(connection, bot)?.sourceId === binding.sourceId;
  const handler = createTelegramTextOutboundHandler(
    { ...actors, sourceId: binding.sourceId, botId: bot.botId, chatId: binding.chatId },
    async (chatId, text, signal) => current(db) ? send(chatId, text, signal) : { outcome: 'not_sent_permanent' });
  return {
    ...handler,
    chatDispatchScope: { sourceId: binding.sourceId, isCurrent: current },
    authorize: (connection, ctx, job) => current(connection) && handler.authorize(connection, ctx, job),
  };
}
