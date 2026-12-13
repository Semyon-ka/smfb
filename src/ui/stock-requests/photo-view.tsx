import { useState, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import type { StockRequestPhotoSession } from './photo-session.js';
import type { StockRequestPhotoUploadSession } from './photo-upload-session.js';
import type { RequestSnapshot, RequestLine, RequestPhoto } from './reader.js';

type Actions = StockRequestPhotoSession['actions'];
const recorded: Record<RequestPhoto['recordedState'], string> = {
  pending: 'Загрузка не завершена', ready: 'Файл зарегистрирован', linked: 'Файл прикреплён', expired: 'Срок загрузки истёк',
};
const available = { pending: 'Фото ещё не загружено.', available: 'Файл доступен на момент проверки.',
  expired: 'Срок хранения файла истёк.', unavailable: 'Файл сейчас недоступен.' };
const errors = { invalid_query: 'Не удалось выбрать фото. Загрузите список заново.',
  invalid_response: 'Ответ о фото не удалось прочитать. Повторите нужное действие.',
  denied: 'Нет доступа к фото.', not_found: 'Файл не найден или недоступен. Обновите список или проверьте доступность.',
  unavailable: 'Нет ответа сервера. Повторите нужное действие при восстановлении связи.' };

// Inline read-only view. Workspace owns the parent/scope and URL lifetime. Each explicit
// handler captures this render's photo lease + state; no mount/selection auto-GET or autofocus.
export function StockRequestPhotoView({ photos, uploads = null, request, line, isCurrent, onUploadTransition = () => {} }: {
  photos: Actions; uploads?: StockRequestPhotoUploadSession['actions'] | null; request: RequestSnapshot; line: RequestLine; isCurrent: () => boolean; onUploadTransition?: () => void;
}) {
  const state = useSyncExternalStore(photos.subscribe, () => photos.snapshot, () => photos.snapshot);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const lease = photos.lease;
  const uploadLease = uploads?.lease, uploadState = uploads?.snapshot;
  if (state.phase !== 'ready' || !lease) return null;
  const live = () => isCurrent() && photos.lease === lease && photos.snapshot === state;
  const opened = state.lineId === line.id && (!state.context || state.context.requestId === request.data.id);
  const busy = state.loading !== null;
  const choiceId = 'stock-photo-' + line.id;
  const list = state.page;
  return <section className="stock-request-photos" aria-label={'Фото: ' + line.name}>
    <div className="stock-request-create-actions">
      {opened && state.context && uploads && uploadLease && uploadState?.phase === 'closed' && <Button aria-disabled={busy} onClick={() => {
        if (!live() || busy || uploads.lease !== uploadLease || uploads.snapshot !== uploadState) return;
        onUploadTransition();
        if (live() && uploads.lease === uploadLease && uploads.snapshot === uploadState) uploads.open(request, state.context!, line.id, uploadLease);
      }}>Добавить фото</Button>}
      <Button tone={opened ? 'quiet' : 'secondary'} aria-label={opened ? undefined : 'Показать фото: ' + line.name}
        aria-disabled={!opened && busy} onClick={() => {
          if (!live()) return;
          if (opened) photos.close(lease);
          else if (!busy) void photos.open(request, line.id, lease);
        }}>{opened ? 'Скрыть фото' : 'Показать фото'}</Button>
      {opened && <Button tone="secondary" aria-disabled={busy} onClick={() => {
          if (!live() || busy) return;
          if (!state.context) void photos.open(request, line.id, lease);
          else void photos.loadPhotos(lease);
        }}>{!state.context ? 'Повторить загрузку доступа к фото' : list ? 'Обновить список фото' : 'Загрузить список фото'}</Button>}
    </div>
    {opened && <>
      <div role="status">{state.loading === 'targets' ? 'Проверяем доступ к фото позиции…' : state.loading === 'photos' ? 'Загружаем список фото…' :
        state.loading === 'status' ? 'Проверяем доступность файла…' : state.loading === 'content' ? 'Загружаем фото…' :
        list?.photos.length === 0 ? 'На этой странице нет фото выбранной позиции.' : ''}</div>
      {state.error && <p role="alert">{errors[state.error]}</p>}
      {list && list.photos.length > 0 && <div className="stock-photo-choice">
        <label htmlFor={choiceId}>Фото позиции</label>
        <Select id={choiceId} value={state.selected?.id ?? ''} disabled={busy}
          options={[{ value: '', label: 'Выберите фото', disabled: true }, ...list.photos.map((photo, index) => ({
            value: photo.id, label: `Фото ${index + 1} · ${recorded[photo.recordedState]}`,
          }))]} onChange={id => { if (live() && !busy) photos.select(id, lease); }}/>
        <p className="secondary">Статус в списке не подтверждает доступность файла сейчас.</p>
      </div>}
      {list?.hasMore && <Button tone="secondary" aria-disabled={busy} onClick={() => {
        if (live() && !busy) void photos.loadPhotos(lease, state.nextAfterId);
      }}>Следующая страница фото</Button>}
      {state.afterId && <p className="secondary">Показана следующая страница. «Обновить список фото» возвращает начало.</p>}
      {state.selected && <>
        <p className="secondary">ID фото: {state.selected.id} · {recorded[state.selected.recordedState]}</p>
        <div className="stock-request-create-actions">
          <Button aria-disabled={busy} onClick={() => { if (live() && !busy) void photos.readContent(lease); }}>
            {state.contentUrl ? 'Загрузить фото заново' : 'Открыть фото'}</Button>
          <Button tone="secondary" aria-disabled={busy} onClick={() => { if (live() && !busy) void photos.readStatus(lease); }}>Проверить доступность</Button>
        </div>
      </>}
      {state.status && <p role="status">{available[state.status.availability]}{state.status.expiresAt !== null &&
        ' Срок хранения: ' + new Date(state.status.expiresAt).toLocaleString('ru-RU', { timeZone: 'UTC' }) + ' UTC.'}</p>}
      {state.contentUrl && <figure className="stock-photo-image">
        <img src={state.contentUrl} alt={'Фото позиции: ' + line.name} hidden={failedUrl === state.contentUrl}
          onError={() => { if (live()) setFailedUrl(state.contentUrl); }}/>
        {failedUrl === state.contentUrl ? <p role="alert">Не удалось показать фото. Загрузите фото заново.</p> :
          <figcaption>Фото загружено для просмотра. Оно не подтверждает наличие или приёмку товара.</figcaption>}
      </figure>}
    </>}
  </section>;
}
