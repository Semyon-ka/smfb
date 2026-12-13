import type {Database} from 'better-sqlite3';
import {requirePermissions} from '../access/policy.js';
import {exact,isUuid} from '../customers/schema.js';
import {CommandError} from '../platform/commands.js';
import type {CommandContext,CommandDefinition,Data} from '../platform/commands.js';
import {readOrder} from './store.js';

const readRights=['section.orders','orders.read','section.stock','stock.read','bouquets.read'] as const;
const invalid=():never=>{throw new CommandError('VALIDATION_ERROR');};
type Hold={bouquet_id:string;line_id:string;unit_number:string;name:string;placement_version:number;local:number};
const held=`SELECT u.bouquet_id,u.line_id,u.unit_number,b.name,p.version AS placement_version,
  (l.kind='store' AND p.location_id=l.id AND p.transfer_id IS NULL
   AND NOT EXISTS(SELECT 1 FROM bouquet_disassemblies d WHERE d.tenant_id=u.tenant_id AND d.bouquet_id=u.bouquet_id)) AS local
 FROM bouquet_order_units u
 JOIN locations l ON l.tenant_id=u.tenant_id AND l.id=u.location_id
 JOIN bouquet_assemblies b ON b.tenant_id=u.tenant_id AND b.id=u.bouquet_id
 JOIN bouquet_current_placement p ON p.tenant_id=u.tenant_id AND p.bouquet_id=u.bouquet_id
 WHERE u.tenant_id=? AND u.location_id=? AND u.order_id=? AND NOT EXISTS(SELECT 1 FROM bouquet_customer_issues i WHERE i.tenant_id=u.tenant_id AND i.order_id=u.order_id AND i.bouquet_id=u.bouquet_id)
  AND NOT EXISTS(SELECT 1 FROM order_assembled_bouquet_releases r WHERE r.tenant_id=u.tenant_id AND r.bouquet_id=u.bouquet_id)`;

export function readAssembledBouquetHolds(db:Database,ctx:CommandContext,orderId:string,after:unknown=''):Data{
 if(!isUuid(orderId)||!(after===''||isUuid(after)))return invalid();
 const access=requirePermissions(db,ctx,readRights),order=readOrder(db,ctx,orderId);
 const holds=order.data.stage==='cancelled'?db.prepare<[string,string,string,string],Hold>(
  held+' AND u.bouquet_id>? ORDER BY u.bouquet_id LIMIT 51').all(ctx.tenantId,ctx.locationId,orderId,after):[];
 const page=holds.slice(0,50),canWrite=access.permissions.includes('orders.write');
 return {orderId,orderVersion:order.version,items:page.map(row=>{
  const canRelease=canWrite&&row.local===1;
  return {bouquetId:row.bouquet_id,lineId:row.line_id,unitNumber:row.unit_number,name:row.name,
   placementVersion:row.placement_version,canRelease,
   ...(canRelease?{}:{releaseBlock:canWrite?'not_available_at_store':'write_denied'})};
 }),nextAfter:holds.length>50?page.at(-1)!.bouquet_id:null};
}

export const releaseAssembledBouquet:CommandDefinition=Object.freeze({
 type:'order.bouquet.unit.release',
 validate(payload){
  return exact(payload,['bouquetId','instanceVersion','confirmRelease'])&&isUuid(payload.bouquetId)&&
   typeof payload.instanceVersion==='number'&&Number.isSafeInteger(payload.instanceVersion)&&payload.instanceVersion>=1&&payload.confirmRelease===true;
 },
 authorize(db,ctx,command){
  requirePermissions(db,ctx,[...readRights,'orders.write']);
  readOrder(db,ctx,command.objectId);
  return true;
 },
 read(db,ctx,command){return {version:readOrder(db,ctx,command.objectId).version,data:{}};},
 apply(db,ctx,command){
  const id=command.objectId,bouquetId=command.payload.bouquetId as string;
  if(readOrder(db,ctx,id).data.stage!=='cancelled')return invalid();
  const row=db.prepare<[string,string,string,string],Hold>(held+' AND u.bouquet_id=?')
   .get(ctx.tenantId,ctx.locationId,id,bouquetId);
  if(!row||row.local!==1||row.placement_version!==command.payload.instanceVersion)return invalid();
  const version=command.expectedVersion+1;
  db.prepare(`INSERT INTO order_assembled_bouquet_releases
   (tenant_id,location_id,order_id,bouquet_id,instance_version,version,actor_id,command_id,occurred_at)
   VALUES(?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,id,bouquetId,row.placement_version,
    version,ctx.actorId,command.commandId,new Date().toISOString());
  const updated=db.prepare('UPDATE orders SET version=? WHERE tenant_id=? AND location_id=? AND id=? AND version=?')
   .run(version,ctx.tenantId,ctx.locationId,id,command.expectedVersion);
  if(updated.changes!==1)throw new CommandError('INTERNAL_ERROR');
 },
 project(){return {};},
});
