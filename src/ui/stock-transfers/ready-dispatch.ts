import type { Command } from '../../platform/commands.js';
import { isUuid, record } from '../../stock/schema.js';
import { validReadyTransfer } from '../../stock/transfers/schema.js';

type Selection = Readonly<{ id: string; version: number }>;
export type ReadyBouquet = Selection & Readonly<{ name: string; orderNumber: number | null; unitNumber: string | null }>;

export type ReadyDispatchDraft = Readonly<{
  destinations: readonly Readonly<{ value: string; label: string }>[];
  destination: string; query: string; submittedQuery: string; after: string | null;
  bouquets: readonly ReadyBouquet[]; selected: readonly ReadyBouquet[];
}>;

const validId = (value: unknown): value is string => isUuid(value) && value.length === 36;
const validVersion = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < Number.MAX_SAFE_INTEGER;

export function readReadyDispatchPage(raw: unknown, after = ''): { bouquets: ReadyBouquet[]; after: string | null } {
  if (!record(raw) || !Array.isArray(raw.bouquets) || raw.bouquets.length > 50 || typeof raw.hasMore !== 'boolean') {
    throw Error('invalid_ready_bouquet_page');
  }
  const bouquets: ReadyBouquet[] = [];
  let previous = after;
  for (const item of raw.bouquets) {
    if (!record(item) || !validId(item.id) || item.id <= previous || !validVersion(item.version) ||
        typeof item.name !== 'string' || !item.name.trim() || item.name.length > 200) {
      throw Error('invalid_ready_bouquet');
    }
    const { id, version, name, orderNumber, unitNumber } = item;
    if (orderNumber === null && unitNumber === null) {
      bouquets.push({ id, version, name, orderNumber, unitNumber });
    } else {
      if (typeof orderNumber !== 'number' || !Number.isSafeInteger(orderNumber) || orderNumber < 1 ||
          typeof unitNumber !== 'string' || !/^[1-9][0-9]{0,18}$/.test(unitNumber) || /\s/.test(unitNumber)) {
        throw Error('invalid_ready_bouquet_order');
      }
      bouquets.push({ id, version, name, orderNumber, unitNumber });
    }
    previous = id;
  }
  const nextAfter = raw.hasMore && bouquets.length === 50 ? previous : null;
  if (raw.nextAfter !== nextAfter || raw.hasMore !== (nextAfter !== null)) throw Error('invalid_ready_bouquet_cursor');
  return { bouquets, after: nextAfter };
}

export function prepareReadyDispatch(available: readonly Selection[], selected: readonly Selection[],
  destinationLocationId: string, objectId: string, commandId: string, newLineId: () => string): Command | null {
  if (!validId(objectId) || !validId(commandId) || selected.length < 1 || selected.length > 50) return null;
  const versions = new Map(available.map(item => [item.id, item.version]));
  const seen = new Set<string>();
  for (const { id, version } of selected) {
    if (!validId(id) || !validVersion(version) || seen.has(id) || versions.get(id) !== version) return null;
    seen.add(id);
  }
  const lines = selected.map(item => ({ id: newLineId(), bouquetId: item.id, instanceVersion: item.version }));
  const type = 'stock.bouquet.transfer.dispatch';
  const payload = { destinationLocationId, lines, comment: '' };
  if (!lines.every(line => validId(line.id)) || !validReadyTransfer(type, payload)) return null;
  return { schemaVersion: 1, type, objectId, commandId, expectedVersion: 0, payload };
}

export function matchesReadyDispatchReceipt(data: Record<string, unknown>, command: Command): boolean {
  const selected = command.payload.lines as readonly { id: string; bouquetId: string; instanceVersion: number }[];
  if (data.finished !== false || data.state !== 'in_transit' ||
      !Array.isArray(data.lines) || data.lines.length !== selected.length) return false;
  const lines = new Map(data.lines.filter(record).map(line => [line.id, line]));
  if (lines.size !== selected.length) return false;
  return selected.every(input => {
    const result = lines.get(input.id);
    const placedVersion = input.instanceVersion + 1;
    if (result?.bouquetId !== input.bouquetId || result.received !== false || result.instanceVersion !== placedVersion ||
        !record(result.instance) || result.instance.version !== placedVersion || !record(result.instance.data)) return false;
    const placement = result.instance.data;
    return placement.id === input.bouquetId && placement.locationId === null && placement.transferId === command.objectId &&
      placement.sourceLocationId === data.sourceLocationId && placement.destinationLocationId === command.payload.destinationLocationId;
  });
}
