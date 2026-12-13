import type {ShellContext} from '../shell/workspace.js';
import {uuid} from '../../stock/requests/schema.js';
import {StockSourceLinkReads,StockSourceLinkProposalError} from './source-links.js';
import type {SourceLinkSnapshot,SourceLinksPage} from './source-links.js';
import {StockRequestReadError} from './reader.js';

type Lease=Readonly<object>;
export type VerifiedSourceLinkScope=Readonly<{context:ShellContext;revision:number}>;
type Phase='inactive'|'closed'|'loading'|'ready'|'error'|'not_found'|'denied'|'disposed';
export type StockSourceLinkState=Readonly<{phase:Phase;linkId:string|null;sourceLocationId:string|null;
 snapshot:SourceLinkSnapshot|null;error:StockRequestReadError['code']|null;
 discovery:Readonly<{phase:'loading'|'ready'|'error';page:SourceLinksPage|null;afterId:string;error:StockRequestReadError['code']|null}>|null}>;
type Pending={controller:AbortController;turn:number};
const blank=(phase:Phase):StockSourceLinkState=>Object.freeze({phase,linkId:null,sourceLocationId:null,snapshot:null,error:null,discovery:null});
const hidden=blank('inactive');
function point(value:unknown):value is string{
 if(typeof value!=='string'||!value.trim()||value.length>128||value==='.'||value==='..')return false;
 try{encodeURIComponent(value);return true}catch{return false}
}
function scope(input:ShellContext){
 const c=structuredClone(input),l=c?.location,a=c?.access,text=(v:unknown,max=256)=>typeof v==='string'&&!!v.trim()&&v.length<=max;
 if(!text(c?.tenantId)||!uuid(c?.actorId)||!l||!point(l.id)||!['store','warehouse'].includes(l.kind)||!a||
  !text(a.assignmentId)||!Number.isSafeInteger(a.version)||a.version<1||!Array.isArray(a.permissions)||
  a.permissions.length>128||!a.permissions.every(v=>text(v,80)))throw new StockSourceLinkProposalError();
 const permissions=[...new Set(a.permissions)].sort();
 return Object.freeze({locationId:l.id,key:JSON.stringify([c.tenantId,c.actorId,l.id,l.kind,a.assignmentId,a.version,permissions]),
  canRead:['section.stock','stock.read','stock.sources.manage'].every(r=>permissions.includes(r))});
}

// Read-only owner. Only a verified lifecycle caller may supply context/revision.
// Client scope is not authorization: the unchanged server checks BOTH directed-link ends.
export class StockSourceLinkSession{
 readonly actions;
 #scope:ReturnType<typeof scope>;
 #reads:StockSourceLinkReads;
 #active=false;
 #revision:number|null=null;
 #lease:Lease|null=null;
 #terminal:'denied'|'disposed'|null=null;
 #state=hidden;
 #pending:Pending|null=null;
 #turn=0;
 #readingScope=false;
 #listeners=new Set<()=>void>();
 constructor(context:ShellContext,private readonly denied:()=>void,private readonly verified:()=>VerifiedSourceLinkScope|null,
  fetcher:typeof fetch=(path,init)=>globalThis.fetch(path,init)){
  this.#scope=scope(context);this.#reads=new StockSourceLinkReads(this.#scope.locationId,fetcher);
  const owner=this;this.actions=Object.freeze({get snapshot(){return owner.snapshot},get lease(){return owner.lease},subscribe:this.subscribe,
   open:(id:string,source:string,lease:Lease|null)=>this.open(id,source,lease),openSource:(source:string,lease:Lease|null)=>this.openSource(source,lease),
   discover:(lease:Lease|null,afterId='')=>this.discover(lease,afterId),
   retry:(lease:Lease|null)=>this.retry(lease),close:(lease:Lease|null)=>this.close(lease)});
 }
 #sync():Readonly<{key:string;revision:number}>|null{
  if(this.#terminal||this.#readingScope)return null;
  const turn=this.#turn;let current:Readonly<{key:string;revision:number}>|null=null;this.#readingScope=true;
  try{const value=this.verified(),revision=value?.revision;
   if(value&&Number.isSafeInteger(revision)&&revision!==undefined&&revision>=0)current={key:scope(value.context).key,revision};
  }catch{/* Unverified context fails closed, never grants access. */}finally{this.#readingScope=false}
  if(this.#terminal||this.#turn!==turn)return null;
  if(current&&current.key!==this.#scope.key){this.dispose();return null}
  if(this.#active&&(!current||this.#revision!==current.revision)){this.suspend();if(this.#turn!==turn+1)return null}
  return current;
 }
 #allowed(lease:Lease|null):boolean{return !!this.#sync()&&!!lease&&lease===this.#lease&&this.#active&&!this.#terminal&&this.#scope.canRead}
 get lease():Lease|null{return this.#sync()&&this.#active?this.#lease:null}
 get snapshot():StockSourceLinkState{
  if(this.#terminal)return this.#state;const current=this.#sync();return this.#terminal?this.#state:current&&this.#active?this.#state:hidden;
 }
 subscribe=(listener:()=>void)=>{if(this.#terminal==='disposed')return()=>{};this.#listeners.add(listener);return()=>{this.#listeners.delete(listener)}};
 #notify(turn:number):void{for(const listener of this.#listeners){if(this.#turn!==turn)break;listener()}}
 activate():void{
  const current=this.#sync();if(!current||this.#terminal||this.#active)return;
  const turn=this.#turn,again=this.#sync();if(!again||this.#turn!==turn||again.key!==current.key||again.revision!==current.revision)return;
  if(!this.#scope.canRead){try{this.#erase('denied')}finally{this.denied()}return}
  this.#active=true;this.#revision=current.revision;this.#lease=Object.freeze({});this.#state=blank('closed');this.#notify(++this.#turn);
 }
 #erase(phase:'inactive'|'closed'|'denied'|'disposed'):void{
  const pending=this.#pending,turn=++this.#turn;this.#pending=null;this.#state=blank(phase);
  if(phase!=='closed'){this.#active=false;this.#revision=null;this.#lease=null}
  if(phase==='denied'||phase==='disposed')this.#terminal=phase;
  // Data/request/lease clearing precedes synchronous abort or observer callbacks.
  pending?.controller.abort();if(this.#turn===turn)this.#notify(turn);
 }
 suspend():void{if(this.#active&&!this.#terminal)this.#erase('inactive')}
 dispose():void{if(this.#terminal==='disposed')return;try{this.#erase('disposed')}finally{this.#listeners.clear()}}
 close(lease:Lease|null):void{if(this.#allowed(lease))this.#erase('closed')}
 #live(pending:Pending,lease:Lease|null):boolean{return this.#pending===pending&&this.#allowed(lease)&&this.#pending===pending&&this.#turn===pending.turn}
 async discover(lease:Lease|null,afterId=''):Promise<void>{
  if(!this.#allowed(lease)||this.#pending||(afterId!==''&&!uuid(afterId)))return;
  const before=this.#state,pending:Pending={controller:new AbortController(),turn:++this.#turn};
  this.#pending=pending;this.#state=Object.freeze({...blank('closed'),discovery:Object.freeze({phase:'loading',page:null,afterId,error:null})});
  try{this.#notify(pending.turn)}catch(error){
   if(this.#live(pending,lease)){this.#pending=null;this.#state=before;this.#turn++;pending.controller.abort()}
   throw error;
  }
  if(!this.#live(pending,lease))return;
  let discovery:StockSourceLinkState['discovery'];
  try{const page=await this.#reads.list(afterId,pending.controller.signal);discovery=Object.freeze({phase:'ready',page,afterId,error:null})}
  catch(error){
   if(!this.#live(pending,lease))return;
   if(error instanceof StockRequestReadError&&error.code==='denied'){try{this.#erase('denied')}finally{this.denied()}return}
   discovery=Object.freeze({phase:'error',page:null,afterId,error:error instanceof StockRequestReadError?error.code:'unavailable'});
  }
  if(!this.#live(pending,lease))return;this.#pending=null;this.#state=Object.freeze({...blank('closed'),discovery});this.#notify(++this.#turn);
 }
 async retry(lease:Lease|null):Promise<void>{
  if(!this.#allowed(lease)||!['error','not_found'].includes(this.#state.phase)||!this.#state.sourceLocationId)return;
  if(this.#state.linkId)await this.open(this.#state.linkId,this.#state.sourceLocationId,lease);
  else await this.openSource(this.#state.sourceLocationId,lease);
 }
 async open(id:string,source:string,lease:Lease|null):Promise<void>{
  await this.#open(id,source,lease,false);
 }
 async openSource(source:string,lease:Lease|null):Promise<void>{await this.#open(null,source,lease,true)}
 async #open(id:string|null,source:string,lease:Lease|null,bySource:boolean):Promise<void>{
  if(!this.#allowed(lease)||this.#pending||(!bySource&&!uuid(id))||!point(source)||source===this.#scope.locationId)return;
  const before=this.#state,pending:Pending={controller:new AbortController(),turn:++this.#turn};
  this.#pending=pending;this.#state=Object.freeze({...blank('loading'),linkId:id,sourceLocationId:source,discovery:before.discovery});
  try{this.#notify(pending.turn)}catch(error){
   if(this.#live(pending,lease)){this.#pending=null;this.#state=before;this.#turn++;pending.controller.abort()}
   throw error; // Observer exception before GET is not a network failure.
  }
  if(!this.#live(pending,lease))return;
  let next:StockSourceLinkState;
  try{const snapshot=bySource?await this.#reads.getBySource(source,pending.controller.signal):await this.#reads.get(id!,source,pending.controller.signal);
   next={...blank('ready'),linkId:snapshot.data.id,sourceLocationId:source,snapshot,discovery:before.discovery}}
  catch(error){
   if(!this.#live(pending,lease))return;
   if(error instanceof StockRequestReadError&&error.code==='denied'){try{this.#erase('denied')}finally{this.denied()}return}
   const code=error instanceof StockRequestReadError?error.code:'unavailable';
   next={...blank(code==='not_found'?'not_found':'error'),linkId:id,sourceLocationId:source,error:code,discovery:before.discovery};
  }
  if(!this.#live(pending,lease))return;this.#pending=null;this.#state=Object.freeze(next);this.#notify(++this.#turn);
 }
}
