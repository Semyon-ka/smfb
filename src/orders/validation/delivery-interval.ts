import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../../access/policy.js';
import type { CommandContext } from '../../platform/commands.js';
import { readDeliverySchedule } from '../../settings/delivery-calendar.js';
import type { DeliveryScheduleInterval } from '../../settings/delivery-calendar.js';
import { readOrder } from '../store.js';
import type { DeliveryInterval, DeliveryWindow } from './requirements.js';

type ResolvedInterval = { kind: 'configured'; window: DeliveryScheduleInterval } | { kind: 'promised'; window: DeliveryWindow };
export type DeliveryIntervalOption = Readonly<{ timeFrom: string; timeTo: string; orderCount: number; warning: boolean }>;

// The caller has already resolved the authorized order and its requirements in this transaction.
export function resolveDeliveryInterval(db: Database, ctx: CommandContext, id: string, stage: unknown,
  fulfilment: unknown, window: DeliveryWindow | null): ResolvedInterval | null {
  if (fulfilment !== 'delivery' || !window) return null;
  if (stage === 'draft') {
    const configured = readDeliverySchedule(db, ctx, window.date)
      .find(slot => slot.timeFrom === window.timeFrom && slot.timeTo === window.timeTo);
    return configured ? { kind: 'configured', window: configured } : null;
  }
  const finalized = stage === 'agreed' || (stage === 'cancelled' && db.prepare(`SELECT 1 FROM order_finalizations
    WHERE tenant_id=? AND location_id=? AND order_id=?`).get(ctx.tenantId, ctx.locationId, id) !== undefined);
  return finalized ? { kind: 'promised', window } : null;
}

const intervalKey = (timeFrom: string, timeTo: string) => `${timeFrom}/${timeTo}`;

function deliveryCounts(db: Database, ctx: CommandContext, date: string): ReadonlyMap<string, number> {
  // The stored stage remains draft after order.finish. Its unique finalization distinguishes checkout from drafts.
  const rows = db.prepare<{ tenant: string; location: string; date: string },
    { timeFrom: string; timeTo: string; orderCount: number }>(`SELECT
    json_extract(r.input,'$.timeFrom') AS timeFrom, json_extract(r.input,'$.timeTo') AS timeTo, count(*) AS orderCount
    FROM orders o
    JOIN order_finalizations f ON f.tenant_id=o.tenant_id AND f.location_id=o.location_id AND f.order_id=o.id
    JOIN order_requirements_revisions r ON r.tenant_id=f.tenant_id AND r.location_id=f.location_id
      AND r.order_id=f.order_id AND r.version=f.requirements_version
    JOIN order_recipient_revisions p ON p.tenant_id=f.tenant_id AND p.location_id=f.location_id
      AND p.order_id=f.order_id AND p.version=f.recipient_version
    WHERE o.tenant_id=@tenant AND o.location_id=@location AND o.stage='draft'
      AND json_extract(p.input,'$.fulfilment')='delivery' AND json_extract(r.input,'$.timeMode')='interval'
      AND json_extract(r.input,'$.date')=@date
    GROUP BY timeFrom,timeTo`).all({ tenant: ctx.tenantId, location: ctx.locationId, date });
  return new Map(rows.map(({ timeFrom, timeTo, orderCount }) => [intervalKey(timeFrom, timeTo), orderCount]));
}

function intervalOption({ timeFrom, timeTo, threshold }: DeliveryScheduleInterval,
  counts: ReadonlyMap<string, number>): DeliveryIntervalOption {
  const orderCount = counts.get(intervalKey(timeFrom, timeTo)) ?? 0;
  // The next checkout would exceed the configured threshold. The count is advisory and is never read by finish.
  return { timeFrom, timeTo, orderCount, warning: threshold !== undefined && orderCount >= threshold };
}

export function readDeliveryInterval(db: Database, ctx: CommandContext, interval: ResolvedInterval): DeliveryInterval {
  requirePermissions(db, ctx, ['section.orders', 'orders.read']);
  const { date, timeFrom, timeTo } = interval.window;
  if (interval.kind === 'promised') return { kind: 'promised', date, timeFrom, timeTo };
  return { kind: 'configured', date, ...intervalOption(interval.window, deliveryCounts(db, ctx, date)) };
}

export function listOrderDeliveryIntervals(db: Database, ctx: CommandContext, id: string, date: string): readonly DeliveryIntervalOption[] {
  readOrder(db, ctx, id);
  const schedule = readDeliverySchedule(db, ctx, date);
  if (!schedule.length) return [];
  const counts = deliveryCounts(db, ctx, date);
  return schedule.map(slot => intervalOption(slot, counts));
}
