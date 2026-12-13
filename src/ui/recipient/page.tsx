import {useId,useState,useSyncExternalStore} from 'react';
import type {ReactNode} from 'react';
import {Button,Select} from '../components/controls.js';
import type {OrderCommandSession} from '../../orders/client-command-session.js';
import type {OrderReadSession} from '../../orders/client-session.js';
import {validateRecipientBlock} from '../../orders/validation/recipient.js';
import type {RecipientInput} from '../../orders/validation/recipient.js';
import type {RecipientBlock} from '../../orders/validation/recipient-client.js';
import './recipient.css';

type Props={reads:OrderReadSession['actions'];session:OrderCommandSession['actions'];number:string;changeNumber:(value:string)=>void};
const messages:Record<string,string>={'recipient.choice':'Укажите, кто получатель.','recipient.name':'Укажите имя получателя.',
 'recipient.phone':'Укажите телефон в международном формате с «+».','recipient.customerContact':'Нет доступного контакта заказчика. Укажите телефон получателя.',
 'fulfilment.mode':'Выберите доставку или самовывоз.','fulfilment.address':'Укажите адрес или выберите «Уточнить позже».',
 'fulfilment.addressFlag':'Уточнение адреса доступно только для доставки.'};
const yesNo=[{value:'false',label:'Нет'},{value:'true',label:'Да'}];
function RecipientFacts({block,input:raw}:{block:RecipientBlock|null;input?:RecipientInput}){
 const input=raw??block?.input,resolved=raw?{name:raw.name,phone:raw.phone}:block?.resolved;
 return input&&resolved?<dl className="recipient-facts"><dt>Кто получатель</dt><dd>{input.isCustomer===true?'Заказчик':input.isCustomer===false?'Другой человек':'Не выбрано'}</dd>
  <dt>{raw?'Имя — ручной ввод':'Имя получателя'}</dt><dd>{resolved.name||'Не указано'}</dd>
  <dt>{raw?'Телефон — ручной ввод':'Телефон'}</dt><dd>{resolved.phone||'Не указан'}</dd><dt>Связь через заказчика</dt><dd>{input.contactViaCustomer?'Да':'Нет'}</dd>
  <dt>Получение</dt><dd>{input.fulfilment==='delivery'?'Доставка':input.fulfilment==='pickup'?'Самовывоз':'Не выбрано'}</dd>
  {(raw||input.fulfilment==='delivery')&&<><dt>Адрес</dt><dd>{input.address||'Не указан'}</dd><dt>Уточнить адрес позже</dt><dd>{input.addressToConfirm?'Да':'Нет'}</dd></>}
 </dl>:<p>Получатель ещё не заполнен.</p>;
}
export function RecipientPane({reads,session,number,changeNumber}:Props){
 const state=useSyncExternalStore(session.subscribe,()=>session.snapshot,()=>session.snapshot);
 const read=useSyncExternalStore(reads.subscribe,()=>reads.snapshot,()=>reads.snapshot);
 const [lookupError,setLookupError]=useState(''),prefix=useId(),lease=session.lease,readLease=reads.lease;
 const live=()=>!!lease&&session.lease===lease&&session.snapshot===state&&session.lease===lease;
 if(!lease||!readLease||['inactive','denied','disposed'].includes(state.phase))return null;
 const r=state.recipient,base=r?.base,input=r?.input,editable=!!base&&!!input&&session.canWriteRecipient&&base.order.data.stage==='draft'&&
  (state.phase==='editing'||!!r?.automatic&&['saving','loading','applied','unknown','conflict','error','rejected','needs_reload'].includes(state.phase));
 const close=<Button tone="quiet" disabled={['saving','loading','unknown'].includes(state.phase)} onClick={()=>{if(live())session.close(lease);}}>
  {r?.decision||['error','rejected','needs_reload','conflict'].includes(state.phase)?'Закрыть без несохранённых изменений':'Закрыть'}</Button>;
 const lookupBusy=read.loading==='number'||state.phase==='loading';
 const lookup=async()=>{
  if(!live()||state.phase!=='closed'||reads.lease!==readLease)return;
  setLookupError('');
  try{await reads.loadOrderByNumberInput(number,readLease);}catch{if(live())setLookupError('Введите полный серверный номер заказа.');return;}
  if(!live()||reads.lease!==readLease)return;
  const current=reads.snapshot;
  if(current.loading||current.error||current.intent?.kind!=='number'||String(current.intent.number)!==number||!current.order)return;
  await session.openRecipient(current.order.data.id,lease);
 };
 const loadError=lookupError||(state.phase==='closed'&&read.error?(read.error==='not_found'?'Заказ с таким номером не найден.':'Не удалось открыть заказ. Повторите поиск.'):'');
 let form:ReactNode=null;
 if(editable&&input&&base){
  const resolved=input.isCustomer===true?base.currentCustomer??{name:'',phone:''}:{name:input.name,phone:input.phone};
  const errors=validateRecipientBlock(input,resolved,base.customerUsable);
  const field=(key:string,label:string,control:ReactNode)=> <div className="recipient-field"><label htmlFor={prefix+'-'+key}>{label}</label>{control}
    {errors.includes(key)&&<span className="recipient-error" id={prefix+'-'+key+'-error'}>{messages[key]}</span>}</div>;
  const attr=(key:string)=>({id:prefix+'-'+key,'aria-invalid':errors.includes(key),'aria-describedby':errors.includes(key)?prefix+'-'+key+'-error':undefined});
  const change=(value:RecipientInput)=>{if(live())void session.changeRecipientInput(value,lease);};
  const customerChanged=input.isCustomer===true&&base.recipient?.input.isCustomer===true&&
    (base.recipient.resolved.name!==resolved.name||base.recipient.resolved.phone!==resolved.phone);
  form=<form aria-label="Данные получателя" noValidate onSubmit={event=>event.preventDefault()}>
   {field('recipient.choice','Кто получатель',<Select {...attr('recipient.choice')} value={input.isCustomer===null?'':String(input.isCustomer)}
    invalid={errors.includes('recipient.choice')} options={[{value:'',label:'Не выбрано'},{value:'true',label:'Заказчик',disabled:base.currentCustomer===null},{value:'false',label:'Другой человек'}]}
    onChange={value=>{if(['','true','false'].includes(value))change({...input,isCustomer:value===''?null:value==='true'});}}/>)}
   {customerChanged&&<p role="status">Данные заказчика изменились. При сохранении подставим актуальные.</p>}
   <div className="recipient-grid">
    {field('recipient.name',input.isCustomer===true?'Имя · из карточки заказчика':'Имя получателя',<input {...attr('recipient.name')} value={resolved.name} readOnly={input.isCustomer===true}
      maxLength={input.isCustomer===true?241:240} autoComplete="off" onChange={event=>change({...input,name:event.currentTarget.value})}/>)}
    {field('recipient.phone',input.isCustomer===true?'Телефон · из карточки заказчика':'Телефон получателя',<input {...attr('recipient.phone')} type="tel" inputMode="tel" value={resolved.phone}
      readOnly={input.isCustomer===true} maxLength={48} autoComplete="off" onChange={event=>change({...input,phone:event.currentTarget.value})}/>)}
   </div>
   {field('recipient.customerContact','Связь только через заказчика',<Select {...attr('recipient.customerContact')} value={String(input.contactViaCustomer)}
    invalid={errors.includes('recipient.customerContact')} options={yesNo} onChange={value=>change({...input,contactViaCustomer:value==='true'})}/>)}
   {field('fulfilment.mode','Получение',<Select {...attr('fulfilment.mode')} value={input.fulfilment??''} invalid={errors.includes('fulfilment.mode')}
    options={[{value:'',label:'Не выбрано'},{value:'pickup',label:'Самовывоз'},{value:'delivery',label:'Доставка'}]}
    onChange={value=>{if(value===''||value==='pickup'||value==='delivery')change({...input,fulfilment:value===''?null:value});}}/>)}
   {field('fulfilment.address','Адрес доставки',<input {...attr('fulfilment.address')} value={input.address} maxLength={1000} autoComplete="off" onChange={event=>change({...input,address:event.currentTarget.value})}/>)}
   {field('fulfilment.addressFlag','Уточнить адрес позже',<Select {...attr('fulfilment.addressFlag')} value={String(input.addressToConfirm)} invalid={errors.includes('fulfilment.addressFlag')}
    options={yesNo} onChange={value=>change({...input,addressToConfirm:value==='true'})}/>)}
   {errors.length>0&&<p className="secondary">Можно заполнить позже. Заказ остаётся черновиком.</p>}
   {state.issue==='validation'&&<p role="alert" className="recipient-error">Проверьте формат данных. Изменения не отправлены.</p>}
   {r?.decision&&<div className="recipient-conflict"><p role="alert">Заказ изменён. Выберите, какие данные оставить.</p>
    <details><summary>Данные на сервере</summary><RecipientFacts block={base.recipient}/></details>
    <div className="recipient-actions"><Button type="button" onClick={()=>{if(live())void session.saveRecipient(lease);}}>Применить мой ввод</Button>
     <Button tone="secondary" onClick={()=>{if(live())session.useRecipientCurrent(lease);}}>Оставить серверные данные</Button></div></div>}
   <div className="recipient-actions">{close}</div>
  </form>;
 }
 return <section className="recipient-pane" aria-label="Получатель существующего заказа" data-recipient-pane="">
  <h2>Получатель заказа</h2>
  {state.phase==='closed'?<form className="recipient-lookup" aria-label="Открыть получателя по номеру" noValidate onSubmit={event=>{event.preventDefault();void lookup();}}>
   <div className="recipient-field"><label htmlFor={prefix+'-number'}>Номер заказа</label><input id={prefix+'-number'} value={number} inputMode="numeric" maxLength={16} disabled={lookupBusy}
    aria-invalid={!!loadError} aria-describedby={loadError?prefix+'-lookup-error':undefined} onChange={event=>{if(live()){setLookupError('');changeNumber(event.currentTarget.value);}}}/></div>
   <Button type="submit" disabled={lookupBusy||!number}>{lookupBusy?'Открываем…':'Открыть получателя'}</Button>
   {loadError&&<p id={prefix+'-lookup-error'} className="recipient-error" role="alert">{loadError}</p>}
  </form>:<>
   {(base?.order??state.receipt??state.proposal?.base)&&<h3>Заказ №{(base?.order??state.receipt??state.proposal!.base)!.data.number}</h3>}
   {(state.phase==='saving'||state.phase==='loading'&&r?.automatic)&&<p role="status" aria-busy="true">Сохранение…</p>}
   {state.phase==='editing'&&r?.automatic&&!r.decision&&base?.recipient&&<p role="status">Сохранено</p>}
   {form}
   {state.phase==='editing'&&!editable&&base&&<><p>{base.order.data.stage==='draft'?'Только просмотр.':base.order.data.stage==='agreed'?'Заказ согласован. Только просмотр получателя.':'Заказ отменён. Только просмотр получателя.'}</p><RecipientFacts block={base.recipient}/>
    {r?.decision&&input&&<><p role="alert">Этот ввод не применён: заказ больше не редактируется как черновик.</p><details open><summary>Ваш несохранённый ввод</summary><RecipientFacts block={null} input={input}/></details></>}{close}</>}
   {!base&&r?.automatic&&input&&<details open><summary>Ваш несохранённый ввод</summary><RecipientFacts block={null} input={input}/></details>}
   {state.phase==='loading'&&!r?.automatic&&<p role="status" aria-busy="true">Загружаем получателя…</p>}
   {state.phase==='unknown'&&<><p role="alert">Результат сохранения неизвестен. Повторите ту же команду, чтобы получить результат без дублирования.</p>
    <Button disabled={!session.canWriteRecipient} onClick={()=>{if(live())void session.retry(lease);}}>Повторить ту же команду</Button></>}
   {state.phase==='applied'&&!r?.automatic&&<><p role="status">Получатель сохранён. Это не завершение оформления заказа.</p><RecipientFacts block={r?.receipt?.recipient??null}/>
    <div className="recipient-actions"><Button tone="secondary" onClick={()=>{if(live())void session.reload(lease);}}>Загрузить для новой правки</Button>{close}</div></>}
   {['conflict','error','rejected','needs_reload','not_sent'].includes(state.phase)&&<><p role="alert">{state.phase==='conflict'?'Заказ изменён. Загрузите актуальные данные; ваш ввод сохранится.':state.issue==='not_found'?'Заказ не найден.':!input?'Не удалось загрузить получателя. Повторите чтение.':'Не удалось подтвердить актуальные данные. Ввод остаётся в этой вкладке. Загрузите данные перед повтором.'}</p>
    <div className="recipient-actions"><Button onClick={()=>{if(live())void session.reload(lease);}}>Загрузить актуальные данные</Button>{!editable&&close}</div></>}
  </>}
 </section>;
}
