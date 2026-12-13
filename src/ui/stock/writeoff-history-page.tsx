import { useSyncExternalStore } from 'react';
import { Button } from '../components/controls.js';
import type { WriteoffHistorySession } from './writeoff-history-session.js';
import type { WriteoffSession } from './writeoff-session.js';

const noState = Object.freeze({ phase: 'inactive' as const });
const noSubscribe = () => () => {};
export function WriteoffHistory({ session, owner, ownerLease, blocked }: { session: WriteoffHistorySession['actions']; owner: WriteoffSession['actions']; ownerLease: NonNullable<WriteoffSession['actions']['lease']>; blocked: boolean }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  const correction = owner.correction, photo = owner.photo;
  const correctionState = useSyncExternalStore(correction?.subscribe ?? noSubscribe, () => correction?.snapshot ?? noState, () => correction?.snapshot ?? noState);
  const photoState = useSyncExternalStore(photo?.subscribe ?? noSubscribe, () => photo?.snapshot ?? noState, () => photo?.snapshot ?? noState);
  if (!lease || ['inactive','disposed'].includes(state.phase)) return null;
  const live = () => session.lease === lease && session.snapshot === state && owner.lease === ownerLease;
  const correctionBlocked = ['loading','editing','confirming','saving','unknown'].includes(correctionState.phase);
  const photoBlocked = ['hashing','prepared','checking','saving','unknown'].includes(photoState.phase);
  const replacementBlocked = blocked || correctionBlocked || photoBlocked;
  return <section aria-labelledby="own-writeoff-history-heading"><h3 id="own-writeoff-history-heading">Мои списания</h3>
    <Button tone="secondary" disabled={state.phase === 'loading'} onClick={() => { if (live()) void session.load(lease); }}>Загрузить историю</Button>
    {state.phase === 'loading' && <p role="status">Загрузка истории…</p>}
    {state.phase === 'error' && <p role="alert">Не удалось получить историю. Повторите загрузку.</p>}
    {replacementBlocked && <p>Чтобы открыть запись, завершите или отмените текущий ввод; неподтверждённую отправку сначала разберите.</p>}
    {state.phase === 'ready' && state.listed && !state.rows.length && <p>Списаний не найдено.</p>}
    {state.rows.length > 0 && <ul>{state.rows.map(row => <li key={row.id}><p>Партия {row.lotId} · {row.occurredAt} · {row.reason.label}</p><p>Первоначально списано: {row.originalUnits} · {row.wasAssembled ? 'использовался' : 'не использовался'}. Сейчас учтено: {row.actualUnits}.{row.corrected ? ' Исправлено.' : ''} {row.blockedByCount ? 'После сверки требуется разбор.' : ''}</p>
      <Button tone="quiet" disabled={replacementBlocked || state.phase === 'loading'} onClick={event => { if (live()) { const source = event.currentTarget; void owner.selectHistory(row.id, lease, ownerLease).then(() => { if (owner.lease === ownerLease && (document.activeElement === source || document.activeElement === document.body)) document.getElementById('stock-writeoff-heading')?.focus(); }); } }}>Открыть списание {row.id}</Button></li>)}</ul>}
    {state.nextBefore && <Button tone="quiet" disabled={state.phase === 'loading'} onClick={() => { if (live()) void session.load(lease, true); }}>Более ранние списания</Button>}
  </section>;
}
