import {useEffect,useId,useState} from 'react';
import {Modal} from '@gravity-ui/uikit';
import {Button,Select} from '../components/controls.js';
import {parseRubles} from '../settings/fields.js';
import {moneyLabel} from '../order-summary/page.js';
import type {ChangeFields,ConfirmedChanges} from './confirmed-changes.js';
import type {EditorState,OrderEditorSession} from './session.js';

type Actions=OrderEditorSession['actions'];
export function ConfirmedChangesPanel({session,state}:{session:Actions;state:EditorState}){
 const view=state.confirmedChanges,lease=session.lease,title=useId(),nameId=useId(),addressId=useId(),priceId=useId(),lineIdLabel=useId();
 const [anchor,setAnchor]=useState<{view:ConfirmedChanges;lease:NonNullable<typeof lease>;linePrice:boolean}|null>(null);
 const [lineId,setLineId]=useState('');
 const [name,setName]=useState(''),[address,setAddress]=useState(''),[price,setPrice]=useState('');
 const [confirmAddress,setConfirmAddress]=useState(false);
 const [needsPriceEdit,setNeedsPriceEdit]=useState(false);
 const active=!!lease&&state.phase==='editing'&&state.confirmedChangesStatus!=='loading';
 useEffect(()=>{if(anchor&&(!active||anchor.view!==view||anchor.lease!==lease))setAnchor(null);},[active,anchor,lease,view]);
 if(!view||!lease)return null;
 const data=view.data;
 const reviewChanges=data.canAcknowledge?data.reviewChanges:undefined;
 const editableLineIds=data.goodsPricing?.editableLineIds??[];
 const priceItems=(state.current?.pricing?.items??[]).flatMap((item,index)=>editableLineIds.includes(item.lineId)?
  [{lineId:item.lineId,position:index+1,label:'№'+String(index+1)+' · '+(item.title||item.description)}]:[]);
 const conflictDrafts=state.linePriceConflictDrafts;
 const draftLines=conflictDrafts&&data.canPublish&&conflictDrafts.orderId===state.current?.order.data.id&&
  conflictDrafts.minimumVersion<=view.version?conflictDrafts.lines:[];
 const restorable=priceItems.flatMap(item=>{
  const saved=draftLines.find(line=>line.lineId===item.lineId);
  return saved?[{...saved,position:item.position}]:[];
 });
 const begin=(linePrice=false,restoreLineId?:string)=>{
  const saved=restorable.find(line=>line.lineId===restoreLineId);
  if(!active||restoreLineId&&!saved)return;
  setName(data.fields.recipientName);setAddress(data.fields.address);setConfirmAddress(false);
  setPrice(saved?.rawPrice??'');setNeedsPriceEdit(!!saved);
  setLineId(saved?.lineId??(linePrice&&editableLineIds.length===1?editableLineIds[0]!:''));
  setAnchor({view,lease,linePrice});
 };
 const anchored=anchor?.view===view&&anchor.lease===lease&&active;
 const baseData=anchor?.view.data??data;
 const enteredPrice=price.trim()?parseRubles(price)??'':null;
 const linePriceMode=anchor?.linePrice===true;
 const draft:ChangeFields={
  ...(baseData.canEditRecipientName&&name.trim()!==baseData.fields.recipientName?{recipientName:name.trim()}:{}),
  ...(baseData.fulfilment==='delivery'&&(address.trim()!==baseData.fields.address||baseData.addressToConfirm&&confirmAddress)?{address:address.trim()}:{}),
  ...(baseData.canEditDeliveryPrice&&enteredPrice!==null&&enteredPrice!==baseData.fields.deliveryMinor?{deliveryMinor:enteredPrice}:{}),
 };
 const valid=Object.keys(draft).length>0&&
  (draft.recipientName===undefined||!!draft.recipientName.trim())&&
  (draft.address===undefined||!!draft.address.trim())&&
  (draft.deliveryMinor===undefined||draft.deliveryMinor!==''&&!!(draft.address?.trim()||baseData.fields.address.trim())&&(!baseData.addressToConfirm||!!draft.address));
 const selected=baseData.goodsPricing?.lines.find(line=>line.lineId===lineId);
 const newPrice=selected&&baseData.goodsPricing?.editableLineIds.includes(lineId)&&enteredPrice!==null&&
  enteredPrice!==''&&enteredPrice!==selected.unitPriceMinor?enteredPrice:null;
 const submitEnabled=linePriceMode?!needsPriceEdit&&newPrice!==null:valid;
 const dismiss=()=>{
  if(anchor?.linePrice){setPrice('');if(anchored)session.discardLinePriceConflictDraft(lineId,lease);}
  setAnchor(null);
 };
 const publish=()=>{
  if(!anchored||!anchor||!submitEnabled)return;
  setAnchor(null);
  void session.publishChanges(anchor.view,
   anchor.linePrice&&newPrice!==null?{linePrice:{lineId,unitPriceMinor:newPrice}}:draft,anchor.lease,
   anchor.linePrice?price:undefined);
  if(anchor.linePrice)setPrice('');
 };
 return <section className="order-summary" aria-label="Изменения заказа">
  <h3>Изменения заказа</h3>
  {data.pendingVersion!==null&&<div role="status"><p>{data.canAcknowledge?
   'Ознакомьтесь с последним изменением каждого поля.':'Есть изменения, с которыми исполнитель должен ознакомиться.'}</p>
   {!data.canAcknowledge&&data.lastChange&&<ul>{data.lastChange.fields.map(field=><li key={field}>{field==='recipientName'?'Имя получателя: '+(data.fields.recipientName||'Не указано'):
    field==='address'?'Адрес доставки: '+(data.fields.address||'Уточняется'):
    field==='linePrice'?'Цена позиции изменена':'Согласованная доставка: '+moneyLabel(data.fields.deliveryMinor)}</li>)}</ul>}
   {active&&reviewChanges&&<ul className="order-summary-items">{reviewChanges.map(pair=>{
    const price=pair.field==='linePrice'||pair.field==='deliveryMinor';
    const label=pair.field==='recipientName'?'Имя получателя':pair.field==='address'?'Адрес доставки':
     pair.field==='deliveryMinor'?'Согласованная доставка':`Цена за единицу · позиция №${(data.goodsPricing?.lines.findIndex(line=>line.lineId===pair.lineId)??-1)+1}`;
    const before=price?moneyLabel(pair.before):pair.before||'Не указано';
    return <li key={pair.field==='linePrice'?pair.lineId:pair.field}>{label}
     <span>Было · {before}{pair.field==='address'&&pair.wasProvisional&&pair.before?' (требовал уточнения)':''}</span>
     <span>Стало · {price?moneyLabel(pair.after):pair.after}</span>
    </li>;
   })}</ul>}
  </div>}
  {data.fulfilment==='delivery'&&<p>Согласованная доставка: {moneyLabel(data.fields.deliveryMinor)}</p>}
  <div className="order-editor-actions">
   {data.canPublish&&<Button tone="secondary" disabled={!active} onClick={()=>begin()}>Изменить заказ</Button>}
   {editableLineIds.length>0&&<Button tone="secondary" disabled={!active} onClick={()=>begin(true)}>Изменить цену позиции</Button>}
   {restorable.map(line=><Button key={line.lineId} tone="quiet" disabled={!active} onClick={()=>begin(true,line.lineId)}>
    Восстановить черновик цены{restorable.length>1?' · позиция №'+line.position:''}
   </Button>)}
   {reviewChanges&&data.pendingVersion!==null&&<Button disabled={!active} onClick={()=>void session.acknowledgeChanges(view,lease)}>С изменениями ознакомлен</Button>}
   <Button tone="quiet" disabled={!active} onClick={()=>void session.loadConfirmedChanges(lease)}>Обновить изменения</Button>
  </div>
  <Modal open={anchored} aria-labelledby={title} contentClassName="order-editor-discount-modal" contentOverflow="auto"
   onOpenChange={open=>{if(!open)dismiss();}}>
   <form onSubmit={event=>{event.preventDefault();publish();}}>
    <h3 id={title}>{linePriceMode?'Изменить цену позиции':'Изменить заказ'}</h3>
    {linePriceMode?<div className="order-editor-field">
     <label htmlFor={lineIdLabel}>Позиция заказа</label>
     <Select id={lineIdLabel} value={lineId} options={[{value:'',label:'Выберите позицию'},
      ...priceItems.map(item=>({value:item.lineId,label:item.label}))]} onChange={value=>{
        if(value!==lineId){setPrice('');setNeedsPriceEdit(true);}
        setLineId(value);
       }}/>
     {selected&&<p>Текущая цена за единицу {moneyLabel(selected.unitPriceMinor)}</p>}
     <label htmlFor={priceId}>Новая цена за единицу · ₽</label>
     <input id={priceId} inputMode="decimal" maxLength={32} value={price} onChange={event=>{
      setPrice(event.currentTarget.value);setNeedsPriceEdit(false);
     }}
      aria-invalid={enteredPrice===''} />
     {enteredPrice===''&&<span className="order-editor-error" role="alert">Укажите сумму в рублях, до двух знаков после запятой.</span>}
    </div>:<>
    {data.canEditRecipientName&&<div className="order-editor-field"><label htmlFor={nameId}>Имя получателя</label>
     <input id={nameId} value={name} maxLength={240} onChange={event=>setName(event.currentTarget.value)}/></div>}
    {data.fulfilment==='delivery'&&<div className="order-editor-field"><label htmlFor={addressId}>Адрес доставки</label>
     <input id={addressId} value={address} maxLength={1000} onChange={event=>setAddress(event.currentTarget.value)}/></div>}
    {baseData.addressToConfirm&&!!baseData.fields.address&&address.trim()===baseData.fields.address&&<label><input type="checkbox" checked={confirmAddress} onChange={event=>setConfirmAddress(event.currentTarget.checked)}/> Подтвердить указанный адрес</label>}
    {data.fulfilment==='delivery'&&data.canEditDeliveryPrice&&<div className="order-editor-field">
     <label htmlFor={priceId}>Согласованная доставка · ₽</label>
     <input id={priceId} inputMode="decimal" maxLength={32} value={price} onChange={event=>setPrice(event.currentTarget.value)} aria-invalid={!!price&&parseRubles(price)===null}/>
     {!!price&&parseRubles(price)===null&&<span className="order-editor-error" role="alert">Укажите сумму в рублях, до двух знаков после запятой.</span>}
    </div>}
    </>}
    <div className="order-editor-actions"><Button type="submit" disabled={!submitEnabled}>Подтвердить изменения</Button>
     <Button tone="quiet" onClick={dismiss}>Отмена</Button></div>
   </form>
  </Modal>
 </section>;
}
