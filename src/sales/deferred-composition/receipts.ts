import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext } from '../../platform/commands.js';
import { exact, isUuid, MAX_QUANTITY, quantity } from '../../stock/schema.js';

export const reconciliationType = 'sale.deferredcomposition.reconcile';
const reviewReasons = [
  'unknown_composition', 'evidence_required', 'ambiguous_evidence', 'inapplicable',
  'evidence_already_used', 'shortage_exceeded', 'line_exceeded',
] as const;
export type ReviewReason = typeof reviewReasons[number];
export type Resolution = { status: 'manual_review'; reason: ReviewReason } | {
  status: 'allocated';
  evidenceId: string; lineId: string; countId: string; units: number;
  remainingLineUnits: number; remainingShortageUnits: number;
};

type Receipt = { saleId: string | null; result: string | null; auditReason: string | null };
type AllocationKeys = Readonly<{ saleId: string; lineId: string; countId: string; evidenceId: string }>;

function remainingUnits(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_QUANTITY;
}

export function resolutionAuditReason(result: Resolution): string {
  const serialized = JSON.stringify(result, Object.keys(result).sort());
  return 'deferred-composition:v1:' + createHash('sha256').update(serialized).digest('hex');
}

export function checkResolution(data: unknown, auditReason: string | null): Resolution {
  if (exact(data, ['status', 'reason']) && data.status === 'manual_review' &&
    reviewReasons.includes(data.reason as ReviewReason)) {
    const result = { status: data.status, reason: data.reason as ReviewReason } as const;
    if (auditReason === resolutionAuditReason(result)) return result;
  }

  if (exact(data, ['status', 'evidenceId', 'lineId', 'countId', 'units', 'remainingLineUnits', 'remainingShortageUnits']) &&
    data.status === 'allocated' && isUuid(data.evidenceId) && isUuid(data.lineId) && isUuid(data.countId) &&
    remainingUnits(data.remainingLineUnits) && remainingUnits(data.remainingShortageUnits)) {
    const measured = quantity({ units: data.units });
    if (measured && measured.units + Math.max(data.remainingLineUnits, data.remainingShortageUnits) <= MAX_QUANTITY) {
      const result = { status: data.status, evidenceId: data.evidenceId, lineId: data.lineId, countId: data.countId,
        units: measured.units, remainingLineUnits: data.remainingLineUnits, remainingShortageUnits: data.remainingShortageUnits } as const;
      if (auditReason === resolutionAuditReason(result)) return result;
    }
  }

  throw new CommandError('INTERNAL_ERROR');
}

export function readAllocationUsage(db: Database, context: CommandContext, target: AllocationKeys) {
  if (!db.inTransaction) throw new CommandError('INTERNAL_ERROR');
  // Check both sides. A one-sided join could silently skip a damaged command or its missing audit.
  // A malformed same-point receipt cannot be assigned to any count or line safely.
  const receipts = db.prepare<[{ tenantId: string; locationId: string; type: string }], Receipt>(`
    WITH receipt_ids AS (
      SELECT command_id FROM commands
      WHERE tenant_id=@tenantId AND location_id=@locationId AND type=@type AND outcome='applied'
      UNION
      SELECT command_id FROM command_audit
      WHERE tenant_id=@tenantId AND location_id=@locationId AND type=@type
    )
    SELECT a.object_id AS saleId, c.result_data AS result, a.reason AS auditReason
    FROM receipt_ids i
    LEFT JOIN command_audit a ON a.tenant_id=@tenantId AND a.location_id=@locationId
      AND a.type=@type AND a.command_id=i.command_id AND a.from_version=0 AND a.to_version=1
    LEFT JOIN commands c ON c.tenant_id=a.tenant_id AND c.location_id=a.location_id
      AND c.type=a.type AND c.command_id=a.command_id AND c.object_id=a.object_id AND c.actor_id=a.actor_id
      AND c.expected_version=a.from_version AND c.result_version=a.to_version AND c.occurred_at=a.occurred_at
      AND c.outcome='applied'
  `).iterate({ tenantId: context.tenantId, locationId: context.locationId, type: reconciliationType });

  let evidenceUsed = false, lineUnits = 0, shortageUnits = 0;
  for (const receipt of receipts) {
    if (!isUuid(receipt.saleId) || receipt.result === null) throw new CommandError('INTERNAL_ERROR');
    const result = checkResolution(JSON.parse(receipt.result), receipt.auditReason);
    if (result.status !== 'allocated') continue;
    if (result.evidenceId === target.evidenceId) {
      if (evidenceUsed) throw new CommandError('INTERNAL_ERROR');
      evidenceUsed = true;
    }
    if (receipt.saleId === target.saleId && result.lineId === target.lineId) lineUnits += result.units;
    if (result.countId === target.countId) shortageUnits += result.units;
    if (lineUnits > MAX_QUANTITY || shortageUnits > MAX_QUANTITY) throw new CommandError('INTERNAL_ERROR');
  }
  return { evidenceUsed, lineUnits, shortageUnits };
}
