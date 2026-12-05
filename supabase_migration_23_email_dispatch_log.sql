-- ============================================================================
-- SAVERA PARADISE — SUPABASE MIGRATION 23
-- Resend Email Dispatch & Idempotency Log (7-Day Welcome Throttle & Order Receipts)
-- ============================================================================
-- 1. Creates public.email_dispatch_log to enforce:
--    - Weekly cooldown (at most 1 welcome email per 7 days per user/email)
--    - Idempotent delivery of order_confirmed, payment_receipt, and
--      order_delivered_invoice emails (preventing duplicate webhook/retry sends)
-- 2. Strictly locked down via RLS (service_role only; zero anon/authenticated access)
--    so customer emails and dispatch metadata are never exposed to browsers.
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.email_dispatch_log (
  dispatch_key TEXT PRIMARY KEY,
  email_type TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  user_id TEXT DEFAULT NULL,
  order_id TEXT DEFAULT NULL,
  resend_email_id TEXT DEFAULT NULL,
  send_count INTEGER NOT NULL DEFAULT 1,
  last_sent_at BIGINT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT chk_email_dispatch_type CHECK (
    email_type IN ('welcome', 'order_confirmed', 'payment_receipt', 'order_delivered_invoice', 'custom')
  )
);

CREATE INDEX IF NOT EXISTS idx_email_dispatch_log_recipient_type
  ON public.email_dispatch_log (recipient_email, email_type);

CREATE INDEX IF NOT EXISTS idx_email_dispatch_log_order_id
  ON public.email_dispatch_log (order_id)
  WHERE order_id IS NOT NULL;

ALTER TABLE public.email_dispatch_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_manage_email_dispatch_log" ON public.email_dispatch_log;
REVOKE ALL ON TABLE public.email_dispatch_log FROM anon;
REVOKE ALL ON TABLE public.email_dispatch_log FROM authenticated;
REVOKE ALL ON TABLE public.email_dispatch_log FROM public;
GRANT ALL ON TABLE public.email_dispatch_log TO service_role;

CREATE POLICY "service_role_manage_email_dispatch_log" ON public.email_dispatch_log
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

RESET lock_timeout;

COMMIT;
