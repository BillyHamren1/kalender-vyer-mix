import { fetchWarehousePackingStats, type WarehousePackingStat } from '@/services/warehousePackingStats';
import { intersectIds, mergeBookingStats } from '@/lib/warehouse/inventoryWmsChangefeed';
import { toMap } from '@/lib/query/mapCache';
import { readAllPages, readInChunks } from '@/lib/warehouse/opsRangeWindow';
import { serializeWarehouseCache, waitForWarehouseSnapshot } from '@/lib/warehouse/warehouseCacheSync';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import {
  affectedFromEvents, catchUp, isChangefeedMissing, mergeRange, packingsToReload, readHead,
  type FetchChangePage, type WmsChangeEvent,
} from '@/lib/warehouse/wmsChangefeed';
import { computeAttention, fetchOpsRange, type OpsMode, type OpsRangeData } from '@/hooks/useWarehouseOpsRange';
import { parseISO } from 'date-fns';

export type ChangeSyncState = 'unknown' | 'ready' | 'unsupported' | 'error';

/** Cursor per org+actor; never shared across tenants or users. */
const cursors = new Map<string, number>();

const fetchPage: FetchChangePage = async (after, limit) => {
  const { data, error } = await (supabase.rpc as any)('wms_changes_since', { p_after: after, p_limit: limit });
  if (error) throw error;
  return data as { head: number; retainedFrom: number; events: WmsChangeEvent[] };
};

export function mergeOpsDelta(cached: OpsRangeData, reload: string[], fresh: OpsRangeData, anchor: Date): OpsRangeData {
    const merged = mergeRange(cached, reload, fresh);
    const attention = computeAttention(merged.jobs, merged.scans, cached.shifts, anchor);
    return {
      ...merged,
      attention,
      summary: {
        ...cached.summary,
        jobsOut: merged.jobs.filter((j) => j.direction === 'out').length,
        jobsIn: merged.jobs.filter((j) => j.direction === 'in').length,
        lastScanAt: merged.scans.reduce<string | null>((a, s) => (a && a > s.createdAt ? a : s.createdAt), null),
      },
    };
}

async function applyToOpsCache(qc: QueryClient, orgId: string, userId: string, events: WmsChangeEvent[]) {
  const affected = affectedFromEvents(events);
  if (affected.personnelChanged) {
    // Små, org-scopade läsmodeller; invalideras bara när de faktiskt berörs.
    await qc.invalidateQueries({ queryKey: ['warehouse-personnel-week', orgId] });
    await qc.invalidateQueries({ queryKey: ['warehouse-card-event-crew'] });
  }
  let bookingPackings: string[] = [];
  if (affected.bookingIds.size) {
    const { data, error } = await supabase.from('packing_projects').select('id')
      .eq('organization_id', orgId).in('booking_id', [...affected.bookingIds]);
    if (error) throw error;
    bookingPackings = (data || []).map((r: any) => r.id);
  }
  const statsKey = ['warehouse-card-packing-stats', orgId, userId];
  await waitForWarehouseSnapshot(qc, [['warehouse-ops-range', orgId, userId], statsKey]);
  const entries = qc.getQueriesData<OpsRangeData>({ queryKey: ['warehouse-ops-range', orgId, userId] });
  await Promise.all(entries.map(async ([key, cached]) => {
    if (!cached) return;
    const [, , , day, mode] = key as [string, string, string, string, OpsMode];
    const anchor = parseISO(day);
    const reload = packingsToReload(cached.jobs, affected, bookingPackings);
    if (!reload.length) return;
    const fresh = await fetchOpsRange(orgId, anchor, mode, reload);
    if (qc.getQueryData(key) !== cached || qc.getQueryState(key)?.fetchStatus === 'fetching') throw new Error('warehouse_snapshot_changed');
    qc.setQueryData<OpsRangeData>(key, mergeOpsDelta(cached, reload, fresh, anchor));
  }));
  // Preserve local/legacy pack evidence when the calendar no longer refreshes
  // the entire stats batch on focus. Personnel-only events do not touch stats.
  const packEvents = events.filter(e => ['packing_projects', 'packing_list_items', 'packing_list_item_allocations', 'bookings'].includes(e.table_name));
  const stats = qc.getQueriesData<Map<string, WarehousePackingStat>>({ queryKey: statsKey });
  if (packEvents.length && stats.some(([, data]) => data)) {
    const targets = affectedFromEvents(packEvents);
    const parents = await readInChunks([...targets.packingIds], chunk => readAllPages((f,t) => supabase.from('packing_projects')
      .select('booking_id,id').eq('organization_id', orgId).in('id', chunk).order('id').range(f,t)));
    const ids = new Set([...targets.bookingIds, ...packEvents.flatMap(e => [e.booking_id, e.old_window?.booking_id].filter((id): id is string => typeof id === 'string')), ...parents.flatMap(p => p.booking_id ? [p.booking_id] : [])]);
    for (const [key, cached] of stats) {
      if (!cached) continue;
      const reload = intersectIds(String(key[3]).split(','), ids);
      if (!reload.length) continue;
      const fresh = await fetchWarehousePackingStats(orgId, reload);
      if (qc.getQueryData(key) !== cached || qc.getQueryState(key)?.fetchStatus === 'fetching') throw new Error('warehouse_snapshot_changed');
      qc.setQueryData(key, mergeBookingStats(toMap<WarehousePackingStat>(cached), reload, fresh));
    }
  }
}

/**
 * Durable delta sync for WMS read models. Realtime on the per-org cursor row is a
 * wake-up only; reconnect, visibility return and manual refresh all catch up.
 * Returns `ready` once the head cursor was read (bootstrap snapshots must wait for it).
 */
export function useWmsChangeSync(orgId: string | null, userId: string | null) {
  const qc = useQueryClient();
  const key = orgId && userId ? `${orgId}:${userId}` : null;
  const [state, setState] = useState<ChangeSyncState>('unknown');
  const running = useRef(false);
  const again = useRef(false);

  const sync = useCallback(async () => {
    if (!key || !orgId || !userId) return;
    if (running.current) { again.current = true; return; }
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') { again.current = true; return; }
    running.current = true;
    try {
      do {
        again.current = false;
        const cursor = cursors.get(key);
        if (cursor === undefined) { cursors.set(key, await readHead(fetchPage)); setState('ready'); continue; }
        const res = await catchUp(cursor, fetchPage, (ev) => serializeWarehouseCache(qc, key, () => applyToOpsCache(qc, orgId, userId, ev)));
        if (res.kind === 'reset') await Promise.all([qc.invalidateQueries({ queryKey: ['warehouse-ops-range', orgId, userId] }), qc.invalidateQueries({ queryKey: ['warehouse-card-packing-stats', orgId, userId] })]);
        cursors.set(key, res.cursor);
        setState('ready');
      } while (again.current);
    } catch (err) {
      setState(isChangefeedMissing(err) ? 'unsupported' : 'error');
    } finally {
      running.current = false;
    }
  }, [key, orgId, userId, qc]);

  useEffect(() => {
    if (!key || !orgId) return;
    setState(cursors.has(key) ? 'ready' : 'unknown');
    void sync();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let followUp: ReturnType<typeof setTimeout> | null = null;
    // Server only releases transactions below the snapshot xmin; a second, one-shot
    // catch-up picks up a commit that was briefly held back by an older open transaction.
    const wake = () => {
      if (!timer) timer = setTimeout(() => { timer = null; void sync(); }, 300);
      if (followUp) clearTimeout(followUp);
      followUp = setTimeout(() => { followUp = null; void sync(); }, 3000);
    };
    const channel = supabase.channel(`wms-feed-${orgId}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'wms_change_events', filter: `organization_id=eq.${orgId}` }, wake)
      .subscribe((status) => { if (status === 'SUBSCRIBED') wake(); }); // includes reconnects
    const onVisible = () => { if (document.visibilityState === 'visible') wake(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      if (timer) clearTimeout(timer);
      if (followUp) clearTimeout(followUp);
      document.removeEventListener('visibilitychange', onVisible);
      supabase.removeChannel(channel);
    };
  }, [key, orgId, sync]);

  return { state, catchUp: sync };
}
