import { requestSignal } from '../request-signal.js';
import type { Command } from '../../platform/commands.js';
import { isUuid, record } from '../../stock/schema.js';
import { readPrivateJson } from '../stock-requests/private-reader.js';
import { matchesIncomingReceipt, prepareIncomingReceipt, readDefectPolicy, readIncomingTransfer } from './receive.js';
import type { DefectDraft, IncomingTransfer } from './receive.js';
import { dispatchReady, matchesMaterialDispatchReceipt, prepareMaterialDispatch, readDispatchPage } from './dispatch.js';
import type { DispatchDraft } from './dispatch.js';

import { matchesReadyDispatchReceipt, prepareReadyDispatch, readReadyDispatchPage } from './ready-dispatch.js';
import type { ReadyDispatchDraft } from './ready-dispatch.js';
import { prepareReadyReceipt, readReadyReceipt } from './ready-receive.js';
import type { ReadyReceipt } from './ready-receive.js';
import { matchesResolution, prepareResolution, readDiscrepancyPage, readResolutionPolicy } from './discrepancies.js';
import type { Discrepancy, KnownOutcome } from './discrepancies.js';
import { correctionInput, correctionCommand, matchesCorrection } from './correction.js';
import type { Correction } from './correction.js';
import { prepareSurplus, readSurplusPage, readSurplusResult, transferSurplusType } from './surplus.js';
import type { SurplusObservation } from './surplus.js';

type Kind = 'materials' | 'bouquets';
type Row = Readonly<{ id: string; source: string; name: string; count: number }>;
type SurplusView = Readonly<{ rows: readonly SurplusObservation[]; after: string | null; saved: SurplusObservation | null }>;
type State = Readonly<{
  kind: Kind; rows: readonly Row[]; after: string | null; listed: boolean; canReceive: boolean;
  dispatch: DispatchDraft | null; current: IncomingTransfer | null; values: Readonly<Record<string, string>>;
  defects: Readonly<Record<string, DefectDraft>>; defectPolicy: ReturnType<typeof readDefectPolicy>;
  surplus: SurplusView | null;
  readyDispatch: ReadyDispatchDraft | null; readyCurrent: ReadyReceipt | null; readyReceiving: readonly string[];
  mode: 'idle' | 'pending' | 'unknown' | 'conflict' | 'applied'; reading: boolean; error: string;
  discrepancyView: boolean; discrepancies: readonly Discrepancy[]; discrepancyAfter: string | null;
  discrepancyListed: boolean; discrepancyCurrent: IncomingTransfer | null; canResolve: boolean;
  discrepancySources: Readonly<Record<string, string>>;
  discrepancyResolutions: Readonly<Record<string, string>>; resolutionPolicy: ReturnType<typeof readResolutionPolicy>;
  correction: Correction | null;
}>;
const empty: State = Object.freeze({ kind: 'materials', rows: [], after: null, listed: false, canReceive: false,
  dispatch: null, current: null, values: {}, defects: {}, defectPolicy: null, surplus: null,
  readyDispatch: null, readyCurrent: null, readyReceiving: [], mode: 'idle', reading: false, error: '',
  discrepancyView: false, discrepancies: [], discrepancyAfter: null, discrepancyListed: false, discrepancyCurrent: null,
  canResolve: false, discrepancySources: {}, discrepancyResolutions: {}, resolutionPolicy: null, correction: null });
type Intent = Readonly<{ command: Command; body: string }>;
type Request = { controller: AbortController; invoked: boolean; retry: boolean };
export type TransferLease = Readonly<{ revision: number }>;

export class IncomingTransferSession {
  #state = empty;
  #lease: TransferLease | null = null;
  #disposed = false;
  #request: Request | null = null;
  #intent: Intent | null = null;
  #listeners = new Set<() => void>();

  constructor(private readonly location: string, private readonly mayReceive: boolean, private readonly mayDispatch: boolean,
    private readonly verify: () => number | null, private readonly deny: () => void,
    private readonly fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init),
    private readonly mayReadReady = false, private readonly mayReadDiscrepancies = false,
    readonly actorId = '') {}

  #active() { return !this.#disposed && this.#lease !== null && this.#lease.revision === this.verify(); }
  get lease() { return this.#active() ? this.#lease : null; }
  #allowed(lease: TransferLease | null) { return lease !== null && lease === this.lease; }
  get snapshot() { return this.#active() ? this.#state : empty; }
  subscribe = (listener: () => void) => {
    if (!this.#disposed) this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  #publish(patch: Partial<State>) {
    const state = Object.freeze({ ...this.#state, ...patch });
    this.#state = state;
    for (const listener of this.#listeners) {
      if (this.#state !== state) break;
      listener();
    }
  }
  activate() {
    if (this.#disposed || this.#active()) return;
    const revision = this.verify();
    if (revision === null) return;
    this.#lease = Object.freeze({ revision });
    this.#publish({});
  }
  suspend() {
    const request = this.#request;
    this.#lease = null;
    this.#request = null;
    request?.controller.abort();
    if (this.#state.mode === 'pending') {
      const unknown = request?.invoked || request?.retry;
      if (!unknown) this.#intent = null;
      this.#publish({ mode: unknown ? 'unknown' : 'idle', reading: false });
    } else this.#publish({ reading: false });
  }
  dispose() {
    this.#disposed = true;
    this.#lease = null;
    this.#request?.controller.abort();
    this.#request = null;
    this.#intent = null;
    this.#state = empty;
    this.#listeners.clear();
  }
  #live(request: Request) { return this.#request === request && this.#active(); }
  #start(write: boolean, retry = false): Request | null {
    if (!this.#active() || this.#request) return null;
    const request = { controller: new AbortController(), invoked: false, retry };
    this.#request = request;
    try { this.#publish(write ? { mode: 'pending', error: '' } : { reading: true, error: '' }); }
    catch (error) {
      if (this.#request === request) {
        this.#request = null;
        this.#state = { ...this.#state, reading: false, mode: write ? retry ? 'unknown' : 'idle' : this.#state.mode };
        if (write && !retry) this.#intent = null;
      }
      throw error;
    }
    return this.#live(request) ? request : null;
  }
  async #fetch(path: string, signal: AbortSignal, body?: string) {
    const init: RequestInit = { method: body === undefined ? 'GET' : 'POST', signal,
      credentials: 'same-origin', cache: 'no-store', redirect: 'error' };
    if (body !== undefined) { init.headers = { 'content-type': 'application/json' }; init.body = body; }
    const response = await this.fetcher(path, init);
    signal.throwIfAborted();
    return response;
  }
  async #json(response: Response, signal: AbortSignal, maximum = 1048576) {
    if (response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      void response.body?.cancel().catch(() => {});
      throw Error('invalid_response');
    }
    return readPrivateJson(response, signal, maximum, true);
  }
  async #get(path: string, signal: AbortSignal, maximum?: number) {
    const response = await this.#fetch(path, signal);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw Error(response.status === 401 || response.status === 403 ? 'denied' : 'unavailable');
    }
    return this.#json(response, signal, maximum);
  }
  #closeAccess() { this.dispose(); this.deny(); }
  async #read(run: (signal: AbortSignal) => Promise<Partial<State>>, failurePatch?: Partial<State>) {
    const request = this.#start(false);
    if (!request) return;
    let patch: Partial<State>;
    try { patch = await run(requestSignal(request.controller.signal, 10000)); }
    catch (error) {
      if (!this.#live(request)) return;
      this.#request = null;
      if (error instanceof Error && error.message === 'denied') { this.#closeAccess(); return; }
      this.#publish({ ...failurePatch, reading: false, error: 'Не удалось загрузить перемещения. Повторите попытку.' });
      return;
    }
    if (!this.#live(request)) return;
    this.#request = null;
    this.#publish({ ...patch, reading: false });
  }
  get canReadReady() { return this.#active() && this.mayReadReady; }
  get canReadDiscrepancies() { return this.#active() && this.mayReadDiscrepancies; }
  async selectDiscrepancies(lease: TransferLease | null, selected = true) {
    if (!this.#allowed(lease) || !this.mayReadDiscrepancies || this.#request || this.#state.kind !== 'materials' ||
        this.#state.dispatch || this.#state.readyDispatch || this.#state.mode !== 'idle') return;
    this.#publish({ discrepancyView: selected, error: '', discrepancyCurrent: null, correction: null });
    if (selected) await this.listDiscrepancies(lease);
  }
  async listDiscrepancies(lease: TransferLease | null, next = false) {
    if (!this.#allowed(lease) || !this.mayReadDiscrepancies || !this.#state.discrepancyView || this.#state.mode === 'unknown' ||
        this.#state.mode === 'pending' || (next && !this.#state.discrepancyAfter)) return;
    const after = next ? this.#state.discrepancyAfter! : '';
    await this.#read(async signal => {
      const raw = await this.#get('/stock/transfers/discrepancies' + (after ? '?after=' + encodeURIComponent(after) : ''), signal);
      const page = readDiscrepancyPage(raw, this.location, after);
      const options = await this.#get('/stock/transfers/options', signal);
      if (!record(options) || !Array.isArray(options.destinations) || options.destinations.length > 100) throw Error('invalid_options');
      const sources: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const point of options.destinations) {
        if (!record(point) || typeof point.id !== 'string' || !point.id || typeof point.name !== 'string' || !point.name.trim() || point.name.length > 256) throw Error('invalid_point');
        sources[point.id] = point.name;
      }
      const canResolve = page.canResolve && options.canResolve === true;
      return { discrepancies: next ? [...this.#state.discrepancies, ...page.rows] : page.rows,
        discrepancyAfter: page.next, discrepancyListed: true, canResolve, discrepancySources: sources, discrepancyCurrent: null,
        resolutionPolicy: canResolve ? readResolutionPolicy(options) : null, correction: null, mode: 'idle' };
    }, { canResolve: false, resolutionPolicy: null });
  }
  async openDiscrepancy(lease: TransferLease | null, id: string) {
    const listed = this.#state.discrepancies.find(row => row.id === id);
    if (!this.#allowed(lease) || !this.mayReadDiscrepancies || !this.#state.discrepancyView ||
        this.#state.mode === 'unknown' || this.#state.mode === 'pending' || !listed) return;
    await this.#read(async signal => {
      const raw = await this.#get('/stock/transfers/' + id, signal);
      const current = readIncomingTransfer(raw, id, this.location);
      if (!current || !current.finished || !record(raw) || !record(raw.data) || !Array.isArray(raw.data.lines)) throw Error('invalid_discrepancy_detail');
      const resolutions: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const line of raw.data.lines) {
        if (!record(line) || !isUuid(line.id) || !['unreviewed', 'later', 'unknown'].includes(line.resolution as string)) throw Error('invalid_discrepancy_resolution');
        resolutions[line.id] = line.resolution as string;
      }
      const stale = current.version !== listed.version || listed.lines.some(line =>
        resolutions[line.id] !== line.resolution || !current.lines.some(item => item.id === line.id && item.outstanding === line.outstandingUnits));
      return { discrepancyCurrent: current, discrepancyResolutions: resolutions, correction: null, mode: stale ? 'conflict' : 'idle' };
    }, { discrepancyCurrent: null, discrepancyResolutions: {} });
  }
  async loadCorrection(lease: TransferLease | null, lineId: string) {
    const current = this.#state.discrepancyView ? this.#state.discrepancyCurrent : this.#state.current;
    if (!this.#allowed(lease) || !this.mayReadDiscrepancies || !this.#state.canResolve || !current ||
        this.#state.mode !== 'idle' || (!this.#state.discrepancyView && (!current.finished || current.lines.length !== 0)) ||
        current.version < 2 || !current.progress.some(line => line.id === lineId)) return;
    await this.#read(async signal => {
      const raw = await this.#get('/stock/transfers/' + current.id, signal);
      const history = await this.#get('/stock/transfers/' + current.id + '/history?after=' + (current.version - 2), signal);
      const options = await this.#get('/stock/transfers/options', signal);
      const correction = correctionInput(raw, history, options, current.id, this.location, lineId);
      if (!correction || correction.transfer.version !== current.version) return { correction: null, error: 'Исправление недоступно. Обновите список.' };
      return { correction };
    }, { correction: null });
  }
  async correctReceipt(lease: TransferLease | null, units: string, reason: string, comment: string) {
    const input = this.#state.correction;
    if (!this.#allowed(lease) || !this.mayReadDiscrepancies || !this.#state.canResolve || !input ||
        this.#request || this.#state.mode !== 'idle' ||
        (this.#state.discrepancyView ? this.#state.discrepancyCurrent : this.#state.current)?.version !== input.transfer.version ||
        (this.#state.discrepancyView ? this.#state.discrepancyCurrent : this.#state.current)?.id !== input.transfer.id) return;
    const command = correctionCommand(input, units, reason, comment, crypto.randomUUID());
    if (!command) { this.#publish({ error: 'Проверьте количество и причину исправления.' }); return; }
    this.#intent = { command, body: JSON.stringify(command) };
    await this.#send(this.#intent, false);
  }
  markUnknown(lease: TransferLease | null, lineId: string) {
    return this.resolveDiscrepancy(lease, lineId, 'unknown', '', '', '');
  }
  async resolveDiscrepancy(lease: TransferLease | null, lineId: string, outcome: KnownOutcome | 'unknown',
    units: string, reason: string, comment: string) {
    const current = this.#state.discrepancyCurrent;
    const listed = this.#state.discrepancies.find(row => row.id === current?.id);
    const listedLine = listed?.lines.find(line => line.id === lineId);
    if (!this.#allowed(lease) || !this.mayReadDiscrepancies || !this.#state.discrepancyView || !this.#state.canResolve ||
        this.#request || this.#state.mode !== 'idle' || !current || current.version !== listed?.version ||
        !listedLine || listedLine.outstandingUnits !== current.lines.find(line => line.id === lineId)?.outstanding ||
        (outcome === 'later' && listedLine.resolution === 'later')) return;
    const command = prepareResolution(current, lineId, crypto.randomUUID(), outcome, this.#state.resolutionPolicy, units, reason, comment);
    if (!command) { this.#publish({ error: 'Проверьте количество, причину и доступное действие.' }); return; }
    this.#intent = { command, body: JSON.stringify(command) };
    await this.#send(this.#intent, false);
  }
  async selectKind(lease: TransferLease | null, kind: Kind) {
    if (!this.#allowed(lease) || !this.mayReadReady || this.#request ||
        this.#state.mode === 'unknown' || this.#state.mode === 'pending' || kind === this.#state.kind) return;
    this.#publish({ ...empty, kind });
    await this.list(lease);
  }
  async list(lease: TransferLease | null, next = false) {
    if (!this.#allowed(lease) || this.#state.dispatch || this.#state.readyDispatch || this.#state.mode === 'unknown' || next && !this.#state.after) return;
    const after = next ? this.#state.after : '';
    const ready = this.#state.kind === 'bouquets';
    await this.#read(async signal => {
      const options = await this.#get('/stock/transfers/options', signal);
      signal.throwIfAborted();
      if (!record(options) || typeof options.canReceive !== 'boolean' || !Array.isArray(options.destinations)) throw Error('invalid_options');
      if (!this.#allowed(lease)) throw Error('stale_scope');
      if (options.canResolve !== true) this.#publish({ canResolve: false, correction: null });
      signal.throwIfAborted();
      const names = new Map<string, string>();
      for (const point of options.destinations) {
        if (!record(point) || typeof point.id !== 'string' || typeof point.name !== 'string') throw Error('invalid_point');
        names.set(point.id, point.name);
      }
      const raw = await this.#get('/stock/transfers' + (ready ? '/bouquets' : '') + (after ? '?after=' + encodeURIComponent(after) : ''), signal, 16 * 1024 * 1024);
      if (!record(raw) || !Array.isArray(raw.transfers) || raw.transfers.length > 100 ||
          typeof raw.hasMore !== 'boolean' || raw.hasMore && raw.transfers.length === 0) throw Error('invalid_list');
      const rows = new Map(next ? this.#state.rows.map(row => [row.id, row]) : []);
      let last = after ?? '';
      for (const item of raw.transfers) {
        if (!record(item) || !record(item.data) || !isUuid(item.data.id) || item.data.id <= last ||
            typeof item.data.sourceLocationId !== 'string' || typeof item.data.destinationLocationId !== 'string' ||
            !Array.isArray(item.data.lines) || !item.data.lines.length || item.data.lines.length > 100) throw Error('invalid_row');
        last = item.data.id;
        if (item.data.destinationLocationId !== this.location) continue;
        if (ready) {
          const receipt = readReadyReceipt(item, last, this.location);
          rows.set(last, { id: last, source: names.get(item.data.sourceLocationId) ?? item.data.sourceLocationId,
            name: receipt.lines[0]!.name, count: receipt.lines.length });
          continue;
        }
        const first = item.data.lines[0] as unknown;
        if (!record(first) || !record(first.product) || typeof first.product.name !== 'string') throw Error('invalid_product');
        rows.set(last, { id: last, source: names.get(item.data.sourceLocationId) ?? item.data.sourceLocationId,
          name: first.product.name, count: item.data.lines.length });
      }
      const canResolve = this.mayReadDiscrepancies && options.canResolve === true;
      return { rows: [...rows.values()], after: raw.hasMore ? last : null, listed: true,
        canReceive: this.mayReceive && options.canReceive,
        defectPolicy: !ready && this.mayReceive && options.canReceive ? readDefectPolicy(options) : null,
        canResolve, ...(!canResolve ? { correction: null } : {}) };
    }, { defectPolicy: null });
  }
  async open(lease: TransferLease | null, id: string) {
    const selected = this.#state.current ?? this.#state.readyCurrent;
    if (!this.#allowed(lease) || this.#state.dispatch || this.#state.readyDispatch || !isUuid(id) ||
        this.#state.mode === 'unknown' || (selected?.id !== id && !this.#state.rows.some(row => row.id === id))) return;
    const keepDraft = this.#state.mode === 'conflict' && this.#state.current?.id === id;
    const values = keepDraft ? this.#state.values : {};
    const defects = keepDraft ? this.#state.defects : {};
    const surplus = this.#state.current?.id === id ? this.#state.surplus : null;
    const refreshDefectPolicy = Object.values(defects).some(draft => Number(draft.units) > 0);
    const failurePatch: Partial<State> | undefined = selected && selected.id !== id
      ? { current: null, values: {}, defects: {}, surplus: null, readyCurrent: null, readyReceiving: [], mode: 'idle' }
      : undefined;
    await this.#read(async signal => {
      if (this.#state.kind === 'bouquets') {
        const raw = await this.#get('/stock/transfers/bouquets/' + id, signal);
        return { readyCurrent: readReadyReceipt(raw, id, this.location), readyReceiving: [], mode: 'idle' };
      }
      const raw = await this.#get('/stock/transfers/' + id, signal);
      const current = readIncomingTransfer(raw, id, this.location);
      if (!current) throw Error('invalid_detail');
      const patch = { current, values, defects, surplus, correction: null, mode: 'idle' as const };
      if (!refreshDefectPolicy) return patch;
      const options = await this.#get('/stock/transfers/options', signal);
      if (!record(options) || typeof options.canReceive !== 'boolean') throw Error('invalid_options');
      const canReceive = this.mayReceive && options.canReceive;
      return { ...patch, canReceive, defectPolicy: canReceive ? readDefectPolicy(options) : null };
    }, failurePatch);
  }
  async listSurpluses(lease: TransferLease | null, next = false) {
    const { current, mode, surplus } = this.#state;
    if (!this.#allowed(lease) || this.#request || !current || mode === 'pending' || mode === 'unknown' ||
        (next && !surplus?.after)) return;
    const after = next ? surplus!.after! : '';
    await this.#read(async signal => {
      const path = '/stock/transfers/' + current.id;
      const refreshed = !surplus && mode === 'applied'
        ? readIncomingTransfer(await this.#get(path, signal), current.id, this.location) : current;
      if (!refreshed) throw Error('invalid_detail');
      const raw = await this.#get(path + '/surpluses' + (after ? '?after=' + encodeURIComponent(after) : ''), signal);
      const page = readSurplusPage(raw, refreshed, this.location, after);
      return { current: refreshed, surplus: { rows: next ? [...surplus!.rows, ...page.rows] : page.rows, after: page.after, saved: null },
        mode: mode === 'applied' ? 'idle' : mode };
    });
  }
  closeSurpluses(lease: TransferLease | null) {
    if (!this.#allowed(lease) || this.#request || !this.#state.surplus || this.#state.mode === 'pending' || this.#state.mode === 'unknown') return;
    this.#publish({ surplus: null, mode: this.#state.mode === 'applied' ? 'idle' : this.#state.mode });
  }
  async submitSurplus(lease: TransferLease | null, lineId: string, units: string, comment: string) {
    const { current, surplus, canReceive, mode } = this.#state;
    if (!this.#allowed(lease) || this.#request || !current || !surplus || !canReceive || mode !== 'idle') return;
    const command = prepareSurplus(current, lineId, units, comment, crypto.randomUUID(), crypto.randomUUID());
    if (!command) { this.#publish({ error: 'Проверьте позицию, количество и примечание об излишке.' }); return; }
    this.#intent = { command, body: JSON.stringify(command) };
    await this.#send(this.#intent, false);
  }
  input(lease: TransferLease | null, id: string, value: string) {
    if (this.#allowed(lease) && !this.#request && this.#state.mode === 'idle' &&
        this.#state.canReceive && this.#state.current?.lines.some(line => line.id === id) && value.length <= 128) {
      this.#publish({ values: { ...this.#state.values, [id]: value } });
    }
  }
  inputDefect(lease: TransferLease | null, id: string, patch: Partial<DefectDraft>) {
    if (!this.#allowed(lease) || this.#request || this.#state.mode !== 'idle' || !this.#state.canReceive ||
        !this.#state.current?.lines.some(line => line.id === id) || (!this.#state.defectPolicy && patch.units !== '') ||
        (patch.units?.length ?? 0) > 128 || (patch.reason?.length ?? 0) > 48 || (patch.comment?.length ?? 0) > 1000) return;
    const current = this.#state.defects[id] ?? { units: '', reason: '', comment: '' };
    this.#publish({ defects: { ...this.#state.defects, [id]: patch.units === '' ? { units: '', reason: '', comment: '' } : { ...current, ...patch } } });
  }
  selectReadyReceive(lease: TransferLease | null, id: string, checked: boolean) {
    if (!this.#allowed(lease) || this.#request || this.#state.mode !== 'idle' || !this.#state.canReceive ||
        !this.#state.readyCurrent?.lines.some(line => line.id === id && !line.received)) return;
    const selected = new Set(this.#state.readyReceiving);
    if (checked) selected.add(id);
    else selected.delete(id);
    this.#publish({ readyReceiving: [...selected] });
  }
  async confirm(lease: TransferLease | null) {
    if (!this.#allowed(lease) || this.#request || !this.#state.canReceive ||
        this.#state.mode !== 'idle') return;
    const { current, values, defects, defectPolicy, readyCurrent, readyReceiving } = this.#state;
    const commandId = crypto.randomUUID();
    const command = current ? prepareIncomingReceipt(current, values, commandId, defects, defectPolicy)
      : readyCurrent ? prepareReadyReceipt(readyCurrent, readyReceiving, commandId) : null;
    if (!command) return;
    this.#intent = { command, body: JSON.stringify(command) };
    await this.#send(this.#intent, false);
  }
  get canDispatch() { return this.#active() && this.mayDispatch; }
  #dispatchEditable(lease: TransferLease | null, conflict = false) {
    return this.#allowed(lease) && this.mayDispatch && !this.#request && !!(this.#state.dispatch || this.#state.readyDispatch) &&
      (this.#state.mode === 'idle' || conflict && this.#state.mode === 'conflict');
  }
  async #dispatchOptions(signal: AbortSignal) {
    const options = await this.#get('/stock/transfers/options', signal);
    if (!record(options) || options.canDispatch !== true) throw Error('denied');
    if (!Array.isArray(options.destinations) || options.destinations.length > 100) throw Error('invalid_destinations');
    const seen = new Set<string>();
    return options.destinations.map((point: unknown) => {
      if (!record(point) || typeof point.id !== 'string' || !point.id || point.id.length > 128 || seen.has(point.id) ||
          typeof point.name !== 'string' || !point.name.trim() || point.name.length > 256) throw Error('invalid_point');
      seen.add(point.id);
      return { value: point.id, label: point.name };
    });
  }
  async startDispatch(lease: TransferLease | null) {
    if (!this.#allowed(lease) || !this.mayDispatch || this.#state.mode === 'unknown' || this.#state.mode === 'pending') return;
    await this.#read(async signal => {
      const destinations = await this.#dispatchOptions(signal);
      if (this.#state.kind === 'bouquets') {
        const page = readReadyDispatchPage(await this.#get('/stock/transfers/bouquets/dispatch-options', signal));
        return { readyCurrent: null, readyReceiving: [], mode: 'idle', readyDispatch: {
          ...page, destinations, destination: '', query: '', submittedQuery: '', selected: [] } };
      }
      const page = readDispatchPage(await this.#get('/stock/transfers/dispatch-lots', signal));
      return { current: null, values: {}, mode: 'idle', dispatch: { destinations, destination: '',
        query: '', submittedQuery: '', after: page.after, lots: page.lots, selected: [], listed: true } };
    });
  }
  closeDispatch(lease: TransferLease | null) {
    if (!this.#allowed(lease) || !(this.#state.dispatch || this.#state.readyDispatch) || this.#request || this.#state.mode === 'unknown') return;
    this.#publish({ dispatch: null, readyDispatch: null, mode: 'idle', error: '' });
  }
  dispatchField(lease: TransferLease | null, field: 'query' | 'destination', value: string) {
    if (!this.#dispatchEditable(lease)) return;
    const ready = this.#state.readyDispatch;
    if (ready) {
      if (field === 'destination' ? !ready.destinations.some(point => point.value === value) : value.length > 200) return;
      this.#publish({ readyDispatch: { ...ready, [field]: value } });
      return;
    }
    const dispatch = this.#state.dispatch!;
    if (field === 'destination' ? !dispatch.destinations.some(point => point.value === value) : value.length > 200) return;
    this.#publish({ dispatch: { ...dispatch, [field]: value } });
  }
  async searchDispatch(lease: TransferLease | null, next = false) {
    if (!this.#dispatchEditable(lease)) return;
    const ready = this.#state.readyDispatch;
    if (ready) {
      if (next && !ready.after) return;
      const query = next ? ready.submittedQuery : ready.query;
      const after = next ? ready.after! : '';
      const params = new URLSearchParams({ search: query, ...(after ? { after } : {}) });
      await this.#read(async signal => {
        const page = readReadyDispatchPage(await this.#get('/stock/transfers/bouquets/dispatch-options?' + params, signal), after);
        const versions = new Map(page.bouquets.map(bouquet => [bouquet.id, bouquet.version]));
        const selected = ready.selected.filter(bouquet => !versions.has(bouquet.id) || versions.get(bouquet.id) === bouquet.version);
        const bouquets = next ? [...ready.bouquets, ...page.bouquets] : page.bouquets;
        return { readyDispatch: { ...ready, ...page, bouquets, submittedQuery: query, selected },
          error: selected.length < ready.selected.length ? 'Данные букета изменились. Проверьте выбор.' : '' };
      });
      return;
    }
    const dispatch = this.#state.dispatch!;
    if (next && !dispatch.after) return;
    const query = next ? dispatch.submittedQuery : dispatch.query;
    const queryString = new URLSearchParams({ search: query, ...(next ? { after: dispatch.after! } : {}) });
    await this.#read(async signal => {
      const page = readDispatchPage(await this.#get('/stock/transfers/dispatch-lots?' + queryString, signal));
      const byId = new Map(page.lots.map(lot => [lot.id, lot]));
      const selected = dispatch.selected.map(row => {
        const lot = byId.get(row.lot.id);
        return lot ? { ...row, lot, unavailable: false } : row;
      });
      return { dispatch: { ...dispatch, submittedQuery: query, after: page.after, selected,
        lots: next ? [...new Map([...dispatch.lots, ...page.lots].map(lot => [lot.id, lot])).values()] : page.lots,
        listed: true } };
    });
  }
  selectReadyDispatch(lease: TransferLease | null, id: string, checked: boolean) {
    const ready = this.#state.readyDispatch;
    if (!this.#dispatchEditable(lease) || !ready) return;
    const selected = ready.selected.filter(bouquet => bouquet.id !== id);
    if (checked) {
      const bouquet = ready.bouquets.find(item => item.id === id);
      if (!bouquet || selected.length >= 50) return;
      selected.push(bouquet);
    }
    this.#publish({ readyDispatch: { ...ready, selected } });
  }
  addDispatchLot(lease: TransferLease | null, id: string) {
    if (!this.#dispatchEditable(lease) || !this.#state.dispatch) return;
    const dispatch = this.#state.dispatch;
    const lot = dispatch.lots.find(row => row.id === id);
    if (!lot || dispatch.selected.length >= 100 || dispatch.selected.some(row => row.lot.id === id)) return;
    this.#publish({ dispatch: { ...dispatch, selected: [...dispatch.selected, { lot, fresh: '', assembled: '', unavailable: false }] } });
  }
  removeDispatchLot(lease: TransferLease | null, id: string) {
    if (!this.#dispatchEditable(lease) || !this.#state.dispatch) return;
    const dispatch = this.#state.dispatch;
    this.#publish({ dispatch: { ...dispatch, selected: dispatch.selected.filter(row => row.lot.id !== id) } });
  }
  dispatchQuantity(lease: TransferLease | null, id: string, field: 'fresh' | 'assembled', value: string) {
    if (!this.#dispatchEditable(lease) || !this.#state.dispatch || value.length > 128) return;
    const dispatch = this.#state.dispatch;
    this.#publish({ dispatch: { ...dispatch, selected: dispatch.selected.map(row =>
      row.lot.id === id && !row.unavailable ? { ...row, [field]: value } : row) } });
  }
  async refreshDispatch(lease: TransferLease | null) {
    if (!this.#dispatchEditable(lease, true)) return;
    if (this.#state.readyDispatch) { await this.startDispatch(lease); return; }
    const dispatch = this.#state.dispatch!;
    await this.#read(async signal => {
      const destinations = await this.#dispatchOptions(signal);
      const query = new URLSearchParams({ ids: dispatch.selected.map(row => row.lot.id).join(',') });
      const raw = dispatch.selected.length ? await this.#get('/stock/transfers/dispatch-lots?' + query, signal) : null;
      const page = raw ? readDispatchPage(raw) : { lots: [], after: null };
      const ids = new Set(dispatch.selected.map(row => row.lot.id));
      if (page.after || page.lots.some(lot => !ids.has(lot.id))) throw Error('invalid_lots');
      const byId = new Map(page.lots.map(lot => [lot.id, lot]));
      const selected = dispatch.selected.map(row => {
        const lot = byId.get(row.lot.id);
        return lot ? { ...row, lot, unavailable: false } : { ...row, unavailable: true };
      });
      return { mode: 'idle', dispatch: { ...dispatch, destinations, selected, lots: [], listed: false, after: null,
        destination: destinations.some(point => point.value === dispatch.destination) ? dispatch.destination : '' } };
    });
  }
  async confirmDispatch(lease: TransferLease | null) {
    if (!this.#dispatchEditable(lease)) return;
    const { dispatch, readyDispatch } = this.#state;
    const id = () => crypto.randomUUID();
    const command = dispatch && dispatchReady(dispatch)
      ? prepareMaterialDispatch(dispatch.selected, dispatch.destination, id(), id(), id)
      : readyDispatch && readyDispatch.destinations.some(point => point.value === readyDispatch.destination)
        ? prepareReadyDispatch(readyDispatch.selected, readyDispatch.selected, readyDispatch.destination, id(), id(), id) : null;
    if (!command) return;
    this.#intent = { command, body: JSON.stringify(command) };
    await this.#send(this.#intent, false);
  }
  async retry(lease: TransferLease | null) {
    const intent = this.#intent;
    if (this.#allowed(lease) && this.#state.mode === 'unknown' && intent &&
        (this.#isDispatch(intent.command) ? this.mayDispatch : ['stock.transfer.resolve', 'stock.transfer.correct'].includes(intent.command.type)
          ? this.mayReadDiscrepancies && this.#state.canResolve : this.#state.canReceive)) await this.#send(intent, true);
  }
  #isDispatch(command: Command) {
    return command.type === 'stock.transfer.dispatch' || command.type === 'stock.bouquet.transfer.dispatch';
  }
  async #send(intent: Intent, retry: boolean) {
    const request = this.#start(true, retry);
    if (!request) return;
    let mode: State['mode'] = 'unknown';
    let error = '';
    let received: ReadyReceipt | undefined;
    let surplus: SurplusObservation | undefined;
    try {
      request.invoked = true;
      const signal = requestSignal(request.controller.signal, 10000);
      const response = await this.#fetch('/stock/transfers/commands', signal, intent.body);
      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => {});
        if (this.#live(request)) this.#closeAccess();
        return;
      }
      const raw = await this.#json(response, signal);
      const command = intent.command, dispatch = this.#isDispatch(command);
      if (record(raw) && raw.commandId === command.commandId && raw.objectId === command.objectId && record(raw.data) &&
          raw.data.id === command.objectId && (dispatch
            ? raw.data.sourceLocationId === this.location && raw.data.destinationLocationId === command.payload.destinationLocationId
            : raw.data.destinationLocationId === this.location)) {
        if (response.status === 200 && raw.outcome === 'applied' && raw.version === command.expectedVersion + 1) {
          if (command.type === 'stock.bouquet.transfer.dispatch' && !matchesReadyDispatchReceipt(raw.data, command)) {
            throw Error('invalid_ready_dispatch_receipt');
          }
          if (command.type === 'stock.transfer.dispatch' && !matchesMaterialDispatchReceipt(raw.data, command.payload)) {
            throw Error('invalid_material_dispatch_receipt');
          }
          if (command.type === 'stock.transfer.receive' &&
              (!this.#state.current || !matchesIncomingReceipt(raw.data, this.#state.current, command.payload))) {
            throw Error('invalid_material_receipt_progress');
          }
          if (command.type === 'stock.transfer.resolve' &&
              (!this.#state.discrepancyCurrent || !matchesResolution(raw.data, this.#state.discrepancyCurrent, command, this.#state.discrepancyResolutions))) {
            throw Error('invalid_discrepancy_receipt');
          }
          if (command.type === 'stock.transfer.correct' && (!this.#state.correction || !matchesCorrection(raw.data, this.#state.correction, command))) throw Error('invalid_correction_receipt');
          if (command.type === transferSurplusType) {
            if (!this.#state.current || !this.#state.surplus) throw Error('invalid_surplus_receipt');
            surplus = readSurplusResult(raw.data, this.#state.current, this.location, this.actorId, command);
          }
          if (command.type === 'stock.bouquet.transfer.receive') {
            const receipt = readReadyReceipt(raw, command.objectId, this.location);
            const selected = command.payload.lines as readonly { id: string; instanceVersion: number }[];
            const previous = this.#state.readyCurrent?.lines ?? [];
            for (const input of selected) {
              const original = previous.find(line => line.id === input.id);
              const result = receipt.lines.find(line => line.id === input.id);
              if (!result?.received || result.bouquetId !== original?.bouquetId || result.version !== input.instanceVersion + 1) {
                throw Error('invalid_ready_receipt_selection');
              }
            }
            // Current access can change which lines are visible. Shared, unselected lines cannot change.
            for (const result of receipt.lines) {
              if (selected.some(input => input.id === result.id)) continue;
              const original = previous.find(line => line.id === result.id || line.bouquetId === result.bouquetId);
              if (original && (result.id !== original.id || result.bouquetId !== original.bouquetId ||
                  result.version !== original.version || result.received !== original.received)) {
                throw Error('invalid_unselected_ready_receipt_line');
              }
            }
            received = receipt;
          }
          mode = 'applied';
        }
        if (response.status === 409 && raw.outcome === 'version_conflict' && typeof raw.version === 'number' &&
            Number.isSafeInteger(raw.version) && raw.version > command.expectedVersion) mode = 'conflict';
      } else if (!retry && response.status === 400 && record(raw) && raw.error === 'VALIDATION_ERROR') {
        mode = 'conflict';
        error = command.type === 'stock.bouquet.transfer.dispatch' ? 'Выбор букетов устарел. Обновите данные.'
          : dispatch ? 'Остаток устарел или недоступен. Обновите данные.'
          : command.type === 'stock.transfer.correct' ? 'Не удалось исправить приёмку. Обновите список и проверьте количество и причину.'
          : command.type === 'stock.transfer.resolve' ? 'Данные расхождения устарели. Обновите список.'
          : command.type === transferSurplusType ? 'Не удалось записать излишек. Обновите перемещение и проверьте данные.'
          : 'Данные приёмки устарели или недоступны. Обновите перемещение.';
      }
    } catch { /* A missing or invalid receipt leaves the command outcome unknown. */ }
    if (!this.#live(request)) return;
    this.#request = null;
    if (mode !== 'unknown') this.#intent = null;
    if (mode === 'applied' && surplus && this.#state.surplus) {
      this.#publish({ mode, error, surplus: { ...this.#state.surplus, saved: surplus } });
      return;
    }
    this.#publish(mode === 'applied' && !['stock.transfer.resolve', 'stock.transfer.correct'].includes(intent.command.type)
      ? { mode, error, values: {}, defects: {}, readyReceiving: [], ...(received ? { readyCurrent: received } : {}) }
      : { mode, error });
  }
}
