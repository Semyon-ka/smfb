import {exact, normalizePhone} from '../../customers/schema.js';
export type RecipientInput = Readonly<{isCustomer: boolean | null; name: string; phone: string; contactViaCustomer: boolean;
  fulfilment: 'pickup' | 'delivery' | null; address: string; addressToConfirm: boolean}>;
export type RecipientResolved = Readonly<{name: string; phone: string}>;
export type RecipientPhoneStatus = 'missing' | 'invalid' | 'valid';
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
// Structural storage boundary accepts unfinished input. Completeness is checked separately, never guessed.
export function validRecipientInput(v: unknown): v is RecipientInput {
  return exact(v,['isCustomer','name','phone','contactViaCustomer','fulfilment','address','addressToConfirm']) &&
    (v.isCustomer === null || typeof v.isCustomer === 'boolean') && text(v.name,240) && text(v.phone,48) &&
    typeof v.contactViaCustomer === 'boolean' && [null,'pickup','delivery'].includes(v.fulfilment as null | string) &&
    text(v.address,1000) && typeof v.addressToConfirm === 'boolean' &&
    (v.isCustomer !== true || v.name === '' && v.phone === '');
}
// Used by the actual stored-order read and by its client; not whole-order/finish validation.
export function validateRecipientBlock(input: RecipientInput, resolved: RecipientResolved, customerUsable: boolean,
  phoneStatus: RecipientPhoneStatus = resolved.phone ? normalizePhone(resolved.phone) ? 'valid' : 'invalid' : 'missing'): string[] {
  const errors: string[] = [];
  if (input.isCustomer === null) errors.push('recipient.choice');
  if (!resolved.name.trim()) errors.push('recipient.name');
  if (phoneStatus === 'invalid') errors.push('recipient.phone');
  if (input.contactViaCustomer) { if (!customerUsable) errors.push('recipient.customerContact'); }
  else if ((input.fulfilment === 'delivery' || input.isCustomer === false) && phoneStatus !== 'valid') {
    if (!errors.includes('recipient.phone')) errors.push('recipient.phone');
  }
  if (input.fulfilment === null) errors.push('fulfilment.mode');
  if (input.fulfilment === 'delivery' && !input.addressToConfirm && !input.address.trim()) errors.push('fulfilment.address');
  if (input.addressToConfirm && input.fulfilment !== 'delivery') errors.push('fulfilment.addressFlag');
  return errors;
}
