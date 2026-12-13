import{createHash}from'node:crypto';
import type{Database}from'better-sqlite3';
import{CommandError}from'../platform/commands.js';
import type{CommandContext,CommandDefinition,Command,Data,Snapshot}from'../platform/commands.js';
import{requirePermissions,readAccess}from'../access/policy.js';
import{validConfiguration}from'../settings/schema.js';
import{cashMovementCommandType,privateCashMovementType,validCashMovementPayload,validCashPayload}from'./schema.js';
import{cashPayoutsAfterCount}from'./private-movements.js';
import{readCashDaySummary}from'./day-summary.js';
import type{CashDayCalendar}from'./day-summary.js';

type Register={id:string;version:number;current_period_id:string|null;responsible_id:string|null};
type Period={id:string;state:'open'|'closed';opened_by:string;opened_at:string;closed_at:string|null};
type Workday={id:string;actor_id:string;declared_work_date:string;mode:'helper'|'responsible';started_at:string};
type Count={id:string;period_id:string;actor_id:string;kind:string;expected_minor:string|null;actual_minor:string;difference_minor:string|null;movement_cursor:number;ledger_cursor:number;internal_movement_cursor:number;comment:string;settings_document_id:string|null;settings_version:number|null;occurred_at:string};
function invalid():never{throw new CommandError('VALIDATION_ERROR');}
const readRights=['section.cash','cash.read'] as const,writeRights=[...readRights,'cash.record'] as const;
export function cashRegisterId(ctx:Pick<CommandContext,'tenantId'|'locationId'>):string{const h=createHash('sha256').update(JSON.stringify(['cash-register',ctx.tenantId,ctx.locationId])).digest('hex');return`${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`;}
function register(db:Database,ctx:CommandContext):Register|undefined{return db.prepare<[string,string],Register>('SELECT id,version,current_period_id,responsible_id FROM cash_registers WHERE tenant_id=? AND location_id=?').get(ctx.tenantId,ctx.locationId);}
function period(db:Database,ctx:CommandContext,r:Register):Period|undefined{return db.prepare<[string,string,string|null],Period>('SELECT id,state,opened_by,opened_at,closed_at FROM cash_periods WHERE tenant_id=? AND location_id=? AND id=?').get(ctx.tenantId,ctx.locationId,r.current_period_id);}
export function activeCashWorkday(db:Database,ctx:CommandContext,actorId=ctx.actorId):Workday|undefined{return db.prepare<[string,string,string],Workday>(`SELECT s.id,s.actor_id,s.declared_work_date,s.mode,s.started_at FROM cash_work_starts s
 WHERE s.tenant_id=? AND s.location_id=? AND s.actor_id=? AND NOT EXISTS(SELECT 1 FROM cash_work_finishes f WHERE f.tenant_id=s.tenant_id AND f.start_id=s.id)`).get(ctx.tenantId,ctx.locationId,actorId);}
export function lastCashCount(db:Database,ctx:CommandContext):Count|undefined{return db.prepare<[string,string],Count>('SELECT * FROM cash_counts WHERE tenant_id=? AND location_id=? ORDER BY sequence DESC LIMIT 1').get(ctx.tenantId,ctx.locationId);}
export function expectedCash(db:Database,ctx:CommandContext):string|null{
 const last=lastCashCount(db,ctx);
 if(!last)return null;
 const deltas=db.prepare<[string,string,number,string,string,number],{delta:string}>(`
  SELECT CAST(delta_minor AS TEXT) AS delta FROM cash_movements
    WHERE tenant_id=? AND location_id=? AND sequence>?
  UNION ALL
  SELECT CAST(CASE kind WHEN 'deposit' THEN amount_minor ELSE -amount_minor END AS TEXT)
    FROM cash_internal_movements WHERE tenant_id=? AND location_id=? AND sequence>? AND method='cash'
 `).iterate(ctx.tenantId,ctx.locationId,last.movement_cursor,ctx.tenantId,ctx.locationId,last.internal_movement_cursor);
 let result=BigInt(last.actual_minor);
 for(const {delta} of deltas)result+=BigInt(delta);
 return String(result-cashPayoutsAfterCount(db,ctx,last.id));
}
function currentPolicy(db:Database,ctx:CommandContext){
 const row=db.prepare<[string,string],{document_id:string;version:number;configuration:string}>(`
  SELECT document_id,version,configuration FROM settings_revisions
    WHERE tenant_id=? AND location_id=? ORDER BY version DESC LIMIT 1
 `).get(ctx.tenantId,ctx.locationId);
 if(!row)return null;
 const config:unknown=JSON.parse(row.configuration);
 if(!validConfiguration(config))throw new CommandError('INTERNAL_ERROR');
 return{documentId:row.document_id,version:row.version,comments:config.cashCommentRequired};
}
function movementPolicy(db:Database,ctx:CommandContext,kind:'deposit'|'withdrawal'|'expense',comment:string){
 const policy=currentPolicy(db,ctx);
 if(!policy||(policy.comments[kind]&&!comment.trim()))return invalid();
 return policy;
}
const workDTO=(w:Workday)=>({id:w.id,actorId:w.actor_id,declaredWorkDate:w.declared_work_date,mode:w.mode,startedAt:w.started_at});
const countDTO=(c:Count)=>({id:c.id,periodId:c.period_id,actorId:c.actor_id,kind:c.kind,expectedMinor:c.expected_minor,actualMinor:c.actual_minor,differenceMinor:c.difference_minor,comment:c.comment,settingsDocumentId:c.settings_document_id,settingsVersion:c.settings_version,occurredAt:c.occurred_at});
function data(db:Database,ctx:CommandContext,r:Register):Data{const p=period(db,ctx,r);if(!p)throw new CommandError('INTERNAL_ERROR');const w=activeCashWorkday(db,ctx),c=lastCashCount(db,ctx);return{registerId:r.id,period:{id:p.id,state:p.state,openedBy:p.opened_by,openedAt:p.opened_at,closedAt:p.closed_at},responsibleId:r.responsible_id,expectedMinor:expectedCash(db,ctx),workday:w?workDTO(w):null,lastCount:c?{id:c.id,periodId:c.period_id,actorId:c.actor_id,kind:c.kind,expectedMinor:c.expected_minor,actualMinor:c.actual_minor,differenceMinor:c.difference_minor,comment:c.comment,settingsDocumentId:c.settings_document_id,settingsVersion:c.settings_version,occurredAt:c.occurred_at}:null};}
export function readCashCurrent(db:Database,ctx:CommandContext,calendar?:CashDayCalendar){
 const access=requirePermissions(db,ctx,readRights),r=register(db,ctx);
 const openPeriodId=r&&period(db,ctx,r)?.state==='open'?r.current_period_id:null;
 const proposalRequired=access.permissions.includes('cash.record')&&(!openPeriodId||!hasCashParticipation(db,ctx,openPeriodId));
 const joinAvailable=proposalRequired&&!!openPeriodId&&!!r?.responsible_id&&hasCashParticipation(db,ctx,openPeriodId,r.responsible_id);
 const policy=currentPolicy(db,ctx);
 return{registerId:cashRegisterId(ctx),snapshot:r?{version:r.version,data:data(db,ctx,r)}:null,expectedMinor:expectedCash(db,ctx),
  policy:policy?{documentId:policy.documentId,version:policy.version,discrepancyCommentRequired:policy.comments.discrepancy,
   expenseCommentRequired:policy.comments.expense}:null,
  proposalRequired,joinAvailable,...(calendar?{daySummary:readCashDaySummary(db,ctx,calendar,access)}:{})};
}
export function readCashHistory(db:Database,ctx:CommandContext,after=0){
 requirePermissions(db,ctx,readRights);
 if(!Number.isSafeInteger(after)||after<0)invalid();
 const rows=db.prepare<[string,string,number],{
  version:number;command_id:string;actor_id:string;kind:string;period_id:string;count_id:string|null;
  workday_id:string|null;occurred_at:string;movement_kind:string|null;method:string|null;
  amount_minor:string|null;purpose:string|null;comment:string|null;
 }>(`
  SELECT e.version,e.command_id,e.actor_id,e.kind,e.period_id,e.count_id,e.workday_id,e.occurred_at,
    m.kind AS movement_kind,m.method,CAST(m.amount_minor AS TEXT) AS amount_minor,m.purpose,m.comment
  FROM cash_events e LEFT JOIN cash_internal_movements m
    ON m.tenant_id=e.tenant_id AND m.location_id=e.location_id AND m.command_id=e.command_id
  WHERE e.tenant_id=? AND e.location_id=? AND e.version>? ORDER BY e.version LIMIT 101
 `).all(ctx.tenantId,ctx.locationId,after);
 const events=rows.slice(0,100).map(e=>{
  if(e.kind===privateCashMovementType)return{version:e.version,kind:privateCashMovementType};
  const c=e.count_id?db.prepare<[string,string,string],Count>(
   'SELECT * FROM cash_counts WHERE tenant_id=? AND location_id=? AND id=?').get(ctx.tenantId,ctx.locationId,e.count_id):undefined;
  const event={version:e.version,commandId:e.command_id,actorId:e.actor_id,kind:e.kind,periodId:e.period_id,
   countId:e.count_id,count:c?countDTO(c):null,workdayId:e.workday_id,occurredAt:e.occurred_at};
  if(e.kind!==cashMovementCommandType)return event;
  const movement={kind:e.movement_kind,method:e.method,amountMinor:e.amount_minor,purpose:e.purpose,comment:e.comment};
  if(!validCashMovementPayload(movement))throw new CommandError('INTERNAL_ERROR');
  return{...event,movement};
 });
 return{events,hasMore:rows.length>100};
}
function notify(db:Database,ctx:CommandContext,countId:string,at:string){const recipients=db.prepare<[string,string],{account_id:string}>(`SELECT p.account_id FROM staff_assignments p JOIN staff_accounts a ON a.tenant_id=p.tenant_id AND a.id=p.account_id WHERE p.tenant_id=? AND p.location_id=? AND p.enabled=1 AND p.role='admin' AND a.disabled=0`).all(ctx.tenantId,ctx.locationId);for(const row of recipients){const access=readAccess(db,{...ctx,actorId:row.account_id});if(readRights.every(p=>access.permissions.includes(p)))db.prepare('INSERT INTO cash_notifications(tenant_id,location_id,count_id,recipient_id,created_at) VALUES(?,?,?,?,?)').run(ctx.tenantId,ctx.locationId,countId,row.account_id,at);}}
function startWork(db:Database,ctx:CommandContext,c:Command,periodId:string,mode:'helper'|'responsible',at:string){const w=activeCashWorkday(db,ctx);if(w){if(w.declared_work_date!==c.payload.declaredWorkDate)invalid();return w.id;}db.prepare('INSERT INTO cash_work_starts(tenant_id,location_id,id,register_id,period_id,actor_id,declared_work_date,mode,started_at) VALUES(?,?,?,?,?,?,?,?,?)').run(ctx.tenantId,ctx.locationId,c.commandId,c.objectId,periodId,ctx.actorId,c.payload.declaredWorkDate,mode,at);return c.commandId;}
export function hasCashParticipation(db:Database,ctx:CommandContext,periodId:string,actorId=ctx.actorId):boolean{const w=activeCashWorkday(db,ctx,actorId);return!!w&&!!db.prepare('SELECT 1 FROM cash_participations WHERE tenant_id=? AND location_id=? AND period_id=? AND actor_id=? AND workday_id=?').get(ctx.tenantId,ctx.locationId,periodId,actorId,w.id);}
export function requireCashPayoutPeriod(db:Database,ctx:CommandContext,periodId:string,comment:string){
 requirePermissions(db,ctx,writeRights);
 const r=register(db,ctx),w=activeCashWorkday(db,ctx);
 if(!r||!w||r.current_period_id!==periodId||period(db,ctx,r)?.state!=='open'||
   !hasCashParticipation(db,ctx,periodId)||lastCashCount(db,ctx)?.period_id!==periodId)
  throw new CommandError('FORBIDDEN');
 movementPolicy(db,ctx,'expense',comment);
 return{registerId:r.id,periodId,workdayId:w.id};
}
function participate(db:Database,ctx:CommandContext,c:Command,periodId:string,workdayId:string,mode:'helper'|'responsible',at:string){db.prepare('INSERT INTO cash_participations(tenant_id,location_id,period_id,actor_id,workday_id,command_id,mode,joined_at) VALUES(?,?,?,?,?,?,?,?)').run(ctx.tenantId,ctx.locationId,periodId,ctx.actorId,workdayId,c.commandId,mode,at);}
function physicalCount(db:Database,ctx:CommandContext,c:Command,periodId:string,kind:'open'|'count'|'handover',at:string){const expected=expectedCash(db,ctx),actual=c.payload.actualMinor as string,difference=expected===null?null:String(BigInt(actual)-BigInt(expected)),policy=currentPolicy(db,ctx),comment=c.payload.comment as string;
 if(difference!==null&&difference!=='0'&&(!policy||(policy.comments.discrepancy&&!comment.trim())))invalid();
 const cursor=db.prepare<[string,string],{n:number}>('SELECT coalesce(max(sequence),0) n FROM cash_movements WHERE tenant_id=? AND location_id=?').get(ctx.tenantId,ctx.locationId)!.n;
 const ledgerCursor=db.prepare<[string,string],{n:number}>('SELECT coalesce(max(sequence),0) n FROM cash_ledger_receipts WHERE tenant_id=? AND location_id=?').get(ctx.tenantId,ctx.locationId)!.n;
 const internalCursor=db.prepare<[string,string],{n:number}>(
  'SELECT coalesce(max(sequence),0) n FROM cash_internal_movements WHERE tenant_id=? AND location_id=?'
 ).get(ctx.tenantId,ctx.locationId)!.n;
 db.prepare(`INSERT INTO cash_counts(tenant_id,location_id,id,register_id,period_id,actor_id,kind,expected_minor,actual_minor,difference_minor,movement_cursor,ledger_cursor,comment,settings_document_id,settings_version,occurred_at,internal_movement_cursor)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,c.commandId,c.objectId,periodId,ctx.actorId,kind,expected,actual,difference,cursor,ledgerCursor,comment,policy?.documentId??null,policy?.version??null,at,internalCursor);
 if(difference!==null&&difference!=='0')notify(db,ctx,c.commandId,at);
 return c.commandId;
}
function recordMovement(db:Database,ctx:CommandContext,c:Command,periodId:string,at:string):string{
 const workday=activeCashWorkday(db,ctx);
 if(!workday||!hasCashParticipation(db,ctx,periodId)||lastCashCount(db,ctx)?.period_id!==periodId)
  throw new CommandError('FORBIDDEN');
 const movement=c.payload;
 if(!validCashMovementPayload(movement))return invalid();
 const policy=movementPolicy(db,ctx,movement.kind,movement.comment);
 db.prepare(`INSERT INTO cash_internal_movements(tenant_id,location_id,register_id,period_id,workday_id,actor_id,
  command_id,kind,method,amount_minor,purpose,comment,settings_document_id,settings_version,occurred_at)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,c.objectId,periodId,workday.id,ctx.actorId,
   c.commandId,movement.kind,movement.method,BigInt(movement.amountMinor),movement.purpose.trim(),movement.comment,
   policy.documentId,policy.version,at);
 return workday.id;
}
export function appendCashEvent(db:Database,ctx:CommandContext,input:{registerId:string;commandId:string;kind:string;periodId:string;countId?:string|null;workdayId?:string|null;at:string}){db.prepare('UPDATE cash_registers SET version=version+1 WHERE tenant_id=? AND location_id=? AND id=?').run(ctx.tenantId,ctx.locationId,input.registerId);const r=register(db,ctx);if(!r)throw new CommandError('INTERNAL_ERROR');db.prepare('INSERT INTO cash_events(tenant_id,location_id,register_id,version,command_id,actor_id,kind,period_id,count_id,workday_id,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(ctx.tenantId,ctx.locationId,r.id,r.version,input.commandId,ctx.actorId,input.kind,input.periodId,input.countId??null,input.workdayId??null,input.at);}
const types=['cash.open','cash.count','cash.join','cash.handover','cash.work.finish',cashMovementCommandType] as const;
export const cashCommands:Readonly<Record<string,CommandDefinition>>=Object.freeze(Object.fromEntries(types.map(type=>[type,Object.freeze({
 type,validate:(payload:Data)=>validCashPayload(type,payload),
 authorize(db:Database,ctx:CommandContext,c:Command){requirePermissions(db,ctx,writeRights);if(c.objectId!==cashRegisterId(ctx))throw new CommandError('FORBIDDEN');return true;},
 read(db:Database,ctx:CommandContext):Snapshot|null{const r=register(db,ctx);return r?{version:r.version,data:data(db,ctx,r)}:null;},
 apply(db:Database,ctx:CommandContext,c:Command){const at=new Date().toISOString();let r=register(db,ctx),periodId=r?.current_period_id??null,countId:string|null=null,workdayId:string|null=null;
  if(type==='cash.open'){
   if(r&&period(db,ctx,r)?.state==='open')invalid();
   if(!r){db.prepare('INSERT INTO cash_registers(tenant_id,location_id,id,version) VALUES(?,?,?,0)').run(ctx.tenantId,ctx.locationId,c.objectId);r=register(db,ctx)!;}
   periodId=c.commandId;db.prepare('INSERT INTO cash_periods(tenant_id,location_id,id,register_id,state,opened_by,opened_at) VALUES(?,?,?,?,?,?,?)').run(ctx.tenantId,ctx.locationId,periodId,c.objectId,'open',ctx.actorId,at);
   db.prepare('UPDATE cash_registers SET current_period_id=?,responsible_id=? WHERE tenant_id=? AND location_id=?').run(periodId,ctx.actorId,ctx.tenantId,ctx.locationId);
   workdayId=startWork(db,ctx,c,periodId,'responsible',at);participate(db,ctx,c,periodId,workdayId,'responsible',at);countId=physicalCount(db,ctx,c,periodId,'open',at);
  }else{
   if(!r||!periodId||period(db,ctx,r)?.state!=='open')invalid();
   if(type===cashMovementCommandType){
    workdayId=recordMovement(db,ctx,c,periodId,at);
   }else if(type==='cash.join'){
    if(!r.responsible_id||!hasCashParticipation(db,ctx,periodId,r.responsible_id)||hasCashParticipation(db,ctx,periodId))invalid();workdayId=startWork(db,ctx,c,periodId,'helper',at);participate(db,ctx,c,periodId,workdayId,'helper',at);
   }else if(type==='cash.work.finish'){
    const w=activeCashWorkday(db,ctx);if(!w)invalid();workdayId=w.id;db.prepare('INSERT INTO cash_work_finishes(tenant_id,location_id,id,start_id,actor_id,finished_at) VALUES(?,?,?,?,?,?)').run(ctx.tenantId,ctx.locationId,c.commandId,w.id,ctx.actorId,at);
   }else if(type==='cash.handover'){
    const w=activeCashWorkday(db,ctx);if(w&&r.responsible_id===ctx.actorId)invalid();if(w&&w.declared_work_date!==c.payload.declaredWorkDate)invalid();
    workdayId=w?.id??startWork(db,ctx,c,periodId,'responsible',at);if(!hasCashParticipation(db,ctx,periodId))participate(db,ctx,c,periodId,workdayId,'responsible',at);countId=physicalCount(db,ctx,c,periodId,'handover',at);
    db.prepare('UPDATE cash_registers SET responsible_id=? WHERE tenant_id=? AND location_id=?').run(ctx.actorId,ctx.tenantId,ctx.locationId);
   }else{countId=physicalCount(db,ctx,c,periodId,'count',at);}
  }
  if(!periodId)throw new CommandError('INTERNAL_ERROR');appendCashEvent(db,ctx,{registerId:c.objectId,commandId:c.commandId,kind:type,periodId,countId,workdayId,at});
 },
 project(db:Database,ctx:CommandContext,_c:Command,value:Data){requirePermissions(db,ctx,writeRights);return value;},
 auditReason:(p:Data)=>typeof p.comment==='string'&&p.comment.length?p.comment:null,
})])));
