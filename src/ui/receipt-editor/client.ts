import type { Command, Data } from '../../platform/commands.js';
import { isUuid, money, parseProduct, quantity, record, timestamp, MAX_QUANTITY } from '../../stock/schema.js';
import type { Product } from '../../stock/schema.js';
import { validReceipt, validCorrection } from '../../stock/receipts/schema.js';
import { parseRubles } from '../settings/fields.js';

export type CatalogItem = Readonly<{ id: string; name: string; unit: Product['unit'] }>;
export type ReceiptReason = Readonly<{ code: string; label: string; requiresComment: boolean }>;
export type ReceiptOptions = Readonly<{ configured: boolean; policy: Readonly<{ documentId: string; version: number }> | null; stockWriteOff: readonly ReceiptReason[] }>;
export type ReceiptData = Readonly<{ id: string; lotId: string; productId: string; product: Product & { id: string; createdAt: string };
  receivedAt: string; quantity: Data; receivedUnits: number; goodUnits: number; defectUnits: number;
  defectReason: (ReceiptReason & { comment: string }) | null; policy: ReceiptOptions['policy']; retailPriceMinor: string;
  purchasePriceMinor?: string | null; actorId: string; commandId: string; createdAt: string; receiptVersion: number }>;
export type ReceiptSnapshot = Readonly<{ version: number; data: ReceiptData }>;
export type ReceiptProposal=Readonly<{command:Command;body:string;base?:ReceiptSnapshot}>;
export type ReceiptEvent = Readonly<{ version: number; lotVersion: number; action: 'confirmed' | 'corrected'; actorId: string; commandId: string; occurredAt: string; data: ReceiptData;
  old?: QuantityFacts; new?: QuantityFacts; correctionReason?: ReceiptReason & { comment: string } }>;
export type QuantityFacts = Pick<ReceiptData, 'quantity' | 'receivedUnits' | 'goodUnits' | 'defectUnits' | 'defectReason' | 'policy'>;
export type CorrectionOptions = ReceiptOptions & ReceiptSnapshot & Readonly<{recordCorrection: readonly ReceiptReason[]; canCorrect: boolean; blockedReason: 'subsequent-stock-activity' | null}>;
export type ReceiptInput = Readonly<{ productMode: 'existing' | 'new'; productId: string; name: string; unit: '' | 'piece' | 'sheet' | 'untracked';
  description: string; category: string; receivedAt: string; quantityMode: 'units' | 'packs'; units: string; packs: string; unitsPerPack: string;
  estimate: '' | 'true' | 'false'; good: string; defect: string; retail: string; purchase: string; reason: string; comment: string; correctionReason: string; correctionComment: string }>;
export const emptyReceiptInput = (): ReceiptInput => ({ productMode: 'existing', productId: '', name: '', unit: '', description: '', category: '',
  receivedAt: '', quantityMode: 'units', units: '', packs: '', unitsPerPack: '', estimate: '', good: '', defect: '', retail: '', purchase: '', reason: '', comment: '', correctionReason: '', correctionComment: '' });
export function freeze<T>(value: T): T { if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); } return value; }
const invalid = (): never => { throw Error('invalid_response'); };
const integer = (value: unknown, zero = false): value is number => Number.isSafeInteger(value) && (value as number) >= (zero ? 0 : 1) && (value as number) <= MAX_QUANTITY;
const version = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
function reference(value: unknown): ReceiptOptions['policy'] {
  if (value === null) return null;
  if (!record(value) || !isUuid(value.documentId) || !version(value.version)) return invalid();
  return { documentId: value.documentId, version: value.version };
}
function reason(value: unknown): ReceiptReason {
  if (!record(value) || typeof value.code !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(value.code) ||
    typeof value.label !== 'string' || !value.label.trim() || value.label.length > 120 || typeof value.requiresComment !== 'boolean') return invalid();
  return { code: value.code, label: value.label, requiresComment: value.requiresComment };
}
export function readReceiptOptions(value: unknown): ReceiptOptions {
  if (!record(value) || typeof value.configured !== 'boolean' || !Array.isArray(value.stockWriteOff) || value.stockWriteOff.length > 30) return invalid();
  const policy = reference(value.policy), reasons = value.stockWriteOff.map(reason);
  if (value.configured !== (policy !== null) || (!value.configured && reasons.length) || new Set(reasons.map(r => r.code)).size !== reasons.length) return invalid();
  return freeze({ configured: value.configured, policy, stockWriteOff: reasons });
}
export function readReceiptSnapshot(value: unknown, id?: string): ReceiptSnapshot {
  if (!record(value) || !version(value.version) || !record(value.data)) return invalid();
  const d = value.data, product = record(d.product) ? parseProduct({ name: d.product.name, description: d.product.description,
    category: d.product.category, properties: d.product.properties, unit: d.product.unit }) : null;
  if (!isUuid(d.id) || d.lotId !== d.id || (id !== undefined && id !== d.id) || !isUuid(d.productId) || !product ||
    !record(d.product) || d.product.id !== d.productId || !timestamp(d.product.createdAt) || !timestamp(d.receivedAt) ||
    !record(d.quantity) || !quantity(d.quantity) || !integer(d.receivedUnits) || !integer(d.goodUnits, true) || !integer(d.defectUnits, true) ||
    quantity(d.quantity)!.units !== d.receivedUnits || d.goodUnits + d.defectUnits !== d.receivedUnits || !money(d.retailPriceMinor) ||
    (Object.hasOwn(d, 'purchasePriceMinor') && d.purchasePriceMinor !== null && !money(d.purchasePriceMinor)) ||
    !isUuid(d.actorId) || !isUuid(d.commandId) || !timestamp(d.createdAt)) return invalid();
  const policy = reference(d.policy);
  let defectReason: ReceiptData['defectReason'] = null;
  if (d.defectUnits > 0) {
    const selected = reason(d.defectReason);
    if (!record(d.defectReason) || typeof d.defectReason.comment !== 'string' || d.defectReason.comment.length > 1000 ||
      (selected.requiresComment && !d.defectReason.comment.trim()) || !policy) return invalid();
    defectReason = { ...selected, comment: d.defectReason.comment };
  } else if (d.defectReason !== null) return invalid();
  const receiptVersion = d.receiptVersion === undefined ? 1 : d.receiptVersion;
  if (!version(receiptVersion) || receiptVersion > value.version) return invalid();
  return freeze({ version: value.version, data: { id: d.id, lotId: d.id, productId: d.productId,
    product: { ...product, id: d.productId, createdAt: d.product.createdAt as string }, receivedAt: d.receivedAt as string,
    quantity: structuredClone(d.quantity) as Data, receivedUnits: d.receivedUnits, goodUnits: d.goodUnits, defectUnits: d.defectUnits,
    defectReason, policy, retailPriceMinor: d.retailPriceMinor as string,
    ...(Object.hasOwn(d, 'purchasePriceMinor') ? { purchasePriceMinor: d.purchasePriceMinor as string | null } : {}),
    actorId: d.actorId, commandId: d.commandId, createdAt: d.createdAt as string, receiptVersion } });
}
export function readReceiptCatalog(value: unknown): Readonly<{ products: readonly CatalogItem[]; hasMore: boolean }> {
  if (!record(value) || !Array.isArray(value.products) || value.products.length > 100 || typeof value.hasMore !== 'boolean') return invalid();
  const products = value.products.map(p => {
    if (!record(p) || !isUuid(p.id) || typeof p.name !== 'string' || !p.name.trim() || p.name.length > 200 || !['piece', 'sheet', null].includes(p.unit as string | null)) return invalid();
    return { id: p.id, name: p.name, unit: p.unit as Product['unit'] };
  });
  if (new Set(products.map(p => p.id)).size !== products.length || (value.hasMore && !products.length)) return invalid();
  return freeze({ products, hasMore: value.hasMore });
}
export function readReceiptHistory(value: unknown, id: string, after = 0) {
  if (!record(value) || !Array.isArray(value.events) || value.events.length > (after === 0 ? 101 : 100) || typeof value.hasMore !== 'boolean') return invalid();
  let previous = after;
  const events: ReceiptEvent[] = value.events.map(event => {
    if (!record(event) || !version(event.version) || event.version <= previous || !['confirmed','corrected'].includes(event.action as string) ||
      !isUuid(event.actorId) || !isUuid(event.commandId) || !timestamp(event.occurredAt)) return invalid();
    const lotVersion = event.lotVersion === undefined && event.action === 'confirmed' ? 1 : event.lotVersion;
    if (!version(lotVersion) || lotVersion < event.version) return invalid();
    const snapshot = readReceiptSnapshot({ version: lotVersion, data: event.data }, id);
    if (snapshot.data.receiptVersion !== event.version) return invalid();
    previous = event.version;
    if (event.action === 'confirmed') {
      if (event.version !== 1 || after !== 0 || snapshot.data.commandId !== event.commandId || snapshot.data.actorId !== event.actorId) return invalid();
      return {version: event.version, lotVersion, action:'confirmed', actorId:event.actorId, commandId:event.commandId, occurredAt:event.occurredAt as string,data:snapshot.data};
    }
    if (event.version < 2 || !record(event.old) || !record(event.new) || !record(event.correctionReason)) return invalid();
    const facts = (raw: Data): QuantityFacts => {
      const data=readReceiptSnapshot({version:lotVersion,data:{...snapshot.data,...raw}},id).data;
      return {quantity:data.quantity,receivedUnits:data.receivedUnits,goodUnits:data.goodUnits,defectUnits:data.defectUnits,defectReason:data.defectReason,policy:data.policy};
    };
    const selected=reason(event.correctionReason), comment=event.correctionReason.comment;
    if (typeof comment!=='string' || comment.length>1000 || selected.requiresComment && !comment.trim()) return invalid();
    const old=facts(event.old as Data), next=facts(event.new as Data);
    if (next.receivedUnits!==snapshot.data.receivedUnits || next.goodUnits!==snapshot.data.goodUnits || next.defectUnits!==snapshot.data.defectUnits) return invalid();
    return {version:event.version,lotVersion,action:'corrected',actorId:event.actorId,commandId:event.commandId,occurredAt:event.occurredAt as string,data:snapshot.data,old,new:next,correctionReason:{...selected,comment}};
  });
  const nextVersion=value.nextVersion === undefined && !value.hasMore ? Math.max(previous,1) : value.nextVersion;
  if (!version(nextVersion) || nextVersion !== Math.max(previous,1) || value.hasMore && !events.length) return invalid();
  return freeze({events,hasMore:value.hasMore,nextVersion});
}
export function readCorrectionOptions(value: unknown, id: string): CorrectionOptions {
  if (!record(value) || !Array.isArray(value.recordCorrection) || value.recordCorrection.length>30 || typeof value.canCorrect!=='boolean' ||
    ![null,'subsequent-stock-activity'].includes(value.blockedReason as null | string)) return invalid();
  const base=readReceiptOptions(value), current=readReceiptSnapshot(value,id), reasons=value.recordCorrection.map(reason);
  if (new Set(reasons.map(r=>r.code)).size!==reasons.length || !base.configured && reasons.length || value.canCorrect!==(!value.blockedReason && base.configured)) return invalid();
  return freeze({...base,...current,recordCorrection:reasons,canCorrect:value.canCorrect,blockedReason:value.blockedReason as CorrectionOptions['blockedReason']});
}
export function correctionInput(data: ReceiptData): ReceiptInput {
  const q=data.quantity, packs=typeof q.packs==='number';
  return {...emptyReceiptInput(),productId:data.productId,unit:data.product.unit??'untracked',name:data.product.name,
    quantityMode:packs?'packs':'units',units:String(data.receivedUnits),packs:packs?String(q.packs):'',unitsPerPack:packs?String(q.unitsPerPack):'',
    estimate:packs?String(q.estimate) as 'true'|'false':'',good:String(data.goodUnits),defect:String(data.defectUnits),reason:data.defectReason?.code??'',comment:data.defectReason?.comment??''};
}
export function correctionPayload(input: ReceiptInput, options: CorrectionOptions | null, permissions: readonly string[]) {
  const errors:Record<string,string>={}, number=(raw:string)=>/^(0|[1-9]\d{0,9})$/.test(raw)&&integer(Number(raw),true)?Number(raw):NaN;
  const q:Data=input.quantityMode==='units'?{units:number(input.units)}:{packs:number(input.packs),unitsPerPack:number(input.unitsPerPack),estimate:input.estimate==='true'};
  const total=quantity(q),good=number(input.good),defect=number(input.defect);
  if (!total || !integer(good,true) || !integer(defect,true) || good+defect!==total.units) errors.quantity='Полученное количество должно равняться сумме годного и брака.';
  if (input.quantityMode==='packs' && input.estimate==='' || total?.estimated && options?.data.product.unit!=='sheet') errors.estimate='Укажите точность. Оценка разрешена только для листов.';
  if (!options?.canCorrect || !options.policy) errors.form='Загрузите актуальные данные и причины исправления.';
  const correction=options?.recordCorrection.find(r=>r.code===input.correctionReason), chosen=options?.stockWriteOff.find(r=>r.code===input.reason);
  if (!correction || correction.requiresComment && !input.correctionComment.trim()) errors.correctionReason='Выберите причину исправления и заполните обязательный комментарий.';
  if (defect>0 && (!permissions.includes('stock.writeoff') || !chosen || chosen.requiresComment && !input.comment.trim())) errors.reason='Нужны право списания, актуальная причина брака и обязательный комментарий.';
  for (const key of ['comment','correctionComment'] as const) if(input[key].length>1000 || /[\u0000-\u001f\u007f]/.test(input[key])) errors[key]='Одна строка, до 1000 символов.';
  const payload:Data={quantity:q,goodUnits:good,defectUnits:defect,correctionReason:{code:input.correctionReason,comment:input.correctionComment},defectReason:defect>0?{code:input.reason,comment:input.comment}:null,policy:options?.policy??null};
  if (!Object.keys(errors).length && !validCorrection(payload)) errors.form='Проверьте данные исправления.';
  return freeze({errors,payload:Object.keys(errors).length?null:payload});
}
export function prepareCorrection(payload:Data,current:ReceiptSnapshot):ReturnType<typeof prepareReceipt> {
  const copy=structuredClone(payload);if(!validCorrection(copy)) throw Error('invalid_input');
  const command:Command={schemaVersion:1,commandId:crypto.randomUUID(),objectId:current.data.id,expectedVersion:current.version,type:'stock.receipt.correct',payload:copy};
  const body=JSON.stringify(command);if(new TextEncoder().encode(body).length>16384)throw Error('invalid_input');return freeze({command,body,base:structuredClone(current)});
}
export function receiptPayload(input: ReceiptInput, options: ReceiptOptions | null, catalog: readonly CatalogItem[], permissions: readonly string[]): Readonly<{ errors: Readonly<Record<string, string>>; payload: Data | null }> {
  const errors: Record<string, string> = {}, count = (field: 'units' | 'packs' | 'unitsPerPack' | 'good' | 'defect', zero = false) => {
    const raw = input[field], value = /^(0|[1-9]\d{0,9})$/.test(raw) ? Number(raw) : NaN;
    if (!integer(value, zero)) errors[field] = zero ? 'Укажите целое число от 0 до 2147483647.' : 'Укажите целое число от 1 до 2147483647.';
    return value;
  };
  const rawQuantity = input.quantityMode === 'units' ? { units: count('units') } : { packs: count('packs'), unitsPerPack: count('unitsPerPack'), estimate: input.estimate === 'true' };
  if (input.quantityMode === 'packs' && input.estimate === '') errors.estimate = 'Укажите, точно ли количество в пачке.';
  const amount = quantity(rawQuantity), good = count('good', true), defect = count('defect', true);
  if (!amount) errors.quantity = 'Количество слишком велико или не заполнено.';
  else if (good + defect !== amount.units) errors.quantity = 'Годное и брак должны составлять всё полученное количество.';
  const retail = parseRubles(input.retail), purchase = input.purchase === '' ? null : parseRubles(input.purchase);
  if (retail === null) errors.retail = 'Укажите розничную цену в рублях, не более двух знаков после запятой.';
  if (input.purchase !== '' && purchase === null) errors.purchase = 'Проверьте закупочную цену.';
  if (input.purchase !== '' && !permissions.includes('purchase.write')) errors.purchase = 'Нет права менять закупочную цену.';
  const receivedAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(input.receivedAt) && Number.isFinite(Date.parse(input.receivedAt)) ? new Date(input.receivedAt).toISOString() : '';
  if (!timestamp(receivedAt)) errors.receivedAt = 'Укажите дату и время получения.';
  let product: Data = {};
  const selectedUnit = input.productMode === 'new' ? input.unit === 'untracked' ? null : input.unit : catalog.find(p => p.id === input.productId)?.unit;
  if (selectedUnit === null) errors[input.productMode === 'new' ? 'unit' : 'productId'] = 'У товара нет количественного учёта. Такая приёмка недоступна.';
  if (amount?.estimated && selectedUnit !== 'sheet') errors.estimate = 'Оценка количества разрешена только для листов.';
  if (input.productMode === 'new') {
    const created = parseProduct({ name: input.name, description: input.description, category: input.category, properties: {}, unit: input.unit === 'untracked' ? null : input.unit });
    if (!created) errors.name = 'Укажите название и единицу учёта нового товара.';
    else product = { id: crypto.randomUUID(), new: created };
  } else if (!isUuid(input.productId) || !catalog.some(p => p.id === input.productId)) errors.productId = 'Выберите товар из загруженного каталога.';
  else product = { id: input.productId };
  const selectedReason = options?.stockWriteOff.find(r => r.code === input.reason);
  if (defect > 0 && (!permissions.includes('stock.writeoff') || !options?.policy || !selectedReason || selectedReason.requiresComment && !input.comment.trim()))
    errors.reason = !permissions.includes('stock.writeoff') ? 'Нет права принять повреждённый товар.' : 'Загрузите причины, выберите причину брака и заполните обязательный комментарий.';
  if (input.comment.length > 1000 || /[\u0000-\u001f\u007f]/.test(input.comment)) errors.comment = 'Комментарий: одна строка, до 1000 символов.';
  const payload: Data = { product, receivedAt, quantity: rawQuantity, goodUnits: good, defectUnits: defect, retailPriceMinor: retail ?? '', purchasePriceMinor: purchase,
    defectReason: defect > 0 ? { code: input.reason, comment: input.comment } : null, policy: defect > 0 ? options?.policy ?? null : null };
  if (!Object.keys(errors).length && !validReceipt(payload)) errors.form = 'Проверьте данные приёмки.';
  return freeze({ errors, payload: Object.keys(errors).length ? null : payload });
}
export function prepareReceipt(payload: Data): ReceiptProposal {
  const copy = structuredClone(payload);
  if (!validReceipt(copy)) throw Error('invalid_input');
  const command: Command = { schemaVersion: 1, commandId: crypto.randomUUID(), objectId: crypto.randomUUID(), expectedVersion: 0, type: 'stock.receipt.confirm', payload: copy };
  const body = JSON.stringify(command);
  if (new TextEncoder().encode(body).length > 16 * 1024 || !validReceipt((JSON.parse(body) as Command).payload)) throw Error('invalid_input');
  return freeze({ command, body });
}
