-- ============================================================================
-- SAVERA PARADISE — SUPABASE MIGRATION 22
-- COD Blocked Customers Registry (Kitchen Admin & Owner COD Control)
-- ============================================================================
-- 1. Creates public.cod_blocked_customers to track customers restricted from
--    Cash on Delivery (COD) while still allowing Prepaid Online orders.
-- 2. Supports blocking by normalized 10-digit phone and/or user_id.
-- 3. Enforces strict RLS (service_role only; zero anon/authenticated/public access)
--    so blocked customer phone numbers are never exposed to storefront clients.
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.cod_blocked_customers (
  block_key TEXT PRIMARY KEY,
  phone TEXT DEFAULT NULL,
  user_id TEXT DEFAULT NULL,
  customer_name TEXT DEFAULT NULL,
  reason TEXT NOT NULL DEFAULT 'COD blocked by restaurant management',
  source_order_id TEXT DEFAULT NULL,
  blocked_by_role TEXT NOT NULL DEFAULT 'admin',
  blocked_at BIGINT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  unblocked_by_role TEXT DEFAULT NULL,
  unblocked_at BIGINT DEFAULT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT chk_cod_blocked_by_role CHECK (blocked_by_role IN ('admin', 'owner')),
  CONSTRAINT chk_cod_unblocked_by_role CHECK (unblocked_by_role IS NULL OR unblocked_by_role IN ('admin', 'owner'))
);

CREATE INDEX IF NOT EXISTS idx_cod_blocked_customers_active_phone
  ON public.cod_blocked_customers (phone)
  WHERE is_active = TRUE AND phone IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cod_blocked_customers_active_user_id
  ON public.cod_blocked_customers (user_id)
  WHERE is_active = TRUE AND user_id IS NOT NULL;

ALTER TABLE public.cod_blocked_customers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_manage_cod_blocked_customers" ON public.cod_blocked_customers;
REVOKE ALL ON TABLE public.cod_blocked_customers FROM anon;
REVOKE ALL ON TABLE public.cod_blocked_customers FROM authenticated;
REVOKE ALL ON TABLE public.cod_blocked_customers FROM public;
GRANT ALL ON TABLE public.cod_blocked_customers TO service_role;

CREATE POLICY "service_role_manage_cod_blocked_customers" ON public.cod_blocked_customers
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

RESET lock_timeout;

COMMIT;
