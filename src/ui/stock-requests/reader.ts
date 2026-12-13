// Transport only: an eventual mounted owner must guard the live scope and discard old generations.
// Construction does not read, store data, retry, subscribe, or issue business commands.
export type RequestStatus = 'open' | 'in_progress' | 'closed' | 'cancelled';
type Unit = 'piece' | 'sheet' | null;
type Fulfilled = Readonly<{ lineId: string; quantity: number }>;
export type RequestEvent = Readonly<{ version: number; action: 'create' | 'comment' | 'state' | 'progress';
  status: RequestStatus; fulfilled: readonly Fulfilled[]; comment: string; actorId: string; commandId: string; occurredAt: string }>;
export type RequestLine = Readonly<{ id: string; productId: string | null; name: string; description: string; unit: Unit;
  quantity: number; reportedFulfilledQuantity: number; remainingQuantity: number; cancelledQuantity: number; closedUnfulfilledQuantity: number }>;
export type RequestSnapshot = Readonly<{ version: number; data: Readonly<{ id: string; locationId: string; neededAt: string | null;
  createdBy: string; createdAt: string; status: RequestStatus; completedBy: string | null; completedAt: string | null;
  lines: readonly RequestLine[]; lastEvent: RequestEvent }> }>;
export type RequestPage = Readonly<{ requests: readonly RequestSnapshot[]; hasMore: boolean }>;
export type RequestHistory = Readonly<{ events: readonly RequestEvent[]; hasMore: boolean }>;
export type RequestCatalog = Readonly<{ products: readonly Readonly<{ id: string; name: string; unit: Unit }>[]; hasMore: boolean }>;
export type RequestPhotoTarget = Readonly<{ id: string; lineId: string }>;
// The parent scope comes from the verified request, not from an opaque handle or wire hint.
export type RequestPhotoTargets = Readonly<{ requestId: string; locationId: string; targets: readonly RequestPhotoTarget[] }>;
export type RequestPhoto = Readonly<{ id: string; targetId: string; lineId: string;
  recordedState: 'pending' | 'ready' | 'linked' | 'expired'; version: number }>;
export type RequestPhotos = Readonly<{ photos: readonly RequestPhoto[]; hasMore: boolean }>;
export type RequestSearch = Readonly<{ query: string; status: RequestStatus | null; afterId: string }>;
export type CatalogSearch = Readonly<{ query: string; afterId: string }>;
type ErrorCode = 'invalid_query' | 'invalid_response' | 'denied' | 'not_found' | 'unavailable';
export class StockRequestReadError extends Error {
  constructor(readonly code: ErrorCode) { super(code); this.name = 'StockRequestReadError'; }
}
const invalid = (): never => { throw new StockRequestReadError('invalid_response'); };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const statuses: readonly RequestStatus[] = ['open', 'in_progress', 'closed', 'cancelled'];
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown, max: number, required = false): string {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) return invalid(); return value;
}
function identifier(value: unknown): string { if (typeof value !== 'string' || !uuid.test(value)) return invalid(); return value; }
function integer(value: unknown, min = 0, max = 2147483647): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return invalid(); return value;
}
function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return invalid();
  const date = new Date(value); if (!Number.isFinite(date.valueOf()) || date.toISOString() !== value) return invalid(); return value;
}
function status(value: unknown): RequestStatus { if (!statuses.includes(value as RequestStatus)) return invalid(); return value as RequestStatus; }
function unit(value: unknown): Unit { if (value !== null && value !== 'piece' && value !== 'sheet') return invalid(); return value; }
function list(value: unknown, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) return invalid(); return value as unknown[];
}
function unique(ids: readonly string[]): void { if (new Set(ids).size !== ids.length) invalid(); }
function pageMore(value: unknown, length: number): boolean {
  if (typeof value !== 'boolean' || (value && length !== 100)) return invalid(); return value;
}
function ordered(ids: readonly string[], afterId: string): void {
  let previous = afterId; for (const id of ids) { if (id <= previous) invalid(); previous = id; }
}
function readEvent(value: unknown): RequestEvent {
  const raw = object(value), version = integer(raw.version, 1, Number.MAX_SAFE_INTEGER);
  if (!['create', 'comment', 'state', 'progress'].includes(raw.action as string)) return invalid();
  const fulfilled = list(raw.fulfilled, 1, 50).map(value => { const item = object(value);
    return Object.freeze({ lineId: identifier(item.lineId), quantity: integer(item.quantity) }); });
  unique(fulfilled.map(item => item.lineId));
  return Object.freeze({ version, action: raw.action as RequestEvent['action'], status: status(raw.status),
    fulfilled: Object.freeze(fulfilled), comment: text(raw.comment, 2000), actorId: identifier(raw.actorId),
    commandId: identifier(raw.commandId), occurredAt: timestamp(raw.occurredAt) });
}
export function readRequestSnapshot(value: unknown, locationId: string, expectedId?: string): RequestSnapshot {
  const raw = object(value), data = object(raw.data), version = integer(raw.version, 1, Number.MAX_SAFE_INTEGER);
  const id = identifier(data.id), requestStatus = status(data.status);
  if (data.locationId !== locationId || !locationId || (expectedId !== undefined && id !== expectedId)) return invalid();
  const lastEvent = readEvent(data.lastEvent);
  if (lastEvent.version !== version || lastEvent.status !== requestStatus) return invalid();
  const lines = list(data.lines, 1, 50).map(value => { const item = object(value);
    const quantity = integer(item.quantity, 1), reportedFulfilledQuantity = integer(item.reportedFulfilledQuantity, 0, quantity);
    const remainingQuantity = integer(item.remainingQuantity), cancelledQuantity = integer(item.cancelledQuantity);
    const closedUnfulfilledQuantity = integer(item.closedUnfulfilledQuantity), left = quantity - reportedFulfilledQuantity;
    const terminal = requestStatus === 'closed' || requestStatus === 'cancelled';
    if (remainingQuantity !== (terminal ? 0 : left) || cancelledQuantity !== (requestStatus === 'cancelled' ? left : 0) ||
      closedUnfulfilledQuantity !== (requestStatus === 'closed' ? left : 0)) return invalid();
    return Object.freeze({ id: identifier(item.id), productId: item.productId === null ? null : identifier(item.productId),
      name: text(item.name, 200, true), description: text(item.description, 1000), unit: unit(item.unit), quantity,
      reportedFulfilledQuantity, remainingQuantity, cancelledQuantity, closedUnfulfilledQuantity });
  });
  unique(lines.map(line => line.id));
  if (lastEvent.fulfilled.length !== lines.length || lines.some(line =>
    lastEvent.fulfilled.find(item => item.lineId === line.id)?.quantity !== line.reportedFulfilledQuantity)) return invalid();
  const completedBy = data.completedBy === null ? null : identifier(data.completedBy);
  const completedAt = data.completedAt === null ? null : timestamp(data.completedAt);
  const terminal = requestStatus === 'closed' || requestStatus === 'cancelled';
  if ((completedBy !== null) !== terminal || (completedAt !== null) !== terminal) return invalid();
  return Object.freeze({ version, data: Object.freeze({ id, locationId, neededAt: data.neededAt === null ? null : timestamp(data.neededAt),
    createdBy: identifier(data.createdBy), createdAt: timestamp(data.createdAt), status: requestStatus, completedBy, completedAt,
    lines: Object.freeze(lines), lastEvent }) });
}
export function readRequestPage(value: unknown, locationId: string, afterId: string, filter: RequestStatus | null = null): RequestPage {
  const raw = object(value), requests = list(raw.requests, 0, 100).map(value => {
    const item = object(value); return readRequestSnapshot({ version: item.version, data: item }, locationId);
  });
  ordered(requests.map(request => request.data.id), afterId);
  if (filter !== null && requests.some(request => request.data.status !== filter)) return invalid();
  return Object.freeze({ requests: Object.freeze(requests), hasMore: pageMore(raw.hasMore, requests.length) });
}
export function readRequestHistory(value: unknown, afterVersion: number): RequestHistory {
  const raw = object(value), events = list(raw.events, 0, 100).map(readEvent);
  let previous = integer(afterVersion, 0, Number.MAX_SAFE_INTEGER);
  for (const event of events) { if (event.version !== previous + 1) return invalid(); previous = event.version; }
  return Object.freeze({ events: Object.freeze(events), hasMore: pageMore(raw.hasMore, events.length) });
}
export function readRequestCatalog(value: unknown, afterId: string): RequestCatalog {
  const raw = object(value), products = list(raw.products, 0, 100).map(value => { const item = object(value);
    return Object.freeze({ id: identifier(item.id), name: text(item.name, 200, true), unit: unit(item.unit) }); });
  ordered(products.map(product => product.id), afterId);
  return Object.freeze({ products: Object.freeze(products), hasMore: pageMore(raw.hasMore, products.length) });
}
function photoContext(value: unknown): RequestPhotoTargets {
  const raw = object(value), requestId = identifier(raw.requestId);
  if (typeof raw.locationId !== 'string' || !raw.locationId.trim()) return invalid();
  const targets = list(raw.targets, 1, 50).map(value => { const item = object(value);
    return Object.freeze({ id: identifier(item.id), lineId: identifier(item.lineId) }); });
  unique(targets.map(target => target.id)); ordered(targets.map(target => target.lineId), '');
  return Object.freeze({ requestId, locationId: raw.locationId, targets: Object.freeze(targets) });
}
export function readRequestPhotoTargets(value: unknown, request: RequestSnapshot): RequestPhotoTargets {
  const rawRequest = object(request), data = object(rawRequest.data);
  const verified = readRequestSnapshot(request, data.locationId as string);
  const targets = photoContext({ ...object(value), requestId: verified.data.id, locationId: verified.data.locationId });
  if (targets.targets.length !== verified.data.lines.length || targets.targets.some(target =>
    !verified.data.lines.some(line => line.id === target.lineId))) return invalid();
  return targets;
}
export function readRequestPhotos(value: unknown, input: RequestPhotoTargets, afterId: string): RequestPhotos {
  const context = photoContext(input), raw = object(value);
  if (afterId !== '') identifier(afterId);
  const photos = list(raw.photos, 0, 100).map(value => { const item = object(value);
    const targetId = identifier(item.targetId), lineId = identifier(item.lineId);
    if (context.targets.find(target => target.id === targetId)?.lineId !== lineId ||
      !['pending', 'ready', 'linked', 'expired'].includes(item.recordedState as string)) return invalid();
    // Workflow state is not current availability, a content URL, or a successful byte upload.
    return Object.freeze({ id: identifier(item.id), targetId, lineId,
      recordedState: item.recordedState as RequestPhoto['recordedState'], version: integer(item.version, 1, Number.MAX_SAFE_INTEGER) });
  });
  ordered(photos.map(photo => photo.id), afterId);
  return Object.freeze({ photos: Object.freeze(photos), hasMore: pageMore(raw.hasMore, photos.length) });
}
function query(input: unknown, withStatus: boolean): CatalogSearch | RequestSearch {
  try {
    const raw = object(input), allowed = withStatus ? ['query', 'status', 'afterId'] : ['query', 'afterId'];
    if (Object.keys(raw).length !== allowed.length || Object.keys(raw).some(key => !allowed.includes(key))) invalid();
    const search = { query: text(raw.query, 200), afterId: raw.afterId === '' ? '' : identifier(raw.afterId) };
    return withStatus ? { ...search, status: raw.status === null ? null : status(raw.status) } : search;
  } catch { throw new StockRequestReadError('invalid_query'); }
}
export class StockRequestReads {
  constructor(private readonly locationId: string, private readonly fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init)) {
    if (typeof locationId !== 'string' || !locationId.trim()) throw new StockRequestReadError('invalid_query');
  }
  private async read<T>(path: string, body: CatalogSearch | RequestSearch | undefined, caller: AbortSignal, decode: (value: unknown) => T): Promise<T> {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)]); signal.throwIfAborted();
    let response: Response;
    try { response = await this.fetcher(path, { method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', signal,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }); }
    catch { signal.throwIfAborted(); throw new StockRequestReadError('unavailable'); }
    signal.throwIfAborted();
    if (!response.ok) throw new StockRequestReadError(response.status === 401 || response.status === 403 ? 'denied' :
      response.status === 404 ? 'not_found' : response.status === 400 ? 'invalid_query' : 'unavailable');
    let bodyText: string;
    try { bodyText = await response.text(); } catch { signal.throwIfAborted(); throw new StockRequestReadError('unavailable'); }
    signal.throwIfAborted();
    let value: unknown;
    try { value = JSON.parse(bodyText); } catch { throw new StockRequestReadError('invalid_response'); }
    signal.throwIfAborted(); return decode(value);
  }
  async search(input: RequestSearch, signal: AbortSignal): Promise<RequestPage> {
    const search = query(input, true) as RequestSearch;
    return this.read('/stock/requests/search', search, signal, value => readRequestPage(value, this.locationId, search.afterId, search.status));
  }
  async catalog(input: CatalogSearch, signal: AbortSignal): Promise<RequestCatalog> {
    const search = query(input, false);
    return this.read('/stock/requests/catalog', search, signal, value => readRequestCatalog(value, search.afterId));
  }
  async get(id: string, signal: AbortSignal): Promise<RequestSnapshot> {
    this.validateId(id);
    return this.read(`/stock/requests/${id}`, undefined, signal, value => readRequestSnapshot(value, this.locationId, id));
  }
  async history(id: string, afterVersion: number, signal: AbortSignal): Promise<RequestHistory> {
    this.validateId(id);
    if (!Number.isSafeInteger(afterVersion) || afterVersion < 0) throw new StockRequestReadError('invalid_query');
    return this.read(`/stock/requests/${id}/history?after=${afterVersion}`, undefined, signal, value => readRequestHistory(value, afterVersion));
  }
  async photoTargets(request: RequestSnapshot, signal: AbortSignal): Promise<RequestPhotoTargets> {
    let verified: RequestSnapshot;
    try { verified = readRequestSnapshot(request, this.locationId); }
    catch { throw new StockRequestReadError('invalid_query'); }
    return this.read(`/stock/requests/${verified.data.id}/photo-targets`, undefined, signal, value => readRequestPhotoTargets(value, verified));
  }
  async photos(input: RequestPhotoTargets, afterId: string, signal: AbortSignal): Promise<RequestPhotos> {
    let context: RequestPhotoTargets;
    try { context = photoContext(input); if (context.locationId !== this.locationId) invalid(); if (afterId !== '') identifier(afterId); }
    catch { throw new StockRequestReadError('invalid_query'); }
    return this.read(`/stock/requests/${context.requestId}/photos${afterId ? `?after=${afterId}` : ''}`, undefined, signal,
      value => readRequestPhotos(value, context, afterId));
  }
  private validateId(id: string): void { if (typeof id !== 'string' || !uuid.test(id)) throw new StockRequestReadError('invalid_query'); }
}
