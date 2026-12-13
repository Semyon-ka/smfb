import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../components/controls.js';
import type { AiProviderClient } from './ai-provider-client.js';

type Status = Extract<Awaited<ReturnType<AiProviderClient['read']>>, { outcome: 'ready' }>['status'];
type Scope = { client: AiProviderClient; lease: object; controller: AbortController; busy: boolean };
type View = { scope: Scope; status: Status | null; pending: boolean; message: string };

export function AiProviderConnection({ client, lease, readLease, onAccessLost }: {
  client: AiProviderClient; lease: object; readLease: () => object | null; onAccessLost: () => void;
}) {
  const active = useRef<Scope | null>(null);
  const [view, setView] = useState<View | null>(null);
  const current = view?.scope.client === client && view.scope.lease === lease ? view : null;

  async function run(scope: Scope, status: Status | null = null) {
    const live = () => active.current === scope && !scope.controller.signal.aborted && readLease() === scope.lease;
    if (!live() || scope.busy) return;
    scope.busy = true;
    setView({ scope, status, pending: true, message: status ? 'Проверяем подключение…' : 'Загружаем состояние…' });
    let result: Awaited<ReturnType<AiProviderClient['read']>>;
    try {
      result = status ? await scope.client.configure(status.connectionVersion, scope.controller.signal) :
        await scope.client.read(scope.controller.signal);
    } catch { result = { outcome: 'unavailable' }; }
    scope.busy = false;
    if (!live()) return;
    if (result.outcome === 'denied') {
      scope.controller.abort();
      setView({ scope, status: null, pending: false, message: 'Доступ к подключению не подтверждён.' });
      onAccessLost();
      return;
    }
    if (result.outcome === 'ready') {
      setView({ scope, status: result.status, pending: false, message: status ? 'Подключение проверено.' : '' });
      return;
    }
    const message = result.outcome === 'conflict' ? 'Подключение изменилось. Загрузите актуальное состояние.' :
      result.outcome === 'refused' ? 'Не удалось проверить подключение.' :
      status ? 'Не удалось подтвердить результат. Загрузите актуальное состояние.' : 'Не удалось загрузить состояние.';
    setView({ scope, status: result.outcome === 'refused' ? status : null, pending: false, message });
  }

  useLayoutEffect(() => {
    const scope = { client, lease, controller: new AbortController(), busy: false };
    active.current = scope;
    void run(scope);
    return () => { scope.controller.abort(); active.current = null; };
  }, [client, lease]);

  return <section className="settings-section" aria-label="Учебное подключение">
    <h2>Учебное подключение</h2>
    <p>Состояние хранится до остановки учебного сервера.</p>
    {current?.status && <p>Статус: {current.status.connected ? 'Подключён' : 'Не подключён'}. Версия: {current.status.connectionVersion}.</p>}
    <p role="status">{current?.message ?? 'Загружаем состояние…'}</p>
    <Button disabled={!current || current.pending || current.scope.controller.signal.aborted} onClick={() => {
      if (current) void run(current.scope, current.status);
    }}>{current?.status ? 'Проверить и подключить' : 'Загрузить состояние'}</Button>
  </section>;
}
