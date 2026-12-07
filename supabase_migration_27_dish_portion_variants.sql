-- ============================================================================
-- SAVERA PARADISE — SUPABASE MIGRATION 27
-- Dish Half / Full Portion Variants Support
-- ============================================================================
-- 1. Adds nullable JSONB column public.dishes.portion_variants so a single menu
--    card can define Half & Full prices, regular/strike prices, per-portion
--    stock flags, and optional reversible legacy pair backup metadata.
-- 2. Non-blocking DDL (nullable column with DEFAULT NULL; safe zero rewrite).
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

ALTER TABLE public.dishes
  ADD COLUMN IF NOT EXISTS portion_variants JSONB DEFAULT NULL;

RESET lock_timeout;

COMMIT;
