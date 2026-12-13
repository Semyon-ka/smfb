import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { Button, Select } from '../components/controls.js';
import type { ReceiptSession } from './session.js';
import type { ReceiptData, ReceiptInput, QuantityFacts } from './client.js';
import './page.css';
import {ReceiptPhotos} from './photos-page.js';

const amount = (minor: string) => `${BigInt(minor) / 100n},${String(BigInt(minor) % 100n).padStart(2, '0')} ₽`;
const date = (value: string) => new Date(value).toLocaleString('ru-RU') + ' (местное время)';
const units = (value: ReceiptData['product']['unit']) => value === 'piece' ? 'шт.' : value === 'sheet' ? 'листов' : 'единица не задана';
const issue = (code: string) => ({ unknown: 'Ответ не получен. Приёмка могла сохраниться. Повторите ту же команду для проверки результата.',
  VALIDATION_ERROR: 'Сервер отклонил данные. Проверьте ввод и актуальные причины брака.', IDEMPOTENCY_MISMATCH: 'Код команды уже использован с другими данными. Не подтверждайте приёмку повторно без сверки.',
  invalid_response: 'Ответ не удалось прочитать. Повторите загрузку.', unavailable: 'Нет ответа сервера. Повторите загрузку после восстановления связи.',
  not_found: 'Приёмка не найдена.', invalid_id: 'Укажите полный код приёмки.' }[code] ?? 'Не удалось выполнить действие. Проверьте данные.');

function ReceiptFacts({ data }: { data: ReceiptData }) {
  const packs = typeof data.quantity.packs === 'number' ? data.quantity.packs : null;
  const unitsPerPack = typeof data.quantity.unitsPerPack === 'number' ? data.quantity.unitsPerPack : null;
  return <dl className="receipt-facts">
    <div><dt>Товар</dt><dd>{data.product.name}</dd></div><div><dt>Получено</dt><dd>{data.receivedUnits} {units(data.product.unit)}{data.quantity.estimate === true ? ' (оценка)' : ''}</dd></div>
    {packs !== null && unitsPerPack !== null && <div><dt>Пачки × количество в пачке</dt><dd>{packs} × {unitsPerPack} {units(data.product.unit)}</dd></div>}
    <div><dt>Годное</dt><dd>{data.goodUnits}</dd></div><div><dt>Брак</dt><dd>{data.defectUnits}</dd></div>
    <div><dt>Розничная цена за единицу</dt><dd>{amount(data.retailPriceMinor)}</dd></div>
    {Object.hasOwn(data, 'purchasePriceMinor') && <div><dt>Закупочная цена за единицу</dt><dd>{data.purchasePriceMinor === null ? 'Неизвестна' : amount(data.purchasePriceMinor!)}</dd></div>}
    <div><dt>Получено в точке</dt><dd>{date(data.receivedAt)}</dd></div>
    {data.defectReason && <div><dt>Причина брака</dt><dd>{data.defectReason.label}{data.defectReason.comment ? ': ' + data.defectReason.comment : ''}</dd></div>}
    <div><dt>Код приёмки</dt><dd>{data.id}</dd></div><div><dt>Автор, ID</dt><dd>{data.actorId}</dd></div>
  </dl>;
}
function QuantitySummary({facts}:{facts:QuantityFacts}) {return <p>Получено {facts.receivedUnits}{facts.quantity.estimate===true?' (оценка)':''}; годное {facts.goodUnits}; брак {facts.defectUnits}.
  {typeof facts.quantity.packs==='number' && <> Пачки: {facts.quantity.packs} × {String(facts.quantity.unitsPerPack)}.</>}
  {facts.defectReason && <> Причина брака: {facts.defectReason.label}{facts.defectReason.comment?': '+facts.defectReason.comment:''}.</>}</p>;}

// Only the facade and THIS render's lease. No mount IO or lifecycle permissions.
export function ReceiptPage({ session }: { session: ReceiptSession['actions'] }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  const heading = useRef<HTMLHeadingElement>(null), transition = useRef<HTMLElement | null>(null);
  const historyHeading=useRef<HTMLHeadingElement>(null),historyIssue=useRef<HTMLParagraphElement>(null),historyFocus=useRef<HTMLElement|null>(null);
  useLayoutEffect(()=>{
    const source=historyFocus.current;if(!source)return;
    if(session.lease!==lease){historyFocus.current=null;return;}
    if(state.busy!=='history'){
      historyFocus.current=null;
      if(document.activeElement===source||document.activeElement===document.body)(state.issue?historyIssue.current:historyHeading.current)?.focus();
      return;
    }
    const cancel=(event:Event)=>{if(event.target!==source&&!source.contains(event.target as Node))historyFocus.current=null;};
    document.addEventListener('pointerdown',cancel,true);document.addEventListener('focusin',cancel,true);
    return()=>{document.removeEventListener('pointerdown',cancel,true);document.removeEventListener('focusin',cancel,true);};
  });
  useLayoutEffect(() => {
    const source = transition.current; transition.current = null;
    if (source && session.lease === lease && (document.activeElement === source || document.activeElement === document.body)) heading.current?.focus();
  });
  if (!lease || ['inactive', 'denied', 'disposed'].includes(state.phase)) return <p role="status">Доступ к приёмке не подтверждён.</p>;
  const busy = !!state.busy || state.phase === 'saving',photoLocked=state.photos?.adding||['hashing','confirming','saving','unknown'].includes(state.photos?.phase);
  const live = () => session.lease === lease && session.snapshot === state;
  const run = (action: () => void) => { if (live()) { transition.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; action(); } };
  const edit = (key: keyof ReceiptInput, value: string) => { if (live() && state.input) session.edit({ ...state.input, [key]: value }, lease); };
  const input = state.input, errors = state.errors;
  const field = (key: keyof ReceiptInput, label: string, extra: { maxLength?: number; type?: string; inputMode?: 'text' | 'numeric' | 'decimal' } = {}) => <div className="receipt-field">
    <label htmlFor={'receipt-' + key}>{label}</label><input id={'receipt-' + key} value={input?.[key] ?? ''} disabled={busy} {...extra}
      aria-invalid={!!errors[key]} aria-describedby={errors[key] ? 'receipt-error-' + key : undefined} onChange={e => edit(key, e.currentTarget.value)}/>
    {errors[key] && <span className="receipt-error" id={'receipt-error-' + key}>{errors[key]}</span>}
  </div>;
  const choice = (key: keyof ReceiptInput, label: string, options: { value: string; label: string; disabled?: boolean }[]) => <div className="receipt-field">
    <label htmlFor={'receipt-' + key}>{label}</label><Select id={'receipt-' + key} value={input?.[key] ?? ''} disabled={busy} invalid={!!errors[key]}
      aria-describedby={errors[key] ? 'receipt-error-' + key : undefined} options={options} onChange={value => edit(key, value)}/>
    {errors[key] && <span className="receipt-error" id={'receipt-error-' + key}>{errors[key]}</span>}
  </div>;
  const actions = (children: ReactNode) => <div className="receipt-actions">{children}</div>;
  const editor = state.phase === 'editing',correction=state.mode==='correction';
  return <section className="receipt-page" aria-label="Приёмка товара">
    <h2 tabIndex={-1} ref={heading}>Приёмка товара</h2>
    {!session.canWrite && <p>Новая приёмка недоступна: нужны права на приёмку и изменение розницы.</p>}
    {state.issue && <p ref={historyIssue} tabIndex={-1} className="receipt-error" role="alert">{issue(state.issue)}</p>}
    {state.busy && <p role="status">{({ options: 'Загружаем причины…', catalog: 'Ищем товар…', read: 'Загружаем приёмку…', history: 'Загружаем историю…' })[state.busy]}</p>}
    {state.phase === 'closed' && <>
      {session.canWrite && <Button onClick={() => run(() => { void session.openNew(lease); })}>Принять товар</Button>}
      <form className="receipt-lookup" onSubmit={e => { e.preventDefault(); if (live()) void session.read(lease); }}>
        <label htmlFor="receipt-lookup">Код сохранённой приёмки</label><input id="receipt-lookup" value={state.lookup} maxLength={36} disabled={busy}
          onChange={e => { if (live()) session.lookup(e.currentTarget.value, lease); }}/><Button tone="secondary" type="submit" disabled={busy}>Открыть приёмку</Button>
      </form>
    </>}
    {editor && input && <form noValidate onSubmit={e => { e.preventDefault(); run(() => session.prepare(lease)); }}>
      {!!Object.keys(errors).length && <div role="alert" className="receipt-errors"><p>Проверьте выделенные поля.</p>{errors.quantity && <p>{errors.quantity}</p>}{errors.form && <p>{errors.form}</p>}</div>}
      {correction && <><h3>Исправить количество</h3><p>{state.current?.data.product.name??'Загрузите приёмку'} · цены, товар и дата не меняются.</p>
        {state.correction?.blockedReason==='subsequent-stock-activity' && <p role="alert">После приёмки были другие складские действия. Такое исправление пока недоступно.</p>}
        {!state.correction?.configured && <p>Загрузите актуальные настройки причин исправления.</p>}
        <Button tone="secondary" disabled={busy} onClick={()=>{if(live())void session.reloadCorrection(lease);}}>Загрузить актуальную основу исправления</Button></>}
      {!correction && <fieldset disabled={busy}><legend>Товар</legend>
        {choice('productMode', 'Позиция', [{ value: 'existing', label: 'Из каталога' }, { value: 'new', label: 'Новый товар' }])}
        {input.productMode === 'existing' ? <>
          <div className="receipt-field"><label htmlFor="receipt-query">Название товара</label><input id="receipt-query" value={state.query} maxLength={200} disabled={busy}
            onChange={e => { if (live()) session.query(e.currentTarget.value, lease); }}/></div>
          {actions(<><Button tone="secondary" disabled={busy} onClick={() => { if (live()) void session.search(false, lease); }}>Найти товар</Button>
            {state.hasMore && <Button tone="quiet" disabled={busy} onClick={() => { if (live()) void session.search(true, lease); }}>Следующие товары</Button>}</>)}
          {choice('productId', 'Товар из результатов поиска', [{ value: '', label: 'Выберите товар' }, ...state.products.map(p => ({ value: p.id,
            label: p.name + ' · ' + (p.unit === null ? 'Без количественного учёта — приёмка недоступна' : units(p.unit)), disabled: p.unit === null }))])}
          {!state.products.length && !busy && <p className="secondary">Выполните поиск. Если товара нет в каталоге, выберите «Новый товар».</p>}
        </> : <div className="receipt-grid">{field('name', 'Название', { maxLength: 200 })}
          {choice('unit', 'Единица учёта', [{ value: '', label: 'Выберите единицу' }, { value: 'piece', label: 'Штуки' }, { value: 'sheet', label: 'Листы' }, { value: 'untracked', label: 'Без количественного учёта — приёмка недоступна', disabled: true }])}
          {field('description', 'Описание, необязательно', { maxLength: 2000 })}{field('category', 'Категория, необязательно', { maxLength: 120 })}</div>}
      </fieldset>}
      <fieldset disabled={busy}><legend>Фактическое получение</legend>
        <div className="receipt-grid">{!correction && field('receivedAt', 'Дата и время получения', { type: 'datetime-local' })}
          {choice('quantityMode', 'Как посчитали', [{ value: 'units', label: 'В единицах' }, { value: 'packs', label: 'Пачки × количество в пачке' }])}
          {input.quantityMode === 'units' ? field('units', 'Всего получено', { inputMode: 'numeric', maxLength: 10 }) : <>
            {field('packs', 'Пачек', { inputMode: 'numeric', maxLength: 10 })}{field('unitsPerPack', 'Единиц в пачке', { inputMode: 'numeric', maxLength: 10 })}
            {choice('estimate', 'Количество в пачке', [{ value: '', label: 'Выберите точность' }, { value: 'false', label: 'Точное' }, { value: 'true', label: 'Оценка' }])}</>}
          {field('good', 'Годное', { inputMode: 'numeric', maxLength: 10 })}{field('defect', 'Брак', { inputMode: 'numeric', maxLength: 10 })}
        </div>
        {Number(input.defect) > 0 && <>
          {choice('reason', 'Причина брака', [{ value: '', label: 'Выберите причину' }, ...(state.options?.stockWriteOff.map(r => ({ value: r.code, label: r.label })) ?? [])])}
          {field('comment', state.options?.stockWriteOff.find(r => r.code === input.reason)?.requiresComment ? 'Комментарий к браку' : 'Комментарий к браку, необязательно', { maxLength: 1000 })}
          {!state.options?.configured && <p>Причины брака не настроены. Приёмка с браком недоступна.</p>}
          <Button tone="quiet" disabled={busy} onClick={() => { if (live()) void (correction?session.reloadCorrection(lease):session.options(lease)); }}>Обновить причины</Button>
        </>}
      </fieldset>
      {correction && <fieldset disabled={busy}><legend>Причина исправления</legend>
        {choice('correctionReason','Причина исправления',[{value:'',label:'Выберите причину'},...(state.correction?.recordCorrection.map(r=>({value:r.code,label:r.label}))??[])])}
        {field('correctionComment',state.correction?.recordCorrection.find(r=>r.code===input.correctionReason)?.requiresComment?'Комментарий к исправлению':'Комментарий к исправлению, необязательно',{maxLength:1000})}
      </fieldset>}
      {!correction && <fieldset disabled={busy}><legend>Цены за единицу</legend><div className="receipt-grid">
        {field('retail', 'Розничная цена, ₽', { inputMode: 'decimal', maxLength: 21 })}
        {session.canPurchase && <>{field('purchase', 'Закупочная цена, ₽, необязательно', { inputMode: 'decimal', maxLength: 21 })}<p className="secondary">Пустая закупочная цена означает «неизвестна», не 0.</p></>}
      </div></fieldset>}
      {actions(<><Button type="submit" disabled={busy||correction&&!state.correction?.canCorrect}>{correction?'Проверить исправление':'Проверить приёмку'}</Button><Button tone="quiet" disabled={busy} onClick={() => run(() => session.close(lease))}>Закрыть без подтверждения</Button></>)}
    </form>}
    {['confirming', 'saving', 'unknown', 'rejected'].includes(state.phase) && state.proposal && input && <>
      <h3>{correction?'Проверьте исправление':'Проверьте перед приёмкой'}</h3>
      {correction && state.correction && <section aria-label="До исправления"><h4>Было · версия приёмки {state.correction.data.receiptVersion}, склада {state.correction.version}</h4><QuantitySummary facts={state.correction.data}/><h4>Станет</h4></section>}
      <dl className="receipt-facts">
        <div><dt>Товар</dt><dd>{correction?input.name:input.productMode === 'new' ? input.name : state.products.find(p => p.id === input.productId)?.name ?? input.productId}</dd></div>
        <div><dt>Всего получено</dt><dd>{input.quantityMode === 'units' ? input.units : input.packs + ' × ' + input.unitsPerPack + (input.estimate === 'true' ? ' (оценка)' : '')}</dd></div>
        <div><dt>Годное / брак</dt><dd>{input.good} / {input.defect}</dd></div>{!correction && <div><dt>Розничная цена за единицу</dt><dd>{amount(state.proposal.command.payload.retailPriceMinor as string)}</dd></div>}
        {!correction && session.canPurchase && <div><dt>Закупочная цена за единицу</dt><dd>{input.purchase === '' ? 'Неизвестна' : amount(state.proposal.command.payload.purchasePriceMinor as string)}</dd></div>}
        {!correction && <div><dt>Получено в точке</dt><dd>{date(state.proposal.command.payload.receivedAt as string)}</dd></div>}
        {Number(input.defect) > 0 && <div><dt>Причина брака</dt><dd>{state.options?.stockWriteOff.find(r => r.code === input.reason)?.label ?? input.reason}{input.comment ? ': ' + input.comment : ''}</dd></div>}
        {correction && <div><dt>Причина исправления</dt><dd>{state.correction?.recordCorrection.find(r=>r.code===input.correctionReason)?.label??input.correctionReason}{input.correctionComment?': '+input.correctionComment:''}</dd></div>}
      </dl>
      {state.phase === 'saving' && <p role="status">Подтверждаем приёмку…</p>}
      {actions(<>
        {state.phase === 'confirming' && <Button onClick={() => run(() => { void session.confirm(lease); })}>{correction?'Подтвердить исправление':'Подтвердить приёмку'}</Button>}
        {state.phase === 'unknown' && <Button onClick={() => run(() => { void session.retry(lease); })}>Повторить ту же команду</Button>}
        {['confirming', 'rejected'].includes(state.phase) && <Button tone="quiet" onClick={() => run(() => session.back(lease))}>Вернуться к данным</Button>}
        {correction && state.phase==='rejected' && <Button tone="secondary" onClick={()=>run(()=>{void session.reloadCorrection(lease);})}>Загрузить актуальную основу исправления</Button>}
      </>)}
    </>}
    {['applied', 'conflict'].includes(state.phase) && <>
      {state.current ? <><h3>{state.phase === 'conflict' ? 'Документ уже изменён — сверьте приёмку' : 'Приёмка сохранена'}</h3><ReceiptFacts data={state.current.data}/>
        <p className="secondary">Показан сохранённый факт приёмки, не текущий свободный остаток.</p></> : <p>Обновите приёмку после проверки доступа.</p>}
      {actions(<><Button tone="secondary" disabled={busy} onClick={() => { if (live()) void session.read(lease); }}>Обновить приёмку</Button>
        <Button tone="quiet" aria-disabled={busy || !state.current} onClick={e => { if (live()&&!busy&&state.current){historyFocus.current=e.currentTarget;void session.history(lease);} }}>Показать историю</Button>
        {session.canCorrect && <Button disabled={busy||photoLocked||!state.current} onClick={()=>run(()=>{void session.correct(lease);})}>{state.phase==='conflict'?'Загрузить новую основу исправления':'Исправить количество'}</Button>}
        {session.canWrite && state.phase === 'applied' && <Button disabled={busy||photoLocked} onClick={() => run(() => { void session.openNew(lease); })}>Принять другой товар</Button>}
        <Button tone="quiet" disabled={busy||photoLocked} onClick={() => run(() => session.close(lease))}>Закрыть</Button></>)}
      {!!state.history.length && <section aria-label="История приёмки"><h3 ref={historyHeading} tabIndex={-1}>История приёмки</h3><ol className="receipt-history">{state.history.map(event => <li key={event.commandId}>
        <strong>{event.action==='corrected'?'Количество исправлено':'Приёмка подтверждена'} · версия приёмки {event.version}, склада {event.lotVersion??1}</strong><p>{date(event.occurredAt)} · автор действия {event.actorId}</p>
        {event.old && event.new && <><h4>Было</h4><QuantitySummary facts={event.old}/><h4>Стало</h4><QuantitySummary facts={event.new}/><p>Причина исправления: {event.correctionReason?.label}{event.correctionReason?.comment?': '+event.correctionReason.comment:''}</p></>}
        <ReceiptFacts data={event.data}/>
      </li>)}</ol>{state.historyMore && <Button tone="secondary" aria-disabled={busy} onClick={e=>{if(live()&&!busy){historyFocus.current=e.currentTarget;void session.history(lease,true);}}}>Следующие записи истории</Button>}</section>}
      {state.phase==='applied'&&<ReceiptPhotos session={session} state={state} lease={lease}/>}
    </>}
  </section>;
}
