import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import { correctionUnits, type WriteoffCorrectionSession } from './correction-session.js';

export function WriteoffCorrection({ session }: { session: WriteoffCorrectionSession['actions'] }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  const [units, setUnits] = useState(''), [reason, setReason] = useState(''), [comment, setComment] = useState('');
  const heading = useRef<HTMLHeadingElement>(null), focus = useRef<Element | null>(null);
  useLayoutEffect(() => { const source = focus.current; if (source && (document.activeElement === source || document.activeElement === document.body)) heading.current?.focus(); focus.current = null; }, [state.phase]);
  if (!lease || ['inactive','disposed'].includes(state.phase)) return null;
  const options = state.options, chosen = options?.recordCorrection.find(r => r.code === reason);
  const valid = !!options?.policy && !options.blockedByCount && !!chosen && correctionUnits(units, options) !== null && !/[\u0000-\u001f\u007f]/.test(comment) && (!chosen.requiresComment || !!comment.trim());
  const run = (action: () => void) => { if (session.lease === lease && session.snapshot === state) action(); };
  return <section aria-labelledby="writeoff-correction-heading"><h4 id="writeoff-correction-heading" ref={heading} tabIndex={-1}>Исправить списание</h4>
    {['ready','error','conflict','applied'].includes(state.phase) && <Button tone="secondary" onClick={event => run(() => { focus.current = event.currentTarget; void session.open(lease); })}>Загрузить данные для исправления</Button>}
    {state.phase === 'loading' && <p role="status">Загрузка данных…</p>}
    {state.phase === 'error' && <p role="alert">Исправление не выполнено. Загрузите данные заново.</p>}
    {state.phase === 'conflict' && <p role="alert">Остаток изменился. Загрузите данные заново.</p>}
    {state.phase === 'review' && <p role="alert">После списания проведена сверка. Исходная запись сохранена; требуется разбор.</p>}
    {state.phase === 'applied' && <p role="status">Исправление сохранено. Исходное списание остаётся в истории.</p>}
    {state.phase === 'unknown' && <><p role="alert">Результат не подтверждён. Повторите ту же отправку.</p><Button onClick={() => run(() => { void session.retry(lease); })}>Повторить отправку</Button></>}
    {state.phase === 'saving' && <p role="status">Сохранение…</p>}
    {state.phase === 'editing' && options && <><p>Первоначально списано: {options.originalUnits}. Сейчас учтено: {options.previousUnits}.</p>{!options.policy || !options.recordCorrection.length ? <p>Причины исправления не настроены.</p> : <form onSubmit={event => { event.preventDefault(); focus.current = document.activeElement; run(() => session.prepare(units, reason, comment, lease)); }}>
      <label htmlFor="writeoff-correction-units">Фактически списано</label><input id="writeoff-correction-units" inputMode="numeric" value={units} onChange={event => setUnits(event.target.value)}/>
      <label htmlFor="writeoff-correction-reason">Причина исправления</label><Select id="writeoff-correction-reason" value={reason} onChange={setReason} options={[{ value: '', label: 'Выберите причину', disabled: true }, ...options.recordCorrection.map(item => ({ value: item.code, label: item.label }))]}/>
      <label htmlFor="writeoff-correction-comment">Комментарий{chosen?.requiresComment ? ' · обязателен' : ' · необязателен'}</label><input id="writeoff-correction-comment" maxLength={1000} value={comment} onChange={event => setComment(event.target.value)}/>
      <Button type="submit" disabled={!valid}>Проверить исправление</Button></form>}</>}
    {state.phase === 'confirming' && options && state.proposal && <><p>Свободный остаток · {state.proposal.wasAssembled ? 'использовался' : 'не использовался'}.</p><p>Было учтено: {state.proposal.previousUnits}. Фактически списано: {state.proposal.actualUnits}. При подтверждении изменение свободного остатка: {state.proposal.previousUnits - state.proposal.actualUnits > 0 ? '+' : ''}{state.proposal.previousUnits - state.proposal.actualUnits}.</p><p>Свободный остаток всего: {state.proposal.remainingFree} → {state.proposal.remainingFree + state.proposal.previousUnits - state.proposal.actualUnits}.</p><p>Причина: {state.proposal.reasonLabel}{state.proposal.comment ? ` · ${state.proposal.comment}` : ''}</p><Button onClick={() => run(() => { void session.confirm(lease); })}>Подтвердить исправление</Button><Button tone="quiet" onClick={() => run(() => session.back(lease))}>Назад</Button></>}
  </section>;
}
