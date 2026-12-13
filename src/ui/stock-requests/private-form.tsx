import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '../components/controls.js';
import type { StockPrivateHoldCommandSession, StockPrivateHoldCommandState } from './private-command-session.js';
import type { PrivateLot } from './private-discovery-reader.js';
import { privateHoldInputPayload } from './private-command-input.js';
import './private-form.css';

type Actions = StockPrivateHoldCommandSession['actions'];
type Issue = 'quantity' | 'comment' | 'hold_only' | 'no_stock' | null;
const maxHoldQuantity = 2147483647; // Existing privateHoldInputPayload wire limit, not a new stock policy.
function inputIssue(state: StockPrivateHoldCommandState): Issue {
  const { input, base } = state;
  if (!input || !base) return 'quantity';
  if (base.data.freeQuantity === 0) return 'no_stock';
  if (input.comment.length > 1000) return 'comment';
  try {
    const quantity = privateHoldInputPayload(input).quantity;
    if (quantity < Math.max(1, base.data.heldQuantity)) return 'hold_only';
    if (quantity > base.data.freeQuantity) return 'quantity';
    return null;
  } catch { return 'quantity'; }
}
function supportedProposal(state: StockPrivateHoldCommandState): boolean {
  if (inputIssue(state) || !state.proposal || !state.base || state.proposal.base.version !== state.base.version ||
      Object.entries(state.base.data).some(([key, value]) => state.proposal!.base.data[key as keyof typeof state.base.data] !== value)) return false;
  const payload = privateHoldInputPayload(state.input);
  return state.proposal.command.payload.quantity === payload.quantity && state.proposal.command.payload.comment === payload.comment;
}
const time = (value: string) => `${new Date(value).toLocaleString('ru-RU', { timeZone: 'UTC' })} UTC`;

// Unmounted presentation only. Workspace owns lifecycle, COMPLETE scope and raw input.
// Positive absolute hold/increase only; zero/decrease/release/dispatch have no approved UI.
export function PrivateHoldForm({ actions, lot, active = true }: { actions: Actions; lot: PrivateLot; active?: boolean }) {
  const state = useSyncExternalStore(actions.subscribe, () => actions.snapshot, () => actions.snapshot);
  const lease = actions.lease, root = useRef<HTMLElement>(null);
  const bindings = useRef({ actions, lot, active }); bindings.current = { actions, lot, active };
  const [error, setError] = useState<{ state: StockPrivateHoldCommandState; issue: Issue } | null>(null);
  const closedButton = useRef<HTMLButtonElement>(null);
  const closeFocus = useRef<{ actions: Actions; lot: PrivateLot; lease: object; state: StockPrivateHoldCommandState;
    source: HTMLButtonElement; cancelled: () => boolean; cleanup: () => void } | null>(null);
  const [, renderCloseFocus] = useState(0);
  const receipt = useRef<HTMLDivElement>(null);
  const sendFocus = useRef<{ actions: Actions; lot: PrivateLot; lease: object;
    proposal: StockPrivateHoldCommandState['proposal']; source: HTMLButtonElement;
    cancelled: () => boolean; cleanup: () => void } | null>(null);
  const clearSendFocus = () => { sendFocus.current?.cleanup(); sendFocus.current = null; };
  useLayoutEffect(() => () => { closeFocus.current?.cleanup(); closeFocus.current = null; clearSendFocus(); }, []);
  useLayoutEffect(() => {
    const pending = sendFocus.current;
    if (!pending) return;
    if (pending.cancelled() || !active || !root.current || actions !== pending.actions || lot !== pending.lot ||
        state.proposal !== pending.proposal || actions.lease !== pending.lease || actions.snapshot !== state) { clearSendFocus(); return; }
    if (state.phase === 'saving') return;
    clearSendFocus();
    // Only the receipt of this explicit focused intent. No autofocus on recovery/mount.
    if (state.phase === 'applied' && (document.activeElement === pending.source || document.activeElement === document.body))
      receipt.current?.focus();
  });
  useLayoutEffect(() => {
    const pending = closeFocus.current; closeFocus.current = null;
    if (!pending) return;
    pending.cleanup();
    if (pending.cancelled() || !active || !root.current || state.phase !== 'closed' || state !== pending.state ||
        actions !== pending.actions || lot !== pending.lot || actions.lease !== pending.lease || actions.snapshot !== state) return;
    if (document.activeElement !== pending.source && document.activeElement !== document.body) return;
    closedButton.current?.focus();
  });
  if (!active) return null;
  if (!lease || ['inactive', 'denied', 'disposed'].includes(state.phase)) return <p role="status">Доступ к откладыванию не подтверждён.</p>;
  const matches = (snapshot: StockPrivateHoldCommandState['base']) => !snapshot || snapshot.data.lotId === lot.lotId &&
    snapshot.data.productId === lot.productId && snapshot.data.locationId === lot.locationId;
  if (state.lotId !== null && state.lotId !== lot.lotId || !matches(state.base) || !matches(state.current))
    return <p role="alert">Данные партии не совпадают. Вернитесь к выбору партии.</p>;
  const live = () => !!root.current && bindings.current.active && bindings.current.actions === actions && bindings.current.lot === lot &&
    actions.lease === lease && actions.snapshot === state;
  const close = (source: HTMLButtonElement) => {
    if (!live()) return;
    const ownsFocus = document.activeElement === source;
    let cancelled = false;
    const moved = (event: FocusEvent) => { if (event.target !== source) cancelled = true; };
    const intent = () => { cancelled = true; };
    const cleanup = () => { document.removeEventListener('focusin', moved); document.removeEventListener('pointerdown', intent, true);
      document.removeEventListener('keydown', intent, true); };
    if (ownsFocus) { document.addEventListener('focusin', moved); document.addEventListener('pointerdown', intent, true);
      document.addEventListener('keydown', intent, true); }
    // close is local only. Never restore focus for rejection, reentry or a new scope.
    let accepted: boolean;
    try { accepted = actions.close(lease); } catch (error) { cleanup(); throw error; }
    const closed = actions.snapshot;
    if (!accepted || !ownsFocus || cancelled || closed.phase !== 'closed' || actions.lease !== lease ||
        !bindings.current.active || bindings.current.actions !== actions || bindings.current.lot !== lot || !root.current) { cleanup(); return; }
    closeFocus.current?.cleanup();
    closeFocus.current = { actions, lot, lease, state: closed, source, cancelled: () => cancelled, cleanup };
    renderCloseFocus(turn => turn + 1);
  };
  const editing = state.phase === 'editing', busy = ['loading', 'saving'].includes(state.phase);
  const proposed = ['confirming', 'saving', 'unknown'].includes(state.phase), supported = proposed && supportedProposal(state);
  const payload = supported ? privateHoldInputPayload(state.input) : null;
  const issue = error?.state === state ? error.issue : state.issue === 'validation' ? inputIssue(state) ?? 'quantity' : null;
  const quantityError = issue === 'no_stock' ? 'Свободного запаса для откладывания нет.' :
    issue === 'hold_only' ? `Не меньше ${Math.max(1, state.base?.data.heldQuantity ?? 0)}. Снятие и уменьшение ограничения здесь недоступны.` :
    issue === 'quantity' ? `Введите целое количество от ${Math.max(1, state.base?.data.heldQuantity ?? 0)} до ${Math.min(maxHoldQuantity, state.base?.data.freeQuantity ?? 0)}.` : null;
  const commentError = issue === 'comment' ? 'Пометка не должна превышать 1000 символов.' : null;
  const prepare = () => {
    if (!live() || !editing) return;
    const issue = inputIssue(state);
    if (!live()) return;
    if (issue) { setError({ state, issue }); return; }
    actions.prepareInput(lease);
  };
  const send = (source: HTMLButtonElement) => {
    if (!live() || !supportedProposal(state) || !['confirming', 'unknown'].includes(state.phase)) return;
    clearSendFocus();
    if (document.activeElement === source) {
      let cancelled = false;
      const moved = (event: FocusEvent) => { if (event.target !== source) cancelled = true; };
      const intent = () => { cancelled = true; };
      document.addEventListener('focusin', moved); document.addEventListener('pointerdown', intent, true);
      document.addEventListener('keydown', intent, true);
      sendFocus.current = { actions, lot, lease: lease!, proposal: state.proposal, source, cancelled: () => cancelled,
        cleanup: () => { document.removeEventListener('focusin', moved); document.removeEventListener('pointerdown', intent, true);
          document.removeEventListener('keydown', intent, true); } };
    }
    if (state.phase === 'confirming') void actions.confirm(lease);
    else void actions.retry(lease);
    if (actions.lease !== lease || actions.snapshot.phase !== 'saving') clearSendFocus();
  };
  const unit = lot.unit === 'piece' ? 'шт.' : 'лист.';
  return <section ref={root} className="stock-hold-form" aria-label="Откладывание партии" aria-busy={busy}>
    <h2>Отложить товар</h2>
    <p className="stock-hold-name">{lot.name}</p>
    <p className="secondary">Товар остаётся на складе. Отложенное количество и пометка скрыты от флористов.</p>
    {state.phase === 'closed' && <Button ref={closedButton} onClick={() => { if (live()) void actions.open(lot.lotId, lease); }}>Прочитать запас для откладывания</Button>}
    {state.phase === 'loading' && <p role="status">Читаем актуальный запас…</p>}
    {state.base && <div className="stock-hold-base">
      <p className="secondary">Исходный запас · версия {state.base.version}, на момент чтения</p>
      <dl className="stock-hold-facts"><div><dt>Свободный запас</dt><dd>{state.base.data.freeQuantity.toLocaleString('ru-RU')} {unit}</dd></div>
        <div><dt>Отложено</dt><dd>{state.base.data.heldQuantity.toLocaleString('ru-RU')} {unit}</dd></div>
        <div><dt>Доступно</dt><dd>{state.base.data.availableQuantity.toLocaleString('ru-RU')} {unit}</dd></div></dl>
    </div>}
    {state.input && <form onSubmit={event => { event.preventDefault(); prepare(); }}>
      <div><label htmlFor="stock-hold-quantity">Всего отложить, {unit}</label>
        <input id="stock-hold-quantity" type="text" inputMode="numeric" value={state.input.quantity} disabled={!editing}
          aria-invalid={!!quantityError} aria-describedby={`stock-hold-quantity-help${quantityError ? ' stock-hold-quantity-error' : ''}`}
          onChange={event => { if (live() && editing && state.input) actions.setInput({ ...state.input, quantity: event.target.value }, lease); }}/>
        <p id="stock-hold-quantity-help" className="secondary">Общее количество, не добавка к уже отложенному.</p>
        {quantityError && <p id="stock-hold-quantity-error" role="alert">{quantityError}</p>}
      </div>
      <div><label htmlFor="stock-hold-comment">Пометка · необязательно</label>
        <textarea id="stock-hold-comment" rows={3} value={state.input.comment} readOnly={!editing} aria-invalid={!!commentError}
          aria-describedby={commentError ? 'stock-hold-comment-error' : undefined}
          onChange={event => { if (live() && editing && state.input) actions.setInput({ ...state.input, comment: event.target.value }, lease); }}/>
        {commentError && <p id="stock-hold-comment-error" role="alert">{commentError}</p>}
      </div>
      {editing && <Button type="submit">Проверить откладывание</Button>}
    </form>}
    {proposed && !supported && <p role="alert">Действие недоступно в этой форме. Снятие и уменьшение ограничения не подтверждены.</p>}
    {state.phase === 'unknown' && <p role="alert">{supported ? 'Результат неизвестен. Повторите то же подтверждение; новое откладывание пока недоступно.' :
      'Результат неизвестен. Новое откладывание пока недоступно; повтор этого действия не разрешён в этой форме.'}</p>}
    {proposed && supported && <>
      <p className="stock-hold-proposal">Будет отложено {payload!.quantity.toLocaleString('ru-RU')} {unit}; доступно {(
        state.base!.data.freeQuantity - payload!.quantity).toLocaleString('ru-RU')} {unit} {state.phase === 'confirming' ?
        'До подтверждения запас не меняется.' : 'Изменение могло уже примениться.'}</p>
      <Button aria-disabled={state.phase === 'saving'} onClick={event => send(event.currentTarget)}>{state.phase === 'saving' ? 'Подтверждаем откладывание…' :
        state.phase === 'unknown' ? 'Повторить подтверждение' : 'Подтвердить откладывание'}</Button>
    </>}
    {state.phase === 'confirming' && <Button tone="quiet" onClick={() => { if (live()) actions.back(lease); }}>Вернуться к вводу</Button>}
    {state.phase === 'applied' && state.current && <div ref={receipt} role="status" tabIndex={-1} className="stock-hold-receipt">
      <p>Откладывание подтверждено. Отложено {state.current.data.heldQuantity.toLocaleString('ru-RU')} {unit}, на момент подтверждения.</p>
      <p className="secondary">Версия {state.current.version} · автор {state.current.data.actorId} · {time(state.current.data.occurredAt!)}</p>
      <p className="stock-hold-note">{state.current.data.comment || 'Пометки нет.'}</p>
    </div>}
    {state.phase === 'conflict' && <div role="alert"><p>Запас изменился. Ввод сохранён. Прочитайте актуальный запас и проверьте откладывание заново.</p>
      {state.current && <p>По ответу сервера: версия {state.current.version}, отложено {state.current.data.heldQuantity.toLocaleString('ru-RU')} {unit}. Это не новое чтение.</p>}</div>}
    {state.phase === 'rejected' && <p role="alert">Подтверждение отклонено. Прочитайте актуальный запас перед новой проверкой.</p>}
    {['error', 'not_found'].includes(state.phase) && <p role="alert">{state.phase === 'not_found' ? 'Партия не найдена.' : 'Не удалось прочитать запас. Повторите при восстановлении связи.'}</p>}
    {['applied', 'conflict', 'rejected', 'error', 'not_found'].includes(state.phase) &&
      <Button tone="secondary" onClick={() => { if (live()) void actions.reload(lease); }}>Прочитать актуальный запас</Button>}
    {!['closed', 'loading', 'saving', 'unknown'].includes(state.phase) &&
      <Button tone="quiet" onClick={event => close(event.currentTarget)}>Закрыть откладывание</Button>}
  </section>;
}
