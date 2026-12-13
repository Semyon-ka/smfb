import { Button, Select } from '../components/controls.js';
import type { StockRequestSession, StockRequestState } from './session.js';
import type { RequestCatalog } from './reader.js';

export type CreateCatalog = Readonly<{ actions: StockRequestSession['actions']; state: StockRequestState; lease: object }>;
type Product = RequestCatalog['products'][number];
const unit = (value: Product['unit']) => value === 'piece' ? 'шт.' : value === 'sheet' ? 'листов' : 'Единица не указана';

// The existing read lane owns requests/abort/denial. A choice must belong to THIS published
// catalog page AND the still-current command draft; no cached option can borrow a new lease.
export function StockRequestCreateCatalog({ catalog, liveDraft, onChoose, onClose }: {
  catalog: CreateCatalog; liveDraft: () => boolean; onChoose: (product: Product) => void; onClose: () => void;
}) {
  const { actions, state, lease } = catalog, page = state.catalog;
  const live = () => liveDraft() && actions.lease === lease && actions.snapshot === state;
  const search = (afterId = '') => { if (live() && page.phase !== 'loading') void actions.searchCatalog(lease, afterId); };
  const searchFromReplacingAction = (afterId = '') => {
    if (!live() || page.phase === 'loading') return;
    // Retry/pagination unmount their trigger. Retain non-text focus before the request;
    // search() rechecks scope after synchronous focus callbacks. Never focus on a response.
    document.getElementById('stock-create-catalog-search')?.focus(); search(afterId);
  };
  return <section className="stock-request-catalog" aria-label="Выбор товара из каталога">
    <div className="stock-request-heading"><h4>Каталог товаров</h4><Button tone="quiet" onClick={() => { if (live()) onClose(); }}>Закрыть каталог</Button></div>
    <div className="stock-request-catalog-search"><div><label htmlFor="stock-create-catalog-query">Название в каталоге</label>
      <input id="stock-create-catalog-query" type="search" maxLength={200} value={page.query}
        onChange={event => { if (live()) actions.editCatalog(event.target.value, lease); }}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); search(); } }}/></div>
      <Button id="stock-create-catalog-search" tone="secondary" aria-disabled={page.phase === 'loading'} onClick={() => search()}>Найти товар</Button></div>
    <p role="status">{page.phase === 'idle' ? 'Нажмите «Найти товар». Можно искать без названия.' : page.phase === 'loading' ? 'Ищем товар…' :
      page.phase === 'empty' ? 'Товар не найден. Можно закрыть каталог и указать название вручную.' :
      page.phase === 'ready' && page.page ? `На странице: ${page.page.products.length}. Выберите товар.` : ''}</p>
    {page.phase === 'error' && <><p role="alert">{page.error === 'invalid_response' ? 'Ответ каталога не удалось прочитать.' : page.error === 'invalid_query' ? 'Проверьте название для поиска.' : 'Нет ответа сервера.'} Ввод заявки сохранён.</p>
      <Button tone="secondary" onClick={() => searchFromReplacingAction(page.afterId)}>Повторить поиск товара</Button></>}
    {page.phase === 'ready' && page.page && <><div><label htmlFor="stock-create-catalog-product">Товар из каталога</label>
      <Select id="stock-create-catalog-product" value="" options={[{ value: '', label: 'Выберите товар', disabled: true },
        ...page.page.products.map(product => ({ value: product.id, label: `${product.name} · ${unit(product.unit)} · ID ${product.id}` }))]}
        onChange={id => { if (!live()) return; const product = page.page!.products.find(product => product.id === id); if (product) onChoose(product); }}/></div>
      {page.page.hasMore && <Button tone="secondary" onClick={() => searchFromReplacingAction(page.page!.products.at(-1)!.id)}>Следующая страница товаров</Button>}
    </>}
    {page.afterId && page.phase !== 'loading' && <Button tone="quiet" onClick={() => searchFromReplacingAction()}>К началу каталога</Button>}
    <p className="secondary">Каталог не показывает наличие и закупочные цены. Выбор не резервирует товар.</p>
  </section>;
}
