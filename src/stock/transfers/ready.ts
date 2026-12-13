import type {Database} from 'better-sqlite3';
import {requirePermissions} from '../../access/policy.js';
import {CommandError} from '../../platform/commands.js';
import type {Command,CommandContext,CommandDefinition,Data,Snapshot} from '../../platform/commands.js';
import {appendStockMovement} from '../core.js';
import {isUuid} from '../schema.js';
import type {Account} from '../schema.js';
import {validReadyTransfer} from './schema.js';
import {instancePlacement,mayReadInstance,projectInstanceSummary,readPlacedInstance,requireInstanceRead} from './instances.js';

type Header={id:string;source_location_id:string;destination_location_id:string};
type Line={id:string;bouquetId:string;instanceVersion:number;received:boolean;instance:Snapshot};
type Transfer={id:string;sourceLocationId:string;destinationLocationId:string;state:string;finished:boolean;lines:Line[];comment:string};
type Component={line_number:number;lot_id:string;quantity:number;was_assembled:number};
const invalid=():never=>{throw new CommandError('VALIDATION_ERROR');};
const forbidden=():never=>{throw new CommandError('FORBIDDEN');};
function header(db:Database,ctx:CommandContext,id:string):Header|undefined{
 return db.prepare<[string,string],Header>('SELECT id,source_location_id,destination_location_id FROM stock_bouquet_transfers WHERE tenant_id=? AND id=?').get(ctx.tenantId,id);
}
function own(db:Database,ctx:CommandContext,id:string):Header{
 requirePermissions(db,ctx,['section.stock','stock.read','bouquets.read']);const h=header(db,ctx,id);
 if(!h||![h.source_location_id,h.destination_location_id].includes(ctx.locationId))return forbidden();return h;
}
function current(db:Database,ctx:CommandContext,id:string):Snapshot|null{
 const row=db.prepare<[string,string],{version:number;snapshot:string}>('SELECT version,snapshot FROM stock_bouquet_transfer_events WHERE tenant_id=? AND transfer_id=? ORDER BY version DESC LIMIT 1').get(ctx.tenantId,id);
 return row?{version:row.version,data:JSON.parse(row.snapshot) as Data}:null;
}
function value(data:Data):Transfer{return data as unknown as Transfer;}
function project(db:Database,ctx:CommandContext,data:Data):Data{
 const transfer=value(data);own(db,ctx,transfer.id);
 const lines=transfer.lines.filter(l=>mayReadInstance(db,ctx,l.bouquetId));if(!lines.length)return forbidden();
 const full=lines.length===transfer.lines.length,finished=full&&transfer.finished;
 return {id:transfer.id,sourceLocationId:transfer.sourceLocationId,destinationLocationId:transfer.destinationLocationId,
  state:lines.every(l=>l.received)?'received':finished?'discrepancy_open':'in_transit',finished,comment:full?transfer.comment:'',
  lines:lines.map(l=>({id:l.id,bouquetId:l.bouquetId,instanceVersion:l.instanceVersion,received:l.received,instance:projectInstanceSummary(l.instance)}))};
}
export function readReadyTransfer(db:Database,ctx:CommandContext,id:string):Snapshot{
 own(db,ctx,id);const snapshot=current(db,ctx,id)??forbidden();return {version:snapshot.version,data:project(db,ctx,snapshot.data)};
}
export function readyTransferList(db:Database,ctx:CommandContext,after=''):Data{
 const access=requirePermissions(db,ctx,['section.stock','stock.read','bouquets.read']);if(after!==''&&!isUuid(after))return invalid();
 const point=db.prepare<[string,string],{kind:string}>('SELECT kind FROM locations WHERE tenant_id=? AND id=?').get(ctx.tenantId,ctx.locationId);
 if(!point)return forbidden();
 const orders=Number(access.permissions.includes('orders.read')&&access.permissions.includes('section.orders'));
 const standalone=Number(point.kind!=='warehouse'||access.permissions.includes('stock.hidden.read'));
 const rows=db.prepare<{tenant:string;point:string;after:string;orders:number;standalone:number},{id:string}>(`SELECT t.id FROM stock_bouquet_transfers t
  WHERE t.tenant_id=@tenant AND (t.source_location_id=@point OR t.destination_location_id=@point) AND t.id>@after
   AND EXISTS(SELECT 1 FROM stock_bouquet_transfer_lines l LEFT JOIN bouquet_order_binding u ON u.tenant_id=l.tenant_id AND u.bouquet_id=l.bouquet_id
    WHERE l.tenant_id=t.tenant_id AND l.transfer_id=t.id AND ((u.bouquet_id IS NOT NULL AND @orders=1) OR (u.bouquet_id IS NULL AND @standalone=1)))
  ORDER BY t.id LIMIT 101`).all({tenant:ctx.tenantId,point:ctx.locationId,after,orders,standalone});
 return {transfers:rows.slice(0,100).map(r=>readReadyTransfer(db,ctx,r.id)),hasMore:rows.length>100};
}
export function readyTransferHistory(db:Database,ctx:CommandContext,id:string,after:number):Data{
 own(db,ctx,id);const latest=value((current(db,ctx,id)??forbidden()).data),allowed=latest.lines.filter(l=>mayReadInstance(db,ctx,l.bouquetId));
 if(!allowed.length)return forbidden();const ids=new Set(allowed.map(l=>l.id)),full=allowed.length===latest.lines.length;
 // Filter in SQL before LIMIT: a hidden-only receipt must not create a visible history item or count.
 const rows=db.prepare<{tenant:string;id:string;after:number;ids:string;full:number},{version:number;action:string;input:string;snapshot:string;actor_id:string;command_id:string;command_location_id:string;occurred_at:string}>(
  `SELECT * FROM stock_bouquet_transfer_events e WHERE e.tenant_id=@tenant AND e.transfer_id=@id AND e.version>@after AND
   (@full=1 OR EXISTS(SELECT 1 FROM json_each(e.input,'$.lines') l WHERE json_extract(l.value,'$.id') IN(SELECT value FROM json_each(@ids)))) ORDER BY e.version LIMIT 101`)
  .all({tenant:ctx.tenantId,id,after,ids:JSON.stringify([...ids]),full:Number(full)});
 return {events:rows.slice(0,100).map(r=>{
  const input=JSON.parse(r.input) as Data,lines=(input.lines as Data[]).filter(l=>ids.has(l.id as string)).map(l=>
   ({id:l.id!,instanceVersion:l.instanceVersion!,...(l.bouquetId?{bouquetId:l.bouquetId}:{})}));
  return {version:r.version,action:r.action,input:{lines,comment:full?input.comment!:'',...(full&&input.finish!==undefined?{finish:input.finish}:{})},
   snapshot:project(db,ctx,JSON.parse(r.snapshot) as Data),actorId:r.actor_id,commandId:r.command_id,commandLocationId:r.command_location_id,occurredAt:r.occurred_at};
 }),hasMore:rows.length>100};
}
function route(db:Database,ctx:CommandContext,destination:string):void{
 if(!db.prepare(`SELECT 1 FROM locations a JOIN locations b ON b.tenant_id=a.tenant_id AND b.kind!=a.kind
  WHERE a.tenant_id=? AND a.id=? AND b.id=?`).get(ctx.tenantId,ctx.locationId,destination))return forbidden();
}
function dispatchRights(db:Database,ctx:CommandContext){
 const access=requirePermissions(db,ctx,['section.stock','stock.read','bouquets.read','stock.transfer']);
 const point=db.prepare<[string,string],{kind:string}>('SELECT kind FROM locations WHERE tenant_id=? AND id=?').get(ctx.tenantId,ctx.locationId);
 if(!point||(point.kind==='warehouse'&&(access.role!=='admin'||!access.permissions.includes('stock.hidden.read'))))return forbidden();
 return access;
}
export function readyDispatchPage(db:Database,ctx:CommandContext,search:unknown='',after:unknown=''):Data{
 const access=dispatchRights(db,ctx);
 if(typeof search!=='string'||search.length>200||typeof after!=='string'||(after!==''&&(after.length!==36||!isUuid(after))))return invalid();
 const orders=Number(access.permissions.includes('section.orders')&&access.permissions.includes('orders.read'));
 db.function('ready_dispatch_lower',{deterministic:true},(value:unknown)=>typeof value==='string'?value.toLowerCase():'');
 const rows=db.prepare<{tenant:string;point:string;search:string;after:string;orders:number},
  {id:string;version:number;name:string;order_number:number|null;unit_number:string|null}>(`
  SELECT p.bouquet_id AS id,p.version,b.name,o.number AS order_number,u.unit_number
  FROM bouquet_current_placement p
  JOIN bouquet_assemblies b ON b.tenant_id=p.tenant_id AND b.id=p.bouquet_id
   LEFT JOIN bouquet_active_order_binding u ON u.tenant_id=p.tenant_id AND u.bouquet_id=p.bouquet_id
  LEFT JOIN orders o ON o.tenant_id=u.tenant_id AND o.id=u.order_id
  WHERE p.tenant_id=@tenant AND p.location_id=@point AND p.customer_issue_id IS NULL AND p.bouquet_id>@after
   AND NOT EXISTS(SELECT 1 FROM bouquet_disassemblies d WHERE d.tenant_id=p.tenant_id AND d.bouquet_id=p.bouquet_id)
    AND (@orders=1 OR NOT EXISTS(SELECT 1 FROM bouquet_order_binding h WHERE h.tenant_id=p.tenant_id AND h.bouquet_id=p.bouquet_id))
   AND instr(ready_dispatch_lower(b.name),@search)>0
  ORDER BY p.bouquet_id LIMIT 51`).all({tenant:ctx.tenantId,point:ctx.locationId,search:search.trim().toLowerCase(),after,orders});
 const page=rows.slice(0,50),hasMore=rows.length>50;
 return {bouquets:page.map(row=>{
  requireInstanceRead(db,ctx,row.id);
  return {id:row.id,version:row.version,name:row.name,orderNumber:row.order_number,unitNumber:row.unit_number};
 }),hasMore,nextAfter:hasMore?page.at(-1)!.id:null};
}
function components(db:Database,ctx:CommandContext,id:string):Component[]{
 const rows=db.prepare<[string,string],Component>('SELECT line_number,lot_id,quantity,was_assembled FROM bouquet_active_components WHERE tenant_id=? AND bouquet_id=? ORDER BY line_number')
  .all(ctx.tenantId,id);
 if(!rows.length||rows.length>100)return invalid();return rows;
}
function event(db:Database,ctx:CommandContext,cmd:Command,transfer:Transfer):void{
 transfer.state=transfer.lines.every(l=>l.received)?'received':transfer.finished?'discrepancy_open':'in_transit';
 db.prepare(`INSERT INTO stock_bouquet_transfer_events(tenant_id,transfer_id,version,action,input,snapshot,actor_id,command_id,command_location_id)
  VALUES(?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,cmd.objectId,cmd.expectedVersion+1,cmd.type.split('.').at(-1),JSON.stringify(cmd.payload),JSON.stringify(transfer),ctx.actorId,cmd.commandId,ctx.locationId);
}
function apply(db:Database,ctx:CommandContext,cmd:Command,previous:Snapshot|null):void{
 const dispatch=cmd.type==='stock.bouquet.transfer.dispatch',p=cmd.payload;
 let transfer:Transfer;
 if(dispatch){
  if(previous||cmd.expectedVersion!==0)return invalid();route(db,ctx,p.destinationLocationId as string);
  transfer={id:cmd.objectId,sourceLocationId:ctx.locationId,destinationLocationId:p.destinationLocationId as string,state:'in_transit',finished:false,comment:p.comment as string,
   lines:(p.lines as Data[]).map(l=>({id:l.id as string,bouquetId:l.bouquetId as string,instanceVersion:l.instanceVersion as number,received:false,instance:projectInstanceSummary(readPlacedInstance(db,ctx,l.bouquetId as string))}))};
 }else{
  if(!previous)return invalid();transfer=JSON.parse(JSON.stringify(previous.data)) as Transfer;
 }
 const selected=(p.lines as Data[]).map(input=>{
  const line=transfer.lines.find(l=>l.id===input.id);if(!line)return invalid();
  const placement=instancePlacement(db,ctx,line.bouquetId);
  if(placement.disassembled||placement.customer_issue_id!==null||placement.version!==input.instanceVersion||placement.version>=Number.MAX_SAFE_INTEGER||
   (dispatch?placement.location_id!==ctx.locationId:line.received||placement.transfer_id!==transfer.id||placement.location_id!==null))return invalid();
  return {line,placement,components:components(db,ctx,line.bouquetId)};
 });
 // Both sides of every received component use the existing 0..9999 command line-number budget.
 if(selected.reduce((n,s)=>n+s.components.length*(dispatch?1:2),0)>10000)return invalid();
 if(!dispatch&&p.finish===true&&transfer.finished&&selected.length===0)return invalid();
 const versions=new Map<string,number>();
 for(const selection of selected)for(const component of selection.components)if(!versions.has(component.lot_id)){
  const lot=db.prepare<[string,string],{version:number}>('SELECT version FROM stock_lots WHERE tenant_id=? AND id=?').get(ctx.tenantId,component.lot_id);
  if(!lot||lot.version>=Number.MAX_SAFE_INTEGER)return invalid();versions.set(component.lot_id,lot.version);
 }
 if(dispatch){
  db.prepare('INSERT INTO stock_bouquet_transfers(tenant_id,id,source_location_id,destination_location_id,actor_id,command_id) VALUES(?,?,?,?,?,?)')
   .run(ctx.tenantId,cmd.objectId,ctx.locationId,transfer.destinationLocationId,ctx.actorId,cmd.commandId);
  for(const line of transfer.lines)db.prepare('INSERT INTO stock_bouquet_transfer_lines(tenant_id,transfer_id,id,bouquet_id,instance_version) VALUES(?,?,?,?,?)')
   .run(ctx.tenantId,cmd.objectId,line.id,line.bouquetId,line.instanceVersion);
 }
 for(const [id,version]of versions)if(db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=? AND version=?').run(ctx.tenantId,id,version).changes!==1)return invalid();
 let index=0;
 for(const selection of selected){
  const {line,placement}=selection;
  for(const c of selection.components){
   const assembled:Account={kind:'assembly',referenceId:line.bouquetId,wasAssembled:!!c.was_assembled},transit:Account={...assembled,kind:'transit'};
   const source={kind:'bouquet' as const,id:transfer.id,lineId:line.id,bouquetId:line.bouquetId,componentLineNumber:c.line_number,stockLocationId:transfer.sourceLocationId};
   if(dispatch)appendStockMovement(db,ctx,c.lot_id,cmd.commandId,versions.get(c.lot_id)!+1,'bouquet_transfer_dispatch',{units:c.quantity},assembled,transit,p.comment as string,index++,source);
   else{
    appendStockMovement(db,ctx,c.lot_id,cmd.commandId,versions.get(c.lot_id)!+1,'bouquet_transfer_out',{units:c.quantity},transit,null,p.comment as string,index++,source);
    appendStockMovement(db,ctx,c.lot_id,cmd.commandId,versions.get(c.lot_id)!+1,'bouquet_transfer_in',{units:c.quantity},null,assembled,p.comment as string,index++,{...source,stockLocationId:transfer.destinationLocationId});
   }
  }
  line.instanceVersion=placement.version+1;line.received=!dispatch;
  line.instance={version:line.instanceVersion,data:{...line.instance.data,locationId:dispatch?null:transfer.destinationLocationId,
   sourceLocationId:dispatch?transfer.sourceLocationId:null,destinationLocationId:dispatch?transfer.destinationLocationId:null,transferId:dispatch?transfer.id:null}};
 }
 transfer.comment=p.comment as string;if(!dispatch)transfer.finished=transfer.finished||p.finish===true;
 event(db,ctx,cmd,transfer);
 for(const {line}of selected)db.prepare(`INSERT INTO bouquet_placement_events(tenant_id,bouquet_id,version,transfer_id,transfer_line_id,action,actor_id,command_id,command_location_id)
  VALUES(?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,line.bouquetId,line.instanceVersion,transfer.id,line.id,dispatch?'dispatch':'receive',ctx.actorId,cmd.commandId,ctx.locationId);
}
function definition(type:string):CommandDefinition{
 const dispatch=type==='stock.bouquet.transfer.dispatch';
 return Object.freeze({type,validate:p=>validReadyTransfer(type,p),
  authorize(db,ctx,cmd){
   if(dispatch){
    dispatchRights(db,ctx);route(db,ctx,cmd.payload.destinationLocationId as string);
    const h=header(db,ctx,cmd.objectId);if(h&&h.source_location_id!==ctx.locationId)return forbidden();
    for(const line of cmd.payload.lines as Data[])requireInstanceRead(db,ctx,line.bouquetId as string);
   }else{
    const h=own(db,ctx,cmd.objectId);if(h.destination_location_id!==ctx.locationId)return forbidden();requirePermissions(db,ctx,['stock.intake']);
    const transfer=value((current(db,ctx,cmd.objectId)??forbidden()).data);
    for(const input of cmd.payload.lines as Data[]){const line=transfer.lines.find(l=>l.id===input.id);if(!line)return forbidden();requireInstanceRead(db,ctx,line.bouquetId);}
    if(cmd.payload.finish===true)for(const line of transfer.lines)requireInstanceRead(db,ctx,line.bouquetId);
   }return true;
  },read:(db,ctx,cmd)=>current(db,ctx,cmd.objectId),apply,
  project:(db,ctx,_cmd,data)=>project(db,ctx,data),auditReason:p=>p.comment as string});
}
export const readyTransferCommands:Readonly<Record<string,CommandDefinition>>=Object.freeze(Object.fromEntries(
 ['stock.bouquet.transfer.dispatch','stock.bouquet.transfer.receive'].map(type=>[type,definition(type)])));
