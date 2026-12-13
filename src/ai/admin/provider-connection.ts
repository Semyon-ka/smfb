import type { Access } from '../../access/policy.js';
import type { CommandContext } from '../../platform/commands.js';

export const syntheticProviderId = 'synthetic-local';
export const syntheticProviderPermission = 'ai.provider.manage';

type SyntheticGrant = Readonly<Pick<CommandContext, 'tenantId' | 'locationId' | 'actorId'> & {
  permission: typeof syntheticProviderPermission;
  assignmentId: string;
  assignmentVersion: number;
}>;
type Probe = (sample: Readonly<{ product: string; quantity: number }>) => Promise<boolean>;

// Explicit fixture runtime only. The grant belongs to this one synthetic assignment and point;
// it has no representation in the persisted permission catalog or in role templates.
export function createSyntheticProviderRuntime(grant: SyntheticGrant, probe: Probe) {
  const { tenantId, locationId, actorId, permission, assignmentId, assignmentVersion } = grant;
  const sample = Object.freeze({ product: 'Учебный букет', quantity: 2 });
  let connectionVersion = 0;
  const read = () => ({ providerId: syntheticProviderId, connected: connectionVersion > 0, connectionVersion, models: ['synthetic-model'] });
  return Object.freeze({
    matchesPoint: (point: Pick<CommandContext, 'tenantId' | 'locationId'>) => point.tenantId === tenantId && point.locationId === locationId,
    canManage: (context: CommandContext, access: Access) => permission === syntheticProviderPermission &&
      context.tenantId === tenantId && context.locationId === locationId && context.actorId === actorId &&
      access.role === 'admin' && access.assignmentId === assignmentId && access.version === assignmentVersion,
    read,
    probe: async () => {
      try { return await probe(sample) === true; } catch { return false; }
    },
    activate(expectedVersion: number) {
      if (expectedVersion !== connectionVersion || connectionVersion === Number.MAX_SAFE_INTEGER) return null;
      connectionVersion++;
      return read();
    },
  });
}

export type SyntheticProviderRuntime = ReturnType<typeof createSyntheticProviderRuntime>;
