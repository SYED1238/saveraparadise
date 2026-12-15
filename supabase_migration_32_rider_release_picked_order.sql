-- ============================================================================
-- SAVERA PARADISE — SUPABASE MIGRATION 32
-- Allow Server-Authorized Rider Release from 'on_the_way' to 'ready_for_pickup'
-- ============================================================================
-- Enables a rider who tapped "Release Order" after pickup ('on_the_way') to
-- return the order back to the 'ready_for_pickup' pool with ₹0 rider payout
-- ONLY when executed via service_role (or app.allow_rider_release = 'on')
-- AND the rider assignment (assigned_rider_pin) is cleared to NULL.
-- All other backward status transitions remain strictly blocked.
-- ============================================================================

SET lock_timeout = '2s';

BEGIN;

CREATE OR REPLACE FUNCTION public.prevent_order_status_reversal()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  old_rank INT := 0;
  new_rank INT := 0;
BEGIN
  IF current_setting('app.allow_order_deletion', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF NEW.status = 'cancelled' THEN
    IF OLD.status = 'ready_for_pickup' THEN
      IF NULLIF(trim(NEW.cancellation_reason), '') IS NULL THEN
        RAISE EXCEPTION 'Cancellation reason is required to cancel an order ready for pickup';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.status IN ('delivered', 'undelivered') THEN
      RAISE EXCEPTION 'Cannot cancel terminal order (% to %)', OLD.status, NEW.status;
    END IF;
    IF OLD.status IN ('cooking', 'on_the_way') AND auth.role() IS DISTINCT FROM 'service_role' THEN
      RAISE EXCEPTION 'Cannot cancel order once kitchen preparation has begun (% to %)', OLD.status, NEW.status;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'delivered' AND NEW.status != 'delivered' THEN
    RAISE EXCEPTION 'Cannot modify an order that has already been delivered.';
  END IF;

  IF OLD.status = 'undelivered' AND NEW.status != 'undelivered' THEN
    RAISE EXCEPTION 'Cannot modify an order that was marked undelivered.';
  END IF;

  IF OLD.status = 'cancelled' AND NEW.status != 'cancelled' THEN
    RAISE EXCEPTION 'Cannot reactivate an order that was cancelled.';
  END IF;

  -- Allow server-authorized rider release from 'on_the_way' back to 'ready_for_pickup'
  -- ONLY when rider assignment is cleared (assigned_rider_pin IS NULL).
  IF OLD.status = 'on_the_way' AND NEW.status = 'ready_for_pickup' THEN
    IF (auth.role() = 'service_role' OR current_setting('app.allow_rider_release', true) = 'on')
       AND NULLIF(TRIM(COALESCE(NEW.assigned_rider_pin, '')), '') IS NULL THEN
      RETURN NEW;
    END IF;
  END IF;

  CASE OLD.status
    WHEN 'pending_payment' THEN old_rank := -1;
    WHEN 'pending' THEN old_rank := 0;
    WHEN 'accepted' THEN old_rank := 1;
    WHEN 'cooking' THEN old_rank := 2;
    WHEN 'ready_for_pickup' THEN old_rank := 3;
    WHEN 'on_the_way' THEN old_rank := 4;
    WHEN 'delivered' THEN old_rank := 5;
    WHEN 'undelivered' THEN old_rank := 5;
    ELSE old_rank := 0;
  END CASE;

  CASE NEW.status
    WHEN 'pending_payment' THEN new_rank := -1;
    WHEN 'pending' THEN new_rank := 0;
    WHEN 'accepted' THEN new_rank := 1;
    WHEN 'cooking' THEN new_rank := 2;
    WHEN 'ready_for_pickup' THEN new_rank := 3;
    WHEN 'on_the_way' THEN new_rank := 4;
    WHEN 'delivered' THEN new_rank := 5;
    WHEN 'undelivered' THEN new_rank := 5;
    ELSE new_rank := 0;
  END CASE;

  IF new_rank < old_rank THEN
    RAISE EXCEPTION 'Order status cannot be reversed from % (rank %) to % (rank %). Status progression is forward-only.', OLD.status, old_rank, NEW.status, new_rank;
  END IF;

  RETURN NEW;
END;
$$;

COMMIT;

RESET lock_timeout;
