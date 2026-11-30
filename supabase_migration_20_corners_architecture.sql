-- ============================================================================
-- SAVERA PARADISE — SUPABASE MIGRATION 20
-- Personal & Outside Corners Architecture, Two-Price Model & Payout Ledger
-- ============================================================================
-- 1. Creates public.corners (personal/inside & outside partner counters)
-- 2. Creates public.corner_dish_pricing (isolated corner_price + owner_markup;
--    never exposed to anon storefront browsers)
-- 3. Creates public.corner_payouts (immutable manual Owner settlement ledger)
-- 4. Adds nullable/defaulted columns on categories, dishes, and orders
-- 5. Enables strict RLS on all new tables (service_role only; zero anon/public access)
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

-- 1. Corners master registry
CREATE TABLE IF NOT EXISTS public.corners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  emoji TEXT DEFAULT '🏪',
  image TEXT DEFAULT '',
  location_label TEXT DEFAULT '',
  corner_type TEXT NOT NULL DEFAULT 'outside',
  pin_salt TEXT DEFAULT NULL,
  pin_hash TEXT DEFAULT NULL,
  is_enabled_by_kitchen BOOLEAN NOT NULL DEFAULT TRUE,
  is_open_by_corner BOOLEAN NOT NULL DEFAULT TRUE,
  lat NUMERIC DEFAULT NULL,
  lng NUMERIC DEFAULT NULL,
  address_label TEXT DEFAULT '',
  handover_mode TEXT NOT NULL DEFAULT 'auto',
  corner_only_delivery_mode TEXT NOT NULL DEFAULT 'free',
  corner_only_delivery_fee NUMERIC NOT NULL DEFAULT 0,
  offers_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  promo_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  promo_code TEXT DEFAULT NULL,
  promo_max_percent NUMERIC DEFAULT NULL,
  promo_max_amount NUMERIC DEFAULT NULL,
  coupon_bearer_mode TEXT NOT NULL DEFAULT 'savera',
  dynamic_pricing_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  dynamic_pricing_min_order NUMERIC DEFAULT NULL,
  dynamic_pricing_discount_pct NUMERIC DEFAULT NULL,
  default_software_fee NUMERIC NOT NULL DEFAULT 0,
  sort_order INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT chk_corners_type CHECK (corner_type IN ('personal', 'outside')),
  CONSTRAINT chk_corners_handover_mode CHECK (handover_mode IN ('auto', 'always_savera', 'always_direct')),
  CONSTRAINT chk_corners_delivery_mode CHECK (corner_only_delivery_mode IN ('free', 'fixed', 'rider_distance')),
  CONSTRAINT chk_corners_coupon_bearer_mode CHECK (coupon_bearer_mode IN ('savera', 'split_50_50', 'corner'))
);

ALTER TABLE public.corners ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_manage_corners" ON public.corners;
REVOKE ALL ON TABLE public.corners FROM anon;
REVOKE ALL ON TABLE public.corners FROM authenticated;
REVOKE ALL ON TABLE public.corners FROM public;
GRANT ALL ON TABLE public.corners TO service_role;

CREATE POLICY "service_role_manage_corners" ON public.corners
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- 2. Isolated Outside Corner dish pricing (corner base price + owner cut)
CREATE TABLE IF NOT EXISTS public.corner_dish_pricing (
  dish_id TEXT PRIMARY KEY REFERENCES public.dishes(id) ON DELETE CASCADE,
  corner_id TEXT NOT NULL REFERENCES public.corners(id) ON DELETE CASCADE,
  corner_price NUMERIC NOT NULL,
  owner_markup NUMERIC NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.corner_dish_pricing ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_manage_corner_dish_pricing" ON public.corner_dish_pricing;
REVOKE ALL ON TABLE public.corner_dish_pricing FROM anon;
REVOKE ALL ON TABLE public.corner_dish_pricing FROM authenticated;
REVOKE ALL ON TABLE public.corner_dish_pricing FROM public;
GRANT ALL ON TABLE public.corner_dish_pricing TO service_role;

CREATE POLICY "service_role_manage_corner_dish_pricing" ON public.corner_dish_pricing
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- 3. Immutable manual settlement ledger for Outside Corners
CREATE TABLE IF NOT EXISTS public.corner_payouts (
  id TEXT PRIMARY KEY,
  corner_id TEXT NOT NULL REFERENCES public.corners(id) ON DELETE RESTRICT,
  period_from BIGINT DEFAULT NULL,
  period_to BIGINT DEFAULT NULL,
  order_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  order_count INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0,
  corner_gross_sales NUMERIC NOT NULL DEFAULT 0,
  coupon_deduction NUMERIC NOT NULL DEFAULT 0,
  net_corner_share NUMERIC NOT NULL DEFAULT 0,
  owner_markup_earned NUMERIC NOT NULL DEFAULT 0,
  software_fee NUMERIC NOT NULL DEFAULT 0,
  net_paid NUMERIC NOT NULL DEFAULT 0,
  payment_method TEXT DEFAULT 'manual',
  notes TEXT DEFAULT '',
  paid_by TEXT DEFAULT 'owner',
  paid_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.corner_payouts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_manage_corner_payouts" ON public.corner_payouts;
REVOKE ALL ON TABLE public.corner_payouts FROM anon;
REVOKE ALL ON TABLE public.corner_payouts FROM authenticated;
REVOKE ALL ON TABLE public.corner_payouts FROM public;
GRANT ALL ON TABLE public.corner_payouts TO service_role;

CREATE POLICY "service_role_manage_corner_payouts" ON public.corner_payouts
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- 4. Extend public.categories
ALTER TABLE public.categories ADD COLUMN IF NOT EXISTS corner_id TEXT DEFAULT NULL;

-- 5. Extend public.dishes
ALTER TABLE public.dishes ADD COLUMN IF NOT EXISTS corner_id TEXT DEFAULT NULL;
ALTER TABLE public.dishes ADD COLUMN IF NOT EXISTS stock_out_mode TEXT DEFAULT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_dishes_stock_out_mode'
      AND conrelid = 'public.dishes'::regclass
  ) THEN
    ALTER TABLE public.dishes
      ADD CONSTRAINT chk_dishes_stock_out_mode
      CHECK (stock_out_mode IS NULL OR stock_out_mode IN ('today', 'manual'));
  END IF;
END $$;

-- 6. Extend public.orders
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS order_scope TEXT DEFAULT 'main_only';
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS corner_statuses JSONB DEFAULT NULL;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS pickup_location_type TEXT DEFAULT 'savera_main';
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS pickup_corner_id TEXT DEFAULT NULL;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS settled_corners JSONB DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_orders_order_scope'
      AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT chk_orders_order_scope
      CHECK (order_scope IS NULL OR order_scope IN ('main_only', 'mixed', 'outside_only'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_orders_pickup_location_type'
      AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT chk_orders_pickup_location_type
      CHECK (pickup_location_type IS NULL OR pickup_location_type IN ('savera_main', 'outside_corner', 'multi_corner'));
  END IF;
END $$;

-- 7. Supporting indexes
CREATE INDEX IF NOT EXISTS idx_categories_corner_id ON public.categories(corner_id);
CREATE INDEX IF NOT EXISTS idx_dishes_corner_id ON public.dishes(corner_id);
CREATE INDEX IF NOT EXISTS idx_corner_dish_pricing_corner_id ON public.corner_dish_pricing(corner_id);
CREATE INDEX IF NOT EXISTS idx_orders_order_scope ON public.orders(order_scope);
CREATE INDEX IF NOT EXISTS idx_corner_payouts_corner_id ON public.corner_payouts(corner_id, paid_at DESC);

RESET lock_timeout;

COMMIT;
