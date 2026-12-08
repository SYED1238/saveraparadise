-- ============================================================================
-- ROLLBACK 28: Drop public.push_subscriptions
-- ============================================================================

BEGIN;

DROP POLICY IF EXISTS "service_role_manage_push_subscriptions" ON public.push_subscriptions;
DROP INDEX IF EXISTS public.idx_push_subscriptions_order_id;
DROP INDEX IF EXISTS public.idx_push_subscriptions_customer_phone;
DROP TABLE IF EXISTS public.push_subscriptions;

COMMIT;
