/**
 * Serverless API: Web Push Subscription Endpoint (Node / Vercel / Vite Dev)
 * GET    /api/push-subscribe -> Returns { enabled, publicKey }
 * POST   /api/push-subscribe -> Validates & upserts subscription into public.push_subscriptions
 * DELETE /api/push-subscribe -> Removes subscription by endpoint
 */
import {
  getVapidConfig,
  isWebPushConfigured,
  upsertPushSubscription,
  deletePushSubscriptionByEndpoint
} from './_webPush.js';

const ALLOWED_ORIGINS = [
  'https://foodbliz.in',
  'https://www.foodbliz.in',
  'https://saveraparadise.com',
  'https://www.saveraparadise.com',
  'http://localhost:5173',
  'http://localhost:4173',
  'http://127.0.0.1:5173',
  'http://localhost:3000',
  'http://localhost:8788'
];

function isOriginAllowed(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase();
    if (host === 'saveraparadise.com' || host.endsWith('.saveraparadise.com')) return true;
    if (host === 'foodbliz.in' || host.endsWith('.foodbliz.in')) return true;
    if (host === 'saveraparadise.vercel.app' || (host.startsWith('saveraparadise-') && host.endsWith('.vercel.app'))) return true;
    if (host === 'saveraparadise.pages.dev' || host.endsWith('.saveraparadise.pages.dev')) return true;
    if (host === 'localhost' || host === '127.0.0.1') return true;
  } catch {}
  return false;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  const origin = req.headers?.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const env = req.__testEnv || process.env;
  const sb = req.__testSupabaseClient || null;
  const fetchFn = req.__testFetchFn || null;

  try {
    if (req.method === 'GET') {
      const cfg = getVapidConfig(env);
      return res.status(200).json({
        enabled: Boolean(cfg.enabled),
        publicKey: cfg.enabled ? cfg.publicKey : null
      });
    }

    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = body.trim() ? JSON.parse(body) : {};
      } catch {
        return res.status(400).json({ error: 'Malformed JSON payload' });
      }
    }
    body = body && typeof body === 'object' ? body : {};

    if (req.method === 'POST') {
      const subscription = body.subscription ?? (body.endpoint ? body : null);
      if (!subscription || typeof subscription !== 'object') {
        return res.status(400).json({ error: 'Valid push subscription object is required' });
      }

      const result = await upsertPushSubscription({
        subscription,
        orderId: body.orderId ?? body.order_id ?? '',
        customerPhone: body.customerPhone ?? body.customer_phone ?? '',
        userAgent: req.headers?.['user-agent'] || body.userAgent || '',
        env,
        sb,
        fetchFn
      });

      if (!result.ok) {
        return res.status(result.status || 400).json({
          ok: false,
          error: result.error || 'Failed to register push subscription'
        });
      }

      return res.status(200).json({
        ok: true,
        enabled: isWebPushConfigured(env),
        orderId: result.record?.order_id || null
      });
    }

    if (req.method === 'DELETE') {
      const endpoint = body.endpoint || req.query?.endpoint || '';
      const result = await deletePushSubscriptionByEndpoint(endpoint, { env, sb, fetchFn });
      if (!result.ok) {
        return res.status(result.status || 400).json({
          ok: false,
          error: result.error || 'Failed to delete push subscription'
        });
      }
      return res.status(200).json({
        ok: true,
        deleted: true
      });
    }

    res.setHeader('Allow', 'GET, POST, DELETE, OPTIONS');
    return res.status(405).json({ error: 'Method Not Allowed' });
  } catch (err) {
    console.error('[PushSubscribe] Error:', err?.message || err);
    return res.status(500).json({ error: 'Failed to process push subscription request' });
  }
}
