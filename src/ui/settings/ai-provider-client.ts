import { exact } from '../../customers/schema.js';
import { requestSignal } from '../request-signal.js';
import { staffFetch } from '../shell/staff-api.js';

type Status = Readonly<{ providerId: 'synthetic-local'; connected: boolean; connectionVersion: number; models: readonly string[] }>;
type Result = { outcome: 'ready'; status: Status } | { outcome: 'denied' | 'conflict' | 'refused' | 'unavailable' };
export type AiProviderClient = {
  read: (signal: AbortSignal) => Promise<Result>;
  configure: (version: number, signal: AbortSignal) => Promise<Result>;
};

function statusFrom(value: unknown): Status | null {
  if (!exact(value, ['providerId', 'connected', 'connectionVersion', 'models']) ||
      value.providerId !== 'synthetic-local' || typeof value.connected !== 'boolean' ||
      typeof value.connectionVersion !== 'number' || !Number.isSafeInteger(value.connectionVersion) ||
      value.connectionVersion < 0 || value.connected !== (value.connectionVersion > 0) ||
      !Array.isArray(value.models) || value.models.length !== 1 || value.models[0] !== 'synthetic-model') return null;
  return { providerId: value.providerId, connected: value.connected, connectionVersion: value.connectionVersion, models: ['synthetic-model'] };
}

export function createAiProviderClient(fetcher: typeof fetch = staffFetch): AiProviderClient {
  async function request(signal: AbortSignal, version?: number): Promise<Result> {
    const path = '/settings/ai/provider';
    try {
      const response = await fetcher(version === undefined ? path : path + '/configure', {
        credentials: 'same-origin', cache: 'no-store', signal: requestSignal(signal, 10000),
        ...(version === undefined ? { method: 'GET' } : { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ providerId: 'synthetic-local', expectedVersion: version }) }),
      });
      if (response.status === 401 || response.status === 403) return { outcome: 'denied' };
      if (response.status === 409) return { outcome: 'conflict' };
      if (response.status === 422) return { outcome: 'refused' };
      if (response.status !== 200 || response.redirected) return { outcome: 'unavailable' };
      const status = statusFrom(await response.json());
      if (!status || (version !== undefined && status.connectionVersion !== version + 1)) return { outcome: 'unavailable' };
      return { outcome: 'ready', status };
    } catch { return { outcome: 'unavailable' }; }
  }
  return { read: signal => request(signal), configure: (version, signal) => request(signal, version) };
}
