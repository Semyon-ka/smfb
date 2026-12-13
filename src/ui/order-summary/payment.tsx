import {useId,useState} from 'react';
import {Button,Select} from '../components/controls.js';
import {parseRubles} from '../settings/fields.js';
import type {OrderEditorSession,EditorState} from '../order-editor/session.js';
import {canUsePaymentMethod,paymentMethods} from '../order-editor/payment.js';
import type {OrderRefundView} from '../order-editor/payment.js';
import {moneyLabel} from './page.js';

type Props={session:OrderEditorSession['actions'];state:EditorState};
function RefundForm({session,view,editable}:{session:Props['session'];view:OrderRefundView;editable:boolean}){
 const lease=session.lease,id=useId();
 const [paymentId,setPaymentId]=useState(''),[amount,setAmount]=useState(''),[method,setMethod]=useState(''),[basis,setBasis]=useState('');
 const selected=view.payments.find(entry=>entry.paymentId===paymentId);
 const minor=parseRubles(amount);
 const disabled=!editable||!selected||minor===null||minor==='0'||BigInt(minor)>BigInt(view.refundableMinor)||
  BigInt(minor)>BigInt(selected.refundableMinor)||!canUsePaymentMethod(view,method)||!basis.trim();
 if(view.refundableMinor==='0')return <p role="status">{view.kind==='overpayment'?'Возврат по текущей цене недоступен.':'Возврат недоступен.'} <Button tone="quiet"
  disabled={!editable} onClick={()=>session.closeRefund(lease)}>Закрыть</Button></p>;
 return <form className="order-editor-confirm" aria-label="Запись возврата" onSubmit={event=>{
  event.preventDefault();
  if(disabled||session.lease!==lease)return;
  void session.recordRefund(view,{paymentId,amountMinor:minor,method,verificationBasis:basis},lease);
 }}>
  <p>Доступно к возврату: {moneyLabel(view.refundableMinor)}</p>
  <div className="order-editor-field"><label htmlFor={id+'-payment'}>Исходное поступление</label>
   <Select id={id+'-payment'} value={paymentId} disabled={!editable}
    options={[{value:'',label:'Выберите поступление'},...view.payments.map((entry,index)=>({
     value:entry.paymentId,label:`№${index+1} · ${paymentMethods[entry.method]} · доступно ${moneyLabel(entry.refundableMinor)}`,
    }))]} onChange={setPaymentId}/></div>
  <div className="order-editor-field"><label htmlFor={id+'-amount'}>Сумма возврата, ₽</label>
   <input id={id+'-amount'} value={amount} inputMode="decimal" maxLength={21} disabled={!editable} onChange={event=>setAmount(event.currentTarget.value)}/></div>
  <div className="order-editor-field"><label htmlFor={id+'-method'}>Способ возврата</label>
   <Select id={id+'-method'} value={method} disabled={!editable} options={[{value:'',label:'Не выбрано'},
    ...Object.entries(paymentMethods).filter(([value])=>canUsePaymentMethod(view,value)).map(([value,label])=>({value,label}))]} onChange={setMethod}/></div>
  <div className="order-editor-field"><label htmlFor={id+'-basis'}>Как проверили возврат</label>
   <textarea id={id+'-basis'} value={basis} rows={2} maxLength={1000} disabled={!editable} onChange={event=>setBasis(event.currentTarget.value)}/></div>
  <div className="order-editor-actions"><Button type="submit" disabled={disabled}>Подтвердить фактический возврат</Button>
   <Button tone="quiet" disabled={!editable} onClick={()=>session.closeRefund(lease)}>Отмена</Button></div>
 </form>;
}
export function OrderPayment({session,state}:Props){
 const id=useId();
 const lease=session.lease;
 const payment=state.payment,history=state.paymentHistory,refund=state.refund;
 const editable=!!lease&&state.phase==='editing';
 const moneyEditable=editable&&!!payment&&session.canUseMoney(payment);
 const cancelled=state.current?.order.data.stage==='cancelled';
 const refundKind=payment&&session.refundKind(payment);
 const refundEditable=refundKind==='cancellation'?editable:moneyEditable;
 const [open,show]=useState(false);
 const [goods,setGoods]=useState('');
 const [delivery,setDelivery]=useState('');
 const [method,setMethod]=useState('');
 const [basis,setBasis]=useState('');
 const [invalid,setInvalid]=useState(false);
 const goodsMinor=parseRubles(goods||'0');
 const deliveryMinor=parseRubles(delivery||'0');
 const total=goodsMinor!==null&&deliveryMinor!==null?BigInt(goodsMinor)+BigInt(deliveryMinor):null;
 const deliveryKnown=payment?.delivery.dueMinor!=null&&payment.delivery.dueMinor!=='0';
 const cancel=()=>{show(false);setGoods('');setDelivery('');setMethod('');setBasis('');setInvalid(false);};
 return <section className="order-summary" aria-label="Фактическая оплата">
  <h3>Фактическая оплата</h3>
  {payment&&<>
   <dl className="order-summary-facts">
    {cancelled?<><dt>Поступило</dt><dd>{moneyLabel(payment.receivedMinor)}</dd>
     <dt>Возвращено</dt><dd>{moneyLabel(payment.refundedMinor)}</dd>
     <dt>Остаток к возврату</dt><dd>{moneyLabel(payment.netMinor)}</dd></>:<>
    <dt>За товар поступило</dt><dd>{moneyLabel(payment.goods.allocatedMinor)}</dd>
    <dt>Остаток за товар</dt><dd>{moneyLabel(payment.goods.remainingMinor)}</dd>
    {payment.delivery.dueMinor===null?<><dt>Доставка</dt><dd>Уточняется</dd></>:
     payment.delivery.dueMinor!=='0'&&<><dt>За доставку поступило</dt><dd>{moneyLabel(payment.delivery.allocatedMinor)}</dd>
      <dt>Остаток за доставку</dt><dd>{moneyLabel(payment.delivery.remainingMinor)}</dd></>}
    <dt>Остаток по заказу</dt><dd>{payment.paid?'Оплачен':moneyLabel(payment.remainingMinor)}</dd>
    {payment.overpaidMinor&&payment.overpaidMinor!=='0'&&<><dt>Переплата</dt><dd>{moneyLabel(payment.overpaidMinor)}</dd></>}
    {payment.unallocatedMinor!=='0'&&<><dt>Поступило без распределения</dt><dd>{moneyLabel(payment.unallocatedMinor)}</dd></>}
    </>}
    {payment.lastFact&&!history&&<>
      <dt>{payment.lastFact.direction==='payment'?'Последнее поступление':'Последний возврат'}</dt>
      <dd>{moneyLabel(payment.lastFact.amountMinor)} · {paymentMethods[payment.lastFact.method]}</dd>
      <dt>Основание проверки</dt><dd>{payment.lastFact.verificationBasis}</dd>
    </>}
   </dl>
   {!open&&payment.lastFact&&!history&&<Button tone="quiet" disabled={!editable}
    onClick={()=>void session.loadPaymentHistory(lease)}>История оплаты</Button>}
   {history&&<>
    <h4>История оплаты</h4>
    <ol className="order-summary-items">{history.facts.map(fact=><li key={fact.version}>
     <strong>{fact.direction==='payment'?(fact.action==='correction'?'Исправление поступления':'Поступление'):(fact.action==='correction'?'Исправление возврата':'Возврат')} · {moneyLabel(fact.amountMinor)}</strong>
     <span>{paymentMethods[fact.method]} · {fact.verificationBasis}</span>
    </li>)}</ol>
    {history.hasMore&&<Button tone="quiet" disabled={!editable||open} onClick={()=>void session.loadPaymentHistory(lease,true)}>Следующие записи оплаты</Button>}
   </>}
   {!open&&!refund&&refundKind&&
    <Button tone="secondary" disabled={!refundEditable||state.refundStatus==='loading'} onClick={()=>void session.loadRefund(payment,lease)}>Записать возврат</Button>}
   {state.refundStatus==='unavailable'&&<p role="status">Не удалось сверить сумму возврата. Обновите оплату.</p>}
   {refund&&<RefundForm session={session} view={refund} editable={refundEditable}/>}
   {!open&&!refund&&payment.canRecord&&<Button disabled={!moneyEditable} onClick={()=>show(true)}>Записать оплату</Button>}
   {open&&!refund&&payment.canRecord&&<form className="order-editor-confirm" aria-label="Запись поступления" noValidate onSubmit={event=>{
     event.preventDefault();
     if(!moneyEditable||session.lease!==lease)return;
     if(goodsMinor===null||deliveryMinor===null||total===null||total===0n||total>9223372036854775807n||
      !canUsePaymentMethod(payment,method)||!basis.trim()){setInvalid(true);return;}
     setInvalid(false);void session.recordPayment(payment,{goodsMinor,deliveryMinor,method,verificationBasis:basis},lease);
   }}>
    <div className="order-editor-field"><label htmlFor={id+'-goods'}>За товар, ₽</label>
     <input id={id+'-goods'} value={goods} inputMode="decimal" maxLength={21} disabled={!editable} onChange={event=>setGoods(event.currentTarget.value)}/></div>
    {deliveryKnown&&<div className="order-editor-field"><label htmlFor={id+'-delivery'}>За доставку, ₽</label>
     <input id={id+'-delivery'} value={delivery} inputMode="decimal" maxLength={21} disabled={!editable} onChange={event=>setDelivery(event.currentTarget.value)}/></div>}
    <div className="order-editor-field"><label htmlFor={id+'-method'}>Способ оплаты</label>
     <Select id={id+'-method'} value={canUsePaymentMethod(payment,method)?method:''} disabled={!editable}
      options={[{value:'',label:'Не выбрано'},...Object.entries(paymentMethods)
       .filter(([value])=>canUsePaymentMethod(payment,value)).map(([value,label])=>({value,label}))]} onChange={setMethod}/></div>
    <div className="order-editor-field"><label htmlFor={id+'-basis'}>Как проверили поступление</label>
     <textarea id={id+'-basis'} value={basis} rows={2} maxLength={1000} disabled={!editable} onChange={event=>setBasis(event.currentTarget.value)}/></div>
    <p>Поступление: {moneyLabel(total===null?null:String(total))}</p>
    {invalid&&<p role="alert">Проверьте суммы, способ оплаты и основание.</p>}
    <div className="order-editor-actions"><Button type="submit" disabled={!moneyEditable}>Подтвердить поступление</Button>
     <Button tone="quiet" disabled={!editable} onClick={cancel}>Отмена</Button></div>
   </form>}
  </>}
  {!open&&!refund&&<Button tone="quiet" disabled={!editable} onClick={()=>void session.loadPayment(lease)}>
   {payment?'Обновить оплату':'Проверить оплату'}
  </Button>}
 </section>;
}
