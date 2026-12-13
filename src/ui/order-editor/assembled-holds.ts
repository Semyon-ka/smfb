import {exact,isUuid} from '../../customers/schema.js';
import {OrderReadError} from '../../orders/client-reads.js';

type Hold=Readonly<{bouquetId:string;lineId:string;unitNumber:string;name:string;placementVersion:number;canRelease:boolean;releaseBlock?:'write_denied'|'not_available_at_store'}>;
export type AssembledHolds=Readonly<{orderId:string;orderVersion:number;items:readonly Hold[];nextAfter:string|null}>;

export function readAssembledHolds(value:unknown,orderId:string,orderVersion:number,after:string):AssembledHolds{
 if(!exact(value,['orderId','orderVersion','items','nextAfter'])||value.orderId!==orderId||value.orderVersion!==orderVersion||
  !Array.isArray(value.items)||value.items.length>50||value.nextAfter!==null&&!isUuid(value.nextAfter))throw new OrderReadError('invalid_response');
 const items:Hold[]=[];
 let previous=after;
 for(const raw of value.items){
  const fields=['bouquetId','lineId','unitNumber','name','placementVersion','canRelease'];
  const blocked=!!raw&&typeof raw==='object'&&Object.hasOwn(raw,'releaseBlock');
  if(!exact(raw,blocked?[...fields,'releaseBlock']:fields)||!isUuid(raw.bouquetId)||
   raw.bouquetId<=previous||!isUuid(raw.lineId)||typeof raw.unitNumber!=='string'||!/^[1-9][0-9]{0,18}$/.test(raw.unitNumber)||BigInt(raw.unitNumber)>9223372036854775807n||
   typeof raw.name!=='string'||!raw.name.trim()||raw.name.length>200||!Number.isSafeInteger(raw.placementVersion)||
   Number(raw.placementVersion)<1||typeof raw.canRelease!=='boolean'||raw.canRelease===blocked||
   blocked&&raw.releaseBlock!=='write_denied'&&raw.releaseBlock!=='not_available_at_store')throw new OrderReadError('invalid_response');
  previous=raw.bouquetId;
  items.push(Object.freeze(raw as Hold));
 }
 if(value.nextAfter!==null&&(items.length!==50||value.nextAfter!==previous))throw new OrderReadError('invalid_response');
 return Object.freeze({orderId,orderVersion,items:Object.freeze(items),nextAfter:value.nextAfter});
}
