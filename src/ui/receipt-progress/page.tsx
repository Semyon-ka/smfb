import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Checkbox } from '@gravity-ui/uikit';
import { Button } from '../components/controls.js';
import { ActualFields, Choice, Field, QuantityFields } from './fields.js';
import type { ReceiptProgressSession } from './session.js';
import type { CheckedFacts, SheetLine, SheetProposal, SheetEvent } from './client.js';
import type { Data } from '../../platform/commands.js';
import type { ReceiptReason } from '../receipt-editor/client.js';
import './page.css';

const date = (value: string) => new Date(value).toLocaleString('ru-RU') + ' (местное время)';
const money = (value: string) => `${BigInt(value) / 100n},${String(BigInt(value) % 100n).padStart(2, '0')} ₽`;
const unit = (line: SheetLine) => line.product.unit === 'sheet' ? 'листов' : 'шт.';
function Quantity({ value, total }: { value: Data; total?: number }) {
  return <>{typeof value.packs === 'number' ? <>{value.packs} × {String(value.unitsPerPack)}{total !== undefined ? ` = ${total}` : ''}{value.estimate === true ? ' (оценка)' : ' (точно)'}</> : String(value.units)}</>;
}
function Facts({ value }: { value: CheckedFacts }) {
  return <dl className="receipt-progress-facts"><div><dt>Получено</dt><dd><Quantity value={value.quantity} total={value.receivedUnits}/></dd></div>
    <div><dt>Годное</dt><dd>{value.goodUnits}</dd></div><div><dt>Брак</dt><dd>{value.defectUnits}</dd></div>
    {value.defectReason && <div><dt>Причина брака</dt><dd>{value.defectReason.label}{value.defectReason.comment && ': ' + value.defectReason.comment}</dd></div>}</dl>;
}
function HistoryEvent({ event, lines }: { event: SheetEvent; lines: readonly SheetLine[] }) {
  const name = (id: string) => lines.find(line => line.id === id)?.product.name ?? id;
  return <li><h4>{event.action === 'prepared' ? 'Ведомость подготовлена' : event.action === 'confirmed' ? 'Строки приняты' : 'Факт исправлен'} · версия {event.version}</h4>
    <p>{date(event.occurredAt)}</p>
    {event.action === 'corrected' && <><p>{name(event.lineId!)}</p><h5>Было</h5><Facts value={event.old!}/><h5>Стало</h5><Facts value={event.new!}/>
      <p>Причина исправления: {event.correctionReason!.label}{event.correctionReason!.comment && ': ' + event.correctionReason!.comment}</p></>}
    {event.lines?.map(line => 'actual' in line ? <div key={line.lineId}><strong>{name(line.lineId)}</strong><Facts value={line.actual}/></div> :
      <p key={line.id}>{line.product.name} · ожидается <Quantity value={line.expectedQuantity} total={line.expectedUnits}/> · {money(line.retailPriceMinor)} за единицу</p>)}
    <details><summary>Автор и команда</summary><dl><dt>Сотрудник, ID</dt><dd>{event.actorId}</dd><dt>Команда</dt><dd>{event.commandId}</dd></dl></details>
  </li>;
}
function Review({ proposal, names, reasons, correctionReasons }: { proposal: SheetProposal; names: ReadonlyMap<string, string>;
  reasons: readonly ReceiptReason[]; correctionReasons: readonly ReceiptReason[] }) {
  const payload = proposal.command.payload;
  const rows = proposal.mode === 'correct' ? [payload] : payload.lines as readonly Data[];
  const reasonLabel = (value: Data, choices: readonly ReceiptReason[]) => `${choices.find(reason => reason.code === value.code)?.label ?? String(value.code)}${value.comment ? ': ' + String(value.comment) : ''}`;
  return <><p>{proposal.mode === 'create' ? `Ведомость: ${String(payload.title)}` : `Ведомость: ${proposal.base!.data.title}`}</p>
    {rows.map(row => <div className="receipt-progress-review-line" key={String(row.id ?? row.lineId)}>
      <h4>{names.get(String(row.productId ?? row.lineId)) ?? String(row.productId ?? row.lineId)}</h4>
      {proposal.mode === 'correct' && <><h5>Было</h5><Facts value={proposal.base!.data.lines.find(line => line.id === row.lineId)!.actual!}/><h5>Стало</h5></>}
      <dl className="receipt-progress-facts"><div><dt>{proposal.mode === 'create' ? 'Ожидается' : 'Получено'}</dt><dd><Quantity value={row.quantity as Data}/></dd></div>
        {proposal.mode === 'create' ? <div><dt>Розница за единицу</dt><dd>{money(row.retailPriceMinor as string)}</dd></div> : <>
          <div><dt>Годное</dt><dd>{String(row.goodUnits)}</dd></div><div><dt>Брак</dt><dd>{String(row.defectUnits)}</dd></div>
          {typeof row.receivedAt === 'string' && <div><dt>Получено в точке</dt><dd>{date(row.receivedAt)}</dd></div>}
          {row.defectReason && <div><dt>Причина брака</dt><dd>{reasonLabel(row.defectReason as Data, reasons)}</dd></div>}
          {row.correctionReason && <div><dt>Причина исправления</dt><dd>{reasonLabel(row.correctionReason as Data, correctionReasons)}</dd></div>}
        </>}</dl>
    </div>)}
  </>;
}

// Presentation only: all requests/commands belong to the existing Workspace owner.
export function ReceiptProgressPage({ session }: { session: ReceiptProgressSession['actions'] }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  const heading = useRef<HTMLHeadingElement>(null), phaseHeading = useRef<HTMLHeadingElement>(null), result = useRef<HTMLParagraphElement>(null);
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const transition = useRef<{ lease: Readonly<object>; source: HTMLElement; focused: HTMLElement | null; history: boolean } | null>(null);
  useLayoutEffect(() => {
    const intent = transition.current;
    if (!intent) return;
    if (session.lease !== intent.lease) { transition.current = null; return; }
    const active = document.activeElement;
    if (active !== intent.source && active !== document.body && active !== intent.focused) { transition.current = null; return; }
    if (!intent.source.isConnected || active === document.body || active === intent.focused || intent.history && !state.busy) {
      const target = intent.history && state.history && !state.issue ? historyHeading.current : result.current ?? phaseHeading.current ?? heading.current;
      target?.focus(); intent.focused = target;
    }
    if (!state.busy) { transition.current = null; return; }
    const cancel = (event: Event) => {
      if (event.target instanceof Node && !intent.source.contains(event.target) && !intent.focused?.contains(event.target)) transition.current = null;
    };
    document.addEventListener('pointerdown', cancel, true); document.addEventListener('focusin', cancel, true);
    return () => { document.removeEventListener('pointerdown', cancel, true); document.removeEventListener('focusin', cancel, true); };
  });
  if (!lease || ['inactive', 'disposed'].includes(state.phase)) return <p role="status">Доступ к ведомостям не подтверждён.</p>;
  const live = () => session.lease === lease && session.snapshot === state;
  const run = (action: () => void, history = false) => {
    if (!live()) return;
    if (document.activeElement instanceof HTMLElement) transition.current = { lease, source: document.activeElement, focused: null, history };
    action();
  };
  const busy = state.busy !== null, editing = state.phase === 'editing';
  const locked = editing || ['confirming', 'saving', 'unknown'].includes(state.phase);
  const current = state.current, errors = state.errors;
  const lineErrors = (id: string) => Object.fromEntries(Object.entries(errors).filter(([key]) => key.startsWith(id + '.')).map(([key, value]) => [key.slice(id.length + 1), value]));
  const corrected = current?.data.lines.find(line => line.id === state.correctionLineId);
  const names = new Map<string, string>(state.createInput.lines.map(line => [line.productId, line.name]));
  current?.data.lines.forEach(line => names.set(line.id, line.product.name));
  const issue = state.issue && state.phase !== 'unknown' ? state.issue === 'not_found' ? 'Ведомость не найдена.' :
    state.issue === 'stale_base' ? 'Введённые данные сохранены. Нужна актуальная основа ведомости.' :
    state.issue === 'selection_changed' ? 'Часть строк уже принята. Проверьте обновлённый выбор строк.' :
    state.issue === 'correction_blocked' ? 'Исправление этой строки сейчас недоступно.' : state.issue === 'invalid_input' ? null :
    state.issue === 'invalid_response' ? 'Ответ не удалось прочитать. Повторите загрузку.' : 'Не удалось выполнить действие. Проверьте данные и повторите загрузку.' : null;
  return <section className="receipt-progress-page" aria-labelledby="receipt-progress-title">
    <h2 id="receipt-progress-title" ref={heading} tabIndex={-1}>Ведомости</h2>
    <div className="receipt-progress-actions"><Button tone="secondary" disabled={busy || locked} onClick={() => run(() => { void session.list(lease); })}>Обновить ведомости</Button>
      {session.canPrepare && <Button disabled={busy || locked} onClick={() => run(() => session.newSheet(lease))}>Подготовить ведомость</Button>}</div>
    {!session.canPrepare && !session.canConfirm && !session.canCorrect && <p>Доступен только просмотр ведомостей.</p>}
    {!state.listed && !locked && <p>Загрузите ведомости, чтобы открыть нужную.</p>}
    {state.listed && !state.sheets.length && !busy && !locked && <p role="status">Ведомостей пока нет.</p>}
    {!locked && state.sheets.length > 0 && <ul className="receipt-progress-list">{state.sheets.map(sheet => <li key={sheet.id}>
      <div><strong>{sheet.title}</strong><p>Проверено {sheet.progress.checkedLines} из {sheet.progress.totalLines} · {date(sheet.preparedAt)}</p></div>
      <Button tone="secondary" disabled={busy} onClick={() => run(() => { void session.open(sheet.id, lease); })}>Открыть {sheet.title}</Button>
    </li>)}</ul>}
    {!locked && state.listMore && <Button tone="quiet" disabled={busy} onClick={() => run(() => { void session.list(lease, true); })}>Следующие ведомости</Button>}
    {busy && <p role="status" tabIndex={-1} ref={result}>{state.busy === 'write' ? 'Сохраняем подтверждённые данные…' : 'Загружаем данные…'}</p>}
    {issue && <p role="alert" ref={result} tabIndex={-1}>{issue}</p>}
    {Object.keys(errors).length > 0 && <div role="alert"><p ref={result} tabIndex={-1}>Проверьте поля перед подтверждением.</p><ul>{[...new Set(Object.values(errors))].map(error => <li key={error}>{error}</li>)}</ul></div>}
    {state.phase === 'unknown' && <div role="alert"><p ref={result} tabIndex={-1}>Результат неизвестен. Не создавайте новую приёмку. Проверьте результат той же команды.</p>
      <Button disabled={busy} onClick={() => run(() => { void session.retry(lease); })}>Проверить результат</Button></div>}
    {state.phase === 'conflict' && <div role="alert"><p ref={result} tabIndex={-1}>Ведомость изменилась. Обновите основу, затем проверьте и подтвердите данные заново.</p>
      <Button disabled={busy} onClick={() => run(() => { void session.rebase(lease); })}>Обновить основу</Button></div>}
    {state.phase === 'rejected' && <Button tone="secondary" disabled={busy} onClick={() => run(() => session.back(lease))}>Вернуться к вводу</Button>}
    {state.phase === 'applied' && <p role="status" ref={result} tabIndex={-1}>Данные сохранены.</p>}
    {editing && state.mode !== 'create' && !current && !busy && <Button tone="secondary" onClick={() => run(() => { void session.rebase(lease); })}>Обновить основу</Button>}

    {current && <section className="receipt-progress-detail"><h3>{current.data.title}</h3>
      <p>Проверено {current.data.progress.checkedLines} из {current.data.progress.totalLines}. {current.data.progress.state === 'all_checked' ? 'Все строки проверены.' : 'Остальные строки ждут проверки.'}</p>
      <details><summary>Подготовка ведомости</summary><dl><dt>Сотрудник, ID</dt><dd>{current.data.preparedBy}</dd><dt>Дата</dt><dd>{date(current.data.preparedAt)}</dd><dt>Версия</dt><dd>{current.version}</dd><dt>Код ведомости</dt><dd>{current.data.id}</dd></dl></details>
      {!locked && <div className="receipt-progress-actions"><Button tone="secondary" disabled={busy} onClick={() => run(() => { void session.open(current.data.id, lease); })}>Обновить ведомость</Button>
        {session.canConfirm && current.data.capabilities.canConfirm && current.data.progress.pendingLines > 0 && <Button disabled={busy} onClick={() => run(() => session.beginConfirm(lease))}>Принять проверенные строки</Button>}</div>}
      {editing && state.mode === 'confirm' && <h3 ref={phaseHeading} tabIndex={-1}>Выберите целиком проверенные строки</h3>}
      <ul className="receipt-progress-lines">{current.data.lines.map(line => <li key={line.id}>
        <h4>{line.product.name}</h4><p>Ожидается: <Quantity value={line.expectedQuantity} total={line.expectedUnits}/> {unit(line)} · розница {money(line.retailPriceMinor)} за единицу</p>
        {line.actual === null ? <p className="receipt-progress-pending">Ожидает проверки. Фактическое количество не указано.</p> : <>
          <Facts value={line.actual}/><p>Получено: {date(line.actual.receivedAt)}</p>
          <details><summary>Первичная приёмка: автор и команда</summary><dl><dt>Сотрудник, ID</dt><dd>{line.actual.actorId}</dd><dt>Время записи</dt><dd>{date(line.actual.createdAt)}</dd><dt>Команда</dt><dd>{line.actual.commandId}</dd></dl></details>
          {line.actual.correction && <div className="receipt-progress-correction"><strong>Факт исправлен</strong><p>{line.actual.correction.reason.label}{line.actual.correction.reason.comment && ': ' + line.actual.correction.reason.comment}</p>
            <p>Автор, ID: {line.actual.correction.actorId} · {date(line.actual.correction.createdAt)}</p></div>}
          {!locked && session.canCorrect && current.data.capabilities.canCorrect && <Button tone="secondary" disabled={busy} onClick={() => run(() => { void session.beginCorrect(line.id, lease); })}>Исправить факт: {line.product.name}</Button>}
        </>}
        {editing && state.mode === 'confirm' && line.status === 'pending' && <>
          <Checkbox size="xl" checked={state.selectedLineIds.includes(line.id)} disabled={busy} onUpdate={selected => { if (live()) session.selectLine(line.id, selected, lease); }}>Строка проверена: {line.product.name}</Checkbox>
          {state.selectedLineIds.includes(line.id) && state.actualInputs[line.id] && <div className="receipt-progress-editor"><ActualFields prefix={'receipt-progress-' + line.id} unit={line.product.unit === 'sheet' ? 'sheet' : 'piece'}
            value={state.actualInputs[line.id]!} disabled={busy} errors={lineErrors(line.id)} reasons={state.options?.stockWriteOff ?? []}
            onChange={patch => { if (live()) session.editActual(line.id, patch, lease); }}/></div>}
        </>}
      </li>)}</ul>
      {!locked && !current.data.capabilities.canCorrect && current.data.capabilities.correctionUnavailableReason && <p>Исправление факта сейчас недоступно.</p>}
    </section>}

    {editing && state.mode === 'create' && <form onSubmit={event => { event.preventDefault(); run(() => session.prepare(lease)); }}>
      <h3 ref={phaseHeading} tabIndex={-1}>Подготовка ведомости</h3>
      <Field id="receipt-progress-name" label="Название ведомости" value={state.createInput.title} disabled={busy} maxLength={200} error={errors.form} onChange={value => { if (live()) session.editTitle(value, lease); }}/>
      <div className="receipt-progress-catalog"><Field id="receipt-progress-query" label="Название товара" value={state.query} disabled={busy} maxLength={200} onChange={value => { if (live()) session.query(value, lease); }}/>
        <Button tone="secondary" disabled={busy} onClick={() => { if (live()) void session.search(lease); }}>Найти товар</Button></div>
      {state.catalogSearched && !busy && !state.products.length && <p role="status">Товары не найдены. Уточните название.</p>}
      {state.products.length > 0 && <><Choice id="receipt-progress-product" label="Товар из каталога" value={state.selectedProductId} disabled={busy}
        options={[{ value: '', label: 'Выберите товар', disabled: true }, ...state.products.map(product => ({ value: product.id, label: product.name, disabled: product.unit === null }))]}
        onChange={id => { if (live()) session.selectProduct(id, lease); }}/><Button tone="secondary" disabled={busy || !state.selectedProductId || state.createInput.lines.length >= 50} onClick={() => { if (live()) session.addLine(lease); }}>Добавить строку</Button></>}
      {state.catalogMore && <Button tone="quiet" disabled={busy} onClick={() => { if (live()) void session.search(lease, true); }}>Следующие товары</Button>}
      <ol className="receipt-progress-lines">{state.createInput.lines.map(line => <li key={line.id}><h4>{line.name}</h4>
        <QuantityFields prefix={'receipt-progress-' + line.id} value={line} unit={line.unit} disabled={busy} errors={lineErrors(line.id)} onChange={patch => { if (live()) session.editCreateLine(line.id, patch, lease); }}/>
        {errors[line.id + '.quantity'] && <p className="receipt-progress-error">{errors[line.id + '.quantity']}</p>}
        <Field id={'receipt-progress-retail-' + line.id} label="Розничная цена за единицу, ₽" value={line.retail} inputMode="decimal" maxLength={32} disabled={busy} error={errors[line.id + '.retail']} onChange={retail => { if (live()) session.editCreateLine(line.id, { retail }, lease); }}/>
        <Button tone="quiet" disabled={busy} onClick={() => { if (live()) session.removeLine(line.id, lease); }}>Убрать {line.name}</Button></li>)}</ol>
      <div className="receipt-progress-actions"><Button type="submit" disabled={busy}>Проверить ведомость</Button><Button tone="quiet" disabled={busy} onClick={() => run(() => session.back(lease))}>Отменить подготовку</Button></div>
    </form>}
    {editing && state.mode === 'correct' && corrected && state.correctionInput && <form onSubmit={event => { event.preventDefault(); run(() => session.prepare(lease)); }}>
      <h3 ref={phaseHeading} tabIndex={-1}>Исправление факта: {corrected.product.name}</h3>
      {!state.correctionOptions?.canCorrect && <p role="status">Нужны актуальные данные и причины исправления. Обновите основу перед подтверждением.</p>}
      <ActualFields prefix="receipt-progress-correct" value={state.correctionInput} unit={corrected.product.unit === 'sheet' ? 'sheet' : 'piece'} disabled={busy} errors={errors}
        reasons={state.correctionOptions?.stockWriteOff ?? []} correctionReasons={state.correctionOptions?.recordCorrection ?? []} withDate={false}
        onChange={patch => { if (live()) session.editCorrection(patch, lease); }}/>
      <div className="receipt-progress-actions"><Button type="submit" disabled={busy || !state.correctionOptions?.canCorrect}>Проверить исправление</Button><Button tone="quiet" disabled={busy} onClick={() => run(() => session.back(lease))}>Отменить исправление</Button></div>
    </form>}
    {editing && state.mode === 'confirm' && <div className="receipt-progress-actions"><Button disabled={busy} onClick={() => run(() => session.prepare(lease))}>Проверить приёмку</Button><Button tone="quiet" disabled={busy} onClick={() => run(() => session.back(lease))}>Отменить ввод факта</Button></div>}
    {state.phase === 'confirming' && state.proposal && <section aria-label="Проверка перед подтверждением"><h3 ref={phaseHeading} tabIndex={-1}>Проверьте данные</h3>
      <Review proposal={state.proposal} names={names} reasons={(state.mode === 'correct' ? state.correctionOptions : state.options)?.stockWriteOff ?? []} correctionReasons={state.correctionOptions?.recordCorrection ?? []}/><div className="receipt-progress-actions"><Button disabled={busy} onClick={() => run(() => { void session.confirm(lease); })}>
        {state.mode === 'create' ? 'Создать ведомость' : state.mode === 'correct' ? 'Подтвердить исправление' : 'Подтвердить приёмку'}</Button><Button tone="quiet" disabled={busy} onClick={() => run(() => session.back(lease))}>Вернуться к вводу</Button></div></section>}
    {current && !locked && <section><div className="receipt-progress-actions"><Button tone="quiet" aria-disabled={busy} onClick={() => { if (!busy) run(() => { void session.history(lease); }, true); }}>История ведомости</Button>
      {state.history?.hasMore && <Button tone="quiet" aria-disabled={busy} onClick={() => { if (!busy) run(() => { void session.history(lease, true); }, true); }}>Следующая история</Button>}</div>
      {state.history && <><h3 ref={historyHeading} tabIndex={-1}>История ведомости</h3><ol className="receipt-progress-history">{state.history.events.map(event => <HistoryEvent key={event.version} event={event} lines={current.data.lines}/>)}</ol></>}
    </section>}
  </section>;
}
