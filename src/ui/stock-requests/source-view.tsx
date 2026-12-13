import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import type { StockSourceSession } from './source-session.js';
import type { StockRequestSession } from './session.js';
import type { SourceProduct } from './source-reader.js';
import type { StockSourceLinkSession } from './source-link-session.js';
import { StockSourceLinkView } from './source-link-view.js';
import type { StockSourceLinkCommandSession } from './source-link-command-session.js';
import { StockSourceLinkCommandView } from './source-link-command-view.js';
import './source.css';

type FocusTarget = 'load' | 'search' | 'result' | 'catalogHeading' | 'catalogOpen' | 'catalogSearch';
const unit = (value: SourceProduct['unit']) => value === 'piece' ? 'шт.' : value === 'sheet' ? 'листов' : 'Единица не указана';
const amount = (product: SourceProduct) => product.quantityStatus === 'untracked' ? 'Количество не учитывается' :
  product.availableQuantity === 0 ? 'Нет доступного количества' : `${product.availableQuantity!.toLocaleString('ru-RU')} ${unit(product.unit)}`;
const errorText = (code: string | null) => code === 'not_found' ? 'Товар не найден. Проверьте источник или выберите другой товар.' :
  code === 'invalid_response' ? 'Ответ не удалось прочитать. Повторите загрузку.' :
  code === 'invalid_query' ? 'Проверьте название для поиска.' : 'Нет ответа сервера. Повторите при восстановлении связи.';
const noSubscribe = () => () => {};

// Availability reads and a separate explicit management form. Captured leases/snapshots guard
// callbacks after synchronous publication. No mount IO, input focus, reserve or automatic retry.
export function StockSourceView({ sources, sourceLinks = null, sourceLinkCommands = null, catalog, active = true }: { sources: StockSourceSession['actions']; sourceLinks?: StockSourceLinkSession['actions'] | null; sourceLinkCommands?: StockSourceLinkCommandSession['actions'] | null; catalog: StockRequestSession['actions']; active?: boolean }) {
  const state = useSyncExternalStore(sources.subscribe, () => sources.snapshot, () => sources.snapshot);
  const catalogState = useSyncExternalStore(catalog.subscribe, () => catalog.snapshot, () => catalog.snapshot);
  const commandState = useSyncExternalStore(sourceLinkCommands?.subscribe ?? noSubscribe, () => sourceLinkCommands?.snapshot ?? null, () => sourceLinkCommands?.snapshot ?? null);
  const commandOpen = !!commandState && !['closed','inactive','denied','disposed'].includes(commandState.phase);
  const lease = sources.lease, catalogLease = catalog.lease;
  const [catalogOpen, setCatalogOpen] = useState<{ lease: object; source: object } | null>(null);
  const root = useRef<HTMLElement>(null), loadButton = useRef<HTMLButtonElement>(null), searchButton = useRef<HTMLButtonElement>(null);
  const result = useRef<HTMLDivElement>(null), catalogHeading = useRef<HTMLHeadingElement>(null);
  const catalogOpenButton = useRef<HTMLButtonElement>(null), catalogSearchButton = useRef<HTMLButtonElement>(null);
  const focus = useRef<{ source: HTMLElement; lease: object; target: FocusTarget } | null>(null);
  const beginFocus = (target: FocusTarget) => {
    const source = document.activeElement;
    if (lease && source instanceof HTMLElement && root.current?.contains(source) && !source.matches('input, textarea'))
      focus.current = { source, lease, target };
  };
  useLayoutEffect(() => {
    const pending = focus.current; focus.current = null;
    if (!pending || !active || state.phase !== 'ready' || sources.lease !== pending.lease) return;
    // One handoff at the explicit surface/loading change, never on its asynchronous response.
    if (document.activeElement !== pending.source && document.activeElement !== document.body) return;
    const target = { load: loadButton, search: searchButton, result, catalogHeading, catalogOpen: catalogOpenButton, catalogSearch: catalogSearchButton }[pending.target];
    target.current?.focus();
  });
  // The owner keeps read intent across route unmounts; inactive controls/portals disappear.
  if (!active) return null;
  if (state.phase !== 'ready' || !lease) return <p role="status">Доступ к наличию не подтверждён.</p>;
  const live = () => !!root.current && sources.lease === lease && sources.snapshot === state;
  const canSelectSource = () => !sourceLinkCommands || sourceLinkCommands.snapshot.phase === 'closed';
  const catalogLive = () => live() && catalog.lease === catalogLease && catalog.snapshot === catalogState && catalogState.phase === 'ready';
  const busy = state.loading !== null;
  const currentIntent = state.readIntent;
  const showCatalog = catalogOpen?.lease === lease && catalogOpen.source === state.source && catalogState.phase === 'ready' && !!catalogLease;
  const loadSources = (afterId = '') => {
    if (!live() || busy || !canSelectSource()) return;
    beginFocus('load');
    setCatalogOpen(null); void sources.loadSources(lease, afterId);
  };
  const search = (afterId = '') => {
    if (!live() || busy || !state.source) return;
    beginFocus('search');
    setCatalogOpen(null); void sources.search(lease, afterId);
  };
  const checkProduct = (id: string) => {
    if (!live() || busy || !state.source) return;
    beginFocus('result');
    void sources.readProduct(id, lease);
  };
  const searchCatalog = (afterId = '') => {
    if (!catalogLive() || busy || catalogState.catalog.phase === 'loading') return;
    beginFocus('catalogSearch');
    sources.editQuery(state.query, lease);
    // A subscriber can invalidate scope between these publications; the catalog's OLD lease
    // must still be used. The owner rejects it instead of borrowing a resumed lease.
    void catalog.searchCatalog(catalogLease, afterId);
  };
  const page = catalogState.catalog;
  return <section ref={root} className="stock-source-page" aria-label="Наличие товара">
    <div className="stock-request-heading"><h2>Наличие товара</h2>
      <Button ref={loadButton} tone="secondary" aria-disabled={busy || commandOpen} onClick={() => loadSources()}>Загрузить источники</Button></div>
    {state.loading === 'sources' && <p role="status">Загружаем источники…</p>}
    {state.sources && state.sources.sources.length === 0 && <p role="status">Доступных источников нет.</p>}
    {state.sources && state.sources.sources.length > 0 && <div>
      <label htmlFor="stock-source-choice">Источник товара</label>
      <Select id="stock-source-choice" value={state.source?.id ?? ''} disabled={busy || commandOpen}
        options={[{ value: '', label: 'Выберите источник', disabled: true }, ...state.sources.sources.map(source => ({
          value: source.id, label: `${source.name} · ${source.kind === 'warehouse' ? 'Склад' : 'Магазин'}`,
        }))]} onChange={id => { if (!live() || busy || !canSelectSource() || !state.sources?.sources.some(source => source.id === id)) return;
          setCatalogOpen(null); sources.selectSource(id, lease); }}/>
      <div className="stock-source-actions">
        {state.sources.hasMore && <Button tone="secondary" aria-disabled={busy || commandOpen} onClick={() => loadSources(state.nextSourcesAfterId)}>Следующие источники</Button>}
        {state.sourcesAfterId && <Button tone="quiet" aria-disabled={busy || commandOpen} onClick={() => loadSources()}>К началу источников</Button>}
      </div>
    </div>}
    {sourceLinks && !commandOpen && <StockSourceLinkView links={sourceLinks} source={state.source} parentLive={live}/>}
    {sourceLinkCommands && sourceLinks && <StockSourceLinkCommandView actions={sourceLinkCommands} links={sourceLinks} source={state.source} parentLive={live} closeFallback={loadButton}/>}
    <form className="stock-source-search" onSubmit={event => { event.preventDefault(); search(); }}>
      <div><label htmlFor="stock-source-query">Название товара</label>
        <input id="stock-source-query" type="search" maxLength={200} value={state.query}
          onChange={event => { if (!live()) return; setCatalogOpen(null); sources.editQuery(event.target.value, lease); }}/></div>
      <Button ref={searchButton} type="submit" disabled={!state.source} aria-disabled={busy}>Показать наличие</Button>
    </form>
    {!state.sources && !busy && !state.error && <p role="status">Загрузите источники, затем выберите склад или магазин.</p>}
    {state.source && !state.page && !state.product && !busy && !state.error && !showCatalog && <p role="status">Нажмите «Показать наличие». Без названия показан весь доступный товар.</p>}
    <div ref={result} className="stock-source-output" role="region" aria-label="Результат проверки наличия" tabIndex={-1}>
    {state.loading === 'search' && <p role="status">Проверяем наличие…</p>}
    {state.loading === 'product' && <p role="status">Проверяем товар…</p>}
    {state.error && <div><p role="alert">{errorText(state.error)}</p>
      {currentIntent?.kind === 'sources' && <Button tone="secondary" onClick={() => loadSources()}>Повторить загрузку источников</Button>}
      {currentIntent?.kind === 'search' && <Button tone="secondary" onClick={() => search()}>Повторить поиск наличия</Button>}
      {currentIntent?.kind === 'product' && <Button tone="secondary" onClick={() => checkProduct(currentIntent.productId)}>Повторить проверку товара</Button>}
    </div>}
    {state.page && <>
      <p role="status">{state.page.products.length ? `Найдено на странице: ${state.page.products.length}.` : 'Товаров с положительным остатком не найдено. Можно проверить товар из каталога.'}</p>
      <ul className="stock-source-products">{state.page.products.map(product => <li key={product.id}>
        <div><strong>{product.name}</strong><span className="secondary">{amount(product)}</span></div>
        <Button className="stock-source-row" tone="quiet" aria-label={`Проверить наличие: ${product.name}`} onClick={() => checkProduct(product.id)}>Проверить наличие</Button>
      </li>)}</ul>
      <div className="stock-source-actions">
        {state.page.hasMore && <Button tone="secondary" onClick={() => search(state.nextAfterId)}>Следующие товары в наличии</Button>}
        {state.afterId && <Button tone="quiet" onClick={() => search()}>К началу наличия</Button>}
      </div>
    </>}
    {state.product && <div className="stock-source-result" role="status"><strong>{state.product.name}</strong><span>{amount(state.product)}</span>
      <Button tone="secondary" aria-disabled={busy} onClick={() => checkProduct(state.product!.id)}>Обновить наличие товара</Button></div>}
    </div>
    {state.source && !showCatalog && <Button ref={catalogOpenButton} tone="secondary" aria-disabled={busy} disabled={!catalogLease || catalogState.phase !== 'ready'} onClick={() => {
      if (!catalogLive() || busy || !state.source) return;
      beginFocus('catalogHeading');
      setCatalogOpen({ lease, source: state.source }); sources.editQuery(state.query, lease);
      catalog.editCatalog(catalogState.catalog.query, catalogLease);
    }}>Проверить товар из каталога</Button>}
    {showCatalog && <section className="stock-source-catalog" aria-label="Проверка товара из каталога">
      <div className="stock-request-heading"><h3 ref={catalogHeading} tabIndex={-1}>Проверка товара из каталога</h3><Button tone="quiet" onClick={() => { if (live()) { beginFocus('catalogOpen'); setCatalogOpen(null); } }}>Закрыть каталог</Button></div>
      <form className="stock-source-search" onSubmit={event => { event.preventDefault(); searchCatalog(); }}><div>
        <label htmlFor="stock-source-catalog-query">Название в каталоге</label><input id="stock-source-catalog-query" type="search" maxLength={200} value={page.query}
          disabled={busy} onChange={event => { if (!catalogLive() || busy) return; catalog.editCatalog(event.target.value, catalogLease); sources.editQuery(state.query, lease); }}/></div>
        <Button ref={catalogSearchButton} type="submit" tone="secondary" aria-disabled={busy || page.phase === 'loading'}>Найти товар</Button></form>
      <p role="status">{page.phase === 'idle' ? 'Найдите товар. Наличие будет проверено после выбора.' : page.phase === 'loading' ? 'Ищем товар…' :
        page.phase === 'empty' ? 'Товар в каталоге не найден.' : page.phase === 'ready' && page.page ? `На странице каталога: ${page.page.products.length}.` : ''}</p>
      {page.phase === 'error' && <><p role="alert">{errorText(page.error)}</p><Button tone="secondary" aria-disabled={busy} onClick={() => searchCatalog()}>Повторить поиск товара</Button></>}
      {page.phase === 'ready' && page.page && <div><label htmlFor="stock-source-catalog-product">Проверить наличие товара</label>
        <Select id="stock-source-catalog-product" value="" disabled={busy} options={[{ value: '', label: 'Выберите товар', disabled: true },
          ...page.page.products.map(product => ({ value: product.id, label: `${product.name} · ${unit(product.unit)} · ID ${product.id}` }))]}
          onChange={id => { if (catalogLive() && !busy && page.page?.products.some(product => product.id === id)) checkProduct(id); }}/>
        <div className="stock-source-actions">{page.page.hasMore && <Button tone="secondary" aria-disabled={busy} onClick={() => searchCatalog(page.page!.products.at(-1)!.id)}>Следующая страница каталога</Button>}
          {page.afterId && <Button tone="quiet" aria-disabled={busy} onClick={() => searchCatalog()}>К началу каталога</Button>}</div>
      </div>}
    </section>}
    <p className="secondary stock-source-boundary">Данные на момент проверки. Просмотр не резервирует товар и не меняет остатки.</p>
  </section>;
}
