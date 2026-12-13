import type {Database} from 'better-sqlite3';
import {CommandError} from '../../platform/commands.js';
import type {CommandContext,CommandDefinition,Data,Snapshot} from '../../platform/commands.js';
import {readAccess,requireObject,requirePermissions} from '../../access/policy.js';
import {accountBalance,appendStockMovement,readLot,readProduct} from '../../stock/core.js';
import {freeQuantity,heldQuantity,requireWarehouseDetails,warehouse} from '../../stock/requests/visibility-policy.js';
import {lotPrices} from '../../stock/prices/values.js';
import {exact,isUuid,MAX_QUANTITY,money,quantity} from '../../stock/schema.js';
import {validReason} from '../../stock/receipts/schema.js';
import {receiptPolicy} from '../../stock/receipts/store.js';
import {instancePlacement} from '../../stock/transfers/instances.js';
import type {Account} from '../../stock/schema.js';
import {readOrder} from '../../orders/store.js';
import {readOrderPricing} from '../../orders/pricing/applications.js';
import {requireFulfillmentExecution} from '../../fulfillment/store.js';

type Component={lotId:string;lotVersion:number;units:number;wasAssembled:boolean;kind:'flower'|'greenery'|'packaging'};
type Composition={name:string;repeatOf:string|null;packagingRecorded:boolean;
  decoration:{description:string;priceMinor:string;includesPackaging:boolean};components:Component[]};
type Row={tenant_id:string;location_id:string;id:string;version:number;snapshot:string;actor_id:string;command_id:string;created_at:string};
const invalid=():never=>{throw new CommandError('VALIDATION_ERROR');};
const text=(v:unknown,max:number):v is string=>typeof v==='string'&&v.trim().length>0&&v.length<=max&&!/[\u0000-\u001f\u007f]/.test(v);
function valid(value:unknown):value is Composition{
  if(!exact(value,['name','repeatOf','packagingRecorded','decoration','components'])||!text(value.name,200)||
    !(value.repeatOf===null||isUuid(value.repeatOf))||typeof value.packagingRecorded!=='boolean'||
    !exact(value.decoration,['description','priceMinor','includesPackaging'])||!text(value.decoration.description,1000)||
    !money(value.decoration.priceMinor)||typeof value.decoration.includesPackaging!=='boolean'||
    !Array.isArray(value.components)||value.components.length<1||value.components.length>100)return false;
  const ids=new Set<string>();
  return value.components.every(c=>{
    if(!exact(c,['lotId','lotVersion','units','wasAssembled','kind'])||!isUuid(c.lotId)||
      !Number.isSafeInteger(c.lotVersion)||(c.lotVersion as number)<1||!quantity({units:c.units})||
      typeof c.wasAssembled!=='boolean'||!['flower','greenery','packaging'].includes(c.kind as string)||
      (!value.packagingRecorded&&c.kind==='packaging'))return false;
    const key=c.lotId+':'+c.wasAssembled;if(ids.has(key))return false;ids.add(key);return true;
  });
}
function rights(db:Database,ctx:CommandContext,write=false):void{
  requirePermissions(db,ctx,write?['section.stock','stock.read','bouquets.read','bouquets.assemble','prices.write']:['section.stock','stock.read','bouquets.read']);
  requireWarehouseDetails(db,ctx);
}
function row(db:Database,ctx:CommandContext,id:string):Row|undefined{
  return db.prepare<[string,string],Row>('SELECT * FROM bouquet_assemblies WHERE tenant_id=? AND id=?').get(ctx.tenantId,id);
}
function own(db:Database,ctx:CommandContext,id:string,value:Row|undefined):asserts value is Row{
  requireObject(ctx,id,value?{tenantId:value.tenant_id,locationId:value.location_id,id:value.id}:null);
  const target=value?(JSON.parse(value.snapshot) as Data).orderTarget as Data|undefined:undefined;
  if(target)readOrder(db,ctx,target.orderId as string);
}
function withPriceWarning(data:Data):Data{
  // Derive from the immutable price fact, not today's procurement. This also projects
  // pre-warning snapshots/command receipts without rewriting their stored bytes.
  // A component-retail estimate is not the finalized customer price after order discount.
  const warning=data.orderTarget
    ?{code:'order_price_comparison_pending',message:'Цена заказа сохранена отдельно. Сравнение после скидки не выполнено.',referenceTotalMinor:data.purchaseTotalMinor??null}
    :data.purchaseComparison==='below'
    ?{code:'bouquet_price_below_purchase',message:'Цена букета ниже закупочной стоимости учтённого состава.',referenceTotalMinor:data.purchaseTotalMinor??null}
    :data.purchaseComparison==='unknown'
      ?{code:'purchase_incomplete',message:'Сравнение с закупкой не выполнено: известна не вся стоимость материалов.',referenceTotalMinor:null}
      :null;
  return {...data,priceWarning:warning};
}
function projectAssembly(db:Database,ctx:CommandContext,data:Data):Data{
  // Apply live field rights to the response, leaving saved snapshots and receipts intact.
  const canReadTotal=readAccess(db,ctx).permissions.includes('purchase.read');
  return withPriceWarning(canReadTotal?data:{...data,purchaseTotalMinor:null});
}
function revision(db:Database,value:Row){
  return db.prepare<[string,string],{version:number;snapshot:string}>(`SELECT version,snapshot FROM bouquet_revisions
    WHERE tenant_id=? AND bouquet_id=? ORDER BY version DESC LIMIT 1`).get(value.tenant_id,value.id)??value;
}

function state(db:Database,value:Row):Snapshot{
  const disassembled=!!db.prepare('SELECT 1 FROM bouquet_disassemblies WHERE tenant_id=? AND bouquet_id=?').get(value.tenant_id,value.id);
  const latest=revision(db,value);
  return {version:latest.version+Number(disassembled),data:withPriceWarning({...JSON.parse(latest.snapshot) as Data,id:value.id,locationId:value.location_id,
    materialState:disassembled?'disassembled':'assembled',actorId:value.actor_id,commandId:value.command_id,createdAt:value.created_at})};
}

function pricesAt(db:Database,ctx:CommandContext,lotId:string,version?:number){
  const stored=db.prepare<[string,string],{tenant_id:string;id:string;retail_price_minor:string;purchase_price_minor:string|null}>(
    'SELECT tenant_id,id,retail_price_minor,purchase_price_minor FROM stock_lots WHERE tenant_id=? AND id=?').get(ctx.tenantId,lotId);
  if(!stored)return invalid();
  return lotPrices(db,stored,version);
}

function componentFact(db:Database,ctx:CommandContext,c:Component,bundled:boolean):Data{
  const lot=readLot(db,ctx,c.lotId),product=readProduct(db,ctx,lot.data.productId as string);
  if(lot.version!==c.lotVersion||product.data.unit===null)return invalid();
  const prices=pricesAt(db,ctx,c.lotId,c.lotVersion);
  return {...c,productId:lot.data.productId!,productName:product.data.name!,unit:product.data.unit!,
    retailPriceVersion:prices.retailPriceVersion,retailPriceMinor:prices.retailPriceMinor,
    lineMinor:(BigInt(prices.retailPriceMinor)*BigInt(c.units)).toString(),includedInDecoration:bundled};
}
function visibleAssembly(db:Database,ctx:CommandContext,id:string):Row{
  rights(db,ctx);if(!isUuid(id))return invalid();const value=row(db,ctx,id);own(db,ctx,id,value);return value;
}
export function readAssembly(db:Database,ctx:CommandContext,id:string,includeMarkdown=false):Snapshot{
  const current=state(db,visibleAssembly(db,ctx,id)),data=projectAssembly(db,ctx,current.data);
  if(!includeMarkdown)return {...current,data};
  const canMarkdown=!warehouse(db,ctx)&&readAccess(db,ctx).permissions.includes('prices.write')&&
    markdownPlacement(db,ctx,id,current)!==null&&BigInt(data.totalMinor as string)>1n;
  return {...current,data:{...data,canMarkdown}};
}

export function storefrontAssemblies(db:Database,ctx:CommandContext,after:unknown):Data{
  rights(db,ctx);
  if(typeof after!=='string'||(after!==''&&!isUuid(after)))return invalid();
  const {role,permissions:granted}=readAccess(db,ctx),store=!warehouse(db,ctx);
  const assemble=store&&granted.includes('bouquets.assemble');
  const writeOff=assemble&&granted.includes('stock.writeoff');
  const policy=writeOff?receiptPolicy(db,ctx):null;
  const canReadOrders=granted.includes('section.orders')&&granted.includes('orders.read');
  const rows=store?db.prepare<[string,string,string,number],{id:string;name:string;totalMinor:string}>(`
    SELECT b.id,b.name,json_extract(coalesce((SELECT e.snapshot FROM bouquet_revisions e
      WHERE e.tenant_id=b.tenant_id AND e.bouquet_id=b.id ORDER BY e.version DESC LIMIT 1),b.snapshot),'$.totalMinor') AS totalMinor
    FROM bouquet_assemblies b JOIN bouquet_current_placement p ON p.tenant_id=b.tenant_id AND p.bouquet_id=b.id
    WHERE b.tenant_id=? AND b.location_id=? AND b.id>? AND p.location_id=b.location_id AND p.customer_issue_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM bouquet_disassemblies d WHERE d.tenant_id=b.tenant_id AND d.bouquet_id=b.id)
      AND NOT EXISTS(SELECT 1 FROM bouquet_active_order_binding u WHERE u.tenant_id=b.tenant_id AND u.bouquet_id=b.id)
      AND (?=1 OR NOT EXISTS(SELECT 1 FROM bouquet_order_units u WHERE u.tenant_id=b.tenant_id AND u.bouquet_id=b.id))
    ORDER BY b.id LIMIT 51`).all(ctx.tenantId,ctx.locationId,after,Number(canReadOrders)):[];
  const bouquets=rows.slice(0,50);
  return {bouquets,nextAfter:rows.length>50?bouquets.at(-1)!.id:null,canDisassemble:assemble,canAssemble:assemble&&granted.includes('prices.write'),
    canEdit:writeOff&&granted.includes('prices.write'),canMarkdown:store&&granted.includes('prices.write'),
    canReadPriceNotices:role==='admin'&&granted.includes('purchase.read'),
    policy:policy?.reference??null,reasons:policy?.reasons??[]};
}

export function readOrderAssemblies(db:Database,ctx:CommandContext,id:string,after=''):Data{
  rights(db,ctx);if(!isUuid(id)||(after!==''&&!isUuid(after)))return invalid();readOrder(db,ctx,id);
  const rows=db.prepare<[string,string,string,string],{bouquet_id:string}>(`SELECT bouquet_id FROM bouquet_order_units
    WHERE tenant_id=? AND location_id=? AND order_id=? AND bouquet_id>? ORDER BY bouquet_id LIMIT 51`).all(ctx.tenantId,ctx.locationId,id,after);
  return {assemblies:rows.slice(0,50).map(row=>readAssembly(db,ctx,row.bouquet_id)),hasMore:rows.length>50,nextAfter:rows.slice(0,50).at(-1)?.bouquet_id??after};
}
// No draft stock movement, reservation, local number or implicit admission. A quote is not a
// ready bouquet: confirmation resolves the same actual lots again inside the command transaction.
function calculateAssembly(db:Database,ctx:CommandContext,input:unknown):Data{
  rights(db,ctx,true);
  if(warehouse(db,ctx))throw new CommandError('FORBIDDEN');
  if(!valid(input))return invalid();
  if(input.repeatOf!==null)visibleAssembly(db,ctx,input.repeatOf);
  let materials=0n,included=0n,purchase=0n,purchaseKnown=input.packagingRecorded;
  const components=input.components.map(c=>{
    const bundled=c.kind==='packaging'&&input.decoration.includesPackaging;
    const component=componentFact(db,ctx,c,bundled);
    const prices=pricesAt(db,ctx,c.lotId,c.lotVersion),line=BigInt(component.lineMinor as string);
    materials+=line;if(bundled)included+=line;
    if(prices.purchasePriceMinor===null)purchaseKnown=false;else purchase+=BigInt(prices.purchasePriceMinor)*BigInt(c.units);
    return component;
  });
  const total=materials-included+BigInt(input.decoration.priceMinor);
  // Internal assembly is not a sale/gift. Known zero retail is valid inventory data;
  // the eventual sale owner must separately authorize a free handover, never infer it here.
  if([materials,included,purchase,total].some(n=>n>9223372036854775807n))return invalid();
  return withPriceWarning({name:input.name,repeatOf:input.repeatOf,packagingRecorded:input.packagingRecorded,decoration:input.decoration,
    components,materialsMinor:materials.toString(),includedPackagingMinor:included.toString(),totalMinor:total.toString(),
    purchaseTotalMinor:purchaseKnown?purchase.toString():null,purchaseComparison:purchaseKnown?(total<purchase?'below':'not_below'):'unknown',materialState:'planned'});
}

export function previewAssembly(db:Database,ctx:CommandContext,input:unknown):Data{
  return projectAssembly(db,ctx,calculateAssembly(db,ctx,input));
}

export function assemblyMaterialOptions(db:Database,ctx:CommandContext,productId:string,after:unknown):Data{
  rights(db,ctx);requirePermissions(db,ctx,['bouquets.assemble']);
  if(warehouse(db,ctx))throw new CommandError('FORBIDDEN');
  if(!isUuid(productId)||typeof after!=='string')return invalid();
  const [used,cursor]=after===''?['2','']:after.split(':');
  if(after!==''&&(!['0','1'].includes(used!)||!isUuid(cursor)||after!==`${used}:${cursor}`))return invalid();
  const product=readProduct(db,ctx,productId);
  // The local ledger authorizes the cursor even after its bucket becomes empty. The
  // canonical UTC lot timestamp also orders stock that arrived by transfer.
  const rows=db.prepare<{tenant:string;point:string;product:string;used:number;cursor:string},{
    id:string;version:number;used:number;available:number;received_at:string;balance_origin:'opening'|'count_surplus'|null;
  }>(`
    WITH candidates AS (
      SELECT l.id,l.version,l.received_at,l.origin_location_id FROM stock_lots l WHERE l.tenant_id=@tenant AND l.product_id=@product
    ), balance AS (
      SELECT m.lot_id id,m.to_used used,m.quantity delta FROM candidates l JOIN stock_movements m ON m.lot_id=l.id
       WHERE m.tenant_id=@tenant AND m.location_id=@point AND m.to_kind='free'
      UNION ALL
      SELECT m.lot_id,m.from_used,-m.quantity FROM candidates l JOIN stock_movements m ON m.lot_id=l.id
       WHERE m.tenant_id=@tenant AND m.location_id=@point AND m.from_kind='free'
    ), buckets AS (
      SELECT id,used,sum(delta) units,sum(sum(delta)) OVER(PARTITION BY id) total FROM balance GROUP BY id,used
    ), anchor AS (
      SELECT l.received_at FROM candidates l JOIN buckets b ON b.id=l.id
       WHERE b.id=@cursor AND b.used=@used
    ), available AS (
      SELECT b.id,b.used,l.version,l.received_at,l.origin_location_id,min(b.units,b.total-coalesce((SELECT h.quantity FROM stock_private_holds h
        WHERE h.tenant_id=@tenant AND h.location_id=@point AND h.lot_id=b.id ORDER BY h.lot_version DESC LIMIT 1),0)) available
       FROM buckets b JOIN candidates l ON l.id=b.id
    ), page AS (
      SELECT p.* FROM available p LEFT JOIN anchor a ON true
       WHERE p.available>0 AND (@cursor='' OR (a.received_at IS NOT NULL AND
        (p.used<@used OR (p.used=@used AND (p.received_at,p.id)>(a.received_at,@cursor)))))
       ORDER BY p.used DESC,p.received_at,p.id LIMIT 51
    )
    SELECT p.id,p.version,p.used,p.available,p.received_at,CASE
      WHEN EXISTS(SELECT 1 FROM stock_opening_lines o WHERE o.tenant_id=@tenant AND o.location_id=p.origin_location_id
        AND o.lot_id=p.id AND o.product_id=@product) THEN 'opening'
      WHEN EXISTS(SELECT 1 FROM stock_counts c WHERE c.tenant_id=@tenant AND c.location_id=p.origin_location_id
        AND c.id=p.id AND c.surplus_lot_id=c.id) THEN 'count_surplus'
    END AS balance_origin FROM page p ORDER BY p.used DESC,p.received_at,p.id`).all(
      {tenant:ctx.tenantId,point:ctx.locationId,product:productId,used:Number(used),cursor:cursor!});
  const page=rows.slice(0,50),last=page.at(-1);
  return {productId,unit:product.data.unit!,options:page.map(row=>{
    const retail=pricesAt(db,ctx,row.id,row.version);
    return {lotId:row.id,lotVersion:row.version,wasAssembled:row.used===1,available:row.available,receivedAt:row.received_at,
      retailPriceMinor:retail.retailPriceMinor,retailPriceVersion:retail.retailPriceVersion,
      ...(row.balance_origin===null?{}:{balanceOrigin:row.balance_origin})};
  }),nextAfter:rows.length>50&&last?`${last.used}:${last.id}`:null};
}

// Each confirmed revision has one identity in the administrator's feed.
export function readBouquetPriceNotices(db:Database,ctx:CommandContext,after=''):Data{
  rights(db,ctx);const access=requirePermissions(db,ctx,['purchase.read']);
  if(access.role!=='admin')throw new CommandError('FORBIDDEN');
  const [uuid,version,...rest]=after.split(':');
  if(after!==''&&(!isUuid(uuid)||rest.length||(version!==undefined&&!/^[1-9][0-9]{0,15}$/.test(version))))return invalid();
  const rows=db.prepare<[string,string,string,string,string],{
    id:string;assemblyId:string;event:string;name:string;actor_id:string;created_at:string;price:string;purchase:string;
  }>(`
    WITH facts AS (
     SELECT id,id AS assemblyId,'initial_price_recorded' AS event,name,actor_id,created_at,snapshot
       FROM bouquet_assemblies WHERE tenant_id=? AND location_id=?
     UNION ALL
     SELECT r.bouquet_id||':'||r.version,r.bouquet_id,r.event,b.name,r.actor_id,r.created_at,r.snapshot
       FROM bouquet_revisions r JOIN bouquet_assemblies b ON b.tenant_id=r.tenant_id AND b.id=r.bouquet_id
       WHERE r.tenant_id=? AND r.location_id=?
    )
    SELECT id,assemblyId,event,name,actor_id,created_at,json_extract(snapshot,'$.totalMinor') AS price,
     json_extract(snapshot,'$.purchaseTotalMinor') AS purchase FROM facts
    WHERE id>? AND json_extract(snapshot,'$.purchaseComparison')='below' AND json_type(snapshot,'$.orderTarget') IS NULL
    ORDER BY id LIMIT 51`).all(ctx.tenantId,ctx.locationId,ctx.tenantId,ctx.locationId,after);
  const notices=rows.slice(0,50).map(row=>{
    if(!money(row.price)||!money(row.purchase))throw new CommandError('INTERNAL_ERROR');
    return {id:row.id,assemblyId:row.assemblyId,event:row.event,code:'bouquet_price_below_purchase',
      title:'Цена букета ниже закупки',name:row.name,priceMinor:row.price,referenceTotalMinor:row.purchase,
      actorId:row.actor_id,createdAt:row.created_at};
  });
  // A refresh starts at the beginning because this cursor describes page order.
  return {notices,cursorKind:'page',hasMore:rows.length>50,nextAfter:notices.at(-1)?.id??after};
}

export const assemblyCommand:CommandDefinition=Object.freeze({type:'bouquet.assembly.confirm',
  validate:p=>exact(p,['composition','confirmComposition'])&&p.confirmComposition===true&&valid(p.composition),
  authorize(db,ctx,cmd){rights(db,ctx,true);const value=row(db,ctx,cmd.objectId);if(value)own(db,ctx,cmd.objectId,value);return true;},
  read(db,ctx,cmd){const value=row(db,ctx,cmd.objectId);return value?state(db,value):null;},
  apply(db,ctx,cmd,current){confirmAssembly(db,ctx,cmd,current);},
  project(db,ctx,cmd,data){visibleAssembly(db,ctx,cmd.objectId);return projectAssembly(db,ctx,data);},
});

function markdownRights(db:Database,ctx:CommandContext,id:string):void{
  visibleAssembly(db,ctx,id);
  requirePermissions(db,ctx,['prices.write']);
  if(warehouse(db,ctx))throw new CommandError('FORBIDDEN');
}

function markdownPlacement(db:Database,ctx:CommandContext,id:string,current:Snapshot){
  if(current.data.materialState!=='assembled'||current.version>=Number.MAX_SAFE_INTEGER-98)return null;
  const position=instancePlacement(db,ctx,id);
  if(position.customer_issue_id!==null||position.location_id!==ctx.locationId||position.origin_location_id!==ctx.locationId||
    position.version>=Number.MAX_SAFE_INTEGER||
    db.prepare('SELECT 1 FROM bouquet_stock_action_binding WHERE tenant_id=? AND bouquet_id=?').get(ctx.tenantId,id))return null;
  return position;
}

export const markdownCommand:CommandDefinition=Object.freeze({
  type:'bouquet.price.markdown',
  validate:p=>exact(p,['amountMinor','reason'])&&typeof p.amountMinor==='string'&&money(p.amountMinor)&&BigInt(p.amountMinor)>0n&&text(p.reason,1000),
  authorize(db,ctx,cmd){markdownRights(db,ctx,cmd.objectId);return true;},
  read:assemblyCommand.read,
  apply(db,ctx,cmd,current){
    if(!current)return invalid();
    const position=markdownPlacement(db,ctx,cmd.objectId,current),amount=BigInt(cmd.payload.amountMinor as string);
    const snapshot=JSON.parse(revision(db,row(db,ctx,cmd.objectId)!).snapshot) as Data;
    const purchase=snapshot.purchaseTotalMinor;
    const total=BigInt(snapshot.totalMinor as string)-amount;
    if(!position||total<=0n)return invalid();
    const reason=(cmd.payload.reason as string).trim();
    const revised=withPriceWarning({...snapshot,totalMinor:total.toString(),
      markdown:{amountMinor:amount.toString(),reason},
      purchaseComparison:typeof purchase==='string'?(total<BigInt(purchase)?'below':'not_below'):'unknown'});
    db.prepare(`INSERT INTO bouquet_markdowns(tenant_id,bouquet_id,version,placement_version,location_id,amount_minor,reason,snapshot,actor_id,command_id)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,cmd.objectId,current.version+1,position.version+1,ctx.locationId,
        amount.toString(),reason,JSON.stringify(revised),ctx.actorId,cmd.commandId);
  },
  project:assemblyCommand.project,
  auditReason:()=> 'manual_markdown',
});

type DispositionLine={lineNumber:number;returnUnits:number;writeOffUnits:number;writeOffReason:{code:string;comment:string}|null};
type AssemblyComponent={line_number:number;lot_id:string;quantity:number;was_assembled:number;version:number};
const nonnegativeUnits=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=MAX_QUANTITY;
const validLineNumber=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
function dispositionLines(p:Data):p is Data & {components:DispositionLine[]}{
  return exact(p,['confirmDisassembly','components','policy'])&&p.confirmDisassembly===true&&
    Array.isArray(p.components)&&p.components.length>=1&&p.components.length<=100&&p.components.every(line=>
      exact(line,['lineNumber','returnUnits','writeOffUnits','writeOffReason'])&&validLineNumber(line.lineNumber)&&
      nonnegativeUnits(line.returnUnits)&&nonnegativeUnits(line.writeOffUnits)&&
      (line.writeOffUnits===0?line.writeOffReason===null:validReason(line.writeOffReason)))&&
    (p.components.some(line=>line.writeOffUnits>0)
      ?exact(p.policy,['documentId','version'])&&isUuid(p.policy.documentId)&&Number.isSafeInteger(p.policy.version)&&Number(p.policy.version)>0
      :p.policy===null);
}

export const disassemblyCommand:CommandDefinition=Object.freeze({
  type:'bouquet.disassemble',validate:dispositionLines,
  authorize(db,ctx,cmd){
    visibleAssembly(db,ctx,cmd.objectId);
    requirePermissions(db,ctx,['bouquets.assemble']);
    if(warehouse(db,ctx))throw new CommandError('FORBIDDEN');
    if((cmd.payload.components as unknown as DispositionLine[]).some(line=>line.writeOffUnits>0))requirePermissions(db,ctx,['stock.writeoff']);
    return true;
  },
  read:assemblyCommand.read,
  apply(db,ctx,cmd,current){
    const position=instancePlacement(db,ctx,cmd.objectId);
    if(current?.data.materialState!=='assembled'||position.customer_issue_id!==null||position.location_id!==ctx.locationId||
      db.prepare('SELECT 1 FROM bouquet_stock_action_binding WHERE tenant_id=? AND bouquet_id=?').get(ctx.tenantId,cmd.objectId))return invalid();
    const requested=new Map((cmd.payload.components as unknown as DispositionLine[]).map(line=>[line.lineNumber,line]));
    const components=db.prepare<[string,string],AssemblyComponent>(`SELECT c.line_number,c.lot_id,c.quantity,c.was_assembled,l.version
      FROM bouquet_active_components c JOIN stock_lots l ON l.tenant_id=c.tenant_id AND l.id=c.lot_id
      WHERE c.tenant_id=? AND c.bouquet_id=? ORDER BY c.line_number`).all(ctx.tenantId,cmd.objectId);
    if(components.length!==requested.size||components.length!==(cmd.payload.components as unknown[]).length)return invalid();
    const expectedPolicy=cmd.payload.policy as Data|null;
    const policy=expectedPolicy?receiptPolicy(db,ctx):null;
    if(expectedPolicy&&(policy?.reference.documentId!==expectedPolicy.documentId||policy?.reference.version!==expectedPolicy.version))return invalid();
    const disposition=components.map(component=>{
      const line=requested.get(component.line_number);
      if(!line||line.returnUnits+line.writeOffUnits!==component.quantity||component.version>=Number.MAX_SAFE_INTEGER)return invalid();
      const supplied=line.writeOffReason;
      if(!supplied)return {...line,movementReason:''};
      const chosen=policy?.reasons.find(reason=>reason.code===supplied.code);
      if(!chosen||(chosen.requiresComment&&!supplied.comment.trim()))return invalid();
      return {...line,writeOffReason:{...chosen,comment:supplied.comment.trim()},movementReason:chosen.label};
    });
    db.prepare(`INSERT INTO bouquet_disassemblies(tenant_id,location_id,bouquet_id,actor_id,command_id,disposition)
      VALUES(?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,cmd.objectId,ctx.actorId,cmd.commandId,JSON.stringify(disposition));
    const changedLots=new Set<string>();
    for(const [index,component] of components.entries()){
      const {returnUnits,writeOffUnits,movementReason}=disposition[index]!;
      const from:Account={kind:'assembly',referenceId:cmd.objectId,wasAssembled:!!component.was_assembled};
      const version=component.version+1;
      if(returnUnits)appendStockMovement(db,ctx,component.lot_id,cmd.commandId,version,'release',{units:returnUnits},from,
        {kind:'free',referenceId:null,wasAssembled:true},'',index*2);
      if(writeOffUnits)appendStockMovement(db,ctx,component.lot_id,cmd.commandId,version,'write_off',{units:writeOffUnits},from,null,movementReason,index*2+1);
      changedLots.add(component.lot_id);
    }
    for(const id of changedLots)db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=?').run(ctx.tenantId,id);
  },
  project:assemblyCommand.project,
  auditReason(p){
    const codes=(p.components as unknown as DispositionLine[]).flatMap(line=>line.writeOffReason?[line.writeOffReason.code]:[]);
    return [...new Set(codes)].join(',').slice(0,1000)||null;
  },
});

function validEdit(value:unknown,confirm:boolean):boolean{
  const keys=['lineNumber','writeOffReason','replacement','policy'];
  return exact(value,confirm?[...keys,'confirmedTotalMinor']:keys)&&
    (!confirm||money(value.confirmedTotalMinor))&&validLineNumber(value.lineNumber)&&
    validReason(value.writeOffReason)&&exact(value.policy,['documentId','version'])&&isUuid(value.policy.documentId)&&
    nonnegativeUnits(value.policy.version)&&value.policy.version>0&&(value.replacement===null||
      (exact(value.replacement,['lotId','lotVersion','wasAssembled'])&&isUuid(value.replacement.lotId)&&
       Number.isSafeInteger(value.replacement.lotVersion)&&Number(value.replacement.lotVersion)>0&&typeof value.replacement.wasAssembled==='boolean'));
}

function editRights(db:Database,ctx:CommandContext,id:string):Row{
  const value=visibleAssembly(db,ctx,id);
  requirePermissions(db,ctx,['bouquets.assemble','stock.writeoff','prices.write']);
  if(warehouse(db,ctx))throw new CommandError('FORBIDDEN');
  return value;
}

function calculateEdit(db:Database,ctx:CommandContext,id:string,current:Snapshot,p:Data){
  const position=instancePlacement(db,ctx,id);
  if(current.data.materialState!=='assembled'||current.version>=Number.MAX_SAFE_INTEGER-98||position.version>=Number.MAX_SAFE_INTEGER||
     position.customer_issue_id!==null||position.location_id!==ctx.locationId||position.origin_location_id!==ctx.locationId||
     db.prepare('SELECT 1 FROM bouquet_stock_action_binding WHERE tenant_id=? AND bouquet_id=?').get(ctx.tenantId,id))return invalid();
  const policy=receiptPolicy(db,ctx),expected=p.policy as Data,supplied=p.writeOffReason as {code:string;comment:string};
  if(policy?.reference.documentId!==expected.documentId||policy?.reference.version!==expected.version)return invalid();
  const reason=policy?.reasons.find(item=>item.code===supplied.code),comment=supplied.comment.trim();
  if(!reason||(reason.requiresComment&&!comment))return invalid();

  const all=(current.data.components as Data[]).map((item,index):Data=>({...item,lineNumber:item.lineNumber??index}));
  const removed=all.find(item=>item.lineNumber===p.lineNumber);
  if(!removed)return invalid();
  const versions=new Map<string,number>();
  const removedLot=readLot(db,ctx,removed.lotId as string);
  versions.set(removedLot.data.id as string,removedLot.version);
  const removedAccount:Account={kind:'assembly',referenceId:id,wasAssembled:removed.wasAssembled as boolean};
  if(accountBalance(db,ctx,removed.lotId as string,removedAccount)<1)return invalid();

  const edited:Data[]=[];
  for(const item of all){
    const units=Number(item.units)-Number(item===removed);
    if(units>0)edited.push({...item,units,lineMinor:(BigInt(item.retailPriceMinor as string)*BigInt(units)).toString()});
  }
  const selection=p.replacement as Pick<Component,'lotId'|'lotVersion'|'wasAssembled'>|null;
  let replacement:Data|null=null;
  if(selection){
    const fact=componentFact(db,ctx,{...selection,kind:removed.kind as Component['kind'],units:1},removed.includedInDecoration===true);
    const account:Account={kind:'free',referenceId:null,wasAssembled:selection.wasAssembled};
    if(fact.unit!==removed.unit||accountBalance(db,ctx,selection.lotId,account)<1||
       freeQuantity(db,ctx,selection.lotId)<=heldQuantity(db,ctx,selection.lotId))return invalid();
    replacement={...fact,lineNumber:current.version+99};
    edited.push(replacement);
    versions.set(selection.lotId,selection.lotVersion);
  }
  if(!edited.length||edited.length>100||[...versions.values()].some(version=>version>=Number.MAX_SAFE_INTEGER))return invalid();

  let materials=0n,included=0n,purchase=0n,known=current.data.packagingRecorded===true;
  for(const item of edited){
    const subtotal=BigInt(item.lineMinor as string);
    materials+=subtotal;if(item.includedInDecoration===true)included+=subtotal;
    const price=pricesAt(db,ctx,item.lotId as string,item.lotVersion as number).purchasePriceMinor;
    if(price===null)known=false;else purchase+=BigInt(price)*BigInt(item.units as number);
  }
  const decoration=BigInt((current.data.decoration as Data).priceMinor as string);
  const before=BigInt(current.data.materialsMinor as string)-BigInt(current.data.includedPackagingMinor as string)+decoration;
  const after=materials-included+decoration;
  // Both the prior markdown and any prior manual price adjustment stay on the instance.
  const suggested=BigInt(current.data.totalMinor as string)+after-before;
  const suggestedTotalMinor=(suggested<0n?0n:suggested).toString();
  const totalMinor=(p.confirmedTotalMinor??suggestedTotalMinor) as string;
  if(![materials,included,purchase,after].every(value=>money(value.toString()))||!money(suggestedTotalMinor))return invalid();
  if(current.data.markdown&&p.confirmedTotalMinor==='0')return invalid();
  const snapshot=withPriceWarning({...current.data,components:edited,materialsMinor:materials.toString(),includedPackagingMinor:included.toString(),
    totalMinor,suggestedTotalMinor,purchaseTotalMinor:known?purchase.toString():null,
    purchaseComparison:known?(BigInt(totalMinor)<purchase?'below':'not_below'):'unknown'});
  return {position,versions,removed,removedAccount,replacement,reason:{...reason,comment},snapshot};
}

export function previewComponentEdit(db:Database,ctx:CommandContext,id:string,input:unknown):Data{
  if(!validEdit(input,false))return invalid();
  const current=state(db,editRights(db,ctx,id));
  return {...projectAssembly(db,ctx,calculateEdit(db,ctx,id,current,input as Data).snapshot),version:current.version};
}

export const componentEditCommand:CommandDefinition=Object.freeze({
  type:'bouquet.component.replace',validate:p=>validEdit(p,true),
  authorize(db,ctx,cmd){editRights(db,ctx,cmd.objectId);return true;},
  read:assemblyCommand.read,
  apply(db,ctx,cmd,current){
    if(!current)return invalid();
    const edit=calculateEdit(db,ctx,cmd.objectId,current,cmd.payload),sourceLot=edit.removed.lotId as string;
    db.prepare(`INSERT INTO bouquet_component_edits(tenant_id,bouquet_id,version,placement_version,location_id,removed_line,
      replacement,movement_reason,reason,snapshot,actor_id,command_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(ctx.tenantId,cmd.objectId,current.version+1,edit.position.version+1,ctx.locationId,edit.removed.lineNumber,
        edit.replacement?JSON.stringify(edit.replacement):null,edit.reason.label,JSON.stringify(edit.reason),JSON.stringify(edit.snapshot),ctx.actorId,cmd.commandId);
    appendStockMovement(db,ctx,sourceLot,cmd.commandId,edit.versions.get(sourceLot)!+1,'write_off',{units:1},edit.removedAccount,null,edit.reason.label,0);
    if(edit.replacement){
      const lotId=edit.replacement.lotId as string,wasAssembled=edit.replacement.wasAssembled as boolean;
      appendStockMovement(db,ctx,lotId,cmd.commandId,edit.versions.get(lotId)!+1,'allocate',{units:1},
        {kind:'free',referenceId:null,wasAssembled},{kind:'assembly',referenceId:cmd.objectId,wasAssembled},'',1);
    }
    for(const lotId of edit.versions.keys())db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=?').run(ctx.tenantId,lotId);
  },project:assemblyCommand.project,auditReason:p=>(p.writeOffReason as Data).code as string,
});

function confirmAssembly(db:Database,ctx:CommandContext,cmd:Parameters<CommandDefinition['apply']>[2],current:Snapshot|null,target:Data|null=null):void{
    if(current!==null)return invalid(); // Create only; an existing physical instance is never resurrected.
    const input=cmd.payload.composition as unknown as Composition;
    if(input.repeatOf===cmd.objectId)return invalid();
    const snapshot:Data={...calculateAssembly(db,ctx,input),...(target?{orderTarget:target,priceBasis:'component_retail_estimate'}:{})};
    db.prepare(`INSERT INTO bouquet_assemblies(tenant_id,location_id,id,version,name,repeat_of,input,snapshot,actor_id,command_id)
      VALUES(?,?,?,1,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,cmd.objectId,input.name,input.repeatOf,JSON.stringify(input),JSON.stringify(snapshot),ctx.actorId,cmd.commandId);
    const insert=db.prepare(`INSERT INTO bouquet_components(tenant_id,bouquet_id,line_number,lot_id,lot_version,retail_price_version,retail_price_minor,quantity,was_assembled,kind,included_in_decoration)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    // A lot may have both fresh/previously-assembled quantities. One resulting lot revision is
    // shared by its lines; input versions were all checked before any effect in this transaction.
    const versions=new Map<string,number>();
    (snapshot.components as Data[]).forEach((c,i)=>{
      const lotId=c.lotId as string,next=(c.lotVersion as number)+1;versions.set(lotId,next);
      appendStockMovement(db,ctx,lotId,cmd.commandId,next,'allocate',{units:c.units!},
        {kind:'free',referenceId:null,wasAssembled:c.wasAssembled as boolean},
        {kind:'assembly',referenceId:cmd.objectId,wasAssembled:c.wasAssembled as boolean},'',i);
      insert.run(ctx.tenantId,cmd.objectId,i,lotId,c.lotVersion,c.retailPriceVersion,c.retailPriceMinor,c.units,
        Number(c.wasAssembled),c.kind,Number(c.includedInDecoration));
    });
    for(const [lotId,version] of versions)db.prepare('UPDATE stock_lots SET version=? WHERE tenant_id=? AND id=?').run(version,ctx.tenantId,lotId);
}

type OrderTarget={orderId:string;lineId:string;unitNumber:string;orderVersion:number;fulfillmentVersion:number};
function validTarget(value:unknown):value is OrderTarget{
  return exact(value,['orderId','lineId','unitNumber','orderVersion','fulfillmentVersion'])&&isUuid(value.orderId)&&isUuid(value.lineId)&&
    typeof value.unitNumber==='string'&&/^[1-9]\d{0,18}$/.test(value.unitNumber)&&BigInt(value.unitNumber)<=9223372036854775807n&&
    Number.isSafeInteger(value.orderVersion)&&Number(value.orderVersion)>=2&&Number.isSafeInteger(value.fulfillmentVersion)&&Number(value.fulfillmentVersion)>=1;
}
function orderUnit(db:Database,ctx:CommandContext,target:OrderTarget):Data{
  requireFulfillmentExecution(db,ctx,target.orderId,target.orderVersion,target.fulfillmentVersion);
  const pricing=readOrderPricing(db,ctx,target.orderId).data.pricing as Data;
  const calculation=pricing.calculation as Data,lines=(calculation.snapshot as Data).lines as Data[];
  const item=(pricing.items as Data[]).find(item=>item.lineId===target.lineId),line=lines.find(line=>line.lineId===target.lineId);
  if(!item||!line||!['bouquet','composition'].includes(item.kind as string)||BigInt(target.unitNumber)>BigInt(line.quantity as string))return invalid();
  if(db.prepare('SELECT 1 FROM bouquet_order_binding WHERE tenant_id=? AND order_id=? AND line_id=? AND unit_number=?')
    .get(ctx.tenantId,target.orderId,target.lineId,target.unitNumber))return invalid();
  const price=calculation.snapshot as Data;
  return {...target,pricingVersion:pricing.appliedVersion!,calculationId:pricing.calculationId!,orderedQuantity:line.quantity!,
    beforeDiscountUnitPriceMinor:line.unitPriceMinor!,orderDiscountPercent:price.discountPercent!,orderGoodsAfterDiscountMinor:price.goodsAfterDiscountMinor!};
}
export function previewOrderAssembly(db:Database,ctx:CommandContext,value:unknown):Data{
  rights(db,ctx,true);if(!exact(value,['composition','target'])||!valid(value.composition)||!validTarget(value.target))return invalid();
  const target=orderUnit(db,ctx,value.target);return projectAssembly(db,ctx,{...calculateAssembly(db,ctx,value.composition),orderTarget:target,priceBasis:'component_retail_estimate'});
}
// Separate command keeps the existing storefront wire contract and immutable receipts unchanged.
// Replaying a receipt is not a new consumption: both version and eligibility checks run on new effects.
export const orderAssemblyCommand:CommandDefinition=Object.freeze({type:'bouquet.order.assembly.confirm',
  validate:p=>exact(p,['composition','target','confirmComposition'])&&p.confirmComposition===true&&valid(p.composition)&&validTarget(p.target),
  authorize(db,ctx,cmd){
    assemblyCommand.authorize(db,ctx,cmd);requirePermissions(db,ctx,['section.orders','orders.read','orders.write']);
    if(readOrder(db,ctx,(cmd.payload.target as unknown as OrderTarget).orderId).data.stage!=='agreed')return invalid();return true;
  },
  read:assemblyCommand.read,
  apply(db,ctx,cmd,current){
    const target=orderUnit(db,ctx,cmd.payload.target as unknown as OrderTarget);
    confirmAssembly(db,ctx,cmd,current,target);
    db.prepare(`INSERT INTO bouquet_order_units(tenant_id,location_id,bouquet_id,order_id,line_id,unit_number,order_version,fulfillment_version,actor_id,command_id)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,cmd.objectId,target.orderId,target.lineId,target.unitNumber,target.orderVersion,target.fulfillmentVersion,ctx.actorId,cmd.commandId);
  },
  project:assemblyCommand.project,
});
