import type { WmsChangeEvent, WmsChangePage } from './wmsChangefeed.ts';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Fail closed: no cursor advance on malformed, foreign, or non-advancing page. */
export function parseInventoryChangePage(raw: unknown, org: string, after: number, limit: number): WmsChangePage {
  const p = raw as WmsChangePage & { organizationId: string };
  if (!p || p.organizationId !== org || !Number.isSafeInteger(p.head) || p.head < 0 || p.retainedFrom !== 0 || !Array.isArray(p.events) || p.events.length > limit) throw new Error('invalid_inventory_change_page');
  let last = after;
  for (const e of p.events) {
    if (!e || !Number.isSafeInteger(e.seq) || e.seq <= last || e.seq > p.head || e.table_name !== 'inventory_wms_booking' || e.op !== 'UPDATE' || e.packing_id !== null || typeof e.booking_id !== 'string' || !uuid.test(e.booking_id) || e.entity_id !== e.booking_id) throw new Error('invalid_inventory_change_event');
    last = e.seq;
  }
  if (after < p.head && !p.events.length) throw new Error('inventory_change_gap');
  if (after > p.head && after !== Number.MAX_SAFE_INTEGER) throw new Error('inventory_change_head_regressed');
  return p;
}
export function affectedInventoryBookings(events: WmsChangeEvent[]): string[] {
  return [...new Set(events.filter(e => e.table_name === 'inventory_wms_booking' && !!e.booking_id).map(e => e.booking_id!))];
}
/** Only incoming keys replace matching keys; an authoritative missing result removes it. */
export function mergeBookingStats<T>(current: Map<string, T>, changed: string[], fresh: Map<string, T>): Map<string, T> {
  const next = new Map(current);
  for (const id of changed) { next.delete(id); if (fresh.has(id)) next.set(id, fresh.get(id)!); }
  return next;
}
export function intersectIds(visible: Iterable<string>, affected: Iterable<string>): string[] {
  const a = new Set(affected);
  return [...new Set(visible)].filter(id => a.has(id));
}
/** SSE parser tolerates chunk boundaries and ignores keepalives. */
export async function consumeInventoryWakeStream(stream: ReadableStream<Uint8Array>, wake: () => void, signal: AbortSignal): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) return;
      pending += decoder.decode(value, { stream: true });
      if (pending.length > 65536) throw new Error('inventory_wake_frame_too_large');
      let index: number;
      while ((index = pending.indexOf('\n\n')) >= 0) {
        const message = pending.slice(0, index); pending = pending.slice(index + 2);
        if (message === 'data: wake') wake();
      }
    }
  } finally { signal.removeEventListener('abort', cancel); cancel(); reader.releaseLock(); }
}
