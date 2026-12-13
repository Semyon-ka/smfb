import type { Command } from '../../platform/commands.js';
import { isUuid, money, record, timestamp } from '../../stock/schema.js';
import { parseRubles } from '../settings/fields.js';

export type LotChoice = Readonly<{ id: string; name: string; unit: 'piece' | 'sheet'; receivedAt: string }>;
export type PriceData = Readonly<{ id: string; retailPriceMinor: string; retailPriceVersion: number;
  purchasePriceMinor?: string | null; purchasePriceVersion?: number; purchaseComparison?: 'unknown' | 'below' | 'not_below' }>;
export type PriceSnapshot = Readonly<{ version: number; data: PriceData }>;
export type PriceEvent = Readonly<{ sequence: number; version: number; actorId: string; commandId: string; occurredAt: string;
  oldPriceMinor: string | null; newPriceMinor: string | null }>;
export type PriceHistory = Readonly<{ retail: readonly PriceEvent[]; purchase?: readonly PriceEvent[]; hasMore: boolean; nextSequence: number }>;
export type PriceProposal = Readonly<{ field: 'retail' | 'purchase'; command: Command; body: string; base: PriceSnapshot }>;
export function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value;
}
const invalid = (): never => { throw Error('invalid_response'); };
const version = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const sequence = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
export function priceSnapshot(value: unknown, id: string, purchase: boolean): PriceSnapshot {
  if (!record(value) || !version(value.version) || !record(value.data)) return invalid();
  const d = value.data;
  if (d.id !== id || !isUuid(id) || !money(d.retailPriceMinor) || !version(d.retailPriceVersion) || d.retailPriceVersion > value.version) return invalid();
  const data: PriceData = { id, retailPriceMinor: d.retailPriceMinor as string, retailPriceVersion: d.retailPriceVersion };
  if (!purchase) {
    if (Object.keys(d).some(k => /purchase|cost|margin|below/i.test(k))) return invalid();
    return freeze({ version: value.version, data });
  }
  if (!Object.hasOwn(d, 'purchasePriceMinor') || (d.purchasePriceMinor !== null && !money(d.purchasePriceMinor)) ||
      !version(d.purchasePriceVersion) || d.purchasePriceVersion > value.version) return invalid();
  const comparison = d.purchasePriceMinor === null ? 'unknown' : BigInt(d.retailPriceMinor as string) < BigInt(d.purchasePriceMinor as string) ? 'below' : 'not_below';
  if (d.purchaseComparison !== comparison) return invalid();
  return freeze({ version: value.version, data: { ...data, purchasePriceMinor: d.purchasePriceMinor as string | null,
    purchasePriceVersion: d.purchasePriceVersion, purchaseComparison: comparison } });
}
export function priceCatalog(value: unknown, after = '') {
  if (!record(value) || !Array.isArray(value.lots) || value.lots.length > 100 || typeof value.hasMore !== 'boolean' || value.hasMore && value.lots.length !== 100) return invalid();
  let previous = after;
  const lots: LotChoice[] = value.lots.map(row => {
    if (!record(row) || !isUuid(row.id) || row.id <= previous || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 200 ||
        (row.unit !== 'piece' && row.unit !== 'sheet') || !timestamp(row.receivedAt)) return invalid();
    previous = row.id;
    return { id: row.id, name: row.name, unit: row.unit, receivedAt: row.receivedAt as string };
  });
  return freeze({ lots, hasMore: value.hasMore });
}
export function priceHistory(value: unknown, purchase: boolean, after = 0): PriceHistory {
  if (!record(value) || typeof value.hasMore !== 'boolean' || !sequence(value.nextSequence) || value.nextSequence < after ||
      (!purchase && Object.hasOwn(value, 'purchase'))) return invalid();
  const nextSequence = value.nextSequence;
  const decode = (items: unknown, retail: boolean): readonly PriceEvent[] => {
    if (!Array.isArray(items) || items.length > (after === 0 ? 101 : 100)) return invalid();
    let previous = after - (after === 0 ? 1 : 0);
    return items.map(raw => {
      if (!record(raw) || !sequence(raw.sequence) || raw.sequence <= previous || !version(raw.version) ||
          !isUuid(raw.actorId) || !isUuid(raw.commandId) || !timestamp(raw.occurredAt) ||
          (raw.oldPriceMinor !== null && !money(raw.oldPriceMinor)) || (raw.newPriceMinor !== null && !money(raw.newPriceMinor)) ||
          (retail && raw.newPriceMinor === null) ||
          (raw.sequence !== 0 && (raw.version < 2 || retail && raw.oldPriceMinor === null)) || raw.sequence > nextSequence) return invalid();
      previous = raw.sequence;
      return { sequence: raw.sequence, version: raw.version, actorId: raw.actorId, commandId: raw.commandId, occurredAt: raw.occurredAt as string,
        oldPriceMinor: raw.oldPriceMinor as string | null, newPriceMinor: raw.newPriceMinor as string | null };
    });
  };
  const retail = decode(value.retail, true), procurement = purchase ? decode(value.purchase, false) : undefined;
  const hasReceipt = (items: readonly PriceEvent[]) => items[0]?.sequence === 0 && items[0].version === 1 && items[0].oldPriceMinor === null;
  if (after === 0 && (!hasReceipt(retail) || procurement && !hasReceipt(procurement))) return invalid();
  const revisions = [...retail, ...(procurement ?? [])].filter(event => event.sequence !== 0).sort((a, b) => a.sequence - b.sequence);
  // The server merges both fields into one page of revisions and excludes receipt rows from its cursor.
  if (revisions.length > 100 || value.hasMore && revisions.length !== 100 ||
      nextSequence !== (revisions.at(-1)?.sequence ?? after) ||
      new Set(revisions.map(event => event.commandId)).size !== revisions.length ||
      revisions.some((event, i) => i > 0 && (event.sequence === revisions[i - 1]!.sequence || event.version <= revisions[i - 1]!.version))) return invalid();
  return freeze({ retail, ...(procurement ? { purchase: procurement } : {}), hasMore: value.hasMore, nextSequence: value.nextSequence });
}
export function proposal(base: PriceSnapshot, field: 'retail' | 'purchase', input: string, unknown: boolean): PriceProposal | null {
  const minor = field === 'purchase' && unknown ? null : parseRubles(input);
  if (minor === null && !(field === 'purchase' && unknown)) return null;
  const command: Command = freeze({ schemaVersion: 1, commandId: crypto.randomUUID(), objectId: base.data.id, expectedVersion: base.version,
    type: `stock.lot.${field}.set`, payload: field === 'retail' ? { retailPriceMinor: minor! } : { purchasePriceMinor: minor } });
  return freeze({ field, command, body: JSON.stringify(command), base });
}
export function rubles(minor: string | null): string {
  return minor === null ? 'Неизвестна' : `${(BigInt(minor) / 100n).toLocaleString('ru-RU')},${String(BigInt(minor) % 100n).padStart(2, '0')} ₽`;
}
export const rubleInput = (minor: string | null) => minor === null ? '' : `${BigInt(minor) / 100n},${String(BigInt(minor) % 100n).padStart(2, '0')}`;

// Bounded streamed JSON; covers history worst case without trusting Content-Length.
export async function priceJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const maximum = 131072, length = response.headers.get('content-length');
  if (response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
      length !== null && (!/^\d+$/.test(length) || Number(length) > maximum) || !response.body) {
    void response.body?.cancel().catch(() => {}); return invalid();
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); }; signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) { const { done, value } = await reader.read(); signal.throwIfAborted(); if (done) break;
      size += value.byteLength; if (size > maximum) return invalid(); chunks.push(value.slice()); }
    if (length !== null && Number(length) !== size) return invalid();
    const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) { cancel(); throw error; }
  finally { signal.removeEventListener('abort', cancel); reader.releaseLock(); }
}
