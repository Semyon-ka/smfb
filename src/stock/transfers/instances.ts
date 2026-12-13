import type {Database} from 'better-sqlite3';
import {requirePermissions} from '../../access/policy.js';
import {CommandError} from '../../platform/commands.js';
import type {CommandContext,Data,Snapshot} from '../../platform/commands.js';
import {isUuid} from '../schema.js';

export type Placement={tenant_id:string;bouquet_id:string;origin_location_id:string;version:number;location_id:string|null;source_location_id:string|null;destination_location_id:string|null;transfer_id:string|null;customer_issue_id:string|null;disassembled:number};
type Assembly={id:string;location_id:string;snapshot:string;actor_id:string;command_id:string;created_at:string;released:number};
const forbidden=():never=>{throw new CommandError('FORBIDDEN');};
export function instancePlacement(db:Database,ctx:CommandContext,id:string):Placement{
 const value=db.prepare<[string,string],Placement>(`SELECT p.*, EXISTS(SELECT 1 FROM bouquet_disassemblies d
   WHERE d.tenant_id=p.tenant_id AND d.bouquet_id=p.bouquet_id) AS disassembled
   FROM bouquet_current_placement p WHERE p.tenant_id=? AND p.bouquet_id=?`).get(ctx.tenantId,id);
 return value??forbidden();
}
// Read authority only. Never use this exception to authorize order edits or original assembly writes.
export function requireInstanceRead(db:Database,ctx:CommandContext,id:string):void{
 const access=requirePermissions(db,ctx,['section.stock','stock.read','bouquets.read']);
 const value=instancePlacement(db,ctx,id);
 const transferred=!!db.prepare(`SELECT 1 FROM stock_bouquet_transfer_lines l JOIN stock_bouquet_transfers t ON t.tenant_id=l.tenant_id AND t.id=l.transfer_id
  WHERE l.tenant_id=? AND l.bouquet_id=? AND (t.source_location_id=? OR t.destination_location_id=?) LIMIT 1`).get(ctx.tenantId,id,ctx.locationId,ctx.locationId);
 if(value.origin_location_id!==ctx.locationId&&!transferred)return forbidden();
 const bound=!!db.prepare('SELECT 1 FROM bouquet_order_binding WHERE tenant_id=? AND bouquet_id=?').get(ctx.tenantId,id);
 if(bound)requirePermissions(db,ctx,['section.orders','orders.read']);
 const point=db.prepare<[string,string],{kind:string}>('SELECT kind FROM locations WHERE tenant_id=? AND id=?').get(ctx.tenantId,ctx.locationId);
 if(!point||(point.kind==='warehouse'&&!(bound&&transferred)&&!access.permissions.includes('stock.hidden.read')))return forbidden();
}
export function mayReadInstance(db:Database,ctx:CommandContext,id:string):boolean{
 try{requireInstanceRead(db,ctx,id);return true;}catch(error){if(error instanceof CommandError&&error.code==='FORBIDDEN')return false;throw error;}
}
const pick=(value:Data,keys:readonly string[]):Data=>Object.fromEntries(keys.filter(k=>Object.hasOwn(value,k)).map(k=>[k,value[k]!])) as Data;
export function projectInstanceSummary(snapshot:Snapshot):Snapshot{
 const data=snapshot.data;
 return {version:snapshot.version,data:{...pick(data,['id','originLocationId','locationId','sourceLocationId','destinationLocationId','transferId','materialState','name',
  'packagingRecorded','materialsMinor','includedPackagingMinor','totalMinor','actorId','commandId','createdAt','priceBasis']),
  ...(data.orderTarget?{orderTarget:pick(data.orderTarget as Data,['orderId','lineId','unitNumber','orderVersion','fulfillmentVersion','pricingVersion','calculationId','orderedQuantity',
  'beforeDiscountUnitPriceMinor','orderDiscountPercent','orderGoodsAfterDiscountMinor'])}:{})}};
}
// Explicit retail/composition projection: never spread an assembly snapshot or its procurement warnings.
export function readPlacedInstance(db:Database,ctx:CommandContext,id:string):Snapshot{
 if(!isUuid(id))throw new CommandError('VALIDATION_ERROR');requireInstanceRead(db,ctx,id);
 const position=instancePlacement(db,ctx,id);
 if(position.customer_issue_id!==null)return forbidden();
 const row=db.prepare<[string,string],Assembly>(`SELECT id,location_id,
  coalesce((SELECT e.snapshot FROM bouquet_revisions e WHERE e.tenant_id=b.tenant_id AND e.bouquet_id=b.id ORDER BY e.version DESC LIMIT 1),b.snapshot) snapshot,
   actor_id,command_id,created_at,
   ((EXISTS(SELECT 1 FROM order_assembled_bouquet_releases r WHERE r.tenant_id=b.tenant_id AND r.bouquet_id=b.id))
    OR EXISTS(SELECT 1 FROM bouquet_customer_issues i JOIN bouquet_customer_returns r ON r.tenant_id=i.tenant_id AND r.issue_id=i.issue_id
      WHERE i.tenant_id=b.tenant_id AND i.bouquet_id=b.id)) AS released
   FROM bouquet_assemblies b WHERE tenant_id=? AND id=?`).get(ctx.tenantId,id)!;
 const original=JSON.parse(row.snapshot) as Data,decoration=original.decoration as Data;
 const components=(original.components as Data[]).map(c=>({lotId:c.lotId!,lotVersion:c.lotVersion!,units:c.units!,wasAssembled:c.wasAssembled!,kind:c.kind!,
  productId:c.productId!,productName:c.productName!,unit:c.unit!,retailPriceVersion:c.retailPriceVersion!,retailPriceMinor:c.retailPriceMinor!,lineMinor:c.lineMinor!,includedInDecoration:c.includedInDecoration!,
  ...(c.lineNumber===undefined?{}:{lineNumber:c.lineNumber})}));
 const target=row.released===1?undefined:original.orderTarget as Data|undefined;
 const orderTarget=target?{orderId:target.orderId!,lineId:target.lineId!,unitNumber:target.unitNumber!,orderVersion:target.orderVersion!,fulfillmentVersion:target.fulfillmentVersion!,
  pricingVersion:target.pricingVersion!,calculationId:target.calculationId!,orderedQuantity:target.orderedQuantity!,beforeDiscountUnitPriceMinor:target.beforeDiscountUnitPriceMinor!,
  orderDiscountPercent:target.orderDiscountPercent!,orderGoodsAfterDiscountMinor:target.orderGoodsAfterDiscountMinor!}:null;
 return {version:position.version,data:{id:row.id,originLocationId:row.location_id,locationId:position.location_id,
  sourceLocationId:position.source_location_id,destinationLocationId:position.destination_location_id,transferId:position.transfer_id,
  materialState:position.disassembled?'disassembled':'assembled',name:original.name!,packagingRecorded:original.packagingRecorded!,components,
  decoration:{description:decoration.description!,priceMinor:decoration.priceMinor!,includesPackaging:decoration.includesPackaging!},
  materialsMinor:original.materialsMinor!,includedPackagingMinor:original.includedPackagingMinor!,totalMinor:original.totalMinor!,
  actorId:row.actor_id,commandId:row.command_id,createdAt:row.created_at,...(orderTarget?{orderTarget,priceBasis:'component_retail_estimate'}:{})}};
}
export function placedInstanceHistory(db:Database,ctx:CommandContext,id:string,after:number):Data{
 requireInstanceRead(db,ctx,id);
 const rows=db.prepare<[string,string,number,string,string],{version:number;transfer_id:string;transfer_line_id:string;action:string;actor_id:string;command_id:string;command_location_id:string;occurred_at:string}>(`
  SELECT e.* FROM bouquet_placement_events e
  WHERE e.tenant_id=? AND e.bouquet_id=? AND e.version>?
   AND (NOT EXISTS(SELECT 1 FROM order_assembled_bouquet_releases r WHERE r.tenant_id=e.tenant_id AND r.bouquet_id=e.bouquet_id)
    OR EXISTS(SELECT 1 FROM stock_bouquet_transfers t WHERE t.tenant_id=e.tenant_id AND t.id=e.transfer_id
      AND (t.source_location_id=? OR t.destination_location_id=?)))
  ORDER BY e.version LIMIT 101`).all(ctx.tenantId,id,after,ctx.locationId,ctx.locationId);
 return {events:rows.slice(0,100).map(r=>({version:r.version,transferId:r.transfer_id,transferLineId:r.transfer_line_id,action:r.action,actorId:r.actor_id,
  commandId:r.command_id,commandLocationId:r.command_location_id,occurredAt:r.occurred_at})),hasMore:rows.length>100};
}
export function readOrderLocations(db:Database,ctx:CommandContext,id:string,after='',compact=false):Snapshot{
 requirePermissions(db,ctx,['section.orders','orders.read','section.stock','stock.read','bouquets.read']);
 if(!isUuid(id)||(after!==''&&!isUuid(after)))throw new CommandError('VALIDATION_ERROR');
 const order=db.prepare<[string,string],{id:string;location_id:string;number:number;version:number;effective_stage:string}>(
  'SELECT id,location_id,number,version,effective_stage FROM order_current WHERE tenant_id=? AND id=?').get(ctx.tenantId,id);
 if(!order)return forbidden();
 const origin=order.location_id===ctx.locationId;
 const relevant=`EXISTS(SELECT 1 FROM bouquet_placement_events e
  JOIN stock_bouquet_transfers t ON t.tenant_id=e.tenant_id AND t.id=e.transfer_id
  WHERE e.tenant_id=u.tenant_id AND e.bouquet_id=u.bouquet_id
    AND (u.reserved_at_instance_version IS NULL OR e.version>u.reserved_at_instance_version)
    AND (t.source_location_id=@point OR t.destination_location_id=@point))`;
 if(!origin&&!db.prepare(`SELECT 1 FROM bouquet_active_order_binding u WHERE u.tenant_id=@tenant AND u.order_id=@id AND ${relevant} LIMIT 1`)
  .get({tenant:ctx.tenantId,id,point:ctx.locationId}))return forbidden();
 const rows=db.prepare<{tenant:string;id:string;point:string;after:string;origin:number},{bouquet_id:string;line_id:string;unit_number:string}>(`SELECT u.bouquet_id,u.line_id,u.unit_number FROM bouquet_active_order_binding u
  WHERE u.tenant_id=@tenant AND u.order_id=@id AND u.bouquet_id>@after AND (@origin=1 OR ${relevant})
   AND EXISTS(SELECT 1 FROM bouquet_current_placement p WHERE p.tenant_id=u.tenant_id AND p.bouquet_id=u.bouquet_id AND p.customer_issue_id IS NULL)
  ORDER BY u.bouquet_id LIMIT 51`)
  .all({tenant:ctx.tenantId,id,point:ctx.locationId,after,origin:Number(origin)});
 const page=rows.slice(0,50);
 const cursor={hasMore:rows.length>50,nextAfter:page.at(-1)?.bouquet_id??after};
 const instances=page.map(row=>readPlacedInstance(db,ctx,row.bouquet_id));
 if(compact){
  const location=db.prepare<[string,string],{name:string}>('SELECT name FROM locations WHERE tenant_id=? AND id=?');
  const label=(id:Data[string]|undefined)=>typeof id==='string' ? location.get(ctx.tenantId,id)?.name??null : null;
  return {version:order.version,data:{id:order.id,number:order.number,...cursor,instances:instances.map(({data},index)=>{
   const binding=page[index]!;
   const fields={id:data.id!,name:data.name!,lineId:binding.line_id,unitNumber:binding.unit_number};
   return data.locationId!==null
    ? {...fields,placement:'point',point:label(data.locationId)}
    : {...fields,placement:'transit',source:label(data.sourceLocationId),destination:label(data.destinationLocationId)};
  })}};
 }
 const execution=db.prepare<[string,string,string],{version:number;executor_id:string|null}>(
  'SELECT version,executor_id FROM fulfillment_events WHERE tenant_id=? AND location_id=? AND order_id=? ORDER BY version DESC LIMIT 1').get(ctx.tenantId,order.location_id,id);
 return {version:order.version,data:{id:order.id,number:order.number,originLocationId:order.location_id,stage:order.effective_stage,
  executorId:execution?.executor_id??null,fulfillmentVersion:execution?.version??0,
  instances,...cursor}};
}
