import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import { rubles } from './client.js';
import type { PriceEvent } from './client.js';
import type { LotPriceSession } from './session.js';
import './page.css';

const date = (value: string) => new Date(value).toLocaleString('ru-RU', { timeZone: 'UTC' }) + ' UTC';
function History({ title, events }: { title: string; events: readonly PriceEvent[] }) {
  return <section><h4>{title}</h4><ol>{events.map(event => <li key={event.sequence}>
    <strong>{event.sequence === 0 ? 'При поступлении' : `${rubles(event.oldPriceMinor)} →`} {rubles(event.newPriceMinor)}</strong>
    <span>{date(event.occurredAt)}</span><details><summary>Автор и запись</summary>
      <dl><dt>Сотрудник</dt><dd>{event.actorId}</dd><dt>Версия партии</dt><dd>{event.version}</dd><dt>Команда</dt><dd>{event.commandId}</dd></dl>
    </details></li>)}</ol></section>;
}
export function LotPricesPage({ session }: { session: LotPriceSession['actions'] }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const historyFocus = useRef<{ lease: Readonly<object>; element: Element | null } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null), phaseHeading = useRef<HTMLHeadingElement>(null), result = useRef<HTMLParagraphElement>(null);
  const transition = useRef<{ lease: Readonly<object>; source: HTMLElement; focused: HTMLElement | null } | null>(null);
  useLayoutEffect(() => {
    const intent = transition.current;
    if (!intent) return;
    if (session.lease !== intent.lease) { transition.current = null; return; }
    const active = document.activeElement;
    if (active !== intent.source && active !== document.body && active !== intent.focused) { transition.current = null; return; }
    if (!intent.source.isConnected || active === document.body || active === intent.focused) {
      const target = phaseHeading.current ?? result.current ?? heading.current;
      target?.focus(); intent.focused = target;
    }
    if (state.busy !== 'write') { transition.current = null; return; }
    const cancel = (event: Event) => {
      if (event.target instanceof Node && !intent.source.contains(event.target) && !intent.focused?.contains(event.target)) transition.current = null;
    };
    document.addEventListener('pointerdown', cancel, true); document.addEventListener('focusin', cancel, true);
    return () => { document.removeEventListener('pointerdown', cancel, true); document.removeEventListener('focusin', cancel, true); };
  });
  useEffect(() => {
    const target = historyFocus.current;
    if (!target || state.busy) return;
    historyFocus.current = null;
    if (session.lease === target.lease && state.history && document.activeElement === target.element) historyHeading.current?.focus();
  }, [state.history, state.busy, session]);
  if (!lease || ['inactive', 'disposed'].includes(state.phase)) return null;
  const run = (action: () => void) => {
    if (session.lease !== lease || session.snapshot !== state) return;
    if (document.activeElement instanceof HTMLElement) transition.current = { lease, source: document.activeElement, focused: null };
    action();
  };
  const locked = ['editing', 'confirming', 'saving', 'unknown'].includes(state.phase), busy = state.busy !== null;
  const p = state.proposal, current = state.current, displayedPrice = current ?? state.receipt;
  const next = p ? p.command.payload[p.field === 'retail' ? 'retailPriceMinor' : 'purchasePriceMinor'] as string | null : null;
  const before = p ? p.field === 'retail' ? p.base.data.retailPriceMinor : p.base.data.purchasePriceMinor! : null;
  const below = p && session.canPurchaseRead && (p.field === 'retail' ? p.base.data.purchasePriceMinor !== null && BigInt(next!) < BigInt(p.base.data.purchasePriceMinor!) : next !== null && BigInt(p.base.data.retailPriceMinor) < BigInt(next));
  const issue = state.issue === 'invalid_money' ? 'Укажите сумму в рублях, не более двух знаков после запятой.' : state.issue === 'not_found' ? 'Партия не найдена.' :
    state.issue === 'rejected' ? 'Изменение отклонено. Обновите цены и подготовьте изменение заново.' : state.issue === 'unknown' ? null : state.issue ? 'Не удалось получить данные. Повторите действие.' : null;
  async function history(next = false) {
    if (busy) return;
    if (lease) historyFocus.current = { lease, element: document.activeElement };
    await session.history(lease, next);
  }
  return <section className="lot-prices-page" aria-labelledby="lot-prices-title">
    <h2 id="lot-prices-title" ref={heading} tabIndex={-1}>Цены партий</h2>
    {!session.canRetail && !session.canPurchaseWrite && <p>Доступен только просмотр цен.</p>}
    <form className="lot-price-search" onSubmit={event => { event.preventDefault(); if (!locked && !busy) void session.search(lease); }}>
      <label htmlFor="lot-price-query">Название товара</label><div className="lot-price-actions">
        <input id="lot-price-query" value={state.query} maxLength={200} disabled={locked || busy} onChange={event => session.query(event.target.value, lease)}/>
        <Button type="submit" disabled={locked || busy}>Найти партии</Button>
      </div>
      {state.lots.length > 0 && <><label htmlFor="lot-price-choice">Партия</label><Select id="lot-price-choice" value={state.selected?.id ?? ''}
        disabled={locked || busy} options={[{ value: '', label: 'Выберите партию', disabled: true }, ...state.lots.map(lot => ({ value: lot.id,
          label: `${lot.name} · ${date(lot.receivedAt)} · ${lot.id.slice(0, 8)}` }))]} onChange={id => session.select(id, lease)}/></>}
      {state.more && <Button tone="quiet" disabled={locked || busy} onClick={() => void session.search(lease, true)}>Следующие партии</Button>}
      {state.searched && !state.lots.length && !busy && <p role="status">Партии не найдены. Измените название товара.</p>}
    </form>
    {state.selected && <div className="lot-price-selected"><h3>{state.selected.name}</h3><p>Поступление: {date(state.selected.receivedAt)} · {state.selected.unit === 'sheet' ? 'за лист' : 'за штуку'}</p>
      <details><summary>Номер партии</summary><p>{state.selected.id}</p></details>
      <Button tone="secondary" disabled={busy || ['confirming', 'saving', 'unknown'].includes(state.phase)} onClick={() => void session.read(lease)}>
        {state.phase === 'editing' && !current ? 'Обновить основу изменения' : 'Обновить цены'}</Button>
    </div>}
    {busy && <p role="status" ref={state.busy === 'write' ? result : undefined} tabIndex={-1}>{state.busy === 'write' ? 'Сохраняем изменение…' : 'Загружаем данные…'}</p>}
    {issue && <p role="alert" ref={state.phase === 'rejected' ? result : undefined} tabIndex={-1}>{issue}</p>}
    {state.phase === 'unknown' && <div role="alert"><p ref={result} tabIndex={-1}>Результат неизвестен. Не создавайте новое изменение. Повторите ту же команду для проверки результата.</p>
      <Button disabled={busy} onClick={() => run(() => { void session.retry(lease); })}>Проверить результат</Button></div>}
    {state.phase === 'conflict' && <p role="alert" ref={result} tabIndex={-1}>Партия изменилась. Обновите цены, затем подготовьте и подтвердите изменение заново.</p>}
    {state.phase === 'applied' && <p role="status" ref={result} tabIndex={-1}>Изменение сохранено. Перед следующей правкой обновите цены.</p>}
    {displayedPrice && <div className="lot-price-values">{state.receipt && <h3>Цены в квитанции</h3>}<dl><dt>Розничная цена</dt><dd>{rubles(displayedPrice.data.retailPriceMinor)}</dd>
      {session.canPurchaseRead && <><dt>Закупочная цена</dt><dd>{rubles(displayedPrice.data.purchasePriceMinor!)}</dd></>}
      <dt>Версия партии</dt><dd>{displayedPrice.version}</dd></dl>
      {session.canPurchaseRead && displayedPrice.data.purchaseComparison === 'below' && <p role="status">Розничная цена ниже закупочной.</p>}
      {state.phase === 'ready' && <div className="lot-price-actions">
        {session.canRetail && <Button disabled={busy} onClick={() => run(() => session.edit('retail', lease))}>Изменить розницу</Button>}
        {session.canPurchaseWrite && <Button tone="secondary" disabled={busy} onClick={() => run(() => session.edit('purchase', lease))}>Указать закупку</Button>}
      </div>}
    </div>}
    {state.phase === 'editing' && <form className="lot-price-edit" onSubmit={event => { event.preventDefault(); run(() => session.prepare(lease)); }}>
      <h3 ref={phaseHeading} tabIndex={-1}>{state.field === 'retail' ? 'Изменение розницы' : 'Уточнение закупки'}</h3>
      {state.field === 'purchase' && <><label htmlFor="lot-price-known">Закупочная цена</label><Select id="lot-price-known" value={state.unknown ? 'unknown' : 'known'}
        options={[{ value: 'known', label: 'Известна' }, { value: 'unknown', label: 'Неизвестна' }]} onChange={value => session.input(state.input, value === 'unknown', lease)}/></>}
      {!state.unknown && <><label htmlFor="lot-price-value">Цена, ₽</label><input id="lot-price-value" inputMode="decimal" value={state.input} maxLength={32}
        aria-invalid={state.issue === 'invalid_money'} aria-describedby={state.issue === 'invalid_money' ? 'lot-price-money-error' : undefined}
        onChange={event => session.input(event.target.value, false, lease)}/></>}
      {state.issue === 'invalid_money' && <p id="lot-price-money-error">Укажите полную сумму, например 300,50.</p>}
      {!current && <p role="status">Нужна свежая основа. Введённая сумма сохранена; обновите основу изменения.</p>}
      <div className="lot-price-actions"><Button type="submit" disabled={!current || busy}>Проверить изменение</Button><Button tone="quiet" onClick={() => run(() => session.back(lease))}>Отменить изменение</Button></div>
    </form>}
    {state.phase === 'confirming' && p && <section className="lot-price-review" aria-label="Проверка изменения цены"><h3 ref={phaseHeading} tabIndex={-1}>{p.field === 'retail' ? 'Розничная цена' : 'Закупочная цена'}</h3>
      <p>Было: {rubles(before)} → Станет: {rubles(next)}</p>
      {below && <p role="status">Розничная цена ниже закупочной.</p>}
      <div className="lot-price-actions"><Button onClick={() => run(() => { void session.confirm(lease); })}>Подтвердить изменение</Button><Button tone="quiet" onClick={() => run(() => session.back(lease))}>Вернуться к вводу</Button></div>
    </section>}
    {state.phase === 'rejected' && <Button tone="secondary" onClick={() => run(() => session.back(lease))}>Вернуться к ценам</Button>}
    {displayedPrice && !locked && <section><div className="lot-price-actions"><Button tone="quiet" aria-disabled={busy} onClick={() => void history()}>История цен</Button>
      {state.history?.hasMore && <Button tone="quiet" aria-disabled={busy} onClick={() => void history(true)}>Следующая история</Button>}</div>
      {state.history && <div className="lot-price-history"><h3 ref={historyHeading} tabIndex={-1}>История цен</h3>
        <History title="Розница" events={state.history.retail}/>{session.canPurchaseRead && state.history.purchase && <History title="Закупка" events={state.history.purchase}/>}</div>}
    </section>}
  </section>;
}
