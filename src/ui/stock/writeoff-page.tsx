import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import type { WriteoffSession } from './writeoff-session.js';
import { MAX_QUANTITY } from '../../stock/schema.js';
import { WriteoffPhotos } from './photo-page.js';
import { WriteoffCorrection } from './correction-page.js';
import { WriteoffHistory } from './writeoff-history-page.js';

const correctionKeys = new WeakMap<object, number>();
const triggerId = (lotId: string) => 'stock-writeoff-trigger-' + lotId;
type WriteoffActions = WriteoffSession['actions'];
type CancelFocus = Readonly<{
  lotId: string;
  source: Element | null;
  lease: NonNullable<WriteoffActions['lease']>;
  expected: WriteoffActions['snapshot'];
}>;
let nextCorrectionKey = 0;
function correctionKey(session: object): number { let key = correctionKeys.get(session); if (key === undefined) { key = ++nextCorrectionKey; correctionKeys.set(session, key); } return key; }
const noState = Object.freeze({ phase: 'inactive' as const });
const noSubscribe = () => () => {};
function useChildren(session: WriteoffSession['actions']) {
  const correction = session.correction, photo = session.photo;
  const correctionState = useSyncExternalStore(correction?.subscribe ?? noSubscribe, () => correction?.snapshot ?? noState, () => correction?.snapshot ?? noState);
  const photoState = useSyncExternalStore(photo?.subscribe ?? noSubscribe, () => photo?.snapshot ?? noState, () => photo?.snapshot ?? noState);
  return { correctionState, photoState };
}
function DraftControls({ session, lease }: { session: WriteoffSession['actions']; lease: NonNullable<WriteoffSession['actions']['lease']> }) {
  const { correctionState, photoState } = useChildren(session);
  return <>{correctionState.phase === 'editing' && <Button tone="quiet" onClick={() => { if (session.lease === lease) session.cancelCorrection(lease); }}>Отменить ввод исправления</Button>}
    {['hashing','prepared'].includes(photoState.phase) && <Button tone="quiet" onClick={() => { if (session.lease === lease) session.cancelPhotoDraft(lease); }}>Отменить выбор фото</Button>}</>;
}
export function WriteoffButton({ session, lotId, disabled }: { session: WriteoffSession['actions']; lotId: string; disabled: boolean }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  const { correctionState, photoState } = useChildren(session);
  const blocked = !lease || disabled || ['loading','editing','confirming','saving','unknown','inactive','disposed'].includes(state.phase) || ['loading','editing','confirming','saving','unknown'].includes(correctionState.phase) || ['hashing','prepared','checking','saving','unknown'].includes(photoState.phase);
  return <Button id={triggerId(lotId)} tone="quiet" disabled={blocked} aria-label={`Списать из партии ${lotId}`} onClick={event => { if (lease && session.lease === lease && session.snapshot === state) { const source = event.currentTarget; void session.open(lotId, lease).then(() => { if (session.lease === lease && session.snapshot.phase === 'editing' && (document.activeElement === source || document.activeElement === document.body)) document.getElementById('stock-writeoff-heading')?.focus(); }); } }}>Списать</Button>;
}

export function WriteoffPage({ session }: { session: WriteoffSession['actions'] }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  const heading = useRef<HTMLHeadingElement>(null), confirmFocus = useRef<Element | null>(null);
  const cancelFocus = useRef<CancelFocus | null>(null);
  const [bucket, setBucket] = useState(''), [units, setUnits] = useState(''), [reason, setReason] = useState(''), [comment, setComment] = useState('');
  useEffect(() => { if (state.phase === 'loading') { setBucket(''); setUnits(''); setReason(''); setComment(''); } }, [state.phase, state.lotId]);
  useLayoutEffect(() => { const source = confirmFocus.current; if (state.phase === 'confirming' && source && (document.activeElement === source || document.activeElement === document.body)) heading.current?.focus(); confirmFocus.current = null; }, [state.phase]);
  useLayoutEffect(() => {
    const request = cancelFocus.current;
    cancelFocus.current = null;
    if (!request?.source || request.lease !== lease || session.lease !== lease ||
        request.expected !== state || session.snapshot !== state ||
        (document.activeElement !== request.source && document.activeElement !== document.body)) return;
    const trigger = document.getElementById(triggerId(request.lotId));
    trigger?.focus();
    if (!trigger || document.activeElement !== trigger) {
      const search = document.getElementById('stock-balance-query');
      search?.focus();
      if (!search || document.activeElement !== search) document.getElementById('stock-balances-heading')?.focus();
    }
  }, [lease, session, state]);
  if (!lease || ['inactive','disposed'].includes(state.phase)) return null;
  const options = state.options, chosen = options?.stockWriteOff.find(item => item.code === reason);
  const valid = !!options?.policy && !!chosen && ['unused','previouslyAssembled'].includes(bucket) && /^[1-9][0-9]{0,9}$/.test(units) && Number.isSafeInteger(Number(units)) && Number(units) <= MAX_QUANTITY && Number(units) <= options.available[bucket as keyof typeof options.available] && !/[\u0000-\u001f\u007f]/.test(comment) && (!chosen.requiresComment || !!comment.trim());
  const run = (action: () => void) => { if (session.lease === lease && session.snapshot === state) action(); };
  const cancelDraft = () => run(() => {
    if (!state.lotId) return;
    const source = document.activeElement;
    const wasInForm = heading.current?.closest('section')?.contains(source);
    session.cancelDraft(lease);
    const expected = session.snapshot;
    if (wasInForm && expected.phase === 'ready') cancelFocus.current = { lotId: state.lotId, source, lease, expected };
  });
  return <>{session.history && <WriteoffHistory session={session.history} owner={session} ownerLease={lease} blocked={['editing','saving','unknown','confirming','loading'].includes(state.phase)}/>} {state.phase !== 'ready' && <section aria-labelledby="stock-writeoff-heading"><h3 id="stock-writeoff-heading" ref={heading} tabIndex={-1}>Списание партии</h3>
    <p>Партия {state.lotId}</p>
    {state.phase === 'loading' && <p role="status">Загрузка причин и доступного количества…</p>}
    {state.phase === 'error' && <p role="alert">Не удалось выполнить действие. Выберите партию ещё раз.</p>}
    {state.phase === 'conflict' && <p role="alert">Остаток изменился. Выберите партию ещё раз и проверьте данные.</p>}
    {state.phase === 'applied' && <><p role="status">{session.receipt?.source === 'history' ? 'Списание из истории.' : 'Списание сохранено.'} {session.receipt && <>Первоначально списано: {session.receipt.units} · {session.receipt.wasAssembled ? 'использовался' : 'не использовался'}.</>}</p>{session.correction && <WriteoffCorrection key={correctionKey(session.correction)} session={session.correction}/>} {session.photo && <WriteoffPhotos session={session.photo}/>}<DraftControls session={session} lease={lease}/></>}
    {state.phase === 'unknown' && <><p role="alert">Результат не подтверждён. Повторите ту же отправку, чтобы проверить её исход.</p><Button onClick={() => run(() => { void session.retry(lease); })}>Повторить отправку</Button></>}
    {state.phase === 'saving' && <p role="status">Сохранение…</p>}
    {state.phase === 'editing' && options && <>{(!options.policy || !options.stockWriteOff.length) ? <p>Причины списания не настроены.</p> : <form onSubmit={event => { event.preventDefault(); confirmFocus.current = document.activeElement; run(() => session.prepare(bucket, units, reason, comment, lease)); }}>
      <label htmlFor="writeoff-bucket">Свободный остаток</label><Select id="writeoff-bucket" value={bucket} onChange={setBucket} options={[{ value: '', label: 'Выберите состояние', disabled: true }, { value: 'previouslyAssembled', label: `Использовался · ${options.available.previouslyAssembled}`, disabled: options.available.previouslyAssembled === 0 }, { value: 'unused', label: `Не использовался · ${options.available.unused}`, disabled: options.available.unused === 0 }]}/>
      <label htmlFor="writeoff-units">Количество</label><input id="writeoff-units" inputMode="numeric" value={units} onChange={event => setUnits(event.target.value)} />
      <label htmlFor="writeoff-reason">Причина</label><Select id="writeoff-reason" value={reason} onChange={setReason} options={[{ value: '', label: 'Выберите причину', disabled: true }, ...options.stockWriteOff.map(item => ({ value: item.code, label: item.label }))]}/>
      <label htmlFor="writeoff-comment">Комментарий{chosen?.requiresComment ? ' · обязателен' : ' · необязателен'}</label><input id="writeoff-comment" maxLength={1000} value={comment} onChange={event => setComment(event.target.value)}/>
      <Button type="submit" disabled={!valid}>Проверить списание</Button></form>}<Button tone="quiet" onClick={cancelDraft}>Отменить ввод списания</Button></>}
    {state.phase === 'confirming' && state.proposal && <><p>Списать {state.proposal.units} из свободного остатка «{state.proposal.wasAssembled ? 'Использовался' : 'Не использовался'}». Количество уменьшится.</p><p>Причина: {options?.stockWriteOff.find(item => item.code === state.proposal?.reason)?.label}{state.proposal.comment ? ` · ${state.proposal.comment}` : ''}</p><Button onClick={() => run(() => { void session.confirm(lease); })}>Подтвердить списание</Button><Button tone="quiet" onClick={() => run(() => session.back(lease))}>Назад</Button></>}
  </section>}</>;
}
