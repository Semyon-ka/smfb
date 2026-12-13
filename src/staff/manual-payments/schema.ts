import type {Data} from '../../platform/commands.js';
import {validWorkDate} from '../../cash/schema.js';
import {uuid, validMinorAmount} from '../../money/schema.js';

export const accrueManualPayment = 'staff.manualpayments.accrue';
export const recordManualPayment = 'staff.manualpayments.record';
export type ManualAccrual = Readonly<{
  employeeId: string; fromDate: string; throughDate: string; amountMinor: string; purpose: string;
}>;
type PaymentDetails = Readonly<{
  method: 'cash' | 'transfer'; source: 'register' | 'shop' | 'owner';
  amountMinor: string; purpose: string; comment: string; cashPeriodId: string | null;
}>;
export type ManualPayout = PaymentDetails & (
  Readonly<{kind: 'staff'}> |
  Readonly<{kind: 'supplier'; recipientName: string}> |
  Readonly<{kind: 'courier'; recipientName: string; orderId: string}>
);

const shape = (p: Data, keys: readonly string[]) =>
  Object.keys(p).length === keys.length && keys.every(key => Object.hasOwn(p, key));
const text = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value);

export function validAccrual(p: Data): p is ManualAccrual {
  return shape(p, ['employeeId', 'fromDate', 'throughDate', 'amountMinor', 'purpose']) &&
    uuid(p.employeeId) && validWorkDate(p.fromDate) && validWorkDate(p.throughDate) &&
    p.fromDate <= p.throughDate && validMinorAmount(p.amountMinor) && text(p.purpose, 1000);
}
export function validPayout(p: Data): p is ManualPayout {
  const keys = ['kind', 'method', 'source', 'amountMinor', 'purpose', 'comment', 'cashPeriodId'];
  if (!validMinorAmount(p.amountMinor) || !text(p.purpose, 1000) ||
      typeof p.comment !== 'string' || p.comment.length > 1000 || p.comment.includes('\0') ||
      (p.method !== 'cash' && p.method !== 'transfer')) return false;
  if (p.source === 'register' ? p.method !== 'cash' || !uuid(p.cashPeriodId) :
      (p.source !== 'shop' && p.source !== 'owner') || p.cashPeriodId !== null) return false;
  if (p.kind === 'staff') return shape(p, keys);
  if (!text(p.recipientName, 200)) return false;
  if (p.kind === 'supplier') return shape(p, [...keys, 'recipientName']);
  return p.kind === 'courier' && uuid(p.orderId) && shape(p, [...keys, 'recipientName', 'orderId']);
}
