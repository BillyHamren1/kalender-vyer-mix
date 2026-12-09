-- Only imports created by this reconciler carry proof of schedule ownership.
-- Legacy false flags are not proof: leave their plan intact and surface a notice.
CREATE TABLE public.warehouse_import_checkpoints (
  event_id uuid PRIMARY KEY REFERENCES public.warehouse_calendar_events(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL,
  booking_id text NOT NULL,
  start_time timestamptz NOT NULL,
  end_time timestamptz NOT NULL,
  resource_id text
);
CREATE INDEX warehouse_import_checkpoints_booking_idx ON public.warehouse_import_checkpoints(organization_id,booking_id);
ALTER TABLE public.warehouse_import_checkpoints ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.warehouse_import_checkpoints FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.warehouse_import_checkpoints TO service_role;

CREATE FUNCTION public.reconcile_warehouse_import_events(
  p_organization_id uuid, p_booking_id text, p_source_dates jsonb, p_events jsonb
) RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  b public.bookings%ROWTYPE;
  e public.warehouse_calendar_events%ROWTYPE;
  c public.warehouse_import_checkpoints%ROWTYPE;
  desired jsonb;
  target_id uuid;
  used_ids uuid[] := '{}';
  desired_keys text[];
  family text;
  old_date date;
  new_date date;
  auto_owned boolean;
  work_started boolean;
  changed_count integer := 0;
  notice text;
BEGIN
  -- Serialize imports with canonical booking writes. Stale requests never move dates backwards.
  SELECT * INTO b FROM public.bookings
    WHERE organization_id = p_organization_id AND id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'warehouse_booking_not_found'; END IF;
  IF b.status IS DISTINCT FROM 'CONFIRMED' THEN RETURN 0; END IF;
  IF b.rigdaydate IS DISTINCT FROM (p_source_dates->>'rigdaydate')::date
     OR b.eventdate IS DISTINCT FROM (p_source_dates->>'eventdate')::date
     OR b.rigdowndate IS DISTINCT FROM (p_source_dates->>'rigdowndate')::date
  THEN RAISE EXCEPTION 'warehouse_stale_source_dates'; END IF;
  IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'warehouse_invalid_events'; END IF;
  SELECT array_agg(value->>'event_type') INTO desired_keys FROM jsonb_array_elements(p_events);
  IF (SELECT count(*) <> count(DISTINCT value->>'event_type') FROM jsonb_array_elements(p_events))
  THEN RAISE EXCEPTION 'warehouse_duplicate_event_types'; END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.packing_projects p WHERE p.organization_id=p_organization_id
      AND p.booking_id=p_booking_id AND (
        p.signed_at IS NOT NULL OR p.control_started_at IS NOT NULL
        OR p.status NOT IN ('planning', 'pending', 'not_started', 'draft', 'cancelled')
        OR EXISTS (SELECT 1 FROM public.packing_list_items i WHERE i.packing_id=p.id
          AND i.organization_id=p_organization_id
          AND (i.quantity_packed>0 OR i.quantity_returned>0 OR i.packed_at IS NOT NULL OR i.verified_at IS NOT NULL))
      )
  ) INTO work_started;

  -- Stable lock order for calendar edits and concurrent imports.
  PERFORM id FROM public.warehouse_calendar_events
    WHERE organization_id=p_organization_id AND booking_id=p_booking_id ORDER BY id FOR UPDATE;

  -- Normal reconfirmation revives the preserved plan without a stale cancellation label.
  UPDATE public.warehouse_calendar_events SET title=regexp_replace(title, '^\[AVBOKAD\]\s*', '')
    WHERE organization_id=p_organization_id AND booking_id=p_booking_id AND title LIKE '[AVBOKAD]%';

  FOR desired IN SELECT value FROM jsonb_array_elements(p_events) LOOP
    family := split_part(desired->>'event_type', '_', 1);
    IF family NOT IN ('packing','delivery','event','return','inventory','unpacking')
      OR (desired->>'organization_id')::uuid IS DISTINCT FROM p_organization_id
      OR desired->>'booking_id' IS DISTINCT FROM p_booking_id
      OR (desired->>'end_time')::timestamptz <= (desired->>'start_time')::timestamptz
    THEN RAISE EXCEPTION 'warehouse_invalid_event'; END IF;

    -- Keep identities when a date-suffixed return changes, or one day becomes several.
    SELECT * INTO e FROM public.warehouse_calendar_events w
      WHERE w.organization_id=p_organization_id AND w.booking_id=p_booking_id
        AND NOT w.id=ANY(used_ids)
        AND (w.event_type=desired->>'event_type'
          OR (split_part(w.event_type,'_',1)=family AND NOT w.event_type=ANY(desired_keys)))
      ORDER BY (w.event_type=desired->>'event_type') DESC,
        (w.source_rigdown_date=(desired->>'source_rigdown_date')::date) DESC NULLS LAST, w.id
      LIMIT 1;
    IF NOT FOUND THEN
      INSERT INTO public.warehouse_calendar_events (
        organization_id,booking_id,booking_number,title,event_type,start_time,end_time,
        resource_id,delivery_address,source_rig_date,source_event_date,source_rigdown_date,
        manually_adjusted,has_source_changes,viewed
      ) VALUES (p_organization_id,p_booking_id,desired->>'booking_number',desired->>'title',
        desired->>'event_type',(desired->>'start_time')::timestamptz,(desired->>'end_time')::timestamptz,
        desired->>'resource_id',desired->>'delivery_address',(desired->>'source_rig_date')::date,
        (desired->>'source_event_date')::date,(desired->>'source_rigdown_date')::date,false,false,false)
      RETURNING id INTO target_id;
      INSERT INTO public.warehouse_import_checkpoints VALUES (
        target_id,p_organization_id,p_booking_id,(desired->>'start_time')::timestamptz,
        (desired->>'end_time')::timestamptz,desired->>'resource_id');
      changed_count := changed_count+1;
    ELSE
      target_id := e.id;
      SELECT * INTO c FROM public.warehouse_import_checkpoints WHERE event_id=e.id
        AND organization_id=p_organization_id AND booking_id=p_booking_id FOR UPDATE;
      auto_owned := FOUND AND e.start_time=c.start_time AND e.end_time=c.end_time
        AND e.resource_id IS NOT DISTINCT FROM c.resource_id
        AND NOT coalesce(e.manually_adjusted,false) AND NOT coalesce(e.viewed,false)
        AND e.warehouse_project_task_id IS NULL AND e.warehouse_project_id IS NULL
        AND e.project_task_id IS NULL AND e.linked_internal_project_id IS NULL
        AND NOT work_started
        AND NOT EXISTS (SELECT 1 FROM public.warehouse_assignments a
          WHERE a.organization_id=p_organization_id AND (a.warehouse_event_id=e.id OR a.booking_id=p_booking_id));
      old_date := CASE WHEN family IN ('packing','delivery') THEN e.source_rig_date
        WHEN family='event' THEN e.source_event_date ELSE e.source_rigdown_date END;
      new_date := (desired->>CASE WHEN family IN ('packing','delivery') THEN 'source_rig_date'
        WHEN family='event' THEN 'source_event_date' ELSE 'source_rigdown_date' END)::date;
      notice := format('Bokningsdatum ändrat: %s → %s. Lagerplanen är bevarad; kontrollera planeringen.',
        coalesce(old_date::text,'saknas'),coalesce(new_date::text,'saknas'));
      IF auto_owned THEN
        UPDATE public.warehouse_calendar_events SET
          start_time=(desired->>'start_time')::timestamptz,end_time=(desired->>'end_time')::timestamptz,
          event_type=desired->>'event_type',source_rig_date=(desired->>'source_rig_date')::date,
          source_event_date=(desired->>'source_event_date')::date,
          source_rigdown_date=(desired->>'source_rigdown_date')::date,
          has_source_changes=false,change_details=NULL
        WHERE id=e.id AND (start_time IS DISTINCT FROM (desired->>'start_time')::timestamptz
          OR end_time IS DISTINCT FROM (desired->>'end_time')::timestamptz
          OR event_type IS DISTINCT FROM desired->>'event_type'
          OR source_rig_date IS DISTINCT FROM (desired->>'source_rig_date')::date
          OR source_event_date IS DISTINCT FROM (desired->>'source_event_date')::date
          OR source_rigdown_date IS DISTINCT FROM (desired->>'source_rigdown_date')::date);
        UPDATE public.warehouse_import_checkpoints SET start_time=(desired->>'start_time')::timestamptz,
          end_time=(desired->>'end_time')::timestamptz WHERE event_id=e.id
          AND (start_time IS DISTINCT FROM (desired->>'start_time')::timestamptz
            OR end_time IS DISTINCT FROM (desired->>'end_time')::timestamptz);
      ELSE
        -- Permanently relinquish automatic ownership after planning/work is observed.
        DELETE FROM public.warehouse_import_checkpoints WHERE event_id=e.id;
        UPDATE public.warehouse_calendar_events SET
          event_type=desired->>'event_type',source_rig_date=(desired->>'source_rig_date')::date,
          source_event_date=(desired->>'source_event_date')::date,
          source_rigdown_date=(desired->>'source_rigdown_date')::date,
          has_source_changes=CASE WHEN old_date IS DISTINCT FROM new_date THEN true ELSE has_source_changes END,
          change_details=CASE WHEN old_date IS DISTINCT FROM new_date THEN notice ELSE change_details END
        WHERE id=e.id AND (event_type IS DISTINCT FROM desired->>'event_type'
          OR source_rig_date IS DISTINCT FROM (desired->>'source_rig_date')::date
          OR source_event_date IS DISTINCT FROM (desired->>'source_event_date')::date
          OR source_rigdown_date IS DISTINCT FROM (desired->>'source_rigdown_date')::date);
      END IF;
    END IF;
    used_ids := array_append(used_ids,target_id);
  END LOOP;

  -- Dates removed from the booking must not leave automatic phantom activities.
  FOR e IN SELECT * FROM public.warehouse_calendar_events w
    WHERE w.organization_id=p_organization_id AND w.booking_id=p_booking_id
      AND NOT w.id=ANY(used_ids)
      AND split_part(w.event_type,'_',1) IN ('packing','delivery','event','return','inventory','unpacking')
  LOOP
    SELECT * INTO c FROM public.warehouse_import_checkpoints WHERE event_id=e.id
      AND organization_id=p_organization_id AND booking_id=p_booking_id FOR UPDATE;
    IF FOUND AND e.start_time=c.start_time AND e.end_time=c.end_time
      AND e.resource_id IS NOT DISTINCT FROM c.resource_id
      AND NOT coalesce(e.manually_adjusted,false) AND NOT coalesce(e.viewed,false)
      AND e.warehouse_project_task_id IS NULL AND e.warehouse_project_id IS NULL
      AND e.project_task_id IS NULL AND e.linked_internal_project_id IS NULL AND NOT work_started
      AND NOT EXISTS (SELECT 1 FROM public.warehouse_assignments a WHERE a.organization_id=p_organization_id
        AND (a.warehouse_event_id=e.id OR a.booking_id=p_booking_id))
    THEN DELETE FROM public.warehouse_calendar_events WHERE id=e.id;
    ELSE
      DELETE FROM public.warehouse_import_checkpoints WHERE event_id=e.id;
      UPDATE public.warehouse_calendar_events SET has_source_changes=true,
        change_details='Datumet finns inte längre i bokningen. Lagerplanen är bevarad; kontrollera planeringen.'
        WHERE id=e.id AND (NOT coalesce(has_source_changes,false) OR change_details IS DISTINCT FROM
          'Datumet finns inte längre i bokningen. Lagerplanen är bevarad; kontrollera planeringen.');
    END IF;
  END LOOP;
  RETURN changed_count;
END;
$$;
REVOKE ALL ON FUNCTION public.reconcile_warehouse_import_events(uuid,text,jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_warehouse_import_events(uuid,text,jsonb,jsonb) TO service_role;

-- Ownership is relinquished as soon as a crew is assigned or physical work starts,
-- including concurrent writes. Deleting a checkpoint takes the same row lock as
-- reconciliation, so a late assignment cannot silently inherit automatic moves.
CREATE SCHEMA IF NOT EXISTS private;
CREATE FUNCTION private.relinquish_warehouse_import_ownership() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME='warehouse_assignments' THEN
    DELETE FROM public.warehouse_import_checkpoints c
      WHERE c.organization_id=NEW.organization_id
        AND (c.event_id=NEW.warehouse_event_id OR c.booking_id=NEW.booking_id);
  ELSIF coalesce(NEW.quantity_packed,0)>0 OR coalesce(NEW.quantity_returned,0)>0
      OR NEW.packed_at IS NOT NULL OR NEW.verified_at IS NOT NULL THEN
    DELETE FROM public.warehouse_import_checkpoints c USING public.packing_projects p
      WHERE p.id=NEW.packing_id AND p.organization_id=NEW.organization_id
        AND c.organization_id=p.organization_id AND c.booking_id=p.booking_id;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.relinquish_warehouse_import_ownership() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER warehouse_assignment_import_ownership AFTER INSERT OR UPDATE ON public.warehouse_assignments
  FOR EACH ROW EXECUTE FUNCTION private.relinquish_warehouse_import_ownership();
CREATE TRIGGER warehouse_packing_import_ownership AFTER INSERT OR UPDATE ON public.packing_list_items
  FOR EACH ROW EXECUTE FUNCTION private.relinquish_warehouse_import_ownership();
