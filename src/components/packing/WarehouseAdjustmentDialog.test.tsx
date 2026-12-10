// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WarehouseAdjustmentDialog from './WarehouseAdjustmentDialog';
const mocks = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn(), refresh: vi.fn(), search: vi.fn(), saved: vi.fn() }));
vi.mock('@/components/ui/button', () => ({ Button: (p: any) => <button {...p} /> }));
vi.mock('@/components/ui/input', () => ({ Input: (p: any) => <input {...p} /> }));
vi.mock('@/components/ui/textarea', () => ({ Textarea: (p: any) => <textarea {...p} /> }));
vi.mock('@/components/ui/dialog', () => ({ Dialog: ({ open, children }: any) => open ? <div>{children}</div> : null,
  DialogContent: (p: any) => <div {...p} />, DialogHeader: (p: any) => <div {...p} />,
  DialogTitle: (p: any) => <h2 {...p} />, DialogDescription: (p: any) => <p {...p} /> }));
vi.mock('@/services/wmsInventoryService', () => ({ fetchWmsInventoryItemTypes: mocks.search }));
vi.mock('@/services/packingWmsRefreshService', () => ({ refreshPackingFromWms: mocks.refresh }));
vi.mock('@/services/warehouseAdjustmentsService', () => ({ readWarehouseAdjustment: mocks.read, saveWarehouseAdjustment: mocks.save,
  adjustmentStorageKey: async () => 'fixture-adjustment' }));
const bookingId = '11111111-1111-4111-8111-111111111111';
const operationId = '44444444-4444-4444-8444-444444444444';
const data = (revision = 1) => ({ eligibility: { eligible: true }, projection: { organizationId: 'org', bookingId,
  reservationId: 'reservation', revision, sourceVersion: '2026-12-10T12:00:00Z', conflict: null,
  lines: [{ sourceLineId: 'wall', parentSourceLineId: null, label: 'Vit vägg', quantity: 2 }], history: [] } });
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear();
  mocks.read.mockImplementation(async () => data()); mocks.refresh.mockResolvedValue({});
  mocks.save.mockImplementation(async (command: any) => ({ ok: true, operationId: command.operationId, revision: 1 }));
  mocks.search.mockResolvedValue({ items: [] });
});
afterEach(cleanup);
async function open() {
  render(<WarehouseAdjustmentDialog packingId="packing" bookingIds={[bookingId]} onSaved={mocks.saved} />);
  fireEvent.click(screen.getByText('Justera lagerorder'));
  await screen.findByLabelText('Antal Vit vägg');
}
describe('warehouse adjustment user flow', () => {
  it('saves exact noncommercial quantities, persists before dispatch and refreshes the packlist', async () => {
    await open(); fireEvent.change(screen.getByLabelText('Antal Vit vägg'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Orsak till lagerjustering'), { target: { value: 'Bytt utförande' } });
    mocks.save.mockImplementation(async (command: any) => {
      expect(JSON.parse(localStorage.getItem('fixture-adjustment')!)).toEqual(command);
      return { ok: true, operationId: command.operationId, revision: 1 };
    });
    fireEvent.click(screen.getByText('Spara lagerjustering'));
    await waitFor(() => expect(mocks.saved).toHaveBeenCalledOnce());
    expect(mocks.save.mock.calls[0][0].changes).toEqual([{ sourceLineId: 'wall', parentSourceLineId: null, quantity: 1 }]);
    expect(mocks.refresh).toHaveBeenCalledWith('packing', [bookingId]); expect(localStorage.getItem('fixture-adjustment')).toBeNull();
  });
  it('does not turn blank input into a deletion', async () => {
    await open(); fireEvent.change(screen.getByLabelText('Antal Vit vägg'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Orsak till lagerjustering'), { target: { value: 'Orsak' } });
    fireEvent.click(screen.getByText('Spara lagerjustering'));
    await screen.findByText('Ange ett helt antal på varje rad.'); expect(mocks.save).not.toHaveBeenCalled();
  });
  it('recovers a committed operation after lost response without dispatching it again', async () => {
    const pending = { bookingId, operationId, expectedRevision: 1, expectedSourceVersion: '2026-12-10T12:00:00Z', reason: 'Byte',
      changes: [{ sourceLineId: 'wall', parentSourceLineId: null, quantity: 1 }] };
    localStorage.setItem('fixture-adjustment', JSON.stringify(pending));
    mocks.read.mockImplementation(async (_id: string, operation?: string) => ({ ...data(2), projection: { ...data(2).projection,
      ...(operation ? { operationReceipt: { ok: true, operationId, bookingId, reservationId: 'reservation', revision: 2 } } : {}) } }));
    await open(); fireEvent.click(screen.getByText('Återförsök och verifiera'));
    await waitFor(() => expect(mocks.saved).toHaveBeenCalledOnce()); expect(mocks.save).not.toHaveBeenCalled();
  });
  it('retains the original command if refreshing the packlist fails', async () => {
    await open(); fireEvent.change(screen.getByLabelText('Antal Vit vägg'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Orsak till lagerjustering'), { target: { value: 'Byte' } });
    mocks.refresh.mockRejectedValueOnce(new Error('Packlistan kunde inte uppdateras'));
    fireEvent.click(screen.getByText('Spara lagerjustering'));
    await screen.findByText('Packlistan kunde inte uppdateras');
    expect(localStorage.getItem('fixture-adjustment')).not.toBeNull(); expect(mocks.saved).not.toHaveBeenCalled();
  });
  it('blocks an unlocked booking', async () => {
    mocks.read.mockResolvedValue({ ...data(), eligibility: { eligible: false } }); await open();
    expect((screen.getByLabelText('Antal Vit vägg') as HTMLInputElement).disabled).toBe(true);
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it('replaces package walls while preserving the explicit parent and omitting prices', async () => {
    mocks.read.mockResolvedValue({ ...data(), projection: { ...data().projection, lines: [
      { sourceLineId: 'tent', parentSourceLineId: null, packageId: 'package', label: 'Tält 6x6', quantity: 1 },
      { sourceLineId: 'wall', parentSourceLineId: 'tent', packageId: null, label: 'Vit vägg', quantity: 2 },
    ] } });
    mocks.search.mockResolvedValue({ items: [{ id: '55555555-5555-4555-8555-555555555555', name: 'Fönstervägg' }] });
    await open();
    await screen.findByText('Tillhör: Tält 6x6');
    fireEvent.change(screen.getByLabelText('Antal Vit vägg'), { target: { value: '0' } });
    fireEvent.change(screen.getByLabelText('Sök artikel'), { target: { value: 'Fönster' } });
    fireEvent.click(screen.getByText('Sök')); fireEvent.click(await screen.findByText('Fönstervägg'));
    fireEvent.change(screen.getByLabelText('Antal ny Fönstervägg'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Tillhör paket för Fönstervägg'), { target: { value: 'tent' } });
    fireEvent.change(screen.getByLabelText('Orsak till lagerjustering'), { target: { value: 'Byter två väggar' } });
    fireEvent.click(screen.getByText('Spara lagerjustering'));
    await waitFor(() => expect(mocks.saved).toHaveBeenCalledOnce());
    expect(mocks.save.mock.calls[0][0].changes).toEqual([
      { sourceLineId: 'wall', parentSourceLineId: 'tent', quantity: 0 },
      { sourceLineId: null, parentSourceLineId: 'tent', quantity: 2, itemTypeId: '55555555-5555-4555-8555-555555555555', label: 'Fönstervägg' },
    ]);
  });
});
