import {readDistrict} from './district.js';
import type {DistrictContext} from './district.js';
import {requestSignal} from '../request-signal.js';
import type {ShellContext} from '../shell/workspace.js';
import type {VerifiedOrderScope} from '../../orders/client-session.js';
import {orderClientScope} from '../../orders/client-scope.js';
import {OrderReadError} from '../../orders/client-reads.js';
import type {OrderCustomerContactState} from '../../orders/client-reads.js';
import {OrderCommandTransport,prepareCreateOrder,prepareCancelOrder} from '../../orders/client.js';
import type {PreparedOrderCommand,OrderSnapshot} from '../../orders/client.js';
import {RecipientCommandTransport,prepareRecipientCommand,copyRecipientInput} from '../../orders/validation/recipient-client.js';
import type {PreparedRecipientCommand} from '../../orders/validation/recipient-client.js';
import type {RecipientInput} from '../../orders/validation/recipient.js';
import {requestedExactDeliveryTime,sameExactDeliveryTime,validRequirementsInput} from '../../orders/validation/requirements.js';
import type {RequirementsInput} from '../../orders/validation/requirements.js';
import {isUuid,normalizePhone,textField} from '../../customers/schema.js';
import {pricedTotal} from '../../contracts/values.mjs';
import {parseRubles} from '../settings/fields.js';
import {OrderEditorApi,freeze,readCalculation,readPolicy,readDeliveryOptions,readCatalogOptions,validCatalogPrice} from './client.js';
import type {EditorCurrent,EditorCommand,Calculation,EditorResult,PricedItem,ReadyOptionPage,DeliveryOption,CatalogPrice,CatalogOptionPage} from './client.js';
import type {OrderPricingPolicy} from '../../orders/pricing/policy.js';
import {readOrderPlacement} from '../order-summary/order-placement.js';
import type {OrderPlacementState} from '../order-summary/order-placement.js';

import {canRequestExecution,executionActions,executionPayload,readExecution,readExecutionHistory} from './execution.js';
import type {Execution,ExecutionAction,ExecutionHistory,ExecutionInput} from './execution.js';
import {canUsePaymentMethod,readOrderRefund,readOrderPayment,readPaymentHistory} from './payment.js';
import type {OrderPaymentView,PaymentHistory,PaymentInput,OrderRefundView,RefundInput} from './payment.js';
import {readAssembledHolds} from './assembled-holds.js';
import type {AssembledHolds} from './assembled-holds.js';
import {readCourierExpense,readCourierExpenseEditContext} from './courier-expense.js';
import type {CourierExpense} from './courier-expense.js';
import {money,readConfirmedChanges} from './confirmed-changes.js';
import type {ChangeFields,ConfirmedChanges} from './confirmed-changes.js';
import {readReadiness} from './readiness.js';
import type {Readiness} from './readiness-panel.js';

type Lease=Readonly<object>;
export type EditorSection='customer'|'recipient'|'items'|'fulfilment'|'payment'|'summary';
export type ItemInput=Readonly<{lineId:string;kind:'bouquet'|'composition';title:string;description:string;quantity:string;price:string;
 postcard:'none'|'text'|'without_text';postcardText:string;referenceDraft?:true;catalog?:CatalogPrice|null}>;
export type EditorInput=Readonly<{recipient:RecipientInput;requirements:RequirementsInput;items:readonly ItemInput[];discount:string;delivery:string;deliveryPrice?:string|null;removeRecipientPhone?:boolean}>;
export type DiscountProposal=Readonly<{value:string}>;
type CatalogChoice=Readonly<Pick<CatalogPrice,'cardId'|'variantId'|'priceVersion'>&{lineId:string}>;
type LinePriceInput=Readonly<{lineId:string;rawPrice:string}>;
type LinePriceDraft=LinePriceInput&Readonly<{orderId:string}>;
type LinePriceConflictDrafts=Readonly<{orderId:string;minimumVersion:number;lines:readonly LinePriceInput[]}>;
type Pending=Readonly<{command:EditorCommand;body:string;order:PreparedOrderCommand|null;recipient:PreparedRecipientCommand|null;
 items:readonly PricedItem[]|null;variants?:readonly CatalogChoice[];previousUnknown:boolean;keepCommonChat?:boolean;courierPlacementView?:number;
 linePriceDraft?:LinePriceDraft|null}>;
export type EditorState=Readonly<{phase:'inactive'|'closed'|'loading'|'editing'|'saving'|'unknown'|'conflict'|'error'|'needs_reload'|'cancel'|'price'|'denied'|'disposed';
 district:DistrictContext|null;districtStatus:'loading'|'unavailable'|'stale'|null;section:EditorSection;current:EditorCurrent|null;loadingChatCustomerId:string|null;execution:Execution|null;executionHistory:ExecutionHistory|null;readiness:Readiness|null;payment:OrderPaymentView|null;paymentHistory:PaymentHistory|null;refund:OrderRefundView|null;refundStatus:'loading'|'unavailable'|null;assembledHolds:AssembledHolds|null;courierExpense:CourierExpense|null;confirmedChanges:ConfirmedChanges|null;confirmedChangesStatus:'loading'|'unavailable'|null;input:EditorInput|null;dirty:readonly string[];number:string;
 linePriceConflictDrafts:LinePriceConflictDrafts|null;calculation:Calculation|null;cancelReason:string;cancelComment:string;issue:string|null;lastAction:string|null;
 contact:Readonly<{state:'loading'|'unavailable'|'denied'}|{state:'visible';phone:string;visibleUntil:number}>|null;
 orderLocations:OrderPlacementState|null;readyOptions:ReadyOptionPage|null;readyOptionsStatus:'loading'|'unavailable'|null;readyPaymentUnavailable:boolean;
 deliveryOptions:Readonly<{date:string;rows:readonly DeliveryOption[]}>|null;deliveryOptionsStatus:'loading'|'unavailable'|null;
 catalogOptions:CatalogOptionPage|null;catalogOptionsStatus:'loading'|'unavailable'|null;
 drafts:readonly OrderSnapshot[];hasMore:boolean;policy:OrderPricingPolicy|null;discountProposal:DiscountProposal|null}>;
const initial=(phase:EditorState['phase']):EditorState=>freeze({phase,district:null,districtStatus:null,section:'customer',current:null,loadingChatCustomerId:null,execution:null,executionHistory:null,readiness:null,payment:null,paymentHistory:null,refund:null,refundStatus:null,assembledHolds:null,courierExpense:null,confirmedChanges:null,confirmedChangesStatus:null,input:null,dirty:[],number:'',
 linePriceConflictDrafts:null,calculation:null,cancelReason:'',cancelComment:'',issue:null,lastAction:null,contact:null,orderLocations:null,readyOptions:null,readyOptionsStatus:null,readyPaymentUnavailable:false,deliveryOptions:null,deliveryOptionsStatus:null,catalogOptions:null,catalogOptionsStatus:null,drafts:[],hasMore:false,policy:null,discountProposal:null});
const hidden=initial('inactive');
function keepLinePriceDrafts(drafts:LinePriceConflictDrafts,keep:(line:LinePriceInput)=>boolean):LinePriceConflictDrafts|null{
 const lines=drafts.lines.filter(keep);
 return lines.length===drafts.lines.length?drafts:lines.length?{...drafts,lines}:null;
}
const isCustomerPhoneCommand=(type:string)=>type==='order.customer.contact.add'||type==='order.customer.phone.correct';
const blankRecipient=():RecipientInput=>({isCustomer:null,name:'',phone:'',contactViaCustomer:false,fulfilment:null,address:'',addressToConfirm:false});
const blankRequirements=():RequirementsInput=>({channel:'',date:'',timeMode:null,timeFrom:'',timeTo:'',paymentCondition:null,paymentExceptionConfirmed:false});
const rubles=(minor:string)=>`${BigInt(minor)/100n},${String(BigInt(minor)%100n).padStart(2,'0')}`;
function withSavedLines(items:readonly ItemInput[],current:EditorCurrent):readonly ItemInput[]{
 const draftIds=new Set((current.inboxReferences??[]).filter(row=>row.draft).map(row=>row.lineId));
 const pricedIds=new Set(current.pricing?.items.map(item=>item.lineId));
 const included=items.filter(item=>!current.readyBouquets?.releasedLineIds.includes(item.lineId)&&
  (!item.referenceDraft||draftIds.has(item.lineId)||pricedIds.has(item.lineId)));
 const missing:ItemInput[]=(current.readyBouquets?.items??[]).filter(row=>!included.some(item=>item.lineId===row.lineId))
  .map(row=>({lineId:row.lineId,kind:'bouquet',title:row.name,description:row.name,quantity:'1',price:rubles(row.totalMinor),
   postcard:'none',postcardText:''}));
 const pending:ItemInput[]=(current.inboxReferences??[]).filter(row=>row.draft&&!included.some(item=>item.lineId===row.lineId)&&
  !missing.some(item=>item.lineId===row.lineId)).map(({lineId})=>({lineId,kind:'bouquet',title:'',description:'',quantity:'',price:'',
   postcard:'none',postcardText:'',referenceDraft:true}));
 return included.length===items.length&&missing.length===0&&pending.length===0?items:[...included,...missing,...pending];
}
const inputOf=(current:EditorCurrent):EditorInput=>{
 const delivery=current.pricing?.calculation.deliveryTariff,agreed=delivery&&'kind'in delivery&&delivery.kind==='agreed'?delivery:null;
 const requirements=current.requirements.input??blankRequirements();
 const eligiblePrice=agreed&&(agreed.exactTime?current.requirements.exactTimePriceVerified:requirements.timeMode!=='exact');
 return freeze({recipient:current.recipient.recipient?.input??blankRecipient(),
 requirements,items:withSavedLines(current.pricing?.items.map((item,index):ItemInput=>{
  const line=current.pricing!.calculation.snapshot.lines[index]!;
  const catalog=current.catalogPrices?.find(row=>row.lineId===item.lineId);
  return {...item,...(catalog?{catalog}:{}),quantity:line.quantity,price:rubles(line.unitPriceMinor),postcard:line.postcard?(line.postcard.withoutText?'without_text':'text'):'none',postcardText:line.postcard?.text??''};
 })??[],current),discount:current.pricing?.calculation.snapshot.discountPercent?String(current.pricing.calculation.snapshot.discountPercent):'',
 delivery:agreed?.suggestedTariff?.code??(delivery&&'code'in delivery?delivery.code:''),...(eligiblePrice?{deliveryPrice:rubles(agreed.priceMinor)}:{})});
};
const waiting=(phase:EditorState['phase'])=>['saving','loading','unknown'].includes(phase);

// One consumer owned by Workspace. React receives actions only, never lifecycle authority.
export class OrderEditorSession{
 readonly actions;
 #scope:ReturnType<typeof orderClientScope>;
 #priceRight:boolean;
 #refundRight:boolean;
 #canAssemble:boolean;
 #contactRight:boolean;
 #customerContactRight:boolean;
 #locationRight:boolean;
 #courierRead:boolean;
 #courierWrite:boolean;
 #districtRequest:AbortController|null=null;
 #locationsRequest:AbortController|null=null;
 #contactRequest:AbortController|null=null;
 #readyOptionsRequest:AbortController|null=null;
 #deliveryOptionsRequest:AbortController|null=null;
 #changesRequest:AbortController|null=null;
 #refundRequest:AbortController|null=null;
 #readyPaymentDeadline:{current:EditorCurrent;time:number}|null=null;
 #contactTimer:ReturnType<typeof setTimeout>|null=null;
 #api:OrderEditorApi;
 #orders:OrderCommandTransport;
 #recipients:RecipientCommandTransport;
 #state:EditorState=initial('inactive');
 #recovery:EditorState|null=null;
 #pending:Pending|null=null;
 #pricedItems:Readonly<{items:readonly PricedItem[];variants:readonly CatalogChoice[]}>|null=null;
 #catalogRequest:AbortController|null=null;
 #catalogRight:boolean;
 #discount:{proposal:DiscountProposal;input:EditorInput;current:EditorCurrent;policy:OrderPricingPolicy;lease:Lease;turn:number;ready:boolean}|null=null;
 #target:string|null=null;
 #openChat:{ customerId: string; conversationId: string }|null=null;
 #lease:Lease|null=null;
 #revision:number|null=null;
 #terminal=false;
 #checking=false;
 #request:AbortController|null=null;
 #readinessFloors=new Map<string,number>();
 #invoked=false;
 #turn=0;
 #placementView=0;
 #readyReleaseGeneration=0;
 #readyReleaseView=-1;
 #listeners=new Set<()=>void>();
 constructor(context:ShellContext,private readonly denied:()=>void,private readonly verified:()=>VerifiedOrderScope|null,
  fetcher:typeof fetch=(path,init)=>globalThis.fetch(path,init)){
  this.#scope=orderClientScope(context);this.#priceRight=context.access.permissions.includes('prices.write');
  this.#catalogRight=context.location.kind==='store'&&['section.stock','stock.read'].every(right=>context.access.permissions.includes(right));
  this.#refundRight=this.#scope.canRead&&context.access.permissions.includes('payments.refund');
  this.#contactRight=context.access.permissions.includes('orders.recipient.contact.read');
  this.#customerContactRight=['section.chat','chat.read'].every(right=>context.access.permissions.includes(right));
  this.#locationRight=this.#scope.canRead&&['section.stock','stock.read','bouquets.read'].every(permission=>context.access.permissions.includes(permission));
  this.#canAssemble=context.access.permissions.includes('bouquets.assemble');
  this.#courierRead=context.access.permissions.includes('delivery.courierExpense.read');
  this.#courierWrite=context.access.permissions.includes('delivery.courierExpense.write');
  this.#api=new OrderEditorApi(fetcher);this.#orders=new OrderCommandTransport(fetcher);this.#recipients=new RecipientCommandTransport(fetcher);
  const owner=this;
  this.actions=Object.freeze({get snapshot(){return owner.snapshot;},get lease(){return owner.lease;},
   get chatCustomerId(){const state=owner.snapshot;
    return state.phase==='loading'?state.loadingChatCustomerId:state.current?.order.data.customerId??null;},
   get canWrite(){return owner.#scope.canCreate;},
   get canCancel(){return owner.#scope.canCancel;},get canPrice(){return owner.#scope.canCreate&&owner.#priceRight;},
   get canUseCatalog(){return owner.#scope.canCreate&&owner.#priceRight&&owner.#catalogRight;},
   loadCatalogOptions:(lease:Lease|null,next=false)=>this.loadCatalogOptions(lease,next),
   selectCatalogVariant:(lineId:string,selection:string,lease:Lease|null)=>this.selectCatalogVariant(lineId,selection,lease),
   get canReadContact(){return owner.#contactRight;},
   get canUseCustomerContact(){return owner.#customerContactRight&&(owner.#scope.canCreate||owner.#contactRight);},
   get canUseBuyerPhone(){return owner.#scope.canCreate||owner.#contactRight;},
   get canReadLocations(){return owner.#locationRight;},
   get canReserveBouquets(){return owner.#locationRight&&owner.#scope.canCreate;},
   get returnableReadyLineIds(){return owner.#readyReleaseGeneration===owner.#readyReleaseView?owner.snapshot.current?.readyBouquets?.returnableLineIds??[]:[];},
   get actorId(){return owner.#scope.actorId;},
   get canExecute(){return owner.#scope.canCreate&&owner.#canAssemble;},subscribe:this.subscribe,
   get canReadCourierExpense(){return owner.#courierRead;},get canWriteCourierExpense(){return owner.#courierWrite;},
   loadDistrict:(lease:Lease|null)=>this.loadDistrict(lease),
   decideDistrict:(view:DistrictContext,decision:'confirm'|'revoke',code:string,lease:Lease|null)=>this.decideDistrict(view,decision,code,lease),
   loadCourierExpense:(lease:Lease|null)=>this.loadCourierExpense(lease),
   setCourierExpense:(view:CourierExpense,amount:string|null,lease:Lease|null)=>this.setCourierExpense(view,amount,lease),
   loadConfirmedChanges:(lease:Lease|null)=>this.loadConfirmedChanges(lease),
   publishChanges:(view:ConfirmedChanges,changes:ChangeFields,lease:Lease|null,rawLinePrice?:string)=>this.publishChanges(view,changes,lease,rawLinePrice),
   discardLinePriceConflictDraft:(lineId:string,lease:Lease|null)=>this.discardLinePriceConflictDraft(lineId,lease),
   acknowledgeChanges:(view:ConfirmedChanges,lease:Lease|null)=>this.acknowledgeChanges(view,lease),
   loadExecution:(lease:Lease|null)=>this.loadExecution(lease),
   loadReadiness:(lease:Lease|null)=>this.loadReadiness(lease),
   confirmReadiness:(view:Readiness,photo:boolean,lease:Lease|null)=>this.confirmReadiness(view,photo,lease),
   reopenReadiness:(view:Readiness,reason:string,lease:Lease|null)=>this.reopenReadiness(view,reason,lease),
   loadExecutionHistory:(lease:Lease|null,next=false)=>this.loadExecutionHistory(lease,next),
   loadPayment:(lease:Lease|null)=>this.loadPayment(lease),
   refundKind:(view:OrderPaymentView)=>this.#refundKind(view),
   canUseMoney:(view:OrderPaymentView)=>this.#moneyViewCurrent(view),
   loadRefund:(payment:OrderPaymentView,lease:Lease|null)=>this.loadRefund(payment,lease),
   closeRefund:(lease:Lease|null)=>{if(this.#allowed(lease)&&this.#state.phase==='editing'){this.#clearRefund();this.#notify();}},
   recordRefund:(view:OrderRefundView,input:RefundInput,lease:Lease|null)=>this.recordRefund(view,input,lease),
   loadPaymentHistory:(lease:Lease|null,next=false)=>this.loadPaymentHistory(lease,next),
   recordPayment:(view:OrderPaymentView,input:PaymentInput,lease:Lease|null)=>this.recordPayment(view,input,lease),
   confirmExecution:(type:ExecutionAction,view:Execution,input:ExecutionInput,lease:Lease|null)=>this.confirmExecution(type,view,input,lease),
   loadLocations:(current:EditorCurrent,lease:Lease|null,next=false)=>this.loadLocations(current,lease,next),
   get canCheckRecipientReceipt(){return owner.#pending?.command.type==='order.recipient.update.v2';},
   create:(customerId:string|null,lease:Lease|null)=>this.create(customerId,lease),
   createFromChat:(customerId:string,conversationId:string,lease:Lease|null)=>this.#create(customerId,lease,null,conversationId),
   createForCustomer:(current:EditorCurrent,lease:Lease|null)=>this.createForCustomer(current,lease),open:(number:string,lease:Lease|null)=>this.open(number,lease),
   openFromChat:(number:string,customerId:string,conversationId:string,lease:Lease|null)=>this.open(number,lease,{customerId,conversationId}),
   reload:(lease:Lease|null)=>this.reload(lease),drafts:(after:number,lease:Lease|null)=>this.drafts(after,lease),
   editRecipient:(input:RecipientInput,lease:Lease|null)=>this.editRecipient(input,lease),editRequirements:(input:RequirementsInput,lease:Lease|null)=>this.editRequirements(input,lease),
   loadDeliveryOptions:(lease:Lease|null)=>this.loadDeliveryOptions(lease),
   editItems:(items:readonly ItemInput[],discount:string,delivery:string,lease:Lease|null)=>this.editItems(items,discount,delivery,lease),
   editDeliveryPrice:(value:string|null,lease:Lease|null)=>this.editDeliveryPrice(value,lease),
   proposeDiscount:(value:string,lease:Lease|null)=>this.proposeDiscount(value,lease),
   confirmDiscount:(proposal:DiscountProposal,lease:Lease|null)=>this.confirmDiscount(proposal,lease),
   cancelDiscount:(proposal:DiscountProposal,lease:Lease|null)=>this.cancelDiscount(proposal,lease),
   saveRecipient:(lease:Lease|null)=>this.saveRecipient(lease),saveRequirements:(lease:Lease|null)=>this.saveRequirements(lease),
   revealContact:(lease:Lease|null)=>this.revealContact(lease),hideContact:(lease:Lease|null)=>this.hideContact(lease),
   customerContactState:(lease:Lease|null,signal:AbortSignal,correction=false)=>this.customerContactState(lease,signal,correction),
   revealCustomerContact:(view:OrderCustomerContactState,lease:Lease|null,signal:AbortSignal,correction=false)=>this.revealCustomerContact(view,lease,signal,correction),
   addCustomerContact:(view:OrderCustomerContactState,phone:string,lease:Lease|null,correction=false)=>this.addCustomerContact(view,phone,lease,correction),
   removeRecipientPhone:(remove:boolean,lease:Lease|null)=>this.removeRecipientPhone(remove,lease),
   saveCustomer:(customerId:string|null,lease:Lease|null)=>this.saveCustomer(customerId,lease),
   loadPolicy:(lease:Lease|null)=>this.loadPolicy(lease),
   readyOptions:(lease:Lease|null,next=false)=>this.readyOptions(lease,next),
   readyPaymentDelay:(current:EditorCurrent,lease:Lease|null)=>this.readyPaymentDelay(current,lease),
   refreshReadyPayment:(current:EditorCurrent,lease:Lease|null,signal:AbortSignal,last=false)=>this.refreshReadyPayment(current,lease,signal,last),
   reserveBouquet:(id:string,lease:Lease|null)=>this.reserveBouquet(id,lease),
   releaseBouquet:(lineId:string,lease:Lease|null)=>this.releaseBouquet(lineId,lease),
   discardReferenceLine:(lineId:string,lease:Lease|null)=>this.discardReferenceLine(lineId,lease),
   loadAssembledHolds:(lease:Lease|null,next=false)=>this.loadAssembledHolds(lease,next),
   releaseAssembledBouquet:(bouquetId:string,lease:Lease|null)=>this.releaseAssembledBouquet(bouquetId,lease),
   calculate:(lease:Lease|null)=>this.calculate(lease),applyPrice:(lease:Lease|null)=>this.applyPrice(lease),finish:(lease:Lease|null)=>this.finish(lease),
   beginCancel:(lease:Lease|null)=>this.beginCancel(lease),cancelInput:(reason:string,comment:string,lease:Lease|null)=>this.cancelInput(reason,comment,lease),
   confirmCancel:(lease:Lease|null)=>this.confirmCancel(lease),back:(lease:Lease|null)=>this.back(lease),retry:(lease:Lease|null)=>this.retry(lease),
   checkRecipientReceipt:(lease:Lease|null)=>this.checkRecipientReceipt(lease),
   inspectCurrentAfterUnknown:(lease:Lease|null)=>this.inspectCurrentAfterUnknown(lease),
   section:(section:EditorSection,lease:Lease|null)=>this.section(section,lease),number:(value:string,lease:Lease|null)=>this.number(value,lease),
   useCurrent:(lease:Lease|null)=>this.useCurrent(lease),close:(lease:Lease|null)=>this.close(lease)});
 }
 #sync():number|null{
  if(this.#terminal||this.#checking)return null;
  const turn=this.#turn;this.#checking=true;let current:VerifiedOrderScope|null=null;
  try{current=this.verified();if(current&&(!Number.isSafeInteger(current.revision)||current.revision<0||orderClientScope(current.context).key!==this.#scope.key)){
   this.dispose();return null;}
  }catch{current=null;}finally{this.#checking=false;}
  if(this.#terminal||this.#turn!==turn)return null;
  if(this.#lease&&(!current||this.#revision!==current.revision)){this.suspend();return null;}
  return current?.revision??null;
 }
 get lease():Lease|null{return this.#sync()!==null?this.#lease:null;}
 get snapshot():EditorState{if(this.#terminal)return this.#state;if(this.#sync()===null||!this.#lease)return hidden;
  if(this.#state.contact?.state==='visible'&&performance.now()>=this.#state.contact.visibleUntil)this.#clearContact();
  return this.#state;}
 subscribe=(listener:()=>void)=>{if(this.#terminal)return ()=>{};this.#listeners.add(listener);return ()=>{this.#listeners.delete(listener);};};
 #notify(){let failure:unknown;for(const listener of this.#listeners){try{listener();}catch(error){failure??=error;}}if(failure)throw failure;}
 #publish(patch:Partial<EditorState>){if(patch.phase&&patch.phase!=='editing'&&patch.phase!==this.#state.phase)this.#clearLocations();this.#state=freeze({...this.#state,...patch});this.#notify();}
 #allowed(lease:Lease|null){return this.#sync()!==null&&!!lease&&lease===this.#lease&&!this.#terminal&&this.#scope.canRead;}
 activate(){const revision=this.#sync();if(revision===null||this.#terminal||this.#lease)return;
  if(!this.#scope.canRead){this.#deny();return;}
  this.#revision=revision;this.#lease=Object.freeze({});
  this.#state=this.#recovery??initial('closed');this.#recovery=null;this.#notify();
 }
 suspend(){if(!this.#lease||this.#terminal)return;
  this.#clearContact();this.#clearLocations();this.#clearReadyOptions();this.#clearCatalogOptions();this.#clearDeliveryOptions();this.#clearDistrict();this.#clearChanges();this.#clearRefund();this.#readyPaymentDeadline=null;
  const previous=this.#state;
  const retryOpen=previous.phase==='error'&&previous.issue==='number_read';
  this.#discount=null;
  this.#recovery=freeze({...previous,current:null,loadingChatCustomerId:null,execution:null,executionHistory:null,readiness:null,payment:null,paymentHistory:null,refund:null,refundStatus:null,assembledHolds:null,courierExpense:null,confirmedChanges:null,confirmedChangesStatus:null,calculation:null,policy:null,drafts:[],hasMore:false,lastAction:null,
   phase:retryOpen?'error':this.#pending&&(this.#invoked||this.#pending.previousUnknown)?'unknown':this.#target?'needs_reload':'closed',
   issue:retryOpen?'number_read':null,discountProposal:null,linePriceConflictDrafts:null});
  if(this.#pending&&(this.#invoked||this.#pending.previousUnknown))this.#pending=freeze({...this.#pending,previousUnknown:true,linePriceDraft:null});else this.#pending=null;
  this.#pricedItems=null;this.#lease=null;this.#revision=null;this.#turn++;const request=this.#request;this.#request=null;this.#state=hidden;request?.abort();this.#notify();
 }
 #erase(phase:'disposed'|'denied'){this.#clearContact();this.#clearLocations();this.#clearReadyOptions();this.#clearCatalogOptions();this.#clearDeliveryOptions();this.#clearDistrict();this.#clearChanges();this.#clearRefund();this.#terminal=true;this.#lease=null;this.#revision=null;this.#recovery=null;this.#pending=null;this.#pricedItems=null;this.#discount=null;this.#target=null;this.#readinessFloors.clear();
  this.#turn++;const request=this.#request;this.#request=null;this.#readyPaymentDeadline=null;this.#state=initial(phase);request?.abort();this.#notify();}
 dispose(){if(this.#terminal&&this.#state.phase==='disposed')return;try{this.#erase('disposed');}finally{this.#listeners.clear();}}
 #deny(){if(this.#terminal)return;try{this.#erase('denied');}finally{this.denied();}}
 #editable(lease:Lease|null){return this.#allowed(lease)&&!this.#discount&&this.#scope.canCreate&&!!this.#state.current&&!!this.#state.input&&this.#state.current.order.data.stage==='draft'&&!waiting(this.#state.phase)&&!['cancel','price'].includes(this.#state.phase);}
 #clearLocations(){
  const request=this.#locationsRequest;this.#locationsRequest=null;
  if(this.#state.orderLocations)this.#state=freeze({...this.#state,orderLocations:null});
  request?.abort();
 }
 #clearDeliveryOptions(){const request=this.#deliveryOptionsRequest;this.#deliveryOptionsRequest=null;
  if(this.#state.deliveryOptions||this.#state.deliveryOptionsStatus)this.#state=freeze({...this.#state,deliveryOptions:null,deliveryOptionsStatus:null});request?.abort();}
 async loadDeliveryOptions(lease:Lease|null){
  if(!this.#allowed(lease)||!this.#target||this.#state.current?.order.data.stage!=='draft'||this.#state.input?.recipient.fulfilment!=='delivery'||this.#state.input.requirements.timeMode!=='interval')return;
  const date=this.#state.input.requirements.date,id=this.#target;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||date.startsWith('0000')||new Date(date+'T00:00:00Z').toJSON()?.slice(0,10)!==date)return;
  this.#clearDeliveryOptions();const request=new AbortController();this.#deliveryOptionsRequest=request;
  this.#publish({deliveryOptionsStatus:'loading'});
  const live=()=>this.#allowed(lease)&&this.#deliveryOptionsRequest===request&&this.#target===id&&this.#state.input?.requirements.date===date&&this.#state.input?.recipient.fulfilment==='delivery'&&this.#state.input.requirements.timeMode==='interval';
  try{const rows=await this.#api.get('/orders/'+id+'/delivery-intervals?date='+encodeURIComponent(date),requestSignal(request.signal,10000),readDeliveryOptions);
   if(!live())return;this.#deliveryOptionsRequest=null;this.#publish({deliveryOptions:{date,rows},deliveryOptionsStatus:null});
  }catch(error){if(!live())return;this.#deliveryOptionsRequest=null;if(error instanceof OrderReadError&&error.code==='denied'){this.#deny();return;}
   this.#publish({deliveryOptions:null,deliveryOptionsStatus:'unavailable'});}
 }
 enterOrders(){this.#readyReleaseGeneration++;}
 leaveOrders(){
  // An in-flight execution read may still hold the previous placement snapshot.
  this.#placementView++;
  this.#readyReleaseGeneration++;
  this.#clearLocations();this.#clearReadyOptions();this.#clearCatalogOptions();this.#clearDeliveryOptions();this.#clearDistrict();this.#clearChanges();this.#clearRefund();
  if(this.#state.courierExpense||this.#state.linePriceConflictDrafts)
   this.#state=freeze({...this.#state,courierExpense:null,linePriceConflictDrafts:null});
  if(this.#pending?.linePriceDraft)this.#pending=freeze({...this.#pending,linePriceDraft:null});
 }
 async loadLocations(current:EditorCurrent,lease:Lease|null,next=false){
  if(!this.#allowed(lease)||!this.#locationRight||this.#request||this.#locationsRequest||
   this.#state.current!==current||this.#state.phase!=='editing'||current.order.data.stage==='draft')return;
  const before=this.#state.orderLocations;
  const previous=next&&before?.state==='ready'?before.page:null,after=previous?.next??'';
  if(next&&!after)return;
  const request=new AbortController();this.#locationsRequest=request;
  const live=()=>this.#allowed(lease)&&this.#locationsRequest===request&&this.#state.current===current&&this.#state.phase==='editing';
  try{this.#publish({orderLocations:{state:'loading'}});}
  catch(error){
   if(this.#locationsRequest===request){this.#locationsRequest=null;this.#state=freeze({...this.#state,orderLocations:before});request.abort();}
   throw error;
  }
  if(!live())return;
  let result:OrderPlacementState;
  try{
   const {id,number}=current.order.data,version=current.order.version;
   const signal=requestSignal(request.signal, 10000);
   const page=await this.#api.get('/orders/'+id+'/locations?view=placement'+(after?'&after='+after:''),signal,
    value=>readOrderPlacement(value,{id,version,number},after));
   result={state:'ready',page:{rows:previous?[...previous.rows,...page.rows]:page.rows,next:page.next}};
  }catch(error){result={state:error instanceof OrderReadError&&error.code==='denied'?'denied':'unavailable'};}
  if(!live())return;
  this.#locationsRequest=null;
  this.#publish({orderLocations:result});
 }
 #clearContact(){
  this.#contactRequest?.abort();this.#contactRequest=null;
  if(this.#contactTimer!==null)clearTimeout(this.#contactTimer);this.#contactTimer=null;
  if(this.#state.contact)this.#state=freeze({...this.#state,contact:null});
 }
 hideContact(lease:Lease|null){if(this.#allowed(lease)){this.#clearContact();this.#notify();}}
 async revealContact(lease:Lease|null){
  if(!this.#allowed(lease)||!this.#contactRight||this.#request||this.#contactRequest||this.#state.section!=='recipient'||this.#state.dirty.includes('recipient'))return;
  const current=this.#state.current,version=current?.recipient.contactPolicy?.recipientVersion;
  if(!current||version==null||current.order.data.stage==='cancelled')return;
  this.#clearContact();
  const request=new AbortController();this.#contactRequest=request;
  const live=()=>this.#allowed(lease)&&this.#contactRequest===request&&this.#state.current===current&&this.#state.section==='recipient';
  const started=performance.now();
  this.#publish({contact:{state:'loading'}});
  if(!live())return;
  try{
   const contact=await this.#api.reads.recipientContact(current.order.data.id,version,request.signal);
   if(!live())return;
   const visibleUntil=started+contact.remainingMs,remaining=visibleUntil-performance.now();
   if(remaining<=0){this.#publish({contact:{state:'unavailable'}});return;}
   this.#contactTimer=setTimeout(()=>{this.#clearContact();this.#notify();},Math.min(remaining,2147483647));
   this.#publish({contact:{state:'visible',phone:contact.phone,visibleUntil}});
  }catch(error){if(live())this.#publish({contact:{state:error instanceof OrderReadError&&error.code==='denied'?'denied':'unavailable'}});}
  finally{if(this.#contactRequest===request)this.#contactRequest=null;}
 }
 #dropDiscount(){this.#discount=null;if(this.#state.discountProposal)this.#state=freeze({...this.#state,discountProposal:null});}
 #patchInput(input:EditorInput,dirty:string|readonly string[],lease:Lease|null,turn:number,before:EditorState){
  if(this.#turn!==turn||this.#state!==before||!this.#editable(lease)||this.#turn!==turn||this.#state!==before)return;
  this.#publish({input,dirty:[...new Set([...before.dirty,...(typeof dirty==='string'?[dirty]:dirty)])],calculation:null,phase:'editing',issue:null,lastAction:null});
 }
 editRecipient(input:RecipientInput,lease:Lease|null){if(!this.#editable(lease))return;this.#clearContact();if(input.fulfilment!==this.#state.input!.recipient.fulfilment)this.#clearDeliveryOptions();this.#clearDistrict();const before=this.#state,turn=this.#turn;
  const recipient=copyRecipientInput(input);
  const removeRecipientPhone=before.input!.removeRecipientPhone===true&&recipient.phone===''&&recipient.isCustomer===false&&recipient.name===before.input!.recipient.name;
  const resetInterval=recipient.fulfilment==='delivery'&&before.input!.recipient.fulfilment!=='delivery'&&before.input!.requirements.timeMode==='interval';
  const requirements=resetInterval?{...before.input!.requirements,timeFrom:'',timeTo:''}:before.input!.requirements;
  const resetPrice=requirements.timeMode==='exact'&&
   (recipient.address!==before.input!.recipient.address||recipient.addressToConfirm!==before.input!.recipient.addressToConfirm||
    recipient.fulfilment!==before.input!.recipient.fulfilment);
  this.#patchInput({...before.input!,recipient,requirements,...resetPrice?{deliveryPrice:null}:{},
   ...before.input!.removeRecipientPhone!==undefined?{removeRecipientPhone}:{}},resetInterval?['recipient','requirements']:'recipient',lease,turn,before);}
 removeRecipientPhone(remove:boolean,lease:Lease|null){
  if(!this.#editable(lease)||this.#state.current?.recipient.contactPolicy?.recipientVersion==null)return;
  const before=this.#state,input=before.input!;
  if(input.recipient.isCustomer!==false||input.recipient.phone!=='')return;
  this.#clearContact();this.#patchInput({...input,removeRecipientPhone:remove},'recipient',lease,this.#turn,this.#state);
 }
 editRequirements(input:RequirementsInput,lease:Lease|null){if(!this.#editable(lease))return;const dateChanged=input.date!==this.#state.input!.requirements.date;
  if(dateChanged||input.timeMode!==this.#state.input!.requirements.timeMode)this.#clearDeliveryOptions();this.#clearDistrict();const before=this.#state,turn=this.#turn,copied=structuredClone(input);
  const requirements=(dateChanged||before.input!.requirements.timeMode!=='interval')&&before.input!.recipient.fulfilment==='delivery'&&copied.timeMode==='interval'?{...copied,timeFrom:'',timeTo:''}:copied;
  if(!validRequirementsInput(requirements))throw Error('INVALID_ORDER_INPUT');
  const previous=before.input!.requirements;
  const resetPrice=(requirements.timeMode==='exact'||previous.timeMode==='exact')&&
   (requirements.timeMode!==previous.timeMode||requirements.date!==previous.date||requirements.timeFrom!==previous.timeFrom);
  this.#patchInput({...before.input!,requirements,...resetPrice?{deliveryPrice:null}:{}},'requirements',lease,turn,before);}
 editItems(items:readonly ItemInput[],discount:string,delivery:string,lease:Lease|null){if(!this.#editable(lease)||!this.#priceRight)return;
  if(discount!==this.#state.input!.discount)return; // Only explicit modal confirmation changes the effective discount.
  const before=this.#state,turn=this.#turn,copied=structuredClone(items);
  if(!Array.isArray(copied)||typeof discount!=='string'||discount.length>3||typeof delivery!=='string'||delivery.length>48||
   copied.some(i=>i.catalog!=null&&!validCatalogPrice(i.catalog)||!isUuid(i.lineId)||!['bouquet','composition'].includes(i.kind)||!['none','text','without_text'].includes(i.postcard)||
    typeof i.title!=='string'||i.title.length>200||typeof i.description!=='string'||i.description.length>4000||typeof i.quantity!=='string'||i.quantity.length>19||
    typeof i.price!=='string'||i.price.length>32||typeof i.postcardText!=='string'||i.postcardText.length>4000)||new Set(copied.map(i=>i.lineId)).size!==copied.length)throw Error('INVALID_ORDER_INPUT');
  const reserved=before.current!.readyBouquets?.items??[];
  if(reserved.some(row=>!copied.some(item=>item.lineId===row.lineId&&item.kind==='bouquet'&&item.quantity==='1')))return;
  this.#patchInput({...before.input!,items:copied,discount,delivery},'items',lease,turn,before);
 }
 editDeliveryPrice(value:string|null,lease:Lease|null){if(!this.#editable(lease)||!this.#priceRight)return;
  if(value!==null&&(typeof value!=='string'||value.length>32))throw Error('INVALID_ORDER_INPUT');
  const before=this.#state,turn=this.#turn;
  this.#patchInput({...before.input!,deliveryPrice:value},'items',lease,turn,before);
 }
 proposeDiscount(value:string,lease:Lease|null){
  if(!this.#allowed(lease)||!this.#scope.canCreate||!this.#priceRight||this.#discount||this.#request||!['editing','price'].includes(this.#state.phase))return;
  const before=this.#state,{input,current,policy}=before,turn=this.#turn;
  if(!input||!current||!policy||current.order.data.stage!=='draft'||typeof value!=='string'||value===input.discount||
   value!==''&&!policy.enabledDiscountPercentages.some(p=>String(p)===value))return;
  const proposal=freeze({value}),anchor={proposal,input,current,policy,lease:lease!,turn,ready:false};this.#discount=anchor;
  try{this.#publish({discountProposal:proposal});}catch(error){if(this.#discount===anchor){this.#discount=null;this.#state=before;}throw error;}
  if(this.#discount===anchor&&this.#turn===turn&&this.#state.input===input&&this.#state.current===current&&this.#state.policy===policy)anchor.ready=true;
 }
 confirmDiscount(proposal:DiscountProposal,lease:Lease|null){const anchor=this.#discount;
  if(!anchor||proposal!==anchor.proposal||!anchor.ready||!this.#allowed(lease)||this.#discount!==anchor||lease!==anchor.lease||this.#turn!==anchor.turn||
   this.#state.discountProposal!==proposal||this.#state.input!==anchor.input||this.#state.current!==anchor.current||this.#state.policy!==anchor.policy||
   !this.#scope.canCreate||!this.#priceRight||!['editing','price'].includes(this.#state.phase)||anchor.current.order.data.stage!=='draft')return;
  this.#discount=null;this.#pricedItems=null;
  this.#publish({discountProposal:null,input:{...anchor.input,discount:anchor.proposal.value},dirty:[...new Set([...this.#state.dirty,'items'])],calculation:null,phase:'editing',issue:null,lastAction:null});
 }
 cancelDiscount(proposal:DiscountProposal,lease:Lease|null){const anchor=this.#discount;
  if(!anchor||proposal!==anchor.proposal||!this.#allowed(lease)||this.#discount!==anchor||lease!==anchor.lease)return;
  this.#discount=null;this.#publish({discountProposal:null});
 }
 section(section:EditorSection,lease:Lease|null){if(this.#allowed(lease)&&['customer','recipient','items','fulfilment','payment','summary'].includes(section)){
  if(section!=='recipient')this.#clearContact();this.#dropDiscount();if(section!=='items'){this.#clearReadyOptions();this.#clearCatalogOptions();}if(section!=='fulfilment')this.#clearDeliveryOptions();this.#clearDistrict();
  if(section==='summary'&&this.#state.section!=='summary')this.#clearChanges();
  else if(section!=='summary'&&this.#changesRequest){const request=this.#changesRequest;this.#changesRequest=null;this.#state=freeze({...this.#state,confirmedChangesStatus:null});request.abort();}
  if(section!=='summary')this.#clearRefund();
  this.#publish({section});}}
 number(value:string,lease:Lease|null){if(this.#allowed(lease)&&!waiting(this.#state.phase)&&typeof value==='string'&&value.length<=16)this.#publish({number:value,issue:null});}
 #prepare(command:EditorCommand,options:Partial<Pending>={}):Pending{return freeze({command,body:JSON.stringify(command),order:null,recipient:null,items:null,previousUnknown:false,...options});}
 #command(type:string,objectId:string,expectedVersion:number,payload:Record<string,unknown>):EditorCommand{return freeze({schemaVersion:1,commandId:crypto.randomUUID(),type,objectId,expectedVersion,payload});}
 async #read(lease:Lease|null,work:(signal:AbortSignal)=>Promise<Partial<EditorState>>,options?:{retryOpen?:()=>{number:string;id:string|null};chatCustomerId?:string|null;discardOnLeave?:boolean;refreshReadyRelease?:boolean}){
  if(!this.#allowed(lease)||waiting(this.#state.phase))return;
  const placementView=this.#placementView,readyReleaseGeneration=this.#readyReleaseGeneration;
  this.#clearContact();this.#clearLocations();this.#clearReadyOptions();this.#clearCatalogOptions();this.#clearDeliveryOptions();this.#clearDistrict();this.#clearChanges();this.#clearRefund();this.#readyPaymentDeadline=null;
  this.#dropDiscount();
  const before=this.#state,turn=++this.#turn,request=new AbortController();this.#request=request;
  this.#state=freeze({...before,phase:'loading',current:null,loadingChatCustomerId:options?.chatCustomerId??null,execution:null,executionHistory:null,readiness:null,payment:null,paymentHistory:null,refund:null,refundStatus:null,assembledHolds:null,courierExpense:null,confirmedChanges:null,confirmedChangesStatus:null,readyOptions:null,readyPaymentUnavailable:false,calculation:null,issue:null,lastAction:null,
   linePriceConflictDrafts:options?.retryOpen?null:before.linePriceConflictDrafts});
  const live=()=>this.#allowed(lease)&&this.#turn===turn&&this.#request===request;
  try{this.#notify();}catch(error){if(live()){this.#request=null;this.#state=before;this.#turn++;request.abort();}throw error;}
  if(!live())return;
  try{const value=await work(requestSignal(request.signal, 10000));if(!live())return;
   this.#request=null;
   if(value.current){
    this.#target=value.current.order.data.id;
    if(options?.refreshReadyRelease)this.#readyReleaseView=readyReleaseGeneration;
   }
   let linePriceConflictDrafts=this.#state.linePriceConflictDrafts;
   if(value.phase==='closed'||value.phase==='cancel')linePriceConflictDrafts=null;
   else if(linePriceConflictDrafts&&value.current){
    const {order,pricing}=value.current;
    linePriceConflictDrafts=order.data.id===linePriceConflictDrafts.orderId&&order.data.stage==='agreed'?
     keepLinePriceDrafts(linePriceConflictDrafts,draft=>pricing?.items.some(item=>item.lineId===draft.lineId)===true):null;
   }
   this.#state=freeze({...this.#state,...value,loadingChatCustomerId:null,...(placementView!==this.#placementView?{orderLocations:null,courierExpense:null,confirmedChanges:null}:{}),
    linePriceConflictDrafts,issue:null});
  }catch(error){if(!live())return;this.#request=null;
   if(options?.discardOnLeave&&placementView!==this.#placementView){this.#state=freeze({...before,courierExpense:null,linePriceConflictDrafts:null});if(this.#allowed(lease))this.#notify();return;}
   if(error instanceof OrderReadError&&error.code==='denied'){this.#deny();return;}
   const retry=options?.retryOpen?.();
   if(retry){
    this.#target=retry.id;
    this.#state=freeze({...initial('error'),number:retry.number,issue:'number_read'});
   }else this.#state=freeze({...this.#state,phase:'error',loadingChatCustomerId:null,issue:'read'});
  }
  if(this.#allowed(lease)&&this.#turn===turn)this.#notify();
 }
 async #load(id:string,lease:Lease|null,preserve=true,options?:{phase?:EditorState['phase'];chatCustomerId?:string|null;withExecution?:boolean}){
  const hadExactTimePrice=this.#state.current?.requirements.exactTimePriceVerified;
  await this.#read(lease,async signal=>{
   const current=await this.#api.current(id,signal);
   const old=this.#state.input,dirty=preserve?this.#state.dirty:[],fresh=inputOf(current);
   const supersededQuote=hadExactTimePrice&&!current.requirements.exactTimePriceVerified;
   const sameQuote=old&&!supersededQuote&&sameExactDeliveryTime(requestedExactDeliveryTime(old.requirements),requestedExactDeliveryTime(fresh.requirements))&&
    (old.requirements.timeMode!=='exact'||old.recipient.address===fresh.recipient.address&&
     old.recipient.addressToConfirm===fresh.recipient.addressToConfirm&&old.recipient.fulfilment===fresh.recipient.fulfilment);
   const input=old&&preserve?{...fresh,...dirty.includes('recipient')?{recipient:old.recipient,removeRecipientPhone:old.removeRecipientPhone===true}:{},
    requirements:dirty.includes('requirements')?old.requirements:fresh.requirements,
    ...(dirty.includes('items')?{items:withSavedLines(old.items,current),discount:old.discount,delivery:old.delivery,
     deliveryPrice:sameQuote?old.deliveryPrice??null:null}:{})}:fresh;
   const phase=options?.phase==='cancel'&&current.order.data.stage==='cancelled'?'editing':options?.phase??'editing';
   const next={current,input,dirty,phase,number:String(current.order.data.number)};
   if(!options?.withExecution||current.order.data.stage==='draft')return next;
   if(!this.#allowed(lease))return {};
   signal.throwIfAborted();
   return {...next,execution:await this.#readExecution(current,signal),section:'summary'};
  },{...options,refreshReadyRelease:true});
 }
 async open(number:string,lease:Lease|null,chat:{customerId:string;conversationId:string}|null=null){if(!this.#allowed(lease)||waiting(this.#state.phase))return;
  if(!/^[1-9][0-9]{0,15}$/.test(number)||!Number.isSafeInteger(Number(number))||String(Number(number))!==number){this.#publish({issue:'number'});return;}
  if(chat&&this.#state.dirty.length)return;
  await this.#openByNumber(number,lease,null,chat);
 }
 async #openByNumber(number:string,lease:Lease|null,id:string|null=null,chat:{customerId:string;conversationId:string}|null=null){
  this.#openChat=chat;
  await this.#read(lease,async signal=>{
   if(!id||chat){
    const {data}=await this.#api.reads.byNumber(Number(number),signal,chat?.conversationId);
    if(chat&&data.customerId!==chat.customerId)throw new OrderReadError('unavailable');
    id=data.id;
   }
   const current=await this.#api.current(id,signal);
   if(chat&&current.order.data.customerId!==chat.customerId)throw new OrderReadError('unavailable');
   const section=current.order.data.stage==='draft'?'customer':'summary';
   return {phase:'editing',current,input:inputOf(current),dirty:[],number:String(current.order.data.number),section,drafts:[],hasMore:false};
  },{retryOpen:()=>({number,id}),chatCustomerId:chat?.customerId??null,refreshReadyRelease:true});
 }
 async loadPayment(lease:Lease|null){
  const {current,execution,executionHistory,confirmedChanges,confirmedChangesStatus}=this.#state;
  if(!this.#allowed(lease)||this.#state.phase!=='editing'||!current?.pricing||current.order.data.stage==='draft')return;
  const {id}=current.order.data;
  await this.#read(lease,async signal=>{
   const payment=await this.#api.get('/orders/'+id+'/payment',signal,value=>readOrderPayment(value,id,current.order.version));
   const confirmed=!confirmedChangesStatus&&this.#samePaymentPrice(payment,confirmedChanges,current)?confirmedChanges:null;
   return {current,execution,executionHistory,confirmedChanges:confirmed,phase:'editing',payment};
  });
 }
 async loadPaymentHistory(lease:Lease|null,next=false){
  const {current,execution,executionHistory,payment,paymentHistory,confirmedChanges,confirmedChangesStatus}=this.#state;
  if(!this.#allowed(lease)||this.#state.phase!=='editing'||!current||!payment||next&&!paymentHistory?.hasMore)return;
  const previous=next?paymentHistory!.facts:[];
  const after=previous.at(-1)?.version??0;
  await this.#read(lease,async signal=>{
   const page=await this.#api.get('/orders/'+payment.orderId+'/payment/history?afterVersion='+after,signal,
    value=>readPaymentHistory(value,payment,after));
   return {current,execution,executionHistory,payment,confirmedChanges:confirmedChangesStatus?null:confirmedChanges,phase:'editing',paymentHistory:{facts:[...previous,...page.facts],hasMore:page.hasMore}};
  });
 }
 async recordPayment(view:OrderPaymentView,input:PaymentInput,lease:Lease|null){
  const before=this.#state,current=before.current;
  if(!this.#allowed(lease)||before.phase!=='editing'||before.payment!==view||!view.canRecord||!this.#moneyViewCurrent(view)||!current||
   current.order.data.stage!=='agreed'||current.order.data.id!==view.orderId||current.order.version!==view.orderVersion)return;
  const {goodsMinor,deliveryMinor,method,verificationBasis}=input;
  if(![goodsMinor,deliveryMinor].every(value=>/^(0|[1-9][0-9]{0,18})$/.test(value))||!canUsePaymentMethod(view,method)||
   !verificationBasis.trim()||verificationBasis.length>1000||(view.delivery.dueMinor===null||view.delivery.dueMinor==='0')&&deliveryMinor!=='0')return;
  const amount=BigInt(goodsMinor)+BigInt(deliveryMinor);
  if(amount===0n||amount>9223372036854775807n)return;
  const command=this.#command('money.payment.record',view.orderId,view.ledgerVersion,{
   orderVersion:view.orderVersion,priceRevision:view.priceBasisRevision,amountMinor:String(amount),method,verificationBasis:verificationBasis.trim(),allocation:{goodsMinor,deliveryMinor},
  });
  await this.#send(this.#prepare(command),lease,before);
 }
 #matchesAppliedPrice(changes:ConfirmedChanges,current:EditorCurrent){
  const data=changes.data,goods=data.goodsPricing,frozen=current.pricing?.calculation.snapshot;
  if(!frozen)return goods===undefined&&data.priceBasisRevision===undefined;
  if(data.priceBasisRevision!==undefined&&data.deliveryPriceRevision===undefined&&data.fields.deliveryMinor!==frozen.deliveryMinor)return false;
  if(!goods)return true;
  if(goods.orderVersion!==current.order.version||goods.lines.length!==frozen.lines.length||
   String(pricedTotal(BigInt(goods.goodsBeforeDiscountMinor),0n,0n,BigInt(frozen.discountPercent)))!==goods.goodsAfterDiscountMinor)return false;
  return goods.lines.every((line,index)=>{
   const source=frozen.lines[index]!;
   return line.lineId===source.lineId&&BigInt(line.unitPriceMinor)*BigInt(source.quantity)===BigInt(line.goodsMinor)&&
    (goods.modified||line.unitPriceMinor===source.unitPriceMinor);
  });
 }
 #samePaymentPrice(payment:OrderPaymentView,changes:ConfirmedChanges|null,current:EditorCurrent|null){
  const basis=payment.priceBasisRevision,frozen=current?.pricing?.calculation.snapshot;
  if(basis===undefined||!frozen||!changes)return false;
  const goods=changes.data.goodsPricing,goodsAfterDiscount=goods?.goodsAfterDiscountMinor??frozen.goodsAfterDiscountMinor;
  const expectedGoods=String(BigInt(goodsAfterDiscount)+BigInt(frozen.postcardsMinor));
  return basis===changes.data.priceBasisRevision&&payment.priceBasisKind===changes.data.priceBasisKind&&
   payment.goodsPriceRevision===changes.data.goodsPriceRevision&&payment.deliveryPriceRevision===changes.data.deliveryPriceRevision&&
   payment.goods.dueMinor===expectedGoods&&payment.delivery.dueMinor===changes.data.fields.deliveryMinor&&
   (!goods?.editableLineIds.length||goods.ledgerVersion===payment.ledgerVersion)&&
   (basis===0||payment.priceBasisKind==='reprice'||payment.priceBasisKind==='first_resolution'&&frozen.deliveryMinor===null);
 }
 #moneyViewCurrent(payment:OrderPaymentView){
  const {current,confirmedChanges,confirmedChangesStatus}=this.#state;
  return !confirmedChangesStatus&&this.#samePaymentPrice(payment,confirmedChanges,current);
 }
 #refundKind(payment:OrderPaymentView):OrderRefundView['kind']|null{
  const {current}=this.#state;
  if(!this.#refundRight||this.#state.payment!==payment||!current||
   current.order.data.id!==payment.orderId||current.order.version!==payment.orderVersion)return null;
  const {stage,cancelReason}=current.order.data;
  if(stage==='cancelled')return cancelReason&&BigInt(payment.netMinor)>0n?'cancellation':null;
  return stage==='agreed'&&payment.refundableMinor&&payment.refundableMinor!=='0'?'overpayment':null;
 }
 #clearRefund(){
  const request=this.#refundRequest;this.#refundRequest=null;request?.abort();
  if(this.#state.refund||this.#state.refundStatus)this.#state=freeze({...this.#state,refund:null,refundStatus:null});
 }
 async loadRefund(payment:OrderPaymentView,lease:Lease|null){
  const before=this.#state,current=before.current;
  const kind=this.#refundKind(payment);
  if(!this.#allowed(lease)||before.phase!=='editing'||before.section!=='summary'||!kind||this.#refundRequest||
   (kind==='overpayment'&&!this.#moneyViewCurrent(payment)))return;
  const request=new AbortController();this.#refundRequest=request;
  const live=()=>this.#allowed(lease)&&this.#refundRequest===request&&this.#state.current===current&&this.#state.payment===payment&&
   this.#state.phase==='editing'&&this.#state.section==='summary';
  try{
   this.#publish({refundStatus:'loading'});
   if(!live())return;
   const route=kind==='cancellation'?'/cancellation-money':'/overpayment-refund';
   const refund=await this.#api.get('/orders/'+payment.orderId+route,requestSignal(request.signal,10000),
    value=>readOrderRefund(value,payment,kind));
   if(!live())return;
   this.#refundRequest=null;this.#publish({refund,refundStatus:null});
  }catch(error){
   if(!live())return;
   this.#refundRequest=null;
   if(error instanceof OrderReadError&&error.code==='denied'){this.#deny();return;}
   this.#publish({refund:null,refundStatus:'unavailable'});
  }
 }
 async recordRefund(view:OrderRefundView,input:RefundInput,lease:Lease|null){
  const before=this.#state,summary=before.payment;
  if(!this.#allowed(lease)||before.phase!=='editing'||before.section!=='summary'||before.refund!==view||
   !summary||this.#refundKind(summary)!==view.kind||summary.ledgerVersion!==view.ledgerVersion||
   (view.kind==='overpayment'&&(!this.#moneyViewCurrent(summary)||view.priceRevision!==summary.priceBasisRevision)))return;
  const {paymentId,amountMinor,method,verificationBasis}=input;
  const payment=view.payments.find(entry=>entry.paymentId===paymentId);
  if(!payment||!money(amountMinor)||amountMinor==='0'||BigInt(amountMinor)>BigInt(view.refundableMinor)||
   BigInt(amountMinor)>BigInt(payment.refundableMinor)||!canUsePaymentMethod(view,method)||
   !verificationBasis.trim()||verificationBasis.length>1000)return;
  const command=this.#command('money.refund.record',view.orderId,view.ledgerVersion,{
   orderVersion:view.orderVersion,...(view.kind==='overpayment'?{priceRevision:view.priceRevision}:{}),
   paymentId,amountMinor,method,verificationBasis:verificationBasis.trim(),
  });
  await this.#send(this.#prepare(command),lease,before);
 }
 async #readExecution(current:EditorCurrent,signal:AbortSignal){
  const id=current.order.data.id;
  const execution=await this.#api.get('/fulfillment/'+id,signal,v=>readExecution(v,id));
  if(execution.orderVersion!==current.order.version||execution.orderStage!==current.order.data.stage)throw new OrderReadError('unavailable');
  return execution;
 }
 async loadExecution(lease:Lease|null){
  const current=this.#state.current;
  if(!this.#allowed(lease)||!current||this.#state.phase!=='editing'||current.order.data.stage==='draft')return;
  const orderLocations=this.#state.orderLocations?.state==='ready'?this.#state.orderLocations:null;
  await this.#read(lease,async signal=>{
   const execution=await this.#readExecution(current,signal);
   return {phase:'editing',current,execution,orderLocations,section:'summary'};
  });
 }
 async loadReadiness(lease:Lease|null,minimumVersion=0){
  const {current,execution,executionHistory,payment,paymentHistory,confirmedChanges,confirmedChangesStatus,orderLocations,courierExpense}=this.#state;
  if(!this.#allowed(lease)||!this.#locationRight||!current||this.#state.phase!=='editing'||current.order.data.stage!=='agreed')return;
  minimumVersion=Math.max(minimumVersion,this.#readinessFloors.get(current.order.data.id)??0);
  await this.#read(lease,async signal=>({current,execution,executionHistory,payment,paymentHistory,confirmedChanges,confirmedChangesStatus,orderLocations,courierExpense,phase:'editing',section:'summary',
   readiness:await this.#api.get('/fulfillment/'+current.order.data.id+'/readiness',signal,value=>{const view=readReadiness(value,current.order.version);if(view.version<minimumVersion)throw new OrderReadError('unavailable');return view;})}));
 }
 async confirmReadiness(view:Readiness,photo:boolean,lease:Lease|null){
  const before=this.#state,current=before.current;
  if(!this.#allowed(lease)||!this.#locationRight||!this.#scope.canCreate||!this.#canAssemble||!current||before.phase!=='editing'||before.readiness!==view||
   !view.data.canConfirm||view.data.orderVersion!==current.order.version||photo!==view.data.photoReportRequested)return;
  const {orderVersion,fulfillmentVersion,basisToken}=view.data;
  await this.#send(this.#prepare(this.#command('fulfillment.readiness.confirm',current.order.data.id,view.version,{orderVersion,fulfillmentVersion,basisToken,confirmPhotoSent:photo})),lease,before);
 }
 async reopenReadiness(view:Readiness,reason:string,lease:Lease|null){
  const before=this.#state,current=before.current;
  if(!this.#allowed(lease)||!this.#locationRight||!this.#scope.canCreate||!this.#canAssemble||!current||before.phase!=='editing'||before.readiness!==view||
   !view.data.canReopen||view.data.orderVersion!==current.order.version||typeof reason!=='string'||!reason.trim()||reason.length>200)return;
  const {orderVersion,fulfillmentVersion,basisToken}=view.data;
  await this.#send(this.#prepare(this.#command('fulfillment.readiness.reopen',current.order.data.id,view.version,{orderVersion,fulfillmentVersion,basisToken,reason:reason.trim()})),lease,before);
 }
 #clearDistrict(){const request=this.#districtRequest;this.#districtRequest=null;
  if(this.#state.district||this.#state.districtStatus)this.#state=freeze({...this.#state,district:null,districtStatus:null});request?.abort();}
 async loadDistrict(lease:Lease|null){
  const before=this.#state,current=before.current;
  if(!this.#editable(lease)||before.phase!=='editing'||before.section!=='fulfilment'||before.dirty.includes('recipient')||!current||this.#districtRequest)return;
  const request=new AbortController();this.#districtRequest=request;
  const live=()=>this.#allowed(lease)&&this.#districtRequest===request&&this.#state.current===current&&this.#state.section==='fulfilment'&&this.#state.phase==='editing'&&!this.#state.dirty.includes('recipient');
  this.#publish({district:null,districtStatus:'loading'});
  if(!live())return;
  try{const view=await this.#api.get(`/orders/${current.order.data.id}/delivery-district-context`,requestSignal(request.signal,10000),readDistrict);
   if(!live())return;this.#districtRequest=null;
   if(view.status==='ready'&&view.orderVersion!==current.order.version){this.#publish({district:null,districtStatus:'stale'});return;}
   this.#publish({district:view,districtStatus:null});
  }catch(error){if(!live())return;this.#districtRequest=null;if(error instanceof OrderReadError&&error.code==='denied'){this.#deny();return;}
   this.#publish({district:null,districtStatus:'unavailable'});}
 }
 async decideDistrict(view:DistrictContext,decision:'confirm'|'revoke',code:string,lease:Lease|null){
  const before=this.#state,current=before.current;
  if(!this.#editable(lease)||before.phase!=='editing'||before.section!=='fulfilment'||before.dirty.includes('recipient')||!current||before.district!==view||view.status!=='ready'||
   view.orderVersion!==current.order.version||this.#districtRequest||decision==='confirm'&&!view.districts.some(row=>row.code===code)||decision==='revoke'&&!view.mayRevoke)return;
  const {orderVersion,recipientVersion,originCommandId,settingsDocumentId,settingsVersion,revision}=view;
  const payload={decision,expectedOrderVersion:orderVersion,recipientVersion,originCommandId,settingsDocumentId,settingsVersion,...(decision==='confirm'?{code}:{})};
  await this.#send(this.#prepare(this.#command('order.delivery.district.decide',current.order.data.id,revision,payload)),lease,before);
 }
 async loadCourierExpense(lease:Lease|null){
  const {current,execution,executionHistory,payment,paymentHistory}=this.#state;
  if(!this.#allowed(lease)||!(this.#courierRead||this.#courierWrite)||!current||this.#state.phase!=='editing')return;
  await this.#read(lease,async signal=>({current,execution,executionHistory,payment,paymentHistory,phase:'editing',section:'summary',
   courierExpense:this.#courierRead?await this.#api.get('/fulfillment/'+current.order.data.id+'/courier-expense',signal,readCourierExpense):
    await this.#api.get('/fulfillment/'+current.order.data.id+'/courier-expense/edit-context',signal,readCourierExpenseEditContext)}),{discardOnLeave:true});
 }
 #clearChanges(){
  const request=this.#changesRequest;this.#changesRequest=null;
  if(this.#state.confirmedChanges||this.#state.confirmedChangesStatus)this.#state=freeze({...this.#state,confirmedChanges:null,confirmedChangesStatus:null});
  request?.abort();
 }
 async loadConfirmedChanges(lease:Lease|null){
  const {current}=this.#state;
  if(!this.#allowed(lease)||!current||current.order.data.stage!=='agreed'||this.#state.phase!=='editing'||this.#changesRequest)return;
  const id=current.order.data.id,view=this.#placementView,request=new AbortController();this.#changesRequest=request;
  const live=()=>this.#allowed(lease)&&this.#changesRequest===request&&this.#placementView===view&&this.#state.current===current&&this.#state.phase==='editing';
  const before=this.#state;
  try{this.#publish({confirmedChangesStatus:'loading'});}
  catch(error){if(this.#changesRequest===request){this.#changesRequest=null;this.#state=before;request.abort();}throw error;}
  if(!live())return;
  try{
   const confirmedChanges=await this.#api.get(`/orders/${id}/changes`,requestSignal(request.signal,10000),value=>readConfirmedChanges(value,id));
   if(!live())return;
   const drafts=this.#state.linePriceConflictDrafts,changes=confirmedChanges.data;
   if(!this.#matchesAppliedPrice(confirmedChanges,current)||
    drafts?.orderId===id&&confirmedChanges.version<drafts.minimumVersion)throw new OrderReadError('invalid_response');
   this.#changesRequest=null;
   const payment=this.#state.payment;
   const paymentChanged=!!payment&&!this.#samePaymentPrice(payment,confirmedChanges,current);
   if(paymentChanged)this.#clearRefund();
   const hadReadiness=!!this.#state.readiness;
   const goods=changes.goodsPricing;
   const linePriceConflictDrafts=drafts?.orderId===id&&changes.canPublish&&goods?
    keepLinePriceDrafts(drafts,draft=>{
     const line=goods.lines.find(item=>item.lineId===draft.lineId);
     return !!line&&goods.editableLineIds.includes(draft.lineId)&&line.unitPriceMinor!==parseRubles(draft.rawPrice);
    }):null;
   this.#publish({confirmedChanges,confirmedChangesStatus:null,readiness:null,...paymentChanged?{payment:null,paymentHistory:null}:{},
    linePriceConflictDrafts});
   if(hadReadiness&&this.#allowed(lease)&&this.#state.phase==='editing'&&this.#state.current===current)await this.loadReadiness(lease);
  }catch(error){
   if(!live())return;this.#changesRequest=null;
   if(error instanceof OrderReadError&&error.code==='denied'){this.#deny();return;}
   this.#clearRefund();
   this.#publish({confirmedChanges:null,confirmedChangesStatus:'unavailable'});
  }
 }
 discardLinePriceConflictDraft(lineId:string,lease:Lease|null){
  if(!this.#allowed(lease)||this.#state.phase!=='editing')return;
  const {linePriceConflictDrafts:drafts,current}=this.#state;
  if(!drafts||drafts.orderId!==current?.order.data.id)return;
  const remaining=keepLinePriceDrafts(drafts,draft=>draft.lineId!==lineId);
  if(remaining!==drafts)this.#publish({linePriceConflictDrafts:remaining});
 }
 async publishChanges(view:ConfirmedChanges,changes:ChangeFields,lease:Lease|null,rawLinePrice?:string){
  const before=this.#state,current=before.current,keys=Object.keys(changes);
  if(!this.#allowed(lease)||before.phase!=='editing'||!current||current.order.data.stage!=='agreed'||before.confirmedChanges!==view||!view.data.canPublish||
   !keys.length||keys.some(key=>!['recipientName','address','deliveryMinor','linePrice'].includes(key))||
   changes.recipientName!==undefined&&(!view.data.canEditRecipientName||!changes.recipientName.trim()||changes.recipientName!==changes.recipientName.trim()||changes.recipientName.length>240||/[\u0000-\u001f\u007f]/.test(changes.recipientName))||
   changes.address!==undefined&&(view.data.fulfilment!=='delivery'||!changes.address.trim()||changes.address!==changes.address.trim()||changes.address.length>1000||/[\u0000-\u001f\u007f]/.test(changes.address))||
   changes.deliveryMinor!==undefined&&(!view.data.canEditDeliveryPrice||!money(changes.deliveryMinor)||!(changes.address?.trim()||view.data.fields.address.trim())||view.data.addressToConfirm&&!changes.address))return;
  const line=changes.linePrice,goods=view.data.goodsPricing;
  if(line&&(keys.length!==1||!goods||goods.orderVersion!==current.order.version||goods.ledgerVersion===null||
   !goods.editableLineIds.includes(line.lineId)||!money(line.unitPriceMinor)||
   goods.lines.find(entry=>entry.lineId===line.lineId)?.unitPriceMinor===line.unitPriceMinor))return;
  const payload=line?{changes:{linePrice:{...line}},orderVersion:goods!.orderVersion,ledgerVersion:goods!.ledgerVersion}:{changes:{...changes}};
  const linePriceDraft=line&&rawLinePrice!==undefined&&rawLinePrice.length<=32&&parseRubles(rawLinePrice)===line.unitPriceMinor?
   {orderId:current.order.data.id,lineId:line.lineId,rawPrice:rawLinePrice}:null;
  await this.#send(this.#prepare(this.#command('order.change.publish',current.order.data.id,view.version,payload),
   {courierPlacementView:this.#placementView,linePriceDraft}),lease,before);
 }
 async acknowledgeChanges(view:ConfirmedChanges,lease:Lease|null){
  const before=this.#state,current=before.current;
  if(!this.#allowed(lease)||before.phase!=='editing'||!current||current.order.data.stage!=='agreed'||before.confirmedChanges!==view||
   !view.data.canAcknowledge||view.data.pendingVersion===null)return;
  await this.#send(this.#prepare(this.#command('order.change.acknowledge',current.order.data.id,view.version,{publishedVersion:view.data.pendingVersion}),{courierPlacementView:this.#placementView}),lease,before);
 }
 async setCourierExpense(view:CourierExpense,amount:string|null,lease:Lease|null){
  const before=this.#state,current=before.current;
  if(!this.#allowed(lease)||!this.#courierWrite||before.phase!=='editing'||!current||before.courierExpense!==view||
   amount!==null&&(!/^(0|[1-9][0-9]{0,18})$/.test(amount)||BigInt(amount)>9223372036854775807n))return;
  await this.#send(this.#prepare(this.#command('fulfillment.delivery.courierexpense.set',current.order.data.id,view.version,{amountMinor:amount}),
   {courierPlacementView:this.#placementView}),lease,before);
 }
 async loadExecutionHistory(lease:Lease|null,next=false){
  const {current,execution,executionHistory}=this.#state;
  if(!this.#allowed(lease)||!current||!execution||this.#state.phase!=='editing'||next&&!executionHistory?.hasMore)return;
  const after=next?executionHistory!.events.at(-1)!.version:0;
  const orderLocations=this.#state.orderLocations?.state==='ready'?this.#state.orderLocations:null;
  await this.#read(lease,async signal=>{
   const history=await this.#api.get('/fulfillment/'+execution.id+'/history?afterVersion='+after,signal,
    v=>readExecutionHistory(v,after));
   if(!this.#allowed(lease))return {};
   signal.throwIfAborted();
   const lastEvent=history.events.at(-1);
   const observedVersion=lastEvent?.version??after;
   if(!history.hasMore&&observedVersion<execution.version)throw new OrderReadError('unavailable');
   // Actual assembly authors can change without advancing the execution history.
   const latest=!next||observedVersion>execution.version?await this.#readExecution(current,signal):execution;
   if(latest.version<Math.max(observedVersion,execution.version)||lastEvent?.version===latest.version&&
    (lastEvent.actorId!==latest.lastActorId||lastEvent.action!==latest.lastAction))throw new OrderReadError('unavailable');
   return {phase:'editing',current,execution:latest,executionHistory:history,orderLocations,section:'summary'};
  });
 }
 async confirmExecution(type:ExecutionAction,view:Execution,input:ExecutionInput,lease:Lease|null){
  const before=this.#state,current=before.current;
  if(!this.#allowed(lease)||!this.#scope.canCreate||!current||before.phase!=='editing'||before.execution!==view||
   view.id!==current.order.data.id||view.orderVersion!==current.order.version||
   !canRequestExecution(type,view,this.#scope.actorId,this.#canAssemble))return;
  const payload=executionPayload(type,view.orderVersion,input,current.pricing?.calculation.snapshot.totalMinor===null);
  if(payload)await this.#send(this.#prepare(this.#command(type,view.id,view.version,payload)),lease,before);
 }
 async reload(lease:Lease|null){
  if(this.#state.phase==='error'&&this.#state.issue==='number_read')await this.#openByNumber(this.#state.number,lease,this.#target,this.#openChat);
  else if(this.#target)await this.#load(this.#target,lease,true);
 }
 async drafts(after:number,lease:Lease|null){if(!this.#allowed(lease)||waiting(this.#state.phase)||this.#state.dirty.length)return;
  await this.#read(lease,async signal=>{const page=await this.#api.reads.drafts(after,signal);return {phase:'closed',drafts:page.orders,hasMore:page.hasMore,input:null,current:null};});}
 async create(customerId:string|null,lease:Lease|null){await this.#create(customerId,lease);}
 async createForCustomer(current:EditorCurrent,lease:Lease|null){
  if(!current||this.#state.current!==current)return;
  await this.#create(current.order.data.customerId,lease,current);
 }
 async #create(customerId:string|null,lease:Lease|null,source:EditorCurrent|null=null,conversationId?:string){
  const before=this.#state,turn=this.#turn;
  const ready=()=>this.#allowed(lease)&&this.#state===before&&this.#turn===turn&&!this.#discount&&!this.#request&&this.#scope.canCreate&&!waiting(before.phase)&&
   (source?before.phase==='editing'&&!this.#pending&&before.current===source&&this.#target===source.order.data.id&&
    ['agreed','cancelled'].includes(source.order.data.stage)&&customerId!==null&&customerId===source.order.data.customerId:before.dirty.length===0);
  if(!ready())return;
  const order=prepareCreateOrder({actorId:this.#scope.actorId,locationId:this.#scope.locationId},customerId,conversationId);
  if(!ready())return;
  await this.#send(this.#prepare(order.command,{order,body:order.body,keepCommonChat:source!==null}),lease,before);
 }
 async saveRecipient(lease:Lease|null){if(!this.#editable(lease))return;
  const current=this.#state.current!,policy=current.recipient.contactPolicy;
  if(policy){
   const form=this.#state.input!,input={...form.recipient},saved=current.recipient.recipient?.input;
   const sameRecipient=saved?.isCustomer===input.isCustomer&&saved.name===input.name;
   const replacementPhone=sameRecipient&&policy.phoneStatus==='missing'&&input.phone&&
    (policy.recipientVersion!==null||input.isCustomer===true)?input.phone:undefined;
   const keepContact=!form.removeRecipientPhone&&!replacementPhone&&policy.recipientVersion!==null&&input.phone===''&&sameRecipient;
   if(replacementPhone)input.phone='';
   if(input.isCustomer===true){if(!current.recipient.currentCustomer){this.#publish({issue:'validation'});return;}input.name='';input.phone='';}
   // The server supplies a fresh deadline when the user saves, including after a long edit.
   let expiresAt:string|undefined;
   await this.#read(lease,async signal=>{
    expiresAt=(await this.#api.reads.recipient(current.order.data.id,signal,true)).contactPolicy?.expiresAt;
    if(!expiresAt)throw new OrderReadError('unavailable');
    return {phase:'editing',current};
   });
   if(!expiresAt||!this.#editable(lease)||this.#state.phase!=='editing'||this.#state.current!==current||this.#state.input!==form)return;
   const command=this.#command('order.recipient.update.v2',current.order.data.id,current.order.version,
    {...input,expiresAt,...keepContact?{keepContact:true}:{},...replacementPhone?{replacementPhone}:{}});
   await this.#send(this.#prepare(command),lease);return;
  }
  let recipient:PreparedRecipientCommand;try{recipient=prepareRecipientCommand({actorId:this.#scope.actorId,locationId:this.#scope.locationId},this.#state.current!.recipient,this.#state.input!.recipient);}
  catch{this.#publish({issue:'validation'});return;}
  await this.#send(this.#prepare(recipient.command,{recipient,body:recipient.body}),lease);
 }
 async saveRequirements(lease:Lease|null){if(!this.#editable(lease))return;await this.#send(this.#prepare(this.#command('order.requirements.update',this.#target!,this.#state.current!.order.version,{...this.#state.input!.requirements})),lease);}
 async saveCustomer(customerId:string|null,lease:Lease|null){if(!this.#editable(lease)||!(customerId===null||isUuid(customerId)))return;
  await this.#send(this.#prepare(this.#command('order.customer.update',this.#target!,this.#state.current!.order.version,{customerId})),lease);}
 #customerContactOrder(lease:Lease|null,correction:boolean){
  const current=this.#state.current;
  if(!this.#allowed(lease)||this.#state.section!=='customer'||this.#state.phase!=='editing'||!current?.order.data.customerId)return null;
  const stage=current.order.data.stage;
  if(correction?stage==='cancelled':(!this.#customerContactRight||stage!=='agreed'))return null;
  return current.order;
 }
 async customerContactState(lease:Lease|null,signal:AbortSignal,correction=false){
  const order=this.#customerContactOrder(lease,correction);
  if(!order||(!this.#scope.canCreate&&!this.#contactRight))return null;
  const view=await this.#api.reads.customerContactState(order.data.id,signal,correction);
  return this.#customerContactOrder(lease,correction)===order&&order.version===view.orderVersion?view:null;
 }
 async revealCustomerContact(view:OrderCustomerContactState,lease:Lease|null,signal:AbortSignal,correction=false){
  const order=this.#customerContactOrder(lease,correction);
  if(!order||!this.#contactRight||!view.canRead||view.orderVersion!==order.version)return null;
  const contact=await this.#api.reads.customerContact(order.data.id,view.version,signal,correction);
  return this.#customerContactOrder(lease,correction)===order?contact:null;
 }
 async addCustomerContact(view:OrderCustomerContactState,phone:string,lease:Lease|null,correction=false){
  const order=this.#customerContactOrder(lease,correction), value=normalizePhone(phone);
  if(!order||!value||!this.#scope.canCreate||!view.canAdd||view.orderVersion!==order.version||
   correction&&order.data.stage!=='draft')return;
  const basis={orderVersion:order.version,phone:value,expiresAt:view.expiresAt};
  await this.#send(this.#prepare(this.#command(correction?'order.customer.phone.correct':'order.customer.contact.add',
   order.data.id,view.version,correction?{...basis,customerId:order.data.customerId}:basis)),lease);
 }
 readyPaymentDelay(current:EditorCurrent,lease:Lease|null):number|null{
  const remaining=current.readyBouquets?.paymentWaitMs;
  if(!remaining||!this.#allowed(lease)||this.#state.current!==current)return null;
  if(this.#readyPaymentDeadline?.current!==current)this.#readyPaymentDeadline={current,time:performance.now()+remaining};
  return Math.max(0,this.#readyPaymentDeadline.time-performance.now());
 }
 async refreshReadyPayment(current:EditorCurrent,lease:Lease|null,caller:AbortSignal,last:boolean):Promise<boolean>{
  const live=()=>!caller.aborted&&this.#allowed(lease)&&this.#state.current===current&&this.#state.phase==='editing';
  const ready=current.readyBouquets;
  if(!live()||!ready?.paymentWaitMs||current.order.data.stage!=='agreed')return true;
  const signal=requestSignal(caller,10000);
  const unavailable=()=>{if(!live())return true;if(last)this.#publish({readyPaymentUnavailable:true});return false;};
  let payment;
  try{payment=await this.#api.readyPayment(current.order.data.id,signal);}
  catch(error){
   if(live()&&error instanceof OrderReadError&&error.code==='denied'){this.#deny();return true;}
   return unavailable();
  }
  if(!live())return true;
  if(signal.aborted||payment.order.version!==current.order.version||!payment.readyBouquets)return unavailable();
  this.#publish({readyPaymentUnavailable:false,current:{...current,readyBouquets:{...ready,paymentWaitMs:payment.readyBouquets.paymentWaitMs}}});
  return true;
 }
 #clearReadyOptions(){
  const request=this.#readyOptionsRequest;this.#readyOptionsRequest=null;
  if(this.#state.readyOptions||this.#state.readyOptionsStatus)this.#state=freeze({...this.#state,readyOptions:null,readyOptionsStatus:null});
  request?.abort();
 }
 async readyOptions(lease:Lease|null,next=false){
  if(!this.#editable(lease)||!this.#locationRight||this.#readyOptionsRequest||
   this.#state.phase!=='editing'||this.#state.section!=='items')return;
  const current=this.#state.current!,after=next?this.#state.readyOptions?.nextAfter:'';
  if(typeof after!=='string')return;
  const request=new AbortController();this.#readyOptionsRequest=request;
  const currentView=()=>this.#allowed(lease)&&this.#state.current===current&&this.#state.phase==='editing'&&
   this.#state.section==='items'&&!request.signal.aborted;
  try{
   this.#publish({readyOptionsStatus:'loading'});
   if(!currentView())return;
   const options=await this.#api.readyOptions(current.order.data.id,after,requestSignal(request.signal,10000));
   if(!currentView())return;
   if(options.version!==current.order.version)throw new OrderReadError('unavailable');
   this.#publish({readyOptions:options,readyOptionsStatus:null});
  }catch(error){
   if(!currentView())return;
   if(error instanceof OrderReadError&&error.code==='denied')this.#deny();
   else this.#publish({readyOptions:null,readyOptionsStatus:'unavailable'});
  }finally{if(this.#readyOptionsRequest===request)this.#readyOptionsRequest=null;}
 }
 async reserveBouquet(id:string,lease:Lease|null){
  if(!this.#editable(lease)||!this.#locationRight||this.#readyOptionsRequest||this.#state.section!=='items')return;
  const current=this.#state.current!,option=this.#state.readyOptions?.options.find(item=>item.bouquetId===id);
  if(!option||this.#state.readyOptions?.version!==current.order.version)return;
  await this.#send(this.#prepare(this.#command('order.bouquet.reserve',current.order.data.id,current.order.version,
   {lineId:crypto.randomUUID(),bouquetId:id,instanceVersion:option.instanceVersion})),lease);
 }
 async discardReferenceLine(lineId:string,lease:Lease|null){
  if(!this.#editable(lease)||this.#state.section!=='items')return;
  const current=this.#state.current!;
  if(!current.inboxReferences?.some(ref=>ref.draft&&ref.lineId===lineId))return;
  await this.#send(this.#prepare(this.#command('order.reference.line.discard',current.order.data.id,current.order.version,{lineId})),lease);
 }
 async releaseBouquet(lineId:string,lease:Lease|null){
  if(!this.#allowed(lease)||!this.#locationRight||!this.#scope.canCreate||this.#discount||
   this.#state.phase!=='editing'||this.#state.section!=='items'||this.#state.dirty.length)return;
  const current=this.#state.current;
  if(this.#readyReleaseGeneration!==this.#readyReleaseView||!current||current.order.data.stage==='agreed'||
   !current.readyBouquets?.returnableLineIds.includes(lineId))return;
  await this.#send(this.#prepare(this.#command('order.bouquet.release',current.order.data.id,current.order.version,
   {lineId,confirmRelease:true})),lease);
 }
 async loadAssembledHolds(lease:Lease|null,next=false){
  const {current,section,assembledHolds,payment,paymentHistory,execution,executionHistory}=this.#state;
  if(!this.#allowed(lease)||!this.#locationRight||this.#state.phase!=='editing'||section!=='items'||!current||current.order.data.stage!=='cancelled'||
   next&&!assembledHolds?.nextAfter)return;
  const {id}=current.order.data,after=next?assembledHolds!.nextAfter!:'',previous=next?assembledHolds!.items:[];
  const path='/orders/'+id+'/assembled-bouquets/holds'+(after?'?after='+encodeURIComponent(after):'');
  await this.#read(lease,async signal=>{
   const page=await this.#api.get(path,signal,value=>readAssembledHolds(value,id,current.order.version,after));
   return {current,section,phase:'editing',payment,paymentHistory,execution,executionHistory,
    assembledHolds:{...page,items:[...previous,...page.items]}};
  });
 }
 async releaseAssembledBouquet(bouquetId:string,lease:Lease|null){
  const before=this.#state,{current,assembledHolds}=before;
  if(!this.#allowed(lease)||!this.#locationRight||!this.#scope.canCreate||this.#discount||before.phase!=='editing'||before.section!=='items'||
   before.dirty.length||!current||current.order.data.stage!=='cancelled'||assembledHolds?.orderId!==current.order.data.id||
   assembledHolds.orderVersion!==current.order.version)return;
  const item=assembledHolds.items.find(row=>row.bouquetId===bouquetId);
  if(!item?.canRelease)return;
  const command=this.#command('order.bouquet.unit.release',current.order.data.id,current.order.version,
   {bouquetId,instanceVersion:item.placementVersion,confirmRelease:true});
  await this.#send(this.#prepare(command),lease,before);
 }
 #clearCatalogOptions(){
  const request=this.#catalogRequest;this.#catalogRequest=null;
  if(this.#state.catalogOptions||this.#state.catalogOptionsStatus)this.#state=freeze({...this.#state,catalogOptions:null,catalogOptionsStatus:null});
  request?.abort();
 }
 async loadCatalogOptions(lease:Lease|null,next=false){
  if(!this.#editable(lease)||!this.#priceRight||!this.#catalogRight||this.#catalogRequest||
   this.#state.phase!=='editing'||this.#state.section!=='items')return;
  const current=this.#state.current!,after=next?this.#state.catalogOptions?.nextAfter:'';
  if(typeof after!=='string')return;
  const request=new AbortController();this.#catalogRequest=request;
  const live=()=>this.#allowed(lease)&&this.#catalogRequest===request&&this.#state.current===current&&
   this.#state.phase==='editing'&&this.#state.section==='items';
  try{
   this.#publish({catalogOptionsStatus:'loading'});
   if(!live())return;
   const page=await this.#api.get('/orders/'+current.order.data.id+'/catalog-variant-options'+(after?'?after='+encodeURIComponent(after):''),
    requestSignal(request.signal,10000),value=>readCatalogOptions(value,after));
   if(!live())return;
   if(page.version!==current.order.version)throw new OrderReadError('unavailable');
   this.#publish({catalogOptions:page,catalogOptionsStatus:null});
  }catch{
   if(live())this.#publish({catalogOptions:null,catalogOptionsStatus:'unavailable'});
  }finally{if(this.#catalogRequest===request)this.#catalogRequest=null;}
 }
 selectCatalogVariant(lineId:string,selection:string,lease:Lease|null){
  if(!this.#editable(lease)||!this.#priceRight||(selection&&!this.#catalogRight)||this.#state.section!=='items'||
   this.#state.catalogOptionsStatus==='loading'||this.#state.current?.readyBouquets?.items.some(item=>item.lineId===lineId))return;
  const input=this.#state.input!;
  if(!input.items.some(item=>item.lineId===lineId))return;
  const option=this.#state.catalogOptions?.options.find(row=>row.variantId+':'+row.priceVersion===selection);
  if(selection&&!option)return;
  const items=input.items.map(item=>item.lineId!==lineId?item:option?
   {...item,catalog:option,title:option.title,description:item.description||option.title,quantity:item.quantity||'1',
    price:rubles(option.unitPriceMinor)}:{...item,catalog:null});
  this.editItems(items,input.discount,input.delivery,lease);
 }
 async loadPolicy(lease:Lease|null){if(!this.#allowed(lease)||!this.#scope.canCreate||!this.#priceRight||!this.#target)return;
  const current=this.#state.current;
  await this.#read(lease,async signal=>{
   const value=await this.#api.get(`/orders/${this.#target}/pricing-policy`,signal,readPolicy);
   return {phase:current?'editing':'needs_reload',current,policy:value,lastAction:value?'policy':'policy_unconfigured'};
  });
 }
 async calculate(lease:Lease|null){if(!this.#editable(lease)||!this.#priceRight)return;
  if(this.#state.dirty.includes('recipient')){this.#publish({issue:'recipient_unsaved'});return;}
  const input=this.#state.input!,items:PricedItem[]=input.items.map(({lineId,kind,title,description})=>({lineId,kind,title,description}));
  if(items.some(item=>!textField(item.title,200,true))){this.#publish({issue:'item_title'});return;}
  const variants=input.items.flatMap(({lineId,catalog})=>catalog?
   [{lineId,cardId:catalog.cardId,variantId:catalog.variantId,priceVersion:catalog.priceVersion}]:[]);
  if(variants.length&&!this.#catalogRight){this.#publish({issue:'catalog_price_rejected'});return;}
  const lines=input.items.map(i=>({lineId:i.lineId,quantity:i.quantity,unitPriceMinor:i.catalog?.unitPriceMinor??parseRubles(i.price),
   postcard:i.postcard==='none'?null:{text:i.postcard==='text'?i.postcardText:'',withoutText:i.postcard==='without_text'}}));
  if(!items.length||items.some(i=>!i.description.trim())||lines.some(l=>l.unitPriceMinor===null||!/^[1-9][0-9]{0,18}$/.test(l.quantity))||
   !['','0','5','10','15','20'].includes(input.discount)){this.#publish({issue:'items'});return;}
  if(input.items.some(i=>i.postcard==='text'&&!i.postcardText.trim())){this.#publish({issue:'postcard'});return;}
  const savedRecipient=this.#state.current!.recipient.recipient?.input;
  const addressPending=savedRecipient?.fulfilment==='delivery'&&savedRecipient.addressToConfirm;
  const tariffCode=addressPending?null:input.delivery||null;
  const rawDelivery=addressPending?null:input.deliveryPrice??null,finalPriceMinor=rawDelivery===null?null:parseRubles(rawDelivery);
  const savedRequirements=this.#state.current!.requirements.input;
  const exactDelivery=input.recipient.fulfilment==='delivery'&&(input.requirements.timeMode==='exact'||savedRequirements?.timeMode==='exact');
  const exactTime=exactDelivery?requestedExactDeliveryTime(savedRequirements):null;
  if(exactDelivery&&this.#state.dirty.includes('requirements')){this.#publish({issue:'requirements_unsaved'});return;}
  if(exactDelivery&&(!exactTime||finalPriceMinor===null||finalPriceMinor==='0')){this.#publish({issue:'exact_delivery_price'});return;}
  if(input.recipient.fulfilment!=='pickup'&&rawDelivery!==null&&finalPriceMinor===null){this.#publish({issue:'delivery_price'});return;}
  const payload={orderId:this.#target!,expectedOrderVersion:this.#state.current!.order.version,lines,
   discount:input.discount===''||input.discount==='0'?null:{percent:Number(input.discount),confirmed:true},
   delivery:input.recipient.fulfilment==='pickup'?null:rawDelivery!==null?{tariffCode,finalPriceMinor,confirmed:true,
    ...(exactTime?{exactTime}:{})}:
    tariffCode?{tariffCode,confirmed:true}:null};
  // A fresh quote is a local proposal even when reusing the saved lines unchanged. Keep
  // that exact input through the required current GET; only explicit apply clears it.
  this.#state=freeze({...this.#state,dirty:[...new Set([...this.#state.dirty,'items'])]});
  await this.#send(this.#prepare(this.#command('order.pricing.calculate',crypto.randomUUID(),0,payload),{items,variants}),lease);
 }
 async applyPrice(lease:Lease|null){if(!this.#allowed(lease)||this.#discount||!this.#scope.canCreate||!this.#priceRight||this.#state.phase!=='price'||!this.#state.current||!this.#state.calculation||!this.#pricedItems)return;
  const calculation=this.#state.calculation,{items,variants}=this.#pricedItems;
  if(calculation.orderVersionAtCreation!==this.#state.current.order.version)return;
  await this.#send(this.#prepare(this.#command('order.pricing.apply',this.#target!,this.#state.current.order.version,{calculationId:calculation.id,items,confirmPrice:true,
   ...(variants.length?{variants}:{})})),lease);
 }
 async finish(lease:Lease|null){if(!this.#editable(lease)||this.#state.dirty.length||!this.#state.current!.requirements.completeness.canFinalize)return;
  await this.#send(this.#prepare(this.#command('order.finish',this.#target!,this.#state.current!.order.version,{})),lease);}
 async beginCancel(lease:Lease|null){if(!this.#allowed(lease)||!this.#scope.canCancel||waiting(this.#state.phase)||!this.#target)return;await this.#load(this.#target,lease,true,{phase:'cancel'});}
 cancelInput(reason:string,comment:string,lease:Lease|null){if(this.#allowed(lease)&&this.#state.phase==='cancel'&&typeof reason==='string'&&reason.length<=48&&typeof comment==='string'&&comment.length<=900)this.#publish({cancelReason:reason,cancelComment:comment,issue:null});}
 async confirmCancel(lease:Lease|null){if(!this.#allowed(lease)||!this.#scope.canCancel||this.#state.phase!=='cancel'||!this.#state.current)return;
  let order:PreparedOrderCommand;try{order=prepareCancelOrder({actorId:this.#scope.actorId,locationId:this.#scope.locationId},this.#state.current.order,this.#state.cancelReason,this.#state.cancelComment);}catch{this.#publish({issue:'cancel'});return;}
  await this.#send(this.#prepare(order.command,{order,body:order.body}),lease);
 }
 back(lease:Lease|null){if(this.#allowed(lease)&&['cancel','price'].includes(this.#state.phase)){this.#dropDiscount();this.#pending=null;this.#publish({phase:'editing',calculation:null,issue:null});}}
 useCurrent(lease:Lease|null){if(!this.#allowed(lease)||waiting(this.#state.phase)||!this.#state.current)return;this.#dropDiscount();this.#publish({input:inputOf(this.#state.current),dirty:[],phase:'editing',issue:null});}
 close(lease:Lease|null){
  const canLeave=this.#state.phase==='unknown'&&this.#state.issue==='customer_contact_receipt_unavailable';
  if(!this.#allowed(lease)||waiting(this.#state.phase)&&!canLeave)return;
  this.#clearContact();this.#clearLocations();this.#clearDeliveryOptions();this.#clearDistrict();this.#clearChanges();this.#clearRefund();this.#clearCatalogOptions();this.#dropDiscount();this.#target=null;this.#pending=null;this.#state=initial('closed');this.#notify();
 }
 async retry(lease:Lease|null){if(this.#allowed(lease)&&this.#state.phase==='unknown'&&this.#state.issue!=='customer_contact_receipt_unavailable'&&this.#pending)await this.#send(freeze({...this.#pending,previousUnknown:true}),lease);}
 async checkRecipientReceipt(lease:Lease|null){
  if(this.#state.phase==='unknown'&&this.#pending?.command.type==='order.recipient.update.v2'){
   await this.#send(this.#pending,lease,null,true);
  }
 }
 async inspectCurrentAfterUnknown(lease:Lease|null){
  const issue=this.#state.issue==='customer_contact_receipt_unavailable'?'customer_contact_receipt_unavailable':'receipt_unavailable';
  const canInspect=this.#pending?.command.type==='order.recipient.update.v2'||
   this.#pending&&isCustomerPhoneCommand(this.#pending.command.type)&&issue==='customer_contact_receipt_unavailable';
  if(!this.#allowed(lease)||this.#state.phase!=='unknown'||!canInspect||!this.#target||this.#request)return;
  const pending=this.#pending,target=this.#target,turn=this.#turn;
  this.#state=freeze({...this.#state,phase:'editing'});
  await this.#read(lease,async signal=>({current:await this.#api.current(target,signal),phase:'unknown',section:'summary'}));
  if(this.#allowed(lease)&&this.#pending===pending&&this.#turn===turn+1)this.#publish({phase:'unknown',issue});
 }
 async #send(pending:Pending,lease:Lease|null,expected:EditorState|null=null,lookupOnly=false){
  if(!this.#allowed(lease)||this.#request||this.#state.phase==='saving'||expected&&this.#state!==expected)return;
  this.#clearContact();this.#clearLocations();this.#clearDeliveryOptions();this.#clearDistrict();this.#clearChanges();this.#clearRefund();
  const before=this.#state,turn=++this.#turn,request=new AbortController();this.#request=request;this.#pending=pending;this.#invoked=false;
  this.#clearReadyOptions();this.#clearCatalogOptions();
  this.#state=freeze({...before,phase:'saving',issue:null,lastAction:null,courierExpense:null,readyOptions:null,readyOptionsStatus:null,
   catalogOptions:null,catalogOptionsStatus:null});const live=()=>this.#allowed(lease)&&this.#turn===turn&&this.#request===request;
  try{this.#notify();}catch(error){if(live()){this.#request=null;this.#state=before;this.#pending=pending.previousUnknown?pending:null;this.#turn++;request.abort();}throw error;}
  if(!live())return;this.#invoked=true;
  let result:EditorResult;
  if(lookupOnly){
   try{result=await this.#api.recipientReceipt(pending.command,requestSignal(request.signal, 10000));}
   catch(error){result={outcome:error instanceof OrderReadError&&error.code==='denied'?'denied':'unknown'};}
  }
  else if(pending.order){const r=await this.#orders.send(pending.order,request.signal);result='receipt'in r?{outcome:r.outcome,value:{commandId:pending.command.commandId,objectId:pending.command.objectId,version:r.receipt.version,outcome:r.outcome,data:{...r.receipt.data}}}:r;}
  else if(pending.recipient){const r=await this.#recipients.send(pending.recipient,request.signal);result='receipt'in r?{outcome:r.outcome,value:{commandId:pending.command.commandId,objectId:pending.command.objectId,version:r.receipt.order.version,outcome:r.outcome,data:{...r.receipt.order.data}}}:r;}
  else result=await this.#api.send(pending.command,pending.body,request.signal);
  if(!live())return;this.#request=null;
  if(result.outcome==='denied'){this.#deny();return;}
  if(result.outcome==='readiness_stale'){
   this.#pending=null;this.#state=freeze({...this.#state,phase:'editing',readiness:null,issue:null});
   if(!this.#state.current&&this.#target===pending.command.objectId)await this.#load(pending.command.objectId,lease,true);
   if(this.#allowed(lease)&&this.#state.phase==='editing'&&this.#state.current?.order.data.id===pending.command.objectId){await this.loadReadiness(lease);if(this.#allowed(lease)&&this.#state.phase==='editing')this.#publish({issue:'readiness_stale'});}
   else this.#notify();
   return;
  }
  const submittedDraft=pending.courierPlacementView===this.#placementView?pending.linePriceDraft:null;
  if(result.outcome==='unknown'||pending.previousUnknown&&['not_sent','rejected'].includes(result.outcome)){
   const contactUnavailable=pending.previousUnknown&&result.outcome==='rejected'&&isCustomerPhoneCommand(pending.command.type);
   this.#pending=freeze({...pending,previousUnknown:true,linePriceDraft:submittedDraft??null});
   this.#publish({phase:'unknown',issue:lookupOnly?'receipt_unavailable':contactUnavailable?'customer_contact_receipt_unavailable':null});return;}
  if(result.outcome==='not_sent'||result.outcome==='rejected'){
   this.#pending=null;
   if(result.outcome==='rejected'&&Object.hasOwn(pending.command.payload,'variants')&&pending.command.type==='order.pricing.apply'){
    this.#pricedItems=null;this.#publish({phase:'editing',issue:'catalog_price_rejected',calculation:null});return;
   }
   // A rejected finish can mean the live contact changed without an order version change.
   this.#publish({phase:'error',issue:'rejected',calculation:null,
    ...(result.outcome==='rejected'&&pending.command.type==='order.finish'?{current:null}:{})});
   return;
  }
  const {type:commandType,objectId}=pending.command;
  const changeCommand=commandType==='order.change.publish'||commandType==='order.change.acknowledge';
  if(result.outcome==='version_conflict'){
   if(['fulfillment.readiness.confirm','fulfillment.readiness.reopen'].includes(pending.command.type))this.#readinessFloors.set(pending.command.objectId,Math.max(this.#readinessFloors.get(pending.command.objectId)??0,result.value.version));
   const savedDrafts=this.#state.linePriceConflictDrafts;
   let linePriceConflictDrafts=savedDrafts?.orderId===this.#target?savedDrafts:null;
   // Only confirmed edit commands share the version counter of the price draft.
   if(changeCommand&&linePriceConflictDrafts?.orderId===objectId)
    linePriceConflictDrafts={...linePriceConflictDrafts,minimumVersion:Math.max(linePriceConflictDrafts.minimumVersion,result.value.version)};
   if(submittedDraft){
    const {orderId,lineId,rawPrice}=submittedDraft;
    const previous=linePriceConflictDrafts?.orderId===orderId?linePriceConflictDrafts:null;
    const lines=previous?.lines.filter(draft=>draft.lineId!==lineId)??[];
    linePriceConflictDrafts={orderId,minimumVersion:previous?.minimumVersion??result.value.version,lines:[...lines,{lineId,rawPrice}]};
   }
   this.#pending=null;
   this.#publish({phase:'conflict',current:null,execution:null,executionHistory:null,readiness:null,calculation:null,issue:'conflict',
    linePriceConflictDrafts});
   return;
  }
  if(result.outcome!=='applied')return;
  if(['fulfillment.readiness.confirm','fulfillment.readiness.reopen'].includes(pending.command.type)){
   if(pending.command.type==='fulfillment.readiness.confirm'&&pending.command.payload.confirmPhotoSent===true&&
    (!result.value.data.photoConfirmation||typeof result.value.data.photoConfirmation!=='object'||
     (result.value.data.photoConfirmation as {actorId?:unknown}).actorId!==this.#scope.actorId)){
    this.#pending=freeze({...pending,previousUnknown:true});this.#publish({phase:'unknown',readiness:null});return;
   }
   this.#readinessFloors.set(pending.command.objectId,Math.max(this.#readinessFloors.get(pending.command.objectId)??0,result.value.version));
   this.#pending=null;this.#state=freeze({...this.#state,phase:'editing',readiness:null});
   if(this.#state.current?.order.data.id===pending.command.objectId)await this.loadReadiness(lease,result.value.version);
   else if(!this.#state.current&&this.#target===pending.command.objectId){await this.#load(pending.command.objectId,lease,true);if(this.#allowed(lease)&&this.#state.phase==='editing')await this.loadReadiness(lease,result.value.version);}
   else this.#notify();
   return;
  }
  if(changeCommand){
   this.#pending=null;
   const hadReadiness=!!before.readiness;
   const changes=pending.command.payload.changes;
   const priceChanged=commandType==='order.change.publish'&&!!changes&&typeof changes==='object'&&(Object.hasOwn(changes,'deliveryMinor')||Object.hasOwn(changes,'linePrice'));
   const linePrice=(changes as ChangeFields|undefined)?.linePrice;
   let linePriceConflictDrafts=this.#state.linePriceConflictDrafts;
   if(linePriceConflictDrafts?.orderId===objectId){
    linePriceConflictDrafts=keepLinePriceDrafts(linePriceConflictDrafts,draft=>draft.lineId!==linePrice?.lineId);
    if(linePriceConflictDrafts)linePriceConflictDrafts={...linePriceConflictDrafts,
     minimumVersion:Math.max(linePriceConflictDrafts.minimumVersion,result.value.version)};
   }
   this.#state=freeze({...this.#state,phase:'editing',readiness:null,confirmedChanges:null,confirmedChangesStatus:null,
    ...priceChanged?{payment:null,paymentHistory:null,refund:null}:{},linePriceConflictDrafts});
   if(pending.courierPlacementView!==this.#placementView){this.#notify();return;}
   if(this.#state.current?.order.data.id===pending.command.objectId)await this.loadConfirmedChanges(lease);
   else if(!this.#state.current&&this.#target===pending.command.objectId){
    await this.#load(this.#target,lease,true);
    if(this.#allowed(lease)&&pending.courierPlacementView===this.#placementView&&
     this.#state.phase==='editing'&&this.#target===pending.command.objectId)await this.loadConfirmedChanges(lease);
   }
   else this.#notify();
   if(hadReadiness&&this.#allowed(lease)&&pending.courierPlacementView===this.#placementView&&this.#state.phase==='editing'&&this.#state.current?.order.data.id===pending.command.objectId)await this.loadReadiness(lease);
   return;
  }
  if(pending.command.type==='fulfillment.delivery.courierexpense.set'){
   this.#pending=null;
   if(pending.courierPlacementView!==this.#placementView||!this.#courierWrite||
    (this.#state.current?this.#state.current.order.data.id!==pending.command.objectId:this.#target!==pending.command.objectId)){
    this.#publish({phase:'editing',courierExpense:null});return;
   }
   this.#state=freeze({...this.#state,phase:'editing',courierExpense:null});
   if(this.#state.current)await this.loadCourierExpense(lease);
   else if(this.#target===pending.command.objectId){await this.#load(this.#target,lease,true);if(this.#allowed(lease)&&this.#state.phase==='editing')await this.loadCourierExpense(lease);}
   return;
  }
  if(executionActions.includes(pending.command.type as ExecutionAction)){
   const type=pending.command.type as ExecutionAction;
   const receipt=readExecution({version:result.value.version,data:result.value.data},pending.command.objectId);
   const action=type==='fulfillment.admit.unpaid'?'admit_unpaid':type.slice('fulfillment.'.length);
   if(receipt.lastAction!==action||receipt.lastActorId!==this.#scope.actorId||receipt.orderVersion!==pending.command.payload.orderVersion||
    (action==='take'||action==='continue')&&receipt.executorId!==this.#scope.actorId){
    this.#pending=freeze({...pending,previousUnknown:true});this.#publish({phase:'unknown'});return;
   }
   this.#pending=null;
   // Resolve a historical receipt against a fresh execution view before exposing new actions.
   this.#state=freeze({...this.#state,phase:'editing',execution:null,executionHistory:null});
   if(this.#state.current)await this.loadExecution(lease);
   else if(this.#target===pending.command.objectId)await this.#load(pending.command.objectId,lease,true,{withExecution:true});
   return;
  }
  if(pending.command.type==='money.payment.record'||pending.command.type==='money.refund.record'){
   this.#pending=null;
   this.#state=freeze({...this.#state,phase:'editing',payment:null,paymentHistory:null,refund:null});
   if(this.#state.current)await this.loadPayment(lease);
   else if(this.#target===pending.command.objectId){
    await this.#load(pending.command.objectId,lease);
    if(this.#allowed(lease))await this.loadPayment(lease);
   }
   if(this.#allowed(lease)&&this.#state.phase==='editing'&&this.#state.payment)this.#publish({lastAction:pending.command.type});
   return;
  }
  if(pending.command.type==='order.pricing.calculate'){
   let calculation:Calculation;
   try{calculation=readCalculation(result.value.data,pending.command.objectId,this.#target!);}
   catch{if(this.#allowed(lease)&&this.#turn===turn){this.#pending=freeze({...pending,previousUnknown:true});this.#publish({phase:'unknown',calculation:null});}return;}
   const items=this.#state.input?.items;
   this.#state=freeze({...this.#state,phase:'editing',calculation:null});
   // A matched calculation receipt is historical. The explicit calculate/retry action
   // must obtain a current base before exposing its separate price confirmation.
   await this.#load(calculation.orderId,lease,true);
   if(!this.#allowed(lease)||this.#pending!==pending)return;
   if(this.#state.phase==='error'){this.#pending=freeze({...pending,previousUnknown:true});this.#publish({phase:'unknown',calculation:null});return;}
   if(this.#state.phase!=='editing')return;
   const current=this.#state.current;
   this.#pending=null;
   if(!current||current.order.data.id!==calculation.orderId||current.order.data.stage!=='draft'||
    current.order.version!==calculation.orderVersionAtCreation||this.#state.input?.items!==items){
    this.#pricedItems=null;this.#publish({calculation:null,issue:'calculation_stale'});return;
   }
   // An incomplete pickup quote cannot be applied. Unknown delivery can still be saved on a draft.
   if(current.recipient.recipient?.input.fulfilment==='pickup'&&calculation.snapshot.deliveryMinor===null){
    this.#pricedItems=null;this.#publish({calculation:null,issue:'pickup_recipient'});return;
   }
   this.#pricedItems=pending.items?{items:pending.items,variants:pending.variants??[]}:null;this.#publish({phase:'price',calculation});return;
  }
  this.#pending=null;const type=pending.command.type,cleared=type==='order.recipient.update'||type==='order.recipient.update.v2'?'recipient':type==='order.requirements.update'?'requirements':type==='order.pricing.apply'?'items':null;
  const oldInput=this.#state.input;
  const input=oldInput&&type==='order.reference.line.discard'?
   {...oldInput,items:oldInput.items.filter(item=>item.lineId!==pending.command.payload.lineId)}:oldInput;
  this.#state=freeze({...this.#state,input,phase:'editing',current:null,calculation:null,dirty:cleared?this.#state.dirty.filter(k=>k!==cleared):this.#state.dirty,
   section:type==='order.finish'?'summary':this.#state.section});
  if(type==='order.create'){this.#target=pending.command.objectId;this.#pricedItems=null;this.#state=freeze({...initial('editing'),number:String(result.value.data.number??'')});}
  // Carry the displayed customer's chat across a matched finish or a next-order creation.
  // A fresh current read still determines the binding when the load completes.
  const previousOrder=before.current?.order.data,previousCustomerId=previousOrder?.customerId??null;
  const sameFinishedOrder=type==='order.finish'&&this.#target===result.value.objectId&&previousOrder?.id===result.value.objectId;
  const chatCustomerId=previousCustomerId!==null&&result.value.data.customerId===previousCustomerId&&
   (sameFinishedOrder||type==='order.create'&&pending.keepCommonChat)?previousCustomerId:null;
  await this.#load(this.#target!,lease,true,{chatCustomerId});
  if(this.#allowed(lease)&&this.#state.phase==='editing'){
   if(type==='order.bouquet.unit.release'&&this.#state.section==='items')await this.loadAssembledHolds(lease);
   if(this.#allowed(lease)&&this.#state.phase==='editing')this.#publish({lastAction:type});
  }
 }
}
