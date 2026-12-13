import {useLayoutEffect,useRef,useSyncExternalStore} from 'react';
import {Dialog} from '@gravity-ui/uikit';
import {Button,Select} from '../components/controls.js';
import {cashModes,cashPayload,cashRubles} from './client.js';
import type {CashMode} from './client.js';
import type {CashDaySummary} from '../../cash/day-summary.js';
import {privateCashMovementType} from '../../cash/schema.js';
import {ManualPaymentPanel} from './manual-payment-panel.js';
import type {CashSession} from './session.js';
import {QuickSalePage} from '../quick-sale/page.js';
import type {QuickSaleSession} from '../quick-sale/session.js';
import './page.css';
type Actions=CashSession['actions'];
const titles:Record<CashMode,string>={open:'Принять кассу',join:'Помочь без передачи кассы',handover:'Принять передачу кассы',count:'Пересчитать наличные'};
const movementTitles={deposit:'Внесение',withdrawal:'Изъятие',expense:'Расход'};
const stamp=(value:string)=>new Date(value).toLocaleString('ru-RU',{timeZone:'UTC'})+' UTC';
const responsibleLabel=(responsibleId:string|null|undefined,actorId:string)=>responsibleId==null?'Не назначен':responsibleId===actorId?'Вы':'Другой сотрудник';
const paymentLabels={cash:'Наличные',card:'Карта',qr:'QR',transfer:'Переводы'} as const;
const paymentMethods=['cash','card','qr','transfer'] as const;
const payoutLabels={staff:'Сотрудникам',supplier:'Поставщикам',courier:'Курьерам'} as const;
const payoutKinds=['staff','supplier','courier'] as const;

function DayPayouts({payouts}:{payouts:NonNullable<CashDaySummary['payouts']>}){
  const visible=payoutKinds.filter(kind=>payouts[kind]);
  return <section aria-labelledby="cash-payouts-title">
    <h4 id="cash-payouts-title">Исходящие выплаты</h4>
    {!visible.length&&<p className="secondary">Суммы доступны при наличии права просмотра выплат.</p>}
    <div className="cash-facts">{visible.map(kind=>{
      const {registerMinor,otherCashMinor,transferMinor}=payouts[kind]!;
      return <div key={kind}>
        <h5>{payoutLabels[kind]}</h5>
        <dl className="cash-facts">
          <div><dt>Из кассы</dt><dd>{cashRubles(registerMinor)}</dd></div>
          <div><dt>Наличные вне кассы</dt><dd>{cashRubles(otherCashMinor)}</dd></div>
          <div><dt>Переводы</dt><dd>{cashRubles(transferMinor)}</dd></div>
        </dl>
      </div>;
    })}</div>
  </section>;
}

function DaySummary({summary}:{summary:CashDaySummary|undefined}){
  if(!summary)return <p className="secondary">Дневная сводка недоступна. Часовой пояс магазина не задан.</p>;
  return <section aria-labelledby="cash-summary-title">
    <h3 id="cash-summary-title">Сводка за <time dateTime={summary.date}>{summary.date.split('-').reverse().join('.')}</time></h3>
    <p className="secondary">{summary.timeZone}</p>
    <div className="cash-facts">{paymentMethods.map(method=>{
      const {receivedMinor,refundedMinor}=summary.customer[method];
      const movement=method==='cash'||method==='transfer'?summary.internal[method]:null;
      return <div key={method}>
        <h4>{paymentLabels[method]}</h4>
        <dl className="cash-facts">
          <div><dt>Оплаты клиентов</dt><dd>{cashRubles(receivedMinor)}</dd></div>
          <div><dt>Возвраты клиентам</dt><dd>{cashRubles(refundedMinor)}</dd></div>
          {movement&&<>
            <div><dt>Внесения</dt><dd>{cashRubles(movement.depositMinor)}</dd></div>
            <div><dt>Изъятия</dt><dd>{cashRubles(movement.withdrawalMinor)}</dd></div>
            <div><dt>Расходы</dt><dd>{cashRubles(movement.expenseMinor)}</dd></div>
          </>}
        </dl>
      </div>;
    })}</div>
    {summary.payouts?.recorded&&<DayPayouts payouts={summary.payouts}/>}
  </section>;
}
function CashOperation({session}:{session:Actions}){
  const s=useSyncExternalStore(session.subscribe,()=>session.snapshot,()=>session.snapshot),lease=session.lease;
  const heading=useRef<HTMLHeadingElement>(null),result=useRef<HTMLParagraphElement>(null);
  const intent=useRef<{lease:Readonly<object>;source:HTMLElement;focused:HTMLElement|null}|null>(null);
  useLayoutEffect(()=>{const i=intent.current;if(!i)return;if(session.lease!==i.lease){intent.current=null;return;}
    const active=document.activeElement;if(active!==i.source&&active!==document.body&&active!==i.focused){intent.current=null;return;}
    if(!i.source.isConnected||active===document.body||active===i.focused){const target=result.current??heading.current;target?.focus();i.focused=target;}
    if(!s.busy){intent.current=null;return;}const cancel=(event:Event)=>{if(event.target instanceof Node&&!i.source.contains(event.target)&&!i.focused?.contains(event.target))intent.current=null;};
    document.addEventListener('pointerdown',cancel,true);document.addEventListener('focusin',cancel,true);return()=>{document.removeEventListener('pointerdown',cancel,true);document.removeEventListener('focusin',cancel,true);};
  },[session,s]);
  const run=(fn:()=>void)=>{if(lease&&document.activeElement instanceof HTMLElement)intent.current={lease,source:document.activeElement,focused:null};fn();};
  const busy=!!s.busy,locked=['saving','unknown','confirming'].includes(s.phase),current=s.current,mode=s.mode;
  const checked=current&&mode?cashPayload(mode,s.input,current,session.actorId):null;
  const issues:Record<string,string>={unavailable:'Касса недоступна. Повторите чтение явно.',invalid_response:'Не удалось проверить ответ кассы.',stale_base:'Ввод сохранён. Обновите данные кассы перед новой проверкой.',
    unknown:'Результат неизвестен. Повторите ту же операцию; не создавайте новую.',rejected:'Сервер отклонил данные. Ввод сохранён; обновите кассу перед новой проверкой.',invalid_input:'Исправьте отмеченные поля.'};
  return <div className="cash-operation" aria-busy={busy}>
    {s.issue&&<p ref={result} tabIndex={-1} role="alert">{issues[s.issue]??'Не удалось выполнить действие.'}</p>}
    {s.phase==='applied'&&<p ref={result} tabIndex={-1} role="status">Операция сохранена. Ниже — её исторический результат; текущую кассу нужно прочитать отдельно.</p>}
    {s.phase==='conflict'&&<p ref={result} tabIndex={-1} role="alert">Касса изменилась. Обновите данные и подтвердите новую проверку. Повторной записи нет.</p>}
    {s.phase==='saving'&&<p role="status">Сохраняем операцию…</p>}
    {s.phase==='unknown'&&<Button disabled={busy} onClick={()=>run(()=>{void session.retry(lease);})}>Повторить ту же операцию</Button>}
    {s.phase==='rejected'&&<Button tone="secondary" onClick={()=>run(()=>session.back(lease))}>Вернуться к вводу</Button>}
    {!locked&&!current&&s.promptOpen&&<Button disabled={busy} onClick={()=>run(()=>{void session.read(lease);})}>{busy?'Читаем кассу…':'Обновить данные кассы'}</Button>}
    {current&&s.phase==='editing'&&mode&&<form className="cash-form" onSubmit={event=>{event.preventDefault();run(()=>session.prepare(lease));}} noValidate>
      <h3 ref={heading} tabIndex={-1}>{titles[mode]}</h3>
      <label htmlFor="cash-mode">Действие</label><Select id="cash-mode" value={mode} disabled={busy}
        options={cashModes(current,session.actorId).map(value=>({value,label:titles[value]}))} onChange={value=>session.edit(value as CashMode,lease)}/>
      {mode!=='count'&&<div className="cash-field"><label htmlFor="cash-date">Дата вашего рабочего дня</label>
        <input id="cash-date" type="date" value={s.input.declaredWorkDate} disabled={busy} aria-invalid={!!s.errors.declaredWorkDate} aria-describedby={s.errors.declaredWorkDate?'cash-date-error':'cash-date-help'}
          onChange={event=>session.input({declaredWorkDate:event.target.value},lease)}/><p id="cash-date-help" className="secondary">Это выбранный рабочий день, не дата денежной операции.</p>
        {s.errors.declaredWorkDate&&<p className="cash-error" id="cash-date-error">{s.errors.declaredWorkDate}</p>}</div>}
      {mode==='join'?<p>Помощь не передаёт ответственность и не подтверждает фактическую наличность.</p>:<>
        <dl className="cash-facts"><div><dt>Расчётные наличные</dt><dd>{cashRubles(current.expectedMinor)}</dd></div><div><dt>Разница по вводу</dt><dd>{checked?.difference===null||!checked?'Неизвестно':cashRubles(checked.difference)}</dd></div></dl>
        <div className="cash-field"><label htmlFor="cash-actual">Фактически в кассе, ₽</label><input id="cash-actual" inputMode="decimal" autoComplete="off" maxLength={32} value={s.input.actual} disabled={busy}
          aria-invalid={!!s.errors.actual} aria-describedby={s.errors.actual?'cash-actual-error':undefined} onChange={event=>session.input({actual:event.target.value},lease)}/>
          {s.errors.actual&&<p className="cash-error" id="cash-actual-error">{s.errors.actual}</p>}</div>
        <div className="cash-field"><label htmlFor="cash-comment">Комментарий{checked?.difference!==null&&checked?.difference!=='0'&&current.policy?.discrepancyCommentRequired?' — обязателен при расхождении':''}</label>
          <textarea id="cash-comment" maxLength={1000} value={s.input.comment} disabled={busy} aria-invalid={!!s.errors.comment} aria-describedby={s.errors.comment?'cash-comment-error':undefined} onChange={event=>session.input({comment:event.target.value},lease)}/>
          {s.errors.comment&&<p className="cash-error" id="cash-comment-error">{s.errors.comment}</p>}</div>
        {mode==='count'&&current.proposalRequired&&<p>Пересчёт сам по себе не начинает вашу работу и не принимает кассу.</p>}
      </>}
      {s.errors.form&&<p role="alert" className="cash-error">{s.errors.form}</p>}
      <div className="cash-actions"><Button type="submit" disabled={busy}>Проверить данные</Button><Button tone="quiet" disabled={busy} onClick={()=>run(()=>{void session.read(lease);})}>Обновить основу</Button></div>
    </form>}
    {s.phase==='confirming'&&s.proposal&&<section className="cash-review"><h3 ref={heading} tabIndex={-1}>Подтвердите: {titles[s.proposal.mode].toLocaleLowerCase('ru-RU')}</h3>
      <dl className="cash-facts">{s.proposal.mode!=='count'&&<div><dt>Ваш рабочий день</dt><dd>{String(s.proposal.command.payload.declaredWorkDate)}</dd></div>}
        {s.proposal.mode!=='join'&&<><div><dt>Расчётные наличные</dt><dd>{cashRubles(s.proposal.base.expectedMinor)}</dd></div><div><dt>Фактически</dt><dd>{cashRubles(String(s.proposal.command.payload.actualMinor))}</dd></div>
          <div><dt>Расхождение</dt><dd>{s.proposal.base.expectedMinor===null?'Неизвестно':cashRubles(String(BigInt(s.proposal.command.payload.actualMinor as string)-BigInt(s.proposal.base.expectedMinor)))}</dd></div>
          <div><dt>Комментарий</dt><dd>{String(s.proposal.command.payload.comment)||'Без комментария'}</dd></div></>}
      </dl><div className="cash-actions"><Button onClick={()=>run(()=>{void session.confirm(lease);})}>Подтвердить операцию</Button><Button tone="quiet" onClick={()=>run(()=>session.back(lease))}>Вернуться к вводу</Button></div>
    </section>}
    {s.receipt&&<section><h3>Результат операции · версия {s.receipt.version}</h3><p>Ответственный: {responsibleLabel(s.receipt.data.responsibleId,session.actorId)}</p>
      {s.receipt.data.lastCount&&<dl className="cash-facts"><div><dt>Подтверждено при пересчёте</dt><dd>{cashRubles(s.receipt.data.lastCount.actualMinor)}</dd></div><div><dt>Расхождение того пересчёта</dt><dd>{cashRubles(s.receipt.data.lastCount.differenceMinor)}</dd></div><div><dt>Время пересчёта</dt><dd>{stamp(s.receipt.data.lastCount.occurredAt)}</dd></div></dl>}
    </section>}
  </div>;
}
export function CashStartPrompt({session,blocked=false}:{session:Actions;blocked?:boolean}){
  const s=useSyncExternalStore(session.subscribe,()=>session.snapshot,()=>session.snapshot),lease=session.lease,heading=useRef<HTMLHeadingElement>(null),button=useRef<HTMLButtonElement>(null);
  // A slow offer must not open over a confirmation the employee already started.
  useLayoutEffect(()=>{
    if(blocked&&s.promptOpen&&lease)session.defer(lease);
  },[blocked,s.promptOpen,lease,session]);
  if(!lease||!session.canRecord||s.phase==='disposed'||s.phase==='inactive')return null;
  const pending=['saving','unknown'].includes(s.phase),show=s.gate!=='accepted'||pending;
  if(!show)return null;
  const refreshMessage=s.receipt?'Результат операции сохранён отдельно. Проверьте текущую кассу.':'Касса изменилась. Проверьте текущую кассу.';
  return <><div className="cash-need" role="status"><span>{pending?'Кассовая операция ожидает подтверждённого результата.':s.gate==='required'?'Необходимо принять кассу или отметить помощь.':s.gate==='refresh'?refreshMessage:'Проверка кассы ещё не завершена.'}</span>
    <Button ref={button} tone="secondary" disabled={blocked||!!s.busy} onClick={()=>pending?session.showPrompt(lease):s.gate==='unchecked'||s.gate==='refresh'?void session.read(lease):session.showPrompt(lease)}>{s.busy?'Проверяем…':pending?'Показать операцию':s.gate==='required'?'Принять смену':'Проверить кассу'}</Button></div>
    <Dialog open={s.promptOpen&&!blocked} className="cash-start-dialog" modalClassName="cash-start-modal" maxWidth="l" fullWidth data-cm-modal="true" aria-labelledby="cash-start-title" initialFocus={heading} returnFocus={blocked?false:button}
      onClose={()=>session.defer(lease)} contentOverflow="auto"><Dialog.Header as="div" caption={<h2 ref={heading} id="cash-start-title" tabIndex={-1}>Примите смену</h2>}/>
      <Dialog.Body><CashOperation session={session}/></Dialog.Body><Dialog.Footer><Button tone="quiet" onClick={()=>session.defer(lease)}>Позже — перейти к работе</Button></Dialog.Footer></Dialog>
  </>;
}
export function CashPage({session,quickSale=null}:{session:Actions;quickSale?:QuickSaleSession['actions']|null}){
  const s=useSyncExternalStore(session.subscribe,()=>session.snapshot,()=>session.snapshot),lease=session.lease,d=s.current?.snapshot?.data;
  if(!lease)return null;const locked=['saving','unknown','confirming'].includes(s.phase),busy=!!s.busy;
  return <section className="cash-page" aria-label="Касса точки">
    {quickSale&&<QuickSalePage session={quickSale}/>}
    <div className="cash-actions"><Button tone="secondary" disabled={busy||locked} onClick={()=>{void session.read(lease);}}>Обновить текущую кассу</Button>
      <Button tone="quiet" disabled={busy||locked} onClick={()=>{void session.history(lease);}}>История кассы</Button></div>
    {s.current&&<><dl className="cash-facts"><div><dt>Расчётные наличные сейчас</dt><dd className="cash-amount">{cashRubles(s.current.expectedMinor)}</dd></div><div><dt>Период</dt><dd>{d?.period.state==='open'?'Открыт':d?'Закрыт':'Ещё не открыт'}</dd></div>
      <div><dt>Ваша работа</dt><dd>{d?.workday?`${d.workday.declaredWorkDate} · ${d.responsibleId===session.actorId?'Ответственный за кассу':'Помощь'}`:'Не начата'}</dd></div>
      <div><dt>Ответственный</dt><dd>{responsibleLabel(d?.responsibleId,session.actorId)}</dd></div></dl>
      <DaySummary summary={s.current.daySummary}/>
      {session.canRecord&&!locked&&s.phase!=='editing'&&<div className="cash-actions">{cashModes(s.current,session.actorId).map(mode=><Button key={mode} tone="secondary" disabled={busy} onClick={()=>session.edit(mode,lease)}>{titles[mode]}</Button>)}</div>}
    </>}
    {!session.canRecord&&<p className="secondary">Только чтение. Нет права принимать или пересчитывать кассу.</p>}
    {!s.promptOpen&&session.payments?.canOpen&&<ManualPaymentPanel session={session.payments} lease={lease} current={s.current} cashBusy={busy||locked}/>}
    {!s.promptOpen&&<CashOperation session={session}/>}
    {s.history&&<section><h3>История кассы</h3>{!s.history.events.length&&<p>Записей пока нет.</p>}<ol className="cash-history">{s.history.events.map(e=>e.kind===privateCashMovementType?
      <li key={e.version}><strong>Движение с ограниченным доступом</strong></li>:<li key={e.version}><strong>{e.movement?movementTitles[e.movement.kind]:e.kind==='money.fact'?'Денежный факт':e.kind==='cash.work.finish'?'Окончание рабочего дня':titles[e.kind.slice(5) as CashMode]}</strong>
      <span>{stamp(e.occurredAt)} · {e.actorId}</span>{e.count&&<><span>Расчётные: {cashRubles(e.count.expectedMinor)} · Факт: {cashRubles(e.count.actualMinor)} · Разница: {cashRubles(e.count.differenceMinor)}</span><p>{e.count.comment||'Без комментария'}</p></>}
      {e.movement&&<><span>{cashRubles(e.movement.amountMinor)} · {e.movement.method==='cash'?'Наличные':'Перевод'}</span><p>{e.movement.purpose}</p>{e.movement.comment&&<p>{e.movement.comment}</p>}</>}
    </li>)}</ol>
      {s.history.hasMore&&<Button disabled={busy||locked} tone="quiet" onClick={()=>{void session.history(lease,true);}}>Следующие записи</Button>}</section>}
  </section>;
}
