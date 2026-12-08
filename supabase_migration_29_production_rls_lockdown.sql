-- ==============================================================================
-- Migration 29: Production RLS Lockdown, Grant Hardening & Security Advisor Fixes
-- ==============================================================================
-- Locks down direct browser/anon/authenticated access across public tables so
-- orders and riders are strictly server-only ({service_role}), user_addresses
-- is scoped strictly to authenticated owners (auth.uid()::text = user_id),
-- dishes/categories are read-only SELECT for clients, store_settings hides
-- riders_roster from client SELECTs, and SECURITY DEFINER / trigger search_path
-- advisor warnings are eliminated cleanly.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. public.orders — Strictly {service_role} Only + Anti-Tamper Triggers
-- ------------------------------------------------------------------------------
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "admin_rider_update_orders" ON public.orders;
DROP POLICY IF EXISTS "allow_insert_orders" ON public.orders;
DROP POLICY IF EXISTS "app_read_orders" ON public.orders;
DROP POLICY IF EXISTS "app_update_orders" ON public.orders;
DROP POLICY IF EXISTS "customer_read_orders" ON public.orders;
DROP POLICY IF EXISTS "public_create_orders" ON public.orders;
DROP POLICY IF EXISTS "Enable read access for all users" ON public.orders;
DROP POLICY IF EXISTS "Enable insert for all users" ON public.orders;
DROP POLICY IF EXISTS "Enable update for all users" ON public.orders;
DROP POLICY IF EXISTS "service_role_full_access_orders" ON public.orders;
DROP POLICY IF EXISTS "service_role_manage_orders" ON public.orders;

REVOKE ALL ON TABLE public.orders FROM PUBLIC;
REVOKE ALL ON TABLE public.orders FROM anon;
REVOKE ALL ON TABLE public.orders FROM authenticated;
GRANT ALL ON TABLE public.orders TO service_role;

CREATE POLICY "service_role_manage_orders" ON public.orders
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- Pin search_path on prevent_order_deletion and ensure trigger stays active
CREATE OR REPLACE FUNCTION public.prevent_order_deletion()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_setting('app.allow_order_deletion', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Orders cannot be deleted: Orders are permanent financial and audit records.';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_order_deletion ON public.orders;
CREATE TRIGGER trg_prevent_order_deletion
  BEFORE DELETE ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_order_deletion();

-- Pin search_path on prevent_order_status_reversal & keep status monotonic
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

DROP TRIGGER IF EXISTS trg_prevent_order_status_reversal ON public.orders;
CREATE TRIGGER trg_prevent_order_status_reversal
  BEFORE UPDATE OF status ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_order_status_reversal();

-- Create/update financial anti-tamper trigger with pinned search_path
CREATE OR REPLACE FUNCTION public.prevent_order_financial_tampering()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role TEXT := auth.role();
  v_old_rank INT := 0;
  v_new_rank INT := 0;
BEGIN
  IF v_role = 'service_role' OR current_setting('app.allow_order_deletion', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF OLD.status IN ('delivered', 'undelivered', 'cancelled') THEN
    RAISE EXCEPTION 'Order % is in terminal status (%) and cannot be modified.', OLD.id, OLD.status;
  END IF;

  IF (OLD.total IS NOT NULL AND NEW.total IS DISTINCT FROM OLD.total)
     OR (OLD.items IS NOT NULL AND NEW.items IS DISTINCT FROM OLD.items)
     OR (OLD.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id) THEN
    RAISE EXCEPTION 'Order financial totals and items are immutable after creation.';
  END IF;

  IF (OLD.customer_phone IS NOT NULL AND NEW.customer_phone IS DISTINCT FROM OLD.customer_phone)
     OR (OLD.customer_name IS NOT NULL AND NEW.customer_name IS DISTINCT FROM OLD.customer_name)
     OR (OLD.customer_email IS NOT NULL AND NEW.customer_email IS DISTINCT FROM OLD.customer_email)
     OR (OLD.delivery_address IS NOT NULL AND NEW.delivery_address IS DISTINCT FROM OLD.delivery_address)
     OR (OLD.pickup_code IS NOT NULL AND NEW.pickup_code IS DISTINCT FROM OLD.pickup_code) THEN
    RAISE EXCEPTION 'Customer delivery information and pickup code are immutable after order placement.';
  END IF;

  IF (NEW.is_paid_online IS DISTINCT FROM OLD.is_paid_online)
     OR (NEW.cf_payment_status IS DISTINCT FROM OLD.cf_payment_status)
     OR (NEW.payment_status IS DISTINCT FROM OLD.payment_status) THEN
    RAISE EXCEPTION 'Unauthorized payment modification: Payment status can only be updated via verified server gateway.';
  END IF;

  IF NEW.status = 'cancelled' AND (OLD.status IS DISTINCT FROM 'cancelled') THEN
    IF OLD.status NOT IN ('pending', 'accepted', 'ready_for_pickup', 'pending_payment') THEN
      RAISE EXCEPTION 'Cannot cancel order once kitchen preparation has begun (% to %).', OLD.status, NEW.status;
    END IF;
    RETURN NEW;
  END IF;

  CASE OLD.status
    WHEN 'pending_payment' THEN v_old_rank := -1;
    WHEN 'pending' THEN v_old_rank := 0;
    WHEN 'accepted' THEN v_old_rank := 1;
    WHEN 'cooking' THEN v_old_rank := 2;
    WHEN 'ready_for_pickup' THEN v_old_rank := 3;
    WHEN 'on_the_way' THEN v_old_rank := 4;
    WHEN 'delivered' THEN v_old_rank := 5;
    WHEN 'undelivered' THEN v_old_rank := 5;
    ELSE v_old_rank := 0;
  END CASE;

  CASE NEW.status
    WHEN 'pending_payment' THEN v_new_rank := -1;
    WHEN 'pending' THEN v_new_rank := 0;
    WHEN 'accepted' THEN v_new_rank := 1;
    WHEN 'cooking' THEN v_new_rank := 2;
    WHEN 'ready_for_pickup' THEN v_new_rank := 3;
    WHEN 'on_the_way' THEN v_new_rank := 4;
    WHEN 'delivered' THEN v_new_rank := 5;
    WHEN 'undelivered' THEN v_new_rank := 5;
    ELSE v_new_rank := 0;
  END CASE;

  IF v_new_rank < v_old_rank THEN
    RAISE EXCEPTION 'Order status cannot regress backwards (% to %).', OLD.status, NEW.status;
  END IF;

  IF v_old_rank < 3 AND NEW.status = 'delivered' THEN
    RAISE EXCEPTION 'Illegal order transition: Order cannot be marked delivered directly from % status.', OLD.status;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_order_financial_tampering ON public.orders;
CREATE TRIGGER trg_prevent_order_financial_tampering
  BEFORE UPDATE ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_order_financial_tampering();

-- ------------------------------------------------------------------------------
-- 2. public.riders — Strictly {service_role} Only
-- ------------------------------------------------------------------------------
ALTER TABLE public.riders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "app_manage_riders" ON public.riders;
DROP POLICY IF EXISTS "Allow anon read riders" ON public.riders;
DROP POLICY IF EXISTS "Enable all access for anon" ON public.riders;
DROP POLICY IF EXISTS "service_role_full_access_riders" ON public.riders;
DROP POLICY IF EXISTS "service_role_manage_riders" ON public.riders;

REVOKE ALL ON TABLE public.riders FROM PUBLIC;
REVOKE ALL ON TABLE public.riders FROM anon;
REVOKE ALL ON TABLE public.riders FROM authenticated;
GRANT ALL ON TABLE public.riders TO service_role;

CREATE POLICY "service_role_manage_riders" ON public.riders
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- ------------------------------------------------------------------------------
-- 3. public.user_addresses — Authenticated Owners Only (Zero Anon Access)
-- ------------------------------------------------------------------------------
ALTER TABLE public.user_addresses ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users_manage_own_addresses" ON public.user_addresses;
DROP POLICY IF EXISTS "authenticated_manage_own_addresses" ON public.user_addresses;
DROP POLICY IF EXISTS "service_role_manage_user_addresses" ON public.user_addresses;

REVOKE ALL ON TABLE public.user_addresses FROM PUBLIC;
REVOKE ALL ON TABLE public.user_addresses FROM anon;
REVOKE ALL ON TABLE public.user_addresses FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_addresses TO authenticated;
GRANT ALL ON TABLE public.user_addresses TO service_role;

CREATE POLICY "authenticated_manage_own_addresses" ON public.user_addresses
  FOR ALL TO authenticated
  USING (auth.uid() IS NOT NULL AND auth.uid()::text = user_id)
  WITH CHECK (auth.uid() IS NOT NULL AND auth.uid()::text = user_id);

CREATE POLICY "service_role_manage_user_addresses" ON public.user_addresses
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- ------------------------------------------------------------------------------
-- 4. public.dishes — Read-Only SELECT for Clients, Writes {service_role} Only
-- ------------------------------------------------------------------------------
ALTER TABLE public.dishes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "app_manage_dishes" ON public.dishes;
DROP POLICY IF EXISTS "staff_manage_dishes" ON public.dishes;
DROP POLICY IF EXISTS "public_read_dishes" ON public.dishes;
DROP POLICY IF EXISTS "service_manage_dishes" ON public.dishes;
DROP POLICY IF EXISTS "service_role_manage_dishes" ON public.dishes;

REVOKE ALL ON TABLE public.dishes FROM PUBLIC;
REVOKE ALL ON TABLE public.dishes FROM anon;
REVOKE ALL ON TABLE public.dishes FROM authenticated;
GRANT SELECT ON TABLE public.dishes TO anon, authenticated;
GRANT ALL ON TABLE public.dishes TO service_role;

CREATE POLICY "public_read_dishes" ON public.dishes
  FOR SELECT TO anon, authenticated
  USING (true);

CREATE POLICY "service_role_manage_dishes" ON public.dishes
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- ------------------------------------------------------------------------------
-- 5. public.categories — Read-Only SELECT for Clients, Writes {service_role} Only
-- ------------------------------------------------------------------------------
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "app_manage_categories" ON public.categories;
DROP POLICY IF EXISTS "staff_manage_categories" ON public.categories;
DROP POLICY IF EXISTS "public_read_categories" ON public.categories;
DROP POLICY IF EXISTS "service_manage_categories" ON public.categories;
DROP POLICY IF EXISTS "service_role_manage_categories" ON public.categories;

REVOKE ALL ON TABLE public.categories FROM PUBLIC;
REVOKE ALL ON TABLE public.categories FROM anon;
REVOKE ALL ON TABLE public.categories FROM authenticated;
GRANT SELECT ON TABLE public.categories TO anon, authenticated;
GRANT ALL ON TABLE public.categories TO service_role;

CREATE POLICY "public_read_categories" ON public.categories
  FOR SELECT TO anon, authenticated
  USING (true);

CREATE POLICY "service_role_manage_categories" ON public.categories
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- ------------------------------------------------------------------------------
-- 6. public.store_settings — Read-Only Storefront Config (Hide riders_roster)
-- ------------------------------------------------------------------------------
ALTER TABLE public.store_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "app_manage_store_settings" ON public.store_settings;
DROP POLICY IF EXISTS "staff_manage_store_settings" ON public.store_settings;
DROP POLICY IF EXISTS "public_read_store_settings" ON public.store_settings;
DROP POLICY IF EXISTS "service_manage_store_settings" ON public.store_settings;
DROP POLICY IF EXISTS "service_role_manage_store_settings" ON public.store_settings;

REVOKE ALL ON TABLE public.store_settings FROM PUBLIC;
REVOKE ALL ON TABLE public.store_settings FROM anon;
REVOKE ALL ON TABLE public.store_settings FROM authenticated;
GRANT SELECT ON TABLE public.store_settings TO anon, authenticated;
GRANT ALL ON TABLE public.store_settings TO service_role;

CREATE POLICY "public_read_store_settings" ON public.store_settings
  FOR SELECT TO anon, authenticated
  USING (id <> 'riders_roster');

CREATE POLICY "service_role_manage_store_settings" ON public.store_settings
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- ------------------------------------------------------------------------------
-- 7. Function Security Advisor Lockdown (verify_rider_pin)
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'verify_rider_pin'
  ) THEN
    REVOKE ALL ON FUNCTION public.verify_rider_pin(text) FROM PUBLIC;
    REVOKE EXECUTE ON FUNCTION public.verify_rider_pin(text) FROM anon;
    REVOKE EXECUTE ON FUNCTION public.verify_rider_pin(text) FROM authenticated;
    GRANT EXECUTE ON FUNCTION public.verify_rider_pin(text) TO service_role;
  END IF;
END $$;

COMMIT;
