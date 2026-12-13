import type {Command} from '../../platform/commands.js';
import {isUuid,record} from '../../stock/schema.js';
import {freeze} from './client.js';

export type ReceiptPhoto=Readonly<{id:string;targetId:string;recordedState:'pending'|'ready'|'linked'|'expired';version:number}>;
export type PhotoStatus=ReceiptPhoto & Readonly<{availability:'pending'|'available'|'expired'|'unavailable';expiresAt:number|null;width:number|null;height:number|null;bytes:number}>;
export type PhotoIntent=Readonly<{command:Command;body:string}>;
const invalid=():never=>{throw Error('invalid_response');};
const number=(v:unknown,min:number,max=Number.MAX_SAFE_INTEGER):v is number=>Number.isSafeInteger(v)&&(v as number)>=min&&(v as number)<=max;
export function readPhoto(value:unknown,targetId:string):ReceiptPhoto {
  if(!record(value)||!isUuid(value.id)||value.targetId!==targetId||!['pending','ready','linked','expired'].includes(value.recordedState as string)||!number(value.version,1))return invalid();
  const state=value.recordedState as ReceiptPhoto['recordedState'];
  if(!({pending:[1],ready:[2],linked:[3],expired:[2,3]})[state].includes(value.version))return invalid();
  return freeze({id:value.id,targetId,recordedState:state,version:value.version});
}
export function readPhotos(value:unknown,targetId:string,after='') {
  if(!record(value)||!Array.isArray(value.photos)||value.photos.length>100||typeof value.hasMore!=='boolean')return invalid();
  let previous=after;
  const photos=value.photos.map(v=>{const p=readPhoto(v,targetId);if(p.id<=previous)return invalid();previous=p.id;return p;});
  if(value.hasMore&&!photos.length)return invalid();return freeze({photos,hasMore:value.hasMore});
}
export function readPhotoStatus(value:unknown,expected:ReceiptPhoto):PhotoStatus {
  if(!record(value)||value.id!==expected.id||value.targetKind!=='stock-receipt')return invalid();
  const p=readPhoto({...value,recordedState:value.state},expected.targetId),available=value.availability;
  const allowed=p.recordedState==='pending'?['pending','expired']:p.recordedState==='linked'?['available','unavailable']:p.recordedState==='expired'?['expired']:['available','unavailable','expired'];
  if(!allowed.includes(available as string)||!(value.width===null||number(value.width,1,12000))||!(value.height===null||number(value.height,1,12000))||
    (value.width===null)!==(value.height===null)||!number(value.bytes,0,10*1024*1024)||typeof value.width==='number'&&typeof value.height==='number'&&value.width*value.height>24000000||
    ['pending','expired'].includes(p.recordedState)&&(value.width!==null||value.bytes!==0)||available==='available'&&(value.width===null||value.bytes<12)||
    !(p.recordedState==='linked'?value.expiresAt===null:number(value.expiresAt,0)))return invalid();
  return freeze({...p,availability:available as PhotoStatus['availability'],expiresAt:value.expiresAt as number|null,width:value.width as number|null,height:value.height as number|null,bytes:value.bytes});
}
export function photoIntent(type:'media.prepare'|'media.link',id:string,targetId:string,source?:{bytes:number;hash:string}):PhotoIntent {
  if(!isUuid(id)||!isUuid(targetId)||type==='media.prepare'&&(!source||!number(source.bytes,12,10*1024*1024)||!/^[a-f0-9]{64}$/.test(source.hash)))return invalid();
  const command:Command={schemaVersion:1,commandId:crypto.randomUUID(),objectId:id,type,expectedVersion:type==='media.prepare'?0:2,
    payload:type==='media.prepare'?{targetKind:'stock-receipt',targetId,sourceBytes:source!.bytes,sourceHash:source!.hash}:{}};
  return freeze({command,body:JSON.stringify(command)});
}
export async function boundedBytes(response:Response,signal:AbortSignal,maximum:number):Promise<Uint8Array<ArrayBuffer>> {
  const length=response.headers.get('content-length');
  if(response.redirected||!response.body||length!==null&&(!/^\d+$/.test(length)||Number(length)>maximum)){void response.body?.cancel().catch(()=>{});return invalid();}
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
  try {for(;;){const {done,value}=await reader.read();signal.throwIfAborted();if(done)break;size+=value.byteLength;if(size>maximum)return invalid();chunks.push(value.slice());}
    if(length!==null&&Number(length)!==size)return invalid();const output=new Uint8Array(size);let offset=0;for(const c of chunks){output.set(c,offset);offset+=c.byteLength;}return output;
  }catch(error){void reader.cancel().catch(()=>{});throw error;}finally{reader.releaseLock();}
}
export async function photoJson(response:Response,signal:AbortSignal) {
  if(response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!=='application/json'){void response.body?.cancel().catch(()=>{});return invalid();}
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await boundedBytes(response,signal,16384))) as unknown;
}
