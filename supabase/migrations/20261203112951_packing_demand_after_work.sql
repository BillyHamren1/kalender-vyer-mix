-- Booking/WMS demand may change after work. Physical identity may not.
-- Only the existing trusted service writer may revise that demand.
CREATE OR REPLACE FUNCTION public.guard_progressed_packing_target()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $$
DECLARE v_progress boolean;
BEGIN
  v_progress := coalesce(OLD.quantity_packed,0) > 0 OR coalesce(OLD.quantity_returned,0) > 0
    OR OLD.packed_at IS NOT NULL OR OLD.returned_at IS NOT NULL OR OLD.verified_at IS NOT NULL
    OR EXISTS (SELECT 1 FROM public.packing_list_item_allocations a
      WHERE a.packing_list_item_id=OLD.id AND a.organization_id=OLD.organization_id);
  IF v_progress AND (
      (NEW.quantity_to_pack IS DISTINCT FROM OLD.quantity_to_pack AND auth.role() IS DISTINCT FROM 'service_role')
      OR NEW.packing_id IS DISTINCT FROM OLD.packing_id
      OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
      OR NEW.wms_line_id IS DISTINCT FROM OLD.wms_line_id
      OR NEW.wms_item_type_id IS DISTINCT FROM OLD.wms_item_type_id
      OR NEW.source_booking_id IS DISTINCT FROM OLD.source_booking_id
      OR (NEW.booking_product_id IS DISTINCT FROM OLD.booking_product_id
        AND NOT (NEW.booking_product_id IS NULL AND NEW.retired_from_booking_at IS NOT NULL))) THEN
    RAISE EXCEPTION 'packing_target_change_requires_review' USING ERRCODE='23514';
  END IF;
  IF OLD.retired_from_booking_at IS NOT NULL AND NEW.quantity_packed > OLD.quantity_packed THEN
    RAISE EXCEPTION 'retired_booking_row_cannot_be_packed' USING ERRCODE='23514';
  END IF;
  IF v_progress AND NEW.quantity_to_pack IS DISTINCT FROM OLD.quantity_to_pack THEN
    UPDATE public.packing_projects SET needs_packing_review=true,
      needs_packing_review_reason='Plockbehovet har ändrats efter lagerarbete. Kontrollera packning och eventuell urpackning.',
      updated_at=now()
    WHERE id=OLD.packing_id AND organization_id=OLD.organization_id;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_progressed_packing_target() FROM PUBLIC, anon, authenticated;
