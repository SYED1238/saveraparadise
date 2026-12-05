-- ============================================================================
-- SAVERA PARADISE — SUPABASE ROLLBACK 22
-- Cleanly reverses Migration 22 (COD Blocked Customers Registry)
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

DROP POLICY IF EXISTS "service_role_manage_cod_blocked_customers" ON public.cod_blocked_customers;
DROP INDEX IF EXISTS public.idx_cod_blocked_customers_active_user_id;
DROP INDEX IF EXISTS public.idx_cod_blocked_customers_active_phone;
DROP TABLE IF EXISTS public.cod_blocked_customers;

RESET lock_timeout;

COMMIT;
