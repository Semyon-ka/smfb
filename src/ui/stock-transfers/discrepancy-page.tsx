import { useEffect, useId, useRef, useState } from 'react';
import { Button, Select } from '../components/controls.js';
import type { Correction } from './correction.js';
import type { KnownOutcome, readResolutionPolicy } from './discrepancies.js';
import type { IncomingLine } from './receive.js';
import type { IncomingTransferSession, TransferLease } from './session.js';

export function DiscrepancyPage({ session, lease }: { session: IncomingTransferSession; lease: TransferLease | null }) {
  const view = session.snapshot;
  const current = view.discrepancyCurrent;
  const busy = view.reading || view.mode === 'pending' || view.mode === 'unknown';
  const author = (id: string | null) => id === null ? 'Не указан' : id === session.actorId ? 'Вы' : 'Другой сотрудник';
  return <section aria-label="Расхождения при приёмке">
    <h3>Расхождения</h3>
    <Button tone="secondary" disabled={busy} onClick={() => void session.listDiscrepancies(lease)}>Обновить список</Button>
    {view.reading && <p role="status">Загружаем…</p>}
    {view.discrepancyListed && !view.discrepancies.length && <p>Открытых расхождений нет.</p>}
    {view.discrepancies.length > 0 && <ul className="receipt-progress-list receipt-progress-list--incoming">
      {view.discrepancies.map(row => <li key={row.id}>
        <div>
          <p>Отправитель: {view.discrepancySources[row.sourceLocationId] ?? 'Другая точка'}</p>
          {row.lines.map(line => <div key={line.id}><strong>{line.name}</strong>
            <p>Отправлено: {line.units} · Принято: {line.goodUnits} · Не получено: {line.outstandingUnits}</p>
            {line.defectUnits > 0 && <p>С дефектом: {line.defectUnits}</p>}
            <p>{line.resolution === 'later' ? 'Ожидается довоз' : 'Требует разбора'}</p>
            {line.resolvedByActorId && <p>Последний разбор: {author(line.resolvedByActorId)}</p>}
          </div>)}
          <p>Приёмку завершил: {author(row.closedByActorId)}</p>
        </div>
        <Button tone="secondary" disabled={busy} onClick={() => void session.openDiscrepancy(lease, row.id)}>Открыть</Button>
      </li>)}
    </ul>}
    {view.discrepancyAfter && <Button tone="secondary" disabled={busy} onClick={() => void session.listDiscrepancies(lease, true)}>Показать ещё</Button>}
    {current && <section aria-label="Разбор расхождения">
      <h3>Разбор расхождения</h3>
      {current.progress.map(line => {
        const listed = view.discrepancies.find(row => row.id === current.id)?.lines.find(item => item.id === line.id);
        return <div key={line.id}>
          <strong>{line.name}</strong><p>Отправлено: {line.units} · Принято: {line.goodUnits} · Не получено: {line.outstanding}</p>
          {view.canResolve && listed && <>
            <div className="receipt-progress-actions">
              <Button disabled={busy || view.mode !== 'idle'} onClick={() => void session.markUnknown(lease, line.id)}>Причина не установлена</Button>
              <Button tone="secondary" disabled={busy || view.mode !== 'idle'} onClick={() => void session.loadCorrection(lease, line.id)}>Исправить приёмку</Button>
            </div>
            <ResolutionForm key={current.id + ':' + current.version + ':' + line.id} line={line}
              waiting={listed.resolution === 'later'} policy={view.resolutionPolicy ?? null} busy={busy || view.mode !== 'idle'}
              onSubmit={(outcome, units, reason, comment) => void session.resolveDiscrepancy(lease, line.id, outcome, units, reason, comment)}/>
          </>}
          {view.correction?.lineId === line.id && <CorrectionForm key={current.id + ':' + current.version + ':' + line.id} correction={view.correction} busy={busy || view.mode !== 'idle'} onSubmit={(units, reason, comment) => void session.correctReceipt(lease, units, reason, comment)}/>}
        </div>;
      })}
      {view.mode === 'pending' && <p role="status">Сохраняем отметку…</p>}
      {view.mode === 'unknown' && <><p role="status">Ответ не получен. Можно повторить то же действие.</p>
        <Button disabled={view.reading} onClick={() => void session.retry(lease)}>Повторить действие</Button></>}
      {view.mode === 'conflict' && <p role="status">Перемещение изменилось. Обновите список.</p>}
      {view.mode === 'applied' && <p role="status">Изменение сохранено. Обновите список.</p>}
    </section>}
  </section>;
}

function ResolutionForm({ line, waiting, policy, busy, onSubmit }: { line: IncomingLine; waiting: boolean;
  policy: ReturnType<typeof readResolutionPolicy>; busy: boolean;
  onSubmit: (outcome: KnownOutcome, units: string, reason: string, comment: string) => void }) {
  const id = useId();
  const [outcome, setOutcome] = useState<KnownOutcome | ''>('');
  const [units, setUnits] = useState(String(line.outstanding));
  const [reason, setReason] = useState('');
  const [comment, setComment] = useState('');
  const options: { value: KnownOutcome; label: string }[] = [];
  if (!waiting) options.push({ value: 'later', label: 'Ожидается довоз' });
  if (policy?.at_source.length) options.push({ value: 'at_source', label: 'Осталось у отправителя' });
  if (policy?.lost.length) options.push({ value: 'lost', label: 'Потеря подтверждена' });
  if (!options.length) return null;
  const reasons = outcome === 'at_source' || outcome === 'lost' ? policy?.[outcome] ?? [] : [];
  const selected = reasons.find(item => item.code === reason);
  return <details>
    <summary>Указать результат</summary>
    <form aria-label={'Разбор расхождения — ' + line.name} onSubmit={event => {
      event.preventDefault();
      if (outcome) onSubmit(outcome, units, reason, comment);
    }}>
      <div className="receipt-progress-field">
        <label htmlFor={id + '-outcome'}>Результат разбора</label>
        <Select id={id + '-outcome'} value={outcome} options={options} disabled={busy} onChange={value => {
          setOutcome(options.find(item => item.value === value)?.value ?? '');
          setReason('');
          setComment('');
        }}/>
      </div>
      {reasons.length > 0 && <>
        <div className="receipt-progress-field">
          <label htmlFor={id + '-units'}>Количество из недовоза</label>
          <input id={id + '-units'} inputMode="numeric" required value={units} onChange={event => setUnits(event.target.value)} disabled={busy}/>
        </div>
        <div className="receipt-progress-field">
          <label htmlFor={id + '-reason'}>Причина</label>
          <Select id={id + '-reason'} value={reason} options={reasons.map(item => ({ value: item.code, label: item.label }))}
            onChange={value => { setReason(value); setComment(''); }} disabled={busy}/>
        </div>
      </>}
      {selected?.requiresComment && <div className="receipt-progress-field">
        <label htmlFor={id + '-comment'}>Комментарий</label>
        <input id={id + '-comment'} required maxLength={1000} value={comment} onChange={event => setComment(event.target.value)} disabled={busy}/>
      </div>}
      <Button type="submit" disabled={busy || !outcome || (reasons.length > 0 && !selected)}>Сохранить результат разбора</Button>
    </form>
  </details>;
}

export function CorrectionForm({ correction, busy, onSubmit }: { correction: Correction; busy:boolean; onSubmit:(units:string,reason:string,comment:string)=>void }) {
  const [units,setUnits]=useState(''),[reason,setReason]=useState(''),[comment,setComment]=useState('');
  const selected=correction.reasons.find(item=>item.code===reason);
  const heading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{heading.current?.focus();},[]);
  return <form aria-label="Исправление приёмки" onSubmit={event=>{event.preventDefault();onSubmit(units,reason,comment);}}>
    <h4 ref={heading} tabIndex={-1}>Исправление приёмки</h4>
    <p>В исходной приёмке: {correction.original}</p>
    <label htmlFor="transfer-correction-units">Верное количество в исходной приёмке</label>
    <input id="transfer-correction-units" inputMode="numeric" required value={units} onChange={event=>setUnits(event.target.value)} disabled={busy} />
    <label htmlFor="transfer-correction-reason">Причина исправления</label>
    <Select id="transfer-correction-reason" value={reason} options={correction.reasons.map(item=>({value:item.code,label:item.label}))} onChange={value=>{setReason(value);setComment('');}} disabled={busy}/>
    {selected?.requiresComment && <><label htmlFor="transfer-correction-comment">Комментарий</label><input id="transfer-correction-comment" required value={comment} onChange={event=>setComment(event.target.value)} disabled={busy}/></>}
    <Button type="submit" disabled={busy}>Сохранить исправление</Button>
  </form>;
}
