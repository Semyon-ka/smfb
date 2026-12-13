import {record} from '../../stock/schema.js';
import {uuid} from '../../money/schema.js';
import type {Command} from '../../platform/commands.js';
import {accrueManualPayment, recordManualPayment, validAccrual, validPayout} from '../../staff/manual-payments/schema.js';
import type {ShellContext} from '../shell/workspace.js';
import {requestSignal} from '../request-signal.js';
import {cashJson, freeze} from './client.js';

type Lease = Readonly<object>;
type Phase = 'idle' | 'confirming' | 'sending' | 'unknown' | 'saved' | 'conflict' | 'rejected';
type State = Readonly<{phase: Phase; command: Command | null}>;
const idle: State = Object.freeze({phase: 'idle', command: null});
const path = '/staff/manual-payments';
const request = {credentials:'same-origin', cache:'no-store', redirect:'error'} as const;

export class ManualPaymentSession {
  readonly canAdminister: boolean;
  readonly canReceiveCash: boolean;
  readonly canOpen: boolean;
  #state = idle;
  #controller: AbortController | null = null;
  #listeners = new Set<() => void>();

  constructor(context: ShellContext, private readonly lease: () => Lease | null,
    private readonly fetcher: typeof fetch, private readonly refreshCash: (lease: Lease) => void) {
    const {role, permissions} = context.access, store = context.location.kind === 'store';
    this.canAdminister = store && role === 'admin' && permissions.includes('payroll.write');
    this.canReceiveCash = store && role === 'florist' &&
      ['section.cash','cash.read','cash.record'].every(permission => permissions.includes(permission));
    this.canOpen = store;
  }

  get snapshot(): State { return this.lease() ? this.#state : idle; }
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  #publish(state: State) {
    this.#state = freeze(state);
    for (const listener of this.#listeners) listener();
  }
  suspend() {
    this.#controller?.abort();
    this.#controller = null;
    const command = this.#state.command;
    this.#publish(command && ['sending', 'unknown'].includes(this.#state.phase) ? {phase: 'unknown', command} : idle);
  }
  dispose() {
    this.#controller?.abort();
    this.#controller = null;
    this.#publish(idle);
    this.#listeners.clear();
  }

  async readOptions(mode: 'mine' | 'employees' | 'accruals', lease: Lease, signal: AbortSignal, selection?: string): Promise<unknown> {
    if (lease !== this.lease() || !this.canOpen || mode !== 'mine' && !this.canAdminister) throw Error('unavailable');
    if (selection !== undefined && !uuid(selection) || mode === 'accruals' && !selection) throw Error('unavailable');
    const endpoint = mode === 'mine' ? '/mine' + (selection ? '?after=' + encodeURIComponent(selection) : '') :
      '/entry-options' + (selection ? '?employeeId=' + encodeURIComponent(selection) : '');
    const deadline = requestSignal(signal, 10000);
    const response = await this.fetcher(path + endpoint, {...request, method:'GET', signal:deadline});
    if (response.status !== 200) { await response.body?.cancel(); throw Error('unavailable'); }
    const result = await cashJson(response, deadline);
    if (lease !== this.lease() || deadline.aborted) throw Error('unavailable');
    return result;
  }

  prepare(command: Command, lease: Lease) {
    if (lease !== this.lease() || ['confirming','sending','unknown'].includes(this.#state.phase)) return;
    if (command.type === accrueManualPayment ? !this.canAdminister || !validAccrual(command.payload) :
      command.type !== recordManualPayment || !validPayout(command.payload) || command.payload.kind !== 'staff' ||
      !(this.canAdminister || this.canReceiveCash && command.payload.source === 'register')) return;
    this.#publish({phase:'confirming', command});
  }
  back(lease: Lease) {
    if (lease === this.lease() && this.#state.phase === 'confirming') this.#publish(idle);
  }
  async send(lease: Lease, retry = false) {
    const {command, phase} = this.#state;
    if (lease !== this.lease() || !command || phase !== (retry ? 'unknown' : 'confirming')) return;
    const controller = new AbortController();
    this.#controller = controller;
    this.#publish({phase:'sending', command});
    const live = () => lease === this.lease() && this.#controller === controller;
    if (!live()) return;
    const signal = requestSignal(controller.signal, 10000);
    try {
      const response = await this.fetcher(path + '/commands', {...request, method:'POST', signal,
        headers:{'content-type':'application/json'}, body:JSON.stringify(command)});
      const receipt = await cashJson(response, signal);
      signal.throwIfAborted();
      if (!live()) return;
      if (!record(receipt)) throw Error();
      const correlated = receipt.commandId === command.commandId && receipt.objectId === command.objectId;
      if (response.status === 200 && correlated && receipt.outcome === 'applied' && receipt.version === command.expectedVersion + 1) {
        this.#controller = null;
        this.#publish({phase:'saved', command:null});
        if (command.payload.source === 'register') this.refreshCash(lease);
      } else if (response.status === 409 && correlated && receipt.outcome === 'version_conflict') {
        this.#controller = null;
        this.#publish({phase:'conflict', command:null});
      } else if (!retry && (
        response.status === 401 && receipt.error === 'AUTHENTICATION_REQUIRED' ||
        response.status === 403 && receipt.error === 'FORBIDDEN' ||
        response.status === 400 && receipt.error === 'VALIDATION_ERROR')) {
        this.#controller = null;
        this.#publish({phase:'rejected', command:null});
      } else throw Error();
    } catch {
      if (!live()) return;
      this.#controller = null;
      this.#publish({phase:'unknown', command});
    }
  }
}
