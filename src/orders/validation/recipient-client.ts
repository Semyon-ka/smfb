import {requestSignal} from '../../ui/request-signal.js';
import {exact,isUuid,textField,normalizePhone} from '../../customers/schema.js';
import {isOrderTimestamp,readOrderJson,readOrderSnapshot} from '../client.js';
import type {OrderSnapshot} from '../client.js';
import type {Command} from '../../platform/commands.js';
import {validRecipientInput,validateRecipientBlock} from './recipient.js';
import type {RecipientInput,RecipientPhoneStatus,RecipientResolved} from './recipient.js';

export type RecipientBlock=Readonly<{input:RecipientInput;resolved:RecipientResolved}>;
export type RecipientReceipt=Readonly<{order:OrderSnapshot;recipient:RecipientBlock|null}>;
export type RecipientCurrent=RecipientReceipt & Readonly<{currentCustomer:RecipientResolved|null;customerUsable:boolean;
 errors:readonly string[];readonlyFields:readonly string[];blockReady:boolean;wholeOrderReady:false;
 contactPolicy?:Readonly<{expiresAt:string;recipientVersion:number|null;phoneStatus:RecipientPhoneStatus|null}>}>;
type Scope=Readonly<{actorId:string;locationId:string}>;
export type PreparedRecipientCommand=Readonly<{kind:'recipient';command:Command;body:string;scope:Scope;base:OrderSnapshot}>;
export type RecipientCommandOutcome=Readonly<{outcome:'applied'|'version_conflict';receipt:RecipientReceipt}>|
 Readonly<{outcome:'unknown'|'denied'|'not_sent'}>|Readonly<{outcome:'rejected';code:'VALIDATION_ERROR'|'NOT_FOUND'|'IDEMPOTENCY_MISMATCH'}>;
const invalid=():never=>{throw Error('INVALID_ORDER_RECIPIENT');};
const copied=(v:unknown):unknown=>{try{return structuredClone(v);}catch{return invalid();}};
const text=(v:unknown,max:number):v is string=>typeof v==='string'&&v.length<=max&&!/[\u0000-\u001f\u007f]/.test(v);
const currentSnapshots=new WeakSet<RecipientCurrent>(),proposals=new WeakSet<PreparedRecipientCommand>();
function resolved(v:unknown,fromCustomer=false):RecipientResolved{
 if(!exact(v,['name','phone'])||!text(v.name,241)||!text(v.phone,48))return invalid();
 if(fromCustomer&&(!textField(v.name,241)||(v.phone!==''&&normalizePhone(v.phone)!==v.phone)))return invalid();
 return Object.freeze({name:v.name,phone:v.phone});
}
function block(v:unknown):RecipientBlock|null{
 if(v===null)return null;
 if(!exact(v,['input','resolved'])||!validRecipientInput(v.input))return invalid();
 const input=Object.freeze({...v.input}),r=resolved(v.resolved,input.isCustomer===true);
 if(input.isCustomer!==true&&(r.name!==input.name||r.phone!==input.phone))return invalid();
 return Object.freeze({input,resolved:r});
}
// Different actual wire shapes: GET carries live preview/validation; command receipts do not.
export function readRecipientCurrent(input:unknown,id:string,contactV2=false):RecipientCurrent{
 const raw=copied(input);
 if(!exact(raw,['version','data'])||!raw.data||typeof raw.data!=='object'||Array.isArray(raw.data))return invalid();
 const {recipient,currentCustomer,customerUsable,errors,readonlyFields,blockReady,wholeOrderReady,contactPolicy,...root}=raw.data as Record<string,unknown>;
 const order=readOrderSnapshot({version:raw.version,data:root},id),saved=block(recipient);
 const preview=currentCustomer===null?null:resolved(currentCustomer,true);
 if((order.data.customerId===null)!==(preview===null)||typeof customerUsable!=='boolean'||
   !Array.isArray(errors)||!Array.isArray(readonlyFields)||wholeOrderReady!==false)return invalid();
 let policy:RecipientCurrent['contactPolicy'];
 if(Object.hasOwn(raw.data,'contactPolicy')){
  if(!contactV2||!exact(contactPolicy,['expiresAt','recipientVersion','phoneStatus'])||!isOrderTimestamp(contactPolicy.expiresAt))return invalid();
  const {expiresAt,recipientVersion,phoneStatus}=contactPolicy;
  if(recipientVersion===null ? phoneStatus!==null&&(phoneStatus!=='missing'||!saved||saved.input.phone!==''||saved.resolved.phone!==''||preview&&preview.phone!=='') :
   !saved||typeof recipientVersion!=='number'||!Number.isSafeInteger(recipientVersion)||recipientVersion<2||recipientVersion>order.version||
   saved.input.phone!==''||saved.resolved.phone!==''||preview&&preview.phone!==''||
   phoneStatus!=='missing'&&phoneStatus!=='invalid'&&phoneStatus!=='valid')return invalid();
  policy=Object.freeze({expiresAt,recipientVersion,phoneStatus} as NonNullable<RecipientCurrent['contactPolicy']>);
 }
 const expected=saved?validateRecipientBlock(saved.input,saved.resolved,customerUsable,policy?.phoneStatus??undefined):['recipient.choice'];
 if(errors.length!==expected.length||errors.some((v,i)=>v!==expected[i]))return invalid();
 const fields=saved?.input.isCustomer===true?['name','phone']:[];
 if(readonlyFields.length!==fields.length||readonlyFields.some((v,i)=>v!==fields[i])||
   blockReady!==(order.data.stage==='draft'&&expected.length===0))return invalid();
 const result=Object.freeze({order,recipient:saved,currentCustomer:preview,customerUsable,
   errors:Object.freeze([...expected]),readonlyFields:Object.freeze(fields),blockReady,wholeOrderReady:false as const,...policy?{contactPolicy:policy}:{}});
 currentSnapshots.add(result);return result;
}
function readRecipientReceipt(input:unknown,id:string):RecipientReceipt{
 const raw=copied(input);
 if(!exact(raw,['version','data'])||!raw.data||typeof raw.data!=='object'||Array.isArray(raw.data))return invalid();
 const {recipient,...data}=raw.data as Record<string,unknown>;
 return Object.freeze({order:readOrderSnapshot({version:raw.version,data},id),recipient:block(recipient)});
}
// Keep manual text in memory while the customer option is selected. Only the explicit command
// strips those two fields: the server always owns customer substitution, never the browser.
export function copyRecipientInput(input:unknown):RecipientInput{
 const raw=copied(input);
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||!exact(raw,['isCustomer','name','phone','contactViaCustomer','fulfilment','address','addressToConfirm'])||
   !(raw.isCustomer===null||typeof raw.isCustomer==='boolean')||!validRecipientInput({...raw,isCustomer:false}))return invalid();
 return Object.freeze(raw as RecipientInput);
}
export function prepareRecipientCommand(inputScope:Scope,base:RecipientCurrent,input:unknown):PreparedRecipientCommand{
 const scope=copied(inputScope);
 if(!exact(scope,['actorId','locationId'])||!isUuid(scope.actorId)||!textField(scope.locationId,128)||!currentSnapshots.has(base)||
   base.order.data.stage!=='draft'||base.order.version>=Number.MAX_SAFE_INTEGER)return invalid();
 const payload={...copyRecipientInput(input)};
 if(payload.isCustomer===true){if(base.currentCustomer===null)return invalid();payload.name='';payload.phone='';}
 if(!validRecipientInput(payload))return invalid();
 const command:Command=Object.freeze({schemaVersion:1,commandId:crypto.randomUUID(),type:'order.recipient.update',
   objectId:base.order.data.id,expectedVersion:base.order.version,payload:Object.freeze(payload)});
 const result=Object.freeze({kind:'recipient' as const,command,body:JSON.stringify(command),scope:Object.freeze({actorId:scope.actorId,locationId:scope.locationId}),base:base.order});
 proposals.add(result);return result;
}
function outcome(p:PreparedRecipientCommand,value:unknown,status:number):RecipientCommandOutcome{
 if(exact(value,['error'])){
  if(status===400&&value.error==='VALIDATION_ERROR'||status===404&&value.error==='NOT_FOUND'||status===409&&value.error==='IDEMPOTENCY_MISMATCH')
   return Object.freeze({outcome:'rejected',code:value.error});
  return invalid();
 }
 if(!exact(value,['commandId','objectId','version','outcome','data'])||value.commandId!==p.command.commandId||value.objectId!==p.command.objectId)return invalid();
 const applied=status===200&&value.outcome==='applied',conflict=status===409&&value.outcome==='version_conflict';
 if(!applied&&!conflict)return invalid();
 const receipt=readRecipientReceipt({version:value.version,data:value.data},p.command.objectId),order=receipt.order,base=p.base;
 if(applied?order.version!==p.command.expectedVersion+1:order.version<=p.command.expectedVersion)return invalid();
 if(order.data.number!==base.data.number||order.data.customerId!==base.data.customerId||order.data.createdAt!==base.data.createdAt||order.data.createdBy!==base.data.createdBy)return invalid();
 if(applied&&(order.data.stage!=='draft'||!receipt.recipient||Object.keys(p.command.payload).some(k=>receipt.recipient!.input[k as keyof RecipientInput]!==p.command.payload[k])))return invalid();
 // A true customer substitution can legitimately change after the preview GET; do not compare it
 // against that old preview. Replay remains historical, never a fresh edit base or readiness.
 return Object.freeze({outcome:applied?'applied':'version_conflict',receipt});
}
export class RecipientCommandTransport{
 constructor(private readonly fetcher:typeof fetch=(path,init)=>globalThis.fetch(path,init)){}
 async send(p:PreparedRecipientCommand,caller:AbortSignal):Promise<RecipientCommandOutcome>{
  if(!proposals.has(p))return invalid();
  const signal=requestSignal(caller, 10000);if(signal.aborted)return Object.freeze({outcome:'not_sent'});
  let response:Response|undefined;
  try{
   response=await this.fetcher('/orders/commands',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',
    headers:{'content-type':'application/json'},body:p.body,signal});signal.throwIfAborted();
   if(response.status===401||response.status===403){void response.body?.cancel().catch(()=>{});return Object.freeze({outcome:'denied'});}
   if(response.redirected||response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')return invalid();
   const value=await readOrderJson(response,signal);signal.throwIfAborted();return outcome(p,value,response.status);
  }catch{try{void response?.body?.cancel().catch(()=>{});}catch{/* Never expose raw errors. */}return Object.freeze({outcome:'unknown'});}
 }
}
