import { useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { Button } from '../components/controls.js';
import type { StockRequestCommandSession, StockRequestCommandState } from './command-session.js';

const quantityInvalid = (raw: string, maximum: number) => !/^[0-9]+$/.test(raw) || !Number.isInteger(Number(raw)) || Number(raw) > maximum;
const unit = (value: string | null) => value === 'piece' ? 'шт.' : value === 'sheet' ? 'листов' : 'Единица не указана';

// Presentation only. The accepted owner retains absolute raw totals and exact retry bytes.
export function StockRequestProgress({ commands, state, lease, receipt, headingRef, onTransition, onClose }: {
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
  const input = state.progressInput === 'awaiting_base' ? null : state.progressInput;
  const invalid = state.issue === 'validation';
  const commentInvalid = invalid && (input?.comment.length ?? 0) > 2000;
  const proposal = state.proposal?.command.type === 'stock.request.progress' ? state.proposal.command.payload : null;
  const totals = proposal?.fulfilled as {lineId: string; quantity: number}[] | undefined;
  return <section className="stock-request-page" aria-label="Отметка выполнения заявки">
    <h2 ref={headingRef} tabIndex={-1}>{state.phase === 'applied' ? 'Выполнение отмечено' : 'Отметить выполненное количество'}</h2>
    <p className="secondary">ID заявки: {state.targetId}{state.base && !['applied', 'conflict'].includes(state.phase) ? ` · версия ${state.base.version}` : ''}</p>
    {editing && !terminal && input && <form className="stock-request-create" noValidate onSubmit={event => {
      event.preventDefault(); invoke(() => { setDiscard(false); commands.prepareProgress(lease); }, true);
    }}>
      <p className="stock-request-notice">Укажите всего выполненное по каждой позиции, не добавку к прежней отметке. Это не приёмка и не наличие товара. Заявка останется открытой до отдельного закрытия или отмены.</p>
      {state.base!.data.lines.map((line, index) => {
        const row = input.fulfilled.find(row => row.lineId === line.id);
        const id = 'stock-progress-quantity-' + index;
        const error = invalid && quantityInvalid(row?.quantity ?? '', line.quantity);
        return <div key={line.id} className="stock-request-create-line">
          <div><h3 id={id + '-name'}>{line.name}</h3>{line.description && <p className="stock-request-comment">{line.description}</p>}
            <p className="secondary">Запрошено: {line.quantity.toLocaleString('ru-RU')} · ранее отмечено: {line.reportedFulfilledQuantity.toLocaleString('ru-RU')} · {unit(line.unit)}</p></div>
          <div><label id={id + '-label'} htmlFor={id}>Всего выполнено</label><input id={id} type="text" inputMode="numeric" value={row?.quantity ?? ''}
            aria-labelledby={id + '-label ' + id + '-name'}
            aria-invalid={error} aria-describedby={error ? id + '-error' : undefined}
            onChange={event => invoke(() => { setDiscard(false); commands.setProgressInput({ ...input,
              fulfilled: input.fulfilled.map(item => item.lineId === line.id ? { ...item, quantity: event.target.value } : item) }, lease); })}/>
            {error && <p id={id + '-error'} role="alert" className="stock-request-field-error">Введите целое количество от 0 до {line.quantity.toLocaleString('ru-RU')}. Ввод сохранён.</p>}</div>
        </div>;
      })}
      <div><label htmlFor="stock-progress-comment">Комментарий (необязательно)</label><textarea id="stock-progress-comment" rows={4} value={input.comment}
        aria-invalid={commentInvalid} aria-describedby={commentInvalid ? 'stock-progress-comment-error' : undefined}
        onChange={event => invoke(() => { setDiscard(false); commands.setProgressInput({ ...input, comment: event.target.value }, lease); })}/>
        {commentInvalid && <p id="stock-progress-comment-error" role="alert" className="stock-request-field-error">Комментарий — не больше 2 000 символов. Ввод сохранён.</p>}</div>
      {invalid && !commentInvalid && !state.base!.data.lines.some(line => quantityInvalid(input.fulfilled.find(row => row.lineId === line.id)?.quantity ?? '', line.quantity)) &&
        <p role="alert" className="stock-request-field-error">Не удалось проверить отметки. Ввод сохранён; заново проверьте количества.</p>}
      <div className="stock-request-create-actions"><Button type="submit">Проверить отметки</Button>
        <Button tone="quiet" ref={discardTrigger} onClick={() => invoke(() => setDiscard(true))}>Отменить ввод</Button></div>
      {discard && <div className="stock-request-notice"><p>Закрыть форму и удалить введённые количества и комментарий?</p><div className="stock-request-create-actions">
        <Button tone="secondary" onClick={() => invoke(onClose, true)}>Очистить и закрыть</Button>
        <Button tone="quiet" onClick={event => invoke(() => {
          if (document.activeElement === event.currentTarget) discardTrigger.current?.focus();
          if (live()) setDiscard(false);
        })}>Продолжить ввод</Button></div></div>}
    </form>}
    {editing && terminal && <><p role="status">Заявка уже завершена. Изменить отметки выполнения нельзя.</p>
      <Button tone="secondary" onClick={() => invoke(onClose, true)}>К списку заявок</Button></>}
    {proposal && state.phase !== 'applied' && <><h3>Новые общие количества</h3><ul className="stock-request-lines">{totals!.map(row => {
      const line = state.base?.data.lines.find(line => line.id === row.lineId);
      return <li key={row.lineId}><h4>{line?.name ?? row.lineId}</h4><p>Всего выполнено: {row.quantity.toLocaleString('ru-RU')} · {unit(line?.unit ?? null)}</p></li>;
    })}</ul><p className="stock-request-comment">{proposal.comment as string || 'Без комментария'}</p></>}
    {state.phase === 'confirming' && <><p className="stock-request-notice">Проверьте общие количества. Эти отметки не меняют остатки и не закрывают заявку.</p>
      <div className="stock-request-create-actions"><Button onClick={() => invoke(() => commands.confirm(lease), true)}>Подтвердить отметки</Button>
        <Button tone="secondary" onClick={() => invoke(() => commands.back(lease), true)}>Изменить количества</Button></div></>}
    {state.phase === 'saving' && <p role="status">Сохраняем отметки… Дождитесь результата, не отправляйте новую отметку.</p>}
    {state.phase === 'unknown' && <><p role="alert">Результат неизвестен. Отметки могли сохраниться. Повторите ту же отправку, чтобы получить результат без дубля.</p>
      <Button onClick={() => invoke(() => commands.retry(lease), true)}>Повторить ту же отправку</Button></>}
    {state.phase === 'applied' && <><p role="status">Сервер подтвердил отметки выполнения. Заявка не закрыта автоматически. Квитанция может быть не последней версией заявки.</p>
      <Button tone="secondary" onClick={() => invoke(() => commands.reload(lease), true)}>Загрузить текущую заявку</Button></>}
    {state.phase === 'conflict' && <><p role="alert">Конфликт версии (409). Эти отметки не применены. Загрузите текущую заявку, сверьте общие количества, затем проверьте и подтвердите заново. Версия из ответа тоже может быть устаревшей.</p>
      <h3>Версия из ответа сервера</h3><Button tone="secondary" onClick={() => invoke(() => commands.reload(lease), true)}>Загрузить текущую заявку</Button></>}
    {state.phase === 'loading' && <p role="status">Загружаем текущую заявку…</p>}
    {state.phase === 'rejected' && <p role="alert">{state.issue === 'IDEMPOTENCY_MISMATCH' ? 'Сервер отклонил повтор: данные отправки не совпали. Не повторяйте её с другим содержимым.' : state.issue === 'NOT_FOUND' ? 'Заявка не найдена. Отметки не изменены.' : 'Сервер отклонил отметки выполнения.'} Ввод сохранён.</p>}
    {['error', 'not_found'].includes(state.phase) && <p role="alert">{state.phase === 'not_found' ? 'Текущая заявка не найдена.' : 'Не удалось загрузить текущую заявку.'} Новая отправка не выполнена. Ввод сохранён.</p>}
    {['error', 'not_found', 'rejected'].includes(state.phase) && state.targetId && <Button tone="secondary" onClick={() => invoke(() => commands.reload(lease), true)}>Повторить загрузку текущей заявки</Button>}
    {['applied', 'rejected', 'error', 'not_found'].includes(state.phase) && <Button tone="secondary" onClick={() => invoke(onClose, true)}>К списку заявок</Button>}
    {receipt}
  </section>;
}
