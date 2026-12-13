import {useId,useState} from 'react';
import {Modal} from '@gravity-ui/uikit';
import {Button} from '../components/controls.js';
import type {EditorState,OrderEditorSession} from './session.js';

type Props={session:OrderEditorSession['actions'];state:EditorState};
export function AssembledBouquetHolds({session,state}:Props){
 const title=useId(),lease=session.lease;
 const [selected,setSelected]=useState<string|null>(null);
 const holds=state.assembledHolds;
 const selectedUnit=holds?.items.find(item=>item.bouquetId===selected);
 const editable=!!lease&&state.phase==='editing'&&state.dirty.length===0&&!state.discountProposal;
 return <section aria-label="Букеты, собранные под заказ">
  {!holds&&<Button tone="quiet" disabled={!editable} onClick={()=>void session.loadAssembledHolds(lease)}>Проверить собранные букеты</Button>}
  {holds&&<>
   {holds.items.length>0?<ul className="order-editor-ready-list">
    {holds.items.map(item=><li key={item.bouquetId}>
     <span>{item.name} · Экземпляр {item.unitNumber} · Удерживается</span>
     {item.canRelease?<Button tone="quiet" disabled={!editable} onClick={()=>setSelected(item.bouquetId)}>Освободить собранный букет</Button>:
      <span className="secondary">{item.releaseBlock==='write_denied'?'Нет права изменять заказ.':'Освобождение доступно для целого букета в магазине заказа.'}</span>}
    </li>)}
   </ul>:<p>Удерживаемых собранных букетов нет.</p>}
   <div className="order-editor-actions">
    <Button tone="quiet" disabled={!editable} onClick={()=>void session.loadAssembledHolds(lease)}>Обновить собранные букеты</Button>
    {holds.nextAfter&&<Button tone="quiet" disabled={!editable} onClick={()=>void session.loadAssembledHolds(lease,true)}>Следующие собранные букеты</Button>}
   </div>
  </>}
  {state.lastAction==='order.bouquet.unit.release'&&<p role="status">Букет освобождён из заказа.</p>}
  <Modal open={!!selectedUnit?.canRelease&&editable} aria-labelledby={title} contentClassName="order-editor-discount-modal"
   onOpenChange={open=>{if(!open)setSelected(null);}}>
   {selectedUnit&&<div className="order-editor-confirm" role="group" aria-labelledby={title}>
    <h3 id={title}>Освободить «{selectedUnit.name}»?</h3>
    <p>Этот букет станет доступен для нового заказа.</p>
    <div className="order-editor-actions">
     <Button onClick={()=>{setSelected(null);void session.releaseAssembledBouquet(selectedUnit.bouquetId,lease);}}>Подтвердить освобождение</Button>
     <Button tone="quiet" onClick={()=>setSelected(null)}>Оставить в заказе</Button>
    </div>
   </div>}
  </Modal>
 </section>;
}
