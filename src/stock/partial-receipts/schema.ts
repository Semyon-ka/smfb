import type {Data} from '../../platform/commands.js';
import {exact,isUuid,money,quantity} from '../schema.js';
import {validReceipt,validCorrection} from '../receipts/schema.js';

export function validSheetCreate(value:Data):boolean{
  if(!exact(value,['title','lines'])||typeof value.title!=='string'||!value.title.trim()||value.title.length>200||
    /[\u0000-\u001f\u007f]/.test(value.title)||!Array.isArray(value.lines)||value.lines.length<1||value.lines.length>50)return false;
  const ids=new Set<string>();
  return value.lines.every(line=>{
    if(!exact(line,['id','productId','quantity','retailPriceMinor'])||!isUuid(line.id)||!isUuid(line.productId)||
      !quantity(line.quantity)||!money(line.retailPriceMinor)||ids.has(line.id))return false;
    ids.add(line.id);return true;
  });
}
export function validSheetConfirm(value:Data):boolean{
  if(!exact(value,['lines'])||!Array.isArray(value.lines)||value.lines.length<1||value.lines.length>50)return false;
  const ids=new Set<string>();
  return value.lines.every(line=>{
    if(!exact(line,['lineId','receivedAt','quantity','goodUnits','defectUnits','defectReason','policy'])||!isUuid(line.lineId)||ids.has(line.lineId))return false;
    const {lineId,...checked}=line;
    // Reuse the same pure receipt boundary for actual quantity/time/defect/policy.
    // Product and retail are resolved from the immutable prepared line at apply, never this placeholder.
    if(!validReceipt({...checked,product:{id:lineId},retailPriceMinor:'0',purchasePriceMinor:null} as Data))return false;
    ids.add(lineId);return true;
  });
}
export function validSheetCorrection(value:Data):boolean{
  if(!exact(value,['lineId','lotVersion','quantity','goodUnits','defectUnits','correctionReason','defectReason','policy'])||
    !isUuid(value.lineId)||!Number.isSafeInteger(value.lotVersion)||(value.lotVersion as number)<1)return false;
  const {lineId:_lineId,lotVersion:_lotVersion,...facts}=value;
  return validCorrection(facts);
}
