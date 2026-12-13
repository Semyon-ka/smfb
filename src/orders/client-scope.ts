import type { ShellContext } from '../ui/shell/workspace.js';
import { isUuid, textField } from '../customers/schema.js';
import { OrderReadError } from './client-reads.js';

// Shared shape/identity boundary for order owners, NOT server authorization.
export function orderClientScope(input: ShellContext) {
  let c: ShellContext;
  try { c = structuredClone(input); } catch { throw new OrderReadError('invalid_query'); }
  const l = c?.location, a = c?.access;
  if (!textField(c?.tenantId, 256) || !isUuid(c?.actorId) || !l || !textField(l.id, 128) ||
      !['store', 'warehouse'].includes(l.kind) || !a || !textField(a.assignmentId, 256) ||
      !Number.isSafeInteger(a.version) || a.version < 1 || !Array.isArray(a.permissions) || a.permissions.length > 128 ||
      !Array.from(a.permissions).every(p => textField(p, 80))) throw new OrderReadError('invalid_query');
  const permissions = [...new Set(a.permissions)].sort();
  const canRead = ['section.orders', 'orders.read'].every(p => permissions.includes(p));
  return Object.freeze({ actorId: c.actorId, locationId: l.id,
    key: JSON.stringify([c.tenantId, c.actorId, l.id, l.kind, a.assignmentId, a.version, permissions]),
    canRead, canCreate: canRead && permissions.includes('orders.write'), canCancel: canRead && permissions.includes('orders.cancel') });
}
