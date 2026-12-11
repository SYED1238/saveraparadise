-- ============================================================================
-- SAVERA PARADISE — SUPABASE MIGRATION 31
-- RLS InitPlan Performance Optimization on public.user_addresses
-- ============================================================================
-- Wraps auth.uid() in (SELECT auth.uid()) inside authenticated_manage_own_addresses
-- so Postgres evaluates auth.uid() once per statement (InitPlan) rather than per row,
-- resolving the Supabase Performance Advisor auth_rls_initplan warning cleanly.
-- Safe, transactional, non-blocking policy swap with 2s lock timeout guard.
-- ============================================================================

SET lock_timeout = '2s';

BEGIN;

DROP POLICY IF EXISTS "authenticated_manage_own_addresses" ON public.user_addresses;

CREATE POLICY "authenticated_manage_own_addresses" ON public.user_addresses
  FOR ALL TO authenticated
  USING ((SELECT auth.uid()) IS NOT NULL AND (SELECT auth.uid())::text = user_id)
  WITH CHECK ((SELECT auth.uid()) IS NOT NULL AND (SELECT auth.uid())::text = user_id);

COMMIT;

RESET lock_timeout;
