import type { Data } from '../platform/commands.js';

export type Method = 'cash' | 'card' | 'qr' | 'transfer';
export type Direction = 'payment' | 'refund';
export const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const keys = (p: Data, names: readonly string[]) => Object.keys(p).length === names.length && names.every(k => Object.hasOwn(p, k));
const text = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0 && value.length <= 1000;
export function validMinorAmount(value: unknown, allowZero = false): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,18})$/.test(value) &&
    BigInt(value) <= 9223372036854775807n && (allowZero || value !== '0');
}
export function validMoney(type: string, p: Data): boolean {
  const base = ['amountMinor', 'method', 'verificationBasis'];
  if (!['cash', 'card', 'qr', 'transfer'].includes(p.method as string) || !text(p.verificationBasis)) return false;
  if (type === 'money.payment.record') return keys(p, base) && validMinorAmount(p.amountMinor);
  if (type === 'money.refund.record') return keys(p, [...base, 'paymentId']) && validMinorAmount(p.amountMinor) && uuid(p.paymentId);
  if (type === 'money.fact.correct') return keys(p, [...base, 'replacesId', 'reason']) && validMinorAmount(p.amountMinor, true) && uuid(p.replacesId) && text(p.reason);
  return false;
}
