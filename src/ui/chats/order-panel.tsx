import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { exact, isUuid } from '../../customers/schema.js';
import { Button } from '../components/controls.js';
import type { OrderEditorSession } from '../order-editor/session.js';
import { requestSignal } from '../request-signal.js';
import { staffFetch } from '../shell/staff-api.js';
import type { Cursor, OutgoingCursor } from './protocol.js';
import type { ChatSession } from './session.js';

type Order = { number: number; stage: 'draft' | 'agreed' | 'cancelled' };
type OrderCursor = { after: number; archived: boolean };
type Catalog = { customerId: string | null; orders: Order[]; hasMore: boolean };
type Archive = { incoming: Cursor | null; outgoing: OutgoingCursor | null };
const stages = { draft: 'Черновик', agreed: 'Согласован', cancelled: 'Отменён' };
const firstPage: OrderCursor = { after: 0, archived: false };

function readCatalog(input: unknown, cursor: OrderCursor): Catalog {
  if (!exact(input, ['customerId', 'orders', 'hasMore']) || input.customerId !== null && !isUuid(input.customerId) ||
    !Array.isArray(input.orders) || input.orders.length > 50 || typeof input.hasMore !== 'boolean' ||
    input.hasMore && input.orders.length !== 50 || input.customerId === null && input.orders.length) throw Error('INVALID_CHAT_ORDERS');
  let previous = cursor;
  const orders = input.orders.map((row: unknown): Order => {
    if (!exact(row, ['number', 'stage']) || typeof row.number !== 'number' || !Number.isSafeInteger(row.number) || row.number < 1 ||
      row.stage !== 'draft' && row.stage !== 'agreed' && row.stage !== 'cancelled') throw Error('INVALID_CHAT_ORDER');
    const archived = row.stage !== 'draft';
    if (previous.archived && !archived || previous.archived === archived && row.number <= previous.after) throw Error('NON_ADVANCING_ORDER_CURSOR');
    previous = { after: row.number, archived };
    return { number: row.number, stage: row.stage };
  });
  return { customerId: input.customerId, orders, hasMore: input.hasMore };
}

function readArchive(input: unknown): Archive {
  if (!exact(input, ['incoming', 'outgoing'])) throw Error('INVALID_CHAT_PERIOD');
  const { incoming, outgoing } = input;
  if (incoming !== null && (!exact(incoming, ['position', 'sequence']) || typeof incoming.position !== 'number' ||
      typeof incoming.sequence !== 'number' || !Number.isSafeInteger(incoming.position) || !Number.isSafeInteger(incoming.sequence) ||
      incoming.position < 1 || incoming.sequence < 1) ||
    outgoing !== null && (!exact(outgoing, ['createdAt', 'messageId']) || typeof outgoing.createdAt !== 'number' ||
      !Number.isSafeInteger(outgoing.createdAt) || outgoing.createdAt < 0 || !isUuid(outgoing.messageId))) throw Error('INVALID_CHAT_PERIOD');
  return {
    incoming: incoming && { position: Number(incoming.position), sequence: Number(incoming.sequence) },
    outgoing: outgoing && { createdAt: Number(outgoing.createdAt), messageId: String(outgoing.messageId) },
  };
}

export function ChatOrderPanel({ id, chat, editor, navigate, onAccessLost }: {
  id: string; chat: ChatSession['actions']; editor: OrderEditorSession['actions']; navigate: () => boolean; onAccessLost: () => void;
}) {
  const editorState = useSyncExternalStore(editor.subscribe, () => editor.snapshot, () => editor.snapshot);
  const detail = chat.snapshot.detail;
  const customer = detail?.id === id ? detail.customerId : undefined;
  const [selectedPage, setPage] = useState<{ customer: string | null; cursor: OrderCursor } | null>(null);
  const page = selectedPage && selectedPage.customer === customer ? selectedPage.cursor : firstPage;
  const [result, setResult] = useState<{ chatLease: typeof chat.lease; editorLease: typeof editor.lease; customer: string | null; page: OrderCursor; catalog: Catalog | null } | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [notice, setNotice] = useState<{ customer: string | null; message: string } | null>(null);
  const request = useRef<{ controller: AbortController; customer: string | null } | null>(null);
  const accessLost = useRef(onAccessLost);
  useEffect(() => { accessLost.current = onAccessLost; }, [onAccessLost]);
  const chatLease = chat.lease;
  const editorLease = editor.lease;
  const path = `/ui/chats/conversations/${id}/orders`;
  const loaded = result?.chatLease === chatLease && result.editorLease === editorLease && result.customer === customer && result.page === page ? result : null;
  const catalog = loaded?.catalog ?? null;

  useEffect(() => {
    if (customer === undefined) return;
    const controller = new AbortController();
    const live = () => !controller.signal.aborted && chat.lease === chatLease && editor.lease === editorLease &&
      chat.snapshot.detail?.id === id && chat.snapshot.detail.customerId === customer;
    const load = async () => {
      if (!chatLease || !editorLease || !live()) return;
      try {
        const response = await staffFetch(`${path}?afterNumber=${page.after}${page.archived ? '&afterArchive=1' : ''}`, {
          credentials: 'same-origin', cache: 'no-store', signal: requestSignal(controller.signal, 10000),
        });
        if (!live()) return;
        if (response.status === 401 || response.status === 403) { accessLost.current(); return; }
        if (!response.ok) throw Error('CHAT_ORDERS_UNAVAILABLE');
        const catalog = readCatalog(await response.json(), page);
        if (catalog.customerId !== customer) throw Error('CHAT_ORDERS_LINK_CHANGED');
        if (live()) setResult({ chatLease, editorLease, customer, page, catalog });
      } catch { if (live()) setResult({ chatLease, editorLease, customer, page, catalog: null }); }
    };
    void load();
    return () => controller.abort();
  }, [chat, chatLease, customer, editor, editorLease, id, page, path]);
  useEffect(() => () => request.current?.controller.abort(), [chatLease, editorLease, id]);
  useEffect(() => {
    const active = request.current;
    if (customer === undefined || !active || active.customer === customer && !active.controller.signal.aborted) return;
    request.current = null;
    active.controller.abort();
    setArchiveBusy(false);
    setNotice(null);
  }, [chatLease, customer, editorLease]);

  const current = () => !!chatLease && !!editorLease && chat.lease === chatLease && editor.lease === editorLease &&
    chat.snapshot.detail?.id === id && chat.snapshot.detail.customerId === catalog?.customerId && chat.snapshot.detailPhase === 'ready';
  const canOpen = editorState.phase === 'closed' || editorState.phase === 'editing' && !editorState.dirty.length;
  const open = (number: number | null) => {
    const customerId = catalog?.customerId;
    if (!customerId || !current() || editor.snapshot !== editorState || !canOpen || request.current || !navigate()) return;
    if (number === null) void editor.createFromChat(customerId, id, editorLease);
    else void editor.openFromChat(String(number), customerId, id, editorLease);
  };
  const showPeriod = async (number: number, openOrder = false) => {
    if (!current() || request.current) return;
    if (customer === undefined) return;
    const controller = new AbortController(), scope = { controller, customer };
    request.current = scope;
    const live = () => !controller.signal.aborted && request.current === scope && current();
    const sameChat = () => !controller.signal.aborted && request.current === scope && chat.lease === chatLease &&
      editor.lease === editorLease && chat.snapshot.selectedId === id && (!chat.snapshot.detail || chat.snapshot.detail.customerId === customer);
    setArchiveBusy(true);
    setNotice(null);
    let canNavigate = false;
    try {
      const response = await staffFetch(`${path}/${number}/archive`, {
        credentials: 'same-origin', cache: 'no-store', signal: requestSignal(controller.signal, 10000),
      });
      if (!live()) return;
      if (response.status === 401 || response.status === 403) { accessLost.current(); return; }
      if (!response.ok) throw Error('CHAT_PERIOD_UNAVAILABLE');
      const anchors = readArchive(await response.json());
      if (!live()) return;
      if (!await chat.showOrderPeriod(id, number, anchors.incoming, anchors.outgoing, chatLease)) throw Error('CHAT_PERIOD_ANCHOR_UNAVAILABLE');
      if (!live()) return;
      canNavigate = openOrder;
      if (!anchors.incoming && !anchors.outgoing) setNotice({ customer, message: 'За период этого заказа в SMFB нет сохранённых сообщений.' });
    } catch { if (sameChat()) setNotice({ customer, message: 'Не удалось открыть переписку за период заказа.' }); }
    finally {
      if (request.current === scope) {
        request.current = null;
        setArchiveBusy(false);
      }
    }
    if (canNavigate) open(number);
  };
  const loadPage = (after: number, archived = false) => {
    if (customer === undefined) return;
    setNotice(null);
    setPage({ customer, cursor: { after, archived } });
  };

  if (!chatLease || !editorLease || chat.snapshot.selectedId !== id) return null;
  const rows = current() ? catalog?.orders : undefined;
  return <section className="chats-orders" aria-label="Заказы клиента">
    <div className="chats-toolbar"><h3>Заказы клиента</h3>
      {current() && catalog?.customerId && editor.canWrite && <Button disabled={!canOpen || archiveBusy} onClick={() => open(null)}>Новый заказ</Button>}
    </div>
    <div role="status">
      {!loaded && <p>Загружаем заказы…</p>}
      {loaded && !catalog && <p className="chats-error">Не удалось загрузить заказы. <Button tone="quiet" onClick={() => loadPage(page.after, page.archived)}>Повторить</Button></p>}
      {catalog?.customerId === null && <p>Диалог ещё не связан с клиентом.</p>}
      {catalog?.customerId && rows?.length === 0 && <p>На этой странице заказов нет.</p>}
      {notice && (notice.customer === customer || customer === undefined) && <p>{notice.message}</p>}
    </div>
    {!!rows?.length && <ul className="chats-conversations">{rows.map(order => <li key={order.number} className="chats-orders-row">
      <span>№{order.number} · {stages[order.stage]}</span>
      <Button tone="secondary" disabled={!canOpen || archiveBusy} aria-label={`${order.stage === 'draft' ? 'Продолжить' : 'Открыть'} заказ №${order.number}`}
        onClick={() => { if (order.stage === 'draft') open(order.number); else void showPeriod(order.number, true); }}>{order.stage === 'draft' ? 'Продолжить' : 'Открыть'}</Button>
      {order.stage !== 'draft' && <Button tone="quiet" disabled={archiveBusy} aria-label={`Переписка по заказу №${order.number}`}
        onClick={() => { void showPeriod(order.number); }}>Переписка по периоду</Button>}
    </li>)}</ul>}
    <div className="chats-actions">
      {rows?.length && catalog?.hasMore ? <Button tone="secondary" disabled={archiveBusy} onClick={() => {
        const last = rows.at(-1)!;
        loadPage(last.number, last.stage !== 'draft');
      }}>Следующие заказы</Button> : null}
      {page.after > 0 && <Button tone="quiet" disabled={archiveBusy} onClick={() => loadPage(0)}>К началу списка</Button>}
    </div>
  </section>;
}
