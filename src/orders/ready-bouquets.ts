import type {Database} from 'better-sqlite3';
import {readAccess,requirePermissions} from '../access/policy.js';
import type {ContextSelection} from '../app/context.js';
import {exact,isUuid} from '../customers/schema.js';
import {CommandError} from '../platform/commands.js';
import type {CommandContext,CommandDefinition,Data} from '../platform/commands.js';
import {instancePlacement,readPlacedInstance} from '../stock/transfers/instances.js';
import {readOrder} from './store.js';

const reserveType='order.bouquet.reserve';
const releaseType='order.bouquet.release';
const invalid=():never=>{throw new CommandError('VALIDATION_ERROR');};
const maxReadyLines=50;

const stockRights=['section.stock','stock.read','bouquets.read'] as const;
const readyWriteRights=['section.orders','orders.read','orders.write',...stockRights] as const;
const releaseStage=(stage:unknown)=>stage==='draft'||stage==='cancelled';
const isAtOrderPoint=(db:Database,ctx:CommandContext,bouquetId:string)=>instancePlacement(db,ctx,bouquetId).location_id===ctx.locationId;
type ReadyOption={bouquetId:string;instanceVersion:number;name:string;totalMinor:string};
type ReadyLine={lineId:string;bouquetId:string;name:string;totalMinor:string};

const eligibleReadyBouquets=`FROM bouquet_assemblies b
  JOIN bouquet_current_placement p ON p.tenant_id=b.tenant_id AND p.bouquet_id=b.id
  JOIN locations l ON l.tenant_id=p.tenant_id AND l.id=p.location_id AND l.kind='store'
  WHERE p.tenant_id=? AND p.location_id=? AND p.customer_issue_id IS NULL
   AND NOT EXISTS(SELECT 1 FROM bouquet_disassemblies d WHERE d.tenant_id=b.tenant_id AND d.bouquet_id=b.id)
   AND NOT EXISTS(SELECT 1 FROM bouquet_active_order_binding u WHERE u.tenant_id=b.tenant_id AND u.bouquet_id=b.id)`;

// For service-owned instance bindings. Staff routes still authorize their own order and stock reads.
export function eligibleReadyBouquetIds(db:Database,scope:ContextSelection,bouquetIds:readonly string[]){
 const rows=db.prepare<[string,string,string],{id:string}>(`SELECT b.id ${eligibleReadyBouquets}
  AND b.id IN (SELECT value FROM json_each(?))`).all(scope.tenantId,scope.locationId,JSON.stringify(bouquetIds));
 return new Set(rows.map(({id})=>id));
}

function activeLines(db:Database,ctx:CommandContext,id:string,unissuedOnly=false):ReadyLine[]{
 return db.prepare<[string,string,string],ReadyLine>(`SELECT line_id AS lineId,bouquet_id AS bouquetId,name,total_minor AS totalMinor
  FROM order_active_ready_bouquets b WHERE b.tenant_id=? AND b.location_id=? AND b.order_id=?
  ${unissuedOnly?`AND NOT EXISTS(SELECT 1 FROM bouquet_customer_issues i
   WHERE i.tenant_id=b.tenant_id AND i.location_id=b.location_id AND i.order_id=b.order_id
    AND i.line_id=b.line_id AND i.unit_number='1' AND i.bouquet_id=b.bouquet_id)`:''} ORDER BY b.version`)
  .all(ctx.tenantId,ctx.locationId,id);
}

function readReadyBouquetLines(db:Database,ctx:CommandContext,id:string,unissuedOnly:boolean){
 if(!isUuid(id))return invalid();
 const order=readOrder(db,ctx,id);
 return {version:order.version,data:{items:activeLines(db,ctx,id,unissuedOnly)}};
}

// Command receipts retain the original reservation facts. The operational read ends a hold at issue.
export const readReadyBouquets=(db:Database,ctx:CommandContext,id:string)=>readReadyBouquetLines(db,ctx,id,false);
export const readLiveReadyBouquets=(db:Database,ctx:CommandContext,id:string)=>readReadyBouquetLines(db,ctx,id,true);

export function returnableReadyLineIds(db:Database,ctx:CommandContext,stage:unknown,items:readonly ReadyLine[]):string[]{
 if(!items.length||!releaseStage(stage))return [];
 const {permissions}=readAccess(db,ctx);
 if(!readyWriteRights.every(right=>permissions.includes(right)))return [];
 return items.filter(item=>isAtOrderPoint(db,ctx,item.bouquetId)).map(item=>item.lineId);
}

export function listReadyBouquetOptions(db:Database,ctx:CommandContext,id:string,after:unknown){
 if(!isUuid(id)||!(after===''||isUuid(after)))return invalid();
 requirePermissions(db,ctx,readyWriteRights);
 const order=readOrder(db,ctx,id);
 if(order.data.stage!=='draft')return invalid();
 const rows=db.prepare<[string,string,string],ReadyOption>(`SELECT b.id AS bouquetId,p.version AS instanceVersion,b.name,
  json_extract(coalesce((SELECT e.snapshot FROM bouquet_revisions e
   WHERE e.tenant_id=b.tenant_id AND e.bouquet_id=b.id ORDER BY e.version DESC LIMIT 1),b.snapshot),'$.totalMinor') AS totalMinor
  ${eligibleReadyBouquets} AND b.id>?
  ORDER BY b.id LIMIT 51`).all(ctx.tenantId,ctx.locationId,after);
 const options=rows.slice(0,50);
 return {version:order.version,data:{options,nextAfter:rows.length>50?options.at(-1)!.bouquetId:null}};
}

export function releasedPriceLineIds(db:Database,ctx:CommandContext,id:string,items:Data[]):string[]{
 if(!items.length)return [];
 return db.prepare<[string,string,string,string],{line_id:string}>(`SELECT line_id FROM order_ready_bouquet_releases
  WHERE tenant_id=? AND location_id=? AND order_id=? AND line_id IN(SELECT value FROM json_each(?)) ORDER BY version`)
  .all(ctx.tenantId,ctx.locationId,id,JSON.stringify(items.map(item=>item.lineId))).map(row=>row.line_id);
}

export function readyLinesMatchPricing(db:Database,ctx:CommandContext,id:string,items:Data[],lines:Data[]):boolean{
 const reserved=activeLines(db,ctx,id);
 return reserved.every(reservation=>{
  const item=items.find(row=>row.lineId===reservation.lineId);
  const line=lines.find(row=>row.lineId===reservation.lineId);
  return item?.kind==='bouquet'&&line?.quantity==='1';
 })&&releasedPriceLineIds(db,ctx,id,items).length===0;
}

function definition(type:typeof reserveType|typeof releaseType):CommandDefinition{
 const reserve=type===reserveType;
 return Object.freeze({
  type,
  validate(payload){
   if(!reserve)return exact(payload,['lineId','confirmRelease'])&&isUuid(payload.lineId)&&payload.confirmRelease===true;
   return exact(payload,['lineId','bouquetId','instanceVersion'])&&isUuid(payload.lineId)&&isUuid(payload.bouquetId)&&
     typeof payload.instanceVersion==='number'&&Number.isSafeInteger(payload.instanceVersion)&&payload.instanceVersion>=1;
  },
  authorize(db,ctx,command){
   requirePermissions(db,ctx,readyWriteRights);
   readOrder(db,ctx,command.objectId);
   return true;
  },
  read(db,ctx,command){return readReadyBouquets(db,ctx,command.objectId);},
  apply(db,ctx,command){
   const id=command.objectId,order=readOrder(db,ctx,id),lineId=command.payload.lineId as string;
   const current=activeLines(db,ctx,id);
   let instance:{id:string;name:string;price:string;version:number}|undefined;
   if(reserve){
    if(order.data.stage!=='draft'||current.length>=maxReadyLines)return invalid();
    if(!db.prepare("SELECT 1 FROM locations WHERE tenant_id=? AND id=? AND kind='store'").get(ctx.tenantId,ctx.locationId))return invalid();
    const bouquetId=command.payload.bouquetId as string;
    const placed=readPlacedInstance(db,ctx,bouquetId);
    const expected=command.payload.instanceVersion as number;
    if(placed.data.locationId!==ctx.locationId||placed.data.materialState!=='assembled'||placed.version!==expected||
       db.prepare('SELECT 1 FROM bouquet_active_order_binding WHERE tenant_id=? AND bouquet_id=?').get(ctx.tenantId,bouquetId)||
       db.prepare('SELECT 1 FROM order_ready_bouquets WHERE tenant_id=? AND order_id=? AND line_id=?').get(ctx.tenantId,id,lineId)||
       db.prepare(`SELECT 1 FROM order_price_applications a,json_each(a.items) item
         WHERE a.tenant_id=? AND a.order_id=? AND json_extract(item.value,'$.lineId')=?`).get(ctx.tenantId,id,lineId))return invalid();
    instance={id:bouquetId,name:placed.data.name as string,price:placed.data.totalMinor as string,version:expected};
   }else{
    if(!releaseStage(order.data.stage))return invalid();
    const line=current.find(row=>row.lineId===lineId);
    if(!line||!isAtOrderPoint(db,ctx,line.bouquetId)||
       db.prepare('SELECT 1 FROM bouquet_customer_issues WHERE tenant_id=? AND order_id=? AND line_id=?').get(ctx.tenantId,id,lineId))return invalid();
   }
   const version=command.expectedVersion+1,at=new Date().toISOString();
   if(!instance)db.prepare(`INSERT INTO order_ready_bouquet_releases
    (tenant_id,location_id,order_id,line_id,version,actor_id,command_id,occurred_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,id,lineId,version,ctx.actorId,command.commandId,at);
   const changed=db.prepare(`UPDATE orders SET version=version+1 WHERE tenant_id=? AND location_id=? AND id=? AND version=?`)
    .run(ctx.tenantId,ctx.locationId,id,command.expectedVersion);
   if(changed.changes!==1)throw new CommandError('INTERNAL_ERROR');
   if(instance)db.prepare(`INSERT INTO order_ready_bouquets
    (tenant_id,location_id,order_id,line_id,bouquet_id,instance_version,name,total_minor,version,actor_id,command_id,occurred_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,id,lineId,instance.id,instance.version,instance.name,instance.price,
     version,ctx.actorId,command.commandId,at);
  },
  project(_db,_ctx,_command,data){return data;},
 } satisfies CommandDefinition);
}

export const readyBouquetCommands=Object.freeze({[reserveType]:definition(reserveType),[releaseType]:definition(releaseType)});
