import type { Data } from '../platform/commands.js';

export const MAX_QUANTITY = 2147483647;
export type Account = Readonly<{ kind: 'free' | 'assembly' | 'reserved' | 'transit'; referenceId: string | null; wasAssembled: boolean }>;
export type Product = Readonly<{ name: string; description: string; category: string; properties: Readonly<Record<string, string>>; unit: 'piece' | 'sheet' | null }>;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
export function record(v: unknown): v is Record<string, unknown> { return v !== null && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null); }
export function exact(v: unknown, keys: readonly string[]): v is Record<string, unknown> { return record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k)); }
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
export function parseProduct(v: unknown): Product | null {
  if (!record(v) || !Object.keys(v).every(k => ['name', 'description', 'category', 'properties', 'unit'].includes(k)) ||
    !text(v.name, 200) || !v.name.trim() || !['piece', 'sheet', null].includes(v.unit as string | null)) return null;
  const description = v.description ?? '', category = v.category ?? '', props = v.properties ?? {};
  if (!text(description, 2000) || !text(category, 120) || !record(props) ||
    !Object.entries(props).every(([k, value]) => ['color', 'variety', 'stemLength', 'manufacturer', 'sheetSize'].includes(k) && text(value, 120))) return null;
  return { name: v.name.trim(), description, category, properties: props as Record<string, string>, unit: v.unit as Product['unit'] };
}
export function quantity(v: unknown): { units: number; estimated: boolean } | null {
  const positive = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0 && (n as number) <= MAX_QUANTITY;
  if (exact(v, ['units']) && positive(v.units)) return { units: v.units, estimated: false };
  if (exact(v, ['packs', 'unitsPerPack', 'estimate']) && positive(v.packs) && positive(v.unitsPerPack) && typeof v.estimate === 'boolean') {
    const units = BigInt(v.packs) * BigInt(v.unitsPerPack);
    if (units <= BigInt(MAX_QUANTITY)) return { units: Number(units), estimated: v.estimate };
  }
  return null;
}
export function money(v: unknown): boolean { return typeof v === 'string' && /^(0|[1-9]\d{0,18})$/.test(v) && BigInt(v) <= 9223372036854775807n; }
export function timestamp(v: unknown): boolean { return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v; }
export function isAccount(v: unknown): v is Account {
  return exact(v, ['kind', 'referenceId', 'wasAssembled']) && ['free', 'assembly', 'reserved', 'transit'].includes(v.kind as string) &&
    typeof v.wasAssembled === 'boolean' && (v.kind === 'free' ? v.referenceId === null : isUuid(v.referenceId));
}
export function movementValid(v: Data): boolean {
  if (!exact(v, ['from', 'to', 'quantity', 'kind', 'reason']) || !isAccount(v.from) || !quantity(v.quantity) ||
    !exact(v.quantity, ['units']) || !text(v.reason, 1000) || !v.reason.trim()) return false;
  const from = v.from, to = v.to;
  if (v.kind === 'write_off') return to === null && ['free', 'assembly'].includes(from.kind);
  if (!isAccount(to) || (from.wasAssembled && !to.wasAssembled)) return false;
  switch (v.kind) {
    case 'allocate': return from.kind === 'free' && ['assembly', 'reserved'].includes(to.kind) && to.wasAssembled === from.wasAssembled;
    case 'release': return to.kind === 'free' && (from.kind === 'assembly' ? to.wasAssembled : from.kind === 'reserved' && to.wasAssembled === from.wasAssembled);
    case 'dispatch': return from.kind === 'free' && to.kind === 'transit' && to.wasAssembled === from.wasAssembled;
    default: return false;
  }
}
export function validPayload(type: string, p: Data): boolean {
  if (type.startsWith('stock.product.')) return exact(p, ['product']) && parseProduct(p.product) !== null;
  if (type === 'stock.lot.receive') return exact(p, ['productId', 'receivedAt', 'quantity', 'retailPriceMinor', 'purchasePriceMinor']) &&
    isUuid(p.productId) && timestamp(p.receivedAt) && quantity(p.quantity) !== null && money(p.retailPriceMinor) && (p.purchasePriceMinor === null || money(p.purchasePriceMinor));
  return type === 'stock.lot.move' && movementValid(p);
}
