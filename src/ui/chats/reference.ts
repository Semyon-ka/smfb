import { exact, isUuid } from '../../customers/schema.js';
import type { Command } from '../../platform/commands.js';
import type { IncomingPhotoRef } from './protocol.js';

type Order = { id: string; number: number };
type Line = { lineId: string; title: string };
export type ReferencePicker = {
  ref: IncomingPhotoRef;
  orders: Order[];
  next: number | null;
  orderId: string;
  orderVersion: number;
  lines: Line[];
  lineId: string;
  createLine: boolean;
  phase: 'orders' | 'lines' | 'ready' | 'sending' | 'unknown' | 'rejected' | 'error' | 'saved';
  command: Command | null;
};

const base = (identityId: string) => `/ui/chats/conversations/${identityId}`;
const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
async function requestJson(request: typeof fetch, path: string, signal: AbortSignal, command?: Command) {
  const response = await request(path, {credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
    ...(command && {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(command)})});
  signal.throwIfAborted();
  const data: unknown = await response.json();
  signal.throwIfAborted();
  return {status: response.status, data};
}
export async function getReferenceOrders(request: typeof fetch, identityId: string, signal: AbortSignal, after = 0) {
  const {status, data} = await requestJson(request, base(identityId) + '/reference-orders?after=' + after, signal);
  if (status !== 200 || !exact(data, ['orders','next']) || !Array.isArray(data.orders) || data.orders.length > 50 ||
      !data.orders.every(v => exact(v, ['id','number']) && isUuid(v.id) && positive(v.number)) ||
      !(data.next === null || positive(data.next))) throw Error('REFERENCE_ORDERS');
  return {orders: data.orders as Order[], next: data.next as number | null};
}
export async function getReferenceLines(request: typeof fetch, identityId: string, orderId: string, signal: AbortSignal) {
  const {status, data} = await requestJson(request, base(identityId) + '/reference-orders/' + orderId, signal);
  if (status !== 200 || !exact(data, ['orderVersion','lines']) || !positive(data.orderVersion) || !Array.isArray(data.lines) ||
      !data.lines.every(v => exact(v, ['lineId','title']) && isUuid(v.lineId) && typeof v.title === 'string')) throw Error('REFERENCE_LINES');
  return {orderVersion: data.orderVersion as number, lines: data.lines as Line[]};
}
export function referenceCommand(identityId: string, picker: ReferencePicker): Command {
  return {schemaVersion: 1, commandId: crypto.randomUUID(), objectId: crypto.randomUUID(), type: 'media.inbox.photo.import',
    expectedVersion: 0, payload: {identityId, ...picker.ref, orderId: picker.orderId, lineId: picker.lineId, orderVersion: picker.orderVersion,
      ...(picker.createLine && {createLine: true})}};
}
export async function sendReference(request: typeof fetch, identityId: string, command: Command, signal: AbortSignal) {
  const {status, data} = await requestJson(request, base(identityId) + '/order-photo-references', signal, command);
  if (status >= 400 && status < 500 && status !== 429 && exact(data, ['error'])) return 'rejected';
  if (status === 200 && exact(data, ['commandId','objectId','version','outcome','data']) &&
      data.commandId === command.commandId && data.objectId === command.objectId && data.version === 1 && data.outcome === 'applied' &&
      exact(data.data, ['id','targetKind','targetId','state','version','width','height','bytes']) &&
      data.data.id === command.objectId && data.data.targetId === command.objectId &&
      data.data.targetKind === 'order-line-inbox-photo' && data.data.state === 'linked' && data.data.version === 1) return 'saved';
  return 'unknown';
}

export async function recoverReference(request: typeof fetch, command: Command, signal: AbortSignal) {
  const {status, data} = await requestJson(request, `/orders/${command.payload.orderId}/inbox-photo-references/${command.objectId}?commandId=${command.commandId}`, signal);
  if (status === 200 && exact(data, ['id','lineId']) && data.id === command.objectId && data.lineId === command.payload.lineId) return 'saved';
  return status === 404 ? 'rejected' : 'unknown';
}
