import { randomUUID } from 'node:crypto';
import { command, quiet } from './access-fixture.mjs';
import { executeSessionCommand } from '../dist/access/sessions.js';
import { stockCommands } from '../dist/stock/core.js';

export const product = (changes = {}) => ({ name: 'Учебная роза', description: '', category: '', properties: {}, unit: 'piece', ...changes });
export const createProduct = (value = product(), id = randomUUID()) => command('stock.product.create', id, 0, { product: value });
export const receipt = (productId, changes = {}, id = randomUUID()) => command('stock.lot.receive', id, 0, {
  productId, receivedAt: '2026-09-01T10:00:00.000Z', quantity: { packs: 1, unitsPerPack: 25, estimate: false },
  retailPriceMinor: '30000', purchasePriceMinor: null, ...changes,
});
export const account = (kind = 'free', referenceId = null, wasAssembled = false) => ({ kind, referenceId, wasAssembled });
export const move = (id, version, from, to, units, kind = 'allocate') => command('stock.lot.move', id, version, { from, to, quantity: { units }, kind, reason: 'Учебное движение' });
export function saveStock(db, sessionId, input, point = 'store-1', definition = stockCommands[input.type]) {
  return executeSessionCommand(db, sessionId, point, input, definition, quiet);
}
