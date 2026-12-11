/**
 * Cashfree Payments Integration Engine
 * Handles Payment Gateway (PG), Doorstep Dynamic UPI QR, and Rider Nighttime Payouts.
 * Supports both Sandbox (Test) and Production environments.
 */
import crypto from 'node:crypto';
import { invalidateOrderActionMemoryCache } from './order-action.js';
import {
  sendOrderConfirmedEmail,
  sendCashfreeReceiptEmail,
  dispatchEmailTask
} from './_resend.js';
import {
  notifyOrderStatusPush,
  dispatchWebPushTask
} from './_webPush.js';

export function getCashfreeConfig(env = null) {
  const readEnv = (key) => (env && env[key]) || (typeof process !== 'undefined' && process.env && process.env[key]) || '';
  const appId = readEnv('CASHFREE_APP_ID') || readEnv('VITE_CASHFREE_APP_ID') || '';
  const secretKey = readEnv('CASHFREE_SECRET_KEY') || '';
  const envMode = (readEnv('CASHFREE_ENV') || 'TEST').toUpperCase();
  const webhookSecret = readEnv('CASHFREE_WEBHOOK_SECRET') || secretKey;

  const payoutAppId = readEnv('CASHFREE_PAYOUT_APP_ID') || '';
  const payoutSecretKey = readEnv('CASHFREE_PAYOUT_SECRET_KEY') || '';
  const payoutExplicitlyDisabled = readEnv('CASHFREE_PAYOUT_ENABLED') === 'false';
  const payoutWebhookSecret = readEnv('CASHFREE_PAYOUT_WEBHOOK_SECRET') || payoutSecretKey || webhookSecret;
  const payoutPublicKey = String(readEnv('CASHFREE_PAYOUT_PUBLIC_KEY') || '')
    .replace(/^["']|["']$/g, '')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();

  const isProd = envMode === 'PROD' || envMode === 'PRODUCTION';
  const pgBaseUrl = isProd ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg';
  const payoutBaseUrl = isProd ? 'https://payout-api.cashfree.com/payout' : 'https://payout-gamma.cashfree.com/payout';
  const payoutV2BaseUrl = isProd ? 'https://api.cashfree.com/payout' : 'https://sandbox.cashfree.com/payout';

  return {
    appId,
    secretKey,
    env: envMode,
    isProd,
    webhookSecret,
    pgBaseUrl,
    payoutBaseUrl,
    payoutV2BaseUrl,
    payoutAppId,
    payoutSecretKey,
    payoutWebhookSecret,
    payoutPublicKey,
    isConfigured: Boolean(appId && secretKey),
    isPayoutConfigured: Boolean(payoutAppId && payoutSecretKey && !payoutExplicitlyDisabled)
  };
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

/**
 * Creates a Cashfree PG Order Token for Storefront Prepayments
 */
export async function createPgOrder({
  orderId,
  amount,
  customerPhone = '9999999999',
  customerName = 'Guest Customer',
  customerEmail = 'customer@saveraparadise.com',
  returnUrl = '',
  orderPrefix = 'qb_'
}) {
  const cfg = getCashfreeConfig();
  const cleanOrderId = String(orderId).replace(/^#+/, '');
  const cleanAmount = Math.max(1, Math.round(Number(amount) * 100) / 100);
  const safePrefix = ['qb_', 'midpay_', 'doorstep_'].includes(String(orderPrefix)) ? String(orderPrefix) : 'qb_';
  const isMidDelivery = safePrefix === 'midpay_';

  // If credentials are not yet configured in environment, provide safe mock for test/sandbox
  if (!cfg.isConfigured) {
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

export async function verifyPgOrderPayment({ cfOrderId }) {
  const cfg = getCashfreeConfig();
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

export function getSupabaseServiceCreds() {
  const isTestEnv = Boolean(
    process.env.NODE_ENV === 'test' ||
    process.env.npm_lifecycle_event === 'test' ||
    (Array.isArray(process.argv) && process.argv.some(a => a.includes('test')))
  );
  if (isTestEnv) return { supabaseUrl: '', serviceKey: '' };
  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '';
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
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
    if (updateFields.status === 'accepted') {
      dispatchWebPushTask(context, notifyOrderStatusPush({
        order: finalOrder,
        status: 'accepted',
        prevStatus: existingOrder.status || 'pending_payment',
        env,
        sb
      }));
    }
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

/**
 * Generates a Dynamic UPI QR Code for Doorstep COD-to-PhonePe Collection
 */
export async function generateDoorstepUpiQr({
  orderId,
  amount,
  customerName = 'Doorstep Customer',
  expiryMinutes = 15
}) {
  const cfg = getCashfreeConfig();
  const cleanId = String(orderId).replace(/^#+/, '');
  const cleanAmount = Math.max(1, Math.round(Number(amount) * 100) / 100);

  // Standard UPI URI format accepted by all Indian UPI apps (PhonePe, GPay, Paytm, BHIM)
  // Format: upi://pay?pa=<MerchantVPA>&pn=<MerchantName>&am=<Amount>&tr=<OrderId>&tn=<Note>&cu=INR
  const merchantVpa = process.env.RESTAURANT_UPI_VPA || 'saveraparadise@okhdfcbank';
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
    // Generate order via Cashfree PG to obtain verified payment session
    const returnUrl = `${DEFAULT_SITE_URL}/delivery.html?payment_return=1&order_id=${encodeURIComponent(cleanId)}&cf_order_id={order_id}`;
    const pgRes = await createPgOrder({
      orderId: `doorstep_${cleanId}`,
      amount: cleanAmount,
      customerName,
      customerPhone: '9999999999',
      returnUrl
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

/**
 * Cryptographically verifies Cashfree Webhook Signature
 */
export function verifyCashfreeWebhookSignature(signature, rawBody, timestamp, env = null) {
  const cfg = getCashfreeConfig(env);
  const isProd = (typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'production') || cfg.isProd;

  const candidateSecrets = Array.from(new Set([
    cfg.webhookSecret,
    cfg.payoutWebhookSecret,
    cfg.payoutSecretKey,
    cfg.secretKey
  ].filter(Boolean)));

  if (candidateSecrets.length === 0 || !signature || !timestamp || !rawBody) {
    // In production or when credentials exist, strictly reject unauthenticated webhooks
    if (isProd || candidateSecrets.length > 0 || cfg.isConfigured || cfg.isPayoutConfigured) {
      return false;
    }
    // In dev/test with mock config, permit if completely unconfigured
    return true;
  }

  // Replay Protection: Require valid numeric Unix epoch (> 1000000000) and reject webhooks outside 5-minute window
  const tsStr = String(timestamp).trim();
  if (!/^\d+$/.test(tsStr)) {
    return false;
  }
  const tsNum = Number(tsStr);
  if (!Number.isFinite(tsNum) || tsNum <= 1000000000) {
    return false;
  }
  const tsMs = tsNum < 10000000000 ? tsNum * 1000 : tsNum;
  if (Math.abs(Date.now() - tsMs) > 5 * 60 * 1000) {
    return false;
  }

  try {
    const payload = `${timestamp}${rawBody}`;
    for (const secret of candidateSecrets) {
      const expected = crypto
        .createHmac('sha256', secret)
        .update(payload)
        .digest('base64');
      if (safeCompare(signature, expected)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export async function generateCashfreePayoutSignature(clientId, publicKeyPem) {
  const cleanClientId = String(clientId || '').trim();
  const normalizedPem = String(publicKeyPem || '')
    .replace(/^["']|["']$/g, '')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!cleanClientId || !normalizedPem) return null;

  const timestampSec = Math.floor(Date.now() / 1000);
  const plainData = `${cleanClientId}.${timestampSec}`;

  // Prefer Web Crypto RSA-OAEP SHA-1 for SPKI PEMs (native on Cloudflare Workers & Node 18+)
  if (normalizedPem.includes('BEGIN PUBLIC KEY') && globalThis.crypto?.subtle) {
    try {
      const b64 = normalizedPem
        .replace(/-----BEGIN [A-Z0-9 ]+-----/gi, '')
        .replace(/-----END [A-Z0-9 ]+-----/gi, '')
        .replace(/\s+/g, '');
      if (!b64) {
        throw new Error('Empty PEM public key body');
      }
      const binStr = atob(b64);
      const derBytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) derBytes[i] = binStr.charCodeAt(i);
      const cryptoKey = await globalThis.crypto.subtle.importKey(
        'spki',
        derBytes.buffer,
        { name: 'RSA-OAEP', hash: 'SHA-1' },
        false,
        ['encrypt']
      );
      const encrypted = await globalThis.crypto.subtle.encrypt(
        { name: 'RSA-OAEP' },
        cryptoKey,
        new TextEncoder().encode(plainData)
      );
      const encBytes = new Uint8Array(encrypted);
      let binOut = '';
      for (let i = 0; i < encBytes.length; i++) binOut += String.fromCharCode(encBytes[i]);
      return btoa(binOut);
    } catch {
      // Fall through to node:crypto publicEncrypt fallback
    }
  }

  const encryptedBuffer = crypto.publicEncrypt(
    {
      key: normalizedPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha1'
    },
    Buffer.from(plainData, 'utf8')
  );
  return encryptedBuffer.toString('base64');
}

/**
 * Initiates Instant Rider Nighttime Payout via Cashfree Payouts V2 API
 */
export async function initiateRiderPayout({
  transferId,
  amount,
  riderPin,
  upiVpa,
  bankAccountNo = '',
  bankIfsc = '',
  phone = '',
  name = 'Delivery Partner',
  env = null,
  fetchFn = null
}) {
  const cfg = getCashfreeConfig(env);
  const parsedAmt = Number(amount);
  if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
    return {
      success: false,
      error: 'Valid positive payout amount is required'
    };
  }
  const cleanAmount = Math.max(1, Math.round(parsedAmt * 100) / 100);
  const cleanPin = String(riderPin || '').trim();
  const cleanTransferId = String(transferId || `payout_rd_${cleanPin}_${Date.now()}`);
  const cleanUpi = String(upiVpa || '').trim();
  const cleanAccount = String(bankAccountNo || '').replace(/\s+/g, '').trim();
  const cleanIfsc = String(bankIfsc || '').replace(/\s+/g, '').toUpperCase().trim();
  const httpFetch = typeof fetchFn === 'function' ? fetchFn : fetch;

  if (!cfg.isPayoutConfigured) {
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
      riderPin: cleanPin,
      status: 'SUCCESS',
      utr: `UTR_MOCK_${Date.now()}`,
      paidAt: Date.now(),
      message: `Simulated Cashfree Payout of ₹${cleanAmount} to rider ${name} (UPI: ${cleanUpi || cleanPhone(phone) + '@upi'})`
    };
  }

  if (cleanUpi && !/^[^\s@]{2,}@[^\s@]{2,}$/.test(cleanUpi)) {
    return {
      success: false,
      error: 'Invalid rider UPI ID (VPA) format. Expected format like 9876543210@ybl'
    };
  }

  if (!cleanUpi && !(cleanAccount && cleanIfsc)) {
    return {
      success: false,
      error: 'Rider UPI ID (VPA) or bank account + IFSC is required for Cashfree Payout'
    };
  }

  try {
    const buildHeaders = async () => {
      const headers = {
        'x-client-id': cfg.payoutAppId,
        'x-client-secret': cfg.payoutSecretKey,
        'Content-Type': 'application/json',
        'x-api-version': '2024-01-01'
      };
      if (cfg.payoutPublicKey) {
        const cfSig = await generateCashfreePayoutSignature(cfg.payoutAppId, cfg.payoutPublicKey);
        if (cfSig) headers['x-cf-signature'] = cfSig;
      }
      return headers;
    };

    const safePinPart = (cleanPin.replace(/[^a-zA-Z0-9_-]/g, '') || 'rider').slice(0, 24);
    const instrRaw = cleanUpi
      ? `upi:${cleanUpi.toLowerCase()}`
      : `bank:${cleanAccount.toUpperCase()}:${cleanIfsc}`;
    const instrDigest = crypto.createHash('sha256').update(instrRaw).digest('hex').slice(0, 12);
    let beneficiaryId = `rider_${safePinPart}_${instrDigest}`.slice(0, 50);
    const beneficiaryName = String(name || 'Delivery Partner')
      .replace(/[^a-zA-Z\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || 'Delivery Partner';
    const riderPhone = cleanPhone(phone) || '9999999999';

    // 1. Register / ensure beneficiary in Cashfree Payouts V2
    const beneficiaryPayload = {
      beneficiary_id: beneficiaryId,
      beneficiary_name: beneficiaryName,
      beneficiary_instrument_details: cleanUpi
        ? { vpa: cleanUpi }
        : { bank_account_number: cleanAccount, bank_ifsc: cleanIfsc },
      beneficiary_contact_details: {
        beneficiary_phone: riderPhone,
        beneficiary_country_code: '+91'
      }
    };

    const benResp = await httpFetch(`${cfg.payoutV2BaseUrl}/beneficiary`, {
      method: 'POST',
      headers: await buildHeaders(),
      body: JSON.stringify(beneficiaryPayload)
    });
    const benData = await benResp.json().catch(() => ({}));
    const benSubcode = String(benData?.subcode || benData?.code || '').toLowerCase();
    const benMessage = String(benData?.message || '').toLowerCase();
    const isSameIdExists = benSubcode === 'beneficiary_id_already_exists' || benMessage.includes('given beneficiary_id');
    const isInstrumentExists = benResp.status === 409 || benSubcode.includes('already_exists') || benMessage.includes('already exists');

    if (!benResp.ok) {
      if (isSameIdExists) {
        // Exact hashed beneficiary_id already exists for this normalized UPI/bank
      } else if (isInstrumentExists) {
        const inlineExistingId = benData?.data?.beneficiary_id || benData?.beneficiary_id;
        if (inlineExistingId) {
          beneficiaryId = String(inlineExistingId);
        } else if (!cleanUpi && cleanAccount && cleanIfsc) {
          const lookupResp = await httpFetch(
            `${cfg.payoutV2BaseUrl}/beneficiary?bank_account_number=${encodeURIComponent(cleanAccount)}&bank_ifsc=${encodeURIComponent(cleanIfsc)}`,
            { method: 'GET', headers: await buildHeaders() }
          ).catch(() => null);
          const lookupData = lookupResp ? await lookupResp.json().catch(() => ({})) : {};
          const lookedUpId = lookupData?.beneficiary_id || lookupData?.data?.beneficiary_id;
          if (!lookedUpId) {
            return {
              success: false,
              error: benData?.message || 'Cashfree beneficiary instrument conflict; could not resolve existing beneficiary_id',
              code: benData?.subcode || benData?.code
            };
          }
          beneficiaryId = String(lookedUpId);
        } else {
          return {
            success: false,
            error: benData?.message || 'Cashfree beneficiary instrument conflict; could not resolve existing beneficiary_id',
            code: benData?.subcode || benData?.code
          };
        }
      } else {
        return {
          success: false,
          error: benData?.message || 'Cashfree beneficiary registration failed',
          code: benData?.subcode || benData?.code
        };
      }
    }

    // 2. Initiate Standard Transfer V2 referencing registered beneficiary_id
    const transferPayload = {
      transfer_id: cleanTransferId,
      transfer_amount: cleanAmount,
      transfer_mode: cleanUpi ? 'upi' : 'banktransfer',
      beneficiary_details: {
        beneficiary_id: beneficiaryId
      },
      transfer_remarks: `Savera Paradise Rider Payout ${cleanPin}`.replace(/[^a-zA-Z0-9\s#-]/g, '').slice(0, 70)
    };

    const resp = await httpFetch(`${cfg.payoutV2BaseUrl}/transfers`, {
      method: 'POST',
      headers: await buildHeaders(),
      body: JSON.stringify(transferPayload)
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return {
        success: false,
        error: data?.message || 'Cashfree Payout initiation failed',
        code: data?.subcode || data?.code
      };
    }

    const status = String(data?.status || 'PENDING').toUpperCase();
    if (status === 'FAILED' || status === 'REJECTED' || status === 'REVERSED') {
      return {
        success: false,
        error: data?.status_description || data?.message || `Cashfree transfer rejected (${status})`,
        status,
        transferId: cleanTransferId,
        code: data?.subcode || data?.code
      };
    }

    return {
      success: true,
      transferId: cleanTransferId,
      cfTransferId: data?.cf_transfer_id || null,
      beneficiaryId,
      amount: cleanAmount,
      status,
      utr: data?.transfer_utr || data?.utr || null,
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

export function cleanPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

const payoutRollbackSnapshotCache = new Map();

function prunePayoutRollbackCache() {
  const now = Date.now();
  for (const [k, entry] of payoutRollbackSnapshotCache.entries()) {
    if (!entry || (now - (Number(entry.ts) || 0)) > 7 * 24 * 3600 * 1000) {
      payoutRollbackSnapshotCache.delete(k);
    }
  }
  while (payoutRollbackSnapshotCache.size > 200) {
    const firstKey = payoutRollbackSnapshotCache.keys().next().value;
    if (!firstKey) break;
    payoutRollbackSnapshotCache.delete(firstKey);
  }
}

function getRidersRosterStore(sb) {
  if (!sb || typeof sb.from !== 'function') return null;
  const tbl = sb.from('store_settings');
  if (!tbl || typeof tbl.select !== 'function' || typeof tbl.eq !== 'function') return null;
  return tbl;
}

async function readPayoutSnapshotsState(sb) {
  const tbl = getRidersRosterStore(sb);
  if (!tbl) return null;
  const { data: row } = await tbl
    .select('settings')
    .eq('id', 'riders_roster')
    .maybeSingle();
  const curSettings = (row?.settings && typeof row.settings === 'object' && !Array.isArray(row.settings))
    ? { ...row.settings }
    : {};
  const map = (curSettings.payoutRollbackSnapshots && typeof curSettings.payoutRollbackSnapshots === 'object')
    ? { ...curSettings.payoutRollbackSnapshots }
    : {};
  return { tbl, curSettings, map };
}

export async function savePayoutRollbackSnapshot({
  transferId,
  riderPin,
  prevPaidAt = null,
  prevAmountPaid = 0,
  prevMethodPref = 'cash',
  amount = 0,
  newPaidAt = null,
  sb = null
}) {
  const cleanTid = String(transferId || '').trim();
  const cleanPin = String(riderPin || '').trim();
  if (!cleanTid || !cleanPin) return null;
  const entry = {
    transferId: cleanTid,
    riderPin: cleanPin,
    prevPaidAt: (prevPaidAt !== null && prevPaidAt !== undefined && Number(prevPaidAt) > 0) ? Number(prevPaidAt) : null,
    prevAmountPaid: Math.max(0, Number(prevAmountPaid) || 0),
    prevMethodPref: String(prevMethodPref || 'cash'),
    amount: Math.max(0, Number(amount) || 0),
    newPaidAt: (newPaidAt !== null && newPaidAt !== undefined && Number(newPaidAt) > 0) ? Number(newPaidAt) : null,
    reverted: false,
    ts: Date.now()
  };
  prunePayoutRollbackCache();
  payoutRollbackSnapshotCache.set(cleanTid, entry);

  try {
    const state = await readPayoutSnapshotsState(sb);
    if (state && typeof state.tbl.upsert === 'function') {
      const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
      const prunedMap = {};
      const sortedEntries = Object.entries(state.map)
        .filter(([, v]) => v && (Number(v.ts) || 0) >= cutoff)
        .sort((a, b) => (Number(a[1]?.ts) || 0) - (Number(b[1]?.ts) || 0))
        .slice(-49);
      for (const [k, v] of sortedEntries) prunedMap[k] = v;
      prunedMap[cleanTid] = entry;
      await sb.from('store_settings').upsert({
        id: 'riders_roster',
        settings: { ...state.curSettings, payoutRollbackSnapshots: prunedMap },
        updated_at: new Date().toISOString()
      });
    }
  } catch {}
  return entry;
}

async function loadPayoutRollbackSnapshot(transferId, sb = null) {
  const cleanTid = String(transferId || '').trim();
  if (!cleanTid) return null;
  const cached = payoutRollbackSnapshotCache.get(cleanTid);
  if (cached) return cached;
  try {
    const state = await readPayoutSnapshotsState(sb);
    const snap = state?.map?.[cleanTid] || null;
    if (snap) {
      payoutRollbackSnapshotCache.set(cleanTid, snap);
      return snap;
    }
  } catch {}
  return null;
}

async function markPayoutRollbackSnapshotReverted(transferId, sb = null) {
  const cleanTid = String(transferId || '').trim();
  if (!cleanTid) return;
  const cached = payoutRollbackSnapshotCache.get(cleanTid);
  if (cached) {
    cached.reverted = true;
    payoutRollbackSnapshotCache.set(cleanTid, cached);
  }
  try {
    const state = await readPayoutSnapshotsState(sb);
    if (state && state.map[cleanTid] && typeof state.tbl.upsert === 'function') {
      state.map[cleanTid] = { ...state.map[cleanTid], reverted: true };
      await sb.from('store_settings').upsert({
        id: 'riders_roster',
        settings: { ...state.curSettings, payoutRollbackSnapshots: state.map },
        updated_at: new Date().toISOString()
      });
    }
  } catch {}
}

export async function recordVerifiedCashfreePayoutWebhook({
  transferId,
  transferStatus,
  amount = 0,
  env = null,
  sb: providedSb = null
}) {
  let sb = providedSb;
  if (!sb) {
    const { supabaseUrl, serviceKey } = getSupabaseServiceCreds(env);
    if (!supabaseUrl || !serviceKey) {
      return { updated: false };
    }
    const { createClient } = await import('@supabase/supabase-js');
    sb = createClient(supabaseUrl, serviceKey);
  }
  const match = String(transferId || '').match(/^payout_(?:rd_)?([a-zA-Z0-9]{3,12})(?:_|$)/);
  const riderPin = match ? match[1] : '';
  if (!riderPin) {
    return { updated: false };
  }
  const upperStatus = String(transferStatus || '').toUpperCase();

  if (upperStatus === 'SUCCESS') {
    let existing = null;
    try {
      const { data } = await sb
        .from('riders')
        .select('pin, payout_paid_at, payout_amount_paid')
        .eq('pin', riderPin)
        .maybeSingle();
      existing = data || null;
    } catch {}
    const prevPaidAt = Number(existing?.payout_paid_at) || 0;
    const isRecentSameShift = prevPaidAt > 0 && (Date.now() - prevPaidAt < 16 * 3600 * 1000);
    const updateFields = {
      payout_paid_at: Math.max(Date.now(), prevPaidAt),
      payout_method_pref: 'cashfree_upi'
    };
    const amtNum = Number(amount) || 0;
    if (amtNum > 0) {
      updateFields.payout_amount_paid = isRecentSameShift
        ? Math.max(Number(existing?.payout_amount_paid) || 0, amtNum)
        : amtNum;
    }
    const { error } = await sb.from('riders').update(updateFields).eq('pin', riderPin);
    if (error) throw error;
    return { updated: true, riderPin, status: upperStatus };
  }

  if (['FAILED', 'REJECTED', 'REVERSED'].includes(upperStatus)) {
    const snapshot = await loadPayoutRollbackSnapshot(transferId, sb);
    if (snapshot?.reverted) {
      return { updated: false, idempotent: true, riderPin, status: upperStatus };
    }

    let existing = null;
    try {
      const ridersTable = sb.from('riders');
      if (ridersTable && typeof ridersTable.select === 'function') {
        const { data } = await ridersTable
          .select('pin, payout_paid_at, payout_amount_paid, payout_method_pref')
          .eq('pin', riderPin)
          .maybeSingle();
        existing = data || null;
      }
    } catch {}

    const failedAmt = Number(amount) || Number(snapshot?.amount) || 0;
    let rollbackPatch = {
      payout_paid_at: null,
      payout_amount_paid: 0
    };

    if (snapshot) {
      const currentPaidMs = Number(existing?.payout_paid_at) || 0;
      const basePaidAmt = (existing && existing.payout_amount_paid !== undefined && existing.payout_amount_paid !== null)
        ? (Number(existing.payout_amount_paid) || 0)
        : (Number(snapshot.prevAmountPaid) + failedAmt);
      const nextAmt = failedAmt > 0
        ? Math.max(0, Math.round((basePaidAmt - failedAmt) * 100) / 100)
        : Math.max(0, Number(snapshot.prevAmountPaid) || 0);
      const newerSettlementOccurred = Boolean(
        existing &&
        snapshot.newPaidAt &&
        currentPaidMs > Number(snapshot.newPaidAt) + 1000
      );
      if (newerSettlementOccurred) {
        rollbackPatch = {
          payout_paid_at: currentPaidMs || null,
          payout_amount_paid: nextAmt
        };
      } else {
        const restoredPaidAt = (snapshot.prevPaidAt && nextAmt > 0) ? Number(snapshot.prevPaidAt) : null;
        rollbackPatch = {
          payout_paid_at: restoredPaidAt,
          payout_amount_paid: restoredPaidAt ? nextAmt : 0,
          ...(restoredPaidAt && snapshot.prevMethodPref ? { payout_method_pref: snapshot.prevMethodPref } : {})
        };
      }
    } else if (existing) {
      const currentPaidAmt = Number(existing.payout_amount_paid) || 0;
      const remainingAmt = (failedAmt > 0 && currentPaidAmt > failedAmt)
        ? Math.max(0, Math.round((currentPaidAmt - failedAmt) * 100) / 100)
        : 0;
      if (remainingAmt > 0) {
        rollbackPatch = {
          payout_paid_at: existing.payout_paid_at || null,
          payout_amount_paid: remainingAmt
        };
      }
    }

    const { error } = await sb.from('riders').update(rollbackPatch).eq('pin', riderPin);
    if (error) throw error;
    if (snapshot) {
      await markPayoutRollbackSnapshotReverted(transferId, sb);
    }
    return { updated: true, riderPin, status: upperStatus, restoredPatch: rollbackPatch };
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
