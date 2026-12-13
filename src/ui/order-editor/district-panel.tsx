import {useId,useState} from 'react';
import {Button,Select} from '../components/controls.js';
import type {EditorState,OrderEditorSession} from './session.js';

export function DistrictPanel({session,state,canEdit}:{session:OrderEditorSession['actions'];state:EditorState;canEdit:boolean}){
 const lease=session.lease,view=state.district,id=useId();
 const [selection,setSelection]=useState<{view:NonNullable<typeof view>;code:string}|null>(null);
 const editable=canEdit&&!!lease&&state.phase==='editing'&&state.current?.order.data.stage==='draft'&&!state.dirty.includes('recipient');
 const selected=selection?.view===view?selection.code:'';
 return <div className="order-editor-field">
  <h4>Район доставки</h4>
  {!editable&&<p>Сохраните адрес и откройте черновик с правом изменения.</p>}
  {state.districtStatus==='loading'&&<p role="status">Загрузка районов…</p>}
  {state.districtStatus==='stale'&&<p role="alert">Заказ изменился. Обновите заказ перед выбором района.</p>}
  {(state.districtStatus==='unavailable'||view?.status==='unavailable')&&<p role="status">Районы сейчас недоступны. Проверьте сохранённый адрес и повторите загрузку.</p>}
  {view?.status==='ready'&&<>
   <p>{view.currentCode?'Район подтверждён.':view.mayRevoke?'Прежнее подтверждение больше не действует.':'Район не подтверждён.'}</p>
   {view.districts.length>0&&<>
   <label htmlFor={id}>Выберите район</label>
   <Select id={id} value={selected} disabled={!editable||state.districtStatus==='loading'} options={[{value:'',label:'Не выбран'},...view.districts.map(row=>({value:row.code,label:row.label}))]}
    onChange={code=>setSelection({view,code})}/>
   </>}
   <div className="order-editor-actions">
    {view.districts.length>0&&<Button disabled={!editable||!selected} onClick={()=>void session.decideDistrict(view,'confirm',selected,lease)}>Подтвердить район</Button>}
    {view.mayRevoke&&<Button tone="quiet" disabled={!editable} onClick={()=>void session.decideDistrict(view,'revoke','',lease)}>Отозвать район</Button>}
   </div>
  </>}
  <Button tone="quiet" disabled={!editable||state.districtStatus==='loading'} onClick={()=>void session.loadDistrict(lease)}>Обновить районы</Button>
 </div>;
}
