import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../components/controls.js';

type Message = Readonly<{ id: string; sequence: number; revision: number; text: string }>;
export type OrderSelection = Readonly<{
  conversationId: string; messageId: string;
  messages: readonly Message[];
}>;
export type OrderProposal = Readonly<{
  quantity: number; product: string; requestedTime: string; exclusions: readonly string[];
  fulfillment: 'pickup' | 'delivery' | null; followUp: string | null; sourceIds: readonly string[];
}>;
export type ProposeOrder = (selection: OrderSelection) => Promise<OrderProposal>;

export function orderSelectionKey({ conversationId, messageId, messages }: OrderSelection): string {
  return JSON.stringify([conversationId, messageId, messages.map(({ sequence, revision }) => [sequence, revision])]);
}

type Props = {
  selection: OrderSelection;
  draftScope?: object;
  isCurrent?: () => boolean;
  canReview: boolean;
  propose: ProposeOrder;
  onUseInDraft: (proposal: OrderProposal) => void;
};

type Review = { phase: 'idle' | 'pending' | 'error' } | { phase: 'ready'; proposal: OrderProposal };

// The caller supplies the authorized selection and local draft action.
export function OrderSuggestion({ canReview, ...props }: Props) {
  const { messageId, messages } = props.selection;
  if (!canReview || !messages.some(message => message.id === messageId)) return null;
  return <SuggestionReview key={orderSelectionKey(props.selection)} {...props} />;
}

function SuggestionReview({ selection, propose, onUseInDraft, draftScope, isCurrent }: Omit<Props, 'canReview'>) {
  const heading = useId();
  const [stored, setReview] = useState<{ scope: typeof draftScope; review: Review } | null>(null);
  const review = stored && stored.scope === draftScope ? stored.review : { phase: 'idle' as const };
  const action = useRef<typeof stored>(null);
  const active = useRef<{ scope: typeof draftScope } | null>(null);
  useLayoutEffect(() => {
    active.current = { scope: draftScope };
    return () => { active.current = null; };
  }, [draftScope]);
  const live = () => active.current !== null && active.current.scope === draftScope && isCurrent?.() !== false;
  const update = (next: Review) => {
    const state = { scope: draftScope, review: next };
    action.current = state;
    setReview(state);
  };
  async function request() {
    const current = action.current;
    if (!live() ||
      (current && current.scope === draftScope && (current.review.phase === 'pending' || current.review.phase === 'ready'))) return;
    update({ phase: 'pending' });
    try {
      const proposal = await propose(selection);
      if (!live()) return;
      if (!proposal.sourceIds.length || proposal.sourceIds.some(id => !selection.messages.some(message => message.id === id))) {
        update({ phase: 'error' });
        return;
      }
      update({ phase: 'ready', proposal });
    } catch {
      if (live()) update({ phase: 'error' });
    }
  }

  const proposal = review.phase === 'ready' ? review.proposal : null;
  return <section className="chats-orders" aria-labelledby={heading}>
    <h3 id={heading}>Разбор выбранного сообщения</h3>
    {review.phase !== 'ready' && <Button tone="secondary" disabled={review.phase === 'pending'} onClick={() => { void request(); }}>
      Предложить поля заказа
    </Button>}
    <p role="status">{review.phase === 'pending' ? 'Разбираем сообщение…' :
      review.phase === 'error' ? 'Не удалось получить предложение. Заполните заказ вручную или повторите.' :
      review.phase === 'ready' ? 'Предложение готово.' : null}</p>
    {proposal && <>
        <dl>
          <dt>Что нужно</dt><dd>{proposal.quantity} × {proposal.product}</dd>
          <dt>К какому времени</dt><dd>{proposal.requestedTime}</dd>
          {proposal.exclusions.length > 0 && <><dt>Исключить</dt><dd>{proposal.exclusions.join(', ')}</dd></>}
          <dt>Получение</dt><dd>{proposal.fulfillment === 'pickup' ? 'Самовывоз' :
            proposal.fulfillment === 'delivery' ? 'Доставка' : 'Нужно уточнить'}</dd>
        </dl>
        {proposal.followUp && <p>Вопрос клиенту: {proposal.followUp}</p>}
        <details><summary>Исходные сообщения</summary><ul>
          {selection.messages.filter(message => proposal.sourceIds.includes(message.id)).map(message => <li key={message.id}>{message.text}</li>)}
        </ul></details>
        <div className="settings-form-actions">
          <Button onClick={() => {
            if (!live() || action.current?.review.phase !== 'ready' || action.current.scope !== draftScope) return;
            update({ phase: 'idle' });
            onUseInDraft(proposal);
          }}>Перенести в черновик</Button>
          <Button tone="quiet" onClick={() => update({ phase: 'idle' })}>Отклонить</Button>
        </div>
    </>}
  </section>;
}
