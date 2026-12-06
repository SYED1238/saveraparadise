-- ============================================================================
-- SAVERA PARADISE — SUPABASE MIGRATION 24
-- Extended Dual-Dot Delivery Distance & COD Distance Cutoff Limits for Corners
-- ============================================================================
-- 1. Adds nullable/defaulted columns on public.corners so Outside Corners can
--    optionally define independent Dual-Dot delivery zones, extended per-km
--    charges, and COD distance cutoffs for Corner-Only orders.
-- 2. When custom_delivery_rules_enabled is FALSE (default), Outside Corners
--    inherit the Main Kitchen distance & COD limits (measured from Corner GPS).
-- 3. Non-blocking metadata-only DDL (Postgres 11+).
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

ALTER TABLE public.corners
  ADD COLUMN IF NOT EXISTS custom_delivery_rules_enabled BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.corners
  ADD COLUMN IF NOT EXISTS delivery_base_radius_km NUMERIC DEFAULT NULL;

ALTER TABLE public.corners
  ADD COLUMN IF NOT EXISTS delivery_max_radius_km NUMERIC DEFAULT NULL;

ALTER TABLE public.corners
  ADD COLUMN IF NOT EXISTS delivery_extra_per_km_fee NUMERIC DEFAULT NULL;

ALTER TABLE public.corners
  ADD COLUMN IF NOT EXISTS cod_distance_limit_enabled BOOLEAN DEFAULT NULL;

ALTER TABLE public.corners
  ADD COLUMN IF NOT EXISTS cod_max_distance_km NUMERIC DEFAULT NULL;

COMMIT;
