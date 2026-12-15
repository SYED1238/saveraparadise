/**
 * Zero-dependency RFC 8292 (VAPID ES256) + RFC 8291 (aes128gcm) Web Push helper.
 * Built strictly on standard Web Crypto API (crypto.subtle) and Fetch API so it
 * executes identically on both Cloudflare Pages Functions (Workers) and Node 18+.
 */

const textEncoder = new TextEncoder();

export const DEFAULT_VAPID_SUBJECT = 'mailto:support@saveraparadise.foodbliz.in';
export const DEFAULT_PUSH_ICON = '/icon-192.png';
export const DEFAULT_PUSH_BADGE = '/icon-192.png';
export const MAX_PUSH_SUBSCRIBE_BODY_BYTES = 4096;
export const PUSH_SUBSCRIBE_RATE_LIMIT_MAX = 15;
export const PUSH_SUBSCRIBE_RATE_LIMIT_WINDOW_MS = 60 * 1000;

export const ALLOWED_PUSH_HOSTNAMES = new Set([
  'fcm.googleapis.com',
  'fcm.google.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com'
]);

const pushSubscribeRateLimits = new Map();

const PUSH_MAJOR_STAGES = new Set([
  'accepted',
  'cooking',
  'ready_for_pickup',
  'on_the_way',
  'delivered',
  'undelivered',
  'cancelled'
]);

function readEnvValue(env, key) {
  if (env && typeof env[key] === 'string' && env[key].trim()) {
    return env[key].trim();
  }
  if (typeof process !== 'undefined' && process.env && typeof process.env[key] === 'string' && process.env[key].trim()) {
    return process.env[key].trim();
  }
  return '';
}

export function base64UrlEncode(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(str) {
  if (typeof str !== 'string' || !str.trim()) {
    throw new Error('Invalid base64/base64url input');
  }
  const clean = str.trim().replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new Error('Malformed base64/base64url characters');
  }
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function normalizeVapidSubject(rawSubject) {
  const s = String(rawSubject || '').trim();
  if (/^(mailto:.+@.+|https:\/\/.+)$/i.test(s)) {
    return s;
  }
  return DEFAULT_VAPID_SUBJECT;
}

export function validateVapidKeyPair(publicKeyRaw, privateKeyRaw) {
  if (!publicKeyRaw || !privateKeyRaw) return { valid: false, reason: 'missing_keys' };
  try {
    const pubBytes = base64UrlDecode(publicKeyRaw);
    const privBytes = base64UrlDecode(privateKeyRaw);
    if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
      return { valid: false, reason: 'invalid_public_key' };
    }
    if (privBytes.length !== 32) {
      return { valid: false, reason: 'invalid_private_key' };
    }
    return {
      valid: true,
      publicKeyBytes: pubBytes,
      privateKeyBytes: privBytes,
      publicKeyBase64Url: base64UrlEncode(pubBytes),
      privateKeyBase64Url: base64UrlEncode(privBytes)
    };
  } catch {
    return { valid: false, reason: 'malformed_base64url' };
  }
}

export function getVapidConfig(env = null) {
  const publicKey = readEnvValue(env, 'VAPID_PUBLIC_KEY');
  const privateKey = readEnvValue(env, 'VAPID_PRIVATE_KEY');
  const subject = normalizeVapidSubject(readEnvValue(env, 'VAPID_SUBJECT'));
  const validated = validateVapidKeyPair(publicKey, privateKey);

  return {
    enabled: validated.valid,
    publicKey: validated.valid ? validated.publicKeyBase64Url : null,
    privateKey: validated.valid ? validated.privateKeyBase64Url : null,
    publicKeyBytes: validated.valid ? validated.publicKeyBytes : null,
    privateKeyBytes: validated.valid ? validated.privateKeyBytes : null,
    subject,
    reason: validated.valid ? null : validated.reason
  };
}

export function isWebPushConfigured(env = null) {
  return getVapidConfig(env).enabled;
}

export function getPushSupabaseCreds(env = null) {
  const supabaseUrl =
    readEnvValue(env, 'SUPABASE_URL') ||
    readEnvValue(env, 'VITE_SUPABASE_URL') ||
    readEnvValue(env, 'PUBLIC_SUPABASE_URL');
  const serviceKey = readEnvValue(env, 'SUPABASE_SERVICE_ROLE_KEY');
  return {
    supabaseUrl: supabaseUrl ? supabaseUrl.replace(/\/+$/g, '') : '',
    serviceKey
  };
}

export function isAllowedPushEndpointHostname(hostname) {
  if (typeof hostname !== 'string') return false;
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 255) return false;
  if (ALLOWED_PUSH_HOSTNAMES.has(host)) return true;
  if (host.endsWith('.push.apple.com') && host.length > '.push.apple.com'.length) {
    const sub = host.slice(0, -'.push.apple.com'.length);
    return /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(sub);
  }
  if (host.endsWith('.notify.windows.com') && host.length > '.notify.windows.com'.length) {
    const sub = host.slice(0, -'.notify.windows.com'.length);
    return /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(sub);
  }
  return false;
}

export function sanitizeHttpsEndpoint(endpoint) {
  if (typeof endpoint !== 'string') return '';
  const trimmed = endpoint.trim();
  if (!trimmed || trimmed.length > 2048) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return '';
    if (parsed.username || parsed.password || parsed.port) return '';
    if (!isAllowedPushEndpointHostname(parsed.hostname)) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

export function normalizePushSubscription(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const endpoint = sanitizeHttpsEndpoint(raw.endpoint);
  if (!endpoint) {
    return { valid: false, error: 'Subscription endpoint must be a valid HTTPS URL from an allowed Web Push provider' };
  }

  const keysObj = raw.keys && typeof raw.keys === 'object' ? raw.keys : raw;
  const rawP256dh = keysObj.p256dh;
  const rawAuth = keysObj.auth;

  if (typeof rawP256dh !== 'string' || typeof rawAuth !== 'string') {
    return { valid: false, error: 'Subscription keys.p256dh and keys.auth are required' };
  }

  let p256dhBytes;
  let authBytes;
  try {
    p256dhBytes = base64UrlDecode(rawP256dh);
    authBytes = base64UrlDecode(rawAuth);
  } catch {
    return { valid: false, error: 'Subscription keys must be valid base64/base64url strings' };
  }

  if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) {
    return { valid: false, error: 'Subscription keys.p256dh must be a 65-byte uncompressed P-256 public key' };
  }
  if (authBytes.length !== 16) {
    return { valid: false, error: 'Subscription keys.auth must be a 16-byte authentication secret' };
  }

  return {
    valid: true,
    subscription: {
      endpoint,
      keys: {
        p256dh: base64UrlEncode(p256dhBytes),
        auth: base64UrlEncode(authBytes)
      }
    },
    p256dhBytes,
    authBytes
  };
}

export function normalizeCleanOrderId(orderId) {
  const stripped = String(orderId || '').trim().replace(/^#+/, '').trim();
  if (!stripped || !/^[A-Za-z0-9_-]{1,64}$/.test(stripped)) return '';
  return stripped;
}

export function normalizeCustomerPhone(phone) {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (!digits || digits.length < 6 || digits.length > 15) return '';
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function buildPhoneMatchVariants(phone) {
  const clean = normalizeCustomerPhone(phone);
  if (!clean) return [];
  const variants = new Set([clean]);
  if (clean.length === 10) {
    variants.add(`91${clean}`);
    variants.add(`+91${clean}`);
  }
  return Array.from(variants).filter((v) => /^\+?[0-9]{6,15}$/.test(v));
}

function concatUint8Arrays(...arrays) {
  const totalLen = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

/**
 * Creates an RFC 8292 VAPID Authorization header (`vapid t=<jwt>, k=<publicKey>`).
 */
export async function createVapidAuthHeader(
  endpoint,
  env = null,
  { nowSeconds = Math.floor(Date.now() / 1000), expirationSeconds = 12 * 3600 } = {}
) {
  const cleanEndpoint = sanitizeHttpsEndpoint(endpoint);
  if (!cleanEndpoint) {
    throw new Error('Cannot sign VAPID JWT: invalid HTTPS endpoint');
  }

  const cfg = getVapidConfig(env);
  if (!cfg.enabled) {
    throw new Error('VAPID keys are not configured');
  }

  const aud = new URL(cleanEndpoint).origin;
  const maxLifetime = 24 * 3600 - 60;
  const ttl = Math.max(60, Math.min(Number(expirationSeconds) || 12 * 3600, maxLifetime));
  const exp = Math.floor(nowSeconds) + ttl;

  const header = { typ: 'JWT', alg: 'ES256' };
  const payload = { aud, exp, sub: cfg.subject };

  const headerB64 = base64UrlEncode(textEncoder.encode(JSON.stringify(header)));
  const payloadB64 = base64UrlEncode(textEncoder.encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;

  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: base64UrlEncode(cfg.publicKeyBytes.subarray(1, 33)),
    y: base64UrlEncode(cfg.publicKeyBytes.subarray(33, 65)),
    d: base64UrlEncode(cfg.privateKeyBytes),
    ext: true
  };

  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto subtle API is unavailable');
  }

  const signingKey = await subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  const signatureBuffer = await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    signingKey,
    textEncoder.encode(signingInput)
  );
  const sigBytes = new Uint8Array(signatureBuffer);
  if (sigBytes.length !== 64) {
    throw new Error(`Unexpected ECDSA P-256 signature length: ${sigBytes.length}`);
  }

  const jwt = `${signingInput}.${base64UrlEncode(sigBytes)}`;
  return {
    authorization: `vapid t=${jwt}, k=${cfg.publicKey}`,
    jwt,
    publicKey: cfg.publicKey,
    claims: payload
  };
}

/**
 * Encrypts a push payload using RFC 8291 (Message Encryption for Web Push)
 * with RFC 8188 `aes128gcm` HTTP content coding.
 */
export async function encryptWebPushPayload(
  subscription,
  payload,
  { salt = null, ephemeralKeyPair = null, paddingBytes = 0, recordSize = 4096 } = {}
) {
  const normalized = normalizePushSubscription(subscription);
  if (!normalized.valid) {
    throw new Error(normalized.error);
  }

  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto subtle API is unavailable');
  }

  const payloadString = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
  const payloadBytes = textEncoder.encode(payloadString);

  const uaPublicBytes = normalized.p256dhBytes;
  const authSecret = normalized.authBytes;

  const uaPublicKey = await subtle.importKey(
    'raw',
    uaPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const localKp =
    ephemeralKeyPair ||
    (await subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits']
    ));

  const asPublicBytes = new Uint8Array(await subtle.exportKey('raw', localKp.publicKey));
  if (asPublicBytes.length !== 65 || asPublicBytes[0] !== 0x04) {
    throw new Error('Failed to export uncompressed ephemeral P-256 public key');
  }

  const ecdhSecretBuffer = await subtle.deriveBits(
    { name: 'ECDH', public: uaPublicKey },
    localKp.privateKey,
    256
  );
  const ecdhSecret = new Uint8Array(ecdhSecretBuffer);

  // RFC 8291 Section 3.3:
  // PRK_key = HMAC-SHA-256(auth_secret, ecdh_secret)
  // key_info = "WebPush: info\0" || ua_public || as_public
  // IKM = HMAC-SHA-256(PRK_key, key_info || 0x01)
  const keyInfo = concatUint8Arrays(
    textEncoder.encode('WebPush: info\0'),
    uaPublicBytes,
    asPublicBytes
  );
  const ikmBaseKey = await subtle.importKey('raw', ecdhSecret, 'HKDF', false, ['deriveBits']);
  const ikmBytes = new Uint8Array(
    await subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: keyInfo },
      ikmBaseKey,
      256
    )
  );

  const saltBytes =
    salt instanceof Uint8Array
      ? salt
      : globalThis.crypto.getRandomValues(new Uint8Array(16));
  if (saltBytes.length !== 16) {
    throw new Error('Web Push salt must be 16 bytes');
  }

  // RFC 8291 / RFC 8188 CEK & Nonce derivation
  const prkBaseKey = await subtle.importKey('raw', ikmBytes, 'HKDF', false, ['deriveBits']);
  const cekBytes = new Uint8Array(
    await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: saltBytes,
        info: textEncoder.encode('Content-Encoding: aes128gcm\0')
      },
      prkBaseKey,
      128
    )
  );
  const nonceBytes = new Uint8Array(
    await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: saltBytes,
        info: textEncoder.encode('Content-Encoding: nonce\0')
      },
      prkBaseKey,
      96
    )
  );

  // RFC 8188 single final record: plaintext || 0x02 || 0x00*paddingBytes
  const padCount = Math.max(0, Math.floor(Number(paddingBytes) || 0));
  const paddedPlaintext = new Uint8Array(payloadBytes.length + 1 + padCount);
  paddedPlaintext.set(payloadBytes, 0);
  paddedPlaintext[payloadBytes.length] = 0x02;

  const aesKey = await subtle.importKey(
    'raw',
    cekBytes,
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  );

  const ciphertext = new Uint8Array(
    await subtle.encrypt(
      { name: 'AES-GCM', iv: nonceBytes, tagLength: 128 },
      aesKey,
      paddedPlaintext
    )
  );

  // RFC 8188 Header: salt (16) || rs (4 BE) || idlen (1 = 65) || keyid (65)
  const rs = Math.max(payloadBytes.length + 1 + padCount + 16 + 1, Number(recordSize) || 4096);
  const header = new Uint8Array(16 + 4 + 1 + asPublicBytes.length);
  header.set(saltBytes, 0);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  view.setUint32(16, rs, false);
  header[20] = asPublicBytes.length;
  header.set(asPublicBytes, 21);

  return {
    body: concatUint8Arrays(header, ciphertext),
    salt: saltBytes,
    serverPublicKey: asPublicBytes
  };
}

function extractFirstName(fullName) {
  const s = String(fullName || '').trim();
  if (!s) return '';
  return s.split(/\s+/)[0].replace(/[^A-Za-z0-9._-]/g, '') || s.split(/\s+/)[0];
}

function isOrderPaidOnline(order = {}) {
  const pm = String(order.payment_method || order.paymentMethod || '').toLowerCase();
  const ps = String(order.payment_status || order.paymentStatus || '').toLowerCase();
  return (
    pm === 'online' ||
    pm === 'upi' ||
    pm === 'cashfree' ||
    pm === 'online_prepaid' ||
    ps === 'paid' ||
    Boolean(order.cf_payment_id || order.cfPaymentId)
  );
}

/**
 * Generates an in-place lock-screen push notification payload for an order stage
 * transition or minor ETA refresh. Returns null if the status does not emit push alerts.
 */
export function buildOrderStagePushPayload({
  order = {},
  status = '',
  prevStatus = '',
  isEtaRefresh = false,
  isDoorstepWait = false,
  riderName = '',
  etaMins = null
} = {}) {
  const nextStatus = String(status || order.status || '').trim().toLowerCase();
  const cleanOrderId = normalizeCleanOrderId(order.id || order.order_id || order.orderId);
  const shortId = cleanOrderId || 'Order';
  const tag = cleanOrderId ? `savera-order-${cleanOrderId}` : 'savera-order-update';
  const url = cleanOrderId ? `/?trackOrder=${encodeURIComponent(cleanOrderId)}` : '/';

  const parsedEta = Number(etaMins ?? order.eta);
  const hasPositiveEta = Number.isFinite(parsedEta) && parsedEta > 0;
  const resolvedEtaMins = hasPositiveEta ? Math.max(1, Math.round(parsedEta)) : null;

  const riderFullName =
    riderName ||
    order.assigned_rider_name ||
    order.assignedRiderName ||
    order.rider_name ||
    order.riderName ||
    '';
  const riderFirstName = extractFirstName(riderFullName);

  const effectiveEtaRefresh =
    Boolean(isEtaRefresh) ||
    (Boolean(prevStatus) && String(prevStatus).trim().toLowerCase() === nextStatus);

  if (!PUSH_MAJOR_STAGES.has(nextStatus)) {
    return null;
  }

  if (isDoorstepWait && nextStatus === 'on_the_way') {
    return {
      title: `Rider at Your Door · #${shortId}`,
      body: riderFirstName
        ? `Rider ${riderFirstName} is waiting at your doorstep. Returning to kitchen in 7 mins if unanswered.`
        : 'Your delivery partner is waiting at your doorstep. Returning to kitchen in 7 mins if unanswered.',
      icon: DEFAULT_PUSH_ICON,
      badge: DEFAULT_PUSH_BADGE,
      tag,
      renotify: true,
      silent: false,
      url,
      orderId: cleanOrderId,
      status: nextStatus
    };
  }

  if (effectiveEtaRefresh) {
    let title = `Order Update · #${shortId}`;
    let body = resolvedEtaMins
      ? `Updated estimated time: ~${resolvedEtaMins} mins`
      : 'Your order timeline was updated';

    if (nextStatus === 'on_the_way') {
      const displayEta = resolvedEtaMins ?? 15;
      title = `Arriving in ${displayEta} mins`;
      body = riderFirstName
        ? `Rider ${riderFirstName} is on the way with your order`
        : 'Rider is on the way with your order';
    } else if (nextStatus === 'cooking') {
      const displayEta = resolvedEtaMins ?? 25;
      title = `Preparing your order · ~${displayEta} mins`;
      body = 'Freshly cooking your items';
    }

    return {
      title,
      body,
      icon: DEFAULT_PUSH_ICON,
      badge: DEFAULT_PUSH_BADGE,
      tag,
      renotify: false,
      silent: true,
      url,
      orderId: cleanOrderId,
      status: nextStatus
    };
  }

  let title = '';
  let body = '';

  switch (nextStatus) {
    case 'accepted':
      title = 'Order Confirmed · Savera Paradise';
      body = `Kitchen accepted your order #${shortId}`;
      break;
    case 'cooking':
      title = 'Preparing your order · ~25 mins';
      body = 'Freshly cooking your items';
      break;
    case 'ready_for_pickup':
      title = 'Order Packed · Rider collecting';
      body = 'Order will be picked up shortly';
      break;
    case 'on_the_way': {
      const displayEta = resolvedEtaMins ?? 15;
      title = `Arriving in ${displayEta} mins`;
      body = riderFirstName
        ? `Rider ${riderFirstName} is on the way with your order`
        : 'Rider is on the way with your order';
      break;
    }
    case 'delivered':
      title = 'Order Delivered!';
      body = 'Enjoy your meal from Savera Paradise';
      break;
    case 'undelivered':
      title = `Order Returned to Kitchen · #${shortId}`;
      body = 'Delivery partner waited 7 mins at your doorstep with no response. Parcel returned to kitchen.';
      break;
    case 'cancelled': {
      title = 'Order Cancelled';
      const paidOnline = isOrderPaidOnline(order);
      body = paidOnline
        ? `Your order #${shortId} was cancelled. Online payment refund will be processed shortly.`
        : `Your order #${shortId} was cancelled`;
      break;
    }
    default:
      return null;
  }

  return {
    title,
    body,
    icon: DEFAULT_PUSH_ICON,
    badge: DEFAULT_PUSH_BADGE,
    tag,
    renotify: true,
    silent: false,
    url,
    orderId: cleanOrderId,
    status: nextStatus
  };
}

async function supabaseRestRequest({ env = null, fetchFn = null, path, method = 'GET', headers = {}, body = null }) {
  const { supabaseUrl, serviceKey } = getPushSupabaseCreds(env);
  if (!supabaseUrl || !serviceKey) {
    return { ok: false, skipped: true, reason: 'supabase_not_configured', status: 0, data: null };
  }
  const doFetch = fetchFn || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, skipped: true, reason: 'fetch_unavailable', status: 0, data: null };
  }

  const res = await doFetch(`${supabaseUrl}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      ...headers
    },
    ...(body !== null && body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {})
  });

  let data = null;
  try {
    const text = await res.text();
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  return { ok: res.ok, status: res.status, data };
}

export async function upsertPushSubscription({
  subscription,
  orderId = '',
  customerPhone = '',
  userAgent = '',
  env = null,
  sb = null,
  fetchFn = null,
  nowIso = new Date().toISOString()
} = {}) {
  const normalized = normalizePushSubscription(subscription);
  if (!normalized.valid) {
    return { ok: false, status: 400, error: normalized.error };
  }

  const cleanOrderId = normalizeCleanOrderId(orderId);
  const cleanPhone = normalizeCustomerPhone(customerPhone);
  const cleanUa = String(userAgent || '').trim().slice(0, 512) || null;

  const row = {
    endpoint: normalized.subscription.endpoint,
    p256dh: normalized.subscription.keys.p256dh,
    auth: normalized.subscription.keys.auth,
    updated_at: nowIso
  };
  if (cleanOrderId) row.order_id = cleanOrderId;
  if (cleanPhone) row.customer_phone = cleanPhone;
  if (cleanUa) row.user_agent = cleanUa;

  if (sb && typeof sb.from === 'function') {
    const { data, error } = await sb
      .from('push_subscriptions')
      .upsert(row, { onConflict: 'endpoint' })
      .select('id,endpoint,order_id,customer_phone,updated_at');

    if (error) {
      return { ok: false, status: 500, error: error.message || 'Failed to save push subscription' };
    }
    return {
      ok: true,
      status: 200,
      record: Array.isArray(data) ? data[0] || row : data || row
    };
  }

  const rest = await supabaseRestRequest({
    env,
    fetchFn,
    path: 'push_subscriptions?on_conflict=endpoint',
    method: 'POST',
    headers: {
      Prefer: 'resolution=merge-duplicates,return=representation'
    },
    body: row
  });

  if (rest.skipped) {
    return { ok: false, status: 503, error: 'Database credentials not configured for push subscriptions' };
  }
  if (!rest.ok) {
    return { ok: false, status: rest.status || 500, error: rest.data?.message || 'Failed to persist push subscription' };
  }

  return {
    ok: true,
    status: 200,
    record: Array.isArray(rest.data) ? rest.data[0] || row : rest.data || row
  };
}

export async function deletePushSubscriptionByEndpoint(
  endpoint,
  { env = null, sb = null, fetchFn = null } = {}
) {
  const cleanEndpoint = sanitizeHttpsEndpoint(endpoint);
  if (!cleanEndpoint) {
    return { ok: false, status: 400, error: 'Valid HTTPS endpoint is required' };
  }

  if (sb && typeof sb.from === 'function') {
    const { error } = await sb
      .from('push_subscriptions')
      .delete()
      .eq('endpoint', cleanEndpoint);
    if (error) {
      return { ok: false, status: 500, error: error.message || 'Failed to delete subscription' };
    }
    return { ok: true, status: 200, endpoint: cleanEndpoint };
  }

  const rest = await supabaseRestRequest({
    env,
    fetchFn,
    path: `push_subscriptions?endpoint=eq.${encodeURIComponent(cleanEndpoint)}`,
    method: 'DELETE',
    headers: {
      Prefer: 'return=minimal'
    }
  });

  if (rest.skipped) {
    return { ok: false, status: 503, error: 'Database credentials not configured' };
  }
  if (!rest.ok) {
    return { ok: false, status: rest.status || 500, error: rest.data?.message || 'Failed to delete subscription' };
  }

  return { ok: true, status: 200, endpoint: cleanEndpoint };
}

export async function findSubscriptionsForOrder({
  orderId = '',
  customerPhone = '',
  env = null,
  sb = null,
  fetchFn = null
} = {}) {
  const cleanOrderId = normalizeCleanOrderId(orderId);
  const phoneVariants = buildPhoneMatchVariants(customerPhone);

  const orTerms = [];
  if (cleanOrderId) {
    orTerms.push(`order_id.eq.${cleanOrderId}`);
    orTerms.push(`order_id.eq.#${cleanOrderId}`);
  }
  for (const p of phoneVariants) {
    orTerms.push(`customer_phone.eq.${p}`);
  }

  if (orTerms.length === 0) return [];

  let rows = [];
  if (sb && typeof sb.from === 'function') {
    try {
      const builder = sb
        .from('push_subscriptions')
        .select('id,endpoint,p256dh,auth,customer_phone,order_id');
      if (typeof builder.or === 'function') {
        const { data, error } = await builder.or(orTerms.join(','));
        if (!error && Array.isArray(data)) rows = data;
      } else if (cleanOrderId && typeof builder.eq === 'function') {
        const { data, error } = await builder.eq('order_id', cleanOrderId);
        if (!error && Array.isArray(data)) rows = data;
      }
    } catch {
      rows = [];
    }
  } else {
    const rest = await supabaseRestRequest({
      env,
      fetchFn,
      path: `push_subscriptions?select=id,endpoint,p256dh,auth,customer_phone,order_id&or=(${encodeURIComponent(orTerms.join(','))})`,
      method: 'GET'
    });
    if (rest.ok && Array.isArray(rest.data)) {
      rows = rest.data;
    }
  }

  const targetPhone10 = normalizeCustomerPhone(customerPhone);
  const deduped = new Map();
  for (const r of rows) {
    const ep = sanitizeHttpsEndpoint(r?.endpoint);
    if (!ep || deduped.has(ep)) continue;
    const rowPhone10 = normalizeCustomerPhone(r?.customer_phone);
    // Strict customer isolation: never leak an order notification to a subscription
    // explicitly bound to a different customer's phone number.
    if (targetPhone10 && rowPhone10 && rowPhone10 !== targetPhone10) {
      continue;
    }
    deduped.set(ep, r);
  }
  return Array.from(deduped.values());
}

/**
 * Sends a single encrypted Web Push notification to one subscription.
 * Automatically deletes the subscription on HTTP 404 or 410 (Gone/Expired).
 * No-ops gracefully if VAPID keys are not configured.
 */
export async function sendWebPushToSubscription(
  subscription,
  payload,
  {
    env = null,
    sb = null,
    fetchFn = null,
    ttlSeconds = 3600,
    urgency = null,
    nowSeconds = Math.floor(Date.now() / 1000)
  } = {}
) {
  if (!isWebPushConfigured(env)) {
    return { ok: false, skipped: true, reason: 'vapid_not_configured' };
  }

  const normalized = normalizePushSubscription(subscription);
  if (!normalized.valid) {
    return { ok: false, status: 400, error: normalized.error };
  }

  const doFetch = fetchFn || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, skipped: true, reason: 'fetch_unavailable' };
  }

  const endpoint = normalized.subscription.endpoint;
  try {
    const [{ authorization }, { body }] = await Promise.all([
      createVapidAuthHeader(endpoint, env, { nowSeconds }),
      encryptWebPushPayload(normalized.subscription, payload)
    ]);

    const resolvedUrgency = urgency || (payload && payload.silent ? 'normal' : 'high');
    const resolvedTtl = Number.isFinite(Number(ttlSeconds))
      ? Math.max(0, Math.floor(Number(ttlSeconds)))
      : 3600;
    const pushRes = await doFetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        TTL: String(resolvedTtl),
        Urgency: resolvedUrgency,
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'aes128gcm'
      },
      body
    });

    if (pushRes.status === 404 || pushRes.status === 410) {
      await deletePushSubscriptionByEndpoint(endpoint, { env, sb, fetchFn: doFetch }).catch(() => null);
      return { ok: false, status: pushRes.status, deleted: true, endpoint };
    }

    if (!pushRes.ok) {
      let errText = '';
      try {
        errText = await pushRes.text();
      } catch {
        errText = '';
      }
      return {
        ok: false,
        status: pushRes.status,
        error: errText || `Push gateway rejected with HTTP ${pushRes.status}`,
        endpoint
      };
    }

    return { ok: true, status: pushRes.status, endpoint };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err?.message || 'Web Push delivery error',
      endpoint
    };
  }
}

/**
 * Looks up active push subscriptions for an order/customer and fans out
 * a live lock-screen stage update. Guaranteed non-throwing.
 */
export async function notifyOrderStatusPush({
  order = {},
  status = '',
  prevStatus = '',
  isEtaRefresh = false,
  isDoorstepWait = false,
  riderName = '',
  etaMins = null,
  env = null,
  sb = null,
  fetchFn = null
} = {}) {
  try {
    if (!isWebPushConfigured(env)) {
      return { ok: false, skipped: true, reason: 'vapid_not_configured', sent: 0 };
    }

    const payload = buildOrderStagePushPayload({
      order,
      status,
      prevStatus,
      isEtaRefresh,
      isDoorstepWait,
      riderName,
      etaMins
    });
    if (!payload) {
      return { ok: true, skipped: true, reason: 'status_not_notifiable', sent: 0 };
    }

    const subscriptions = await findSubscriptionsForOrder({
      orderId: order.id || order.order_id || order.orderId,
      customerPhone: order.customer_phone || order.customerPhone || order.phone,
      env,
      sb,
      fetchFn
    });

    if (!subscriptions.length) {
      return { ok: true, skipped: true, reason: 'no_subscriptions', sent: 0, payload };
    }

    const results = await Promise.allSettled(
      subscriptions.map((sub) =>
        sendWebPushToSubscription(sub, payload, { env, sb, fetchFn })
      )
    );

    let sent = 0;
    let deleted = 0;
    let failed = 0;
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value?.ok) {
        sent += 1;
      } else if (r.status === 'fulfilled' && r.value?.deleted) {
        deleted += 1;
      } else {
        failed += 1;
      }
    }

    return { ok: true, sent, deleted, failed, total: subscriptions.length, payload };
  } catch (err) {
    console.warn('[WebPush] notifyOrderStatusPush non-fatal error:', err?.message || err);
    return { ok: false, error: err?.message || 'Unknown error', sent: 0 };
  }
}

/**
 * Schedules non-blocking Web Push work on Cloudflare Pages (`context.waitUntil`)
 * or fires a guarded non-blocking Promise on Node without delaying HTTP responses.
 */
export function dispatchWebPushTask(context, taskPromise) {
  if (!taskPromise) return null;
  const safePromise = Promise.resolve(taskPromise).catch((err) => {
    console.warn('[WebPush] Background push task warning:', err?.message || err);
    return null;
  });

  if (context && typeof context.waitUntil === 'function') {
    context.waitUntil(safePromise);
  }
  if (context && typeof context.onBackgroundTask === 'function') {
    try {
      context.onBackgroundTask(safePromise);
    } catch {
      // Non-fatal
    }
  }
  return safePromise;
}

export function resetPushSubscribeRateLimit() {
  pushSubscribeRateLimits.clear();
}

export function checkPushSubscribeRateLimit(clientIp = 'unknown', nowMs = Date.now()) {
  const key = String(clientIp || 'unknown').trim() || 'unknown';
  const entry = pushSubscribeRateLimits.get(key);
  if (!entry || (nowMs - entry.windowStart) >= PUSH_SUBSCRIBE_RATE_LIMIT_WINDOW_MS) {
    return { allowed: true, remaining: PUSH_SUBSCRIBE_RATE_LIMIT_MAX };
  }
  if (entry.count >= PUSH_SUBSCRIBE_RATE_LIMIT_MAX) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((entry.windowStart + PUSH_SUBSCRIBE_RATE_LIMIT_WINDOW_MS - nowMs) / 1000)
    );
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }
  return { allowed: true, remaining: PUSH_SUBSCRIBE_RATE_LIMIT_MAX - entry.count };
}

export function recordPushSubscribeRateLimit(clientIp = 'unknown', nowMs = Date.now()) {
  const key = String(clientIp || 'unknown').trim() || 'unknown';
  if (pushSubscribeRateLimits.size > 5000) {
    for (const [k, v] of pushSubscribeRateLimits.entries()) {
      if ((nowMs - v.windowStart) >= PUSH_SUBSCRIBE_RATE_LIMIT_WINDOW_MS) {
        pushSubscribeRateLimits.delete(k);
      }
    }
    if (pushSubscribeRateLimits.size > 5000) {
      pushSubscribeRateLimits.clear();
    }
  }
  const entry = pushSubscribeRateLimits.get(key);
  if (!entry || (nowMs - entry.windowStart) >= PUSH_SUBSCRIBE_RATE_LIMIT_WINDOW_MS) {
    pushSubscribeRateLimits.set(key, { windowStart: nowMs, count: 1 });
  } else {
    entry.count += 1;
    pushSubscribeRateLimits.set(key, entry);
  }
}

function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bytesA = textEncoder.encode(a);
  const bytesB = textEncoder.encode(b);
  if (bytesA.length !== bytesB.length || bytesA.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

export async function verifyPushCustomerSession(accessToken, env = null, fetchFn = null) {
  const token = String(accessToken || '').trim();
  if (!token || token.length < 16 || token.split('.').length !== 3) {
    return { valid: false, error: 'Missing or invalid customer Bearer token' };
  }
  if (env && env.__testSupabaseUser && typeof env.__testSupabaseUser === 'object') {
    return { valid: true, user: env.__testSupabaseUser };
  }

  const { supabaseUrl, serviceKey } = getPushSupabaseCreds(env);
  const apiKey =
    readEnvValue(env, 'SUPABASE_ANON_KEY') ||
    readEnvValue(env, 'VITE_SUPABASE_ANON_KEY') ||
    serviceKey;
  if (!supabaseUrl || !apiKey) {
    return { valid: false, error: 'Supabase Auth verification not configured' };
  }

  const doFetch = fetchFn || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { valid: false, error: 'Fetch unavailable' };
  }
  try {
    const res = await doFetch(`${supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${token}`
      }
    });
    if (!res.ok) {
      return { valid: false, error: 'Invalid or expired customer session' };
    }
    const user = await res.json().catch(() => null);
    if (!user || !user.id) {
      return { valid: false, error: 'Invalid customer session payload' };
    }
    return { valid: true, user };
  } catch {
    return { valid: false, error: 'Unable to verify customer session' };
  }
}

async function findOrderForPushAuth(cleanOrderId, { env = null, sb = null, fetchFn = null } = {}) {
  const safeId = String(cleanOrderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) return { ok: false, notFound: true };
  if (sb && typeof sb.from === 'function') {
    try {
      const { data, error } = await sb
        .from('orders')
        .select('id,tracking_token,customer_phone,customer_email,address_details')
        .or(`id.eq.${safeId},id.eq.#${safeId}`)
        .maybeSingle();
      if (error) return { ok: false, error: error.message || 'Database error' };
      return data ? { ok: true, order: data } : { ok: false, notFound: true };
    } catch (err) {
      return { ok: false, error: err?.message || 'Order lookup failed' };
    }
  }
  const rest = await supabaseRestRequest({
    env,
    fetchFn,
    path: `orders?select=id,tracking_token,customer_phone,customer_email,address_details&or=(id.eq.${encodeURIComponent(safeId)},id.eq.${encodeURIComponent('#' + safeId)})&limit=1`,
    method: 'GET'
  });
  if (rest.skipped) {
    return { ok: false, unavailable: true, error: 'Order ownership verification unavailable' };
  }
  if (!rest.ok) {
    return { ok: false, error: rest.data?.message || 'Order lookup failed' };
  }
  const order = Array.isArray(rest.data) ? rest.data[0] || null : rest.data || null;
  return order ? { ok: true, order } : { ok: false, notFound: true };
}

async function findOrdersByPhoneForPushAuth(phoneVariants, { env = null, sb = null, fetchFn = null } = {}) {
  if (!Array.isArray(phoneVariants) || phoneVariants.length === 0) {
    return { ok: true, orders: [] };
  }
  if (sb && typeof sb.from === 'function') {
    try {
      const base = sb
        .from('orders')
        .select('id,customer_phone,customer_email,address_details');
      const query = typeof base.in === 'function'
        ? base.in('customer_phone', phoneVariants)
        : base.eq('customer_phone', phoneVariants[0]);
      const { data, error } = await (typeof query.limit === 'function' ? query.limit(20) : query);
      if (error) return { ok: false, error: error.message || 'Database error' };
      return { ok: true, orders: Array.isArray(data) ? data : [] };
    } catch (err) {
      return { ok: false, error: err?.message || 'Order lookup failed' };
    }
  }
  const encodedVals = phoneVariants.map((p) => encodeURIComponent(p)).join(',');
  const rest = await supabaseRestRequest({
    env,
    fetchFn,
    path: `orders?select=id,customer_phone,customer_email,address_details&customer_phone=in.(${encodedVals})&limit=20`,
    method: 'GET'
  });
  if (rest.skipped) {
    return { ok: false, unavailable: true, error: 'Phone ownership verification unavailable' };
  }
  if (!rest.ok) {
    return { ok: false, error: rest.data?.message || 'Order lookup failed' };
  }
  return { ok: true, orders: Array.isArray(rest.data) ? rest.data : [] };
}

function doesJwtOwnOrder(user, order) {
  if (!user || !order) return false;
  const uid = String(user.id || '').trim();
  const emailConfirmed = user.email_confirmed_at !== null;
  const userEmail = emailConfirmed ? String(user.email || '').trim().toLowerCase() : '';
  const verifiedPhone10 = normalizeCustomerPhone(user.phone || '');
  const orderUserId = String(order.address_details?.userId || '').trim();
  const orderEmail = String(order.customer_email || '').trim().toLowerCase();
  const orderPhone10 = normalizeCustomerPhone(order.customer_phone || '');

  if (uid && orderUserId && timingSafeStringEqual(uid, orderUserId)) return true;
  if (verifiedPhone10 && orderPhone10 && timingSafeStringEqual(verifiedPhone10, orderPhone10)) return true;
  if (userEmail && orderEmail && userEmail === orderEmail) return true;
  return false;
}

/**
 * Authorizes binding a Web Push subscription to an orderId and/or customerPhone.
 * Requires valid trackingToken, verified customer Supabase JWT, or staff HMAC session.
 */
export async function authorizePushSubscriptionBinding({
  orderId = '',
  customerPhone = '',
  trackingToken = '',
  accessToken = '',
  isStaffAuthorized = false,
  env = null,
  sb = null,
  fetchFn = null
} = {}) {
  const cleanOrderId = normalizeCleanOrderId(orderId);
  const cleanPhone = normalizeCustomerPhone(customerPhone);
  const cleanTrackingToken = String(trackingToken || '').trim();

  if (!cleanOrderId && !cleanPhone) {
    return { authorized: true, orderId: '', customerPhone: '' };
  }

  if (isStaffAuthorized) {
    return { authorized: true, orderId: cleanOrderId, customerPhone: cleanPhone };
  }

  const hasTrackingProof = Boolean(cleanOrderId && cleanTrackingToken);
  const hasJwtProof = Boolean(String(accessToken || '').trim());
  if (!hasTrackingProof && !hasJwtProof) {
    return {
      authorized: false,
      status: 401,
      error: 'Unauthorized: Valid trackingToken, customer session, or staff token required to bind order or phone'
    };
  }

  let jwtUser = null;
  if (hasJwtProof) {
    const sessionRes = await verifyPushCustomerSession(accessToken, env, fetchFn);
    if (sessionRes.valid && sessionRes.user) {
      jwtUser = sessionRes.user;
    } else if (!hasTrackingProof) {
      return {
        authorized: false,
        status: 401,
        error: sessionRes.error || 'Unauthorized customer session'
      };
    }
  }

  if (cleanOrderId) {
    const lookup = await findOrderForPushAuth(cleanOrderId, { env, sb, fetchFn });
    if (lookup.unavailable) {
      return { authorized: false, status: 503, error: lookup.error || 'Order verification service unavailable' };
    }
    if (!lookup.ok || !lookup.order) {
      return {
        authorized: false,
        status: 403,
        error: 'Forbidden: Order not found or unauthorized for push subscription'
      };
    }
    const order = lookup.order;
    const expectedToken = String(order.tracking_token || '').trim();
    const tokenMatches = Boolean(
      cleanTrackingToken && expectedToken && timingSafeStringEqual(cleanTrackingToken, expectedToken)
    );
    const jwtMatchesOrder = doesJwtOwnOrder(jwtUser, order);
    if (!tokenMatches && !jwtMatchesOrder) {
      return {
        authorized: false,
        status: 403,
        error: 'Forbidden: Invalid trackingToken or unauthorized customer session for this order'
      };
    }

    if (cleanPhone) {
      const orderPhone10 = normalizeCustomerPhone(order.customer_phone || '');
      const jwtVerifiedPhone10 = jwtUser ? normalizeCustomerPhone(jwtUser.phone || '') : '';
      const matchesOrderPhone = Boolean(orderPhone10 && cleanPhone === orderPhone10);
      const matchesJwtPhone = Boolean(jwtVerifiedPhone10 && cleanPhone === jwtVerifiedPhone10);
      if (!matchesOrderPhone && !matchesJwtPhone) {
        return {
          authorized: false,
          status: 403,
          error: 'Forbidden: customerPhone does not match authorized order or customer session'
        };
      }
    }

    return {
      authorized: true,
      orderId: normalizeCleanOrderId(order.id) || cleanOrderId,
      customerPhone: cleanPhone
    };
  }

  if (!jwtUser) {
    return {
      authorized: false,
      status: 401,
      error: 'Unauthorized: Valid customer session required to subscribe by phone'
    };
  }
  const jwtVerifiedPhone10 = normalizeCustomerPhone(jwtUser.phone || '');
  if (jwtVerifiedPhone10 && cleanPhone === jwtVerifiedPhone10) {
    return { authorized: true, orderId: '', customerPhone: cleanPhone };
  }

  const phoneVariants = buildPhoneMatchVariants(cleanPhone);
  const ordersLookup = await findOrdersByPhoneForPushAuth(phoneVariants, { env, sb, fetchFn });
  if (ordersLookup.unavailable) {
    return { authorized: false, status: 503, error: ordersLookup.error || 'Phone verification service unavailable' };
  }
  if (ordersLookup.ok && Array.isArray(ordersLookup.orders)) {
    const ownsMatchingPhoneOrder = ordersLookup.orders.some((ord) => doesJwtOwnOrder(jwtUser, ord));
    if (ownsMatchingPhoneOrder) {
      return { authorized: true, orderId: '', customerPhone: cleanPhone };
    }
  }

  return {
    authorized: false,
    status: 403,
    error: 'Forbidden: Customer session does not match supplied customerPhone'
  };
}
