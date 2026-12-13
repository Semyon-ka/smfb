import type { Database } from 'better-sqlite3';
import type { CommandContext, Data } from '../platform/commands.js';
import { CommandError } from '../platform/commands.js';
import { requirePermissions } from '../access/policy.js';
import { exact, searchText, textField } from './schema.js';

type DialogRow = { id: string; username: string | null; display_name: string; available: number; customer_id: string | null };

// Read only the trusted local adapter catalog; this never contacts Telegram or provisions identities.
// Empty input opens a bounded list. A nonempty search uses the same literal NFKC/case rules as customers.
export function searchTelegramDialogs(db: Database, ctx: CommandContext, input: unknown): Data {
  requirePermissions(db, ctx, ['section.orders', 'orders.read', 'section.chat', 'chat.read']);
  if (!exact(input, ['query']) || !textField(input.query, 200, true)) throw new CommandError('VALIDATION_ERROR');
  const query = searchText(input.query);
  if (query && query.length < 2) throw new CommandError('VALIDATION_ERROR');
  // SQLite lower() is ASCII-only. A connection-local scalar keeps Unicode filtering before LIMIT,
  // without copying or migrating adapter identities. It has no persistent database effect.
  db.function('customer_telegram_search_text', { deterministic: true }, (value: unknown) => typeof value === 'string' ? searchText(value) : '');
  const rows = db.prepare<[string, string, string, string], DialogRow>(`SELECT d.id,d.username,d.display_name,
    (d.available=1 AND c.available=1) available,l.customer_id
    FROM telegram_dialogs d
    JOIN telegram_connections c ON c.tenant_id=d.tenant_id AND c.location_id=d.location_id AND c.id=d.connection_id
    LEFT JOIN customer_telegram_links l ON l.tenant_id=d.tenant_id AND l.location_id=d.location_id AND l.dialog_id=d.id
    WHERE d.tenant_id=? AND d.location_id=? AND
      (instr(customer_telegram_search_text(d.display_name),?)>0 OR instr(customer_telegram_search_text(d.username),?)>0)
    ORDER BY d.id LIMIT 21`).all(ctx.tenantId, ctx.locationId, query, query);
  return { dialogs: rows.slice(0, 20).map(row => ({ dialogId: row.id, username: row.username,
    displayName: row.display_name, available: row.available === 1, linkedCustomerId: row.customer_id })), hasMore: rows.length > 20 };
}
