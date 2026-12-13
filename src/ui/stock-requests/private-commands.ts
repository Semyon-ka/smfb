import { keys, uuid } from '../../stock/requests/schema.js';
import type { Command } from '../../platform/commands.js';
import { readPrivateHoldSnapshot, readPrivateJson } from './private-reader.js';
import type { PrivateHoldSnapshot } from './private-reader.js';

type Scope = Readonly<{ locationId: string; actorId: string }>;
export type PreparedPrivateHoldCommand = Readonly<{ command: Command; body: string; base: PrivateHoldSnapshot; scope: Scope }>;
export type PrivateHoldCommandOutcome = Readonly<{ outcome: 'applied' | 'version_conflict'; snapshot: PrivateHoldSnapshot }> |
  Readonly<{ outcome: 'unknown' | 'denied' | 'not_sent' }> |
  Readonly<{ outcome: 'rejected'; code: 'VALIDATION_ERROR' | 'NOT_FOUND' | 'IDEMPOTENCY_MISMATCH' }>;
export class StockPrivateHoldProposalError extends Error {
  readonly code = 'invalid_proposal';
  constructor() { super('invalid_proposal'); this.name = 'StockPrivateHoldProposalError'; }
}
const invalid = (): never => { throw new StockPrivateHoldProposalError(); };
const preparedCommands = new WeakSet<PreparedPrivateHoldCommand>();
const dataKeys = ['lotId', 'productId', 'locationId', 'freeQuantity', 'heldQuantity', 'availableQuantity', 'comment', 'actorId', 'commandId', 'occurredAt'];
function frozen<T>(value: T): T {
  if (value !== null && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); } return value;
}
// Proposal, not authorization/confirmation. No subscriptions, owner, UI or automatic request.
// A future COMPLETE verified warehouse scope/lease owner must guard every action and receipt,
// hide on checking and discard on scope change/denial. This mirrors the existing absolute wire
// API (including zero); it does NOT approve a release/dispatch workflow or stock movement.
export function preparePrivateHoldCommand(inputScope: Scope, inputPayload: unknown, inputBase: unknown): PreparedPrivateHoldCommand {
  try {
    const scope = structuredClone(inputScope), payload = structuredClone(inputPayload), raw = structuredClone(inputBase);
    if (!keys(scope, ['locationId', 'actorId']) || typeof scope.locationId !== 'string' || !uuid(scope.actorId) ||
        !keys(payload, ['quantity', 'comment']) || typeof payload.quantity !== 'number' || !Number.isInteger(payload.quantity) ||
        payload.quantity < 0 || payload.quantity > 2147483647 || typeof payload.comment !== 'string' || payload.comment.length > 1000 ||
        !keys(raw, ['version', 'data']) || !keys(raw.data, dataKeys) || !uuid(raw.data.lotId)) return invalid();
    const base = readPrivateHoldSnapshot(raw, scope.locationId, raw.data.lotId);
    if (base.version >= Number.MAX_SAFE_INTEGER || payload.quantity > base.data.freeQuantity) return invalid();
    const command: Command = frozen({ schemaVersion: 1, commandId: crypto.randomUUID(), type: 'stock.hold.set',
      objectId: base.data.lotId, expectedVersion: base.version, payload });
    const body = JSON.stringify(command);
    if (new TextEncoder().encode(body).byteLength > 16 * 1024) return invalid();
    const prepared = frozen({ command, body, base, scope }); preparedCommands.add(prepared); return prepared;
  } catch { return invalid(); }
}
function receipt(prepared: PreparedPrivateHoldCommand, value: unknown, status: number): PrivateHoldCommandOutcome {
  if (keys(value, ['error'])) {
    if ((status === 400 && value.error === 'VALIDATION_ERROR') || (status === 404 && value.error === 'NOT_FOUND') ||
        (status === 409 && value.error === 'IDEMPOTENCY_MISMATCH')) return Object.freeze({ outcome: 'rejected', code: value.error });
    throw new Error('INVALID_RECEIPT');
  }
  if (!keys(value, ['commandId', 'objectId', 'outcome', 'version', 'data']) || !keys(value.data, dataKeys)) throw new Error('INVALID_RECEIPT');
  const c = prepared.command, applied = status === 200 && value.outcome === 'applied', conflict = status === 409 && value.outcome === 'version_conflict';
  if ((!applied && !conflict) || value.commandId !== c.commandId || value.objectId !== c.objectId) throw new Error('INVALID_RECEIPT');
  const snapshot = readPrivateHoldSnapshot({ version: value.version, data: value.data }, prepared.scope.locationId, c.objectId), d = snapshot.data;
  if (d.productId !== prepared.base.data.productId || (applied ? snapshot.version !== c.expectedVersion + 1 ||
      d.freeQuantity !== prepared.base.data.freeQuantity || d.heldQuantity !== c.payload.quantity || d.comment !== c.payload.comment ||
      d.actorId !== prepared.scope.actorId || d.commandId !== c.commandId || d.occurredAt === null : snapshot.version <= c.expectedVersion))
    throw new Error('INVALID_RECEIPT');
  return Object.freeze({ outcome: applied ? 'applied' : 'version_conflict', snapshot });
}
// Explicit caller send/retry only; saved receipts can be historical. New edits require fresh
// snapshot/proposal/confirmation, never automatic409 rebase. Invoked abort is not rollback.
export class StockPrivateHoldCommands {
  constructor(private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {}
  async send(prepared: PreparedPrivateHoldCommand, caller: AbortSignal): Promise<PrivateHoldCommandOutcome> {
    if (!preparedCommands.has(prepared)) return invalid();
    const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)]);
    if (signal.aborted) return Object.freeze({ outcome: 'not_sent' });
    let response: Response | undefined;
    try {
      response = await this.fetcher('/stock/private-holds/commands', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        redirect: 'error', headers: { 'content-type': 'application/json' }, body: prepared.body, signal });
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => {}); return Object.freeze({ outcome: 'denied' });
      }
      if (response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        void response.body?.cancel().catch(() => {}); throw new Error('INVALID_RECEIPT');
      }
      const value = await readPrivateJson(response, signal, 16 * 1024, true); signal.throwIfAborted();
      return receipt(prepared, value, response.status);
    } catch {
      // Also clean up a late response received AFTER caller abort, before decoding starts.
      try { void response?.body?.cancel().catch(() => {}); } catch { /* No raw body/exception escapes. */ }
      return Object.freeze({ outcome: 'unknown' });
    }
  }
}
