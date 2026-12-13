import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { readAccess, withSessionAccess } from '../access/policy.js';
import { isUuid } from '../customers/schema.js';
import { record } from '../stock/schema.js';
import { listCatalogVariantOptions } from '../catalog/variant-price-store.js';
import { requireManualPriceRight } from './pricing/policy.js';
import { catalogPricingApplication, readOrderCatalogPrices } from '../catalog/order-variant-pricing.js';
import { executeSessionCommand } from '../access/sessions.js';
import { CommandError } from '../platform/commands.js';
import type { CommandDefinition,Data } from '../platform/commands.js';
import type { DiagnosticSink } from '../platform/logging.js';
import { listOrderDrafts, orderCommands, readOrder, readOrderByNumber, readOrderHistory, staffOrderCreate } from './store.js';
import { readOrderDetail, withStoreOrigin } from './store-origin.js';
import {recipientCommands, recipientReceiptCommand, readOrderRecipient, readRecipientContact} from './validation/recipient-store.js';
import type {RecipientReceiptOptions} from './validation/recipient-store.js';
import {readArchivedRecipientReceipt} from './validation/recipient-archive.js';
import { linkedCustomer, visibleIdentity } from '../chat/identity/store.js';
import { listOrderDeliveryIntervals } from './validation/delivery-interval.js';
import {requirementsCommands, readOrderRequirements} from './validation/requirements-store.js';
import {discardInboxLine,orderInboxLineReferences} from './inbox-draft-line.js';
import {pricingCommands,readOrderPricing} from './pricing/applications.js';
import {staffPriceCalculationForClock} from './pricing/receipts.js';
import {finishCommand} from './validation/finish.js';
import {customerCommands} from './customer.js';
import {readOrderPricingPolicy} from './pricing/policy.js';
import {readyBouquetCommands,readLiveReadyBouquets,listReadyBouquetOptions,releasedPriceLineIds,returnableReadyLineIds} from './ready-bouquets.js';
import {readyBouquetPaymentWait} from '../fulfillment/store.js';
import {readOrderPayment,readOrderPaymentHistory,recordOrderPayment} from '../money/order-payment.js';
import {readOrderCancellationMoney,readOrderOverpaymentRefund,recordOrderRefund} from '../money/order-cancellation.js';
import {readAssembledBouquetHolds,releaseAssembledBouquet} from './assembled-bouquet-release.js';
import {orderEditCommands,readOrderChanges} from './confirmed-edits.js';
import {orderDistrictDecision, readOrderDistrictContext} from './district-evidence.js';
import {orderCustomerContactCommand,readOrderCustomerContact,readOrderCustomerContactState} from './customer-contact.js';
import {orderCustomerPhoneCorrectionCommand,readOrderCustomerPhoneCorrection,readOrderCustomerPhoneCorrectionState} from './customer-phone-correction.js';

export function installOrders(api: FastifyInstance, db: Database, locationId: string, diagnosticSink?: DiagnosticSink,
  recipientReceipts?: RecipientReceiptOptions): void {
  const versioned = recipientReceipts && recipientReceiptCommand(recipientReceipts);
  const now = recipientReceipts?.now ?? Date.now;
  const protectedContact = versioned !== undefined;
  const confirmedEdits = recipientReceipts ? orderEditCommands(recipientReceipts.intentKey) : {};
  const lateContact = recipientReceipts && orderCustomerContactCommand(recipientReceipts.intentKey,recipientReceipts.maxLifetimeMs,now);
  const buyerPhone = recipientReceipts && orderCustomerPhoneCorrectionCommand(recipientReceipts.intentKey,recipientReceipts.maxLifetimeMs,now);
  // Protected mode must not write or replay the legacy receipt, even on an order that has never used v2.
  const definitions:Readonly<Record<string,CommandDefinition>>={...orderCommands,[staffOrderCreate.type]:staffOrderCreate,...customerCommands,...readyBouquetCommands,
    [discardInboxLine.type]:discardInboxLine,[orderDistrictDecision.type]:orderDistrictDecision,
    ...(versioned ? {[versioned.type]: versioned} : recipientCommands),...requirementsCommands,...pricingCommands,
    ...(lateContact ? {[lateContact.type]: lateContact} : {}),
    ...(buyerPhone ? {[buyerPhone.type]: buyerPhone} : {}),
    'order.pricing.calculate':staffPriceCalculationForClock(now),'order.finish':finishCommand(now,protectedContact),
    [recordOrderPayment.type]:recordOrderPayment,[recordOrderRefund.type]:recordOrderRefund,
    [releaseAssembledBouquet.type]:releaseAssembledBouquet,...confirmedEdits};
  api.get<{ Querystring: Record<string, unknown> }>('/orders/drafts', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      const query = request.query;
      if (Object.keys(query).some(key => key !== 'afterNumber')) throw new CommandError('VALIDATION_ERROR');
      const cursor = query['afterNumber'] ?? '0';
      if (typeof cursor !== 'string' || !/^(0|[1-9]\d{0,15})$/.test(cursor)) throw new CommandError('VALIDATION_ERROR');
      // listOrderDrafts also enforces the safe-integer bound; no client tenant/point override.
      return listOrderDrafts(db, ctx, Number(cursor));
    }));
  api.get<{ Params: { number: string }; Querystring: Record<string, unknown> }>('/orders/by-number/:number', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      const conversationId = request.query['conversationId'];
      if (Object.keys(request.query).some(key => key !== 'conversationId') || conversationId !== undefined && !isUuid(conversationId) ||
        !/^[1-9]\d{0,15}$/.test(request.params.number)) throw new CommandError('VALIDATION_ERROR');
      const order = readOrderByNumber(db, ctx, Number(request.params.number));
      if (conversationId !== undefined) {
        const customerId = linkedCustomer(db, visibleIdentity(db, ctx, conversationId));
        if (customerId === null || customerId !== order.data.customerId) throw new CommandError('NOT_FOUND');
      }
      return order;
    }));
  api.get<{ Params: { id: string } }>('/orders/:id', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => readOrderDetail(db, ctx, request.params.id)));
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/changes',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      if(!isUuid(request.params.id)||Object.keys(request.query).length)throw new CommandError('VALIDATION_ERROR');
      return readOrderChanges(db,ctx,request.params.id,recipientReceipts!==undefined);
    }));
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/payment',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      if(Object.keys(request.query).length)throw new CommandError('VALIDATION_ERROR');
      return readOrderPayment(db,ctx,request.params.id);
    }));
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/cancellation-money',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      if(Object.keys(request.query).length)throw new CommandError('VALIDATION_ERROR');
      return readOrderCancellationMoney(db,ctx,request.params.id);
    }));
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/overpayment-refund',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      if(!isUuid(request.params.id)||Object.keys(request.query).length)throw new CommandError('VALIDATION_ERROR');
      return readOrderOverpaymentRefund(db,ctx,request.params.id);
    }));
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/payment/history',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      const after=request.query.afterVersion??'0';
      if(Object.keys(request.query).some(key=>key!=='afterVersion')||
         typeof after!=='string'||!/^(0|[1-9]\d{0,15})$/.test(after))throw new CommandError('VALIDATION_ERROR');
      return readOrderPaymentHistory(db,ctx,request.params.id,Number(after));
    }));
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/ready-bouquets/options',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      if(Object.keys(request.query).some(key=>key!=='after'))throw new CommandError('VALIDATION_ERROR');
      return listReadyBouquetOptions(db,ctx,request.params.id,request.query.after??'');
    }));
  api.get<{ Params: { id: string } }>('/orders/:id/ready-bouquets', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      const id=request.params.id,ready=readLiveReadyBouquets(db,ctx,id);
      const paymentNotice=ready.data.items.length&&readyBouquetPaymentWait(db,ctx,id,now())===0?
        {code:'payment_overdue',message:'Оплата не поступила в течение часа'}:null;
      return {...ready,data:{...ready.data,paymentNotice}};
    }));
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/assembled-bouquets/holds',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      if(Object.keys(request.query).some(key=>key!=='after'))throw new CommandError('VALIDATION_ERROR');
      return readAssembledBouquetHolds(db,ctx,request.params.id,request.query.after);
    }));
  api.get<{ Params: { id: string } }>('/orders/:id/history', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => readOrderHistory(db, ctx, request.params.id)));
  api.get<{ Params: { id: string; commandId: string }; Querystring: Record<string, unknown> }>(
    '/orders/:id/receipts/:commandId', request =>
      withSessionAccess(db, request.session.sessionId, locationId, ctx => {
        const { id, commandId } = request.params;
        if (!isUuid(id) || !isUuid(commandId) || Object.keys(request.query).length) {
          throw new CommandError('VALIDATION_ERROR');
        }
        readOrder(db, ctx, id);
        const { permissions } = readAccess(db, ctx);
        const receipt = db.prepare<[string, string, string, string, string, number, number], {
          type: 'order.create' | 'order.cancel';
          version: number;
          outcome: 'applied' | 'version_conflict';
        }>(`
          SELECT type, result_version AS version, outcome
          FROM commands
          WHERE tenant_id=? AND location_id=? AND actor_id=? AND object_id=? AND command_id=?
            AND ((type='order.create' AND ?=1) OR (type='order.cancel' AND ?=1))
        `).get(ctx.tenantId, ctx.locationId, ctx.actorId, id, commandId,
          Number(permissions.includes('orders.write')), Number(permissions.includes('orders.cancel')));
        if (!receipt) throw new CommandError('NOT_FOUND');
        return { schemaVersion: 1, commandId, objectId: id, version: receipt.version, outcome: receipt.outcome };
      }));

  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/recipient',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      const keys = Object.keys(request.query);
      if (versioned && recipientReceipts && keys.length === 0 && request.headers['x-smfb-recipient-view'] === 'contact-v2') {
        const clock = now();
        return withStoreOrigin(db,ctx,request.params.id,
          readOrderRecipient(db,ctx,request.params.id,clock,'contact-v2',recipientReceipts.maxLifetimeMs,protectedContact));
      }
      if (keys.length === 0) return withStoreOrigin(db,ctx,request.params.id,
        readOrderRecipient(db,ctx,request.params.id,now(),'legacy',undefined,protectedContact));
      if (!versioned || keys.length !== 1 || request.query.view !== 'contact-v2') {
        throw new CommandError('VALIDATION_ERROR');
      }
      return withStoreOrigin(db,ctx,request.params.id,
        readOrderRecipient(db,ctx,request.params.id,now(),'contact-v2',undefined,protectedContact));
    }));
  if (versioned) {
    api.get<{Params:{id:string;commandId:string};Querystring:Record<string,unknown>}>(
      '/orders/:id/recipient/receipts/:commandId',request=>withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
        if (Object.keys(request.query).length) throw new CommandError('VALIDATION_ERROR');
        return readArchivedRecipientReceipt(db,ctx,request.params.id,request.params.commandId);
      }));
    api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/recipient/contact',(request,reply)=>{
      const value = request.query.recipientVersion;
      if (Object.keys(request.query).length !== 1 || typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value)) {
        throw new CommandError('VALIDATION_ERROR');
      }
      const result = withSessionAccess(db,request.session.sessionId,locationId,
        ctx=>readRecipientContact(db,ctx,request.params.id,Number(value),now()));
      if(result.status===200){
        const remaining=Date.parse(result.data.expiresAt)-now();
        if(!Number.isSafeInteger(remaining)||remaining<=0)return reply.code(404).send({error:'NOT_FOUND'});
        reply.header('x-smfb-contact-remaining-ms',String(remaining));
      }
      return reply.code(result.status).send(result.data);
    });
  }
  if (recipientReceipts) {
    api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/customer-contact',(request,reply)=>{
      const {id} = request.params, keys = Object.keys(request.query);
      if (!isUuid(id)) throw new CommandError('VALIDATION_ERROR');
      if (!keys.length) return withSessionAccess(db,request.session.sessionId,locationId,
        ctx=>readOrderCustomerContactState(db,ctx,id,now(),recipientReceipts.maxLifetimeMs));
      const value = request.query.version;
      if (keys.length!==1 || typeof value!=='string' || !/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new CommandError('VALIDATION_ERROR');
      }
      const result = withSessionAccess(db,request.session.sessionId,locationId,ctx=>readOrderCustomerContact(db,ctx,id,Number(value),now()));
      if (result.status===200) {
        const remaining = Date.parse(result.data.expiresAt)-now();
        if (!Number.isSafeInteger(remaining) || remaining<=0) return reply.code(404).send({error:'NOT_FOUND'});
        reply.header('x-smfb-contact-remaining-ms',String(remaining));
      }
      return reply.code(result.status).send(result.data);
    });
  }
  if (recipientReceipts) {
    api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/buyer-phone',(request,reply)=>{
      const {id}=request.params, keys=Object.keys(request.query);
      if (!isUuid(id)) throw new CommandError('VALIDATION_ERROR');
      if (!keys.length) return withSessionAccess(db,request.session.sessionId,locationId,
        ctx=>readOrderCustomerPhoneCorrectionState(db,ctx,id,now(),recipientReceipts.maxLifetimeMs));
      const value=request.query.version;
      if (keys.length!==1 || typeof value!=='string' || !/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new CommandError('VALIDATION_ERROR');
      }
      const result=withSessionAccess(db,request.session.sessionId,locationId,
        ctx=>readOrderCustomerPhoneCorrection(db,ctx,id,Number(value),now()));
      if (result.status===200) {
        const remaining=Date.parse(result.data.expiresAt)-now();
        if (!Number.isSafeInteger(remaining) || remaining<=0) return reply.code(404).send({error:'NOT_FOUND'});
        reply.header('x-smfb-contact-remaining-ms',String(remaining));
      }
      return reply.code(result.status).send(result.data);
    });
  }
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/requirements',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      if(Object.keys(request.query).length)throw new CommandError('VALIDATION_ERROR');
      return withStoreOrigin(db,ctx,request.params.id,readOrderRequirements(db,ctx,request.params.id,now(),protectedContact));
    }));
  api.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/orders/:id/delivery-district-context', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      if (Object.keys(request.query).length) throw new CommandError('VALIDATION_ERROR');
      return readOrderDistrictContext(db, ctx, request.params.id);
    }));
  api.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/orders/:id/delivery-intervals', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      const { id } = request.params;
      const query = request.query;
      const keys = Object.keys(query);
      if (!isUuid(id) || keys.length !== 1 || keys[0] !== 'date' || typeof query.date !== 'string') throw new CommandError('VALIDATION_ERROR');
      return { intervals: listOrderDeliveryIntervals(db, ctx, id, query.date) };
    }));
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/pricing',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      if(Object.keys(request.query).length)throw new CommandError('VALIDATION_ERROR');
      const id=request.params.id,price=readOrderPricing(db,ctx,id),ready=readLiveReadyBouquets(db,ctx,id);
      const applied=price.data.pricing as Data|null;
      const releasedLineIds=releasedPriceLineIds(db,ctx,id,(applied?.items as Data[]|undefined)??[]);
      const items=ready.data.items;
      const enriched=items.length||releasedLineIds.length?{...price,data:{...price.data,
        readyBouquets:{items,releasedLineIds,paymentWaitMs:items.length?readyBouquetPaymentWait(db,ctx,id,now()):null,
          ...(request.headers['x-smfb-ready-bouquet-view']==='release-v1'?{returnableLineIds:returnableReadyLineIds(db,ctx,price.data.stage,items)}:{})}}}:price;
      const activeIds = [
        ...((applied?.items as {lineId:string}[]|undefined) ?? []).filter(item=>!releasedLineIds.includes(item.lineId)).map(item=>item.lineId),
        ...items.map(item=>item.lineId),
      ];
      const inboxReferences=orderInboxLineReferences(db,ctx,id,activeIds);
      const catalogPrices = applied && request.headers['x-smfb-catalog-price-view'] === 'v1'
        ? readOrderCatalogPrices(db, ctx, id, applied.appliedVersion as number) : [];
      const data = { ...enriched.data, ...(inboxReferences.length ? { inboxReferences } : {}),
        ...(catalogPrices.length ? { catalogPrices } : {}) };
      return withStoreOrigin(db, ctx, id, { ...enriched, data });
    }));
  api.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/orders/:id/catalog-variant-options', request =>
    withSessionAccess(db, request.session.sessionId, locationId, ctx => {
      requireManualPriceRight(db, ctx);
      const order = readOrder(db, ctx, request.params.id);
      const after = request.query.after ?? '';
      if (Object.keys(request.query).some(key => key !== 'after') || (after !== '' && !isUuid(after)) ||
          order.data.stage !== 'draft') throw new CommandError('VALIDATION_ERROR');
      return { version: order.version, ...listCatalogVariantOptions(db, ctx, after) };
    }));
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/pricing-policy',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      if(Object.keys(request.query).length)throw new CommandError('VALIDATION_ERROR');
      readOrder(db,ctx,request.params.id);
      return {policy:readOrderPricingPolicy(db,ctx)};
    }));
  api.post('/orders/commands', (request, reply) => {
    const type = request.body !== null && typeof request.body === 'object' && 'type' in request.body ? request.body.type : undefined;
    if (typeof type !== 'string' || !Object.hasOwn(definitions, type)) throw new CommandError('VALIDATION_ERROR');
    if ((type === recordOrderPayment.type || type === recordOrderRefund.type || type === releaseAssembledBouquet.type ||
        type === orderDistrictDecision.type || type === lateContact?.type || Object.hasOwn(confirmedEdits,type)) &&
        Object.keys(request.query as object).length) throw new CommandError('VALIDATION_ERROR');
    const body = request.body;
    const definition = type === catalogPricingApplication.type && record(body) &&
      record(body.payload) && Object.hasOwn(body.payload, 'variants') ? catalogPricingApplication : definitions[type]!;
    const result = executeSessionCommand(db, request.session.sessionId, locationId, body, definition,
      { correlationId: request.id, ...(diagnosticSink ? { diagnosticSink } : {}) });
    return reply.code(result.outcome === 'version_conflict' ? 409 : 200).send(result);
  });
}
