import type { ShellContext } from '../shell/workspace.js';
import type { Data } from '../../platform/commands.js';
import { isUuid, record } from '../../stock/schema.js';
import { emptyReceiptInput, freeze, prepareReceipt, readReceiptCatalog, readReceiptHistory, readReceiptOptions, readReceiptSnapshot, receiptPayload,
  correctionInput, correctionPayload, prepareCorrection, readCorrectionOptions } from './client.js';
import type { CatalogItem, ReceiptEvent, ReceiptInput, ReceiptOptions, ReceiptSnapshot, CorrectionOptions } from './client.js';
import {boundedBytes,photoIntent,photoJson,readPhotoStatus,readPhotos} from './photos.js';
import type {ReceiptPhoto,PhotoStatus,PhotoIntent} from './photos.js';

type Lease = Readonly<object>;
type Phase = 'inactive' | 'closed' | 'editing' | 'confirming' | 'saving' | 'unknown' | 'applied' | 'conflict' | 'rejected' | 'denied' | 'disposed';
export type ReceiptState = Readonly<{ phase: Phase; input: ReceiptInput | null; options: ReceiptOptions | null;
  mode: 'initial' | 'correction'; correction: CorrectionOptions | null; historyMore: boolean; historyAfter: number;
  photos:PhotoState;
  query: string; products: readonly CatalogItem[]; hasMore: boolean; lookup: string; current: ReceiptSnapshot | null; history: readonly ReceiptEvent[];
  proposal: ReturnType<typeof prepareReceipt> | null; busy: 'options' | 'catalog' | 'read' | 'history' | null;
  errors: Readonly<Record<string, string>>; issue: string | null }>;
type PhotoState=Readonly<{phase:'closed'|'hashing'|'confirming'|'saving'|'unknown'|'settled'|'rejected'|'conflict';operation:'prepare'|'complete'|'link'|null;
  intent:PhotoIntent|null;receipt:ReceiptPhoto|null;status:PhotoStatus|null;items:readonly ReceiptPhoto[];hasMore:boolean;selected:ReceiptPhoto|null;url:string|null;issue:string|null;additionId:string|null;adding:boolean}>;
const blankPhotos=():PhotoState=>({phase:'closed',operation:null,intent:null,receipt:null,status:null,items:[],hasMore:false,selected:null,url:null,issue:null,additionId:null,adding:false});
type Pending = { controller: AbortController; invoked: boolean; write: boolean; wasUnknown: boolean; photo?:boolean };
const initial = (phase: Phase): ReceiptState => freeze({ phase, input: null, options: null, query: '', products: [], hasMore: false,
  lookup: '', current: null, history: [], proposal: null, busy: null, errors: {}, issue: null,mode:'initial',correction:null,historyMore:false,historyAfter:0,photos:blankPhotos() });
const hidden = initial('inactive');

// Actual mounted receipt consumer. Workspace alone owns verification, suspension and disposal.
// Input is memory-only; an invoked POST survives a same-scope pause solely as exact-byte recovery.
export class ReceiptSession {
  readonly actions;
  #state = hidden;
  #recovery: ReceiptState | null = null;
  #lease: Lease | null = null;
  #revision: number | null = null;
  #terminal = false;
  #pending: Pending | null = null;
  #listeners = new Set<() => void>();
  #rights: readonly string[];
  #canRead: boolean;
  #canWrite: boolean;
  #actorId: string;
  #photoBlob:Blob|null=null;
  #photoChain:object|null=null;
  constructor(context: ShellContext, private readonly denied: () => void, private readonly verified: () => number | null,
    private readonly request: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    this.#rights = Object.freeze([...context.access.permissions]);
    this.#actorId = context.actorId;
    this.#canRead = ['section.stock', 'stock.read'].every(r => this.#rights.includes(r)) &&
      (context.location.kind !== 'warehouse' || this.#rights.includes('stock.hidden.read'));
    this.#canWrite = this.#canRead && ['stock.intake', 'prices.write'].every(r => this.#rights.includes(r));
    const owner = this;
    this.actions = Object.freeze({ get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; },
      get canWrite() { return owner.#canWrite; }, get canPurchase() { return owner.#rights.includes('purchase.write'); }, subscribe: this.subscribe,
      get canCorrect() {return owner.#canRead && ['stock.intake','stock.correct'].every(r=>owner.#rights.includes(r));},
      correct:(lease:Lease|null)=>this.correct(lease), reloadCorrection:(lease:Lease|null)=>this.correct(lease,true),
      get canReadPhotos(){return owner.#canRead&&owner.#rights.includes('media.read');},
      get canWritePhotos(){return owner.#canRead&&['stock.intake','media.read','media.write'].every(r=>owner.#rights.includes(r));},
      photos:(lease:Lease|null,next=false)=>this.photos(lease,next),selectPhoto:(id:string,lease:Lease|null)=>this.selectPhoto(id,lease),
      photoStatus:(lease:Lease|null)=>this.photoStatus(lease),photoContent:(lease:Lease|null)=>this.photoContent(lease),
      photoFile:(file:Blob,lease:Lease|null)=>this.photoFile(file,lease),photoStep:(step:'complete'|'link',lease:Lease|null)=>this.photoStep(step,lease),
      photoConfirm:(lease:Lease|null)=>this.photoConfirm(lease),photoClear:(lease:Lease|null)=>this.photoClear(lease),
      photoAdd:(lease:Lease|null)=>this.photoAdd(lease),
      openNew: (lease: Lease | null) => this.openNew(lease), edit: (input: ReceiptInput, lease: Lease | null) => this.edit(input, lease),
      query: (value: string, lease: Lease | null) => this.query(value, lease), search: (next: boolean, lease: Lease | null) => this.search(next, lease),
      options: (lease: Lease | null) => this.options(lease), prepare: (lease: Lease | null) => this.prepare(lease), back: (lease: Lease | null) => this.back(lease),
      confirm: (lease: Lease | null) => this.confirm(lease), retry: (lease: Lease | null) => this.retry(lease), close: (lease: Lease | null) => this.close(lease),
      lookup: (value: string, lease: Lease | null) => this.lookup(value, lease), read: (lease: Lease | null) => this.read(lease),
      history: (lease: Lease | null, next=false) => this.history(lease,next) });
  }
  #live() { return !this.#terminal && !!this.#lease && this.#revision !== null && this.#revision === this.verified(); }
  #allowed(lease: Lease | null) { return !!lease && lease === this.#lease && this.#live() && this.#canRead; }
  get lease() { return this.#live() ? this.#lease : null; }
  get snapshot() { return this.#terminal || this.#live() ? this.#state : hidden; }
  subscribe = (listener: () => void) => { if (this.#terminal) return () => {}; this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #notify() { let failure: unknown; for (const listener of this.#listeners) { try { listener(); } catch (error) { failure ??= error; } } if (failure) throw failure; }
  #publish(patch: Partial<ReceiptState>) { this.#state = freeze({ ...this.#state, ...patch }); this.#notify(); }
  #dropPhotoUrl(){const url=this.#state.photos.url;if(url)URL.revokeObjectURL(url);}
  #photoPatch(patch:Partial<PhotoState>){this.#publish({photos:{...this.#state.photos,...patch}});}
  #photoLocked(){return ['hashing','confirming','saving','unknown'].includes(this.#state.photos.phase);}
  activate() {
    if (this.#terminal || this.#lease || !this.#canRead) return;
    const revision = this.verified(); if (revision === null) return;
    this.#revision = revision; this.#lease = Object.freeze({}); this.#state = this.#recovery ?? initial('closed'); this.#recovery = null; this.#notify();
  }
  suspend() {
    if (this.#terminal || !this.#lease) return;
    const pending = this.#pending;
    this.#photoChain=null;
    this.#dropPhotoUrl();
    this.#recovery = freeze({ ...this.#state, busy: null, products: [], hasMore: false, options: null, current: null, history: [],correction:null,historyMore:false,historyAfter:0,
      phase: pending?.write&&!pending.photo ? pending.invoked || pending.wasUnknown ? 'unknown' : 'confirming' : this.#state.phase,
      photos:{...this.#state.photos,url:null,status:null,items:[],hasMore:false,adding:false,
        phase:pending?.photo&&pending.write?(pending.invoked||pending.wasUnknown?'unknown':'confirming'):this.#state.photos.phase==='hashing'?'closed':this.#state.photos.phase},
      issue: pending?.write&&!pending.photo && pending.invoked ? 'unknown' : null });
    if(this.#recovery.photos.operation==='link'&&this.#recovery.photos.phase==='confirming')this.#recovery=freeze({...this.#recovery,photos:{...this.#recovery.photos,phase:'settled',intent:null,operation:'complete'}});
    if (this.#state.mode==='correction' && ['editing','confirming','saving','rejected'].includes(this.#recovery.phase)) this.#recovery=freeze({...this.#recovery,phase:'editing',proposal:null});
    this.#lease = null; this.#revision = null; this.#pending = null; this.#state = hidden; pending?.controller.abort(); this.#notify();
  }
  dispose() {
    if (this.#terminal) return;
    this.#dropPhotoUrl();this.#photoBlob=null;this.#photoChain=null;
    const pending = this.#pending; this.#terminal = true; this.#lease = null; this.#revision = null;
    this.#pending = null; this.#recovery = null; this.#state = initial('disposed'); pending?.controller.abort();
    try { this.#notify(); } finally { this.#listeners.clear(); }
  }
  #deny() { try { this.dispose(); } finally { this.denied(); } }
  #writeRight() {return this.#state.mode==='correction'?this.actions.canCorrect:this.#canWrite;}
  #editable(lease: Lease | null) { return this.#allowed(lease) && this.#writeRight() && this.#state.phase === 'editing' && !this.#pending; }
  async openNew(lease: Lease | null) {
    if (!this.#allowed(lease) || !this.#canWrite || !['closed', 'applied', 'rejected'].includes(this.#state.phase) || this.#pending||this.#photoLocked()) return;
    this.#dropPhotoUrl();this.#photoBlob=null;
    this.#state = freeze({ ...initial('editing'), input: emptyReceiptInput() }); this.#notify();
    if (this.#editable(lease)) await this.options(lease);
  }
  edit(input: ReceiptInput, lease: Lease | null) {
    if (!this.#editable(lease)) return;
    const before = this.#state; let copy: ReceiptInput;
    try { copy = structuredClone(input); } catch { return; }
    const empty = emptyReceiptInput();
    if (!record(copy) || Object.keys(copy).length !== Object.keys(empty).length || Object.keys(empty).some(k => !Object.hasOwn(copy, k)) ||
      Object.values(copy).some(v => typeof v !== 'string' || v.length > 2000) || !['existing', 'new'].includes(copy.productMode) ||
      !['units', 'packs'].includes(copy.quantityMode) || !['', 'piece', 'sheet', 'untracked'].includes(copy.unit) || !['', 'true', 'false'].includes(copy.estimate)) return;
    if (this.#editable(lease) && this.#state === before) this.#publish({ input: copy, errors: {}, issue: null, proposal: null });
  }
  query(value: string, lease: Lease | null) {
    if (!this.#editable(lease) || typeof value !== 'string' || value.length > 200) return;
    this.#publish({ query: value, products: [], hasMore: false, input: this.#state.input ? { ...this.#state.input, productId: '' } : null, issue: null });
  }
  async #get<T>(path: string, busy: ReceiptState['busy'], decode: (value: unknown) => T, accept: (value: T) => void, lease: Lease | null,photo=false) {
    if (!this.#allowed(lease) || this.#pending) return;
    const pending: Pending = this.#pending = { controller: new AbortController(), invoked: false, write: false, wasUnknown: false };
    try{this.#publish({ busy, issue: null });}catch(error){if(this.#pending===pending){this.#pending=null;this.#state=freeze({...this.#state,busy:null});}throw error;}
    if (this.#pending !== pending || !this.#allowed(lease)) return;
    const signal = AbortSignal.any([pending.controller.signal, AbortSignal.timeout(10000)]);
    let result: { data: T } | { error: string };
    try {
      const response = await this.request(path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal,...(photo?{redirect:'error' as const}:{}) }); signal.throwIfAborted();
      if(photo&&response.status!==200)void response.body?.cancel().catch(()=>{});
      if (response.status === 401 || response.status === 403) result = { error: 'denied' };
      else if (response.status === 404) result = { error: 'not_found' };
      else if (response.status !== 200) result = { error: 'unavailable' };
      else { const value: unknown = photo?await photoJson(response,signal):JSON.parse(await response.text()); signal.throwIfAborted(); result = { data: decode(value) }; }
    } catch { result = { error: signal.aborted ? 'unavailable' : 'invalid_response' }; }
    if (this.#pending !== pending || !this.#allowed(lease)) return;
    this.#pending = null;
    if ('error' in result) { if (result.error === 'denied') this.#deny(); else this.#publish(photo?{busy:null,photos:{...this.#state.photos,issue:result.error}}:{ busy: null, issue: result.error }); }
    else { this.#state = freeze({ ...this.#state, busy: null }); accept(result.data); }
  }
  async options(lease: Lease | null) { if (this.#editable(lease) && this.#state.mode==='initial') await this.#get('/stock/receipts/options', 'options', readReceiptOptions, options => this.#publish({ options }), lease); }
  async correct(lease:Lease|null,reload=false) {
    if (!this.#allowed(lease) || !this.actions.canCorrect || this.#pending || this.#photoLocked() || !['applied','conflict',...(reload?['editing','rejected']:[])].includes(this.#state.phase))return;
    const id=this.#state.current?.data.id??this.#state.lookup;
    if (!isUuid(id))return;
    this.#dropPhotoUrl();this.#photoBlob=null;
    // Explicit fresh base removes stale proposal before IO, but retains raw correction input.
    this.#publish({mode:'correction',phase:'editing',proposal:null,correction:null,options:null,errors:{},issue:null,photos:blankPhotos()});
    if (!this.#editable(lease))return;
    await this.#get('/stock/receipts/'+id+'/correction-options','options',v=>readCorrectionOptions(v,id),correction=>this.#publish({
      correction,options:correction,current:correction,input:reload&&this.#state.input?this.#state.input:correctionInput(correction.data),history:[],historyMore:false,historyAfter:0}),lease);
  }
  async search(next: boolean, lease: Lease | null) {
    if (!this.#editable(lease) || next && !this.#state.hasMore) return;
    const after = next ? this.#state.products.at(-1)?.id ?? '' : '', query = this.#state.query;
    await this.#get('/stock/receipts/catalog?search=' + encodeURIComponent(query) + '&after=' + encodeURIComponent(after), 'catalog', readReceiptCatalog,
      page => this.#publish({ products: page.products, hasMore: page.hasMore, input: this.#state.input ? { ...this.#state.input, productId: '' } : null }), lease);
  }
  prepare(lease: Lease | null) {
    if (!this.#editable(lease) || !this.#state.input) return;
    const before = this.#state, result = before.mode==='correction'?correctionPayload(before.input!,before.correction,this.#rights):receiptPayload(before.input!, before.options, before.products, this.#rights);
    if (!this.#editable(lease) || before !== this.#state) return;
    if (!result.payload) { this.#publish({ errors: result.errors }); return; }
    const proposal = before.mode==='correction'?prepareCorrection(result.payload,before.correction!):prepareReceipt(result.payload);
    if (this.#editable(lease) && before === this.#state) this.#publish({ phase: 'confirming', proposal, errors: {}, issue: null });
  }
  back(lease: Lease | null) { if (this.#allowed(lease) && !this.#pending && ['confirming', 'rejected'].includes(this.#state.phase)) this.#publish({ phase: 'editing', proposal: null, issue: null }); }
  close(lease: Lease | null) {
    if (!this.#allowed(lease) || this.#pending || this.#photoLocked() || ['saving', 'unknown'].includes(this.#state.phase)) return;
    this.#dropPhotoUrl();this.#photoBlob=null;
    this.#state = initial('closed'); this.#notify();
  }
  confirm(lease: Lease | null) { return this.#state.phase === 'confirming' ? this.#send(lease) : Promise.resolve(); }
  retry(lease: Lease | null) { return this.#state.phase === 'unknown' ? this.#send(lease) : Promise.resolve(); }
  async #send(lease: Lease | null) {
    if (!this.#allowed(lease) || !this.#writeRight() || this.#pending || !this.#state.proposal) return;
    const proposal = this.#state.proposal, wasUnknown = this.#state.phase === 'unknown';
    const pending: Pending = this.#pending = { controller: new AbortController(), invoked: false, write: true, wasUnknown };
    try{this.#publish({ phase: 'saving', issue: null });}catch(error){if(this.#pending===pending){this.#pending=null;this.#state=freeze({...this.#state,phase:wasUnknown?'unknown':'confirming'});}throw error;}
    if (this.#pending !== pending || !this.#allowed(lease)) return;
    const signal = AbortSignal.any([pending.controller.signal, AbortSignal.timeout(10000)]);
    let result: { outcome: 'applied' | 'conflict'; current: ReceiptSnapshot } | { outcome: 'denied' | 'unknown' | 'rejected'; issue: string };
    try {
      signal.throwIfAborted(); pending.invoked = true;
      const correcting=proposal.command.type==='stock.receipt.correct';
      const response = await this.request(correcting?'/stock/receipts/correction/commands':'/stock/receipts/commands', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body: proposal.body, signal }); signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) result = { outcome: 'denied', issue: 'denied' };
      else {
        const value: unknown = JSON.parse(await response.text()); signal.throwIfAborted();
        if (!record(value)) throw Error('invalid_response');
        if (response.status === 400 && value.error === 'VALIDATION_ERROR' || response.status === 409 && value.error === 'IDEMPOTENCY_MISMATCH')
          result = { outcome: wasUnknown ? 'unknown' : 'rejected', issue: value.error as string };
        else {
          const applied = response.status === 200 && value.outcome === 'applied', conflict = response.status === 409 && value.outcome === 'version_conflict';
          if ((!applied && !conflict) || value.commandId !== proposal.command.commandId || value.objectId !== proposal.command.objectId) throw Error('invalid_response');
          const current = readReceiptSnapshot({ version: value.version, data: value.data }, proposal.command.objectId), d = current.data, p = proposal.command.payload;
          const sameQuantity = Object.keys(d.quantity).length === Object.keys(p.quantity as Data).length &&
            Object.keys(d.quantity).every(key => d.quantity[key] === (p.quantity as Data)[key]);
          if (applied && (current.version !== proposal.command.expectedVersion+1 || d.goodUnits !== p.goodUnits || d.defectUnits !== p.defectUnits || !sameQuantity ||
            (!correcting && (d.actorId!==this.#actorId || d.commandId!==proposal.command.commandId || d.retailPriceMinor!==p.retailPriceMinor || d.receivedAt!==p.receivedAt || d.productId!==(p.product as Data).id)))) throw Error('invalid_response');
          if(applied&&correcting){const base=proposal.base?.data;if(!base||d.receiptVersion!==base.receiptVersion+1||
            ['id','lotId','productId','receivedAt','retailPriceMinor','purchasePriceMinor','actorId','commandId','createdAt'].some(key=>d[key as keyof typeof d]!==base[key as keyof typeof base])||
            JSON.stringify(d.product)!==JSON.stringify(base.product))throw Error('invalid_response');}
          result = { outcome: applied ? 'applied' : 'conflict', current };
        }
      }
    } catch { result = { outcome: 'unknown', issue: 'unknown' }; }
    if (this.#pending !== pending || !this.#allowed(lease)) return;
    this.#pending = null;
    if (result.outcome === 'denied') this.#deny();
    else if ('current' in result) this.#publish({ phase: result.outcome, current: result.current, lookup: result.current.data.id, issue: null,correction:null,history:[],historyMore:false,historyAfter:0 });
    else this.#publish({ phase: result.outcome, issue: result.issue });
  }
  lookup(value: string, lease: Lease | null) {
    if (!this.#allowed(lease) || this.#pending || this.#photoLocked() || !['closed', 'applied', 'conflict'].includes(this.#state.phase) || typeof value !== 'string' || value.length > 36) return;
    this.#dropPhotoUrl();this.#photoBlob=null;this.#publish({ lookup: value, current: null, history: [], issue: null,photos:blankPhotos() });
  }
  async read(lease: Lease | null) {
    if (!this.#allowed(lease) || this.#pending || this.#photoLocked() || !['closed', 'applied', 'conflict'].includes(this.#state.phase)) return;
    const id = this.#state.lookup;
    if (!isUuid(id)) { this.#publish({ issue: 'invalid_id' }); return; }
    await this.#get('/stock/receipts/' + id, 'read', value => readReceiptSnapshot(value, id), current => this.#publish({ phase: 'applied', current, history: [] }), lease);
  }
  async history(lease: Lease | null,next=false) {
    if (!this.#allowed(lease) || this.#pending || !this.#state.current || !['applied', 'conflict'].includes(this.#state.phase)) return;
    if(next&&!this.#state.historyMore)return;
    const id = this.#state.current.data.id,after=next?this.#state.historyAfter:0,prior=next?this.#state.history:[];
    await this.#get('/stock/receipts/' + id + '/history?after='+after, 'history', value => readReceiptHistory(value, id,after), page => this.#publish({ history:[...prior,...page.events],historyMore:page.hasMore,historyAfter:page.nextVersion }), lease);
  }
  #photoAllowed(lease:Lease|null,write=false){return this.#allowed(lease)&&(write?this.actions.canWritePhotos:this.actions.canReadPhotos)&&this.#state.phase==='applied';}
  async photos(lease:Lease|null,next=false){
    if(!this.#photoAllowed(lease)||this.#photoLocked()||!this.#state.current||next&&!this.#state.photos.hasMore)return;
    const id=this.#state.current.data.id,after=next?this.#state.photos.items.at(-1)?.id??'':'';
    this.#dropPhotoUrl();this.#photoPatch({url:null,status:null,selected:null});
    if(!this.#photoAllowed(lease))return;
    await this.#get('/stock/receipts/'+id+'/photos?after='+after,'read',v=>readPhotos(v,id,after),page=>this.#photoPatch({items:page.photos,hasMore:page.hasMore}),lease,true);
  }
  selectPhoto(id:string,lease:Lease|null){
    if(!this.#photoAllowed(lease)||this.#pending||this.#photoLocked())return;
    const selected=this.#state.photos.items.find(p=>p.id===id);if(!selected)return;
    this.#dropPhotoUrl();this.#photoPatch({selected,url:null,status:null,issue:null});
  }
  async photoStatus(lease:Lease|null,upload?:ReceiptPhoto){
    if(!this.#photoAllowed(lease)||this.#pending||this.#photoLocked())return;
    const expected=upload??this.#state.photos.selected??this.#state.photos.receipt;if(!expected)return;
    this.#photoPatch({status:null,issue:null});if(!this.#photoAllowed(lease))return;
    await this.#get('/media/'+expected.id+'/status','read',v=>readPhotoStatus(v,expected),status=>this.#photoPatch({status}),lease,true);
  }
  async photoContent(lease:Lease|null){
    if(!this.#photoAllowed(lease)||this.#pending||this.#photoLocked())return;
    const expected=this.#state.photos.selected??this.#state.photos.receipt;if(!expected)return;
    this.#dropPhotoUrl();
    const p:Pending=this.#pending={controller:new AbortController(),invoked:false,write:false,wasUnknown:false,photo:true};
    try{this.#publish({busy:'read',photos:{...this.#state.photos,url:null,issue:null}});}catch(error){if(this.#pending===p){this.#pending=null;this.#state=freeze({...this.#state,busy:null});}throw error;}if(this.#pending!==p||!this.#photoAllowed(lease))return;
    const signal=AbortSignal.any([p.controller.signal,AbortSignal.timeout(10000)]);
    let blob:Blob|null=null,error:string|null=null;
    try{const response=await this.request('/media/'+expected.id+'/content/stock-receipt/'+expected.targetId,{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',signal});signal.throwIfAborted();
      if(response.status===401||response.status===403)error='denied';else if(response.status!==200)error=response.status===404?'not_found':'unavailable';
      else{if(response.headers.get('content-type')?.split(';')[0]?.trim()!=='image/webp')throw Error();const bytes=await boundedBytes(response,signal,10*1024*1024);signal.throwIfAborted();
        if(bytes.length<12||String.fromCharCode(...bytes.slice(0,4))!=='RIFF'||String.fromCharCode(...bytes.slice(8,12))!=='WEBP'||new DataView(bytes.buffer).getUint32(4,true)+8!==bytes.length)throw Error();
        blob=new Blob([bytes],{type:'image/webp'});}
    }catch{error='unavailable';}
    if(this.#pending!==p||!this.#photoAllowed(lease))return;this.#pending=null;
    if(error==='denied'){this.#deny();return;}
    const url=blob?URL.createObjectURL(blob):null;
    if(!this.#photoAllowed(lease)){if(url)URL.revokeObjectURL(url);return;}
    this.#publish({busy:null,photos:{...this.#state.photos,url,issue:error}});
  }
  async photoFile(file:Blob,lease:Lease|null){
    if(!this.#photoAllowed(lease,true)||this.#pending||this.#photoLocked()||!this.#state.current)return;
    const target=this.#state.current.data.id,p:Pending=this.#pending={controller:new AbortController(),invoked:false,write:false,wasUnknown:false,photo:true};
    this.#dropPhotoUrl();this.#photoBlob=null;try{this.#photoPatch({...blankPhotos(),phase:'hashing'});}catch(error){if(this.#pending===p){this.#pending=null;this.#state=freeze({...this.#state,photos:blankPhotos()});}throw error;}
    if(this.#pending!==p||!this.#photoAllowed(lease,true))return;
    try{const blob=Blob.prototype.slice.call(file,0);if(blob.size<12||blob.size>10*1024*1024)throw Error();
      const bytes=await blob.arrayBuffer();p.controller.signal.throwIfAborted();const header=new Uint8Array(bytes);
      if(header[0]!==255||header[1]!==216||header[2]!==255)throw Error();
      const digest=await crypto.subtle.digest('SHA-256',bytes);p.controller.signal.throwIfAborted();
      if(this.#pending!==p||!this.#photoAllowed(lease,true))return;
      const hash=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join(''),intent=photoIntent('media.prepare',crypto.randomUUID(),target,{bytes:blob.size,hash});
      this.#photoBlob=blob;this.#pending=null;this.#photoPatch({phase:'confirming',operation:'prepare',intent,issue:null});
    }catch(error){if(this.#pending===p&&this.#photoAllowed(lease,true)){this.#pending=null;this.#photoPatch({phase:'closed',issue:'invalid_file'});}else if(this.#photoAllowed(lease,true)&&this.#state.photos.phase==='confirming')throw error;}
  }
  photoStep(step:'complete'|'link',lease:Lease|null){
    if(!this.#photoAllowed(lease,true)||this.#pending||this.#photoLocked())return;
    const s=this.#state.photos,status=s.status;
    if(step==='complete'&&s.operation==='prepare'&&s.receipt?.recordedState==='pending'&&this.#photoBlob&&(!status||status.recordedState==='pending'&&status.availability==='pending'))this.#photoPatch({phase:'confirming',operation:'complete',status:null,issue:null});
    else if(step==='link'&&status?.recordedState==='ready'&&status.version===2&&status.availability==='available')this.#photoPatch({phase:'confirming',operation:'link',intent:photoIntent('media.link',status.id,status.targetId),issue:null});
  }
  photoClear(lease:Lease|null){if(!this.#photoAllowed(lease)||this.#pending||this.#state.photos.phase==='unknown')return;
    this.#dropPhotoUrl();this.#photoBlob=null;this.#photoChain=null;this.#photoPatch(blankPhotos());}
  // One explicit florist intent owns the technical prepare/upload/status/link sequence.
  // Only THIS invocation may advance; suspend, replacement,409 or unknown stop it.
  async photoAdd(lease:Lease|null){
    if(!this.#photoAllowed(lease,true)||this.#pending||this.#photoChain)return;
    const before=this.#state.photos,id=before.additionId??before.intent?.command.commandId;
    if(!id||!['confirming','unknown','settled','conflict'].includes(before.phase))return;
    if(before.phase==='conflict'&&!(before.status?.recordedState==='ready'&&before.status.availability==='available'&&before.status.id===before.receipt?.id))return;
    const chain=this.#photoChain=Object.freeze({});
    const live=()=>this.#photoChain===chain&&this.#photoAllowed(lease,true)&&this.#state.photos.additionId===id;
    try{
      this.#photoPatch({additionId:id,adding:true});if(!live())return;
      if(before.phase==='conflict'){
        // A fresh explicit status and another explicit Add are required after409.
        this.photoStep('link',lease);if(live()&&this.#state.photos.phase==='confirming')await this.photoConfirm(lease);return;
      }
      if(['confirming','unknown'].includes(before.phase))await this.photoConfirm(lease);
      if(!live()||this.#state.photos.phase!=='settled')return;
      if(this.#state.photos.receipt?.recordedState==='pending'){
        this.photoStep('complete',lease);if(!live()||this.snapshot.photos.phase!=='confirming')return;
        await this.photoConfirm(lease);
      }
      if(!live()||this.#state.photos.phase!=='settled'||this.#state.photos.receipt?.recordedState!=='ready')return;
      const upload=this.#state.photos.receipt!;await this.photoStatus(lease,upload);
      if(!live()||this.#state.photos.status?.id!==upload.id||this.#state.photos.status.recordedState!=='ready'||this.#state.photos.status.availability!=='available')return;
      this.photoStep('link',lease);if(live()&&this.snapshot.photos.phase==='confirming')await this.photoConfirm(lease);
    }finally{if(this.#photoChain===chain){this.#photoChain=null;if(this.#photoAllowed(lease,true))this.#photoPatch({adding:false});}}
  }
  async photoConfirm(lease:Lease|null){
    if(!this.#photoAllowed(lease,true)||this.#pending||!['confirming','unknown'].includes(this.#state.photos.phase))return;
    const before=this.#state.photos,intent=before.intent,operation=before.operation;if(!intent||!operation||operation==='complete'&&!this.#photoBlob)return;
    const p:Pending=this.#pending={controller:new AbortController(),invoked:false,write:true,wasUnknown:before.phase==='unknown',photo:true};
    try{this.#photoPatch({phase:'saving',issue:null});}catch(error){if(this.#pending===p){this.#pending=null;this.#state=freeze({...this.#state,photos:before});}throw error;}if(this.#pending!==p||!this.#photoAllowed(lease,true))return;
    const signal=AbortSignal.any([p.controller.signal,AbortSignal.timeout(10000)]);
    let result:PhotoState;
    try{signal.throwIfAborted();p.invoked=true;
      const response=await this.request(operation==='complete'?'/media/'+intent.command.objectId+'/content':'/media/commands',{method:operation==='complete'?'PUT':'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal,
        headers:{'content-type':operation==='complete'?'application/octet-stream':'application/json'},body:operation==='complete'?this.#photoBlob:intent.body});signal.throwIfAborted();
      if(response.status===401||response.status===403){if(this.#pending===p&&this.#photoAllowed(lease,true))this.#deny();return;}
      const value=await photoJson(response,signal);signal.throwIfAborted();if(!record(value))throw Error();
      const rejected:Record<number,readonly string[]>={400:['VALIDATION_ERROR','FILE_SIZE_MISMATCH','REQUEST_REJECTED'],404:['NOT_FOUND'],409:['IDEMPOTENCY_MISMATCH'],413:['FILE_TOO_LARGE','REQUEST_REJECTED'],415:['ENCODING_REJECTED','REQUEST_REJECTED']};
      if(typeof value.error==='string'&&rejected[response.status]?.includes(value.error))result={...before,phase:p.wasUnknown?'unknown':'rejected',issue:value.error};
      else{const applied=response.status===200&&value.outcome==='applied',conflict=response.status===409&&value.outcome==='version_conflict';
        if(!applied&&!conflict||!isUuid(value.commandId)||operation!=='complete'&&value.commandId!==intent.command.commandId||value.objectId!==intent.command.objectId||!record(value.data)||value.data.targetKind!=='stock-receipt')throw Error();
        const targetId=operation==='prepare'?intent.command.payload.targetId as string:(before.receipt??before.status??before.selected)!.targetId;
        // Command metadata is a durable receipt, NOT a current availability check.
        const photo=readPhotoStatus({...value.data,availability:value.data.state==='pending'?'pending':value.data.state==='expired'?'expired':'available',expiresAt:value.data.state==='linked'?null:0},
          {id:intent.command.objectId,targetId,recordedState:'pending',version:1});
        const expected=operation==='prepare'?1:operation==='complete'?2:3;
        if(value.version!==photo.version||applied&&(photo.version!==expected||photo.recordedState!==({prepare:'pending',complete:'ready',link:'linked'})[operation])||conflict&&photo.version<expected)throw Error();
        if(applied&&operation==='link'&&before.status&&(photo.width!==before.status.width||photo.height!==before.status.height||photo.bytes!==before.status.bytes))throw Error();
        result={...before,phase:applied?'settled':'conflict',receipt:photo,selected:photo,status:null,issue:null};}
    }catch{result={...before,phase:'unknown',issue:'unknown'};}
    if(this.#pending!==p||!this.#photoAllowed(lease,true))return;this.#pending=null;this.#photoPatch(result);
  }
}
