import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Button, Select } from '../components/controls.js';
import type { StockRequestSession } from './session.js';
import type { RequestStatus, RequestSnapshot, RequestEvent, RequestLine } from './reader.js';
import type { StockRequestCommandSession } from './command-session.js';
import { StockRequestCreate } from './create-form.js';
import { StockRequestComment } from './comment-form.js';
import { StockRequestStatus } from './status-form.js';
import { StockRequestProgress } from './progress-form.js';
import { StockRequestPhotoView } from './photo-view.js';
import type { StockRequestPhotoSession } from './photo-session.js';
import type { StockRequestPhotoUploadSession } from './photo-upload-session.js';
import { StockRequestPhotoUpload } from './photo-upload-form.js';
import './page.css';

type Actions = StockRequestSession['actions'];
const statuses: Record<RequestStatus, string> = { open: 'Открыта', in_progress: 'В работе', closed: 'Закрыта', cancelled: 'Отменена' };
const options = [{ value: '', label: 'Все статусы' }, ...Object.entries(statuses).map(([value, label]) => ({ value, label }))];
const actions: Record<RequestEvent['action'], string> = { create: 'Заявка создана', comment: 'Комментарий', state: 'Статус изменён', progress: 'Отметка выполнения' };
const date = (value: string) => new Date(value).toLocaleString('ru-RU', { timeZone: 'UTC' }) + ' UTC';
const unit = (value: RequestLine['unit']) => value === 'piece' ? 'шт.' : value === 'sheet' ? 'листов' : 'Единица не указана';
const number = (value: number) => value.toLocaleString('ru-RU');
const error = (code: string | null) => code === 'invalid_response' ? 'Ответ не удалось прочитать. Повторите загрузку.' :
  code === 'invalid_query' ? 'Проверьте условия поиска и повторите.' : 'Нет ответа сервера. Повторите при восстановлении связи.';
const noSubscribe = () => () => {};

// Presentation only: no lifecycle, mount reads, commands or automatic selection. Every callback
// captures THIS verified render's lease; an old handler cannot borrow a resumed owner's lease.
export function StockRequestPage({ session, commands = null, photos = null, uploads = null }: { session: Actions; commands?: StockRequestCommandSession['actions'] | null;
  photos?: StockRequestPhotoSession['actions'] | null; uploads?: StockRequestPhotoUploadSession['actions'] | null }) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot);
  const commandState = useSyncExternalStore(commands?.subscribe ?? noSubscribe, () => commands?.snapshot ?? null, () => commands?.snapshot ?? null);
  const commandLease = commands?.lease;
  const uploadState = useSyncExternalStore(uploads?.subscribe ?? noSubscribe, () => uploads?.snapshot ?? null, () => uploads?.snapshot ?? null);
  const uploadLease = uploads?.lease;
  const lease = session.lease;
  const back = useRef<HTMLButtonElement>(null), heading = useRef<HTMLHeadingElement>(null);
  const listStatus = useRef<HTMLDivElement>(null), historyStatus = useRef<HTMLDivElement>(null);
  const focus = useRef<{ source: HTMLElement; lease: object; target: 'back' | 'heading' | 'list' | 'history' } | null>(null);
  const beginFocus = (source: HTMLElement, target: 'back' | 'heading' | 'list' | 'history') => {
    if (lease && session.lease === lease && document.activeElement === source) focus.current = { source, lease, target };
  };
  useLayoutEffect(() => {
    const pending = focus.current; focus.current = null;
    if (!pending || state.phase !== 'ready' || session.lease !== pending.lease) return;
    // Move once, at the explicit surface/loading change. Never focus again on the response,
    // and never take focus from someone who has already moved away. No text-field autofocus.
    if (document.activeElement !== pending.source && document.activeElement !== document.body) return;
    const target = { back, heading, list: listStatus, history: historyStatus }[pending.target];
    target.current?.focus();
  });
  if (state.phase !== 'ready' || !lease) return <p role="status">Доступ к заявкам не подтверждён.</p>;
  const live = () => session.lease === lease && session.snapshot === state &&
    (!commands || commands.lease === commandLease && commands.snapshot === commandState && commandState?.phase === 'closed');
  // Same-scope recovery intentionally may have no selected read card. Render the retained
  // upload intent directly, by its verified IDs; reopening the parent would erase recovery.
  if (uploads && uploadState?.context && uploadState.lineId && uploadLease) return <StockRequestPhotoUpload
    uploads={uploads} state={uploadState} lease={uploadLease} isCurrent={live} headingRef={heading}
    lineName={state.selected.request?.data.id === uploadState.context.requestId ?
      state.selected.request.data.lines.find(line => line.id === uploadState.lineId)?.name ?? null : null}
    onTransition={() => { if (document.activeElement instanceof HTMLElement) beginFocus(document.activeElement, 'heading'); }}
    onClose={() => {
      if (!live() || uploads.lease !== uploadLease || uploads.snapshot !== uploadState) return;
      if (document.activeElement instanceof HTMLElement) beginFocus(document.activeElement, state.selected.phase === 'closed' ? 'heading' : 'back');
      uploads.close(uploadLease);
    }}/>;
  if (commands && commandState && commandLease && commandState.progressInput !== null) return <StockRequestProgress commands={commands} state={commandState}
    lease={commandLease} headingRef={heading} onTransition={() => {
      if (document.activeElement instanceof HTMLElement) beginFocus(document.activeElement, 'heading');
    }} onClose={() => {
      if (commands.lease !== commandLease || commands.snapshot !== commandState || session.lease !== lease || session.snapshot !== state) return;
      if (commands.close(commandLease) && session.lease === lease && session.snapshot === state) session.close(lease);
    }} receipt={commandState.current || commandState.base ? <RequestDetails showHeading={false} request={(commandState.current ?? commandState.base)!}/> : null}/>;
  if (commands && commandState && commandLease && commandState.stateInput !== null) return <StockRequestStatus commands={commands} state={commandState}
    lease={commandLease} headingRef={heading} onTransition={() => {
      if (document.activeElement instanceof HTMLElement) beginFocus(document.activeElement, 'heading');
    }} onClose={() => {
      if (commands.lease !== commandLease || commands.snapshot !== commandState || session.lease !== lease || session.snapshot !== state) return;
      if (commands.close(commandLease) && session.lease === lease && session.snapshot === state) session.close(lease);
    }} receipt={commandState.current || commandState.base ? <RequestDetails showHeading={false} request={(commandState.current ?? commandState.base)!}/> : null}/>;
  if (commands && commandState && commandLease && commandState.commentInput !== null) return <StockRequestComment commands={commands} state={commandState}
    lease={commandLease} headingRef={heading} onTransition={() => {
      if (document.activeElement instanceof HTMLElement) beginFocus(document.activeElement, 'heading');
    }} onClose={() => {
      if (commands.lease !== commandLease || commands.snapshot !== commandState || session.lease !== lease || session.snapshot !== state) return;
      if (commands.close(commandLease) && session.lease === lease && session.snapshot === state) session.close(lease);
    }} receipt={commandState.current || commandState.base ? <RequestDetails showHeading={false} request={(commandState.current ?? commandState.base)!}/> : null}/>;
  if (commands && commandState && commandLease && commandState.phase !== 'closed') return <StockRequestCreate commands={commands} state={commandState}
    lease={commandLease} catalog={{actions:session,state,lease}} headingRef={heading} onTransition={() => {
      if (document.activeElement instanceof HTMLElement) beginFocus(document.activeElement, 'heading');
    }} receipt={commandState.current || commandState.base ? <RequestDetails showHeading={false} request={(commandState.current ?? commandState.base)!}/> : null}/>;
  const selected = state.selected, history = state.history;
  if (selected.phase !== 'closed') return <section className="stock-request-page" aria-label="Карточка заявки">
    <Button tone="quiet" ref={back} onClick={event => { beginFocus(event.currentTarget, 'heading'); session.close(lease); }}>К списку заявок</Button>
    {selected.phase === 'loading' ? <p role="status">Загружаем заявку…</p> : selected.phase !== 'ready' || !selected.request ? <>
      <p role="alert">{selected.phase === 'not_found' ? 'Заявка не найдена.' : error(selected.error)}</p>
      <Button tone="secondary" onClick={event => { if (selected.id) { beginFocus(event.currentTarget, 'back'); void session.open(selected.id, lease); } }}>Повторить загрузку заявки</Button>
    </> : <>
      {commands && commandState?.phase === 'closed' && commandLease && <div className="stock-request-create-actions"><Button onClick={event => {
        if (commands.lease !== commandLease || commands.snapshot !== commandState || session.lease !== lease || session.snapshot !== state) return;
        beginFocus(event.currentTarget, 'heading'); void commands.open(selected.request!.data.id, commandLease);
      }}>Добавить комментарий</Button>
        {!['closed', 'cancelled'].includes(selected.request.data.status) && <Button tone="secondary" onClick={event => {
          if (commands.lease !== commandLease || commands.snapshot !== commandState || session.lease !== lease || session.snapshot !== state) return;
          beginFocus(event.currentTarget, 'heading'); void commands.openState(selected.request!.data.id, commandLease);
        }}>Изменить статус</Button>}
        {!['closed', 'cancelled'].includes(selected.request.data.status) && <Button tone="secondary" onClick={event => {
          if (commands.lease !== commandLease || commands.snapshot !== commandState || session.lease !== lease || session.snapshot !== state) return;
          beginFocus(event.currentTarget, 'heading'); void commands.openProgress(selected.request!.data.id, commandLease);
        }}>Отметить выполнение</Button>}</div>}
      <RequestDetails request={selected.request} photos={photos} uploads={uploads} isCurrent={live}
        onUploadTransition={() => { if (document.activeElement instanceof HTMLElement) beginFocus(document.activeElement, 'heading'); }}/>
      <section className="stock-request-history" aria-label="История заявки">
        <div className="stock-request-heading"><h3>История заявки</h3>
          <Button tone="secondary" aria-disabled={history.phase === 'loading'} onClick={() => {
            if (history.phase !== 'loading') void session.history(lease);
          }}>{history.phase === 'closed' ? 'Показать историю' : 'Обновить историю'}</Button>
        </div>
        <div role="status" tabIndex={-1} ref={historyStatus}>{history.phase === 'loading' ? 'Загружаем историю…' : history.phase === 'empty' ? 'Записей на этой странице нет.' : ''}</div>
        {history.phase === 'error' && <><p role="alert">{error(history.error)}</p>
          <Button tone="secondary" onClick={event => { beginFocus(event.currentTarget, 'history'); void session.history(lease, history.afterVersion); }}>Повторить загрузку истории</Button></>}
        {history.phase === 'ready' && history.page && <>
          <ol className="stock-request-events">{history.page.events.map(event => <li key={event.version}>
            <div className="stock-request-heading"><h4>{actions[event.action]} · версия {event.version}</h4><Status value={event.status}/></div>
            <p className="secondary">{date(event.occurredAt)} · Автор (ID): {event.actorId}</p>
            <p className="stock-request-comment">{event.comment || 'Без комментария'}</p>
            <details><summary>Отметки по позициям</summary><ul>{event.fulfilled.map(item => {
              const line = selected.request!.data.lines.find(line => line.id === item.lineId);
              return <li key={item.lineId}>{line?.name ?? item.lineId}: {number(item.quantity)}{line?.unit ? ' ' + unit(line.unit) : ' · Единица не указана'}</li>;
            })}</ul></details>
          </li>)}</ol>
          {history.page.hasMore && <Button tone="secondary" onClick={event => { beginFocus(event.currentTarget, 'history'); void session.history(lease, history.page!.events.at(-1)!.version); }}>Следующая страница истории</Button>}
          {history.afterVersion > 0 && <p className="secondary">Показаны записи после версии {history.afterVersion}. «Обновить историю» возвращает начало.</p>}
        </>}
      </section>
    </>}
  </section>;
  const list = state.list;
  return <section className="stock-request-page" aria-label="Заявки на товар">
    <div className="stock-request-heading"><h2 ref={heading} tabIndex={-1}>Заявки на товар</h2>
      {commands && commandState?.phase === 'closed' && commandLease && <Button onClick={event => {
        if (commands.lease === commandLease && commands.snapshot === commandState) { beginFocus(event.currentTarget, 'heading'); commands.openNew(commandLease); }
      }}>Новая заявка</Button>}</div>
    <form className="stock-request-search" onSubmit={event => { event.preventDefault(); if (list.phase !== 'loading') void session.search(lease); }}>
      <div><label htmlFor="stock-request-query">Товар или описание</label><input id="stock-request-query" type="search" maxLength={200}
        value={state.query.query} onChange={event => session.editSearch(event.target.value, state.query.status, lease)}/></div>
      <div><label htmlFor="stock-request-status">Статус заявки</label><Select id="stock-request-status" value={state.query.status ?? ''} options={options}
        onChange={value => session.editSearch(state.query.query, value ? value as RequestStatus : null, lease)}/></div>
      <Button type="submit" aria-disabled={list.phase === 'loading'}>Найти заявки</Button>
    </form>
    <div role="status" tabIndex={-1} ref={listStatus}>{list.phase === 'idle' ? 'Нажмите «Найти заявки», чтобы увидеть заявки этой точки.' :
      list.phase === 'loading' ? 'Ищем заявки…' : list.phase === 'empty' ? 'По этим условиям заявок нет.' :
      list.phase === 'ready' && list.page ? `На странице: ${list.page.requests.length}.` : ''}</div>
    {list.phase === 'error' && <><p role="alert">{error(list.error)}</p>
      <Button tone="secondary" onClick={event => { beginFocus(event.currentTarget, 'list'); void session.search(lease, list.afterId); }}>Повторить поиск</Button></>}
    {list.phase === 'ready' && list.page && <>
      <ul className="stock-request-list">{list.page.requests.map(request => <li key={request.data.id}>
        <Button tone="quiet" className="stock-request-row" onClick={event => { beginFocus(event.currentTarget, 'back'); void session.open(request.data.id, lease); }}
          aria-label={`Открыть заявку: ${request.data.lines[0]!.name}. ${statuses[request.data.status]}. ID ${request.data.id}`}>
          <span className="stock-request-row-title">{request.data.lines[0]!.name}{request.data.lines.length > 1 ? ` · ещё ${request.data.lines.length - 1}` : ''}</span>
          <Status value={request.data.status}/>
          <span className="secondary">{request.data.neededAt ? 'Нужно к ' + date(request.data.neededAt) : 'Без срока'}</span>
          <span className="secondary">Создана {date(request.data.createdAt)} · ID {request.data.id}</span>
        </Button>
      </li>)}</ul>
      {list.page.hasMore && <Button tone="secondary" onClick={event => { beginFocus(event.currentTarget, 'list'); void session.search(lease, list.page!.requests.at(-1)!.data.id); }}>Следующая страница заявок</Button>}
    </>}
    {list.afterId && list.phase !== 'loading' && <Button tone="quiet" onClick={event => { beginFocus(event.currentTarget, 'list'); void session.search(lease); }}>К началу списка</Button>}
    <p className="secondary stock-request-boundary">{commands && commandLease ? 'Можно создать заявку, добавить комментарий, отметить выполнение или вручную изменить статус.' : 'Доступен просмотр заявок. Для изменения нужно право на заявки.'}</p>
  </section>;
}
function Status({ value }: { value: RequestStatus }) {
  return <span className={'stock-request-status stock-request-status--' + value}>{statuses[value]}</span>;
}
function RequestDetails({ request, showHeading = true, photos = null, uploads = null, isCurrent = () => false, onUploadTransition = () => {} }: { request: RequestSnapshot; showHeading?: boolean;
  photos?: StockRequestPhotoSession['actions'] | null; uploads?: StockRequestPhotoUploadSession['actions'] | null; isCurrent?: () => boolean; onUploadTransition?: () => void }) {
  const data = request.data;
  return <>
    <div className="stock-request-heading">{showHeading && <h2>Заявка на товар</h2>}<Status value={data.status}/></div>
    <dl className="stock-request-facts">
      <div><dt>Нужно к</dt><dd>{data.neededAt ? date(data.neededAt) : 'Без срока'}</dd></div>
      <div><dt>Создана</dt><dd>{date(data.createdAt)}</dd></div>
      <div><dt>Автор (ID)</dt><dd>{data.createdBy}</dd></div>
      <div><dt>ID заявки · версия {request.version}</dt><dd>{data.id}</dd></div>
      {data.completedBy && <div><dt>{data.status === 'cancelled' ? 'Отменил (ID)' : 'Закрыл (ID)'}</dt><dd>{data.completedBy}</dd></div>}
      {data.completedAt && <div><dt>Завершена</dt><dd>{date(data.completedAt)}</dd></div>}
    </dl>
    <p className="stock-request-notice">Отметки выполнения — не приёмка и не наличие товара. Заявка не меняет остатки.</p>
    <section aria-label="Позиции заявки"><h3>Товар</h3><ul className="stock-request-lines">{data.lines.map(line => <li key={line.id}>
      <h4>{line.name}</h4>{photos && <StockRequestPhotoView photos={photos} uploads={uploads} request={request} line={line} isCurrent={isCurrent} onUploadTransition={onUploadTransition}/>}
      {line.description && <p className="stock-request-comment">{line.description}</p>}
      <p className="secondary">{unit(line.unit)}</p>
      <dl className="stock-request-quantities">
        <div><dt>Запрошено</dt><dd>{number(line.quantity)}</dd></div>
        <div><dt>Отмечено выполненным</dt><dd>{number(line.reportedFulfilledQuantity)}</dd></div>
        <div><dt>Осталось по заявке</dt><dd>{number(line.remainingQuantity)}</dd></div>
        <div><dt>Отменено</dt><dd>{number(line.cancelledQuantity)}</dd></div>
        <div><dt>Закрыто без выполнения</dt><dd>{number(line.closedUnfulfilledQuantity)}</dd></div>
      </dl>
    </li>)}</ul></section>
    <section aria-label="Последняя запись"><h3>Последняя запись</h3>
      <p>{actions[data.lastEvent.action]} · версия {data.lastEvent.version}</p>
      <p className="stock-request-comment">{data.lastEvent.comment || 'Без комментария'}</p>
      <p className="secondary">{date(data.lastEvent.occurredAt)} · Автор (ID): {data.lastEvent.actorId}</p>
    </section>
  </>;
}
