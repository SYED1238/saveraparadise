/**
 * Serverless API: Customer Account Deletion Endpoint (Node / Vercel / Vite Dev)
 * POST /api/delete-account
 *
 * Actions:
 * - delete_authenticated_account (default): Requires Supabase customer JWT in
 *   Authorization: Bearer <access_token> + explicit confirm: true. Permanently
 *   deletes auth user, saved addresses, email dispatch logs, UID COD blocks,
 *   and anonymizes personal profile fields on linked orders while keeping
 *   financial/GST/revenue totals intact.
 * - web_request: Public form submission from delete-account.html (requires
 *   confirm: true + valid email and/or 10-digit Indian mobile). Rate-limited.
 *   Sends HMAC-signed verification link to email (for instant self-service
 *   completion) and notifies motionauralis@gmail.com.
 * - confirm_web_deletion: Completes verified web deletion using signed token
 *   from email link + confirm: true.
 */
import {
  verifySupabaseCustomerSession,
  executeCustomerDataDeletion,
  submitWebAccountDeletionRequest,
  confirmWebAccountDeletion,
  checkWebDeletionRateLimit,
  recordWebDeletionRateLimit
} from './_accountDeletion.js';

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

function getClientIpNode(req) {
  const raw = req.headers?.['cf-connecting-ip'] ||
    req.headers?.['x-vercel-forwarded-for'] ||
    req.headers?.['x-forwarded-for'] ||
    req.headers?.['x-real-ip'] ||
    req.socket?.remoteAddress ||
    'unknown';
  return String(raw || 'unknown').split(',')[0].trim() || 'unknown';
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  const origin = req.headers?.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        return res.status(400).json({ error: 'Malformed JSON payload' });
      }
    }
    body = body && typeof body === 'object' ? body : {};

    const action = String(body.action || 'delete_authenticated_account').trim();
    const env = req.__testEnv || process.env;
    const sb = req.__testSupabaseClient || null;
    const fetchFn = req.__testFetchFn || null;

    if (action === 'web_request') {
      const clientIp = getClientIpNode(req);
      const rl = checkWebDeletionRateLimit(clientIp);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSeconds));
        return res.status(429).json({
          error: 'Too many deletion requests from this IP. Please try again later or email motionauralis@gmail.com.'
        });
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
      return res.status(result.status || (result.success ? 200 : 400)).json(result);
    }

    if (action === 'confirm_web_deletion') {
      const result = await confirmWebAccountDeletion({
        token: body.token || body.verifyToken,
        confirm: body.confirm === true || body.confirmDeletion === true,
        env,
        sb,
        fetchFn
      });
      return res.status(result.status || (result.success ? 200 : 400)).json(result);
    }

    if (action !== 'delete_authenticated_account' && action !== 'delete_account') {
      return res.status(400).json({ error: `Unknown action: ${action}` });
    }

    const authHeader = String(req.headers?.authorization || req.headers?.Authorization || '');
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch) {
      return res.status(401).json({ error: 'Unauthorized: Bearer customer session token required' });
    }

    const sessionCheck = await verifySupabaseCustomerSession(bearerMatch[1], env, fetchFn);
    if (!sessionCheck.valid || !sessionCheck.user) {
      return res.status(401).json({ error: sessionCheck.error || 'Unauthorized customer session' });
    }

    const confirmed = body.confirm === true || body.confirmDeletion === true;
    if (!confirmed) {
      return res.status(400).json({ error: 'Explicit account deletion confirmation is required' });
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

    return res.status(result.status || (result.success ? 200 : 500)).json(result);
  } catch (err) {
    console.error('[DeleteAccount] Error:', err?.message || err);
    return res.status(500).json({ error: 'Failed to process account deletion request' });
  }
}
