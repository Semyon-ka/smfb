import type {EditorCurrent,Calculation} from '../order-editor/client.js';
import type {ConfirmedGoodsPricing} from '../order-editor/confirmed-changes.js';
import './summary.css';

export const paymentLabels={prepayment:'Предоплата',partial:'Частичная предоплата',at_receipt:'При получении',after_handover:'После передачи'};
export function moneyLabel(minor:string|null):string{
 if(minor===null)return 'Уточняется';
 const amount=BigInt(minor);return `${(amount/100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g,' ')},${String(amount%100n).padStart(2,'0')} ₽`;
}
export function appliedDeliveryNeedsAddress(current:EditorCurrent):boolean{
 const recipient=current.recipient.recipient?.input,calculation=current.pricing?.calculation,tariff=calculation?.deliveryTariff;
 return current.order.data.stage==='draft'&&recipient?.fulfilment==='delivery'&&recipient.addressToConfirm&&
  calculation!==undefined&&calculation.snapshot.deliveryMinor!==null&&
  !(tariff&&'kind'in tariff&&tariff.kind==='not_required');
}
export function PriceSummary({calculation,deliveryMinor,goodsPricing,historicalPrice=false,deliveryNeedsAddress=false}:{calculation:Calculation;
 deliveryMinor?:string|undefined;goodsPricing?:ConfirmedGoodsPricing|undefined;historicalPrice?:boolean;deliveryNeedsAddress?:boolean}){
 const s=calculation.snapshot,delivery=deliveryNeedsAddress?null:calculation.deliveryTariff;
 const agreed=delivery&&'kind'in delivery&&delivery.kind==='agreed'?delivery:null;
 const changedDelivery=!deliveryNeedsAddress&&deliveryMinor!==undefined&&deliveryMinor!==s.deliveryMinor,changed=changedDelivery||!!goodsPricing;
 const effectiveDelivery=deliveryNeedsAddress?null:deliveryMinor??s.deliveryMinor;
 const effectiveGoods=goodsPricing??s;
 const knownTotal=changed||deliveryNeedsAddress?
  String(BigInt(effectiveGoods.goodsAfterDiscountMinor)+BigInt(s.postcardsMinor)+BigInt(effectiveDelivery??'0')):s.knownTotalMinor;
 const total=effectiveDelivery===null?null:knownTotal;
 return <>{deliveryNeedsAddress&&<p role="status">Адрес уточняется. Рассчитайте и подтвердите цену заново.</p>}
 <dl className="order-summary-facts">
  <dt>Позиции</dt><dd>{moneyLabel(effectiveGoods.goodsBeforeDiscountMinor)}</dd>
  {s.discountPercent>0&&<><dt>Скидка {s.discountPercent}%</dt><dd>−{moneyLabel(effectiveGoods.discountMinor)}</dd></>}
  <dt>Открытки</dt><dd>{moneyLabel(s.postcardsMinor)}</dd>
  {!changedDelivery&&agreed?.suggestedTariff&&<><dt>Тариф доставки · {agreed.suggestedTariff.label}</dt><dd>{moneyLabel(agreed.suggestedTariff.priceMinor)}</dd></>}
  <dt>{changedDelivery?'Доставка · согласовано':agreed?.exactTime?`Доставка к ${agreed.exactTime.timeFrom} · ${agreed.exactTime.date}`:
   agreed?'Доставка · согласовано':'Доставка'+(delivery&&'label'in delivery?' · '+delivery.label:'')}</dt>
  <dd>{delivery&&'kind'in delivery&&delivery.kind==='not_required'?'Не требуется · Самовывоз':moneyLabel(effectiveDelivery)}</dd>
  {changed&&<><dt>Зафиксированная цена при оформлении</dt><dd>{moneyLabel(s.totalMinor)}</dd></>}
  {(!changed||total===null)&&<><dt>Известная сумма</dt><dd>{moneyLabel(knownTotal)}</dd></>}
  <dt>{historicalPrice?'Итого при оформлении':'Итого'}</dt><dd className="order-summary-total">{moneyLabel(total)}</dd>
 </dl></>;
}
// Read actual persisted facts. Payment intent never becomes a paid/zero-debt assertion.
export function OrderSummary({current,deliveryMinor,goodsPricing,historicalPrice=false}:{current:EditorCurrent;
 deliveryMinor?:string|undefined;goodsPricing?:ConfirmedGoodsPricing|undefined;historicalPrice?:boolean}){
 const r=current.recipient.recipient,q=current.requirements.input,p=current.pricing;
 const tariff=p?.calculation.deliveryTariff;
 const hasExactQuote=tariff&&'kind'in tariff&&tariff.kind==='agreed'&&tariff.exactTime;
 const keptDelivery=r?.input.fulfilment==='delivery'&&tariff&&(!('kind'in tariff)||tariff.kind==='agreed');
 const phoneStatus=current.recipient.contactPolicy?.phoneStatus;
 const recipientPhone=r?.resolved.phone||(phoneStatus==='valid'||phoneStatus==='invalid'?'Сохранённый телефон скрыт':
  r?.input.contactViaCustomer?'Связь через заказчика':'Не указан');
 const priceMismatch=current.order.data.stage==='draft'&&current.requirements.completeness.pendingChecks.some(key=>
  key==='items.deliveryStatus'||key==='items.pickupDeliveryStatus');
 const deliveryNeedsAddress=appliedDeliveryNeedsAddress(current);
 return <section className="order-summary" aria-label="Итог заказа">
  <h3>{current.order.data.stage==='agreed'?'Оформление завершено':current.order.data.stage==='cancelled'?'Заказ отменён':'Сохранённые данные'}</h3>
  <dl className="order-summary-facts">
   <dt>Заказ</dt><dd>№{current.order.data.number}</dd>
   <dt>{current.order.data.stage==='draft'?'Заказчик':'Заказчик — текущая карточка'}</dt><dd>{current.order.data.customerId?(current.recipient.currentCustomer?.name||'Выбран'):'Не выбран'}</dd>
   <dt>Получатель</dt><dd>{r?.resolved.name||'Не указан'}</dd>
   <dt>Телефон получателя</dt><dd>{recipientPhone}</dd>
   <dt>Получение</dt><dd>{r?.input.fulfilment==='delivery'?'Доставка':r?.input.fulfilment==='pickup'?'Самовывоз':'Не выбрано'}</dd>
   {r?.input.fulfilment==='delivery'&&<><dt>Адрес</dt><dd>{r.input.addressToConfirm?'Уточняется':r.input.address||'Не указан'}</dd></>}
   <dt>Дата</dt><dd>{q?.date||'Не указана'}</dd>
   <dt>Время</dt><dd>{q?.timeMode==='asap'?'Как можно скорее':q?.timeFrom?`${q.timeMode==='around'?'Около ':''}${q.timeFrom}${q.timeTo?' — '+q.timeTo:''}`:'Не указано'}</dd>
   <dt>Условие оплаты</dt><dd>{q?.paymentCondition?paymentLabels[q.paymentCondition]:'Не выбрано'}</dd>
  </dl>
  {p?<><h3>Позиции</h3><ol className="order-summary-items">{p.items.map((item,index)=>{
   const line=p.calculation.snapshot.lines[index]!;
   const effective=goodsPricing?.lines.find(entry=>entry.lineId===line.lineId)??line;
   return <li key={item.lineId}><strong>{item.title||(item.kind==='bouquet'?'Букет':'Композиция')}</strong>
    <span>{item.description}</span><span>{line.quantity} × {moneyLabel(effective.unitPriceMinor)} = {moneyLabel(effective.goodsMinor)}</span>
    {line.postcard&&<span>Открытка: {line.postcard.withoutText?'Без текста':line.postcard.text}</span>}</li>;
  })}</ol>{(priceMismatch||deliveryNeedsAddress)&&<h3>Сохранённая цена</h3>}
  {priceMismatch&&!deliveryNeedsAddress&&<p role="status">{hasExactQuote?'Прежняя цена доставки к точному времени больше не действует.':
   keptDelivery?'Данные доставки изменились.':'Способ получения изменён. Эта цена относится к прежнему способу.'} Рассчитайте и подтвердите цену заново.</p>}
  <PriceSummary calculation={p.calculation} deliveryMinor={deliveryMinor} goodsPricing={goodsPricing} historicalPrice={historicalPrice}
   deliveryNeedsAddress={deliveryNeedsAddress}/></>:<p>Позиции и цена ещё не применены.</p>}

  {current.order.data.stage==='cancelled'&&<p>Причина: {cancelLabels[current.order.data.cancelReason??'']??'Не указана'}{current.order.data.cancelComment?' · '+current.order.data.cancelComment:''}</p>}
 </section>;
}
export const cancelLabels:Record<string,string>={price:'Не устроила цена',payment_not_received:'Оплата не поступила',cannot_fulfil:'Не можем выполнить',customer_changed_mind:'Клиент передумал',created_by_mistake:'Создан по ошибке',other:'Другая причина'};
