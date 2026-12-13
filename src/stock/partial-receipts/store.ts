import type {Database} from 'better-sqlite3';
import {CommandError} from '../../platform/commands.js';
import type {Command,CommandContext,CommandDefinition,Data,Snapshot} from '../../platform/commands.js';
import {requireObject,requirePermissions} from '../../access/policy.js';
import {readProduct,readLot,receiveStockLot,appendStockMovement} from '../core.js';
import {requireWarehouseDetails} from '../requests/visibility-policy.js';
import {isUuid,quantity} from '../schema.js';
import {receiptPolicy} from '../receipts/store.js';
import {validSheetCreate,validSheetConfirm,validSheetCorrection} from './schema.js';

type Sheet={tenant_id:string;location_id:string;id:string;title:string;prepared_by:string;prepared_at:string;version:number};
type Line={id:string;product_id:string;product_snapshot:string;quantity_input:string;expected_units:number;retail_price_minor:string};
type Actual={quantity_input:string;received_units:number;good_units:number;defect_units:number;defect_reason:string|null;
  settings_document_id:string|null;settings_version:number|null;received_at:string;retail_price_minor:string;lot_id:string;
  actor_id:string;command_id:string;created_at:string};
type PreparedInput={title:string;lines:{id:string;productId:string;quantity:Data;retailPriceMinor:string}[]};
type Checked={lineId:string;receivedAt:string;quantity:Data;goodUnits:number;defectUnits:number;defectReason:Data|null;policy:Data|null};
type Event={version:number;action:string;actor_id:string;command_id:string;occurred_at:string};
type Correction={version:number;lot_version:number;old_data:string;new_data:string;correction_reason:string;actor_id:string;command_id:string;created_at:string};
const invalid=():never=>{throw new CommandError('VALIDATION_ERROR');};
function readable(db:Database,ctx:CommandContext){
  const access=requirePermissions(db,ctx,['section.stock','stock.read']);requireWarehouseDetails(db,ctx);return access;
}
function writable(db:Database,ctx:CommandContext){readable(db,ctx);return requirePermissions(db,ctx,['stock.intake','prices.write']);}
function sheetRow(db:Database,ctx:CommandContext,id:string):Sheet|undefined{
  return db.prepare<[string,string],Sheet>(`SELECT s.*,(SELECT max(version) FROM (
    SELECT version FROM stock_receipt_sheet_events e WHERE e.tenant_id=s.tenant_id AND e.sheet_id=s.id
    UNION ALL SELECT version FROM stock_receipt_sheet_corrections c WHERE c.tenant_id=s.tenant_id AND c.sheet_id=s.id
    )) AS version FROM stock_receipt_sheets s WHERE s.tenant_id=? AND s.id=?`).get(ctx.tenantId,id);
}
function own(ctx:CommandContext,id:string,row:Sheet|undefined):asserts row is Sheet{
  requireObject(ctx,id,row?{tenantId:row.tenant_id,locationId:row.location_id,id:row.id}:null);
}
function lineRow(db:Database,ctx:CommandContext,sheetId:string,id:string):Line{
  const row=db.prepare<[string,string,string,string],Line>('SELECT * FROM stock_receipt_sheet_lines WHERE tenant_id=? AND location_id=? AND sheet_id=? AND id=?')
    .get(ctx.tenantId,ctx.locationId,sheetId,id);
  if(!row)throw new CommandError('FORBIDDEN');return row;
}
function productDTO(value:Data):Data{
  return {id:value.id!,name:value.name!,description:value.description!,category:value.category!,properties:value.properties!,unit:value.unit!,createdAt:value.createdAt!};
}
function actualDTO(value:Actual):Data{
  const reason=value.defect_reason===null?null:JSON.parse(value.defect_reason) as Data;
  return {quantity:JSON.parse(value.quantity_input) as Data,receivedUnits:value.received_units,goodUnits:value.good_units,defectUnits:value.defect_units,
    defectReason:reason===null?null:{code:reason.code!,label:reason.label!,requiresComment:reason.requiresComment!,comment:reason.comment!},
    policy:value.settings_document_id===null?null:{documentId:value.settings_document_id,version:value.settings_version!},
    receivedAt:value.received_at,retailPriceMinor:value.retail_price_minor,lotId:value.lot_id,actorId:value.actor_id,commandId:value.command_id,createdAt:value.created_at};
}
function checkedFacts(data:Data):Data{
  const reason=data.defectReason as Data|null,policy=data.policy as Data|null;
  return {quantity:data.quantity!,receivedUnits:data.receivedUnits!,goodUnits:data.goodUnits!,defectUnits:data.defectUnits!,
    defectReason:reason===null?null:{code:reason.code!,label:reason.label!,requiresComment:reason.requiresComment!,comment:reason.comment!},
    policy:policy===null?null:{documentId:policy.documentId!,version:policy.version!}};
}
function latestCorrection(db:Database,ctx:CommandContext,sheetId:string,lineId:string):Correction|undefined{
  return db.prepare<[string,string,string],Correction>('SELECT * FROM stock_receipt_sheet_corrections WHERE tenant_id=? AND sheet_id=? AND line_id=? ORDER BY version DESC LIMIT 1')
    .get(ctx.tenantId,sheetId,lineId);
}
function correctionDTO(value:Correction):Data{
  const reason=JSON.parse(value.correction_reason) as Data;
  return {actorId:value.actor_id,commandId:value.command_id,createdAt:value.created_at,version:value.version,
    reason:{code:reason.code!,label:reason.label!,requiresComment:reason.requiresComment!,comment:reason.comment!}};
}
function lineDTO(db:Database,ctx:CommandContext,sheetId:string,line:Line):Data{
  const actual=db.prepare<[string,string,string],Actual>('SELECT * FROM stock_receipt_sheet_confirmations WHERE tenant_id=? AND sheet_id=? AND line_id=?')
    .get(ctx.tenantId,sheetId,line.id);
  const correction=actual?latestCorrection(db,ctx,sheetId,line.id):undefined;
  // Quantity facts may be corrected; initial confirmation author/command/time never change.
  const effective=actual?{...actualDTO(actual),...(correction?checkedFacts(JSON.parse(correction.new_data) as Data):{}),
    correction:correction?correctionDTO(correction):null}:null;
  return {id:line.id,productId:line.product_id,product:productDTO(JSON.parse(line.product_snapshot) as Data),
    expectedQuantity:JSON.parse(line.quantity_input) as Data,expectedUnits:line.expected_units,retailPriceMinor:line.retail_price_minor,
    status:actual?'confirmed':'pending',actual:effective,lotVersion:actual?readLot(db,ctx,line.id).version:null};
}
function progress(total:number,checked:number):Data{
  return {totalLines:total,checkedLines:checked,pendingLines:total-checked,
    state:checked===total?'all_checked':checked===0?'awaiting_check':'partially_checked'};
}
function capabilities(db:Database,ctx:CommandContext,correctionEnabled=true):Data{
  const access=readable(db,ctx),write=['stock.intake','prices.write'].every(right=>access.permissions.includes(right as 'stock.intake'|'prices.write'));
  const correct=correctionEnabled&&access.permissions.includes('stock.intake')&&access.permissions.includes('stock.correct');
  return {canConfirm:write,canPrepare:write&&access.role==='admin',canCorrect:correct,
    correctionUnavailableReason:!correctionEnabled?'partial_receipt_correction_not_implemented':correct?null:'missing-correction-permission'};
}
function snapshot(db:Database,ctx:CommandContext,row:Sheet):Snapshot{
  if(!Number.isSafeInteger(row.version)||row.version<1)throw new CommandError('INTERNAL_ERROR');
  const lines=db.prepare<[string,string],Line>('SELECT * FROM stock_receipt_sheet_lines WHERE tenant_id=? AND sheet_id=? ORDER BY line_number')
    .all(ctx.tenantId,row.id).map(line=>lineDTO(db,ctx,row.id,line));
  return {version:row.version,data:{id:row.id,title:row.title,preparedBy:row.prepared_by,preparedAt:row.prepared_at,
    lines,progress:progress(lines.length,lines.filter(line=>line.status==='confirmed').length),capabilities:capabilities(db,ctx)}};
}
export function readReceiptSheet(db:Database,ctx:CommandContext,id:string):Snapshot{
  readable(db,ctx);if(!isUuid(id))return invalid();const row=sheetRow(db,ctx,id);own(ctx,id,row);return snapshot(db,ctx,row);
}
// Re-project stored historical outcomes with live rights/capabilities, without replacing their
// lines/progress with today's snapshot or exposing private fields through an object spread.
function project(db:Database,ctx:CommandContext,command:Command,data:Data):Data{
  readable(db,ctx);own(ctx,command.objectId,sheetRow(db,ctx,command.objectId));
  const lines=(data.lines as Data[]).map(line=>{
    const a=line.actual as Data|null,r=a?.defectReason as Data|null;
    return {id:line.id!,productId:line.productId!,product:productDTO(line.product as Data),expectedQuantity:line.expectedQuantity!,
      expectedUnits:line.expectedUnits!,retailPriceMinor:line.retailPriceMinor!,status:line.status!,actual:a===null?null:{quantity:a.quantity!,
        receivedUnits:a.receivedUnits!,goodUnits:a.goodUnits!,defectUnits:a.defectUnits!,
        defectReason:r===null?null:{code:r.code!,label:r.label!,requiresComment:r.requiresComment!,comment:r.comment!},
        policy:a.policy===null?null:{documentId:(a.policy as Data).documentId!,version:(a.policy as Data).version!},
        receivedAt:a.receivedAt!,retailPriceMinor:a.retailPriceMinor!,lotId:a.lotId!,actorId:a.actorId!,commandId:a.commandId!,createdAt:a.createdAt!,
        ...(Object.hasOwn(a,'correction')?{correction:a.correction===null?null:{actorId:(a.correction as Data).actorId!,commandId:(a.correction as Data).commandId!,
          createdAt:(a.correction as Data).createdAt!,version:(a.correction as Data).version!,reason:{code:((a.correction as Data).reason as Data).code!,
            label:((a.correction as Data).reason as Data).label!,requiresComment:((a.correction as Data).reason as Data).requiresComment!,
            comment:((a.correction as Data).reason as Data).comment!}}}:{})},
      ...(Object.hasOwn(line,'lotVersion')?{lotVersion:line.lotVersion!}:{})};
  });
  return {id:data.id!,title:data.title!,preparedBy:data.preparedBy!,preparedAt:data.preparedAt!,lines,
    progress:progress(lines.length,lines.filter(line=>line.status==='confirmed').length),
    capabilities:capabilities(db,ctx,(data.lines as Data[]).every(line=>Object.hasOwn(line,'lotVersion')))};
}
export function receiptSheets(db:Database,ctx:CommandContext,after=''):Data{
  readable(db,ctx);if(after!==''&&!isUuid(after))return invalid();
  const rows=db.prepare<[string,string,string],Sheet>(`SELECT s.*,(SELECT max(version) FROM (
    SELECT version FROM stock_receipt_sheet_events e WHERE e.tenant_id=s.tenant_id AND e.sheet_id=s.id
    UNION ALL SELECT version FROM stock_receipt_sheet_corrections c WHERE c.tenant_id=s.tenant_id AND c.sheet_id=s.id
    )) AS version FROM stock_receipt_sheets s
    WHERE tenant_id=? AND location_id=? AND id>? ORDER BY id LIMIT 51`).all(ctx.tenantId,ctx.locationId,after);
  const sheets=rows.slice(0,50).map(row=>{
    const count=db.prepare<[string,string],{n:number}>('SELECT count(*) AS n FROM stock_receipt_sheet_lines WHERE tenant_id=? AND sheet_id=?').get(ctx.tenantId,row.id)!.n;
    const checked=db.prepare<[string,string],{n:number}>('SELECT count(*) AS n FROM stock_receipt_sheet_confirmations WHERE tenant_id=? AND sheet_id=?').get(ctx.tenantId,row.id)!.n;
    return {id:row.id,version:row.version,title:row.title,preparedBy:row.prepared_by,preparedAt:row.prepared_at,progress:progress(count,checked)};
  });
  // Page traversal only: a new random UUID can sort before the cursor. Refresh starts at ''.
  return {sheets,cursorKind:'page',hasMore:rows.length>50,nextId:sheets.at(-1)?.id??after};
}
export function receiptSheetHistory(db:Database,ctx:CommandContext,id:string,after=0):Data{
  readReceiptSheet(db,ctx,id);if(!Number.isSafeInteger(after)||after<0)return invalid();
  const rows=db.prepare<[string,string,number,string,string,number],Event&{line_id:string|null;old_data:string|null;new_data:string|null;correction_reason:string|null;lot_version:number|null}>(`
    SELECT version,action,actor_id,command_id,occurred_at,NULL AS line_id,NULL AS old_data,NULL AS new_data,NULL AS correction_reason,NULL AS lot_version
    FROM stock_receipt_sheet_events WHERE tenant_id=? AND sheet_id=? AND version>?
    UNION ALL SELECT version,'corrected',actor_id,command_id,created_at,line_id,old_data,new_data,correction_reason,lot_version
    FROM stock_receipt_sheet_corrections WHERE tenant_id=? AND sheet_id=? AND version>? ORDER BY version LIMIT 101`)
    .all(ctx.tenantId,id,after,ctx.tenantId,id,after);
  const events=rows.slice(0,100).map(event=>{
    const type=event.action==='prepared'?'stock.receipt.sheet.create':event.action==='confirmed'?'stock.receipt.sheet.confirm':'stock.receipt.sheet.correct';
    const audit=db.prepare(`SELECT 1 FROM command_audit a JOIN commands c ON c.tenant_id=a.tenant_id AND c.command_id=a.command_id
      WHERE a.tenant_id=? AND a.location_id=? AND a.object_id=? AND a.command_id=? AND a.actor_id=? AND a.type=?
      AND a.from_version=? AND a.to_version=? AND c.outcome='applied' AND c.type=a.type AND c.object_id=a.object_id
      AND c.actor_id=a.actor_id AND c.location_id=a.location_id AND c.result_version=a.to_version AND c.expected_version=a.from_version`)
      .get(ctx.tenantId,ctx.locationId,id,event.command_id,event.actor_id,type,event.version-1,event.version);
    if(!audit)throw new CommandError('INTERNAL_ERROR');
    if(event.action==='corrected'){
      const reason=JSON.parse(event.correction_reason!) as Data;
      return {version:event.version,action:event.action,actorId:event.actor_id,commandId:event.command_id,occurredAt:event.occurred_at,
        lineId:event.line_id!,old:checkedFacts(JSON.parse(event.old_data!) as Data),new:checkedFacts(JSON.parse(event.new_data!) as Data),lotVersion:event.lot_version!,
        correctionReason:{code:reason.code!,label:reason.label!,requiresComment:reason.requiresComment!,comment:reason.comment!}};
    }
    const lines=event.action==='prepared'
      ?db.prepare<[string,string],Line>('SELECT * FROM stock_receipt_sheet_lines WHERE tenant_id=? AND sheet_id=? ORDER BY line_number').all(ctx.tenantId,id)
        .map(line=>({id:line.id,productId:line.product_id,product:productDTO(JSON.parse(line.product_snapshot) as Data),expectedQuantity:JSON.parse(line.quantity_input) as Data,expectedUnits:line.expected_units,retailPriceMinor:line.retail_price_minor}))
      :db.prepare<[string,string,number],Actual&{line_id:string}>('SELECT * FROM stock_receipt_sheet_confirmations WHERE tenant_id=? AND sheet_id=? AND version=? ORDER BY line_id')
        .all(ctx.tenantId,id,event.version).map(line=>({lineId:line.line_id,actual:actualDTO(line)}));
    return {version:event.version,action:event.action,actorId:event.actor_id,commandId:event.command_id,occurredAt:event.occurred_at,lines};
  });
  return {events,hasMore:rows.length>100,nextVersion:rows.slice(0,100).at(-1)?.version??after};
}
function appendEvent(db:Database,ctx:CommandContext,cmd:Command,action:string){
  db.prepare('INSERT INTO stock_receipt_sheet_events(tenant_id,location_id,sheet_id,version,action,actor_id,command_id) VALUES(?,?,?,?,?,?,?)')
    .run(ctx.tenantId,ctx.locationId,cmd.objectId,cmd.expectedVersion+1,action,ctx.actorId,cmd.commandId);
}
const create:CommandDefinition=Object.freeze({type:'stock.receipt.sheet.create',validate:validSheetCreate,
  authorize(db,ctx,cmd){if(writable(db,ctx).role!=='admin')throw new CommandError('FORBIDDEN');const row=sheetRow(db,ctx,cmd.objectId);if(row)own(ctx,cmd.objectId,row);return true;},
  read(db,ctx,cmd){const row=sheetRow(db,ctx,cmd.objectId);return row?snapshot(db,ctx,row):null;},
  apply(db,ctx,cmd,current){
    if(current||cmd.expectedVersion!==0)return invalid();const input=cmd.payload as unknown as PreparedInput;
    db.prepare('INSERT INTO stock_receipt_sheets(tenant_id,location_id,id,title,prepared_by,command_id) VALUES(?,?,?,?,?,?)')
      .run(ctx.tenantId,ctx.locationId,cmd.objectId,input.title.trim(),ctx.actorId,cmd.commandId);
    const insert=db.prepare('INSERT INTO stock_receipt_sheet_lines(tenant_id,location_id,sheet_id,id,line_number,product_id,product_snapshot,quantity_input,expected_units,retail_price_minor) VALUES(?,?,?,?,?,?,?,?,?,?)');
    input.lines.forEach((line,i)=>{
      const product=readProduct(db,ctx,line.productId).data,amount=quantity(line.quantity)!;
      if(product.unit===null||(amount.estimated&&product.unit!=='sheet')||
        db.prepare('SELECT 1 FROM stock_receipt_sheet_lines WHERE tenant_id=? AND id=?').get(ctx.tenantId,line.id)||
        db.prepare('SELECT 1 FROM stock_lots WHERE tenant_id=? AND id=?').get(ctx.tenantId,line.id))return invalid();
      insert.run(ctx.tenantId,ctx.locationId,cmd.objectId,line.id,i,line.productId,JSON.stringify(productDTO(product)),JSON.stringify(line.quantity),amount.units,line.retailPriceMinor);
    });appendEvent(db,ctx,cmd,'prepared');
  },project,
});
const confirm:CommandDefinition=Object.freeze({type:'stock.receipt.sheet.confirm',validate:validSheetConfirm,
  authorize(db,ctx,cmd){
    writable(db,ctx);own(ctx,cmd.objectId,sheetRow(db,ctx,cmd.objectId));
    for(const line of cmd.payload.lines as unknown as Checked[]){lineRow(db,ctx,cmd.objectId,line.lineId);if(line.defectUnits>0)requirePermissions(db,ctx,['stock.writeoff']);}
    return true;
  },read:(db,ctx,cmd)=>readReceiptSheet(db,ctx,cmd.objectId),
  apply(db,ctx,cmd,current){
    if(!current||current.version>=Number.MAX_SAFE_INTEGER)return invalid();
    const lines=cmd.payload.lines as unknown as Checked[];
    appendEvent(db,ctx,cmd,'confirmed');
    const insert=db.prepare(`INSERT INTO stock_receipt_sheet_confirmations(tenant_id,location_id,sheet_id,line_id,version,lot_id,quantity_input,
      received_units,good_units,defect_units,defect_reason,settings_document_id,settings_version,received_at,retail_price_minor,actor_id,command_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    lines.forEach((input,i)=>{
      const line=lineRow(db,ctx,cmd.objectId,input.lineId);
      if(db.prepare('SELECT 1 FROM stock_receipt_sheet_confirmations WHERE tenant_id=? AND line_id=?').get(ctx.tenantId,input.lineId))return invalid();
      let reason:Data|null=null;
      if(input.defectUnits>0){
        const active=receiptPolicy(db,ctx),expected=input.policy!,provided=input.defectReason!;
        if(!active||active.reference.documentId!==expected.documentId||active.reference.version!==expected.version)return invalid();
        const chosen=active.reasons.find(reason=>reason.code===provided.code);
        if(!chosen||(chosen.requiresComment&&!(provided.comment as string).trim()))return invalid();
        reason={code:chosen.code,label:chosen.label,requiresComment:chosen.requiresComment,comment:(provided.comment as string).trim()};
      }
      // The prepared administrator owns price entry. The current accepting actor still needs
      // prices.write; no procurement value or actor impersonation is accepted from the client.
      receiveStockLot(db,ctx,{...cmd,type:'stock.lot.receive',objectId:input.lineId,payload:{productId:line.product_id,receivedAt:input.receivedAt,
        quantity:input.quantity,retailPriceMinor:line.retail_price_minor,purchasePriceMinor:null}},2*i);
      if(input.defectUnits>0)appendStockMovement(db,ctx,input.lineId,cmd.commandId,1,'write_off',{units:input.defectUnits},
        {kind:'free',referenceId:null,wasAssembled:false},null,`${reason!.label}${reason!.comment?': '+reason!.comment:''}`,2*i+1);
      insert.run(ctx.tenantId,ctx.locationId,cmd.objectId,input.lineId,cmd.expectedVersion+1,input.lineId,JSON.stringify(input.quantity),quantity(input.quantity)!.units,
        input.goodUnits,input.defectUnits,reason===null?null:JSON.stringify(reason),input.policy?.documentId??null,input.policy?.version??null,
        input.receivedAt,line.retail_price_minor,ctx.actorId,cmd.commandId);
    });
  },project,
});
function confirmedRow(db:Database,ctx:CommandContext,sheetId:string,lineId:string):Actual{
  lineRow(db,ctx,sheetId,lineId);
  const actual=db.prepare<[string,string,string,string],Actual>('SELECT * FROM stock_receipt_sheet_confirmations WHERE tenant_id=? AND location_id=? AND sheet_id=? AND line_id=?')
    .get(ctx.tenantId,ctx.locationId,sheetId,lineId);
  if(!actual)return invalid();return actual;
}
function independentActivity(db:Database,ctx:CommandContext,initial:Actual):boolean{
  // STOCK124 remains deferred. Only this original confirmation and its own known correction
  // movements may precede another input correction; balance restoration is not an exception.
  return !!db.prepare(`SELECT 1 FROM stock_movements m WHERE m.tenant_id=? AND m.lot_id=? AND m.command_id!=?
    AND NOT EXISTS(SELECT 1 FROM stock_receipt_sheet_corrections c WHERE c.tenant_id=m.tenant_id AND c.line_id=m.lot_id
      AND c.command_id=m.command_id AND m.kind='receipt_correction') LIMIT 1`).get(ctx.tenantId,initial.lot_id,initial.command_id)||
    !!db.prepare('SELECT 1 FROM stock_private_holds WHERE tenant_id=? AND lot_id=? LIMIT 1').get(ctx.tenantId,initial.lot_id);
}
function correctionRights(db:Database,ctx:CommandContext,sheetId:string,lineId:string):Actual{
  readable(db,ctx);own(ctx,sheetId,sheetRow(db,ctx,sheetId));requirePermissions(db,ctx,['stock.intake','stock.correct']);
  return confirmedRow(db,ctx,sheetId,lineId);
}
export function partialCorrectionOptions(db:Database,ctx:CommandContext,sheetId:string,lineId:string):Data{
  if(!isUuid(sheetId)||!isUuid(lineId))return invalid();
  const initial=correctionRights(db,ctx,sheetId,lineId),sheet=sheetRow(db,ctx,sheetId)!,lot=readLot(db,ctx,lineId),active=receiptPolicy(db,ctx);
  const blocked=independentActivity(db,ctx,initial),exhausted=sheet.version>=Number.MAX_SAFE_INTEGER||lot.version>=Number.MAX_SAFE_INTEGER;
  return {sheetVersion:sheet.version,lotVersion:lot.version,configured:active!==null,policy:active?.reference??null,
    recordCorrection:active?.corrections??[],stockWriteOff:active?.reasons??[],canCorrect:!blocked&&!exhausted&&active!==null,
    blockedReason:blocked?'subsequent-stock-activity':exhausted?'version-exhausted':null};
}
const correct:CommandDefinition=Object.freeze({type:'stock.receipt.sheet.correct',validate:validSheetCorrection,
  authorize(db,ctx,cmd){
    correctionRights(db,ctx,cmd.objectId,cmd.payload.lineId as string);
    if((cmd.payload.defectUnits as number)>0)requirePermissions(db,ctx,['stock.writeoff']);return true;
  },read:(db,ctx,cmd)=>readReceiptSheet(db,ctx,cmd.objectId),
  apply(db,ctx,cmd,current){
    const p=cmd.payload,lineId=p.lineId as string,lotVersion=p.lotVersion as number;
    if(!current||current.version>=Number.MAX_SAFE_INTEGER||lotVersion>=Number.MAX_SAFE_INTEGER)return invalid();
    const initial=confirmedRow(db,ctx,cmd.objectId,lineId),lot=readLot(db,ctx,lineId);
    if(lot.version!==lotVersion||independentActivity(db,ctx,initial))return invalid();
    const active=receiptPolicy(db,ctx),expected=p.policy as Data;
    if(!active||active.reference.documentId!==expected.documentId||active.reference.version!==expected.version)return invalid();
    const requested=p.correctionReason as Data,selected=active.corrections.find(reason=>reason.code===requested.code);
    if(!selected||(selected.requiresComment&&!(requested.comment as string).trim()))return invalid();
    const reason:Data={code:selected.code,label:selected.label,requiresComment:selected.requiresComment,comment:(requested.comment as string).trim()};
    let defect:Data|null=null;
    if((p.defectUnits as number)>0){
      const input=p.defectReason as Data,selected=active.reasons.find(reason=>reason.code===input.code);
      if(!selected||(selected.requiresComment&&!(input.comment as string).trim()))return invalid();
      defect={code:selected.code,label:selected.label,requiresComment:selected.requiresComment,comment:(input.comment as string).trim()};
    }
    const amount=quantity(p.quantity)!,line=lineRow(db,ctx,cmd.objectId,lineId),product=JSON.parse(line.product_snapshot) as Data;
    if(product.unit===null||(amount.estimated&&product.unit!=='sheet'))return invalid();
    const latest=latestCorrection(db,ctx,cmd.objectId,lineId),old=checkedFacts(latest?JSON.parse(latest.new_data) as Data:actualDTO(initial));
    const next:Data={quantity:p.quantity!,receivedUnits:amount.units,goodUnits:p.goodUnits!,defectUnits:p.defectUnits!,defectReason:defect,policy:active.reference};
    if(JSON.stringify(old)===JSON.stringify(next))return invalid();
    const delta=(p.goodUnits as number)-(old.goodUnits as number);
    if(delta!==0)appendStockMovement(db,ctx,lineId,cmd.commandId,lotVersion+1,'receipt_correction',{units:Math.abs(delta)},
      delta<0?{kind:'free',referenceId:null,wasAssembled:false}:null,delta>0?{kind:'free',referenceId:null,wasAssembled:false}:null,
      `${reason.label}${reason.comment?': '+reason.comment:''}`);
    db.prepare(`INSERT INTO stock_receipt_sheet_corrections(tenant_id,location_id,sheet_id,line_id,version,lot_version,old_data,new_data,
      correction_reason,settings_document_id,settings_version,actor_id,command_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(ctx.tenantId,ctx.locationId,cmd.objectId,lineId,cmd.expectedVersion+1,lotVersion+1,JSON.stringify(old),JSON.stringify(next),JSON.stringify(reason),
        active.reference.documentId,active.reference.version,ctx.actorId,cmd.commandId);
    const changed=db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=? AND version=?').run(ctx.tenantId,lineId,lotVersion);
    if(changed.changes!==1)throw new CommandError('INTERNAL_ERROR');
  },project,
});
export const partialReceiptCommands:Readonly<Record<string,CommandDefinition>>=Object.freeze({
  'stock.receipt.sheet.create':create,'stock.receipt.sheet.confirm':confirm,'stock.receipt.sheet.correct':correct,
});
