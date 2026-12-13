import { useEffect, useId, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import type { CustomerPickerReader, SearchKind } from './reader.js';
import './picker.css';

// Standalone specimens own their reader. Product routes use the view below: Workspace owns
// synchronous suspension/erasure, so ordinary navigation must not dispose the scope's reader.
export function CustomerPicker({ reader }: { reader: CustomerPickerReader }) {
  useEffect(() => { reader.start(); return () => reader.dispose(); }, [reader]);
  return <CustomerPickerView reader={reader} />;
}
export function CustomerPickerView({ reader }: { reader: CustomerPickerReader }) {
  const state = useSyncExternalStore(reader.subscribe, () => reader.snapshot, () => reader.snapshot), id = useId();
  const searching = state.phase === 'loading', selecting = state.selection === 'loading', denied = state.phase === 'denied';
  const telegram = state.kind === 'telegram';
  return <section className="customer-picker" aria-label="Выбор заказчика">
    <form className="customer-search" onSubmit={event => { event.preventDefault(); void reader.search(); }}>
      <div className="customer-field"><label htmlFor={`${id}-kind`}>Искать по</label>
        <Select id={`${id}-kind`} value={state.kind} options={[{ value: 'name', label: 'Имени' }, { value: 'phone', label: 'Телефону' },
          ...(reader.canReadChat ? [{ value: 'telegram', label: 'Telegram' }] : [])]}
          disabled={denied} onChange={value => reader.edit(value as SearchKind, state.query)} /></div>
      <div className="customer-field"><label htmlFor={`${id}-query`}>{telegram ? 'Имя или username (без @)' : state.kind === 'name' ? 'Имя или фамилия' : 'Телефон с кодом страны'}</label>
        <input id={`${id}-query`} type={state.kind === 'phone' ? 'tel' : 'text'} maxLength={200} value={state.query}
          disabled={denied} aria-describedby={state.error ? `${id}-error` : undefined}
          onChange={event => reader.edit(state.kind, event.target.value)} /></div>
      <Button type="submit" disabled={denied || searching || !telegram && !state.query.trim()}>Найти</Button>
    </form>
    {denied ? <p role="alert">Нет доступа к клиентам. Проверьте вход и права.</p> : <>
      {state.error && <p id={`${id}-error`} className="customer-error" role="alert">{state.error}</p>}
      <div className="customer-results" aria-busy={searching || selecting}>
        {state.phase === 'idle' && <p className="secondary">{telegram ? 'Найдите диалог по имени или username. Пустой запрос покажет первые 20 диалогов.' : 'Найдите клиента по имени или полному номеру.'}</p>}
        {searching && <p role="status">{telegram ? 'Ищем диалоги…' : 'Ищем клиентов…'}</p>}
        {state.phase === 'empty' && <p role="status">{telegram ? 'Диалоги не найдены. Уточните имя или username.' : 'Совпадений нет. Проверьте имя или номер.'}</p>}
        {state.phase === 'ready' && <>
          <p className="secondary">{telegram ? `Найдено диалогов: ${state.dialogs.length}.` : `Найдено: ${state.customers.length}. Выберите нужного клиента.`}</p>
          {state.hasMore && <p role="status">{telegram ? 'Есть другие диалоги. Уточните имя или username.' : 'Есть другие совпадения. Уточните имя или полный номер.'}</p>}
          {telegram && <ul className="customer-list">{state.dialogs.map(dialog => <li key={dialog.dialogId} className="customer-row">
            <div><strong>{dialog.displayName || 'Диалог без имени'}</strong>
              {dialog.username && <p>@{dialog.username}</p>}
              <p>{dialog.available ? 'Диалог доступен' : 'Диалог недоступен'}</p>
              <span className="customer-record-id">Диалог: {dialog.dialogId}</span>
              <p>{dialog.linkedCustomerId ? `Связанная карточка: ${dialog.linkedCustomerId}` : 'Клиент не связан с диалогом'}</p></div>
            {dialog.linkedCustomerId && <Button tone="secondary" disabled={selecting}
              aria-pressed={state.selected?.telegram.some(item => item.dialogId === dialog.dialogId) ?? false}
              aria-label={`Выбрать клиента: ${dialog.displayName || 'Диалог без имени'}, диалог ${dialog.dialogId}`}
              onClick={() => { void reader.selectTelegram(dialog.dialogId); }}>Выбрать клиента</Button>}
          </li>)}</ul>}
          <ul className="customer-list">{state.customers.map(customer => <li key={customer.id} className="customer-row">
            <div><strong>{customer.firstName} {customer.lastName}</strong>
              <p>{customer.phones.length ? customer.phones.join(' · ') : 'Телефон не указан'}</p>
              <span className="customer-record-id">Карточка: {customer.id}</span></div>
            <Button tone="secondary" disabled={selecting} aria-pressed={state.selected?.id === customer.id}
              aria-label={`Выбрать: ${customer.firstName} ${customer.lastName}, карточка ${customer.id}`}
              onClick={() => { void reader.select(customer.id); }}>Выбрать</Button>
          </li>)}</ul>
        </>}
      </div>
      {selecting && <p role="status">Проверяем карточку клиента…</p>}
      {state.selected && <section className="customer-selected" aria-label="Выбранный заказчик">
        <h2>Выбранный заказчик</h2><p role="status"><strong>{state.selected.firstName} {state.selected.lastName}</strong></p>
        <p>{state.selected.phones.length ? state.selected.phones.join(' · ') : 'Телефон не указан'}</p>
        {state.selected.telegram.map(dialog => <p key={dialog.dialogId}>Telegram · {dialog.displayName || 'Связанный диалог'}
          {dialog.username ? ` · @${dialog.username}` : ''} · {dialog.available ? 'Диалог доступен' : 'Диалог недоступен'}</p>)}
      </section>}
    </>}
  </section>;
}
