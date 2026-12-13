import {useLayoutEffect,useRef,useSyncExternalStore} from 'react';
import type {RefObject} from 'react';
import {Button} from '../components/controls.js';
import type {StockSourceLinkCommandSession} from './source-link-command-session.js';
import type {StockSourceLinkSession} from './source-link-session.js';

const enabled=(value:boolean)=>value?'включена':'выключена';

// Existing management identity comes only from the protected read. Opening the editor
// performs its OWN fresh GET; neither a public source DTO nor a receipt is an edit base.
export function StockSourceLinkCommandView({actions,links,source,parentLive,closeFallback}:{actions:StockSourceLinkCommandSession['actions'];
 links:StockSourceLinkSession['actions'];source:Readonly<{id:string;name:string}>|null;parentLive:()=>boolean;closeFallback:RefObject<HTMLButtonElement|null>}){
 const state=useSyncExternalStore(actions.subscribe,()=>actions.snapshot,()=>actions.snapshot);
 const read=useSyncExternalStore(links.subscribe,()=>links.snapshot,()=>links.snapshot);
 const lease=actions.lease,readLease=links.lease,root=useRef<HTMLElement>(null),primary=useRef<HTMLButtonElement>(null);
 const closeFocus=useRef<{source:HTMLElement;lease:object}|null>(null);
 useLayoutEffect(()=>{
  const pending=closeFocus.current;closeFocus.current=null;
  if(pending&&state.phase==='closed'&&lease===pending.lease&&actions.lease===pending.lease&&actions.snapshot===state&&parentLive()&&
   (document.activeElement===pending.source||document.activeElement===document.body))(primary.current??closeFallback.current)?.focus();
 });
 if(!lease||['inactive','denied','disposed'].includes(state.phase))return null;
 const discovered=read.discovery?.page?.links.find(row=>row.sourceLocationId===read.sourceLocationId&&row.id===read.linkId);
 const known=read.phase==='ready'&&read.snapshot&&(source?.id===read.snapshot.data.sourceLocationId||discovered)?read.snapshot:null;
 const open=state.phase!=='closed';
 if(!open&&!known)return null;
 const live=()=>!!root.current&&parentLive()&&actions.lease===lease&&actions.snapshot===state&&parentLive()&&actions.lease===lease;
 const base=state.base,proposal=state.proposal,current=state.current;
 const proposed=proposal?.command.payload.enabled;
 const supported=!!base&&!!proposal&&proposal.base.version===base.version&&proposal.command.objectId===base.data.id&&
  proposal.command.expectedVersion===base.version&&proposal.command.payload.sourceLocationId===base.data.sourceLocationId&&
  typeof proposed==='boolean'&&proposed!==base.data.enabled;
 const busy=['loading','saving'].includes(state.phase);
 const canClose=!['saving','unknown'].includes(state.phase);
 const change=()=>{
  if(!live())return;
  if(state.phase==='closed'&&known&&links.lease===readLease&&links.snapshot===read)
   void actions.open(known.data.id,known.data.sourceLocationId,lease);
  else if(state.phase==='editing'&&base)actions.prepare({sourceLocationId:base.data.sourceLocationId,enabled:!base.data.enabled},lease);
  else if(state.phase==='confirming'&&supported)void actions.confirm(lease);
  else if(state.phase==='unknown'&&supported)void actions.retry(lease);
  else if(['applied','conflict','rejected','error','not_found'].includes(state.phase))void actions.reload(lease);
 };
 const label=state.phase==='closed'?'Изменить связь':state.phase==='loading'?'Читаем связь…':
  state.phase==='editing'?(base?.data.enabled?'Отключить связь':'Включить связь'):
  state.phase==='confirming'?(proposed?'Подтвердить включение':'Подтвердить отключение'):
  state.phase==='saving'?'Сохраняем связь…':state.phase==='unknown'?'Повторить ту же команду':'Загрузить текущее состояние связи';
 return <section ref={root} className={open?'stock-source-link':'stock-source-command'} aria-label="Изменение связи источника">
  {open&&<>
   <h3>Изменение связи</h3>
   <p className="secondary">{source?.id===state.sourceLocationId?source.name:discovered?.sourceLocationId===state.sourceLocationId?discovered.name:state.sourceLocationId}</p>
   {state.phase==='loading'&&<p role="status">Загружаем текущее состояние связи…</p>}
   {base&&<p>Основа: связь {enabled(base.data.enabled)}. Версия {base.version}.</p>}
   {['confirming','saving','unknown'].includes(state.phase)&&supported&&<p>Было: {enabled(base!.data.enabled)}. Станет: {enabled(proposed)}.</p>}
   {state.phase==='editing'&&base&&<p className="secondary">{base.data.enabled?
    'После отключения сотрудники этой точки не увидят наличие источника.':'После включения сотрудникам этой точки будет видно доступное наличие источника.'}</p>}
   {state.phase==='confirming'&&<p role="status">Изменение подготовлено. Подтвердите сохранение.</p>}
   {state.phase==='saving'&&<p role="status">Сохраняем изменение…</p>}
   {state.phase==='unknown'&&<p role="alert">Результат сохранения неизвестен. Повторите ту же команду.</p>}
   {state.phase==='applied'&&current&&<p role="status">Команда выполнена: связь {enabled(current.data.enabled)} в версии {current.version}.</p>}
   {state.phase==='conflict'&&current&&<p role="alert">Связь уже изменена. Ответ сервера: {enabled(current.data.enabled)}, версия {current.version}. Загрузите текущее состояние и подтвердите новое изменение.</p>}
   {current&&<dl className="stock-source-link-facts"><dt>ID автора</dt><dd>{current.data.actorId}</dd>
    <dt>Время UTC</dt><dd><time dateTime={current.data.occurredAt}>{new Date(current.data.occurredAt).toLocaleString('ru-RU',{timeZone:'UTC'})}</time></dd></dl>}
   {state.phase==='applied'&&<p className="secondary">Для следующего изменения загрузите текущее состояние.</p>}
   {(state.phase==='error'||state.phase==='not_found')&&<p role="alert">{state.phase==='not_found'?
    'Сервер не вернул связь. Повторите чтение.':'Нет корректного ответа сервера. Повторите чтение.'}</p>}
   {state.phase==='rejected'&&<p role="alert">Изменение не принято. Загрузите текущее состояние связи.</p>}
   {state.issue==='validation'&&<p role="alert">Не удалось подготовить изменение. Проверьте состояние связи.</p>}
  </>}
  <div key="actions" className="stock-source-actions">
   <Button ref={primary} tone={state.phase==='closed'?'secondary':'primary'} aria-disabled={busy||(['confirming','unknown'].includes(state.phase)&&!supported)}
    aria-expanded={open} onClick={change}>{label}</Button>
   {state.phase==='confirming'&&<Button tone="secondary" onClick={()=>{if(live())actions.back(lease)}}>Назад к изменению</Button>}
   {open&&<Button tone="quiet" disabled={!canClose} onClick={event=>{
    if(!live()||!canClose)return;
    const source=event.currentTarget,focused=document.activeElement===source;
    if(actions.close(lease)&&focused&&actions.lease===lease&&actions.snapshot.phase==='closed'&&parentLive())closeFocus.current={source,lease};
   }}>Закрыть изменение связи</Button>}
  </div>
 </section>;
}
