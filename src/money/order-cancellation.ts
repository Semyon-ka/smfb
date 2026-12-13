import type { Database } from 'better-sqlite3';
import { readAccess, requirePermissions } from '../access/policy.js';
import { canRecordOrderCash, cashOrderLedgerBoundary, cashOrderLedgerCommands } from '../cash/ledger.js';
import { exact } from '../customers/schema.js';
import { readOrder } from '../orders/store.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, CommandDefinition, Data } from '../platform/commands.js';
import { readLedger, readRefundablePayments } from './ledger.js';
import { orderOverpaymentRefund, readOrderPaymentBalance, readOrderPaymentBasis } from './order-payment.js';
import { validMoney } from './schema.js';

const refund = cashOrderLedgerCommands['money.refund.record']!;

function cancelledFinalizedOrder(db: Database, ctx: CommandContext, orderId: string) {
  const order = readOrder(db, ctx, orderId);
  if (order.data.stage !== 'cancelled' || !db.prepare(`SELECT 1 FROM order_finalizations
    WHERE tenant_id=? AND location_id=? AND order_id=?`).get(ctx.tenantId, ctx.locationId, orderId)) {
    throw new CommandError('VALIDATION_ERROR');
  }
  return order;
}

export function readOrderCancellationMoney(db: Database, ctx: CommandContext, orderId: string): Data {
  requirePermissions(db, ctx, ['section.orders', 'orders.read', 'payments.refund']);
  const order = cancelledFinalizedOrder(db, ctx, orderId);
  const ledger = readLedger(db, ctx, orderId, cashOrderLedgerBoundary);
  const totals = ledger?.data.totals as Data | undefined;
  return {
    orderId, orderVersion: order.version, ledgerVersion: ledger?.version ?? 0,
    canRecordCash: canRecordOrderCash(db, ctx, readAccess(db, ctx).permissions),
    receivedMinor: totals?.receivedMinor ?? '0', refundedMinor: totals?.refundedMinor ?? '0',
    refundableMinor: totals?.netMinor ?? '0', payments: readRefundablePayments(db, ctx, orderId, cashOrderLedgerBoundary),
  };
}

function activeRefundBasis(db: Database, ctx: CommandContext, orderId: string) {
  const {order, due, priceRevision} = readOrderPaymentBasis(db, ctx, orderId);
  if (order.data.stage !== 'agreed') throw new CommandError('VALIDATION_ERROR');
  const balance = readOrderPaymentBalance(db, ctx, orderId);
  return {orderVersion: order.version, ledgerVersion: balance.ledger?.version ?? 0, priceRevision,
    ...orderOverpaymentRefund(db,ctx,orderId,due,balance)};
}

export function readOrderOverpaymentRefund(db: Database, ctx: CommandContext, orderId: string): Data {
  requirePermissions(db, ctx, ['section.orders', 'orders.read', 'payments.refund']);
  return {
    orderId, ...activeRefundBasis(db, ctx, orderId),
    canRecordCash: canRecordOrderCash(db, ctx, readAccess(db, ctx).permissions),
  };
}

export const recordOrderRefund: CommandDefinition = Object.freeze({
  ...refund,
  validate(payload) {
    const keys = ['orderVersion', 'paymentId', 'amountMinor', 'method', 'verificationBasis'];
    const isActive = Object.hasOwn(payload, 'priceRevision');
    if (!exact(payload, isActive ? [...keys, 'priceRevision'] : keys)) return false;
    const {orderVersion, priceRevision, ...base} = payload;
    return typeof orderVersion === 'number' && Number.isSafeInteger(orderVersion) && orderVersion > 0 &&
      (!isActive || typeof priceRevision === 'number' && Number.isSafeInteger(priceRevision) && priceRevision >= 0) &&
      validMoney(refund.type, base);
  },
  authorize(db, ctx, command) {
    if (!refund.authorize(db, ctx, command)) return false;
    if (command.payload.priceRevision === undefined) cancelledFinalizedOrder(db, ctx, command.objectId);
    return true;
  },
  apply(db, ctx, command, current) {
    const {orderVersion, priceRevision, amountMinor} = command.payload;
    if (priceRevision === undefined) {
      if (readOrder(db, ctx, command.objectId).version !== orderVersion) throw new CommandError('VALIDATION_ERROR');
    } else {
      const currentBasis = activeRefundBasis(db, ctx, command.objectId);
      const eligible = currentBasis.payments.find(payment => payment.paymentId === command.payload.paymentId);
      if (currentBasis.orderVersion !== orderVersion || currentBasis.priceRevision !== priceRevision ||
          !eligible || BigInt(amountMinor as string) > BigInt(eligible.refundableMinor)) throw new CommandError('VALIDATION_ERROR');
    }
    refund.apply(db, ctx, command, current);
  },
  project(db, ctx, command) {
    if (!refund.authorize(db, ctx, command)) throw new CommandError('FORBIDDEN');
    return {};
  },
});
