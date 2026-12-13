import {staffPath} from '../shell/staff-api.js';
import {useEffect,useId,useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react';
import type {ReactNode} from 'react';
import {Modal} from '@gravity-ui/uikit';
import {Button,Select} from '../components/controls.js';
import type {OrderEditorSession,EditorSection,EditorState,ItemInput} from './session.js';
import {emptyOrderItem} from './item-input.js';
import {OrderSummary,PriceSummary,appliedDeliveryNeedsAddress,paymentLabels,cancelLabels,moneyLabel} from '../order-summary/page.js';
import {OrderPlacements} from '../order-summary/placements.js';
import {OrderPayment} from '../order-summary/payment.js';
import {textField} from '../../customers/schema.js';
import {validateRecipientBlock} from '../../orders/validation/recipient.js';
import {validateRequirementsInput} from '../../orders/validation/requirements.js';
import {OrderExecution} from './execution-panel.js';
import {ReadinessPanel} from './readiness-panel.js';
import {CourierExpensePanel} from './courier-expense-panel.js';
import {AssembledBouquetHolds} from './assembled-holds-panel.js';
import {ConfirmedChangesPanel} from './confirmed-changes-panel.js';
import {DistrictPanel} from './district-panel.js';
import {CustomerContactPanel} from './customer-contact-panel.js';
import './editor.css';

type CustomerChoice=Readonly<{id:string;firstName:string;lastName?:string;phones?:readonly string[]}>;
type Props={session:OrderEditorSession['actions'];customerArea?:ReactNode;chatArea?:ReactNode;selectedCustomer?:CustomerChoice|null};
const sections:readonly [EditorSection,string][]=[['customer','Заказчик'],['recipient','Получатель'],['items','Позиции'],['fulfilment','Получение'],['payment','Оплата'],['summary','Итог']];
function sectionForCheck(code:string){
 const [area]=code.split('.',1);
 const section=area==='requirements'?'customer':area==='order'?'summary':area;
 return sections.find(([id])=>id===section);
}
const yesNo=[{value:'false',label:'Нет'},{value:'true',label:'Да'}];
const messages:Record<string,string>={
 'customer.selection':'Выберите заказчика.','customer.name':'Укажите имя в карточке заказчика.','customer.contact':'Нужен доступный контакт заказчика.',
 'recipient.choice':'Укажите, кто получатель.','recipient.name':'Укажите имя получателя.','recipient.phone':'Укажите телефон в международном формате с «+».',
 'recipient.customerContact':'Нет доступного контакта заказчика.','fulfilment.mode':'Выберите доставку или самовывоз.',
 'fulfilment.address':'Укажите адрес или выберите «Уточнить позже».','fulfilment.addressFlag':'Уточнить адрес можно для доставки.',
 'requirements.channel':'Укажите канал обращения.','fulfilment.date':'Укажите дату в формате ГГГГ-ММ-ДД.','fulfilment.timeMode':'Выберите время получения.',
 'fulfilment.timeFrom':'Укажите время в формате ЧЧ:ММ.','fulfilment.timeTo':'Проверьте второе время.','fulfilment.timeValues':'Для «Как можно скорее» очистите оба поля времени.',
 'fulfilment.intervalOrder':'Конец интервала должен быть позже начала.','payment.condition':'Выберите условие оплаты.',
 'payment.exceptionConfirmation':'Подтвердите исключение из предоплаты.','items.appliedPrice':'Добавьте позиции, рассчитайте и примените цену.',
 'fulfilment.configuredInterval':'Проверка настроенного интервала пока недоступна.','fulfilment.exactTimePrice':'Подтвердите цену доставки к точному времени.',
 'payment.operationAuthorization':'Разрешение операции без предоплаты пока не проверено.','items.pickupDeliveryStatus':'Для самовывоза рассчитайте и подтвердите цену заново.',
 'items.deliveryStatus':'Рассчитайте и подтвердите цену заново.',
 'delivery-price':'Укажите согласованную сумму в рублях, не более двух знаков после запятой. Пустая сумма не равна нулю.',
 'order.stage':'Заказ уже не является черновиком.'};

function ReadyBouquetActions({session,state,editable}:{
 session:OrderEditorSession['actions'];state:EditorState;editable:boolean;
}){
 const [selected,setSelected]=useState<string|null>(null),[returning,setReturning]=useState<string|null>(null);
 const id=useId(),optionId=id+'-ready-bouquet',lease=session.lease,items=state.current?.readyBouquets?.items??[],options=state.readyOptions;
 const canReturn=session.canReserveBouquets&&state.phase==='editing'&&!state.discountProposal&&state.dirty.length===0&&
  state.current?.order.data.stage!=='agreed';
 const status=state.readyOptionsStatus,reservedList=useRef<HTMLUListElement>(null);
 const chosen=options?.options.find(item=>item.bouquetId===selected);
 useLayoutEffect(()=>{if(options?.options.length)document.getElementById(optionId)?.focus();},[optionId,options]);
 useLayoutEffect(()=>{if(state.lastAction==='order.bouquet.reserve')reservedList.current?.focus();},[state.lastAction]);
 const returnableLineIds=session.returnableReadyLineIds;
 const returnLine=items.find(item=>item.lineId===returning&&returnableLineIds.includes(item.lineId));
 useLayoutEffect(()=>{if(returning&&!returnLine)setReturning(null);},[returning,returnLine]);
 return <>
  {items.length>0&&<ul ref={reservedList} tabIndex={-1} aria-label="Зарезервированные букеты" className="order-editor-ready-list">
   {items.map(item=><li key={item.lineId}><span>{item.name} · В резерве</span>
    {canReturn&&returnableLineIds.includes(item.lineId)&&<Button tone="quiet" onClick={()=>setReturning(item.lineId)}>Вернуть на витрину</Button>}
   </li>)}
  </ul>}
  {editable&&session.canReserveBouquets&&<div className="order-editor-actions">
   <Button tone="secondary" disabled={status==='loading'} onClick={()=>void session.readyOptions(lease)}>Выбрать готовый букет</Button>
   {status==='loading'&&<p role="status">Загружаем букеты…</p>}
   {status==='unavailable'&&<p role="status">Не удалось загрузить букеты. Обновите заказ или попробуйте ещё раз.</p>}
   {options&&options.options.length===0&&<p role="status">Свободных готовых букетов нет.</p>}
  </div>}
  {editable&&options&&options.options.length>0&&<div className="order-editor-actions">
   <label htmlFor={optionId}>Готовый букет</label>
   <Select id={optionId} value={chosen?.bouquetId??''}
    options={[{value:'',label:'Выберите букет'},...options.options.map(item=>({
     value:item.bouquetId,label:item.name+' · '+moneyLabel(item.totalMinor),
    }))]} onChange={setSelected}/>
   <Button disabled={!chosen||status==='loading'} onClick={()=>{if(chosen)void session.reserveBouquet(chosen.bouquetId,lease);}}>Добавить в заказ</Button>
   {options.nextAfter&&<Button tone="quiet" disabled={status==='loading'} onClick={()=>void session.readyOptions(lease,true)}>Следующие букеты</Button>}
  </div>}
  <Modal open={!!returnLine&&canReturn} aria-labelledby={id+'-return-title'} contentClassName="order-editor-discount-modal"
   onOpenChange={open=>{if(!open)setReturning(null);}}>
   {returnLine&&<div className="order-editor-confirm" role="group" aria-label="Возврат на витрину">
    <h3 id={id+'-return-title'}>Вернуть «{returnLine.name}» на витрину?</h3>
    <p>Букет снова будет доступен для заказа.</p>
    <div className="order-editor-actions"><Button onClick={()=>{setReturning(null);void session.releaseBouquet(returnLine.lineId,lease);}}>Вернуть букет</Button>
     <Button tone="quiet" onClick={()=>setReturning(null)}>Оставить в резерве</Button></div>
   </div>}
  </Modal>
 </>;
}

// Intent: флорист заполняет один заказ в любом порядке. Focal: номер и явный finish.
// SMFB paper, quiet borders, Onest 14/16, 4/20 rhythm, existing Gravity 48px controls.
export function OrderEditorPage({session,customerArea,chatArea,selectedCustomer=null}:Props){
 const state=useSyncExternalStore(session.subscribe,()=>session.snapshot,()=>session.snapshot),prefix=useId(),lease=session.lease;
 const heading=useRef<HTMLHeadingElement>(null),focusAfterClose=useRef<typeof lease>(null);
 const focusAfterSection=useRef<{lease:typeof lease;section:EditorSection;field:string}|null>(null);
 useLayoutEffect(()=>{
  const target=focusAfterSection.current;
  focusAfterSection.current=null;
  if(!target||target.lease!==lease||target.section!==state.section)return;
  const control=document.getElementById(prefix+'-'+target.field);
  control?.focus();
  if(!control||document.activeElement!==control)document.getElementById(prefix+'-section-'+target.section)?.focus();
 },[lease,prefix,state]);
 useLayoutEffect(()=>{
  const focusLease=focusAfterClose.current;
  focusAfterClose.current=null;
  if(focusLease&&focusLease===lease&&state.phase==='closed')heading.current?.focus();
 },[lease,state.phase]);
 useEffect(()=>{
  const order=state.current;
  if(!order?.readyBouquets?.paymentWaitMs||!lease)return;
  const remaining=session.readyPaymentDelay(order,lease);
  if(remaining===null||state.phase!=='editing')return;
  const request=new AbortController();
  const refresh=()=>session.refreshReadyPayment(order,lease,request.signal);
  let timer=setTimeout(async()=>{
   if(!await refresh()&&!request.signal.aborted)timer=setTimeout(()=>void session.refreshReadyPayment(order,lease,request.signal,true),3000);
  },remaining);
  return()=>{clearTimeout(timer);request.abort();};
 },[session,lease,state.current,state.phase]);
 useEffect(()=>{
  if(lease&&state.section==='fulfilment'&&state.phase==='editing'&&state.current?.order.data.stage==='draft'&&state.input?.recipient.fulfilment==='delivery'&&state.input.requirements.timeMode==='interval')
   void session.loadDeliveryOptions(lease);
 },[session,lease,state.section,state.phase,state.current?.order.data.id,state.current?.order.data.stage,state.input?.recipient.fulfilment,state.input?.requirements.date,state.input?.requirements.timeMode]);
 useEffect(()=>{
  if(lease&&state.section==='summary'&&state.phase==='editing'&&state.current?.order.data.stage==='agreed'&&!state.confirmedChanges&&!state.confirmedChangesStatus)
   void session.loadConfirmedChanges(lease);
 },[session,lease,state.section,state.phase,state.current?.order.data.id,state.current?.order.data.stage,state.confirmedChanges,state.confirmedChangesStatus]);
 if(!lease||['inactive','disposed','denied'].includes(state.phase))return null;
 const live=()=>session.lease===lease,run=(work:()=>unknown)=>{if(live())void work();};
 const openSection=(section:EditorSection,field:string)=>run(()=>{
  focusAfterSection.current={lease,section,field};
  session.section(section,lease);
 });
 const current=state.current,savedInput=state.input,busy=['saving','loading'].includes(state.phase),unknown=state.phase==='unknown';
 const fields=current?.order.data.stage==='agreed'?state.confirmedChanges?.data.fields:null;
 const priceBasis=state.confirmedChanges?.data;
 const repricedDelivery=priceBasis?.priceBasisKind==='reprice'&&priceBasis.deliveryPriceRevision!==undefined?fields?.deliveryMinor??undefined:undefined;
 const goodsPricing=state.confirmedChanges?.data.goodsPricing;
 const repricedGoods=goodsPricing?.modified&&state.confirmedChanges?.data.priceBasisKind==='reprice'?goodsPricing:undefined;
 const originalDelivery=current?.pricing?.calculation.snapshot.deliveryMinor;
 const historicalPrice=current?.order.data.stage==='agreed'&&!!current.pricing&&(!state.confirmedChanges||
  repricedDelivery===undefined&&originalDelivery!=null&&
  (fields?.deliveryMinor!==originalDelivery||priceBasis?.deliveryPriceRevision!==undefined));
 const input=fields&&savedInput?{...savedInput,recipient:{...savedInput.recipient,name:fields.recipientName,address:fields.address,
  addressToConfirm:state.confirmedChanges!.data.addressToConfirm}}:savedInput;
 const recipient=current?.recipient.recipient;
 const displayCurrent=fields&&current&&recipient?{...current,recipient:{...current.recipient,recipient:{...recipient,
  input:{...recipient.input,name:fields.recipientName,address:fields.address,addressToConfirm:state.confirmedChanges!.data.addressToConfirm},
  resolved:{...recipient.resolved,name:fields.recipientName}}}}:current;
 const proposal=state.discountProposal;
 const draft=current?.order.data.stage==='draft',editable=!!draft&&session.canWrite&&!busy&&!unknown&&!proposal&&!['price','cancel'].includes(state.phase);
 const canChooseDiscount=!!draft&&session.canPrice&&!busy&&!unknown&&!proposal&&['editing','price'].includes(state.phase);
 const savedErrors=current?.requirements.completeness.errors.map(e=>e.code)??[],pending=current?.requirements.completeness.pendingChecks??[];
 const r=input?.recipient,q=input?.requirements,pickup=r?.fulfilment==='pickup';
 const intervals=q&&state.deliveryOptions?.date===q.date?state.deliveryOptions.rows:[];
 const selectedInterval=intervals.find(row=>row.timeFrom===q?.timeFrom&&row.timeTo===q?.timeTo);
 const contactPolicy=current?.recipient.contactPolicy,savedRecipient=current?.recipient.recipient?.input;
 const addressPending=r?.fulfilment==='delivery'&&(r.addressToConfirm||savedRecipient?.addressToConfirm);
 const sameRecipient=savedRecipient&&r&&savedRecipient.isCustomer===r.isCustomer&&savedRecipient.name===r.name;
 const contactVersion=contactPolicy?.recipientVersion??null;
 const protectedPhone=contactVersion!==null&&sameRecipient&&r?.phone===''&&!input?.removeRecipientPhone;
 const replaceCustomerPhone=r?.isCustomer===true&&sameRecipient&&contactPolicy?.phoneStatus==='missing';
 const canReveal=contactVersion!==null&&current?.order.data.stage!=='cancelled'&&session.canReadContact&&!state.dirty.includes('recipient')&&!busy&&!unknown;
 const resolved=r?.isCustomer===true?{name:fields?.recipientName??current?.recipient.currentCustomer?.name??'',phone:replaceCustomerPhone?r.phone:current?.recipient.currentCustomer?.phone??''}:r?{name:r.name,phone:r.phone}:{name:'',phone:''};
 const errors=draft?[...new Set([...(r?validateRecipientBlock(r,resolved,current?.recipient.customerUsable===true,protectedPhone?contactPolicy?.phoneStatus??undefined:undefined):[]),...(q?validateRequirementsInput(q):[]),
  ...(input?.items.flatMap((item,index)=>!textField(item.title,200,true)?['item-title-'+index]:[])??[]),
  ...(input?.items.flatMap((item,index)=>item.postcard==='text'&&!item.postcardText.trim()?['item-postcard-text-'+index]:[])??[]),
  ...(state.issue==='delivery_price'?['delivery-price']:[])])]:[];
 const attr=(key:string)=>({id:prefix+'-'+key,'aria-invalid':draft?errors.includes(key):undefined,'aria-describedby':errors.includes(key)?prefix+'-'+key+'-error':undefined});
 const field=(key:string,label:string,control:ReactNode,errorMessage?:string)=><div className="order-editor-field"><label htmlFor={prefix+'-'+key}>{label}</label>{control}
  {errors.includes(key)&&<span id={prefix+'-'+key+'-error'} className="order-editor-error">{errorMessage??messages[key]??(key.startsWith('item-postcard-text-')?'Введите текст открытки или отметьте «Без текста».':'Проверьте значение.')}</span>}</div>;
 const recipientChange=(patch:Partial<NonNullable<typeof r>>)=>{if(r)run(()=>session.editRecipient({...r,...patch},lease));};
 const requirementsChange=(patch:Partial<NonNullable<typeof q>>)=>{if(q)run(()=>session.editRequirements({...q,...patch},lease));};
 const saveRecipient=<Button disabled={!editable} onClick={()=>run(()=>session.saveRecipient(lease))}>Сохранить получателя и адрес</Button>;
 const saveRequirements=<Button disabled={!editable} onClick={()=>run(()=>session.saveRequirements(lease))}>Сохранить условия заказа</Button>;
 const itemChange=(index:number,patch:Partial<ItemInput>)=>{if(input)run(()=>session.editItems(input.items.map((item,i)=>i===index?{...item,...patch}:item),input.discount,input.delivery,lease));};
 const completeness=current?.requirements.completeness;
 const canFinish=editable&&state.dirty.length===0&&completeness?.canFinalize===true;
 const savedTerminal=current?.order.data.stage==='agreed'||current?.order.data.stage==='cancelled';
 const closeInToolbar=savedTerminal&&!!input&&state.phase==='editing'&&state.dirty.length===0&&!proposal;
 const contactReceiptUnavailable=state.issue==='customer_contact_receipt_unavailable';
 const canInspectUnknown=state.issue==='receipt_unavailable'||contactReceiptUnavailable;
 const phaseText=state.phase==='saving'?'Сохраняем…':state.phase==='loading'?'Загружаем…':unknown?'Результат неизвестен':
  current?.order.data.stage==='agreed'?'Оформлен':current?.order.data.stage==='cancelled'?'Отменён':
  state.dirty.length?'Есть несохранённые изменения':state.lastAction?'Сохранено':draft?'Черновик':'';
 return <div className="order-editor-workspace"><section className="order-editor" aria-label="Редактор заказа">
  <div className="order-editor-toolbar">
   <div><h2 ref={heading} tabIndex={-1}>{current?'Заказ №'+current.order.data.number:state.number?'Заказ №'+state.number:'Заказ'}</h2>{phaseText&&<p role="status" aria-busy={busy}>{phaseText}</p>}</div>
   {current?.readyBouquets?.paymentWaitMs===0&&<p role="status">Оплата не поступила в течение часа</p>}
   {current&&state.readyPaymentUnavailable&&<p role="status">Не удалось проверить оплату. Обновите сохранённые данные.</p>}
   <div className="order-editor-actions">
    {closeInToolbar&&<Button tone="quiet" onClick={()=>run(()=>{
     const fresh=session.snapshot;
     if(fresh.current!==current||fresh.phase!=='editing'||fresh.dirty.length||fresh.discountProposal)return;
     focusAfterClose.current=lease;
     session.close(lease);
     if(session.snapshot.phase!=='closed')focusAfterClose.current=null;
    })}>Закрыть заказ</Button>}
    {current&&current.order.data.stage!=='cancelled'&&session.canCancel&&<Button className="order-editor-danger" tone="secondary" disabled={busy||unknown||!!proposal} onClick={()=>run(()=>session.beginCancel(lease))}>Отменить заказ</Button>}
    {draft&&<Button disabled={!canFinish} onClick={()=>run(()=>session.finish(lease))}>Завершить оформление</Button>}
   </div>
  </div>
  {!current&&!['saving','loading','unknown','needs_reload','conflict','error'].includes(state.phase)&&<>
   <div className="order-editor-start">
    {session.canWrite&&<><Button onClick={()=>run(()=>session.create(null,lease))}>Новый пустой заказ</Button>
     {selectedCustomer&&<Button tone="secondary" onClick={()=>run(()=>session.create(selectedCustomer.id,lease))}>Новый заказ · {selectedCustomer.firstName}</Button>}</>}
    <Button tone="secondary" onClick={()=>run(()=>session.drafts(0,lease))}>Незавершённые заказы</Button>
   </div>
   <form className="order-editor-lookup" noValidate onSubmit={event=>{event.preventDefault();run(()=>session.open(state.number,lease));}}>
    <div className="order-editor-field"><label htmlFor={prefix+'-number'}>Номер заказа</label><input id={prefix+'-number'} inputMode="numeric" value={state.number} maxLength={16}
     onChange={event=>run(()=>session.number(event.currentTarget.value,lease))}/></div><Button type="submit">Открыть заказ</Button>
   </form>
   {state.drafts.length>0&&<ul className="order-editor-drafts">{state.drafts.map(order=><li key={order.data.id}><Button tone="quiet" onClick={()=>run(()=>session.open(String(order.data.number),lease))}>Заказ №{order.data.number}</Button></li>)}</ul>}
   {state.hasMore&&<Button tone="secondary" onClick={()=>run(()=>session.drafts(state.drafts.at(-1)!.data.number,lease))}>Следующие заказы</Button>}
   {state.drafts.length===0&&state.lastAction==='drafts'&&<p>Незавершённых заказов нет.</p>}
  </>}
  {unknown&&<div className="order-editor-notice" role="alert"><p>{canInspectUnknown?'Результат команды не подтверждён. Можно посмотреть сохранённые данные заказа.':'Команда могла сохраниться. Уточните результат перед новой записью.'}</p>
   <div className="order-editor-actions">{!contactReceiptUnavailable&&<Button onClick={()=>run(()=>session.retry(lease))}>Повторить ту же команду</Button>}
   {session.canCheckRecipientReceipt&&<Button tone="secondary" onClick={()=>run(()=>session.checkRecipientReceipt(lease))}>Проверить результат</Button>}
   {canInspectUnknown&&<Button tone="quiet" onClick={()=>run(()=>session.inspectCurrentAfterUnknown(lease))}>Посмотреть сохранённые данные</Button>}
   {contactReceiptUnavailable&&<Button tone="quiet" onClick={()=>run(()=>{
    focusAfterClose.current=lease;
    session.close(lease);
    if(session.snapshot.phase!=='closed')focusAfterClose.current=null;
   })}>Закрыть заказ</Button>}</div></div>}
  {['needs_reload','conflict','error'].includes(state.phase)&&<div className="order-editor-notice" role="alert">
   <p>{state.phase==='conflict'?(state.linePriceConflictDrafts?
    'Заказ изменён. Загрузите текущий заказ, чтобы восстановить '+(state.linePriceConflictDrafts.lines.length===1?'черновик цены.':'черновики цен.'):
    'Заказ изменён. Ваш ввод сохранён. Загрузите текущие данные перед новой записью.'):
    state.issue==='rejected'?'Сервер не принял команду. Проверьте актуальные данные.':'Не удалось подтвердить актуальные данные. Ваш ввод остаётся в этой вкладке.'}</p>
   <div className="order-editor-actions"><Button onClick={()=>run(()=>session.reload(lease))}>Загрузить текущий заказ</Button><Button tone="quiet" onClick={()=>run(()=>session.close(lease))}>Закрыть без сохранения</Button></div>
  </div>}
  {state.issue&&['number','validation','items'].includes(state.issue)&&<p className="order-editor-error" role="alert">{state.issue==='number'?'Введите полный серверный номер.':state.issue==='items'?'Заполните описание, количество и цену каждой позиции. Незавершённая сумма не равна нулю.':'Проверьте формат полей. Команда не отправлена.'}</p>}
  {state.issue==='catalog_price_rejected'&&<p className="order-editor-error" role="alert">Обновите размеры каталога и проверьте цену перед подтверждением.</p>}
  {state.issue==='calculation_stale'&&<p className="order-editor-error" role="alert">Заказ изменён. Рассчитайте цену заново.</p>}
  {state.issue==='recipient_unsaved'&&<p className="order-editor-error" role="alert">Перед расчётом сохраните получателя и способ получения.</p>}
  {state.issue==='requirements_unsaved'&&<p className="order-editor-error" role="alert">Перед расчётом сохраните дату и время доставки.</p>}
  {state.issue==='exact_delivery_price'&&<p className="order-editor-error" role="alert">{addressPending?'Уточните адрес для доставки к точному времени.':'Укажите согласованную цену доставки к точному времени.'}</p>}
  {state.issue==='pickup_recipient'&&<p className="order-editor-error" role="alert">{current?.recipient.errors.includes('recipient.phone')
   ?'Укажите телефон в разделе «Получатель», сохраните его и рассчитайте цену заново.'
   :'Проверьте и сохраните данные получателя для самовывоза, затем рассчитайте цену заново.'}</p>}
  {current&&input&&<>
   {!session.canWrite&&<p className="secondary">Только просмотр.</p>}
   <div className="order-editor-layout">
    <nav className="order-editor-sections" aria-label="Разделы заказа">{sections.map(([id,label])=>{
     const dirty=state.dirty.includes(id)||id==='fulfilment'&&state.dirty.includes('recipient')||state.dirty.includes('requirements')&&
      (id==='fulfilment'||id==='payment'||id==='customer'&&q?.channel!==(current.requirements.input?.channel??''));
     const incomplete=savedErrors.some(code=>sectionForCheck(code)?.[0]===id);
     const pendingCheck=pending.some(code=>sectionForCheck(code)?.[0]===id);
     return <Button key={id} id={prefix+'-section-'+id} tone="quiet" aria-current={state.section===id?'page':undefined} onClick={()=>run(()=>session.section(id,lease))}>
      <span>{label}</span>{id!=='summary'&&<small>{dirty?'Не сохранено':incomplete?'Не заполнено':pendingCheck?'Нужна проверка':'Заполнено'}</small>}</Button>;
    })}</nav>
    <div className="order-editor-content">
    {state.dirty.length>0&&<div className="order-editor-local"><p>{unknown?'Несохранённый ввод остаётся в этой вкладке.':'Показан ваш ввод. Итог и доступность оформления относятся к сохранённым данным.'}</p>
      <Button tone="quiet" disabled={busy||unknown} onClick={()=>run(()=>session.useCurrent(lease))}>Вернуть сохранённые данные</Button></div>}
     <section hidden={state.section!=='customer'} aria-label="Заказчик заказа">
      {!customerArea&&<h3>Заказчик</h3>}<p>{current.order.data.customerId?(current.recipient.currentCustomer?.name||'Выбранный заказчик'):'Не выбран'}</p>
      {customerArea}
      {selectedCustomer&&<div className="order-editor-actions"><p>Выбран: {selectedCustomer.firstName} {selectedCustomer.lastName??''}</p>
       <Button disabled={!editable||selectedCustomer.id===current.order.data.customerId} onClick={()=>run(()=>session.saveCustomer(selectedCustomer.id,lease))}>Сохранить заказчика в заказе</Button></div>}
      {current.order.data.customerId&&<Button tone="quiet" disabled={!editable} onClick={()=>run(()=>session.saveCustomer(null,lease))}>Убрать заказчика из заказа</Button>}
      {state.section==='customer'&&state.phase==='editing'&&current.order.data.stage==='agreed'&&current.order.data.customerId&&session.canUseCustomerContact&&
       <CustomerContactPanel key={current.order.data.id+':'+current.order.version} session={session}/>}
      {state.section==='customer'&&state.phase==='editing'&&current.order.data.customerId&&session.canUseBuyerPhone&&
       (draft||current.order.data.stage==='agreed'&&session.canReadContact)&&
       <CustomerContactPanel key={'buyer:'+current.order.data.id+':'+current.order.version} session={session} mode={draft?'draft':'saved'}/>}
      {field('requirements.channel','Канал обращения',<input {...attr('requirements.channel')} value={q!.channel} maxLength={120} disabled={!editable} onChange={event=>requirementsChange({channel:event.currentTarget.value})}/>)}
      {saveRequirements}
     </section>
     <section hidden={state.section!=='recipient'} aria-label="Получатель заказа"><h3>Получатель</h3>
      {field('recipient.choice','Кто получатель',<Select {...attr('recipient.choice')} value={r!.isCustomer===null?'':String(r!.isCustomer)} disabled={!editable} invalid={errors.includes('recipient.choice')}
       options={[{value:'',label:'Не выбрано'},{value:'true',label:'Заказчик',disabled:!current.recipient.currentCustomer},{value:'false',label:'Другой человек'}]}
       onChange={value=>recipientChange({isCustomer:value===''?null:value==='true'})}/>)}
      <div className="order-editor-grid">
       {field('recipient.name',r!.isCustomer===true?'Имя · из карточки заказчика':'Имя получателя',<input {...attr('recipient.name')} value={resolved.name} readOnly={r!.isCustomer===true} disabled={!editable} maxLength={240} autoComplete="off" onChange={event=>recipientChange({name:event.currentTarget.value})}/>)}
       {field('recipient.phone',r!.isCustomer===true&&!contactPolicy?'Телефон · из карточки заказчика':'Телефон получателя',<input {...attr('recipient.phone')} value={resolved.phone} type="tel" inputMode="tel" readOnly={r!.isCustomer===true&&!replaceCustomerPhone} disabled={!editable} maxLength={48} autoComplete="off" placeholder={protectedPhone&&contactPolicy?.phoneStatus!=='missing'?'Сохранённый телефон скрыт':undefined} onChange={event=>recipientChange({phone:event.currentTarget.value})}/>)}
      </div>
      {canReveal&&<div className="order-editor-actions">
       {state.contact?.state==='visible'?<><output aria-label="Сохранённый телефон">{state.contact.phone}</output><Button tone="secondary" onClick={()=>run(()=>session.hideContact(lease))}>Скрыть телефон</Button></>:
        <Button tone="secondary" disabled={state.contact?.state==='loading'} onClick={()=>run(()=>session.revealContact(lease))}>{state.contact?.state==='loading'?'Загружаем телефон…':'Показать телефон'}</Button>}
       {state.contact?.state==='denied'&&<p role="status">Доступ к телефону закрыт.</p>}
       {state.contact?.state==='unavailable'&&<p role="status">Телефон недоступен. Обновите данные заказа.</p>}
      </div>}
      {editable&&contactVersion!==null&&sameRecipient&&r!.isCustomer===false&&r!.phone===''&&contactPolicy?.phoneStatus!=='missing'&&
       <div className="order-editor-actions"><Button tone="quiet" onClick={()=>run(()=>session.removeRecipientPhone(!input?.removeRecipientPhone,lease))}>
        {input?.removeRecipientPhone?'Отменить удаление телефона':'Удалить сохранённый телефон'}
       </Button>{input?.removeRecipientPhone&&<p role="status">Телефон будет удалён при сохранении.</p>}</div>}
      {field('recipient.customerContact','Связь через заказчика',<Select {...attr('recipient.customerContact')} invalid={errors.includes('recipient.customerContact')} value={String(r!.contactViaCustomer)} options={yesNo} disabled={!editable} onChange={value=>recipientChange({contactViaCustomer:value==='true'})}/>)}
      {saveRecipient}
     </section>
     <section hidden={state.section!=='fulfilment'} aria-label="Получение заказа"><h3>Получение</h3>
      {field('fulfilment.mode','Способ получения',<Select {...attr('fulfilment.mode')} value={r!.fulfilment??''} disabled={!editable} invalid={errors.includes('fulfilment.mode')}
       options={[{value:'',label:'Не выбрано'},{value:'delivery',label:'Доставка'},{value:'pickup',label:'Самовывоз'}]}
       onChange={value=>recipientChange(value==='pickup'?{fulfilment:'pickup',addressToConfirm:false}:{fulfilment:value==='delivery'?'delivery':null})}/>)}
      {field('fulfilment.address','Адрес доставки',<input {...attr('fulfilment.address')} value={r!.address} maxLength={1000} disabled={!editable||pickup} onChange={event=>recipientChange({address:event.currentTarget.value})}/>)}
      {field('fulfilment.addressFlag','Уточнить адрес позже',<Select {...attr('fulfilment.addressFlag')} invalid={errors.includes('fulfilment.addressFlag')} value={String(r!.addressToConfirm)}
       options={pickup?yesNo.map(option=>({...option,disabled:option.value==='true'})):yesNo}
       disabled={!editable||pickup&&!r!.addressToConfirm}
       onChange={value=>recipientChange({addressToConfirm:!pickup&&value==='true'})}/>)}
      {saveRecipient}
      {draft&&<DistrictPanel session={session} state={state} canEdit={editable}/>}
      <div className="order-editor-grid">
       {field('fulfilment.date','Дата · ГГГГ-ММ-ДД',<input {...attr('fulfilment.date')} value={q!.date} maxLength={32} disabled={!editable} onChange={event=>requirementsChange({date:event.currentTarget.value})}/>)}
       {field('fulfilment.timeMode','Время получения',<Select {...attr('fulfilment.timeMode')} value={q!.timeMode??''} disabled={!editable} invalid={errors.includes('fulfilment.timeMode')}
        options={[{value:'',label:'Не выбрано'},{value:'asap',label:'Как можно скорее'},{value:'around',label:'Около указанного времени'},{value:'interval',label:'Интервал'},{value:'exact',label:'Точное время'}]}
        onChange={value=>requirementsChange({timeMode:['asap','around','interval','exact'].includes(value)?value as NonNullable<typeof q>['timeMode']:null})}/>)}
       {draft&&r!.fulfilment==='delivery'&&q!.timeMode==='interval'?<>
        {field('fulfilment.timeFrom','Интервал доставки',<Select {...attr('fulfilment.timeFrom')} value={selectedInterval?selectedInterval.timeFrom+'/'+selectedInterval.timeTo:''}
         disabled={!editable||state.deliveryOptionsStatus==='loading'||intervals.length===0}
         options={[{value:'',label:'Выберите интервал'},...intervals.map(row=>({
          value:row.timeFrom+'/'+row.timeTo,
          label:`${row.timeFrom}–${row.timeTo}${row.warning?' · Высокая загрузка':''}`
         }))]}
         onChange={value=>{const row=intervals.find(item=>item.timeFrom+'/'+item.timeTo===value);if(row)requirementsChange({timeFrom:row.timeFrom,timeTo:row.timeTo});}}/>)}
        {state.deliveryOptionsStatus==='loading'&&<p role="status">Загружаем интервалы…</p>}
        {state.deliveryOptionsStatus==='unavailable'&&<p role="status">Не удалось загрузить интервалы.</p>}
        <Button tone="quiet" aria-disabled={state.deliveryOptionsStatus==='loading'} onClick={()=>{if(state.deliveryOptionsStatus!=='loading')run(()=>session.loadDeliveryOptions(lease));}}>Обновить интервалы</Button>
        {state.deliveryOptions&&intervals.length===0&&<p role="status">На эту дату нет интервалов.</p>}
        {!selectedInterval&&q!.timeFrom&&q!.timeTo&&<p role="status">Текущий интервал {q!.timeFrom}–{q!.timeTo}. Выберите доступный интервал.</p>}
        {selectedInterval?.warning&&<p role="status">Высокая загрузка интервала. Его можно выбрать.</p>}
       </>:<>
        {field('fulfilment.timeFrom','Время · ЧЧ:ММ',<input {...attr('fulfilment.timeFrom')} value={q!.timeFrom} maxLength={32} disabled={!editable} onChange={event=>requirementsChange({timeFrom:event.currentTarget.value})}/>)}
        {field('fulfilment.timeTo','Конец интервала · ЧЧ:ММ',<input {...attr('fulfilment.timeTo')} value={q!.timeTo} maxLength={32} disabled={!editable} onChange={event=>requirementsChange({timeTo:event.currentTarget.value})}/>)}
       </>}
      </div>
      <label className="order-editor-checkbox" htmlFor={prefix+'-photo-report'}><input id={prefix+'-photo-report'} type="checkbox"
       checked={q!.photoReportRequested===true} disabled={!editable}
       onChange={event=>requirementsChange({photoReportRequested:event.currentTarget.checked})}/>Нужен фотоотчёт</label>
      {saveRequirements}
     </section>
     <section hidden={state.section!=='payment'} aria-label="Условия оплаты"><h3>Оплата</h3>
      {field('payment.condition','Условие оплаты',<Select {...attr('payment.condition')} value={q!.paymentCondition??''} disabled={!editable} invalid={errors.includes('payment.condition')}
       options={[{value:'',label:'Не выбрано'},...Object.entries(paymentLabels).map(([value,label])=>({value,label}))]}
       onChange={value=>requirementsChange({paymentCondition:Object.hasOwn(paymentLabels,value)?value as keyof typeof paymentLabels:null})}/>)}
      {field('payment.exceptionConfirmation','Исключение из предоплаты подтверждено',<Select {...attr('payment.exceptionConfirmation')} invalid={errors.includes('payment.exceptionConfirmation')} value={String(q!.paymentExceptionConfirmed)} options={yesNo} disabled={!editable} onChange={value=>requirementsChange({paymentExceptionConfirmed:value==='true'})}/>)}
      {saveRequirements}<p className="secondary">Условие оплаты не подтверждает поступление денег.</p>
     </section>
     <section hidden={state.section!=='items'} aria-label="Позиции и цена"><h3>Позиции</h3>
      {state.section==='items'&&(session.canReserveBouquets||current.readyBouquets?.items.length)?
       <ReadyBouquetActions key={current.order.data.id+':'+current.order.version} session={session} state={state} editable={editable}/>:null}
      {state.section==='items'&&session.canReadLocations&&current.order.data.stage==='cancelled'&&
       <AssembledBouquetHolds key={current.order.data.id} session={session} state={state}/>}
      {!draft?<OrderSummary current={current} deliveryMinor={repricedDelivery} goodsPricing={repricedGoods} historicalPrice={historicalPrice}/>:<>
       {current.pricing&&<details><summary>Сохранённая цена</summary>
        <PriceSummary calculation={current.pricing.calculation} deliveryNeedsAddress={appliedDeliveryNeedsAddress(current)}/></details>}
       {!session.canPrice&&<p>Нет права задавать ручную цену.</p>}
       {session.canUseCatalog&&input.items.some(item=>!current.readyBouquets?.items.some(row=>row.lineId===item.lineId))&&
        <div className="order-editor-actions">
         <Button tone="secondary" disabled={!editable||state.catalogOptionsStatus==='loading'} onClick={()=>run(()=>session.loadCatalogOptions(lease))}>
          {state.catalogOptions?'Обновить размеры каталога':'Загрузить размеры каталога'}</Button>
         {state.catalogOptions?.nextAfter&&<Button tone="quiet" disabled={!editable||state.catalogOptionsStatus==='loading'}
          onClick={()=>run(()=>session.loadCatalogOptions(lease,true))}>Следующие размеры</Button>}
         {state.catalogOptionsStatus==='loading'&&<p role="status">Загружаем размеры.</p>}
         {state.catalogOptionsStatus==='unavailable'&&<p role="status">Размеры каталога недоступны.</p>}
         {state.catalogOptionsStatus===null&&state.catalogOptions?.options.length===0&&<p role="status">Нет активных размеров.</p>}
        </div>}
       {input.items.map((item,index)=>{
        const ready=current.readyBouquets?.items.some(row=>row.lineId===item.lineId)===true;
        const reference=current.inboxReferences?.find(row=>row.lineId===item.lineId);
        const selected=item.catalog?item.catalog.variantId+':'+item.catalog.priceVersion:'';
        const options=(state.catalogOptions?.options??[]).map(row=>({value:row.variantId+':'+row.priceVersion,
         label:row.title+' · '+row.sizeLabel+' · '+moneyLabel(row.unitPriceMinor)}));
        if(item.catalog&&!options.some(option=>option.value===selected))options.unshift({
         value:selected,label:item.catalog.sizeLabel+' · '+moneyLabel(item.catalog.unitPriceMinor)});
        return <div key={item.lineId}>
        <fieldset className="order-editor-item" disabled={!editable||!session.canPrice}><legend>Позиция {index+1}</legend>
        {reference?.photoId&&<a href={staffPath('/media/'+reference.photoId+'/content/order-line-inbox-photo/'+reference.photoId)}
          target="_blank" rel="noreferrer">Фото из чата</a>}
        <div className="order-editor-grid">
         {!ready&&options.length>0&&field('item-catalog-'+index,'Размер из каталога',<Select id={prefix+'-item-catalog-'+index}
          value={selected} disabled={!editable||!session.canPrice||state.catalogOptionsStatus==='loading'}
          options={[{value:'',label:'Ручная цена'},...options]}
          onChange={value=>run(()=>session.selectCatalogVariant(item.lineId,value,lease))}/>)}
         {field('item-kind-'+index,'Тип',<Select id={prefix+'-item-kind-'+index} value={item.kind} disabled={!editable||!session.canPrice||ready} options={[{value:'bouquet',label:'Букет'},{value:'composition',label:'Композиция'}]} onChange={value=>itemChange(index,{kind:value==='composition'?'composition':'bouquet'})}/>)}
         {field('item-title-'+index,'Название',<input {...attr('item-title-'+index)} value={item.title} maxLength={200} onChange={event=>itemChange(index,{title:event.currentTarget.value})}/>,
          'Уберите пробелы по краям названия и непечатаемые символы.')}
         {field('item-quantity-'+index,'Количество',<input id={prefix+'-item-quantity-'+index} inputMode="numeric" value={item.quantity} maxLength={19} readOnly={ready} onChange={event=>itemChange(index,{quantity:event.currentTarget.value})}/>)}
         {field('item-price-'+index,'Цена за единицу · ₽',<input id={prefix+'-item-price-'+index} inputMode="decimal" value={item.price} maxLength={32} readOnly={!!item.catalog} onChange={event=>itemChange(index,{price:event.currentTarget.value})}/>)}
        </div>
        {field('item-description-'+index,ready?'Описание':item.kind==='composition'?'Цветы и материалы':'Что продаём',<textarea id={prefix+'-item-description-'+index} value={item.description} maxLength={4000} rows={3} aria-describedby={!ready&&item.kind==='composition'?prefix+'-item-description-hint-'+index:undefined} placeholder={!ready&&item.kind==='bouquet'?'Например: готовый букет или одна роза':undefined} onChange={event=>itemChange(index,{description:event.currentTarget.value})}/>)}
        {!ready&&item.kind==='composition'&&<p id={prefix+'-item-description-hint-'+index} className="secondary">Перечислите цветы и материалы, например: 3 розы, 2 эустомы.</p>}
        {field('item-postcard-'+index,'Открытка',<Select id={prefix+'-item-postcard-'+index} value={item.postcard==='none'?'none':'text'} disabled={!editable||!session.canPrice} options={[{value:'none',label:'Без открытки'},{value:'text',label:'Добавить открытку'}]} onChange={value=>itemChange(index,{postcard:value==='none'?'none':item.postcard==='none'?'text':item.postcard})}/>)}
        {item.postcard!=='none'&&<>
         {field('item-postcard-text-'+index,'Текст открытки',<textarea {...attr('item-postcard-text-'+index)} value={item.postcardText} disabled={!editable||!session.canPrice||item.postcard==='without_text'} rows={3} maxLength={4000} onChange={event=>itemChange(index,{postcardText:event.currentTarget.value})}/>)}
         <label className="order-editor-checkbox" htmlFor={prefix+'-item-without-text-'+index}><input id={prefix+'-item-without-text-'+index} type="checkbox" checked={item.postcard==='without_text'} disabled={!editable||!session.canPrice}
          onChange={event=>itemChange(index,{postcard:event.currentTarget.checked?'without_text':'text'})}/>Без текста</label>
        </>}
        {!ready&&!reference?.draft&&<Button tone="quiet" onClick={()=>run(()=>session.editItems(input.items.filter((_,i)=>i!==index),input.discount,input.delivery,lease))}>Убрать позицию {index+1}</Button>}
       </fieldset>
       {reference?.draft&&<Button tone="quiet" disabled={!editable}
        onClick={()=>run(()=>session.discardReferenceLine(item.lineId,lease))}>Убрать позицию {index+1}</Button>}
       </div>;})}
       <div className="order-editor-actions"><Button tone="secondary" disabled={!editable||!session.canPrice} onClick={()=>run(()=>session.editItems([...input.items,emptyOrderItem()],input.discount,input.delivery,lease))}>Добавить позицию</Button>
        <Button tone="quiet" disabled={!editable||!session.canPrice} onClick={()=>run(()=>session.loadPolicy(lease))}>Загрузить тарифы и скидки</Button></div>
       {state.lastAction==='policy_unconfigured'&&<p role="status">Тарифы и скидки точки не настроены.</p>}
       {state.policy&&<div className="order-editor-grid">
        {field('discount','Скидка',<Select id={prefix+'-discount'} value={input.discount} disabled={!canChooseDiscount} options={[{value:'',label:'Без скидки'},...state.policy.enabledDiscountPercentages.map(p=>({value:String(p),label:p+'%'}))]} onChange={value=>run(()=>session.proposeDiscount(value,lease))}/>)}
        {pickup?<p>Самовывоз: доставка не требуется.</p>:!addressPending&&field('delivery','Тариф доставки',<Select id={prefix+'-delivery'} value={input.delivery} disabled={!editable||!session.canPrice} options={[{value:'',label:'Уточняется'},...state.policy.deliveryTariffs.map(t=>({value:t.code,label:t.label+' · базовый тариф '+moneyLabel(t.priceMinor)}))]} onChange={value=>run(()=>session.editItems(input.items,input.discount,value,lease))}/>)}
       </div>}
       {addressPending&&<div className="order-editor-actions">
        <p>Стоимость доставки уточняется.</p>
        <Button tone="quiet" disabled={!editable} onClick={()=>openSection('fulfilment','fulfilment.address')}>Уточнить адрес</Button>
       </div>}
       {!pickup&&!addressPending&&<>
        <label className="order-editor-checkbox" htmlFor={prefix+'-delivery-agreed'}><input id={prefix+'-delivery-agreed'} type="checkbox"
         checked={input.deliveryPrice!=null} disabled={!editable||!session.canPrice}
         onChange={event=>run(()=>session.editDeliveryPrice(event.currentTarget.checked?'':null,lease))}/>
         {q!.timeMode==='exact'?'Указать цену доставки к точному времени':'Указать согласованную стоимость доставки'}</label>
        {input.deliveryPrice!=null&&field('delivery-price',q!.timeMode==='exact'?'Доставка к точному времени · ₽':'Согласованная доставка · ₽',<input {...attr('delivery-price')} inputMode="decimal" maxLength={32}
         value={input.deliveryPrice} disabled={!editable||!session.canPrice} onChange={event=>run(()=>session.editDeliveryPrice(event.currentTarget.value,lease))}/>)}
       </>}
       <Button disabled={!editable||!session.canPrice||input.items.length===0} onClick={()=>run(()=>session.calculate(lease))}>Рассчитать цену</Button>
       {state.issue==='item_title'&&<p className="order-editor-error" role="alert">Проверьте название отмеченных позиций.</p>}
      </>}
     </section>
     <section hidden={state.section!=='summary'} aria-label="Сводка сохранённого заказа">
      {current.order.data.stage==='agreed'&&state.confirmedChangesStatus==='loading'&&<p role="status">Проверяем изменения заказа…</p>}
      {current.order.data.stage==='agreed'&&state.confirmedChangesStatus==='unavailable'&&<div className="order-editor-notice" role="alert">
       <p>Не удалось проверить изменения. Данные заказа могли измениться.</p>
       <Button tone="quiet" disabled={busy||unknown} onClick={()=>run(()=>session.loadConfirmedChanges(lease))}>Повторить проверку изменений</Button></div>}
      {repricedDelivery===undefined&&!draft&&fields?.deliveryMinor!=null&&current.pricing?.calculation.snapshot.deliveryMinor===null&&
       <p role="status">Ниже сохранена цена при оформлении. Согласованная доставка указана в изменениях заказа.</p>}
      <OrderSummary current={displayCurrent!} deliveryMinor={repricedDelivery} goodsPricing={repricedGoods} historicalPrice={historicalPrice}/>
      {current.order.data.stage==='agreed'&&state.section==='summary'&&<ConfirmedChangesPanel key={'changes:'+current.order.data.id} session={session} state={state}/>}
      {!draft&&current.pricing&&state.section==='summary'&&
       <OrderPayment key={'payment:'+current.order.data.id+':'+(state.payment?.ledgerVersion??'unloaded')} session={session} state={state}/>}
      {!draft&&state.section==='summary'&&
       <OrderExecution key={'execution:'+current.order.data.id+':'+(state.execution?.version??'unloaded')} session={session} state={state}/>}
      {state.issue==='readiness_stale'&&state.section==='summary'&&<p role="alert">Готовность изменилась. Проверьте текущие данные перед подтверждением.</p>}
      {session.canReadLocations&&current.order.data.stage==='agreed'&&state.section==='summary'&&state.phase==='editing'&&(state.readiness ?
       <ReadinessPanel key={'readiness:'+current.order.data.id+':'+state.readiness.version+':'+state.readiness.data.basisToken+':'+state.readiness.data.canConfirm+':'+state.readiness.data.canReopen}
        view={state.readiness} names={Object.fromEntries((current.pricing?.items??[]).map(item=>[item.lineId,item.title||item.description]))} locked={!lease} allowed={session.canExecute}
        confirm={(view,photo)=>run(()=>session.confirmReadiness(view,photo,lease))} reopen={(view,reason)=>run(()=>session.reopenReadiness(view,reason,lease))}/> :
       <Button tone="secondary" disabled={!lease} onClick={()=>run(()=>session.loadReadiness(lease))}>Показать готовность заказа</Button>)}
      {!draft&&state.section==='summary'&&(session.canReadCourierExpense||session.canWriteCourierExpense)&&
       <CourierExpensePanel key={'courierExpense:'+current.order.data.id+':'+(state.courierExpense?.version??'unloaded')} session={session} state={state}/>}
      {!draft&&state.section==='summary'&&session.canReadLocations&&<OrderPlacements current={current} placement={state.orderLocations} enabled={!!lease&&state.phase==='editing'}
       onLoad={next=>run(()=>session.loadLocations(current,lease,next))}/>}
     </section>
     {state.phase==='price'&&state.calculation&&<div className="order-editor-confirm" role="region" aria-label="Подтверждение цены"><h3>Серверный расчёт</h3><PriceSummary calculation={state.calculation}/>
      <div className="order-editor-actions"><Button disabled={!!proposal} onClick={()=>run(()=>session.applyPrice(lease))}>Подтвердить и применить цену</Button><Button tone="quiet" disabled={!!proposal} onClick={()=>run(()=>session.back(lease))}>Вернуться к позициям</Button></div></div>}
     {state.phase==='cancel'&&<div className="order-editor-confirm" role="region" aria-label="Подтверждение отмены"><h3>Отменить заказ №{current.order.data.number}?</h3>
      <p>Отмена не возвращает деньги и не изменяет склад.</p>
      {field('cancel-reason','Причина отмены',<Select id={prefix+'-cancel-reason'} value={state.cancelReason} options={[{value:'',label:'Выберите причину'},...Object.entries(cancelLabels).map(([value,label])=>({value,label}))]}
       onChange={value=>run(()=>session.cancelInput(value,state.cancelComment,lease))}/>)}
      {field('cancel-comment','Комментарий',<textarea id={prefix+'-cancel-comment'} value={state.cancelComment} maxLength={900} rows={3} onChange={event=>run(()=>session.cancelInput(state.cancelReason,event.currentTarget.value,lease))}/>)}
      {state.issue==='cancel'&&<p className="order-editor-error" role="alert">Выберите причину. Для «Другая причина» нужен комментарий.</p>}
      <div className="order-editor-actions"><Button className="order-editor-danger" tone="secondary" onClick={()=>run(()=>session.confirmCancel(lease))}>Подтвердить отмену заказа</Button><Button tone="quiet" onClick={()=>run(()=>session.back(lease))}>Продолжить заполнение</Button></div>
     </div>}
    </div>
   </div>
   {draft&&(savedErrors.length>0||pending.length>0)&&<details className="order-editor-readiness"><summary>Что нужно для оформления · {savedErrors.length+pending.length}</summary><ul>{[...savedErrors,...pending].map(key=>{
    const target=sectionForCheck(key);
    const reason=key==='fulfilment.exactTimePrice'&&r?.fulfilment==='pickup'?'Точное время самовывоза пока недоступно.':
     messages[key]??'Нужна дополнительная проверка заказа.';
    return <li key={key}>{target?<div className="order-editor-actions"><Button tone="quiet" aria-label={reason+' Перейти в раздел «'+target[1]+'».'}
     onClick={()=>openSection(target[0],key)}>{reason}</Button></div>:reason}</li>;
   })}</ul></details>}
   <div className="order-editor-actions order-editor-bottom">
    {session.canWrite&&current.order.data.customerId&&savedTerminal&&
     <Button tone="secondary" disabled={busy||unknown||!!proposal||state.phase!=='editing'} onClick={()=>run(()=>session.createForCustomer(current,lease))}>Новый заказ для этого клиента</Button>}
    <Button tone="quiet" disabled={busy||unknown||!!proposal} onClick={()=>run(()=>session.reload(lease))}>Обновить сохранённые данные</Button>
    {!closeInToolbar&&<Button tone="quiet" disabled={busy||unknown||!!proposal} onClick={()=>run(()=>session.close(lease))}>{state.dirty.length?'Закрыть без сохранения':'Закрыть заказ'}</Button>}</div>
  </>}
  <Modal open={!!proposal} aria-labelledby={prefix+'-discount-title'} contentClassName="order-editor-discount-modal" contentOverflow="auto"
   onOpenChange={open=>{if(!open&&proposal)run(()=>session.cancelDiscount(proposal,lease));}}>
   {proposal&&<><h3 id={prefix+'-discount-title'}>{proposal.value?'Скидка '+proposal.value+'%':'Без скидки'}</h3>
    <div className="order-editor-actions"><Button onClick={()=>run(()=>session.confirmDiscount(proposal,lease))}>Подтвердить скидку</Button>
     <Button tone="quiet" onClick={()=>run(()=>session.cancelDiscount(proposal,lease))}>Отмена</Button></div></>}
  </Modal>
 </section>{chatArea&&<aside className="order-editor-chat" aria-label="Общий чат заказчика">{chatArea}</aside>}</div>;
}
