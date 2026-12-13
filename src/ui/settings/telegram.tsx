import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { exact, isUuid } from '../../customers/schema.js';
import { Button } from '../components/controls.js';
import { staffFetch } from '../shell/staff-api.js';
import type { SettingsSession } from './session.js';
import { TelegramPairing } from './telegram-pairing.js';

const path = '/settings/channels/telegram';
const saveType = 'settings.telegram.token.save';
type Channel = { state: 'unavailable' } | { state: 'empty' | 'saved'; id: string; version: number; pairingEnabled: boolean };

function channelStatus(value: unknown): Channel {
  if (exact(value, ['state']) && value.state === 'unavailable') return { state: 'unavailable' };
  const pairingEnabled = exact(value, ['state', 'id', 'version', 'pairingEnabled']) && value.pairingEnabled === true;
  if (!(pairingEnabled || exact(value, ['state', 'id', 'version'])) || !isUuid(value.id) || typeof value.version !== 'number' ||
      !Number.isSafeInteger(value.version) || (value.state !== 'empty' && value.state !== 'saved') ||
      (value.state === 'empty' ? value.version !== 0 : value.version < 1)) throw new Error('INVALID_TELEGRAM_STATUS');
  return { state: value.state, id: value.id, version: value.version, pairingEnabled };
}

export function TelegramSettings({ session, onAccessLost }: { session: SettingsSession['actions']; onAccessLost: () => void }) {
  const field = useId();
  const input = useRef<HTMLInputElement>(null);
  const lifetime = useRef<AbortController>(null);
  const recheckAccess = useRef(onAccessLost);
  const inFlight = useRef(false);
  const lease = session.lease;
  const [channel, setChannel] = useState<Channel | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'sending' | 'unknown' | 'error'>('loading');
  const [message, setMessage] = useState('');
  useEffect(() => { recheckAccess.current = onAccessLost; }, [onAccessLost]);

  const options = (signal: AbortSignal): RequestInit => ({
    credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  const current = (signal: AbortSignal) => !signal.aborted && !!lease && session.lease === lease;
  function accessLost() {
    session.accessLost();
    recheckAccess.current();
  }

  async function refresh(signal: AbortSignal) {
    if (!current(signal)) return;
    setPhase('loading');
    setChannel(null);
    try {
      const result = await staffFetch(path, options(signal));
      if (!current(signal)) return;
      if (result.status === 401 || result.status === 403) { accessLost(); return; }
      if (!result.ok) throw new Error('TELEGRAM_STATUS_UNAVAILABLE');
      const state = channelStatus(await result.json());
      if (!current(signal)) return;
      setChannel(state);
      setPhase('ready');
    } catch { if (current(signal)) setPhase('error'); }
  }

  useEffect(() => {
    const ctl = new AbortController();
    lifetime.current = ctl;
    if (lease && session.pendingTelegram(lease)) setPhase('unknown');
    else void refresh(ctl.signal);
    return () => { ctl.abort(); lifetime.current = null; inFlight.current = false; };
  }, [session, lease]);

  async function send() {
    const request = lease && session.pendingTelegram(lease);
    const signal = lifetime.current?.signal;
    if (!lease || !request || !signal || !current(signal) || inFlight.current) return;
    inFlight.current = true;
    setMessage('');
    setPhase('sending');
    try {
      const result = await staffFetch(path + '/commands', {
        ...options(signal), method: 'POST', headers: { 'content-type': 'application/json' }, body: request.body,
      });
      if (!current(signal)) return;
      if (result.status === 401 || result.status === 403) { accessLost(); return; }
      if (result.status === 409) {
        const reply: unknown = await result.json();
        if (!current(signal)) return;
        const stale = exact(reply, ['commandId', 'objectId', 'version', 'outcome', 'data']) &&
          reply.commandId === request.commandId && reply.objectId === request.id && reply.outcome === 'version_conflict';
        const mismatch = exact(reply, ['error']) && reply.error === 'IDEMPOTENCY_MISMATCH';
        if (!stale && !mismatch) throw new Error('TELEGRAM_SAVE_UNCONFIRMED');
        session.finishTelegram(lease, request);
        setMessage(stale ? 'Настройки изменились. Введите токен заново после обновления статуса.' :
          'Повтор отклонён. Проверьте состояние канала перед новым сохранением.');
        await refresh(signal);
        return;
      }
      if (result.status === 400) {
        const reply: unknown = await result.json();
        if (!current(signal)) return;
        if (!exact(reply, ['error']) || reply.error !== 'VALIDATION_ERROR') throw new Error('TELEGRAM_SAVE_UNCONFIRMED');
        session.finishTelegram(lease, request);
        setMessage('Токен отклонён. Проверьте его формат и введите заново.');
        await refresh(signal);
        return;
      }
      if (!result.ok) throw new Error('TELEGRAM_SAVE_UNCONFIRMED');
      const reply: unknown = await result.json();
      if (!exact(reply, ['commandId', 'objectId', 'version', 'outcome', 'data']) ||
          reply.commandId !== request.commandId || reply.objectId !== request.id ||
          reply.version !== request.version + 1 || reply.outcome !== 'applied' ||
          !exact(reply.data, ['state']) || reply.data.state !== 'saved') throw new Error('TELEGRAM_SAVE_UNCONFIRMED');
      if (!current(signal)) return;
      session.finishTelegram(lease, request);
      await refresh(signal);
    } catch { if (current(signal)) setPhase('unknown'); }
    finally { if (current(signal)) inFlight.current = false; }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!lease || phase !== 'ready' || !channel || channel.state === 'unavailable' || !input.current) return;
    const token = input.current.value;
    input.current.value = '';
    const commandId = crypto.randomUUID();
    const accepted = session.prepareTelegram(lease, { commandId, id: channel.id, version: channel.version, body: JSON.stringify({
      schemaVersion: 1, commandId, objectId: channel.id, expectedVersion: channel.version, type: saveType, payload: { token },
    }) });
    if (accepted) void send();
  }

  return <section className="settings-form" aria-labelledby={field + '-title'}>
    <h2 id={field + '-title'}>Telegram</h2>
    {phase === 'loading' && <p role="status">Загружаем состояние канала…</p>}
    {phase === 'error' && <><p role="alert">Не удалось получить состояние Telegram.</p>
      <Button tone="quiet" onClick={() => { if (lifetime.current) void refresh(lifetime.current.signal); }}>Обновить</Button></>}
    {phase === 'sending' && <p role="status">Сохраняем токен…</p>}
    {phase === 'unknown' && <><p role="alert">Сохранение не подтверждено. Повтор отправит тот же запрос.</p>
      <Button onClick={() => void send()}>Повторить сохранение</Button></>}
    {phase === 'ready' && channel?.state === 'unavailable' && <p role="status">Подключение Telegram недоступно.</p>}
    {phase === 'ready' && channel && channel.state !== 'unavailable' && <>
      <p role="status">{channel.state === 'empty' ? 'Токен не добавлен.' : channel.pairingEnabled
        ? 'Токен сохранён.' : 'Токен сохранён. Подключение ещё не подтверждено.'}</p>
      {message && <p role="alert">{message}</p>}
      <form onSubmit={submit}>
        <div className="settings-field">
          <label htmlFor={field}>Токен бота</label>
          <input ref={input} id={field} type="password" autoComplete="off" required maxLength={145} />
        </div>
        <div className="settings-form-actions"><Button type="submit">{channel.state === 'saved' ? 'Заменить токен' : 'Сохранить токен'}</Button></div>
      </form>
      {channel.state === 'saved' && channel.pairingEnabled &&
        <TelegramPairing key={channel.version} version={channel.version} session={session} onAccessLost={onAccessLost}
          onCredentialChanged={() => { if (lifetime.current) void refresh(lifetime.current.signal); }} />}
    </>}
  </section>;
}
