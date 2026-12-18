import { supabase } from '@/integrations/supabase/client';
import { overlayPackedRows } from '../../supabase/functions/_shared/warehousePackedProjection';
import { readInChunks } from '@/lib/warehouse/opsRangeWindow';
export interface PackingBatchRow {
  id: string; packing_id: string; wms_line_id?: string | null; source_booking_id?: string | null;
  excluded?: boolean | null; is_packable?: boolean | null; quantity_packed: number | null; quantity_to_pack: number;
}
const active = (row: PackingBatchRow) => row.excluded !== true && row.is_packable !== false && !!row.wms_line_id;
/** One bounded request per group, never one request per packlist. Legacy rows remain local. */
export async function overlayWarehousePackingBatch<T extends PackingBatchRow>(items: T[], invoke = (packingIds: string[]) => supabase.functions.invoke('warehouse-pack-status', { body: { packingIds } })) {
  const ids = [...new Set(items.filter(active).map(row => row.packing_id))];
  const unavailable = new Set(ids);
  const mapped = new Map<string,T>();
  await readInChunks(ids, async chunk => {
    try {
      const { data, error } = await invoke(chunk);
      if (error || !Array.isArray(data?.results) || data.results.length !== chunk.length) return [];
      const seen = new Set<string>();
      for (const result of data.results) {
        if (!chunk.includes(result.packingId) || seen.has(result.packingId)) return [];
        seen.add(result.packingId);
      }
      for (const result of data.results) {
        if (result.status !== 'ready') continue;
        try {
          const rows = overlayPackedRows(items.filter(row => row.packing_id === result.packingId), result.rows);
          rows.forEach(row => mapped.set(row.id, row));
          unavailable.delete(result.packingId);
        } catch { /* exact mismatch: leave entire packing explicitly unavailable */ }
      }
    } catch { /* leave unknown, never use obsolete local quantities as confirmed */ }
    return [];
  }, 20, 2);
  return { items: items.map(row => mapped.get(row.id) || row), unavailable };
}
