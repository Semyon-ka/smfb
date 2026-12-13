import type {Database} from 'better-sqlite3';
import {visibleIdentity} from '../../chat/identity/store.js';
import {exact} from '../../customers/schema.js';
import {CommandError} from '../../platform/commands.js';
import type {CommandContext,CommandDefinition,Snapshot} from '../../platform/commands.js';

type Seen = {sequence:number; revision:number};
const integer=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>0;
function validSeen(value:unknown):value is Seen[]{
  return Array.isArray(value)&&value.length>0&&value.length<=100&&value.every(v=>exact(v,['sequence','revision'])&&integer(v.sequence)&&integer(v.revision))&&
    new Set(value.map(v=>v.sequence)).size===value.length;
}
const scope=(ctx:CommandContext,id:string):[string,string,string,string]=>[ctx.tenantId,ctx.locationId,ctx.actorId,id];
function snapshot(db:Database,ctx:CommandContext,id:string):Snapshot|null{
  const row=db.prepare<[string,string,string,string],{version:number;seen:string}>(`SELECT version,seen FROM chat_read_events
    WHERE tenant_id=? AND location_id=? AND actor_id=? AND identity_id=? ORDER BY version DESC LIMIT 1`).get(...scope(ctx,id));
  if(!row)return null;
  const seen:unknown=JSON.parse(row.seen);if(!validSeen(seen))throw new CommandError('INTERNAL_ERROR');
  return {version:row.version,data:{identityId:id,seen}};
}

// Must run inside the caller's existing live-session transaction. Reading never creates facts.
export function readChatReadState(db:Database,ctx:CommandContext,id:string){
  visibleIdentity(db,ctx,id);
  const unread=`FROM chat_messages m WHERE m.identity_id=? AND m.state!='deleted' AND NOT EXISTS(
    SELECT 1 FROM chat_seen_messages s WHERE s.tenant_id=? AND s.location_id=? AND s.actor_id=? AND s.identity_id=m.identity_id
      AND s.first_sequence=m.first_sequence AND s.revision=m.revision)`;
  const args:[string,string,string,string]=[id,ctx.tenantId,ctx.locationId,ctx.actorId];
  const unreadCount=db.prepare<typeof args,{n:number}>(`SELECT count(*) n ${unread}`).get(...args)!.n;
  const first=db.prepare<typeof args,{position:number;sequence:number}>(`SELECT m.position,m.first_sequence sequence ${unread} ORDER BY m.position,m.first_sequence LIMIT 1`).get(...args);
  return {version:snapshot(db,ctx,id)?.version??0,unreadCount,firstUnread:first??null};
}

// objectId is the existing conversation; versions are PRIVATE to the live employee, never the
// identity-link version. Receipt payload is bounded historical observations, not current unread count.
export const chatSeenCommand:CommandDefinition=Object.freeze({
  type:'chat.read.seen',
  validate:payload=>exact(payload,['seen'])&&validSeen(payload.seen),
  authorize(db,ctx,command){visibleIdentity(db,ctx,command.objectId);return true;},
  read:(db,ctx,command)=>snapshot(db,ctx,command.objectId),
  apply(db,ctx,command){
    const seen=command.payload.seen as Seen[];
    const message=db.prepare<[string,number,number]>('SELECT 1 FROM chat_messages WHERE identity_id=? AND first_sequence=? AND revision=? AND state!=\'deleted\'');
    // This check is deliberately NOT in authorize: an exact historical replay after an edit or
    // deletion must remain the old receipt. Only a NEW command claims current observations.
    for(const item of seen)if(!message.get(command.objectId,item.sequence,item.revision))throw new CommandError('VALIDATION_ERROR');
    db.prepare('INSERT INTO chat_read_events VALUES(?,?,?,?,?,?,?)').run(...scope(ctx,command.objectId),command.expectedVersion+1,command.commandId,JSON.stringify(seen));
    const insert=db.prepare(`INSERT INTO chat_seen_messages SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS(
      SELECT 1 FROM chat_seen_messages WHERE tenant_id=? AND location_id=? AND actor_id=? AND identity_id=? AND first_sequence=? AND revision=?)`);
    for(const item of seen)insert.run(...scope(ctx,command.objectId),item.sequence,item.revision,command.commandId,...scope(ctx,command.objectId),item.sequence,item.revision);
  },
  project(db,ctx,command,data){
    visibleIdentity(db,ctx,command.objectId);
    if(!exact(data,['identityId','seen'])||data.identityId!==command.objectId||!validSeen(data.seen))throw new CommandError('INTERNAL_ERROR');
    return {identityId:command.objectId,seen:data.seen};
  },
});
