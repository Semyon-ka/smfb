import { keys } from '../../stock/requests/schema.js';

// Memory-only unfinished input, not a command or a new status/reason policy.
export type StockRequestStateInput = Readonly<{ status: string; comment: string }>;
export const emptyStateInput = (): StockRequestStateInput => Object.freeze({ status: '', comment: '' });
export function copyStateInput(input: unknown): StockRequestStateInput {
  const copy: unknown = structuredClone(input);
  if (!keys(copy, ['status', 'comment']) || typeof copy.status !== 'string' || typeof copy.comment !== 'string')
    throw new Error('INVALID_STATE_INPUT');
  return Object.freeze({ status: copy.status, comment: copy.comment });
}
