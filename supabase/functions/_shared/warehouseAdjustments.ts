export const ADJUSTMENT_SCHEMA = 'warehouse-adjustments.v1' as const;
export interface AdjustmentLine {
  sourceLineId: string; parentSourceLineId: string | null; itemTypeId: string | null;
  packageId: string | null; label: string; quantity: number;
}
export interface AdjustmentChange {
  sourceLineId: string | null; parentSourceLineId: string | null; quantity: number;
  itemTypeId?: string; label?: string;
}
export interface AdjustmentProjection {
  schema: typeof ADJUSTMENT_SCHEMA; organizationId: string; bookingId: string; reservationId: string;
  revision: number; sourceVersion: string; lines: AdjustmentLine[];
  history: Array<{ operationId: string; revision: number; createdAt: string;
    actor: { userId: string; label: string }; reason: string;
    changes: Array<{ sourceLineId: string; before: AdjustmentLine | null; after: AdjustmentLine | null }> }>;
  conflict: unknown | null;
  operationReceipt?: { ok: true; operationId: string; bookingId: string; reservationId: string; revision: number } | null;
}
export interface AdjustmentEligibility {
  eligible: boolean; basis: 'final_invoice' | 'fully_invoiced_advance' | null; sourceVersion: string; verifiedAt: string;
  authority: { schema: 'sales-warehouse-eligibility.v1'; organizationId: string; bookingId: string;
    sourceVersion: string; evidenceHash: string; invoiceIds: string[] };
}
export interface AdjustmentRead { projection: AdjustmentProjection; eligibility: AdjustmentEligibility }
export interface AdjustmentCommand {
  bookingId: string; operationId: string; expectedRevision: number; expectedSourceVersion: string;
  reason: string; changes: AdjustmentChange[];
}
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const dateString = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
const obj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
export function parseAdjustmentCommand(value: unknown): AdjustmentCommand {
  if (!obj(value) || !uuid(value.bookingId) || !uuid(value.operationId) ||
      !integer(value.expectedRevision) || value.expectedRevision < 0 ||
      typeof value.expectedSourceVersion !== 'string' || !dateString(value.expectedSourceVersion) ||
      typeof value.reason !== 'string' || !value.reason.trim() || value.reason.length > 1000 ||
      !Array.isArray(value.changes) || !value.changes.length || value.changes.length > 100)
    throw new Error('invalid_request');
  const seen = new Set<string>();
  const changes = value.changes.map((change: unknown) => {
    if (!obj(change) || Object.keys(change).some(k => !['sourceLineId', 'parentSourceLineId', 'quantity', 'itemTypeId', 'label'].includes(k)) ||
        (change.sourceLineId !== null && (typeof change.sourceLineId !== 'string' || !change.sourceLineId || change.sourceLineId.length > 200)) ||
        (change.parentSourceLineId !== null && (typeof change.parentSourceLineId !== 'string' || change.parentSourceLineId.length > 200)) ||
        !integer(change.quantity) || change.quantity < 0 || change.quantity > 100000 ||
        (change.itemTypeId !== undefined && !uuid(change.itemTypeId)) ||
        (change.sourceLineId === null && (!uuid(change.itemTypeId) || change.quantity === 0)) ||
        (change.label !== undefined && (typeof change.label !== 'string' || change.label.length > 300)))
      throw new Error('invalid_request');
    const valid = change as unknown as AdjustmentChange;
    if (valid.sourceLineId && seen.has(valid.sourceLineId)) throw new Error('duplicate_line');
    if (valid.sourceLineId) seen.add(valid.sourceLineId);
    return { sourceLineId: valid.sourceLineId, parentSourceLineId: valid.parentSourceLineId, quantity: valid.quantity,
      ...(valid.itemTypeId ? { itemTypeId: valid.itemTypeId } : {}), ...(valid.label ? { label: valid.label } : {}) };
  });
  return { bookingId: value.bookingId, operationId: value.operationId, expectedRevision: value.expectedRevision,
    expectedSourceVersion: value.expectedSourceVersion, reason: value.reason.trim(), changes };
}

export function assertAdjustmentSource(payload: unknown, bookingId: string, organizationId: string) {
  if (!obj(payload) || payload.found !== true || payload.booking_id !== bookingId || payload.organization_id !== organizationId ||
      !obj(payload.booking) || payload.booking.id !== bookingId || !uuid(payload.booking.inventory_reservation_id))
    throw new Error('booking_source_unavailable');
  const eligibility = payload.booking.warehouse_adjustment_eligibility;
  if (!obj(eligibility) || eligibility.error !== undefined || typeof eligibility.eligible !== 'boolean' ||
      eligibility.sourceVersion !== payload.source_updated_at || !dateString(eligibility.sourceVersion) ||
      !dateString(eligibility.verifiedAt) ||
      (eligibility.eligible ? !['final_invoice', 'fully_invoiced_advance'].includes(String(eligibility.basis)) : eligibility.basis !== null))
    throw new Error('eligibility_unavailable');
  const authority = eligibility.authority;
  if (!obj(authority) || authority.schema !== 'sales-warehouse-eligibility.v1' || authority.organizationId !== organizationId ||
      authority.bookingId !== bookingId || authority.sourceVersion !== eligibility.sourceVersion ||
      typeof authority.evidenceHash !== 'string' || !/^[a-f0-9]{32}$/.test(authority.evidenceHash) ||
      !Array.isArray(authority.invoiceIds) || authority.invoiceIds.length > 10000 || !authority.invoiceIds.every(uuid) ||
      (eligibility.basis === 'fully_invoiced_advance' && authority.invoiceIds.length === 0))
    throw new Error('eligibility_unavailable');
  return { reservationId: payload.booking.inventory_reservation_id as string, eligibility: eligibility as unknown as AdjustmentEligibility };
}

export function assertAdjustmentProjection(value: unknown, scope: { bookingId: string; organizationId: string; reservationId: string }): AdjustmentProjection {
  if (!obj(value) || value.schema !== ADJUSTMENT_SCHEMA || value.bookingId !== scope.bookingId ||
      value.organizationId !== scope.organizationId || value.reservationId !== scope.reservationId ||
      !integer(value.revision) || value.revision < 0 ||
      !dateString(value.sourceVersion) || !Array.isArray(value.lines) || value.lines.length > 5000 ||
      !Array.isArray(value.history)) throw new Error('invalid_projection');
  for (const line of value.lines) {
    if (!obj(line) || typeof line.sourceLineId !== 'string' || !line.sourceLineId || typeof line.label !== 'string' ||
        !integer(line.quantity) || line.quantity < 0) throw new Error('invalid_projection');
  }
  if (value.operationReceipt != null) {
    const receipt = value.operationReceipt;
    if (!obj(receipt) || receipt.ok !== true || !uuid(receipt.operationId) || receipt.bookingId !== scope.bookingId ||
        receipt.reservationId !== scope.reservationId || !integer(receipt.revision) || receipt.revision < 1)
      throw new Error('invalid_projection');
  }
  return value as unknown as AdjustmentProjection;
}
