-- ============================================================================
-- SAVERA PARADISE — SUPABASE MIGRATION 30
-- Dish Food Detail Options (Spice, Sauce/Dip, Ingredients Controls)
-- ============================================================================
-- 1. Adds nullable JSONB column public.dishes.detail_options so Menu Settings
--    can toggle Spice Level, Sauce/Dip, and Ingredients buttons (Auto/Show/Hide)
--    and customize option pills per dish.
-- 2. Non-blocking DDL (nullable column with DEFAULT NULL; safe zero rewrite).
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

ALTER TABLE public.dishes
  ADD COLUMN IF NOT EXISTS detail_options JSONB DEFAULT NULL;

RESET lock_timeout;

COMMIT;
