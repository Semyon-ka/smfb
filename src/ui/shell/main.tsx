import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Workspace } from './workspace.js';
import { staffFetch } from './staff-api.js';
import { SECTIONS, routesFor } from '../navigation/routes.js';
import type { Section } from '../navigation/routes.js';
import { SettingsPage } from '../settings/page.js';
import type { AiProviderClient } from '../settings/ai-provider-client.js';
import { StaffAccountsPage } from '../access/page.js';
import type { StaffPending } from '../access/page.js';
import { CustomerPage } from '../customer-picker/page.js';
import { StockWorkspacePage } from '../stock-requests/workspace-page.js';
import { OrderEditorPage } from '../order-editor/page.js';
import { OrderChatArea } from '../order-editor/chat.js';
import type { ProposeOrder } from '../ai/order-suggestion.js';
import type { OrderChatSession } from '../order-editor/chat-session.js';
import type { OrderEditorSession } from '../order-editor/session.js';
import type { CustomerPickerReader } from '../customer-picker/reader.js';
import { ChatPage } from '../chats/page.js';
import { ChatOrderPanel } from '../chats/order-panel.js';
import { CashPage, CashStartPrompt } from '../cash/page.js';
import { BouquetsPage } from '../bouquets/page.js';
import { TodayPage } from '../today/page.js';
import { createTodayFilePicker } from '../today/file-picker.js';
import type { TodayPhotoChoice, TodayPhotoKey } from '../today/client.js';
import { Button, UiProvider } from '../components/controls.js';
import '../tokens/shell.css';
import '../settings/settings.css';
import '../tokens/smfb.css';

const workspace = new Workspace(staffFetch);
const roles = { admin: 'Администратор', florist: 'Флорист', manager: 'Менеджер' };
const sectionIcons: Record<Section, string> = {
  orders: 'clipboard-list', chat: 'messages', bouquets: 'flower', today: 'flower', stock: 'box',
  cash: 'cash', access: 'users', settings: 'settings',
};

// An inert URL marker survives a same-tab reload without storing identity or credentials.
// This is a recovery hint, not authorization or a cross-tab/session revocation mechanism.
function markPendingLogout(pending: boolean) {
  const url = new URL(window.location.href);
  if (pending) url.searchParams.set('signout', 'pending');
  else url.searchParams.delete('signout');
  window.history.replaceState(null, '', url.href);
}

// One existing SMFB workspace surface: the picker selects a candidate, never saves the order.
// Subscribe here so a fresh actual picker choice reaches the editor without route remount/IO.
function OrderEditorSurface({session,reader,customerArea,chat,actorId,proposeOrder}:{session:OrderEditorSession['actions'];reader:CustomerPickerReader;customerArea:ReactNode;chat:OrderChatSession['actions']|null;actorId:string;proposeOrder?:ProposeOrder|undefined}) {
  const picker = useSyncExternalStore(reader.subscribe, () => reader.snapshot, () => reader.snapshot);
  return <OrderEditorPage session={session} selectedCustomer={picker.selected} customerArea={customerArea} chatArea={chat&&<OrderChatArea session={chat} actorId={actorId} editor={session} proposeOrder={proposeOrder}/>}/>;
}

const subscribeToNoOrder = () => () => {};
type Chats = NonNullable<Workspace['chats']>;
function staffScope(context: NonNullable<Workspace['snapshot']['context']>): string {
  return JSON.stringify([context.tenantId, context.actorId, context.location.id, context.location.kind,
    context.access.assignmentId, context.access.version, context.access.role, context.access.permissions]);
}

function App({proposeOrder, aiProvider}: {proposeOrder?: ProposeOrder; aiProvider?: AiProviderClient} = {}) {
  const state = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot);
  const staffPending = useRef<StaffPending | null>(null);
  useEffect(() => {
    if (state.phase === 'signed_out' || (state.phase === 'workspace' && state.context &&
        staffPending.current && staffPending.current.scope !== staffScope(state.context))) staffPending.current = null;
  }, [state.phase, state.context]);
  const order = state.route === 'orders' ? workspace.orderEditor : null;
  const orderConfirmationOpen = useSyncExternalStore(order?.subscribe ?? subscribeToNoOrder,
    () => !!order?.snapshot.discountProposal);
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const [channelStatus, setChannelStatus] = useState<'checking' | 'ready' | 'unavailable'>('checking');
  const [logoutPending, setLogoutPending] = useState(() => new URL(window.location.href).searchParams.has('signout'));
  const activeWrite = useRef(false), pendingLogout = useRef(logoutPending), requestVersion = useRef(0);
  const pageHidden = useRef(false);
  const passiveCheck = useRef<Workspace['snapshot'] | null>(null);
  const cancelChatPhotoPicker = useRef<(() => void) | null>(null);
  const todayPicker = useRef<ReturnType<typeof createTodayFilePicker> | null>(null);
  const [todayPhoto, setTodayPhoto] = useState<{ scope: string; choice: TodayPhotoChoice } | null>(null);
  useEffect(() => {
    if (todayPhoto && state.phase !== 'checking' && (state.phase !== 'workspace' || state.route !== 'today' ||
        !state.context?.today || staffScope(state.context) !== todayPhoto.scope)) setTodayPhoto(null);
  }, [state, todayPhoto]);
  const channel = useRef<BroadcastChannel | null>(null), heading = useRef<HTMLHeadingElement>(null);
  const [navigationOpen, setNavigationOpen] = useState(false);
  const navigationToggle = useRef<HTMLButtonElement>(null);

  function invalidateTabs() {
    if (!channel.current) return false;
    try {
      channel.current.postMessage('invalidate');
      return true;
    } catch {
      const failed = channel.current;
      channel.current = null;
      try { failed.close(); } catch { /* The local account boundary is already closed. */ }
      requestVersion.current++;
      workspace.clear(); setChannelStatus('unavailable');
      return false;
    }
  }

  async function authRequest(path: '/auth/login' | '/auth/logout', body: string, timeoutMs: number) {
    try {
      return await staffFetch(path, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(timeoutMs) });
    } finally {
      // Boundary is the auth fetch itself, BEFORE any follow-up context read. Invalidate other tabs'
      // reads started after auth began, including rejected/unknown outcomes. Never transmit identity.
      invalidateTabs();
    }
  }

  function beginCheck(lifecycle: boolean): number | null {
    try {
      return lifecycle ? flushSync(() => workspace.beginCheck()) : workspace.beginCheck();
    } catch {
      // A failed suspension has already published the safe screen. Wait for a fresh check.
      return null;
    }
  }

  async function check(generation?: number, lifecycle = false) {
    if (!channel.current || activeWrite.current || pendingLogout.current) return;
    if (lifecycle && passiveCheck.current === workspace.snapshot) return;
    const token = generation ?? beginCheck(lifecycle);
    // A successful auth may finish while suspended. Keep its context closed and defer the GET.
    if (token === null || pageHidden.current || document.visibilityState !== 'visible') return;
    // Focus and visibility can both resume the same suspended workspace. A new
    // workspace snapshot invalidates this pending read.
    const snapshot = workspace.snapshot;
    const checking = lifecycle && snapshot.phase === 'checking' ? snapshot : null;
    if (checking) passiveCheck.current = checking;
    try {
      const response = await staffFetch('/ui/context', { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(10000) });
      if (response.status === 404) { workspace.fail(token, 'incompatible'); return; }
      if (response.status === 401) { workspace.fail(token, 'signed_out'); return; }
      if (response.status === 403) { workspace.fail(token, 'forbidden'); return; }
      if (!response.ok) { workspace.fail(token, 'unavailable'); return; }
      workspace.accept(token, await response.json());
    } catch { workspace.fail(token, 'unavailable'); }
    finally { if (checking && passiveCheck.current === checking) passiveCheck.current = null; }
  }

  function openTodayPhotoPicker(context: NonNullable<Workspace['snapshot']['context']>, key: TodayPhotoKey) {
    if (todayPicker.current || todayPhoto) return;
    const owner = staffScope(context);
    const picker = createTodayFilePicker(() => {
      const current = workspace.snapshot;
      if (current.phase === 'checking') return 'checking';
      return current.phase === 'workspace' && current.route === 'today' && current.context?.today &&
        owner === staffScope(current.context) ? 'current' : 'closed';
    }, workspace.subscribe, () => {
      const current = workspace.snapshot;
      if (current.phase !== 'checking' && (current.phase !== 'workspace' || current.route !== 'today' ||
          !current.context?.today || staffScope(current.context) !== owner)) return false;
      const token = beginCheck(true);
      if (token === null) return false;
      void check(token);
      return true;
    }, file => {
      if (todayPicker.current !== picker) return;
      todayPicker.current = null;
      if (file) setTodayPhoto({ scope: owner, choice: { ...key, file } });
    });
    todayPicker.current = picker;
    picker.open();
  }

  function openChatPhotoPicker(chat: Chats, lease: NonNullable<Chats['lease']>, chatId: string, accept: string) {
    if (cancelChatPhotoPicker.current || workspace.chats !== chat || workspace.snapshot.route !== 'chat' ||
        chat.lease !== lease || chat.snapshot.selectedId !== chatId || !chat.snapshot.canAttach) return;
    // Keep the OS picker attached while the workspace hides on blur. A fresh read of
    // the same conversation is required before a returned File reaches its editor.
    const picker = document.createElement('input');
    picker.type = 'file'; picker.accept = accept; picker.hidden = true;
    picker.dataset.chatPhotoChooser = '';
    let selectedFile: File | null = null;
    const stop = () => {
      if (cancelChatPhotoPicker.current !== stop) return;
      cancelChatPhotoPicker.current = null; selectedFile = null;
      clearContext(); clearChat(); picker.value = ''; picker.remove();
    };
    const acceptFile = () => {
      if (cancelChatPhotoPicker.current !== stop) return;
      if (workspace.chats !== chat) { stop(); return; }
      const current = workspace.snapshot;
      if (current.phase === 'checking') return;
      if (current.phase !== 'workspace' || current.route !== 'chat') { stop(); return; }
      const activeLease = chat.lease, activeChat = chat.snapshot;
      if (!activeLease) return;
      if (activeChat.selectedId !== chatId) { stop(); return; }
      if (!selectedFile || activeChat.detailPhase !== 'ready') return;
      const photo = selectedFile;
      stop();
      if (activeChat.canAttach) chat.choosePhoto(photo, activeLease);
    };
    const clearContext = workspace.subscribe(acceptFile), clearChat = chat.subscribe(acceptFile);
    cancelChatPhotoPicker.current = stop;
    picker.addEventListener('change', () => {
      if (cancelChatPhotoPicker.current !== stop) return;
      selectedFile = picker.files?.[0] ?? null;
      picker.value = ''; picker.remove();
      if (selectedFile) acceptFile();
      else stop();
    }, { once: true });
    picker.addEventListener('cancel', stop, { once: true });
    document.body.append(picker);
    try { picker.click(); } catch { stop(); }
  }

  useEffect(() => {
    // No account identifiers, text, access tokens or drafts cross the tab channel.
    try {
      if (typeof window.BroadcastChannel !== 'function') throw new Error('TAB_CHANNEL_UNAVAILABLE');
      channel.current = new window.BroadcastChannel('cm-auth-boundary');
    } catch {
      // No context read or authentication until the required tab transport can initialize.
      workspace.clear(); setChannelStatus('unavailable'); return;
    }
    channel.current.onmessage = event => {
      if (event.data !== 'invalidate') return;
      requestVersion.current++; workspace.clear();
      setNotice('Аккаунт изменился в другой вкладке. Проверьте вход заново.');
    };
    setChannelStatus('ready');
    const unsubscribeAccessRecheck = workspace.subscribeAccessRecheck(generation => { void check(generation); });
    void check();
    const hide = () => {
      // Invalidate even an already-running GET/body: it must not reopen a suspended page.
      // Commit the safe DOM before the browser can freeze or restore this document.
      if (workspace.snapshot.phase !== 'signed_out') beginCheck(true);
    };
    const resume = () => {
      if (pageHidden.current || document.visibilityState !== 'visible') hide();
      // A browser/password-manager focus change must not unmount an unfinished login form.
      else if (workspace.snapshot.phase !== 'signed_out') void check(undefined, true);
    };
    const reconnect = () => { passiveCheck.current = null; resume(); };
    const leave = () => { pageHidden.current = true; cancelChatPhotoPicker.current?.(); todayPicker.current?.cancel(); setTodayPhoto(null); hide(); };
    const show = () => { pageHidden.current = false; resume(); };
    window.addEventListener('blur', hide);
    window.addEventListener('focus', resume);
    window.addEventListener('online', reconnect);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', show);
    document.addEventListener('visibilitychange', resume);
    return () => {
      cancelChatPhotoPicker.current?.();
      todayPicker.current?.cancel();
      unsubscribeAccessRecheck();
      channel.current?.close(); channel.current = null;
      window.removeEventListener('blur', hide); window.removeEventListener('focus', resume);
      window.removeEventListener('online', reconnect); window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', show);
      document.removeEventListener('visibilitychange', resume); workspace.clear();
    };
  }, []);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!channel.current || activeWrite.current || pendingLogout.current) return;
    const form = event.currentTarget, data = new FormData(form);
    const payload = { login: String(data.get('login') ?? ''), password: String(data.get('password') ?? '') };
    // Clear the native password field before the first await and never retain it in React state/storage.
    form.reset(); workspace.clear();
    if (!invalidateTabs()) return;
    const version = ++requestVersion.current;
    activeWrite.current = true; setBusy(true); setNotice('');
    try {
      const response = await authRequest('/auth/login', JSON.stringify(payload), 15000);
      if (version !== requestVersion.current) return;
      if (!response.ok) {
        setNotice(response.status === 429 ? 'Слишком много попыток. Подождите и попробуйте позже.' :
          response.status === 401 ? 'Не удалось войти. Проверьте логин и пароль.' : 'Вход сейчас недоступен. Попробуйте позже.');
        return;
      }
      activeWrite.current = false;
      await check();
    } catch {
      if (version === requestVersion.current) setNotice('Ответ не получен. Вход мог выполниться — сначала проверьте состояние.');
    } finally {
      payload.password = ''; activeWrite.current = false; setBusy(false);
    }
  }
  async function logout() {
    if (!channel.current || activeWrite.current) return;
    pendingLogout.current = true; setLogoutPending(true);
    workspace.clear();
    try { markPendingLogout(true); }
    catch { setNotice('Не удалось подготовить безопасный выход. Не передавайте устройство другому сотруднику. Повторите выход.'); return; }
    if (!invalidateTabs()) return;
    const version = ++requestVersion.current;
    activeWrite.current = true; setBusy(true); setNotice('');
    try {
      const response = await authRequest('/auth/logout', '{}', 15000);
      if (version !== requestVersion.current) return;
      if (response.ok || response.status === 401) {
        try { markPendingLogout(false); }
        catch { setNotice('Выход подтверждён сервером, но экран пока заблокирован. Повторите выход.'); return; }
        pendingLogout.current = false; setLogoutPending(false); setNotice('Вы вышли. Незавершённый ввод этого сеанса очищен.');
      } else setNotice('Выход на сервере не подтверждён. Ввод скрыт и очищен. Повторите выход.');
    } catch { if (version === requestVersion.current) setNotice('Нет ответа сервера. Выход не подтверждён. Повторите выход при восстановлении связи.'); }
    finally { activeWrite.current = false; setBusy(false); }
  }

  function navigate(section: Section) {
    if (!workspace.navigate(section)) return false;
    const url = new URL(window.location.href);
    url.searchParams.set('section', section);
    // Do not add a history entry that a pending logout marker would not cover.
    try { window.history.replaceState(null, '', url.href); }
    catch { /* A browser that rejects history updates can still navigate in memory. */ }
    setNavigationOpen(false);
    requestAnimationFrame(() => heading.current?.focus());
    return true;
  }
  function enter() {
    const sections = new URL(window.location.href).searchParams.getAll('section');
    if (workspace.snapshot !== state || !workspace.enter(sections.length === 1 ? sections[0] : undefined)) return;
    const entered = workspace.snapshot;
    if (entered.phase !== 'workspace' || entered.context !== state.context) return;
    requestAnimationFrame(() => { if (workspace.snapshot === entered) heading.current?.focus(); });
  }
  const context = state.context;
  const bouquetAttempt=workspace.bouquetAttempt;
  const route = SECTIONS.find(section => section.id === state.route);
  const telegram = workspace.customerTelegram, telegramLease = telegram?.lease;
  const chats = workspace.chats, orderEditor = workspace.orderEditor;
  return <div className={channelStatus === 'ready' && state.phase === 'workspace' && context ? 'cm-workplace' : 'cm-entry'}>
    <a className="skip-link" href="#main">К рабочей области</a>
    <header className="app-header">
      <div className="brand" aria-label="SMFB — рабочее место">SMFB<span>Рабочее место</span></div>
      <span className="environment">Локальная проверка</span>
      {context && state.phase === 'workspace' && <div className="workspace-stamp"><strong>{context.location.name}</strong><span>{roles[context.access.role]}</span></div>}
      {context && <div className="identity"><span>{context.login}</span><Button type="button" tone="quiet" disabled={busy} onClick={() => void logout()}>Выйти</Button></div>}
    </header>
    {notice && <div className="notice" role="status">{notice}</div>}
    {channelStatus === 'ready' && state.phase === 'workspace' && context ? <div className="workspace">
      <aside className={'navigation' + (navigationOpen ? ' is-open' : '')} onKeyDown={event => {
        if (event.key === 'Escape' && navigationOpen) {
          event.preventDefault(); setNavigationOpen(false); navigationToggle.current?.focus();
        }
      }}>
        <div className="navigation-brand" aria-label="SMFB — рабочее место">SMFB</div>
        <Button className="navigation-toggle" tone="quiet" ref={navigationToggle} aria-expanded={navigationOpen} aria-controls="section-navigation"
          onClick={() => setNavigationOpen(value => !value)}>
          <span className="ui-icon ui-icon--menu-2" aria-hidden="true" />
          <span>Разделы · {route?.title ?? 'Рабочее место'}</span>
        </Button>
        <nav id="section-navigation" aria-label="Разделы рабочего места">
          <p className="navigation-label">Разделы</p>
          {routesFor(context.access.permissions, context.today).map(section => <Button className="navigation-link" tone="quiet" key={section.id}
            title={section.title}
            aria-current={section.id === state.route ? 'page' : undefined} onClick={() => navigate(section.id)}>
            <span className={'ui-icon ui-icon--' + sectionIcons[section.id]} aria-hidden="true" />
            <span className="navigation-title">{section.title}</span>
          </Button>)}
        </nav>
      </aside>
      <main id="main" className="work-surface" tabIndex={-1}>
        <div className="section-header"><div>
          <h1 ref={heading} tabIndex={-1}>{route?.title ?? 'Нет доступных разделов'}</h1></div>
          <span className="context-state">Доступ проверен</span></div>
        {workspace.cash && <CashStartPrompt session={workspace.cash} blocked={orderConfirmationOpen}/>}
        {state.route === 'access' ? <StaffAccountsPage key={staffScope(context)} scope={staffScope(context)} pendingRef={staffPending} access={context.access} actorId={context.actorId}
          isCurrent={() => { const current = workspace.snapshot; return current.phase === 'workspace' && current.route === 'access' &&
            !!current.context && staffScope(current.context) === staffScope(context); }}
          onAccessLost={() => { void check(); }} /> : state.route === 'settings' ? <SettingsPage key={JSON.stringify(context)} permissions={context.access.permissions} session={workspace.settings} aiProvider={aiProvider}
          onAccessLost={() => { void check(); }} /> : state.route === 'orders' && workspace.customerPicker && workspace.orderEditor ?
          <OrderEditorSurface proposeOrder={proposeOrder} session={workspace.orderEditor} reader={workspace.customerPicker} chat={workspace.orderChat} actorId={context.actorId} customerArea={<CustomerPage reader={workspace.customerPicker} session={workspace.customerProfile} telegram={telegram}
            telegramInput={{query: workspace.input('orders','telegram-query'), choice: workspace.input('orders','telegram-choice'), change: (field,value) => {
              // Memory writes use the same captured scope/lease as actions, not a newer owner.
              const current = () => telegram && telegramLease && workspace.customerTelegram === telegram && telegram.lease === telegramLease;
              if (!current()) return;
              if (field === 'query') workspace.setInput('orders','telegram-choice','');
              // setInput publishes synchronously: subscribers may replace the verified scope.
              if (!current()) return;
              workspace.setInput('orders',`telegram-${field}`,value);
            }}}/>}/>
        : state.route === 'cash' && workspace.cash ? <CashPage session={workspace.cash} quickSale={workspace.quickSale}/>
        : state.route === 'today' && context.today ? <TodayPage key={staffScope(context)} onAccessLost={() => { void check(); }}
          choosePhoto={key => openTodayPhotoPicker(context, key)}
          photoChoice={todayPhoto?.scope === staffScope(context) ? todayPhoto.choice : null}
          consumePhoto={choice => setTodayPhoto(previous => previous?.choice === choice ? null : previous)} />
        : state.route === 'bouquets' ? <BouquetsPage key={JSON.stringify(context)} owner={bouquetAttempt}
          canReadPurchase={context.access.permissions.includes('purchase.read')}
          isCurrent={()=>workspace.bouquetAttempt===bouquetAttempt&&workspace.snapshot.phase==='workspace'&&workspace.snapshot.route==='bouquets'}
          onAccessLost={()=>{void check();}}/>
        : state.route === 'chat' && chats ? <ChatPage session={chats} actorId={context.actorId} customerProfile={workspace.customerProfile}
          openPhotoPicker={(lease,id,accept) => openChatPhotoPicker(chats,lease,id,accept)}
          {...(orderEditor && { orderPanel: (id: string) => <ChatOrderPanel key={id} id={id} chat={chats} editor={orderEditor}
            navigate={() => navigate('orders')} onAccessLost={() => { void check(); }}/> })}/> : state.route === 'stock' && workspace.stockRequests ? <StockWorkspacePage notices={workspace.stockNotices} stockRead={workspace.stockRead} session={workspace.stockRequests} receipts={workspace.stockReceipts} prices={workspace.lotPrices} receiptProgress={workspace.receiptProgress} incomingTransfers={workspace.incomingTransfers} sources={workspace.stockSources} sourceLinks={workspace.stockSourceLinks} sourceLinkCommands={workspace.stockSourceLinkCommands} privateLots={workspace.stockPrivateLots} privateHolds={workspace.stockPrivateHolds} privateHoldCommands={workspace.stockPrivateHoldCommands} commands={workspace.stockRequestCommands} photos={workspace.stockRequestPhotos} uploads={workspace.stockRequestPhotoUploads}/> : <section className="empty-state" aria-label="Состояние раздела">
          <h2>{route ? 'Раздел пока недоступен' : 'Обратитесь к администратору'}</h2>
          <p className="secondary">{route ? 'Заказы, сообщения, движения товара и денег на этом экране не создаются.' :
            'В выбранной точке аккаунту не выдан доступ к рабочим разделам. Самостоятельно изменить роль нельзя.'}</p>
        </section>}
        <footer className="workspace-footer">{route?.description ?? 'Права задаются отдельно для каждой точки'}<span>Без реальных данных</span></footer>
      </main>
    </div> : <main id="main" className="entry" tabIndex={-1}>
      {channelStatus === 'checking' ? <section className="entry-panel" role="status" aria-busy="true">
        <h1>Подготавливаем рабочее место…</h1><p>Вход и действия появятся после проверки связи между вкладками.</p>
      </section> : channelStatus === 'unavailable' ? <section className="entry-panel">
        <h1>Не удалось подготовить безопасную работу</h1>
        <p>Недоступна связь между вкладками для уведомлений о смене аккаунта. Вход и рабочие данные не открыты.</p>
        <p>Перезагрузите страницу. Если ошибка повторяется, обновите браузер или обратитесь к администратору.</p>
        <Button type="button" onClick={() => window.location.reload()}>Перезагрузить страницу</Button>
        <p className="help">Состояние сеанса на сервере не проверено. Это не подтверждение выхода. Не передавайте устройство другому сотруднику.</p>
      </section> : logoutPending ? <section className="entry-panel"><h1>Завершение выхода</h1>
        <p>Ввод очищен. Дождитесь подтверждения сервера перед передачей устройства другому сотруднику.</p>
        <Button disabled={busy} onClick={() => void logout()}>{busy ? 'Завершаем выход…' : 'Повторить выход'}</Button></section> :
      state.phase === 'incompatible' ? <section className="entry-panel">
        <h1>Обновите рабочее место</h1><p>Версии страницы и сервера не совпадают. Перезагрузите страницу.</p>
        <Button onClick={() => window.location.reload()}>Перезагрузить страницу</Button>
      </section> : state.phase === 'signed_out' ? <section className="entry-panel">
        <h1>Начать работу</h1><p>Войдите, затем подтвердите рабочую точку.</p>
        <form onSubmit={event => void login(event)} aria-busy={busy}>
          <label>Логин<input name="login" autoComplete="username" autoCapitalize="none" spellCheck={false} required maxLength={64} disabled={busy} /></label>
          <label>Пароль<input name="password" type="password" autoComplete="current-password" required maxLength={128} disabled={busy} /></label>
          <Button type="submit" disabled={busy}>{busy ? 'Проверяем вход…' : 'Войти'}</Button>
        </form>
        <Button type="button" tone="quiet" disabled={busy} onClick={() => void check()}>Проверить состояние входа</Button>
        <p className="help">Нет общего пароля магазина. Доступ выдаёт администратор.</p>
      </section> : state.phase === 'choose_point' && context ? <section className="entry-panel">
        <h1>Где вы работаете</h1>
        <div className="point-card"><strong>{context.location.name}</strong><span>{context.location.kind === 'store' ? 'Магазин' : 'Склад'} · {roles[context.access.role]}</span></div>
        <Button onClick={enter}>Работать в этой точке</Button>
        <p className="help">Сейчас сервер обслуживает одну точку. Подтверждение точки не открывает кассовый день.</p>
      </section> : state.phase === 'checking' ? <section className="entry-panel" role="status" aria-busy="true">
        <h1>Проверяем доступ…</h1><p>Пока ответ не получен, данные прошлого экрана скрыты.</p></section> :
      <section className="entry-panel">
        <h1>{state.phase === 'forbidden' ? 'Нет доступа к точке' : 'Не удалось проверить доступ'}</h1>
        <p>{state.phase === 'forbidden' ? 'Обратитесь к администратору. Права проверяются на сервере.' : 'Проверьте соединение и повторите. Значок сети не подтверждает доступность системы.'}</p>
        <Button onClick={() => void check()}>Проверить снова</Button><Button tone="quiet" disabled={busy} onClick={() => void logout()}>Выйти из аккаунта</Button>
      </section>}
    </main>}
  </div>;
}

const root = document.getElementById('app');
if (!root) throw new Error('APP_ROOT_REQUIRED');
createRoot(root).render(<UiProvider><App /></UiProvider>);
