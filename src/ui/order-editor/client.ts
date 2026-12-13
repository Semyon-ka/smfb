import {requestSignal} from '../request-signal.js';
import {validChangeReceipt} from './confirmed-changes.js';
import {validReadinessReceipt} from './readiness.js';
import {executionActions,readExecution} from './execution.js';
import type {ExecutionAction} from './execution.js';
import {exact,isUuid} from '../../customers/schema.js';
import {OrderReads,OrderReadError} from '../../orders/client-reads.js';
import {readOrderJson,readOrderSnapshot} from '../../orders/client.js';
import type {OrderSnapshot} from '../../orders/client.js';
import {validRequirementsInput,validateRequirementsInput,pendingRequirementsChecks,requestedDeliveryWindow,
 requestedExactDeliveryTime,sameExactDeliveryTime,validExactDeliveryAgreement} from '../../orders/validation/requirements.js';
import type {DeliveryInterval,RequirementsInput} from '../../orders/validation/requirements.js';
import type {AgreedDelivery} from '../../orders/pricing/receipts.js';
import type {RecipientCurrent} from '../../orders/validation/recipient-client.js';
import type {PriceSnapshot} from '../../orders/pricing/calculate.js';
import type {OrderPricingPolicy} from '../../orders/pricing/policy.js';

export type Completeness=Readonly<{orderVersion:number;dataComplete:boolean;checksComplete:boolean;canFinalize:boolean;
 errors:readonly Readonly<{section:string;field:string;code:string}>[];
 sections:readonly Readonly<{section:string;state:'incomplete'|'pending'|'complete'}>[];pendingChecks:readonly string[]}>;
export type RequirementsCurrent=Readonly<{order:OrderSnapshot;input:RequirementsInput|null;completeness:Completeness;
 deliveryInterval?:DeliveryInterval;exactTimePriceVerified?:true}>;
export type PricedItem=Readonly<{lineId:string;kind:'bouquet'|'composition';title:string;description:string}>;
type SuggestedDelivery=Readonly<{code:string;label:string;priceMinor:string}>;
export type Calculation=Readonly<{id:string;source:'manual_calculation';orderId:string;orderVersionAtCreation:number;
 settingsDocumentId:string;actorId:string;commandId:string;occurredAt:string;
 deliveryTariff:SuggestedDelivery|AgreedDelivery|
  Readonly<{kind:'not_required';fulfilment:'pickup';recipientVersion:number}>|null;snapshot:PriceSnapshot}>;
export type AppliedPrice=Readonly<{appliedVersion:number;calculationId:string;items:readonly PricedItem[];calculation:Calculation;
 actorId:string;commandId:string;occurredAt:string}>;
export type CatalogPrice=Readonly<{cardId:string;variantId:string;sizeLabel:string;priceVersion:number;unitPriceMinor:string}>;
export type CatalogOption=CatalogPrice&Readonly<{title:string}>;
export type CatalogOptionPage=Readonly<{version:number;options:readonly CatalogOption[];nextAfter:string|null}>;
type SavedCatalogPrice=CatalogPrice&Readonly<{lineId:string;calculationId:string}>;
type ReadyBouquet=Readonly<{bouquetId:string;name:string;totalMinor:string}>;
export type ReadyOption=ReadyBouquet&Readonly<{instanceVersion:number}>;
type ReadyLine=ReadyBouquet&Readonly<{lineId:string}>;
type ReadyBouquets=Readonly<{items:readonly ReadyLine[];releasedLineIds:readonly string[];returnableLineIds:readonly string[];paymentWaitMs:number|null}>;
export type ReadyOptionPage=Readonly<{version:number;options:readonly ReadyOption[];nextAfter:string|null}>;
export type DeliveryOption=Readonly<{timeFrom:string;timeTo:string;orderCount:number;warning:boolean}>;
export function readDeliveryOptions(value:unknown):readonly DeliveryOption[]{
 if(!exact(value,['intervals'])||!Array.isArray(value.intervals))return invalid();
 const seen=new Set<string>();
 for(const row of value.intervals){
  if(!exact(row,['timeFrom','timeTo','orderCount','warning'])||typeof row.timeFrom!=='string'||typeof row.timeTo!=='string'||
   !/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(row.timeFrom)||!/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(row.timeTo)||
   row.timeFrom>=row.timeTo||typeof row.orderCount!=='number'||!Number.isSafeInteger(row.orderCount)||row.orderCount<0||typeof row.warning!=='boolean')return invalid();
  const key=row.timeFrom+'/'+row.timeTo;if(seen.has(key))return invalid();seen.add(key);
 }
 return freeze(value.intervals as DeliveryOption[]);
}
type InboxReference=Readonly<{lineId:string;draft:boolean;photoId:string|null}>;
export type EditorCurrent=Readonly<{order:OrderSnapshot;recipient:RecipientCurrent;requirements:RequirementsCurrent;
 pricing:AppliedPrice|null;readyBouquets?:ReadyBouquets;inboxReferences?:readonly InboxReference[];catalogPrices?:readonly SavedCatalogPrice[]}>;
export type EditorCommand=Readonly<{schemaVersion:1;commandId:string;type:string;objectId:string;expectedVersion:number;payload:Readonly<Record<string,unknown>>}>;
export type EditorResult=Readonly<{outcome:'applied'|'version_conflict';value:Readonly<{commandId:string;objectId:string;version:number;outcome:string;data:Record<string,unknown>}>}>|
 Readonly<{outcome:'unknown'|'denied'|'not_sent'|'rejected'|'readiness_stale'}>;
const invalid=():never=>{throw new OrderReadError('invalid_response');};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const version=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const money=(v:unknown):v is string=>typeof v==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(v)&&BigInt(v)<=9223372036854775807n;
const text=(v:unknown,max:number):v is string=>typeof v==='string'&&v.length<=max&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
export function freeze<T>(value:T):T{if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;}
const stringKeys=(v:unknown):v is string[]=>Array.isArray(v)&&v.every(x=>typeof x==='string'&&/^[a-zA-Z]+\.[a-zA-Z]+$/.test(x));
const sections=['order','customer','recipient','requirements','fulfilment','payment','items'];
function recipientResult(command:EditorCommand,value:unknown,status?:number):EditorResult{
 if(!exact(value,['commandId','objectId','version','outcome','data'])||value.commandId!==command.commandId||value.objectId!==command.objectId||!version(value.version)||
    !exact(value.data,['receiptVersion','recipientVersion','stage'])||value.data.receiptVersion!==2)return {outcome:'unknown'};
 const {recipientVersion,stage}=value.data;
 if((recipientVersion!==null&&(!version(recipientVersion)||recipientVersion<2||recipientVersion>value.version))||
    !['draft','agreed','cancelled'].includes(stage as string)||
    !(value.outcome==='applied'&&(status===undefined||status===200)&&value.version===command.expectedVersion+1&&stage==='draft'&&recipientVersion===value.version||
      value.outcome==='version_conflict'&&(status===undefined||status===409)&&value.version>command.expectedVersion))return {outcome:'unknown'};
 return freeze({outcome:value.outcome,value:{commandId:command.commandId,objectId:command.objectId,version:value.version,outcome:value.outcome,data:value.data}});
}
export function readPolicy(value:unknown):OrderPricingPolicy|null{
 if(!exact(value,['policy']))return invalid();const p=value.policy;
 if(p===null)return null;
 if(!exact(p,['settingsDocumentId','settingsVersion','postcardPriceMinor','enabledDiscountPercentages','deliveryTariffs'])||
  !isUuid(p.settingsDocumentId)||!version(p.settingsVersion)||!money(p.postcardPriceMinor)||!Array.isArray(p.enabledDiscountPercentages)||
  p.enabledDiscountPercentages.some(x=>![5,10,15,20].includes(x))||new Set(p.enabledDiscountPercentages).size!==p.enabledDiscountPercentages.length||
  !Array.isArray(p.deliveryTariffs)||p.deliveryTariffs.some(t=>!exact(t,['code','label','priceMinor'])||typeof t.code!=='string'||
   !/^[a-z][a-z0-9-]{0,47}$/.test(t.code)||!text(t.label,120)||!money(t.priceMinor))||
  new Set(p.deliveryTariffs.map(t=>(t as {code:string}).code)).size!==p.deliveryTariffs.length)return invalid();
 return freeze(p as OrderPricingPolicy);
}
function decodeDeliveryInterval(value:unknown,requirements:RequirementsInput|null,stage:OrderSnapshot['data']['stage']):DeliveryInterval|undefined{
 if(value===undefined)return undefined;
 const window=requestedDeliveryWindow(requirements);
 if(!window||!record(value)||value.date!==window.date||value.timeFrom!==window.timeFrom||value.timeTo!==window.timeTo)return invalid();
 if(stage==='draft'&&exact(value,['kind','date','timeFrom','timeTo','orderCount','warning'])&&value.kind==='configured'&&
    typeof value.orderCount==='number'&&Number.isSafeInteger(value.orderCount)&&value.orderCount>=0&&typeof value.warning==='boolean')
  return {kind:'configured',...window,orderCount:value.orderCount,warning:value.warning};
 if(stage!=='draft'&&exact(value,['kind','date','timeFrom','timeTo'])&&value.kind==='promised')return {kind:'promised',...window};
 return invalid();
}
export function readRequirements(value:unknown,id:string):RequirementsCurrent{
 if(!exact(value,['version','data'])||!record(value.data))return invalid();
 const {requirements,errors,pendingChecks,inputReady,blockReady,wholeOrderReady,completeness,deliveryInterval:rawInterval,
  exactTimePriceVerified,...data}=value.data;
 const order=readOrderSnapshot({version:value.version,data},id);
 if(requirements!==null&&!validRequirementsInput(requirements)||!stringKeys(errors)||!stringKeys(pendingChecks)||
  typeof inputReady!=='boolean'||typeof blockReady!=='boolean'||typeof wholeOrderReady!=='boolean'||
  !exact(completeness,['orderVersion','dataComplete','checksComplete','canFinalize','errors','sections','pendingChecks'])||
  completeness.orderVersion!==order.version||typeof completeness.dataComplete!=='boolean'||typeof completeness.checksComplete!=='boolean'||
  typeof completeness.canFinalize!=='boolean'||!Array.isArray(completeness.errors)||!Array.isArray(completeness.sections)||!stringKeys(completeness.pendingChecks))return invalid();
 const expected=requirements?validateRequirementsInput(requirements):['requirements.channel','fulfilment.date','fulfilment.timeMode','payment.condition'];
 const deliveryInterval=decodeDeliveryInterval(rawInterval,requirements,order.data.stage);
 if(exactTimePriceVerified!==undefined&&(exactTimePriceVerified!==true||!requestedExactDeliveryTime(requirements)))return invalid();
 const pending=requirements?pendingRequirementsChecks(requirements,deliveryInterval!==undefined,exactTimePriceVerified):[];
 if(JSON.stringify(errors)!==JSON.stringify(expected)||JSON.stringify(pendingChecks)!==JSON.stringify(pending)||
  completeness.pendingChecks.includes('fulfilment.configuredInterval')!==pending.includes('fulfilment.configuredInterval')||
  completeness.pendingChecks.includes('fulfilment.exactTimePrice')!==pending.includes('fulfilment.exactTimePrice')||
  inputReady!==(order.data.stage==='draft'&&expected.length===0)||blockReady!==(order.data.stage==='draft'&&expected.length===0&&pending.length===0)||
  wholeOrderReady!==completeness.canFinalize||completeness.errors.some(e=>!exact(e,['section','field','code'])||typeof e.section!=='string'||typeof e.field!=='string'||e.code!==e.section+'.'+e.field||!sections.includes(e.section))||
  completeness.sections.length!==sections.length||completeness.sections.some((s,i)=>!exact(s,['section','state'])||s.section!==sections[i]||!['incomplete','pending','complete'].includes(s.state as string))||
  completeness.dataComplete!==(completeness.errors.length===0)||completeness.checksComplete!==(completeness.dataComplete&&completeness.pendingChecks.length===0)||
  completeness.canFinalize&&!completeness.checksComplete)return invalid();
 return freeze({order,input:requirements,completeness:completeness as Completeness,...(deliveryInterval?{deliveryInterval}:{}),
  ...(exactTimePriceVerified?{exactTimePriceVerified}:{})});
}
export function readCalculation(value:unknown,id:string,orderId:string):Calculation{
 if(!exact(value,['id','source','orderId','orderVersionAtCreation','settingsDocumentId','actorId','commandId','occurredAt','deliveryTariff','snapshot'])||
  value.id!==id||value.orderId!==orderId||value.source!=='manual_calculation'||!version(value.orderVersionAtCreation)||
  !isUuid(value.settingsDocumentId)||!isUuid(value.actorId)||!isUuid(value.commandId)||typeof value.occurredAt!=='string')return invalid();
 const s=value.snapshot;
 if(!exact(s,['schemaVersion','settingsVersion','lines','discountPercent','goodsBeforeDiscountMinor','goodsAfterDiscountMinor','discountMinor','postcardsMinor','deliveryMinor','knownTotalMinor','totalMinor'])||
  s.schemaVersion!==1||!version(s.settingsVersion)||!Array.isArray(s.lines)||typeof s.discountPercent!=='number'||![0,5,10,15,20].includes(s.discountPercent)||
  ![s.goodsBeforeDiscountMinor,s.goodsAfterDiscountMinor,s.discountMinor,s.postcardsMinor,s.knownTotalMinor].every(money)||
  !(s.deliveryMinor===null||money(s.deliveryMinor))||!(s.totalMinor===null||money(s.totalMinor)))return invalid();
 const ids=new Set();let goods=0n,cards=0n;
 for(const line of s.lines){
  if(!exact(line,['lineId','priceId','priceVersion','quantity','unitPriceMinor','goodsMinor','postcard'])||!isUuid(line.lineId)||ids.has(line.lineId)||
   line.priceId!==id||line.priceVersion!==1||!money(line.quantity)||BigInt(line.quantity)===0n||!money(line.unitPriceMinor)||!money(line.goodsMinor)||
   BigInt(line.goodsMinor)!==BigInt(line.quantity)*BigInt(line.unitPriceMinor))return invalid();
  ids.add(line.lineId);goods+=BigInt(line.goodsMinor);
  if(line.postcard!==null){const c=line.postcard;if(!exact(c,['text','withoutText','quantity','unitPriceMinor','totalMinor'])||!text(c.text,10000)||typeof c.withoutText!=='boolean'||
   c.quantity!==line.quantity||!money(c.unitPriceMinor)||!money(c.totalMinor)||BigInt(c.totalMinor)!==BigInt(c.unitPriceMinor)*BigInt(c.quantity))return invalid();cards+=BigInt(c.totalMinor);}
 }
 if(goods!==BigInt(s.goodsBeforeDiscountMinor as string)||cards!==BigInt(s.postcardsMinor as string)||
  goods-BigInt(s.goodsAfterDiscountMinor as string)!==BigInt(s.discountMinor as string)||
  BigInt(s.knownTotalMinor as string)!==BigInt(s.goodsAfterDiscountMinor as string)+cards+BigInt(s.deliveryMinor??'0')||
  s.totalMinor!==(s.deliveryMinor===null?null:s.knownTotalMinor))return invalid();
 const tariff=value.deliveryTariff;
 const forExactTime=exact(tariff,['kind','suggestedTariff','priceMinor','exactTime']);
 if(tariff===null){if(s.deliveryMinor!==null)return invalid();}
 else if(exact(tariff,['kind','fulfilment','recipientVersion'])){
  if(tariff.kind!=='not_required'||tariff.fulfilment!=='pickup'||!version(tariff.recipientVersion)||tariff.recipientVersion<2||
   tariff.recipientVersion>value.orderVersionAtCreation||s.deliveryMinor!=='0')return invalid();
 }else if(forExactTime||exact(tariff,['kind','suggestedTariff','priceMinor'])){
  if(tariff.kind!=='agreed'||!money(tariff.priceMinor)||tariff.priceMinor!==s.deliveryMinor)return invalid();
  if(forExactTime&&(!validExactDeliveryAgreement(tariff.exactTime)||tariff.priceMinor==='0'||
   Math.max(tariff.exactTime.recipientVersion,tariff.exactTime.requirementsVersion)>value.orderVersionAtCreation))return invalid();
  const suggested=tariff.suggestedTariff;
  if(suggested!==null&&(!exact(suggested,['code','label','priceMinor'])||typeof suggested.code!=='string'||
   !/^[a-z][a-z0-9-]{0,47}$/.test(suggested.code)||!text(suggested.label,120)||!money(suggested.priceMinor)))return invalid();
 }else if(!exact(tariff,['code','label','priceMinor'])||!text(tariff.code,48)||!text(tariff.label,240)||tariff.priceMinor!==s.deliveryMinor)return invalid();
 return freeze(value as Calculation);
}
function readyNamePrice(value:Record<string,unknown>):value is Record<string,unknown>&ReadyBouquet{
 return isUuid(value.bouquetId)&&text(value.name,200)&&value.name.trim().length>0&&money(value.totalMinor);
}
function readyLines(value:unknown):readonly ReadyLine[]{
 if(!Array.isArray(value)||value.length>50||
  value.some(row=>!exact(row,['lineId','bouquetId','name','totalMinor'])||!isUuid(row.lineId)||!readyNamePrice(row))||
  new Set(value.map(row=>row.lineId)).size!==value.length||new Set(value.map(row=>row.bouquetId)).size!==value.length)return invalid();
 return value as ReadyLine[];
}
function readReadyBouquets(value:unknown):ReadyBouquets{
 const withReturnable=record(value)&&Object.hasOwn(value,'returnableLineIds');
 const keys=['items','releasedLineIds','paymentWaitMs'];
 if(withReturnable)keys.push('returnableLineIds');
 if(!exact(value,keys)||!Array.isArray(value.releasedLineIds)||value.releasedLineIds.length>50||
  !value.releasedLineIds.every(isUuid)||new Set(value.releasedLineIds).size!==value.releasedLineIds.length||
  value.paymentWaitMs!==null&&(typeof value.paymentWaitMs!=='number'||!Number.isSafeInteger(value.paymentWaitMs)||
   value.paymentWaitMs<0||value.paymentWaitMs>60*60*1000))return invalid();
 const items=readyLines(value.items),releasedLineIds=value.releasedLineIds;
 const returnableLineIds=withReturnable?value.returnableLineIds:[];
 if(!Array.isArray(returnableLineIds)||returnableLineIds.length>items.length||
  new Set(returnableLineIds).size!==returnableLineIds.length||!returnableLineIds.every(id=>items.some(item=>item.lineId===id)))return invalid();
 if(items.some(row=>releasedLineIds.includes(row.lineId))||!items.length&&value.paymentWaitMs!==null)return invalid();
 return {items,releasedLineIds,returnableLineIds,paymentWaitMs:value.paymentWaitMs};
}
function readReadyOptions(value:unknown,after:string):ReadyOptionPage{
 if(!exact(value,['version','data'])||!version(value.version)||!exact(value.data,['options','nextAfter']))return invalid();
 const {options,nextAfter}=value.data;
 if(!Array.isArray(options)||options.length>50||options.some((row,index)=>!exact(row,['bouquetId','name','totalMinor','instanceVersion'])||
  !version(row.instanceVersion)||!readyNamePrice(row)||row.bouquetId<=(index===0?after:options[index-1].bouquetId))||
  nextAfter!==null&&(!isUuid(nextAfter)||options.length!==50||nextAfter!==options.at(-1)?.bouquetId))return invalid();
 return freeze({version:value.version,options:options as ReadyOption[],nextAfter});
}
export function validCatalogPrice(value:unknown):value is CatalogPrice{
 return record(value)&&isUuid(value.cardId)&&isUuid(value.variantId)&&text(value.sizeLabel,80)&&!!value.sizeLabel.trim()&&
  version(value.priceVersion)&&money(value.unitPriceMinor);
}
export function readCatalogOptions(value:unknown,after:string):CatalogOptionPage{
 if(!exact(value,['version','options','nextAfter'])||!version(value.version)||!Array.isArray(value.options))return invalid();
 const {options,nextAfter}=value;
 if(options.length>50||options.some((row,i)=>!exact(row,['cardId','variantId','sizeLabel','priceVersion','unitPriceMinor','title'])||
  !text(row.title,200)||!row.title.trim()||!validCatalogPrice(row)||row.variantId<=(i===0?after:options[i-1].variantId))||
  nextAfter!==null&&(!isUuid(nextAfter)||options.length!==50||nextAfter!==options.at(-1)?.variantId))return invalid();
 return freeze({version:value.version,options:options as CatalogOption[],nextAfter});
}
export function readPricing(value:unknown,id:string):Readonly<Pick<EditorCurrent,'order'|'pricing'|'readyBouquets'|'inboxReferences'|'catalogPrices'>>{
 if(!exact(value,['version','data'])||!record(value.data))return invalid();
 const {pricing,readyBouquets,inboxReferences,catalogPrices,...data}=value.data,order=readOrderSnapshot({version:value.version,data},id);
 const ready=readyBouquets===undefined?{}:{readyBouquets:readReadyBouquets(readyBouquets)};
 if(inboxReferences!==undefined&&(!Array.isArray(inboxReferences)||
  inboxReferences.some(row=>!exact(row,['lineId','draft','photoId'])||!isUuid(row.lineId)||typeof row.draft!=='boolean'||(row.photoId!==null&&!isUuid(row.photoId)))||
  new Set(inboxReferences.map(row=>row.lineId)).size!==inboxReferences.length))return invalid();
 const references=inboxReferences===undefined?{}:{inboxReferences:inboxReferences as InboxReference[]};
 if(pricing===null)return catalogPrices===undefined?freeze({order,pricing:null,...ready,...references}):invalid();
 if(!exact(pricing,['appliedVersion','calculationId','items','calculation','actorId','commandId','occurredAt'])||!version(pricing.appliedVersion)||
  pricing.appliedVersion>order.version||!isUuid(pricing.calculationId)||!Array.isArray(pricing.items)||!isUuid(pricing.actorId)||!isUuid(pricing.commandId)||typeof pricing.occurredAt!=='string')return invalid();
 const calc=readCalculation(pricing.calculation,pricing.calculationId,id);
 if(calc.orderVersionAtCreation+1!==pricing.appliedVersion||pricing.items.length!==calc.snapshot.lines.length||pricing.items.length===0||
  pricing.items.some((v,i)=>!exact(v,['lineId','kind','title','description'])||v.lineId!==calc.snapshot.lines[i]?.lineId||!['bouquet','composition'].includes(v.kind as string)||!text(v.title,200)||!text(v.description,4000)||!v.description.trim()))return invalid();
 if(catalogPrices!==undefined&&(!Array.isArray(catalogPrices)||catalogPrices.length>100||catalogPrices.some(row=>
  !exact(row,['calculationId','lineId','cardId','variantId','sizeLabel','priceVersion','unitPriceMinor'])||
  row.calculationId!==calc.id||
  !calc.snapshot.lines.some(line=>line.lineId===row.lineId&&line.unitPriceMinor===row.unitPriceMinor)||!validCatalogPrice(row))||
  new Set(catalogPrices.map(row=>row.lineId)).size!==catalogPrices.length))return invalid();
 return freeze({order,pricing:pricing as AppliedPrice,...ready,...references,
  ...(catalogPrices===undefined?{}:{catalogPrices:catalogPrices as SavedCatalogPrice[]})});
}

// A UI transport for the existing real handlers. It never stores business state or grants rights.
export class OrderEditorApi{
 readonly reads:OrderReads;
 constructor(private readonly fetcher:typeof fetch=(path,init)=>globalThis.fetch(path,init)){this.reads=new OrderReads(fetcher);}
 async get<T>(path:string,signal:AbortSignal,decode:(v:unknown)=>T,headers?:Record<string,string>):Promise<T>{
  const response=await this.fetcher(path,{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',signal,...(headers?{headers}:{})});signal.throwIfAborted();
  if(response.status===401||response.status===403){void response.body?.cancel().catch(()=>{});throw new OrderReadError('denied');}
  if(response.status!==200||response.redirected||response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!=='application/json'){void response.body?.cancel().catch(()=>{});return invalid();}
  return decode(await readOrderJson(response,signal,1048576));
 }
 async current(id:string,signal:AbortSignal):Promise<EditorCurrent>{
  const recipient=await this.reads.recipient(id,signal,true);
  const requirements=await this.get(`/orders/${id}/requirements`,signal,v=>readRequirements(v,id));
  const pricing=await this.get(`/orders/${id}/pricing`,signal,v=>readPricing(v,id),{'x-smfb-ready-bouquet-view':'release-v1','x-smfb-catalog-price-view':'v1'});
  if(recipient.order.version!==requirements.order.version||pricing.order.version!==requirements.order.version||
   JSON.stringify(recipient.order)!==JSON.stringify(requirements.order)||JSON.stringify(pricing.order)!==JSON.stringify(requirements.order))throw new OrderReadError('unavailable');
  if(requirements.exactTimePriceVerified){
   const tariff=pricing.pricing?.calculation.deliveryTariff;
   if(!tariff||!('kind'in tariff)||tariff.kind!=='agreed'||!tariff.exactTime||
    !sameExactDeliveryTime(requestedExactDeliveryTime(requirements.input),tariff.exactTime))throw new OrderReadError('unavailable');
  }
  return freeze({order:requirements.order,recipient,requirements,pricing:pricing.pricing,
   ...(pricing.readyBouquets?{readyBouquets:pricing.readyBouquets}:{}),
   ...(pricing.inboxReferences?{inboxReferences:pricing.inboxReferences}:{}),
   ...(pricing.catalogPrices?{catalogPrices:pricing.catalogPrices}:{})});
 }
 async readyPayment(id:string,signal:AbortSignal){
  return this.get(`/orders/${id}/pricing`,signal,v=>readPricing(v,id));
 }
 async readyOptions(id:string,after:string,signal:AbortSignal):Promise<ReadyOptionPage>{
  if(!isUuid(id)||after!==''&&!isUuid(after))return invalid();
  return this.get(`/orders/${id}/ready-bouquets/options${after?'?after='+encodeURIComponent(after):''}`,signal,v=>readReadyOptions(v,after));
 }
 async recipientReceipt(command:EditorCommand,signal:AbortSignal):Promise<EditorResult>{
  if(command.type!=='order.recipient.update.v2'||!isUuid(command.objectId)||!isUuid(command.commandId))return invalid();
  return this.get(`/orders/${command.objectId}/recipient/receipts/${command.commandId}`,signal,v=>recipientResult(command,v));
 }
 async send(command:EditorCommand,body:string,caller:AbortSignal):Promise<EditorResult>{
  const signal=requestSignal(caller, 10000);if(signal.aborted)return {outcome:'not_sent'};
  try{
   const fulfillment=executionActions.includes(command.type as ExecutionAction);
   const readiness=['fulfillment.readiness.confirm','fulfillment.readiness.reopen'].includes(command.type);
   const courier=command.type==='fulfillment.delivery.courierexpense.set';
   const response=await this.fetcher(courier?'/fulfillment/delivery/courier-expense/commands':fulfillment||readiness?'/fulfillment/commands':'/orders/commands',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',headers:{'content-type':'application/json'},body,signal});
   signal.throwIfAborted();if(response.status===401||response.status===403)return {outcome:'denied'};
   if(response.redirected||response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')return {outcome:'unknown'};
   const value=await readOrderJson(response,signal,1048576);signal.throwIfAborted();
   if(readiness&&exact(value,['error'])&&(response.status===400&&value.error==='VALIDATION_ERROR'||response.status===409&&value.error==='IDEMPOTENCY_MISMATCH'))return {outcome:'readiness_stale'};
   if(exact(value,['error'])&&[400,404,409].includes(response.status)&&['VALIDATION_ERROR','NOT_FOUND','IDEMPOTENCY_MISMATCH'].includes(value.error as string))return {outcome:'rejected'};
   if(!exact(value,['commandId','objectId','version','outcome','data'])||value.commandId!==command.commandId||value.objectId!==command.objectId||!version(value.version)||!record(value.data)||
    !(response.status===200&&value.outcome==='applied'&&value.version===command.expectedVersion+1||response.status===409&&value.outcome==='version_conflict'&&value.version>command.expectedVersion))return {outcome:'unknown'};
   if(command.type==='order.recipient.update.v2')return recipientResult(command,value,response.status);
   else if(command.type==='order.delivery.district.decide'){
    if(!exact(value.data,['decision'])||!['confirm','revoke'].includes(value.data.decision as string)||value.outcome==='applied'&&value.data.decision!==command.payload.decision)return {outcome:'unknown'};
   }
   else if(command.type==='order.customer.contact.add'||command.type==='order.customer.phone.correct'){
    if(!exact(value.data,['contactVersion'])||value.data.contactVersion!==value.version)return {outcome:'unknown'};
   }
   else if(['order.change.publish','order.change.acknowledge'].includes(command.type)){
    if(!validChangeReceipt(command,value.data,value.version,value.outcome as string))return {outcome:'unknown'};
   }
   else if(fulfillment)readExecution({version:value.version,data:value.data},command.objectId);
   else if(readiness){
    const d=value.data,action=command.type==='fulfillment.readiness.confirm'?'confirm':'reopen';
    if(!validReadinessReceipt(d))return {outcome:'unknown'};
    if(value.outcome==='applied'&&(d.action!==action||d.stage!==(action==='confirm'?'ready':'in_work')||
     d.orderVersion!==command.payload.orderVersion||d.fulfillmentVersion!==command.payload.fulfillmentVersion||d.basisToken!==command.payload.basisToken||
     action==='confirm'&&(d.photoConfirmation!==null)!==command.payload.confirmPhotoSent||action==='reopen'&&d.reason!==command.payload.reason))return {outcome:'unknown'};
   }
   else if(courier||command.type==='money.payment.record'||command.type==='money.refund.record'||command.type==='order.bouquet.unit.release'){
    if(!exact(value.data,[]))return {outcome:'unknown'};
   }
   else if(command.type==='order.pricing.calculate')readCalculation(value.data,command.objectId,command.payload.orderId as string);
   else if(command.type==='order.bouquet.reserve'||command.type==='order.bouquet.release'){
    if(!exact(value.data,['items']))return {outcome:'unknown'};
    const line=readyLines(value.data.items).find(row=>row.lineId===command.payload.lineId);
    if(value.outcome==='applied'&&(command.type==='order.bouquet.reserve'?line?.bouquetId!==command.payload.bouquetId:line!==undefined))
     return {outcome:'unknown'};
   }
   else{
    const root={...value.data};
    if(command.type==='order.requirements.update'){
     if(root.requirements!==null&&!validRequirementsInput(root.requirements)||value.outcome==='applied'&&
      (!validRequirementsInput(root.requirements)||Object.entries(command.payload).some(([key,item])=>(root.requirements as Record<string,unknown>)[key]!==item)))return {outcome:'unknown'};
     delete root.requirements;
    }
    if(command.type==='order.pricing.apply')readPricing({version:value.version,data:value.data},command.objectId);
    if(command.type==='order.pricing.apply')delete root.pricing;
    const order=readOrderSnapshot({version:value.version,data:root},command.objectId);
    if(value.outcome==='applied'&&(command.type==='order.finish'&&order.data.stage!=='agreed'||
     command.type==='order.customer.update'&&(order.data.stage!=='draft'||order.data.customerId!==command.payload.customerId)||
     ['order.requirements.update','order.pricing.apply','order.reference.line.discard'].includes(command.type)&&order.data.stage!=='draft'))return {outcome:'unknown'};
   }
   return freeze({outcome:value.outcome as 'applied'|'version_conflict',value:{commandId:value.commandId,objectId:value.objectId,version:value.version,outcome:value.outcome as string,data:value.data}});
  }catch{return {outcome:'unknown'};}
 }
}
