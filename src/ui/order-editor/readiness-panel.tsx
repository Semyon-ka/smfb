import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Checkbox } from '@gravity-ui/uikit';
import { Button } from '../components/controls.js';

export type Readiness = Readonly<{
  version: number; data: Readonly<{ orderVersion: number; fulfillmentVersion: number; stage: 'in_work' | 'ready';
    photoReportRequested: boolean; pendingChangeVersion: number | null;
    lines: readonly Readonly<{ lineId: string; requiredUnits: string; readyUnits: string }>[];
    basisToken: string; canConfirm: boolean; canReopen: boolean;
    photoConfirmation: Readonly<{ actorId: string; occurredAt: string }> | null }>;
}>;

export function ReadinessPanel({ view, names, locked, allowed = true, confirm, reopen }: {
  view: Readiness; names: Readonly<Record<string, string>>; locked: boolean; allowed?: boolean;
  confirm: (view: Readiness, photo: boolean) => void; reopen: (view: Readiness, reason: string) => void;
}) {
  const [action, setAction] = useState<'confirm' | 'reopen' | null>(null);
  const [photo, setPhoto] = useState(false), [reason, setReason] = useState('');
  const id = useId(), heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { if (action) heading.current?.focus(); }, [action]);
  function choose(value: 'confirm' | 'reopen' | null) { setAction(value); setPhoto(false); setReason(''); }
  return <section className="order-summary" aria-label="Готовность заказа">
    <h3>Готовность заказа</h3>
    <p>{view.data.stage === 'ready' ? 'Готов' : 'В работе'}</p>
    <ul className="order-summary-items">{view.data.lines.map(line => <li key={line.lineId}>
      <span>{names[line.lineId] ?? 'Позиция заказа'}</span><span>Готово: {line.readyUnits} из {line.requiredUnits}</span>
    </li>)}</ul>
    {view.data.stage === 'ready' && view.data.photoConfirmation && <p>Отправка фото подтверждена.</p>}
    {!action && <div className="order-editor-actions">
      {allowed && view.data.canConfirm && <Button disabled={locked} onClick={() => choose('confirm')}>Отметить готовым</Button>}
      {allowed && view.data.canReopen && <Button tone="secondary" disabled={locked} onClick={() => choose('reopen')}>Вернуть в работу</Button>}
    </div>}
    {allowed && action === 'confirm' && view.data.canConfirm && <form className="order-editor-confirm" onSubmit={event => {
      event.preventDefault(); if (!locked && (!view.data.photoReportRequested || photo)) confirm(view, view.data.photoReportRequested);
    }}><h4 ref={heading} tabIndex={-1}>Заказ готов?</h4>
      {view.data.photoReportRequested && <Checkbox size="xl" checked={photo} onUpdate={setPhoto}>Фото отправлено клиенту</Checkbox>}
      <div className="order-editor-actions"><Button type="submit" disabled={locked || view.data.photoReportRequested && !photo}>Подтвердить</Button>
        <Button tone="quiet" disabled={locked} onClick={() => choose(null)}>Отмена</Button></div>
    </form>}
    {allowed && action === 'reopen' && view.data.canReopen && <form className="order-editor-confirm" onSubmit={event => {
      event.preventDefault(); if (!locked && reason.trim()) reopen(view, reason.trim());
    }}><h4 ref={heading} tabIndex={-1}>Вернуть в работу?</h4><div className="order-editor-field"><label htmlFor={id}>Причина</label>
      <textarea id={id} rows={2} maxLength={200} value={reason} onChange={event => setReason(event.currentTarget.value)}/></div>
      <div className="order-editor-actions"><Button type="submit" disabled={locked || !reason.trim()}>Подтвердить</Button>
        <Button tone="quiet" disabled={locked} onClick={() => choose(null)}>Отмена</Button></div>
    </form>}
  </section>;
}
