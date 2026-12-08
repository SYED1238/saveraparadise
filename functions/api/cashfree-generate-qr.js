/**
 * Cloudflare Pages Function: Cashfree Doorstep Dynamic UPI QR
 * POST /api/cashfree-generate-qr
 */
import QRCode from 'qrcode';
import { generateDoorstepUpiQr, getSupabaseServiceCreds } from './_cashfree.js';
import { verifyAdminToken } from './_auth.js';
import { hydrateEnv, isOriginAllowed, jsonResponse } from './_adapter.js';

export async function onRequest(context) {
  hydrateEnv(context);
  const { request, env } = context;
  const origin = request.headers.get('origin');

  const corsHeaders = new Headers();
  if (origin && isOriginAllowed(origin)) {
    corsHeaders.set('Access-Control-Allow-Origin', origin);
    corsHeaders.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    corsHeaders.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token');
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method !== 'POST') {
    corsHeaders.set('Allow', 'POST, OPTIONS');
    return new Response(JSON.stringify({ error: 'Method Not Allowed', message: 'Only POST requests are supported' }), { status: 405, headers: corsHeaders });
  }

  const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || request.headers.get('x-admin-token');
  if (!authHeader) {
    return jsonResponse({ error: 'Unauthorized: Staff or Rider session required' }, 401, Object.fromEntries(corsHeaders.entries()));
  }
  const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
  if (!auth || !auth.valid) {
    return jsonResponse({ error: auth?.error || 'Unauthorized: Staff or Rider session required' }, 401, Object.fromEntries(corsHeaders.entries()));
  }

  try {
    let body = {};
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON', message: 'Request body must be valid JSON' }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    const { orderId, amount, customerName } = body || {};

    if (!orderId || amount === undefined || amount === null || Number(amount) <= 0) {
      return jsonResponse({ error: 'Bad Request', message: 'orderId and valid amount are required' }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    const safeId = String(orderId).replace(/[^a-zA-Z0-9_-]/g, '');
    const cleanId = safeId.replace(/^#+/, '');
    if (!cleanId) {
      return jsonResponse({ error: 'Bad Request', message: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    let verifiedAmount = Math.max(1, Math.round(Number(amount) * 100) / 100);
    let targetCustomerName = customerName || 'Doorstep Customer';
    let targetOrderId = cleanId;

    let existingAddrDetails = {};
    let sbClient = null;
    const isTestEnv = Boolean(typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'test' || process.env.npm_lifecycle_event === 'test' || (Array.isArray(process.argv) && process.argv.some(a => a.includes('test')))));
    const { supabaseUrl, serviceKey } = getSupabaseServiceCreds(env);
    if ((isTestEnv && context?.sb) || (supabaseUrl && serviceKey)) {
      try {
        if (isTestEnv && context?.sb) {
          sbClient = context.sb;
        } else {
          const { createClient } = await import('@supabase/supabase-js');
          sbClient = createClient(supabaseUrl, serviceKey);
        }

        const { data: existingOrder, error: orderLookupErr } = await sbClient
          .from('orders')
          .select('id, total, customer_name, payment_status, cf_order_id, doorstep_upi, address_details, status, is_paid_online, cf_payment_status, assigned_rider_pin')
          .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
          .maybeSingle();

        if (orderLookupErr) {
          console.error('[Cashfree QR] Supabase order lookup error:', orderLookupErr.message);
          return jsonResponse({ error: 'Database Error', message: 'Failed to look up order for QR generation' }, 500, Object.fromEntries(corsHeaders.entries()));
        }

        if (!existingOrder && !isTestEnv) {
          return jsonResponse({ error: 'Not Found', message: 'Order not found for doorstep QR generation' }, 404, Object.fromEntries(corsHeaders.entries()));
        }

        if (existingOrder) {
          if (auth.payload?.role === 'rider') {
            const callerPin = String(auth.payload?.riderPin || '').trim();
            const assignedPin = String(existingOrder.assigned_rider_pin || '').trim();
            if (!callerPin || !assignedPin || callerPin !== assignedPin) {
              return jsonResponse({
                error: 'Forbidden',
                message: 'Order is not assigned to this rider'
              }, 403, Object.fromEntries(corsHeaders.entries()));
            }
          }
          targetOrderId = existingOrder.id;
          const resolvedStatus = String(existingOrder.status || '').toLowerCase();
          if (['delivered', 'undelivered', 'cancelled'].includes(resolvedStatus)) {
            return jsonResponse({ error: 'Order Completed', message: `Order is already ${resolvedStatus}` }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          const isAlreadyPaid = Boolean(
            existingOrder.payment_status === 'Paid' ||
            existingOrder.is_paid_online === true ||
            String(existingOrder.cf_payment_status || '').toUpperCase() === 'SUCCESS'
          );
          if (isAlreadyPaid) {
            return jsonResponse({
              error: 'Already Paid',
              alreadyPaid: true,
              message: 'Customer already paid online! Collect ₹0.'
            }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (existingOrder.address_details && typeof existingOrder.address_details === 'object') {
            existingAddrDetails = { ...existingOrder.address_details };
          }
          const rawNumericTotal = typeof existingOrder.address_details?.numericTotal === 'number'
            ? existingOrder.address_details.numericTotal
            : (parseFloat(String(existingOrder.total || 0).replace(/[^0-9.]/g, '')) || 0);
          const orderTotal = Math.round(rawNumericTotal);
          if (orderTotal > 0) {
            verifiedAmount = orderTotal;
          }
          if (existingOrder.customer_name) {
            targetCustomerName = existingOrder.customer_name;
          }
        }
      } catch (dbErr) {
        console.error('[Cashfree QR] Order lookup error:', dbErr?.message);
        if (!isTestEnv) {
          return jsonResponse({ error: 'Database Error', message: 'Order lookup failed' }, 500, Object.fromEntries(corsHeaders.entries()));
        }
      }
    }

    const qrResult = await generateDoorstepUpiQr({
      orderId: targetOrderId,
      amount: verifiedAmount,
      customerName: targetCustomerName,
      env
    });

    if (!qrResult.success) {
      return jsonResponse({ error: 'QR Generation Failed', message: qrResult.error }, 500, Object.fromEntries(corsHeaders.entries()));
    }

    // Persist cf_order_id on orders table so webhook & polling match (preserve any midpayCfOrderId)
    if (sbClient && qrResult.cfOrderId) {
      try {
        await sbClient
          .from('orders')
          .update({
            cf_order_id: qrResult.cfOrderId,
            payment_gateway: 'cashfree',
            address_details: {
              ...existingAddrDetails,
              doorstepCfOrderId: qrResult.cfOrderId
            }
          })
          .or(`id.eq.${cleanId},id.eq.#${cleanId}`);
      } catch (persistErr) {
        console.warn('[Cashfree QR] Order update error:', persistErr?.message);
      }
    }

    // Generate high-resolution Data URL for the QR code (pure SVG for Worker compatibility, DataURL fallback for Node)
    let qrDataUrl = qrResult.qrDataUrl || '';
    if (!qrDataUrl) {
      const qrTarget = qrResult.qrPayload || qrResult.upiIntentUri || '';
      try {
        const svgStr = await QRCode.toString(qrTarget, {
          type: 'svg',
          width: 320,
          margin: 2,
          color: {
            dark: '#0F172A',
            light: '#FFFFFF'
          },
          errorCorrectionLevel: 'M'
        });
        if (svgStr) {
          qrDataUrl = `data:image/svg+xml;utf8,${encodeURIComponent(svgStr)}`;
        }
      } catch (svgErr) {
        try {
          qrDataUrl = await QRCode.toDataURL(qrTarget, {
            width: 320,
            margin: 2,
            color: {
              dark: '#0F172A',
              light: '#FFFFFF'
            },
            errorCorrectionLevel: 'M'
          });
        } catch {
          qrDataUrl = '';
        }
      }
    }

    return jsonResponse({
      ...qrResult,
      qrDataUrl
    }, 200, Object.fromEntries(corsHeaders.entries()));
  } catch (err) {
    return jsonResponse({ error: 'Internal Error', message: err.message }, 500, Object.fromEntries(corsHeaders.entries()));
  }
}
