import { useId, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { Button } from '../components/controls.js';
import type { CustomerProfile } from './editor.js';
import type { CustomerProfileSession } from './session.js';
import './profile.css';

type Actions = CustomerProfileSession['actions'];

function ProfileSummary({ profile, title }: { profile: CustomerProfile; title: string }) {
  return <section className="customer-profile-summary" aria-label={title}><h3>{title}</h3>
    <dl><dt>Имя</dt><dd>{profile.firstName}</dd><dt>Фамилия</dt><dd>{profile.lastName || 'Не указана'}</dd>
      <dt>Телефоны</dt><dd>{profile.phones.length ? <ul>{profile.phones.map((phone, i) => <li key={i}>{phone}</li>)}</ul> : 'Телефоны не указаны'}</dd>
      <dt>Внутренняя заметка</dt><dd className="customer-profile-note">{profile.note || 'Не указана'}</dd></dl>
  </section>;
}

// Presentation only: Workspace retains lifecycle and incomplete input above routes. The
// caller opens a new/full profile explicitly. This view never selects a customer or an order.
export function CustomerProfileView({ session }: { session: Actions }) {
  const snapshot = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot);
  const prefix = useId(), lease = session.lease;
  if (['closed', 'inactive', 'disposed', 'denied'].includes(snapshot.phase)) return null;
  const editor = snapshot.editor;
  const title = snapshot.targetId || editor?.base ? 'Карточка клиента' : 'Новый клиент';
  const close = <Button tone="quiet" onClick={() => session.close()}>Закрыть карточку</Button>;
  if (snapshot.phase !== 'ready' || !editor || !snapshot.fields) return <section className="customer-profile" aria-label={title}>
    <h2>{title}</h2><p role={snapshot.phase === 'loading' ? 'status' : 'alert'}>{snapshot.phase === 'loading' ? 'Загружаем карточку…' :
      snapshot.phase === 'not_found' ? 'Карточка не найдена. Она могла быть удалена или стать недоступной.' : 'Не удалось загрузить карточку. Ваш ввод не заменён пустой формой.'}</p>
    <div className="customer-profile-actions">{snapshot.phase !== 'loading' && <Button onClick={() => void session.reload(lease)}>Повторить загрузку</Button>}{close}</div>
  </section>;
  const fields = snapshot.fields;
  const fieldId = (key: string) => `${prefix}-${key}`;
  const error = (key: string) => snapshot.errors[key];
  const description = (key: string) => error(key) ? `${fieldId(key)}-error` : undefined;
  const field = (key: string, label: string, children: ReactNode) => <div className="customer-profile-field">
    <label htmlFor={fieldId(key)}>{label}</label>{children}
    {error(key) && <span id={description(key)} className="customer-profile-error">{error(key)}</span>}
  </div>;
  const input = (key: 'firstName' | 'lastName', label: string) => field(key, label,
    <input id={fieldId(key)} value={fields[key]} maxLength={10000} autoComplete="off"
      aria-invalid={!!error(key)} aria-describedby={description(key)}
      onChange={event => session.change({ ...fields, [key]: event.currentTarget.value })} />);
  const editable = editor.phase === 'editing' || editor.phase === 'conflict';
  const creating = !editor.base;
  return <section className="customer-profile" aria-label={title}><h2>{title}</h2>
    {editor.phase === 'conflict' && editor.current && <>
      <p role="alert">Карточку изменил другой сотрудник. Сравните версии перед сохранением.</p>
      <ProfileSummary profile={editor.current.profile} title={`Текущая карточка · версия ${editor.current.version}`} />
      <h3>Моя версия</h3>
    </>}
    {editable ? <form aria-label="Редактирование карточки клиента" noValidate onSubmit={event => {
      event.preventDefault(); if (editor.phase === 'conflict') session.resolveConflict(); else session.prepare();
    }}>
      {Object.keys(snapshot.errors).length > 0 && <p role="alert" className="customer-profile-error">Проверьте отмеченные поля. Карточка не отправлена.</p>}
      <div className="customer-profile-names">{input('firstName', 'Имя')}{input('lastName', 'Фамилия')}</div>
      <fieldset className="customer-profile-phones"><legend>Телефоны · необязательно</legend>
        {fields.phones.map((phone, i) => <div className="customer-profile-phone" key={i}>
          {field(`phones.${i}`, `Телефон ${i + 1}`, <input id={fieldId(`phones.${i}`)} type="tel" inputMode="tel" value={phone}
            maxLength={200} autoComplete="off" aria-invalid={!!error(`phones.${i}`)} aria-describedby={description(`phones.${i}`)}
            onChange={event => session.change({ ...fields, phones: fields.phones.map((old, index) => index === i ? event.currentTarget.value : old) })} />)}
          <Button tone="quiet" onClick={() => session.change({ ...fields, phones: fields.phones.filter((_, index) => index !== i) })}>Удалить телефон {i + 1}</Button>
        </div>)}
        {error('phones') && <p className="customer-profile-error">{error('phones')}</p>}
        <Button tone="secondary" disabled={fields.phones.length >= 8} onClick={() => session.change({ ...fields, phones: [...fields.phones, ''] })}>Добавить телефон</Button>
      </fieldset>
      {field('note', 'Внутренняя заметка', <textarea id={fieldId('note')} value={fields.note} rows={4} maxLength={10000}
        aria-invalid={!!error('note')} aria-describedby={[`${prefix}-note-hint`, description('note')].filter(Boolean).join(' ')}
        onChange={event => session.change({ ...fields, note: event.currentTarget.value })} />)}
      <p id={`${prefix}-note-hint`} className="secondary">Не отправляется клиенту.</p>
      {error('profile') && <p role="alert" className="customer-profile-error">{error('profile')}</p>}
      <div className="customer-profile-actions"><Button type="submit">{editor.phase === 'conflict' ? 'Проверить мою версию' : 'Проверить карточку'}</Button>
        {editor.phase === 'conflict' ? <Button tone="secondary" onClick={() => session.acceptCurrent()}>Принять текущую версию</Button> : <>
          <Button tone="secondary" onClick={() => session.cancel()}>Сбросить ввод</Button>{close}</>}
      </div>
    </form> : <>
      <p role={editor.phase === 'unknown' || editor.phase === 'rejected' ? 'alert' : 'status'}>
        {editor.phase === 'confirming' ? creating ? 'Проверьте данные нового клиента.' : 'Обновить постоянную карточку клиента? Прошлые заказы сохранят прежние данные.' :
          editor.phase === 'saving' ? 'Сохраняем карточку…' : editor.phase === 'unknown' ? 'Результат сохранения неизвестен. Повторите ту же команду, чтобы получить результат без дублирования.' :
          editor.phase === 'saved' ? creating ? 'Клиент создан.' : 'Карточка обновлена.' : 'Карточка не сохранена. Проверьте актуальные данные перед новой правкой.'}
      </p>
      {(editor.phase === 'saved' ? editor.current?.profile : editor.draft ?? fields) && <ProfileSummary
        profile={editor.phase === 'saved' ? editor.current!.profile : editor.draft ?? fields} title={editor.phase === 'saved' ? `Сохранённая карточка · версия ${editor.current!.version}` : 'Данные для сохранения'} />}
      <div className="customer-profile-actions">
        {editor.phase === 'confirming' && <><Button onClick={() => void session.confirm()}>{creating ? 'Создать клиента' : 'Обновить карточку'}</Button>
          <Button tone="secondary" onClick={() => session.back()}>Вернуться к вводу</Button>{close}</>}
        {editor.phase === 'unknown' && <Button onClick={() => void session.retry()}>Повторить ту же команду</Button>}
        {['saved', 'rejected'].includes(editor.phase) && <>
          {(snapshot.targetId || editor.current) && <Button onClick={() => void session.reload(lease)}>Загрузить для новой правки</Button>}{close}</>}
      </div>
    </>}
  </section>;
}
