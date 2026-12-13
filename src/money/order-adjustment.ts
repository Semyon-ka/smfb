import type { Database } from 'better-sqlite3';
import type { PriceSnapshot } from '../orders/pricing/calculate.js';
import { requireManualPriceRight } from '../orders/pricing/policy.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext } from '../platform/commands.js';
import { paymentComponentAmounts, readOrderPaymentBalance, readOrderPaymentBasis } from './order-payment.js';

type OrderAdjustmentBasis = Readonly<{
  orderId: string;
  orderVersion: number;
  pricingVersion: number;
  calculationId: string;
  ledgerVersion: number;
}>;

function quotePart(previous: bigint | null, proposed: bigint | null, allocated: bigint, unallocated: bigint) {
  const difference = proposed === null || unallocated > 0n ? null : proposed - allocated;
  return {
    previousDueMinor: previous?.toString() ?? null,
    proposedDueMinor: proposed?.toString() ?? null,
    allocatedMinor: String(allocated),
    additionalPaymentMinor: difference === null ? null : String(difference > 0n ? difference : 0n),
    proposedRefundMinor: difference === null ? null : String(difference < 0n ? -difference : 0n),
  };
}

// The checked edit producer supplies the server-calculated snapshot for this order and basis.
// This read-only quote gives no authority to publish a price, record money or hand over goods.
export function quoteOrderAdjustment(db: Database, ctx: CommandContext, basis: OrderAdjustmentBasis, proposed: PriceSnapshot) {
  requireManualPriceRight(db, ctx);
  const {orderId} = basis;
  const {order, pricingVersion, calculationId, due} = readOrderPaymentBasis(db, ctx, orderId);
  if (order.data.stage !== 'agreed' || order.version !== basis.orderVersion ||
      pricingVersion !== basis.pricingVersion || calculationId !== basis.calculationId) throw new CommandError('VALIDATION_ERROR');
  const {ledger, amounts, net, receivedMinor, refundedMinor} = readOrderPaymentBalance(db, ctx, orderId);
  const ledgerVersion = ledger?.version ?? 0;
  if (ledgerVersion !== basis.ledgerVersion) throw new CommandError('VALIDATION_ERROR');
  const next = paymentComponentAmounts(proposed);
  return {
    kind: 'order-price-adjustment-quote' as const,
    basis: {orderId, orderVersion: order.version, pricingVersion, calculationId, ledgerVersion},
    receivedMinor, refundedMinor, netMinor: String(net), unallocatedMinor: String(amounts.unallocated),
    goods: quotePart(due.goods, next.goods, amounts.goods, amounts.unallocated),
    delivery: quotePart(due.delivery, next.delivery, amounts.delivery, amounts.unallocated),
  };
}
