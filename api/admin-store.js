/**
 * Local Dev / Node Serverless API: Admin Menu & Store Settings Endpoint
 * POST /api/admin-store
 */
import {
  verifyAdminToken,
  generateCornerPinSalt,
  hashCornerPin,
  verifyCornerPinHash,
  getPinRole,
  signData,
  safeEqual
} from './_auth.js';
import {
  invalidateKitchenPollCache,
  invalidateOrderActionMemoryCache,
  invalidateKitchenStoreSettingsCache,
  invalidateRiderDutyCache,
  bumpCornerStateVersion
} from './order-action.js';
import { invalidateCheckoutSettingsCache, invalidateCheckoutMenuCaches } from './checkout.js';
import {
  toStorefrontCorner,
  toCornerPartnerProfile,
  normalizeCornerRecord,
  sanitizeCornerInput,
  sanitizeStoreRulesForCorner,
  buildCornerPortalDishes,
  buildCornerPartnerLedger,
  computeCornerUnsettledAndLedger,
  getOperationalDayKey,
  resolveEffectiveDishInStock,
  buildCornerStockTogglePatch,
  applyCornerPrepTimesMap,
  applyCornerDistanceConfigsMap,
  parseOptionalPrepMins
} from './_corners.js';
import { listCodBlocks, blockCustomerCod, unblockCustomerCod } from './_codBlock.js';
import {
  normalizePortionVariants,
  detectHalfFullDishPairs,
  buildMergedHalfFullDish,
  restoreLegacyHalfFullPair
} from './_portions.js';
import { normalizeDetailOptions } from './_dishDetails.js';

const PUBLIC_CORNERS_CACHE_TTL_MS = 60000;
let publicCornersCache = null;
let publicCornersMainImageCache = '/savera-logo.png';
let publicCornersCachedAt = 0;

export function invalidatePublicCornersCache() {
  publicCornersCache = null;
  publicCornersMainImageCache = '/savera-logo.png';
  publicCornersCachedAt = 0;
  invalidateCheckoutMenuCaches();
  bumpCornerStateVersion(null, null, null).catch(() => {});
}

const PUBLIC_MENU_CACHE_TTL_MS = 120000;
let publicMenuCache = null;
let publicMenuCachedAt = 0;

export function invalidatePublicMenuCache() {
  publicMenuCache = null;
  publicMenuCachedAt = 0;
  invalidateCheckoutMenuCaches();
  bumpCornerStateVersion(null, null, null).catch(() => {});
}

function applyCornerCutsToPortionVariants(existingVariants, rawCuts) {
  if (!rawCuts || typeof rawCuts !== 'object') return null;
  const halfCut = rawCuts.half && typeof rawCuts.half === 'object' ? rawCuts.half : null;
  const fullCut = rawCuts.full && typeof rawCuts.full === 'object' ? rawCuts.full : null;
  if (!halfCut && !fullCut) return null;

  const baseVariants = normalizePortionVariants(existingVariants);
  if (!baseVariants && !(halfCut && fullCut)) return null;
  const existingHalf = baseVariants?.portions?.find(p => p.key === 'half') || null;
  const existingFull = baseVariants?.portions?.find(p => p.key === 'full') || null;

  const buildPortionEntry = (key, cut, existingEntry) => {
    const label = key === 'half' ? 'Half' : 'Full';
    const baseCp = cut
      ? Math.max(0, Math.round(Number(cut.cornerPrice ?? cut.corner_price ?? existingEntry?.cornerPrice ?? existingEntry?.price ?? 0) || 0))
      : Math.max(0, Math.round(Number(existingEntry?.cornerPrice ?? existingEntry?.price ?? 0) || 0));
    const baseOm = cut
      ? Math.max(0, Math.round(Number(cut.ownerMarkup ?? cut.owner_markup ?? existingEntry?.ownerMarkup ?? 0) || 0))
      : Math.max(0, Math.round(Number(existingEntry?.ownerMarkup ?? 0) || 0));
    return {
      ...(existingEntry || {}),
      key,
      label,
      price: Math.max(1, baseCp + baseOm),
      cornerPrice: baseCp,
      ownerMarkup: baseOm,
      inStock: existingEntry ? existingEntry.inStock !== false : true
    };
  };

  return normalizePortionVariants({
    enabled: true,
    defaultPortion: baseVariants?.defaultPortion || 'full',
    portions: [
      buildPortionEntry('half', halfCut, existingHalf),
      buildPortionEntry('full', fullCut, existingFull)
    ],
    ...(baseVariants?.legacyPairBackup ? { legacyPairBackup: baseVariants.legacyPairBackup } : {})
  });
}

export async function purgePublicMenuEdgeCache() {
  invalidatePublicMenuCache();
}

function isAdminStoreTestEnv() {
  return Boolean(typeof process !== 'undefined' && process.env && (
    process.env.NODE_ENV === 'test' ||
    process.env.npm_lifecycle_event === 'test' ||
    (Array.isArray(process.argv) && process.argv.some(a => a.includes('test')))
  ));
}

const RIDERS_CACHE_TTL_MS = 30000;
let ridersListCache = null;
let ridersListCachedAt = 0;

export function invalidateRidersListCache() {
  ridersListCache = null;
  ridersListCachedAt = 0;
}

export async function purgeRidersListEdgeCache() {
  invalidateRidersListCache();
}

const CORNER_DELIVERED_ORDERS_CACHE_TTL_MS = 90000;
let cornerDeliveredOrdersCache = null;
let cornerDeliveredOrdersCachedAt = 0;

export function invalidateCornerDeliveredOrdersCache() {
  cornerDeliveredOrdersCache = null;
  cornerDeliveredOrdersCachedAt = 0;
}

export async function purgeCornerDeliveredOrdersEdgeCache() {
  invalidateCornerDeliveredOrdersCache();
}

async function getDeliveredOrdersForCornerLedger(sb, { bypassCache = false } = {}) {
  if (!bypassCache && !isAdminStoreTestEnv() && cornerDeliveredOrdersCache && (Date.now() - cornerDeliveredOrdersCachedAt) < CORNER_DELIVERED_ORDERS_CACHE_TTL_MS) {
    return { data: cornerDeliveredOrdersCache, error: null };
  }
  const { data, error } = await sb
    .from('orders')
    .select('id, status, items, address_details, settled_corners, created_at')
    .eq('status', 'delivered')
    .order('created_at', { ascending: false })
    .limit(1500);
  if (error) return { data: null, error };
  const rows = Array.isArray(data) ? data : [];
  if (!isAdminStoreTestEnv()) {
    cornerDeliveredOrdersCache = rows;
    cornerDeliveredOrdersCachedAt = Date.now();
  }
  return { data: rows, error: null };
}

const STORE_SETTINGS_CACHE_TTL_MS = 120000;
const STORE_SETTINGS_CACHE_HEADER = 'no-cache, no-store, must-revalidate, max-age=0';
let storeSettingsCache = null;
let storeSettingsCachedAt = 0;
let resolvedTestingPinCache = { hmac: '', pin: null, resolvedAt: 0 };

export function invalidateAdminStoreSettingsCache() {
  storeSettingsCache = null;
  storeSettingsCachedAt = 0;
  resolvedTestingPinCache = { hmac: '', pin: null, resolvedAt: 0 };
}

function computeTestingRiderHmac(pin) {
  const cleanPin = String(pin || '').trim();
  if (!cleanPin) return null;
  return signData(`rider_testing:${cleanPin}`);
}

async function resolveTestingRiderPinFromDb(sb, pinHmac, { bypassCache = false } = {}) {
  const cleanHmac = String(pinHmac || '').trim();
  if (!cleanHmac) return null;
  if (!bypassCache &&
      resolvedTestingPinCache.hmac === cleanHmac &&
      resolvedTestingPinCache.pin &&
      (Date.now() - resolvedTestingPinCache.resolvedAt) < STORE_SETTINGS_CACHE_TTL_MS) {
    return resolvedTestingPinCache.pin;
  }
  if (!sb) return null;
  const { data: riders, error } = await sb.from('riders').select('pin, status');
  if (error || !Array.isArray(riders)) return null;
  for (const r of riders) {
    if (!r || r.status === 'inactive') continue;
    const candidatePin = String(r.pin || '').trim();
    if (!candidatePin) continue;
    const candidateHmac = computeTestingRiderHmac(candidatePin);
    if (candidateHmac && safeEqual(candidateHmac, cleanHmac)) {
      if (!bypassCache) {
        resolvedTestingPinCache = { hmac: cleanHmac, pin: candidatePin, resolvedAt: Date.now() };
      }
      return candidatePin;
    }
  }
  return null;
}

async function projectSettingsForCallerRole(rawSettings, callerAuth, sb, { ownerPinOverride = undefined, bypassCache = false } = {}) {
  const out = isPlainSettingsObject(rawSettings) ? { ...rawSettings } : {};
  const rawHmac = typeof rawSettings?.riderTestingModePinHmac === 'string'
    ? rawSettings.riderTestingModePinHmac.trim()
    : '';
  const isActiveConfig = Boolean(rawSettings?.riderTestingModeEnabled && rawHmac);

  delete out.riderTestingModePinHmac;
  delete out.riderTestingModePin;
  delete out.riderTestingModeIsMe;

  const role = callerAuth?.valid ? callerAuth.payload?.role : null;
  if (role === 'owner') {
    let resolvedPin = ownerPinOverride !== undefined ? (ownerPinOverride || null) : null;
    if (resolvedPin === null && ownerPinOverride === undefined && rawHmac && sb) {
      resolvedPin = await resolveTestingRiderPinFromDb(sb, rawHmac, { bypassCache });
    }
    out.riderTestingModePin = resolvedPin;
    out.riderTestingModeEnabled = Boolean(rawSettings?.riderTestingModeEnabled && resolvedPin);
    return out;
  }
  if (role === 'rider') {
    out.riderTestingModeEnabled = isActiveConfig;
    const callerPin = String(callerAuth?.payload?.riderPin || '').trim();
    const callerHmac = callerPin ? computeTestingRiderHmac(callerPin) : null;
    out.riderTestingModeIsMe = Boolean(isActiveConfig && callerHmac && safeEqual(callerHmac, rawHmac));
    return out;
  }
  if (role === 'admin') {
    out.riderTestingModeEnabled = isActiveConfig;
    return out;
  }
  delete out.riderTestingModeEnabled;
  return out;
}

async function syncTestingModeOnRiderMutation(sb, { oldPin = null, newPin = null, newStatus = null, deleted = false } = {}) {
  const cleanOld = String(oldPin || '').trim();
  const cleanNew = newPin ? String(newPin).trim() : null;
  if (!sb || !cleanOld) return;
  const oldHmac = computeTestingRiderHmac(cleanOld);
  if (!oldHmac) return;

  const liveRead = await fetchLiveStoreSettingsForSave(sb);
  if (liveRead.error || !isPlainSettingsObject(liveRead.settings)) return;
  const existing = liveRead.settings;
  const existingHmac = typeof existing.riderTestingModePinHmac === 'string'
    ? existing.riderTestingModePinHmac.trim()
    : '';
  if (!existingHmac || !safeEqual(existingHmac, oldHmac)) return;

  const updated = { ...existing };
  if (deleted || newStatus === 'inactive') {
    updated.riderTestingModeEnabled = false;
    delete updated.riderTestingModePinHmac;
    delete updated.riderTestingModePin;
    resolvedTestingPinCache = { hmac: '', pin: null, resolvedAt: 0 };
  } else if (cleanNew && cleanNew !== cleanOld) {
    const newHmac = computeTestingRiderHmac(cleanNew);
    updated.riderTestingModePinHmac = newHmac;
    delete updated.riderTestingModePin;
    resolvedTestingPinCache = { hmac: newHmac, pin: cleanNew, resolvedAt: Date.now() };
  } else {
    return;
  }

  const now = new Date().toISOString();
  await sb.from('store_settings').upsert([
    { id: 'restaurant_config', settings: updated, updated_at: now },
    { id: 'main_settings', settings: updated, updated_at: now }
  ], { onConflict: 'id' });
  invalidateOrderActionMemoryCache({ invalidateSettings: true, preserveSyncOrders: true });
  invalidateKitchenStoreSettingsCache();
  invalidateAdminStoreSettingsCache();
}

const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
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

const ALLOWED_DISH_FIELDS = [
  'id', 'name', 'category', 'category_name', 'price', 'original_price', 'is_combo', 'sort_order',
  'badge', 'time', 'calories', 'diet', 'description', 'combo_items', 'portion_variants', 'detail_options', 'in_stock', 'stock_out_date',
  'stock_out_mode', 'corner_id',
  'image', 'available_days', 'time_restricted', 'available_from', 'available_to', 'r2_key'
];

function sanitizeDishFields(input) {
  if (!input || typeof input !== 'object') return {};
  const clean = {};
  for (const key of ALLOWED_DISH_FIELDS) {
    if (input[key] !== undefined) {
      if (key === 'combo_items') {
        if (input[key] === null) {
          clean[key] = null;
        } else if (Array.isArray(input[key])) {
          const normalized = input[key]
            .map(item => String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, 120))
            .filter(Boolean)
            .slice(0, 40);
          clean[key] = normalized.length > 0 ? normalized : null;
        }
      } else if (key === 'portion_variants') {
        clean.portion_variants = input.portion_variants === null ? null : normalizePortionVariants(input.portion_variants);
      } else if (key === 'detail_options') {
        clean.detail_options = input.detail_options === null ? null : normalizeDetailOptions(input.detail_options);
      } else if (key === 'corner_id') {
        clean.corner_id = (input.corner_id === null || String(input.corner_id).trim() === '')
          ? null
          : String(input.corner_id).trim().toLowerCase();
      } else if (key === 'stock_out_mode') {
        const rawMode = String(input.stock_out_mode || '').trim().toLowerCase();
        clean.stock_out_mode = (rawMode === 'today' || rawMode === 'manual') ? rawMode : null;
      } else {
        clean[key] = input[key];
      }
    }
  }
  if (clean.portion_variants === undefined && input.portionVariants !== undefined) {
    clean.portion_variants = input.portionVariants === null ? null : normalizePortionVariants(input.portionVariants);
  }
  if (clean.detail_options === undefined && input.detailOptions !== undefined) {
    clean.detail_options = input.detailOptions === null ? null : normalizeDetailOptions(input.detailOptions);
  }
  if (clean.corner_id === undefined && input.cornerId !== undefined) {
    clean.corner_id = (input.cornerId === null || String(input.cornerId).trim() === '')
      ? null
      : String(input.cornerId).trim().toLowerCase();
  }
  if (clean.stock_out_mode === undefined && input.stockOutMode !== undefined) {
    const rawMode = String(input.stockOutMode || '').trim().toLowerCase();
    clean.stock_out_mode = (rawMode === 'today' || rawMode === 'manual') ? rawMode : null;
  }
  return clean;
}

const ALLOWED_CATEGORY_FIELDS = [
  'id', 'name', 'emoji', 'slug', 'image', 'sort_order', 'corner_id', 'created_at'
];

function sanitizeCategoryFields(input) {
  if (!input || typeof input !== 'object') return {};
  const clean = {};
  for (const key of ALLOWED_CATEGORY_FIELDS) {
    if (input[key] !== undefined) {
      if (key === 'corner_id') {
        clean.corner_id = (input.corner_id === null || String(input.corner_id).trim() === '')
          ? null
          : String(input.corner_id).trim().toLowerCase();
      } else {
        clean[key] = input[key];
      }
    }
  }
  if (clean.corner_id === undefined && input.cornerId !== undefined) {
    clean.corner_id = (input.cornerId === null || String(input.cornerId).trim() === '')
      ? null
      : String(input.cornerId).trim().toLowerCase();
  }
  return clean;
}

function sanitizeReorderItems(rawItems) {
  const list = Array.isArray(rawItems) ? rawItems : [];
  const clean = [];
  const seen = new Set();
  for (const entry of list) {
    const id = String(entry?.id || '').trim();
    if (!id || id.length > 120 || !/^[a-zA-Z0-9_.:-]+$/.test(id) || seen.has(id)) continue;
    const rawOrder = entry?.sort_order ?? entry?.sortOrder;
    const sortOrder = (rawOrder === null || rawOrder === undefined || rawOrder === '')
      ? null
      : (Number.isFinite(Number(rawOrder)) && Number(rawOrder) >= 1 ? Math.floor(Number(rawOrder)) : null);
    seen.add(id);
    clean.push({ id, sort_order: sortOrder });
  }
  return clean;
}

async function syncCornerPrepTimeInSettings(sb, cornerId, prepMinMins, prepMaxMins) {
  const cleanCid = String(cornerId || '').trim().toLowerCase();
  if (!sb || !cleanCid) return {};
  try {
    const { data: cfgRow, error: cfgErr } = await sb.from('store_settings').select('settings').eq('id', 'restaurant_config').maybeSingle();
    if (cfgErr) return {};
    let baseSettings = cfgRow?.settings && typeof cfgRow.settings === 'object' ? { ...cfgRow.settings } : null;
    if (!baseSettings) {
      const { data: mainRow, error: mainErr } = await sb.from('store_settings').select('settings').eq('id', 'main_settings').maybeSingle();
      if (mainErr) return {};
      baseSettings = mainRow?.settings && typeof mainRow.settings === 'object' ? { ...mainRow.settings } : {};
    }
    const prevMap = (baseSettings.cornerPrepTimes && typeof baseSettings.cornerPrepTimes === 'object')
      ? { ...baseSettings.cornerPrepTimes }
      : {};
    const pMin = parseOptionalPrepMins(prepMinMins, 0, 180);
    const pMax = parseOptionalPrepMins(prepMaxMins, 0, 240);
    if (pMin === null && pMax === null) {
      if (!(cleanCid in prevMap)) return prevMap;
      delete prevMap[cleanCid];
    } else {
      const effMin = pMin !== null ? pMin : Math.min(180, pMax);
      const effMax = pMax !== null ? Math.max(effMin, pMax) : effMin;
      const existing = prevMap[cleanCid];
      if (existing && Number(existing.minMins) === effMin && Number(existing.maxMins) === effMax) {
        return prevMap;
      }
      prevMap[cleanCid] = { minMins: effMin, maxMins: effMax };
    }
    const nextSettings = { ...baseSettings, cornerPrepTimes: prevMap };
    await sb.from('store_settings').upsert({ id: 'restaurant_config', settings: nextSettings, updated_at: new Date().toISOString() });
    try {
      await sb.from('store_settings').upsert({ id: 'main_settings', settings: nextSettings, updated_at: new Date().toISOString() });
    } catch {}
    return prevMap;
  } catch {
    return {};
  }
}

async function syncCornerDistanceConfigInSettings(sb, cornerId, cleanCorner = null) {
  const cleanCid = String(cornerId || '').trim().toLowerCase();
  if (!sb || !cleanCid) return {};
  try {
    const { data: cfgRow, error: cfgErr } = await sb.from('store_settings').select('settings').eq('id', 'restaurant_config').maybeSingle();
    if (cfgErr) return {};
    let baseSettings = cfgRow?.settings && typeof cfgRow.settings === 'object' ? { ...cfgRow.settings } : null;
    if (!baseSettings) {
      const { data: mainRow, error: mainErr } = await sb.from('store_settings').select('settings').eq('id', 'main_settings').maybeSingle();
      if (mainErr) return {};
      baseSettings = mainRow?.settings && typeof mainRow.settings === 'object' ? { ...mainRow.settings } : {};
    }
    const prevMap = (baseSettings.cornerDistanceConfigs && typeof baseSettings.cornerDistanceConfigs === 'object')
      ? { ...baseSettings.cornerDistanceConfigs }
      : {};
    const customEnabled = Boolean(cleanCorner && cleanCorner.custom_delivery_rules_enabled === true && cleanCorner.corner_type !== 'personal');
    if (!customEnabled) {
      if (!(cleanCid in prevMap)) return prevMap;
      delete prevMap[cleanCid];
    } else {
      prevMap[cleanCid] = {
        customDeliveryRulesEnabled: true,
        deliveryBaseRadiusKm: cleanCorner.delivery_base_radius_km,
        deliveryMaxRadiusKm: cleanCorner.delivery_max_radius_km,
        deliveryExtraPerKmFee: cleanCorner.delivery_extra_per_km_fee,
        codDistanceLimitEnabled: Boolean(cleanCorner.cod_distance_limit_enabled),
        codMaxDistanceKm: cleanCorner.cod_max_distance_km
      };
    }
    const nextSettings = { ...baseSettings, cornerDistanceConfigs: prevMap };
    await sb.from('store_settings').upsert({ id: 'restaurant_config', settings: nextSettings, updated_at: new Date().toISOString() });
    try {
      await sb.from('store_settings').upsert({ id: 'main_settings', settings: nextSettings, updated_at: new Date().toISOString() });
    } catch {}
    return prevMap;
  } catch {
    return {};
  }
}

const DEFAULT_PAYOUT_CONFIG_GUARD = {
  activeMethod: 'tiered_standard',
  tieredStandard: { basePay: 25, baseKm: 1.0, extraKmRate: 10 },
  tieredMilestone: { basePay: 25, baseKm: 1.0, extraKmRate: 10, milestoneOrders: 10, surgeExtraKmRate: 15 },
  flatLinear: { ratePerKm: 30 },
  undeliveredCompensation: { mode: 'zero', customAmount: 20 },
  minCashfreeUpiPayout: 500,
  upiPayoutMode: 'direct_upi'
};

const DELIVERY_RULE_DEFAULTS_GUARD = {
  deliveryRadiusKm: 7,
  deliveryBaseRadiusKm: 3,
  deliveryExtraPerKmFee: 0,
  codDistanceLimitEnabled: false,
  codMaxDistanceKm: 3,
  deliveryFeeStandard: 40,
  minOrderValue: 0,
  minOrder: 0,
  freeDeliveryEnabled: true,
  freeDeliveryThreshold: 250,
  maxActiveOrdersPerCustomer: 2,
  codEnabled: true
};

const EXTRA_DEFAULT_SETTINGS_GUARD = {
  storeOpen: true,
  openTime: '11:00 AM',
  closeTime: '11:00 PM',
  statusNotice: 'Open Now: 11:00 AM – 11:00 PM • Delivery & Pickup',
  kitchenPrepMinMins: 15,
  kitchenPrepMaxMins: 20,
  offerActive: true,
  offerCode: 'SAVERA20',
  offerDiscountType: 'percent',
  offerDiscountPercent: 20,
  offerDiscountAmount: 50,
  offerMinOrder: 199,
  offerFreeDelivery: true,
  unlockedDealsEnabled: false,
  unlockedDealsMinOrder: 299,
  unlockedDealsDiscountPct: 15
};

function isPlainSettingsObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function stripUndefinedSettingsDeep(val) {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) {
    return val.filter(item => item !== undefined).map(item => stripUndefinedSettingsDeep(item));
  }
  if (isPlainSettingsObject(val)) {
    const out = {};
    for (const key of Object.keys(val)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (val[key] === undefined) continue;
      out[key] = stripUndefinedSettingsDeep(val[key]);
    }
    return out;
  }
  return val;
}

function deepMergeSettingsObjects(base, patch) {
  const out = isPlainSettingsObject(base) ? { ...base } : {};
  if (!isPlainSettingsObject(patch)) return out;
  for (const key of Object.keys(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const nextVal = patch[key];
    if (nextVal === undefined) continue;
    if (isPlainSettingsObject(nextVal) && isPlainSettingsObject(out[key])) {
      out[key] = deepMergeSettingsObjects(out[key], nextVal);
    } else {
      out[key] = nextVal;
    }
  }
  return out;
}

function isCustomizedPayoutConfig(cfg) {
  if (!isPlainSettingsObject(cfg) || Object.keys(cfg).length === 0) return false;
  if (cfg.method && cfg.method !== DEFAULT_PAYOUT_CONFIG_GUARD.activeMethod) return true;
  if (cfg.activeMethod && cfg.activeMethod !== DEFAULT_PAYOUT_CONFIG_GUARD.activeMethod) return true;
  if (cfg.minCashfreeUpiPayout !== undefined && Number(cfg.minCashfreeUpiPayout) !== DEFAULT_PAYOUT_CONFIG_GUARD.minCashfreeUpiPayout) return true;
  if (cfg.upiPayoutMode && cfg.upiPayoutMode !== DEFAULT_PAYOUT_CONFIG_GUARD.upiPayoutMode) return true;
  if (isPlainSettingsObject(cfg.tieredStandard)) {
    const ts = cfg.tieredStandard;
    const def = DEFAULT_PAYOUT_CONFIG_GUARD.tieredStandard;
    if ((ts.basePay !== undefined && Number(ts.basePay) !== def.basePay) ||
        (ts.baseKm !== undefined && Number(ts.baseKm) !== def.baseKm) ||
        (ts.extraKmRate !== undefined && Number(ts.extraKmRate) !== def.extraKmRate)) return true;
  }
  if (isPlainSettingsObject(cfg.tieredMilestone)) {
    const tm = cfg.tieredMilestone;
    const def = DEFAULT_PAYOUT_CONFIG_GUARD.tieredMilestone;
    if ((tm.basePay !== undefined && Number(tm.basePay) !== def.basePay) ||
        (tm.baseKm !== undefined && Number(tm.baseKm) !== def.baseKm) ||
        (tm.extraKmRate !== undefined && Number(tm.extraKmRate) !== def.extraKmRate) ||
        (tm.milestoneOrders !== undefined && Number(tm.milestoneOrders) !== def.milestoneOrders) ||
        (tm.surgeExtraKmRate !== undefined && Number(tm.surgeExtraKmRate) !== def.surgeExtraKmRate)) return true;
  }
  if (isPlainSettingsObject(cfg.flatLinear)) {
    if (cfg.flatLinear.ratePerKm !== undefined && Number(cfg.flatLinear.ratePerKm) !== DEFAULT_PAYOUT_CONFIG_GUARD.flatLinear.ratePerKm) return true;
  }
  if (isPlainSettingsObject(cfg.undeliveredCompensation)) {
    const uc = cfg.undeliveredCompensation;
    const def = DEFAULT_PAYOUT_CONFIG_GUARD.undeliveredCompensation;
    if ((uc.mode !== undefined && uc.mode !== def.mode) ||
        (uc.customAmount !== undefined && Number(uc.customAmount) !== def.customAmount)) return true;
  }
  return false;
}

function looksLikeDefaultPayoutConfig(cfg) {
  if (!isPlainSettingsObject(cfg)) return false;
  if (Object.keys(cfg).length === 0) return true;
  return !isCustomizedPayoutConfig(cfg);
}

function looksLikeUninitializedDefaultDeliveryRules(incoming) {
  if (!isPlainSettingsObject(incoming)) return false;
  const keys = Object.keys(DELIVERY_RULE_DEFAULTS_GUARD);
  let matched = 0;
  for (const key of keys) {
    if (incoming[key] === undefined) continue;
    const defVal = DELIVERY_RULE_DEFAULTS_GUARD[key];
    const inVal = typeof defVal === 'number'
      ? Number(incoming[key])
      : (typeof defVal === 'boolean' ? Boolean(incoming[key]) : incoming[key]);
    if (inVal !== defVal) return false;
    matched += 1;
  }
  return matched >= 4;
}

function hasCustomizedDeliveryRules(existing) {
  if (!isPlainSettingsObject(existing)) return false;
  for (const [key, defVal] of Object.entries(DELIVERY_RULE_DEFAULTS_GUARD)) {
    if (existing[key] === undefined) continue;
    const curVal = typeof defVal === 'number'
      ? Number(existing[key])
      : (typeof defVal === 'boolean' ? Boolean(existing[key]) : existing[key]);
    if (curVal !== defVal) return true;
  }
  return false;
}

function looksLikeFullDefaultSettingsBlob(incoming) {
  if (!isPlainSettingsObject(incoming)) return false;
  const allGuards = { ...DELIVERY_RULE_DEFAULTS_GUARD, ...EXTRA_DEFAULT_SETTINGS_GUARD };
  let totalMatches = 0;
  for (const [key, defVal] of Object.entries(allGuards)) {
    if (incoming[key] === undefined) continue;
    const inVal = typeof defVal === 'number'
      ? Number(incoming[key])
      : (typeof defVal === 'boolean' ? Boolean(incoming[key]) : incoming[key]);
    if (inVal === defVal) totalMatches += 1;
  }
  return totalMatches >= 10;
}

async function fetchLiveStoreSettingsForSave(sb) {
  const { data: existingRow, error: existingErr } = await sb
    .from('store_settings')
    .select('settings')
    .eq('id', 'restaurant_config')
    .maybeSingle();
  if (existingErr) {
    return { error: existingErr, settings: null };
  }
  if (isPlainSettingsObject(existingRow?.settings)) {
    return { error: null, settings: existingRow.settings };
  }
  const { data: mainRow, error: mainErr } = await sb
    .from('store_settings')
    .select('settings')
    .eq('id', 'main_settings')
    .maybeSingle();
  if (mainErr) {
    return { error: mainErr, settings: null };
  }
  return {
    error: null,
    settings: isPlainSettingsObject(mainRow?.settings) ? mainRow.settings : {}
  };
}

const CORNER_ALLOWED_ACTIONS = [
  'corner_get_portal_data',
  'corner_toggle_open',
  'corner_toggle_stock'
];

function isMissingColumnError(error) {
  if (!error) return false;
  const msg = String(error.message || '');
  return error.code === '42703' ||
    error.code === 'PGRST204' ||
    msg.includes('r2_key') ||
    msg.includes('original_price') ||
    msg.includes('is_combo') ||
    msg.includes('sort_order') ||
    msg.includes('stock_out_date') ||
    msg.includes('stock_out_mode') ||
    msg.includes('corner_id') ||
    msg.includes('combo_items') ||
    msg.includes('portion_variants') ||
    msg.includes('detail_options') ||
    msg.includes('prep_min_mins') ||
    msg.includes('prep_max_mins') ||
    msg.includes('custom_delivery_rules_enabled') ||
    msg.includes('delivery_base_radius_km') ||
    msg.includes('delivery_max_radius_km') ||
    msg.includes('delivery_extra_per_km_fee') ||
    msg.includes('cod_distance_limit_enabled') ||
    msg.includes('cod_max_distance_km');
}

function stripOptionalDishColumns(payload, error) {
  if (!payload || typeof payload !== 'object') return;
  const msg = String(error?.message || '');
  const specificMatch =
    msg.match(/column "([^"]+)" of relation "dishes" does not exist/i) ||
    msg.match(/Could not find the '([^']+)' column of 'dishes'/i);
  if (specificMatch && specificMatch[1] && specificMatch[1] in payload) {
    delete payload[specificMatch[1]];
    return;
  }
  delete payload.r2_key;
  delete payload.original_price;
  delete payload.is_combo;
  delete payload.sort_order;
  delete payload.stock_out_date;
  delete payload.stock_out_mode;
  delete payload.corner_id;
  delete payload.combo_items;
  delete payload.portion_variants;
  delete payload.detail_options;
}

function resolveCornerScopeId(body, auth, userRole) {
  const requestedCornerId = String(body?.cornerId || body?.corner_id || '').trim().toLowerCase();
  const tokenCornerId = String(auth?.payload?.cornerId || '').trim().toLowerCase();
  if (userRole === 'corner') {
    if (!tokenCornerId) {
      return { error: 'Forbidden: Corner session missing cornerId scope', status: 403 };
    }
    if (requestedCornerId && requestedCornerId !== tokenCornerId) {
      return { error: 'Forbidden: Cannot access or mutate another corner', status: 403 };
    }
    return { cornerId: tokenCornerId };
  }
  if (!requestedCornerId) {
    return { error: 'cornerId is required', status: 400 };
  }
  return { cornerId: requestedCornerId };
}

async function prepareAndSyncCornerPricing(sb, rawDish, dishPayload) {
  if (!sb || !rawDish || !dishPayload || !dishPayload.id) return null;
  const cornerId = dishPayload.corner_id !== undefined
    ? dishPayload.corner_id
    : (rawDish.corner_id ?? rawDish.cornerId ?? null);
  const cleanCid = cornerId ? String(cornerId).trim().toLowerCase() : null;

  if (cleanCid === null && (rawDish.corner_id === null || rawDish.cornerId === null)) {
    try {
      await sb.from('corner_dish_pricing').delete().eq('dish_id', dishPayload.id);
    } catch {}
    return null;
  }

  const hasExplicitTwoPrice = rawDish.corner_price !== undefined ||
    rawDish.cornerPrice !== undefined ||
    rawDish.owner_markup !== undefined ||
    rawDish.ownerMarkup !== undefined;

  if (!cleanCid && !hasExplicitTwoPrice) return null;

  let resolvedCid = cleanCid;
  let cornerType = null;
  if (resolvedCid) {
    try {
      const { data: cornerRow } = await sb.from('corners').select('id, corner_type').eq('id', resolvedCid).maybeSingle();
      if (cornerRow) cornerType = cornerRow.corner_type;
    } catch {}
  }

  let existingPricing = null;
  try {
    const { data: pRow } = await sb.from('corner_dish_pricing').select('*').eq('dish_id', dishPayload.id).maybeSingle();
    if (pRow) {
      existingPricing = pRow;
      if (!resolvedCid && pRow.corner_id) {
        resolvedCid = String(pRow.corner_id).trim().toLowerCase();
      }
    }
  } catch {}

  if (!resolvedCid || cornerType === 'personal') {
    if (cornerType === 'personal') {
      try {
        await sb.from('corner_dish_pricing').delete().eq('dish_id', dishPayload.id);
      } catch {}
    }
    return null;
  }
  if (!hasExplicitTwoPrice && !existingPricing) return null;

  const cornerPrice = (rawDish.corner_price !== undefined || rawDish.cornerPrice !== undefined)
    ? Math.max(0, Math.round(Number(rawDish.corner_price ?? rawDish.cornerPrice) || 0))
    : (existingPricing
      ? Math.max(0, Math.round(Number(existingPricing.corner_price) || 0))
      : Math.max(0, Math.round(Number(dishPayload.price ?? rawDish.price ?? 0) || 0)));
  const ownerMarkup = (rawDish.owner_markup !== undefined || rawDish.ownerMarkup !== undefined)
    ? Math.max(0, Math.round(Number(rawDish.owner_markup ?? rawDish.ownerMarkup) || 0))
    : (existingPricing ? Math.max(0, Math.round(Number(existingPricing.owner_markup) || 0)) : 0);

  if (cornerType === 'outside' || hasExplicitTwoPrice || existingPricing) {
    dishPayload.price = cornerPrice + ownerMarkup;
  }

  return {
    dish_id: dishPayload.id,
    corner_id: resolvedCid,
    corner_price: cornerPrice,
    owner_markup: ownerMarkup,
    updated_at: new Date().toISOString()
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const queryAction = req.query?.action || (req.url && req.url.includes('?') ? new URL(req.url, 'http://localhost').searchParams.get('action') : null);
  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY;

  if (req.method === 'GET') {
    if (queryAction === 'public_corners') {
      const bypassCache = (req.query?.fresh === '1') || (req.url && req.url.includes('fresh=1'));
      const cornerCacheControl = bypassCache
        ? 'no-store, no-cache, must-revalidate, max-age=0'
        : 'public, max-age=15, s-maxage=60, stale-while-revalidate=120';
      if (!bypassCache && publicCornersCache && (Date.now() - publicCornersCachedAt) < PUBLIC_CORNERS_CACHE_TTL_MS) {
        res.setHeader('Cache-Control', cornerCacheControl);
        return res.status(200).json({
          success: true,
          corners: publicCornersCache,
          mainCornerImage: publicCornersMainImageCache || '/savera-logo.png',
          cached: true
        });
      }
      if (!supabaseUrl || !serviceKey) {
        const simPrep = applyCornerPrepTimesMap(
          Array.isArray(globalThis.__TEST_CORNERS__) ? globalThis.__TEST_CORNERS__ : [],
          globalThis.__TEST_CORNER_PREP_TIMES__
        );
        const sim = applyCornerDistanceConfigsMap(
          simPrep,
          globalThis.__TEST_CORNER_DISTANCE_CONFIGS__
        ).map(toStorefrontCorner).filter(Boolean);
        res.setHeader('Cache-Control', cornerCacheControl);
        return res.status(200).json({
          success: true,
          corners: sim,
          mainCornerImage: String(globalThis.__TEST_MAIN_CORNER_IMAGE__ || '/savera-logo.png')
        });
      }
      try {
        const { createClient } = await import('@supabase/supabase-js');
        const sb = createClient(supabaseUrl, serviceKey);
        const [cornersRes, cfgRes] = await Promise.all([
          sb.from('corners')
            .select('*')
            .order('sort_order', { ascending: true })
            .order('created_at', { ascending: true }),
          sb.from('store_settings')
            .select('settings')
            .eq('id', 'restaurant_config')
            .maybeSingle()
        ]);
        const { data, error } = cornersRes;
        if (error) {
          if (error.code === '42P01' || String(error.message || '').includes('does not exist')) {
            res.setHeader('Cache-Control', cornerCacheControl);
            return res.status(200).json({ success: true, corners: [], mainCornerImage: '/savera-logo.png' });
          }
          throw error;
        }
        const safeCorners = applyCornerDistanceConfigsMap(
          applyCornerPrepTimesMap(data || [], cfgRes?.data?.settings?.cornerPrepTimes),
          cfgRes?.data?.settings?.cornerDistanceConfigs
        ).map(toStorefrontCorner).filter(Boolean);
        const mainCornerImage = String(cfgRes?.data?.settings?.mainCornerImage || '').trim() || '/savera-logo.png';
        publicCornersCache = safeCorners;
        publicCornersMainImageCache = mainCornerImage;
        publicCornersCachedAt = Date.now();
        res.setHeader('Cache-Control', cornerCacheControl);
        return res.status(200).json({ success: true, corners: safeCorners, mainCornerImage });
      } catch (err) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({ success: true, corners: [], mainCornerImage: '/savera-logo.png' });
      }
    }

    if (queryAction === 'public_menu') {
      const bypassCache = (req.query?.fresh === '1') || (req.url && req.url.includes('fresh=1'));
      const menuCacheControl = bypassCache
        ? 'no-store, no-cache, must-revalidate, max-age=0'
        : 'public, max-age=15, s-maxage=120, stale-while-revalidate=60';
      res.setHeader('Cache-Control', menuCacheControl);
      if (!bypassCache && !isAdminStoreTestEnv() && publicMenuCache && (Date.now() - publicMenuCachedAt) < PUBLIC_MENU_CACHE_TTL_MS) {
        return res.status(200).json({ ...publicMenuCache, cached: true });
      }
      if (!supabaseUrl || !serviceKey) {
        return res.status(200).json({ success: true, dishes: [], categories: [], categoryImages: {} });
      }
      try {
        const { createClient } = await import('@supabase/supabase-js');
        const sb = createClient(supabaseUrl, serviceKey);
        const [dishesRes, catsRes, imgRes] = await Promise.all([
          sb.from('dishes').select('*').order('created_at', { ascending: true }),
          sb.from('categories').select('*').order('created_at', { ascending: true }),
          sb.from('store_settings').select('*').eq('id', 'category_images').maybeSingle()
        ]);
        if (dishesRes.error) throw dishesRes.error;
        if (catsRes.error) throw catsRes.error;
        const payload = {
          success: true,
          dishes: Array.isArray(dishesRes.data) ? dishesRes.data : [],
          categories: Array.isArray(catsRes.data) ? catsRes.data : [],
          categoryImages: (!imgRes?.error && imgRes?.data?.settings && typeof imgRes.data.settings === 'object')
            ? imgRes.data.settings
            : {}
        };
        publicMenuCache = payload;
        publicMenuCachedAt = Date.now();
        return res.status(200).json(payload);
      } catch (err) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(500).json({ success: false, error: 'Failed to load public menu' });
      }
    }

    if (queryAction === 'get_settings') {
      const bypassCache = (req.query?.fresh === '1') || (req.url && req.url.includes('fresh=1'));
      const callerAuth = verifyAdminToken(req, ['owner', 'admin', 'rider', 'corner']);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');

      if (!supabaseUrl || !serviceKey) {
        return res.status(200).json({ success: true, settings: {} });
      }
      if (!bypassCache && !isAdminStoreTestEnv() && storeSettingsCache && (Date.now() - storeSettingsCachedAt) < STORE_SETTINGS_CACHE_TTL_MS) {
        let sbForRole = null;
        if (callerAuth?.valid && callerAuth.payload?.role === 'owner' && storeSettingsCache.riderTestingModePinHmac) {
          const { createClient } = await import('@supabase/supabase-js');
          sbForRole = createClient(supabaseUrl, serviceKey);
        }
        const projected = await projectSettingsForCallerRole(storeSettingsCache, callerAuth, sbForRole, { bypassCache: false });
        return res.status(200).json({ success: true, settings: projected, cached: true });
      }
      try {
        const { createClient } = await import('@supabase/supabase-js');
        const sb = createClient(supabaseUrl, serviceKey);
        const { data, error } = await sb
          .from('store_settings')
          .select('settings')
          .eq('id', 'restaurant_config')
          .maybeSingle();

        let settings = {};
        let hadDbError = Boolean(error);
        if (!error && isPlainSettingsObject(data?.settings)) {
          settings = data.settings;
        } else {
          const { data: mainData, error: mainErr } = await sb
            .from('store_settings')
            .select('settings')
            .eq('id', 'main_settings')
            .maybeSingle();
          if (mainErr) hadDbError = true;
          if (!mainErr && isPlainSettingsObject(mainData?.settings)) {
            settings = mainData.settings;
            hadDbError = false;
          }
        }

        if (!hadDbError && Object.keys(settings).length > 0) {
          storeSettingsCache = settings;
          storeSettingsCachedAt = Date.now();
        }
        const projected = await projectSettingsForCallerRole(settings, callerAuth, sb, { bypassCache: bypassCache || isAdminStoreTestEnv() });
        return res.status(200).json({ success: !hadDbError || Object.keys(settings).length > 0, settings: projected });
      } catch (err) {
        return res.status(200).json({ success: true, settings: {} });
      }
    }

    res.setHeader('Allow', 'POST, GET, OPTIONS');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, GET, OPTIONS');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const body = req.body || {};
  const action = String(body.action || '').trim();
  if (!action) {
    return res.status(400).json({ error: 'Action parameter is required' });
  }

  // 1. Verify admin/owner/corner session token
  const auth = verifyAdminToken(req, ['admin', 'owner', 'corner']);
  if (!auth || !auth.valid) {
    return res.status(401).json({ error: auth?.error || 'Unauthorized: Staff session required' });
  }

  const userRole = auth.payload?.role;

  if (userRole === 'corner' && !CORNER_ALLOWED_ACTIONS.includes(action)) {
    return res.status(403).json({ error: `Forbidden: Corner portal cannot perform ${action}` });
  }

  // Role Gate: Rider mutations, corner markups/payouts, and clearing orders strictly require Executive Owner session
  const ownerOnlyActions = [
    'save_rider',
    'delete_rider',
    'toggle_rider_status',
    'clear_orders',
    'reset_business_data',
    'reset_defaults',
    'settle_rider_cash',
    'record_rider_payout',
    'save_corner_item_cuts',
    'list_corner_payouts',
    'mark_corner_paid'
  ];
  if (ownerOnlyActions.includes(action) && userRole !== 'owner') {
    return res.status(403).json({ error: `Forbidden: Owner role required for ${action}` });
  }
  if (action === 'save_settings' && userRole !== 'owner' && userRole !== 'admin') {
    return res.status(403).json({ error: `Forbidden: Staff or Owner role required for ${action}` });
  }
  if (['add_dish', 'update_dish', 'toggle_stock', 'restock_daily', 'save_dish', 'delete_dish', 'reorder_dishes', 'merge_half_full_pairs', 'split_half_full_pair', 'add_category', 'update_category', 'save_category', 'delete_category', 'reorder_categories', 'save_category_images', 'list_corners', 'save_corner', 'delete_corner', 'list_cod_blocks', 'block_customer_cod', 'unblock_customer_cod'].includes(action) && userRole !== 'owner' && userRole !== 'admin') {
    return res.status(403).json({ error: `Forbidden: Staff or Owner role required for ${action}` });
  }

  const isTestEnv = Boolean(
    process.env.NODE_ENV === 'test' || process.env.ENVIRONMENT === 'test' ||
    process.env.npm_lifecycle_event === 'test' || (Array.isArray(process.argv) && process.argv.some(a => a.includes('test')))
  );

  if (!supabaseUrl || !serviceKey) {
    if (isTestEnv) {
      let testRiders = body.simulateRiders || [
        { pin: '2233', name: 'Zaid Khan', phone: '+91 98451 22334', vehicle: 'Bike', status: 'online' },
        { pin: '4422', name: 'Tanveer Ahmed', phone: '+91 97777 66666', vehicle: 'Bike', status: 'online' }
      ];

      if (action === 'list_riders') {
        const safeRiders = testRiders.map(r => {
          if (userRole === 'owner') return r;
          const { pin, upi_vpa, bank_account_no, bank_ifsc, ...rest } = r;
          return { ...rest, pin_masked: true };
        });
        return res.status(200).json({ success: true, riders: safeRiders });
      }
      if (action === 'save_rider') {
        const rawRider = body.rider;
        if (!rawRider || !rawRider.pin || !rawRider.name) {
          return res.status(400).json({ error: 'Valid rider payload (pin, name) is required' });
        }
        const pin = String(rawRider.pin).trim();
        if (!/^\d{4,6}$/.test(pin)) {
          return res.status(400).json({ error: 'PIN must be 4 to 6 digits' });
        }
        const simExisting = body.simulateExistingRider || {};
        if (userRole === 'rider') {
          const authPin = String(auth.payload?.riderPin || '').trim();
          const originalPin = body.originalPin ? String(body.originalPin).trim() : null;
          if (!authPin || authPin !== pin || (originalPin && originalPin !== pin)) {
            return res.status(403).json({ error: 'Forbidden: Riders can only update their own profile and cash handover state' });
          }
          const preservedLimit = Math.max(1, Math.min(4, Number(simExisting.max_active_orders ?? simExisting.maxActiveOrders) || 1));
          const mappedRider = {
            pin,
            id: simExisting.id || `rider-${pin}`,
            name: simExisting.name || String(rawRider.name).trim(),
            phone: rawRider.phone ? String(rawRider.phone).trim() : (simExisting.phone || ''),
            vehicle: rawRider.vehicle ? String(rawRider.vehicle).trim() : (simExisting.vehicle || 'Bike'),
            status: simExisting.status === 'inactive' ? 'inactive' : (['online', 'offline'].includes(rawRider.status) ? rawRider.status : (simExisting.status || 'online')),
            avatar: rawRider.avatar || simExisting.avatar || '🏍️',
            avatar_img: rawRider.avatarImg || rawRider.avatar_img || simExisting.avatar_img || '/api/r2-image?key=profile%2Fmale%2F3D_Cowboy_Male_Avatar_Icon___Minimalist_Round_Profile_Picture-removebg-preview.png',
            upi_vpa: rawRider.upiVpa || rawRider.upi_vpa || null,
            bank_account_no: rawRider.bankAccountNo || rawRider.bank_account_no || null,
            bank_ifsc: rawRider.bankIfsc || rawRider.bank_ifsc || null,
            payout_method_pref: rawRider.payoutMethodPref || rawRider.payout_method_pref || 'cash',
            max_active_orders: preservedLimit,
            maxActiveOrders: preservedLimit,
            earnings: Number(simExisting.earnings) || 0,
            trips: Number(simExisting.trips) || 0,
            cash_settled_at: simExisting.cash_settled_at ?? null,
            payout_paid_at: simExisting.payout_paid_at ?? null,
            payout_amount_paid: Number(simExisting.payout_amount_paid) || 0,
            cash_handover_status: rawRider.cashHandoverStatus ?? rawRider.cash_handover_status ?? null,
            cash_handover_amount: Number(rawRider.cashHandoverAmount ?? rawRider.cash_handover_amount) || 0,
            cash_handover_requested_at: rawRider.cashHandoverRequestedAt ?? rawRider.cash_handover_requested_at ?? null
          };
          return res.status(200).json({ success: true, rider: mappedRider });
        }
        const maxActiveOrders = Math.max(1, Math.min(4, Number(rawRider.maxActiveOrders ?? rawRider.max_active_orders ?? simExisting.max_active_orders) || 1));
        const mappedRider = {
          ...simExisting,
          ...rawRider,
          pin,
          avatar_img: rawRider.avatarImg || rawRider.avatar_img || simExisting.avatar_img || '/api/r2-image?key=profile%2Fmale%2F3D_Cowboy_Male_Avatar_Icon___Minimalist_Round_Profile_Picture-removebg-preview.png',
          upi_vpa: rawRider.upiVpa ?? rawRider.upi_vpa ?? simExisting.upi_vpa ?? null,
          bank_account_no: rawRider.bankAccountNo ?? rawRider.bank_account_no ?? simExisting.bank_account_no ?? null,
          bank_ifsc: rawRider.bankIfsc ?? rawRider.bank_ifsc ?? simExisting.bank_ifsc ?? null,
          payout_method_pref: rawRider.payoutMethodPref ?? rawRider.payout_method_pref ?? simExisting.payout_method_pref ?? 'cash',
          earnings: Number(rawRider.earnings ?? simExisting.earnings ?? 0) || 0,
          trips: Number(rawRider.trips ?? simExisting.trips ?? 0) || 0,
          cash_settled_at: (rawRider.cashSettledAt ?? rawRider.cash_settled_at) !== undefined ? (rawRider.cashSettledAt ?? rawRider.cash_settled_at ?? null) : (simExisting.cash_settled_at ?? null),
          payout_paid_at: (rawRider.payoutPaidAt ?? rawRider.payout_paid_at) !== undefined ? (rawRider.payoutPaidAt ?? rawRider.payout_paid_at ?? null) : (simExisting.payout_paid_at ?? null),
          payout_amount_paid: Number(rawRider.payoutAmountPaid ?? rawRider.payout_amount_paid ?? simExisting.payout_amount_paid ?? 0) || 0,
          max_active_orders: maxActiveOrders,
          maxActiveOrders,
          cash_handover_status: (rawRider.cashHandoverStatus ?? rawRider.cash_handover_status) !== undefined ? (rawRider.cashHandoverStatus ?? rawRider.cash_handover_status ?? null) : (simExisting.cash_handover_status ?? null),
          cash_handover_amount: Number(rawRider.cashHandoverAmount ?? rawRider.cash_handover_amount ?? simExisting.cash_handover_amount ?? 0) || 0,
          cash_handover_requested_at: (rawRider.cashHandoverRequestedAt ?? rawRider.cash_handover_requested_at) !== undefined ? (rawRider.cashHandoverRequestedAt ?? rawRider.cash_handover_requested_at ?? null) : (simExisting.cash_handover_requested_at ?? null)
        };
        return res.status(200).json({ success: true, rider: mappedRider });
      }
      if (action === 'delete_rider') {
        const pin = String(body.pin || '').trim();
        if (!pin) {
          return res.status(400).json({ error: 'Rider PIN is required' });
        }
        return res.status(200).json({ success: true, pin });
      }
      if (action === 'toggle_rider_status') {
        const pin = String(body.pin || '').trim();
        const status = String(body.status || '').trim();
        if (!pin || !['online', 'offline', 'inactive'].includes(status)) {
          return res.status(400).json({ error: 'Valid pin and status (online, offline, inactive) are required' });
        }
        return res.status(200).json({ success: true, pin, status });
      }
      if (action === 'clear_orders') {
        return res.status(200).json({ success: true, message: 'All orders cleared successfully', deletedCount: 0 });
      }
      if (action === 'save_dish' || action === 'add_dish' || action === 'update_dish') {
        const dish = body.dish || (body.id ? { id: body.id, ...(body.updates || {}) } : null);
        if (!dish || (!dish.id && !body.id)) {
          return res.status(400).json({ error: 'Valid dish payload is required' });
        }
        const sanitized = sanitizeDishFields(dish);
        const hasCornerTwoPrice = dish.corner_price !== undefined || dish.cornerPrice !== undefined || dish.owner_markup !== undefined || dish.ownerMarkup !== undefined;
        if (hasCornerTwoPrice) {
          const cornerPrice = Math.max(0, Math.round(Number(dish.corner_price ?? dish.cornerPrice ?? sanitized.price ?? 0) || 0));
          const ownerMarkup = Math.max(0, Math.round(Number(dish.owner_markup ?? dish.ownerMarkup ?? 0) || 0));
          sanitized.price = cornerPrice + ownerMarkup;
          sanitized.corner_price = cornerPrice;
          sanitized.owner_markup = ownerMarkup;
        }
        return res.status(200).json({ success: true, data: [sanitized] });
      }
      if (action === 'toggle_stock') {
        const { id, in_stock, stock_out_date } = body;
        if (!id || typeof in_stock !== 'boolean') {
          return res.status(400).json({ error: 'Dish ID and in_stock boolean are required' });
        }
        const resolvedDate = stock_out_date !== undefined ? (in_stock ? null : (stock_out_date || null)) : undefined;
        return res.status(200).json({
          success: true,
          data: [{ id, in_stock, ...(resolvedDate !== undefined ? { stock_out_date: resolvedDate } : {}) }],
          simulated: true
        });
      }
      if (action === 'restock_daily') {
        const rawIds = Array.isArray(body.ids) ? body.ids : [];
        const cleanIds = rawIds.map(x => String(x || '').trim()).filter(x => x && /^[a-zA-Z0-9_-]{1,120}$/.test(x));
        if (cleanIds.length === 0) {
          return res.status(400).json({ error: 'Valid non-empty dish ids array is required' });
        }
        return res.status(200).json({
          success: true,
          data: cleanIds.map(id => ({ id, in_stock: true, stock_out_date: null })),
          restockedCount: cleanIds.length,
          simulated: true
        });
      }
      if (action === 'merge_half_full_pairs') {
        const rawDishes = Array.isArray(body.simulateDishes) ? body.simulateDishes : [];
        const pairs = detectHalfFullDishPairs(rawDishes);
        const filterSet = Array.isArray(body.fullIds) && body.fullIds.length > 0
          ? new Set(body.fullIds.map(x => String(x)))
          : null;
        const selected = filterSet ? pairs.filter(p => filterSet.has(String(p.fullDish.id))) : pairs;
        const mergedPairs = selected.map(p => buildMergedHalfFullDish(p.halfDish, p.fullDish));
        return res.status(200).json({
          success: true,
          mergedCount: mergedPairs.length,
          mergedPairs,
          simulated: true
        });
      }
      if (action === 'split_half_full_pair') {
        const target = body.dish || (Array.isArray(body.simulateDishes) ? body.simulateDishes.find(d => d && d.id === body.id) : null);
        const restored = restoreLegacyHalfFullPair(target);
        if (!restored) {
          return res.status(400).json({ error: 'This dish does not have a reversible Half/Full pair backup.' });
        }
        return res.status(200).json({
          success: true,
          restored: [restored.halfDish, restored.fullDish],
          simulated: true
        });
      }
      if (action === 'save_category' || action === 'add_category' || action === 'update_category') {
        const cat = body.category || (body.id ? { id: body.id, ...(body.updates || {}) } : null);
        if (!cat || (!cat.id && !body.id)) {
          return res.status(400).json({ error: 'Valid category payload is required' });
        }
        return res.status(200).json({ success: true, data: [sanitizeCategoryFields(cat)] });
      }
      if (action === 'reorder_categories' || action === 'reorder_dishes') {
        const cleanItems = sanitizeReorderItems(body.items);
        if (cleanItems.length === 0) {
          return res.status(400).json({ error: 'Valid non-empty items array is required' });
        }
        if (cleanItems.length > 500) {
          return res.status(400).json({ error: 'Too many items in reorder batch (max 500)' });
        }
        return res.status(200).json({
          success: true,
          updatedCount: cleanItems.length,
          items: cleanItems,
          simulated: true
        });
      }
      if (action === 'settle_rider_cash') {
        const pin = String(body.riderPin || body.pin || '').trim();
        if (!pin) return res.status(400).json({ error: 'Rider PIN is required' });
        return res.status(200).json({ success: true, pin, settledAt: Number(body.settledAt) || Date.now() });
      }
      if (action === 'record_rider_payout') {
        const pin = String(body.riderPin || body.pin || '').trim();
        if (!pin) return res.status(400).json({ error: 'Rider PIN is required' });
        const rawMethod = String(body.payoutMethod || body.payout_method || '').trim().toLowerCase();
        const normalizedMethod = (rawMethod === 'upi' || rawMethod === 'upi_direct')
          ? 'upi_direct'
          : (rawMethod === 'cashfree_upi' || rawMethod === 'cashfree' ? 'cashfree_upi' : 'cash');
        return res.status(200).json({ success: true, pin, paidAt: Number(body.paidAt) || Date.now(), amount: body.amount || 0, payoutMethod: normalizedMethod });
      }
      if (action === 'reset_defaults' || action === 'reset_business_data') {
        return res.status(200).json({ success: true, message: 'Store reset successfully' });
      }
      if (action === 'list_corners') {
        const simCorners = applyCornerDistanceConfigsMap(
          applyCornerPrepTimesMap(
            Array.isArray(body.simulateCorners) ? body.simulateCorners : [],
            body.simulateSettings?.cornerPrepTimes
          ),
          body.simulateSettings?.cornerDistanceConfigs
        );
        const safeCorners = simCorners.map(c => ({
          ...normalizeCornerRecord(c),
          hasPin: Boolean(c?.pin_hash)
        }));
        const simPricing = Array.isArray(body.simulatePricing) ? body.simulatePricing : [];
        return res.status(200).json({ success: true, corners: safeCorners, pricingRows: simPricing });
      }
      if (action === 'save_corner') {
        const clean = sanitizeCornerInput(body.corner);
        if (!clean) {
          return res.status(400).json({ error: 'Valid corner payload (id, name) is required' });
        }
        const simCorners = Array.isArray(body.simulateCorners) ? body.simulateCorners : [];
        const rawPin = body.corner?.pin !== undefined && body.corner?.pin !== null ? String(body.corner.pin).trim() : '';
        if (clean.corner_type === 'outside' && rawPin) {
          if (!/^\d{4,6}$/.test(rawPin)) {
            return res.status(400).json({ error: 'Corner PIN must be 4 to 6 digits' });
          }
          if (getPinRole(rawPin)) {
            return res.status(409).json({ error: 'PIN conflicts with Main Kitchen or Owner PIN' });
          }
          const collision = simCorners.some(c => c.id !== clean.id && c.pin_hash && verifyCornerPinHash(rawPin, c.pin_salt || '', c.pin_hash));
          if (collision) {
            return res.status(409).json({ error: 'PIN already assigned to another corner' });
          }
        }
        return res.status(200).json({
          success: true,
          corner: { ...normalizeCornerRecord(clean), hasPin: Boolean(rawPin) }
        });
      }
      if (action === 'delete_corner') {
        const id = String(body.id || '').trim().toLowerCase();
        if (!id) return res.status(400).json({ error: 'Corner ID is required' });
        return res.status(200).json({ success: true, id });
      }
      if (action === 'save_corner_item_cuts') {
        const rawItems = Array.isArray(body.items) ? body.items : (body.dishId ? [body] : []);
        if (rawItems.length === 0) {
          return res.status(400).json({ error: 'At least one item pricing entry is required' });
        }
        const simDishes = Array.isArray(body.simulateDishes) ? body.simulateDishes : [];
        const updated = rawItems.map(it => {
          const dishId = String(it.dishId ?? it.dish_id ?? '');
          const matchedSim = simDishes.find(d => String(d?.id || '') === dishId) || null;
          const rawCuts = it.portionCuts || it.portion_cuts || it.portions || null;
          const nextVariants = applyCornerCutsToPortionVariants(
            matchedSim?.portion_variants ?? matchedSim?.portionVariants ?? it.portionVariants ?? it.portion_variants,
            rawCuts
          );
          const fullPortion = nextVariants?.portions?.find(p => p.key === 'full') || null;
          const cornerPrice = fullPortion && fullPortion.cornerPrice !== undefined
            ? fullPortion.cornerPrice
            : Math.max(0, Math.round(Number(it.cornerPrice ?? it.corner_price ?? 0) || 0));
          const ownerMarkup = fullPortion && fullPortion.ownerMarkup !== undefined
            ? fullPortion.ownerMarkup
            : Math.max(0, Math.round(Number(it.ownerMarkup ?? it.owner_markup ?? 0) || 0));
          return {
            dish_id: dishId,
            corner_id: String(it.cornerId ?? it.corner_id ?? '').trim().toLowerCase(),
            corner_price: cornerPrice,
            owner_markup: ownerMarkup,
            customer_price: cornerPrice + ownerMarkup,
            ...(nextVariants ? { portion_variants: nextVariants } : {})
          };
        });
        await bumpCornerStateVersion(null, null, updated[0]?.corner_id || null);
        return res.status(200).json({ success: true, items: updated });
      }
      if (action === 'corner_get_portal_data') {
        const scope = resolveCornerScopeId(body, auth, userRole);
        if (scope.error) return res.status(scope.status).json({ error: scope.error });
        const simCorners = applyCornerDistanceConfigsMap(
          applyCornerPrepTimesMap(
            Array.isArray(body.simulateCorners) ? body.simulateCorners : [],
            body.simulateSettings?.cornerPrepTimes
          ),
          body.simulateSettings?.cornerDistanceConfigs
        );
        const rawCorner = simCorners.find(c => String(c.id || '').trim().toLowerCase() === scope.cornerId);
        if (!rawCorner) return res.status(404).json({ error: 'Corner not found' });
        const partnerCorner = toCornerPartnerProfile(rawCorner);
        if (partnerCorner.cornerType !== 'outside') {
          return res.status(403).json({ error: 'Personal corners do not have an external vendor portal' });
        }
        const todayKey = getOperationalDayKey();
        const simDishes = (Array.isArray(body.simulateDishes) ? body.simulateDishes : []).map(d => ({
          ...d,
          in_stock: resolveEffectiveDishInStock(d, body.simulateSettings || null)
        }));
        const simPricing = Array.isArray(body.simulatePricing) ? body.simulatePricing : [];
        const dishes = buildCornerPortalDishes(simDishes, simPricing, scope.cornerId);
        const storeRules = sanitizeStoreRulesForCorner(body.simulateSettings || {});
        const ledger = buildCornerPartnerLedger(
          Array.isArray(body.simulateOrders) ? body.simulateOrders : [],
          rawCorner,
          simPricing,
          Array.isArray(body.simulatePayouts) ? body.simulatePayouts : []
        );
        return res.status(200).json({
          success: true,
          corner: partnerCorner,
          dishes,
          categories: Array.isArray(body.simulateCategories) ? body.simulateCategories : [],
          storeRules,
          ledger,
          operationalDayKey: todayKey
        });
      }
      if (action === 'corner_toggle_open') {
        const scope = resolveCornerScopeId(body, auth, userRole);
        if (scope.error) return res.status(scope.status).json({ error: scope.error });
        const simCorners = applyCornerDistanceConfigsMap(
          applyCornerPrepTimesMap(
            Array.isArray(body.simulateCorners) ? body.simulateCorners : [],
            body.simulateSettings?.cornerPrepTimes
          ),
          body.simulateSettings?.cornerDistanceConfigs
        );
        const rawCorner = simCorners.find(c => String(c.id || '').trim().toLowerCase() === scope.cornerId);
        if (!rawCorner) return res.status(404).json({ error: 'Corner not found' });
        if ((rawCorner.is_enabled_by_kitchen ?? rawCorner.isEnabledByKitchen) === false) {
          return res.status(403).json({
            error: 'This corner is locked OFF by Savera Main Kitchen. Contact Main Kitchen to re-enable.',
            lockedByKitchen: true
          });
        }
        const isOpen = Boolean(body.isOpen ?? body.is_open_by_corner);
        return res.status(200).json({
          success: true,
          corner: toCornerPartnerProfile({ ...rawCorner, is_open_by_corner: isOpen })
        });
      }
      if (action === 'corner_toggle_stock') {
        const scope = resolveCornerScopeId(body, auth, userRole);
        if (scope.error) return res.status(scope.status).json({ error: scope.error });
        const dishId = String(body.id || '').trim();
        if (!dishId) return res.status(400).json({ error: 'Dish ID is required' });
        const simDishes = Array.isArray(body.simulateDishes) ? body.simulateDishes : [];
        const existingDish = simDishes.find(d => String(d.id) === dishId);
        if (existingDish && String(existingDish.corner_id ?? existingDish.cornerId ?? '').trim().toLowerCase() !== scope.cornerId) {
          return res.status(403).json({ error: 'Forbidden: Dish belongs to another kitchen or corner' });
        }
        const togglePatch = buildCornerStockTogglePatch(existingDish || null, body);
        return res.status(200).json({
          success: true,
          dish: {
            ...(existingDish || {}),
            id: dishId,
            corner_id: scope.cornerId,
            ...togglePatch.updateFields
          }
        });
      }
      if (action === 'list_corner_payouts') {
        const simPayouts = Array.isArray(body.simulatePayouts) ? body.simulatePayouts : [];
        const ledger = computeCornerUnsettledAndLedger(
          Array.isArray(body.simulateOrders) ? body.simulateOrders : [],
          Array.isArray(body.simulateCorners) ? body.simulateCorners : [],
          Array.isArray(body.simulatePricing) ? body.simulatePricing : [],
          simPayouts
        );
        return res.status(200).json({ success: true, ...ledger, payouts: simPayouts });
      }
      if (action === 'mark_corner_paid') {
        const cleanCid = String(body.cornerId || body.corner_id || '').trim().toLowerCase();
        if (!cleanCid) return res.status(400).json({ error: 'cornerId is required' });
        const ledger = computeCornerUnsettledAndLedger(
          Array.isArray(body.simulateOrders) ? body.simulateOrders : [],
          Array.isArray(body.simulateCorners) ? body.simulateCorners : [],
          Array.isArray(body.simulatePricing) ? body.simulatePricing : [],
          Array.isArray(body.simulatePayouts) ? body.simulatePayouts : []
        );
        const st = ledger.corners.find(c => c.corner.id === cleanCid);
        if (!st || st.unsettledOrderCount === 0) {
          return res.status(400).json({ error: 'No unsettled delivered orders for this corner' });
        }
        const rawFee = body.softwareFee ?? body.software_fee;
        const softwareFee = (rawFee !== undefined && rawFee !== null && rawFee !== '')
          ? Math.max(0, Math.round(Number(rawFee) || 0))
          : Math.max(0, Math.round(Number(st.calculatedDailySoftwareFee ?? st.defaultSoftwareFee ?? 0) || 0));
        const simOrders = Array.isArray(body.simulateOrders) ? body.simulateOrders : [];
        const matchedOrders = simOrders.filter(o => st.unsettledOrderIds.includes(o.id));
        const createdTimes = matchedOrders.map(o => Number(o.created_at) || 0).filter(Boolean);
        const periodFrom = createdTimes.length > 0 ? Math.min(...createdTimes) : Date.now();
        const periodTo = createdTimes.length > 0 ? Math.max(...createdTimes) : Date.now();
        const netPaid = Math.max(0, st.unsettledNetCornerShare - softwareFee);
        const paymentMethod = body.paymentMethod
          ? String(body.paymentMethod).trim().slice(0, 40)
          : (body.payment_method ? String(body.payment_method).trim().slice(0, 40) : 'manual');
        const payoutRefStr = body.payoutRef ? String(body.payoutRef).trim().slice(0, 80) : '';
        const rawNotes = body.notes ?? body.note;
        const notesStr = [payoutRefStr ? `Ref: ${payoutRefStr}` : '', rawNotes ? String(rawNotes).trim() : ''].filter(Boolean).join(' • ').slice(0, 240);
        const payout = {
          id: `cpay_${cleanCid}_${Date.now()}`,
          corner_id: cleanCid,
          period_from: periodFrom,
          period_to: periodTo,
          order_ids: st.unsettledOrderIds,
          order_count: st.unsettledOrderCount,
          item_count: st.unsettledItemCount,
          corner_gross_sales: st.unsettledGrossSales,
          coupon_deduction: st.unsettledCouponDeduction,
          net_corner_share: st.unsettledNetCornerShare,
          owner_markup_earned: st.unsettledOwnerMarkup,
          software_fee: softwareFee,
          net_paid: netPaid,
          payment_method: paymentMethod,
          notes: notesStr,
          paid_by: auth.payload?.role || 'owner',
          paid_at: new Date().toISOString(),
          gross_corner_sales: st.unsettledGrossSales,
          coupon_deduction_corner: st.unsettledCouponDeduction
        };
        return res.status(200).json({ success: true, payout, updatedOrderIds: st.unsettledOrderIds });
      }
      if (action === 'list_cod_blocks') {
        const result = await listCodBlocks(null, { isTestEnv: true });
        return res.status(200).json({ success: true, ...result });
      }
      if (action === 'block_customer_cod') {
        const result = await blockCustomerCod(null, {
          phone: body.phone || body.customerPhone,
          userId: body.userId || body.user_id,
          customerName: body.customerName || body.customer_name,
          orderId: body.orderId || body.order_id,
          reason: body.reason,
          actorRole: userRole,
          isTestEnv: true
        });
        if (result.error) return res.status(result.status || 400).json({ error: result.error, migrationRequired: Boolean(result.migrationRequired) });
        return res.status(200).json({ success: true, block: result.block });
      }
      if (action === 'unblock_customer_cod') {
        const result = await unblockCustomerCod(null, {
          blockKey: body.blockKey || body.block_key,
          phone: body.phone || body.customerPhone,
          userId: body.userId || body.user_id,
          actorRole: userRole,
          isTestEnv: true
        });
        if (result.error) return res.status(result.status || 400).json({ error: result.error, migrationRequired: Boolean(result.migrationRequired) });
        return res.status(200).json({ success: true, ...result });
      }
    }
    return res.status(503).json({ error: 'Database service credentials not configured on server' });
  }

  try {
    const { createClient } = await import('@supabase/supabase-js');
    const sb = createClient(supabaseUrl, serviceKey);

    switch (action) {
      case 'save_dish': {
        const rawDish = body.dish || (body.id ? { id: body.id, ...(body.updates || {}) } : null);
        if (!rawDish || !rawDish.id || !rawDish.name) {
          return res.status(400).json({ error: 'Valid dish payload (id, name) is required' });
        }
        let dish = sanitizeDishFields(rawDish);
        const pricingRow = await prepareAndSyncCornerPricing(sb, rawDish, dish);
        let { data, error } = await sb.from('dishes').upsert([dish]).select();
        if (error && isMissingColumnError(error)) {
          if (String(error.message || '').includes('detail_options')) {
            delete dish.detail_options;
            const retryDetail = await sb.from('dishes').upsert([dish]).select();
            data = retryDetail.data;
            error = retryDetail.error;
          }
          if (error && isMissingColumnError(error) && String(error.message || '').includes('portion_variants')) {
            delete dish.portion_variants;
            const retryPortion = await sb.from('dishes').upsert([dish]).select();
            data = retryPortion.data;
            error = retryPortion.error;
          }
          if (error && isMissingColumnError(error)) {
            delete dish.is_combo;
            delete dish.combo_items;
            stripOptionalDishColumns(dish, error);
            const retry = await sb.from('dishes').upsert([dish]).select();
            data = retry.data;
            error = retry.error;
          }
        }
        if (error) throw error;
        if (pricingRow) {
          try {
            await sb.from('corner_dish_pricing').upsert([pricingRow], { onConflict: 'dish_id' });
            if (Array.isArray(data) && data[0]) {
              data[0] = { ...data[0], corner_price: pricingRow.corner_price, owner_markup: pricingRow.owner_markup };
            }
          } catch {}
        }
        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, data });
      }

      case 'add_dish': {
        const rawDish = body.dish;
        if (!rawDish || !rawDish.id || !rawDish.name) {
          return res.status(400).json({ error: 'Valid dish payload (id, name) is required' });
        }
        let dish = sanitizeDishFields(rawDish);
        const pricingRow = await prepareAndSyncCornerPricing(sb, rawDish, dish);
        let { data, error } = await sb.from('dishes').insert([dish]).select();
        if (error && isMissingColumnError(error)) {
          if (String(error.message || '').includes('detail_options')) {
            delete dish.detail_options;
            const retryDetail = await sb.from('dishes').insert([dish]).select();
            data = retryDetail.data;
            error = retryDetail.error;
          }
          if (error && isMissingColumnError(error) && String(error.message || '').includes('portion_variants')) {
            delete dish.portion_variants;
            const retryPortion = await sb.from('dishes').insert([dish]).select();
            data = retryPortion.data;
            error = retryPortion.error;
          }
          if (error && isMissingColumnError(error)) {
            delete dish.is_combo;
            delete dish.combo_items;
            stripOptionalDishColumns(dish, error);
            const retry = await sb.from('dishes').insert([dish]).select();
            data = retry.data;
            error = retry.error;
          }
        }
        if (error) throw error;
        if (pricingRow) {
          try {
            await sb.from('corner_dish_pricing').upsert([pricingRow], { onConflict: 'dish_id' });
            if (Array.isArray(data) && data[0]) {
              data[0] = { ...data[0], corner_price: pricingRow.corner_price, owner_markup: pricingRow.owner_markup };
            }
          } catch {}
        }
        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, data });
      }

      case 'update_dish': {
        const { id, updates: rawUpdates } = body;
        if (!id || !rawUpdates || typeof rawUpdates !== 'object') {
          return res.status(400).json({ error: 'Dish ID and updates payload are required' });
        }
        let updates = sanitizeDishFields(rawUpdates);
        const pricingRow = await prepareAndSyncCornerPricing(sb, { id, ...rawUpdates }, { id, ...updates });
        if (pricingRow) {
          updates.price = pricingRow.corner_price + pricingRow.owner_markup;
        }
        let { data, error } = await sb.from('dishes').update(updates).eq('id', id).select();
        if (error && isMissingColumnError(error)) {
          if (String(error.message || '').includes('detail_options')) {
            delete updates.detail_options;
            if (Object.keys(updates).length > 0) {
              const retryDetail = await sb.from('dishes').update(updates).eq('id', id).select();
              data = retryDetail.data;
              error = retryDetail.error;
            }
          }
          if (error && isMissingColumnError(error) && String(error.message || '').includes('portion_variants')) {
            delete updates.portion_variants;
            if (Object.keys(updates).length > 0) {
              const retryPortion = await sb.from('dishes').update(updates).eq('id', id).select();
              data = retryPortion.data;
              error = retryPortion.error;
            }
          }
          if (error && isMissingColumnError(error)) {
            delete updates.combo_items;
            stripOptionalDishColumns(updates, error);
            if (Object.keys(updates).length > 0) {
              const retry = await sb.from('dishes').update(updates).eq('id', id).select();
              data = retry.data;
              error = retry.error;
            }
          }
        }
        if (error) throw error;
        if (!data || data.length === 0) {
          // If dish record was not yet in table, upsert it with ID to ensure persistence
          const upsertPayload = { id, ...updates };
          let upsertRes = await sb.from('dishes').upsert([upsertPayload]).select();
          if (upsertRes.error && isMissingColumnError(upsertRes.error)) {
            if (String(upsertRes.error.message || '').includes('detail_options')) {
              delete upsertPayload.detail_options;
              upsertRes = await sb.from('dishes').upsert([upsertPayload]).select();
            }
            if (upsertRes.error && isMissingColumnError(upsertRes.error) && String(upsertRes.error.message || '').includes('portion_variants')) {
              delete upsertPayload.portion_variants;
              upsertRes = await sb.from('dishes').upsert([upsertPayload]).select();
            }
            if (upsertRes.error && isMissingColumnError(upsertRes.error)) {
              delete upsertPayload.combo_items;
              stripOptionalDishColumns(upsertPayload, upsertRes.error);
              upsertRes = await sb.from('dishes').upsert([upsertPayload]).select();
            }
          }
          if (upsertRes.error) throw upsertRes.error;
          data = upsertRes.data;
        }
        if (!data || data.length === 0) {
          return res.status(404).json({ error: `Dish '${id}' not found in database to update` });
        }
        if (pricingRow) {
          try {
            await sb.from('corner_dish_pricing').upsert([pricingRow], { onConflict: 'dish_id' });
            data[0] = { ...data[0], corner_price: pricingRow.corner_price, owner_markup: pricingRow.owner_markup };
          } catch {}
        }
        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, data });
      }

      case 'toggle_stock': {
        const { id, in_stock, stock_out_date, stock_out_mode } = body;
        if (!id || typeof in_stock !== 'boolean') {
          return res.status(400).json({ error: 'Dish ID and in_stock boolean are required' });
        }
        const updateFields = {
          in_stock,
          ...(stock_out_date !== undefined ? { stock_out_date: in_stock ? null : (stock_out_date || null) } : {}),
          ...(stock_out_mode !== undefined ? { stock_out_mode: in_stock ? null : (stock_out_mode === 'manual' ? 'manual' : 'today') } : {})
        };
        let { data, error } = await sb.from('dishes').update(updateFields).eq('id', id).select();
        if (error && (error.code === '42703' || String(error.message || '').includes('stock_out_date') || String(error.message || '').includes('stock_out_mode'))) {
          const retry = await sb.from('dishes').update({ in_stock }).eq('id', id).select();
          data = retry.data;
          error = retry.error;
        }
        if (error) throw error;
        if (!data || data.length === 0) {
          const rawDish = body.dish;
          if (rawDish && rawDish.name) {
            const upsertPayload = sanitizeDishFields({ ...rawDish, id, ...updateFields });
            let upsertRes = await sb.from('dishes').upsert([upsertPayload]).select();
            if (upsertRes.error && isMissingColumnError(upsertRes.error)) {
              if (String(upsertRes.error.message || '').includes('portion_variants')) {
                delete upsertPayload.portion_variants;
                upsertRes = await sb.from('dishes').upsert([upsertPayload]).select();
              }
              if (upsertRes.error && isMissingColumnError(upsertRes.error)) {
                delete upsertPayload.combo_items;
                stripOptionalDishColumns(upsertPayload, upsertRes.error);
                upsertRes = await sb.from('dishes').upsert([upsertPayload]).select();
              }
            }
            if (upsertRes.error) throw upsertRes.error;
            data = upsertRes.data;
          }
        }
        if (!data || data.length === 0) {
          return res.status(404).json({ error: `Dish '${id}' not found in database to toggle stock` });
        }
        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, data });
      }

      case 'restock_daily': {
        const rawIds = Array.isArray(body.ids) ? body.ids : [];
        const cleanIds = rawIds.map(x => String(x || '').trim()).filter(x => x && /^[a-zA-Z0-9_-]{1,120}$/.test(x));
        if (cleanIds.length === 0) {
          return res.status(400).json({ error: 'Valid non-empty dish ids array is required' });
        }
        let { data, error } = await sb
          .from('dishes')
          .update({ in_stock: true, stock_out_date: null, stock_out_mode: null })
          .in('id', cleanIds)
          .select();
        if (error && (error.code === '42703' || String(error.message || '').includes('stock_out_date') || String(error.message || '').includes('stock_out_mode'))) {
          const retry = await sb
            .from('dishes')
            .update({ in_stock: true })
            .in('id', cleanIds)
            .select();
          data = retry.data;
          error = retry.error;
        }
        if (error) throw error;
        if (Array.isArray(data) && data.length > 0) {
          for (const row of data) {
            const normP = normalizePortionVariants(row?.portion_variants ?? row?.portionVariants);
            if (normP && !normP.portions.some(p => p.inStock !== false)) {
              const restockedPv = {
                ...normP,
                portions: normP.portions.map(p => ({ ...p, inStock: true }))
              };
              row.portion_variants = restockedPv;
              try {
                await sb.from('dishes').update({ portion_variants: restockedPv }).eq('id', row.id);
              } catch {}
            }
          }
        }
        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, data: data || [], restockedCount: Array.isArray(data) ? data.length : 0 });
      }

      case 'delete_dish': {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'Dish ID is required' });
        try {
          await sb.from('corner_dish_pricing').delete().eq('dish_id', id);
        } catch {}
        const { data, error } = await sb.from('dishes').delete().eq('id', id).select();
        if (error) throw error;
        if (!data || data.length === 0) {
          return res.status(404).json({ error: `Dish '${id}' not found in database to delete` });
        }
        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, deletedCount: data.length });
      }

      case 'merge_half_full_pairs': {
        const { data: allDishes, error: listErr } = await sb.from('dishes').select('*');
        if (listErr) throw listErr;
        const pricingMap = new Map();
        try {
          const { data: pRows } = await sb.from('corner_dish_pricing').select('*');
          (pRows || []).forEach(pr => {
            if (pr?.dish_id) pricingMap.set(String(pr.dish_id), pr);
          });
        } catch {}

        const detected = detectHalfFullDishPairs(allDishes || []);
        const filterSet = Array.isArray(body.fullIds) && body.fullIds.length > 0
          ? new Set(body.fullIds.map(x => String(x)))
          : null;
        const selected = filterSet ? detected.filter(p => filterSet.has(String(p.fullDish.id))) : detected;
        if (selected.length === 0) {
          return res.status(200).json({ success: true, mergedCount: 0, mergedPairs: [] });
        }

        const mergedPairs = [];
        for (const pair of selected) {
          const built = buildMergedHalfFullDish(pair.halfDish, pair.fullDish, pricingMap);
          const updateFields = sanitizeDishFields({
            name: built.mergedDish.name,
            price: built.mergedDish.price,
            original_price: built.mergedDish.originalPrice,
            image: built.mergedDish.image,
            r2_key: built.mergedDish.r2Key,
            description: built.mergedDish.desc,
            in_stock: built.mergedDish.inStock,
            stock_out_date: built.mergedDish.stockOutDate,
            stock_out_mode: built.mergedDish.stockOutMode,
            portion_variants: built.mergedDish.portionVariants
          });

          let { data: updRows, error: updErr } = await sb
            .from('dishes')
            .update(updateFields)
            .eq('id', built.survivingId)
            .select();

          if (updErr && isMissingColumnError(updErr)) {
            if (String(updErr.message || '').includes('portion_variants')) {
              return res.status(400).json({
                error: 'Database column "portion_variants" is missing on dishes. Please apply Migration 27 first before merging pairs.'
              });
            }
            stripOptionalDishColumns(updateFields, updErr);
            const retryUpd = await sb.from('dishes').update(updateFields).eq('id', built.survivingId).select();
            updRows = retryUpd.data;
            updErr = retryUpd.error;
          }
          if (updErr) throw updErr;

          try {
            await sb.from('corner_dish_pricing').delete().eq('dish_id', built.removedId);
          } catch {}
          const { error: delErr } = await sb.from('dishes').delete().eq('id', built.removedId);
          if (delErr) throw delErr;

          if (built.mergedDish.cornerId && built.mergedDish.cornerPrice !== undefined) {
            try {
              await sb.from('corner_dish_pricing').upsert([{
                dish_id: built.survivingId,
                corner_id: built.mergedDish.cornerId,
                corner_price: built.mergedDish.cornerPrice,
                owner_markup: built.mergedDish.ownerMarkup || 0,
                updated_at: new Date().toISOString()
              }], { onConflict: 'dish_id' });
            } catch {}
          }

          mergedPairs.push({
            survivingId: built.survivingId,
            removedId: built.removedId,
            baseName: built.mergedDish.name,
            dish: (Array.isArray(updRows) && updRows[0]) ? updRows[0] : built.mergedDish
          });
        }

        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, mergedCount: mergedPairs.length, mergedPairs });
      }

      case 'split_half_full_pair': {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'Dish ID is required' });
        const { data: mergedRow, error: fetchErr } = await sb.from('dishes').select('*').eq('id', id).maybeSingle();
        if (fetchErr) throw fetchErr;
        if (!mergedRow) return res.status(404).json({ error: `Dish '${id}' not found` });

        const restored = restoreLegacyHalfFullPair(mergedRow);
        if (!restored) {
          return res.status(400).json({ error: 'This dish does not have a reversible Half/Full pair backup.' });
        }

        const restoredResults = [];
        for (const snap of [restored.fullDish, restored.halfDish]) {
          const payload = sanitizeDishFields({
            id: snap.id,
            name: snap.name,
            category: snap.category,
            category_name: snap.categoryName,
            corner_id: snap.cornerId || null,
            price: snap.price,
            original_price: snap.originalPrice,
            sort_order: snap.sortOrder,
            image: snap.image,
            r2_key: snap.r2Key,
            badge: snap.badge,
            time: snap.time,
            calories: snap.calories,
            diet: snap.diet,
            description: snap.desc,
            in_stock: snap.inStock !== false,
            stock_out_date: snap.stockOutDate,
            stock_out_mode: snap.stockOutMode,
            available_days: snap.availableDays,
            time_restricted: snap.timeRestricted,
            available_from: snap.availableFrom,
            available_to: snap.availableTo,
            portion_variants: null
          });
          let { data: upData, error: upErr } = await sb.from('dishes').upsert([payload]).select();
          if (upErr && isMissingColumnError(upErr)) {
            stripOptionalDishColumns(payload, upErr);
            const retryUp = await sb.from('dishes').upsert([payload]).select();
            upData = retryUp.data;
            upErr = retryUp.error;
          }
          if (upErr) throw upErr;
          if (snap.cornerId && snap.cornerPrice !== undefined) {
            try {
              await sb.from('corner_dish_pricing').upsert([{
                dish_id: snap.id,
                corner_id: snap.cornerId,
                corner_price: snap.cornerPrice,
                owner_markup: snap.ownerMarkup || 0,
                updated_at: new Date().toISOString()
              }], { onConflict: 'dish_id' });
            } catch {}
          }
          restoredResults.push((Array.isArray(upData) && upData[0]) ? upData[0] : payload);
        }

        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, restored: restoredResults });
      }

      case 'save_category': {
        const category = body.category || (body.id ? { id: body.id, ...(body.updates || {}) } : null);
        if (!category || !category.id || !category.name) {
          return res.status(400).json({ error: 'Valid category payload (id, name) is required' });
        }
        const catPayload = sanitizeCategoryFields(category);
        let { data, error } = await sb.from('categories').upsert([catPayload]).select();
        if (error && (error.code === '42703' || String(error.message || '').includes('image') || String(error.message || '').includes('sort_order') || String(error.message || '').includes('corner_id'))) {
          if (String(error.message || '').includes('image')) delete catPayload.image;
          delete catPayload.sort_order;
          delete catPayload.corner_id;
          const retry = await sb.from('categories').upsert([catPayload]).select();
          data = retry.data;
          error = retry.error;
        }
        if (error) throw error;
        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, data });
      }

      case 'add_category': {
        const category = body.category;
        if (!category || !category.id || !category.name) {
          return res.status(400).json({ error: 'Valid category payload (id, name) is required' });
        }
        const catPayload = sanitizeCategoryFields(category);
        let { data, error } = await sb.from('categories').insert([catPayload]).select();
        if (error && (error.code === '42703' || String(error.message || '').includes('image') || String(error.message || '').includes('sort_order') || String(error.message || '').includes('corner_id'))) {
          if (String(error.message || '').includes('image')) delete catPayload.image;
          delete catPayload.sort_order;
          delete catPayload.corner_id;
          const retry = await sb.from('categories').insert([catPayload]).select();
          data = retry.data;
          error = retry.error;
        }
        if (error) throw error;
        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, data });
      }

      case 'update_category': {
        const { id, updates } = body;
        if (!id || !updates || typeof updates !== 'object') {
          return res.status(400).json({ error: 'Category ID and updates payload are required' });
        }
        let cleanUpdates = sanitizeCategoryFields(updates);
        delete cleanUpdates.id;
        let { data, error } = await sb.from('categories').update(cleanUpdates).eq('id', id).select();
        if (error && (error.code === '42703' || String(error.message || '').includes('image') || String(error.message || '').includes('sort_order') || String(error.message || '').includes('corner_id'))) {
          if (String(error.message || '').includes('image')) delete cleanUpdates.image;
          if (error.code === '42703' || String(error.message || '').includes('sort_order')) delete cleanUpdates.sort_order;
          if (error.code === '42703' || String(error.message || '').includes('corner_id')) delete cleanUpdates.corner_id;
          if (Object.keys(cleanUpdates).length > 0) {
            const retry = await sb.from('categories').update(cleanUpdates).eq('id', id).select();
            data = retry.data;
            error = retry.error;
          } else {
            const existing = await sb.from('categories').select('*').eq('id', id);
            data = existing.data;
            error = existing.error;
          }
        }
        if (error) throw error;
        if ((!data || data.length === 0) && Object.keys(cleanUpdates).length > 0) {
          const upsertPayload = { id, ...cleanUpdates };
          let upsertRes = await sb.from('categories').upsert([upsertPayload]).select();
          if (upsertRes.error && (upsertRes.error.code === '42703' || String(upsertRes.error.message || '').includes('image') || String(upsertRes.error.message || '').includes('sort_order') || String(upsertRes.error.message || '').includes('corner_id'))) {
            if (String(upsertRes.error.message || '').includes('image')) delete upsertPayload.image;
            if (upsertRes.error.code === '42703' || String(upsertRes.error.message || '').includes('sort_order')) delete upsertPayload.sort_order;
            if (upsertRes.error.code === '42703' || String(upsertRes.error.message || '').includes('corner_id')) delete upsertPayload.corner_id;
            if (Object.keys(upsertPayload).length > 1) {
              upsertRes = await sb.from('categories').upsert([upsertPayload]).select();
            } else {
              upsertRes = { data: [], error: null };
            }
          }
          if (upsertRes.error) throw upsertRes.error;
          data = upsertRes.data;
        }
        if (!data || data.length === 0) {
          return res.status(404).json({ error: `Category '${id}' not found in database to update` });
        }
        const catSlug = cleanUpdates.slug || data?.[0]?.slug || id;
        const safeId = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const safeSlug = String(catSlug || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const orClauses = [
          safeId ? `category.eq.${safeId}` : '',
          (safeSlug && safeSlug !== safeId) ? `category.eq.${safeSlug}` : ''
        ].filter(Boolean).join(',');
        if (cleanUpdates.name) {
          if (orClauses) {
            await sb.from('dishes')
              .update({ category_name: cleanUpdates.name })
              .or(orClauses);
          }
        }
        if (cleanUpdates.corner_id !== undefined && orClauses) {
          try {
            await sb.from('dishes')
              .update({ corner_id: cleanUpdates.corner_id })
              .or(orClauses);
          } catch {}
          try {
            const { data: catDishes } = await sb.from('dishes').select('id').or(orClauses);
            const dishIds = (catDishes || []).map(r => r?.id).filter(Boolean);
            if (dishIds.length > 0) {
              if (cleanUpdates.corner_id === null) {
                await sb.from('corner_dish_pricing').delete().in('dish_id', dishIds);
              } else {
                await sb.from('corner_dish_pricing').update({ corner_id: cleanUpdates.corner_id }).in('dish_id', dishIds);
              }
            }
          } catch {}
          invalidatePublicCornersCache();
        }
        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, data });
      }

      case 'reorder_categories':
      case 'reorder_dishes': {
        const table = action === 'reorder_categories' ? 'categories' : 'dishes';
        const cleanItems = sanitizeReorderItems(body.items);
        if (cleanItems.length === 0) {
          return res.status(400).json({ error: 'Valid non-empty items array is required' });
        }
        if (cleanItems.length > 500) {
          return res.status(400).json({ error: 'Too many items in reorder batch (max 500)' });
        }
        const orderMap = new Map(cleanItems.map(item => [item.id, item.sort_order]));
        const ids = cleanItems.map(item => item.id);
        const { data: existingRows, error: fetchErr } = await sb
          .from(table)
          .select('*')
          .in('id', ids);
        if (fetchErr) throw fetchErr;

        const rowsToUpsert = (Array.isArray(existingRows) ? existingRows : []).map(row => ({
          ...row,
          sort_order: orderMap.get(String(row.id))
        }));
        let updatedCount = 0;
        if (rowsToUpsert.length > 0) {
          const { data: upsertedRows, error: upsertErr } = await sb
            .from(table)
            .upsert(rowsToUpsert, { onConflict: 'id' })
            .select('id, sort_order');
          if (upsertErr) {
            if (isMissingColumnError(upsertErr)) {
              return res.status(400).json({ error: 'Menu ordering requires sort_order column (apply Migration 17 in Supabase)' });
            }
            throw upsertErr;
          }
          updatedCount = Array.isArray(upsertedRows) ? upsertedRows.length : rowsToUpsert.length;
        }
        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, updatedCount, items: cleanItems });
      }

      case 'delete_category': {
        const { id, catKey } = body;
        if (!id) return res.status(400).json({ error: 'Category ID is required' });
        const key = catKey || id;

        // Authoritative atomic database RPC cascade
        try {
          const rpcRes = await sb.rpc('delete_category_cascade', { p_category_id: id, p_category_key: key });
          if (!rpcRes.error) {
            if (rpcRes.data && rpcRes.data.success) {
              invalidatePublicMenuCache();
              return res.status(200).json({ success: true, method: 'rpc', ...rpcRes.data });
            }
            if (rpcRes.data && (rpcRes.data.not_found || !rpcRes.data.success)) {
              return res.status(404).json({ error: rpcRes.data.error || `Category '${id}' not found in database to delete` });
            }
          }
          const errMsg = String(rpcRes.error?.message || '').toLowerCase();
          const errCode = String(rpcRes.error?.code || '');
          if (errCode === 'PGRST202' || (errMsg.includes('function') && errMsg.includes('does not exist'))) {
            return res.status(503).json({
              error: 'Service Unavailable: Migration 11 (delete_category_cascade RPC) required for atomic category deletion'
            });
          }
          throw rpcRes.error;
        } catch (rpcErr) {
          const errMsg = String(rpcErr?.message || '').toLowerCase();
          const errCode = String(rpcErr?.code || '');
          if (errCode === 'PGRST202' || (errMsg.includes('function') && errMsg.includes('does not exist'))) {
            return res.status(503).json({
              error: 'Service Unavailable: Migration 11 (delete_category_cascade RPC) required for atomic category deletion'
            });
          }
          console.error('[AdminStore] delete_category RPC failure:', rpcErr?.message || rpcErr);
          throw rpcErr;
        }
      }

      case 'save_settings': {
        const hasPatchField = body.patch !== undefined;
        const isPatchMode = Boolean(hasPatchField && isPlainSettingsObject(body.patch));
        if (hasPatchField && !isPatchMode) {
          return res.status(400).json({ error: 'Settings patch must be a plain object' });
        }
        const rawIncoming = isPatchMode ? body.patch : body.settings;
        if (!isPlainSettingsObject(rawIncoming)) {
          return res.status(400).json({ error: 'Settings object is required' });
        }
        const cleanIncoming = stripUndefinedSettingsDeep(rawIncoming);
        if (!isPlainSettingsObject(cleanIncoming) || (isPatchMode && Object.keys(cleanIncoming).length === 0)) {
          return res.status(400).json({
            error: isPatchMode ? 'Settings patch must contain at least one field' : 'Settings object is required'
          });
        }

        // Always fetch existing live settings before writing; abort with 503 on transient DB failure.
        let existingSettings = null;
        try {
          const liveRead = await fetchLiveStoreSettingsForSave(sb);
          if (liveRead.error) {
            console.error('[AdminStore] Transient DB error reading existing settings before save_settings:', liveRead.error?.message || liveRead.error);
            return res.status(503).json({
              error: 'Service Unavailable: Could not load existing store settings before saving. Please retry.'
            });
          }
          existingSettings = isPlainSettingsObject(liveRead.settings) ? liveRead.settings : {};
        } catch (readErr) {
          console.error('[AdminStore] Exception reading existing settings before save_settings:', readErr?.message || readErr);
          return res.status(503).json({
            error: 'Service Unavailable: Could not load existing store settings before saving. Please retry.'
          });
        }

        let settings = isPatchMode
          ? deepMergeSettingsObjects(existingSettings, cleanIncoming)
          : { ...existingSettings, ...cleanIncoming };

        // Even in legacy body.settings mode, deep-merge partial payoutConfig sub-objects when activeMethod/method is absent.
        if (!isPatchMode && isPlainSettingsObject(cleanIncoming.payoutConfig) && isPlainSettingsObject(existingSettings.payoutConfig) && !cleanIncoming.payoutConfig.activeMethod && !cleanIncoming.payoutConfig.method) {
          settings.payoutConfig = deepMergeSettingsObjects(existingSettings.payoutConfig, cleanIncoming.payoutConfig);
        }

        if ((cleanIncoming.kitchenPrepMinMins !== undefined || cleanIncoming.kitchenPrepMaxMins !== undefined) && (settings.kitchenPrepMinMins !== undefined || settings.kitchenPrepMaxMins !== undefined)) {
          const parsedMin = parseOptionalPrepMins(settings.kitchenPrepMinMins, 0, 180);
          const minMins = parsedMin !== null ? parsedMin : 15;
          const parsedMax = parseOptionalPrepMins(settings.kitchenPrepMaxMins, 0, 240);
          const maxMins = parsedMax !== null
            ? Math.max(minMins, parsedMax)
            : (minMins === 0 ? 0 : Math.max(minMins, 20));
          settings.kitchenPrepMinMins = minMins;
          settings.kitchenPrepMaxMins = maxMins;
        }

        const isNonOwnerCaller = userRole !== 'owner';
        // Protect owner-managed payoutConfig, kmPayoutRate & Rider Testing Mode from non-owner callers
        if (isNonOwnerCaller) {
          for (const protectedKey of ['payoutConfig', 'kmPayoutRate', 'riderTestingModeEnabled', 'riderTestingModePinHmac']) {
            if (existingSettings[protectedKey] !== undefined) {
              settings[protectedKey] = existingSettings[protectedKey];
            } else {
              delete settings[protectedKey];
            }
          }
          delete settings.riderTestingModePin;
          delete settings.riderTestingModeIsMe;
        }

        // Always preserve server-owned corner maps and existing mainCornerImage unless explicitly updated
        if (isPlainSettingsObject(existingSettings.cornerPrepTimes)) {
          settings.cornerPrepTimes = existingSettings.cornerPrepTimes;
        }
        if (isPlainSettingsObject(existingSettings.cornerDistanceConfigs)) {
          settings.cornerDistanceConfigs = existingSettings.cornerDistanceConfigs;
        }
        if (existingSettings.mainCornerImage && !cleanIncoming.mainCornerImage) {
          settings.mainCornerImage = existingSettings.mainCornerImage;
        }

        // Optimistic concurrency / freshness guard: prevent uninitialized DEFAULT_SETTINGS blobs
        // from reverting customized live payoutConfig or delivery rules when allowOverwriteDefaults !== true.
        const allowOverwriteDefaults = body.allowOverwriteDefaults === true;
        const hasExplicitPayoutPatch = isPatchMode && Object.prototype.hasOwnProperty.call(cleanIncoming, 'payoutConfig');
        if (!allowOverwriteDefaults) {
          if (!hasExplicitPayoutPatch &&
              cleanIncoming.payoutConfig !== undefined &&
              isCustomizedPayoutConfig(existingSettings.payoutConfig) &&
              looksLikeDefaultPayoutConfig(cleanIncoming.payoutConfig)) {
            settings.payoutConfig = existingSettings.payoutConfig;
            if (existingSettings.kmPayoutRate !== undefined &&
                (cleanIncoming.kmPayoutRate === undefined || Number(cleanIncoming.kmPayoutRate) === 30 || Number(cleanIncoming.kmPayoutRate) === 15)) {
              settings.kmPayoutRate = existingSettings.kmPayoutRate;
            }
          }
          if (!isPatchMode && looksLikeUninitializedDefaultDeliveryRules(cleanIncoming) && hasCustomizedDeliveryRules(existingSettings)) {
            for (const key of Object.keys(DELIVERY_RULE_DEFAULTS_GUARD)) {
              if (existingSettings[key] !== undefined) {
                settings[key] = existingSettings[key];
              }
            }
          }
          if (!isPatchMode && looksLikeFullDefaultSettingsBlob(cleanIncoming)) {
            for (const [key, defVal] of Object.entries(EXTRA_DEFAULT_SETTINGS_GUARD)) {
              if (existingSettings[key] !== undefined && cleanIncoming[key] !== undefined) {
                const inVal = typeof defVal === 'number'
                  ? Number(cleanIncoming[key])
                  : (typeof defVal === 'boolean' ? Boolean(cleanIncoming[key]) : cleanIncoming[key]);
                if (inVal === defVal) {
                  settings[key] = existingSettings[key];
                }
              }
            }
          }
        }

        let ownerTestingPinForResponse = undefined;
        if (!isNonOwnerCaller) {
          const ownerSentTestingEnabled = Object.prototype.hasOwnProperty.call(cleanIncoming, 'riderTestingModeEnabled');
          const ownerSentTestingPin = Object.prototype.hasOwnProperty.call(cleanIncoming, 'riderTestingModePin');
          let nextTestingHmac = (typeof existingSettings.riderTestingModePinHmac === 'string' && existingSettings.riderTestingModePinHmac.trim())
            ? existingSettings.riderTestingModePinHmac.trim()
            : null;
          let nextTestingEnabled = Boolean(existingSettings.riderTestingModeEnabled && nextTestingHmac);

          if (ownerSentTestingPin) {
            const rawPin = cleanIncoming.riderTestingModePin;
            const trimmedPin = (rawPin === null || rawPin === undefined) ? '' : String(rawPin).trim();
            if (!trimmedPin) {
              nextTestingHmac = null;
              nextTestingEnabled = false;
              ownerTestingPinForResponse = null;
            } else {
              if (!/^\d{4,6}$/.test(trimmedPin)) {
                return res.status(400).json({ error: 'Invalid test rider PIN format' });
              }
              const { data: riderRow, error: riderErr } = await sb
                .from('riders')
                .select('pin, status')
                .eq('pin', trimmedPin)
                .maybeSingle();
              if (riderErr) throw riderErr;
              if (!riderRow) {
                return res.status(400).json({ error: 'Selected test rider was not found' });
              }
              if (riderRow.status === 'inactive') {
                return res.status(400).json({ error: 'Deactivated riders cannot be selected for Testing Mode' });
              }
              nextTestingHmac = computeTestingRiderHmac(trimmedPin);
              ownerTestingPinForResponse = trimmedPin;
            }
          }

          if (ownerSentTestingEnabled) {
            const isStaleDefaultReset = Boolean(
              !isPatchMode &&
              !allowOverwriteDefaults &&
              !ownerSentTestingPin &&
              cleanIncoming.riderTestingModeEnabled === false &&
              existingSettings.riderTestingModeEnabled === true &&
              looksLikeFullDefaultSettingsBlob(cleanIncoming)
            );
            if (!isStaleDefaultReset) {
              nextTestingEnabled = Boolean(cleanIncoming.riderTestingModeEnabled);
            }
          }

          if (nextTestingEnabled) {
            if (!nextTestingHmac) {
              return res.status(400).json({ error: 'Select a delivery rider before enabling Testing Mode' });
            }
            if ((ownerSentTestingEnabled || ownerSentTestingPin) && ownerTestingPinForResponse === undefined) {
              const resolvedExistingPin = await resolveTestingRiderPinFromDb(sb, nextTestingHmac, { bypassCache: isTestEnv });
              if (!resolvedExistingPin) {
                return res.status(400).json({ error: 'Selected test rider was not found or is deactivated' });
              }
              ownerTestingPinForResponse = resolvedExistingPin;
            }
          }

          delete settings.riderTestingModePin;
          delete settings.riderTestingModeIsMe;
          if (nextTestingEnabled) {
            settings.riderTestingModeEnabled = true;
          } else {
            settings.riderTestingModeEnabled = false;
          }
          if (nextTestingHmac) {
            settings.riderTestingModePinHmac = nextTestingHmac;
          } else {
            delete settings.riderTestingModePinHmac;
          }
        }

        if (settings.codEnabled !== undefined) {
          settings.codEnabled = settings.codEnabled !== false;
        }

        const now = new Date().toISOString();
        const { data, error } = await sb.from('store_settings').upsert([
          { id: 'restaurant_config', settings, updated_at: now },
          { id: 'main_settings', settings, updated_at: now }
        ], { onConflict: 'id' }).select();
        if (error) throw error;
        invalidatePublicCornersCache();
        invalidateOrderActionMemoryCache({ invalidateSettings: true, preserveSyncOrders: true });
        invalidateKitchenStoreSettingsCache();
        invalidateAdminStoreSettingsCache();
        invalidateCheckoutSettingsCache();
        if (ownerTestingPinForResponse && settings.riderTestingModePinHmac && !isTestEnv) {
          resolvedTestingPinCache = {
            hmac: settings.riderTestingModePinHmac,
            pin: ownerTestingPinForResponse,
            resolvedAt: Date.now()
          };
        }
        const projectedSettings = await projectSettingsForCallerRole(settings, auth, sb, {
          ownerPinOverride: ownerTestingPinForResponse,
          bypassCache: isTestEnv
        });
        return res.status(200).json({ success: true, settings: projectedSettings, data });
      }

      case 'save_category_images': {
        const images = body.images;
        if (!images || typeof images !== 'object') {
          return res.status(400).json({ error: 'Images map is required' });
        }
        const now = new Date().toISOString();
        const { data, error } = await sb.from('store_settings').upsert([
          { id: 'category_images', settings: images, updated_at: now }
        ], { onConflict: 'id' }).select();
        if (error) throw error;
        invalidateAdminStoreSettingsCache();
        invalidatePublicMenuCache();
        return res.status(200).json({ success: true, data });
      }

      case 'list_riders': {
        const { data, error } = await sb
          .from('riders')
          .select('*')
          .order('created_at', { ascending: true });
        if (error) throw error;
        const rows = data || [];
        const safeRiders = rows.map(r => {
          if (userRole === 'owner') return r;
          const { pin, upi_vpa, bank_account_no, bank_ifsc, ...rest } = r;
          return { ...rest, pin_masked: true };
        });
        return res.status(200).json({ success: true, riders: safeRiders });
      }

      case 'save_rider': {
        const rawRider = body.rider;
        if (!rawRider || !rawRider.pin || !rawRider.name) {
          return res.status(400).json({ error: 'Valid rider payload (pin, name) is required' });
        }
        const pin = String(rawRider.pin).trim();
        const name = String(rawRider.name).trim();
        if (!/^\d{4,6}$/.test(pin)) {
          return res.status(400).json({ error: 'PIN must be 4 to 6 digits' });
        }

        const originalPin = body.originalPin ? String(body.originalPin).trim() : null;
        if (userRole === 'rider') {
          const authPin = String(auth.payload?.riderPin || '').trim();
          if (!authPin || authPin !== pin || (originalPin && originalPin !== pin)) {
            return res.status(403).json({ error: 'Forbidden: Riders can only update their own profile and cash handover state' });
          }
        }

        const lookupPin = (originalPin && originalPin !== pin) ? originalPin : pin;
        const { data: existingRow } = await sb
          .from('riders')
          .select('*')
          .eq('pin', lookupPin)
          .maybeSingle();

        if (userRole === 'rider' && !existingRow) {
          return res.status(404).json({ error: 'Rider profile not found' });
        }

        if (userRole !== 'rider' && (!existingRow || existingRow.pin !== pin)) {
          if (getPinRole(pin)) {
            return res.status(409).json({ error: 'PIN conflicts with Main Kitchen or Owner PIN' });
          }
          const { data: cornerPins, error: cpErr } = await sb.from('corners').select('id, pin_hash, pin_salt');
          if (cpErr && cpErr.code !== '42P01' && !String(cpErr.message || '').includes('does not exist')) {
            throw cpErr;
          }
          const hasCornerPinCollision = (cornerPins || []).some(c =>
            c.pin_hash && verifyCornerPinHash(pin, c.pin_salt || '', c.pin_hash)
          );
          if (hasCornerPinCollision) {
            return res.status(409).json({ error: 'PIN already assigned to a food corner' });
          }
        }

        if (userRole !== 'rider' && originalPin && originalPin !== pin) {
          await sb.from('orders')
            .update({ assigned_rider_pin: pin, assigned_rider_name: name })
            .eq('assigned_rider_pin', originalPin);
          await sb.from('riders').delete().eq('pin', originalPin);
          invalidateOrderActionMemoryCache();
          invalidateRiderDutyCache(originalPin);
        } else if (userRole !== 'rider' && existingRow && existingRow.name !== name) {
          await sb.from('orders')
            .update({ assigned_rider_name: name })
            .eq('assigned_rider_pin', pin);
          invalidateOrderActionMemoryCache();
        }

        let maxActiveOrders;
        let sanitizedRider;
        if (userRole === 'rider') {
          // Strict least-privilege: riders can only edit personal contact/vehicle/payout-destination & handover request fields
          maxActiveOrders = Math.max(1, Math.min(4, Number(existingRow.max_active_orders) || 1));
          sanitizedRider = {
            pin,
            id: existingRow.id || `rider-${pin}`,
            name: existingRow.name || name,
            phone: rawRider.phone ? String(rawRider.phone).trim() : (existingRow.phone || ''),
            vehicle: rawRider.vehicle ? String(rawRider.vehicle).trim() : (existingRow.vehicle || 'Bike'),
            status: existingRow.status === 'inactive' ? 'inactive' : (['online', 'offline'].includes(rawRider.status) ? rawRider.status : (existingRow.status || 'online')),
            avatar: rawRider.avatar || existingRow.avatar || '🏍️',
            avatar_img: rawRider.avatarImg || rawRider.avatar_img || existingRow.avatar_img || '/api/r2-image?key=profile%2Fmale%2F3D_Cowboy_Male_Avatar_Icon___Minimalist_Round_Profile_Picture-removebg-preview.png',
            earnings: Number(existingRow.earnings) || 0,
            trips: Number(existingRow.trips) || 0,
            upi_vpa: (rawRider.upiVpa !== undefined || rawRider.upi_vpa !== undefined) ? (rawRider.upiVpa || rawRider.upi_vpa || null) : (existingRow.upi_vpa ?? null),
            bank_account_no: (rawRider.bankAccountNo !== undefined || rawRider.bank_account_no !== undefined) ? (rawRider.bankAccountNo || rawRider.bank_account_no || null) : (existingRow.bank_account_no ?? null),
            bank_ifsc: (rawRider.bankIfsc !== undefined || rawRider.bank_ifsc !== undefined) ? (rawRider.bankIfsc || rawRider.bank_ifsc || null) : (existingRow.bank_ifsc ?? null),
            payout_method_pref: rawRider.payoutMethodPref || rawRider.payout_method_pref || existingRow.payout_method_pref || 'cash',
            max_active_orders: maxActiveOrders,
            cash_settled_at: existingRow.cash_settled_at ?? null,
            payout_paid_at: existingRow.payout_paid_at ?? null,
            payout_amount_paid: Number(existingRow.payout_amount_paid) || 0,
            cash_handover_status: (rawRider.cashHandoverStatus !== undefined || rawRider.cash_handover_status !== undefined) ? (rawRider.cashHandoverStatus ?? rawRider.cash_handover_status) : (existingRow.cash_handover_status ?? null),
            cash_handover_amount: (rawRider.cashHandoverAmount !== undefined || rawRider.cash_handover_amount !== undefined) ? (Number(rawRider.cashHandoverAmount ?? rawRider.cash_handover_amount) || 0) : (Number(existingRow.cash_handover_amount) || 0),
            cash_handover_requested_at: (rawRider.cashHandoverRequestedAt !== undefined || rawRider.cash_handover_requested_at !== undefined) ? (rawRider.cashHandoverRequestedAt ?? rawRider.cash_handover_requested_at) : (existingRow.cash_handover_requested_at ?? null)
          };
        } else {
          maxActiveOrders = Math.max(1, Math.min(4, Number(rawRider.maxActiveOrders ?? rawRider.max_active_orders ?? existingRow?.max_active_orders) || 1));
          sanitizedRider = {
            pin,
            id: rawRider.id || existingRow?.id || `rider-${pin}`,
            name,
            phone: rawRider.phone ? String(rawRider.phone).trim() : (existingRow?.phone || ''),
            vehicle: rawRider.vehicle ? String(rawRider.vehicle).trim() : (existingRow?.vehicle || 'Bike'),
            status: ['online', 'offline', 'inactive'].includes(rawRider.status) ? rawRider.status : (existingRow?.status || 'online'),
            avatar: rawRider.avatar || existingRow?.avatar || '🏍️',
            avatar_img: rawRider.avatarImg || rawRider.avatar_img || existingRow?.avatar_img || '/api/r2-image?key=profile%2Fmale%2F3D_Cowboy_Male_Avatar_Icon___Minimalist_Round_Profile_Picture-removebg-preview.png',
            earnings: rawRider.earnings !== undefined ? (Number(rawRider.earnings) || 0) : (Number(existingRow?.earnings) || 0),
            trips: rawRider.trips !== undefined ? (Number(rawRider.trips) || 0) : (Number(existingRow?.trips) || 0),
            upi_vpa: (rawRider.upiVpa !== undefined || rawRider.upi_vpa !== undefined) ? (rawRider.upiVpa || rawRider.upi_vpa || null) : (existingRow?.upi_vpa ?? null),
            bank_account_no: (rawRider.bankAccountNo !== undefined || rawRider.bank_account_no !== undefined) ? (rawRider.bankAccountNo || rawRider.bank_account_no || null) : (existingRow?.bank_account_no ?? null),
            bank_ifsc: (rawRider.bankIfsc !== undefined || rawRider.bank_ifsc !== undefined) ? (rawRider.bankIfsc || rawRider.bank_ifsc || null) : (existingRow?.bank_ifsc ?? null),
            payout_method_pref: rawRider.payoutMethodPref || rawRider.payout_method_pref || existingRow?.payout_method_pref || 'cash',
            max_active_orders: maxActiveOrders,
            cash_settled_at: rawRider.cashSettledAt ?? rawRider.cash_settled_at ?? (rawRider.cashSettledAt === null || rawRider.cash_settled_at === null ? null : (existingRow?.cash_settled_at ?? null)),
            payout_paid_at: rawRider.payoutPaidAt ?? rawRider.payout_paid_at ?? (rawRider.payoutPaidAt === null || rawRider.payout_paid_at === null ? null : (existingRow?.payout_paid_at ?? null)),
            payout_amount_paid: Number(rawRider.payoutAmountPaid ?? rawRider.payout_amount_paid) || ((rawRider.payoutAmountPaid !== undefined || rawRider.payout_amount_paid !== undefined) ? 0 : (Number(existingRow?.payout_amount_paid) || 0)),
            cash_handover_status: (rawRider.cashHandoverStatus !== undefined || rawRider.cash_handover_status !== undefined) ? (rawRider.cashHandoverStatus ?? rawRider.cash_handover_status) : (existingRow?.cash_handover_status ?? null),
            cash_handover_amount: (rawRider.cashHandoverAmount !== undefined || rawRider.cash_handover_amount !== undefined) ? (Number(rawRider.cashHandoverAmount ?? rawRider.cash_handover_amount) || 0) : (Number(existingRow?.cash_handover_amount) || 0),
            cash_handover_requested_at: (rawRider.cashHandoverRequestedAt !== undefined || rawRider.cash_handover_requested_at !== undefined) ? (rawRider.cashHandoverRequestedAt ?? rawRider.cash_handover_requested_at) : (existingRow?.cash_handover_requested_at ?? null)
          };
        }

        let { data, error } = await sb
          .from('riders')
          .upsert([sanitizedRider], { onConflict: 'pin' })
          .select();
        if (error && (error.code === '42703' || String(error.message || '').includes('max_active_orders') || String(error.message || '').includes('column'))) {
          const { max_active_orders: _omit, ...fallbackRider } = sanitizedRider;
          const retryRes = await sb
            .from('riders')
            .upsert([fallbackRider], { onConflict: 'pin' })
            .select();
          data = retryRes.data;
          error = retryRes.error;
        }
        if (error) throw error;
        const returnRider = {
          ...(data && data.length > 0 ? data[0] : sanitizedRider),
          max_active_orders: (data && data[0]?.max_active_orders) ?? maxActiveOrders,
          maxActiveOrders: (data && data[0]?.max_active_orders) ?? maxActiveOrders,
          cashHandoverStatus: sanitizedRider.cash_handover_status,
          cashHandoverAmount: sanitizedRider.cash_handover_amount,
          cashHandoverRequestedAt: sanitizedRider.cash_handover_requested_at
        };
        const ordersChangedOnRider = Boolean(
          userRole !== 'rider' &&
          ((originalPin && originalPin !== pin) || (existingRow && existingRow.name !== name))
        );
        if (userRole !== 'rider' && ((originalPin && originalPin !== pin) || sanitizedRider.status === 'inactive')) {
          await syncTestingModeOnRiderMutation(sb, {
            oldPin: originalPin || pin,
            newPin: pin,
            newStatus: sanitizedRider.status
          });
        }
        invalidateOrderActionMemoryCache(ordersChangedOnRider ? {} : { preserveSyncOrders: true });
        invalidateRidersListCache();
        if (originalPin && originalPin !== pin) {
          invalidateRiderDutyCache(originalPin);
        }
        invalidateRiderDutyCache(pin);
        return res.status(200).json({ success: true, rider: returnRider });
      }

      case 'delete_rider': {
        const pin = String(body.pin || '').trim();
        if (!pin) {
          return res.status(400).json({ error: 'Rider PIN is required' });
        }
        const { error } = await sb.from('riders').delete().eq('pin', pin);
        if (error) throw error;
        await syncTestingModeOnRiderMutation(sb, { oldPin: pin, deleted: true });
        invalidateOrderActionMemoryCache({ preserveSyncOrders: true });
        invalidateRidersListCache();
        invalidateRiderDutyCache(pin);
        return res.status(200).json({ success: true, pin });
      }

      case 'toggle_rider_status': {
        const pin = String(body.pin || '').trim();
        const status = String(body.status || '').trim();
        if (!pin || !['online', 'offline', 'inactive'].includes(status)) {
          return res.status(400).json({ error: 'Valid pin and status (online, offline, inactive) are required' });
        }
        const { data, error } = await sb.from('riders').update({ status }).eq('pin', pin).select();
        if (error) throw error;
        if (status === 'inactive') {
          await syncTestingModeOnRiderMutation(sb, { oldPin: pin, newStatus: 'inactive' });
        }
        invalidateOrderActionMemoryCache({ preserveSyncOrders: true });
        invalidateRidersListCache();
        invalidateRiderDutyCache(pin);
        return res.status(200).json({ success: true, rider: data && data.length > 0 ? data[0] : null });
      }

      case 'clear_orders': {
        const { data, error } = await sb.rpc('clear_all_orders');
        if (error) {
          // Fallback if RPC is blocked: cancel all active orders
          await sb.from('orders').update({
            status: 'cancelled',
            status_label: 'Cancelled',
            step_index: -1,
            cancellation_reason: 'Cleared by restaurant owner'
          }).in('status', ['pending', 'accepted', 'cooking', 'ready_for_pickup', 'on_the_way']);
        }
        invalidateOrderActionMemoryCache();
        invalidateKitchenPollCache();
        invalidateRidersListCache();
        invalidateCornerDeliveredOrdersCache();
        return res.status(200).json({ success: true, message: 'All orders cleared successfully', deletedCount: data || 0 });
      }

      case 'list_corners': {
        const { data: cornersRows, error: cornersErr } = await sb
          .from('corners')
          .select('*')
          .order('sort_order', { ascending: true })
          .order('created_at', { ascending: true });
        if (cornersErr) {
          if (cornersErr.code === '42P01' || String(cornersErr.message || '').includes('does not exist')) {
            return res.status(200).json({ success: true, corners: [], pricingRows: [] });
          }
          throw cornersErr;
        }
        let pricingRows = [];
        let cornerPrepTimes = null;
        let cornerDistanceConfigs = null;
        try {
          const [{ data: pRows }, { data: cfgRow }] = await Promise.all([
            sb.from('corner_dish_pricing').select('*'),
            sb.from('store_settings').select('settings').eq('id', 'restaurant_config').maybeSingle()
          ]);
          if (Array.isArray(pRows)) pricingRows = pRows;
          if (cfgRow?.settings?.cornerPrepTimes && typeof cfgRow.settings.cornerPrepTimes === 'object') {
            cornerPrepTimes = cfgRow.settings.cornerPrepTimes;
          }
          if (cfgRow?.settings?.cornerDistanceConfigs && typeof cfgRow.settings.cornerDistanceConfigs === 'object') {
            cornerDistanceConfigs = cfgRow.settings.cornerDistanceConfigs;
          }
        } catch {}
        const safeCorners = applyCornerDistanceConfigsMap(
          applyCornerPrepTimesMap(cornersRows || [], cornerPrepTimes),
          cornerDistanceConfigs
        ).map(row => ({
          ...normalizeCornerRecord(row),
          hasPin: Boolean(row.pin_hash)
        }));
        return res.status(200).json({ success: true, corners: safeCorners, pricingRows });
      }

      case 'save_corner': {
        const rawCorner = body.corner;
        const clean = sanitizeCornerInput(rawCorner);
        if (!clean) {
          return res.status(400).json({ error: 'Valid corner payload (id, name) is required' });
        }
        const { data: existingCorner } = await sb
          .from('corners')
          .select('id, pin_hash, pin_salt')
          .eq('id', clean.id)
          .maybeSingle();

        let pinHash = existingCorner?.pin_hash ?? null;
        let pinSalt = existingCorner?.pin_salt ?? null;
        const rawPin = rawCorner?.pin !== undefined && rawCorner?.pin !== null ? String(rawCorner.pin).trim() : '';

        if (clean.corner_type === 'personal' || rawCorner?.clearPin === true) {
          pinHash = null;
          pinSalt = null;
        } else if (rawPin) {
          if (!/^\d{4,6}$/.test(rawPin)) {
            return res.status(400).json({ error: 'Corner PIN must be 4 to 6 digits' });
          }
          if (getPinRole(rawPin)) {
            return res.status(409).json({ error: 'PIN conflicts with Main Kitchen or Owner PIN' });
          }
          const { data: riderMatch } = await sb.from('riders').select('pin').eq('pin', rawPin).maybeSingle();
          if (riderMatch) {
            return res.status(409).json({ error: 'PIN is already assigned to a delivery rider' });
          }
          const { data: otherCorners } = await sb.from('corners').select('id, pin_hash, pin_salt').neq('id', clean.id);
          const collision = (otherCorners || []).some(c => c.pin_hash && verifyCornerPinHash(rawPin, c.pin_salt || '', c.pin_hash));
          if (collision) {
            return res.status(409).json({ error: 'PIN already assigned to another corner' });
          }
          pinSalt = generateCornerPinSalt();
          pinHash = hashCornerPin(rawPin, pinSalt);
        }

        const nowIso = new Date().toISOString();
        const upsertRow = {
          ...clean,
          pin_hash: pinHash,
          pin_salt: pinSalt,
          updated_at: nowIso
        };
        let { data: savedRow, error: saveErr } = await sb
          .from('corners')
          .upsert([upsertRow], { onConflict: 'id' })
          .select()
          .single();
        if (saveErr && isMissingColumnError(saveErr)) {
          delete upsertRow.prep_min_mins;
          delete upsertRow.prep_max_mins;
          delete upsertRow.custom_delivery_rules_enabled;
          delete upsertRow.delivery_base_radius_km;
          delete upsertRow.delivery_max_radius_km;
          delete upsertRow.delivery_extra_per_km_fee;
          delete upsertRow.cod_distance_limit_enabled;
          delete upsertRow.cod_max_distance_km;
          const retrySave = await sb
            .from('corners')
            .upsert([upsertRow], { onConflict: 'id' })
            .select()
            .single();
          savedRow = retrySave.data;
          saveErr = retrySave.error;
        }
        if (saveErr) throw saveErr;
        await syncCornerPrepTimeInSettings(sb, clean.id, clean.prep_min_mins, clean.prep_max_mins);
        await syncCornerDistanceConfigInSettings(sb, clean.id, clean);
        const prepEnriched = applyCornerPrepTimesMap(
          [{ ...savedRow }],
          clean.prep_min_mins !== null || clean.prep_max_mins !== null
            ? { [clean.id]: { minMins: clean.prep_min_mins, maxMins: clean.prep_max_mins } }
            : null
        )[0] || savedRow;
        const enrichedSavedRow = applyCornerDistanceConfigsMap(
          [prepEnriched],
          clean.custom_delivery_rules_enabled
            ? {
                [clean.id]: {
                  customDeliveryRulesEnabled: true,
                  deliveryBaseRadiusKm: clean.delivery_base_radius_km,
                  deliveryMaxRadiusKm: clean.delivery_max_radius_km,
                  deliveryExtraPerKmFee: clean.delivery_extra_per_km_fee,
                  codDistanceLimitEnabled: Boolean(clean.cod_distance_limit_enabled),
                  codMaxDistanceKm: clean.cod_max_distance_km
                }
              }
            : null
        )[0] || prepEnriched;
        invalidatePublicCornersCache();
        invalidateAdminStoreSettingsCache();
        invalidateCheckoutSettingsCache();
        invalidateKitchenPollCache({ invalidateSettings: true, preserveSyncOrders: true });
        await bumpCornerStateVersion(null, null, clean.id);
        return res.status(200).json({
          success: true,
          corner: { ...normalizeCornerRecord(enrichedSavedRow), hasPin: Boolean(savedRow.pin_hash) }
        });
      }

      case 'delete_corner': {
        const cleanCid = String(body.id || '').trim().toLowerCase();
        if (!cleanCid) return res.status(400).json({ error: 'Corner ID is required' });
        try { await sb.from('dishes').update({ corner_id: null }).eq('corner_id', cleanCid); } catch {}
        try { await sb.from('categories').update({ corner_id: null }).eq('corner_id', cleanCid); } catch {}
        try { await sb.from('corner_dish_pricing').delete().eq('corner_id', cleanCid); } catch {}
        await syncCornerPrepTimeInSettings(sb, cleanCid, null, null);
        await syncCornerDistanceConfigInSettings(sb, cleanCid, null);
        const { error: delErr } = await sb.from('corners').delete().eq('id', cleanCid);
        if (delErr) throw delErr;
        invalidatePublicCornersCache();
        invalidatePublicMenuCache();
        invalidateAdminStoreSettingsCache();
        invalidateCheckoutSettingsCache();
        invalidateKitchenPollCache({ invalidateSettings: true, preserveSyncOrders: true });
        return res.status(200).json({ success: true, id: cleanCid });
      }

      case 'save_corner_item_cuts': {
        const rawItems = Array.isArray(body.items) ? body.items : (body.dishId ? [body] : []);
        if (rawItems.length === 0) {
          return res.status(400).json({ error: 'At least one item pricing entry is required' });
        }
        const nowIso = new Date().toISOString();
        const touchedCorners = new Set();
        const results = [];
        for (const it of rawItems) {
          const dishId = String(it.dishId ?? it.dish_id ?? '').trim();
          const cornerId = String(it.cornerId ?? it.corner_id ?? '').trim().toLowerCase();
          if (!dishId || !cornerId) continue;
          touchedCorners.add(cornerId);
          const rawCuts = it.portionCuts || it.portion_cuts || it.portions || null;
          let nextPortionVariants = null;
          if (rawCuts && typeof rawCuts === 'object' && (rawCuts.half || rawCuts.full)) {
            let existingDish = null;
            try {
              const { data: dRow } = await sb
                .from('dishes')
                .select('id, corner_id, price, portion_variants')
                .eq('id', dishId)
                .maybeSingle();
              if (dRow) existingDish = dRow;
            } catch {}
            nextPortionVariants = applyCornerCutsToPortionVariants(
              existingDish?.portion_variants ?? it.portionVariants ?? it.portion_variants,
              rawCuts
            );
          }
          const fullPortion = nextPortionVariants?.portions?.find(p => p.key === 'full') || null;
          const cornerPrice = fullPortion && fullPortion.cornerPrice !== undefined
            ? fullPortion.cornerPrice
            : Math.max(0, Math.round(Number(it.cornerPrice ?? it.corner_price ?? 0) || 0));
          const ownerMarkup = fullPortion && fullPortion.ownerMarkup !== undefined
            ? fullPortion.ownerMarkup
            : Math.max(0, Math.round(Number(it.ownerMarkup ?? it.owner_markup ?? 0) || 0));
          const customerPrice = cornerPrice + ownerMarkup;
          const { error: pErr } = await sb.from('corner_dish_pricing').upsert([{
            dish_id: dishId,
            corner_id: cornerId,
            corner_price: cornerPrice,
            owner_markup: ownerMarkup,
            updated_at: nowIso
          }], { onConflict: 'dish_id' });
          if (pErr) throw pErr;
          const dishUpdates = nextPortionVariants
            ? { price: customerPrice, portion_variants: nextPortionVariants }
            : { price: customerPrice };
          let { error: dErr } = await sb.from('dishes').update(dishUpdates).eq('id', dishId);
          if (dErr && nextPortionVariants && isMissingColumnError(dErr) && String(dErr.message || '').includes('portion_variants')) {
            const retry = await sb.from('dishes').update({ price: customerPrice }).eq('id', dishId);
            dErr = retry.error;
          }
          if (dErr) throw dErr;
          results.push({
            dish_id: dishId,
            corner_id: cornerId,
            corner_price: cornerPrice,
            owner_markup: ownerMarkup,
            customer_price: customerPrice,
            ...(nextPortionVariants ? { portion_variants: nextPortionVariants } : {})
          });
        }
        invalidatePublicMenuCache();
        for (const cid of touchedCorners) {
          await bumpCornerStateVersion(null, null, cid);
        }
        return res.status(200).json({ success: true, items: results });
      }

      case 'corner_get_portal_data': {
        const scope = resolveCornerScopeId(body, auth, userRole);
        if (scope.error) return res.status(scope.status).json({ error: scope.error });
        const { data: cornerRow, error: cErr } = await sb.from('corners').select('*').eq('id', scope.cornerId).maybeSingle();
        if (cErr) throw cErr;
        if (!cornerRow) return res.status(404).json({ error: 'Corner not found' });
        if (cornerRow.corner_type !== 'outside') {
          return res.status(403).json({ error: 'Personal corners do not have an external vendor portal' });
        }
        const [
          { data: rawDishes, error: dErr },
          { data: pricingRows },
          { data: rawCats },
          settingsRes,
          payoutsRes,
          ordersRes
        ] = await Promise.all([
          sb.from('dishes').select('*').eq('corner_id', scope.cornerId).order('sort_order', { ascending: true }),
          sb.from('corner_dish_pricing').select('dish_id, corner_id, corner_price').eq('corner_id', scope.cornerId),
          sb.from('categories').select('id, name, emoji, slug, corner_id, sort_order').eq('corner_id', scope.cornerId).order('sort_order', { ascending: true }),
          sb.from('store_settings').select('settings').eq('id', 'restaurant_config').maybeSingle(),
          sb.from('corner_payouts').select('id, corner_id, period_from, period_to, order_ids, order_count, item_count, corner_gross_sales, coupon_deduction, net_corner_share, software_fee, net_paid, payment_method, notes, paid_at').eq('corner_id', scope.cornerId).order('paid_at', { ascending: false }).limit(100),
          getDeliveredOrdersForCornerLedger(sb)
        ]);
        if (dErr) throw dErr;
        let rawSettings = settingsRes?.data?.settings;
        if (!rawSettings || typeof rawSettings !== 'object') {
          try {
            const { data: mainSet } = await sb.from('store_settings').select('settings').eq('id', 'main_settings').maybeSingle();
            if (mainSet?.settings && typeof mainSet.settings === 'object') rawSettings = mainSet.settings;
          } catch {}
        }
        const storeRules = sanitizeStoreRulesForCorner(rawSettings || {});
        const prepMergedRow = applyCornerPrepTimesMap([cornerRow], rawSettings?.cornerPrepTimes)[0] || cornerRow;
        const mergedCornerRow = applyCornerDistanceConfigsMap([prepMergedRow], rawSettings?.cornerDistanceConfigs)[0] || prepMergedRow;
        const ledger = buildCornerPartnerLedger(
          Array.isArray(ordersRes?.data) ? ordersRes.data : [],
          mergedCornerRow,
          pricingRows || [],
          Array.isArray(payoutsRes?.data) ? payoutsRes.data : []
        );
        const todayKey = getOperationalDayKey();
        const effectiveDishes = (rawDishes || []).map(d => ({
          ...d,
          in_stock: resolveEffectiveDishInStock(d, rawSettings || null)
        }));
        const dishes = buildCornerPortalDishes(effectiveDishes, pricingRows || [], scope.cornerId);
        return res.status(200).json({
          success: true,
          corner: toCornerPartnerProfile(mergedCornerRow),
          dishes,
          categories: rawCats || [],
          storeRules,
          ledger,
          operationalDayKey: todayKey
        });
      }

      case 'corner_toggle_open': {
        const scope = resolveCornerScopeId(body, auth, userRole);
        if (scope.error) return res.status(scope.status).json({ error: scope.error });
        const { data: cornerRow, error: cErr } = await sb.from('corners').select('*').eq('id', scope.cornerId).maybeSingle();
        if (cErr) throw cErr;
        if (!cornerRow) return res.status(404).json({ error: 'Corner not found' });
        if (cornerRow.is_enabled_by_kitchen === false) {
          return res.status(403).json({
            error: 'This corner is locked OFF by Savera Main Kitchen. Contact Main Kitchen to re-enable.',
            lockedByKitchen: true
          });
        }
        const isOpen = Boolean(body.isOpen ?? body.is_open_by_corner);
        const { data: updated, error: uErr } = await sb
          .from('corners')
          .update({ is_open_by_corner: isOpen, updated_at: new Date().toISOString() })
          .eq('id', scope.cornerId)
          .select()
          .single();
        if (uErr) throw uErr;
        let enrichedUpdated = updated;
        if (updated && (updated.prep_min_mins === undefined || updated.custom_delivery_rules_enabled === undefined)) {
          try {
            const { data: cfgRow } = await sb.from('store_settings').select('settings').eq('id', 'restaurant_config').maybeSingle();
            const prepEnriched = applyCornerPrepTimesMap([updated], cfgRow?.settings?.cornerPrepTimes)[0] || updated;
            enrichedUpdated = applyCornerDistanceConfigsMap([prepEnriched], cfgRow?.settings?.cornerDistanceConfigs)[0] || prepEnriched;
          } catch {}
        }
        invalidatePublicCornersCache();
        invalidateKitchenPollCache({ invalidateSettings: true, preserveSyncOrders: true });
        await bumpCornerStateVersion(null, null, scope.cornerId);
        return res.status(200).json({ success: true, corner: toCornerPartnerProfile(enrichedUpdated) });
      }

      case 'corner_toggle_stock': {
        const scope = resolveCornerScopeId(body, auth, userRole);
        if (scope.error) return res.status(scope.status).json({ error: scope.error });
        const dishId = String(body.id || '').trim();
        if (!dishId) return res.status(400).json({ error: 'Dish ID is required' });
        const { data: existingDish, error: dErr } = await sb.from('dishes').select('*').eq('id', dishId).maybeSingle();
        if (dErr) throw dErr;
        if (!existingDish) return res.status(404).json({ error: 'Dish not found' });
        if (String(existingDish.corner_id || '').trim().toLowerCase() !== scope.cornerId) {
          return res.status(403).json({ error: 'Forbidden: Dish belongs to another kitchen or corner' });
        }
        const togglePatch = buildCornerStockTogglePatch(existingDish, body);
        let updateFields = { ...togglePatch.updateFields };

        let { data: updatedRows, error: uErr } = await sb
          .from('dishes')
          .update(updateFields)
          .eq('id', dishId)
          .select();
        if (uErr && (uErr.code === '42703' || isMissingColumnError(uErr) || String(uErr.message || '').includes('stock_out_mode') || String(uErr.message || '').includes('stock_out_date') || String(uErr.message || '').includes('portion_variants'))) {
          if (String(uErr.message || '').includes('portion_variants') && Object.prototype.hasOwnProperty.call(updateFields, 'portion_variants')) {
            delete updateFields.portion_variants;
            const retryPortion = await sb.from('dishes').update(updateFields).eq('id', dishId).select();
            updatedRows = retryPortion.data;
            uErr = retryPortion.error;
          }
          if (uErr && (uErr.code === '42703' || String(uErr.message || '').includes('stock_out_mode') || String(uErr.message || '').includes('stock_out_date'))) {
            const retry = await sb.from('dishes').update(togglePatch.fallbackFields).eq('id', dishId).select();
            updatedRows = retry.data;
            uErr = retry.error;
          }
        }
        if (uErr) throw uErr;
        invalidatePublicMenuCache();
        await bumpCornerStateVersion(null, null, scope.cornerId);
        return res.status(200).json({ success: true, dish: updatedRows?.[0] || { id: dishId, corner_id: scope.cornerId, ...updateFields } });
      }

      case 'list_corner_payouts': {
        const [{ data: cornersRows, error: cErr }, { data: pricingRows }, { data: payoutsRows }, { data: ordersRows, error: oErr }] = await Promise.all([
          sb.from('corners').select('*').order('sort_order', { ascending: true }),
          sb.from('corner_dish_pricing').select('*'),
          sb.from('corner_payouts').select('*').order('paid_at', { ascending: false }).limit(200),
          getDeliveredOrdersForCornerLedger(sb)
        ]);
        if (cErr && (cErr.code === '42P01' || String(cErr.message || '').includes('does not exist'))) {
          return res.status(200).json({ success: true, mainKitchenSummary: {}, corners: [] });
        }
        if (cErr) throw cErr;
        if (oErr) throw oErr;
        const ledger = computeCornerUnsettledAndLedger(ordersRows || [], cornersRows || [], pricingRows || [], payoutsRows || []);
        return res.status(200).json({ success: true, ...ledger, payouts: payoutsRows || [] });
      }

      case 'mark_corner_paid': {
        const cleanCid = String(body.cornerId || body.corner_id || '').trim().toLowerCase();
        if (!cleanCid) return res.status(400).json({ error: 'cornerId is required' });
        const rawFee = body.softwareFee ?? body.software_fee;

        const [{ data: cornersRows, error: cErr }, { data: pricingRows }, { data: payoutsRows }, { data: ordersRows, error: oErr }] = await Promise.all([
          sb.from('corners').select('*'),
          sb.from('corner_dish_pricing').select('*'),
          sb.from('corner_payouts').select('*'),
          getDeliveredOrdersForCornerLedger(sb, { bypassCache: true })
        ]);
        if (cErr) throw cErr;
        if (oErr) throw oErr;

        const ledger = computeCornerUnsettledAndLedger(ordersRows || [], cornersRows || [], pricingRows || [], payoutsRows || []);
        const st = ledger.corners.find(c => c.corner.id === cleanCid);
        if (!st || st.unsettledOrderCount === 0) {
          return res.status(400).json({ error: 'No unsettled delivered orders to mark paid for this corner' });
        }

        const softwareFee = (rawFee !== undefined && rawFee !== null && rawFee !== '')
          ? Math.max(0, Math.round(Number(rawFee) || 0))
          : Math.max(0, Math.round(Number(st.calculatedDailySoftwareFee ?? st.defaultSoftwareFee ?? 0) || 0));

        const matchedOrders = (ordersRows || []).filter(o => st.unsettledOrderIds.includes(o.id));
        const createdTimes = matchedOrders.map(o => Number(o.created_at) || 0).filter(Boolean);
        const periodFrom = createdTimes.length > 0 ? Math.min(...createdTimes) : Date.now();
        const periodTo = createdTimes.length > 0 ? Math.max(...createdTimes) : Date.now();
        const netPaid = Math.max(0, st.unsettledNetCornerShare - softwareFee);
        const payoutId = `cpay_${cleanCid}_${Date.now()}`;
        const paymentMethod = body.paymentMethod
          ? String(body.paymentMethod).trim().slice(0, 40)
          : (body.payment_method ? String(body.payment_method).trim().slice(0, 40) : 'manual');
        const payoutRefStr = body.payoutRef ? String(body.payoutRef).trim().slice(0, 80) : '';
        const rawNotes = body.notes ?? body.note;
        const notesStr = [payoutRefStr ? `Ref: ${payoutRefStr}` : '', rawNotes ? String(rawNotes).trim() : ''].filter(Boolean).join(' • ').slice(0, 240);

        const payoutPayload = {
          id: payoutId,
          corner_id: cleanCid,
          period_from: periodFrom,
          period_to: periodTo,
          order_ids: st.unsettledOrderIds,
          order_count: st.unsettledOrderCount,
          item_count: st.unsettledItemCount,
          corner_gross_sales: st.unsettledGrossSales,
          coupon_deduction: st.unsettledCouponDeduction,
          net_corner_share: st.unsettledNetCornerShare,
          owner_markup_earned: st.unsettledOwnerMarkup,
          software_fee: softwareFee,
          net_paid: netPaid,
          payment_method: paymentMethod,
          notes: notesStr,
          paid_by: auth.payload?.role || 'owner',
          paid_at: new Date().toISOString()
        };

        const { data: insertedPayout, error: pErr } = await sb.from('corner_payouts').insert([payoutPayload]).select().single();
        if (pErr) throw pErr;

        for (const order of matchedOrders) {
          const prevSettled = (order.settled_corners && typeof order.settled_corners === 'object') ? order.settled_corners : {};
          const nextSettled = { ...prevSettled, [cleanCid]: payoutId };
          const { error: updErr } = await sb.from('orders').update({ settled_corners: nextSettled }).eq('id', order.id);
          if (updErr) throw updErr;
        }

        invalidateOrderActionMemoryCache();
        invalidateCornerDeliveredOrdersCache();
        await bumpCornerStateVersion(null, null, cleanCid);
        const savedPayout = insertedPayout || payoutPayload;
        return res.status(200).json({
          success: true,
          payout: {
            ...savedPayout,
            gross_corner_sales: savedPayout.corner_gross_sales,
            coupon_deduction_corner: savedPayout.coupon_deduction
          },
          updatedOrderIds: st.unsettledOrderIds
        });
      }

      case 'settle_rider_cash': {
        const pin = String(body.riderPin || body.pin || '').trim();
        if (!pin) return res.status(400).json({ error: 'Rider PIN is required' });
        const settledAt = Number(body.settledAt) || Date.now();
        const updateFields = {
          cash_settled_at: settledAt,
          cash_handover_status: 'taken',
          cash_handover_amount: 0
        };
        const { data, error } = await sb.from('riders').update(updateFields).eq('pin', pin).select();
        if (error) throw error;
        invalidateRidersListCache();
        invalidateOrderActionMemoryCache();
        return res.status(200).json({ success: true, pin, settledAt, data });
      }

      case 'record_rider_payout': {
        const pin = String(body.riderPin || body.pin || '').trim();
        if (!pin) return res.status(400).json({ error: 'Rider PIN is required' });
        const paidAt = Number(body.paidAt) || Date.now();
        if (body.expectedLastPaidAt !== undefined && body.expectedLastPaidAt !== null) {
          const { data: existingRider, error: lookupErr } = await sb
            .from('riders')
            .select('pin, payout_paid_at')
            .eq('pin', pin)
            .maybeSingle();
          if (lookupErr) throw lookupErr;
          const existingPaidMs = Number(existingRider?.payout_paid_at) || 0;
          if (existingPaidMs > Number(body.expectedLastPaidAt)) {
            return res.status(409).json({
              error: 'Duplicate Payout Prevented',
              message: `Rider ${pin} payout was already updated in another session. Refresh to verify remaining balance.`
            });
          }
        }
        const updateFields = { payout_paid_at: paidAt };
        if (body.amount !== undefined) updateFields.payout_amount_paid = Number(body.amount) || 0;
        const rawMethod = String(body.payoutMethod || body.payout_method || '').trim().toLowerCase();
        if (rawMethod) {
          updateFields.payout_method_pref = (rawMethod === 'upi' || rawMethod === 'upi_direct')
            ? 'upi_direct'
            : (rawMethod === 'cashfree_upi' || rawMethod === 'cashfree' ? 'cashfree_upi' : 'cash');
        }
        const { data, error } = await sb.from('riders').update(updateFields).eq('pin', pin).select();
        if (error) throw error;
        invalidateRidersListCache();
        invalidateOrderActionMemoryCache();
        return res.status(200).json({ success: true, pin, paidAt, payoutMethod: updateFields.payout_method_pref || null, data });
      }

      case 'reset_defaults':
      case 'reset_business_data': {
        const { data, error } = await sb.rpc('clear_all_orders');
        if (error) {
          await sb.from('orders').update({
            status: 'cancelled',
            status_label: 'Cancelled',
            step_index: -1,
            cancellation_reason: 'Reset by restaurant owner'
          }).in('status', ['pending', 'accepted', 'cooking', 'ready_for_pickup', 'on_the_way']);
        }
        invalidateOrderActionMemoryCache();
        invalidateKitchenPollCache();
        invalidateKitchenStoreSettingsCache();
        invalidateAdminStoreSettingsCache();
        invalidatePublicMenuCache();
        invalidatePublicCornersCache();
        invalidateRidersListCache();
        invalidateCornerDeliveredOrdersCache();
        return res.status(200).json({ success: true, message: 'Store reset successfully', deletedCount: data || 0 });
      }

      case 'list_cod_blocks': {
        const result = await listCodBlocks(sb, { isTestEnv });
        return res.status(200).json({ success: true, ...result });
      }

      case 'block_customer_cod': {
        const result = await blockCustomerCod(sb, {
          phone: body.phone || body.customerPhone,
          userId: body.userId || body.user_id,
          customerName: body.customerName || body.customer_name,
          orderId: body.orderId || body.order_id,
          reason: body.reason,
          actorRole: userRole,
          isTestEnv
        });
        if (result.error) {
          return res.status(result.status || 400).json({ error: result.error, migrationRequired: Boolean(result.migrationRequired) });
        }
        return res.status(200).json({ success: true, block: result.block });
      }

      case 'unblock_customer_cod': {
        const result = await unblockCustomerCod(sb, {
          blockKey: body.blockKey || body.block_key,
          phone: body.phone || body.customerPhone,
          userId: body.userId || body.user_id,
          actorRole: userRole,
          isTestEnv
        });
        if (result.error) {
          return res.status(result.status || 400).json({ error: result.error, migrationRequired: Boolean(result.migrationRequired) });
        }
        return res.status(200).json({ success: true, ...result });
      }

      default:
        return res.status(400).json({ error: `Unknown action: ${action}` });
    }
  } catch (err) {
    console.error(`[AdminStore] Error executing ${action}:`, err.message);
    const isProd = process.env.NODE_ENV === 'production';
    return res.status(500).json({ error: err.message || (isProd ? 'Internal server error' : 'Failed to update store data') });
  }
}
