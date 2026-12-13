import { useSyncExternalStore } from 'react';
import { Button } from '../components/controls.js';
import type { StockNoticeSession } from './notice-session.js';

export function StockNoticePage({ session }: { session: StockNoticeSession['actions'] }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  if (!lease) return null;
  return <section aria-labelledby="stock-notices-heading"><h2 id="stock-notices-heading">Уведомления</h2>
    {(['counts', 'corrections'] as const).map(kind => {
      const list = state[kind];
      const load = (next = false) => { if (session.lease === lease) void session.load(kind, lease, next); };
      return <section key={kind}><h3>{kind === 'counts' ? 'Пересчёты' : 'Исправления списаний'}</h3>
        <Button disabled={list.busy} onClick={() => load()}>Обновить</Button>
        {list.busy && <p role="status">Загрузка…</p>}
        {list.error && <p role="alert">Не удалось загрузить. Повторите попытку.</p>}
        {list.loaded && !list.items.length && <p>Уведомлений нет.</p>}
        {list.items.length > 0 && <table><thead><tr><th>Партия</th><th>Было</th><th>Стало</th><th>Дата</th></tr></thead><tbody>
          {list.items.map(item => <tr key={item.id}><td>{item.lotId}</td><td>{item.previousUnits}</td><td>{item.actualUnits}</td><td>{item.occurredAt}</td></tr>)}
        </tbody></table>}
        {list.more && <Button disabled={list.busy} onClick={() => load(true)}>Показать ещё</Button>}
      </section>;
    })}
  </section>;
}
