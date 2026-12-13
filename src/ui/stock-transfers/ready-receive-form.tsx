import { Checkbox } from '@gravity-ui/uikit';
import { Button } from '../components/controls.js';
import type { ReadyReceipt } from './ready-receive.js';

type Props = Readonly<{
  transfer: ReadyReceipt;
  selected: readonly string[];
  mode: 'idle' | 'pending' | 'unknown' | 'conflict' | 'applied';
  reading: boolean;
  canReceive: boolean;
  onSelect: (id: string, checked: boolean) => void;
  onConfirm: () => void;
  onRetry: () => void;
  onRefresh: () => void;
}>;

export function ReadyReceiveForm({ transfer, selected, mode, reading, canReceive, onSelect, onConfirm, onRetry, onRefresh }: Props) {
  const outstanding = transfer.lines.some(line => !line.received);
  const edit = canReceive && mode === 'idle' && !reading;
  return <form aria-label="Приёмка готовых букетов" aria-busy={reading || mode === 'pending'} onSubmit={event => {
    event.preventDefault();
    if (edit && selected.length) onConfirm();
  }}>
    {mode === 'pending' && <p role="status">Сохраняем приёмку…</p>}
    {mode === 'unknown' && <p role="status">Ответ не получен. Можно повторить ту же приёмку.</p>}
    {mode === 'conflict' && <p role="status">Перемещение изменилось. Обновите данные.</p>}
    {mode === 'applied' && <p role="status">Приёмка сохранена.</p>}
    <ul className="receipt-progress-list">
      {transfer.lines.map(line => <li key={line.id}>
        <div>
          {canReceive && !line.received && mode !== 'applied'
            ? <Checkbox size="xl" checked={selected.includes(line.id)} disabled={!edit}
              onUpdate={checked => onSelect(line.id, checked)}>{line.name} · {line.bouquetId.slice(-8)}</Checkbox>
            : <strong>{line.name} · {line.bouquetId.slice(-8)}</strong>}
          <p>{line.received ? 'Принят' : 'В пути'}</p>
        </div>
      </li>)}
    </ul>
    {canReceive && <div className="receipt-progress-actions">
      {mode === 'unknown' ? <Button disabled={reading} onClick={onRetry}>Повторить приёмку</Button>
        : mode === 'conflict' || mode === 'applied' && outstanding
          ? <Button disabled={reading} onClick={onRefresh}>Обновить перемещение</Button>
          : outstanding && <Button type="submit" disabled={!edit || !selected.length}>Принять выбранные</Button>}
    </div>}
  </form>;
}
