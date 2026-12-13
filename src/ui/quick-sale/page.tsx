import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import { cashRubles } from '../cash/client.js';
import { paymentMethods } from '../order-editor/payment.js';
import type { QuickSaleSession } from './session.js';
import type { ComponentInput, LineInput, PaymentInput } from './client.js';

const line = (): LineInput => ({ kind: '', description: '', quantity: '', components: [] });
const payment = (): PaymentInput => ({ amount: '', method: '', verificationBasis: '' });
function Editor({ session }: { session: QuickSaleSession['actions'] }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  const { lines, payments, total } = state.draft;
  const heading = useRef<HTMLHeadingElement>(null), focus = useRef<Element | null>(null);
  useLayoutEffect(() => { const source = focus.current; if (source && (document.activeElement === source || document.activeElement === document.body)) heading.current?.focus(); focus.current = null; }, [state.phase]);
  if (!lease || !['editing','confirming'].includes(state.phase)) return null;
  const live = () => session.lease === lease && session.snapshot === state;
  const edit = (patch: Partial<typeof state.draft>) => { if (live()) session.edit({ ...state.draft, ...patch }, lease); };
  const changeLine = (index: number, patch: Partial<LineInput>) => edit({ lines: lines.map((item, i) => i === index ? { ...item, ...patch } : item) });
  const changePayment = (index: number, patch: Partial<PaymentInput>) => edit({ payments: payments.map((item, i) => i === index ? { ...item, ...patch } : item) });
  return <section aria-labelledby="quick-sale-heading"><h3 id="quick-sale-heading" ref={heading} tabIndex={-1}>Быстрая продажа</h3>
    {state.issue === 'invalid' && <p role="alert">Проверьте позиции, состав, суммы и подтверждение получения оплаты. Сумма платежей должна совпадать с итогом.</p>}
    {state.issue === 'too_large' && <p role="alert">Продажа слишком большая для отправки. Сократите описания.</p>}
    {state.phase === 'editing' && <form onSubmit={event => { event.preventDefault(); if (live()) { focus.current = document.activeElement; session.prepare(lease); } }}>
      {lines.map((item, index) => <fieldset key={index}><legend>Позиция {index + 1}</legend>
        <label htmlFor={`quick-kind-${index}`}>Что продаём</label><Select id={`quick-kind-${index}`} value={item.kind} options={[{ value: '', label: 'Выберите вид' }, { value: 'ready_bouquet', label: 'Готовый букет' }, { value: 'single_flower', label: 'Отдельный цветок' }, { value: 'assembled_bouquet', label: 'Собранный букет' }]} onChange={kind => changeLine(index, { kind: kind as LineInput['kind'] })}/>
        <label htmlFor={`quick-description-${index}`}>Описание</label><input id={`quick-description-${index}`} value={item.description} maxLength={160} onChange={event => changeLine(index, { description: event.currentTarget.value })}/>
        <label htmlFor={`quick-quantity-${index}`}>Количество</label><input id={`quick-quantity-${index}`} inputMode="numeric" value={item.quantity} onChange={event => changeLine(index, { quantity: event.currentTarget.value })}/>
        {item.kind === 'assembled_bouquet' && <fieldset><legend>Фактические цветы и материалы</legend><p>Перечислите состав, например: 3 розы и 2 эустомы.</p>
          {item.components.map((component, componentIndex) => <div key={componentIndex}><label htmlFor={`quick-component-${index}-${componentIndex}`}>Цветок или материал {componentIndex + 1}</label><input id={`quick-component-${index}-${componentIndex}`} value={component.description} maxLength={160} onChange={event => changeLine(index, { components: item.components.map((c, i) => i === componentIndex ? { ...c, description: event.currentTarget.value } : c) })}/>
            <label htmlFor={`quick-component-quantity-${index}-${componentIndex}`}>Количество</label><input id={`quick-component-quantity-${index}-${componentIndex}`} inputMode="numeric" value={component.quantity} onChange={event => changeLine(index, { components: item.components.map((c, i) => i === componentIndex ? { ...c, quantity: event.currentTarget.value } : c) })}/>
            <Button tone="quiet" onClick={() => changeLine(index, { components: item.components.filter((_, i) => i !== componentIndex) })}>Убрать материал {componentIndex + 1}</Button></div>)}
          <Button tone="secondary" disabled={item.components.length >= 30} onClick={() => changeLine(index, { components: [...item.components, { description: '', quantity: '' } as ComponentInput] })}>Добавить цветок или материал</Button></fieldset>}
        {lines.length > 1 && <Button tone="quiet" onClick={() => edit({ lines: lines.filter((_, i) => i !== index) })}>Убрать позицию {index + 1}</Button>}
      </fieldset>)}
      <Button tone="secondary" disabled={lines.length >= 30} onClick={() => edit({ lines: [...lines, line()] })}>Добавить позицию</Button>
      <label htmlFor="quick-total">Итого, ₽</label><input id="quick-total" inputMode="decimal" maxLength={21} value={total} onChange={event => edit({ total: event.currentTarget.value })}/>
      {payments.map((item, index) => <fieldset key={index}><legend>Полученная оплата {index + 1}</legend>
        <label htmlFor={`quick-amount-${index}`}>Сумма, ₽</label><input id={`quick-amount-${index}`} inputMode="decimal" maxLength={21} value={item.amount} onChange={event => changePayment(index, { amount: event.currentTarget.value })}/>
        <label htmlFor={`quick-method-${index}`}>Способ оплаты</label><Select id={`quick-method-${index}`} value={item.method} options={[{ value: '', label: 'Выберите способ' }, ...Object.entries(paymentMethods).filter(([method]) => method !== 'cash' || session.canCash).map(([value,label]) => ({ value, label }))]} onChange={method => changePayment(index, { method })}/>
        <label htmlFor={`quick-basis-${index}`}>Как подтверждено получение оплаты</label><input id={`quick-basis-${index}`} maxLength={1000} aria-describedby={`quick-basis-help-${index}`} value={item.verificationBasis} onChange={event => changePayment(index, { verificationBasis: event.currentTarget.value })}/><p id={`quick-basis-help-${index}`}>Без платёжных реквизитов.</p>
        {payments.length > 1 && <Button tone="quiet" onClick={() => edit({ payments: payments.filter((_, i) => i !== index) })}>Убрать оплату {index + 1}</Button>}
      </fieldset>)}
      <Button tone="secondary" disabled={payments.length >= 8} onClick={() => edit({ payments: [...payments, payment()] })}>Добавить оплату</Button>
      {!session.canCash && <p>Наличные сейчас недоступны. Выберите другой способ или проверьте кассу.</p>}
      <Button tone="quiet" onClick={() => { if (live()) void session.read(lease); }}>Обновить доступность</Button>
      <p>Рабочий день и условия приёма оплаты проверяются при сохранении.</p><Button type="submit">Проверить продажу</Button>
    </form>}
    {state.phase === 'confirming' && state.proposal && <><p>Итого: {cashRubles(state.proposal.payload.totalMinor)}.</p><ul>{state.proposal.payload.lines.map((item, index) => <li key={index}>{item.description} · {item.quantity}{item.components && <ul>{item.components.map((component, i) => <li key={i}>{component.description} · {component.quantity}</li>)}</ul>}</li>)}</ul><ul>{state.proposal.payload.payments.map((item, index) => <li key={index}>{paymentMethods[item.method]} · {cashRubles(item.amountMinor)} · {item.verificationBasis}</li>)}</ul><p>Режим внедрения. Складской расход по этой продаже неизвестен.</p><p>Подтвердите фактическое получение оплаты.</p><Button onClick={event => { if (live()) { focus.current = event.currentTarget; void session.confirm(lease); } }}>Сохранить продажу</Button><Button tone="quiet" onClick={() => { if (live()) session.back(lease); }}>Вернуться к вводу</Button></>}
  </section>;
}
export function QuickSalePage({ session }: { session: QuickSaleSession['actions'] }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease, checked = useRef<object | null>(null);
  useEffect(() => { if (lease && state.phase === 'ready' && checked.current !== lease) { checked.current = lease; void session.read(lease); } }, [session, lease, state.phase]);
  if (!lease || state.phase === 'inactive' || state.phase === 'disposed') return null;
  return <section aria-label="Быстрая продажа">
    {state.phase === 'checking' && <p role="status">Проверяем доступность быстрой продажи…</p>}
    {state.phase === 'disabled' && <><p>{state.issue === 'workday' ? 'Сначала начните рабочий день.' : 'Быстрая продажа сейчас недоступна.'}</p><Button tone="quiet" onClick={() => { void session.read(lease); }}>Проверить ещё раз</Button></>}
    {state.phase === 'available' && <Button tone="secondary" onClick={() => session.start(lease)}>Быстрая продажа</Button>}
    {state.phase === 'ready' && state.issue && <p role="alert">Не удалось проверить доступность. <Button tone="quiet" onClick={() => { void session.read(lease); }}>Повторить проверку</Button></p>}
    {state.phase !== 'applied' && <Editor session={session}/>}
    {state.phase === 'saving' && <p role="status">Сохраняем продажу…</p>}
    {state.phase === 'unknown' && <><p role="alert">Результат не подтверждён. Не создавайте новую продажу; повторите ту же отправку.</p><Button onClick={() => { void session.retry(lease); }}>Повторить ту же отправку</Button></>}
    {state.phase === 'applied' && <><p role="status">Продажа сохранена. Складской расход неизвестен.</p><Button tone="secondary" onClick={() => { void session.read(lease); }}>Новая продажа</Button></>}
    {state.phase === 'conflict' && <p role="alert">Продажа с этим номером уже существует. Проверьте её перед продолжением.</p>}
    {state.phase === 'rejected' && <><p role="alert">Сервер отклонил продажу. Ввод сохранён; проверьте доступность перед исправлением.</p><Button tone="quiet" onClick={() => { void session.read(lease); }}>Проверить доступность</Button></>}
  </section>;
}
