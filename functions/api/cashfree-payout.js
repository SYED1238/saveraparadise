/**
 * Cloudflare Pages Function: Cashfree Nighttime Rider Payout
 * POST /api/cashfree-payout
 */
import { verifyAdminToken } from './_auth.js';
import { initiateRiderPayout, savePayoutRollbackSnapshot } from './_cashfree.js';
import { purgeRidersListEdgeCache } from './admin-store.js';
import { hydrateEnv, isOriginAllowed, jsonResponse } from './_adapter.js';

function getIstShiftStartMs(nowMs = Date.now()) {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const d = new Date(nowMs + istOffsetMs);
  if (d.getUTCHours() < 1) {
    d.setUTCDate(d.getUTCDate() - 1);
  }
  d.setUTCHours(1, 0, 0, 0);
  return d.getTime() - istOffsetMs;
}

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
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), { status: 405, headers: corsHeaders });
  }

  const authCheck = verifyAdminToken(request, env);
  if (!authCheck.valid) {
    return jsonResponse({ error: 'Unauthorized', message: 'Owner authorization required for payouts' }, 401, Object.fromEntries(corsHeaders.entries()));
  }
  if (authCheck.payload?.role !== 'owner') {
    return jsonResponse({ error: 'Forbidden', message: 'Strictly Executive Owner authorization required for payouts' }, 403, Object.fromEntries(corsHeaders.entries()));
  }

  try {
    let body = {};
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON', message: 'Request body must be valid JSON' }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    const { riderPin, amount, upiVpa, bankAccountNo, bankIfsc, phone, name, expectedLastPaidAt, settledUntilTs } = body || {};

    const cleanPin = String(riderPin || '').trim();
    const parsedAmount = Number(amount);
    if (!cleanPin || !Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 100000) {
      return jsonResponse({ error: 'Bad Request', message: 'Valid riderPin and amount (₹1 to ₹1,00,000) are required' }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    const cycleDate = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const cleanTransferId = (body?.transferId && typeof body.transferId === 'string' && /^payout_[a-zA-Z0-9_-]{4,64}$/.test(body.transferId))
      ? body.transferId
      : `payout_${cleanPin}_${cycleDate}`;

    const envMode = String(env?.CASHFREE_ENV || (typeof process !== 'undefined' ? process.env?.CASHFREE_ENV : '') || 'TEST').toUpperCase();
    const cacheKey = `${envMode}:${cleanTransferId}`;
    pruneCompletedPayoutCache();
    const cachedCompleted = recentCompletedPayoutTransfers.get(cacheKey);
    if (cachedCompleted && (Date.now() - cachedCompleted.ts < 10 * 60 * 1000)) {
      return jsonResponse({ ...cachedCompleted.result, idempotent: true }, 200, Object.fromEntries(corsHeaders.entries()));
    }

    if (inFlightRiderPayouts.has(cleanPin)) {
      return jsonResponse({
        error: 'Duplicate Payout Prevented',
        message: `A payout transfer is already in progress for rider ${cleanPin}. Please wait.`
      }, 409, Object.fromEntries(corsHeaders.entries()));
    }

    inFlightRiderPayouts.add(cleanPin);
    try {
      const isTestEnv = Boolean(typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'test' || process.env.npm_lifecycle_event === 'test' || (Array.isArray(process.argv) && process.argv.some(a => a.includes('test')))));
      const injectedSb = isTestEnv && context?.sb ? context.sb : null;
      const supabaseUrl = env?.VITE_SUPABASE_URL || env?.SUPABASE_URL || (typeof process !== 'undefined' ? (process.env?.VITE_SUPABASE_URL || process.env?.SUPABASE_URL) : null);
      const serviceKey = env?.SUPABASE_SERVICE_ROLE_KEY || (typeof process !== 'undefined' ? process.env?.SUPABASE_SERVICE_ROLE_KEY : null);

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
            .select('pin, name, phone, upi_vpa, bank_account_no, bank_ifsc, payout_paid_at, payout_amount_paid, payout_method_pref')
            .eq('pin', cleanPin)
            .maybeSingle();

          if (riderErr) {
            return jsonResponse({ error: 'Database Error', message: riderErr.message }, 500, Object.fromEntries(corsHeaders.entries()));
          }
          if (!rider && !isTestEnv) {
            return jsonResponse({ error: 'Not Found', message: 'Rider record not found in system' }, 404, Object.fromEntries(corsHeaders.entries()));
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
              return jsonResponse({
                error: 'Below Minimum Payout',
                message: `Minimum ₹${minCashfreePayout} required for Cashfree UPI payout (requested ₹${parsedAmount}). Accumulate more deliveries or settle in Cash.`
              }, 400, Object.fromEntries(corsHeaders.entries()));
            }
          }

          if (rider && rider.payout_paid_at) {
            const rawPaidAt = rider.payout_paid_at;
            const numericPaidAt = Number(rawPaidAt);
            const lastPaidMs = Number.isFinite(numericPaidAt) && numericPaidAt > 0
              ? numericPaidAt
              : new Date(rawPaidAt).getTime();

            if (!body?.transferId && Number.isFinite(lastPaidMs) && (Date.now() - lastPaidMs < 12 * 3600 * 1000)) {
              return jsonResponse({
                error: 'Duplicate Payout Prevented',
                message: `Rider ${cleanPin} was already paid within the last 12 hours. Provide a unique transferId to process an additional payout.`
              }, 409, Object.fromEntries(corsHeaders.entries()));
            }

            if (expectedLastPaidAt !== undefined && expectedLastPaidAt !== null && Number.isFinite(lastPaidMs) && lastPaidMs > Number(expectedLastPaidAt)) {
              return jsonResponse({
                error: 'Duplicate Payout Prevented',
                message: `Rider ${cleanPin} payout was already updated in another session. Refresh to verify remaining balance.`
              }, 409, Object.fromEntries(corsHeaders.entries()));
            }

            if (Number.isFinite(lastPaidMs) && (Date.now() - lastPaidMs < 60 * 1000)) {
              return jsonResponse({
                error: 'Duplicate Payout Prevented',
                message: `Rider ${cleanPin} was just paid moments ago. Wait 1 minute and refresh before retrying.`
              }, 409, Object.fromEntries(corsHeaders.entries()));
            }
          }
        } catch (dbErr) {
          if (!isTestEnv) {
            return jsonResponse({ error: 'Database Error', message: 'Failed to verify rider record before payout' }, 500, Object.fromEntries(corsHeaders.entries()));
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
        env,
        fetchFn: isTestEnv && typeof context?.fetchFn === 'function' ? context.fetchFn : null
      });

      if (!result.success) {
        return jsonResponse({ error: 'Payout Failed', message: result.error }, 500, Object.fromEntries(corsHeaders.entries()));
      }

      const prevPaidMs = Number(riderRecord?.payout_paid_at) || 0;
      const shiftStartMs = getIstShiftStartMs(Date.now());
      const rawCutoffTs = Number(settledUntilTs);
      const hasCutoffTs = Number.isFinite(rawCutoffTs) && rawCutoffTs > 0;
      let serverPaidAt = hasCutoffTs
        ? Math.min(rawCutoffTs, Date.now() + 60 * 1000)
        : Date.now();
      if (hasCutoffTs && serverPaidAt < shiftStartMs && prevPaidMs < shiftStartMs) {
        serverPaidAt = Math.min(Date.now(), shiftStartMs);
      }
      if (prevPaidMs > 0 && serverPaidAt < prevPaidMs) {
        serverPaidAt = prevPaidMs;
      }

      let serverSaved = false;
      let casConflict = false;
      if (sb && result.success) {
        try {
          const isSameShift = prevPaidMs > 0 && prevPaidMs >= shiftStartMs;
          const prevAmountPaid = Number(riderRecord?.payout_amount_paid) || 0;
          const nextAmountPaid = isSameShift
            ? Math.round((prevAmountPaid + parsedAmount) * 100) / 100
            : parsedAmount;
          const riderPatch = {
            payout_paid_at: serverPaidAt,
            payout_amount_paid: nextAmountPaid,
            payout_method_pref: 'cashfree_upi'
          };
          let updateQuery = sb
            .from('riders')
            .update(riderPatch)
            .eq('pin', cleanPin);
          const useCas = Boolean(
            riderRecord &&
            typeof updateQuery?.or === 'function' &&
            typeof updateQuery?.select === 'function'
          );
          if (useCas) {
            const casFilter = (riderRecord.payout_paid_at === null || riderRecord.payout_paid_at === undefined || Number(riderRecord.payout_paid_at) === 0)
              ? 'payout_paid_at.is.null,payout_paid_at.eq.0'
              : `payout_paid_at.eq.${Number(riderRecord.payout_paid_at)}`;
            updateQuery = updateQuery.or(casFilter).select();
          }
          const { data: updatedRows, error: paidAtErr } = await updateQuery;
          casConflict = Boolean(useCas && !paidAtErr && (!Array.isArray(updatedRows) || updatedRows.length === 0));
          if (paidAtErr) {
            console.error('[Cashfree Payout] Failed to persist payout_paid_at:', paidAtErr.message);
          } else if (casConflict) {
            console.warn('[Cashfree Payout] Concurrent CAS conflict saving rider payout for PIN:', cleanPin);
          } else {
            serverSaved = true;
            await savePayoutRollbackSnapshot({
              transferId: cleanTransferId,
              riderPin: cleanPin,
              prevPaidAt: prevPaidMs > 0 ? prevPaidMs : null,
              prevAmountPaid,
              prevMethodPref: riderRecord?.payout_method_pref || 'cash',
              amount: parsedAmount,
              newPaidAt: serverPaidAt,
              sb
            });
            await purgeRidersListEdgeCache(request, context, cleanPin);
          }
        } catch (saveErr) {
          console.warn('[Cashfree Payout] Rider payout timestamp update warning:', saveErr?.message);
        }
      }

      const finalResponse = {
        ...result,
        paidAt: serverPaidAt,
        settledUntilTs: hasCutoffTs ? rawCutoffTs : serverPaidAt,
        serverSaved,
        ...(casConflict ? { casConflict: true } : {})
      };

      if (!result.isMock) {
        recentCompletedPayoutTransfers.set(cacheKey, { ts: Date.now(), result: finalResponse });
      }

      return jsonResponse(finalResponse, 200, Object.fromEntries(corsHeaders.entries()));
    } finally {
      inFlightRiderPayouts.delete(cleanPin);
    }
  } catch (err) {
    return jsonResponse({ error: 'Internal Error', message: err.message }, 500, Object.fromEntries(corsHeaders.entries()));
  }
}
