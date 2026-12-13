/**
 * Serverless Checkout Verification & Price Tamper Defense
 * POST /api/checkout
 * Validates order item prices, enforces store Minimum Order Value (MOV),
 * clamps quantities, and issues an HMAC signature for authoritative orders.
 */
import { signPayload } from './_auth.js';
import { verifyTurnstileToken, getClientIp, checkOrderVelocity, recordOrderVelocity } from './_turnstile.js';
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

async function fetchAuthoritativeSettings() {
  const now = Date.now();
  if (authoritativeSettingsCache && (now - authoritativeSettingsCachedAt < 5000)) {
    return authoritativeSettingsCache;
  }
  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || FALLBACK_SUPABASE_URL;
  const apiKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY || FALLBACK_SUPABASE_ANON_KEY;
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

async function fetchAuthoritativeCorners() {
  const now = Date.now();
  if (authoritativeCornersCache && (now - authoritativeCornersCachedAt < 5000)) {
    return authoritativeCornersCache;
  }
  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || FALLBACK_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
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

async function fetchAuthoritativeCornerPricing() {
  const now = Date.now();
  if (authoritativeCornerPricingCache && (now - authoritativeCornerPricingCachedAt < 5000)) {
    return authoritativeCornerPricingCache;
  }
  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || FALLBACK_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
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

async function fetchAuthoritativeDishes() {
  const now = Date.now();
  if (authoritativeDishesCache && (now - authoritativeDishesCachedAt < 5000)) {
    return authoritativeDishesCache;
  }
  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || FALLBACK_SUPABASE_URL;
  const apiKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY || FALLBACK_SUPABASE_ANON_KEY;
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
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }
  }

  const { items, promoCode, appliedPromo, storeSettings, catalogDishes, turnstileToken, userPhone, clientOrderThresholdDeal, lat, lng } = body || {};

  // Cloudflare Turnstile & Velocity-Based Bot Defense (Adaptive Rate Limiting)
  const clientToken = turnstileToken || req.headers?.['cf-turnstile-response'] || body?.['cf-turnstile-response'];
  const clientIp = getClientIp(req);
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
    const botCheck = await verifyTurnstileToken(clientToken, clientIp);
    if (!botCheck.success) {
      return res.status(403).json({
        error: botCheck.error || 'Bot verification failed. Automated traffic blocked.',
        botBlocked: true
      });
    }
  } else if (isRapidOrderBurst) {
    return res.status(403).json({
      error: 'Rapid orders detected (2+ orders in under a minute). Please complete the Cloudflare security verification challenge.',
      challengeRequired: true,
      botBlocked: true
    });
  }

  // 10-digit Indian Mobile Validation
  if (phoneDigits && !/^[6-9]\d{9}$/.test(phoneDigits)) {
    return res.status(400).json({ error: 'A valid 10-digit Indian mobile number (starting with 6-9) is required' });
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Order must contain at least one item' });
  }

  if (items.length > 50) {
    return res.status(400).json({ error: 'Exceeded maximum order item limit (50)' });
  }

  const isProd = (typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'production' || process.env.ENVIRONMENT === 'production'));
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
  const [dishesRes, serverSettings, serverCorners, serverCornerPricing] = await Promise.all([
    fetchAuthoritativeDishes().catch(() => null),
    fetchAuthoritativeSettings().catch(() => null),
    fetchAuthoritativeCorners().catch(() => null),
    fetchAuthoritativeCornerPricing().catch(() => null)
  ]);
  const serverDishes = dishesRes;
  const settings = (serverSettings && typeof serverSettings === 'object' && Object.keys(serverSettings).length > 0)
    ? { ...DEFAULT_SETTINGS_FALLBACK, ...(allowTestOverrides ? (storeSettings && typeof storeSettings === 'object' ? storeSettings : {}) : {}), ...serverSettings }
    : (allowTestOverrides
        ? { ...DEFAULT_SETTINGS_FALLBACK, ...(storeSettings && typeof storeSettings === 'object' ? storeSettings : {}) }
        : { ...DEFAULT_SETTINGS_FALLBACK });
  if (!allowTestOverrides && (!serverSettings || Object.keys(serverSettings).length === 0)) {
    // In production and non-test environments, never trust unverified client-supplied settings if server settings are unavailable
    for (const key of Object.keys(settings)) {
      if (!(key in DEFAULT_SETTINGS_FALLBACK)) {
        delete settings[key];
      }
    }
    Object.assign(settings, DEFAULT_SETTINGS_FALLBACK);
  }

  const cornersMap = new Map();
  const cornerSource = Array.isArray(serverCorners) && serverCorners.length > 0
    ? serverCorners
    : (allowTestOverrides && Array.isArray(body?.simulateCorners) ? body.simulateCorners : []);
  const prepHydratedCorners = applyCornerPrepTimesMap(cornerSource, settings?.cornerPrepTimes);
  for (const rawCorner of applyCornerDistanceConfigsMap(prepHydratedCorners, settings?.cornerDistanceConfigs)) {
    const normalized = normalizeCornerRecord(rawCorner);
    if (normalized) cornersMap.set(normalized.id, normalized);
  }

  const cornerPricingMap = new Map();
  const pricingSource = Array.isArray(serverCornerPricing) && serverCornerPricing.length > 0
    ? serverCornerPricing
    : (allowTestOverrides && Array.isArray(body?.simulateCornerPricing) ? body.simulateCornerPricing : []);
  for (const row of pricingSource) {
    if (row && (row.dish_id || row.dishId)) {
      cornerPricingMap.set(String(row.dish_id || row.dishId), row);
    }
  }

  const catalogMap = new Map();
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

  const hasAuthoritativeCatalog = Array.isArray(serverDishes) && serverDishes.length > 0;
  if (hasAuthoritativeCatalog) {
    // Authoritative database catalogue: strictly only load server-side dishes.
    // Client-supplied catalogDishes MUST NEVER be merged into the authoritative catalogue.
    serverDishes.forEach(registerCatalogDish);
  } else if (allowTestOverrides && Array.isArray(catalogDishes)) {
    // In local automated test environments only, fallback to test fixture catalog if server catalog is offline
    catalogDishes.forEach(registerCatalogDish);
  }

  let computedSubtotal = 0;
  const verifiedItems = [];
  const dishQtyMap = new Map();

  for (const item of items) {
    if (!item || typeof item !== 'object') {
      return res.status(400).json({ error: 'Malformed order item structure' });
    }

    const itemId = String(item.id || '');
    const aliasHit = mergedAliasMap.get(itemId) || mergedAliasMap.get(String(item.name || '').toLowerCase()) || null;
    const dish = catalogMap.get(itemId) || catalogMap.get(String(item.name || '').toLowerCase()) || aliasHit?.dish || null;

    if (catalogMap.size > 0 && !dish) {
      return res.status(400).json({ error: `Item '${item.name || 'dish'}' is not recognized in the active menu catalog` });
    }

    if (dish && !resolveEffectiveDishInStock(dish, settings)) {
      return res.status(400).json({ error: `Item '${dish.name || item.name || 'Dish'}' will be back soon` });
    }
    if (dish && !isDishAvailableNow(dish, new Date(), settings)) {
      return res.status(400).json({ error: `Item '${dish.name || item.name || 'Dish'}' is not currently being served (outside serving hours)` });
    }
    const requestedPortionRaw = item.portion ?? item.portionKey ?? item.variant ?? aliasHit?.forcedPortion ?? '';
    const portionSel = dish ? resolveDishPortion(dish, requestedPortionRaw, item.name || '') : null;
    if (portionSel?.invalid) {
      return res.status(400).json({ error: `Invalid portion '${requestedPortionRaw}' selected for '${dish.name || item.name || 'Dish'}'` });
    }
    if (portionSel?.portion && portionSel.portion.inStock === false) {
      return res.status(400).json({ error: `Item '${dish.name || item.name || 'Dish'} (${portionSel.portion.label})' will be back soon` });
    }

    const rawCornerId = dish?.corner_id ?? dish?.cornerId ?? (allowTestOverrides ? item.cornerId : null);
    const cornerId = rawCornerId && String(rawCornerId).trim() ? String(rawCornerId).trim().toLowerCase() : null;
    if (!allowTestOverrides && cornerId && serverCorners === null) {
      return res.status(503).json({ error: 'Kitchen availability cannot be verified. Please retry in a moment.' });
    }
    const cornerMeta = cornerId ? cornersMap.get(cornerId) : null;
    if (cornerMeta && (!cornerMeta.isEnabledByKitchen || !cornerMeta.isOpenByCorner)) {
      return res.status(400).json({
        error: 'Corner Closed',
        message: `${cornerMeta.name} is currently closed and not accepting orders.`,
        cornerClosed: true,
        cornerId: cornerMeta.id
      });
    }

    let unitPrice = portionSel?.portion
      ? Math.max(0, Number(portionSel.portion.price) || 0)
      : (dish ? Math.max(0, Number(dish.price) || 0) : null);
    if (unitPrice === null) {
      if (!allowTestOverrides) {
        return res.status(503).json({ error: `Item '${item.name || 'dish'}' price cannot be verified. Please retry in a moment.` });
      }
      unitPrice = Math.max(0, Number(item.price) || 0);
    }

    let cornerPrice = null;
    let ownerMarkup = 0;
    if (cornerMeta && cornerMeta.cornerType === 'outside') {
      const pricingRow = cornerPricingMap.get(String(dish?.id || itemId || ''));
      if (portionSel?.portion && portionSel.portion.cornerPrice !== undefined) {
        cornerPrice = Math.max(0, Number(portionSel.portion.cornerPrice) || 0);
        ownerMarkup = Math.max(0, Number(portionSel.portion.ownerMarkup ?? 0) || 0);
        unitPrice = Math.max(1, cornerPrice + ownerMarkup);
      } else if (pricingRow && !portionSel?.portion) {
        cornerPrice = Math.max(0, Number(pricingRow.corner_price ?? pricingRow.cornerPrice ?? 0));
        ownerMarkup = Math.max(0, Number(pricingRow.owner_markup ?? pricingRow.ownerMarkup ?? 0));
        unitPrice = Math.max(1, cornerPrice + ownerMarkup);
      } else if (dish?.corner_price !== undefined || dish?.cornerPrice !== undefined || (allowTestOverrides && item.cornerPrice !== undefined)) {
        cornerPrice = Math.max(0, Number(dish?.corner_price ?? dish?.cornerPrice ?? item.cornerPrice ?? unitPrice));
        ownerMarkup = Math.max(0, Number(dish?.owner_markup ?? dish?.ownerMarkup ?? item.ownerMarkup ?? 0));
        unitPrice = Math.max(1, cornerPrice + ownerMarkup);
      } else {
        cornerPrice = unitPrice;
        ownerMarkup = 0;
      }
    }

    if (unitPrice < 1) {
      return res.status(400).json({ error: `Item '${item.name || 'Unknown'}' has an invalid price (must be at least ₹1)` });
    }

    const rawQty = item.qty ?? item.quantity ?? 1;
    const quantity = Number(rawQty);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      return res.status(400).json({ error: `Invalid quantity for '${item.name || 'Item'}'. Must be an integer between 1 and 50.` });
    }

    // Aggregate quantity cap per dish
    const aggregateKey = String(dish?.id || itemId || item.name || 'dish').toLowerCase();
    const curQty = (dishQtyMap.get(aggregateKey) || 0) + quantity;
    if (curQty > 50) {
      return res.status(400).json({ error: `Maximum quantity per item is 50 (exceeded for '${item.name || 'Item'}')` });
    }
    dishQtyMap.set(aggregateKey, curQty);

    computedSubtotal += unitPrice * quantity;
    const itemTotal = unitPrice * quantity;
    const safeSpice = (typeof item.spice === 'string' && item.spice.trim()) ? item.spice.trim().slice(0, 40) : undefined;
    const safeSauce = (typeof item.sauce === 'string' && item.sauce.trim()) ? item.sauce.trim().slice(0, 40) : undefined;
    let rawComboSource = dish?.combo_items ?? dish?.comboItems;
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
      : String(dish?.name || item.name || 'Special Dish');
    verifiedItems.push({
      id: dish?.id || item.id,
      name: verifiedItemName.slice(0, 100),
      quantity: quantity,
      price: unitPrice,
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
    return res.status(400).json({
      error: 'Under Maintenance',
      message: maintenanceState.message,
      storeClosed: true,
      maintenanceMode: true,
      maintenanceUntil: maintenanceState.untilIso
    });
  }

  // Authoritative Kitchen Availability Verification
  if (!allowTestOverrides) {
    if (settings.storeOpen === false) {
      const reason = settings.storeClosedReason || 'The restaurant is currently closed for orders.';
      return res.status(400).json({
        error: 'Store Closed',
        message: reason,
        storeClosed: true
      });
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

    const openStr = (settings.openTime || '11:00 AM').trim();
    const closeStr = (settings.closeTime || '11:00 PM').trim();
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
      return res.status(400).json({
        error: 'Store Closed',
        message: `The kitchen is currently closed for orders. Operating hours are ${openStr} to ${closeStr}.`,
        storeClosed: true,
        scheduledClosed: true,
        openTime: openStr,
        closeTime: closeStr
      });
    }

    const hasMainOrPersonalItems = verifiedItems.some(it => (it.cornerType || null) !== 'outside');
    const pauseUntil = Number(settings.pauseUntil || 0);
    if (hasMainOrPersonalItems && settings.isRushPaused && pauseUntil > Date.now()) {
      const remainingMins = Math.max(1, Math.ceil((pauseUntil - Date.now()) / 60000));
      const reason = settings.pauseReason || `Orders temporarily paused due to high kitchen rush. Please try again in ${remainingMins} minute${remainingMins > 1 ? 's' : ''}.`;
      return res.status(400).json({
        error: 'Kitchen Rush Pause',
        message: reason,
        rushPaused: true,
        remainingMinutes: remainingMins
      });
    }
  }



  const activePromo = appliedPromo || promoCode || null;

  // Geofence Delivery Availability Validation
  let roadDist = null;
  let customerCoords = null;
  if (lat !== undefined || lng !== undefined || body?.lat !== undefined || body?.lng !== undefined) {
    const rawLat = Number(lat ?? body?.lat);
    const rawLng = Number(lng ?? body?.lng);

    if (!Number.isFinite(rawLat) || !Number.isFinite(rawLng) || (rawLat === 0 && rawLng === 0)) {
      return res.status(400).json({ error: 'Delivery pin coordinates are required to verify delivery distance' });
    }

    customerCoords = { lat: rawLat, lng: rawLng };
    const useLiveRouting = Boolean(!isTestEnv || body?.__testLiveRoadRouting === true);
    const preDistEval = useLiveRouting
      ? await resolveOrderDistanceAndRulesAsync({
          items: verifiedItems,
          cornersMap,
          storeSettings: settings,
          customerCoords,
          forceNetwork: Boolean(body?.__testLiveRoadRouting === true)
        })
      : resolveOrderDistanceAndRules({
          items: verifiedItems,
          cornersMap,
          storeSettings: settings,
          customerCoords
        });

    if (preDistEval.orderScope === 'outside_only') {
      roadDist = preDistEval.distanceKm;
      if (!preDistEval.deliverable) {
        const originLabel = preDistEval.failingCornerName || preDistEval.distanceOriginName || 'Corner';
        return res.status(400).json({
          error: `Address is outside ${originLabel}'s delivery area (${preDistEval.distanceKm} km exceeds our ${preDistEval.maxRadiusKm} km limit)`
        });
      }
    } else {
      const maxRadiusKm = Number(settings.deliveryRadiusKm || settings.deliveryRadius || 7);
      roadDist = preDistEval.distanceKm ?? computeRoadDistanceKm(12.7208891, 77.2805103, rawLat, rawLng);
      if (roadDist > maxRadiusKm) {
        return res.status(400).json({
          error: `Address is outside our delivery area (${roadDist} km exceeds our ${maxRadiusKm} km limit)`
        });
      }
    }
  } else if (!allowTestOverrides) {
    return res.status(400).json({ error: 'Delivery pin coordinates are required to verify delivery distance' });
  }

  // Minimum Order Value (MOV) validation
  const minOrderValue = Number(settings.minOrderValue) || 0;
  if (minOrderValue > 0 && computedSubtotal < minOrderValue) {
    return res.status(400).json({
      error: `Minimum order amount is ₹${minOrderValue}. Current order subtotal: ₹${computedSubtotal}.`
    });
  }

  // Clamping and free-delivery flag guards evaluated before delegating to shared corner-aware engine
  const rawPct = Number(settings.offerDiscountPercent || settings.offerDiscountAmount);
  const normalizedOfferPct = Number.isFinite(rawPct) ? Math.min(50, Math.max(1, rawPct)) : 20;
  const offerAllowFreeDelivery = settings.offerFreeDelivery !== false;
  const serverDealsEnabled = Boolean(settings.unlockedDealsEnabled !== false);
  const dealsMin = (settings.unlockedDealsMinOrder !== null && settings.unlockedDealsMinOrder !== undefined && settings.unlockedDealsMinOrder !== '' && Number.isFinite(Number(settings.unlockedDealsMinOrder)))
    ? Math.max(10, Number(settings.unlockedDealsMinOrder))
    : 299;
  if (serverDealsEnabled) {
    // Authoritative server threshold deals evaluated via evaluateCornerAwareCheckout (never clientOrderThresholdDeal)
  }

  const cornerEval = evaluateCornerAwareCheckout({
    verifiedItems,
    cornersMap,
    storeSettings: {
      ...settings,
      unlockedDealsEnabled: serverDealsEnabled,
      unlockedDealsMinOrder: dealsMin,
      offerDiscountPercent: normalizedOfferPct,
      offerFreeDelivery: offerAllowFreeDelivery
    },
    activePromo,
    roadDistFromAnchor: roadDist,
    customerCoords
  });

  const deliveryFee = cornerEval.deliveryFee;
  const baseDeliveryFee = cornerEval.baseDeliveryFee ?? deliveryFee;
  const extendedDistanceFee = cornerEval.extendedDistanceFee ?? 0;
  const distEval = cornerEval.distanceEval || resolveOrderDistanceAndRules({
    items: verifiedItems,
    cornersMap,
    storeSettings: settings,
    customerCoords,
    roadDistOverride: roadDist
  });
  const effectiveDiscount = cornerEval.discount;
  const finalAppliedType = cornerEval.discountType;
  const activeAppliedPromo = cornerEval.appliedPromo;
  const appliedDeal = cornerEval.appliedDeal;

  // Platform fee: configurable via storeSettings or environment; defaults to 0 to prevent hidden charges
  const rawPlatformFee = typeof settings.platformFee === 'number'
    ? settings.platformFee
    : ((process.env.PLATFORM_FEE !== undefined) ? Number(process.env.PLATFORM_FEE) : 0);
  const platformFee = Number.isFinite(rawPlatformFee) ? Math.max(0, Math.round(rawPlatformFee)) : 0;

  const calculatedTotal = Math.max(0, computedSubtotal - effectiveDiscount + deliveryFee + platformFee);

  const catalogDishesForPrep = Array.from(new Set(catalogMap.values()));
  const itemsForPrep = (hasAuthoritativeCatalog || !allowTestOverrides) ? verifiedItems : items;
  const bagPrep = computeBagPrepTimeRange(itemsForPrep, catalogDishesForPrep, cornersMap, settings);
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

  const supabaseUrlCod = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || FALLBACK_SUPABASE_URL;
  const serviceKeyCod = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const codBlockStatus = await checkCustomerCodBlockedRest({
    supabaseUrl: supabaseUrlCod,
    serviceKey: serviceKeyCod,
    phone: phoneDigits,
    userId: body?.userId || body?.user_id || '',
    isTestEnv
  });

  const codDisabledGlobal = Boolean(settings?.codEnabled === false);
  const codDisabledByDistance = Boolean(distEval.codDisabledByDistance);
  const codMaxDistanceKm = distEval.codDistanceLimitEnabled ? distEval.codMaxDistanceKm : null;
  const codDistanceKm = distEval.distanceKm ?? null;
  const codDistanceOriginType = distEval.distanceOriginType || 'kitchen';
  const codDistanceOriginName = distEval.distanceOriginName || 'Savera Main Kitchen';
  const codDistanceReason = codDisabledByDistance
    ? `Cash on Delivery is available only within ${codMaxDistanceKm} km${codDistanceOriginType === 'corner' ? ` of ${codDistanceOriginName}` : ''}. Your location is ${codDistanceKm} km away.`
    : null;

  // Generate tamper-proof HMAC verification token
  const checkoutPayload = {
    subtotal: computedSubtotal,
    deliveryFee,
    baseDeliveryFee,
    extendedDistanceFee,
    distanceKm: codDistanceKm,
    distanceOriginType: codDistanceOriginType,
    distanceOriginName: codDistanceOriginName,
    platformFee,
    discount: effectiveDiscount,
    discountType: finalAppliedType,
    appliedPromo: (finalAppliedType === 'promo' || finalAppliedType === 'combined_deals_promo') ? activeAppliedPromo : null,
    appliedDeal: (finalAppliedType === 'unlocked_deal' || finalAppliedType === 'combined_deals_promo') ? appliedDeal : null,
    total: calculatedTotal,
    numericTotal: calculatedTotal,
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
  const checkoutToken = signPayload(checkoutPayload);

  // Record order velocity for IP and Phone (skipped for local unit test runs)
  if (!isTestLocalhost) {
    recordOrderVelocity('ip:' + (clientIp || 'unknown'));
    if (phoneDigits) recordOrderVelocity('phone:' + phoneDigits);
  }

  return res.status(200).json({
    success: true,
    verified: true,
    subtotal: computedSubtotal,
    deliveryFee,
    baseDeliveryFee,
    extendedDistanceFee,
    distanceKm: codDistanceKm,
    distanceOriginType: codDistanceOriginType,
    distanceOriginName: codDistanceOriginName,
    platformFee,
    discount: effectiveDiscount,
    discountType: finalAppliedType,
    appliedPromo: (finalAppliedType === 'promo' || finalAppliedType === 'combined_deals_promo') ? activeAppliedPromo : null,
    appliedDeal: (finalAppliedType === 'unlocked_deal' || finalAppliedType === 'combined_deals_promo') ? appliedDeal : null,
    routing: cornerEval.routing,
    orderScope: cornerEval.routing.orderScope,
    cornerStatuses: cornerEval.routing.cornerStatuses,
    pickupLocationType: cornerEval.routing.pickupLocationType,
    pickupCornerId: cornerEval.routing.pickupCornerId,
    cornerAccounting: cornerEval.cornerAccounting,
    total: calculatedTotal,
    numericTotal: calculatedTotal,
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
    signature: checkoutToken,
    checkoutToken,
    pushEnabled: isWebPushConfigured(req?.__testEnv || process.env),
    items: verifiedItems
  });
}
