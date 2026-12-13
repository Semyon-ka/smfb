import { useId } from 'react';
import type { FormEvent } from 'react';
import { Button, Select } from '../components/controls.js';
import { prepareIncomingReceipt } from './receive.js';
import type { DefectDraft, IncomingLine, IncomingTransfer, readDefectPolicy } from './receive.js';
import { readReceivedCount } from './received-count.js';

type Props = Readonly<{
  transfer: IncomingTransfer;
  values: Readonly<Record<string, string>>;
  defects: Readonly<Record<string, DefectDraft>>;
  defectPolicy: ReturnType<typeof readDefectPolicy>;
  status: 'idle' | 'pending' | 'unknown' | 'conflict';
  busy: boolean;
  onInput: (id: string, value: string) => void;
  onDefect: (id: string, patch: Partial<DefectDraft>) => void;
  onConfirm: () => void;
  onRetry: () => void;
  onRefresh: () => void;
}>;

export function ReceiptLineCounts({ line }: { line: IncomingLine }) {
  return <p>{line.defectUnits > 0 ? 'Принято годных' : 'Принято'}: {line.goodUnits} · В пути: {line.outstanding}
    {line.defectUnits > 0 && <> · С дефектом: {line.defectUnits}</>}
  </p>;
}

export function ReceiveTransferForm({ transfer, values, defects = {}, defectPolicy, status, busy, onInput, onDefect,
  onConfirm, onRetry, onRefresh }: Props) {
  const prefix = useId();
  const disabled = busy || status !== 'idle';
  const canConfirm = !disabled && prepareIncomingReceipt(transfer, values, transfer.id, defects, defectPolicy) !== null;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (canConfirm) onConfirm();
  }
  return <form onSubmit={submit} aria-label="Приёмка перемещения" aria-busy={busy || status === 'pending'}>
    {status === 'pending' && <p role="status">Сохраняем приёмку…</p>}
    {status === 'unknown' && <p role="status">Ответ не получен. Можно повторить ту же приёмку.</p>}
    {status === 'conflict' && <p role="status">Перемещение изменилось. Обновите данные.</p>}
    {transfer.lines.map(line => {
      const id = prefix + line.id;
      const draft = defects[line.id];
      const good = readReceivedCount(values[line.id] ?? '', line.outstanding);
      const defect = readReceivedCount(draft?.units || '0', line.outstanding);
      const remaining = good.status === 'valid' && defect.status === 'valid' ? good.outstandingAfter - defect.units : null;
      const over = remaining !== null && remaining < 0;
      const selected = defectPolicy?.stockWriteOff.find(reason => reason.code === draft?.reason);
      return <div className="receipt-progress-field" key={line.id}>
        <label htmlFor={id}>{line.name} · {defectPolicy ? 'Годно сейчас' : 'Принято сейчас'}</label>
        {status === 'idle' && !busy && <ReceiptLineCounts line={line}/>}
        <input id={id} type="text" inputMode="numeric" value={values[line.id] ?? ''}
          aria-invalid={good.status === 'invalid' || over || undefined} aria-describedby={id + '-hint'}
          disabled={disabled} onChange={event => onInput(line.id, event.currentTarget.value)}/>
        {defectPolicy ? <>
          <label htmlFor={id + '-defect'}>Брак сейчас</label>
          <input id={id + '-defect'} type="text" inputMode="numeric" value={draft?.units ?? ''}
            aria-invalid={defect.status === 'invalid' || over || undefined} aria-describedby={id + '-hint'} disabled={disabled}
            onChange={event => onDefect(line.id, { units: event.currentTarget.value })}/>
          {defect.status === 'valid' && defect.units > 0 && <>
            <label htmlFor={id + '-reason'}>Причина брака</label>
            <Select id={id + '-reason'} value={draft?.reason ?? ''} disabled={disabled}
              options={defectPolicy.stockWriteOff.map(reason => ({ value: reason.code, label: reason.label }))}
              onChange={reason => onDefect(line.id, { reason, comment: '' })}/>
            {selected?.requiresComment && <>
              <label htmlFor={id + '-comment'}>Комментарий к причине</label>
              <input id={id + '-comment'} value={draft?.comment ?? ''} required maxLength={1000} disabled={disabled}
                onChange={event => onDefect(line.id, { comment: event.currentTarget.value })}/>
            </>}
          </>}
        </> : draft?.units && draft.units !== '0' && <>
          <p>Отметка о браке требует действующего права и причины.</p>
          <Button tone="secondary" disabled={disabled} onClick={() => onDefect(line.id, { units: '' })}>Очистить отметку о браке</Button>
        </>}
        <p id={id + '-hint'}>{over ? 'Пригодных и бракованных вместе больше, чем осталось в пути.'
          : remaining !== null ? `Останется в пути: ${remaining}` : `Введите целое число от 0 до ${line.outstanding}`}</p>
      </div>;
    })}
    {status === 'unknown'
      ? <Button type="button" disabled={busy} onClick={onRetry}>Повторить приёмку</Button>
      : status === 'conflict'
        ? <Button type="button" disabled={busy} onClick={onRefresh}>Обновить данные</Button>
        : <Button type="submit" disabled={!canConfirm}>Подтвердить приёмку</Button>}
  </form>;
}
