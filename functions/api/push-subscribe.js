/**
 * Cloudflare Pages Function: Web Push Subscription Endpoint
 * GET    /api/push-subscribe -> Returns { enabled, publicKey }
 * POST   /api/push-subscribe -> Validates & upserts subscription into public.push_subscriptions
 * DELETE /api/push-subscribe -> Removes subscription by endpoint
 *
 * Dual-API parity implementation of api/push-subscribe.js.
 */
import { hydrateEnv, isOriginAllowed, jsonResponse } from './_adapter.js';
import {
  getVapidConfig,
  isWebPushConfigured,
  upsertPushSubscription,
  deletePushSubscriptionByEndpoint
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
    corsHeaders.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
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

    let body = {};
    try {
      const rawText = await request.text();
      if (rawText && rawText.trim()) {
        body = JSON.parse(rawText);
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

      const result = await upsertPushSubscription({
        subscription,
        orderId: body.orderId ?? body.order_id ?? '',
        customerPhone: body.customerPhone ?? body.customer_phone ?? '',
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
