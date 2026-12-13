import { useId, useState } from 'react';
import { Checkbox } from '@gravity-ui/uikit';
import { Button } from '../components/controls.js';
import { canRequestExecution, executionActions } from './execution.js';
import type { ExecutionAction } from './execution.js';
import type { OrderEditorSession } from './session.js';

type Actions = OrderEditorSession['actions'];
const labels = {
  'fulfillment.admit': 'В сборку',
  'fulfillment.admit.unpaid': 'Допустить к исполнению без оплаты',
  'fulfillment.take': 'Начать выполнение',
  'fulfillment.continue': 'Продолжить заказ',
};
const events = { admit: 'Допуск к сборке', admit_unpaid: 'Допуск без оплаты',
  take: 'Начало выполнения', continue: 'Смена исполнителя' };
const stages = { draft: 'Черновик', agreed: 'Согласован', ready_for_assembly: 'К сборке',
  executing: 'В исполнении', cancelled: 'Отменён' };
const admission = { paid: 'По подтверждённой оплате', delivery_pending: 'Товары оплачены, доставка уточняется',
  unpaid: 'Допущен к исполнению без оплаты' };

export function OrderExecution({ session, state }: { session: Actions; state: Actions['snapshot'] }) {
  const id = useId();
  const [choice, choose] = useState<ExecutionAction | null>(null);
  const [comment, changeComment] = useState('');
  const [delivery, setDelivery] = useState(false);
  const lease = session.lease;
  const live = () => !!lease && session.lease === lease;
  const current = state.execution;
  const locked = state.phase !== 'editing' || !lease;
  const name = (user: string) => user === session.actorId ? 'Вы' : user;
  const options = session.canWrite && current
    ? executionActions.filter(action => canRequestExecution(action, current, session.actorId, session.canExecute)) : [];
  const pendingDelivery = state.current?.pricing?.calculation.snapshot.totalMinor === null;
  const admit = choice === 'fulfillment.admit' || choice === 'fulfillment.admit.unpaid';
  function select(action: ExecutionAction | null) {
    if (!live() || locked) return;
    choose(action);
    changeComment('');
    setDelivery(false);
  }
  return <section className="order-summary order-execution" aria-label="Выполнение заказа">
    <h3>Выполнение</h3>
    {current ? <>
      <dl className="order-summary-facts">
        <dt>Статус</dt><dd>{current.stage === 'ready_for_assembly' && current.basis === 'unpaid'
          ? 'К исполнению' : stages[current.stage]}</dd>
        <dt>Исполнитель</dt><dd>{current.executorId ? name(current.executorId) : 'Не назначен'}</dd>
        {current.basis && <><dt>Допуск</dt><dd>{admission[current.basis]}</dd></>}
        {current.communicationOwnerId && <><dt>Ответственный за общение</dt><dd>{name(current.communicationOwnerId)}</dd></>}
        {current.actualAssemblerIds.length > 0 && <>
          <dt>{current.actualAssemblerIds.length === 1 ? 'Фактический сборщик' : 'Фактические сборщики'}</dt>
          <dd>{current.actualAssemblerIds.map(name).join(', ')}</dd>
        </>}
      </dl>
      {!choice && <div className="order-editor-actions">
        {options.map(action => <Button key={action} tone={action === 'fulfillment.admit.unpaid' ? 'quiet' : 'secondary'}
          disabled={locked} onClick={() => select(action)}>{labels[action]}</Button>)}
      </div>}
      {choice && options.includes(choice) && !locked && <form className="order-editor-confirm" aria-label={labels[choice]}
        onSubmit={event => {
          event.preventDefault();
          if (live() && (!admit || !pendingDelivery || delivery))
            void session.confirmExecution(choice, current, { comment: comment.trim(), deliveryPending: delivery }, lease);
        }}>
        <h4>{labels[choice]}?</h4>
        {choice === 'fulfillment.admit.unpaid' && <p>Допуск сохранится в истории. Для сборки требуется полная подтверждённая оплата.</p>}
        {choice === 'fulfillment.continue' && <p>Вы станете исполнителем. История выполнения сохранится.</p>}
        {admit && pendingDelivery && <Checkbox size="xl" checked={delivery} onUpdate={setDelivery}>
          Стоимость доставки ещё уточняется
        </Checkbox>}
        {(choice === 'fulfillment.continue' || choice === 'fulfillment.admit.unpaid') &&
          <div className="order-editor-field"><label htmlFor={id}>Комментарий</label>
            <textarea id={id} rows={2} maxLength={900} value={comment} onChange={event => changeComment(event.currentTarget.value)}/>
          </div>}
        <div className="order-editor-actions">
          <Button type="submit" disabled={admit && pendingDelivery && !delivery}>Подтвердить</Button>
          <Button tone="quiet" onClick={() => select(null)}>Отмена</Button>
        </div>
      </form>}
      {!choice && <div className="order-editor-actions">
        <Button tone="quiet" disabled={locked} onClick={() => { if (live()) void session.loadExecution(lease); }}>Обновить выполнение</Button>
        <Button tone="quiet" disabled={locked} onClick={() => { if (live()) void session.loadExecutionHistory(lease); }}>История выполнения</Button>
      </div>}
      {state.executionHistory && <>
        <h4>История выполнения</h4>
        {state.executionHistory.events.length === 0 ? <p>Событий пока нет.</p> :
          <ol className="order-summary-items">{state.executionHistory.events.map(event => <li key={event.version}>
            <strong>{events[event.action]}</strong><span>{name(event.actorId)}</span>
            <time dateTime={event.occurredAt}>{new Date(event.occurredAt).toLocaleString('ru-RU')}</time>
            {event.comment && <span>{event.comment}</span>}
          </li>)}</ol>}
        {state.executionHistory.hasMore && <div className="order-editor-actions">
          <Button tone="quiet" disabled={locked || !!choice}
            onClick={() => { if (live()) void session.loadExecutionHistory(lease, true); }}>Следующие события</Button>
        </div>}
      </>}
    </> : <div className="order-editor-actions">
      <Button tone="secondary" disabled={locked} onClick={() => { if (live()) void session.loadExecution(lease); }}>Показать выполнение</Button>
    </div>}
  </section>;
}
