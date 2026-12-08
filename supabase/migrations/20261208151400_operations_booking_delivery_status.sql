-- A retry of the same full delivery must return the original Operations job,
-- even after the job has left the active queue.
CREATE OR REPLACE FUNCTION public.enqueue_booking_sync_job_scoped(
  p_booking_id text, p_organization_id text, p_event_type text, p_priority integer,
  p_scope text, p_event_id text, p_source_updated_at timestamptz, p_wms_code text DEFAULT NULL
) RETURNS TABLE(job_id uuid, job_status text, job_event_type text, job_priority smallint, coalesced boolean, receipt text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_job record;
  v_existing record;
  v_receipt text := 'none';
  v_rows integer;
BEGIN
  IF p_scope NOT IN ('partial','full','neutral') THEN RAISE EXCEPTION 'invalid scope %', p_scope; END IF;
  IF p_scope <> 'neutral' AND (nullif(btrim(coalesce(p_event_id,'')),'') IS NULL OR p_source_updated_at IS NULL) THEN
    RAISE EXCEPTION 'scoped delivery requires event_id and source_updated_at';
  END IF;

  IF p_scope = 'full' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      p_organization_id::uuid::text || chr(31) || p_booking_id || chr(31) || p_event_id, 18417
    ));
    SELECT r.job_id, r.source_updated_at, j.status, j.event_type, j.priority
      INTO v_existing
    FROM public.booking_delivery_scope_receipts r
    LEFT JOIN public.booking_sync_jobs j ON j.id = r.job_id
      AND j.organization_id = r.organization_id::text AND j.booking_id = r.booking_id
    WHERE r.organization_id = p_organization_id::uuid AND r.booking_id = p_booking_id
      AND r.event_id = p_event_id AND r.scope = 'full';

    IF FOUND THEN
      IF v_existing.source_updated_at IS DISTINCT FROM p_source_updated_at THEN
        RAISE EXCEPTION 'full delivery event cannot change revision' USING ERRCODE = '22023';
      END IF;
      RETURN QUERY SELECT v_existing.job_id, coalesce(v_existing.status, 'failed'),
        coalesce(v_existing.event_type, p_event_type), coalesce(v_existing.priority, 0::smallint),
        true, 'full_replay'::text;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO v_job FROM public.enqueue_booking_sync_job(p_booking_id, p_organization_id, p_event_type, p_priority);
  IF p_scope <> 'neutral' THEN
    INSERT INTO public.booking_delivery_scope_receipts
      (organization_id, booking_id, event_id, source_updated_at, scope, wms_code, job_id)
    VALUES (p_organization_id::uuid, p_booking_id, p_event_id, p_source_updated_at, p_scope, p_wms_code, v_job.job_id)
    ON CONFLICT (organization_id, booking_id, event_id, scope) DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_receipt := CASE WHEN v_rows > 0 THEN p_scope || '_recorded' ELSE p_scope || '_replay' END;
  END IF;
  RETURN QUERY SELECT v_job.job_id, v_job.job_status, v_job.job_event_type, v_job.job_priority, v_job.coalesced, v_receipt;
END $$;

-- A receipt authenticates the exact request. A completed worker and the
-- applied source state together establish that the revision reached Planning.
CREATE FUNCTION public.get_booking_delivery_status(
  p_organization_id uuid, p_booking_id text, p_event_id text, p_job_id uuid,
  p_source_updated_at timestamptz
) RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT CASE
    WHEN s.applied_source_updated_at >= r.source_updated_at
      AND s.calendar_baseline IS NULL
      AND s.products_pending_at IS NULL
      AND (
        j.status = 'completed'
        OR EXISTS (
          SELECT 1
          FROM public.booking_delivery_scope_receipts newer
          JOIN public.booking_sync_jobs newer_job ON newer_job.id = newer.job_id
            AND newer_job.organization_id = newer.organization_id::text
            AND newer_job.booking_id = newer.booking_id
          WHERE newer.organization_id = r.organization_id AND newer.booking_id = r.booking_id
            AND newer.scope = 'full' AND newer.source_updated_at >= r.source_updated_at
            AND newer.source_updated_at <= s.applied_source_updated_at
            AND newer_job.status = 'completed'
        )
      ) THEN 'applied'
    WHEN j.status = 'failed' AND j.error_message = 'superseded_by_newer_booking_snapshot'
      AND EXISTS (
        SELECT 1
        FROM public.booking_delivery_scope_receipts newer
        JOIN public.booking_sync_jobs newer_job ON newer_job.id = newer.job_id
          AND newer_job.organization_id = newer.organization_id::text
          AND newer_job.booking_id = newer.booking_id
        WHERE newer.organization_id = r.organization_id AND newer.booking_id = r.booking_id
          AND newer.scope = 'full' AND newer.source_updated_at >= r.source_updated_at
          AND newer_job.status IN ('pending', 'processing', 'retryable')
      ) THEN 'pending'
    WHEN j.status = 'failed' OR j.id IS NULL THEN 'failed'
    ELSE 'pending'
  END
  FROM public.booking_delivery_scope_receipts r
  LEFT JOIN public.booking_sync_jobs j ON j.id = r.job_id
    AND j.organization_id = r.organization_id::text AND j.booking_id = r.booking_id
  LEFT JOIN public.booking_source_state s ON s.organization_id = r.organization_id AND s.booking_id = r.booking_id
  WHERE r.organization_id = p_organization_id AND r.booking_id = p_booking_id
    AND r.event_id = p_event_id AND r.job_id = p_job_id AND r.scope = 'full'
    AND r.source_updated_at = p_source_updated_at
$$;

REVOKE ALL ON FUNCTION public.get_booking_delivery_status(uuid,text,text,uuid,timestamptz) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_booking_delivery_status(uuid,text,text,uuid,timestamptz) TO service_role;
