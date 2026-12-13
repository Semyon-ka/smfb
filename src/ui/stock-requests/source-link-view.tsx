import {useLayoutEffect,useRef,useSyncExternalStore} from 'react';
import {Button,Select} from '../components/controls.js';
import type {StockSourceLinkSession} from './source-link-session.js';

export function StockSourceLinkView({links,source,parentLive}:{links:StockSourceLinkSession['actions'];
 source:Readonly<{id:string;name:string}>|null;parentLive:()=>boolean}){
 const state=useSyncExternalStore(links.subscribe,()=>links.snapshot,()=>links.snapshot),lease=links.lease;
 const root=useRef<HTMLDivElement>(null),readButton=useRef<HTMLButtonElement>(null),listButton=useRef<HTMLButtonElement>(null),returnFocus=useRef<{element:HTMLElement;lease:object;target:'read'|'list'}|null>(null);
 useLayoutEffect(()=>{
  const previous=returnFocus.current;returnFocus.current=null;
  if(previous&&(state.phase==='closed'||state.phase==='loading')&&lease===previous.lease&&links.lease===previous.lease&&links.snapshot===state&&parentLive()&&
   (document.activeElement===previous.element||document.activeElement===document.body))(previous.target==='list'?listButton.current:readButton.current??listButton.current)?.focus();
 });
 if(!lease||['inactive','denied','disposed'].includes(state.phase))return null;
 const live=()=>!!root.current&&parentLive()&&links.lease===lease&&links.snapshot===state&&parentLive()&&links.lease===lease;
 const discovery=state.discovery,choice=discovery?.page?.links.find(row=>row.sourceLocationId===state.sourceLocationId);
 const selected=choice?{id:choice.sourceLocationId,name:choice.name}:source;
 const open=!!selected&&state.sourceLocationId===selected.id&&!['closed','inactive'].includes(state.phase),loading=open&&state.phase==='loading';
 const busy=loading||discovery?.phase==='loading';
 const snapshot=open?state.snapshot:null;
 const read=()=>{if(live()&&!busy&&selected){if(choice)void links.open(choice.id,choice.sourceLocationId,lease);else void links.openSource(selected.id,lease)}};
 const discover=(afterId='')=>{
  if(!live()||busy)return;
  const focused=document.activeElement;
  if(lease&&focused instanceof HTMLElement&&root.current?.contains(focused)&&!focused.matches('input, textarea'))
   returnFocus.current={element:focused,lease,target:'list'};
  void links.discover(lease,afterId);
 };
 const close=()=>{
  if(!live())return;
  const focused=document.activeElement;
  if(lease&&focused instanceof HTMLElement&&root.current?.contains(focused))returnFocus.current={element:focused,lease,target:'read'};
  links.close(lease);
 };
 const retry=()=>{
  if(!live())return;
  const focused=document.activeElement;
  if(lease&&focused instanceof HTMLElement&&root.current?.contains(focused))returnFocus.current={element:focused,lease,target:'read'};
  void links.retry(lease);
 };
 return <div ref={root} className="stock-source-link">
  <div className="stock-source-actions">
   <Button ref={listButton} tone="secondary" aria-disabled={busy} onClick={()=>discover()}>Настроенные источники</Button>
   {selected&&<Button ref={readButton} tone="secondary" aria-disabled={busy} aria-expanded={open} aria-controls="stock-source-link-details" onClick={read}>
    {open?'Обновить состояние связи':'Состояние связи'}
   </Button>}
   {open&&<Button tone="quiet" onClick={close}>Закрыть сведения</Button>}
  </div>
  {discovery&&<section aria-label="Настроенные источники">
   {discovery.phase==='loading'&&<p role="status">Загружаем настроенные источники…</p>}
   {discovery.phase==='error'&&<><p role="alert">{discovery.error==='invalid_response'?'Ответ не удалось прочитать. Повторите загрузку.':'Нет ответа сервера. Повторите при восстановлении связи.'}</p>
    <Button tone="secondary" onClick={()=>discover(discovery.afterId)}>Повторить загрузку настроенных источников</Button></>}
   {discovery.page&&<>
    {discovery.page.links.length===0?<p role="status">Настроенных источников нет.</p>:<div>
     <label htmlFor="stock-source-link-choice">Настроенный источник</label>
     <Select id="stock-source-link-choice" value={choice?.id??''} disabled={busy}
      options={[{value:'',label:'Выберите связь',disabled:true},...discovery.page.links.map(row=>({value:row.id,
       label:`${row.name} · ${row.kind==='warehouse'?'Склад':'Магазин'} · ${row.enabled?'включена':'выключена'}`}))]}
      onChange={id=>{if(!live()||busy)return;const row=discovery.page?.links.find(item=>item.id===id);if(row)void links.open(row.id,row.sourceLocationId,lease)}}/>
    </div>}
    <div className="stock-source-actions">
     {discovery.page.hasMore&&<Button tone="secondary" aria-disabled={busy} onClick={()=>discover(discovery.page!.links.at(-1)!.id)}>Следующие настроенные источники</Button>}
     {discovery.afterId&&<Button tone="quiet" aria-disabled={busy} onClick={()=>discover()}>К началу настроенных источников</Button>}
    </div>
   </>}
  </section>}
  {open&&<section id="stock-source-link-details" aria-labelledby="stock-source-link-title">
   <h3 id="stock-source-link-title">Связь с источником</h3>
   <p className="secondary">{selected?.name}</p>
   {loading&&<p role="status">Читаем состояние связи…</p>}
   {(state.phase==='error'||state.phase==='not_found')&&<>
    <p role="alert">{state.phase==='not_found'?'Сервер не вернул связь. Повторите чтение.':
     state.error==='invalid_response'?'Ответ не удалось прочитать. Повторите загрузку.':
     state.error==='invalid_query'?'Источник не удалось проверить. Загрузите источники заново.':'Нет ответа сервера. Повторите при восстановлении связи.'}</p>
    <Button tone="secondary" onClick={retry}>Повторить чтение связи</Button>
   </>}
   {snapshot&&<>
    <p role="status">Связь {snapshot.data.enabled?'включена':'выключена'}. Версия {snapshot.version}.</p>
    <dl className="stock-source-link-facts">
     <dt>ID автора</dt><dd>{snapshot.data.actorId}</dd>
     <dt>Время UTC</dt><dd><time dateTime={snapshot.data.occurredAt}>{new Date(snapshot.data.occurredAt).toLocaleString('ru-RU',{timeZone:'UTC'})}</time></dd>
    </dl>
    <p className="secondary">Состояние на момент чтения.</p>
   </>}
  </section>}
 </div>;
}
