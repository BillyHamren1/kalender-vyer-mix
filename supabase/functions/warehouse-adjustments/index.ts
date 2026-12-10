import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.116.0';
import { assertPlanningAccess } from '../_shared/planningAccess.ts';
import { createAdjustmentBridge } from './handler.ts';

const service = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
Deno.serve(createAdjustmentBridge({
  hmacSecret: Deno.env.get('PLANNING_WMS_HMAC_SECRET') ?? '',
  authorize: async request => {
    const header = request.headers.get('Authorization') ?? '';
    if (!header.startsWith('Bearer ')) throw new Error('unauthorized');
    const { data, error } = await service.auth.getUser(header.slice(7));
    if (error || !data.user) throw new Error('unauthorized');
    const access = await assertPlanningAccess({ rpc: async (name, args) => await service.rpc(name, args), from: table => service.from(table) }, data.user.id);
    if (!access.ok) throw new Error('forbidden');
    return { organizationId: access.organizationId, userId: data.user.id, label: data.user.email || data.user.id };
  },
  readSource: async (bookingId, organizationId) => {
    const key = Deno.env.get('IMPORT_API_KEY') ?? Deno.env.get('PLANNING_API_KEY');
    if (!key) throw new Error('source_not_configured');
    const query = new URLSearchParams({ booking_id: bookingId, organization_id: organizationId });
    const result = await fetch(`https://wpzhsmrbjmxglowyoyky.supabase.co/functions/v1/export_bookings?${query}`, {
      headers: { Authorization: `Bearer ${key}`, 'x-api-key': key }, signal: AbortSignal.timeout(25000),
    });
    if (!result.ok) throw new Error('booking_source_unavailable');
    return result.json();
  },
}));
