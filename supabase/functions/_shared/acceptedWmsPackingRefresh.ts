/** Planning mirrors accepted WMS demand through its existing canonical writer. */
export async function refreshAcceptedWmsPacking(supabase: any, input: {
  bookingId: string; organizationId: string; packingId: string;
  productsAllowed: boolean; status: string;
}): Promise<{ error?: string }> {
  if (!input.productsAllowed || input.status.toUpperCase() !== 'CONFIRMED') return {};
  const { data, error } = await supabase.functions.invoke('sync-booking-to-packing', {
    body: { booking_id: input.bookingId, organization_id: input.organizationId, target_packing_id: input.packingId },
  });
  if (error || data?.success !== true) {
    return { error: error?.message || data?.error || 'wms_packing_refresh_not_confirmed' };
  }
  return {};
}
