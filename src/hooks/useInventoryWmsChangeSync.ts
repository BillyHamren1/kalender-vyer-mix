import { useEffect, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { parseISO } from 'date-fns';
import { toMap } from '@/lib/query/mapCache';
import { affectedInventoryBookings, consumeInventoryWakeStream, intersectIds, mergeBookingStats, parseInventoryChangePage } from '@/lib/warehouse/inventoryWmsChangefeed';
import { catchUp, type WmsChangeEvent } from '@/lib/warehouse/wmsChangefeed';
import { readAllPages, readInChunks } from '@/lib/warehouse/opsRangeWindow';
import { serializeWarehouseCache, waitForWarehouseSnapshot } from '@/lib/warehouse/warehouseCacheSync';
import { fetchOpsRange, type OpsMode, type OpsRangeData } from '@/hooks/useWarehouseOpsRange';
import { mergeOpsDelta } from '@/hooks/useWmsChangeSync';
import { fetchWarehousePackingStats, type WarehousePackingStat } from '@/services/warehousePackingStats';

async function applyInventoryChanges(qc: QueryClient, org: string, actor: string, events: WmsChangeEvent[], signal: AbortSignal) {
  const changed = affectedInventoryBookings(events);
  if (!changed.length) return;
  const opsKey = ['warehouse-ops-range', org, actor];
  const statsKey = ['warehouse-card-packing-stats', org, actor];
  await waitForWarehouseSnapshot(qc, [opsKey, statsKey], signal);
  const ops = qc.getQueriesData<OpsRangeData>({ queryKey: opsKey });
  const stats = qc.getQueriesData<Map<string, WarehousePackingStat>>({ queryKey: statsKey });
  if (!ops.some(([, data]) => data) && !stats.some(([, data]) => data)) return;
  // Changes to an addition must refresh its root's shared packing, not create a new job.
  const links = await readInChunks(changed, chunk => readAllPages((f, t) => supabase.from('packing_project_bookings')
    .select('packing_id').eq('organization_id', org).in('booking_id', chunk).order('packing_id').order('booking_id').range(f, t)));
  const linked = [...new Set(links.map(l => l.packing_id))];
  const roots = await readInChunks(linked, chunk => readAllPages((f,t) => supabase.from('packing_projects').select('id,booking_id')
    .eq('organization_id', org).in('id', chunk).order('id').range(f,t)));
  const bookings = new Set([...changed, ...roots.flatMap(p => p.booking_id ? [p.booking_id] : [])]);
  const linkedPackings = new Set(linked);
  const checkScope = () => { if (signal.aborted) throw new Error('inventory_scope_ended'); };
  let unavailable = false;
  const verifyCurrent = (key: readonly unknown[], cached: unknown) => {
    checkScope();
    if (qc.getQueryData(key) !== cached || qc.getQueryState(key)?.fetchStatus === 'fetching') throw new Error('warehouse_snapshot_changed');
  };
  for (const [key, cached] of ops) {
    if (!cached) continue;
    const reload = [...new Set(cached.jobs.filter(j => linkedPackings.has(j.packingId) || (j.bookingId && bookings.has(j.bookingId))).map(j => j.packingId))];
    if (!reload.length) continue;
    checkScope();
    const anchor = parseISO(key[3] as string), mode = key[4] as OpsMode;
    const fresh = await fetchOpsRange(org, anchor, mode, reload);
    verifyCurrent(key, cached);
    qc.setQueryData(key, mergeOpsDelta(cached, reload, fresh, anchor));
    unavailable ||= fresh.jobs.some(j => j.packingStatusUnavailable);
  }
  for (const [key, cached] of stats) {
    if (!cached) continue;
    const reload = intersectIds(String(key[3]).split(','), bookings);
    if (!reload.length) continue;
    checkScope();
    const fresh = await fetchWarehousePackingStats(org, reload);
    verifyCurrent(key, cached);
    qc.setQueryData(key, mergeBookingStats(toMap<WarehousePackingStat>(cached), reload, fresh));
    unavailable ||= [...fresh.values()].some(stat => stat.unavailable);
  }
  // Unknown is displayed, never a false zero. Keep the replay cursor until an
  // authoritative read succeeds on a retry, later wake, or reconnect.
  if (unavailable) throw new Error('inventory_projection_unavailable');
}

// One connection/cursor per tenant+actor per query client, even if both views mount.
type Feed = { ready: boolean; listeners: Set<(ready: boolean) => void>; stop: () => void };
const feeds = new WeakMap<QueryClient, Map<string, Feed>>();
const replayCursors = new WeakMap<QueryClient, Map<string, number>>();
function startFeed(qc: QueryClient, org: string, actor: string, notify: () => void): () => void {
  const lifetime = new AbortController();
  const scope = `${org}:${actor}`;
  let cursors = replayCursors.get(qc);
  if (!cursors) { cursors = new Map(); replayCursors.set(qc, cursors); }
  // Retain the successful replay position while cache windows survive remounts.
  let cursor = cursors.get(scope) ?? 0;
  let connection: AbortController | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let coalesced: ReturnType<typeof setTimeout> | undefined;
  let connecting = false;
  let draining: Promise<void> | null = null;
  let dirty = false;
  let retries = 0;
  let backoff = 1000;
  const active = () => !lifetime.signal.aborted && document.visibilityState !== 'hidden' && navigator.onLine !== false;
  const page = async (after: number, limit: number) => {
    const { data, error } = await supabase.functions.invoke('warehouse-pack-status', { body: { changeFeed: { mode: 'page', after, limit } }, signal: lifetime.signal });
    if (error) throw error;
    return parseInventoryChangePage(data, org, after, limit);
  };
  const drain = () => {
    if (!active()) return;
    dirty = true;
    if (draining) return;
    draining = (async () => {
      while (dirty && active()) {
        dirty = false;
        const result = await catchUp(cursor, page, events => serializeWarehouseCache(qc, scope, () => applyInventoryChanges(qc, org, actor, events, lifetime.signal)));
        if (result.kind !== 'ok') throw new Error('inventory_cursor_reset');
        if (lifetime.signal.aborted) return;
        cursor = result.cursor;
        cursors.set(scope, cursor);
        retries = 0;
        notify();
      }
    })().catch(() => {
      // Retry only failed work, at most twice per wake. Never a periodic read.
      if (active() && retries++ < 2 && !retry) retry = setTimeout(() => { retry = undefined; drain(); }, 1000 * retries);
    }).finally(() => { draining = null; if (dirty && active() && !retry) drain(); });
  };
  const wake = () => {
    retries = 0; if (retry) clearTimeout(retry); retry = undefined;
    if (!coalesced) coalesced = setTimeout(() => { coalesced = undefined; drain(); }, 150);
  };
  const connect = async () => {
    if (!active() || connecting) return;
    connecting = true;
    const current = new AbortController();
    connection = current;
    try {
      const { data, error } = await supabase.functions.invoke<Response>('warehouse-pack-status', { body: { changeFeed: { mode: 'wake' } }, signal: current.signal });
      if (error || !data?.body) throw new Error('inventory_wake_unavailable');
      if (current.signal.aborted) { await data.body.cancel(); return; }
      await consumeInventoryWakeStream(data.body, () => { backoff = 1000; wake(); }, current.signal);
    } catch { /* retry only the broken connection */ }
    finally {
      connecting = false;
      if (connection === current) connection = undefined;
      if (active()) {
        reconnect = setTimeout(() => { reconnect = undefined; void connect(); }, backoff);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  };
  const resume = () => {
    if (reconnect) clearTimeout(reconnect); reconnect = undefined;
    if (!active()) { connection?.abort(); return; }
    if (!connecting) void connect();
    else wake(); // same connection, visibility/online return replays missed work
  };
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('online', resume);
  window.addEventListener('offline', resume);
  void connect();
  return () => {
    lifetime.abort(); connection?.abort();
    if (reconnect) clearTimeout(reconnect);
    if (retry) clearTimeout(retry);
    if (coalesced) clearTimeout(coalesced);
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('online', resume);
    window.removeEventListener('offline', resume);
  };
}

export function useInventoryWmsChangeSync(org: string | null, actor: string | null): boolean {
  const qc = useQueryClient();
  const [readyScope, setReadyScope] = useState<string | null>(null);
  const scope = org && actor ? `${org}:${actor}` : null;
  useEffect(() => {
    if (!org || !actor || !scope) return;
    let group = feeds.get(qc);
    if (!group) { group = new Map(); feeds.set(qc, group); }
    let feed = group.get(scope);
    if (!feed) {
      feed = { ready: false, listeners: new Set(), stop: () => {} };
      const owner = feed;
      group.set(scope, owner);
      owner.stop = startFeed(qc, org, actor, () => { owner.ready = true; owner.listeners.forEach(listener => listener(true)); });
    }
    const owner = feed;
    const listener = (ready: boolean) => setReadyScope(ready ? scope : null);
    owner.listeners.add(listener); listener(owner.ready);
    return () => { owner.listeners.delete(listener); if (!owner.listeners.size) { owner.stop(); group.delete(scope); } };
  }, [qc, scope, org, actor]);
  return !!scope && readyScope === scope;
}
