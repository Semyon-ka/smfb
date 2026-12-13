import type {Command,Data} from '../../platform/commands.js';
import {isUuid,money,record,timestamp} from '../../stock/schema.js';
import {cashMovementCommandType,privateCashMovementType,validCashMovementPayload,validCashPayload,validWorkDate} from '../../cash/schema.js';
import type {CashMovement} from '../../cash/schema.js';
import type {CashDaySummary, PayoutTotals} from '../../cash/day-summary.js';
import {parseRubles} from '../settings/fields.js';
import {freeze} from '../receipt-editor/client.js';
export {freeze} from '../receipt-editor/client.js';
export {sheetJson as cashJson} from '../receipt-progress/client.js';
export type CashMode='open'|'join'|'handover'|'count';
export type CashInput=Readonly<{actual:string;comment:string;declaredWorkDate:string}>;
export type CashCount=Readonly<{id:string;periodId:string;actorId:string;kind:'open'|'count'|'handover';expectedMinor:string|null;actualMinor:string;differenceMinor:string|null;comment:string;settingsDocumentId:string|null;settingsVersion:number|null;occurredAt:string}>;
export type CashWorkday=Readonly<{id:string;actorId:string;declaredWorkDate:string;mode:'helper'|'responsible';startedAt:string}>;
export type CashData=Readonly<{registerId:string;period:Readonly<{id:string;state:'open'|'closed';openedBy:string;openedAt:string;closedAt:string|null}>;responsibleId:string|null;expectedMinor:string|null;workday:CashWorkday|null;lastCount:CashCount|null}>;
export type CashSnapshot=Readonly<{version:number;data:CashData}>;
export type CashCurrent=Readonly<{registerId:string;snapshot:CashSnapshot|null;expectedMinor:string|null;policy:Readonly<{documentId:string;version:number;discrepancyCommentRequired:boolean;expenseCommentRequired?:boolean}>|null;proposalRequired:boolean;joinAvailable?:boolean;daySummary?:CashDaySummary}>;
type CashVisibleEvent=Readonly<{version:number;commandId:string;actorId:string;kind:'cash.open'|'cash.count'|'cash.join'|'cash.handover'|'cash.work.finish'|'money.fact'|typeof cashMovementCommandType;periodId:string;countId:string|null;count:CashCount|null;workdayId:string|null;occurredAt:string;movement?:CashMovement}>;
export type CashEvent=CashVisibleEvent|Readonly<{version:number;kind:typeof privateCashMovementType}>;
export type CashHistory=Readonly<{events:readonly CashEvent[];hasMore:boolean}>;
export type CashProposal=Readonly<{mode:CashMode;command:Command;body:string;base:CashCurrent}>;
const invalid=():never=>{throw Error('invalid_response');};
const version=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>0;
const signed=(v:unknown):v is string=>typeof v==='string'&&/^(0|-?[1-9]\d{0,39})$/.test(v);
const expected=(v:unknown):v is string|null=>v===null||signed(v);
const nullableUuid=(v:unknown):v is string|null=>v===null||isUuid(v);
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const totalMinor=(value:unknown):value is string=>typeof value==='string'&&/^(?:0|[1-9]\d{0,39})$/.test(value);

function payoutSummary(value:unknown):NonNullable<CashDaySummary['payouts']>{
  if(!record(value)||typeof value.recorded!=='boolean')return invalid();
  const visible:Partial<Record<'staff'|'supplier'|'courier',PayoutTotals>>={};
  for(const kind of ['staff','supplier','courier'] as const){
    if(!Object.hasOwn(value,kind))continue;
    const entry=value[kind];
    if(!value.recorded||!record(entry)||!totalMinor(entry.registerMinor)||!totalMinor(entry.otherCashMinor)||
      !totalMinor(entry.transferMinor))return invalid();
    visible[kind]={registerMinor:entry.registerMinor,otherCashMinor:entry.otherCashMinor,transferMinor:entry.transferMinor};
  }
  return{recorded:value.recorded,...visible};
}

function daySummary(value:unknown):CashDaySummary{
  if(!record(value)||!validWorkDate(value.date)||typeof value.timeZone!=='string'||value.timeZone.length>100||
    !/^(?:UTC|[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(value.timeZone)||!record(value.customer)||!record(value.internal))
    return invalid();
  const customer=(entry:unknown)=>{
    if(!record(entry)||!totalMinor(entry.receivedMinor)||!totalMinor(entry.refundedMinor))return invalid();
    return{receivedMinor:entry.receivedMinor,refundedMinor:entry.refundedMinor};
  };
  const internal=(entry:unknown)=>{
    if(!record(entry)||!totalMinor(entry.depositMinor)||!totalMinor(entry.withdrawalMinor)||!totalMinor(entry.expenseMinor))return invalid();
    return{depositMinor:entry.depositMinor,withdrawalMinor:entry.withdrawalMinor,expenseMinor:entry.expenseMinor};
  };
  return{date:value.date,timeZone:value.timeZone,customer:{
    cash:customer(value.customer.cash),card:customer(value.customer.card),
    qr:customer(value.customer.qr),transfer:customer(value.customer.transfer),
  },internal:{cash:internal(value.internal.cash),transfer:internal(value.internal.transfer)},
    ...(value.payouts===undefined?{}:{payouts:payoutSummary(value.payouts)})};
}
function count(value:unknown):CashCount{
  if(!record(value)||!isUuid(value.id)||!isUuid(value.periodId)||!isUuid(value.actorId)||!['open','count','handover'].includes(value.kind as string)||
    !expected(value.expectedMinor)||!money(value.actualMinor)||!expected(value.differenceMinor)||typeof value.comment!=='string'||value.comment.length>1000||value.comment.includes('\0')||
    !nullableUuid(value.settingsDocumentId)||!(value.settingsVersion===null||version(value.settingsVersion))||!timestamp(value.occurredAt))return invalid();
  const diff=value.expectedMinor===null?null:String(BigInt(value.actualMinor as string)-BigInt(value.expectedMinor));
  if(diff!==value.differenceMinor||(value.settingsDocumentId===null)!==(value.settingsVersion===null))return invalid();
  return{id:value.id,periodId:value.periodId,actorId:value.actorId,kind:value.kind as CashCount['kind'],expectedMinor:value.expectedMinor,actualMinor:value.actualMinor as string,differenceMinor:diff,comment:value.comment,settingsDocumentId:value.settingsDocumentId,settingsVersion:value.settingsVersion as number|null,occurredAt:value.occurredAt as string};
}
export function cashSnapshot(value:unknown,registerId:string,actorId:string):CashSnapshot{
  if(!record(value)||!version(value.version)||!record(value.data))return invalid();const d=value.data,p=d.period,w=d.workday;
  if(d.registerId!==registerId||!record(p)||!isUuid(p.id)||!['open','closed'].includes(p.state as string)||!isUuid(p.openedBy)||!timestamp(p.openedAt)||
    !(p.closedAt===null||timestamp(p.closedAt))||p.state==='open'&&p.closedAt!==null||p.state==='closed'&&p.closedAt===null||!nullableUuid(d.responsibleId)||!expected(d.expectedMinor))return invalid();
  let workday:CashWorkday|null=null;if(w!==null){if(!record(w)||!isUuid(w.id)||w.actorId!==actorId||!validWorkDate(w.declaredWorkDate)||!['helper','responsible'].includes(w.mode as string)||!timestamp(w.startedAt))return invalid();
    workday={id:w.id,actorId,declaredWorkDate:w.declaredWorkDate,mode:w.mode as CashWorkday['mode'],startedAt:w.startedAt as string};}
  return freeze({version:value.version,data:{registerId,period:{id:p.id,state:p.state as 'open'|'closed',openedBy:p.openedBy,openedAt:p.openedAt as string,closedAt:p.closedAt as string|null},responsibleId:d.responsibleId,expectedMinor:d.expectedMinor,workday,lastCount:d.lastCount===null?null:count(d.lastCount)}});
}
export function cashCurrent(value:unknown,actorId:string):CashCurrent{
  if(!record(value)||!isUuid(value.registerId)||!expected(value.expectedMinor)||typeof value.proposalRequired!=='boolean'||
    value.joinAvailable!==undefined&&typeof value.joinAvailable!=='boolean')return invalid();
  const snapshot=value.snapshot===null?null:cashSnapshot(value.snapshot,value.registerId,actorId),p=value.policy;
  if(snapshot?value.expectedMinor!==snapshot.data.expectedMinor:value.expectedMinor!==null)return invalid();
  if(p!==null&&(!record(p)||!isUuid(p.documentId)||!version(p.version)||typeof p.discrepancyCommentRequired!=='boolean'||
    p.expenseCommentRequired!==undefined&&typeof p.expenseCommentRequired!=='boolean'))return invalid();
  return freeze({registerId:value.registerId,snapshot,expectedMinor:value.expectedMinor,policy:p===null?null:{documentId:(p as Data).documentId as string,version:(p as Data).version as number,discrepancyCommentRequired:(p as Data).discrepancyCommentRequired as boolean,
    ...((p as Data).expenseCommentRequired===undefined?{}:{expenseCommentRequired:(p as Data).expenseCommentRequired as boolean})},proposalRequired:value.proposalRequired,
    ...(value.joinAvailable===undefined?{}:{joinAvailable:value.joinAvailable}),
    ...(value.daySummary===undefined?{}:{daySummary:daySummary(value.daySummary)})});
}
export function cashHistory(value:unknown,after=0):CashHistory{
  if(!record(value)||!Array.isArray(value.events)||value.events.length>100||typeof value.hasMore!=='boolean'||value.hasMore&&value.events.length!==100)return invalid();let previous=after;
  const events:CashEvent[]=value.events.map(v=>{
    if(!record(v)||v.version!==previous+1||!version(v.version))return invalid();previous=v.version;
    if(v.kind===privateCashMovementType){
      if(Object.keys(v).length!==2)return invalid();
      return{version:v.version,kind:privateCashMovementType};
    }
    if(!isUuid(v.commandId)||!isUuid(v.actorId)||!isUuid(v.periodId)||!nullableUuid(v.workdayId)||
      !['cash.open','cash.count','cash.join','cash.handover','cash.work.finish','money.fact',cashMovementCommandType].includes(v.kind as string)||!timestamp(v.occurredAt))return invalid();
    const c=v.count===null?null:count(v.count);if(v.countId!==(c?.id??null)||c&&(c.id!==v.commandId||c.actorId!==v.actorId||c.periodId!==v.periodId||'cash.'+c.kind!==v.kind)||
      ['cash.open','cash.count','cash.handover'].includes(v.kind as string)!==(c!==null))return invalid();
    const event={version:v.version,commandId:v.commandId,actorId:v.actorId,kind:v.kind as CashVisibleEvent['kind'],periodId:v.periodId,countId:c?.id??null,count:c,workdayId:v.workdayId,occurredAt:v.occurredAt as string};
    if(v.kind===cashMovementCommandType){
      if(v.workdayId===null||!record(v.movement)||!validCashMovementPayload(v.movement as Data))return invalid();
      return{...event,movement:v.movement as CashMovement};
    }
    if(Object.hasOwn(v,'movement'))return invalid();
    return event;});
  return freeze({events,hasMore:value.hasMore});
}
export const emptyCashInput=():CashInput=>({actual:'',comment:'',declaredWorkDate:''});
export function cashModes(current:CashCurrent,actorId:string):CashMode[]{const d=current.snapshot?.data;if(!d||d.period.state!=='open')return['open'];
  return[...(current.joinAvailable===true&&current.proposalRequired&&d.responsibleId?['join' as const]:[]),
    ...(d.responsibleId!==actorId||!d.workday?['handover' as const]:[]),'count'];}
export function cashPayload(mode:CashMode,input:CashInput,current:CashCurrent,actorId:string){
  const errors:Record<string,string>={};if(!cashModes(current,actorId).includes(mode))errors.form='Обновите кассу и выберите доступное действие.';
  const actual=mode==='join'?null:parseRubles(input.actual),difference=actual===null||current.expectedMinor===null?null:String(BigInt(actual)-BigInt(current.expectedMinor));
  if(mode!=='join'&&actual===null)errors.actual='Укажите фактическую сумму в рублях, до двух знаков после запятой.';
  if(mode!=='count'){
    const activeDate=current.snapshot?.data.workday?.declaredWorkDate;
    if(activeDate&&input.declaredWorkDate!==activeDate)errors.declaredWorkDate='Укажите дату уже начатого рабочего дня ('+activeDate+').';
    else if(!validWorkDate(input.declaredWorkDate))errors.declaredWorkDate='Выберите дату своего рабочего дня.';
  }
  if(mode!=='join'&&(input.comment.length>1000||input.comment.includes('\0')))errors.comment='Комментарий до 1000 символов.';
  if(mode!=='join'&&difference!==null&&difference!=='0'){
    if(!current.policy)errors.form='Не удалось получить правило расхождения. Обновите кассу.';
    else if(current.policy.discrepancyCommentRequired&&!input.comment.trim())errors.comment='Для расхождения нужен комментарий.';
  }
  const payload:Data=mode==='join'?{declaredWorkDate:input.declaredWorkDate}:{actualMinor:actual??'',comment:input.comment,...(mode==='count'?{}:{declaredWorkDate:input.declaredWorkDate})};
  if(!Object.keys(errors).length&&!validCashPayload('cash.'+mode,payload))errors.form='Проверьте данные кассы.';
  return{payload:Object.keys(errors).length?null:payload,errors,difference};
}
export function cashProposal(mode:CashMode,payload:Data,current:CashCurrent):CashProposal{
  if(!validCashPayload('cash.'+mode,payload))throw Error('invalid_input');const command:Command={schemaVersion:1,commandId:crypto.randomUUID(),objectId:current.registerId,expectedVersion:current.snapshot?.version??0,type:'cash.'+mode,payload:structuredClone(payload)};
  const body=JSON.stringify(command);if(new TextEncoder().encode(body).length>16384)throw Error('invalid_input');return freeze({mode,command,body,base:structuredClone(current)});
}
export function appliedCash(current:CashSnapshot,p:CashProposal,actorId:string){
  const c=p.command,d=current.data,base=p.base.snapshot?.data;if(current.version!==c.expectedVersion+1||d.period.state!=='open')return invalid();
  if(p.mode!=='open'&&!same(d.period,base?.period))return invalid();
  const matchesWorkday=(mode:CashWorkday['mode'])=>{
    const day=d.workday, prior=base?.workday;
    return !!day&&day.actorId===actorId&&day.declaredWorkDate===c.payload.declaredWorkDate&&
      (prior?same(day,prior):day.id===c.commandId&&day.mode===mode);
  };
  if(p.mode==='join'){
    if(!matchesWorkday('helper')||d.responsibleId!==base?.responsibleId||!same(d.lastCount,base?.lastCount)||d.expectedMinor!==base?.expectedMinor)return invalid();
  }else{
    const v=d.lastCount;if(!v||v.periodId!==d.period.id||v.id!==c.commandId||v.actorId!==actorId||v.kind!==p.mode||v.actualMinor!==c.payload.actualMinor||v.comment!==c.payload.comment||v.expectedMinor!==p.base.expectedMinor||d.expectedMinor!==v.actualMinor)return invalid();
    if(p.mode==='count'){if(d.responsibleId!==base?.responsibleId||!same(d.workday,base?.workday))return invalid();}
    else if(d.responsibleId!==actorId||!matchesWorkday('responsible'))return invalid();
    if(p.mode==='open'&&(d.period.id!==c.commandId||d.period.openedBy!==actorId))return invalid();
  }
}
export function cashRubles(value:string|null){if(value===null)return'Неизвестно';const n=BigInt(value),a=n<0n?-n:n;return(n<0n?'−':'')+(a/100n).toString()+','+(a%100n).toString().padStart(2,'0')+' ₽';}
