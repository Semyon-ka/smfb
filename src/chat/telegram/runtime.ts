import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Database } from 'better-sqlite3';
import { Api } from 'grammy';
import { AbortController as GrammyAbortController } from 'abort-controller';
import type { ContextSelection } from '../../app/context.js';
import { exact, isUuid } from '../../customers/schema.js';
import { transaction } from '../../database/transaction.js';
import { OutboxWorker } from '../../worker/core.js';
import { createBoundTelegramTextOutbox, createTelegramChannelInbox } from './channel.js';
import { telegramTextTransport } from './outbound.js';
import { readBoundTelegramChat } from './pairing.js';

const trialWindowMs = 20 * 60_000;
const usernamePattern = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
const testText = 'Тест T07';
const replies = { firstText: 'Учебный ответ T07 от ответственного', helperText: 'Учебный ответ T07 от помощника' };
type ProviderApi = Pick<Api, 'getMe' | 'getWebhookInfo' | 'getUpdates' | 'sendMessage'>;
type Credential = { version: number; botId: string; token: string };
type Phase = 'waiting_token' | 'checking' | 'receiving' | 'ready' | 'received' | 'complete' | 'stopped' | 'blocked';
type TrialScope = Readonly<{ runId: string; botId: string; botUsername: string; recipientId: string;
  firstActorId: string; helperActorId: string; expiresAt: number }>;
export type TelegramT07Options = Readonly<{ scope: TrialScope; createApi?: (token: string) => ProviderApi }>;

export function telegramT07Scope(value: unknown, now = Date.now()): TrialScope {
  const identifier = (value: unknown): value is string =>
    typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
  if (!exact(value, ['runId', 'botId', 'botUsername', 'recipientId', 'firstActorId', 'helperActorId', 'expiresAt']) ||
    !isUuid(value.runId) || !isUuid(value.firstActorId) || !isUuid(value.helperActorId) || value.firstActorId === value.helperActorId ||
    typeof value.botUsername !== 'string' || !usernamePattern.test(value.botUsername) || !/bot$/i.test(value.botUsername) ||
    !identifier(value.botId) || !identifier(value.recipientId) ||
    typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= now || value.expiresAt > now + trialWindowMs) {
    throw new Error('INVALID_TELEGRAM_TRIAL_SCOPE');
  }
  return { runId: value.runId, botId: value.botId, botUsername: value.botUsername, recipientId: value.recipientId,
    firstActorId: value.firstActorId, helperActorId: value.helperActorId, expiresAt: value.expiresAt };
}

export class TelegramT07Runtime {
  private phase: Phase = 'waiting_token';
  private verifiedVersion: number | null = null;
  private openedSince: number | null = null;
  private username: string | null = null;
  private readonly stop = new AbortController();
  private running?: Promise<void>;
  private readonly scope: TrialScope;

  constructor(private readonly db: Database, private readonly context: ContextSelection,
    private readonly readCredential: () => Credential | null, private readonly readVersion: () => number | undefined,
    private readonly options: TelegramT07Options) {
    this.scope = telegramT07Scope(options.scope);
  }
  snapshot() { return { state: this.phase, username: this.username }; }
  allowsPairing(version: number, chatId?: string, openedAt = Date.now()): boolean {
    return this.phase === 'receiving' && version === this.verifiedVersion && this.openedSince !== null &&
      openedAt >= this.openedSince && Date.now() < this.scope.expiresAt &&
      (chatId === undefined || chatId === this.scope.recipientId);
  }

  start(): void {
    if (this.running) throw new Error('TELEGRAM_TRIAL_ALREADY_STARTED');
    this.running = this.run();
  }
  async close(): Promise<void> {
    this.stop.abort();
    await this.running;
  }

  private async run(): Promise<void> {
    const { runId, expiresAt, botId } = this.scope;
    const signal = this.stop.signal;
    const transportStop = new GrammyAbortController();
    const abort = () => transportStop.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => this.stop.abort(), Math.max(0, expiresAt - Date.now()));
    let claimed = false;
    let worker: Promise<void> | undefined;
    try {
      const startedAt = transaction(this.db, () => {
        const time = Date.now();
        if (time >= expiresAt) throw new Error('TELEGRAM_TRIAL_EXPIRED');
        this.db.prepare('INSERT INTO telegram_t07_runtime_runs(id,tenant_id,location_id,bot_id,started_at) VALUES(?,?,?,?,?)')
          .run(runId, this.context.tenantId, this.context.locationId, botId, time);
        return time;
      });
      claimed = true;
      this.openedSince = startedAt;
      let credential: Credential | null = null;
      while (!signal.aborted && Date.now() < expiresAt) {
        credential = this.readCredential();
        if (credential) break;
        await delay(150, undefined, { signal });
      }
      if (!credential || signal.aborted) return;
      const { version } = credential;
      if (credential.botId !== botId) throw new Error('TELEGRAM_TRIAL_CREDENTIAL_BOT_MISMATCH');
      const bot = { ...this.context, botId, credentialVersion: version };
      if (this.db.prepare(`SELECT 1 FROM telegram_channel_pairings WHERE tenant_id=? AND location_id=? AND credential_version=?
        AND (source_id IS NOT NULL OR expires_at>?)`).get(this.context.tenantId, this.context.locationId, version, Date.now())) {
        throw new Error('TELEGRAM_TRIAL_EXISTING_BINDING');
      }
      if (signal.aborted || Date.now() >= expiresAt) return;
      const api = this.options.createApi
        ? this.options.createApi(credential.token)
        : new Api(credential.token, { timeoutSeconds: 8, sensitiveLogs: false });
      credential = null;
      this.phase = 'checking';
      const identity = await api.getMe(transportStop.signal);
      const matches = (name: string | undefined) => name?.toLowerCase() === this.scope.botUsername.toLowerCase();
      if (identity.is_bot !== true || String(identity.id) !== botId ||
        !(matches(identity.username) || identity.active_usernames?.some(matches))) throw new Error('TELEGRAM_TRIAL_BOT_MISMATCH');
      if (signal.aborted || Date.now() >= expiresAt) return;
      if ((await api.getWebhookInfo(transportStop.signal)).url !== '') throw new Error('TELEGRAM_TRIAL_WEBHOOK_ACTIVE');

      const secret = randomBytes(32).toString('base64url');
      const receive = createTelegramChannelInbox(this.db, bot, secret, startedAt);
      const current = () => !signal.aborted && Date.now() < expiresAt && this.readVersion() === version;
      const startWorker = () => {
        const bound = readBoundTelegramChat(this.db, bot, startedAt);
        if (!bound && readBoundTelegramChat(this.db, bot)) throw new Error('TELEGRAM_TRIAL_EXISTING_BINDING');
        if (!bound || bound.chatId !== this.scope.recipientId || this.countJobs(bound.sourceId) !== 0) throw new Error('TELEGRAM_TRIAL_PRIOR_JOBS');
        const send = telegramTextTransport(api, botId);
        const handler = createBoundTelegramTextOutbox(this.db, bot, { ...this.scope, ...replies },
          async (chatId, text, dispatchSignal) => current() && chatId === this.scope.recipientId
            ? send(chatId, text, dispatchSignal) : { outcome: 'not_sent_permanent' });
        worker = new OutboxWorker(this.db, this.context, [handler]).run(signal).catch(() => {
          this.phase = 'blocked';
          this.stop.abort();
        });
      };
      let offset = 0, readyFrom: number | null = null;
      while (current()) {
        const batch = await api.getUpdates({ offset, timeout: 2, limit: 25, allowed_updates: ['message'] }, transportStop.signal);
        if (!current()) break;
        let nextOffset = offset;
        for (const update of batch) {
          if (!Number.isSafeInteger(update.update_id) || update.update_id < nextOffset || update.update_id >= Number.MAX_SAFE_INTEGER) {
            throw new Error('TELEGRAM_TRIAL_BATCH_ORDER');
          }
          const chat = update.message?.chat;
          if (chat?.type !== 'private' || String(chat.id) !== this.scope.recipientId) throw new Error('TELEGRAM_TRIAL_RECIPIENT_MISMATCH');
          nextOffset = update.update_id + 1;
        }
        const bound = readBoundTelegramChat(this.db, bot, startedAt);
        if (bound && bound.chatId !== this.scope.recipientId) throw new Error('TELEGRAM_TRIAL_RECIPIENT_MISMATCH');
        this.verifiedVersion = version;
        this.username = this.scope.botUsername;
        const admitInput = this.phase === 'ready';
        for (const update of batch) {
          if (!current()) break;
          const message = update.message;
          if (!bound) receive(secret, update);
          else if (!worker && admitInput && readyFrom !== null && message?.text === testText && message.date >= readyFrom) {
            const delivered = receive(secret, update).delivery;
            if (delivered?.handling === 'applied' && !delivered.duplicate) startWorker();
          }
          offset = update.update_id + 1;
        }
        if (bound) readyFrom ??= Math.ceil(Date.now() / 1000);
        this.phase = worker ? 'received' : readyFrom !== null && Date.now() >= readyFrom * 1000 ? 'ready' : 'receiving';
        if (worker && bound && this.countJobs(bound.sourceId, 'accepted') === 2) {
          this.phase = 'complete';
          return;
        }
        await delay(150, undefined, { signal });
      }
      if (!signal.aborted && Date.now() < expiresAt) this.phase = 'blocked';
    } catch {
      if (!signal.aborted) this.phase = 'blocked';
    } finally {
      clearTimeout(timer);
      this.stop.abort();
      try {
        await worker;
        if (claimed) transaction(this.db, () => this.db.prepare(`UPDATE telegram_t07_runtime_runs SET finished_at=max(started_at,?)
          WHERE id=? AND finished_at IS NULL`).run(Date.now(), runId));
      } catch {
        this.phase = 'blocked';
      }
      signal.removeEventListener('abort', abort);
      this.verifiedVersion = null;
      this.openedSince = null;
      this.username = null;
      if (this.phase !== 'blocked' && this.phase !== 'complete') this.phase = 'stopped';
    }
  }

  private countJobs(sourceId: string, state?: string): number {
    return this.db.prepare<[string, string, string, string | null, string | null], { count: number }>(`SELECT count(*) AS count
      FROM outbox_jobs j JOIN chat_outbound_messages m ON m.id=j.object_id AND m.tenant_id=j.tenant_id AND m.location_id=j.location_id
      WHERE j.kind='chat.outbound.send' AND j.tenant_id=? AND j.location_id=? AND m.source_id=? AND (? IS NULL OR j.state=?)`)
      .get(this.context.tenantId, this.context.locationId, sourceId, state ?? null, state ?? null)!.count;
  }
}
