import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../../access/policy.js';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition, Data } from '../../platform/commands.js';
import { readCountShortage } from '../../stock/reconciliation/count-shortage.js';
import { requireWarehouseDetails } from '../../stock/requests/visibility-policy.js';
import { exact, isUuid, quantity, timestamp } from '../../stock/schema.js';
import { checkResolution, readAllocationUsage, reconciliationType, resolutionAuditReason } from './receipts.js';
import type { Resolution, ReviewReason } from './receipts.js';

type Point = Pick<CommandContext, 'tenantId' | 'locationId'>;
type Sale = Point & Readonly<{
  id: string;
  soldAt: string;
  stockAccounting: 'unknown';
  lines: readonly Readonly<{ id: string; productId: string; units: number }>[] | null;
}>;

type Intent = Readonly<{ lineId: string; countId: string | null; evidenceId: string | null; units: number }>;
type Evidence = Point & Readonly<{ id: string }> & ({ status: 'ambiguous' } | Readonly<{
  status: 'verified'; saleId: string; lineId: string; countId: string; units: number;
}>);

export type DeferredCompositionRepository = Readonly<{
  // Resolve only sales the actor may reconcile. Resolved composition lines have immutable IDs and units.
  sale(db: Database, context: CommandContext, saleId: string): Sale | undefined;
  // Read authoritative evidence linked to the exact sale line, count and quantity.
  // Conflicting evidence returns ambiguous. A caller-supplied ID or chronological match is insufficient.
  evidence(db: Database, context: CommandContext, evidenceId: string): Evidence | undefined;
}>;

const permissions = ['section.orders', 'orders.read', 'orders.write', 'section.stock', 'stock.read', 'stock.correct'] as const;

function validIntent(payload: Data): payload is Intent {
  return exact(payload, ['lineId', 'countId', 'evidenceId', 'units']) &&
    isUuid(payload.lineId) && (payload.countId === null || isUuid(payload.countId)) &&
    (payload.evidenceId === null || (isUuid(payload.evidenceId) && payload.countId !== null)) &&
    quantity({ units: payload.units }) !== null;
}

function samePoint(context: CommandContext, value: Point): boolean {
  return value.tenantId === context.tenantId && value.locationId === context.locationId;
}

function eligibleSale(repository: DeferredCompositionRepository, db: Database, context: CommandContext, saleId: string) {
  const sale = repository.sale(db, context, saleId);
  if (!sale || sale.id !== saleId || !samePoint(context, sale) || sale.stockAccounting !== 'unknown') {
    throw new CommandError('FORBIDDEN');
  }
  return sale;
}

const review = (reason: ReviewReason): Resolution => ({ status: 'manual_review', reason });

function resolve(db: Database, context: CommandContext, repository: DeferredCompositionRepository,
  sale: Sale, { lineId, countId, evidenceId, units }: Intent): Resolution {
  if (!sale.lines) return review('unknown_composition');
  const line = sale.lines.find(item => item.id === lineId);
  if (!line || !quantity({ units: line.units })) return review('inapplicable');
  if (countId === null || evidenceId === null) return review('evidence_required');

  const evidence = repository.evidence(db, context, evidenceId);
  if (!evidence || evidence.id !== evidenceId || !samePoint(context, evidence)) return review('evidence_required');
  if (evidence.status === 'ambiguous') return review('ambiguous_evidence');
  if (evidence.saleId !== sale.id ||
    evidence.lineId !== lineId || evidence.countId !== countId || evidence.units !== units) {
    return review('inapplicable');
  }

  const shortage = readCountShortage(db, context, countId);
  // Time rules out a count before the sale. Attribution still requires the explicit evidence above.
  if (!shortage || shortage.productId !== line.productId ||
    !timestamp(sale.soldAt) || sale.soldAt >= shortage.occurredAt) return review('inapplicable');

  const usage = readAllocationUsage(db, context, { saleId: sale.id, lineId, countId, evidenceId });
  if (usage.lineUnits > line.units || usage.shortageUnits > shortage.units) throw new CommandError('INTERNAL_ERROR');
  if (usage.evidenceUsed) return review('evidence_already_used');
  const remainingShortageUnits = shortage.units - usage.shortageUnits - units;
  if (remainingShortageUnits < 0) return review('shortage_exceeded');
  const remainingLineUnits = line.units - usage.lineUnits - units;
  if (remainingLineUnits < 0) return review('line_exceeded');

  return { status: 'allocated', evidenceId, lineId, countId, units, remainingLineUnits, remainingShortageUnits };
}

// Internal command. Each command ID appends one immutable resolution. The system command receipt
// handles replay and payload conflicts. Attributions do not append stock movements.
export function deferredCompositionReconciliation(repository: DeferredCompositionRepository): CommandDefinition {
  // This map only passes the result between synchronous writer hooks for the same frozen payload.
  // Committed commands and their audit records are the source for every later read.
  const pending = new WeakMap<Data, Resolution>();
  return {
    type: reconciliationType,
    validate: validIntent,
    authorize(db, context, command) {
      requirePermissions(db, context, permissions);
      requireWarehouseDetails(db, context);
      eligibleSale(repository, db, context, command.objectId);
      if (command.expectedVersion !== 0) throw new CommandError('VALIDATION_ERROR');
      return true;
    },
    read(_db, _context, { payload }) {
      const result = pending.get(payload);
      return result ? { version: 1, data: result } : null;
    },
    apply(db, context, command) {
      const sale = eligibleSale(repository, db, context, command.objectId);
      pending.set(command.payload, resolve(db, context, repository, sale, command.payload as Intent));
    },
    project(db, context, command, data) {
      if (pending.has(command.payload)) return data;
      const audit = db.prepare<[string, string, string, string, string], { reason: string | null }>(`
        SELECT reason FROM command_audit WHERE tenant_id=? AND location_id=? AND command_id=?
          AND actor_id=? AND object_id=? AND type='sale.deferredcomposition.reconcile' AND from_version=0 AND to_version=1
      `).get(context.tenantId, context.locationId, command.commandId, context.actorId, command.objectId);
      return checkResolution(data, audit?.reason ?? null);
    },
    auditReason(payload) {
      const result = pending.get(payload);
      if (!result) throw new CommandError('INTERNAL_ERROR');
      pending.delete(payload);
      return resolutionAuditReason(result);
    },
  };
}
