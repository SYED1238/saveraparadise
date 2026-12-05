-- ============================================================================
-- Migration 21: Add nullable prep_min_mins / prep_max_mins to public.corners
-- ============================================================================
-- Stores optional Corner-level preparing time window in minutes (0 = Instant,
-- up to 240 mins). NULL indicates the corner inherits Main Kitchen Hours
-- Preparing Time by default.
-- Non-blocking DDL (Postgres 11+ metadata-only with DEFAULT NULL).
-- ============================================================================

ALTER TABLE public.corners ADD COLUMN IF NOT EXISTS prep_min_mins INTEGER DEFAULT NULL;
ALTER TABLE public.corners ADD COLUMN IF NOT EXISTS prep_max_mins INTEGER DEFAULT NULL;
