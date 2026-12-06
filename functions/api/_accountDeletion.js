/**
 * Shared Customer Account Deletion & Anonymization Engine (Server-Side Only)
 *
 * Google Play-compliant account deletion for Savera Paradise:
 * 1. Verifies authenticated customer sessions via Supabase Auth (/auth/v1/user)
 * 2. Permanently deletes saved delivery addresses (public.user_addresses),
 *    email dispatch logs (public.email_dispatch_log), UID COD blocks,
 *    and the Supabase Auth account row (auth.users + sessions + identities)
 * 3. Anonymizes personal profile fields on linked public.orders rows
 *    WITHOUT deleting order rows or altering financial/GST/revenue totals
 * 4. Supports verified web deletion requests from delete-account.html
 *    for users who uninstalled the app.
 *
 * Compatible with both Node/Vercel (api/*) and Cloudflare Workers (functions/api/*).
 */
import crypto from 'node:crypto';
import { signPayload, verifySignedPayload } from './_auth.js';
import {
  getEmailSupabaseCreds,
  isResendTestEnv,
  normalizeCustomerEmail,
  escapeHtml,
  sendViaResend,
  getResendConfig
} from './_resend.js';

export const SUPPORT_CONTACT_EMAIL = 'motionauralis@gmail.com';
const WEB_DELETE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const PII_ADDRESS_DETAIL_KEYS = [
  'name',
  'phone',
  'customerName',
  'customerPhone',
  'customerEmail',
  'userId',
  'userEmail',
  'flatNo',
  'flat_no',
  'street',
  'area',
  'city',
  'pincode',
  'details',
  'fullText',
  'instructions',
  'landmark',
  'lat',
  'lng'
];

const testDeletionRequestsMap = new Map();
const webRequestRateLimits = new Map();
const WEB_REQUEST_MAX_PER_WINDOW = 5;
const WEB_REQUEST_WINDOW_MS = 15 * 60 * 1000;

export function resetTestAccountDeletionState() {
  testDeletionRequestsMap.clear();
  webRequestRateLimits.clear();
}

export function checkWebDeletionRateLimit(clientIp = 'unknown', nowMs = Date.now()) {
  const key = String(clientIp || 'unknown').trim() || 'unknown';
  const entry = webRequestRateLimits.get(key);
  if (!entry || (nowMs - entry.windowStart) >= WEB_REQUEST_WINDOW_MS) {
    return { allowed: true, remaining: WEB_REQUEST_MAX_PER_WINDOW };
  }
  if (entry.count >= WEB_REQUEST_MAX_PER_WINDOW) {
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.windowStart + WEB_REQUEST_WINDOW_MS - nowMs) / 1000));
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }
  return { allowed: true, remaining: WEB_REQUEST_MAX_PER_WINDOW - entry.count };
}

export function recordWebDeletionRateLimit(clientIp = 'unknown', nowMs = Date.now()) {
  const key = String(clientIp || 'unknown').trim() || 'unknown';
  const entry = webRequestRateLimits.get(key);
  if (!entry || (nowMs - entry.windowStart) >= WEB_REQUEST_WINDOW_MS) {
    webRequestRateLimits.set(key, { windowStart: nowMs, count: 1 });
  } else {
    entry.count += 1;
    webRequestRateLimits.set(key, entry);
  }
}

export function getTestDeletionRequests() {
  return Array.from(testDeletionRequestsMap.values());
}

export function sanitizeUserId(userId) {
  const raw = String(userId || '').trim();
  if (!raw) return '';
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
}

export function normalizeIndianPhone(rawPhone) {
  if (rawPhone === null || rawPhone === undefined) return '';
  const trimmed = String(rawPhone).trim();
  if (!trimmed) return '';
  let digits = trimmed.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (!/^[6-9]\d{9}$/.test(digits)) {
    return null;
  }
  return digits;
}

export function isMissingTableOrSchemaError(err, tableName = '') {
  if (!err) return false;
  const code = String(err.code || '').trim();
  const msg = String(err.message || err.details || err.hint || '').toLowerCase();
  if (code === '42P01' || code === 'PGRST205') return true;
  if (tableName && msg.includes(tableName.toLowerCase())) {
    return msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('could not find');
  }
  return msg.includes('does not exist') || msg.includes('schema cache');
}

function parseAddressDetailsObject(rawDetails) {
  if (!rawDetails) return {};
  if (typeof rawDetails === 'object' && !Array.isArray(rawDetails)) {
    return { ...rawDetails };
  }
  if (typeof rawDetails === 'string') {
    try {
      const parsed = JSON.parse(rawDetails);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...parsed };
      }
    } catch {}
  }
  return {};
}

export function buildAnonymizedOrderPatch(order = {}, nowIso = new Date().toISOString()) {
  const cleanedDetails = parseAddressDetailsObject(order.address_details ?? order.addressDetails);
  for (const key of PII_ADDRESS_DETAIL_KEYS) {
    delete cleanedDetails[key];
  }
  cleanedDetails.accountDeleted = true;
  cleanedDetails.anonymizedAt = nowIso;

  return {
    user_id: null,
    customer_name: 'Deleted Customer',
    customer_email: null,
    customer_phone: null,
    delivery_address: 'Address removed (Account Deleted)',
    lat: null,
    lng: null,
    address_details: cleanedDetails
  };
}

export async function verifySupabaseCustomerSession(accessToken, env = null, fetchFn = null) {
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

  const caller = typeof fetchFn === 'function' ? fetchFn : fetch;
  try {
    const cleanUrl = supabaseUrl.replace(/\/+$/, '');
    const resp = await caller(`${cleanUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${token}`
      },
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(5000) : undefined
    });
    if (!resp.ok) {
      return { valid: false, error: 'Invalid or expired customer session' };
    }
    const user = await resp.json().catch(() => null);
    if (!user || !user.id) {
      return { valid: false, error: 'Authenticated customer session could not be verified' };
    }
    return { valid: true, user };
  } catch (err) {
    return { valid: false, error: err?.message || 'Unable to verify customer session' };
  }
}

async function resolveAdminSupabaseClient(env = null, providedSb = null) {
  if (providedSb) return providedSb;
  const { supabaseUrl, serviceKey } = getEmailSupabaseCreds(env);
  if (!supabaseUrl || !serviceKey) return null;
  const { createClient } = await import('@supabase/supabase-js');
  return createClient(supabaseUrl, serviceKey);
}

export async function findAuthUserByEmail({ email, env = null, sb = null, fetchFn = null } = {}) {
  const cleanEmail = normalizeCustomerEmail(email);
  if (!cleanEmail) return null;

  const isTest = isResendTestEnv();
  if (isTest && typeof env?.__testFindAuthUserByEmail === 'function') {
    return env.__testFindAuthUserByEmail(cleanEmail);
  }
  if (sb && typeof sb.auth?.admin?.listUsers === 'function') {
    try {
      let listSucceeded = false;
      for (let page = 1; page <= 20; page++) {
        const { data, error } = await sb.auth.admin.listUsers({ page, perPage: 200 });
        if (error) break;
        listSucceeded = true;
        const users = Array.isArray(data?.users) ? data.users : [];
        if (users.length === 0) break;
        const match = users.find(u => normalizeCustomerEmail(u?.email) === cleanEmail);
        if (match) return match;
        if (users.length < 200) break;
      }
      if (listSucceeded) return null;
    } catch {}
  }

  const { supabaseUrl, serviceKey } = getEmailSupabaseCreds(env);
  if (!supabaseUrl || !serviceKey) return null;

  const caller = typeof fetchFn === 'function' ? fetchFn : fetch;
  const cleanUrl = supabaseUrl.replace(/\/+$/, '');
  for (let page = 1; page <= 20; page++) {
    try {
      const resp = await caller(`${cleanUrl}/auth/v1/admin/users?page=${page}&per_page=200`, {
        method: 'GET',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          'Content-Type': 'application/json'
        },
        signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(5000) : undefined
      });
      if (!resp.ok) break;
      const data = await resp.json().catch(() => null);
      const users = Array.isArray(data?.users) ? data.users : (Array.isArray(data) ? data : []);
      const match = users.find(u => normalizeCustomerEmail(u?.email) === cleanEmail);
      if (match) return match;
      if (users.length < 200) break;
    } catch {
      break;
    }
  }
  return null;
}

export async function deleteSupabaseAuthUser({ userId, env = null, sb = null, fetchFn = null } = {}) {
  const cleanUid = String(userId || '').trim();
  if (!cleanUid) {
    return { deleted: false, skipped: true, reason: 'no_user_id' };
  }

  const isTest = isResendTestEnv();
  if (isTest && typeof env?.__testDeleteAuthUser === 'function') {
    return env.__testDeleteAuthUser(cleanUid);
  }

  if (sb && typeof sb.auth?.admin?.deleteUser === 'function') {
    const { error } = await sb.auth.admin.deleteUser(cleanUid, false);
    if (!error) {
      return { deleted: true };
    }
    const status = Number(error.status || 0);
    const msg = String(error.message || '').toLowerCase();
    if (status === 404 || msg.includes('not found')) {
      return { deleted: false, alreadyMissing: true };
    }
    throw new Error(error.message || 'Failed to delete auth user');
  }

  const { supabaseUrl, serviceKey } = getEmailSupabaseCreds(env);
  if (!supabaseUrl || !serviceKey) {
    if (isTest) {
      return { deleted: true, mock: true };
    }
    throw new Error('Server auth administration credentials are not configured');
  }

  const caller = typeof fetchFn === 'function' ? fetchFn : fetch;
  const cleanUrl = supabaseUrl.replace(/\/+$/, '');
  const resp = await caller(`${cleanUrl}/auth/v1/admin/users/${encodeURIComponent(cleanUid)}`, {
    method: 'DELETE',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ should_soft_delete: false }),
    signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(6000) : undefined
  });

  if (resp.status === 404) {
    return { deleted: false, alreadyMissing: true };
  }
  if (!resp.ok) {
    const errBody = await resp.json().catch(() => ({}));
    throw new Error(errBody?.msg || errBody?.message || errBody?.error || `Failed to delete auth user (HTTP ${resp.status})`);
  }
  return { deleted: true };
}

function buildDeletionEmailLayout({ title, badgeText, bodyHtml, appUrl }) {
  const safeUrl = escapeHtml(appUrl || 'https://saveraparadise.foodbliz.in');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;">
          <tr>
            <td style="background:linear-gradient(135deg,#0f172a 0%,#1e293b 100%);padding:22px 26px;">
              <div style="font-size:20px;font-weight:800;color:#ffffff;">&#127831; Savera Paradise</div>
              <div style="font-size:12px;color:#cbd5e1;margin-top:3px;">${escapeHtml(badgeText)}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:26px;">
              ${bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="background-color:#f8fafc;padding:18px 26px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;line-height:1.5;">
              <div><strong>Savera Paradise</strong> (Operated by ABDUL PEER SAB)</div>
              <div>Support Email: <a href="mailto:${SUPPORT_CONTACT_EMAIL}" style="color:#ea580c;font-weight:600;text-decoration:none;">${SUPPORT_CONTACT_EMAIL}</a></div>
              <div style="margin-top:6px;"><a href="${safeUrl}/delete-account.html" style="color:#64748b;text-decoration:underline;">Account Deletion Portal</a> &bull; <a href="${safeUrl}/privacy.html" style="color:#64748b;text-decoration:underline;">Privacy Policy</a></div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function buildWebDeletionVerificationEmail({ verifyUrl, requestId, appUrl }) {
  const subject = `Confirm Savera Paradise Account Deletion (${requestId})`;
  const bodyHtml = `
    <h1 style="margin:0 0 12px;font-size:20px;font-weight:800;color:#0f172a;">Confirm Account Deletion</h1>
    <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334155;">
      We received a request to permanently delete the <strong>Savera Paradise</strong> customer account associated with this email address (Reference: <strong>${escapeHtml(requestId)}</strong>).
    </p>
    <div style="background-color:#fef2f2;border:1px solid #fecaca;border-radius:12px;padding:14px 16px;margin:16px 0;font-size:13px;color:#991b1b;line-height:1.55;">
      <strong>Immediate permanent effects:</strong> Your account profile, login credentials, active sessions, and saved delivery addresses will be permanently deleted. Anonymized past order invoices are retained strictly for statutory GST/tax compliance with zero personal login access.
    </div>
    <div style="margin:22px 0;text-align:center;">
      <a href="${escapeHtml(verifyUrl)}" style="display:inline-block;background-color:#dc2626;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;padding:13px 24px;border-radius:10px;">
        Verify &amp; Permanently Delete Account
      </a>
    </div>
    <p style="margin:0;font-size:12px;color:#64748b;line-height:1.5;">
      This verification link expires in 24 hours. If you did not request account deletion, you can safely ignore this email or write to ${SUPPORT_CONTACT_EMAIL}.
    </p>
  `;
  const html = buildDeletionEmailLayout({
    title: subject,
    badgeText: 'Account Deletion Verification',
    bodyHtml,
    appUrl
  });
  const text = `Savera Paradise Account Deletion Verification (${requestId})\n\nOpen this link within 24 hours to verify and permanently delete your Savera Paradise account, saved addresses, and active sessions:\n${verifyUrl}\n\nIf you did not request this, ignore this email or contact ${SUPPORT_CONTACT_EMAIL}.`;
  return { subject, html, text };
}

export function buildAccountDeletedConfirmationEmail({ requestId = null, appUrl }) {
  const subject = 'Your Savera Paradise Account Has Been Deleted';
  const refLine = requestId ? ` (Reference: <strong>${escapeHtml(requestId)}</strong>)` : '';
  const bodyHtml = `
    <h1 style="margin:0 0 12px;font-size:20px;font-weight:800;color:#0f172a;">Account Permanently Deleted</h1>
    <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334155;">
      Your <strong>Savera Paradise</strong> account${refLine}, saved delivery addresses, profile information, and active login sessions have been permanently deleted.
    </p>
    <p style="margin:0 0 14px;font-size:13px;line-height:1.6;color:#475569;">
      Any past order invoices required for legal/GST/accounting compliance have been anonymized with zero personal login access.
    </p>
    <p style="margin:0;font-size:12px;color:#64748b;">
      Questions? Contact <a href="mailto:${SUPPORT_CONTACT_EMAIL}" style="color:#ea580c;font-weight:600;">${SUPPORT_CONTACT_EMAIL}</a>.
    </p>
  `;
  const html = buildDeletionEmailLayout({
    title: subject,
    badgeText: 'Account Deletion Completed',
    bodyHtml,
    appUrl
  });
  const text = `Your Savera Paradise account${requestId ? ` (${requestId})` : ''}, saved delivery addresses, and active login sessions have been permanently deleted. Anonymized past order invoices are retained solely for statutory GST/tax compliance with zero personal login access. Contact ${SUPPORT_CONTACT_EMAIL} for questions.`;
  return { subject, html, text };
}

export async function executeCustomerDataDeletion({
  userId = null,
  email = '',
  verifiedPhone = '',
  requestId = null,
  env = null,
  sb = null,
  fetchFn = null,
  sendConfirmationEmail = true
} = {}) {
  const isTest = isResendTestEnv();
  const isExplicitProd = Boolean(env && (env.NODE_ENV === 'production' || env.ENVIRONMENT === 'production'));
  const safeUid = sanitizeUserId(userId);
  const cleanEmail = normalizeCustomerEmail(email);
  const cleanVerifiedPhone = normalizeIndianPhone(verifiedPhone) || '';

  if (!safeUid && !cleanEmail) {
    return { success: false, status: 400, error: 'Verified user ID or email is required to delete account' };
  }

  const client = await resolveAdminSupabaseClient(env, sb);
  const { supabaseUrl, serviceKey } = getEmailSupabaseCreds(env);

  if (!client && (!isTest || isExplicitProd)) {
    return { success: false, status: 503, error: 'Database service credentials are not configured on server' };
  }
  if ((!isTest || isExplicitProd) && (!supabaseUrl || !serviceKey)) {
    return { success: false, status: 503, error: 'Auth administration credentials are not configured on server' };
  }

  let effectiveUid = safeUid;
  if (!effectiveUid && cleanEmail) {
    const matchedAuth = await findAuthUserByEmail({ email: cleanEmail, env, sb: client, fetchFn });
    if (matchedAuth?.id) {
      effectiveUid = sanitizeUserId(matchedAuth.id);
    }
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const deletedAddressIds = new Set();
  const matchedOrdersMap = new Map();

  if (client) {
    // 1. Permanently delete saved delivery addresses
    if (effectiveUid) {
      const { data: delByUid, error: addrUidErr } = await client
        .from('user_addresses')
        .delete()
        .eq('user_id', effectiveUid)
        .select('id');
      if (addrUidErr && !isMissingTableOrSchemaError(addrUidErr, 'user_addresses')) {
        throw addrUidErr;
      }
      if (Array.isArray(delByUid)) {
        delByUid.forEach(r => r?.id && deletedAddressIds.add(String(r.id)));
      }
    }
    if (cleanEmail) {
      const { data: delByEmail, error: addrEmailErr } = await client
        .from('user_addresses')
        .delete()
        .ilike('user_email', cleanEmail)
        .select('id');
      if (addrEmailErr && !isMissingTableOrSchemaError(addrEmailErr, 'user_addresses')) {
        throw addrEmailErr;
      }
      if (Array.isArray(delByEmail)) {
        delByEmail.forEach(r => r?.id && deletedAddressIds.add(String(r.id)));
      }
    }
    if (cleanVerifiedPhone) {
      const { data: delByPhone, error: addrPhoneErr } = await client
        .from('user_addresses')
        .delete()
        .eq('phone', cleanVerifiedPhone)
        .select('id');
      if (addrPhoneErr && !isMissingTableOrSchemaError(addrPhoneErr, 'user_addresses')) {
        throw addrPhoneErr;
      }
      if (Array.isArray(delByPhone)) {
        delByPhone.forEach(r => r?.id && deletedAddressIds.add(String(r.id)));
      }
    }

    // 2. Anonymize personal profile fields on linked orders while preserving financial/revenue/GST records
    if (effectiveUid) {
      const { data: ordersByUid, error: ordUidErr } = await client
        .from('orders')
        .select('id, user_id, customer_email, address_details, status')
        .eq('user_id', effectiveUid);
      if (ordUidErr && !isMissingTableOrSchemaError(ordUidErr, 'orders')) {
        throw ordUidErr;
      }
      if (Array.isArray(ordersByUid)) {
        ordersByUid.forEach(o => o?.id && matchedOrdersMap.set(String(o.id), o));
      }
    }
    if (cleanEmail) {
      const { data: ordersByEmail, error: ordEmailErr } = await client
        .from('orders')
        .select('id, user_id, customer_email, address_details, status')
        .ilike('customer_email', cleanEmail);
      if (ordEmailErr && !isMissingTableOrSchemaError(ordEmailErr, 'orders')) {
        throw ordEmailErr;
      }
      if (Array.isArray(ordersByEmail)) {
        ordersByEmail.forEach(o => o?.id && matchedOrdersMap.set(String(o.id), o));
      }
    }

    for (const orderRow of matchedOrdersMap.values()) {
      const patch = buildAnonymizedOrderPatch(orderRow, nowIso);
      const { error: updErr } = await client
        .from('orders')
        .update(patch)
        .eq('id', orderRow.id);
      if (updErr) {
        throw updErr;
      }
    }

    // 3. Remove email dispatch logs linked to this customer
    if (effectiveUid) {
      try {
        const { error: logUidErr } = await client
          .from('email_dispatch_log')
          .delete()
          .eq('user_id', effectiveUid);
        if (logUidErr && !isMissingTableOrSchemaError(logUidErr, 'email_dispatch_log')) {
          console.warn('[AccountDeletion] email_dispatch_log uid cleanup warning:', logUidErr.message);
        }
      } catch {}
    }
    if (cleanEmail) {
      try {
        const { error: logEmailErr } = await client
          .from('email_dispatch_log')
          .delete()
          .ilike('recipient_email', cleanEmail);
        if (logEmailErr && !isMissingTableOrSchemaError(logEmailErr, 'email_dispatch_log')) {
          console.warn('[AccountDeletion] email_dispatch_log email cleanup warning:', logEmailErr.message);
        }
      } catch {}
    }

    // 4. Scrub personal profile fields from cod_blocked_customers linked by user_id
    if (effectiveUid) {
      try {
        await client
          .from('cod_blocked_customers')
          .delete()
          .eq('block_key', `uid:${effectiveUid}`);
        await client
          .from('cod_blocked_customers')
          .update({
            user_id: null,
            customer_name: 'Deleted Customer',
            updated_at: nowIso
          })
          .eq('user_id', effectiveUid);
      } catch {}
    }

    // 5. Mark matching deletion requests as completed with PII scrubbed
    if (requestId) {
      try {
        await client
          .from('account_deletion_requests')
          .update({
            status: 'completed',
            email: null,
            phone: null,
            user_id: null,
            completed_at: nowMs,
            updated_at: nowIso
          })
          .eq('request_id', requestId);
      } catch {}
    }
    if (cleanEmail) {
      try {
        await client
          .from('account_deletion_requests')
          .update({
            status: 'completed',
            email: null,
            phone: null,
            user_id: null,
            completed_at: nowMs,
            updated_at: nowIso
          })
          .ilike('email', cleanEmail);
      } catch {}
    }
  }

  // Update in-memory test deletion request record if present
  if (requestId && testDeletionRequestsMap.has(requestId)) {
    const prev = testDeletionRequestsMap.get(requestId);
    testDeletionRequestsMap.set(requestId, {
      ...prev,
      status: 'completed',
      email: null,
      phone: null,
      user_id: null,
      completed_at: nowMs,
      updated_at: nowIso
    });
  }

  // 6. Permanently delete Supabase Auth user record (auth.users + sessions + identities)
  let authResult = { deleted: false, skipped: true };
  if (effectiveUid) {
    authResult = await deleteSupabaseAuthUser({
      userId: effectiveUid,
      env,
      sb: client,
      fetchFn
    });
  }

  // 7. Send non-blocking final confirmation email (without logging PII in DB)
  let confirmationEmailSent = false;
  if (sendConfirmationEmail && cleanEmail) {
    try {
      const cfg = getResendConfig(env);
      const built = buildAccountDeletedConfirmationEmail({ requestId, appUrl: cfg.appUrl });
      const mailRes = await sendViaResend({
        to: cleanEmail,
        subject: built.subject,
        html: built.html,
        text: built.text,
        tags: [{ name: 'type', value: 'account_deleted' }],
        env,
        fetchFn,
        allowTestSend: Boolean(env?.__testAllowSend)
      });
      confirmationEmailSent = Boolean(mailRes?.success);
    } catch {}
  }

  return {
    success: true,
    deleted: true,
    deletedAddressesCount: deletedAddressIds.size,
    anonymizedOrdersCount: matchedOrdersMap.size,
    authUserDeleted: Boolean(authResult?.deleted || authResult?.alreadyMissing),
    confirmationEmailSent,
    ...(requestId ? { requestId } : {}),
    message: 'Your Savera Paradise account, saved addresses, and active login sessions have been permanently deleted. Past order invoices have been anonymized for statutory GST/tax compliance.'
  };
}

export async function submitWebAccountDeletionRequest({
  email = '',
  phone = '',
  reason = '',
  confirm = false,
  clientIp = 'unknown',
  env = null,
  sb = null,
  fetchFn = null
} = {}) {
  if (confirm !== true) {
    return {
      success: false,
      status: 400,
      error: 'Please check the confirmation box acknowledging that account deletion is permanent.'
    };
  }

  const rawEmail = String(email || '').trim();
  const cleanEmail = rawEmail ? normalizeCustomerEmail(rawEmail) : '';
  if (rawEmail && !cleanEmail) {
    return {
      success: false,
      status: 400,
      error: 'Please enter a valid email address.'
    };
  }

  const cleanPhone = normalizeIndianPhone(phone);
  if (cleanPhone === null) {
    return {
      success: false,
      status: 400,
      error: 'Please enter a valid 10-digit Indian mobile number (starting with 6-9).'
    };
  }

  if (!cleanEmail && !cleanPhone) {
    return {
      success: false,
      status: 400,
      error: 'Please enter your registered email address or 10-digit mobile number.'
    };
  }

  const cleanReason = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
  const requestId = `DEL-${nowMs.toString(36).toUpperCase()}-${suffix}`;
  const requestStatus = cleanEmail ? 'pending_verification' : 'pending_support_review';

  const rowPayload = {
    request_id: requestId,
    status: requestStatus,
    user_id: null,
    email: cleanEmail || null,
    phone: cleanPhone || null,
    reason: cleanReason || null,
    source: 'web_form',
    requested_at: nowMs,
    completed_at: null,
    metadata: {
      ipPrefix: String(clientIp || 'unknown').slice(0, 32)
    },
    updated_at: nowIso
  };

  const isTest = isResendTestEnv();
  const client = await resolveAdminSupabaseClient(env, sb);
  if (client) {
    try {
      const { error } = await client
        .from('account_deletion_requests')
        .insert([rowPayload]);
      if (error && !isMissingTableOrSchemaError(error, 'account_deletion_requests')) {
        console.warn('[AccountDeletion] Failed to persist web deletion request:', error.message);
      }
    } catch {}
  }
  if (isTest || !client) {
    testDeletionRequestsMap.set(requestId, rowPayload);
  }

  const cfg = getResendConfig(env);
  let verificationEmailSent = false;
  let verificationToken = null;

  if (cleanEmail) {
    verificationToken = signPayload({
      purpose: 'web_account_deletion',
      requestId,
      email: cleanEmail,
      phone: cleanPhone || null,
      exp: nowMs + WEB_DELETE_TOKEN_TTL_MS
    }, env);
    const verifyUrl = `${cfg.appUrl}/delete-account.html?verify_token=${encodeURIComponent(verificationToken)}`;
    const built = buildWebDeletionVerificationEmail({
      verifyUrl,
      requestId,
      appUrl: cfg.appUrl
    });
    const sendRes = await sendViaResend({
      to: cleanEmail,
      subject: built.subject,
      html: built.html,
      text: built.text,
      tags: [{ name: 'type', value: 'account_deletion_verify' }],
      env,
      fetchFn,
      allowTestSend: Boolean(env?.__testAllowSend)
    });
    verificationEmailSent = Boolean(sendRes?.success);
  }

  // Always notify Savera Paradise support inbox (motionauralis@gmail.com) for audit & phone-only follow-up
  try {
    const supportSubject = `[Savera Paradise] Account Deletion Request ${requestId}`;
    const supportHtml = buildDeletionEmailLayout({
      title: supportSubject,
      badgeText: cleanEmail ? 'Web Deletion Verification Sent' : 'Phone-Only Deletion Request (Action Required)',
      bodyHtml: `
        <h2 style="margin:0 0 10px;font-size:18px;color:#0f172a;">Customer Account Deletion Request</h2>
        <p style="margin:0 0 12px;font-size:13px;color:#334155;">A customer submitted an account deletion request via the public web portal.</p>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:13px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px;">
          <tr><td style="padding:4px 0;color:#64748b;">Reference ID</td><td style="padding:4px 0;text-align:right;font-weight:700;">${escapeHtml(requestId)}</td></tr>
          <tr><td style="padding:4px 0;color:#64748b;">Status</td><td style="padding:4px 0;text-align:right;font-weight:700;">${escapeHtml(requestStatus)}</td></tr>
          ${cleanEmail ? `<tr><td style="padding:4px 0;color:#64748b;">Submitted Email</td><td style="padding:4px 0;text-align:right;">${escapeHtml(cleanEmail)}</td></tr>` : ''}
          ${cleanPhone ? `<tr><td style="padding:4px 0;color:#64748b;">Submitted Phone</td><td style="padding:4px 0;text-align:right;">${escapeHtml(cleanPhone)}</td></tr>` : ''}
          ${cleanReason ? `<tr><td style="padding:4px 0;color:#64748b;">Reason</td><td style="padding:4px 0;text-align:right;">${escapeHtml(cleanReason)}</td></tr>` : ''}
        </table>
      `,
      appUrl: cfg.appUrl
    });
    const supportText = `Savera Paradise Account Deletion Request\nRef: ${requestId}\nStatus: ${requestStatus}\nEmail: ${cleanEmail || 'N/A'}\nPhone: ${cleanPhone || 'N/A'}\nReason: ${cleanReason || 'N/A'}`;
    await sendViaResend({
      to: SUPPORT_CONTACT_EMAIL,
      subject: supportSubject,
      html: supportHtml,
      text: supportText,
      tags: [{ name: 'type', value: 'account_deletion_support_notice' }],
      env,
      fetchFn,
      allowTestSend: Boolean(env?.__testAllowSend)
    });
  } catch {}

  const responseMessage = cleanEmail
    ? (verificationEmailSent
        ? `Verification link sent. If an account matches the email provided, please open the confirmation link sent to your inbox within 24 hours to complete permanent deletion (Reference: ${requestId}).`
        : `Deletion request logged (Reference: ${requestId}). Please verify by emailing ${SUPPORT_CONTACT_EMAIL} with your reference ID to complete permanent deletion.`)
    : `Your account deletion request has been logged (Reference: ${requestId}). For phone-only requests without an active app session, our privacy team verifies ownership and completes deletion within 72 hours. For faster assistance, email ${SUPPORT_CONTACT_EMAIL}.`;

  return {
    success: true,
    status: 200,
    requestId,
    requestStatus,
    verificationEmailSent,
    ...(isTest && verificationToken ? { testVerificationToken: verificationToken } : {}),
    message: responseMessage
  };
}

export async function confirmWebAccountDeletion({
  token = '',
  confirm = false,
  env = null,
  sb = null,
  fetchFn = null
} = {}) {
  if (confirm !== true) {
    return {
      success: false,
      status: 400,
      error: 'Please confirm permanent account deletion before proceeding.'
    };
  }
  const rawToken = String(token || '').trim();
  if (!rawToken) {
    return {
      success: false,
      status: 400,
      error: 'Verification token is missing.'
    };
  }

  const decoded = verifySignedPayload(rawToken, env);
  if (!decoded || decoded.purpose !== 'web_account_deletion' || !decoded.email) {
    return {
      success: false,
      status: 401,
      error: 'Invalid or tampered deletion verification link.'
    };
  }
  if (typeof decoded.exp !== 'number' || Date.now() > decoded.exp) {
    return {
      success: false,
      status: 401,
      error: 'This deletion verification link has expired. Please submit a new request.'
    };
  }

  return executeCustomerDataDeletion({
    email: decoded.email,
    requestId: decoded.requestId || null,
    env,
    sb,
    fetchFn,
    sendConfirmationEmail: true
  });
}
