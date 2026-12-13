import { useId, useState } from 'react';
import { Button, Select } from '../components/controls.js';
import type { IncomingTransfer } from './receive.js';
import type { IncomingTransferSession, TransferLease } from './session.js';
import { MAX_QUANTITY } from '../../stock/schema.js';
import { readReceivedCount } from './received-count.js';

export function TransferSurpluses({ transfer, session, lease, onRefresh }: {
  transfer: IncomingTransfer; session: IncomingTransferSession; lease: TransferLease | null; onRefresh: () => void;
}) {
  const { surplus, reading, mode, canReceive } = session.snapshot;
  if (!surplus) return null;
  const busy = reading || mode === 'pending';
  const lineName = (id: string) => transfer.progress.find(line => line.id === id)?.name;
  return <section aria-label="Излишки при получении">
    <h3>Излишки при получении</h3>
    <p>Излишек записывается отдельно. Остатки меняются отдельным документом администратора.</p>
    <div className="receipt-progress-actions">
      <Button tone="secondary" disabled={busy || mode === 'unknown'} onClick={() => session.closeSurpluses(lease)}>К приёмке</Button>
      <Button tone="secondary" disabled={busy || mode === 'unknown'} onClick={() => void session.listSurpluses(lease)}>Обновить список излишков</Button>
    </div>
    {surplus.rows.length > 0 && <ul className="receipt-progress-list">
      {surplus.rows.map(row => <li key={row.id}><div><strong>{lineName(row.lineId)}</strong>
        <p>Излишек: {row.units} · {row.actorId === session.actorId ? 'Вы' : 'Другой сотрудник'} ·{' '}
          <time dateTime={row.recordedAt}>{new Date(row.recordedAt).toLocaleString('ru-RU')}</time></p>
        {row.comment && <p>{row.comment}</p>}</div></li>)}
    </ul>}
    {surplus.after && <Button tone="secondary" disabled={busy || mode === 'unknown'} onClick={() => void session.listSurpluses(lease,true)}>Показать ещё</Button>}
    {surplus.saved ? <p role="status">Излишек записан: {lineName(surplus.saved.lineId)} · {surplus.saved.units}</p>
      : canReceive && <SurplusEntry transfer={transfer} disabled={busy || mode !== 'idle'}
        submit={(line,units,comment) => void session.submitSurplus(lease,line,units,comment)}/>}
    {mode === 'unknown' && <><p role="status">Ответ не получен. Можно повторить ту же запись излишка.</p>
      <Button disabled={busy} onClick={() => void session.retry(lease)}>Повторить запись излишка</Button></>}
    {mode === 'conflict' && <Button disabled={busy} onClick={onRefresh}>Обновить перемещение</Button>}
  </section>;
}

function SurplusEntry({ transfer, disabled, submit }: {
  transfer: IncomingTransfer; disabled: boolean; submit: (line: string, units: string, comment: string) => void;
}) {
  const id = useId();
  const [line, setLine] = useState(transfer.progress.length === 1 ? transfer.progress[0]!.id : '');
  const [units, setUnits] = useState('');
  const [comment, setComment] = useState('');
  const count = readReceivedCount(units, MAX_QUANTITY);
  const valid = !!line && count.status === 'valid' && count.units > 0;
  return <form aria-label="Запись излишка" onSubmit={event => {
    event.preventDefault();
    if (!disabled && valid) submit(line,units,comment);
  }}>
    <div className="receipt-progress-field">
      <label htmlFor={id + '-line'}>Позиция перемещения</label>
      <Select id={id + '-line'} value={line} options={transfer.progress.map(row => ({ value: row.id, label: row.name }))}
        onChange={setLine} disabled={disabled}/>
    </div>
    <div className="receipt-progress-field">
      <label htmlFor={id + '-units'}>Количество сверх отправленного</label>
      <input id={id + '-units'} inputMode="numeric" value={units} onChange={event => setUnits(event.currentTarget.value)}
        aria-invalid={count.status === 'invalid' || undefined} required disabled={disabled}/>
    </div>
    <div className="receipt-progress-field">
      <label htmlFor={id + '-comment'}>Примечание</label>
      <input id={id + '-comment'} maxLength={1000} value={comment} onChange={event => setComment(event.currentTarget.value)} disabled={disabled}/>
    </div>
    <Button type="submit" disabled={disabled || !valid}>Записать излишек отдельно</Button>
  </form>;
}
