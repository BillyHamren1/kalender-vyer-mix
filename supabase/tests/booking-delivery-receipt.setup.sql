-- Earlier app tables referenced by the queue and revision migrations.
-- The assertions exercise the real queue, receipt and source-state migrations.
CREATE TABLE public.sync_state (
  id uuid PRIMARY KEY,
  organization_id uuid,
  sync_type text,
  last_sync_status text,
  last_sync_timestamp timestamptz,
  updated_at timestamptz
);

CREATE TABLE public.calendar_events (id uuid PRIMARY KEY);

CREATE TABLE public.bookings (
  id text PRIMARY KEY,
  organization_id uuid,
  last_applied_source_revision jsonb
);
