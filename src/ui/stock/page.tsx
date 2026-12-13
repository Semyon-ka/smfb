import { useLayoutEffect, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import { rubles } from '../lot-prices/client.js';
import type { StockReadSession } from './session.js';
import { WriteoffButton, WriteoffPage } from './writeoff-page.js';
import { CountButton, CountPage } from './count-page.js';
import { OpeningPage } from './opening-page.js';

const noSubscription = () => () => {};
const noOpening = () => null;
export function StockReadPage({ session }: { session: StockReadSession['actions'] }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  useLayoutEffect(() => { if (lease) session.refresh(lease); }, [session, lease]);
  const opening = session.opening;
  const openingState = useSyncExternalStore(opening?.subscribe ?? noSubscription, () => opening?.snapshot ?? null, noOpening);
  const openingBlocked = !!openingState && !['inactive','ready','applied'].includes(openingState.phase);
  if (!lease || state.phase !== 'ready') return null;
  const run = (action: () => void) => { if (session.lease === lease && session.snapshot === state) action(); };
  return <section aria-labelledby="stock-balances-heading">
    <h2 id="stock-balances-heading" tabIndex={-1}>Остатки</h2>
    {session.writeoff && <WriteoffPage session={session.writeoff}/>}
    {session.count && <CountPage session={session.count}/>}
    {session.opening && <OpeningPage session={session.opening} selected={state.selected}/>}
    <p>Учётные остатки. Фактическое количество подтверждается пересчётом.</p>
    <form onSubmit={event => { event.preventDefault(); run(() => { void session.search(lease); }); }}>
      <label htmlFor="stock-balance-query">Название товара</label>
      <input id="stock-balance-query" value={state.query} maxLength={200} disabled={state.busy} onChange={event => run(() => session.query(event.target.value, lease))}/>
      <Button type="submit" disabled={state.busy}>Найти</Button>
    </form>
    {state.busy && <p role="status">Загрузка…</p>}
    {state.issue && <p role="alert">Не удалось получить данные. Повторите поиск.</p>}
    {state.searched && !state.products.length && <p>Товары не найдены.</p>}
    {state.products.length > 0 && <><label htmlFor="stock-balance-product">Товар</label><Select id="stock-balance-product" value={state.selected?.id ?? ''} disabled={state.busy} options={[{ value: '', label: 'Выберите товар', disabled: true }, ...state.products.map(product => ({ value: product.id, label: product.name }))]} onChange={id => run(() => { void session.select(id, lease); })}/></>}
    {state.more && <Button disabled={state.busy} onClick={() => run(() => { void session.search(lease, true); })}>Следующие товары</Button>}
    {state.page?.quantityStatus === 'untracked' && <p>Количество не учитывается.</p>}
    {state.page?.quantityStatus === 'awaiting_opening' && <p>Ожидает первичной ревизии</p>}
    {state.page?.quantityStatus === 'ledger' && <>{!state.page.lots.length ? <p>{state.page.openingConfirmedZero ? 'В первичной ревизии подтверждено 0' : 'Партии не найдены.'}</p> : <table><caption>Партии текущего места</caption><thead><tr><th>Партия</th><th>Основание исходного количества</th><th>Свободно</th><th>В сборке</th><th>Резерв</th><th>В пути</th><th>Цена продажи</th><th>Закупка</th>{(session.writeoff || session.count) && <th>Действие</th>}</tr></thead><tbody>{state.page.lots.map(lot => <tr key={lot.id}><td>{lot.id} · {lot.receivedAt}</td><td>{lot.quantityBasis === 'counted' ? 'Подсчитано' : 'Оценено'}</td><td>{lot.balances.free}</td><td>{lot.balances.assembly}</td><td>{lot.balances.reserved}</td><td>{lot.balances.transit}</td><td>{rubles(lot.retailPriceMinor)}</td><td>{!Object.hasOwn(lot, 'purchasePriceMinor') ? 'Нет доступа' : lot.purchasePriceMinor === null ? 'Неизвестна' : rubles(lot.purchasePriceMinor!)}</td>{(session.writeoff || session.count) && <td>{session.writeoff && <WriteoffButton session={session.writeoff} lotId={lot.id} disabled={state.busy || lot.balances.free === 0 || openingBlocked}/>} {session.count && <CountButton session={session.count} lotId={lot.id} disabled={state.busy || openingBlocked}/>}</td>}</tr>)}</tbody></table>}{state.page.hasMore && <Button disabled={state.busy} onClick={() => run(() => { void session.next(lease); })}>Следующие партии</Button>}</>}
  </section>;
}
