import type {KeyObject} from 'node:crypto';
import type {Database} from 'better-sqlite3';
import {readAccess, requirePermissions} from '../access/policy.js';
import {parseMinorUnits, sqliteInteger} from '../contracts/values.mjs';
import {exact, textField} from '../customers/schema.js';
import {readOrderPaymentBalance,readOrderPaymentBasis} from '../money/order-payment.js';
import {CommandError} from '../platform/commands.js';
import type {Command, CommandContext, CommandDefinition, Data, Snapshot} from '../platform/commands.js';
import {readPendingChangePairs} from './confirmed-edit-values.js';
import {requireManualPriceRight} from './pricing/policy.js';
import {confirmedGoodsPrice,manualLinePriceIds,validLinePriceEdit} from './pricing/confirmed-line-price.js';
import type {LinePriceEdit} from './pricing/confirmed-line-price.js';
import {readOrder} from './store.js';
import {readOrderRecipient} from './validation/recipient-store.js';
import type {RecipientInput, RecipientResolved} from './validation/recipient.js';

const publish = 'order.change.publish', acknowledge = 'order.change.acknowledge';
const ordersWrite = ['section.orders','orders.read','orders.write'] as const;
const editableFields = ['recipientName','address','deliveryMinor','linePrice'] as const;
type Edit = Readonly<{recipientName?: string; address?: string; deliveryMinor?: string; linePrice?:LinePriceEdit}>;
type Card = Readonly<{input: RecipientInput; resolved: RecipientResolved}>;
type Publication = {version:number; requires_ack:0|1; actor_id:string; occurred_at:string; changes:string};
type ReviewState = {
  lastChange: {version:number; actorId:string; occurredAt:string; fields:(typeof editableFields)[number][]}|null;
  version: number; publishedVersion: number | null; pendingVersion: number | null;
  acknowledgedVersion: number | null; executorId: string | null;
};

function invalid(): never { throw new CommandError('VALIDATION_ERROR'); }

function agreed(db: Database, ctx: CommandContext, id: string) {
  const order = readOrder(db,ctx,id);
  if (order.data.stage !== 'agreed') invalid();
  return order;
}

function state(db: Database, ctx: CommandContext, id: string): ReviewState {
  const args: [string,string,string] = [ctx.tenantId,ctx.locationId,id];
  const executor = db.prepare<typeof args,{executor_id:string|null}>(`SELECT executor_id FROM fulfillment_events
    WHERE tenant_id=? AND location_id=? AND order_id=? ORDER BY version DESC LIMIT 1`).get(...args)?.executor_id ?? null;
  const version = db.prepare<typeof args,{version:number}>(`SELECT version FROM order_confirmed_edit_events
    WHERE tenant_id=? AND location_id=? AND order_id=? ORDER BY version DESC LIMIT 1`).get(...args)?.version ?? 0;
  const article = db.prepare<typeof args,Publication>(`SELECT version,requires_ack,actor_id,occurred_at,changes FROM order_confirmed_edit_events
    WHERE tenant_id=? AND location_id=? AND order_id=? AND kind='publish' ORDER BY version DESC LIMIT 1`).get(...args);
  const checked = article && executor !== null && db.prepare<[...typeof args,number,string]>(`SELECT 1 FROM order_confirmed_edit_events
    WHERE tenant_id=? AND location_id=? AND order_id=? AND kind='acknowledge' AND published_version=? AND actor_id=?`)
    .get(...args,article.version,executor);
  const patch = article ? JSON.parse(article.changes) as Edit : null;
  const lastChange = article && patch ? {version:article.version,actorId:article.actor_id,occurredAt:article.occurred_at,
    fields:editableFields.filter(key=>Object.hasOwn(patch,key))} : null;
  return {version,executorId:executor,publishedVersion:article?.version ?? null,lastChange,
    pendingVersion:article && (article.requires_ack===1 || article.actor_id!==executor) && !checked ? article.version : null,
    acknowledgedVersion:article && checked ? article.version : null};
}

function currentCard(db: Database, ctx: CommandContext, id: string): Card {
  const recipient = readOrderRecipient(db,ctx,id,Date.now(),'contact-v2',undefined,true).data.recipient;
  if (!recipient || typeof recipient!=='object') throw new CommandError('INTERNAL_ERROR');
  return recipient as unknown as Card;
}

function editFields(db: Database, ctx: CommandContext, id: string) {
  const card = currentCard(db,ctx,id);
  const basis = readOrderPaymentBasis(db,ctx,id);
  return {card,basis,fields:{recipientName:card.resolved.name,address:card.input.address,
    deliveryMinor:basis.due.delivery?.toString() ?? null}};
}

export function readOrderChanges(db: Database, ctx: CommandContext, id: string, writeConfigured: boolean): Snapshot {
  agreed(db,ctx,id);
  const {version,executorId,publishedVersion,pendingVersion,lastChange} = state(db,ctx,id);
  const {card,fields,basis} = editFields(db,ctx,id);
  const {publishedPrice,goodsPricing,linePriceEdits,snapshot,order} = basis;
  const {permissions} = readAccess(db,ctx);
  const canPublish = writeConfigured && ordersWrite.every(right=>permissions.includes(right));
  const canAcknowledge = canPublish && permissions.includes('bouquets.assemble') && pendingVersion!==null && executorId===ctx.actorId;
  const priceRight=canPublish&&permissions.includes('prices.write');
  const balance=priceRight?readOrderPaymentBalance(db,ctx,id):null;
  const hasPayment=!!balance&&balance.receivedMinor!=='0';
  const editable=hasPayment?manualLinePriceIds(db,ctx,id,snapshot):[];
  const {lines,...totals}=goodsPricing;
  const visibleGoods=linePriceEdits.version!==undefined||editable.length>0;
  return {version,data:{id,fields,fulfilment:card.input.fulfilment,addressToConfirm:card.input.addressToConfirm,canPublish,
    ...publishedPrice,
    ...(visibleGoods?{goodsPricing:{...totals,modified:linePriceEdits.version!==undefined,
      orderVersion:order.version,ledgerVersion:balance?.ledger?.version??null,editableLineIds:editable,
      lines:lines.map(({lineId,unitPriceMinor,goodsMinor})=>({lineId,unitPriceMinor,goodsMinor}))}}:{}),
    canEditRecipientName:canPublish && card.input.isCustomer===false,
    canEditDeliveryPrice:priceRight && card.input.fulfilment==='delivery' && (fields.deliveryMinor===null || hasPayment),
    canAcknowledge,...(canAcknowledge?{reviewChanges:readPendingChangePairs(db,ctx,id,pendingVersion,snapshot)}:{}),
    pendingVersion,publishedVersion,lastChange}};
}

function validEdit(payload: Data): boolean {
  if (payload.changes===null || typeof payload.changes!=='object' || Array.isArray(payload.changes)) return false;
  const changes = payload.changes as Data;
  if(Object.hasOwn(changes,'linePrice'))return exact(payload,['changes','orderVersion','ledgerVersion'])&&
    exact(changes,['linePrice'])&&validLinePriceEdit(changes.linePrice)&&
    [payload.orderVersion,payload.ledgerVersion].every(value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0);
  if(!exact(payload,['changes']))return false;
  const keys = Object.keys(changes);
  return keys.length>0 && keys.every(key=>{
    const value = changes[key];
    if (key==='recipientName'||key==='address')
      return typeof value==='string' && value.trim()===value && textField(value,key==='address'?1000:240,false);
    return key==='deliveryMinor' && typeof value==='string' && /^(0|[1-9]\d{0,18})$/.test(value) &&
      BigInt(value)<=9223372036854775807n;
  });
}

function receipt(db: Database, ctx: CommandContext, cmd: Command): Snapshot | null {
  agreed(db,ctx,cmd.objectId);
  const {version,publishedVersion,acknowledgedVersion} = state(db,ctx,cmd.objectId);
  // Command and conflict receipts retain no working-card fields.
  return version ? {version,data:{publishedVersion,acknowledgedVersion}} : null;
}

function checkedChanges(db: Database, ctx: CommandContext, id: string, payload: Data): Edit {
  const requested=payload.changes as Edit;
  const {card,basis,fields} = editFields(db,ctx,id);
  const {due}=basis;
  if(requested.linePrice){
    const {snapshot,goodsPricing,linePriceEdits,order}=basis;
    const {lineId,unitPriceMinor}=requested.linePrice;
    const balance=readOrderPaymentBalance(db,ctx,id);
    if(order.version!==payload.orderVersion||balance.ledger?.version!==payload.ledgerVersion||balance.receivedMinor==='0'||
      !manualLinePriceIds(db,ctx,id,snapshot).includes(lineId)||
      goodsPricing.lines.find(line=>line.lineId===lineId)?.unitPriceMinor===unitPriceMinor)invalid();
    const prices=new Map(linePriceEdits.prices);prices.set(lineId,unitPriceMinor);
    try{
      const changed=confirmedGoodsPrice(snapshot,prices);
      const total=sqliteInteger(parseMinorUnits(changed.goodsAfterDiscountMinor)+parseMinorUnits(snapshot.postcardsMinor)+(due.delivery??0n));
      if(total===0n)invalid();
    }catch{invalid();}
    return {linePrice:requested.linePrice};
  }
  if (requested.recipientName!==undefined && card.input.isCustomer!==false) invalid();
  if (requested.address!==undefined && card.input.fulfilment!=='delivery') invalid();
  if (requested.deliveryMinor!==undefined) {
    if (card.input.fulfilment!=='delivery' ||
        (fields.deliveryMinor!==null && readOrderPaymentBalance(db,ctx,id).receivedMinor==='0') ||
        (requested.address===undefined && (card.input.addressToConfirm || !fields.address.trim()))) invalid();
    try {
      const total = sqliteInteger(due.goods + parseMinorUnits(requested.deliveryMinor));
      if (requested.deliveryMinor !== fields.deliveryMinor && total === 0n) invalid();
    } catch { invalid(); }
  }
  const changes = Object.fromEntries(Object.entries(requested).filter(([key,value])=>
    fields[key as keyof typeof fields]!==value || key==='address' && card.input.addressToConfirm));
  if (Object.keys(changes).length===0) invalid();
  return changes;
}

export function orderEditCommands(intentKey: KeyObject): Readonly<Record<string,CommandDefinition>> {
  return {
    [publish]: {
      type:publish,intentKey,validate:validEdit,
      authorize(db,ctx,cmd) {
        requirePermissions(db,ctx,ordersWrite);
        agreed(db,ctx,cmd.objectId);
        const changes=cmd.payload.changes as Edit;
        if(changes.deliveryMinor!==undefined||changes.linePrice!==undefined)requireManualPriceRight(db,ctx);
        return true;
      },
      read:receipt,
      apply(db,ctx,cmd) {
        const order = agreed(db,ctx,cmd.objectId), current = state(db,ctx,cmd.objectId);
        const changes = checkedChanges(db,ctx,cmd.objectId,cmd.payload);
        const version = cmd.expectedVersion+1;
        const needsReview = current.pendingVersion!==null || current.executorId!==ctx.actorId;
        db.prepare(`INSERT INTO order_confirmed_edit_events
          (tenant_id,location_id,order_id,version,order_version,kind,published_version,changes,requires_ack,actor_id,command_id,occurred_at)
          VALUES(?,?,?,?,?,'publish',?,?,?,?,?,?)`)
          .run(ctx.tenantId,ctx.locationId,cmd.objectId,version,order.version,version,JSON.stringify(changes),Number(needsReview),
            ctx.actorId,cmd.commandId,new Date().toISOString());
      },
      project:(_db,_ctx,_cmd,data)=>data,
    },
    [acknowledge]: {
      type:acknowledge,validate:p=>exact(p,['publishedVersion']) &&
        typeof p.publishedVersion==='number' && Number.isSafeInteger(p.publishedVersion) && p.publishedVersion>0,
      authorize(db,ctx,cmd) {
        requirePermissions(db,ctx,[...ordersWrite,'bouquets.assemble']);
        agreed(db,ctx,cmd.objectId);
        // The command engine handles stale revisions and numeric replays; apply checks the pending publication.
        return state(db,ctx,cmd.objectId).executorId===ctx.actorId;
      },
      read:receipt,
      apply(db,ctx,cmd) {
        const order = agreed(db,ctx,cmd.objectId), current = state(db,ctx,cmd.objectId);
        if (current.pendingVersion!==cmd.payload.publishedVersion) invalid();
        db.prepare(`INSERT INTO order_confirmed_edit_events
          (tenant_id,location_id,order_id,version,order_version,kind,published_version,actor_id,command_id,occurred_at)
          VALUES(?,?,?,?,?,'acknowledge',?,?,?,?)`)
          .run(ctx.tenantId,ctx.locationId,cmd.objectId,cmd.expectedVersion+1,order.version,current.pendingVersion,
            ctx.actorId,cmd.commandId,new Date().toISOString());
      },
      project:(_db,_ctx,_cmd,data)=>data,
    },
  };
}
