import { parseInventoryChangeRequest, forwardInventoryChanges } from '../../supabase/functions/_shared/warehouseInventoryChangefeed';
import { hmacSha256Hex } from '../../supabase/functions/_shared/timeWmsProjection';
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { affectedInventoryBookings, consumeInventoryWakeStream, intersectIds, mergeBookingStats, parseInventoryChangePage } from '@/lib/warehouse/inventoryWmsChangefeed';
import { catchUp, type WmsChangeEvent } from '@/lib/warehouse/wmsChangefeed';
import { QueryClient } from '@tanstack/react-query';
import { serializeWarehouseCache, waitForWarehouseSnapshot } from '@/lib/warehouse/warehouseCacheSync';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const org=id(1), a=id(2), b=id(3);
const ev = (seq: number, booking: string): WmsChangeEvent => ({ seq, table_name:'inventory_wms_booking', entity_id:booking, booking_id:booking, packing_id:null, op:'UPDATE' });
const page = (events: WmsChangeEvent[], head: number) => ({ organizationId:org, head, retainedFrom:0, events });
describe('Inventory durable delta contract', () => {
  it('Planning proxy rejects caller-supplied tenant and signs exact server-resolved scope',async()=>{
    expect(parseInventoryChangeRequest({mode:'wake',organizationId:b})).toBeNull();
    const request=parseInventoryChangeRequest({mode:'page',after:0,limit:20})!;
    const transport=vi.fn(async (_url: string, init: RequestInit)=>{
      const h=new Headers(init.headers);const body=String(init.body);
      expect(JSON.parse(body)).toEqual({schema:'planning-wms-changes.v1',organizationId:org,mode:'page',after:0,limit:20});
      expect(h.get('x-time-caller')).toBe('planning');
      expect(h.get('x-time-signature')).toBe(await hmacSha256Hex('test-secret',`time-wms-caller.v1:planning:${h.get('x-time-timestamp')}.${h.get('x-time-nonce')}.${body}`));
      return new Response('{}');
    });
    await forwardInventoryChanges(org,request,'test-secret',new AbortController().signal,transport as typeof fetch);
    expect(transport).toHaveBeenCalledOnce();
  });
  it('coalesces repeated changes and only replaces affected booking values including undo', async () => {
    const unrelated = { packed: 5 };
    const base = new Map([[a,{packed:59}],[b, unrelated]]);
    const changed = affectedInventoryBookings([ev(1,a),ev(2,a)]);
    const fresh = new Map([[a,{packed:58}]]);
    expect(intersectIds(base.keys(),changed)).toEqual([a]);
    const merged = mergeBookingStats(base,changed,fresh);
    expect(merged.get(a)?.packed).toBe(58); expect(merged.get(b)).toBe(unrelated);
  });
  it('replays compacted pages after offline period without cursor gaps', async () => {
    const fetch = vi.fn(async (after:number,limit:number) => parseInventoryChangePage(page([ev(5,a),ev(9,b)].filter(e=>e.seq>after).slice(0,limit),9),org,after,limit));
    const apply = vi.fn(async () => {});
    expect(await catchUp(2,fetch,apply,1)).toMatchObject({kind:'ok',cursor:9,applied:2});
    expect(apply).toHaveBeenCalledWith([ev(5,a),ev(9,b)]);
  });
  it('rejects foreign, duplicate, malformed and empty-gap pages', () => {
    expect(()=>parseInventoryChangePage({...page([ev(1,a)],1),organizationId:b},org,0,500)).toThrow();
    expect(()=>parseInventoryChangePage(page([ev(1,a),ev(1,b)],1),org,0,500)).toThrow();
    expect(()=>parseInventoryChangePage(page([ev(2,'invalid')],2),org,0,500)).toThrow();
    expect(()=>parseInventoryChangePage(page([],5),org,0,500)).toThrow();
  });
  it('failed read leaves cursor for reconnect/replay; valid decrease is never discarded', async () => {
    const fetch = async (after:number,limit:number) => parseInventoryChangePage(page([ev(2,a)].filter(e=>e.seq>after),2),org,after,limit);
    await expect(catchUp(1,fetch,async()=>{throw new Error('offline');})).rejects.toThrow('offline');
    const apply=vi.fn(async()=>{}); expect(await catchUp(1,fetch,apply)).toMatchObject({cursor:2});
    expect(apply).toHaveBeenCalledWith([ev(2,a)]);
  });
  it('wake stream ignores heartbeats and tolerates split frames; no periodic quantity reads', async () => {
    const encode=new TextEncoder(); const callback=vi.fn();
    const stream=new ReadableStream<Uint8Array>({start(controller){for(const chunk of [': keepalive\n\n','data: wa','ke\n\ndata: wake\n','\n'])controller.enqueue(encode.encode(chunk));controller.close();}});
    await consumeInventoryWakeStream(stream,callback,new AbortController().signal);
    expect(callback).toHaveBeenCalledTimes(2);
  });
  it('cancels a disconnected stream',async()=>{
    const cancel=vi.fn(); const stream=new ReadableStream<Uint8Array>({cancel}); const ac=new AbortController();
    const work=consumeInventoryWakeStream(stream,()=>{},ac.signal); ac.abort(); await work; expect(cancel).toHaveBeenCalledOnce();
  });
  it('waits for an in-flight bootstrap snapshot; two journal merges serialize by actor',async()=>{
    const qc=new QueryClient(); const key=['warehouse-ops-range',org,'actor'];
    let release!: (v:number)=>void; const snapshot=qc.fetchQuery({queryKey:key,queryFn:()=>new Promise<number>(r=>release=r)});
    const order:string[]=[];
    const first=serializeWarehouseCache(qc,'scope',async()=>{await waitForWarehouseSnapshot(qc,[key]);order.push('after snapshot');qc.setQueryData(key,59)});
    const second=serializeWarehouseCache(qc,'scope',async()=>{order.push('undo');qc.setQueryData(key,58)});
    await Promise.resolve(); expect(order).toEqual([]);release(0); await Promise.all([snapshot,first,second]);
    expect(order).toEqual(['after snapshot','undo']);expect(qc.getQueryData(key)).toBe(58);qc.clear();
  });
});
