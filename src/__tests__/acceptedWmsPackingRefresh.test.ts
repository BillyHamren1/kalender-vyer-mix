import { describe, it, expect, vi } from 'vitest';
import { refreshAcceptedWmsPacking } from '../../supabase/functions/_shared/acceptedWmsPackingRefresh';
const input = { bookingId: 'booking', organizationId: 'org', packingId: 'packing', productsAllowed: true, status: 'CONFIRMED' };
describe('accepted WMS packing refresh', () => {
  it('uses the existing canonical writer bound to the exact booking, org and packing', async () => {
    const invoke = vi.fn().mockResolvedValue({data:{success:true}});
    expect(await refreshAcceptedWmsPacking({functions:{invoke}},input)).toEqual({});
    expect(invoke).toHaveBeenCalledWith('sync-booking-to-packing',{body:{booking_id:'booking',organization_id:'org',target_packing_id:'packing'}});
  });
  it.each([{productsAllowed:false},{status:'CANCELLED'},{status:'OFFER'}])('never forwards unaccepted demand or non-confirmed bookings: %j', async patch => {
    const invoke = vi.fn();
    expect(await refreshAcceptedWmsPacking({functions:{invoke}},{...input,...patch})).toEqual({});
    expect(invoke).not.toHaveBeenCalled();
  });
  it.each([{error:{message:'unavailable'}},{data:{success:false,error:'tenant_mismatch'}},{data:{}}])('propagates failure and never treats HTTP success alone as applied: %j', async result => {
    const invoke = vi.fn().mockResolvedValue(result);
    expect((await refreshAcceptedWmsPacking({functions:{invoke}},input)).error).toBeTruthy();
  });
});
