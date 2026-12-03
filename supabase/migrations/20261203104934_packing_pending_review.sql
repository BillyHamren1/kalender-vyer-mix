-- Product acceptance and physical packing are separate. A failed WMS receipt
-- must remain visible even when the schedule import completed successfully.
-- No product, reservation, scan or quantity is changed by these triggers.
CREATE OR REPLACE FUNCTION public.guard_pending_products_packing_review()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.booking_source_state s
    WHERE s.organization_id = NEW.organization_id AND s.products_pending_at IS NOT NULL
      AND (s.booking_id = NEW.booking_id OR EXISTS (
        SELECT 1 FROM public.packing_project_bookings l
        WHERE l.organization_id = NEW.organization_id AND l.packing_id = NEW.id
          AND l.booking_id = s.booking_id
      ))
  ) THEN
    IF TG_OP = 'UPDATE' AND OLD.needs_packing_review AND NOT NEW.needs_packing_review THEN
      RAISE EXCEPTION 'pending_products_requires_sync' USING ERRCODE = '23514';
    END IF;
    NEW.needs_packing_review := true;
    NEW.needs_packing_review_reason := 'Bokningens produktändring har inte nått lagret. Plocklistan är inaktuell och måste stämmas av.';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_pending_products_packing_review() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER guard_pending_products_packing_review
BEFORE INSERT OR UPDATE ON public.packing_projects
FOR EACH ROW EXECUTE FUNCTION public.guard_pending_products_packing_review();

CREATE OR REPLACE FUNCTION public.flag_pending_products_packing_review()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.products_pending_at IS NOT NULL THEN
    UPDATE public.packing_projects p SET needs_packing_review = true,
      needs_packing_review_reason = 'Bokningens produktändring har inte nått lagret. Plocklistan är inaktuell och måste stämmas av.'
    WHERE p.organization_id = NEW.organization_id
      AND (p.booking_id = NEW.booking_id OR EXISTS (
        SELECT 1 FROM public.packing_project_bookings l
        WHERE l.organization_id = NEW.organization_id AND l.packing_id = p.id
          AND l.booking_id = NEW.booking_id
      ))
      AND (NOT p.needs_packing_review OR p.needs_packing_review_reason IS DISTINCT FROM
        'Bokningens produktändring har inte nått lagret. Plocklistan är inaktuell och måste stämmas av.');
  END IF;
  -- Successful delivery does not automatically approve a physical review.
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.flag_pending_products_packing_review() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER flag_pending_products_packing_review
AFTER INSERT OR UPDATE OF products_pending_at ON public.booking_source_state
FOR EACH ROW EXECUTE FUNCTION public.flag_pending_products_packing_review();

CREATE OR REPLACE FUNCTION public.flag_linked_pending_products_packing_review()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.booking_source_state s
    WHERE s.organization_id = NEW.organization_id AND s.booking_id = NEW.booking_id
      AND s.products_pending_at IS NOT NULL) THEN
    UPDATE public.packing_projects SET needs_packing_review = true
      WHERE id = NEW.packing_id AND organization_id = NEW.organization_id;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.flag_linked_pending_products_packing_review() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER flag_linked_pending_products_packing_review
AFTER INSERT OR UPDATE OF booking_id, packing_id ON public.packing_project_bookings
FOR EACH ROW EXECUTE FUNCTION public.flag_linked_pending_products_packing_review();
