import type { Data } from '../../platform/commands.js';
import { exact, isUuid, MAX_QUANTITY } from '../schema.js';
import { validReason } from '../receipts/schema.js';

const units = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_QUANTITY;
const version = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) > 0 && (v as number) < Number.MAX_SAFE_INTEGER;
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
const policy = (v: unknown): boolean => exact(v,['documentId','version']) && isUuid(v.documentId) && version(v.version);
export const transferReceiptCorrectionType = 'stock.transfer.correct';
export function validReadyTransfer(type:string,p:Data):boolean{
 if(!Array.isArray(p.lines)||p.lines.length>50||!text(p.comment,1000))return false;
 const lines=p.lines;
 if(!lines.every(l=>exact(l,type==='stock.bouquet.transfer.dispatch'?['id','bouquetId','instanceVersion']:['id','instanceVersion'])&&
  isUuid(l.id)&&version(l.instanceVersion))||new Set(lines.map(l=>(l as Data).id)).size!==lines.length)return false;
 if(type==='stock.bouquet.transfer.dispatch')return exact(p,['destinationLocationId','lines','comment'])&&text(p.destinationLocationId,128)&&
  p.destinationLocationId.trim().length>0&&lines.length>0&&lines.every(l=>isUuid((l as Data).bouquetId))&&new Set(lines.map(l=>(l as Data).bouquetId)).size===lines.length;
 return type==='stock.bouquet.transfer.receive'&&exact(p,['lines','finish','comment'])&&typeof p.finish==='boolean'&&(p.finish||lines.length>0);
}
export function validTransfer(type: string, p: Data): boolean {
  if (type === transferReceiptCorrectionType) return exact(p,['lineId','lotVersion','goodUnits','correctionReason','policy']) &&
    isUuid(p.lineId) && version(p.lotVersion) && units(p.goodUnits) && validReason(p.correctionReason) && policy(p.policy);
  if (!Array.isArray(p.lines) || p.lines.length > 100 || !text(p.comment,1000)) return false;
  const lines = p.lines;
  if (!lines.every(l => l !== null && typeof l === 'object' && !Array.isArray(l) && isUuid(l.id)) || new Set(lines.map(l => (l as Data).id)).size !== lines.length) return false;
  if (type === 'stock.transfer.dispatch') return exact(p,['destinationLocationId','lines','comment']) && text(p.destinationLocationId,128) && p.destinationLocationId.trim().length > 0 && lines.length > 0 &&
    lines.every(l => exact(l,['id','lotId','lotVersion','units','wasAssembled']) && isUuid(l.lotId) && version(l.lotVersion) && units(l.units) && l.units > 0 && typeof l.wasAssembled === 'boolean') &&
    new Set(lines.map(l => (l as Data).lotId+':'+String((l as Data).wasAssembled))).size === lines.length;
  if (type === 'stock.transfer.receive') {
    if (!exact(p,['lines','finish','comment','policy']) || typeof p.finish !== 'boolean' || (!p.finish && lines.length === 0)) return false;
    if (!lines.every(l => exact(l,['id','lotVersion','goodUnits','defectUnits','defectReason']) && version(l.lotVersion) && units(l.goodUnits) && units(l.defectUnits) &&
      l.goodUnits + l.defectUnits > 0 && l.goodUnits + l.defectUnits <= MAX_QUANTITY && (l.defectUnits === 0 ? l.defectReason === null : validReason(l.defectReason)))) return false;
    return lines.some(l => ((l as Data).defectUnits as number) > 0) ? policy(p.policy) : p.policy === null;
  }
  return type === 'stock.transfer.resolve' && exact(p,['lines','comment','policy']) && lines.length > 0 && lines.every(l =>
    exact(l,['id','lotVersion','units','outcome','reason']) && version(l.lotVersion) && units(l.units) && l.units > 0 &&
    ['at_source','lost','later','unknown'].includes(l.outcome as string) && (['at_source','lost'].includes(l.outcome as string) ? validReason(l.reason) : l.reason === null)) &&
    (lines.some(l => ['at_source','lost'].includes((l as Data).outcome as string)) ? policy(p.policy) : p.policy === null);
}
