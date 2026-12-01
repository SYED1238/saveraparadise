/**
 * Server-Side Authentication & Session Verification Helper
 * Used by serverless API endpoints (/api/r2-*, /api/admin-*, /api/order-*) and Vite local dev server.
 * Ensures privileged storage and admin operations require cryptographically signed tokens.
 */
import crypto from 'crypto';

// Server-side signing secret: never exposed to browser bundles
let devEphemeralSecret = null;

function getSigningSecret() {
  const secret = process.env.SESSION_SECRET;
  if (secret && secret.length >= 32 && secret !== 'change_me_to_a_random_32_character_string') {
    return secret;
  }
  // Secondary fallback to R2_SECRET_ACCESS_KEY if configured
  if (process.env.R2_SECRET_ACCESS_KEY && process.env.R2_SECRET_ACCESS_KEY.length >= 16) {
    return process.env.R2_SECRET_ACCESS_KEY;
  }
  // In production environments (e.g. Vercel deployment), forbid ephemeral fallback to prevent cross-isolate token invalidation
  if (process.env.NODE_ENV === 'production' && (process.env.VERCEL === '1' || process.env.VERCEL_ENV === 'production')) {
    throw new Error('[Security] CRITICAL: Dedicated SESSION_SECRET (min 32 characters) must be configured in production environment.');
  }
  if (process.env.NODE_ENV === 'production') {
    console.warn('[Security] CRITICAL: Dedicated SESSION_SECRET (min 32 chars) should be set in production');
  }
  if (!devEphemeralSecret) {
    devEphemeralSecret = crypto.randomBytes(32).toString('hex');
  }
  return devEphemeralSecret;
}

function getAdminPin() {
  const envPin = process.env.ADMIN_PIN;
  if (envPin && String(envPin).trim()) {
    return String(envPin).trim();
  }
  // In non-production test/development environments, permit default PIN
  if (process.env.NODE_ENV !== 'production') {
    return '8899';
  }
  return '';
}

function getOwnerPin() {
  const envPin = process.env.OWNER_PIN;
  if (envPin && String(envPin).trim()) {
    return String(envPin).trim();
  }
  if (process.env.NODE_ENV !== 'production') {
    return '9900';
  }
  return '';
}

const TOKEN_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours

/**
 * Constant-time string comparison to prevent timing attacks
 */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Computes HMAC-SHA256 signature for data string
 */
export function signData(data) {
  return crypto.createHmac('sha256', getSigningSecret()).update(data).digest('hex');
}

export function signPayload(data) {
  const serialized = Buffer.from(JSON.stringify(data)).toString('base64url');
  const signature = crypto.createHmac('sha256', getSigningSecret()).update(serialized).digest('base64url');
  return `${serialized}.${signature}`;
}

export function verifySignedPayload(signedString) {
  if (!signedString || typeof signedString !== 'string' || !signedString.includes('.')) return null;
  const [serialized, signature] = signedString.split('.');
  const expectedSig = crypto.createHmac('sha256', getSigningSecret()).update(serialized).digest('base64url');
  if (!safeEqual(signature, expectedSig)) return null;
  try {
    return JSON.parse(Buffer.from(serialized, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Creates a signed admin, owner, or rider session token.
 * Token format: <base64Payload>.<signatureHex>
 */
export function createAdminToken(customExpiresInMs = TOKEN_MAX_AGE_MS, role = 'admin', envOrExtra = null, extraPayload = {}) {
  if (typeof customExpiresInMs === 'string') {
    role = customExpiresInMs;
    customExpiresInMs = TOKEN_MAX_AGE_MS;
  }
  let extra = extraPayload;
  let env = null;
  if (envOrExtra && typeof envOrExtra === 'object') {
    if ('riderPin' in envOrExtra || 'cornerId' in envOrExtra || !('SESSION_SECRET' in envOrExtra || 'NODE_ENV' in envOrExtra)) {
      extra = { ...envOrExtra, ...extraPayload };
    } else {
      env = envOrExtra;
    }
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
  const signature = signData(payloadB64, env);
  return `${payloadB64}.${signature}`;
}

/**
 * Validates a request's staff session token from Authorization or x-admin-token header.
 * Accepts privileged tokens according to allowedRoles.
 * @param {object} req Incoming HTTP request
 * @param {string[]} allowedRoles Array of allowed roles (defaults to ['admin', 'owner'])
 * @returns {{ valid: boolean, error?: string, payload?: object }}
 */
export function verifyAdminToken(req, allowedRoles = ['admin', 'owner']) {
  const authHeader = req.headers['authorization'] || req.headers['x-admin-token'];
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

  // 1. Verify cryptographic signature in constant time
  const expectedSignature = signData(payloadB64);
  if (!safeEqual(signature, expectedSignature)) {
    return { valid: false, error: 'Invalid token signature' };
  }

  // 2. Decode and verify payload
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

/**
 * Identifies the role ('owner', 'admin', 'rider') for a submitted PIN.
 * @param {string} inputPin 4-digit passcode
 * @returns {'owner' | 'admin' | 'rider' | null}
 */
export function getPinRole(inputPin) {
  if (!inputPin) return null;
  const cleanPin = String(inputPin).trim();
  if (!/^\d{4,8}$/.test(cleanPin)) return null;

  // 1. Check Owner PIN
  const expectedOwnerPin = getOwnerPin();
  if (expectedOwnerPin && safeEqual(cleanPin, expectedOwnerPin)) {
    return 'owner';
  }
  if (process.env.OWNER_PIN_HASH) {
    const hash = crypto.createHash('sha256').update(`quickbite_salt_${cleanPin}`).digest('hex');
    if (safeEqual(hash, process.env.OWNER_PIN_HASH)) {
      return 'owner';
    }
  }

  // 2. Check Admin / Kitchen PIN
  const expectedAdminPin = getAdminPin();
  if (expectedAdminPin && safeEqual(cleanPin, expectedAdminPin)) {
    return 'admin';
  }
  if (process.env.ADMIN_PIN_HASH) {
    const hash = crypto.createHash('sha256').update(`quickbite_salt_${cleanPin}`).digest('hex');
    if (safeEqual(hash, process.env.ADMIN_PIN_HASH)) {
      return 'admin';
    }
  }

  // 3. Check Fleet Delivery Rider PIN
  if (process.env.RIDER_PIN && safeEqual(cleanPin, String(process.env.RIDER_PIN).trim())) {
    return 'rider';
  }
  if (process.env.RIDER_PINS) {
    const pins = String(process.env.RIDER_PINS).split(',').map(p => p.trim());
    if (pins.some(p => safeEqual(cleanPin, p))) return 'rider';
  }
  const isProd = (process.env.NODE_ENV === 'production' || process.env.ENVIRONMENT === 'production');
  if (!isProd && !process.env.RIDER_PIN && !process.env.RIDER_PINS && DEFAULT_RIDER_PINS.some(p => safeEqual(cleanPin, p))) {
    return 'rider';
  }

  return null;
}

/**
 * Verifies a submitted admin, owner, or rider PIN against server-side configuration.
 */
export function verifyAdminPin(inputPin) {
  return getPinRole(inputPin) !== null;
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
