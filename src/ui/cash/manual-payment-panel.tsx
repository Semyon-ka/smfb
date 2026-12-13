import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {Button, Select} from '../components/controls.js';
import {record} from '../../stock/schema.js';
import {uuid, validMinorAmount} from '../../money/schema.js';
import {validWorkDate} from '../../cash/schema.js';
import {accrueManualPayment, recordManualPayment, validAccrual, validPayout} from '../../staff/manual-payments/schema.js';
import type {Command, Data} from '../../platform/commands.js';
import {parseRubles} from '../settings/fields.js';
import {cashRubles} from './client.js';
import type {CashCurrent} from './client.js';
import type {ManualPaymentSession} from './manual-payment-session.js';

type Option = {value: string; label: string};
type Accrual = {id: string; version: number; fromDate: string; throughDate: string; outstandingMinor: string | null};
type Choices = {employees: Option[]; accruals: Accrual[]; next: string | null};
const initialChoices: Choices = {employees: [], accruals: [], next: null};
const sources = {register:'Из кассы', shop:'Средства магазина вне кассы', owner:'Личные средства владельца'} as const;
const methods = {cash:'Наличные', transfer:'Перевод'} as const;
const sourceOptions = Object.entries(sources).map(([value,label])=>({value,label}));
const methodOptions = Object.entries(methods).map(([value,label])=>({value,label}));
const missing = {value:'', label:'Выберите'};

function readOptions(raw: unknown, key: 'employees' | 'accruals'): Partial<Choices> {
  if (!record(raw) || !Array.isArray(raw[key])) throw Error('unavailable');
  if (key === 'employees') return {employees:raw[key].map(item=>{
    if (!record(item) || !uuid(item.id) || typeof item.login !== 'string') throw Error('unavailable');
    return {value:item.id,label:item.login};
  })};
  if(raw.next!==undefined&&raw.next!==null&&!uuid(raw.next)) throw Error('unavailable');
  return {next:typeof raw.next==='string'?raw.next:null,accruals:raw[key].map(item=>{
    if (!record(item) || !uuid(item.id) || !Number.isSafeInteger(item.version) || Number(item.version)<1 ||
      !validWorkDate(item.fromDate) || !validWorkDate(item.throughDate) ||
      item.outstandingMinor!==null && !validMinorAmount(item.outstandingMinor,true)) throw Error('unavailable');
    return {id:item.id,version:Number(item.version),fromDate:item.fromDate,throughDate:item.throughDate,
      outstandingMinor:item.outstandingMinor as string|null};
  })};
}

export function ManualPaymentPanel({session, lease, current, cashBusy}: {
  session:ManualPaymentSession; lease:Readonly<object>; current:CashCurrent|null; cashBusy:boolean;
}) {
  const operation=useSyncExternalStore(session.subscribe,()=>session.snapshot,()=>session.snapshot);
  const admin=session.canAdminister, [open,setOpen]=useState(false), [choices,setChoices]=useState(initialChoices);
  const [employee,setEmployee]=useState(''), [accrualId,setAccrual]=useState('');
  const [after,setAfter]=useState<string|undefined>();
  const [mode,setMode]=useState<'accrual'|'payout'>(admin?'accrual':'payout');
  const [fromDate,setFrom]=useState(''), [throughDate,setThrough]=useState('');
  const [source,setSource]=useState<keyof typeof sources>('register'), [method,setMethod]=useState<keyof typeof methods>('cash');
  const [amount,setAmount]=useState(''), [purpose,setPurpose]=useState(''), [comment,setComment]=useState('');
  const [loading,setLoading]=useState(false), [issue,setIssue]=useState(''), [reload,setReload]=useState(0);
  const heading=useRef<HTMLHeadingElement>(null), review=useRef<HTMLHeadingElement>(null), openButton=useRef<HTMLButtonElement>(null);
  const {phase,command}=operation, locked=['confirming','sending','unknown'].includes(phase);
  const shown=open||locked;
  const wasShown=useRef(false);
  const period=current?.snapshot?.data.period;
  const cashPeriodId=period?.state==='open'&&current?.snapshot?.data.workday&&!current.proposalRequired?period.id:null;
  const cashSource=source==='register';
  const commentRequired=cashSource&&current?.policy?.expenseCommentRequired===true;
  const available=choices.accruals.filter(item=>item.outstandingMinor!=='0');
  const accrual=available.find(item=>item.id===accrualId);
  const canPay=admin||session.canReceiveCash;
  const label=admin?'Начисления и выплаты':'Мои выплаты';

  useEffect(()=>{
    if(shown && !wasShown.current && phase!=='confirming') heading.current?.focus();
    if(!shown && wasShown.current) openButton.current?.focus();
    wasShown.current=shown;
  },[shown,phase]);
  useEffect(()=>{
    if(phase==='unknown') setOpen(true);
    if(phase==='confirming') review.current?.focus();
    if(phase==='saved'||phase==='conflict'){
      if(phase==='saved'){setAmount('');setPurpose('');setComment('');}
      setAfter(undefined);
      setReload(value=>value+1);
    }
  },[phase]);
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    const route=!admin?'mine':employee?'accruals':'employees';
    const key=route==='employees'?'employees':'accruals';
    setLoading(true);setIssue('');
    void session.readOptions(route,lease,controller.signal,route==='mine'?after:employee||undefined).then(raw=>{
      const parsed=readOptions(raw,key);
      if(!controller.signal.aborted) setChoices(current=>{
        if(route==='mine'&&after&&parsed.accruals) {
          const seen=new Set(current.accruals.map(item=>item.id));
          return {...current,...parsed,accruals:[...current.accruals,...parsed.accruals.filter(item=>!seen.has(item.id))]};
        }
        return {...current,...parsed};
      });
    }).catch(()=>{
      if(!controller.signal.aborted){
        if(!after) setChoices(current=>({...current,[key]:[],next:null}));
        setIssue('Не удалось прочитать данные выплат.');
      }
    }).finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return()=>controller.abort();
  },[open,employee,admin,after,lease,session,reload]);

  function prepare(){
    setIssue('');
    const amountMinor=parseRubles(amount.trim());
    if(!amountMinor||!validMinorAmount(amountMinor)||!purpose.trim()){
      setIssue('Укажите положительную сумму и назначение.');return;
    }
    const input=(objectId:string,expectedVersion:number,type:string,payload:Data):Command=>
      ({schemaVersion:1,commandId:crypto.randomUUID(),objectId,expectedVersion,type,payload});
    if(mode==='accrual'){
      const payload={employeeId:employee,fromDate,throughDate:throughDate||fromDate,amountMinor,purpose:purpose.trim()};
      if(!validAccrual(payload)){setIssue('Выберите сотрудника и укажите даты начисления.');return;}
      session.prepare(input(crypto.randomUUID(),0,accrueManualPayment,payload),lease);
      return;
    }
    if(!accrual){setIssue('Выберите непогашенное начисление.');return;}
    if(cashSource&&(!cashPeriodId||cashBusy)){setIssue('Обновите кассу и подтвердите участие в кассовом периоде.');return;}
    if(commentRequired&&!comment.trim()){setIssue('Укажите комментарий к расходу из кассы.');return;}
    const payload={kind:'staff',method:cashSource?'cash':method,source,cashPeriodId:cashSource?cashPeriodId:null,
      amountMinor,purpose:purpose.trim(),comment};
    if(!validPayout(payload)){setIssue('Проверьте реквизиты выплаты.');return;}
    session.prepare(input(accrual.id,accrual.version,recordManualPayment,payload),lease);
  }

  return <section className="cash-operation" aria-labelledby={shown?'manual-payments-title':undefined}>
    {!shown?<div><Button tone="secondary" ref={openButton} onClick={()=>setOpen(true)}>{label}</Button></div>:<>
      <h3 id="manual-payments-title" ref={heading} tabIndex={-1}>{label}</h3>
      {phase==='saved'&&<p role="status">Запись сохранена.</p>}
      {phase==='conflict'&&<p role="alert">Начисление изменилось. Проверьте сумму перед новой записью.</p>}
      {phase==='rejected'&&<p role="alert">Запись отклонена. Проверьте права, сумму и условия кассы.</p>}
      {phase==='sending'&&<p role="status">Сохраняем запись…</p>}
      {phase==='unknown'&&<div className="cash-actions"><p role="alert">Результат сохранения неизвестен.</p>
        <Button onClick={()=>void session.send(lease,true)}>Повторить ту же запись</Button></div>}
      {phase==='confirming'&&command&&<section className="cash-review">
        <h4 ref={review} tabIndex={-1}>{command.type===accrueManualPayment?'Подтвердите начисление':'Подтвердите фактическую выплату'}</h4>
        <dl className="cash-facts">
          <div><dt>Сотрудник</dt><dd>{admin?choices.employees.find(item=>item.value===employee)?.label:'Вы'}</dd></div>
          <div><dt>Сумма</dt><dd>{cashRubles(String(command.payload.amountMinor))}</dd></div>
          <div><dt>Назначение</dt><dd>{String(command.payload.purpose)}</dd></div>
          {command.type===accrueManualPayment?<div><dt>Период</dt><dd>{String(command.payload.fromDate)} — {String(command.payload.throughDate)}</dd></div>:
            <div><dt>Источник</dt><dd>{sources[command.payload.source as keyof typeof sources]} · {methods[command.payload.method as keyof typeof methods]}</dd></div>}
          {command.type===recordManualPayment&&accrual&&<div><dt>Период начисления</dt><dd>{accrual.fromDate} — {accrual.throughDate}</dd></div>}
          {!!command.payload.comment&&<div><dt>Комментарий</dt><dd>{String(command.payload.comment)}</dd></div>}
        </dl>
        <div className="cash-actions"><Button onClick={()=>void session.send(lease)}>Сохранить запись</Button>
          <Button tone="quiet" onClick={()=>{session.back(lease);heading.current?.focus();}}>Вернуться к вводу</Button></div>
      </section>}
      {open&&!locked&&<>
        {loading&&<p role="status">Загружаем начисления…</p>}
        {issue&&<p className="cash-error" role="alert">{issue}</p>}
        {admin&&<div className="cash-field"><label htmlFor="manual-employee">Сотрудник</label>
          <Select id="manual-employee" value={employee} options={[missing,...choices.employees]} disabled={loading}
            onChange={value=>{setEmployee(value);setAccrual('');setChoices(choices=>({...choices,accruals:[]}));}}/></div>}
        {!admin&&choices.accruals.length>0&&<ul className="cash-history">{choices.accruals.map(item=><li key={item.id}>
          <span>{item.fromDate} — {item.throughDate}</span><span>Остаток к выплате {cashRubles(item.outstandingMinor)}</span>
        </li>)}</ul>}
        {!admin&&choices.next&&<div><Button tone="secondary" disabled={loading}
          onClick={()=>{if(after===choices.next)setReload(value=>value+1);else setAfter(choices.next??undefined);}}>
          Показать ещё начисления</Button></div>}
        {!admin&&!loading&&!issue&&choices.accruals.length===0&&<p>Начислений пока нет.</p>}
        {canPay&&(!admin||employee)&&<form className="cash-form" aria-busy={loading}
          onSubmit={event=>{event.preventDefault();prepare();}}>
          {admin&&<div className="cash-field"><label htmlFor="manual-mode">Действие</label>
            <Select id="manual-mode" value={mode} options={[{value:'accrual',label:'Начислить'},{value:'payout',label:'Отметить выплату'}]}
              disabled={loading} onChange={value=>setMode(value==='payout'?'payout':'accrual')}/></div>}
          {mode==='accrual'?<>
            <div className="cash-field"><label htmlFor="manual-from">Начало периода</label>
              <input id="manual-from" type="date" required value={fromDate} onChange={event=>setFrom(event.target.value)}/></div>
            <div className="cash-field"><label htmlFor="manual-through">Конец периода (для нескольких дней)</label>
              <input id="manual-through" type="date" min={fromDate} value={throughDate} onChange={event=>setThrough(event.target.value)}/></div>
          </>:<>
            <div className="cash-field"><label htmlFor="manual-accrual">Начисление</label>
              <Select id="manual-accrual" value={accrual?accrualId:''} options={[missing,...available.map(item=>({
                value:item.id,label:item.fromDate+' — '+item.throughDate+(item.outstandingMinor===null?'':' · '+cashRubles(item.outstandingMinor)),
              }))]} disabled={loading} onChange={setAccrual}/></div>
            {admin&&<div className="cash-field"><label htmlFor="manual-source">Источник денег</label>
              <Select id="manual-source" value={source} options={sourceOptions}
                onChange={value=>{if(Object.hasOwn(sources,value))setSource(value as keyof typeof sources);}}/></div>}
            {admin&&!cashSource&&<div className="cash-field"><label htmlFor="manual-method">Способ выплаты</label>
              <Select id="manual-method" value={method} options={methodOptions}
                onChange={value=>{if(Object.hasOwn(methods,value))setMethod(value as keyof typeof methods);}}/></div>}
            {cashSource&&!cashPeriodId&&<p className="secondary">Для выдачи из кассы сначала подтвердите участие в кассовом периоде.</p>}
          </>}
          <div className="cash-field"><label htmlFor="manual-amount">Сумма, ₽</label>
            <input id="manual-amount" inputMode="decimal" required maxLength={21} value={amount} onChange={event=>setAmount(event.target.value)}/></div>
          <div className="cash-field"><label htmlFor="manual-purpose">Назначение</label>
            <input id="manual-purpose" required maxLength={1000} value={purpose} onChange={event=>setPurpose(event.target.value)}/></div>
          {mode==='payout'&&<div className="cash-field"><label htmlFor="manual-comment">Комментарий{commentRequired?' (обязателен)':''}</label>
            <textarea id="manual-comment" required={commentRequired} maxLength={1000} value={comment} onChange={event=>setComment(event.target.value)}/></div>}
          <div className="cash-actions"><Button type="submit" disabled={loading||mode==='payout'&&(!accrual||cashSource&&(!cashPeriodId||cashBusy))}>Проверить запись</Button></div>
        </form>}
        <div><Button tone="quiet" onClick={()=>{setOpen(false);setChoices(initialChoices);setEmployee('');setAccrual('');setAfter(undefined);
          setAmount('');setPurpose('');setComment('');setFrom('');setThrough('');}}>Закрыть выплаты</Button></div>
      </>}
    </>}
  </section>;
}
