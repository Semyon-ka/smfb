import { keys, uuid } from '../../stock/requests/schema.js';
import type { Data } from '../../platform/commands.js';
import type { RequestSnapshot } from './reader.js';

export type StockRequestProgressInput = Readonly<{
  fulfilled: readonly Readonly<{ lineId: string; quantity: string }>[];
  comment: string;
}>;

// Seed only from the validated full GET. Quantities are absolute reported totals, not deltas.
export function progressInputFor(base: RequestSnapshot): StockRequestProgressInput {
  return Object.freeze({ fulfilled: Object.freeze(base.data.lines.map(line => Object.freeze({
    lineId: line.id, quantity: String(line.reportedFulfilledQuantity) }))), comment: '' });
}

// Structural boundary only: retain unfinished/invalid text until explicit preparation.
export function copyProgressInput(input: unknown): StockRequestProgressInput {
  const raw = structuredClone(input);
  if (!keys(raw, ['fulfilled', 'comment']) || typeof raw.comment !== 'string' ||
      !Array.isArray(raw.fulfilled) || raw.fulfilled.length > 50) throw new Error('INVALID_PROGRESS_INPUT');
  const rows = raw.fulfilled;
  if (Object.keys(rows).length !== rows.length || Object.keys(rows).some(key =>
    !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= rows.length)) throw new Error('INVALID_PROGRESS_INPUT');
  const ids = new Set<string>();
  const fulfilled = rows.map((row: unknown) => {
    if (!keys(row, ['lineId', 'quantity']) || !uuid(row.lineId) || ids.has(row.lineId) || typeof row.quantity !== 'string')
      throw new Error('INVALID_PROGRESS_INPUT');
    ids.add(row.lineId); return Object.freeze({ lineId: row.lineId, quantity: row.quantity });
  });
  return Object.freeze({ fulfilled: Object.freeze(fulfilled), comment: raw.comment });
}

export function progressInputPayload(input: StockRequestProgressInput): Data {
  return { fulfilled: input.fulfilled.map(row => {
    if (!/^[0-9]+$/.test(row.quantity)) throw new Error('INVALID_PROGRESS_QUANTITY');
    return { lineId: row.lineId, quantity: Number(row.quantity) };
  }), comment: input.comment };
}
