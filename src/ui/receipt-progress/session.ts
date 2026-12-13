import type {ShellContext} from '../shell/workspace.js';
import type {Data} from '../../platform/commands.js';
import {isUuid,record} from '../../stock/schema.js';
import {freeze,emptyQuantity,emptyActual,actualInput,readSheet,readSheets,readPartialCorrectionOptions,readSheetHistory,
  readReceiptCatalog,readReceiptOptions,createPayload,checkedPayload,correctionPayload,proposal,sheetJson,appliedSheet} from './client.js';
import type {ActualInput,CreateInput,CreateLineInput,CatalogItem,ReceiptOptions,PartialCorrectionOptions,SheetSnapshot,SheetSummary,SheetHistory,SheetProposal} from './client.js';

type Lease=Readonly<object>;
type Phase='inactive'|'ready'|'editing'|'confirming'|'saving'|'unknown'|'applied'|'conflict'|'rejected'|'disposed';
type Mode=SheetProposal['mode'];
type Busy='list'|'read'|'catalog'|'options'|'history'|'write'|null;
export type ReceiptProgressState=Readonly<{phase:Phase;mode:Mode|null;sheets:readonly SheetSummary[];listMore:boolean;listNextId:string;listed:boolean;
  sheetId:string;current:SheetSnapshot|null;createInput:CreateInput;selectedLineIds:readonly string[];actualInputs:Readonly<Record<string,ActualInput>>;
  correctionLineId:string|null;correctionInput:ActualInput|null;options:ReceiptOptions|null;correctionOptions:PartialCorrectionOptions|null;
  query:string;products:readonly CatalogItem[];catalogMore:boolean;catalogSearched:boolean;selectedProductId:string;history:SheetHistory|null;proposal:SheetProposal|null;
  busy:Busy;issue:string|null;errors:Readonly<Record<string,string>>}>;
const initial=(phase:Phase):ReceiptProgressState=>freeze({phase,mode:null,sheets:[],listMore:false,listNextId:'',listed:false,sheetId:'',current:null,
  createInput:{title:'',lines:[]},selectedLineIds:[],actualInputs:{},correctionLineId:null,correctionInput:null,options:null,correctionOptions:null,
  query:'',products:[],catalogMore:false,catalogSearched:false,selectedProductId:'',history:null,proposal:null,busy:null,issue:null,errors:{}});
const hidden=initial('inactive');
type Pending={controller:AbortController;write:boolean;invoked:boolean;wasUnknown:boolean};
class ReadFailure extends Error{constructor(readonly issue:string){super(issue);}}
const rawKeys=['quantityMode','units','packs','unitsPerPack','estimate','receivedAt','good','defect','reason','comment','correctionReason','correctionComment'] as const;
function patchRaw<T extends ActualInput|CreateLineInput>(input:T,patch:Partial<T>,create=false):T|null{
  if(!patch||typeof patch!=='object')return null;const keys:readonly string[]=create?[...rawKeys.slice(0,5),'retail']:rawKeys;
  for(const [key,value] of Object.entries(patch))if(!keys.includes(key)||typeof value!=='string'||value.length>2000||
    key==='quantityMode'&&!['units','packs'].includes(value)||key==='estimate'&&!['','true','false'].includes(value))return null;
  return {...input,...patch};
}

// Workspace owns the complete scope. No activation, subscription or navigation sends IO.
export class ReceiptProgressSession{
  readonly actions;readonly canRead:boolean;readonly canPrepare:boolean;readonly canConfirm:boolean;readonly canCorrect:boolean;
  #state=initial('inactive');#recovery:ReceiptProgressState|null=null;#lease:Lease|null=null;#revision:number|null=null;#terminal=false;
  #pending:Pending|null=null;#listeners=new Set<()=>void>();
  constructor(private readonly context:ShellContext,private readonly denied:()=>void,private readonly verified:()=>number|null,
    private readonly fetcher:typeof fetch=(path,init)=>globalThis.fetch(path,init)){
    const rights=context.access.permissions;
    this.canRead=['section.stock','stock.read'].every(r=>rights.includes(r))&&(context.location.kind!=='warehouse'||rights.includes('stock.hidden.read'));
    this.canConfirm=this.canRead&&['stock.intake','prices.write'].every(r=>rights.includes(r));
    this.canPrepare=this.canConfirm&&context.access.role==='admin';this.canCorrect=this.canRead&&['stock.intake','stock.correct'].every(r=>rights.includes(r));
    const owner=this;this.actions=Object.freeze({get snapshot(){return owner.snapshot;},get lease(){return owner.lease;},subscribe:this.subscribe,
      get canPrepare(){return owner.canPrepare;},get canConfirm(){return owner.canConfirm;},get canCorrect(){return owner.canCorrect;},
      list:(l:Lease|null,next=false)=>this.list(l,next),open:(id:string,l:Lease|null)=>this.open(id,l),newSheet:(l:Lease|null)=>this.newSheet(l),
      editTitle:(v:string,l:Lease|null)=>this.editTitle(v,l),query:(v:string,l:Lease|null)=>this.query(v,l),search:(l:Lease|null,next=false)=>this.search(l,next),
      selectProduct:(id:string,l:Lease|null)=>this.selectProduct(id,l),addLine:(l:Lease|null)=>this.addLine(l),
      editCreateLine:(id:string,p:Partial<CreateLineInput>,l:Lease|null)=>this.editCreateLine(id,p,l),removeLine:(id:string,l:Lease|null)=>this.removeLine(id,l),
      beginConfirm:(l:Lease|null)=>this.beginConfirm(l),selectLine:(id:string,v:boolean,l:Lease|null)=>this.selectLine(id,v,l),
      editActual:(id:string,p:Partial<ActualInput>,l:Lease|null)=>this.editActual(id,p,l),beginCorrect:(id:string,l:Lease|null)=>this.beginCorrect(id,l),
      editCorrection:(p:Partial<ActualInput>,l:Lease|null)=>this.editCorrection(p,l),prepare:(l:Lease|null)=>this.prepare(l),back:(l:Lease|null)=>this.back(l),
      confirm:(l:Lease|null)=>this.confirm(l),retry:(l:Lease|null)=>this.retry(l),rebase:(l:Lease|null)=>this.rebase(l),history:(l:Lease|null,next=false)=>this.history(l,next)});
  }
  #live(){return !this.#terminal&&this.#lease!==null&&this.#revision!==null&&this.#revision===this.verified();}
  #allowed(l:Lease|null){return !!l&&l===this.#lease&&this.#live()&&this.canRead;}
  get lease(){return this.#live()?this.#lease:null;}
  get snapshot(){return this.#terminal||this.#live()?this.#state:hidden;}
  subscribe=(fn:()=>void)=>{if(this.#terminal)return()=>{};this.#listeners.add(fn);return()=>{this.#listeners.delete(fn);};};
  #notify(){const state=this.#state;let failure:unknown;for(const fn of this.#listeners){if(state!==this.#state)break;try{fn();}catch(error){failure??=error;}}if(failure)throw failure;}
  #publish(patch:Partial<ReceiptProgressState>){
    const current=patch.current;
    if(current){const {id,title,preparedBy,preparedAt,progress}=current.data;
      // Reads and command receipts share one publication. Historical replay must
      // not roll back a newer summary, nor insert a row outside the loaded page.
      patch={...patch,sheets:(patch.sheets??this.#state.sheets).map(sheet=>sheet.id===id&&current.version>=sheet.version?
        {id,title,preparedBy,preparedAt,progress,version:current.version}:sheet)};}
    this.#state=freeze({...this.#state,...patch});this.#notify();}
  activate(){if(this.#terminal||this.#lease||!this.canRead)return;const revision=this.verified();if(revision===null)return;
    this.#lease=Object.freeze({});this.#revision=revision;this.#state=this.#recovery??initial('ready');this.#recovery=null;this.#notify();}
  suspend(){if(this.#terminal||!this.#lease)return;const pending=this.#pending,unknown=this.#state.phase==='unknown'||!!(pending?.write&&(pending.invoked||pending.wasUnknown));
    this.#recovery=freeze({...this.#state,phase:unknown?'unknown':this.#state.mode?'editing':'ready',current:null,sheets:[],listed:false,listMore:false,listNextId:'',
      products:[],catalogMore:false,catalogSearched:false,selectedProductId:'',options:null,correctionOptions:null,history:null,proposal:unknown?this.#state.proposal:null,busy:null,errors:{},
      issue:unknown?'unknown':this.#state.mode&&this.#state.mode!=='create'?'stale_base':null});
    this.#lease=null;this.#revision=null;this.#pending=null;this.#state=initial('inactive');pending?.controller.abort();this.#notify();}
  dispose(){if(this.#terminal)return;const pending=this.#pending;this.#terminal=true;this.#lease=null;this.#revision=null;this.#pending=null;this.#recovery=null;
    this.#state=initial('disposed');pending?.controller.abort();try{this.#notify();}finally{this.#listeners.clear();}}
  #deny(){try{this.dispose();}finally{this.denied();}}
  #browse(l:Lease|null){return this.#allowed(l)&&!this.#pending&&!['saving','unknown','confirming'].includes(this.#state.phase);}
  #edit(l:Lease|null,mode:Mode){return this.#allowed(l)&&!this.#pending&&this.#state.phase==='editing'&&this.#state.mode===mode;}
  async #load<T>(busy:Exclude<Busy,'write'|null>,patch:Partial<ReceiptProgressState>,l:Lease|null,
    load:(get:(path:string)=>Promise<unknown>)=>Promise<T>,accept:(value:T)=>void){
    if(!this.#allowed(l)||this.#pending)return;const pending:Pending={controller:new AbortController(),write:false,invoked:false,wasUnknown:false};this.#pending=pending;
    try{this.#publish({...patch,busy,issue:null,errors:{}});}catch(error){if(this.#pending===pending){this.#pending=null;this.#state=freeze({...this.#state,busy:null});}throw error;}
    const live=()=>this.#pending===pending&&this.#allowed(l);if(!live())return;
    const signal=AbortSignal.any([pending.controller.signal,AbortSignal.timeout(10000)]);
    const get=async(path:string)=>{if(!live())throw new ReadFailure('unavailable');const response=await this.fetcher(path,{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',signal});
      signal.throwIfAborted();if(!live()){void response.body?.cancel().catch(()=>{});throw new ReadFailure('unavailable');}
      if(response.status!==200){void response.body?.cancel().catch(()=>{});throw new ReadFailure([401,403].includes(response.status)?'denied':response.status===404?'not_found':'unavailable');}
      const value=await sheetJson(response,signal);signal.throwIfAborted();if(!live())throw new ReadFailure('unavailable');return value;};
    let result:{value:T}|{issue:string};try{result={value:await load(get)};}catch(error){result={issue:error instanceof ReadFailure?error.issue:signal.aborted?'unavailable':'invalid_response'};}
    if(!live())return;this.#pending=null;if('issue'in result){if(result.issue==='denied')this.#deny();else this.#publish({busy:null,issue:result.issue});}
    else{this.#state=freeze({...this.#state,busy:null});accept(result.value);}
  }
  async list(l:Lease|null,next=false){if(!this.#browse(l)||next&&!this.#state.listMore)return;const after=next?this.#state.listNextId:'';
    await this.#load('list',{},l,async get=>readSheets(await get('/stock/receipt-sheets?after='+encodeURIComponent(after)),after),page=>this.#publish({sheets:page.sheets,listMore:page.hasMore,listNextId:page.nextId,listed:true}));}
  async open(id:string,l:Lease|null){if(!this.#browse(l)||!isUuid(id))return;
    await this.#load('read',{sheetId:id,current:null,history:null,mode:null,proposal:null,phase:'ready',selectedLineIds:[],actualInputs:{},correctionLineId:null,correctionInput:null,options:null,correctionOptions:null},l,
      async get=>readSheet(await get('/stock/receipt-sheets/'+id),id),current=>this.#publish({current}));}
  newSheet(l:Lease|null){if(!this.#browse(l)||!this.canPrepare)return;this.#publish({...initial('editing'),mode:'create'});}
  editTitle(value:string,l:Lease|null){if(!this.#edit(l,'create')||typeof value!=='string'||value.length>200)return;this.#publish({createInput:{...this.#state.createInput,title:value},errors:{},issue:null});}
  query(value:string,l:Lease|null){if(!this.#edit(l,'create')||typeof value!=='string'||value.length>200)return;this.#publish({query:value,products:[],catalogMore:false,catalogSearched:false,selectedProductId:'',issue:null});}
  async search(l:Lease|null,next=false){if(!this.#edit(l,'create')||next&&!this.#state.catalogMore)return;const after=next?this.#state.products.at(-1)?.id??'':'',query=this.#state.query;
    await this.#load('catalog',{products:[],catalogSearched:false,selectedProductId:''},l,async get=>{const page=readReceiptCatalog(await get('/stock/receipts/catalog?search='+encodeURIComponent(query)+'&after='+encodeURIComponent(after)));
      let previous=after;for(const product of page.products){if(product.id<=previous)throw Error('invalid_response');previous=product.id;}return page;},page=>this.#publish({products:page.products,catalogMore:page.hasMore,catalogSearched:true}));}
  selectProduct(id:string,l:Lease|null){if(!this.#edit(l,'create'))return;const product=this.#state.products.find(p=>p.id===id);if(product?.unit)this.#publish({selectedProductId:id,issue:null});}
  addLine(l:Lease|null){if(!this.#edit(l,'create')||this.#state.createInput.lines.length>=50)return;const p=this.#state.products.find(p=>p.id===this.#state.selectedProductId);if(!p?.unit)return;
    this.#publish({createInput:{...this.#state.createInput,lines:[...this.#state.createInput.lines,{...emptyQuantity(),id:crypto.randomUUID(),productId:p.id,name:p.name,unit:p.unit,retail:''}]},errors:{},issue:null});}
  editCreateLine(id:string,patch:Partial<CreateLineInput>,l:Lease|null){if(!this.#edit(l,'create'))return;const line=this.#state.createInput.lines.find(v=>v.id===id);if(!line)return;const updated=patchRaw(line,patch,true);if(!updated)return;
    this.#publish({createInput:{...this.#state.createInput,lines:this.#state.createInput.lines.map(v=>v.id===id?updated:v)},errors:{},issue:null});}
  removeLine(id:string,l:Lease|null){if(!this.#edit(l,'create'))return;this.#publish({createInput:{...this.#state.createInput,lines:this.#state.createInput.lines.filter(v=>v.id!==id)},errors:{},issue:null});}
  async #base(mode:'confirm'|'correct',lineId:string|null,l:Lease|null,preserve=false){
    const id=this.#state.sheetId;if(!isUuid(id))return;const raw=this.#state;
    await this.#load('options',{phase:'editing',mode,current:null,history:null,proposal:null,options:null,correctionOptions:null,correctionLineId:lineId},l,async get=>{
      const current=readSheet(await get('/stock/receipt-sheets/'+id),id);
      if(mode==='confirm')return{current,options:readReceiptOptions(await get('/stock/receipts/options')),correctionOptions:null};
      const line=current.data.lines.find(v=>v.id===lineId);if(!line?.actual)throw new ReadFailure('not_found');
      const options=readPartialCorrectionOptions(await get('/stock/receipt-sheets/'+id+'/lines/'+lineId+'/correction-options'));
      if(options.sheetVersion!==current.version||options.lotVersion!==line.lotVersion)throw new ReadFailure('stale_base');return{current,options:null,correctionOptions:options};
    },value=>{const pending=value.current.data.lines.filter(v=>v.status==='pending'),inputs:Record<string,ActualInput>={};
      for(const line of pending)inputs[line.id]=preserve?raw.actualInputs[line.id]??emptyActual():emptyActual();
      const selected=preserve?raw.selectedLineIds.filter(id=>pending.some(v=>v.id===id)):[];
      const line=value.current.data.lines.find(v=>v.id===lineId);
      this.#publish({...value,actualInputs:inputs,selectedLineIds:selected,correctionInput:mode==='correct'?(preserve&&raw.correctionInput?raw.correctionInput:actualInput(line!)):null,
        issue:mode==='correct'&&!value.correctionOptions?.canCorrect?'correction_blocked':preserve&&selected.length!==raw.selectedLineIds.length?'selection_changed':null});});
  }
  beginConfirm(l:Lease|null){return this.#browse(l)&&this.canConfirm?this.#base('confirm',null,l):Promise.resolve();}
  beginCorrect(id:string,l:Lease|null){return this.#browse(l)&&this.canCorrect&&isUuid(id)?this.#base('correct',id,l):Promise.resolve();}
  selectLine(id:string,selected:boolean,l:Lease|null){if(!this.#edit(l,'confirm')||typeof selected!=='boolean'||!this.#state.current?.data.lines.some(v=>v.id===id&&v.status==='pending'))return;
    this.#publish({selectedLineIds:selected?[...new Set([...this.#state.selectedLineIds,id])]:this.#state.selectedLineIds.filter(v=>v!==id),errors:{},issue:null});}
  editActual(id:string,patch:Partial<ActualInput>,l:Lease|null){if(!this.#edit(l,'confirm'))return;const input=this.#state.actualInputs[id];if(!input)return;const updated=patchRaw(input,patch);if(updated)this.#publish({actualInputs:{...this.#state.actualInputs,[id]:updated},errors:{},issue:null});}
  editCorrection(patch:Partial<ActualInput>,l:Lease|null){if(!this.#edit(l,'correct')||!this.#state.correctionInput)return;const updated=patchRaw(this.#state.correctionInput,patch);if(updated)this.#publish({correctionInput:updated,errors:{},issue:null});}
  prepare(l:Lease|null){if(!this.#allowed(l)||this.#pending||this.#state.phase!=='editing')return;const state=this.#state,mode=state.mode;if(!mode||(mode==='create'?!this.canPrepare:mode==='confirm'?!this.canConfirm:!this.canCorrect))return;
    let payload:Data|null=null;const errors:Record<string,string>={};
    if(mode==='create'){const result=createPayload(state.createInput);Object.assign(errors,result.errors);payload=result.payload;}
    else if(!state.current)errors.form='Загрузите актуальную ведомость.';
    else if(mode==='confirm'){
      const lines:Data[]=[];if(!state.selectedLineIds.length)errors.form='Выберите проверенные строки.';
      for(const id of state.selectedLineIds){const line=state.current.data.lines.find(v=>v.id===id&&v.status==='pending'),input=state.actualInputs[id];
        if(!line||!input){errors.form='Обновите ведомость и выбор строк.';continue;}const result=checkedPayload(input,line,state.options,this.context.access.permissions);
        for(const [key,value]of Object.entries(result.errors))errors[id+'.'+key]=value;if(result.payload)lines.push(result.payload);}
      if(!Object.keys(errors).length)payload={lines};
    }else{const line=state.current.data.lines.find(v=>v.id===state.correctionLineId);if(!line?.actual||!state.correctionInput)errors.form='Выберите принятую строку.';
      else{const result=correctionPayload(state.correctionInput,line,state.correctionOptions,this.context.access.permissions);Object.assign(errors,result.errors);payload=result.payload;}}
    if(!payload){this.#publish({errors,issue:'invalid_input'});return;}
    let p:SheetProposal;try{p=proposal(mode,payload,state.current);}catch{this.#publish({issue:'invalid_input',errors:{form:'Проверьте данные и размер ведомости.'}});return;}
    this.#publish({phase:'confirming',proposal:p,errors:{},issue:null});
  }
  back(l:Lease|null){if(!this.#allowed(l)||this.#pending||!['editing','confirming','rejected','conflict','applied'].includes(this.#state.phase))return;
    const rejected=this.#state.phase==='rejected',editing=rejected||this.#state.phase==='confirming',fresh=rejected&&this.#state.mode!=='create';
    this.#publish({phase:editing?'editing':'ready',mode:editing?this.#state.mode:null,proposal:null,errors:{},issue:fresh?'stale_base':null,
      ...(fresh?{current:null,options:null,correctionOptions:null,history:null}:{})});}
  async rebase(l:Lease|null){if(!this.#browse(l)||!this.#state.mode)return;if(this.#state.mode==='create'){this.#publish({phase:'editing',proposal:null,current:null,issue:null,errors:{}});return;}
    await this.#base(this.#state.mode,this.#state.correctionLineId,l,true);}
  confirm(l:Lease|null){return this.#state.phase==='confirming'?this.#send(l):Promise.resolve();}
  retry(l:Lease|null){return this.#state.phase==='unknown'?this.#send(l):Promise.resolve();}
  async #send(l:Lease|null){const p=this.#state.proposal;if(!this.#allowed(l)||this.#pending||!p||(p.mode==='create'?!this.canPrepare:p.mode==='confirm'?!this.canConfirm:!this.canCorrect))return;
    const pending:Pending={controller:new AbortController(),write:true,invoked:false,wasUnknown:this.#state.phase==='unknown'};this.#pending=pending;
    try{this.#publish({phase:'saving',busy:'write',issue:null});}catch(error){if(this.#pending===pending){this.#pending=null;this.#state=freeze({...this.#state,phase:pending.wasUnknown?'unknown':'confirming',busy:null});}throw error;}
    const live=()=>this.#pending===pending&&this.#allowed(l);if(!live())return;const signal=AbortSignal.any([pending.controller.signal,AbortSignal.timeout(10000)]);
    let result:{phase:'applied'|'conflict';current:SheetSnapshot}|{phase:'unknown'|'rejected';issue:string}|{denied:true};
    try{pending.invoked=true;const response=await this.fetcher('/stock/receipt-sheets/commands',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal,headers:{'content-type':'application/json'},body:p.body});
      signal.throwIfAborted();if([401,403].includes(response.status)){void response.body?.cancel().catch(()=>{});result={denied:true};}
      else{const raw=await sheetJson(response,signal);signal.throwIfAborted();if(!record(raw))throw Error('invalid_response');
        if(response.status===400&&raw.error==='VALIDATION_ERROR'||response.status===409&&raw.error==='IDEMPOTENCY_MISMATCH')result={phase:pending.wasUnknown?'unknown':'rejected',issue:'rejected'};
        else{const applied=response.status===200&&raw.outcome==='applied',conflict=response.status===409&&raw.outcome==='version_conflict';
          if(!applied&&!conflict||raw.commandId!==p.command.commandId||raw.objectId!==p.command.objectId)throw Error('invalid_response');
          const current=readSheet({version:raw.version,data:raw.data},p.command.objectId);
          if(applied)appliedSheet(current,p,this.context.actorId);else if(current.version<=p.command.expectedVersion)throw Error('invalid_response');result={phase:applied?'applied':'conflict',current};}}
    }catch{result={phase:'unknown',issue:'unknown'};}
    if(!live())return;this.#pending=null;if('denied'in result)this.#deny();else if('current'in result)this.#publish({...result,sheetId:result.current.data.id,history:null,busy:null,issue:null});else this.#publish({...result,busy:null});
  }
  async history(l:Lease|null,next=false){if(!this.#browse(l)||!this.#state.current||next&&!this.#state.history?.hasMore)return;const current=this.#state.current,after=next?this.#state.history!.nextVersion:0;
    await this.#load('history',{},l,async get=>readSheetHistory(await get('/stock/receipt-sheets/'+current.data.id+'/history?after='+after),current,after),history=>this.#publish({history}));}
}
