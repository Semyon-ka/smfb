import type {Database} from 'better-sqlite3';
import {CommandError} from '../../platform/commands.js';
import type {CommandContext,CommandDefinition,Data,Snapshot} from '../../platform/commands.js';
import {readAccess,requirePermissions} from '../../access/policy.js';
import {readOrder} from '../store.js';
import {readyLinesMatchPricing} from '../ready-bouquets.js';
import {validRequirementsInput,validateRequirementsInput,pendingRequirementsChecks,requestedDeliveryWindow,
 requestedExactDeliveryTime,sameExactDeliveryTime} from './requirements.js';
import type {RequirementsInput} from './requirements.js';
import {deliveryAddressUnchangedSince,exactTimeUnchangedSince,hasKnownDeliveryAddress,readRequirementsRevision} from './requirements-input.js';
import {customerContact,readCustomer} from '../../customers/store.js';
import {readRecipientForCompleteness} from './recipient-store.js';
import {pendingInboxLineIds} from '../inbox-draft-line.js';
import {readOrderPricing,deliveryMatchesRecipient} from '../pricing/applications.js';
import {automaticDeliveryStillCurrent} from '../pricing/automatic-delivery.js';
import {isAgreedDelivery,isPickupDelivery} from '../pricing/receipts.js';
import {orderCompleteness} from './completeness.js';
import {readDeliveryInterval,resolveDeliveryInterval} from './delivery-interval.js';
function requirementsState(db:Database,ctx:CommandContext,id:string){
 const order=readOrder(db,ctx,id),saved=readRequirementsRevision(db,ctx,id);
 const current:Snapshot={version:order.version,data:{...order.data,requirements:saved?.input??null}};
 return {current,saved};
}
function requirementsStatus(db:Database,ctx:CommandContext,id:string,now:number,protectedContact:boolean){
 const {current,saved}=requirementsState(db,ctx,id),input=saved?.input??null;
 const errors=input?validateRequirementsInput(input):['requirements.channel','fulfilment.date','fulfilment.timeMode','payment.condition'];
 // The existing HTTP caller owns withSessionAccess's transaction. Do not cache this projection,
 // stitch separate browser GETs together, or use a historical command receipt as current state.
 const customerId=current.data.customerId as string|null;
 const customer=customerId===null?null:{named:!!(readCustomer(db,ctx,customerId).data.firstName as string).trim(),
  contactUsable:customerContact(db,ctx,customerId).usable===true};
 const {recipient,revision,phoneStatus}=readRecipientForCompleteness(db,ctx,id,now,protectedContact);
 const interval=resolveDeliveryInterval(db,ctx,id,current.data.stage,recipient?.input.fulfilment,requestedDeliveryWindow(input));
 const pricing=readOrderPricing(db,ctx,id);
 const applied=pricing.data.pricing as Data|null;
 const calculation=applied?.calculation as Data|undefined;
 const priceApplied=applied!==null&&!pendingInboxLineIds(db,ctx,id).length&&readyLinesMatchPricing(db,ctx,id,applied.items as Data[],(calculation?.snapshot as Data).lines as Data[]);
 const tariff=calculation?.deliveryTariff;
 const exactTime=isAgreedDelivery(tariff)?tariff.exactTime:undefined;
 const exactTimePriceVerified=priceApplied&&exactTime!==undefined&&saved!==null&&exactTime.recipientVersion===revision?.version&&
  hasKnownDeliveryAddress(recipient?.input)&&sameExactDeliveryTime(requestedExactDeliveryTime(input),exactTime)&&
  exactTimeUnchangedSince(db,ctx,id,exactTime,saved.version);
 const draftDeliveryAddressVerified=calculation===undefined||tariff===null||isPickupDelivery(tariff)||
  exactTime!==undefined||current.data.stage!=='draft'||deliveryAddressUnchangedSince(db,ctx,id,
   calculation.orderVersionAtCreation as number,current.version,recipient?.input);
 const canWrite=readAccess(db,ctx).permissions.includes('orders.write');
 const draftAutomaticQuoteVerified=calculation===undefined||current.data.stage!=='draft'||!canWrite||
  automaticDeliveryStillCurrent(db,ctx,id,calculation.id as string);
 const pending=input?pendingRequirementsChecks(input,interval!==null,exactTimePriceVerified):[];
 const completeness=orderCompleteness({orderVersion:current.version,stage:current.data.stage as string,
  customer,recipient,recipientPhoneStatus:phoneStatus,requirements:input,deliveryIntervalVerified:interval!==null,exactTimePriceVerified,priceApplied,
  priceDeliveryCompatible:calculation!==undefined&&deliveryMatchesRecipient(calculation,recipient?.input)&&
   (exactTime===undefined||exactTimePriceVerified)&&draftDeliveryAddressVerified&&draftAutomaticQuoteVerified});
 const canFinalize=completeness.checksComplete&&canWrite;
 return {current,errors,pending,interval,exactTimePriceVerified,completeness:{...completeness,canFinalize}};
}
export function readOrderCompleteness(db:Database,ctx:CommandContext,id:string,now:number,protectedContact:boolean){
 return requirementsStatus(db,ctx,id,now,protectedContact).completeness;
}
export function readOrderRequirements(db:Database,ctx:CommandContext,id:string,now = Date.now(),protectedContact = false):Snapshot{
 const {current,errors,pending,interval,exactTimePriceVerified,completeness}=requirementsStatus(db,ctx,id,now,protectedContact);
 return {version:current.version,data:{...current.data,errors,pendingChecks:pending,
  inputReady:current.data.stage==='draft'&&errors.length===0,
  blockReady:current.data.stage==='draft'&&errors.length===0&&pending.length===0,wholeOrderReady:completeness.canFinalize,
  completeness,...(exactTimePriceVerified?{exactTimePriceVerified:true}:{}),
  ...(interval?{deliveryInterval:readDeliveryInterval(db,ctx,interval)}:{})}};
}
const update:CommandDefinition=Object.freeze({type:'order.requirements.update',validate:validRequirementsInput,
 authorize(db,ctx,command){requirePermissions(db,ctx,['section.orders','orders.read','orders.write']);readOrder(db,ctx,command.objectId);return true;},
 read(db,ctx,command){return requirementsState(db,ctx,command.objectId).current;},
 apply(db,ctx,command,current){
  if(!current||current.data.stage!=='draft')throw new CommandError('VALIDATION_ERROR');
  // An older editor can save the other requirements without changing the saved photo decision.
  const savedPhoto=(current.data.requirements as RequirementsInput|null)?.photoReportRequested;
  const input=command.payload.photoReportRequested===undefined&&savedPhoto!==undefined?
   {...command.payload,photoReportRequested:savedPhoto}:command.payload;
  const changed=db.prepare(`UPDATE orders SET version=version+1 WHERE tenant_id=? AND location_id=? AND id=? AND version=? AND stage='draft'`)
   .run(ctx.tenantId,ctx.locationId,command.objectId,command.expectedVersion);
  if(changed.changes!==1)throw new CommandError('INTERNAL_ERROR');
  db.prepare(`INSERT INTO order_requirements_revisions(tenant_id,location_id,order_id,version,command_id,actor_id,occurred_at,input)
   VALUES(?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,command.objectId,command.expectedVersion+1,command.commandId,ctx.actorId,new Date().toISOString(),JSON.stringify(input));
 },
 project(db,ctx,command,data){readOrder(db,ctx,command.objectId);return data;},
});
export const requirementsCommands:Readonly<Record<string,CommandDefinition>>=Object.freeze({'order.requirements.update':update});
