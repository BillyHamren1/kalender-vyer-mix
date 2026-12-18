import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useInventoryWmsChangeSync } from '@/hooks/useInventoryWmsChangeSync';
const f = vi.hoisted(() => ({
  org:'00000000-0000-4000-8000-000000000001', a:'00000000-0000-4000-8000-000000000002', b:'00000000-0000-4000-8000-000000000003', addition:'00000000-0000-4000-8000-000000000004',
  events: [] as {seq:number; booking_id:string}[], streams: [] as ReadableStreamDefaultController<Uint8Array>[], pages: [] as number[], amount:59,
  fetchRange: vi.fn(), stats: vi.fn(), fail: false,
}));
vi.mock('@/integrations/supabase/client', () => ({ supabase: {
  functions: { invoke: async (_name:string, {body}:{body:{changeFeed:{mode:string;after:number;limit:number}}}) => {
    const request=body.changeFeed;
    if(request.mode==='wake') return {data:new Response(new ReadableStream<Uint8Array>({start(controller){f.streams.push(controller);controller.enqueue(new TextEncoder().encode('data: wake\n\n'));}})),error:null};
    f.pages.push(request.after); if(f.fail){f.fail=false;return {error:new Error('offline')};}
    return { data:{organizationId:f.org,head:f.events[f.events.length-1]?.seq??0,retainedFrom:0,events:f.events.filter(e=>e.seq>request.after).slice(0,request.limit).map(e=>({...e,table_name:'inventory_wms_booking',entity_id:e.booking_id,op:'UPDATE',packing_id:null}))},error:null };
  }},
  from: (table:string)=> { const values:string[]=[]; const chain={select:()=>chain,eq:()=>chain,in:(_:string,ids:string[])=>{values.push(...ids);return chain;},order:()=>chain,range:async()=>({data:table==='packing_project_bookings'?(values.includes(f.addition)?[{packing_id:'PA'}]:[]):values.includes('PA')?[{id:'PA',booking_id:f.a}]:[],error:null})}; return chain; },
}}));
const job = (packingId:string,bookingId:string,verifiedItems:number) => ({id:packingId,packingId,bookingId,verifiedItems,direction:'out',assignedStaff:[],workers:[]});
const range = (jobs:ReturnType<typeof job>[])=>({jobs,scans:[],shifts:[],attention:[],summary:{jobsOut:jobs.length,jobsIn:0,peopleActive:0,lastScanAt:null}});
vi.mock('@/hooks/useWarehouseOpsRange',()=>({fetchOpsRange:(...args:unknown[])=>f.fetchRange(...args),computeAttention:()=>[]}));
vi.mock('@/services/warehousePackingStats',()=>({fetchWarehousePackingStats:(...args:unknown[])=>f.stats(...args)}));
describe('live owner change bridge into both warehouse cache models',()=>{
  it('only reads affected booking, handles addition, failure and reconnect/undo; no idle poll',async()=>{
    vi.useFakeTimers();
    const qc=new QueryClient({defaultOptions:{queries:{retry:false}}});
    const ak=['warehouse-ops-range',f.org,'actor','2026-12-18','day'];
    const sk=['warehouse-card-packing-stats',f.org,'actor',[f.a,f.b].sort().join(',')];
    const foreign=['warehouse-ops-range',f.org,'other-actor','2026-12-18','day'];
    const unaffected=job('PB',f.b,7);
    qc.setQueryData(ak,range([job('PA',f.a,0),unaffected]));qc.setQueryData(foreign,range([job('PA',f.a,0)]));
    qc.setQueryData(sk,new Map([[f.a,{bookingId:f.a,packed:0}],[f.b,{bookingId:f.b,packed:7}]]));
    f.fetchRange.mockImplementation(async()=>range([job('PA',f.a,f.amount)]));f.stats.mockImplementation(async()=>new Map([[f.a,{bookingId:f.a,packed:f.amount}]]));
    f.events=[{seq:1,booking_id:f.a}];
    const wrapper=({children}:{children:ReactNode})=><QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const hook=renderHook(()=>useInventoryWmsChangeSync(f.org,'actor'),{wrapper});
    try {
      await act(async()=>{await vi.advanceTimersByTimeAsync(200);});
      expect(hook.result.current).toBe(true);expect(f.fetchRange).toHaveBeenLastCalledWith(f.org,expect.any(Date),'day',['PA']);expect(f.stats).toHaveBeenLastCalledWith(f.org,[f.a]);
      expect((qc.getQueryData<ReturnType<typeof range>>(ak)!).jobs.find(j=>j.packingId==='PA')?.verifiedItems).toBe(59);
      expect((qc.getQueryData<ReturnType<typeof range>>(ak)!).jobs.find(j=>j.packingId==='PB')).toEqual(unaffected);
      expect(qc.getQueryData<ReturnType<typeof range>>(foreign)!.jobs[0].verifiedItems).toBe(0);
      const pageCount=f.pages.length;await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});expect(f.pages.length).toBe(pageCount);
      // Connection drops; second changed booking is a linked addition. Undo is lower.
      f.amount=58;f.events=[{seq:1,booking_id:f.a},{seq:2,booking_id:f.addition}];f.fail=true;
      await act(async()=>{f.streams[0].close();await vi.advanceTimersByTimeAsync(3000);});
      expect(f.pages.filter(after=>after===1).length).toBeGreaterThanOrEqual(2);
      expect(f.fetchRange).toHaveBeenCalledTimes(2); expect(f.fetchRange).toHaveBeenLastCalledWith(f.org,expect.any(Date),'day',['PA']);
      expect(qc.getQueryData<Map<string,{packed:number}>>(sk)?.get(f.a)?.packed).toBe(58);expect(qc.getQueryData<Map<string,{packed:number}>>(sk)?.get(f.b)?.packed).toBe(7);
    } finally { hook.unmount();qc.clear();vi.useRealTimers(); }
  });
});
