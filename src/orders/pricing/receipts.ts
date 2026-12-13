import type {Database} from 'better-sqlite3';
import {isDeepStrictEqual} from 'node:util';
import {CommandError} from '../../platform/commands.js';
import type {CommandContext,CommandDefinition,Data,Snapshot} from '../../platform/commands.js';
import {requireObject,requirePermissions} from '../../access/policy.js';
import {exact,isUuid} from '../../customers/schema.js';
import {readOrder} from '../store.js';
import {calculateOrderPrice} from './calculate.js';
import {readOrderDeliveryRuleSettings,readOrderPricingPolicy,requireManualPriceRight} from './policy.js';
import type {OrderPricingPolicy} from './policy.js';
import {chooseDeliveryTariff} from './delivery-quote.js';
import type {DeliveryQuoteContext} from './delivery-quote.js';
import {readOrderRecipient,readRecipientForCompleteness} from '../validation/recipient-store.js';
import {validRecipientInput} from '../validation/recipient.js';
import type {RecipientInput} from '../validation/recipient.js';
import {requestedExactDeliveryTime,sameExactDeliveryTime,validExactDeliveryAgreement,validExactDeliveryTime} from '../validation/requirements.js';
import type {ExactDeliveryAgreement,ExactDeliveryTime} from '../validation/requirements.js';
import {hasKnownDeliveryAddress,readRequirementsRevision} from '../validation/requirements-input.js';
import {parseMinorUnits} from '../../contracts/values.mjs';
import {readStaffDeliveryQuote,saveAutomaticDeliveryProof} from './automatic-delivery.js';

// Registered unchanged by migration21. No implicit schema creation at request time.
// This is an immutable calculation receipt, NOT an applied/current order price or order editor.
// Multiple independent receipts may reference an order; there is no "latest = current" rule.
export const pricingCalculationSchema=`CREATE TABLE order_price_calculations (
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,id TEXT NOT NULL,
 order_id TEXT NOT NULL,order_version INTEGER NOT NULL CHECK(order_version BETWEEN 1 AND 9007199254740991),
 version INTEGER NOT NULL CHECK(version=1),settings_document_id TEXT NOT NULL,
 settings_version INTEGER NOT NULL CHECK(settings_version BETWEEN 1 AND 9007199254740991),
 calculation_input TEXT NOT NULL CHECK(json_valid(calculation_input) AND json_type(calculation_input)='object'),
 delivery_tariff TEXT CHECK(delivery_tariff IS NULL OR (json_valid(delivery_tariff) AND json_type(delivery_tariff)='object')),
 snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
 actor_id TEXT NOT NULL,command_id TEXT NOT NULL,occurred_at TEXT NOT NULL,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,location_id,id),UNIQUE(tenant_id,command_id),
 FOREIGN KEY(tenant_id,location_id,order_id) REFERENCES orders(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,location_id,settings_document_id) REFERENCES settings_documents(tenant_id,location_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,settings_document_id,settings_version) REFERENCES settings_revisions(tenant_id,document_id,version) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,actor_id) REFERENCES staff_accounts(tenant_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,command_id) DEFERRABLE INITIALLY DEFERRED
) STRICT, WITHOUT ROWID;
CREATE TRIGGER order_price_calculation_no_replace BEFORE INSERT ON order_price_calculations
 WHEN EXISTS(SELECT 1 FROM order_price_calculations WHERE tenant_id=NEW.tenant_id AND (id=NEW.id OR command_id=NEW.command_id))
 BEGIN SELECT RAISE(ABORT,'calculation receipt immutable'); END;
CREATE TRIGGER order_price_calculation_no_update BEFORE UPDATE ON order_price_calculations
 BEGIN SELECT RAISE(ABORT,'calculation receipt immutable'); END;
CREATE TRIGGER order_price_calculation_no_delete BEFORE DELETE ON order_price_calculations
 BEGIN SELECT RAISE(ABORT,'calculation receipt immutable'); END;`;

type Row={tenant_id:string;location_id:string;id:string;order_id:string;order_version:number;version:number;
 settings_document_id:string;settings_version:number;calculation_input:string;delivery_tariff:string|null;snapshot:string;
 actor_id:string;command_id:string;occurred_at:string};
const positiveVersion=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
type TariffQuote=Readonly<{code:string;label:string;priceMinor:string}>;
export type AgreedDelivery=Readonly<{kind:'agreed';suggestedTariff:TariffQuote|null;priceMinor:string;exactTime?:ExactDeliveryAgreement}>;
type DeliverySelection=Readonly<{tariffCode:string;confirmed:true}>|
 Readonly<{tariffCode:string|null;finalPriceMinor:string;confirmed:true;exactTime?:ExactDeliveryTime}>;
function money(v:unknown):v is string{
 if(typeof v!=='string'||v.length>19)return false;
 try{parseMinorUnits(v);return true;}catch{return false;}
}
const tariffCode=(v:unknown):v is string=>typeof v==='string'&&/^[a-z][a-z0-9-]{0,47}$/.test(v);
export function allowsKnownDeliveryPrice(input:RecipientInput|undefined):boolean{
 return input?.fulfilment!=='delivery'||!input.addressToConfirm;
}
export function isAgreedDelivery(v:unknown):v is AgreedDelivery{
 const forExactTime=exact(v,['kind','suggestedTariff','priceMinor','exactTime']);
 return (forExactTime||exact(v,['kind','suggestedTariff','priceMinor']))&&v.kind==='agreed'&&money(v.priceMinor)&&
  (!forExactTime||validExactDeliveryAgreement(v.exactTime)&&v.priceMinor!=='0')&&
  (v.suggestedTariff===null||exact(v.suggestedTariff,['code','label','priceMinor'])&&tariffCode(v.suggestedTariff.code)&&
   typeof v.suggestedTariff.label==='string'&&money(v.suggestedTariff.priceMinor));
}
function validDelivery(v:unknown):boolean{
 if(v===null)return true;
 const forExactTime=exact(v,['tariffCode','finalPriceMinor','confirmed','exactTime']);
 const agreed=forExactTime||exact(v,['tariffCode','finalPriceMinor','confirmed']);
 return (agreed||exact(v,['tariffCode','confirmed']))&&v.confirmed===true&&
  (tariffCode(v.tariffCode)||agreed&&v.tariffCode===null)&&(!agreed||money(v.finalPriceMinor))&&
  (!forExactTime||validExactDeliveryTime(v.exactTime)&&v.finalPriceMinor!=='0');
}
export type PickupDelivery=Readonly<{kind:'not_required';fulfilment:'pickup';recipientVersion:number}>;
export function isPickupDelivery(v:unknown):v is PickupDelivery{
 return exact(v,['kind','fulfilment','recipientVersion'])&&v.kind==='not_required'&&v.fulfilment==='pickup'&&
  positiveVersion(v.recipientVersion)&&v.recipientVersion>=2;
}
function manualLines(value:unknown,priceId:string){
 if(!Array.isArray(value))throw new CommandError('VALIDATION_ERROR');
 return Array.from(value,(line:unknown)=>{
  if(!exact(line,['lineId','quantity','unitPriceMinor','postcard']))throw new CommandError('VALIDATION_ERROR');
  // The saved receipt/version is the source of these explicitly manual prices, not a catalog reference.
  return {lineId:line.lineId,priceId,priceVersion:1,quantity:line.quantity,unitPriceMinor:line.unitPriceMinor,postcard:line.postcard};
 });
}
function valid(payload:Data):boolean{
 if(!exact(payload,['orderId','expectedOrderVersion','lines','discount','delivery'])||!isUuid(payload.orderId)||
  !positiveVersion(payload.expectedOrderVersion)||!validDelivery(payload.delivery))return false;
 try{
  const selection=payload.delivery as DeliverySelection|null;
  calculateOrderPrice({settingsVersion:1,postcardPriceMinor:'0',enabledDiscountPercentages:[5,10,15,20],
   lines:manualLines(payload.lines,payload.orderId),deliveryMinor:selection===null?null:'finalPriceMinor'in selection?selection.finalPriceMinor:'0',discount:payload.discount});return true;
 }catch{return false;}
}
const row=(db:Database,ctx:CommandContext,id:string)=>db.prepare<[string,string],Row>(
 'SELECT * FROM order_price_calculations WHERE tenant_id=? AND id=?').get(ctx.tenantId,id);
function inPoint(ctx:CommandContext,id:string,r:Row|undefined):asserts r is Row{
 requireObject(ctx,id,r?{tenantId:r.tenant_id,locationId:r.location_id,id:r.id}:null);
}
function snapshot(db:Database,r:Row):Snapshot{
 try{
  const input:unknown=JSON.parse(r.calculation_input),stored:unknown=JSON.parse(r.snapshot);
  if(!exact(input,['settingsVersion','postcardPriceMinor','enabledDiscountPercentages','lines','deliveryMinor','discount'])||
   input.settingsVersion!==r.settings_version||r.version!==1||!positiveVersion(r.order_version)||!Array.isArray(input.lines)||
   input.lines.some((line:unknown)=>!exact(line,['lineId','priceId','priceVersion','quantity','unitPriceMinor','postcard'])||line.priceId!==r.id||line.priceVersion!==1))
   throw new Error('invalid stored calculation');
  const tariff:unknown=r.delivery_tariff===null?null:JSON.parse(r.delivery_tariff);
  const pickup=isPickupDelivery(tariff);
  if(pickup){
   const previous=db.prepare<[string,string,string,number],{input:string}>(`SELECT input FROM order_recipient_revisions
    WHERE tenant_id=? AND location_id=? AND order_id=? AND version=?`).get(r.tenant_id,r.location_id,r.order_id,tariff.recipientVersion);
   const recipient:unknown=previous?JSON.parse(previous.input):null;
   if(tariff.recipientVersion>r.order_version||!validRecipientInput(recipient)||recipient.fulfilment!=='pickup')throw new Error('invalid pickup source');
  }
  const agreed=isAgreedDelivery(tariff);
  if(agreed&&tariff.exactTime&&Math.max(tariff.exactTime.recipientVersion,tariff.exactTime.requirementsVersion)>r.order_version)
   throw new Error('invalid exact-time delivery source');
  if(tariff!==null&&!pickup&&!agreed&&(!exact(tariff,['code','label','priceMinor'])||typeof tariff.code!=='string'||typeof tariff.label!=='string'||typeof tariff.priceMinor!=='string'))
   throw new Error('invalid stored tariff');
  const deliveryTariff=tariff===null?null:pickup?Object.freeze({...tariff}):agreed?Object.freeze({kind:'agreed' as const,
   suggestedTariff:tariff.suggestedTariff===null?null:Object.freeze({...tariff.suggestedTariff}),priceMinor:tariff.priceMinor,
   ...(tariff.exactTime?{exactTime:Object.freeze({...tariff.exactTime})}:{})}):
   Object.freeze({code:tariff.code as string,label:tariff.label as string,priceMinor:tariff.priceMinor as string});
  if(input.deliveryMinor!==(pickup?'0':tariff===null?null:tariff.priceMinor))throw new Error('invalid delivery binding');
  const calculated=calculateOrderPrice(input);if(!isDeepStrictEqual(calculated,stored))throw new Error('invalid stored total');
  return Object.freeze({version:1,data:Object.freeze({id:r.id,source:'manual_calculation',orderId:r.order_id,
   orderVersionAtCreation:r.order_version,settingsDocumentId:r.settings_document_id,actorId:r.actor_id,
   commandId:r.command_id,occurredAt:r.occurred_at,deliveryTariff,snapshot:calculated})});
 }catch{throw new CommandError('INTERNAL_ERROR');}
}
// Historical read: never read today's settings to reprice yesterday's calculation.
export function readPriceCalculationReceipt(db:Database,ctx:CommandContext,id:string):Snapshot{
 requirePermissions(db,ctx,['section.orders','orders.read']);const r=row(db,ctx,id);inPoint(ctx,id,r);
 readOrder(db,ctx,r.order_id);return snapshot(db,r);
}
/** Resolve verified delivery conditions for the current order and settings within the writer transaction. */
type DeliveryContextResolver = (db:Database,ctx:CommandContext,orderId:string,policy:OrderPricingPolicy)=>DeliveryQuoteContext|null;

function priceCalculationForClock(now:()=>number, resolveDelivery:DeliveryContextResolver|undefined, staffAutomatic:boolean):CommandDefinition {
 return Object.freeze({
 type:'order.pricing.calculate',validate:valid,
 authorize(db,ctx,command){
  requireManualPriceRight(db,ctx);if(command.expectedVersion!==0)throw new CommandError('VALIDATION_ERROR');
  readOrder(db,ctx,command.payload.orderId as string);
  const existing=row(db,ctx,command.objectId);if(existing){inPoint(ctx,command.objectId,existing);readOrder(db,ctx,existing.order_id);}return true;
 },
 read(db,ctx,command){const r=row(db,ctx,command.objectId);if(!r)return null;inPoint(ctx,command.objectId,r);return snapshot(db,r);},
 apply(db,ctx,command){
  requireManualPriceRight(db,ctx);const order=readOrder(db,ctx,command.payload.orderId as string);
  // A stale target is rejected, not silently rebased. This calculation boundary does not claim a
  // completed editor's cross-object409 contract; generic pricing-document conflicts stay explicit.
  if(order.data.stage!=='draft'||order.version!==command.payload.expectedOrderVersion)throw new CommandError('VALIDATION_ERROR');
  const policy=readOrderPricingPolicy(db,ctx);if(!policy)throw new CommandError('VALIDATION_ERROR');
  const orderId=command.payload.orderId as string;
  const selection=command.payload.delivery as DeliverySelection|null;
  const agreement=selection&&'finalPriceMinor'in selection?selection:null;
  const recipientState=readOrderRecipient(db,ctx,orderId,now()).data,recipient=recipientState.recipient as Data|null;
  const recipientInput=validRecipientInput(recipient?.input)?recipient.input:undefined;
  // Structural input may be unfinished; only the actual live valid block proves pickup.
  const pickup=recipientState.blockReady===true&&recipientInput?.fulfilment==='pickup';
  if(selection!==null&&(pickup||!allowsKnownDeliveryPrice(recipientInput)))throw new CommandError('VALIDATION_ERROR');
  const revision=pickup?db.prepare<[string,string,string],{version:number}>(`SELECT version FROM order_recipient_revisions
   WHERE tenant_id=? AND location_id=? AND order_id=? ORDER BY version DESC LIMIT 1`).get(ctx.tenantId,ctx.locationId,orderId):null;
  if(pickup&&!revision)throw new CommandError('INTERNAL_ERROR');
  const suggested=selection===null||selection.tariffCode===null?null:policy.deliveryTariffs.find(t=>t.code===selection.tariffCode);
  if(suggested===undefined)throw new CommandError('VALIDATION_ERROR');
  let exactTime:ExactDeliveryAgreement|undefined;
  if(agreement?.exactTime){
   const {recipient,revision}=readRecipientForCompleteness(db,ctx,orderId,now());
   const requirements=readRequirementsRevision(db,ctx,orderId);
   if(!revision||!requirements||!hasKnownDeliveryAddress(recipient?.input)||
    !sameExactDeliveryTime(requestedExactDeliveryTime(requirements.input),agreement.exactTime))
    throw new CommandError('VALIDATION_ERROR');
   exactTime={...agreement.exactTime,recipientVersion:revision.version,requirementsVersion:requirements.version};
  }
  const ruleSettings=staffAutomatic&&recipientInput?.fulfilment==='delivery'&&
   (!agreement||(suggested!==null&&hasKnownDeliveryAddress(recipientInput)))?readOrderDeliveryRuleSettings(db,ctx):null;
  const staffQuote=ruleSettings?readStaffDeliveryQuote(db,ctx,orderId,ruleSettings):null;
  const automatic=agreement?null:staffQuote;
  // The trusted district supplies the source price before any order-level free-delivery benefit.
  const sourceTariff=staffQuote?.context?.district?.sourceOverride;
  const agreedSuggestion=sourceTariff&&sourceTariff.code===suggested?.code?sourceTariff:suggested;
  let tariff=pickup?Object.freeze({kind:'not_required' as const,fulfilment:'pickup' as const,recipientVersion:revision!.version}):
   agreement?Object.freeze({kind:'agreed' as const,suggestedTariff:agreedSuggestion,priceMinor:agreement.finalPriceMinor,
    ...(exactTime?{exactTime}:{})}):suggested;
  const priceInput={settingsVersion:policy.settingsVersion,postcardPriceMinor:policy.postcardPriceMinor,
   enabledDiscountPercentages:policy.enabledDiscountPercentages,lines:manualLines(command.payload.lines,command.objectId),
   discount:command.payload.discount};
  // In the configured path a tariff selector is no evidence. The verified district supplies the tariff.
  if(!agreement&&ruleSettings)tariff=null;
  const context=automatic?.context??(selection===null&&hasKnownDeliveryAddress(recipientInput)?
   resolveDelivery?.(db,ctx,orderId,policy):null);
  if(context){
   let goods;
   try{goods=calculateOrderPrice({...priceInput,deliveryMinor:null});}
   catch{throw new CommandError('VALIDATION_ERROR');}
   const quote=chooseDeliveryTariff(goods,context);
   if(quote.kind==='unavailable')throw new CommandError('VALIDATION_ERROR');
   if(quote.kind==='quoted')tariff=quote.tariff;
  }
  const input={...priceInput,deliveryMinor:isPickupDelivery(tariff)?'0':tariff?.priceMinor??null};
  let calculated;try{calculated=calculateOrderPrice(input);}catch{throw new CommandError('VALIDATION_ERROR');}
  db.prepare(`INSERT INTO order_price_calculations(tenant_id,location_id,id,order_id,order_version,version,settings_document_id,
   settings_version,calculation_input,delivery_tariff,snapshot,actor_id,command_id,occurred_at) VALUES(?,?,?,?,?,1,?,?,?,?,?,?,?,?)`)
   .run(ctx.tenantId,ctx.locationId,command.objectId,command.payload.orderId,order.version,policy.settingsDocumentId,policy.settingsVersion,
    JSON.stringify(input),tariff===null?null:JSON.stringify(tariff),JSON.stringify(calculated),ctx.actorId,command.commandId,new Date().toISOString());
  if(automatic)saveAutomaticDeliveryProof(db,ctx,orderId,command.objectId,automatic.proof);
 },
 project(db,ctx,command){return readPriceCalculationReceipt(db,ctx,command.objectId).data;},
 } satisfies CommandDefinition);
}
export function manualPriceCalculationForClock(now = Date.now, resolveDelivery?:DeliveryContextResolver):CommandDefinition {
 return priceCalculationForClock(now,resolveDelivery,false);
}
export function staffPriceCalculationForClock(now = Date.now):CommandDefinition {
 return priceCalculationForClock(now,undefined,true);
}
export const manualPriceCalculationCommand=manualPriceCalculationForClock();
