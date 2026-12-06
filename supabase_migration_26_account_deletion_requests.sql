-- ============================================================================
-- SAVERA PARADISE — SUPABASE MIGRATION 26
-- Google Play-Compliant Account Deletion Requests Registry
-- ============================================================================
-- 1. Creates public.account_deletion_requests to track self-service web
--    deletion verification tokens and phone-based support deletion requests
--    submitted via https://saveraparadise.foodbliz.in/delete-account.html.
-- 2. Strictly locked down via RLS (service_role only; zero anon/authenticated/
--    public access) so customer emails and phone numbers are never exposed.
-- ============================================================================

BEGIN;

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.account_deletion_requests (
  request_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending_verification',
  user_id TEXT DEFAULT NULL,
  email TEXT DEFAULT NULL,
  phone TEXT DEFAULT NULL,
  reason TEXT DEFAULT NULL,
  source TEXT NOT NULL DEFAULT 'web_form',
  requested_at BIGINT NOT NULL,
  completed_at BIGINT DEFAULT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT chk_account_deletion_status CHECK (
    status IN ('pending_verification', 'pending_support_review', 'completed', 'cancelled')
  ),
  CONSTRAINT chk_account_deletion_source CHECK (
    source IN ('in_app', 'web_form', 'web_verified')
  )
);

CREATE INDEX IF NOT EXISTS idx_account_deletion_requests_status_requested_at
  ON public.account_deletion_requests (status, requested_at DESC);

ALTER TABLE public.account_deletion_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_manage_account_deletion_requests" ON public.account_deletion_requests;
REVOKE ALL ON TABLE public.account_deletion_requests FROM anon;
REVOKE ALL ON TABLE public.account_deletion_requests FROM authenticated;
REVOKE ALL ON TABLE public.account_deletion_requests FROM public;
GRANT ALL ON TABLE public.account_deletion_requests TO service_role;

CREATE POLICY "service_role_manage_account_deletion_requests" ON public.account_deletion_requests
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

RESET lock_timeout;

COMMIT;
