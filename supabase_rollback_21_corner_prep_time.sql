-- ============================================================================
-- Rollback 21: Remove prep_min_mins / prep_max_mins from public.corners
-- ============================================================================

ALTER TABLE public.corners DROP COLUMN IF EXISTS prep_max_mins;
ALTER TABLE public.corners DROP COLUMN IF EXISTS prep_min_mins;
