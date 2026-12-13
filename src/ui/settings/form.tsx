import { useId, useState } from 'react';
import type { InputHTMLAttributes, ReactNode } from 'react';
import { cashCommentKinds } from '../../settings/schema.js';
import type { SettingsConfiguration } from '../../settings/schema.js';
import { newReason, newTariff, percentages, reasonKinds, validateSettingsFields } from './fields.js';
import type { Choice, SettingsFields } from './fields.js';
import { Button, Select } from '../components/controls.js';
import { SettingsSections, sectionForError } from './sections.js';
import type { SettingsSection } from './sections.js';

const cashLabels = { deposit: 'Внесение денег', withdrawal: 'Изъятие денег', expense: 'Расход', discrepancy: 'Расхождение при пересчёте' };
const reasonLabels = { orderCancellation: 'Отмена заказа', stockWriteOff: 'Списание товара', recordCorrection: 'Исправление учёта' };
const sourceLabels = { site: 'Сайт', offline: 'Магазин', messenger: 'Мессенджеры' } as const;
const sources = ['site', 'offline', 'messenger'] as const;
type Rules = NonNullable<SettingsConfiguration['deliveryRules']>;
type Rule = Rules['sources']['site']['minimum'];
type Props = {
  value: SettingsFields; onChange: (value: SettingsFields) => void;
  onPrepare: (configuration: SettingsConfiguration, reason: string) => boolean;
  onCancel: () => void; disabled?: boolean; reviewOnly?: boolean; hideCancel?: boolean;
};
type FieldProps = { id: string; label: string; error: string | undefined; children: ReactNode };
function Field({ id, label, error, children }: FieldProps) {
  return <div className="settings-field"><label htmlFor={id}>{label}</label>{children}
    {error && <span className="settings-field-error" id={`${id}-error`}>{error}</span>}</div>;
}

// Workspace.settings owns incomplete input in one authorized scope, above route unmounts.
export function SettingsForm({ value, onChange, onPrepare, onCancel, disabled = false, reviewOnly = false, hideCancel = false }: Props) {
  const prefix = useId();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [section, setSection] = useState<SettingsSection>('tariffs');
  const id = (key: string) => `${prefix}-${encodeURIComponent(key)}`;
  const change = (next: SettingsFields) => {
    if (disabled) return;
    if (Object.keys(errors).length) setErrors(validateSettingsFields(next).errors);
    onChange(next);
  };
  function input(key: string, label: string, current: string, update: (value: string) => void,
    attributes: InputHTMLAttributes<HTMLInputElement> = {}) {
    return <Field id={id(key)} label={label} error={errors[key]}><input {...attributes} id={id(key)} value={current}
      aria-invalid={!!errors[key]} aria-describedby={errors[key] ? `${id(key)}-error` : undefined}
      onChange={event => { if (!disabled) update(event.currentTarget.value); }} /></Field>;
  }
  function select(key: string, label: string, current: Choice, update: (value: Choice) => void, yes: string, no: string) {
    return <Field id={id(key)} label={label} error={errors[key]}><Select id={id(key)} value={current}
      disabled={disabled} invalid={!!errors[key]} aria-describedby={errors[key] ? `${id(key)}-error` : undefined}
      options={[{ value: '', label: 'Выберите правило' }, { value: 'true', label: yes }, { value: 'false', label: no }]}
      onChange={selected => { if (!disabled) update(selected as Choice); }} /></Field>;
  }
  function listError(key: string) { return errors[key] ? <p className="settings-field-error">{errors[key]}</p> : null; }
  const optional = cashCommentKinds.filter(kind => value.cash[kind] === 'false');
  const setRules = (rules: Rules) => change({ ...value, deliveryRules: rules });
  function amountRule(label: string, rule: Rule, inherited: boolean, update: (rule: Rule) => void) {
    const key = label;
    return <div className="settings-form-row" key={key}>
      <Field id={id(key)} label={label} error={undefined}><Select id={id(key)} value={rule.mode} disabled={disabled}
        options={[
          ...(inherited ? [{ value: 'inherit', label: 'Общее значение' }] : []),
          { value: 'disabled', label: 'Отключено' }, { value: 'value', label: 'Своя сумма' },
        ]}
        onChange={mode => update(mode === 'value' ? { mode: 'value', minor: '' } :
          mode === 'inherit' ? { mode: 'inherit' } : { mode: 'disabled' })} /></Field>
      {rule.mode === 'value' && input(key + '-amount', 'Сумма в копейках', rule.minor,
        minor => update({ mode: 'value', minor }), { inputMode: 'numeric', maxLength: 19 })}
    </div>;
  }
  return <form className="settings-form" noValidate aria-label="Изменение настроек" onSubmit={event => {
    event.preventDefault(); if (disabled) return;
    const checked = validateSettingsFields(value);
    if (checked.payload && !onPrepare(checked.payload.configuration, checked.payload.reason)) checked.errors.form = 'Не удалось перейти к подтверждению. Ввод оставлен в форме.';
    setErrors(checked.errors);
    const firstSection = Object.keys(checked.errors).map(sectionForError).find(value => value !== null);
    if (firstSection) setSection(firstSection); // Reveal an invalid group, never move focus or open a keyboard.
  }}>
    <SettingsSections value={section} onChange={setSection} errors={errors} />
    <p className="settings-help">{reviewOnly ? 'Введённые значения для сверки. Изменение полей сейчас недоступно.' :
      'Ввод ещё не применён. «Проверить изменения» только готовит подтверждение. Все поля обязательны; список доставки может быть пустым.'}</p>
    {Object.keys(errors).length > 0 && <div role="alert" tabIndex={-1} data-errors className="settings-form-errors">
      <strong>Проверьте настройки</strong><p>{errors.form ?? 'Исправьте отмеченные поля. Введённые значения сохранены в открытой форме.'}</p>
    </div>}
    {disabled && !reviewOnly && <p role="status">Изменение временно недоступно. Ввод не отправляется.</p>}
    <fieldset disabled={disabled} className="settings-form-body">
      <legend className="settings-form-title">Тарифы и рабочие правила</legend>
      <section className="settings-section settings-tariffs" aria-label="Тарифы" hidden={section !== 'tariffs'}>
        <h2>Открытка и доставка</h2>
        {input('postcardPrice', 'Открытка за один букет, ₽', value.postcardPrice, postcardPrice => change({ ...value, postcardPrice }), { inputMode: 'decimal', maxLength: 20 })}
        <p className="settings-help">Новый тариф не должен изменять ранее внесённые цены. Неизвестная цена не равна нулю.</p>
        <h3>Районы доставки</h3>{listError('tariffs')}
        {!value.tariffs.length && <p>Тарифы доставки не заданы. Это не бесплатная доставка.</p>}
        {value.tariffs.map((row, i) => {
          const update = (patch: Partial<typeof row>) => change({ ...value, tariffs: value.tariffs.map((item, j) => j === i ? { ...item, ...patch } : item) });
          return <fieldset className="settings-form-row" key={row.key}><legend>Район {i + 1}</legend>
            {input(`tariffs.${i}.code`, 'Код района', row.code, code => update({ code }), { maxLength: 48 })}
            {input(`tariffs.${i}.label`, 'Название района', row.label, label => update({ label }), { maxLength: 120 })}
            {input(`tariffs.${i}.price`, 'Тариф доставки, ₽', row.price, price => update({ price }), { inputMode: 'decimal', maxLength: 20 })}
            <Button type="button" tone="quiet" onClick={() => change({ ...value, tariffs: value.tariffs.filter((_, j) => j !== i) })}>Убрать район {i + 1}</Button>
          </fieldset>;
        })}
        <Button type="button" tone="quiet" disabled={disabled || value.tariffs.length >= 30} onClick={() => change({ ...value, tariffs: [...value.tariffs, newTariff()] })}>Добавить район</Button>
        <h3>Условия доставки</h3>
        {!value.deliveryRules ? <><p>Условия доставки ещё не настроены.</p>
          <Button type="button" tone="quiet" onClick={() => setRules({
            common: { minimum: { mode: 'disabled' }, freeThreshold: { mode: 'disabled' } },
            sources: {
              site: { minimum: { mode: 'inherit' }, freeThreshold: { mode: 'inherit' } },
              offline: { minimum: { mode: 'inherit' }, freeThreshold: { mode: 'inherit' } },
              messenger: { minimum: { mode: 'inherit' }, freeThreshold: { mode: 'inherit' } },
            }, districts: [],
          })}>Настроить условия</Button></> : (() => {
          const rules = value.deliveryRules;
          return <>
            {(['minimum', 'freeThreshold'] as const).map(field => amountRule(field === 'minimum' ? 'Общий минимум доставки' : 'Общий порог бесплатной доставки',
              rules.common[field], false, rule => {
                if (rule.mode !== 'inherit') setRules({ ...rules, common: { ...rules.common, [field]: rule } });
              }))}
            {sources.map(source => <fieldset className="settings-form-row" key={source}><legend>{sourceLabels[source]}</legend>
              {(['minimum', 'freeThreshold'] as const).map(field => amountRule(
                sourceLabels[source] + (field === 'minimum' ? ' · минимум доставки' : ' · порог бесплатной доставки'),
                rules.sources[source][field], true, rule => setRules({ ...rules, sources: {
                  ...rules.sources, [source]: { ...rules.sources[source], [field]: rule },
                } })))}
            </fieldset>)}
            {rules.districts.map((district, index) => <fieldset className="settings-form-row" key={district.code}>
              <legend>Правила района {district.code}</legend>
              <Field id={id('district-free:' + district.code)} label="Бесплатная доставка по порогу" error={undefined}>
                <Select id={id('district-free:' + district.code)} value={district.freeThresholdAllowed ? 'true' : 'false'} disabled={disabled}
                  options={[{ value: 'true', label: 'Разрешена' }, { value: 'false', label: 'Отключена' }]}
                  onChange={selected => setRules({ ...rules, districts: rules.districts.map((item, i) =>
                    i === index ? { ...item, freeThresholdAllowed: selected === 'true' } : item) })} />
              </Field>
              {sources.map(source => {
                const tariff = district.sourceTariffs[source];
                const key = 'district-tariff:' + district.code + ':' + source;
                return <div key={source}>
                  <Field id={id(key)} label={sourceLabels[source] + ' · тариф'} error={undefined}>
                    <Select id={id(key)} value={tariff.mode} disabled={disabled}
                      options={[{ value: 'inherit', label: 'Общий тариф' }, { value: 'value', label: 'Своя сумма' }]}
                      onChange={mode => setRules({ ...rules, districts: rules.districts.map((item, i) =>
                        i === index ? { ...item, sourceTariffs: { ...item.sourceTariffs,
                          [source]: mode === 'value' ? { mode: 'value', minor: '' } : { mode: 'inherit' } } } : item) })} />
                  </Field>
                  {tariff.mode === 'value' && input(key + '-amount', 'Тариф в копейках', tariff.minor,
                    minor => setRules({ ...rules, districts: rules.districts.map((item, i) =>
                      i === index ? { ...item, sourceTariffs: { ...item.sourceTariffs, [source]: { mode: 'value', minor } } } : item) }),
                    { inputMode: 'numeric', maxLength: 19 })}
                </div>;
              })}
              <Button type="button" tone="quiet" onClick={() => setRules({ ...rules, districts: rules.districts.filter((_, i) => i !== index) })}>Убрать правила района</Button>
            </fieldset>)}
            {value.tariffs.filter(tariff => tariff.code && !rules.districts.some(district => district.code === tariff.code)).map(tariff =>
              <Button type="button" tone="quiet" key={tariff.key} onClick={() => setRules({ ...rules, districts: [...rules.districts, {
                code: tariff.code, freeThresholdAllowed: true,
                sourceTariffs: { site: { mode: 'inherit' }, offline: { mode: 'inherit' }, messenger: { mode: 'inherit' } },
              }] })}>Настроить район {tariff.label || tariff.code}</Button>)}
            {listError('tariffs')}
          </>;
        })()}
      </section>
      <section className="settings-section" aria-label="Скидки" hidden={section !== 'discounts'}>
        <h2>Ручные скидки на товар</h2><p className="settings-help">Не применяются автоматически и не распространяются на открытки и доставку.</p>
        <div className="settings-form-grid">{percentages.map(n => <div key={n}>{select(`discounts.${n}`, `Скидка ${n}%`, value.discounts[n], selected => change({ ...value, discounts: { ...value.discounts, [n]: selected } }), 'Разрешена', 'Отключена')}</div>)}</div>
      </section>
      <section className="settings-section" aria-label="Состав и комментарии" hidden={section !== 'rules'}>
        <h2>Состав и комментарии</h2>
        {select('composition', 'Быстрые продажи при внедрении', value.composition, composition => change({ ...value, composition }), 'Отключены', 'Разрешены')}
        <p className="settings-help">Начатая продажа сохраняет своё правило состава. Настройки комментария не отменяют причины отмены, списания и исправления.</p>
        <div className="settings-form-grid">{cashCommentKinds.map(kind => <div key={kind}>{select(`cash.${kind}`, cashLabels[kind], value.cash[kind], selected => change({ ...value, cash: { ...value.cash, [kind]: selected } }), 'Комментарий обязателен', 'Комментарий необязателен')}</div>)}</div>
        {(value.composition === 'false' || optional.length > 0) && <aside className="settings-exceptions" aria-label="Предлагаемые исключения">
          <h3>Предлагаемые исключения</h3>{value.composition === 'false' && <p>Продажа сохраняет оплату и описание товара. Для сборного букета укажите компоненты. Складской расход остаётся неизвестным.</p>}
          {optional.length > 0 && <p>Комментарий необязателен: {optional.map(kind => cashLabels[kind].toLowerCase()).join(', ')}. Поле и заполненные пояснения остаются.</p>}
        </aside>}
      </section>
      <section className="settings-section" aria-label="Наборы причин" hidden={section !== 'reasons'}><h2>Причины действий</h2>
        <p className="settings-help">Код: латинские буквы, цифры и дефис, начинается с буквы. Код other с обязательным комментарием нужен в каждом списке.</p>
        {reasonKinds.map(kind => <section key={kind}><h3>{reasonLabels[kind]}</h3>{listError(`reasons.${kind}`)}
          {value.reasons[kind].map((row, i) => {
            const update = (patch: Partial<typeof row>) => change({ ...value, reasons: { ...value.reasons, [kind]: value.reasons[kind].map((item, j) => j === i ? { ...item, ...patch } : item) } });
            const group = `reasons.${kind}.${i}`;
            return <fieldset className="settings-form-row" key={row.key}><legend>{reasonLabels[kind]} · причина {i + 1}</legend>
              {input(`${group}.code`, 'Код причины', row.code, code => update({ code }), { maxLength: 48 })}
              {input(`${group}.label`, 'Название причины', row.label, label => update({ label }), { maxLength: 120 })}
              {select(`${group}.comment`, 'Комментарий к причине', row.comment, comment => update({ comment }), 'Обязателен', 'Необязателен')}
              <Button type="button" tone="quiet" disabled={disabled || row.code === 'other'} onClick={() => change({ ...value, reasons: { ...value.reasons, [kind]: value.reasons[kind].filter((_, j) => j !== i) } })}>Убрать причину {i + 1}</Button>
            </fieldset>;
          })}
          <Button type="button" tone="quiet" disabled={disabled || value.reasons[kind].length >= 30} onClick={() => change({ ...value, reasons: { ...value.reasons, [kind]: [...value.reasons[kind], newReason()] } })}>Добавить причину: {reasonLabels[kind].toLowerCase()}</Button>
        </section>)}
      </section>
      <section className="settings-section" aria-label="Подготовка изменения">
        <h2>Причина изменения настроек</h2>
        {input('reason', 'Причина для истории · до 1000 символов', value.reason, reason => change({ ...value, reason }), { maxLength: 1000 })}
        {!reviewOnly && <div className="settings-form-actions"><Button type="submit">Проверить изменения</Button>
          {!hideCancel && <Button type="button" tone="quiet" onClick={() => { if (!disabled) onCancel(); }}>Отменить ввод</Button>}</div>}
      </section>
    </fieldset>
  </form>;
}
