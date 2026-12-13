import {StockRequestReadError, readRequestSnapshot, readRequestPhotoTargets} from './reader.js';
import type {RequestSnapshot, RequestPhotoTargets} from './reader.js';
import {StockRequestPhotoMediaReads} from './photo-media-reader.js';
import type {RequestPhotoMediaStatus} from './photo-media-reader.js';
import {StockRequestPhotoUploads, prepareRequestPhotoUpload, prepareRequestPhotoLink, RequestPhotoProposalError} from './photo-upload.js';
import type {PreparedRequestPhotoUpload, PreparedRequestPhotoLink, RequestPhotoReceipt, RequestPhotoWriteOutcome} from './photo-upload.js';

type Lease = Readonly<object>;
type Scope = PreparedRequestPhotoUpload['scope'];
type Operation = 'prepare' | 'complete' | 'link';
type Phase = 'inactive' | 'closed' | 'choosing' | 'hashing' | 'confirming' | 'saving' | 'settled' | 'unknown' |
  'status_loading' | 'status_ready' | 'conflict' | 'rejected' | 'error' | 'denied' | 'disposed';
type Issue = StockRequestReadError['code'] | 'validation' | 'unknown' | Extract<RequestPhotoWriteOutcome,{outcome:'rejected'}>['code'];
export type StockRequestPhotoUploadState = Readonly<{phase: Phase; context: RequestPhotoTargets | null; lineId: string | null;
  upload: PreparedRequestPhotoUpload | null; link: PreparedRequestPhotoLink | null; operation: Operation | null;
  receipt: RequestPhotoReceipt | null; receiptOutcome: 'applied' | 'version_conflict' | null;
  status: RequestPhotoMediaStatus | null; issue: Issue | null}>;
type Pending = {controller: AbortController; kind: 'hash' | 'read' | 'write'; invoked: boolean; previouslyUnknown: boolean};
const blank = (phase: Phase): StockRequestPhotoUploadState => Object.freeze({phase,context:null,lineId:null,upload:null,
  link:null,operation:null,receipt:null,receiptOutcome:null,status:null,issue:null});

// Unmounted, memory-only owner. Workspace must REPLACE it on any complete
// tenant/actor/point/assignment/version/permissions mismatch and invalidate revision
// before suspend. Same verified scope alone may recover the original unknown intent.
// Pages capture a lease; they receive actions, never lifecycle or raw transport.
export class StockRequestPhotoUploadSession {
  readonly actions;
  readonly canWrite: boolean;
  #scope: Scope;
  #writes: StockRequestPhotoUploads;
  #reads: StockRequestPhotoMediaReads;
  #active = false;
  #revision: number | null = null;
  #lease: Lease | null = null;
  #terminal: 'denied' | 'disposed' | null = null;
  #state = blank('inactive');
  #recovery: StockRequestPhotoUploadState | null = null;
  #pending: Pending | null = null;
  #turn = 0;
  #listeners = new Set<() => void>();
  constructor(scope: Scope, permissions: readonly string[], private readonly denied: () => void,
    private readonly scopeRevision: () => number | null,
    fetcher: typeof fetch = (input,init) => globalThis.fetch(input,init)) {
    const copy = structuredClone(scope);
    if (!copy || Object.keys(copy).length !== 2 || typeof copy.locationId !== 'string' || !copy.locationId.trim() ||
      copy.locationId.length > 128 || typeof copy.actorId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(copy.actorId))
      throw new RequestPhotoProposalError();
    this.#scope = Object.freeze({locationId:copy.locationId,actorId:copy.actorId});
    this.canWrite = ['section.stock','stock.read','stock.requests.write','media.read','media.write'].every(right => permissions.includes(right));
    this.#writes = new StockRequestPhotoUploads(fetcher); this.#reads = new StockRequestPhotoMediaReads(copy.locationId,fetcher);
    const owner = this;
    this.actions = Object.freeze({
      get snapshot() {return owner.snapshot;}, get lease() {return owner.lease;}, subscribe:this.subscribe,
      open:(request: RequestSnapshot,context: RequestPhotoTargets,lineId: string,lease: Lease | null) => this.open(request,context,lineId,lease),
      selectFile:(file: Blob,lease: Lease | null) => this.selectFile(file,lease),
      prepareComplete:(lease: Lease | null) => this.prepareComplete(lease),
      readStatus:(lease: Lease | null) => this.readStatus(lease),
      prepareLink:(lease: Lease | null) => this.prepareLink(lease),
      confirm:(lease: Lease | null) => this.confirm(lease), retry:(lease: Lease | null) => this.retry(lease),
      back:(lease: Lease | null) => this.back(lease), close:(lease: Lease | null) => this.close(lease),
    });
  }
  #syncScope(): void {if (this.#active && !this.#terminal && this.#revision !== this.scopeRevision()) this.suspend();}
  #allowed(lease: Lease | null): boolean {this.#syncScope();return !!lease && lease === this.#lease && this.#active && !this.#terminal && this.canWrite;}
  get lease(): Lease | null {this.#syncScope();return this.#active && !this.#terminal ? this.#lease : null;}
  get snapshot(): StockRequestPhotoUploadState {this.#syncScope();return this.#state;}
  subscribe = (listener: () => void) => {if(this.#terminal === 'disposed') return () => {};
    this.#listeners.add(listener);return () => {this.#listeners.delete(listener);};};
  #notify(turn: number): void {for(const listener of this.#listeners) {if(this.#turn !== turn) break;listener();}}
  #replace(state: StockRequestPhotoUploadState,pending: Pending | null = null): number {
    const old = this.#pending,turn = ++this.#turn;
    // Install cleared state/generation BEFORE synchronous abort or observer callbacks.
    this.#state = Object.freeze(state);this.#pending = pending;old?.controller.abort();return turn;
  }
  #publish(state: StockRequestPhotoUploadState): void {const turn=this.#replace(state);if(this.#turn === turn) this.#notify(turn);}
  activate(): void {
    if(this.#terminal) return;
    const revision = this.scopeRevision();if(revision === null || this.#active && this.#revision === revision) return;
    if(this.#active) {const turn=this.#turn+1;this.suspend();if(this.#turn !== turn) return;}
    if(this.#terminal || this.scopeRevision() !== revision) return;
    if(!this.canWrite) {this.#deny();return;}
    const recovery=this.#recovery;this.#recovery=null;this.#active=true;this.#revision=revision;this.#lease=Object.freeze({});
    this.#publish(recovery ?? blank('closed'));
  }
  suspend(): void {
    if(this.#terminal || !this.#active) return;
    const pending=this.#pending,s=this.#state;
    const unknown=pending?.invoked || pending?.previouslyUnknown;
    // An invoked write may have committed. Preserve only its SAME proposal/bytes for
    // explicit retry. A new link loses read freshness; hashing/GET never auto-resume.
    this.#recovery=Object.freeze({...s,status:null,
      ...(s.phase==='saving' && s.operation==='link' && !unknown ? {phase:'settled' as const,operation:'complete' as const,link:null,issue:null} :
        s.phase==='saving' ? {phase:unknown?'unknown' as const:'confirming' as const,issue:unknown?'unknown' as const:null} :
        s.phase==='hashing' ? {phase:'choosing' as const,issue:'unavailable' as const} :
        s.phase==='status_loading' || s.phase==='status_ready' || s.phase==='confirming' && s.operation==='link' ?
          {phase:'settled' as const,operation:s.operation==='link'?'complete' as const:s.operation,link:null,issue:null} : {})});
    this.#active=false;this.#revision=null;this.#lease=null;
    const turn=this.#replace(blank('inactive'));if(this.#turn === turn) this.#notify(turn);
  }
  #erase(phase: 'denied' | 'disposed'): void {
    this.#terminal=phase;this.#active=false;this.#revision=null;this.#lease=null;this.#recovery=null;
    const turn=this.#replace(blank(phase));if(this.#turn === turn) this.#notify(turn);
  }
  #deny(): void {if(this.#terminal) return;try {this.#erase('denied');} finally {this.denied();}}
  dispose(): void {if(this.#terminal==='disposed') return;try {this.#erase('disposed');} finally {this.#listeners.clear();}}
  #live(p: Pending,turn: number,lease: Lease | null): boolean {return this.#allowed(lease) && this.#pending === p && this.#turn === turn;}
  open(request: RequestSnapshot,input: RequestPhotoTargets,lineId: string,lease: Lease | null): boolean {
    if(!this.#allowed(lease)) return false;
    const before=this.#state;
    let context: RequestPhotoTargets;
    try {
      const verified=readRequestSnapshot(structuredClone(request),this.#scope.locationId),copy=structuredClone(input);
      if(copy.requestId!==verified.data.id || copy.locationId!==verified.data.locationId) throw new StockRequestReadError('invalid_query');
      context=readRequestPhotoTargets(copy,verified);
      if(!context.targets.some(t=>t.lineId===lineId)) throw new StockRequestReadError('invalid_query');
    } catch {throw new StockRequestReadError('invalid_query');}
    if(!this.#allowed(lease) || this.#state !== before) return false;
    this.#publish({...blank('choosing'),context,lineId});return this.#allowed(lease) && this.#state.context===context;
  }
  close(lease: Lease | null): boolean {
    if(!this.#allowed(lease)) return false;
    this.#recovery=null;this.#publish(blank('closed'));return this.#allowed(lease) && this.#state.phase==='closed';
  }
  async selectFile(file: Blob,lease: Lease | null): Promise<void> {
    if(!this.#allowed(lease) || this.#state.phase!=='choosing' || !this.#state.context || !this.#state.lineId) return;
    const before=this.#state,p: Pending={controller:new AbortController(),kind:'hash',invoked:false,previouslyUnknown:false};
    const turn=this.#replace({...before,phase:'hashing',issue:null},p);
    try {
      this.#notify(turn);if(!this.#live(p,turn,lease)) return;
      let upload: PreparedRequestPhotoUpload;
      try {upload=await prepareRequestPhotoUpload(this.#scope,before.context!,before.lineId!,file,p.controller.signal);}
      catch {if(this.#live(p,turn,lease)) this.#publish({...before,issue:'validation'});return;}
      if(this.#live(p,turn,lease)) this.#publish({...before,phase:'confirming',operation:'prepare',upload,issue:null});
    } finally {if(this.#pending === p) {this.#pending=null;if(this.snapshot.phase==='hashing') this.#state=before;}}
  }
  prepareComplete(lease: Lease | null): boolean {
    // An explicit pending status GET (or a failed GET) does not discard the accepted
    // prepare intent. Only pending/available-for-upload may continue to complete;
    // ready/linked/expired status needs its own explicit next action, never a rewind.
    if(!this.#allowed(lease) || !['settled','status_ready','error'].includes(this.#state.phase) || this.#state.operation!=='prepare' ||
      !this.#state.upload || this.#state.receipt?.recordedState!=='pending' || this.#state.receipt.version!==1 ||
      this.#state.status && (this.#state.status.recordedState!=='pending' || this.#state.status.version!==1 || this.#state.status.availability!=='pending')) return false;
    this.#publish({...this.#state,phase:'confirming',operation:'complete',status:null,link:null,issue:null});
    return this.#allowed(lease) && this.snapshot.phase==='confirming' && this.snapshot.operation==='complete';
  }
  async readStatus(lease: Lease | null): Promise<void> {
    if(!this.#allowed(lease) || !['settled','conflict','status_ready','error'].includes(this.#state.phase) ||
      !this.#state.context || !this.#state.upload || !this.#state.receipt) return;
    const before=this.#state,p: Pending={controller:new AbortController(),kind:'read',invoked:false,previouslyUnknown:false};
    const turn=this.#replace({...before,phase:'status_loading',status:null,link:null,issue:null},p);
    try {
      this.#notify(turn);if(!this.#live(p,turn,lease)) return;
      let status: RequestPhotoMediaStatus;
      try {status=await this.#reads.status(before.context!,before.receipt!,p.controller.signal);}
      catch(error) {
        if(!this.#live(p,turn,lease)) return;
        const code=error instanceof StockRequestReadError?error.code:'unavailable';
        if(code==='denied') this.#deny();else this.#publish({...before,phase:'error',status:null,link:null,issue:code});return;
      }
      if(this.#live(p,turn,lease)) this.#publish({...before,phase:'status_ready',status,link:null,issue:null});
    } finally {if(this.#pending===p) {this.#pending=null;if(this.#state.phase==='status_loading') this.#state=Object.freeze({...before,status:null,link:null});}}
  }
  prepareLink(lease: Lease | null): boolean {
    if(!this.#allowed(lease) || this.#state.phase!=='status_ready' || !this.#state.context || !this.#state.status ||
      !this.#state.upload || this.#state.status.id!==this.#state.upload.command.objectId) return false;
    let link: PreparedRequestPhotoLink;
    try {link=prepareRequestPhotoLink(this.#scope,this.#state.context,this.#state.status);} catch {return false;}
    this.#publish({...this.#state,phase:'confirming',operation:'link',link,issue:null});return this.#allowed(lease) && this.#state.link===link;
  }
  back(lease: Lease | null): void {
    if(!this.#allowed(lease) || this.#state.phase!=='confirming') return;
    const s=this.#state;
    this.#publish(s.operation==='prepare'?{...blank('choosing'),context:s.context,lineId:s.lineId}:
      {...s,phase:s.operation==='link'?'status_ready':'settled',operation:s.operation==='link'?'complete':'prepare',link:null,issue:null});
  }
  async confirm(lease: Lease | null): Promise<void> {if(this.#allowed(lease) && this.#state.phase==='confirming') await this.#send(lease);}
  async retry(lease: Lease | null): Promise<void> {if(this.#allowed(lease) && this.#state.phase==='unknown') await this.#send(lease);}
  async #send(lease: Lease | null): Promise<void> {
    const before=this.#state,operation=before.operation,proposal=operation==='link'?before.link:before.upload;
    if(!proposal || !operation) return;
    const p: Pending={controller:new AbortController(),kind:'write',invoked:false,previouslyUnknown:before.phase==='unknown'};
    const turn=this.#replace({...before,phase:'saving',issue:null},p);
    try {
      // Observer exceptions are not write failures. If no invocation occurred, finally
      // restores confirmation; reentrant lifecycle/card changes keep their newer state.
      this.#notify(turn);if(!this.#live(p,turn,lease)) return;
      p.invoked=true;const result=await this.#writes[operation](proposal,p.controller.signal);
      if(!this.#live(p,turn,lease)) return;
      if(result.outcome==='denied') {this.#deny();return;}
      if(result.outcome==='applied' || result.outcome==='version_conflict')
        // Receipt provenance survives transient GET phases and same-scope recovery.
        this.#publish({...before,phase:result.outcome==='applied'?'settled':'conflict',receipt:result.receipt,receiptOutcome:result.outcome,status:null,issue:null});
      else if(result.outcome==='rejected') this.#publish({...before,phase:p.previouslyUnknown?'unknown':'rejected',issue:result.code});
      else {const unknown=result.outcome!=='not_sent' || p.previouslyUnknown;
        this.#publish({...before,phase:unknown?'unknown':'confirming',issue:unknown?'unknown':null});}
    } finally {if(this.#pending===p) {this.#pending=null;if(!p.invoked && this.#state.phase==='saving') this.#state=before;}}
  }
}
