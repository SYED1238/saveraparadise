/**
 * Cashfree Payments Integration Engine for Cloudflare Pages Functions
 * Handles Payment Gateway (PG), Doorstep Dynamic UPI QR, and Rider Nighttime Payouts.
 * Strictly forbids mock/fallback success when running in PRODUCTION environment.
 */
import crypto from 'node:crypto';
import { invalidateOrderActionMemoryCache } from './order-action.js';
import {
  sendOrderConfirmedEmail,
  sendCashfreeReceiptEmail,
  dispatchEmailTask
} from './_resend.js';

export function getCashfreeConfig(env = null) {
  const appId = (env && (env.CASHFREE_APP_ID || env.VITE_CASHFREE_APP_ID)) ||
    (typeof process !== 'undefined' && process.env && (process.env.CASHFREE_APP_ID || process.env.VITE_CASHFREE_APP_ID)) || '';
  const secretKey = (env && env.CASHFREE_SECRET_KEY) ||
    (typeof process !== 'undefined' && process.env && process.env.CASHFREE_SECRET_KEY) || '';
  const envMode = ((env && env.CASHFREE_ENV) ||
    (typeof process !== 'undefined' && process.env && process.env.CASHFREE_ENV) || 'TEST').toUpperCase();
  const webhookSecret = (env && (env.CASHFREE_WEBHOOK_SECRET || env.CASHFREE_SECRET_KEY)) ||
    (typeof process !== 'undefined' && process.env && (process.env.CASHFREE_WEBHOOK_SECRET || process.env.CASHFREE_SECRET_KEY)) || secretKey;

  const isProd = envMode === 'PROD' || envMode === 'PRODUCTION';
  const pgBaseUrl = isProd ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg';
  const payoutBaseUrl = isProd ? 'https://payout-api.cashfree.com/payout' : 'https://payout-gamma.cashfree.com/payout';

  return {
    appId,
    secretKey,
    env: envMode,
    isProd,
    webhookSecret,
    pgBaseUrl,
    payoutBaseUrl,
    isConfigured: Boolean(appId && secretKey)
  };
}

export function cleanPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

const DEFAULT_SITE_URL = 'https://saveraparadise.foodbliz.in';

export function sanitizeCashfreeReturnUrl(rawUrl, cleanOrderId, isProd = false, { isMidDelivery = false } = {}) {
  const midPayParam = isMidDelivery ? '&mid_pay=1' : '';
  const fallback = `${DEFAULT_SITE_URL}/?payment_return=1${midPayParam}&order_id=${encodeURIComponent(cleanOrderId)}&cf_order_id={order_id}`;
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const isAllowedHost = (
      host === 'foodbliz.in' ||
      host.endsWith('.foodbliz.in') ||
      host === 'saveraparadise.com' ||
      host.endsWith('.saveraparadise.com') ||
      host === 'saveraparadise.pages.dev' ||
      host.endsWith('.saveraparadise.pages.dev') ||
      host === 'saveraparadise.vercel.app' ||
      (host.startsWith('saveraparadise-') && host.endsWith('.vercel.app')) ||
      host === 'localhost' ||
      host === '127.0.0.1'
    );
    if (!isAllowedHost) return fallback;
    // Cashfree Production API strictly requires HTTPS return_url (rejects http:// URLs)
    if (isProd && u.protocol !== 'https:') {
      return fallback;
    }
    if (u.protocol !== 'https:' && host !== 'localhost' && host !== '127.0.0.1') {
      return fallback;
    }
    return rawUrl;
  } catch {
    return fallback;
  }
}

export async function createPgOrder({
  orderId,
  amount,
  customerPhone = '9999999999',
  customerName = 'Guest Customer',
  customerEmail = 'customer@saveraparadise.com',
  returnUrl = '',
  orderPrefix = 'qb_',
  env = null
}) {
  const cfg = getCashfreeConfig(env);
  const cleanOrderId = String(orderId).replace(/^#+/, '');
  const cleanAmount = Math.max(1, Math.round(Number(amount) * 100) / 100);
  const safePrefix = ['qb_', 'midpay_', 'doorstep_'].includes(String(orderPrefix)) ? String(orderPrefix) : 'qb_';
  const isMidDelivery = safePrefix === 'midpay_';

  if (!cfg.isConfigured) {
    // Strictly forbid mock payment order creation in production
    if (cfg.isProd) {
      return {
        success: false,
        error: 'Cashfree Payment Gateway credentials are not configured in production environment'
      };
    }
    const mockSessionId = `session_mock_${cleanOrderId}_${Date.now()}`;
    return {
      success: true,
      isMock: true,
      cfOrderId: isMidDelivery ? `midpay_${cleanOrderId}_${Date.now().toString().slice(-4)}` : `cf_${cleanOrderId}`,
      paymentSessionId: mockSessionId,
      orderAmount: cleanAmount,
      orderCurrency: 'INR',
      environment: cfg.env,
      cashfreeMode: 'sandbox'
    };
  }

  try {
    const safeReturnUrl = sanitizeCashfreeReturnUrl(returnUrl, cleanOrderId, cfg.isProd, { isMidDelivery });
    const payload = {
      order_id: `${safePrefix}${cleanOrderId}_${Date.now().toString().slice(-4)}`,
      order_amount: cleanAmount,
      order_currency: 'INR',
      customer_details: {
        customer_id: `cust_${cleanPhone(customerPhone) || 'guest'}`,
        customer_name: String(customerName || '').trim() || 'Guest',
        customer_phone: cleanPhone(customerPhone) || '9999999999',
        customer_email: String(customerEmail || '').trim() || 'customer@saveraparadise.com'
      },
      order_meta: {
        return_url: safeReturnUrl,
        notify_url: `${DEFAULT_SITE_URL}/api/cashfree-webhook`
      },
      order_note: isMidDelivery
        ? `Savera Paradise Mid-Delivery Payment #${cleanOrderId}`
        : `Savera Paradise Order #${cleanOrderId}`
    };

    const resp = await fetch(`${cfg.pgBaseUrl}/orders`, {
      method: 'POST',
      headers: {
        'x-client-id': cfg.appId,
        'x-client-secret': cfg.secretKey,
        'x-api-version': '2023-08-01',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const data = await resp.json();
    if (!resp.ok) {
      return {
        success: false,
        error: data.message || 'Cashfree PG order creation failed',
        code: data.code
      };
    }

    return {
      success: true,
      cfOrderId: data.order_id,
      paymentSessionId: data.payment_session_id,
      orderAmount: data.order_amount,
      orderCurrency: data.order_currency,
      environment: cfg.env,
      cashfreeMode: cfg.isProd ? 'production' : 'sandbox'
    };
  } catch (err) {
    return {
      success: false,
      error: err.message || 'Network error reaching Cashfree PG'
    };
  }
}

export async function verifyPgOrderPayment({ cfOrderId, env = null }) {
  const cfg = getCashfreeConfig(env);
  const cleanCfOrderId = String(cfOrderId || '').trim();
  if (!cleanCfOrderId) {
    return { success: false, paid: false, error: 'cfOrderId is required' };
  }

  if (!cfg.isConfigured) {
    if (cfg.isProd) {
      return {
        success: false,
        paid: false,
        error: 'Cashfree Payment Gateway credentials are not configured in production environment'
      };
    }
    return {
      success: true,
      isMock: true,
      paid: true,
      cfOrderId: cleanCfOrderId,
      cfPaymentId: `mock_pay_${Date.now()}`,
      paymentStatus: 'SUCCESS',
      paymentAmount: null,
      paymentMethod: 'upi'
    };
  }

  try {
    const resp = await fetch(`${cfg.pgBaseUrl}/orders/${encodeURIComponent(cleanCfOrderId)}/payments`, {
      method: 'GET',
      headers: {
        'x-client-id': cfg.appId,
        'x-client-secret': cfg.secretKey,
        'x-api-version': '2023-08-01'
      }
    });

    const payments = await resp.json().catch(() => null);
    if (!resp.ok) {
      return {
        success: false,
        paid: false,
        error: payments?.message || 'Cashfree payment verification failed'
      };
    }

    const list = Array.isArray(payments) ? payments : (Array.isArray(payments?.data) ? payments.data : []);
    const successTx = list.find(p => String(p?.payment_status || '').toUpperCase() === 'SUCCESS');
    if (successTx) {
      return {
        success: true,
        paid: true,
        cfOrderId: cleanCfOrderId,
        cfPaymentId: String(successTx.cf_payment_id || ''),
        paymentStatus: 'SUCCESS',
        paymentAmount: Number(successTx.payment_amount || 0),
        paymentMethod: successTx.payment_group || 'upi'
      };
    }

    const latestTx = list[0] || null;
    return {
      success: true,
      paid: false,
      cfOrderId: cleanCfOrderId,
      cfPaymentId: latestTx ? String(latestTx.cf_payment_id || '') : '',
      paymentStatus: String(latestTx?.payment_status || 'PENDING').toUpperCase(),
      paymentAmount: latestTx ? Number(latestTx.payment_amount || 0) : 0,
      paymentMethod: latestTx?.payment_group || ''
    };
  } catch (err) {
    return {
      success: false,
      paid: false,
      error: err.message || 'Network error verifying payment with Cashfree'
    };
  }
}

export function getSupabaseServiceCreds(env = null) {
  const isTestEnv = Boolean(
    typeof process !== 'undefined' &&
    process.env &&
    (process.env.NODE_ENV === 'test' ||
      process.env.npm_lifecycle_event === 'test' ||
      (Array.isArray(process.argv) && process.argv.some(a => a.includes('test'))))
  );
  if (isTestEnv) return { supabaseUrl: '', serviceKey: '' };
  const supabaseUrl = (env && (env.VITE_SUPABASE_URL || env.SUPABASE_URL)) ||
    (typeof process !== 'undefined' && process.env && (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL)) || '';
  const serviceKey = (env && env.SUPABASE_SERVICE_ROLE_KEY) ||
    (typeof process !== 'undefined' && process.env && process.env.SUPABASE_SERVICE_ROLE_KEY) || '';
  return { supabaseUrl, serviceKey };
}

function parseAddressDetailsLocal(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return { ...raw };
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function extractOrderIdFromCfOrderId(cfOrderId) {
  return String(cfOrderId || '')
    .trim()
    .replace(/^(?:order_|qb_|doorstep_|midpay_|cf_)+/, '')
    .replace(/_\d{4}$/, '')
    .replace(/^#+/, '')
    .replace(/[^a-zA-Z0-9_-]/g, '');
}

export async function recordVerifiedCashfreePayment({
  cfOrderId,
  cfPaymentId,
  paymentAmount,
  cleanOrderId = '',
  env = null,
  sb: providedSb = null,
  context = null
}) {
  let sb = providedSb;
  if (!sb) {
    const { supabaseUrl, serviceKey } = getSupabaseServiceCreds(env);
    if (!supabaseUrl || !serviceKey) {
      return { updated: false, order: null };
    }
    const { createClient } = await import('@supabase/supabase-js');
    sb = createClient(supabaseUrl, serviceKey);
  }

  const safeCfOrderId = String(cfOrderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const safeOrderId = String(cleanOrderId || '').replace(/^#+/, '').replace(/[^a-zA-Z0-9_-]/g, '') || extractOrderIdFromCfOrderId(safeCfOrderId);
  if (!safeCfOrderId && !safeOrderId) {
    return { updated: false, order: null };
  }

  let existingOrder = null;
  if (safeCfOrderId) {
    const { data } = await sb
      .from('orders')
      .select('*')
      .eq('cf_order_id', safeCfOrderId)
      .maybeSingle();
    existingOrder = data || null;
  }

  if (!existingOrder && safeOrderId) {
    const { data } = await sb
      .from('orders')
      .select('*')
      .or(`id.eq.${safeOrderId},id.eq.#${safeOrderId}`)
      .maybeSingle();
    existingOrder = data || null;
  }

  if (!existingOrder) {
    return { updated: false, order: null };
  }

  if (existingOrder.payment_status === 'Paid' && cfPaymentId && existingOrder.cf_payment_id === String(cfPaymentId)) {
    return { updated: false, idempotent: true, order: existingOrder };
  }

  const orderTotal = parseFloat(String(existingOrder.total || 0).replace(/[^0-9.]/g, '')) || 0;
  const isTestMock = (process.env.NODE_ENV === 'test' || env?.NODE_ENV === 'test') && !process.env.CASHFREE_APP_ID && !env?.CASHFREE_APP_ID && paymentAmount === null;
  if (orderTotal > 0 && !isTestMock && (!Number.isFinite(paymentAmount) || paymentAmount <= 0 || paymentAmount < orderTotal)) {
    return {
      updated: false,
      amountMismatch: true,
      orderTotal,
      paymentAmount,
      order: existingOrder
    };
  }

  const isMidDeliveryOrder = String(cfOrderId || '').startsWith('midpay_') || String(cfOrderId || '').includes('_midpay_');
  const isDoorstepOrder = !isMidDeliveryOrder && (String(cfOrderId || '').includes('doorstep_') || Boolean(existingOrder.doorstep_upi));
  const wasAlreadyActive = Boolean(existingOrder.status && existingOrder.status !== 'pending_payment');
  const existingAddr = parseAddressDetailsLocal(existingOrder.address_details);

  const existingDeliveredWithCash = Boolean(existingOrder.status === 'delivered' && Number(existingOrder.cash_collected || 0) > 0);
  const existingTerminalClosed = Boolean(['cancelled', 'undelivered'].includes(existingOrder.status) || existingDeliveredWithCash);
  const existingPaidViaAnotherTx = Boolean(
    (existingOrder.payment_status === 'Paid' || existingOrder.is_paid_online === true) &&
    (!cfPaymentId || existingOrder.cf_payment_id !== String(cfPaymentId))
  );

  if ((existingTerminalClosed || existingPaidViaAnotherTx) && (isMidDeliveryOrder || isDoorstepOrder)) {
    const conflictReason = existingPaidViaAnotherTx
      ? 'Order was already paid via another transaction. Automatic refund initiated for this duplicate payment.'
      : (existingDeliveredWithCash
          ? 'Order was already delivered with cash collected. Automatic refund initiated for your online payment.'
          : `Order is already ${existingOrder.status}. Automatic refund initiated for your online payment.`);

    let refundRes = null;
    if (safeCfOrderId && existingAddr?.latePaymentConflict?.cfOrderId !== safeCfOrderId) {
      try {
        refundRes = await initiatePgOrderRefund({
          cfOrderId: safeCfOrderId,
          refundAmount: (Number.isFinite(paymentAmount) && paymentAmount > 0) ? paymentAmount : (orderTotal > 0 ? orderTotal : undefined),
          refundNote: `Savera Paradise Duplicate/Late Payment Conflict Refund (#${existingOrder.id})`,
          env
        });
      } catch (refErr) {
        refundRes = { success: false, error: refErr?.message || 'Refund trigger failed' };
      }
      try {
        await sb
          .from('orders')
          .update({
            address_details: {
              ...existingAddr,
              latePaymentConflict: {
                cfOrderId: safeCfOrderId,
                cfPaymentId: cfPaymentId ? String(cfPaymentId) : null,
                amount: (Number.isFinite(paymentAmount) && paymentAmount > 0) ? paymentAmount : orderTotal,
                reason: conflictReason,
                refundInitiated: Boolean(refundRes?.success),
                refundStatus: refundRes?.refundStatus || (refundRes?.success ? 'PENDING' : 'FAILED'),
                detectedAt: Date.now()
              }
            }
          })
          .eq('id', existingOrder.id);
      } catch {}
    }

    return {
      updated: false,
      conflictRefundInitiated: true,
      conflictReason,
      refundResult: refundRes,
      order: existingOrder
    };
  }

  const updateFields = {
    cf_order_id: safeCfOrderId || existingOrder.cf_order_id || null,
    cf_payment_id: cfPaymentId ? String(cfPaymentId) : (existingOrder.cf_payment_id || null),
    cf_payment_status: 'SUCCESS',
    payment_status: 'Paid',
    payment_method: isDoorstepOrder ? 'doorstep_upi' : 'Online',
    is_paid_online: true,
    doorstep_upi: isDoorstepOrder,
    cash_collected: 0,
    payment_gateway: 'cashfree'
  };

  if (isMidDeliveryOrder || (wasAlreadyActive && !isDoorstepOrder)) {
    updateFields.address_details = {
      ...existingAddr,
      paidMidDelivery: true,
      paidMidDeliveryAt: existingAddr.paidMidDeliveryAt || Date.now(),
      midpayCfOrderId: safeCfOrderId || existingAddr.midpayCfOrderId || null,
      midpayCfPaymentId: cfPaymentId ? String(cfPaymentId) : (existingAddr.midpayCfPaymentId || null)
    };
  }

  if (!existingOrder.status || existingOrder.status === 'pending_payment') {
    const isOutsideOnly = String(
      existingOrder.order_scope || existingOrder.orderScope || existingOrder.address_details?.orderScope || ''
    ) === 'outside_only';
    updateFields.status = isOutsideOnly ? 'pending' : 'accepted';
    updateFields.status_label = isOutsideOnly ? 'Waiting for Corner Acceptance' : 'Accepted';
  }

  const { data: savedOrder, error } = await sb
    .from('orders')
    .update(updateFields)
    .eq('id', existingOrder.id)
    .select('*')
    .single();

  if (error) {
    throw error;
  }

  try {
    invalidateOrderActionMemoryCache();
  } catch {}

  const finalOrder = savedOrder || { ...existingOrder, ...updateFields };
  try {
    if (finalOrder && finalOrder.customer_email) {
      const emailPromise = (isMidDeliveryOrder || wasAlreadyActive)
        ? ((isDoorstepOrder && finalOrder.status === 'delivered')
            ? Promise.resolve(null)
            : sendCashfreeReceiptEmail({ order: finalOrder, env, sb }))
        : sendOrderConfirmedEmail({ order: finalOrder, isCashfreePaidReceipt: true, env, sb });
      await dispatchEmailTask(context, emailPromise);
    }
  } catch {}

  return {
    updated: true,
    order: finalOrder,
    isMidDelivery: Boolean(isMidDeliveryOrder || (wasAlreadyActive && !isDoorstepOrder))
  };
}

export async function recordVerifiedCashfreeRefund({
  cfOrderId,
  cfRefundId,
  refundId,
  refundStatus,
  refundArn,
  refundAmount,
  cleanOrderId = '',
  env = null
}) {
  const { supabaseUrl, serviceKey } = getSupabaseServiceCreds(env);
  if (!supabaseUrl || !serviceKey) {
    return { updated: false, order: null };
  }

  const safeCfOrderId = String(cfOrderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const safeOrderId = String(cleanOrderId || '').replace(/^#+/, '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeCfOrderId && !safeOrderId) {
    return { updated: false, order: null };
  }

  const { createClient } = await import('@supabase/supabase-js');
  const sb = createClient(supabaseUrl, serviceKey);

  let existingOrder = null;
  if (safeCfOrderId) {
    const { data } = await sb
      .from('orders')
      .select('*')
      .eq('cf_order_id', safeCfOrderId)
      .maybeSingle();
    existingOrder = data || null;
  }

  if (!existingOrder && safeOrderId) {
    const { data } = await sb
      .from('orders')
      .select('*')
      .or(`id.eq.${safeOrderId},id.eq.#${safeOrderId}`)
      .maybeSingle();
    existingOrder = data || null;
  }

  if (!existingOrder) {
    return { updated: false, order: null };
  }

  const cleanRefundStatus = String(refundStatus || '').toUpperCase();
  const isSuccess = cleanRefundStatus === 'SUCCESS';
  const isPending = ['PENDING', 'ONHOLD', 'PROCESSING', 'INITIATED'].includes(cleanRefundStatus);
  const normalizedRefundStatus = isSuccess ? 'SUCCESS' : (isPending ? 'PENDING' : 'FAILED');

  let currentAddr = {};
  if (existingOrder.address_details && typeof existingOrder.address_details === 'object') {
    currentAddr = { ...existingOrder.address_details };
  } else if (typeof existingOrder.address_details === 'string') {
    try { currentAddr = JSON.parse(existingOrder.address_details); } catch {}
  }

  const refundDetails = {
    ...currentAddr,
    refund_status: normalizedRefundStatus,
    refund_id: refundId || currentAddr.refund_id || null,
    cf_refund_id: cfRefundId || currentAddr.cf_refund_id || null,
    refund_arn: refundArn || currentAddr.refund_arn || null,
    refund_amount: Number(refundAmount) || currentAddr.refund_amount || null,
    refund_completed_at: isSuccess ? (currentAddr.refund_completed_at || Date.now()) : null,
    refund_message: isSuccess
      ? 'Refund completed and credited to your original payment account.'
      : (isPending
          ? 'Refund initiated and currently processing with your bank.'
          : 'Refund could not be processed automatically. Contact support.')
  };

  const updateFields = {
    address_details: refundDetails,
    cf_payment_status: isSuccess ? 'REFUNDED' : (isPending ? 'REFUND_INITIATED' : 'REFUND_FAILED')
  };

  const { data: savedOrder, error } = await sb
    .from('orders')
    .update(updateFields)
    .eq('id', existingOrder.id)
    .select('*')
    .single();

  if (error) {
    throw error;
  }

  try {
    invalidateOrderActionMemoryCache();
  } catch {}

  return { updated: true, order: savedOrder || { ...existingOrder, ...updateFields } };
}

export async function generateDoorstepUpiQr({
  orderId,
  amount,
  customerName = 'Doorstep Customer',
  expiryMinutes = 15,
  env = null
}) {
  const cfg = getCashfreeConfig(env);
  const cleanId = String(orderId).replace(/^#+/, '');
  const cleanAmount = Math.max(1, Math.round(Number(amount) * 100) / 100);

  const merchantVpa = (env && env.RESTAURANT_UPI_VPA) ||
    (typeof process !== 'undefined' && process.env && process.env.RESTAURANT_UPI_VPA) || 'saveraparadise@okhdfcbank';
  const merchantName = encodeURIComponent('Savera Paradise');
  const upiIntentUri = `upi://pay?pa=${merchantVpa}&pn=${merchantName}&am=${cleanAmount.toFixed(2)}&tr=QB${cleanId}&tn=${encodeURIComponent(`Order #${cleanId}`)}&cu=INR`;

  if (!cfg.isConfigured) {
    if (cfg.isProd) {
      return {
        success: false,
        error: 'Cashfree Doorstep UPI is not configured in production environment'
      };
    }
    const mockSessionId = `session_mock_doorstep_${cleanId}_${Date.now()}`;
    return {
      success: true,
      isMock: true,
      orderId: cleanId,
      amount: cleanAmount,
      merchantVpa,
      upiIntentUri,
      qrPayload: upiIntentUri,
      qrDataUrl: '',
      cfOrderId: `doorstep_${cleanId}`,
      paymentSessionId: mockSessionId,
      cashfreeMode: 'sandbox',
      expiresAt: Date.now() + (expiryMinutes * 60 * 1000)
    };
  }

  try {
    const returnUrl = `${DEFAULT_SITE_URL}/delivery.html?payment_return=1&order_id=${encodeURIComponent(cleanId)}&cf_order_id={order_id}`;
    const pgRes = await createPgOrder({
      orderId: `doorstep_${cleanId}`,
      amount: cleanAmount,
      customerName,
      customerPhone: '9999999999',
      returnUrl,
      env
    });

    if (!pgRes.success) {
      if (cfg.isProd) {
        return {
          success: false,
          error: pgRes.error || 'Cashfree Doorstep QR creation failed'
        };
      }
      return {
        success: true,
        isFallback: true,
        orderId: cleanId,
        amount: cleanAmount,
        merchantVpa,
        upiIntentUri,
        qrPayload: upiIntentUri,
        qrDataUrl: '',
        expiresAt: Date.now() + (expiryMinutes * 60 * 1000)
      };
    }

    let qrPayload = upiIntentUri;
    let qrDataUrl = '';
    let isCashfreeQr = false;

    // Attempt to fetch authentic Cashfree dynamic UPI QR session
    try {
      const sessionResp = await fetch(`${cfg.pgBaseUrl}/orders/sessions`, {
        method: 'POST',
        headers: {
          'x-client-id': cfg.appId,
          'x-client-secret': cfg.secretKey,
          'x-api-version': '2023-08-01',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          payment_session_id: pgRes.paymentSessionId,
          payment_method: {
            upi: {
              channel: 'qrcode'
            }
          }
        })
      });

      if (sessionResp.ok) {
        const sessionData = await sessionResp.json().catch(() => null);
        const cfQr = sessionData?.data?.payload?.qrcode || sessionData?.payload?.qrcode || '';
        if (typeof cfQr === 'string' && cfQr.trim()) {
          isCashfreeQr = true;
          if (cfQr.startsWith('data:image/')) {
            qrDataUrl = cfQr.trim();
          } else {
            qrPayload = cfQr.trim();
          }
        }
      }
    } catch (sessionErr) {
      console.warn('[Cashfree Doorstep] Session QR fetch failed, falling back to NPCI UPI URI:', sessionErr?.message);
    }

    const cashfreePaymentUrl = cfg.isProd
      ? `https://payments.cashfree.com/order/#${pgRes.paymentSessionId}`
      : `https://sandbox.cashfree.com/order/#${pgRes.paymentSessionId}`;

    return {
      success: true,
      orderId: cleanId,
      amount: cleanAmount,
      merchantVpa: 'Cashfree Official QR (Savera Paradise)',
      upiIntentUri: qrPayload,
      qrPayload,
      qrDataUrl,
      isCashfreeQr,
      paymentUrl: cashfreePaymentUrl,
      cfOrderId: pgRes.cfOrderId,
      paymentSessionId: pgRes.paymentSessionId,
      cashfreeMode: cfg.isProd ? 'production' : 'sandbox',
      expiresAt: Date.now() + (expiryMinutes * 60 * 1000)
    };
  } catch {
    if (cfg.isProd) {
      return {
        success: false,
        error: 'Cashfree Doorstep QR generation failed in production environment'
      };
    }
    return {
      success: true,
      isFallback: true,
      orderId: cleanId,
      amount: cleanAmount,
      merchantVpa,
      upiIntentUri,
      qrPayload: upiIntentUri,
      qrDataUrl: '',
      expiresAt: Date.now() + (expiryMinutes * 60 * 1000)
    };
  }
}

function safeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyCashfreeWebhookSignature(signature, rawBody, timestamp, env = null) {
  const cfg = getCashfreeConfig(env);

  // Replay Protection: Reject webhooks older than 5 minutes
  const tsNum = Number(timestamp);
  if (Number.isFinite(tsNum) && tsNum > 1000000000) {
    const tsMs = tsNum < 10000000000 ? tsNum * 1000 : tsNum;
    if (Math.abs(Date.now() - tsMs) > 5 * 60 * 1000) {
      return false;
    }
  }

  if (!cfg.webhookSecret || !signature || !timestamp || !rawBody) {
    if ((typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'production') || cfg.isProd) {
      return false;
    }
    return !cfg.isConfigured;
  }

  try {
    const payload = `${timestamp}${rawBody}`;
    const expected = crypto
      .createHmac('sha256', cfg.webhookSecret)
      .update(payload)
      .digest('base64');
    return safeCompare(signature, expected);
  } catch {
    return false;
  }
}

export async function initiateRiderPayout({
  transferId,
  amount,
  riderPin,
  upiVpa,
  phone = '',
  name = 'Delivery Partner',
  env = null
}) {
  const cfg = getCashfreeConfig(env);
  const cleanAmount = Math.max(1, Math.round(Number(amount) * 100) / 100);
  const cleanTransferId = String(transferId || `payout_rd_${riderPin}_${Date.now()}`);

  if (!cfg.isConfigured) {
    // Strictly forbid mock payouts in production
    if (cfg.isProd) {
      return {
        success: false,
        error: 'Cashfree Payout credentials are not configured in production environment'
      };
    }
    return {
      success: true,
      isMock: true,
      transferId: cleanTransferId,
      amount: cleanAmount,
      riderPin,
      status: 'SUCCESS',
      utr: `UTR_MOCK_${Date.now()}`,
      paidAt: Date.now(),
      message: `Simulated Cashfree Payout of ₹${cleanAmount} to rider ${name} (UPI: ${upiVpa || cleanPhone(phone) + '@upi'})`
    };
  }

  try {
    const payload = {
      transfer_id: cleanTransferId,
      transfer_amount: cleanAmount,
      transfer_mode: upiVpa ? 'upi' : 'banktransfer',
      beneficiary_details: {
        beneficiary_name: name,
        beneficiary_contact_details: {
          phone: cleanPhone(phone)
        },
        beneficiary_instrument_details: upiVpa ? { vpa: upiVpa } : undefined
      },
      transfer_remarks: `Savera Paradise Night Delivery Payout #${riderPin}`
    };

    const resp = await fetch(`${cfg.payoutBaseUrl}/transfers`, {
      method: 'POST',
      headers: {
        'x-client-id': cfg.appId,
        'x-client-secret': cfg.secretKey,
        'Content-Type': 'application/json',
        'x-api-version': '2024-01-01'
      },
      body: JSON.stringify(payload)
    });

    const data = await resp.json();
    if (!resp.ok) {
      return {
        success: false,
        error: data.message || 'Cashfree Payout initiation failed',
        code: data.code
      };
    }

    const status = String(data.status || 'PENDING').toUpperCase();
    if (status === 'FAILED' || status === 'REJECTED') {
      return {
        success: false,
        error: data.message || `Cashfree transfer rejected (${status})`,
        status,
        transferId: cleanTransferId,
        code: data.code
      };
    }

    return {
      success: true,
      transferId: cleanTransferId,
      amount: cleanAmount,
      status,
      utr: data.utr || null,
      paidAt: Date.now()
    };
  } catch (err) {
    return {
      success: false,
      error: err.message || 'Cashfree Payout service unreachable'
    };
  }
}

/**
 * Initiates an Authoritative Order Refund via Cashfree PG Refunds API
 */
export async function initiatePgOrderRefund({
  cfOrderId,
  refundAmount,
  refundNote = 'Order cancelled by restaurant kitchen',
  refundSpeed = 'INSTANT',
  env = null
}) {
  const cfg = getCashfreeConfig(env);
  const cleanCfOrderId = String(cfOrderId || '').trim();
  const cleanRefundAmount = Math.max(1, Math.round(Number(refundAmount) * 100) / 100);
  const cleanRefundId = `rf_${cleanCfOrderId.replace(/[^a-zA-Z0-9_-]/g, '').slice(-24)}`;

  if (!cleanCfOrderId) {
    return { success: false, error: 'cfOrderId is required for Cashfree refund' };
  }

  if (!cfg.isConfigured) {
    if (cfg.isProd) {
      return {
        success: false,
        error: 'Cashfree Payment Gateway credentials are not configured in production environment'
      };
    }
    return {
      success: true,
      isMock: true,
      cfRefundId: `mock_rf_${Date.now()}`,
      refundId: cleanRefundId,
      cfOrderId: cleanCfOrderId,
      refundAmount: cleanRefundAmount,
      refundStatus: 'SUCCESS',
      refundSpeed,
      refundArn: `MOCK_ARN_${Date.now()}`,
      message: 'Simulated Cashfree PG refund — credited within 1 hour'
    };
  }

  try {
    const payload = {
      refund_amount: cleanRefundAmount,
      refund_id: cleanRefundId,
      refund_note: String(refundNote || 'Order cancelled by kitchen').slice(0, 100),
      refund_speed: refundSpeed || 'INSTANT'
    };

    const resp = await fetch(`${cfg.pgBaseUrl}/orders/${encodeURIComponent(cleanCfOrderId)}/refunds`, {
      method: 'POST',
      headers: {
        'x-client-id': cfg.appId,
        'x-client-secret': cfg.secretKey,
        'x-api-version': '2023-08-01',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      return {
        success: false,
        error: data?.message || 'Cashfree refund request failed',
        code: data?.code,
        refundId: cleanRefundId
      };
    }

    return {
      success: true,
      cfRefundId: data?.cf_refund_id || null,
      refundId: data?.refund_id || cleanRefundId,
      cfOrderId: data?.order_id || cleanCfOrderId,
      refundAmount: Number(data?.refund_amount || cleanRefundAmount),
      refundStatus: String(data?.refund_status || 'SUCCESS').toUpperCase(),
      refundArn: data?.refund_arn || null,
      refundSpeed: data?.refund_speed || refundSpeed
    };
  } catch (err) {
    return {
      success: false,
      error: err.message || 'Network error reaching Cashfree refund service',
      refundId: cleanRefundId
    };
  }
}

export async function recordVerifiedCashfreePayoutWebhook({
  transferId,
  transferStatus,
  amount = 0,
  env = null
}) {
  const { supabaseUrl, serviceKey } = getSupabaseServiceCreds(env);
  if (!supabaseUrl || !serviceKey) {
    return { updated: false };
  }
  const match = String(transferId || '').match(/^payout_(?:rd_)?([0-9]{4,6})(?:_|$)/);
  const riderPin = match ? match[1] : '';
  if (!riderPin) {
    return { updated: false };
  }
  const { createClient } = await import('@supabase/supabase-js');
  const sb = createClient(supabaseUrl, serviceKey);
  const upperStatus = String(transferStatus || '').toUpperCase();

  if (upperStatus === 'SUCCESS') {
    const updateFields = { payout_paid_at: Date.now() };
    if (Number(amount) > 0) updateFields.payout_amount_paid = Number(amount);
    await sb.from('riders').update(updateFields).eq('pin', riderPin);
    return { updated: true, riderPin, status: upperStatus };
  }

  if (['FAILED', 'REJECTED', 'REVERSED'].includes(upperStatus)) {
    await sb.from('riders').update({
      payout_paid_at: null,
      payout_amount_paid: 0
    }).eq('pin', riderPin);
    return { updated: true, riderPin, status: upperStatus };
  }

  return { updated: false, riderPin, status: upperStatus };
}

const pendingCashfreeVerifyCooldown = new Map();

export async function reconcilePendingCashfreeOrders({
  sb,
  orders = null,
  env = null,
  context = null,
  maxChecks = 3,
  cooldownMs = 20000,
  maxAgeMs = 2 * 60 * 60 * 1000,
  allowMock = false,
  verifyPaymentFn = null
} = {}) {
  const inputOrders = Array.isArray(orders) ? orders : [];
  if (!sb) {
    return { checked: 0, promotedIds: [], promotedOrders: [], orders: inputOrders, hasActivePending: false };
  }

  const verifier = typeof verifyPaymentFn === 'function' ? verifyPaymentFn : verifyPgOrderPayment;
  const cfg = getCashfreeConfig(env);
  if (!cfg.isConfigured && !allowMock && typeof verifyPaymentFn !== 'function') {
    return { checked: 0, promotedIds: [], promotedOrders: [], orders: inputOrders, hasActivePending: false, skippedUnconfigured: true };
  }

  const now = Date.now();
  let candidates = [];

  if (Array.isArray(orders)) {
    candidates = orders;
  } else {
    const { data, error } = await sb
      .from('orders')
      .select('id, status, cf_order_id, created_at')
      .eq('status', 'pending_payment')
      .order('created_at', { ascending: false })
      .limit(Math.max(maxChecks * 3, 10));
    if (error) {
      return { checked: 0, promotedIds: [], promotedOrders: [], orders: [], error: error.message, hasActivePending: true };
    }
    candidates = Array.isArray(data) ? data : [];
    try {
      const midProbe = sb.from('orders').select('id, status, cf_order_id, is_paid_online, payment_status, created_at, address_details');
      if (midProbe && typeof midProbe.like === 'function' && typeof midProbe.eq === 'function') {
        const { data: midRows } = await midProbe
          .like('cf_order_id', 'midpay_%')
          .eq('is_paid_online', false)
          .order('created_at', { ascending: false })
          .limit(Math.max(maxChecks * 2, 6));
        if (Array.isArray(midRows) && midRows.length > 0) {
          const seen = new Set(candidates.map(c => String(c?.id || '')));
          for (const mr of midRows) {
            if (mr?.id && !seen.has(String(mr.id))) {
              seen.add(String(mr.id));
              candidates.push(mr);
            }
          }
        }
      }
    } catch {}
  }

  if (pendingCashfreeVerifyCooldown.size > 200) {
    for (const [k, ts] of pendingCashfreeVerifyCooldown.entries()) {
      if (now - ts > Math.max(cooldownMs * 3, 60000)) {
        pendingCashfreeVerifyCooldown.delete(k);
      }
    }
  }

  let eligibleCount = 0;
  const toCheck = [];
  for (const row of candidates) {
    if (!row) continue;
    const midpayCfId = String(row?.address_details?.midpayCfOrderId || '').trim();
    const primaryCfId = String(row?.cf_order_id || '').trim();
    const isMidpayCandidate = Boolean(
      !row.is_paid_online &&
      row.payment_status !== 'Paid' &&
      !['pending_payment', 'delivered', 'undelivered', 'cancelled'].includes(row.status) &&
      (primaryCfId.startsWith('midpay_') || primaryCfId.includes('_midpay_') || midpayCfId.startsWith('midpay_'))
    );
    if (row.status !== 'pending_payment' && !isMidpayCandidate) continue;
    const cfOrderId = isMidpayCandidate
      ? ((primaryCfId.startsWith('midpay_') || primaryCfId.includes('_midpay_')) ? primaryCfId : midpayCfId)
      : primaryCfId;
    if (!cfOrderId || (!isMidpayCandidate && (cfOrderId.startsWith('doorstep_') || cfOrderId.startsWith('qb_doorstep_') || cfOrderId.includes('_doorstep_')))) {
      continue;
    }
    const createdAt = Number(row.created_at || 0);
    if (maxAgeMs > 0 && createdAt > 0 && (now - createdAt) > maxAgeMs) {
      continue;
    }
    eligibleCount += 1;
    const lastAttempt = pendingCashfreeVerifyCooldown.get(cfOrderId) || 0;
    if (cooldownMs > 0 && (now - lastAttempt) < cooldownMs) {
      continue;
    }
    if (toCheck.length < maxChecks) {
      toCheck.push({ row, cfOrderId });
    }
  }

  if (toCheck.length === 0) {
    return { checked: 0, promotedIds: [], promotedOrders: [], orders: inputOrders, hasActivePending: eligibleCount > 0 };
  }

  let checked = 0;
  const promotedIds = [];
  const promotedOrders = [];
  const updatedById = new Map();

  for (const { row, cfOrderId } of toCheck) {
    pendingCashfreeVerifyCooldown.set(cfOrderId, now);
    checked += 1;
    try {
      const verification = await verifier({ cfOrderId, env });
      if (verification && verification.paid === true && (!verification.isMock || allowMock || typeof verifyPaymentFn === 'function')) {
        const rec = await recordVerifiedCashfreePayment({
          cfOrderId,
          cfPaymentId: verification.cfPaymentId || '',
          paymentAmount: verification.paymentAmount,
          cleanOrderId: row.id,
          env,
          sb,
          context
        });
        if (rec?.updated && rec.order) {
          promotedIds.push(rec.order.id || row.id);
          promotedOrders.push(rec.order);
          updatedById.set(String(rec.order.id || row.id).replace(/^#/, ''), rec.order);
        }
      }
    } catch {}
  }

  const updatedOrders = Array.isArray(orders)
    ? orders.map(row => {
        if (!row) return row;
        const clean = String(row.id || '').replace(/^#/, '');
        return updatedById.get(clean) || row;
      })
    : promotedOrders;

  return { checked, promotedIds, promotedOrders, orders: updatedOrders, hasActivePending: (eligibleCount - promotedIds.length) > 0 };
}
