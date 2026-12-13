import { useSyncExternalStore } from 'react';
import { Button } from '../components/controls.js';
import { CustomerProfileView } from '../customer-picker/profile-view.js';
import type { CustomerProfileSession } from '../customer-picker/session.js';

type Props = { profile: CustomerProfileSession['actions']; customerId: string | null | undefined; live: () => boolean };

// Presentation only. The shared Workspace owner pins the opened target, raw fields and
// unknown command across conversation/route changes. No effect, new owner or automatic IO.
export function ChatCustomerProfile({ profile, customerId, live }: Props) {
  const state = useSyncExternalStore(profile.subscribe, () => profile.snapshot, () => profile.snapshot);
  const lease = profile.lease;
  if (!lease || ['inactive', 'denied', 'disposed'].includes(state.phase)) return null;
  if (state.phase === 'closed') return customerId === undefined ? null : customerId === null ?
    <p className="chats-meta">Клиент не привязан к диалогу.</p> :
    <div className="chats-actions"><Button tone="secondary" onClick={() => {
      if (live() && profile.lease === lease && profile.snapshot === state) void profile.openCustomer(customerId, lease);
    }}>Открыть карточку клиента</Button></div>;
  // A new-client form opened elsewhere is retained by its existing owner, not a create
  // capability added to chat. Return through the existing root menu to finish that form.
  if (state.targetId === null) return <p role="status" className="chats-meta">Открыта новая карточка клиента. Вернитесь к ней в разделе «Заказы».</p>;
  return <div data-chat-customer-profile data-chat-customer-target={state.targetId}>
    {customerId === undefined ? <p role="status" className="chats-meta">Ранее открытая карточка клиента.</p> :
      customerId !== state.targetId && <p role="status" className="chats-meta">Открыта карточка другого клиента.</p>}
    <CustomerProfileView session={profile} />
  </div>;
}
