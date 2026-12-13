import { isUuid, record, timestamp } from '../../stock/schema.js';
import { validWorkDate } from '../../cash/schema.js';
import { parseRubles } from '../settings/fields.js';
import { canUsePaymentMethod } from '../order-editor/payment.js';
import type { Method } from '../../money/schema.js';

export type ComponentInput = Readonly<{ description: string; quantity: string }>;
export type LineInput = Readonly<{ kind: '' | 'ready_bouquet' | 'single_flower' | 'assembled_bouquet'; description: string; quantity: string; components: readonly ComponentInput[] }>;
export type PaymentInput = Readonly<{ amount: string; method: string; verificationBasis: string }>;
export type Input = Readonly<{ total: string; lines: readonly LineInput[]; payments: readonly PaymentInput[] }>;
export type Line = Readonly<{ kind: 'ready_bouquet' | 'single_flower' | 'assembled_bouquet'; description: string; quantity: number; components?: readonly Readonly<{ description: string; quantity: number }>[] }>;
export type Payload = Readonly<{ totalMinor: string; lines: readonly Line[]; payments: readonly Readonly<{ amountMinor: string; method: Method; verificationBasis: string }>[] }>;
export type Proposal = Readonly<{ commandId: string; objectId: string; body: string; payload: Payload }>;
const text = (value: unknown, limit: number): value is string => typeof value === 'string' && value.length <= limit && !!value.trim();
const quantity = (value: string): number | null => /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
const invalid = (): never => { throw Error('invalid_response'); };
export function options(value: unknown): Readonly<{ enabled: boolean; workdayActive: boolean; canRecordCash: boolean; settings: Readonly<{ documentId: string; version: number }> | null }> {
  if (!record(value) || typeof value.enabled !== 'boolean' || typeof value.workdayActive !== 'boolean' || typeof value.canRecordCash !== 'boolean' || value.canRecordCash && !value.workdayActive || !(value.settings === null || record(value.settings) && isUuid(value.settings.documentId) && Number.isSafeInteger(value.settings.version) && (value.settings.version as number) > 0) || value.enabled && value.settings === null) return invalid();
  return Object.freeze({ enabled: value.enabled, workdayActive: value.workdayActive, canRecordCash: value.canRecordCash, settings: value.settings === null ? null : Object.freeze({ documentId: (value.settings as { documentId: string }).documentId, version: (value.settings as { version: number }).version }) });
}
export function prepare(input: Input, canCash: boolean): Proposal | 'too_large' | null {
  const totalMinor = parseRubles(input.total);
  if (totalMinor === null || totalMinor === '0' || input.lines.length < 1 || input.lines.length > 30 || input.payments.length < 1 || input.payments.length > 8) return null;
  const lines: Line[] = [];
  for (const line of input.lines) {
    const count = quantity(line.quantity);
    if (!text(line.description, 160) || count === null || !['ready_bouquet','single_flower','assembled_bouquet'].includes(line.kind)) return null;
    if (line.kind === 'assembled_bouquet') {
      if (line.components.length < 1 || line.components.length > 30) return null;
      const components: { description: string; quantity: number }[] = [];
      for (const component of line.components) { const units = quantity(component.quantity); if (!text(component.description, 160) || units === null) return null; components.push(Object.freeze({ description: component.description, quantity: units })); }
      lines.push(Object.freeze({ kind: line.kind, description: line.description, quantity: count, components: Object.freeze(components) }));
    } else lines.push(Object.freeze({ kind: line.kind as 'ready_bouquet' | 'single_flower', description: line.description, quantity: count }));
  }
  const payments: { amountMinor: string; method: Method; verificationBasis: string }[] = [];
  for (const payment of input.payments) { const amount = parseRubles(payment.amount); if (amount === null || amount === '0' || !canUsePaymentMethod({ canRecordCash: canCash }, payment.method) || !text(payment.verificationBasis, 1000)) return null; payments.push(Object.freeze({ amountMinor: amount, method: payment.method, verificationBasis: payment.verificationBasis })); }
  if (payments.reduce((sum, item) => sum + BigInt(item.amountMinor), 0n) !== BigInt(totalMinor)) return null;
  const payload = Object.freeze({ totalMinor, lines: Object.freeze(lines), payments: Object.freeze(payments) });
  const commandId = crypto.randomUUID(), objectId = crypto.randomUUID();
  const body = JSON.stringify({ schemaVersion: 1, commandId, type: 'quick.sale.onboarding.record', objectId, expectedVersion: 0, payload });
  if (new TextEncoder().encode(body).byteLength > 16 * 1024) return 'too_large';
  return Object.freeze({ commandId, objectId, payload, body });
}
export function receipt(raw: unknown, proposal: Proposal, actorId: string, locationId: string): void {
  if (!record(raw) || raw.commandId !== proposal.commandId || raw.objectId !== proposal.objectId || raw.version !== 1 || raw.outcome !== 'applied' || !record(raw.data)) return invalid();
  const d = raw.data;
  if (d.actorId !== actorId || d.locationId !== locationId || !isUuid(d.workdayId) || !validWorkDate(d.workDate) || !timestamp(d.recordedAt) || !record(d.settings) || !isUuid(d.settings.documentId) || !Number.isSafeInteger(d.settings.version) || (d.settings.version as number) < 1 || d.totalMinor !== proposal.payload.totalMinor || d.currency !== 'RUB' || d.policyMode !== 'onboarding' || d.stockAccounting !== 'unknown' || !Array.isArray(d.lines)) return invalid();
  const lines = d.lines.map(line => { if (!record(line) || !['ready_bouquet','single_flower','assembled_bouquet'].includes(line.kind as string) || !text(line.description, 160) || !Number.isSafeInteger(line.quantity) || (line.quantity as number) < 1) return invalid();
    if (line.kind === 'assembled_bouquet') { if (!Array.isArray(line.components) || !line.components.length || line.components.length > 30) return invalid(); const components = line.components.map(component => { if (!record(component) || !text(component.description, 160) || !Number.isSafeInteger(component.quantity) || (component.quantity as number) < 1) return invalid(); return { description: component.description, quantity: component.quantity }; }); return { kind: line.kind, description: line.description, quantity: line.quantity, components }; }
    return { kind: line.kind, description: line.description, quantity: line.quantity };
  });
  if (JSON.stringify(lines) !== JSON.stringify(proposal.payload.lines)) return invalid();
}
