import type { Database } from 'better-sqlite3';
import { readAccess, requireTransaction } from '../access/policy.js';
import { canRecordOrderCash, cashOrderLedgerBoundary, cashOrderLedgerCommands } from '../cash/ledger.js';
import {sqliteInteger} from '../contracts/values.mjs';
import { exact } from '../customers/schema.js';
import { readOrderPricing } from '../orders/pricing/applications.js';
import type {PriceSnapshot} from '../orders/pricing/calculate.js';
import {confirmedGoodsPrice,readLinePriceEdits} from '../orders/pricing/confirmed-line-price.js';
import { confirmedOrderFieldRevision } from '../orders/confirmed-edit-values.js';
import type { OrderPriceBasis, PublishedOrderPrice } from '../orders/price-basis.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, CommandDefinition, Data } from '../platform/commands.js';
import { readLedger, readLedgerHistory, readRefundablePayments } from './ledger.js';
import type { MoneyFact } from './ledger.js';
import { validMoney } from './schema.js';

const payment = cashOrderLedgerCommands['money.payment.record']!;
const isMinor = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value);
type Allocation = Readonly<{goodsMinor: string; deliveryMinor: string}>;

function allocation(input: unknown, amountMinor: unknown): Allocation | null {
  if (!exact(input, ['goodsMinor', 'deliveryMinor']) || !isMinor(input.goodsMinor) || !isMinor(input.deliveryMinor) ||
      !isMinor(amountMinor) || input.goodsMinor.length > 19 || input.deliveryMinor.length > 19 ||
      BigInt(input.goodsMinor) + BigInt(input.deliveryMinor) !== BigInt(amountMinor)) return null;
  return {goodsMinor: input.goodsMinor, deliveryMinor: input.deliveryMinor};
}

export function paymentComponentAmounts(snapshot: Data) {
  const goods = snapshot.goodsAfterDiscountMinor, cards = snapshot.postcardsMinor, delivery = snapshot.deliveryMinor;
  if (!isMinor(goods) || !isMinor(cards) || (delivery !== null && !isMinor(delivery))) throw new CommandError('INTERNAL_ERROR');
  return {goods: BigInt(goods) + BigInt(cards), delivery: delivery === null ? null : BigInt(delivery)};
}

export function readOrderPaymentBasis(db: Database, ctx: CommandContext, orderId: string) {
  const order = readOrderPricing(db, ctx, orderId), pricing = order.data.pricing as Data | null;
  const finalized = db.prepare<[string, string, string], {pricing_version: number}>(`
    SELECT pricing_version FROM order_finalizations WHERE tenant_id=? AND location_id=? AND order_id=?`)
    .get(ctx.tenantId, ctx.locationId, orderId);
  if (!finalized || !pricing || pricing.appliedVersion !== finalized.pricing_version || typeof pricing.calculationId !== 'string') {
    throw new CommandError('VALIDATION_ERROR');
  }
  const calculation = pricing.calculation as Data, snapshot = calculation.snapshot as PriceSnapshot;
  const frozenDue = paymentComponentAmounts(snapshot);
  const publishedDelivery = confirmedOrderFieldRevision(db,ctx,orderId,'deliveryMinor');
  const linePriceEdits = readLinePriceEdits(db,ctx,orderId);
  const delivery = publishedDelivery ? BigInt(publishedDelivery.value) : frozenDue.delivery;
  let goodsPricing: ReturnType<typeof confirmedGoodsPrice>;
  let goods: bigint;
  try {
    goodsPricing = confirmedGoodsPrice(snapshot,linePriceEdits.prices);
    goods = sqliteInteger(BigInt(goodsPricing.goodsAfterDiscountMinor) + BigInt(snapshot.postcardsMinor));
    sqliteInteger(goods + (delivery ?? 0n));
  } catch {
    throw new CommandError('INTERNAL_ERROR');
  }
  const due = {goods, delivery};
  const goodsPriceRevision=linePriceEdits.version,deliveryPriceRevision=publishedDelivery?.version;
  const priceRevision=Math.max(goodsPriceRevision??0,deliveryPriceRevision??0);
  const firstDeliveryResolution=!!publishedDelivery&&frozenDue.delivery===null&&!publishedDelivery.hasPrevious&&goodsPriceRevision===undefined;
  const priceBasisKind:OrderPriceBasis|undefined=priceRevision?(firstDeliveryResolution?'first_resolution':'reprice'):undefined;
  const repriceRevision=priceBasisKind==='reprice'?priceRevision:undefined;
  const publishedPrice:PublishedOrderPrice={
    priceBasisRevision:priceRevision,
    ...(priceBasisKind===undefined?{}:{priceBasisKind}),
    ...(goodsPriceRevision===undefined?{}:{goodsPriceRevision}),
    ...(deliveryPriceRevision===undefined?{}:{deliveryPriceRevision}),
    ...(repriceRevision===undefined?{}:{priceRevision:repriceRevision}),
  };
  return {order,pricingVersion:finalized.pricing_version,calculationId:pricing.calculationId,due,frozenDue,
    snapshot,goodsPricing,linePriceEdits,priceRevision,firstDeliveryResolution,publishedPrice,repriceRevision};
}

type LedgerHead = {
  root_id: string; payment_id: string | null;
  direction: 'payment' | 'refund'; amount_minor: string; root_minor: string;
  command_type: string; allocation_type: string | null; allocation_json: string | null;
};

export function readOrderPaymentAllocations(db: Database, ctx: CommandContext, orderId: string) {
  requireTransaction(db);
  // The money fact and its order-scoped immutable receipt are written by one command.
  const heads = db.prepare<[string, string, string], LedgerHead>(`
    SELECT f.root_id,f.payment_id,f.direction,CAST(f.amount_minor AS TEXT) amount_minor,
      CAST(root.amount_minor AS TEXT) root_minor,c.type command_type,
      json_type(c.result_data,'$.orderPaymentAllocation') allocation_type,
      json_extract(c.result_data,'$.orderPaymentAllocation') allocation_json
    FROM money_facts f
    JOIN money_facts root ON root.tenant_id=f.tenant_id AND root.location_id=f.location_id
      AND root.obligation_id=f.obligation_id AND root.id=f.root_id
    JOIN commands c ON c.tenant_id=root.tenant_id AND c.location_id=root.location_id AND c.actor_id=root.actor_id
      AND c.object_id=root.obligation_id AND c.command_id=root.id AND c.outcome='applied'
    WHERE f.tenant_id=? AND f.location_id=? AND f.obligation_id=?
      AND NOT EXISTS(SELECT 1 FROM money_facts next WHERE next.tenant_id=f.tenant_id AND next.replaces_id=f.id)`)
    .all(ctx.tenantId, ctx.locationId, orderId);
  const refunds = new Map<string, bigint>();
  for (const row of heads) {
    if (row.payment_id !== null) refunds.set(row.payment_id, (refunds.get(row.payment_id) ?? 0n) + BigInt(row.amount_minor));
  }
  const refundableComponent = new Map<string, 'goods' | 'delivery'>();
  let goods = 0n, delivery = 0n, legacy = 0n, unresolved = 0n, hasAllocations = false;
  for (const row of heads) {
    if (row.direction !== 'payment') continue;
    const amount = BigInt(row.amount_minor), returned = refunds.get(row.root_id) ?? 0n, net = amount - returned;
    if (net < 0n) throw new CommandError('INTERNAL_ERROR');
    if (row.allocation_type === null) {
      legacy += net;
      continue;
    }
    if (row.command_type !== payment.type || row.allocation_type !== 'object' ||
        row.allocation_json === null) throw new CommandError('INTERNAL_ERROR');
    const split = allocation(JSON.parse(row.allocation_json), row.root_minor);
    if (!split) throw new CommandError('INTERNAL_ERROR');
    hasAllocations = true;
    if (net === 0n) continue;
    if (row.amount_minor !== row.root_minor || (returned > 0n && split.goodsMinor !== '0' && split.deliveryMinor !== '0')) {
      // Legacy corrections and refunds cannot specify a split. Do not guess what is left in either component.
      unresolved += net;
    } else if (split.goodsMinor === '0') {
      delivery += net;
      refundableComponent.set(row.root_id, 'delivery');
    } else if (split.deliveryMinor === '0') {
      goods += net;
      refundableComponent.set(row.root_id, 'goods');
    } else {
      goods += BigInt(split.goodsMinor);
      delivery += BigInt(split.deliveryMinor);
    }
  }
  return {goods, delivery, legacy, unallocated: legacy + unresolved, hasAllocations, refundableComponent};
}

function component(due: bigint | null, allocated: bigint, unallocated: bigint) {
  const remaining = due === null || (unallocated > 0n && due > allocated) ? null : due > allocated ? due - allocated : 0n;
  return {dueMinor: due?.toString() ?? null, allocatedMinor: allocated.toString(), remainingMinor: remaining?.toString() ?? null};
}

function factSummary(fact: MoneyFact) {
  const {direction, amountMinor, method, verificationBasis, recordedAt} = fact;
  return {direction, amountMinor, method, verificationBasis, recordedAt};
}

export function readOrderPaymentBalance(db: Database, ctx: CommandContext, orderId: string) {
  const ledger = readLedger(db, ctx, orderId, cashOrderLedgerBoundary);
  const totals = ledger?.data.totals as {receivedMinor: string; refundedMinor: string; netMinor: string} | undefined;
  const amounts = readOrderPaymentAllocations(db, ctx, orderId);
  const net = amounts.goods + amounts.delivery + amounts.unallocated;
  if (String(net) !== (totals?.netMinor ?? '0')) throw new CommandError('INTERNAL_ERROR');
  return {ledger, amounts, net, receivedMinor: totals?.receivedMinor ?? '0', refundedMinor: totals?.refundedMinor ?? '0'};
}

function minAmount(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function orderOverpaymentRefund(db: Database, ctx: CommandContext, orderId: string,
  due: ReturnType<typeof paymentComponentAmounts>, {net, amounts}: ReturnType<typeof readOrderPaymentBalance>) {
  const aggregateExcess = due.delivery === null ? 0n : net - due.goods - due.delivery;
  if (due.delivery === null || aggregateExcess <= 0n) return {refundableMinor: '0', payments: []};

  const excess = {goods: amounts.goods - due.goods, delivery: amounts.delivery - due.delivery};
  const available = {goods: 0n, delivery: 0n};
  const payments = readRefundablePayments(db, ctx, orderId, cashOrderLedgerBoundary).flatMap(payment => {
    const component = amounts.refundableComponent.get(payment.paymentId);
    if (!component || excess[component] <= 0n) return [];
    const cap = minAmount(BigInt(payment.refundableMinor), minAmount(aggregateExcess, excess[component]));
    available[component] = minAmount(excess[component], available[component] + cap);
    return [{...payment, refundableMinor: String(cap)}];
  });
  return {refundableMinor: String(minAmount(aggregateExcess, available.goods + available.delivery)), payments};
}

export function readOrderPayment(db: Database, ctx: CommandContext, orderId: string): Data {
  const {order, due, publishedPrice} = readOrderPaymentBasis(db, ctx, orderId);
  const balance = readOrderPaymentBalance(db, ctx, orderId);
  const {ledger, amounts, net, receivedMinor, refundedMinor} = balance;
  const last = ledger?.data.lastFact as MoneyFact | undefined;
  const goods = component(due.goods, amounts.goods, amounts.unallocated);
  const delivery = component(due.delivery, amounts.delivery, amounts.unallocated);
  const total = due.delivery === null ? null : due.goods + due.delivery;
  const remaining = goods.remainingMinor === null || delivery.remainingMinor === null
    ? null : BigInt(goods.remainingMinor) + BigInt(delivery.remainingMinor);
  const excess = (paid: bigint, owed: bigint) => paid > owed ? paid - owed : 0n;
  const aggregateExcess = total === null ? null : excess(net, total);
  const componentExcess = due.delivery === null ? null :
    excess(amounts.goods, due.goods) + excess(amounts.delivery, due.delivery);
  const overpaid = aggregateExcess === null || componentExcess === null ? null :
    aggregateExcess > componentExcess ? aggregateExcess : componentExcess;
  const {permissions} = readAccess(db, ctx);
  const canRecord = order.data.stage === 'agreed' && permissions.includes('payments.record');
  return {
    orderId, orderVersion: order.version, ledgerVersion: ledger?.version ?? 0,
    ...publishedPrice,
    ...(order.data.stage === 'agreed' && permissions.includes('payments.refund') ?
      {refundableMinor: orderOverpaymentRefund(db,ctx,orderId,due,balance).refundableMinor} : {}),
    canRecord, canRecordCash: canRecord && canRecordOrderCash(db, ctx, permissions),
    goods, delivery, totalDueMinor: total?.toString() ?? null, remainingMinor: remaining?.toString() ?? null,
    overpaidMinor: overpaid?.toString() ?? null, receivedMinor, refundedMinor, netMinor: String(net),
    unallocatedMinor: amounts.unallocated.toString(), paid: ledger !== null && remaining === 0n,
    lastFact: last === undefined ? null : factSummary(last),
  };
}

export function readOrderPaymentHistory(db: Database, ctx: CommandContext, orderId: string, afterVersion: number): Data {
  const {order} = readOrderPaymentBasis(db, ctx, orderId);
  const result = readLedgerHistory(db, ctx, orderId, afterVersion, cashOrderLedgerBoundary);
  const head = db.prepare<[string, string, string], {version: number}>(`
    SELECT version FROM money_facts WHERE tenant_id=? AND location_id=? AND obligation_id=? ORDER BY version DESC LIMIT 1`)
    .get(ctx.tenantId, ctx.locationId, orderId);
  return {
    orderId, orderVersion: order.version, ledgerVersion: head?.version ?? 0, hasMore: result.hasMore!,
    facts: (result.facts as readonly MoneyFact[]).map(fact => ({version: fact.version, action: fact.action, ...factSummary(fact)})),
  };
}

export const recordOrderPayment: CommandDefinition = Object.freeze({
  ...payment,
  validate(p) {
    const keys = ['orderVersion', 'amountMinor', 'method', 'verificationBasis', 'allocation'];
    const hasRevision = Object.hasOwn(p, 'priceRevision');
    if (!exact(p, hasRevision ? [...keys, 'priceRevision'] : keys)) return false;
    const {orderVersion, priceRevision, allocation: split, ...base} = p;
    return typeof orderVersion === 'number' && Number.isSafeInteger(orderVersion) && orderVersion >= 1 &&
      (!hasRevision || typeof priceRevision === 'number' && Number.isSafeInteger(priceRevision) && priceRevision >= 0) &&
      validMoney('money.payment.record', base) && allocation(split, p.amountMinor) !== null;
  },
  read(db, ctx, cmd) {
    const current = payment.read(db, ctx, cmd);
    const last = current?.data.lastFact as MoneyFact | undefined;
    if (!current || last?.id !== cmd.commandId) return current;
    const split = allocation(cmd.payload.allocation, last.amountMinor);
    if (!split) throw new CommandError('INTERNAL_ERROR');
    return {version: current.version, data: {...current.data, orderPaymentAllocation: split}};
  },
  apply(db, ctx, cmd, current) {
    const {order, due, priceRevision, repriceRevision} = readOrderPaymentBasis(db, ctx, cmd.objectId);
    const expectedPrice = cmd.payload.priceRevision;
    const split = allocation(cmd.payload.allocation, cmd.payload.amountMinor);
    if (!split || order.data.stage !== 'agreed' || order.version !== cmd.payload.orderVersion ||
        (expectedPrice === undefined ? repriceRevision !== undefined : expectedPrice !== priceRevision) ||
        ((due.delivery === null || due.delivery === 0n) && split.deliveryMinor !== '0')) throw new CommandError('VALIDATION_ERROR');
    payment.apply(db, ctx, cmd, current);
  },
  project(db, ctx, cmd) {
    if (!payment.authorize(db, ctx, cmd)) throw new CommandError('FORBIDDEN');
    return {};
  },
});
