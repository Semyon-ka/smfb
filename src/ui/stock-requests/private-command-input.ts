import { keys } from '../../stock/requests/schema.js';
import type { PrivateHoldSnapshot } from './private-reader.js';

export type StockPrivateHoldInput = Readonly<{ quantity: string; comment: string }>;

// Caller must supply its current validated full GET, never a historical receipt or
// public summary. This pure helper neither proves freshness nor owns private state.
export function privateHoldInputFor(base: PrivateHoldSnapshot): StockPrivateHoldInput {
  return Object.freeze({ quantity: String(base.data.heldQuantity), comment: base.data.comment });
}

// Structural boundary only. Keep unfinished/invalid text intact until explicit prepare.
export function copyPrivateHoldInput(input: unknown): StockPrivateHoldInput {
  try {
    const raw: unknown = structuredClone(input);
    if (!keys(raw, ['quantity', 'comment']) || typeof raw.quantity !== 'string' || typeof raw.comment !== 'string')
      throw new Error();
    return Object.freeze({ quantity: raw.quantity, comment: raw.comment });
  } catch { throw new Error('INVALID_PRIVATE_HOLD_INPUT'); }
}

// Absolute wire value, not a delta or release/dispatch policy. No implicit zero,
// trimming, clamping, command creation or IO. Owner/transport check freeQuantity,
// current scope/lease/version and confirmation; a converted payload is not authority.
export function privateHoldInputPayload(input: unknown): Readonly<{ quantity: number; comment: string }> {
  const raw = copyPrivateHoldInput(input);
  if (!raw.quantity.length || /[^0-9]/.test(raw.quantity)) throw new Error('INVALID_PRIVATE_HOLD_QUANTITY');
  const quantity = Number(raw.quantity);
  if (!Number.isSafeInteger(quantity) || quantity > 2147483647) throw new Error('INVALID_PRIVATE_HOLD_QUANTITY');
  if (raw.comment.length > 1000) throw new Error('INVALID_PRIVATE_HOLD_COMMENT');
  return Object.freeze({ quantity, comment: raw.comment });
}
