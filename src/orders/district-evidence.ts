import type { Database } from 'better-sqlite3';
import { requirePermissions } from '../access/policy.js';
import { exact, isUuid } from '../customers/schema.js';
import { CommandError } from '../platform/commands.js';
import type { CommandContext, CommandDefinition, Data } from '../platform/commands.js';
import { readOrderDistrictSettings, readOrderPricingPolicy } from './pricing/policy.js';
import { readOrder, readOrderCreationOrigin } from './store.js';
import { readDraftAddressVersion } from './validation/recipient-store.js';

const rights = ['section.orders', 'orders.read', 'orders.write'] as const;
const keys = ['decision', 'expectedOrderVersion', 'recipientVersion', 'originCommandId', 'settingsDocumentId', 'settingsVersion'];
const positiveVersion = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
type Binding = {
  recipientVersion: number; originCommandId: string; settingsDocumentId: string; settingsVersion: number;
};
type Decision = { decision: 'confirm'; code: string } | { decision: 'revoke'; code: null };
type Evidence = Binding & Decision & { version: number };
type Input = Binding & { expectedOrderVersion: number } &
  ({ decision: 'confirm'; code: string } | { decision: 'revoke' });

function validInput(payload: Data): boolean {
  const decision = payload.decision;
  if (decision === 'confirm') {
    if (!exact(payload, [...keys, 'code']) || typeof payload.code !== 'string' ||
      !/^[a-z][a-z0-9-]{0,47}$/.test(payload.code)) return false;
  } else if (decision !== 'revoke' || !exact(payload, keys)) return false;
  return positiveVersion(payload.expectedOrderVersion) && positiveVersion(payload.recipientVersion) &&
    isUuid(payload.originCommandId) && isUuid(payload.settingsDocumentId) && positiveVersion(payload.settingsVersion);
}

function latest(db: Database, ctx: CommandContext, id: string): Evidence | undefined {
  return db.prepare<[string, string, string], Evidence>(`SELECT version,decision,code,recipient_version AS recipientVersion,
    origin_command_id AS originCommandId,settings_document_id AS settingsDocumentId,settings_version AS settingsVersion
    FROM order_district_evidence WHERE tenant_id=? AND location_id=? AND order_id=? ORDER BY version DESC LIMIT 1`)
    .get(ctx.tenantId, ctx.locationId, id);
}

function bindingMatches(db: Database, ctx: CommandContext, id: string, binding: Binding, code: string | null): boolean {
  const address = readDraftAddressVersion(db, ctx, id);
  if (!address || address.version !== binding.recipientVersion || (code !== null && !address.known)) return false;
  if (readOrderCreationOrigin(db, ctx, id)?.commandId !== binding.originCommandId) return false;
  const settings = readOrderDistrictSettings(db, ctx);
  return settings?.settingsDocumentId === binding.settingsDocumentId && settings.settingsVersion === binding.settingsVersion &&
    (code === null || settings.codes.includes(code));
}

// Only a presently applicable district. Commercial source resolution is separate.
export function readOrderDistrictEvidence(db: Database, ctx: CommandContext, id: string) {
  requirePermissions(db, ctx, rights);
  if (readOrder(db, ctx, id).data.stage !== 'draft') return null;
  const evidence = latest(db, ctx, id);
  if (evidence?.decision !== 'confirm' || !bindingMatches(db, ctx, id, evidence, evidence.code)) return null;
  const { version, recipientVersion, settingsDocumentId, settingsVersion, code } = evidence;
  return { version, recipientVersion, settingsDocumentId, settingsVersion, code };
}

export function readOrderDistrictContext(db: Database, ctx: CommandContext, id: string) {
  requirePermissions(db, ctx, rights);
  const order = readOrder(db, ctx, id);
  if (order.data.stage !== 'draft') return { status: 'unavailable' } as const;
  const address = readDraftAddressVersion(db, ctx, id);
  const origin = readOrderCreationOrigin(db, ctx, id);
  if (!address || !origin) return { status: 'unavailable' } as const;
  const settings = readOrderDistrictSettings(db, ctx);
  if (!settings) return { status: 'unavailable' } as const;
  const evidence = latest(db, ctx, id);
  const mayRevoke = evidence?.decision === 'confirm';
  if ((!address.known || !settings.codes.length) && !mayRevoke) return { status: 'unavailable' } as const;
  const prices = address.known ? readOrderPricingPolicy(db, ctx) : null;
  const districts = prices?.deliveryTariffs.filter(tariff => settings.codes.includes(tariff.code))
    .map(({ code, label }) => ({ code, label })) ?? [];
  const currentCode = mayRevoke && bindingMatches(db, ctx, id, evidence, evidence.code) ? evidence.code : null;
  return { status: 'ready' as const, revision: evidence?.version ?? 0, orderVersion: order.version,
    recipientVersion: address.version, originCommandId: origin.commandId, settingsDocumentId: settings.settingsDocumentId,
    settingsVersion: settings.settingsVersion, currentCode, mayRevoke, districts };
}

export const orderDistrictDecision: CommandDefinition = Object.freeze({
  type: 'order.delivery.district.decide',
  validate: validInput,
  authorize(db, ctx, command) {
    requirePermissions(db, ctx, rights);
    readOrder(db, ctx, command.objectId);
    return true;
  },
  read(db, ctx, command) {
    const evidence = latest(db, ctx, command.objectId);
    return evidence ? { version: evidence.version, data: { decision: evidence.decision } } : null;
  },
  apply(db, ctx, command, current) {
    const input = command.payload as unknown as Input;
    const id = command.objectId;
    const order = readOrder(db, ctx, id);
    const code = input.decision === 'confirm' ? input.code : null;
    if (order.data.stage !== 'draft' || order.version !== input.expectedOrderVersion ||
      (input.decision === 'revoke' && current?.data.decision !== 'confirm') ||
      !bindingMatches(db, ctx, id, input, code)) throw new CommandError('VALIDATION_ERROR');
    db.prepare(`INSERT INTO order_district_evidence(tenant_id,location_id,order_id,version,recipient_version,
      origin_command_id,settings_document_id,settings_version,decision,code,command_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(ctx.tenantId, ctx.locationId, id, command.expectedVersion + 1, input.recipientVersion, input.originCommandId,
        input.settingsDocumentId, input.settingsVersion, input.decision, code, command.commandId);
  },
  project(_db, _ctx, _command, data) { return { decision: data.decision! }; },
} satisfies CommandDefinition);
