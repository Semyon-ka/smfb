import { useId } from 'react';
import { Button, Select } from '../components/controls.js';
import { dispatchReady, readDispatchCounts } from './dispatch.js';
import type { DispatchDraft } from './dispatch.js';
import type { IncomingTransferSession, TransferLease } from './session.js';

type Props = Readonly<{ draft: DispatchDraft; mode: 'idle' | 'pending' | 'unknown' | 'conflict' | 'applied';
  reading: boolean; session: IncomingTransferSession; lease: TransferLease | null }>;

export function DispatchForm({ draft, mode, reading, session, lease }: Props) {
  const prefix = useId();
  const editable = !!lease && !reading && mode === 'idle';
  const selected = new Set(draft.selected.map(row => row.lot.id));
  return <section aria-label="Отправка материалов" aria-busy={reading || mode === 'pending'}>
    <h3>Отправка материалов</h3>
    {mode === 'applied' ? <>
      <p role="status">Материалы отправлены.</p>
      <div className="receipt-progress-actions">
        <Button disabled={reading} onClick={() => void session.startDispatch(lease)}>Новая отправка</Button>
        <Button tone="quiet" onClick={() => session.closeDispatch(lease)}>К входящим</Button>
      </div>
    </> : <>
      {reading && <p role="status">Загружаем…</p>}
      {mode === 'pending' && <p role="status">Сохраняем отправку…</p>}
      {mode === 'unknown' && <p role="status">Ответ не получен. Можно повторить ту же отправку.</p>}
      {mode === 'conflict' && <p role="status">Остаток изменился. Обновите данные.</p>}
      {mode !== 'unknown' && mode !== 'pending' && <form onSubmit={event => {
        event.preventDefault();
        if (editable) void session.searchDispatch(lease);
      }} aria-label="Поиск партий для отправки">
        <div className="receipt-progress-catalog">
          <div className="receipt-progress-field">
            <label htmlFor={prefix + '-query'}>Название материала</label>
            <input id={prefix + '-query'} value={draft.query} disabled={!editable}
              onChange={event => session.dispatchField(lease, 'query', event.currentTarget.value)}/>
          </div>
          <Button type="submit" disabled={!editable}>Найти партии</Button>
        </div>
      </form>}
      {mode === 'idle' && <>
        {draft.listed && draft.lots.length === 0 && <p role="status">{draft.after
          ? 'На этой странице доступных партий нет.' : 'Доступных партий нет.'}</p>}
        {draft.lots.length > 0 && <ul className="receipt-progress-list">
          {draft.lots.map(lot => <li key={lot.id}>
            <div><strong>{lot.name}</strong><p>{lot.receivedAt.slice(0, 10)} · Доступно: {lot.available} {lot.unit === 'piece' ? 'шт.' : 'лист.'}</p></div>
            <Button tone="secondary" disabled={!editable || selected.has(lot.id) || draft.selected.length >= 100}
              aria-label={'Добавить партию ' + lot.name + ' от ' + lot.receivedAt.slice(0, 10)}
              onClick={() => session.addDispatchLot(lease, lot.id)}>{selected.has(lot.id) ? 'Добавлена' : 'Добавить'}</Button>
          </li>)}
        </ul>}
        {draft.after && <div className="receipt-progress-actions">
          <Button tone="secondary" disabled={!editable} onClick={() => void session.searchDispatch(lease, true)}>Показать ещё партии</Button>
        </div>}
      </>}
      <form aria-label="Подтверждение отправки" onSubmit={event => {
        event.preventDefault();
        if (editable && dispatchReady(draft)) void session.confirmDispatch(lease);
      }}>
        <div className="receipt-progress-field">
          <label htmlFor={prefix + '-destination'}>Точка назначения</label>
          <Select id={prefix + '-destination'} value={draft.destination}
            options={[{ value: '', label: 'Выберите точку', disabled: true }, ...draft.destinations]}
            disabled={!editable} onChange={value => session.dispatchField(lease, 'destination', value)}/>
        </div>
        {draft.selected.length > 0 && <ul className="receipt-progress-lines">
          {draft.selected.map(row => {
            const { lot } = row, id = prefix + '-' + lot.id;
            const invalid = !!(row.fresh || row.assembled) && !readDispatchCounts(row.fresh, row.assembled, lot);
            return <li key={lot.id}>
              <div><strong>{lot.name}</strong><p>{lot.receivedAt.slice(0, 10)} · Доступно: {row.unavailable ? 0 : lot.available}</p></div>
              {row.unavailable ? <p role="status">Партия больше недоступна для отправки.</p> :
                <div className="receipt-progress-grid">{([
                  { field: 'fresh', label: 'Не были в составе', limit: lot.freshLimit },
                  { field: 'assembled', label: 'После разбора', limit: lot.assembledLimit }
                ] as const).filter(field => field.limit > 0 || row[field.field] !== '').map(field => <div className="receipt-progress-field" key={field.field}>
                  <label htmlFor={id + '-' + field.field}>{field.label} · до {field.limit}</label>
                  <input id={id + '-' + field.field} type="text" inputMode="numeric" disabled={!editable}
                    value={row[field.field]} aria-invalid={invalid || undefined} aria-describedby={invalid ? id + '-error' : undefined}
                    onChange={event => session.dispatchQuantity(lease, lot.id, field.field, event.currentTarget.value)}/>
                </div>)}</div>}
              {invalid && !row.unavailable && <p id={id + '-error'}>Проверьте пределы и общее доступное количество.</p>}
              <div className="receipt-progress-actions">
                <Button tone="quiet" disabled={!editable} aria-label={'Убрать партию ' + lot.name}
                  onClick={() => session.removeDispatchLot(lease, lot.id)}>Убрать</Button>
              </div>
            </li>;
          })}
        </ul>}
        <div className="receipt-progress-actions">
          {mode === 'unknown' ? <Button disabled={reading} onClick={() => void session.retry(lease)}>Повторить отправку</Button>
            : mode === 'conflict' ? <Button disabled={reading} onClick={() => void session.refreshDispatch(lease)}>Обновить данные</Button>
            : <Button type="submit" disabled={!editable || !dispatchReady(draft)}>Отправить</Button>}
          {mode !== 'unknown' && mode !== 'pending' &&
            <Button tone="quiet" disabled={reading} onClick={() => session.closeDispatch(lease)}>Отменить отправку</Button>}
        </div>
      </form>
    </>}
  </section>;
}
