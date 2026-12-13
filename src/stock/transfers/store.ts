import type { Database } from 'better-sqlite3';
import type { Command, CommandContext, CommandDefinition, Data, Snapshot } from '../../platform/commands.js';
import { CommandError } from '../../platform/commands.js';
import { requirePermissions } from '../../access/policy.js';
import { accountBalance, appendStockMovement, readLot, readProduct } from '../core.js';
import type { Account } from '../schema.js';
import { isUuid } from '../schema.js';
import { receiptPolicy } from '../receipts/store.js';
import { transferReceiptCorrectionType, validTransfer } from './schema.js';
import { heldQuantity, requireWarehouseDetails } from '../requests/visibility-policy.js';

type Header = { tenant_id: string; id: string; source_location_id: string; destination_location_id: string; actor_id: string; command_id: string; created_at: string };
type Line = { id: string; lotId: string; lotVersion: number; units: number; wasAssembled: boolean; product: Data; receivedAt: string; retailPriceMinor: string;
  goodUnits: number; defectUnits: number; returnedUnits: number; lostUnits: number; outstandingUnits: number; resolution: 'unreviewed' | 'later' | 'unknown' };
type Transfer = { id: string; sourceLocationId: string; destinationLocationId: string; state: string; finished: boolean; lines: Line[]; comment: string };
const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };
const forbidden = (): never => { throw new CommandError('FORBIDDEN'); };
const readRight = (db: Database, ctx: CommandContext) => requirePermissions(db,ctx,['section.stock','stock.read']);
function header(db: Database, ctx: CommandContext, id: string): Header | undefined {
  return db.prepare<[string,string],Header>('SELECT * FROM stock_transfers WHERE tenant_id=? AND id=?').get(ctx.tenantId,id);
}
function own(db: Database, ctx: CommandContext, id: string): Header {
  readRight(db,ctx);const h=header(db,ctx,id);
  if (!h || ![h.source_location_id,h.destination_location_id].includes(ctx.locationId)) return forbidden();
  return h;
}
function current(db: Database, ctx: CommandContext, id: string): Snapshot | null {
  const row=db.prepare<[string,string],{version:number;snapshot:string}>('SELECT version,snapshot FROM stock_transfer_events WHERE tenant_id=? AND transfer_id=? ORDER BY version DESC LIMIT 1').get(ctx.tenantId,id);
  return row ? {version:row.version,data:JSON.parse(row.snapshot) as Data} : null;
}
function route(db: Database, ctx: CommandContext, destination: string): void {
  const rows=db.prepare<[string,string,string],{id:string;kind:string}>('SELECT id,kind FROM locations WHERE tenant_id=? AND id IN(?,?)').all(ctx.tenantId,ctx.locationId,destination);
  if (rows.length!==2 || rows[0]!.kind===rows[1]!.kind) return forbidden();
}
function dispatchRights(db: Database, ctx: CommandContext): void {
  const access=requirePermissions(db,ctx,['section.stock','stock.read','stock.transfer']);
  requireWarehouseDetails(db,ctx);
  const point=db.prepare<[string,string],{kind:string}>('SELECT kind FROM locations WHERE tenant_id=? AND id=?').get(ctx.tenantId,ctx.locationId);
  if (!point || (point.kind==='warehouse' && access.role!=='admin')) return forbidden();
}
export function readTransfer(db: Database, ctx: CommandContext, id: string): Snapshot {
  own(db,ctx,id);const latest=current(db,ctx,id) ?? forbidden();
  // Only the already disclosed lots, no source balances or origin receipt history. A new action
  // explicitly confirms these current versions; immutable old command/history results stay frozen.
  const versions=Object.fromEntries((latest.data.lines as Data[]).map(l=>[l.lotId as string,lotVersion(db,ctx,l.lotId as string)]));
  return {version:latest.version,data:{...latest.data,currentLotVersions:versions}};
}
export function transferOptions(db: Database, ctx: CommandContext): Data {
  const access=readRight(db,ctx),policy=receiptPolicy(db,ctx);
  // Route names are not a grant to view or operate another point's stock.
  const destinations=db.prepare<[string,string],{id:string;name:string}>(`SELECT b.id,b.name FROM locations a JOIN locations b ON a.tenant_id=b.tenant_id AND a.kind!=b.kind
    WHERE a.tenant_id=? AND a.id=? ORDER BY b.id LIMIT 100`).all(ctx.tenantId,ctx.locationId);
  const point=db.prepare<[string,string],{kind:string}>('SELECT kind FROM locations WHERE tenant_id=? AND id=?').get(ctx.tenantId,ctx.locationId)!;
  const canResolve=access.role==='admin' && access.permissions.includes('stock.correct');
  const canReceive=access.permissions.includes('stock.intake');
  return {destinations,canDispatch:access.permissions.includes('stock.transfer') && (point.kind!=='warehouse'||(access.role==='admin'&&access.permissions.includes('stock.hidden.read'))),
    canReceive,canReceiveDefects:canReceive && access.permissions.includes('stock.writeoff'),
    canResolve,canResolveLoss:canResolve && access.permissions.includes('stock.writeoff'),policy:policy?.reference??null,stockWriteOff:policy?.reasons??[],recordCorrection:policy?.corrections??[]};
}
export function dispatchLotPage(db: Database, ctx: CommandContext, search: unknown = '', after: unknown = '', selected: unknown = undefined): Data {
  dispatchRights(db, ctx);
  if (typeof search !== 'string' || search.length > 200 || typeof after !== 'string' ||
      (after !== '' && !isUuid(after))) return invalid();
  let ids: string | null = null;
  if (selected !== undefined) {
    if (search !== '' || after !== '' || typeof selected !== 'string' || selected.length > 3699) return invalid();
    const items = selected.split(',');
    if (items.length > 100 || items.some(id => id.length !== 36 || !isUuid(id)) || new Set(items).size !== items.length) return invalid();
    ids = JSON.stringify(items);
  }
  db.function('transfer_lot_lower', { deterministic: true }, (value: unknown) =>
    typeof value === 'string' ? value.toLowerCase() : '');
  const rows = db.prepare<[string, string, string, string, string, string | null, string | null], {
    id: string; version: number; name: string; unit: 'piece' | 'sheet'; received_at: string;
  }>(
    "SELECT l.id,l.version,p.name,p.unit,l.received_at FROM stock_lots l " +
    "JOIN stock_products p ON p.tenant_id=l.tenant_id AND p.id=l.product_id " +
    "WHERE l.tenant_id=? AND l.id>? AND p.unit IS NOT NULL AND instr(transfer_lot_lower(p.name),?)>0 " +
    "AND (l.origin_location_id=? OR EXISTS (SELECT 1 FROM stock_movements m " +
    "WHERE m.tenant_id=l.tenant_id AND m.lot_id=l.id AND m.location_id=? " +
    "AND m.kind IN('transfer_in','bouquet_transfer_in'))) " +
    "AND (? IS NULL OR l.id IN (SELECT value FROM json_each(?))) ORDER BY l.id LIMIT 101"
  ).all(ctx.tenantId, after, search.trim().toLowerCase(), ctx.locationId, ctx.locationId, ids, ids);
  const page = rows.slice(0, 100), lots: Data[] = [];
  for (const row of page) {
    const newUnits = accountBalance(db, ctx, row.id, { kind: 'free', referenceId: null, wasAssembled: false });
    const usedUnits = accountBalance(db, ctx, row.id, { kind: 'free', referenceId: null, wasAssembled: true });
    const available = newUnits + usedUnits - heldQuantity(db, ctx, row.id);
    if (available <= 0) continue;
    lots.push({ id: row.id, version: row.version, name: row.name, unit: row.unit, receivedAt: row.received_at,
      available, freshLimit: Math.min(newUnits, available), assembledLimit: Math.min(usedUnits, available) });
  }
  return { lots, hasMore: rows.length > 100, nextAfter: rows.length > 100 ? page[page.length - 1]!.id : null };
}
export function transferList(db: Database, ctx: CommandContext, after=''): Data {
  readRight(db,ctx);if(after!==''&&!isUuid(after))return invalid();
  const rows=db.prepare<[string,string,string,string],{id:string}>(`SELECT id FROM stock_transfers WHERE tenant_id=? AND
    (source_location_id=? OR destination_location_id=?) AND id>? ORDER BY id LIMIT 101`).all(ctx.tenantId,ctx.locationId,ctx.locationId,after);
  return {transfers:rows.slice(0,100).map(r=>current(db,ctx,r.id)!),hasMore:rows.length>100};
}
export function transferDiscrepancyList(db: Database, ctx: CommandContext, after?: unknown): Data {
  const access = readRight(db, ctx);
  if (access.role !== 'admin') return forbidden();
  if (after !== undefined && !isUuid(after)) return invalid();
  const rows = db.prepare<[string, string, string], {
    id: string; version: number; source_location_id: string; destination_location_id: string;
    snapshot: string; closed_by_actor_id: string | null;
  }>(`
    SELECT t.id, e.version, t.source_location_id, t.destination_location_id, e.snapshot,
      (SELECT r.actor_id FROM stock_transfer_events r
       WHERE r.tenant_id=t.tenant_id AND r.transfer_id=t.id AND r.version<=e.version
         AND r.action='receive' AND json_extract(r.input,'$.finish')=1
       ORDER BY r.version LIMIT 1) AS closed_by_actor_id
    FROM stock_transfers t JOIN stock_transfer_events e
      ON e.tenant_id=t.tenant_id AND e.transfer_id=t.id AND e.version=(
        SELECT max(latest.version) FROM stock_transfer_events latest
        WHERE latest.tenant_id=t.tenant_id AND latest.transfer_id=t.id
      )
    WHERE t.tenant_id=? AND t.destination_location_id=? AND t.id>?
      AND json_extract(e.snapshot,'$.finished')=1
      AND EXISTS (SELECT 1 FROM json_each(e.snapshot,'$.lines') l
        WHERE json_extract(l.value,'$.outstandingUnits')>0
          AND json_extract(l.value,'$.resolution')!='unknown')
    ORDER BY t.id LIMIT 101`).all(ctx.tenantId, ctx.locationId, after ?? '');
  const page = rows.slice(0, 100);
  const resolutions = page.length ? db.prepare<[string, string],
    {transfer_id: string; line_id: string; actor_id: string}>(`
    WITH ranked AS (
      SELECT e.transfer_id, json_extract(l.value,'$.id') AS line_id, e.actor_id,
        row_number() OVER (
          PARTITION BY e.transfer_id, json_extract(l.value,'$.id') ORDER BY e.version DESC
        ) AS rank
      FROM json_each(?) p
      CROSS JOIN stock_transfer_events e
        ON e.tenant_id=? AND e.transfer_id=json_extract(p.value,'$.id')
        AND e.version<=json_extract(p.value,'$.version')
      CROSS JOIN json_each(e.input,'$.lines') l
      WHERE e.action='resolve'
    )
    SELECT transfer_id, line_id, actor_id FROM ranked WHERE rank=1
  `).all(JSON.stringify(page.map(({id,version}) => ({id,version}))), ctx.tenantId) : [];
  const resolverByLine = new Map(resolutions.map(row => [row.transfer_id+':'+row.line_id,row.actor_id]));
  const hasMore = rows.length > page.length;
  return {
    discrepancies: page.map(row => ({
      id: row.id, version: row.version,
      sourceLocationId: row.source_location_id, destinationLocationId: row.destination_location_id,
      closedByActorId: row.closed_by_actor_id,
      lines: (JSON.parse(row.snapshot) as Transfer).lines
        .filter(line => line.outstandingUnits > 0 && line.resolution !== 'unknown')
        .map(line => ({
          id: line.id, product: {name: line.product.name!, unit: line.product.unit!},
          units: line.units, goodUnits: line.goodUnits, defectUnits: line.defectUnits,
          outstandingUnits: line.outstandingUnits, resolution: line.resolution,
          resolvedByActorId: resolverByLine.get(row.id+':'+line.id) ?? null,
        })),
    })),
    canResolve: access.permissions.includes('stock.correct'),
    hasMore,
    nextAfter: hasMore ? page.at(-1)!.id : null,
  };
}
export function transferHistory(db: Database, ctx: CommandContext, id: string, after=0): Data {
  own(db,ctx,id);if(!Number.isSafeInteger(after)||after<0)return invalid();
  const rows=db.prepare<[string,string,string,number],{version:number;action:string;input:string;snapshot:string;actor_id:string;command_id:string;command_location_id:string;occurred_at:string}>(`
    SELECT e.version, CASE WHEN a.type=? THEN 'correct' ELSE e.action END AS action,
      e.input,e.snapshot,e.actor_id,e.command_id,e.command_location_id,e.occurred_at
    FROM stock_transfer_events e LEFT JOIN command_audit a
      ON a.tenant_id=e.tenant_id AND a.command_id=e.command_id AND a.object_id=e.transfer_id
      AND a.actor_id=e.actor_id AND a.location_id=e.command_location_id AND a.to_version=e.version
    WHERE e.tenant_id=? AND e.transfer_id=? AND e.version>? ORDER BY e.version LIMIT 101`).all(transferReceiptCorrectionType,ctx.tenantId,id,after);
  return {events:rows.slice(0,100).map(r=>({version:r.version,action:r.action,input:JSON.parse(r.input) as Data,snapshot:JSON.parse(r.snapshot) as Data,
    actorId:r.actor_id,commandId:r.command_id,commandLocationId:r.command_location_id,occurredAt:r.occurred_at})),hasMore:rows.length>100};
}
function lotVersion(db: Database, ctx: CommandContext, id: string): number {
  const lot=db.prepare<[string,string],{version:number}>('SELECT version FROM stock_lots WHERE tenant_id=? AND id=?').get(ctx.tenantId,id);
  if(!lot)return forbidden();return lot.version;
}
function bump(db: Database, ctx: CommandContext, versions: Map<string,number>): void {
  for(const [id,version]of versions){
    if(version>=Number.MAX_SAFE_INTEGER || db.prepare('UPDATE stock_lots SET version=version+1 WHERE tenant_id=? AND id=? AND version=?').run(ctx.tenantId,id,version).changes!==1)return invalid();
  }
}
function reason(db: Database, ctx: CommandContext, reference: Data, input: Data, correction=false): Data {
  const policy=receiptPolicy(db,ctx);
  if(!policy || policy.reference.documentId!==reference.documentId || policy.reference.version!==reference.version)return invalid();
  const selected=(correction?policy.corrections:policy.reasons).find(r=>r.code===input.code);
  if(!selected || (selected.requiresComment&&!(input.comment as string).trim()))return invalid();
  return {...selected,comment:(input.comment as string).trim()};
}
function state(value: Transfer): void {
  const outstanding=value.lines.some(l=>l.outstandingUnits>0);
  value.state=!outstanding ? (value.lines.some(l=>l.returnedUnits+l.lostUnits>0)?'resolved':'received') :
    !value.finished?'in_transit':value.lines.some(l=>l.outstandingUnits>0&&l.resolution==='unknown')?'discrepancy_unresolved':'discrepancy_open';
}
function event(db: Database, ctx: CommandContext, command: Command, value: Transfer, input: Data,
  action = command.type.split('.').at(-1)): void {
  state(value);
  db.prepare(`INSERT INTO stock_transfer_events(tenant_id,transfer_id,version,action,input,snapshot,actor_id,command_id,command_location_id)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,command.objectId,command.expectedVersion+1,action,JSON.stringify(input),JSON.stringify(value),ctx.actorId,command.commandId,ctx.locationId);
}
function dispatch(db: Database, ctx: CommandContext, cmd: Command, previous: Snapshot | null): void {
  if(previous||cmd.expectedVersion!==0)return invalid();
  const p=cmd.payload,versions=new Map<string,number>();route(db,ctx,p.destinationLocationId as string);
  const lines=(p.lines as Data[]).map(input=>{
    const lot=readLot(db,ctx,input.lotId as string);
    if(lot.version!==input.lotVersion)return invalid();
    versions.set(input.lotId as string,lot.version);
    const product=readProduct(db,ctx,lot.data.productId as string).data;
    return {id:input.id as string,lotId:input.lotId as string,lotVersion:lot.version+1,units:input.units as number,wasAssembled:input.wasAssembled as boolean,
      product:{id:product.id!,name:product.name!,unit:product.unit!},receivedAt:lot.data.receivedAt as string,retailPriceMinor:lot.data.retailPriceMinor as string,
      goodUnits:0,defectUnits:0,returnedUnits:0,lostUnits:0,outstandingUnits:input.units as number,resolution:'unreviewed' as const};
  });
  db.prepare('INSERT INTO stock_transfers(tenant_id,id,source_location_id,destination_location_id,actor_id,command_id) VALUES(?,?,?,?,?,?)')
    .run(ctx.tenantId,cmd.objectId,ctx.locationId,p.destinationLocationId,ctx.actorId,cmd.commandId);
  bump(db,ctx,versions);
  for(const [index,line]of lines.entries()){
    db.prepare('INSERT INTO stock_transfer_lines(tenant_id,transfer_id,id,lot_id,units,was_assembled,product_snapshot) VALUES(?,?,?,?,?,?,?)')
      .run(ctx.tenantId,cmd.objectId,line.id,line.lotId,line.units,Number(line.wasAssembled),JSON.stringify(line.product));
    appendStockMovement(db,ctx,line.lotId,cmd.commandId,line.lotVersion,'dispatch',{units:line.units},
      {kind:'free',referenceId:null,wasAssembled:line.wasAssembled},{kind:'transit',referenceId:cmd.objectId,wasAssembled:line.wasAssembled},p.comment as string,index,
      {id:cmd.objectId,lineId:line.id,stockLocationId:ctx.locationId});
  }
  event(db,ctx,cmd,{id:cmd.objectId,sourceLocationId:ctx.locationId,destinationLocationId:p.destinationLocationId as string,state:'in_transit',finished:false,lines,comment:p.comment as string},p);
}
function appendReceivedUnits(db: Database, ctx: CommandContext, cmd: Command, value: Transfer, line: Line,
  units: number, why: string, index: number): void {
  const link = { id: cmd.objectId, lineId: line.id };
  appendStockMovement(db,ctx,line.lotId,cmd.commandId,line.lotVersion,'transfer_out',{units},
    {kind:'transit',referenceId:cmd.objectId,wasAssembled:line.wasAssembled},null,why,index,{...link,stockLocationId:value.sourceLocationId});
  appendStockMovement(db,ctx,line.lotId,cmd.commandId,line.lotVersion,'transfer_in',{units},null,
    {kind:'free',referenceId:null,wasAssembled:line.wasAssembled},why,index+1,{...link,stockLocationId:value.destinationLocationId});
}
function appendReversedUnits(db: Database, ctx: CommandContext, cmd: Command, value: Transfer, line: Line,
  units: number, why: string): void {
  const link = { id: cmd.objectId, lineId: line.id };
  appendStockMovement(db,ctx,line.lotId,cmd.commandId,line.lotVersion,'transfer_receipt_reversal',{units},
    {kind:'free',referenceId:null,wasAssembled:line.wasAssembled},null,why,0,{...link,stockLocationId:value.destinationLocationId});
  appendStockMovement(db,ctx,line.lotId,cmd.commandId,line.lotVersion,'transfer_receipt_reversal',{units},null,
    {kind:'transit',referenceId:cmd.objectId,wasAssembled:line.wasAssembled},why,1,{...link,stockLocationId:value.sourceLocationId});
}
function receiveOrResolve(db: Database, ctx: CommandContext, cmd: Command, previous: Snapshot | null): void {
  if(!previous)return invalid();
  const value=JSON.parse(JSON.stringify(previous.data)) as Transfer,p=cmd.payload,receive=cmd.type==='stock.transfer.receive';
  const versions=new Map<string,number>(),inputs:Data[]=[],effects:{line:Line;good:number;defect:number;returned:number;lost:number;reason:Data|null}[]=[];
  for(const input of p.lines as Data[]){
    const line=value.lines.find(l=>l.id===input.id);if(!line)return invalid();
    const version=lotVersion(db,ctx,line.lotId);if(version!==input.lotVersion)return invalid();
    const good=receive?input.goodUnits as number:0,defect=receive?input.defectUnits as number:0;
    const returned=!receive&&input.outcome==='at_source'?input.units as number:0,lost=!receive&&input.outcome==='lost'?input.units as number:0;
    const total=receive?good+defect:input.units as number;if(total>line.outstandingUnits)return invalid();
    let chosen:Data|null=null;
    if(defect||lost||returned)chosen=reason(db,ctx,p.policy as Data,(receive?input.defectReason:input.reason) as Data,returned>0);
    if(!receive){
      if(!value.finished||line.outstandingUnits===0)return invalid();
      if(!returned&&!lost&&total!==line.outstandingUnits)return invalid();
      line.resolution=input.outcome==='unknown'?'unknown':input.outcome==='later'?'later':'unreviewed';
    }
    line.goodUnits+=good;line.defectUnits+=defect;line.returnedUnits+=returned;line.lostUnits+=lost;line.outstandingUnits-=good+defect+returned+lost;
    if(good+defect+returned+lost>0){versions.set(line.lotId,version);line.lotVersion=version+1;}
    inputs.push({...input,...(receive?{defectReason:chosen}:{reason:chosen})});effects.push({line,good,defect,returned,lost,reason:chosen});
  }
  if(receive){if(p.finish===true && value.finished && effects.length===0)return invalid();value.finished=value.finished||p.finish===true;}
  bump(db,ctx,versions);
  for(const [index,effect]of effects.entries()){
    const {line,good,defect,returned,lost}=effect,transit:Account={kind:'transit',referenceId:cmd.objectId,wasAssembled:line.wasAssembled},free:Account={kind:'free',referenceId:null,wasAssembled:line.wasAssembled};
    const source={id:cmd.objectId,lineId:line.id,stockLocationId:value.sourceLocationId},why=effect.reason?JSON.stringify(effect.reason):p.comment as string;
    if(good)appendReceivedUnits(db,ctx,cmd,value,line,good,why,index*4);
    if(defect+lost)appendStockMovement(db,ctx,line.lotId,cmd.commandId,line.lotVersion,'transfer_loss',{units:defect+lost},transit,null,why,index*4+2,source);
    if(returned)appendStockMovement(db,ctx,line.lotId,cmd.commandId,line.lotVersion,'transfer_return',{units:returned},transit,free,why,index*4+3,source);
  }
  value.comment=p.comment as string;event(db,ctx,cmd,value,{...p,lines:inputs});
}
function correctReceipt(db: Database, ctx: CommandContext, cmd: Command, previous: Snapshot | null): void {
  if (!previous) return invalid();
  const value = JSON.parse(JSON.stringify(previous.data)) as Transfer, p = cmd.payload;
  const line = value.lines.find(item => item.id === p.lineId);
  if (!line || !value.finished) return invalid();
  const original = db.prepare<[string,string,number,string],{good: number}>(`
    SELECT json_extract(l.value,'$.goodUnits') AS good
    FROM stock_transfer_events e CROSS JOIN json_each(e.input,'$.lines') l
    WHERE e.tenant_id=? AND e.transfer_id=? AND e.version=? AND e.action='receive'
      AND json_extract(e.input,'$.finish')=1 AND json_extract(l.value,'$.id')=?
      AND NOT EXISTS(SELECT 1 FROM stock_transfer_events prior
        WHERE prior.tenant_id=e.tenant_id AND prior.transfer_id=e.transfer_id AND prior.version<e.version
          AND json_extract(prior.snapshot,'$.finished')=1)`).get(ctx.tenantId,cmd.objectId,previous.version,line.id);
  if (!original) return invalid();
  const version = lotVersion(db,ctx,line.lotId), goodUnits = p.goodUnits as number, delta = goodUnits - original.good;
  // ponytail: the original lot revision excludes later allocations, write-offs and transfers.
  // Compensating a receipt after dependent activity requires tracing those effects first.
  if (version !== p.lotVersion || version !== line.lotVersion || version >= Number.MAX_SAFE_INTEGER ||
    delta === 0 || delta > line.outstandingUnits) return invalid();
  const chosen = reason(db,ctx,p.policy as Data,p.correctionReason as Data,true);
  line.lotVersion = version + 1;
  line.goodUnits += delta;
  line.outstandingUnits -= delta;
  // Reversal triggers compare the current lot revision with the original receipt before the bump.
  if(delta<0)appendReversedUnits(db,ctx,cmd,value,line,-delta,JSON.stringify(chosen));
  bump(db,ctx,new Map([[line.lotId,version]]));
  if(delta>0)appendReceivedUnits(db,ctx,cmd,value,line,delta,JSON.stringify(chosen),0);
  // The ledger's existing receive direction validates the two stock legs. The command
  // and history projection retain the correction as its own immutable action.
  event(db,ctx,cmd,value,{...p,receiptVersion:previous.version,previousGoodUnits:original.good,correctionReason:chosen},'receive');
}
function definition(type:string):CommandDefinition{
  return Object.freeze({type,validate:p=>validTransfer(type,p),
    authorize(db,ctx,cmd){
      if(type==='stock.transfer.dispatch'){
        dispatchRights(db,ctx);route(db,ctx,cmd.payload.destinationLocationId as string);
        const h=header(db,ctx,cmd.objectId);if(h&&h.source_location_id!==ctx.locationId)return forbidden();
      }else{
        const h=own(db,ctx,cmd.objectId);if(h.destination_location_id!==ctx.locationId)return forbidden();
        if(type==='stock.transfer.receive'){
          requirePermissions(db,ctx,['stock.intake']);if((cmd.payload.lines as Data[]).some(l=>(l.defectUnits as number)>0))requirePermissions(db,ctx,['stock.writeoff']);
        }else{
          if(requirePermissions(db,ctx,['stock.correct']).role!=='admin')return forbidden();
          if(type==='stock.transfer.resolve' && (cmd.payload.lines as Data[]).some(l=>l.outcome==='lost'))requirePermissions(db,ctx,['stock.writeoff']);
        }
      }
      return true;
    },read:(db,ctx,cmd)=>current(db,ctx,cmd.objectId),
    apply(db,ctx,cmd,previous){
      if(type==='stock.transfer.dispatch')dispatch(db,ctx,cmd,previous);
      else if(type===transferReceiptCorrectionType)correctReceipt(db,ctx,cmd,previous);
      else receiveOrResolve(db,ctx,cmd,previous);
    },
    project(db,ctx,cmd,data){own(db,ctx,cmd.objectId);return data;},
    auditReason:p=>{
      if(type!==transferReceiptCorrectionType)return p.comment as string;
      const selected=p.correctionReason as {comment:string;code:string};
      return selected.comment.trim() || selected.code;
    }});
}
export const transferCommands:Readonly<Record<string,CommandDefinition>>=Object.freeze(Object.fromEntries(
  ['stock.transfer.dispatch','stock.transfer.receive','stock.transfer.resolve',transferReceiptCorrectionType].map(type=>[type,definition(type)])));
