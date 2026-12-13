import type{Data}from'../platform/commands.js';
import{validMinorAmount}from'../money/schema.js';
const shape=(p:Data,keys:string[])=>Object.keys(p).length===keys.length&&keys.every(k=>Object.hasOwn(p,k));
export function validWorkDate(v:unknown):v is string{return typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&!v.startsWith('0000')&&Number.isFinite(Date.parse(v+'T00:00:00Z'))&&new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v;}
const comment=(v:unknown):v is string=>typeof v==='string'&&v.length<=1000&&!v.includes('\0');

export const cashMovementCommandType = 'cash.movement.record';
export const privateCashMovementType = 'cash.movement.private';
export type CashMovement = Readonly<{
  kind: 'deposit' | 'withdrawal' | 'expense';
  method: 'cash' | 'transfer';
  amountMinor: string;
  purpose: string;
  comment: string;
}>;

export function validCashMovementPayload(p:Data):p is CashMovement {
  return shape(p,['kind','method','amountMinor','purpose','comment']) &&
    (p.kind==='deposit'||p.kind==='withdrawal'||p.kind==='expense') &&
    (p.method==='cash'||p.method==='transfer') && validMinorAmount(p.amountMinor) &&
    typeof p.purpose==='string' && p.purpose.trim().length>0 && p.purpose.length<=1000 &&
    !/[\u0000-\u001f\u007f]/.test(p.purpose) && comment(p.comment);
}
export function validCashPayload(type:string,p:Data):boolean{
 if(type===cashMovementCommandType)return validCashMovementPayload(p);
 if(type==='cash.work.finish')return shape(p,[]);
 if(type==='cash.join')return shape(p,['declaredWorkDate'])&&validWorkDate(p.declaredWorkDate);
 const fields=type==='cash.count'?['actualMinor','comment']:['actualMinor','comment','declaredWorkDate'];
 return shape(p,fields)&&validMinorAmount(p.actualMinor,true)&&comment(p.comment)&&(type==='cash.count'||validWorkDate(p.declaredWorkDate));
}
