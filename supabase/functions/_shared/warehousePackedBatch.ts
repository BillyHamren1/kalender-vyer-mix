import { hmacSha256Hex, TIME_WMS_CALLER, TIME_WMS_CALLER_SIGNATURE_DOMAIN, TIME_WMS_PROJECTION_URL } from './timeWmsProjection.ts';
import { matchPackedRows, parsePackedProjection } from './warehousePackedProjection.ts';
export const BATCH_SCHEMA = 'planning-wms-packing-projections.v1';
export const BATCH_MAX = 20;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type LocalPacking = { id: string; organization_id: string; booking_id: string | null };
export type PackingLink = { packing_id: string; booking_id: string };
export type LocalRow = { id: string; packing_id: string; source_booking_id: string | null; wms_line_id: string | null; excluded: boolean | null; is_packable: boolean | null };
export function parseBatchPackingIds(body: unknown): string[] | null {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => k !== 'packingIds')) return null;
  const ids = (body as { packingIds?: unknown }).packingIds;
  return Array.isArray(ids) && ids.length > 0 && ids.length <= BATCH_MAX && ids.every(id => typeof id === 'string' && uuid.test(id)) && new Set(ids).size === ids.length ? ids : null;
}
export function packingScopes(packings: LocalPacking[], links: PackingLink[], rows: LocalRow[]) {
  return packings.map(p => {
    const allowed = [...new Set([p.booking_id, ...links.filter(l => l.packing_id === p.id).map(l => l.booking_id)].filter((id): id is string => !!id))];
    const active = rows.filter(r => r.packing_id === p.id && r.excluded !== true && r.is_packable !== false && r.wms_line_id);
    const ids = [...new Set(active.map(r => r.source_booking_id || (allowed.length === 1 ? allowed[0] : null)))];
    const valid = ids.every((id): id is string => !!id && allowed.includes(id) && uuid.test(id));
    return { packingId: p.id, active, bookingIds: valid ? ids as string[] : null };
  });
}
export async function fetchPackedBatch(org: string, ids: string[], secret: string, fetchImpl: typeof fetch = fetch) {
  if (!secret || ids.length > BATCH_MAX || !ids.length || !uuid.test(org) || ids.some(id => !uuid.test(id)) || new Set(ids).size !== ids.length) throw new Error('invalid_batch_scope');
  const rawBody = JSON.stringify({ schema: BATCH_SCHEMA, organizationId: org, bookingIds: ids });
  const timestamp = new Date().toISOString(), nonce = crypto.randomUUID().replace(/-/g, '');
  const signature = await hmacSha256Hex(secret, `${TIME_WMS_CALLER_SIGNATURE_DOMAIN}:${TIME_WMS_CALLER}:${timestamp}.${nonce}.${rawBody}`);
  const response = await fetchImpl(TIME_WMS_PROJECTION_URL.replace(/\/projection$/, '/packing-projections'), { method: 'POST', headers: { 'content-type': 'application/json', 'x-time-timestamp': timestamp, 'x-time-nonce': nonce, 'x-time-signature': signature, 'x-time-caller': TIME_WMS_CALLER }, body: rawBody, signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('wms_batch_unavailable');
  const body = await response.json();
  if (body.schema !== BATCH_SCHEMA || body.organizationId !== org || !Array.isArray(body.results) || body.results.length !== ids.length) throw new Error('wms_batch_scope_mismatch');
  const results = new Map<string, ReturnType<typeof parsePackedProjection> | null>();
  for (const result of body.results) {
    if (!ids.includes(result.bookingId) || results.has(result.bookingId)) throw new Error('wms_batch_scope_mismatch');
    try { results.set(result.bookingId, result.status === 'ready' ? parsePackedProjection(result.projection, result.bookingId) : null); }
    catch { results.set(result.bookingId, null); }
  }
  return results;
}
export function packBatchReceipts(scopes: ReturnType<typeof packingScopes>, results: Map<string, ReturnType<typeof parsePackedProjection> | null>) {
  return scopes.map(scope => {
    try {
      if (!scope.bookingIds) throw new Error('invalid_scope');
      const projections = scope.bookingIds.map(id => { const p = results.get(id); if (!p) throw new Error('unavailable'); return p; });
      return { packingId: scope.packingId, status: 'ready' as const, rows: matchPackedRows(scope.active, projections) };
    } catch { return { packingId: scope.packingId, status: 'unavailable' as const, rows: [] }; }
  });
}
