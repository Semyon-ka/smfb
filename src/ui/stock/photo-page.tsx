import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Button } from '../components/controls.js';
import type { WriteoffPhotoSession } from './photo-session.js';

export function WriteoffPhotos({ session }: { session: WriteoffPhotoSession['actions'] }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot), lease = session.lease;
  const heading = useRef<HTMLHeadingElement>(null), focus = useRef<Element | null>(null);
  useLayoutEffect(() => { const source = focus.current; if (source && (document.activeElement === source || document.activeElement === document.body)) heading.current?.focus(); focus.current = null; }, [state.phase]);
  useEffect(() => () => { if (lease) session.closePreview(lease); }, [session, lease]);
  if (!lease || ['inactive','disposed'].includes(state.phase)) return null;
  const live = () => session.lease === lease && session.snapshot === state;
  const locked = ['hashing','prepared','saving','unknown','checking'].includes(state.phase);
  return <section aria-labelledby="writeoff-photos-heading"><h4 id="writeoff-photos-heading" ref={heading} tabIndex={-1}>Фото списания · необязательно</h4>
    {session.canWrite && !locked && <><label htmlFor="writeoff-photo-file">Выбрать JPEG, до 10 МБ</label><input id="writeoff-photo-file" type="file" accept="image/jpeg" onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file && live()) { focus.current = event.currentTarget; void session.file(file, lease); } }}/><p>Выбор файла не отправляет фото.</p></>}
    {session.canWrite && ['prepared','unknown'].includes(state.phase) && <Button onClick={event => { if (live()) { focus.current = event.currentTarget; void session.add(lease); } }}>{state.phase === 'unknown' ? 'Повторить действие с фото' : 'Прикрепить фото'}</Button>}
    {state.phase === 'unknown' && <Button tone="quiet" onClick={event => { if (live()) { focus.current = event.currentTarget; session.leave(lease); } }}>Продолжить без фото</Button>}
    {state.phase === 'hashing' && <p role="status">Проверяем фото…</p>}
    {state.phase === 'saving' && <p role="status">Прикрепляем фото…</p>}
    {state.phase === 'checking' && <p role="status">Проверяем фото…</p>}
    {state.phase === 'linked' && <p role="status">Фото прикреплено.</p>}
    {state.phase === 'unknown' && <p>Фото могло прикрепиться. Можно прекратить ожидание и проверить список позже.</p>}
    {state.issue && <p role="alert">{state.issue}</p>}
    <Button tone="secondary" disabled={locked} onClick={() => { if (live()) void session.list(lease); }}>Показать фото</Button>
    {state.items.map((photo, index) => <p key={photo.id}>Фото {index + 1} · {photo.recordedState === 'linked' ? 'прикреплено' : 'не прикреплено'} {photo.recordedState === 'linked' && <Button tone="quiet" disabled={locked} onClick={() => { if (live()) void session.content(photo.id, lease); }}>Открыть фото {index + 1}</Button>}</p>)}
    {state.hasMore && <Button tone="quiet" disabled={locked} onClick={() => { if (live()) void session.list(lease, true); }}>Следующие фото</Button>}
    {state.url && <figure><img src={state.url} alt="Фото списания"/></figure>}
  </section>;
}
