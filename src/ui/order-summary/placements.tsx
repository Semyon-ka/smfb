import { useRef } from 'react';
import { Button } from '../components/controls.js';
import type { EditorCurrent } from '../order-editor/client.js';
import type { OrderPlacementState } from './order-placement.js';

type Props = { current: EditorCurrent; placement: OrderPlacementState | null; enabled: boolean; onLoad: (next: boolean) => void };
export function OrderPlacements({ current, placement, enabled, onLoad }: Props) {
 const heading = useRef<HTMLHeadingElement>(null);
 const page = placement?.state === 'ready' ? placement.page : null;
 const busy = placement?.state === 'loading';
 const load = (button: HTMLButtonElement, next: boolean) => {
  if (button.ownerDocument.activeElement === button) heading.current?.focus();
  onLoad(next);
 };
 return <section className="order-summary" aria-label="Где букеты" aria-busy={busy}>
  <h3 ref={heading} tabIndex={-1}>Где букеты</h3>
  {busy && <p role="status">Загружаем местонахождение…</p>}
  {placement?.state === 'denied' && <p role="status">Местонахождение букетов скрыто по правам доступа.</p>}
  {placement?.state === 'unavailable' && <p role="status">Не удалось загрузить местонахождение.</p>}
  {page && (page.rows.length ? <ul className="order-summary-items">
   {page.rows.map(row => {
    const position = current.pricing?.items.findIndex(item => item.lineId === row.lineId) ?? -1;
    return <li key={row.id}><strong>{row.name}</strong>
     <span>{position >= 0 ? 'Позиция ' + (position + 1) + ' · ' : ''}Экземпляр {row.unitNumber}</span>
     <span>{row.placement === 'point' ? row.point ?? 'Точка не указана'
      : 'В пути: ' + (row.source ?? 'Точка отправления') + ' → ' + (row.destination ?? 'Точка назначения')}</span>
    </li>;
   })}
  </ul> : <p>В заказе пока нет доступных собранных букетов.</p>)}
  <div className="order-editor-actions">
   <Button tone="secondary" disabled={!enabled || busy} onClick={event => load(event.currentTarget, false)}>{placement ? 'Обновить' : 'Показать'}</Button>
   {page?.next && <Button tone="quiet" disabled={!enabled} onClick={event => load(event.currentTarget, true)}>Показать ещё</Button>}
  </div>
 </section>;
}
