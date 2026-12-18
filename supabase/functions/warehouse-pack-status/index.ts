import { parseInventoryChangeRequest, forwardInventoryChanges } from '../_shared/warehouseInventoryChangefeed.ts';
import { parseBatchPackingIds, packingScopes, fetchPackedBatch, packBatchReceipts, BATCH_MAX } from '../_shared/warehousePackedBatch.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { buildTimeWmsProjectionRequest, fetchTimeWmsProjection } from '../_shared/timeWmsProjection.ts';
import { matchPackedRows, parsePackedProjection } from '../_shared/warehousePackedProjection.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  const authorization = req.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return json({ error: 'unauthorized' }, 401);
  try {
    // All Planning reads use the caller's RLS, not a service-role client.
    const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: auth, error: authError } = await db.auth.getUser();
    if (authError || !auth.user) return json({ error: 'unauthorized' }, 401);
    const body = await req.json().catch(() => null);
    if (body && typeof body === 'object' && 'changeFeed' in body) {
      const input = Object.keys(body).length === 1 ? parseInventoryChangeRequest(body.changeFeed) : null;
      if (!input) return json({ error: 'invalid_changefeed' }, 400);
      // Same tenant resolver as the existing authenticated Planning journal.
      // Organization is never supplied by the browser or a mutable body field.
      const { data: org, error: orgError } = await db.rpc('get_user_organization_id', { _user_id: auth.user.id });
      if (orgError || typeof org !== 'string' || !uuid.test(org)) return json({ error: 'forbidden' }, 403);
      const upstream = await forwardInventoryChanges(org, input, Deno.env.get('PLANNING_WMS_HMAC_SECRET') || '', req.signal);
      if (!upstream.ok) return json({ error: 'wms_changefeed_unavailable' }, 503);
      if (input.mode === 'page') {
        const page = await upstream.json();
        if (page.organizationId !== org) return json({ error: 'wms_changefeed_scope_mismatch' }, 502);
        return json(page);
      }
      if (!upstream.body || !upstream.headers.get('content-type')?.startsWith('text/event-stream')) return json({ error: 'wms_changefeed_unavailable' }, 503);
      return new Response(upstream.body, { headers: { ...cors, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' } });
    }
    if (body && typeof body === 'object' && 'packingIds' in body) {
      const ids = parseBatchPackingIds(body);
      if (!ids) return json({ error: 'invalid_packings' }, 400);
      const { data: packings, error } = await db.from('packing_projects').select('id,organization_id,booking_id').in('id', ids);
      if (error || !packings || packings.length !== ids.length || new Set(packings.map(p => p.organization_id)).size !== 1 || !packings[0].organization_id) return json({ error: 'packing_not_found' }, 404);
      const org = packings[0].organization_id;
      // Pagination avoids a silent PostgREST 1000-row cap. Reads remain RLS scoped.
      const all = async (fetchPage: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: unknown }>) => {
        const out: any[] = [];
        for (let from = 0; from < 20000; from += 1000) {
          const page = await fetchPage(from, from + 999);
          if (page.error || !page.data) throw new Error('local_projection_unavailable');
          out.push(...page.data);
          if (page.data.length < 1000) return out;
        }
        throw new Error('local_projection_cap');
      };
      const [links, local] = await Promise.all([
        all((f,t) => db.from('packing_project_bookings').select('packing_id,booking_id').eq('organization_id', org).in('packing_id', ids).order('packing_id').order('booking_id').range(f,t)),
        all((f,t) => db.from('packing_list_items').select('id,packing_id,wms_line_id,source_booking_id,excluded,is_packable').eq('organization_id', org).in('packing_id', ids).or('excluded.is.null,excluded.eq.false').not('wms_line_id', 'is', null).order('id').range(f,t)),
      ]);
      const scopes = packingScopes(packings, links, local);
      const bookingIds = [...new Set(scopes.flatMap(scope => scope.bookingIds || []))];
      // Recheck the actual linked bookings against caller RLS, not only the packings.
      if (bookingIds.length > 100) return json({ error: 'booking_scope_cap' }, 503);
      const visible = new Set<string>();
      for (let i=0; i<bookingIds.length; i+=100) {
        const chunk = bookingIds.slice(i,i+100);
        const { data: bookings, error } = await db.from('bookings').select('id').eq('organization_id', org).in('id', chunk);
        if (error || !bookings) throw new Error('booking_scope_unavailable');
        bookings.forEach(b => visible.add(b.id));
      }
      const allowed = bookingIds.filter(id => visible.has(id));
      const results = new Map();
      for (let i=0; i<allowed.length; i+=BATCH_MAX) {
        try {
          const batch = await fetchPackedBatch(org, allowed.slice(i,i+BATCH_MAX), Deno.env.get('PLANNING_WMS_HMAC_SECRET') || '');
          batch.forEach((value,key) => results.set(key,value));
        } catch { /* only this bounded booking batch is unavailable */ }
      }
      return json({ results: packBatchReceipts(scopes, results) });
    }
    const packingId = body?.packingId;
    if (typeof packingId !== 'string' || !uuid.test(packingId)) return json({ error: 'invalid_packing' }, 400);
    const { data: packing, error: packingError } = await db.from('packing_projects')
      .select('id, organization_id, booking_id').eq('id', packingId).maybeSingle();
    if (packingError || !packing?.organization_id) return json({ error: 'packing_not_found' }, 404);
    const org = packing.organization_id;
    const [links, local] = await Promise.all([
      db.from('packing_project_bookings').select('booking_id').eq('packing_id', packingId).eq('organization_id', org),
      db.from('packing_list_items').select('id,wms_line_id,source_booking_id,excluded,is_packable')
        .eq('packing_id', packingId).eq('organization_id', org).or('excluded.is.null,excluded.eq.false').not('wms_line_id', 'is', null).limit(2001),
    ]);
    if (links.error || local.error || !local.data || local.data.length > 2000) return json({ error: 'local_projection_unavailable' }, 503);
    const active = local.data.filter(row => row.is_packable !== false);
    if (!active.length) return json({ rows: [] });
    const authorized = [...new Set([packing.booking_id, ...(links.data ?? []).map(row => row.booking_id)].filter(Boolean))];
    const bookingIds = [...new Set(active.map(row => row.source_booking_id || (authorized.length === 1 ? authorized[0] : null)))];
    if (bookingIds.length > 20 || bookingIds.some(b => !b || !authorized.includes(b))) return json({ error: 'booking_scope_mismatch' }, 409);
    const { data: bookings, error: bookingError } = await db.from('bookings').select('id,booking_number')
      .eq('organization_id', org).in('id', bookingIds);
    if (bookingError || !bookings || bookings.length !== bookingIds.length || bookings.some(b => !b.booking_number)) {
      return json({ error: 'booking_scope_mismatch' }, 409);
    }
    const secret = Deno.env.get('PLANNING_WMS_HMAC_SECRET') || '';
    if (!secret) return json({ error: 'wms_not_configured' }, 503);
    const projections = [];
    // Bound cross-system fanout. No unbounded polling or organization-wide pull.
    for (let i = 0; i < bookings.length; i += 4) {
      const batch = await Promise.all(bookings.slice(i, i + 4).map(async booking => {
        const response = await fetchTimeWmsProjection(buildTimeWmsProjectionRequest({
          bookingId: booking.id, bookingNumber: booking.booking_number,
          deviceId: 'planning-warehouse-read',
          actor: { kind: 'service', serviceId: 'operations-booking-sync', organizationId: org, label: 'Planning packstatus' },
        }), { hmacSecret: secret, fetchImpl: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(8000) }) });
        if (!response.ok) throw new Error(response.code);
        return parsePackedProjection(response.body, booking.id);
      }));
      projections.push(...batch);
    }
    return json({ rows: matchPackedRows(active, projections) });
  } catch (error) {
    console.error('warehouse-pack-status:', error instanceof Error ? error.message : 'unavailable');
    return json({ error: 'wms_pack_status_unavailable' }, 503);
  }
});
