-- Run against an isolated database with the Operations migrations applied.
BEGIN;

DO $test$
DECLARE
  org uuid := gen_random_uuid();
  other_org uuid := gen_random_uuid();
  booking text := 'E2E-RECEIPT-' || gen_random_uuid()::text;
  first_revision timestamptz := '2026-12-01T10:00:00.123456Z';
  date_revision timestamptz := first_revision + interval '1 minute';
  newer_revision timestamptz := date_revision + interval '1 microsecond';
  token uuid := gen_random_uuid();
  first_job uuid;
  date_job uuid;
  newer_job uuid;
  replay record;
BEGIN
  SELECT job_id INTO first_job FROM public.enqueue_booking_sync_job_scoped(
    booking, org::text, 'booking.confirmed', 100, 'full', 'confirmed', first_revision
  );
  ASSERT public.get_booking_delivery_status(org, booking, 'confirmed', first_job, first_revision)
    IS NOT DISTINCT FROM 'pending', 'Durable acceptance is pending before Operations applies the booking';
  ASSERT public.get_booking_delivery_status(other_org, booking, 'confirmed', first_job, first_revision)
    IS NULL, 'A different tenant cannot look up the receipt';
  ASSERT public.get_booking_delivery_status(org, booking, 'date', first_job, first_revision)
    IS NULL, 'A different event cannot use a valid job ID';

  INSERT INTO public.booking_source_state (organization_id, booking_id, applied_source_updated_at)
  VALUES (org, booking, first_revision);
  UPDATE public.booking_sync_jobs SET status = 'processing', worker_token = token WHERE id = first_job;
  ASSERT public.get_booking_delivery_status(org, booking, 'confirmed', first_job, first_revision)
    IS NOT DISTINCT FROM 'pending', 'A saved revision cannot confirm an unfinished worker';
  ASSERT public.complete_sync_job(first_job, token), 'Worker completes the new booking';
  ASSERT public.get_booking_delivery_status(org, booking, 'confirmed', first_job, first_revision)
    IS NOT DISTINCT FROM 'applied', 'Applied new booking is confirmed';

  SELECT * INTO replay FROM public.enqueue_booking_sync_job_scoped(
    booking, org::text, 'booking.confirmed', 100, 'full', 'confirmed', first_revision
  );
  ASSERT replay.job_id = first_job AND replay.receipt = 'full_replay' AND replay.job_status = 'completed',
    'Lost HTTP response after completion reuses the original job';
  ASSERT (SELECT count(*) FROM public.booking_sync_jobs j WHERE j.organization_id = org::text AND j.booking_id = booking)
    = 1, 'Replaying a completed delivery cannot create another job';

  SELECT job_id INTO date_job FROM public.enqueue_booking_sync_job_scoped(
    booking, org::text, 'booking.updated', 100, 'full', 'date', date_revision
  );
  UPDATE public.booking_sync_jobs
  SET status = 'processing', worker_token = token, attempts = attempts + 1
  WHERE id = date_job;
  UPDATE public.booking_sync_jobs SET status = 'retryable' WHERE id = date_job;
  SELECT * INTO replay FROM public.enqueue_booking_sync_job_scoped(
    booking, org::text, 'booking.updated', 100, 'full', 'date', date_revision
  );
  ASSERT replay.job_id = date_job AND replay.job_status = 'retryable',
    'Retry of the same accepted date change leaves Operations retry state intact';
  ASSERT public.get_booking_delivery_status(org, booking, 'date', date_job, date_revision)
    IS NOT DISTINCT FROM 'pending', 'Prior booking revision cannot confirm a date change';

  SELECT job_id INTO newer_job FROM public.enqueue_booking_sync_job_scoped(
    booking, org::text, 'booking.updated', 100, 'full', 'newer-date', newer_revision
  );
  ASSERT newer_job <> date_job, 'A new date revision may supersede retryable work';
  ASSERT public.get_booking_delivery_status(org, booking, 'date', date_job, date_revision)
    IS NOT DISTINCT FROM 'pending', 'Superseded work stays pending until the newer revision is applied';
  ASSERT public.get_booking_delivery_status(org, booking, 'newer-date', newer_job, date_revision)
    IS NULL, 'Receipt rejects a revision mismatch even by one microsecond';
  UPDATE public.booking_sync_jobs SET status = 'processing', worker_token = token WHERE id = newer_job;
  UPDATE public.booking_source_state
  SET applied_source_updated_at = newer_revision, products_pending_at = now(), calendar_baseline = '{}'
  WHERE organization_id = org AND booking_id = booking;
  ASSERT public.complete_sync_job(newer_job, token), 'Worker completes the replacement job';
  ASSERT public.get_booking_delivery_status(org, booking, 'newer-date', newer_job, newer_revision)
    IS NOT DISTINCT FROM 'pending', 'Unreconciled calendar cannot be confirmed';
  UPDATE public.booking_source_state SET calendar_baseline = NULL
  WHERE organization_id = org AND booking_id = booking;
  ASSERT public.get_booking_delivery_status(org, booking, 'newer-date', newer_job, newer_revision)
    IS NOT DISTINCT FROM 'pending', 'Pending products cannot be confirmed as full delivery';
  UPDATE public.booking_source_state SET products_pending_at = NULL
  WHERE organization_id = org AND booking_id = booking;
  ASSERT public.get_booking_delivery_status(org, booking, 'newer-date', newer_job, newer_revision)
    IS NOT DISTINCT FROM 'applied', 'Latest date revision is confirmed when fully applied';
  ASSERT public.get_booking_delivery_status(org, booking, 'date', date_job, date_revision)
    IS NOT DISTINCT FROM 'applied', 'The applied newer snapshot satisfies the superseded receipt';

  SELECT job_id INTO date_job FROM public.enqueue_booking_sync_job_scoped(
    booking, org::text, 'booking.updated', 100, 'full', 'coalesced-a', newer_revision + interval '1 minute'
  );
  SELECT job_id INTO newer_job FROM public.enqueue_booking_sync_job_scoped(
    booking, org::text, 'booking.updated', 100, 'full', 'coalesced-b', newer_revision + interval '2 minutes'
  );
  ASSERT date_job = newer_job, 'Two incoming revisions can share one physical job';
  UPDATE public.booking_sync_jobs SET status = 'failed' WHERE id = newer_job;
  ASSERT public.get_booking_delivery_status(org, booking, 'coalesced-b', newer_job, newer_revision + interval '2 minutes')
    IS NOT DISTINCT FROM 'failed', 'A terminal Operations job is reported as failed';
  DELETE FROM public.booking_sync_jobs WHERE id = newer_job;
  SELECT * INTO replay FROM public.enqueue_booking_sync_job_scoped(
    booking, org::text, 'booking.updated', 100, 'full', 'coalesced-b', newer_revision + interval '2 minutes'
  );
  ASSERT replay.job_id = newer_job AND replay.job_status = 'failed' AND replay.receipt = 'full_replay',
    'A surviving receipt blocks duplicate processing even if its job was purged';
  ASSERT NOT EXISTS (SELECT 1 FROM public.booking_sync_jobs j WHERE j.organization_id = org::text
    AND j.booking_id = booking AND j.status IN ('pending', 'processing', 'retryable')),
    'Replaying a purged job does not enqueue a replacement job';

  BEGIN
    PERFORM public.enqueue_booking_sync_job_scoped(
      booking, org::text, 'booking.confirmed', 100, 'full', 'confirmed', newer_revision
    );
    RAISE EXCEPTION 'Reusing an event ID with a different revision must fail';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  ASSERT NOT has_function_privilege('authenticated',
    'public.get_booking_delivery_status(uuid,text,text,uuid,timestamptz)', 'EXECUTE'),
    'Status RPC is not available to authenticated clients';
END
$test$;

ROLLBACK;
