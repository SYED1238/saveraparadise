-- ============================================================================
-- ROLLBACK 26: Drop public.account_deletion_requests
-- ============================================================================

BEGIN;

DROP POLICY IF EXISTS "service_role_manage_account_deletion_requests" ON public.account_deletion_requests;
DROP TABLE IF EXISTS public.account_deletion_requests;

COMMIT;
