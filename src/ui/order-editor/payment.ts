import {exact,isUuid} from '../../customers/schema.js';
import {OrderReadError} from '../../orders/client-reads.js';
import {publishedOrderPriceKeys,validOrderPriceBasis} from '../../orders/price-basis.js';
import type {PublishedOrderPrice} from '../../orders/price-basis.js';
import type {Method} from '../../money/schema.js';

type Part = Readonly<{dueMinor:string|null;allocatedMinor:string;remainingMinor:string|null}>;
export type OrderPaymentView = Readonly<PublishedOrderPrice&{
 orderId:string;orderVersion:number;ledgerVersion:number;refundableMinor?:string;canRecord:boolean;canRecordCash:boolean;
 goods:Part;delivery:Part;totalDueMinor:string|null;remainingMinor:string|null;overpaidMinor:string|null;
 receivedMinor:string;refundedMinor:string;netMinor:string;unallocatedMinor:string;paid:boolean;
 lastFact:Readonly<{direction:'payment'|'refund';amountMinor:string;method:Method;verificationBasis:string;recordedAt:string}>|null;
}>;
type PaymentFact=NonNullable<OrderPaymentView['lastFact']>;
export type PaymentHistory=Readonly<{facts:readonly Readonly<PaymentFact&{version:number;action:'record'|'correction'}>[];hasMore:boolean}>;
export type PaymentInput=Readonly<{goodsMinor:string;deliveryMinor:string;method:Method;verificationBasis:string}>;
export type OrderRefundView=Readonly<{
 orderId:string;orderVersion:number;ledgerVersion:number;refundableMinor:string;canRecordCash:boolean;
 payments:readonly Readonly<{paymentId:string;method:Method;refundableMinor:string}>[];
}&({kind:'overpayment';priceRevision:number}|{kind:'cancellation'})>;
export type RefundInput=Readonly<{paymentId:string;amountMinor:string;method:Method;verificationBasis:string}>;
export const paymentMethods:Readonly<Record<Method,string>>={cash:'Наличные',card:'Карта',qr:'QR',transfer:'Перевод'};
export const isPaymentMethod=(value:unknown):value is Method=>typeof value==='string'&&Object.hasOwn(paymentMethods,value);
export function canUsePaymentMethod(view:{canRecordCash:boolean},value:unknown):value is Method{
 return isPaymentMethod(value)&&(value!=='cash'||view.canRecordCash);
}
// Sums can exceed the individual SQLite amount limit. Keep the decimal representation exact.
const amount=(value:unknown):value is string=>typeof value==='string'&&/^(0|[1-9][0-9]{0,27})$/.test(value);
const maybe=(value:unknown)=>value===null||amount(value);
function part(value:unknown,nullable:boolean):value is Part {
 return exact(value,['dueMinor','allocatedMinor','remainingMinor'])&&amount(value.allocatedMinor)&&
  (nullable&&value.dueMinor===null?value.remainingMinor===null&&value.allocatedMinor==='0':
   amount(value.dueMinor)&&maybe(value.remainingMinor));
}
export function readOrderPayment(value:unknown,id:string,orderVersion:number):OrderPaymentView {
 const keys=['orderId','orderVersion','ledgerVersion','canRecord','canRecordCash','goods','delivery','totalDueMinor','remainingMinor',
  'overpaidMinor','receivedMinor','refundedMinor','netMinor','unallocatedMinor','paid','lastFact'];
 const optional=[...publishedOrderPriceKeys,'refundableMinor']
  .filter(key=>!!value&&typeof value==='object'&&Object.hasOwn(value,key));
 if(!exact(value,[...keys,...optional])||
  !validOrderPriceBasis(value)||
  Object.hasOwn(value,'refundableMinor')&&(!amount(value.refundableMinor)||value.priceBasisRevision===undefined)||
  value.orderId!==id||value.orderVersion!==orderVersion||!Number.isSafeInteger(value.ledgerVersion)||Number(value.ledgerVersion)<0||
  typeof value.canRecord!=='boolean'||typeof value.canRecordCash!=='boolean'||(value.canRecordCash&&!value.canRecord)||
  typeof value.paid!=='boolean'||!part(value.goods,false)||!part(value.delivery,true)||value.deliveryPriceRevision!==undefined&&value.delivery.dueMinor===null||
  !maybe(value.totalDueMinor)||!maybe(value.remainingMinor)||!maybe(value.overpaidMinor)||!amount(value.receivedMinor)||
  !amount(value.refundedMinor)||typeof value.netMinor!=='string'||!(/^(0|-?[1-9][0-9]{0,27})$/).test(value.netMinor)||
  !amount(value.unallocatedMinor)||BigInt(value.receivedMinor)-BigInt(value.refundedMinor)!==BigInt(value.netMinor)||
  (value.delivery.dueMinor===null)!==(value.totalDueMinor===null)||value.paid&&(value.delivery.dueMinor===null||value.remainingMinor!=='0')||
  (value.ledgerVersion===0)!==(value.lastFact===null))throw new OrderReadError('invalid_response');
 const fact=value.lastFact;
 if(fact!==null&&(!exact(fact,['direction','amountMinor','method','verificationBasis','recordedAt'])||
  !['payment','refund'].includes(String(fact.direction))||!amount(fact.amountMinor)||!isPaymentMethod(fact.method)||
  typeof fact.verificationBasis!=='string'||fact.verificationBasis.length>1000||
  typeof fact.recordedAt!=='string'||!Number.isFinite(Date.parse(fact.recordedAt))))throw new OrderReadError('invalid_response');
 const view=value as OrderPaymentView;
 Object.freeze(view.goods);Object.freeze(view.delivery);
 if(view.lastFact)Object.freeze(view.lastFact);
 return Object.freeze(view);
}

export function readOrderRefund(value:unknown,view:OrderPaymentView,kind:OrderRefundView['kind']):OrderRefundView{
 const keys=['orderId','orderVersion','ledgerVersion','refundableMinor','canRecordCash','payments'];
 if(!exact(value,kind==='overpayment'?[...keys,'priceRevision']:[...keys,'receivedMinor','refundedMinor'])||
  value.orderId!==view.orderId||value.orderVersion!==view.orderVersion||value.ledgerVersion!==view.ledgerVersion||
  (kind==='overpayment'?
   !Number.isSafeInteger(value.priceRevision)||Number(value.priceRevision)<0||
   value.priceRevision!==view.priceBasisRevision||value.refundableMinor!==view.refundableMinor:
   value.receivedMinor!==view.receivedMinor||value.refundedMinor!==view.refundedMinor||value.refundableMinor!==view.netMinor)||
  !amount(value.refundableMinor)||typeof value.canRecordCash!=='boolean'||!Array.isArray(value.payments)||
  (value.refundableMinor==='0')!==(value.payments.length===0))throw new OrderReadError('invalid_response');
 const ids=new Set<string>();
 for(const payment of value.payments){
  if(!exact(payment,['paymentId','method','refundableMinor'])||!isUuid(payment.paymentId)||ids.has(payment.paymentId)||
   !isPaymentMethod(payment.method)||!amount(payment.refundableMinor)||payment.refundableMinor==='0')throw new OrderReadError('invalid_response');
  ids.add(payment.paymentId);
  Object.freeze(payment);
 }
 Object.freeze(value.payments);
 return Object.freeze({...value,kind}) as OrderRefundView;
}

export function readPaymentHistory(value:unknown,view:OrderPaymentView,after:number):PaymentHistory{
 if(!exact(value,['orderId','orderVersion','ledgerVersion','facts','hasMore'])||value.orderId!==view.orderId||
  value.orderVersion!==view.orderVersion||value.ledgerVersion!==view.ledgerVersion||!Array.isArray(value.facts)||
  value.facts.length>100||typeof value.hasMore!=='boolean'||value.hasMore&&value.facts.length!==100)
  throw new OrderReadError('invalid_response');
 let previous=after;
 for(const entry of value.facts){
  if(!exact(entry,['version','action','direction','amountMinor','method','verificationBasis','recordedAt'])||
   !Number.isSafeInteger(entry.version)||Number(entry.version)!==previous+1||Number(entry.version)>view.ledgerVersion||
   !['record','correction'].includes(String(entry.action))||!['payment','refund'].includes(String(entry.direction))||
   !amount(entry.amountMinor)||!isPaymentMethod(entry.method)||typeof entry.verificationBasis!=='string'||
   entry.verificationBasis.length>1000||typeof entry.recordedAt!=='string'||!Number.isFinite(Date.parse(entry.recordedAt)))
   throw new OrderReadError('invalid_response');
  previous=Number(entry.version);
  Object.freeze(entry);
 }
 if(value.hasMore!==(previous<view.ledgerVersion))throw new OrderReadError('invalid_response');
 return Object.freeze({facts:Object.freeze(value.facts),hasMore:value.hasMore});
}
