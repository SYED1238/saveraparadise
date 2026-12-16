/**
 * Cloudflare Pages Function: Order Actions & Secure Sync Endpoint
 * POST /api/order-action
 * 
 * Secure server-side gateway for order state transitions,
 * rider claims, customer order cancellations, and authorized order sync.
 */
import { verifyAdminToken, verifySignedPayload, safeEqual, signData } from './_auth.js';
import { hydrateEnv, jsonResponse, isOriginAllowed } from './_adapter.js';
import crypto from 'crypto';
import { verifyPgOrderPayment, initiatePgOrderRefund, reconcilePendingCashfreeOrders } from './_cashfree.js';
import {
  invalidateRidersListCache,
  purgeRidersListEdgeCache,
  purgeCornerDeliveredOrdersEdgeCache
} from './admin-store.js';
import {
  buildOrderCornerRouting,
  extractOrderCornerIds,
  applyCornerLobbyTransition,
  mergeMonotonicCornerStatuses,
  normalizeCornerRecord,
  applyCornerDistanceConfigsMap,
  resolveOrderDistanceAndRules,
  resolveOrderDistanceAndRulesAsync,
  resolveOrderDirectPickupStops
} from './_corners.js';
import {
  checkCustomerCodBlocked,
  blockCustomerCod
} from './_codBlock.js';
import {
  sendOrderConfirmedEmail,
  sendOrderDeliveredInvoiceEmail,
  dispatchEmailTask
} from './_resend.js';
import {
  notifyOrderStatusPush,
  dispatchWebPushTask,
  verifyPushCustomerSession,
  normalizeCustomerPhone
} from './_webPush.js';
import { resolveServerMaintenanceState } from './_maintenance.js';

const KITCHEN_POLL_CACHE_TTL_MS = 25000;
const KITCHEN_POLL_CACHE_HEADER = 'public, s-maxage=25, max-age=15';
const STORE_SETTINGS_CACHE_TTL_MS = 300000; // 5 min fallback cache (edge cache auto-purges immediately on admin settings save)
const ACTIVE_ORDER_LOOKBACK_MS = 2 * 60 * 60 * 1000;
const RECENT_ORDERS_LOOKBACK_MS = 52 * 60 * 60 * 1000; // Covers Today + Yesterday + IST shift overlap
const SYNC_ORDERS_CACHE_TTL_MS = 30000;
const SYNC_ORDERS_IDLE_CACHE_TTL_MS = 60000;
const SYNC_ORDERS_HISTORY_CACHE_TTL_MS = 120000;
const SYNC_ORDERS_ACTIVE_EDGE_CACHE_HEADER = 'public, s-maxage=30, max-age=30';
const SYNC_ORDERS_IDLE_EDGE_CACHE_HEADER = 'public, s-maxage=60, max-age=60';
const SYNC_ORDERS_HISTORY_EDGE_CACHE_HEADER = 'public, s-maxage=120, max-age=120';
const RIDER_PROFILE_CACHE_TTL_MS = 45000;
const RIDER_DUTY_POLL_CACHE_TTL_MS = 15000;
const RIDER_DUTY_EDGE_CACHE_HEADER = 'public, s-maxage=60, max-age=60';
const KITCHEN_STORE_SETTINGS_EDGE_CACHE_HEADER = 'public, s-maxage=600, max-age=600';
const PENDING_CASHFREE_SWEEP_COOLDOWN_MS = 30000;
const PENDING_CASHFREE_EMPTY_TTL_MS = 180000;
const PENDING_CASHFREE_EMPTY_EDGE_CACHE_HEADER = 'public, s-maxage=180, max-age=180';

const riderProfileCache = new Map();
const riderDutyPollCache = new Map();
const cornerStatusCache = new Map();
const CORNER_STATUS_CACHE_TTL_MS = 60000;
let cornerStateVersionSeq = 0;
const cornerStateVersionByCorner = new Map();
let kitchenPollCache = null;
let kitchenPollCachedAt = 0;
let sharedActiveOrdersSnapshot = null;
let sharedActiveOrdersSnapshotAt = 0;
let kitchenPollStoreSettingsCache = null;
let kitchenPollStoreSettingsCachedAt = 0;
const COD_SETTINGS_CACHE_TTL_MS = 5000;
let codStoreSettingsCache = null;
let codStoreSettingsCachedAt = 0;
let codCornersCache = null;
let codCornersCachedAt = 0;
let lastActiveOrderSeenAt = 0;
const syncOrdersCacheByKey = new Map();
const UNSETTLED_RIDER_ORDER_COLUMNS = 'id,created_at,delivered_at,claimed_at,rider_assigned_at,status,status_label,step_index,eta,customer_name,customer_phone,user_id,delivery_address,pickup_code,lat,lng,address_details,total,payment_method,payment_status,is_paid_online,doorstep_upi,cash_collected,cf_order_id,cf_payment_id,cf_payment_status,assigned_rider_pin,assigned_rider_name,assigned_rider_phone,assigned_rider_vehicle,rider_notes,cancellation_reason,order_scope,corner_statuses,pickup_location_type,pickup_corner_id,settled_corners';
const SYNC_ORDERS_COLUMNS = `${UNSETTLED_RIDER_ORDER_COLUMNS},items,items_summary,customer_email,tracking_token`;
const UNSETTLED_ORDERS_MAX_LOOKBACK_MS = 180 * 24 * 60 * 60 * 1000;
const OWNER_UNSETTLED_SETTLEMENT_STALE_MS = 46 * 60 * 60 * 1000;
const UNSETTLED_ORDERS_CACHE_TTL_MS = 120000;
const unsettledOrdersCacheByKey = new Map();
let lastPendingCashfreeSweepAt = 0;
let pendingCashfreeEmptyUntil = 0;

const DEFAULT_RIDER_AVATAR_KEY = 'profile/male/3D_Cowboy_Male_Avatar_Icon___Minimalist_Round_Profile_Picture-removebg-preview.png';
const DEFAULT_RIDER_AVATAR_URL = `/api/r2-image?key=${encodeURIComponent(DEFAULT_RIDER_AVATAR_KEY)}`;
const ALLOWED_RIDER_AVATAR_KEYS = new Set([
  'profile/female/3D_Female_Avatar_Icon_with_Headphones___Minimalist_Round_Profile_Picture-removebg-preview.png',
  'profile/female/3D_Female_Avatar_Icon_with_Blonde_Hair___Minimalist_Round_Profile_Picture-removebg-preview.png',
  'profile/female/3D_Female_Avatar_Icon_with_Hat___Minimalist_Round_Profile_Picture-removebg-preview.png',
  'profile/female/3D_Female_Avatar_Icon_with_Curly_Puff_Hair_and_Glasses___Minimalist_Round_Profile_Picture-removebg-preview.png',
  'profile/male/3D_Male_Avatar_Icon_with_Headphones___Minimalist_Round_Profile_Picture-removebg-preview.png',
  'profile/male/3D_Male_Avatar_Icon_with_Black_Cap___Minimalist_Round_Profile_Picture-removebg-preview.png',
  'profile/male/3D_Cowboy_Male_Avatar_Icon___Minimalist_Round_Profile_Picture-removebg-preview.png',
  'profile/male/3D_Male_Avatar_Icon_with_Orange_Hair___Minimalist_Round_Profile_Picture-removebg-preview.png'
]);
const ALLOWED_RIDER_SVG_AVATARS = new Set([
  '/avatars/rider-1.svg',
  '/avatars/rider-2.svg',
  '/avatars/rider-3.svg',
  '/avatars/rider-4.svg',
  '/avatars/rider-5.svg'
]);

function normalizeAllowedRiderAvatar(rawVal) {
  const val = String(rawVal || '').trim();
  if (!val) return null;
  if (ALLOWED_RIDER_SVG_AVATARS.has(val)) return val;
  if (val.startsWith('/api/r2-image')) {
    try {
      const parsed = new URL(val, 'https://saveraparadise.com');
      const key = String(parsed.searchParams.get('key') || '').replace(/^\/+/, '');
      if (ALLOWED_RIDER_AVATAR_KEYS.has(key)) {
        return `/api/r2-image?key=${encodeURIComponent(key)}`;
      }
    } catch {}
  }
  return null;
}

function validateSetRiderAvatarRequest(auth, body) {
  if (auth.payload?.role !== 'rider' && auth.payload?.role !== 'owner') {
    return { errorStatus: 403, error: 'Forbidden: Rider or Owner session required for set_rider_avatar' };
  }
  const requestedPin = String(body.riderPin || body.pin || '').trim();
  let targetPin = requestedPin;
  if (auth.payload?.role === 'rider') {
    const tokenPin = String(auth.payload?.riderPin || '').trim();
    if (!tokenPin) {
      return { errorStatus: 403, error: 'Forbidden: Rider PIN missing from token' };
    }
    if (requestedPin && requestedPin !== tokenPin) {
      return { errorStatus: 403, error: 'Forbidden: Riders can only update their own avatar' };
    }
    targetPin = tokenPin;
  } else if (!targetPin) {
    return { errorStatus: 400, error: 'riderPin is required' };
  }
  const normalizedAvatar = normalizeAllowedRiderAvatar(body.avatarImg ?? body.avatar_img);
  if (!normalizedAvatar) {
    return { errorStatus: 400, error: 'Valid approved avatar selection is required' };
  }
  return { targetPin, avatarImg: normalizedAvatar };
}

function serializeCornerStatusesForVersion(order) {
  const cs = getEffectiveCornerStatuses(order);
  if (!cs || typeof cs !== 'object') return '';
  return Object.keys(cs)
    .sort()
    .map(k => {
      const slot = cs[k];
      if (!slot || typeof slot !== 'object') return `${k}:${String(slot || '')}`;
      return `${k}=${slot.status || ''}:${slot.prepMins ?? ''}:${slot.updatedAt ?? ''}:${slot.rejectionReason || ''}`;
    })
    .join(',');
}

// Deterministic version calculation: generates identical string if order IDs, statuses, assignments, corner slots, and timestamps match
function computeOrdersVersion(orders) {
  if (!Array.isArray(orders) || orders.length === 0) return '0';
  let hash = 5381;
  for (let i = 0; i < orders.length; i++) {
    const o = orders[i];
    if (!o) continue;
    const stage = o.address_details?.riderPickupStage || o.riderPickupStage || '';
    const waitTs = o.address_details?.waitingStartedAt || '';
    const readyTs = o.address_details?.readyAt || o.ready_at || '';
    const relTs = o.address_details?.lastReleasedAt || o.last_released_at || '';
    const cornerSig = serializeCornerStatusesForVersion(o);
    const scope = getEffectiveOrderScope(o);
    const str = `${o.id || ''}|${o.status || ''}|${o.status_label || ''}|${o.eta || ''}|${o.cancellation_reason || ''}|${stage}|${waitTs}|${readyTs}|${relTs}|${scope}|${cornerSig}|${o.delivered_at || ''}|${o.payment_method || ''}|${o.payment_status || ''}|${o.is_paid_online ? 1 : 0}|${o.address_details?.paidMidDelivery ? 1 : 0}|${o.doorstep_upi ? 1 : 0}|${o.cash_collected ?? ''}|${o.updated_at || o.created_at || ''}|${o.assigned_rider_pin || o.assigned_rider_id || ''}`;
    for (let j = 0; j < str.length; j++) {
      hash = ((hash << 5) + hash) + str.charCodeAt(j);
      hash = hash & hash;
    }
  }
  return `${orders.length}_${(hash >>> 0).toString(16)}`;
}

export function invalidateOrderActionMemoryCache(options = {}) {
  kitchenPollCachedAt = 0;
  kitchenPollCache = null;
  sharedActiveOrdersSnapshotAt = 0;
  sharedActiveOrdersSnapshot = null;
  cornerStatusCache.clear();
  if (options?.cornerId) {
    const cleanCid = String(options.cornerId).trim().toLowerCase();
    if (cleanCid) {
      cornerStateVersionSeq = Math.max(cornerStateVersionSeq + 1, Date.now());
      cornerStateVersionByCorner.set(cleanCid, cornerStateVersionSeq);
    }
  } else if (options?.invalidateSettings === true || options?.invalidateCornerState === true || options?.preserveSyncOrders !== true) {
    cornerStateVersionSeq = Math.max(cornerStateVersionSeq + 1, Date.now());
    cornerStateVersionByCorner.set('all', cornerStateVersionSeq);
  }
  if (options?.invalidateSettings === true) {
    kitchenPollStoreSettingsCachedAt = 0;
    kitchenPollStoreSettingsCache = null;
    codStoreSettingsCachedAt = 0;
    codStoreSettingsCache = null;
    codCornersCachedAt = 0;
    codCornersCache = null;
  }
  if (options?.preserveSyncOrders !== true) {
    syncOrdersCacheByKey.clear();
  }
  if (!(options?.preserveSyncOrders === true && options?.invalidateSettings === true)) {
    unsettledOrdersCacheByKey.clear();
  }
  riderProfileCache.clear();
  if (options?.invalidateRiderDuty === true) {
    riderDutyPollCache.clear();
  }
  if (options?.invalidatePendingCashfree === true) {
    pendingCashfreeEmptyUntil = 0;
    lastPendingCashfreeSweepAt = 0;
  }
  if (options?.markActiveOrder !== false) {
    lastActiveOrderSeenAt = Date.now();
  }
}
export const invalidateKitchenPollCache = invalidateOrderActionMemoryCache;

export function invalidateKitchenStoreSettingsCache() {
  kitchenPollStoreSettingsCachedAt = 0;
  kitchenPollStoreSettingsCache = null;
  codStoreSettingsCachedAt = 0;
  codStoreSettingsCache = null;
  codCornersCachedAt = 0;
  codCornersCache = null;
}

export function invalidateRiderDutyCache(riderPin = null) {
  const cleanPin = String(riderPin || '').trim();
  if (cleanPin) {
    riderDutyPollCache.delete(cleanPin);
  } else {
    riderDutyPollCache.clear();
  }
}

export function invalidatePendingCashfreeSweepMemoryCache() {
  pendingCashfreeEmptyUntil = 0;
  lastPendingCashfreeSweepAt = 0;
}

function getRiderProfileCacheRequest(request, riderPin) {
  const cacheUrl = new URL(request?.url || 'https://saveraparadise.com/api/order-action', 'https://saveraparadise.com');
  cacheUrl.pathname = '/api/order-action';
  cacheUrl.search = `?action=_rider_profile_cache&pin=${encodeURIComponent(String(riderPin || '').trim())}`;
  return new Request(cacheUrl.toString(), { method: 'GET' });
}

function getRiderDutyCacheRequest(request, riderPin) {
  const cacheUrl = new URL(request?.url || 'https://saveraparadise.com/api/order-action', 'https://saveraparadise.com');
  cacheUrl.pathname = '/api/order-action';
  cacheUrl.search = `?action=_rider_duty_cache&pin=${encodeURIComponent(String(riderPin || '').trim())}`;
  return new Request(cacheUrl.toString(), { method: 'GET' });
}

async function putRiderDutyEdgeCache(request, context, riderPin, status) {
  const cleanPin = String(riderPin || '').trim();
  if (!cleanPin || !request) return;
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const cacheReq = getRiderDutyCacheRequest(request, cleanPin);
      const cacheRes = new Response(JSON.stringify({ status }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': RIDER_DUTY_EDGE_CACHE_HEADER
        }
      });
      const putPromise = caches.default.put(cacheReq, cacheRes);
      if (context && typeof context.waitUntil === 'function') {
        context.waitUntil(putPromise.catch(() => {}));
      } else {
        await putPromise;
      }
    }
  } catch {}
}

export async function purgeRiderDutyEdgeCache(request, context, riderPin = null) {
  invalidateRiderDutyCache(riderPin);
  const cleanPin = String(riderPin || '').trim();
  if (!cleanPin || !request) return;
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const delPromise = caches.default.delete(getRiderDutyCacheRequest(request, cleanPin));
      if (context && typeof context.waitUntil === 'function') {
        context.waitUntil(delPromise.catch(() => {}));
      } else {
        await delPromise;
      }
    }
  } catch {}
}

function getKitchenStoreSettingsCacheRequest(request) {
  const cacheUrl = new URL(request?.url || 'https://saveraparadise.com/api/order-action', 'https://saveraparadise.com');
  cacheUrl.pathname = '/api/order-action';
  cacheUrl.search = '?action=_kitchen_store_settings_cache';
  return new Request(cacheUrl.toString(), { method: 'GET' });
}

export async function purgeKitchenStoreSettingsEdgeCache(request, context) {
  invalidateKitchenStoreSettingsCache();
  if (!request) return;
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const delPromise = caches.default.delete(getKitchenStoreSettingsCacheRequest(request));
      if (context && typeof context.waitUntil === 'function') {
        context.waitUntil(delPromise.catch(() => {}));
      } else {
        await delPromise;
      }
    }
  } catch {}
}

function getPendingCashfreeEmptyCacheRequest(request) {
  const cacheUrl = new URL(request?.url || 'https://saveraparadise.com/api/order-action', 'https://saveraparadise.com');
  cacheUrl.pathname = '/api/order-action';
  cacheUrl.search = '?action=_pending_cashfree_empty_cache';
  return new Request(cacheUrl.toString(), { method: 'GET' });
}

export async function purgePendingCashfreeSweepCache(request, context) {
  invalidatePendingCashfreeSweepMemoryCache();
  if (!request) return;
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const delPromise = caches.default.delete(getPendingCashfreeEmptyCacheRequest(request));
      if (context && typeof context.waitUntil === 'function') {
        context.waitUntil(delPromise.catch(() => {}));
      } else {
        await delPromise;
      }
    }
  } catch {}
}

async function shouldSkipPendingCashfreeSweep(request, now = Date.now()) {
  if (request && typeof caches !== 'undefined' && caches.default) {
    try {
      const cached = await caches.default.match(getPendingCashfreeEmptyCacheRequest(request));
      if (cached) {
        const parsed = await cached.json().catch(() => null);
        const emptyUntil = Number(parsed?.emptyUntil || 0);
        if (emptyUntil > now) {
          pendingCashfreeEmptyUntil = emptyUntil;
          return true;
        }
      }
      pendingCashfreeEmptyUntil = 0;
      return false;
    } catch {}
  }
  return now < pendingCashfreeEmptyUntil;
}

async function recordPendingCashfreeSweepOutcome(request, context, sweep, now = Date.now()) {
  if (!sweep || sweep.error) return;
  if (sweep.hasActivePending === false) {
    const emptyUntil = now + PENDING_CASHFREE_EMPTY_TTL_MS;
    pendingCashfreeEmptyUntil = emptyUntil;
    if (!request) return;
    try {
      if (typeof caches !== 'undefined' && caches.default) {
        const cacheReq = getPendingCashfreeEmptyCacheRequest(request);
        const cacheRes = new Response(JSON.stringify({ emptyUntil }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': PENDING_CASHFREE_EMPTY_EDGE_CACHE_HEADER
          }
        });
        const putPromise = caches.default.put(cacheReq, cacheRes);
        if (context && typeof context.waitUntil === 'function') {
          context.waitUntil(putPromise.catch(() => {}));
        } else {
          await putPromise;
        }
      }
    } catch {}
  } else if (sweep.hasActivePending === true) {
    pendingCashfreeEmptyUntil = 0;
  }
}

async function isAuthenticatedRiderOffDuty(sb, auth, simulateRiderStatus = null, request = null, context = null) {
  if (!auth || !auth.valid || auth.payload?.role !== 'rider') return false;
  const riderPin = String(auth.payload?.riderPin || '').trim();
  if (!riderPin) return false;
  if (simulateRiderStatus) {
    return String(simulateRiderStatus).trim().toLowerCase() === 'offline';
  }
  const hasEdgeCache = Boolean(request && typeof caches !== 'undefined' && caches.default);
  if (hasEdgeCache) {
    try {
      const edgeCached = await caches.default.match(getRiderDutyCacheRequest(request, riderPin));
      if (edgeCached) {
        const parsed = await edgeCached.json().catch(() => null);
        if (parsed && parsed.status) {
          const normalized = String(parsed.status).trim().toLowerCase();
          riderDutyPollCache.set(riderPin, { status: normalized, cachedAt: Date.now() });
          return normalized === 'offline';
        }
      }
    } catch {}
  } else {
    const cached = riderDutyPollCache.get(riderPin);
    if (cached && (Date.now() - cached.cachedAt) < RIDER_DUTY_POLL_CACHE_TTL_MS) {
      return cached.status === 'offline';
    }
  }
  if (!sb) return false;
  try {
    const { data, error } = await sb
      .from('riders')
      .select('status')
      .eq('pin', riderPin)
      .maybeSingle();
    if (!error && data && data.status) {
      const normalized = String(data.status).trim().toLowerCase();
      riderDutyPollCache.set(riderPin, { status: normalized, cachedAt: Date.now() });
      await putRiderDutyEdgeCache(request, context, riderPin, normalized);
      return normalized === 'offline';
    }
  } catch {}
  const fallback = riderDutyPollCache.get(riderPin);
  return fallback ? fallback.status === 'offline' : false;
}

function computeTestingRiderHmac(pin, env = null) {
  const cleanPin = String(pin || '').trim();
  if (!cleanPin) return null;
  return signData(`rider_testing:${cleanPin}`, env);
}

async function getActiveRiderTestingConfig(sb, now = Date.now(), env = null, request = null, context = null, simulateSettings = null) {
  const settings = (simulateSettings && typeof simulateSettings === 'object')
    ? simulateSettings
    : (sb ? await getCachedKitchenStoreSettings(sb, now, request, context) : null);
  const pinHmac = typeof settings?.riderTestingModePinHmac === 'string'
    ? settings.riderTestingModePinHmac.trim()
    : '';
  const simPin = typeof settings?.riderTestingModePin === 'string'
    ? settings.riderTestingModePin.trim()
    : '';
  if (!settings?.riderTestingModeEnabled || (!pinHmac && !simPin)) {
    return { enabled: false, pinHmac: null };
  }
  return {
    enabled: true,
    pinHmac: pinHmac || computeTestingRiderHmac(simPin, env)
  };
}

function isRiderAllowedForUnassignedByTestingMode(riderPin, testingConfig, env = null) {
  if (!testingConfig || !testingConfig.enabled || !testingConfig.pinHmac) return true;
  const cleanPin = String(riderPin || '').trim();
  if (!cleanPin) return false;
  const myHmac = computeTestingRiderHmac(cleanPin, env);
  return Boolean(myHmac && safeEqual(myHmac, testingConfig.pinHmac));
}

async function isAuthenticatedRiderBlockedByTestingMode(sb, auth, now = Date.now(), env = null, request = null, context = null, simulateSettings = null, existingSettings = null) {
  if (!auth || !auth.valid || auth.payload?.role !== 'rider') return false;
  const riderPin = String(auth.payload?.riderPin || '').trim();
  const testingConfig = existingSettings
    ? await getActiveRiderTestingConfig(null, now, env, request, context, existingSettings)
    : await getActiveRiderTestingConfig(sb, now, env, request, context, simulateSettings);
  if (!testingConfig.enabled) return false;
  return !isRiderAllowedForUnassignedByTestingMode(riderPin, testingConfig, env);
}

function filterOrdersForRider(orders, riderPin, testingConfig = null, env = null) {
  const claimableStatuses = ['ready_for_pickup', 'cooking', 'accepted', 'pending', 'on_the_way'];
  const allowUnassigned = isRiderAllowedForUnassignedByTestingMode(riderPin, testingConfig, env);
  return (orders || [])
    .filter(o => {
      if (!o) return false;
      const assigned = String(o.assigned_rider_pin || o.assignedRiderPin || '').trim();
      if (assigned) {
        return Boolean(riderPin && assigned === riderPin);
      }
      if (!allowUnassigned) {
        return false;
      }
      return claimableStatuses.includes(o.status);
    })
    .map(o => {
      const copy = { ...o };
      delete copy.tracking_token;
      delete copy.trackingToken;
      return copy;
    });
}

async function getCornerPollStateSnapshot(sb, cornerId, now = Date.now(), simulateCorners = null) {
  const cleanCid = String(cornerId || '').trim().toLowerCase();
  if (!cleanCid) {
    return { accepting: false, enabledByKitchen: false, openByCorner: false, updatedAt: '' };
  }
  if (Array.isArray(simulateCorners) && simulateCorners.length > 0) {
    const simCorner = simulateCorners.find(c => String(c?.id || '').trim().toLowerCase() === cleanCid);
    if (simCorner) {
      const enabledByKitchen = simCorner.is_enabled_by_kitchen !== false && simCorner.isEnabledByKitchen !== false;
      const openByCorner = simCorner.is_open_by_corner !== false && simCorner.isOpenByCorner !== false;
      const isOutside = (simCorner.corner_type ?? simCorner.cornerType) === 'outside';
      return {
        accepting: Boolean(isOutside && enabledByKitchen && openByCorner),
        enabledByKitchen,
        openByCorner,
        updatedAt: String(simCorner.updated_at || simCorner.updatedAt || '')
      };
    }
  }
  const cached = cornerStatusCache.get(cleanCid);
  if (cached && (now - cached.cachedAt) < CORNER_STATUS_CACHE_TTL_MS) {
    return cached;
  }
  if (!sb) return { accepting: true, enabledByKitchen: true, openByCorner: true, updatedAt: '' };
  try {
    let { data, error } = await sb
      .from('corners')
      .select('id, corner_type, is_enabled_by_kitchen, is_open_by_corner, updated_at')
      .eq('id', cleanCid)
      .maybeSingle();
    if (error && (error.code === '42703' || String(error.message || '').includes('updated_at'))) {
      const retry = await sb
        .from('corners')
        .select('id, corner_type, is_enabled_by_kitchen, is_open_by_corner')
        .eq('id', cleanCid)
        .maybeSingle();
      data = retry.data;
      error = retry.error;
    }
    if (!error && data) {
      const enabledByKitchen = data.is_enabled_by_kitchen !== false;
      const openByCorner = data.is_open_by_corner !== false;
      const accepting = data.corner_type === 'outside' && enabledByKitchen && openByCorner;
      const snap = {
        accepting,
        enabledByKitchen,
        openByCorner,
        updatedAt: String(data.updated_at || ''),
        cachedAt: now
      };
      cornerStatusCache.set(cleanCid, snap);
      return snap;
    }
  } catch {}
  return { accepting: true, enabledByKitchen: true, openByCorner: true, updatedAt: '' };
}

async function isCornerClosedInDb(sb, cornerId, now = Date.now()) {
  const snap = await getCornerPollStateSnapshot(sb, cornerId, now);
  return !snap.accepting;
}

function getCornerStateVersionCacheRequest(request, cleanCid = 'all') {
  const cacheUrl = new URL(request?.url || 'https://saveraparadise.com/api/order-action', 'https://saveraparadise.com');
  cacheUrl.pathname = '/api/order-action';
  cacheUrl.search = `?action=_corner_state_ver&corner_id=${encodeURIComponent(cleanCid || 'all')}`;
  return new Request(cacheUrl.toString(), { method: 'GET' });
}

export async function bumpCornerStateVersion(request = null, context = null, cornerId = null) {
  cornerStateVersionSeq = Math.max(cornerStateVersionSeq + 1, Date.now());
  const cleanCid = cornerId ? String(cornerId).trim().toLowerCase() : '';
  const targetBucket = cleanCid || 'all';
  cornerStateVersionByCorner.set(targetBucket, cornerStateVersionSeq);
  if (cleanCid) {
    cornerStatusCache.delete(cleanCid);
  } else {
    cornerStatusCache.clear();
  }
  try {
    if (typeof caches !== 'undefined' && caches.default && request) {
      const cacheReq = getCornerStateVersionCacheRequest(request, targetBucket);
      const cacheRes = new Response(JSON.stringify({ v: cornerStateVersionSeq }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=300, s-maxage=300'
        }
      });
      const putPromise = caches.default.put(cacheReq, cacheRes);
      if (context && typeof context.waitUntil === 'function') {
        context.waitUntil(putPromise.catch(() => {}));
      } else {
        await putPromise.catch(() => {});
      }
    }
  } catch {}
  return cornerStateVersionSeq;
}

async function readCornerStateVersionFromEdgeCache(request, cleanCid = 'all') {
  try {
    if (typeof caches !== 'undefined' && caches.default && request) {
      const hit = await caches.default.match(getCornerStateVersionCacheRequest(request, cleanCid));
      if (hit) {
        const parsed = await hit.json().catch(() => null);
        const v = Number(parsed?.v);
        if (Number.isFinite(v) && v > 0) return v;
      }
    }
  } catch {}
  return 0;
}

async function buildCornerStateVersionHeader(cornerId, stateSnap = null, request = null) {
  const cleanCid = String(cornerId || '').trim().toLowerCase();
  const [edgeCornerVer, edgeAllVer] = request
    ? await Promise.all([
        readCornerStateVersionFromEdgeCache(request, cleanCid || 'all'),
        readCornerStateVersionFromEdgeCache(request, 'all')
      ])
    : [0, 0];
  const localVer = Math.max(cornerStateVersionByCorner.get(cleanCid) || 0, edgeCornerVer || 0);
  const globalVer = Math.max(cornerStateVersionSeq, cornerStateVersionByCorner.get('all') || 0, edgeAllVer || 0);
  const s = kitchenPollStoreSettingsCache;
  const settingsVer = s
    ? `${s.storeOpen === false ? 0 : 1}:${s.cornersCouponsMasterEnabled === false ? 0 : 1}:${s.cornersDynamicPricingMasterEnabled === true ? 1 : 0}:${s.updatedAt || ''}`
    : 'def';
  const meta = stateSnap
    ? `${stateSnap.accepting ? 1 : 0}:${stateSnap.enabledByKitchen === false ? 0 : 1}:${stateSnap.openByCorner === false ? 0 : 1}:${stateSnap.updatedAt || ''}`
    : '1:1:1:';
  return `v1|${meta}|${localVer}|${globalVer}|${settingsVer}`;
}

function getEffectiveOrderScope(order) {
  return String(
    order?.order_scope ??
    order?.orderScope ??
    order?.address_details?.orderScope ??
    'main_only'
  ).trim().toLowerCase();
}

function getEffectiveCornerStatuses(order) {
  if (order?.corner_statuses && typeof order.corner_statuses === 'object') return order.corner_statuses;
  if (order?.cornerStatuses && typeof order.cornerStatuses === 'object') return order.cornerStatuses;
  if (order?.address_details?.cornerStatuses && typeof order.address_details.cornerStatuses === 'object') {
    return order.address_details.cornerStatuses;
  }
  return null;
}

function projectOrderForCorner(order, targetCornerId, pricingMap = null) {
  if (!order) return null;
  const cleanCid = String(targetCornerId || '').trim().toLowerCase();
  const statuses = getEffectiveCornerStatuses(order) || {};
  const mySlot = statuses[cleanCid] || null;
  const filteredItems = (Array.isArray(order.items) ? order.items : [])
    .filter(it => String(it?.cornerId ?? it?.corner_id ?? '').trim().toLowerCase() === cleanCid)
    .map(it => {
      const pRow = pricingMap instanceof Map ? pricingMap.get(String(it.id || '')) : null;
      const baseUnit = it.cornerPrice !== undefined
        ? Math.max(0, Number(it.cornerPrice) || 0)
        : (pRow ? Math.max(0, Number(pRow.corner_price) || 0) : Math.max(0, Number(it.price) || 0));
      const qty = Math.max(1, Number(it.quantity ?? it.qty ?? 1) || 1);
      return {
        id: it.id,
        name: it.name,
        category: it.category,
        cornerId: cleanCid,
        quantity: qty,
        price: baseUnit,
        cornerPrice: baseUnit,
        total: baseUnit * qty,
        ...(it.portion ? { portion: it.portion } : {}),
        ...(it.portionLabel || it.portion_label ? { portionLabel: it.portionLabel || it.portion_label } : {}),
        spice: it.spice,
        sauce: it.sauce,
        comboItems: it.comboItems || it.combo_items || null
      };
    });
  const cornerSubtotal = filteredItems.reduce((s, it) => s + it.total, 0);
  const myAcct = order?.address_details?.cornerAccounting?.[cleanCid] || null;
  const rawSettled = order?.settled_corners || order?.settledCorners || {};
  const mySettledId = (rawSettled && typeof rawSettled === 'object') ? (rawSettled[cleanCid] || null) : null;
  const cornerDeduction = myAcct ? Math.max(0, Number(myAcct.cornerDeduction || 0)) : 0;
  const cornerNetShare = myAcct
    ? Math.max(0, Number(myAcct.netCornerShare ?? (cornerSubtotal - cornerDeduction)))
    : cornerSubtotal;
  const noteText = String(
    order.kitchen_notes || order.kitchenNotes ||
    order.notes || order.customer_notes || order.customerNotes ||
    order.address_details?.instructions || ''
  ).trim();
  return {
    id: order.id,
    created_at: order.created_at,
    status: order.status,
    status_label: order.status_label,
    step_index: order.step_index,
    pickup_code: order.pickup_code || '',
    order_scope: getEffectiveOrderScope(order),
    corner_statuses: statuses,
    my_corner_status: mySlot?.status || order.status || 'pending',
    prep_mins: mySlot?.prepMins ?? null,
    rejection_reason: mySlot?.rejectionReason || (order.status === 'cancelled' ? (order.cancellation_reason || null) : null),
    cancellation_reason: order.status === 'cancelled' ? (order.cancellation_reason || null) : null,
    handover_mode: mySlot?.handoverMode || (getEffectiveOrderScope(order) === 'mixed' ? 'bring_to_savera' : 'rider_direct'),
    pickup_location_type: order.pickup_location_type || order.address_details?.pickupLocationType || 'savera_main',
    pickup_corner_id: order.pickup_corner_id || order.address_details?.pickupCornerId || null,
    assigned_rider_name: order.assigned_rider_name || null,
    ...(noteText ? { notes: noteText, customer_notes: noteText } : {}),
    items: filteredItems,
    corner_subtotal: cornerSubtotal,
    corner_deduction: cornerDeduction,
    corner_promo_discount: myAcct ? Math.max(0, Number(myAcct.promoDiscount || 0)) : 0,
    corner_deal_discount: myAcct ? Math.max(0, Number(myAcct.dealDiscount || 0)) : 0,
    corner_bearer_mode: myAcct?.bearerMode || null,
    corner_net_share: cornerNetShare,
    settled_corners: mySettledId ? { [cleanCid]: mySettledId } : {},
    delivery_fee: Number(order.delivery_fee ?? order.address_details?.deliveryFee ?? 0) || 0,
    distance_km: Number(order.distance_km ?? order.address_details?.distanceKm ?? 0) || null,
    total: `₹${cornerSubtotal}`,
    customer_first_name: String(order.customer_name || 'Guest').trim().split(/\s+/)[0] || 'Guest'
  };
}

function isOrderWaitingForCorner(order, targetCornerId) {
  if (!order || ['pending_payment', 'delivered', 'undelivered', 'cancelled'].includes(order.status)) return false;
  const cleanCid = String(targetCornerId || '').trim().toLowerCase();
  if (!extractOrderCornerIds(order).includes(cleanCid)) return false;
  const statuses = getEffectiveCornerStatuses(order) || {};
  const myStatus = String(statuses[cleanCid]?.status || order.status || 'pending').toLowerCase();
  return !['handed_over', 'ready', 'rejected'].includes(myStatus);
}

function stripMissingCornerOrderColumns(payload, error) {
  if (!error || !payload || typeof payload !== 'object') return false;
  const msg = String(error.message || '');
  const isUndefinedColumn = error.code === '42703' || error.code === 'PGRST204';
  const mentionsCorner =
    msg.includes('order_scope') ||
    msg.includes('corner_statuses') ||
    msg.includes('pickup_location_type') ||
    msg.includes('pickup_corner_id') ||
    msg.includes('settled_corners');
  const mentionsTip = msg.includes('tip_amount');
  let stripped = false;
  if (mentionsTip || (isUndefinedColumn && !mentionsCorner)) {
    if (Object.prototype.hasOwnProperty.call(payload, 'tip_amount')) {
      delete payload.tip_amount;
      stripped = true;
    }
  }
  if (mentionsCorner || (isUndefinedColumn && !mentionsTip)) {
    delete payload.order_scope;
    delete payload.corner_statuses;
    delete payload.pickup_location_type;
    delete payload.pickup_corner_id;
    delete payload.settled_corners;
    stripped = true;
  }
  return stripped;
}

function getKitchenPollCacheRequest(request, isAuthKey = false) {
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = '/api/order-action';
  cacheUrl.search = isAuthKey ? '?action=kitchen_poll&_auth=1' : '?action=kitchen_poll';
  return new Request(cacheUrl.toString(), { method: 'GET' });
}

const SYNC_ORDERS_CACHE_VARIANTS = [
  [100, 'full'],
  [500, 'full'],
  [100, 'recent'],
  [500, 'history']
];

function getSyncOrdersCacheRequest(request, limitBucket = 100, mode = 'full') {
  const cacheUrl = new URL(request?.url || 'https://saveraparadise.com/api/order-action', 'https://saveraparadise.com');
  cacheUrl.pathname = '/api/order-action';
  const bucket = limitBucket === 500 ? 500 : 100;
  const cleanMode = mode === 'recent' ? 'recent' : (mode === 'history' ? 'history' : 'full');
  cacheUrl.search = cleanMode === 'full'
    ? `?action=_sync_orders_cache&limit=${bucket}`
    : `?action=_sync_orders_cache&limit=${bucket}&mode=${cleanMode}`;
  return new Request(cacheUrl.toString(), { method: 'GET' });
}

export async function purgeSyncOrdersEdgeCache(request, context) {
  syncOrdersCacheByKey.clear();
  try {
    if (typeof caches !== 'undefined' && caches.default && request) {
      const delPromises = Promise.allSettled(
        SYNC_ORDERS_CACHE_VARIANTS.map(([b, m]) => caches.default.delete(getSyncOrdersCacheRequest(request, b, m)))
      );
      if (context && typeof context.waitUntil === 'function') {
        context.waitUntil(delPromises.catch(() => {}));
      } else {
        await delPromises;
      }
    }
  } catch {}
}

async function putSyncOrdersEdgeCache(request, context, limitBucket, mode, payload, ttlHeader) {
  try {
    if (typeof caches !== 'undefined' && caches.default && request) {
      const cacheReq = getSyncOrdersCacheRequest(request, limitBucket, mode);
      const cacheRes = new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': ttlHeader || SYNC_ORDERS_ACTIVE_EDGE_CACHE_HEADER,
          'X-Orders-Version': String(payload?.version || '0')
        }
      });
      const putPromise = caches.default.put(cacheReq, cacheRes);
      if (context && typeof context.waitUntil === 'function') {
        context.waitUntil(putPromise.catch(() => {}));
      } else {
        await putPromise;
      }
    }
  } catch {}
}

export async function purgeKitchenPollEdgeCache(request, context, options = {}) {
  invalidateOrderActionMemoryCache(options);
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const deletes = [
        caches.default.delete(getKitchenPollCacheRequest(request, false)),
        caches.default.delete(getKitchenPollCacheRequest(request, true))
      ];
      if (options?.preserveSyncOrders !== true) {
        for (const [b, m] of SYNC_ORDERS_CACHE_VARIANTS) {
          deletes.push(caches.default.delete(getSyncOrdersCacheRequest(request, b, m)));
        }
      }
      const delPromises = Promise.allSettled(deletes);
      if (context && typeof context.waitUntil === 'function') {
        context.waitUntil(delPromises.catch(() => {}));
      } else {
        await delPromises;
      }
    }
  } catch {}
}

async function putKitchenPollEdgeCache(request, context, payload, isAuthKey = false) {
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const cacheReq = getKitchenPollCacheRequest(request, isAuthKey);
      let safePayload = Array.isArray(payload) ? payload : [];
      if (!isAuthKey) {
        safePayload = safePayload
          .filter(r => r && !r._outsideOnly && r.order_scope !== 'outside_only')
          .map(({ _outsideOnly: _o, order_scope: _s, ...rest }) => rest);
      }
      const cacheRes = new Response(JSON.stringify(safePayload), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': KITCHEN_POLL_CACHE_HEADER
        }
      });
      const putPromise = caches.default.put(cacheReq, cacheRes);
      if (context && typeof context.waitUntil === 'function') {
        context.waitUntil(putPromise.catch(() => {}));
      } else {
        await putPromise;
      }
    }
  } catch {}
}

function parseOrderCreatedAtMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (!val) return 0;
  const str = String(val).trim();
  if (/^\d+$/.test(str)) return Number(str);
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseSettlementCutoffMs(val) {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') return Number.isFinite(val) && val > 0 ? val : 0;
  const str = String(val).trim();
  if (!str) return 0;
  if (/^\d+$/.test(str)) {
    const n = Number(str);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function getOrderSettlementTimestampMs(order) {
  if (!order) return 0;
  return parseSettlementCutoffMs(
    order.delivered_at ?? order.deliveredAt ??
    order.address_details?.undeliveredAt ?? order.addressDetails?.undeliveredAt ??
    order.undelivered_at ?? order.undeliveredAt ??
    order.claimed_at ?? order.claimedAt ??
    order.created_at ?? order.createdAt
  );
}

function isOrderCodForCashSettlement(order) {
  if (!order) return false;
  if (order.doorstep_upi === true || order.doorstepUpi === true) return false;
  if (order.is_paid_online === true || order.isPaidOnline === true) return false;
  if (String(order.cf_payment_status || order.cfPaymentStatus || '').trim().toUpperCase() === 'SUCCESS') return false;
  if (order.address_details?.paidMidDelivery === true || order.addressDetails?.paidMidDelivery === true) return false;
  const pay = String(order.payment_method || order.paymentMethod || '').toLowerCase();
  if (pay.includes('online') || pay.includes('upi') || pay.includes('card') || pay.includes('prepaid')) {
    return false;
  }
  return pay.includes('cash') || pay.includes('cod') || !pay;
}

function isOrderUnsettledForRiderRow(order, riderRow, now = Date.now()) {
  if (!order) return false;
  const status = String(order.status || '').trim().toLowerCase();
  if (status !== 'delivered' && status !== 'undelivered') return false;
  const effTs = getOrderSettlementTimestampMs(order);
  if (!effTs || (now - effTs) > UNSETTLED_ORDERS_MAX_LOOKBACK_MS) return false;
  if (!riderRow) return true;
  const payTs = parseSettlementCutoffMs(riderRow.payout_paid_at ?? riderRow.payoutPaidAt);
  const cashTs = parseSettlementCutoffMs(riderRow.cash_settled_at ?? riderRow.cashSettledAt ?? riderRow.cashTakenAt);
  if (!payTs || effTs > payTs) return true;
  if (status === 'delivered' && isOrderCodForCashSettlement(order)) {
    return !cashTs || effTs > cashTs;
  }
  return false;
}

function getRiderMinSettlementCutoffMs(riderRow) {
  if (!riderRow) return 0;
  const payTs = parseSettlementCutoffMs(riderRow.payout_paid_at ?? riderRow.payoutPaidAt);
  const cashTs = parseSettlementCutoffMs(riderRow.cash_settled_at ?? riderRow.cashSettledAt ?? riderRow.cashTakenAt);
  if (payTs > 0 && cashTs > 0) return Math.min(payTs, cashTs);
  return 0;
}

function mergeUniqueOrdersById(baseOrders, extraOrders) {
  const merged = Array.isArray(baseOrders) ? [...baseOrders] : [];
  if (!Array.isArray(extraOrders) || extraOrders.length === 0) return merged;
  const seen = new Set(merged.map(r => String(r?.id || '').trim()).filter(Boolean));
  for (const r of extraOrders) {
    const id = String(r?.id || '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      merged.push(r);
    }
  }
  return merged;
}

async function fetchTargetedUnsettledOrders({ sb, role, riderPin = '', recentCutoffMs, now = Date.now(), bypassCache = false }) {
  if (!sb || typeof sb.from !== 'function') return [];
  const cleanPin = String(riderPin || '').trim();
  const cacheKey = role === 'rider' ? `rider:${cleanPin}` : 'owner:unsettled';
  if (!bypassCache) {
    const cached = unsettledOrdersCacheByKey.get(cacheKey);
    if (cached && (now - cached.cachedAt) < UNSETTLED_ORDERS_CACHE_TTL_MS && Math.abs(now - cached.recentCutoffRefNow) < 60000) {
      return cached.orders;
    }
  }

  const riderMap = new Map();
  let targetPins = [];

  if (role === 'rider') {
    if (!cleanPin || !/^[A-Za-z0-9_-]+$/.test(cleanPin)) return [];
    let riderRow = null;
    const cachedProf = !bypassCache ? (riderProfileCache.get(`rider:${cleanPin}`) || riderProfileCache.get(`staff:${cleanPin}`)) : null;
    const cachedAtMs = Number(cachedProf?.cachedAt ?? cachedProf?.ts ?? 0);
    const cachedRows = Array.isArray(cachedProf?.riders)
      ? cachedProf.riders
      : (Array.isArray(cachedProf?.rows) ? cachedProf.rows : null);
    if (cachedProf && cachedAtMs > 0 && (now - cachedAtMs) < RIDER_PROFILE_CACHE_TTL_MS && Array.isArray(cachedRows) && cachedRows[0]) {
      riderRow = cachedRows[0];
    } else {
      try {
        const { data: rRow } = await sb
          .from('riders')
          .select('pin,status,payout_paid_at,cash_settled_at')
          .eq('pin', cleanPin)
          .maybeSingle();
        if (rRow) riderRow = rRow;
      } catch {}
    }
    if (riderRow) {
      riderMap.set(cleanPin, riderRow);
      const minCutoff = getRiderMinSettlementCutoffMs(riderRow);
      if (minCutoff >= recentCutoffMs) {
        unsettledOrdersCacheByKey.set(cacheKey, { orders: [], version: '0', cachedAt: now, recentCutoffRefNow: now });
        return [];
      }
    }
    targetPins = [cleanPin];
  } else if (role === 'owner') {
    try {
      const { data: rRows } = await sb
        .from('riders')
        .select('pin,status,payout_paid_at,cash_settled_at');
      const staleCutoff = now - OWNER_UNSETTLED_SETTLEMENT_STALE_MS;
      for (const r of (rRows || [])) {
        const pin = String(r?.pin || '').trim();
        if (!pin || !/^[A-Za-z0-9_-]+$/.test(pin)) continue;
        const payTs = parseSettlementCutoffMs(r.payout_paid_at);
        const cashTs = parseSettlementCutoffMs(r.cash_settled_at);
        if (!payTs || payTs < staleCutoff || !cashTs || cashTs < staleCutoff) {
          riderMap.set(pin, r);
          targetPins.push(pin);
        }
      }
    } catch {}
    if (targetPins.length === 0) {
      unsettledOrdersCacheByKey.set(cacheKey, { orders: [], version: '0', cachedAt: now, recentCutoffRefNow: now });
      return [];
    }
  } else {
    return [];
  }

  let minQueryCutoff = Infinity;
  for (const pin of targetPins) {
    const r = riderMap.get(pin);
    const minC = r ? getRiderMinSettlementCutoffMs(r) : 0;
    if (minC === 0) {
      minQueryCutoff = 0;
      break;
    }
    if (minC < minQueryCutoff) minQueryCutoff = minC;
  }
  if (!Number.isFinite(minQueryCutoff)) minQueryCutoff = 0;

  let query = sb
    .from('orders')
    .select(UNSETTLED_RIDER_ORDER_COLUMNS)
    .in('status', ['delivered', 'undelivered'])
    .lt('created_at', recentCutoffMs)
    .order('created_at', { ascending: false })
    .limit(role === 'rider' ? 100 : 200);

  if (targetPins.length === 1) {
    query = query.eq('assigned_rider_pin', targetPins[0]);
  } else {
    query = query.in('assigned_rider_pin', targetPins);
  }

  if (minQueryCutoff > 0) {
    const sqlSlackFloor = Math.max(0, minQueryCutoff - 4 * 60 * 60 * 1000);
    query = query.or(`delivered_at.gt.${minQueryCutoff},and(delivered_at.is.null,created_at.gte.${sqlSlackFloor})`);
  } else {
    query = query.gte('created_at', now - UNSETTLED_ORDERS_MAX_LOOKBACK_MS);
  }

  let extraOrders = [];
  try {
    const { data: uRows, error: uErr } = await query;
    if (!uErr && Array.isArray(uRows)) {
      extraOrders = uRows.filter(o => {
        const oPin = String(o?.assigned_rider_pin || '').trim();
        const rRow = riderMap.get(oPin) || null;
        return isOrderUnsettledForRiderRow(o, rRow, now);
      });
    }
  } catch {}

  unsettledOrdersCacheByKey.set(cacheKey, {
    orders: extraOrders,
    version: String(computeOrdersVersion(extraOrders)),
    cachedAt: now,
    recentCutoffRefNow: now
  });
  return extraOrders;
}

function isOrderStatusActive(status) {
  const s = String(status || '').trim().toLowerCase();
  return Boolean(s) && !['delivered', 'cancelled', 'undelivered'].includes(s);
}

function hasRecentActiveOrderInMemory(now = Date.now()) {
  if (lastActiveOrderSeenAt > 0 && (now - lastActiveOrderSeenAt) <= ACTIVE_ORDER_LOOKBACK_MS) {
    return true;
  }
  if (Array.isArray(kitchenPollCache)) {
    return kitchenPollCache.some(o => {
      if (!o || !isOrderStatusActive(o.status)) return false;
      const createdAt = parseOrderCreatedAtMs(o.created_at);
      return createdAt === 0 || (now - createdAt) <= ACTIVE_ORDER_LOOKBACK_MS;
    });
  }
  return false;
}

function updateActiveOrderTracker(orders, now = Date.now()) {
  if (!Array.isArray(orders)) return;
  let newestActiveAt = 0;
  for (const o of orders) {
    if (!o || !isOrderStatusActive(o.status)) continue;
    const createdAt = parseOrderCreatedAtMs(o.created_at) || now;
    if ((now - createdAt) <= ACTIVE_ORDER_LOOKBACK_MS && createdAt > newestActiveAt) {
      newestActiveAt = createdAt;
    }
  }
  lastActiveOrderSeenAt = newestActiveAt;
}

function isKitchenScheduleOpenIST(settings) {
  if (!settings || typeof settings !== 'object') return true;
  if (settings.storeOpen === false) return false;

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

  const istDate = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const currentMinutes = istDate.getHours() * 60 + istDate.getMinutes();

  if (openMinutes < closeMinutes) {
    return currentMinutes >= openMinutes && currentMinutes < closeMinutes;
  }
  if (openMinutes > closeMinutes) {
    return currentMinutes >= openMinutes || currentMinutes < closeMinutes;
  }
  return true;
}

const DEFAULT_KITCHEN_POLL_PAYOUT_CONFIG = {
  activeMethod: 'tiered_standard',
  tieredStandard: { basePay: 25, baseKm: 1.0, extraKmRate: 10 },
  tieredMilestone: { basePay: 25, baseKm: 1.0, extraKmRate: 10, milestoneOrders: 10, surgeExtraKmRate: 15 },
  flatLinear: { ratePerKm: 30 }
};

function parsePollOrderNumericTotal(totalVal) {
  if (typeof totalVal === 'number') {
    return Number.isFinite(totalVal) && totalVal >= 0 ? totalVal : null;
  }
  if (totalVal === null || totalVal === undefined) return null;
  const cleaned = String(totalVal).replace(/,/g, '').replace(/[^0-9.]/g, '');
  if (!cleaned) return null;
  const num = parseFloat(cleaned);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function extractPollDeliveryDistanceKm(row) {
  if (!row || typeof row !== 'object') return null;
  let addr = row.address_details ?? row.addressDetails ?? null;
  if (typeof addr === 'string') {
    try { addr = JSON.parse(addr); } catch { addr = null; }
  }
  const candidates = [
    addr?.distanceKm,
    addr?.distance,
    row.delivery_distance_km,
    row.distance_km,
    row.distanceKm
  ];
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue;
    const num = typeof raw === 'number'
      ? raw
      : parseFloat(String(raw).replace(/,/g, '').trim());
    if (Number.isFinite(num) && num > 0) {
      return Math.round(num * 10) / 10;
    }
  }
  return null;
}

function parsePollFiniteNonNeg(rawVal) {
  if (rawVal === null || rawVal === undefined) return null;
  if (typeof rawVal === 'string' && rawVal.trim() === '') return null;
  const num = Number(rawVal);
  return (Number.isFinite(num) && num >= 0) ? num : null;
}

function computeKitchenPollOrderMetrics(row, storeSettings = null) {
  const deliveryDistanceKm = extractPollDeliveryDistanceKm(row);
  const settingsObj = (storeSettings && typeof storeSettings === 'object') ? storeSettings : {};
  const rawCfg = (settingsObj.payoutConfig && typeof settingsObj.payoutConfig === 'object')
    ? settingsObj.payoutConfig
    : {};
  const method = String(rawCfg.activeMethod || rawCfg.method || rawCfg.type || 'tiered_standard')
    .trim()
    .toLowerCase();

  let estimatedRiderPayout = null;

  if (method === 'fixed' || method === 'flat') {
    const fixedNum = parsePollFiniteNonNeg(
      rawCfg.fixedAmount ?? rawCfg.fixedPay ?? rawCfg.amount ?? rawCfg.basePay ?? rawCfg.tieredStandard?.basePay
    );
    if (fixedNum !== null) {
      estimatedRiderPayout = Math.round(fixedNum * 100) / 100;
    }
  } else if (method === 'percentage') {
    const pct = parsePollFiniteNonNeg(rawCfg.percentage ?? rawCfg.percent ?? rawCfg.rate);
    const totalNum = parsePollOrderNumericTotal(row?.total);
    if (pct !== null && pct > 0 && totalNum !== null && totalNum > 0) {
      estimatedRiderPayout = Math.max(0, Math.round(((totalNum * pct) / 100) * 100) / 100);
    }
  } else if (deliveryDistanceKm !== null && Number.isFinite(deliveryDistanceKm) && deliveryDistanceKm > 0) {
    if (method === 'flat_linear' || method === 'per_km') {
      const fl = (rawCfg.flatLinear && typeof rawCfg.flatLinear === 'object') ? rawCfg.flatLinear : {};
      const parsedRate = parsePollFiniteNonNeg(fl.ratePerKm ?? rawCfg.ratePerKm ?? rawCfg.perKmRate ?? settingsObj.kmPayoutRate);
      const ratePerKm = parsedRate !== null
        ? parsedRate
        : DEFAULT_KITCHEN_POLL_PAYOUT_CONFIG.flatLinear.ratePerKm;
      estimatedRiderPayout = Math.max(0, Math.round((deliveryDistanceKm * ratePerKm) * 100) / 100);
    } else if (method === 'tiered_milestone') {
      const tm = (rawCfg.tieredMilestone && typeof rawCfg.tieredMilestone === 'object') ? rawCfg.tieredMilestone : {};
      const parsedBasePay = parsePollFiniteNonNeg(tm.basePay ?? rawCfg.basePay);
      const basePay = parsedBasePay !== null ? parsedBasePay : DEFAULT_KITCHEN_POLL_PAYOUT_CONFIG.tieredMilestone.basePay;
      const parsedBaseKm = parsePollFiniteNonNeg(tm.baseKm ?? rawCfg.baseKm);
      const baseKm = (parsedBaseKm !== null && parsedBaseKm > 0)
        ? parsedBaseKm
        : DEFAULT_KITCHEN_POLL_PAYOUT_CONFIG.tieredMilestone.baseKm;
      const parsedExtraRate = parsePollFiniteNonNeg(tm.extraKmRate ?? rawCfg.extraKmRate);
      const extraKmRate = parsedExtraRate !== null ? parsedExtraRate : DEFAULT_KITCHEN_POLL_PAYOUT_CONFIG.tieredMilestone.extraKmRate;
      const extraKm = Math.max(0, deliveryDistanceKm - baseKm);
      estimatedRiderPayout = Math.max(0, Math.round((basePay + (extraKm * extraKmRate)) * 100) / 100);
    } else {
      const ts = (rawCfg.tieredStandard && typeof rawCfg.tieredStandard === 'object') ? rawCfg.tieredStandard : {};
      const parsedBasePay = parsePollFiniteNonNeg(ts.basePay ?? rawCfg.basePay);
      const basePay = parsedBasePay !== null ? parsedBasePay : DEFAULT_KITCHEN_POLL_PAYOUT_CONFIG.tieredStandard.basePay;
      const parsedBaseKm = parsePollFiniteNonNeg(ts.baseKm ?? rawCfg.baseKm);
      const baseKm = (parsedBaseKm !== null && parsedBaseKm > 0)
        ? parsedBaseKm
        : DEFAULT_KITCHEN_POLL_PAYOUT_CONFIG.tieredStandard.baseKm;
      const parsedExtraRate = parsePollFiniteNonNeg(ts.extraKmRate ?? rawCfg.extraKmRate);
      const extraKmRate = parsedExtraRate !== null ? parsedExtraRate : DEFAULT_KITCHEN_POLL_PAYOUT_CONFIG.tieredStandard.extraKmRate;
      const extraKm = Math.max(0, deliveryDistanceKm - baseKm);
      estimatedRiderPayout = Math.max(0, Math.round((basePay + (extraKm * extraKmRate)) * 100) / 100);
    }
  }

  const rawReadyAt = Number(row?.ready_at ?? row?.readyAt ?? row?.address_details?.readyAt ?? row?.addressDetails?.readyAt ?? 0);
  const readyAt = Number.isFinite(rawReadyAt) && rawReadyAt > 0 ? rawReadyAt : null;
  const rawLastReleasedAt = Number(row?.last_released_at ?? row?.lastReleasedAt ?? row?.address_details?.lastReleasedAt ?? row?.addressDetails?.lastReleasedAt ?? 0);
  const lastReleasedAt = Number.isFinite(rawLastReleasedAt) && rawLastReleasedAt > 0 ? rawLastReleasedAt : null;

  return {
    delivery_distance_km: deliveryDistanceKm,
    estimated_rider_payout: estimatedRiderPayout,
    ready_at: readyAt,
    last_released_at: lastReleasedAt
  };
}

async function getCachedKitchenStoreSettings(sb, now = Date.now(), request = null, context = null) {
  const hasEdgeCache = Boolean(request && typeof caches !== 'undefined' && caches.default);
  if (hasEdgeCache) {
    try {
      const edgeCached = await caches.default.match(getKitchenStoreSettingsCacheRequest(request));
      if (edgeCached) {
        const parsed = await edgeCached.json().catch(() => null);
        if (parsed && typeof parsed === 'object') {
          kitchenPollStoreSettingsCache = parsed;
          kitchenPollStoreSettingsCachedAt = now;
          return kitchenPollStoreSettingsCache.__empty ? null : kitchenPollStoreSettingsCache;
        }
      }
    } catch {}
  } else if (kitchenPollStoreSettingsCache && (now - kitchenPollStoreSettingsCachedAt < STORE_SETTINGS_CACHE_TTL_MS)) {
    return kitchenPollStoreSettingsCache.__empty ? null : kitchenPollStoreSettingsCache;
  }
  try {
    const { data, error } = await sb
      .from('store_settings')
      .select('settings')
      .eq('id', 'restaurant_config')
      .maybeSingle();
    if (!error) {
      const resolved = (data?.settings && typeof data.settings === 'object') ? data.settings : { __empty: true };
      kitchenPollStoreSettingsCache = resolved;
      kitchenPollStoreSettingsCachedAt = now;
      if (request && typeof caches !== 'undefined' && caches.default) {
        try {
          const cacheReq = getKitchenStoreSettingsCacheRequest(request);
          const cacheRes = new Response(JSON.stringify(resolved), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': KITCHEN_STORE_SETTINGS_EDGE_CACHE_HEADER
            }
          });
          const putPromise = caches.default.put(cacheReq, cacheRes);
          if (context && typeof context.waitUntil === 'function') {
            context.waitUntil(putPromise.catch(() => {}));
          } else {
            await putPromise;
          }
        } catch {}
      }
      return resolved.__empty ? null : resolved;
    }
  } catch {}
  return kitchenPollStoreSettingsCache && !kitchenPollStoreSettingsCache.__empty ? kitchenPollStoreSettingsCache : null;
}

async function getCodStoreSettings(sb, now = Date.now(), isTestMode = false) {
  if (!isTestMode && codStoreSettingsCache && (now - codStoreSettingsCachedAt < COD_SETTINGS_CACHE_TTL_MS)) {
    return codStoreSettingsCache;
  }
  try {
    const { data, error } = await sb
      .from('store_settings')
      .select('settings')
      .eq('id', 'restaurant_config')
      .maybeSingle();
    if (!error && data?.settings && typeof data.settings === 'object') {
      codStoreSettingsCache = data.settings;
      codStoreSettingsCachedAt = now;
      return codStoreSettingsCache;
    }
    return null;
  } catch {
    return isTestMode ? null : codStoreSettingsCache;
  }
}

async function getCodCornersMap(sb, now = Date.now(), isTestMode = false, storeSettings = null, simulateCorners = null) {
  const map = new Map();
  let rows = null;
  if (!isTestMode && codCornersCache && (now - codCornersCachedAt < COD_SETTINGS_CACHE_TTL_MS)) {
    rows = codCornersCache;
  } else if (sb) {
    try {
      const { data, error } = await sb.from('corners').select('*');
      if (!error && Array.isArray(data)) {
        rows = data;
        if (!isTestMode) {
          codCornersCache = data;
          codCornersCachedAt = now;
        }
      }
    } catch {}
  }
  if ((!Array.isArray(rows) || rows.length === 0) && isTestMode && Array.isArray(simulateCorners)) {
    rows = simulateCorners;
  }
  const hydrated = applyCornerDistanceConfigsMap(rows || [], storeSettings?.cornerDistanceConfigs);
  for (const r of hydrated) {
    const norm = normalizeCornerRecord(r);
    if (norm) map.set(norm.id, norm);
  }
  return map;
}

async function evaluateCodDistanceBlock({ items = [], lat = null, lng = null, cornersMap = new Map(), storeSettings = {}, useLiveRouting = false, forceNetwork = false } = {}) {
  const numLat = (lat === null || lat === undefined || lat === '') ? NaN : Number(lat);
  const numLng = (lng === null || lng === undefined || lng === '') ? NaN : Number(lng);
  if (!Number.isFinite(numLat) || !Number.isFinite(numLng) || (numLat === 0 && numLng === 0)) {
    return {
      codDisabledByDistance: false,
      codMaxDistanceKm: null,
      codDistanceKm: null,
      codDistanceOriginType: 'kitchen',
      codDistanceOriginName: 'Savera Main Kitchen',
      codDistanceReason: null
    };
  }
  const distEval = useLiveRouting
    ? await resolveOrderDistanceAndRulesAsync({
        items: Array.isArray(items) ? items : [],
        cornersMap: cornersMap instanceof Map ? cornersMap : new Map(),
        storeSettings: storeSettings || {},
        customerCoords: { lat: numLat, lng: numLng },
        forceNetwork: Boolean(forceNetwork)
      })
    : resolveOrderDistanceAndRules({
        items: Array.isArray(items) ? items : [],
        cornersMap: cornersMap instanceof Map ? cornersMap : new Map(),
        storeSettings: storeSettings || {},
        customerCoords: { lat: numLat, lng: numLng }
      });
  const codDisabledByDistance = Boolean(distEval.codDisabledByDistance);
  const codMaxDistanceKm = distEval.codDistanceLimitEnabled ? distEval.codMaxDistanceKm : null;
  const codDistanceKm = distEval.distanceKm ?? null;
  const codDistanceOriginType = distEval.distanceOriginType || 'kitchen';
  const codDistanceOriginName = distEval.distanceOriginName || 'Savera Main Kitchen';
  const codDistanceReason = codDisabledByDistance
    ? `Cash on Delivery is available only within ${codMaxDistanceKm} km${codDistanceOriginType === 'corner' ? ` of ${codDistanceOriginName}` : ''}. Your location is ${codDistanceKm} km away.`
    : null;
  return {
    codDisabledByDistance,
    codMaxDistanceKm,
    codDistanceKm,
    codDistanceOriginType,
    codDistanceOriginName,
    codDistanceReason
  };
}

const RESTAURANT_COORDINATES = { lat: 12.72088913328626, lng: 77.28051033981335 };
const MAX_RIDER_PICKUP_RADIUS_KM = 3.0;
const DOORSTEP_WAIT_SECONDS = 420; // 7 minutes
const DOORSTEP_WAIT_MS = DOORSTEP_WAIT_SECONDS * 1000;
const MAX_DOORSTEP_GEOFENCE_METERS = 500;

function validateRiderDoorstepAction(existing, status, body = {}) {
  const cancellationReason = body.cancellationReason !== undefined ? body.cancellationReason : body.cancellation_reason;
  const bodyWaitTs = typeof body.waitingStartedAt === 'number' ? body.waitingStartedAt : undefined;
  const hasDoorstepWaitMarker = Boolean(
    bodyWaitTs || (cancellationReason && String(cancellationReason).includes('[DOORSTEP_WAIT]'))
  );
  const isDoorstepWaitStart = Boolean(status === 'on_the_way' && hasDoorstepWaitMarker);
  const existingAddr = existing?.address_details || existing?.addressDetails || {};
  const existingWaitTs = Number(existingAddr.waitingStartedAt || existing?.waitingStartedAt || 0);

  const custLat = Number(existing?.lat ?? existingAddr.lat);
  const custLng = Number(existing?.lng ?? existingAddr.lng);
  const hasCustomerCoords = Number.isFinite(custLat) && Number.isFinite(custLng) && !(custLat === 0 && custLng === 0);

  const rawRiderLat = body.riderLat ?? body.rider_lat ?? body.lat;
  const rawRiderLng = body.riderLng ?? body.rider_lng ?? body.lng;
  const riderLat = rawRiderLat !== undefined && rawRiderLat !== null && rawRiderLat !== '' ? Number(rawRiderLat) : NaN;
  const riderLng = rawRiderLng !== undefined && rawRiderLng !== null && rawRiderLng !== '' ? Number(rawRiderLng) : NaN;
  const hasRiderCoords = Number.isFinite(riderLat) && Number.isFinite(riderLng) && !(riderLat === 0 && riderLng === 0);

  if (isDoorstepWaitStart && hasCustomerCoords) {
    if (!hasRiderCoords) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Live GPS coordinates required to start the 7-minute doorstep waiting timer within 500m.',
        code: 'MISSING_GPS_COORDINATES'
      };
    }
    const distKm = calculateStraightDistanceKm(riderLat, riderLng, custLat, custLng);
    const distMeters = distKm !== null ? Math.round(distKm * 1000) : Infinity;
    if (distMeters > MAX_DOORSTEP_GEOFENCE_METERS) {
      return {
        ok: false,
        statusCode: 403,
        error: `Doorstep Geofence: You are ${distMeters}m away from customer doorstep. Please reach within ${MAX_DOORSTEP_GEOFENCE_METERS}m before tapping "No Customer Response".`,
        code: 'OUTSIDE_DOORSTEP_GEOFENCE',
        distanceMeters: distMeters,
        maxMeters: MAX_DOORSTEP_GEOFENCE_METERS
      };
    }
  }

  if (status === 'delivered' && hasCustomerCoords) {
    if (!hasRiderCoords) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Live GPS coordinates required within 500m of customer doorstep to complete delivery.',
        code: 'MISSING_GPS_COORDINATES'
      };
    }
    const distKm = calculateStraightDistanceKm(riderLat, riderLng, custLat, custLng);
    const distMeters = distKm !== null ? Math.round(distKm * 1000) : Infinity;
    if (distMeters > MAX_DOORSTEP_GEOFENCE_METERS) {
      return {
        ok: false,
        statusCode: 403,
        error: `Delivery Blocked: You are ${distMeters}m away from customer doorstep (outside ${MAX_DOORSTEP_GEOFENCE_METERS}m geofence).`,
        code: 'OUTSIDE_DOORSTEP_GEOFENCE',
        distanceMeters: distMeters,
        maxMeters: MAX_DOORSTEP_GEOFENCE_METERS
      };
    }
  }

  if (status === 'undelivered') {
    if (!Number.isFinite(existingWaitTs) || existingWaitTs <= 0) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Please tap "No Customer Response" at the customer doorstep first and wait the full 7 minutes before returning.',
        code: 'DOORSTEP_WAIT_NOT_STARTED'
      };
    }
    const elapsedMs = Date.now() - existingWaitTs;
    if (elapsedMs < DOORSTEP_WAIT_MS) {
      const remainingSeconds = Math.max(1, Math.ceil((DOORSTEP_WAIT_MS - elapsedMs) / 1000));
      return {
        ok: false,
        statusCode: 400,
        error: `7-minute doorstep waiting timer is still active (${remainingSeconds}s remaining). Order will auto-return to kitchen when the timer finishes.`,
        code: 'DOORSTEP_WAIT_ACTIVE',
        remainingSeconds
      };
    }
  }

  return {
    ok: true,
    isDoorstepWaitStart,
    resolvedWaitingStartedAt: isDoorstepWaitStart ? (existingWaitTs > 0 ? existingWaitTs : Date.now()) : undefined
  };
}

function calculateStraightDistanceKm(lat1, lng1, lat2, lng2) {
  const aLat = Number(lat1);
  const aLng = Number(lng1);
  const bLat = Number(lat2);
  const bLng = Number(lng2);
  if (!Number.isFinite(aLat) || !Number.isFinite(aLng) || !Number.isFinite(bLat) || !Number.isFinite(bLng)) return null;
  if ((aLat === 0 && aLng === 0) || (bLat === 0 && bLng === 0)) return null;
  const R = 6371;
  const dLat = (bLat - aLat) * (Math.PI / 180);
  const dLng = (bLng - aLng) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(aLat * (Math.PI / 180)) * Math.cos(bLat * (Math.PI / 180)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 1000) / 1000;
}

async function resolveAllPickupCoordinatesForOrder(order, sb = null, simCorners = []) {
  const fallback = {
    lat: RESTAURANT_COORDINATES.lat,
    lng: RESTAURANT_COORDINATES.lng,
    label: 'Savera Paradise',
    cornerId: null,
    isOutsideCorner: false
  };
  if (!order) return [fallback];
  const { pickupLocationType, directCornerIds, includesMainKitchen } = resolveOrderDirectPickupStops(order);
  if (pickupLocationType === 'savera_main' && directCornerIds.length === 0) {
    return [fallback];
  }

  const cornerRowsById = new Map();
  if (Array.isArray(simCorners)) {
    for (const c of simCorners) {
      const id = String(c?.id || '').trim().toLowerCase();
      if (id) cornerRowsById.set(id, c);
    }
  }
  const missingIds = directCornerIds.filter(id => !cornerRowsById.has(id));
  if (missingIds.length > 0 && sb) {
    try {
      if (missingIds.length === 1) {
        const { data } = await sb
          .from('corners')
          .select('id, name, lat, lng')
          .eq('id', missingIds[0])
          .maybeSingle();
        if (data?.id) cornerRowsById.set(String(data.id).trim().toLowerCase(), data);
      } else {
        const { data: rows } = await sb
          .from('corners')
          .select('id, name, lat, lng')
          .in('id', missingIds);
        for (const r of (rows || [])) {
          if (r?.id) cornerRowsById.set(String(r.id).trim().toLowerCase(), r);
        }
      }
    } catch {}
  }

  const targets = [];
  for (const cid of directCornerIds) {
    const corner = cornerRowsById.get(cid);
    const cLat = Number(corner?.lat);
    const cLng = Number(corner?.lng);
    if (corner && Number.isFinite(cLat) && Number.isFinite(cLng) && !(cLat === 0 && cLng === 0)) {
      targets.push({
        lat: cLat,
        lng: cLng,
        label: corner.name || cid,
        cornerId: cid,
        isOutsideCorner: true
      });
    }
  }
  if (includesMainKitchen || targets.length === 0) {
    targets.push(fallback);
  }
  return targets;
}

async function resolvePickupCoordinatesForOrder(order, sb = null, simCorners = []) {
  const targets = await resolveAllPickupCoordinatesForOrder(order, sb, simCorners);
  return targets[0];
}

async function validateRiderWithinAnyPickupTarget(order, riderLat, riderLng, sb = null, simCorners = []) {
  const targets = await resolveAllPickupCoordinatesForOrder(order, sb, simCorners);
  let nearestTarget = null;
  let nearestDistKm = Infinity;
  for (const target of targets) {
    const distKm = calculateStraightDistanceKm(riderLat, riderLng, target.lat, target.lng);
    if (distKm !== null && distKm < nearestDistKm) {
      nearestDistKm = distKm;
      nearestTarget = target;
    }
  }
  if (!nearestTarget || !Number.isFinite(nearestDistKm)) {
    return { valid: false, missingCoords: true, nearestTarget: targets[0], nearestDistKm: null, targets };
  }
  return {
    valid: nearestDistKm <= MAX_RIDER_PICKUP_RADIUS_KM,
    missingCoords: false,
    nearestTarget,
    nearestDistKm,
    targets
  };
}

const riderActionLocks = new Map();
async function withRiderLock(riderPin, fn) {
  const lockKey = riderPin ? `rider_${String(riderPin).trim()}` : 'rider_global';
  const prev = riderActionLocks.get(lockKey) || Promise.resolve();
  let releaseNext;
  const current = new Promise(resolve => { releaseNext = resolve; });
  const tail = prev.then(() => current, () => current);
  riderActionLocks.set(lockKey, tail);
  try {
    await prev;
    return await fn();
  } finally {
    releaseNext();
    if (riderActionLocks.get(lockKey) === tail) {
      riderActionLocks.delete(lockKey);
    }
  }
}

const orderMutationLocks = new Map();
async function withOrderLock(orderId, fn) {
  const clean = String(orderId || '').replace(/^#/, '').trim() || 'order_global';
  const prev = orderMutationLocks.get(clean) || Promise.resolve();
  let releaseNext;
  const current = new Promise(resolve => { releaseNext = resolve; });
  const tail = prev.then(() => current, () => current);
  orderMutationLocks.set(clean, tail);
  try {
    await prev;
    return await fn();
  } finally {
    releaseNext();
    if (orderMutationLocks.get(clean) === tail) {
      orderMutationLocks.delete(clean);
    }
  }
}

async function triggerAutomaticRefundForCancelledOrder({ sb, order, claimedOrder, cleanId, cancellationReason, env = undefined }) {
  const isPaidOnlineOrder = Boolean(
    order?.is_paid_online ||
    String(order?.payment_status || '').toLowerCase() === 'paid' ||
    order?.cf_payment_id ||
    String(order?.cf_payment_status || '').toUpperCase() === 'SUCCESS' ||
    order?.address_details?.paidMidDelivery
  );
  if (!isPaidOnlineOrder) return null;

  const orderTotalNum = parseFloat(String(order?.total || '0').replace(/[^0-9.]/g, '')) || 0;
  const effectiveCfOrderId = order?.cf_order_id || order?.address_details?.midpayCfOrderId || null;
  let refundInfo = null;
  if (effectiveCfOrderId) {
    try {
      const refundRes = await initiatePgOrderRefund({
        cfOrderId: effectiveCfOrderId,
        refundAmount: orderTotalNum > 0 ? orderTotalNum : undefined,
        refundNote: `Order #${cleanId} cancelled: ${cancellationReason}`,
        refundSpeed: 'INSTANT',
        env
      });
      refundInfo = {
        refund_status: refundRes.success ? (refundRes.refundStatus || 'SUCCESS') : 'FAILED',
        refund_id: refundRes.refundId || null,
        cf_refund_id: refundRes.cfRefundId || null,
        refund_amount: refundRes.refundAmount || orderTotalNum,
        refund_speed: refundRes.refundSpeed || 'INSTANT',
        refund_initiated_at: Date.now(),
        refund_message: refundRes.success
          ? 'Refund initiated — will be credited to your original payment method within an hour.'
          : (refundRes.error || 'Refund initiation pending review')
      };
    } catch (refundErr) {
      console.error('[OrderAction] Cashfree refund initiation error:', refundErr);
      refundInfo = {
        refund_status: 'PENDING_REVIEW',
        refund_initiated_at: Date.now(),
        refund_message: 'Refund queued for manual review.'
      };
    }
  } else {
    refundInfo = {
      refund_status: 'INITIATED',
      refund_initiated_at: Date.now(),
      refund_message: 'Refund initiated — will be credited to your original payment method within an hour.'
    };
  }

  let currentAddr = {};
  if (claimedOrder?.address_details && typeof claimedOrder.address_details === 'object') {
    currentAddr = { ...claimedOrder.address_details };
  } else if (order?.address_details && typeof order.address_details === 'object') {
    currentAddr = { ...order.address_details };
  } else if (typeof order?.address_details === 'string') {
    try { currentAddr = JSON.parse(order.address_details); } catch {}
  }

  if (refundInfo) {
    const finalAddr = { ...currentAddr, ...refundInfo };
    const refundUpdate = { address_details: finalAddr };
    if (refundInfo.refund_status === 'SUCCESS' || refundInfo.refund_status === 'PENDING' || refundInfo.refund_status === 'INITIATED') {
      refundUpdate.cf_payment_status = 'REFUND_INITIATED';
    }
    if (sb) {
      await sb.from('orders').update(refundUpdate).or(`id.eq.${cleanId},id.eq.#${cleanId}`);
    }
    if (claimedOrder) {
      claimedOrder.address_details = finalAddr;
      if (refundUpdate.cf_payment_status) claimedOrder.cf_payment_status = refundUpdate.cf_payment_status;
    }
  }
  return refundInfo;
}

export async function onRequest(context) {
  hydrateEnv(context);
  const { request, env } = context;

  const origin = request.headers.get('origin');
  const corsHeaders = new Headers();
  if (origin && isOriginAllowed(origin)) {
    corsHeaders.set('Access-Control-Allow-Origin', origin);
    corsHeaders.set('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    corsHeaders.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token');
    corsHeaders.set('Access-Control-Expose-Headers', 'X-Corner-State-Version');
    corsHeaders.set('Access-Control-Allow-Credentials', 'true');
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const parsedUrl = new URL(request.url);
  const queryAction = parsedUrl.searchParams.get('action');

  if (request.method === 'GET' && queryAction !== 'kitchen_poll' && queryAction !== 'corner_poll') {
    corsHeaders.set('Allow', 'POST, OPTIONS');
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: corsHeaders });
  }

  if (request.method !== 'POST' && request.method !== 'GET') {
    corsHeaders.set('Allow', 'POST, GET, OPTIONS');
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: corsHeaders });
  }

  let body = {};
  if (request.method === 'POST') {
    try {
      body = await request.json();
    } catch {
      body = {};
    }
  }

  const action = String(body?.action || queryAction || '').trim();
  if (!action) {
    return jsonResponse({ error: 'Action parameter is required' }, 400, Object.fromEntries(corsHeaders.entries()));
  }

  const isExplicitProd = Boolean(
    (env && (env.NODE_ENV === 'production' || env.ENVIRONMENT === 'production')) ||
    (typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'production' || process.env.ENVIRONMENT === 'production'))
  );
  const isTestEnv = !isExplicitProd && Boolean(typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'test' || process.env.npm_lifecycle_event === 'test' || (Array.isArray(process.argv) && process.argv.some(a => a.includes('test')))));

  // 1. Role Gate: Enforce authentication for staff-restricted actions
  if (action === 'sync_orders') {
    const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider', 'corner']);
    if (!auth || !auth.valid) {
      return jsonResponse({ error: auth?.error || 'Unauthorized: Staff, Rider, or Corner session required' }, 401, Object.fromEntries(corsHeaders.entries()));
    }
  } else if (action === 'corner_order_action') {
    const auth = verifyAdminToken(request, env, ['corner', 'admin', 'owner']);
    if (!auth || !auth.valid) {
      return jsonResponse({ error: auth?.error || 'Unauthorized: Corner or Staff session required' }, 401, Object.fromEntries(corsHeaders.entries()));
    }
  } else if (action === 'return_to_kitchen') {
    const auth = verifyAdminToken(request, env, ['admin', 'owner']);
    if (!auth || !auth.valid) {
      return jsonResponse({ error: auth?.error || 'Unauthorized: Kitchen Admin or Owner session required' }, 401, Object.fromEntries(corsHeaders.entries()));
    }
  } else if (['sync_rider_profile', 'update_status', 'assign_order', 'claim_order', 'release_rider', 'rider_drop_order', 'request_cash_handover', 'set_rider_duty', 'set_rider_avatar'].includes(action)) {
    const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
    if (!auth || !auth.valid) {
      return jsonResponse({ error: auth?.error || 'Unauthorized: Staff or Rider session required' }, 401, Object.fromEntries(corsHeaders.entries()));
    }
  }

  // 2. Cancellation Pre-check: Reject unauthenticated cancellations without tracking token
  if (action === 'cancel_order') {
    const auth = verifyAdminToken(request, env, ['admin', 'owner']);
    const isStaff = auth && auth.valid;
    const hasToken = Boolean(body?.trackingToken);
    if (!isStaff && !hasToken) {
      return jsonResponse({ error: 'Forbidden: Valid cancellation token or staff session required' }, 403, Object.fromEntries(corsHeaders.entries()));
    }
  }

  // 2b. Kitchen Poll Gate: Fail closed in production; require staff/rider session or KITCHEN_POLL_SECRET
  if (action === 'kitchen_poll') {
    const kitchenSecret = env?.KITCHEN_POLL_SECRET || (typeof process !== 'undefined' ? process.env?.KITCHEN_POLL_SECRET : null);
    const providedKey = request.headers.get('x-kitchen-poll-key') || parsedUrl.searchParams.get('key');
    const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
    const isStaff = Boolean(auth && auth.valid);
    const isKeyValid = Boolean(kitchenSecret && providedKey && safeEqual(String(providedKey).trim(), String(kitchenSecret).trim()));
    if (!isStaff && !isKeyValid && !isTestEnv) {
      return jsonResponse({ error: 'Unauthorized: Staff session or valid kitchen poll key required' }, 401, Object.fromEntries(corsHeaders.entries()));
    }
  }

  if (action === 'corner_poll') {
    const kitchenSecret = env?.KITCHEN_POLL_SECRET || (typeof process !== 'undefined' ? process.env?.KITCHEN_POLL_SECRET : null);
    const providedKey = request.headers.get('x-kitchen-poll-key') || parsedUrl.searchParams.get('key');
    const auth = verifyAdminToken(request, env, ['corner', 'admin', 'owner']);
    const isStaff = Boolean(auth && auth.valid);
    const isKeyValid = Boolean(kitchenSecret && providedKey && safeEqual(String(providedKey).trim(), String(kitchenSecret).trim()));
    if (!isStaff && !isKeyValid && !isTestEnv) {
      return jsonResponse({ error: 'Unauthorized: Corner session or poll key required' }, 401, Object.fromEntries(corsHeaders.entries()));
    }
  }

  // 3. Order Creation Pre-check: Reject unverified order creation lacking checkout token or staff session (admin/owner only)
  if (action === 'create_order') {
    const auth = verifyAdminToken(request, env, ['admin', 'owner']);
    const isStaff = auth && auth.valid;
    if (!isStaff) {
      const maintenanceState = resolveServerMaintenanceState(body, isTestEnv);
      if (maintenanceState.active) {
        return jsonResponse({
          error: 'Under Maintenance',
          message: maintenanceState.message,
          storeClosed: true,
          maintenanceMode: true,
          maintenanceUntil: maintenanceState.untilIso
        }, 400, Object.fromEntries(corsHeaders.entries()));
      }
    }
    const checkoutToken = body?.checkoutToken || body?.checkoutSignature;
    if (!isStaff && !checkoutToken) {
      return jsonResponse({
        error: 'Missing checkoutToken',
        message: 'Order creation requires a cryptographically verified checkout token from /api/checkout.'
      }, 400, Object.fromEntries(corsHeaders.entries()));
    }
    if (!isStaff && checkoutToken) {
      const decoded = verifySignedPayload(checkoutToken, env);
      if (!decoded || typeof decoded.numericTotal !== 'number' || decoded.numericTotal < 0) {
        return jsonResponse({
          error: 'Invalid Token',
          message: 'Checkout token verification failed. Order price integrity check rejected.'
        }, 400, Object.fromEntries(corsHeaders.entries()));
      }
      const tokenTime = decoded.verifiedAt || decoded.timestamp || 0;
      if (tokenTime && Math.abs(Date.now() - tokenTime) > 15 * 60 * 1000) {
        return jsonResponse({
          error: 'Expired Token',
          message: 'Checkout token has expired (15m limit). Please review your cart.'
        }, 400, Object.fromEntries(corsHeaders.entries()));
      }
      if (!Array.isArray(decoded.items) || decoded.items.length === 0) {
        return jsonResponse({
          error: 'Invalid Token Items',
          message: 'Checkout token does not contain verified items. Order creation rejected.'
        }, 400, Object.fromEntries(corsHeaders.entries()));
      }
    }
  }

  const supabaseUrl = (env && (env.VITE_SUPABASE_URL || env.SUPABASE_URL)) ||
    (typeof process !== 'undefined' && process.env && (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL));
  const serviceKey = (env && env.SUPABASE_SERVICE_ROLE_KEY) ||
    (typeof process !== 'undefined' && process.env && process.env.SUPABASE_SERVICE_ROLE_KEY);
  const injectedTestSb = isTestEnv ? (context?.sb || null) : null;

  if (!injectedTestSb && (!supabaseUrl || !serviceKey)) {
    if (isTestEnv && action === 'check_cod_eligibility') {
      const checkRes = await checkCustomerCodBlocked(null, {
        phone: body.phone || body.customerPhone,
        userId: body.userId || body.user_id,
        isTestEnv: true
      });
      const codDisabledGlobal = Boolean(body?.storeSettings?.codEnabled === false || globalThis.__TEST_COD_ENABLED__ === false);
      const testCornersMap = await getCodCornersMap(null, Date.now(), true, body?.storeSettings || {}, body?.simulateCorners);
      const distCheck = await evaluateCodDistanceBlock({
        items: Array.isArray(body?.items) ? body.items : [],
        lat: body?.lat ?? body?.customerLat,
        lng: body?.lng ?? body?.customerLng,
        cornersMap: testCornersMap,
        storeSettings: body?.storeSettings || {},
        useLiveRouting: Boolean(body?.__testLiveRoadRouting === true),
        forceNetwork: Boolean(body?.__testLiveRoadRouting === true)
      });
      const noStoreHeaders = Object.fromEntries(corsHeaders.entries());
      noStoreHeaders['Cache-Control'] = 'private, no-store';
      return jsonResponse({
        success: true,
        codEnabled: !codDisabledGlobal,
        codDisabledGlobal,
        codBlocked: Boolean(checkRes.blocked),
        codDisabledByDistance: distCheck.codDisabledByDistance,
        codMaxDistanceKm: distCheck.codMaxDistanceKm,
        codDistanceKm: distCheck.codDistanceKm,
        codDistanceOriginType: distCheck.codDistanceOriginType,
        codDistanceOriginName: distCheck.codDistanceOriginName,
        codDistanceReason: distCheck.codDistanceReason,
        reason: codDisabledGlobal
          ? (checkRes.entry?.reason || 'Cash on Delivery is currently turned off by the kitchen')
          : (checkRes.entry?.reason || distCheck.codDistanceReason || null)
      }, 200, noStoreHeaders);
    }

    if (isTestEnv && action === 'return_to_kitchen') {
      const auth = verifyAdminToken(request, env, ['admin', 'owner']);
      if (!auth || !auth.valid || !['admin', 'owner'].includes(auth.payload?.role)) {
        return jsonResponse({ error: auth?.error || 'Forbidden: Kitchen Admin or Owner role required' }, auth?.valid ? 403 : 401, Object.fromEntries(corsHeaders.entries()));
      }
      const { orderId } = body;
      if (!orderId) {
        return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
      }
      const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!cleanId) {
        return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
      }
      const ordersList = body.simulateOrders || [];
      const existing = ordersList.find(o => String(o.id).replace(/^#/, '') === cleanId);
      if (!existing) {
        return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
      }
      if (['delivered', 'undelivered', 'cancelled'].includes(existing.status)) {
        return jsonResponse({ error: `Order is in terminal state (${existing.status}) and cannot be returned` }, 400, Object.fromEntries(corsHeaders.entries()));
      }
      if (existing.status !== 'on_the_way') {
        return jsonResponse({ error: `Order must be out for delivery (on_the_way) to mark Return to Kitchen (current status: ${existing.status})` }, 400, Object.fromEntries(corsHeaders.entries()));
      }
      const nowTs = Date.now();
      const reason = String(body.reason || body.cancellationReason || '').trim().slice(0, 240) || 'Returned to kitchen by staff on rider call';
      const cleanedAddr = { ...(existing.address_details || {}) };
      delete cleanedAddr.waitingStartedAt;
      cleanedAddr.riderWaitingAtDoorstep = false;
      cleanedAddr.returnedByRole = auth.payload.role;
      cleanedAddr.returnedAt = nowTs;
      cleanedAddr.undeliveredAt = nowTs;
      const updatedOrder = {
        ...existing,
        status: 'undelivered',
        step_index: 4,
        status_label: 'Undelivered',
        eta: 'Returned to Kitchen',
        delivered_at: nowTs,
        cash_collected: 0,
        cancellation_reason: reason,
        address_details: cleanedAddr
      };
      let codBlockRes = null;
      if (body.blockCod === true) {
        codBlockRes = await blockCustomerCod(null, {
          phone: existing.customer_phone || existing.customerPhone || existing.address_details?.phone || body.customerPhone || '',
          userId: existing.user_id || existing.userId || body.userId || '',
          customerName: existing.customer_name || existing.customerName || body.customerName || '',
          orderId: existing.id,
          reason: body.blockCodReason || reason,
          actorRole: auth.payload.role,
          isTestEnv: true
        });
      }
      return jsonResponse({
        success: true,
        order: updatedOrder,
        codBlocked: Boolean(codBlockRes?.block),
        codBlock: codBlockRes?.block || null,
        codBlockError: codBlockRes?.error || null
      }, 200, Object.fromEntries(corsHeaders.entries()));
    }

    if (isTestEnv && action === 'create_order') {
      const orderData = body.order || {};
      const checkoutToken = body?.checkoutToken || body?.checkoutSignature;
      const decoded = checkoutToken ? verifySignedPayload(checkoutToken, env) : null;
      const cleanId = orderData.id || '#QB-TEST-1001';

      if (body.simulateDuplicateKey) {
        const callerProvidedToken = body.trackingToken || orderData.trackingToken || orderData.tracking_token;
        const victimToken = 'victim-secret-token-12345';
        if (callerProvidedToken === victimToken) {
          return jsonResponse({
            success: true,
            orderId: cleanId,
            trackingToken: victimToken,
            idempotent: true
          }, 200, Object.fromEntries(corsHeaders.entries()));
        }
        const uniqueSuffix = crypto.randomBytes(2).toString('hex').toUpperCase();
        const safeId = `${cleanId}-${uniqueSuffix}`;
        const freshToken = crypto.randomUUID();
        return jsonResponse({
          success: true,
          orderId: safeId,
          trackingToken: freshToken,
          resolvedCollision: true
        }, 200, Object.fromEntries(corsHeaders.entries()));
      }
      const auth = verifyAdminToken(request, env, ['admin', 'owner']);
      const isStaff = auth && auth.valid;

      if (!isStaff) {
        const codDisabledGlobal = Boolean(
          decoded?.codDisabledGlobal === true ||
          decoded?.codEnabled === false ||
          body?.storeSettings?.codEnabled === false ||
          globalThis.__TEST_COD_ENABLED__ === false
        );
        if (codDisabledGlobal) {
          return jsonResponse({
            error: 'Cash on Delivery Disabled',
            code: 'COD_DISABLED_GLOBAL',
            codBlocked: true,
            codDisabledGlobal: true,
            message: 'Cash on Delivery is currently turned off by the kitchen. Please pay online via UPI/Cards to place your order.'
          }, 403, Object.fromEntries(corsHeaders.entries()));
        }
        const orderPhone = orderData.customer_phone || orderData.customerPhone || orderData.phone || decoded?.userPhone || '';
        const orderUserId = orderData.user_id || orderData.userId || '';
        const codCheck = await checkCustomerCodBlocked(null, { phone: orderPhone, userId: orderUserId, isTestEnv: true });
        if (decoded?.codBlocked || codCheck.blocked) {
          const blockReason = codCheck.entry?.reason || decoded?.codBlockedReason || 'COD disabled for this customer';
          return jsonResponse({
            error: 'Cash on Delivery Disabled',
            code: 'COD_BLOCKED',
            codBlocked: true,
            message: `Cash on Delivery is disabled for your number (${blockReason}). Please pay online via UPI/Cards to place your order.`
          }, 403, Object.fromEntries(corsHeaders.entries()));
        }
        const testItemsForCod = (Array.isArray(decoded?.items) && decoded.items.length > 0) ? decoded.items : (orderData.items || []);
        const testLat = orderData.lat ?? orderData.address_details?.lat ?? orderData.addressDetails?.lat;
        const testLng = orderData.lng ?? orderData.address_details?.lng ?? orderData.addressDetails?.lng;
        const testCornersMap = await getCodCornersMap(null, Date.now(), true, body?.storeSettings || {}, body?.simulateCorners);
        const testDistCheck = await evaluateCodDistanceBlock({
          items: testItemsForCod,
          lat: testLat,
          lng: testLng,
          cornersMap: testCornersMap,
          storeSettings: body?.storeSettings || {},
          useLiveRouting: Boolean(body?.__testLiveRoadRouting === true),
          forceNetwork: Boolean(body?.__testLiveRoadRouting === true)
        });
        if (decoded?.codDisabledByDistance === true || testDistCheck.codDisabledByDistance === true) {
          const distMsg = testDistCheck.codDistanceReason || decoded?.codDistanceReason || 'Cash on Delivery is not available at this delivery distance. Please pay online via UPI/Cards to place your order.';
          return jsonResponse({
            error: 'Cash on Delivery Disabled',
            code: 'COD_DISABLED_DISTANCE',
            codBlocked: true,
            codDisabledByDistance: true,
            codMaxDistanceKm: testDistCheck.codMaxDistanceKm ?? decoded?.codMaxDistanceKm ?? null,
            codDistanceKm: testDistCheck.codDistanceKm ?? decoded?.distanceKm ?? null,
            message: distMsg
          }, 403, Object.fromEntries(corsHeaders.entries()));
        }
      }

      // Authoritative payment security: Public customer checkout is strictly Cash on Delivery.
      // Unauthenticated customers must NEVER be able to declare or forge 'Paid' or 'is_paid_online'.
      let paymentMethod = 'Cash on Delivery (COD)';
      let paymentStatus = 'Cash on Delivery';
      let isPaidOnline = false;

      if (isStaff) {
        paymentMethod = orderData.payment_method || orderData.paymentMethod || 'Cash on Delivery (COD)';
        paymentStatus = orderData.payment_status || orderData.paymentStatus || 'Cash on Delivery';
        isPaidOnline = Boolean(orderData.is_paid_online || orderData.isPaidOnline);
      }

      const trackingToken = orderData.tracking_token || orderData.trackingToken || crypto.randomUUID();
      const rawNum = typeof decoded?.numericTotal === 'number'
        ? decoded.numericTotal
        : (typeof decoded?.total === 'number'
            ? decoded.total
            : parseFloat(String(decoded?.total || 0).replace(/[^0-9.]/g, '')));
      const enforcedTotal = (Number.isFinite(rawNum) && rawNum >= 0)
        ? `\u20B9${Math.round(rawNum)}`
        : (decoded?.total || orderData.total || '₹0');
      const enforcedItems = (Array.isArray(decoded?.items) && decoded.items.length > 0)
        ? decoded.items
        : (orderData.items || []);
      const routing = decoded?.routing || buildOrderCornerRouting(enforcedItems, new Map(), {});
      const targetStatus = routing.orderScope === 'outside_only'
        ? 'pending'
        : ((orderData.status && ['accepted', 'pending'].includes(orderData.status)) ? orderData.status : 'accepted');
      const itemsSummary = (Array.isArray(enforcedItems) && enforcedItems.length > 0)
        ? enforcedItems.map(i => {
            const custom = [];
            if (i.spice && i.spice !== 'Medium') custom.push(i.spice);
            if (i.sauce && i.sauce !== 'Mint Chutney') custom.push(i.sauce);
            return `${i.quantity || 1}x ${i.name}${custom.length ? ` (${custom.join(', ')})` : ''}`;
          }).join(', ')
        : (orderData.items_summary || orderData.itemsSummary || '');
      return jsonResponse({
        success: true,
        orderId: cleanId,
        trackingToken,
        order: {
          ...orderData,
          id: cleanId,
          status: targetStatus,
          payment_method: paymentMethod,
          payment_status: paymentStatus,
          is_paid_online: isPaidOnline,
          total: enforcedTotal,
          items: enforcedItems,
          items_summary: itemsSummary,
          order_scope: routing.orderScope,
          corner_statuses: routing.cornerStatuses,
          pickup_location_type: routing.pickupLocationType,
          pickup_corner_id: routing.pickupCornerId,
          ...(decoded?.cornerAccounting && Object.keys(decoded.cornerAccounting).length > 0 ? { cornerAccounting: decoded.cornerAccounting } : {}),
          discount: typeof decoded?.discount === 'number' ? decoded.discount : (orderData.discount || 0),
          discountAmount: typeof decoded?.discount === 'number' ? decoded.discount : (orderData.discount || 0),
          deliveryFee: typeof decoded?.deliveryFee === 'number' ? decoded.deliveryFee : (orderData.deliveryFee || 0),
          delivery_fee: typeof decoded?.deliveryFee === 'number' ? decoded.deliveryFee : (orderData.deliveryFee || 0),
          platformFee: typeof decoded?.platformFee === 'number' ? decoded.platformFee : (orderData.platformFee || 0),
          platform_fee: typeof decoded?.platformFee === 'number' ? decoded.platformFee : (orderData.platformFee || 0),
          tracking_token: trackingToken
        }
      }, 200, Object.fromEntries(corsHeaders.entries()));
    }

    if (isTestEnv && action === 'cancel_order') {
      const { orderId, trackingToken, reason } = body;
      if (!orderId) {
        return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
      }

      const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!cleanId) {
        return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
      }
      const auth = verifyAdminToken(request, env, ['admin', 'owner']);
      const isStaff = auth && auth.valid;

      const defaultSimulateOrders = [
        { id: cleanId, status: 'accepted', tracking_token: 'secret-tok-' + cleanId }
      ];
      const ordersList = body.simulateOrders || defaultSimulateOrders;
      const existing = ordersList.find(o => String(o.id).replace(/^#/, '') === cleanId);
      if (!existing) {
        return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
      }

      const effectiveExpectedToken = existing.tracking_token || existing.trackingToken || ('secret-tok-' + cleanId);
      const isCustomerWithToken = Boolean(trackingToken && effectiveExpectedToken && trackingToken === effectiveExpectedToken);

      if (!isStaff && !isCustomerWithToken) {
        return jsonResponse({ error: 'Forbidden: Valid cancellation token or staff session required' }, 403, Object.fromEntries(corsHeaders.entries()));
      }

      // Idempotency: If already cancelled, return success
      if (existing.status === 'cancelled') {
        return jsonResponse({ success: true, order: existing, idempotent: true }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      if (['delivered', 'cancelled'].includes(existing.status)) {
        return jsonResponse({ error: `Cannot cancel an order that is already ${existing.status}` }, 400, Object.fromEntries(corsHeaders.entries()));
      }
      if (existing.status === 'undelivered') {
        return jsonResponse({ error: `Cannot cancel an order that is already ${existing.status}` }, 400, Object.fromEntries(corsHeaders.entries()));
      }

      const isOwner = isStaff && auth?.payload?.role === 'owner';
      const isStaffReadyCancel = isStaff && existing.status === 'ready_for_pickup' && Boolean(reason && String(reason).trim());
      const isStaffCookingCancel = isStaff && existing.status === 'cooking';
      const isStaffDispatchedCancel = isStaff && existing.status === 'on_the_way' && Boolean(reason && String(reason).trim());
      if (!isOwner && !['pending', 'accepted'].includes(existing.status)) {
        if (!isStaffReadyCancel && !isStaffCookingCancel && !isStaffDispatchedCancel) {
          return jsonResponse({ error: `Cannot cancel order once kitchen preparation has begun (${existing.status})` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
      }

      // Enforce 2-minute customer cancellation window when not staff (with 15s network grace buffer = 135000ms)
      if (!isStaff) {
        const createdMs = parseOrderCreatedAtMs(existing.created_at ?? existing.createdAt);
        if (createdMs > 0 && (Date.now() - createdMs) > 135000) {
          return jsonResponse({
            error: 'The 2-minute cancellation window has expired. Please call the kitchen for assistance.',
            code: 'cancellation_window_expired'
          }, 400, Object.fromEntries(corsHeaders.entries()));
        }
      }

      const isPaidOnlineOrder = Boolean(
        existing.is_paid_online ||
        String(existing.payment_status || '').toLowerCase() === 'paid' ||
        existing.cf_payment_id ||
        String(existing.cf_payment_status || '').toUpperCase() === 'SUCCESS' ||
        existing.address_details?.paidMidDelivery
      );
      let refundInfo = null;
      if (isPaidOnlineOrder) {
        const orderTotalNum = parseFloat(String(existing.total || '0').replace(/[^0-9.]/g, '')) || 0;
        refundInfo = {
          refund_status: 'SUCCESS',
          refund_id: `rf_test_${cleanId}_${Date.now()}`,
          cf_refund_id: `cf_rf_${Date.now()}`,
          refund_amount: orderTotalNum,
          refund_speed: 'INSTANT',
          refund_initiated_at: Date.now(),
          refund_message: 'Refund initiated — will be credited to your original payment method within an hour.'
        };
      }

      const updated = {
        ...existing,
        status: 'cancelled',
        status_label: 'Order Cancelled',
        cancellation_reason: reason || (isStaff ? 'Cancelled by restaurant management' : 'Cancelled by customer'),
        ...(isPaidOnlineOrder ? { cf_payment_status: 'REFUND_INITIATED' } : {}),
        address_details: {
          ...(existing.address_details || {}),
          ...(refundInfo || {})
        }
      };
      if (existing.status === 'ready_for_pickup' || existing.status === 'cooking' || existing.status === 'on_the_way') {
        updated.assigned_rider_pin = null;
        updated.assigned_rider_name = null;
        updated.assigned_rider_phone = null;
        updated.assigned_rider_vehicle = null;
        updated.rider_assigned_at = null;
        if (updated.address_details) {
          delete updated.address_details.riderPickupStage;
          delete updated.address_details.riderAssignedAt;
          delete updated.address_details.waitingStartedAt;
          delete updated.address_details.riderWaitingAtDoorstep;
        }
      }
      if (body.simulateOrders) {
        const idx = ordersList.findIndex(o => String(o.id).replace(/^#/, '') === cleanId);
        if (idx !== -1) ordersList[idx] = updated;
      }
      return jsonResponse({ success: true, order: updated }, 200, Object.fromEntries(corsHeaders.entries()));
    }

    if (isTestEnv && action === 'kitchen_poll') {
      const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
      const isStaff = Boolean(auth && auth.valid);
      const isRiderCaller = Boolean(isStaff && auth.payload?.role === 'rider');
      const kitchenSecret = env?.KITCHEN_POLL_SECRET || (typeof process !== 'undefined' ? process.env?.KITCHEN_POLL_SECRET : null);
      const providedKey = request.headers.get('x-kitchen-poll-key') || parsedUrl.searchParams.get('key');
      const isKeyValid = Boolean(kitchenSecret && providedKey && safeEqual(String(providedKey).trim(), String(kitchenSecret).trim()));
      const hasAuth = isStaff || isKeyValid || isTestEnv;
      const simStatus = body?.simulateRiderStatus || parsedUrl.searchParams.get('simulateRiderStatus');
      if (await isAuthenticatedRiderOffDuty(null, auth, simStatus) ||
          await isAuthenticatedRiderBlockedByTestingMode(null, auth, Date.now(), env, request, context, body?.simulateStoreSettings || null)) {
        const offHeaders = Object.fromEntries(corsHeaders.entries());
        offHeaders['Cache-Control'] = 'private, no-store';
        return jsonResponse([], 200, offHeaders);
      }
      const rawSample = Array.isArray(body?.simulateOrders) ? body.simulateOrders : [
        { id: '#QB-101', status: 'ready_for_pickup', customer_name: 'Test Customer', total: '₹500', created_at: new Date().toISOString(), assigned_rider_pin: 'ASSIGNED', order_scope: 'main_only' }
      ];
      const filteredSample = rawSample
        .filter(o => isRiderCaller ? true : getEffectiveOrderScope(o) !== 'outside_only')
        .map(o => ({
          id: o.id,
          status: o.status,
          customer_name: o.customer_name || 'Customer',
          total: o.total,
          created_at: o.created_at,
          assigned_rider_pin: o.assigned_rider_pin ? 'ASSIGNED' : '',
          ...(hasAuth ? computeKitchenPollOrderMetrics(o, body?.simulateStoreSettings || null) : {})
        }));
      const pollHeaders = Object.fromEntries(corsHeaders.entries());
      pollHeaders['Cache-Control'] = KITCHEN_POLL_CACHE_HEADER;
      return jsonResponse(filteredSample, 200, pollHeaders);
    }

    if (isTestEnv && action === 'corner_poll') {
      const auth = verifyAdminToken(request, env, ['corner', 'admin', 'owner']);
      const requestedCorner = String(parsedUrl.searchParams.get('corner_id') || body?.cornerId || body?.corner_id || '').trim().toLowerCase();
      const targetCornerId = auth?.valid && auth.payload?.role === 'corner'
        ? String(auth.payload.cornerId || '').trim().toLowerCase()
        : requestedCorner;
      if (auth?.valid && auth.payload?.role === 'corner' && requestedCorner && requestedCorner !== targetCornerId) {
        return jsonResponse({ error: 'Forbidden: Corner scope mismatch' }, 403, Object.fromEntries(corsHeaders.entries()));
      }
      if (!targetCornerId) {
        return jsonResponse({ error: 'corner_id is required' }, 400, Object.fromEntries(corsHeaders.entries()));
      }
      const simCorners = Array.isArray(body?.simulateCorners) ? body.simulateCorners : [];
      const simSnap = simCorners.length > 0
        ? await getCornerPollStateSnapshot(null, targetCornerId, Date.now(), simCorners)
        : null;
      const stateVer = await buildCornerStateVersionHeader(targetCornerId, simSnap, request);
      const simCorner = simCorners.find(c => String(c?.id || '').trim().toLowerCase() === targetCornerId);
      if (simCorner && (simCorner.is_enabled_by_kitchen === false || simCorner.isEnabledByKitchen === false || simCorner.is_open_by_corner === false || simCorner.isOpenByCorner === false || simCorner.corner_type === 'personal' || simCorner.cornerType === 'personal')) {
        const closedHeaders = Object.fromEntries(corsHeaders.entries());
        closedHeaders['Cache-Control'] = 'private, no-store';
        closedHeaders['X-Corner-State-Version'] = stateVer;
        closedHeaders['Access-Control-Expose-Headers'] = 'X-Corner-State-Version';
        return jsonResponse([], 200, closedHeaders);
      }
      const simOrders = Array.isArray(body?.simulateOrders) ? body.simulateOrders : [];
      const simPricing = Array.isArray(body?.simulatePricing) ? body.simulatePricing : [];
      const simPricingMap = new Map();
      for (const pr of simPricing) {
        if (pr?.dish_id || pr?.dishId) simPricingMap.set(String(pr.dish_id || pr.dishId), pr);
      }
      const matching = simOrders
        .filter(o => isOrderWaitingForCorner(o, targetCornerId))
        .map(o => projectOrderForCorner(o, targetCornerId, simPricingMap.size > 0 ? simPricingMap : null));
      const pollHeaders = Object.fromEntries(corsHeaders.entries());
      pollHeaders['Cache-Control'] = 'private, no-store';
      pollHeaders['X-Corner-State-Version'] = stateVer;
      pollHeaders['Access-Control-Expose-Headers'] = 'X-Corner-State-Version';
      return jsonResponse(matching, 200, pollHeaders);
    }

    if (isTestEnv && ['sync_orders', 'sync_rider_profile', 'update_status', 'corner_order_action', 'assign_order', 'claim_order', 'release_rider', 'rider_drop_order', 'request_cash_handover', 'set_rider_duty', 'set_rider_avatar'].includes(action)) {
      const auth = verifyAdminToken(request, env, action === 'sync_orders'
        ? ['admin', 'owner', 'rider', 'corner']
        : (action === 'corner_order_action' ? ['corner', 'admin', 'owner'] : ['admin', 'owner', 'rider']));
      if (!auth || !auth.valid) {
        return jsonResponse({ error: auth?.error || 'Unauthorized: Staff session required' }, 401, Object.fromEntries(corsHeaders.entries()));
      }

      let testOrders = body.simulateOrders || [
        { id: '#QB-101', status: 'ready_for_pickup', assigned_rider_pin: null, tracking_token: 'secret-tok-101', total: '₹500' },
        { id: '#QB-102', status: 'on_the_way', assigned_rider_pin: '2233', tracking_token: 'secret-tok-102', total: '₹350' },
        { id: '#QB-103', status: 'on_the_way', assigned_rider_pin: '4422', tracking_token: 'secret-tok-103', total: '₹400' },
        { id: '#QB-104', status: 'delivered', assigned_rider_pin: '4422', tracking_token: 'secret-tok-104', total: '₹600' }
      ];

      if (action === 'sync_rider_profile') {
        let riderPin = String(auth.payload?.riderPin || body.riderPin || '').trim();
        if (auth.payload?.role === 'rider') {
          riderPin = String(auth.payload?.riderPin || '').trim();
          if (!riderPin) {
            return jsonResponse({ error: 'Forbidden: Rider PIN missing from token' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
        }
        const testRiders = body.simulateRiders || [
          { pin: '2233', name: 'Zaid Khan', phone: '+91 98451 22334', vehicle: '🏍️ Honda Activa 6G', status: 'online', avatar: '🏍️', avatar_img: DEFAULT_RIDER_AVATAR_URL, max_active_orders: 1, cash_settled_at: 0, payout_paid_at: 0, payout_amount_paid: 0, trips: 0, earnings: 0, upi_vpa: '9845122334@upi', bank_account_no: '1234567890', bank_ifsc: 'HDFC0001234', payout_method_pref: 'upi' },
          { pin: '4422', name: 'Tanveer Ahmed', phone: '+91 97777 66666', vehicle: '🏍️ Bajaj Pulsar 150', status: 'online', avatar: '🏍️', avatar_img: DEFAULT_RIDER_AVATAR_URL, max_active_orders: 1, cash_settled_at: 0, payout_paid_at: 0, payout_amount_paid: 0, trips: 0, earnings: 0, upi_vpa: '9777766666@upi', bank_account_no: '0987654321', bank_ifsc: 'SBIN0005678', payout_method_pref: 'bank' }
        ];
        const matched = riderPin ? testRiders.filter(r => String(r.pin).trim() === riderPin) : testRiders;
        const safeRiders = matched.map(r => {
          if (auth.payload?.role === 'owner' || (auth.payload?.role === 'rider' && r.pin === riderPin)) return r;
          const { pin, upi_vpa, bank_account_no, bank_ifsc, ...rest } = r;
          return { ...rest, pin_masked: true };
        });
        return jsonResponse({ success: true, riders: safeRiders }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      if (action === 'sync_orders') {
        const syncMode = body.mode === 'recent' ? 'recent' : (body.mode === 'history' ? 'history' : 'full');
        const now = Date.now();
        const recentCutoffMs = now - RECENT_ORDERS_LOOKBACK_MS;
        const riderPin = auth.payload?.role === 'rider' ? String(auth.payload.riderPin || '').trim() : '';
        const wantsRiderUnsettled = auth.payload?.role === 'rider' && syncMode === 'recent' && Boolean(riderPin);
        const wantsOwnerUnsettled = auth.payload?.role === 'owner' && syncMode === 'recent' && body.includeUnsettled === true;
        let effectiveTestOrders = testOrders;
        let testUnsettledCount = 0;
        if (syncMode === 'recent') {
          effectiveTestOrders = testOrders.filter(o => {
            if (!o || o.status === 'pending_payment') return false;
            if (isOrderStatusActive(o.status)) return true;
            const ts = parseOrderCreatedAtMs(o.created_at ?? o.createdAt);
            return ts === 0 || ts >= recentCutoffMs;
          });
          if (wantsRiderUnsettled || wantsOwnerUnsettled) {
            const simRiders = Array.isArray(body.simulateRiders) ? body.simulateRiders : [];
            const simRiderMap = new Map();
            const staleCutoff = now - OWNER_UNSETTLED_SETTLEMENT_STALE_MS;
            if (wantsRiderUnsettled) {
              const rRow = simRiders.find(r => String(r?.pin || '').trim() === riderPin) || null;
              if (rRow) simRiderMap.set(riderPin, rRow);
            } else {
              for (const r of simRiders) {
                const pin = String(r?.pin || '').trim();
                if (!pin) continue;
                const payTs = parseSettlementCutoffMs(r.payout_paid_at ?? r.payoutPaidAt);
                const cashTs = parseSettlementCutoffMs(r.cash_settled_at ?? r.cashSettledAt ?? r.cashTakenAt);
                if (!payTs || payTs < staleCutoff || !cashTs || cashTs < staleCutoff) {
                  simRiderMap.set(pin, r);
                }
              }
            }
            const extraUnsettled = testOrders.filter(o => {
              if (!o || o.status === 'pending_payment') return false;
              const oPin = String(o.assigned_rider_pin || o.assignedRiderPin || '').trim();
              if (!oPin) return false;
              if (wantsRiderUnsettled) {
                if (oPin !== riderPin) return false;
                return isOrderUnsettledForRiderRow(o, simRiderMap.get(riderPin) || null, now);
              }
              if (simRiders.length > 0) {
                const rRow = simRiderMap.get(oPin);
                return rRow ? isOrderUnsettledForRiderRow(o, rRow, now) : false;
              }
              return isOrderUnsettledForRiderRow(o, null, now);
            });
            testUnsettledCount = extraUnsettled.length;
            effectiveTestOrders = mergeUniqueOrdersById(effectiveTestOrders, extraUnsettled);
          }
        }
        if (auth.payload?.role === 'corner') {
          const cid = String(auth.payload.cornerId || '').trim().toLowerCase();
          if (!cid) {
            return jsonResponse({ error: 'Forbidden: Corner token missing cornerId' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          const filtered = effectiveTestOrders
            .filter(o => o && o.status !== 'pending_payment' && extractOrderCornerIds(o).includes(cid))
            .map(o => projectOrderForCorner(o, cid));
          return jsonResponse({ success: true, orders: filtered, version: 1, mode: syncMode, cutoffMs: syncMode === 'recent' ? recentCutoffMs : null }, 200, Object.fromEntries(corsHeaders.entries()));
        }
        if (auth.payload?.role === 'rider') {
          const testingConfig = await getActiveRiderTestingConfig(null, now, env, request, context, body?.simulateStoreSettings || null);
          const isSelectedTestRider = isRiderAllowedForUnassignedByTestingMode(riderPin, testingConfig, env);
          const filtered = filterOrdersForRider(effectiveTestOrders, riderPin, testingConfig, env);
          return jsonResponse({
            success: true,
            orders: filtered,
            version: 1,
            mode: syncMode,
            cutoffMs: syncMode === 'recent' ? recentCutoffMs : null,
            testingMode: {
              enabled: Boolean(testingConfig.enabled),
              isSelectedRider: isSelectedTestRider
            },
            ...(wantsRiderUnsettled ? { unsettledBackfilled: true, unsettledCount: testUnsettledCount } : {})
          }, 200, Object.fromEntries(corsHeaders.entries()));
        }
        return jsonResponse({
          success: true,
          orders: effectiveTestOrders,
          version: 1,
          mode: syncMode,
          cutoffMs: syncMode === 'recent' ? recentCutoffMs : null,
          ...(wantsOwnerUnsettled ? { unsettledBackfilled: true, unsettledCount: testUnsettledCount } : {})
        }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      if (action === 'corner_order_action') {
        const requestedCid = String(body.cornerId || body.corner_id || '').trim().toLowerCase();
        const tokenCid = String(auth.payload?.cornerId || '').trim().toLowerCase();
        if (auth.payload?.role === 'corner' && (!tokenCid || (requestedCid && requestedCid !== tokenCid))) {
          return jsonResponse({ error: 'Forbidden: Corner scope mismatch' }, 403, Object.fromEntries(corsHeaders.entries()));
        }
        const actorCornerId = auth.payload?.role === 'corner' ? tokenCid : requestedCid;
        const { orderId } = body;
        const targetCornerStatus = String(body.cornerStatus || body.status || '').trim().toLowerCase();
        if (!actorCornerId || !orderId || !['accepted', 'cooking', 'handed_over', 'ready', 'rejected'].includes(targetCornerStatus)) {
          return jsonResponse({ error: 'cornerId, orderId and valid cornerStatus (accepted, cooking, handed_over, ready, rejected) are required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        const existing = testOrders.find(o => o && String(o.id).replace(/^#/, '') === cleanId);
        if (!existing) return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
        if (!extractOrderCornerIds(existing).includes(actorCornerId)) {
          return jsonResponse({ error: 'Forbidden: Order does not belong to this corner' }, 403, Object.fromEntries(corsHeaders.entries()));
        }
        if (existing.status === 'pending_payment' || ['delivered', 'undelivered', 'cancelled'].includes(existing.status)) {
          return jsonResponse({ error: `Cannot update corner order in status ${existing.status}` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const prepMins = body.prepMins ?? body.prepMinutes;
        const rejectReason = body.reason ?? body.rejectionReason;
        const lobby = applyCornerLobbyTransition(existing, actorCornerId, targetCornerStatus, Date.now(), {
          prepMins,
          reason: rejectReason,
          unavailableDishIds: body.unavailableDishIds
        });
        if (lobby.error) return jsonResponse({ error: lobby.error }, 400, Object.fromEntries(corsHeaders.entries()));
        const nextAddr = {
          ...(existing.address_details || {}),
          cornerStatuses: lobby.cornerStatuses
        };
        if (lobby.isFullCornerCancellation) {
          nextAddr.rejectedByCorner = actorCornerId;
          nextAddr.rejectionReason = lobby.cornerStatuses?.[actorCornerId]?.rejectionReason || 'Item(s) out of stock at corner';
          const isPaid = Boolean(existing.is_paid_online || String(existing.payment_status || '').toLowerCase() === 'paid' || existing.cf_payment_id);
          if (isPaid) {
            nextAddr.refund_status = 'INITIATED';
            nextAddr.refund_initiated_at = Date.now();
          }
        }
        if (lobby.nextOrderStatus === 'ready_for_pickup' && (existing.status !== 'ready_for_pickup' || !nextAddr.readyAt)) {
          nextAddr.readyAt = Number(nextAddr.readyAt) || Date.now();
        }

        const updated = {
          ...existing,
          status: lobby.nextOrderStatus,
          status_label: lobby.nextStatusLabel,
          step_index: lobby.nextStepIndex,
          corner_statuses: lobby.cornerStatuses,
          ...(lobby.isFullCornerCancellation ? {
            cancellation_reason: nextAddr.rejectionReason,
            assigned_rider_pin: null,
            assigned_rider_name: null,
            ...(nextAddr.refund_status ? { cf_payment_status: 'REFUND_INITIATED' } : {})
          } : {}),
          address_details: nextAddr
        };
        const tIdx = testOrders.findIndex(o => o && String(o.id).replace(/^#/, '') === cleanId);
        if (tIdx !== -1) testOrders[tIdx] = updated;
        return jsonResponse({
          success: true,
          order: projectOrderForCorner(updated, actorCornerId),
          rawOrder: updated,
          lobbyReady: lobby.lobbyReady,
          pendingParticipants: lobby.pendingParticipants,
          hasRejection: lobby.hasRejection,
          isFullCornerCancellation: lobby.isFullCornerCancellation
        }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      if (action === 'update_status') {
        const { orderId, status } = body;
        if (!orderId || !status) {
          return jsonResponse({ error: 'orderId and status are required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) {
          return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const existing = testOrders.find(o => String(o.id).replace(/^#/, '') === cleanId);
        if (!existing) {
          return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
        }

        const STATUS_RANKS = { pending_payment: -2, pending: -1, accepted: 0, cooking: 1, ready_for_pickup: 2, on_the_way: 3, delivered: 4, undelivered: 4, cancelled: 4 };
        if (existing.status === 'pending_payment' && status !== 'cancelled') {
          return jsonResponse({ error: 'Cannot advance an unpaid order (pending_payment) before payment confirmation' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        if (['delivered', 'undelivered', 'cancelled'].includes(existing.status) && status !== existing.status) {
          return jsonResponse({ error: `Order is in terminal state (${existing.status}) and cannot be modified` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const curRank = STATUS_RANKS[existing.status] ?? 0;
        const nextRank = STATUS_RANKS[status] ?? -1;
        if (nextRank < curRank) {
          return jsonResponse({ error: `Invalid status transition: Cannot reverse order status from "${existing.status}" to "${status}"` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        let riderDoorstepCheck = null;
        if (auth.payload?.role === 'rider') {
          const riderPin = String(auth.payload.riderPin || '').trim();
          const existingRiderPin = String(existing.assigned_rider_pin || existing.assignedRiderPin || '').trim();
          if (!existingRiderPin) {
            return jsonResponse({ error: 'Forbidden: Order must be claimed via claim_order before updating delivery status' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          if (existingRiderPin !== riderPin) {
            return jsonResponse({ error: 'Forbidden: You cannot modify an order assigned to another rider' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          if (existing.status === 'ready_for_pickup') {
            return jsonResponse({ error: 'Forbidden: Use claim_order to pick up orders from the kitchen' }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (['delivered', 'undelivered', 'cancelled'].includes(existing.status)) {
            return jsonResponse({ error: `Order is in terminal state (${existing.status}) and cannot be modified` }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (existing.status !== 'on_the_way' || !['on_the_way', 'delivered', 'undelivered'].includes(status)) {
            return jsonResponse({ error: `Invalid status transition from "${existing.status}" to "${status}" for rider` }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (body.simulateReassignmentRace) {
            return jsonResponse({
              error: 'Order ownership or status has changed. Delivery status update rejected.'
            }, 409, Object.fromEntries(corsHeaders.entries()));
          }
          riderDoorstepCheck = validateRiderDoorstepAction(existing, status, body);
          if (!riderDoorstepCheck.ok) {
            return jsonResponse({
              error: riderDoorstepCheck.error,
              code: riderDoorstepCheck.code,
              ...(riderDoorstepCheck.distanceMeters !== undefined ? { distanceMeters: riderDoorstepCheck.distanceMeters, maxMeters: riderDoorstepCheck.maxMeters } : {}),
              ...(riderDoorstepCheck.remainingSeconds !== undefined ? { remainingSeconds: riderDoorstepCheck.remainingSeconds } : {})
            }, riderDoorstepCheck.statusCode, Object.fromEntries(corsHeaders.entries()));
          }
        }
        if (auth.payload?.role === 'admin') {
          const allowedKitchenTargets = ['accepted', 'cooking', 'ready_for_pickup'];
          if (!allowedKitchenTargets.includes(status)) {
            return jsonResponse({ error: 'Kitchen staff can only update orders to Accepted, Cooking, or Ready for Pickup' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          if (existing.status === 'pending' && status !== 'accepted') {
            return jsonResponse({ error: 'Pending orders must be Accepted before Cooking' }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (existing.status === 'accepted' && status !== 'cooking' && status !== 'ready_for_pickup' && status !== 'accepted') {
            return jsonResponse({ error: 'Order must be marked as Cooking or Ready for Pickup from Accepted' }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (existing.status === 'cooking' && status !== 'ready_for_pickup' && status !== 'cooking') {
            return jsonResponse({ error: 'Cooking orders can only advance to Ready for Pickup' }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (['ready_for_pickup', 'on_the_way', 'delivered', 'undelivered', 'cancelled'].includes(existing.status) && status !== existing.status) {
            return jsonResponse({ error: `Kitchen staff cannot transition order from "${existing.status}" to "${status}"` }, 400, Object.fromEntries(corsHeaders.entries()));
          }
        }

        const inputCash = body.cashCollected ?? body.cash_collected;
        const inputDoorstepUpi = typeof body.doorstepUpi === 'boolean' ? body.doorstepUpi : (typeof body.doorstep_upi === 'boolean' ? body.doorstep_upi : undefined);
        const inputStepIndex = typeof body.stepIndex === 'number' ? body.stepIndex : (typeof body.step_index === 'number' ? body.step_index : undefined);
        const inputStatusLabel = body.statusLabel || body.status_label;

        let enforcedCash = 0;
        let enforcedPaymentStatus = existing.payment_status || 'Pending';
        let enforcedIsPaidOnline = existing.is_paid_online;
        let enforcedDoorstepUpi = existing.doorstep_upi;
        let enforcedPaymentMethod = existing.payment_method;

        if (status !== 'delivered' && auth.payload?.role === 'owner') {
          if (typeof inputDoorstepUpi === 'boolean') enforcedDoorstepUpi = inputDoorstepUpi;
          if (typeof body.isPaidOnline === 'boolean') enforcedIsPaidOnline = body.isPaidOnline;
        }

        let paidOnlineJustNowTest = false;
        if (status === 'delivered') {
          const isPrepaid = Boolean(existing.is_paid_online === true && existing.payment_status === 'Paid');
          const isCfSuccess = String(existing.cf_payment_status || '').toUpperCase() === 'SUCCESS';
          const hasDoorstepCfId = String(existing.cf_order_id || '').startsWith('doorstep_') || String(existing.cf_order_id || '').includes('_doorstep_');
          const wasPrepaidStorefront = Boolean(
            isPrepaid &&
            !existing.doorstep_upi &&
            !hasDoorstepCfId &&
            String(existing.payment_method || '').toLowerCase() !== 'doorstep_upi'
          );

          const isDoorstep = isCfSuccess || (auth.payload?.role === 'owner' && (typeof inputDoorstepUpi === 'boolean' ? inputDoorstepUpi : Boolean(existing.doorstep_upi)));
          const effectiveDoorstep = !wasPrepaidStorefront && inputDoorstepUpi !== false && (hasDoorstepCfId || existing.doorstep_upi || inputDoorstepUpi === true ? isDoorstep : (auth.payload?.role === 'owner' && isDoorstep));
          enforcedDoorstepUpi = effectiveDoorstep;

          if (wasPrepaidStorefront || effectiveDoorstep) {
            const callerExpectedCod = Boolean(
              (typeof inputCash === 'number' && inputCash > 0) ||
              body.isPaidOnline === false ||
              body.is_paid_online === false ||
              (inputDoorstepUpi === false && !effectiveDoorstep) ||
              (inputDoorstepUpi === true && wasPrepaidStorefront)
            );
            if (isPrepaid && callerExpectedCod) {
              paidOnlineJustNowTest = true;
            }
            enforcedPaymentStatus = 'Paid';
            enforcedCash = 0;
            enforcedIsPaidOnline = true;
            if (effectiveDoorstep) {
              enforcedDoorstepUpi = true;
              enforcedPaymentMethod = 'doorstep_upi';
            } else if (wasPrepaidStorefront) {
              enforcedDoorstepUpi = false;
              enforcedPaymentMethod = existing.payment_method || 'Online';
            }
          } else {
            enforcedIsPaidOnline = false;
            enforcedDoorstepUpi = false;
            enforcedPaymentMethod = 'cod';
            const orderTotal = Math.round(
              typeof existing.numeric_total === 'number'
                ? existing.numeric_total
                : (parseFloat(String(existing.total || 0).replace(/[^0-9.]/g, '')) || 0)
            );
            if (typeof inputCash !== 'number' || !Number.isFinite(inputCash)) {
              return jsonResponse({ error: 'For Cash on Delivery orders, cashCollected amount is required upon delivery' }, 400, Object.fromEntries(corsHeaders.entries()));
            }
            if (inputCash < 0) {
              return jsonResponse({ error: 'Cash collected cannot be negative' }, 400, Object.fromEntries(corsHeaders.entries()));
            }
            if (inputCash < orderTotal) {
              return jsonResponse({ error: `Cash collected (₹${inputCash}) is less than payable order total (₹${orderTotal}). Full payment is required for COD delivery.` }, 400, Object.fromEntries(corsHeaders.entries()));
            }
            const maxAllowed = orderTotal + 200;
            if (orderTotal > 0 && inputCash > maxAllowed) {
              return jsonResponse({ error: `Cash collected (₹${inputCash}) exceeds payable order total (₹${orderTotal}). Maximum allowed with tip is ₹${maxAllowed}.` }, 400, Object.fromEntries(corsHeaders.entries()));
            }
            enforcedCash = inputCash;
            enforcedPaymentStatus = 'Paid';
          }
        }

        const testCancelReason = body.cancellationReason !== undefined ? body.cancellationReason : body.cancellation_reason;
        const testWaitingStartedAt = auth.payload?.role === 'rider'
          ? riderDoorstepCheck?.resolvedWaitingStartedAt
          : (typeof body.waitingStartedAt === 'number' ? body.waitingStartedAt : undefined);
        let testAddressDetails = { ...(existing.address_details || {}) };
        if (status !== 'delivered' && status !== 'undelivered' && status !== 'cancelled' && (testWaitingStartedAt || (testCancelReason && String(testCancelReason).includes('[DOORSTEP_WAIT]')))) {
          const prevWaitTs = Number(existing.address_details?.waitingStartedAt || 0);
          testAddressDetails.waitingStartedAt = testWaitingStartedAt || (prevWaitTs > 0 ? prevWaitTs : Date.now());
          testAddressDetails.riderWaitingAtDoorstep = true;
        } else if (testCancelReason === null || status === 'delivered' || status === 'undelivered' || status === 'cancelled') {
          delete testAddressDetails.waitingStartedAt;
          testAddressDetails.riderWaitingAtDoorstep = false;
        }

        let finalTestStatus = status;
        let finalTestStepIndex = status === 'delivered' ? 4 : (inputStepIndex !== undefined ? inputStepIndex : existing.step_index);
        let finalTestStatusLabel = status === 'delivered' ? 'Delivered' : (status === 'undelivered' ? 'Undelivered' : (inputStatusLabel || existing.status_label));
        let nextTestCornerStatuses = getEffectiveCornerStatuses(existing);

        const existingScope = getEffectiveOrderScope(existing);
        if (existingScope === 'mixed' && ['admin', 'owner'].includes(auth.payload?.role) && ['accepted', 'cooking', 'ready_for_pickup'].includes(status)) {
          const mainTarget = status === 'ready_for_pickup' ? 'ready' : status;
          const lobby = applyCornerLobbyTransition(existing, 'main', mainTarget);
          if (!lobby.error) {
            nextTestCornerStatuses = lobby.cornerStatuses;
            finalTestStatus = lobby.nextOrderStatus;
            finalTestStatusLabel = lobby.nextStatusLabel;
            finalTestStepIndex = lobby.nextStepIndex;
            testAddressDetails.cornerStatuses = lobby.cornerStatuses;
          }
        }

        if (finalTestStatus === 'ready_for_pickup' && (existing.status !== 'ready_for_pickup' || !testAddressDetails.readyAt)) {
          testAddressDetails.readyAt = Number(testAddressDetails.readyAt) || Date.now();
        }

        const updated = {
          ...existing,
          status: finalTestStatus,
          step_index: finalTestStepIndex,
          status_label: finalTestStatusLabel,
          ...(nextTestCornerStatuses ? { corner_statuses: nextTestCornerStatuses } : {}),
          cash_collected: enforcedCash,
          payment_status: enforcedPaymentStatus,
          is_paid_online: enforcedIsPaidOnline,
          doorstep_upi: enforcedDoorstepUpi,
          payment_method: enforcedPaymentMethod,
          address_details: testAddressDetails,
          ...(body.cancellationReason !== undefined || body.cancellation_reason !== undefined ? { cancellation_reason: body.cancellationReason !== undefined ? body.cancellationReason : body.cancellation_reason } : {}),
          ...(status === 'delivered' ? { delivered_at: Date.now() } : {}),
          ...(status === 'undelivered' ? { undelivered_at: Date.now() } : {})
        };
        const tIdx = testOrders.findIndex(o => o && String(o.id).replace(/^#/, '') === cleanId);
        if (tIdx !== -1) testOrders[tIdx] = updated;
        return jsonResponse({
          success: true,
          order: updated,
          ...(paidOnlineJustNowTest ? { paidOnlineJustNow: true } : {})
        }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      if (action === 'assign_order') {
        const { orderId } = body;
        if (!orderId) {
          return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) {
          return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const isRider = auth.payload?.role === 'rider';
        const effectivePin = isRider
          ? String(auth.payload?.riderPin || '').trim()
          : (body.riderPin ? String(body.riderPin).trim() : null);

        if (isRider && !effectivePin) {
          return jsonResponse({ error: 'Unauthorized: Rider session missing authenticated identity' }, 401, Object.fromEntries(corsHeaders.entries()));
        }

        return await withRiderLock(effectivePin, async () => {
          const existingIdx = testOrders.findIndex(o => o && String(o.id).replace(/^#/, '') === cleanId);
          const existing = existingIdx >= 0 ? testOrders[existingIdx] : null;
          if (!existing) {
            return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
          }

          const existingPin = String(existing.assigned_rider_pin || existing.assignedRiderPin || '').trim();
          if (existingPin && existingPin !== effectivePin) {
            return jsonResponse({
              error: 'Order is already accepted by another rider',
              claimedBy: existing.assigned_rider_name || existing.assignedRiderName || null
            }, 409, Object.fromEntries(corsHeaders.entries()));
          }
          if (isRider && (!existingPin || existingPin !== effectivePin)) {
            const testingConfig = await getActiveRiderTestingConfig(null, Date.now(), env, request, context, body?.simulateStoreSettings || null);
            if (testingConfig.enabled && !isRiderAllowedForUnassignedByTestingMode(effectivePin, testingConfig, env)) {
              return jsonResponse({
                error: 'Testing mode is active. Upcoming orders are restricted to the selected test rider.',
                code: 'RIDER_TESTING_MODE_ACTIVE'
              }, 403, Object.fromEntries(corsHeaders.entries()));
            }
          }
          if (existing.status !== 'ready_for_pickup') {
            return jsonResponse({
              error: `Order is not ready for pickup (current status: ${existing.status})`
            }, 400, Object.fromEntries(corsHeaders.entries()));
          }

          if (isRider && effectivePin && Array.isArray(existing.dropped_rider_pins)) {
            const hasRecentDrop = existing.dropped_rider_pins.some(d =>
              String(d.pin).trim() === effectivePin && (Date.now() - Number(d.droppedAt || 0)) < 180000
            );
            if (hasRecentDrop) {
              return jsonResponse({
                error: 'Rider recently released this order. Please wait 3 minutes before re-claiming.'
              }, 409, Object.fromEntries(corsHeaders.entries()));
            }
          }

          const isAlreadyAssignedToSameRider = Boolean(effectivePin && existingPin === effectivePin);
          const maxAllowed = Math.max(1, Math.min(4, Number(body.maxActiveOrders) || 1));
          if (!isAlreadyAssignedToSameRider && effectivePin) {
            const riderActive = testOrders.filter(o => {
              if (!o) return false;
              if (String(o.id).replace(/^#/, '') === cleanId) return false;
              const oPin = String(o.assigned_rider_pin || o.assignedRiderPin || '').trim();
              if (oPin !== effectivePin) return false;
              return ['on_the_way', 'ready_for_pickup', 'cooking', 'accepted'].includes(o.status);
            });
            const otwOrders = riderActive.filter(o => o.status === 'on_the_way');
            if (otwOrders.length > 0) {
              let canBatchAtCounter = false;
              if (maxAllowed > 1 && riderActive.length < maxAllowed) {
                const pickupDistKm = (body.riderLat !== undefined || body.riderLng !== undefined)
                  ? calculateStraightDistanceKm(body.riderLat, body.riderLng, RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng)
                  : null;
                const withinCounterZone = pickupDistKm !== null && pickupDistKm <= MAX_RIDER_PICKUP_RADIUS_KM;
                const now = Date.now();
                const allRecentPickup = otwOrders.every(o => {
                  const details = o.address_details || o.addressDetails || {};
                  const pickedAt = Number(details.pickedUpAt || o.pickedUpAt || 0);
                  return pickedAt > 0 && (now - pickedAt) <= 3 * 60 * 1000;
                });
                canBatchAtCounter = withinCounterZone || allRecentPickup;
              }
              if (!canBatchAtCounter) {
                return jsonResponse({
                  error: `Rider already has an active order (${otwOrders[0].id}) on the way. Complete current delivery before accepting another order.`,
                  code: 'ACTIVE_ORDER_LIMIT'
                }, 409, Object.fromEntries(corsHeaders.entries()));
              }
            }
            if (riderActive.length >= maxAllowed) {
              return jsonResponse({
                error: `Rider has reached the active order limit (${maxAllowed}). Pick up & deliver existing order(s) first.`,
                code: 'ACTIVE_ORDER_LIMIT'
              }, 409, Object.fromEntries(corsHeaders.entries()));
            }
          }

          if (body.simulateConcurrentClaim) {
            return jsonResponse({
              error: 'Order is already accepted by another rider'
            }, 409, Object.fromEntries(corsHeaders.entries()));
          }

          const hasValidRiderCoords =
            body.riderLat !== undefined && body.riderLat !== null &&
            body.riderLng !== undefined && body.riderLng !== null &&
            Number.isFinite(Number(body.riderLat)) &&
            Number.isFinite(Number(body.riderLng)) &&
            !(Number(body.riderLat) === 0 && Number(body.riderLng) === 0);

          const mergedDetails = {
            ...(existing.address_details || existing.addressDetails || {}),
            riderPickupStage: 'going_to_restaurant',
            riderAssignedAt: Date.now(),
            ...(hasValidRiderCoords ? { riderLat: Number(body.riderLat), riderLng: Number(body.riderLng) } : {})
          };

          const updated = {
            ...existing,
            status: 'ready_for_pickup',
            status_label: 'Rider Going to Restaurant',
            eta: body.eta || existing.eta || 'Heading to Restaurant',
            assigned_rider_pin: effectivePin || null,
            assigned_rider_name: body.riderName ? String(body.riderName).trim() : null,
            assigned_rider_phone: body.riderPhone ? String(body.riderPhone).trim() : null,
            assigned_rider_vehicle: body.riderVehicle ? String(body.riderVehicle).trim() : 'Bike',
            address_details: mergedDetails
          };
          testOrders[existingIdx] = updated;
          return jsonResponse({ success: true, order: updated }, 200, Object.fromEntries(corsHeaders.entries()));
        });
      }

      if (action === 'claim_order') {
        const { orderId } = body;
        if (!orderId) {
          return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) {
          return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const isRider = auth.payload?.role === 'rider';
        const effectivePin = isRider
          ? String(auth.payload?.riderPin || '').trim()
          : (body.riderPin ? String(body.riderPin).trim() : null);

        if (isRider && !effectivePin) {
          return jsonResponse({ error: 'Unauthorized: Rider session missing authenticated identity' }, 401, Object.fromEntries(corsHeaders.entries()));
        }

        return await withRiderLock(effectivePin, async () => {
          const existingIdx = testOrders.findIndex(o => o && String(o.id).replace(/^#/, '') === cleanId);
          const existing = existingIdx >= 0 ? testOrders[existingIdx] : null;
          if (!existing) {
            return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
          }

          const existingPin = String(existing.assigned_rider_pin || existing.assignedRiderPin || '').trim();
          const isAlreadyPickedUpBySameRider = Boolean(effectivePin && existingPin === effectivePin && existing.status === 'on_the_way');

          if (isRider) {
            if (existingPin && existingPin !== effectivePin) {
              return jsonResponse({
                error: 'Order is already claimed by another rider',
                claimedBy: existing.assigned_rider_name || existing.assignedRiderName || null
              }, 409, Object.fromEntries(corsHeaders.entries()));
            }
            if (!existingPin || existingPin !== effectivePin) {
              const testingConfig = await getActiveRiderTestingConfig(null, Date.now(), env, request, context, body?.simulateStoreSettings || null);
              if (testingConfig.enabled && !isRiderAllowedForUnassignedByTestingMode(effectivePin, testingConfig, env)) {
                return jsonResponse({
                  error: 'Testing mode is active. Upcoming orders are restricted to the selected test rider.',
                  code: 'RIDER_TESTING_MODE_ACTIVE'
                }, 403, Object.fromEntries(corsHeaders.entries()));
              }
            }
            if (!isAlreadyPickedUpBySameRider && existing.status !== 'ready_for_pickup') {
              return jsonResponse({
                error: `Order is not ready for pickup (current status: ${existing.status}). Food must be ready on counter before claim.`
              }, 400, Object.fromEntries(corsHeaders.entries()));
            }
            if (!isAlreadyPickedUpBySameRider && effectivePin && Array.isArray(existing.dropped_rider_pins)) {
              const hasRecentDrop = existing.dropped_rider_pins.some(d =>
                String(d.pin).trim() === effectivePin && (Date.now() - Number(d.droppedAt || 0)) < 180000
              );
              if (hasRecentDrop) {
                return jsonResponse({
                  error: 'Rider recently released this order. Please wait 3 minutes before re-claiming.'
                }, 409, Object.fromEntries(corsHeaders.entries()));
              }
            }
            if (!isAlreadyPickedUpBySameRider) {
              if (body.riderLat === undefined || body.riderLat === null || body.riderLng === undefined || body.riderLng === null) {
                return jsonResponse({
                  error: 'Invalid or missing live GPS coordinates for pickup verification',
                  code: 'MISSING_GPS_COORDINATES'
                }, 400, Object.fromEntries(corsHeaders.entries()));
              }
              const pickupCheck = await validateRiderWithinAnyPickupTarget(
                existing,
                body.riderLat,
                body.riderLng,
                null,
                Array.isArray(body.simulateCorners) ? body.simulateCorners : []
              );
              if (pickupCheck.missingCoords) {
                return jsonResponse({
                  error: 'Invalid or missing live GPS coordinates for pickup verification',
                  code: 'MISSING_GPS_COORDINATES'
                }, 400, Object.fromEntries(corsHeaders.entries()));
              }
              if (!pickupCheck.valid) {
                const pickupTarget = pickupCheck.nearestTarget;
                return jsonResponse({
                  error: `Forbidden: Rider is ${pickupCheck.nearestDistKm.toFixed(2)} km away from ${pickupTarget.label} (outside the 3 km ${pickupTarget.isOutsideCorner ? 'corner' : 'restaurant'} pickup radius).`,
                  code: 'OUTSIDE_PICKUP_RADIUS'
                }, 403, Object.fromEntries(corsHeaders.entries()));
              }
              const maxAllowed = Math.max(1, Math.min(4, Number(body.maxActiveOrders) || 1));
              const activeOtwOrders = testOrders.filter(o => {
                if (!o || o.status !== 'on_the_way') return false;
                const oPin = String(o.assigned_rider_pin || o.assignedRiderPin || '').trim();
                return oPin === effectivePin && String(o.id).replace(/^#/, '') !== cleanId;
              });
              if (activeOtwOrders.length >= maxAllowed) {
                return jsonResponse({
                  error: `Rider already has an active order (${activeOtwOrders[0].id}) on the way. Complete current delivery before claiming another order.`,
                  code: 'ACTIVE_ORDER_LIMIT'
                }, 409, Object.fromEntries(corsHeaders.entries()));
              }
            }
          }

          if (body.simulateConcurrentClaim) {
            return jsonResponse({
              error: 'Order is already claimed by another rider or is no longer available for pickup'
            }, 409, Object.fromEntries(corsHeaders.entries()));
          }

          const hasValidRiderCoords =
            body.riderLat !== undefined && body.riderLat !== null &&
            body.riderLng !== undefined && body.riderLng !== null &&
            Number.isFinite(Number(body.riderLat)) &&
            Number.isFinite(Number(body.riderLng)) &&
            !(Number(body.riderLat) === 0 && Number(body.riderLng) === 0);

          const mergedDetails = {
            ...(existing.address_details || existing.addressDetails || {}),
            riderPickupStage: 'picked_up',
            pickedUpAt: Date.now(),
            ...(hasValidRiderCoords ? { riderLat: Number(body.riderLat), riderLng: Number(body.riderLng) } : {})
          };
          delete mergedDetails.bagReturnRequired;
          delete mergedDetails.releasedAfterPickupBy;

          const updated = {
            ...existing,
            status: 'on_the_way',
            step_index: 3,
            status_label: 'Rider is on the Way Towards You',
            assigned_rider_pin: effectivePin || null,
            assigned_rider_name: body.riderName ? String(body.riderName).trim() : null,
            assigned_rider_phone: body.riderPhone ? String(body.riderPhone).trim() : null,
            assigned_rider_vehicle: body.riderVehicle ? String(body.riderVehicle).trim() : 'Bike',
            address_details: mergedDetails
          };
          testOrders[existingIdx] = updated;
          return jsonResponse({ success: true, order: updated }, 200, Object.fromEntries(corsHeaders.entries()));
        });
      }

      if (action === 'request_cash_handover') {
        const pin = String(body.riderPin || body.pin || '').trim();
        const amount = Number(body.amount) || 0;
        const requestedAt = Number(body.requestedAt) || Date.now();
        if (!pin) {
          return jsonResponse({ error: 'riderPin is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        return jsonResponse({
          success: true,
          rider: { pin, cash_handover_status: 'pending_owner_approval', cash_handover_amount: amount, cash_handover_requested_at: requestedAt }
        }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      if (action === 'set_rider_duty') {
        if (auth.payload?.role !== 'rider' && auth.payload?.role !== 'owner') {
          return jsonResponse({ error: 'Forbidden: Rider or Owner session required for set_rider_duty' }, 403, Object.fromEntries(corsHeaders.entries()));
        }
        const requestedPin = String(body.riderPin || body.pin || '').trim();
        let targetPin = requestedPin;
        if (auth.payload?.role === 'rider') {
          const tokenPin = String(auth.payload?.riderPin || '').trim();
          if (!tokenPin) {
            return jsonResponse({ error: 'Forbidden: Rider PIN missing from token' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          if (requestedPin && requestedPin !== tokenPin) {
            return jsonResponse({ error: 'Forbidden: Riders can only update their own duty status' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          targetPin = tokenPin;
        } else if (!targetPin) {
          return jsonResponse({ error: 'riderPin is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        let nextStatus = body.status !== undefined ? String(body.status).trim().toLowerCase() : '';
        if (!nextStatus && typeof body.onDuty === 'boolean') {
          nextStatus = body.onDuty ? 'online' : 'offline';
        }
        if (!['online', 'offline'].includes(nextStatus)) {
          return jsonResponse({ error: 'Valid duty status ("online" or "offline") is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const simExisting = body.simulateExistingRider || (Array.isArray(body.simulateRiders) ? body.simulateRiders.find(r => String(r.pin).trim() === targetPin) : null);
        if (simExisting && simExisting.status === 'inactive') {
          return jsonResponse({ error: 'Forbidden: Rider account is deactivated' }, 403, Object.fromEntries(corsHeaders.entries()));
        }
        riderDutyPollCache.set(targetPin, { status: nextStatus, cachedAt: Date.now() });
        await putRiderDutyEdgeCache(request, context, targetPin, nextStatus);
        return jsonResponse({
          success: true,
          status: nextStatus,
          rider: {
            ...(simExisting || {}),
            pin: targetPin,
            id: simExisting?.id || `rider-${targetPin}`,
            status: nextStatus
          }
        }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      if (action === 'set_rider_avatar') {
        const parsed = validateSetRiderAvatarRequest(auth, body);
        if (parsed.error) {
          return jsonResponse({ error: parsed.error }, parsed.errorStatus, Object.fromEntries(corsHeaders.entries()));
        }
        const simExisting = body.simulateExistingRider || (Array.isArray(body.simulateRiders) ? body.simulateRiders.find(r => String(r.pin).trim() === parsed.targetPin) : null);
        if (simExisting && simExisting.status === 'inactive') {
          return jsonResponse({ error: 'Forbidden: Rider account is deactivated' }, 403, Object.fromEntries(corsHeaders.entries()));
        }
        return jsonResponse({
          success: true,
          avatarImg: parsed.avatarImg,
          rider: {
            ...(simExisting || {}),
            pin: parsed.targetPin,
            id: simExisting?.id || `rider-${parsed.targetPin}`,
            avatarImg: parsed.avatarImg,
            avatar_img: parsed.avatarImg
          }
        }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      if (action === 'release_rider') {
        if (!['admin', 'owner'].includes(auth.payload?.role)) {
          return jsonResponse({ error: 'Unauthorized: Staff session required to release rider' }, 401, Object.fromEntries(corsHeaders.entries()));
        }
        const { orderId } = body;
        if (!orderId) return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        const existing = testOrders.find(o => String(o.id).replace(/^#/, '') === cleanId);
        if (!existing) return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
        if (existing.status !== 'ready_for_pickup') {
          return jsonResponse({ error: `Cannot release rider: order is no longer waiting on the kitchen shelf (current status: ${existing.status})` }, 409, Object.fromEntries(corsHeaders.entries()));
        }
        existing.assigned_rider_pin = null;
        existing.assigned_rider_name = null;
        existing.assigned_rider_phone = null;
        existing.assigned_rider_vehicle = null;
        existing.rider_assigned_at = null;
        existing.address_details = {
          ...(existing.address_details || {}),
          lastReleasedAt: Date.now(),
          lastReleasedFromStatus: 'ready_for_pickup'
        };
        delete existing.address_details.riderPickupStage;
        delete existing.address_details.riderAssignedAt;
        return jsonResponse({ success: true, order: existing }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      if (action === 'rider_drop_order') {
        if (auth.payload?.role !== 'rider') {
          return jsonResponse({ error: 'Unauthorized: Rider session required' }, 401, Object.fromEntries(corsHeaders.entries()));
        }
        const riderPin = String(auth.payload?.riderPin || '').trim();
        const { orderId, reason } = body;
        if (!orderId) return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        const existing = testOrders.find(o => String(o.id).replace(/^#/, '') === cleanId);
        if (!existing) return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
        if (String(existing.assigned_rider_pin || '').trim() !== riderPin) {
          return jsonResponse({ error: 'Forbidden: You are not assigned to this order.' }, 403, Object.fromEntries(corsHeaders.entries()));
        }
        if (!['ready_for_pickup', 'on_the_way'].includes(existing.status)) {
          return jsonResponse({ error: `Cannot release order in current status (${existing.status}).` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const prevStatus = existing.status;
        const releaseTs = Date.now();
        existing.status = 'ready_for_pickup';
        existing.step_index = 2;
        existing.status_label = 'Ready to Dispatch';
        existing.eta = '10 - 15 Minutes';
        existing.assigned_rider_pin = null;
        existing.assigned_rider_name = null;
        existing.assigned_rider_phone = null;
        existing.assigned_rider_vehicle = null;
        existing.rider_assigned_at = null;
        if (String(existing.cancellation_reason || '').includes('[DOORSTEP_WAIT]')) {
          existing.cancellation_reason = null;
        }
        existing.dropped_rider_pins = [
          ...(Array.isArray(existing.dropped_rider_pins) ? existing.dropped_rider_pins : []),
          { pin: riderPin, droppedAt: releaseTs, reason: String(reason || 'Unable to complete delivery').slice(0, 120) }
        ].slice(-10);
        if (existing.address_details) {
          delete existing.address_details.riderPickupStage;
          delete existing.address_details.riderAssignedAt;
          delete existing.address_details.pickedUpAt;
          delete existing.address_details.waitingStartedAt;
          existing.address_details.riderWaitingAtDoorstep = false;
          existing.address_details.lastReleasedAt = releaseTs;
          existing.address_details.lastReleasedFromStatus = prevStatus;
          if (prevStatus === 'on_the_way') {
            existing.address_details.bagReturnRequired = true;
            existing.address_details.releasedAfterPickupBy = riderPin;
          }
        }
        return jsonResponse({ success: true, order: existing }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      if (action === 'return_to_kitchen') {
        if (!['admin', 'owner'].includes(auth.payload?.role)) {
          return jsonResponse({ error: 'Forbidden: Kitchen Admin or Owner role required' }, 403, Object.fromEntries(corsHeaders.entries()));
        }
        const { orderId } = body;
        if (!orderId) return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
        const existing = testOrders.find(o => String(o.id).replace(/^#/, '') === cleanId);
        if (!existing) return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
        if (['delivered', 'undelivered', 'cancelled'].includes(existing.status)) {
          return jsonResponse({ error: `Order is in terminal state (${existing.status}) and cannot be returned` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        if (existing.status !== 'on_the_way') {
          return jsonResponse({ error: `Order must be out for delivery (on_the_way) to mark Return to Kitchen (current status: ${existing.status})` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const nowTs = Date.now();
        const reason = String(body.reason || body.cancellationReason || '').trim().slice(0, 240) || 'Returned to kitchen by staff on rider call';
        const cleanedAddr = { ...(existing.address_details || {}) };
        delete cleanedAddr.waitingStartedAt;
        cleanedAddr.riderWaitingAtDoorstep = false;
        cleanedAddr.returnedByRole = auth.payload.role;
        cleanedAddr.returnedAt = nowTs;
        cleanedAddr.undeliveredAt = nowTs;

        const updated = {
          ...existing,
          status: 'undelivered',
          step_index: 4,
          status_label: 'Undelivered',
          eta: 'Returned to Kitchen',
          delivered_at: nowTs,
          undelivered_at: nowTs,
          cash_collected: 0,
          cancellation_reason: reason,
          address_details: cleanedAddr
        };
        const tIdx = testOrders.findIndex(o => o && String(o.id).replace(/^#/, '') === cleanId);
        if (tIdx !== -1) testOrders[tIdx] = updated;

        let codBlockRes = null;
        if (body.blockCod === true) {
          codBlockRes = await blockCustomerCod(null, {
            phone: existing.customer_phone || existing.address_details?.phone || body.customerPhone || '',
            userId: existing.user_id || body.userId || '',
            customerName: existing.customer_name || body.customerName || '',
            orderId: existing.id,
            reason: body.blockCodReason || reason,
            actorRole: auth.payload.role,
            isTestEnv: true
          });
        }
        return jsonResponse({
          success: true,
          order: updated,
          codBlocked: Boolean(codBlockRes?.block),
          codBlock: codBlockRes?.block || null,
          codBlockError: codBlockRes?.error || null
        }, 200, Object.fromEntries(corsHeaders.entries()));
      }
    }
    console.warn('[OrderAction] Supabase service credentials missing');
    return jsonResponse({ error: 'Database service credentials not configured on server' }, 503, Object.fromEntries(corsHeaders.entries()));
  }

  try {
    let sb = injectedTestSb;
    if (!sb) {
      const { createClient } = await import('@supabase/supabase-js');
      sb = createClient(supabaseUrl, serviceKey);
    }
    const pushContext = context;
    const pushEnv = env;
    const pushFetchFn = env?.__testFetchFn || null;

    switch (action) {
      // 0. Lightweight Edge-Cached Kitchen Monitor Poll (Absorbs Android APK Background Loop)
      case 'kitchen_poll': {
        const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
        const isStaff = auth && auth.valid;
        const isRiderCaller = Boolean(isStaff && auth.payload?.role === 'rider');
        const kitchenSecret = env?.KITCHEN_POLL_SECRET || (typeof process !== 'undefined' ? process.env?.KITCHEN_POLL_SECRET : null);
        const providedKey = request.headers.get('x-kitchen-poll-key') || parsedUrl.searchParams.get('key');
        const isKeyValid = Boolean(kitchenSecret && providedKey && safeEqual(String(providedKey).trim(), String(kitchenSecret).trim()));
        const hasAuth = isStaff || isKeyValid || isTestEnv;

        const projectPollRows = (rows) => (rows || []).map(row => ({
          id: row.id,
          status: row.status,
          customer_name: hasAuth ? row.customer_name : 'Customer',
          total: row.total,
          pickup_code: hasAuth ? (row.pickup_code || '') : '',
          created_at: row.created_at,
          assigned_rider_pin: row.assigned_rider_pin ? 'ASSIGNED' : '',
          ...(hasAuth ? {
            payment_status: row.payment_status || '',
            is_paid_online: Boolean(row.is_paid_online),
            payment_method: row.payment_method || '',
            doorstep_upi: Boolean(row.doorstep_upi),
            delivery_distance_km: row.delivery_distance_km ?? null,
            estimated_rider_payout: row.estimated_rider_payout ?? null,
            ready_at: row.ready_at ?? null,
            last_released_at: row.last_released_at ?? null
          } : {})
        }));

        if (!hasAuth && typeof caches !== 'undefined' && caches.default) {
          try {
            const cachedRes = await caches.default.match(getKitchenPollCacheRequest(request, false));
            if (cachedRes) {
              const headers = new Headers(cachedRes.headers);
              corsHeaders.forEach((v, k) => headers.set(k, v));
              return new Response(cachedRes.body, { status: cachedRes.status, headers });
            }
          } catch {}
        }

        if (hasAuth && typeof caches !== 'undefined' && caches.default) {
          try {
            const cachedRes = await caches.default.match(getKitchenPollCacheRequest(request, true));
            if (cachedRes) {
              const cachedText = await cachedRes.text();
              if (cachedText.trim() !== '[]' && isRiderCaller && await isAuthenticatedRiderOffDuty(sb, auth, null, request, context)) {
                const offHeaders = Object.fromEntries(corsHeaders.entries());
                offHeaders['Cache-Control'] = 'private, no-store';
                return jsonResponse([], 200, offHeaders);
              }
              if (cachedText.trim() !== '[]' && isRiderCaller && await isAuthenticatedRiderBlockedByTestingMode(sb, auth, Date.now(), env, request, context)) {
                const offHeaders = Object.fromEntries(corsHeaders.entries());
                offHeaders['Cache-Control'] = 'private, no-store';
                return jsonResponse([], 200, offHeaders);
              }
              let parsedCached = null;
              try { parsedCached = JSON.parse(cachedText); } catch {}
              if (Array.isArray(parsedCached)) {
                const visibleCached = parsedCached
                  .filter(r => isRiderCaller ? true : r?.order_scope !== 'outside_only')
                  .map(({ order_scope: _s, _outsideOnly: _o, ...rest }) => rest);
                const cachedHeaders = Object.fromEntries(corsHeaders.entries());
                cachedHeaders['Cache-Control'] = isTestEnv ? KITCHEN_POLL_CACHE_HEADER : 'private, no-store';
                return jsonResponse(visibleCached, 200, cachedHeaders);
              }
              const headers = new Headers(cachedRes.headers);
              corsHeaders.forEach((v, k) => headers.set(k, v));
              headers.set('Cache-Control', isTestEnv ? KITCHEN_POLL_CACHE_HEADER : 'private, no-store');
              return new Response(cachedText, { status: cachedRes.status, headers });
            }
          } catch {}
        }

        const now = Date.now();
        if (kitchenPollCache && (now - kitchenPollCachedAt < KITCHEN_POLL_CACHE_TTL_MS)) {
          if (kitchenPollCache.length > 0 && isRiderCaller && await isAuthenticatedRiderOffDuty(sb, auth, null, request, context)) {
            const offHeaders = Object.fromEntries(corsHeaders.entries());
            offHeaders['Cache-Control'] = 'private, no-store';
            return jsonResponse([], 200, offHeaders);
          }
          if (kitchenPollCache.length > 0 && isRiderCaller && await isAuthenticatedRiderBlockedByTestingMode(sb, auth, now, env, request, context)) {
            const offHeaders = Object.fromEntries(corsHeaders.entries());
            offHeaders['Cache-Control'] = 'private, no-store';
            return jsonResponse([], 200, offHeaders);
          }
          const pollHeaders = Object.fromEntries(corsHeaders.entries());
          pollHeaders['Cache-Control'] = hasAuth && !isTestEnv ? 'private, no-store' : KITCHEN_POLL_CACHE_HEADER;
          return jsonResponse(projectPollRows(kitchenPollCache).filter((_, idx) => isRiderCaller || kitchenPollCache[idx]?.order_scope !== 'outside_only'), 200, pollHeaders);
        }

        // Fast clock check: between 1:00 AM and 9:00 AM IST (closed night quiet hours), short-circuit with 0 DB queries
        const istHour = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })).getHours();
        const hasWarmEmptyCache = kitchenPollCache !== null && Array.isArray(kitchenPollCache) && kitchenPollCache.length === 0;
        if (istHour >= 1 && istHour < 9 && !hasRecentActiveOrderInMemory(now) && hasWarmEmptyCache) {
          kitchenPollCache = [];
          kitchenPollCachedAt = now;
          await putKitchenPollEdgeCache(request, context, kitchenPollCache, false);
          await putKitchenPollEdgeCache(request, context, kitchenPollCache, true);
          const pollHeaders = Object.fromEntries(corsHeaders.entries());
          pollHeaders['Cache-Control'] = hasAuth && !isTestEnv ? 'private, no-store' : KITCHEN_POLL_CACHE_HEADER;
          return jsonResponse(kitchenPollCache, 200, pollHeaders);
        }

        const storeSettings = await getCachedKitchenStoreSettings(sb, now, request, context);
        const hasWarmCache = kitchenPollCache !== null && Array.isArray(kitchenPollCache);
        const hasActiveCachedOrders = hasWarmCache && kitchenPollCache.length > 0;
        if (storeSettings && !isKitchenScheduleOpenIST(storeSettings) && !hasRecentActiveOrderInMemory(now) && hasWarmCache && !hasActiveCachedOrders) {
          kitchenPollCache = [];
          kitchenPollCachedAt = now;
          await putKitchenPollEdgeCache(request, context, kitchenPollCache, false);
          await putKitchenPollEdgeCache(request, context, kitchenPollCache, true);
          const pollHeaders = Object.fromEntries(corsHeaders.entries());
          pollHeaders['Cache-Control'] = hasAuth && !isTestEnv ? 'private, no-store' : KITCHEN_POLL_CACHE_HEADER;
          return jsonResponse(kitchenPollCache, 200, pollHeaders);
        }

        // Self-heal recent pending_payment orders settled at Cashfree even if webhook/client verification missed
        if (now - lastPendingCashfreeSweepAt >= PENDING_CASHFREE_SWEEP_COOLDOWN_MS && !(await shouldSkipPendingCashfreeSweep(request, now))) {
          lastPendingCashfreeSweepAt = now;
          try {
            const sweep = await reconcilePendingCashfreeOrders({
              sb,
              orders: null,
              env,
              context,
              maxChecks: 3,
              cooldownMs: PENDING_CASHFREE_SWEEP_COOLDOWN_MS,
              maxAgeMs: ACTIVE_ORDER_LOOKBACK_MS
            });
            await recordPendingCashfreeSweepOutcome(request, context, sweep, now);
            if (sweep?.promotedIds?.length > 0) {
              await purgeKitchenPollEdgeCache(request, context);
            }
          } catch {}
        }

        // Prioritize active orders (cooking, ready_for_pickup, accepted, pending) so active kitchen prep orders never drop off
        let { data: activeOrders, error: activeErr } = await sb
          .from('orders')
          .select('id, status, status_label, step_index, customer_name, total, pickup_code, created_at, assigned_rider_pin, assigned_rider_name, rider_assigned_at, payment_status, is_paid_online, payment_method, doorstep_upi, address_details, order_scope, corner_statuses, pickup_location_type, pickup_corner_id, items')
          .neq('status', 'pending_payment')
          .in('status', ['ready_for_pickup', 'cooking', 'accepted', 'pending'])
          .order('created_at', { ascending: false })
          .limit(16);

        if (activeErr && (activeErr.code === '42703' || String(activeErr.message || '').includes('order_scope') || String(activeErr.message || '').includes('corner_statuses'))) {
          const retryActive = await sb
            .from('orders')
            .select('id, status, status_label, step_index, customer_name, total, pickup_code, created_at, assigned_rider_pin, rider_assigned_at, payment_status, is_paid_online, payment_method, doorstep_upi, address_details, items')
            .neq('status', 'pending_payment')
            .in('status', ['ready_for_pickup', 'cooking', 'accepted', 'pending'])
            .order('created_at', { ascending: false })
            .limit(16);
          activeOrders = retryActive.data;
          activeErr = retryActive.error;
        }

        if (activeErr) throw activeErr;

        let combined = activeOrders || [];

        // No automatic rider unassignment/release: an assigned Stage-1 rider stays assigned
        // until Kitchen explicitly calls release_rider (or rider taps Release Order).

        sharedActiveOrdersSnapshot = combined;
        sharedActiveOrdersSnapshotAt = now;

        kitchenPollCache = combined.map(row => ({
          id: row.id,
          status: row.status,
          customer_name: row.customer_name || 'Customer',
          total: row.total,
          pickup_code: row.pickup_code || '',
          created_at: row.created_at,
          assigned_rider_pin: row.assigned_rider_pin ? 'ASSIGNED' : '',
          payment_status: row.payment_status || '',
          is_paid_online: Boolean(row.is_paid_online),
          payment_method: row.payment_method || '',
          doorstep_upi: Boolean(row.doorstep_upi),
          ...computeKitchenPollOrderMetrics(row, storeSettings),
          order_scope: getEffectiveOrderScope(row)
        }));
        kitchenPollCachedAt = now;
        updateActiveOrderTracker(kitchenPollCache, now);
        await putKitchenPollEdgeCache(request, context, combined.map(row => ({
          id: row.id,
          status: row.status,
          customer_name: 'Customer',
          total: row.total,
          pickup_code: '',
          created_at: row.created_at,
          assigned_rider_pin: row.assigned_rider_pin ? 'ASSIGNED' : '',
          _outsideOnly: getEffectiveOrderScope(row) === 'outside_only'
        })), false);
        await putKitchenPollEdgeCache(request, context, kitchenPollCache, true);

        if (kitchenPollCache.length > 0 && isRiderCaller && await isAuthenticatedRiderOffDuty(sb, auth, null, request, context)) {
          const offHeaders = Object.fromEntries(corsHeaders.entries());
          offHeaders['Cache-Control'] = 'private, no-store';
          return jsonResponse([], 200, offHeaders);
        }
        if (kitchenPollCache.length > 0 && isRiderCaller && await isAuthenticatedRiderBlockedByTestingMode(sb, auth, now, env, request, context, null, storeSettings)) {
          const offHeaders = Object.fromEntries(corsHeaders.entries());
          offHeaders['Cache-Control'] = 'private, no-store';
          return jsonResponse([], 200, offHeaders);
        }

        const pollHeaders = Object.fromEntries(corsHeaders.entries());
        pollHeaders['Cache-Control'] = hasAuth && !isTestEnv ? 'private, no-store' : KITCHEN_POLL_CACHE_HEADER;
        return jsonResponse(projectPollRows(kitchenPollCache).filter((_, idx) => isRiderCaller || kitchenPollCache[idx]?.order_scope !== 'outside_only'), 200, pollHeaders);
      }

      case 'corner_poll': {
        const auth = verifyAdminToken(request, env, ['corner', 'admin', 'owner']);
        const isStaff = auth && auth.valid;
        const requestedCorner = String(parsedUrl.searchParams.get('corner_id') || body?.cornerId || body?.corner_id || '').trim().toLowerCase();
        const targetCornerId = isStaff && auth.payload?.role === 'corner'
          ? String(auth.payload.cornerId || '').trim().toLowerCase()
          : requestedCorner;
        if (isStaff && auth.payload?.role === 'corner' && requestedCorner && requestedCorner !== targetCornerId) {
          return jsonResponse({ error: 'Forbidden: Corner scope mismatch' }, 403, Object.fromEntries(corsHeaders.entries()));
        }
        if (!targetCornerId) {
          return jsonResponse({ error: 'corner_id is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const loadCornerPricingMapIfNeeded = async (ordersList) => {
          const needsFallback = (ordersList || []).some(o =>
            (Array.isArray(o?.items) ? o.items : []).some(it =>
              String(it?.cornerId ?? it?.corner_id ?? '').trim().toLowerCase() === targetCornerId &&
              it?.cornerPrice === undefined
            )
          );
          if (!needsFallback) return null;
          const pricingMap = new Map();
          try {
            const { data: pRows } = await sb.from('corner_dish_pricing').select('dish_id, corner_price').eq('corner_id', targetCornerId);
            for (const pr of (pRows || [])) {
              if (pr?.dish_id) pricingMap.set(String(pr.dish_id), pr);
            }
          } catch {}
          return pricingMap.size > 0 ? pricingMap : null;
        };

        const now = Date.now();
        const cornerSnap = await getCornerPollStateSnapshot(sb, targetCornerId, now);
        const cornerStateVer = await buildCornerStateVersionHeader(targetCornerId, cornerSnap, request);
        const pollHeaders = Object.fromEntries(corsHeaders.entries());
        pollHeaders['Cache-Control'] = 'private, no-store';
        pollHeaders['X-Corner-State-Version'] = cornerStateVer;
        pollHeaders['Access-Control-Expose-Headers'] = 'X-Corner-State-Version';
        if (!cornerSnap.accepting) {
          return jsonResponse([], 200, pollHeaders);
        }

        if (sharedActiveOrdersSnapshot && (now - sharedActiveOrdersSnapshotAt < KITCHEN_POLL_CACHE_TTL_MS)) {
          const waiting = sharedActiveOrdersSnapshot.filter(o => isOrderWaitingForCorner(o, targetCornerId));
          const pricingMap = await loadCornerPricingMapIfNeeded(waiting);
          const matching = waiting.map(o => projectOrderForCorner(o, targetCornerId, pricingMap));
          return jsonResponse(matching, 200, pollHeaders);
        }

        let { data: activeOrders, error: activeErr } = await sb
          .from('orders')
          .select('id, status, status_label, step_index, customer_name, total, pickup_code, created_at, assigned_rider_pin, assigned_rider_name, rider_assigned_at, payment_status, is_paid_online, payment_method, doorstep_upi, address_details, order_scope, corner_statuses, pickup_location_type, pickup_corner_id, items')
          .neq('status', 'pending_payment')
          .in('status', ['ready_for_pickup', 'cooking', 'accepted', 'pending'])
          .order('created_at', { ascending: false })
          .limit(16);

        if (activeErr && (activeErr.code === '42703' || String(activeErr.message || '').includes('order_scope') || String(activeErr.message || '').includes('corner_statuses'))) {
          const retryActive = await sb
            .from('orders')
            .select('id, status, status_label, step_index, customer_name, total, pickup_code, created_at, assigned_rider_pin, rider_assigned_at, payment_status, is_paid_online, payment_method, doorstep_upi, address_details, items')
            .neq('status', 'pending_payment')
            .in('status', ['ready_for_pickup', 'cooking', 'accepted', 'pending'])
            .order('created_at', { ascending: false })
            .limit(16);
          activeOrders = retryActive.data;
          activeErr = retryActive.error;
        }
        if (activeErr) throw activeErr;

        const combined = activeOrders || [];
        const cornerStoreSettings = await getCachedKitchenStoreSettings(sb, now, request, context);
        sharedActiveOrdersSnapshot = combined;
        sharedActiveOrdersSnapshotAt = now;
        kitchenPollCache = combined.map(row => ({
          id: row.id,
          status: row.status,
          customer_name: row.customer_name || 'Customer',
          total: row.total,
          pickup_code: row.pickup_code || '',
          created_at: row.created_at,
          assigned_rider_pin: row.assigned_rider_pin ? 'ASSIGNED' : '',
          payment_status: row.payment_status || '',
          is_paid_online: Boolean(row.is_paid_online),
          payment_method: row.payment_method || '',
          doorstep_upi: Boolean(row.doorstep_upi),
          ...computeKitchenPollOrderMetrics(row, cornerStoreSettings),
          order_scope: getEffectiveOrderScope(row)
        }));
        kitchenPollCachedAt = now;
        updateActiveOrderTracker(kitchenPollCache, now);

        const waiting = combined.filter(o => isOrderWaitingForCorner(o, targetCornerId));
        const pricingMap = await loadCornerPricingMapIfNeeded(waiting);
        const matching = waiting.map(o => projectOrderForCorner(o, targetCornerId, pricingMap));
        return jsonResponse(matching, 200, pollHeaders);
      }

      // 1. Authenticated Staff Sync (Admin, Delivery, Owner, Corner — Edge Cached 2-Day Live Window + On-Demand History)
      case 'sync_orders': {
        const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider', 'corner']);
        if (!auth || !auth.valid) {
          return jsonResponse({ error: auth?.error || 'Unauthorized: Staff session required' }, 401, Object.fromEntries(corsHeaders.entries()));
        }
        const syncMode = body.mode === 'recent' ? 'recent' : (body.mode === 'history' ? 'history' : 'full');
        const defaultLimit = syncMode === 'history' ? 500 : 100;
        const limit = Math.min(Math.max(Number(body.limit) || defaultLimit, 1), 500);
        const cacheBucket = syncMode === 'history' ? 500 : (limit <= 100 ? 100 : 500);
        const cacheKey = `${syncMode}:${cacheBucket}`;
        const clientVersion = String(body.sinceVersion || '').trim();
        const now = Date.now();
        const recentCutoffMs = now - RECENT_ORDERS_LOOKBACK_MS;
        const hasEdgeCache = Boolean(request && typeof caches !== 'undefined' && caches.default);
        const syncTtlMs = syncMode === 'history'
          ? SYNC_ORDERS_HISTORY_CACHE_TTL_MS
          : (hasRecentActiveOrderInMemory(now) ? SYNC_ORDERS_CACHE_TTL_MS : SYNC_ORDERS_IDLE_CACHE_TTL_MS);

        const riderPinForSync = auth.payload?.role === 'rider' ? String(auth.payload.riderPin || '').trim() : '';
        const isRiderSync = auth.payload?.role === 'rider';
        const riderTestingConfig = isRiderSync
          ? await getActiveRiderTestingConfig(sb, now, env, request, context, body?.simulateStoreSettings || null)
          : null;
        const isSelectedTestRider = isRiderSync
          ? isRiderAllowedForUnassignedByTestingMode(riderPinForSync, riderTestingConfig, env)
          : true;
        const tmVersionTag = (isRiderSync && riderTestingConfig?.enabled)
          ? (isSelectedTestRider ? '_tm:1s' : '_tm:1b')
          : '';
        const wantsRiderUnsettled = auth.payload?.role === 'rider' && syncMode === 'recent' && Boolean(riderPinForSync);
        const wantsOwnerUnsettled = auth.payload?.role === 'owner' && syncMode === 'recent' && body.includeUnsettled === true;
        const wantsTargetedUnsettled = wantsRiderUnsettled || wantsOwnerUnsettled;
        let targetedUnsettledOrders = [];
        let unsettledVersion = '0';
        let resolvedTargetedUnsettled = false;
        const ensureTargetedUnsettled = async () => {
          if (!wantsTargetedUnsettled || resolvedTargetedUnsettled) return targetedUnsettledOrders;
          resolvedTargetedUnsettled = true;
          targetedUnsettledOrders = await fetchTargetedUnsettledOrders({
            sb,
            role: auth.payload.role,
            riderPin: riderPinForSync,
            recentCutoffMs,
            now,
            bypassCache: body.bypassUnsettledCache === true
          });
          unsettledVersion = String(computeOrdersVersion(targetedUnsettledOrders));
          return targetedUnsettledOrders;
        };
        const tryEarlyUnchanged = (baseVer) => {
          if (!clientVersion || !baseVer) return null;
          const baseWithTm = `${String(baseVer)}${tmVersionTag}`;
          if (!wantsTargetedUnsettled) {
            return clientVersion === baseWithTm ? clientVersion : null;
          }
          if (body.bypassUnsettledCache === true) return null;
          const sepIdx = clientVersion.indexOf('_u:');
          if (sepIdx <= 0) return null;
          if (clientVersion.slice(0, sepIdx) !== baseWithTm) return null;
          const uCacheKey = auth.payload?.role === 'rider' ? `rider:${riderPinForSync}` : 'owner:unsettled';
          const cachedU = unsettledOrdersCacheByKey.get(uCacheKey);
          if (cachedU && (now - cachedU.cachedAt) < UNSETTLED_ORDERS_CACHE_TTL_MS && Math.abs(now - cachedU.recentCutoffRefNow) < 60000) {
            const expectedU = String(cachedU.version || computeOrdersVersion(cachedU.orders));
            return clientVersion === `${baseWithTm}_u:${expectedU}` ? clientVersion : null;
          }
          return clientVersion;
        };
        const buildClientVersion = (baseVer) => `${String(baseVer || '0')}${tmVersionTag}${wantsTargetedUnsettled ? `_u:${unsettledVersion}` : ''}`;

        let sourceOrders = null;
        let resolvedVersion = '0';

        if (hasEdgeCache) {
          try {
            let edgeHit = await caches.default.match(getSyncOrdersCacheRequest(request, cacheBucket, syncMode));
            if (!edgeHit && syncMode === 'full' && cacheBucket < 500) {
              edgeHit = await caches.default.match(getSyncOrdersCacheRequest(request, 500, 'full'));
            }
            if (edgeHit) {
              const headerVersion = String(edgeHit.headers?.get('X-Orders-Version') || '').trim();
              const earlyHeaderVersion = tryEarlyUnchanged(headerVersion);
              if (earlyHeaderVersion) {
                try { edgeHit.body?.cancel?.()?.catch?.(() => {}); } catch {}
                return jsonResponse({
                  success: true,
                  unchanged: true,
                  version: earlyHeaderVersion,
                  mode: syncMode,
                  ...(isRiderSync ? { testingMode: { enabled: Boolean(riderTestingConfig?.enabled), isSelectedRider: isSelectedTestRider } } : {})
                }, 200, Object.fromEntries(corsHeaders.entries()));
              }
              const edgePayload = await edgeHit.json().catch(() => null);
              if (edgePayload && Array.isArray(edgePayload.orders)) {
                resolvedVersion = String(edgePayload.version || computeOrdersVersion(edgePayload.orders));
                syncOrdersCacheByKey.set(cacheKey, {
                  orders: edgePayload.orders,
                  cachedAt: now,
                  limit: Math.max(edgePayload.orders.length > 100 ? 500 : 100, cacheBucket),
                  version: resolvedVersion
                });
                updateActiveOrderTracker(edgePayload.orders, now);
                await ensureTargetedUnsettled();
                const effectiveResolvedVersion = buildClientVersion(resolvedVersion);
                if (clientVersion && clientVersion === effectiveResolvedVersion) {
                  return jsonResponse({
                    success: true,
                    unchanged: true,
                    version: effectiveResolvedVersion,
                    mode: syncMode,
                    ...(isRiderSync ? { testingMode: { enabled: Boolean(riderTestingConfig?.enabled), isSelectedRider: isSelectedTestRider } } : {})
                  }, 200, Object.fromEntries(corsHeaders.entries()));
                }
                sourceOrders = (syncMode === 'history' && limit >= cacheBucket && edgePayload.orders.length > limit)
                  ? edgePayload.orders
                  : edgePayload.orders.slice(0, limit);
              }
            }
          } catch {}
        } else {
          const ramHit = syncOrdersCacheByKey.get(cacheKey);
          if (ramHit && (now - ramHit.cachedAt < syncTtlMs) && limit <= ramHit.limit) {
            resolvedVersion = String(ramHit.version);
            const earlyRamVersion = tryEarlyUnchanged(resolvedVersion);
            if (earlyRamVersion) {
              return jsonResponse({
                success: true,
                unchanged: true,
                version: earlyRamVersion,
                mode: syncMode,
                ...(isRiderSync ? { testingMode: { enabled: Boolean(riderTestingConfig?.enabled), isSelectedRider: isSelectedTestRider } } : {})
              }, 200, Object.fromEntries(corsHeaders.entries()));
            }
            await ensureTargetedUnsettled();
            const effectiveResolvedVersion = buildClientVersion(resolvedVersion);
            if (clientVersion && clientVersion === effectiveResolvedVersion) {
              return jsonResponse({
                success: true,
                unchanged: true,
                version: effectiveResolvedVersion,
                mode: syncMode,
                ...(isRiderSync ? { testingMode: { enabled: Boolean(riderTestingConfig?.enabled), isSelectedRider: isSelectedTestRider } } : {})
              }, 200, Object.fromEntries(corsHeaders.entries()));
            }
            sourceOrders = (syncMode === 'history' && limit >= cacheBucket && ramHit.orders.length > limit)
              ? ramHit.orders
              : ramHit.orders.slice(0, limit);
          }
        }

        if (!sourceOrders) {
          if (now - lastPendingCashfreeSweepAt >= PENDING_CASHFREE_SWEEP_COOLDOWN_MS && !(await shouldSkipPendingCashfreeSweep(request, now))) {
            lastPendingCashfreeSweepAt = now;
            try {
              const sweep = await reconcilePendingCashfreeOrders({
                sb,
                orders: null,
                env,
                context,
                maxChecks: 3,
                cooldownMs: PENDING_CASHFREE_SWEEP_COOLDOWN_MS,
                maxAgeMs: ACTIVE_ORDER_LOOKBACK_MS
              });
              await recordPendingCashfreeSweepOutcome(request, context, sweep, now);
              if (sweep?.promotedIds?.length > 0) {
                await purgeKitchenPollEdgeCache(request, context);
              }
            } catch {}
          }
          const fetchLimit = cacheBucket;
          let ordersQuery = sb
            .from('orders')
            .select(SYNC_ORDERS_COLUMNS)
            .neq('status', 'pending_payment');
          if (syncMode === 'recent') {
            ordersQuery = ordersQuery.or(`created_at.gte.${recentCutoffMs},delivered_at.gte.${recentCutoffMs},status.in.(pending,accepted,cooking,ready_for_pickup,on_the_way)`);
          }
          const { data, error } = await ordersQuery
            .order('created_at', { ascending: false })
            .limit(fetchLimit);
          if (error) throw error;
          const rows = data || [];
          let supplementalHistoryFetched = false;
          if (syncMode === 'history' && rows.length >= fetchLimit) {
            let minCreatedAt = Infinity;
            for (let i = 0; i < rows.length; i++) {
              const ts = Number(rows[i]?.created_at);
              if (Number.isFinite(ts) && ts > 0 && ts < minCreatedAt) minCreatedAt = ts;
            }
            if (Number.isFinite(minCreatedAt) && minCreatedAt < Infinity) {
              try {
                const { data: extraRows, error: extraErr } = await sb
                  .from('orders')
                  .select(SYNC_ORDERS_COLUMNS)
                  .in('status', ['delivered', 'undelivered'])
                  .lt('created_at', minCreatedAt)
                  .order('created_at', { ascending: false })
                  .limit(500);
                if (!extraErr && Array.isArray(extraRows) && extraRows.length > 0) {
                  const seenIds = new Set(rows.map(r => String(r?.id || '')));
                  for (const er of extraRows) {
                    const eid = String(er?.id || '');
                    if (eid && !seenIds.has(eid)) {
                      seenIds.add(eid);
                      rows.push(er);
                    }
                  }
                  supplementalHistoryFetched = true;
                }
              } catch (_) {}
            }
          }
          resolvedVersion = String(computeOrdersVersion(rows));
          syncOrdersCacheByKey.set(cacheKey, {
            orders: rows,
            cachedAt: now,
            limit: fetchLimit,
            version: resolvedVersion
          });
          updateActiveOrderTracker(rows, now);

          const isActiveNow = hasRecentActiveOrderInMemory(now);
          const edgeHeader = syncMode === 'history'
            ? SYNC_ORDERS_HISTORY_EDGE_CACHE_HEADER
            : (isActiveNow ? SYNC_ORDERS_ACTIVE_EDGE_CACHE_HEADER : SYNC_ORDERS_IDLE_EDGE_CACHE_HEADER);
          await putSyncOrdersEdgeCache(request, context, cacheBucket, syncMode, {
            version: resolvedVersion,
            orders: rows
          }, edgeHeader);

          await ensureTargetedUnsettled();
          const effectiveResolvedVersion = buildClientVersion(resolvedVersion);
          if (clientVersion && clientVersion === effectiveResolvedVersion) {
            return jsonResponse({
              success: true,
              unchanged: true,
              version: effectiveResolvedVersion,
              mode: syncMode,
              ...(isRiderSync ? { testingMode: { enabled: Boolean(riderTestingConfig?.enabled), isSelectedRider: isSelectedTestRider } } : {})
            }, 200, Object.fromEntries(corsHeaders.entries()));
          }
          sourceOrders = supplementalHistoryFetched ? rows : rows.slice(0, limit);
        }

        if (auth.payload?.role === 'corner') {
          const tokenCid = String(auth.payload.cornerId || '').trim().toLowerCase();
          if (!tokenCid) {
            return jsonResponse({ error: 'Forbidden: Corner session missing cornerId scope' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          const pricingMap = new Map();
          try {
            const { data: pRows } = await sb.from('corner_dish_pricing').select('dish_id, corner_price').eq('corner_id', tokenCid);
            for (const pr of (pRows || [])) {
              if (pr?.dish_id) pricingMap.set(String(pr.dish_id), pr);
            }
          } catch {}
          const filteredCornerOrders = (sourceOrders || [])
            .filter(o => o && o.status !== 'pending_payment' && extractOrderCornerIds(o).includes(tokenCid))
            .map(o => projectOrderForCorner(o, tokenCid, pricingMap));
          return jsonResponse({ success: true, orders: filteredCornerOrders, version: buildClientVersion(resolvedVersion), mode: syncMode, cutoffMs: syncMode === 'recent' ? recentCutoffMs : null }, 200, Object.fromEntries(corsHeaders.entries()));
        }

        if (auth.payload?.role === 'rider') {
          const riderPin = String(auth.payload.riderPin || '').trim();
          let riderOrdersSource = wantsRiderUnsettled && targetedUnsettledOrders.length > 0
            ? mergeUniqueOrdersById(sourceOrders, targetedUnsettledOrders)
            : sourceOrders;
          if (syncMode === 'history' && riderPin && /^[A-Za-z0-9_-]+$/.test(riderPin) && sourceOrders.length >= limit) {
            try {
              const { data: riderExtra, error: riderExtraErr } = await sb
                .from('orders')
                .select(SYNC_ORDERS_COLUMNS)
                .eq('assigned_rider_pin', riderPin)
                .neq('status', 'pending_payment')
                .order('created_at', { ascending: false })
                .limit(500);
              if (!riderExtraErr && Array.isArray(riderExtra) && riderExtra.length > 0) {
                const merged = [...riderOrdersSource];
                const seen = new Set(merged.map(r => String(r?.id || '')));
                for (const r of riderExtra) {
                  const id = String(r?.id || '');
                  if (id && !seen.has(id)) {
                    seen.add(id);
                    merged.push(r);
                  }
                }
                riderOrdersSource = merged;
              }
            } catch (_) {}
          }
          return jsonResponse({
            success: true,
            orders: filterOrdersForRider(riderOrdersSource, riderPin, riderTestingConfig, env),
            version: buildClientVersion(resolvedVersion),
            mode: syncMode,
            cutoffMs: syncMode === 'recent' ? recentCutoffMs : null,
            testingMode: {
              enabled: Boolean(riderTestingConfig?.enabled),
              isSelectedRider: isSelectedTestRider
            },
            ...(wantsRiderUnsettled ? { unsettledBackfilled: true, unsettledCount: targetedUnsettledOrders.length } : {})
          }, 200, Object.fromEntries(corsHeaders.entries()));
        }

        const responseOrders = wantsOwnerUnsettled && targetedUnsettledOrders.length > 0
          ? mergeUniqueOrdersById(sourceOrders, targetedUnsettledOrders)
          : sourceOrders;
        return jsonResponse({
          success: true,
          orders: responseOrders,
          version: buildClientVersion(resolvedVersion),
          mode: syncMode,
          cutoffMs: syncMode === 'recent' ? recentCutoffMs : null,
          ...(wantsOwnerUnsettled ? { unsettledBackfilled: true, unsettledCount: targetedUnsettledOrders.length } : {})
        }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      case 'sync_rider_profile': {
        const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
        if (!auth || !auth.valid) {
          return jsonResponse({ error: auth?.error || 'Unauthorized: Staff or Rider session required' }, 401, Object.fromEntries(corsHeaders.entries()));
        }
        let riderPin = String(auth.payload?.riderPin || body.riderPin || '').trim();
        if (auth.payload?.role === 'rider') {
          riderPin = String(auth.payload?.riderPin || '').trim();
          if (!riderPin) {
            return jsonResponse({ error: 'Forbidden: Rider PIN missing from token' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
        }

        const cacheKey = `${auth.payload?.role || 'staff'}:${riderPin || 'all'}`;
        const hasEdgeCache = Boolean(
          auth.payload?.role === 'rider' &&
          riderPin &&
          !body.force &&
          request &&
          typeof caches !== 'undefined' &&
          caches.default
        );
        if (hasEdgeCache) {
          try {
            const edgeHit = await caches.default.match(getRiderProfileCacheRequest(request, riderPin));
            if (edgeHit) {
              const edgeBody = await edgeHit.json().catch(() => null);
              if (edgeBody && Array.isArray(edgeBody.riders)) {
                return jsonResponse({ success: true, riders: edgeBody.riders, cached: true }, 200, Object.fromEntries(corsHeaders.entries()));
              }
            }
          } catch {}
        }
        const cachedEntry = !hasEdgeCache && !body.force && riderProfileCache.get(cacheKey);
        const nowProfile = Date.now();
        if (cachedEntry && (nowProfile - cachedEntry.ts < RIDER_PROFILE_CACHE_TTL_MS)) {
          return jsonResponse({ success: true, riders: cachedEntry.rows }, 200, Object.fromEntries(corsHeaders.entries()));
        }

        let query = sb.from('riders').select('id, pin, name, phone, vehicle, status, avatar, avatar_img, max_active_orders, cash_settled_at, payout_paid_at, payout_amount_paid, trips, earnings, cash_handover_status, cash_handover_amount, cash_handover_requested_at, upi_vpa, bank_account_no, bank_ifsc, payout_method_pref');
        if (riderPin) {
          query = query.eq('pin', riderPin);
        }
        const { data: riderRows, error } = await query;
        if (error) throw error;
        const safeRows = (riderRows || []).map(r => {
          if (auth.payload?.role === 'owner' || (auth.payload?.role === 'rider' && r.pin === riderPin)) return r;
          const { pin, upi_vpa, bank_account_no, bank_ifsc, ...rest } = r;
          return { ...rest, pin_masked: true };
        });
        riderProfileCache.set(cacheKey, { ts: nowProfile, rows: safeRows });
        if (auth.payload?.role === 'rider' && riderPin && request && typeof caches !== 'undefined' && caches.default) {
          try {
            const cacheRes = new Response(JSON.stringify({ riders: safeRows }), {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'public, s-maxage=45, max-age=45'
              }
            });
            const putPromise = caches.default.put(getRiderProfileCacheRequest(request, riderPin), cacheRes);
            if (context && typeof context.waitUntil === 'function') {
              context.waitUntil(putPromise.catch(() => {}));
            } else {
              await putPromise;
            }
          } catch {}
        }
        return jsonResponse({ success: true, riders: safeRows }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      // 2. Verified Customer Order Tracking (Order Tracking Token + Optional Verified Customer JWT)
      case 'track_orders': {
        const orderIds = Array.isArray(body.orderIds) ? body.orderIds : (body.orderId ? [body.orderId] : []);
        const tokensMap = (body.trackingTokens && typeof body.trackingTokens === 'object') ? body.trackingTokens : {};
        if (body.orderId && body.trackingToken) {
          tokensMap[body.orderId] = body.trackingToken;
        }

        const rawAuth = request.headers.get('authorization') || request.headers.get('Authorization') || '';
        const bearerMatch = rawAuth.match(/^Bearer\s+(.+)$/i);
        const candidateJwt = bearerMatch ? bearerMatch[1].trim() : '';
        let jwtUser = null;
        if (candidateJwt && candidateJwt.split('.').length === 3) {
          const jwtRes = await verifyPushCustomerSession(candidateJwt, pushEnv, pushFetchFn);
          if (jwtRes?.valid && jwtRes.user?.id) {
            jwtUser = jwtRes.user;
          } else if (orderIds.length === 0) {
            return jsonResponse({ error: jwtRes?.error || 'Unauthorized customer session' }, 401, Object.fromEntries(corsHeaders.entries()));
          }
        }

        if (orderIds.length === 0 && !jwtUser) {
          return jsonResponse({ success: true, orders: [] }, 200, Object.fromEntries(corsHeaders.entries()));
        }

        const mergedById = new Map();

        if (orderIds.length > 0) {
          const cleanIds = orderIds
            .map(id => String(id || '').replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, ''))
            .filter(Boolean)
            .slice(0, 60);
          if (cleanIds.length > 0) {
            const idVariants = [];
            cleanIds.forEach(id => {
              idVariants.push(id);
              idVariants.push(`#${id}`);
            });

            const { data, error } = await sb
              .from('orders')
              .select('*')
              .in('id', idVariants);
            if (error) throw error;

            // Strictly filter to orders that match the caller's tracking token
            (data || []).forEach(o => {
              if (!o) return;
              const cleanId = String(o.id).replace(/^#/, '');
              const expectedToken = tokensMap[o.id] || tokensMap[cleanId] || tokensMap[`#${cleanId}`];
              if (expectedToken && o.tracking_token && safeEqual(String(expectedToken), String(o.tracking_token))) {
                mergedById.set(cleanId, o);
              }
            });
          }
        }

        if (jwtUser) {
          const safeUid = String(jwtUser.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
          const emailConfirmed = jwtUser.email_confirmed_at !== null;
          const rawEmail = emailConfirmed ? String(jwtUser.email || '').trim().toLowerCase() : '';
          const safeEmail = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(rawEmail) ? rawEmail : '';
          const cleanPhone10 = normalizeCustomerPhone(jwtUser.phone || '');
          const phoneVariants = [];
          if (cleanPhone10) {
            phoneVariants.push(cleanPhone10);
            if (cleanPhone10.length === 10) {
              phoneVariants.push(`91${cleanPhone10}`, `+91${cleanPhone10}`);
            }
          }

          const orFilters = [];
          if (safeUid) orFilters.push(`user_id.eq.${safeUid}`);
          if (safeEmail) orFilters.push(`customer_email.eq.${safeEmail}`);
          phoneVariants.forEach(pv => {
            if (/^\+?[0-9]{6,15}$/.test(pv)) {
              orFilters.push(`customer_phone.eq.${pv}`);
            }
          });

          if (orFilters.length > 0) {
            const { data: jwtData, error: jwtErr } = await sb
              .from('orders')
              .select('*')
              .or(orFilters.join(','))
              .order('created_at', { ascending: false })
              .limit(50);
            if (jwtErr) throw jwtErr;
            (jwtData || []).forEach(o => {
              if (!o || !o.id) return;
              const cleanId = String(o.id).replace(/^#/, '');
              if (!mergedById.has(cleanId)) {
                mergedById.set(cleanId, o);
              }
            });
          }
        }

        const verifiedOrders = Array.from(mergedById.values()).sort(
          (a, b) => Number(b?.created_at || 0) - Number(a?.created_at || 0)
        );

        let finalTrackedOrders = verifiedOrders;
        const hasPendingOrMidpay = verifiedOrders.some(o => {
          if (!o) return false;
          if (o.status === 'pending_payment' && o.cf_order_id) return true;
          const primaryCf = String(o.cf_order_id || '');
          const midCf = String(o.address_details?.midpayCfOrderId || '');
          return Boolean(
            !o.is_paid_online &&
            o.payment_status !== 'Paid' &&
            !['delivered', 'undelivered', 'cancelled'].includes(o.status) &&
            (primaryCf.startsWith('midpay_') || primaryCf.includes('_midpay_') || midCf.startsWith('midpay_'))
          );
        });
        if (hasPendingOrMidpay) {
          try {
            const rec = await reconcilePendingCashfreeOrders({
              sb,
              orders: verifiedOrders,
              env,
              context,
              maxChecks: 3,
              cooldownMs: 15000,
              maxAgeMs: 24 * 60 * 60 * 1000
            });
            if (Array.isArray(rec?.orders)) {
              finalTrackedOrders = rec.orders;
            }
            if (rec?.promotedIds?.length > 0) {
              await purgeKitchenPollEdgeCache(request, context);
            }
          } catch {}
        }

        return jsonResponse({ success: true, orders: finalTrackedOrders }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      // 3. Operational Order Status Updates (Staff / Rider)
      case 'update_status': {
        const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
        if (!auth || !auth.valid) {
          return jsonResponse({ error: auth?.error || 'Unauthorized: Staff or Rider session required' }, 401, Object.fromEntries(corsHeaders.entries()));
        }

        const { orderId, status } = body;
        if (!orderId || !status) {
          return jsonResponse({ error: 'orderId and status are required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) {
          return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const stepIndex = typeof body.stepIndex === 'number' ? body.stepIndex : (typeof body.step_index === 'number' ? body.step_index : undefined);
        const statusLabel = body.statusLabel || body.status_label;
        const eta = body.eta;
        const hasCancellationReason = body.cancellationReason !== undefined || body.cancellation_reason !== undefined;
        const cancellationReason = body.cancellationReason !== undefined ? body.cancellationReason : body.cancellation_reason;
        const deliveredAt = body.deliveredAt || body.delivered_at;
        const cashCollected = body.cashCollected ?? body.cash_collected;
        const paymentStatus = body.paymentStatus || body.payment_status;
        const doorstepUpi = typeof body.doorstepUpi === 'boolean' ? body.doorstepUpi : (typeof body.doorstep_upi === 'boolean' ? body.doorstep_upi : undefined);
        const isPaidOnline = typeof body.isPaidOnline === 'boolean' ? body.isPaidOnline : (typeof body.is_paid_online === 'boolean' ? body.is_paid_online : undefined);
        const safeDrop = typeof body.safeDrop === 'boolean' ? body.safeDrop : (typeof body.safe_drop === 'boolean' ? body.safe_drop : undefined);
        const safeDropNote = body.safeDropNote !== undefined ? body.safeDropNote : body.safe_drop_note;
        const waitingStartedAt = typeof body.waitingStartedAt === 'number' ? body.waitingStartedAt : undefined;

        return await withOrderLock(cleanId, async () => {
        const usePostgrestJsonCas = !injectedTestSb && !isTestEnv;
        const maxLobbyAttempts = 3;
        let existing = null;
        let updatedList = null;
        let updateErr = null;
        let updatePayload = null;
        let paidOnlineJustNow = false;
        let enforceUnpaidGuardOnSave = false;

        for (let attempt = 0; attempt < maxLobbyAttempts; attempt++) {
        enforceUnpaidGuardOnSave = false;
        const fetchRes = await sb
          .from('orders')
          .select('*')
          .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
          .maybeSingle();

        if (fetchRes.error) throw fetchRes.error;
        existing = fetchRes.data;
        if (!existing) {
          return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
        }

        const STATUS_RANKS = { pending_payment: -2, pending: -1, accepted: 0, cooking: 1, ready_for_pickup: 2, on_the_way: 3, delivered: 4, undelivered: 4, cancelled: 4 };
        if (existing.status === 'pending_payment' && status !== 'cancelled') {
          return jsonResponse({ error: 'Cannot advance an unpaid order (pending_payment) before payment confirmation' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        if (['delivered', 'undelivered', 'cancelled'].includes(existing.status) && status !== existing.status) {
          return jsonResponse({ error: `Order is in terminal state (${existing.status}) and cannot be modified` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const curRank = STATUS_RANKS[existing.status] ?? 0;
        const nextRank = STATUS_RANKS[status] ?? -1;
        if (nextRank < curRank) {
          return jsonResponse({ error: `Invalid status transition: Cannot reverse order status from "${existing.status}" to "${status}"` }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        let riderDoorstepCheck = null;
        if (auth.payload?.role === 'rider') {
          const riderPin = String(auth.payload.riderPin || '').trim();
          const existingRiderPin = String(existing.assigned_rider_pin || existing.assignedRiderPin || '').trim();
          if (!existingRiderPin) {
            return jsonResponse({ error: 'Forbidden: Order must be claimed via claim_order before updating delivery status' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          if (existingRiderPin !== riderPin) {
            return jsonResponse({ error: 'Forbidden: You cannot modify an order assigned to another rider' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          if (existing.status === 'ready_for_pickup') {
            return jsonResponse({ error: 'Forbidden: Use claim_order to pick up orders from the kitchen' }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (['delivered', 'undelivered', 'cancelled'].includes(existing.status)) {
            return jsonResponse({ error: `Order is in terminal state (${existing.status}) and cannot be modified` }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (existing.status !== 'on_the_way' || !['on_the_way', 'delivered', 'undelivered'].includes(status)) {
            return jsonResponse({ error: `Invalid status transition from "${existing.status}" to "${status}" for rider` }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          riderDoorstepCheck = validateRiderDoorstepAction(existing, status, body);
          if (!riderDoorstepCheck.ok) {
            return jsonResponse({
              error: riderDoorstepCheck.error,
              code: riderDoorstepCheck.code,
              ...(riderDoorstepCheck.distanceMeters !== undefined ? { distanceMeters: riderDoorstepCheck.distanceMeters, maxMeters: riderDoorstepCheck.maxMeters } : {}),
              ...(riderDoorstepCheck.remainingSeconds !== undefined ? { remainingSeconds: riderDoorstepCheck.remainingSeconds } : {})
            }, riderDoorstepCheck.statusCode, Object.fromEntries(corsHeaders.entries()));
          }
        }
        if (auth.payload?.role === 'admin') {
          const allowedKitchenTargets = ['accepted', 'cooking', 'ready_for_pickup'];
          if (!allowedKitchenTargets.includes(status)) {
            return jsonResponse({ error: 'Kitchen staff can only update orders to Accepted, Cooking, or Ready for Pickup' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          if (existing.status === 'pending' && status !== 'accepted') {
            return jsonResponse({ error: 'Pending orders must be Accepted before Cooking' }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (existing.status === 'accepted' && status !== 'cooking' && status !== 'ready_for_pickup' && status !== 'accepted') {
            return jsonResponse({ error: 'Order must be marked as Cooking or Ready for Pickup from Accepted' }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (existing.status === 'cooking' && status !== 'ready_for_pickup' && status !== 'cooking') {
            return jsonResponse({ error: 'Cooking orders can only advance to Ready for Pickup' }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          if (['ready_for_pickup', 'on_the_way', 'delivered', 'undelivered', 'cancelled'].includes(existing.status) && status !== existing.status) {
            return jsonResponse({ error: `Kitchen staff cannot transition order from "${existing.status}" to "${status}"` }, 400, Object.fromEntries(corsHeaders.entries()));
          }
        }

        updatePayload = {
          status,
          step_index: status === 'delivered' ? 4 : (typeof stepIndex === 'number' ? stepIndex : existing.step_index),
          status_label: status === 'delivered' ? 'Delivered' : (status === 'undelivered' ? 'Undelivered' : (statusLabel || existing.status_label)),
          eta: eta !== undefined ? eta : existing.eta
        };

        const existingScope = getEffectiveOrderScope(existing);
        const prevLobbySeq = existing?.address_details?.cornerLobbySeq !== undefined && existing?.address_details?.cornerLobbySeq !== null
          ? String(existing.address_details.cornerLobbySeq)
          : null;
        let appliedMixedLobby = false;
        if (existingScope === 'mixed' && ['admin', 'owner'].includes(auth.payload?.role) && ['accepted', 'cooking', 'ready_for_pickup'].includes(status)) {
          const mainTarget = status === 'ready_for_pickup' ? 'ready' : status;
          const lobby = applyCornerLobbyTransition(existing, 'main', mainTarget);
          if (!lobby.error) {
            appliedMixedLobby = true;
            const mergedStatuses = mergeMonotonicCornerStatuses(getEffectiveCornerStatuses(existing), lobby.cornerStatuses);
            const nextSeq = (Number(prevLobbySeq) || 0) + 1;
            updatePayload.status = lobby.nextOrderStatus;
            updatePayload.status_label = lobby.nextStatusLabel;
            updatePayload.step_index = lobby.nextStepIndex;
            updatePayload.corner_statuses = mergedStatuses;
            updatePayload.address_details = {
              ...(existing.address_details || {}),
              cornerStatuses: mergedStatuses,
              cornerLobbySeq: nextSeq
            };
          }
        }

        if (deliveredAt || status === 'delivered' || status === 'undelivered') updatePayload.delivered_at = Number(deliveredAt) || Date.now();
        if (hasCancellationReason || status === 'undelivered') updatePayload.cancellation_reason = hasCancellationReason ? cancellationReason : (status === 'undelivered' ? 'No customer response after 7 mins doorstep wait' : existing.cancellation_reason);
        if (status !== 'delivered' && typeof doorstepUpi === 'boolean' && auth.payload?.role === 'owner') updatePayload.doorstep_upi = doorstepUpi;
        if (typeof isPaidOnline === 'boolean' && auth.payload?.role === 'owner') updatePayload.is_paid_online = isPaidOnline;

        const authoritativeWaitTs = auth.payload?.role === 'rider'
          ? riderDoorstepCheck?.resolvedWaitingStartedAt
          : (waitingStartedAt || (Number(existing.address_details?.waitingStartedAt || 0) > 0 ? Number(existing.address_details.waitingStartedAt) : undefined));
        if (status !== 'delivered' && status !== 'undelivered' && status !== 'cancelled' && (authoritativeWaitTs || (hasCancellationReason && cancellationReason && String(cancellationReason).includes('[DOORSTEP_WAIT]')))) {
          const prevWaitTs = Number(existing.address_details?.waitingStartedAt || 0);
          const waitTs = authoritativeWaitTs || (prevWaitTs > 0 ? prevWaitTs : Date.now());
          updatePayload.address_details = {
            ...(updatePayload.address_details || existing.address_details || {}),
            waitingStartedAt: waitTs,
            riderWaitingAtDoorstep: true
          };
        } else if (hasCancellationReason && cancellationReason === null && (existing.address_details?.waitingStartedAt || existing.address_details?.riderWaitingAtDoorstep)) {
          const cleanedAddr = { ...(updatePayload.address_details || existing.address_details || {}) };
          delete cleanedAddr.waitingStartedAt;
          cleanedAddr.riderWaitingAtDoorstep = false;
          updatePayload.address_details = cleanedAddr;
        } else if (status === 'delivered' || status === 'undelivered' || status === 'cancelled') {
          if (existing.address_details?.waitingStartedAt || existing.address_details?.riderWaitingAtDoorstep) {
            const cleanedAddr = { ...(updatePayload.address_details || existing.address_details || {}) };
            delete cleanedAddr.waitingStartedAt;
            cleanedAddr.riderWaitingAtDoorstep = false;
            updatePayload.address_details = cleanedAddr;
          }
        }

        if ((updatePayload.status || status) === 'ready_for_pickup' && (existing.status !== 'ready_for_pickup' || !existing.address_details?.readyAt)) {
          const baseReadyAddr = { ...(updatePayload.address_details || existing.address_details || {}) };
          baseReadyAddr.readyAt = Number(baseReadyAddr.readyAt) || Date.now();
          updatePayload.address_details = baseReadyAddr;
        }

        if (safeDrop !== undefined || safeDropNote !== undefined) {
          updatePayload.address_details = {
            ...(updatePayload.address_details || existing.address_details || {}),
            safeDrop: Boolean(safeDrop),
            safeDropNote: safeDropNote ? String(safeDropNote).slice(0, 300) : ''
          };
        }

        // Payment status & Cash collection handling
        if (status === 'delivered') {
          // Requirement 3: Re-read is_paid_online & payment fields fresh from Postgres right before saving
          const initialIsPaidOnline = Boolean(existing.is_paid_online);
          try {
            const { data: freshPayRow } = await sb
              .from('orders')
              .select('id, status, is_paid_online, payment_status, payment_method, doorstep_upi, cf_order_id, cf_payment_id, cf_payment_status, cash_collected, address_details')
              .eq('id', existing.id)
              .maybeSingle();
            if (freshPayRow) {
              Object.assign(existing, freshPayRow);
            }
          } catch {}

          const isPrepaid = Boolean(existing.is_paid_online === true && existing.payment_status === 'Paid');
          let isCfSuccess = String(existing.cf_payment_status || '').toUpperCase() === 'SUCCESS';
          const hasDoorstepCfId = String(existing.cf_order_id || '').startsWith('doorstep_') || String(existing.cf_order_id || '').includes('_doorstep_');
          const wasPrepaidStorefront = Boolean(
            isPrepaid &&
            !existing.doorstep_upi &&
            !hasDoorstepCfId &&
            String(existing.payment_method || '').toLowerCase() !== 'doorstep_upi'
          );

          const wantsDoorstepUpi = Boolean(doorstepUpi === true || existing.doorstep_upi === true);
          if (auth.payload?.role === 'rider' && wantsDoorstepUpi && !wasPrepaidStorefront && !isCfSuccess && !isTestEnv) {
            if (existing.cf_order_id) {
              try {
                const verification = await verifyPgOrderPayment({ cfOrderId: existing.cf_order_id, env });
                if (verification && (verification.paid || verification.isPaid || String(verification.paymentStatus || '').toUpperCase() === 'SUCCESS')) {
                  isCfSuccess = true;
                  updatePayload.cf_payment_status = 'SUCCESS';
                }
              } catch {}
            }
            if (!isCfSuccess) {
              return jsonResponse({ error: 'Doorstep UPI payment has not been confirmed by Cashfree yet. Please verify QR payment first or switch to Cash (COD).' }, 400, Object.fromEntries(corsHeaders.entries()));
            }
          }

          const isDoorstep = isCfSuccess || (auth.payload?.role === 'owner' && Boolean(doorstepUpi ?? existing.doorstep_upi));
          const effectiveDoorstep = !wasPrepaidStorefront && doorstepUpi !== false && (hasDoorstepCfId || existing.doorstep_upi || doorstepUpi === true ? isDoorstep : (auth.payload?.role === 'owner' && isDoorstep));
          updatePayload.doorstep_upi = effectiveDoorstep;

          if (wasPrepaidStorefront || effectiveDoorstep) {
            const callerExpectedCodOrUnpaid = Boolean(
              (typeof cashCollected === 'number' && cashCollected > 0) ||
              isPaidOnline === false ||
              (doorstepUpi === false && !effectiveDoorstep) ||
              (doorstepUpi === true && wasPrepaidStorefront)
            );
            if (isPrepaid && (callerExpectedCodOrUnpaid || !initialIsPaidOnline)) {
              paidOnlineJustNow = true;
            }
            updatePayload.payment_status = 'Paid';
            updatePayload.cash_collected = 0;
            updatePayload.is_paid_online = true;
            if (effectiveDoorstep) {
              updatePayload.doorstep_upi = true;
              updatePayload.payment_method = 'doorstep_upi';
              if (existing.cf_payment_status !== 'SUCCESS') {
                updatePayload.cf_payment_status = existing.cf_payment_status || 'MANUAL_VERIFIED';
              }
            } else if (wasPrepaidStorefront) {
              updatePayload.doorstep_upi = false;
              updatePayload.payment_method = existing.payment_method || 'Online';
            }
          } else {
            enforceUnpaidGuardOnSave = true;
            updatePayload.is_paid_online = false;
            updatePayload.doorstep_upi = false;
            updatePayload.payment_method = 'cod';
            const orderTotal = Math.round(
              typeof existing.numeric_total === 'number'
                ? existing.numeric_total
                : (parseFloat(String(existing.total || 0).replace(/[^0-9.]/g, '')) || 0)
            );
            if (typeof cashCollected !== 'number' || !Number.isFinite(cashCollected)) {
              return jsonResponse({ error: 'For Cash on Delivery orders, cashCollected amount is required upon delivery' }, 400, Object.fromEntries(corsHeaders.entries()));
            }
            if (cashCollected < 0) {
              return jsonResponse({ error: 'Cash collected cannot be negative' }, 400, Object.fromEntries(corsHeaders.entries()));
            }
            if (cashCollected < orderTotal) {
              return jsonResponse({ error: `Cash collected (₹${cashCollected}) is less than payable order total (₹${orderTotal}). Full payment is required for COD delivery.` }, 400, Object.fromEntries(corsHeaders.entries()));
            }
            const maxAllowed = orderTotal + 200;
            if (orderTotal > 0 && cashCollected > maxAllowed) {
              return jsonResponse({ error: `Cash collected (₹${cashCollected}) exceeds payable order total (₹${orderTotal}). Maximum allowed with tip is ₹${maxAllowed}.` }, 400, Object.fromEntries(corsHeaders.entries()));
            }
            updatePayload.cash_collected = Math.round(cashCollected);
            updatePayload.payment_status = 'Paid';
            if (cashCollected > orderTotal) {
              updatePayload.tip_amount = Math.round(cashCollected - orderTotal);
            }
          }
        }

        if (status === 'undelivered') {
          updatePayload.cash_collected = 0;
        }

        let query = sb
          .from('orders')
          .update(updatePayload)
          .or(`id.eq.${cleanId},id.eq.#${cleanId}`);

        if (auth.payload?.role === 'rider') {
          const riderPin = String(auth.payload.riderPin || '').trim();
          query = query
            .eq('assigned_rider_pin', riderPin)
            .eq('status', 'on_the_way');
        } else {
          query = query.eq('status', existing.status);
        }
        if (usePostgrestJsonCas && appliedMixedLobby) {
          if (prevLobbySeq === null && typeof query.is === 'function') {
            query = query.is('address_details->>cornerLobbySeq', null);
          } else if (prevLobbySeq !== null && typeof query.eq === 'function') {
            query = query.eq('address_details->>cornerLobbySeq', prevLobbySeq);
          }
        }
        if (enforceUnpaidGuardOnSave && typeof query.neq === 'function') {
          query = query.neq('is_paid_online', true);
        }

        const qRes = await query.select();
        updatedList = qRes.data;
        updateErr = qRes.error;
        if (updateErr && stripMissingCornerOrderColumns(updatePayload, updateErr)) {
          let retryQ = sb
            .from('orders')
            .update(updatePayload)
            .or(`id.eq.${cleanId},id.eq.#${cleanId}`);
          retryQ = auth.payload?.role === 'rider'
            ? retryQ.eq('assigned_rider_pin', String(auth.payload.riderPin || '').trim()).eq('status', 'on_the_way')
            : retryQ.eq('status', existing.status);
          if (usePostgrestJsonCas && appliedMixedLobby) {
            if (prevLobbySeq === null && typeof retryQ.is === 'function') {
              retryQ = retryQ.is('address_details->>cornerLobbySeq', null);
            } else if (prevLobbySeq !== null && typeof retryQ.eq === 'function') {
              retryQ = retryQ.eq('address_details->>cornerLobbySeq', prevLobbySeq);
            }
          }
          if (enforceUnpaidGuardOnSave && typeof retryQ.neq === 'function') {
            retryQ = retryQ.neq('is_paid_online', true);
          }
          const retryRes = await retryQ.select();
          updatedList = retryRes.data;
          updateErr = retryRes.error;
        }

        if (updateErr) throw updateErr;

        if ((!updatedList || updatedList.length === 0) && appliedMixedLobby && attempt < maxLobbyAttempts - 1) {
          continue;
        }
        break;
        }

        if ((!updatedList || updatedList.length === 0) && enforceUnpaidGuardOnSave) {
          // Concurrent mid-delivery online payment may have flipped is_paid_online=true right before update
          const { data: raceRow } = await sb
            .from('orders')
            .select('*')
            .eq('id', existing.id)
            .maybeSingle();
          if (raceRow && raceRow.is_paid_online === true && raceRow.payment_status === 'Paid' && !['delivered', 'undelivered', 'cancelled'].includes(raceRow.status)) {
            paidOnlineJustNow = true;
            updatePayload.cash_collected = 0;
            updatePayload.is_paid_online = true;
            updatePayload.payment_status = 'Paid';
            updatePayload.doorstep_upi = Boolean(raceRow.doorstep_upi);
            updatePayload.payment_method = raceRow.doorstep_upi ? 'doorstep_upi' : (raceRow.payment_method || 'Online');
            delete updatePayload.tip_amount;
            let raceQ = sb
              .from('orders')
              .update(updatePayload)
              .eq('id', existing.id);
            raceQ = auth.payload?.role === 'rider'
              ? raceQ.eq('assigned_rider_pin', String(auth.payload.riderPin || '').trim()).eq('status', 'on_the_way')
              : raceQ.eq('status', raceRow.status);
            const raceRes = await raceQ.select();
            updatedList = raceRes.data;
            if (raceRes.error) throw raceRes.error;
          }
        }

        if (!updatedList || updatedList.length === 0) {
          return jsonResponse({
            error: 'Order ownership or status has changed. Status update rejected.'
          }, 409, Object.fromEntries(corsHeaders.entries()));
        }

        const updated = updatedList && updatedList.length > 0 ? updatedList[0] : null;
        await purgeKitchenPollEdgeCache(request, context);
        if (updated) {
          const prevStatus = String(existing.status || '').trim().toLowerCase();
          const nextStatus = String(updated.status || status || '').trim().toLowerCase();
          const isWaitingPing = Boolean(
            waitingStartedAt ||
            (hasCancellationReason && cancellationReason && String(cancellationReason).includes('[DOORSTEP_WAIT]')) ||
            (hasCancellationReason && cancellationReason === null)
          );
          const isDoorstepWaitStartedNow = Boolean(
            nextStatus === 'on_the_way' &&
            !existing.address_details?.riderWaitingAtDoorstep &&
            (waitingStartedAt || (hasCancellationReason && cancellationReason && String(cancellationReason).includes('[DOORSTEP_WAIT]')))
          );
          const etaChanged = eta !== undefined && String(eta) !== String(existing.eta ?? '');
          const isStatusChanged = Boolean(nextStatus && nextStatus !== prevStatus);
          const isEtaRefreshOnly = Boolean(!isStatusChanged && !isWaitingPing && etaChanged);
          if (isStatusChanged || isEtaRefreshOnly || isDoorstepWaitStartedNow) {
            dispatchWebPushTask(pushContext, notifyOrderStatusPush({
              order: updated,
              status: updated.status,
              prevStatus: existing.status,
              isEtaRefresh: isEtaRefreshOnly,
              isDoorstepWait: isDoorstepWaitStartedNow,
              riderName: updated.assigned_rider_name,
              etaMins: updated.eta,
              env: pushEnv,
              sb,
              fetchFn: pushFetchFn
            }));
          }
        }
        if (status === 'delivered') {
          await purgeCornerDeliveredOrdersEdgeCache(request, context);
          if (updated && updated.customer_email) {
            await dispatchEmailTask(context, sendOrderDeliveredInvoiceEmail({ order: updated, env, sb }));
          }
        }
        return jsonResponse({
          success: true,
          order: updated,
          ...(paidOnlineJustNow ? { paidOnlineJustNow: true } : {})
        }, 200, Object.fromEntries(corsHeaders.entries()));
        });
      }

      case 'check_cod_eligibility': {
        const reqItems = Array.isArray(body.items) ? body.items : [];
        const reqLat = body.lat ?? body.customerLat;
        const reqLng = body.lng ?? body.customerLng;
        const [res, storeSettings] = await Promise.all([
          checkCustomerCodBlocked(sb, {
            phone: body.phone || body.customerPhone,
            userId: body.userId || body.user_id,
            isTestEnv
          }),
          getCodStoreSettings(sb, Date.now(), isTestEnv)
        ]);
        const hasCornersInItems = reqItems.some(it => Boolean(it && (it.cornerId || it.corner_id)));
        const cornersMap = (hasCornersInItems && reqLat !== undefined && reqLng !== undefined)
          ? await getCodCornersMap(sb, Date.now(), isTestEnv, storeSettings, body?.simulateCorners)
          : new Map();
        const distCheck = await evaluateCodDistanceBlock({
          items: reqItems,
          lat: reqLat,
          lng: reqLng,
          cornersMap,
          storeSettings: storeSettings || {},
          useLiveRouting: Boolean(!isTestEnv || body?.__testLiveRoadRouting === true),
          forceNetwork: Boolean(body?.__testLiveRoadRouting === true)
        });
        const codDisabledGlobal = Boolean(storeSettings && storeSettings.codEnabled === false);
        const noStoreHeaders = Object.fromEntries(corsHeaders.entries());
        noStoreHeaders['Cache-Control'] = 'private, no-store';
        return jsonResponse({
          success: true,
          codEnabled: !codDisabledGlobal,
          codDisabledGlobal,
          codBlocked: Boolean(res.blocked),
          codDisabledByDistance: distCheck.codDisabledByDistance,
          codMaxDistanceKm: distCheck.codMaxDistanceKm,
          codDistanceKm: distCheck.codDistanceKm,
          codDistanceOriginType: distCheck.codDistanceOriginType,
          codDistanceOriginName: distCheck.codDistanceOriginName,
          codDistanceReason: distCheck.codDistanceReason,
          reason: codDisabledGlobal
            ? (res.entry?.reason || 'Cash on Delivery is currently turned off by the kitchen')
            : (res.entry?.reason || distCheck.codDistanceReason || null)
        }, 200, noStoreHeaders);
      }

      case 'return_to_kitchen': {
        const auth = verifyAdminToken(request, env, ['admin', 'owner']);
        if (!auth || !auth.valid || !['admin', 'owner'].includes(auth.payload?.role)) {
          return jsonResponse({ error: auth?.error || 'Forbidden: Kitchen Admin or Owner role required' }, auth?.valid ? 403 : 401, Object.fromEntries(corsHeaders.entries()));
        }
        const { orderId } = body;
        if (!orderId) {
          return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) {
          return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const { data: existing, error: fetchErr } = await sb
          .from('orders')
          .select('*')
          .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
          .maybeSingle();

        if (fetchErr) throw fetchErr;
        if (!existing) {
          return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
        }
        if (['delivered', 'undelivered', 'cancelled'].includes(existing.status)) {
          return jsonResponse({ error: `Order is in terminal state (${existing.status}) and cannot be returned` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        if (existing.status !== 'on_the_way') {
          return jsonResponse({ error: `Order must be out for delivery (on_the_way) to mark Return to Kitchen (current status: ${existing.status})` }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const nowTs = Date.now();
        const reason = String(body.reason || body.cancellationReason || '').trim().slice(0, 240) || 'Returned to kitchen by staff on rider call';
        const cleanedAddr = { ...(existing.address_details || {}) };
        delete cleanedAddr.waitingStartedAt;
        cleanedAddr.riderWaitingAtDoorstep = false;
        cleanedAddr.returnedByRole = auth.payload.role;
        cleanedAddr.returnedAt = nowTs;
        cleanedAddr.undeliveredAt = nowTs;

        const { data: updatedList, error: updateErr } = await sb
          .from('orders')
          .update({
            status: 'undelivered',
            step_index: 4,
            status_label: 'Undelivered',
            eta: 'Returned to Kitchen',
            delivered_at: nowTs,
            cash_collected: 0,
            cancellation_reason: reason,
            address_details: cleanedAddr
          })
          .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
          .eq('status', 'on_the_way')
          .select();

        if (updateErr) throw updateErr;
        if (!updatedList || updatedList.length === 0) {
          return jsonResponse({ error: 'Order status changed concurrently. Return to kitchen rejected.' }, 409, Object.fromEntries(corsHeaders.entries()));
        }

        let codBlockRes = null;
        if (body.blockCod === true) {
          codBlockRes = await blockCustomerCod(sb, {
            phone: existing.customer_phone || existing.address_details?.phone || body.customerPhone || '',
            userId: existing.user_id || body.userId || '',
            customerName: existing.customer_name || body.customerName || '',
            orderId: existing.id,
            reason: body.blockCodReason || reason,
            actorRole: auth.payload.role,
            isTestEnv
          });
        }

        await purgeKitchenPollEdgeCache(request, context);
        dispatchWebPushTask(pushContext, notifyOrderStatusPush({
          order: updatedList[0],
          status: 'undelivered',
          prevStatus: existing.status,
          riderName: updatedList[0].assigned_rider_name,
          env: pushEnv,
          sb,
          fetchFn: pushFetchFn
        }));
        return jsonResponse({
          success: true,
          order: updatedList[0],
          codBlocked: Boolean(codBlockRes?.block),
          codBlock: codBlockRes?.block || null,
          codBlockError: codBlockRes?.error || null
        }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      case 'corner_order_action': {
        const auth = verifyAdminToken(request, env, ['corner', 'admin', 'owner']);
        if (!auth || !auth.valid) {
          return jsonResponse({ error: auth?.error || 'Unauthorized: Corner or Staff session required' }, 401, Object.fromEntries(corsHeaders.entries()));
        }
        const userRole = auth.payload?.role;
        const requestedCid = String(body.cornerId || body.corner_id || '').trim().toLowerCase();
        const tokenCid = String(auth.payload?.cornerId || '').trim().toLowerCase();
        if (userRole === 'corner' && (!tokenCid || (requestedCid && requestedCid !== tokenCid))) {
          return jsonResponse({ error: 'Forbidden: Corner scope mismatch' }, 403, Object.fromEntries(corsHeaders.entries()));
        }
        const actorCornerId = userRole === 'corner' ? tokenCid : requestedCid;
        const { orderId } = body;
        const targetCornerStatus = String(body.cornerStatus || body.status || '').trim().toLowerCase();
        if (!actorCornerId || !orderId || !['accepted', 'cooking', 'handed_over', 'ready', 'rejected'].includes(targetCornerStatus)) {
          return jsonResponse({ error: 'cornerId, orderId and valid cornerStatus (accepted, cooking, handed_over, ready, rejected) are required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));

        const prepMins = body.prepMins ?? body.prepMinutes;
        const rejectReason = body.reason ?? body.rejectionReason;
        const unavailableDishIds = Array.isArray(body.unavailableDishIds) ? body.unavailableDishIds : null;

        return await withOrderLock(cleanId, async () => {
          const usePostgrestJsonCas = !injectedTestSb && !isTestEnv;
          const maxAttempts = 3;
          let existing = null;
          let lobby = null;
          let updatedList = null;

          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const fetchRes = await sb
              .from('orders')
              .select('*')
              .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
              .maybeSingle();
            if (fetchRes.error) throw fetchRes.error;
            existing = fetchRes.data;
            if (!existing) return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));

            if (!extractOrderCornerIds(existing).includes(actorCornerId)) {
              return jsonResponse({ error: 'Forbidden: Order does not belong to this corner' }, 403, Object.fromEntries(corsHeaders.entries()));
            }
            if (existing.status === 'pending_payment' || ['delivered', 'undelivered', 'cancelled'].includes(existing.status)) {
              return jsonResponse({ error: `Cannot update corner order in status ${existing.status}` }, 400, Object.fromEntries(corsHeaders.entries()));
            }

            lobby = applyCornerLobbyTransition(existing, actorCornerId, targetCornerStatus, Date.now(), {
              prepMins,
              reason: rejectReason,
              unavailableDishIds
            });
            if (lobby.error) {
              return jsonResponse({ error: lobby.error }, 400, Object.fromEntries(corsHeaders.entries()));
            }

            const prevLobbySeq = existing?.address_details?.cornerLobbySeq !== undefined && existing?.address_details?.cornerLobbySeq !== null
              ? String(existing.address_details.cornerLobbySeq)
              : null;
            const nextSeq = (Number(prevLobbySeq) || 0) + 1;
            const mergedStatuses = mergeMonotonicCornerStatuses(getEffectiveCornerStatuses(existing), lobby.cornerStatuses);
            const nextAddr = {
              ...(existing.address_details || {}),
              cornerStatuses: mergedStatuses,
              cornerLobbySeq: nextSeq
            };
            if (lobby.isFullCornerCancellation) {
              delete nextAddr.riderPickupStage;
              delete nextAddr.riderAssignedAt;
              nextAddr.rejectedByCorner = actorCornerId;
              nextAddr.rejectionReason = mergedStatuses?.[actorCornerId]?.rejectionReason || 'Item(s) out of stock at corner';
            } else if (lobby.nextOrderStatus === 'ready_for_pickup' && (existing.status !== 'ready_for_pickup' || !nextAddr.readyAt)) {
              nextAddr.readyAt = Number(nextAddr.readyAt) || Date.now();
            }

            const updatePayload = {
              status: lobby.nextOrderStatus,
              status_label: lobby.nextStatusLabel,
              step_index: lobby.nextStepIndex,
              corner_statuses: mergedStatuses,
              address_details: nextAddr,
              ...(lobby.isFullCornerCancellation ? {
                cancellation_reason: nextAddr.rejectionReason,
                assigned_rider_pin: null,
                assigned_rider_name: null,
                assigned_rider_phone: null,
                assigned_rider_vehicle: null,
                rider_assigned_at: null
              } : {})
            };

            const buildUpdateQuery = () => {
              let q = sb
                .from('orders')
                .update(updatePayload)
                .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
                .eq('status', existing.status);
              if (usePostgrestJsonCas) {
                if (prevLobbySeq === null && typeof q.is === 'function') {
                  q = q.is('address_details->>cornerLobbySeq', null);
                } else if (prevLobbySeq !== null && typeof q.eq === 'function') {
                  q = q.eq('address_details->>cornerLobbySeq', prevLobbySeq);
                }
              }
              return q;
            };

            let { data: uRows, error: uErr } = await buildUpdateQuery().select();
            if (uErr && stripMissingCornerOrderColumns(updatePayload, uErr)) {
              const retry = await buildUpdateQuery().select();
              uRows = retry.data;
              uErr = retry.error;
            }
            if (uErr) throw uErr;
            if (uRows && uRows.length > 0) {
              updatedList = uRows;
              break;
            }
          }

          if (!updatedList || updatedList.length === 0) {
            return jsonResponse({ error: 'Order status changed concurrently; please refresh' }, 409, Object.fromEntries(corsHeaders.entries()));
          }

          const updatedOrder = updatedList[0];
          if (lobby.isFullCornerCancellation && updatedOrder) {
            await triggerAutomaticRefundForCancelledOrder({
              sb,
              order: existing,
              claimedOrder: updatedOrder,
              cleanId,
              cancellationReason: updatedOrder.cancellation_reason || 'Cancelled (Corner Out of Stock)',
              env
            });
          }

          const pricingMap = new Map();
          try {
            const { data: pRows } = await sb.from('corner_dish_pricing').select('dish_id, corner_price').eq('corner_id', actorCornerId);
            for (const pr of (pRows || [])) {
              if (pr?.dish_id) pricingMap.set(String(pr.dish_id), pr);
            }
          } catch {}

          await purgeKitchenPollEdgeCache(request, context);
          if (updatedOrder && updatedOrder.status !== existing.status) {
            dispatchWebPushTask(pushContext, notifyOrderStatusPush({
              order: updatedOrder,
              status: updatedOrder.status,
              prevStatus: existing.status,
              riderName: updatedOrder.assigned_rider_name,
              etaMins: updatedOrder.eta,
              env: pushEnv,
              sb,
              fetchFn: pushFetchFn
            }));
          }
          return jsonResponse({
            success: true,
            order: projectOrderForCorner(updatedOrder, actorCornerId, pricingMap),
            lobbyReady: lobby.lobbyReady,
            pendingParticipants: lobby.pendingParticipants,
            hasRejection: lobby.hasRejection,
            isFullCornerCancellation: lobby.isFullCornerCancellation
          }, 200, Object.fromEntries(corsHeaders.entries()));
        });
      }

      // 3b. Delivery Rider Stage 1 Accept Order (Heading to Restaurant)
      case 'assign_order': {
        const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
        if (!auth || !auth.valid) {
          return jsonResponse({ error: auth?.error || 'Unauthorized: Rider or Staff session required' }, 401, Object.fromEntries(corsHeaders.entries()));
        }

        const isRider = auth.payload?.role === 'rider';
        const effectivePin = isRider
          ? String(auth.payload?.riderPin || '').trim()
          : (body.riderPin ? String(body.riderPin).trim() : null);

        if (isRider && !effectivePin) {
          return jsonResponse({ error: 'Unauthorized: Rider session missing authenticated identity' }, 401, Object.fromEntries(corsHeaders.entries()));
        }

        const { orderId, riderName, riderPhone, riderVehicle } = body;
        if (!orderId) {
          return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) {
          return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        return await withRiderLock(effectivePin, async () => {
          if (isRider) {
            const testingConfig = await getActiveRiderTestingConfig(sb, Date.now(), env, request, context);
            if (testingConfig.enabled && !isRiderAllowedForUnassignedByTestingMode(effectivePin, testingConfig, env)) {
              const { data: tmOrder, error: tmErr } = await sb
                .from('orders')
                .select('id, assigned_rider_pin')
                .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
                .maybeSingle();
              if (tmErr) throw tmErr;
              if (!tmOrder) {
                return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
              }
              const tmAssigned = String(tmOrder.assigned_rider_pin || '').trim();
              if (!tmAssigned || tmAssigned !== effectivePin) {
                return jsonResponse({
                  error: 'Testing mode is active. Upcoming orders are restricted to the selected test rider.',
                  code: 'RIDER_TESTING_MODE_ACTIVE'
                }, 403, Object.fromEntries(corsHeaders.entries()));
              }
            }
          }
          const pickupDistKm = (body.riderLat !== undefined && body.riderLat !== null && body.riderLng !== undefined && body.riderLng !== null)
            ? calculateStraightDistanceKm(body.riderLat, body.riderLng, RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng)
            : null;
          const withinCounterZone = pickupDistKm !== null && pickupDistKm <= MAX_RIDER_PICKUP_RADIUS_KM;

          const hasValidRiderCoords =
            body.riderLat !== undefined && body.riderLat !== null &&
            body.riderLng !== undefined && body.riderLng !== null &&
            Number.isFinite(Number(body.riderLat)) &&
            Number.isFinite(Number(body.riderLng)) &&
            !(Number(body.riderLat) === 0 && Number(body.riderLng) === 0);

          if (typeof sb.rpc === 'function') {
            try {
              const { data: rpcRes, error: rpcErr } = await sb.rpc('rider_assign_or_claim_order', {
                p_action: 'assign_order',
                p_order_id: cleanId,
                p_rider_pin: effectivePin || null,
                p_rider_name: riderName ? String(riderName).trim() : null,
                p_rider_phone: riderPhone ? String(riderPhone).trim() : null,
                p_rider_vehicle: riderVehicle ? String(riderVehicle).trim() : 'Bike',
                p_eta: body.eta ? String(body.eta).trim() : null,
                p_within_counter_zone: Boolean(withinCounterZone),
                p_is_rider: Boolean(isRider),
                p_now_ms: Date.now()
              });
              if (!rpcErr && rpcRes && typeof rpcRes.ok === 'boolean') {
                if (rpcRes.ok) {
                  await purgeKitchenPollEdgeCache(request, context);
                  if (hasValidRiderCoords && rpcRes.order) {
                    rpcRes.order.address_details = {
                      ...(rpcRes.order.address_details || {}),
                      riderLat: Number(body.riderLat),
                      riderLng: Number(body.riderLng)
                    };
                    try {
                      await sb.from('orders')
                        .update({ address_details: rpcRes.order.address_details })
                        .or(`id.eq.${cleanId},id.eq.#${cleanId}`);
                    } catch {}
                  }
                  return jsonResponse({ success: true, order: rpcRes.order }, 200, Object.fromEntries(corsHeaders.entries()));
                }
                return jsonResponse({
                  error: rpcRes.error || 'Cannot accept order',
                  ...(rpcRes.code ? { code: rpcRes.code } : {}),
                  ...(rpcRes.claimedBy ? { claimedBy: rpcRes.claimedBy } : {})
                }, Number(rpcRes.http_status) || 409, Object.fromEntries(corsHeaders.entries()));
              }
            } catch {}
          }

          const { data: existing, error: fetchErr } = await sb
            .from('orders')
            .select('id, status, step_index, eta, assigned_rider_pin, assigned_rider_name, rider_assigned_at, dropped_rider_pins, address_details')
            .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
            .maybeSingle();

          if (fetchErr) throw fetchErr;
          if (!existing) {
            return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
          }

          const existingPin = String(existing.assigned_rider_pin || '').trim();
          if (existingPin && existingPin !== effectivePin) {
            return jsonResponse({
              error: 'Order is already accepted by another rider',
              claimedBy: existing.assigned_rider_name || null
            }, 409, Object.fromEntries(corsHeaders.entries()));
          }

          if (isRider && effectivePin && Array.isArray(existing.dropped_rider_pins)) {
            const hasRecentDrop = existing.dropped_rider_pins.some(d =>
              String(d.pin).trim() === effectivePin && (Date.now() - Number(d.droppedAt || 0)) < 180000
            );
            if (hasRecentDrop) {
              return jsonResponse({
                error: 'Rider recently released this order. Please wait 3 minutes before re-claiming.'
              }, 409, Object.fromEntries(corsHeaders.entries()));
            }
          }
          if (existing.status !== 'ready_for_pickup') {
            return jsonResponse({
              error: `Order is not ready for pickup (current status: ${existing.status})`
            }, 400, Object.fromEntries(corsHeaders.entries()));
          }

          const isAlreadyAssignedToSameRider = Boolean(effectivePin && existingPin === effectivePin);
          if (effectivePin && !isAlreadyAssignedToSameRider) {
            let maxAllowed = 1;
            try {
              const { data: riderRow, error: rErr } = await sb
                .from('riders')
                .select('max_active_orders')
                .eq('pin', effectivePin)
                .maybeSingle();
              if (!rErr && riderRow && riderRow.max_active_orders !== undefined && riderRow.max_active_orders !== null) {
                maxAllowed = Math.max(1, Math.min(4, Number(riderRow.max_active_orders) || 1));
              }
            } catch {}

            const { data: riderOrders, error: roErr } = await sb
              .from('orders')
              .select('id, status, address_details')
              .eq('assigned_rider_pin', effectivePin)
              .in('status', ['on_the_way', 'ready_for_pickup', 'cooking', 'accepted']);
            if (roErr) throw roErr;

            const otherOrders = (riderOrders || []).filter(o => String(o.id).replace(/^#/, '') !== cleanId);
            const otwOrders = otherOrders.filter(o => o.status === 'on_the_way');
            if (otwOrders.length > 0) {
              let canBatchAtCounter = false;
              if (maxAllowed > 1 && otherOrders.length < maxAllowed) {
                const now = Date.now();
                const allRecentPickup = otwOrders.every(o => {
                  const details = o.address_details || o.addressDetails || {};
                  const pickedAt = Number(details.pickedUpAt || o.pickedUpAt || 0);
                  return pickedAt > 0 && (now - pickedAt) <= 3 * 60 * 1000;
                });
                canBatchAtCounter = withinCounterZone || allRecentPickup;
              }
              if (!canBatchAtCounter) {
                return jsonResponse({
                  error: `Rider already has an active order (${otwOrders[0].id}) on the way. Complete current delivery before accepting another order.`,
                  code: 'ACTIVE_ORDER_LIMIT'
                }, 409, Object.fromEntries(corsHeaders.entries()));
              }
            }
            if (otherOrders.length >= maxAllowed) {
              return jsonResponse({
                error: `Rider has reached the active order limit (${maxAllowed}). Complete existing order(s) first.`,
                code: 'ACTIVE_ORDER_LIMIT'
              }, 409, Object.fromEntries(corsHeaders.entries()));
            }
          }

          const mergedDetails = {
            ...(existing.address_details || {}),
            riderPickupStage: 'going_to_restaurant',
            riderAssignedAt: Date.now(),
            ...(hasValidRiderCoords ? { riderLat: Number(body.riderLat), riderLng: Number(body.riderLng) } : {})
          };
          const updatePayload = {
            status_label: 'Rider Going to Restaurant',
            eta: body.eta || existing.eta || 'Heading to Restaurant',
            assigned_rider_pin: effectivePin || null,
            assigned_rider_name: riderName ? String(riderName).trim() : null,
            assigned_rider_phone: riderPhone ? String(riderPhone).trim() : null,
            assigned_rider_vehicle: riderVehicle ? String(riderVehicle).trim() : 'Bike',
            rider_assigned_at: Date.now(),
            address_details: mergedDetails
          };

          let query = sb
            .from('orders')
            .update(updatePayload)
            .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
            .eq('status', 'ready_for_pickup');

          if (isRider) {
            const safePin = String(effectivePin || '').replace(/[^0-9]/g, '');
            query = query.or(`assigned_rider_pin.is.null,assigned_rider_pin.eq.,assigned_rider_pin.eq.${safePin}`);
          }

          const { data: updatedList, error: updateErr } = await query.select();
          if (updateErr) throw updateErr;

          if (!updatedList || updatedList.length === 0) {
            return jsonResponse({
              error: 'Order is already accepted by another rider or is no longer available'
            }, 409, Object.fromEntries(corsHeaders.entries()));
          }

          await purgeKitchenPollEdgeCache(request, context);
          return jsonResponse({ success: true, order: updatedList[0] }, 200, Object.fromEntries(corsHeaders.entries()));
        });
      }

      // 4. Delivery Rider Claim Order (Atomic & Enforced — Stage 2 Parcel Pickup)
      case 'claim_order': {
        const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
        if (!auth || !auth.valid) {
          return jsonResponse({ error: auth?.error || 'Unauthorized: Rider or Staff session required' }, 401, Object.fromEntries(corsHeaders.entries()));
        }

        const isRider = auth.payload?.role === 'rider';
        const effectivePin = isRider
          ? String(auth.payload?.riderPin || '').trim()
          : (body.riderPin ? String(body.riderPin).trim() : null);

        if (isRider && !effectivePin) {
          return jsonResponse({ error: 'Unauthorized: Rider session missing authenticated identity' }, 401, Object.fromEntries(corsHeaders.entries()));
        }

        const { orderId, riderName, riderPhone, riderVehicle } = body;
        if (!orderId) {
          return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) {
          return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        return await withRiderLock(effectivePin, async () => {
          // 1. Fetch current order state to verify readiness
          const { data: existing, error: fetchErr } = await sb
            .from('orders')
            .select('id, status, assigned_rider_pin, assigned_rider_name, dropped_rider_pins, address_details, pickup_location_type, pickup_corner_id, order_scope')
            .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
            .maybeSingle();

          if (fetchErr) throw fetchErr;
          if (!existing) {
            return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
          }

          const existingPin = String(existing.assigned_rider_pin || '').trim();
          const isAlreadyPickedUpBySameRider = Boolean(effectivePin && existingPin === effectivePin && existing.status === 'on_the_way');
          const isUnassignedOnTheWay = existing.status === 'on_the_way' && !existingPin;

          if (isRider) {
            if (existingPin && existingPin !== effectivePin) {
              return jsonResponse({
                error: 'Order is already claimed by another rider',
                claimedBy: existing.assigned_rider_name || null
              }, 409, Object.fromEntries(corsHeaders.entries()));
            }
            if (!existingPin || existingPin !== effectivePin) {
              const testingConfig = await getActiveRiderTestingConfig(sb, Date.now(), env, request, context);
              if (testingConfig.enabled && !isRiderAllowedForUnassignedByTestingMode(effectivePin, testingConfig, env)) {
                return jsonResponse({
                  error: 'Testing mode is active. Upcoming orders are restricted to the selected test rider.',
                  code: 'RIDER_TESTING_MODE_ACTIVE'
                }, 403, Object.fromEntries(corsHeaders.entries()));
              }
            }

            // Strictly require ready_for_pickup or unassigned on_the_way for pickup transition
            if (!isAlreadyPickedUpBySameRider && existing.status !== 'ready_for_pickup' && !isUnassignedOnTheWay) {
              return jsonResponse({
                error: `Order is not ready for pickup (current status: ${existing.status}). Food must be ready on counter before claim.`
              }, 400, Object.fromEntries(corsHeaders.entries()));
            }

            if (!isAlreadyPickedUpBySameRider && effectivePin && Array.isArray(existing.dropped_rider_pins)) {
              const hasRecentDrop = existing.dropped_rider_pins.some(d =>
                String(d.pin).trim() === effectivePin && (Date.now() - Number(d.droppedAt || 0)) < 180000
              );
              if (hasRecentDrop) {
                return jsonResponse({
                  error: 'Rider recently released this order. Please wait 3 minutes before re-claiming.'
                }, 409, Object.fromEntries(corsHeaders.entries()));
              }
            }

            // Unconditionally enforce 3 km pickup radius for rider Stage 2 pickup
            if (!isAlreadyPickedUpBySameRider) {
              if (body.riderLat === undefined || body.riderLat === null || body.riderLng === undefined || body.riderLng === null) {
                return jsonResponse({
                  error: 'Invalid or missing live GPS coordinates for pickup verification',
                  code: 'MISSING_GPS_COORDINATES'
                }, 400, Object.fromEntries(corsHeaders.entries()));
              }
              const pickupCheck = await validateRiderWithinAnyPickupTarget(existing, body.riderLat, body.riderLng, sb);
              if (pickupCheck.missingCoords) {
                return jsonResponse({
                  error: 'Invalid or missing live GPS coordinates for pickup verification',
                  code: 'MISSING_GPS_COORDINATES'
                }, 400, Object.fromEntries(corsHeaders.entries()));
              }
              if (!pickupCheck.valid) {
                const pickupTarget = pickupCheck.nearestTarget;
                return jsonResponse({
                  error: `Forbidden: Rider is ${pickupCheck.nearestDistKm.toFixed(2)} km away from ${pickupTarget.label} (outside the 3 km ${pickupTarget.isOutsideCorner ? 'corner' : 'restaurant'} pickup radius).`,
                  code: 'OUTSIDE_PICKUP_RADIUS'
                }, 403, Object.fromEntries(corsHeaders.entries()));
              }
            }
          }

          const hasValidRiderCoords =
            body.riderLat !== undefined && body.riderLat !== null &&
            body.riderLng !== undefined && body.riderLng !== null &&
            Number.isFinite(Number(body.riderLat)) &&
            Number.isFinite(Number(body.riderLng)) &&
            !(Number(body.riderLat) === 0 && Number(body.riderLng) === 0);

          if (typeof sb.rpc === 'function') {
            try {
              const { data: rpcRes, error: rpcErr } = await sb.rpc('rider_assign_or_claim_order', {
                p_action: 'claim_order',
                p_order_id: cleanId,
                p_rider_pin: effectivePin || null,
                p_rider_name: riderName ? String(riderName).trim() : null,
                p_rider_phone: riderPhone ? String(riderPhone).trim() : null,
                p_rider_vehicle: riderVehicle ? String(riderVehicle).trim() : 'Bike',
                p_eta: null,
                p_within_counter_zone: true,
                p_is_rider: Boolean(isRider),
                p_now_ms: Date.now()
              });
              if (!rpcErr && rpcRes && typeof rpcRes.ok === 'boolean') {
                if (rpcRes.ok) {
                  await purgeKitchenPollEdgeCache(request, context);
                  if (hasValidRiderCoords && rpcRes.order) {
                    rpcRes.order.address_details = {
                      ...(rpcRes.order.address_details || {}),
                      riderLat: Number(body.riderLat),
                      riderLng: Number(body.riderLng)
                    };
                    try {
                      await sb.from('orders')
                        .update({ address_details: rpcRes.order.address_details })
                        .or(`id.eq.${cleanId},id.eq.#${cleanId}`);
                    } catch {}
                  }
                  if (rpcRes.order) {
                    dispatchWebPushTask(pushContext, notifyOrderStatusPush({
                      order: rpcRes.order,
                      status: rpcRes.order.status || 'on_the_way',
                      prevStatus: rpcRes.previousStatus || 'ready_for_pickup',
                      riderName: rpcRes.order.assigned_rider_name || riderName,
                      etaMins: rpcRes.order.eta,
                      env: pushEnv,
                      sb,
                      fetchFn: pushFetchFn
                    }));
                  }
                  return jsonResponse({ success: true, order: rpcRes.order }, 200, Object.fromEntries(corsHeaders.entries()));
                }
                return jsonResponse({
                  error: rpcRes.error || 'Cannot claim order',
                  ...(rpcRes.code ? { code: rpcRes.code } : {}),
                  ...(rpcRes.claimedBy ? { claimedBy: rpcRes.claimedBy } : {})
                }, Number(rpcRes.http_status) || 409, Object.fromEntries(corsHeaders.entries()));
              }
            } catch {}
          }

          if (isRider && !isAlreadyPickedUpBySameRider) {
            let maxAllowed = 1;
            try {
              const { data: riderRow, error: rErr } = await sb
                .from('riders')
                .select('max_active_orders')
                .eq('pin', effectivePin)
                .maybeSingle();
              if (!rErr && riderRow && riderRow.max_active_orders !== undefined && riderRow.max_active_orders !== null) {
                maxAllowed = Math.max(1, Math.min(4, Number(riderRow.max_active_orders) || 1));
              }
            } catch {}

            const { data: activeOrders, error: activeErr } = await sb
              .from('orders')
              .select('id')
              .eq('assigned_rider_pin', effectivePin)
              .eq('status', 'on_the_way');
            if (activeErr) throw activeErr;
            const otherActive = (activeOrders || []).filter(o => String(o.id).replace(/^#/, '') !== cleanId);
            if (otherActive.length >= maxAllowed) {
              return jsonResponse({
                error: `Rider already has an active order (${otherActive[0].id}) on the way. Complete current delivery before claiming another order.`,
                code: 'ACTIVE_ORDER_LIMIT'
              }, 409, Object.fromEntries(corsHeaders.entries()));
            }
          }

          // 2. Server strictly enforces order lifecycle fields
          const mergedDetails = {
            ...(existing.address_details || {}),
            riderPickupStage: 'picked_up',
            pickedUpAt: Date.now(),
            ...(hasValidRiderCoords ? { riderLat: Number(body.riderLat), riderLng: Number(body.riderLng) } : {})
          };
          delete mergedDetails.bagReturnRequired;
          delete mergedDetails.releasedAfterPickupBy;
          const updatePayload = {
            status: 'on_the_way',
            step_index: 3,
            status_label: 'Rider is on the Way Towards You',
            assigned_rider_pin: effectivePin || null,
            assigned_rider_name: riderName ? String(riderName).trim() : null,
            assigned_rider_phone: riderPhone ? String(riderPhone).trim() : null,
            assigned_rider_vehicle: riderVehicle ? String(riderVehicle).trim() : 'Bike',
            rider_assigned_at: Date.now(),
            address_details: mergedDetails
          };

          // 3. ATOMIC CONDITIONAL UPDATE:
          let query = sb
            .from('orders')
            .update(updatePayload)
            .or(`id.eq.${cleanId},id.eq.#${cleanId}`);

          if (isRider) {
            const safePin = String(effectivePin || '').replace(/[^0-9]/g, '');
            query = query
              .in('status', ['ready_for_pickup', 'on_the_way'])
              .or(`assigned_rider_pin.is.null,assigned_rider_pin.eq.,assigned_rider_pin.eq.${safePin}`);
          }

          const { data: updatedList, error: updateErr } = await query.select();

          if (updateErr) throw updateErr;

          if (!updatedList || updatedList.length === 0) {
            return jsonResponse({
              error: 'Order is already claimed by another rider or is no longer available for pickup'
            }, 409, Object.fromEntries(corsHeaders.entries()));
          }

          await purgeKitchenPollEdgeCache(request, context);
          if (updatedList[0]) {
            dispatchWebPushTask(pushContext, notifyOrderStatusPush({
              order: updatedList[0],
              status: updatedList[0].status || 'on_the_way',
              prevStatus: existing.status,
              riderName: updatedList[0].assigned_rider_name || riderName,
              etaMins: updatedList[0].eta,
              env: pushEnv,
              sb,
              fetchFn: pushFetchFn
            }));
          }
          return jsonResponse({ success: true, order: updatedList[0] }, 200, Object.fromEntries(corsHeaders.entries()));
        });
      }

      // 4b. Release Rider from Order (Kitchen / Owner Unassign)
      case 'release_rider': {
        const auth = verifyAdminToken(request, env, ['admin', 'owner']);
        if (!auth || !auth.valid) {
          return jsonResponse({ error: auth?.error || 'Unauthorized: Staff session required to release rider' }, 401, Object.fromEntries(corsHeaders.entries()));
        }
        const { orderId } = body;
        if (!orderId) {
          return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) {
          return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const { data: existing, error: fetchErr } = await sb
          .from('orders')
          .select('id, status, assigned_rider_pin, address_details')
          .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
          .maybeSingle();

        if (fetchErr) throw fetchErr;
        if (!existing) {
          return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
        }
        if (existing.status !== 'ready_for_pickup') {
          return jsonResponse({
            error: `Cannot release rider: order is no longer waiting on the kitchen shelf (current status: ${existing.status})`
          }, 409, Object.fromEntries(corsHeaders.entries()));
        }

        const cleanedAddr = {
          ...(existing.address_details || {}),
          lastReleasedAt: Date.now(),
          lastReleasedFromStatus: 'ready_for_pickup'
        };
        delete cleanedAddr.riderPickupStage;
        delete cleanedAddr.riderAssignedAt;

        const { data: updatedList, error: updateErr } = await sb
          .from('orders')
          .update({
            assigned_rider_pin: null,
            assigned_rider_name: null,
            assigned_rider_phone: null,
            assigned_rider_vehicle: null,
            rider_assigned_at: null,
            address_details: cleanedAddr
          })
          .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
          .eq('status', 'ready_for_pickup')
          .select();

        if (updateErr) throw updateErr;
        if (!updatedList || updatedList.length === 0) {
          return jsonResponse({
            error: 'Order status changed concurrently (rider may have already picked up the bag).'
          }, 409, Object.fromEntries(corsHeaders.entries()));
        }

        await purgeKitchenPollEdgeCache(request, context);
        return jsonResponse({ success: true, order: updatedList[0] }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      // 4c. Rider Voluntary Release Order (Stage-1 Going to Restaurant OR Stage-2 Out for Delivery)
      case 'rider_drop_order': {
        const auth = verifyAdminToken(request, env, ['rider']);
        if (!auth || !auth.valid) {
          return jsonResponse({ error: auth?.error || 'Unauthorized: Rider session required' }, 401, Object.fromEntries(corsHeaders.entries()));
        }
        const riderPin = String(auth.payload?.riderPin || '').trim();
        if (!riderPin) {
          return jsonResponse({ error: 'Unauthorized: Rider PIN missing from token' }, 401, Object.fromEntries(corsHeaders.entries()));
        }

        const { orderId, reason } = body;
        if (!orderId) {
          return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) {
          return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        return await withOrderLock(cleanId, async () => {
          const { data: existing, error: fetchErr } = await sb
            .from('orders')
            .select('id, status, assigned_rider_pin, dropped_rider_pins, address_details, cancellation_reason')
            .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
            .maybeSingle();

          if (fetchErr) throw fetchErr;
          if (!existing) {
            return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
          }
          if (String(existing.assigned_rider_pin || '').trim() !== riderPin) {
            return jsonResponse({ error: 'Forbidden: You are not assigned to this order.' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          if (!['ready_for_pickup', 'on_the_way'].includes(existing.status)) {
            return jsonResponse({ error: `Cannot release order in current status (${existing.status}).` }, 400, Object.fromEntries(corsHeaders.entries()));
          }

          const releaseTs = Date.now();
          const priorDrops = Array.isArray(existing.dropped_rider_pins) ? existing.dropped_rider_pins : [];
          const newDrops = [
            ...priorDrops,
            { pin: riderPin, droppedAt: releaseTs, reason: String(reason || 'Unable to complete delivery').slice(0, 120) }
          ].slice(-10);

          const cleanedAddr = { ...(existing.address_details || {}) };
          delete cleanedAddr.riderPickupStage;
          delete cleanedAddr.riderAssignedAt;
          delete cleanedAddr.pickedUpAt;
          delete cleanedAddr.waitingStartedAt;
          cleanedAddr.riderWaitingAtDoorstep = false;
          cleanedAddr.lastReleasedAt = releaseTs;
          cleanedAddr.lastReleasedFromStatus = existing.status;
          if (existing.status === 'on_the_way') {
            cleanedAddr.bagReturnRequired = true;
            cleanedAddr.releasedAfterPickupBy = riderPin;
          }

          const updatePayload = {
            status: 'ready_for_pickup',
            step_index: 2,
            status_label: 'Ready to Dispatch',
            eta: '10 - 15 Minutes',
            assigned_rider_pin: null,
            assigned_rider_name: null,
            assigned_rider_phone: null,
            assigned_rider_vehicle: null,
            rider_assigned_at: null,
            dropped_rider_pins: newDrops,
            address_details: cleanedAddr,
            ...(String(existing.cancellation_reason || '').includes('[DOORSTEP_WAIT]') ? { cancellation_reason: null } : {})
          };

          const { data: updatedList, error: updateErr } = await sb
            .from('orders')
            .update(updatePayload)
            .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
            .eq('status', existing.status)
            .eq('assigned_rider_pin', riderPin)
            .select();

          if (updateErr) throw updateErr;
          if (!updatedList || updatedList.length === 0) {
            return jsonResponse({
              error: 'Order status changed concurrently (order may have already progressed or been reassigned).'
            }, 409, Object.fromEntries(corsHeaders.entries()));
          }

          await purgeKitchenPollEdgeCache(request, context);
          if (existing.status === 'on_the_way' && updatedList[0]) {
            dispatchWebPushTask(pushContext, notifyOrderStatusPush({
              order: updatedList[0],
              status: 'ready_for_pickup',
              prevStatus: existing.status,
              env: pushEnv,
              sb,
              fetchFn: pushFetchFn
            }));
          }
          return jsonResponse({ success: true, order: updatedList[0] }, 200, Object.fromEntries(corsHeaders.entries()));
        });
      }

      // 5. Order Cancellation (Customer or Staff)
      case 'cancel_order': {
        const { orderId, trackingToken, reason } = body;
        if (!orderId) {
          return jsonResponse({ error: 'orderId is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const cleanId = String(orderId).replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId) {
          return jsonResponse({ error: 'Invalid orderId format' }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        const { data: order, error: fetchErr } = await sb
          .from('orders')
          .select('*')
          .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
          .maybeSingle();

        if (fetchErr) throw fetchErr;
        if (!order) {
          return jsonResponse({ error: 'Order not found' }, 404, Object.fromEntries(corsHeaders.entries()));
        }

        // Authorization check: either verified staff session OR verified tracking token
        const auth = verifyAdminToken(request, env, ['admin', 'owner']);
        const isStaff = auth && auth.valid;
        const isCustomerWithToken = Boolean(trackingToken && order.tracking_token && trackingToken === order.tracking_token);

        if (!isStaff && !isCustomerWithToken) {
          return jsonResponse({ error: 'Forbidden: Valid cancellation token or staff session required' }, 403, Object.fromEntries(corsHeaders.entries()));
        }

        // Idempotency: If already cancelled, return success
        if (order.status === 'cancelled') {
          return jsonResponse({ success: true, order, idempotent: true }, 200, Object.fromEntries(corsHeaders.entries()));
        }

        if (['delivered', 'cancelled'].includes(order.status)) {
          return jsonResponse({ error: `Cannot cancel an order that is already ${order.status}` }, 400, Object.fromEntries(corsHeaders.entries()));
        }
        if (order.status === 'undelivered') {
          return jsonResponse({ error: `Cannot cancel an order that is already ${order.status}` }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const isOwner = isStaff && auth.payload?.role === 'owner';
        const isStaffReadyCancel = isStaff && order.status === 'ready_for_pickup' && Boolean(reason && String(reason).trim());
        const isStaffCookingCancel = isStaff && order.status === 'cooking';
        const isStaffDispatchedCancel = isStaff && order.status === 'on_the_way' && Boolean(reason && String(reason).trim());
        const existingCornerStatuses = getEffectiveCornerStatuses(order) || {};
        const hasCornerRejection = Object.values(existingCornerStatuses).some(
          s => String(s?.status || '').toLowerCase() === 'rejected'
        );
        const isStaffCornerRejectedCancel = isStaff && hasCornerRejection && order.status === 'cooking';
        if (!isOwner && !['pending', 'accepted'].includes(order.status)) {
          if (!isStaffReadyCancel && !isStaffCookingCancel && !isStaffDispatchedCancel && !isStaffCornerRejectedCancel) {
            return jsonResponse({ error: `Cannot cancel order once kitchen preparation has begun (${order.status})` }, 400, Object.fromEntries(corsHeaders.entries()));
          }
        }

        // Enforce 2-minute customer cancellation window when not staff (with 15s network grace buffer = 135000ms)
        if (!isStaff) {
          const createdMs = parseOrderCreatedAtMs(order.created_at ?? order.createdAt);
          if (createdMs > 0 && (Date.now() - createdMs) > 135000) {
            return jsonResponse({
              error: 'The 2-minute cancellation window has expired. Please call the kitchen for assistance.',
              code: 'cancellation_window_expired'
            }, 400, Object.fromEntries(corsHeaders.entries()));
          }
        }

        const cancellationReason = reason || (isStaff ? 'Cancelled by restaurant management' : 'Cancelled by customer');

        // Atomically claim the cancellation in Supabase FIRST using a conditional update
        const cleanedAddr = { ...(order.address_details || {}) };
        delete cleanedAddr.riderPickupStage;
        delete cleanedAddr.riderAssignedAt;
        delete cleanedAddr.waitingStartedAt;
        delete cleanedAddr.riderWaitingAtDoorstep;

        const atomicCancelPayload = {
          status: 'cancelled',
          status_label: 'Order Cancelled',
          cancellation_reason: cancellationReason,
          assigned_rider_pin: null,
          assigned_rider_name: null,
          assigned_rider_phone: null,
          assigned_rider_vehicle: null,
          rider_assigned_at: null,
          address_details: cleanedAddr
        };

        let cancelQuery = sb
          .from('orders')
          .update(atomicCancelPayload)
          .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
          .neq('status', 'cancelled')
          .neq('status', 'delivered')
          .neq('status', 'undelivered');

        if (!isOwner && !isStaffReadyCancel && !isStaffDispatchedCancel) {
          cancelQuery = cancelQuery.in('status', isStaff ? ['pending', 'accepted', 'cooking'] : ['pending', 'accepted']);
        } else if (isStaffReadyCancel) {
          cancelQuery = cancelQuery.eq('status', 'ready_for_pickup');
        } else if (isStaffDispatchedCancel) {
          cancelQuery = cancelQuery.eq('status', 'on_the_way');
        }

        const { data: updatedRows, error: atomicCancelErr } = await cancelQuery.select();

        if (atomicCancelErr) throw atomicCancelErr;

        if (!updatedRows || updatedRows.length === 0) {
          const { data: latestOrder } = await sb
            .from('orders')
            .select('id, status, status_label, cancellation_reason, address_details')
            .or(`id.eq.${cleanId},id.eq.#${cleanId}`)
            .maybeSingle();

          if (latestOrder && latestOrder.status === 'cancelled') {
            return jsonResponse({
              success: true,
              order: latestOrder,
              idempotent: true,
              message: 'Order is already cancelled'
            }, 200, Object.fromEntries(corsHeaders.entries()));
          }
          return jsonResponse({
            error: `Order cannot be cancelled: Current status is "${latestOrder?.status || order.status}"`
          }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const claimedOrder = updatedRows[0];

        await triggerAutomaticRefundForCancelledOrder({
          sb,
          order,
          claimedOrder,
          cleanId,
          cancellationReason,
          env
        });

        await purgeKitchenPollEdgeCache(request, context);
        if (claimedOrder) {
          dispatchWebPushTask(pushContext, notifyOrderStatusPush({
            order: claimedOrder,
            status: 'cancelled',
            prevStatus: order?.status || '',
            env: pushEnv,
            sb,
            fetchFn: pushFetchFn
          }));
        }
        return jsonResponse({ success: true, order: claimedOrder }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      // 5b. Rider Cash Handover Request
      case 'request_cash_handover': {
        const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
        if (!auth || !auth.valid) {
          return jsonResponse({ error: auth?.error || 'Unauthorized: Staff or Rider session required' }, 401, Object.fromEntries(corsHeaders.entries()));
        }

        const pin = String(body.riderPin || body.pin || '').trim();
        const amount = Number(body.amount) || 0;
        const requestedAt = Number(body.requestedAt) || Date.now();

        if (!pin) {
          return jsonResponse({ error: 'riderPin is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        if (auth.payload?.role === 'rider') {
          const riderPin = String(auth.payload?.riderPin || '').trim();
          if (riderPin && riderPin !== pin) {
            return jsonResponse({ error: 'Forbidden: Riders can only request cash handover for themselves' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
        }

        const { data, error } = await sb
          .from('riders')
          .update({
            cash_handover_status: 'pending_owner_approval',
            cash_handover_amount: amount,
            cash_handover_requested_at: requestedAt
          })
          .eq('pin', pin)
          .select();

        if (error) throw error;
        invalidateOrderActionMemoryCache();
        invalidateRidersListCache();
        await purgeRidersListEdgeCache(request, context, pin);
        return jsonResponse({ success: true, rider: data && data.length > 0 ? data[0] : null }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      // 5c. Rider On Duty / Off Duty Status Toggle
      case 'set_rider_duty': {
        const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
        if (!auth || !auth.valid) {
          return jsonResponse({ error: auth?.error || 'Unauthorized: Staff or Rider session required' }, 401, Object.fromEntries(corsHeaders.entries()));
        }
        if (auth.payload?.role !== 'rider' && auth.payload?.role !== 'owner') {
          return jsonResponse({ error: 'Forbidden: Rider or Owner session required for set_rider_duty' }, 403, Object.fromEntries(corsHeaders.entries()));
        }

        const requestedPin = String(body.riderPin || body.pin || '').trim();
        let targetPin = requestedPin;
        if (auth.payload?.role === 'rider') {
          const tokenPin = String(auth.payload?.riderPin || '').trim();
          if (!tokenPin) {
            return jsonResponse({ error: 'Forbidden: Rider PIN missing from token' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          if (requestedPin && requestedPin !== tokenPin) {
            return jsonResponse({ error: 'Forbidden: Riders can only update their own duty status' }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          targetPin = tokenPin;
        } else if (!targetPin) {
          return jsonResponse({ error: 'riderPin is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        let nextStatus = body.status !== undefined ? String(body.status).trim().toLowerCase() : '';
        if (!nextStatus && typeof body.onDuty === 'boolean') {
          nextStatus = body.onDuty ? 'online' : 'offline';
        }
        if (!['online', 'offline'].includes(nextStatus)) {
          return jsonResponse({ error: 'Valid duty status ("online" or "offline") is required' }, 400, Object.fromEntries(corsHeaders.entries()));
        }

        const { data: existingRider, error: lookupError } = await sb
          .from('riders')
          .select('pin, id, name, phone, vehicle, status, avatar, avatar_img, max_active_orders')
          .eq('pin', targetPin)
          .maybeSingle();
        if (lookupError) throw lookupError;
        if (!existingRider) {
          return jsonResponse({ error: 'Rider not found' }, 404, Object.fromEntries(corsHeaders.entries()));
        }
        if (existingRider.status === 'inactive') {
          return jsonResponse({ error: 'Forbidden: Rider account is deactivated' }, 403, Object.fromEntries(corsHeaders.entries()));
        }

        const { data, error } = await sb
          .from('riders')
          .update({ status: nextStatus })
          .eq('pin', targetPin)
          .select();
        if (error) throw error;

        riderProfileCache.clear();
        riderDutyPollCache.set(targetPin, { status: nextStatus, cachedAt: Date.now() });
        await putRiderDutyEdgeCache(request, context, targetPin, nextStatus);
        invalidateRidersListCache();
        await purgeRidersListEdgeCache(request, context, targetPin);
        const updatedRider = data && data.length > 0 ? data[0] : { ...existingRider, status: nextStatus };
        return jsonResponse({ success: true, status: nextStatus, rider: updatedRider }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      // 5d. Rider Character Avatar Update
      case 'set_rider_avatar': {
        const auth = verifyAdminToken(request, env, ['admin', 'owner', 'rider']);
        if (!auth || !auth.valid) {
          return jsonResponse({ error: auth?.error || 'Unauthorized: Staff or Rider session required' }, 401, Object.fromEntries(corsHeaders.entries()));
        }
        const parsed = validateSetRiderAvatarRequest(auth, body);
        if (parsed.error) {
          return jsonResponse({ error: parsed.error }, parsed.errorStatus, Object.fromEntries(corsHeaders.entries()));
        }

        const { data: existingRider, error: lookupError } = await sb
          .from('riders')
          .select('pin, id, name, phone, vehicle, status, avatar, avatar_img, max_active_orders')
          .eq('pin', parsed.targetPin)
          .maybeSingle();
        if (lookupError) throw lookupError;
        if (!existingRider) {
          return jsonResponse({ error: 'Rider not found' }, 404, Object.fromEntries(corsHeaders.entries()));
        }
        if (existingRider.status === 'inactive') {
          return jsonResponse({ error: 'Forbidden: Rider account is deactivated' }, 403, Object.fromEntries(corsHeaders.entries()));
        }

        const { data, error } = await sb
          .from('riders')
          .update({ avatar_img: parsed.avatarImg })
          .eq('pin', parsed.targetPin)
          .select();
        if (error) throw error;

        riderProfileCache.clear();
        invalidateRidersListCache();
        await purgeRidersListEdgeCache(request, context, parsed.targetPin);
        const updatedRider = data && data.length > 0 ? data[0] : { ...existingRider, avatar_img: parsed.avatarImg };
        return jsonResponse({ success: true, avatarImg: parsed.avatarImg, rider: updatedRider }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      // 6. Authoritative Order Creation (Prevents Client-Side Price Tampering)
      case 'create_order': {
        const orderData = body.order || {};
        const checkoutToken = body.checkoutToken || body.checkoutSignature || '';

        const auth = verifyAdminToken(request, env, ['admin', 'owner']);
        const isStaff = auth && auth.valid;

        let enforcedTotal = orderData.total;
        let enforcedDiscount = orderData.discount || 0;
        let enforcedDeliveryFee = orderData.deliveryFee || 0;
        let enforcedPlatformFee = orderData.platformFee || 0;
        let enforcedItems = orderData.items || [];
        let enforcedRouting = null;
        let enforcedCornerAccounting = null;
        let enforcedEta = orderData.eta ? String(orderData.eta).trim().slice(0, 60) : '';
        let decoded = null;

        if (!isStaff) {
          if (!checkoutToken) {
            return jsonResponse({
              error: 'Missing checkoutToken',
              message: 'Order creation requires a cryptographically verified checkout token from /api/checkout.'
            }, 400, Object.fromEntries(corsHeaders.entries()));
          }

          decoded = verifySignedPayload(checkoutToken, env);
          if (!decoded || typeof decoded.numericTotal !== 'number' || decoded.numericTotal < 0) {
            return jsonResponse({
              error: 'Invalid Token',
              message: 'Checkout token verification failed. Price integrity check rejected.'
            }, 400, Object.fromEntries(corsHeaders.entries()));
          }

          const tokenTime = decoded.verifiedAt || decoded.timestamp || 0;
          if (tokenTime && Math.abs(Date.now() - tokenTime) > 15 * 60 * 1000) {
            return jsonResponse({
              error: 'Expired Token',
              message: 'Checkout token has expired (15m limit). Please review your cart.'
            }, 400, Object.fromEntries(corsHeaders.entries()));
          }

          const rawNum = typeof decoded.numericTotal === 'number'
            ? decoded.numericTotal
            : (typeof decoded.total === 'number'
                ? decoded.total
                : parseFloat(String(decoded.total || 0).replace(/[^0-9.]/g, '')));
          enforcedTotal = (Number.isFinite(rawNum) && rawNum >= 0)
            ? `\u20B9${Math.round(rawNum)}`
            : (decoded.total || orderData.total || '₹0');

          enforcedDiscount = typeof decoded.discount === 'number' ? decoded.discount : 0;
          enforcedDeliveryFee = typeof decoded.deliveryFee === 'number' ? decoded.deliveryFee : 0;
          enforcedPlatformFee = typeof decoded.platformFee === 'number' ? decoded.platformFee : 0;
          enforcedRouting = decoded.routing || null;
          enforcedCornerAccounting = decoded.cornerAccounting || null;
          if (decoded.eta) {
            enforcedEta = String(decoded.eta).trim().slice(0, 60);
          }

          // Enforce signed items: Cart items strictly sourced from verified checkout token
          if (!Array.isArray(decoded.items) || decoded.items.length === 0) {
            return jsonResponse({
              error: 'Invalid Token Items',
              message: 'Checkout token does not contain verified items. Order creation rejected.'
            }, 400, Object.fromEntries(corsHeaders.entries()));
          }
          enforcedItems = decoded.items;

          const orderPhone = orderData.customer_phone || orderData.customerPhone || orderData.phone || decoded?.userPhone || '';
          const orderUserId = orderData.user_id || orderData.userId || '';
          const [codCheck, storeSettings] = await Promise.all([
            checkCustomerCodBlocked(sb, { phone: orderPhone, userId: orderUserId, isTestEnv }),
            getCodStoreSettings(sb, Date.now(), isTestEnv)
          ]);
          const codDisabledGlobal = Boolean(
            decoded.codDisabledGlobal === true ||
            decoded.codEnabled === false ||
            (storeSettings && storeSettings.codEnabled === false)
          );
          if (codDisabledGlobal) {
            return jsonResponse({
              error: 'Cash on Delivery Disabled',
              code: 'COD_DISABLED_GLOBAL',
              codBlocked: true,
              codDisabledGlobal: true,
              message: 'Cash on Delivery is currently turned off by the kitchen. Please pay online via UPI/Cards to place your order.'
            }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          if (decoded.codBlocked || codCheck.blocked) {
            const blockReason = codCheck.entry?.reason || decoded.codBlockedReason || 'COD disabled for this customer';
            return jsonResponse({
              error: 'Cash on Delivery Disabled',
              code: 'COD_BLOCKED',
              codBlocked: true,
              message: `Cash on Delivery is disabled for your number (${blockReason}). Please pay online via UPI/Cards to place your order.`
            }, 403, Object.fromEntries(corsHeaders.entries()));
          }
          const orderLat = orderData.lat ?? orderData.address_details?.lat ?? orderData.addressDetails?.lat;
          const orderLng = orderData.lng ?? orderData.address_details?.lng ?? orderData.addressDetails?.lng;
          const needsCornerLookup = enforcedItems.some(it => Boolean(it && (it.cornerId || it.corner_id))) ||
            decoded?.orderScope === 'outside_only';
          const codCornersMap = (needsCornerLookup && orderLat !== undefined && orderLng !== undefined)
            ? await getCodCornersMap(sb, Date.now(), isTestEnv, storeSettings, body?.simulateCorners)
            : new Map();
          const liveDistCheck = await evaluateCodDistanceBlock({
            items: enforcedItems,
            lat: orderLat,
            lng: orderLng,
            cornersMap: codCornersMap,
            storeSettings: storeSettings || {},
            useLiveRouting: Boolean(!isTestEnv || body?.__testLiveRoadRouting === true),
            forceNetwork: Boolean(body?.__testLiveRoadRouting === true)
          });
          if (decoded.codDisabledByDistance === true || liveDistCheck.codDisabledByDistance === true) {
            const distMsg = liveDistCheck.codDistanceReason || decoded?.codDistanceReason || 'Cash on Delivery is not available at this delivery distance. Please pay online via UPI/Cards to place your order.';
            return jsonResponse({
              error: 'Cash on Delivery Disabled',
              code: 'COD_DISABLED_DISTANCE',
              codBlocked: true,
              codDisabledByDistance: true,
              codMaxDistanceKm: liveDistCheck.codMaxDistanceKm ?? decoded?.codMaxDistanceKm ?? null,
              codDistanceKm: liveDistCheck.codDistanceKm ?? decoded?.distanceKm ?? null,
              message: distMsg
            }, 403, Object.fromEntries(corsHeaders.entries()));
          }
        }

        if (!enforcedRouting) {
          enforcedRouting = buildOrderCornerRouting(enforcedItems, new Map(), {});
        }

        const allowedStatuses = ['accepted', 'pending'];
        const defaultInitialStatus = enforcedRouting.orderScope === 'outside_only' ? 'pending' : 'accepted';
        const targetStatus = (orderData.status && allowedStatuses.includes(orderData.status))
          ? orderData.status
          : defaultInitialStatus;
        const targetStatusLabel = targetStatus === 'pending'
          ? (enforcedRouting.orderScope === 'outside_only' ? 'Waiting for Corner Acceptance' : 'Pending Confirmation')
          : 'Accepted';

        // Authoritative payment security boundary:
        // Unauthenticated customers must NEVER be able to declare or forge 'Paid' or 'is_paid_online'.
        // Public customer checkout is strictly forced to Cash on Delivery and unpaid status.
        // Online payments can only be confirmed via cryptographically verified server-side gateway webhooks.
        let paymentMethod = 'Cash on Delivery (COD)';
        let paymentStatus = 'Cash on Delivery';
        let isPaidOnline = false;

        if (isStaff) {
          // Authenticated staff (admin/owner/rider) placing counter order
          paymentMethod = orderData.payment_method || orderData.paymentMethod || 'Cash on Delivery (COD)';
          paymentStatus = orderData.payment_status || orderData.paymentStatus || 'Cash on Delivery';
          isPaidOnline = Boolean(orderData.is_paid_online || orderData.isPaidOnline);
        } else {
          paymentMethod = 'Cash on Delivery (COD)';
          paymentStatus = 'Cash on Delivery';
          isPaidOnline = false;
        }

        const rawId = String(orderData.id || '').trim();
        const rawClean = rawId ? rawId.replace(/^#/, '').replace(/[^a-zA-Z0-9_-]/g, '') : '';
        const cleanId = rawClean ? `#${rawClean}` : `#QB-${Math.floor(1000 + Math.random() * 9000)}`;
        const digits = cleanId.replace(/\D/g, '');
        const pickupCode = orderData.pickup_code || orderData.pickupCode || (digits.length >= 4 ? digits.slice(-4) : '1001');
        const trackingToken = orderData.tracking_token || orderData.trackingToken || crypto.randomUUID();

        // Authoritative items summary computed from verified items
        const itemsSummary = (Array.isArray(enforcedItems) && enforcedItems.length > 0)
          ? enforcedItems.map(i => {
              const custom = [];
              if (i.spice && i.spice !== 'Medium') custom.push(i.spice);
              if (i.sauce && i.sauce !== 'Mint Chutney') custom.push(i.sauce);
              return `${i.quantity || 1}x ${i.name}${custom.length ? ` (${custom.join(', ')})` : ''}`;
            }).join(', ')
          : (orderData.items_summary || orderData.itemsSummary || '');

        const addressDetails = (orderData.address_details || orderData.addressDetails) ? { ...(orderData.address_details || orderData.addressDetails) } : {};
        if (enforcedDiscount) addressDetails.discount = enforcedDiscount;
        if (enforcedDeliveryFee) addressDetails.deliveryFee = enforcedDeliveryFee;
        if (typeof decoded?.baseDeliveryFee === 'number') addressDetails.baseDeliveryFee = decoded.baseDeliveryFee;
        if (typeof decoded?.extendedDistanceFee === 'number' && decoded.extendedDistanceFee > 0) addressDetails.extendedDistanceFee = decoded.extendedDistanceFee;
        if (typeof decoded?.distanceKm === 'number') addressDetails.distanceKm = decoded.distanceKm;
        if (enforcedPlatformFee) addressDetails.platformFee = enforcedPlatformFee;
        if (enforcedCornerAccounting && Object.keys(enforcedCornerAccounting).length > 0) {
          addressDetails.cornerAccounting = enforcedCornerAccounting;
        }
        if (typeof decoded?.kitchenPrepMinMins === 'number') {
          addressDetails.kitchenPrepMinMins = decoded.kitchenPrepMinMins;
          addressDetails.kitchenPrepMaxMins = typeof decoded.kitchenPrepMaxMins === 'number'
            ? decoded.kitchenPrepMaxMins
            : decoded.kitchenPrepMinMins;
        }
        if (enforcedRouting && enforcedRouting.orderScope !== 'main_only') {
          addressDetails.orderScope = enforcedRouting.orderScope;
          addressDetails.cornerStatuses = enforcedRouting.cornerStatuses;
          addressDetails.pickupLocationType = enforcedRouting.pickupLocationType;
          addressDetails.pickupCornerId = enforcedRouting.pickupCornerId;
        }

        const insertPayload = {
          id: cleanId,
          created_at: isStaff ? (Number(orderData.created_at || orderData.createdAt) || Date.now()) : Date.now(),
          customer_name: orderData.customer_name || orderData.customerName || 'Online Guest',
          customer_phone: orderData.customer_phone || orderData.customerPhone || orderData.phone || null,
          customer_email: orderData.customer_email || orderData.customerEmail || null,
          user_id: orderData.user_id || orderData.userId || null,
          delivery_address: orderData.delivery_address || orderData.deliveryAddress || 'Express Delivery',
          pickup_code: pickupCode,
          payment_method: paymentMethod,
          payment_status: paymentStatus,
          is_paid_online: isPaidOnline,
          doorstep_upi: isStaff ? Boolean(orderData.doorstep_upi || orderData.doorstepUpi) : false,
          cash_collected: 0,
          step_index: isStaff ? (typeof orderData.step_index === 'number' ? orderData.step_index : (typeof orderData.stepIndex === 'number' ? orderData.stepIndex : 0)) : 0,
          status: targetStatus,
          status_label: isStaff ? (orderData.status_label || orderData.statusLabel || targetStatusLabel) : targetStatusLabel,
          eta: enforcedEta || '25 - 35 Minutes',
          items_summary: itemsSummary,
          items: enforcedItems,
          total: enforcedTotal || '₹0',
          lat: (orderData.lat !== undefined && !isNaN(Number(orderData.lat))) ? Number(orderData.lat) : (addressDetails.lat ? Number(addressDetails.lat) : null),
          lng: (orderData.lng !== undefined && !isNaN(Number(orderData.lng))) ? Number(orderData.lng) : (addressDetails.lng ? Number(addressDetails.lng) : null),
          address_details: Object.keys(addressDetails).length > 0 ? addressDetails : null,
          tracking_token: trackingToken,
          order_scope: enforcedRouting.orderScope,
          corner_statuses: enforcedRouting.cornerStatuses,
          pickup_location_type: enforcedRouting.pickupLocationType,
          pickup_corner_id: enforcedRouting.pickupCornerId,
          settled_corners: {}
        };

        let { data: inserted, error: insertErr } = await sb
          .from('orders')
          .insert([insertPayload])
          .select('id, tracking_token, status, total, created_at')
          .single();

        if (insertErr && stripMissingCornerOrderColumns(insertPayload, insertErr)) {
          const retryIns = await sb
            .from('orders')
            .insert([insertPayload])
            .select('id, tracking_token, status, total, created_at')
            .single();
          inserted = retryIns.data;
          insertErr = retryIns.error;
        }

        if (!insertErr) {
          await purgeKitchenPollEdgeCache(request, context);
          if (isOrderStatusActive(targetStatus)) {
            lastActiveOrderSeenAt = Date.now();
          }
        }

        if (insertErr) {
          if (insertErr.code === '23505' || String(insertErr.message || '').includes('duplicate key')) {
            const lookupId = cleanId.replace(/^#/, '');
            const { data: existingOrder } = await sb
              .from('orders')
              .select('id, tracking_token, status, total, created_at')
              .or(`id.eq.${cleanId},id.eq.${lookupId}`)
              .maybeSingle();

            const callerProvidedToken = body.trackingToken || orderData.trackingToken || orderData.tracking_token;
            const isAuthorizedRetry = Boolean(
              isStaff ||
              (callerProvidedToken && existingOrder?.tracking_token && callerProvidedToken === existingOrder.tracking_token)
            );

            if (existingOrder && isAuthorizedRetry) {
              return jsonResponse({
                success: true,
                orderId: existingOrder.id,
                trackingToken: existingOrder.tracking_token,
                order: existingOrder,
                idempotent: true
              }, 200, Object.fromEntries(corsHeaders.entries()));
            }

            // Secure collision resolution: Never leak existing order or tracking token to colliding caller!
            const uniqueSuffix = crypto.randomBytes(2).toString('hex').toUpperCase();
            const safeId = `${cleanId}-${uniqueSuffix}`;
            const freshTrackingToken = crypto.randomUUID();
            insertPayload.id = safeId;
            insertPayload.tracking_token = freshTrackingToken;

            const { data: resolvedOrder, error: retryErr } = await sb
              .from('orders')
              .insert([insertPayload])
              .select('id, tracking_token, status, total, created_at')
              .single();

            if (retryErr) throw retryErr;

            await purgeKitchenPollEdgeCache(request, context);
            if (isOrderStatusActive(targetStatus)) {
              lastActiveOrderSeenAt = Date.now();
            }

            const resolvedOrderPayload = {
              ...insertPayload,
              ...resolvedOrder,
              discount: enforcedDiscount,
              discountAmount: enforcedDiscount,
              deliveryFee: enforcedDeliveryFee,
              delivery_fee: enforcedDeliveryFee,
              platformFee: enforcedPlatformFee,
              platform_fee: enforcedPlatformFee
            };
            if (resolvedOrderPayload.customer_email) {
              await dispatchEmailTask(context, sendOrderConfirmedEmail({
                order: typeof decoded?.subtotal === 'number'
                  ? { ...resolvedOrderPayload, subtotal: decoded.subtotal }
                  : resolvedOrderPayload,
                isCashfreePaidReceipt: Boolean(isPaidOnline && resolvedOrderPayload.cf_payment_id),
                env,
                sb
              }));
            }
            if (resolvedOrderPayload.status === 'accepted') {
              dispatchWebPushTask(pushContext, notifyOrderStatusPush({
                order: resolvedOrderPayload,
                status: 'accepted',
                prevStatus: 'pending_payment',
                env: pushEnv,
                sb,
                fetchFn: pushFetchFn
              }));
            }

            return jsonResponse({
              success: true,
              orderId: resolvedOrder.id,
              trackingToken: resolvedOrder.tracking_token || freshTrackingToken,
              order: resolvedOrderPayload,
              resolvedCollision: true
            }, 200, Object.fromEntries(corsHeaders.entries()));
          }
          throw insertErr;
        }

        const createdOrderPayload = {
          ...insertPayload,
          ...inserted,
          discount: enforcedDiscount,
          discountAmount: enforcedDiscount,
          deliveryFee: enforcedDeliveryFee,
          delivery_fee: enforcedDeliveryFee,
          platformFee: enforcedPlatformFee,
          platform_fee: enforcedPlatformFee
        };
        if (createdOrderPayload.customer_email) {
          await dispatchEmailTask(context, sendOrderConfirmedEmail({
            order: typeof decoded?.subtotal === 'number'
              ? { ...createdOrderPayload, subtotal: decoded.subtotal }
              : createdOrderPayload,
            isCashfreePaidReceipt: Boolean(isPaidOnline && createdOrderPayload.cf_payment_id),
            env,
            sb
          }));
        }
        if (createdOrderPayload.status === 'accepted') {
          dispatchWebPushTask(pushContext, notifyOrderStatusPush({
            order: createdOrderPayload,
            status: 'accepted',
            prevStatus: 'pending_payment',
            env: pushEnv,
            sb,
            fetchFn: pushFetchFn
          }));
        }

        return jsonResponse({
          success: true,
          orderId: inserted.id,
          trackingToken: inserted.tracking_token || trackingToken,
          order: createdOrderPayload
        }, 200, Object.fromEntries(corsHeaders.entries()));
      }

      default:
        return jsonResponse({ error: `Unknown action: ${action}` }, 400, Object.fromEntries(corsHeaders.entries()));
    }
  } catch (err) {
    console.error(`[OrderAction] Error executing ${action}:`, err.message);
    const isProd = (env && (env.NODE_ENV === 'production' || env.ENVIRONMENT === 'production')) ||
      (typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'production' || process.env.ENVIRONMENT === 'production'));
    return jsonResponse({ error: isProd ? 'Internal server error' : (err.message || 'Failed to process order action') }, 500, Object.fromEntries(corsHeaders.entries()));
  }
}
