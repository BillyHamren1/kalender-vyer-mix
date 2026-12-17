import { describe, expect, it } from 'vitest';
import { parsePackedProjection, matchPackedRows, overlayPackedRows } from '../../supabase/functions/_shared/warehousePackedProjection';
const line = (reservationLineId: string, requiredQuantity: number, packedQuantity: number, extra = {}) => ({ reservationLineId, requiredQuantity, packedQuantity, kind: 'line', ...extra });
const project = (lines: unknown[], revision = 286469) => parsePackedProjection({ bookingId: 'b', reservationId: 'r', revision, lines }, 'b');
const row = <T extends object = Record<string, never>>(id: string, wms_line_id: string, quantity_to_pack: number, extra = {} as T) => ({ id, wms_line_id, quantity_to_pack, quantity_packed: 0, source_booking_id: 'b', ...extra });
describe('WMS pack status for Planning', () => {
  it('displays 59/72 from canonical receipts while preserving local metadata/history', () => {
    const quantities = [[4,4],[36,36],[2,2],[1,1],[4,2],[20,14],[5,0]];
    const p = project(quantities.map(([r,a],i) => line('w'+i,r,a)));
    const local = quantities.map(([r],i) => row('p'+i, 'w'+i,r,{ verified_at: null, parcel_id: null, excluded:false }));
    local.push(row('historical','removed',920,{ excluded:true, verified_at: null, parcel_id:null }));
    const result = overlayPackedRows(local, matchPackedRows(local,[p]));
    expect(result.slice(0,7).reduce((sum,r)=>sum+r.quantity_packed,0)).toBe(59);
    expect(result.slice(0,7).reduce((sum,r)=>sum+r.quantity_to_pack,0)).toBe(72);
    expect(result[7]).toEqual(local[7]);
    expect(result.every(r=>r.verified_at===null)).toBe(true);
    expect(local[0].quantity_packed).toBe(0);
  });
  it('accepts a genuine undo even when the fingerprint decreases', () => {
    const local = [row('p','w',4,{quantity_packed:4})];
    expect(overlayPackedRows(local,matchPackedRows(local,[project([line('w',4,0)],1)]))[0].quantity_packed).toBe(0);
  });
  it('maps package components exactly as Planning and keeps accessories independent', () => {
    const p = project([line('g',1,0,{kind:'group'}),line('g::t',5,4,{parentLineId:'g',itemTypeId:'t'}),line('a',2,1,{parentLineId:'g',relationshipKind:'accessory'})]);
    const local=[row('p','g::t',5),row('q','a',2)];
    expect(overlayPackedRows(local,matchPackedRows(local,[p])).map(r=>r.quantity_packed)).toEqual([4,1]);
  });
  it('fail-closes on missing, malformed, duplicate or wrong-booking evidence', () => {
    expect(()=>project([line('w',4,NaN)])).toThrow();
    expect(()=>project([line('w',4,1),line('w',4,1)])).toThrow();
    expect(()=>matchPackedRows([row('p','w',4,{source_booking_id:'other'})],[project([line('w',4,1)])])).toThrow();
    expect(()=>overlayPackedRows([row('p','w',4)],[])).toThrow();
    expect(()=>overlayPackedRows([row('p','w',4)],[{id:'p',wmsLineId:'wrong',packed:0,required:4}])).toThrow();
  });
});

import { readFileSync } from 'node:fs';
it('the warehouse booking summary uses the same canonical status reader and reports unavailable evidence', () => {
  const source = readFileSync('src/pages/WarehouseBookingDetail.tsx', 'utf8');
  expect(source).toContain('queryFn: () => fetchPackingListItemsForDesktop(activePacking!.id)');
  expect(source).toContain('if (!packStatus.data || packStatus.isError) return null');
  expect(source).not.toContain('computePackingProgress(items.map');
  expect(source).toContain('Ej verifierad');
});
