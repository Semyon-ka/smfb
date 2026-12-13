import { exact, isUuid } from '../../customers/schema.js';
import { OrderReadError } from '../../orders/client-reads.js';
import { record } from '../../stock/schema.js';
import type { Readiness } from './readiness-panel.js';

const invalid = (): never => { throw new OrderReadError('invalid_response'); };
const version = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const units = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value) && value.length <= 64;

export function readReadiness(raw: unknown, orderVersion: number): Readiness {
  if (!record(raw) || !version(raw.version) || !record(raw.data)) return invalid();
  const d = raw.data;
  if (!version(d.orderVersion) || d.orderVersion !== orderVersion || !version(d.fulfillmentVersion) ||
      !['in_work', 'ready'].includes(d.stage as string) || typeof d.photoReportRequested !== 'boolean' ||
      !(d.pendingChangeVersion === null || version(d.pendingChangeVersion)) || !Array.isArray(d.lines) ||
      typeof d.basisToken !== 'string' || !/^[a-f0-9]{64}$/.test(d.basisToken) ||
      typeof d.canConfirm !== 'boolean' || typeof d.canReopen !== 'boolean') return invalid();
  const ids = new Set<string>();
  const lines = d.lines.map(line => {
    if (!record(line) || !isUuid(line.lineId) || ids.has(line.lineId) || !units(line.requiredUnits) || !units(line.readyUnits)) return invalid();
    ids.add(line.lineId); return Object.freeze({ lineId: line.lineId, requiredUnits: line.requiredUnits, readyUnits: line.readyUnits });
  });
  if ((d.canConfirm || d.stage === 'ready') && (!lines.length || d.pendingChangeVersion !== null || lines.some(line => line.readyUnits !== line.requiredUnits)) ||
      d.canConfirm && d.stage !== 'in_work' || d.canReopen && d.stage !== 'ready') return invalid();
  let photoConfirmation: Readiness['data']['photoConfirmation'] = null;
  if (d.photoConfirmation !== null) {
    if (!record(d.photoConfirmation) || !isUuid(d.photoConfirmation.actorId) || typeof d.photoConfirmation.occurredAt !== 'string' || !Number.isFinite(Date.parse(d.photoConfirmation.occurredAt)) || d.stage !== 'ready') return invalid();
    photoConfirmation = Object.freeze({ actorId: d.photoConfirmation.actorId, occurredAt: d.photoConfirmation.occurredAt });
  }
  return Object.freeze({ version: raw.version, data: Object.freeze({ orderVersion: d.orderVersion, fulfillmentVersion: d.fulfillmentVersion,
    stage: d.stage as 'in_work' | 'ready', photoReportRequested: d.photoReportRequested, pendingChangeVersion: d.pendingChangeVersion,
    lines: Object.freeze(lines), basisToken: d.basisToken, canConfirm: d.canConfirm, canReopen: d.canReopen, photoConfirmation }) });
}

export function validReadinessReceipt(data: unknown): data is Record<string, unknown> {
  if (!exact(data, ['stage','action','orderVersion','fulfillmentVersion','basisToken','photoConfirmation','reason']) ||
      !version(data.orderVersion) || data.orderVersion < 1 || !version(data.fulfillmentVersion) || data.fulfillmentVersion < 1 ||
      typeof data.basisToken !== 'string' || !/^[a-f0-9]{64}$/.test(data.basisToken)) return false;
  if (data.action === 'reopen') return data.stage === 'in_work' && data.photoConfirmation === null && typeof data.reason === 'string' && !!data.reason.trim() && data.reason.length <= 200;
  if (data.action !== 'confirm' || data.stage !== 'ready' || data.reason !== null) return false;
  return data.photoConfirmation === null || exact(data.photoConfirmation, ['actorId','occurredAt']) && isUuid(data.photoConfirmation.actorId) &&
    typeof data.photoConfirmation.occurredAt === 'string' && Number.isFinite(Date.parse(data.photoConfirmation.occurredAt));
}
