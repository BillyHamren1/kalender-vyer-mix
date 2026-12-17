/** Read-only, exact WMS evidence for Planning. Never infer zero from absent data. */
type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_wms_projection');
  return value as RecordValue;
};
const id = (value: unknown): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error('invalid_wms_identity');
  return value;
};
const quantity = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('invalid_wms_quantity');
  return value;
};

export interface PackedLine {
  wmsLineId: string;
  packed: number;
  required: number;
}

export function parsePackedProjection(body: unknown, bookingId: string) {
  const envelope = record(body);
  const projection = record(envelope.projection ?? envelope);
  if (id(projection.bookingId) !== bookingId) throw new Error('wms_booking_mismatch');
  const reservationId = id(projection.reservationId);
  // WMS revision is an opaque content fingerprint, NOT a monotone counter.
  const revision = quantity(projection.revision);
  if (!Array.isArray(projection.lines) || projection.lines.length > 2000) throw new Error('invalid_wms_lines');
  const raw = projection.lines.map(record);
  const ids = new Set<string>();
  const groups = new Set<string>();
  for (const row of raw) {
    const lineId = id(row.reservationLineId);
    if (ids.has(lineId)) throw new Error('duplicate_wms_line');
    ids.add(lineId);
    if (row.kind === 'group') groups.add(lineId);
    else if (row.kind !== 'line') throw new Error('invalid_wms_line_kind');
  }
  const lines = new Map<string, PackedLine>();
  for (const row of raw) {
    if (row.kind === 'group') continue;
    const lineId = id(row.reservationLineId);
    const parent = row.parentLineId == null ? null : id(row.parentLineId);
    const accessory = row.relationshipKind === 'accessory' || row.isAccessory === true;
    // Match Planning's existing flattenWmsPackingLines identity (not SKU/name matching).
    const wmsLineId = parent && groups.has(parent) && !accessory
      ? parent + '::' + id(row.itemTypeId ?? row.sku ?? lineId)
      : lineId;
    if (lines.has(wmsLineId)) throw new Error('duplicate_wms_physical_identity');
    lines.set(wmsLineId, { wmsLineId, packed: quantity(row.packedQuantity), required: quantity(row.requiredQuantity) });
  }
  return { bookingId, reservationId, revision, lines };
}

interface LocalPackRow {
  id: string;
  wms_line_id?: string | null;
  source_booking_id?: string | null;
  excluded?: boolean | null;
  is_packable?: boolean | null;
}

export interface PackedRowReceipt extends PackedLine {
  id: string;
}

export function matchPackedRows(rows: LocalPackRow[], projections: ReturnType<typeof parsePackedProjection>[]): PackedRowReceipt[] {
  const seen = new Set<string>();
  return rows.flatMap(row => {
    if (row.excluded === true || !row.wms_line_id || row.is_packable === false) return [];
    const scope = projections.filter(p => row.source_booking_id ? p.bookingId === row.source_booking_id : projections.length === 1);
    const matches = scope.flatMap(p => {
      const match = p.lines.get(row.wms_line_id!);
      return match ? [{ line: match, key: p.bookingId + '::' + match.wmsLineId }] : [];
    });
    if (matches.length !== 1 || seen.has(matches[0].key)) throw new Error('wms_local_identity_mismatch');
    seen.add(matches[0].key);
    return [{ id: row.id, ...matches[0].line }];
  });
}

export function overlayPackedRows<T extends LocalPackRow & { quantity_packed: number | null; quantity_to_pack: number }>(
  rows: T[], receipts: unknown,
): T[] {
  if (!Array.isArray(receipts)) throw new Error('invalid_wms_receipts');
  const byId = new Map<string, PackedRowReceipt>();
  for (const value of receipts) {
    const row = record(value);
    const rowId = id(row.id);
    if (byId.has(rowId)) throw new Error('duplicate_wms_receipt');
    byId.set(rowId, { id: rowId, wmsLineId: id(row.wmsLineId), packed: quantity(row.packed), required: quantity(row.required) });
  }
  return rows.map(row => {
    if (row.excluded === true || !row.wms_line_id || row.is_packable === false) return row;
    const receipt = byId.get(row.id);
    if (!receipt || receipt.wmsLineId !== row.wms_line_id) throw new Error('wms_local_identity_mismatch');
    return { ...row, quantity_packed: receipt.packed, quantity_to_pack: receipt.required };
  });
}
