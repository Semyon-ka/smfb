import {useId,useState} from 'react';
import {Button} from '../components/controls.js';
import {courierMinor} from './courier-expense.js';
import type {OrderEditorSession} from './session.js';

type Actions=OrderEditorSession['actions'];
export function CourierExpensePanel({session,state}:{session:Actions;state:Actions['snapshot']}){
 const view=state.courierExpense,lease=session.lease,id=useId();
 const [input,setInput]=useState(()=>view?.amountMinor==null?'':`${BigInt(view.amountMinor)/100n},${String(BigInt(view.amountMinor)%100n).padStart(2,'0')}`);
 const amount=courierMinor(input),active=!!lease&&state.phase==='editing';
 if(!(session.canReadCourierExpense||session.canWriteCourierExpense)||!lease)return null;
 return <section className="order-summary" aria-label="Расходы на курьера">
  <h3>Расходы на курьера</h3><p>Только для внутреннего учёта</p>
  {view?<>
   {session.canReadCourierExpense&&view.amountMinor!==undefined&&<p>Фактическая стоимость: {view.amountMinor===null?'не указана':`${BigInt(view.amountMinor)/100n},${String(BigInt(view.amountMinor)%100n).padStart(2,'0')} ₽`}</p>}
   {session.canWriteCourierExpense&&<form onSubmit={event=>{event.preventDefault();if(active&&amount!==undefined)void session.setCourierExpense(view,amount,lease);}}>
    <div className="order-editor-field"><label htmlFor={id}>Фактическая стоимость · ₽</label>
     <input id={id} inputMode="decimal" maxLength={20} value={input} disabled={!active} onChange={event=>setInput(event.currentTarget.value)} aria-invalid={amount===undefined}/>
    </div>
    <p>Оставьте поле пустым, если сумма неизвестна.</p>
    {amount===undefined&&<p role="alert">Введите сумму или оставьте поле пустым.</p>}
    <Button type="submit" disabled={!active||amount===undefined||amount===view.amountMinor}>Сохранить</Button>
   </form>}
  </>:<Button tone="quiet" disabled={!active} onClick={()=>void session.loadCourierExpense(lease)}>{session.canReadCourierExpense?'Показать расходы':'Указать расходы'}</Button>}
 </section>;
}
