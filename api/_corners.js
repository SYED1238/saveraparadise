/**
 * Shared Corner Pricing, Stock, Offers, Delivery & PUBG Lobby Engine
 * Pure ES module with zero Node/platform built-ins so it runs identically across:
 * - Node / Vercel serverless APIs (api/*)
 * - Cloudflare Pages Functions (functions/api/*)
 * - Vite browser storefront & portals (dataService.js)
 */
import { normalizePortionVariants, resolveEffectivePortionsInStock } from './_portions.js';

export const RESTAURANT_ANCHOR = {
  lat: 12.7208891,
  lng: 77.2805103
};

export const IST_SHIFT_OFFSET_MS = 4.5 * 60 * 60 * 1000; // UTC+5:30 minus 1:00 AM IST boundary

export function getOperationalDayKey(refTime = Date.now()) {
  const num = Number(refTime);
  const safeMs = Number.isFinite(num) ? num : Date.now();
  return new Date(safeMs + IST_SHIFT_OFFSET_MS).toISOString().slice(0, 10);
}

export function normalizeOperationalDayKey(val) {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
}

/**
 * Resolves effective dish stock honoring 2-mode corner/dish stock-out:
 * - stockOutMode === 'today': auto-restocks the next operational day regardless of global setting
 * - stockOutMode === 'manual': stays out of stock across days until manually turned Stock On
 * - stockOutMode === null/empty: follows legacy settings.returnStockEveryDay behavior
 */
export function resolveEffectiveDishInStock(dish, settings = null, refTime = Date.now()) {
  if (!dish) return true;
  const rawInStock = dish.is_available !== false && dish.in_stock !== false && dish.inStock !== false;
  if (rawInStock) return true;

  const mode = String(dish.stockOutMode ?? dish.stock_out_mode ?? '').trim().toLowerCase();
  const todayKey = getOperationalDayKey(refTime);
  const outDay = normalizeOperationalDayKey(dish.stockOutDate ?? dish.stock_out_date);

  if (mode === 'manual') {
    return false;
  }
  if (mode === 'today') {
    return todayKey > (outDay || todayKey);
  }

  if (!settings || settings.returnStockEveryDay !== true) return false;
  const enabledDay = normalizeOperationalDayKey(settings.returnStockEnabledDate);
  const effectiveAnchor = (enabledDay && (!outDay || enabledDay > outDay))
    ? enabledDay
    : (outDay || todayKey);
  return todayKey > effectiveAnchor;
}

const LIVE_ROAD_ROUTE_CACHE = new Map();
const IN_FLIGHT_ROAD_ROUTES = new Map();
const LIVE_ROAD_ROUTE_TTL_MS = 30 * 60 * 1000;
const LIVE_ROAD_ROUTE_MAX_ENTRIES = 500;
const OSRM_ROUTE_ENDPOINTS = [
  'https://router.project-osrm.org/route/v1/driving',
  'https://routing.openstreetmap.de/routed-car/route/v1/driving'
];

function isValidCoordPair(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0);
}

function isRestaurantOriginCoords(lat, lng) {
  return Math.abs(lat - RESTAURANT_ANCHOR.lat) < 0.0002 && Math.abs(lng - RESTAURANT_ANCHOR.lng) < 0.0002;
}

function buildRoadRoutePairKey(lat1, lng1, lat2, lng2) {
  return `${lat1.toFixed(4)},${lng1.toFixed(4)}->${lat2.toFixed(4)},${lng2.toFixed(4)}`;
}

export function computeStraightDistanceKm(lat1, lng1, lat2, lng2) {
  const aLat = Number(lat1);
  const aLng = Number(lng1);
  const bLat = Number(lat2);
  const bLng = Number(lng2);
  if (!isValidCoordPair(aLat, aLng) || !isValidCoordPair(bLat, bLng)) {
    return null;
  }
  const R = 6371;
  const dLat = (bLat - aLat) * (Math.PI / 180);
  const dLng = (bLng - aLng) * (Math.PI / 180);
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(aLat * (Math.PI / 180)) *
    Math.cos(bLat * (Math.PI / 180)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return R * c;
}

export function clearRoadRouteCache() {
  LIVE_ROAD_ROUTE_CACHE.clear();
  IN_FLIGHT_ROAD_ROUTES.clear();
}

export function getCachedRoadRoute(lat1, lng1, lat2, lng2) {
  const aLat = Number(lat1);
  const aLng = Number(lng1);
  const bLat = Number(lat2);
  const bLng = Number(lng2);
  if (!isValidCoordPair(aLat, aLng) || !isValidCoordPair(bLat, bLng)) {
    return null;
  }

  const pairKey = buildRoadRoutePairKey(aLat, aLng, bLat, bLng);
  const memEntry = LIVE_ROAD_ROUTE_CACHE.get(pairKey);
  if (memEntry) {
    if (Date.now() - memEntry.cachedAt < LIVE_ROAD_ROUTE_TTL_MS) {
      return memEntry.route;
    }
    LIVE_ROAD_ROUTE_CACHE.delete(pairKey);
  }

  try {
    if (typeof sessionStorage !== 'undefined') {
      const storageKeys = [`sb_road_route_pair_${pairKey}`];
      if (isRestaurantOriginCoords(aLat, aLng)) {
        storageKeys.push(`sb_road_route_${bLat.toFixed(4)}_${bLng.toFixed(4)}`);
      }
      for (const sKey of storageKeys) {
        const raw = sessionStorage.getItem(sKey);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          typeof parsed.distanceMeters === 'number' &&
          Number.isFinite(parsed.distanceMeters) &&
          parsed.distanceMeters >= 0 &&
          parsed.source !== 'calibrated_road'
        ) {
          if (LIVE_ROAD_ROUTE_CACHE.size >= LIVE_ROAD_ROUTE_MAX_ENTRIES) {
            const oldestKey = LIVE_ROAD_ROUTE_CACHE.keys().next().value;
            if (oldestKey) LIVE_ROAD_ROUTE_CACHE.delete(oldestKey);
          }
          LIVE_ROAD_ROUTE_CACHE.set(pairKey, { route: parsed, cachedAt: Date.now() });
          return parsed;
        }
      }
    }
  } catch {}

  return null;
}

export function setCachedRoadRoute(lat1, lng1, lat2, lng2, routeData) {
  const aLat = Number(lat1);
  const aLng = Number(lng1);
  const bLat = Number(lat2);
  const bLng = Number(lng2);
  if (!isValidCoordPair(aLat, aLng) || !isValidCoordPair(bLat, bLng)) return;
  if (!routeData || typeof routeData.distanceMeters !== 'number' || !Number.isFinite(routeData.distanceMeters) || routeData.source === 'calibrated_road') {
    return;
  }

  const pairKey = buildRoadRoutePairKey(aLat, aLng, bLat, bLng);
  if (LIVE_ROAD_ROUTE_CACHE.size >= LIVE_ROAD_ROUTE_MAX_ENTRIES) {
    const oldestKey = LIVE_ROAD_ROUTE_CACHE.keys().next().value;
    if (oldestKey) LIVE_ROAD_ROUTE_CACHE.delete(oldestKey);
  }
  LIVE_ROAD_ROUTE_CACHE.set(pairKey, { route: routeData, cachedAt: Date.now() });

  try {
    if (typeof sessionStorage !== 'undefined') {
      const serialized = JSON.stringify(routeData);
      sessionStorage.setItem(`sb_road_route_pair_${pairKey}`, serialized);
      if (isRestaurantOriginCoords(aLat, aLng)) {
        sessionStorage.setItem(`sb_road_route_${bLat.toFixed(4)}_${bLng.toFixed(4)}`, serialized);
      }
    }
  } catch {}
}

export function computeRoadDistanceKm(lat1, lng1, lat2, lng2) {
  const straightKm = computeStraightDistanceKm(lat1, lng1, lat2, lng2);
  if (straightKm === null) {
    return null;
  }
  if (straightKm < 0.02) {
    return 0;
  }
  const cached = getCachedRoadRoute(lat1, lng1, lat2, lng2);
  if (cached && typeof cached.distanceMeters === 'number' && cached.distanceMeters > 0) {
    return Math.round((cached.distanceMeters / 1000) * 10) / 10;
  }
  return Math.round(straightKm * 1.55 * 10) / 10;
}

export async function fetchLiveRoadRoute(lat1, lng1, lat2, lng2, options = {}) {
  const aLat = Number(lat1);
  const aLng = Number(lng1);
  const bLat = Number(lat2);
  const bLng = Number(lng2);
  if (!isValidCoordPair(aLat, aLng) || !isValidCoordPair(bLat, bLng)) {
    return null;
  }

  const straightKm = computeStraightDistanceKm(aLat, aLng, bLat, bLng);
  if (straightKm === null) return null;
  if (straightKm < 0.02) {
    return {
      distanceKm: 0,
      roundedKm: 0,
      distanceMeters: 0,
      durationMins: 3,
      distanceDisplay: '0 m',
      source: 'same_origin'
    };
  }

  const cached = getCachedRoadRoute(aLat, aLng, bLat, bLng);
  if (cached) {
    return cached;
  }

  const syncRoadKm = Math.round(straightKm * 1.55 * 100) / 100;
  const syncRoundedKm = Math.round(straightKm * 1.55 * 10) / 10;
  const syncMeters = Math.round(syncRoadKm * 1000);
  const syncDurationMins = Math.max(3, Math.round(syncRoadKm * 3.5));
  const fallbackResult = {
    distanceKm: syncRoadKm,
    roundedKm: syncRoundedKm,
    distanceMeters: syncMeters,
    durationMins: syncDurationMins,
    distanceDisplay: syncMeters < 1000 ? `${syncMeters} m` : `${syncRoundedKm.toFixed(1)} km`,
    source: 'calibrated_road'
  };

  const isTestRuntime = typeof process !== 'undefined' && Boolean(process?.env) && (
    process.env.NODE_ENV === 'test' ||
    process.env.npm_lifecycle_event === 'test' ||
    (Array.isArray(process.argv) && process.argv.some(a => typeof a === 'string' && a.includes('test')))
  );
  const allowNetwork = Boolean(options.forceNetwork || globalThis.__ENABLE_TEST_LIVE_ROAD_ROUTING__ || !isTestRuntime);
  if (!allowNetwork || typeof fetch === 'undefined') {
    return fallbackResult;
  }

  const pairKey = buildRoadRoutePairKey(aLat, aLng, bLat, bLng);
  const existingInFlight = IN_FLIGHT_ROAD_ROUTES.get(pairKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : 2500;
  const headers = typeof window === 'undefined' ? { 'User-Agent': 'SaveraParadise/1.0' } : undefined;

  const routePromise = (async () => {
    for (const baseEndpoint of OSRM_ROUTE_ENDPOINTS) {
      let timeoutId = null;
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        if (controller) {
          timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        }
        const url = `${baseEndpoint}/${aLng},${aLat};${bLng},${bLat}?overview=false`;
        const response = await fetch(url, {
          ...(headers ? { headers } : {}),
          ...(controller ? { signal: controller.signal } : {})
        });
        if (timeoutId) clearTimeout(timeoutId);

        if (!response || !response.ok) continue;
        const data = await response.json();
        const route = data && data.code === 'Ok' && Array.isArray(data.routes) && data.routes.length > 0
          ? data.routes[0]
          : null;
        const rawMeters = Number(route?.distance);
        if (!route || !Number.isFinite(rawMeters) || rawMeters < Math.max(0, straightKm * 1000 - 250)) {
          continue;
        }

        const roadMeters = Math.round(rawMeters);
        const roadKm = Math.round((roadMeters / 1000) * 100) / 100;
        const roundedKm = Math.round((roadMeters / 1000) * 10) / 10;
        const durationMins = Math.max(3, Math.round((Number(route.duration) || 0) / 60) + 1);
        const result = {
          distanceKm: roadKm,
          roundedKm,
          distanceMeters: roadMeters,
          durationMins,
          distanceDisplay: roadMeters < 1000 ? `${roadMeters} m` : `${roundedKm.toFixed(1)} km`,
          source: 'osrm_live_road'
        };
        setCachedRoadRoute(aLat, aLng, bLat, bLng, result);
        return result;
      } catch {
        if (timeoutId) clearTimeout(timeoutId);
      }
    }
    return fallbackResult;
  })().finally(() => {
    IN_FLIGHT_ROAD_ROUTES.delete(pairKey);
  });

  IN_FLIGHT_ROAD_ROUTES.set(pairKey, routePromise);
  return routePromise;
}

export function computeCornerRiderDistanceFee(distanceKm, storeSettings = {}) {
  const cfg = storeSettings?.payoutConfig || {};
  const activeMethod = String(cfg.activeMethod || 'tiered_standard');
  const dist = (Number.isFinite(Number(distanceKm)) && Number(distanceKm) > 0) ? Number(distanceKm) : 1.0;

  if (activeMethod === 'flat_linear') {
    const ratePerKm = Number(cfg.flatLinear?.ratePerKm ?? storeSettings?.kmPayoutRate ?? 30);
    return Math.max(0, Math.round(dist * (Number.isFinite(ratePerKm) ? ratePerKm : 30)));
  }

  const tier = activeMethod === 'tiered_milestone'
    ? (cfg.tieredMilestone || {})
    : (cfg.tieredStandard || {});
  const basePay = Number.isFinite(Number(tier.basePay)) ? Number(tier.basePay) : 25;
  const baseKm = Number.isFinite(Number(tier.baseKm)) && Number(tier.baseKm) > 0 ? Number(tier.baseKm) : 1.0;
  const extraKmRate = Number.isFinite(Number(tier.extraKmRate)) ? Number(tier.extraKmRate) : 10;
  const extraKm = Math.max(0, dist - baseKm);
  return Math.max(0, Math.round(basePay + (extraKm * extraKmRate)));
}

export function parseOptionalRadiusKm(val, minBound = 1, maxBound = 100) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.min(maxBound, Math.max(minBound, Math.round(num * 10) / 10));
}

export function parseOptionalNonNegFee(val, maxBound = 500) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.min(maxBound, Math.max(0, Math.round(num * 100) / 100));
}

export function computeExtendedDistanceSurcharge(distanceKm, baseRadiusKm, extraPerKmFee) {
  const dist = Number(distanceKm);
  const base = Number(baseRadiusKm);
  const rate = Number(extraPerKmFee);
  if (!Number.isFinite(dist) || !Number.isFinite(base) || !Number.isFinite(rate) || rate <= 0) {
    return 0;
  }
  const extraKm = Math.max(0, Math.round((dist - base) * 100) / 100);
  if (extraKm <= 0) return 0;
  return Math.max(0, Math.round(extraKm * rate));
}

export function normalizeKitchenDistanceRules(storeSettings = {}) {
  const s = (storeSettings && typeof storeSettings === 'object') ? storeSettings : {};
  const maxRadiusKm = parseOptionalRadiusKm(s.deliveryRadiusKm ?? s.deliveryRadius, 1, 100) ?? 7;
  const rawBase = parseOptionalRadiusKm(s.deliveryBaseRadiusKm ?? s.deliveryBaseKm, 1, 100);
  const baseRadiusKm = rawBase !== null ? Math.min(rawBase, maxRadiusKm) : maxRadiusKm;
  const extraPerKmFee = parseOptionalNonNegFee(s.deliveryExtraPerKmFee ?? s.extraPerKmFee, 500) ?? 0;
  const codDistanceLimitEnabled = Boolean(s.codDistanceLimitEnabled === true);
  const rawCodMax = parseOptionalRadiusKm(s.codMaxDistanceKm, 1, 100);
  const codMaxDistanceKm = rawCodMax !== null ? rawCodMax : 3;
  return {
    baseRadiusKm,
    maxRadiusKm,
    extraPerKmFee,
    codDistanceLimitEnabled,
    codMaxDistanceKm
  };
}

export function resolveEffectiveCornerDistanceRules(corner, storeSettings = {}) {
  const kitchenRules = normalizeKitchenDistanceRules(storeSettings);
  if (!corner || typeof corner !== 'object' || corner.cornerType === 'personal' || corner.corner_type === 'personal') {
    return { ...kitchenRules, isCustom: false };
  }
  const cornerCfgMap = (storeSettings && typeof storeSettings === 'object' && storeSettings.cornerDistanceConfigs && typeof storeSettings.cornerDistanceConfigs === 'object')
    ? storeSettings.cornerDistanceConfigs
    : {};
  const cid = String(corner.id ?? corner.corner_id ?? corner.cornerId ?? '').trim().toLowerCase();
  const mapped = cid && cornerCfgMap[cid] && typeof cornerCfgMap[cid] === 'object' ? cornerCfgMap[cid] : null;
  const customEnabled = Boolean(
    corner.customDeliveryRulesEnabled === true ||
    corner.custom_delivery_rules_enabled === true ||
    mapped?.customDeliveryRulesEnabled === true ||
    mapped?.custom_delivery_rules_enabled === true
  );
  if (!customEnabled) {
    return { ...kitchenRules, isCustom: false };
  }
  const maxRadiusKm = parseOptionalRadiusKm(
    corner.deliveryMaxRadiusKm ?? corner.delivery_max_radius_km ?? mapped?.deliveryMaxRadiusKm ?? mapped?.delivery_max_radius_km,
    1,
    100
  ) ?? kitchenRules.maxRadiusKm;
  const rawBase = parseOptionalRadiusKm(
    corner.deliveryBaseRadiusKm ?? corner.delivery_base_radius_km ?? mapped?.deliveryBaseRadiusKm ?? mapped?.delivery_base_radius_km,
    1,
    100
  );
  const baseRadiusKm = rawBase !== null ? Math.min(rawBase, maxRadiusKm) : maxRadiusKm;
  const extraPerKmFee = parseOptionalNonNegFee(
    corner.deliveryExtraPerKmFee ?? corner.delivery_extra_per_km_fee ?? mapped?.deliveryExtraPerKmFee ?? mapped?.delivery_extra_per_km_fee,
    500
  ) ?? 0;
  const rawCodEnabled = corner.codDistanceLimitEnabled ?? corner.cod_distance_limit_enabled ?? mapped?.codDistanceLimitEnabled ?? mapped?.cod_distance_limit_enabled;
  const codDistanceLimitEnabled = rawCodEnabled !== undefined && rawCodEnabled !== null
    ? Boolean(rawCodEnabled)
    : false;
  const codMaxDistanceKm = parseOptionalRadiusKm(
    corner.codMaxDistanceKm ?? corner.cod_max_distance_km ?? mapped?.codMaxDistanceKm ?? mapped?.cod_max_distance_km,
    1,
    100
  ) ?? 3;
  return {
    baseRadiusKm,
    maxRadiusKm,
    extraPerKmFee,
    codDistanceLimitEnabled,
    codMaxDistanceKm,
    isCustom: true
  };
}

export function resolveOrderDistanceAndRules({
  items = [],
  cornersMap = new Map(),
  storeSettings = {},
  customerCoords = null,
  anchorCoords = RESTAURANT_ANCHOR,
  routingOverride = null,
  roadDistOverride = null
} = {}) {
  const safeAnchor = (anchorCoords && Number.isFinite(Number(anchorCoords.lat)) && Number.isFinite(Number(anchorCoords.lng)))
    ? { lat: Number(anchorCoords.lat), lng: Number(anchorCoords.lng) }
    : RESTAURANT_ANCHOR;
  const safeItems = Array.isArray(items) ? items : [];
  const routing = routingOverride || buildOrderCornerRouting(safeItems, cornersMap, storeSettings);
  const validCoords = customerCoords &&
    Number.isFinite(Number(customerCoords.lat)) &&
    Number.isFinite(Number(customerCoords.lng)) &&
    (Number(customerCoords.lat) !== 0 || Number(customerCoords.lng) !== 0)
    ? { lat: Number(customerCoords.lat), lng: Number(customerCoords.lng) }
    : null;
  const fallbackDist = (roadDistOverride !== null && roadDistOverride !== undefined && Number.isFinite(Number(roadDistOverride)))
    ? Number(roadDistOverride)
    : null;

  if (routing.orderScope !== 'outside_only') {
    const rules = normalizeKitchenDistanceRules(storeSettings);
    const distKm = validCoords
      ? computeRoadDistanceKm(safeAnchor.lat, safeAnchor.lng, validCoords.lat, validCoords.lng)
      : fallbackDist;
    const deliverable = distKm === null ? true : distKm <= rules.maxRadiusKm;
    const codDisabledByDistance = Boolean(rules.codDistanceLimitEnabled && distKm !== null && distKm > rules.codMaxDistanceKm);
    return {
      orderScope: routing.orderScope,
      distanceOriginType: 'kitchen',
      distanceOriginName: 'Savera Main Kitchen',
      distanceKm: distKm,
      deliverable,
      baseRadiusKm: rules.baseRadiusKm,
      maxRadiusKm: rules.maxRadiusKm,
      extraPerKmFee: rules.extraPerKmFee,
      codDistanceLimitEnabled: rules.codDistanceLimitEnabled,
      codMaxDistanceKm: rules.codMaxDistanceKm,
      codDisabledByDistance,
      failingCornerName: null,
      perCorner: {}
    };
  }

  const perCorner = {};
  const cornerIds = Array.isArray(routing.outsideCornerIds) ? routing.outsideCornerIds : [];
  let failingCorner = null;
  let codBlockingCorner = null;
  let firstCornerEntry = null;

  for (const cid of cornerIds) {
    const corner = cornersMap.get(cid) || { id: cid, name: cid, cornerType: 'outside' };
    const cRules = resolveEffectiveCornerDistanceRules(corner, storeSettings);
    const cLat = Number(corner.lat);
    const cLng = Number(corner.lng);
    const hasCornerCoords = Number.isFinite(cLat) && Number.isFinite(cLng) && !(cLat === 0 && cLng === 0);
    const originLat = hasCornerCoords ? cLat : safeAnchor.lat;
    const originLng = hasCornerCoords ? cLng : safeAnchor.lng;
    const cDistKm = validCoords
      ? computeRoadDistanceKm(originLat, originLng, validCoords.lat, validCoords.lng)
      : fallbackDist;
    const cDeliverable = cDistKm === null ? true : cDistKm <= cRules.maxRadiusKm;
    const cCodBlocked = Boolean(cRules.codDistanceLimitEnabled && cDistKm !== null && cDistKm > cRules.codMaxDistanceKm);
    const entry = {
      cornerId: cid,
      cornerName: corner.name || cid,
      hasCustomCoords: hasCornerCoords,
      distanceKm: cDistKm,
      deliverable: cDeliverable,
      codDisabledByDistance: cCodBlocked,
      ...cRules
    };
    perCorner[cid] = entry;
    if (!firstCornerEntry) firstCornerEntry = entry;
    if (!cDeliverable && !failingCorner) failingCorner = entry;
    if (cCodBlocked && !codBlockingCorner) codBlockingCorner = entry;
  }

  const primary = failingCorner || codBlockingCorner || firstCornerEntry || {
    cornerId: null,
    cornerName: 'Outside Corner',
    distanceKm: fallbackDist,
    deliverable: true,
    codDisabledByDistance: false,
    ...normalizeKitchenDistanceRules(storeSettings),
    isCustom: false
  };

  return {
    orderScope: 'outside_only',
    distanceOriginType: 'corner',
    distanceOriginName: primary.cornerName,
    distanceKm: primary.distanceKm,
    deliverable: !failingCorner,
    baseRadiusKm: primary.baseRadiusKm,
    maxRadiusKm: primary.maxRadiusKm,
    extraPerKmFee: primary.extraPerKmFee,
    codDistanceLimitEnabled: primary.codDistanceLimitEnabled,
    codMaxDistanceKm: primary.codMaxDistanceKm,
    codDisabledByDistance: Boolean(codBlockingCorner),
    failingCornerName: failingCorner ? failingCorner.cornerName : null,
    perCorner
  };
}

export async function resolveOrderDistanceAndRulesAsync({
  items = [],
  cornersMap = new Map(),
  storeSettings = {},
  customerCoords = null,
  anchorCoords = RESTAURANT_ANCHOR,
  routingOverride = null,
  roadDistOverride = null,
  forceNetwork = false,
  timeoutMs = 2500
} = {}) {
  const safeAnchor = (anchorCoords && Number.isFinite(Number(anchorCoords.lat)) && Number.isFinite(Number(anchorCoords.lng)))
    ? { lat: Number(anchorCoords.lat), lng: Number(anchorCoords.lng) }
    : RESTAURANT_ANCHOR;
  const safeItems = Array.isArray(items) ? items : [];
  const routing = routingOverride || buildOrderCornerRouting(safeItems, cornersMap, storeSettings);
  const validCoords = customerCoords &&
    Number.isFinite(Number(customerCoords.lat)) &&
    Number.isFinite(Number(customerCoords.lng)) &&
    (Number(customerCoords.lat) !== 0 || Number(customerCoords.lng) !== 0)
    ? { lat: Number(customerCoords.lat), lng: Number(customerCoords.lng) }
    : null;

  if (validCoords) {
    const originsMap = new Map();
    if (routing.orderScope !== 'outside_only') {
      originsMap.set(`${safeAnchor.lat.toFixed(4)},${safeAnchor.lng.toFixed(4)}`, safeAnchor);
    } else {
      const cornerIds = Array.isArray(routing.outsideCornerIds) ? routing.outsideCornerIds : [];
      for (const cid of cornerIds) {
        const corner = cornersMap.get(cid);
        const cLat = Number(corner?.lat);
        const cLng = Number(corner?.lng);
        const hasCornerCoords = Number.isFinite(cLat) && Number.isFinite(cLng) && !(cLat === 0 && cLng === 0);
        const origin = hasCornerCoords ? { lat: cLat, lng: cLng } : safeAnchor;
        originsMap.set(`${origin.lat.toFixed(4)},${origin.lng.toFixed(4)}`, origin);
      }
      if (originsMap.size === 0) {
        originsMap.set(`${safeAnchor.lat.toFixed(4)},${safeAnchor.lng.toFixed(4)}`, safeAnchor);
      }
    }

    await Promise.all(
      Array.from(originsMap.values()).map((origin) =>
        fetchLiveRoadRoute(origin.lat, origin.lng, validCoords.lat, validCoords.lng, { forceNetwork, timeoutMs }).catch(() => null)
      )
    );
  }

  return resolveOrderDistanceAndRules({
    items: safeItems,
    cornersMap,
    storeSettings,
    customerCoords: validCoords,
    anchorCoords: safeAnchor,
    routingOverride: routing,
    roadDistOverride
  });
}

export function normalizeCornerRecord(row) {
  if (!row || typeof row !== 'object') return null;
  const id = String(row.id || '').trim().toLowerCase();
  if (!id) return null;
  const cornerType = (row.corner_type ?? row.cornerType) === 'personal' ? 'personal' : 'outside';
  const handoverRaw = String(row.handover_mode ?? row.handoverMode ?? 'auto').trim().toLowerCase();
  const handoverMode = ['auto', 'always_savera', 'always_direct'].includes(handoverRaw) ? handoverRaw : 'auto';
  const delivRaw = String(row.corner_only_delivery_mode ?? row.cornerOnlyDeliveryMode ?? 'free').trim().toLowerCase();
  const cornerOnlyDeliveryMode = ['free', 'fixed', 'rider_distance'].includes(delivRaw) ? delivRaw : 'free';
  const bearerRaw = String(row.coupon_bearer_mode ?? row.couponBearerMode ?? 'savera').trim().toLowerCase();
  const couponBearerMode = ['savera', 'split_50_50', 'corner'].includes(bearerRaw) ? bearerRaw : 'savera';

  const promoCodeRaw = row.promo_code ?? row.promoCode ?? null;
  const promoCode = promoCodeRaw && String(promoCodeRaw).trim() ? String(promoCodeRaw).trim().toUpperCase() : null;

  const parseNullableNum = (val) => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  };

  return {
    id,
    name: String(row.name || 'Corner Counter').trim(),
    emoji: String(row.emoji || (cornerType === 'personal' ? '🍨' : '🏪')).trim(),
    image: String(row.image || '').trim(),
    locationLabel: String(row.location_label ?? row.locationLabel ?? (cornerType === 'personal' ? 'Inside Corner' : 'Outside Corner')).trim(),
    cornerType,
    isEnabledByKitchen: (row.is_enabled_by_kitchen ?? row.isEnabledByKitchen) !== false,
    isOpenByCorner: cornerType === 'personal' ? true : ((row.is_open_by_corner ?? row.isOpenByCorner) !== false),
    lat: parseNullableNum(row.lat),
    lng: parseNullableNum(row.lng),
    addressLabel: String(row.address_label ?? row.addressLabel ?? '').trim(),
    handoverMode,
    cornerOnlyDeliveryMode,
    cornerOnlyDeliveryFee: Math.max(0, Number(row.corner_only_delivery_fee ?? row.cornerOnlyDeliveryFee ?? 0) || 0),
    offersEnabled: Boolean(row.offers_enabled ?? row.offersEnabled ?? false),
    promoAllowed: cornerType === 'personal'
      ? Boolean(row.offers_enabled ?? row.offersEnabled ?? false)
      : Boolean(row.promo_allowed ?? row.promoAllowed ?? false),
    promoCode,
    promoMaxPercent: parseNullableNum(row.promo_max_percent ?? row.promoMaxPercent),
    promoMaxAmount: parseNullableNum(row.promo_max_amount ?? row.promoMaxAmount),
    couponBearerMode,
    dynamicPricingEnabled: cornerType === 'personal'
      ? Boolean(row.offers_enabled ?? row.offersEnabled ?? false)
      : Boolean(row.dynamic_pricing_enabled ?? row.dynamicPricingEnabled ?? false),
    dynamicPricingMinOrder: parseNullableNum(row.dynamic_pricing_min_order ?? row.dynamicPricingMinOrder),
    dynamicPricingDiscountPct: parseNullableNum(row.dynamic_pricing_discount_pct ?? row.dynamicPricingDiscountPct),
    defaultSoftwareFee: Math.max(0, Number(row.default_software_fee ?? row.defaultSoftwareFee ?? 0) || 0),
    sortOrder: Number(row.sort_order ?? row.sortOrder ?? 0) || 0,
    prepMinMins: (() => {
      const pMin = parseOptionalPrepMins(row.prep_min_mins ?? row.prepMinMins, 0, 180);
      const pMax = parseOptionalPrepMins(row.prep_max_mins ?? row.prepMaxMins, 0, 240);
      if (pMin === null && pMax === null) return null;
      return pMin !== null ? pMin : Math.min(180, pMax);
    })(),
    prepMaxMins: (() => {
      const pMin = parseOptionalPrepMins(row.prep_min_mins ?? row.prepMinMins, 0, 180);
      const pMax = parseOptionalPrepMins(row.prep_max_mins ?? row.prepMaxMins, 0, 240);
      if (pMin === null && pMax === null) return null;
      const effMin = pMin !== null ? pMin : Math.min(180, pMax);
      return pMax !== null ? Math.max(effMin, pMax) : effMin;
    })(),
    customDeliveryRulesEnabled: cornerType === 'outside'
      ? Boolean(row.custom_delivery_rules_enabled ?? row.customDeliveryRulesEnabled ?? false)
      : false,
    deliveryBaseRadiusKm: cornerType === 'outside'
      ? parseOptionalRadiusKm(row.delivery_base_radius_km ?? row.deliveryBaseRadiusKm, 1, 100)
      : null,
    deliveryMaxRadiusKm: cornerType === 'outside'
      ? parseOptionalRadiusKm(row.delivery_max_radius_km ?? row.deliveryMaxRadiusKm, 1, 100)
      : null,
    deliveryExtraPerKmFee: cornerType === 'outside'
      ? parseOptionalNonNegFee(row.delivery_extra_per_km_fee ?? row.deliveryExtraPerKmFee, 500)
      : null,
    codDistanceLimitEnabled: cornerType === 'outside'
      ? ((row.cod_distance_limit_enabled ?? row.codDistanceLimitEnabled) !== undefined && (row.cod_distance_limit_enabled ?? row.codDistanceLimitEnabled) !== null
          ? Boolean(row.cod_distance_limit_enabled ?? row.codDistanceLimitEnabled)
          : null)
      : null,
    codMaxDistanceKm: cornerType === 'outside'
      ? parseOptionalRadiusKm(row.cod_max_distance_km ?? row.codMaxDistanceKm, 1, 100)
      : null
  };
}

export function toStorefrontCorner(row) {
  const c = normalizeCornerRecord(row);
  if (!c) return null;
  const { defaultSoftwareFee: _omitFee, couponBearerMode: _omitBearer, ...safePublic } = c;
  return safePublic;
}

export function toCornerPartnerProfile(row) {
  return normalizeCornerRecord(row);
}

export function sanitizeStoreRulesForCorner(settings = {}) {
  const s = (settings && typeof settings === 'object') ? settings : {};
  const rawPayout = (s.payoutConfig && typeof s.payoutConfig === 'object') ? s.payoutConfig : {};
  const ts = rawPayout.tieredStandard || {};
  const tm = rawPayout.tieredMilestone || {};
  const fl = rawPayout.flatLinear || {};
  const activeMethod = ['tiered_standard', 'tiered_milestone', 'flat_linear'].includes(String(rawPayout.activeMethod || ''))
    ? String(rawPayout.activeMethod)
    : 'tiered_standard';
  const ratePerKm = Number.isFinite(Number(fl.ratePerKm ?? s.kmPayoutRate)) ? Number(fl.ratePerKm ?? s.kmPayoutRate) : 30;
  return {
    multiCornerPickupMode: String(s.multiCornerPickupMode || 'bring_to_savera').trim().toLowerCase() === 'rider_direct'
      ? 'rider_direct'
      : 'bring_to_savera',
    cornersCouponsMasterEnabled: s.cornersCouponsMasterEnabled !== false,
    cornersDynamicPricingMasterEnabled: s.cornersDynamicPricingMasterEnabled !== false,
    offerActive: s.offerActive !== false,
    offerCode: String(s.offerCode || s.offerPromoCode || 'SAVERA20').trim().toUpperCase(),
    offerMinOrder: (s.offerMinOrder !== undefined && s.offerMinOrder !== null && Number.isFinite(Number(s.offerMinOrder)))
      ? Number(s.offerMinOrder)
      : 199,
    offerDiscountType: String(s.offerDiscountType || 'percent').toLowerCase(),
    offerDiscountPercent: Number.isFinite(Number(s.offerDiscountPercent)) ? Number(s.offerDiscountPercent) : 20,
    offerDiscountAmount: Number.isFinite(Number(s.offerDiscountAmount)) ? Number(s.offerDiscountAmount) : 50,
    offerFreeDelivery: s.offerFreeDelivery !== false,
    unlockedDealsEnabled: Boolean(s.unlockedDealsEnabled),
    unlockedDealsMinOrder: Number.isFinite(Number(s.unlockedDealsMinOrder)) ? Number(s.unlockedDealsMinOrder) : 299,
    unlockedDealsDiscountPct: Number.isFinite(Number(s.unlockedDealsDiscountPct)) ? Number(s.unlockedDealsDiscountPct) : 15,
    unlockedDealsTitle: String(s.unlockedDealsTitle || 'Wholesale Club Deals').trim(),
    freeDeliveryEnabled: s.freeDeliveryEnabled !== false,
    freeDeliveryThreshold: Number.isFinite(Number(s.freeDeliveryThreshold)) ? Number(s.freeDeliveryThreshold) : 250,
    deliveryFeeStandard: Number.isFinite(Number(s.deliveryFeeStandard))
      ? Number(s.deliveryFeeStandard)
      : (Number.isFinite(Number(s.deliveryFee)) ? Number(s.deliveryFee) : 40),
    deliveryRadiusKm: Number.isFinite(Number(s.deliveryRadiusKm)) ? Number(s.deliveryRadiusKm) : 7,
    deliveryBaseRadiusKm: normalizeKitchenDistanceRules(s).baseRadiusKm,
    deliveryExtraPerKmFee: normalizeKitchenDistanceRules(s).extraPerKmFee,
    codDistanceLimitEnabled: normalizeKitchenDistanceRules(s).codDistanceLimitEnabled,
    codMaxDistanceKm: normalizeKitchenDistanceRules(s).codMaxDistanceKm,
    cornerDistanceConfigs: (s.cornerDistanceConfigs && typeof s.cornerDistanceConfigs === 'object') ? s.cornerDistanceConfigs : {},
    kmPayoutRate: ratePerKm,
    payoutConfig: {
      activeMethod,
      tieredStandard: {
        basePay: Number.isFinite(Number(ts.basePay)) ? Number(ts.basePay) : 25,
        baseKm: (Number.isFinite(Number(ts.baseKm)) && Number(ts.baseKm) > 0) ? Number(ts.baseKm) : 1.0,
        extraKmRate: Number.isFinite(Number(ts.extraKmRate)) ? Number(ts.extraKmRate) : 10
      },
      tieredMilestone: {
        basePay: Number.isFinite(Number(tm.basePay)) ? Number(tm.basePay) : 25,
        baseKm: (Number.isFinite(Number(tm.baseKm)) && Number(tm.baseKm) > 0) ? Number(tm.baseKm) : 1.0,
        extraKmRate: Number.isFinite(Number(tm.extraKmRate)) ? Number(tm.extraKmRate) : 10,
        milestoneOrders: Number.isFinite(Number(tm.milestoneOrders)) ? Number(tm.milestoneOrders) : 10,
        surgeExtraKmRate: Number.isFinite(Number(tm.surgeExtraKmRate)) ? Number(tm.surgeExtraKmRate) : 15
      },
      flatLinear: {
        ratePerKm
      }
    }
  };
}

export function splitDiscountByBearer(amount, bearerMode = 'savera') {
  const safeAmt = Math.max(0, Math.round(Number(amount) || 0));
  if (safeAmt === 0) {
    return { cornerDeduction: 0, ownerDeduction: 0 };
  }
  if (bearerMode === 'corner') {
    return { cornerDeduction: safeAmt, ownerDeduction: 0 };
  }
  if (bearerMode === 'split_50_50') {
    const cornerDeduction = Math.floor(safeAmt / 2);
    return { cornerDeduction, ownerDeduction: safeAmt - cornerDeduction };
  }
  return { cornerDeduction: 0, ownerDeduction: safeAmt };
}

export function resolveCornerItemHandoverMode(corner, orderScope, outsideCornerCount, storeSettings = {}) {
  if (!corner || corner.cornerType !== 'outside') return null;
  const raw = String(corner.handoverMode || 'auto');
  const multiCornerMode = String(storeSettings?.multiCornerPickupMode || 'bring_to_savera').trim().toLowerCase();

  if (orderScope === 'mixed') {
    return raw === 'always_direct' ? 'rider_direct' : 'bring_to_savera';
  }
  if (outsideCornerCount >= 2) {
    if (raw === 'always_savera') return 'bring_to_savera';
    return multiCornerMode === 'rider_direct' ? 'rider_direct' : 'bring_to_savera';
  }
  return raw === 'always_savera' ? 'bring_to_savera' : 'rider_direct';
}

export function buildOrderCornerRouting(verifiedItems = [], cornersMap = new Map(), storeSettings = {}, now = Date.now()) {
  const resolveItemCornerType = (it) => {
    const cid = it?.cornerId ? String(it.cornerId).trim().toLowerCase() : null;
    const corner = cid ? cornersMap.get(cid) : null;
    return it?.cornerType || it?.corner_type || (corner ? (corner.cornerType || corner.corner_type) : null) || null;
  };
  const hasMainOrPersonalItems = verifiedItems.some(it => resolveItemCornerType(it) !== 'outside');
  const outsideCornerIds = Array.from(new Set(
    verifiedItems
      .filter(it => resolveItemCornerType(it) === 'outside' && it.cornerId)
      .map(it => String(it.cornerId).trim().toLowerCase())
  )).sort();

  const orderScope = outsideCornerIds.length === 0
    ? 'main_only'
    : (hasMainOrPersonalItems ? 'mixed' : 'outside_only');

  const cornerStatuses = {};
  if (hasMainOrPersonalItems) {
    cornerStatuses.main = {
      status: 'accepted',
      type: 'main',
      updatedAt: now
    };
  }

  const directCorners = [];
  let needsSavera = hasMainOrPersonalItems;

  for (const cid of outsideCornerIds) {
    const corner = cornersMap.get(cid) || { id: cid, name: cid, cornerType: 'outside', handoverMode: 'auto' };
    const effectiveHandover = resolveCornerItemHandoverMode(corner, orderScope, outsideCornerIds.length, storeSettings);
    cornerStatuses[cid] = {
      status: 'pending',
      type: 'outside',
      cornerId: cid,
      cornerName: corner.name || cid,
      handoverMode: effectiveHandover,
      updatedAt: now
    };
    if (effectiveHandover === 'rider_direct') {
      directCorners.push(cid);
    } else {
      needsSavera = true;
    }
  }

  let pickupLocationType = 'savera_main';
  let pickupCornerId = null;

  if (needsSavera && directCorners.length === 0) {
    pickupLocationType = 'savera_main';
    pickupCornerId = null;
  } else if (!needsSavera && directCorners.length === 1) {
    pickupLocationType = 'outside_corner';
    pickupCornerId = directCorners[0];
  } else {
    pickupLocationType = 'multi_corner';
    pickupCornerId = directCorners[0] || null;
  }

  return {
    orderScope,
    cornerStatuses: outsideCornerIds.length > 0 ? cornerStatuses : null,
    pickupLocationType,
    pickupCornerId,
    directCornerIds: directCorners,
    needsSaveraPickup: needsSavera,
    outsideCornerIds,
    hasMainOrPersonalItems
  };
}

export function resolveOrderDirectPickupStops(order) {
  const fallback = { pickupLocationType: 'savera_main', directCornerIds: [], includesMainKitchen: true };
  if (!order || typeof order !== 'object') return fallback;
  const pickupType = String(
    order.pickup_location_type ||
    order.pickupLocationType ||
    order.address_details?.pickupLocationType ||
    order.addressDetails?.pickupLocationType ||
    'savera_main'
  ).trim().toLowerCase();
  const cs = (order.corner_statuses && typeof order.corner_statuses === 'object')
    ? order.corner_statuses
    : ((order.cornerStatuses && typeof order.cornerStatuses === 'object')
      ? order.cornerStatuses
      : (order.address_details?.cornerStatuses && typeof order.address_details.cornerStatuses === 'object'
        ? order.address_details.cornerStatuses
        : (order.addressDetails?.cornerStatuses && typeof order.addressDetails.cornerStatuses === 'object'
          ? order.addressDetails.cornerStatuses
          : null)));

  const seen = new Set();
  const directCornerIds = [];
  const addCid = (cid) => {
    const clean = String(cid || '').trim().toLowerCase();
    if (!clean || clean === 'main' || seen.has(clean)) return;
    seen.add(clean);
    directCornerIds.push(clean);
  };

  let hasPendingMain = false;
  let hasPendingBringToSavera = false;
  if (cs) {
    for (const [key, slot] of Object.entries(cs)) {
      if (!slot || typeof slot !== 'object') continue;
      const st = String(slot.status || 'pending').trim().toLowerCase();
      if (st === 'rejected' || st === 'handed_over') continue;
      if (key === 'main' || slot.type === 'main') {
        hasPendingMain = true;
        continue;
      }
      const mode = String(slot.handoverMode || slot.handover_mode || '').trim().toLowerCase();
      if (mode === 'rider_direct' || (!mode && pickupType === 'outside_corner')) {
        addCid(slot.cornerId || slot.corner_id || key);
      } else if (mode === 'bring_to_savera') {
        hasPendingBringToSavera = true;
      }
    }
  }

  const explicitDirectList = order.address_details?.directCornerIds ?? order.addressDetails?.directCornerIds ?? order.directCornerIds;
  if (directCornerIds.length === 0 && Array.isArray(explicitDirectList)) {
    for (const cid of explicitDirectList) {
      const clean = String(cid || '').trim().toLowerCase();
      const slotStatus = String(cs?.[clean]?.status || 'pending').trim().toLowerCase();
      if (clean && slotStatus !== 'rejected' && slotStatus !== 'handed_over') {
        addCid(clean);
      }
    }
  }

  if (directCornerIds.length === 0 && (pickupType === 'outside_corner' || pickupType === 'multi_corner')) {
    const primaryCid = String(order.pickup_corner_id || order.pickupCornerId || '').trim().toLowerCase();
    const primaryStatus = String(cs?.[primaryCid]?.status || 'pending').trim().toLowerCase();
    if (primaryCid && primaryStatus !== 'rejected' && primaryStatus !== 'handed_over') {
      addCid(primaryCid);
    } else {
      const accounting = order.address_details?.cornerAccounting || order.addressDetails?.cornerAccounting || order.cornerAccounting;
      if (accounting && typeof accounting === 'object') {
        for (const k of Object.keys(accounting)) {
          const cleanK = String(k || '').trim().toLowerCase();
          const slotStatus = String(cs?.[cleanK]?.status || 'pending').trim().toLowerCase();
          if (cleanK && cleanK !== 'main' && slotStatus !== 'rejected' && slotStatus !== 'handed_over') {
            addCid(cleanK);
            if (pickupType === 'outside_corner') break;
          }
        }
      }
    }
  }

  const includesMainKitchen = pickupType === 'savera_main'
    ? true
    : (pickupType === 'multi_corner' && (
        hasPendingMain ||
        hasPendingBringToSavera ||
        order.address_details?.needsSaveraPickup === true ||
        order.addressDetails?.needsSaveraPickup === true ||
        directCornerIds.length === 0
      ));

  return {
    pickupLocationType: pickupType,
    directCornerIds,
    includesMainKitchen
  };
}

function resolveThresholdTierDiscount(eligibleSubtotal, settings = {}) {
  if (!eligibleSubtotal || eligibleSubtotal <= 0) return { discount: 0, appliedDeal: null };
  if (Array.isArray(settings?.unlockedDealsThresholds) && settings.unlockedDealsThresholds.length > 0) {
    const sorted = [...settings.unlockedDealsThresholds].sort((a, b) => (Number(b.minSpend) || 0) - (Number(a.minSpend) || 0));
    const matched = sorted.find(t => eligibleSubtotal >= (Number(t.minSpend) || 0));
    if (matched) {
      const rawPct = Number(matched.discountPercent) || 0;
      const safePct = Math.min(Math.max(rawPct, 0), 50);
      return {
        discount: Math.round((eligibleSubtotal * safePct) / 100),
        appliedDeal: {
          label: matched.label || `${safePct}% Deal`,
          discountPercent: safePct,
          minSpend: Number(matched.minSpend) || 0
        }
      };
    }
  }
  const dealsMin = (settings?.unlockedDealsMinOrder !== null && settings?.unlockedDealsMinOrder !== undefined && settings?.unlockedDealsMinOrder !== '' && Number.isFinite(Number(settings.unlockedDealsMinOrder)))
    ? Math.max(10, Number(settings.unlockedDealsMinOrder))
    : 299;
  const dealsPct = (settings?.unlockedDealsDiscountPct !== null && settings?.unlockedDealsDiscountPct !== undefined && settings?.unlockedDealsDiscountPct !== '' && Number.isFinite(Number(settings.unlockedDealsDiscountPct)))
    ? Math.min(50, Math.max(1, Number(settings.unlockedDealsDiscountPct)))
    : 15;

  if (eligibleSubtotal >= dealsMin) {
    return {
      discount: Math.round((eligibleSubtotal * dealsPct) / 100),
      appliedDeal: {
        label: settings?.unlockedDealsTitle || `${dealsPct}% Wholesale Deal`,
        discountPercent: dealsPct,
        minSpend: dealsMin
      }
    };
  }
  return { discount: 0, appliedDeal: null };
}

/**
 * Evaluates full corner-aware checkout totals, discounts (with caps & 3-way split),
 * delivery fees (Main vs Corner-Only Free/Fixed/Rider-Distance), and PUBG routing.
 */
export function evaluateCornerAwareCheckout({
  verifiedItems = [],
  cornersMap = new Map(),
  storeSettings = {},
  activePromo = null,
  roadDistFromAnchor = null,
  customerCoords = null
} = {}) {
  let subtotal = 0;
  let mainCouponEligibleSubtotal = 0;
  let mainDealEligibleSubtotal = 0;
  const outsideSubtotals = new Map();

  for (const item of verifiedItems) {
    const itemTotal = Number(item.total ?? ((Number(item.price) || 0) * (Number(item.quantity) || 1))) || 0;
    subtotal += itemTotal;
    const cid = item.cornerId ? String(item.cornerId).trim().toLowerCase() : null;
    const corner = cid ? cornersMap.get(cid) : null;
    const cType = item.cornerType || (corner ? corner.cornerType : null);

    if (cType === 'outside' && cid) {
      outsideSubtotals.set(cid, (outsideSubtotals.get(cid) || 0) + itemTotal);
    } else if (cType === 'personal' && corner) {
      if (corner.offersEnabled) {
        mainCouponEligibleSubtotal += itemTotal;
        mainDealEligibleSubtotal += itemTotal;
      }
    } else {
      mainCouponEligibleSubtotal += itemTotal;
      mainDealEligibleSubtotal += itemTotal;
    }
  }

  const routing = buildOrderCornerRouting(verifiedItems, cornersMap, storeSettings);
  const cornerAccounting = {};
  for (const cid of routing.outsideCornerIds) {
    const cItems = verifiedItems.filter(it => it.cornerId === cid);
    const grossCustomer = cItems.reduce((sum, it) => sum + (Number(it.total) || 0), 0);
    const cornerBaseTotal = cItems.reduce((sum, it) => sum + ((Number(it.cornerPrice ?? it.price) || 0) * (Number(it.quantity) || 1)), 0);
    const ownerMarkupTotal = cItems.reduce((sum, it) => sum + ((Number(it.ownerMarkup) || 0) * (Number(it.quantity) || 1)), 0);
    const corner = cornersMap.get(cid);
    cornerAccounting[cid] = {
      cornerId: cid,
      cornerName: corner?.name || cid,
      customerSales: grossCustomer,
      cornerBaseTotal,
      ownerMarkupTotal,
      promoDiscount: 0,
      dealDiscount: 0,
      cornerDeduction: 0,
      ownerDeduction: 0,
      bearerMode: corner?.couponBearerMode || 'savera'
    };
  }

  // 1. Dynamic Pricing (Unlocked Deals) — strictly isolated per outlet base
  let mainDealDiscount = 0;
  let mainAppliedDeal = null;
  let appliedDeal = null;
  const cornerDeals = {};
  if (storeSettings?.unlockedDealsEnabled && mainDealEligibleSubtotal > 0) {
    const mainRes = resolveThresholdTierDiscount(mainDealEligibleSubtotal, storeSettings);
    mainDealDiscount = mainRes.discount;
    mainAppliedDeal = mainRes.appliedDeal;
    appliedDeal = mainRes.appliedDeal;
  }

  let cornerDealDiscountTotal = 0;
  const masterDynamicAllowed = storeSettings?.cornersDynamicPricingMasterEnabled !== false;
  if (masterDynamicAllowed) {
    for (const [cid, cSub] of outsideSubtotals.entries()) {
      const corner = cornersMap.get(cid);
      if (!corner || !corner.dynamicPricingEnabled) continue;
      const cMin = (corner.dynamicPricingMinOrder !== null && corner.dynamicPricingMinOrder !== undefined)
        ? Math.max(10, Number(corner.dynamicPricingMinOrder))
        : (Number(storeSettings?.unlockedDealsMinOrder) || 299);
      const cPct = (corner.dynamicPricingDiscountPct !== null && corner.dynamicPricingDiscountPct !== undefined)
        ? Math.min(50, Math.max(1, Number(corner.dynamicPricingDiscountPct)))
        : Math.min(50, Math.max(1, Number(storeSettings?.unlockedDealsDiscountPct) || 15));
      const cDeal = cSub >= cMin ? Math.round((cSub * cPct) / 100) : 0;
      cornerDeals[cid] = {
        cornerId: cid,
        cornerName: corner.name,
        minOrder: cMin,
        discountPct: cPct,
        discount: cDeal,
        unlocked: cSub >= cMin && cDeal > 0,
        baseSubtotal: cSub,
        label: `${corner.name} ${cPct}% Deal`
      };
      if (cSub >= cMin && cDeal > 0) {
        cornerDealDiscountTotal += cDeal;
        const split = splitDiscountByBearer(cDeal, corner.couponBearerMode);
        cornerAccounting[cid].dealDiscount += cDeal;
        cornerAccounting[cid].cornerDeduction += split.cornerDeduction;
        cornerAccounting[cid].ownerDeduction += split.ownerDeduction;
        if (!appliedDeal) {
          appliedDeal = {
            label: `${corner.name} ${cPct}% Deal`,
            discountPercent: cPct,
            minSpend: cMin
          };
        }
      }
    }
  }
  const dealDiscount = mainDealDiscount + cornerDealDiscountTotal;

  // 2. Promo Coupons (Store + Per-Corner Caps + 3-Way Split) — strictly separate outlet offer bases
  let promoDiscount = 0;
  let mainPromoDiscount = 0;
  let cornerPromoDiscountTotal = 0;
  let appliedPromo = null;
  let promoFreeDelivery = false;

  const isOfferActive = storeSettings?.offerActive !== false;
  const cleanCode = activePromo && typeof activePromo === 'string' ? activePromo.trim().toUpperCase() : '';
  const masterCouponsAllowed = storeSettings?.cornersCouponsMasterEnabled !== false;

  if (cleanCode) {
    const configCode = String(storeSettings?.offerCode || storeSettings?.offerPromoCode || 'SAVERA20').trim().toUpperCase();
    let storeMatchedRule = null;

    if (isOfferActive) {
      if (cleanCode === configCode) {
        const minOrder = (storeSettings?.offerMinOrder !== undefined && storeSettings?.offerMinOrder !== null)
          ? Number(storeSettings.offerMinOrder)
          : 199;
        const discType = String(storeSettings?.offerDiscountType || 'percent').toLowerCase();
        const isFlat = (discType === 'flat' || discType === 'fixed' || discType === 'amount');
        const rawPct = Number(storeSettings?.offerDiscountPercent || storeSettings?.offerDiscountAmount);
        const pct = Number.isFinite(rawPct) ? Math.min(50, Math.max(1, rawPct)) : 20;
        const flatAmt = Math.max(0, Number(storeSettings?.offerDiscountAmount || 50));
        storeMatchedRule = {
          code: cleanCode,
          minOrder,
          isFlat,
          pct,
          flatAmt,
          freeDelivery: storeSettings?.offerFreeDelivery !== false
        };
      } else if (cleanCode === 'SAVERA20') {
        const minOrder = (storeSettings?.offerMinOrder !== undefined && storeSettings?.offerMinOrder !== null)
          ? Number(storeSettings.offerMinOrder)
          : 199;
        storeMatchedRule = { code: 'SAVERA20', minOrder, isFlat: false, pct: 20, flatAmt: 0, freeDelivery: false };
      } else if (cleanCode === 'SAVE10') {
        storeMatchedRule = { code: 'SAVE10', minOrder: 149, isFlat: false, pct: 10, flatAmt: 0, freeDelivery: false };
      }
    }

    // Evaluate Main Kitchen & each Outside Corner independently against its own offer base (never combine subtotals across outlets)
    const mainQualifiesStoreRule = Boolean(
      storeMatchedRule &&
      mainCouponEligibleSubtotal > 0 &&
      mainCouponEligibleSubtotal >= storeMatchedRule.minOrder
    );

    const eligibleOutsideCorners = [];
    let cornersStoreQualifyingSum = 0;
    if (masterCouponsAllowed) {
      for (const [cid, cSub] of outsideSubtotals.entries()) {
        const corner = cornersMap.get(cid);
        if (!corner || !corner.promoAllowed || cSub <= 0) continue;
        const matchesCornerCode = Boolean(corner.promoCode && cleanCode === corner.promoCode);
        const qualifiesStoreRuleOnOwnBase = Boolean(
          !matchesCornerCode &&
          !corner.promoCode &&
          storeMatchedRule &&
          cSub >= storeMatchedRule.minOrder
        );
        if (matchesCornerCode || qualifiesStoreRuleOnOwnBase) {
          eligibleOutsideCorners.push({ cid, corner, cSub, matchesCornerCode, qualifiesStoreRuleOnOwnBase });
          if (qualifiesStoreRuleOnOwnBase) {
            cornersStoreQualifyingSum += cSub;
          }
        }
      }
    }

    const storeFlatQualifyingSum = (mainQualifiesStoreRule ? mainCouponEligibleSubtotal : 0) + cornersStoreQualifyingSum;

    let mainPromoPart = 0;
    if (mainQualifiesStoreRule) {
      if (storeMatchedRule.isFlat) {
        const shareRatio = storeFlatQualifyingSum > 0 ? (mainCouponEligibleSubtotal / storeFlatQualifyingSum) : 0;
        mainPromoPart = Math.min(
          mainCouponEligibleSubtotal,
          Math.round(storeMatchedRule.flatAmt * shareRatio)
        );
      } else {
        mainPromoPart = Math.min(
          mainCouponEligibleSubtotal,
          Math.round((mainCouponEligibleSubtotal * storeMatchedRule.pct) / 100)
        );
      }
      if (storeMatchedRule.freeDelivery) {
        promoFreeDelivery = true;
      }
    }

    let cornersPromoPart = 0;
    for (const entry of eligibleOutsideCorners) {
      let rawCornerDisc = 0;
      if (entry.matchesCornerCode) {
        if (entry.corner.promoMaxPercent !== null && Number(entry.corner.promoMaxPercent) > 0) {
          rawCornerDisc = Math.round((entry.cSub * Math.min(50, Number(entry.corner.promoMaxPercent))) / 100);
        } else if (entry.corner.promoMaxAmount !== null && Number(entry.corner.promoMaxAmount) > 0) {
          rawCornerDisc = Math.round(Number(entry.corner.promoMaxAmount));
        }
        if (entry.corner.promoMaxAmount !== null && Number(entry.corner.promoMaxAmount) > 0) {
          rawCornerDisc = Math.min(rawCornerDisc, Math.round(Number(entry.corner.promoMaxAmount)));
        }
      } else if (entry.qualifiesStoreRuleOnOwnBase && storeMatchedRule) {
        if (storeMatchedRule.isFlat) {
          const shareRatio = storeFlatQualifyingSum > 0 ? (entry.cSub / storeFlatQualifyingSum) : 0;
          rawCornerDisc = Math.round(storeMatchedRule.flatAmt * shareRatio);
        } else {
          rawCornerDisc = Math.round((entry.cSub * storeMatchedRule.pct) / 100);
        }
        if (entry.corner.promoMaxPercent !== null && Number(entry.corner.promoMaxPercent) > 0) {
          const maxPctCap = Math.round((entry.cSub * Math.min(50, Number(entry.corner.promoMaxPercent))) / 100);
          rawCornerDisc = Math.min(rawCornerDisc, maxPctCap);
        }
        if (entry.corner.promoMaxAmount !== null && Number(entry.corner.promoMaxAmount) > 0) {
          rawCornerDisc = Math.min(rawCornerDisc, Math.round(Number(entry.corner.promoMaxAmount)));
        }
      }
      const capped = Math.max(0, Math.min(rawCornerDisc, entry.cSub));
      cornersPromoPart += capped;
      if (capped > 0) {
        const split = splitDiscountByBearer(capped, entry.corner.couponBearerMode);
        cornerAccounting[entry.cid].promoDiscount += capped;
        cornerAccounting[entry.cid].cornerDeduction += split.cornerDeduction;
        cornerAccounting[entry.cid].ownerDeduction += split.ownerDeduction;
      }
    }

    mainPromoDiscount = mainPromoPart;
    cornerPromoDiscountTotal = cornersPromoPart;
    promoDiscount = mainPromoDiscount + cornerPromoDiscountTotal;
    if (promoDiscount > 0 || (mainQualifiesStoreRule && storeMatchedRule?.freeDelivery)) {
      appliedPromo = storeMatchedRule ? storeMatchedRule.code : cleanCode;
    }
  }

  const effectiveDiscount = Math.min(promoDiscount + dealDiscount, subtotal);
  for (const cid of Object.keys(cornerAccounting)) {
    const acc = cornerAccounting[cid];
    if (acc.cornerDeduction > acc.cornerBaseTotal) {
      const overflow = acc.cornerDeduction - acc.cornerBaseTotal;
      acc.cornerDeduction = acc.cornerBaseTotal;
      acc.ownerDeduction += overflow;
    }
    acc.netCornerShare = Math.max(0, acc.cornerBaseTotal - acc.cornerDeduction);
    acc.netOwnerMarkup = acc.ownerMarkupTotal - acc.ownerDeduction;
  }
  const finalAppliedType = (promoDiscount > 0 && dealDiscount > 0)
    ? 'combined_deals_promo'
    : (dealDiscount > 0 ? 'unlocked_deal' : (promoDiscount > 0 ? 'promo' : null));

  // 3. Delivery Fee Engine (Distance-aware Dual-Dot + Extended Per-KM + COD Cutoff)
  const distEval = resolveOrderDistanceAndRules({
    items: verifiedItems,
    cornersMap,
    storeSettings,
    customerCoords,
    anchorCoords: RESTAURANT_ANCHOR,
    routingOverride: routing,
    roadDistOverride: roadDistFromAnchor
  });

  let deliveryFee = 0;
  let baseDeliveryFee = 0;
  let extendedDistanceFee = 0;
  let feeDistanceKm = distEval.distanceKm;
  let feeBaseRadiusKm = distEval.baseRadiusKm;
  let feeExtraPerKmFee = distEval.extraPerKmFee;

  if (routing.orderScope === 'outside_only') {
    let maxFee = 0;
    let bestBaseFee = 0;
    let bestExtendedFee = 0;
    let bestFeeDistKm = distEval.distanceKm;
    let bestFeeBaseRadiusKm = distEval.baseRadiusKm;
    let bestFeeExtraPerKmFee = distEval.extraPerKmFee;
    for (const cid of routing.outsideCornerIds) {
      const corner = cornersMap.get(cid) || { id: cid, name: cid, cornerType: 'outside', cornerOnlyDeliveryMode: 'free', cornerOnlyDeliveryFee: 0 };
      const cMeta = distEval.perCorner?.[cid] || {};
      const cDistKm = (cMeta.distanceKm !== null && cMeta.distanceKm !== undefined)
        ? cMeta.distanceKm
        : roadDistFromAnchor;
      const cBaseKm = cMeta.baseRadiusKm ?? distEval.baseRadiusKm;
      const cExtraRate = cMeta.extraPerKmFee ?? distEval.extraPerKmFee;
      if (corner.cornerOnlyDeliveryMode === 'rider_distance') {
        const riderDistFee = computeCornerRiderDistanceFee(cDistKm, storeSettings);
        if (riderDistFee > maxFee || (riderDistFee === maxFee && maxFee === 0)) {
          maxFee = riderDistFee;
          bestBaseFee = riderDistFee;
          bestExtendedFee = 0;
          bestFeeDistKm = cDistKm;
          bestFeeBaseRadiusKm = cBaseKm;
          bestFeeExtraPerKmFee = 0;
        }
      } else {
        const baseFee = corner.cornerOnlyDeliveryMode === 'fixed'
          ? Math.max(0, Math.round(Number(corner.cornerOnlyDeliveryFee) || 0))
          : 0;
        const extFee = computeExtendedDistanceSurcharge(
          cDistKm,
          cBaseKm,
          cExtraRate
        );
        const totalCornerFee = baseFee + extFee;
        if (totalCornerFee > maxFee || (totalCornerFee === maxFee && (extFee > bestExtendedFee || maxFee === 0))) {
          maxFee = totalCornerFee;
          bestBaseFee = baseFee;
          bestExtendedFee = extFee;
          bestFeeDistKm = cDistKm;
          bestFeeBaseRadiusKm = cBaseKm;
          bestFeeExtraPerKmFee = cExtraRate;
        }
      }
    }
    deliveryFee = maxFee;
    baseDeliveryFee = bestBaseFee;
    extendedDistanceFee = bestExtendedFee;
    feeDistanceKm = bestFeeDistKm;
    feeBaseRadiusKm = bestFeeBaseRadiusKm;
    feeExtraPerKmFee = bestFeeExtraPerKmFee;
  } else {
    const isFreeDeliveryEnabled = storeSettings?.freeDeliveryEnabled !== false;
    const freeThreshold = (typeof storeSettings?.freeDeliveryThreshold === 'number' || (storeSettings?.freeDeliveryThreshold !== undefined && !Number.isNaN(Number(storeSettings?.freeDeliveryThreshold))))
      ? Number(storeSettings.freeDeliveryThreshold)
      : 250;
    const rawStandardFee = (typeof storeSettings?.deliveryFeeStandard === 'number' || (storeSettings?.deliveryFeeStandard !== undefined && !Number.isNaN(Number(storeSettings?.deliveryFeeStandard))))
      ? Number(storeSettings.deliveryFeeStandard)
      : (typeof storeSettings?.deliveryFee === 'number' || (storeSettings?.deliveryFee !== undefined && !Number.isNaN(Number(storeSettings?.deliveryFee))))
        ? Number(storeSettings.deliveryFee)
        : 40;
    const standardFee = Number.isFinite(rawStandardFee) ? Math.max(0, Math.round(rawStandardFee)) : 40;
    baseDeliveryFee = (promoFreeDelivery || (isFreeDeliveryEnabled && (freeThreshold === 0 || (freeThreshold > 0 && subtotal >= freeThreshold))))
      ? 0
      : standardFee;
    const kitchenDistKm = distEval.distanceKm ?? roadDistFromAnchor;
    extendedDistanceFee = computeExtendedDistanceSurcharge(
      kitchenDistKm,
      distEval.baseRadiusKm,
      distEval.extraPerKmFee
    );
    deliveryFee = baseDeliveryFee + extendedDistanceFee;
    feeDistanceKm = kitchenDistKm;
    feeBaseRadiusKm = distEval.baseRadiusKm;
    feeExtraPerKmFee = distEval.extraPerKmFee;
  }

  const enrichedDistEval = {
    ...distEval,
    feeDistanceKm,
    feeBaseRadiusKm,
    feeExtraPerKmFee
  };

  return {
    subtotal,
    discount: effectiveDiscount,
    promoDiscount,
    dealDiscount,
    mainDealEligibleSubtotal,
    mainCouponEligibleSubtotal,
    mainDealDiscount,
    cornerDealDiscountTotal,
    mainAppliedDeal,
    cornerDeals,
    mainPromoDiscount,
    cornerPromoDiscountTotal,
    outsideSubtotals: Object.fromEntries(outsideSubtotals.entries()),
    discountType: finalAppliedType,
    appliedPromo: (finalAppliedType === 'promo' || finalAppliedType === 'combined_deals_promo') ? appliedPromo : null,
    appliedDeal: (finalAppliedType === 'unlocked_deal' || finalAppliedType === 'combined_deals_promo') ? appliedDeal : null,
    deliveryFee,
    baseDeliveryFee,
    extendedDistanceFee,
    distanceEval: enrichedDistEval,
    routing,
    cornerAccounting
  };
}

export function extractOrderCornerIds(order) {
  if (!order || typeof order !== 'object') return [];
  const ids = new Set();
  if (order.corner_statuses && typeof order.corner_statuses === 'object') {
    for (const k of Object.keys(order.corner_statuses)) {
      if (k && k !== 'main') ids.add(String(k).trim().toLowerCase());
    }
  }
  if (order.cornerStatuses && typeof order.cornerStatuses === 'object') {
    for (const k of Object.keys(order.cornerStatuses)) {
      if (k && k !== 'main') ids.add(String(k).trim().toLowerCase());
    }
  }
  if (Array.isArray(order.items)) {
    for (const item of order.items) {
      const cid = item?.cornerId ?? item?.corner_id;
      if (cid && String(cid).trim()) ids.add(String(cid).trim().toLowerCase());
    }
  }
  return Array.from(ids);
}

export function sanitizeCornerInput(rawCorner) {
  if (!rawCorner || typeof rawCorner !== 'object') return null;
  const rawId = String(rawCorner.id || rawCorner.name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const name = String(rawCorner.name || '').trim().slice(0, 80);
  if (!rawId || !name) return null;

  const cornerType = (rawCorner.corner_type ?? rawCorner.cornerType) === 'personal' ? 'personal' : 'outside';
  const handoverRaw = String(rawCorner.handover_mode ?? rawCorner.handoverMode ?? 'auto').trim().toLowerCase();
  const handoverMode = ['auto', 'always_savera', 'always_direct'].includes(handoverRaw) ? handoverRaw : 'auto';
  const delivRaw = String(rawCorner.corner_only_delivery_mode ?? rawCorner.cornerOnlyDeliveryMode ?? 'free').trim().toLowerCase();
  const delivMode = ['free', 'fixed', 'rider_distance'].includes(delivRaw) ? delivRaw : 'free';
  const bearerRaw = String(rawCorner.coupon_bearer_mode ?? rawCorner.couponBearerMode ?? 'savera').trim().toLowerCase();
  const bearerMode = ['savera', 'split_50_50', 'corner'].includes(bearerRaw) ? bearerRaw : 'savera';

  const toNullableNum = (val) => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  };

  const promoCodeRaw = rawCorner.promo_code ?? rawCorner.promoCode ?? null;
  const cleanPromoCode = promoCodeRaw && String(promoCodeRaw).trim()
    ? String(promoCodeRaw).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24)
    : null;

  return {
    id: rawId,
    name,
    emoji: String(rawCorner.emoji || (cornerType === 'personal' ? '🍨' : '🏪')).trim().slice(0, 8),
    image: String(rawCorner.image || '').trim().slice(0, 400),
    location_label: String(rawCorner.location_label ?? rawCorner.locationLabel ?? (cornerType === 'personal' ? 'Inside Corner' : 'Outside Corner')).trim().slice(0, 80),
    corner_type: cornerType,
    is_enabled_by_kitchen: (rawCorner.is_enabled_by_kitchen ?? rawCorner.isEnabledByKitchen) !== false,
    is_open_by_corner: cornerType === 'personal' ? true : ((rawCorner.is_open_by_corner ?? rawCorner.isOpenByCorner) !== false),
    lat: cornerType === 'outside' ? toNullableNum(rawCorner.lat) : null,
    lng: cornerType === 'outside' ? toNullableNum(rawCorner.lng) : null,
    address_label: cornerType === 'outside' ? String(rawCorner.address_label ?? rawCorner.addressLabel ?? '').trim().slice(0, 200) : '',
    handover_mode: handoverMode,
    corner_only_delivery_mode: delivMode,
    corner_only_delivery_fee: Math.max(0, Math.round(Number(rawCorner.corner_only_delivery_fee ?? rawCorner.cornerOnlyDeliveryFee ?? 0) || 0)),
    offers_enabled: Boolean(rawCorner.offers_enabled ?? rawCorner.offersEnabled ?? false),
    promo_allowed: cornerType === 'personal'
      ? Boolean(rawCorner.offers_enabled ?? rawCorner.offersEnabled ?? false)
      : Boolean(rawCorner.promo_allowed ?? rawCorner.promoAllowed ?? false),
    promo_code: cornerType === 'outside' ? cleanPromoCode : null,
    promo_max_percent: cornerType === 'outside' ? toNullableNum(rawCorner.promo_max_percent ?? rawCorner.promoMaxPercent) : null,
    promo_max_amount: cornerType === 'outside' ? toNullableNum(rawCorner.promo_max_amount ?? rawCorner.promoMaxAmount) : null,
    coupon_bearer_mode: cornerType === 'outside' ? bearerMode : 'savera',
    dynamic_pricing_enabled: cornerType === 'personal'
      ? Boolean(rawCorner.offers_enabled ?? rawCorner.offersEnabled ?? false)
      : Boolean(rawCorner.dynamic_pricing_enabled ?? rawCorner.dynamicPricingEnabled ?? false),
    dynamic_pricing_min_order: cornerType === 'outside' ? toNullableNum(rawCorner.dynamic_pricing_min_order ?? rawCorner.dynamicPricingMinOrder) : null,
    dynamic_pricing_discount_pct: cornerType === 'outside' ? toNullableNum(rawCorner.dynamic_pricing_discount_pct ?? rawCorner.dynamicPricingDiscountPct) : null,
    default_software_fee: cornerType === 'outside' ? Math.max(0, Math.round(Number(rawCorner.default_software_fee ?? rawCorner.defaultSoftwareFee ?? 0) || 0)) : 0,
    sort_order: Number.isFinite(Number(rawCorner.sort_order ?? rawCorner.sortOrder)) ? Math.round(Number(rawCorner.sort_order ?? rawCorner.sortOrder)) : 0,
    prep_min_mins: (() => {
      const pMin = parseOptionalPrepMins(rawCorner.prep_min_mins ?? rawCorner.prepMinMins, 0, 180);
      const pMax = parseOptionalPrepMins(rawCorner.prep_max_mins ?? rawCorner.prepMaxMins, 0, 240);
      if (pMin === null && pMax === null) return null;
      return pMin !== null ? pMin : Math.min(180, pMax);
    })(),
    prep_max_mins: (() => {
      const pMin = parseOptionalPrepMins(rawCorner.prep_min_mins ?? rawCorner.prepMinMins, 0, 180);
      const pMax = parseOptionalPrepMins(rawCorner.prep_max_mins ?? rawCorner.prepMaxMins, 0, 240);
      if (pMin === null && pMax === null) return null;
      const effMin = pMin !== null ? pMin : Math.min(180, pMax);
      return pMax !== null ? Math.max(effMin, pMax) : effMin;
    })(),
    ...(() => {
      const customEnabled = cornerType === 'outside' && Boolean(
        rawCorner.custom_delivery_rules_enabled ?? rawCorner.customDeliveryRulesEnabled
      );
      if (!customEnabled) {
        return {
          custom_delivery_rules_enabled: false,
          delivery_base_radius_km: null,
          delivery_max_radius_km: null,
          delivery_extra_per_km_fee: null,
          cod_distance_limit_enabled: null,
          cod_max_distance_km: null
        };
      }
      const maxKm = parseOptionalRadiusKm(
        rawCorner.delivery_max_radius_km ?? rawCorner.deliveryMaxRadiusKm,
        1,
        100
      ) ?? 7;
      const rawBase = parseOptionalRadiusKm(
        rawCorner.delivery_base_radius_km ?? rawCorner.deliveryBaseRadiusKm,
        1,
        100
      );
      const baseKm = rawBase !== null ? Math.min(rawBase, maxKm) : Math.min(3, maxKm);
      const extraFee = parseOptionalNonNegFee(
        rawCorner.delivery_extra_per_km_fee ?? rawCorner.deliveryExtraPerKmFee,
        500
      ) ?? 0;
      const codEnabled = Boolean(rawCorner.cod_distance_limit_enabled ?? rawCorner.codDistanceLimitEnabled);
      const codMaxKm = parseOptionalRadiusKm(
        rawCorner.cod_max_distance_km ?? rawCorner.codMaxDistanceKm,
        1,
        100
      ) ?? 3;
      return {
        custom_delivery_rules_enabled: true,
        delivery_base_radius_km: baseKm,
        delivery_max_radius_km: maxKm,
        delivery_extra_per_km_fee: extraFee,
        cod_distance_limit_enabled: codEnabled,
        cod_max_distance_km: codMaxKm
      };
    })()
  };
}

/**
 * Sanitizes dish portion_variants for the isolated Outside Corner portal (/corner):
 * strips owner_markup, customer-facing markup prices, and legacyPairBackup snapshots.
 */
export function sanitizeCornerPortalPortionVariants(dish) {
  const norm = normalizePortionVariants(dish?.portionVariants ?? dish?.portion_variants);
  if (!norm) return null;
  const fallbackCornerRate = Math.max(0, Math.round(Number(dish?.corner_price ?? dish?.cornerPrice ?? dish?.price ?? 0) || 0));
  const portions = norm.portions.map((p) => {
    const cornerPrice = p.cornerPrice !== undefined
      ? Math.max(0, Math.round(Number(p.cornerPrice) || 0))
      : Math.max(0, Math.round(Number(p.price ?? fallbackCornerRate) || 0));
    return {
      key: p.key,
      label: p.label || (p.key === 'half' ? 'Half' : 'Full'),
      price: cornerPrice,
      cornerPrice,
      inStock: p.inStock !== false
    };
  });
  return {
    enabled: true,
    defaultPortion: norm.defaultPortion || 'full',
    portions
  };
}

/**
 * Projects dishes for the isolated Outside Corner portal (/corner).
 * Strictly sets `price` to the Corner Base Price (`corner_price`) and strips
 * `owner_markup` and customer-facing markup so Corner vendors only see their own rates.
 */
export function buildCornerPortalDishes(dishes = [], pricingRows = [], cornerId = '') {
  const cleanCid = String(cornerId || '').trim().toLowerCase();
  if (!cleanCid) return [];
  const pricingMap = new Map();
  for (const row of (pricingRows || [])) {
    if (row && (row.dish_id || row.dishId)) {
      pricingMap.set(String(row.dish_id || row.dishId), row);
    }
  }
  return (dishes || [])
    .filter(d => d && String(d.corner_id ?? d.cornerId ?? '').trim().toLowerCase() === cleanCid)
    .map(d => {
      const pRow = pricingMap.get(String(d.id));
      const basePrice = pRow
        ? Math.max(0, Number(pRow.corner_price ?? pRow.cornerPrice ?? 0))
        : Math.max(0, Number(d.corner_price ?? d.cornerPrice ?? d.price ?? 0));
      const portionVariants = sanitizeCornerPortalPortionVariants({ ...d, cornerPrice: basePrice });
      const rawInStock = d.in_stock !== false && d.inStock !== false;
      const effectiveInStock = portionVariants
        ? resolveEffectivePortionsInStock({ portionVariants }, rawInStock)
        : rawInStock;
      return {
        id: d.id,
        name: d.name,
        category: d.category,
        categoryName: d.category_name ?? d.categoryName ?? '',
        cornerId: cleanCid,
        price: basePrice,
        cornerPrice: basePrice,
        image: d.image || '',
        badge: d.badge || '',
        diet: d.diet || '',
        inStock: effectiveInStock,
        stockOutDate: d.stock_out_date ?? d.stockOutDate ?? null,
        stockOutMode: d.stock_out_mode ?? d.stockOutMode ?? null,
        sortOrder: d.sort_order ?? d.sortOrder ?? null,
        ...(portionVariants ? { portionVariants } : {})
      };
    });
}

/**
 * Computes normalized DB update fields for `corner_toggle_stock` (whole dish or single Half/Full portion),
 * ensuring turning a portioned dish ON also re-enables portions when all were out of stock.
 */
export function buildCornerStockTogglePatch(existingDish = null, payload = {}, refTime = Date.now()) {
  const rawMode = String(payload.mode || (payload.in_stock === true ? 'on' : (payload.stock_out_mode || 'today'))).trim().toLowerCase();
  const isOn = rawMode === 'on' || payload.in_stock === true;
  const rawPortionKey = String(payload.portionKey ?? payload.portion_key ?? '').trim().toLowerCase();
  const targetPortionKey = (rawPortionKey === 'half' || rawPortionKey === 'full') ? rawPortionKey : '';
  const dayKey = getOperationalDayKey(refTime);

  const existingVariants = normalizePortionVariants(existingDish?.portion_variants ?? existingDish?.portionVariants);

  if (targetPortionKey && existingVariants) {
    const parentWasOut = Boolean(existingDish && (existingDish.in_stock === false || existingDish.inStock === false));
    const nextPortions = existingVariants.portions.map(p => {
      if (p.key === targetPortionKey) {
        return { ...p, inStock: isOn };
      }
      // If parent was wholly marked out earlier while portions were marked available, preserve non-target portions as out when turning only 1 portion ON
      return (isOn && parentWasOut) ? { ...p, inStock: false } : p;
    });
    const anyInStock = nextPortions.some(p => p.inStock !== false);
    const nextVariants = { ...existingVariants, portions: nextPortions };
    const stockOutMode = anyInStock ? null : (rawMode === 'manual' ? 'manual' : 'today');
    const stockOutDate = anyInStock ? null : (stockOutMode === 'today' ? dayKey : null);
    return {
      isOn,
      targetPortionKey,
      hasPortionsPatch: true,
      updateFields: {
        in_stock: anyInStock,
        stock_out_mode: stockOutMode,
        stock_out_date: stockOutDate,
        portion_variants: nextVariants
      },
      fallbackFields: { in_stock: anyInStock }
    };
  }

  const stockOutMode = isOn ? null : (rawMode === 'manual' ? 'manual' : 'today');
  const stockOutDate = isOn ? null : (stockOutMode === 'today' ? dayKey : null);
  let restockedVariants = null;
  if (isOn && existingVariants && !existingVariants.portions.some(p => p.inStock !== false)) {
    restockedVariants = {
      ...existingVariants,
      portions: existingVariants.portions.map(p => ({ ...p, inStock: true }))
    };
  }

  return {
    isOn,
    targetPortionKey: '',
    hasPortionsPatch: Boolean(restockedVariants),
    updateFields: {
      in_stock: isOn,
      stock_out_mode: stockOutMode,
      stock_out_date: stockOutDate,
      ...(restockedVariants ? { portion_variants: restockedVariants } : {})
    },
    fallbackFields: { in_stock: isOn }
  };
}

/**
 * Monotonically merges two cornerStatuses maps so concurrent Kitchen/Corner A/Corner B
 * mutations never revert another participant's higher-ranked status or metadata.
 */
export function mergeMonotonicCornerStatuses(latestStatuses, incomingStatuses) {
  const RANK = { pending: 0, accepted: 1, cooking: 2, handed_over: 3, ready: 3, rejected: 4 };
  const merged = (latestStatuses && typeof latestStatuses === 'object')
    ? JSON.parse(JSON.stringify(latestStatuses))
    : {};
  if (!incomingStatuses || typeof incomingStatuses !== 'object') return merged;
  for (const [key, incSlot] of Object.entries(incomingStatuses)) {
    if (!incSlot || typeof incSlot !== 'object') continue;
    const prevSlot = merged[key];
    if (!prevSlot || typeof prevSlot !== 'object') {
      merged[key] = JSON.parse(JSON.stringify(incSlot));
      continue;
    }
    const prevRank = RANK[String(prevSlot.status || 'pending').toLowerCase()] ?? 0;
    const incRank = RANK[String(incSlot.status || 'pending').toLowerCase()] ?? 0;
    const prevTs = Number(prevSlot.updatedAt) || 0;
    const incTs = Number(incSlot.updatedAt) || 0;
    if (incRank > prevRank || (incRank === prevRank && incTs >= prevTs)) {
      merged[key] = { ...prevSlot, ...incSlot };
    } else {
      merged[key] = {
        ...incSlot,
        ...prevSlot,
        ...(prevSlot.prepMins === undefined && incSlot.prepMins !== undefined ? { prepMins: incSlot.prepMins } : {})
      };
    }
  }
  return merged;
}

/**
 * Evaluates PUBG Lobby state transition when an actor ('main' or cornerId) advances status.
 */
export function applyCornerLobbyTransition(order, actorId, targetStatus, now = Date.now(), meta = {}) {
  const cleanActor = String(actorId || '').trim().toLowerCase();
  const currentScope = String(order?.order_scope ?? order?.orderScope ?? order?.address_details?.orderScope ?? 'main_only');
  const rawStatuses = (order?.corner_statuses && typeof order.corner_statuses === 'object')
    ? JSON.parse(JSON.stringify(order.corner_statuses))
    : ((order?.cornerStatuses && typeof order.cornerStatuses === 'object')
      ? JSON.parse(JSON.stringify(order.cornerStatuses))
      : ((order?.address_details?.cornerStatuses && typeof order.address_details.cornerStatuses === 'object')
        ? JSON.parse(JSON.stringify(order.address_details.cornerStatuses))
        : ((order?.addressDetails?.cornerStatuses && typeof order.addressDetails.cornerStatuses === 'object')
          ? JSON.parse(JSON.stringify(order.addressDetails.cornerStatuses))
          : {})));

  const prevEntry = rawStatuses[cleanActor] || {};
  const RANK = { pending: 0, accepted: 1, cooking: 2, handed_over: 3, ready: 3, rejected: 4 };
  const prevStatusLower = String(prevEntry.status || 'pending').toLowerCase();
  const prevRank = RANK[prevStatusLower] ?? 0;
  const nextRank = RANK[targetStatus] ?? 0;

  if (prevStatusLower === 'rejected' && targetStatus !== 'rejected') {
    return { error: `Cannot advance ${cleanActor} status after rejection (${prevEntry.status} -> ${targetStatus})` };
  }
  if (targetStatus === 'rejected') {
    if (cleanActor === 'main') {
      return { error: 'Main kitchen cannot use corner reject action; use cancel_order instead' };
    }
    if (prevStatusLower === 'handed_over' || prevStatusLower === 'ready') {
      return { error: `Cannot reject after ${cleanActor} has already marked items ready/handed over` };
    }
  } else if (nextRank < prevRank) {
    return { error: `Cannot revert ${cleanActor} status backwards (${prevEntry.status} -> ${targetStatus})` };
  }

  const rawPrep = meta?.prepMins ?? meta?.prepMinutes;
  const parsedPrep = (rawPrep !== undefined && rawPrep !== null && rawPrep !== '')
    ? Math.round(Number(rawPrep))
    : NaN;
  const validPrepMins = (Number.isFinite(parsedPrep) && parsedPrep >= 1 && parsedPrep <= 180)
    ? parsedPrep
    : null;
  const cleanReason = targetStatus === 'rejected'
    ? (String(meta?.reason || 'Item(s) out of stock at corner').trim().slice(0, 180) || 'Item(s) out of stock at corner')
    : null;

  rawStatuses[cleanActor] = {
    ...prevEntry,
    status: targetStatus,
    ...(validPrepMins !== null ? { prepMins: validPrepMins } : {}),
    ...(targetStatus === 'accepted' && !prevEntry.acceptedAt ? { acceptedAt: now } : {}),
    ...(targetStatus === 'rejected' ? {
      rejectedAt: now,
      rejectionReason: cleanReason,
      ...(Array.isArray(meta?.unavailableDishIds) ? { unavailableDishIds: meta.unavailableDishIds.slice(0, 20) } : {})
    } : {}),
    updatedAt: now
  };

  // Determine whether every lobby participant is ready/handed_over or any corner rejected
  const participantKeys = Object.keys(rawStatuses);
  const pendingParticipants = [];
  const rejectedParticipants = [];
  const activeNonRejectedOutside = [];
  let allParticipantsReady = participantKeys.length > 0;

  for (const key of participantKeys) {
    const slot = rawStatuses[key];
    const s = String(slot?.status || 'pending').toLowerCase();
    const label = slot?.cornerName || (key === 'main' ? 'Main Kitchen' : key);
    if (s === 'rejected') {
      allParticipantsReady = false;
      rejectedParticipants.push(label);
      continue;
    }
    if (key !== 'main') {
      activeNonRejectedOutside.push(key);
    }
    const isDone = (key === 'main')
      ? (s === 'ready')
      : (s === 'handed_over' || s === 'ready');
    if (!isDone) {
      allParticipantsReady = false;
      pendingParticipants.push(label);
    }
  }

  let nextOrderStatus = order?.status || 'accepted';
  let nextStatusLabel = order?.status_label || order?.statusLabel || 'Accepted';
  let nextStepIndex = typeof order?.step_index === 'number' ? order.step_index : (typeof order?.stepIndex === 'number' ? order.stepIndex : 0);
  const hasRejection = rejectedParticipants.length > 0;
  const isFullCornerCancellation = hasRejection && currentScope === 'outside_only' && activeNonRejectedOutside.length === 0;

  if (isFullCornerCancellation) {
    nextOrderStatus = 'cancelled';
    nextStatusLabel = 'Cancelled (Corner Out of Stock)';
    nextStepIndex = 4;
  } else if (hasRejection) {
    if (nextOrderStatus === 'pending') {
      nextOrderStatus = 'accepted';
    }
    nextStatusLabel = `Rejected by ${rejectedParticipants.join(', ')} — Kitchen Review`;
    nextStepIndex = Math.max(0, Math.min(1, nextStepIndex));
    allParticipantsReady = false;
  } else if (allParticipantsReady) {
    nextOrderStatus = 'ready_for_pickup';
    nextStatusLabel = 'Ready to Dispatch';
    nextStepIndex = 2;
  } else {
    // Advance order out of 'pending' into 'cooking' or 'accepted' while waiting in lobby
    if (nextOrderStatus === 'pending' && (targetStatus === 'accepted' || targetStatus === 'cooking' || targetStatus === 'handed_over' || targetStatus === 'ready')) {
      nextOrderStatus = (targetStatus === 'accepted') ? 'accepted' : 'cooking';
      nextStatusLabel = (targetStatus === 'accepted') ? 'Accepted by Corner' : 'Preparing';
      nextStepIndex = (targetStatus === 'accepted') ? 0 : 1;
    } else if (nextOrderStatus === 'accepted' && (targetStatus === 'cooking' || targetStatus === 'handed_over' || targetStatus === 'ready')) {
      nextOrderStatus = 'cooking';
      nextStatusLabel = pendingParticipants.length > 0 && cleanActor === 'main' && targetStatus === 'ready'
        ? `Waiting for ${pendingParticipants.join(', ')}`
        : 'Preparing';
      nextStepIndex = 1;
    } else if (cleanActor === 'main' && targetStatus === 'ready' && pendingParticipants.length > 0) {
      nextOrderStatus = 'cooking';
      nextStatusLabel = `Waiting for ${pendingParticipants.join(', ')}`;
      nextStepIndex = 1;
    }
  }

  return {
    cornerStatuses: rawStatuses,
    nextOrderStatus,
    nextStatusLabel,
    nextStepIndex,
    lobbyReady: allParticipantsReady,
    pendingParticipants,
    rejectedParticipants,
    hasRejection,
    isFullCornerCancellation,
    orderScope: currentScope
  };
}

/**
 * Computes completely separated Main Kitchen vs Outside Corner ledgers & unsettled payouts.
 */
export function computeCornerUnsettledAndLedger(orders = [], corners = [], pricingRows = [], payouts = []) {
  const normalizedCorners = (corners || []).map(c => normalizeCornerRecord(c)).filter(Boolean);
  const cornerMap = new Map(normalizedCorners.map(c => [c.id, c]));
  const pricingMap = new Map();
  for (const r of (pricingRows || [])) {
    if (r && (r.dish_id || r.dishId)) {
      pricingMap.set(String(r.dish_id || r.dishId), r);
    }
  }

  let mainKitchenSales = 0;
  let personalCornerSales = 0;
  let deliveryAndFeesTotal = 0;
  let totalOwnerMarkupAllTime = 0;
  let totalOutsideCornerShareAllTime = 0;

  const payoutsById = new Map();
  const alreadyChargedFeeDays = new Map();
  for (const p of (payouts || [])) {
    if (!p || !p.corner_id) continue;
    const cid = String(p.corner_id).trim().toLowerCase();
    if (p.id) payoutsById.set(String(p.id), p);
    const feeAmt = Number(p.software_fee ?? p.softwareFee ?? 0) || 0;
    if (feeAmt > 0) {
      if (!alreadyChargedFeeDays.has(cid)) alreadyChargedFeeDays.set(cid, new Set());
      const rawPeriodRef = p.period_to ?? p.periodTo ?? p.period_end ?? p.periodEnd;
      const paidRefMs = rawPeriodRef ? Number(rawPeriodRef) : (p.paid_at ? Date.parse(p.paid_at) : NaN);
      if (Number.isFinite(paidRefMs) && paidRefMs > 0) {
        alreadyChargedFeeDays.get(cid).add(getOperationalDayKey(paidRefMs));
      }
    }
  }

  const perCornerStats = new Map();
  for (const c of normalizedCorners) {
    const dailyRate = Math.max(0, Number(c.defaultSoftwareFee) || 0);
    perCornerStats.set(c.id, {
      corner: c,
      deliveredOrderCount: 0,
      unsettledOrderIds: [],
      unsettledOrderCount: 0,
      unsettledItemCount: 0,
      unsettledGrossSales: 0,
      unsettledCustomerDiscount: 0,
      unsettledCouponDeduction: 0,
      unsettledNetCornerShare: 0,
      unsettledOwnerMarkup: 0,
      dailySoftwareFeeRate: dailyRate,
      defaultSoftwareFee: dailyRate,
      calculatedDailySoftwareFee: 0,
      unsettledDayCount: 0,
      unsettledDays: [],
      chargeableSoftwareFeeDayCount: 0,
      chargeableSoftwareFeeDays: [],
      unsettledDayKeys: new Set(),
      unsettledNetPayable: 0,
      totalSalesAllTime: 0,
      totalItemsAllTime: 0,
      totalPaidOut: 0,
      payoutHistory: []
    });
  }

  const deliveredOrders = (orders || []).filter(o => o && String(o.status || '').toLowerCase() === 'delivered');

  for (const order of deliveredOrders) {
    const items = Array.isArray(order.items) ? order.items : [];
    const addrDetails = order.address_details || order.addressDetails || {};
    const acctMap = addrDetails?.cornerAccounting || order.cornerAccounting || {};
    const settledMap = order.settled_corners || order.settledCorners || {};
    const cornerStatusesMap = (order.corner_statuses && typeof order.corner_statuses === 'object')
      ? order.corner_statuses
      : (addrDetails?.cornerStatuses || order.cornerStatuses || {});

    deliveryAndFeesTotal += (Number(order.delivery_fee ?? order.deliveryFee ?? addrDetails?.deliveryFee ?? 0) || 0)
      + (Number(order.platform_fee ?? order.platformFee ?? addrDetails?.platformFee ?? 0) || 0);

    const orderCornerItems = new Map();
    for (const item of items) {
      const qty = Math.max(1, Number(item.quantity ?? item.qty ?? 1) || 1);
      const itemTotal = Number(item.total ?? ((Number(item.price) || 0) * qty)) || 0;
      const cid = (item.cornerId ?? item.corner_id) ? String(item.cornerId ?? item.corner_id).trim().toLowerCase() : null;
      const corner = cid ? cornerMap.get(cid) : null;
      const cType = item.cornerType || (corner ? corner.cornerType : null);
      const slotStatus = cid ? String(cornerStatusesMap?.[cid]?.status || '').toLowerCase() : '';

      if (cType === 'outside' && cid) {
        if (slotStatus === 'rejected') {
          mainKitchenSales += itemTotal;
          continue;
        }
        if (!orderCornerItems.has(cid)) orderCornerItems.set(cid, []);
        orderCornerItems.get(cid).push({ item, qty, itemTotal });
      } else if (cType === 'personal' && cid) {
        personalCornerSales += itemTotal;
        mainKitchenSales += itemTotal;
        const st = perCornerStats.get(cid);
        if (st) {
          st.totalSalesAllTime += itemTotal;
          st.totalItemsAllTime += qty;
        }
      } else {
        mainKitchenSales += itemTotal;
      }
    }

    // Attribute personal-corner orders count once per order
    const personalCidsInOrder = new Set(
      items
        .map(i => (i.cornerId ?? i.corner_id) ? String(i.cornerId ?? i.corner_id).trim().toLowerCase() : null)
        .filter(cid => cid && cornerMap.get(cid)?.cornerType === 'personal')
    );
    for (const pcid of personalCidsInOrder) {
      const st = perCornerStats.get(pcid);
      if (st) st.deliveredOrderCount += 1;
    }

    for (const [cid, entries] of orderCornerItems.entries()) {
      let st = perCornerStats.get(cid);
      if (!st) {
        const fallbackCorner = normalizeCornerRecord({ id: cid, name: cid, corner_type: 'outside' });
        st = {
          corner: fallbackCorner,
          deliveredOrderCount: 0,
          unsettledOrderIds: [],
          unsettledOrderCount: 0,
          unsettledItemCount: 0,
          unsettledGrossSales: 0,
          unsettledCustomerDiscount: 0,
          unsettledCouponDeduction: 0,
          unsettledNetCornerShare: 0,
          unsettledOwnerMarkup: 0,
          dailySoftwareFeeRate: 0,
          defaultSoftwareFee: 0,
          calculatedDailySoftwareFee: 0,
          unsettledDayCount: 0,
          unsettledDays: [],
          chargeableSoftwareFeeDayCount: 0,
          chargeableSoftwareFeeDays: [],
          unsettledDayKeys: new Set(),
          unsettledNetPayable: 0,
          totalSalesAllTime: 0,
          totalItemsAllTime: 0,
          totalPaidOut: 0,
          payoutHistory: []
        };
        perCornerStats.set(cid, st);
      }

      st.deliveredOrderCount += 1;
      const itemQty = entries.reduce((s, e) => s + e.qty, 0);
      st.totalItemsAllTime += itemQty;

      const acct = acctMap[cid];
      let baseTotal = 0;
      let markupTotal = 0;
      let cornerDed = 0;
      let ownerDed = 0;
      let customerDisc = 0;

      if (acct && typeof acct === 'object') {
        baseTotal = Number(acct.cornerBaseTotal) || 0;
        markupTotal = Number(acct.ownerMarkupTotal) || 0;
        cornerDed = Number(acct.cornerDeduction) || 0;
        ownerDed = Number(acct.ownerDeduction) || 0;
        customerDisc = Math.max(0, (Number(acct.promoDiscount) || 0) + (Number(acct.dealDiscount) || 0));
        if (customerDisc === 0 && (cornerDed > 0 || ownerDed > 0)) {
          customerDisc = cornerDed + ownerDed;
        }
      } else {
        for (const e of entries) {
          const pRow = pricingMap.get(String(e.item.id || ''));
          const cPrice = e.item.cornerPrice !== undefined
            ? Number(e.item.cornerPrice)
            : (pRow ? Number(pRow.corner_price) : Number(e.item.price || 0));
          const oCut = e.item.ownerMarkup !== undefined
            ? Number(e.item.ownerMarkup)
            : (pRow ? Number(pRow.owner_markup) : 0);
          baseTotal += cPrice * e.qty;
          markupTotal += oCut * e.qty;
        }
      }

      const netCorner = Math.max(0, baseTotal - cornerDed);
      const netOwner = markupTotal - ownerDed;

      st.totalSalesAllTime += baseTotal;
      totalOutsideCornerShareAllTime += netCorner;
      totalOwnerMarkupAllTime += netOwner;

      const rawOrderTs = Number(order.created_at ?? order.createdAt);
      const orderMs = (Number.isFinite(rawOrderTs) && rawOrderTs > 0)
        ? rawOrderTs
        : (order.created_at ? Date.parse(order.created_at) : Date.now());
      const orderOpDay = getOperationalDayKey(Number.isFinite(orderMs) ? orderMs : Date.now());

      const settledPayoutId = settledMap[cid];
      if (!settledPayoutId) {
        st.unsettledOrderIds.push(order.id);
        st.unsettledOrderCount += 1;
        st.unsettledItemCount += itemQty;
        st.unsettledGrossSales += baseTotal;
        st.unsettledCustomerDiscount += customerDisc;
        st.unsettledCouponDeduction += cornerDed;
        st.unsettledNetCornerShare += netCorner;
        st.unsettledOwnerMarkup += netOwner;
        st.unsettledDayKeys.add(orderOpDay);
      } else {
        const linkedPayout = payoutsById.get(String(settledPayoutId));
        if (linkedPayout && (Number(linkedPayout.software_fee ?? linkedPayout.softwareFee ?? 0) || 0) > 0) {
          if (!alreadyChargedFeeDays.has(cid)) alreadyChargedFeeDays.set(cid, new Set());
          alreadyChargedFeeDays.get(cid).add(orderOpDay);
        }
      }
    }
  }

  for (const p of (payouts || [])) {
    if (!p || !p.corner_id) continue;
    const cid = String(p.corner_id).trim().toLowerCase();
    const st = perCornerStats.get(cid);
    if (st) {
      st.payoutHistory.push(p);
      st.totalPaidOut += Number(p.net_paid ?? p.netPaid ?? 0) || 0;
    }
  }

  for (const st of perCornerStats.values()) {
    const dayList = Array.from(st.unsettledDayKeys || []).sort();
    const chargedDays = alreadyChargedFeeDays.get(st.corner.id) || new Set();
    const chargeableDays = dayList.filter(d => !chargedDays.has(d));
    const dailyRate = Math.max(0, Number(st.dailySoftwareFeeRate ?? st.defaultSoftwareFee ?? st.corner?.defaultSoftwareFee) || 0);
    st.unsettledDays = dayList;
    st.unsettledDayCount = dayList.length;
    st.chargeableSoftwareFeeDays = chargeableDays;
    st.chargeableSoftwareFeeDayCount = chargeableDays.length;
    st.dailySoftwareFeeRate = dailyRate;
    st.defaultSoftwareFee = dailyRate;
    st.calculatedDailySoftwareFee = st.unsettledOrderCount > 0
      ? Math.max(0, Math.round(dailyRate * chargeableDays.length * 100) / 100)
      : 0;
    delete st.unsettledDayKeys;

    // Before paying the Corner, deduct daily software fee strictly from Corner's share (never Owner commission)
    if (st.unsettledOrderCount > 0) {
      st.unsettledNetPayable = Math.max(
        0,
        Math.round((st.unsettledNetCornerShare - st.calculatedDailySoftwareFee) * 100) / 100
      );
    } else {
      st.unsettledNetPayable = 0;
    }
    st.payoutHistory.sort((a, b) => Date.parse(b.paid_at || 0) - Date.parse(a.paid_at || 0));
  }

  return {
    mainKitchenSummary: {
      mainKitchenSales,
      personalCornerSales,
      deliveryAndFeesTotal,
      totalOwnerMarkupAllTime,
      totalOutsideCornerShareAllTime
    },
    corners: Array.from(perCornerStats.values())
  };
}

/**
 * Projects a single Outside Corner's isolated settlement ledger (zero owner markup, zero other corners).
 */
export function buildCornerPartnerLedger(orders = [], cornerRow = null, pricingRows = [], payouts = []) {
  const corner = normalizeCornerRecord(cornerRow);
  if (!corner) return null;
  const cid = corner.id;
  const scopedOrders = (orders || []).filter(o => o && extractOrderCornerIds(o).includes(cid));
  const scopedPayouts = (payouts || []).filter(p => p && String(p.corner_id || p.cornerId || '').trim().toLowerCase() === cid);
  const full = computeCornerUnsettledAndLedger(scopedOrders, [corner], pricingRows, scopedPayouts);
  const st = full.corners.find(c => c.corner.id === cid) || {};

  return {
    cornerId: cid,
    deliveredOrderCount: Number(st.deliveredOrderCount) || 0,
    unsettledOrderIds: Array.isArray(st.unsettledOrderIds) ? st.unsettledOrderIds : [],
    unsettledOrderCount: Number(st.unsettledOrderCount) || 0,
    unsettledItemCount: Number(st.unsettledItemCount) || 0,
    unsettledGrossSales: Number(st.unsettledGrossSales) || 0,
    unsettledCustomerDiscount: Number(st.unsettledCustomerDiscount) || 0,
    unsettledCouponDeduction: Number(st.unsettledCouponDeduction) || 0,
    unsettledNetCornerShare: Number(st.unsettledNetCornerShare) || 0,
    dailySoftwareFeeRate: Number(st.dailySoftwareFeeRate ?? corner.defaultSoftwareFee ?? 0) || 0,
    calculatedDailySoftwareFee: Number(st.calculatedDailySoftwareFee) || 0,
    unsettledDayCount: Number(st.unsettledDayCount) || 0,
    unsettledDays: Array.isArray(st.unsettledDays) ? st.unsettledDays : [],
    chargeableSoftwareFeeDayCount: Number(st.chargeableSoftwareFeeDayCount) || 0,
    chargeableSoftwareFeeDays: Array.isArray(st.chargeableSoftwareFeeDays) ? st.chargeableSoftwareFeeDays : [],
    unsettledNetPayable: Number(st.unsettledNetPayable) || 0,
    totalSalesAllTime: Number(st.totalSalesAllTime) || 0,
    totalItemsAllTime: Number(st.totalItemsAllTime) || 0,
    totalPaidOut: Number(st.totalPaidOut) || 0,
    payoutHistory: (Array.isArray(st.payoutHistory) ? st.payoutHistory : []).map(p => ({
      id: p.id,
      corner_id: p.corner_id || cid,
      period_from: p.period_from ?? null,
      period_to: p.period_to ?? null,
      order_ids: Array.isArray(p.order_ids) ? p.order_ids : [],
      order_count: Number(p.order_count) || 0,
      item_count: Number(p.item_count) || 0,
      corner_gross_sales: Number(p.corner_gross_sales ?? p.gross_corner_sales) || 0,
      coupon_deduction: Number(p.coupon_deduction ?? p.coupon_deduction_corner) || 0,
      net_corner_share: Number(p.net_corner_share) || 0,
      software_fee: Number(p.software_fee) || 0,
      net_paid: Number(p.net_paid) || 0,
      payment_method: p.payment_method || 'manual',
      notes: p.notes || '',
      paid_at: p.paid_at || null
    }))
  };
}

/**
 * Interactive simulator for Corner Partners to preview payment, delivery fee,
 * promo/deal bearer deductions, handover route, and daily software fee math
 * using the live rules set by Savera Main Kitchen & Owner Portal.
 */
export function simulateCornerPaymentBreakdown({
  corner = {},
  storeRules = {},
  cornerBaseSubtotal = 200,
  orderScope = 'outside_only',
  multiCorner = false,
  distanceKm = 1.5,
  promoChoice = 'none',
  applyDynamicDeal = false,
  unsettledDays = 1,
  alreadyChargedToday = false
} = {}) {
  const c = normalizeCornerRecord({ id: corner?.id || 'corner', name: corner?.name || 'Corner', ...corner }) || {
    id: 'corner',
    name: 'Corner',
    cornerType: 'outside',
    handoverMode: 'auto',
    cornerOnlyDeliveryMode: 'free',
    cornerOnlyDeliveryFee: 0,
    promoAllowed: false,
    promoCode: null,
    promoMaxPercent: null,
    promoMaxAmount: null,
    couponBearerMode: 'savera',
    dynamicPricingEnabled: false,
    dynamicPricingMinOrder: null,
    dynamicPricingDiscountPct: null,
    defaultSoftwareFee: 0
  };
  const rules = sanitizeStoreRulesForCorner(storeRules);
  const base = Math.max(0, Math.round((Number(cornerBaseSubtotal) || 0) * 100) / 100);
  const cleanScope = orderScope === 'mixed' ? 'mixed' : 'outside_only';
  const safeDist = Math.max(0, Number(distanceKm) || 0);

  const couponsMasterOn = rules.cornersCouponsMasterEnabled !== false;
  const dynamicMasterOn = rules.cornersDynamicPricingMasterEnabled !== false;
  const effectivePromoAllowed = Boolean(c.promoAllowed && couponsMasterOn);
  const effectiveDynamicAllowed = Boolean(c.dynamicPricingEnabled && dynamicMasterOn);

  let promoDiscount = 0;
  let promoReason = 'No promo applied';
  let promoFreeDelivery = false;

  if (promoChoice === 'corner_code') {
    if (!effectivePromoAllowed) {
      promoReason = !couponsMasterOn ? 'Blocked by Owner master coupons toggle' : 'Promo coupons disabled for this corner';
    } else if (!c.promoCode) {
      promoReason = 'No corner-specific promo code configured';
    } else {
      let raw = 0;
      if (c.promoMaxPercent !== null && Number(c.promoMaxPercent) > 0) {
        raw = Math.round((base * Math.min(50, Number(c.promoMaxPercent))) / 100);
      } else if (c.promoMaxAmount !== null && Number(c.promoMaxAmount) > 0) {
        raw = Math.round(Number(c.promoMaxAmount));
      }
      if (c.promoMaxAmount !== null && Number(c.promoMaxAmount) > 0) {
        raw = Math.min(raw, Math.round(Number(c.promoMaxAmount)));
      }
      promoDiscount = Math.max(0, Math.min(base, raw));
      promoReason = `${c.promoCode} applied`;
    }
  } else if (promoChoice === 'store_promo') {
    if (!effectivePromoAllowed) {
      promoReason = !couponsMasterOn ? 'Blocked by Owner master coupons toggle' : 'Promo coupons disabled for this corner';
    } else if (!rules.offerActive) {
      promoReason = 'Store promo offer is currently OFF';
    } else if (base < rules.offerMinOrder) {
      promoReason = `Below store promo min ₹${rules.offerMinOrder}`;
    } else {
      const isFlat = ['flat', 'fixed', 'amount'].includes(rules.offerDiscountType);
      let raw = isFlat
        ? Math.max(0, Math.round(Number(rules.offerDiscountAmount) || 0))
        : Math.round((base * Math.min(50, Math.max(1, Number(rules.offerDiscountPercent) || 20))) / 100);
      if (c.promoMaxPercent !== null && Number(c.promoMaxPercent) > 0) {
        raw = Math.min(raw, Math.round((base * Math.min(50, Number(c.promoMaxPercent))) / 100));
      }
      if (c.promoMaxAmount !== null && Number(c.promoMaxAmount) > 0) {
        raw = Math.min(raw, Math.round(Number(c.promoMaxAmount)));
      }
      promoDiscount = Math.max(0, Math.min(base, raw));
      promoFreeDelivery = Boolean(rules.offerFreeDelivery);
      promoReason = `${rules.offerCode} applied (caps enforced)`;
    }
  }

  let dealDiscount = 0;
  let dealReason = 'Dynamic deal not applied';
  if (applyDynamicDeal) {
    if (!effectiveDynamicAllowed) {
      dealReason = !dynamicMasterOn ? 'Blocked by Owner master deals toggle' : 'Dynamic pricing disabled for this corner';
    } else {
      const minOrder = c.dynamicPricingMinOrder !== null && c.dynamicPricingMinOrder !== undefined
        ? Math.max(10, Number(c.dynamicPricingMinOrder))
        : rules.unlockedDealsMinOrder;
      const pct = c.dynamicPricingDiscountPct !== null && c.dynamicPricingDiscountPct !== undefined
        ? Math.min(50, Math.max(1, Number(c.dynamicPricingDiscountPct)))
        : rules.unlockedDealsDiscountPct;
      if (base >= minOrder) {
        dealDiscount = Math.max(0, Math.min(base, Math.round((base * pct) / 100)));
        dealReason = `${pct}% Deal unlocked (min ₹${minOrder})`;
      } else {
        dealReason = `Need ₹${minOrder}+ for ${pct}% deal`;
      }
    }
  }

  const promoSplit = splitDiscountByBearer(promoDiscount, c.couponBearerMode);
  const dealSplit = splitDiscountByBearer(dealDiscount, c.couponBearerMode);
  let cornerDeduction = promoSplit.cornerDeduction + dealSplit.cornerDeduction;
  let saveraAbsorbedDiscount = promoSplit.ownerDeduction + dealSplit.ownerDeduction;
  if (cornerDeduction > base) {
    saveraAbsorbedDiscount += (cornerDeduction - base);
    cornerDeduction = base;
  }

  const netBeforeSoftware = Math.max(0, Math.round((base - cornerDeduction) * 100) / 100);
  const dailySoftwareFeeRate = Math.max(0, Number(c.defaultSoftwareFee) || 0);
  const rawDays = Math.max(0, Math.round(Number(unsettledDays) || 0));
  const chargeableDays = alreadyChargedToday ? Math.max(0, rawDays - 1) : rawDays;
  const softwareFee = base > 0
    ? Math.max(0, Math.round(dailySoftwareFeeRate * chargeableDays * 100) / 100)
    : 0;
  const netCornerPayout = Math.max(0, Math.round((netBeforeSoftware - softwareFee) * 100) / 100);

  let deliveryFee = 0;
  let deliveryFormulaLabel = 'Free Delivery (₹0)';
  if (cleanScope === 'outside_only') {
    if (c.cornerOnlyDeliveryMode === 'fixed') {
      deliveryFee = Math.max(0, Math.round(Number(c.cornerOnlyDeliveryFee) || 0));
      deliveryFormulaLabel = `Fixed Corner-Only Fee: ₹${deliveryFee}`;
    } else if (c.cornerOnlyDeliveryMode === 'rider_distance') {
      deliveryFee = computeCornerRiderDistanceFee(safeDist, rules);
      const cfg = rules.payoutConfig || {};
      if (cfg.activeMethod === 'flat_linear') {
        deliveryFormulaLabel = `Flat Distance: ${safeDist.toFixed(1)} km × ₹${cfg.flatLinear?.ratePerKm ?? 30}/km`;
      } else {
        const tier = cfg.activeMethod === 'tiered_milestone' ? (cfg.tieredMilestone || {}) : (cfg.tieredStandard || {});
        const basePay = Number(tier.basePay ?? 25);
        const baseKm = Number(tier.baseKm ?? 1.0);
        const extraKmRate = Number(tier.extraKmRate ?? 10);
        deliveryFormulaLabel = `Tiered: ₹${basePay} first ${baseKm} km + ₹${extraKmRate}/km (${safeDist.toFixed(1)} km)`;
      }
    }
  } else {
    const isFree = promoFreeDelivery || (rules.freeDeliveryEnabled && (rules.freeDeliveryThreshold === 0 || (rules.freeDeliveryThreshold > 0 && base >= rules.freeDeliveryThreshold)));
    deliveryFee = isFree ? 0 : rules.deliveryFeeStandard;
    deliveryFormulaLabel = isFree
      ? (promoFreeDelivery ? `Free via ${rules.offerCode}` : `Free (Mixed order ≥ ₹${rules.freeDeliveryThreshold})`)
      : `Standard Mixed Fee: ₹${rules.deliveryFeeStandard} (Free at ₹${rules.freeDeliveryThreshold}+)`;
  }

  const outsideCornerCount = multiCorner ? 2 : 1;
  const handoverMode = resolveCornerItemHandoverMode(c, cleanScope, outsideCornerCount, rules);

  return {
    cornerBaseSubtotal: base,
    orderScope: cleanScope,
    multiCorner: Boolean(multiCorner),
    distanceKm: safeDist,
    promoDiscount,
    dealDiscount,
    totalCustomerDiscount: promoDiscount + dealDiscount,
    promoReason,
    dealReason,
    couponBearerMode: c.couponBearerMode,
    cornerDeduction,
    saveraAbsorbedDiscount,
    netBeforeSoftware,
    dailySoftwareFeeRate,
    chargeableDays,
    softwareFee,
    netCornerPayout,
    deliveryFee,
    deliveryFormulaLabel,
    handoverMode
  };
}

export function parseOptionalPrepMins(val, minBound = 0, maxBound = 240) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.min(maxBound, Math.max(minBound, Math.round(num)));
}

export function formatPrepTimeLabels(minMins, maxMins, maxCap = 360) {
  const safeMin = Math.min(maxCap, Math.max(0, Math.round(Number(minMins) || 0)));
  const rawMax = (maxMins === undefined || maxMins === null || maxMins === '') ? safeMin : Number(maxMins);
  const safeMax = Math.min(maxCap, Math.max(safeMin, Math.round(Number.isFinite(rawMax) ? rawMax : safeMin)));
  if (safeMin === 0 && safeMax === 0) {
    return {
      minMins: 0,
      maxMins: 0,
      shortLabel: 'Instant',
      longLabel: 'Instant'
    };
  }
  const shortLabel = safeMin === safeMax ? `${safeMin} mins` : `${safeMin}–${safeMax} mins`;
  const longLabel = safeMin === safeMax ? `${safeMin} Minutes` : `${safeMin} - ${safeMax} Minutes`;
  return { minMins: safeMin, maxMins: safeMax, shortLabel, longLabel };
}

export function normalizeKitchenPrepRange(settings = null) {
  const src = (settings && typeof settings === 'object') ? settings : {};
  const parsedMin = parseOptionalPrepMins(src.kitchenPrepMinMins ?? src.kitchen_prep_min_mins, 0, 180);
  const minMins = parsedMin !== null ? parsedMin : 15;
  const parsedMax = parseOptionalPrepMins(src.kitchenPrepMaxMins ?? src.kitchen_prep_max_mins, 0, 240);
  const maxMins = parsedMax !== null
    ? Math.max(minMins, parsedMax)
    : (minMins === 0 ? 0 : Math.max(minMins, 20));
  return formatPrepTimeLabels(minMins, maxMins, 240);
}

export function parseDishPrepTimeRange(rawTime, fallback = null) {
  const fb = (fallback && typeof fallback === 'object' && fallback.minMins !== null && fallback.minMins !== undefined && Number.isFinite(Number(fallback.minMins)))
    ? formatPrepTimeLabels(fallback.minMins, fallback.maxMins, 240)
    : null;
  if (rawTime === null || rawTime === undefined) return fb;
  if (typeof rawTime === 'number') {
    if (!Number.isFinite(rawTime) || rawTime < 0) return fb;
    const mins = Math.min(180, Math.max(0, Math.round(rawTime)));
    return formatPrepTimeLabels(mins, mins, 240);
  }
  const text = String(rawTime).trim();
  if (!text) return fb;
  const lower = text.toLowerCase();
  const compoundMatch = lower.match(/^(\d+(?:\.\d+)?)\s*(?:hr|hrs|hour|hours|h)\s*(?:and\s*)?(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)?$/);
  if (compoundMatch) {
    const total = Math.round(Number(compoundMatch[1]) * 60 + Number(compoundMatch[2]));
    const clampedMin = Math.min(180, Math.max(0, total));
    return formatPrepTimeLabels(clampedMin, Math.min(240, clampedMin), 240);
  }
  const nums = text.match(/\d+(?:\.\d+)?/g);
  if (!nums || nums.length === 0) {
    if (/\binstant\b|\bready\b/i.test(lower)) {
      return formatPrepTimeLabels(0, 0, 240);
    }
    return fb;
  }
  const isHours = /\b(?:hr|hrs|hour|hours)\b/i.test(lower);
  const scale = isHours ? 60 : 1;
  const firstVal = Math.min(180, Math.max(0, Math.round(Number(nums[0]) * scale)));
  const secondVal = nums.length >= 2
    ? Math.min(240, Math.max(firstVal, Math.round(Number(nums[1]) * scale)))
    : Math.min(240, firstVal);
  return formatPrepTimeLabels(firstVal, secondVal, 240);
}

export function resolveCornerPrepTimeRange(corner, fallback = null) {
  const fb = (fallback && typeof fallback === 'object' && fallback.minMins !== null && fallback.minMins !== undefined && Number.isFinite(Number(fallback.minMins)))
    ? { ...formatPrepTimeLabels(fallback.minMins, fallback.maxMins, 240), source: fallback.source || 'main_hours' }
    : null;
  if (!corner || typeof corner !== 'object') return fb;
  const pMin = parseOptionalPrepMins(corner.prepMinMins ?? corner.prep_min_mins ?? corner.minMins, 0, 180);
  const pMax = parseOptionalPrepMins(corner.prepMaxMins ?? corner.prep_max_mins ?? corner.maxMins, 0, 240);
  if (pMin === null && pMax === null) return fb;
  const effMin = pMin !== null ? pMin : Math.min(180, pMax);
  const effMax = pMax !== null ? Math.max(effMin, pMax) : effMin;
  return {
    ...formatPrepTimeLabels(effMin, effMax, 240),
    source: 'corner'
  };
}

export function applyCornerPrepTimesMap(corners = [], cornerPrepTimes = null) {
  if (!Array.isArray(corners) || !cornerPrepTimes || typeof cornerPrepTimes !== 'object') {
    return Array.isArray(corners) ? corners : [];
  }
  return corners.map(row => {
    if (!row || typeof row !== 'object') return row;
    const cid = String(row.id ?? row.corner_id ?? row.cornerId ?? '').trim().toLowerCase();
    if (!cid) return row;
    const hasColMin = row.prep_min_mins !== undefined && row.prep_min_mins !== null && row.prep_min_mins !== '';
    const hasColMax = row.prep_max_mins !== undefined && row.prep_max_mins !== null && row.prep_max_mins !== '';
    const hasCamelMin = row.prepMinMins !== undefined && row.prepMinMins !== null && row.prepMinMins !== '';
    const hasCamelMax = row.prepMaxMins !== undefined && row.prepMaxMins !== null && row.prepMaxMins !== '';
    if (hasColMin || hasColMax || hasCamelMin || hasCamelMax) return row;
    const mapped = cornerPrepTimes[cid];
    if (!mapped || typeof mapped !== 'object') return row;
    const mMin = parseOptionalPrepMins(mapped.minMins ?? mapped.prepMinMins ?? mapped.prep_min_mins, 0, 180);
    const mMax = parseOptionalPrepMins(mapped.maxMins ?? mapped.prepMaxMins ?? mapped.prep_max_mins, 0, 240);
    if (mMin === null && mMax === null) return row;
    const effMin = mMin !== null ? mMin : Math.min(180, mMax);
    const effMax = mMax !== null ? Math.max(effMin, mMax) : effMin;
    return {
      ...row,
      prep_min_mins: effMin,
      prep_max_mins: effMax,
      prepMinMins: effMin,
      prepMaxMins: effMax
    };
  });
}

export function applyCornerDistanceConfigsMap(corners = [], cornerDistanceConfigs = null) {
  if (!Array.isArray(corners) || !cornerDistanceConfigs || typeof cornerDistanceConfigs !== 'object') {
    return Array.isArray(corners) ? corners : [];
  }
  return corners.map(row => {
    if (!row || typeof row !== 'object') return row;
    const cid = String(row.id ?? row.corner_id ?? row.cornerId ?? '').trim().toLowerCase();
    if (!cid) return row;
    const cType = row.corner_type ?? row.cornerType ?? 'outside';
    if (cType === 'personal') return row;
    const hasExplicitFlag = (row.custom_delivery_rules_enabled !== undefined && row.custom_delivery_rules_enabled !== null) ||
      (row.customDeliveryRulesEnabled !== undefined && row.customDeliveryRulesEnabled !== null);
    if (hasExplicitFlag) return row;
    const mapped = cornerDistanceConfigs[cid];
    if (!mapped || typeof mapped !== 'object') return row;
    const customEnabled = Boolean(mapped.customDeliveryRulesEnabled ?? mapped.custom_delivery_rules_enabled);
    if (!customEnabled) return row;
    const maxKm = parseOptionalRadiusKm(mapped.deliveryMaxRadiusKm ?? mapped.delivery_max_radius_km, 1, 100) ?? 7;
    const rawBase = parseOptionalRadiusKm(mapped.deliveryBaseRadiusKm ?? mapped.delivery_base_radius_km, 1, 100);
    const baseKm = rawBase !== null ? Math.min(rawBase, maxKm) : Math.min(3, maxKm);
    const extraFee = parseOptionalNonNegFee(mapped.deliveryExtraPerKmFee ?? mapped.delivery_extra_per_km_fee, 500) ?? 0;
    const codEnabled = Boolean(mapped.codDistanceLimitEnabled ?? mapped.cod_distance_limit_enabled);
    const codMaxKm = parseOptionalRadiusKm(mapped.codMaxDistanceKm ?? mapped.cod_max_distance_km, 1, 100) ?? 3;
    return {
      ...row,
      custom_delivery_rules_enabled: true,
      customDeliveryRulesEnabled: true,
      delivery_base_radius_km: baseKm,
      deliveryBaseRadiusKm: baseKm,
      delivery_max_radius_km: maxKm,
      deliveryMaxRadiusKm: maxKm,
      delivery_extra_per_km_fee: extraFee,
      deliveryExtraPerKmFee: extraFee,
      cod_distance_limit_enabled: codEnabled,
      codDistanceLimitEnabled: codEnabled,
      cod_max_distance_km: codMaxKm,
      codMaxDistanceKm: codMaxKm
    };
  });
}

export function computeBagPrepTimeRange(items = [], dishes = [], corners = [], settings = null, activeCornerId = '') {
  const mainDefaultRange = normalizeKitchenPrepRange(settings);
  const cornerPrepMap = (settings && typeof settings === 'object' && settings.cornerPrepTimes && typeof settings.cornerPrepTimes === 'object')
    ? settings.cornerPrepTimes
    : {};

  const dishById = new Map();
  const dishByName = new Map();
  const dishIterable = dishes instanceof Map ? Array.from(dishes.values()) : (Array.isArray(dishes) ? dishes : []);
  for (const d of dishIterable) {
    if (!d || typeof d !== 'object') continue;
    if (d.id !== undefined && d.id !== null) dishById.set(String(d.id), d);
    const nm = String(d.name || '').trim().toLowerCase();
    if (nm && !dishByName.has(nm)) dishByName.set(nm, d);
  }

  const cornerById = new Map();
  if (corners instanceof Map) {
    for (const [k, v] of corners.entries()) {
      const ck = String(k || v?.id || '').trim().toLowerCase();
      if (ck && v) cornerById.set(ck, v);
    }
  } else if (Array.isArray(corners)) {
    for (const c of corners) {
      const ck = String(c?.id || c?.corner_id || c?.cornerId || '').trim().toLowerCase();
      if (ck) cornerById.set(ck, c);
    }
  } else if (corners && typeof corners === 'object') {
    for (const [k, v] of Object.entries(corners)) {
      const ck = String(k || v?.id || '').trim().toLowerCase();
      if (ck && v) cornerById.set(ck, v);
    }
  }

  const resolveCornerEntryRange = (cid) => {
    const cornerObj = cornerById.get(cid) || null;
    const direct = resolveCornerPrepTimeRange(cornerObj, null);
    if (direct) return direct;
    const settingsMapped = cornerPrepMap[cid] ? resolveCornerPrepTimeRange(cornerPrepMap[cid], null) : null;
    return settingsMapped;
  };

  const validItems = Array.isArray(items)
    ? items.filter(it => it && typeof it === 'object' && Number(it.quantity ?? it.qty ?? 1) > 0)
    : [];

  if (validItems.length === 0) {
    const cleanActiveCid = String(activeCornerId || '').trim().toLowerCase();
    if (cleanActiveCid) {
      const activeRange = resolveCornerEntryRange(cleanActiveCid);
      if (activeRange) {
        return {
          ...activeRange,
          isBagComputed: false,
          source: 'corner',
          cornerIds: [cleanActiveCid]
        };
      }
    }
    return {
      ...mainDefaultRange,
      isBagComputed: false,
      source: 'main_hours',
      cornerIds: []
    };
  }

  let maxMin = -1;
  let maxMax = -1;
  let usedCorner = false;
  let usedDish = false;
  let usedMainHours = false;
  const usedCornerIds = new Set();

  for (const item of validItems) {
    const itemId = String(item.id ?? item.dishId ?? item.dish_id ?? '').trim();
    const itemName = String(item.name ?? item.dishName ?? '').trim().toLowerCase();
    const dish = (itemId && dishById.get(itemId)) || (itemName && dishByName.get(itemName)) || null;
    const cid = String(dish?.cornerId ?? dish?.corner_id ?? item.cornerId ?? item.corner_id ?? '').trim().toLowerCase();

    let itemRange = null;
    if (cid) {
      usedCornerIds.add(cid);
      const cRange = resolveCornerEntryRange(cid);
      if (cRange) {
        itemRange = cRange;
        usedCorner = true;
      } else {
        itemRange = mainDefaultRange;
        usedMainHours = true;
      }
    } else {
      const rawDishTime = dish
        ? (dish.time !== undefined && dish.time !== null && String(dish.time).trim() !== '' ? dish.time : null)
        : item.time;
      const dRange = parseDishPrepTimeRange(rawDishTime, null);
      if (dRange) {
        itemRange = dRange;
        usedDish = true;
      } else {
        itemRange = mainDefaultRange;
        usedMainHours = true;
      }
    }

    if (itemRange.minMins > maxMin) maxMin = itemRange.minMins;
    if (itemRange.maxMins > maxMax) maxMax = itemRange.maxMins;
  }

  if (maxMin < 0) maxMin = mainDefaultRange.minMins;
  if (maxMax < maxMin) maxMax = Math.max(maxMin, mainDefaultRange.maxMins);

  const source = (usedCorner && usedDish)
    ? 'mixed_max'
    : (usedCorner ? (validItems.length > 1 ? 'corner_max' : 'corner') : (usedDish ? 'dish_max' : (usedMainHours ? 'main_hours' : 'main_hours')));

  return {
    ...formatPrepTimeLabels(maxMin, Math.max(maxMin, maxMax), 240),
    isBagComputed: true,
    source,
    cornerIds: Array.from(usedCornerIds)
  };
}
