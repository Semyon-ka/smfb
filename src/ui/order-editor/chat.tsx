import {useId,useMemo,useState,useSyncExternalStore} from 'react';
import {Button,Select} from '../components/controls.js';
import {ChatPage} from '../chats/page.js';
import type {OrderChatSession} from './chat-session.js';
import type {OrderEditorSession} from './session.js';
import {emptyOrderItem} from './item-input.js';
import type {ChatSession} from '../chats/session.js';
import {OrderSuggestion,orderSelectionKey} from '../ai/order-suggestion.js';
import type {OrderProposal,OrderSelection,ProposeOrder} from '../ai/order-suggestion.js';
import {textField} from '../../customers/schema.js';

type Editor=OrderEditorSession['actions'];
type OrderChat=OrderChatSession['actions'];
type Chat=ChatSession['actions'];

const platforms={telegram:'Telegram',whatsapp:'WhatsApp',max:'MAX'};

// The saved customer selects the catalog; the existing common ChatPage owns presentation.
// Paper/Onest/quiet borders and 48px Gravity actions keep this within the SMFB workspace.
export function OrderChatArea({session,actorId,editor,proposeOrder}:{
 session:OrderChat;actorId:string;editor:Editor;proposeOrder?:ProposeOrder|undefined;
}){
 const state=useSyncExternalStore(session.subscribe,()=>session.snapshot,()=>session.snapshot),lease=session.lease;
 if(!lease||state.phase==='inactive')return null;
 return <section className="order-chat" aria-label="Диалоги заказчика">
  <div className="order-editor-actions"><h2>Чат заказчика</h2>
   {state.customerId&&<Button tone="secondary" disabled={state.phase==='loading'} onClick={()=>{if(session.lease===lease)void session.load(lease);}}>Показать диалоги заказчика</Button>}</div>
  {!state.customerId&&<p>Сохраните заказчика в заказе, чтобы выбрать его диалог.</p>}
  <div role="status" aria-live="polite">
   {state.phase==='loading'&&<p>Загружаем диалоги заказчика…</p>}
   {state.phase==='error'&&<p className="order-editor-error">Не удалось загрузить диалоги. Повторите загрузку.</p>}
   {state.phase==='ready'&&state.conversations.length===0&&<p>У заказчика нет доступных диалогов.</p>}
   {state.unrelated&&<p className="order-editor-error">Связь диалога с заказчиком изменилась. Обновите список.</p>}
   {state.dialogPhase==='loading'&&<p>Загружаем переписку…</p>}
   {state.dialogPhase==='error'&&<p className="order-editor-error">Не удалось загрузить переписку. Выберите диалог заново.</p>}
  </div>
  {state.conversations.length>0&&<ul className="order-chat-choices">{state.conversations.map(chat=><li key={chat.id}>
   <Button tone="quiet" aria-current={state.chat?.snapshot.selectedId===chat.id?'true':undefined}
    onClick={()=>{if(session.lease===lease)void session.select(chat.id,lease);}}>{chat.displayName||'Имя не передано'} · {platforms[chat.platform]}</Button>
  </li>)}</ul>}
  {state.orderNumber!==null&&state.chat?.snapshot.missingOrderPeriod===state.orderNumber&&
   <p role="status">За период этого заказа в SMFB нет сохранённых сообщений.</p>}
  {state.chat&&<ChatPage session={state.chat} actorId={actorId} embedded/>}
  {state.chat&&proposeOrder&&<OrderChatSuggestion session={session} chat={state.chat} editor={editor} propose={proposeOrder}/>}
 </section>;
}

function incoming(chat:Chat,customerId:string|null){
 const {phase,detailPhase,selectedId,detail}=chat.snapshot;
 return phase==='ready'&&detailPhase==='ready'&&detail&&detail.id===selectedId&&customerId&&detail.customerId===customerId
  ? detail : null;
}

function selectedMessages(detail:NonNullable<ReturnType<typeof incoming>>,messageId:string):OrderSelection|null{
 const messages=detail.messages.filter(message=>(message.state==='received'||message.state==='edited')&&message.text.trim());
 const index=messages.findIndex(message=>String(message.sequence)===messageId);
 if(index<0)return null;
 return {conversationId:detail.id,messageId,messages:messages.slice(Math.max(0,index-7),index+1)
  .map(({sequence,revision,text})=>({id:String(sequence),sequence,revision,text}))};
}

function editableDraft(editor:Editor){
 const state=editor.snapshot;
 return editor.canWrite&&editor.canPrice&&state.phase==='editing'&&!state.discountProposal&&
  state.current?.order.data.stage==='draft'&&state.input ? state : null;
}

function writablePosition(state:NonNullable<ReturnType<typeof editableDraft>>){
 const item=state.input?.items[0];
 if(!item||state.input?.items.length!==1||item.referenceDraft||item.price!==''||
  state.current?.pricing?.items.some(row=>row.lineId===item.lineId)||
  state.current?.readyBouquets?.items.some(row=>row.lineId===item.lineId))return null;
 return item;
}

function OrderChatSuggestion({session,chat,editor,propose}:{
 session:OrderChat;chat:Chat;editor:Editor;propose:ProposeOrder;
}){
 const id=useId();
 useSyncExternalStore(editor.subscribe,()=>editor.snapshot,()=>editor.snapshot);
 useSyncExternalStore(chat.subscribe,()=>chat.snapshot,()=>chat.snapshot);
 const lease=editor.lease,chatLease=chat.lease,orderChatLease=session.lease;
 const draft=editableDraft(editor),input=draft?.input,order=draft?.current?.order.data;
 const detail=incoming(chat,order?.customerId??null);
 const [selected,setSelected]=useState<{lease:typeof chatLease;id:string}|null>(null);
 const choice=selected&&selected.lease===chatLease?selected.id:'';
 const scope=useMemo(()=>({}),[lease,chatLease,orderChatLease,chat,editor,input,order?.id,propose]);
 if(!lease||!chatLease||!orderChatLease||!draft||!order||!input||!detail||session.snapshot.chat!==chat)return null;

 const options=detail.messages.filter(message=>(message.state==='received'||message.state==='edited')&&message.text.trim())
  .map(message=>({value:String(message.sequence),label:message.text.slice(0,100)}));
 if(!options.length)return null;
 const selection=selectedMessages(detail,choice);
 const key=selection&&orderSelectionKey(selection);
 const current=()=>{
  const latest=editableDraft(editor);
  if(editor.lease!==lease||session.lease!==orderChatLease||session.snapshot.chat!==chat||chat.lease!==chatLease||
   latest?.input!==input||latest.current?.order.data.id!==order.id)return null;
  const conversation=incoming(chat,order.customerId);
  const next=conversation&&selectedMessages(conversation,choice);
  return next&&orderSelectionKey(next)===key?latest:null;
 };
 const apply=(proposal:OrderProposal)=>{
  const latest=current(),form=latest?.input;
  if(!latest||!form||!textField(proposal.product,200,true)||!Number.isSafeInteger(proposal.quantity)||proposal.quantity<1)return;
  const item=form.items.length===0?emptyOrderItem():writablePosition(latest);
  if(!item)return;
  const title=item.title||proposal.product,quantity=item.quantity||String(proposal.quantity);
  if(title===item.title&&quantity===item.quantity)return;
  editor.editItems([{...item,title,quantity}],form.discount,form.delivery,lease);
 };
 const item=writablePosition(draft);
 if(input.items.length>0&&(!item||(item.title&&item.quantity)))return null;
 return <div className="chats-orders">
  <label htmlFor={id}>Сообщение для разбора заказа</label>
  <Select id={id} value={selection?choice:''} options={[{value:'',label:'Выберите сообщение'},...options]}
   onChange={value=>setSelected({lease:chatLease,id:value})}/>
  {selection&&<OrderSuggestion selection={selection} draftScope={scope} canReview
   propose={propose} isCurrent={()=>current()!==null} onUseInDraft={apply}/>}
 </div>;
}
