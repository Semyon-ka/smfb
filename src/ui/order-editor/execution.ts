import { exact, isUuid, textField } from '../../customers/schema.js';
import { OrderReadError } from '../../orders/client-reads.js';
import { record } from '../../stock/schema.js';

export const executionActions = ['fulfillment.admit', 'fulfillment.admit.unpaid', 'fulfillment.take', 'fulfillment.continue'] as const;
export type ExecutionAction = (typeof executionActions)[number];
export type ExecutionInput = Readonly<{ comment: string; deliveryPending: boolean }>;
type Stage = 'draft' | 'agreed' | 'ready_for_assembly' | 'executing' | 'cancelled';
type Action = 'admit' | 'admit_unpaid' | 'take' | 'continue';
type Basis = 'paid' | 'delivery_pending' | 'unpaid';
export type Execution = Readonly<{
  id: string; version: number; orderVersion: number; orderStage: 'draft' | 'agreed' | 'cancelled'; stage: Stage;
  executorId: string | null; communicationOwnerId: string | null; actualAssemblerId: string | null;
  actualAssemblerIds: readonly string[];
  basis: Basis | null; lastAction: Action | null; lastActorId: string | null;
}>;
export type ExecutionHistory = Readonly<{ events: readonly Readonly<{
  version: number; action: Action; actorId: string; occurredAt: string; comment: string;
}>[]; hasMore: boolean }>;

const invalid = (): never => { throw new OrderReadError('invalid_response'); };
const uuid = (value: unknown): value is string => isUuid(value) && value.length === 36;
const optionalId = (value: unknown): value is string | null => value === null || uuid(value);
const integer = (value: unknown, minimum: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
const orderStage = (value: unknown): value is Execution['orderStage'] => value === 'draft' || value === 'agreed' || value === 'cancelled';
const action = (value: unknown): value is Action => value === 'admit' || value === 'admit_unpaid' || value === 'take' || value === 'continue';
const stage = (value: unknown): value is Stage => orderStage(value) || value === 'ready_for_assembly' || value === 'executing';
const basis = (value: unknown): value is Basis => value === 'paid' || value === 'delivery_pending' || value === 'unpaid';

export function readExecution(raw: unknown, orderId: string): Execution {
  if (!record(raw) || !integer(raw.version, 0) || !record(raw.data)) return invalid();
  const item = raw.data;
  if (!uuid(item.id) || item.id !== orderId || !integer(item.orderVersion, 1) || !orderStage(item.orderStage) ||
      !stage(item.stage) || !optionalId(item.executorId) || !optionalId(item.communicationOwnerId) ||
      !optionalId(item.actualAssemblerId) || !optionalId(item.lastActorId) ||
      !(item.lastAction === null || action(item.lastAction))) return invalid();
  const authors = item.actualAssemblerIds;
  if (authors !== undefined && (!Array.isArray(authors) || !authors.every(uuid) ||
      new Set(authors).size !== authors.length ||
      item.actualAssemblerId !== (authors.length === 1 ? authors[0] : null))) return invalid();
  const actualAssemblerIds = authors ?? (item.actualAssemblerId ? [item.actualAssemblerId] : []);
  let admission: Basis | null = null;
  if (raw.version === 0) {
    if (item.admission !== null || item.stage !== item.orderStage || item.executorId !== null ||
        item.lastActorId !== null || item.lastAction !== null) return invalid();
  } else {
    if (!record(item.admission) || !basis(item.admission.basis) || !item.lastActorId || !item.lastAction ||
        (item.orderStage === 'cancelled' ? item.stage !== 'cancelled' :
          item.orderStage !== 'agreed' || (item.stage !== 'ready_for_assembly' && item.stage !== 'executing')) ||
        (item.stage === 'executing' ? !item.executorId : item.stage === 'ready_for_assembly' && item.executorId !== null)) return invalid();
    admission = item.admission.basis;
  }
  return Object.freeze({ id: orderId, version: raw.version, orderVersion: item.orderVersion, orderStage: item.orderStage,
    stage: item.stage, executorId: item.executorId, communicationOwnerId: item.communicationOwnerId,
    actualAssemblerId: item.actualAssemblerId, actualAssemblerIds: Object.freeze([...actualAssemblerIds]),
    basis: admission, lastAction: item.lastAction, lastActorId: item.lastActorId });
}

export function readExecutionHistory(raw: unknown, after: number): ExecutionHistory {
  if (!exact(raw, ['events', 'hasMore']) || !Array.isArray(raw.events) || raw.events.length > 100 ||
      typeof raw.hasMore !== 'boolean' || raw.hasMore && raw.events.length !== 100) return invalid();
  let last = after;
  const events = raw.events.map((item: unknown) => {
    if (!record(item) || !integer(item.version, 1) || item.version !== last + 1 || !action(item.action) ||
        !uuid(item.actorId) || !textField(item.comment, 900, true) || typeof item.occurredAt !== 'string' ||
        !Number.isFinite(Date.parse(item.occurredAt))) return invalid();
    last = item.version;
    return Object.freeze({ version: item.version, action: item.action, actorId: item.actorId, comment: item.comment, occurredAt: item.occurredAt });
  });
  return Object.freeze({ events: Object.freeze(events), hasMore: raw.hasMore });
}

export function canRequestExecution(type: ExecutionAction, view: Execution, actorId: string, canExecute: boolean): boolean {
  if (view.orderStage !== 'agreed' || view.version >= Number.MAX_SAFE_INTEGER) return false;
  switch (type) {
    case 'fulfillment.admit': return view.version === 0;
    case 'fulfillment.admit.unpaid': return view.basis !== 'unpaid';
    case 'fulfillment.take': return canExecute && view.stage === 'ready_for_assembly';
    case 'fulfillment.continue': return canExecute && view.stage === 'executing' && view.executorId !== actorId;
  }
}

export function executionPayload(type: ExecutionAction, orderVersion: number, input: ExecutionInput, deliveryPending: boolean) {
  if (type === 'fulfillment.take') return { orderVersion };
  if (type === 'fulfillment.continue')
    return textField(input.comment, 900, true) ? { orderVersion, comment: input.comment } : null;
  if (typeof input.deliveryPending !== 'boolean' || deliveryPending && !input.deliveryPending) return null;
  const common = { orderVersion, confirmDeliveryPending: deliveryPending && input.deliveryPending };
  if (type === 'fulfillment.admit') return common;
  return textField(input.comment, 900, true) ? { ...common, confirmUnpaid: true, comment: input.comment } : null;
}
