import {requestSignal} from '../request-signal.js';
import type {OrderEditorSession} from './session.js';
import type {ChatSession} from '../chats/session.js';
import {inactiveChatSnapshot} from '../chats/session.js';
import {frozen,readList} from '../chats/protocol.js';
import type {Conversation} from '../chats/protocol.js';
import {exact,isUuid} from '../../customers/schema.js';

type Lease=Readonly<object>;
type Chat=ChatSession['actions'];
type State=Readonly<{phase:'inactive'|'idle'|'loading'|'ready'|'error';customerId:string|null;orderNumber:number|null;conversations:readonly Conversation[];chat:Chat|null;unrelated:boolean;dialogPhase:'idle'|'loading'|'ready'|'error'}>;
const hidden:State=frozen({phase:'inactive',customerId:null,orderNumber:null,conversations:[],chat:null,unrelated:false,dialogPhase:'idle'});
type Binding={customerId:string;chatId:string;sourceLease:Lease;lease:Lease;facade:Chat};

// Only a customer catalog and binding guard. The actual history, draft and commands belong
// to the one existing Workspace ChatSession. Nothing is read or sent during activation.
export class OrderChatSession{
 #active=false;#disposed=false;#revision:number|null=null;#lease:Lease|null=null;
 #customerId:string|null=null;#phase:State['phase']='idle';#conversations:readonly Conversation[]=[];
 #request:AbortController|null=null;#binding:Binding|null=null;#unrelated=false;
 #snapshot:State=hidden;#listeners=new Set<()=>void>();#unsubscribe:readonly (()=>void)[];
 constructor(private readonly editor:OrderEditorSession['actions'],private readonly chats:Chat,
  private readonly denied:()=>void,private readonly revision:()=>number|null,
  private readonly request:typeof fetch=(path,init)=>globalThis.fetch(path,init)){
  this.#unsubscribe=[editor.subscribe(()=>this.#sync()),chats.subscribe(()=>this.#sync())];
 }
 readonly actions=(()=>{const owner=this;return Object.freeze({
  get snapshot(){return owner.snapshot;},get lease(){return owner.#live()?owner.#lease:null;},subscribe:(listener:()=>void)=>owner.subscribe(listener),
  load:(lease:Lease|null)=>owner.load(lease),select:(id:string,lease:Lease|null)=>owner.select(id,lease),
 });})();
 #live(){return this.#active&&!this.#disposed&&this.#revision!==null&&this.revision()===this.#revision&&!!this.editor.lease&&!!this.chats.lease;}
 #current(){return this.#live()?this.editor.chatCustomerId:null;}
 #valid(lease:Lease|null){return lease!==null&&lease===this.#lease&&this.#live();}
 get snapshot(){return this.#live()?this.#snapshot:hidden;}
 subscribe(listener:()=>void){this.#listeners.add(listener);return()=>{this.#listeners.delete(listener);};}
 #notify(){for(const listener of this.#listeners)listener();}
 #abort(){const request=this.#request;this.#request=null;request?.abort();}
 #bound(binding:Binding){const state=this.chats.snapshot;return this.#binding===binding&&this.#current()===binding.customerId&&
  this.chats.lease===binding.sourceLease&&state.selectedId===binding.chatId&&state.detailPhase==='ready'&&
  state.detail?.id===binding.chatId&&state.detail.customerId===binding.customerId;}
 #facade(customerId:string,chatId:string):Chat{
  const previous=this.#binding;
  if(previous?.customerId===customerId&&previous.chatId===chatId&&previous.sourceLease===this.chats.lease)return previous.facade;
  const binding={customerId,chatId,sourceLease:this.chats.lease!,lease:Object.freeze({}),facade:null as unknown as Chat},owner=this;
  const methods:Record<string,unknown>={};
  for(const [name,method]of Object.entries(this.chats)){
   if(typeof method!=='function'||name==='subscribe')continue;
   // Embedded selection uses the customer catalog, never the global conversation queue.
   methods[name]=(...args:unknown[])=>{if(['list','open','close'].includes(name)||!owner.#bound(binding)||!args.includes(binding.lease))return;
    return (method as (...values:unknown[])=>unknown)(...args.map(value=>value===binding.lease?binding.sourceLease:value));};
  }
  binding.facade=Object.freeze({...methods,get snapshot(){return owner.#bound(binding)?owner.chats.snapshot:inactiveChatSnapshot;},
   get lease(){return owner.#bound(binding)?binding.lease:null;},subscribe:(listener:()=>void)=>owner.subscribe(listener)}) as Chat;
  this.#binding=binding;return binding.facade;
 }
 #sync(){
  if(!this.#live())return;
  const customerId=this.#current();
  if(customerId&&customerId!==this.#customerId){
   this.#customerId=customerId;this.#lease=Object.freeze({});this.#binding=null;this.#phase='idle';this.#conversations=[];this.#unrelated=false;
   this.#snapshot=frozen({...hidden,phase:'idle',customerId});this.#abort();
   if(!this.#live()||this.#current()!==customerId)return;
  }
  const state=this.chats.snapshot;
  const matches=customerId!==null&&state.detailPhase==='ready'&&state.detail?.id===state.selectedId&&state.detail.customerId===customerId;
  if(this.#binding&&(state.selectedId!==this.#binding.chatId||state.detail&&state.detail.customerId!==this.#binding.customerId))this.#binding=null;
  // A fresh order read may temporarily withhold current. Its aborted catalog has no
  // pending request left: the same saved customer must retain an explicit retry action.
  if(!customerId&&this.#phase==='loading')this.#phase='idle';
  this.#snapshot=Object.freeze({phase:customerId?this.#phase:'idle',customerId,orderNumber:this.editor.snapshot.current?.order.data.number??null,
   conversations:customerId?this.#conversations:[],chat:matches?this.#facade(customerId,state.selectedId!):null,unrelated:customerId?this.#unrelated:false,
   dialogPhase:customerId&&this.#conversations.some(c=>c.id===state.selectedId)?state.detailPhase:'idle'});
  if(!customerId)this.#abort();
  this.#notify();
 }
 activate(){
  if(this.#disposed)return;const revision=this.revision();if(revision===null)return;
  if(this.#active&&this.#revision===revision)return;
  this.#active=true;this.#revision=revision;this.#lease=Object.freeze({});this.#sync();
 }
 suspend(){this.#active=false;this.#revision=null;this.#lease=null;this.#binding=null;this.#phase='idle';this.#conversations=[];this.#snapshot=hidden;
  this.#abort();this.#notify();}
 dispose(){this.#disposed=true;this.#active=false;this.#revision=null;this.#lease=null;this.#binding=null;this.#customerId=null;this.#conversations=[];this.#snapshot=hidden;
  for(const unsubscribe of this.#unsubscribe)unsubscribe();this.#abort();try{this.#notify();}finally{this.#listeners.clear();}}
 async load(lease:Lease|null){
  const customerId=this.#current();if(!customerId||!this.#valid(lease)||this.#request)return;
  const request=this.#request=new AbortController();this.#phase='loading';this.#conversations=[];this.#unrelated=false;
  const live=()=>this.#valid(lease)&&this.#current()===customerId&&this.#request===request;
  try{this.#sync();}catch(error){if(this.#request===request){this.#request=null;request.abort();this.#phase='idle';}throw error;}
  if(!live())return;
  try{
   const response=await this.request('/ui/chats/customers/'+customerId,{method:'GET',credentials:'same-origin',cache:'no-store',signal:requestSignal(request.signal, 10000)});
   if(!live())return;
   if(response.status===401||response.status===403){try{this.dispose();}finally{this.denied();}return;}
   if(response.status!==200)throw Error('CUSTOMER_CHAT_UNAVAILABLE');
   const input:unknown=await response.json();if(!live())return;
   if(!exact(input,['customerId','conversations'])||input.customerId!==customerId||!isUuid(input.customerId))throw Error('INVALID_CUSTOMER_CHAT');
   this.#conversations=readList({conversations:input.conversations,hasMore:false,next:null}).conversations;this.#phase='ready';
  }catch{if(live())this.#phase='error';}
  if(live()){this.#request=null;this.#sync();}
 }
 async select(id:string,lease:Lease|null){
  const customerId=this.#current();if(!customerId||!this.#valid(lease)||this.#phase!=='ready'||!this.#conversations.some(c=>c.id===id))return;
  const sourceLease=this.chats.lease;this.#unrelated=false;
  await this.chats.open(id,sourceLease);
  if(!this.#valid(lease)||this.#current()!==customerId||this.chats.lease!==sourceLease)return;
  const state=this.chats.snapshot;
  if(state.detailPhase==='ready'&&state.detail?.customerId!==customerId){this.#binding=null;this.#unrelated=true;this.chats.close(sourceLease);}
  this.#sync();
 }
}
