import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { fetchWmsInventoryItemTypes, type WmsInventoryItemType } from '@/services/wmsInventoryService';
import { adjustmentStorageKey, readWarehouseAdjustment, saveWarehouseAdjustment, type AdjustmentCommand, type AdjustmentRead } from '@/services/warehouseAdjustmentsService';
import { refreshPackingFromWms } from '@/services/packingWmsRefreshService';
import { parseAdjustmentCommand, type AdjustmentChange } from '../../../supabase/functions/_shared/warehouseAdjustments';

export default function WarehouseAdjustmentDialog({ packingId, bookingIds, onSaved }: {
  packingId: string; bookingIds: string[]; onSaved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [bookingId, setBookingId] = useState(bookingIds[0] ?? '');
  const [read, setRead] = useState<AdjustmentRead | null>(null);
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [additions, setAdditions] = useState<Array<{ item: WmsInventoryItemType; quantity: string; parentSourceLineId: string | null }>>([]);
  const [reason, setReason] = useState('');
  const [search, setSearch] = useState('');
  const [results, setResults] = useState<WmsInventoryItemType[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<AdjustmentCommand | null>(null);
  const [storageKey, setStorageKey] = useState<string | null>(null);
  const locked = useRef(false);
  const generation = useRef(0);

  const load = async (id: string) => {
    const request = ++generation.current;
    setBusy(true); setError(null); setRead(null); setPending(null); setNotice(null);
    setReason(''); setAdditions([]); setResults([]); setSearch(''); setStorageKey(null);
    try {
      const current = await readWarehouseAdjustment(id);
      const key = await adjustmentStorageKey(current.projection.organizationId, id);
      if (request !== generation.current) return;
      const saved = localStorage.getItem(key);
      const unfinished = saved ? parseAdjustmentCommand(JSON.parse(saved)) : null;
      if (unfinished && unfinished.bookingId !== id) throw new Error('Sparad justering tillhör en annan bokning.');
      setStorageKey(key); setPending(unfinished); setRead(current);
      setQuantities(Object.fromEntries(current.projection.lines.map(line => [line.sourceLineId, String(line.quantity)])));
    } catch (e) { if (request === generation.current) setError((e as Error).message); }
    finally { if (request === generation.current) setBusy(false); }
  };
  const save = async () => {
    if (locked.current || !read || !storageKey) return;
    locked.current = true; setBusy(true); setError(null); setNotice(null);
    try {
      let command = pending;
      if (!command) {
        if (Object.values(quantities).some(value => !/^\d+$/.test(value)) || additions.some(value => !/^\d+$/.test(value.quantity)))
          throw new Error('Ange ett helt antal på varje rad.');
        const changes: AdjustmentChange[] = read.projection.lines
          .filter(line => Number(quantities[line.sourceLineId]) !== line.quantity)
          .map(line => ({ sourceLineId: line.sourceLineId, parentSourceLineId: line.parentSourceLineId, quantity: Number(quantities[line.sourceLineId]) }));
        additions.forEach(({ item, quantity, parentSourceLineId }) => changes.push({ sourceLineId: null, parentSourceLineId,
          itemTypeId: item.id, label: item.name, quantity: Number(quantity) }));
        if (!changes.length) throw new Error('Ändra minst en rad innan du sparar.');
        if (changes.some(change => change.quantity > 100000 || (change.sourceLineId === null && change.quantity < 1)))
          throw new Error('Ange ett giltigt antal mellan 0 och 100 000. Nya artiklar måste ha minst 1.');
        command = parseAdjustmentCommand({ bookingId, operationId: crypto.randomUUID(),
          expectedRevision: read.projection.revision, expectedSourceVersion: read.projection.sourceVersion, reason, changes });
        localStorage.setItem(storageKey, JSON.stringify(command)); // durable BEFORE dispatch
        setPending(command);
      }
      const recovery = pending ? await readWarehouseAdjustment(bookingId, command.operationId) : null;
      if (recovery?.projection.operationReceipt === null && (
          recovery.projection.sourceVersion !== command.expectedSourceVersion || recovery.projection.revision !== command.expectedRevision)) {
        localStorage.removeItem(storageKey); setPending(null); setRead(null);
        throw new Error('Den tidigare justeringen sparades inte och ordern har ändrats. Läs om ordern och gör en ny justering.');
      }
      const receipt = recovery?.projection.operationReceipt ?? await saveWarehouseAdjustment(command);
      if (receipt.operationId !== command.operationId) throw new Error('Kunde inte verifiera rätt lagerjustering.');
      setNotice('Lagerjusteringen är sparad. Uppdaterar packlistan…');
      await refreshPackingFromWms(packingId, bookingIds);
      const current = await readWarehouseAdjustment(bookingId);
      if (current.projection.revision < receipt.revision) throw new Error('Packlistans senaste version kunde inte verifieras.');
      localStorage.removeItem(storageKey); setPending(null);
      setRead(current); setQuantities(Object.fromEntries(current.projection.lines.map(line => [line.sourceLineId, String(line.quantity)])));
      setAdditions([]); setReason(''); setNotice('Lagerordern och packlistan är uppdaterade. Bokningens rader och priser är oförändrade.');
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
    finally { locked.current = false; setBusy(false); }
  };
  const searchProducts = async () => {
    const request = generation.current;
    setBusy(true); setError(null);
    try { const page = await fetchWmsInventoryItemTypes({ search, limit: 30 }); if (request === generation.current) setResults(page.items); }
    catch (e) { if (request === generation.current) setError((e as Error).message); }
    finally { if (request === generation.current) setBusy(false); }
  };
  const canEdit = Boolean(read?.eligibility.eligible && !read?.projection.conflict && !pending && !busy);
  return <>
    <Button variant="outline" onClick={() => { setOpen(true); void load(bookingId); }}>Justera lagerorder</Button>
    <Dialog open={open} onOpenChange={value => { if (!busy) { setOpen(value); if (!value) generation.current++; } }}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Justera lagerorder</DialogTitle><DialogDescription>
          Ändra materialet som ska packas för en fullt fakturerad bokning, även vid förskottsfakturering. Justeringen sparas med orsak och historik.
        </DialogDescription></DialogHeader>
        {bookingIds.length > 1 && <label className="text-sm">Bokning<select aria-label="Bokning för lagerjustering" disabled={busy || Boolean(pending)} value={bookingId}
          onChange={event => { setBookingId(event.target.value); void load(event.target.value); }} className="w-full rounded-md border p-2">
          {bookingIds.map((id, i) => <option key={id} value={id}>Bokning {i + 1}</option>)}
        </select></label>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {notice && <p role="status" className="text-sm">{notice}</p>}
        {!read && <Button disabled={busy} variant="outline" onClick={() => void load(bookingId)}>{busy ? 'Läser lagerorder…' : 'Försök läsa igen'}</Button>}
        {read && <>
          {!read.eligibility.eligible && <p className="text-sm">Den här bokningen är inte verifierat fullt fakturerad. Ändra ordern i Sales.</p>}
          {Boolean(read.projection.conflict) && <p role="alert" className="text-sm text-destructive">Lagerordern har en avvikelse som måste lösas innan den ändras.</p>}
          {pending && <p className="text-sm">En tidigare justering väntar på verifiering. Återförsök använder samma justering och skapar inte en ny.</p>}
          <div className="space-y-2">{read.projection.lines.map(line => <label key={line.sourceLineId} className="flex items-center gap-3 text-sm">
            <span className="flex-1">{line.label}{line.parentSourceLineId && <span className="block text-xs text-muted-foreground">Tillhör: {read.projection.lines.find(parent => parent.sourceLineId === line.parentSourceLineId)?.label ?? 'Paket'}</span>}</span><Input aria-label={`Antal ${line.label}`} type="number" min="0" step="1" className="w-24" disabled={!canEdit}
              value={quantities[line.sourceLineId] ?? ''} onChange={event => setQuantities(q => ({ ...q, [line.sourceLineId]: event.target.value }))} />
          </label>)}</div>
          <p className="text-xs text-muted-foreground">Sätt antal till 0 för att ta bort en rad. Lägg till ersättningsartikeln nedan för ett produktbyte.</p>
          {additions.map(({ item, quantity, parentSourceLineId }, i) => <label key={`${item.id}:${i}`} className="flex items-center gap-3 text-sm">
            <span className="flex-1">Ny: {item.name}</span><Input aria-label={`Antal ny ${item.name}`} type="number" min="1" step="1" className="w-24" disabled={!canEdit} value={quantity}
              onChange={event => setAdditions(values => values.map((value, index) => index === i ? { ...value, quantity: event.target.value } : value))} />
            <select aria-label={`Tillhör paket för ${item.name}`} disabled={!canEdit} value={parentSourceLineId ?? ''}
              className="max-w-48 rounded-md border p-2" onChange={event => setAdditions(values => values.map((value, index) => index === i ? { ...value, parentSourceLineId: event.target.value || null } : value))}>
              <option value="">Fristående artikel</option>
              {read.projection.lines.filter(line => line.packageId !== null && line.packageId !== undefined).map(line => <option key={line.sourceLineId} value={line.sourceLineId}>{line.label}</option>)}
            </select>
            <Button variant="ghost" disabled={!canEdit} onClick={() => setAdditions(values => values.filter((_, index) => i !== index))}>Ta bort</Button>
          </label>)}
          <div className="flex gap-2"><Input aria-label="Sök artikel" placeholder="Sök artikel eller artikelnummer" disabled={!canEdit} value={search} onChange={e => setSearch(e.target.value)} />
            <Button variant="outline" disabled={!canEdit || search.trim().length < 2} onClick={() => void searchProducts()}>Sök</Button></div>
          <div className="space-y-1">{results.map(item => <Button key={item.id} variant="ghost" className="w-full justify-start" disabled={!canEdit}
            onClick={() => { setAdditions(values => [...values, { item, quantity: '1', parentSourceLineId: null }]); setResults([]); }}>{item.name}{item.sku ? ` · ${item.sku}` : ''}</Button>)}</div>
          <label className="text-sm">Orsak<Textarea aria-label="Orsak till lagerjustering" maxLength={1000} disabled={!canEdit} value={reason} onChange={event => setReason(event.target.value)} /></label>
          <Button disabled={busy || (!pending && (!canEdit || !reason.trim()))} onClick={() => void save()}>{busy ? 'Verifierar…' : pending ? 'Återförsök och verifiera' : 'Spara lagerjustering'}</Button>
        </>}
      </DialogContent>
    </Dialog>
  </>;
}
