import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import type { StockPrivateLotSession } from './private-discovery-session.js';
import type { StockPrivateHoldSession } from './private-session.js';
import type { PrivateLot, PrivateLots } from './private-discovery-reader.js';
import type { StockPrivateHoldCommandSession, StockPrivateHoldCommandState } from './private-command-session.js';
import { PrivateHoldForm } from './private-form.js';
import './private.css';

type Lots = StockPrivateLotSession['actions'];
type Holds = StockPrivateHoldSession['actions'];
type Commands = StockPrivateHoldCommandSession['actions'];
type Props = { lots: Lots; holds: Holds; commands?: Commands | null; active?: boolean };
type Choice = Readonly<{ lots: Lots; holds: Holds; lotsLease: object; holdsLease: object; page: PrivateLots; lot: PrivateLot }>;
const unit = (lot: PrivateLot) => lot.unit === 'piece' ? 'шт.' : 'лист.';
const time = (value: string) => `${new Date(value).toLocaleString('ru-RU', { timeZone: 'UTC' })} UTC`;
const errorText = (code: string | null) => code === 'not_found' ? 'Партия не найдена. Найдите её заново.' :
  code === 'invalid_response' ? 'Ответ не удалось прочитать. Повторите загрузку.' :
  code === 'invalid_query' ? 'Проверьте название для поиска.' : 'Нет ответа сервера. Повторите при восстановлении связи.';

// Optional command facade changes presentation only; Workspace retains lifecycle/authority.
export function PrivateStockView(props: Props) {
  return props.commands ? <PrivateStockCommandView {...props} commands={props.commands}/> : <PrivateStockReadView {...props}/>;
}
function PrivateStockCommandView(props: Props & { commands: Commands }) {
  const commandState = useSyncExternalStore(props.commands.subscribe, () => props.commands.snapshot, () => props.commands.snapshot);
  return <PrivateStockReadView {...props} commandState={commandState}/>;
}
// Query/choice are not commands; every read is explicit and uses the captured lease.
function PrivateStockReadView({ lots, holds, commands = null, commandState = null, active = true }: Props & { commandState?: StockPrivateHoldCommandState | null }) {
  const state = useSyncExternalStore(lots.subscribe, () => lots.snapshot, () => lots.snapshot);
  const read = useSyncExternalStore(holds.subscribe, () => holds.snapshot, () => holds.snapshot);
  const lotsLease = lots.lease, holdsLease = holds.lease, commandLease = commands?.lease ?? null;
  const [choice, setChoice] = useState<Choice | null>(null);
  const bindings = useRef({ lots, holds, commands, active }); bindings.current = { lots, holds, commands, active };
  const turn = useRef(0), root = useRef<HTMLElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null), stockButton = useRef<HTMLButtonElement>(null), historyButton = useRef<HTMLButtonElement>(null);
  const focus = useRef<{ source: HTMLElement; owner: Lots; lease: object; target: 'search' | 'stock' | 'history' } | null>(null);
  const beginFocus = (target: 'search' | 'stock' | 'history') => {
    const source = document.activeElement;
    if (lotsLease && source instanceof HTMLElement && root.current?.contains(source) && !source.matches('input, textarea'))
      focus.current = { source, owner: lots, lease: lotsLease, target };
  };
  useLayoutEffect(() => {
    const pending = focus.current; focus.current = null;
    if (!pending || !active || state.phase !== 'ready' || lots !== pending.owner || lots.lease !== pending.lease) return;
    if (document.activeElement !== pending.source && document.activeElement !== document.body) return;
    ({ search: searchButton, stock: stockButton, history: historyButton }[pending.target]).current?.focus();
  });
  // The separate read cache must not reappear after a command closes or route remounts.
  // Invalidating memory is not a stock command or an automatic read.
  useLayoutEffect(() => {
    if (!active || !commandState?.lotId || !holdsLease || !commands || !commandLease ||
        bindings.current.holds !== holds || bindings.current.commands !== commands ||
        holds.lease !== holdsLease || commands.lease !== commandLease || commands.snapshot !== commandState) return;
    const current = holds.snapshot;
    if (current.phase === 'ready' && (current.snapshot || current.history || current.readIntent)) holds.clear(holdsLease);
  }, [active, commands, commandState, commandLease, holds, holdsLease, read]);
  if (!active) return null;
  if (state.phase !== 'ready' || read.phase !== 'ready' || !lotsLease || !holdsLease)
    return <p role="status">Доступ к запасу склада не подтверждён.</p>;
  const scopeLive = () => !!root.current && bindings.current.active && bindings.current.lots === lots && bindings.current.holds === holds &&
    bindings.current.commands === commands && lots.lease === lotsLease && holds.lease === holdsLease;
  const commandLive = () => !commands || commands.lease === commandLease && commands.snapshot === commandState;
  const live = () => scopeLive() && commandLive() && lots.snapshot === state && holds.snapshot === read;
  // Already-read/pending/error intent survives route unmount; restore its identity only
  // from the current discovery page, never by inventing metadata or issuing a GET.
  const readLot = read.snapshot?.data.lotId ?? (read.readIntent?.kind === 'snapshot' ? read.readIntent.lotId : null);
  const locked = !!commandState?.lotId;
  const matchesCommand = (lot: PrivateLot) => lot.lotId === commandState?.lotId &&
    [commandState?.base, commandState?.current, commandState?.proposal?.base].every(snapshot => !snapshot ||
      snapshot.data.lotId === lot.lotId && snapshot.data.productId === lot.productId && snapshot.data.locationId === lot.locationId);
  const selected = locked ? state.page?.lots.find(matchesCommand) ?? null :
    choice?.lots === lots && choice.holds === holds && choice.lotsLease === lotsLease && choice.holdsLease === holdsLease && choice.page === state.page ? choice.lot :
    state.page?.lots.find(lot => lot.lotId === readLot) ?? null;
  // Discovery deliberately forgets metadata on checking. Recover it explicitly, not
  // by inventing name/unit from a command DTO, clearing raw intent or issuing a hold GET.
  const canSearch = !locked || !selected;
  const canCloseMissing = locked && !selected && !!commandState &&
    ['editing', 'confirming', 'applied', 'conflict', 'rejected', 'error', 'not_found'].includes(commandState.phase);
  const snapshot = selected && read.snapshot && read.snapshot.data.lotId === selected.lotId &&
    read.snapshot.data.productId === selected.productId && read.snapshot.data.locationId === selected.locationId ? read.snapshot : null;
  const busy = state.loading || read.loading !== null;
  const clearSelection = () => {
    const stamp = ++turn.current; setChoice(null); holds.clear(holdsLease); return stamp;
  };
  const cleared = (stamp: number) => scopeLive() && commandLive() && turn.current === stamp && lots.snapshot === state &&
    holds.snapshot.snapshot === null && holds.snapshot.history === null && holds.snapshot.readIntent === null;
  const search = (afterId = '', retry = false) => {
    if (!live() || state.loading || !canSearch) return;
    beginFocus('search');
    if (!locked) { const stamp = clearSelection(); if (!cleared(stamp)) return; }
    else if (!live()) return;
    if (retry) void lots.retry(lotsLease); else void lots.search(lotsLease, afterId);
  };
  const loadStock = () => {
    if (!live() || locked || busy || !selected) return;
    beginFocus('stock'); void holds.load(selected.lotId, holdsLease);
  };
  const history = (afterVersion = 0) => {
    if (!live() || locked || busy || !snapshot) return;
    beginFocus('history'); void holds.loadHistory(holdsLease, afterVersion);
  };
  const snapshotError = read.error && read.readIntent?.kind === 'snapshot' && selected?.lotId === read.readIntent.lotId;
  return <section ref={root} className="stock-private-page" aria-label="Запас администратора">
    <h2>Партии склада</h2>
    <form className="stock-private-search" onSubmit={event => { event.preventDefault(); search(); }}>
      <div><label htmlFor="stock-private-query">Название товара</label>
        <input id="stock-private-query" type="search" maxLength={200} value={state.query} disabled={locked} onChange={event => {
          if (!live() || locked) return;
          const value = event.target.value, stamp = clearSelection();
          if (cleared(stamp)) lots.editQuery(value, lotsLease);
        }}/></div>
      <Button ref={searchButton} type="submit" tone={selected ? 'secondary' : 'primary'} disabled={!canSearch} aria-disabled={state.loading}>Найти партии</Button>
    </form>
    {state.loading && <p role="status">Ищем партии…</p>}
    {!state.page && !state.loading && !state.error && <p role="status">Найдите партию. Без названия показаны все партии этого склада.</p>}
    {state.error && <div><p role="alert">{errorText(state.error)}</p>
      <Button tone="secondary" onClick={() => search('', true)}>Повторить поиск партий</Button></div>}
    {state.page && <>
      <p role="status">{state.page.lots.length ? `Партий на странице: ${state.page.lots.length}.` : 'Партии не найдены.'}</p>
      {state.page.lots.length > 0 && <div><label htmlFor="stock-private-lot">Партия склада</label>
        <Select id="stock-private-lot" disabled={locked} value={selected?.lotId ?? ''} options={[{ value: '', label: 'Выберите партию', disabled: true },
          ...state.page.lots.map(lot => ({ value: lot.lotId, label: `${lot.name} · ${unit(lot)} · ${time(lot.receivedAt)} · ID ${lot.lotId}` }))]}
          onChange={id => {
            if (!live() || locked) return;
            const lot = state.page?.lots.find(value => value.lotId === id); if (!lot || !state.page) return;
            const stamp = clearSelection(); if (!cleared(stamp)) return;
            setChoice({ lots, holds, lotsLease, holdsLease, page: state.page, lot });
          }}/></div>}
      <div className="stock-private-actions">
        {state.page.hasMore && <Button tone="secondary" disabled={!canSearch} onClick={() => search(state.nextAfterId)}>Следующие партии</Button>}
        {state.afterId && <Button tone="quiet" disabled={!canSearch} onClick={() => search()}>К началу партий</Button>}
      </div>
    </>}
    {locked && !selected && <p role={commandState?.phase === 'unknown' ? 'alert' : 'status'}>{commandState?.phase === 'unknown' ?
      'Результат подтверждения неизвестен. Найдите ту же партию, чтобы повторить сохранённое подтверждение.' :
      'Ввод для откладывания сохранён в этой вкладке. Найдите ту же партию, чтобы продолжить.'}</p>}
    {canCloseMissing && <Button tone="quiet" onClick={() => { if (live()) commands?.close(commandLease); }}>Закрыть откладывание</Button>}
    {selected && commands && <PrivateHoldForm actions={commands} lot={selected}/>}
    {selected && !locked && <section className="stock-private-read" aria-label="Запас выбранной партии" aria-busy={read.loading !== null}>
      <div className="stock-request-heading"><h3>Запас партии</h3>
        <Button ref={stockButton} aria-disabled={busy} onClick={loadStock}>{snapshotError ? 'Повторить чтение запаса' : snapshot ? 'Обновить запас' : 'Показать запас'}</Button></div>
      {read.loading === 'snapshot' && <p role="status">Читаем запас…</p>}
      {snapshotError && <p role="alert">{errorText(read.error)}</p>}
      {read.snapshot && !snapshot && <p role="alert">Данные партии изменились. Найдите партию заново.</p>}
      {!read.readIntent && !snapshot && <p role="status">Партия выбрана. Нажмите «Показать запас».</p>}
      {snapshot && <>
        <dl className="stock-private-facts">{[
          ['Свободный запас', snapshot.data.freeQuantity], ['Отложено', snapshot.data.heldQuantity], ['Доступно', snapshot.data.availableQuantity],
        ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value!.toLocaleString('ru-RU')} {unit(selected)}</dd></div>)}</dl>
        <p className="secondary">Версия партии {snapshot.version}. Доступно = свободный запас − отложено.</p>
        <p className="stock-private-note">{snapshot.data.comment || 'Пометки нет.'}</p>
        {snapshot.data.actorId && <dl className="stock-private-audit">
          <div><dt>Автор откладывания</dt><dd>{snapshot.data.actorId}</dd></div>
          <div><dt>Изменено</dt><dd><time dateTime={snapshot.data.occurredAt!}>{time(snapshot.data.occurredAt!)}</time></dd></div>
          <div><dt>Команда</dt><dd>{snapshot.data.commandId}</dd></div>
        </dl>}
      </>}
      <div className="stock-request-heading"><h3>История откладывания</h3>
        <Button ref={historyButton} tone="secondary" disabled={!snapshot} aria-disabled={busy} onClick={() => history()}>
          {read.history ? 'Обновить историю' : 'Показать историю'}</Button></div>
      {snapshot && <>
        {read.loading === 'history' && <p role="status">Читаем историю…</p>}
        {read.error && read.readIntent?.kind === 'history' && <div><p role="alert">{errorText(read.error)}</p>
          <Button tone="secondary" onClick={() => history(read.readIntent!.kind === 'history' ? read.readIntent!.afterVersion : 0)}>Повторить чтение истории</Button></div>}
        {read.history && <>
          <p role="status">{read.history.events.length ? `Изменений на странице: ${read.history.events.length}.` : 'Изменений откладывания нет.'}</p>
          <ol className="stock-private-history">{read.history.events.map(event => <li key={event.version}>
            <strong>Версия {event.version} · отложено {event.quantity.toLocaleString('ru-RU')} {unit(selected)}</strong>
            <time dateTime={event.occurredAt}>{time(event.occurredAt)}</time>
            <p className="stock-private-note">{event.comment || 'Пометки нет.'}</p>
            <dl className="stock-private-audit"><div><dt>Автор</dt><dd>{event.actorId}</dd></div><div><dt>Команда</dt><dd>{event.commandId}</dd></div></dl>
          </li>)}</ol>
          <div className="stock-private-actions">
            {read.history.hasMore && <Button tone="secondary" onClick={() => history(read.nextAfterVersion!)}>Следующие изменения</Button>}
            {read.afterVersion > 0 && <Button tone="quiet" onClick={() => history()}>К началу истории</Button>}
          </div>
        </>}
      </>}
    </section>}
    <p className="secondary stock-private-boundary">Данные на момент чтения, не обновляются автоматически. Просмотр не меняет запас.</p>
  </section>;
}
