import type { Data } from '../../platform/commands.js';
import { exact, isUuid, money, parseProduct, quantity, timestamp, MAX_QUANTITY } from '../schema.js';

const units = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_QUANTITY;
export function validReason(value: unknown): boolean {
  return exact(value, ['code', 'comment']) && typeof value.code === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(value.code) &&
    typeof value.comment === 'string' && value.comment.length <= 1000 && !/[\u0000-\u001f\u007f]/.test(value.comment);
}
export function validCorrection(payload: Data): boolean {
  if (!exact(payload, ['quantity', 'goodUnits', 'defectUnits', 'correctionReason', 'defectReason', 'policy']) || !units(payload.goodUnits) || !units(payload.defectUnits)) return false;
  const amount = quantity(payload.quantity);
  return !!amount && payload.goodUnits + payload.defectUnits === amount.units && validReason(payload.correctionReason) &&
    (payload.defectUnits === 0 ? payload.defectReason === null : validReason(payload.defectReason)) &&
    exact(payload.policy, ['documentId', 'version']) && isUuid(payload.policy.documentId) && Number.isSafeInteger(payload.policy.version) && (payload.policy.version as number) > 0;
}
export function validReceipt(payload: Data): boolean {
  if (!exact(payload, ['product', 'receivedAt', 'quantity', 'goodUnits', 'defectUnits', 'retailPriceMinor', 'purchasePriceMinor', 'defectReason', 'policy']) ||
      !timestamp(payload.receivedAt) || !money(payload.retailPriceMinor) || !(payload.purchasePriceMinor === null || money(payload.purchasePriceMinor)) ||
      !units(payload.goodUnits) || !units(payload.defectUnits)) return false;
  const amount = quantity(payload.quantity);
  if (!amount || payload.goodUnits + payload.defectUnits !== amount.units) return false;
  const product = payload.product;
  if (!(exact(product, ['id']) || (exact(product, ['id', 'new']) && parseProduct(product.new) !== null)) || !isUuid(product.id)) return false;
  if (payload.defectUnits === 0) return payload.defectReason === null && payload.policy === null;
  return exact(payload.policy, ['documentId', 'version']) && isUuid(payload.policy.documentId) && Number.isSafeInteger(payload.policy.version) &&
    (payload.policy.version as number) > 0 && exact(payload.defectReason, ['code', 'comment']) &&
    typeof payload.defectReason.code === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(payload.defectReason.code) &&
    typeof payload.defectReason.comment === 'string' && payload.defectReason.comment.length <= 1000 && !/[\u0000-\u001f\u007f]/.test(payload.defectReason.comment);
}
