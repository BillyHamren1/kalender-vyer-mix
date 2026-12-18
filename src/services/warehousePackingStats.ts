import { overlayWarehousePackingBatch } from '@/services/warehousePackingBatchService';
import { readAllPages, readInChunks } from '@/lib/warehouse/opsRangeWindow';
import { supabase } from '@/integrations/supabase/client';

export interface WarehousePackingStat {
  bookingId: string;
  status: string | null;
  total: number;
  packed: number;
  unavailable?: boolean;
}

export async function fetchWarehousePackingStats(organizationId: string, ids: string[]): Promise<Map<string, WarehousePackingStat>> {
  const result = new Map<string, WarehousePackingStat>();

  const packings = await readInChunks(ids, chunk => readAllPages((f,t) => supabase.from('packing_projects').select('id,booking_id,status').eq('organization_id', organizationId).in('booking_id', chunk).order('id').range(f,t)));
  if (!packings.length) return result;
  const packingIds = packings.map(p => p.id);
  const local = await readInChunks(packingIds, chunk => readAllPages((f,t) => supabase.from('packing_list_items').select('id,packing_id,wms_line_id,source_booking_id,quantity_to_pack,quantity_packed,excluded,is_packable').eq('organization_id', organizationId).in('packing_id', chunk).order('id').range(f,t)));
  const { items, unavailable } = await overlayWarehousePackingBatch(local);

  const agg = new Map<string, { total: number; packed: number }>();
  (items || []).forEach((item) => {
    // Canonical: excluded !== true && is_packable !== false
    if (item.excluded === true || item.is_packable === false) return;

    const entry = agg.get(item.packing_id) || { total: 0, packed: 0 };
    const toPack = Number(item.quantity_to_pack || 0);
    const packed = Math.min(Number(item.quantity_packed || 0), toPack);
    entry.total += toPack;
    entry.packed += packed;
    agg.set(item.packing_id, entry);
  });

  packings.forEach((p) => {
    const a = agg.get(p.id) || { total: 0, packed: 0 };
    if (!p.booking_id) return;
    result.set(p.booking_id, {
      bookingId: p.booking_id,
      status: p.status ?? null,
      total: a.total,
      packed: unavailable.has(p.id) ? 0 : a.packed,
      unavailable: unavailable.has(p.id),
    });
  });

  return result;
}
