import { isUuid, record } from '../../stock/schema.js';
import { OrderReadError } from '../../orders/client-reads.js';

export type PlacementRow = Readonly<{ id: string; name: string; lineId: string; unitNumber: string } &
  ({ placement: 'point'; point: string | null } | { placement: 'transit'; source: string | null; destination: string | null })>;
export type PlacementPage = Readonly<{ rows: readonly PlacementRow[]; next: string | null }>;
export type OrderPlacementState = Readonly<{ state: 'loading' | 'unavailable' | 'denied' } |
  { state: 'ready'; page: PlacementPage }>;

const invalid = (): never => { throw new OrderReadError('invalid_response'); };
const uuid = (value: unknown): value is string => isUuid(value) && value.length === 36;
const label = (value: unknown): value is string | null =>
  value === null || typeof value === 'string' && !!value.trim() && value.length <= 256;
const unit = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) && String(Number(value)) === value &&
  Number.isSafeInteger(Number(value));

export function readOrderPlacement(value: unknown, order: { id: string; version: number; number: number }, after: string): PlacementPage {
  if (!record(value) || value.version !== order.version || !record(value.data)) return invalid();
  const data = value.data;
  if (data.id !== order.id || data.number !== order.number || !Array.isArray(data.instances) ||
      data.instances.length > 50 || typeof data.hasMore !== 'boolean' || typeof data.nextAfter !== 'string') return invalid();
  const rows: PlacementRow[] = [];
  let last = after;
  for (const row of data.instances) {
    if (!record(row) || !uuid(row.id) || row.id <= last || typeof row.name !== 'string' ||
        !row.name.trim() || row.name.length > 256 || !uuid(row.lineId) || !unit(row.unitNumber)) return invalid();
    const common = { id: row.id, name: row.name, lineId: row.lineId, unitNumber: row.unitNumber };
    if (row.placement === 'point' && label(row.point)) rows.push({ ...common, placement: 'point', point: row.point });
    else if (row.placement === 'transit' && label(row.source) && label(row.destination)) {
      rows.push({ ...common, placement: 'transit', source: row.source, destination: row.destination });
    } else return invalid();
    last = row.id;
  }
  if (data.nextAfter !== last || data.hasMore && rows.length === 0) return invalid();
  return { rows, next: data.hasMore ? last : null };
}
