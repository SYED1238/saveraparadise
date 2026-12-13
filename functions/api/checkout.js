/**
 * Cloudflare Pages Function: Checkout Price Verification & Anti-Tamper Defense
 * POST /api/checkout
 */
import { signPayload } from './_auth.js';
import { verifyTurnstileToken, getClientIp, checkOrderVelocity, recordOrderVelocity } from './_turnstile.js';
import { hydrateEnv, isOriginAllowed, jsonResponse } from './_adapter.js';
import { isWebPushConfigured } from './_webPush.js';
import {
  resolveEffectiveDishInStock,
  normalizeCornerRecord,
  evaluateCornerAwareCheckout,
  computeRoadDistanceKm,
  applyCornerPrepTimesMap,
  applyCornerDistanceConfigsMap,
  resolveOrderDistanceAndRules,
  resolveOrderDistanceAndRulesAsync,
  getCachedRoadRoute,
  computeBagPrepTimeRange
} from './_corners.js';
import { checkCustomerCodBlockedRest } from './_codBlock.js';
import {
  normalizePortionVariants,
  resolveDishPortion
} from './_portions.js';
import { resolveServerMaintenanceState } from './_maintenance.js';

const isTestEnv = Boolean(typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'test' || process.env.npm_lifecycle_event === 'test' || (Array.isArray(process.argv) && process.argv.some(a => a.includes('test')))));
const FALLBACK_SUPABASE_URL = isTestEnv ? '' : 'https://zrgkglwqkdxmwrgepnqh.supabase.co';
const FALLBACK_SUPABASE_ANON_KEY = isTestEnv
  ? ''
  : 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InpyZ2tnbHdxa2R4bXdyZ2VwbnFoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI4MTQ2NzIsImV4cCI6MjEwODM5MDY3Mn0.yBECp5V7Fo8emd9mq85k4ES6vk85av1mOtv8fcWQgJY';

let authoritativeDishesCache = null;
let authoritativeDishesCachedAt = 0;

let authoritativeSettingsCache = null;
let authoritativeSettingsCachedAt = 0;

export function invalidateCheckoutSettingsCache() {
  authoritativeSettingsCache = null;
  authoritativeSettingsCachedAt = 0;
}

export function invalidateCheckoutMenuCaches() {
  authoritativeDishesCache = null;
  authoritativeDishesCachedAt = 0;
  authoritativeCornersCache = null;
  authoritativeCornersCachedAt = 0;
  authoritativeCornerPricingCache = null;
  authoritativeCornerPricingCachedAt = 0;
}

async function fetchAuthoritativeSettings(env = null) {
  const now = Date.now();
  if (authoritativeSettingsCache && (now - authoritativeSettingsCachedAt < 5000)) {
    return authoritativeSettingsCache;
  }
  const supabaseUrl = (env && (env.VITE_SUPABASE_URL || env.SUPABASE_URL)) ||
    (typeof process !== 'undefined' && process.env && (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL)) || FALLBACK_SUPABASE_URL;
  const apiKey = (env && (env.SUPABASE_SERVICE_ROLE_KEY || env.VITE_SUPABASE_ANON_KEY)) ||
    (typeof process !== 'undefined' && process.env && (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY)) || FALLBACK_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !apiKey) return authoritativeSettingsCache;
  try {
    const cleanUrl = String(supabaseUrl).replace(/\/+$/, '');
    const res = await fetch(`${cleanUrl}/rest/v1/store_settings?id=eq.restaurant_config&select=settings`, {
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(3000) : undefined
    });
    if (!res.ok) return authoritativeSettingsCache;
    const data = await res.json();
    if (Array.isArray(data) && data[0]?.settings && typeof data[0].settings === 'object') {
      authoritativeSettingsCache = data[0].settings;
      authoritativeSettingsCachedAt = now;
      return authoritativeSettingsCache;
    }
    return authoritativeSettingsCache;
  } catch {
    return authoritativeSettingsCache;
  }
}

let authoritativeCornersCache = null;
let authoritativeCornersCachedAt = 0;
let authoritativeCornerPricingCache = null;
let authoritativeCornerPricingCachedAt = 0;

async function fetchAuthoritativeCorners(env = null) {
  const now = Date.now();
  if (authoritativeCornersCache && (now - authoritativeCornersCachedAt < 5000)) {
    return authoritativeCornersCache;
  }
  const supabaseUrl = (env && (env.VITE_SUPABASE_URL || env.SUPABASE_URL)) ||
    (typeof process !== 'undefined' && process.env && (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL)) || FALLBACK_SUPABASE_URL;
  const serviceKey = (env && env.SUPABASE_SERVICE_ROLE_KEY) ||
    (typeof process !== 'undefined' && process.env && process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!supabaseUrl || !serviceKey) return authoritativeCornersCache;
  try {
    const cleanUrl = String(supabaseUrl).replace(/\/+$/, '');
    const res = await fetch(`${cleanUrl}/rest/v1/corners?select=*`, {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json'
      },
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(3000) : undefined
    });
    if (!res.ok) return authoritativeCornersCache;
    const data = await res.json();
    if (Array.isArray(data)) {
      authoritativeCornersCache = data;
      authoritativeCornersCachedAt = now;
      return authoritativeCornersCache;
    }
    return authoritativeCornersCache;
  } catch {
    return authoritativeCornersCache;
  }
}

async function fetchAuthoritativeCornerPricing(env = null) {
  const now = Date.now();
  if (authoritativeCornerPricingCache && (now - authoritativeCornerPricingCachedAt < 5000)) {
    return authoritativeCornerPricingCache;
  }
  const supabaseUrl = (env && (env.VITE_SUPABASE_URL || env.SUPABASE_URL)) ||
    (typeof process !== 'undefined' && process.env && (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL)) || FALLBACK_SUPABASE_URL;
  const serviceKey = (env && env.SUPABASE_SERVICE_ROLE_KEY) ||
    (typeof process !== 'undefined' && process.env && process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!supabaseUrl || !serviceKey) return authoritativeCornerPricingCache;
  try {
    const cleanUrl = String(supabaseUrl).replace(/\/+$/, '');
    const res = await fetch(`${cleanUrl}/rest/v1/corner_dish_pricing?select=*`, {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json'
      },
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(3000) : undefined
    });
    if (!res.ok) return authoritativeCornerPricingCache;
    const data = await res.json();
    if (Array.isArray(data)) {
      authoritativeCornerPricingCache = data;
      authoritativeCornerPricingCachedAt = now;
      return authoritativeCornerPricingCache;
    }
    return authoritativeCornerPricingCache;
  } catch {
    return authoritativeCornerPricingCache;
  }
}

function isDishAvailableNow(dish, now = new Date(), settings = null) {
  if (!dish) return true;
  if (!resolveEffectiveDishInStock(dish, settings, now.getTime())) return false;

  const timeRestricted = Boolean(dish.timeRestricted ?? dish.time_restricted);
  const availableDays = dish.availableDays ?? dish.available_days;
  const availableFrom = dish.availableFrom ?? dish.available_from;
  const availableTo = dish.availableTo ?? dish.available_to;

  const istString = now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
  const istNow = new Date(istString);
  const currentDay = istNow.getDay();
  const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const currentDayCode = DAY_NAMES[currentDay];

  if (Array.isArray(availableDays) && availableDays.length > 0 && availableDays.length < 7) {
    const normalizedDays = availableDays.map(d => typeof d === 'number' ? DAY_NAMES[d] : String(d).toLowerCase().trim());
    if (!normalizedDays.includes(currentDayCode) && !availableDays.includes(currentDay)) {
      return false;
    }
  }

  if (timeRestricted && availableFrom && availableTo) {
    const [fromH, fromM] = String(availableFrom).split(':').map(Number);
    const [toH, toM] = String(availableTo).split(':').map(Number);

    const startTime = new Date(istNow);
    startTime.setHours(fromH || 0, fromM || 0, 0, 0);

    const endTime = new Date(istNow);
    endTime.setHours(toH || 0, toM || 0, 0, 0);

    if (endTime <= startTime) {
      if (istNow.getHours() < toH || (istNow.getHours() === toH && istNow.getMinutes() < toM)) {
        startTime.setDate(startTime.getDate() - 1);
      } else {
        endTime.setDate(endTime.getDate() + 1);
      }
    }

    const currentMillis = istNow.getTime();
    if (currentMillis < startTime.getTime() || currentMillis > endTime.getTime()) {
      return false;
    }
  }

  return true;
}

async function fetchAuthoritativeDishes(env = null) {
  const now = Date.now();
  if (authoritativeDishesCache && (now - authoritativeDishesCachedAt < 5000)) {
    return authoritativeDishesCache;
  }
  const supabaseUrl = (env && (env.VITE_SUPABASE_URL || env.SUPABASE_URL)) ||
    (typeof process !== 'undefined' && process.env && (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL)) || FALLBACK_SUPABASE_URL;
  const apiKey = (env && (env.SUPABASE_SERVICE_ROLE_KEY || env.VITE_SUPABASE_ANON_KEY)) ||
    (typeof process !== 'undefined' && process.env && (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY)) || FALLBACK_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !apiKey) return authoritativeDishesCache;
  try {
    const cleanUrl = String(supabaseUrl).replace(/\/+$/, '');
    const res = await fetch(`${cleanUrl}/rest/v1/dishes?select=*`, {
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(3000) : undefined
    });
    if (!res.ok) return authoritativeDishesCache;
    const data = await res.json();
    if (Array.isArray(data) && data.length > 0) {
      authoritativeDishesCache = data;
      authoritativeDishesCachedAt = now;
      return authoritativeDishesCache;
    }
    return authoritativeDishesCache;
  } catch {
    return authoritativeDishesCache;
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
    corsHeaders.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, cf-turnstile-response');
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method !== 'POST') {
    corsHeaders.set('Allow', 'POST, OPTIONS');
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), { status: 405, headers: corsHeaders });
  }

  try {
    let body = {};
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON request body' }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    const { items, promoCode, userPhone, turnstileToken, clientOrderThresholdDeal, lat, lng } = body || {};

    const clientToken = turnstileToken || request.headers.get('cf-turnstile-response') || body?.['cf-turnstile-response'];
    const clientIp = getClientIp(request);
    const rawPhone = userPhone || body?.userPhone || body?.phone || body?.customerPhone;
    const phoneDigits = (rawPhone !== undefined && rawPhone !== null && String(rawPhone).trim() !== '')
      ? String(rawPhone).replace(/\D/g, '').slice(-10)
      : '';

    // Adaptive Velocity: Allow 1st order per 60s without token.
    // Trigger Turnstile verification requirement when 2 or more orders are placed within 60s.
    const isTestLocalhost = isTestEnv && (clientIp === '127.0.0.1' || clientIp === '');
    const ipVelocity = isTestLocalhost ? { allowedWithoutToken: true } : checkOrderVelocity('ip:' + (clientIp || 'unknown'));
    const phoneVelocity = (isTestLocalhost || !phoneDigits) ? { allowedWithoutToken: true } : checkOrderVelocity('phone:' + phoneDigits);
    const isRapidOrderBurst = (!ipVelocity.allowedWithoutToken || !phoneVelocity.allowedWithoutToken);

    if (clientToken) {
      const botCheck = await verifyTurnstileToken(clientToken, clientIp, null, env);
      if (!botCheck.success) {
        return jsonResponse({
          error: botCheck.error || 'Bot verification failed. Automated traffic blocked.',
          botBlocked: true
        }, 403, Object.fromEntries(corsHeaders.entries()));
      }
    } else if (isRapidOrderBurst) {
      return jsonResponse({
        error: 'Rapid orders detected (2+ orders in under a minute). Please complete the Cloudflare security verification challenge.',
        challengeRequired: true,
        botBlocked: true
      }, 403, Object.fromEntries(corsHeaders.entries()));
    }

    // 10-digit Indian Mobile Validation
    if (phoneDigits && !/^[6-9]\d{9}$/.test(phoneDigits)) {
      return jsonResponse({ error: 'A valid 10-digit Indian mobile number (starting with 6-9) is required' }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    if (!Array.isArray(items) || items.length === 0) {
      return jsonResponse({ error: 'Cart cannot be empty' }, 400, Object.fromEntries(corsHeaders.entries()));
    }
    if (items.length > 50) {
      return jsonResponse({ error: 'Order exceeds maximum item limit (50 items)' }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    const [catalogDishes, authoritativeSettings, authoritativeCorners, authoritativeCornerPricing] = await Promise.all([
      fetchAuthoritativeDishes(env),
      fetchAuthoritativeSettings(env),
      fetchAuthoritativeCorners(env),
      fetchAuthoritativeCornerPricing(env)
    ]);



    const isProd = (env && (env.NODE_ENV === 'production' || env.ENVIRONMENT === 'production')) || (typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'production' || process.env.ENVIRONMENT === 'production'));
    const allowTestOverrides = !isProd && isTestEnv;

    const DEFAULT_SETTINGS_FALLBACK = {
      freeDeliveryEnabled: true,
      freeDeliveryThreshold: 250,
      deliveryFeeStandard: 40,
      deliveryRadiusKm: 7,
      deliveryBaseRadiusKm: 7,
      deliveryExtraPerKmFee: 0,
      codDistanceLimitEnabled: false,
      codMaxDistanceKm: 3,
      cornerDistanceConfigs: {},
      unlockedDealsEnabled: false,
      unlockedDealsMinOrder: 299,
      unlockedDealsDiscountPct: 15,
      returnStockEveryDay: false,
      returnStockEnabledDate: null,
      minOrderValue: 0,
      offerActive: true,
      offerCode: 'SAVERA20',
      offerPromoCode: 'SAVERA20',
      offerMinOrder: 199,
      offerDiscountPercent: 20,
      kitchenPrepMinMins: 15,
      kitchenPrepMaxMins: 20,
      codEnabled: true
    };

    const storeSettings = (authoritativeSettings && typeof authoritativeSettings === 'object' && Object.keys(authoritativeSettings).length > 0)
      ? { ...DEFAULT_SETTINGS_FALLBACK, ...(allowTestOverrides ? (body?.storeSettings || {}) : {}), ...authoritativeSettings }
      : (allowTestOverrides
          ? { ...DEFAULT_SETTINGS_FALLBACK, ...((body?.storeSettings && typeof body.storeSettings === 'object') ? body.storeSettings : (authoritativeSettings || {})) }
          : { ...DEFAULT_SETTINGS_FALLBACK });

    if (!allowTestOverrides && (!authoritativeSettings || Object.keys(authoritativeSettings).length === 0)) {
      // In production and non-test environments, never trust unverified client-supplied settings if server settings are unavailable
      for (const key of Object.keys(storeSettings)) {
        if (!(key in DEFAULT_SETTINGS_FALLBACK)) {
          delete storeSettings[key];
        }
      }
      Object.assign(storeSettings, DEFAULT_SETTINGS_FALLBACK);
    }

    const cornersMap = new Map();
    const cornerSource = Array.isArray(authoritativeCorners) && authoritativeCorners.length > 0
      ? authoritativeCorners
      : (allowTestOverrides && Array.isArray(body?.simulateCorners) ? body.simulateCorners : []);
    for (const rawCorner of cornerSource) {
      const prepHydrated = applyCornerPrepTimesMap([rawCorner], storeSettings?.cornerPrepTimes)[0] || rawCorner;
      const enrichedCorner = applyCornerDistanceConfigsMap([prepHydrated], storeSettings?.cornerDistanceConfigs)[0] || prepHydrated;
      const normalized = normalizeCornerRecord(enrichedCorner);
      if (normalized) cornersMap.set(normalized.id, normalized);
    }

    const cornerPricingMap = new Map();
    const pricingSource = Array.isArray(authoritativeCornerPricing) && authoritativeCornerPricing.length > 0
      ? authoritativeCornerPricing
      : (allowTestOverrides && Array.isArray(body?.simulateCornerPricing) ? body.simulateCornerPricing : []);
    for (const row of pricingSource) {
      if (row && (row.dish_id || row.dishId)) {
        cornerPricingMap.set(String(row.dish_id || row.dishId), row);
      }
    }

    const catalogMap = new Map();
    const hasAuthoritativeCatalog = Array.isArray(catalogDishes) && catalogDishes.length > 0;

    const mergedAliasMap = new Map();
    const registerCatalogDish = (d) => {
      if (!d) return;
      if (d.id) catalogMap.set(String(d.id), d);
      if (d.name) catalogMap.set(String(d.name).toLowerCase(), d);
      const variants = normalizePortionVariants(d.portion_variants ?? d.portionVariants);
      const backupHalf = variants?.legacyPairBackup?.halfDish;
      if (backupHalf?.id) mergedAliasMap.set(String(backupHalf.id), { dish: d, forcedPortion: 'half' });
      if (backupHalf?.name) mergedAliasMap.set(String(backupHalf.name).toLowerCase(), { dish: d, forcedPortion: 'half' });
    };

    if (hasAuthoritativeCatalog) {
      // Authoritative database catalogue: strictly only load server-side dishes.
      // Client-supplied body.catalogDishes MUST NEVER be merged into the authoritative catalogue.
      catalogDishes.forEach(registerCatalogDish);
    } else if (allowTestOverrides && Array.isArray(body?.catalogDishes)) {
      // In local automated test environments only, fallback to test fixture catalog if server catalog is offline
      body.catalogDishes.forEach(registerCatalogDish);
    }

    let subtotal = 0;
    const verifiedItems = [];
    const dishQtyMap = new Map();

    for (const item of items) {
      if (!item || typeof item !== 'object') {
        return jsonResponse({ error: 'Invalid cart item structure' }, 400, Object.fromEntries(corsHeaders.entries()));
      }

      const rawQty = item.qty ?? item.quantity ?? 1;
      const quantity = Number(rawQty);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
        return jsonResponse({ error: `Invalid quantity for item "${item.name || 'dish'}"` }, 400, Object.fromEntries(corsHeaders.entries()));
      }

      let authoritativePrice = null;
      const itemId = item.id ? String(item.id) : null;
      const aliasHit = mergedAliasMap.get(String(itemId || '')) || mergedAliasMap.get(String(item.name || '').toLowerCase()) || null;
      let matchedDish = null;

      if (catalogMap.size > 0) {
        if (itemId && catalogMap.has(itemId)) {
          matchedDish = catalogMap.get(itemId);
        } else if (item.name && catalogMap.has(String(item.name).toLowerCase())) {
          matchedDish = catalogMap.get(String(item.name).toLowerCase());
        } else if (aliasHit?.dish) {
          matchedDish = aliasHit.dish;
        } else {
          return jsonResponse({ error: `Item "${item.name || 'dish'}" is not recognized in the active menu` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
      }

      const rawCornerId = matchedDish?.corner_id ?? matchedDish?.cornerId ?? (allowTestOverrides ? item.cornerId : null);
      const cornerId = rawCornerId && String(rawCornerId).trim() ? String(rawCornerId).trim().toLowerCase() : null;
      if (!allowTestOverrides && cornerId && authoritativeCorners === null) {
        return jsonResponse({ error: 'Kitchen availability cannot be verified. Please retry in a moment.' }, 503, Object.fromEntries(corsHeaders.entries()));
      }
      const cornerMeta = cornerId ? cornersMap.get(cornerId) : null;
      if (cornerMeta && (!cornerMeta.isEnabledByKitchen || !cornerMeta.isOpenByCorner)) {
        return jsonResponse({
          error: 'Corner Closed',
          message: `${cornerMeta.name} is currently closed and not accepting orders.`,
          cornerClosed: true,
          cornerId: cornerMeta.id
        }, 400, Object.fromEntries(corsHeaders.entries()));
      }

      let cornerPrice = null;
      let ownerMarkup = 0;
      const requestedPortionRaw = item.portion ?? item.portionKey ?? item.variant ?? aliasHit?.forcedPortion ?? '';
      let portionSel = null;
      if (matchedDish) {
        if (!resolveEffectiveDishInStock(matchedDish, storeSettings)) {
          return jsonResponse({ error: `Item "${matchedDish.name}" is currently out of stock` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        if (!isDishAvailableNow(matchedDish, new Date(), storeSettings)) {
          return jsonResponse({ error: `Item "${matchedDish.name}" is not currently being served (outside serving hours)` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        portionSel = resolveDishPortion(matchedDish, requestedPortionRaw, item.name || '');
        if (portionSel?.invalid) {
          return jsonResponse({ error: `Invalid portion "${requestedPortionRaw}" selected for "${matchedDish.name}"` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        if (portionSel?.portion && portionSel.portion.inStock === false) {
          return jsonResponse({ error: `Item "${matchedDish.name} (${portionSel.portion.label})" is currently out of stock` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        authoritativePrice = portionSel?.portion
          ? Number(portionSel.portion.price)
          : Number(matchedDish.price);
      }

      if (authoritativePrice === null || isNaN(authoritativePrice)) {
        if (!allowTestOverrides) {
          return jsonResponse({ error: `Item "${item.name || 'dish'}" price cannot be verified. Please retry in a moment.` }, 503, Object.fromEntries(corsHeaders.entries()));
        }
        const clientPrice = Number(item.price);
        if (isNaN(clientPrice) || clientPrice < 1) {
          return jsonResponse({ error: `Invalid price for item "${item.name || 'dish'}"` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        authoritativePrice = clientPrice;
      }

      if (cornerMeta && cornerMeta.cornerType === 'outside') {
        const pricingRow = cornerPricingMap.get(String(matchedDish?.id || itemId || ''));
        if (portionSel?.portion && portionSel.portion.cornerPrice !== undefined) {
          cornerPrice = Math.max(0, Number(portionSel.portion.cornerPrice) || 0);
          ownerMarkup = Math.max(0, Number(portionSel.portion.ownerMarkup ?? 0) || 0);
          authoritativePrice = Math.max(1, cornerPrice + ownerMarkup);
        } else if (pricingRow && !portionSel?.portion) {
          cornerPrice = Math.max(0, Number(pricingRow.corner_price ?? pricingRow.cornerPrice ?? 0));
          ownerMarkup = Math.max(0, Number(pricingRow.owner_markup ?? pricingRow.ownerMarkup ?? 0));
          authoritativePrice = Math.max(1, cornerPrice + ownerMarkup);
        } else if (matchedDish?.corner_price !== undefined || matchedDish?.cornerPrice !== undefined || (allowTestOverrides && item.cornerPrice !== undefined)) {
          cornerPrice = Math.max(0, Number(matchedDish?.corner_price ?? matchedDish?.cornerPrice ?? item.cornerPrice ?? authoritativePrice));
          ownerMarkup = Math.max(0, Number(matchedDish?.owner_markup ?? matchedDish?.ownerMarkup ?? item.ownerMarkup ?? 0));
          authoritativePrice = Math.max(1, cornerPrice + ownerMarkup);
        } else {
          cornerPrice = authoritativePrice;
          ownerMarkup = 0;
        }
      }

      if (authoritativePrice < 1) {
        return jsonResponse({ error: `Item "${item.name || 'dish'}" has an invalid price (must be at least ₹1)` }, 400, Object.fromEntries(corsHeaders.entries()));
      }

      // Aggregate quantity check per dish
      const aggregateKey = String(matchedDish?.id || itemId || item.name || 'dish').toLowerCase();
      const curQty = (dishQtyMap.get(aggregateKey) || 0) + quantity;
      if (curQty > 50) {
        return jsonResponse({ error: `Maximum quantity per item is 50 (exceeded for "${item.name || 'dish'}")` }, 400, Object.fromEntries(corsHeaders.entries()));
      }
      dishQtyMap.set(aggregateKey, curQty);

      const itemTotal = authoritativePrice * quantity;
      subtotal += itemTotal;

      const safeSpice = (typeof item.spice === 'string' && item.spice.trim()) ? item.spice.trim().slice(0, 40) : undefined;
      const safeSauce = (typeof item.sauce === 'string' && item.sauce.trim()) ? item.sauce.trim().slice(0, 40) : undefined;
      let rawComboSource = matchedDish?.combo_items ?? matchedDish?.comboItems;
      if (typeof rawComboSource === 'string' && rawComboSource.trim().startsWith('[')) {
        try { rawComboSource = JSON.parse(rawComboSource); } catch { rawComboSource = []; }
      }
      const comboSourceArr = Array.isArray(rawComboSource)
        ? rawComboSource
        : (allowTestOverrides && Array.isArray(item.comboItems) ? item.comboItems : []);
      const safeComboItems = comboSourceArr
        .map(x => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 120))
        .filter(Boolean)
        .slice(0, 40);
      const verifiedItemName = portionSel?.portion
        ? portionSel.formattedName
        : String(matchedDish?.name || item.name || 'Dish');
      verifiedItems.push({
        id: matchedDish?.id || item.id || null,
        name: verifiedItemName.slice(0, 100),
        price: authoritativePrice,
        quantity,
        total: itemTotal,
        ...(portionSel?.portion ? { portion: portionSel.portion.key, portionLabel: portionSel.portion.label } : {}),
        ...(cornerId ? { cornerId, cornerName: cornerMeta?.name || cornerId, cornerType: cornerMeta?.cornerType || 'outside' } : {}),
        ...(cornerMeta?.cornerType === 'outside' ? { cornerPrice, ownerMarkup } : {}),
        ...(safeSpice ? { spice: safeSpice } : {}),
        ...(safeSauce ? { sauce: safeSauce } : {}),
        ...(safeComboItems.length > 0 ? { comboItems: safeComboItems } : {})
      });
    }

    // Authoritative Maintenance Window Check
    const maintenanceState = resolveServerMaintenanceState(body, allowTestOverrides);
    if (maintenanceState.active) {
      return jsonResponse({
        error: 'Under Maintenance',
        message: maintenanceState.message,
        storeClosed: true,
        maintenanceMode: true,
        maintenanceUntil: maintenanceState.untilIso
      }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    // Authoritative Kitchen Availability Verification
    if (!allowTestOverrides) {
      if (storeSettings.storeOpen === false) {
        const reason = storeSettings.storeClosedReason || 'The restaurant is currently closed for orders.';
        return jsonResponse({
          error: 'Store Closed',
          message: reason,
          storeClosed: true
        }, 400, Object.fromEntries(corsHeaders.entries()));
      }

      // Validate operating hours schedule against IST
      const parseTimeToMinutes = (str, defaultMins) => {
        if (!str) return defaultMins;
        const m = String(str).match(/(\d{1,2}):?(\d{2})?\s*(AM|PM)?/i);
        if (!m) return defaultMins;
        let h = parseInt(m[1], 10);
        const min = parseInt(m[2] || '0', 10);
        const mod = (m[3] || '').toUpperCase();
        if (mod === 'PM' && h < 12) h += 12;
        if (mod === 'AM' && h === 12) h = 0;
        return h * 60 + min;
      };

      const openStr = (storeSettings.openTime || '11:00 AM').trim();
      const closeStr = (storeSettings.closeTime || '11:00 PM').trim();
      const openMinutes = parseTimeToMinutes(openStr, 660);
      const closeMinutes = parseTimeToMinutes(closeStr, 1380);

      // Convert current time to Asia/Kolkata (UTC+5:30)
      const istDate = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
      const currentMinutes = istDate.getHours() * 60 + istDate.getMinutes();

      let isClockOpen = true;
      if (openMinutes < closeMinutes) {
        isClockOpen = currentMinutes >= openMinutes && currentMinutes < closeMinutes;
      } else if (openMinutes > closeMinutes) {
        isClockOpen = currentMinutes >= openMinutes || currentMinutes < closeMinutes;
      }

      if (!isClockOpen) {
        return jsonResponse({
          error: 'Store Closed',
          message: `The kitchen is currently closed for orders. Operating hours are ${openStr} to ${closeStr}.`,
          storeClosed: true,
          scheduledClosed: true,
          openTime: openStr,
          closeTime: closeStr
        }, 400, Object.fromEntries(corsHeaders.entries()));
      }

      const hasMainOrPersonalItems = verifiedItems.some(it => (it.cornerType || null) !== 'outside');
      const pauseUntil = Number(storeSettings.pauseUntil || 0);
      if (hasMainOrPersonalItems && storeSettings.isRushPaused && pauseUntil > Date.now()) {
        const remainingMins = Math.max(1, Math.ceil((pauseUntil - Date.now()) / 60000));
        const reason = storeSettings.pauseReason || `Orders temporarily paused due to high kitchen rush. Please try again in ${remainingMins} minute${remainingMins > 1 ? 's' : ''}.`;
        return jsonResponse({
          error: 'Kitchen Rush Pause',
          message: reason,
          rushPaused: true,
          remainingMinutes: remainingMins
        }, 400, Object.fromEntries(corsHeaders.entries()));
      }
    }

    // Geofence Delivery Availability Validation
    let roadDist = null;
    let customerCoords = null;
    if (lat !== undefined || lng !== undefined || body?.lat !== undefined || body?.lng !== undefined) {
      const rawLat = Number(lat ?? body?.lat);
      const rawLng = Number(lng ?? body?.lng);

      if (!Number.isFinite(rawLat) || !Number.isFinite(rawLng) || (rawLat === 0 && rawLng === 0)) {
        return jsonResponse({ error: 'Delivery pin coordinates are required to verify delivery distance' }, 400, Object.fromEntries(corsHeaders.entries()));
      }

      customerCoords = { lat: rawLat, lng: rawLng };
      const useLiveRouting = Boolean(!isTestEnv || body?.__testLiveRoadRouting === true);
      const preDistEval = useLiveRouting
        ? await resolveOrderDistanceAndRulesAsync({
            items: verifiedItems,
            cornersMap,
            storeSettings,
            customerCoords,
            forceNetwork: Boolean(body?.__testLiveRoadRouting === true)
          })
        : resolveOrderDistanceAndRules({
            items: verifiedItems,
            cornersMap,
            storeSettings,
            customerCoords
          });

      if (preDistEval.orderScope === 'outside_only') {
        roadDist = preDistEval.distanceKm;
        if (!preDistEval.deliverable) {
          const originLabel = preDistEval.failingCornerName || preDistEval.distanceOriginName || 'Corner';
          return jsonResponse({
            error: `Address is outside ${originLabel}'s delivery area (${preDistEval.distanceKm} km exceeds our ${preDistEval.maxRadiusKm} km limit)`
          }, 400, Object.fromEntries(corsHeaders.entries()));
        }
      } else {
        const maxRadiusKm = Number(storeSettings?.deliveryRadiusKm || storeSettings?.deliveryRadius || 7);
        roadDist = preDistEval.distanceKm ?? computeRoadDistanceKm(12.7208891, 77.2805103, rawLat, rawLng);
        if (roadDist > maxRadiusKm) {
          return jsonResponse({
            error: `Address is outside our delivery area (${roadDist} km exceeds our ${maxRadiusKm} km limit)`
          }, 400, Object.fromEntries(corsHeaders.entries()));
        }
      }
    } else if (!allowTestOverrides) {
      return jsonResponse({ error: 'Delivery pin coordinates are required to verify delivery distance' }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    const minOrderValue = Number(storeSettings?.minOrderValue || storeSettings?.minOrder) || 0;
    if (minOrderValue > 0 && subtotal < minOrderValue) {
      return jsonResponse({
        error: `Order subtotal (₹${subtotal}) does not meet the minimum order value of ₹${minOrderValue}`
      }, 400, Object.fromEntries(corsHeaders.entries()));
    }

    const activePromo = promoCode || body?.appliedPromo || null;
    const rawPct = Number(storeSettings?.offerDiscountPercent || storeSettings?.offerDiscountAmount);
    const normalizedOfferPct = Number.isFinite(rawPct) ? Math.min(50, Math.max(1, rawPct)) : 20;
    const offerAllowFreeDelivery = storeSettings?.offerFreeDelivery !== false;
    const serverDealsEnabled = Boolean(storeSettings?.unlockedDealsEnabled !== false);
    const dealsMin = (storeSettings?.unlockedDealsMinOrder !== null && storeSettings?.unlockedDealsMinOrder !== undefined && storeSettings?.unlockedDealsMinOrder !== '' && Number.isFinite(Number(storeSettings?.unlockedDealsMinOrder)))
      ? Math.max(10, Number(storeSettings.unlockedDealsMinOrder))
      : 299;
    const meetsMainDealThresholdHint = subtotal >= dealsMin;
    if (serverDealsEnabled) {
      // Authoritative server threshold deals evaluated via evaluateCornerAwareCheckout
    }

    const cornerEval = evaluateCornerAwareCheckout({
      verifiedItems,
      cornersMap,
      storeSettings: {
        ...storeSettings,
        unlockedDealsEnabled: serverDealsEnabled,
        offerDiscountPercent: normalizedOfferPct,
        offerFreeDelivery: offerAllowFreeDelivery,
        unlockedDealsMinOrder: dealsMin,
        meetsMainDealThresholdHint
      },
      activePromo,
      roadDistFromAnchor: roadDist,
      customerCoords
    });

    const effectiveDiscount = cornerEval.discount;
    const finalAppliedType = cornerEval.discountType;
    const appliedPromo = cornerEval.appliedPromo;
    const appliedDeal = cornerEval.appliedDeal;
    const deliveryFee = cornerEval.deliveryFee;
    const baseDeliveryFee = cornerEval.baseDeliveryFee ?? deliveryFee;
    const extendedDistanceFee = cornerEval.extendedDistanceFee ?? 0;
    const distEval = cornerEval.distanceEval || resolveOrderDistanceAndRules({
      items: verifiedItems,
      cornersMap,
      storeSettings,
      customerCoords,
      roadDistOverride: roadDist
    });

    // Platform fee: configurable via storeSettings or environment; defaults to 0 to prevent hidden charges
    const rawPlatformFee = typeof storeSettings?.platformFee === 'number'
      ? storeSettings.platformFee
      : ((env && env.PLATFORM_FEE !== undefined) ? Number(env.PLATFORM_FEE) : 0);
    const platformFee = Number.isFinite(rawPlatformFee) ? Math.max(0, Math.round(rawPlatformFee)) : 0;
    const total = Math.max(0, subtotal - effectiveDiscount + deliveryFee + platformFee);

    const catalogDishesForPrep = Array.from(new Set(catalogMap.values()));
    const itemsForPrep = (hasAuthoritativeCatalog || !allowTestOverrides) ? verifiedItems : items;
    const bagPrep = computeBagPrepTimeRange(itemsForPrep, catalogDishesForPrep, cornersMap, storeSettings);
    const prepMinMins = bagPrep.minMins;
    const prepMaxMins = bagPrep.maxMins;
    const etaRoadDist = distEval.distanceKm ?? roadDist;
    const cachedRouteForEta = (distEval.orderScope !== 'outside_only' && customerCoords && (!isTestEnv || body?.__testLiveRoadRouting === true))
      ? getCachedRoadRoute(12.7208891, 77.2805103, customerCoords.lat, customerCoords.lng)
      : null;
    const estRideMin = (cachedRouteForEta && Number.isFinite(Number(cachedRouteForEta.durationMins)) && Number(cachedRouteForEta.durationMins) > 0)
      ? Math.max(3, Math.round(Number(cachedRouteForEta.durationMins)))
      : ((etaRoadDist !== null && Number.isFinite(etaRoadDist))
          ? (etaRoadDist <= 1.2 ? 4 : Math.max(3, Math.round(etaRoadDist * 2.8)))
          : 5);
    const estRideMax = (etaRoadDist !== null && Number.isFinite(etaRoadDist)) ? estRideMin : 8;
    const etaTotalMin = prepMinMins + estRideMin;
    const etaTotalMax = Math.max(etaTotalMin, prepMaxMins + estRideMax);
    const authoritativeEta = etaTotalMin === etaTotalMax ? `${etaTotalMin} Minutes` : `${etaTotalMin} - ${etaTotalMax} Minutes`;

    const supabaseUrlCod = (env && (env.VITE_SUPABASE_URL || env.SUPABASE_URL)) ||
      (typeof process !== 'undefined' && process.env && (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL)) ||
      FALLBACK_SUPABASE_URL;
    const serviceKeyCod = (env && env.SUPABASE_SERVICE_ROLE_KEY) ||
      (typeof process !== 'undefined' && process.env && process.env.SUPABASE_SERVICE_ROLE_KEY) || '';
    const codBlockStatus = await checkCustomerCodBlockedRest({
      supabaseUrl: supabaseUrlCod,
      serviceKey: serviceKeyCod,
      phone: phoneDigits,
      userId: body?.userId || body?.user_id || '',
      isTestEnv
    });

    const codDisabledGlobal = Boolean(storeSettings?.codEnabled === false);
    const codDisabledByDistance = Boolean(distEval.codDisabledByDistance);
    const codMaxDistanceKm = distEval.codDistanceLimitEnabled ? distEval.codMaxDistanceKm : null;
    const codDistanceKm = distEval.distanceKm ?? null;
    const codDistanceOriginType = distEval.distanceOriginType || 'kitchen';
    const codDistanceOriginName = distEval.distanceOriginName || 'Savera Main Kitchen';
    const codDistanceReason = codDisabledByDistance
      ? `Cash on Delivery is available only within ${codMaxDistanceKm} km${codDistanceOriginType === 'corner' ? ` of ${codDistanceOriginName}` : ''}. Your location is ${codDistanceKm} km away.`
      : null;

    const checkoutPayload = {
      subtotal,
      discount: effectiveDiscount,
      discountType: finalAppliedType,
      appliedPromo: (finalAppliedType === 'promo' || finalAppliedType === 'combined_deals_promo') ? appliedPromo : null,
      appliedDeal: (finalAppliedType === 'unlocked_deal' || finalAppliedType === 'combined_deals_promo') ? appliedDeal : null,
      deliveryFee,
      baseDeliveryFee,
      extendedDistanceFee,
      distanceKm: codDistanceKm,
      distanceOriginType: codDistanceOriginType,
      distanceOriginName: codDistanceOriginName,
      platformFee,
      total,
      numericTotal: total,
      eta: authoritativeEta,
      kitchenPrepMinMins: prepMinMins,
      kitchenPrepMaxMins: prepMaxMins,
      prepSource: bagPrep.source,
      items: verifiedItems,
      itemCount: verifiedItems.length,
      routing: cornerEval.routing,
      orderScope: cornerEval.routing.orderScope,
      cornerStatuses: cornerEval.routing.cornerStatuses,
      pickupLocationType: cornerEval.routing.pickupLocationType,
      pickupCornerId: cornerEval.routing.pickupCornerId,
      cornerAccounting: cornerEval.cornerAccounting,
      userPhone: phoneDigits ? String(phoneDigits).slice(-10) : null,
      codEnabled: !codDisabledGlobal,
      codDisabledGlobal,
      codBlocked: Boolean(codBlockStatus.blocked),
      codBlockedReason: codBlockStatus.entry?.reason || null,
      codDisabledByDistance,
      codMaxDistanceKm,
      codDistanceReason,
      verifiedAt: Date.now(),
      timestamp: Date.now()
    };

    const checkoutToken = signPayload(checkoutPayload, env);

    // Record order velocity for IP and Phone (skipped for local unit test runs)
    if (!isTestLocalhost) {
      recordOrderVelocity('ip:' + (clientIp || 'unknown'));
      if (phoneDigits) recordOrderVelocity('phone:' + phoneDigits);
    }

    return jsonResponse({
      success: true,
      verified: true,
      subtotal,
      discount: effectiveDiscount,
      discountType: finalAppliedType,
      appliedPromo: (finalAppliedType === 'promo' || finalAppliedType === 'combined_deals_promo') ? appliedPromo : null,
      appliedDeal: (finalAppliedType === 'unlocked_deal' || finalAppliedType === 'combined_deals_promo') ? appliedDeal : null,
      routing: cornerEval.routing,
      orderScope: cornerEval.routing.orderScope,
      cornerStatuses: cornerEval.routing.cornerStatuses,
      pickupLocationType: cornerEval.routing.pickupLocationType,
      pickupCornerId: cornerEval.routing.pickupCornerId,
      cornerAccounting: cornerEval.cornerAccounting,
      deliveryFee,
      baseDeliveryFee,
      extendedDistanceFee,
      distanceKm: codDistanceKm,
      distanceOriginType: codDistanceOriginType,
      distanceOriginName: codDistanceOriginName,
      platformFee,
      total,
      numericTotal: total,
      eta: authoritativeEta,
      kitchenPrepMinMins: prepMinMins,
      kitchenPrepMaxMins: prepMaxMins,
      prepSource: bagPrep.source,
      codEnabled: !codDisabledGlobal,
      codDisabledGlobal,
      codBlocked: Boolean(codBlockStatus.blocked),
      codBlockedReason: codBlockStatus.entry?.reason || null,
      codDisabledByDistance,
      codMaxDistanceKm,
      codDistanceReason,
      items: verifiedItems,
      signature: checkoutToken,
      checkoutToken,
      pushEnabled: isWebPushConfigured(env)
    }, 200, Object.fromEntries(corsHeaders.entries()));
  } catch (err) {
    return jsonResponse({ error: 'Server error processing checkout verification: ' + err.message }, 500, Object.fromEntries(corsHeaders.entries()));
  }
}
