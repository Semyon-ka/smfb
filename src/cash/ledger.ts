import type{Database}from'better-sqlite3';
import type{CommandContext}from'../platform/commands.js';
import{requirePermissions,requireTransaction}from'../access/policy.js';
import type{Permission}from'../access/policy.js';
import{ledgerCommands}from'../money/ledger.js';
import type{LedgerBoundary,MoneyFact,ProposedFact}from'../money/ledger.js';
import{appendCashEvent,hasCashParticipation,lastCashCount}from'./period.js';

export const cashRecordingPermissions=Object.freeze(['section.cash','cash.read','cash.record'] as const);

function currentRegister(db:Database,ctx:CommandContext){
 return db.prepare<[string,string],{id:string;open_period_id:string|null}>(`SELECT r.id,p.id AS open_period_id
  FROM cash_registers r LEFT JOIN cash_periods p ON p.tenant_id=r.tenant_id AND p.location_id=r.location_id
    AND p.id=r.current_period_id AND p.state='open'
  WHERE r.tenant_id=? AND r.location_id=?`).get(ctx.tenantId,ctx.locationId);
}
function cashAnchor(db:Database,ctx:CommandContext,openPeriodId:string|null|undefined){
 return openPeriodId&&hasCashParticipation(db,ctx,openPeriodId)?lastCashCount(db,ctx):undefined;
}
export function canRecordOrderCash(db:Database,ctx:CommandContext,permissions:readonly Permission[]):boolean{
 return cashRecordingPermissions.every(right=>permissions.includes(right))&&!!cashAnchor(db,ctx,currentRegister(db,ctx)?.open_period_id);
}

// Physical cash admission is shared by the obligation owners and runs inside the ledger writer.
const cashValue=(f:ProposedFact|MoneyFact|null)=>f?.method==='cash'?(f.direction==='payment'?1n:-1n)*BigInt(f.amountMinor):0n;
export function admitCashLedgerFact(db:Database,ctx:CommandContext,fact:ProposedFact,previous:MoneyFact|null){
  requireTransaction(db);
  const register=currentRegister(db,ctx),periodId=register?.open_period_id??null;
  const old=previous?db.prepare<[string,string],{sequence:number;period_id:string|null}>('SELECT sequence,period_id FROM cash_ledger_receipts WHERE tenant_id=? AND money_fact_id=?').get(ctx.tenantId,previous.id):undefined;
  const root=previous?db.prepare<[string,string],{sequence:number;period_id:string|null}>('SELECT sequence,period_id FROM cash_ledger_receipts WHERE tenant_id=? AND money_fact_id=?').get(ctx.tenantId,previous.rootId):undefined;
  if(previous&&(!old||!root||[old.period_id,root.period_id].some(id=>id&&db.prepare('SELECT 1 FROM cash_periods WHERE tenant_id=? AND id=? AND state=\'closed\'').get(ctx.tenantId,id))))return false;
  const related=fact.method==='cash'||previous?.method==='cash';
  if(related)requirePermissions(db,ctx,cashRecordingPermissions);
  const anchor=related?cashAnchor(db,ctx,periodId):undefined;
  if(related&&!anchor)return false;
  db.prepare('INSERT INTO cash_ledger_receipts(tenant_id,location_id,money_fact_id,period_id) VALUES(?,?,?,?)').run(ctx.tenantId,ctx.locationId,fact.id,periodId);
  if(!anchor)return true;
  // A physical count seals the complete receipt frontier, including card facts. A later reporting
  // correction to any pre-anchor receipt cannot masquerade as new physical money after that count.
  const reportingOnly=!!root&&root.sequence<=anchor.ledger_cursor;
  const delta=reportingOnly?0n:cashValue(fact)-cashValue(previous),at=new Date().toISOString();
  db.prepare('INSERT INTO cash_movements(tenant_id,location_id,register_id,period_id,money_fact_id,actor_id,delta_minor,reporting_only,occurred_at) VALUES(?,?,?,?,?,?,?,?,?)').run(ctx.tenantId,ctx.locationId,register!.id,periodId!,fact.id,ctx.actorId,delta,reportingOnly?1:0,at);
  appendCashEvent(db,ctx,{registerId:register!.id,commandId:fact.id,kind:'money.fact',periodId:periodId!,at});return true;
}

export const cashOrderLedgerBoundary:LedgerBoundary=Object.freeze({
 resolve(db:Database,ctx:CommandContext,id:string){const r=db.prepare<[string,string],{tenant_id:string;location_id:string;id:string}>('SELECT tenant_id,location_id,id FROM orders WHERE tenant_id=? AND id=?').get(ctx.tenantId,id);return r?{tenantId:r.tenant_id,locationId:r.location_id,id:r.id}:null;},
 admit:admitCashLedgerFact,
});
export const cashOrderLedgerCommands=ledgerCommands(cashOrderLedgerBoundary);
