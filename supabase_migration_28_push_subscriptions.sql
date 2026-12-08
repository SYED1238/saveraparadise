-- ============================================================================
-- SAVERA PARADISE — SUPABASE MIGRATION 28
-- Live Lock-Screen Order Tracking Web Push Subscriptions
-- ============================================================================
-- 1. Creates public.push_subscriptions to store browser/PWA Web Push endpoints,
--    P-256 ECDH encryption keys, and linked order/customer identifiers.
-- 2. Indexes customer_phone and order_id for fast stage-transition fanout.
-- 3. Enables strict RLS (zero anon/authenticated/public access; service_role
--    only) so subscriber endpoints and phone numbers are never exposed.
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint TEXT UNIQUE NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  customer_phone TEXT DEFAULT NULL,
  order_id TEXT DEFAULT NULL,
  user_agent TEXT DEFAULT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_customer_phone
  ON public.push_subscriptions (customer_phone);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_order_id
  ON public.push_subscriptions (order_id);

ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_manage_push_subscriptions" ON public.push_subscriptions;
REVOKE ALL ON TABLE public.push_subscriptions FROM anon;
REVOKE ALL ON TABLE public.push_subscriptions FROM authenticated;
REVOKE ALL ON TABLE public.push_subscriptions FROM public;
GRANT ALL ON TABLE public.push_subscriptions TO service_role;

CREATE POLICY "service_role_manage_push_subscriptions" ON public.push_subscriptions
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

RESET lock_timeout;

COMMIT;
