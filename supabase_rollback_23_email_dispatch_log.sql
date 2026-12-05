-- ============================================================================
-- SAVERA PARADISE — SUPABASE ROLLBACK 23
-- Cleanly reverses Migration 23 (Resend Email Dispatch & Idempotency Log)
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

DROP POLICY IF EXISTS "service_role_manage_email_dispatch_log" ON public.email_dispatch_log;
DROP INDEX IF EXISTS public.idx_email_dispatch_log_order_id;
DROP INDEX IF EXISTS public.idx_email_dispatch_log_recipient_type;
DROP TABLE IF EXISTS public.email_dispatch_log;

RESET lock_timeout;

COMMIT;
