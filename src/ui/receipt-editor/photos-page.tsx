import {useState} from 'react';
import {Button,Select} from '../components/controls.js';
import type {ReceiptSession,ReceiptState} from './session.js';

const recorded={pending:'Фото ещё не загружено',ready:'Фото загружено, не прикреплено',linked:'Фото прикреплено',expired:'Срок загрузки истёк'};
const available={pending:'Файл ещё не принят.',available:'Фото доступно на момент проверки.',expired:'Срок хранения истёк.',unavailable:'Фото сейчас недоступно.'};
const errors:Record<string,string>={invalid_file:'Выберите JPEG размером от 12 байт до 10 МБ.',unknown:'Ответ не получен. Фото могло добавиться. Повторите действие; приёмку подтверждать заново не нужно.',
  VALIDATION_ERROR:'Сервер отклонил фото. Проверьте файл и доступность.',FILE_TOO_LARGE:'Фото превышает 10 МБ.',ENCODING_REJECTED:'Файл не удалось прочитать как фото.',
  IDEMPOTENCY_MISMATCH:'Команда не совпала с сохранённой. Не создавайте новую загрузку для обхода.',not_found:'Фото не найдено.',unavailable:'Нет ответа сервера. Повторите действие позже.'};

// Uses the receipt owner's scoped facade; no effects, mount IO, lifecycle or direct fetch.
export function ReceiptPhotos({session,state,lease}:{session:ReceiptSession['actions'];state:ReceiptState;lease:NonNullable<ReceiptSession['actions']['lease']>}){
  const [failed,setFailed]=useState<string|null>(null),s=state.photos;
  const live=()=>session.lease===lease&&session.snapshot===state;
  if(!session.canReadPhotos)return <p className="secondary">Нет права просмотра фото приёмки.</p>;
  const busy=!!state.busy||s.adding||['hashing','saving'].includes(s.phase),locked=s.adding||['hashing','confirming','saving','unknown'].includes(s.phase);
  const selected=s.selected??s.receipt;
  return <section className="receipt-photos" aria-label="Фото приёмки"><h3>Фото приёмки, необязательно</h3>
    <div className="receipt-actions"><Button tone="secondary" disabled={busy||locked||!state.current} onClick={()=>{if(live())void session.photos(lease);}}>Загрузить список фото</Button>
      {s.hasMore&&<Button tone="quiet" disabled={busy||locked} onClick={()=>{if(live())void session.photos(lease,true);}}>Следующая страница фото</Button>}</div>
    {!!s.items.length&&<div className="receipt-field"><label htmlFor="receipt-photo-choice">Фото из списка</label><Select id="receipt-photo-choice" value={s.selected?.id??''} disabled={busy||locked}
      options={[{value:'',label:'Выберите фото'},...s.items.map((p,i)=>({value:p.id,label:`Фото ${i+1} · ${recorded[p.recordedState]}`}))]}
      onChange={id=>{if(live())session.selectPhoto(id,lease);}}/></div>}
    {selected&&<><p role="status">{recorded[selected.recordedState]}</p><div className="receipt-actions">
      <Button tone="secondary" disabled={busy||locked} onClick={()=>{if(live())void session.photoStatus(lease);}}>Проверить доступность фото</Button>
      <Button tone="quiet" disabled={busy||locked} onClick={()=>{if(live())void session.photoContent(lease);}}>Открыть фото</Button></div></>}
    {s.status&&<p role="status">{available[s.status.availability]}{s.status.expiresAt!==null&&' Срок: '+new Date(s.status.expiresAt).toLocaleString('ru-RU')+'.'}</p>}
    {s.url&&<figure><img src={s.url} alt={'Фото приёмки: '+(state.current?.data.product.name??'товар')} hidden={failed===s.url} onError={()=>{if(live())setFailed(s.url);}}/>
      {failed===s.url&&<p role="alert">Фото не удалось показать. Загрузите его снова.</p>}</figure>}
    {session.canWritePhotos&&<>
      {!locked&&<div className="receipt-field"><label htmlFor="receipt-photo-file">Добавить JPEG, до 10 МБ</label><input id="receipt-photo-file" type="file" accept="image/jpeg" disabled={busy||!state.current}
        onChange={e=>{const file=e.currentTarget.files?.[0];e.currentTarget.value='';if(file&&live())void session.photoFile(file,lease);}}/><p className="secondary">Выбор файла не отправляет фото.</p></div>}
      <div className="receipt-actions">
        {(['confirming','unknown'].includes(s.phase)||s.additionId&&s.phase==='settled'&&s.receipt?.recordedState!=='linked'||s.phase==='conflict'&&s.status?.recordedState==='ready'&&s.status.availability==='available')&&<Button disabled={busy} onClick={()=>{if(live())void session.photoAdd(lease);}}>{s.phase==='unknown'?'Повторить то же действие с фото':s.phase==='settled'?'Продолжить добавление фото':'Добавить фото'}</Button>}
      </div>
    </>}
    {s.adding&&<p role="status">{s.operation==='prepare'?'Начинаем добавление фото…':s.operation==='complete'?'Загружаем и проверяем фото…':'Прикрепляем фото…'}</p>}{s.phase==='hashing'&&<p role="status">Проверяем выбранное фото…</p>}
    {s.phase==='conflict'&&<p role="alert">Фото изменилось. Добавление остановлено. Проверьте доступность перед продолжением.</p>}
    {s.issue&&<p role="alert">{errors[s.issue]??'Действие с фото не выполнено. Проверьте доступность или выберите другой файл.'}</p>}
    {!busy&&s.phase!=='unknown'&&s.phase!=='closed'&&<Button tone="quiet" onClick={()=>{if(live())session.photoClear(lease);}}>Очистить выбор фото</Button>}
  </section>;
}
