import { useEffect, useId, useRef, useState } from 'react';
import { exact, isUuid } from '../../customers/schema.js';
import { Button } from '../components/controls.js';
import { staffFetch } from '../shell/staff-api.js';
import type { SettingsSession, TelegramPairingDraft } from './session.js';

const endpoint = '/settings/channels/telegram/pairing';
const transportStates = ['waiting_token', 'checking', 'receiving', 'ready', 'received', 'complete', 'blocked', 'stopped'] as const;
type Pairing = { state: 'none' | 'unavailable' | 'owned_elsewhere' } |
  { state: 'waiting' | 'observed' | 'bound'; id: string; chatId: string | null; version: number; expiresAt: number };
type Status = { credentialVersion: number; pairing: Pairing; transport: { state: typeof transportStates[number]; username: string | null } };

function statusOf(value: unknown): Status {
  if (!exact(value, ['credentialVersion', 'pairing', 'transport']) || !exact(value.transport, ['state', 'username']) ||
    typeof value.credentialVersion !== 'number' || !Number.isSafeInteger(value.credentialVersion) || value.credentialVersion < 0) {
    throw new Error('INVALID_PAIRING_STATUS');
  }
  const { credentialVersion, pairing, transport } = value;
  const phase = transportStates.find(candidate => candidate === transport.state);
  if (!phase || !(transport.username === null || typeof transport.username === 'string' && /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(transport.username))) {
    throw new Error('INVALID_PAIRING_STATUS');
  }
  if (exact(pairing, ['state']) && (pairing.state === 'none' || pairing.state === 'unavailable' || pairing.state === 'owned_elsewhere')) {
    return { credentialVersion, pairing: { state: pairing.state }, transport: { state: phase, username: transport.username } };
  }
  if (!exact(pairing, ['state', 'id', 'chatId', 'version', 'expiresAt']) || !isUuid(pairing.id) ||
    !(pairing.state === 'waiting' && pairing.version === 1 && pairing.chatId === null ||
      (pairing.state === 'observed' && pairing.version === 2 || pairing.state === 'bound' && pairing.version === 3) &&
      typeof pairing.chatId === 'string' && /^[1-9][0-9]{0,15}$/.test(pairing.chatId) && Number.isSafeInteger(Number(pairing.chatId))) ||
    typeof pairing.expiresAt !== 'number' || !Number.isSafeInteger(pairing.expiresAt)) throw new Error('INVALID_PAIRING_STATUS');
  return { credentialVersion, pairing: { state: pairing.state, id: pairing.id, version: pairing.version, expiresAt: pairing.expiresAt, chatId: pairing.chatId },
    transport: { state: phase, username: transport.username } };
}

export function TelegramPairing({ version, session, onAccessLost, onCredentialChanged }: {
  version: number; session: SettingsSession['actions']; onAccessLost: () => void; onCredentialChanged: () => void;
}) {
  const heading = useId();
  const lease = session.lease;
  const lifetime = useRef<AbortController>(null);
  const recheckAccess = useRef(onAccessLost);
  const operating = useRef(false);
  const [state, setState] = useState<Status | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => { recheckAccess.current = onAccessLost; }, [onAccessLost]);
  const current = (signal: AbortSignal) => !signal.aborted && !!lease && session.lease === lease;
  const options = (signal: AbortSignal): RequestInit => ({
    credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
  });

  function accessLost() {
    session.accessLost();
    recheckAccess.current();
  }

  async function read(signal: AbortSignal) {
    const result = await staffFetch(endpoint, options(signal));
    if (!current(signal) || !lease) return;
    if (result.status === 401 || result.status === 403) {
      accessLost();
      return;
    }
    if (!result.ok) throw new Error('PAIRING_READ_FAILED');
    const latest = statusOf(await result.json());
    if (!current(signal)) return;
    if (latest.credentialVersion !== version) {
      session.setTelegramPairing(lease, null);
      setState(null);
      onCredentialChanged();
      return;
    }
    const draft = session.telegramPairing(lease, version);
    if ('id' in latest.pairing && draft?.id === latest.pairing.id) {
      if (latest.pairing.state === 'bound') session.setTelegramPairing(lease, null);
      else if (draft.pending?.type === 'open') session.setTelegramPairing(lease, { ...draft, pending: null });
    }
    setState(latest);
  }

  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    const signal = lifetime.current?.signal;
    if (!signal || !current(signal) || operating.current) return;
    operating.current = true;
    setBusy(true);
    setError('');
    try {
      await action(signal);
    } catch {
      if (current(signal)) {
        setState(null);
        setError('Не удалось подтвердить состояние привязки. Обновите статус.');
      }
    } finally {
      if (current(signal)) { operating.current = false; setBusy(false); }
    }
  }

  useEffect(() => {
    const ctl = new AbortController();
    lifetime.current = ctl;
    void perform(read);
    return () => { ctl.abort(); lifetime.current = null; operating.current = false; };
  }, [lease, session, version]);

  async function submit(signal: AbortSignal, draft: TelegramPairingDraft) {
    const request = draft.pending;
    if (!request || !current(signal) || !lease) return;
    const response = await staffFetch(endpoint + '/commands', {
      ...options(signal), method: 'POST', headers: { 'content-type': 'application/json' }, body: request.body,
    });
    if (!current(signal)) return;
    if (response.status === 401) {
      accessLost();
      return;
    }
    if (!response.ok) {
      if (![400, 403, 404, 409].includes(response.status)) throw new Error('PAIRING_COMMAND_UNCONFIRMED');
      session.setTelegramPairing(lease, { ...draft, pending: null });
      setError('Действие не применено. Проверьте текущий статус привязки.');
    }
    await read(signal);
  }

  async function open(signal: AbortSignal) {
    if (!lease || !state || state.pairing.state !== 'none' || state.transport.state !== 'receiving') return;
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const proof = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(proof));
    if (!current(signal)) return;
    const challengeHash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
    const id = crypto.randomUUID(), commandId = crypto.randomUUID();
    const draft: TelegramPairingDraft = { id, proof, credentialVersion: version, pending: {
      type: 'open', id, commandId, version: 0, body: JSON.stringify({ schemaVersion: 1, commandId, objectId: id, expectedVersion: 0,
        type: 'settings.telegram.pairing.open', payload: { credentialVersion: version, challengeHash } }),
    } };
    if (session.setTelegramPairing(lease, draft)) await submit(signal, draft);
  }

  async function confirm(signal: AbortSignal) {
    if (!lease || state?.pairing.state !== 'observed' || !state.pairing.chatId || state.transport.state !== 'receiving') return;
    const { id, version: expectedVersion, chatId } = state.pairing;
    const commandId = crypto.randomUUID(), previous = session.telegramPairing(lease, version);
    const draft: TelegramPairingDraft = { id, credentialVersion: version, proof: previous?.id === id ? previous.proof : '', pending: {
      type: 'confirm', id, commandId, version: expectedVersion, body: JSON.stringify({ schemaVersion: 1, commandId,
        objectId: id, expectedVersion, type: 'settings.telegram.pairing.confirm', payload: { confirm: true, chatId, credentialVersion: version } }),
    } };
    if (session.setTelegramPairing(lease, draft)) await submit(signal, draft);
  }

  const draft = lease && session.telegramPairing(lease, version);
  const pairing = state?.pairing, transport = state?.transport;
  const link = pairing?.state === 'waiting' && transport?.state === 'receiving' && transport.username &&
    draft?.id === pairing.id && draft.proof && Date.now() < pairing.expiresAt ? `https://t.me/${transport.username}?start=${draft.proof}` : null;
  const terminal = transport?.state === 'complete' || transport?.state === 'blocked' || transport?.state === 'stopped';
  return <section aria-labelledby={heading}>
    <h3 id={heading}>Учебный чат</h3>
    {error && <p role="alert">{error}</p>}
    {terminal && <p role="status">{transport.state === 'complete' ? 'Telegram принял два учебных ответа. Проверьте их в личном чате.' :
      'Учебный запуск завершён. Сверьте его результат перед новой попыткой.'}</p>}
    {(transport?.state === 'waiting_token' || transport?.state === 'checking') && <p role="status">Проверяем подключение к боту.</p>}
    {!terminal && transport?.state === 'ready' && pairing?.state === 'bound' &&
      <p role="status">Личный чат привязан. Теперь отправьте «Тест T07».</p>}
    {!terminal && transport?.state === 'received' && <>
      <p role="status">Учебное сообщение получено. Отправьте два ответа из SMFB.</p>
      <ul><li>Учебный ответ T07 от ответственного</li><li>Учебный ответ T07 от помощника</li></ul>
    </>}
    {!terminal && transport?.state === 'receiving' && <>
      {pairing?.state === 'none' && !draft?.pending &&
        <Button disabled={busy} onClick={() => void perform(open)}>Создать ссылку</Button>}
      {link && <p><a href={link} target="_blank" rel="noopener noreferrer">Открыть Telegram</a>. Нажмите «Старт» и обновите статус.</p>}
      {pairing?.state === 'waiting' && !link && <p role="status">Ожидаем подтверждение по одноразовой ссылке.</p>}
      {pairing?.state === 'observed' && <>
        <p role="status">Получен запрос из личного чата {pairing.chatId}.</p>
        {!draft?.pending && <Button disabled={busy} onClick={() => void perform(confirm)}>Подтвердить этот чат</Button>}
      </>}
      {pairing?.state === 'bound' && <p role="status">Чат подтверждён. Проверяем приём сообщений.</p>}
      {pairing?.state === 'owned_elsewhere' && <p role="status">Привязку начал другой сотрудник.</p>}
    </>}
    {draft?.pending && !terminal && <Button disabled={busy} onClick={() => void perform(signal => submit(signal, draft))}>Повторить команду</Button>}
    {!terminal && <Button tone="quiet" disabled={busy} onClick={() => void perform(read)}>Обновить статус привязки</Button>}
  </section>;
}
