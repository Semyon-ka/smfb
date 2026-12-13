export type ReceivedCount =
  | { status: 'empty' }
  | { status: 'invalid'; reason: 'quantity' | 'unavailable' }
  | { status: 'valid'; units: number; outstandingAfter: number };

export function readReceivedCount(raw: string, outstanding: number): ReceivedCount {
  if (!Number.isSafeInteger(outstanding) || outstanding < 0) {
    return { status: 'invalid', reason: 'unavailable' };
  }
  if (raw === '') return { status: 'empty' };
  if (/[^0-9]/.test(raw)) return { status: 'invalid', reason: 'quantity' };
  const units = Number(raw);
  if (!Number.isSafeInteger(units) || units > outstanding) {
    return { status: 'invalid', reason: 'quantity' };
  }
  return { status: 'valid', units, outstandingAfter: outstanding - units };
}
