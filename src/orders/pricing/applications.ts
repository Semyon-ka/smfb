import type {Database} from 'better-sqlite3';
import {CommandError} from '../../platform/commands.js';
import type {CommandContext,CommandDefinition,Data,Snapshot} from '../../platform/commands.js';
import {exact,isUuid,textField} from '../../customers/schema.js';
import {readOrder} from '../store.js';
import {containsDiscardedInboxLine} from '../inbox-draft-line.js';
import {readyLinesMatchPricing} from '../ready-bouquets.js';
import {allowsKnownDeliveryPrice,manualPriceCalculationCommand,readPriceCalculationReceipt,isPickupDelivery} from './receipts.js';
import {readOrderPricingPolicy,requireManualPriceRight} from './policy.js';
import {readOrderRecipient} from '../validation/recipient-store.js';
import type {RecipientInput} from '../validation/recipient.js';
import {automaticDeliveryStillCurrent} from './automatic-delivery.js';

// A historical quote is never silently converted when the current fulfilment changes.
export function deliveryMatchesRecipient(calculation:Data,recipient:RecipientInput|undefined):boolean{
 return isPickupDelivery(calculation.deliveryTariff)===(recipient?.fulfilment==='pickup')&&
  (calculation.deliveryTariff===null||allowsKnownDeliveryPrice(recipient));
}

function validItems(value:unknown):boolean{
 return Array.isArray(value)&&value.length>0&&value.every(item=>exact(item,['lineId','kind','title','description'])&&
  isUuid(item.lineId)&&(item.kind==='bouquet'||item.kind==='composition')&&textField(item.title,200,true)&&
  typeof item.description==='string'&&item.description.length<=4000&&item.description.trim().length>0&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(item.description))&&
  new Set(value.map(item=>(item as {lineId:string}).lineId)).size===value.length;
}
function matches(items:unknown,calculation:Data):boolean{
 const snapshot=calculation.snapshot as Data,lines=snapshot.lines as readonly Data[];
 return validItems(items)&&Array.isArray(lines)&&(items as Data[]).length===lines.length&&
  (items as Data[]).every((item,i)=>item.lineId===lines[i]!.lineId);
}
type Row={version:number;calculation_id:string;items:string;actor_id:string;command_id:string;occurred_at:string};
function state(db:Database,ctx:CommandContext,id:string):Snapshot{
 const order=readOrder(db,ctx,id),row=db.prepare<[string,string,string],Row>(`SELECT version,calculation_id,items,actor_id,command_id,occurred_at
  FROM order_price_applications WHERE tenant_id=? AND location_id=? AND order_id=? ORDER BY version DESC LIMIT 1`).get(ctx.tenantId,ctx.locationId,id);
 if(!row)return {version:order.version,data:{...order.data,pricing:null}};
 const calculation=readPriceCalculationReceipt(db,ctx,row.calculation_id).data;let items:unknown;
 try{items=JSON.parse(row.items);}catch{throw new CommandError('INTERNAL_ERROR');}
 if(calculation.orderId!==id||!matches(items,calculation)||row.version>order.version||
  row.version!==Number(calculation.orderVersionAtCreation)+1)throw new CommandError('INTERNAL_ERROR');
 return {version:order.version,data:{...order.data,pricing:{appliedVersion:row.version,calculationId:row.calculation_id,
  items:items as Data[],calculation,actorId:row.actor_id,commandId:row.command_id,occurredAt:row.occurred_at}}};
}
// The current root version and historical appliedVersion are intentionally distinct.
// Reads do not reprice from current settings or treat the latest calculation as applied.
export function readOrderPricing(db:Database,ctx:CommandContext,id:string):Snapshot{return state(db,ctx,id);}
const apply:CommandDefinition=Object.freeze({type:'order.pricing.apply',
 validate:payload=>exact(payload,['calculationId','items','confirmPrice'])&&isUuid(payload.calculationId)&&payload.confirmPrice===true&&validItems(payload.items),
 authorize(db,ctx,command){requireManualPriceRight(db,ctx);readOrder(db,ctx,command.objectId);return true;},
 read(db,ctx,command){return state(db,ctx,command.objectId);},
 apply(db,ctx,command,current){
  // Only new application checks freshness. A successful retry remains a historical receipt,
  // even after another root revision, settings replacement or cancellation.
  if(!current||current.data.stage!=='draft')throw new CommandError('VALIDATION_ERROR');
  const calculation=readPriceCalculationReceipt(db,ctx,command.payload.calculationId as string).data;
  const policy=readOrderPricingPolicy(db,ctx),snapshot=calculation.snapshot as Data;
  const recipient=readOrderRecipient(db,ctx,command.objectId).data.recipient as {input:RecipientInput}|null;
  if(!deliveryMatchesRecipient(calculation,recipient?.input))throw new CommandError('VALIDATION_ERROR');
  if(calculation.orderId!==command.objectId||calculation.orderVersionAtCreation!==current.version||!matches(command.payload.items,calculation)||
   !policy||policy.settingsDocumentId!==calculation.settingsDocumentId||policy.settingsVersion!==snapshot.settingsVersion||
   !automaticDeliveryStillCurrent(db,ctx,command.objectId,command.payload.calculationId as string))throw new CommandError('VALIDATION_ERROR');
  const items=command.payload.items as Data[];
  if(containsDiscardedInboxLine(db,ctx,command.objectId,items)||!readyLinesMatchPricing(db,ctx,command.objectId,items,snapshot.lines as Data[]))
   throw new CommandError('VALIDATION_ERROR');
  const changed=db.prepare(`UPDATE orders SET version=version+1 WHERE tenant_id=? AND location_id=? AND id=? AND version=? AND stage='draft'`)
   .run(ctx.tenantId,ctx.locationId,command.objectId,command.expectedVersion);
  if(changed.changes!==1)throw new CommandError('INTERNAL_ERROR');
  db.prepare(`INSERT INTO order_price_applications(tenant_id,location_id,order_id,version,calculation_id,items,actor_id,command_id,occurred_at)
   VALUES(?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,command.objectId,current.version+1,command.payload.calculationId,
    JSON.stringify(command.payload.items),ctx.actorId,command.commandId,new Date().toISOString());
 },
 project(db,ctx,command,data){readOrder(db,ctx,command.objectId);return data;},
});
// Explicit applications append draft revisions; agreed orders retain their immutable price.
export const pricingCommands:Readonly<Record<string,CommandDefinition>>=Object.freeze({
 'order.pricing.calculate':manualPriceCalculationCommand,'order.pricing.apply':apply,
});
