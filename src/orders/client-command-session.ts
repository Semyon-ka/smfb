import type { ShellContext } from '../ui/shell/workspace.js';
import { exact, isUuid } from '../customers/schema.js';
import { orderClientScope as scope } from './client-scope.js';
import { OrderReads, OrderReadError } from './client-reads.js';
import { OrderCommandTransport, prepareCreateOrder, prepareCancelOrder } from './client.js';
import type { PreparedOrderCommand, OrderCommandOutcome, OrderSnapshot } from './client.js';
import type { VerifiedOrderScope } from './client-session.js';
import {copyRecipientInput,prepareRecipientCommand,RecipientCommandTransport} from './validation/recipient-client.js';
import type {RecipientCurrent,RecipientReceipt,PreparedRecipientCommand,RecipientCommandOutcome} from './validation/recipient-client.js';
import type {RecipientInput} from './validation/recipient.js';

type Lease = Readonly<object>;
type Phase = 'inactive' | 'closed' | 'loading' | 'editing' | 'confirming' | 'saving' | 'unknown' |
  'not_sent' | 'needs_reload' | 'applied' | 'conflict' | 'rejected' | 'error' | 'denied' | 'disposed';
type Issue = 'validation' | 'unavailable' | 'not_found' | 'unknown' | 'VALIDATION_ERROR' | 'NOT_FOUND' | 'IDEMPOTENCY_MISMATCH';
export type OrderCancelInput = Readonly<{ reason: string; comment: string }>;
type RecipientEdit=Readonly<{base:RecipientCurrent|null;input:RecipientInput|null;receipt:RecipientReceipt|null;automatic?:true;decision?:boolean}>;
export type OrderCommandState = Readonly<{ phase: Phase; id: string | null; base: OrderSnapshot | null;
  input: OrderCancelInput | null; proposal: PreparedOrderCommand | PreparedRecipientCommand | null; receipt: OrderSnapshot | null; issue: Issue | null;
  recipient?:RecipientEdit }>;
type Pending = { controller: AbortController; invoked: boolean; previouslyUnknown: boolean; turn: number };
const blank = (phase: Phase): OrderCommandState => Object.freeze({ phase, id: null, base: null, input: null, proposal: null, receipt: null, issue: null });
const hidden = blank('inactive');
const emptyInput: OrderCancelInput = Object.freeze({ reason: '', comment: '' });
const emptyRecipient:RecipientInput=Object.freeze({isCustomer:null,name:'',phone:'',contactViaCustomer:false,fulfilment:null,address:'',addressToConfirm:false});
const recipientPart=(input:RecipientInput|null,automatic?:true):RecipientEdit=>Object.freeze({base:null,input,receipt:null,...automatic?{automatic}: {}});
const sameRecipient=(a:RecipientInput,b:RecipientInput)=>Object.keys(a).every(key=>
 a.isCustomer===true&&b.isCustomer===true&&(key==='name'||key==='phone')||a[key as keyof RecipientInput]===b[key as keyof RecipientInput]);
function copyCancelInput(input: unknown): OrderCancelInput {
  const raw: unknown = structuredClone(input);
  if (!exact(raw, ['reason', 'comment']) || typeof raw.reason !== 'string' || typeof raw.comment !== 'string' ||
      raw.reason.length > 10000 || raw.comment.length > 10000) throw new Error('INVALID_ORDER_CANCEL_INPUT');
  // Structural/memory bound only. Preserve unfinished/invalid text until explicit prepare.
  return Object.freeze({ reason: raw.reason, comment: raw.comment });
}

// Unmounted memory-only owner. Lifecycle caller supplies verified full scope/revision.
// No automatic IO/retry; POST receipts are historical, never fresh cancellation bases.
export class OrderCommandSession {
  readonly actions;
  #scope: ReturnType<typeof scope>;
  #reads: OrderReads;
  #commands: OrderCommandTransport;
  #recipientCommands:RecipientCommandTransport;
  #active = false;
  #revision: number | null = null;
  #lease: Lease | null = null;
  #terminal: 'denied' | 'disposed' | null = null;
  #state = hidden;
  #recovery: OrderCommandState | null = null;
  #pending: Pending | null = null;
  #turn = 0;
  #readingScope = false;
  #listeners = new Set<() => void>();
  constructor(context: ShellContext, private readonly denied: () => void,
    private readonly verified: () => VerifiedOrderScope | null,
    fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    this.#scope = scope(context); this.#reads = new OrderReads(fetcher); this.#commands = new OrderCommandTransport(fetcher);
    this.#recipientCommands=new RecipientCommandTransport(fetcher);
    const owner = this;
    this.actions = Object.freeze({ get snapshot() { return owner.snapshot; }, get lease() { return owner.lease; },
      subscribe: this.subscribe, create: (customerId: unknown, lease: Lease | null) => this.create(customerId, lease),
      open: (id: string, lease: Lease | null) => this.open(id, lease), reload: (lease: Lease | null) => this.reload(lease),
      setCancelInput: (input: unknown, lease: Lease | null) => this.setCancelInput(input, lease),
      prepareCancelInput: (lease: Lease | null) => this.prepareCancelInput(lease),
      prepareCancel: (reason: unknown, comment: unknown, lease: Lease | null) => this.prepareCancel(reason, comment, lease),
      get canWriteRecipient(){return owner.canCreate;},
      openRecipient:(id:string,lease:Lease|null)=>this.openRecipient(id,lease),
      setRecipientInput:(input:unknown,lease:Lease|null)=>this.setRecipientInput(input,lease),
      changeRecipientInput:(input:unknown,lease:Lease|null)=>this.changeRecipientInput(input,lease),
      useRecipientCurrent:(lease:Lease|null)=>this.useRecipientCurrent(lease),
      saveRecipient:(lease:Lease|null)=>this.saveRecipient(lease),
      back: (lease: Lease | null) => this.back(lease), close: (lease: Lease | null) => this.close(lease),
      confirm: (lease: Lease | null) => this.confirm(lease), retry: (lease: Lease | null) => this.retry(lease) });
  }
  get canCreate(): boolean { return this.#scope.canCreate; }
  get canCancel(): boolean { return this.#scope.canCancel; }
  #sync(): Readonly<{ key: string; revision: number }> | null {
    if (this.#terminal || this.#readingScope) return null;
    const turn = this.#turn; let current: Readonly<{ key: string; revision: number }> | null = null;
    this.#readingScope = true;
    try { const value = this.verified(), revision = value?.revision;
      if (value && revision !== undefined && Number.isSafeInteger(revision) && revision >= 0)
        current = { key: scope(value.context).key, revision }; }
    catch { /* Unverified/malformed context is fail-closed. */ }
    finally { this.#readingScope = false; }
    if (this.#terminal || this.#turn !== turn) return null;
    if (current && current.key !== this.#scope.key) { this.dispose(); return null; }
    if (this.#active && (!current || this.#revision !== current.revision)) {
      this.suspend(); if (this.#turn !== turn + 1) return null;
    }
    return current;
  }
  #allowed(lease: Lease | null): boolean {
    return !!this.#sync() && !!lease && lease === this.#lease && this.#active && !this.#terminal && this.#scope.canRead;
  }
  get lease(): Lease | null { return this.#sync() && this.#active ? this.#lease : null; }
  get snapshot(): OrderCommandState {
    if (this.#terminal) return this.#state;
    const current = this.#sync(); return this.#terminal ? this.#state : current && this.#active ? this.#state : hidden;
  }
  subscribe = (listener: () => void) => {
    if (this.#terminal === 'disposed') return () => {};
    this.#listeners.add(listener); return () => { this.#listeners.delete(listener); };
  };
  #notify(turn: number): void { for (const listener of this.#listeners) { if (this.#turn !== turn) break; listener(); } }
  #publish(state: OrderCommandState): void { this.#state = Object.freeze(state); this.#notify(++this.#turn); }
  activate(): void {
    const current = this.#sync(); if (!current || this.#terminal || this.#active) return;
    const turn = this.#turn, again = this.#sync();
    if (!again || this.#turn !== turn || again.key !== current.key || again.revision !== current.revision) return;
    if (!this.#scope.canRead) { this.#deny(); return; }
    const state = this.#recovery ?? blank('closed'); this.#recovery = null;
    this.#active = true; this.#revision = current.revision; this.#lease = Object.freeze({}); this.#publish(state);
  }
  suspend(): void {
    if (!this.#active || this.#terminal) return;
    const pending = this.#pending, turn = ++this.#turn, s = this.#state;
    const uncertain = s.phase === 'unknown' || s.phase === 'saving' && (pending?.invoked || pending?.previouslyUnknown);
    // Keep only exact unresolved command intent or read target. Never revive fresh DTOs.
    this.#recovery = uncertain ? Object.freeze({ ...blank('unknown'), id: s.id, input: s.input, proposal: s.proposal, issue: 'unknown' }) :
      (s.phase === 'not_sent' || s.phase === 'saving') && s.proposal?.command.type === 'order.create' ?
        Object.freeze({ ...blank('not_sent'), id: s.id, proposal: s.proposal }) :
        s.id ? Object.freeze({ ...blank('needs_reload'), id: s.id, input: s.input }) : blank('closed');
    if(s.recipient)this.#recovery=Object.freeze({...this.#recovery,recipient:recipientPart(s.recipient.input,s.recipient.automatic)});
    this.#active = false; this.#revision = null; this.#lease = null; this.#pending = null; this.#state = hidden;
    pending?.controller.abort(); if (this.#turn === turn) this.#notify(turn);
  }
  #erase(phase: 'denied' | 'disposed'): void {
    const pending = this.#pending, turn = ++this.#turn;
    this.#terminal = phase; this.#active = false; this.#revision = null; this.#lease = null;
    this.#pending = null; this.#recovery = null; this.#state = blank(phase);
    pending?.controller.abort(); if (this.#turn === turn) this.#notify(turn);
  }
  dispose(): void { if (this.#terminal === 'disposed') return; try { this.#erase('disposed'); } finally { this.#listeners.clear(); } }
  #deny(): void { if (this.#terminal) return; try { this.#erase('denied'); } finally { this.denied(); } }
  #live(pending: Pending, lease: Lease | null): boolean {
    return this.#pending === pending && this.#allowed(lease) && this.#pending === pending && this.#turn === pending.turn;
  }
  #begin(state: OrderCommandState, lease: Lease | null): Pending | null {
    const before = this.#state;
    const pending: Pending = { controller: new AbortController(), invoked: false, previouslyUnknown: before.phase === 'unknown', turn: ++this.#turn };
    this.#pending = pending; this.#state = Object.freeze(state);
    try { this.#notify(pending.turn); }
    catch (error) {
      if (this.#live(pending, lease)) {
        const latest=this.#state.recipient;
        this.#pending = null;
        this.#state = before.recipient?.automatic&&latest?.automatic ? Object.freeze({...before,
          recipient:Object.freeze({...before.recipient,input:latest.input})}) : before;
        this.#turn++; pending.controller.abort();
      }
      throw error; // No transport invocation; observer errors are not HTTP outcomes.
    }
    return this.#live(pending, lease) ? pending : null;
  }
  async create(customerId: unknown, lease: Lease | null): Promise<void> {
    const before = this.#state;
    if (!this.#allowed(lease) || !this.canCreate || this.#state !== before || before.phase !== 'closed') return;
    let proposal: PreparedOrderCommand;
    try { proposal = prepareCreateOrder({ actorId: this.#scope.actorId, locationId: this.#scope.locationId }, customerId); }
    catch { if (this.#allowed(lease) && this.#state === before) this.#publish({ ...before, issue: 'validation' }); return; }
    if (!this.#allowed(lease) || this.#state !== before) return;
    // Internal pre-invocation intent: saving notification and send happen in this same action.
    this.#state = Object.freeze({ ...blank('not_sent'), id: proposal.command.objectId, proposal });
    await this.#send(lease);
  }
  async open(id: string, lease: Lease | null): Promise<void> {
    const before = this.#state;
    if (this.#allowed(lease) && this.#state === before && before.phase === 'closed' && isUuid(id)) await this.#load(id, lease);
  }
  async openRecipient(id:string,lease:Lease|null):Promise<void>{
    const before=this.#state;
    if(this.#allowed(lease)&&this.#state===before&&before.phase==='closed'&&isUuid(id))await this.#loadRecipient(id,lease);
  }
  async reload(lease: Lease | null): Promise<void> {
    const before = this.#state;
    if (!this.#allowed(lease) || this.#state !== before || !before.id ||
        !['editing', 'needs_reload', 'applied', 'conflict', 'rejected', 'error'].includes(before.phase)) return;
    if(before.recipient)await this.#loadRecipient(before.id,lease,before.phase==='applied'&&!before.recipient.automatic?null:before.recipient.input,before.recipient.automatic);
    else await this.#load(before.id, lease, before.phase === 'applied' ? null : before.input);
  }
  async #loadRecipient(id:string,lease:Lease|null,input:RecipientInput|null=null,automatic?:true,acknowledgedVersion?:number):Promise<void>{
    const previous=this.#state.recipient;
    const pending=this.#begin({...blank('loading'),id,recipient:Object.freeze({...recipientPart(input,automatic),base:automatic?previous?.base??null:null})},lease);if(!pending)return;
    let next:OrderCommandState;
    try{pending.invoked=true;const base=await this.#reads.recipient(id,pending.controller.signal);
      if(!this.#live(pending,lease))return;
      const raw=(automatic?this.#state.recipient?.input:input)??(this.canCreate&&base.order.data.stage==='draft'?base.recipient?.input??emptyRecipient:null);
      const different=!!raw&&(!base.recipient||!sameRecipient(raw,base.recipient.input));
      next={...blank('editing'),id,base:base.order,recipient:Object.freeze({base,input:raw,receipt:null,...automatic?{automatic,
        decision:different&&(acknowledgedVersion===undefined||base.order.version!==acknowledgedVersion)}:{}})};
    }catch(error){
      if(!this.#live(pending,lease))return;
      if(error instanceof OrderReadError&&error.code==='denied'){this.#deny();return;}
      next={...blank('error'),id,recipient:Object.freeze({...recipientPart(automatic?this.#state.recipient?.input??input:input,automatic),base:automatic?previous?.base??null:null}),issue:error instanceof OrderReadError&&error.code==='not_found'?'not_found':'unavailable'};
    }
    if(!this.#live(pending,lease))return;this.#pending=null;this.#publish(next);
  }
  async changeRecipientInput(input:unknown,lease:Lease|null):Promise<void>{
    const before=this.#state,r=before.recipient;
    if(!this.#allowed(lease)||!this.canCreate||this.#state!==before||!r?.base||!r.input||r.base.order.data.stage!=='draft'||
      !['editing','saving','loading','unknown','conflict','rejected','error','needs_reload'].includes(before.phase)||
      before.phase!=='editing'&&!r.automatic)return;
    let value:RecipientInput;try{value=copyRecipientInput(input);}catch{return;}
    if(!this.#allowed(lease)||this.#state!==before)return;
    const next={...before,recipient:Object.freeze({...r,input:value,automatic:true as const})};
    // Raw changes may accompany this recipient request, but cannot replace its proposal or
    // borrow a create/cancel lane. Advance only this pending recipient publication token.
    const pending=this.#pending;
    if(pending&&r.automatic&&['saving','loading'].includes(before.phase)){
      const turn=++this.#turn;pending.turn=turn;this.#state=Object.freeze(next);this.#notify(turn);
    }else this.#publish(next);
    if(this.#allowed(lease)&&this.#state===next&&next.phase==='editing'&&!r.decision&&
      (!r.base.recipient||!sameRecipient(value,r.base.recipient.input)))await this.saveRecipient(lease);
  }
  useRecipientCurrent(lease:Lease|null):boolean{
    const before=this.#state,r=before.recipient;
    if(!this.#allowed(lease)||this.#state!==before||before.phase!=='editing'||!r?.automatic||!r.decision||!r.base)return false;
    const next={...before,recipient:Object.freeze({...r,input:r.base.recipient?.input??emptyRecipient,decision:false}),issue:null};
    this.#publish(next);return this.#allowed(lease)&&this.#state===next;
  }
  setRecipientInput(input:unknown,lease:Lease|null):boolean{
    const before=this.#state,r=before.recipient;
    if(!this.#allowed(lease)||!this.canCreate||this.#state!==before||before.phase!=='editing'||!r?.base||r.base.order.data.stage!=='draft'||!r.input)return false;
    let value:RecipientInput;try{value=copyRecipientInput(input);}catch{return false;}
    if(!this.#allowed(lease)||this.#state!==before)return false;
    const next={...before,recipient:Object.freeze({...r,input:value}),proposal:null,issue:null};this.#publish(next);return this.#allowed(lease)&&this.#state===next;
  }
  #prepareRecipient(lease:Lease|null):boolean{
    const before=this.#state,r=before.recipient;
    if(!this.#allowed(lease)||!this.canCreate||this.#state!==before||before.phase!=='editing'||!r?.base||!r.input)return false;
    let proposal:PreparedRecipientCommand;
    try{proposal=prepareRecipientCommand({actorId:this.#scope.actorId,locationId:this.#scope.locationId},r.base,r.input);}
    catch{if(this.#allowed(lease)&&this.#state===before)this.#publish({...before,issue:'validation'});return false;}
    if(!this.#allowed(lease)||this.#state!==before)return false;
    this.#state=Object.freeze({...before,proposal,recipient:Object.freeze({...r,decision:false})});return true;
  }
  async saveRecipient(lease:Lease|null):Promise<void>{
    if(this.#prepareRecipient(lease))await this.#send(lease);
  }
  async #load(id: string, lease: Lease | null, input: OrderCancelInput | null = null): Promise<void> {
    const pending = this.#begin({ ...blank('loading'), id, input }, lease); if (!pending) return;
    let next: OrderCommandState;
    try { pending.invoked = true; const base = await this.#reads.get(id, pending.controller.signal);
      next = { ...blank('editing'), id, base, input: this.canCancel && ['draft','agreed'].includes(base.data.stage) ? input ?? emptyInput : null }; }
    catch (error) {
      if (!this.#live(pending, lease)) return;
      if (error instanceof OrderReadError && error.code === 'denied') { this.#deny(); return; }
      next = { ...blank('error'), id, input, issue: error instanceof OrderReadError && error.code === 'not_found' ? 'not_found' : 'unavailable' };
    }
    if (!this.#live(pending, lease)) return;
    this.#pending = null; this.#publish(next);
  }
  setCancelInput(input: unknown, lease: Lease | null): boolean {
    const before = this.#state;
    if (!this.#allowed(lease) || !this.canCancel || this.#state !== before || before.phase !== 'editing' ||
        !before.base || before.recipient || !['draft','agreed'].includes(before.base.data.stage) || !before.input) return false;
    let copy: OrderCancelInput;
    try { copy = copyCancelInput(input); } catch { return false; }
    // Clone accessors/subscribers can synchronously replace the edit or revoke its lease.
    if (!this.#allowed(lease) || this.#state !== before) return false;
    const next = { ...before, input: copy, proposal: null, issue: null };
    this.#publish(next); return this.#allowed(lease) && this.#state === next;
  }
  prepareCancelInput(lease: Lease | null): boolean {
    const before = this.#state;
    if (!this.#allowed(lease) || this.#state !== before || before.phase !== 'editing' || !before.input) return false;
    return this.prepareCancel(before.input.reason, before.input.comment, lease);
  }
  prepareCancel(reason: unknown, comment: unknown, lease: Lease | null): boolean {
    const before = this.#state;
    if (!this.#allowed(lease) || !this.canCancel || this.#state !== before || before.phase !== 'editing' || !before.base || before.recipient) return false;
    let proposal: PreparedOrderCommand;
    try { proposal = prepareCancelOrder({ actorId: this.#scope.actorId, locationId: this.#scope.locationId }, before.base, reason, comment); }
    catch { if (this.#allowed(lease) && this.#state === before) this.#publish({ ...before, issue: 'validation' }); return false; }
    if (!this.#allowed(lease) || this.#state !== before) return false;
    const state = { ...before, phase: 'confirming' as const, input: copyCancelInput({ reason, comment }), proposal, issue: null };
    this.#publish(state); return this.#allowed(lease) && this.#state === state;
  }
  back(lease: Lease | null): void {
    const before = this.#state;
    if (this.#allowed(lease) && this.#state === before && before.phase === 'confirming') this.#publish({ ...before, phase: 'editing', proposal: null, issue: null });
  }
  close(lease: Lease | null): boolean {
    const before = this.#state;
    if (!this.#allowed(lease) || this.#state !== before || !['closed', 'editing', 'confirming', 'not_sent', 'needs_reload', 'applied', 'conflict', 'rejected', 'error'].includes(before.phase)) return false;
    this.#publish(blank('closed')); return this.#allowed(lease) && this.#state.phase === 'closed';
  }
  async confirm(lease: Lease | null): Promise<void> {
    const before = this.#state;
    if (this.#allowed(lease) && this.#state === before && before.phase === 'confirming' && this.canCancel) await this.#send(lease);
  }
  async retry(lease: Lease | null): Promise<void> {
    const before = this.#state;
    if (this.#allowed(lease) && this.#state === before && ['unknown', 'not_sent'].includes(before.phase)) await this.#send(lease);
  }
  async #send(lease: Lease | null): Promise<void> {
    const before = this.#state, proposal = before.proposal;
    if(proposal&&'kind' in proposal){await this.#sendRecipient(lease);return;}
    if (!proposal || !this.#allowed(lease) || this.#state !== before || !(proposal.command.type === 'order.create' ? this.canCreate : this.canCancel)) return;
    const pending = this.#begin({ ...before, phase: 'saving', base: null, receipt: null, issue: null }, lease); if (!pending) return;
    let result: OrderCommandOutcome;
    try { pending.invoked = true; result = await this.#commands.send(proposal, pending.controller.signal); }
    catch { result = { outcome: 'unknown' }; }
    if (!this.#live(pending, lease)) return;
    if (result.outcome === 'denied') { this.#deny(); return; }
    const id = proposal.command.objectId; let next: OrderCommandState;
    if (result.outcome === 'applied' || result.outcome === 'version_conflict') next = { ...blank(result.outcome === 'applied' ? 'applied' : 'conflict'), id,
      input: result.outcome === 'applied' ? null : before.input, receipt: result.receipt };
    else if (result.outcome === 'unknown' || pending.previouslyUnknown) next = { ...blank('unknown'), id, input: before.input, proposal, issue: 'unknown' };
    else if (result.outcome === 'rejected') next = { ...blank('rejected'), id, input: before.input, issue: result.code };
    else next = proposal.command.type === 'order.create' ? { ...blank('not_sent'), id, proposal } : { ...blank('needs_reload'), id, input: before.input };
    this.#pending = null; this.#publish(next);
  }
  async #sendRecipient(lease:Lease|null):Promise<void>{
   for(;;){
    const before=this.#state,p=before.proposal,r=before.recipient;
    if(!p||!('kind' in p)||p.kind!=='recipient'||p.command.type!=='order.recipient.update'||!r||!this.#allowed(lease)||!this.canCreate||this.#state!==before)return;
    const pending=this.#begin({...before,phase:'saving',base:null,receipt:null,recipient:r.automatic?r:recipientPart(r.input),issue:null},lease);if(!pending)return;
    let result:RecipientCommandOutcome;
    try{pending.invoked=true;result=await this.#recipientCommands.send(p,pending.controller.signal);}catch{result={outcome:'unknown'};}
    if(!this.#live(pending,lease))return;
    if(result.outcome==='denied'){this.#deny();return;}
    const latest=this.#state.recipient??r,id=p.command.objectId;let next:OrderCommandState;
    if(result.outcome==='applied'||result.outcome==='version_conflict')next={...blank(result.outcome==='applied'?'applied':'conflict'),id,receipt:result.receipt.order,
      recipient:Object.freeze({base:r.automatic?latest.base:null,input:r.automatic?latest.input:result.outcome==='applied'?null:r.input,receipt:result.receipt,...r.automatic?{automatic:r.automatic}:{}})};
    else if(result.outcome==='unknown'||pending.previouslyUnknown)next={...blank('unknown'),id,proposal:p,recipient:r.automatic?latest:recipientPart(r.input),issue:'unknown'};
    else if(result.outcome==='rejected')next={...blank('rejected'),id,recipient:r.automatic?latest:recipientPart(r.input),issue:result.code};
    else next={...blank('needs_reload'),id,recipient:r.automatic?latest:recipientPart(r.input)};
    this.#pending=null;this.#publish(next);
    if(!r.automatic||result.outcome!=='applied'||!this.#allowed(lease)||this.#state!==next)return;
    await this.#loadRecipient(id,lease,latest.input,true,result.receipt.order.version);
    // A bounded newest-only drain, not a recursive chain of promises. Only an exact fresh
    // read of our acknowledged version can authorize the next user change in this lane.
    const fresh=this.#state,part=fresh.recipient;
    if(!this.#allowed(lease)||this.#state!==fresh||fresh.phase!=='editing'||!part?.automatic||part.decision||!part.input||
      !part.base||part.base.order.data.stage!=='draft'||part.base.recipient&&sameRecipient(part.input,part.base.recipient.input)||
      !this.#prepareRecipient(lease))return;
   }
  }
}
