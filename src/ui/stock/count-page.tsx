import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import { MAX_QUANTITY } from '../../stock/schema.js';
import type { CountSession } from './count-session.js';

const headingId = 'stock-count-heading';
const triggerId = (lotId: string) => 'stock-count-trigger-' + lotId;
type CountActions = CountSession['actions'];
type FocusRequest = Readonly<{
  source: Element | null;
  lease: NonNullable<CountActions['lease']>;
  expected: CountActions['snapshot'];
}>;

export function CountButton({ session, lotId, disabled }: { session: CountActions; lotId: string; disabled: boolean }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  const openingFocus = useRef<FocusRequest | null>(null);
  useLayoutEffect(() => {
    const request = openingFocus.current;
    openingFocus.current = null;
    if (!request || request.lease !== lease || session.lease !== lease || session.snapshot !== state || state.lotId !== lotId) return;
    const active = document.activeElement;
    const stillAtTrigger = active === request.source && (state.phase === 'editing' || state.phase === 'error');
    const opening = request.expected === state && (active === request.source || active === document.body);
    if (opening || stillAtTrigger) document.getElementById(headingId)?.focus();
  }, [lease, lotId, session, state]);
  const draft = state.draft, anotherDraft = !!draft && draft.lotId !== lotId && !!(draft.bucket || draft.actual || draft.reason);
  return <Button id={triggerId(lotId)} tone="quiet" disabled={!lease || disabled || anotherDraft || ['loading','confirming','saving','unknown'].includes(state.phase)} aria-label={`Пересчитать партию ${lotId}`} onClick={event => {
    if (!lease || session.lease !== lease || session.snapshot !== state) return;
    const source = event.currentTarget;
    void session.open(lotId, lease);
    const expected = session.snapshot;
    if (expected !== state) openingFocus.current = { source, lease, expected };
  }}>Пересчитать</Button>;
}
export function CountPage({ session }: { session: CountActions }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  const heading = useRef<HTMLHeadingElement>(null);
  const transitionFocus = useRef<(FocusRequest & { returnToLot: string | null }) | null>(null);
  useLayoutEffect(() => {
    const request = transitionFocus.current;
    transitionFocus.current = null;
    if (!request?.source || request.lease !== lease || session.lease !== lease ||
        request.expected !== state || session.snapshot !== state ||
        (document.activeElement !== request.source && document.activeElement !== document.body)) return;
    if (!request.returnToLot) {
      heading.current?.focus();
      return;
    }
    const trigger = document.getElementById(triggerId(request.returnToLot));
    trigger?.focus();
    if (!trigger || document.activeElement !== trigger) {
      const search = document.getElementById('stock-balance-query');
      search?.focus();
      if (!search || document.activeElement !== search) document.getElementById('stock-balances-heading')?.focus();
    }
  }, [lease, session, state]);
  const bucket = state.draft?.bucket ?? '', actual = state.draft?.actual ?? '', reason = state.draft?.reason ?? '';
  if (!lease || ['inactive','disposed','ready'].includes(state.phase)) return null;
  const run = (action: () => void) => { if (session.lease === lease && session.snapshot === state) action(); };
  const moveFocus = (action: () => void, returnToLot: string | null = null) => run(() => {
    const source = document.activeElement;
    action();
    const expected = session.snapshot;
    if (expected.phase !== state.phase) transitionFocus.current = { source, lease, expected, returnToLot };
  });
  const refresh = () => moveFocus(() => { if (state.lotId) void session.open(state.lotId, lease); });
  const valid = ['unused','previouslyAssembled'].includes(bucket) && /^(0|[1-9][0-9]{0,9})$/.test(actual) && Number.isSafeInteger(Number(actual)) && Number(actual) <= MAX_QUANTITY && !!reason.trim() && reason.length <= 1000 && !/[\u0000-\u001f\u007f]/.test(reason);
  return <section aria-labelledby={headingId}><h3 id={headingId} ref={heading} tabIndex={-1}>Пересчёт партии</h3><p>Партия {state.lotId}</p>
    {(state.phase === 'editing' || state.phase === 'confirming') && state.options?.hasSalesWithUnknownStockUsage &&
      <p role="status">В истории точки есть продажи в режиме внедрения с неизвестным складским расходом.</p>}
    {state.phase === 'loading' && <p role="status">Загрузка остатка…</p>}
    {state.phase === 'error' && <p role="alert">Не удалось получить остаток. Выберите партию ещё раз.</p>}
    {state.phase === 'restore' && <><p>Черновик сохранён. Обновите остаток перед подтверждением.</p><Button onClick={refresh}>Обновить остаток</Button></>}
    {state.phase === 'validation' && <><p role="alert">Пересчёт не сохранён. Обновите остаток и проверьте данные.</p><Button onClick={refresh}>Обновить остаток</Button></>}
    {state.phase === 'conflict' && <><p role="alert">Остаток изменился. Обновите данные и проверьте пересчёт.</p><Button onClick={refresh}>Обновить остаток</Button></>}
    {state.phase === 'unknown' && <><p role="alert">Результат не подтверждён. Повторите ту же отправку.</p><Button onClick={() => moveFocus(() => { void session.retry(lease); })}>Повторить отправку</Button></>}
    {state.phase === 'saving' && <p role="status">Сохранение…</p>}
    {state.phase === 'applied' && state.count && <p role="status">Сохранено: было {state.count.previousUnits}, стало {state.count.actualUnits}, разница {state.count.deltaUnits > 0 ? '+' : ''}{state.count.deltaUnits}. {state.count.wasAssembled ? 'Использовался' : 'Не использовался'} · {state.count.reason}{state.count.deltaUnits > 0 && ' Излишек учтён отдельной партией с неизвестной закупочной ценой; баланс и цена исходной партии не изменены.'}</p>}
    {state.phase === 'editing' && state.options && <form onSubmit={event => { event.preventDefault(); moveFocus(() => session.prepare(bucket, actual, reason, lease)); }}>
      <p>Версия партии: {state.options.lotVersion}. В сборке, резерве и пути не пересчитываются.</p>
      <label htmlFor="count-bucket">Свободный остаток</label><Select id="count-bucket" value={bucket} onChange={value => run(() => session.draft(value, actual, reason, lease))} options={[{ value: '', label: 'Выберите состояние', disabled: true }, { value: 'unused', label: `Не использовался · ${state.options.free.unused}` }, { value: 'previouslyAssembled', label: `Использовался · ${state.options.free.previouslyAssembled}` }]}/>
      <label htmlFor="count-actual">Фактическое количество</label><input id="count-actual" inputMode="numeric" value={actual} onChange={event => { const value = event.target.value; run(() => session.draft(bucket, value, reason, lease)); }}/>
      <label htmlFor="count-reason">Причина</label><input id="count-reason" maxLength={1000} value={reason} onChange={event => { const value = event.target.value; run(() => session.draft(bucket, actual, value, lease)); }}/>
      <Button type="submit" disabled={!valid}>Проверить пересчёт</Button></form>}
    {state.phase === 'confirming' && state.proposal && <><p>Свободный остаток «{state.proposal.wasAssembled ? 'Использовался' : 'Не использовался'}»: было {state.proposal.before}, станет {state.proposal.actual}, разница {state.proposal.actual - state.proposal.before}.</p>{state.proposal.actual > state.proposal.before && <p>Излишек будет отдельной партией с неизвестной закупочной ценой; баланс и цена исходной партии не изменятся.</p>}<p>Причина: {state.proposal.reason}</p><Button onClick={() => moveFocus(() => { void session.confirm(lease); })}>Подтвердить пересчёт</Button><Button tone="quiet" onClick={() => moveFocus(() => session.back(lease))}>Назад</Button></>}
    {state.draft && !!(state.draft.bucket || state.draft.actual || state.draft.reason) && ['editing','restore','conflict','validation','error','confirming'].includes(state.phase) && <Button tone="quiet" onClick={() => moveFocus(() => session.cancel(lease), state.lotId)}>Отменить черновик</Button>}
  </section>;
}
