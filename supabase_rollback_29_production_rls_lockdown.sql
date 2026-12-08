-- ==============================================================================
-- Rollback 29: Revert Production RLS Lockdown & Security Advisor Changes
-- ==============================================================================
-- Use ONLY if an emergency rollback of Migration 29 is required.
-- Restores the prior policy names and grants documented before Migration 29.
-- ==============================================================================

BEGIN;

-- 1. Revert public.orders policies & triggers
DROP POLICY IF EXISTS "service_role_manage_orders" ON public.orders;
DROP TRIGGER IF EXISTS trg_prevent_order_financial_tampering ON public.orders;
DROP TRIGGER IF EXISTS trg_prevent_order_status_reversal ON public.orders;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.orders TO anon, authenticated;

CREATE POLICY "app_read_orders" ON public.orders
  FOR SELECT TO public USING (true);

CREATE POLICY "allow_insert_orders" ON public.orders
  FOR INSERT TO public WITH CHECK (true);

CREATE POLICY "app_update_orders" ON public.orders
  FOR UPDATE TO public USING (true) WITH CHECK (true);

-- 2. Revert public.riders policies
DROP POLICY IF EXISTS "service_role_manage_riders" ON public.riders;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.riders TO anon, authenticated;
CREATE POLICY "app_manage_riders" ON public.riders
  FOR ALL TO public USING (true) WITH CHECK (true);

-- 3. Revert public.user_addresses policies
DROP POLICY IF EXISTS "authenticated_manage_own_addresses" ON public.user_addresses;
DROP POLICY IF EXISTS "service_role_manage_user_addresses" ON public.user_addresses;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_addresses TO anon, authenticated;
CREATE POLICY "users_manage_own_addresses" ON public.user_addresses
  FOR ALL TO public
  USING (
    (auth.uid() IS NOT NULL AND user_id = auth.uid()::text)
    OR ((auth.jwt() -> 'app_metadata' ->> 'role') IN ('admin', 'staff'))
    OR auth.role() = 'service_role'
    OR auth.role() = 'anon'
  )
  WITH CHECK (
    (auth.uid() IS NOT NULL AND user_id = auth.uid()::text)
    OR ((auth.jwt() -> 'app_metadata' ->> 'role') IN ('admin', 'staff'))
    OR auth.role() = 'service_role'
    OR auth.role() = 'anon'
  );

-- 4. Revert public.dishes, public.categories, public.store_settings
DROP POLICY IF EXISTS "public_read_dishes" ON public.dishes;
DROP POLICY IF EXISTS "service_role_manage_dishes" ON public.dishes;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.dishes TO anon, authenticated;
CREATE POLICY "public_read_dishes" ON public.dishes FOR SELECT TO public USING (true);
CREATE POLICY "app_manage_dishes" ON public.dishes FOR ALL TO public USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "public_read_categories" ON public.categories;
DROP POLICY IF EXISTS "service_role_manage_categories" ON public.categories;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.categories TO anon, authenticated;
CREATE POLICY "public_read_categories" ON public.categories FOR SELECT TO public USING (true);
CREATE POLICY "app_manage_categories" ON public.categories FOR ALL TO public USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "public_read_store_settings" ON public.store_settings;
DROP POLICY IF EXISTS "service_role_manage_store_settings" ON public.store_settings;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.store_settings TO anon, authenticated;
CREATE POLICY "public_read_store_settings" ON public.store_settings FOR SELECT TO public USING (true);
CREATE POLICY "app_manage_store_settings" ON public.store_settings FOR ALL TO public USING (true) WITH CHECK (true);

-- 5. Revert search_path on order triggers
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'prevent_order_deletion'
  ) THEN
    ALTER FUNCTION public.prevent_order_deletion() RESET search_path;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'prevent_order_status_reversal'
  ) THEN
    ALTER FUNCTION public.prevent_order_status_reversal() RESET search_path;
  END IF;
END $$;

COMMIT;
