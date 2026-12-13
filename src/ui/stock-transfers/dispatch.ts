import type { Command } from '../../platform/commands.js';
import { isUuid, MAX_QUANTITY, record, timestamp } from '../../stock/schema.js';
import { validTransfer } from '../../stock/transfers/schema.js';
import { readReceivedCount } from './received-count.js';

type AvailableLot = Readonly<{ id: string; version: number; available: number; freshLimit: number; assembledLimit: number }>;
type Input = Readonly<{ lot: AvailableLot; fresh: string; assembled: string }>;
type Count = Readonly<{ units: number; wasAssembled: boolean }>;

export function readDispatchCounts(fresh: string, assembled: string, lot: AvailableLot): readonly Count[] | null {
  if (!Number.isSafeInteger(lot.available) || lot.available < 1 || lot.available > MAX_QUANTITY) return null;
  const selected: Count[] = [];
  const fields = [
    { value: fresh, limit: lot.freshLimit, wasAssembled: false },
    { value: assembled, limit: lot.assembledLimit, wasAssembled: true }
  ];
  for (const field of fields) {
    if (!Number.isSafeInteger(field.limit) || field.limit < 0 || field.limit > lot.available) return null;
    if (field.value === '') continue;
    const count = readReceivedCount(field.value, field.limit);
    if (count.status !== 'valid' || count.units === 0) return null;
    selected.push({ units: count.units, wasAssembled: field.wasAssembled });
  }
  return selected.length > 0 && selected.reduce((total, count) => total + count.units, 0) <= lot.available
    ? selected : null;
}

export function prepareMaterialDispatch(inputs: readonly Input[], destinationLocationId: string, objectId: string,
  commandId: string, newLineId: () => string): Command | null {
  if (!isUuid(objectId) || !isUuid(commandId) || inputs.length > 100) return null;
  const seen = new Set<string>(), lines = [];
  for (const { lot, fresh, assembled } of inputs) {
    if (seen.has(lot.id)) return null;
    seen.add(lot.id);
    const amounts = readDispatchCounts(fresh, assembled, lot);
    if (!amounts) return null;
    for (const amount of amounts) {
      lines.push({ id: newLineId(), lotId: lot.id, lotVersion: lot.version, ...amount });
    }
  }
  const type = 'stock.transfer.dispatch';
  const payload = { destinationLocationId, lines, comment: '' };
  if (!validTransfer(type, payload)) return null;
  return { schemaVersion: 1, type, objectId, commandId, expectedVersion: 0, payload };
}

export function matchesMaterialDispatchReceipt(data: Record<string, unknown>, payload: Command['payload']): boolean {
  const selected = payload.lines as readonly (Count & { id: string; lotId: string; lotVersion: number })[];
  if (data.finished !== false || data.state !== 'in_transit' ||
      !Array.isArray(data.lines) || data.lines.length !== selected.length) return false;
  const lines = new Map(data.lines.filter(record).map(line => [line.id, line]));
  if (lines.size !== selected.length) return false;
  return selected.every(input => {
    const line = lines.get(input.id);
    return line?.lotId === input.lotId && line.lotVersion === input.lotVersion + 1 &&
      line.wasAssembled === input.wasAssembled && line.units === input.units && line.outstandingUnits === input.units &&
      line.goodUnits === 0 && line.defectUnits === 0 && line.returnedUnits === 0 && line.lostUnits === 0;
  });
}

export type DispatchLot = AvailableLot & Readonly<{ name: string; receivedAt: string; unit: 'piece' | 'sheet' }>;
export type DispatchInput = Readonly<{ lot: DispatchLot; fresh: string; assembled: string; unavailable: boolean }>;
export type DispatchDraft = Readonly<{
  destinations: readonly Readonly<{ value: string; label: string }>[];
  destination: string; query: string; submittedQuery: string; after: string | null;
  lots: readonly DispatchLot[]; selected: readonly DispatchInput[]; listed: boolean;
}>;

export function readDispatchPage(raw: unknown): { lots: DispatchLot[]; after: string | null } {
  if (!record(raw) || !Array.isArray(raw.lots) || raw.lots.length > 100 || typeof raw.hasMore !== 'boolean' ||
      (raw.hasMore ? !isUuid(raw.nextAfter) : raw.nextAfter !== null)) throw Error('invalid_lots');
  const lots: DispatchLot[] = [];
  const seen = new Set<string>();
  const quantity = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_QUANTITY;
  for (const lot of raw.lots) {
    if (!record(lot) || !isUuid(lot.id) || seen.has(lot.id) || typeof lot.version !== 'number' ||
        !Number.isSafeInteger(lot.version) || lot.version < 1 || typeof lot.name !== 'string' ||
        !lot.name.trim() || lot.name.length > 200 || !timestamp(lot.receivedAt) ||
        typeof lot.receivedAt !== 'string' || lot.unit !== 'piece' && lot.unit !== 'sheet' ||
        !quantity(lot.available) || !lot.available || !quantity(lot.freshLimit) || !quantity(lot.assembledLimit) ||
        Math.max(lot.freshLimit, lot.assembledLimit) > lot.available || lot.freshLimit + lot.assembledLimit < lot.available) {
      throw Error('invalid_lot');
    }
    seen.add(lot.id);
    lots.push({ id: lot.id, version: lot.version, name: lot.name, unit: lot.unit, receivedAt: lot.receivedAt,
      available: lot.available, freshLimit: lot.freshLimit, assembledLimit: lot.assembledLimit });
  }
  return { lots, after: raw.hasMore ? raw.nextAfter as string : null };
}

export function dispatchReady(draft: DispatchDraft): boolean {
  if (!draft.destinations.some(point => point.value === draft.destination) || !draft.selected.length) return false;
  let lineCount = 0;
  for (const input of draft.selected) {
    if (input.unavailable) return false;
    const counts = readDispatchCounts(input.fresh, input.assembled, input.lot);
    if (!counts) return false;
    lineCount += counts.length;
  }
  return lineCount <= 100;
}
