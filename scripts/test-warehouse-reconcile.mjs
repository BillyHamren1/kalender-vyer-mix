const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { buildWarehouseImportEvents } from '../supabase/functions/_shared/warehouseImportEvents.ts';
const root=new URL('../', import.meta.url).pathname;
const db=new PGlite();
const setup=readFileSync(root+'supabase/tests/warehouse-reconcile.setup.sql','utf8');
const migration=readFileSync(root+'supabase/migrations/20261209065910_warehouse_calendar_reconcile.sql','utf8');
await db.exec(setup); await db.exec(migration);
const org='11111111-1111-1111-1111-111111111111';
const other='22222222-2222-2222-2222-222222222222';

// Run the actual event builder against PostgreSQL, including tenant and ownership guards.
const lit=v=>v==null?'NULL':"'"+String(v).replaceAll("'","''")+"'";
async function q(sql,args=[]){return (await db.query(sql,args)).rows;}
let tests=0;
async function check(sql,message){const rows=await q(sql);assert.equal(rows[0].ok,true,message);tests++;}
async function booking(id,date,extra={}) {await q('insert into bookings(id,organization_id,status,rigdaydate,eventdate,rigdowndate) values ($1,$2,\'CONFIRMED\',$3,$3,$3) on conflict(id) do update set rigdaydate=excluded.rigdaydate,eventdate=excluded.eventdate,rigdowndate=excluded.rigdowndate',[id,org,date]);return {id,rigdaydate:date,eventdate:date,rigdowndate:date,...extra};}
async function sync(b,tenant=org){const es=buildWarehouseImportEvents(b,tenant);return q('select reconcile_warehouse_import_events($1,$2,$3::jsonb,$4::jsonb)',[tenant,b.id,JSON.stringify(b),JSON.stringify(es)]);}
let b=await booking('auto','2026-03-28');await sync(b);
await q("create temp table original_ids as select id,event_type from warehouse_calendar_events where booking_id='auto'");
b=await booking('auto','2026-03-30');await sync(b);await sync(b);
await check("select count(*)=6 as ok from warehouse_calendar_events where booking_id='auto'",'retry count');
await check("select count(*)=6 as ok from original_ids o join warehouse_calendar_events e using(id,event_type)",'stable IDs');
await check("select start_time='2026-03-30T05:00:00Z'::timestamptz as ok from warehouse_calendar_events where booking_id='auto' and event_type='delivery'",'DST applied');
for(const kind of ['manual','viewed','approved','legacy','assigned','packed','different_time']) {
 let x=await booking(kind,'2026-07-01');await sync(x);
 if(kind==='manual')await q("update warehouse_calendar_events set manually_adjusted=true where booking_id=$1",[kind]);
 if(kind==='viewed')await q("update warehouse_calendar_events set viewed=true where booking_id=$1",[kind]);
 if(kind==='approved')await q("update warehouse_calendar_events set warehouse_project_task_id=gen_random_uuid() where booking_id=$1",[kind]);
 if(kind==='legacy')await q("delete from warehouse_import_checkpoints where booking_id=$1",[kind]);
 if(kind==='different_time')await q("update warehouse_calendar_events set start_time=start_time+interval '1 hour' where booking_id=$1",[kind]);
 if(kind==='assigned')await q("insert into warehouse_assignments select organization_id,id,booking_id from warehouse_calendar_events where booking_id=$1",[kind]);
 if(kind==='packed') {await q("insert into packing_projects(organization_id,booking_id) values($1,$2)",[org,kind]);await q("insert into packing_list_items(organization_id,packing_id,quantity_packed) select organization_id,id,1 from packing_projects where booking_id=$1",[kind]);}
 await q('create temp table before_'+kind+' as select id,start_time,end_time from warehouse_calendar_events where booking_id=$1',[kind]);
 x=await booking(kind,'2026-07-03');await sync(x);await sync(x);
 await check(`select count(*)=6 as ok from before_${kind} a join warehouse_calendar_events e using(id,start_time,end_time) where e.has_source_changes`,kind+' protected and flagged');
}
let m=await booking('multi','2026-12-17');await sync(m);
m={...m,allRigdownDates:['2026-12-17','2026-12-18']};await sync(m);await sync(m);
await check("select count(*)=9 as ok from warehouse_calendar_events where booking_id='multi'",'one to multiple return days');
m=await booking('multi','2026-12-19');await sync(m);await sync(m);
await check("select count(*)=6 as ok from warehouse_calendar_events where booking_id='multi'",'multiple to single return day');
await check("select count(*)=3 as ok from warehouse_calendar_events where booking_id='multi' and source_rigdown_date='2026-12-19' and event_type in ('return','inventory','unpacking')",'canonical return identities');
await q("update bookings set rigdaydate=null,eventdate=null,rigdowndate=null where id='auto'");await sync({id:'auto'});
await check("select count(*)=0 as ok from warehouse_calendar_events where booking_id='auto'",'removed phases');
await check("select not has_function_privilege('authenticated','public.reconcile_warehouse_import_events(uuid,text,jsonb,jsonb)','EXECUTE') as ok",'client cannot invoke');
// Use explicit exception assertions so these are replayable by psql too.
for (const [label,tenant,payload] of [['wrong tenant',other,m],['stale dates',org,{...m,rigdaydate:'2020-01-01'}]]) {
 const sql=`DO $$ BEGIN BEGIN PERFORM reconcile_warehouse_import_events(${lit(tenant)},'multi',${lit(JSON.stringify(payload))}::jsonb,${lit(JSON.stringify(buildWarehouseImportEvents(payload,tenant)))}::jsonb); RAISE EXCEPTION 'expected failure missing'; EXCEPTION WHEN OTHERS THEN IF SQLERRM='expected failure missing' THEN RAISE; END IF; END; END $$`;
 await q(sql);tests++;
}
await q("update bookings set status='CANCELLED' where id='multi'"); await sync({...m,rigdaydate:'2020-01-01'});
await check("select count(*)=6 as ok from warehouse_calendar_events where booking_id='multi'",'cancellation retains history');
console.log(`${tests} PostgreSQL assertions passed`);
await db.close();
