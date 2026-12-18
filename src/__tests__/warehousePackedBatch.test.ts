import { describe, it, expect, vi } from 'vitest';
import { packingScopes, packBatchReceipts, parseBatchPackingIds, fetchPackedBatch, BATCH_SCHEMA } from '../../supabase/functions/_shared/warehousePackedBatch';
import { overlayWarehousePackingBatch } from '../services/warehousePackingBatchService';
vi.mock('@/integrations/supabase/client', () => ({ supabase: {} }));
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const org=id(1), booking=id(2), pack=id(3), second=id(4);
const rows= [36,4,2,1,4,20,5].map((required,i)=>({ id:id(20+i),packing_id:pack,source_booking_id:booking,wms_line_id:id(50+i),quantity_to_pack:required,quantity_packed:0,excluded:false,is_packable:true }));
const packed=[36,4,2,1,2,14,0];
const projection={ bookingId:booking, reservationId:id(100), revision:7, lines:rows.map((r,i)=>({ reservationLineId:r.wms_line_id,kind:'line',requiredQuantity:r.quantity_to_pack,packedQuantity:packed[i] })) };
describe('batch pack status',()=>{
 it('authenticates exact scope and overlays 59/72 without changing local rows',async()=>{
   const mock=vi.fn(async()=>new Response(JSON.stringify({schema:BATCH_SCHEMA,organizationId:org,results:[{bookingId:booking,status:'ready',projection}]})));
   const result=await fetchPackedBatch(org,[booking],'test-secret',mock);
   expect(mock).toHaveBeenCalledTimes(1);
   const scopes=packingScopes([{ id:pack,organization_id:org,booking_id:booking }],[],rows);
   const receipts=packBatchReceipts(scopes,result);
   const invoke=vi.fn(async()=>({data:{results:receipts},error:null}));
   const overlay=await overlayWarehousePackingBatch(rows,invoke);
   expect(overlay.items.reduce((s,r)=>s+r.quantity_packed,0)).toBe(59);
   expect(overlay.items.reduce((s,r)=>s+r.quantity_to_pack,0)).toBe(72);
   expect(overlay.unavailable.size).toBe(0);
   expect(rows.every(r=>r.quantity_packed===0)).toBe(true);
 });
 it('only authorizes exact linked bookings, retains local rows while marking missing evidence unavailable',async()=>{
   expect(parseBatchPackingIds({packingIds:[pack,pack]})).toBeNull();
   const scopes=packingScopes([{id:pack,organization_id:org,booking_id:booking}],[],[{...rows[0],source_booking_id:second}]);
   expect(scopes[0].bookingIds).toBeNull();
   expect(packBatchReceipts(scopes,new Map())[0].status).toBe('unavailable');
   const result=await overlayWarehousePackingBatch(rows,async()=>({data:{results:[{packingId:pack,status:'ready',rows:[]}]},error:null}));
   expect(result.unavailable.has(pack)).toBe(true);
 });
 it('does not discard a valid booking if another projection is malformed',async()=>{
   const mock=vi.fn(async()=>new Response(JSON.stringify({schema:BATCH_SCHEMA,organizationId:org,results:[{bookingId:booking,status:'ready',projection},{bookingId:second,status:'ready',projection:{...projection,bookingId:second,lines:[{kind:'line',reservationLineId:'bad',packedQuantity:-1,requiredQuantity:1}]}}]})));
   const result=await fetchPackedBatch(org,[booking,second],'test-secret',mock);
   expect(result.get(booking)?.lines.size).toBe(7);
   expect(result.get(second)).toBeNull();
 });
 it('bounds batch transport and does not request legacy-only items',async()=>{
   const all=Array.from({length:42},(_,i)=>({...rows[0],id:id(400+i),packing_id:id(200+i)}));
   const legacy={...rows[0],id:id(999),packing_id:id(998),wms_line_id:null};
   const invoke=vi.fn(async(ids:string[])=>({data:{results:ids.map(packingId=>({packingId,status:'unavailable'}))},error:null}));
   const result=await overlayWarehousePackingBatch([...all,legacy],invoke);
   expect(invoke.mock.calls.map(c=>c[0].length)).toEqual([20,20,2]);
   expect(result.unavailable.size).toBe(42);
 });
});
