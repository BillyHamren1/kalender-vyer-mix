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
