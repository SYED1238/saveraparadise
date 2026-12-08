/**
 * Serverless API: Cashfree Nighttime Rider Payout
 * POST /api/cashfree-payout
 * Initiates automated end-of-day UPI transfer to delivery rider PhonePe/VPA.
 */
import { verifyAdminToken } from './_auth.js';
import { initiateRiderPayout } from './_cashfree.js';
import { invalidateRidersListCache } from './admin-store.js';

const inFlightRiderPayouts = new Set();
const recentCompletedPayoutTransfers = new Map();

function pruneCompletedPayoutCache() {
  const now = Date.now();
  for (const [k, entry] of recentCompletedPayoutTransfers.entries()) {
    if (!entry || (now - entry.ts) > 10 * 60 * 1000) {
      recentCompletedPayoutTransfers.delete(k);
    }
  }
  if (recentCompletedPayoutTransfers.size > 200) {
    const firstKey = recentCompletedPayoutTransfers.keys().next().value;
    if (firstKey) recentCompletedPayoutTransfers.delete(firstKey);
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
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token');
  }

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  // Security gate: Strictly require Owner signed JWT (kitchen admins are forbidden)
  const authCheck = verifyAdminToken(req);
  if (!authCheck.valid) {
    return res.status(401).json({ error: 'Unauthorized', message: 'Owner authorization required for payouts' });
  }
  if (authCheck.payload?.role !== 'owner') {
    return res.status(403).json({ error: 'Forbidden', message: 'Strictly Executive Owner authorization required for payouts' });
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

    const { riderPin, amount, upiVpa, bankAccountNo, bankIfsc, phone, name, expectedLastPaidAt } = body || {};

    const cleanPin = String(riderPin || '').trim();
    const parsedAmount = Number(amount);
    if (!cleanPin || !Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 100000) {
      return res.status(400).json({ error: 'Bad Request', message: 'Valid riderPin and amount (₹1 to ₹1,00,000) are required' });
    }

    const cycleDate = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const cleanTransferId = (body?.transferId && typeof body.transferId === 'string' && /^payout_[a-zA-Z0-9_-]{4,64}$/.test(body.transferId))
      ? body.transferId
      : `payout_${cleanPin}_${cycleDate}`;

    const envMode = String(process.env?.CASHFREE_ENV || 'TEST').toUpperCase();
    const cacheKey = `${envMode}:${cleanTransferId}`;
    pruneCompletedPayoutCache();
    const cachedCompleted = recentCompletedPayoutTransfers.get(cacheKey);
    if (cachedCompleted && (Date.now() - cachedCompleted.ts < 10 * 60 * 1000)) {
      return res.status(200).json({ ...cachedCompleted.result, idempotent: true });
    }

    if (inFlightRiderPayouts.has(cleanPin)) {
      return res.status(409).json({
        error: 'Duplicate Payout Prevented',
        message: `A payout transfer is already in progress for rider ${cleanPin}. Please wait.`
      });
    }

    inFlightRiderPayouts.add(cleanPin);
    try {
      const isTestEnv = Boolean(typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'test' || process.env.npm_lifecycle_event === 'test' || (Array.isArray(process.argv) && process.argv.some(a => a.includes('test')))));
      const injectedSb = isTestEnv && req?.sb ? req.sb : null;
      const supabaseUrl = process.env?.VITE_SUPABASE_URL || process.env?.SUPABASE_URL;
      const serviceKey = process.env?.SUPABASE_SERVICE_ROLE_KEY;

      let sb = injectedSb;
      if (!sb && supabaseUrl && serviceKey) {
        const { createClient } = await import('@supabase/supabase-js');
        sb = createClient(supabaseUrl, serviceKey);
      }

      let riderRecord = null;
      if (sb) {
        try {
          const { data: rider, error: riderErr } = await sb
            .from('riders')
            .select('pin, name, phone, upi_vpa, bank_account_no, bank_ifsc, payout_paid_at, payout_amount_paid')
            .eq('pin', cleanPin)
            .maybeSingle();

          if (riderErr) {
            return res.status(500).json({ error: 'Database Error', message: riderErr.message });
          }
          if (!rider && !isTestEnv) {
            return res.status(404).json({ error: 'Not Found', message: 'Rider record not found in system' });
          }
          riderRecord = rider || null;

          if (!isTestEnv || injectedSb) {
            const { data: settingsRows } = await sb
              .from('store_settings')
              .select('id, settings')
              .in('id', ['restaurant_config', 'main_settings']);
            const primarySettingsRow = (settingsRows || []).find(r => r.id === 'restaurant_config') || (settingsRows || [])[0];
            const minRaw = primarySettingsRow?.settings?.payoutConfig?.minCashfreeUpiPayout;
            const minCashfreePayout = (minRaw !== undefined && minRaw !== null && Number.isFinite(Number(minRaw)))
              ? Math.max(0, Number(minRaw))
              : 500;
            if (minCashfreePayout > 0 && parsedAmount < minCashfreePayout) {
              return res.status(400).json({
                error: 'Below Minimum Payout',
                message: `Minimum ₹${minCashfreePayout} required for Cashfree UPI payout (requested ₹${parsedAmount}). Accumulate more deliveries or settle in Cash.`
              });
            }
          }

          if (rider && rider.payout_paid_at) {
            const rawPaidAt = rider.payout_paid_at;
            const numericPaidAt = Number(rawPaidAt);
            const lastPaidMs = Number.isFinite(numericPaidAt) && numericPaidAt > 0
              ? numericPaidAt
              : new Date(rawPaidAt).getTime();

            if (!body?.transferId && Number.isFinite(lastPaidMs) && (Date.now() - lastPaidMs < 12 * 3600 * 1000)) {
              return res.status(409).json({
                error: 'Duplicate Payout Prevented',
                message: `Rider ${cleanPin} was already paid within the last 12 hours. Provide a unique transferId to process an additional payout.`
              });
            }

            if (expectedLastPaidAt !== undefined && expectedLastPaidAt !== null && Number.isFinite(lastPaidMs) && lastPaidMs > Number(expectedLastPaidAt)) {
              return res.status(409).json({
                error: 'Duplicate Payout Prevented',
                message: `Rider ${cleanPin} payout was already updated in another session. Refresh to verify remaining balance.`
              });
            }

            if (Number.isFinite(lastPaidMs) && (Date.now() - lastPaidMs < 60 * 1000)) {
              return res.status(409).json({
                error: 'Duplicate Payout Prevented',
                message: `Rider ${cleanPin} was just paid moments ago. Wait 1 minute and refresh before retrying.`
              });
            }
          }
        } catch (dbErr) {
          if (!isTestEnv) {
            return res.status(500).json({ error: 'Database Error', message: 'Failed to verify rider record before payout' });
          }
        }
      }

      const result = await initiateRiderPayout({
        transferId: cleanTransferId,
        amount: parsedAmount,
        riderPin: cleanPin,
        upiVpa: (upiVpa && String(upiVpa).trim()) || riderRecord?.upi_vpa || '',
        bankAccountNo: bankAccountNo || riderRecord?.bank_account_no || '',
        bankIfsc: bankIfsc || riderRecord?.bank_ifsc || '',
        phone: phone || riderRecord?.phone || '',
        name: name || riderRecord?.name || 'Delivery Partner',
        fetchFn: isTestEnv && typeof req?._fetchFn === 'function' ? req._fetchFn : null
      });

      if (!result.success) {
        return res.status(500).json({ error: 'Payout Failed', message: result.error });
      }

      if (!result.isMock) {
        recentCompletedPayoutTransfers.set(cacheKey, { ts: Date.now(), result });
      }

      if (sb && result.success) {
        try {
          const prevPaidMs = Number(riderRecord?.payout_paid_at) || 0;
          const isSameShift = prevPaidMs > 0 && (Date.now() - prevPaidMs < 16 * 3600 * 1000);
          const nextAmountPaid = isSameShift
            ? Math.round(((Number(riderRecord?.payout_amount_paid) || 0) + parsedAmount) * 100) / 100
            : parsedAmount;
          const { error: paidAtErr } = await sb
            .from('riders')
            .update({
              payout_paid_at: Date.now(),
              payout_amount_paid: nextAmountPaid,
              payout_method_pref: 'cashfree_upi'
            })
            .eq('pin', cleanPin);
          if (paidAtErr) {
            console.error('[Cashfree Payout] Failed to persist payout_paid_at:', paidAtErr.message);
          } else {
            invalidateRidersListCache();
          }
        } catch (saveErr) {
          console.warn('[Cashfree Payout] Rider payout timestamp update warning:', saveErr?.message);
        }
      }

      return res.status(200).json(result);
    } finally {
      inFlightRiderPayouts.delete(cleanPin);
    }
  } catch (err) {
    return res.status(500).json({ error: 'Internal Error', message: err.message });
  }
}
