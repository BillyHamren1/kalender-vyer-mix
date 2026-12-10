import type { PlanningAccessResult } from './planningAccess.ts';
interface CatalogAccessReaders {
  planning: () => Promise<PlanningAccessResult>;
  writer: () => Promise<{ organizationId: string | null; roles: unknown }>;
}
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** Catalog reads follow Planning authority; packability writes retain warehouse roles. */
export async function authorizeWmsCatalogAction(action: unknown, readers: CatalogAccessReaders): Promise<PlanningAccessResult> {
  if (action === 'list') return readers.planning();
  const { organizationId, roles } = await readers.writer();
  const allowed = organizationId && Array.isArray(roles) && roles.some(row => record(row) &&
    row.organization_id === organizationId && (row.role === 'admin' || row.role === 'lager'));
  return allowed ? { ok: true, organizationId } :
    { ok: false, status: 403, error: 'forbidden', message: 'Lagerbehörighet krävs för att ändra packbarhet.' };
}
