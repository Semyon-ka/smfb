import { useEffect, useRef, useState } from 'react';
import { Button, Select } from '../components/controls.js';
import { rubles } from '../lot-prices/client.js';
import { photoLimit, todayClient, TodayRequestError } from './client.js';
import type { TodayBouquetPage, TodayPhotoChoice, TodayPhotoKey, TodaySelection, TodayVariantPage } from './client.js';
import type { TodayStaffState } from '../../catalog/today/standalone.js';
import './page.css';

type Choice = TodaySelection & { label: string };
type Edit = { base: number; rows: Choice[] };
type Preview = { offerId: string; url: string };
const emptyVariants: TodayVariantPage = { options: [], nextAfter: null };
const emptyBouquets: TodayBouquetPage = { bouquets: [], nextAfter: null };
const photoLabels = { missing: 'Нет фото', linked: 'Фото прикреплено', approved: 'Фото согласовано', revoked: 'Фото отозвано' };
const labelOf = (row: { title: string; sizeLabel: string | null; priceMinor: string | null }) =>
  [row.title, row.sizeLabel, row.priceMinor === null ? null : rubles(row.priceMinor)].filter(Boolean).join(' · ');
const explanation = (error: unknown) => {
  const status = error instanceof TodayRequestError ? error.status : 0;
  if (status === 401 || status === 403) return 'Доступ к действию изменился. Обновите состояние.';
  if (status === 409) return 'Черновик или публикация изменились. Проверьте текущее состояние.';
  if (status === 413) return 'Выберите изображение размером до 10 МБ.';
  if (status === 429) return 'Лимит операций с фото. Повторите позже.';
  if (status === 400 || status === 404) return 'Проверьте выбранный букет, актуальность варианта и фото.';
  return 'Ответ сервера не подтверждён. Обновите состояние перед повтором.';
};

export function TodayPage({ onAccessLost, choosePhoto, photoChoice, consumePhoto, fetcher }: {
  onAccessLost: () => void;
  choosePhoto: (key: TodayPhotoKey) => void;
  photoChoice: TodayPhotoChoice | null;
  consumePhoto: (choice: TodayPhotoChoice) => void;
  fetcher?: typeof fetch;
}) {
  const api = todayClient(fetcher);
  const [state, setState] = useState<TodayStaffState | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [variant, setVariant] = useState(''), [bouquet, setBouquet] = useState('');
  const [variants, setVariants] = useState<TodayVariantPage>(emptyVariants);
  const [bouquets, setBouquets] = useState<TodayBouquetPage>(emptyBouquets);
  const [preview, setPreview] = useState<Preview | null>(null);
  const active = useRef<AbortController | null>(null);
  const consumed = useRef(new WeakSet<TodayPhotoChoice>());
  const accessLost = useRef(onAccessLost);
  accessLost.current = onAccessLost;
  const previewURL = useRef<string | null>(null);

  function hidePreview() {
    if (previewURL.current) URL.revokeObjectURL(previewURL.current);
    previewURL.current = null;
    setPreview(null);
  }
  async function refresh(signal: AbortSignal) {
    try {
      const current = await api.read(signal);
      if (signal.aborted) return;
      if (!current.rights.edit) {
        setEdit(null);
        setVariants(emptyVariants);
        setBouquets(emptyBouquets);
        setVariant('');
        setBouquet('');
      }
      if (!current.rights.approvePhoto) hidePreview();
      setState(current);
      setStale(false);
      return current;
    } catch (error) {
      if (signal.aborted) return;
      setStale(true);
      hidePreview();
      if (error instanceof TodayRequestError && [401, 403, 404].includes(error.status)) {
        setState(null);
        accessLost.current();
      }
      throw error;
    }
  }
  function run(work: (signal: AbortSignal) => Promise<unknown>) {
    if (active.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setBusy(true);
    setNotice('');
    void (async () => {
      try { await work(signal); }
      catch (error) { if (!signal.aborted) setNotice(explanation(error)); }
      finally {
        if (active.current === controller) {
          active.current = null;
          setBusy(false);
        }
      }
    })();
  }
  useEffect(() => {
    run(refresh);
    return () => {
      active.current?.abort();
      active.current = null;
      if (previewURL.current) URL.revokeObjectURL(previewURL.current);
      previewURL.current = null;
    };
  // Mount belongs to one verified shell scope. A different scope remounts this page.
  }, []);

  function change(work: (signal: AbortSignal) => Promise<unknown>, message: string, closeEdit = false) {
    run(async signal => {
      hidePreview();
      try {
        await work(signal);
        if (closeEdit) setEdit(null);
      } catch (error) {
        if (!signal.aborted) {
          // A transport failure can come after a commit. Refresh before allowing a new intent.
          try { await refresh(signal); } catch { /* The original result still determines the message. */ }
        }
        throw error;
      }
      await refresh(signal);
      if (!signal.aborted) setNotice(message);
    });
  }
  const locked = busy || stale;
  const draft = state?.draft;
  useEffect(() => {
    if (!photoChoice || consumed.current.has(photoChoice) || !state || locked) return;
    consumed.current.add(photoChoice);
    consumePhoto(photoChoice);
    const { file, offerId, revision, generation } = photoChoice;
    if (file.size < 12 || file.size > photoLimit) { setNotice('Выберите изображение размером до 10 МБ.'); return; }
    change(async signal => {
      const current = await refresh(signal);
      if (!current) return;
      const target = current.draft;
      if (!current.rights.attach) throw new TodayRequestError(403);
      if (!target || target.stale || generation !== current.generation || revision !== target.revision ||
          !target.offers.some(item => item.offerId === offerId && item.photo === 'missing')) throw new TodayRequestError(409);
      await api.upload({ offerId, revision, generation }, file, signal);
    }, 'Фото прикреплено.');
  }, [photoChoice, state, locked]);
  function openEditor() {
    if (!state?.rights.edit) return;
    run(async signal => {
      const [price, stock] = await Promise.all([api.variants(null, signal), api.bouquets(null, signal)]);
      const rows = state.draft?.offers.flatMap(offer =>
        offer.selection ? [{ ...offer.selection, label: labelOf(offer) }] : []) ?? [];
      if (state.draft && rows.length !== state.draft.offers.length) {
        setNotice('У старого черновика нет привязки к варианту. Выберите его состав заново.');
      }
      setVariants(price);
      setBouquets(stock);
      setVariant('');
      setBouquet('');
      hidePreview();
      setEdit({ base: state.version, rows });
    });
  }
  const selectedVariant = variants.options.find(item => item.variantId === variant);
  const selectedBouquet = bouquets.bouquets.find(item => item.id === bouquet);
  function add() {
    if (!edit || !selectedVariant || !selectedBouquet || edit.rows.some(item => item.bouquetId === selectedBouquet.id)) return;
    setEdit({ ...edit, rows: [...edit.rows, { offerId: crypto.randomUUID(), cardId: selectedVariant.cardId,
      variantId: selectedVariant.variantId, variantRevision: String(selectedVariant.priceVersion), bouquetId: selectedBouquet.id,
      label: labelOf({ ...selectedVariant, priceMinor: selectedVariant.unitPriceMinor }) + ' · ' + selectedBouquet.name }] });
    setBouquet('');
  }
  const allApproved = !!draft?.offers.length && draft.offers.every(offer => offer.photo === 'approved');
  return <div className="today-work" aria-busy={busy}>
    <div className="today-actions">
      <Button tone="secondary" disabled={busy} onClick={() => run(async signal => { hidePreview(); await refresh(signal); })}>
        Обновить состояние
      </Button>
    </div>
    {busy && <p role="status">Выполняется запрос…</p>}
    {notice && <p role="status">{notice}</p>}
    {!state && !busy && !notice && <p>Состояние витрины недоступно.</p>}
    {state && <section aria-labelledby="today-draft">
      <h2 id="today-draft">Черновик</h2>
      {!draft && <p>Черновика нет.</p>}
      {draft && <p>{draft.stale ? 'Состав витрины изменился. Сохраните черновик заново.' :
        draft.reviewed ? 'Черновик согласован.' : 'Черновик сохранён.'}</p>}
      {!edit && state.rights.edit && <div>
        <Button tone="secondary" disabled={locked} onClick={openEditor}>{draft ? 'Изменить состав' : 'Создать черновик'}</Button>
      </div>}
      {edit && state.rights.edit && <div className="today-form">
        {edit.base !== state.version && <p>Черновик изменился. Закройте подбор и откройте его заново.</p>}
        <div>
          <label htmlFor="today-variant">Вариант из каталога</label>
          <Select id="today-variant" value={variant} onChange={setVariant} disabled={locked}
            options={[{ value: '', label: 'Выберите вариант' }, ...variants.options.map(item => ({
              value: item.variantId, label: labelOf({ ...item, priceMinor: item.unitPriceMinor }),
            }))]} />
          {variants.nextAfter && <Button tone="quiet" disabled={locked} onClick={() => run(async signal => {
            const next = await api.variants(variants.nextAfter, signal);
            setVariants({ options: [...variants.options, ...next.options], nextAfter: next.nextAfter });
          })}>Ещё варианты</Button>}
        </div>
        <div>
          <label htmlFor="today-bouquet">Готовый букет</label>
          <Select id="today-bouquet" value={bouquet} onChange={setBouquet} disabled={locked}
            options={[{ value: '', label: 'Выберите готовый букет' }, ...bouquets.bouquets.map(item => ({
              value: item.id, label: item.name, disabled: edit.rows.some(row => row.bouquetId === item.id),
            }))]} />
          {bouquets.nextAfter && <Button tone="quiet" disabled={locked} onClick={() => run(async signal => {
            const next = await api.bouquets(bouquets.nextAfter, signal);
            setBouquets({ bouquets: [...bouquets.bouquets, ...next.bouquets], nextAfter: next.nextAfter });
          })}>Ещё букеты</Button>}
        </div>
        {(!variants.options.length || !bouquets.bouquets.length) && <p>Для добавления нужны вариант из каталога и доступный готовый букет.</p>}
        <div><Button tone="secondary" disabled={locked || !selectedVariant || !selectedBouquet} onClick={add}>Добавить в черновик</Button></div>
        {!!edit.rows.length && <ul>{edit.rows.map(row => <li key={row.offerId}>
          <span className="today-offer">{row.label}</span>
          <Button tone="quiet" disabled={locked} aria-label={'Убрать из подбора · ' + row.label}
            onClick={() => setEdit({ ...edit, rows: edit.rows.filter(item => item.offerId !== row.offerId) })}>Убрать</Button>
        </li>)}</ul>}
        {draft && <p>После сохранения нового состава фото нужно прикрепить и согласовать заново.</p>}
        <div className="today-actions">
          <Button disabled={locked || edit.base !== state.version || !edit.rows.length}
            onClick={() => change(signal => api.change('draft', state, {
              offers: edit.rows.map(({ offerId, cardId, variantId, variantRevision, bouquetId }) =>
                ({ offerId, cardId, variantId, variantRevision, bouquetId })),
            }, signal), 'Черновик сохранён.', true)}>Сохранить черновик</Button>
          <Button tone="quiet" disabled={busy} onClick={() => setEdit(null)}>Закрыть подбор</Button>
        </div>
      </div>}
      {!edit && draft && <ul>{draft.offers.map(offer => {
        const key = { offerId: offer.offerId, generation: state.generation, revision: draft.revision };
        const photoLocked = locked || draft.stale;
        return <li key={offer.offerId}>
          <div className="today-offer"><strong>{labelOf(offer)}</strong><span className="today-meta">{photoLabels[offer.photo]}</span>
            {preview?.offerId === offer.offerId && <img className="today-photo" src={preview.url} alt={'Фото · ' + offer.title} />}
          </div>
          <div className="today-actions">
            {offer.photo === 'missing' && state.rights.attach && <Button tone="secondary" disabled={photoLocked}
              aria-label={'Прикрепить фото · ' + offer.title} onClick={() => choosePhoto(key)}>Прикрепить фото</Button>}
            {(offer.photo === 'linked' || offer.photo === 'approved') && state.rights.approvePhoto && <>
              <Button tone="quiet" disabled={photoLocked} aria-label={'Посмотреть фото · ' + offer.title} onClick={() => run(async signal => {
                const blob = await api.previewPhoto(key, signal);
                hidePreview();
                const url = URL.createObjectURL(blob);
                previewURL.current = url;
                setPreview({ offerId: offer.offerId, url });
              })}>Посмотреть фото</Button>
              {offer.photo === 'linked' && <Button tone="secondary" disabled={photoLocked}
                onClick={() => change(signal => api.approvePhoto(key, signal), 'Фото согласовано.')}>Согласовать фото</Button>}
            </>}
          </div>
        </li>;
      })}</ul>}
      {!edit && draft && !state.rights.attach && draft.offers.some(offer => offer.photo === 'missing') &&
        <p>Фото может прикрепить сотрудник с назначенным правом.</p>}
      {!edit && draft && state.rights.manage && <div className="today-actions">
        {draft.reviewed
          ? <Button disabled={locked || draft.stale || !allApproved || !state.rights.edit}
              onClick={() => change(signal => api.change('publish', state, { draftRevision: draft.revision }, signal),
                'Публикация сохранена.')}>Опубликовать</Button>
          : <Button disabled={locked || draft.stale || !allApproved}
              onClick={() => change(signal => api.change('approve', state, { draftRevision: draft.revision }, signal),
                'Черновик согласован.')}>Согласовать черновик</Button>}
      </div>}
      {!edit && draft?.reviewed && state.rights.manage && !!state.live?.offers.length &&
        <p>Публикация заменит текущий состав витрины.</p>}
    </section>}
    {state?.rights.manage && <section aria-labelledby="today-live">
      <h2 id="today-live">На витрине</h2>
      {!state.live?.offers.length && <p>Нет опубликованных букетов.</p>}
      {state.live?.offers.length && !state.live.available ? <p>Текущая публикация временно недоступна на витрине.</p> : null}
      {state.live && !!state.live.offers.length && <ul>{state.live.offers.map(offer => <li key={offer.offerId}>
        <div className="today-offer"><strong>{labelOf(offer)}</strong>
          {!offer.available && <span className="today-meta">Скрыт · букет недоступен</span>}</div>
        <Button tone="secondary" disabled={locked || !!edit} aria-label={'Снять с витрины · ' + labelOf(offer)}
          onClick={() => change(signal => api.change('unpublish', state, {
            offerId: offer.offerId, liveRevision: state.live!.revision,
          }, signal), 'Букет снят с витрины.')}>Снять</Button>
      </li>)}</ul>}
    </section>}
  </div>;
}
