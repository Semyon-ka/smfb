import { randomUUID } from 'node:crypto';
import { command, quiet, tenantId } from './access-fixture.mjs';
import { executeSessionCommand } from '../dist/access/sessions.js';
import { customerCommands } from '../dist/customers/store.js';
import { recordTelegramConnection, recordTelegramDialog } from '../dist/customers/telegram.js';
import { transaction } from '../dist/database/transaction.js';

export const profile = (changes = {}) => ({ firstName: 'Тестовый заказчик', lastName: '', phones: [], note: '', ...changes });
export const createCustomer = (value = profile(), id = randomUUID()) => command('customer.create', id, 0, { profile: value });
export const updateCustomer = (id, version, value) => command('customer.update', id, version, { profile: value, confirmProfileChange: true });
export function saveCustomer(db, session, input, point = 'store-1', definition = customerCommands[input.type]) {
  return executeSessionCommand(db, session, point, input, definition, quiet);
}
export function telegramFixture(db, { tenant = tenantId, point = 'store-1', connectionId = randomUUID(), dialogId = randomUUID(), peerId = 'synthetic-peer-1', chatId = 'synthetic-chat-1' } = {}) {
  const scope = { tenantId: tenant, locationId: point };
  const connection = { id: connectionId, available: true };
  const dialog = { id: dialogId, connectionId, peerId, chatId, username: 'synthetic_person', displayName: 'Тестовый собеседник', available: true };
  transaction(db, () => { recordTelegramConnection(db, scope, connection); recordTelegramDialog(db, scope, dialog); });
  return { scope, connection, dialog };
}
