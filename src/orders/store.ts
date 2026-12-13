import {enqueueContactRecoveryMarker} from './validation/contact-marker.js';
import type { Database } from 'better-sqlite3';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, CommandDefinition, Data, Snapshot } from '../platform/commands.js';
import { requireObject, requirePermissions } from '../access/policy.js';
import { linkedCustomer, visibleIdentity } from '../chat/identity/store.js';
import type { Identity } from '../chat/identity/store.js';
import { exact, isUuid, textField } from '../customers/schema.js';
import { readCustomer } from '../customers/store.js';

export const CANCEL_REASONS = Object.freeze({ price: 'Не устроила цена', payment_not_received: 'Не дождались оплаты',
  cannot_fulfil: 'Не смогли выполнить пожелания или срок', customer_changed_mind: 'Клиент передумал',
  created_by_mistake: 'Создан по ошибке', other: 'Другая причина' });
type CancelReason = keyof typeof CANCEL_REASONS;
type Row = { tenant_id: string; location_id: string; id: string; number: number; version: number; stage: 'draft' | 'cancelled';
  effective_stage: 'draft' | 'agreed' | 'cancelled';
  customer_id: string | null; created_by: string; created_at: string; cancelled_by: string | null; cancelled_at: string | null;
  cancel_reason: CancelReason | null; cancel_comment: string | null };
const readRight = (db: Database, ctx: CommandContext) => requirePermissions(db, ctx, ['section.orders', 'orders.read']);
function row(db: Database, ctx: CommandContext, id: string): Row | undefined {
  return db.prepare<[string, string], Row>('SELECT * FROM order_current WHERE tenant_id=? AND id=?').get(ctx.tenantId, id);
}
function inPoint(ctx: CommandContext, id: string, order: Row | undefined): asserts order is Row {
  requireObject(ctx, id, order ? { tenantId: order.tenant_id, locationId: order.location_id, id: order.id } : null);
}
function snapshot(order: Row): Snapshot {
  return { version: order.version, data: { id: order.id, number: order.number, stage: order.effective_stage, customerId: order.customer_id,
    createdBy: order.created_by, createdAt: order.created_at, cancelledBy: order.cancelled_by, cancelledAt: order.cancelled_at,
    cancelReason: order.cancel_reason, cancelComment: order.cancel_comment } };
}
// Resume is a current read, not a command: it does not create a number, take ownership or change stage.
// Like other domain reads, the caller must use withSessionAccess() in one transaction.
export function readOrder(db: Database, ctx: CommandContext, id: string): Snapshot {
  readRight(db, ctx); const order = row(db, ctx, id); inPoint(ctx, id, order); return snapshot(order);
}

type OrderCreationOrigin = Readonly<
  { kind: 'staff_manual'; commandId: string; sourceId: null; identityId: null } |
  { kind: 'staff_conversation'; commandId: string; sourceId: string; identityId: string }
>;

// Internal only. The caller supplies live session access in the same transaction as for readOrder().
export function readOrderCreationOrigin(db: Database, ctx: CommandContext, id: string): OrderCreationOrigin | null {
  readOrder(db, ctx, id);
  return db.prepare<[string, string, string], OrderCreationOrigin>(`SELECT kind,command_id AS commandId,
    source_id AS sourceId,identity_id AS identityId FROM order_creation_origins
    WHERE tenant_id=? AND location_id=? AND order_id=?`).get(ctx.tenantId, ctx.locationId, id) ?? null;
}

export function readOrderByNumber(db: Database, ctx: CommandContext, number: number): Snapshot {
  readRight(db, ctx);
  if (!Number.isSafeInteger(number) || number <= 0) throw new CommandError('VALIDATION_ERROR');
  const order = db.prepare<[string, number], Row>('SELECT * FROM order_current WHERE tenant_id=? AND number=?').get(ctx.tenantId, number);
  // Number uniqueness is tenant-wide, but visibility still requires the selected point.
  // Missing and inaccessible orders share the existing FORBIDDEN result.
  inPoint(ctx, order?.id ?? '', order); return snapshot(order);
}
export function listOrderDrafts(db: Database, ctx: CommandContext, afterNumber = 0): Data {
  readRight(db, ctx);
  if (!Number.isSafeInteger(afterNumber) || afterNumber < 0) throw new CommandError('VALIDATION_ERROR');
  const orders = db.prepare<[string, string, number], Row>(`SELECT * FROM order_current
    WHERE tenant_id=? AND location_id=? AND effective_stage='draft' AND number>? ORDER BY number LIMIT 51`)
    .all(ctx.tenantId, ctx.locationId, afterNumber);
  return { orders: orders.slice(0, 50).map(order => ({ version: order.version, ...snapshot(order).data })), hasMore: orders.length > 50 };
}

export function listCustomerOrders(db: Database, ctx: CommandContext, customerId: string, afterNumber: number, afterArchive: boolean): Data {
  readRight(db, ctx);
  if (!Number.isSafeInteger(afterNumber) || afterNumber < 0) throw new CommandError('VALIDATION_ERROR');
  const orders = db.prepare<[string, string, string, number, number, number], { number: number; stage: Row['effective_stage'] }>(`
    WITH customer_orders AS (
      SELECT number, effective_stage AS stage, effective_stage<>'draft' AS archived FROM order_current
      WHERE tenant_id=? AND location_id=? AND customer_id=?
    )
    SELECT number, stage FROM customer_orders
    WHERE archived>? OR (archived=? AND number>?) ORDER BY archived, number LIMIT 51
  `).all(ctx.tenantId, ctx.locationId, customerId, Number(afterArchive), Number(afterArchive), afterNumber);
  return { orders: orders.slice(0, 50), hasMore: orders.length > 50 };
}

export function readCustomerOrderPeriod(db: Database, ctx: CommandContext, customerId: string, number: number) {
  readRight(db, ctx);
  const period = db.prepare<[string, string, string, number], { start: string; end: string | null }>(`
    SELECT o.created_at AS start, coalesce(o.cancelled_at, f.occurred_at) AS end
    FROM orders o LEFT JOIN order_finalizations f ON f.tenant_id=o.tenant_id AND f.location_id=o.location_id AND f.order_id=o.id
    WHERE o.tenant_id=? AND o.location_id=? AND o.customer_id=? AND o.number=?
  `).get(ctx.tenantId, ctx.locationId, customerId, number);
  if (!period?.end) throw new CommandError('NOT_FOUND');
  return { start: period.start, end: period.end };
}

export function readOrderHistory(db: Database, ctx: CommandContext, id: string): Data {
  readOrder(db, ctx, id);
  const events = db.prepare<string[], { version: number; command_id: string; kind: string; actor_id: string;
    occurred_at: string; reason: string | null; comment: string | null }>(`SELECT version,command_id,kind,actor_id,occurred_at,reason,comment
    FROM order_events WHERE tenant_id=? AND location_id=? AND order_id=?
    UNION ALL SELECT version,command_id,'recipient_updated',actor_id,occurred_at,NULL,NULL
    FROM order_recipient_revisions WHERE tenant_id=? AND location_id=? AND order_id=?
    UNION ALL SELECT version,command_id,'requirements_updated',actor_id,occurred_at,NULL,NULL
    FROM order_requirements_revisions WHERE tenant_id=? AND location_id=? AND order_id=?
    UNION ALL SELECT version,command_id,'pricing_applied',actor_id,occurred_at,NULL,NULL
    FROM order_price_applications WHERE tenant_id=? AND location_id=? AND order_id=?
    UNION ALL SELECT version,command_id,'finished',actor_id,occurred_at,NULL,NULL
    FROM order_finalizations WHERE tenant_id=? AND location_id=? AND order_id=?
    UNION ALL SELECT version,command_id,'customer_updated',actor_id,occurred_at,NULL,NULL
    FROM order_customer_revisions WHERE tenant_id=? AND location_id=? AND order_id=?
    UNION ALL SELECT version,command_id,'ready_bouquet_reserved',actor_id,occurred_at,NULL,NULL
    FROM order_ready_bouquets WHERE tenant_id=? AND location_id=? AND order_id=?
    UNION ALL SELECT version,command_id,'ready_bouquet_released',actor_id,occurred_at,NULL,NULL
    FROM order_ready_bouquet_releases WHERE tenant_id=? AND location_id=? AND order_id=?
    UNION ALL SELECT version,command_id,'ready_bouquet_released',actor_id,occurred_at,NULL,NULL
    FROM order_assembled_bouquet_releases WHERE tenant_id=? AND location_id=? AND order_id=?
    UNION ALL SELECT version,command_id,'reference_line_created',actor_id,occurred_at,NULL,NULL
    FROM order_draft_reference_lines WHERE tenant_id=? AND location_id=? AND order_id=?
    UNION ALL SELECT version,command_id,'reference_line_discarded',actor_id,occurred_at,NULL,NULL
    FROM order_draft_reference_line_discards WHERE tenant_id=? AND location_id=? AND order_id=? ORDER BY version`)
    .all(...Array.from({length:11},()=>[ctx.tenantId,ctx.locationId,id]).flat());
  return { events: events.map(event => ({ version: event.version, commandId: event.command_id, kind: event.kind,
    actorId: event.actor_id, occurredAt: event.occurred_at, reason: event.reason, comment: event.comment })) };
}
function validCancel(payload: Data): boolean {
  return exact(payload, ['reason', 'comment', 'confirmCancel']) && payload.confirmCancel === true &&
    typeof payload.reason === 'string' && Object.hasOwn(CANCEL_REASONS, payload.reason) &&
    textField(payload.comment, 900, payload.reason !== 'other');
}
function definition(type: 'order.create' | 'order.cancel', ingress: 'shared' | 'staff' = 'shared'): CommandDefinition {
  return Object.freeze({ type,
    validate: payload => type === 'order.create'
      ? (exact(payload, ['customerId']) && (payload.customerId === null || isUuid(payload.customerId))) ||
        (exact(payload, ['customerId', 'conversationId']) && isUuid(payload.customerId) && isUuid(payload.conversationId))
      : validCancel(payload),
    authorize(db, ctx, command) {
      requirePermissions(db, ctx, ['section.orders', 'orders.read', type === 'order.create' ? 'orders.write' : 'orders.cancel']);
      const order = row(db, ctx, command.objectId);
      if (type !== 'order.create' || order) inPoint(ctx, command.objectId, order);
      // A chosen customer is validated live in the same transaction. No guessed contact, copied recipient,
      // customer note, dialog sending or contact-minimum requirement for an empty draft.
      if (type === 'order.create' && command.payload.customerId !== null) readCustomer(db, ctx, command.payload.customerId as string);
      if (type === 'order.create' && typeof command.payload.conversationId === 'string') visibleIdentity(db, ctx, command.payload.conversationId);
      return true;
    },
    read(db, ctx, command) { const order = row(db, ctx, command.objectId); if (!order) return null;
      inPoint(ctx, command.objectId, order); return snapshot(order); },
    apply(db, ctx, command, current) {
      const occurredAt = new Date().toISOString();
      let conversation: Identity | null = null;
      if (type === 'order.create') {
        if (current) throw new CommandError('VALIDATION_ERROR');
        // Rebinding the conversation must not allocate a number for the previous customer.
        // A committed exact retry can still read its historical receipt under current permissions.
        if (typeof command.payload.conversationId === 'string') {
          conversation = visibleIdentity(db, ctx, command.payload.conversationId);
          if (linkedCustomer(db, conversation) !== command.payload.customerId) throw new CommandError('NOT_FOUND');
        }
        // Identity/number/result/audit all commit together through executeCommand(). Neither a local UUID
        // nor an uncommitted sequence value is a saved server order. Numbers are tenant-wide, never recycled.
        if (!db.prepare('SELECT 1 FROM order_numbers WHERE tenant_id=?').get(ctx.tenantId))
          db.prepare('INSERT INTO order_numbers(tenant_id,last_number) VALUES(?,0)').run(ctx.tenantId);
        const number = db.prepare<[string], { last_number: number }>(`UPDATE order_numbers SET last_number=last_number+1
          WHERE tenant_id=? AND last_number<9007199254740991 RETURNING last_number`).get(ctx.tenantId)?.last_number;
        if (number === undefined) throw new CommandError('VALIDATION_ERROR');
        db.prepare(`INSERT INTO orders(tenant_id,location_id,id,number,version,stage,customer_id,created_by,created_at)
          VALUES(?,?,?,?,1,'draft',?,?,?)`).run(ctx.tenantId, ctx.locationId, command.objectId, number, command.payload.customerId, ctx.actorId, occurredAt);
      } else {
        if (!current || !['draft','agreed'].includes(current.data.stage as string)) throw new CommandError('VALIDATION_ERROR');
        db.prepare(`UPDATE orders SET version=version+1,stage='cancelled',cancelled_by=?,cancelled_at=?,cancel_reason=?,cancel_comment=?
          WHERE tenant_id=? AND location_id=? AND id=?`).run(ctx.actorId, occurredAt, command.payload.reason, command.payload.comment,
            ctx.tenantId, ctx.locationId, command.objectId);
        const contact = db.prepare<[string,string,string], {recipient_version:number}>(`SELECT recipient_version
          FROM order_recipient_contacts WHERE tenant_id=? AND location_id=? AND order_id=?`)
          .get(ctx.tenantId,ctx.locationId,command.objectId);
        if (contact) enqueueContactRecoveryMarker(db,ctx,command.objectId,contact.recipient_version,'revoked');
      }
      db.prepare(`INSERT INTO order_events(tenant_id,location_id,order_id,version,command_id,kind,actor_id,occurred_at,reason,comment)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, command.objectId, command.expectedVersion + 1,
          command.commandId, type === 'order.create' ? 'created' : 'cancelled', ctx.actorId, occurredAt,
          type === 'order.create' ? null : command.payload.reason, type === 'order.create' ? null : command.payload.comment);
      if (type === 'order.create' && ingress === 'staff') {
        db.prepare(`INSERT INTO order_creation_origins(tenant_id,location_id,order_id,command_id,kind,source_id,identity_id)
          VALUES(?,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, command.objectId, command.commandId,
            conversation ? 'staff_conversation' : 'staff_manual', conversation?.source_id ?? null, conversation?.id ?? null);
      }
    },
    // The command result is a historical receipt; callers fetch readOrder() for the current version.
    // Replay after cancellation must not be used to revive the earlier draft in a browser.
    project(db, ctx, command, data) { readRight(db, ctx); inPoint(ctx, command.objectId, row(db, ctx, command.objectId));
      return { id: data.id!, number: data.number!, stage: data.stage!, customerId: data.customerId!, createdBy: data.createdBy!,
        createdAt: data.createdAt!, cancelledBy: data.cancelledBy!, cancelledAt: data.cancelledAt!, cancelReason: data.cancelReason!, cancelComment: data.cancelComment! }; },
    auditReason: payload => type === 'order.create' ? null : `${CANCEL_REASONS[payload.reason as CancelReason]}${payload.comment ? ': ' + payload.comment : ''}`,
  });
}
export const orderCommands: Readonly<Record<string, CommandDefinition>> = Object.freeze({
  'order.create': definition('order.create'), 'order.cancel': definition('order.cancel'),
});
export const staffOrderCreate = definition('order.create', 'staff');
