import { describe, expect, it, vi } from 'vitest';
import { createAdjustmentBridge } from '../../supabase/functions/warehouse-adjustments/handler';
import { parseAdjustmentCommand, assertAdjustmentProjection } from '../../supabase/functions/_shared/warehouseAdjustments';
const bookingId = '11111111-1111-4111-8111-111111111111';
const reservationId = '22222222-2222-4222-8222-222222222222';
const organizationId = '33333333-3333-4333-8333-333333333333';
const operationId = '44444444-4444-4444-8444-444444444444';
const version = '2026-12-10T12:00:00Z';
const eligibility = { eligible: true, basis: 'final_invoice', sourceVersion: version, verifiedAt: version,
  authority: { schema: 'sales-warehouse-eligibility.v1', organizationId, bookingId, sourceVersion: version,
    evidenceHash: 'a'.repeat(32), invoiceIds: [operationId] } };
const source = () => ({ found: true, booking_id: bookingId, organization_id: organizationId, source_updated_at: version,
  booking: { id: bookingId, inventory_reservation_id: reservationId, warehouse_adjustment_eligibility: { ...eligibility } } });
const projection = () => ({ schema: 'warehouse-adjustments.v1', organizationId, bookingId, reservationId, revision: 1,
  sourceVersion: version, lines: [{ sourceLineId: 'line', parentSourceLineId: null, itemTypeId: reservationId, packageId: null, label: 'Vägg', quantity: 2 }], history: [], conflict: null });
const command = () => ({ action: 'command', bookingId, operationId, expectedRevision: 1, expectedSourceVersion: version,
  reason: 'Byter väggar', changes: [{ sourceLineId: 'line', parentSourceLineId: null, quantity: 0 }] });
function fixture() {
  const authorize = vi.fn(async () => ({ organizationId, userId: 'actor', label: 'Verifierad aktör' }));
  const readSource = vi.fn(async () => source());
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(projection()));
  const handler = createAdjustmentBridge({ authorize, readSource, fetchImpl, hmacSecret: 'fixture-secret', now: () => new Date(version), nonce: () => operationId });
  const call = (body: unknown) => handler(new Request('https://fixture/warehouse-adjustments', { method: 'POST', body: JSON.stringify(body) }));
  return { authorize, readSource, fetchImpl, call };
}
describe('warehouse adjustment owner bridge', () => {
  it('uses verified identity, tenant and reservation; ignores caller authority fields', async () => {
    const f = fixture();
    const res = await f.call({ action: 'projection', bookingId, organizationId: 'foreign', reservationId: 'foreign', actor: { userId: 'other' } });
    expect(res.status).toBe(200);
    const body = JSON.parse(String(f.fetchImpl.mock.calls[0][1]!.body));
    expect(body).toMatchObject({ organizationId, bookingId, reservationId, actor: { userId: 'actor' }, eligibility });
    expect(f.readSource).toHaveBeenCalledWith(bookingId, organizationId);
    expect(f.fetchImpl.mock.calls[0][1]!.headers).toMatchObject({ 'x-time-caller': 'planning', 'x-time-timestamp': version.replace('Z', '.000Z') });
  });
  it('rejects unauthorized users before owner reads', async () => {
    const f = fixture(); f.authorize.mockRejectedValueOnce(new Error('unauthorized'));
    expect((await f.call({ action: 'projection', bookingId })).status).toBe(401);
    expect(f.readSource).not.toHaveBeenCalled(); expect(f.fetchImpl).not.toHaveBeenCalled();
  });
  it('fails closed on a foreign owner envelope', async () => {
    const f = fixture(); f.readSource.mockResolvedValueOnce({ ...source(), organization_id: 'foreign' });
    expect((await f.call({ action: 'projection', bookingId })).status).toBe(502); expect(f.fetchImpl).not.toHaveBeenCalled();
  });
  it('allows reading an unlocked order but refuses its warehouse-only command', async () => {
    const f = fixture(); const s = source(); s.booking.warehouse_adjustment_eligibility = { ...eligibility, eligible: false, basis: null as any };
    f.readSource.mockResolvedValue(s);
    expect((await f.call({ action: 'projection', bookingId })).status).toBe(200);
    f.fetchImpl.mockClear();
    expect((await f.call(command())).status).toBe(403); expect(f.fetchImpl).not.toHaveBeenCalled();
  });
  it('refuses stale source without dispatching', async () => {
    const f = fixture(); expect((await f.call({ ...command(), expectedSourceVersion: '2026-12-09T12:00:00Z' })).status).toBe(409);
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });
  it('accepts a fully invoiced advance only with fresh scoped Sales authority', async () => {
    const f = fixture(); const s = source(); s.booking.warehouse_adjustment_eligibility.basis = 'fully_invoiced_advance';
    f.readSource.mockResolvedValue(s);
    f.fetchImpl.mockResolvedValueOnce(Response.json({ ok: true, bookingId, reservationId, operationId, revision: 2 }));
    expect((await f.call(command())).status).toBe(200);
    const owner = JSON.parse(String(f.fetchImpl.mock.calls[0][1]!.body));
    expect(owner.eligibility.authority).toEqual(eligibility.authority);
    expect(owner.eligibility.basis).toBe('fully_invoiced_advance');
  });
  it('rejects foreign, missing or unbound invoice authority', async () => {
    for (const authority of [undefined, { ...eligibility.authority, organizationId: bookingId },
      { ...eligibility.authority, bookingId: operationId }, { ...eligibility.authority, sourceVersion: 'older' },
      { ...eligibility.authority, evidenceHash: '' }]) {
      const f = fixture(); const s = source(); Object.assign(s.booking.warehouse_adjustment_eligibility, { authority });
      f.readSource.mockResolvedValue(s); expect((await f.call(command())).status).toBe(502); expect(f.fetchImpl).not.toHaveBeenCalled();
    }
  });
  it('requires invoice evidence for advances while retaining canonical final lock semantics', async () => {
    const f = fixture(); const s = source(); Object.assign(s.booking.warehouse_adjustment_eligibility,
      { basis: 'fully_invoiced_advance', authority: { ...eligibility.authority, invoiceIds: [] } });
    f.readSource.mockResolvedValue(s); expect((await f.call(command())).status).toBe(502);
    s.booking.warehouse_adjustment_eligibility.basis = 'final_invoice';
    f.fetchImpl.mockResolvedValueOnce(Response.json({ ok: true, bookingId, reservationId, operationId, revision: 2 }));
    expect((await f.call(command())).status).toBe(200);
  });
  it('rejects unavailable eligibility without disrupting a valid Sales export', async () => {
    const f = fixture(); const s = source();
    Object.assign(s.booking.warehouse_adjustment_eligibility, { eligible: false, error: 'eligibility_unavailable' });
    f.readSource.mockResolvedValue(s);
    expect((await f.call(command())).status).toBe(502); expect(f.fetchImpl).not.toHaveBeenCalled();
  });
  it('requires an explicit matching operation receipt for recovery', async () => {
    const f = fixture();
    expect((await f.call({ action: 'projection', bookingId, operationId })).status).toBe(502);
    f.fetchImpl.mockResolvedValueOnce(Response.json({ ...projection(), operationReceipt: null }));
    expect((await f.call({ action: 'projection', bookingId, operationId })).status).toBe(200);
    f.fetchImpl.mockResolvedValueOnce(Response.json({ ...projection(), operationReceipt: { ok: true, bookingId, reservationId, operationId: bookingId, revision: 1 } }));
    expect((await f.call({ action: 'projection', bookingId, operationId })).status).toBe(502);
  });
  it('retains the exact operation across retries and validates the receipt', async () => {
    const f = fixture(); f.fetchImpl.mockImplementation(async () => Response.json({ ok: true, bookingId, reservationId, operationId, revision: 2, replayed: true }));
    expect((await f.call(command())).status).toBe(200); expect((await f.call(command())).status).toBe(200);
    expect(f.fetchImpl.mock.calls[0][1]!.body).toBe(f.fetchImpl.mock.calls[1][1]!.body);
    f.fetchImpl.mockResolvedValueOnce(Response.json({ ok: true, bookingId: 'foreign', operationId, reservationId, revision: 2 }));
    expect((await f.call(command())).status).toBe(502);
  });
  it('propagates owner conflict without manufacturing success', async () => {
    const f = fixture(); f.fetchImpl.mockResolvedValueOnce(Response.json({ error: 'dispatched' }, { status: 409 }));
    const res = await f.call(command()); expect(res.status).toBe(409); expect(await res.json()).toEqual({ error: 'dispatched' });
  });
  it.each([{ quantity: -1 }, { quantity: 0.5 }, { quantity: Number.NaN }, { unit_price: 0 }, { price: 99 }])('refuses invalid or commercial line fields %j', patch => {
    const c = command(); c.changes[0] = { ...c.changes[0], ...patch };
    expect(() => parseAdjustmentCommand(c)).toThrow('invalid_request');
  });
  it('rejects duplicate identities in one atomic command', () => {
    const c = command(); c.changes.push(c.changes[0]); expect(() => parseAdjustmentCommand(c)).toThrow('duplicate_line');
  });
  it('requires canonical item identity for added rows', () => {
    const c = command(); c.changes[0] = { sourceLineId: null as any, parentSourceLineId: null, quantity: 1 };
    expect(() => parseAdjustmentCommand(c)).toThrow('invalid_request');
  });
  it('rejects cross-tenant projections and invalid line quantities', () => {
    expect(() => assertAdjustmentProjection({ ...projection(), organizationId: 'foreign' }, { bookingId, organizationId, reservationId })).toThrow();
    const p = projection(); p.lines[0].quantity = -1;
    expect(() => assertAdjustmentProjection(p, { bookingId, organizationId, reservationId })).toThrow();
  });
});
