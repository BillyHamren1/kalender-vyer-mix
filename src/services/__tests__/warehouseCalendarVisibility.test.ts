// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { from } = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from } }));
import { fetchWarehouseEvents } from '../warehouseCalendarService';
const chain = (terminal: object) => {
  const query: any = { ...terminal };
  for (const key of ['select','eq','lt','gt','order']) query[key] = vi.fn(() => query);
  return query;
};
beforeEach(() => from.mockReset());
describe('active warehouse calendar', () => {
  it('requires an organization', async () => {
    expect(await fetchWarehouseEvents('2026-12-01','2026-12-31')).toEqual([]);
    expect(from).not.toHaveBeenCalled();
  });
  it('retains internal tasks and active bookings, hides cancelled and archived without deleting', async () => {
    const events = [{id:'a',booking_id:'active'}, {id:'c',booking_id:'cancelled'},
      {id:'d',booking_id:'archived'}, {id:'task',booking_id:null}];
    const eventQuery=chain({range:vi.fn(async()=>({data:events}))});
    const bookingQuery=chain({in:vi.fn(async()=>({data:[{id:'active',status:'CONFIRMED'},
      {id:'cancelled',status:'CANCELLED'},{id:'archived',status:'ARCHIVED'}]}))});
    from.mockImplementation(table=>table==='bookings'?bookingQuery:eventQuery);
    const result=await fetchWarehouseEvents('2026-12-01','2026-12-31','org');
    expect(result.map(e=>e.id)).toEqual(['a','task']);
    expect(eventQuery.eq).toHaveBeenCalledWith('organization_id','org');
    expect(bookingQuery.eq).toHaveBeenCalledWith('organization_id','org');
  });
  it('paginates busy windows and batches booking status reads', async () => {
    const first=Array.from({length:500},(_,i)=>({id:String(i),booking_id:String(i)}));
    const eventQuery=chain({range:vi.fn().mockResolvedValueOnce({data:first}).mockResolvedValueOnce({data:[{id:'last',booking_id:'last'}]})});
    const bookingQuery=chain({in:vi.fn(async()=>({data:[]}))});
    from.mockImplementation(table=>table==='bookings'?bookingQuery:eventQuery);
    expect(await fetchWarehouseEvents('2026-12-01','2026-12-31','org')).toHaveLength(501);
    expect(eventQuery.range).toHaveBeenCalledWith(500,999);
    expect(bookingQuery.in).toHaveBeenCalledTimes(3);
  });
  it('does not silently show stale cancellations when status lookup fails', async () => {
    from.mockImplementation(table=>table==='bookings'
      ?chain({in:vi.fn(async()=>({error:new Error('offline')}))})
      :chain({range:vi.fn(async()=>({data:[{id:'a',booking_id:'booking'}]}))}));
    await expect(fetchWarehouseEvents('2026-12-01','2026-12-31','org')).rejects.toThrow('offline');
  });
});
