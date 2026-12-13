import { Select } from '../components/controls.js';
import type { ReceiptReason } from '../receipt-editor/client.js';
import type { ActualInput, QuantityInput } from './client.js';

type Common = { id: string; label: string; value: string; disabled: boolean; error?: string | undefined; onChange: (value: string) => void };
export function Field({ id, label, value, disabled, error, onChange, type = 'text', inputMode, maxLength = 1000 }: Common & {
  type?: 'text' | 'datetime-local'; inputMode?: 'numeric' | 'decimal' | undefined; maxLength?: number;
}) {
  return <div className="receipt-progress-field"><label htmlFor={id}>{label}</label>
    <input id={id} type={type} value={value} disabled={disabled} inputMode={inputMode} maxLength={maxLength}
      aria-invalid={!!error} aria-describedby={error ? id + '-error' : undefined} onChange={event => onChange(event.currentTarget.value)}/>
    {error && <span id={id + '-error'} className="receipt-progress-error">{error}</span>}
  </div>;
}
export function Choice({ id, label, value, disabled, error, onChange, options }: Common & {
  options: { value: string; label: string; disabled?: boolean }[];
}) {
  return <div className="receipt-progress-field"><label htmlFor={id}>{label}</label>
    <Select id={id} value={value} disabled={disabled} invalid={!!error} aria-describedby={error ? id + '-error' : undefined}
      options={options} onChange={onChange}/>
    {error && <span id={id + '-error'} className="receipt-progress-error">{error}</span>}
  </div>;
}
export function QuantityFields({ prefix, value, disabled, errors, onChange, unit, received = false }: {
  prefix: string; value: QuantityInput; disabled: boolean; errors: Readonly<Record<string, string>>;
  onChange: (patch: Partial<QuantityInput>) => void; unit: 'piece' | 'sheet'; received?: boolean;
}) {
  const field = (key: 'units' | 'packs' | 'unitsPerPack', label: string) => <Field id={prefix + '-' + key} label={label}
    value={value[key]} disabled={disabled} error={errors[key] ?? errors.quantity} inputMode="numeric" maxLength={10} onChange={next => onChange({ [key]: next })}/>;
  return <div className="receipt-progress-grid">
    <Choice id={prefix + '-quantity-mode'} label="Как посчитали" value={value.quantityMode} disabled={disabled} error={errors.quantityMode}
      options={[{ value: 'units', label: unit === 'sheet' ? 'Листы' : 'Штуки' }, { value: 'packs', label: 'Пачки × количество в пачке' }]}
      onChange={next => onChange({ quantityMode: next as QuantityInput['quantityMode'] })}/>
    {value.quantityMode === 'units' ? field('units', received ? 'Всего получено' : 'Ожидается') : <>
      {field('packs', 'Пачек')}{field('unitsPerPack', unit === 'sheet' ? 'Листов в пачке' : 'Штук в пачке')}
      <Choice id={prefix + '-estimate'} label="Количество в пачке" value={value.estimate} disabled={disabled} error={errors.estimate}
        options={[{ value: '', label: 'Выберите точность' }, { value: 'false', label: 'Точное' }, { value: 'true', label: 'Оценка' }]}
        onChange={next => onChange({ estimate: next as QuantityInput['estimate'] })}/>
    </>}
  </div>;
}
export function ActualFields({ prefix, value, unit, disabled, errors, onChange, reasons, correctionReasons = null, withDate = true }: {
  prefix: string; value: ActualInput; unit: 'piece' | 'sheet'; disabled: boolean; errors: Readonly<Record<string, string>>;
  onChange: (patch: Partial<ActualInput>) => void; reasons: readonly ReceiptReason[];
  correctionReasons?: readonly ReceiptReason[] | null; withDate?: boolean;
}) {
  const field = (key: keyof ActualInput, label: string, numeric = false) => <Field id={prefix + '-' + key} label={label}
    value={value[key]} disabled={disabled} error={errors[key]} inputMode={numeric ? 'numeric' : undefined}
    maxLength={numeric ? 10 : 1000} onChange={next => onChange({ [key]: next })}/>;
  return <>
    {withDate && <Field id={prefix + '-received-at'} label="Дата и время получения" type="datetime-local" value={value.receivedAt}
      disabled={disabled} error={errors.receivedAt} onChange={next => onChange({ receivedAt: next })}/>}
    <QuantityFields prefix={prefix} value={value} unit={unit} received disabled={disabled} errors={errors} onChange={onChange}/>
    <div className="receipt-progress-grid">{field('good', 'Годное', true)}{field('defect', 'Брак', true)}</div>
    {Number(value.defect) > 0 && <>
      <Choice id={prefix + '-reason'} label="Причина брака" value={value.reason} disabled={disabled} error={errors.reason}
        options={[{ value: '', label: 'Выберите причину' }, ...reasons.map(reason => ({ value: reason.code, label: reason.label }))]}
        onChange={next => onChange({ reason: next })}/>
      {field('comment', reasons.find(reason => reason.code === value.reason)?.requiresComment ? 'Комментарий к браку' : 'Комментарий к браку, необязательно')}
    </>}
    {correctionReasons !== null && <>
      <Choice id={prefix + '-correction-reason'} label="Причина исправления" value={value.correctionReason} disabled={disabled} error={errors.correctionReason}
        options={[{ value: '', label: 'Выберите причину' }, ...correctionReasons.map(reason => ({ value: reason.code, label: reason.label }))]}
        onChange={next => onChange({ correctionReason: next })}/>
      {field('correctionComment', correctionReasons.find(reason => reason.code === value.correctionReason)?.requiresComment ? 'Комментарий к исправлению' : 'Комментарий к исправлению, необязательно')}
    </>}
  </>;
}
