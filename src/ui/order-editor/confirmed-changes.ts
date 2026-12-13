import {exact,isUuid} from '../../customers/schema.js';
import {OrderReadError} from '../../orders/client-reads.js';
import type {ConfirmedChangePair} from '../../orders/confirmed-edit-values.js';
import {publishedOrderPriceKeys,validOrderPriceBasis} from '../../orders/price-basis.js';
import type {PublishedOrderPrice} from '../../orders/price-basis.js';
import type {EditorCommand} from './client.js';

type LinePrice=Readonly<{lineId:string;unitPriceMinor:string}>;
export type ConfirmedGoodsPricing=Readonly<{modified:boolean;orderVersion:number;ledgerVersion:number|null;
 editableLineIds:readonly string[];lines:readonly Readonly<LinePrice&{goodsMinor:string}>[];
 goodsBeforeDiscountMinor:string;goodsAfterDiscountMinor:string;discountMinor:string;
}>;
export type ConfirmedChanges=Readonly<{version:number;data:Readonly<PublishedOrderPrice&{id:string;
 fields:Readonly<{recipientName:string;address:string;deliveryMinor:string|null}>;fulfilment:'pickup'|'delivery';addressToConfirm:boolean;
 canPublish:boolean;canEditRecipientName:boolean;canEditDeliveryPrice:boolean;canAcknowledge:boolean;goodsPricing?:ConfirmedGoodsPricing;
 reviewChanges?:readonly Readonly<ConfirmedChangePair>[];
 pendingVersion:number|null;publishedVersion:number|null;lastChange:Readonly<{version:number;actorId:string;occurredAt:string;
  fields:readonly ('recipientName'|'address'|'deliveryMinor'|'linePrice')[]}>|null}>}>;
export type ChangeFields=Readonly<{recipientName?:string;address?:string;deliveryMinor?:string;linePrice?:LinePrice}>;
const revision=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
const published=(value:unknown,version:number)=>value===null||revision(value)&&value>0&&value<=version;
const text=(value:unknown,max:number)=>typeof value==='string'&&value.length<=max&&!/[\u0000-\u001f\u007f]/.test(value);
export const money=(value:unknown):value is string=>typeof value==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(value)&&BigInt(value)<=9223372036854775807n;

function validReviewChanges(data:ConfirmedChanges['data']):boolean{
 if(!data.canAcknowledge)return !Object.hasOwn(data,'reviewChanges');
 if(!Array.isArray(data.reviewChanges)||!data.reviewChanges.length||!data.lastChange)return false;
 const seen=new Set<string>(),fields=new Set<string>();
 for(const pair of data.reviewChanges){
  if(!pair||typeof pair!=='object')return false;
  const keys=['field','before','after'];
  const field=pair.field;
  switch(field){
   case 'recipientName':
    if(!exact(pair,keys)||!text(pair.before,240)||pair.after!==data.fields.recipientName)return false;
    break;
   case 'address':
    if(!exact(pair,[...keys,'wasProvisional'])||!text(pair.before,1000)||typeof pair.wasProvisional!=='boolean'||
      pair.after!==data.fields.address||data.addressToConfirm||data.fulfilment!=='delivery')return false;
    break;
   case 'deliveryMinor':
    if(!exact(pair,keys)||!(pair.before===null||money(pair.before))||!money(pair.after)||
      pair.after!==data.fields.deliveryMinor||data.fulfilment!=='delivery')return false;
    break;
   case 'linePrice':
    if(!exact(pair,[...keys,'lineId'])||!isUuid(pair.lineId)||!money(pair.before)||!money(pair.after)||
      !data.goodsPricing?.lines.some(line=>line.lineId===pair.lineId&&line.unitPriceMinor===pair.after))return false;
    break;
   default:return false;
  }
  const key=field==='linePrice'?pair.lineId:field;
  if(typeof key!=='string'||seen.has(key))return false;
  seen.add(key);fields.add(field);
 }
 return data.lastChange.fields.every(field=>fields.has(field));
}

function goodsPricing(value:unknown):value is ConfirmedGoodsPricing{
 if(!exact(value,['modified','orderVersion','ledgerVersion','editableLineIds','lines',
  'goodsBeforeDiscountMinor','goodsAfterDiscountMinor','discountMinor'])||
  typeof value.modified!=='boolean'||!revision(value.orderVersion)||value.orderVersion<2||
  !(value.ledgerVersion===null||revision(value.ledgerVersion)&&value.ledgerVersion>0)||
  !Array.isArray(value.editableLineIds)||!Array.isArray(value.lines)||!value.lines.length||
  !money(value.goodsBeforeDiscountMinor)||!money(value.goodsAfterDiscountMinor)||!money(value.discountMinor)||
  BigInt(value.goodsAfterDiscountMinor)+BigInt(value.discountMinor)!==BigInt(value.goodsBeforeDiscountMinor)||
  value.editableLineIds.length>0&&value.ledgerVersion===null)return false;
 const ids=new Set<string>();
 let gross=0n;
 for(const line of value.lines){
  if(!exact(line,['lineId','unitPriceMinor','goodsMinor'])||!isUuid(line.lineId)||ids.has(line.lineId)||
   !money(line.goodsMinor)||!money(line.unitPriceMinor))return false;
  ids.add(line.lineId);gross+=BigInt(line.goodsMinor);
 }
 return String(gross)===value.goodsBeforeDiscountMinor&&new Set(value.editableLineIds).size===value.editableLineIds.length&&
  value.editableLineIds.every(id=>isUuid(id)&&ids.has(id));
}

export function readConfirmedChanges(value:unknown,id:string):ConfirmedChanges{
 const dataKeys=['id','fields','fulfilment','addressToConfirm','canPublish','canEditRecipientName','canEditDeliveryPrice','canAcknowledge','pendingVersion','publishedVersion','lastChange'];
 if(!exact(value,['version','data'])||!revision(value.version))throw new OrderReadError('invalid_response');
 const raw=value.data;
 const optional=[...publishedOrderPriceKeys,'goodsPricing','reviewChanges'].filter(key=>!!raw&&typeof raw==='object'&&Object.hasOwn(raw,key));
 if(!exact(value.data,[...dataKeys,...optional])||
  value.data.id!==id||!isUuid(id)||!exact(value.data.fields,['recipientName','address','deliveryMinor'])||
  !text(value.data.fields.recipientName,240)||!text(value.data.fields.address,1000)||!(value.data.fields.deliveryMinor===null||money(value.data.fields.deliveryMinor))||
  !['pickup','delivery'].includes(value.data.fulfilment as string)||typeof value.data.addressToConfirm!=='boolean'||
  typeof value.data.canPublish!=='boolean'||typeof value.data.canEditRecipientName!=='boolean'||
  typeof value.data.canEditDeliveryPrice!=='boolean'||typeof value.data.canAcknowledge!=='boolean'||
  !validOrderPriceBasis(value.data)||
  value.data.goodsPriceRevision!==undefined&&!Object.hasOwn(value.data,'goodsPricing')||
  Object.hasOwn(value.data,'goodsPricing')&&(!goodsPricing(value.data.goodsPricing)||
   value.data.goodsPricing.modified!==(value.data.goodsPriceRevision!==undefined)||
   value.data.goodsPricing.editableLineIds.length>0&&value.data.canPublish!==true)||
  value.data.deliveryPriceRevision!==undefined&&value.data.fields.deliveryMinor===null||
  typeof value.data.priceBasisRevision==='number'&&value.data.priceBasisRevision>0&&
   (!revision(value.data.publishedVersion)||value.data.priceBasisRevision>value.data.publishedVersion)||
  !published(value.data.publishedVersion,value.version)||!published(value.data.pendingVersion,value.version)||
  value.data.pendingVersion!==null&&value.data.pendingVersion!==value.data.publishedVersion||
  value.data.canAcknowledge===true&&value.data.pendingVersion===null)throw new OrderReadError('invalid_response');
 const last=value.data.lastChange,keys=['recipientName','address','deliveryMinor','linePrice'];
 if(last===null?value.data.publishedVersion!==null:
  !exact(last,['version','actorId','occurredAt','fields'])||last.version!==value.data.publishedVersion||!isUuid(last.actorId)||
  typeof last.occurredAt!=='string'||!Number.isFinite(Date.parse(last.occurredAt))||!Array.isArray(last.fields)||
  last.fields.includes('linePrice')&&last.version!==value.data.goodsPriceRevision||
  !last.fields.length||last.fields.some((key,index,all)=>typeof key!=='string'||!keys.includes(key)||index>0&&keys.indexOf(key)<=keys.indexOf(all[index-1])))
  throw new OrderReadError('invalid_response');
 const view=value as ConfirmedChanges;
 if(!validReviewChanges(view.data))throw new OrderReadError('invalid_response');
 return view;
}

export function validChangeReceipt(command:EditorCommand,data:Record<string,unknown>,version:number,outcome:string):boolean{
 if(!exact(data,['publishedVersion','acknowledgedVersion'])||!published(data.publishedVersion,version)||!published(data.acknowledgedVersion,version))return false;
 if(outcome!=='applied')return true;
 return command.type==='order.change.publish'?data.publishedVersion===version&&data.acknowledgedVersion===null:
  command.type==='order.change.acknowledge'&&data.publishedVersion===command.payload.publishedVersion&&data.acknowledgedVersion===command.payload.publishedVersion;
}
