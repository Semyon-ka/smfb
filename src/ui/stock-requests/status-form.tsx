import { useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { Button, Select } from '../components/controls.js';
import type { StockRequestCommandSession, StockRequestCommandState } from './command-session.js';

const labels: Record<string, string> = { open: 'Открыта', in_progress: 'В работе', closed: 'Закрыта', cancelled: 'Отменена' };

// Presentation only. The accepted owner retains raw input, fresh base and exact retry bytes.
export function StockRequestStatus({ commands, state, lease, receipt, headingRef, onTransition, onClose }: {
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
  const terminal = state.base !== null && ['closed', 'cancelled'].includes(state.base.data.status);
  const editing = state.phase === 'editing' && state.base !== null;
  const allowed = state.base?.data.status === 'open' ? ['in_progress', 'closed', 'cancelled'] : terminal ? [] : ['closed', 'cancelled'];
  const input = state.stateInput;
  const invalid = state.issue === 'validation';
  const statusInvalid = invalid && !allowed.includes(input?.status ?? '');
  const commentInvalid = invalid && (input?.comment.length ?? 0) > 2000;
  const proposal = state.proposal?.command.type === 'stock.request.state' ? state.proposal.command.payload : null;
  return <section className="stock-request-page" aria-label="Изменение статуса заявки">
    <h2 ref={headingRef} tabIndex={-1}>{state.phase === 'applied' ? 'Статус изменён' : 'Изменить статус заявки'}</h2>
    <p className="secondary">ID заявки: {state.targetId}{state.base && !['applied', 'conflict'].includes(state.phase) ? ` · версия ${state.base.version}` : ''}</p>
    {editing && !terminal && input && <form className="stock-request-create" noValidate onSubmit={event => {
      event.preventDefault(); invoke(() => { setDiscard(false); commands.prepareState(lease); }, true);
    }}>
      <div><label htmlFor="stock-state-choice">Новый статус</label><Select id="stock-state-choice" value={input.status}
        options={[{ value: '', label: 'Выберите статус' }, ...allowed.map(value => ({ value, label: labels[value]! }))]}
        invalid={statusInvalid} aria-describedby={statusInvalid ? 'stock-state-choice-error' : undefined}
        onChange={status => invoke(() => { setDiscard(false); commands.setStateInput({ ...input, status }, lease); })}/>
        {statusInvalid && <p id="stock-state-choice-error" role="alert" className="stock-request-field-error">Выберите доступный новый статус. Ввод сохранён.</p>}</div>
      <div><label htmlFor="stock-state-comment">Комментарий (необязательно)</label><textarea id="stock-state-comment" rows={4} value={input.comment}
        aria-invalid={commentInvalid} aria-describedby={commentInvalid ? 'stock-state-comment-error' : undefined}
        onChange={event => invoke(() => { setDiscard(false); commands.setStateInput({ ...input, comment: event.target.value }, lease); })}/>
        {commentInvalid && <p id="stock-state-comment-error" role="alert" className="stock-request-field-error">Комментарий — не больше 2 000 символов. Ввод сохранён.</p>}</div>
      <div className="stock-request-create-actions"><Button type="submit">Проверить изменение</Button>
        <Button tone="quiet" ref={discardTrigger} onClick={() => invoke(() => setDiscard(true))}>Отменить ввод</Button></div>
      {discard && <div className="stock-request-notice"><p>Закрыть форму и удалить выбранный статус и комментарий?</p><div className="stock-request-create-actions">
        <Button tone="secondary" onClick={() => invoke(onClose, true)}>Очистить и закрыть</Button>
        <Button tone="quiet" onClick={event => invoke(() => {
          if (document.activeElement === event.currentTarget) discardTrigger.current?.focus();
          if (live()) setDiscard(false);
        })}>Продолжить ввод</Button></div></div>}
    </form>}
    {editing && terminal && <><p role="status">Заявка уже завершена. Изменить или повторить её статус нельзя.</p>
      <Button tone="secondary" onClick={() => invoke(onClose, true)}>К списку заявок</Button></>}
    {proposal && state.phase !== 'applied' && <><h3>Новый статус: {labels[proposal.status as string]}</h3>
      <p className="stock-request-comment">{proposal.comment as string || 'Без комментария'}</p></>}
    {state.phase === 'confirming' && <><p className="stock-request-notice">Проверьте заявку и новый статус. Закрытие или отмена завершит оставшуюся потребность по заявке. Приёмка и остатки не изменятся.</p>
      <div className="stock-request-create-actions"><Button onClick={() => invoke(() => commands.confirm(lease), true)}>Подтвердить статус</Button>
        <Button tone="secondary" onClick={() => invoke(() => commands.back(lease), true)}>Изменить выбор</Button></div></>}
    {state.phase === 'saving' && <p role="status">Меняем статус… Дождитесь результата, не отправляйте новое изменение.</p>}
    {state.phase === 'unknown' && <><p role="alert">Результат неизвестен. Статус мог измениться. Повторите ту же отправку, чтобы получить результат без дубля.</p>
      <Button onClick={() => invoke(() => commands.retry(lease), true)}>Повторить ту же отправку</Button></>}
    {state.phase === 'applied' && <><p role="status">Сервер подтвердил изменение статуса. Квитанция может быть не последней версией заявки.</p>
      <Button tone="secondary" onClick={() => invoke(() => commands.reload(lease), true)}>Загрузить текущую заявку</Button></>}
    {state.phase === 'conflict' && <><p role="alert">Конфликт версии (409). Это изменение не применено. Загрузите текущую заявку, затем проверьте и подтвердите выбор заново. Версия из ответа тоже может быть устаревшей.</p>
      <h3>Версия из ответа сервера</h3><Button tone="secondary" onClick={() => invoke(() => commands.reload(lease), true)}>Загрузить текущую заявку</Button></>}
    {state.phase === 'loading' && <p role="status">Загружаем текущую заявку…</p>}
    {state.phase === 'rejected' && <p role="alert">{state.issue === 'IDEMPOTENCY_MISMATCH' ? 'Сервер отклонил повтор: данные отправки не совпали. Не повторяйте её с другим содержимым.' : state.issue === 'NOT_FOUND' ? 'Заявка не найдена. Статус не изменён.' : 'Сервер отклонил изменение статуса.'} Ввод сохранён.</p>}
    {['error', 'not_found'].includes(state.phase) && <p role="alert">{state.phase === 'not_found' ? 'Текущая заявка не найдена.' : 'Не удалось загрузить текущую заявку.'} Новая отправка не выполнена. Ввод сохранён.</p>}
    {['error', 'not_found', 'rejected'].includes(state.phase) && state.targetId && <Button tone="secondary" onClick={() => invoke(() => commands.reload(lease), true)}>Повторить загрузку текущей заявки</Button>}
    {['applied', 'rejected', 'error', 'not_found'].includes(state.phase) && <Button tone="secondary" onClick={() => invoke(onClose, true)}>К списку заявок</Button>}
    {receipt}
  </section>;
}
