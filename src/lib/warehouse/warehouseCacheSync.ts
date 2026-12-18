import type { QueryClient, QueryKey } from '@tanstack/react-query';
/** Both journal consumers serialize cache reads/merges for exactly one actor and tenant. */
const queues = new WeakMap<QueryClient, Map<string, Promise<unknown>>>();
export function serializeWarehouseCache<T>(qc: QueryClient, scope: string, work: () => Promise<T>): Promise<T> {
  let queue = queues.get(qc);
  if (!queue) { queue = new Map(); queues.set(qc, queue); }
  const p = (queue.get(scope) || Promise.resolve()).catch(() => {}).then(work);
  queue.set(scope, p);
  void p.finally(() => { if (queue.get(scope) === p) queue.delete(scope); }).catch(() => {});
  return p;
}
export function waitForWarehouseSnapshot(qc: QueryClient, keys: QueryKey[], signal?: AbortSignal): Promise<void> {
  const cache = qc.getQueryCache();
  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    function finish(error?: Error) { unsubscribe(); signal?.removeEventListener('abort', aborted); if (error) reject(error); else resolve(); }
    function aborted() { finish(new Error('warehouse_scope_ended')); }
    function check() {
      if (signal?.aborted) { aborted(); return; }
      if (!keys.some(queryKey => cache.findAll({ queryKey }).some(q => q.state.fetchStatus === 'fetching'))) finish();
    }
    unsubscribe = cache.subscribe(check);
    signal?.addEventListener('abort', aborted, { once: true });
    check();
  });
}
