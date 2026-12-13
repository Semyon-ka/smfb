import type {Database} from 'better-sqlite3';
import {parseMinorUnits,pricedTotal,sqliteInteger} from '../../contracts/values.mjs';
import {exact,isUuid} from '../../customers/schema.js';
import {CommandError} from '../../platform/commands.js';
import type {CommandContext} from '../../platform/commands.js';
import type {PriceSnapshot} from './calculate.js';

export type LinePriceEdit=Readonly<{lineId:string;unitPriceMinor:string}>;

export function validLinePriceEdit(value:unknown):value is LinePriceEdit{
 if(!exact(value,['lineId','unitPriceMinor'])||!isUuid(value.lineId)||typeof value.unitPriceMinor!=='string'||
  !/^(0|[1-9][0-9]{0,18})$/.test(value.unitPriceMinor))return false;
 try{parseMinorUnits(value.unitPriceMinor);return true;}catch{return false;}
}

export function readLinePriceEdits(db:Database,ctx:CommandContext,id:string){
 const rows=db.prepare<[string,string,string],{version:number;value:string}>(`SELECT version,json_extract(changes,'$.linePrice') AS value
  FROM order_confirmed_edit_events WHERE tenant_id=? AND location_id=? AND order_id=? AND kind='publish'
  AND json_type(changes,'$.linePrice') IS NOT NULL ORDER BY version DESC`).all(ctx.tenantId,ctx.locationId,id);
 const prices=new Map<string,string>();
 for(const row of rows){
  let value:unknown;
  try{value=JSON.parse(row.value);}catch{throw new CommandError('INTERNAL_ERROR');}
  if(!validLinePriceEdit(value))throw new CommandError('INTERNAL_ERROR');
  if(!prices.has(value.lineId))prices.set(value.lineId,value.unitPriceMinor);
 }
 return {prices,version:rows[0]?.version};
}

export function confirmedGoodsPrice(snapshot:PriceSnapshot,prices:ReadonlyMap<string,string>){
 if(!prices.size)return {lines:snapshot.lines,goodsBeforeDiscountMinor:snapshot.goodsBeforeDiscountMinor,
  goodsAfterDiscountMinor:snapshot.goodsAfterDiscountMinor,discountMinor:snapshot.discountMinor};
 let matched=0,gross=0n;
 const lines=snapshot.lines.map(line=>{
  const override=prices.get(line.lineId);
  if(override===undefined){gross=sqliteInteger(gross+parseMinorUnits(line.goodsMinor));return line;}
  matched++;
  const goodsMinor=sqliteInteger(parseMinorUnits(override)*parseMinorUnits(line.quantity));
  gross=sqliteInteger(gross+goodsMinor);
  return {...line,unitPriceMinor:override,goodsMinor:String(goodsMinor)};
 });
 if(matched!==prices.size)throw new Error('INVALID_CONFIRMED_PRICE_LINE');
 const goods=sqliteInteger(pricedTotal(gross,0n,0n,BigInt(snapshot.discountPercent)));
 return {lines,goodsBeforeDiscountMinor:String(gross),goodsAfterDiscountMinor:String(goods),discountMinor:String(gross-goods)};
}

export function manualLinePriceIds(db:Database,ctx:CommandContext,id:string,snapshot:PriceSnapshot){
 const args:[string,string,string]=[ctx.tenantId,ctx.locationId,id];
 if(db.prepare(`SELECT 1 FROM bouquet_customer_issues WHERE tenant_id=? AND location_id=? AND order_id=? LIMIT 1`).get(...args))return [];
 const reserved=db.prepare<typeof args,{line_id:string}>(`SELECT line_id FROM order_ready_bouquets
  WHERE tenant_id=? AND location_id=? AND order_id=?`).all(...args);
 const reservedIds=new Set(reserved.map(row=>row.line_id));
 return snapshot.lines.filter(line=>!reservedIds.has(line.lineId)).map(line=>line.lineId);
}
