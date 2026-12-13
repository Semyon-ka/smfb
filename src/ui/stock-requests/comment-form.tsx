import { useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { Button } from '../components/controls.js';
import type { StockRequestCommandSession, StockRequestCommandState } from './command-session.js';

// The owner retains raw text and immutable proposals. This view does not read on mount,
// authorize by role label, save while typing, or borrow a later render's lease/state.
export function StockRequestComment({ commands, state, lease, receipt, headingRef, onTransition, onClose }: {
  commands: StockRequestCommandSession['actions']; state: StockRequestCommandState; lease: object;
  receipt: ReactNode; headingRef: Ref<HTMLHeadingElement>; onTransition: () => void; onClose: () => void;
}) {
  const [discard, setDiscard] = useState(false);
  const discardTrigger = useRef<HTMLButtonElement>(null);
  const live = () => commands.lease === lease && commands.snapshot === state;
  const invoke = (work: () => unknown, transition = false) => {
    if (!live()) return;
    if (transition) onTransition();
    if (live()) work();
  };
  const editing = state.phase === 'editing' && state.base !== null;
  const invalid = state.issue === 'validation';
  const proposal = state.proposal;
  const proposed = proposal?.command.type === 'stock.request.comment' ? proposal.command.payload.comment as string : null;
  return <section className="stock-request-page" aria-label="Комментарий к заявке">
    <h2 ref={headingRef} tabIndex={-1}>{state.phase === 'applied' ? 'Комментарий добавлен' : 'Комментарий к заявке'}</h2>
    <p className="secondary">ID заявки: {state.targetId}{state.base && state.phase !== 'applied' && state.phase !== 'conflict' ? ` · версия ${state.base.version}` : ''}</p>
    {editing && <>
      <form className="stock-request-create" noValidate onSubmit={event => { event.preventDefault(); invoke(() => { setDiscard(false); commands.prepareComment(lease); }, true); }}>
        <div><label htmlFor="stock-comment-text">Комментарий</label><textarea id="stock-comment-text" rows={4} value={state.commentInput ?? ''}
          aria-invalid={invalid} aria-describedby={invalid ? 'stock-comment-error' : undefined}
          onChange={event => invoke(() => { setDiscard(false); commands.setCommentInput(event.target.value, lease); })}/>
          {invalid && <p id="stock-comment-error" role="alert" className="stock-request-field-error">Введите комментарий: от 1 до 2 000 символов, не только пробелы. Ввод сохранён.</p>}</div>
        <div className="stock-request-create-actions"><Button type="submit">Проверить комментарий</Button>
          <Button tone="quiet" ref={discardTrigger} onClick={() => invoke(() => setDiscard(true))}>Отменить ввод</Button></div>
        {discard && <div className="stock-request-notice"><p>Закрыть форму и удалить введённый текст?</p><div className="stock-request-create-actions">
          <Button tone="secondary" onClick={() => invoke(onClose, true)}>Очистить и закрыть</Button>
          <Button tone="quiet" onClick={event => invoke(() => {
            // Local dismissal does not render Page. Return only this explicit keyboard focus,
            // then recheck the captured owner: focus handlers may synchronously revoke scope.
            if (document.activeElement === event.currentTarget) discardTrigger.current?.focus();
            if (live()) setDiscard(false);
          })}>Продолжить ввод</Button></div></div>}
      </form>
      <p className="secondary">Комментарий сохранится в истории с автором и временем. Статус и остатки не изменятся.</p>
      {receipt}
    </>}
    {proposed !== null && state.phase !== 'applied' && <><h3>Ваш комментарий</h3><p className="stock-request-comment">{proposed}</p></>}
    {state.phase === 'confirming' && <><p className="stock-request-notice">Проверьте текст и заявку. Добавление комментария не меняет статус и остатки.</p>
      <div className="stock-request-create-actions"><Button onClick={() => invoke(() => commands.confirm(lease), true)}>Добавить комментарий</Button>
        <Button tone="secondary" onClick={() => invoke(() => commands.back(lease), true)}>Изменить текст</Button></div></>}
    {state.phase === 'saving' && <p role="status">Добавляем комментарий… Дождитесь результата, не отправляйте новый.</p>}
    {state.phase === 'unknown' && <><p role="alert">Результат неизвестен. Комментарий мог быть добавлен. Повторите ту же отправку, чтобы получить результат без дубля.</p>
      <Button onClick={() => invoke(() => commands.retry(lease), true)}>Повторить ту же отправку</Button></>}
    {state.phase === 'applied' && <><p role="status">Сервер подтвердил добавление комментария. Квитанция может быть не последней версией заявки.</p>{receipt}
      <Button tone="secondary" onClick={() => invoke(() => commands.reload(lease), true)}>Загрузить текущую заявку</Button></>}
    {state.phase === 'conflict' && <><p role="alert">Конфликт версии (409). Этот комментарий не добавлен. Загрузите текущую заявку, затем проверьте и подтвердите текст заново. Версия из ответа тоже может быть устаревшей.</p>
      <h3>Версия из ответа сервера</h3>{receipt}<Button tone="secondary" onClick={() => invoke(() => commands.reload(lease), true)}>Загрузить текущую заявку</Button></>}
    {state.phase === 'loading' && <p role="status">Загружаем текущую заявку…</p>}
    {state.phase === 'rejected' && <p role="alert">{state.issue === 'IDEMPOTENCY_MISMATCH' ? 'Сервер отклонил повтор: данные отправки не совпали. Не повторяйте её с другим содержимым.' : state.issue === 'NOT_FOUND' ? 'Заявка не найдена. Комментарий не добавлен.' : 'Сервер отклонил текст. Комментарий не добавлен.'} Ввод сохранён.</p>}
    {(state.phase === 'error' || state.phase === 'not_found') && <p role="alert">{state.phase === 'not_found' ? 'Текущая заявка не найдена.' : 'Не удалось загрузить текущую заявку.'} Новая отправка не выполнена. Ввод сохранён.</p>}
    {['error', 'not_found', 'rejected'].includes(state.phase) && state.targetId && <Button tone="secondary" onClick={() => invoke(() => commands.reload(lease), true)}>Повторить загрузку текущей заявки</Button>}
    {['applied', 'rejected', 'error', 'not_found'].includes(state.phase) && <Button tone="secondary" onClick={() => invoke(onClose, true)}>К списку заявок</Button>}
  </section>;
}
