import { keys, uuid } from '../../stock/requests/schema.js';
import type { Data } from '../../platform/commands.js';

export type StockRequestCreateInput = Readonly<{
  // With productId, name is only the label observed at explicit catalog choice. The server
  // resolves authoritative name/unit; this memory-only label is never sent as a catalog name.
  lines: readonly Readonly<{ id: string; productId: string | null; name: string; description: string; quantity: string }>[];
  neededAt: string;
  comment: string;
}>;

export function emptyCreateInput(): StockRequestCreateInput {
  return Object.freeze({ lines: Object.freeze([Object.freeze({ id: crypto.randomUUID(), productId: null,
    name: '', description: '', quantity: '' })]), neededAt: '', comment: '' });
}

// Structural boundary only. Preserve business-invalid text for correction; do not trim,
// clip, parse, coerce an empty quantity to zero, or convert an unfinished/local date.
export function copyCreateInput(input: unknown): StockRequestCreateInput {
  const raw = structuredClone(input);
  if (!keys(raw, ['lines', 'neededAt', 'comment']) || typeof raw.neededAt !== 'string' ||
      typeof raw.comment !== 'string' || !Array.isArray(raw.lines) || raw.lines.length > 50) throw new Error('INVALID_CREATE_INPUT');
  const rawLines = raw.lines;
  if (Object.keys(rawLines).length !== rawLines.length || Object.keys(rawLines).some(key =>
    !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= rawLines.length)) throw new Error('INVALID_CREATE_INPUT');
  const ids = new Set<string>();
  const lines = rawLines.map((line: unknown) => {
    if (!keys(line, ['id', 'productId', 'name', 'description', 'quantity']) || !uuid(line.id) || ids.has(line.id) ||
        (line.productId !== null && typeof line.productId !== 'string') || typeof line.name !== 'string' ||
        typeof line.description !== 'string' || typeof line.quantity !== 'string') throw new Error('INVALID_CREATE_INPUT');
    ids.add(line.id);
    return Object.freeze({ id: line.id, productId: line.productId, name: line.name,
      description: line.description, quantity: line.quantity });
  });
  return Object.freeze({ lines: Object.freeze(lines), neededAt: raw.neededAt, comment: raw.comment });
}

// Only explicit prepare uses this conversion. The accepted command schema still validates
// quantity range, required text, catalog IDs, canonical UTC deadline and wire-size limits.
export function createInputPayload(input: StockRequestCreateInput): Data {
  return { lines: input.lines.map(line => {
    if (!/^[0-9]+$/.test(line.quantity)) throw new Error('INVALID_CREATE_QUANTITY');
    return { ...line, name: line.productId === null ? line.name : '', quantity: Number(line.quantity) };
  }), neededAt: input.neededAt === '' ? null : input.neededAt, comment: input.comment };
}
