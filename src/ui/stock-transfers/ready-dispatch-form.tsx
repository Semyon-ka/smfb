import { useId } from 'react';
import { Checkbox } from '@gravity-ui/uikit';
import { Button, Select } from '../components/controls.js';
import type { ReadyBouquet, ReadyDispatchDraft } from './ready-dispatch.js';
import type { IncomingTransferSession, TransferLease } from './session.js';

type Props = Readonly<{ draft: ReadyDispatchDraft; mode: 'idle' | 'pending' | 'unknown' | 'conflict' | 'applied';
  reading: boolean; session: IncomingTransferSession; lease: TransferLease | null }>;

function bouquetLabel(bouquet: ReadyBouquet) {
  const reference = bouquet.orderNumber === null ? '' : ' · Заказ №' + bouquet.orderNumber + ', экз. ' + bouquet.unitNumber;
  return bouquet.name + reference + ' · ' + bouquet.id.slice(-8);
}

export function ReadyDispatchForm({ draft, mode, reading, session, lease }: Props) {
  const prefix = useId();
  const edit = !!lease && !reading && mode === 'idle';
  const selected = new Set(draft.selected.map(bouquet => bouquet.id));
  const canSubmit = edit && selected.size > 0 && draft.destinations.some(point => point.value === draft.destination);
  return <section aria-label="Отправка готовых букетов" aria-busy={reading || mode === 'pending'}>
    <h3>Отправка готовых букетов</h3>
    {mode === 'applied' ? <>
      <p role="status">Букеты отправлены.</p>
      <div className="receipt-progress-actions">
        <Button disabled={reading} onClick={() => void session.startDispatch(lease)}>Новая отправка</Button>
        <Button tone="quiet" disabled={reading} onClick={() => session.closeDispatch(lease)}>К входящим</Button>
      </div>
    </> : <>
      {reading && <p role="status">Загружаем…</p>}
      {mode === 'pending' && <p role="status">Сохраняем отправку…</p>}
      {mode === 'unknown' && <p role="status">Ответ не получен. Можно повторить ту же отправку.</p>}
      {mode === 'conflict' && <p role="status">Выбор букетов устарел. Обновите список и выберите их заново.</p>}
      {mode === 'idle' && <>
        <form aria-label="Поиск готовых букетов" onSubmit={event => {
          event.preventDefault();
          if (edit) void session.searchDispatch(lease);
        }}>
          <div className="receipt-progress-catalog">
            <div className="receipt-progress-field">
              <label htmlFor={prefix + '-query'}>Название букета</label>
              <input id={prefix + '-query'} value={draft.query} disabled={!edit} maxLength={200}
                onChange={event => session.dispatchField(lease, 'query', event.currentTarget.value)}/>
            </div>
            <Button type="submit" disabled={!edit}>Найти букеты</Button>
          </div>
        </form>
        {!draft.bouquets.length && <p>Доступных букетов нет.</p>}
        <ul className="receipt-progress-list" aria-label="Доступные букеты">
          {draft.bouquets.map(bouquet => <li key={bouquet.id}><div>
            <Checkbox size="xl" checked={selected.has(bouquet.id)} disabled={!edit || !selected.has(bouquet.id) && selected.size >= 50}
              onUpdate={checked => session.selectReadyDispatch(lease, bouquet.id, checked)}>{bouquetLabel(bouquet)}</Checkbox>
          </div></li>)}
        </ul>
        {draft.after && <div className="receipt-progress-actions">
          <Button tone="secondary" disabled={!edit} onClick={() => void session.searchDispatch(lease, true)}>Показать ещё букеты</Button>
        </div>}
      </>}
      <form aria-label="Подтверждение отправки букетов" onSubmit={event => {
        event.preventDefault();
        if (canSubmit) void session.confirmDispatch(lease);
      }}>
        <div className="receipt-progress-field">
          <label htmlFor={prefix + '-destination'}>Точка назначения</label>
          <Select id={prefix + '-destination'} value={draft.destination}
            options={[{ value: '', label: 'Выберите точку', disabled: true }, ...draft.destinations]}
            disabled={!edit} onChange={value => session.dispatchField(lease, 'destination', value)}/>
        </div>
        {selected.size > 0 && <div>
          <h4>Выбрано: {selected.size}</h4>
          <ul className="receipt-progress-list">
            {draft.selected.map(bouquet => <li key={bouquet.id}>
              <div><p>{bouquetLabel(bouquet)}</p></div>
              {edit && <Button tone="quiet" aria-label={'Убрать ' + bouquetLabel(bouquet)}
                onClick={() => session.selectReadyDispatch(lease, bouquet.id, false)}>Убрать</Button>}
            </li>)}
          </ul>
        </div>}
        <div className="receipt-progress-actions">
          {mode === 'unknown' ? <Button disabled={reading} onClick={() => void session.retry(lease)}>Повторить отправку</Button>
            : mode === 'conflict' ? <Button disabled={reading} onClick={() => void session.refreshDispatch(lease)}>Обновить список</Button>
            : <Button type="submit" disabled={!canSubmit}>Отправить букеты</Button>}
          {mode !== 'unknown' && mode !== 'pending' &&
            <Button tone="quiet" disabled={reading} onClick={() => session.closeDispatch(lease)}>Отменить отправку</Button>}
        </div>
      </form>
    </>}
  </section>;
}
