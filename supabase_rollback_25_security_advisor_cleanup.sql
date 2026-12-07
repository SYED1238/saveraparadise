-- ============================================================================
-- Rollback 25: Reset trigger function search_path settings from Migration 25
-- Note: Legacy verify_rider_pin(TEXT) is intentionally NOT restored because it
-- allowed unauthenticated PIN enumeration; Rider auth uses /api/admin-auth.
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON p.pronamespace = n.oid
    WHERE n.nspname = 'public'
      AND p.proname = 'prevent_order_deletion'
  ) THEN
    ALTER FUNCTION public.prevent_order_deletion() RESET search_path;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON p.pronamespace = n.oid
    WHERE n.nspname = 'public'
      AND p.proname = 'prevent_order_status_reversal'
  ) THEN
    ALTER FUNCTION public.prevent_order_status_reversal() RESET search_path;
  END IF;
END $$;

COMMIT;
