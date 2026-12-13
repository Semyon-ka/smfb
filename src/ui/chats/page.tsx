import { useEffect, useId, useRef, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { Button } from '../components/controls.js';
import type { ChatSession } from './session.js';
import type { Outgoing } from './protocol.js';
import { ChatHistory } from './history.js';
import { incomingPhotoKey } from './attachments.js';
import { staffPath } from '../shell/staff-api.js';
import { ChatCustomerProfile } from './customer-profile.js';
import type { CustomerProfileSession } from '../customer-picker/session.js';
import './page.css';

const platforms = { telegram: 'Telegram', whatsapp: 'WhatsApp', max: 'MAX' };
const statuses: Record<Outgoing['state'], string> = { queued: 'В очереди', accepted: 'Принято каналом', failed: 'Отправка остановлена', unknown: 'Исход отправки неизвестен' };
const when = (value: string | number | null) => value === null ? 'Время не передано каналом' : new Date(value).toLocaleString('ru-RU');

// Intent: сотрудник выбирает разговор, читает контекст и явно отправляет один ответ.
// Hierarchy: текст переписки и composer; список тише. Existing white Paper, muted incoming,
// blue outgoing, teal primary; quiet borders, Onest 14/16, 4px base/20px section rhythm.
// Page is presentation only: no lifecycle, mount request, autofocus, storage or automatic send.
export function ChatPage({ session, actorId, customerProfile = null, embedded = false, orderPanel, openPhotoPicker }: {
  session: ChatSession['actions'];
  actorId?: string;
  customerProfile?: CustomerProfileSession['actions'] | null;
  embedded?: boolean;
  orderPanel?: (conversationId: string) => ReactNode;
  openPhotoPicker?: (lease: NonNullable<ChatSession['actions']['lease']>, chatId: string, accept: string) => void;
}) {
  const state = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot);
  const referenceId = useId();
  const attentionHintId = useId();
  const referenceHeading = useRef<HTMLHeadingElement>(null);
  const referenceTrigger = useRef<HTMLButtonElement>(null);
  const referenceOpen = state.reference !== null;
  useEffect(() => {
    if (referenceOpen) referenceHeading.current?.focus();
    else {
      referenceTrigger.current?.focus();
      referenceTrigger.current = null;
    }
  }, [referenceOpen]);
  const photoPicker = useRef<HTMLInputElement>(null);
  const replyField = useRef<HTMLTextAreaElement>(null);
  const lease = session.lease;
  if (state.phase !== 'ready' || !lease) return <p role="status">Доступ к чатам не подтверждён.</p>;
  const live = () => session.lease === lease && session.snapshot === state;
  const action = (run: () => void) => { if (live()) run(); };
  const outgoing = [...(state.detail?.outgoing ?? []), ...state.localOutgoing];
  const attention = state.attention;
  const attentionBusy = state.attentionPhase !== 'idle';
  const templates = state.templates, reference = state.reference;
  const photoInvalid = state.photo?.phase === 'invalid';
  const photo = (id: string, show = () => { void session.showPhoto(id, lease); }, incoming = false) => {
    const preview = state.previews[id];
    const observed = incoming || undefined;
    return <div className="chats-photo" key={id}>
      {preview?.phase === 'ready' && preview.src ? <img src={staffPath(preview.src)} alt="Прикреплённое фото" referrerPolicy="no-referrer"
        data-chat-content={observed} onError={() => { if (session.lease === lease) session.photoUnavailable(id, lease); }}/> :
        preview?.phase === 'loading' ? <div role="status"><Button tone="quiet" disabled aria-busy="true"
          data-chat-content={observed}>Загружаем фото…</Button></div> : preview?.phase === 'unavailable' ? <><p className="chats-meta" data-chat-content={observed}>Фото недоступно.</p>
          <Button tone="quiet" data-chat-content={observed} onClick={() => action(show)}>Повторить загрузку фото</Button></> :
          <Button tone="quiet" data-chat-content={observed} onClick={() => action(show)}>Показать фото</Button>}
    </div>;
  };
  return <div className="chats-workspace" data-chat-workspace data-chat-selected={state.selectedId !== null} data-chat-embedded={embedded}>
    {!embedded && <section className="chats-queue" aria-label="Диалоги">
      <div className="chats-toolbar"><h2>Диалоги</h2>
        <Button tone="secondary" aria-disabled={state.listPhase === 'loading'} onClick={() => action(() => { void session.list(lease, state.after); })}>Обновить диалоги</Button></div>
      <div className="chats-actions" role="group" aria-label="Папки диалогов">
        <Button tone={state.spamFolder ? 'quiet' : 'secondary'} aria-current={!state.spamFolder || undefined}
          onClick={() => action(() => { void session.openFolder(false, lease); })}>Рабочие</Button>
        <Button tone={state.spamFolder ? 'secondary' : 'quiet'} aria-current={state.spamFolder || undefined}
          onClick={() => action(() => { void session.openFolder(true, lease); })}>Спам</Button>
      </div>
      <div role="status" aria-live="polite">
        {state.listPhase === 'idle' && <p className="secondary">Загрузите доступные диалоги.</p>}
        {state.listPhase === 'loading' && <p>Загружаем диалоги…</p>}
        {state.listPhase === 'error' && <p className="chats-error">Не удалось загрузить диалоги. Повторите обновление.</p>}
        {state.listPhase === 'ready' && state.list?.conversations.length === 0 && <p>Диалогов на этой странице нет.</p>}
      </div>
      {state.list && <ul className="chats-conversations">{state.list.conversations.map(c => <li key={c.id}>
        <Button tone="quiet" className="chats-conversation" aria-current={c.id === state.selectedId ? 'true' : undefined}
          onClick={() => action(() => { void session.open(c.id, lease); })}>
          <span className="chats-name">{c.displayName || 'Имя не передано'}</span><span className="chats-meta">{platforms[c.platform]}</span>
        </Button></li>)}</ul>}
      <div className="chats-actions">
        {state.list?.hasMore && <Button tone="secondary" onClick={() => action(() => { void session.list(lease, state.list!.next); })}>Следующие диалоги</Button>}
        {state.after && <Button tone="quiet" aria-disabled={state.listPhase === 'loading'} onClick={() => action(() => { void session.list(lease); })}>К началу диалогов</Button>}
      </div>
      {state.selectedId && orderPanel?.(state.selectedId)}
    </section>}
    <section className="chats-dialog" aria-label="Переписка">
      {/* Existing Paper/Onest/48px controls: florist chooses literal reply text; admin edits the point catalog separately. No modal, focus transfer or second owner. */}
      <section className="chats-templates" aria-label="Шаблоны ответов">
        <div className="chats-toolbar"><h3>Шаблоны</h3><div className="chats-actions">
          <Button tone="secondary" disabled={templates.phase === 'loading' || templates.draft !== null && templates.writePhase !== 'conflict' || templates.writePhase === 'sending' || templates.writePhase === 'unknown'}
            onClick={() => action(() => { void session.loadTemplates(lease); })}>{templates.phase === 'idle' ? 'Загрузить шаблоны' : 'Обновить шаблоны'}</Button>
          {templates.canManage && templates.phase === 'ready' && templates.draft === null && <Button tone="quiet"
            onClick={() => action(() => session.editTemplates(lease))}>Изменить шаблоны</Button>}</div></div>
        <div role="status" aria-live="polite">
          {templates.phase === 'loading' && <p>Загружаем шаблоны…</p>}
          {templates.phase === 'error' && <p className="chats-error">Не удалось загрузить шаблоны. Повторите обновление.</p>}
          {templates.phase === 'ready' && !templates.catalog?.data.templates.length && <p className="secondary">Шаблонов пока нет.</p>}
          {templates.issue === 'insert_too_large' && <p className="chats-error">Шаблон не помещается в ответ. Набранный текст сохранён.</p>}
        </div>
        {templates.phase === 'ready' && templates.catalog?.data.templates.map(t => <details className="chats-template" key={t.id}>
          <summary>{t.title}</summary><p className="chats-message-text">{t.text}</p>
          {state.canReply && state.selectedId && <Button tone="secondary" disabled={state.detailPhase !== 'ready' || state.pending !== null}
            onClick={() => action(() => session.insertTemplate(t.id, lease))}>Вставить в ответ</Button>}</details>)}
        {templates.canManage && templates.draft !== null && <div className="chats-template-editor">
          <p className="chats-meta">Общие шаблоны этой точки. Изменения сохраняются отдельно от ответа клиенту.</p>
          {templates.draft.map((t, n) => <fieldset key={t.id}><legend>Шаблон {n + 1}</legend>
            <label htmlFor={'chat-template-title-' + t.id}>Название</label><input id={'chat-template-title-' + t.id} maxLength={120} value={t.title}
              onChange={e => action(() => session.changeTemplate(t.id, 'title', e.target.value, lease))}/>
            <label htmlFor={'chat-template-text-' + t.id}>Текст шаблона</label><textarea id={'chat-template-text-' + t.id} maxLength={16000} rows={4} value={t.text}
              onChange={e => action(() => session.changeTemplate(t.id, 'text', e.target.value, lease))}/>
            <Button tone="quiet" onClick={() => action(() => session.removeTemplate(t.id, lease))}>Удалить шаблон</Button></fieldset>)}
          <div className="chats-actions"><Button tone="secondary" disabled={templates.draft.length >= 100} onClick={() => action(() => session.addTemplate(lease))}>Добавить шаблон</Button>
            <Button tone="quiet" disabled={templates.writePhase === 'sending' || templates.writePhase === 'unknown'} onClick={() => action(() => session.cancelTemplates(lease))}>Отменить изменения шаблонов</Button></div>
          {templates.writePhase === 'idle' && <Button tone="secondary" onClick={() => action(() => session.prepareTemplates(lease))}>Проверить шаблоны</Button>}
          {templates.prepared && templates.writePhase === 'idle' && <div className="chats-recovery"><p>Подтвердите сохранение общих шаблонов: {templates.draft.length}.</p>
            {templates.draft.map(t => <div key={t.id}><strong>{t.title}</strong><p className="chats-message-text">{t.text}</p></div>)}
            <Button onClick={() => action(() => { void session.saveTemplates(lease); })}>Сохранить шаблоны</Button></div>}
          <div role="status" aria-live="polite">
            {templates.writePhase === 'sending' && <p>Сохраняем шаблоны…</p>}
            {templates.writePhase === 'unknown' && <div className="chats-recovery"><p className="chats-error">Ответ сервера потерян. Шаблоны могли сохраниться. Повтор проверит прежнюю команду, не новый ввод.</p>
              <Button tone="secondary" onClick={() => action(() => { void session.retryTemplates(lease); })}>Проверить ту же команду шаблонов</Button></div>}
            {templates.writePhase === 'conflict' && <div className="chats-recovery"><p className="chats-error">Общие шаблоны изменились. Ваш ввод сохранён. Текущая версия: {templates.catalog?.version}.</p>
              {templates.catalog?.data.templates.map(t => <div key={t.id}><strong>{t.title}</strong><p className="chats-message-text">{t.text}</p></div>)}
              <Button tone="secondary" disabled={templates.phase !== 'ready' || !templates.catalog} onClick={() => action(() => session.rebaseTemplates(lease))}>Принять текущую основу шаблонов</Button></div>}
            {templates.issue === 'validation' && <p className="chats-error">Заполните название и текст каждого шаблона. Допустимо до 100 шаблонов и 128000 знаков всего, без служебных знаков.</p>}
            {['too_large', 'rejected'].includes(templates.issue ?? '') && <p className="chats-error">Шаблоны не сохранены. Проверьте размер и текст; ввод сохранён.</p>}
          </div>
        </div>}
      </section>
      {customerProfile && <ChatCustomerProfile profile={customerProfile} live={live}
        customerId={state.selectedId && state.detailPhase === 'ready' && state.detail?.id === state.selectedId ? state.detail.customerId : undefined} />}
      {!state.selectedId ? <p className="secondary">Выберите диалог.</p> : <>
        <header className="chats-toolbar"><div>{!embedded && <h2>{state.detail?.displayName || 'Переписка'}</h2>}
          {state.detail && <span className="chats-meta">{platforms[state.detail.platform]}</span>}</div>
          <div className="chats-actions"><Button tone="secondary" aria-disabled={state.detailPhase === 'loading'} onClick={() => action(() => { void session.refresh(lease); })}>Обновить переписку</Button>
            {!embedded && <Button tone="quiet" onClick={() => action(() => session.close(lease))}>К диалогам</Button>}</div></header>
        <div role="status" aria-live="polite">
          {state.detailPhase === 'idle' && <p>Загрузите переписку заново. Неотправленный текст сохранён в этой вкладке.</p>}
          {state.detailPhase === 'loading' && <p>Загружаем переписку…</p>}
          {state.detailPhase === 'error' && <p className="chats-error">Не удалось загрузить переписку. Текст ответа сохранён. Повторите обновление.</p>}
        </div>
        {attention && <section className="chats-history" aria-label="Состояние диалога">
          <div role="status">
            <p><strong>{attention.spam ? 'В спаме' : attention.needsReply ? 'Нужно ответить' : 'Ответ не требуется'}</strong></p>
            <p className="chats-meta">{attention.responsibleStaffId === null ? 'Ответственный не назначен' :
              attention.responsibleStaffId === actorId ? 'Вы отвечаете за диалог' : 'Назначен сотрудник'}</p>
            {state.attentionPhase === 'sending' && <p>Сохраняем состояние диалога…</p>}
            {state.attentionPhase === 'refresh' && <p className="chats-meta">Обновите переписку, чтобы увидеть текущее состояние.</p>}
            {state.attentionPhase === 'unknown' && <p className="chats-error">Результат действия неизвестен.</p>}
            {state.attentionPhase === 'rejected' && <p className="chats-error">Действие отклонено. Обновите переписку и проверьте сообщения.</p>}
          </div>
          {state.canReply && <div className="chats-actions">
            {state.attentionPhase === 'unknown' && <Button tone="secondary"
              onClick={() => action(() => { void session.retryAttention(lease); })}>Проверить то же действие</Button>}
            {attention.spam ? <Button tone="secondary" disabled={attentionBusy}
              onClick={() => action(() => { void session.actAttention('restore', lease); })}>Восстановить</Button> : <>
              {(attention.responsibleStaffId === null || attention.responsibleStaffId !== actorId) &&
                <Button tone="secondary" disabled={attentionBusy}
                  onClick={() => action(() => { void session.actAttention('takeover', lease); })}>Взять общение на себя</Button>}
              {attention.needsReply && <Button tone="quiet" disabled={!state.canDismissAttention}
                aria-describedby={!attentionBusy && !state.canDismissAttention ? attentionHintId : undefined}
                onClick={() => action(() => { void session.actAttention('no_reply', lease); })}>Не требует ответа</Button>}
              <Button tone="quiet" disabled={attentionBusy}
                onClick={() => action(() => { void session.actAttention('spam', lease); })}>В спам</Button>
            </>}
          </div>}
          {state.canReply && attention.needsReply && !attention.spam && !attentionBusy && !state.canDismissAttention &&
            <p className="chats-meta" id={attentionHintId}>{state.seenPhase === 'loading' || state.seenPhase === 'sending' ?
              'Подтверждаем просмотр сообщений…' : 'Просмотрите входящие сообщения, чтобы снять отметку.'}</p>}
        </section>}
        <div className="chats-history">
          <div className="chats-toolbar"><h3>Входящие сообщения</h3>
            <Button tone="secondary" aria-disabled={state.detailPhase !== 'ready' || state.seenPhase !== 'idle'}
              onClick={() => action(() => { void session.firstUnread(lease); })}>К непрочитанным</Button></div>
          {state.readState && <p className="chats-meta" role="status">Непрочитанных: {state.readState.unreadCount}</p>}
          {['unknown','conflict','error'].includes(state.seenPhase) && <div className="chats-recovery" role="status">
            <p className="chats-error">{state.seenPhase === 'unknown' ? 'Не удалось подтвердить отметку просмотра.' : state.seenPhase === 'conflict' ? 'Отметка просмотра изменилась на другом устройстве.' : 'Не удалось обновить отметку просмотра.'}</p>
            <Button tone="secondary" onClick={() => action(() => { void session.retrySeen(lease); })}>{state.seenPhase === 'unknown' ? 'Проверить ту же отметку' : 'Повторить отметку просмотра'}</Button></div>}
        </div>
        {state.detail && <div className="chats-history">
          {state.hasEarlier && <Button tone="secondary" aria-disabled={state.detailPhase === 'loading' || !state.canLoadEarlier} onClick={() => action(() => { void session.previous(lease); })}>Более ранние входящие</Button>}
          {state.hasEarlier && !state.canLoadEarlier && <p className="chats-meta">Прокрутите историю вверх, чтобы загрузить более ранние сообщения.</p>}
          {state.detail.messages.length === 0 && <p>Входящих сообщений на этой странице нет.</p>}
          <ChatHistory key={state.selectedId + ':' + state.incomingView} messages={state.detail.messages} keyOf={m => String(m.sequence)} label="Входящие сообщения"
            visible={messages => { if (session.lease === lease && session.snapshot.selectedId === state.selectedId && session.snapshot.detail?.messages === state.detail?.messages)
              void session.observeIncoming(state.selectedId!, messages.filter(m => m.state !== 'deleted').map(m => ({sequence:m.sequence,revision:m.revision})),lease,state.incomingView); }}
            viewport={state.viewport && { key: String(state.viewport.sequence), offset: state.viewport.offset }}
            remember={anchor => { if (session.lease === lease) session.rememberViewport({ sequence: Number(anchor.key), offset: anchor.offset }, lease); }}>{m => <>
            {m.state === 'deleted' ? <p className="chats-message-text">Сообщение удалено в канале</p> :
              m.text.trim() ? <p className="chats-message-text" data-chat-content="text">{m.text}</p> :
                m.media.length === 0 && <p className="chats-meta" data-chat-content>Сообщение без текста</p>}
            {m.state === 'edited' && <span className="chats-meta">Изменено в канале</span>}
            {m.state === 'needs_reconciliation' && <p className="chats-error">Версии сообщения расходятся. Нужна сверка с каналом.</p>}
            {m.media.map((a, index) => a.photoRef ? <div key={incomingPhotoKey(a.photoRef)} className="chats-reference">
              {photo(incomingPhotoKey(a.photoRef), () => { void session.showIncomingPhoto(a.photoRef!, lease); }, true)}
              {state.canReference && <Button tone="secondary" disabled={referenceOpen} onClick={event => {
                const trigger = event.currentTarget;
                action(() => { referenceTrigger.current = trigger; void session.openReference(a.photoRef!, lease); });
              }}>Прикрепить к заказу</Button>}
            </div> :
              <p className="chats-meta" key={index} data-chat-content>{a.kind === 'photo' ? 'Фото' : 'Файл'}: {a.state === 'available' ? 'сохранено, просмотр недоступен' : a.state === 'pending' ? 'ещё не загружено' : a.state === 'unsupported' ? 'не поддерживается каналом' : 'недоступно'}</p>)}
            <time className="chats-meta" {...(m.occurredAt ? { dateTime: m.occurredAt } : {})}>{when(m.occurredAt)}</time>
          </>}</ChatHistory>
          {reference && <section className="chats-recovery chats-reference-picker" aria-labelledby={referenceId + '-heading'}>
            <h4 ref={referenceHeading} id={referenceId + '-heading'} tabIndex={-1}>Прикрепить фото к заказу</h4>
            {(reference.phase === 'ready' || reference.phase === 'lines' || reference.phase === 'error' && reference.orders.length > 0) && <>
              {reference.orders.length > 0 ? <>
                <label htmlFor={referenceId + '-order'}>Черновик заказа</label>
                <select id={referenceId + '-order'} value={reference.orderId} aria-disabled={reference.phase !== 'ready' || undefined}
                  onChange={event => { void session.selectReferenceOrder(event.target.value, lease); }}>
                  <option value="" disabled>Выберите заказ</option>
                  {reference.orders.map(order => <option key={order.id} value={order.id}>Заказ №{order.number}</option>)}
                </select>
                {reference.phase === 'ready' && reference.next !== null && <Button tone="secondary" onClick={() => { void session.moreReferenceOrders(lease); }}>Ещё заказы</Button>}
              </> : <p>У клиента нет черновиков заказов.</p>}
              {reference.phase === 'ready' && reference.orderId && <>
                {reference.lines.length > 0 && <>
                  <label htmlFor={referenceId + '-line'}>Позиция</label>
                  <select id={referenceId + '-line'} value={reference.createLine ? '' : reference.lineId}
                    onChange={event => session.selectReferenceLine(event.target.value, lease)}>
                    <option value="" disabled>Выберите позицию</option>
                    {reference.lines.map(line => <option key={line.lineId} value={line.lineId}>{line.title}</option>)}
                  </select>
                </>}
                <Button tone="secondary" selected={reference.createLine} onClick={() => session.newReferenceLine(lease)}>Новая позиция</Button>
                <Button disabled={!reference.lineId} onClick={() => { void session.submitReference(lease); }}>Прикрепить фото</Button>
              </>}
            </>}
            <div role="status" aria-live="polite">
              {reference.phase === 'orders' && <p>Загружаем заказы…</p>}
              {reference.phase === 'lines' && <p>Загружаем позиции…</p>}
              {reference.phase === 'sending' && <p>Прикрепляем фото…</p>}
              {reference.phase === 'error' && <p>Не удалось загрузить список. Закройте выбор и откройте его снова.</p>}
              {reference.phase === 'rejected' && <p>Фото не прикреплено. Проверьте доступность фото и позиции.</p>}
              {reference.phase === 'saved' && reference.command && <p>Фото прикреплено к позиции. <a
                href={staffPath('/media/' + reference.command.objectId + '/content/order-line-inbox-photo/' + reference.command.objectId)}
                target="_blank" rel="noreferrer">Открыть фото</a>{reference.createLine && ' Заполните новую позицию в заказе.'}</p>}
              {reference.phase === 'unknown' && <p>Прикрепление фото не подтверждено.</p>}
            </div>
            {reference.phase === 'unknown' ? <Button tone="secondary" onClick={() => { void session.submitReference(lease); }}>Проверить ту же команду</Button> :
              <Button tone="quiet" disabled={reference.phase === 'sending'} onClick={() => session.closeReference(lease)}>
                {reference.phase === 'saved' || reference.phase === 'rejected' || reference.phase === 'error' ? 'Закрыть' : 'Отмена'}
              </Button>}
          </section>}
          {state.detail.hasMore && <Button tone="secondary" aria-disabled={state.detailPhase === 'loading' || !state.canLoadLater} onClick={() => action(() => { void session.next(lease); })}>Следующие входящие сообщения</Button>}
          {state.detail.hasMore && !state.canLoadLater && <p className="chats-meta">Прокрутите историю вниз, чтобы загрузить следующие сообщения.</p>}
          {state.detail.unresolved > 0 && <p className="chats-error">Есть события без исходного сообщения: {state.detail.unresolved}.</p>}
          {state.detail.unsupported.map(u => <p className="chats-meta" key={u.sequence}>Событие канала не поддерживается: {u.description}</p>)}
        </div>}
        {outgoing.length > 0 && <div className="chats-history"><h3>Исходящие сообщения</h3>
          <Button tone="secondary" aria-disabled={state.outgoingPhase === 'loading'}
            onClick={() => action(() => { void session.latestOutgoing(lease); })}>Последние исходящие</Button>
          {state.detail?.outgoingHasMore && <Button tone="secondary" aria-disabled={state.outgoingPhase === 'loading' || !state.canEarlierOutgoing}
            onClick={() => action(() => { void session.earlierOutgoing(lease); })}>Более ранние исходящие</Button>}
          {state.detail?.outgoingHasMore && !state.canEarlierOutgoing && <p className="chats-meta">Прокрутите историю вверх, чтобы загрузить более ранние сообщения.</p>}
          {state.outgoingPhase === 'loading' && <p role="status">Загружаем исходящие сообщения…</p>}
          {state.outgoingPhase === 'error' && <p role="alert" className="chats-error">Не удалось загрузить исходящие. Повторите загрузку.</p>}
          <ChatHistory key={state.selectedId + ':' + state.outgoingView} messages={outgoing} keyOf={m => m.messageId} label="Исходящие сообщения" outgoing
            viewport={state.outgoingViewport && { key: state.outgoingViewport.messageId, offset: state.outgoingViewport.offset }}
            remember={anchor => { if (session.lease === lease) session.rememberOutgoingViewport({ messageId: anchor.key, offset: anchor.offset }, lease); }}>{m => {
            const restoreUnavailable = !state.canReply ? 'Нет права отвечать клиенту.' : state.detailPhase !== 'ready' ? 'Обновите переписку.' :
              m.attachments === null || m.attachments.length > 0 && !state.canAttach ? 'Нет доступа к вложениям этого сообщения.' : null;
            const restoreBusy = state.draft !== '' || state.pending !== null || state.photo !== null || state.attachments.length > 0;
            const editorMatches = restoreUnavailable === null && state.pending === null && state.photo === null && m.attachments !== null &&
              (m.text.trim() !== '' || m.attachments.length > 0) && state.draft === m.text && state.attachments.length === m.attachments.length &&
              m.attachments.every((a, index) => a.id === state.attachments[index]?.id && a.version === state.attachments[index]?.version && a.hash === state.attachments[index]?.hash);
            const restoreHint = restoreUnavailable ?? (editorMatches ? 'Ответ в редакторе. Проверьте его и отправьте отдельно.' : restoreBusy ?
              'Сначала завершите или очистите текущий ответ.' : 'Верните текст и фото в редактор. Новая отправка — отдельной кнопкой.');
            const authorLabel = actorId === m.authorStaffId ? 'Вы' : actorId ? 'Другой сотрудник' : 'Сотрудник';
            return <>
            {m.authorStaffId && <p className="chats-meta">{authorLabel}</p>}
            <p className="chats-message-text">{m.text}</p><p className={m.status.state === 'failed' || m.status.state === 'unknown' ? 'chats-error' : 'chats-meta'}>{statuses[m.status.state]}</p>
            {m.attachments?.map(a => photo(a.id))}
            {m.status.state === 'accepted' && <p className="chats-meta">Канал принял сообщение. Прочтение не подтверждено.</p>}
            {m.status.state === 'unknown' && <p className="chats-meta">Не отправляйте это сообщение заново без сверки с каналом.</p>}
            {m.status.state === 'failed' && m.status.phase === 'dead_letter' && <>
              <p className="chats-meta" id={'chat-restore-' + m.messageId} role="status" aria-live="polite">{restoreHint}</p>
              <Button tone={restoreBusy ? 'quiet' : 'secondary'} disabled={restoreUnavailable !== null} aria-disabled={restoreBusy}
                aria-describedby={'chat-restore-' + m.messageId}
                onClick={() => { if (!restoreBusy) action(() => session.restoreFailed(m.messageId, lease)); }}>Вернуть в редактор</Button>
            </>}
            {m.createdAt !== null && <time className="chats-meta">{when(m.createdAt)}</time>}
            <Button tone="quiet" aria-disabled={!state.canCheckStatus} onClick={() => action(() => { void session.checkStatus(m.messageId, lease); })}>Проверить состояние</Button>
          </>; }}</ChatHistory>
          {state.outgoingHasLater && <Button tone="secondary" aria-disabled={state.outgoingPhase === 'loading' || !state.canLaterOutgoing}
            onClick={() => action(() => { void session.laterOutgoing(lease); })}>Более поздние исходящие</Button>}
          {state.outgoingHasLater && !state.canLaterOutgoing && <p className="chats-meta">Прокрутите историю вниз, чтобы загрузить следующие сообщения.</p>}
        </div>}
        {state.statusBusy && <p role="status">Проверяем состояние отправки…</p>}
        {state.issue === 'status_unavailable' && <p role="alert" className="chats-error">Не удалось проверить состояние. Прежний результат не изменён.</p>}
        {outgoing.some(m => m.attachments === null) && <p className="chats-meta">Для просмотра вложений требуется право на медиа.</p>}
        {state.canReply ? <form className="chats-composer" onSubmit={event => { event.preventDefault(); action(() => { void session.send(lease); }); }}>
          <label htmlFor="chat-reply">Ответ клиенту</label>
          <textarea ref={replyField} id="chat-reply" value={state.draft} maxLength={16000} rows={4} aria-describedby="chat-draft-help chat-send-state"
            aria-invalid={state.issue === 'validation' || state.issue === 'too_large'} onChange={event => action(() => session.change(event.target.value, lease))}/>
          <p id="chat-draft-help" className="chats-meta">Неотправленный текст хранится только в этой вкладке. Enter добавляет строку.</p>
          {(state.canAttach || photoInvalid) && <div className="chats-photo-picker">
            {state.canAttach && <>
              <label htmlFor="chat-photo">Фото к ответу</label>
              <input ref={photoPicker} id="chat-photo" type="file" accept="image/jpeg,image/png,image/webp"
                aria-invalid={photoInvalid || undefined} aria-describedby={photoInvalid ? 'chat-photo-help chat-photo-error' : 'chat-photo-help'}
                disabled={state.pending !== null || state.photo?.phase === 'attaching' || state.photo?.phase === 'unknown' || state.attachments.length >= 16}
                onClick={openPhotoPicker ? event => {
                  event.preventDefault();
                  const chatId = state.selectedId, accept = event.currentTarget.accept;
                  if (chatId) action(() => openPhotoPicker(lease, chatId, accept));
                } : undefined}
                onChange={event => { const file = event.target.files?.[0]; if (file) action(() => session.choosePhoto(file, lease)); event.target.value = ''; }}/>
              <p id="chat-photo-help" className="chats-meta">JPEG, PNG или WebP, до 10 МиБ. Прикрепление не отправляет сообщение.</p>
            </>}
            {state.photo && <div role="status" aria-live="polite">
              {photoInvalid ? <p id="chat-photo-error" role="alert" className="chats-error">{state.canAttach ? 'Выберите изображение размером до 10 МиБ.' : 'Файл не подходит для отправки.'}</p> : <>
                <p>{state.photo.phase === 'attaching' ? 'Прикрепляем фото…' : state.photo.phase === 'unknown' ? 'Ответ сервера потерян. Фото могло сохраниться; повтор использует тот же файл.' : state.photo.phase === 'error' ? 'Не удалось прикрепить фото. Выберите другой файл или повторите.' : 'Файл выбран.'}</p>
                <Button tone="secondary" disabled={state.photo.phase === 'attaching' || state.pending !== null}
                  onClick={() => action(() => { void session.attachPhoto(lease); })}>{state.photo.phase === 'unknown' ? 'Повторить прикрепление' : 'Прикрепить фото'}</Button>
              </>}
              {state.photo.phase !== 'attaching' && state.photo.phase !== 'unknown' && <Button tone="quiet" onClick={() => action(() => {
                session.removePhoto(null, lease);
                (photoPicker.current ?? replyField.current)?.focus();
              })}>Убрать выбранный файл</Button>}
            </div>}
          </div>}
          {state.attachments.map(a => <div key={a.id}>{photo(a.id)}<Button tone="quiet" disabled={state.pending !== null || state.photo?.phase === 'attaching' || state.photo?.phase === 'unknown'}
            onClick={() => action(() => session.removePhoto(a.id, lease))}>Убрать фото из ответа</Button></div>)}
          <div id="chat-send-state" role="status" aria-live="polite">
            {state.pending?.phase === 'sending' && <p>Передаём сообщение в очередь…</p>}
            {state.pending?.phase === 'unknown' && <div className="chats-recovery"><p className="chats-error">Ответ сервера потерян. Сообщение могло попасть в очередь.</p>
              <p className="chats-message-text">{state.pending.text}</p>
              <Button tone="secondary" onClick={() => action(() => { void session.retry(lease); })}>Проверить ту же команду</Button></div>}
            {state.issue === 'validation' && <p className="chats-error">Введите текст без служебных знаков.</p>}
            {state.issue === 'too_large' && <p className="chats-error">Сообщение слишком велико. Сократите текст.</p>}
            {state.issue === 'rejected' && <p className="chats-error">Сервер отклонил сообщение. Проверьте текст; ввод сохранён.</p>}
          </div>
          <Button type="submit" disabled={state.pending !== null || state.detailPhase !== 'ready' || state.photo !== null || !state.draft.trim() && !state.attachments.length}>Отправить</Button>
        </form> : <p className="secondary">Только просмотр. Нет права отвечать клиенту.</p>}
      </>}
    </section>
  </div>;
}
