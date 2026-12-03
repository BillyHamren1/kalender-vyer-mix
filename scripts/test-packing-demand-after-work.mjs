import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const db = new PGlite();
await db.exec(`
CREATE ROLE anon; CREATE ROLE authenticated;
CREATE SCHEMA auth;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT current_setting('request.jwt.claim.role',true) $$;
CREATE TABLE packing_projects (id text,organization_id text,needs_packing_review boolean DEFAULT false,needs_packing_review_reason text,updated_at timestamptz);
CREATE TABLE packing_list_items (id text,organization_id text,packing_id text,quantity_to_pack numeric,quantity_packed numeric,quantity_returned numeric,packed_at timestamptz,returned_at timestamptz,verified_at timestamptz,wms_line_id text,wms_item_type_id text,source_booking_id text,booking_product_id text,retired_from_booking_at timestamptz);
CREATE TABLE packing_list_item_allocations (packing_list_item_id text,organization_id text);
INSERT INTO packing_projects(id,organization_id) VALUES ('p','a'),('p','b');
INSERT INTO packing_list_items(id,organization_id,packing_id,quantity_to_pack,quantity_packed,quantity_returned,wms_line_id,wms_item_type_id,source_booking_id,booking_product_id) VALUES ('i','a','p',10,5,0,'line','item','booking','product');
`);
await db.exec(readFileSync('supabase/migrations/20261203112951_packing_demand_after_work.sql','utf8'));
await db.exec('CREATE TRIGGER guard_progressed_packing_target BEFORE UPDATE ON packing_list_items FOR EACH ROW EXECUTE FUNCTION guard_progressed_packing_target()');
const row = async () => (await db.query("SELECT * FROM packing_list_items WHERE id='i'")).rows[0];
await db.exec("SET request.jwt.claim.role='authenticated'");
await assert.rejects(db.exec("UPDATE packing_list_items SET quantity_to_pack=2 WHERE id='i'"),/packing_target_change_requires_review/);
await db.exec("SET request.jwt.claim.role='service_role'");
await db.exec("UPDATE packing_list_items SET quantity_to_pack=2 WHERE id='i'");
assert.equal(Number((await row()).quantity_to_pack),2);
assert.equal(Number((await row()).quantity_packed),5);
assert.equal((await db.query("SELECT needs_packing_review FROM packing_projects WHERE organization_id='a'")).rows[0].needs_packing_review,true);
assert.equal((await db.query("SELECT needs_packing_review FROM packing_projects WHERE organization_id='b'")).rows[0].needs_packing_review,false);
for (const column of ['packing_id','organization_id','wms_line_id','wms_item_type_id','source_booking_id','booking_product_id']) {
  await assert.rejects(db.exec(`UPDATE packing_list_items SET ${column}='other' WHERE id='i'`),/packing_target_change_requires_review/);
}
await db.exec("UPDATE packing_list_items SET quantity_to_pack=0 WHERE id='i'");
assert.equal(Number((await row()).quantity_packed),5);
await db.exec("UPDATE packing_list_items SET quantity_to_pack=7 WHERE id='i'");
assert.equal(Number((await row()).quantity_to_pack),7);
await db.exec("UPDATE packing_list_items SET booking_product_id=NULL,retired_from_booking_at=now() WHERE id='i'");
await assert.rejects(db.exec("UPDATE packing_list_items SET quantity_packed=6 WHERE id='i'"),/retired_booking_row_cannot_be_packed/);
await db.exec("UPDATE packing_list_items SET quantity_packed=0,quantity_returned=5 WHERE id='i'");
await assert.rejects(db.exec("UPDATE packing_list_items SET wms_item_type_id='other' WHERE id='i'"),/packing_target_change_requires_review/);
await db.close();
console.log('PASS: service-only demand increase/reduction/removal, physical identity/history, tenant-scoped review, retirement and returns');
