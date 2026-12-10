import { describe, expect, it, vi } from 'vitest';
import { authorizeWmsCatalogAction } from '../../supabase/functions/_shared/wmsCatalogAccess';
const organizationId='org';
function readers(role: string, roleOrganization = organizationId) {
  return { planning: vi.fn(async () => ({ ok: true as const, organizationId })),
    writer: vi.fn(async () => ({ organizationId, roles: [{ role, organization_id: roleOrganization }] })) };
}
describe('warehouse catalog action authority', () => {
  it('lets canonical Planning-authorized projekt users list without granting packability writes', async () => {
    const r=readers('projekt');
    expect(await authorizeWmsCatalogAction('list',r)).toEqual({ok:true,organizationId});
    expect(r.planning).toHaveBeenCalledOnce();expect(r.writer).not.toHaveBeenCalled();
    expect(await authorizeWmsCatalogAction('update_packability',r)).toMatchObject({ok:false,status:403});
    expect(await authorizeWmsCatalogAction('bulk_update_packability',r)).toMatchObject({ok:false,status:403});
  });
  it('requires canonical Planning access for reads, not a caller organization',async()=>{
    const r=readers('projekt');
    const planning=vi.fn(async()=>({ok:false as const,status:403 as const,error:'planning_access_required',message:'Denied'}));
    expect(await authorizeWmsCatalogAction('list',{...r,planning})).toMatchObject({ok:false,status:403});
    expect(r.writer).not.toHaveBeenCalled();
  });
  it('rejects warehouse roles from another organization',async()=>{
    const r=readers('admin','foreign');
    expect(await authorizeWmsCatalogAction('update_packability',r)).toMatchObject({ok:false,status:403});
  });
  it.each(['admin','lager'])('preserves %s writes in the verified organization',async role=>{
    const r=readers(role);
    expect(await authorizeWmsCatalogAction('update_packability',r)).toEqual({ok:true,organizationId});
    expect(r.planning).not.toHaveBeenCalled();
  });
});
