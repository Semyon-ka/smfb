import type { Command } from '../../platform/commands.js';
import { textField } from '../../customers/schema.js';
import { isUuid, money, record } from '../../stock/schema.js';

export type Card = Readonly<{ id: string; title: string }>;
export type Variant = Readonly<{
  cardId: string; variantId: string; title: string; sizeLabel: string;
  unitPriceMinor: string; priceVersion: number; archived: boolean;
}>;
export type Page<T> = Readonly<{ rows: readonly T[]; next: string | null }>;

const invalid = (): never => { throw Error('invalid_catalog_response'); };

export function card(value: unknown): Card {
  if (!record(value) || !isUuid(value.id) || !textField(value.title, 200)) return invalid();
  return { id: value.id, title: value.title };
}

export function variant(value: unknown, cardId: string): Variant {
  if (!record(value) || value.cardId !== cardId || !isUuid(value.variantId) || !textField(value.title, 200) ||
      !textField(value.sizeLabel, 80) || typeof value.unitPriceMinor !== 'string' || !money(value.unitPriceMinor) ||
      typeof value.priceVersion !== 'number' || !Number.isSafeInteger(value.priceVersion) || value.priceVersion < 1 ||
      typeof value.archived !== 'boolean') return invalid();
  return { cardId, variantId: value.variantId, title: value.title, sizeLabel: value.sizeLabel,
    unitPriceMinor: value.unitPriceMinor, priceVersion: value.priceVersion, archived: value.archived };
}

function page<T>(value: unknown, key: 'cards' | 'variants', after: string, decode: (raw: unknown) => T, id: (row: T) => string): Page<T> {
  if (!record(value) || !Array.isArray(value[key]) || value[key].length > 50) return invalid();
  let previous = after;
  const rows = value[key].map(raw => {
    const row = decode(raw);
    const current = id(row);
    if (current <= previous) return invalid();
    previous = current;
    return row;
  });
  const next = value.nextAfter;
  if (next !== null && (!isUuid(next) || rows.length !== 50 || next !== previous)) return invalid();
  return { rows, next };
}

export const cards = (value: unknown, after: string) => page(value, 'cards', after, card, row => row.id);
export const variants = (value: unknown, cardId: string, after: string) =>
  page(value, 'variants', after, row => variant(row, cardId), row => row.variantId);

export function receipt(value: unknown, command: Command, conflict: boolean): Card | Variant {
  if (!record(value) || value.commandId !== command.commandId || value.objectId !== command.objectId ||
      value.outcome !== (conflict ? 'version_conflict' : 'applied') ||
      typeof value.version !== 'number' || !Number.isSafeInteger(value.version) || value.version < 1 ||
      (!conflict && value.version !== command.expectedVersion + 1)) return invalid();
  if (command.type === 'catalog.card.create') {
    const row = card(value.data);
    if (row.id !== command.objectId || value.version !== 1 || (!conflict && row.title !== command.payload.title)) return invalid();
    return row;
  }
  const row = variant(value.data, command.payload.cardId as string);
  if (row.variantId !== command.objectId || row.priceVersion !== value.version) return invalid();
  if (!conflict && (row.archived !== (command.type === 'catalog.variant.archive') ||
      (Object.hasOwn(command.payload, 'unitPriceMinor') && row.unitPriceMinor !== command.payload.unitPriceMinor) ||
      (command.type === 'catalog.variant.create' && row.sizeLabel !== command.payload.sizeLabel))) return invalid();
  return row;
}
