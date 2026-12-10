import { supabase } from '@/integrations/supabase/client';
import { parseAdjustmentCommand, type AdjustmentCommand, type AdjustmentRead } from '../../supabase/functions/_shared/warehouseAdjustments';
export type { AdjustmentCommand, AdjustmentRead };

export async function readWarehouseAdjustment(bookingId: string, operationId?: string): Promise<AdjustmentRead> {
  const { data, error } = await supabase.functions.invoke('warehouse-adjustments', { body: { action: 'projection', bookingId, ...(operationId ? { operationId } : {}) } });
  if (error || data?.error) throw new Error(data?.message || 'Kunde inte läsa aktuell lagerorder. Försök igen.');
  if (!data?.projection || data.projection.bookingId !== bookingId || !data?.eligibility) throw new Error('Lagerordern kunde inte verifieras.');
  return data;
}
export async function saveWarehouseAdjustment(command: AdjustmentCommand) {
  const { data, error } = await supabase.functions.invoke('warehouse-adjustments', { body: { action: 'command', ...parseAdjustmentCommand(command) } });
  if (error || data?.error) {
    throw new Error(data?.message || 'Justeringen kunde inte bekräftas. Återförsök samma justering.');
  }
  if (!data?.ok || data.operationId !== command.operationId) throw new Error('Justeringen saknar verifierat kvitto.');
  return data as { ok: true; revision: number; operationId: string; replayed: boolean; projectionPending: true };
}
export async function adjustmentStorageKey(organizationId: string, bookingId: string) {
  const { data } = await supabase.auth.getSession();
  if (!data.session?.user.id) throw new Error('Logga in igen innan du sparar.');
  return `warehouse-adjustment.v1:${data.session.user.id}:${organizationId}:${bookingId}`;
}
