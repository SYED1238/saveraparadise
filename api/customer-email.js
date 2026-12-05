/**
 * Serverless API: Customer Welcome & Transactional Email Trigger (Node / Vercel / Vite Dev)
 * POST /api/customer-email
 */
import { verifyAdminToken } from './_auth.js';
import {
  getEmailSupabaseCreds,
  isResendTestEnv,
  normalizeCustomerEmail,
  sendWelcomeEmailIfEligible,
  sendViaResend,
  buildWelcomeEmail,
  buildOrderConfirmedEmail,
  buildPaymentReceiptEmail,
  buildDeliveredInvoiceEmail,
  getResendConfig
} from './_resend.js';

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

async function verifySupabaseCustomerSession(accessToken, env = null) {
  const token = String(accessToken || '').trim();
  if (!token || token.length < 16) {
    return { valid: false, error: 'Missing or invalid Bearer token' };
  }

  const isTest = isResendTestEnv();
  if (isTest && typeof env?.__testVerifySupabaseUser === 'function') {
    return env.__testVerifySupabaseUser(token);
  }

  const { supabaseUrl, anonKey, serviceKey } = getEmailSupabaseCreds(env);
  const apiKey = anonKey || serviceKey;
  if (!supabaseUrl || !apiKey) {
    return { valid: false, error: 'Supabase Auth verification is not configured' };
  }

  try {
    const cleanUrl = supabaseUrl.replace(/\/+$/, '');
    const resp = await fetch(`${cleanUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${token}`
      },
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(4000) : undefined
    });
    if (!resp.ok) {
      return { valid: false, error: 'Invalid or expired customer session' };
    }
    const user = await resp.json().catch(() => null);
    if (!user || !user.id || !user.email) {
      return { valid: false, error: 'Authenticated user has no verified email address' };
    }
    return { valid: true, user };
  } catch (err) {
    return { valid: false, error: err?.message || 'Unable to verify customer session' };
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  const origin = req.headers?.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token');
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
        body = {};
      }
    }
    body = body || {};

    const action = String(body.action || 'send_welcome').trim();

    if (action === 'send_test') {
      const ownerAuth = verifyAdminToken(req, process.env, ['owner']);
      if (!ownerAuth || !ownerAuth.valid) {
        const isForbidden = Boolean(
          ownerAuth?.error?.includes('Insufficient permissions') ||
          ownerAuth?.error?.includes('Forbidden')
        );
        return res.status(isForbidden ? 403 : 401).json({
          error: ownerAuth?.error || 'Forbidden: Owner authentication required for test email'
        });
      }

      const recipient = normalizeCustomerEmail(body.to || 'motionauralis@gmail.com');
      if (!recipient) {
        return res.status(400).json({ error: 'Valid recipient email address is required' });
      }

      const template = String(body.template || 'welcome').trim();
      const cfg = getResendConfig(process.env);
      const sampleOrder = body.order || {
        id: '#QB-TEST01',
        customer_name: body.customerName || 'Savera Test Customer',
        customer_email: recipient,
        customer_phone: '9742924237',
        delivery_address: 'AGA Building, Railway Station Main Road, Ramanagara',
        pickup_code: '1001',
        eta: '25 - 35 Minutes',
        payment_method: 'Online',
        payment_status: 'Paid',
        is_paid_online: true,
        cf_order_id: 'order_TEST01_1001',
        cf_payment_id: 'cf_pay_test_123456',
        total: '₹350',
        items: [
          { name: 'Chicken Dum Biryani', quantity: 1, price: 240, total: 240 },
          { name: 'Chicken Kebab (Half)', quantity: 1, price: 110, total: 110 }
        ],
        address_details: { subtotal: 350, discount: 0, deliveryFee: 0, platformFee: 0 }
      };

      let built;
      if (template === 'order_confirmed') {
        built = buildOrderConfirmedEmail({ order: sampleOrder, appUrl: cfg.appUrl, isCashfreePaidReceipt: Boolean(body.isCashfreePaidReceipt) });
      } else if (template === 'payment_receipt') {
        built = buildPaymentReceiptEmail({ order: sampleOrder, appUrl: cfg.appUrl });
      } else if (template === 'order_delivered_invoice') {
        built = buildDeliveredInvoiceEmail({ order: sampleOrder, appUrl: cfg.appUrl });
      } else {
        built = buildWelcomeEmail({
          customerName: body.customerName || 'Savera Partner',
          recipientEmail: recipient,
          appUrl: cfg.appUrl
        });
      }

      const sendRes = await sendViaResend({
        to: recipient,
        subject: built.subject,
        html: built.html,
        text: built.text,
        tags: [{ name: 'type', value: `test_${template}` }],
        env: process.env,
        fetchFn: req.__testFetchFn || null,
        allowTestSend: Boolean(body.allowTestSend)
      });

      if (!sendRes.success) {
        return res.status(sendRes.skipped ? 400 : 502).json({
          success: false,
          error: sendRes.error || sendRes.reason || 'Failed to send test email'
        });
      }

      return res.status(200).json({
        success: true,
        sent: true,
        id: sendRes.id,
        to: recipient,
        template,
        from: cfg.fromEmail
      });
    }

    if (action !== 'send_welcome') {
      return res.status(400).json({ error: `Unknown action: ${action}` });
    }

    const authHeader = String(req.headers?.authorization || req.headers?.Authorization || '');
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch) {
      return res.status(401).json({ error: 'Unauthorized: Bearer session token required' });
    }

    const sessionCheck = await verifySupabaseCustomerSession(bearerMatch[1], req.__testEnv || process.env);
    if (!sessionCheck.valid || !sessionCheck.user) {
      return res.status(401).json({ error: sessionCheck.error || 'Unauthorized customer session' });
    }

    const user = sessionCheck.user;
    const customerName =
      user.user_metadata?.full_name ||
      user.user_metadata?.name ||
      user.email.split('@')[0] ||
      'Foodie';

    const result = await sendWelcomeEmailIfEligible({
      email: user.email,
      userId: user.id,
      customerName,
      env: req.__testEnv || process.env,
      sb: req.__testSupabaseClient || null,
      fetchFn: req.__testFetchFn || null,
      nowMs: typeof req.__testNowMs === 'number' ? req.__testNowMs : Date.now(),
      allowTestSend: Boolean(req.__testAllowSend)
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error('[CustomerEmail] Error:', err?.message || err);
    return res.status(500).json({ error: 'Failed to process email request' });
  }
}
