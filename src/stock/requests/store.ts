import type { Database } from 'better-sqlite3';
import { CommandError } from '../../platform/commands.js';
import type { CommandContext, CommandDefinition, Data, Snapshot } from '../../platform/commands.js';
import { requireObject, requirePermissions } from '../../access/policy.js';
import { readProduct } from '../core.js';
import { validRequest, validSearch } from './schema.js';
import type { Fulfilled, RequestLine, RequestStatus } from './schema.js';
import { createRequestPhotoTargets } from './photos.js';

type Row = { tenant_id: string; location_id: string; id: string; lines: string; needed_at: string | null; created_by: string; created_at: string };
type Event = { version: number; action: string; status: RequestStatus; fulfilled: string; comment: string; actor_id: string; command_id: string; occurred_at: string };
const invalid = (): never => { throw new CommandError('VALIDATION_ERROR'); };
const readRight = (db: Database, ctx: CommandContext) => requirePermissions(db, ctx, ['section.stock', 'stock.read']);
const terminal = (status: RequestStatus) => status === 'closed' || status === 'cancelled';
function row(db: Database, ctx: CommandContext, id: string): Row | undefined {
  return db.prepare<[string, string], Row>('SELECT * FROM stock_requests WHERE tenant_id=? AND id=?').get(ctx.tenantId, id);
}
function inPoint(ctx: CommandContext, id: string, r: Row | undefined): asserts r is Row {
  requireObject(ctx, id, r ? { tenantId: r.tenant_id, locationId: r.location_id, id: r.id } : null);
}
function latest(db: Database, ctx: CommandContext, id: string): Event {
  const e = db.prepare<[string, string], Event>('SELECT * FROM stock_request_events WHERE tenant_id=? AND request_id=? ORDER BY version DESC LIMIT 1').get(ctx.tenantId, id);
  if (!e) throw new CommandError('INTERNAL_ERROR'); return e;
}
function eventData(e: Event): Data {
  return { version: e.version, action: e.action, status: e.status, fulfilled: JSON.parse(e.fulfilled) as Fulfilled[],
    comment: e.comment, actorId: e.actor_id, commandId: e.command_id, occurredAt: e.occurred_at };
}
function snapshot(db: Database, ctx: CommandContext, r: Row): Snapshot {
  const e = latest(db, ctx, r.id), fulfilled = new Map((JSON.parse(e.fulfilled) as Fulfilled[]).map(f => [f.lineId, f.quantity]));
  const completion = terminal(e.status) ? db.prepare<[string, string], Event>("SELECT * FROM stock_request_events WHERE tenant_id=? AND request_id=? AND status IN('closed','cancelled') ORDER BY version LIMIT 1").get(ctx.tenantId, r.id) : undefined;
  return { version: e.version, data: { id: r.id, locationId: r.location_id, neededAt: r.needed_at, createdBy: r.created_by, createdAt: r.created_at,
    status: e.status, completedBy: completion?.actor_id ?? null, completedAt: completion?.occurred_at ?? null,
    lines: (JSON.parse(r.lines) as RequestLine[]).map(l => { const count = fulfilled.get(l.id)!, left = l.quantity - count;
      return { id: l.id, productId: l.productId, name: l.name, description: l.description, unit: l.unit, quantity: l.quantity,
        reportedFulfilledQuantity: count, remainingQuantity: terminal(e.status) ? 0 : left,
        cancelledQuantity: e.status === 'cancelled' ? left : 0, closedUnfulfilledQuantity: e.status === 'closed' ? left : 0 }; }),
    lastEvent: eventData(e) } };
}
// Only a request DTO is returned. No joining lots, procurement, private notes or warehouse counts.
export function readRequest(db: Database, ctx: CommandContext, id: string): Snapshot {
  readRight(db, ctx); const r = row(db, ctx, id); inPoint(ctx, id, r); return snapshot(db, ctx, r);
}
export function requestHistory(db: Database, ctx: CommandContext, id: string, afterVersion = 0): Data {
  readRight(db, ctx); inPoint(ctx, id, row(db, ctx, id));
  if (!Number.isSafeInteger(afterVersion) || afterVersion < 0) return invalid();
  const events = db.prepare<[string, string, number], Event>('SELECT * FROM stock_request_events WHERE tenant_id=? AND request_id=? AND version>? ORDER BY version LIMIT 101').all(ctx.tenantId, id, afterVersion);
  return { events: events.slice(0, 100).map(eventData), hasMore: events.length > 100 };
}
export function searchRequests(db: Database, ctx: CommandContext, input: unknown): Data {
  readRight(db, ctx); if (!validSearch(input, true)) return invalid();
  const rows = db.prepare<[string, string, string, string, string | null, string | null], Row>(`SELECT r.* FROM stock_requests r
    JOIN stock_request_events e ON e.tenant_id=r.tenant_id AND e.request_id=r.id AND e.version=(SELECT MAX(version) FROM stock_request_events WHERE tenant_id=r.tenant_id AND request_id=r.id)
    WHERE r.tenant_id=? AND r.location_id=? AND r.id>? AND instr(r.name_search,?)>0 AND (? IS NULL OR e.status=?) ORDER BY r.id LIMIT 101`)
    .all(ctx.tenantId, ctx.locationId, input.afterId as string, (input.query as string).trim().toLowerCase(), input.status as string | null, input.status as string | null);
  return { requests: rows.slice(0, 100).map(r => { const s = snapshot(db, ctx, r); return { version: s.version, ...s.data }; }), hasMore: rows.length > 100 };
}
// A tenant catalog is not warehouse availability. Unknown/hidden quantity is omitted, NEVER zero.
// Configured point links and the admin-held-quantity projection live in the separate visibility module.
export function searchRequestCatalog(db: Database, ctx: CommandContext, input: unknown): Data {
  readRight(db, ctx); if (!validSearch(input, false)) return invalid();
  // SQLite lower() is ASCII-only. Use its deterministic Unicode callback, registered on this connection.
  db.function('request_lower', { deterministic: true }, (v: unknown) => typeof v === 'string' ? v.toLowerCase() : '');
  const products = db.prepare<[string, string, string], { id: string; name: string; unit: string | null }>(
    'SELECT id,name,unit FROM stock_products WHERE tenant_id=? AND id>? AND instr(request_lower(name),?)>0 ORDER BY id LIMIT 101')
    .all(ctx.tenantId, input.afterId as string, (input.query as string).trim().toLowerCase());
  return { products: products.slice(0, 100), hasMore: products.length > 100 };
}
function definition(type: string): CommandDefinition {
  return Object.freeze({ type, validate: p => validRequest(type, p),
    authorize(db, ctx, cmd) {
      readRight(db, ctx); requirePermissions(db, ctx, ['stock.requests.write']); const r = row(db, ctx, cmd.objectId);
      if (r || type !== 'stock.request.create') inPoint(ctx, cmd.objectId, r);
      if (type === 'stock.request.create') for (const l of cmd.payload.lines as Data[]) if (l.productId !== null) readProduct(db, ctx, l.productId as string);
      return true;
    },
    read(db, ctx, cmd) { const r = row(db, ctx, cmd.objectId); return r ? snapshot(db, ctx, r) : null; },
    apply(db, ctx, cmd, current) {
      const p = cmd.payload; let status: RequestStatus, fulfilled: Fulfilled[];
      if (type === 'stock.request.create') {
        if (current) return invalid();
        const lines = (p.lines as Data[]).map(l => {
          const product = l.productId === null ? null : readProduct(db, ctx, l.productId as string).data;
          return { id: l.id as string, productId: l.productId as string | null, name: product ? product.name as string : (l.name as string).trim(),
            description: (l.description as string).trim(), unit: product?.unit as string | null ?? null, quantity: l.quantity as number };
        });
        db.prepare('INSERT INTO stock_requests(tenant_id,location_id,id,lines,name_search,needed_at,created_by,command_id) VALUES(?,?,?,?,?,?,?,?)')
          .run(ctx.tenantId, ctx.locationId, cmd.objectId, JSON.stringify(lines), lines.map(l => l.name+' '+l.description).join('\n').toLowerCase(), p.neededAt, ctx.actorId, cmd.commandId);
        createRequestPhotoTargets(db, ctx, cmd.objectId, lines);
        fulfilled = lines.map(l => ({ lineId: l.id, quantity: 0 })); status = 'open';
      } else {
        if (!current) return invalid();
        const e = latest(db, ctx, cmd.objectId); status = e.status; fulfilled = JSON.parse(e.fulfilled) as Fulfilled[];
        if (type !== 'stock.request.comment' && terminal(status)) return invalid();
        if (type === 'stock.request.state') {
          if (p.status === status || (p.status === 'in_progress' && status !== 'open')) return invalid();
          status = p.status as RequestStatus;
        }
        if (type === 'stock.request.progress') {
          const lines = JSON.parse(row(db, ctx, cmd.objectId)!.lines) as RequestLine[], values = p.fulfilled as Fulfilled[];
          if (values.length !== lines.length || lines.some(l => !values.some(f => f.lineId === l.id && f.quantity <= l.quantity))) return invalid();
          // Explicit manual report about the need, NOT a stock receipt/dispatch/reservation.
          fulfilled = lines.map(l => ({ lineId: l.id, quantity: values.find(f => f.lineId === l.id)!.quantity }));
        }
      }
      db.prepare('INSERT INTO stock_request_events(tenant_id,location_id,request_id,version,action,status,fulfilled,comment,actor_id,command_id) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(ctx.tenantId, ctx.locationId, cmd.objectId, cmd.expectedVersion + 1, type.slice('stock.request.'.length), status, JSON.stringify(fulfilled), (p.comment as string).trim(), ctx.actorId, cmd.commandId);
    },
    // Recheck on saved/conflict replies too. All stored result data originates in the allowlisted DTO above.
    project(db, ctx, _cmd, data) { readRight(db, ctx); return data; },
    // Full internal text belongs in the request event. The general audit has a separate right and
    // a smaller reason limit; its commandId already identifies this immutable event.
  });
}
export const requestCommands: Readonly<Record<string, CommandDefinition>> = Object.freeze(Object.fromEntries(
  ['stock.request.create', 'stock.request.comment', 'stock.request.state', 'stock.request.progress'].map(type => [type, definition(type)])));
