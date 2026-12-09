-- ============================================================================
-- ROLLBACK 30: Remove detail_options column from public.dishes
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

ALTER TABLE public.dishes
  DROP COLUMN IF EXISTS detail_options;

RESET lock_timeout;

COMMIT;
