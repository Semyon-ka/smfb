import type {Database} from 'better-sqlite3';
import {CommandError} from '../platform/commands.js';
import type {CommandContext} from '../platform/commands.js';
import type {PriceSnapshot} from './pricing/calculate.js';
import {validLinePriceEdit} from './pricing/confirmed-line-price.js';

type Field = 'recipientName' | 'address' | 'deliveryMinor';
export type ConfirmedChangePair =
  | {field:'recipientName'; before:string; after:string}
  | {field:'address'; before:string; after:string; wasProvisional:boolean}
  | {field:'deliveryMinor'; before:string|null; after:string}
  | {field:'linePrice'; lineId:string; before:string; after:string};

// Only read effective values for an order already authorized by the caller.
export function confirmedOrderFieldRevision(db: Database, ctx: CommandContext, id: string, field: Field) {
  const path = '$.' + field;
  const [latest, previous] = db.prepare<[string,string,string,string,string], {value:string;version:number}>(`SELECT version,json_extract(changes,?) AS value
    FROM order_confirmed_edit_events WHERE tenant_id=? AND location_id=? AND order_id=? AND kind='publish'
    AND json_type(changes,?)='text' ORDER BY version DESC LIMIT 2`)
    .all(path,ctx.tenantId,ctx.locationId,id,path);
  return latest && {...latest, hasPrevious: previous !== undefined};
}

export function confirmedOrderField(db: Database, ctx: CommandContext, id: string, field: Field): string | undefined {
  return confirmedOrderFieldRevision(db,ctx,id,field)?.value;
}

type PublicationValues = {version:number; recipientName:string|null; address:string|null; deliveryMinor:string|null;
  lineId:string|null; unitPriceMinor:string|null};
type OrderScope = [string,string,string];

function pendingBatchStart(db: Database, scope: OrderScope, pendingVersion: number): number {
  type Event = {kind:'executor'; actor_id:string|null; sequence:number|null} |
    {kind:'publish'|'acknowledge'; actor_id:string; version:number; requires_ack:0|1|null; sequence:number|null};
  // These streams have independent versions. The audit sequence orders ownership changes and publications.
  const history = db.prepare<[...OrderScope,number,...OrderScope],Event>(`SELECT e.kind,e.actor_id,e.version,e.requires_ack,a.sequence
    FROM order_confirmed_edit_events e LEFT JOIN command_audit a ON a.tenant_id=e.tenant_id AND a.location_id=e.location_id
    AND a.command_id=e.command_id AND a.object_id=e.order_id
    WHERE e.tenant_id=? AND e.location_id=? AND e.order_id=? AND e.version<=?
    UNION ALL SELECT 'executor',e.executor_id,e.version,NULL,a.sequence
    FROM fulfillment_events e LEFT JOIN command_audit a ON a.tenant_id=e.tenant_id AND a.location_id=e.location_id
    AND a.command_id=e.command_id AND a.object_id=e.order_id
    WHERE e.tenant_id=? AND e.location_id=? AND e.order_id=? AND e.executor_id IS NOT e.old_executor_id
    ORDER BY sequence`).iterate(...scope,pendingVersion,...scope);
  let executor: string|null = null;
  let latest: {actor_id:string; requires_ack:0|1|null}|undefined;
  let start = 0;
  const acknowledgements = new Set<string>();
  for (const event of history) {
    if (event.sequence === null) throw new CommandError('INTERNAL_ERROR');
    if (event.kind === 'executor') executor = event.actor_id;
    else if (event.kind === 'acknowledge') acknowledgements.add(event.actor_id);
    else {
      const alreadySeen = executor !== null && (acknowledgements.has(executor) ||
        latest?.requires_ack === 0 && latest.actor_id === executor);
      if (!latest || alreadySeen) start = event.version;
      if (event.version === pendingVersion) return start;
      latest = event;
      acknowledgements.clear();
    }
  }
  throw new CommandError('INTERNAL_ERROR');
}

// The caller has checked the live executor and acknowledgement rights in the same transaction.
export function readPendingChangePairs(db: Database, ctx: CommandContext, id: string, pendingVersion: number,
  snapshot: PriceSnapshot): ConfirmedChangePair[] {
  const scope: OrderScope = [ctx.tenantId,ctx.locationId,id];
  const start = pendingBatchStart(db,scope,pendingVersion);
  const rows = db.prepare<[...typeof scope,number,number,string],PublicationValues>(`SELECT version,
    json_extract(changes,'$.recipientName') AS recipientName,json_extract(changes,'$.address') AS address,
    json_extract(changes,'$.deliveryMinor') AS deliveryMinor,json_extract(changes,'$.linePrice.lineId') AS lineId,
    json_extract(changes,'$.linePrice.unitPriceMinor') AS unitPriceMinor
    FROM order_confirmed_edit_events WHERE tenant_id=? AND location_id=? AND order_id=? AND kind='publish'
    AND version>=? AND version<=? AND (requires_ack=1 OR actor_id<>?) ORDER BY version`)
    .iterate(...scope,start,pendingVersion,ctx.actorId);
  const changed = new Map<string,{field:Field|'linePrice'; lineId:string|null; version:number; after:string}>();
  const add = (field:Field|'linePrice', lineId:string|null, version:number, after:string) => {
    changed.set(lineId ?? field,{field,lineId,version,after});
  };
  for (const row of rows) {
    for (const field of ['recipientName','address','deliveryMinor'] as const) {
      const value = row[field];
      if (value !== null) add(field,null,row.version,value);
    }
    if (row.lineId !== null || row.unitPriceMinor !== null) {
      const edit = {lineId:row.lineId,unitPriceMinor:row.unitPriceMinor};
      if (!validLinePriceEdit(edit)) throw new CommandError('INTERNAL_ERROR');
      add('linePrice',edit.lineId,row.version,edit.unitPriceMinor);
    }
  }
  if (!changed.size) throw new CommandError('INTERNAL_ERROR');

  const previous = db.prepare<[string,...typeof scope,number,string,string|null,string|null],{value:string}>(`SELECT
    json_extract(changes,?) AS value FROM order_confirmed_edit_events WHERE tenant_id=? AND location_id=? AND order_id=?
    AND kind='publish' AND version<? AND json_type(changes,?)='text'
    AND (? IS NULL OR json_extract(changes,'$.linePrice.lineId')=?) ORDER BY version DESC LIMIT 1`);
  const recipient = db.prepare<typeof scope,{name:string; address:string; provisional:0|1}>(`SELECT
    json_extract(r.resolved,'$.name') AS name,json_extract(r.input,'$.address') AS address,
    json_extract(r.input,'$.addressToConfirm') AS provisional
    FROM order_finalizations f JOIN order_recipient_revisions r
    ON r.tenant_id=f.tenant_id AND r.location_id=f.location_id AND r.order_id=f.order_id AND r.version=f.recipient_version
    WHERE f.tenant_id=? AND f.location_id=? AND f.order_id=?`);
  return [...changed.values()].map(({field,lineId,version,after}) => {
    const path = field === 'linePrice' ? '$.linePrice.unitPriceMinor' : '$.'+field;
    const prior = previous.get(path,...scope,version,path,lineId,lineId)?.value;
    if (field === 'linePrice') {
      const before = prior ?? snapshot.lines.find(line=>line.lineId===lineId)?.unitPriceMinor;
      if (lineId === null || before === undefined) throw new CommandError('INTERNAL_ERROR');
      return {field,lineId,before,after};
    }
    if (field === 'deliveryMinor') return {field,before:prior ?? snapshot.deliveryMinor,after};
    const original = prior === undefined ? recipient.get(...scope) : undefined;
    const before = prior ?? (field === 'address' ? original?.address : original?.name);
    if (typeof before !== 'string') throw new CommandError('INTERNAL_ERROR');
    return field === 'address' ? {field,before,after,wasProvisional:original?.provisional===1} : {field,before,after};
  });
}
