/**
 * Server-Side Authentication & Session Verification Helper for Cloudflare Pages Functions
 * Ensures privileged storage and admin operations require cryptographically signed tokens.
 * Enforces production security gates: strictly disallows default PINs or ephemeral secrets in production.
 */
import crypto from 'node:crypto';

let devEphemeralSecret = null;

export function getSigningSecret(env = null) {
  const secret = (env && env.SESSION_SECRET) || (typeof process !== 'undefined' && process.env && process.env.SESSION_SECRET);
  if (secret && secret.length >= 32 && secret !== 'change_me_to_a_random_32_character_string') {
    return secret;
  }
  const r2Secret = (env && env.R2_SECRET_ACCESS_KEY) || (typeof process !== 'undefined' && process.env && process.env.R2_SECRET_ACCESS_KEY);
  if (r2Secret && r2Secret.length >= 16) {
    return r2Secret;
  }
  const isProd = (env && (env.NODE_ENV === 'production' || env.ENVIRONMENT === 'production')) ||
    (typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'production' || process.env.ENVIRONMENT === 'production'));
  if (isProd) {
    throw new Error('[Security] CRITICAL: Dedicated SESSION_SECRET (min 32 characters) must be configured in production environment.');
  }
  if (!devEphemeralSecret) {
    devEphemeralSecret = crypto.randomBytes(32).toString('hex');
  }
  return devEphemeralSecret;
}

export function getAdminPin(env = null) {
  const envPin = (env && env.ADMIN_PIN) || (typeof process !== 'undefined' && process.env && process.env.ADMIN_PIN);
  if (envPin && String(envPin).trim()) {
    return String(envPin).trim();
  }
  const isProd = (env && (env.NODE_ENV === 'production' || env.ENVIRONMENT === 'production')) ||
    (typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'production' || process.env.ENVIRONMENT === 'production'));
  if (!isProd) {
    return '8899';
  }
  return '';
}

export function getOwnerPin(env = null) {
  const envPin = (env && env.OWNER_PIN) || (typeof process !== 'undefined' && process.env && process.env.OWNER_PIN);
  if (envPin && String(envPin).trim()) {
    return String(envPin).trim();
  }
  const isProd = (env && (env.NODE_ENV === 'production' || env.ENVIRONMENT === 'production')) ||
    (typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'production' || process.env.ENVIRONMENT === 'production'));
  if (!isProd) {
    return '9900';
  }
  return '';
}

const TOKEN_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function signData(data, env = null) {
  return crypto.createHmac('sha256', getSigningSecret(env)).update(data).digest('hex');
}

export function signPayload(data, env = null) {
  const serialized = Buffer.from(JSON.stringify(data)).toString('base64url');
  const signature = crypto.createHmac('sha256', getSigningSecret(env)).update(serialized).digest('base64url');
  return `${serialized}.${signature}`;
}

export function verifySignedPayload(signedString, env = null) {
  if (!signedString || typeof signedString !== 'string' || !signedString.includes('.')) return null;
  const [serialized, signature] = signedString.split('.');
  const expectedSig = crypto.createHmac('sha256', getSigningSecret(env)).update(serialized).digest('base64url');
  if (!safeEqual(signature, expectedSig)) return null;
  try {
    return JSON.parse(Buffer.from(serialized, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function createAdminToken(customExpiresInMs = TOKEN_MAX_AGE_MS, role = 'admin', env = null, extraPayload = {}) {
  if (typeof customExpiresInMs === 'string') {
    role = customExpiresInMs;
    customExpiresInMs = TOKEN_MAX_AGE_MS;
  }
  let actualEnv = env;
  let extra = extraPayload;
  if (env && typeof env === 'object' && (('riderPin' in env || 'cornerId' in env) && !('SESSION_SECRET' in env || 'ENVIRONMENT' in env))) {
    extra = { ...env, ...extraPayload };
    actualEnv = null;
  }
  const now = Date.now();
  const validRole = ['owner', 'rider', 'corner', 'admin'].includes(role) ? role : 'admin';
  const payload = {
    role: validRole,
    iat: now,
    exp: now + customExpiresInMs,
    nonce: crypto.randomBytes(16).toString('hex'),
    ...(extra && typeof extra === 'object' ? extra : {})
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = signData(payloadB64, actualEnv);
  return `${payloadB64}.${signature}`;
}

export function verifyAdminToken(reqOrHeaders, env = null, allowedRoles = ['admin', 'owner']) {
  let authHeader = null;
  if (reqOrHeaders) {
    if (typeof reqOrHeaders.headers?.get === 'function') {
      authHeader = reqOrHeaders.headers.get('authorization') || reqOrHeaders.headers.get('x-admin-token');
    } else if (reqOrHeaders.headers) {
      authHeader = reqOrHeaders.headers['authorization'] || reqOrHeaders.headers['x-admin-token'];
    } else if (typeof reqOrHeaders === 'string') {
      authHeader = reqOrHeaders;
    }
  }

  if (!authHeader || typeof authHeader !== 'string') {
    return { valid: false, error: 'Missing authorization header' };
  }

  let token = authHeader.trim();
  if (token.startsWith('Bearer ') || token.startsWith('bearer ')) {
    token = token.slice(7).trim();
  }

  if (!token) {
    return { valid: false, error: 'Empty token' };
  }

  const parts = token.split('.');
  if (parts.length !== 2) {
    return { valid: false, error: 'Malformed token structure' };
  }

  const [payloadB64, signature] = parts;
  const expectedSignature = signData(payloadB64, env);
  if (!safeEqual(signature, expectedSignature)) {
    return { valid: false, error: 'Invalid token signature' };
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const roles = Array.isArray(allowedRoles) ? allowedRoles : ['admin', 'owner'];
    if (!roles.includes(payload.role)) {
      return { valid: false, error: 'Insufficient permissions' };
    }
    if (typeof payload.exp !== 'number' || Date.now() > payload.exp) {
      return { valid: false, error: 'Session token has expired' };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false, error: 'Invalid token payload' };
  }
}

const DEFAULT_RIDER_PINS = ['2233', '4422', '4455', '8811'];

export function getPinRole(inputPin, env = null) {
  if (!inputPin) return null;
  const cleanPin = String(inputPin).trim();
  if (!/^\d{4,8}$/.test(cleanPin)) return null;

  const expectedOwnerPin = getOwnerPin(env);
  if (expectedOwnerPin && safeEqual(cleanPin, expectedOwnerPin)) {
    return 'owner';
  }
  const envOwnerHash = (env && env.OWNER_PIN_HASH) || (typeof process !== 'undefined' && process.env && process.env.OWNER_PIN_HASH);
  if (envOwnerHash) {
    const hash = crypto.createHash('sha256').update(`quickbite_salt_${cleanPin}`).digest('hex');
    if (safeEqual(hash, String(envOwnerHash).trim())) {
      return 'owner';
    }
  }

  const expectedAdminPin = getAdminPin(env);
  if (expectedAdminPin && safeEqual(cleanPin, expectedAdminPin)) {
    return 'admin';
  }
  const envAdminHash = (env && env.ADMIN_PIN_HASH) || (typeof process !== 'undefined' && process.env && process.env.ADMIN_PIN_HASH);
  if (envAdminHash) {
    const hash = crypto.createHash('sha256').update(`quickbite_salt_${cleanPin}`).digest('hex');
    if (safeEqual(hash, String(envAdminHash).trim())) {
      return 'admin';
    }
  }

  // Check Fleet Delivery Rider PIN
  const envRiderPin = (env && env.RIDER_PIN) || (typeof process !== 'undefined' && process.env && process.env.RIDER_PIN);
  if (envRiderPin && safeEqual(cleanPin, String(envRiderPin).trim())) {
    return 'rider';
  }
  const envRiderPins = (env && env.RIDER_PINS) || (typeof process !== 'undefined' && process.env && process.env.RIDER_PINS);
  if (envRiderPins) {
    const pins = String(envRiderPins).split(',').map(p => p.trim());
    if (pins.some(p => safeEqual(cleanPin, p))) return 'rider';
  }

  const isProd = (env && (env.NODE_ENV === 'production' || env.ENVIRONMENT === 'production')) || (typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'production' || process.env.ENVIRONMENT === 'production'));
  if (!isProd && !envRiderPin && !envRiderPins && DEFAULT_RIDER_PINS.some(p => safeEqual(cleanPin, p))) {
    return 'rider';
  }

  return null;
}

export function verifyAdminPin(inputPin, env = null) {
  return getPinRole(inputPin, env) !== null;
}

export function generateCornerPinSalt() {
  return crypto.randomBytes(16).toString('hex');
}

export function hashCornerPin(pin, salt = '') {
  const cleanPin = String(pin || '').trim();
  const cleanSalt = String(salt || '').trim();
  return crypto.createHash('sha256').update(`corner_pin_v1:${cleanSalt}:${cleanPin}`).digest('hex');
}

export function verifyCornerPinHash(pin, salt, expectedHash) {
  const cleanPin = String(pin || '').trim();
  if (!/^\d{4,8}$/.test(cleanPin)) return false;
  if (!expectedHash || typeof expectedHash !== 'string') return false;
  const computed = hashCornerPin(cleanPin, salt);
  return safeEqual(computed, expectedHash.trim());
}

export function buildSafeCornerAuthProfile(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    id: String(row.id || ''),
    name: String(row.name || 'Corner Counter'),
    emoji: String(row.emoji || '🏪'),
    image: String(row.image || ''),
    locationLabel: String(row.location_label ?? row.locationLabel ?? ''),
    cornerType: (row.corner_type ?? row.cornerType) === 'personal' ? 'personal' : 'outside',
    isEnabledByKitchen: (row.is_enabled_by_kitchen ?? row.isEnabledByKitchen) !== false,
    isOpenByCorner: (row.is_open_by_corner ?? row.isOpenByCorner) !== false,
    handoverMode: String(row.handover_mode ?? row.handoverMode ?? 'auto'),
    cornerOnlyDeliveryMode: String(row.corner_only_delivery_mode ?? row.cornerOnlyDeliveryMode ?? 'free'),
    cornerOnlyDeliveryFee: Number(row.corner_only_delivery_fee ?? row.cornerOnlyDeliveryFee ?? 0) || 0,
    offersEnabled: Boolean(row.offers_enabled ?? row.offersEnabled ?? false),
    promoAllowed: Boolean(row.promo_allowed ?? row.promoAllowed ?? false),
    promoCode: row.promo_code ?? row.promoCode ?? null,
    promoMaxPercent: row.promo_max_percent ?? row.promoMaxPercent ?? null,
    promoMaxAmount: row.promo_max_amount ?? row.promoMaxAmount ?? null,
    couponBearerMode: String(row.coupon_bearer_mode ?? row.couponBearerMode ?? 'savera'),
    dynamicPricingEnabled: Boolean(row.dynamic_pricing_enabled ?? row.dynamicPricingEnabled ?? false),
    dynamicPricingMinOrder: row.dynamic_pricing_min_order ?? row.dynamicPricingMinOrder ?? null,
    dynamicPricingDiscountPct: row.dynamic_pricing_discount_pct ?? row.dynamicPricingDiscountPct ?? null,
    defaultSoftwareFee: Math.max(0, Number(row.default_software_fee ?? row.defaultSoftwareFee ?? 0) || 0),
    lat: row.lat !== null && row.lat !== undefined ? Number(row.lat) : null,
    lng: row.lng !== null && row.lng !== undefined ? Number(row.lng) : null,
    addressLabel: String(row.address_label ?? row.addressLabel ?? ''),
    sortOrder: Number(row.sort_order ?? row.sortOrder ?? 0) || 0
  };
}

export async function authenticateCornerPin(inputPin, { cornerId = null, cornersList = null, supabaseUrl = null, serviceKey = null } = {}) {
  const cleanPin = String(inputPin || '').trim();
  if (!/^\d{4,8}$/.test(cleanPin)) {
    return { matched: false, corner: null };
  }
  const normalizedTargetId = cornerId ? String(cornerId).trim().toLowerCase() : null;

  let candidates = [];
  if (supabaseUrl && serviceKey) {
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const sb = createClient(supabaseUrl, serviceKey);
      let query = sb.from('corners').select('*').eq('corner_type', 'outside');
      if (normalizedTargetId) {
        query = query.eq('id', normalizedTargetId);
      }
      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        candidates = data;
      }
    } catch {}
  } else if (Array.isArray(cornersList)) {
    candidates = cornersList.filter(c => c && (c.corner_type ?? c.cornerType ?? 'outside') === 'outside');
  }

  for (const row of candidates) {
    if (!row || !row.id) continue;
    if (normalizedTargetId && String(row.id).trim().toLowerCase() !== normalizedTargetId) continue;

    const pinHash = row.pin_hash ?? row.pinHash ?? null;
    const pinSalt = row.pin_salt ?? row.pinSalt ?? '';
    if (pinHash && verifyCornerPinHash(cleanPin, pinSalt, pinHash)) {
      return { matched: true, corner: buildSafeCornerAuthProfile(row) };
    }
    if (!pinHash && row.pin !== undefined && row.pin !== null && safeEqual(cleanPin, String(row.pin).trim())) {
      return { matched: true, corner: buildSafeCornerAuthProfile(row) };
    }
  }

  return { matched: false, corner: null };
}

export async function verifyCornerSessionActive(cornerId, { supabaseUrl = null, serviceKey = null, cornersList = null } = {}) {
  const cleanId = String(cornerId || '').trim().toLowerCase();
  if (!cleanId) return { valid: false, corner: null };

  if (supabaseUrl && serviceKey) {
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const sb = createClient(supabaseUrl, serviceKey);
      const { data, error } = await sb
        .from('corners')
        .select('*')
        .eq('id', cleanId)
        .eq('corner_type', 'outside')
        .maybeSingle();
      if (error || !data) {
        return { valid: false, corner: null };
      }
      return { valid: true, corner: buildSafeCornerAuthProfile(data) };
    } catch {
      return { valid: false, corner: null };
    }
  }

  if (Array.isArray(cornersList)) {
    const matched = cornersList.find(c => c && String(c.id).trim().toLowerCase() === cleanId && (c.corner_type ?? c.cornerType ?? 'outside') === 'outside');
    return matched ? { valid: true, corner: buildSafeCornerAuthProfile(matched) } : { valid: false, corner: null };
  }

  return { valid: true, corner: null };
}
