import { hmacSha256Hex, TIME_WMS_CALLER, TIME_WMS_CALLER_SIGNATURE_DOMAIN, TIME_WMS_PROJECTION_URL } from './timeWmsProjection.ts';
const schema = 'planning-wms-changes.v1';
export type InventoryChangeRequest = { mode: 'wake' } | { mode: 'page'; after: number; limit: number };
export function parseInventoryChangeRequest(raw: unknown): InventoryChangeRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const b = raw as Record<string, unknown>;
  if (b.mode === 'wake' && Object.keys(b).length === 1) return { mode: 'wake' };
  if (b.mode !== 'page' || Object.keys(b).length !== 3 || typeof b.after !== 'number' || !Number.isSafeInteger(b.after) || b.after < 0 || typeof b.limit !== 'number' || !Number.isInteger(b.limit) || b.limit < 1 || b.limit > 500) return null;
  return { mode: 'page', after: b.after, limit: b.limit };
}
export async function forwardInventoryChanges(org: string, input: InventoryChangeRequest, secret: string, signal: AbortSignal, fetchImpl: typeof fetch = fetch) {
  if (!secret) throw new Error('wms_not_configured');
  const rawBody = JSON.stringify({ schema, organizationId: org, ...input });
  const timestamp = new Date().toISOString(), nonce = crypto.randomUUID().replace(/-/g, '');
  const signature = await hmacSha256Hex(secret, `${TIME_WMS_CALLER_SIGNATURE_DOMAIN}:${TIME_WMS_CALLER}:${timestamp}.${nonce}.${rawBody}`);
  return fetchImpl(TIME_WMS_PROJECTION_URL.replace(/\/projection$/, '/planning-changes'), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-time-timestamp': timestamp, 'x-time-nonce': nonce, 'x-time-signature': signature, 'x-time-caller': TIME_WMS_CALLER },
    body: rawBody, signal: input.mode === 'page' ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : signal,
  });
}
