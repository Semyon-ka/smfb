import { timingSafeEqual } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { isUuid, textField } from '../../customers/schema.js';
import { CommandError } from '../../platform/commands.js';
import { InboxAdapter } from '../inbox/store.js';

export const telegramWebhookSecretHeader = 'x-telegram-bot-api-secret-token';

type TelegramBotInboundBinding = Readonly<{
  sourceId: string;
  accountId: string;
  chatId: string;
  webhookSecret: string;
}>;

const telegramId = (value: string): boolean => /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
const validSecret = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

export function checkTelegramSecret(webhookSecret: string) {
  if (!validSecret(webhookSecret)) throw new CommandError('VALIDATION_ERROR');
  const expectedSecret = Buffer.from(webhookSecret);
  return (secretHeader: unknown) => {
    if (!validSecret(secretHeader) || secretHeader.length !== expectedSecret.length || !timingSafeEqual(Buffer.from(secretHeader), expectedSecret)) {
      throw new CommandError('FORBIDDEN');
    }
  };
}

export function createTelegramBotInbound(db: Database, { sourceId, accountId, chatId, webhookSecret }: TelegramBotInboundBinding,
  allowSource?: () => boolean) {
  if (!isUuid(sourceId) || !telegramId(accountId) || !telegramId(chatId)) throw new CommandError('VALIDATION_ERROR');
  const authenticate = checkTelegramSecret(webhookSecret);
  const inbox = new InboxAdapter(db, sourceId, { platform: 'telegram', account_id: accountId }, allowSource);

  return (secretHeader: unknown, update: unknown) => {
    authenticate(secretHeader);
    if (!isRecord(update) || !isInteger(update.update_id) || update.update_id < 0) throw new CommandError('VALIDATION_ERROR');
    const message = update.message;
    if (!isRecord(message) || !isRecord(message.chat) || message.chat.type !== 'private' ||
      message.chat.id !== Number(chatId) || !isRecord(message.from) || message.from.is_bot !== false ||
      message.from.id !== message.chat.id || typeof message.text !== 'string' || message.text.length === 0) return null;
    // Pairing consumes the initial command before this bound adapter sees messages.
    if (/^\/start(?:@[A-Za-z0-9_]+)?(?=\s|$)/.test(message.text)) return null;
    if (!isInteger(message.message_id) || message.message_id <= 0 || !isInteger(message.date) || message.date <= 0 || message.date > 253402300799) {
      throw new CommandError('VALIDATION_ERROR');
    }

    const names = [message.from.first_name, message.from.last_name].filter(name => textField(name, 120));
    const displayName = names.join(' ');
    return inbox.receive({
      eventId: `telegram-bot:${update.update_id}`,
      chatId,
      peerId: chatId,
      displayName: textField(displayName, 240, true) ? displayName : names[0] ?? '',
      messageId: String(message.message_id),
      revision: 1,
      occurredAt: new Date(message.date * 1000).toISOString(),
      kind: 'message',
      payload: { text: message.text, position: message.message_id, media: [] },
    });
  };
}
