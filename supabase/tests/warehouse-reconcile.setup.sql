CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE TABLE public.bookings (id text PRIMARY KEY,organization_id uuid,status text,rigdaydate date,eventdate date,rigdowndate date);
CREATE TABLE public.warehouse_calendar_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,booking_id text,booking_number text,title text,event_type text,
 start_time timestamptz,end_time timestamptz,resource_id text,delivery_address text,
 source_rig_date date,source_event_date date,source_rigdown_date date,
 manually_adjusted boolean,has_source_changes boolean,viewed boolean,change_details text,
 warehouse_project_task_id uuid,warehouse_project_id uuid,project_task_id uuid,linked_internal_project_id uuid,
 UNIQUE(organization_id,booking_id,event_type)
);
CREATE TABLE public.warehouse_assignments (organization_id uuid,warehouse_event_id uuid,booking_id text);
CREATE TABLE public.packing_projects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,booking_id text,
 status text DEFAULT 'planning',signed_at timestamptz,control_started_at timestamptz);
CREATE TABLE public.packing_list_items (organization_id uuid,packing_id uuid,quantity_packed integer,quantity_returned integer,
 packed_at timestamptz,verified_at timestamptz);
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
