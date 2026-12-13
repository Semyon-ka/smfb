import type { Command } from '../../platform/commands.js';
import { isUuid, MAX_QUANTITY, record } from '../../stock/schema.js';
import { validTransfer } from '../../stock/transfers/schema.js';
import { readReceiptOptions } from '../receipt-editor/client.js';
import type { ReceiptOptions } from '../receipt-editor/client.js';
import { readReceivedCount } from './received-count.js';

export type IncomingLine = Readonly<{
  id: string;
  lotId: string;
  name: string;
  units: number;
  outstanding: number;
  goodUnits: number;
  defectUnits: number;
  returnedUnits: number;
  lostUnits: number;
  lotVersion: number;
}>;
export type IncomingTransfer = Readonly<{
  id: string;
  sourceLocationId: string;
  version: number;
  finished: boolean;
  lines: readonly IncomingLine[];
  progress: readonly IncomingLine[];
}>;
export type DefectDraft = Readonly<{ units: string; reason: string; comment: string }>;

export function readDefectPolicy(options: Record<string, unknown>): ReceiptOptions | null {
  if (options.canReceiveDefects !== true) return null;
  try {
    const policy = readReceiptOptions({ ...options, configured: options.policy !== null });
    return policy.configured && policy.stockWriteOff.length ? policy : null;
  } catch { return null; }
}

const version = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < Number.MAX_SAFE_INTEGER;

const quantity = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_QUANTITY;

export function readIncomingTransfer(value: unknown, id: string, locationId: string): IncomingTransfer | null {
  if (!locationId || !isUuid(id) || !record(value) || !version(value.version) || !record(value.data)) return null;
  const data = value.data;
  if (data.id !== id || data.destinationLocationId !== locationId ||
      typeof data.sourceLocationId !== 'string' || !data.sourceLocationId || typeof data.finished !== 'boolean' ||
      !record(data.currentLotVersions) || !Array.isArray(data.lines) || data.lines.length === 0 || data.lines.length > 100) {
    return null;
  }
  const progress: IncomingLine[] = [];
  const seen = new Set<string>();
  for (const entry of data.lines) {
    if (!record(entry) || !isUuid(entry.id) || seen.has(entry.id) || !isUuid(entry.lotId) ||
        !record(entry.product) || typeof entry.product.name !== 'string' || !entry.product.name.trim() ||
        !quantity(entry.units) || entry.units === 0 || !quantity(entry.outstandingUnits) ||
        !quantity(entry.goodUnits) || !quantity(entry.defectUnits) ||
        !quantity(entry.returnedUnits) || !quantity(entry.lostUnits)) return null;
    const accounted = entry.goodUnits + entry.defectUnits + entry.returnedUnits + entry.lostUnits + entry.outstandingUnits;
    if (accounted !== entry.units) return null;
    const lotVersion = data.currentLotVersions[entry.lotId];
    if (!version(lotVersion)) return null;
    seen.add(entry.id);
    progress.push({ id: entry.id, lotId: entry.lotId, name: entry.product.name, units: entry.units,
      outstanding: entry.outstandingUnits, goodUnits: entry.goodUnits, defectUnits: entry.defectUnits,
      returnedUnits: entry.returnedUnits, lostUnits: entry.lostUnits, lotVersion });
  }
  return { id, sourceLocationId: data.sourceLocationId, version: value.version, finished: data.finished,
    lines: progress.filter(line => line.outstanding > 0), progress };
}

export function matchesIncomingReceipt(data: Record<string, unknown>, before: IncomingTransfer, payload: Command['payload']): boolean {
  // The historical POST result has no live lot versions. Only an explicit GET may
  // supply a new editable base, so compare the quantities against the original command.
  if (data.sourceLocationId !== before.sourceLocationId || data.finished !== true ||
      !Array.isArray(data.lines) || data.lines.length !== before.progress.length) return false;
  const received = new Map(data.lines.filter(record).map(line => [line.id, line]));
  if (received.size !== before.progress.length) return false;
  const selected = payload.lines as readonly { id: string; goodUnits: number; defectUnits: number }[];
  const amounts = new Map(selected.map(line => [line.id, line]));
  return before.progress.every(line => {
    const result = received.get(line.id);
    const amount = amounts.get(line.id);
    const good = amount?.goodUnits ?? 0, defect = amount?.defectUnits ?? 0;
    return result?.lotId === line.lotId && result.units === line.units &&
      result.goodUnits === line.goodUnits + good && result.defectUnits === line.defectUnits + defect &&
      result.returnedUnits === line.returnedUnits && result.lostUnits === line.lostUnits &&
      result.outstandingUnits === line.outstanding - good - defect;
  });
}

export function prepareIncomingReceipt(transfer: IncomingTransfer, rawCounts: Readonly<Record<string, string>>, commandId: string,
  defects: Readonly<Record<string, DefectDraft>> = {}, defectPolicy: ReceiptOptions | null = null): Command | null {
  if (!isUuid(commandId) || !transfer.lines.length) return null;
  const lines = [];
  for (const line of transfer.lines) {
    const draft = defects[line.id];
    const good = readReceivedCount(rawCounts[line.id] ?? '', line.outstanding);
    const defect = readReceivedCount(draft?.units || '0', line.outstanding);
    if (good.status !== 'valid' || defect.status !== 'valid' || good.units + defect.units > line.outstanding) return null;
    const selected = defect.units ? defectPolicy?.stockWriteOff.find(reason => reason.code === draft?.reason) : null;
    if (defect.units && (!draft || !selected || (selected.requiresComment && !draft.comment.trim()))) return null;
    const defectReason = selected && draft ? { code: selected.code, comment: selected.requiresComment ? draft.comment : '' } : null;
    if (good.units + defect.units > 0) lines.push({ id: line.id, lotVersion: line.lotVersion, goodUnits: good.units,
      defectUnits: defect.units, defectReason });
  }
  if (transfer.finished && !lines.length) return null;
  const type = 'stock.transfer.receive';
  const payload = { lines, finish: true, comment: '', policy: lines.some(line => line.defectUnits > 0) ? defectPolicy?.policy ?? null : null };
  if (!validTransfer(type, payload)) return null;
  return { schemaVersion: 1, type, commandId, objectId: transfer.id, expectedVersion: transfer.version, payload };
}
