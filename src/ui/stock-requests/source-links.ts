import { keys, uuid } from '../../stock/requests/schema.js';
import type { Command } from '../../platform/commands.js';
import { StockRequestReadError } from './reader.js';
import { readPrivateJson } from './private-reader.js';

export type SourceLinkSnapshot = Readonly<{ version: number; data: Readonly<{ id: string; locationId: string;
  sourceLocationId: string; enabled: boolean; actorId: string; commandId: string; occurredAt: string }> }>;
export type SourceLinkChoice = Readonly<{ id: string; sourceLocationId: string; name: string; kind: 'store' | 'warehouse'; enabled: boolean }>;
export type SourceLinksPage = Readonly<{ links: readonly SourceLinkChoice[]; hasMore: boolean }>;
type Scope = Readonly<{ locationId: string; actorId: string }>;
export type PreparedSourceLinkCommand = Readonly<{ command: Command; body: string; base: SourceLinkSnapshot; scope: Scope }>;
export type SourceLinkCommandOutcome = Readonly<{ outcome: 'applied' | 'version_conflict'; snapshot: SourceLinkSnapshot }> |
  Readonly<{ outcome: 'unknown' | 'denied' | 'not_sent' }> |
  Readonly<{ outcome: 'rejected'; code: 'VALIDATION_ERROR' | 'NOT_FOUND' | 'IDEMPOTENCY_MISMATCH' }>;
export class StockSourceLinkProposalError extends Error {
  readonly code = 'invalid_proposal';
  constructor() { super('invalid_proposal'); this.name = 'StockSourceLinkProposalError'; }
}
const invalid = (): never => { throw new StockRequestReadError('invalid_response'); };
const badProposal = (): never => { throw new StockSourceLinkProposalError(); };
const dataKeys = ['id', 'locationId', 'sourceLocationId', 'enabled', 'actorId', 'commandId', 'occurredAt'];
const preparedCommands = new WeakSet<PreparedSourceLinkCommand>();
function point(v: unknown): string {
  if (typeof v !== 'string' || !v.trim() || v.length > 128 || v === '.' || v === '..') return invalid();
  try { encodeURIComponent(v); } catch { return invalid(); } return v;
}
function timestamp(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) &&
    Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
}
function readSourceLinks(value: unknown, locationId: string, afterId: string): SourceLinksPage {
  try {
    value = structuredClone(value);
    if (!keys(value, ['links', 'hasMore']) || !Array.isArray(value.links) || value.links.length > 100 ||
        typeof value.hasMore !== 'boolean' || (value.hasMore && value.links.length !== 100)) return invalid();
    let previous = afterId; const sources = new Set<string>();
    const links = value.links.map((row): SourceLinkChoice => {
      if (!keys(row, ['id', 'sourceLocationId', 'name', 'kind', 'enabled']) || !uuid(row.id) || row.id <= previous ||
          typeof row.sourceLocationId !== 'string' || point(row.sourceLocationId) === locationId || sources.has(row.sourceLocationId) || typeof row.name !== 'string' ||
          !row.name.trim() || row.name.length > 256 || (row.kind !== 'warehouse' && row.kind !== 'store') || typeof row.enabled !== 'boolean') return invalid();
      try { encodeURIComponent(row.name); } catch { return invalid(); }
      previous = row.id; sources.add(row.sourceLocationId);
      return Object.freeze({ id: row.id, sourceLocationId: row.sourceLocationId, name: row.name, kind: row.kind, enabled: row.enabled });
    });
    return Object.freeze({ links: Object.freeze(links), hasMore: value.hasMore });
  } catch { return invalid(); }
}
// Management link identity/version are NOT the public source availability DTO.
export function readSourceLinkSnapshot(value: unknown, locationId: string, expectedId: string, sourceLocationId: string): SourceLinkSnapshot {
  try {
    value = structuredClone(value);
    if (!keys(value, ['version', 'data']) || !Number.isSafeInteger(value.version) || (value.version as number) < 1 ||
        !keys(value.data, dataKeys)) return invalid();
    const d = value.data;
    if (!uuid(expectedId) || d.id !== expectedId || point(d.locationId) !== point(locationId) ||
        point(d.sourceLocationId) !== point(sourceLocationId) || d.sourceLocationId === d.locationId ||
        typeof d.enabled !== 'boolean' || !uuid(d.actorId) || !uuid(d.commandId) || !timestamp(d.occurredAt)) return invalid();
    return Object.freeze({ version: value.version as number, data: Object.freeze({ id: expectedId, locationId,
      sourceLocationId, enabled: d.enabled, actorId: d.actorId, commandId: d.commandId, occurredAt: d.occurredAt }) });
  } catch { return invalid(); }
}
// Standalone explicit read only. A future verified scope/lease owner must discard stale reads,
// recheck context before every action, and hide/discard on scope change/denial. This is NOT authorization.
export class StockSourceLinkReads {
  constructor(readonly locationId: string, private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {
    try { point(locationId); } catch { throw new StockRequestReadError('invalid_query'); }
  }
  async get(linkId: string, sourceLocationId: string, caller: AbortSignal): Promise<SourceLinkSnapshot> {
    try { if (!uuid(linkId) || point(sourceLocationId) === this.locationId) throw new Error(); }
    catch { throw new StockRequestReadError('invalid_query'); }
    return this.#read(`/stock/source-links/${linkId}`, sourceLocationId, caller, linkId);
  }
  async getBySource(sourceLocationId: string, caller: AbortSignal): Promise<SourceLinkSnapshot> {
    try { if (point(sourceLocationId) === this.locationId) throw new Error(); }
    catch { throw new StockRequestReadError('invalid_query'); }
    return this.#read(`/stock/source-links/by-source/${encodeURIComponent(sourceLocationId)}`, sourceLocationId, caller, null);
  }
  async list(afterId: string, caller: AbortSignal): Promise<SourceLinksPage> {
    if (afterId !== '' && !uuid(afterId)) throw new StockRequestReadError('invalid_query');
    // 100 escaped256-code-unit names plus128-code-unit point IDs fit below256KiB.
    const value = await this.#json(`/stock/source-links?after=${afterId}`, caller, 256 * 1024);
    return readSourceLinks(value, this.locationId, afterId);
  }
  async #read(path: string, sourceLocationId: string, caller: AbortSignal, expectedId: string | null): Promise<SourceLinkSnapshot> {
    let value = await this.#json(path, caller);
    if (expectedId === null) {
      value = structuredClone(value);
      if (!keys(value, ['version', 'data']) || !keys(value.data, dataKeys) || !uuid(value.data.id)) return invalid();
      expectedId = value.data.id;
    }
    return readSourceLinkSnapshot(value, this.locationId, expectedId, sourceLocationId);
  }
  async #json(path: string, caller: AbortSignal, maximum = 16 * 1024): Promise<unknown> {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)]); signal.throwIfAborted();
    let response: Response | undefined;
    try {
      response = await this.fetcher(path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
      signal.throwIfAborted();
      if (response.status !== 200) throw new StockRequestReadError(response.status === 401 || response.status === 403 ? 'denied' :
        response.status === 404 ? 'not_found' : response.status === 400 ? 'invalid_query' : 'unavailable');
      if (response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return invalid();
      const value = await readPrivateJson(response, signal, maximum, true); signal.throwIfAborted(); return value;
    } catch (error) {
      try { void response?.body?.cancel().catch(() => {}); } catch { /* No raw error or body escapes. */ }
      signal.throwIfAborted();
      if (error instanceof StockRequestReadError) throw error; throw new StockRequestReadError('unavailable');
    }
  }
}
// Edit an EXISTING explicit known-ID snapshot only; no creation from a failed/absent read,
// source picker/discovery, confirmation, subscriptions, storage, or automatic request.
export function prepareSourceLinkCommand(inputScope: Scope, inputPayload: unknown, inputBase: unknown): PreparedSourceLinkCommand {
  try {
    const scope = structuredClone(inputScope), payload = structuredClone(inputPayload), raw = structuredClone(inputBase);
    if (!keys(scope, ['locationId', 'actorId']) || !uuid(scope.actorId) || !keys(payload, ['sourceLocationId', 'enabled']) ||
        typeof payload.enabled !== 'boolean' || !keys(raw, ['version', 'data']) || !keys(raw.data, dataKeys) || !uuid(raw.data.id)) return badProposal();
    const base = readSourceLinkSnapshot(raw, point(scope.locationId), raw.data.id, point(payload.sourceLocationId));
    if (base.version >= Number.MAX_SAFE_INTEGER) return badProposal();
    const command: Command = Object.freeze({ schemaVersion: 1, commandId: crypto.randomUUID(), type: 'stock.source.set',
      objectId: base.data.id, expectedVersion: base.version, payload: Object.freeze(payload) });
    const body = JSON.stringify(command);
    if (new TextEncoder().encode(body).byteLength > 16 * 1024) return badProposal();
    const prepared = Object.freeze({ command, body, base, scope: Object.freeze(scope) }); preparedCommands.add(prepared); return prepared;
  } catch { return badProposal(); }
}
function receipt(prepared: PreparedSourceLinkCommand, value: unknown, status: number): SourceLinkCommandOutcome {
  if (keys(value, ['error'])) {
    if ((status === 400 && value.error === 'VALIDATION_ERROR') || (status === 404 && value.error === 'NOT_FOUND') ||
        (status === 409 && value.error === 'IDEMPOTENCY_MISMATCH')) return Object.freeze({ outcome: 'rejected', code: value.error });
    return invalid();
  }
  if (!keys(value, ['commandId', 'objectId', 'outcome', 'version', 'data'])) return invalid();
  const c = prepared.command, applied = status === 200 && value.outcome === 'applied', conflict = status === 409 && value.outcome === 'version_conflict';
  if ((!applied && !conflict) || value.commandId !== c.commandId || value.objectId !== c.objectId) return invalid();
  const snapshot = readSourceLinkSnapshot({ version: value.version, data: value.data }, prepared.scope.locationId, c.objectId, prepared.base.data.sourceLocationId);
  const d = snapshot.data;
  if (applied ? snapshot.version !== c.expectedVersion + 1 || d.enabled !== c.payload.enabled ||
      d.actorId !== prepared.scope.actorId || d.commandId !== c.commandId : snapshot.version <= c.expectedVersion) return invalid();
  return Object.freeze({ outcome: applied ? 'applied' : 'version_conflict', snapshot });
}
// Explicit send/exact-byte retry only. A saved applied/conflict receipt can be historical;
// never treat it as fresh state or automatically rebase409. Invoked abort is not rollback.
export class StockSourceLinkCommands {
  constructor(private readonly fetcher: typeof fetch = (path, init) => globalThis.fetch(path, init)) {}
  async send(prepared: PreparedSourceLinkCommand, caller: AbortSignal): Promise<SourceLinkCommandOutcome> {
    if (!preparedCommands.has(prepared)) return badProposal();
    const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)]);
    if (signal.aborted) return Object.freeze({ outcome: 'not_sent' });
    let response: Response | undefined;
    try {
      response = await this.fetcher('/stock/source-links/commands', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'content-type': 'application/json' }, body: prepared.body, signal });
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => {}); return Object.freeze({ outcome: 'denied' });
      }
      if (response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return invalid();
      const value = await readPrivateJson(response, signal, 16 * 1024, true); signal.throwIfAborted(); return receipt(prepared, value, response.status);
    } catch {
      try { void response?.body?.cancel().catch(() => {}); } catch { /* Late/stalled response is not rollback. */ }
      return Object.freeze({ outcome: 'unknown' });
    }
  }
}
