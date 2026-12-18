import { overlayWarehousePackingBatch } from '@/services/warehousePackingBatchService';
import { useCurrentOrg } from '@/hooks/useCurrentOrg';
import { readAllPages, readInChunks } from '@/lib/warehouse/opsRangeWindow';
/**
 * useWarehouseCardMeta — READ-ONLY presentationsdata för lagerkalenderns kort.
 *
 * Hämtar enbart befintlig data (packstatus + projektrubrik) för att kunna visa
 * mer information i de kalenderkort som redan renderas. Skriver aldrig något,
 * rör inte datamodell eller sync.
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { toMap } from '@/lib/query/mapCache';
import { uniqueChannelName } from '@/lib/realtime/channelName';

export interface WarehousePackingStat {
  bookingId: string;
  status: string | null;
  total: number;
  packed: number;
  unavailable?: boolean;
}

export interface WarehouseEventCrew {
  shortNames: string[];
  fullNames: string[];
}

/** Batch-hämtar packstatus per booking_id. */
export function useWarehousePackingStats(bookingIds: string[]) {
  const ids = [...new Set(bookingIds.filter(Boolean))].sort();
  const { organizationId, userId } = useCurrentOrg();

  return useQuery({
    queryKey: ['warehouse-card-packing-stats', organizationId, userId, ids.join(',')],
    enabled: ids.length > 0 && !!organizationId && !!userId,
    refetchOnWindowFocus: 'always',
    staleTime: 30_000,
    select: (d: unknown) => toMap<WarehousePackingStat>(d),
    queryFn: async (): Promise<Map<string, WarehousePackingStat>> => {
      const result = new Map<string, WarehousePackingStat>();

      const packings = await readInChunks(ids, chunk => readAllPages((f,t) => supabase.from('packing_projects').select('id,booking_id,status').eq('organization_id', organizationId!).in('booking_id', chunk).order('id').range(f,t)));
      if (!packings.length) return result;
      const packingIds = packings.map(p => p.id);
      const local = await readInChunks(packingIds, chunk => readAllPages((f,t) => supabase.from('packing_list_items').select('id,packing_id,wms_line_id,source_booking_id,quantity_to_pack,quantity_packed,excluded,is_packable').eq('organization_id', organizationId!).in('packing_id', chunk).order('id').range(f,t)));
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
    },
  });
}

/** Bokningstitel (rubrik) per booking_id — endast läsning, för kortets projektrad. */
export function useWarehouseBookingTitles(bookingIds: string[]) {
  const ids = [...new Set(bookingIds.filter(Boolean))].sort();

  return useQuery({
    queryKey: ['warehouse-card-booking-titles', ids.join(',')],
    enabled: ids.length > 0,
    staleTime: 60_000,
    select: (d: unknown) => toMap<string>(d),
    queryFn: async (): Promise<Map<string, string>> => {
      const result = new Map<string, string>();
      const { data, error } = await supabase
        .from('bookings')
        .select('id, title')
        .in('id', ids);
      if (error || !data) return result;
      data.forEach((b) => {
        if (b.id && b.title) result.set(b.id, b.title as string);
      });
      return result;
    },
  });
}

/**
 * Bemanning per warehouse_event_id — exact-event, aldrig härledd från
 * legacy lager-N-team. Endast läsning.
 */
export function useWarehouseEventCrew(eventIds: string[]) {
  const ids = [...new Set(eventIds.filter(Boolean))].sort();
  const queryClient = useQueryClient();

  useEffect(() => {
    const channel = supabase
      .channel(uniqueChannelName('warehouse-card-event-crew'))
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'warehouse_assignments' },
        () => queryClient.invalidateQueries({ queryKey: ['warehouse-card-event-crew'] }),
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [queryClient]);

  return useQuery({
    queryKey: ['warehouse-card-event-crew', ids.join(',')],
    enabled: ids.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    placeholderData: (prev) => prev,
    select: (data: unknown) => toMap<WarehouseEventCrew>(data),
    queryFn: async (): Promise<Map<string, WarehouseEventCrew>> => {
      const result = new Map<string, WarehouseEventCrew>();
      const { data, error } = await supabase
        .from('warehouse_assignments')
        .select('warehouse_event_id, staff_id, status')
        .in('warehouse_event_id', ids)
        .neq('status', 'cancelled');
      if (error || !data) {
        if (error) console.warn('[warehouse-card-event-crew] could not load assignments', error);
        return result;
      }

      const staffIds = [...new Set(data.map((a) => a.staff_id).filter(Boolean))] as string[];
      const names = new Map<string, string>();
      if (staffIds.length > 0) {
        const { data: staff, error: staffError } = await supabase
          .from('staff_members')
          .select('id, name')
          .in('id', staffIds);
        if (staffError) {
          console.warn('[warehouse-card-event-crew] could not load staff names', staffError);
        } else {
          (staff || []).forEach((member) => names.set(String(member.id), String(member.name)));
        }
      }

      const staffByEvent = new Map<string, Set<string>>();
      for (const assignment of data) {
        if (!assignment.warehouse_event_id || !assignment.staff_id) continue;
        const eventStaff = staffByEvent.get(assignment.warehouse_event_id) ?? new Set<string>();
        eventStaff.add(assignment.staff_id);
        staffByEvent.set(assignment.warehouse_event_id, eventStaff);
      }

      for (const [eventId, eventStaffIds] of staffByEvent) {
        const fullNames = [...eventStaffIds]
          .map((staffId) => names.get(staffId) || 'Personal')
          .sort((a, b) => a.localeCompare(b, 'sv'));
        result.set(eventId, {
          fullNames,
          shortNames: fullNames.map((name) => name.split(/\s+/)[0]),
        });
      }
      return result;
    },
  });
}
