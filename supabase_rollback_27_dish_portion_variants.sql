-- ---------------------------------------------------------------------------
-- ROLLBACK 27: Remove portion_variants column from public.dishes
-- ---------------------------------------------------------------------------

BEGIN;

ALTER TABLE public.dishes
  DROP COLUMN IF EXISTS portion_variants;

COMMIT;
