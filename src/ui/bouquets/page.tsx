import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import type {ReactNode} from 'react';
import {Button} from '../components/controls.js';
import {staffFetch} from '../shell/staff-api.js';
import './page.css';

type Policy={documentId:string;version:number};
type Reason={code:string;label:string;requiresComment:boolean};
type ReasonInput={code:string;comment:string};
type Bouquet={id:string;name:string;totalMinor:string};
type Component={lineNumber?:number;productId:string;productName:string;units:number;unit:'piece'|'sheet';lotId:string};
type Details={version:number;data:Bouquet&{components:Component[];materialState:string;canMarkdown?:boolean;purchaseTotalMinor?:string|null;orderTarget?:{orderId:string};priceWarning?:{code:string;message:string}|null;markdown?:{amountMinor:string;reason:string}|null}};
type List={bouquets:Bouquet[];nextAfter:string|null;canEdit:boolean;canAssemble:boolean;canDisassemble:boolean;canReadPriceNotices:boolean;policy:Policy|null;reasons:Reason[]};
type PriceNotice={id:string;name:string;priceMinor:string;referenceTotalMinor:string;createdAt:string};
type PriceNotices={notices:PriceNotice[];hasMore:boolean;nextAfter:string};
type Lot={lotId:string;lotVersion:number;wasAssembled:boolean;available:number;retailPriceMinor:string;receivedAt:string;balanceOrigin?:'opening'|'count_surplus'};
type LotPage={options:Lot[];nextAfter:string|null};
type Edit={kind:'edit';row:Component;lineNumber:number;choice:string;reason:ReasonInput;lots:LotPage|null;price:string;quoted:boolean};
type Disposition={lineNumber:number;component:Component;damaged:string;reason:ReasonInput};
type Disassembly={kind:'disassembly';lines:Disposition[]};
type Markdown={kind:'markdown';amount:string;reason:string};
type Draft=Edit|Disassembly|Markdown;
type Command={schemaVersion:1;commandId:string;type:string;objectId:string;expectedVersion:number;payload:object};
type Pending={path:string;body:Command;confirmed?:boolean};
type Job=(signal:AbortSignal)=>Promise<unknown>;
type Run=(job:Job,handle?:(failure:unknown,signal:AbortSignal)=>Promise<void>|void)=>Promise<void>;
export type BouquetAttemptOwner={pending:Pending|null};

const root='/bouquets/assembly';
const priceNoticesError='Не удалось загрузить цены ниже закупки. Повторите запрос.';
const blankReason=():ReasonInput=>({code:'',comment:''});
const lotKey=(lot:Lot)=>`${lot.lotId}:${lot.wasAssembled?'1':'0'}`;
const receiptDate=new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeZone:'UTC'});
const lotLabel=(lot:Lot)=>`${lot.wasAssembled?'Уже были в сборке':'Не были в сборке'} · ${lot.balanceOrigin==='opening'?'Первичная ревизия':lot.balanceOrigin==='count_surplus'?'Излишек при сверке':'от'} ${receiptDate.format(new Date(lot.receivedAt))} · ${lot.available} · ${rubles(lot.retailPriceMinor)} ₽ · партия ${lot.lotId.slice(-6)}`;
function rubles(minor:string){const value=BigInt(minor);return `${value/100n},${String(value%100n).padStart(2,'0')}`;}
function minor(value:string){
  const match=/^(\d{1,17})(?:[,.](\d{1,2}))?$/.exec(value.trim());
  if(!match)return null;
  const cents=BigInt(match[1]!)*100n+BigInt((match[2]??'').padEnd(2,'0'));
  return cents<=9223372036854775807n?cents.toString():null;
}
function reasonComplete(reasons:Reason[],input:ReasonInput){
  const selected=reasons.find(reason=>reason.code===input.code);
  return !!selected&&(!selected.requiresComment||input.comment.trim().length>0);
}

class RequestFailure extends Error {
  constructor(readonly status:number){super('BOUQUET_REQUEST_FAILED');}
}
async function request<T>(path:string,signal:AbortSignal,body?:object,headers?:Record<string,string>):Promise<T>{
  const response=await staffFetch(path,{signal:AbortSignal.any([signal,AbortSignal.timeout(15000)]),
    ...(headers?{headers}:{}),
    ...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  if(!response.ok)throw new RequestFailure(response.status);
  return await response.json() as T;
}

const readDetails=(id:string,signal:AbortSignal)=>request<Details>(root+'/'+id,signal,undefined,
  {'x-smfb-bouquet-view':'markdown-v1'});

function ReasonFields({reasons,value,change,disabled,prefix}:{reasons:Reason[];value:ReasonInput;change:(value:ReasonInput)=>void;disabled:boolean;prefix:string}){
  const chosen=reasons.find(reason=>reason.code===value.code);
  return <div className="bouquet-reason">
    <label htmlFor={`${prefix}-reason`}>Причина списания</label>
    <select id={`${prefix}-reason`} value={value.code} disabled={disabled} onChange={event=>change({code:event.currentTarget.value,comment:''})}>
      <option value="">Выберите причину</option>{reasons.map(reason=><option key={reason.code} value={reason.code}>{reason.label}</option>)}
    </select>
    {chosen&&<label>Комментарий{chosen.requiresComment?' (обязательный)':''}
      <textarea value={value.comment} maxLength={1000} required={chosen.requiresComment} disabled={disabled}
        onChange={event=>change({...value,comment:event.currentTarget.value})}/></label>}
  </div>;
}

function BouquetDialog({locked,cancel,children,visible=true}:{locked:boolean;cancel:()=>void;children:ReactNode;visible?:boolean}){
  const dialog=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const element=dialog.current;if(!element||!visible)return;
    element.showModal();element.querySelector('h3')?.focus();
    return ()=>element.close();
  },[visible]);
  return <dialog className="bouquet-dialog" ref={dialog} aria-labelledby="bouquet-operation" onCancel={event=>{
    event.preventDefault();if(!locked)cancel();
  }}>{children}</dialog>;
}

type Product={id:string;name:string;unit:'piece'|'sheet'|null};
type Catalog={products:Product[];hasMore:boolean};
type Kind='flower'|'greenery'|'packaging';
type BuildLine={lot:Lot;product:Product;units:number;kind:Kind};

function BuildForm({run,locked,confirm,cancel,error,visible}:{run:Run;locked:boolean;confirm:(composition:object)=>void;cancel:()=>void;error:string;visible:boolean}){
  const [name,setName]=useState(''),[description,setDescription]=useState(''),[price,setPrice]=useState('0');
  const [packagingRecorded,setPackagingRecorded]=useState(false),[includesPackaging,setIncludesPackaging]=useState(false);
  const [query,setQuery]=useState(''),[catalog,setCatalog]=useState<Catalog|null>(null),[product,setProduct]=useState<Product|null>(null);
  const [lots,setLots]=useState<LotPage|null>(null),[choice,setChoice]=useState(''),[units,setUnits]=useState('1'),[kind,setKind]=useState<Kind>('flower');
  const [lines,setLines]=useState<BuildLine[]>([]),[preview,setPreview]=useState<{totalMinor:string;priceWarning?:{code:string}|null}|null>(null);
  useEffect(()=>{if(error)setPreview(null);},[error]);
  const chosen=lots?.options.find(lot=>lotKey(lot)===choice);
  const canAdd=product&&chosen&&/^\d+$/.test(units)&&Number(units)>0&&Number(units)<=chosen.available&&lines.length<100&&
    !lines.some(line=>lotKey(line.lot)===choice)&&(kind!=='packaging'||packagingRecorded);
  const ready=!!name.trim()&&!!description.trim()&&minor(price)!==null&&lines.length>0&&(packagingRecorded||lines.every(line=>line.kind!=='packaging'));
  const composition=()=>({name,repeatOf:null,packagingRecorded,decoration:{description,priceMinor:minor(price),includesPackaging},
    components:lines.map(line=>({lotId:line.lot.lotId,lotVersion:line.lot.lotVersion,wasAssembled:line.lot.wasAssembled,units:line.units,kind:line.kind}))});

  function search(afterId=''){
    if(!afterId){setProduct(null);setLots(null);setChoice('');}
    void run(async signal=>{
      const page=await request<Catalog>('/stock/requests/catalog',signal,{query,afterId});
      if(!signal.aborted)setCatalog(previous=>afterId&&previous?{...page,products:[...previous.products,...page.products]}:page);
    });
  }
  function options(item:Product,after?:string){
    if(!after){setProduct(item);setLots(null);setChoice('');setUnits('1');setKind(item.unit==='sheet'?'packaging':'flower');}
    void run(async signal=>{
      const page=await request<LotPage>(`${root}/material-options/${item.id}${after?`?after=${encodeURIComponent(after)}`:''}`,signal);
      if(!signal.aborted)setLots(previous=>after&&previous?{...page,options:[...previous.options,...page.options]}:page);
    });
  }
  return <BouquetDialog locked={false} cancel={cancel} visible={visible}><form className="bouquet-form" onSubmit={event=>{
    event.preventDefault();if(!ready)return;
    if(preview){confirm(composition());return;}
    void run(async signal=>{const result=await request<{totalMinor:string;priceWarning?:{code:string}|null}>(root+'/preview',signal,composition());
      if(!signal.aborted)setPreview(result);});
  }}>
    <h3 id="bouquet-operation" tabIndex={-1}>Новый букет</h3>
    {error&&<p role="alert" className="bouquet-message">{error}</p>}
    <label>Название<input id="bouquet-build-name" value={name} maxLength={200} disabled={locked} onChange={event=>{setName(event.currentTarget.value);setPreview(null);}}/></label>
    <label>Цветы и материалы<input id="bouquet-build-search" value={query} maxLength={200} disabled={locked} onChange={event=>{setQuery(event.currentTarget.value);setCatalog(null);setProduct(null);setLots(null);setChoice('');}}/></label>
    <Button tone="secondary" disabled={locked} onClick={()=>search()}>Найти материал</Button>
    {catalog&&<div className="bouquet-actions">{catalog.products.filter(item=>item.unit!==null).map(item=>
      <Button tone="quiet" key={item.id} disabled={locked} aria-pressed={product?.id===item.id} onClick={()=>options(item)}>{item.name}</Button>)}
      {!catalog.products.some(item=>item.unit!==null)&&<p>Материалы не найдены.</p>}
      {catalog.hasMore&&<Button tone="quiet" disabled={locked} onClick={()=>search(catalog.products.at(-1)!.id)}>Ещё материалы</Button>}</div>}
    {product&&lots&&<fieldset><legend>{product.name}</legend>
      <label>Партия материала<select id="bouquet-build-lot" value={choice} disabled={locked} onChange={event=>setChoice(event.currentTarget.value)}>
        <option value="">Выберите партию</option>{lots.options.map(lot=><option value={lotKey(lot)} key={lotKey(lot)}>{lotLabel(lot)}</option>)}
      </select></label>
      {!lots.options.length&&<p>Доступных остатков нет.</p>}
      {lots.nextAfter&&<Button tone="quiet" disabled={locked} onClick={()=>options(product,lots.nextAfter!)}>Ещё партии</Button>}
      <label>Количество<input type="number" min={1} max={chosen?.available} step={1} value={units} disabled={locked} onChange={event=>setUnits(event.currentTarget.value)}/></label>
      <label>В составе<select value={kind} disabled={locked} onChange={event=>setKind(event.currentTarget.value as Kind)}>
        <option value="flower">Цветы</option><option value="greenery">Зелень</option><option value="packaging">Упаковка</option>
      </select></label>
      <Button tone="secondary" disabled={locked||!canAdd} onClick={()=>{
        if(!canAdd||!chosen)return;
        setLines([...lines,{lot:chosen,product,units:Number(units),kind}]);setChoice('');setPreview(null);
      }}>Добавить в состав</Button>
    </fieldset>}
    {lines.length>0&&<ul className="bouquet-list">{lines.map(line=><li key={lotKey(line.lot)}>
      <span>{line.product.name} · {line.units} {line.product.unit==='sheet'?'лист.':'шт.'}{line.lot.wasAssembled?' · Уже были в сборке':''}</span>
      <Button tone="quiet" disabled={locked} aria-label={`Убрать: ${line.product.name}`} onClick={()=>{setLines(lines.filter(item=>item!==line));setPreview(null);}}>Убрать</Button>
    </li>)}</ul>}
    <label className="bouquet-check"><input type="checkbox" checked={packagingRecorded} disabled={locked}
      onChange={event=>{setPackagingRecorded(event.currentTarget.checked);setPreview(null);}}/>Упаковка учтена</label>
    <label className="bouquet-check"><input type="checkbox" checked={includesPackaging} disabled={locked}
      onChange={event=>{setIncludesPackaging(event.currentTarget.checked);setPreview(null);}}/>Упаковка входит в цену оформления</label>
    <label>Оформление<input id="bouquet-build-description" value={description} maxLength={1000} disabled={locked} onChange={event=>{setDescription(event.currentTarget.value);setPreview(null);}}/></label>
    <label>Цена оформления, ₽<input value={price} inputMode="decimal" disabled={locked} onChange={event=>{setPrice(event.currentTarget.value);setPreview(null);}}/></label>
    {preview&&<p role="status">
      Цена букета: <strong>{rubles(preview.totalMinor)} ₽</strong>
      {preview.priceWarning?.code==='bouquet_price_below_purchase'&&' · Низкая цена'}
      {preview.priceWarning?.code==='purchase_incomplete'&&' · Сравнение с закупкой не выполнено: известна не вся стоимость материалов.'}
    </p>}
    <div className="bouquet-actions"><Button type="submit" disabled={locked||!ready}>{preview?'Подтвердить сборку':'Рассчитать цену'}</Button>
      <Button tone="quiet" onClick={cancel}>Отмена</Button></div>
  </form></BouquetDialog>;
}

export function BouquetsPage({owner,canReadPurchase,isCurrent,onAccessLost}:{owner:BouquetAttemptOwner;canReadPurchase:boolean;isCurrent:()=>boolean;onAccessLost:()=>void}){
  const [list,setList]=useState<List|null>(null),[selected,setSelected]=useState<Details|null>(null);
  const [draft,setDraft]=useState<Draft|null>(null),[pending,setPending]=useState<Pending|null>(owner.pending);
  const [createOpen,setCreateOpen]=useState(false);
  const [noticesOpen,setNoticesOpen]=useState(false),[priceNotices,setPriceNotices]=useState<PriceNotices|null>(null);
  const [busy,setBusy]=useState(true),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const running=useRef<AbortController|null>(null),detailHeading=useRef<HTMLHeadingElement>(null);

  const run:Run=async(work,handle)=>{
    if(running.current||!isCurrent())return;
    const controller=new AbortController();running.current=controller;setBusy(true);setError('');
    try{await work(controller.signal);}
    catch(failure){
      if(controller.signal.aborted||!isCurrent())return;
      if(failure instanceof RequestFailure&&[401,403].includes(failure.status)){
        setPriceNotices(null);setNoticesOpen(false);onAccessLost();
      }
      else if(handle)await handle(failure,controller.signal);
      else setError('Данные не загрузились. Повторите запрос.');
    }finally{
      if(running.current===controller){running.current=null;setBusy(false);}
    }
  };
  async function loadList(signal:AbortSignal,after?:string){
    const result=await request<List>(root+'/storefront'+(after?`?after=${encodeURIComponent(after)}`:''),signal);
    if(!signal.aborted&&isCurrent()){
      setList(previous=>after&&previous?{...result,bouquets:[...previous.bouquets,...result.bouquets]}:result);
      if(!result.canReadPriceNotices){setPriceNotices(null);setNoticesOpen(false);}
    }
    return result;
  }
  async function readPriceNotices(signal:AbortSignal,after?:string){
    const result=await request<PriceNotices>(root+'/price-notices'+(after?`?after=${encodeURIComponent(after)}`:''),signal);
    if(!signal.aborted&&isCurrent())setPriceNotices(previous=>after&&previous?{...result,notices:[...previous.notices,...result.notices]}:result);
  }
  function loadPriceNotices(after?:string){
    void run(signal=>readPriceNotices(signal,after),()=>setError(priceNoticesError));
  }
  useEffect(()=>{
    void run(signal=>loadList(signal));
    return ()=>{running.current?.abort();running.current=null;};
  },[]);
  useEffect(()=>{if(selected)detailHeading.current?.focus();},[selected?.data.id]);

  function open(id:string){
    setDraft(null);setSelected(null);setNotice('');
    void run(async signal=>{
      const result=await readDetails(id,signal);
      if(!signal.aborted)setSelected(result);
    });
  }
  async function loadLots(edit:Edit,after?:string){
    await run(async signal=>{
      const page=await request<LotPage>(`${root}/material-options/${edit.row.productId}${after?`?after=${encodeURIComponent(after)}`:''}`,signal);
      if(!signal.aborted)setDraft(previous=>previous?.kind==='edit'?{...previous,lots:{...page,
        options:after&&previous.lots?[...previous.lots.options,...page.options]:page.options}}:previous);
    });
  }
  function editComponent(row:Component,index:number){
    const edit:Edit={kind:'edit',row,lineNumber:row.lineNumber??index,choice:'',reason:blankReason(),lots:null,price:'',quoted:false};
    setNotice('');setDraft(edit);void loadLots(edit);
  }
  function disassemble(){
    if(!selected)return;
    setNotice('');setDraft({kind:'disassembly',lines:selected.data.components.map((component,index)=>
      ({component,lineNumber:component.lineNumber??index,damaged:'0',reason:blankReason()}))});
  }
  function editPayload(edit:Edit){
    const lot=edit.lots?.options.find(option=>lotKey(option)===edit.choice);
    return {lineNumber:edit.lineNumber,writeOffReason:edit.reason,policy:list?.policy,
      replacement:lot?{lotId:lot.lotId,lotVersion:lot.lotVersion,wasAssembled:lot.wasAssembled}:null};
  }
  function quote(edit:Edit){
    if(!selected)return;
    const details=selected;
    void run(async signal=>{
      const result=await request<{suggestedTotalMinor:string;version:number}>(`/bouquets/component-edit/${details.data.id}/preview`,signal,editPayload(edit));
      if(result.version!==details.version){setError('Состав уже изменился. Откройте букет заново.');return;}
      if(!signal.aborted)setDraft({...edit,quoted:true,price:rubles(result.suggestedTotalMinor)});
    },()=>setError('Не удалось рассчитать цену. Проверьте выбранную партию и причину списания.'));
  }
  function send(command:Pending){
    if(running.current||!isCurrent()||(owner.pending&&owner.pending!==command))return;
    owner.pending=command;setPending(command);
    const refreshNotices=noticesOpen&&canReadPurchase&&list?.canReadPriceNotices;
    let refreshingNotices=false;
    void run(async signal=>{
      const dismantled=command.body.type==='bouquet.disassemble';
      if(!command.confirmed){
        const result=await request<Details&{commandId:string;objectId:string;outcome:string}>(command.path,signal,command.body);
        if(result.commandId!==command.body.commandId||result.objectId!==command.body.objectId||result.version!==command.body.expectedVersion+1||
          result.outcome!=='applied'||result.data?.id!==command.body.objectId||result.data.materialState!==(dismantled?'disassembled':'assembled'))throw new Error('BOUQUET_RECEIPT_MISMATCH');
        if(signal.aborted||!isCurrent())return;
        command.confirmed=true;
      }
      if(refreshNotices)setPriceNotices(null);
      const fresh=dismantled?null:await readDetails(command.body.objectId,signal);
      const storefront=await loadList(signal);
      if(signal.aborted||!isCurrent())return;
      owner.pending=null;setPending(null);setDraft(null);setCreateOpen(false);
      setNotice(dismantled?'Букет разобран.':command.body.type==='bouquet.assembly.confirm'?'Букет собран.':
        command.body.type==='bouquet.price.markdown'?'Уценка сохранена.':'Состав и цена сохранены.');setSelected(fresh);
      if(refreshNotices&&storefront.canReadPriceNotices){
        refreshingNotices=true;
        await readPriceNotices(signal);
      }
    },failure=>{
      if(refreshingNotices)setError(priceNoticesError);
      else if(command.confirmed)setError('Сохранение подтверждено. Обновите данные букета.');
      else if(failure instanceof RequestFailure&&[400,404,409].includes(failure.status)){
        owner.pending=null;setPending(null);
        if(failure.status===409){setDraft(null);setSelected(null);setError('Букет уже изменился. Откройте его заново.');}
        else setError(command.body.type==='bouquet.price.markdown'?'Уценка не сохранена. Проверьте сумму и причину.':
          'Изменения не сохранены. Проверьте состав, партии и причины списания.');
      }else setError('Ответ о сохранении не получен. Проверьте результат повтором той же команды.');
    });
  }
  function save(type:string,path:string,payload:object){
    if(!selected||running.current||owner.pending)return;
    send({path,body:{schemaVersion:1,commandId:crypto.randomUUID(),type,objectId:selected.data.id,expectedVersion:selected.version,payload}});
  }
  function lineChange(line:Disposition){
    setDraft(previous=>previous?.kind==='disassembly'?{...previous,lines:previous.lines.map(item=>item.lineNumber===line.lineNumber?line:item)}:previous);
  }
  function cancelDraft(){
    if(owner.pending)return;
    running.current?.abort();setDraft(null);setError('');requestAnimationFrame(()=>detailHeading.current?.focus());
  }
  function cancelCreation(){
    if(owner.pending)return;
    running.current?.abort();setCreateOpen(false);setError('');
  }

  const reasons=list?.reasons??[],active=selected?.data.materialState==='assembled',locked=busy||!!pending;
  const priceWarning=selected?.data.priceWarning;
  const priceWarningText=priceWarning?.code==='bouquet_price_below_purchase'?'Низкая цена букета.':
    priceWarning?.code==='purchase_incomplete'?priceWarning.message:null;
  const canChangeAssembly=active&&!selected?.data.orderTarget&&!draft;
  const editReady=draft?.kind==='edit'&&draft.choice!==''&&reasonComplete(reasons,draft.reason)&&!!list?.policy;
  const editPrice=draft?.kind==='edit'&&draft.quoted?minor(draft.price):null;
  const zeroAfterMarkdown=!!selected?.data.markdown&&editPrice==='0';
  const canConfirmEdit=editReady&&!locked&&editPrice!==null&&!zeroAfterMarkdown;
  const validDisposition=draft?.kind==='disassembly'&&draft.lines.every(line=>/^\d+$/.test(line.damaged)&&Number(line.damaged)<=line.component.units&&
    (Number(line.damaged)===0||!!list?.policy&&reasonComplete(reasons,line.reason)));
  const markdownAmount=draft?.kind==='markdown'?minor(draft.amount):null;
  const markdownReady=selected?.data.canMarkdown===true&&draft?.kind==='markdown'&&markdownAmount!==null&&BigInt(markdownAmount)>0n&&
    BigInt(markdownAmount)<BigInt(selected.data.totalMinor)&&draft.reason.trim().length>0;
  const dialogOpen=!!draft&&!pending;
  const creationDialog=createOpen&&!pending;

  return <div className="bouquet-workspace" aria-busy={busy}>
    {notice&&<p role="status" className="bouquet-message">{notice}</p>}
    {error&&!dialogOpen&&!creationDialog&&<p role="alert" className="bouquet-message">{error}</p>}
    {pending&&!error&&<p role="status" className="bouquet-message">Ожидается подтверждение сохранения.</p>}
    {pending&&<Button disabled={busy} onClick={()=>send(pending)}>{pending.confirmed?'Обновить данные':'Повторить сохранение'}</Button>}
    <section className="bouquet-panel" aria-labelledby="bouquet-list">
      <div className="bouquet-title"><h2 id="bouquet-list">Готовые букеты</h2>
        {list?.canAssemble&&<Button disabled={locked} onClick={()=>{setCreateOpen(true);setDraft(null);setError('');setNotice('');}}>Собрать букет</Button>}</div>
      {createOpen&&<BuildForm run={run} locked={locked} error={error} visible={creationDialog} cancel={cancelCreation} confirm={composition=>{
        if(locked)return;
        send({path:root+'/commands',body:{schemaVersion:1,commandId:crypto.randomUUID(),type:'bouquet.assembly.confirm',objectId:crypto.randomUUID(),expectedVersion:0,
          payload:{composition,confirmComposition:true}}});
      }}/>}
      {list?<>
        {list.bouquets.length?<ul className="bouquet-list">{list.bouquets.map(bouquet=><li key={bouquet.id}>
          <Button tone="quiet" disabled={locked} aria-pressed={selected?.data.id===bouquet.id} onClick={()=>open(bouquet.id)}>{bouquet.name}</Button>
          <span>{rubles(bouquet.totalMinor)} ₽</span></li>)}</ul>:<p className="secondary">В этой точке пока нет готовых букетов.</p>}
        {list.nextAfter&&<Button tone="secondary" disabled={locked} onClick={()=>void run(signal=>loadList(signal,list.nextAfter!))}>Ещё букеты</Button>}
      </>:busy?<p role="status">Загружаем букеты…</p>:<Button tone="secondary" onClick={()=>void run(signal=>loadList(signal))}>Обновить список</Button>}
    </section>
    {canReadPurchase&&list?.canReadPriceNotices&&<section className="bouquet-panel" aria-labelledby="bouquet-price-notices">
      <div className="bouquet-title"><h2 id="bouquet-price-notices">Цены ниже закупки</h2>
        <Button tone="secondary" disabled={locked} aria-expanded={noticesOpen} onClick={()=>{
          if(noticesOpen){setNoticesOpen(false);return;}
          setPriceNotices(null);setNoticesOpen(true);loadPriceNotices();
        }}>{noticesOpen?'Скрыть':'Показать'}</Button></div>
      {noticesOpen&&<>{priceNotices?<>{priceNotices.notices.length?<ul className="bouquet-list">
        {priceNotices.notices.map(item=><li key={item.id}><span>{item.name} · {rubles(item.priceMinor)} ₽ · закупка {rubles(item.referenceTotalMinor)} ₽
          {item.createdAt? ` · ${new Date(item.createdAt).toLocaleString('ru-RU')}`:''}</span></li>)}</ul>:<p>Таких букетов пока нет.</p>}
        <div className="bouquet-actions"><Button tone="quiet" disabled={locked} onClick={()=>loadPriceNotices()}>Обновить</Button>
          {priceNotices.hasMore&&<Button tone="quiet" disabled={locked} onClick={()=>loadPriceNotices(priceNotices.nextAfter)}>Ещё</Button>}</div>
      </>:busy?<p role="status">Загружаем цены…</p>:<Button tone="secondary" disabled={locked} onClick={()=>loadPriceNotices()}>Повторить</Button>}</>}
    </section>}
    {selected&&<section className="bouquet-panel" aria-labelledby="bouquet-details">
      <div className="bouquet-title"><h2 id="bouquet-details" ref={detailHeading} tabIndex={-1}>{selected.data.name}</h2><strong>{rubles(selected.data.totalMinor)} ₽</strong></div>
      {canReadPurchase&&typeof selected.data.purchaseTotalMinor==='string'&&/^(0|[1-9]\d*)$/.test(selected.data.purchaseTotalMinor)&&
        <p>Закупочная стоимость: {rubles(selected.data.purchaseTotalMinor)} ₽</p>}
      {!active?<p role="status">Букет разобран.</p>:<>
        {priceWarningText&&<p role="status">{priceWarningText}</p>}
        <ul className="bouquet-list">{selected.data.components.map((row,index)=><li key={row.lineNumber??index}>
          <span>{row.productName} · {row.units} {row.unit==='sheet'?'лист.':'шт.'}</span>
          {canChangeAssembly&&list?.canEdit&&list.policy&&<Button tone="secondary" disabled={locked} aria-label={`Изменить: ${row.productName}`} onClick={()=>editComponent(row,index)}>Изменить</Button>}
        </li>)}</ul>
        {canChangeAssembly&&<div className="bouquet-actions">
          {selected.data.canMarkdown===true&&<Button tone="secondary" disabled={locked} onClick={()=>{
            setNotice('');setError('');setDraft({kind:'markdown',amount:'',reason:''});
          }}>Уценить букет</Button>}
          {list?.canDisassemble&&<Button tone="secondary" disabled={locked} onClick={disassemble}>Разобрать букет</Button>}
        </div>}
      </>}
      {dialogOpen&&draft?.kind==='markdown'&&<BouquetDialog locked={!!pending} cancel={cancelDraft}><form className="bouquet-form" onSubmit={event=>{
        event.preventDefault();
        if(markdownReady)save('bouquet.price.markdown','/bouquets/markdown/commands',{amountMinor:markdownAmount,reason:draft.reason.trim()});
      }}>
        <h3 id="bouquet-operation" tabIndex={-1}>Уценить букет</h3>
        {error&&<p role="alert" className="bouquet-message">{error}</p>}
        <p>Текущая цена: {rubles(selected.data.totalMinor)} ₽</p>
        <label>Сумма уценки, ₽<input inputMode="decimal" value={draft.amount} disabled={locked}
          onChange={event=>setDraft({...draft,amount:event.currentTarget.value})}/></label>
        <label>Причина<textarea value={draft.reason} maxLength={1000} required disabled={locked}
          onChange={event=>setDraft({...draft,reason:event.currentTarget.value})}/></label>
        {markdownReady&&<p role="status">Новая цена: <strong>{rubles((BigInt(selected.data.totalMinor)-BigInt(markdownAmount!)).toString())} ₽</strong></p>}
        <div className="bouquet-actions"><Button type="submit" disabled={locked||!markdownReady}>Подтвердить уценку</Button>
          <Button tone="quiet" onClick={cancelDraft}>Отмена</Button></div>
      </form></BouquetDialog>}
      {dialogOpen&&draft?.kind==='edit'&&<BouquetDialog locked={!!pending} cancel={cancelDraft}><form className="bouquet-form" onSubmit={event=>{event.preventDefault();
        if(canConfirmEdit)save('bouquet.component.replace','/bouquets/component-edit/commands',{...editPayload(draft),confirmedTotalMinor:editPrice});
      }}>
        <h3 id="bouquet-operation" tabIndex={-1}>Изменение компонента</h3>
        {error&&<p role="alert" className="bouquet-message">{error}</p>}
        <label>Действие · {draft.row.productName}
          <select value={draft.choice} disabled={locked} onChange={event=>setDraft({...draft,choice:event.currentTarget.value,quoted:false})}>
            <option value="">Выберите действие</option><option value="remove">Списать без замены</option>
            {draft.lots?.options.map(lot=><option value={lotKey(lot)} key={lotKey(lot)}>{lotLabel(lot)}</option>)}
          </select>
        </label>
        {!draft.lots&&!busy&&<Button tone="secondary" disabled={locked} onClick={()=>void loadLots(draft)}>Загрузить партии</Button>}
        {draft.lots?.nextAfter&&<Button tone="quiet" disabled={locked} onClick={()=>void loadLots(draft,draft.lots?.nextAfter??undefined)}>Ещё партии</Button>}
        <ReasonFields reasons={reasons} value={draft.reason} change={reason=>setDraft({...draft,reason,quoted:false})} disabled={locked} prefix="bouquet-edit"/>
        {draft.quoted&&<label>Итоговая цена, ₽<input inputMode="decimal" value={draft.price} disabled={locked}
          aria-invalid={zeroAfterMarkdown||undefined} aria-describedby={zeroAfterMarkdown?'bouquet-edit-price-error':undefined}
          onChange={event=>setDraft({...draft,price:event.currentTarget.value})}/></label>}
        {zeroAfterMarkdown&&<p id="bouquet-edit-price-error" role="alert" className="bouquet-message">Укажите итоговую цену от 0,01 ₽ для уценённого букета.</p>}
        <div className="bouquet-actions">
          {draft.quoted?<Button type="submit" disabled={!canConfirmEdit}>Подтвердить изменение</Button>
            :<Button disabled={locked||!editReady} onClick={()=>quote(draft)}>Рассчитать цену</Button>}
          <Button tone="quiet" onClick={cancelDraft}>Отмена</Button>
        </div>
      </form></BouquetDialog>}
      {dialogOpen&&draft?.kind==='disassembly'&&<BouquetDialog locked={!!pending} cancel={cancelDraft}><form className="bouquet-form" onSubmit={event=>{
        event.preventDefault();if(!validDisposition)return;
        const components=draft.lines.map(line=>({lineNumber:line.lineNumber,returnUnits:line.component.units-Number(line.damaged),
          writeOffUnits:Number(line.damaged),writeOffReason:Number(line.damaged)>0?line.reason:null}));
        save('bouquet.disassemble','/bouquets/disassembly/commands',{confirmDisassembly:true,components,policy:components.some(line=>line.writeOffUnits>0)?list?.policy:null});
      }}>
        <h3 id="bouquet-operation" tabIndex={-1}>Разбор букета</h3>
        {error&&<p role="alert" className="bouquet-message">{error}</p>}
        <p>Пригодные компоненты вернутся в свои партии.</p>
        {!list?.policy&&<p>Списание недоступно. Можно вернуть весь состав.</p>}
        {draft.lines.map(line=><fieldset key={line.lineNumber}>
          <legend>{line.component.productName} · {line.component.units}</legend>
          {list?.policy?<label>Списать<input type="number" min={0} max={line.component.units} step={1} value={line.damaged} disabled={locked}
            onChange={event=>lineChange({...line,damaged:event.currentTarget.value})}/></label>:null}
          <p>Вернуть: {/^\d+$/.test(line.damaged)&&Number(line.damaged)<=line.component.units?line.component.units-Number(line.damaged):'—'}</p>
          {Number(line.damaged)>0&&<ReasonFields reasons={reasons} value={line.reason} change={reason=>lineChange({...line,reason})} disabled={locked} prefix={`bouquet-line-${line.lineNumber}`}/>}
        </fieldset>)}
        <div className="bouquet-actions"><Button type="submit" disabled={locked||!validDisposition}>Подтвердить разбор</Button>
          <Button tone="quiet" onClick={cancelDraft}>Отмена</Button></div>
      </form></BouquetDialog>}
    </section>}
  </div>;
}
