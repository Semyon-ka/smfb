import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { Button } from '../components/controls.js';
import type { StockRequestCommandSession, StockRequestCommandState } from './command-session.js';
import type { StockRequestCreateInput } from './create-input.js';
import { canonicalDeadline, deadlineDisplay, deadlineInput } from './create-form-values.js';
import { uuid } from '../../stock/requests/schema.js';
import { StockRequestCreateCatalog } from './create-catalog.js';
import type { CreateCatalog } from './create-catalog.js';

type Commands = StockRequestCommandSession['actions'];
// All callbacks capture both THIS state and THIS lease. Even same-scope close/reopen, a new
// proposal or a reentrant publication cannot make an old handler act on a different draft.
export function StockRequestCreate({ commands, state, lease, receipt, headingRef, onTransition, catalog }: {
  commands: Commands; state: StockRequestCommandState; lease: object; receipt: ReactNode; headingRef: Ref<HTMLHeadingElement>; onTransition: () => void;
  catalog?: CreateCatalog;
}) {
  const [discard, setDiscard] = useState(false);
  const [catalogLine, setCatalogLine] = useState<string | null>(null);
  const choiceFocus = useRef<{ source: Element; lineId: string; lease: object } | null>(null);
  useLayoutEffect(() => {
    const pending = choiceFocus.current; choiceFocus.current = null;
    if (!pending || commands.lease !== pending.lease || commands.snapshot !== state || state.phase !== 'editing' || state.base !== null) return;
    if (document.activeElement !== pending.source && document.activeElement !== document.body) return;
    // Explicit dismissal/choice replaces the focused Popup. Return to its non-text trigger;
    // no response-driven focus, no input autofocus and no theft after user Tab/pointer-away.
    document.getElementById(`stock-create-${pending.lineId}-choose`)?.focus();
  });
  const closeCatalog = (lineId: string) => {
    if (document.activeElement) choiceFocus.current = { source: document.activeElement, lineId, lease };
    setCatalogLine(null);
  };
  const live = () => commands.lease === lease && commands.snapshot === state;
  const invoke = (work: () => unknown, transition = false) => { if (live()) { if (transition) onTransition(); work(); } };
  const raw = state.createInput;
  const edit = (next: StockRequestCreateInput) => invoke(() => { setDiscard(false); commands.setCreateInput(next, lease); });
  if (state.phase === 'editing' && raw && state.base === null) {
    const invalid = state.issue === 'validation';
    const deadlineError = invalid && raw.neededAt !== '' && !canonicalDeadline(raw.neededAt);
    const fieldInvalid = raw.lines.length === 0 || raw.lines.some(line => (line.productId === null ? !line.name.trim() || line.name.length > 200 : !uuid(line.productId)) ||
      line.description.length > 1000 || !/^[0-9]+$/.test(line.quantity) || Number(line.quantity) < 1 || Number(line.quantity) > 2147483647) ||
      raw.comment.length > 2000 || raw.neededAt !== '' && !canonicalDeadline(raw.neededAt);
    return <section className="stock-request-page" aria-label="Новая заявка">
      <h2 ref={headingRef} tabIndex={-1}>Новая заявка на товар</h2>
      <p className="secondary">Выберите товар из каталога или введите название. Заявка не меняет остатки.</p>
      <form className="stock-request-create" noValidate onSubmit={event => { event.preventDefault(); invoke(() => { setDiscard(false); commands.prepareCreate(lease); }, true); }}>
        <ol className="stock-request-lines">{raw.lines.map((line, index) => {
          const prefix = `stock-create-${line.id}`;
          const nameError = invalid && (line.productId === null ? !line.name.trim() || line.name.length > 200 : !uuid(line.productId));
          const quantityError = invalid && (!/^[0-9]+$/.test(line.quantity) || Number(line.quantity) < 1 || Number(line.quantity) > 2147483647);
          const descriptionError = invalid && line.description.length > 1000;
          const update = (change: Partial<typeof line>) => edit({ ...raw, lines: raw.lines.map(item => item.id === line.id ? { ...item, ...change } : item) });
          return <li key={line.id}>
            <div className="stock-request-heading"><h3>Позиция {index + 1}</h3>
              <Button tone="quiet" disabled={raw.lines.length === 1} aria-label={`Удалить позицию ${index + 1}`}
                onClick={() => edit({ ...raw, lines: raw.lines.filter(item => item.id !== line.id) })}>Удалить позицию</Button></div>
            <div className="stock-request-create-line">
              <div>{line.productId === null ? <><label htmlFor={`${prefix}-name`}>Товар</label><input id={`${prefix}-name`} value={line.name} aria-invalid={nameError}
                aria-describedby={nameError ? `${prefix}-name-error` : undefined} onChange={event => update({ name: event.target.value })}/>
                {nameError && <p id={`${prefix}-name-error`} className="stock-request-field-error">Введите название: от 1 до 200 символов.</p>}</> :
                <div className="stock-request-catalog-choice"><p>{line.name || 'Товар из каталога'}</p><p className="secondary">Из каталога · ID {line.productId}</p>
                  {nameError && <p className="stock-request-field-error">Выберите товар заново или введите название вручную.</p>}
                  <Button tone="quiet" onClick={() => invoke(() => { closeCatalog(line.id); update({ productId: null }); })}>Ввести название</Button></div>}
                {catalog && <Button id={`${prefix}-choose`} tone="secondary" onClick={() => invoke(() => {
                  if (catalog.actions.lease !== catalog.lease || catalog.actions.snapshot !== catalog.state) return;
                  setCatalogLine(line.id); catalog.actions.editCatalog(catalog.state.catalog.query, catalog.lease);
                })}>{line.productId === null ? 'Выбрать из каталога' : 'Изменить товар'}</Button>}</div>
              <div><label htmlFor={`${prefix}-quantity`}>Количество</label><input id={`${prefix}-quantity`} inputMode="numeric" value={line.quantity}
                aria-invalid={quantityError} aria-describedby={quantityError ? `${prefix}-quantity-error` : undefined} onChange={event => update({ quantity: event.target.value })}/>
                {quantityError && <p id={`${prefix}-quantity-error`} className="stock-request-field-error">Целое число от 1 до 2 147 483 647.</p>}</div>
            </div>
            {catalog && catalogLine === line.id && <StockRequestCreateCatalog catalog={catalog} liveDraft={live}
              onClose={() => invoke(() => closeCatalog(line.id))} onChoose={product => invoke(() => {
                closeCatalog(line.id); update({ productId: product.id, name: product.name });
              })}/>}
            <div><label htmlFor={`${prefix}-description`}>Описание (необязательно)</label><textarea id={`${prefix}-description`} rows={2} value={line.description}
              aria-invalid={descriptionError} aria-describedby={descriptionError ? `${prefix}-description-error` : undefined} onChange={event => update({ description: event.target.value })}/>
              {descriptionError && <p id={`${prefix}-description-error`} className="stock-request-field-error">Описание — не более 1 000 символов.</p>}</div>
          </li>;
        })}</ol>
        <Button tone="secondary" disabled={raw.lines.length >= 50} onClick={() => invoke(() => edit({ ...raw, lines: [...raw.lines,
          { id: crypto.randomUUID(), productId: null, name: '', description: '', quantity: '' }] }))}>Добавить позицию</Button>
        <div><label htmlFor="stock-create-deadline">Нужно к (UTC, необязательно)</label><input id="stock-create-deadline" value={deadlineDisplay(raw.neededAt)}
          placeholder="ДД.ММ.ГГГГ ЧЧ:ММ" aria-invalid={deadlineError} aria-describedby={`stock-create-deadline-help${deadlineError ? ' stock-create-deadline-error' : ''}`}
          onChange={event => edit({ ...raw, neededAt: deadlineInput(event.target.value) })}/>
          <p id="stock-create-deadline-help" className="secondary">ДД.ММ.ГГГГ ЧЧ:ММ, время UTC. Оставьте пустым, если срок не задан.</p>
          {deadlineError && <p id="stock-create-deadline-error" className="stock-request-field-error">Проверьте дату и время UTC: ДД.ММ.ГГГГ ЧЧ:ММ.</p>}</div>
        <div><label htmlFor="stock-create-comment">Комментарий (необязательно)</label><textarea id="stock-create-comment" rows={3} value={raw.comment}
          aria-invalid={invalid && raw.comment.length > 2000} aria-describedby={invalid && raw.comment.length > 2000 ? 'stock-create-comment-error' : undefined}
          onChange={event => edit({ ...raw, comment: event.target.value })}/>
          {invalid && raw.comment.length > 2000 && <p id="stock-create-comment-error" className="stock-request-field-error">Комментарий — не более 2 000 символов.</p>}</div>
        {invalid && <p role="alert">{fieldInvalid ? 'Исправьте выделенные поля.' : 'Слишком много текста в заявке. Сократите описания или число позиций.'} Ввод сохранён.</p>}
        <div className="stock-request-create-actions"><Button type="submit">Проверить заявку</Button>
          <Button tone="quiet" onClick={() => invoke(() => setDiscard(true))}>Отменить создание</Button></div>
        {discard && <div className="stock-request-notice"><p>Закрыть форму и удалить введённые данные?</p><div className="stock-request-create-actions">
          <Button tone="secondary" onClick={() => invoke(() => commands.close(lease), true)}>Очистить и закрыть</Button>
          <Button tone="quiet" onClick={() => invoke(() => setDiscard(false))}>Продолжить ввод</Button></div></div>}
      </form>
    </section>;
  }
  const proposal = state.proposal;
  const pending = state.phase === 'saving', unknown = state.phase === 'unknown';
  const closeAllowed = ['applied', 'rejected', 'error', 'not_found'].includes(state.phase);
  return <section className="stock-request-page" aria-label="Проверка новой заявки">
    <h2 ref={headingRef} tabIndex={-1}>{state.phase === 'applied' ? 'Заявка создана' : 'Проверка заявки'}</h2>
    {proposal?.command.type === 'stock.request.create' && state.phase !== 'applied' && <>
      {state.phase === 'conflict' && <h3>Ваша отправка</h3>}
      <ol className="stock-request-lines">{(proposal.command.payload.lines as readonly Readonly<{ id: string; productId: string | null; name: string; description: string; quantity: number }>[]).map((line, index) => <li key={line.id}>
        <h3>Позиция {index + 1} · {line.productId === null ? line.name : raw?.lines.find(item => item.id === line.id)?.name || 'Товар из каталога'}</h3>
        {line.productId !== null && <p className="secondary">Из каталога · ID {line.productId}. Название при выборе; актуальное название и единицу определит сервер.</p>}
        <p>Количество: {line.quantity.toLocaleString('ru-RU')} · {line.productId === null ? 'Единица не указана' : 'Единицу подтвердит сервер'}</p>
        <p className="stock-request-comment">{line.description || 'Без описания'}</p>
      </li>)}</ol>
      <p>Нужно к: {proposal.command.payload.neededAt ? `${deadlineDisplay(proposal.command.payload.neededAt as string)} UTC` : 'Срок не задан'}</p>
      <p className="stock-request-comment">Комментарий: {proposal.command.payload.comment as string || 'Без комментария'}</p>
    </>}
    {state.phase === 'confirming' && <><p className="stock-request-notice">Проверьте все позиции. После подтверждения будет создана открытая заявка. Остатки не изменятся.</p>
      <div className="stock-request-create-actions"><Button onClick={() => invoke(() => commands.confirm(lease))}>Создать заявку</Button>
        <Button tone="secondary" onClick={() => invoke(() => commands.back(lease), true)}>Изменить ввод</Button></div></>}
    {pending && <p role="status">Создаём заявку… Не отправляйте новую: результат ещё не получен.</p>}
    {unknown && <><p role="alert">Результат неизвестен. Заявка могла быть создана. Повторите ту же отправку, чтобы получить её результат без новой заявки.</p>
      <Button onClick={() => invoke(() => commands.retry(lease))}>Повторить ту же отправку</Button></>}
    {state.phase === 'applied' && <><p role="status">Сервер подтвердил создание. Квитанция может быть не последней версией заявки.</p>{receipt}</>}
    {state.phase === 'conflict' && <><p role="alert">Конфликт версии (409). Эта отправка не применена. Ниже — версия из ответа сервера; она тоже может быть устаревшей. Не отправляйте новую заявку автоматически.</p><h3>Версия из ответа сервера</h3>{receipt}
      <Button tone="secondary" onClick={() => invoke(() => commands.reload(lease), true)}>Загрузить текущую заявку</Button></>}
    {state.phase === 'loading' && <p role="status">Загружаем текущую заявку…</p>}
    {state.phase === 'editing' && state.base !== null && <><p role="status">Текущая заявка загружена. Изменение заявки здесь пока недоступно.</p>{receipt}
      <Button tone="secondary" onClick={() => invoke(() => commands.close(lease), true)}>К списку заявок</Button></>}
    {state.phase === 'rejected' && <p role="alert">{state.issue === 'IDEMPOTENCY_MISMATCH' ? 'Сервер отклонил повтор: данные отправки не совпали. Не повторяйте её с другим содержимым.' : state.issue === 'NOT_FOUND' ? 'Связанная запись не найдена. Заявка не создана.' : 'Сервер отклонил данные. Заявка не создана.'}</p>}
    {(state.phase === 'error' || state.phase === 'not_found') && <p role="alert">{state.phase === 'not_found' ? 'Текущая заявка не найдена.' : 'Не удалось загрузить текущую заявку.'} Новая отправка не выполнена.</p>}
    {(state.phase === 'error' || state.phase === 'not_found') && state.targetId && <Button tone="secondary" onClick={() => invoke(() => commands.reload(lease), true)}>Повторить загрузку текущей заявки</Button>}
    {closeAllowed && <Button tone="secondary" onClick={() => invoke(() => commands.close(lease), true)}>К списку заявок</Button>}
  </section>;
}
