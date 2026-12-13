import { useSyncExternalStore } from 'react';
import { Button } from '../components/controls.js';
import { CustomerPickerView } from './picker.js';
import { CustomerProfileView } from './profile-view.js';
import { CustomerTelegramView } from './telegram-view.js';
import type { TelegramInput } from './telegram-view.js';
import type { CustomerTelegramSession } from './telegram-session.js';
import type { CustomerPickerReader } from './reader.js';
import type { CustomerProfileSession } from './session.js';
import './page.css';

type Actions = CustomerProfileSession['actions'];

// The route owns presentation only. Workspace retains the scoped owner and unfinished
// fields across navigation; neither mounting nor saving selects a customer for an order.
type Props = { reader: CustomerPickerReader; session: Actions | null; telegram?: CustomerTelegramSession['actions'] | null; telegramInput?: TelegramInput | undefined };
export function CustomerPage({ reader, session, telegram = null, telegramInput }: Props) {
  return session ? <EditableCustomerPage reader={reader} session={session} telegram={telegram} telegramInput={telegramInput} /> :
    <><h2>Заказчик</h2><CustomerPickerView reader={reader} /></>;
}

function EditableCustomerPage({ reader, session, telegram, telegramInput }: Props & { session: Actions }) {
  return telegram && telegramInput ? <TelegramCustomerPage reader={reader} session={session} telegram={telegram} telegramInput={telegramInput}/> :
    <ProfileCustomerPage reader={reader} session={session}/>;
}
function TelegramCustomerPage({reader, session, telegram, telegramInput}: Props & {session: Actions; telegram: CustomerTelegramSession['actions']; telegramInput: TelegramInput}) {
  const snapshot = useSyncExternalStore(telegram.subscribe, () => telegram.snapshot, () => telegram.snapshot);
  if (snapshot.phase !== 'closed') return <CustomerTelegramView session={telegram} input={telegramInput}/>;
  return <ProfileCustomerPage reader={reader} session={session} telegram={telegram} telegramInput={telegramInput}/>;
}
function ProfileCustomerPage({ reader, session, telegram, telegramInput }: Props & { session: Actions }) {
  const profile = useSyncExternalStore(session.subscribe, () => session.snapshot, () => session.snapshot);
  const picker = useSyncExternalStore(reader.subscribe, () => reader.snapshot, () => reader.snapshot);
  // Capture the verified render's lease and choice: an old callback cannot borrow a new lease.
  const lease = session.lease, telegramLease = telegram?.lease, selectedId = picker.selected?.id;
  const clearChoice = () => { const state = reader.snapshot; reader.edit(state.kind, state.query); };
  if (profile.phase !== 'closed') return <CustomerProfileView session={session} />;
  return <>
    <div className="customer-page-heading"><h2>Заказчик</h2>
      {lease && <Button tone="secondary" onClick={() => { if (session.openNew(lease)) clearChoice(); }}>Новый клиент</Button>}
    </div>
    <CustomerPickerView reader={reader} />
    {lease && selectedId && <div className="customer-page-actions"><Button tone="secondary" onClick={() => {
      // Always load the complete fresh profile. The picker's projection deliberately omits
      // the note and is never an editable base. Drop that projection even if the GET fails.
      void session.openCustomer(selectedId, lease);
      if (session.snapshot.phase === 'loading' && session.snapshot.targetId === selectedId) clearChoice();
    }}>Изменить карточку</Button>
      {telegram && telegramInput && telegramLease && <Button tone="secondary" onClick={() => {
        void telegram.openCustomer(selectedId,telegramLease);
        if (telegram.snapshot.phase === 'loading' && telegram.snapshot.targetId === selectedId) {
          clearChoice(); telegramInput.change('query',''); telegramInput.change('choice','');
        }
      }}>Telegram-контакты</Button>}
    </div>}
  </>;
}
