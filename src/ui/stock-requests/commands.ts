import { keys, uuid, validRequest } from '../../stock/requests/schema.js';
import type { Command, Data } from '../../platform/commands.js';
import { readRequestSnapshot } from './reader.js';
import type { RequestSnapshot } from './reader.js';

type RequestCommandType = 'stock.request.create' | 'stock.request.comment' | 'stock.request.state' | 'stock.request.progress';
type Scope = Readonly<{ locationId: string; actorId: string }>;
export type PreparedRequestCommand = Readonly<{ command: Command; body: string; base: RequestSnapshot | null; scope: Scope }>;
export type RequestCommandOutcome = Readonly<{ outcome: 'applied' | 'version_conflict'; snapshot: RequestSnapshot }> |
  Readonly<{ outcome: 'unknown' | 'denied' | 'not_sent' }> |
  Readonly<{ outcome: 'rejected'; code: 'VALIDATION_ERROR' | 'NOT_FOUND' | 'IDEMPOTENCY_MISMATCH' }>;
export class StockRequestProposalError extends Error {
  readonly code = 'invalid_proposal';
  constructor() { super('invalid_proposal'); this.name = 'StockRequestProposalError'; }
}
const invalid = (): never => { throw new StockRequestProposalError(); };
const preparedCommands = new WeakSet<PreparedRequestCommand>();
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
function frozen<T>(v: T): T {
  if (v !== null && typeof v === 'object') { Object.values(v).forEach(frozen); Object.freeze(v); } return v;
}
// Memory-only proposal, not authorization or confirmation. The future verified scope owner must
// guard every explicit action and response, hide on checking, dispose on scope change/denial and
// retain exact bytes only for same-scope unknown recovery. Nothing here mounts or subscribes.
export function prepareRequestCommand(scope: Scope, type: RequestCommandType, payload: unknown, inputBase: unknown | null): PreparedRequestCommand {
  try {
    scope = structuredClone(scope); payload = structuredClone(payload); inputBase = structuredClone(inputBase);
    if (!keys(scope, ['locationId', 'actorId']) || typeof scope.locationId !== 'string' || !scope.locationId.trim() ||
        scope.locationId.length > 128 || !uuid(scope.actorId) || !record(payload) || !validRequest(type, payload as Data)) return invalid();
    const entries = type === 'stock.request.create' ? payload.lines : type === 'stock.request.progress' ? payload.fulfilled : null;
    if (Array.isArray(entries) && Object.keys(entries).some(key => !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= entries.length)) return invalid();
    const base = inputBase === null ? null : readRequestSnapshot(JSON.parse(JSON.stringify(inputBase)), scope.locationId);
    if ((type === 'stock.request.create') !== (base === null) || (base && base.version >= Number.MAX_SAFE_INTEGER)) return invalid();
    if (base) {
      const terminal = base.data.status === 'closed' || base.data.status === 'cancelled';
      if (type !== 'stock.request.comment' && terminal) return invalid();
      if (type === 'stock.request.state' && (payload.status === base.data.status ||
          (payload.status === 'in_progress' && base.data.status !== 'open'))) return invalid();
      if (type === 'stock.request.progress') {
        const values = payload.fulfilled as readonly Readonly<{ lineId: string; quantity: number }>[];
        if (values.length !== base.data.lines.length || base.data.lines.some(line =>
          !values.some(value => value.lineId === line.id && value.quantity <= line.quantity))) return invalid();
      }
    }
    // Validate the detached copy above: accessors on caller data are never read twice.
    const command: Command = frozen({ schemaVersion: 1, commandId: crypto.randomUUID(), type,
      objectId: base?.data.id ?? crypto.randomUUID(), expectedVersion: base?.version ?? 0, payload: payload as Data });
    const body = JSON.stringify(command);
    // Same actual Fastify bodyLimit; UTF-8 bytes, not UTF-16 code units or payload-only size.
    if (new TextEncoder().encode(body).byteLength > 16 * 1024) return invalid();
    // Array holes become null on the wire; shared schema's every() skips holes in memory.
    if (!validRequest(type, (JSON.parse(body) as Command).payload)) return invalid();
    const prepared = frozen({ command, body, base, scope });
    preparedCommands.add(prepared); return prepared;
  } catch { return invalid(); }
}
function appliedMatches(p: PreparedRequestCommand, current: RequestSnapshot): boolean {
  const c = p.command, data = current.data, event = data.lastEvent, base = p.base?.data;
  if (current.version !== c.expectedVersion + 1 || event.action !== c.type.slice('stock.request.'.length) ||
      event.commandId !== c.commandId || event.actorId !== p.scope.actorId || event.comment !== (c.payload.comment as string).trim()) return false;
  if (!base) {
    const lines = c.payload.lines as readonly Readonly<{ id: string; productId: string | null; name: string; description: string; quantity: number }>[];
    return data.status === 'open' && data.createdBy === p.scope.actorId && data.neededAt === c.payload.neededAt &&
      data.lines.length === lines.length && data.lines.every((line, i) => {
        const proposed = lines[i]!;
        // Catalog name/unit are resolved by the server, not invented from a possibly stale UI label.
        return line.id === proposed.id && line.productId === proposed.productId && line.description === proposed.description.trim() &&
          line.quantity === proposed.quantity && line.reportedFulfilledQuantity === 0 &&
          (proposed.productId !== null || (line.name === proposed.name.trim() && line.unit === null));
      });
  }
  const expectedStatus = c.type === 'stock.request.state' ? c.payload.status : base.status;
  if (data.status !== expectedStatus || data.neededAt !== base.neededAt || data.createdBy !== base.createdBy ||
      data.createdAt !== base.createdAt || data.lines.length !== base.lines.length) return false;
  const closing = c.type === 'stock.request.state' && (expectedStatus === 'closed' || expectedStatus === 'cancelled');
  if (closing ? data.completedBy !== p.scope.actorId || data.completedAt !== event.occurredAt :
      data.completedBy !== base.completedBy || data.completedAt !== base.completedAt) return false;
  return data.lines.every((line, i) => {
    const original = base.lines[i]!, values = c.payload.fulfilled as readonly Readonly<{ lineId: string; quantity: number }>[] | undefined;
    const fulfilled = c.type === 'stock.request.progress' ? values!.find(value => value.lineId === line.id)?.quantity : original.reportedFulfilledQuantity;
    return line.id === original.id && line.productId === original.productId && line.name === original.name &&
      line.description === original.description && line.unit === original.unit && line.quantity === original.quantity &&
      line.reportedFulfilledQuantity === fulfilled;
  });
}
// Stateless transport only. Construction/preparation/receipt parsing do not issue GET or retry.
// A validated receipt can be historical (including a saved409); a new change needs a fresh GET,
// new proposal and explicit confirmation. Aborting an invoked write is NOT proof of rollback.
export class StockRequestCommands {
  constructor(private readonly fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init)) {}
  async send(prepared: PreparedRequestCommand, caller: AbortSignal): Promise<RequestCommandOutcome> {
    if (!preparedCommands.has(prepared)) return invalid();
    const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)]);
    if (signal.aborted) return Object.freeze({ outcome: 'not_sent' });
    try {
      const response = await this.fetcher('/stock/requests/commands', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body: prepared.body, signal });
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) return Object.freeze({ outcome: 'denied' });
      const body: unknown = JSON.parse(await response.text()); signal.throwIfAborted();
      if (!record(body)) throw new Error('INVALID_RECEIPT');
      if ((response.status === 400 && body.error === 'VALIDATION_ERROR') || (response.status === 404 && body.error === 'NOT_FOUND') ||
          (response.status === 409 && body.error === 'IDEMPOTENCY_MISMATCH'))
        return Object.freeze({ outcome: 'rejected', code: body.error });
      const applied = response.status === 200 && body.outcome === 'applied';
      const conflict = response.status === 409 && body.outcome === 'version_conflict';
      if ((!applied && !conflict) || body.commandId !== prepared.command.commandId || body.objectId !== prepared.command.objectId)
        throw new Error('INVALID_RECEIPT');
      const snapshot = readRequestSnapshot({ version: body.version, data: body.data }, prepared.scope.locationId, prepared.command.objectId);
      if (applied ? !appliedMatches(prepared, snapshot) : snapshot.version <= prepared.command.expectedVersion) throw new Error('INVALID_RECEIPT');
      return Object.freeze({ outcome: applied ? 'applied' : 'version_conflict', snapshot });
    } catch { return Object.freeze({ outcome: 'unknown' }); }
  }
}
