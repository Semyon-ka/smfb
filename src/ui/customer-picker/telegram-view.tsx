import {useId, useSyncExternalStore} from 'react';
import {Button, Select} from '../components/controls.js';
import type {SelectedCustomer, TelegramCandidate} from './reader.js';
import type {CustomerTelegramSession} from './telegram-session.js';
import './telegram.css';

type Actions = CustomerTelegramSession['actions'];
export type TelegramInput = Readonly<{query: string; choice: string; change: (field: 'query' | 'choice', value: string) => void}>;
const name = (dialog: Pick<TelegramCandidate, 'displayName' | 'username'>) => dialog.displayName || 'Диалог без имени';
const option = (dialog: TelegramCandidate, customer: SelectedCustomer) => `${name(dialog)}${dialog.username ? ` · @${dialog.username}` : ''} · ${
  dialog.linkedCustomerId && dialog.linkedCustomerId !== customer.id ? 'Связан с другим клиентом' : customer.telegram.some(d => d.dialogId === dialog.dialogId) ?
    'Уже связан' : dialog.available ? 'доступен' : 'недоступен'}`;

function DialogInfo({dialog}: {dialog: Pick<TelegramCandidate, 'dialogId' | 'username' | 'displayName' | 'available'>}) {
  return <div className="customer-telegram-dialog"><strong>{name(dialog)}</strong>
    {dialog.username && <span>@{dialog.username}</span>}<span>{dialog.available ? 'Диалог доступен' : 'Диалог недоступен'}</span>
    <span className="customer-record-id">Диалог: {dialog.dialogId}</span></div>;
}
function CustomerSummary({customer, title}: {customer: SelectedCustomer; title: string}) {
  return <section className="customer-telegram-summary" aria-label={title}><h3>{title}</h3>
    <dl><dt>Клиент</dt><dd>{customer.firstName} {customer.lastName}</dd>
      <dt>Телефоны</dt><dd>{customer.phones.length ? customer.phones.join(' · ') : 'Телефон не указан'}</dd>
      <dt>Telegram</dt><dd>{customer.telegram.length ? <ul>{customer.telegram.map(d => <li key={d.dialogId}><DialogInfo dialog={d}/></li>)}</ul> : 'Связанных диалогов нет'}</dd>
    </dl></section>;
}

// Presentation only. The page supplies scoped memory fields; Workspace owns all lifecycle.
// Opening, catalog search, prepare, confirm, rebase and exact retry stay separate actions.
export function CustomerTelegramView({session, input}: {session: Actions; input: TelegramInput}) {
  const snapshot = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), prefix = useId(), lease = session.lease;
  if (['closed','inactive','disposed','denied'].includes(snapshot.phase)) return null;
  const close = <Button tone="quiet" onClick={() => session.close(lease)}>Закрыть контакты</Button>;
  const editor = snapshot.editor;
  if (snapshot.phase !== 'ready' || !editor?.base) return <section className="customer-telegram" aria-label="Telegram-контакты"><h2>Telegram-контакты</h2>
    <p role={snapshot.phase === 'loading' ? 'status' : 'alert'}>{snapshot.phase === 'loading' ? 'Загружаем контакты…' :
      snapshot.phase === 'not_found' ? 'Карточка не найдена. Она могла стать недоступной.' : 'Не удалось загрузить контакты. Повторите загрузку.'}</p>
    <div className="customer-telegram-actions">{snapshot.phase !== 'loading' && <Button onClick={() => void session.reload(lease)}>Повторить загрузку</Button>}{close}</div>
  </section>;
  const customer = editor.base, proposal = editor.proposal, catalog = snapshot.catalog;
  const matching = input.query === catalog.query, choosing = editor.phase === 'editing';
  const selected = matching && catalog.phase === 'ready' ? catalog.dialogs.find(d => d.dialogId === input.choice) : undefined;
  const eligible = selected && (selected.linkedCustomerId === null || selected.linkedCustomerId === customer.id) &&
    !customer.telegram.some(d => d.dialogId === selected.dialogId) && customer.telegram.length < 32;
  const normalized = input.query.trim().normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
  const invalidQuery = /[\u0000-\u001f\u007f]/.test(input.query.trim()) || normalized.length === 1;
  return <section className="customer-telegram" aria-label="Telegram-контакты"><h2>Telegram-контакты</h2>
    {editor.phase === 'conflict' && editor.current ? <>
      <p role="alert">Карточку изменил другой сотрудник. Сравните версии. Для новой операции примите текущую карточку.</p>
      <CustomerSummary customer={customer} title={`Исходная карточка · версия ${customer.version}`}/>
      <CustomerSummary customer={editor.current} title={`Текущая карточка · версия ${editor.current.version}`}/>
      {proposal && <section aria-label="Моё изменение"><h3>Моё изменение · {proposal.kind === 'link' ? 'связать' : 'отвязать'}</h3><DialogInfo dialog={proposal.dialog}/></section>}
      <div className="customer-telegram-actions"><Button onClick={() => session.acceptCurrent(lease)}>Принять текущую карточку</Button></div>
    </> : choosing ? <>
      <p className="customer-telegram-customer"><strong>{customer.firstName} {customer.lastName}</strong></p>
      <p className="secondary">{customer.phones.length ? customer.phones.join(' · ') : 'Телефон не указан'}</p>
      <section aria-label="Связанные диалоги"><h3>Связанные диалоги</h3>
        {customer.telegram.length ? <ul className="customer-telegram-links">{customer.telegram.map(d => <li key={d.dialogId}><DialogInfo dialog={d}/>
          <Button tone="secondary" aria-label={`Подготовить отвязку: ${name(d)}, диалог ${d.dialogId}`} onClick={() => session.prepareUnlink(d.dialogId,lease)}>Подготовить отвязку</Button></li>)}</ul> : <p>Связанных диалогов нет.</p>}
      </section>
      {customer.telegram.length < 32 ? <section aria-label="Добавление диалога"><h3>Добавить диалог</h3>
        <form className="customer-telegram-search" noValidate onSubmit={event => {event.preventDefault(); if (catalog.phase !== 'loading') void session.searchDialogs(input.query,lease);}}>
          <div className="customer-telegram-field"><label htmlFor={`${prefix}-query`}>Имя или username (без @)</label>
            <input id={`${prefix}-query`} value={input.query} maxLength={200} autoComplete="off" disabled={catalog.phase === 'loading'}
              aria-invalid={matching && catalog.phase === 'error' && invalidQuery} aria-describedby={`${prefix}-help`}
              onChange={event => input.change('query',event.currentTarget.value)}/></div>
          <Button type="submit" aria-disabled={catalog.phase === 'loading'}>Найти диалоги</Button>
        </form>
        <p id={`${prefix}-help`} role={matching && catalog.phase === 'error' ? 'alert' : catalog.phase === 'loading' || catalog.phase === 'empty' ? 'status' : undefined}
          className={matching && catalog.phase === 'error' ? 'customer-error' : 'secondary'}>
          {catalog.phase === 'loading' ? 'Ищем диалоги…' : matching && catalog.phase === 'error' ? invalidQuery ?
            'Введите не менее двух символов или оставьте запрос пустым.' : 'Не удалось загрузить диалоги. Повторите поиск.' : matching && catalog.phase === 'empty' ?
            'Диалоги не найдены. Уточните имя или username.' : 'Пустой запрос покажет первые 20 диалогов.'}</p>
        {matching && catalog.phase === 'ready' && <>
          {catalog.hasMore && <p role="status">Есть другие диалоги. Уточните имя или username.</p>}
          <div className="customer-telegram-field"><label htmlFor={`${prefix}-dialog`}>Диалог для связи</label>
            <Select id={`${prefix}-dialog`} value={selected?.dialogId ?? ''} options={[{value:'',label:'Выберите диалог'},...catalog.dialogs.map(d => ({
              value:d.dialogId,label:option(d,customer),disabled:d.linkedCustomerId !== null && d.linkedCustomerId !== customer.id || customer.telegram.some(old => old.dialogId === d.dialogId)}))]}
              onChange={value => input.change('choice',value)}/></div>
          {selected && <div className="customer-telegram-choice"><DialogInfo dialog={selected}/></div>}
          <div className="customer-telegram-actions"><Button disabled={!eligible} onClick={() => {if (eligible) session.prepareLink(selected.dialogId,lease);}}>Подготовить связь</Button></div>
        </>}
      </section> : <p role="status">Достигнут предел 32 связанных диалогов. Перед добавлением отвяжите ненужный.</p>}
      {editor.issue === 'validation' && <p role="alert" className="customer-error">Диалог нельзя связать с этой карточкой. Проверьте выбранный диалог и текущие связи.</p>}
      <div className="customer-telegram-actions">{close}</div>
    </> : <>
      <p role={editor.phase === 'unknown' || editor.phase === 'rejected' ? 'alert' : 'status'}>{editor.phase === 'confirming' ?
        proposal?.kind === 'link' ? 'Связать диалог с клиентом?' : 'Отвязать диалог от клиента?' : editor.phase === 'saving' ? 'Сохраняем изменение…' :
        editor.phase === 'unknown' ? 'Результат изменения неизвестен. Повторите ту же команду без дублирования.' : editor.phase === 'applied' ?
        `Изменение подтверждено · версия ${editor.appliedVersion}. Для актуальных связей загрузите текущие контакты.` : 'Изменение отклонено. Загрузите текущие контакты перед новой операцией.'}</p>
      <p><strong>{customer.firstName} {customer.lastName}</strong></p>
      {proposal && <section aria-label="Запрошенное изменение"><h3>{proposal.kind === 'link' ? 'Связать диалог' : 'Отвязать диалог'}</h3><DialogInfo dialog={proposal.dialog}/></section>}
      <div className="customer-telegram-actions">
        {editor.phase === 'confirming' && <><Button onClick={() => void session.confirm(lease)}>{proposal?.kind === 'link' ? 'Связать диалог' : 'Отвязать диалог'}</Button>
          <Button tone="secondary" onClick={() => session.back(lease)}>Вернуться к контактам</Button>{close}</>}
        {editor.phase === 'unknown' && <Button onClick={() => void session.retry(lease)}>Повторить ту же команду</Button>}
        {['applied','rejected'].includes(editor.phase) && <><Button onClick={() => void session.reload(lease)}>Загрузить текущие контакты</Button>{close}</>}
      </div>
    </>}
  </section>;
}
