import type {Command,Data} from '../../platform/commands.js';
import {isUuid,money,parseProduct,quantity,record,timestamp,MAX_QUANTITY} from '../../stock/schema.js';
import type {Product} from '../../stock/schema.js';
import {validSheetCreate,validSheetConfirm,validSheetCorrection} from '../../stock/partial-receipts/schema.js';
import {freeze,emptyReceiptInput,receiptPayload,readReceiptOptions} from '../receipt-editor/client.js';
import type {ReceiptInput,ReceiptOptions,ReceiptReason} from '../receipt-editor/client.js';
import {parseRubles} from '../settings/fields.js';
export {freeze,readReceiptCatalog,readReceiptOptions} from '../receipt-editor/client.js';
export type {CatalogItem,ReceiptOptions,ReceiptReason} from '../receipt-editor/client.js';

export type QuantityInput=Readonly<{quantityMode:'units'|'packs';units:string;packs:string;unitsPerPack:string;estimate:''|'true'|'false'}>;
export type ActualInput=QuantityInput&Readonly<{receivedAt:string;good:string;defect:string;reason:string;comment:string;correctionReason:string;correctionComment:string}>;
export type CreateLineInput=QuantityInput&Readonly<{id:string;productId:string;name:string;unit:'piece'|'sheet';retail:string}>;
export type CreateInput=Readonly<{title:string;lines:readonly CreateLineInput[]}>;
type Reason=ReceiptReason&Readonly<{comment:string}>;
type Policy=ReceiptOptions['policy'];
export type CheckedFacts=Readonly<{quantity:Data;receivedUnits:number;goodUnits:number;defectUnits:number;defectReason:Reason|null;policy:Policy}>;
type Prepared=Readonly<{id:string;productId:string;product:Product&{id:string;createdAt:string};expectedQuantity:Data;expectedUnits:number;retailPriceMinor:string}>;
type Correction=Readonly<{actorId:string;commandId:string;createdAt:string;reason:Reason;version:number}>;
export type SheetActual=CheckedFacts&Readonly<{receivedAt:string;retailPriceMinor:string;lotId:string;actorId:string;commandId:string;createdAt:string;correction:Correction|null}>;
export type SheetLine=Prepared&Readonly<{status:'pending'|'confirmed';actual:SheetActual|null;lotVersion:number|null}>;
type Progress=Readonly<{totalLines:number;checkedLines:number;pendingLines:number;state:'awaiting_check'|'partially_checked'|'all_checked'}>;
export type SheetSummary=Readonly<{id:string;version:number;title:string;preparedBy:string;preparedAt:string;progress:Progress}>;
export type SheetSnapshot=Readonly<{version:number;data:Omit<SheetSummary,'version'|'progress'>&{lines:readonly SheetLine[];progress:Progress;
  capabilities:Readonly<{canPrepare:boolean;canConfirm:boolean;canCorrect:boolean;correctionUnavailableReason:string|null}>}}>;
export type SheetEvent=Readonly<{version:number;action:'prepared'|'confirmed'|'corrected';actorId:string;commandId:string;occurredAt:string;
  lines?:readonly (Prepared|Readonly<{lineId:string;actual:Omit<SheetActual,'correction'>}>)[];lineId?:string;old?:CheckedFacts;new?:CheckedFacts;correctionReason?:Reason;lotVersion?:number}>;
export type SheetHistory=Readonly<{events:readonly SheetEvent[];hasMore:boolean;nextVersion:number}>;
export type PartialCorrectionOptions=ReceiptOptions&Readonly<{sheetVersion:number;lotVersion:number;recordCorrection:readonly ReceiptReason[];canCorrect:boolean;
  blockedReason:'subsequent-stock-activity'|'version-exhausted'|null}>;
export type SheetProposal=Readonly<{mode:'create'|'confirm'|'correct';command:Command;body:string;base:SheetSnapshot|null}>;
const invalid=():never=>{throw Error('invalid_response');};
const version=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>0;
const count=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>=0&&(v as number)<=MAX_QUANTITY;
const text=(v:unknown,max=200):v is string=>typeof v==='string'&&v.trim().length>0&&v.length<=max&&!/[\u0000-\u001f\u007f]/.test(v);
// Names may contain any business vocabulary. Reject sensitive FIELD names, not word
// substrings in public product names; never copy an unvalidated response object into state.
function publicFields(value:unknown,depth=0,budget={n:20000}):void{
  if(depth>24||--budget.n<0)return invalid();
  if(value&&typeof value==='object')for(const [key,child] of Object.entries(value)){
    if(/purchase|cost|margin|payroll|salary/i.test(key))return invalid();publicFields(child,depth+1,budget);
  }
}
function q(value:unknown):Data{if(!record(value)||!quantity(value))return invalid();return Object.hasOwn(value,'units')?{units:value.units as number}:
  {packs:value.packs as number,unitsPerPack:value.unitsPerPack as number,estimate:value.estimate as boolean};}
function policy(value:unknown):Policy{if(value===null)return null;if(!record(value)||!isUuid(value.documentId)||!version(value.version))return invalid();return{documentId:value.documentId,version:value.version};}
function reason(value:unknown,comment=false):ReceiptReason|Reason{
  if(!record(value)||typeof value.code!=='string'||!/^[a-z][a-z0-9-]{0,47}$/.test(value.code)||!text(value.label,120)||typeof value.requiresComment!=='boolean')return invalid();
  const base={code:value.code,label:value.label,requiresComment:value.requiresComment};
  if(!comment)return base;
  if(typeof value.comment!=='string'||value.comment.length>1000||/[\u0000-\u001f\u007f]/.test(value.comment)||value.requiresComment&&!value.comment.trim())return invalid();
  return{...base,comment:value.comment};
}
function facts(value:unknown):CheckedFacts{
  if(!record(value)||!count(value.receivedUnits)||value.receivedUnits===0||!count(value.goodUnits)||!count(value.defectUnits)||value.goodUnits+value.defectUnits!==value.receivedUnits)return invalid();
  const amount=q(value.quantity),ref=policy(value.policy);if(quantity(amount)!.units!==value.receivedUnits)return invalid();
  const defect=value.defectUnits>0?reason(value.defectReason,true) as Reason:null;
  if(value.defectUnits===0&&value.defectReason!==null||defect&&!ref)return invalid();
  return{quantity:amount,receivedUnits:value.receivedUnits,goodUnits:value.goodUnits,defectUnits:value.defectUnits,defectReason:defect,policy:ref};
}
function prepared(value:unknown):Prepared{
  if(!record(value)||!isUuid(value.id)||!isUuid(value.productId)||!record(value.product)||value.product.id!==value.productId||!timestamp(value.product.createdAt)||!money(value.retailPriceMinor))return invalid();
  const product=parseProduct({name:value.product.name,description:value.product.description,category:value.product.category,properties:value.product.properties,unit:value.product.unit});
  const amount=q(value.expectedQuantity);if(!product||product.unit===null||!count(value.expectedUnits)||quantity(amount)!.units!==value.expectedUnits||quantity(amount)!.estimated&&product.unit!=='sheet')return invalid();
  return{id:value.id,productId:value.productId,product:{...product,id:value.productId,createdAt:value.product.createdAt as string},expectedQuantity:amount,expectedUnits:value.expectedUnits,retailPriceMinor:value.retailPriceMinor as string};
}
function actual(value:unknown,line:Prepared,sheetVersion:number,withCorrection=true):SheetActual{
  if(!record(value)||value.lotId!==line.id||value.retailPriceMinor!==line.retailPriceMinor||!timestamp(value.receivedAt)||!timestamp(value.createdAt)||!isUuid(value.actorId)||!isUuid(value.commandId))return invalid();
  let correction:Correction|null=null;
  if(withCorrection&&value.correction!==null){const c=value.correction;if(!record(c)||!version(c.version)||c.version>sheetVersion||!isUuid(c.actorId)||!isUuid(c.commandId)||!timestamp(c.createdAt))return invalid();
    correction={actorId:c.actorId,commandId:c.commandId,createdAt:c.createdAt as string,version:c.version,reason:reason(c.reason,true) as Reason};}
  const f=facts(value);if(quantity(f.quantity)!.estimated&&line.product.unit!=='sheet')return invalid();
  return{...f,receivedAt:value.receivedAt as string,retailPriceMinor:line.retailPriceMinor,lotId:line.id,actorId:value.actorId,commandId:value.commandId,createdAt:value.createdAt as string,correction};
}
function progress(value:unknown,total?:number,checked?:number):Progress{
  if(!record(value)||!count(value.totalLines)||value.totalLines<1||value.totalLines>50||!count(value.checkedLines)||!count(value.pendingLines)||
    value.totalLines!==value.checkedLines+value.pendingLines||total!==undefined&&value.totalLines!==total||checked!==undefined&&value.checkedLines!==checked)return invalid();
  const state=value.checkedLines===value.totalLines?'all_checked':value.checkedLines===0?'awaiting_check':'partially_checked';if(value.state!==state)return invalid();
  return{totalLines:value.totalLines,checkedLines:value.checkedLines,pendingLines:value.pendingLines,state};
}
function header(value:unknown){if(!record(value)||!isUuid(value.id)||!text(value.title)||!isUuid(value.preparedBy)||!timestamp(value.preparedAt))return invalid();return{id:value.id,title:value.title,preparedBy:value.preparedBy,preparedAt:value.preparedAt as string};}
export function readSheet(value:unknown,id?:string):SheetSnapshot{
  publicFields(value);if(!record(value)||!version(value.version)||!record(value.data))return invalid();const d=value.data,h=header(d);
  if(id!==undefined&&h.id!==id||!Array.isArray(d.lines)||d.lines.length<1||d.lines.length>50||!record(d.capabilities))return invalid();
  const lines:SheetLine[]=d.lines.map(raw=>{const line=prepared(raw);if(!record(raw))return invalid();
    if(raw.status==='pending'){if(raw.actual!==null||raw.lotVersion!==null)return invalid();return{...line,status:'pending',actual:null,lotVersion:null};}
    if(raw.status!=='confirmed'||!version(raw.lotVersion))return invalid();const a=actual(raw.actual,line,value.version as number);
    return{...line,status:'confirmed',actual:a,lotVersion:raw.lotVersion};});
  if(new Set(lines.map(l=>l.id)).size!==lines.length)return invalid();const c=d.capabilities;
  if(['canPrepare','canConfirm','canCorrect'].some(k=>typeof c[k]!=='boolean')||!(c.correctionUnavailableReason===null||text(c.correctionUnavailableReason,120)))return invalid();
  return freeze({version:value.version,data:{...h,lines,progress:progress(d.progress,lines.length,lines.filter(l=>l.status==='confirmed').length),
    capabilities:{canPrepare:c.canPrepare as boolean,canConfirm:c.canConfirm as boolean,canCorrect:c.canCorrect as boolean,correctionUnavailableReason:c.correctionUnavailableReason as string|null}}});
}
export function readSheets(value:unknown,after=''){
  publicFields(value);if(!record(value)||!Array.isArray(value.sheets)||value.sheets.length>50||typeof value.hasMore!=='boolean'||value.cursorKind!=='page'||value.hasMore&&value.sheets.length!==50)return invalid();
  let previous=after;const sheets:SheetSummary[]=value.sheets.map(raw=>{const h=header(raw);if(!record(raw)||!version(raw.version)||h.id<=previous)return invalid();previous=h.id;return{...h,version:raw.version,progress:progress(raw.progress)};});
  if(value.nextId!==(sheets.at(-1)?.id??after))return invalid();return freeze({sheets,hasMore:value.hasMore,nextId:value.nextId as string});
}
export function readPartialCorrectionOptions(value:unknown):PartialCorrectionOptions{
  publicFields(value);if(!record(value)||!version(value.sheetVersion)||!version(value.lotVersion)||!Array.isArray(value.recordCorrection)||value.recordCorrection.length>30||typeof value.canCorrect!=='boolean'||
    ![null,'subsequent-stock-activity','version-exhausted'].includes(value.blockedReason as string|null))return invalid();
  const base=readReceiptOptions(value),reasons=value.recordCorrection.map(r=>reason(r));
  if(new Set(reasons.map(r=>r.code)).size!==reasons.length||!base.configured&&reasons.length||value.canCorrect!==(!value.blockedReason&&base.configured))return invalid();
  return freeze({...base,sheetVersion:value.sheetVersion,lotVersion:value.lotVersion,recordCorrection:reasons,canCorrect:value.canCorrect,blockedReason:value.blockedReason as PartialCorrectionOptions['blockedReason']});
}
export function readSheetHistory(value:unknown,current:SheetSnapshot,after=0):SheetHistory{
  publicFields(value);if(!record(value)||!Array.isArray(value.events)||value.events.length>100||typeof value.hasMore!=='boolean'||value.hasMore&&value.events.length!==100)return invalid();
  let previous=after;const events:SheetEvent[]=value.events.map(raw=>{
    if(!record(raw)||raw.version!==previous+1||!version(raw.version)||!isUuid(raw.actorId)||!isUuid(raw.commandId)||!timestamp(raw.occurredAt))return invalid();previous=raw.version;
    const base={version:raw.version,actorId:raw.actorId,commandId:raw.commandId,occurredAt:raw.occurredAt as string};
    if(raw.action==='corrected'){if(!isUuid(raw.lineId)||!current.data.lines.some(l=>l.id===raw.lineId)||!version(raw.lotVersion)||raw.lotVersion<2)return invalid();return{...base,action:'corrected',lineId:raw.lineId,old:facts(raw.old),new:facts(raw.new),correctionReason:reason(raw.correctionReason,true) as Reason,lotVersion:raw.lotVersion};}
    if(!['prepared','confirmed'].includes(raw.action as string)||!Array.isArray(raw.lines)||raw.lines.length<1||raw.lines.length>50)return invalid();
    if(raw.action==='prepared'){
      if(raw.version!==1||raw.lines.length!==current.data.lines.length||raw.actorId!==current.data.preparedBy)return invalid();
      const lines=raw.lines.map(l=>prepared(l));for(const line of lines){const saved=current.data.lines.find(l=>l.id===line.id);if(!saved||JSON.stringify(prepared(saved))!==JSON.stringify(line))return invalid();}
      if(new Set(lines.map(l=>l.id)).size!==lines.length)return invalid();return{...base,action:'prepared',lines};
    }
    const lines=raw.lines.map(l=>{if(!record(l))return invalid();const line=current.data.lines.find(p=>p.id===l.lineId);if(!line)return invalid();const a=actual(l.actual,line,raw.version as number,false);
      if(a.actorId!==raw.actorId||a.commandId!==raw.commandId)return invalid();const {correction:_correction,...initial}=a;return{lineId:line.id,actual:initial};});
    if(new Set(lines.map(l=>l.lineId)).size!==lines.length)return invalid();return{...base,action:'confirmed',lines};
  });
  if(value.nextVersion!==previous)return invalid();return freeze({events,hasMore:value.hasMore,nextVersion:previous});
}
export const emptyQuantity=():QuantityInput=>({quantityMode:'units',units:'',packs:'',unitsPerPack:'',estimate:''});
export const emptyActual=():ActualInput=>({...emptyQuantity(),receivedAt:'',good:'',defect:'',reason:'',comment:'',correctionReason:'',correctionComment:''});
export function actualInput(line:SheetLine):ActualInput{
  if(!line.actual)return emptyActual();const a=line.actual,packs='packs'in a.quantity;
  const at=new Date(a.receivedAt),local=new Date(at.getTime()-at.getTimezoneOffset()*60000).toISOString().slice(0,16);
  return{...emptyActual(),receivedAt:local,quantityMode:packs?'packs':'units',units:String(a.receivedUnits),packs:packs?String(a.quantity.packs):'',unitsPerPack:packs?String(a.quantity.unitsPerPack):'',
    estimate:packs?String(a.quantity.estimate) as 'true'|'false':'',good:String(a.goodUnits),defect:String(a.defectUnits),reason:a.defectReason?.code??'',comment:a.defectReason?.comment??''};
}
const numeric=(v:string)=>/^(0|[1-9]\d{0,9})$/.test(v)&&count(Number(v))?Number(v):NaN;
export function quantityInput(input:QuantityInput):Data|null{
  const raw=input.quantityMode==='units'?{units:numeric(input.units)}:{packs:numeric(input.packs),unitsPerPack:numeric(input.unitsPerPack),estimate:input.estimate==='true'};
  return input.quantityMode==='packs'&&input.estimate===''||!quantity(raw)?null:raw;
}
export function createPayload(input:CreateInput){
  const errors:Record<string,string>={},lines=input.lines.map(l=>{const amount=quantityInput(l),retail=parseRubles(l.retail);
    if(!amount)errors[l.id+'.quantity']='Укажите получаемое количество и точность.';if(retail===null)errors[l.id+'.retail']='Укажите розничную цену.';
    if(amount&&quantity(amount)!.estimated&&l.unit!=='sheet')errors[l.id+'.quantity']='Оценка разрешена только для листов.';
    return{id:l.id,productId:l.productId,quantity:amount??{},retailPriceMinor:retail??''};});
  const payload:Data={title:input.title,lines};if(!validSheetCreate(payload))errors.form='Укажите название и от 1 до 50 строк ведомости.';
  return{errors,payload:Object.keys(errors).length?null:payload};
}
export function checkedPayload(input:ActualInput,line:SheetLine,options:ReceiptOptions|null,permissions:readonly string[]){
  const base:ReceiptInput={...emptyReceiptInput(),...input,productId:line.productId,unit:line.product.unit??'untracked',name:line.product.name,
    retail:(BigInt(line.retailPriceMinor)/100n).toString()+'.'+(BigInt(line.retailPriceMinor)%100n).toString().padStart(2,'0')};
  const result=receiptPayload(base,options,[{id:line.productId,name:line.product.name,unit:line.product.unit}],permissions);
  if(!result.payload)return result;const p=result.payload;
  return{errors:result.errors,payload:{lineId:line.id,receivedAt:p.receivedAt!,quantity:p.quantity!,goodUnits:p.goodUnits!,defectUnits:p.defectUnits!,defectReason:p.defectReason!,policy:p.policy!} as Data};
}
export function correctionPayload(input:ActualInput,line:SheetLine,options:PartialCorrectionOptions|null,permissions:readonly string[]){
  const errors:Record<string,string>={},amount=quantityInput(input),good=numeric(input.good),defect=numeric(input.defect);
  if(!amount||!count(good)||!count(defect)||good+defect!==quantity(amount)!.units)errors.quantity='Полученное должно равняться сумме годного и брака.';
  if(amount&&quantity(amount)!.estimated&&line.product.unit!=='sheet')errors.estimate='Оценка разрешена только для листов.';
  if(!options?.canCorrect||!options.policy||line.lotVersion!==options.lotVersion)errors.form='Загрузите актуальные данные исправления.';
  const correction=options?.recordCorrection.find(r=>r.code===input.correctionReason),reason=options?.stockWriteOff.find(r=>r.code===input.reason);
  if(!correction||correction.requiresComment&&!input.correctionComment.trim())errors.correctionReason='Выберите причину исправления и обязательный комментарий.';
  if(defect>0&&(!permissions.includes('stock.writeoff')||!reason||reason.requiresComment&&!input.comment.trim()))errors.reason='Нужны право списания, причина брака и обязательный комментарий.';
  for(const key of ['comment','correctionComment'] as const)if(input[key].length>1000||/[\u0000-\u001f\u007f]/.test(input[key]))errors[key]='Одна строка, до 1000 символов.';
  const payload:Data={lineId:line.id,lotVersion:options?.lotVersion??0,quantity:amount??{},goodUnits:good,defectUnits:defect,
    correctionReason:{code:input.correctionReason,comment:input.correctionComment},defectReason:defect>0?{code:input.reason,comment:input.comment}:null,policy:options?.policy??null};
  if(!Object.keys(errors).length&&!validSheetCorrection(payload))errors.form='Проверьте данные исправления.';
  return{errors,payload:Object.keys(errors).length?null:payload};
}
export function proposal(mode:SheetProposal['mode'],payload:Data,base:SheetSnapshot|null):SheetProposal{
  const valid=mode==='create'?validSheetCreate:mode==='confirm'?validSheetConfirm:validSheetCorrection;
  const copy=structuredClone(payload);if(!valid(copy)||mode!=='create'&&!base)throw Error('invalid_input');
  const command:Command={schemaVersion:1,commandId:crypto.randomUUID(),objectId:mode==='create'?crypto.randomUUID():base!.data.id,expectedVersion:mode==='create'?0:base!.version,
    type:'stock.receipt.sheet.'+(mode==='correct'?'correct':mode==='confirm'?'confirm':'create'),payload:copy};
  const body=JSON.stringify(command);if(new TextEncoder().encode(body).length>16384)throw Error('invalid_input');return freeze({mode,command,body,base:base?structuredClone(base):null});
}
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
export function appliedSheet(current:SheetSnapshot,p:SheetProposal,actorId:string):void{
  const {command:c,base}=p,d=current.data,payload=c.payload;
  if(current.version!==c.expectedVersion+1||d.id!==c.objectId)return invalid();
  if(p.mode==='create'){
    const lines=payload.lines as Data[];
    if(d.title!==(payload.title as string).trim()||d.preparedBy!==actorId||d.lines.length!==lines.length)return invalid();
    d.lines.forEach((line,i)=>{const input=lines[i]!;if(line.id!==input.id||line.productId!==input.productId||line.retailPriceMinor!==input.retailPriceMinor||
      !same(line.expectedQuantity,input.quantity)||line.status!=='pending')return invalid();});return;
  }
  if(!base||d.title!==base.data.title||d.preparedBy!==base.data.preparedBy||d.preparedAt!==base.data.preparedAt||d.lines.length!==base.data.lines.length)return invalid();
  const selected=p.mode==='confirm'?payload.lines as Data[]:[payload];
  for(let i=0;i<d.lines.length;i++){
    const line=d.lines[i]!,before=base.data.lines[i]!,input=selected.find(l=>l.lineId===line.id);
    if(!same(prepared(line),prepared(before)))return invalid();
    if(!input){if(line.status!==before.status||!same(line.actual,before.actual)||line.lotVersion!==before.lotVersion&&
      !(line.lotVersion!==null&&before.lotVersion!==null&&line.lotVersion>=before.lotVersion))return invalid();continue;}
    const a=line.actual;if(line.status!=='confirmed'||!a||!same(a.quantity,input.quantity)||a.goodUnits!==input.goodUnits||a.defectUnits!==input.defectUnits||!same(a.policy,input.policy))return invalid();
    const r=input.defectReason as Data|null;if(r===null?a.defectReason!==null:!a.defectReason||a.defectReason.code!==r.code||a.defectReason.comment!==r.comment)return invalid();
    if(p.mode==='confirm'){
      if(before.status!=='pending'||a.actorId!==actorId||a.commandId!==c.commandId||a.receivedAt!==input.receivedAt||a.correction!==null||line.lotVersion!==1)return invalid();
    }else{
      const old=before.actual,reason=input.correctionReason as Data,corr=a.correction;
      if(!old||a.actorId!==old.actorId||a.commandId!==old.commandId||a.createdAt!==old.createdAt||a.receivedAt!==old.receivedAt||line.lotVersion!==(input.lotVersion as number)+1||
        !corr||corr.actorId!==actorId||corr.commandId!==c.commandId||corr.version!==current.version||corr.reason.code!==reason.code||corr.reason.comment!==reason.comment)return invalid();
    }
  }
  if(selected.some(input=>!d.lines.some(l=>l.id===input.lineId)))return invalid();
}
export async function sheetJson(response:Response,signal:AbortSignal):Promise<unknown>{
  const maximum=1048576,length=response.headers.get('content-length');
  if(response.redirected||response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!=='application/json'||!response.body||
    length!==null&&(!/^\d+$/.test(length)||Number(length)>maximum)){void response.body?.cancel().catch(()=>{});return invalid();}
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;const cancel=()=>{void reader.cancel().catch(()=>{});};signal.addEventListener('abort',cancel,{once:true});
  try{signal.throwIfAborted();for(;;){const {done,value}=await reader.read();signal.throwIfAborted();if(done)break;size+=value.byteLength;if(size>maximum)return invalid();chunks.push(value.slice());}
    if(length!==null&&Number(length)!==size)return invalid();const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)) as unknown;
  }catch(error){cancel();throw error;}finally{signal.removeEventListener('abort',cancel);reader.releaseLock();}
}
