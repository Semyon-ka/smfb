import type { Command } from '../../platform/commands.js';
import { isUuid, record } from '../../stock/schema.js';
import { validReadyTransfer } from '../../stock/transfers/schema.js';

type ReceivedLine = Readonly<{ id: string; bouquetId: string; name: string; version: number; received: boolean }>;
export type ReadyReceipt = Readonly<{ id: string; version: number; lines: readonly ReceivedLine[] }>;

const id = (value: unknown): value is string => isUuid(value) && value.length === 36;
const version = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < Number.MAX_SAFE_INTEGER;

export function readReadyReceipt(raw: unknown, expectedId: string, location: string): ReadyReceipt {
  if (!record(raw) || !version(raw.version) || !record(raw.data) || !id(raw.data.id) ||
      raw.data.id !== expectedId || raw.data.destinationLocationId !== location ||
      typeof raw.data.sourceLocationId !== 'string' || !raw.data.sourceLocationId || raw.data.sourceLocationId === location ||
      !Array.isArray(raw.data.lines) || raw.data.lines.length < 1 || raw.data.lines.length > 50) throw Error('invalid_ready_receipt');
  const lines: ReceivedLine[] = [];
  const seenLines = new Set<string>(), seenBouquets = new Set<string>();
  for (const entry of raw.data.lines) {
    if (!record(entry) || !id(entry.id) || seenLines.has(entry.id) || !id(entry.bouquetId) ||
        seenBouquets.has(entry.bouquetId) || !version(entry.instanceVersion) || typeof entry.received !== 'boolean' ||
        !record(entry.instance) || entry.instance.version !== entry.instanceVersion || !record(entry.instance.data) ||
        entry.instance.data.id !== entry.bouquetId || typeof entry.instance.data.name !== 'string' ||
        !entry.instance.data.name.trim() || entry.instance.data.name.length > 200) throw Error('invalid_ready_receipt_line');
    const placement = entry.instance.data;
    const matchesPlacement = entry.received
      ? placement.locationId === location && placement.sourceLocationId === null &&
        placement.destinationLocationId === null && placement.transferId === null
      : placement.locationId === null && placement.sourceLocationId === raw.data.sourceLocationId &&
        placement.destinationLocationId === location && placement.transferId === expectedId;
    if (!matchesPlacement) throw Error('invalid_ready_receipt_placement');
    seenLines.add(entry.id);
    seenBouquets.add(entry.bouquetId);
    lines.push({ id: entry.id, bouquetId: entry.bouquetId, version: entry.instanceVersion, name: entry.instance.data.name,
      received: entry.received });
  }
  return { id: expectedId, version: raw.version, lines };
}

export function prepareReadyReceipt(transfer: ReadyReceipt, selected: readonly string[], commandId: string): Command | null {
  if (!id(commandId) || !selected.length) return null;
  const selectedIds = new Set(selected);
  const lines = transfer.lines.filter(line => !line.received && selectedIds.has(line.id))
    .map(line => ({ id: line.id, instanceVersion: line.version }));
  if (lines.length !== selected.length) return null;
  const type = 'stock.bouquet.transfer.receive';
  const payload = { lines, finish: false, comment: '' };
  if (!validReadyTransfer(type, payload)) return null;
  return { schemaVersion: 1, type, commandId, objectId: transfer.id, expectedVersion: transfer.version, payload };
}
