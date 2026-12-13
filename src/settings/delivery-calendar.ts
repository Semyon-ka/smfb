import type { Database } from 'better-sqlite3';
import { requireObject, requirePermissions } from '../access/policy.js';
import { exact, textField } from '../customers/schema.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, CommandDefinition } from '../platform/commands.js';

export type DeliveryScheduleInterval = Readonly<{ date: string; timeFrom: string; timeTo: string; threshold?: number }>;
type Document = { id: string; tenant_id: string; location_id: string };
type Revision = { version: number; schedule: string };
const manage = (db: Database, ctx: CommandContext) => requirePermissions(db, ctx, ['section.access', 'access.manage']);
const validDate = (value: unknown): value is string => typeof value === 'string' && value.length === 10 &&
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) && !value.startsWith('0000') &&
  new Date(value + 'T00:00:00.000Z').toJSON()?.slice(0, 10) === value;
const clock = (value: unknown): value is string => typeof value === 'string' && value.length === 5 &&
  /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);

function validSchedule(value: unknown): value is readonly DeliveryScheduleInterval[] {
  if (!Array.isArray(value)) return false;
  const windows = new Set<string>();
  for (const interval of value) {
    if (!exact(interval, ['date', 'timeFrom', 'timeTo']) && !exact(interval, ['date', 'timeFrom', 'timeTo', 'threshold'])) return false;
    const { date, timeFrom, timeTo, threshold } = interval;
    if (!validDate(date) || !clock(timeFrom) || !clock(timeTo) || timeFrom >= timeTo) return false;
    if (Object.hasOwn(interval, 'threshold') && (typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold <= 0)) return false;
    const window = `${date}/${timeFrom}/${timeTo}`;
    if (windows.has(window)) return false;
    windows.add(window);
  }
  return Buffer.byteLength(JSON.stringify(value)) <= 12 * 1024;
}

function documentAtPoint(db: Database, ctx: CommandContext): { id: string } | undefined {
  return db.prepare<[string, string], { id: string }>(`SELECT id FROM delivery_calendar_documents
    WHERE tenant_id=? AND location_id=?`).get(ctx.tenantId, ctx.locationId);
}
function latest(db: Database, ctx: CommandContext, id: string) {
  const row = db.prepare<[string, string, string], Revision>(`SELECT version,schedule FROM delivery_calendar_revisions
    WHERE tenant_id=? AND location_id=? AND document_id=? ORDER BY version DESC LIMIT 1`).get(ctx.tenantId, ctx.locationId, id);
  if (!row) throw new CommandError('INTERNAL_ERROR');
  let schedule: unknown;
  try { schedule = JSON.parse(row.schedule); } catch { throw new CommandError('INTERNAL_ERROR'); }
  if (!validSchedule(schedule)) throw new CommandError('INTERNAL_ERROR');
  return { version: row.version, data: { id, schedule } };
}

export function readDeliverySchedule(db: Database, ctx: CommandContext, date: string): readonly DeliveryScheduleInterval[] {
  requirePermissions(db, ctx, ['section.orders', 'orders.read']);
  if (!validDate(date)) throw new CommandError('VALIDATION_ERROR');
  const document = documentAtPoint(db, ctx);
  return document ? latest(db, ctx, document.id).data.schedule.filter(interval => interval.date === date) : [];
}

// Calendar changes have their own revision sequence. Existing settings revisions remain the price and stock policy source.
export const deliveryCalendarCommand: CommandDefinition = Object.freeze({
  type: 'settings.delivery.calendar.replace',
  validate: payload => exact(payload, ['schedule', 'reason']) && validSchedule(payload.schedule) && textField(payload.reason, 1000),
  authorize(db, ctx, command) {
    manage(db, ctx);
    const document = db.prepare<[string, string], Document>(`SELECT id,tenant_id,location_id FROM delivery_calendar_documents
      WHERE tenant_id=? AND id=?`).get(ctx.tenantId, command.objectId);
    if (!document) return !documentAtPoint(db, ctx);
    requireObject(ctx, command.objectId, { id: document.id, tenantId: document.tenant_id, locationId: document.location_id });
    return true;
  },
  read(db, ctx, command) {
    return documentAtPoint(db, ctx)?.id === command.objectId ? latest(db, ctx, command.objectId) : null;
  },
  apply(db, ctx, command, current) {
    if (!current) db.prepare('INSERT INTO delivery_calendar_documents (tenant_id,location_id,id) VALUES (?,?,?)')
      .run(ctx.tenantId, ctx.locationId, command.objectId);
    db.prepare(`INSERT INTO delivery_calendar_revisions (tenant_id,location_id,document_id,version,schedule,actor_id,command_id)
      VALUES (?,?,?,?,?,?,?)`).run(ctx.tenantId, ctx.locationId, command.objectId, command.expectedVersion + 1,
        JSON.stringify(command.payload.schedule), ctx.actorId, command.commandId);
  },
  project(db, ctx, _command, data) { manage(db, ctx); return data; },
  auditReason: payload => payload.reason as string,
});
