import { isUuid, MAX_QUANTITY, record } from '../../stock/schema.js';
import type { Command } from '../../platform/commands.js';
import { validTransfer } from '../../stock/transfers/schema.js';
import { readReceivedCount } from './received-count.js';
import type { IncomingTransfer } from './receive.js';

export type DiscrepancyLine = Readonly<{ id: string; name: string; unit: string; units: number; goodUnits: number;
  defectUnits: number; outstandingUnits: number; resolution: 'unreviewed' | 'later'; resolvedByActorId: string | null }>;
export type Discrepancy = Readonly<{ id: string; version: number; sourceLocationId: string; destinationLocationId: string;
  closedByActorId: string | null; lines: readonly DiscrepancyLine[] }>;

const quantity = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_QUANTITY;
const version = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < Number.MAX_SAFE_INTEGER;
const actor = (value: unknown): value is string | null => value === null || isUuid(value);

export function readDiscrepancyPage(raw: unknown, location: string, after: string): { rows: Discrepancy[]; next: string | null; canResolve: boolean } {
  if (!record(raw) || !Array.isArray(raw.discrepancies) || raw.discrepancies.length > 100 ||
      typeof raw.canResolve !== 'boolean' || typeof raw.hasMore !== 'boolean' ||
      (raw.hasMore && (!raw.discrepancies.length || !isUuid(raw.nextAfter))) || (!raw.hasMore && raw.nextAfter !== null)) throw Error('invalid_discrepancies');
  let last = after;
  const rows = raw.discrepancies.map(item => {
    if (!record(item) || !isUuid(item.id) || item.id <= last || !version(item.version) ||
        typeof item.sourceLocationId !== 'string' || !item.sourceLocationId || item.destinationLocationId !== location ||
        !actor(item.closedByActorId) || !Array.isArray(item.lines) || !item.lines.length || item.lines.length > 100) throw Error('invalid_discrepancy');
    last = item.id;
    const seen = new Set<string>();
    const lines = item.lines.map(line => {
      if (!record(line) || !isUuid(line.id) || seen.has(line.id) || !record(line.product) ||
          typeof line.product.name !== 'string' || !line.product.name.trim() || line.product.name.length > 240 ||
          !['piece', 'sheet'].includes(line.product.unit as string) || !quantity(line.units) || !line.units ||
          !quantity(line.goodUnits) || !quantity(line.defectUnits) || !quantity(line.outstandingUnits) || !line.outstandingUnits ||
          line.goodUnits + line.defectUnits + line.outstandingUnits > line.units ||
          !['unreviewed', 'later'].includes(line.resolution as string) || !actor(line.resolvedByActorId)) throw Error('invalid_discrepancy_line');
      seen.add(line.id);
      return { id: line.id, name: line.product.name, unit: line.product.unit as string, units: line.units,
        goodUnits: line.goodUnits, defectUnits: line.defectUnits, outstandingUnits: line.outstandingUnits,
        resolution: line.resolution as DiscrepancyLine['resolution'], resolvedByActorId: line.resolvedByActorId };
    });
    return { id: item.id, version: item.version, sourceLocationId: item.sourceLocationId,
      destinationLocationId: location, closedByActorId: item.closedByActorId, lines };
  });
  if (raw.hasMore && raw.nextAfter !== last) throw Error('invalid_discrepancy_cursor');
  return { rows, next: raw.hasMore ? last : null, canResolve: raw.canResolve };
}

export type KnownOutcome = 'later' | 'at_source' | 'lost';
type Reason = Readonly<{ code: string; label: string; requiresComment: boolean }>;
type ResolutionPolicy = Readonly<{ reference: { documentId: string; version: number };
  at_source: readonly Reason[]; lost: readonly Reason[] }>;

function readReasons(raw: unknown): Reason[] {
  if (!Array.isArray(raw) || raw.length > 100) return [];
  const seen = new Set<string>();
  const reasons: Reason[] = [];
  for (const reason of raw) {
    if (!record(reason) || typeof reason.code !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(reason.code) ||
        seen.has(reason.code) || typeof reason.label !== 'string' || !reason.label.trim() ||
        typeof reason.requiresComment !== 'boolean') return [];
    seen.add(reason.code);
    reasons.push({ code: reason.code, label: reason.label, requiresComment: reason.requiresComment });
  }
  return reasons;
}

export function readResolutionPolicy(options: Record<string, unknown>): ResolutionPolicy | null {
  const policy = options.policy;
  if (!record(policy) || !isUuid(policy.documentId) || !version(policy.version)) return null;
  return { reference: { documentId: policy.documentId, version: policy.version }, at_source: readReasons(options.recordCorrection),
    lost: options.canResolveLoss === true ? readReasons(options.stockWriteOff) : [] };
}

export function prepareResolution(transfer: IncomingTransfer, lineId: string, commandId: string, outcome: KnownOutcome | 'unknown',
  policy: ResolutionPolicy | null, rawCount: string, reasonCode: string, comment: string): Command | null {
  const line = transfer.lines.find(item => item.id === lineId);
  if (!transfer.finished || !line || !isUuid(commandId)) return null;
  const quantitative = outcome === 'at_source' || outcome === 'lost';
  const count = readReceivedCount(quantitative ? rawCount : String(line.outstanding), line.outstanding);
  if (count.status !== 'valid' || count.units === 0) return null;
  const selected = quantitative ? policy?.[outcome].find(item => item.code === reasonCode) : null;
  if (quantitative && (!selected || (selected.requiresComment && !comment.trim()))) return null;
  const reason = selected ? { code: selected.code, comment: selected.requiresComment ? comment : '' } : null;
  const payload = { lines: [{ id: line.id, lotVersion: line.lotVersion, units: count.units, outcome, reason }],
    comment: '', policy: quantitative ? policy?.reference ?? null : null };
  const type = 'stock.transfer.resolve';
  if (!validTransfer(type, payload)) return null;
  return { schemaVersion: 1, type, commandId, objectId: transfer.id, expectedVersion: transfer.version, payload };
}

export function matchesResolution(data: Record<string, unknown>, before: IncomingTransfer, command: Command,
  resolutions: Readonly<Record<string, string>>): boolean {
  if (data.id !== before.id || data.sourceLocationId !== before.sourceLocationId || data.finished !== true ||
      !Array.isArray(data.lines) || data.lines.length !== before.progress.length) return false;
  const selected = (command.payload.lines as readonly { id: string; lotVersion: number; units: number; outcome: KnownOutcome | 'unknown' }[])[0]!;
  const lines = new Map(data.lines.filter(record).map(line => [line.id, line]));
  return lines.size === before.progress.length && before.progress.every(old => {
    const current = lines.get(old.id);
    const outcome = old.id === selected.id ? selected.outcome : null;
    const returned = outcome === 'at_source' ? selected.units : 0;
    const lost = outcome === 'lost' ? selected.units : 0;
    const resolution = outcome === 'unknown' || outcome === 'later' ? outcome : outcome ? 'unreviewed' : resolutions[old.id];
    return current?.lotId === old.lotId && current.units === old.units && current.goodUnits === old.goodUnits &&
      current.defectUnits === old.defectUnits && current.returnedUnits === old.returnedUnits + returned &&
      current.lostUnits === old.lostUnits + lost && current.outstandingUnits === old.outstanding - returned - lost &&
      current.resolution === resolution && (!(returned || lost) || current.lotVersion === selected.lotVersion + 1);
  });
}
