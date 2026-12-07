-- ============================================================================
-- SAVERA PARADISE — SUPABASE MIGRATION 25
-- Security Advisor Cleanup: Drop Legacy verify_rider_pin & Pin Trigger search_path
-- ============================================================================
-- 1. Revokes and drops obsolete SECURITY DEFINER RPC public.verify_rider_pin(TEXT)
--    so anon/authenticated clients cannot probe rider 4-digit PINs or read PII.
-- 2. Sets explicit immutable search_path = public, pg_temp on trigger functions
--    public.prevent_order_deletion() and public.prevent_order_status_reversal()
--    (resolves Supabase Security Advisor function_search_path_mutable findings).
-- 3. Non-blocking metadata/catalog DDL guarded by existence checks.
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
      AND p.proname = 'verify_rider_pin'
  ) THEN
    REVOKE ALL ON FUNCTION public.verify_rider_pin(TEXT) FROM PUBLIC;
    REVOKE EXECUTE ON FUNCTION public.verify_rider_pin(TEXT) FROM anon;
    REVOKE EXECUTE ON FUNCTION public.verify_rider_pin(TEXT) FROM authenticated;
    DROP FUNCTION IF EXISTS public.verify_rider_pin(TEXT);
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON p.pronamespace = n.oid
    WHERE n.nspname = 'public'
      AND p.proname = 'prevent_order_deletion'
  ) THEN
    ALTER FUNCTION public.prevent_order_deletion() SET search_path = public, pg_temp;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON p.pronamespace = n.oid
    WHERE n.nspname = 'public'
      AND p.proname = 'prevent_order_status_reversal'
  ) THEN
    ALTER FUNCTION public.prevent_order_status_reversal() SET search_path = public, pg_temp;
  END IF;
END $$;

COMMIT;
