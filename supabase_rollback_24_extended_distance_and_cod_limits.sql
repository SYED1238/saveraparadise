-- ============================================================================
-- Rollback 24: Remove Dual-Dot Extended Distance & COD Limit columns from corners
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

ALTER TABLE public.corners DROP COLUMN IF EXISTS cod_max_distance_km;
ALTER TABLE public.corners DROP COLUMN IF EXISTS cod_distance_limit_enabled;
ALTER TABLE public.corners DROP COLUMN IF EXISTS delivery_extra_per_km_fee;
ALTER TABLE public.corners DROP COLUMN IF EXISTS delivery_max_radius_km;
ALTER TABLE public.corners DROP COLUMN IF EXISTS delivery_base_radius_km;
ALTER TABLE public.corners DROP COLUMN IF EXISTS custom_delivery_rules_enabled;

COMMIT;
