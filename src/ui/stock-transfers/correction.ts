import { isUuid, MAX_QUANTITY, record } from '../../stock/schema.js';
import type { Command } from '../../platform/commands.js';
import { readIncomingTransfer } from './receive.js';
import type { IncomingTransfer } from './receive.js';

type Reason = Readonly<{code:string;label:string;requiresComment:boolean}>;
export type Correction = Readonly<{transfer:IncomingTransfer;lineId:string;original:number;policy:{documentId:string;version:number};reasons:readonly Reason[]; before:Readonly<Record<string,{lotVersion:number;resolution:string}>>}>;
export function correctionInput(raw:unknown,history:unknown,options:unknown,id:string,location:string,lineId:string):Correction|null {
 const transfer=readIncomingTransfer(raw,id,location);
 if(!transfer||!transfer.finished||transfer.version<2||!record(raw)||!record(raw.data)||!Array.isArray(raw.data.lines)||!record(history)||history.hasMore!==false||!Array.isArray(history.events)||history.events.length!==2||!record(options)||options.canResolve!==true||!record(options.policy)||!isUuid(options.policy.documentId)||!Number.isSafeInteger(options.policy.version)||(Number(options.policy.version)<1||Number(options.policy.version)>=Number.MAX_SAFE_INTEGER)||!Array.isArray(options.recordCorrection)||options.recordCorrection.length>100)return null;
 const [prior,close]=history.events;
 if(!record(prior)||prior.version!==transfer.version-1||!record(prior.snapshot)||prior.snapshot.id!==id||prior.snapshot.finished!==false||!record(close)||close.version!==transfer.version||close.action!=='receive'||close.commandLocationId!==location||!record(close.input)||close.input.finish!==true||!Array.isArray(close.input.lines)||!record(close.snapshot)||close.snapshot.id!==id||close.snapshot.destinationLocationId!==location||close.snapshot.sourceLocationId!==transfer.sourceLocationId||close.snapshot.finished!==true||!Array.isArray(close.snapshot.lines))return null;
 const closing=close.input.lines.filter((row:unknown)=>record(row)&&row.id===lineId);
 const line=transfer.progress.find(row=>row.id===lineId),rawLine=raw.data.lines.find((row:unknown)=>record(row)&&row.id===lineId);
 if(closing.length!==1||!record(closing[0])||!Number.isSafeInteger(closing[0].goodUnits)||Number(closing[0].goodUnits)<0||!line||!record(rawLine)||rawLine.lotVersion!==line.lotVersion)return null;
 const original=Number(closing[0].goodUnits),historical=close.snapshot.lines.filter((row:unknown)=>record(row)&&row.id===lineId);
 if(original>line.goodUnits||original+line.outstanding>MAX_QUANTITY||historical.length!==1||!record(historical[0])||historical[0].goodUnits!==line.goodUnits||historical[0].outstandingUnits!==line.outstanding||historical[0].lotId!==line.lotId)return null;
 const before:Record<string,{lotVersion:number;resolution:string}>=Object.create(null) as Record<string,{lotVersion:number;resolution:string}>;
 for(const row of raw.data.lines){if(!record(row)||!isUuid(row.id)||before[row.id]||!Number.isSafeInteger(row.lotVersion)||Number(row.lotVersion)<1||!['unreviewed','unknown','later'].includes(row.resolution as string))return null;before[row.id]={lotVersion:Number(row.lotVersion),resolution:row.resolution as string};}
 const reasons:Reason[]=[];const seen=new Set<string>();
 for(const item of options.recordCorrection){if(!record(item)||typeof item.code!=='string'||!/^[a-z][a-z0-9-]{0,47}$/.test(item.code)||seen.has(item.code)||typeof item.label!=='string'||!item.label.trim()||typeof item.requiresComment!=='boolean')return null;seen.add(item.code);reasons.push({code:item.code,label:item.label,requiresComment:item.requiresComment});}
 if(!reasons.length)return null;
 return {transfer,lineId,original,policy:{documentId:options.policy.documentId,version:Number(options.policy.version)},reasons,before};
}
export function correctionCommand(input:Correction,units:string,reasonCode:string,comment:string,commandId:string):Command|null {
 if(!/^(0|[1-9][0-9]*)$/.test(units)||!isUuid(commandId)||typeof comment!=='string')return null;
 const value=Number(units),line=input.transfer.progress.find(row=>row.id===input.lineId),reason=input.reasons.find(row=>row.code===reasonCode);
 if(!line||!reason||!Number.isSafeInteger(value)||value===input.original||value-input.original>line.outstanding)return null;
 const visibleComment=reason.requiresComment?comment:'';
 if(visibleComment.length>1000||/[\u0000-\u001f\u007f]/.test(visibleComment)||(reason.requiresComment&&!visibleComment.trim()))return null;
 return {schemaVersion:1,type:'stock.transfer.correct',commandId,objectId:input.transfer.id,expectedVersion:input.transfer.version,payload:{lineId:input.lineId,lotVersion:line.lotVersion,goodUnits:value,correctionReason:{code:reason.code,comment:visibleComment},policy:input.policy}};
}
export function matchesCorrection(data:Record<string,unknown>,input:Correction,command:Command):boolean {
 if(data.id!==input.transfer.id||data.sourceLocationId!==input.transfer.sourceLocationId||data.finished!==true||!Array.isArray(data.lines)||data.lines.length!==input.transfer.progress.length)return false;
 const lines=new Map(data.lines.filter(record).map(line=>[line.id,line]));const delta=Number(command.payload.goodUnits)-input.original;
 return lines.size===input.transfer.progress.length&&input.transfer.progress.every(old=>{const row=lines.get(old.id),change=old.id===input.lineId?delta:0;return row?.lotId===old.lotId&&row.units===old.units&&row.goodUnits===old.goodUnits+change&&row.defectUnits===old.defectUnits&&row.returnedUnits===old.returnedUnits&&row.lostUnits===old.lostUnits&&row.outstandingUnits===old.outstanding-change&&row.lotVersion===input.before[old.id]!.lotVersion+(change?1:0)&&row.resolution===input.before[old.id]!.resolution;});
}
