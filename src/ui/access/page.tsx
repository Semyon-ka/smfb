import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import { Button } from '../components/controls.js';
import { staffFetch } from '../shell/staff-api.js';
import type { ShellContext } from '../shell/workspace.js';
import './page.css';

type Account = { id: string; login: string; disabled: boolean; version: number };
type Assignment = { kind: 'assign'; id: string; commandId: string; accountId: string; role: 'florist' | 'manager'; reason: string };
type Pending = { kind: 'create'; id: string; commandId: string } |
  { kind: 'disable'; id: string; commandId: string; expectedVersion: number } | Assignment;
export type StaffPending = { scope: string; operation: Pending };
const assignmentType = 'access.assignment.set';
function assignmentBody(operation: Assignment): string {
  const { commandId, id, accountId, role, reason } = operation;
  return JSON.stringify({ schemaVersion: 1, commandId, objectId: id, expectedVersion: 0, type: assignmentType,
    payload: { accountId, role, enabled: true, allow: [], deny: [], reason } });
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function accountList(value: unknown): Account[] {
  if (!value || typeof value !== 'object' || !('accounts' in value) || !Array.isArray(value.accounts)) throw new Error('INVALID_ACCOUNTS');
  return value.accounts.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') throw new Error('INVALID_ACCOUNT');
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== 'string' || !uuid.test(row.id) || typeof row.login !== 'string' ||
        !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(row.login) || typeof row.disabled !== 'boolean' ||
        typeof row.version !== 'number' || !Number.isSafeInteger(row.version) || row.version < 1) throw new Error('INVALID_ACCOUNT');
    return { id: row.id, login: row.login, disabled: row.disabled, version: row.version };
  });
}

export function StaffAccountsPage({ access, actorId, scope, pendingRef, isCurrent, onAccessLost }: { actorId: string; access: ShellContext['access']; scope: string;
  pendingRef: RefObject<StaffPending | null>; isCurrent: () => boolean; onAccessLost: () => void }) {
  const allowed = access.role === 'admin' && ['section.access', 'access.manage'].every(right => access.permissions.includes(right));
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(() => pendingRef.current?.scope === scope ? pendingRef.current.operation : null);
  const [selection, setSelection] = useState<Account | null>(null);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const candidate = accounts?.find(account => account.id === createdId && account.version === 1 && !account.disabled);
  const mounted = useRef(false), running = useRef(false), controller = useRef<AbortController | null>(null);
  const readVersion = useRef(0);
  const form = useRef<HTMLFormElement>(null);
  const bindForm = useCallback((element: HTMLFormElement | null) => {
    if (!element) form.current?.reset();
    form.current = element;
  }, []);
  const onDenied = useRef(onAccessLost);
  const ownerCurrent = useRef(isCurrent);
  onDenied.current = onAccessLost;
  ownerCurrent.current = isCurrent;
  function live() { return mounted.current && ownerCurrent.current(); }
  function remember(operation: Pending | null) {
    pendingRef.current = operation ? { scope, operation } : null; setPending(operation);
  }
  function deny() { form.current?.reset(); setAccounts(null); remember(null); setSelection(null); setCreatedId(null); setMessage(''); onDenied.current(); }

  useEffect(() => {
    mounted.current = true;
    if (pendingRef.current && pendingRef.current.scope !== scope) pendingRef.current = null;
    if (allowed) void refresh();
    return () => { mounted.current = false; readVersion.current++; controller.current?.abort(); };
  }, [allowed]);

  async function refresh(failureMessage = 'Не удалось загрузить сотрудников. Повторите проверку.'): Promise<Account[] | null> {
    const version = ++readVersion.current;
    const signal = controller.current?.signal;
    try {
      const response = await staffFetch('/access/accounts', { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) });
      if (!live() || version !== readVersion.current) return null;
      if (response.status === 401 || response.status === 403) { deny(); return null; }
      if (!response.ok) throw new Error('ACCOUNTS_UNAVAILABLE');
      const rows = accountList(await response.json());
      if (!live() || version !== readVersion.current) return null;
      setAccounts(rows); return rows;
    } catch {
      if (live() && version === readVersion.current) { setAccounts(null); setMessage(failureMessage); }
      return null;
    }
  }
  async function send(path: string, body: string, operation: Pending): Promise<void> {
    if (!allowed || running.current || !live()) return;
    readVersion.current++; running.current = true; setBusy(true); setMessage('');
    const request = controller.current = new AbortController();
    try {
      const response = await staffFetch(path, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]) });
      if (!live() || request.signal.aborted) return;
      if (response.status === 401 || (response.status === 403 && operation.kind !== 'assign')) { deny(); return; }
      if (operation.kind === 'assign' && [400, 403, 404, 409].includes(response.status)) {
        const outcome = response.status === 409 ? 'Назначение не сохранено: данные изменились.' : 'Сервер отклонил назначение. Роль не изменена.';
        remember(null);
        if (await refresh(`${outcome} Не удалось обновить список сотрудников.`)) setMessage(outcome);
        return;
      }
      if (operation.kind === 'assign' && response.status === 503) throw new Error('UNKNOWN_RESULT');
      if (response.status === 400 || response.status === 409 || response.status === 503) {
        remember(null); setMessage(response.status === 409 ? 'Данные изменились или логин уже занят. Обновите список.' :
          response.status === 503 ? 'Сервис занят. Повторите действие позже.' : 'Действие отклонено. Проверьте данные и права.');
        await refresh(); return;
      }
      if (!response.ok) throw new Error('UNKNOWN_RESULT');
      const result: unknown = await response.json();
      if (!live() || request.signal.aborted) return;
      if (!result || typeof result !== 'object' || !('commandId' in result) || result.commandId !== operation.commandId ||
          !('objectId' in result) || result.objectId !== operation.id || !('outcome' in result) || result.outcome !== 'applied' ||
          !('version' in result) || result.version !== (operation.kind === 'disable' ? operation.expectedVersion + 1 : 1)) throw new Error('UNKNOWN_RESULT');
      if (operation.kind === 'assign') {
        const data = ('data' in result ? result.data : null) as Record<string, unknown> | null;
        if (!data || data.accountId !== operation.accountId || data.role !== operation.role || data.enabled !== true ||
            !Array.isArray(data.allow) || data.allow.length !== 0 || !Array.isArray(data.deny) || data.deny.length !== 0) throw new Error('UNKNOWN_RESULT');
      }
      remember(null); setSelection(null);
      if (operation.kind === 'create') setCreatedId(operation.id);
      setMessage(operation.kind === 'create' ? 'Сотрудник создан.' : operation.kind === 'assign' ? 'Роль назначена.' : 'Аккаунт отключён.');
      await refresh();
    } catch {
      if (live() && !request.signal.aborted) { remember(operation); setMessage('Ответ не получен. Проверьте результат перед новым действием.'); }
    } finally {
      if (controller.current === request) controller.current = null;
      running.current = false; if (live()) setBusy(false);
    }
  }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!allowed || running.current || pending || !live()) return;
    setCreatedId(null);
    const form = event.currentTarget, values = new FormData(form);
    const login = String(values.get('login') ?? ''), password = String(values.get('password') ?? '');
    const commandId = crypto.randomUUID();
    form.reset();
    const operation: Pending = { kind: 'create', id: commandId, commandId };
    remember(operation);
    void send('/access/accounts', JSON.stringify({ commandId, login, password }), operation);
  }

  function assign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!allowed || running.current || pending || !candidate || !live()) return;
    const values = new FormData(event.currentTarget);
    const role = values.get('role'), reason = String(values.get('reason') ?? '').trim();
    if ((role !== 'florist' && role !== 'manager') || values.get('confirm') !== 'on') return;
    if (!reason || reason.length > 1000) { setMessage('Укажите причину назначения.'); return; }
    const operation: Assignment = { kind: 'assign', id: crypto.randomUUID(), commandId: crypto.randomUUID(), accountId: candidate.id, role, reason };
    setCreatedId(null);
    remember(operation);
    void send('/access/commands', assignmentBody(operation), operation);
  }

  async function reconcile() {
    if (!pending || running.current || !live()) return;
    if (pending.kind === 'assign') {
      await send('/access/commands', assignmentBody(pending), pending);
      return;
    }
    running.current = true; setBusy(true);
    const request = controller.current = new AbortController();
    try {
      const response = await staffFetch(`/access/accounts/${pending.id}/receipts/${pending.commandId}`,
        { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([request.signal, AbortSignal.timeout(10000)]) });
      if (!live() || request.signal.aborted) return;
      if (response.status === 401 || response.status === 403) { deny(); return; }
      if (response.status === 404) { setMessage('Результат не подтверждён. Повторите проверку позже.'); return; }
      if (!response.ok) throw new Error('RECEIPT_UNAVAILABLE');
      const value: unknown = await response.json();
      if (!live() || request.signal.aborted) return;
      if (!value || typeof value !== 'object') throw new Error('INVALID_RECEIPT');
      const receipt = value as Record<string, unknown>;
      if (Object.keys(receipt).sort().join(',') !== 'commandId,objectId,outcome,schemaVersion,type,version' ||
          receipt.schemaVersion !== 1 || receipt.commandId !== pending.commandId || receipt.objectId !== pending.id ||
          receipt.type !== `access.account.${pending.kind}` || typeof receipt.version !== 'number' ||
          !Number.isSafeInteger(receipt.version) || receipt.version < 1 ||
          typeof receipt.outcome !== 'string' || !['applied', 'version_conflict'].includes(receipt.outcome) ||
          (pending.kind === 'create' && (receipt.outcome !== 'applied' || receipt.version !== 1)) ||
          (pending.kind === 'disable' && (receipt.outcome === 'applied' ? receipt.version !== pending.expectedVersion + 1 :
            receipt.version === pending.expectedVersion))) throw new Error('INVALID_RECEIPT');
      remember(null); setSelection(null);
      if (pending.kind === 'create') setCreatedId(pending.id);
      setMessage(receipt.outcome === 'version_conflict' ? 'Данные изменились. Обновите список перед новым действием.' :
        pending.kind === 'create' ? 'Сотрудник создан.' : 'Аккаунт отключён.');
      await refresh();
    } catch {
      if (live() && !request.signal.aborted) setMessage('Результат не подтверждён. Повторите проверку позже.');
    } finally {
      if (controller.current === request) controller.current = null;
      running.current = false; if (live()) setBusy(false);
    }
  }
  if (!allowed) return <p role="alert">Нет доступа к управлению сотрудниками.</p>;
  return <section className="settings-workflow" aria-label="Аккаунты сотрудников">
    {(message || pending) && <p role={pending ? 'alert' : 'status'}>{message || 'Результат не подтверждён. Проверьте его перед новым действием.'}</p>}
    {pending && <Button disabled={busy} onClick={() => void reconcile()}>{pending.kind === 'assign' ? 'Повторить назначение' : 'Проверить результат'}</Button>}
    {!pending && <form ref={bindForm} className="settings-form" onSubmit={create} aria-label="Создание сотрудника">
      <div className="settings-form-grid"><div className="settings-field"><label htmlFor="staff-login">Логин</label>
        <input id="staff-login" name="login" autoComplete="off" autoCapitalize="none" spellCheck={false} required minLength={3} maxLength={64} disabled={busy} /></div>
        <div className="settings-field"><label htmlFor="staff-password">Пароль</label>
          <input id="staff-password" name="password" type="password" autoComplete="new-password" required minLength={15} maxLength={128} disabled={busy} /></div></div>
      <div className="settings-form-actions"><Button type="submit" disabled={busy}>{busy ? 'Сохраняем…' : 'Создать сотрудника'}</Button></div>
    </form>}
    {candidate && !pending && <form className="settings-form" onSubmit={assign} aria-label="Первое назначение роли">
      <h2>Назначить роль · {candidate.login}</h2>
      <div className="settings-form-grid">
        <div className="settings-field"><label htmlFor="staff-role">Роль в этой точке</label>
          <select id="staff-role" name="role" defaultValue="" required disabled={busy}>
            <option value="" disabled>Выберите роль</option>
            <option value="florist">Флорист</option><option value="manager">Менеджер</option>
          </select></div>
        <div className="settings-field"><label htmlFor="staff-assignment-reason">Причина назначения</label>
          <input id="staff-assignment-reason" name="reason" required maxLength={1000} disabled={busy} /></div>
      </div>
      <label className="staff-assignment-confirm"><input type="checkbox" name="confirm" required disabled={busy} /> Подтверждаю назначение</label>
      <div className="settings-form-actions">
        <Button type="submit" disabled={busy}>Назначить роль</Button>
        <Button tone="quiet" disabled={busy} onClick={() => setCreatedId(null)}>Отмена</Button></div>
    </form>}
    <div className="settings-form-actions"><h2>Сотрудники</h2><Button tone="quiet" disabled={busy || !!pending} onClick={() => void refresh()}>Обновить список</Button></div>
    {accounts === null ? <p role="status">Список сотрудников недоступен.</p> : accounts.length === 0 ? <p>Сотрудников пока нет.</p> :
      <ul>{accounts.map(account => <li key={account.id}><span>{account.login} · {account.disabled ? 'Отключён' : 'Активен'}</span>{!account.disabled && account.id !== actorId &&
        <Button tone="quiet" disabled={busy || !!pending} onClick={() => setSelection(account)}>Отключить {account.login}</Button>}</li>)}</ul>}
    {selection && !pending && <section aria-label="Подтверждение отключения"><h2>Отключить {selection.login}?</h2>
      <p>Открытые сеансы сотрудника завершатся.</p><Button disabled={busy} onClick={() => {
        if (!live() || running.current || selection.id === actorId) return;
        const commandId = crypto.randomUUID();
        const operation: Pending = { kind: 'disable', id: selection.id, commandId, expectedVersion: selection.version };
        remember(operation);
        void send(`/access/accounts/${selection.id}/disable`, JSON.stringify({ commandId, expectedVersion: selection.version }), operation);
      }}>Подтвердить отключение</Button><Button tone="quiet" disabled={busy} onClick={() => setSelection(null)}>Отмена</Button></section>}
  </section>;
}
