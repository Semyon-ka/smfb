import { useSyncExternalStore } from 'react';
import { Button } from '../components/controls.js';
import type { IncomingTransferSession } from './session.js';
import { ReceiveTransferForm, ReceiptLineCounts } from './receive-form.js';
import { DispatchForm } from './dispatch-form.js';
import { ReadyDispatchForm } from './ready-dispatch-form.js';
import { ReadyReceiveForm } from './ready-receive-form.js';
import { CorrectionForm, DiscrepancyPage } from './discrepancy-page.js';
import { TransferSurpluses } from './surplus-form.js';
import '../receipt-progress/page.css';
import './page.css';

export function IncomingTransferPage({ session }: { session: IncomingTransferSession }) {
  const view = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot);
  const lease = session.lease;
  const current = view.current;
  const receiptSummary = view.mode === 'idle' && !view.reading
    ? current?.progress.filter(line => !view.canReceive || line.outstanding === 0) ?? []
    : [];
  const ready = view.readyCurrent;
  const dispatching = view.dispatch || view.readyDispatch;
  const isReady = view.kind === 'bouquets';
  const refresh = () => {
    if (ready || current) void session.open(lease, (ready ?? current)!.id);
  };
  const busy = view.reading || view.mode === 'pending' || view.mode === 'unknown';
  return <section className="receipt-progress-page" aria-label="Перемещения">
    <h2>{dispatching ? 'Перемещения' : 'Входящие перемещения'}</h2>
    {view.error && <p role="alert">{view.error}</p>}
    {view.readyDispatch ? <ReadyDispatchForm draft={view.readyDispatch} mode={view.mode} reading={view.reading} session={session} lease={lease}/>
      : view.dispatch ? <DispatchForm draft={view.dispatch} mode={view.mode} reading={view.reading} session={session} lease={lease}/> : <>
    {session.canReadReady && <div className="receipt-progress-actions" role="group" aria-label="Вид перемещения">
      <Button tone={isReady ? 'quiet' : 'secondary'} aria-pressed={!isReady} disabled={busy}
        onClick={() => void session.selectKind(lease, 'materials')}>Материалы</Button>
      <Button tone={isReady ? 'secondary' : 'quiet'} aria-pressed={isReady} disabled={busy}
        onClick={() => void session.selectKind(lease, 'bouquets')}>Готовые букеты</Button>
    </div>}
    {session.canReadDiscrepancies && !isReady && <div className="receipt-progress-actions" role="group" aria-label="Список перемещений">
      <Button tone={view.discrepancyView ? 'quiet' : 'secondary'} aria-pressed={!view.discrepancyView} disabled={busy || view.mode !== 'idle'}
        onClick={() => void session.selectDiscrepancies(lease, false)}>Входящие</Button>
      <Button tone={view.discrepancyView ? 'secondary' : 'quiet'} aria-pressed={view.discrepancyView} disabled={busy || view.mode !== 'idle'}
        onClick={() => void session.selectDiscrepancies(lease)}>Расхождения</Button>
    </div>}
    {view.discrepancyView ? <DiscrepancyPage session={session} lease={lease}/> : <>
    <div className="receipt-progress-actions">
      {session.canDispatch && <Button disabled={busy} onClick={() => void session.startDispatch(lease)}>
        {isReady ? 'Отправить букеты' : 'Отправить материалы'}
      </Button>}
      <Button disabled={!lease || busy} onClick={() => void session.list(lease)}>
        {view.listed ? 'Обновить список' : 'Показать входящие'}
      </Button>
    </div>
    {view.reading && <p role="status">Загружаем…</p>}
    {view.listed && view.rows.length === 0 && <p>Входящих перемещений нет.</p>}
    {view.rows.length > 0 && <ul className="receipt-progress-list receipt-progress-list--incoming">
      {view.rows.map(row => <li key={row.id}>
        <div><strong>{row.name}</strong><p>{row.source} · {isReady ? 'Букетов' : 'Позиций'}: {row.count}</p></div>
        <Button tone="secondary" disabled={busy} onClick={() => void session.open(lease, row.id)}>Открыть</Button>
      </li>)}
    </ul>}
    {view.after && <div className="receipt-progress-actions">
      <Button tone="secondary" disabled={busy} onClick={() => void session.list(lease, true)}>Показать ещё</Button>
    </div>}
    {ready && <ReadyReceiveForm transfer={ready} selected={view.readyReceiving} mode={view.mode}
      reading={view.reading} canReceive={!!lease && view.canReceive} onSelect={(id, checked) => session.selectReadyReceive(lease, id, checked)}
      onConfirm={() => void session.confirm(lease)} onRetry={() => void session.retry(lease)} onRefresh={refresh}/>}
    {current && (view.surplus ? <TransferSurpluses transfer={current} session={session} lease={lease} onRefresh={refresh}/>
      : <section aria-label="Приёмка перемещения">
      <div className="receipt-progress-actions">
        <Button tone="secondary" disabled={busy} onClick={() => void session.listSurpluses(lease)}>Излишки при получении</Button>
      </div>
      {receiptSummary.length > 0 && <ul className="receipt-progress-list" aria-label="Количество по позициям">
        {receiptSummary.map(line => <li key={line.id}>
          <div><strong>{line.name}</strong><ReceiptLineCounts line={line}/></div>
        </li>)}
      </ul>}
      {session.canReadDiscrepancies && view.canResolve && current.finished && current.lines.length === 0 && !view.correction &&
        current.progress.filter(line => line.goodUnits > 0).map(line => <div key={line.id}>
          <Button tone="secondary" disabled={busy || view.mode !== 'idle'} onClick={() => void session.loadCorrection(lease, line.id)}>Исправить приёмку: {line.name}</Button>
        </div>)}
      {view.correction && view.canResolve ? <>
        <CorrectionForm key={current.id + ':' + current.version + ':' + view.correction.lineId} correction={view.correction} busy={busy || view.mode !== 'idle'} onSubmit={(units, reason, comment) => void session.correctReceipt(lease, units, reason, comment)}/>
        {view.mode === 'unknown' && <><p role="status">Ответ не получен. Можно повторить то же действие.</p><Button disabled={view.reading} onClick={() => void session.retry(lease)}>Повторить действие</Button></>}
        {view.mode === 'conflict' && <p role="status">Перемещение изменилось. Обновите перемещение.</p>}
        {view.mode === 'applied' && <><p role="status">Изменение сохранено.</p><Button disabled={view.reading} onClick={refresh}>Обновить перемещение</Button></>}
      </> : view.mode === 'applied' ? <>
        <p role="status">Приёмка сохранена.</p>
        <div className="receipt-progress-actions"><Button disabled={view.reading} onClick={refresh}>Обновить перемещение</Button></div>
      </> : view.canReceive && current.lines.length > 0 ? <ReceiveTransferForm transfer={current} values={view.values}
        defects={view.defects} defectPolicy={view.defectPolicy}
        status={view.mode} busy={view.reading}
        onInput={(id, text) => session.input(lease, id, text)} onConfirm={() => void session.confirm(lease)}
        onDefect={(id, patch) => session.inputDefect(lease, id, patch)}
        onRetry={() => void session.retry(lease)} onRefresh={refresh}/>
      : current.lines.length === 0 && <p>В пути ничего не осталось.</p>}
    </section>)}
    </>}
    </>}
  </section>;
}
