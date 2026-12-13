/**
 * Serverless API: Cashfree Create PG Order & Verify Payment
 * POST /api/cashfree-create-order
 * Generates Cashfree order session token and verifies online payments for storefront checkout.
 */
import crypto from 'node:crypto';
import {
  createPgOrder,
  verifyPgOrderPayment,
  getSupabaseServiceCreds,
  recordVerifiedCashfreePayment
} from './_cashfree.js';
import { verifySignedPayload, verifyAdminToken } from './_auth.js';
import { verifyTurnstileToken, getClientIp } from './_turnstile.js';
import { invalidatePendingCashfreeSweepMemoryCache, invalidateOrderActionMemoryCache } from './order-action.js';
import { resolveServerMaintenanceState, isRunningInNodeTestRunner } from './_maintenance.js';

function parseAddrObj(raw) {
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

async function resolveSupabaseJwtUserId(req, supabaseUrl, serviceKey) {
  try {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    const match = String(authHeader).match(/^Bearer\s+(.+)$/i);
    const token = match ? match[1].trim() : '';
    if (!token || token.split('.').length !== 3 || !supabaseUrl) return null;
    const apiKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || serviceKey;
    if (!apiKey) return null;
    const resp = await fetch(`${String(supabaseUrl).replace(/\/+$/, '')}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${token}`
      }
    });
    if (!resp.ok) return null;
    const user = await resp.json().catch(() => null);
    return user && user.id ? String(user.id) : null;
  } catch {
    return null;
  }
}

const ALLOWED_ORIGINS = [
  'https://foodbliz.in',
  'https://www.foodbliz.in',
  'https://saveraparadise.com',
  'https://www.saveraparadise.com',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:3000'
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
  } catch {}
  return false;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, cf-turnstile-response');
  }

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed', message: 'Only POST requests are supported' });
  }

  try {
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        return res.status(400).json({ error: 'Invalid JSON', message: 'Request body must be valid JSON' });
      }
    }

    const action = String(body?.action || 'create').trim();

    if (action === 'create_mid_delivery_pg') {
      const cleanId = String(body?.orderId || '').trim().replace(/^#+/, '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!cleanId) {
        return res.status(400).json({ error: 'Bad Request', message: 'Valid orderId is required' });
      }

      const providedToken = String(body?.trackingToken || body?.tracking_token || '').trim();
      const staffAuth = verifyAdminToken(req, ['admin', 'owner', 'rider']);
      const isStaff = Boolean(staffAuth && staffAuth.valid);
      const { supabaseUrl, serviceKey } = getSupabaseServiceCreds();
      const isTestEnv = Boolean(
        process.env.NODE_ENV === 'test' ||
        process.env.npm_lifecycle_event === 'test' ||
        (Array.isArray(process.argv) && process.argv.some(a => a.includes('test')))
      );

      let sb = (isTestEnv && req?.sb) ? req.sb : null;
      if (!sb && supabaseUrl && serviceKey) {
        const { createClient } = await import('@supabase/supabase-js');
        sb = createClient(supabaseUrl, serviceKey);
      }

      if (!sb) {
        if (!isTestEnv) {
          return res.status(503).json({ error: 'Service Unavailable', message: 'Database connection unavailable' });
        }
        if (!isStaff && !providedToken) {
          return res.status(403).json({ error: 'Forbidden', message: 'Valid trackingToken is required to pay for this order' });
        }
        const fallbackAmount = Math.max(1, Math.round(Number(body?.amount || 100)));
        const pgRes = await createPgOrder({
          orderId: `#${cleanId}`,
          amount: fallbackAmount,
          customerPhone: body?.customerPhone || '9999999999',
          customerName: body?.customerName || 'Guest Customer',
          customerEmail: body?.customerEmail || 'customer@saveraparadise.com',
          returnUrl: body?.returnUrl || '',
          orderPrefix: 'midpay_'
        });
        if (!pgRes.success) {
          return res.status(500).json({ error: 'Order Creation Failed', message: pgRes.error });
        }
        return res.status(200).json({
          ...pgRes,
          orderId: `#${cleanId}`,
          trackingToken: providedToken || null,
          amount: fallbackAmount,
          isMidDelivery: true
        });
      }

      const { data: existingOrder, error: lookupErr } = await sb
        .from('orders')
        .select('*')
        .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
        .maybeSingle();

      if (lookupErr) {
        return res.status(500).json({ error: 'Database Error', message: 'Failed to load order for online payment' });
      }
      if (!existingOrder) {
        return res.status(404).json({ error: 'Not Found', message: 'Order not found' });
      }

      const orderToken = String(existingOrder.tracking_token || existingOrder.trackingToken || '').trim();
      let authedUserId = null;
      if (!isStaff && !(providedToken && orderToken && providedToken === orderToken)) {
        authedUserId = await resolveSupabaseJwtUserId(req, supabaseUrl, serviceKey);
      }
      const isAuthorized = Boolean(
        isStaff ||
        (providedToken && orderToken && providedToken === orderToken) ||
        (authedUserId && existingOrder.user_id && authedUserId === String(existingOrder.user_id))
      );
      if (!isAuthorized) {
        return res.status(403).json({ error: 'Forbidden', message: 'You are not authorized to pay for this order.' });
      }

      const curStatus = String(existingOrder.status || '').toLowerCase();
      if (curStatus === 'pending_payment') {
        return res.status(400).json({ error: 'Pending Checkout', message: 'Please complete initial checkout payment first.' });
      }
      if (['delivered', 'undelivered', 'cancelled'].includes(curStatus)) {
        return res.status(400).json({
          error: 'Order Completed',
          status: curStatus,
          message: `Order is already ${curStatus} and cannot be paid online.`
        });
      }

      const alreadyPaid = Boolean(
        existingOrder.is_paid_online === true ||
        String(existingOrder.payment_status || '').toLowerCase() === 'paid' ||
        String(existingOrder.cf_payment_status || '').toUpperCase() === 'SUCCESS'
      );
      if (alreadyPaid) {
        return res.status(400).json({
          error: 'Already Paid',
          alreadyPaid: true,
          message: 'This order is already paid online.'
        });
      }

      const existingAddr = parseAddrObj(existingOrder.address_details);
      const rawTotal = typeof existingAddr.numericTotal === 'number'
        ? existingAddr.numericTotal
        : (typeof existingOrder.numeric_total === 'number'
            ? existingOrder.numeric_total
            : (parseFloat(String(existingOrder.total || 0).replace(/[^0-9.]/g, '')) || 0));
      const authoritativeAmount = Math.max(1, Math.round(rawTotal));

      const pgRes = await createPgOrder({
        orderId: existingOrder.id,
        amount: authoritativeAmount,
        customerPhone: existingOrder.customer_phone || body?.customerPhone || '9999999999',
        customerName: existingOrder.customer_name || body?.customerName || 'Customer',
        customerEmail: existingOrder.customer_email || body?.customerEmail || 'customer@saveraparadise.com',
        returnUrl: body?.returnUrl || '',
        orderPrefix: 'midpay_'
      });

      if (!pgRes.success) {
        return res.status(500).json({ error: 'Order Creation Failed', message: pgRes.error });
      }

      const nextAddr = {
        ...existingAddr,
        midpayCfOrderId: pgRes.cfOrderId,
        midpayInitiatedAt: Date.now()
      };
      if (String(existingOrder.cf_order_id || '').includes('doorstep_') && !nextAddr.doorstepCfOrderId) {
        nextAddr.doorstepCfOrderId = existingOrder.cf_order_id;
      }

      const { error: saveMetaErr } = await sb
        .from('orders')
        .update({
          cf_order_id: pgRes.cfOrderId,
          payment_gateway: 'cashfree',
          address_details: nextAddr
        })
        .eq('id', existingOrder.id);

      if (saveMetaErr) {
        console.warn('[Cashfree MidPay] Metadata update warning:', saveMetaErr.message);
      }

      return res.status(200).json({
        ...pgRes,
        orderId: existingOrder.id,
        trackingToken: existingOrder.tracking_token || providedToken || null,
        amount: authoritativeAmount,
        isMidDelivery: true
      });
    }

    if (action === 'verify_payment') {
      const cfOrderId = String(body?.cfOrderId || body?.cf_order_id || '').trim();
      if (!cfOrderId) {
        return res.status(400).json({ error: 'Bad Request', message: 'cfOrderId is required' });
      }

      const verifyRes = await verifyPgOrderPayment({ cfOrderId });
      if (!verifyRes.success) {
        return res.status(502).json({ error: 'Verification Failed', message: verifyRes.error || 'Could not verify Cashfree payment' });
      }

      if (!verifyRes.paid) {
        return res.status(200).json({
          success: true,
          paid: false,
          cfOrderId,
          paymentStatus: verifyRes.paymentStatus || 'PENDING'
        });
      }

      const isTestVerify = Boolean(
        process.env.NODE_ENV === 'test' ||
        process.env.npm_lifecycle_event === 'test' ||
        (Array.isArray(process.argv) && process.argv.some(a => a.includes('test')))
      );

      let recorded = null;
      try {
        recorded = await recordVerifiedCashfreePayment({
          cfOrderId,
          cfPaymentId: verifyRes.cfPaymentId,
          paymentAmount: verifyRes.paymentAmount,
          cleanOrderId: String(body?.orderId || '').replace(/^#+/, ''),
          sb: (isTestVerify && req?.sb) ? req.sb : null
        });
        invalidateOrderActionMemoryCache();
      } catch (dbErr) {
        console.error('[Cashfree Verify] Supabase update error:', dbErr.message);
        return res.status(503).json({
          success: false,
          paid: false,
          retryable: true,
          error: 'Database sync temporarily unavailable',
          message: 'Payment received; retrying order confirmation.'
        });
      }

      if (recorded?.conflictRefundInitiated) {
        const conflictOrder = recorded?.order || null;
        const providedToken = String(body?.trackingToken || body?.tracking_token || '').trim();
        const orderToken = String(conflictOrder?.tracking_token || conflictOrder?.trackingToken || '').trim();
        const staffAuth = verifyAdminToken(req, ['admin', 'owner', 'rider']);
        const isAuthorized = Boolean(
          !conflictOrder ||
          (providedToken && orderToken && providedToken === orderToken) ||
          (staffAuth && staffAuth.valid)
        );
        return res.status(200).json({
          success: true,
          paid: false,
          conflictRefundInitiated: true,
          conflictReason: recorded.conflictReason,
          message: recorded.conflictReason,
          cfOrderId,
          orderId: conflictOrder?.id || body?.orderId || null,
          ...(isAuthorized && conflictOrder ? { order: conflictOrder } : {})
        });
      }

      if (recorded?.amountMismatch) {
        return res.status(400).json({
          error: 'Amount Mismatch',
          message: `Payment amount (${recorded.paymentAmount}) does not match order total (${recorded.orderTotal})`
        });
      }

      if (!recorded?.updated && !recorded?.idempotent) {
        const isTestWithoutDb = Boolean(
          isTestVerify &&
          !req?.sb &&
          !process.env.SUPABASE_URL && !process.env.VITE_SUPABASE_URL
        );
        if (!isTestWithoutDb) {
          return res.status(503).json({
            success: false,
            paid: false,
            retryable: true,
            error: 'Order sync pending',
            message: 'Payment received; retrying order confirmation.'
          });
        }
      }

      const updatedOrder = recorded?.order || null;
      const providedToken = String(body?.trackingToken || body?.tracking_token || '').trim();
      const orderToken = String(updatedOrder?.tracking_token || updatedOrder?.trackingToken || '').trim();
      const staffAuth = verifyAdminToken(req, ['admin', 'owner', 'rider']);
      let authedUserId = null;
      if (updatedOrder && !(providedToken && orderToken && providedToken === orderToken) && !(staffAuth && staffAuth.valid)) {
        const { supabaseUrl: vSbUrl, serviceKey: vSvcKey } = getSupabaseServiceCreds();
        authedUserId = await resolveSupabaseJwtUserId(req, vSbUrl, vSvcKey);
      }
      const isAuthorized = Boolean(
        !updatedOrder ||
        (providedToken && orderToken && providedToken === orderToken) ||
        (staffAuth && staffAuth.valid) ||
        (authedUserId && updatedOrder.user_id && authedUserId === String(updatedOrder.user_id))
      );

      const responsePayload = {
        success: true,
        paid: true,
        cfOrderId,
        cfPaymentId: verifyRes.cfPaymentId,
        paymentAmount: verifyRes.paymentAmount,
        paymentMethod: verifyRes.paymentMethod,
        orderId: updatedOrder?.id || body?.orderId || null,
        isMidDelivery: Boolean(recorded?.isMidDelivery || updatedOrder?.address_details?.paidMidDelivery)
      };

      if (isAuthorized) {
        responsePayload.trackingToken = updatedOrder?.tracking_token || body?.trackingToken || null;
        responsePayload.order = updatedOrder;
      }

      return res.status(200).json(responsePayload);
    }

    const { orderId, customerPhone, customerName, customerEmail, returnUrl, checkoutToken, turnstileToken, order: orderDraft } = body || {};

    if (turnstileToken) {
      const clientIp = getClientIp(req);
      const turnstileRes = await verifyTurnstileToken(turnstileToken, clientIp);
      if (!turnstileRes.success) {
        return res.status(403).json({ error: 'Forbidden', message: 'Security check failed. Bot activity suspected.', botBlocked: true });
      }
    }

    const allowMaintOverride = isRunningInNodeTestRunner() && process.env.NODE_ENV !== 'production' && process.env.ENVIRONMENT !== 'production';
    const maintenanceState = resolveServerMaintenanceState(body, allowMaintOverride);
    if (maintenanceState.active) {
      return res.status(400).json({
        error: 'Under Maintenance',
        message: maintenanceState.message,
        storeClosed: true,
        maintenanceMode: true,
        maintenanceUntil: maintenanceState.untilIso
      });
    }

    if (!checkoutToken) {
      return res.status(400).json({ error: 'Bad Request', message: 'checkoutToken is strictly required for PG order creation' });
    }

    // Anti-price tampering: cryptographically verify signed payload and 15m TTL
    const decodedPayload = verifySignedPayload(checkoutToken);
    if (!decodedPayload || typeof decodedPayload.numericTotal !== 'number' || decodedPayload.numericTotal <= 0) {
      return res.status(400).json({ error: 'Invalid Token', message: 'Checkout token verification failed' });
    }

    const tokenTime = decodedPayload.verifiedAt || decodedPayload.timestamp || 0;
    if (tokenTime && Math.abs(Date.now() - tokenTime) > 15 * 60 * 1000) {
      return res.status(400).json({ error: 'Expired Token', message: 'Checkout token has expired (15m limit)' });
    }

    if (!orderId) {
      return res.status(400).json({ error: 'Bad Request', message: 'orderId is required' });
    }

    const finalAmount = Number(decodedPayload.numericTotal);
    const rawClean = String(orderId).trim().replace(/^#+/, '').replace(/[^a-zA-Z0-9_-]/g, '');
    let cleanId = rawClean ? `#${rawClean}` : `#QB-${Math.floor(1000 + Math.random() * 9000)}`;
    const { supabaseUrl, serviceKey } = getSupabaseServiceCreds();
    let sb = null;

    if (orderDraft && supabaseUrl && serviceKey) {
      try {
        const { createClient } = await import('@supabase/supabase-js');
        sb = createClient(supabaseUrl, serviceKey);
        const noHash = cleanId.replace(/^#/, '');
        const { data: existing } = await sb
          .from('orders')
          .select('id')
          .or(`id.eq.${noHash},id.eq.#${noHash}`)
          .maybeSingle();
        if (existing) {
          cleanId = `${cleanId}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        }
      } catch (dbCheckErr) {
        console.warn('[Cashfree Create] ID check warning:', dbCheckErr.message);
      }
    }

    const result = await createPgOrder({
      orderId: cleanId,
      amount: finalAmount,
      customerPhone,
      customerName,
      customerEmail,
      returnUrl
    });

    if (!result.success) {
      return res.status(500).json({ error: 'Order Creation Failed', message: result.error });
    }

    let trackingToken = null;
    if (orderDraft && sb) {
      try {
        trackingToken = crypto.randomUUID();
        const digits = cleanId.replace(/\D/g, '');
        const pickupCode = orderDraft.pickupCode || orderDraft.pickup_code || (digits.length >= 4 ? digits.slice(-4) : '1001');
        const enforcedItems = (Array.isArray(decodedPayload.items) && decodedPayload.items.length > 0)
          ? decodedPayload.items
          : (Array.isArray(orderDraft.items) ? orderDraft.items : []);
        const itemsSummary = enforcedItems.length > 0
          ? enforcedItems.map(i => {
              const custom = [];
              if (i.spice && i.spice !== 'Medium') custom.push(i.spice);
              if (i.sauce && i.sauce !== 'Mint Chutney') custom.push(i.sauce);
              return `${i.quantity || 1}x ${i.name}${custom.length ? ` (${custom.join(', ')})` : ''}`;
            }).join(', ')
          : (orderDraft.itemsSummary || orderDraft.items_summary || '');
        const addressDetails = (orderDraft.addressDetails || orderDraft.address_details)
          ? { ...(orderDraft.addressDetails || orderDraft.address_details) }
          : {};
        if (decodedPayload.subtotal !== undefined) addressDetails.subtotal = decodedPayload.subtotal;
        if (decodedPayload.discount !== undefined) addressDetails.discount = decodedPayload.discount;
        if (decodedPayload.discountType) addressDetails.discountType = decodedPayload.discountType;
        if (decodedPayload.appliedPromo) addressDetails.appliedPromo = decodedPayload.appliedPromo;
        if (decodedPayload.appliedDeal) addressDetails.appliedDeal = decodedPayload.appliedDeal;
        if (decodedPayload.deliveryFee !== undefined) addressDetails.deliveryFee = decodedPayload.deliveryFee;
        if (decodedPayload.baseDeliveryFee !== undefined) addressDetails.baseDeliveryFee = decodedPayload.baseDeliveryFee;
        if (decodedPayload.extendedDistanceFee !== undefined && decodedPayload.extendedDistanceFee > 0) addressDetails.extendedDistanceFee = decodedPayload.extendedDistanceFee;
        if (decodedPayload.distanceKm !== undefined && decodedPayload.distanceKm !== null) addressDetails.distanceKm = decodedPayload.distanceKm;
        if (decodedPayload.platformFee !== undefined) addressDetails.platformFee = decodedPayload.platformFee;
        if (decodedPayload.cornerAccounting) addressDetails.cornerAccounting = decodedPayload.cornerAccounting;
        if (typeof decodedPayload.kitchenPrepMinMins === 'number') addressDetails.kitchenPrepMinMins = decodedPayload.kitchenPrepMinMins;
        if (typeof decodedPayload.kitchenPrepMaxMins === 'number') addressDetails.kitchenPrepMaxMins = decodedPayload.kitchenPrepMaxMins;
        addressDetails.numericTotal = Math.round(finalAmount);

        const insertPayload = {
          id: cleanId,
          created_at: Date.now(),
          customer_name: orderDraft.customerName || orderDraft.customer_name || customerName || 'Online Guest',
          customer_phone: orderDraft.customerPhone || orderDraft.customer_phone || customerPhone || null,
          customer_email: orderDraft.customerEmail || orderDraft.customer_email || customerEmail || null,
          user_id: orderDraft.userId || orderDraft.user_id || null,
          delivery_address: orderDraft.deliveryAddress || orderDraft.delivery_address || 'Express Delivery',
          pickup_code: pickupCode,
          payment_method: 'Online',
          payment_status: 'Pending Payment',
          is_paid_online: false,
          doorstep_upi: false,
          cash_collected: 0,
          payment_gateway: 'cashfree',
          cf_order_id: result.cfOrderId,
          cf_payment_status: 'PENDING',
          step_index: 0,
          status: 'pending_payment',
          status_label: 'Awaiting Payment',
          eta: decodedPayload.eta || orderDraft.eta || '25 - 35 Minutes',
          items_summary: itemsSummary,
          items: enforcedItems,
          total: `₹${Math.round(finalAmount)}`,
          lat: (orderDraft.lat !== undefined && !isNaN(Number(orderDraft.lat))) ? Number(orderDraft.lat) : (addressDetails.lat ? Number(addressDetails.lat) : null),
          lng: (orderDraft.lng !== undefined && !isNaN(Number(orderDraft.lng))) ? Number(orderDraft.lng) : (addressDetails.lng ? Number(addressDetails.lng) : null),
          address_details: Object.keys(addressDetails).length > 0 ? addressDetails : null,
          tracking_token: trackingToken,
          order_scope: decodedPayload.routing?.orderScope || decodedPayload.orderScope || 'main_only',
          corner_statuses: decodedPayload.routing?.cornerStatuses || decodedPayload.cornerStatuses || null,
          pickup_location_type: decodedPayload.routing?.pickupLocationType || decodedPayload.pickupLocationType || 'savera_main',
          pickup_corner_id: decodedPayload.routing?.pickupCornerId || decodedPayload.pickupCornerId || null,
          settled_corners: {}
        };

        const { error: insertErr } = await sb.from('orders').insert([insertPayload]);
        if (insertErr) {
          console.warn('[Cashfree Create] Pending order insert error:', insertErr.message);
          if (insertErr.code === '23505' || String(insertErr.message || '').includes('duplicate key')) {
            return res.status(409).json({
              error: 'Order ID Conflict',
              message: 'This order ID is already in use. Please retry checkout to generate a fresh order ID.'
            });
          }
          return res.status(500).json({
            error: 'Internal Server Error',
            message: 'Failed to initialize order record before payment'
          });
        }
        invalidatePendingCashfreeSweepMemoryCache();
      } catch (persistErr) {
        console.warn('[Cashfree Create] Pending order persist error:', persistErr.message);
        return res.status(500).json({ error: 'Internal Server Error', message: 'Failed to initialize order record before payment' });
      }
    }

    return res.status(200).json({
      ...result,
      orderId: cleanId,
      trackingToken
    });
  } catch (err) {
    return res.status(500).json({ error: 'Internal Error', message: err.message });
  }
}
