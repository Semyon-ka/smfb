import type {Database} from 'better-sqlite3';
import {requirePermissions,requireTransaction} from '../access/policy.js';
import {CommandError} from '../platform/commands.js';
import type {CommandContext,CommandDefinition,Data,Snapshot} from '../platform/commands.js';
import {exact,isUuid,textField} from '../customers/schema.js';
import {readOrder} from '../orders/store.js';
import {readOrderPaymentBalance,readOrderPaymentBasis} from '../money/order-payment.js';

const invalid=():never=>{throw new CommandError('VALIDATION_ERROR');};
type EventRow={version:number;order_version:number;action:string;old_stage:string;stage:string;
 old_executor_id:string|null;executor_id:string|null;admission:string;comment:string;actor_id:string;command_id:string;occurred_at:string};
const columns='version,order_version,action,old_stage,stage,old_executor_id,executor_id,admission,comment,actor_id,command_id,occurred_at';
function latest(db:Database,ctx:CommandContext,id:string):EventRow|undefined{
 return db.prepare<[string,string,string],EventRow>(`SELECT ${columns} FROM fulfillment_events
  WHERE tenant_id=? AND location_id=? AND order_id=? ORDER BY version DESC LIMIT 1`).get(ctx.tenantId,ctx.locationId,id);
}
function admission(row:EventRow):Data{
 try{const value:unknown=JSON.parse(row.admission);if(value&&typeof value==='object'&&!Array.isArray(value))return value as Data;}catch{/* fixed error below */}
 throw new CommandError('INTERNAL_ERROR');
}
function coverage(db:Database,ctx:CommandContext,id:string,keepPendingAdmission=false):Data{
 const {calculationId,pricingVersion,due:effective,frozenDue,firstDeliveryResolution}=readOrderPaymentBasis(db,ctx,id);
 // Keep the basis of an assembly that started with unknown delivery. A later reprice uses the live amount.
 const due=keepPendingAdmission&&firstDeliveryResolution?frozenDue:effective;
 const required=due.goods+(due.delivery??0n);
 const {ledger,net,amounts}=readOrderPaymentBalance(db,ctx,id);
 const covered=amounts.hasAllocations
  ? (amounts.legacy>0n&&amounts.legacy>=required)||
    (amounts.goods>=due.goods&&(due.delivery===null||amounts.delivery>=due.delivery))
  : ledger!==null&&net>=required;
 return {calculationId,pricingVersion,deliveryPending:due.delivery===null,requiredMinor:String(required),
  ledgerVersion:ledger?.version??null,netMinor:ledger?String(net):null,covered};
}
export function readyBouquetPaymentWait(db:Database,ctx:CommandContext,id:string,now:number):number|null{
 const order=readOrder(db,ctx,id);
 if(order.data.stage!=='agreed')return null;
 const finalization=db.prepare<[string,string,string],{occurred_at:string}>(`SELECT f.occurred_at
  FROM order_finalizations f JOIN order_requirements_revisions r
   ON r.tenant_id=f.tenant_id AND r.location_id=f.location_id AND r.order_id=f.order_id AND r.version=f.requirements_version
  WHERE f.tenant_id=? AND f.location_id=? AND f.order_id=? AND json_extract(r.input,'$.paymentCondition')='prepayment'
   AND EXISTS(SELECT 1 FROM order_active_ready_bouquets b
    WHERE b.tenant_id=f.tenant_id AND b.location_id=f.location_id AND b.order_id=f.order_id)`)
  .get(ctx.tenantId,ctx.locationId,id);
 if(!finalization)return null;
 const elapsed=now-Date.parse(finalization.occurred_at);
 if(!Number.isSafeInteger(elapsed)||elapsed<0)return null;
 const event=latest(db,ctx,id);
 if(event&&admission(event).basis==='unpaid')return null;
 const {due}=readOrderPaymentBasis(db,ctx,id);
 if(due.goods+(due.delivery??0n)===0n)return null;
 return readOrderPaymentBalance(db,ctx,id).receivedMinor==='0'?Math.max(0,60*60*1000-elapsed):null;
}
export function readFulfillment(db:Database,ctx:CommandContext,id:string):Snapshot{
 if(!isUuid(id))invalid();
 const order=readOrder(db,ctx,id),row=latest(db,ctx,id);
 return {version:row?.version??0,data:{id,orderVersion:order.version,orderStage:order.data.stage!,createdBy:order.data.createdBy!,
  communicationOwnerId:order.data.createdBy!,actualAssemblerId:null,
  stage:order.data.stage==='cancelled'?'cancelled':row?.stage??order.data.stage!,executorId:row?.executor_id??null,
  admission:row?admission(row):null,lastAction:row?.action??null,lastActorId:row?.actor_id??null,updatedAt:row?.occurred_at??null}};
}
// GET reads physical authors separately from the frozen execution command receipt.
export function readFulfillmentView(db: Database, ctx: CommandContext, id: string): Snapshot {
 const current = readFulfillment(db, ctx, id);
 const actualAssemblerIds = db.prepare<{tenantId: string; locationId: string; orderId: string}, {actor_id: string}>(`
  SELECT actor_id FROM bouquet_order_units
  WHERE tenant_id=@tenantId AND location_id=@locationId AND order_id=@orderId
  UNION
  SELECT a.actor_id FROM order_active_ready_bouquets r
  JOIN bouquet_assemblies a ON a.tenant_id=r.tenant_id AND a.id=r.bouquet_id
  WHERE r.tenant_id=@tenantId AND r.location_id=@locationId AND r.order_id=@orderId
  ORDER BY actor_id`)
  .all({tenantId: ctx.tenantId, locationId: ctx.locationId, orderId: id}).map(row => row.actor_id);
 return {version: current.version, data: {...current.data, actualAssemblerIds,
  actualAssemblerId: actualAssemblerIds.length === 1 ? actualAssemblerIds[0]! : null}};
}
export function readFulfillmentHistory(db:Database,ctx:CommandContext,id:string,afterVersion=0):Data{
 readFulfillment(db,ctx,id);
 if(!Number.isSafeInteger(afterVersion)||afterVersion<0)invalid();
 const rows=db.prepare<[string,string,string,number],EventRow>(`SELECT ${columns} FROM fulfillment_events
  WHERE tenant_id=? AND location_id=? AND order_id=? AND version>? ORDER BY version LIMIT 101`).all(ctx.tenantId,ctx.locationId,id,afterVersion);
 return {events:rows.slice(0,100).map(row=>({version:row.version,orderVersion:row.order_version,action:row.action,
  oldStage:row.old_stage,stage:row.stage,oldExecutorId:row.old_executor_id,executorId:row.executor_id,
  admission:admission(row),comment:row.comment,actorId:row.actor_id,commandId:row.command_id,occurredAt:row.occurred_at})),hasMore:rows.length>100};
}
function eligible(db:Database,ctx:CommandContext,id:string,approval:Data,stage:Data[string],requireConfirmedPayment=false):void{
 const live=coverage(db,ctx,id,stage==='executing'&&approval.basis==='delivery_pending');
 if((requireConfirmedPayment||approval.basis!=='unpaid')&&live.covered!==true)invalid();
 if(live.deliveryPending===true&&approval.confirmDeliveryPending!==true)invalid();
}
// Consumer must call inside its own consumption transaction, with live session context.
// A browser's paid/executor snapshot or historical command receipt is never admission.
export function requireFulfillmentExecution(db:Database,ctx:CommandContext,id:string,orderVersion:number,fulfillmentVersion:number):Snapshot{
 requireTransaction(db);requirePermissions(db,ctx,['section.orders','orders.read','orders.write','bouquets.assemble']);
 const current=readFulfillment(db,ctx,id);
 if(current.data.orderStage!=='agreed'||current.data.orderVersion!==orderVersion||current.version!==fulfillmentVersion||
  current.data.stage!=='executing'||current.data.executorId!==ctx.actorId||!current.data.admission)invalid();
 // A historical unpaid admission may preserve execution, but it cannot authorize new consumption.
 eligible(db,ctx,id,current.data.admission as Data,'executing',true);return current;
}
function definition(action:'admit'|'admit_unpaid'|'take'|'continue'):CommandDefinition{
 const type='fulfillment.'+(action==='admit_unpaid'?'admit.unpaid':action);
 return {type,
  validate:payload=>{
   const keys=action==='admit'?['orderVersion','confirmDeliveryPending']:action==='admit_unpaid'?
    ['orderVersion','confirmUnpaid','confirmDeliveryPending','comment']:action==='continue'?['orderVersion','comment']:['orderVersion'];
   return exact(payload,keys)&&Number.isSafeInteger(payload.orderVersion)&&Number(payload.orderVersion)>=2&&
    (action!=='admit'||typeof payload.confirmDeliveryPending==='boolean')&&
    (action!=='admit_unpaid'||payload.confirmUnpaid===true&&typeof payload.confirmDeliveryPending==='boolean'&&textField(payload.comment,900,true))&&
    (action!=='continue'||textField(payload.comment,900,true));
  },
  authorize(db,ctx,cmd){
   requirePermissions(db,ctx,['section.orders','orders.read','orders.write',...(action==='take'||action==='continue'?['bouquets.assemble' as const]:[])]);
   // Live cancellation and scope deny even historical replay; version freshness is checked on new effects.
   if(readOrder(db,ctx,cmd.objectId).data.stage!=='agreed')invalid();return true;
  },
  read(db,ctx,cmd){const value=readFulfillment(db,ctx,cmd.objectId);return value.version?value:null;},
  apply(db,ctx,cmd,current){
   const order=readOrder(db,ctx,cmd.objectId);
   if(order.version!==cmd.payload.orderVersion)invalid();
   const previous=current?.data,oldStage=previous?.stage??'agreed',oldExecutor=previous?.executorId??null;
   let stage=oldStage,executor=oldExecutor,approval=previous?.admission as Data|undefined;
   if(action==='admit'||action==='admit_unpaid'){
    // A new explicit exception may also resolve a later refund without silently rolling back execution.
    if(action==='admit'&&current||action==='admit_unpaid'&&approval?.basis==='unpaid')invalid();
    const live=coverage(db,ctx,cmd.objectId),now=new Date().toISOString();
    if(action==='admit'&&live.covered!==true||live.deliveryPending===true&&cmd.payload.confirmDeliveryPending!==true)invalid();
    approval={...live,basis:action==='admit_unpaid'?'unpaid':live.deliveryPending===true?'delivery_pending':'paid',
     confirmUnpaid:action==='admit_unpaid',confirmDeliveryPending:cmd.payload.confirmDeliveryPending!,actorId:ctx.actorId,occurredAt:now};
    if(!current)stage='ready_for_assembly';
   }else{
    if(!current||!approval)return invalid();eligible(db,ctx,cmd.objectId,approval,oldStage);
    if(action==='take'&&(oldStage!=='ready_for_assembly'||oldExecutor!==null)||
      action==='continue'&&(oldStage!=='executing'||oldExecutor===null||oldExecutor===ctx.actorId))invalid();
    stage='executing';executor=ctx.actorId;
   }
   db.prepare(`INSERT INTO fulfillment_events(tenant_id,location_id,order_id,version,order_version,action,old_stage,stage,
    old_executor_id,executor_id,admission,comment,actor_id,command_id,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
     ctx.tenantId,ctx.locationId,cmd.objectId,cmd.expectedVersion+1,order.version,action,oldStage,stage,
     oldExecutor,executor,JSON.stringify(approval),cmd.payload.comment??'',ctx.actorId,cmd.commandId,new Date().toISOString());
  },
  project(db,ctx,cmd,data){
   const order=readOrder(db,ctx,cmd.objectId);
   return {...data,communicationOwnerId:order.data.createdBy!};
  },
  auditReason:payload=>typeof payload.comment==='string'?payload.comment:null,
 };
}
export const fulfillmentCommands:Readonly<Record<string,CommandDefinition>>=Object.freeze(Object.fromEntries(
 (['admit','admit_unpaid','take','continue'] as const).map(action=>{const value=definition(action);return[value.type,Object.freeze(value)];})));
