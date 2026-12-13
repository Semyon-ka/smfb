import {requestSignal} from '../ui/request-signal.js';
import { exact, isUuid, normalizePhone, textField } from '../customers/schema.js';
import { readOrderSnapshot, readOrderJson, ORDER_CANCEL_REASONS, isOrderTimestamp } from './client.js';
import type { OrderSnapshot } from './client.js';
import {readRecipientCurrent} from './validation/recipient-client.js';
import type {RecipientCurrent} from './validation/recipient-client.js';

type ErrorCode = 'invalid_query' | 'invalid_response' | 'unavailable' | 'denied' | 'not_found' | 'aborted';
export class OrderReadError extends Error {
  constructor(readonly code: ErrorCode) { super(code); this.name = 'OrderReadError'; }
}
export type OrderDrafts = Readonly<{ orders: readonly OrderSnapshot[]; hasMore: boolean }>;
type OrderEvent = Readonly<{ version: number; commandId: string; kind: 'created' | 'cancelled' | 'customer_updated' | 'recipient_updated' | 'requirements_updated' | 'pricing_applied' | 'finished' | 'ready_bouquet_reserved' | 'ready_bouquet_released' | 'reference_line_created' | 'reference_line_discarded'; actorId: string;
  occurredAt: string; reason: typeof ORDER_CANCEL_REASONS[number] | null; comment: string | null }>;
export type OrderHistory = Readonly<{ events: readonly OrderEvent[] }>;
export type OrderCustomerContactState = Readonly<{version:number;orderVersion:number;exists:boolean;canAdd:boolean;canRead:boolean;expiresAt:string}>;
const invalid = (): never => { throw new OrderReadError('invalid_response'); };
const cursor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function copy(input: unknown): unknown { try { return structuredClone(input); } catch { return invalid(); } }

export function readOrderDrafts(input: unknown, afterNumber: number): OrderDrafts {
  if (!cursor(afterNumber)) throw new OrderReadError('invalid_query');
  const raw = copy(input);
  if (!exact(raw, ['orders', 'hasMore']) || !Array.isArray(raw.orders) || raw.orders.length > 50 ||
      typeof raw.hasMore !== 'boolean' || raw.hasMore && raw.orders.length !== 50) return invalid();
  let previous = afterNumber;
  const ids = new Set<string>();
  const orders = raw.orders.map((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return invalid();
    const { version, ...data } = item as Record<string, unknown>;
    if (!isUuid(data.id)) return invalid();
    let s: OrderSnapshot;
    try { s = readOrderSnapshot({ version, data }, data.id); } catch { return invalid(); }
    if (s.data.stage !== 'draft' || s.data.number <= previous || ids.has(s.data.id)) return invalid();
    previous = s.data.number; ids.add(s.data.id); return s;
  });
  return Object.freeze({ orders: Object.freeze(orders), hasMore: raw.hasMore });
}
// One creation, explicit revisions, at most one finish and one cancellation.
// After cancellation only a physical bouquet can be returned to the storefront.
// Keep the existing transport byte bound; do not impose a new business revision limit.
// History lacks orderId and does not prove current stage/version of a separate GET.
export function readOrderHistory(input: unknown): OrderHistory {
  const raw = copy(input);
  if (!exact(raw, ['events']) || !Array.isArray(raw.events) || raw.events.length < 1) return invalid();
  const commands = new Set<string>();let finished=false,cancelled=false;
  const events = raw.events.map((event: unknown, index: number) => {
    if (!exact(event, ['version', 'commandId', 'kind', 'actorId', 'occurredAt', 'reason', 'comment']) ||
        event.version !== index + 1 || (index === 0 ? event.kind !== 'created' :
          event.kind !== 'customer_updated' && event.kind !== 'recipient_updated' && event.kind !== 'requirements_updated' && event.kind !== 'pricing_applied' && event.kind !== 'finished' && event.kind !== 'ready_bouquet_reserved' && event.kind !== 'ready_bouquet_released' && event.kind !== 'reference_line_created' && event.kind !== 'reference_line_discarded' && event.kind !== 'cancelled') || !isUuid(event.commandId) ||
        commands.has(event.commandId) || !isUuid(event.actorId) || !isOrderTimestamp(event.occurredAt)) return invalid();
    if (event.kind !== 'cancelled' ? event.reason !== null || event.comment !== null : typeof event.reason !== 'string' ||
        !ORDER_CANCEL_REASONS.includes(event.reason as typeof ORDER_CANCEL_REASONS[number]) || !textField(event.comment, 900, event.reason !== 'other')) return invalid();
    if(cancelled&&event.kind!=='ready_bouquet_released'||finished&&!cancelled&&event.kind!=='cancelled')return invalid();
    if(event.kind==='finished')finished=true;
    if(event.kind==='cancelled')cancelled=true;
    commands.add(event.commandId); return Object.freeze(event as OrderEvent);
  });
  return Object.freeze({ events: Object.freeze(events) });
}

// Explicit reads only; no retained state, writes, retry, owner or authorization grant.
// Caller guards COMPLETE verified scope/revision/lease before invocation/publication.
// The server independently enforces live session/action/object/tenant/point rights.
export class OrderReads {
  constructor(private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {}
  async #read<T>(path: string, caller: AbortSignal, decode: (value: unknown, responseHeaders:Headers) => T, headers?: Record<string,string>): Promise<T> {
    const signal = requestSignal(caller, 10000);
    if (signal.aborted) throw new OrderReadError('aborted');
    let response: Response | undefined;
    try {
      try { response = await this.fetcher(path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal, ...headers?{headers}:{} }); }
      catch { throw new OrderReadError('unavailable'); }
      signal.throwIfAborted();
      if (!response.ok) throw new OrderReadError(response.status === 401 || response.status === 403 ? 'denied' :
        response.status === 404 ? 'not_found' : response.status === 400 ? 'invalid_query' : 'unavailable');
      if (response.status !== 200 || response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return invalid();
      const value = await readOrderJson(response, signal, 1048576); signal.throwIfAborted();
      try { return decode(value,response.headers); } catch { return invalid(); }
    } catch (error) {
      try { void response?.body?.cancel().catch(() => {}); } catch { /* No raw data/errors escape. */ }
      if (signal.aborted) throw new OrderReadError('aborted');
      if (error instanceof OrderReadError) throw error; return invalid();
    }
  }
  async get(id: string, caller: AbortSignal): Promise<OrderSnapshot> {
    if (!isUuid(id)) throw new OrderReadError('invalid_query');
    return this.#read(`/orders/${id}`, caller, value => readOrderSnapshot(value, id));
  }
  async recipient(id:string,caller:AbortSignal,contactV2=false):Promise<RecipientCurrent>{
    if(!isUuid(id))throw new OrderReadError('invalid_query');
    return this.#read(`/orders/${id}/recipient`,caller,value=>readRecipientCurrent(value,id,contactV2),
      contactV2?{'x-smfb-recipient-view':'contact-v2'}:undefined);
  }
  async recipientContact(id:string,version:number,caller:AbortSignal):Promise<Readonly<{phone:string;remainingMs:number}>>{
    if(!isUuid(id)||!Number.isSafeInteger(version)||version<2)throw new OrderReadError('invalid_query');
    return this.#read(`/orders/${id}/recipient/contact?recipientVersion=${version}`,caller,(value,headers)=>{
      const duration=headers.get('x-smfb-contact-remaining-ms'),remainingMs=Number(duration);
      if(!exact(value,['recipientVersion','phone','expiresAt'])||value.recipientVersion!==version||
        !textField(value.phone,48)||!isOrderTimestamp(value.expiresAt)||!duration||!/^[0-9]+$/.test(duration)||!Number.isSafeInteger(remainingMs))return invalid();
      return Object.freeze({phone:value.phone,remainingMs});
    });
  }
  async customerContactState(id:string,caller:AbortSignal,correction=false):Promise<OrderCustomerContactState>{
    if(!isUuid(id))throw new OrderReadError('invalid_query');
    return this.#read(`/orders/${id}/${correction?'buyer-phone':'customer-contact'}`,caller,value=>{
      if(!exact(value,['version','orderVersion','exists','canAdd','canRead','expiresAt'])||!cursor(value.version)||
        !cursor(value.orderVersion)||value.orderVersion===0||typeof value.exists!=='boolean'||typeof value.canAdd!=='boolean'||
        typeof value.canRead!=='boolean'||!isOrderTimestamp(value.expiresAt)||value.exists&&(!value.version||!correction&&value.canAdd)||
        !value.exists&&value.canRead)return invalid();
      return Object.freeze({version:value.version,orderVersion:value.orderVersion,exists:value.exists,canAdd:value.canAdd,
        canRead:value.canRead,expiresAt:value.expiresAt});
    });
  }
  async customerContact(id:string,version:number,caller:AbortSignal,correction=false):Promise<Readonly<{phone:string;remainingMs:number}>>{
    if(!isUuid(id)||!cursor(version)||version===0)throw new OrderReadError('invalid_query');
    return this.#read(`/orders/${id}/${correction?'buyer-phone':'customer-contact'}?version=${version}`,caller,(value,headers)=>{
      const duration=headers.get('x-smfb-contact-remaining-ms'),remainingMs=Number(duration);
      if(!exact(value,['version','phone','expiresAt'])||value.version!==version||typeof value.phone!=='string'||
        normalizePhone(value.phone)!==value.phone||!isOrderTimestamp(value.expiresAt)||!duration||!/^[1-9]\d*$/.test(duration)||
        !Number.isSafeInteger(remainingMs))return invalid();
      return Object.freeze({phone:value.phone,remainingMs});
    });
  }
  async byNumber(number: number, caller: AbortSignal, conversationId?: string): Promise<OrderSnapshot> {
    if (!cursor(number) || number === 0 || conversationId !== undefined && !isUuid(conversationId)) throw new OrderReadError('invalid_query');
    const query = conversationId === undefined ? '' : `?conversationId=${conversationId}`;
    return this.#read(`/orders/by-number/${number}${query}`, caller, value => {
      const raw = copy(value);
      if (!exact(raw, ['version', 'data']) || !raw.data || typeof raw.data !== 'object' || Array.isArray(raw.data)) return invalid();
      const id = (raw.data as Record<string, unknown>).id;
      if (!isUuid(id)) return invalid();
      const order = readOrderSnapshot(raw, id);
      if (order.data.number !== number) return invalid();
      return order;
    });
  }
  async drafts(afterNumber: number, caller: AbortSignal): Promise<OrderDrafts> {
    if (!cursor(afterNumber)) throw new OrderReadError('invalid_query');
    return this.#read(`/orders/drafts?afterNumber=${afterNumber}`, caller, value => readOrderDrafts(value, afterNumber));
  }
  async history(id: string, caller: AbortSignal): Promise<OrderHistory> {
    if (!isUuid(id)) throw new OrderReadError('invalid_query');
    return this.#read(`/orders/${id}/history`, caller, readOrderHistory);
  }
}
