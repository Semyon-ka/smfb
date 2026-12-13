import {exact,isUuid} from '../../customers/schema.js';
import {OrderReadError} from '../../orders/client-reads.js';

export type DistrictContext = Readonly<{status:'unavailable'} | {status:'ready';revision:number;orderVersion:number;recipientVersion:number;
 originCommandId:string;settingsDocumentId:string;settingsVersion:number;currentCode:string|null;mayRevoke:boolean;districts:readonly Readonly<{code:string;label:string}>[]}>;
const code=(v:unknown):v is string=>typeof v==='string'&&/^[a-z][a-z0-9-]{0,47}$/.test(v);
const version=(v:unknown,minimum=1):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=minimum;
export function readDistrict(value:unknown):DistrictContext{
 if(exact(value,['status'])&&value.status==='unavailable')return Object.freeze({status:'unavailable'});
 if(!exact(value,['status','revision','orderVersion','recipientVersion','originCommandId','settingsDocumentId','settingsVersion','currentCode','mayRevoke','districts'])||
  value.status!=='ready'||!version(value.revision,0)||!version(value.orderVersion)||!version(value.recipientVersion)||
  !version(value.settingsVersion)||!isUuid(value.originCommandId)||!isUuid(value.settingsDocumentId)||
  !(value.currentCode===null||code(value.currentCode))||typeof value.mayRevoke!=='boolean'||!Array.isArray(value.districts)||
  value.districts.length>1000||!value.districts.every(row=>exact(row,['code','label'])&&code(row.code)&&typeof row.label==='string'&&row.label.trim().length>0&&row.label.length<=240&&!/[\u0000-\u001f\u007f]/.test(row.label))||
  new Set(value.districts.map(row=>row.code)).size!==value.districts.length||value.revision===0&&(value.currentCode!==null||value.mayRevoke))throw new OrderReadError('invalid_response');
 return Object.freeze({...value,districts:Object.freeze(value.districts.map(row=>Object.freeze({...row})))}) as DistrictContext;
}
