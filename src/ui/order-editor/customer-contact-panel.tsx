import { useId, useLayoutEffect, useRef, useState } from 'react';
import { normalizePhone } from '../../customers/schema.js';
import type { OrderCustomerContactState } from '../../orders/client-reads.js';
import { Button } from '../components/controls.js';
import type { OrderEditorSession } from './session.js';

export function CustomerContactPanel({session,mode='late'}: {
  session: OrderEditorSession['actions']; mode?: 'late' | 'draft' | 'saved';
}) {
  const correction=mode!=='late';
  const lease = session.lease, inputId = useId();
  const [view,setView] = useState<OrderCustomerContactState|null>(null);
  const [draft,setDraft] = useState(''), [revealed,setRevealed] = useState('');
  const [status,setStatus] = useState<'loading'|'unavailable'|null>(null);
  const request = useRef<AbortController|null>(null), timer = useRef<ReturnType<typeof setTimeout>|null>(null);
  useLayoutEffect(() => {
    setView(null);setDraft('');setRevealed('');setStatus(null);
    return () => {
      request.current?.abort();request.current=null;
      if(timer.current!==null)clearTimeout(timer.current);timer.current=null;
    };
  }, [session,lease,mode]);

  async function load(show: boolean) {
    if(request.current||session.lease!==lease)return;
    const operation = new AbortController();
    request.current=operation;
    const live=()=>request.current===operation&&!operation.signal.aborted&&session.lease===lease;
    setStatus('loading');
    try {
      if(show&&view){
        const started=performance.now();
        const contact=await session.revealCustomerContact(view,lease,operation.signal,correction);
        if(!live())return;
        const remaining=contact?contact.remainingMs-(performance.now()-started):0;
        if(!contact||remaining<=0){setStatus('unavailable');return;}
        setRevealed(contact.phone);
        timer.current=setTimeout(()=>setRevealed(''),Math.min(remaining,2147483647));
      }else{
        const current=await session.customerContactState(lease,operation.signal,correction);
        if(!live())return;
        setView(current);
        if(!current){setStatus('unavailable');return;}
      }
      setStatus(null);
    }catch{if(live())setStatus('unavailable');}
    finally{if(request.current===operation)request.current=null;}
  }
  async function save() {
    if(request.current||!view?.canAdd||!normalizePhone(draft)||session.lease!==lease)return;
    const operation = new AbortController();
    request.current=operation;
    const live=()=>request.current===operation&&!operation.signal.aborted&&session.lease===lease;
    setStatus('loading');
    try {
      const current=await session.customerContactState(lease,operation.signal,correction);
      if(!live())return;
      setView(current);
      if(!current?.canAdd){setDraft('');setStatus('unavailable');return;}
      if(current.version===view.version)await session.addCustomerContact(current,draft,lease,correction);
      if(live())setStatus(null);
    }catch{if(live())setStatus('unavailable');}
    finally{if(request.current===operation)request.current=null;}
  }
  useLayoutEffect(() => {
    if(mode==='saved')void load(false);
  },[session,lease,mode]);

  function hide(){if(timer.current!==null)clearTimeout(timer.current);timer.current=null;setRevealed('');}

  if(mode==='saved'&&!view?.canRead)return null;
  return <div className="order-editor-actions">
    {!view&&<Button tone="secondary" disabled={status==='loading'} onClick={()=>void load(false)}>{correction?'Уточнить телефон в заказе':'Телефон заказчика в заказе'}</Button>}
    {mode!=='saved'&&view?.canAdd&&session.canWrite&&<>
      <div className="order-editor-field"><label htmlFor={inputId}>Телефон только для этого заказа</label>
        <input id={inputId} type="tel" inputMode="tel" autoComplete="off" maxLength={48} value={draft} disabled={status==='loading'}
          onChange={event=>setDraft(event.currentTarget.value)}/>
      </div>
      <Button disabled={status==='loading'||!normalizePhone(draft)} onClick={()=>void save()}>Сохранить телефон в заказе</Button>
    </>}
    {view?.exists&&!revealed&&<p role="status">Телефон сохранён в заказе.</p>}
    {view?.canRead&&session.canReadContact&&(revealed?<>
      <output aria-label="Телефон заказчика в заказе">{revealed}</output><Button tone="quiet" onClick={hide}>Скрыть телефон</Button>
    </>:<Button tone="secondary" disabled={status==='loading'} onClick={()=>void load(true)}>{mode==='saved'?'Показать уточнённый телефон':'Показать телефон'}</Button>)}
    {status==='loading'&&<p role="status">Загружаем контакт…</p>}
    {status==='unavailable'&&<p role="status">Контакт заказа недоступен.</p>}
  </div>;
}
