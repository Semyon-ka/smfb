import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { Ref } from 'react';
import { Button } from '../components/controls.js';
import { cashCommentKinds } from '../../settings/schema.js';
import type { SettingsConfiguration } from '../../settings/schema.js';
import { SettingsReader } from './reader.js';
import { staffFetch } from '../shell/staff-api.js';
import type { SettingsState } from './reader.js';
import { SettingsForm } from './form.js';
import type { SettingsSession } from './session.js';
import './form.css';
import { SettingsSections } from './sections.js';
import { TelegramSettings } from './telegram.js';
import { AiProviderConnection } from './ai-provider-connection.js';
import type { AiProviderClient } from './ai-provider-client.js';
import type { SettingsSection } from './sections.js';

const cashLabels = { deposit: 'Внесение денег', withdrawal: 'Изъятие денег', expense: 'Расход', discrepancy: 'Расхождение при пересчёте' };
const reasonLabels = { orderCancellation: 'Отмена заказа', stockWriteOff: 'Списание товара', recordCorrection: 'Исправление учёта' };
const rubles = new Intl.NumberFormat('ru-RU');
export function formatPrice(minor: string): string {
  const value = BigInt(minor);
  return `${rubles.format(value / 100n)},${String(value % 100n).padStart(2, '0')} ₽`;
}
const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
function Timestamp({ value }: { value: string }) { return <time dateTime={value}>{date.format(new Date(value))} UTC</time>; }

function DeliveryRulesView({ rules }: { rules: SettingsConfiguration['deliveryRules'] }) {
  if (!rules) return <p>Условия доставки ещё не настроены.</p>;
  const sources = ['site', 'offline', 'messenger'] as const;
  const labels = { site: 'Сайт', offline: 'Магазин', messenger: 'Мессенджеры' };
  const describe = (rule: { mode: string; minor?: string }) =>
    rule.mode === 'inherit' ? 'Общее значение' : rule.mode === 'disabled' ? 'Отключено' :
      rule.minor === undefined ? 'Не указано' : formatPrice(rule.minor);
  return <section aria-label="Условия доставки"><h3>Условия доставки</h3>
    <dl className="settings-facts">
      <div><dt>Общий минимум доставки</dt><dd>{describe(rules.common.minimum)}</dd></div>
      <div><dt>Общий порог бесплатной доставки</dt><dd>{describe(rules.common.freeThreshold)}</dd></div>
      {sources.map(source => <div key={source}><dt>{labels[source]}</dt><dd>
        Минимум: {describe(rules.sources[source].minimum)} · Порог: {describe(rules.sources[source].freeThreshold)}
      </dd></div>)}
      {rules.districts.map(district => <div key={district.code}><dt>Район {district.code}</dt><dd>
        Бесплатная доставка по порогу: {district.freeThresholdAllowed ? 'разрешена' : 'отключена'}
        {sources.map(source => <span key={source}> · {labels[source]}: {describe(district.sourceTariffs[source])}</span>)}
      </dd></div>)}
    </dl>
  </section>;
}

function Configuration({ configuration: c, section }: { configuration: SettingsConfiguration; section?: SettingsSection }) {
  const id = useId();
  const optional = cashCommentKinds.filter(kind => !c.cashCommentRequired[kind]);
  return <>
    {(!c.compositionRequired || optional.length > 0) && <aside className="settings-exceptions" aria-label="Разрешённые исключения">
      <h2>Разрешённые исключения</h2>
      {!c.compositionRequired && <p>Продажа сохраняет оплату и описание товара. Для сборного букета укажите компоненты. Складской расход остаётся неизвестным.</p>}
      {optional.length > 0 && <p>Комментарий необязателен: {optional.map(kind => cashLabels[kind].toLowerCase()).join(', ')}. Заполненные пояснения сохраняются.</p>}
    </aside>}
    <section className="settings-section" aria-labelledby={`${id}-prices`} hidden={section !== undefined && section !== 'tariffs' && section !== 'discounts'}>
      <h2 id={`${id}-prices`}>Тарифы и скидки</h2>
      <dl className="settings-facts">
        <div hidden={section === 'discounts'}><dt>Открытка · за один букет</dt><dd className="settings-price">{formatPrice(c.postcardPriceMinor)}</dd></div>
        <div hidden={section === 'tariffs'}><dt>Ручная скидка на товар</dt><dd>{c.discountPercentages.length ? c.discountPercentages.map(value => `${value}%`).join(' · ') : 'Новые ручные скидки отключены'}</dd></div>
      </dl>
      <p className="settings-help">Скидка не распространяется на открытки и доставку. Обновление тарифа не должно пересчитывать ранее внесённые цены.</p>
      <div hidden={section === 'discounts'}><h3>Доставка по районам</h3>
      {c.deliveryTariffs.length ? <dl className="settings-facts">{c.deliveryTariffs.map(tariff => <div key={tariff.code}>
        <dt>{tariff.label}<span className="settings-code">{tariff.code}</span></dt><dd className="settings-price">{formatPrice(tariff.priceMinor)}</dd>
      </div>)}</dl> : <p>Тарифы доставки не заданы. Неизвестная цена не означает бесплатную доставку.</p>}
      <DeliveryRulesView rules={c.deliveryRules} /></div>
    </section>
    <section className="settings-section" aria-labelledby={`${id}-rules`} hidden={section !== undefined && section !== 'rules'}>
      <h2 id={`${id}-rules`}>Состав и комментарии</h2>
      <dl className="settings-facts"><div><dt>Быстрые продажи при внедрении</dt><dd>{c.compositionRequired ? 'Отключены' : 'Разрешены'}</dd></div>
        {cashCommentKinds.map(kind => <div key={kind}><dt>{cashLabels[kind]}</dt><dd>{c.cashCommentRequired[kind] ? 'Комментарий обязателен' : 'Комментарий необязателен'}</dd></div>)}
      </dl>
      <p className="settings-help">Начатая продажа сохраняет своё правило состава. Настройки кассы не отменяют причины отмены, списания и исправления.</p>
    </section>
    <section className="settings-section" aria-labelledby={`${id}-reasons`} hidden={section !== undefined && section !== 'reasons'}>
      <h2 id={`${id}-reasons`}>Причины действий</h2>
      {(Object.keys(reasonLabels) as (keyof typeof reasonLabels)[]).map(kind => <div key={kind} className="settings-reason-group">
        <h3>{reasonLabels[kind]}</h3><dl className="settings-facts">{c.reasonSets[kind].map(reason => <div key={reason.code}>
          <dt>{reason.label}<span className="settings-code">{reason.code}</span></dt><dd>{reason.requiresComment ? 'С комментарием' : 'Комментарий необязателен'}</dd>
        </div>)}</dl>
      </div>)}
    </section>
  </>;
}

export function SettingsView({ state, reader, refreshRef }: { state: SettingsState; reader: SettingsReader; refreshRef?: Ref<HTMLButtonElement> }) {
  const { settings, history } = state;
  const [section, setSection] = useState<SettingsSection>('tariffs');
  const historyFocusPending = useRef(false);
  const historyLoadingRef = useRef<HTMLParagraphElement>(null);
  const historyErrorRef = useRef<HTMLDivElement>(null);
  const historyEmptyRef = useRef<HTMLParagraphElement>(null);
  const firstRevisionRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!historyFocusPending.current) return;
    if (state.phase !== 'ready' || history.phase === 'closed') { historyFocusPending.current = false; return; }
    const target = history.phase === 'loading' ? historyLoadingRef.current : history.phase === 'error'
      ? historyErrorRef.current : firstRevisionRef.current ?? historyEmptyRef.current;
    target?.focus();
    target?.scrollIntoView({ block: 'center' });
    if (history.phase !== 'loading') historyFocusPending.current = false;
  }, [state.phase, history]);
  useEffect(() => {
    if (!historyFocusPending.current || history.phase !== 'loading') return;
    const release = () => { historyFocusPending.current = false; };
    const releaseOnFocus = (event: FocusEvent) => {
      if (event.target !== historyLoadingRef.current) release();
    };
    document.addEventListener('pointerdown', release, true);
    document.addEventListener('keydown', release, true);
    document.addEventListener('focusin', releaseOnFocus, true);
    return () => {
      document.removeEventListener('pointerdown', release, true);
      document.removeEventListener('keydown', release, true);
      document.removeEventListener('focusin', releaseOnFocus, true);
    };
  }, [history.phase]);
  function showHistory(after = 0) {
    historyFocusPending.current = true;
    void reader.history(after);
  }
  function refresh() {
    if (reader.snapshot.phase !== 'loading' && reader.snapshot.phase !== 'denied') void reader.refresh();
  }
  return <div className="settings-page">
    <div className="settings-toolbar"><p className="settings-help">Правило комментария при расхождении действует для пересчёта кассы.</p>
      <Button type="button" tone="quiet" ref={refreshRef} onClick={refresh} aria-disabled={state.phase === 'loading'} disabled={state.phase === 'denied'}>Обновить настройки</Button>
    </div>
    {state.phase === 'loading' && <p role="status">Загружаем настройки…</p>}
    {state.phase === 'error' && <div role="alert"><h2>Не удалось загрузить настройки</h2><p>Загруженная ранее версия скрыта. Проверьте связь и повторите загрузку кнопкой «Обновить настройки».</p></div>}
    {state.phase === 'denied' && <p role="alert">Нет доступа к настройкам. Проверяем состояние входа и права.</p>}
    {state.phase === 'empty' && <section className="settings-section"><h2>Настройки ещё не заданы</h2><p>Цены и правила не заполнены. Значения по умолчанию не применены; нулевой тариф не подставлен.</p></section>}
    {state.phase === 'ready' && settings && <>
      <section className="settings-version" aria-label="Загруженная версия настроек">
        <h2>Загруженная версия {settings.version}</h2><p><Timestamp value={settings.data.createdAt} /></p>
        <p className="settings-help">ID автора: <span className="settings-identifier">{settings.data.createdBy}</span></p>
        <p className="settings-help">Повторная загрузка — по кнопке или при возвращении в рабочую область. Это не непрерывное обновление.</p>
      </section>
      <SettingsSections value={section} onChange={setSection} />
      <Configuration configuration={settings.data.configuration} section={section} />
      <section className="settings-section" aria-labelledby="settings-history">
        <h2 id="settings-history">История настроек</h2>
        {!reader.canReadHistory ? <p>Просмотр истории не разрешён вашим текущим набором прав.</p> : <>
          <p className="settings-help">От ранних версий к новым, до 100 изменений на странице. Время указано в UTC.</p>
          {history.phase === 'closed' && <Button type="button" tone="quiet" onClick={() => showHistory()}>Показать историю</Button>}
          {history.phase === 'loading' && <p className="settings-history-feedback" role="status" tabIndex={-1} ref={historyLoadingRef}>Загружаем историю…</p>}
          {history.phase === 'error' && <div className="settings-history-feedback" role="alert" tabIndex={-1} ref={historyErrorRef}><p>Не удалось загрузить историю. Это не означает, что изменений нет.</p>
            <Button type="button" tone="quiet" onClick={() => showHistory(history.after)}>Повторить загрузку истории</Button></div>}
          {history.phase === 'ready' && <>
            {history.revisions.length === 0 ? <p className="settings-history-feedback" tabIndex={-1} ref={historyEmptyRef}>Изменений после указанной версии нет.</p> : <ol className="settings-history-list">{history.revisions.map((revision, index) => <li key={revision.version} tabIndex={index === 0 ? -1 : undefined} ref={index === 0 ? firstRevisionRef : undefined}>
              <div className="settings-history-meta"><strong>Версия {revision.version}</strong><Timestamp value={revision.occurredAt} /></div>
              <p className="settings-help">ID автора: <span className="settings-identifier">{revision.actorId}</span></p>
              <p className="settings-reason">{!reader.canReadReason ? 'Причина скрыта правами доступа' : revision.reason ?? 'Причина недоступна'}</p>
            </li>)}</ol>}
            <div className="settings-history-actions">
              {history.after > 0 && <Button type="button" tone="quiet" onClick={() => showHistory()}>К началу истории</Button>}
              {history.hasMore && <Button type="button" tone="quiet" onClick={() => showHistory(history.revisions.at(-1)!.version)}>Следующие изменения</Button>}
            </div>
          </>}
        </>}
      </section>
    </>}
  </div>;
}

export function SettingsPage({ permissions, onAccessLost, session, aiProvider }: {
  permissions: readonly string[]; onAccessLost: () => void; session: SettingsSession['actions']; aiProvider?: AiProviderClient | undefined;
}) {
  const [reader] = useState(() => new SettingsReader(permissions, () => { session.accessLost(); onAccessLost(); }, staffFetch));
  const state = useSyncExternalStore(reader.subscribe, () => reader.snapshot);
  const owned = useSyncExternalStore(session.subscribe, () => session.snapshot);
  const [opening, setOpening] = useState(false), [openError, setOpenError] = useState(false);
  const [area, setArea] = useState<'rules' | 'channels' | 'ai'>('rules');
  const canOpenChannels = reader.canRead && state.phase !== 'denied';
  const aiLease = aiProvider && canOpenChannels ? session.lease : null;
  const live = useRef(false), pending = useRef(false), moveFocus = useRef(false);
  const region = useRef<HTMLDivElement>(null), status = useRef<HTMLHeadingElement>(null);
  const viewRefresh = useRef<HTMLButtonElement>(null);
  const phase = owned.editor?.phase, previous = useRef(phase);
  useEffect(() => { live.current = true; reader.start(); return () => { live.current = false; reader.dispose(); }; }, [reader]);
  useEffect(() => {
    if (moveFocus.current || (previous.current !== phase && region.current?.contains(document.activeElement))) {
      (status.current ?? viewRefresh.current)?.focus(); moveFocus.current = false;
    }
    previous.current = phase;
  }, [phase, opening, openError]);
  async function beginEdit() {
    if (pending.current || !session.lease || (session.snapshot.editor &&
        !['saved', 'rejected'].includes(session.snapshot.editor.phase))) return;
    const lease = session.lease; // BEFORE GET: a check invalidates it even in the same scope.
    pending.current = true; moveFocus.current = true; setOpening(true); setOpenError(false);
    try {
      await reader.refresh();
      if (!live.current || session.lease !== lease) return;
      const fresh = reader.snapshot;
      if (!['ready', 'empty'].includes(fresh.phase)) { setOpenError(true); return; }
      const opened = session.snapshot.editor ? session.restart(fresh.settings, lease) : session.open(fresh.settings, lease);
      if (!opened) setOpenError(true);
    } catch { if (live.current && session.lease === lease) setOpenError(true); }
    finally { pending.current = false; if (live.current) { moveFocus.current = true; setOpening(false); } }
  }
  function act(action: () => void) { moveFocus.current = true; action(); }
  function returnToView() {
    if (pending.current) return;
    moveFocus.current = true;
    if (!session.close()) { moveFocus.current = false; return; }
    setOpenError(false); void reader.refresh();
  }
  const editor = owned.editor;
  const title = opening ? 'Загружаем актуальные настройки…' : phase === 'confirming' ? 'Подтвердите изменение настроек' :
    phase === 'saving' ? 'Сохраняем настройки…' : phase === 'unknown' ? 'Результат сохранения неизвестен' :
      phase === 'conflict' ? 'Настройки изменились' : phase === 'saved' ? `Сохранена версия ${editor?.current?.version}` :
        phase === 'rejected' ? 'Изменение отклонено' : 'Изменение настроек';
  return <div className="settings-workflow" ref={region}>
    {(editor || opening || openError) && <div className="settings-page">
      <h2 className="settings-workflow-status" tabIndex={-1} ref={status}>{title}</h2>
      {opening && <p role="status">Дождитесь ответа. Новая форма откроется с загруженной версией.</p>}
      {openError && <p role="alert">Не удалось начать изменение. Проверьте связь и повторите загрузку.</p>}
      {editor && <>
        <p className="settings-help">Правило комментария при расхождении действует для пересчёта кассы.</p>
        {phase === 'editing' && <p>{editor.base ? `Основа ввода — версия ${editor.base.version}.` : 'Первоначальное заполнение. Значения не подставлены.'}</p>}
        {phase === 'confirming' && editor.draft && <>
          <p>Будет {editor.base ? `заменена версия ${editor.base.version}` : 'создана первая версия'}. Проверьте все предлагаемые значения.</p>
          <Configuration configuration={editor.draft.configuration} />
          <h3>Причина изменения</h3><p className="settings-reason">{editor.draft.reason}</p>
          <div className="settings-form-actions"><Button onClick={() => act(() => { void session.confirm(); })}>Сохранить настройки</Button>
            <Button tone="quiet" onClick={() => act(session.back)}>Вернуться к вводу</Button></div>
        </>}
        {phase === 'saving' && <p role="status">Дождитесь подтверждения сервера.</p>}
        {phase === 'unknown' && <><p role="alert">Сервер мог сохранить изменение. Повтор отправит ту же команду; новую правку пока начать нельзя.</p>
          <Button onClick={() => act(() => { void session.retry(); })}>Повторить сохранение</Button></>}
        {phase === 'conflict' && editor.current && <>
          <p role="alert">Изменение не применено. Сравните текущие настройки со своим вводом ниже.</p>
          <section aria-label="Текущая конфигурация"><h3>Текущая версия {editor.current.version}</h3>
            <Configuration configuration={editor.current.data.configuration} /></section>
          <Button tone="quiet" onClick={() => act(session.acceptCurrent)}>Принять текущую версию</Button>
          <h3>Ваш ввод</h3><p>«Проверить изменения» подготовит замену текущей версии. Затем потребуется отдельное подтверждение.</p>
        </>}
        {phase === 'saved' && <p role="status">Изменение подтверждено сервером. Новая правка начнётся с повторной загрузки.</p>}
        {phase === 'rejected' && <p role="alert">Изменение не сохранено. Ваш ввод оставлен ниже для сверки. «Отменить ввод» удалит его и откроет просмотр. Новая правка загрузит текущие значения и заменит этот ввод.</p>}
      </>}
      {(!editor || phase === 'saved' || phase === 'rejected') && <div className="settings-form-actions">
        <Button disabled={opening} onClick={() => void beginEdit()}>{editor ? 'Начать новое изменение' : 'Повторить загрузку для изменения'}</Button>
        {editor && <Button tone="quiet" disabled={opening} onClick={returnToView}>{phase === 'saved' ? 'К просмотру настроек' : 'Отменить ввод'}</Button>}
      </div>}
    </div>}
    {editor && owned.fields && ['editing', 'conflict', 'rejected', 'unknown', 'saving'].includes(editor.phase) &&
      <SettingsForm value={owned.fields} onChange={session.change} disabled={!['editing', 'conflict'].includes(editor.phase)}
        reviewOnly={['rejected', 'unknown', 'saving'].includes(editor.phase)} hideCancel={editor.phase === 'conflict'}
        onPrepare={() => { moveFocus.current = true; return editor.phase === 'conflict' ? session.resolveConflict() : session.prepare(); }}
        onCancel={returnToView} />}
    {!editor && !opening && <>
      {canOpenChannels && <nav className="settings-sections" aria-label="Области настроек">
        <Button tone="quiet" aria-current={area === 'rules' || area === 'ai' && !aiLease ? 'page' : undefined} onClick={() => setArea('rules')}>Правила точки</Button>
        <Button tone="quiet" aria-current={area === 'channels' ? 'page' : undefined} onClick={() => setArea('channels')}>Каналы</Button>
        {aiLease && <Button tone="quiet" aria-current={area === 'ai' ? 'page' : undefined} onClick={() => setArea('ai')}>ИИ</Button>}
      </nav>}
      {area === 'channels' && canOpenChannels ? <TelegramSettings session={session} onAccessLost={onAccessLost} /> :
        area === 'ai' && aiProvider && aiLease ? <AiProviderConnection client={aiProvider} lease={aiLease} readLease={() => session.lease}
          onAccessLost={() => { session.accessLost(); setArea('rules'); onAccessLost(); }} /> : <>
        <SettingsView state={state} reader={reader} refreshRef={viewRefresh} />
        {['ready', 'empty'].includes(state.phase) && <Button onClick={() => void beginEdit()}>{state.phase === 'empty' ? 'Заполнить настройки' : 'Изменить настройки'}</Button>}
      </>}
    </>}
  </div>;
}
