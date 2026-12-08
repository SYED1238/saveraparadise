/**
 * Cloudflare Pages Function: Web Push Subscription Endpoint
 * GET    /api/push-subscribe -> Returns { enabled, publicKey }
 * POST   /api/push-subscribe -> Validates & upserts subscription into public.push_subscriptions
 * DELETE /api/push-subscribe -> Removes subscription by endpoint
 *
 * Dual-API parity implementation of api/push-subscribe.js.
 */
import { hydrateEnv, isOriginAllowed, jsonResponse, getClientIp } from './_adapter.js';
import { verifyAdminToken } from './_auth.js';
import {
  MAX_PUSH_SUBSCRIBE_BODY_BYTES,
  getVapidConfig,
  isWebPushConfigured,
  upsertPushSubscription,
  deletePushSubscriptionByEndpoint,
  checkPushSubscribeRateLimit,
  recordPushSubscribeRateLimit,
  authorizePushSubscriptionBinding
} from './_webPush.js';

export async function onRequest(context) {
  hydrateEnv(context);
  const { request, env } = context;
  const origin = request.headers.get('origin');

  const corsHeaders = new Headers();
  corsHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (origin && isOriginAllowed(origin)) {
    corsHeaders.set('Access-Control-Allow-Origin', origin);
    corsHeaders.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    corsHeaders.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token');
    corsHeaders.set('Access-Control-Allow-Credentials', 'true');
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const sb = env?.__testSupabaseClient || null;
  const fetchFn = env?.__testFetchFn || null;

  try {
    if (request.method === 'GET') {
      const cfg = getVapidConfig(env);
      return jsonResponse(
        {
          enabled: Boolean(cfg.enabled),
          publicKey: cfg.enabled ? cfg.publicKey : null
        },
        200,
        Object.fromEntries(corsHeaders.entries())
      );
    }

    if (request.method === 'POST' || request.method === 'DELETE') {
      const clientIp = getClientIp(request) || 'unknown';
      const rl = checkPushSubscribeRateLimit(clientIp);
      if (!rl.allowed) {
        corsHeaders.set('Retry-After', String(rl.retryAfterSeconds));
        return jsonResponse(
          { ok: false, error: 'Too many push subscription requests. Please try again shortly.' },
          429,
          Object.fromEntries(corsHeaders.entries())
        );
      }
      recordPushSubscribeRateLimit(clientIp);

      const contentLength = Number(request.headers.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > MAX_PUSH_SUBSCRIBE_BODY_BYTES) {
        return jsonResponse(
          { ok: false, error: `Payload too large (max ${MAX_PUSH_SUBSCRIBE_BODY_BYTES} bytes)` },
          413,
          Object.fromEntries(corsHeaders.entries())
        );
      }
    }

    let body = {};
    try {
      const rawText = await request.text();
      if (rawText) {
        const byteLen = new TextEncoder().encode(rawText).byteLength;
        if (byteLen > MAX_PUSH_SUBSCRIBE_BODY_BYTES) {
          return jsonResponse(
            { ok: false, error: `Payload too large (max ${MAX_PUSH_SUBSCRIBE_BODY_BYTES} bytes)` },
            413,
            Object.fromEntries(corsHeaders.entries())
          );
        }
        if (rawText.trim()) {
          body = JSON.parse(rawText);
        }
      }
    } catch {
      return jsonResponse({ error: 'Malformed JSON payload' }, 400, Object.fromEntries(corsHeaders.entries()));
    }
    body = body && typeof body === 'object' ? body : {};

    if (request.method === 'POST') {
      const subscription = body.subscription ?? (body.endpoint ? body : null);
      if (!subscription || typeof subscription !== 'object') {
        return jsonResponse(
          { error: 'Valid push subscription object is required' },
          400,
          Object.fromEntries(corsHeaders.entries())
        );
      }

      const staffAuth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
      const isStaffAuthorized = Boolean(staffAuth && staffAuth.valid);
      let accessToken = '';
      if (!isStaffAuthorized) {
        const rawAuth = request.headers.get('authorization') || request.headers.get('Authorization') || '';
        const bearerMatch = rawAuth.match(/^Bearer\s+(.+)$/i);
        if (bearerMatch) {
          accessToken = bearerMatch[1].trim();
        }
      }

      const authz = await authorizePushSubscriptionBinding({
        orderId: body.orderId ?? body.order_id ?? '',
        customerPhone: body.customerPhone ?? body.customer_phone ?? '',
        trackingToken: body.trackingToken ?? body.tracking_token ?? '',
        accessToken,
        isStaffAuthorized,
        env,
        sb,
        fetchFn
      });
      if (!authz.authorized) {
        return jsonResponse(
          { ok: false, error: authz.error || 'Unauthorized push subscription binding' },
          authz.status || 403,
          Object.fromEntries(corsHeaders.entries())
        );
      }

      const result = await upsertPushSubscription({
        subscription,
        orderId: authz.orderId,
        customerPhone: authz.customerPhone,
        userAgent: request.headers.get('user-agent') || body.userAgent || '',
        env,
        sb,
        fetchFn
      });

      if (!result.ok) {
        return jsonResponse(
          {
            ok: false,
            error: result.error || 'Failed to register push subscription'
          },
          result.status || 400,
          Object.fromEntries(corsHeaders.entries())
        );
      }

      return jsonResponse(
        {
          ok: true,
          enabled: isWebPushConfigured(env),
          orderId: result.record?.order_id || null
        },
        200,
        Object.fromEntries(corsHeaders.entries())
      );
    }

    if (request.method === 'DELETE') {
      const parsedUrl = new URL(request.url, 'https://saveraparadise.foodbliz.in');
      const endpoint = body.endpoint || parsedUrl.searchParams.get('endpoint') || '';
      const result = await deletePushSubscriptionByEndpoint(endpoint, { env, sb, fetchFn });
      if (!result.ok) {
        return jsonResponse(
          {
            ok: false,
            error: result.error || 'Failed to delete push subscription'
          },
          result.status || 400,
          Object.fromEntries(corsHeaders.entries())
        );
      }

      return jsonResponse(
        {
          ok: true,
          deleted: true
        },
        200,
        Object.fromEntries(corsHeaders.entries())
      );
    }

    corsHeaders.set('Allow', 'GET, POST, DELETE, OPTIONS');
    return jsonResponse({ error: 'Method Not Allowed' }, 405, Object.fromEntries(corsHeaders.entries()));
  } catch (err) {
    console.error('[CF PushSubscribe] Error:', err?.message || err);
    return jsonResponse(
      { error: 'Failed to process push subscription request' },
      500,
      Object.fromEntries(corsHeaders.entries())
    );
  }
}
