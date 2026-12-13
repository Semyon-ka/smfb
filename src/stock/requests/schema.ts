import type { Data } from '../../platform/commands.js';

export const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
export function keys(v: unknown, names: readonly string[]): v is Data {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === names.length && names.every(n => Object.hasOwn(v, n));
}
const text = (v: unknown, max: number, nonempty = false): v is string => typeof v === 'string' && v.length <= max && (!nonempty || v.trim().length > 0);
const quantity = (v: unknown, min: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= 2147483647;
export const requestStatuses = ['open', 'in_progress', 'closed', 'cancelled'] as const;
export type RequestStatus = typeof requestStatuses[number];
export type RequestLine = { id: string; productId: string | null; name: string; description: string; unit: string | null; quantity: number };
export type Fulfilled = { lineId: string; quantity: number };
function deadline(v: unknown): boolean {
  if (v === null) return true;
  return typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
}
export function validRequest(type: string, p: Data): boolean {
  if (type === 'stock.request.create') {
    if (!keys(p, ['lines', 'neededAt', 'comment']) || !deadline(p.neededAt) || !text(p.comment, 2000) || !Array.isArray(p.lines) || p.lines.length < 1 || p.lines.length > 50) return false;
    const ids = new Set<string>();
    return p.lines.every(l => {
      if (!keys(l, ['id', 'productId', 'name', 'description', 'quantity']) || !uuid(l.id) || ids.has(l.id) || !quantity(l.quantity, 1) || !text(l.description, 1000)) return false;
      ids.add(l.id);
      return l.productId === null ? text(l.name, 200, true) : uuid(l.productId) && l.name === '';
    });
  }
  if (type === 'stock.request.comment') return keys(p, ['comment']) && text(p.comment, 2000, true);
  if (type === 'stock.request.state') return keys(p, ['status', 'comment']) && ['in_progress', 'closed', 'cancelled'].includes(p.status as string) && text(p.comment, 2000);
  if (type === 'stock.request.progress') {
    if (!keys(p, ['fulfilled', 'comment']) || !text(p.comment, 2000) || !Array.isArray(p.fulfilled) || p.fulfilled.length < 1 || p.fulfilled.length > 50) return false;
    const ids = new Set<string>();
    return p.fulfilled.every(l => {
      if (!keys(l, ['lineId', 'quantity']) || !uuid(l.lineId) || ids.has(l.lineId) || !quantity(l.quantity, 0)) return false;
      ids.add(l.lineId); return true;
    });
  }
  return false;
}
export function validSearch(input: unknown, withStatus: boolean): input is Data {
  return keys(input, withStatus ? ['query', 'status', 'afterId'] : ['query', 'afterId']) && text(input.query, 200) &&
    (input.afterId === '' || uuid(input.afterId)) && (!withStatus || input.status === null || requestStatuses.includes(input.status as RequestStatus));
}
