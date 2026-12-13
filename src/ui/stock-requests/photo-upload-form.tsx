import { useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Button } from '../components/controls.js';
import type { StockRequestPhotoUploadSession, StockRequestPhotoUploadState } from './photo-upload-session.js';

type Actions = StockRequestPhotoUploadSession['actions'];
const operations = { prepare: 'Зарегистрировать загрузку', complete: 'Отправить файл', link: 'Прикрепить фото' };
const recorded = { pending: 'Загрузка зарегистрирована. Файл ещё не отправлен.', ready: 'Файл принят. Фото ещё не прикреплено.',
  linked: 'Фото прикреплено к позиции заявки.', expired: 'Срок загрузки истёк.' };
const availability = { pending: 'Файл ещё не принят.', available: 'Файл доступен на момент проверки.',
  expired: 'Срок хранения истёк.', unavailable: 'Файл сейчас недоступен.' };
const issues: Record<string, string> = {
  validation: 'Выберите файл размером до 10 МБ. Пустой или слишком маленький файл не подходит.',
  VALIDATION_ERROR: 'Сервер отклонил данные загрузки.', FILE_TOO_LARGE: 'Файл слишком большой. Выберите фото до 10 МБ.',
  ENCODING_REJECTED: 'Файл не удалось прочитать как JPEG, PNG или WebP. Выберите другое фото.',
  NOT_FOUND: 'Позиция или файл не найдены. Закройте загрузку и проверьте заявку.',
  IDEMPOTENCY_MISMATCH: 'Сервер отклонил повтор с другими данными. Не создавайте новую загрузку для обхода ошибки.',
  REQUEST_REJECTED: 'Сервер отклонил действие. Закройте загрузку и проверьте заявку.',
  invalid_response: 'Ответ о файле не удалось прочитать. Повторите проверку доступности.',
  unavailable: 'Нет ответа сервера. Повторите проверку при восстановлении связи.',
  not_found: 'Файл не найден или недоступен. Повторите проверку доступности.',
};

// Presentation of the accepted memory-only owner. No lifecycle, persistence, mount reads,
// automatic business transitions or text autofocus. Every action captures this exact render.
export function StockRequestPhotoUpload({ uploads, state, lease, lineName, isCurrent, headingRef, onTransition, onClose }: {
  uploads: Actions; state: StockRequestPhotoUploadState; lease: NonNullable<Actions['lease']>; lineName: string | null;
  isCurrent: () => boolean; headingRef: RefObject<HTMLHeadingElement | null>; onTransition: () => void; onClose: () => void;
}) {
  const [discard, setDiscard] = useState(false);
  const discardButton = useRef<HTMLButtonElement>(null);
  const conflictedReceipt = state.receiptOutcome === 'version_conflict';
  const live = () => isCurrent() && uploads.lease === lease && uploads.snapshot === state;
  const busy = ['hashing', 'saving', 'status_loading'].includes(state.phase);
  const confirmation = ['confirming', 'saving', 'unknown'].includes(state.phase) && state.operation !== null;
  const canRead = ['settled', 'conflict', 'status_ready', 'error'].includes(state.phase) && state.receipt !== null;
  const canComplete = ['settled', 'status_ready', 'error'].includes(state.phase) && state.operation === 'prepare' &&
    state.receipt?.recordedState === 'pending' && state.receipt.version === 1 && (!state.status ||
      state.status.recordedState === 'pending' && state.status.version === 1 && state.status.availability === 'pending');
  const canLink = state.phase === 'status_ready' && state.status?.recordedState === 'ready' &&
    state.status.version === 2 && state.status.availability === 'available';
  const transition = (action: () => void) => {
    if (!live()) return;
    onTransition();
    if (live()) action(); // focus/transition callbacks may synchronously replace scope.
  };
  return <section className="stock-request-page stock-photo-upload" aria-label="Добавление фото">
    <h2 ref={headingRef} tabIndex={-1}>Добавить фото к заявке</h2>
    <div><h3>{lineName ?? 'Позиция (ID): ' + state.lineId}</h3>
      <p className="secondary">ID заявки: {state.context?.requestId}</p></div>
    <p className="stock-request-notice">Фото поясняет заявку. Оно не подтверждает наличие или приёмку товара.</p>
    {['choosing', 'hashing'].includes(state.phase) && <div className="stock-request-create">
      <div><label htmlFor="stock-upload-file">Файл фото</label>
        <input id="stock-upload-file" type="file" accept="image/jpeg,image/png,image/webp" disabled={busy || discard}
          aria-invalid={state.issue === 'validation'} aria-describedby="stock-upload-file-help stock-upload-file-error"
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = ''; // Never retain File name/metadata in DOM or component state.
            if (file && !busy && !discard) transition(() => { void uploads.selectFile(file, lease); });
          }}/>
        <p id="stock-upload-file-help" className="secondary">JPEG, PNG или WebP, до 10 МБ. Выбор файла ещё не отправляет его.</p>
        <p id="stock-upload-file-error" className="stock-request-field-error" role="alert">{state.issue === 'unavailable' ?
          'Выбор файла прерван. Выберите фото снова.' : state.issue ? issues[state.issue] : ''}</p>
      </div>
      <div role="status">{state.phase === 'hashing' ? 'Проверяем выбранный файл…' : 'Выберите фото для этой позиции.'}</div>
    </div>}
    {state.upload && <p className="secondary">Выбранный файл: {Number(state.upload.command.payload.sourceBytes).toLocaleString('ru-RU')} байт.</p>}
    {confirmation && <section aria-label="Подтверждение действия с фото">
      <p>{state.operation === 'prepare' ? 'Сначала зарегистрируйте загрузку. Сам файл отправляется отдельным действием.' :
        state.operation === 'complete' ? 'Отправьте выбранный файл. Привязка к позиции потребует отдельного подтверждения.' :
        'Прикрепите принятый файл к этой позиции заявки.'}</p>
      {state.phase === 'unknown' && <p role="alert">Результат неизвестен. Действие могло выполниться. Повтор отправит то же действие с тем же файлом; новую загрузку не создавайте.</p>}
      <div className="stock-request-create-actions">
        <Button aria-disabled={busy || discard} onClick={() => {
          if (busy || discard) return;
          transition(() => { if (state.phase === 'unknown') void uploads.retry(lease); else void uploads.confirm(lease); });
        }}>{state.phase === 'saving' ? 'Отправляем…' : state.phase === 'unknown' ? 'Повторить то же действие' : operations[state.operation!]}</Button>
        <Button tone="secondary" aria-disabled={state.phase !== 'confirming' || discard} onClick={() => {
          if (state.phase === 'confirming' && !discard) transition(() => uploads.back(lease));
        }}>{state.operation === 'prepare' ? 'Выбрать другой файл' : 'Назад'}</Button>
      </div>
      <div role="status">{state.phase === 'saving' ? 'Ждём ответ сервера. Не отправляйте другое действие.' : ''}</div>
    </section>}
    {state.receipt && <section aria-label={conflictedReceipt ? 'Состояние файла на сервере' : 'Результат действия с фото'}>
      <p role="status">{conflictedReceipt ? 'Состояние на сервере: ' : ''}{recorded[state.receipt.recordedState]}</p>
      <p className="secondary">{conflictedReceipt ? 'Это состояние из ответа о конфликте, не результат вашего действия.' :
        'Это результат записанного действия, не проверка доступности сейчас.'} ID фото: {state.receipt.id}</p>
    </section>}
    {conflictedReceipt && <p role="alert">Файл изменился на сервере (409). Это действие не применено. Проверьте доступность перед следующим действием.</p>}
    {!['choosing', 'hashing', 'unknown'].includes(state.phase) && state.issue && <p role="alert">{issues[state.issue] ?? 'Действие не выполнено. Закройте загрузку и проверьте заявку.'}</p>}
    {state.status && <p role="status">{availability[state.status.availability]}{state.status.expiresAt !== null &&
      ' Срок хранения: ' + new Date(state.status.expiresAt).toLocaleString('ru-RU', { timeZone: 'UTC' }) + ' UTC.'}</p>}
    <div className="stock-request-create-actions">
      {canComplete && <Button aria-disabled={discard} onClick={() => { if (!discard) transition(() => { uploads.prepareComplete(lease); }); }}>Подготовить отправку файла</Button>}
      {(canRead || state.phase === 'status_loading') && <Button tone="secondary" aria-disabled={busy || discard} onClick={() => {
        if (live() && !busy && !discard) void uploads.readStatus(lease);
      }}>Проверить доступность файла</Button>}
      {canLink && <Button aria-disabled={discard} onClick={() => { if (!discard) transition(() => { uploads.prepareLink(lease); }); }}>Подготовить привязку фото</Button>}
    </div>
    <Button tone="quiet" ref={discardButton} onClick={() => { if (live()) setDiscard(true); }}>Закрыть загрузку</Button>
    {discard && <section aria-label="Закрытие загрузки">
      <p>Очистить выбранный файл и закрыть загрузку? Уже выполненные действия останутся на сервере. Закрытие их не отменяет.</p>
      {(state.phase === 'unknown' || state.phase === 'saving') && <p role="alert">Отправленное действие могло выполниться. После закрытия повторить его здесь уже нельзя.</p>}
      <div className="stock-request-create-actions">
        <Button tone="secondary" onClick={event => {
          if (!live()) return;
          if (document.activeElement === event.currentTarget) discardButton.current?.focus();
          if (live()) setDiscard(false);
        }}>Продолжить загрузку</Button>
        <Button onClick={() => { if (live()) onClose(); }}>Очистить и закрыть</Button>
      </div>
    </section>}
  </section>;
}
