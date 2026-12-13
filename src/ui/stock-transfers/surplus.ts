import type { Command } from '../../platform/commands.js';
import { isUuid, MAX_QUANTITY, record, timestamp } from '../../stock/schema.js';
import { readReceivedCount } from './received-count.js';
import type { IncomingTransfer } from './receive.js';

export type SurplusObservation = Readonly<{ id: string; lineId: string; units: number; comment: string; actorId: string; recordedAt: string }>;
export const transferSurplusType = 'stock.transfer.surplus';

export function prepareSurplus(transfer: IncomingTransfer, lineId: string, units: string, comment: string,
  commandId: string, observationId: string): Command | null {
  const count = readReceivedCount(units, MAX_QUANTITY);
  if (!transfer.progress.some(line => line.id === lineId) || count.status !== 'valid' || count.units === 0 ||
      !isUuid(commandId) || !isUuid(observationId) || comment.length > 1000 || /[\u0000-\u001f\u007f]/.test(comment)) return null;
  return { schemaVersion: 1, type: transferSurplusType, commandId, objectId: observationId, expectedVersion: 0,
    payload: { transferId: transfer.id, lineId, transferVersion: transfer.version, units: count.units, comment } };
}

function readObservation(raw: unknown, transfer: IncomingTransfer, location: string): SurplusObservation {
  if (!record(raw) || !isUuid(raw.id) || !isUuid(raw.lineId) || !isUuid(raw.actorId) || !isUuid(raw.commandId) ||
      raw.transferId !== transfer.id || raw.destinationLocationId !== location ||
      !transfer.progress.some(line => line.id === raw.lineId) || typeof raw.recordedAt !== 'string' || !timestamp(raw.recordedAt) ||
      typeof raw.transferVersion !== 'number' || !Number.isSafeInteger(raw.transferVersion) || raw.transferVersion < 1 ||
      typeof raw.units !== 'number' || !Number.isInteger(raw.units) || raw.units < 1 || raw.units > MAX_QUANTITY ||
      typeof raw.comment !== 'string' || raw.comment.length > 1000 || /[\u0000-\u001f\u007f]/.test(raw.comment)) throw Error('invalid_surplus');
  return { id: raw.id, lineId: raw.lineId, units: raw.units, comment: raw.comment, actorId: raw.actorId, recordedAt: raw.recordedAt };
}

export function readSurplusPage(raw: unknown, transfer: IncomingTransfer, location: string, after: string) {
  if (!record(raw) || typeof raw.hasMore !== 'boolean' || !Array.isArray(raw.observations) || raw.observations.length > 100)
    throw Error('invalid_surplus_page');
  let last = after;
  const rows = raw.observations.map(entry => {
    const row = readObservation(entry, transfer, location);
    if (row.id <= last) throw Error('invalid_surplus_order');
    last = row.id;
    return row;
  });
  if (raw.hasMore ? rows.length !== 100 || raw.nextAfter !== last : raw.nextAfter !== null) throw Error('invalid_surplus_cursor');
  return { rows, after: raw.hasMore ? last : null };
}

export function readSurplusResult(raw: Record<string, unknown>, transfer: IncomingTransfer, location: string, actor: string,
  command: Command): SurplusObservation {
  const row = readObservation(raw, transfer, location), input = command.payload;
  if (row.id !== command.objectId || raw.commandId !== command.commandId || raw.actorId !== actor || row.lineId !== input.lineId ||
      raw.transferId !== input.transferId || raw.transferVersion !== input.transferVersion ||
      row.units !== input.units || row.comment !== input.comment) throw Error('invalid_surplus_receipt');
  return row;
}
