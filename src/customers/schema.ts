import type { Data } from '../platform/commands.js';

export const isUuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
export function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
export const textField = (value: unknown, max: number, empty = false): value is string =>
  typeof value === 'string' && value.length <= max && value === value.trim() && (empty || value.length > 0) && !/[\u0000-\u001f\u007f]/.test(value);
// No guessed country code, hidden-number lookup or username-to-phone conversion. The form must ask
// for an international '+' prefix. This validates syntax, not ownership/reachability of a number.
export function normalizePhone(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 48 || !/^\+[0-9 ()-]+$/.test(value)) return null;
  const normalized = value.replace(/[ ()-]/g, '');
  return /^\+[1-9][0-9]{6,14}$/.test(normalized) ? normalized : null;
}
export type Profile = { firstName: string; lastName: string; phones: string[]; note: string };
export function validProfile(value: unknown): value is Profile {
  if (!exact(value, ['firstName', 'lastName', 'phones', 'note']) || !textField(value.firstName, 120) || !textField(value.lastName, 120, true) ||
    typeof value.note !== 'string' || value.note.length > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value.note) ||
    !Array.isArray(value.phones) || value.phones.length > 8 || Buffer.byteLength(JSON.stringify(value)) > 12 * 1024) return false;
  const normalized = value.phones.map(normalizePhone);
  return normalized.every(phone => phone !== null) && new Set(normalized).size === normalized.length;
}
export const searchText = (value: string): string => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
export function validCustomerPayload(type: string, payload: Data): boolean {
  if (type === 'customer.create') return exact(payload, ['profile']) && validProfile(payload.profile);
  if (type === 'customer.update') return exact(payload, ['profile', 'confirmProfileChange']) && payload.confirmProfileChange === true && validProfile(payload.profile);
  const flag = type === 'customer.telegram.link' ? 'confirmLink' : 'confirmUnlink';
  return exact(payload, ['dialogId', flag]) && isUuid(payload.dialogId) && payload[flag] === true;
}
