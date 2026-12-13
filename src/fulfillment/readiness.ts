import {createHash} from 'node:crypto';
import type {Database} from 'better-sqlite3';
import {requirePermissions} from '../access/policy.js';
import {exact, textField} from '../customers/schema.js';
import {readOrderChanges} from '../orders/confirmed-edits.js';
import {readOrderPricing} from '../orders/pricing/applications.js';
import type {PriceSnapshot} from '../orders/pricing/calculate.js';
import {readRequirementsRevision} from '../orders/validation/requirements-input.js';
import {CommandError} from '../platform/commands.js';
import type {CommandContext, CommandDefinition, Data, Snapshot} from '../platform/commands.js';
import {readFulfillment} from './store.js';

const readRights = ['section.orders','orders.read','section.stock','stock.read','bouquets.read'] as const;
const writeRights = ['orders.write','bouquets.assemble'] as const;
const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };
type Action = 'confirm' | 'reopen';
type Event = {version: number; action: Action; order_version: number; fulfillment_version: number;
  basis_token: string; photo_confirmed: 0 | 1; actor_id: string; occurred_at: string; reason: string | null};
type Unit = {lineId: string; unitNumber: string; bouquetId: string; placementVersion: number; compositionVersion: number};

function latest(db: Database, ctx: CommandContext, id: string): Event | undefined {
  return db.prepare<[string,string,string], Event>(`SELECT version,action,order_version,fulfillment_version,basis_token,
    photo_confirmed,actor_id,occurred_at,reason FROM fulfillment_readiness_events
    WHERE tenant_id=? AND location_id=? AND order_id=? ORDER BY version DESC LIMIT 1`).get(ctx.tenantId,ctx.locationId,id);
}

function boundUnits(db: Database, ctx: CommandContext, id: string): Unit[] {
  return db.prepare<[string,string,string], Unit>(`SELECT u.line_id lineId,u.unit_number unitNumber,u.bouquet_id bouquetId,
      p.version placementVersion,coalesce((SELECT max(r.version) FROM bouquet_revisions r
        WHERE r.tenant_id=u.tenant_id AND r.bouquet_id=u.bouquet_id),a.version) compositionVersion
    FROM bouquet_active_order_binding u
    JOIN bouquet_current_placement p ON p.tenant_id=u.tenant_id AND p.bouquet_id=u.bouquet_id AND p.location_id=u.location_id
    JOIN bouquet_assemblies a ON a.tenant_id=u.tenant_id AND a.id=u.bouquet_id
    WHERE u.tenant_id=? AND u.location_id=? AND u.order_id=? AND p.customer_issue_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM bouquet_disassemblies d WHERE d.tenant_id=u.tenant_id AND d.bouquet_id=u.bouquet_id)
      AND EXISTS(SELECT 1 FROM bouquet_active_components c WHERE c.tenant_id=u.tenant_id AND c.bouquet_id=u.bouquet_id)
    ORDER BY u.line_id,u.unit_number,u.bouquet_id`).all(ctx.tenantId,ctx.locationId,id);
}

function liveReadiness(db: Database, ctx: CommandContext, id: string, execution: Snapshot, event: Event | undefined) {
  if (execution.data.orderStage!=='agreed') return invalid();
  const requirements = readRequirementsRevision(db,ctx,id);
  const pricing = readOrderPricing(db,ctx,id).data.pricing as Data | null;
  if (!requirements || !pricing) throw new CommandError('INTERNAL_ERROR');
  const price = (pricing.calculation as Data).snapshot as unknown as PriceSnapshot;
  const changes = readOrderChanges(db,ctx,id,false);
  const pendingChangeVersion = changes.data.pendingVersion as number | null;
  const units = boundUnits(db,ctx,id);
  const priced = new Map(price.lines.map(line=>[line.lineId,BigInt(line.quantity)]));
  const byLine = new Map<string, Set<string>>();
  const uniqueBouquets = new Set<string>();
  let validBindings = true;
  for (const unit of units) {
    const required = priced.get(unit.lineId);
    if (required===undefined || BigInt(unit.unitNumber)>required) { validBindings=false; continue; }
    const seen = byLine.get(unit.lineId) ?? new Set<string>();
    if (seen.has(unit.unitNumber) || uniqueBouquets.has(unit.bouquetId)) validBindings=false;
    seen.add(unit.unitNumber);
    byLine.set(unit.lineId,seen);
    uniqueBouquets.add(unit.bouquetId);
  }
  const lines = price.lines.map(({lineId,quantity})=>({lineId,requiredUnits:quantity,readyUnits:String(byLine.get(lineId)?.size ?? 0)}));
  const photoReportRequested = requirements.input.photoReportRequested===true;
  const orderVersion = execution.data.orderVersion as number, fulfillmentVersion = execution.version;
  const basis = JSON.stringify({tenantId:ctx.tenantId,locationId:ctx.locationId,orderId:id,orderVersion,fulfillmentVersion,
    requirementsVersion:requirements.version,pricingVersion:pricing.appliedVersion,calculationId:pricing.calculationId,
    orderChangeVersion:changes.version,pendingChangeVersion,photoReportRequested,lines,units});
  const basisToken = createHash('sha256').update('smfb-fulfillment-readiness-v1\0').update(basis).digest('hex');
  const eligible = execution.data.stage==='executing' && pendingChangeVersion===null && validBindings &&
    lines.length>0 && lines.every(line=>line.readyUnits===line.requiredUnits);
  const ready = eligible && event?.action==='confirm' && event.basis_token===basisToken;
  return {ready,eligible,basis,orderVersion,fulfillmentVersion,basisToken,photoReportRequested,pendingChangeVersion,lines};
}

function photoConfirmation(event?: Event) {
  return event?.photo_confirmed===1 ? {actorId:event.actor_id,occurredAt:event.occurred_at} : null;
}

export function readFulfillmentReadiness(db: Database, ctx: CommandContext, id: string): Snapshot {
  const access = requirePermissions(db,ctx,readRights);
  const execution = readFulfillment(db,ctx,id), event = latest(db,ctx,id);
  const {ready,eligible,basis:_,...view} = liveReadiness(db,ctx,id,execution,event);
  const mayWrite = execution.data.executorId===ctx.actorId && writeRights.every(right=>access.permissions.includes(right));
  return {version:event?.version ?? 0,data:{...view,stage:ready?'ready':'in_work',
    canConfirm:mayWrite && eligible && !ready,canReopen:mayWrite && ready,photoConfirmation:ready?photoConfirmation(event):null}};
}

function readinessCommand(action: Action): CommandDefinition {
  const field = action==='confirm' ? 'confirmPhotoSent' : 'reason';
  return Object.freeze({
    type:`fulfillment.readiness.${action}`,
    validate:payload=>exact(payload,['orderVersion','fulfillmentVersion','basisToken',field]) &&
      [payload.orderVersion,payload.fulfillmentVersion].every(version=>Number.isSafeInteger(version) && Number(version)>0) &&
      typeof payload.basisToken==='string' && /^[a-f0-9]{64}$/.test(payload.basisToken) &&
      (action==='confirm' ? typeof payload.confirmPhotoSent==='boolean' : textField(payload.reason,200)),
    authorize(db,ctx,cmd) {
      requirePermissions(db,ctx,[...readRights,...writeRights]);
      const current = readFulfillment(db,ctx,cmd.objectId);
      if (current.data.executorId!==ctx.actorId) throw new CommandError('FORBIDDEN');
      return current.data.orderStage==='agreed' && current.data.stage==='executing';
    },
    read(db,ctx,cmd) {
      const event = latest(db,ctx,cmd.objectId);
      return event ? {version:event.version,data:{stage:event.action==='confirm'?'ready':'in_work',action:event.action,
        orderVersion:event.order_version,fulfillmentVersion:event.fulfillment_version,basisToken:event.basis_token,
        photoConfirmation:photoConfirmation(event),reason:event.reason}} : null;
    },
    apply(db,ctx,cmd) {
      const execution = readFulfillment(db,ctx,cmd.objectId), event = latest(db,ctx,cmd.objectId);
      const live = liveReadiness(db,ctx,cmd.objectId,execution,event);
      if (cmd.payload.orderVersion!==live.orderVersion || cmd.payload.fulfillmentVersion!==live.fulfillmentVersion ||
          cmd.payload.basisToken!==live.basisToken || !Number.isSafeInteger(cmd.expectedVersion+1)) return invalid();
      if (action==='confirm' ? (!live.eligible || live.ready || cmd.payload.confirmPhotoSent!==live.photoReportRequested) : !live.ready) return invalid();
      db.prepare(`INSERT INTO fulfillment_readiness_events(tenant_id,location_id,order_id,version,action,order_version,
        fulfillment_version,basis_token,basis,photo_confirmed,reason,actor_id,command_id,occurred_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,cmd.objectId,cmd.expectedVersion+1,
        action,live.orderVersion,live.fulfillmentVersion,live.basisToken,live.basis,
        Number(cmd.payload.confirmPhotoSent===true),cmd.payload.reason ?? null,ctx.actorId,cmd.commandId,new Date().toISOString());
    },
    project(_db,_ctx,_cmd,data) { return data; },
    auditReason:payload=>typeof payload.reason==='string' ? payload.reason : null,
  } satisfies CommandDefinition);
}

export const readinessCommands: Readonly<Record<string, CommandDefinition>> = Object.freeze({
  'fulfillment.readiness.confirm':readinessCommand('confirm'),
  'fulfillment.readiness.reopen':readinessCommand('reopen'),
});
