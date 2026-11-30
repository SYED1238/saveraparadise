-- ============================================================================
-- SAVERA PARADISE — SUPABASE ROLLBACK 20
-- Cleanly reverses Migration 20 (Personal & Outside Corners Architecture)
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

-- 1. Drop supporting indexes
DROP INDEX IF EXISTS public.idx_corner_payouts_corner_id;
DROP INDEX IF EXISTS public.idx_orders_order_scope;
DROP INDEX IF EXISTS public.idx_corner_dish_pricing_corner_id;
DROP INDEX IF EXISTS public.idx_dishes_corner_id;
DROP INDEX IF EXISTS public.idx_categories_corner_id;

-- 2. Drop constraints and columns on public.orders
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS chk_orders_pickup_location_type;
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS chk_orders_order_scope;
ALTER TABLE public.orders DROP COLUMN IF EXISTS settled_corners;
ALTER TABLE public.orders DROP COLUMN IF EXISTS pickup_corner_id;
ALTER TABLE public.orders DROP COLUMN IF EXISTS pickup_location_type;
ALTER TABLE public.orders DROP COLUMN IF EXISTS corner_statuses;
ALTER TABLE public.orders DROP COLUMN IF EXISTS order_scope;

-- 3. Drop constraint and columns on public.dishes
ALTER TABLE public.dishes DROP CONSTRAINT IF EXISTS chk_dishes_stock_out_mode;
ALTER TABLE public.dishes DROP COLUMN IF EXISTS stock_out_mode;
ALTER TABLE public.dishes DROP COLUMN IF EXISTS corner_id;

-- 4. Drop column on public.categories
ALTER TABLE public.categories DROP COLUMN IF EXISTS corner_id;

-- 5. Drop corner tables in dependency order
DROP TABLE IF EXISTS public.corner_payouts;
DROP TABLE IF EXISTS public.corner_dish_pricing;
DROP TABLE IF EXISTS public.corners;

RESET lock_timeout;

COMMIT;
