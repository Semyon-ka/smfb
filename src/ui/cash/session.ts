import { requestSignal } from '../request-signal.js';
import type {ShellContext} from '../shell/workspace.js';
import {record} from '../../stock/schema.js';
import {freeze,cashCurrent,cashHistory,cashSnapshot,cashPayload,cashProposal,appliedCash,cashJson,cashModes,emptyCashInput} from './client.js';
import type {CashCurrent,CashHistory,CashInput,CashMode,CashProposal,CashSnapshot} from './client.js';
import {ManualPaymentSession} from './manual-payment-session.js';
type Lease=Readonly<object>;
type Phase='inactive'|'ready'|'editing'|'confirming'|'saving'|'unknown'|'applied'|'conflict'|'rejected'|'disposed';
export type CashState=Readonly<{phase:Phase;current:CashCurrent|null;receipt:CashSnapshot|null;mode:CashMode|null;input:CashInput;proposal:CashProposal|null;
  gate:'unchecked'|'required'|'accepted'|'refresh';promptOpen:boolean;deferred:boolean;history:CashHistory|null;historyAfter:number;
  busy:'read'|'write'|'history'|null;issue:string|null;errors:Readonly<Record<string,string>>}>;
const initial=(phase:Phase):CashState=>freeze({phase,current:null,receipt:null,mode:null,input:emptyCashInput(),proposal:null,gate:'unchecked',promptOpen:false,deferred:false,history:null,historyAfter:0,busy:null,issue:null,errors:{}});
type Pending={controller:AbortController;write:boolean;invoked:boolean;wasUnknown:boolean;offer?:boolean};
const hidden=initial('inactive');
export class CashSession{
  readonly canRead:boolean;readonly canRecord:boolean;readonly actions;
  readonly #payments:ManualPaymentSession;
  #state=initial('inactive');#lease:Lease|null=null;#revision:number|null=null;#terminal=false;#recovery:CashState|null=null;#pending:Pending|null=null;
  #offered=false;#listeners=new Set<()=>void>();
  constructor(private readonly context:ShellContext,private readonly denied:()=>void,private readonly verified:()=>number|null,
    private readonly fetcher:typeof fetch=(path,init)=>globalThis.fetch(path,init)){
    this.canRead=['section.cash','cash.read'].every(r=>context.access.permissions.includes(r));this.canRecord=this.canRead&&context.access.permissions.includes('cash.record');
    this.#payments=new ManualPaymentSession(context,()=>this.lease,fetcher,lease=>{void this.read(lease);});
    const owner=this;this.actions=Object.freeze({get snapshot(){return owner.snapshot;},get lease(){return owner.lease;},get actorId(){return owner.context.actorId;},get canRecord(){return owner.canRecord;},subscribe:this.subscribe,
      get payments(){return owner.#payments;},
      read:(l:Lease|null)=>this.read(l),edit:(m:CashMode,l:Lease|null)=>this.edit(m,l),input:(p:Partial<CashInput>,l:Lease|null)=>this.input(p,l),prepare:(l:Lease|null)=>this.prepare(l),
      back:(l:Lease|null)=>this.back(l),confirm:(l:Lease|null)=>this.confirm(l),retry:(l:Lease|null)=>this.retry(l),history:(l:Lease|null,next=false)=>this.history(l,next),
      showPrompt:(l:Lease|null)=>this.showPrompt(l),defer:(l:Lease|null)=>this.defer(l)});
  }
  #live(){return !this.#terminal&&this.#lease!==null&&this.#revision!==null&&this.#revision===this.verified();}
  #allowed(l:Lease|null){return !!l&&l===this.#lease&&this.#live()&&this.canRead;}
  get lease(){return this.#live()?this.#lease:null;}
  get snapshot(){return this.#terminal||this.#live()?this.#state:hidden;}
  subscribe=(fn:()=>void)=>{if(this.#terminal)return()=>{};this.#listeners.add(fn);return()=>{this.#listeners.delete(fn);};};
  #notify(){const s=this.#state;let failure:unknown;for(const fn of this.#listeners){if(this.#state!==s)break;try{fn();}catch(e){failure??=e;}}if(failure)throw failure;}
  #publish(p:Partial<CashState>){this.#state=freeze({...this.#state,...p});this.#notify();}
  activate(){if(this.#terminal||this.#lease||!this.canRead)return;const revision=this.verified();if(revision===null)return;this.#revision=revision;this.#lease=Object.freeze({});this.#state=this.#recovery??initial('ready');this.#recovery=null;this.#notify();}
  // Verified entry offers cash once. A previously accepted state needs a read after access recheck.
  // Read-only roles receive neither an automatic GET nor a forced proposal.
  offer(l:Lease|null){if(!this.canRecord||!this.#allowed(l)||this.#offered)return Promise.resolve();return this.#read(l,true);}
  suspend(){if(this.#terminal||!this.#lease)return;const p=this.#pending,unknown=this.#state.phase==='unknown'||!!(p?.write&&(p.invoked||p.wasUnknown));
    const refreshAccepted=!unknown&&this.#state.gate==='accepted';
    const refreshEditedOffer=!unknown&&this.#state.gate==='required'&&this.#state.promptOpen&&this.#state.current!==null&&
      Object.values(this.#state.input).some(value=>value.length>0);
    this.#recovery=freeze({...this.#state,phase:unknown?'unknown':this.#state.mode?'editing':'ready',current:null,receipt:null,history:null,historyAfter:0,proposal:unknown?this.#state.proposal:null,busy:null,errors:{},issue:unknown?'unknown':this.#state.mode?'stale_base':null,
      ...(refreshAccepted?{gate:'unchecked',deferred:false}:{})});
    this.#lease=null;this.#revision=null;this.#pending=null;this.#state=initial('inactive');if(p?.offer||refreshEditedOffer||refreshAccepted)this.#offered=false;p?.controller.abort();this.#payments.suspend();this.#notify();}
  dispose(){if(this.#terminal)return;const p=this.#pending;this.#terminal=true;this.#lease=null;this.#revision=null;this.#pending=null;this.#recovery=null;this.#state=initial('disposed');p?.controller.abort();try{this.#payments.dispose();this.#notify();}finally{this.#listeners.clear();}}
  #deny(){try{this.dispose();}finally{this.denied();}}
  #free(l:Lease|null){return this.#allowed(l)&&!this.#pending&&!['unknown','saving','confirming'].includes(this.#state.phase);}
  read(l:Lease|null){return this.#read(l,false);}
  async #read(l:Lease|null,offer:boolean){if(!this.#free(l))return;const pending:Pending={controller:new AbortController(),write:false,invoked:false,wasUnknown:false,offer};this.#pending=pending;
    if(offer)this.#offered=true;
    try{this.#publish({busy:'read',current:null,proposal:null,issue:null,errors:{}});}catch(e){if(this.#pending===pending){if(offer)this.#offered=false;this.#pending=null;this.#state=freeze({...this.#state,busy:null});}throw e;}
    const live=()=>this.#pending===pending&&this.#allowed(l);if(!live())return;const signal=requestSignal(pending.controller.signal, 10000);
    let result:CashCurrent|string;try{const response=await this.fetcher('/cash/current',{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',signal});signal.throwIfAborted();
      if(response.status!==200){void response.body?.cancel().catch(()=>{});result=[401,403].includes(response.status)?'denied':'unavailable';}
      else{const raw=await cashJson(response,signal);signal.throwIfAborted();result=cashCurrent(raw,this.context.actorId);}}
    catch{result=signal.aborted?'unavailable':'invalid_response';}if(!live())return;this.#pending=null;
    if(typeof result==='string'){if(result==='denied')this.#deny();else this.#publish({busy:null,issue:result});return;}
    const required=this.canRecord&&result.proposalRequired,promptOpen=required&&(this.#state.promptOpen||offer&&!this.#state.deferred);
    const modes=cashModes(result,this.context.actorId),previous=this.#state.mode;
    const mode=previous&&modes.includes(previous)?previous:promptOpen?modes[0]??null:null;
    this.#publish({current:result,gate:required?'required':'accepted',promptOpen,mode,phase:mode?'editing':'ready',busy:null,history:null,historyAfter:0});
  }
  edit(mode:CashMode,l:Lease|null){if(!this.#free(l)||!this.canRecord||!this.#state.current||!cashModes(this.#state.current,this.context.actorId).includes(mode))return;
    this.#publish({mode,phase:'editing',proposal:null,errors:{},issue:null});}
  input(patch:Partial<CashInput>,l:Lease|null){if(!this.#allowed(l)||!this.canRecord||this.#pending||this.#state.phase!=='editing'||!this.#state.mode||!record(patch))return;
    if(Object.entries(patch).some(([k,v])=>!['actual','comment','declaredWorkDate'].includes(k)||typeof v!=='string'||v.length>(k==='comment'?1000:32)))return;
    this.#publish({input:{...this.#state.input,...patch},issue:null,errors:{}});}
  prepare(l:Lease|null){if(!this.#allowed(l)||this.#pending||!this.canRecord||this.#state.phase!=='editing'||!this.#state.mode)return;
    const s=this.#state;if(!s.current){this.#publish({issue:'stale_base',errors:{form:'Обновите данные кассы перед подтверждением.'}});return;}
    const result=cashPayload(s.mode!,s.input,s.current,this.context.actorId);if(!result.payload){this.#publish({errors:result.errors,issue:'invalid_input'});return;}
    const p=cashProposal(s.mode!,result.payload,s.current);this.#publish({phase:'confirming',proposal:p,errors:{},issue:null});}
  back(l:Lease|null){if(!this.#free(l)&&!(this.#allowed(l)&&!this.#pending&&this.#state.phase==='confirming'))return;
    if(!['confirming','rejected','editing'].includes(this.#state.phase))return;const rejected=this.#state.phase==='rejected';
    this.#publish({phase:'editing',proposal:null,issue:rejected?'stale_base':null,errors:{},...(rejected?{current:null}:{})});}
  showPrompt(l:Lease|null){if(!this.#allowed(l)||!this.canRecord)return;let mode=this.#state.mode;
    if(!mode&&this.#state.current)mode=cashModes(this.#state.current,this.context.actorId)[0]??null;
    this.#publish({promptOpen:true,mode,phase:mode&&this.#state.phase==='ready'?'editing':this.#state.phase});
    if(this.#state.promptOpen&&this.#state.gate==='required'&&!this.#state.current)return this.read(l);}
  defer(l:Lease|null){if(this.#allowed(l)&&this.canRecord)this.#publish({promptOpen:false,deferred:true});}
  confirm(l:Lease|null){return this.#state.phase==='confirming'?this.#send(l):Promise.resolve();}
  retry(l:Lease|null){return this.#state.phase==='unknown'?this.#send(l):Promise.resolve();}
  async #send(l:Lease|null){const p=this.#state.proposal;if(!this.#allowed(l)||!this.canRecord||this.#pending||!p)return;
    const pending:Pending={controller:new AbortController(),write:true,invoked:false,wasUnknown:this.#state.phase==='unknown'};this.#pending=pending;
    try{this.#publish({phase:'saving',busy:'write',issue:null,receipt:null});}catch(e){if(this.#pending===pending){this.#pending=null;this.#state=freeze({...this.#state,phase:pending.wasUnknown?'unknown':'confirming',busy:null});}throw e;}
    const live=()=>this.#pending===pending&&this.#allowed(l);if(!live())return;const signal=requestSignal(pending.controller.signal, 10000);
    let result:{phase:'applied';receipt:CashSnapshot}|{phase:'conflict'}|{phase:'unknown'|'rejected';issue:string}|{denied:true};
    try{pending.invoked=true;const response=await this.fetcher('/cash/commands',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal,headers:{'content-type':'application/json'},body:p.body});signal.throwIfAborted();
      if([401,403].includes(response.status)){void response.body?.cancel().catch(()=>{});result={denied:true};}
      else{const raw=await cashJson(response,signal);signal.throwIfAborted();if(!record(raw))throw Error('invalid_response');
        if(response.status===400&&raw.error==='VALIDATION_ERROR'||response.status===409&&raw.error==='IDEMPOTENCY_MISMATCH')result={phase:pending.wasUnknown?'unknown':'rejected',issue:'rejected'};
        else{const applied=response.status===200&&raw.outcome==='applied',conflict=response.status===409&&raw.outcome==='version_conflict';
          if(!applied&&!conflict||raw.commandId!==p.command.commandId||raw.objectId!==p.command.objectId)throw Error('invalid_response');
          const snapshot=cashSnapshot({version:raw.version,data:raw.data},p.command.objectId,this.context.actorId);
          if(applied){appliedCash(snapshot,p,this.context.actorId);result={phase:'applied',receipt:snapshot};}
          else{if(snapshot.version<=p.command.expectedVersion)throw Error('invalid_response');result={phase:'conflict'};}}}
    }catch{result={phase:'unknown',issue:'unknown'};}if(!live())return;this.#pending=null;
    if('denied'in result)this.#deny();else if(result.phase==='applied'||result.phase==='conflict')this.#publish({...result,receipt:result.phase==='applied'?result.receipt:null,current:null,history:null,busy:null,gate:'refresh',
      promptOpen:result.phase==='conflict'&&this.#state.promptOpen,issue:null,
      ...(result.phase==='applied'?{
        input:p.mode==='join'?{...this.#state.input,declaredWorkDate:''}:emptyCashInput(),proposal:null,
      }:{})});
    else this.#publish({...result,busy:null,...(result.phase==='unknown'?{current:null}:{})});}
  async history(l:Lease|null,next=false){if(!this.#free(l)||next&&!this.#state.history?.hasMore)return;const after=next?this.#state.history!.events.at(-1)?.version??this.#state.historyAfter:0;
    const pending:Pending={controller:new AbortController(),write:false,invoked:false,wasUnknown:false};this.#pending=pending;
    try{this.#publish({busy:'history',issue:null});}catch(e){if(this.#pending===pending){this.#pending=null;this.#state=freeze({...this.#state,busy:null});}throw e;}
    const live=()=>this.#pending===pending&&this.#allowed(l);if(!live())return;const signal=requestSignal(pending.controller.signal, 10000);
    let result:CashHistory|string;try{const response=await this.fetcher('/cash/history?after='+after,{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',signal});signal.throwIfAborted();
      if(response.status!==200){void response.body?.cancel().catch(()=>{});result=[401,403].includes(response.status)?'denied':'unavailable';}else{result=cashHistory(await cashJson(response,signal),after);signal.throwIfAborted();}}
    catch{result=signal.aborted?'unavailable':'invalid_response';}if(!live())return;this.#pending=null;if(typeof result==='string'){if(result==='denied')this.#deny();else this.#publish({busy:null,issue:result});}
    else this.#publish({history:result,historyAfter:after,busy:null});}
}
