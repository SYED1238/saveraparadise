/**
 * Cloudflare Pages Function: Customer Account Deletion Endpoint
 * POST /api/delete-account
 *
 * Dual-API parity implementation of api/delete-account.js for Cloudflare
 * Pages Functions & Cloudflare Workers Static Assets.
 */
import { hydrateEnv, isOriginAllowed, jsonResponse, getClientIp } from './_adapter.js';
import {
  verifySupabaseCustomerSession,
  executeCustomerDataDeletion,
  submitWebAccountDeletionRequest,
  confirmWebAccountDeletion,
  checkWebDeletionRateLimit,
  recordWebDeletionRateLimit
} from './_accountDeletion.js';

export async function onRequest(context) {
  hydrateEnv(context);
  const { request, env } = context;
  const origin = request.headers.get('origin');

  const corsHeaders = new Headers();
  if (origin && isOriginAllowed(origin)) {
    corsHeaders.set('Access-Control-Allow-Origin', origin);
    corsHeaders.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    corsHeaders.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    corsHeaders.set('Access-Control-Allow-Credentials', 'true');
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method !== 'POST') {
    corsHeaders.set('Allow', 'POST, OPTIONS');
    return jsonResponse({ error: 'Method Not Allowed' }, 405, Object.fromEntries(corsHeaders.entries()));
  }

  try {
    let body = {};
    try {
      const rawText = await request.text();
      if (rawText) {
        body = JSON.parse(rawText);
      }
    } catch {
      return jsonResponse({ error: 'Malformed JSON payload' }, 400, Object.fromEntries(corsHeaders.entries()));
    }
    body = body && typeof body === 'object' ? body : {};

    const action = String(body.action || 'delete_authenticated_account').trim();
    const sb = env?.__testSupabaseClient || null;
    const fetchFn = env?.__testFetchFn || null;

    if (action === 'web_request') {
      const clientIp = getClientIp(request) || 'unknown';
      const rl = checkWebDeletionRateLimit(clientIp);
      if (!rl.allowed) {
        corsHeaders.set('Retry-After', String(rl.retryAfterSeconds));
        return jsonResponse(
          { error: 'Too many deletion requests from this IP. Please try again later or email motionauralis@gmail.com.' },
          429,
          Object.fromEntries(corsHeaders.entries())
        );
      }
      recordWebDeletionRateLimit(clientIp);
      const result = await submitWebAccountDeletionRequest({
        email: body.email,
        phone: body.phone,
        reason: body.reason,
        confirm: body.confirm === true || body.confirmDeletion === true,
        clientIp,
        env,
        sb,
        fetchFn
      });
      return jsonResponse(result, result.status || (result.success ? 200 : 400), Object.fromEntries(corsHeaders.entries()));
    }

    if (action === 'confirm_web_deletion') {
      const result = await confirmWebAccountDeletion({
        token: body.token || body.verifyToken,
        confirm: body.confirm === true || body.confirmDeletion === true,
        env,
        sb,
        fetchFn
      });
      return jsonResponse(result, result.status || (result.success ? 200 : 400), Object.fromEntries(corsHeaders.entries()));
    }

    if (action !== 'delete_authenticated_account' && action !== 'delete_account') {
      return jsonResponse({ error: `Unknown action: ${action}` }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    const authHeader = request.headers.get('authorization') || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch) {
      return jsonResponse({ error: 'Unauthorized: Bearer customer session token required' }, 401, Object.fromEntries(corsHeaders.entries()));
    }

    const sessionCheck = await verifySupabaseCustomerSession(bearerMatch[1], env, fetchFn);
    if (!sessionCheck.valid || !sessionCheck.user) {
      return jsonResponse({ error: sessionCheck.error || 'Unauthorized customer session' }, 401, Object.fromEntries(corsHeaders.entries()));
    }

    const confirmed = body.confirm === true || body.confirmDeletion === true;
    if (!confirmed) {
      return jsonResponse({ error: 'Explicit account deletion confirmation is required' }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    const user = sessionCheck.user;
    const result = await executeCustomerDataDeletion({
      userId: user.id,
      email: user.email || '',
      verifiedPhone: user.phone || '',
      env,
      sb,
      fetchFn,
      sendConfirmationEmail: true
    });

    return jsonResponse(result, result.status || (result.success ? 200 : 500), Object.fromEntries(corsHeaders.entries()));
  } catch (err) {
    console.error('[DeleteAccount] Error:', err?.message || err);
    return jsonResponse({ error: 'Failed to process account deletion request' }, 500, Object.fromEntries(corsHeaders.entries()));
  }
}
