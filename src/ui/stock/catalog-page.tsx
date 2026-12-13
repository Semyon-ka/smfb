import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import { rubles } from '../lot-prices/client.js';
import type { StockCatalogSession } from './catalog-session.js';
import './catalog.css';

const messages = {
  unavailable: 'Не удалось загрузить каталог. Повторите загрузку.',
  invalid_title: 'Введите название без пробелов по краям.',
  invalid_label: 'Введите размер без пробелов по краям.',
  invalid_price: 'Введите сумму в рублях, не более двух знаков после запятой.',
  unknown: 'Ответ о сохранении не получен. Проверьте прежнюю команду повтором.',
  conflict: 'Размер изменился. Обновите версию, чтобы продолжить.',
  archived: 'Размер уже в архиве. Закройте форму.',
  rejected: 'Сохранение отклонено. Проверьте введённые данные.',
  mismatch: 'Команда не подтверждена. Закройте форму и обновите список.',
};

export function StockCatalogPage({ session }: { session: StockCatalogSession }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot);
  const lease = session.lease;
  const heading = useRef<HTMLHeadingElement>(null);
  const editorHeading = useRef<HTMLHeadingElement>(null);
  const { cards, selected, variants, editor, busy, issue, saved } = state;
  const editorKind = editor?.kind;
  useLayoutEffect(() => {
    if (lease) { heading.current?.focus(); if (!session.snapshot.cards) void session.loadCards(lease); }
  }, [session, lease]);
  useLayoutEffect(() => { if (editorKind) editorHeading.current?.focus(); }, [editorKind]);
  if (!lease) return null;

  const locked = busy || !!editor;
  const editLocked = busy || issue === 'unknown';
  const base = editor && 'base' in editor ? editor.base : null;
  const restoreFocus = () => heading.current?.focus();
  return <section className="stock-catalog stock-source-page" aria-labelledby="stock-catalog-heading">
    <div className="stock-catalog-toolbar">
      <h2 id="stock-catalog-heading" ref={heading} tabIndex={-1}>Каталог букетов</h2>
      <Button disabled={locked || !cards || !session.canCreate} onClick={() => session.edit('card', lease)}>Создать карточку</Button>
    </div>
    {!session.canCreate && <p>Создание карточек недоступно.</p>}
    {busy && <p role="status">Выполняется запрос…</p>}
    {saved && <p role="status">{saved}</p>}
    {issue && <p role="alert" id="stock-catalog-issue">{messages[issue]}</p>}
    {!editor && <>
      {!cards && !busy && <Button tone="secondary" onClick={() => void session.loadCards(lease)}>Загрузить карточки</Button>}
      {cards && !cards.rows.length && <p>Карточек пока нет.</p>}
    </>}
    {cards && <div className="stock-catalog-choices">
      {cards.rows.length > 0 && <div>
        <label htmlFor="stock-catalog-card">Карточка букета</label>
        <Select id="stock-catalog-card" value={selected?.id ?? ''} disabled={locked}
          onChange={id => void session.select(id, lease)} options={[
            { value: '', label: 'Выберите карточку', disabled: true },
            ...cards.rows.map(row => ({ value: row.id, label: row.title })),
          ]}/>
      </div>}
      <div className="stock-catalog-actions">
        {cards.next && <Button tone="secondary" disabled={locked} onClick={() => void session.loadCards(lease, true)}>Следующие карточки</Button>}
        <Button tone="quiet" disabled={locked} onClick={() => void session.loadCards(lease)}>Обновить карточки</Button>
      </div>
    </div>}
    {editor && <form className="stock-source-catalog" aria-labelledby="stock-catalog-editor-heading" onSubmit={event => {
      event.preventDefault();
      void session.save(lease).then(() => { if (session.lease === lease && !session.snapshot.editor) restoreFocus(); });
    }}>
      <h3 id="stock-catalog-editor-heading" ref={editorHeading} tabIndex={-1}>{{
        card: 'Новая карточка', size: 'Новый размер', price: 'Изменение цены', archive: 'Архивирование размера',
      }[editor.kind]}</h3>
      {base && <p>{base.title} · {base.sizeLabel} · {rubles(base.unitPriceMinor)} · Версия {base.priceVersion}</p>}
      {editor.kind === 'card' && <div><label htmlFor="stock-catalog-title">Название букета</label>
        <input id="stock-catalog-title" value={editor.title} maxLength={200} disabled={editLocked}
          aria-invalid={issue === 'invalid_title'} aria-describedby={issue === 'invalid_title' ? 'stock-catalog-issue' : undefined}
          onChange={event => session.input('title', event.target.value, lease)}/></div>}
      {editor.kind === 'size' && <div><label htmlFor="stock-catalog-size">Размер</label>
        <input id="stock-catalog-size" value={editor.label} maxLength={80} placeholder="Например, S или L" disabled={editLocked}
          aria-invalid={issue === 'invalid_label'} aria-describedby={issue === 'invalid_label' ? 'stock-catalog-issue' : undefined}
          onChange={event => session.input('label', event.target.value, lease)}/></div>}
      {'price' in editor && <div><label htmlFor="stock-catalog-price">Цена, ₽</label>
        <input id="stock-catalog-price" value={editor.price} inputMode="decimal" maxLength={24} disabled={editLocked || !!base?.archived}
          aria-invalid={issue === 'invalid_price'} aria-describedby={issue === 'invalid_price' ? 'stock-catalog-issue' : undefined}
          onChange={event => session.input('price', event.target.value, lease)}/></div>}
      {editor.kind === 'archive' && !base?.archived && <p>Размер исчезнет из списка для новых заказов. В оформленных заказах цена сохранится.</p>}
      <div className="stock-catalog-actions">
        {issue === 'unknown' ? <Button disabled={busy} onClick={() => void session.retry(lease).then(() => {
          if (session.lease === lease && !session.snapshot.editor) restoreFocus();
        })}>Проверить ту же команду</Button>
          : issue === 'conflict' ? <Button tone="secondary" disabled={busy} onClick={() => void session.refreshConflict(lease)}>Обновить версию</Button>
          : <Button type="submit" disabled={busy || !!base?.archived || issue === 'mismatch'}>{{
            card: 'Сохранить карточку', size: 'Добавить размер', price: 'Сохранить цену', archive: 'Подтвердить архивирование',
          }[editor.kind]}</Button>}
        <Button tone="quiet" disabled={editLocked} onClick={() => { session.cancel(lease); restoreFocus(); }}>Закрыть форму</Button>
      </div>
    </form>}
    {selected && <section aria-labelledby="stock-catalog-sizes-heading" className="stock-catalog-sizes">
      <div className="stock-catalog-toolbar">
        <h3 id="stock-catalog-sizes-heading">Размеры · {selected.title}</h3>
        <Button tone="secondary" disabled={locked || !variants || !session.canPrice} onClick={() => session.edit('size', lease)}>Новый размер</Button>
      </div>
      {!session.canPrice && <p>Изменение цен и размеров недоступно.</p>}
      {variants && !variants.rows.length && <p>Размеров пока нет.</p>}
      {variants && variants.rows.length > 0 && <ul className="stock-catalog-list">
        {variants.rows.map(row => <li key={row.variantId}>
          <div className="stock-catalog-facts">
            <strong>{row.sizeLabel}</strong><span>{rubles(row.unitPriceMinor)}</span>
            <span className="stock-catalog-meta">Версия {row.priceVersion}{row.archived && ' · В архиве'}</span>
          </div>
          {!row.archived && <div className="stock-catalog-actions">
            <Button tone="secondary" disabled={locked || !session.canPrice} aria-label={'Изменить цену · ' + row.sizeLabel}
              onClick={() => session.edit('price', lease, row.variantId)}>Изменить цену</Button>
            <Button tone="quiet" disabled={locked || !session.canPrice} aria-label={'Архивировать · ' + row.sizeLabel}
              onClick={() => session.edit('archive', lease, row.variantId)}>Архивировать</Button>
          </div>}
        </li>)}
      </ul>}
      <div className="stock-catalog-actions">
        {variants?.next && <Button tone="secondary" disabled={locked} onClick={() => void session.loadVariants(lease, true)}>Следующие размеры</Button>}
        <Button tone="quiet" disabled={locked} onClick={() => void session.loadVariants(lease)}>Обновить размеры</Button>
      </div>
    </section>}
  </section>;
}
