import { GrammyError } from 'grammy';
import { AbortController as GrammyAbortController } from 'abort-controller';
import type { Api } from 'grammy';
import type { Settlement } from '../../platform/outbox.js';

export function telegramTextTransport(api: Pick<Api, 'sendMessage'>, botId: string) {
  return async (chatId: string, text: string, signal: AbortSignal): Promise<Settlement> => {
    const request = new GrammyAbortController();
    const abort = () => request.abort();
    if (signal.aborted) return { outcome: 'not_sent_permanent' };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const sent = await api.sendMessage(chatId, text, undefined, request.signal);
      if (sent.chat.type !== 'private' || String(sent.chat.id) !== chatId || sent.from?.is_bot !== true ||
        String(sent.from.id) !== botId || !Number.isSafeInteger(sent.message_id) || sent.message_id <= 0) return { outcome: 'unknown' };
      return { outcome: 'accepted', externalRef: `telegram:${botId}:${chatId}:${sent.message_id}` };
    } catch (error) {
      // Only a definitive Telegram rejection is proof of no delivery. No transport retry here.
      if (error instanceof GrammyError && [400, 401, 403, 404, 429].includes(error.error_code)) return { outcome: 'not_sent_permanent' };
      return { outcome: 'unknown' };
    } finally { signal.removeEventListener('abort', abort); }
  };
}
