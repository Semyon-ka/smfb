import type {ShellContext} from '../shell/workspace.js';
import {uuid} from '../../stock/requests/schema.js';
import {StockRequestReadError} from './reader.js';
import {StockSourceLinkReads,StockSourceLinkCommands,prepareSourceLinkCommand,StockSourceLinkProposalError} from './source-links.js';
import type {SourceLinkSnapshot,PreparedSourceLinkCommand,SourceLinkCommandOutcome} from './source-links.js';

type Lease=Readonly<object>;
export type VerifiedSourceLinkCommandScope=Readonly<{context:ShellContext;revision:number}>;
type Phase='inactive'|'closed'|'loading'|'editing'|'confirming'|'saving'|'unknown'|'applied'|'conflict'|'rejected'|'error'|'not_found'|'denied'|'disposed';
export type StockSourceLinkCommandState=Readonly<{phase:Phase;linkId:string|null;sourceLocationId:string|null;
 base:SourceLinkSnapshot|null;proposal:PreparedSourceLinkCommand|null;current:SourceLinkSnapshot|null;
 issue:'validation'|'unavailable'|'unknown'|'VALIDATION_ERROR'|'NOT_FOUND'|'IDEMPOTENCY_MISMATCH'|null}>;
type Pending={controller:AbortController;invoked:boolean;previouslyUnknown:boolean;turn:number};
const blank=(phase:Phase):StockSourceLinkCommandState=>Object.freeze({phase,linkId:null,sourceLocationId:null,base:null,proposal:null,current:null,issue:null});
const hidden=blank('inactive');
function point(v:unknown):v is string{
 if(typeof v!=='string'||!v.trim()||v.length>128||v==='.'||v==='..')return false;
 try{encodeURIComponent(v);return true}catch{return false}
}
function scope(input:ShellContext){
 const c=structuredClone(input),l=c?.location,a=c?.access,text=(v:unknown,max=256)=>typeof v==='string'&&!!v.trim()&&v.length<=max;
 if(!text(c?.tenantId)||!uuid(c?.actorId)||!l||!point(l.id)||!['store','warehouse'].includes(l.kind)||!a||
  !text(a.assignmentId)||!Number.isSafeInteger(a.version)||a.version<1||!Array.isArray(a.permissions)||
  a.permissions.length>128||!a.permissions.every(v=>text(v,80)))throw new StockSourceLinkProposalError();
 const permissions=[...new Set(a.permissions)].sort();
 return Object.freeze({actorId:c.actorId,locationId:l.id,key:JSON.stringify([c.tenantId,c.actorId,l.id,l.kind,a.assignmentId,a.version,permissions]),
  canWrite:['section.stock','stock.read','stock.sources.manage'].every(r=>permissions.includes(r))});
}

// Memory-only owner for an EXISTING known-ID/source link. The verified Workspace owns
// activation; the unchanged server authorizes BOTH ends on every GET/POST/replay. No creation.
export class StockSourceLinkCommandSession{
 readonly actions;
 #scope:ReturnType<typeof scope>;
 #reads:StockSourceLinkReads;
 #commands:StockSourceLinkCommands;
 #active=false;
 #revision:number|null=null;
 #lease:Lease|null=null;
 #terminal:'denied'|'disposed'|null=null;
 #state=hidden;
 #recovery:StockSourceLinkCommandState|null=null;
 #pending:Pending|null=null;
 #turn=0;
 #readingScope=false;
 #listeners=new Set<()=>void>();
 constructor(context:ShellContext,private readonly denied:()=>void,private readonly verified:()=>VerifiedSourceLinkCommandScope|null,
  fetcher:typeof fetch=(path,init)=>globalThis.fetch(path,init)){
  this.#scope=scope(context);this.#reads=new StockSourceLinkReads(this.#scope.locationId,fetcher);this.#commands=new StockSourceLinkCommands(fetcher);
  const owner=this;this.actions=Object.freeze({get snapshot(){return owner.snapshot},get lease(){return owner.lease},subscribe:this.subscribe,
   open:(id:string,source:string,lease:Lease|null)=>this.open(id,source,lease),reload:(lease:Lease|null)=>this.reload(lease),
   prepare:(payload:unknown,lease:Lease|null)=>this.prepare(payload,lease),back:(lease:Lease|null)=>this.back(lease),
   close:(lease:Lease|null)=>this.close(lease),confirm:(lease:Lease|null)=>this.confirm(lease),retry:(lease:Lease|null)=>this.retry(lease)});
 }
 #sync():Readonly<{key:string;revision:number}>|null{
  if(this.#terminal||this.#readingScope)return null;
  const turn=this.#turn;let current:Readonly<{key:string;revision:number}>|null=null;this.#readingScope=true;
  try{const value=this.verified(),revision=value?.revision;
   if(value&&Number.isSafeInteger(revision)&&revision!==undefined&&revision>=0)current={key:scope(value.context).key,revision};
  }catch{/* An unverified scope is not a client grant. */}finally{this.#readingScope=false}
  if(this.#terminal||this.#turn!==turn)return null;
  if(current&&current.key!==this.#scope.key){this.dispose();return null}
  if(this.#active&&(!current||this.#revision!==current.revision)){this.suspend();if(this.#turn!==turn+1)return null}
  return current;
 }
 #allowed(lease:Lease|null):boolean{return !!this.#sync()&&!!lease&&lease===this.#lease&&this.#active&&!this.#terminal&&this.#scope.canWrite}
 get lease():Lease|null{return this.#sync()&&this.#active?this.#lease:null}
 get snapshot():StockSourceLinkCommandState{
  if(this.#terminal)return this.#state;const current=this.#sync();return this.#terminal?this.#state:current&&this.#active?this.#state:hidden;
 }
 subscribe=(listener:()=>void)=>{if(this.#terminal==='disposed')return()=>{};this.#listeners.add(listener);return()=>{this.#listeners.delete(listener)}};
 #notify(turn:number):void{for(const listener of this.#listeners){if(this.#turn!==turn)break;listener()}}
 #publish(state:StockSourceLinkCommandState):void{this.#state=Object.freeze(state);this.#notify(++this.#turn)}
 activate():void{
  const current=this.#sync();if(!current||this.#terminal||this.#active)return;
  const turn=this.#turn,again=this.#sync();if(!again||this.#turn!==turn||again.key!==current.key||again.revision!==current.revision)return;
  if(!this.#scope.canWrite){this.#deny();return}
  const state=this.#recovery??blank('closed');this.#recovery=null;
  this.#active=true;this.#revision=current.revision;this.#lease=Object.freeze({});this.#publish(state);
 }
 suspend():void{
  if(!this.#active||this.#terminal)return;
  const pending=this.#pending,turn=++this.#turn,uncertain=pending?.invoked||pending?.previouslyUnknown;
  this.#recovery=Object.freeze({...this.#state,...(this.#state.phase==='saving'?{phase:uncertain?'unknown' as const:'confirming' as const,issue:uncertain?'unknown' as const:null}:
   this.#state.phase==='loading'?{phase:'error' as const,issue:'unavailable' as const}:{})});
  this.#active=false;this.#revision=null;this.#lease=null;this.#pending=null;this.#state=hidden;
  pending?.controller.abort();if(this.#turn===turn)this.#notify(turn);
 }
 #erase(phase:'denied'|'disposed'):void{
  const pending=this.#pending,turn=++this.#turn;this.#terminal=phase;this.#active=false;this.#revision=null;this.#lease=null;
  this.#pending=null;this.#recovery=null;this.#state=blank(phase);pending?.controller.abort();if(this.#turn===turn)this.#notify(turn);
 }
 dispose():void{if(this.#terminal==='disposed')return;try{this.#erase('disposed')}finally{this.#listeners.clear()}}
 #deny():void{if(this.#terminal)return;try{this.#erase('denied')}finally{this.denied()}}
 #live(pending:Pending,lease:Lease|null):boolean{return this.#pending===pending&&this.#allowed(lease)&&this.#pending===pending&&this.#turn===pending.turn}
 #begin(state:StockSourceLinkCommandState,lease:Lease|null):Pending|null{
  const before=this.#state,pending:Pending={controller:new AbortController(),invoked:false,previouslyUnknown:before.phase==='unknown',turn:++this.#turn};
  this.#pending=pending;this.#state=Object.freeze(state);
  try{this.#notify(pending.turn)}catch(error){
   if(this.#live(pending,lease)){this.#pending=null;this.#state=before;this.#turn++;pending.controller.abort()}
   throw error; // Observer failure before invoking HTTP is not a network failure.
  }
  return this.#live(pending,lease)?pending:null;
 }
 async open(id:string,source:string,lease:Lease|null):Promise<void>{
  if(!this.#allowed(lease)||this.#state.phase!=='closed'||!uuid(id)||!point(source)||source===this.#scope.locationId)return;
  await this.#load(id,source,lease);
 }
 async reload(lease:Lease|null):Promise<void>{
  const s=this.#state;
  if(!this.#allowed(lease)||!s.linkId||!s.sourceLocationId||!['applied','conflict','rejected','error','not_found'].includes(s.phase))return;
  await this.#load(s.linkId,s.sourceLocationId,lease); // A receipt is historical, never the next edit base.
 }
 async #load(id:string,source:string,lease:Lease|null):Promise<void>{
  const pending=this.#begin({...blank('loading'),linkId:id,sourceLocationId:source},lease);if(!pending)return;
  let next:StockSourceLinkCommandState;
  try{const base=await this.#reads.get(id,source,pending.controller.signal);next={...blank('editing'),linkId:id,sourceLocationId:source,base}}
  catch(error){
   if(!this.#live(pending,lease))return;
   if(error instanceof StockRequestReadError&&error.code==='denied'){this.#deny();return}
   next={...blank(error instanceof StockRequestReadError&&error.code==='not_found'?'not_found':'error'),linkId:id,sourceLocationId:source,issue:'unavailable'};
  }
  if(!this.#live(pending,lease))return;this.#pending=null;this.#publish(next);
 }
 prepare(payload:unknown,lease:Lease|null):boolean{
  if(!this.#allowed(lease)||this.#state.phase!=='editing'||!this.#state.base)return false;
  const before=this.#state;let proposal:PreparedSourceLinkCommand;
  try{proposal=prepareSourceLinkCommand({actorId:this.#scope.actorId,locationId:this.#scope.locationId},payload,before.base)}
  catch{if(this.#allowed(lease)&&this.#state===before)this.#publish({...before,issue:'validation'});return false}
  if(!this.#allowed(lease)||this.#state!==before)return false;
  const next:StockSourceLinkCommandState={...before,phase:'confirming',proposal,issue:null};this.#publish(next);
  return this.#allowed(lease)&&this.#state===next;
 }
 back(lease:Lease|null):void{if(this.#allowed(lease)&&this.#state.phase==='confirming')this.#publish({...this.#state,phase:'editing',proposal:null,issue:null})}
 close(lease:Lease|null):boolean{
  if(!this.#allowed(lease)||!['closed','loading','editing','confirming','applied','conflict','rejected','error','not_found'].includes(this.#state.phase))return false;
  const pending=this.#pending,turn=++this.#turn;this.#pending=null;this.#state=blank('closed');pending?.controller.abort();
  if(this.#turn===turn)this.#notify(turn);return this.#allowed(lease)&&this.#state.phase==='closed';
 }
 async confirm(lease:Lease|null):Promise<void>{if(this.#allowed(lease)&&this.#state.phase==='confirming')await this.#send(lease)}
 async retry(lease:Lease|null):Promise<void>{if(this.#allowed(lease)&&this.#state.phase==='unknown')await this.#send(lease)}
 async #send(lease:Lease|null):Promise<void>{
  const proposal=this.#state.proposal;if(!proposal)return;
  const pending=this.#begin({...this.#state,phase:'saving',issue:null},lease);if(!pending)return;
  let result:SourceLinkCommandOutcome;
  try{pending.invoked=true;result=await this.#commands.send(proposal,pending.controller.signal)}catch{result={outcome:'unknown'}}
  if(!this.#live(pending,lease))return;
  if(result.outcome==='denied'){this.#deny();return}
  let next:StockSourceLinkCommandState;
  if(result.outcome==='applied'||result.outcome==='version_conflict')next={...this.#state,phase:result.outcome==='applied'?'applied':'conflict',current:result.snapshot,issue:null};
  else if(result.outcome==='rejected')next={...this.#state,phase:pending.previouslyUnknown?'unknown':'rejected',issue:result.code};
  else{const unknown=result.outcome!=='not_sent'||pending.previouslyUnknown;next={...this.#state,phase:unknown?'unknown':'confirming',issue:unknown?'unknown':null}}
  this.#pending=null;this.#publish(next);
 }
}
