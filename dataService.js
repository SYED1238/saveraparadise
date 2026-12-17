/**
 * QuickBite Unified Data Service
 * Handles categories, food dishes, and live orders.
 * Persists locally via localStorage and includes a Supabase-ready adapter structure.
 */

import { supabase } from './supabaseClient.js';
import { isStaffSessionActive, ensureAdminToken } from './securityUtils.js';
import {
  getOperationalDayKey,
  normalizeOperationalDayKey,
  resolveEffectiveDishInStock,
  normalizeCornerRecord,
  evaluateCornerAwareCheckout,
  computeRoadDistanceKm,
  computeCornerRiderDistanceFee,
  formatPrepTimeLabels,
  normalizeKitchenPrepRange,
  parseDishPrepTimeRange,
  resolveCornerPrepTimeRange,
  computeBagPrepTimeRange,
  computeExtendedDistanceSurcharge,
  normalizeKitchenDistanceRules,
  resolveOrderDistanceAndRules,
  resolveOrderDistanceAndRulesAsync,
  fetchLiveRoadRoute,
  getCachedRoadRoute,
  clearRoadRouteCache,
  applyCornerDistanceConfigsMap,
  resolveOrderDirectPickupStops
} from './api/_corners.js';

import {
  normalizePortionVariants,
  getDishPortions,
  resolveDishPortion,
  resolveDishDefaultPrice,
  resolveEffectivePortionsInStock,
  formatDishNameWithPortion,
  stripHalfFullFromDishName,
  detectHalfFullDishPairs,
  buildMergedHalfFullDish,
  restoreLegacyHalfFullPair
} from './api/_portions.js';

import {
  parseCaloriesNumber,
  formatCaloriesValue,
  classifyDishProfile,
  estimateDishCalories,
  getDefaultDetailPresetForDish,
  normalizeDetailOptions,
  resolveDishDetailPresentation
} from './api/_dishDetails.js';

import {
  MAINTENANCE_WINDOW,
  getMaintenanceState
} from './api/_maintenance.js';

export const DOORSTEP_WAIT_SECONDS = 420;
export const DOORSTEP_WAIT_MS = DOORSTEP_WAIT_SECONDS * 1000;

export {
  MAINTENANCE_WINDOW,
  getMaintenanceState,
  getOperationalDayKey,
  normalizeOperationalDayKey,
  resolveEffectiveDishInStock,
  parseDishPrepTimeRange,
  resolveCornerPrepTimeRange,
  computeBagPrepTimeRange,
  computeExtendedDistanceSurcharge,
  normalizeKitchenDistanceRules,
  resolveOrderDistanceAndRules,
  resolveOrderDistanceAndRulesAsync,
  fetchLiveRoadRoute,
  getCachedRoadRoute,
  clearRoadRouteCache,
  resolveOrderDirectPickupStops,
  normalizePortionVariants,
  getDishPortions,
  resolveDishPortion,
  resolveDishDefaultPrice,
  resolveEffectivePortionsInStock,
  formatDishNameWithPortion,
  stripHalfFullFromDishName,
  detectHalfFullDishPairs,
  buildMergedHalfFullDish,
  restoreLegacyHalfFullPair,
  parseCaloriesNumber,
  formatCaloriesValue,
  classifyDishProfile,
  estimateDishCalories,
  getDefaultDetailPresetForDish,
  normalizeDetailOptions,
  resolveDishDetailPresentation
};

const STORAGE_KEYS = {
  CATEGORIES: 'quickbite_categories',
  CATEGORY_IMAGES: 'quickbite_category_images',
  DISHES: 'quickbite_dishes',
  ORDERS: 'quickbite_orders',
  SETTINGS: 'quickbite_settings',
  ADDRESSES: 'quickbite_user_addresses',
  USER: 'quickbite_custom_user',
  UPLOADED_IMAGES: 'quickbite_uploaded_images',
  CORNERS: 'quickbite_corners',
  CORNER_PRICING: 'quickbite_corner_dish_pricing',
  COD_BLOCKS: 'quickbite_cod_blocks'
};

export const ORDER_STATUS_RANKS = {
  'pending': 0,
  'accepted': 1,
  'cooking': 2,
  'ready_for_pickup': 3,
  'on_the_way': 4,
  'delivered': 5,
  'undelivered': 5,
  'cancelled': -1
};

export const STATUS_TO_STEP_INDEX = {
  'pending': 0,
  'accepted': 0,
  'cooking': 1,
  'ready_for_pickup': 2,
  'on_the_way': 3,
  'delivered': 4,
  'undelivered': -2,
  'cancelled': -1
};

export const STATUS_TO_LABEL_MAP = {
  'pending': 'Pending',
  'accepted': 'Accepted',
  'cooking': 'Preparing',
  'ready_for_pickup': 'Ready to Dispatch',
  'on_the_way': 'Dispatched',
  'delivered': 'Delivered',
  'undelivered': 'Undelivered (Returned)',
  'cancelled': 'Cancelled'
};

function resolveCancelRejectionFallback(errMsg = '', prevStatus = null) {
  const msg = String(errMsg || '').toLowerCase();
  let status = null;
  if (/\bundelivered\b/.test(msg)) {
    status = 'undelivered';
  } else if (/\bdelivered\b/.test(msg)) {
    status = 'delivered';
  } else if (/on_the_way|out for delivery|dispatched/.test(msg)) {
    status = 'on_the_way';
  } else if (/ready_for_pickup|ready for pickup|ready to dispatch/.test(msg)) {
    status = 'ready_for_pickup';
  } else if (/\bcooking\b/.test(msg)) {
    status = 'cooking';
  } else if (prevStatus && ['cooking', 'ready_for_pickup', 'on_the_way', 'delivered', 'undelivered'].includes(prevStatus)) {
    status = prevStatus;
  } else {
    status = 'cooking';
  }
  return {
    status,
    statusLabel: status === 'cooking' ? 'Cooking in Kitchen' : (STATUS_TO_LABEL_MAP[status] || 'Cooking in Kitchen'),
    stepIndex: STATUS_TO_STEP_INDEX[status] !== undefined ? STATUS_TO_STEP_INDEX[status] : 1
  };
}

function extractCornerOrderFields(remote = {}, local = null) {
  return {
    orderScope: remote.order_scope || remote.orderScope || remote.address_details?.orderScope || local?.orderScope || 'main_only',
    cornerStatuses: remote.corner_statuses || remote.cornerStatuses || remote.address_details?.cornerStatuses || local?.cornerStatuses || null,
    pickupLocationType: remote.pickup_location_type || remote.pickupLocationType || remote.address_details?.pickupLocationType || local?.pickupLocationType || 'savera_main',
    pickupCornerId: remote.pickup_corner_id || remote.pickupCornerId || remote.address_details?.pickupCornerId || local?.pickupCornerId || null,
    settledCorners: remote.settled_corners || remote.settledCorners || local?.settledCorners || {},
    cornerAccounting: remote.address_details?.cornerAccounting || remote.cornerAccounting || local?.cornerAccounting || null,
    cornerSubtotal: remote.corner_subtotal !== undefined ? Number(remote.corner_subtotal) : (local?.cornerSubtotal ?? null),
    cornerDeduction: remote.corner_deduction !== undefined ? Number(remote.corner_deduction) : (local?.cornerDeduction ?? 0),
    cornerPromoDiscount: remote.corner_promo_discount !== undefined ? Number(remote.corner_promo_discount) : (local?.cornerPromoDiscount ?? 0),
    cornerDealDiscount: remote.corner_deal_discount !== undefined ? Number(remote.corner_deal_discount) : (local?.cornerDealDiscount ?? 0),
    cornerBearerMode: remote.corner_bearer_mode || local?.cornerBearerMode || null,
    cornerNetShare: remote.corner_net_share !== undefined ? Number(remote.corner_net_share) : (local?.cornerNetShare ?? null)
  };
}

function resolveLocalCancelOverrideAddressDetails(remoteAddressDetails = null, local = null) {
  const base = {
    ...(remoteAddressDetails && typeof remoteAddressDetails === 'object' ? remoteAddressDetails : {}),
    ...((local?.addressDetails || local?.address_details) && typeof (local?.addressDetails || local?.address_details) === 'object'
      ? (local?.addressDetails || local?.address_details)
      : {})
  };
  delete base.riderPickupStage;
  delete base.riderAssignedAt;
  delete base.waitingStartedAt;
  base.riderWaitingAtDoorstep = false;
  return Object.keys(base).length > 0 ? base : null;
}

export const DEFAULT_PAYOUT_CONFIG = {
  activeMethod: 'tiered_standard', // 'tiered_standard' | 'tiered_milestone' | 'flat_linear'
  tieredStandard: {
    basePay: 25,         // ₹25 guaranteed for first baseKm
    baseKm: 1.0,         // first 1.0 km
    extraKmRate: 10      // ₹10 per km beyond baseKm
  },
  tieredMilestone: {
    basePay: 25,         // ₹25 guaranteed for first baseKm
    baseKm: 1.0,         // first 1.0 km
    extraKmRate: 10,     // ₹10 per km for first milestoneOrders
    milestoneOrders: 10, // 10 completed orders milestone
    surgeExtraKmRate: 15 // ₹15 per km from order 11+
  },
  flatLinear: {
    ratePerKm: 30        // ₹30 per road km driven
  },
  undeliveredCompensation: {
    mode: 'zero',        // 'zero' | 'half' | 'base' | 'custom'
    customAmount: 20     // ₹20 default custom fuel allowance
  },
  minCashfreeUpiPayout: 500, // ₹500 minimum when using Cashfree Payouts API (saves transfer fees)
  upiPayoutMode: 'direct_upi' // 'direct_upi' (₹0 fee QR/App) | 'cashfree_api' (automated Cashfree Payouts V2)
};

export function getShiftStartTimeMs(refTime = Date.now()) {
  const d = new Date(refTime);
  const hour = d.getHours();
  // Restaurant dinner shifts wrap up past midnight. Reset daily at 1:00 AM:
  // If hour < 1 (00:00 - 00:59:59), the current shift started yesterday at 1:00 AM.
  // If hour >= 1 (01:00 - 23:59:59), the current shift started today at 1:00 AM.
  const shiftStart = new Date(d);
  if (hour < 1) {
    shiftStart.setDate(shiftStart.getDate() - 1);
  }
  shiftStart.setHours(1, 0, 0, 0);
  return shiftStart.getTime();
}

export function parseTimestampMs(val) {
  if (!val) return Date.now();
  if (typeof val === 'number') return isNaN(val) ? Date.now() : val;
  const parsed = new Date(val).getTime();
  return isNaN(parsed) ? Date.now() : parsed;
}

// ========================================================
// INDEXEDDB RESILIENT PERSISTENCE LAYER (No 5MB Quota Limits)
// ========================================================
const IDB_NAME = 'quickbite_unified_db';
const IDB_VERSION = 1;
const IDB_STORE = 'app_storage';

function openIDB() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        console.warn('[IDB] open error:', req.error);
        resolve(null);
      };
    } catch {
      resolve(null);
    }
  });
}

export async function idbGet(key) {
  try {
    const db = await openIDB();
    if (!db) return null;
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function idbSet(key, val) {
  try {
    const db = await openIDB();
    if (!db) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      const req = store.put(val, key);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function idbDelete(key) {
  try {
    const db = await openIDB();
    if (!db) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      const req = store.delete(key);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}


// Fixed restaurant coordinates backend anchor for Savera Paradise: 12.72088913328626, 77.28051033981335 (Aga Complex, Railway Station Road, Ramanagara)
export const RESTAURANT_COORDINATES = Object.freeze({
  lat: 12.72088913328626,
  lng: 77.28051033981335,
  dms: '12°43\'15.2"N 77°16\'49.8"E',
  name: 'Savera Paradise',
  address: 'Railway Station Road, Ramanagara',
  mapsUrl: 'https://www.google.com/maps/place/Savera+Paradise/@12.7208891,77.2805103,17z'
});

export const DEFAULT_SETTINGS = {
  storeOpen: true,
  storeClosedReason: 'The kitchen is currently closed for orders.',
  openTime: '11:00 AM',
  closeTime: '11:00 PM',
  statusNotice: 'Open Now: 11:00 AM – 11:00 PM • Delivery & Pickup',
  isRushPaused: false,
  pauseUntil: null,
  pauseMinutes: 20,
  pauseReason: 'High kitchen rush — orders temporarily paused',
  // Fixed backend coordinates anchor (12°43'15.2"N 77°16'49.8"E)
  restaurantName: 'Savera Paradise',
  restaurantAddress: 'Railway Station Road, Ramanagara',
  restaurantMapsUrl: 'https://www.google.com/maps/place/Savera+Paradise/@12.7208891,77.2805103,17z',
  restaurantLat: RESTAURANT_COORDINATES.lat,
  restaurantLng: RESTAURANT_COORDINATES.lng,
  deliveryRadiusKm: 7,
  deliveryBaseRadiusKm: 3,
  deliveryExtraPerKmFee: 0,
  codDistanceLimitEnabled: false,
  codMaxDistanceKm: 3,
  restaurantPhone: '+91 98450 12345',
  helpline: '+91 98450 12345',
  // Delivery Settings & Free Delivery Threshold
  deliveryFeeStandard: 40,
  minOrderValue: 0, // Minimum order value to place an order (0 = no minimum order limit)
  freeDeliveryEnabled: true,
  freeDeliveryThreshold: 250, // orders above 250 get free delivery
  maxActiveOrdersPerCustomer: 2, // Cannot make 3rd order until 1st order is delivered (max 2 active undelivered orders at a time)
  // Promotional Offer & Coupon Settings
  offerActive: true,
  offerCode: 'SAVERA20',
  offerDiscountType: 'percent', // 'percent' | 'flat'
  offerDiscountPercent: 20,
  offerDiscountAmount: 50, // e.g. 50 off
  offerMinOrder: 199, // valid above orders 199
  offerTitle: 'Craving Savera? Get 20% OFF Today!',
  offerSubtext: 'Use coupon code at checkout for 20% off plus 100% Free Shipping.',
  offerFreeDelivery: true,
  // Dynamic Unlocked Deals & Wholesale Pricing (Optional 3rd Promotion Mode)
  unlockedDealsEnabled: false,
  unlockedDealsMinOrder: 299,
  unlockedDealsDiscountPct: 15,
  unlockedDealsTitle: 'Wholesale Club Deals',
  unlockedDealsSubtext: 'Shop for ₹299 to unlock special menu prices!',
  // Kitchen Alarm Sound Engine: 'r2_custom' (Funk Criminal) | 'classic_chime' (Synthesized POS bell)
  kitchenAlarmMode: 'r2_custom',
  // Kitchen Dispatch Mode: true = 'accepted' orders directly advance to 'ready_for_pickup' and alarm riders; false = 2-step (accepted -> cooking -> ready_for_pickup)
  directDispatchOnPrep: false,
  // Cash on Delivery (COD) Global Toggle: true = COD & Online enabled; false = Online UPI/Cards payment only
  codEnabled: true,
  // Kitchen Preparing Time window (minutes added to rider transit for storefront & live tracker ETA)
  kitchenPrepMinMins: 15,
  kitchenPrepMaxMins: 20,
  // Daily Stock Auto-Return: true = dishes marked Out of Stock today automatically return In Stock the next day (1:00 AM IST)
  returnStockEveryDay: false,
  returnStockEnabledDate: null,
  // Corners Multi-Counter Controls
  multiCornerPickupMode: 'bring_to_savera',
  cornersCouponsMasterEnabled: true,
  cornersDynamicPricingMasterEnabled: true,
  mainCornerImage: '/savera-logo.png',
  // Fleet Rider Testing Mode (restricts upcoming pool parcels to the selected rider)
  riderTestingModeEnabled: false
};

// ========================================================
// DEFAULT SEED DATA
// ========================================================
export const DEFAULT_ORDERS = [];

export const DEFAULT_RIDER_AVATAR_URL =
  '/api/r2-image?key=profile%2Fmale%2F3D_Cowboy_Male_Avatar_Icon___Minimalist_Round_Profile_Picture-removebg-preview.png';

const LEGACY_GENERIC_RIDER_SVGS = new Set([
  '/avatars/rider-1.svg',
  '/avatars/rider-2.svg'
]);

export function resolveRiderAvatarUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean || clean.includes('unsplash.com') || LEGACY_GENERIC_RIDER_SVGS.has(clean)) {
    return DEFAULT_RIDER_AVATAR_URL;
  }
  return clean;
}

export const DEFAULT_RIDERS = [
  {
    id: 'rider-2233',
    pin: '2233',
    name: 'Zaid Khan',
    phone: '+91 98451 22334',
    vehicle: '🏍️ Honda Activa 6G',
    avatar: '🏍️',
    avatarImg: DEFAULT_RIDER_AVATAR_URL,
    status: 'online',
    maxActiveOrders: 1
  },
  {
    id: 'rider-4422',
    pin: '4422',
    name: 'Tanveer Ahmed',
    phone: '+91 97777 66666',
    vehicle: '🏍️ Bajaj Pulsar 150',
    avatar: '🏍️',
    avatarImg: DEFAULT_RIDER_AVATAR_URL,
    status: 'online',
    maxActiveOrders: 1
  },
  {
    id: 'rider-4455',
    pin: '4455',
    name: 'Salman Ahmed',
    phone: '+91 96666 55555',
    vehicle: '🛵 TVS Jupiter',
    avatar: '🛵',
    avatarImg: DEFAULT_RIDER_AVATAR_URL,
    status: 'online',
    maxActiveOrders: 1
  },
  {
    id: 'rider-8811',
    pin: '8811',
    name: 'Arif Khan',
    phone: '+91 95555 44444',
    vehicle: '⚡ Ather 450X EV',
    avatar: '⚡',
    avatarImg: DEFAULT_RIDER_AVATAR_URL,
    status: 'online',
    maxActiveOrders: 1
  }
];

export const CANONICAL_CATEGORY_IMAGES = {
  'all': '/api/r2-image?key=categories%2Fcategory_1792937665372_e003a872-4cf0-4cde-8519-8970b8b3f8dd-removebg-preview.png',
  'cat-all': '/api/r2-image?key=categories%2Fcategory_1792937665372_e003a872-4cf0-4cde-8519-8970b8b3f8dd-removebg-preview.png',
  'biryani': '/api/r2-image?key=categories%2FGemini_Generated_Image_bm077mbm077mbm07-removebg-preview.png',
  'cat-biryani': '/api/r2-image?key=categories%2FGemini_Generated_Image_bm077mbm077mbm07-removebg-preview.png',
  'bbq-tandoori': '/api/r2-image?key=categories%2Fcategory_1792937103352_BBQ_and_tandoori_chicken_platter_2K_20261025193320-removebg-preview.png',
  'cat-bbq': '/api/r2-image?key=categories%2Fcategory_1792937103352_BBQ_and_tandoori_chicken_platter_2K_20261025193320-removebg-preview.png',
  'tandoori': '/api/r2-image?key=categories%2Fcategory_1792937103352_BBQ_and_tandoori_chicken_platter_2K_20261025193320-removebg-preview.png',
  'cat-tandoori': '/api/r2-image?key=categories%2Fcategory_1792937103352_BBQ_and_tandoori_chicken_platter_2K_20261025193320-removebg-preview.png',
  'seafood': '/api/r2-image?key=categories%2Fcategory_1792937169468_Seafood_dishes_with_lemon_wedges_2K_20261025193534-removebg-preview.png',
  'cat-seafood': '/api/r2-image?key=categories%2Fcategory_1792937169468_Seafood_dishes_with_lemon_wedges_2K_20261025193534-removebg-preview.png',
  'chinese-dry': '/api/r2-image?key=categories%2Fcategory_1792937267768_Indo-Chinese_dry_starter_dish_2K_20261025193708-removebg-preview.png',
  'cat-chinese': '/api/r2-image?key=categories%2Fcategory_1792937267768_Indo-Chinese_dry_starter_dish_2K_20261025193708-removebg-preview.png',
  'chinese': '/api/r2-image?key=categories%2Fcategory_1792937267768_Indo-Chinese_dry_starter_dish_2K_20261025193708-removebg-preview.png',
  'kabab-spl': '/api/r2-image?key=categories%2Fcategory_1792937330965_Mixed_kebab_platter_served_with_2K_20261025193820-removebg-preview.png',
  'cat-kebab': '/api/r2-image?key=categories%2Fcategory_1792937330965_Mixed_kebab_platter_served_with_2K_20261025193820-removebg-preview.png',
  'chicken-gravy': '/api/r2-image?key=categories%2Fcategory_1792937430156_Chicken_curry_in_bowl_2K_20261025193939-removebg-preview.png',
  'cat-gravy': '/api/r2-image?key=categories%2Fcategory_1792937430156_Chicken_curry_in_bowl_2K_20261025193939-removebg-preview.png',
  'gravy': '/api/r2-image?key=categories%2Fcategory_1792937430156_Chicken_curry_in_bowl_2K_20261025193939-removebg-preview.png',
  'roti-items': '/api/r2-image?key=categories%2Fcategory_1792937765385_Assortment_of_Indian_breads_served_2K_20261025194513-removebg-preview.png',
  'cat-roti': '/api/r2-image?key=categories%2Fcategory_1792937765385_Assortment_of_Indian_breads_served_2K_20261025194513-removebg-preview.png',
  'breads': '/api/r2-image?key=categories%2Fcategory_1792937765385_Assortment_of_Indian_breads_served_2K_20261025194513-removebg-preview.png',
  'cat-breads': '/api/r2-image?key=categories%2Fcategory_1792937765385_Assortment_of_Indian_breads_served_2K_20261025194513-removebg-preview.png',
  'shawarma-rolls': '/api/r2-image?key=categories%2Fcategory_1792937884259_Chicken_shawarma_wrap_and_rolls_2K_20261025194737-removebg-preview.png',
  'cat-shawarma': '/api/r2-image?key=categories%2Fcategory_1792937884259_Chicken_shawarma_wrap_and_rolls_2K_20261025194737-removebg-preview.png',
  'veg-gravy': '/api/r2-image?key=categories%2Fcategory_1792937628345_Serving_paneer_gravy_and_dal_2K_20261025194236-removebg-preview.png',
  'cat-veg': '/api/r2-image?key=categories%2Fcategory_1792937628345_Serving_paneer_gravy_and_dal_2K_20261025194236-removebg-preview.png',
  'combos': '/api/r2-image?key=categories%2Fcategory_1792937665372_e003a872-4cf0-4cde-8519-8970b8b3f8dd-removebg-preview.png',
  'combo': '/api/r2-image?key=categories%2Fcategory_1792937665372_e003a872-4cf0-4cde-8519-8970b8b3f8dd-removebg-preview.png',
  'cat-combos': '/api/r2-image?key=categories%2Fcategory_1792937665372_e003a872-4cf0-4cde-8519-8970b8b3f8dd-removebg-preview.png'
};

export function isComboCategory(cat) {
  if (!cat) return false;
  if (typeof cat === 'string') {
    const val = cat.trim().toLowerCase();
    return val === 'combos' || val === 'combo' || val === 'cat-combos' || /\bcombos?\b/i.test(val);
  }
  const id = String(cat.id || '').trim().toLowerCase();
  const slug = String(cat.slug || '').trim().toLowerCase();
  const name = String(cat.name || '').trim().toLowerCase();
  return (
    id === 'cat-combos' ||
    id === 'cat-combo' ||
    slug === 'combos' ||
    slug === 'combo' ||
    /\bcombos?\b/i.test(slug) ||
    /\bcombos?\b/i.test(name)
  );
}

export function normalizeSortOrder(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 1) return null;
  return Math.floor(num);
}

/**
 * Moves `movedId` inside `orderedIds` to 1-based position `targetPos1Based`,
 * pushing intervening items one slot higher (when moving up) or lower (when moving down).
 */
export function moveIdInOrderedList(orderedIds, movedId, targetPos1Based) {
  if (!Array.isArray(orderedIds)) return [];
  const seen = new Set();
  const cleanIds = [];
  for (const raw of orderedIds) {
    const id = String(raw || '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      cleanIds.push(id);
    }
  }
  const cleanMoved = String(movedId || '').trim();
  if (!cleanMoved || cleanIds.length <= 1) return cleanIds;
  const fromIdx = cleanIds.indexOf(cleanMoved);
  if (fromIdx === -1) return cleanIds;
  const parsedPos = Number(targetPos1Based);
  const clampedPos = Number.isFinite(parsedPos)
    ? Math.max(1, Math.min(cleanIds.length, Math.floor(parsedPos)))
    : (fromIdx + 1);
  const targetIdx = clampedPos - 1;
  if (targetIdx === fromIdx) return cleanIds;
  const next = cleanIds.slice();
  const [item] = next.splice(fromIdx, 1);
  next.splice(targetIdx, 0, item);
  return next;
}

/**
 * Slot-preserving permutation: places `reorderedSubsetIds` back into the exact
 * indices they occupied within `fullList`, then assigns contiguous 1-based `sortOrder` (`1..N`).
 * Preserves relative positions of all items outside the reordered subset (e.g., other categories).
 */
export function applySubsetSlotOrder(fullList, reorderedSubsetIds) {
  if (!Array.isArray(fullList)) return [];
  const cloned = fullList.map(item => (item && typeof item === 'object' ? { ...item } : item));
  if (!Array.isArray(reorderedSubsetIds) || reorderedSubsetIds.length === 0) {
    return cloned.map((item, idx) => (item && typeof item === 'object' ? { ...item, sortOrder: idx + 1 } : item));
  }

  const itemById = new Map();
  for (const item of cloned) {
    if (item && item.id !== undefined && item.id !== null) {
      itemById.set(String(item.id), item);
    }
  }

  const cleanSubsetIds = [];
  const seenSubset = new Set();
  for (const rawId of reorderedSubsetIds) {
    const id = String(rawId || '').trim();
    if (id && !seenSubset.has(id) && itemById.has(id)) {
      seenSubset.add(id);
      cleanSubsetIds.push(id);
    }
  }

  if (cleanSubsetIds.length === 0) {
    return cloned.map((item, idx) => (item && typeof item === 'object' ? { ...item, sortOrder: idx + 1 } : item));
  }

  const slotIndices = [];
  for (let i = 0; i < cloned.length; i++) {
    const id = cloned[i]?.id !== undefined && cloned[i]?.id !== null ? String(cloned[i].id) : '';
    if (id && seenSubset.has(id)) {
      slotIndices.push(i);
    }
  }

  const nextList = cloned.slice();
  for (let k = 0; k < slotIndices.length && k < cleanSubsetIds.length; k++) {
    nextList[slotIndices[k]] = itemById.get(cleanSubsetIds[k]);
  }

  return nextList.map((item, idx) => (item && typeof item === 'object' ? { ...item, sortOrder: idx + 1 } : item));
}

export function isComboDish(dish) {
  if (!dish || typeof dish !== 'object') return false;
  if (dish.isCombo === false || dish.is_combo === false) return false;
  if (dish.isCombo === true || dish.is_combo === true) return true;
  if (isComboCategory({ slug: dish.category, name: dish.categoryName })) return true;
  const badge = String(dish.badge || '').trim();
  return /\bcombos?\b/i.test(badge);
}

export function normalizeComboItems(raw) {
  let arr = raw;
  if (typeof arr === 'string') {
    const trimmed = arr.trim();
    if (trimmed.startsWith('[')) {
      try {
        arr = JSON.parse(trimmed);
      } catch {
        arr = [];
      }
    } else {
      arr = [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const items = [];
  for (const entry of arr) {
    const cleaned = String(entry ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (cleaned) items.push(cleaned);
    if (items.length >= 40) break;
  }
  return items;
}

export function parseComboItemsFromText(text) {
  if (!text || typeof text !== 'string') return [];
  return text
    .split(/\s*\+\s*|\r?\n+/)
    .map(part => part.replace(/\s+/g, ' ').trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 40);
}

export const DEFAULT_CATEGORIES = [
  {
    "id": "cat-combos",
    "name": "Combos",
    "emoji": "🍱",
    "image": "/api/r2-image?key=categories%2Fcategory_1792937665372_e003a872-4cf0-4cde-8519-8970b8b3f8dd-removebg-preview.png",
    "slug": "combos"
  },
  {
    "id": "cat-biryani",
    "name": "Rice & Biryani",
    "emoji": "🍚",
    "image": "/api/r2-image?key=categories%2FGemini_Generated_Image_bm077mbm077mbm07-removebg-preview.png",
    "slug": "biryani"
  },
  {
    "id": "cat-bbq",
    "name": "BBQ & Tandoori",
    "emoji": "🔥",
    "image": "/api/r2-image?key=categories%2Fcategory_1792937103352_BBQ_and_tandoori_chicken_platter_2K_20261025193320-removebg-preview.png",
    "slug": "bbq-tandoori"
  },
  {
    "id": "cat-seafood",
    "name": "Sea Food Dishes",
    "emoji": "🦐",
    "image": "/api/r2-image?key=categories%2Fcategory_1792937169468_Seafood_dishes_with_lemon_wedges_2K_20261025193534-removebg-preview.png",
    "slug": "seafood"
  },
  {
    "id": "cat-chinese",
    "name": "Chinese Dry",
    "emoji": "🥢",
    "image": "/api/r2-image?key=categories%2Fcategory_1792937267768_Indo-Chinese_dry_starter_dish_2K_20261025193708-removebg-preview.png",
    "slug": "chinese-dry"
  },
  {
    "id": "cat-kebab",
    "name": "Kebab Specials",
    "emoji": "🍢",
    "image": "/api/r2-image?key=categories%2Fcategory_1792937330965_Mixed_kebab_platter_served_with_2K_20261025193820-removebg-preview.png",
    "slug": "kabab-spl"
  },
  {
    "id": "cat-gravy",
    "name": "Chicken Gravies",
    "emoji": "🍲",
    "image": "/api/r2-image?key=categories%2Fcategory_1792937430156_Chicken_curry_in_bowl_2K_20261025193939-removebg-preview.png",
    "slug": "chicken-gravy"
  },
  {
    "id": "cat-roti",
    "name": "Roti & Breads",
    "emoji": "🫓",
    "image": "/api/r2-image?key=categories%2Fcategory_1792937765385_Assortment_of_Indian_breads_served_2K_20261025194513-removebg-preview.png",
    "slug": "roti-items"
  },
  {
    "id": "cat-shawarma",
    "name": "Shawarma & Rolls",
    "emoji": "🌯",
    "image": "/api/r2-image?key=categories%2Fcategory_1792937884259_Chicken_shawarma_wrap_and_rolls_2K_20261025194737-removebg-preview.png",
    "slug": "shawarma-rolls"
  },
  {
    "id": "cat-veg",
    "name": "Veg Gravy & Dal",
    "emoji": "🥗",
    "image": "/api/r2-image?key=categories%2Fcategory_1792937628345_Serving_paneer_gravy_and_dal_2K_20261025194236-removebg-preview.png",
    "slug": "veg-gravy"
  }
];

export const DEFAULT_DISHES = [
  {
    "id": "dish-biryani-rice-2pc-kebab",
    "name": "Biryani Rice & 2 Piece Kebab",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 130,
    "image": "/biryani-plate-1.png",
    "badge": "🔥 Value Combo",
    "time": "10 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Aromatic Biryani rice served with 2 crispy golden fried chicken kebabs.",
    "comboItems": ["Biryani Rice", "2 Piece Chicken Kebab"],
    "inStock": true
  },
  {
    "id": "dish-chicken-biryani-full",
    "name": "Chicken Biryani (Full)",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 210,
    "image": "/api/r2-image?key=dishes/dish_1793097034290_1000168930.jpg",
    "badge": "⭐ Bestseller",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Royal Dum Biryani loaded with tender, spiced chicken pieces and fragrant long-grain Basmati rice.",
    "inStock": true
  },
  {
    "id": "dish-chicken-biryani-half",
    "name": "Chicken Biryani (Half)",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 170,
    "image": "/api/r2-image?key=dishes/dish_1793097258522_1000168932.jpg",
    "badge": "⭐ Popular",
    "time": "10 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Single-portion authentic Chicken Dum Biryani cooked with secret spices.",
    "inStock": true
  },
  {
    "id": "dish-biryani-rice-full",
    "name": "Biryani Rice (Full)",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 95,
    "image": "/api/r2-image?key=dishes/dish_1793096978656_1000168929.jpg",
    "badge": "Popular",
    "time": "5 - 10 mins",
    "diet": "Non-Veg",
    "desc": "Full portion of rich, spiced Biryani Kuska rice simmered in chicken broth.",
    "inStock": true
  },
  {
    "id": "dish-biryani-rice-half",
    "name": "Biryani Rice (Half)",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 82,
    "image": "/api/r2-image?key=dishes/dish_1793097204110_1000168931.jpg",
    "badge": "",
    "time": "5 - 10 mins",
    "diet": "Non-Veg",
    "desc": "Half portion of aromatic spiced Biryani Kuska rice.",
    "inStock": true
  },
  {
    "id": "dish-ghee-rice-full",
    "name": "Ghee Rice (Full)",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 89,
    "image": "/api/r2-image?key=dishes/dish_1793096826036_1000168927.jpg",
    "badge": "Chef Special",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Fluffy Basmati rice gently sautéed in pure desi ghee with cashews and mild spices.",
    "inStock": true
  },
  {
    "id": "dish-ghee-rice-half",
    "name": "Ghee Rice (Half)",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 79,
    "image": "/api/r2-image?key=dishes/dish_1793354094169_dish_1793097371840_1000168934.jpg",
    "badge": "",
    "time": "8 - 10 mins",
    "diet": "Veg",
    "desc": "Half plate aromatic desi ghee rice.",
    "inStock": true
  },
  {
    "id": "dish-jeera-rice-full",
    "name": "Jeera Rice (Full)",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 105,
    "image": "/api/r2-image?key=dishes/dish_1793097437745_1000168935.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Fragrant cumin-tempered Basmati rice garnished with fresh coriander.",
    "inStock": true
  },
  {
    "id": "dish-jeera-rice-half",
    "name": "Jeera Rice (Half)",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 89,
    "image": "/api/r2-image?key=dishes/dish_1793097506601_1000168936.jpg",
    "badge": "",
    "time": "8 - 10 mins",
    "diet": "Veg",
    "desc": "Half plate cumin-flavored Basmati rice.",
    "inStock": true
  },
  {
    "id": "dish-chicken-fried-rice",
    "name": "Chicken Fried Rice",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 170,
    "image": "https://images.unsplash.com/photo-1603133872878-684f208fb84b?w=500&auto=format&fit=crop&q=80",
    "badge": "Wok Special",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Wok-tossed rice with tender shredded chicken, scrambled eggs, and crunchy spring onions.",
    "inStock": true
  },
  {
    "id": "dish-veg-fried-rice",
    "name": "Veg Fried Rice",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 139,
    "image": "/api/r2-image?key=dishes/dish_1793097728879_1000168937.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Garden fresh carrots, beans, and capsicum tossed with aromatic rice in Chinese wok style.",
    "inStock": true
  },
  {
    "id": "dish-egg-fried-rice",
    "name": "Egg Fried Rice",
    "category": "biryani",
    "categoryName": "Rice & Biryani",
    "price": 139,
    "image": "https://images.unsplash.com/photo-1512058564366-18510be2db19?w=500&auto=format&fit=crop&q=80",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Egg",
    "desc": "Classic Indo-Chinese fried rice stir-fried with fluffy scrambled eggs and mild peppers.",
    "inStock": true
  },
  {
    "id": "dish-tandoori-chicken-full",
    "name": "Tandoori Chicken (Full)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 499,
    "image": "/api/r2-image?key=dishes/dish_1793110322326_tandoori_chicken_full_and_half.jpg",
    "badge": "🔥 Charcoal Grilled",
    "time": "20 - 25 mins",
    "diet": "Non-Veg",
    "desc": "Whole chicken marinated overnight in spiced yogurt, charred to smoky perfection in clay tandoor.",
    "inStock": true
  },
  {
    "id": "dish-tandoori-chicken-half",
    "name": "Tandoori Chicken (Half)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 249,
    "image": "/api/r2-image?key=dishes/dish_1793110305057_tandoori_chicken_full_and_half.jpg",
    "badge": "Popular",
    "time": "18 - 20 mins",
    "diet": "Non-Veg",
    "desc": "Half portion of authentic charcoal roasted tandoori chicken served with mint chutney.",
    "inStock": true
  },
  {
    "id": "dish-grilled-chicken-full",
    "name": "Grilled Chicken (Full) (Starts 3 PM)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 499,
    "image": "/api/r2-image?key=dishes/dish_1793110287491_gril_chicken.jpg",
    "badge": "⏰ Starts 3 PM",
    "time": "20 - 25 mins",
    "diet": "Non-Veg",
    "desc": "Juicy Arabian-spiced whole chicken slow grilled on rotisserie skewers.",
    "inStock": true,
      "availableDays": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
      "timeRestricted": true,
      "availableFrom": "15:00",
      "availableTo": "23:30"
  },
  {
    "id": "dish-grilled-chicken-half",
    "name": "Grilled Chicken (Half) (Starts 3 PM)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 249,
    "image": "/api/r2-image?key=dishes/dish_1793110258772_gril_chicken.jpg",
    "badge": "⏰ Starts 3 PM",
    "time": "18 - 20 mins",
    "diet": "Non-Veg",
    "desc": "Half portion rotisserie chicken spiced with garlic, pepper, and herbs.",
    "inStock": true,
      "availableDays": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
      "timeRestricted": true,
      "availableFrom": "15:00",
      "availableTo": "23:30"
  },
  {
    "id": "dish-alfaham-chicken-full",
    "name": "Alfaham Chicken (Full)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 499,
    "image": "/api/r2-image?key=dishes/dish_1793110230774_Alfam_Chicken.jpg",
    "badge": "⭐ Arabian Legend",
    "time": "20 - 25 mins",
    "diet": "Non-Veg",
    "desc": "Authentic Arabian charcoal grilled chicken basted with lemon, green chilies, and Gulf spices.",
    "inStock": true
  },
  {
    "id": "dish-alfaham-chicken-half",
    "name": "Alfaham Chicken (Half)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 249,
    "image": "/api/r2-image?key=dishes/dish_1793110213751_Alfam_Chicken.jpg",
    "badge": "Popular",
    "time": "18 - 20 mins",
    "diet": "Non-Veg",
    "desc": "Half plate smoky charcoal-cooked Arabian Alfaham chicken.",
    "inStock": true
  },
  {
    "id": "dish-hariyali-kebab-full",
    "name": "Hariyali Kebab (Full)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 249,
    "image": "https://images.unsplash.com/photo-1567188040759-fb8a883dc6d8?w=500&auto=format&fit=crop&q=80",
    "badge": "",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Boneless chicken chunks marinated in mint, coriander, and green chili pesto, grilled in tandoor.",
    "inStock": true
  },
  {
    "id": "dish-hariyali-kebab-half",
    "name": "Hariyali Kebab (Half)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 140,
    "image": "/api/r2-image?key=dishes/dish_1793110363248_haryali_kabab_full_half.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half portion green herb chicken kebabs.",
    "inStock": true
  },
  {
    "id": "dish-kalmi-kebab",
    "name": "Kalmi Kebab",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 95,
    "image": "/api/r2-image?key=dishes/dish_1793110184821_kalmi_kabab.jpg",
    "badge": "Mughlai",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Succulent chicken drumstick marinated in creamy cashew, cardamom, and saffron marinade.",
    "inStock": true
  },
  {
    "id": "dish-chicken-tikka-full",
    "name": "Chicken Tikka (Full)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 249,
    "image": "/api/r2-image?key=dishes/dish_1793110167539_Chicken_Tikka.jpg",
    "badge": "Classic",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Boneless chicken cubes skewers roasted red hot with Kashmiri chili and mustard oil.",
    "inStock": true
  },
  {
    "id": "dish-chicken-tikka-half",
    "name": "Chicken Tikka (Half)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 140,
    "image": "/api/r2-image?key=dishes/dish_1793110136253_Chicken_Tikka.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half portion of authentic charcoal grilled chicken tikka.",
    "inStock": true
  },
  {
    "id": "dish-malai-tikka-full",
    "name": "Malai Tikka (Full)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 249,
    "image": "/api/r2-image?key=dishes/dish_1793110093741_malai_tikka.jpg",
    "badge": "Creamy",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Melt-in-mouth chicken pieces steeped in cream, cheese, white pepper, and green cardamom.",
    "inStock": true
  },
  {
    "id": "dish-malai-tikka-half",
    "name": "Malai Tikka (Half)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 140,
    "image": "/api/r2-image?key=dishes/dish_1793110067453_malai_tikka.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate rich and silky cream malai tikka.",
    "inStock": true
  },
  {
    "id": "dish-hyderabadi-kebab-full",
    "name": "Hyderabadi Kebab (Full)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 249,
    "image": "/api/r2-image?key=dishes/dish_1793110045588_hyderababi_kabab.jpg",
    "badge": "Spicy",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Deccan spiced fiery tandoori chicken kebab infused with roasted spices.",
    "inStock": true
  },
  {
    "id": "dish-hyderabadi-kebab-half",
    "name": "Hyderabadi Kebab (Half)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 140,
    "image": "/api/r2-image?key=dishes/dish_1793110017207_hyderababi_kabab.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half portion spicy Hyderabadi kebab.",
    "inStock": true
  },
  {
    "id": "dish-tandoori-kebab-full",
    "name": "Tandoori Kebab (Full)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 249,
    "image": "/api/r2-image?key=dishes/dish_1793109995873_tandoori_kabab.jpg",
    "badge": "",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Full plate roasted chicken kebabs straight from the clay pit.",
    "inStock": true
  },
  {
    "id": "dish-tandoori-kebab-half",
    "name": "Tandoori Kebab (Half)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 140,
    "image": "/api/r2-image?key=dishes/dish_1793109934758_tandoori_kabab.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate roasted chicken kebabs.",
    "inStock": true
  },
  {
    "id": "dish-tandoori-masala-full",
    "name": "Tandoori Masala (Full)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 540,
    "image": "/api/r2-image?key=dishes/dish_1793109915663_tandoorimasal.jpg",
    "badge": "Signature",
    "time": "20 - 25 mins",
    "diet": "Non-Veg",
    "desc": "Charcoal grilled tandoori chicken simmered in rich, buttery, spiced tomato gravy.",
    "inStock": true
  },
  {
    "id": "dish-tandoori-masala-half",
    "name": "Tandoori Masala (Half)",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 290,
    "image": "/api/r2-image?key=dishes/dish_1793109874609_tandoorimasal.jpg",
    "badge": "",
    "time": "18 - 20 mins",
    "diet": "Non-Veg",
    "desc": "Half plate smoky tandoori chicken in spicy gravy.",
    "inStock": true
  },
  {
    "id": "dish-teetar-kebab",
    "name": "Teetar Kebab",
    "category": "bbq-tandoori",
    "categoryName": "BBQ & Tandoori",
    "price": 170,
    "image": "/api/r2-image?key=dishes/dish_1793109616117_teetar.jpg",
    "badge": "Exotic",
    "time": "15 - 20 mins",
    "diet": "Non-Veg",
    "desc": "Marinated quail meat roasted over glowing coal embers.",
    "inStock": true
  },
  {
    "id": "dish-prawns-pepper-dry",
    "name": "Prawns Pepper Dry",
    "category": "seafood",
    "categoryName": "Sea Food Dishes",
    "price": 370,
    "image": "/api/r2-image?key=dishes/dish_1793117751235_prawns_pepper_dry.jpg",
    "badge": "⭐ Chef Special",
    "time": "15 - 18 mins",
    "diet": "Seafood",
    "desc": "Juicy sea prawns tossed with crushed Malabar black pepper, curry leaves, and browned onions.",
    "inStock": true
  },
  {
    "id": "dish-prawns-dry",
    "name": "Prawns Dry",
    "category": "seafood",
    "categoryName": "Sea Food Dishes",
    "price": 370,
    "image": "/api/r2-image?key=dishes/dish_1793117721188_prawns_dry.jpg",
    "badge": "",
    "time": "15 - 18 mins",
    "diet": "Seafood",
    "desc": "Crisp pan-fried fresh prawns coated with coastal spices.",
    "inStock": true
  },
  {
    "id": "dish-prawns-chilli",
    "name": "Prawns Chilli",
    "category": "seafood",
    "categoryName": "Sea Food Dishes",
    "price": 370,
    "image": "/api/r2-image?key=dishes/dish_1793117768593_prawns_chilli.jpg",
    "badge": "Spicy",
    "time": "15 - 18 mins",
    "diet": "Seafood",
    "desc": "Wok-fried prawns tossed in spicy soya sauce, fresh green chilies, and bell peppers.",
    "inStock": true
  },
  {
    "id": "dish-prawns-kabab",
    "name": "Prawns Kabab",
    "category": "seafood",
    "categoryName": "Sea Food Dishes",
    "price": 370,
    "image": "/api/r2-image?key=dishes/dish_1793117788272_prawns_kabab.jpg",
    "badge": "",
    "time": "15 - 18 mins",
    "diet": "Seafood",
    "desc": "Crispy battered and deep-fried succulent prawns sprinkled with chaat masala.",
    "inStock": true
  },
  {
    "id": "dish-prawns-masala",
    "name": "Prawns Masala",
    "category": "seafood",
    "categoryName": "Sea Food Dishes",
    "price": 370,
    "image": "/api/r2-image?key=dishes/dish_1793117684509_prawns_masala.jpg",
    "badge": "Gravy",
    "time": "18 - 20 mins",
    "diet": "Seafood",
    "desc": "Tender prawns cooked in a rich, tangy onion-tomato gravy with aromatic coastal spices.",
    "inStock": true
  },
  {
    "id": "dish-fish-masala",
    "name": "Fish Masala",
    "category": "seafood",
    "categoryName": "Sea Food Dishes",
    "price": 250,
    "image": "/api/r2-image?key=dishes/dish_1793117664710_fish_masala.jpg",
    "badge": "Popular",
    "time": "15 - 18 mins",
    "diet": "Seafood",
    "desc": "Fresh fish steaks simmered in traditional spiced curry gravy.",
    "inStock": true
  },
  {
    "id": "dish-fish-tikka",
    "name": "Fish Tikka",
    "category": "seafood",
    "categoryName": "Sea Food Dishes",
    "price": 250,
    "image": "/api/r2-image?key=dishes/dish_1793117639606_fish_tikka.jpg",
    "badge": "Tandoori",
    "time": "15 - 18 mins",
    "diet": "Seafood",
    "desc": "Boneless fish cubes marinated in ajwain, yogurt, and chili, roasted in clay tandoor.",
    "inStock": true
  },
  {
    "id": "dish-chilli-fish",
    "name": "Chilli Fish",
    "category": "seafood",
    "categoryName": "Sea Food Dishes",
    "price": 250,
    "image": "/api/r2-image?key=dishes/dish_1793117621523_chilli_fish.jpg",
    "badge": "Indo-Chinese",
    "time": "12 - 15 mins",
    "diet": "Seafood",
    "desc": "Crispy batter-fried fish tossed with dark soy, garlic, and hot green peppers.",
    "inStock": true
  },
  {
    "id": "dish-apolo-fish",
    "name": "Apolo Fish",
    "category": "seafood",
    "categoryName": "Sea Food Dishes",
    "price": 250,
    "image": "/api/r2-image?key=dishes/dish_1793117182623_apolo_fish.jpg",
    "badge": "Hyderabadi",
    "time": "15 - 18 mins",
    "diet": "Seafood",
    "desc": "Boneless fish tossed in spicy yogurt, curry leaves, ginger, and South Indian spices.",
    "inStock": true
  },
  {
    "id": "dish-teetar-pepper-dry",
    "name": "Teetar Pepper Dry",
    "category": "seafood",
    "categoryName": "Sea Food Dishes",
    "price": 150,
    "image": "/api/r2-image?key=dishes/dish_1793117831330_teetar.jpg",
    "badge": "Specialty",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Quail pieces pan-roasted with fresh crushed black pepper and onions.",
    "inStock": true
  },
  {
    "id": "dish-special-noori-chicken",
    "name": "Special Noori Chicken",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 380,
    "image": "/api/r2-image?key=dishes/dish_1793120770747_noorie_special.jpg",
    "badge": "👑 House Special",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Signature house specialty chicken tossed in secret spicy rich red sauce with garlic crunch.",
    "inStock": true
  },
  {
    "id": "dish-chicken-manchurian-full",
    "name": "Chicken Manchurian (Full)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 260,
    "image": "/api/r2-image?key=dishes/dish_1793120753728_Chicken_Manchurian.jpg",
    "badge": "Popular",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Crispy fried chicken balls tossed in garlic, ginger, and tangy soya Manchurian glaze.",
    "inStock": true
  },
  {
    "id": "dish-chicken-manchurian-half",
    "name": "Chicken Manchurian (Half)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 199,
    "image": "/api/r2-image?key=dishes/dish_1793120727679_Chicken_Manchurian.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Half portion of classic Indo-Chinese Chicken Manchurian.",
    "inStock": true
  },
  {
    "id": "dish-chilli-chicken-full",
    "name": "Chilli Chicken (Full)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 260,
    "image": "/api/r2-image?key=dishes/dish_1793120587629_Chilli_Chicken.jpg",
    "badge": "🔥 Spicy",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Deep-fried chicken chunks stir-fried with capsicum, onions, and hot green chillies.",
    "inStock": true
  },
  {
    "id": "dish-chilli-chicken-half",
    "name": "Chilli Chicken (Half)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 199,
    "image": "/api/r2-image?key=dishes/dish_1793120568268_Chilli_Chicken.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Half portion of spicy wok-tossed Chilli Chicken.",
    "inStock": true
  },
  {
    "id": "dish-chicken-65-full",
    "name": "Chicken 65 (Full)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 260,
    "image": "/api/r2-image?key=dishes/dish_1793120470839_chicken_65.jpg",
    "badge": "⭐ All-Time Fav",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Crispy chicken morsels tempered with fiery curry leaves, slit chillies, and garlic.",
    "inStock": true
  },
  {
    "id": "dish-chicken-65-half",
    "name": "Chicken 65 (Half)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 199,
    "image": "/api/r2-image?key=dishes/dish_1793120433624_chicken_65.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Half portion of crunchy Chicken 65.",
    "inStock": true
  },
  {
    "id": "dish-chicken-lollipop-full",
    "name": "Chicken Lollipop (Full)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 260,
    "image": "/api/r2-image?key=dishes/dish_1793120390993_chicken_lollipop.jpg",
    "badge": "Crispy",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Frenched chicken winglets deep-fried with crunchy batter, served with spicy Schezwan dip.",
    "inStock": true
  },
  {
    "id": "dish-chicken-lollipop-half",
    "name": "Chicken Lollipop (Half)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 199,
    "image": "/api/r2-image?key=dishes/dish_1793120376850_chicken_lollipop.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate crispy chicken wing lollipops.",
    "inStock": true
  },
  {
    "id": "dish-pepper-chicken-full",
    "name": "Pepper Chicken (Full)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 260,
    "image": "/api/r2-image?key=dishes/dish_1793120346789_peeper_chicken.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Chicken sautéed in fresh crushed black pepper, onions, and aromatic herbs.",
    "inStock": true
  },
  {
    "id": "dish-pepper-chicken-half",
    "name": "Pepper Chicken (Half)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 199,
    "image": "/api/r2-image?key=dishes/dish_1793120230060_peeper_chicken.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Half portion of peppery chicken dry.",
    "inStock": true
  },
  {
    "id": "dish-schezwan-chicken-full",
    "name": "Schezwan Chicken (Full)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 260,
    "image": "/api/r2-image?key=dishes/dish_1793120209162_shezwan_chicken.jpg",
    "badge": "Hot",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Wok-fried chicken in spicy, pungent Schezwan sauce with celery and red peppers.",
    "inStock": true
  },
  {
    "id": "dish-schezwan-chicken-half",
    "name": "Schezwan Chicken (Half)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 199,
    "image": "/api/r2-image?key=dishes/dish_1793120186691_shezwan_chicken.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Half portion of hot Schezwan chicken.",
    "inStock": true
  },
  {
    "id": "dish-lemon-chicken-full",
    "name": "Lemon Chicken (Full)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 260,
    "image": "/api/r2-image?key=dishes/dish_1793120136831_Lemon_Chicken.jpg",
    "badge": "Tangy",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Crispy chicken glazed in a zesty, sweet and sour lemon sauce.",
    "inStock": true
  },
  {
    "id": "dish-lemon-chicken-half",
    "name": "Lemon Chicken (Half)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 199,
    "image": "/api/r2-image?key=dishes/dish_1793120109583_Lemon_Chicken.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Half plate tangy lemon chicken.",
    "inStock": true
  },
  {
    "id": "dish-chicken-555-full",
    "name": "Chicken 555 (Full)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 260,
    "image": "/api/r2-image?key=dishes/dish_1793120061852_Chicken_555.jpg",
    "badge": "Specialty",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Crispy chicken strips coated with spicy Andhra masala, garlic, and mint.",
    "inStock": true
  },
  {
    "id": "dish-chicken-555-half",
    "name": "Chicken 555 (Half)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 199,
    "image": "/api/r2-image?key=dishes/dish_1793120027520_Chicken_555.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Half plate spicy Chicken 555.",
    "inStock": true
  },
  {
    "id": "dish-chicken-pepper-dry-full",
    "name": "Chicken Pepper Dry (Full)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 260,
    "image": "/api/r2-image?key=dishes/dish_1793119989117_Pepper_Chicken_dry.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Dry roasted chicken tossed in roasted pepper and onion tempering.",
    "inStock": true
  },
  {
    "id": "dish-chicken-pepper-dry-half",
    "name": "Chicken Pepper Dry (Half)",
    "category": "chinese-dry",
    "categoryName": "Chinese Dry",
    "price": 199,
    "image": "/api/r2-image?key=dishes/dish_1793119949212_Pepper_Chicken_dry.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Half portion of chicken pepper dry.",
    "inStock": true
  },
  {
    "id": "dish-chicken-kebab-full",
    "name": "Chicken Kebab (Full)",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 220,
    "image": "/api/r2-image?key=dishes/dish_1793184526832_chicken_kabab_full_half.jpg",
    "badge": "⭐ Crowd Favorite",
    "time": "10 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Crispy, juicy red fried chicken kebab seasoned with traditional spices.",
    "inStock": true
  },
  {
    "id": "dish-chicken-kebab-half",
    "name": "Chicken Kebab (Half)",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 145,
    "image": "/api/r2-image?key=dishes/dish_1793184510226_chicken_kabab_full_half.jpg",
    "badge": "",
    "time": "8 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Half plate crisp fried chicken kebab.",
    "inStock": true
  },
  {
    "id": "dish-green-kebab-full",
    "name": "Green Kebab (Full)",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 220,
    "image": "/api/r2-image?key=dishes/dish_1793186133714_green_kabab.jpg",
    "badge": "Herb Spiced",
    "time": "10 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Golden fried chicken kebab coated in mint, coriander, and green chilli marinade.",
    "inStock": true
  },
  {
    "id": "dish-green-kebab-half",
    "name": "Green Kebab (Half)",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 145,
    "image": "/api/r2-image?key=dishes/dish_1793184445262_green_kabab.jpg",
    "badge": "",
    "time": "8 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Half plate crispy green herb chicken kebab.",
    "inStock": true
  },
  {
    "id": "dish-yellow-kebab-full",
    "name": "Yellow Kebab (Full)",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 220,
    "image": "/api/r2-image?key=dishes/dish_1793184407880_yellow_kabab.jpg",
    "badge": "Mild",
    "time": "10 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Tender fried chicken kebab marinated with turmeric, ginger, and garlic.",
    "inStock": true
  },
  {
    "id": "dish-yellow-kebab-half",
    "name": "Yellow Kebab (Half)",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 145,
    "image": "/api/r2-image?key=dishes/dish_1793184394076_yellow_kabab.jpg",
    "badge": "",
    "time": "8 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Half plate crispy yellow spiced chicken kebab.",
    "inStock": true
  },
  {
    "id": "dish-fish-kebab",
    "name": "Fish Kebab",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 240,
    "image": "/api/r2-image?key=dishes/dish_1793184380481_fish_kabab.jpg",
    "badge": "Seafood",
    "time": "12 - 15 mins",
    "diet": "Seafood",
    "desc": "Fresh fish cutlets seasoned with spices and deep-fried to golden perfection.",
    "inStock": true
  },
  {
    "id": "dish-drumstick-chicken-3pcs",
    "name": "Drumstick Chicken (3 Pieces)",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 130,
    "image": "/api/r2-image?key=dishes/dish_1793184353130_drumsticks.jpg",
    "badge": "Value 3-Pack",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "3 juicy, tender fried chicken drumsticks seasoned in authentic spices.",
    "inStock": true
  },
  {
    "id": "dish-chicken-stick-green",
    "name": "Chicken Stick Green",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 85,
    "image": "/api/r2-image?key=dishes/dish_1793184257544_chicken_stick_green.jpg",
    "badge": "Skewered",
    "time": "8 - 10 mins",
    "diet": "Non-Veg",
    "desc": "Skewered boneless chicken chunks marinated in mint-coriander paste.",
    "inStock": true
  },
  {
    "id": "dish-chicken-stick-red",
    "name": "Chicken Stick Red",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 85,
    "image": "/api/r2-image?key=dishes/dish_1793184237163_chicken_stick_red.jpg",
    "badge": "Skewered",
    "time": "8 - 10 mins",
    "diet": "Non-Veg",
    "desc": "Spicy red masala boneless chicken skewer fried crisp.",
    "inStock": true
  },
  {
    "id": "dish-chicken-stick-yellow",
    "name": "Chicken Stick Yellow",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 85,
    "image": "/api/r2-image?key=dishes/dish_1793184199934_chicken_stick_yellow.jpg",
    "badge": "Skewered",
    "time": "8 - 10 mins",
    "diet": "Non-Veg",
    "desc": "Mild yellow-spiced boneless chicken skewer.",
    "inStock": true
  },
  {
    "id": "dish-chicken-chinese-stick",
    "name": "Chicken Chinese Stick",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 99,
    "image": "/api/r2-image?key=dishes/dish_1793184183331_chinese_stick.jpg",
    "badge": "Indo-Chinese",
    "time": "8 - 10 mins",
    "diet": "Non-Veg",
    "desc": "Soya-garlic glazed chicken cubes on skewers.",
    "inStock": true
  },
  {
    "id": "dish-chicken-leg-piece",
    "name": "Chicken Leg Piece",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 115,
    "image": "/api/r2-image?key=dishes/dish_1793184152739_leg_piece.jpg",
    "badge": "Single",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Single jumbo chicken leg piece marinated and deep-fried crisp.",
    "inStock": true
  },
  {
    "id": "dish-chicken-wings",
    "name": "Chicken Wings",
    "category": "kabab-spl",
    "categoryName": "Kebab Specials",
    "price": 85,
    "image": "/api/r2-image?key=dishes/dish_1793184110246_wings.jpg",
    "badge": "Crispy",
    "time": "8 - 10 mins",
    "diet": "Non-Veg",
    "desc": "Golden fried seasoned chicken wings with crunchy skin.",
    "inStock": true
  },
  {
    "id": "dish-butter-chicken-full",
    "name": "Butter Chicken (Full)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 259,
    "image": "/api/r2-image?key=dishes/dish_1793215613656_Butter_chicken.jpg",
    "badge": "⭐ All-Time Best",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Tandoori chicken pieces in a silky, creamy tomato and butter makhani gravy.",
    "inStock": true
  },
  {
    "id": "dish-butter-chicken-half",
    "name": "Butter Chicken (Half)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 179,
    "image": "/api/r2-image?key=dishes/dish_1793215598367_Butter_chicken.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half portion of rich Butter Chicken.",
    "inStock": true
  },
  {
    "id": "dish-methi-chicken-full",
    "name": "Methi Chicken (Full)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 259,
    "image": "/api/r2-image?key=dishes/dish_1793215583612_Methi_Chicken.jpg",
    "badge": "Aromatic",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Chicken simmered in fragrant fenugreek leaves and spiced onion gravy.",
    "inStock": true
  },
  {
    "id": "dish-methi-chicken-half",
    "name": "Methi Chicken (Half)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 179,
    "image": "/api/r2-image?key=dishes/dish_1793215504159_Methi_Chicken.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate fragrant methi chicken curry.",
    "inStock": true
  },
  {
    "id": "dish-chicken-masala-full",
    "name": "Chicken Masala (Full)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 259,
    "image": "/api/r2-image?key=dishes/dish_1793215448475_chicken_masala.jpg",
    "badge": "Dhaba Style",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Homestyle rich chicken curry cooked with roasted whole spices and onions.",
    "inStock": true
  },
  {
    "id": "dish-chicken-masala-half",
    "name": "Chicken Masala (Half)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 179,
    "image": "/api/r2-image?key=dishes/dish_1793215426420_chicken_masala.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate Dhaba style chicken masala.",
    "inStock": true
  },
  {
    "id": "dish-kadai-chicken-full",
    "name": "Kadai Chicken (Full)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 259,
    "image": "/api/r2-image?key=dishes/dish_1793215407390_Kadhai_Chicken.jpg",
    "badge": "Spicy",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Chicken cooked in an iron wok with freshly ground coriander seeds and bell peppers.",
    "inStock": true
  },
  {
    "id": "dish-kadai-chicken-half",
    "name": "Kadai Chicken (Half)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 179,
    "image": "/api/r2-image?key=dishes/dish_1793215373155_Kadhai_Chicken.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate Kadai Chicken with bell peppers.",
    "inStock": true
  },
  {
    "id": "dish-chicken-hyderabadi-full",
    "name": "Chicken Hyderabadi (Full)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 259,
    "image": "/api/r2-image?key=dishes/dish_1793215354027_chicken_hyderabadi.jpg",
    "badge": "Royal",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Nizami special chicken curry cooked with fried onions, coconut, and yogurt.",
    "inStock": true
  },
  {
    "id": "dish-chicken-hyderabadi-half",
    "name": "Chicken Hyderabadi (Half)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 179,
    "image": "/api/r2-image?key=dishes/dish_1793215307052_chicken_hyderabadi.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate Hyderabadi chicken gravy.",
    "inStock": true
  },
  {
    "id": "dish-chicken-kolhapuri-full",
    "name": "Chicken Kolhapuri (Full)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 259,
    "image": "/api/r2-image?key=dishes/dish_1793215637215_Chicken_Kolhapuri.jpg",
    "badge": "Extra Hot",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Fiery Maharashtrian chicken curry with dry coconut, sesame, and red chillies.",
    "inStock": true
  },
  {
    "id": "dish-chicken-kolhapuri-half",
    "name": "Chicken Kolhapuri (Half)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 179,
    "image": "/api/r2-image?key=dishes/dish_1793215282210_Chicken_Kolhapuri.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate spicy Kolhapuri chicken curry.",
    "inStock": true
  },
  {
    "id": "dish-chicken-kali-mirchi-full",
    "name": "Chicken Kali Mirchi (Full)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 259,
    "image": "/api/r2-image?key=dishes/dish_1793215265268_Chicken_Kali_Mirch.jpg",
    "badge": "Peppery",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Chicken in a rich cashew gravy loaded with freshly crushed black peppercorns.",
    "inStock": true
  },
  {
    "id": "dish-chicken-kali-mirchi-half",
    "name": "Chicken Kali Mirchi (Half)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 179,
    "image": "/api/r2-image?key=dishes/dish_1793215251441_Chicken_Kali_Mirch.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate black pepper chicken gravy.",
    "inStock": true
  },
  {
    "id": "dish-chicken-mowgli-full",
    "name": "Chicken Mowgli (Full)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 259,
    "image": "/api/r2-image?key=dishes/dish_1793215209910_chicken_mowgli.jpg",
    "badge": "Specialty",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Chef's signature spicy rustic chicken curry with bold rustic flavors.",
    "inStock": true
  },
  {
    "id": "dish-chicken-mowgli-half",
    "name": "Chicken Mowgli (Half)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 179,
    "image": "/api/r2-image?key=dishes/dish_1793215146160_chicken_mowgli.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate Chicken Mowgli.",
    "inStock": true
  },
  {
    "id": "dish-chicken-kurma-full",
    "name": "Chicken Kurma (Full)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 259,
    "image": "/api/r2-image?key=dishes/dish_1793215120336_chicken_kurma.jpg",
    "badge": "Mild",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Traditional South Indian kurma prepared with coconut paste and poppy seeds.",
    "inStock": true
  },
  {
    "id": "dish-chicken-kurma-half",
    "name": "Chicken Kurma (Half)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 179,
    "image": "/api/r2-image?key=dishes/dish_1793215108033_chicken_kurma.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate coconut chicken kurma.",
    "inStock": true
  },
  {
    "id": "dish-chicken-kassa-full",
    "name": "Chicken Kassa (Full)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 259,
    "image": "/api/r2-image?key=dishes/dish_1793215072809_chicken_kassa.jpg",
    "badge": "Semi-Dry",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Slow-roasted chicken in a rich, thick, deeply caramelized onion and ginger-garlic reduction.",
    "inStock": true
  },
  {
    "id": "dish-chicken-kassa-half",
    "name": "Chicken Kassa (Half)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 179,
    "image": "/api/r2-image?key=dishes/dish_1793215054109_chicken_kassa.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate thick roasted chicken kassa.",
    "inStock": true
  },
  {
    "id": "dish-chicken-hyderabadi-gravy-full",
    "name": "Chicken Hyderabadi Gravy (Full)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 259,
    "image": "/api/r2-image?key=dishes/dish_1793215032666_Hyderabadi_Chicken_Gravy.jpg",
    "badge": "Spicy",
    "time": "15 - 18 mins",
    "diet": "Non-Veg",
    "desc": "Rich green chili and mint Hyderabadi style spicy chicken curry.",
    "inStock": true
  },
  {
    "id": "dish-chicken-hyderabadi-gravy-half",
    "name": "Chicken Hyderabadi Gravy (Half)",
    "category": "chicken-gravy",
    "categoryName": "Chicken Gravies",
    "price": 179,
    "image": "/api/r2-image?key=dishes/dish_1793215012961_Hyderabadi_Chicken_Gravy.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Half plate Hyderabadi style chicken gravy.",
    "inStock": true
  },
  {
    "id": "dish-ceylon-parota",
    "name": "Ceylon Parota",
    "category": "roti-items",
    "categoryName": "Roti & Breads",
    "price": 40,
    "image": "/api/r2-image?key=dishes/dish_1793190591171_ceylon_parota.jpg",
    "badge": "Layered",
    "time": "5 - 8 mins",
    "diet": "Veg",
    "desc": "Crispy, flaky square layered parota rolled and pan-fried.",
    "inStock": true
  },
  {
    "id": "dish-kerala-parota",
    "name": "Kerala Parota",
    "category": "roti-items",
    "categoryName": "Roti & Breads",
    "price": 40,
    "image": "/api/r2-image?key=dishes/dish_1793190577111_kerala_parota.jpg",
    "badge": "⭐ Malabar",
    "time": "5 - 8 mins",
    "diet": "Veg",
    "desc": "Traditional Malabar layered flaky flatbread, soft inside and crisp outside.",
    "inStock": true
  },
  {
    "id": "dish-roomali-roti",
    "name": "Roomali Roti",
    "category": "roti-items",
    "categoryName": "Roti & Breads",
    "price": 40,
    "image": "/api/r2-image?key=dishes/dish_1793190609581_roomali_roti.jpg",
    "badge": "Handkerchief Soft",
    "time": "5 - 8 mins",
    "diet": "Veg",
    "desc": "Ultra thin, soft flatbread stretched and cooked over an inverted wok.",
    "inStock": true
  },
  {
    "id": "dish-tandoori-roti",
    "name": "Tandoori Roti",
    "category": "roti-items",
    "categoryName": "Roti & Breads",
    "price": 45,
    "image": "/api/r2-image?key=dishes/dish_1793190436173_Tandoori_Roti.jpg",
    "badge": "Whole Wheat",
    "time": "5 - 8 mins",
    "diet": "Veg",
    "desc": "Whole wheat bread baked crisp on clay tandoor walls.",
    "inStock": true
  },
  {
    "id": "dish-tandoori-butter-roti",
    "name": "Tandoori Butter Roti",
    "category": "roti-items",
    "categoryName": "Roti & Breads",
    "price": 54,
    "image": "/api/r2-image?key=dishes/dish_1793190558346_tandoori_butter_roti.jpg",
    "badge": "Buttery",
    "time": "5 - 8 mins",
    "diet": "Veg",
    "desc": "Hot tandoori wheat roti brushed generously with melted butter.",
    "inStock": true
  },
  {
    "id": "dish-butter-kulcha",
    "name": "Butter Kulcha",
    "category": "roti-items",
    "categoryName": "Roti & Breads",
    "price": 55,
    "image": "/api/r2-image?key=dishes/dish_1793190527349_butter_kulcha.jpg",
    "badge": "Soft",
    "time": "5 - 8 mins",
    "diet": "Veg",
    "desc": "Soft leavened flatbread topped with black sesame and melted butter.",
    "inStock": true
  },
  {
    "id": "dish-kulcha",
    "name": "Kulcha",
    "category": "roti-items",
    "categoryName": "Roti & Breads",
    "price": 50,
    "image": "/api/r2-image?key=dishes/dish_1793190510866_kulcha.jpg",
    "badge": "",
    "time": "5 - 8 mins",
    "diet": "Veg",
    "desc": "Classic oven-baked leavened bread.",
    "inStock": true
  },
  {
    "id": "dish-butter-naan",
    "name": "Butter Naan",
    "category": "roti-items",
    "categoryName": "Roti & Breads",
    "price": 50,
    "image": "/api/r2-image?key=dishes/dish_1793190490224_butter_naan.jpg",
    "badge": "⭐ Favorite",
    "time": "5 - 8 mins",
    "diet": "Veg",
    "desc": "Pillow-soft tandoori naan glazed with rich melted dairy butter.",
    "inStock": true
  },
  {
    "id": "dish-naan",
    "name": "Naan",
    "category": "roti-items",
    "categoryName": "Roti & Breads",
    "price": 45,
    "image": "/api/r2-image?key=dishes/dish_1793190474551_naan.jpg",
    "badge": "Plain",
    "time": "5 - 8 mins",
    "diet": "Veg",
    "desc": "Traditional clay-oven baked plain naan.",
    "inStock": true
  },
  {
    "id": "dish-garlic-naan",
    "name": "Garlic Naan",
    "category": "roti-items",
    "categoryName": "Roti & Breads",
    "price": 50,
    "image": "/api/r2-image?key=dishes/dish_1793190455178_garlic_naan.jpg",
    "badge": "Garlic Butter",
    "time": "5 - 8 mins",
    "diet": "Veg",
    "desc": "Tandoori naan infused with minced garlic and coriander, topped with butter.",
    "inStock": true
  },
  {
    "id": "dish-shawarma-special-roll",
    "name": "Shawarma Special Roll (Starts 5 PM)",
    "category": "shawarma-rolls",
    "categoryName": "Shawarma & Rolls",
    "price": 150,
    "image": "/api/r2-image?key=dishes/dish_1793189663665_shrma_special_roll.jpg",
    "badge": "🔥 Loaded (Starts 5 PM)",
    "time": "8 - 10 mins",
    "diet": "Non-Veg",
    "desc": "Loaded with extra shredded rotisserie chicken, garlic toum, pickles, and french fries.",
    "inStock": true,
      "availableDays": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
      "timeRestricted": true,
      "availableFrom": "17:00",
      "availableTo": "23:30"
  },
  {
    "id": "dish-shawarma-roll",
    "name": "Shawarma Roll (Starts 5 PM)",
    "category": "shawarma-rolls",
    "categoryName": "Shawarma & Rolls",
    "price": 130,
    "image": "/api/r2-image?key=dishes/dish_1793189635449_Roll_Shawarma.jpg",
    "badge": "⭐ Classic (Starts 5 PM)",
    "time": "8 - 10 mins",
    "diet": "Non-Veg",
    "desc": "Juicy Arabian chicken shawarma wrapped in warm rumali with creamy garlic sauce.",
    "inStock": true,
      "availableDays": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
      "timeRestricted": true,
      "availableFrom": "17:00",
      "availableTo": "23:30"
  },
  {
    "id": "dish-shawarma-plate",
    "name": "Shawarma Plate (Starts 5 PM)",
    "category": "shawarma-rolls",
    "categoryName": "Shawarma & Rolls",
    "price": 199,
    "image": "/api/r2-image?key=dishes/dish_1793189595021_pate_shrma.jpg",
    "badge": "Platter (Starts 5 PM)",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Generous mound of rotisserie chicken shavings served with rumali roti, fries, salad, and garlic sauce.",
    "inStock": true,
      "availableDays": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
      "timeRestricted": true,
      "availableFrom": "17:00",
      "availableTo": "23:30"
  },
  {
    "id": "dish-jumbo-shawarma",
    "name": "Jumbo Shawarma (Starts 5 PM)",
    "category": "shawarma-rolls",
    "categoryName": "Shawarma & Rolls",
    "price": 199,
    "image": "/api/r2-image?key=dishes/dish_1793189539245_jumbo_shrma.jpg",
    "badge": "XL Size (Starts 5 PM)",
    "time": "10 - 12 mins",
    "diet": "Non-Veg",
    "desc": "Extra large double-wrapped chicken shawarma with cheese and special dressing.",
    "inStock": true
  },
  {
    "id": "dish-veg-noodles",
    "name": "Veg Noodles",
    "category": "shawarma-rolls",
    "categoryName": "Shawarma & Rolls",
    "price": 155,
    "image": "/api/r2-image?key=dishes/dish_1793189362259_veg_noodles.jpg",
    "badge": "Wok Tossed",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Hakka noodles wok-tossed with shredded cabbage, carrots, bell peppers, and soy.",
    "inStock": true
  },
  {
    "id": "dish-chicken-noodles",
    "name": "Chicken Noodles",
    "category": "shawarma-rolls",
    "categoryName": "Shawarma & Rolls",
    "price": 195,
    "image": "/api/r2-image?key=dishes/dish_1793189344149_chicken_noodles.jpg",
    "badge": "Popular",
    "time": "12 - 15 mins",
    "diet": "Non-Veg",
    "desc": "Stir-fried noodles loaded with shredded tender chicken and vegetables.",
    "inStock": true
  },
  {
    "id": "dish-egg-noodles",
    "name": "Egg Noodles",
    "category": "shawarma-rolls",
    "categoryName": "Shawarma & Rolls",
    "price": 175,
    "image": "/api/r2-image?key=dishes/dish_1793185875923_Egg_Noodles.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Egg",
    "desc": "Wok-fried noodles with scrambled egg ribbons and fresh green onions.",
    "inStock": true
  },
  {
    "id": "dish-chicken-samosa",
    "name": "Chicken Samosa",
    "category": "shawarma-rolls",
    "categoryName": "Shawarma & Rolls",
    "price": 30,
    "image": "/api/r2-image?key=dishes/dish_1793185732452_chicken_samosa.jpg",
    "badge": "Snack",
    "time": "5 mins",
    "diet": "Non-Veg",
    "desc": "Crispy triangular pastry stuffed with spicy minced chicken filling.",
    "inStock": true
  },
  {
    "id": "dish-veg-samosa",
    "name": "Veg Samosa",
    "category": "shawarma-rolls",
    "categoryName": "Shawarma & Rolls",
    "price": 30,
    "image": "/api/r2-image?key=dishes/dish_1793185593625_veg_samosa.jpg",
    "badge": "Snack",
    "time": "5 mins",
    "diet": "Veg",
    "desc": "Golden crust samosa filled with spiced potato and green peas mash.",
    "inStock": true
  },
  {
    "id": "dish-paneer-butter-masala",
    "name": "Paneer Butter Masala",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197802594_paneer_butter_masala.jpg",
    "badge": "⭐ Veg Best",
    "time": "12 - 15 mins",
    "diet": "Veg",
    "desc": "Soft cottage cheese cubes in a creamy, velvety tomato and butter makhani gravy.",
    "inStock": true
  },
  {
    "id": "dish-palak-paneer",
    "name": "Palak Paneer",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "https://images.unsplash.com/photo-1613292443284-8d10ef9383fe?w=500&auto=format&fit=crop&q=80",
    "badge": "Healthy",
    "time": "12 - 15 mins",
    "diet": "Veg",
    "desc": "Fresh cottage cheese simmered in a spiced spinach puree with garlic and ginger.",
    "inStock": true
  },
  {
    "id": "dish-paneer-65",
    "name": "Paneer 65",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197752881_paneer_65.jpg",
    "badge": "Crispy",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Crispy batter-fried paneer cubes tossed with curry leaves, curd, and red chillies.",
    "inStock": true
  },
  {
    "id": "dish-paneer-pepper-dry",
    "name": "Paneer Pepper Dry",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197735616_paneer_pepper_dry.jpg",
    "badge": "Peppery",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Cottage cheese pieces sautéed with crushed black pepper, onions, and curry leaves.",
    "inStock": true
  },
  {
    "id": "dish-chilli-paneer",
    "name": "Chilli Paneer",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197627984_chilli_paneer.jpg",
    "badge": "Indo-Chinese",
    "time": "12 - 15 mins",
    "diet": "Veg",
    "desc": "Wok-fried paneer cubes in spicy dark soy sauce with crunchy green peppers.",
    "inStock": true
  },
  {
    "id": "dish-kaddi-paneer",
    "name": "Kadai Paneer",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197598333_kadainpaneer.jpg",
    "badge": "Wok Special",
    "time": "12 - 15 mins",
    "diet": "Veg",
    "desc": "Paneer cubes cooked with freshly pounded kadai coriander spices, capsicum, and tomato.",
    "inStock": true
  },
  {
    "id": "dish-paneer-manchurian",
    "name": "Paneer Manchurian",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197477181_Paneer_Manchurian.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Crispy paneer tossed in ginger, garlic, spring onion, and tangy soya Manchurian glaze.",
    "inStock": true
  },
  {
    "id": "dish-mushroom-masala",
    "name": "Mushroom Masala",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197457431_mashroom_masala.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Veg",
    "desc": "Fresh button mushrooms simmered in a spiced onion, tomato, and cashew gravy.",
    "inStock": true
  },
  {
    "id": "dish-mushroom-manchurian",
    "name": "Mushroom Manchurian",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197430417_Mushroom_manchurian.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Crispy batter-fried button mushrooms glazed with savoury Manchurian sauce.",
    "inStock": true
  },
  {
    "id": "dish-mushroom-pepper-dry",
    "name": "Mushroom Pepper Dry",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197344834_mashroom_pepper_dry.jpg",
    "badge": "Dry",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Sliced mushrooms tossed in spicy crushed black pepper and caramelised onions.",
    "inStock": true
  },
  {
    "id": "dish-mushroom-chilli",
    "name": "Mushroom Chilli",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197321784_mashroom_chilli.jpg",
    "badge": "Spicy",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Wok-tossed mushrooms with green chillies, garlic, and capsicum.",
    "inStock": true
  },
  {
    "id": "dish-green-piece-masala",
    "name": "Green Peas Masala",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197301888_green_peas_masala.jpg",
    "badge": "",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Sweet green peas cooked in a rich, velvety spiced tomato and onion gravy.",
    "inStock": true
  },
  {
    "id": "dish-alu-goobi-masala",
    "name": "Alu Gobi Masala",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197284761_aloo_gobi_masala.jpg",
    "badge": "Dhaba Classic",
    "time": "12 - 15 mins",
    "diet": "Veg",
    "desc": "Tender potatoes and fresh cauliflower florets sauteed with cumin, ginger, and turmeric.",
    "inStock": true
  },
  {
    "id": "dish-baby-corn-masala",
    "name": "Baby Corn Masala",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197263364_baby_corn_masala.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Veg",
    "desc": "Crispy baby corn chunks simmered in aromatic North Indian spiced curry.",
    "inStock": true
  },
  {
    "id": "dish-veg-khurma",
    "name": "Veg Kurma",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "/api/r2-image?key=dishes/dish_1793197234738_veg_kurma.jpg",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Veg",
    "desc": "Assorted vegetables simmered in rich coconut, poppy seeds, and cashew gravy.",
    "inStock": true
  },
  {
    "id": "dish-kadai-veg",
    "name": "Kadai Veg",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 190,
    "image": "https://images.unsplash.com/photo-1631452180519-c014fe946bc7?w=500&auto=format&fit=crop&q=80",
    "badge": "",
    "time": "12 - 15 mins",
    "diet": "Veg",
    "desc": "Mixed garden vegetables cooked in spicy kadai gravy with bell peppers.",
    "inStock": true
  },
  {
    "id": "dish-dal-fry",
    "name": "Dal Fry",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 140,
    "image": "/api/r2-image?key=dishes/dish_1793197097799_dal_fry.jpg",
    "badge": "Comfort Food",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Yellow toor dal tempered with cumin, garlic, green chillies, and tomatoes in desi ghee.",
    "inStock": true
  },
  {
    "id": "dish-dal-tadaka",
    "name": "Dal Tadka",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 140,
    "image": "/api/r2-image?key=dishes/dish_1793197035999_Dal_tadka.jpg",
    "badge": "⭐ Ghee Tadka",
    "time": "10 - 12 mins",
    "diet": "Veg",
    "desc": "Golden lentils topped with aromatic sizzling ghee tadka of mustard seeds and dried red chillies.",
    "inStock": true
  },
  {
    "id": "dish-tomato-fry",
    "name": "Tomato Fry",
    "category": "veg-gravy",
    "categoryName": "Veg Gravy & Dal",
    "price": 120,
    "image": "/api/r2-image?key=dishes/dish_1793197019784_tomato_tadka.jpg",
    "badge": "Tangy",
    "time": "8 - 10 mins",
    "diet": "Veg",
    "desc": "Fresh country tomatoes cooked with mustard seeds, curry leaves, onions, and spices.",
    "inStock": true
  }
];

// Available food images for quick selection in Admin
export const PRESET_FOOD_IMAGES = [
  {
    "name": "Hyderabadi Dum Biryani",
    "path": "https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Royal Mutton Biryani",
    "path": "https://images.unsplash.com/photo-1633945274405-b6c8069047b0?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Arabian Mandi Platter",
    "path": "https://images.unsplash.com/photo-1544025162-d76694265947?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Tandoori Mandi Feast",
    "path": "https://images.unsplash.com/photo-1555939594-58d7cb561ad1?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Al-Faham Charcoal Mandi",
    "path": "https://images.unsplash.com/photo-1598515214211-89d3c73ae83b?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Tandoori Chicken Clay Oven",
    "path": "https://images.unsplash.com/photo-1599488615731-7e5c2823ff28?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Chicken Tikka Skewers",
    "path": "https://images.unsplash.com/photo-1626777552726-4a6b54c97e46?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Creamy Malai Tikka",
    "path": "https://images.unsplash.com/photo-1541544741938-0af808871cc0?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Spicy Chicken 65",
    "path": "https://images.unsplash.com/photo-1625938145744-e380515399b7?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Chilli Chicken Dry",
    "path": "https://images.unsplash.com/photo-1525755662778-989d0524087e?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Crispy Chicken Lollipop",
    "path": "https://images.unsplash.com/photo-1608039829572-78524f79c4c7?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Savera Butter Chicken Gravy",
    "path": "https://images.unsplash.com/photo-1603894584373-5ac82b2ae398?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Kadai Chicken Masala",
    "path": "https://images.unsplash.com/photo-1588166524941-3bf61a9c41db?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Butter Naan Tandoori",
    "path": "https://images.unsplash.com/photo-1626074353765-517a681e40be?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Malabar Flaky Parota",
    "path": "https://images.unsplash.com/photo-1601050690597-df0568f70950?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Hot & Sour Soup",
    "path": "https://images.unsplash.com/photo-1582878826629-29b7ad1cdc43?w=500&auto=format&fit=crop&q=80"
  },
  {
    "name": "Sweet Corn Soup Bowl",
    "path": "https://images.unsplash.com/photo-1547592166-23ac45744acd?w=500&auto=format&fit=crop&q=80"
  }
];

/**
 * Sanitizes dish image URLs to ensure they never expire.
 * Converts any legacy Cloudflare R2 presigned URLs to permanent proxy endpoints.
 */
export function sanitizeDishImageUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';

  // Already a permanent proxy URL
  if (trimmed.startsWith('/api/r2-image?key=')) {
    return trimmed;
  }

  // 1. Direct R2 presigned URLs or S3 URLs with dishes/, categories/, or corners/
  if (trimmed.includes('r2.cloudflarestorage.com') || trimmed.includes('X-Amz-Expires') || trimmed.includes('X-Amz-Signature')) {
    const match = trimmed.match(/(?:^|\/)(dishes|categories|corners)\/([^?&#]+)/);
    if (match && match[1] && match[2]) {
      const folder = match[1];
      const keyName = decodeURIComponent(match[2]);
      if (folder === 'dishes') {
        return `/api/r2-image?key=dishes/${keyName}`;
      }
      return `/api/r2-image?key=${encodeURIComponent(`${folder}/${keyName}`)}`;
    }
  }

  // 2. Relative keys (e.g. "dishes/chicken_biryani_xyz.jpg", "corners/corner_123.jpg")
  if (trimmed.startsWith('dishes/')) {
    return `/api/r2-image?key=${trimmed}`;
  }
  if (trimmed.startsWith('corners/') || trimmed.startsWith('categories/')) {
    return `/api/r2-image?key=${encodeURIComponent(trimmed)}`;
  }

  return trimmed;
}

/**
 * Sanitizes category image URLs to ensure they never expire.
 * Converts Cloudflare R2 presigned URLs, relative keys, and raw filenames to permanent proxy endpoints.
 */
export function sanitizeCategoryImageUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';

  // 1. Direct R2 presigned URLs: convert to permanent proxy endpoint
  if (trimmed.includes('r2.cloudflarestorage.com') || trimmed.includes('X-Amz-Expires') || trimmed.includes('X-Amz-Signature')) {
    const match = trimmed.match(/(?:^|\/)(categories|dishes|corners)\/([^?&#]+)/);
    if (match && match[1] && match[2]) {
      return `/api/r2-image?key=${encodeURIComponent(`${match[1]}/${decodeURIComponent(match[2])}`)}`;
    }
  }

  // 2. Relative keys
  if (trimmed.startsWith('categories/') || trimmed.startsWith('dishes/') || trimmed.startsWith('corners/')) {
    return `/api/r2-image?key=${encodeURIComponent(trimmed)}`;
  }

  // 3. User uploaded category image root filename
  if (trimmed.startsWith('category_') || trimmed.startsWith('Gemini_Generated_Image_')) {
    return `/api/r2-image?key=${encodeURIComponent(`categories/${trimmed}`)}`;
  }

  return trimmed;
}

export function sanitizeCornerImageUrl(url, fallback = '/savera-logo.png') {
  if (!url || typeof url !== 'string') return fallback;
  const trimmed = url.trim();
  if (!trimmed) return fallback;
  if (trimmed.includes('r2.cloudflarestorage.com') || trimmed.includes('X-Amz-Expires') || trimmed.includes('X-Amz-Signature')) {
    const match = trimmed.match(/(?:^|\/)(corners|categories|dishes)\/([^?&#]+)/);
    if (match && match[1] && match[2]) {
      return `/api/r2-image?key=${encodeURIComponent(`${match[1]}/${decodeURIComponent(match[2])}`)}`;
    }
  }
  if (trimmed.startsWith('corners/') || trimmed.startsWith('categories/') || trimmed.startsWith('dishes/')) {
    return `/api/r2-image?key=${encodeURIComponent(trimmed)}`;
  }
  if (trimmed.startsWith('corner_') || trimmed.startsWith('main_corner_')) {
    return `/api/r2-image?key=${encodeURIComponent(`corners/${trimmed}`)}`;
  }
  return trimmed;
}

/**
 * Multi-tier customer phone extractor:
 * Reads from order fields, embedded address tags [Phone: ...], customer name, or matched user addresses
 */
export function extractPhoneFromOrder(o, rawAddrs = []) {
  if (!o) return '';
  const candidates = [
    o.customerPhone,
    o.customer_phone,
    o.phone,
    o.userPhone,
    o.addressDetails?.phone,
    o.addressDetails?.customerPhone
  ];
  for (const c of candidates) {
    if (c && typeof c === 'string' && c.replace(/\D/g, '').length >= 10) {
      return c.trim();
    }
    if (typeof c === 'number' && String(c).length >= 10) {
      return String(c);
    }
  }

  // Extract from deliveryAddress if embedded e.g. "[Phone: 9845123456]" or "📞 9845123456"
  const addrStr = o.deliveryAddress || '';
  const phoneMatch = addrStr.match(/\[Phone:\s*([+0-9\s-]+)\]/i) ||
                     addrStr.match(/📞\s*([+0-9\s-]+)/) ||
                     addrStr.match(/(?:Phone|Mobile|Contact):\s*([+0-9\s-]+)/i) ||
                     addrStr.match(/(?:\+?91[\s-]?)?[6-9]\d{9}/);
  if (phoneMatch) {
    const rawMatch = phoneMatch[1] || phoneMatch[0];
    const cleanDigits = rawMatch.replace(/\D/g, '');
    if (cleanDigits.length >= 10) {
      return rawMatch.trim();
    }
  }

  // Extract from customerName if embedded e.g. "Syed Hamza | 9845123456"
  const nameStr = o.customerName || o.customer_name || '';
  const namePhoneMatch = nameStr.match(/(?:\+?91[\s-]?)?[6-9]\d{9}/);
  if (namePhoneMatch) {
    return namePhoneMatch[0].trim();
  }

  // Match with saved user addresses in rawAddrs
  if (Array.isArray(rawAddrs) && rawAddrs.length > 0) {
    const matched = rawAddrs.find(a => 
      (a.phone && o.userId && a.userId === o.userId) ||
      (a.phone && a.userEmail && o.customerEmail && a.userEmail.toLowerCase() === o.customerEmail.toLowerCase()) ||
      (a.phone && a.name && (o.customerName || o.customer_name) && a.name.trim().toLowerCase() === (o.customerName || o.customer_name).trim().toLowerCase()) ||
      (a.phone && a.flatNo && addrStr && addrStr.includes(a.flatNo)) ||
      (a.phone && a.area && addrStr && addrStr.includes(a.area))
    );
    if (matched && matched.phone && String(matched.phone).replace(/\D/g, '').length >= 10) {
      return String(matched.phone).trim();
    }
  }

  return '';
}

/**
 * Strips technical metadata tags like [Phone: ...] from the address string
 * for pristine user and rider display
 */
export function cleanDeliveryAddress(addr) {
  if (!addr || typeof addr !== 'string') return 'Doorstep Delivery';
  return addr
    .replace(/\[Phone:\s*[^\]]+\]/gi, '')
    .replace(/📞\s*[+0-9\s-]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Formats a 24h time string ("14:30") to 12h AM/PM ("2:30 PM")
 */
export function formatTime12h(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return '';
  const parts = timeStr.trim().split(':');
  if (parts.length < 2) return timeStr;
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (isNaN(h) || isNaN(m)) return timeStr;
  const period = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 || 12;
  const minuteStr = String(m).padStart(2, '0');
  return `${hour12}:${minuteStr} ${period}`;
}

/**
 * Returns a Date object shifted to Asia/Kolkata (India Standard Time - UTC+5:30)
 * Guarantees operating hours, dish timers, and cutoffs remain strictly aligned with the restaurant in Ramanagara.
 */
export function getNowInIST(date = new Date()) {
  try {
    const istString = date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
    const istDate = new Date(istString);
    if (!isNaN(istDate.getTime())) return istDate;
  } catch {}
  return date;
}

/**
 * Parses 12-hour or 24-hour time string (e.g. "11:00 AM", "9:00 PM", "23:00") into minutes from midnight.
 */
export function parseTimeToMinutes(str, defaultMins = 660) {
  if (!str) return defaultMins;
  const m = String(str).match(/(\d{1,2}):?(\d{2})?\s*(AM|PM)?/i);
  if (!m) return defaultMins;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2] || '0', 10);
  const mod = (m[3] || '').toUpperCase();
  if (mod === 'PM' && h < 12) h += 12;
  if (mod === 'AM' && h === 12) h = 0;
  return h * 60 + min;
}

/**
 * Evaluates live availability for a dish based on day of the week and serving hours.
 */
export function getDishScheduleStatus(dish, now = new Date()) {
  if (!dish) {
    return { isAvailable: true, status: 'available', message: '', countdownText: '', badgeText: '', availableDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] };
  }

  // Stock status takes priority
  if (dish.inStock === false) {
    return {
      isAvailable: false,
      status: 'out_of_stock',
      message: 'Sold Out',
      countdownText: '',
      badgeText: 'Sold Out',
      availableDays: Array.isArray(dish.availableDays) ? dish.availableDays : ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    };
  }

  // Authoritative India Standard Time (IST) evaluation
  const istNow = getNowInIST(now);

  const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const DAY_LABELS = { sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat' };
  const currentDayCode = DAY_NAMES[istNow.getDay()];

  let availableDays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  if (Array.isArray(dish.availableDays) && dish.availableDays.length > 0) {
    availableDays = dish.availableDays.map(d => String(d).toLowerCase().trim());
  } else if (typeof dish.availableDays === 'string') {
    try {
      const parsed = JSON.parse(dish.availableDays);
      if (Array.isArray(parsed) && parsed.length > 0) {
        availableDays = parsed.map(d => String(d).toLowerCase().trim());
      }
    } catch {}
  }

  const isAvailableToday = availableDays.includes(currentDayCode);
  if (!isAvailableToday) {
    let nextDayName = '';
    for (let i = 1; i <= 7; i++) {
      const nextIdx = (istNow.getDay() + i) % 7;
      const nextCode = DAY_NAMES[nextIdx];
      if (availableDays.includes(nextCode)) {
        if (i === 1) nextDayName = 'Tomorrow';
        else nextDayName = DAY_LABELS[nextCode];
        break;
      }
    }
    const daysLabel = availableDays.map(d => DAY_LABELS[d] || d).join(', ');
    return {
      isAvailable: false,
      status: 'day_inactive',
      message: nextDayName ? `Available ${nextDayName}` : `Available on ${daysLabel}`,
      countdownText: '',
      badgeText: nextDayName ? `Avail ${nextDayName}` : 'Specific Days',
      availableDays
    };
  }

  const isTimeRestricted = Boolean(dish.timeRestricted);
  const fromStr = (dish.availableFrom || '').trim();
  const toStr = (dish.availableTo || '').trim();

  if (isTimeRestricted && fromStr && toStr) {
    const [fromH, fromM] = fromStr.split(':').map(Number);
    const [toH, toM] = toStr.split(':').map(Number);

    const startTime = new Date(istNow);
    startTime.setHours(fromH || 0, fromM || 0, 0, 0);

    const endTime = new Date(istNow);
    endTime.setHours(toH || 0, toM || 0, 0, 0);

    // If serving extends past midnight (e.g. 18:00 to 01:00)
    if (endTime <= startTime) {
      if (istNow.getHours() < toH || (istNow.getHours() === toH && istNow.getMinutes() < toM)) {
        startTime.setDate(startTime.getDate() - 1);
      } else {
        endTime.setDate(endTime.getDate() + 1);
      }
    }

    const currentMillis = istNow.getTime();
    const startMillis = startTime.getTime();
    const endMillis = endTime.getTime();

    if (currentMillis < startMillis) {
      const diffSec = Math.max(0, Math.floor((startMillis - currentMillis) / 1000));
      const hours = Math.floor(diffSec / 3600);
      const mins = Math.floor((diffSec % 3600) / 60);
      const secs = diffSec % 60;

      let countdownFormatted = '';
      if (hours > 0) {
        countdownFormatted = `${hours}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
      } else {
        countdownFormatted = `${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
      }

      const time12 = formatTime12h(fromStr);
      return {
        isAvailable: false,
        status: 'countdown',
        message: `Starts at ${time12}`,
        countdownText: `Starts in ${countdownFormatted}`,
        secondsRemaining: diffSec,
        badgeText: `⏰ ${time12}`,
        availableFrom: fromStr,
        availableTo: toStr,
        availableDays
      };
    }

    if (currentMillis > endMillis) {
      return {
        isAvailable: false,
        status: 'ended_today',
        message: `Serving ended for today (${formatTime12h(fromStr)} - ${formatTime12h(toStr)})`,
        countdownText: '',
        badgeText: 'Closed Today',
        availableFrom: fromStr,
        availableTo: toStr,
        availableDays
      };
    }

    return {
      isAvailable: true,
      status: 'active_window',
      message: `Serving now until ${formatTime12h(toStr)}`,
      countdownText: '',
      badgeText: `Until ${formatTime12h(toStr)}`,
      availableFrom: fromStr,
      availableTo: toStr,
      availableDays
    };
  }

  return {
    isAvailable: true,
    status: 'available',
    message: '',
    countdownText: '',
    badgeText: '',
    availableDays
  };
}

// ========================================================
// DATA ACCESS LAYER (LocalStorage + Live Supabase Sync)
// ========================================================
class QuickBiteDataService {
  constructor() {
    this.CANONICAL_CATEGORY_IMAGES = CANONICAL_CATEGORY_IMAGES;
    this.isSupabaseConnected = false;
    this.realtimeChannel = null;
    this.heartbeatTimer = null;
    this.dishesCache = null;
    this.uploadedImagesCache = null;
    this.ordersCache = null;
    this.ridersCache = null;
    let path = '';
    if (typeof window !== 'undefined' && window.location) {
      path = window.location.pathname.toLowerCase();
    }
    this.portalType = path.includes('admin')
      ? 'admin'
      : (path.includes('delivery')
        ? 'delivery'
        : (path.includes('owner')
          ? 'owner'
          : (path.includes('corner') ? 'corner' : 'customer')));

    // Memory Caches & In-Flight Request Deduplication to prevent excessive Supabase egress
    this._isSyncingCategories = null;
    this._lastCategoriesSyncTime = 0;
    this._isSyncingDishes = null;
    this._lastDishesSyncTime = 0;
    this._isSyncingSettings = null;
    this._lastSettingsSyncTime = 0;
    this._hasSyncedLiveSettings = false;
    this._pendingSettingsResync = false;
    this._isSyncingOrders = null;
    this._isSyncingOrderMode = null;
    this._lastOrdersSyncTime = 0;
    this._hasLoadedFullOrderHistory = false;
    this._hasLoadedUnsettledSettlements = false;
    this._pendingOrdersResync = false;
    this._pendingUnsettledResync = false;
    this._pendingUnsettledBypass = false;
    this._pendingHistoryResync = false;
    this._pendingHistoryResyncPromise = null;
    this._cachedLivePayoutConfig = null;
    this._isSyncingCustomerOrders = null;
    this._lastCustomerOrdersSyncTime = 0;
    this._pendingCustomerOrdersResync = false;
    this._pendingCustomerSyncArgs = null;
    this.codBlocksCache = null;
    this._isSyncingCodBlocks = null;
    this._lastCodBlocksSyncTime = 0;
    this._processedNonces = new Set();
    this._realtimeRetryTimer = null;

    // Persistent cross-tab broadcast channel & cross-device shared realtime channel
    this.syncBroadcastChannel = null;
    this.sharedBroadcastChannel = null;
    this._lastRemoteDutyUpdates = new Map();
    this._dutySyncInFlightByPin = new Map();
    this._riderTestingModeState = { enabled: false, isSelectedRider: true };
    this._ownerTestingModePin = null;
    if (this.portalType === 'owner' && typeof sessionStorage !== 'undefined') {
      try {
        this._ownerTestingModePin = sessionStorage.getItem('quickbite_owner_testing_pin') || null;
      } catch {}
    }
    try {
      if (typeof BroadcastChannel !== 'undefined' && typeof window !== 'undefined') {
        this.syncBroadcastChannel = new BroadcastChannel('quickbite_sync_channel');
        this.syncBroadcastChannel.onmessage = (event) => {
          const data = event.data;
          if (data && data.type) {
            if (data.nonce) {
              if (this._processedNonces.has(data.nonce)) return;
              this._processedNonces.add(data.nonce);
              if (this._processedNonces.size > 500) {
                const it = this._processedNonces.values();
                for (let i = 0; i < 250; i++) {
                  this._processedNonces.delete(it.next().value);
                }
              }
            }
            if (data.type === 'orders') {
              this.ordersCache = null;
            } else if (data.type === 'dishes') {
              this.dishesCache = null;
            } else if (data.type === 'corners') {
              this.cornersCache = null;
              this._lastCornersFetchAt = 0;
            } else if (data.type === 'cod_blocks') {
              this.codBlocksCache = null;
              this._lastCodBlocksSyncTime = 0;
            } else if (data.type === 'rider_duty_updated') {
              const nextSt = data.status === 'offline' ? 'offline' : (data.status === 'online' ? 'online' : null);
              const tId = String(data.riderId || '').trim();
              if (nextSt && tId) {
                this._lastRemoteDutyUpdates.set(tId, { status: nextSt, ts: Date.now() });
                if (Array.isArray(this.ridersCache)) {
                  const mIdx = this.ridersCache.findIndex(r => r && (String(r.id || '').trim() === tId || (r.pin && `rider-${String(r.pin).trim()}` === tId)));
                  if (mIdx >= 0 && this.ridersCache[mIdx].status !== 'inactive') {
                    this.ridersCache[mIdx] = { ...this.ridersCache[mIdx], status: nextSt };
                  } else if (this.portalType !== 'admin') {
                    this.ridersCache = null;
                  }
                }
              } else if (this.portalType !== 'admin') {
                this.ridersCache = null;
              }
            } else if (data.type === 'riders' || data.type === 'rider_session' || data.type === 'cash_settled' || data.type === 'payout_paid' || data.type === 'cash_handover_requested') {
              const hasMaskedCache = Array.isArray(this.ridersCache) && this.ridersCache.some(r => r && r.pin_masked);
              if (this.portalType !== 'admin' || !hasMaskedCache) {
                this.ridersCache = null;
              }
            }
            window.dispatchEvent(new CustomEvent('quickbite_data_changed', { detail: data }));
          }
        };
      }
    } catch {}

    try {
      if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('storage', (e) => {
          if (!e.key || e.key === STORAGE_KEYS.ORDERS) {
            this.ordersCache = null;
          }
          if (!e.key || e.key === 'quickbite_riders') {
            const hasMaskedCache = Array.isArray(this.ridersCache) && this.ridersCache.some(r => r && r.pin_masked);
            if (this.portalType === 'admin' && hasMaskedCache && e.newValue) {
              try {
                const parsed = JSON.parse(e.newValue);
                if (Array.isArray(parsed)) {
                  const byId = new Map();
                  parsed.forEach(item => {
                    if (!item) return;
                    const keyId = String(item.id || (item.pin ? `rider-${String(item.pin).trim()}` : '')).trim();
                    if (keyId) byId.set(keyId, item);
                  });
                  this.ridersCache = this.ridersCache.map(existing => {
                    if (!existing) return existing;
                    const match = byId.get(String(existing.id || '').trim());
                    if (!match) return existing;
                    return {
                      ...existing,
                      status: match.status || existing.status,
                      cashSettledAt: match.cashSettledAt ?? existing.cashSettledAt,
                      payoutPaidAt: match.payoutPaidAt ?? existing.payoutPaidAt,
                      payoutAmountPaid: match.payoutAmountPaid ?? existing.payoutAmountPaid,
                      cashHandoverStatus: match.cashHandoverStatus ?? existing.cashHandoverStatus,
                      cashHandoverAmount: match.cashHandoverAmount ?? existing.cashHandoverAmount
                    };
                  });
                }
              } catch {}
            } else {
              this.ridersCache = null;
            }
          }
          if (!e.key || e.key === STORAGE_KEYS.DISHES) {
            this.dishesCache = null;
          }
          if (!e.key || e.key === STORAGE_KEYS.CORNERS || e.key === 'quickbite_corners_sync') {
            this.cornersCache = null;
            this._lastCornersFetchAt = 0;
          }
          if ((!e.key || e.key === STORAGE_KEYS.SETTINGS) && this.portalType === 'delivery' && this.isStaffAuthorized()) {
            try {
              const nextSettings = e.newValue ? JSON.parse(e.newValue) : null;
              if (nextSettings && typeof nextSettings === 'object') {
                const nextEnabled = Boolean(nextSettings.riderTestingModeEnabled);
                if (!nextEnabled) {
                  this._riderTestingModeState = { enabled: false, isSelectedRider: true };
                } else if (!this._riderTestingModeState?.enabled) {
                  // Fail closed for delivery portal until server get_settings/sync_orders verifies riderTestingModeIsMe
                  this._riderTestingModeState = { enabled: true, isSelectedRider: false };
                  this._pruneBlockedTestingModeOrdersLocal();
                }
              }
            } catch {}
            this.notifyChange('settings', { settings: this.getSettings(), source: 'storage_event' });
            this.syncSettingsFromSupabase(true).catch(() => {});
            this.syncOrdersFromSupabase(true).catch(() => {});
          }
        });

        window.addEventListener('online', () => {
          console.log('[DataService] Network online detected. Triggering offline queue sync...');
          this.syncOfflinePendingOrders();
          if (this.portalType === 'delivery') {
            this.syncPendingRiderDutyStatus().catch(() => {});
            if (this.isRiderOnBreakIdle()) {
              this.teardownRealtime();
              return;
            }
          }
          const isRealtimeHealthy = this.realtimeChannel && this.realtimeChannel.state === 'joined';
          const isBroadcastHealthy = this.sharedBroadcastChannel && this.sharedBroadcastChannel.state === 'joined';
          if (!isRealtimeHealthy || !isBroadcastHealthy) {
            console.log('[DataService] Re-establishing Supabase Realtime channel on network online...');
            this.setupRealtime();
          }
          if (this.portalType === 'admin' || this.portalType === 'delivery' || this.portalType === 'owner') {
            if (this.isStaffAuthorized()) {
              this.syncOrdersFromSupabase(true);
              if (this.portalType === 'delivery') {
                this.syncPendingRiderDutyStatus().catch(() => {});
              }
              if (this.portalType === 'admin' || this.portalType === 'owner') {
                this.syncCodBlocksFromSupabase(true).catch(() => {});
              }
              this.syncRidersFromSupabase(true).catch(() => {});
            }
          } else {
            this.syncCustomerActiveOrders(true);
          }
        });
      }
    } catch {}

    try {
      if (typeof localStorage !== 'undefined' && typeof window !== 'undefined') {
        this.init();
        this.initSupabase();
        this.startLiveHeartbeat();
      }
    } catch (err) {
      console.warn('[DataService] constructor error fallback:', err);
    }
  }

  /**
   * Evaluates if the current portal session is actively unlocked with valid credentials.
   * Prevents leaking live orders and delivery fleet data to unauthorized visitors.
   * @returns {boolean}
   */
  isStaffAuthorized() {
    if (this.portalType === 'admin') return isStaffSessionActive('admin') || isStaffSessionActive('owner');
    if (this.portalType === 'delivery') return isStaffSessionActive('rider');
    if (this.portalType === 'owner') return isStaffSessionActive('owner');
    if (this.portalType === 'corner') return isStaffSessionActive('corner');
    return isStaffSessionActive('admin') || isStaffSessionActive('owner') || isStaffSessionActive('rider') || isStaffSessionActive('corner');
  }

  sanitizeDishImageUrl(url) {
    return sanitizeDishImageUrl(url);
  }

  sanitizeCategoryImageUrl(url) {
    return sanitizeCategoryImageUrl(url);
  }

  init() {
    try {
      // 1. Synchronously populate dishesCache and uploadedImagesCache from localStorage
      const storedDishes = localStorage.getItem(STORAGE_KEYS.DISHES);
      if (storedDishes) {
        try {
          this.dishesCache = JSON.parse(storedDishes);
        } catch {
          this.dishesCache = null;
        }
      }

      const storedUploads = localStorage.getItem(STORAGE_KEYS.UPLOADED_IMAGES);
      if (storedUploads) {
        try {
          this.uploadedImagesCache = JSON.parse(storedUploads);
        } catch {
          this.uploadedImagesCache = null;
        }
      }

      const MENU_VERSION = 'savera_paradise_v6_canonical_r2_images';
      const storedVersion = localStorage.getItem('cryspy_menu_version');

      const hasOldDishes = (this.dishesCache || []).some(d => d.id && (
        d.id.startsWith('dish-chicken-1pc') || 
        d.id.startsWith('dish-chicken-3pcs') || 
        d.id.startsWith('dish-strips-') || 
        d.id.startsWith('dish-combo-') || 
        d.id.startsWith('dish-burger-') || 
        d.id.startsWith('dish-pizza-') || 
        d.id.startsWith('dish-sandwich-') || 
        d.id.startsWith('dish-bites-') || 
        d.id.startsWith('dish-fries-') || 
        d.id.startsWith('dish-momos-') || 
        d.id.startsWith('dish-roll-') ||
        d.id.startsWith('dish-chicken-hyd-biryani') ||
        d.id.startsWith('dish-mutton-') ||
        d.id.startsWith('dish-grill-mandi') ||
        d.id.startsWith('dish-tandoori-chick-half')
      ));

      if (!this.dishesCache || this.dishesCache.length === 0 || storedVersion !== MENU_VERSION || hasOldDishes) {
        // Upgrade menu version to Savera Paradise authentic menu
        const oldDefaultPrefixes = [
          'dish-chicken-1pc', 'dish-chicken-3pcs', 'dish-chicken-6pcs', 'dish-strips-', 'dish-combo-',
          'dish-burger-', 'dish-pizza-', 'dish-sandwich-', 'dish-bites-', 'dish-fries-', 'dish-momos-', 'dish-roll-',
          'dish-chicken-hyd-biryani', 'dish-mutton-', 'dish-grill-mandi', 'dish-tandoori-chick-half'
        ];
        const customDishes = (this.dishesCache || []).filter(d => 
          d.id && !oldDefaultPrefixes.some(p => d.id.startsWith(p)) && !DEFAULT_DISHES.some(nd => nd.id === d.id)
        );

        this.dishesCache = [...DEFAULT_DISHES, ...customDishes];
        try {
          localStorage.setItem(STORAGE_KEYS.DISHES, JSON.stringify(this.dishesCache));
          localStorage.setItem(STORAGE_KEYS.CATEGORIES, JSON.stringify(DEFAULT_CATEGORIES));
          idbSet('dishes', this.dishesCache).catch(() => {});
        } catch {}
        localStorage.setItem('cryspy_menu_version', MENU_VERSION);
      }

      if (!localStorage.getItem(STORAGE_KEYS.CATEGORIES)) {
        localStorage.setItem(STORAGE_KEYS.CATEGORIES, JSON.stringify(DEFAULT_CATEGORIES));
      }

      const storedSettings = localStorage.getItem(STORAGE_KEYS.SETTINGS);
      if (!storedSettings) {
        localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(DEFAULT_SETTINGS));
      } else {
        try {
          const s = JSON.parse(storedSettings);
          if (s.deliveryFeeStandard && s.deliveryFeeStandard < 10) {
            s.deliveryFeeStandard = 40;
          }
          if (s.offerTitle && (s.offerTitle.includes('SMM') || s.offerTitle.includes('Cryspy'))) {
            s.offerTitle = s.offerTitle.replace(/SMM Taj|SMM/gi, 'Savera');
          }
          localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(s));
        } catch {}
      }
      if (!localStorage.getItem(STORAGE_KEYS.ORDERS)) {
        localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(DEFAULT_ORDERS));
      }

      // Populate uploaded images gallery from existing dish photos if any
      this.populateUploadedImagesFromDishes();

      // Asynchronously hydrate from IndexedDB (source of truth for large images)
      this.hydrateFromIndexedDB();
    } catch (e) {
      console.warn('[DataService] LocalStorage initialization error fallback:', e);
    }
  }

  async hydrateFromIndexedDB() {
    try {
      const idbDishes = await idbGet('dishes');
      if (Array.isArray(idbDishes) && idbDishes.length > 0) {
        const idbHasOld = idbDishes.some(d => d.id && (d.id.startsWith('dish-chicken-1pc') || d.id.startsWith('dish-strips-') || d.id.startsWith('dish-burger-')));
        if (idbHasOld) {
          // Clear legacy dishes from IndexedDB and sync fresh Savera Paradise dishes
          await idbSet('dishes', this.dishesCache);
        } else if (!this.dishesCache || this.dishesCache.length === 0) {
          this.dishesCache = idbDishes;
          this.notifyChange('dishes');
        } else {
          // Merge custom uploaded images from IndexedDB only if local dish has no image
          let hasNewImage = false;
          const merged = this.dishesCache.map(d => {
            const fromIdb = idbDishes.find(x => x.id === d.id);
            if (fromIdb && fromIdb.image) {
              const hasRemoteR2Image = d.image && (d.image.includes('/api/r2-image') || d.image.startsWith('http'));
              // NEVER overwrite a valid Cloudflare R2 URL or remote image with a local Base64 string!
              if (!hasRemoteR2Image && !fromIdb.image.startsWith('data:') && fromIdb.image.startsWith('http')) {
                hasNewImage = true;
                return { ...d, image: fromIdb.image };
              }
            }
            return d;
          });
          if (hasNewImage) {
            this.dishesCache = merged;
            this.notifyChange('dishes');
          }
        }
      }

      const idbUploads = await idbGet('uploaded_images');
      if (Array.isArray(idbUploads) && idbUploads.length > 0) {
        this.uploadedImagesCache = idbUploads;
        this.notifyChange('uploaded_images');
      }
      this.populateUploadedImagesFromDishes();
    } catch (err) {
      console.warn('[DataService] hydrateFromIndexedDB error:', err);
    }
  }

  populateUploadedImagesFromDishes() {
    try {
      const dishes = this.getDishes();
      const currentUploads = this.getUploadedImages();
      const existingUrls = new Set(currentUploads.map(u => u.url));
      let added = false;
      dishes.forEach(d => {
        if (d.image && (d.image.startsWith('data:') || d.image.includes('lh3.googleusercontent.com') || (d.image.startsWith('http') && !d.image.includes('unsplash')))) {
          if (!existingUrls.has(d.image)) {
            currentUploads.push({
              id: 'upload-' + (d.id || Date.now()),
              url: d.image,
              name: d.name || 'Custom Upload',
              uploadedAt: Date.now()
            });
            existingUrls.add(d.image);
            added = true;
          }
        }
      });
      if (added) {
        this.uploadedImagesCache = currentUploads.slice(0, 50);
        idbSet('uploaded_images', this.uploadedImagesCache).catch(() => {});
      }
    } catch {}
  }

  hasRiderActiveAssignedOrder() {
    try {
      if (this.portalType !== 'delivery') return false;
      const activeRider = this.getActiveRider();
      const riderPin = activeRider?.pin ? String(activeRider.pin).trim() : null;
      if (!riderPin) return false;
      const orders = this.getOrders();
      return Array.isArray(orders) && orders.some(o => {
        if (!o) return false;
        const assigned = String(o.assigned_rider_pin || o.assignedRiderPin || '').trim();
        return assigned === riderPin && ['accepted', 'cooking', 'ready_for_pickup', 'on_the_way'].includes(o.status);
      });
    } catch {
      return false;
    }
  }

  isRiderOnBreakIdle() {
    if (this.portalType !== 'delivery') return false;
    let isDutyOff = false;
    try {
      if (typeof localStorage !== 'undefined') {
        const lsDuty = localStorage.getItem('quickbite_rider_duty_on');
        if (lsDuty === 'false') {
          isDutyOff = true;
        } else if (lsDuty !== 'true') {
          const activeRider = this.getActiveRider();
          if (activeRider && String(activeRider.status || '').trim().toLowerCase() === 'offline') {
            isDutyOff = true;
          }
        }
      } else {
        const activeRider = this.getActiveRider();
        if (activeRider && String(activeRider.status || '').trim().toLowerCase() === 'offline') {
          isDutyOff = true;
        }
      }
    } catch {}
    if (!isDutyOff) return false;
    return !this.hasRiderActiveAssignedOrder();
  }

  teardownRealtime() {
    if (this._realtimeRetryTimer) {
      clearTimeout(this._realtimeRetryTimer);
      this._realtimeRetryTimer = null;
    }
    this.isSubscribingRealtime = false;
    this.isSupabaseConnected = false;
    if (this.realtimeChannel) {
      const ch = this.realtimeChannel;
      this.realtimeChannel = null;
      try {
        if (supabase && typeof supabase.removeChannel === 'function') {
          Promise.resolve(supabase.removeChannel(ch)).catch(() => {});
        } else if (typeof ch.unsubscribe === 'function') {
          Promise.resolve(ch.unsubscribe()).catch(() => {});
        }
      } catch {}
    }
    if (this.sharedBroadcastChannel) {
      const ch = this.sharedBroadcastChannel;
      this.sharedBroadcastChannel = null;
      try {
        if (supabase && typeof supabase.removeChannel === 'function') {
          Promise.resolve(supabase.removeChannel(ch)).catch(() => {});
        } else if (typeof ch.unsubscribe === 'function') {
          Promise.resolve(ch.unsubscribe()).catch(() => {});
        }
      } catch {}
    }
  }

  resumeRiderDutySync() {
    if (this.portalType !== 'delivery' || this.isRiderOnBreakIdle()) return;
    try {
      const isRealtimeHealthy = this.realtimeChannel && this.realtimeChannel.state === 'joined';
      const isBroadcastHealthy = this.sharedBroadcastChannel && this.sharedBroadcastChannel.state === 'joined';
      if (!isRealtimeHealthy || !isBroadcastHealthy) {
        this.setupRealtime();
      }
      if (this.isStaffAuthorized()) {
        Promise.resolve(this.syncOrdersFromSupabase(true)).catch(() => {});
        Promise.resolve(this.syncSettingsFromSupabase(true)).catch(() => {});
        Promise.resolve(this.syncRidersFromSupabase(true)).catch(() => {});
      }
    } catch {}
  }

  async initSupabase() {
    try {
      if (this.isRiderOnBreakIdle()) {
        this.teardownRealtime();
        return;
      }
      // Initial Sync from Supabase tables
      await this.syncAllFromSupabase();

      // Listen for live Realtime broadcast changes
      this.setupRealtime();
    } catch (err) {
      console.warn('[QuickBite] Supabase offline fallback active:', err?.message || err);
    }
  }

  async _fetchPublicMenuBundle() {
    if (typeof window === 'undefined' || typeof fetch !== 'function') return null;
    const now = Date.now();
    if (this._publicMenuBundleCache && (now - (this._publicMenuBundleCachedAt || 0) < 10000)) {
      return this._publicMenuBundleCache;
    }
    if (this._isFetchingPublicMenu) {
      return this._isFetchingPublicMenu;
    }
    const useFresh = Boolean(this._forceFreshPublicMenuOnce);
    this._forceFreshPublicMenuOnce = false;
    this._isFetchingPublicMenu = (async () => {
      try {
        const url = useFresh ? '/api/admin-store?action=public_menu&fresh=1' : '/api/admin-store?action=public_menu';
        const res = await fetch(url, {
          method: 'GET',
          ...(useFresh ? { cache: 'no-store' } : {}),
          headers: { 'Accept': 'application/json' }
        });
        if (!res || !res.ok) return null;
        const body = await res.json().catch(() => null);
        if (body && body.success === true && Array.isArray(body.dishes) && Array.isArray(body.categories)) {
          this._publicMenuBundleCache = body;
          this._publicMenuBundleCachedAt = Date.now();
          return body;
        }
      } catch {}
      return null;
    })().finally(() => {
      this._isFetchingPublicMenu = null;
    });
    return this._isFetchingPublicMenu;
  }

  async syncCategoryImagesFromSupabase(force = false) {
    if (!force && Date.now() - (this._lastCategoryImagesSyncTime || 0) < 120000 && Object.keys(this.getCategoryImages()).length > 0) {
      return this.getCategoryImages();
    }
    try {
      let rawImages = null;
      const menuBundle = await this._fetchPublicMenuBundle();
      if (menuBundle && menuBundle.categoryImages && typeof menuBundle.categoryImages === 'object') {
        rawImages = menuBundle.categoryImages;
      }
      if (!rawImages) {
        if (!supabase) return this.getCategoryImages();
        const { data, error } = await supabase
          .from('store_settings')
          .select('*')
          .eq('id', 'category_images')
          .maybeSingle();
        if (!error && data && data.settings && typeof data.settings === 'object') {
          rawImages = data.settings;
        }
      }
      this._lastCategoryImagesSyncTime = Date.now();

      if (rawImages && typeof rawImages === 'object') {
        const sanitizedRemote = {};
        for (const [k, v] of Object.entries(rawImages)) {
          if (v && typeof v === 'string' && !v.includes('unsplash.com')) {
            sanitizedRemote[k] = sanitizeCategoryImageUrl(v);
          }
        }
        const merged = { ...CANONICAL_CATEGORY_IMAGES, ...sanitizedRemote };
        localStorage.setItem(STORAGE_KEYS.CATEGORY_IMAGES, JSON.stringify(merged));
        return merged;
      }
    } catch (e) {
      console.warn('[DataService] syncCategoryImagesFromSupabase error:', e);
    }
    return this.getCategoryImages();
  }

  async syncAllFromSupabase() {
    const syncTasks = [
      this.syncCategoryImagesFromSupabase(),
      this.syncCategoriesFromSupabase(),
      this.syncDishesFromSupabase(),
      this.syncSettingsFromSupabase(),
      this.fetchPublicCorners(false)
    ];
    // PRIVACY & AUTHORIZATION GUARD: Only authenticated staff sessions (Admin, Delivery, Owner) may sync all restaurant orders.
    // Customers only sync their own orders via syncCustomerOrdersFromSupabase().
    if (this.portalType === 'admin' || this.portalType === 'delivery' || this.portalType === 'owner') {
      if (this.isStaffAuthorized()) {
        syncTasks.push(this.syncOrdersFromSupabase());
        syncTasks.push(this.syncRidersFromSupabase());
        if (this.portalType === 'admin' || this.portalType === 'owner') {
          syncTasks.push(this.syncCodBlocksFromSupabase());
        }
      }
    }
    await Promise.allSettled(syncTasks);
    this.refreshDishesEffectiveStock();
    if (this.portalType === 'admin' && this.isStaffAuthorized() && this._lastSettingsSyncTime > 0) {
      this.reconcileDailyStockIfNeeded().catch(() => {});
    }
  }

  async syncCategoriesFromSupabase(force = false) {
    if (!force && Date.now() - this._lastCategoriesSyncTime < 120000 && this.getCategories().length > 0) {
      return this.getCategories();
    }
    if (this._isSyncingCategories) return this._isSyncingCategories;

    this._isSyncingCategories = (async () => {
      try {
        await this.syncCategoryImagesFromSupabase();
        let data = null;
        let error = null;
        const menuBundle = await this._fetchPublicMenuBundle();
        if (menuBundle && Array.isArray(menuBundle.categories) && menuBundle.categories.length > 0) {
          data = menuBundle.categories;
        } else {
          const res = await supabase
            .from('categories')
            .select('*')
            .order('created_at', { ascending: true });
          data = res?.data || null;
          error = res?.error || null;
        }

        if (!error && data && data.length > 0) {
          const hasLegacy = data.some(c => c.id === 'cat-chicken' || c.id === 'cat-strips' || c.id === 'cat-burger');
          if (hasLegacy) {
            console.warn('[DataService] Skipping legacy remote categories in sync.');
            return;
          }
          const customImages = this.getCategoryImages();
          const merged = data.map(remoteCat => {
            const customImg = (customImages[remoteCat.id] || (remoteCat.slug ? customImages[remoteCat.slug] : '') || remoteCat.image || '').trim();
            const existingImg = sanitizeCategoryImageUrl(customImg);
            return {
              ...remoteCat,
              cornerId: (remoteCat.corner_id ?? remoteCat.cornerId) ? String(remoteCat.corner_id ?? remoteCat.cornerId).trim().toLowerCase() : null,
              sortOrder: normalizeSortOrder(remoteCat.sort_order ?? remoteCat.sortOrder),
              image: existingImg
            };
          });
          const sortedCategories = this._sortCategoriesList(merged);
          localStorage.setItem(STORAGE_KEYS.CATEGORIES, JSON.stringify(sortedCategories));
          this.notifyChange('categories');
          this.isSupabaseConnected = true;
          this._lastCategoriesSyncTime = Date.now();
        }
      } catch (e) {
        // Tables may not be created yet in Supabase
      }
    })().finally(() => {
      this._isSyncingCategories = null;
    });

    return this._isSyncingCategories;
  }

  async syncDishesFromSupabase(force = false) {
    if (!force && Date.now() - this._lastDishesSyncTime < 120000 && this.getDishes().length > 0) {
      return this.getDishes();
    }
    if (this._isSyncingDishes) return this._isSyncingDishes;

    this._isSyncingDishes = (async () => {
      try {
        let data = null;
        let error = null;
        const menuBundle = await this._fetchPublicMenuBundle();
        if (menuBundle && Array.isArray(menuBundle.dishes) && menuBundle.dishes.length > 0) {
          data = menuBundle.dishes;
        } else {
          const res = await supabase
            .from('dishes')
            .select('*')
            .order('created_at', { ascending: true });
          data = res?.data || null;
          error = res?.error || null;
        }

        if (!error && data && data.length > 0) {
          const hasLegacy = data.some(d => d.id && (d.id.startsWith('dish-chicken-1pc') || d.id.startsWith('dish-strips-') || d.id.startsWith('dish-burger-')));
          if (hasLegacy) {
            console.warn('[DataService] Skipping legacy remote dishes in sync.');
            return;
          }

          if (this._isSyncingSettings) {
            try { await this._isSyncingSettings; } catch {}
          }
          const localDishes = this.getDishes();
          const localMap = new Map(localDishes.map(d => [String(d.id), d]));
          const currentSettings = this.getSettings();
          const staffAuthorized = this.isStaffAuthorized();
          const pricingList = staffAuthorized ? this.getCornerPricing() : [];
          const pricingMap = new Map();
          for (const pr of (Array.isArray(pricingList) ? pricingList : [])) {
            const pDishId = String(pr?.dish_id || pr?.dishId || '').trim();
            if (pDishId) pricingMap.set(pDishId, pr);
          }
          const mapped = data.map(d => {
            const localMatch = localMap.get(String(d.id));
            const finalImage = sanitizeDishImageUrl(d.image) || 'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?w=500&auto=format&fit=crop&q=80';
            const rawInStock = d.in_stock !== false;
            const stockOutDate = normalizeOperationalDayKey(d.stock_out_date !== undefined ? d.stock_out_date : localMatch?.stockOutDate) || null;
            const stockOutMode = (d.stock_out_mode !== undefined ? d.stock_out_mode : (d.stockOutMode ?? localMatch?.stockOutMode)) || null;
            const cornerId = (d.corner_id !== undefined ? d.corner_id : (d.cornerId ?? localMatch?.cornerId)) || null;
            const cleanCornerId = cornerId ? String(cornerId).trim().toLowerCase() : null;
            const effectiveInStock = resolveEffectiveDishInStock(
              { inStock: rawInStock, stockOutDate, stockOutMode },
              currentSettings
            );
            const comboItems = d.combo_items !== undefined
              ? normalizeComboItems(d.combo_items)
              : (d.comboItems !== undefined
                  ? normalizeComboItems(d.comboItems)
                  : normalizeComboItems(localMatch?.comboItems));
            const portionVariants = d.portion_variants !== undefined
              ? normalizePortionVariants(d.portion_variants)
              : (d.portionVariants !== undefined
                  ? normalizePortionVariants(d.portionVariants)
                  : normalizePortionVariants(localMatch?.portionVariants));
            const detailOptions = d.detail_options !== undefined
              ? normalizeDetailOptions(d.detail_options)
              : (d.detailOptions !== undefined
                  ? normalizeDetailOptions(d.detailOptions)
                  : normalizeDetailOptions(localMatch?.detailOptions));
            const pRow = staffAuthorized ? pricingMap.get(String(d.id)) : null;
            const parsedPrice = parseFloat(d.price) || 0;
            const canKeepLocalTwoPrice = Boolean(
              staffAuthorized &&
              localMatch &&
              localMatch.cornerId === cleanCornerId &&
              localMatch.cornerPrice !== undefined &&
              Math.round(Number(localMatch.price) || 0) === Math.round(parsedPrice)
            );
            const mappedItem = {
              id: d.id,
              name: d.name,
              category: d.category,
              categoryName: d.category_name,
              cornerId: cleanCornerId,
              ...(pRow ? {
                cornerPrice: Math.max(0, Number(pRow.corner_price ?? pRow.cornerPrice ?? parsedPrice) || 0),
                ownerMarkup: Math.max(0, Number(pRow.owner_markup ?? pRow.ownerMarkup ?? 0) || 0)
              } : (canKeepLocalTwoPrice ? {
                cornerPrice: Math.max(0, Number(localMatch.cornerPrice) || 0),
                ownerMarkup: Math.max(0, Number(localMatch.ownerMarkup) || 0)
              } : {})),
              price: parsedPrice,
              originalPrice: (d.original_price !== null && d.original_price !== undefined)
                ? (parseFloat(d.original_price) || null)
                : (localMatch?.originalPrice ?? null),
              isCombo: (typeof d.is_combo === 'boolean')
                ? d.is_combo
                : (typeof localMatch?.isCombo === 'boolean'
                    ? localMatch.isCombo
                    : (isComboCategory({ slug: d.category, name: d.category_name }) || /\bcombos?\b/i.test(String(d.badge || '')))),
              sortOrder: (d.sort_order !== undefined)
                ? normalizeSortOrder(d.sort_order)
                : normalizeSortOrder(localMatch?.sortOrder),
              rating: '',
              image: finalImage,
              badge: d.badge || '',
              time: d.time || '10 - 15 mins',
              calories: d.calories || '',
              diet: d.diet || '',
              desc: d.description || d.desc || (comboItems.length > 0 ? comboItems.join(' + ') : ''),
              comboItems,
              ...(portionVariants ? { portionVariants } : {}),
              ...(detailOptions ? { detailOptions } : {}),
              rawInStock,
              stockOutDate,
              stockOutMode,
              inStock: resolveEffectivePortionsInStock({ portionVariants }, effectiveInStock),
                availableDays: (Array.isArray(d.available_days) && d.available_days.length > 0) ? d.available_days.map(x => String(x).toLowerCase()) : ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
                timeRestricted: Boolean(d.time_restricted),
                availableFrom: d.available_from || '',
                availableTo: d.available_to || '',
                r2Key: d.r2_key || d.r2Key || '',
                createdAt: d.created_at || localMatch?.createdAt || undefined
            };
            if (!mappedItem.r2Key && finalImage && finalImage.includes('key=')) {
              mappedItem.r2Key = decodeURIComponent(finalImage.split('key=')[1].split('&')[0]);
            }
            return mappedItem;
          });

          // Order dishes deterministically matching DEFAULT_DISHES storefront order so Admin matches Storefront
          const sorted = this._sortDishesList(mapped);
          this.saveDishes(sorted);
          this.populateUploadedImagesFromDishes();
          this.isSupabaseConnected = true;
          this._lastDishesSyncTime = Date.now();
          if (this.portalType === 'admin' && this.isStaffAuthorized() && this._lastSettingsSyncTime > 0) {
            this.reconcileDailyStockIfNeeded().catch(() => {});
          }
        }
      } catch (e) {
        console.warn('[DataService] syncDishesFromSupabase error:', e);
      }
    })().finally(() => {
      this._isSyncingDishes = null;
    });

    return this._isSyncingDishes;
  }

  async loadOrderHistory(force = true) {
    return this.syncOrdersFromSupabase(force, { mode: 'history' });
  }

  async syncUnsettledSettlementOrders(force = true, options = {}) {
    return this.syncOrdersFromSupabase(force, {
      mode: 'recent',
      includeUnsettled: true,
      bypassUnsettledCache: Boolean(options?.bypassCache ?? options?.bypassUnsettledCache)
    });
  }

  async syncOrdersFromSupabase(force = false, options = {}) {
    if (this.portalType === 'admin' || this.portalType === 'delivery' || this.portalType === 'owner') {
      if (!this.isStaffAuthorized()) {
        return this.getOrders();
      }
    }
    const syncMode = options?.mode === 'history' ? 'history' : 'recent';
    const includeUnsettled = Boolean(options?.includeUnsettled);
    const bypassUnsettledCache = Boolean(options?.bypassUnsettledCache);
    if (!force && syncMode !== 'history' && !includeUnsettled && Date.now() - this._lastOrdersSyncTime < 4000) {
      return this.getOrders();
    }
    if (this._isSyncingOrders) {
      if (syncMode === 'history') {
        if (this._isSyncingOrderMode === 'history') {
          return this._isSyncingOrders;
        }
        this._pendingHistoryResync = true;
        if (!this._pendingHistoryResyncPromise) {
          const inFlightSync = this._isSyncingOrders;
          this._pendingHistoryResyncPromise = Promise.resolve(inFlightSync)
            .catch(() => {})
            .then(() => {
              this._pendingHistoryResync = false;
              if (this._isSyncingOrders === inFlightSync) {
                this._isSyncingOrders = null;
                this._isSyncingOrderMode = null;
              }
              if (this._isSyncingOrderMode === 'history' && this._isSyncingOrders) {
                return this._isSyncingOrders;
              }
              return this.syncOrdersFromSupabase(true, { mode: 'history' });
            })
            .finally(() => {
              this._pendingHistoryResyncPromise = null;
            });
        }
        return this._pendingHistoryResyncPromise;
      }
      if (includeUnsettled && (!this._isSyncingIncludeUnsettled || bypassUnsettledCache)) {
        this._pendingUnsettledResync = true;
        if (bypassUnsettledCache) this._pendingUnsettledBypass = true;
        if (!this._pendingUnsettledResyncPromise) {
          const inFlightSync = this._isSyncingOrders;
          this._pendingUnsettledResyncPromise = Promise.resolve(inFlightSync)
            .catch(() => {})
            .then(() => {
              const useBypass = Boolean(this._pendingUnsettledBypass);
              this._pendingUnsettledResync = false;
              this._pendingUnsettledBypass = false;
              if (this._isSyncingOrders === inFlightSync) {
                this._isSyncingOrders = null;
                this._isSyncingOrderMode = null;
                this._isSyncingIncludeUnsettled = false;
              }
              return this.syncOrdersFromSupabase(true, {
                mode: 'recent',
                includeUnsettled: true,
                bypassUnsettledCache: useBypass
              });
            })
            .finally(() => {
              this._pendingUnsettledResyncPromise = null;
            });
        }
        return this._pendingUnsettledResyncPromise;
      }
      this._pendingOrdersResync = true;
      return this._isSyncingOrders;
    }

    this._isSyncingOrderMode = syncMode;
    this._isSyncingIncludeUnsettled = includeUnsettled;
    this._isSyncingOrders = (async () => {
      try {
        // Drain pending offline orders to Supabase first so remote query reflects them
        await this.syncOfflinePendingOrders();

        let data = null;
        let error = null;
        let fromAuthoritativeApi = false;
        let serverCutoffMs = Date.now() - 52 * 60 * 60 * 1000;
        try {
          const reqLimit = syncMode === 'history' ? 500 : 100;
          const canUseSinceVersion = this.getOrders().length > 0 &&
            (syncMode !== 'history' || this._hasLoadedFullOrderHistory) &&
            (!includeUnsettled || this._hasLoadedUnsettledSettlements);
          const clientSinceVersion = !canUseSinceVersion
            ? 0
            : (syncMode === 'history'
              ? (this._lastHistoryOrdersSyncVersion || 0)
              : (this._lastOrdersSyncVersion || 0));
          const actionPayload = {
            limit: reqLimit,
            mode: syncMode,
            sinceVersion: clientSinceVersion,
            ...(includeUnsettled ? { includeUnsettled: true } : {}),
            ...(bypassUnsettledCache ? { bypassUnsettledCache: true } : {})
          };
          const actionRes = await this._orderAction('sync_orders', actionPayload);
          if (actionRes && Number.isFinite(Number(actionRes.cutoffMs))) {
            serverCutoffMs = Number(actionRes.cutoffMs);
          }
          if (this.portalType === 'delivery' && actionRes && actionRes.testingMode && typeof actionRes.testingMode === 'object') {
            this._riderTestingModeState = {
              enabled: Boolean(actionRes.testingMode.enabled),
              isSelectedRider: actionRes.testingMode.enabled ? Boolean(actionRes.testingMode.isSelectedRider) : true
            };
          }
          if (
            actionRes &&
            actionRes.unchanged &&
            this.getOrders().length > 0 &&
            (syncMode !== 'history' || this._hasLoadedFullOrderHistory) &&
            (!includeUnsettled || this._hasLoadedUnsettledSettlements)
          ) {
            if (this.portalType === 'delivery' && this.isRiderBlockedByTestingMode()) {
              this._pruneBlockedTestingModeOrdersLocal();
            }
            this._lastOrdersSyncTime = Date.now();
            return this.getOrders();
          }
          if (actionRes && Array.isArray(actionRes.orders)) {
            data = actionRes.orders;
            if (actionRes.version) {
              if (syncMode === 'history') {
                this._lastHistoryOrdersSyncVersion = actionRes.version;
              } else {
                this._lastOrdersSyncVersion = actionRes.version;
              }
            }
            if (syncMode === 'history') {
              this._hasLoadedFullOrderHistory = true;
              this._hasLoadedUnsettledSettlements = true;
            } else if (actionRes.unsettledBackfilled === true || includeUnsettled) {
              this._hasLoadedUnsettledSettlements = true;
            }
            fromAuthoritativeApi = true;
          }
        } catch {}

        if (!fromAuthoritativeApi) {
          // Migration 08 revokes/blocks anon SELECT on public.orders via RLS (returns []).
          // Never fall back to direct anon SELECT or wipe local orders cache on transient API failure.
          return this.getOrders();
        }

        if (!error && Array.isArray(data)) {
          this._lastOrdersSyncTime = Date.now();
          if (data.length === 0) {
            if (syncMode === 'history') {
              this._lastHistoryOrdersSyncVersion = 0;
            } else {
              this._lastOrdersSyncVersion = 0;
            }
            this.isSupabaseConnected = true;
            if (this.portalType === 'delivery' && this.isRiderBlockedByTestingMode()) {
              this._pruneBlockedTestingModeOrdersLocal();
            }
            if (syncMode === 'recent' && this._hasLoadedFullOrderHistory) {
              return this.getOrders();
            }
            const localList = this.getOrders();
            const pendingOrders = localList.filter(o => o && o.pendingRemoteSync && (Date.now() - (Number(o.createdAt) || 0)) < 24 * 60 * 60 * 1000);
            if (pendingOrders.length !== localList.length) {
              this.ordersCache = pendingOrders;
              localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(pendingOrders));
              try {
                localStorage.removeItem('quickbite_my_order_ids');
                localStorage.removeItem('quickbite_order_status_sync');
                localStorage.removeItem('quickbite_acknowledged_alarms');
                localStorage.removeItem('quickbite_last_notified_order');
                localStorage.removeItem('quickbite_latest_incoming_order');
              } catch {}
              this.notifyChange('orders', { action: 'orders_cleared', source: 'supabase' });
            }
            return;
          }

          const localList = this.getOrders();
          const rawAddrs = this.getAllAddressesRaw();
          const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
          const isStaffPortalContext = this.portalType !== 'customer';
          let myCustomerOrderIds = new Set();
          let leakedTokensMap = null;
          let leakedTokensDirty = false;
          if (isStaffPortalContext && typeof localStorage !== 'undefined') {
            try {
              const rawMyIds = JSON.parse(localStorage.getItem('quickbite_my_order_ids') || '[]');
              if (Array.isArray(rawMyIds)) {
                rawMyIds.forEach(id => {
                  const clean = normalizeId(id);
                  if (clean) myCustomerOrderIds.add(clean);
                });
              }
            } catch {}
            try {
              const rawTokens = localStorage.getItem('quickbite_tracking_tokens');
              if (rawTokens) {
                const parsedTokens = JSON.parse(rawTokens);
                if (parsedTokens && typeof parsedTokens === 'object') {
                  leakedTokensMap = parsedTokens;
                }
              }
            } catch {}
          }
          let hasChanges = false;
          let preservedAnyOptimisticOverride = false;
          const newOrdersToNotify = [];
          const updatedOrdersToNotify = [];

          data.forEach(remote => {
            const remoteCleanId = normalizeId(remote.id);
            const localIdx = localList.findIndex(l => l && normalizeId(l.id) === remoteCleanId);
            const local = localIdx !== -1 ? localList[localIdx] : null;
            const isStaffOrderRecord = Boolean(
              local?._staffSynced ||
              (isStaffPortalContext && localIdx === -1 && !myCustomerOrderIds.has(remoteCleanId))
            );

            const recoveredPhone = extractPhoneFromOrder(remote, rawAddrs) || local?.customerPhone || '';
            const digits = String(remote.id || '').replace(/\D/g, '');
            const fallbackPickupCode = digits.length >= 4 ? digits.slice(-4) : (digits || '1001');

            // Database is the authoritative Single Source of Truth
            // Allow short optimistic window (15s) only if staff just performed a local action or status sync is pending
            const isOptimistic = Boolean(local?._optimisticTimestamp && (Date.now() - local._optimisticTimestamp < 15000));
            const hasPendingStatus = Boolean(local?.pendingStatusSync);
            const remoteRank = remote.status && ORDER_STATUS_RANKS[remote.status] !== undefined ? ORDER_STATUS_RANKS[remote.status] : -1;
            const localRank = local?.status && ORDER_STATUS_RANKS[local.status] !== undefined ? ORDER_STATUS_RANKS[local.status] : -1;

            const isStaffLocalCancel = local?.cancelledBy === 'admin' || local?.cancelledBy === 'owner';
            if (hasPendingStatus) {
              if (local?.status === 'cancelled') {
                if (remote.status === 'cancelled') {
                  delete local.pendingStatusSync;
                } else if (isStaffLocalCancel
                  ? ['delivered', 'undelivered'].includes(remote.status)
                  : ['cooking', 'ready_for_pickup', 'on_the_way', 'delivered'].includes(remote.status)) {
                  delete local.pendingStatusSync;
                }
              } else if (remoteRank >= localRank) {
                delete local.pendingStatusSync;
              }
            }

            const isStaleAcceptedRemote = local?.status === 'cancelled' && (
              remote.status === 'accepted' ||
              remote.status === 'pending' ||
              (isStaffLocalCancel && (remote.status === 'cooking' || remote.status === 'ready_for_pickup' || remote.status === 'on_the_way'))
            );
            const remoteWasReleased = Boolean(
              remote.status === 'ready_for_pickup' &&
              !remote.assigned_rider_pin &&
              Number(remote.address_details?.lastReleasedAt || 0) > Number(local?._optimisticTimestamp || 0)
            );
            const canOverride = (localRank > remoteRank || isStaleAcceptedRemote) && !remoteWasReleased;
            const preserveLocalStatus = ((hasPendingStatus || isOptimistic) && canOverride) && remote.status !== 'cancelled';
            let effectiveStatus = preserveLocalStatus
              ? local.status
              : (remote.status || local?.status || 'accepted');
            const effectiveStepIndex = (preserveLocalStatus && local && typeof local.stepIndex === 'number')
              ? local.stepIndex
              : (STATUS_TO_STEP_INDEX[effectiveStatus] !== undefined ? STATUS_TO_STEP_INDEX[effectiveStatus] : (typeof remote.step_index === 'number' ? remote.step_index : 0));
            const isLocalCancelOverride = Boolean(preserveLocalStatus && effectiveStatus === 'cancelled');
            const isOptimisticStage1 = Boolean(
              isOptimistic &&
              !remoteWasReleased &&
              local?.riderPickupStage === 'going_to_restaurant' &&
              local?.assignedRiderPin &&
              !remote.assigned_rider_pin &&
              effectiveStatus !== 'on_the_way' && effectiveStatus !== 'delivered' && effectiveStatus !== 'undelivered' && effectiveStatus !== 'cancelled'
            );
            if ((preserveLocalStatus && effectiveStatus !== remote.status) || isOptimisticStage1) {
              preservedAnyOptimisticOverride = true;
            }
            const remotePickupStage = remote.address_details?.riderPickupStage ||
              (effectiveStatus === 'on_the_way' ? 'picked_up' : (remote.assigned_rider_pin && effectiveStatus === 'ready_for_pickup' ? 'going_to_restaurant' : null));
            const effectivePickupStage = isLocalCancelOverride
              ? null
              : (isOptimisticStage1
                ? local.riderPickupStage
                : (remotePickupStage || (effectiveStatus === 'on_the_way' ? 'picked_up' : null)));
            const isRemoteGoingToStore = Boolean(
              (remote.assigned_rider_pin || isOptimisticStage1) &&
              effectivePickupStage === 'going_to_restaurant' &&
              effectiveStatus !== 'on_the_way' && effectiveStatus !== 'delivered' && effectiveStatus !== 'undelivered' && effectiveStatus !== 'cancelled'
            );
            const effectiveStatusLabel = (preserveLocalStatus && local?.statusLabel)
              ? local.statusLabel
              : (isRemoteGoingToStore
                ? (remote.status_label || local?.statusLabel || 'Rider Going to Restaurant')
                : (STATUS_TO_LABEL_MAP[effectiveStatus] || remote.status_label || local?.statusLabel || 'Accepted'));
            const effectiveEta = ((preserveLocalStatus || isOptimisticStage1) && local?.eta) ? local.eta : (remote.eta || local?.eta || '20 - 30 Minutes');
            const isWaitingAtDoorstep = effectiveStatus === 'on_the_way' && (
              Boolean(remote.cancellation_reason && remote.cancellation_reason.includes('[DOORSTEP_WAIT]')) ||
              Boolean(isOptimistic && local?.riderWaitingAtDoorstep)
            );
            const waitingStartedAt = effectiveStatus !== 'on_the_way'
              ? null
              : (remote.address_details?.waitingStartedAt || local?.waitingStartedAt || (isWaitingAtDoorstep ? Date.now() : null));
            const effectiveAddressDetails = isLocalCancelOverride
              ? resolveLocalCancelOverrideAddressDetails(remote.address_details, local)
              : (remote.address_details || local?.addressDetails || null);

            const mergedOrder = {
              ...(local || {}),
              id: remote.id || local?.id,
              createdAt: remote.created_at ? parseTimestampMs(remote.created_at) : (local?.createdAt || Date.now()),
              updatedAt: remote.updated_at ? parseTimestampMs(remote.updated_at) : (local?.updatedAt || (remote.created_at ? parseTimestampMs(remote.created_at) : Date.now())),
              userId: remote.user_id || local?.userId || null,
              customerName: remote.customer_name || local?.customerName || 'Online Guest',
              customerEmail: remote.customer_email || local?.customerEmail || '',
              customerPhone: remote.customer_phone || recoveredPhone || local?.customerPhone || '',
              phone: remote.customer_phone || recoveredPhone || local?.customerPhone || '',
              customer_phone: remote.customer_phone || recoveredPhone || local?.customerPhone || '',
              deliveryAddress: remote.delivery_address || local?.deliveryAddress || 'Express Delivery',
              stepIndex: effectiveStepIndex,
              status: effectiveStatus,
              statusLabel: effectiveStatusLabel,
              eta: effectiveEta,
              itemsSummary: remote.items_summary || local?.itemsSummary || '',
              items: remote.items || local?.items || [],
              total: remote.total || local?.total || '₹0',
              claimedAt: remote.claimed_at ? parseTimestampMs(remote.claimed_at) : (local?.claimedAt || null),
              deliveredAt: remote.delivered_at ? parseTimestampMs(remote.delivered_at) : (local?.deliveredAt || null),
              pickedUpAt: remote.address_details?.pickedUpAt || (remote.picked_up_at ? parseTimestampMs(remote.picked_up_at) : (['on_the_way', 'delivered', 'undelivered'].includes(effectiveStatus) ? (local?.pickedUpAt || null) : null)),
              readyAt: (remote.ready_at ? parseTimestampMs(remote.ready_at) : null) || (remote.address_details?.readyAt ? parseTimestampMs(remote.address_details.readyAt) : null) || (['ready_for_pickup', 'on_the_way', 'delivered', 'undelivered'].includes(effectiveStatus) ? ((local?.readyAt ? parseTimestampMs(local.readyAt) : null) || (local?.addressDetails?.readyAt ? parseTimestampMs(local.addressDetails.readyAt) : null)) : null),
              lastReleasedAt: (remote.last_released_at ? parseTimestampMs(remote.last_released_at) : null) || (remote.address_details?.lastReleasedAt ? parseTimestampMs(remote.address_details.lastReleasedAt) : null) || (local?.lastReleasedAt ? parseTimestampMs(local.lastReleasedAt) : null) || (local?.addressDetails?.lastReleasedAt ? parseTimestampMs(local.addressDetails.lastReleasedAt) : null),
              cashCollected: remote.cash_collected !== undefined && remote.cash_collected !== null ? Number(remote.cash_collected) : local?.cashCollected,
              isPaidOnline: Boolean(remote.is_paid_online || local?.isPaidOnline),
              is_paid_online: Boolean(remote.is_paid_online || local?.is_paid_online || local?.isPaidOnline),
              doorstepUpi: remote.is_paid_online === true ? Boolean(remote.doorstep_upi) : Boolean(remote.doorstep_upi || local?.doorstepUpi),
              paymentMethod: (remote.is_paid_online === true && !remote.doorstep_upi)
                ? (remote.payment_method || 'Online')
                : ((local?.doorstepUpi || remote.doorstep_upi) ? 'doorstep_upi' : (remote.payment_method || local?.paymentMethod || 'Cash on Delivery (COD)')),
              paymentStatus: remote.payment_status || local?.paymentStatus || 'Cash on Delivery',
              cfOrderId: remote.cf_order_id || local?.cfOrderId || null,
              cfPaymentId: remote.cf_payment_id || local?.cfPaymentId || null,
              cfPaymentStatus: isLocalCancelOverride
                ? (local?.cfPaymentStatus || local?.cf_payment_status || remote.cf_payment_status || null)
                : (remote.cf_payment_status || local?.cfPaymentStatus || null),
              cf_payment_status: isLocalCancelOverride
                ? (local?.cf_payment_status || local?.cfPaymentStatus || remote.cf_payment_status || null)
                : (remote.cf_payment_status || local?.cf_payment_status || local?.cfPaymentStatus || null),
              refundStatus: remote.address_details?.refund_status || (effectiveStatus === 'cancelled' ? (local?.refundStatus || null) : null),
              lat: remote.lat ? Number(remote.lat) : (local?.lat || local?.addressDetails?.lat || null),
              lng: remote.lng ? Number(remote.lng) : (local?.lng || local?.addressDetails?.lng || null),
              addressDetails: effectiveAddressDetails,
              address_details: effectiveAddressDetails,
              deliveryFee: Number(remote.delivery_fee ?? remote.address_details?.deliveryFee ?? local?.deliveryFee ?? local?.addressDetails?.deliveryFee ?? 0),
              packagingFee: Number(remote.packaging_fee ?? remote.address_details?.platformFee ?? remote.address_details?.packagingFee ?? local?.packagingFee ?? local?.addressDetails?.platformFee ?? local?.addressDetails?.packagingFee ?? 0),
              discount: Number(remote.discount ?? remote.address_details?.discount ?? local?.discount ?? local?.addressDetails?.discount ?? 0),
              pickupCode: remote.pickup_code || local?.pickupCode || fallbackPickupCode,
              assignedRiderPin: isLocalCancelOverride
                ? null
                : (Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_pin')
                  ? (remote.assigned_rider_pin || (isOptimisticStage1 ? local?.assignedRiderPin : null) || null)
                  : (local?.assignedRiderPin || null)),
              assignedRiderName: isLocalCancelOverride
                ? null
                : (Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_name')
                  ? (remote.assigned_rider_name || (isOptimisticStage1 ? local?.assignedRiderName : null) || null)
                  : (local?.assignedRiderName || null)),
              assignedRiderPhone: isLocalCancelOverride
                ? null
                : (Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_phone')
                  ? (remote.assigned_rider_phone || (isOptimisticStage1 ? local?.assignedRiderPhone : null) || null)
                  : (local?.assignedRiderPhone || null)),
              assignedRiderVehicle: isLocalCancelOverride
                ? null
                : (Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_vehicle')
                  ? (remote.assigned_rider_vehicle || (isOptimisticStage1 ? local?.assignedRiderVehicle : null) || null)
                  : (local?.assignedRiderVehicle || null)),
              riderAssignedAt: isLocalCancelOverride
                ? null
                : (Object.prototype.hasOwnProperty.call(remote, 'rider_assigned_at')
                  ? (remote.rider_assigned_at ? Number(remote.rider_assigned_at) : null)
                  : (local?.riderAssignedAt || (local?.addressDetails?.riderAssignedAt ? Number(local.addressDetails.riderAssignedAt) : null))),
              riderPickupStage: effectivePickupStage,
              cancellationReason: remote.cancellation_reason !== undefined ? remote.cancellation_reason : (local?.cancellationReason || null),
              ...(isLocalCancelOverride ? { cancellationReason: local?.cancellationReason || remote.cancellation_reason || null } : {}),
              riderWaitingAtDoorstep: (effectiveStatus !== 'cancelled' && remote.address_details?.riderWaitingAtDoorstep !== undefined)
                ? Boolean(effectiveStatus === 'on_the_way' && remote.address_details.riderWaitingAtDoorstep)
                : isWaitingAtDoorstep,
              waitingStartedAt: waitingStartedAt,
              safeDrop: Boolean(remote.address_details?.safeDrop || (isOptimistic && local?.safeDrop)),
              safeDropNote: remote.address_details?.safeDropNote || (isOptimistic ? (local?.safeDropNote || '') : ''),
              trackingToken: isStaffPortalContext ? (local?.trackingToken || null) : (remote.tracking_token || local?.trackingToken || null),
              ...(isStaffOrderRecord ? { _staffSynced: true } : {}),
              alarmAcknowledged: local?.alarmAcknowledged || false,
              alarmStoppedAt: local?.alarmStoppedAt || null,
              distanceKm: Number(remote.distance_km || remote.address_details?.distanceKm || local?.distanceKm || local?.addressDetails?.distanceKm || 0) || undefined,
              distance_km: Number(remote.distance_km || remote.address_details?.distanceKm || local?.distanceKm || local?.addressDetails?.distanceKm || 0) || undefined,
              ...extractCornerOrderFields(remote, local),
              customerFirstName: remote.customer_first_name || local?.customerFirstName || null,
              riderPayoutAmount: local?.riderPayoutAmount || null,
              riderPayoutFormula: local?.riderPayoutFormula || null
            };

            // Staff portals must never inject customer tracking tokens into quickbite_tracking_tokens;
            // also scrub any tokens previously leaked by staff syncs for orders not placed on this device.
            if (isStaffPortalContext && leakedTokensMap && isStaffOrderRecord && !myCustomerOrderIds.has(remoteCleanId)) {
              for (const k of [remote.id, remoteCleanId, `#${remoteCleanId}`]) {
                if (k && Object.prototype.hasOwnProperty.call(leakedTokensMap, k)) {
                  delete leakedTokensMap[k];
                  leakedTokensDirty = true;
                }
              }
            }

            if (localIdx !== -1) {
              const hasDifference = local.status !== effectiveStatus ||
                                    local.eta !== effectiveEta ||
                                    local.stepIndex !== effectiveStepIndex ||
                                    local.assignedRiderPin !== mergedOrder.assignedRiderPin ||
                                    local.assignedRiderName !== mergedOrder.assignedRiderName ||
                                    local.riderPickupStage !== mergedOrder.riderPickupStage ||
                                    local.paymentStatus !== mergedOrder.paymentStatus ||
                                    local.paymentMethod !== mergedOrder.paymentMethod ||
                                    local.isPaidOnline !== mergedOrder.isPaidOnline ||
                                    local.doorstepUpi !== mergedOrder.doorstepUpi ||
                                    local.cashCollected !== mergedOrder.cashCollected ||
                                    Boolean(local.addressDetails?.paidMidDelivery) !== Boolean(mergedOrder.addressDetails?.paidMidDelivery) ||
                                    local.refundStatus !== mergedOrder.refundStatus ||
                                    local.riderWaitingAtDoorstep !== mergedOrder.riderWaitingAtDoorstep ||
                                    local.cancellationReason !== mergedOrder.cancellationReason ||
                                    (local.readyAt || null) !== (mergedOrder.readyAt || null) ||
                                    (local.lastReleasedAt || null) !== (mergedOrder.lastReleasedAt || null) ||
                                    JSON.stringify(local.cornerStatuses || null) !== JSON.stringify(mergedOrder.cornerStatuses || null) ||
                                    JSON.stringify(local.settledCorners || {}) !== JSON.stringify(mergedOrder.settledCorners || {}) ||
                                    local.orderScope !== mergedOrder.orderScope;
              const paymentFlippedToPaid = Boolean(!local.isPaidOnline && mergedOrder.isPaidOnline);
              localList[localIdx] = mergedOrder;
              if (hasDifference) {
                mergedOrder.updatedAt = parseTimestampMs(remote.updated_at) || Date.now();
                const prevStatus = local.status;
                hasChanges = true;
                updatedOrdersToNotify.push({ order: mergedOrder, prevStatus, paymentUpdated: paymentFlippedToPaid });
              }
            } else {
              localList.unshift(mergedOrder);
              hasChanges = true;
              newOrdersToNotify.push(mergedOrder);
            }
          });

          if (leakedTokensDirty && leakedTokensMap && typeof localStorage !== 'undefined') {
            try {
              localStorage.setItem('quickbite_tracking_tokens', JSON.stringify(leakedTokensMap));
            } catch {}
          }

          if (preservedAnyOptimisticOverride && syncMode !== 'history') {
            this._lastOrdersSyncVersion = 0;
          }

          // Clean up any stale ghost orders that no longer exist in Supabase
          const remoteCleanIds = new Set(data.map(r => normalizeId(r.id)));
          const prunedList = localList.filter(o => {
            if (!o || !o.id) return false;
            const cId = normalizeId(o.id);
            if (remoteCleanIds.has(cId)) return true;
            // When historical orders were explicitly loaded on demand, preserve older completed orders
            // across subsequent 2-day live polls so Reports/Analytics stay intact
            if (syncMode === 'recent' && this._hasLoadedFullOrderHistory && ['delivered', 'cancelled', 'undelivered'].includes(o.status)) {
              const orderCreatedMs = Number(o.createdAt) || 0;
              if (orderCreatedMs > 0 && orderCreatedMs < serverCutoffMs) {
                const maxHistoryRetentionMs = (this.portalType === 'owner' ? 365 : 30) * 24 * 60 * 60 * 1000;
                if ((Date.now() - orderCreatedMs) < maxHistoryRetentionMs) return true;
              }
            }
            // Safely preserve any active in-flight orders (< 24 hours)
            // Exception: In Delivery portal, filterOrdersForRider() on the server intentionally omits orders
            // assigned to other riders. If an authoritative sync omits a non-optimistic order, prune it immediately.
            if (!['delivered', 'cancelled', 'undelivered'].includes(o.status)) {
              if (this.portalType === 'delivery' && fromAuthoritativeApi && !o.pendingRemoteSync && !o.pendingStatusSync) {
                const isOptimisticRecent = Boolean(o._optimisticTimestamp && (Date.now() - o._optimisticTimestamp < 15000));
                if (!isOptimisticRecent) return false;
                if (syncMode !== 'history') this._lastOrdersSyncVersion = 0;
              }
              const activeAge = Date.now() - (Number(o.createdAt) || 0);
              if (activeAge < 24 * 60 * 60 * 1000) return true;
            }
            // Safely preserve unsettled cash/COD delivered orders for Rider cash ledger (< 48 hours)
            if ((this.portalType === 'delivery' || this.portalType === 'admin') && o.status === 'delivered') {
              const isCodOrder = !o.isPaidOnline && !o.is_paid_online && !o.doorstepUpi && !o.doorstep_upi &&
                  /cash|cod/i.test(String(o.paymentMethod || o.payment_method || 'cod'));
              const isUnsettledCod = isCodOrder && !o.cashSettled && !o.cash_settled;
              if (isUnsettledCod) {
                const codAge = Date.now() - (Number(o.createdAt) || 0);
                if (codAge < 48 * 60 * 60 * 1000) return true;
              }
            }
            // Never auto-prune older delivered/undelivered orders that still owe a rider payout or COD settlement
            // when a 2-day live ('recent') poll omits orders older than 52h.
            if (syncMode === 'recent' && ['delivered', 'undelivered'].includes(String(o.status || '').toLowerCase()) &&
                (this.portalType === 'owner' || this.portalType === 'delivery' || this.portalType === 'admin')) {
              const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
              const oName = String(o.assignedRiderName || o.assigned_rider_name || '').trim().toLowerCase();
              const activeRiderPin = this.portalType === 'delivery' ? String(this.getActiveRider()?.pin || '').trim() : '';
              const isOwnedByActiveRider = !activeRiderPin || !oPin || oPin === activeRiderPin;
              if (isOwnedByActiveRider && (oPin || oName)) {
                const ridersList = this.getRiders() || [];
                const riderObj = ridersList.find(r => {
                  if (!r) return false;
                  const rPin = String(r.pin || '').trim();
                  const rName = String(r.name || '').trim().toLowerCase();
                  if (oPin && rPin) return oPin === rPin;
                  return !oPin && oName && rName && oName === rName;
                });
                const parseOrderTsSafe = (val) => {
                  if (!val && val !== 0) return 0;
                  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
                  const str = String(val).trim();
                  if (!str) return 0;
                  if (/^-?\d+(\.\d+)?$/.test(str)) {
                    const n = Number(str);
                    return Number.isFinite(n) ? n : 0;
                  }
                  const parsed = Date.parse(str);
                  return Number.isNaN(parsed) ? (Number(str) || 0) : parsed;
                };
                const orderTs = parseOrderTsSafe(
                  o.deliveredAt || o.delivered_at || o.undeliveredAt || o.undelivered_at ||
                  o.updatedAt || o.updated_at || o.claimedAt || o.claimed_at || o.createdAt || o.created_at
                );
                if (orderTs > 0 && (Date.now() - orderTs) < 180 * 24 * 60 * 60 * 1000) {
                  if (!riderObj) {
                    if (ridersList.length === 0) return true;
                  } else {
                    const payTs = parseOrderTsSafe(riderObj.payoutPaidAt ?? riderObj.payout_paid_at);
                    if (!payTs || orderTs > payTs) return true;
                    if (String(o.status || '').toLowerCase() === 'delivered') {
                      const isCodOrder = !o.isPaidOnline && !o.is_paid_online && !o.doorstepUpi && !o.doorstep_upi &&
                        /cash|cod/i.test(String(o.paymentMethod || o.payment_method || 'cod'));
                      if (isCodOrder && !o.cashSettled && !o.cash_settled) {
                        const cashTs = parseOrderTsSafe(riderObj.cashSettledAt ?? riderObj.cash_settled_at ?? riderObj.cashTakenAt);
                        if (!cashTs || orderTs > cashTs) return true;
                      }
                    }
                  }
                }
              }
            }
            // Safely preserve pending offline orders queued for cloud synchronization
            if (o.pendingRemoteSync) {
              const pendingAge = Date.now() - (Number(o.createdAt) || 0);
              return pendingAge < 24 * 60 * 60 * 1000;
            }
            // Allow 2-minute optimistic grace period for freshly placed orders awaiting DB index
            const age = Date.now() - (Number(o.createdAt) || 0);
            return age < 2 * 60 * 1000;
          });
          if (prunedList.length !== localList.length) {
            hasChanges = true;
            localList.length = 0;
            localList.push(...prunedList);
          }

          if (hasChanges) {
            this.ordersCache = localList;
            localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(localList));

            const nowNotify = Date.now();
            newOrdersToNotify.forEach(no => {
              const orderAge = no.createdAt ? (nowNotify - Number(no.createdAt)) : 0;
              const isRecent = orderAge < 15 * 60 * 1000;
              if (isRecent && ((no.status || 'accepted') === 'accepted' || no.status === 'pending')) {
                this.notifyChange('orders', { action: 'new_order', order: no, source: 'supabase' });
              } else {
                this.notifyChange('orders', { action: 'status_updated', orderId: no.id, order: no, source: 'supabase' });
              }
            });

            updatedOrdersToNotify.forEach(({ order, prevStatus }) => {
              this.notifyChange('orders', { action: 'status_updated', orderId: order.id, order, prevStatus, source: 'supabase' });
            });
          }

          this.isSupabaseConnected = true;
        }
      } catch (e) {
        // Tables may not be created yet
      }
      return this.getOrders();
    })().finally(() => {
      this._isSyncingOrders = null;
      this._isSyncingOrderMode = null;
      this._isSyncingIncludeUnsettled = false;
      if (this._pendingHistoryResync) {
        if (!this._pendingHistoryResyncPromise) {
          this._pendingHistoryResync = false;
          this.syncOrdersFromSupabase(true, { mode: 'history' });
        }
      } else if (this._pendingUnsettledResync) {
        if (!this._pendingUnsettledResyncPromise) {
          const useBypass = Boolean(this._pendingUnsettledBypass);
          this._pendingUnsettledResync = false;
          this._pendingUnsettledBypass = false;
          this.syncOrdersFromSupabase(true, {
            mode: 'recent',
            includeUnsettled: true,
            bypassUnsettledCache: useBypass
          });
        }
      } else if (this._pendingOrdersResync) {
        this._pendingOrdersResync = false;
        this.syncOrdersFromSupabase(true);
      }
    });

    return this._isSyncingOrders;
  }

  setupRealtime() {
    if (this.isRiderOnBreakIdle()) {
      this.teardownRealtime();
      return;
    }
    if (this.isSubscribingRealtime) return;
    this.isSubscribingRealtime = true;

    try {
      if (this.realtimeChannel) {
        try {
          supabase.removeChannel(this.realtimeChannel);
        } catch {}
        this.realtimeChannel = null;
      }

      let _ordersDebounceTimer = null;
      let _dishesDebounceTimer = null;
      let _categoriesDebounceTimer = null;
      let _settingsDebounceTimer = null;

      const channelName = `quickbite-realtime-${this.portalType}-${Math.random().toString(36).slice(2, 7)}`;
      const channel = supabase
        .channel(channelName)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'categories' }, () => {
          if (Date.now() < (this._muteCategoriesRealtimeUntil || 0)) return;
          if (_categoriesDebounceTimer) clearTimeout(_categoriesDebounceTimer);
          _categoriesDebounceTimer = setTimeout(() => {
            this._publicMenuBundleCache = null;
            this._publicMenuBundleCachedAt = 0;
            this._forceFreshPublicMenuOnce = true;
            this.syncCategoriesFromSupabase(true);
          }, 500);
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'dishes' }, () => {
          if (Date.now() < (this._muteDishesRealtimeUntil || 0)) return;
          if (_dishesDebounceTimer) clearTimeout(_dishesDebounceTimer);
          _dishesDebounceTimer = setTimeout(() => {
            this._publicMenuBundleCache = null;
            this._publicMenuBundleCachedAt = 0;
            this._forceFreshPublicMenuOnce = true;
            this.syncDishesFromSupabase(true);
          }, 500);
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, (payload) => {
          if (payload && (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') && payload.new) {
            this.handleRealtimeOrderDelta(payload);
          }
          if (_ordersDebounceTimer) clearTimeout(_ordersDebounceTimer);
          _ordersDebounceTimer = setTimeout(() => {
            if (this.portalType === 'admin' || this.portalType === 'delivery' || this.portalType === 'owner') {
              if (this.isStaffAuthorized()) {
                this.syncOrdersFromSupabase(true);
              }
            } else {
              this.syncCustomerActiveOrders(true);
            }
          }, 400);
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'store_settings' }, (payload) => {
          if (payload && payload.new && payload.new.id === 'category_images') {
            this.syncCategoryImagesFromSupabase().then(() => {
              this.notifyChange('categories');
            });
          } else if (payload && payload.new && (payload.new.id === 'restaurant_config' || payload.new.id === 'main_settings')) {
            const raw = payload.new.settings;
            if (raw && typeof raw === 'object' && Object.keys(raw).length > 0) {
              const phone = raw.restaurantPhone || raw.helpline || DEFAULT_SETTINGS.restaurantPhone;
              const existingPayoutCfg = this._getStoredLivePayoutConfig();
              const effectivePayoutCfg = this._mergePayoutConfigLayers(existingPayoutCfg, raw.payoutConfig);
              const merged = {
                ...DEFAULT_SETTINGS,
                ...raw,
                ...(this._isMeaningfulPayoutConfig(effectivePayoutCfg) ? { payoutConfig: effectivePayoutCfg } : {}),
                restaurantPhone: phone,
                helpline: phone
              };
              if (merged.offerTitle && (merged.offerTitle.includes('SMM') || merged.offerTitle.includes('Cryspy'))) {
                merged.offerTitle = merged.offerTitle.replace(/SMM Taj|SMM/gi, 'Savera');
              }
              if (typeof raw.directDispatchOnPrep !== 'undefined') {
                this._directDispatchOnPrep = Boolean(raw.directDispatchOnPrep);
              }
              localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(merged));
              if (typeof this.refreshDishesEffectiveStock === 'function') {
                this.refreshDishesEffectiveStock(merged);
              }
              if (this._isMeaningfulPayoutConfig(effectivePayoutCfg)) {
                this._cachedLivePayoutConfig = effectivePayoutCfg;
                try {
                  localStorage.setItem('quickbite_payout_config', JSON.stringify(effectivePayoutCfg));
                  const effectiveKmRate = raw.kmPayoutRate || effectivePayoutCfg?.flatLinear?.ratePerKm;
                  if (effectiveKmRate) {
                    localStorage.setItem('quickbite_owner_km_rate', String(effectiveKmRate));
                  }
                } catch {}
                if (this._isMeaningfulPayoutConfig(raw.payoutConfig)) {
                  this.notifyChange('payout_config_updated', effectivePayoutCfg);
                  this.notifyChange('km_rate_updated', { rate: raw.kmPayoutRate || effectivePayoutCfg?.flatLinear?.ratePerKm });
                }
              }
              this.notifyChange('settings', { settings: merged, source: 'realtime' });
              this._lastSettingsSyncTime = Date.now();
            } else {
              if (_settingsDebounceTimer) clearTimeout(_settingsDebounceTimer);
              _settingsDebounceTimer = setTimeout(() => this.syncSettingsFromSupabase(true), 150);
            }
          } else {
            if (_settingsDebounceTimer) clearTimeout(_settingsDebounceTimer);
            _settingsDebounceTimer = setTimeout(() => this.syncSettingsFromSupabase(true), 500);
          }
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'user_addresses' }, () => {
          this.notifyChange('addresses');
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'riders' }, () => {
          if (this.portalType === 'admin' || this.portalType === 'delivery' || this.portalType === 'owner') {
            this.syncRidersFromSupabase(true);
          }
        });

      channel.subscribe((status, err) => {
        this.isSubscribingRealtime = false;
        if (status === 'SUBSCRIBED') {
          this.isSupabaseConnected = true;
          console.log('[DataService] Supabase Realtime connected successfully.');
          this.syncOfflinePendingOrders();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          console.warn('[DataService] Supabase Realtime channel error:', status, err);
          if (this.isRiderOnBreakIdle()) {
            this.teardownRealtime();
            return;
          }
          const scheduleRetry = () => {
            if (this.isRiderOnBreakIdle()) {
              this.teardownRealtime();
              return;
            }
            if (this._realtimeRetryTimer) clearTimeout(this._realtimeRetryTimer);
            this._realtimeRetryTimer = setTimeout(() => {
              if (this.isRiderOnBreakIdle()) {
                this.teardownRealtime();
                return;
              }
              if (typeof document !== 'undefined' && document.hidden) {
                scheduleRetry();
                return;
              }
              this.setupRealtime();
            }, 5000);
            if (this._realtimeRetryTimer && typeof this._realtimeRetryTimer.unref === 'function') {
              this._realtimeRetryTimer.unref();
            }
          };
          scheduleRetry();
        }
      });

      this.realtimeChannel = channel;

      // Shared Cross-Device Kitchen Broadcast Channel (Instant Stop Alarm across 2 or more devices)
      if (this.sharedBroadcastChannel) {
        try {
          supabase.removeChannel(this.sharedBroadcastChannel);
        } catch {}
        this.sharedBroadcastChannel = null;
      }

      this.sharedBroadcastChannel = supabase.channel('quickbite-kitchen-broadcast', {
        config: { broadcast: { self: false } }
      });

      this.sharedBroadcastChannel
        .on('broadcast', { event: 'new_order' }, (event) => {
          if (this.portalType === 'customer' || !this.isStaffAuthorized()) return;
          const payload = event?.payload || {};
          const order = payload.order;
          if (!order || !order.id) return;
          console.log('[Supabase Realtime] Received instant cross-device new_order broadcast:', order.id);

          const orders = this.getOrders();
          const norm = (id) => String(id || '').trim().replace(/^#/, '');
          const targetNorm = norm(order.id);
          const existingIdx = orders.findIndex(o => o && norm(o.id) === targetNorm);

          // Security Hardening: Never allow unauthenticated broadcast to overwrite existing verified orders
          if (existingIdx !== -1) {
            return;
          }
          if (this.portalType === 'delivery' && this.isOrderHiddenByRiderTestingMode(order)) {
            return;
          }

          let isPlacedOnThisDevice = false;
          try {
            const myIds = JSON.parse(localStorage.getItem('quickbite_my_order_ids') || '[]');
            isPlacedOnThisDevice = Array.isArray(myIds) && myIds.some(id => norm(id) === targetNorm);
          } catch {}
          const staffOrder = (this.portalType !== 'customer' && !isPlacedOnThisDevice)
            ? { ...order, _staffSynced: true, trackingToken: null }
            : order;

          orders.unshift(staffOrder);
          this.ordersCache = orders;
          try {
            localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(orders));
          } catch {}
          this.notifyChange('orders', {
            action: 'new_order',
            order: staffOrder,
            source: 'supabase_broadcast',
            timestamp: payload.timestamp || Date.now()
          });
        })
        .on('broadcast', { event: 'stop_alarm' }, (event) => {
          if (this.portalType === 'customer' || !this.isStaffAuthorized()) return;
          const payload = event?.payload || {};
          console.log('[Supabase Realtime] Received cross-device stop_alarm broadcast:', payload);
          // 1. Immediately acknowledge orders locally so subsequent scans never re-trigger alarm
          try {
            const orders = this.getOrders();
            let changed = false;
            const targetIds = Array.isArray(payload.orderIds) && payload.orderIds.length > 0
              ? payload.orderIds
              : orders.filter(o => (o.status === 'accepted' || o.status === 'pending') && !o.alarmAcknowledged).map(o => o.id);

            const normId = (val) => String(val || '').trim().replace(/^#/, '');
            targetIds.forEach(id => {
              const cleanTarget = normId(id);
              const o = orders.find(ord => ord && normId(ord.id) === cleanTarget);
              if (o && !o.alarmAcknowledged) {
                o.alarmAcknowledged = true;
                o.alarmStoppedAt = payload.timestamp || Date.now();
                changed = true;
              }
            });
            if (changed) {
              this.saveOrders(orders, { action: 'alarm_acknowledged_remote' });
            }
          } catch (err) {
            console.warn('[DataService] Error acknowledging orders locally on remote broadcast:', err);
          }

          // 2. Dispatch event to silence UI & Audio immediately
          this.notifyChange('kitchen_alarm', {
            action: 'stop_alarm',
            source: 'supabase_broadcast',
            timestamp: payload.timestamp || Date.now(),
            orderId: payload.orderId || null,
            orderIds: payload.orderIds || [],
            partial: Boolean(payload.partial)
          });
        })
        .on('broadcast', { event: 'settings_updated' }, (event) => {
          const payload = event?.payload || {};
          console.log('[Supabase Realtime] Received cross-device settings_updated broadcast notification');
          // Security Hardening: Fetch authoritative settings from backend rather than blindly trusting unauthenticated broadcast payload
          this.syncSettingsFromSupabase(true).catch(err => {
            console.warn('[DataService] Error syncing authoritative settings after broadcast:', err);
          });
          // Resilient follow-up pass (600ms) to ensure DB replication / edge visibility lag is cleanly caught
          setTimeout(() => {
            this.syncSettingsFromSupabase(true).catch(() => {});
          }, 600);
        })
        .on('broadcast', { event: 'order_status_updated' }, (event) => {
          const payload = event?.payload || {};
          if (payload.orderId && payload.status) {
            const orders = this.getOrders();
            const norm = (id) => String(id || '').trim().replace(/^#/, '');
            const targetNorm = norm(payload.orderId);
            const idx = orders.findIndex(o => o && norm(o.id) === targetNorm);
            if (idx !== -1) {
              const prevStatus = orders[idx].status;
              orders[idx].status = payload.status;
              orders[idx].statusLabel = payload.statusLabel || STATUS_TO_LABEL_MAP[payload.status] || orders[idx].statusLabel;
              orders[idx].stepIndex = payload.stepIndex !== undefined ? payload.stepIndex : (STATUS_TO_STEP_INDEX[payload.status] ?? orders[idx].stepIndex);
              orders[idx].eta = payload.eta || orders[idx].eta;
              // Security Hardening: Never allow unauthenticated broadcast to mutate financial, total, or payment invariants
              if (payload.order && typeof payload.order === 'object') {
                const safeAllowedProps = ['status', 'statusLabel', 'stepIndex', 'eta', 'cancellationReason', 'deliveredAt', 'assignedRiderPin', 'assignedRiderName', 'assignedRiderPhone', 'assignedRiderVehicle', 'riderPickupStage', 'pickedUpAt', 'riderAssignedAt', 'readyAt', 'lastReleasedAt', 'waitingStartedAt', 'riderWaitingAtDoorstep'];
                for (const key of safeAllowedProps) {
                  if (payload.order[key] !== undefined) orders[idx][key] = payload.order[key];
                }
                const incomingDetails = payload.order.addressDetails || payload.order.address_details;
                if (payload.order.riderPickupStage !== undefined || (incomingDetails && (incomingDetails.riderLat !== undefined || incomingDetails.riderLng !== undefined || incomingDetails.readyAt !== undefined || incomingDetails.lastReleasedAt !== undefined))) {
                  orders[idx].addressDetails = {
                    ...(orders[idx].addressDetails || {}),
                    ...(payload.order.riderPickupStage !== undefined ? { riderPickupStage: payload.order.riderPickupStage } : {}),
                    ...(incomingDetails?.riderLat !== undefined ? { riderLat: Number(incomingDetails.riderLat) } : {}),
                    ...(incomingDetails?.riderLng !== undefined ? { riderLng: Number(incomingDetails.riderLng) } : {}),
                    ...(incomingDetails?.readyAt !== undefined ? { readyAt: Number(incomingDetails.readyAt) } : {}),
                    ...(incomingDetails?.lastReleasedAt !== undefined ? { lastReleasedAt: Number(incomingDetails.lastReleasedAt) } : {})
                  };
                }
              }
              if (payload.action === 'rider_dropped' || payload.action === 'rider_released') {
                const broadcastReleaseTs = Number(payload.lastReleasedAt || payload.order?.lastReleasedAt || payload.order?.addressDetails?.lastReleasedAt || payload.timestamp || Date.now());
                delete orders[idx]._optimisticTimestamp;
                delete orders[idx].pendingStatusSync;
                orders[idx].assignedRiderPin = null;
                orders[idx].assignedRiderName = null;
                orders[idx].assignedRiderPhone = null;
                orders[idx].assignedRiderVehicle = null;
                orders[idx].riderAssignedAt = null;
                orders[idx].riderPickupStage = null;
                orders[idx].pickedUpAt = null;
                orders[idx].waitingStartedAt = null;
                orders[idx].riderWaitingAtDoorstep = false;
                orders[idx].lastReleasedAt = broadcastReleaseTs;
                if (orders[idx].addressDetails && typeof orders[idx].addressDetails === 'object') {
                  delete orders[idx].addressDetails.riderPickupStage;
                  delete orders[idx].addressDetails.riderAssignedAt;
                  delete orders[idx].addressDetails.pickedUpAt;
                  delete orders[idx].addressDetails.waitingStartedAt;
                  orders[idx].addressDetails.riderWaitingAtDoorstep = false;
                  orders[idx].addressDetails.lastReleasedAt = broadcastReleaseTs;
                }
                if (orders[idx].address_details && typeof orders[idx].address_details === 'object') {
                  delete orders[idx].address_details.riderPickupStage;
                  delete orders[idx].address_details.riderAssignedAt;
                  delete orders[idx].address_details.pickedUpAt;
                  delete orders[idx].address_details.waitingStartedAt;
                  orders[idx].address_details.riderWaitingAtDoorstep = false;
                  orders[idx].address_details.lastReleasedAt = broadcastReleaseTs;
                }
              }
              this.saveOrders(orders, { action: 'status_updated', orderId: payload.orderId, order: orders[idx], prevStatus, source: 'supabase_broadcast', timestamp: payload.timestamp || Date.now() });
            } else if ((payload.status === 'ready_for_pickup' || (payload.order && payload.order.status === 'ready_for_pickup')) && this.portalType !== 'customer' && this.isStaffAuthorized()) {
              // Eliminate discovery blindspot: sync immediately when an order becomes ready for pickup
              if (this.portalType === 'delivery' && this.isOrderHiddenByRiderTestingMode(payload.order || { assignedRiderPin: payload.assignedRiderPin })) {
                return;
              }
              this.syncOrdersFromSupabase(true).catch(() => {});
            }
          }
        })
        .on('broadcast', { event: 'rider_location' }, (event) => {
          const payload = event?.payload || {};
          if (payload.lat && payload.lng) {
            if (this.portalType === 'customer') {
              const myIds = new Set(this.getMyOrderIds().map(id => String(id || '').trim().replace(/^#/, '')));
              const targetIds = Array.isArray(payload.orderIds) && payload.orderIds.length > 0
                ? payload.orderIds
                : (payload.orderId ? [payload.orderId] : []);
              const isForMyOrder = targetIds.some(id => myIds.has(String(id || '').trim().replace(/^#/, '')));
              if (!isForMyOrder) return;
            }
            try {
              localStorage.setItem('quickbite_live_rider_location', JSON.stringify(payload));
              if (payload.orderId) {
                localStorage.setItem(`quickbite_rider_location_${payload.orderId}`, JSON.stringify(payload));
              }
              const targetIds = Array.isArray(payload.orderIds) && payload.orderIds.length > 0
                ? payload.orderIds
                : (payload.orderId ? [payload.orderId] : []);
              targetIds.forEach(id => {
                if (!id) return;
                const rawId = String(id).trim();
                const cleanId = rawId.replace(/^#/, '');
                localStorage.setItem(`quickbite_rider_location_${rawId}`, JSON.stringify(payload));
                localStorage.setItem(`quickbite_rider_location_${cleanId}`, JSON.stringify(payload));
                localStorage.setItem(`quickbite_rider_location_#${cleanId}`, JSON.stringify(payload));
              });
              if (payload.riderPin) {
                localStorage.setItem(`quickbite_rider_location_pin_${payload.riderPin}`, JSON.stringify(payload));
              }
              window.dispatchEvent(new CustomEvent('quickbite:rider_location', { detail: payload }));
            } catch {}
            this.notifyChange('rider_location', payload);
          }
        })
        .on('broadcast', { event: 'rider_waiting_doorstep' }, (event) => {
          const payload = event?.payload || {};
          if (payload.orderId) {
            const orders = this.getOrders();
            const norm = (id) => String(id || '').trim().replace(/^#/, '');
            const targetNorm = norm(payload.orderId);
            const idx = orders.findIndex(o => o && norm(o.id) === targetNorm);
            if (idx !== -1) {
              orders[idx].riderWaitingAtDoorstep = true;
              orders[idx].waitingStartedAt = payload.waitingStartedAt || Date.now();
              if (payload.riderPin) orders[idx].assignedRiderPin = payload.riderPin;
              this.saveOrders(orders, {
                action: 'rider_waiting_doorstep',
                orderId: orders[idx].id,
                order: orders[idx],
                waitingStartedAt: orders[idx].waitingStartedAt,
                source: 'supabase_broadcast',
                timestamp: Date.now()
              });
            }
          }
        })
        .on('broadcast', { event: 'order_payment_updated' }, (event) => {
          const payload = event?.payload || {};
          const incoming = payload.order || {};
          const rawOrdId = payload.orderId || incoming.id;
          if (!rawOrdId) return;
          const norm = (id) => String(id || '').trim().replace(/^#/, '');
          const targetNorm = norm(rawOrdId);
          const orders = this.getOrders();
          const idx = orders.findIndex(o => o && norm(o.id) === targetNorm);
          if (idx !== -1) {
            const wasPaid = Boolean(orders[idx].isPaidOnline || orders[idx].is_paid_online);
            const nextAddr = {
              ...(orders[idx].addressDetails || {}),
              ...(incoming.addressDetails || incoming.address_details || {}),
              ...(payload.paidMidDelivery ? { paidMidDelivery: true, paidMidDeliveryAt: Date.now() } : {})
            };
            orders[idx] = {
              ...orders[idx],
              paymentMethod: incoming.paymentMethod || incoming.payment_method || 'Online',
              paymentStatus: incoming.paymentStatus || incoming.payment_status || 'Paid',
              isPaidOnline: true,
              is_paid_online: true,
              doorstepUpi: Boolean(incoming.doorstepUpi ?? incoming.doorstep_upi ?? false),
              cashCollected: 0,
              cfOrderId: incoming.cfOrderId || incoming.cf_order_id || orders[idx].cfOrderId || null,
              cfPaymentId: incoming.cfPaymentId || incoming.cf_payment_id || orders[idx].cfPaymentId || null,
              cfPaymentStatus: 'SUCCESS',
              addressDetails: nextAddr,
              address_details: nextAddr
            };
            this.saveOrders(orders, {
              action: 'status_updated',
              orderId: orders[idx].id,
              order: orders[idx],
              prevStatus: orders[idx].status,
              paymentUpdated: !wasPaid,
              paidMidDelivery: Boolean(payload.paidMidDelivery || nextAddr.paidMidDelivery),
              source: 'supabase_broadcast',
              timestamp: Date.now()
            });
          }
          if (this.portalType !== 'customer' && this.isStaffAuthorized()) {
            this.syncOrdersFromSupabase(true).catch(() => {});
          }
        })
        .on('broadcast', { event: 'rider_waiting_cancelled' }, (event) => {
          const payload = event?.payload || {};
          if (payload.orderId) {
            const orders = this.getOrders();
            const norm = (id) => String(id || '').trim().replace(/^#/, '');
            const targetNorm = norm(payload.orderId);
            const idx = orders.findIndex(o => o && norm(o.id) === targetNorm);
            if (idx !== -1) {
              orders[idx].riderWaitingAtDoorstep = false;
              delete orders[idx].waitingStartedAt;
              if (orders[idx].cancellationReason && orders[idx].cancellationReason.startsWith('[DOORSTEP_WAIT]')) {
                orders[idx].cancellationReason = null;
              }
              this.saveOrders(orders, {
                action: 'rider_waiting_cancelled',
                orderId: orders[idx].id,
                order: orders[idx],
                source: 'supabase_broadcast',
                timestamp: Date.now()
              });
            }
            try {
              const cleanId = String(payload.orderId).replace(/^#/, '');
              localStorage.removeItem(`quickbite_cnr_start_${cleanId}`);
            } catch {}
            this.notifyChange('rider_waiting_cancelled', payload);
          }
        })
        .on('broadcast', { event: 'payout_paid' }, (event) => {
          if (this.portalType === 'customer' || !this.isStaffAuthorized()) return;
          const payload = event?.payload || {};
          if (payload.riderPin) {
            const cleanPin = String(payload.riderPin).trim();
            const riders = this.getRiders();
            const idx = riders.findIndex(r => String(r.pin || '').trim() === cleanPin);
            if (idx >= 0) {
              riders[idx].payoutPaidAt = payload.paidAt || Date.now();
              riders[idx].payoutAmountPaid = Number(payload.amount) || 0;
              if (payload.method) {
                riders[idx].payoutMethodPref = payload.method;
                riders[idx].lastPayoutMethod = payload.method;
              }
              if (payload.utr !== undefined) {
                riders[idx].lastPayoutRef = payload.utr || null;
              }
              this.saveRiders(riders);
            }
            try {
              localStorage.setItem(`quickbite_rider_payout_paid_${cleanPin}`, JSON.stringify({
                paidAt: payload.paidAt || Date.now(),
                amount: payload.amount,
                method: payload.method || riders[idx]?.lastPayoutMethod || 'cash',
                utr: payload.utr || null
              }));
            } catch {}
            this.notifyChange('payout_paid', payload);
          }
        })
        .on('broadcast', { event: 'cash_settled' }, (event) => {
          if (this.portalType === 'customer' || !this.isStaffAuthorized()) return;
          const payload = event?.payload || {};
          if (payload.riderPin) {
            const cleanPin = String(payload.riderPin).trim();
            const riders = this.getRiders();
            const idx = riders.findIndex(r => String(r.pin || '').trim() === cleanPin);
            if (idx >= 0) {
              riders[idx].cashSettledAt = payload.settledAt || Date.now();
              riders[idx].cashHandoverStatus = 'taken';
              riders[idx].cashHandoverAmount = 0;
              this.saveRiders(riders);
            }
            this.notifyChange('cash_settled', payload);
          }
        })
        .on('broadcast', { event: 'cash_handover_requested' }, (event) => {
          if (this.portalType === 'customer' || !this.isStaffAuthorized()) return;
          const payload = event?.payload || {};
          if (payload.riderPin) {
            const cleanPin = String(payload.riderPin).trim();
            const riders = this.getRiders();
            const idx = riders.findIndex(r => String(r.pin || '').trim() === cleanPin);
            let riderName = payload.riderName || payload.rider?.name || '';
            if (idx >= 0) {
              riderName = riderName || riders[idx].name || '';
              riders[idx].cashHandoverStatus = 'pending_owner_approval';
              riders[idx].cashHandoverAmount = Number(payload.amount) || 0;
              riders[idx].cashHandoverRequestedAt = payload.requestedAt || Date.now();
              this.saveRiders(riders);
            }
            this.notifyChange('cash_handover_requested', {
              riderPin: cleanPin,
              riderName,
              amount: Number(payload.amount) || 0,
              requestedAt: payload.requestedAt || Date.now(),
              source: 'supabase_broadcast'
            });
          }
        })
        .on('broadcast', { event: 'rider_duty_updated' }, (event) => {
          if (this.portalType === 'customer' || !this.isStaffAuthorized()) return;
          const payload = event?.payload || {};
          const nextStatus = payload.status === 'offline' ? 'offline' : (payload.status === 'online' ? 'online' : null);
          const targetId = String(payload.riderId || '').trim();
          if (!nextStatus || !targetId) return;
          if (!this._lastRemoteDutyUpdates) this._lastRemoteDutyUpdates = new Map();
          this._lastRemoteDutyUpdates.set(targetId, { status: nextStatus, ts: Date.now() });
          try {
            const riders = this.getRiders();
            const idx = riders.findIndex(r => r && (String(r.id || '').trim() === targetId || (r.pin && `rider-${String(r.pin).trim()}` === targetId)));
            if (idx >= 0 && riders[idx].status !== 'inactive') {
              riders[idx] = { ...riders[idx], status: nextStatus };
              this.ridersCache = riders;
              try {
                const hasMasked = riders.some(x => x && x.pin_masked);
                if (!hasMasked) {
                  localStorage.setItem('quickbite_riders', JSON.stringify(riders));
                }
              } catch {}
              this.notifyChange('riders', {
                action: 'rider_duty_updated',
                riderId: targetId,
                status: nextStatus,
                source: 'supabase_broadcast'
              });
            }
          } catch {}
          this.syncRidersFromSupabase(true).catch(() => {});
        })
        .on('broadcast', { event: 'payout_config_updated' }, (event) => {
          if (this.portalType === 'customer' || !this.isStaffAuthorized()) return;
          const payload = event?.payload || {};
          if (payload.payoutConfig && typeof payload.payoutConfig === 'object') {
            try {
              localStorage.setItem('quickbite_payout_config', JSON.stringify(payload.payoutConfig));
              if (payload.kmPayoutRate) {
                localStorage.setItem('quickbite_owner_km_rate', String(payload.kmPayoutRate));
              }
              const current = this.getSettings();
              const updated = {
                ...current,
                payoutConfig: payload.payoutConfig,
                kmPayoutRate: payload.kmPayoutRate || payload.payoutConfig?.flatLinear?.ratePerKm || current.kmPayoutRate
              };
              localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(updated));
            } catch {}
            this.notifyChange('payout_config_updated', payload.payoutConfig);
            this.notifyChange('km_rate_updated', { rate: payload.kmPayoutRate || payload.payoutConfig?.flatLinear?.ratePerKm });
          }
        })
        .on('broadcast', { event: 'cod_blocks_updated' }, () => {
          if ((this.portalType === 'admin' || this.portalType === 'owner') && this.isStaffAuthorized()) {
            this.syncCodBlocksFromSupabase(true).catch(() => {});
          }
        })
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            console.log('[DataService] Kitchen cross-device broadcast channel connected.');
          }
        });
    } catch (err) {
      this.isSubscribingRealtime = false;
      console.warn('[QuickBite] Realtime subscription skipped:', err);
    }
  }

  handleRealtimeOrderDelta(payload) {
    if (!payload || !payload.new || !payload.new.id) return;
    try {
      const remote = payload.new;
      const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
      const remoteCleanId = normalizeId(remote.id);
      const orders = this.getOrders();
      const localIdx = orders.findIndex(o => o && normalizeId(o.id) === remoteCleanId);
      const local = localIdx !== -1 ? orders[localIdx] : null;

      // Unpaid pending_payment drafts must never leak into local ordersCache or trigger spurious events
      if (remote.status === 'pending_payment' && localIdx === -1) {
        return;
      }

      const isStaffDeltaContext = this.portalType !== 'customer';
      let isPlacedCustomerOrderDelta = false;
      if (isStaffDeltaContext && typeof localStorage !== 'undefined') {
        try {
          const myIds = JSON.parse(localStorage.getItem('quickbite_my_order_ids') || '[]');
          isPlacedCustomerOrderDelta = Array.isArray(myIds) && myIds.some(id => normalizeId(id) === remoteCleanId);
        } catch {}
      }
      const isStaffDeltaOrder = Boolean(local?._staffSynced || (isStaffDeltaContext && localIdx === -1 && !isPlacedCustomerOrderDelta));

      if (this.portalType === 'admin' || this.portalType === 'delivery' || this.portalType === 'owner') {
        if (!this.isStaffAuthorized()) return;
      } else {
        if (localIdx === -1) {
          let userId = null, email = null, phone = null;
          try {
            const ctx = JSON.parse(localStorage.getItem('quickbite_active_user_context') || '{}');
            userId = ctx.id; email = ctx.email; phone = ctx.phone;
          } catch {}
          if (!this.isOrderForCustomer(remote, userId, email, phone)) return;
        }
      }

      const remoteRank = remote.status && ORDER_STATUS_RANKS[remote.status] !== undefined ? ORDER_STATUS_RANKS[remote.status] : -1;
      const localRank = local?.status && ORDER_STATUS_RANKS[local.status] !== undefined ? ORDER_STATUS_RANKS[local.status] : -1;
      const isOptimistic = Boolean(local?._optimisticTimestamp && (Date.now() - local._optimisticTimestamp < 15000));
      const hasPendingStatus = Boolean(local?.pendingStatusSync);

      const isStaffLocalCancel = local?.cancelledBy === 'admin' || local?.cancelledBy === 'owner';
      if (hasPendingStatus) {
        if (local?.status === 'cancelled') {
          if (remote.status === 'cancelled') {
            if (local) delete local.pendingStatusSync;
          } else if (isStaffLocalCancel
            ? ['delivered', 'undelivered'].includes(remote.status)
            : ['cooking', 'ready_for_pickup', 'on_the_way', 'delivered'].includes(remote.status)) {
            if (local) delete local.pendingStatusSync;
          }
        } else if (remoteRank >= localRank) {
          if (local) delete local.pendingStatusSync;
        }
      }

      const isStaleAcceptedRemote = local?.status === 'cancelled' && (
        remote.status === 'accepted' ||
        remote.status === 'pending' ||
        (isStaffLocalCancel && (remote.status === 'cooking' || remote.status === 'ready_for_pickup' || remote.status === 'on_the_way'))
      );
      const remoteWasReleased = Boolean(
        remote.status === 'ready_for_pickup' &&
        !remote.assigned_rider_pin &&
        Number(remote.address_details?.lastReleasedAt || 0) > Number(local?._optimisticTimestamp || 0)
      );
      const canOverride = (localRank > remoteRank || isStaleAcceptedRemote) && !remoteWasReleased;
      const preserveLocalStatus = ((hasPendingStatus || isOptimistic) && canOverride) && remote.status !== 'cancelled';

      const effectiveStatus = preserveLocalStatus ? local.status : (remote.status || local?.status || 'accepted');
      if (preserveLocalStatus && effectiveStatus !== remote.status) {
        this._lastOrdersSyncVersion = 0;
      }
      const effectiveStepIndex = (preserveLocalStatus && local && typeof local.stepIndex === 'number')
        ? local.stepIndex
        : (STATUS_TO_STEP_INDEX[effectiveStatus] !== undefined ? STATUS_TO_STEP_INDEX[effectiveStatus] : (typeof remote.step_index === 'number' ? remote.step_index : 0));
      const remotePickupStage = remote.address_details?.riderPickupStage ||
        (effectiveStatus === 'on_the_way' ? 'picked_up' : (remote.assigned_rider_pin && effectiveStatus === 'ready_for_pickup' ? 'going_to_restaurant' : null));
      const isRemoteGoingToStore = Boolean(
        remote.assigned_rider_pin &&
        remotePickupStage === 'going_to_restaurant' &&
        effectiveStatus !== 'on_the_way' && effectiveStatus !== 'delivered' && effectiveStatus !== 'undelivered' && effectiveStatus !== 'cancelled'
      );
      const effectiveStatusLabel = (preserveLocalStatus && local?.statusLabel)
        ? local.statusLabel
        : (isRemoteGoingToStore
          ? (remote.status_label || local?.statusLabel || 'Rider Going to Restaurant')
          : (STATUS_TO_LABEL_MAP[effectiveStatus] || remote.status_label || local?.statusLabel || 'Accepted'));
      const effectiveEta = (preserveLocalStatus && local?.eta) ? local.eta : (remote.eta || local?.eta || '20 - 30 Minutes');

      const rawAddrs = this.getAllAddressesRaw();
      const recoveredPhone = extractPhoneFromOrder(remote, rawAddrs) || local?.customerPhone || '';
      const digits = String(remote.id || '').replace(/\D/g, '');
      const fallbackPickupCode = digits.length >= 4 ? digits.slice(-4) : (digits || '1001');

      const hasDoorstepWaitTag = Boolean(
        remote.cancellation_reason &&
        String(remote.cancellation_reason).includes('[DOORSTEP_WAIT]') &&
        effectiveStatus === 'on_the_way'
      );
      const isWaitingAtDoorstep = effectiveStatus === 'on_the_way' && (
        hasDoorstepWaitTag ||
        (remote.address_details?.riderWaitingAtDoorstep !== undefined
          ? Boolean(remote.address_details.riderWaitingAtDoorstep)
          : (remote.cancellation_reason === undefined ? Boolean(local?.riderWaitingAtDoorstep) : false))
      );

      const isLocalCancelOverride = Boolean(preserveLocalStatus && effectiveStatus === 'cancelled');
      const deltaAddressDetails = isLocalCancelOverride
        ? resolveLocalCancelOverrideAddressDetails(remote.address_details, local)
        : (remote.address_details || local?.addressDetails || null);

      const mergedOrder = {
        ...(local || {}),
        id: remote.id || local?.id,
        createdAt: parseTimestampMs(remote.created_at) || local?.createdAt || Date.now(),
        updatedAt: parseTimestampMs(remote.updated_at) || Date.now(),
        userId: remote.user_id || local?.userId || null,
        customerName: remote.customer_name || local?.customerName || 'Online Guest',
        customerEmail: remote.customer_email || local?.customerEmail || '',
        customerPhone: remote.customer_phone || recoveredPhone || local?.customerPhone || '',
        phone: remote.customer_phone || recoveredPhone || local?.customerPhone || '',
        customer_phone: remote.customer_phone || recoveredPhone || local?.customerPhone || '',
        deliveryAddress: remote.delivery_address || local?.deliveryAddress || 'Express Delivery',
        stepIndex: effectiveStepIndex,
        status: effectiveStatus,
        statusLabel: effectiveStatusLabel,
        eta: effectiveEta,
        itemsSummary: remote.items_summary || local?.itemsSummary || '',
        items: remote.items || local?.items || [],
        total: remote.total || local?.total || '₹0',
        deliveryFee: remote.delivery_fee !== undefined && remote.delivery_fee !== null ? Number(remote.delivery_fee) : (remote.address_details?.deliveryFee !== undefined ? Number(remote.address_details.deliveryFee) : (local?.deliveryFee || 0)),
        packagingFee: remote.packaging_fee !== undefined && remote.packaging_fee !== null ? Number(remote.packaging_fee) : (remote.address_details?.packagingFee !== undefined ? Number(remote.address_details.packagingFee) : (local?.packagingFee || 0)),
        discount: remote.discount !== undefined && remote.discount !== null ? Number(remote.discount) : (remote.address_details?.discount !== undefined ? Number(remote.address_details.discount) : (local?.discount || 0)),
        distanceKm: remote.distance_km ?? remote.address_details?.distanceKm ?? remote.address_details?.distance_km ?? local?.distanceKm ?? null,
        claimedAt: remote.claimed_at ? parseTimestampMs(remote.claimed_at) : (local?.claimedAt || null),
        pickedUpAt: remote.address_details?.pickedUpAt ? parseTimestampMs(remote.address_details.pickedUpAt) : (['on_the_way', 'delivered', 'undelivered'].includes(effectiveStatus) ? (local?.pickedUpAt || null) : null),
        readyAt: (remote.ready_at ? parseTimestampMs(remote.ready_at) : null) || (remote.address_details?.readyAt ? parseTimestampMs(remote.address_details.readyAt) : null) || (['ready_for_pickup', 'on_the_way', 'delivered', 'undelivered'].includes(effectiveStatus) ? ((local?.readyAt ? parseTimestampMs(local.readyAt) : null) || (local?.addressDetails?.readyAt ? parseTimestampMs(local.addressDetails.readyAt) : null)) : null),
        lastReleasedAt: (remote.last_released_at ? parseTimestampMs(remote.last_released_at) : null) || (remote.address_details?.lastReleasedAt ? parseTimestampMs(remote.address_details.lastReleasedAt) : null) || (local?.lastReleasedAt ? parseTimestampMs(local.lastReleasedAt) : null) || (local?.addressDetails?.lastReleasedAt ? parseTimestampMs(local.addressDetails.lastReleasedAt) : null),
        deliveredAt: remote.delivered_at ? parseTimestampMs(remote.delivered_at) : (local?.deliveredAt || null),
        waitingStartedAt: isWaitingAtDoorstep
          ? (remote.address_details?.waitingStartedAt ? parseTimestampMs(remote.address_details.waitingStartedAt) : (local?.waitingStartedAt || Date.now()))
          : null,
        riderWaitingAtDoorstep: remote.address_details?.riderWaitingAtDoorstep !== undefined
          ? Boolean(effectiveStatus === 'on_the_way' && remote.address_details.riderWaitingAtDoorstep)
          : isWaitingAtDoorstep,
        safeDrop: remote.address_details?.safeDrop !== undefined ? Boolean(remote.address_details.safeDrop) : Boolean(local?.safeDrop),
        safeDropNote: remote.address_details?.safeDropNote || local?.safeDropNote || '',
        cashCollected: remote.cash_collected !== undefined && remote.cash_collected !== null ? Number(remote.cash_collected) : local?.cashCollected,
        isPaidOnline: Boolean(remote.is_paid_online ?? local?.isPaidOnline),
        is_paid_online: Boolean(remote.is_paid_online ?? local?.is_paid_online ?? local?.isPaidOnline),
        doorstepUpi: remote.is_paid_online === true ? Boolean(remote.doorstep_upi) : Boolean(remote.doorstep_upi ?? local?.doorstepUpi),
        paymentMethod: (remote.is_paid_online === true && !remote.doorstep_upi)
          ? (remote.payment_method || 'Online')
          : ((local?.doorstepUpi || remote.doorstep_upi) ? 'doorstep_upi' : (remote.payment_method || local?.paymentMethod || 'Cash on Delivery (COD)')),
        paymentStatus: remote.payment_status || local?.paymentStatus || 'Cash on Delivery',
        cfOrderId: remote.cf_order_id || local?.cfOrderId || null,
        cf_order_id: remote.cf_order_id || local?.cf_order_id || local?.cfOrderId || null,
        cfPaymentId: remote.cf_payment_id || local?.cfPaymentId || null,
        cf_payment_id: remote.cf_payment_id || local?.cf_payment_id || local?.cfPaymentId || null,
        cfPaymentStatus: isLocalCancelOverride
          ? (local?.cfPaymentStatus || local?.cf_payment_status || remote.cf_payment_status || null)
          : (remote.cf_payment_status || local?.cfPaymentStatus || null),
        cf_payment_status: isLocalCancelOverride
          ? (local?.cf_payment_status || local?.cfPaymentStatus || remote.cf_payment_status || null)
          : (remote.cf_payment_status || local?.cf_payment_status || local?.cfPaymentStatus || null),
        refundStatus: remote.address_details?.refund_status || (effectiveStatus === 'cancelled' ? (local?.refundStatus || null) : null),
        lat: remote.lat ? Number(remote.lat) : (local?.lat || local?.addressDetails?.lat || null),
        lng: remote.lng ? Number(remote.lng) : (local?.lng || local?.addressDetails?.lng || null),
        addressDetails: deltaAddressDetails,
        address_details: deltaAddressDetails,
        pickupCode: remote.pickup_code || local?.pickupCode || fallbackPickupCode,
        assignedRiderPin: isLocalCancelOverride
          ? null
          : (Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_pin')
            ? (remote.assigned_rider_pin || null)
            : (local?.assignedRiderPin || null)),
        assignedRiderName: isLocalCancelOverride
          ? null
          : (Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_name')
            ? (remote.assigned_rider_name || null)
            : (local?.assignedRiderName || null)),
        assignedRiderPhone: isLocalCancelOverride
          ? null
          : (Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_phone')
            ? (remote.assigned_rider_phone || null)
            : (local?.assignedRiderPhone || null)),
        assignedRiderVehicle: isLocalCancelOverride
          ? null
          : (Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_vehicle')
            ? (remote.assigned_rider_vehicle || null)
            : (local?.assignedRiderVehicle || null)),
        riderAssignedAt: isLocalCancelOverride
          ? null
          : (Object.prototype.hasOwnProperty.call(remote, 'rider_assigned_at')
            ? (remote.rider_assigned_at ? Number(remote.rider_assigned_at) : null)
            : (local?.riderAssignedAt || (local?.addressDetails?.riderAssignedAt ? Number(local.addressDetails.riderAssignedAt) : null))),
        riderPickupStage: isLocalCancelOverride ? null : (remotePickupStage || (effectiveStatus === 'on_the_way' ? 'picked_up' : null)),
        cancellationReason: remote.cancellation_reason !== undefined ? remote.cancellation_reason : (local?.cancellationReason || null),
        ...(isLocalCancelOverride ? { cancellationReason: local?.cancellationReason || remote.cancellation_reason || null } : {}),
        trackingToken: isStaffDeltaContext ? (local?.trackingToken || null) : (remote.tracking_token || local?.trackingToken || null),
        ...(isStaffDeltaOrder ? { _staffSynced: true } : {}),
        alarmAcknowledged: local?.alarmAcknowledged || false,
        alarmStoppedAt: local?.alarmStoppedAt || null,
        ...extractCornerOrderFields(remote, local)
      };

      if (localIdx !== -1) {
        if (this.portalType === 'delivery' && this.isOrderHiddenByRiderTestingMode(mergedOrder)) {
          orders.splice(localIdx, 1);
          this.ordersCache = orders;
          try { localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(orders)); } catch {}
          this.notifyChange('orders', { action: 'testing_mode_pruned', orderId: mergedOrder.id, source: 'supabase_delta' });
          return;
        }
        const prevStatus = local.status;
        const hasDiff = local.status !== effectiveStatus ||
                        local.eta !== effectiveEta ||
                        local.statusLabel !== effectiveStatusLabel ||
                        local.stepIndex !== effectiveStepIndex ||
                        local.assignedRiderPin !== mergedOrder.assignedRiderPin ||
                        local.riderPickupStage !== mergedOrder.riderPickupStage ||
                        local.riderWaitingAtDoorstep !== mergedOrder.riderWaitingAtDoorstep ||
                        local.paymentStatus !== mergedOrder.paymentStatus ||
                        local.paymentMethod !== mergedOrder.paymentMethod ||
                        local.isPaidOnline !== mergedOrder.isPaidOnline ||
                        local.doorstepUpi !== mergedOrder.doorstepUpi ||
                        local.cashCollected !== mergedOrder.cashCollected ||
                        Boolean(local.addressDetails?.paidMidDelivery) !== Boolean(mergedOrder.addressDetails?.paidMidDelivery) ||
                        local.cfPaymentStatus !== mergedOrder.cfPaymentStatus ||
                        (local.addressDetails?.refund_status || null) !== (mergedOrder.addressDetails?.refund_status || null) ||
                        (local.readyAt || null) !== (mergedOrder.readyAt || null) ||
                        (local.lastReleasedAt || null) !== (mergedOrder.lastReleasedAt || null) ||
                        JSON.stringify(local.cornerStatuses || null) !== JSON.stringify(mergedOrder.cornerStatuses || null) ||
                        JSON.stringify(local.settledCorners || {}) !== JSON.stringify(mergedOrder.settledCorners || {}) ||
                        local.orderScope !== mergedOrder.orderScope;
        orders[localIdx] = mergedOrder;
        this.ordersCache = orders;
        try { localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(orders)); } catch {}
        if (hasDiff) {
          const becameNewActiveOrder = prevStatus === 'pending_payment' && (effectiveStatus === 'accepted' || effectiveStatus === 'pending');
          this.notifyChange('orders', {
            action: becameNewActiveOrder ? 'new_order' : 'status_updated',
            orderId: mergedOrder.id,
            order: mergedOrder,
            prevStatus,
            source: 'supabase_delta'
          });
        }
      } else {
        if (this.portalType === 'delivery' && this.isOrderHiddenByRiderTestingMode(mergedOrder)) {
          return;
        }
        orders.unshift(mergedOrder);
        this.ordersCache = orders;
        try { localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(orders)); } catch {}
        const orderAge = mergedOrder.createdAt ? (Date.now() - Number(mergedOrder.createdAt)) : 0;
        if (orderAge < 15 * 60 * 1000 && (mergedOrder.status === 'accepted' || mergedOrder.status === 'pending')) {
          this.notifyChange('orders', { action: 'new_order', order: mergedOrder, source: 'supabase_delta' });
        } else {
          this.notifyChange('orders', { action: 'status_updated', orderId: mergedOrder.id, order: mergedOrder, source: 'supabase_delta' });
        }
      }
    } catch (deltaErr) {
      console.warn('[DataService] handleRealtimeOrderDelta error:', deltaErr);
    }
  }

  /**
   * Sync active orders relevant to this customer in real time.
   */
  /**
   * Automatically drain and synchronize queued offline orders to Supabase cloud database.
   */
  async syncOfflinePendingOrders() {
    if (this._isSyncingOfflineOrders) return this._isSyncingOfflineOrders;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (!supabase) return;

    let shouldResyncOrdersFromServer = false;
    this._isSyncingOfflineOrders = (async () => {
      try {
        const list = this.getOrders();
        const pendingOrders = list.filter(o => o && o.pendingRemoteSync === true);
        const pendingStatusOrders = list.filter(o => o && o.pendingStatusSync === true);
        if (pendingOrders.length === 0 && pendingStatusOrders.length === 0) return;

        let anySynced = false;
        const rejectedOfflineOrders = [];

        if (pendingOrders.length > 0) {
          console.log(`[DataService] Draining ${pendingOrders.length} pending offline orders to Supabase...`);
          for (const orderData of pendingOrders) {
          const cleanPayload = {
            id: orderData.id,
            created_at: Number(orderData.createdAt) || Date.now(),
            customer_name: orderData.customerName || 'Online Guest',
            customer_phone: orderData.customerPhone || orderData.phone || null,
            customer_email: orderData.customerEmail || null,
            user_id: orderData.userId || null,
            delivery_address: orderData.deliveryAddress || 'Express Delivery',
            pickup_code: orderData.pickupCode || null,
            payment_method: orderData.paymentMethod || 'Cash on Delivery (COD)',
            payment_status: orderData.paymentStatus || 'Cash on Delivery',
            step_index: typeof orderData.stepIndex === 'number' ? orderData.stepIndex : 0,
            status: orderData.status || 'accepted',
            status_label: orderData.statusLabel || 'Accepted',
            eta: orderData.eta || '25 - 35 Minutes',
            items_summary: orderData.itemsSummary || '',
            items: orderData.items || [],
            total: orderData.total || '₹0',
            subtotal: orderData.subtotal || orderData.total || '₹0',
            discount: orderData.discount || 0,
            delivery_fee: orderData.deliveryFee || 0,
            platform_fee: orderData.platformFee || 0,
            lat: (orderData.lat !== undefined && !isNaN(Number(orderData.lat))) ? Number(orderData.lat) : (orderData.addressDetails?.lat ? Number(orderData.addressDetails.lat) : null),
            lng: (orderData.lng !== undefined && !isNaN(Number(orderData.lng))) ? Number(orderData.lng) : (orderData.addressDetails?.lng ? Number(orderData.addressDetails.lng) : null),
            address_details: orderData.addressDetails || null,
            order_scope: orderData.orderScope || 'main_only',
            corner_statuses: orderData.cornerStatuses || null,
            pickup_location_type: orderData.pickupLocationType || 'savera_main',
            pickup_corner_id: orderData.pickupCornerId || null
          };

          try {
            let syncRes = null;
            let syncErr = null;
            try {
              syncRes = await this._orderAction('create_order', {
                order: cleanPayload,
                checkoutToken: orderData.checkoutSignature || orderData.checkoutToken || ''
              });
            } catch (err) {
              syncErr = err;
            }

            const isDuplicate = syncRes?.idempotent;

            if ((syncRes && syncRes.success) || isDuplicate) {
              console.log(`[DataService] Offline order ${orderData.id} successfully synced to Supabase.`);
              delete orderData.pendingRemoteSync;
              if (syncRes && syncRes.trackingToken) {
                orderData.trackingToken = syncRes.trackingToken;
                try {
                  const tokens = JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}');
                  tokens[orderData.id] = syncRes.trackingToken;
                  localStorage.setItem('quickbite_tracking_tokens', JSON.stringify(tokens));
                } catch {}
              }
              anySynced = true;

              try {
                if (this.sharedBroadcastChannel) {
                  this.sharedBroadcastChannel.send({
                    type: 'broadcast',
                    event: 'new_order',
                    payload: { order: orderData, timestamp: Date.now() }
                  }).catch(() => {});
                }
              } catch {}
            } else {
              console.warn(`[DataService] Failed to sync offline order ${orderData.id}:`, syncErr || syncRes);
              const statusCode = Number(syncErr?.status || syncErr?.statusCode || syncRes?.status || syncRes?.statusCode) || 0;
              const errMsgRaw = String(syncErr?.message || syncErr?.error || syncRes?.message || syncRes?.error || '').trim();
              const errMsgLower = errMsgRaw.toLowerCase();
              const isPermanentReject =
                statusCode === 400 ||
                statusCode === 401 ||
                statusCode === 403 ||
                statusCode === 409 ||
                errMsgLower.includes('expired');
              if (isPermanentReject) {
                console.warn(`[DataService] Offline order ${orderData.id} permanently rejected by server (${statusCode || 'expired'}). Marking cancelled.`);
                const cancelReason = errMsgRaw
                  ? `Order could not be confirmed online (${statusCode || 'expired'}): ${errMsgRaw}`
                  : `Order could not be confirmed online (${statusCode || 'rejected'})`;
                delete orderData.pendingRemoteSync;
                orderData.status = 'cancelled';
                orderData.statusLabel = 'Cancelled (Sync Failed)';
                orderData.stepIndex = -1;
                orderData.cancelledAt = Date.now();
                orderData.cancelledBy = 'system';
                orderData.cancellationReason = cancelReason;
                orderData.syncFailedReason = cancelReason;
                rejectedOfflineOrders.push({
                  id: orderData.id,
                  statusCode: statusCode || null,
                  reason: cancelReason
                });
                anySynced = true;
              } else if (errMsgLower.includes('fetch failed') || errMsgLower.includes('networkerror')) {
                break;
              }
            }
          } catch (err) {
            console.warn(`[DataService] Offline sync exception for ${orderData.id}:`, err);
            break;
          }
        }
        }

        if (pendingStatusOrders.length > 0) {
          console.log(`[DataService] Draining ${pendingStatusOrders.length} pending offline status updates...`);
          for (const orderData of pendingStatusOrders) {
            try {
              if (orderData.status === 'cancelled') {
                const tokens = (typeof localStorage !== 'undefined')
                  ? JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}')
                  : {};
                const cleanId = String(orderData.id || '').replace(/^#/, '');
                const trackingToken = orderData.trackingToken || tokens[orderData.id] || tokens[cleanId] || tokens[`#${cleanId}`];

                if (trackingToken && !orderData.trackingToken) {
                  orderData.trackingToken = trackingToken;
                }
                if (trackingToken && typeof localStorage !== 'undefined') {
                  try {
                    tokens[orderData.id] = trackingToken;
                    tokens[cleanId] = trackingToken;
                    localStorage.setItem('quickbite_tracking_tokens', JSON.stringify(tokens));
                  } catch {}
                }

                try {
                  const cancelRes = await this._orderAction('cancel_order', {
                    orderId: orderData.id,
                    trackingToken,
                    reason: orderData.cancellationReason || ((orderData.cancelledBy === 'admin' || orderData.cancelledBy === 'owner') ? 'Cancelled by restaurant management' : 'Cancelled by customer')
                  });

                  if (cancelRes && (cancelRes.success || cancelRes.order || cancelRes.idempotent)) {
                    delete orderData.pendingStatusSync;
                    if (cancelRes.order && typeof cancelRes.order === 'object') {
                      Object.assign(orderData, cancelRes.order);
                      if (cancelRes.order.address_details && typeof cancelRes.order.address_details === 'object') {
                        orderData.addressDetails = { ...(orderData.addressDetails || {}), ...cancelRes.order.address_details };
                        orderData.address_details = orderData.addressDetails;
                        if (cancelRes.order.address_details.refund_status) {
                          orderData.refundStatus = cancelRes.order.address_details.refund_status;
                        }
                      }
                      if (cancelRes.order.cf_payment_status) {
                        orderData.cfPaymentStatus = cancelRes.order.cf_payment_status;
                      }
                    }
                    anySynced = true;
                    console.log(`[DataService] Successfully synced offline cancellation for order ${orderData.id}`);
                  } else {
                    const errStr = String(cancelRes?.error || '').toLowerCase();
                    if (/cooking|preparation|cannot cancel|ready_for_pickup|on_the_way|delivered|undelivered/.test(errStr)) {
                      const resolvedState = resolveCancelRejectionFallback(errStr);
                      console.warn(`[DataService] Offline cancellation rejected for ${orderData.id} (status: ${resolvedState.status}):`, cancelRes?.error);
                      delete orderData.pendingStatusSync;
                      orderData.status = resolvedState.status;
                      orderData.statusLabel = resolvedState.statusLabel;
                      orderData.stepIndex = resolvedState.stepIndex;
                      delete orderData.cancellationReason;
                      delete orderData.cancelledAt;
                      if (orderData.cf_payment_status === 'REFUND_INITIATED' && !orderData.refundId && !orderData.address_details?.cf_refund_id) {
                        delete orderData.cf_payment_status;
                        delete orderData.cfPaymentStatus;
                      }
                      if (orderData.refundStatus === 'INITIATED') {
                        delete orderData.refundStatus;
                        delete orderData.refundMessage;
                      }
                      if (orderData.address_details?.refund_status === 'INITIATED' && !orderData.address_details?.refund_id) {
                        delete orderData.address_details.refund_status;
                        delete orderData.address_details.refund_initiated_at;
                        delete orderData.address_details.refund_message;
                      }
                      if (orderData.addressDetails?.refund_status === 'INITIATED' && !orderData.addressDetails?.refund_id) {
                        delete orderData.addressDetails.refund_status;
                        delete orderData.addressDetails.refund_initiated_at;
                        delete orderData.addressDetails.refund_message;
                      }
                      anySynced = true;
                    } else if (errStr.includes('forbidden') || errStr.includes('token')) {
                      console.warn(`[DataService] Offline cancellation rejected for ${orderData.id} due to invalid token:`, cancelRes?.error);
                      delete orderData.pendingStatusSync;
                      anySynced = true;
                    }
                  }
                } catch (actionErr) {
                  const errMsg = String(actionErr?.message || '').toLowerCase();
                  if (errMsg.includes('fetch failed') || errMsg.includes('networkerror') || errMsg.includes('network') || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
                    console.warn(`[DataService] Network unavailable while retrying cancellation for ${orderData.id}. Retaining pendingStatusSync.`);
                    break;
                  } else if (/cooking|preparation|cannot cancel|ready_for_pickup|on_the_way|delivered|undelivered/.test(errMsg)) {
                    const resolvedState = resolveCancelRejectionFallback(errMsg);
                    console.warn(`[DataService] Offline cancellation rejected for ${orderData.id} (status: ${resolvedState.status}):`, actionErr?.message);
                    delete orderData.pendingStatusSync;
                    orderData.status = resolvedState.status;
                    orderData.statusLabel = resolvedState.statusLabel;
                    orderData.stepIndex = resolvedState.stepIndex;
                    delete orderData.cancellationReason;
                    delete orderData.cancelledAt;
                    anySynced = true;
                  } else if (errMsg.includes('forbidden') || errMsg.includes('token')) {
                    delete orderData.pendingStatusSync;
                    anySynced = true;
                  } else {
                    console.warn(`[DataService] Error draining cancellation for ${orderData.id}:`, actionErr);
                  }
                }
              } else {
                const fullPayload = {
                  status: orderData.status,
                  step_index: typeof orderData.stepIndex === 'number' ? orderData.stepIndex : 0,
                  status_label: orderData.statusLabel || 'Accepted',
                  eta: orderData.eta || '20 - 30 Minutes'
                };
                if (orderData.cancellationReason) fullPayload.cancellation_reason = orderData.cancellationReason;
                if (orderData.deliveredAt) fullPayload.delivered_at = Number(orderData.deliveredAt);
                if (orderData.assignedRiderPin) fullPayload.assigned_rider_pin = orderData.assignedRiderPin;
                if (orderData.assignedRiderName) fullPayload.assigned_rider_name = orderData.assignedRiderName;
                if (orderData.assignedRiderPhone) fullPayload.assigned_rider_phone = orderData.assignedRiderPhone;
                if (orderData.paymentMethod) fullPayload.payment_method = orderData.paymentMethod;
                if (typeof orderData.isPaidOnline === 'boolean') fullPayload.is_paid_online = orderData.isPaidOnline;
                if (typeof orderData.doorstepUpi === 'boolean') fullPayload.doorstep_upi = orderData.doorstepUpi;
                if (typeof orderData.cashCollected === 'number' || typeof orderData.cash_collected === 'number') {
                  fullPayload.cash_collected = typeof orderData.cashCollected === 'number' ? orderData.cashCollected : orderData.cash_collected;
                }
                if (orderData.pickupCode) fullPayload.pickup_code = orderData.pickupCode;

                const cleanId = String(orderData.id || '').replace(/^#/, '');
                const hashId = `#${cleanId}`;

                let orderActionSuccess = false;
                let authoritativeRejection = false;
                try {
                  const pendingCoords = orderData._pendingSyncRiderCoords;
                  const hasPendingCoords = Boolean(
                    pendingCoords &&
                    Number.isFinite(Number(pendingCoords.riderLat)) &&
                    Number.isFinite(Number(pendingCoords.riderLng)) &&
                    !(Number(pendingCoords.riderLat) === 0 && Number(pendingCoords.riderLng) === 0)
                  );
                  const res = await this._orderAction('update_status', {
                    orderId: orderData.id,
                    status: orderData.status,
                    stepIndex: typeof orderData.stepIndex === 'number' ? orderData.stepIndex : 0,
                    statusLabel: orderData.statusLabel || 'Accepted',
                    eta: orderData.eta || '20 - 30 Minutes',
                    deliveredAt: orderData.deliveredAt ? Number(orderData.deliveredAt) : undefined,
                    cancellationReason: orderData.cancellationReason,
                    cashCollected: fullPayload.cash_collected,
                    paymentStatus: orderData.paymentStatus,
                    paymentMethod: fullPayload.payment_method,
                    assignedRiderPin: fullPayload.assigned_rider_pin,
                    pickupCode: fullPayload.pickup_code,
                    doorstepUpi: orderData.doorstepUpi,
                    isPaidOnline: orderData.isPaidOnline,
                    ...(hasPendingCoords ? {
                      riderLat: Number(pendingCoords.riderLat),
                      riderLng: Number(pendingCoords.riderLng)
                    } : {})
                  });
                  if (res && (res.success || res.order)) {
                    orderActionSuccess = true;
                    delete orderData.pendingStatusSync;
                    delete orderData._pendingSyncRiderCoords;
                    anySynced = true;
                  }
                } catch (actionErr) {
                  const errStatus = Number(actionErr?.status || actionErr?.data?.status || actionErr?.statusCode) || 0;
                  const errMsg = String(actionErr?.message || '').toLowerCase();
                  const isTerminalOrReversal =
                    errMsg.includes('cannot reverse') ||
                    errMsg.includes('reversal') ||
                    errMsg.includes('terminal') ||
                    errMsg.includes('illegal') ||
                    actionErr?.code === 'P0001' ||
                    actionErr?.code === '23514';
                  if ([400, 403, 404, 409].includes(errStatus) || isTerminalOrReversal) {
                    authoritativeRejection = true;
                    console.warn('[DataService] Authoritative rejection during pending status sync, discarding stale mutation:', actionErr?.message);
                    delete orderData.pendingStatusSync;
                    delete orderData._pendingSyncRiderCoords;
                    shouldResyncOrdersFromServer = true;
                    anySynced = true;
                  } else if (errMsg.includes('fetch failed') || errMsg.includes('networkerror') || errMsg.includes('network')) {
                    console.warn('[DataService] Network unavailable while retrying pending status for ' + orderData.id + '. Retaining pendingStatusSync.');
                    break;
                  } else {
                    console.warn('[DataService] Pending status sync via /api/order-action deferred (retaining pendingStatusSync):', actionErr?.message);
                  }
                }
              }
            } catch (statusErr) {
              console.warn(`[DataService] Failed to sync pending status for ${orderData.id}:`, statusErr);
            }
          }
        }

        if (anySynced) {
          const freshList = this.getOrders();
          freshList.forEach(freshOrder => {
            const synced = list.find(l => l && l.id === freshOrder.id);
            if (synced && !synced.pendingRemoteSync && freshOrder.pendingRemoteSync) {
              delete freshOrder.pendingRemoteSync;
              if (synced.trackingToken) freshOrder.trackingToken = synced.trackingToken;
              if (synced.status === 'cancelled' && synced.syncFailedReason) {
                freshOrder.status = 'cancelled';
                freshOrder.statusLabel = synced.statusLabel || 'Cancelled (Sync Failed)';
                freshOrder.stepIndex = -1;
                freshOrder.cancelledAt = synced.cancelledAt || Date.now();
                freshOrder.cancelledBy = synced.cancelledBy || 'system';
                freshOrder.cancellationReason = synced.cancellationReason || synced.syncFailedReason;
                freshOrder.syncFailedReason = synced.syncFailedReason;
              }
            }
            if (synced && !synced.pendingStatusSync && freshOrder.pendingStatusSync) {
              delete freshOrder.pendingStatusSync;
              delete freshOrder._pendingSyncRiderCoords;
              freshOrder.status = synced.status;
              freshOrder.statusLabel = synced.statusLabel;
              freshOrder.stepIndex = synced.stepIndex;
            }
          });
          this.saveOrders(freshList, { action: 'offline_orders_synced', timestamp: Date.now() });
          this.notifyChange('orders', { action: 'offline_orders_synced', rejectedOrders: rejectedOfflineOrders });
          if (rejectedOfflineOrders.length > 0 && typeof window !== 'undefined' && typeof window.showToast === 'function') {
            const summaryIds = rejectedOfflineOrders.map(r => r.id).join(', ');
            const firstReason = rejectedOfflineOrders[0]?.reason || 'Please place a fresh order.';
            try {
              window.showToast(`⚠️ Offline order ${summaryIds} could not be placed and was cancelled: ${firstReason}`, 'error', 6000);
            } catch {}
          }
        }
      } catch (e) {
        console.warn('[DataService] syncOfflinePendingOrders error:', e);
      } finally {
        this._isSyncingOfflineOrders = null;
      }
    })();

    await this._isSyncingOfflineOrders;
    if (shouldResyncOrdersFromServer) {
      if (!this._isSyncingOrders) {
        await this.syncOrdersFromSupabase(true).catch(() => {});
      } else {
        this._lastOrdersSyncVersion = 0;
        this._pendingOrdersResync = true;
      }
    }
  }

  async syncCustomerActiveOrders(force = false) {
    try {
      let userId = null;
      let email = null;
      let phone = null;

      // 1. Read from quickbite_active_user_context
      try {
        const ctxStr = localStorage.getItem('quickbite_active_user_context');
        if (ctxStr) {
          const ctx = JSON.parse(ctxStr);
          if (ctx) {
            userId = ctx.id || userId;
            email = ctx.email || email;
            phone = ctx.phone || phone;
          }
        }
      } catch {}

      // 2. Read from quickbite_custom_user or quickbite_current_user
      try {
        const userStr = localStorage.getItem('quickbite_custom_user') || localStorage.getItem('quickbite_current_user');
        if (userStr) {
          const u = JSON.parse(userStr);
          if (u) {
            userId = u.id || userId;
            email = u.email || email;
            phone = phone || u.phone || u.user_metadata?.phone || null;
          }
        }
      } catch {}

      // 3. Fallback to saved addresses
      if (!phone) {
        try {
          const addrs = this.getAllAddressesRaw();
          const def = addrs.find(a => a.isDefault) || addrs[0];
          if (def && def.phone) phone = def.phone;
        } catch {}
      }

      await this.syncCustomerOrdersFromSupabase(userId, email, phone, force);
    } catch (e) {
      console.warn('[DataService] syncCustomerActiveOrders error:', e);
    }
  }

  /**
   * Resilient live heartbeat: fallback synchronization when WebSocket drops.
   * Realtime WebSocket handles instantaneous live updates (<200ms latency).
   * Polling acts only as a gentle 60s fallback or reconnect buffer.
   */
  startLiveHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);

    // Admin portal: 10s fast heartbeat; Delivery, Owner & Corner portals: 15s active poll; Other portals: 120s fallback.
    const intervalMs = (this.portalType === 'admin')
      ? 10000
      : ((this.portalType === 'corner') ? 15000 : ((this.portalType === 'delivery' || this.portalType === 'owner') ? 15000 : 120000));

    this.heartbeatTimer = setInterval(async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (this.isRiderOnBreakIdle()) {
        if (this.realtimeChannel || this.sharedBroadcastChannel || this._realtimeRetryTimer) {
          this.teardownRealtime();
        }
        return;
      }

      try {
        if (this.portalType === 'admin' || this.portalType === 'delivery' || this.portalType === 'owner') {
          if (this.isStaffAuthorized()) {
            const isOpen = typeof this.isStoreOpen === 'function' ? this.isStoreOpen() : true;
            const orders = this.getOrders();
            const hasActiveOrders = Array.isArray(orders) && orders.some(
              o => o && !['delivered', 'cancelled', 'undelivered', 'pending_payment'].includes(o.status)
            );
            if (!isOpen && !hasActiveOrders && this.portalType !== 'owner') {
              if (this.portalType === 'admin') {
                await this.syncSettingsFromSupabase().catch(() => {});
              } else if (this.portalType === 'delivery' && (Date.now() - (this._lastClosedDeliverySettingsAt || 0) >= 300000)) {
                this._lastClosedDeliverySettingsAt = Date.now();
                await this.syncSettingsFromSupabase().catch(() => {});
              }
              return;
            }

            // Adaptive Delivery Heartbeat: if idle (no active assigned order) and realtime connected, poll at 30s instead of 15s
            if (this.portalType === 'delivery') {
              const activeRider = this.getActiveRider();
              const riderPin = activeRider?.pin ? String(activeRider.pin).trim() : null;
              const hasActiveAssignedOrder = Boolean(riderPin && Array.isArray(orders) && orders.some(o => {
                if (!o) return false;
                const assigned = String(o.assigned_rider_pin || o.assignedRiderPin || '').trim();
                return assigned === riderPin && ['accepted', 'cooking', 'ready_for_pickup', 'on_the_way'].includes(o.status);
              }));
              const isRealtimeHealthy = Boolean(this.realtimeChannel && (this.realtimeChannel.state === 'joined' || this.isSupabaseConnected));
              const nowPoll = Date.now();
              if (!hasActiveAssignedOrder && isRealtimeHealthy && (nowPoll - (this._lastIdleDeliveryPollAt || 0) < 30000)) {
                return;
              }
              this._lastIdleDeliveryPollAt = nowPoll;
            }

            // Admin, Delivery & Owner portals use force=true on heartbeat because Migration 08/12 RLS
            // blocks anon postgres_changes — this active poll replaces the broken realtime feed
            await this.syncOrdersFromSupabase(this.portalType === 'admin' || this.portalType === 'delivery' || this.portalType === 'owner');
            if (this.portalType === 'admin' || this.portalType === 'delivery' || this.portalType === 'owner') {
              await this.syncSettingsFromSupabase().catch(() => {});
              if (this.portalType === 'delivery') {
                await this.syncPendingRiderDutyStatus().catch(() => {});
              }
              await this.syncRidersFromSupabase().catch(() => {});
              if (!this._hasLoadedFullOrderHistory && !this._hasLoadedUnsettledSettlements && (
                (this.portalType === 'owner' && this.needsRiderSettlementHistory(this.getRiders())) ||
                (this.portalType === 'delivery' && this.needsRiderSettlementHistory(this.getActiveRider()))
              )) {
                await this.syncUnsettledSettlementOrders(true).catch(() => {});
              }
            }
          }
        } else {
          // Customer portal: only poll if customer currently has active orders (< 6 hours old)
          const orders = this.getOrders();
          const hasActiveOrders = orders.some(o => {
            if (!o || ['delivered', 'cancelled', 'undelivered', 'pending_payment'].includes(o.status)) return false;
            const ageMs = Date.now() - new Date(o.createdAt || o.created_at || 0).getTime();
            return isNaN(ageMs) || ageMs < 6 * 60 * 60 * 1000;
          });
          if (hasActiveOrders) {
            await this.syncCustomerActiveOrders();
          }
        }
      } catch (err) {}
    }, intervalMs);
    if (this.heartbeatTimer && typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }

    // Throttled sync on tab focus or visibility restore
    if (typeof document !== 'undefined') {
      const handleTabResume = () => {
        if (document.hidden) return;
        if (this.isRiderOnBreakIdle()) {
          if (this.realtimeChannel || this.sharedBroadcastChannel || this._realtimeRetryTimer) {
            this.teardownRealtime();
          }
          return;
        }
        const isOpen = typeof this.isStoreOpen === 'function' ? this.isStoreOpen() : true;
        const orders = this.getOrders();
        const hasActiveOrders = Array.isArray(orders) && orders.some(
          o => o && !['delivered', 'cancelled', 'undelivered', 'pending_payment'].includes(o.status)
        );
        const isRealtimeHealthy = this.realtimeChannel && this.realtimeChannel.state === 'joined';
        const isBroadcastHealthy = this.sharedBroadcastChannel && this.sharedBroadcastChannel.state === 'joined';
        if (!isRealtimeHealthy || !isBroadcastHealthy) {
          console.log('[DataService] Re-establishing Supabase Realtime channel on tab resume...');
          this.setupRealtime();
        }
        const now = Date.now();
        if (now - (this._lastSettingsSyncTime || 0) > 15000) {
          this.syncSettingsFromSupabase(true);
        }
        if (now - (this._lastCategoriesSyncTime || 0) > 300000) {
          this.syncCategoriesFromSupabase(true);
        }
        if (now - (this._lastDishesSyncTime || 0) > 300000) {
          this.syncDishesFromSupabase(true);
        }
        if (now - (this._lastCornersFetchAt || 0) > 180000) {
          this.fetchPublicCorners(true);
        }

        // If store is closed and no active orders exist, avoid polling orders on tab focus
        if (!isOpen && !hasActiveOrders) {
          return;
        }
        if (this.portalType === 'admin' || this.portalType === 'delivery' || this.portalType === 'owner') {
          if (this.isStaffAuthorized() && now - this._lastOrdersSyncTime > 15000) {
            this.syncOrdersFromSupabase();
          }
        } else {
          const hasCustomerActiveOrders = orders.some(o => {
            if (!o || ['delivered', 'cancelled', 'undelivered', 'pending_payment'].includes(o.status)) return false;
            const ageMs = now - new Date(o.createdAt || o.created_at || 0).getTime();
            return isNaN(ageMs) || ageMs < 6 * 60 * 60 * 1000;
          });
          if (hasCustomerActiveOrders && now - this._lastCustomerOrdersSyncTime > 15000) {
            this.syncCustomerActiveOrders();
          }
        }
      };

      document.addEventListener('visibilitychange', handleTabResume);
      window.addEventListener('focus', handleTabResume);
    }
  }

  /**
   * Retrieves order IDs placed by customer on this device,
   * merged with all token-backed orders in quickbite_tracking_tokens,
   * prioritizing active and newest orders so track_orders' 60-ID cap always covers live orders.
   */
  getMyOrderIds() {
    try {
      const stored = localStorage.getItem('quickbite_my_order_ids');
      const list = stored ? JSON.parse(stored) : [];
      const rawTokens = typeof localStorage !== 'undefined' ? localStorage.getItem('quickbite_tracking_tokens') : null;
      const tokens = rawTokens ? JSON.parse(rawTokens) : {};
      const norm = (id) => String(id || '').trim().replace(/^#/, '');
      const seenClean = new Set();
      const result = [];
      const pushUnique = (id) => {
        if (!id) return;
        const clean = norm(id);
        if (!clean || seenClean.has(clean)) return;
        seenClean.add(clean);
        result.push(id);
      };

      try {
        const localOrders = this.getOrders();
        if (Array.isArray(localOrders)) {
          const tokenCleanSet = new Set(Object.keys(tokens || {}).map(norm).filter(Boolean));
          const listCleanSet = new Set((Array.isArray(list) ? list : []).map(norm).filter(Boolean));
          localOrders
            .filter(o => o && o.id && !o._staffSynced && !['delivered', 'cancelled', 'undelivered'].includes(o.status))
            .forEach(o => {
              const clean = norm(o.id);
              if (listCleanSet.has(clean) || tokenCleanSet.has(clean)) {
                pushUnique(o.id);
              }
            });
        }
      } catch {}

      if (Array.isArray(list)) {
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i]) pushUnique(list[i]);
        }
      }

      if (tokens && typeof tokens === 'object') {
        const keys = Object.keys(tokens);
        for (let i = keys.length - 1; i >= 0; i--) {
          const orderId = keys[i];
          if (orderId && tokens[orderId]) pushUnique(orderId);
        }
      }
      return result;
    } catch {
      return [];
    }
  }

  /**
   * Securely sync only orders belonging to the authenticated customer.
   * Prevents leaking other customer names, phones, and addresses.
   */
  async _getAuthenticatedSupabaseSession() {
    if (!supabase?.auth || typeof supabase.auth.getSession !== 'function') return null;
    try {
      const res = await supabase.auth.getSession();
      const session = res?.data?.session || null;
      if (session?.access_token && session?.user?.id) {
        return session;
      }
    } catch {}
    return null;
  }

  async syncCustomerOrdersFromSupabase(userId = null, email = null, phone = null, force = false) {
    let sessionIds = this.getMyOrderIds();
    const authSession = await this._getAuthenticatedSupabaseSession();
    const customerAccessToken = authSession?.access_token || '';

    if (!userId && !email && !phone && !customerAccessToken && sessionIds.length === 0) return;

    if (!force && Date.now() - this._lastCustomerOrdersSyncTime < 6000) return;
    if (this._isSyncingCustomerOrders) {
      this._pendingCustomerOrdersResync = true;
      this._pendingCustomerSyncArgs = { userId, email, phone };
      return this._isSyncingCustomerOrders;
    }

    this._isSyncingCustomerOrders = (async () => {
      try {
        await this.syncOfflinePendingOrders();

        if (!customerAccessToken && sessionIds.length === 0) {
          if (this.portalType === 'customer' && typeof localStorage !== 'undefined') {
            const localList = this.getOrders();
            const nowMs = Date.now();
            const prunedUnverified = localList.filter(lo => {
              if (!lo || !lo.id) return false;
              if (!this.isOrderForCustomer(lo, userId, email, phone)) return true;
              if (lo.pendingRemoteSync) {
                return (nowMs - (Number(lo.createdAt) || 0)) < 24 * 60 * 60 * 1000;
              }
              const isTerminal = ['delivered', 'cancelled', 'undelivered'].includes(lo.status);
              if (isTerminal) return true;
              return (nowMs - (Number(lo.createdAt) || 0)) < 2 * 60 * 1000;
            });
            if (prunedUnverified.length !== localList.length) {
              this.ordersCache = prunedUnverified;
              try { localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(prunedUnverified)); } catch {}
              this.notifyChange('orders');
            }
          }
          return;
        }

        let data = null;
        let error = null;
        let trackedOrders = [];
        try {
          const tokens = (typeof localStorage !== 'undefined')
            ? JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}')
            : {};
          if ((sessionIds && sessionIds.length > 0) || customerAccessToken) {
            const trackRes = await this._orderAction('track_orders', {
              orderIds: sessionIds,
              trackingTokens: tokens,
              ...(customerAccessToken ? { accessToken: customerAccessToken } : {})
            });
            if (trackRes && Array.isArray(trackRes.orders)) {
              trackedOrders = trackRes.orders;
            }
          }
        } catch (trackErr) {
          error = trackErr;
        }

        const sbOrders = [];

        // Merge trackedOrders and authenticated sbOrders, deduplicating by normalized ID
        const mergedMap = new Map();
        trackedOrders.forEach(o => {
          if (o && o.id) mergedMap.set(String(o.id).replace(/^#/, ''), o);
        });
        sbOrders.forEach(o => {
          if (o && o.id) {
            const clean = String(o.id).replace(/^#/, '');
            if (!mergedMap.has(clean)) {
              mergedMap.set(clean, o);
            }
          }
        });

        if (mergedMap.size > 0) {
          data = Array.from(mergedMap.values());
        }
        // Never allow unpaid pending_payment drafts into local quickbite_orders cache
        if (Array.isArray(data)) {
          data = data.filter(o => o && o.status !== 'pending_payment');
        } else if (!error && trackedOrders.length === 0 && sbOrders.length === 0) {
          data = [];
        }

        if (!error && Array.isArray(data)) {
          this._lastCustomerOrdersSyncTime = Date.now();
        const localList = this.getOrders();
        const rawAddrs = this.getAllAddressesRaw();
        let changed = false;

        const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
        const remoteMap = new Map();
        const isTerminalStatus = (st) => ['delivered', 'cancelled', 'undelivered'].includes(String(st || '').toLowerCase());
        data.forEach(remote => {
          if (remote && remote.id) {
            remoteMap.set(normalizeId(remote.id), remote);
            const remoteIsTerminal = isTerminalStatus(remote.status);
            if (remote.tracking_token && !remoteIsTerminal) {
              try {
                const tokens = JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}');
                tokens[remote.id] = remote.tracking_token;
                localStorage.setItem('quickbite_tracking_tokens', JSON.stringify(tokens));
              } catch {}
            }
            if (!remoteIsTerminal) {
              try {
                const myIds = JSON.parse(localStorage.getItem('quickbite_my_order_ids') || '[]');
                if (!myIds.includes(remote.id)) {
                  myIds.push(remote.id);
                  localStorage.setItem('quickbite_my_order_ids', JSON.stringify(myIds));
                }
              } catch {}
            }
          }
        });

        const now = Date.now();

        // 1. Update matching local orders with remote status/metadata, and reconcile ghost local active orders
        localList.forEach(lo => {
          if (!lo || !this.isOrderForCustomer(lo, userId, email, phone)) return;

          const remote = remoteMap.get(normalizeId(lo.id));
          if (remote) {
            const recoveredPhone = extractPhoneFromOrder(remote, rawAddrs) || lo.customerPhone || remote.customer_phone || '';
            const isOptimisticLo = Boolean(lo?._optimisticTimestamp && (Date.now() - lo._optimisticTimestamp < 15000));
            const loRemoteRank = remote.status && ORDER_STATUS_RANKS[remote.status] !== undefined ? ORDER_STATUS_RANKS[remote.status] : -1;
            const loLocalRank = lo?.status && ORDER_STATUS_RANKS[lo.status] !== undefined ? ORDER_STATUS_RANKS[lo.status] : -1;
            const hasPendingStatusLo = Boolean(lo?.pendingStatusSync);

            if (hasPendingStatusLo) {
              if (lo?.status === 'cancelled') {
                if (remote.status === 'cancelled') {
                  delete lo.pendingStatusSync;
                } else if (['cooking', 'ready_for_pickup', 'on_the_way', 'delivered'].includes(remote.status)) {
                  delete lo.pendingStatusSync;
                }
              } else if (loRemoteRank >= loLocalRank) {
                delete lo.pendingStatusSync;
              }
            }

            const isStaleAcceptedRemoteLo = lo?.status === 'cancelled' && (remote.status === 'accepted' || remote.status === 'pending');
            const remoteWasReleasedLo = Boolean(
              remote.status === 'ready_for_pickup' &&
              !remote.assigned_rider_pin &&
              Number(remote.address_details?.lastReleasedAt || 0) > Number(lo?._optimisticTimestamp || 0)
            );
            const canOverrideLo = (loLocalRank > loRemoteRank || isStaleAcceptedRemoteLo) && !remoteWasReleasedLo;
            const preserveLo = ((hasPendingStatusLo || isOptimisticLo) && canOverrideLo) && remote.status !== 'cancelled';
            const effectiveStatus = preserveLo ? lo.status : (remote.status || lo.status);
            const effectiveStepIndex = (isOptimisticLo && loLocalRank > loRemoteRank && typeof lo.stepIndex === 'number')
              ? lo.stepIndex
              : (STATUS_TO_STEP_INDEX[effectiveStatus] !== undefined ? STATUS_TO_STEP_INDEX[effectiveStatus] : (typeof remote.step_index === 'number' ? remote.step_index : lo.stepIndex));
            const loRemoteStage = remote.address_details?.riderPickupStage ||
              (effectiveStatus === 'on_the_way' ? 'picked_up' : (remote.assigned_rider_pin && effectiveStatus === 'ready_for_pickup' ? 'going_to_restaurant' : null));
            const isLoGoingToStore = Boolean(
              remote.assigned_rider_pin &&
              loRemoteStage === 'going_to_restaurant' &&
              effectiveStatus !== 'on_the_way' && effectiveStatus !== 'delivered' && effectiveStatus !== 'undelivered' && effectiveStatus !== 'cancelled'
            );
            const effectiveStatusLabel = (isOptimisticLo && loLocalRank > loRemoteRank && lo.statusLabel)
              ? lo.statusLabel
              : (isLoGoingToStore
                ? (remote.status_label || lo.statusLabel || 'Rider Going to Restaurant')
                : (STATUS_TO_LABEL_MAP[effectiveStatus] || remote.status_label || lo.statusLabel || 'Accepted'));
            const effectiveEta = (isOptimisticLo && loLocalRank > loRemoteRank && lo.eta) ? lo.eta : (remote.eta || lo.eta);

            const mappedRemote = {
              customerName: remote.customer_name || lo.customerName,
              customerEmail: remote.customer_email || lo.customerEmail,
              customerPhone: recoveredPhone || lo.customerPhone,
              phone: recoveredPhone || lo.phone,
              customer_phone: recoveredPhone || lo.customer_phone,
              deliveryAddress: remote.delivery_address || lo.deliveryAddress,
              stepIndex: effectiveStepIndex,
              status: effectiveStatus,
              statusLabel: effectiveStatusLabel,
              eta: effectiveEta,
              itemsSummary: remote.items_summary || lo.itemsSummary,
              pickupCode: remote.pickup_code || lo.pickupCode,
              assignedRiderPin: Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_pin')
                ? (remote.assigned_rider_pin || null)
                : (lo.assignedRiderPin || null),
              assignedRiderName: Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_name')
                ? (remote.assigned_rider_name || null)
                : (lo.assignedRiderName || null),
              assignedRiderPhone: Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_phone')
                ? (remote.assigned_rider_phone || null)
                : (lo.assignedRiderPhone || null),
              assignedRiderVehicle: Object.prototype.hasOwnProperty.call(remote, 'assigned_rider_vehicle')
                ? (remote.assigned_rider_vehicle || null)
                : (lo.assignedRiderVehicle || null),
              riderAssignedAt: Object.prototype.hasOwnProperty.call(remote, 'rider_assigned_at')
                ? (remote.rider_assigned_at ? Number(remote.rider_assigned_at) : null)
                : (lo.riderAssignedAt || (lo.addressDetails?.riderAssignedAt ? Number(lo.addressDetails.riderAssignedAt) : null)),
              addressDetails: remote.address_details || lo.addressDetails || null,
              address_details: remote.address_details || lo.address_details || lo.addressDetails || null,
              riderPickupStage: loRemoteStage || (effectiveStatus === 'on_the_way' ? 'picked_up' : null),
              claimedAt: remote.claimed_at ? (parseTimestampMs(remote.claimed_at) || lo.claimedAt) : lo.claimedAt,
              deliveredAt: remote.delivered_at ? (parseTimestampMs(remote.delivered_at) || lo.deliveredAt) : lo.deliveredAt,
              readyAt: (remote.ready_at ? parseTimestampMs(remote.ready_at) : null) || (remote.address_details?.readyAt ? parseTimestampMs(remote.address_details.readyAt) : null) || (lo.readyAt ? parseTimestampMs(lo.readyAt) : null) || null,
              lastReleasedAt: (remote.last_released_at ? parseTimestampMs(remote.last_released_at) : null) || (remote.address_details?.lastReleasedAt ? parseTimestampMs(remote.address_details.lastReleasedAt) : null) || (lo.lastReleasedAt ? parseTimestampMs(lo.lastReleasedAt) : null) || null,
              undeliveredAt: remote.undelivered_at
                ? (parseTimestampMs(remote.undelivered_at) || lo.undeliveredAt)
                : (remote.address_details?.undeliveredAt ? (parseTimestampMs(remote.address_details.undeliveredAt) || lo.undeliveredAt) : (lo.undeliveredAt || null)),
              cancelledAt: remote.cancelled_at
                ? (parseTimestampMs(remote.cancelled_at) || lo.cancelledAt)
                : (remote.address_details?.cancelledAt ? (parseTimestampMs(remote.address_details.cancelledAt) || lo.cancelledAt) : (lo.cancelledAt || null)),
              updatedAt: remote.updated_at ? (parseTimestampMs(remote.updated_at) || lo.updatedAt) : (lo.updatedAt || null),
              _staffSynced: false,
              paymentMethod: (remote.is_paid_online === true && !remote.doorstep_upi)
                ? (remote.payment_method || 'Online')
                : (remote.payment_method || lo.paymentMethod || 'cod'),
              paymentStatus: remote.payment_status || lo.paymentStatus || 'pending',
              isPaidOnline: Boolean(remote.is_paid_online ?? lo.isPaidOnline),
              is_paid_online: Boolean(remote.is_paid_online ?? lo.is_paid_online ?? lo.isPaidOnline),
              doorstepUpi: remote.is_paid_online === true ? Boolean(remote.doorstep_upi) : Boolean(remote.doorstep_upi ?? lo.doorstepUpi),
              cashCollected: remote.cash_collected !== undefined && remote.cash_collected !== null ? Number(remote.cash_collected) : lo.cashCollected,
              cfOrderId: remote.cf_order_id || lo.cfOrderId || null,
              cf_order_id: remote.cf_order_id || lo.cf_order_id || lo.cfOrderId || null,
              cfPaymentId: remote.cf_payment_id || lo.cfPaymentId || null,
              cf_payment_id: remote.cf_payment_id || lo.cf_payment_id || lo.cfPaymentId || null,
              cfPaymentStatus: remote.cf_payment_status || lo.cfPaymentStatus || null,
              cf_payment_status: remote.cf_payment_status || lo.cf_payment_status || lo.cfPaymentStatus || null,
              refundStatus: remote.address_details?.refund_status || lo.refundStatus || null,
              trackingToken: remote.tracking_token || lo.trackingToken || null,
              cancellationReason: remote.cancellation_reason || lo.cancellationReason || null,
              riderWaitingAtDoorstep: (Boolean(remote.cancellation_reason && remote.cancellation_reason.includes('[DOORSTEP_WAIT]') && effectiveStatus === 'on_the_way')) || Boolean(isOptimisticLo && lo.riderWaitingAtDoorstep),
              safeDrop: Boolean(remote.address_details?.safeDrop || (isOptimisticLo && lo?.safeDrop)),
              safeDropNote: remote.address_details?.safeDropNote || (isOptimisticLo ? (lo?.safeDropNote || '') : '')
            };

            // Remote database status is authoritative
            const isDifferent = lo.status !== mappedRemote.status || 
                                lo.eta !== mappedRemote.eta || 
                                lo.statusLabel !== mappedRemote.statusLabel ||
                                lo.stepIndex !== mappedRemote.stepIndex ||
                                lo.assignedRiderPin !== mappedRemote.assignedRiderPin ||
                                lo.riderPickupStage !== mappedRemote.riderPickupStage ||
                                lo.riderWaitingAtDoorstep !== mappedRemote.riderWaitingAtDoorstep ||
                                lo.paymentStatus !== mappedRemote.paymentStatus ||
                                lo.paymentMethod !== mappedRemote.paymentMethod ||
                                lo.isPaidOnline !== mappedRemote.isPaidOnline ||
                                lo.doorstepUpi !== mappedRemote.doorstepUpi ||
                                Boolean(lo.addressDetails?.paidMidDelivery) !== Boolean(mappedRemote.addressDetails?.paidMidDelivery) ||
                                lo.cfPaymentStatus !== mappedRemote.cfPaymentStatus ||
                                (lo.addressDetails?.refund_status || null) !== (mappedRemote.addressDetails?.refund_status || null);
            if (isDifferent) {
              const prevStatus = lo.status;
              Object.assign(lo, mappedRemote);
              changed = true;
              this.ordersCache = localList;
              try { localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(localList)); } catch {}
              const authoritativeTs = parseTimestampMs(
                remote.delivered_at || remote.undelivered_at || remote.cancelled_at || remote.updated_at || remote.created_at
              ) || Date.now();
              this.notifyChange('orders', { action: 'status_updated', orderId: lo.id, order: lo, prevStatus, source: 'supabase', timestamp: authoritativeTs });
            } else {
              Object.assign(lo, mappedRemote);
            }
          }
        });

        // 2. Add remote orders belonging to this customer that are not yet in localList
        data.forEach(remote => {
          if (!remote || !remote.id) return;
          const exists = localList.some(l => l && normalizeId(l.id) === normalizeId(remote.id));
          if (!exists) {
            const recoveredPhone = extractPhoneFromOrder(remote, rawAddrs) || remote.customer_phone || '';
            const mapped = {
              id: remote.id,
              createdAt: parseTimestampMs(remote.created_at) || Date.now(),
              userId: remote.user_id || null,
              customerName: remote.customer_name || 'Customer',
              customerEmail: remote.customer_email || '',
              customerPhone: recoveredPhone,
              phone: recoveredPhone,
              customer_phone: recoveredPhone,
              deliveryAddress: remote.delivery_address || 'Express Delivery',
              stepIndex: typeof remote.step_index === 'number' ? remote.step_index : 0,
              status: remote.status || 'accepted',
              statusLabel: remote.status_label || 'Accepted',
              eta: remote.eta || '25 - 35 Minutes',
              itemsSummary: remote.items_summary || '',
              items: remote.items || [],
              total: remote.total || '₹0',
              paymentMethod: remote.payment_method || 'Cash on Delivery (COD)',
              paymentStatus: remote.payment_status || 'Cash on Delivery',
              isPaidOnline: Boolean(remote.is_paid_online),
              is_paid_online: Boolean(remote.is_paid_online),
              doorstepUpi: Boolean(remote.doorstep_upi),
              cfOrderId: remote.cf_order_id || null,
              cf_order_id: remote.cf_order_id || null,
              cfPaymentId: remote.cf_payment_id || null,
              cf_payment_id: remote.cf_payment_id || null,
              cfPaymentStatus: remote.cf_payment_status || null,
              cf_payment_status: remote.cf_payment_status || null,
              refundStatus: remote.address_details?.refund_status || null,
              pickupCode: remote.pickup_code || null,
              assignedRiderPin: remote.assigned_rider_pin || null,
              assignedRiderName: remote.assigned_rider_name || null,
              assignedRiderPhone: remote.assigned_rider_phone || null,
              assignedRiderVehicle: remote.assigned_rider_vehicle || null,
              claimedAt: remote.claimed_at ? parseTimestampMs(remote.claimed_at) : null,
              deliveredAt: remote.delivered_at ? parseTimestampMs(remote.delivered_at) : null,
              readyAt: (remote.ready_at ? parseTimestampMs(remote.ready_at) : null) || (remote.address_details?.readyAt ? parseTimestampMs(remote.address_details.readyAt) : null) || null,
              lastReleasedAt: (remote.last_released_at ? parseTimestampMs(remote.last_released_at) : null) || (remote.address_details?.lastReleasedAt ? parseTimestampMs(remote.address_details.lastReleasedAt) : null) || null,
              lat: remote.lat ? Number(remote.lat) : null,
              lng: remote.lng ? Number(remote.lng) : null,
              addressDetails: remote.address_details || null,
              address_details: remote.address_details || null,
              trackingToken: remote.tracking_token || null,
              riderPickupStage: remote.address_details?.riderPickupStage || (remote.status === 'on_the_way' ? 'picked_up' : (remote.assigned_rider_pin && remote.status === 'ready_for_pickup' ? 'going_to_restaurant' : null)),
              cancellationReason: remote.cancellation_reason || null,
              riderWaitingAtDoorstep: Boolean(remote.cancellation_reason && remote.cancellation_reason.includes('[DOORSTEP_WAIT]') && remote.status === 'on_the_way')
            };

            if (this.isOrderForCustomer(mapped, userId, email, phone)) {
              localList.unshift(mapped);
              changed = true;
              const orderAge = mapped.createdAt ? (Date.now() - Number(mapped.createdAt)) : 0;
              // Only broadcast new_order if it was freshly placed in another tab/window within 2 minutes
              if (orderAge < 2 * 60 * 1000 && (mapped.status === 'accepted' || mapped.status === 'pending')) {
                this.notifyChange('orders', { action: 'new_order', order: mapped, source: 'supabase' });
              }
              // Historical/pre-existing orders fetched from remote must NEVER fire status_updated alerts!
            }
          }
        });

        // 3. Prune deleted customer orders (unless pending remote sync or recent optimistic)
        const remoteCleanIds = new Set(data.map(r => normalizeId(r.id)));
        const prunedCustomerList = localList.filter(lo => {
          if (!lo || !lo.id) return false;
          if (!this.isOrderForCustomer(lo, userId, email, phone)) return true;
          const cId = normalizeId(lo.id);
          if (remoteCleanIds.has(cId)) return true;
          if (lo.pendingRemoteSync) {
            return (Date.now() - (Number(lo.createdAt) || 0)) < 24 * 60 * 60 * 1000;
          }
          return (Date.now() - (Number(lo.createdAt) || 0)) < 2 * 60 * 1000;
        });
        if (prunedCustomerList.length !== localList.length) {
          changed = true;
          localList.length = 0;
          localList.push(...prunedCustomerList);
        }

        if (changed) {
          this.ordersCache = localList;
          localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(localList));
          this.notifyChange('orders');
        }
      }
    } catch (e) {
      console.warn('[DataService] syncCustomerOrdersFromSupabase error:', e);
    }
  })().finally(() => {
    this._isSyncingCustomerOrders = null;
    if (this._pendingCustomerOrdersResync) {
      this._pendingCustomerOrdersResync = false;
      const args = this._pendingCustomerSyncArgs || {};
      this._pendingCustomerSyncArgs = null;
      this.syncCustomerOrdersFromSupabase(args.userId, args.email, args.phone, true);
    }
  });

  return this._isSyncingCustomerOrders;
}

  notifyChange(type, extra = {}) {
    const nonce = extra.nonce || (type + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
    const payloadWithNonce = { type, nonce, timestamp: Date.now(), ...extra };

    if (!this._processedNonces) this._processedNonces = new Set();
    this._processedNonces.add(nonce);
    if (this._processedNonces.size > 500) {
      const it = this._processedNonces.values();
      for (let i = 0; i < 250; i++) {
        this._processedNonces.delete(it.next().value);
      }
    }

    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      const evt = typeof CustomEvent !== 'undefined'
        ? new CustomEvent('quickbite_data_changed', { detail: payloadWithNonce })
        : Object.assign(new Event('quickbite_data_changed'), { detail: payloadWithNonce });
      window.dispatchEvent(evt);
    }
    
    // Broadcast via persistent BroadcastChannel instance without closing it
    try {
      if (this.syncBroadcastChannel) {
        this.syncBroadcastChannel.postMessage(payloadWithNonce);
      }
    } catch {}

    // Explicitly write storage sync triggers so other tabs in the same origin fire storage events immediately
    try {
      if (type === 'orders') {
        if (extra.action === 'status_updated') {
          localStorage.setItem('quickbite_order_status_sync', JSON.stringify(payloadWithNonce));
        } else if (extra.action === 'new_order') {
          localStorage.setItem('quickbite_latest_incoming_order', JSON.stringify({
            ...(extra.order || {}),
            order: extra.order,
            nonce,
            timestamp: Date.now()
          }));
        }
        localStorage.setItem('quickbite_orders_sync_ping', String(Date.now()));
      } else if (type === 'kitchen_alarm') {
        localStorage.setItem('quickbite_alarm_stopped_sync', JSON.stringify(payloadWithNonce));
      } else if (type === 'settings') {
        localStorage.setItem('quickbite_settings_sync', JSON.stringify(payloadWithNonce));
      } else if (type === 'addresses') {
        localStorage.setItem('quickbite_addresses_sync', JSON.stringify(payloadWithNonce));
      } else if (type === 'categories') {
        localStorage.setItem('quickbite_categories_sync', String(Date.now()));
      } else if (type === 'corners') {
        localStorage.setItem('quickbite_corners_sync', String(Date.now()));
      }
    } catch {}
  }

  broadcastStopAlarm(payload = {}) {
    const orders = this.getOrders();
    let targetIds = Array.isArray(payload.orderIds) && payload.orderIds.length > 0 ? [...payload.orderIds] : [];

    // If no specific orderIds provided, acknowledge all currently unacknowledged pending/accepted orders
    if (targetIds.length === 0) {
      targetIds = orders.filter(o => (o.status === 'accepted' || o.status === 'pending') && !o.alarmAcknowledged).map(o => o.id);
    }

    const data = {
      timestamp: payload.timestamp || Date.now(),
      orderIds: targetIds,
      ...payload
    };

    // 1. Send via Supabase WebSocket broadcast (instant cross-device, works between separate phones/laptops/tablets)
    try {
      this._ensureBroadcastSubscribedAndSend('stop_alarm', data).catch(err => {
        console.warn('[Supabase Realtime] send broadcast error:', err);
      });
    } catch (err) {
      console.warn('[Supabase Realtime] broadcast error:', err);
    }

    // 2. Mark orders as alarmAcknowledged so DB sync won't trigger alarm on other devices
    if (data.orderIds && data.orderIds.length > 0) {
      let changed = false;
      const normId = (val) => String(val || '').trim().replace(/^#/, '');
      data.orderIds.forEach(id => {
        const cleanTarget = normId(id);
        const o = orders.find(ord => ord && normId(ord.id) === cleanTarget);
        if (o && !o.alarmAcknowledged) {
          o.alarmAcknowledged = true;
          o.alarmStoppedAt = data.timestamp;
          changed = true;
        }
      });
      if (changed) {
        this.saveOrders(orders, { action: 'alarm_acknowledged', orderIds: data.orderIds });
      }
    }

    // 3. Fire local event and BroadcastChannel & localStorage
    this.notifyChange('kitchen_alarm', {
      action: 'stop_alarm',
      source: 'local',
      ...data
    });
  }

  /**
   * Ensure sharedBroadcastChannel is subscribed (joined) before sending.
   * If the channel doesn't exist or isn't joined, subscribe first and wait for SUBSCRIBED status.
   * Prevents silently dropped broadcasts when the channel hasn't finished joining.
   */
  async _ensureBroadcastSubscribedAndSend(event, payload) {
    if (typeof window === 'undefined') return;

    // Lazy-initialize channel if needed
    if (!this.sharedBroadcastChannel && supabase) {
      this.sharedBroadcastChannel = supabase.channel('quickbite-kitchen-broadcast', {
        config: { broadcast: { self: false } }
      });
    }

    if (!this.sharedBroadcastChannel) return;

    // Wait for channel to reach 'joined' state if not already
    if (this.sharedBroadcastChannel.state && this.sharedBroadcastChannel.state !== 'joined' && typeof this.sharedBroadcastChannel.subscribe === 'function') {
      await new Promise((resolve) => {
        const timeout = setTimeout(resolve, 3000); // 3s max wait
        try {
          this.sharedBroadcastChannel.subscribe((status) => {
            if (status === 'SUBSCRIBED') {
              clearTimeout(timeout);
              resolve();
            }
          });
        } catch {
          clearTimeout(timeout);
          resolve();
        }
      });
    }

    // Send the broadcast event
    if (this.sharedBroadcastChannel.state === 'joined' || !this.sharedBroadcastChannel.state || typeof this.sharedBroadcastChannel.subscribe !== 'function') {
      await this.sharedBroadcastChannel.send({
        type: 'broadcast',
        event: event,
        payload: payload
      }).catch((err) => {
        console.warn('[DataService] Broadcast send error for', event, ':', err);
      });
    } else {
      console.warn('[DataService] Broadcast channel not joined after subscribe wait, dropping', event);
    }
  }

  broadcastSettings(settings) {
    if (typeof window === 'undefined') return;
    try {
      const safeSettings = (settings && typeof settings === 'object') ? { ...settings } : settings;
      if (safeSettings && typeof safeSettings === 'object') {
        delete safeSettings.riderTestingModePin;
        delete safeSettings.riderTestingModePinHmac;
        delete safeSettings.riderTestingModeIsMe;
      }
      this._ensureBroadcastSubscribedAndSend('settings_updated', {
        settings: safeSettings,
        timestamp: Date.now()
      }).catch(err => console.warn('[Supabase Realtime] settings broadcast error:', err));
    } catch (err) {
      console.warn('[Supabase Realtime] settings broadcast exception:', err);
    }
  }

  broadcastRiderLocation(payload) {
    if (!payload || !payload.lat || !payload.lng) return;
    const cleanPayload = {
      orderId: payload.orderId || null,
      orderIds: Array.isArray(payload.orderIds) ? payload.orderIds : (payload.orderId ? [payload.orderId] : []),
      riderPin: payload.riderPin || null,
      riderName: payload.riderName || 'Delivery Partner',
      lat: Number(payload.lat),
      lng: Number(payload.lng),
      heading: payload.heading != null ? Number(payload.heading) : null,
      speed: payload.speed != null ? Number(payload.speed) : null,
      accuracy: Math.round(payload.accuracy || 10),
      timestamp: payload.timestamp || Date.now()
    };

    try {
      localStorage.setItem('quickbite_live_rider_location', JSON.stringify(cleanPayload));
      const targetIds = Array.isArray(cleanPayload.orderIds) && cleanPayload.orderIds.length > 0
        ? cleanPayload.orderIds
        : (cleanPayload.orderId ? [cleanPayload.orderId] : []);
      targetIds.forEach(id => {
        if (!id) return;
        const rawId = String(id).trim();
        const cleanId = rawId.replace(/^#/, '');
        localStorage.setItem(`quickbite_rider_location_${rawId}`, JSON.stringify(cleanPayload));
        localStorage.setItem(`quickbite_rider_location_${cleanId}`, JSON.stringify(cleanPayload));
        localStorage.setItem(`quickbite_rider_location_#${cleanId}`, JSON.stringify(cleanPayload));
      });
      if (cleanPayload.riderPin) {
        localStorage.setItem(`quickbite_rider_location_pin_${cleanPayload.riderPin}`, JSON.stringify(cleanPayload));
      }
      window.dispatchEvent(new CustomEvent('quickbite:rider_location', { detail: cleanPayload }));
    } catch {}

    try {
      if (this.sharedBroadcastChannel) {
        if (this.sharedBroadcastChannel.state === 'joined' || typeof this.sharedBroadcastChannel.subscribe !== 'function') {
          this.sharedBroadcastChannel.send({
            type: 'broadcast',
            event: 'rider_location',
            payload: cleanPayload
          }).catch(err => console.warn('[DataService] Rider location broadcast failed:', err));
        } else {
          this._ensureBroadcastSubscribedAndSend('rider_location', cleanPayload).catch(err =>
            console.warn('[DataService] Rider location ensured broadcast failed:', err)
          );
        }
      }
    } catch (err) {
      console.warn('[DataService] Error sending rider location broadcast:', err);
    }

    this.notifyChange('rider_location', cleanPayload);
  }

  getRiderLiveLocation(orderId = null, riderPin = null) {
    try {
      if (orderId) {
        const rawId = String(orderId).trim();
        const cleanId = rawId.replace(/^#/, '');
        const orderStored = localStorage.getItem(`quickbite_rider_location_${rawId}`) ||
          localStorage.getItem(`quickbite_rider_location_${cleanId}`) ||
          localStorage.getItem(`quickbite_rider_location_#${cleanId}`);
        if (orderStored) {
          const parsed = JSON.parse(orderStored);
          if (parsed && parsed.lat && parsed.lng && Date.now() - (parsed.timestamp || 0) < 900000) {
            return parsed;
          }
        }
      }
      if (riderPin) {
        const pinStored = localStorage.getItem(`quickbite_rider_location_pin_${riderPin}`);
        if (pinStored) {
          const parsed = JSON.parse(pinStored);
          if (parsed && parsed.lat && parsed.lng && Date.now() - (parsed.timestamp || 0) < 900000) {
            return parsed;
          }
        }
      }
      const stored = localStorage.getItem('quickbite_live_rider_location');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed && parsed.lat && parsed.lng) {
          const norm = (val) => String(val || '').trim().replace(/^#/, '');
          const targetNorm = orderId ? norm(orderId) : '';
          const matchesOrder = !orderId ||
            norm(parsed.orderId) === targetNorm ||
            (Array.isArray(parsed.orderIds) && parsed.orderIds.some(id => norm(id) === targetNorm));
          if (matchesOrder && Date.now() - (parsed.timestamp || 0) < 900000) {
            return parsed;
          }
        }
      }
      if (orderId) {
        const ord = this.getOrderById(orderId);
        const details = ord?.addressDetails || ord?.address_details;
        const rLat = Number(details?.riderLat ?? ord?.riderLat);
        const rLng = Number(details?.riderLng ?? ord?.riderLng);
        if (Number.isFinite(rLat) && Number.isFinite(rLng) && !(rLat === 0 && rLng === 0)) {
          return {
            orderId: ord.id,
            riderPin: ord.assignedRiderPin || ord.assigned_rider_pin || riderPin || null,
            riderName: ord.assignedRiderName || ord.assigned_rider_name || 'Delivery Partner',
            lat: rLat,
            lng: rLng,
            accuracy: 15,
            timestamp: Number(details?.riderAssignedAt || details?.pickedUpAt || Date.now())
          };
        }
      }
    } catch {}
    return null;
  }

  async _adminStoreSync(action, payload = {}) {
    if (typeof window === 'undefined') return;
    try {
      const token = (typeof sessionStorage !== 'undefined')
        ? (sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem('quickbite_owner_token'))
        : null;
      if (!token) return;

      fetch('/api/admin-store', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ action, ...payload })
      }).catch(err => {
        console.warn(`[DataService] _adminStoreSync (${action}) network error:`, err?.message);
      });
    } catch {}
  }

  async _adminStoreAction(action, payload = {}) {
    if (typeof window === 'undefined') return null;
    const isOwnerAction = action === 'save_settings' ? (this.portalType === 'owner' || isStaffSessionActive('owner') || !isStaffSessionActive('admin')) : ([
      'save_rider',
      'delete_rider',
      'toggle_rider_status',
      'settle_rider_cash',
      'record_rider_payout',
      'save_corner_item_cuts',
      'list_corner_payouts',
      'mark_corner_paid',
      'reset_defaults',
      'clear_orders',
      'reset_business_data'
    ].includes(action) || this.portalType === 'owner');
    const isCornerPortalCall = this.portalType === 'corner' || ['corner_get_portal_data', 'corner_toggle_open', 'corner_toggle_stock'].includes(action);
    const useCornerRole = !isOwnerAction && (this.portalType === 'corner' || (isCornerPortalCall && isStaffSessionActive('corner')));
    const requiredRole = isOwnerAction ? 'owner' : 'admin';
    const tokenKey = isOwnerAction
      ? 'quickbite_owner_token'
      : (useCornerRole ? 'quickbite_corner_token' : 'quickbite_admin_token');
    let token = null;

    if (typeof ensureAdminToken === 'function') {
      try {
        token = useCornerRole
          ? await ensureAdminToken('corner')
          : await ensureAdminToken(isOwnerAction ? 'owner' : 'admin');
      } catch {}
    }

    if (!token && typeof sessionStorage !== 'undefined') {
      token = useCornerRole
        ? (sessionStorage.getItem('quickbite_corner_token') || sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem('quickbite_owner_token'))
        : (isOwnerAction
          ? (sessionStorage.getItem('quickbite_owner_token') || sessionStorage.getItem('quickbite_admin_token'))
          : (sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem('quickbite_owner_token') || sessionStorage.getItem('quickbite_rider_token')));
    }
    if (!token && typeof localStorage !== 'undefined') {
      token = isOwnerAction
        ? (localStorage.getItem('quickbite_owner_token') || localStorage.getItem('quickbite_admin_token'))
        : (useCornerRole
          ? (localStorage.getItem('quickbite_corner_token') || localStorage.getItem('quickbite_admin_token') || localStorage.getItem('quickbite_owner_token'))
          : (localStorage.getItem('quickbite_admin_token') || localStorage.getItem('quickbite_owner_token') || localStorage.getItem('quickbite_rider_token')));
      if (token && typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(tokenKey, token);
      }
    }

    if (!token) throw new Error('Unauthorized: Staff or Owner session required');

    const executeRequest = (authToken) => fetch('/api/admin-store', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${authToken}`
      },
      body: JSON.stringify({ action, ...payload })
    });

    let res = await executeRequest(token);
    if (res.status === 401 && typeof ensureAdminToken === 'function') {
      const refreshed = await ensureAdminToken(useCornerRole ? 'corner' : requiredRole, true).catch(() => null);
      if (refreshed && refreshed !== token) {
        token = refreshed;
        res = await executeRequest(token);
      }
    }
    if (!res.ok) {
      if (res.status === 401 && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('quickbite:auth-expired', { detail: { role: useCornerRole ? 'corner' : requiredRole, action } }));
      }
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Failed to execute ${action}`);
    }
    if (['save_dish', 'add_dish', 'update_dish', 'toggle_stock', 'restock_daily', 'delete_dish', 'reorder_dishes', 'save_category', 'add_category', 'update_category', 'delete_category', 'reorder_categories', 'save_category_images', 'corner_toggle_stock', 'save_corner_item_cuts', 'delete_corner', 'reset_defaults', 'reset_business_data'].includes(action)) {
      this._publicMenuBundleCache = null;
      this._publicMenuBundleCachedAt = 0;
      this._forceFreshPublicMenuOnce = true;
    }
    return await res.json();
  }

  async _orderAction(action, payload = {}) {
    if (typeof window === 'undefined') return null;
    try {
      const requestPayload = (payload && typeof payload === 'object') ? { ...payload } : {};
      let customerJwt = '';
      if (typeof requestPayload.accessToken === 'string') {
        customerJwt = requestPayload.accessToken.trim();
        delete requestPayload.accessToken;
      }

      let targetRole = null;
      if (this.portalType === 'delivery' || action === 'sync_rider_profile' || action === 'request_cash_handover' || action === 'rider_at_doorstep' || action === 'cancel_doorstep_wait' || action === 'claim_order' || action === 'assign_order' || (action === 'set_rider_duty' && this.portalType !== 'owner' && this.portalType !== 'admin')) {
        targetRole = 'rider';
      } else if (this.portalType === 'corner') {
        targetRole = 'corner';
      } else if (this.portalType === 'owner') {
        targetRole = 'owner';
      } else if (this.portalType === 'admin') {
        targetRole = 'admin';
      }

      let token = null;
      if (action === 'track_orders') {
        if (!customerJwt && this.portalType === 'customer') {
          const session = await this._getAuthenticatedSupabaseSession();
          customerJwt = session?.access_token || '';
        }
        token = customerJwt || null;
      } else {
        if (typeof sessionStorage !== 'undefined') {
          if (targetRole === 'rider') {
            token = sessionStorage.getItem('quickbite_rider_token');
          } else if (targetRole === 'corner') {
            token = sessionStorage.getItem('quickbite_corner_token');
          } else if (targetRole === 'owner') {
            token = sessionStorage.getItem('quickbite_owner_token') || sessionStorage.getItem('quickbite_admin_token');
          } else if (targetRole === 'admin') {
            token = sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem('quickbite_owner_token');
          } else {
            token = sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem('quickbite_owner_token') || sessionStorage.getItem('quickbite_rider_token') || sessionStorage.getItem('quickbite_corner_token');
          }
        }

        if (!token && typeof localStorage !== 'undefined') {
          if (targetRole === 'rider') {
            token = localStorage.getItem('quickbite_rider_token');
            if (token && typeof sessionStorage !== 'undefined') sessionStorage.setItem('quickbite_rider_token', token);
          } else if (targetRole === 'corner') {
            token = localStorage.getItem('quickbite_corner_token');
            if (token && typeof sessionStorage !== 'undefined') sessionStorage.setItem('quickbite_corner_token', token);
          } else if (targetRole === 'owner') {
            token = localStorage.getItem('quickbite_owner_token') || localStorage.getItem('quickbite_admin_token');
            if (token && typeof sessionStorage !== 'undefined') sessionStorage.setItem('quickbite_owner_token', token);
          } else if (targetRole === 'admin') {
            token = localStorage.getItem('quickbite_admin_token') || localStorage.getItem('quickbite_owner_token');
            if (token && typeof sessionStorage !== 'undefined') sessionStorage.setItem('quickbite_admin_token', token);
          } else {
            token = localStorage.getItem('quickbite_admin_token') || localStorage.getItem('quickbite_owner_token') || localStorage.getItem('quickbite_rider_token') || localStorage.getItem('quickbite_corner_token');
          }
        }

        if (typeof ensureAdminToken === 'function') {
          const roleForRefresh = targetRole || (token ? (sessionStorage?.getItem('quickbite_rider_token') === token ? 'rider' : (sessionStorage?.getItem('quickbite_corner_token') === token ? 'corner' : (sessionStorage?.getItem('quickbite_owner_token') === token ? 'owner' : 'admin'))) : null);
          if (roleForRefresh) {
            try {
              const freshToken = await ensureAdminToken(roleForRefresh);
              if (freshToken) token = freshToken;
            } catch {}
          }
        }

        if (!token && typeof sessionStorage !== 'undefined') {
          token = targetRole === 'corner'
            ? sessionStorage.getItem('quickbite_corner_token')
            : (sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem('quickbite_owner_token') || sessionStorage.getItem('quickbite_rider_token'));
        }
        if (!token && typeof localStorage !== 'undefined') {
          token = targetRole === 'corner'
            ? localStorage.getItem('quickbite_corner_token')
            : (localStorage.getItem('quickbite_admin_token') || localStorage.getItem('quickbite_owner_token') || localStorage.getItem('quickbite_rider_token'));
        }
        if (!token && customerJwt) {
          token = customerJwt;
        }
      }

      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const res = await fetch('/api/order-action', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action, ...requestPayload })
      });
      if (!res.ok) {
        if (res.status === 401 && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('quickbite:auth-expired', { detail: { role: targetRole, action } }));
        }
        const err = await res.json().catch(() => ({}));
        const httpErr = new Error(err.message || err.error || `Failed to execute ${action}`);
        httpErr.status = res.status;
        httpErr.data = err;
        throw httpErr;
      }
      return await res.json();
    } catch (err) {
      console.warn(`[DataService] _orderAction (${action}) error:`, err?.message);
      throw err;
    }
  }

  _isMeaningfulPayoutConfig(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const nestedKeys = ['tieredStandard', 'tieredMilestone', 'flatLinear', 'undeliveredCompensation'];
    const scalarKeys = ['activeMethod', 'minCashfreeUpiPayout', 'upiPayoutMode'];
    for (const k of scalarKeys) {
      if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return true;
    }
    for (const k of nestedKeys) {
      if (obj[k] && typeof obj[k] === 'object' && !Array.isArray(obj[k]) && Object.keys(obj[k]).length > 0) {
        return true;
      }
    }
    return false;
  }

  _mergePayoutConfigLayers(...layers) {
    const isNonEmptyObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0);
    const out = {};
    for (const layer of layers) {
      if (!this._isMeaningfulPayoutConfig(layer)) continue;
      if (layer.activeMethod) out.activeMethod = layer.activeMethod;
      if (layer.minCashfreeUpiPayout !== undefined && layer.minCashfreeUpiPayout !== null && layer.minCashfreeUpiPayout !== '') {
        out.minCashfreeUpiPayout = layer.minCashfreeUpiPayout;
      }
      if (layer.upiPayoutMode) out.upiPayoutMode = layer.upiPayoutMode;
      for (const nestedKey of ['tieredStandard', 'tieredMilestone', 'flatLinear', 'undeliveredCompensation']) {
        if (isNonEmptyObj(layer[nestedKey])) {
          out[nestedKey] = { ...(isNonEmptyObj(out[nestedKey]) ? out[nestedKey] : {}), ...layer[nestedKey] };
        }
      }
    }
    return out;
  }

  _getStoredLivePayoutConfig() {
    let settingsRaw = null;
    let payoutRaw = null;
    let hasAnyStorageKey = false;
    try {
      const sStr = localStorage.getItem(STORAGE_KEYS.SETTINGS);
      const pStr = localStorage.getItem('quickbite_payout_config');
      hasAnyStorageKey = sStr !== null || pStr !== null;
      if (sStr) {
        const sObj = JSON.parse(sStr);
        if (this._isMeaningfulPayoutConfig(sObj?.payoutConfig)) settingsRaw = sObj.payoutConfig;
      }
      if (pStr) {
        const pObj = JSON.parse(pStr);
        if (this._isMeaningfulPayoutConfig(pObj)) payoutRaw = pObj;
      }
    } catch {}
    const memRaw = hasAnyStorageKey && this._isMeaningfulPayoutConfig(this._cachedLivePayoutConfig)
      ? this._cachedLivePayoutConfig
      : null;
    return this._mergePayoutConfigLayers(memRaw, payoutRaw, settingsRaw);
  }

  _isPlainSettingsObject(val) {
    return Boolean(val && typeof val === 'object' && !Array.isArray(val));
  }

  _stripUndefinedSettingsKeys(val) {
    if (val === undefined) return undefined;
    if (Array.isArray(val)) {
      return val.filter(item => item !== undefined).map(item => this._stripUndefinedSettingsKeys(item));
    }
    if (this._isPlainSettingsObject(val)) {
      const out = {};
      for (const key of Object.keys(val)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (val[key] === undefined) continue;
        out[key] = this._stripUndefinedSettingsKeys(val[key]);
      }
      return out;
    }
    return val;
  }

  _deepMergeSettings(base, patch) {
    const out = this._isPlainSettingsObject(base) ? { ...base } : {};
    if (!this._isPlainSettingsObject(patch)) return out;
    for (const key of Object.keys(patch)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const nextVal = patch[key];
      if (nextVal === undefined) continue;
      if (this._isPlainSettingsObject(nextVal) && this._isPlainSettingsObject(out[key])) {
        out[key] = this._deepMergeSettings(out[key], nextVal);
      } else {
        out[key] = nextVal;
      }
    }
    return out;
  }

  _getSettingsSyncAuthHeader() {
    if (typeof window === 'undefined') return null;
    try {
      const ss = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
      const ls = typeof localStorage !== 'undefined' ? localStorage : null;
      const keyByPortal = {
        owner: 'quickbite_owner_token',
        delivery: 'quickbite_rider_token',
        admin: 'quickbite_admin_token',
        corner: 'quickbite_corner_token'
      };
      const primaryKey = keyByPortal[this.portalType];
      if (!primaryKey) return null;
      return (ss?.getItem(primaryKey) || ls?.getItem(primaryKey)) || null;
    } catch {
      return null;
    }
  }

  _captureServerTestingModeState(rawSettings) {
    if (!rawSettings || typeof rawSettings !== 'object') return;
    if (this.portalType === 'owner') {
      if (Object.prototype.hasOwnProperty.call(rawSettings, 'riderTestingModePin')) {
        const cleanPin = rawSettings.riderTestingModePin ? String(rawSettings.riderTestingModePin).trim() : null;
        this._ownerTestingModePin = cleanPin;
        try {
          if (typeof sessionStorage !== 'undefined') {
            if (cleanPin) sessionStorage.setItem('quickbite_owner_testing_pin', cleanPin);
            else sessionStorage.removeItem('quickbite_owner_testing_pin');
          }
        } catch {}
      }
    }
    if (Object.prototype.hasOwnProperty.call(rawSettings, 'riderTestingModeEnabled') ||
        Object.prototype.hasOwnProperty.call(rawSettings, 'riderTestingModeIsMe')) {
      const enabled = Boolean(rawSettings.riderTestingModeEnabled);
      const hasIsMe = Object.prototype.hasOwnProperty.call(rawSettings, 'riderTestingModeIsMe');
      this._riderTestingModeState = {
        enabled,
        isSelectedRider: enabled
          ? (hasIsMe ? Boolean(rawSettings.riderTestingModeIsMe) : Boolean(this._riderTestingModeState?.enabled && this._riderTestingModeState?.isSelectedRider))
          : true
      };
    }
  }

  getOwnerTestingModePin() {
    if (this.portalType !== 'owner') return null;
    if (this._ownerTestingModePin) return this._ownerTestingModePin;
    try {
      if (typeof sessionStorage !== 'undefined') {
        const pin = sessionStorage.getItem('quickbite_owner_testing_pin');
        if (pin) {
          this._ownerTestingModePin = pin;
          return pin;
        }
      }
    } catch {}
    return null;
  }

  getRiderTestingModeState() {
    const settings = this.getSettings();
    const enabled = Boolean(this._riderTestingModeState?.enabled ?? settings?.riderTestingModeEnabled);
    if (!enabled) {
      return {
        enabled: false,
        isSelectedRider: true,
        isBlocked: false,
        selectedPin: this.portalType === 'owner' ? this.getOwnerTestingModePin() : null
      };
    }
    const isSelectedRider = this.portalType === 'delivery'
      ? Boolean(this._riderTestingModeState?.enabled && this._riderTestingModeState?.isSelectedRider)
      : true;
    return {
      enabled: true,
      isSelectedRider,
      isBlocked: this.portalType === 'delivery' && !isSelectedRider,
      selectedPin: this.portalType === 'owner' ? this.getOwnerTestingModePin() : null
    };
  }

  isRiderBlockedByTestingMode() {
    if (this.portalType !== 'delivery') return false;
    const st = this.getRiderTestingModeState();
    return Boolean(st.enabled && st.isBlocked);
  }

  isOrderHiddenByRiderTestingMode(order, riderPinOverride = null) {
    if (!order || this.portalType !== 'delivery') return false;
    if (!this.isRiderBlockedByTestingMode()) return false;
    const myPin = String(riderPinOverride || this.getActiveRider()?.pin || '').trim();
    const assignedPin = String(order.assignedRiderPin || order.assigned_rider_pin || '').trim();
    if (assignedPin && myPin && assignedPin === myPin) {
      return false;
    }
    if (assignedPin) {
      return true;
    }
    return true;
  }

  _pruneBlockedTestingModeOrdersLocal() {
    if (this.portalType !== 'delivery' || !this.isRiderBlockedByTestingMode()) return false;
    const list = this.getOrders();
    const filtered = list.filter(o => !this.isOrderHiddenByRiderTestingMode(o));
    if (filtered.length !== list.length) {
      this.ordersCache = filtered;
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(filtered));
        }
      } catch {}
      this.notifyChange('orders', { action: 'testing_mode_pruned', source: 'testing_mode' });
      return true;
    }
    return false;
  }

  async syncSettingsFromSupabase(force = false) {
    if (!force && this._hasSyncedLiveSettings && Date.now() - this._lastSettingsSyncTime < 120000) {
      return this.getSettings();
    }
    if (this._isSyncingSettings) {
      if (force) {
        this._pendingSettingsResync = true;
      }
      return this._isSyncingSettings;
    }

    this._isSyncingSettings = (async () => {
      try {
        let raw = null;
        if (typeof window !== 'undefined' && typeof fetch === 'function') {
          try {
            const url = `/api/admin-store?action=get_settings${force === 'fresh' ? '&fresh=1' : ''}`;
            const staffToken = this._getSettingsSyncAuthHeader();
            const fetchOpts = {
              method: 'GET',
              headers: {
                'Accept': 'application/json',
                ...(staffToken ? { 'Authorization': `Bearer ${staffToken}` } : {})
              },
              cache: 'no-store'
            };
            const res = await fetch(url, fetchOpts);
            if (res.ok) {
              const body = await res.json();
              if (body?.success && body?.settings && typeof body.settings === 'object' && Object.keys(body.settings).length > 0) {
                raw = body.settings;
              }
            }
          } catch {}
        }

        if (!raw && supabase) {
          const { data, error } = await supabase
            .from('store_settings')
            .select('*')
            .in('id', ['restaurant_config', 'main_settings']);

          if (!error && Array.isArray(data) && data.length > 0) {
            // Explicitly prioritize restaurant_config over legacy main_settings
            const configRow = data.find(r => r.id === 'restaurant_config') || data.find(r => r.id === 'main_settings') || data[0];
            if (configRow && configRow.settings && typeof configRow.settings === 'object' && Object.keys(configRow.settings).length > 0) {
              raw = configRow.settings;
            }
          }
        }

        if (raw && typeof raw === 'object' && Object.keys(raw).length > 0) {
            const prevBlocked = this.portalType === 'delivery' ? this.isRiderBlockedByTestingMode() : false;
            this._captureServerTestingModeState(raw);
            const nextBlocked = this.portalType === 'delivery' ? this.isRiderBlockedByTestingMode() : false;
            const phone = raw.restaurantPhone || raw.helpline || DEFAULT_SETTINGS.restaurantPhone;
            const existingPayoutCfg = this._getStoredLivePayoutConfig();
            const effectivePayoutCfg = this._mergePayoutConfigLayers(existingPayoutCfg, raw.payoutConfig);
            const merged = {
              ...DEFAULT_SETTINGS,
              ...raw,
              ...(this._isMeaningfulPayoutConfig(effectivePayoutCfg) ? { payoutConfig: effectivePayoutCfg } : {}),
              codEnabled: raw?.codEnabled !== false,
              restaurantPhone: phone,
              helpline: phone
            };
            delete merged.riderTestingModePin;
            delete merged.riderTestingModePinHmac;
            delete merged.riderTestingModeIsMe;
            if (merged.offerTitle && (merged.offerTitle.includes('SMM') || merged.offerTitle.includes('Cryspy'))) {
              merged.offerTitle = merged.offerTitle.replace(/SMM Taj|SMM/gi, 'Savera');
            }
            if (raw && typeof raw.directDispatchOnPrep !== 'undefined') {
              this._directDispatchOnPrep = Boolean(raw.directDispatchOnPrep);
            }
            localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(merged));
            if (this.portalType === 'delivery' && nextBlocked) {
              this._pruneBlockedTestingModeOrdersLocal();
            } else if (this.portalType === 'delivery' && prevBlocked && !nextBlocked && typeof this.syncOrdersFromSupabase === 'function') {
              this.syncOrdersFromSupabase(true).catch(() => {});
            }
            if (typeof this.refreshDishesEffectiveStock === 'function') {
              this.refreshDishesEffectiveStock(merged);
            }
            if (this._isMeaningfulPayoutConfig(effectivePayoutCfg)) {
              this._cachedLivePayoutConfig = effectivePayoutCfg;
              try {
                localStorage.setItem('quickbite_payout_config', JSON.stringify(effectivePayoutCfg));
                const effectiveKmRate = raw.kmPayoutRate || effectivePayoutCfg?.flatLinear?.ratePerKm;
                if (effectiveKmRate) {
                  localStorage.setItem('quickbite_owner_km_rate', String(effectiveKmRate));
                }
              } catch {}
              if (this._isMeaningfulPayoutConfig(raw.payoutConfig)) {
                this.notifyChange('payout_config_updated', effectivePayoutCfg);
                this.notifyChange('km_rate_updated', { rate: raw.kmPayoutRate || effectivePayoutCfg?.flatLinear?.ratePerKm });
              }
            }
            this._hasSyncedLiveSettings = true;
            this._lastSettingsSyncTime = Date.now();
            const eventSettings = this.portalType === 'owner'
              ? { ...merged, riderTestingModePin: this.getOwnerTestingModePin() }
              : merged;
            this.notifyChange('settings', { settings: eventSettings, source: 'supabase' });
            return eventSettings;
          }
      } catch (err) {
        // Silently fall back to localStorage
      }
      return null;
    })().finally(() => {
      this._isSyncingSettings = null;
      if (this._pendingSettingsResync) {
        this._pendingSettingsResync = false;
        this.syncSettingsFromSupabase(true).catch(() => {});
      }
    });

    return this._isSyncingSettings;
  }

  async syncSettingsPatchToSupabase(patchFields, options = {}) {
    if (!patchFields || typeof window === 'undefined') return this.getSettings();
    try {
      if (!this._hasSyncedLiveSettings && !options.skipPreSync) {
        await this.syncSettingsFromSupabase(true).catch(() => null);
        if (!this._hasSyncedLiveSettings) {
          return {
            ...this.getSettings(),
            _syncedToCloud: false,
            _localOnly: true,
            _preSyncBlocked: true,
            _error: 'Loading latest store settings — please try saving again'
          };
        }
      }

      const cleanPatch = this._stripUndefinedSettingsKeys(patchFields);
      if (!this._isPlainSettingsObject(cleanPatch) || Object.keys(cleanPatch).length === 0) {
        return {
          ...this.getSettings(),
          _syncedToCloud: false,
          _localOnly: true,
          _error: 'Settings patch must contain at least one field'
        };
      }

      const actionBody = {
        patch: cleanPatch,
        ...(options.allowOverwriteDefaults ? { allowOverwriteDefaults: true } : {})
      };
      const res = await this._adminStoreAction('save_settings', actionBody);
      const serverSettings = this._isPlainSettingsObject(res?.settings) ? res.settings : null;
      if (serverSettings) {
        this._captureServerTestingModeState(serverSettings);
        const phone = serverSettings.restaurantPhone || serverSettings.helpline || DEFAULT_SETTINGS.restaurantPhone;
        const existingPayoutCfg = this._getStoredLivePayoutConfig();
        const effectivePayoutCfg = this._mergePayoutConfigLayers(existingPayoutCfg, serverSettings.payoutConfig);
        const merged = {
          ...DEFAULT_SETTINGS,
          ...serverSettings,
          ...(this._isMeaningfulPayoutConfig(effectivePayoutCfg) ? { payoutConfig: effectivePayoutCfg } : {}),
          codEnabled: serverSettings.codEnabled !== false,
          restaurantPhone: phone,
          helpline: phone
        };
        delete merged.riderTestingModePin;
        delete merged.riderTestingModePinHmac;
        delete merged.riderTestingModeIsMe;
        if (typeof serverSettings.directDispatchOnPrep !== 'undefined') {
          this._directDispatchOnPrep = Boolean(serverSettings.directDispatchOnPrep);
        }
        try {
          localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(merged));
        } catch {}
        if (this._isMeaningfulPayoutConfig(effectivePayoutCfg)) {
          this._cachedLivePayoutConfig = effectivePayoutCfg;
          try {
            localStorage.setItem('quickbite_payout_config', JSON.stringify(effectivePayoutCfg));
            const effectiveKmRate = serverSettings.kmPayoutRate || effectivePayoutCfg?.flatLinear?.ratePerKm;
            if (effectiveKmRate) {
              localStorage.setItem('quickbite_owner_km_rate', String(effectiveKmRate));
            }
          } catch {}
        }
        if (typeof this.refreshDishesEffectiveStock === 'function') {
          this.refreshDishesEffectiveStock(merged);
        }
        this._lastSettingsSyncTime = Date.now();
        const eventSettings = this.portalType === 'owner'
          ? { ...merged, riderTestingModePin: this.getOwnerTestingModePin() }
          : merged;
        this.notifyChange('settings', { settings: eventSettings, source: 'supabase_save' });
      }

      const committed = serverSettings || this.getSettings();
      this.broadcastSettings(cleanPatch);
      return {
        ...committed,
        ...(this.portalType === 'owner' ? { riderTestingModePin: this.getOwnerTestingModePin() } : {}),
        _syncedToCloud: true,
        _localOnly: false
      };
    } catch (err) {
      console.warn('[DataService] syncSettingsPatchToSupabase error:', err?.message || err);
      return { ...this.getSettings(), _syncedToCloud: false, _localOnly: true, _error: err?.message || 'Cloud sync failed' };
    }
  }

  async syncSettingsToSupabase(settings) {
    if (!settings || typeof window === 'undefined') return settings;
    try {
      if (!this._hasSyncedLiveSettings) {
        await this.syncSettingsFromSupabase(true).catch(() => null);
        if (!this._hasSyncedLiveSettings) {
          return {
            ...settings,
            _syncedToCloud: false,
            _localOnly: true,
            _preSyncBlocked: true,
            _error: 'Loading latest store settings — please try saving again'
          };
        }
      }
      const phone = settings.restaurantPhone || settings.helpline || DEFAULT_SETTINGS.restaurantPhone;
      const payloadSettings = {
        ...settings,
        restaurantPhone: phone,
        helpline: phone
      };

      // Always execute authoritative cloud sync via _adminStoreAction (which automatically checks & ensures owner/admin tokens)
      const res = await this._adminStoreAction('save_settings', { settings: payloadSettings });
      // Authoritative cloud sync succeeded; broadcast to other devices now that DB row is committed
      this.broadcastSettings(payloadSettings);
      return { ...payloadSettings, _syncedToCloud: true, _localOnly: false };
    } catch (err) {
      console.warn('[DataService] syncSettingsToSupabase error:', err?.message || err);
      return { ...settings, _syncedToCloud: false, _localOnly: true, _error: err?.message || 'Cloud sync failed' };
    }
  }

  subscribeToChanges(arg1, arg2) {
    if (typeof arg1 === 'string' && typeof arg2 === 'function') {
      return this.on(arg1, arg2);
    }
    const callback = typeof arg1 === 'function' ? arg1 : arg2;
    const handler = (e) => {
      if (typeof callback === 'function') {
        callback(e.detail?.type, e.detail);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('quickbite_data_changed', handler);
      return () => window.removeEventListener('quickbite_data_changed', handler);
    }
    return () => {};
  }

  on(eventName, callback) {
    if (typeof callback !== 'function') return () => {};
    if (!this._onListeners) this._onListeners = new WeakMap();
    let regTypes = this._onListeners.get(callback);
    if (!regTypes) {
      regTypes = new Set();
      this._onListeners.set(callback, regTypes);
    }
    const baseType = String(eventName || '').replace(/^change:/, '');
    if (regTypes.has(baseType)) {
      return () => {};
    }
    regTypes.add(baseType);
    const unsub = this.subscribeToChanges((type, detail) => {
      if (!eventName || eventName === '*' || eventName === type || eventName === `change:${type}`) {
        try {
          callback(detail);
        } catch (err) {
          console.warn('[DataService] on listener callback error:', err);
        }
      }
    });
    return () => {
      regTypes.delete(baseType);
      unsub();
    };
  }

  // --- CATEGORIES & CATEGORY IMAGES STORE ---
  getCategoryImages() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.CATEGORY_IMAGES);
      let map = {};
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed === 'object' && parsed !== null) {
          for (const [k, v] of Object.entries(parsed)) {
            if (v && typeof v === 'string' && !v.includes('unsplash.com')) {
              map[k] = sanitizeCategoryImageUrl(v);
            }
          }
        }
      }
      return { ...CANONICAL_CATEGORY_IMAGES, ...map };
    } catch {
      return { ...CANONICAL_CATEGORY_IMAGES };
    }
  }

  getAllCategoryImage() {
    try {
      const map = this.getCategoryImages();
      const custom = (map['all'] || map['cat-all'] || '').trim();
      if (custom && !custom.includes('unsplash.com')) return sanitizeCategoryImageUrl(custom);
    } catch {}
    return CANONICAL_CATEGORY_IMAGES['all'];
  }

  setAllCategoryImage(imageUrl) {
    const oldMap = this.getCategoryImages();
    const map = { ...oldMap };
    const sanitized = imageUrl && typeof imageUrl === 'string' && imageUrl.trim()
      ? sanitizeCategoryImageUrl(imageUrl.trim())
      : '';

    if (sanitized) {
      map['all'] = sanitized;
      map['cat-all'] = sanitized;
    } else {
      delete map['all'];
      delete map['cat-all'];
    }

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEYS.CATEGORY_IMAGES, JSON.stringify(map));
    }
    this.notifyChange('categories');

    // Dual-resolution: synchronous callers get map immediately, async callers await authoritative server confirmation for both keys in one request
    const serverPromise = (async () => {
      if (!this.isStaffAuthorized()) {
        console.warn('[DataService] setAllCategoryImage: Staff token missing. Saved to localStorage only.');
        return { ...map, _syncedToCloud: false, _localOnly: true };
      }
      try {
        await this._adminStoreAction('save_category_images', { images: map });
        return { ...map, _syncedToCloud: true, _localOnly: false };
      } catch (err) {
        console.warn('[DataService] setAllCategoryImage server persistence failed, rolling back:', err?.message || err);
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(STORAGE_KEYS.CATEGORY_IMAGES, JSON.stringify(oldMap));
        }
        this.notifyChange('categories');
        throw err;
      }
    })();

    const result = { ...map };
    result.then = (onF, onR) => serverPromise.then(onF, onR);
    result.catch = (onR) => serverPromise.catch(onR);
    result.finally = (onFn) => serverPromise.finally(onFn);
    return result;
  }

  saveCategoryImage(idOrSlug, imageUrl) {
    if (!idOrSlug) return null;
    const oldMap = this.getCategoryImages();
    const map = { ...oldMap };
    const sanitized = imageUrl && typeof imageUrl === 'string' && imageUrl.trim()
      ? sanitizeCategoryImageUrl(imageUrl.trim())
      : '';

    const keysToUpdate = new Set([String(idOrSlug)]);
    if (typeof localStorage !== 'undefined') {
      try {
        const rawCats = localStorage.getItem(STORAGE_KEYS.CATEGORIES);
        const catsList = rawCats ? JSON.parse(rawCats) : null;
        if (Array.isArray(catsList)) {
          const matched = catsList.find(c => c && (c.id === idOrSlug || c.slug === idOrSlug));
          if (matched?.id) keysToUpdate.add(String(matched.id));
          if (matched?.slug) keysToUpdate.add(String(matched.slug));
        }
      } catch {}
    }

    for (const key of keysToUpdate) {
      if (sanitized) {
        map[key] = sanitized;
      } else {
        delete map[key];
      }
    }
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEYS.CATEGORY_IMAGES, JSON.stringify(map));
    }
    this.notifyChange('categories');

    // Dual-resolution: synchronous callers get the map immediately, async callers await authoritative server confirmation
    const serverPromise = (async () => {
      if (!this.isStaffAuthorized()) {
        console.warn('[DataService] saveCategoryImage: Staff token missing. Saved to localStorage only.');
        return { ...map, _syncedToCloud: false, _localOnly: true };
      }
      try {
        await this._adminStoreAction('save_category_images', { images: map });
        return { ...map, _syncedToCloud: true, _localOnly: false };
      } catch (err) {
        console.warn('[DataService] saveCategoryImage server persistence failed, rolling back:', err?.message || err);
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(STORAGE_KEYS.CATEGORY_IMAGES, JSON.stringify(oldMap));
        }
        this.notifyChange('categories');
        throw err;
      }
    })();

    const result = { ...map };
    result.then = (onF, onR) => serverPromise.then(onF, onR);
    result.catch = (onR) => serverPromise.catch(onR);
    result.finally = (onFn) => serverPromise.finally(onFn);
    return result;
  }

  removeCategoryImage(idOrSlug) {
    if (!idOrSlug) return null;
    return this.saveCategoryImage(idOrSlug, '');
  }

  isComboCategory(cat) {
    return isComboCategory(cat);
  }

  isComboDish(dish) {
    return isComboDish(dish);
  }

  normalizeComboItems(raw) {
    return normalizeComboItems(raw);
  }

  parseComboItemsFromText(text) {
    return parseComboItemsFromText(text);
  }

  _sortCategoriesList(list) {
    if (!Array.isArray(list)) return [];
    return list.slice().sort((a, b) => {
      const orderA = normalizeSortOrder(a?.sortOrder ?? a?.sort_order);
      const orderB = normalizeSortOrder(b?.sortOrder ?? b?.sort_order);
      if (orderA !== null && orderB !== null && orderA !== orderB) {
        return orderA - orderB;
      }
      if (orderA !== null && orderB === null) return -1;
      if (orderA === null && orderB !== null) return 1;

      const comboA = isComboCategory(a) ? 0 : 1;
      const comboB = isComboCategory(b) ? 0 : 1;
      if (comboA !== comboB) return comboA - comboB;
      return 0;
    });
  }

  getCategories() {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.CATEGORIES);
      let list = data ? JSON.parse(data) : DEFAULT_CATEGORIES;
      if (!Array.isArray(list) || list.length === 0 || list.some(c => c.id === 'cat-mandi' || c.id === 'cat-mutton' || c.id === 'cat-soups')) {
        list = DEFAULT_CATEGORIES;
        localStorage.setItem(STORAGE_KEYS.CATEGORIES, JSON.stringify(DEFAULT_CATEGORIES));
      }
      const customImages = this.getCategoryImages();
      // Enrich categories with user custom photos first, then default photos, keeping explicit sortOrder & Combos first
      const enriched = list.map(cat => {
        const sortOrder = normalizeSortOrder(cat.sortOrder ?? cat.sort_order);
        const customImg = (customImages[cat.id] || (cat.slug ? customImages[cat.slug] : '') || cat.image || '').trim();
        if (customImg && !customImg.includes('unsplash.com')) {
          return { ...cat, sortOrder, image: sanitizeCategoryImageUrl(customImg) };
        }
        const match = DEFAULT_CATEGORIES.find(d => d.id === cat.id || d.slug === cat.slug);
        if (match && match.image && !match.image.includes('unsplash.com')) {
          return { ...cat, sortOrder, image: sanitizeCategoryImageUrl(match.image) };
        }
        const canonical = CANONICAL_CATEGORY_IMAGES[cat.slug] || CANONICAL_CATEGORY_IMAGES[cat.id] || '';
        return { ...cat, sortOrder, image: sanitizeCategoryImageUrl(canonical || cat.image || '') };
      });
      return this._sortCategoriesList(enriched);
    } catch {
      return this._sortCategoriesList(DEFAULT_CATEGORIES);
    }
  }

  saveCategories(categories, options = {}) {
    const sorted = Array.isArray(categories) ? this._sortCategoriesList(categories) : categories;
    localStorage.setItem(STORAGE_KEYS.CATEGORIES, JSON.stringify(sorted));
    if (!options?.skipImageSync && Array.isArray(sorted)) {
      const customImages = this.getCategoryImages();
      let hasNew = false;
      sorted.forEach(cat => {
        if (cat && cat.image && typeof cat.image === 'string' && cat.image.trim()) {
          const trimmed = sanitizeCategoryImageUrl(cat.image.trim());
          if (cat.id && customImages[cat.id] !== trimmed) {
            customImages[cat.id] = trimmed;
            hasNew = true;
          }
          if (cat.slug && customImages[cat.slug] !== trimmed) {
            customImages[cat.slug] = trimmed;
            hasNew = true;
          }
        }
      });
      if (hasNew) {
        try {
          localStorage.setItem(STORAGE_KEYS.CATEGORY_IMAGES, JSON.stringify(customImages));
          if (this.isStaffAuthorized() && typeof window !== 'undefined') {
            this._adminStoreAction('save_category_images', { images: customImages }).catch((err) => {
              console.warn('[DataService] Persist category_images error:', err?.message || err);
            });
          }
        } catch {}
      }
    }
    this.notifyChange('categories');
  }

  async ensureCombosCategory() {
    const categories = this.getCategories();
    const existing = categories.find(c => isComboCategory(c));
    if (existing) return existing;

    const comboImg = CANONICAL_CATEGORY_IMAGES['combos'];
    const comboCat = {
      id: 'cat-combos',
      name: 'Combos',
      emoji: '🍱',
      image: comboImg,
      slug: 'combos'
    };

    const prevCategories = [...categories];
    this.saveCategories([comboCat, ...categories]);

    try {
      if (this.isStaffAuthorized() && typeof window !== 'undefined') {
        await this._adminStoreAction('save_category', { category: comboCat });
      } else if (supabase) {
        const { error } = await supabase.from('categories').upsert([comboCat]);
        if (error) console.warn('[DataService] Direct supabase ensureCombosCategory error:', error.message);
      }
    } catch (err) {
      console.warn('[DataService] ensureCombosCategory server error:', err?.message || err);
      if (this.isStaffAuthorized()) {
        this.saveCategories(prevCategories);
        throw err;
      }
    }
    return comboCat;
  }

  addCategory(category) {
    const list = this.getCategories();
    const slug = category.slug || category.name.toLowerCase().replace(/[^a-z0-9]/g, '-');
    const existing = list.find(c => (category.id && c.id === category.id) || (slug && c.slug === slug));
    if (existing) {
      return {
        ...existing,
        then: (onF) => Promise.resolve(existing).then(onF),
        catch: () => Promise.resolve(existing)
      };
    }
    const imageVal = sanitizeCategoryImageUrl((category.image || '').trim());
    const sortOrder = normalizeSortOrder(category.sortOrder ?? category.sort_order);
    const cornerId = (category.cornerId ?? category.corner_id)
      ? String(category.cornerId ?? category.corner_id).trim().toLowerCase()
      : null;
    const newCat = {
      id: (category.id && String(category.id).trim()) ? String(category.id).trim() : ('cat-' + Date.now()),
      name: category.name.trim(),
      emoji: category.emoji || '🍽️',
      image: imageVal,
      slug: slug,
      sortOrder,
      cornerId
    };
    const prevCatImages = this.getCategoryImages();
    list.push(newCat);
    this.saveCategories(list, { skipImageSync: true });
    if (newCat.image && typeof localStorage !== 'undefined') {
      try {
        const nextImgs = { ...prevCatImages, [newCat.id]: newCat.image };
        if (newCat.slug) nextImgs[newCat.slug] = newCat.image;
        localStorage.setItem(STORAGE_KEYS.CATEGORY_IMAGES, JSON.stringify(nextImgs));
      } catch {}
    }

    const payload = {
      id: newCat.id,
      name: newCat.name,
      emoji: newCat.emoji,
      slug: newCat.slug,
      sort_order: newCat.sortOrder,
      corner_id: newCat.cornerId
    };
    if (newCat.image) payload.image = newCat.image;

    const serverPromise = (async () => {
      try {
        if (this.isStaffAuthorized() && typeof window !== 'undefined') {
          await this._adminStoreAction('add_category', { category: payload });
        } else if (supabase) {
          const { error } = await supabase.from('categories').insert([payload]);
          if (error) console.warn('[DataService] Direct supabase addCategory error:', error.message);
        }
        if (newCat.image) {
          await this.saveCategoryImage(newCat.id, newCat.image)?.catch?.(() => {});
        }
      } catch (err) {
        console.warn('[DataService] addCategory server error:', err?.message || err);
        if (this.isStaffAuthorized()) {
          const curList = this.getCategories().filter(c => c.id !== newCat.id);
          this.saveCategories(curList);
          localStorage.setItem(STORAGE_KEYS.CATEGORY_IMAGES, JSON.stringify(prevCatImages));
          throw err;
        }
      }
      return newCat;
    })();

    const result = { ...newCat };
    result.then = (onF, onR) => serverPromise.then(onF, onR);
    result.catch = (onR) => serverPromise.catch(onR);
    return result;
  }

  updateCategory(id, updatedData) {
    const list = this.getCategories();
    const idx = list.findIndex(c => c.id === id || c.slug === id);
    if (idx !== -1) {
      const prevCat = { ...list[idx] };
      const prevDishes = this.getDishes().map(d => ({ ...d }));
      const prevCatImages = this.getCategoryImages();
      list[idx] = { ...list[idx], ...updatedData };
      let hasUpdatedImage = false;
      let sanitizedUpdatedImage = '';
      if (list[idx].image !== undefined) {
        sanitizedUpdatedImage = sanitizeCategoryImageUrl(list[idx].image);
        list[idx].image = sanitizedUpdatedImage;
        hasUpdatedImage = true;
      }

      const hasCornerUpdate = updatedData.cornerId !== undefined || updatedData.corner_id !== undefined;
      const prevCornerId = prevCat.cornerId ? String(prevCat.cornerId).trim().toLowerCase() : null;
      let nextCornerId = prevCornerId;
      if (hasCornerUpdate) {
        const rawCid = updatedData.cornerId ?? updatedData.corner_id;
        nextCornerId = rawCid && String(rawCid).trim() ? String(rawCid).trim().toLowerCase() : null;
        list[idx].cornerId = nextCornerId;
      }
      const cornerMoved = hasCornerUpdate && nextCornerId !== prevCornerId;
      const nameChanged = Boolean(updatedData.name && updatedData.name !== prevCat.name);
      const prevCornerPricing = cornerMoved ? this.getCornerPricing().map(p => ({ ...p })) : null;

      // Cascade category name & corner assignment changes to dishes inside this category
      let dishesChanged = false;
      if (nameChanged || cornerMoved) {
        const dishes = this.getDishes();
        const catIdKey = list[idx].id;
        const catSlugKey = list[idx].slug;
        const movedDishIds = new Set();
        dishes.forEach(d => {
          if (d && (d.category === catIdKey || (catSlugKey && d.category === catSlugKey))) {
            if (nameChanged) d.categoryName = updatedData.name;
            if (cornerMoved) {
              d.cornerId = nextCornerId;
              d.corner_id = nextCornerId;
              if (d.id) movedDishIds.add(String(d.id));
            }
            dishesChanged = true;
          }
        });
        if (dishesChanged) this.saveDishes(dishes);
        if (cornerMoved && movedDishIds.size > 0) {
          const pricing = [...this.getCornerPricing()];
          if (nextCornerId === null) {
            this.saveCornerPricingCache(pricing.filter(p => !movedDishIds.has(String(p?.dish_id || p?.dishId || ''))));
          } else {
            this.saveCornerPricingCache(pricing.map(p => (
              movedDishIds.has(String(p?.dish_id || p?.dishId || ''))
                ? { ...p, corner_id: nextCornerId }
                : p
            )));
          }
        }
      }

      const updatePayload = {
        name: list[idx].name,
        emoji: list[idx].emoji,
        slug: list[idx].slug
      };
      if (list[idx].image !== undefined) updatePayload.image = list[idx].image;
      if (hasCornerUpdate) {
        updatePayload.corner_id = nextCornerId;
      }
      if (updatedData.sortOrder !== undefined || updatedData.sort_order !== undefined) {
        const normalizedOrder = normalizeSortOrder(updatedData.sortOrder ?? updatedData.sort_order);
        list[idx].sortOrder = normalizedOrder;
        updatePayload.sort_order = normalizedOrder;
      }
      this.saveCategories(list, { skipImageSync: true });
      if (hasUpdatedImage && typeof localStorage !== 'undefined') {
        try {
          const nextImgs = { ...prevCatImages };
          if (sanitizedUpdatedImage) {
            nextImgs[list[idx].id] = sanitizedUpdatedImage;
            if (list[idx].slug) nextImgs[list[idx].slug] = sanitizedUpdatedImage;
          } else {
            delete nextImgs[list[idx].id];
            if (list[idx].slug) delete nextImgs[list[idx].slug];
          }
          localStorage.setItem(STORAGE_KEYS.CATEGORY_IMAGES, JSON.stringify(nextImgs));
        } catch {}
      }

      const serverPromise = (async () => {
        try {
          if (this.isStaffAuthorized() && typeof window !== 'undefined') {
            await this._adminStoreAction('update_category', { id: list[idx].id, updates: updatePayload });
          } else if (supabase) {
            const { error } = await supabase.from('categories').update(updatePayload).eq('id', list[idx].id);
            if (error) console.warn('[DataService] Direct supabase updateCategory error:', error.message);
            if (nameChanged) {
              const catSlug = list[idx].slug || list[idx].id;
              await supabase.from('dishes').update({ category_name: updatedData.name }).or(`category.eq.${list[idx].id},category.eq.${catSlug}`);
            }
          }
          if (hasUpdatedImage) {
            const sanitized = sanitizedUpdatedImage;
            await this.saveCategoryImage(list[idx].id, sanitized)?.catch?.(() => {});
          }
        } catch (err) {
          console.warn('[DataService] updateCategory server error:', err?.message || err);
          if (this.isStaffAuthorized()) {
            list[idx] = prevCat;
            this.saveCategories(list, { skipImageSync: true });
            if (dishesChanged) this.saveDishes(prevDishes);
            if (prevCornerPricing) this.saveCornerPricingCache(prevCornerPricing);
            localStorage.setItem(STORAGE_KEYS.CATEGORY_IMAGES, JSON.stringify(prevCatImages));
            throw err;
          }
        }
        return list[idx];
      })();

      const result = { ...list[idx] };
      result.then = (onF, onR) => serverPromise.then(onF, onR);
      result.catch = (onR) => serverPromise.catch(onR);
      return result;
    }
    return null;
  }

  async updateCategorySortOrder(id, sortOrder) {
    const list = this.getCategories();
    const idx = list.findIndex(c => c.id === id || c.slug === id);
    if (idx === -1) return null;

    const normalized = normalizeSortOrder(sortOrder);
    const prevCategories = list.map(c => ({ ...c }));
    list[idx] = { ...list[idx], sortOrder: normalized };
    this.saveCategories(list);

    try {
      if (this.isStaffAuthorized() && typeof window !== 'undefined') {
        await this._adminStoreAction('update_category', { id: list[idx].id, updates: { sort_order: normalized } });
      } else if (supabase) {
        const { error } = await supabase.from('categories').update({ sort_order: normalized }).eq('id', list[idx].id);
        if (error) console.warn('[DataService] Direct supabase updateCategorySortOrder error:', error.message);
      }
    } catch (err) {
      console.warn('[DataService] updateCategorySortOrder server error:', err?.message || err);
      if (this.isStaffAuthorized()) {
        this.saveCategories(prevCategories);
        throw err;
      }
    }
    return list[idx];
  }

  async reorderCategories(orderedCategoryIds) {
    const prevCategories = this.getCategories().map(c => ({ ...c }));
    const nextList = applySubsetSlotOrder(prevCategories, orderedCategoryIds);
    const prevOrderById = new Map(prevCategories.map(c => [String(c.id), normalizeSortOrder(c.sortOrder ?? c.sort_order)]));
    const changedItems = nextList
      .filter(c => c && c.id && prevOrderById.get(String(c.id)) !== c.sortOrder)
      .map(c => ({ id: c.id, sort_order: c.sortOrder }));

    if (changedItems.length === 0) {
      return prevCategories;
    }

    this._muteCategoriesRealtimeUntil = Date.now() + 3000;
    this.saveCategories(nextList);

    try {
      if (this.isStaffAuthorized() && typeof window !== 'undefined') {
        await this._adminStoreAction('reorder_categories', { items: changedItems });
      } else if (supabase) {
        for (const item of changedItems) {
          const { error } = await supabase.from('categories').update({ sort_order: item.sort_order }).eq('id', item.id);
          if (error) console.warn('[DataService] Direct supabase reorderCategories error:', error.message);
        }
      }
      this._lastCategoriesSyncTime = Date.now();
    } catch (err) {
      console.warn('[DataService] reorderCategories server error:', err?.message || err);
      if (this.isStaffAuthorized()) {
        this.saveCategories(prevCategories);
        throw err;
      }
    } finally {
      this._muteCategoriesRealtimeUntil = Date.now() + 1200;
    }
    return nextList;
  }

  async placeCategoryAtPosition(categoryId, targetPos, baseOrderedIds = null) {
    const currentList = this.getCategories();
    const ids = (Array.isArray(baseOrderedIds) && baseOrderedIds.length > 0)
      ? baseOrderedIds
      : currentList.map(c => c.id);
    const nextIds = moveIdInOrderedList(ids, categoryId, targetPos);
    return this.reorderCategories(nextIds);
  }

  deleteCategory(id) {
    const list = this.getCategories();
    const cat = list.find(c => c.id === id || c.slug === id);
    if (!cat) return { success: false, then: (fn) => Promise.resolve(false).then(fn), catch: () => Promise.resolve(false) };

    const prevCategories = [...list];
    const prevDishes = this.getDishes();
    const prevCatImages = this.getCategoryImages();

    const filtered = list.filter(c => c.id !== id && c.slug !== id);
    this.saveCategories(filtered);

    // Cascade remove orphaned dishes belonging to this deleted category
    const catKey = cat.slug || cat.id;
    const remainingDishes = prevDishes.filter(d => d && d.category !== catKey && d.category !== cat.id && d.category !== cat.slug);
    if (remainingDishes.length !== prevDishes.length) {
      this.saveDishes(remainingDishes);
    }

    const serverPromise = (async () => {
      try {
        if (this.isStaffAuthorized() && typeof window !== 'undefined') {
          await this._adminStoreAction('delete_category', { id: cat.id, catKey });
          this.removeCategoryImage(cat.id)?.catch?.(() => {});
          if (cat.slug) this.removeCategoryImage(cat.slug)?.catch?.(() => {});
        } else if (supabase) {
          if (catKey) {
            await supabase.from('dishes').delete().or(`category.eq.${catKey},category.eq.${cat?.id || ''}`);
          }
          const { error } = await supabase.from('categories').delete().eq('id', cat.id);
          if (error) console.warn('[DataService] Direct supabase deleteCategory error:', error.message);
          this.removeCategoryImage(cat.id)?.catch?.(() => {});
          if (cat.slug) this.removeCategoryImage(cat.slug)?.catch?.(() => {});
        } else {
          this.removeCategoryImage(cat.id)?.catch?.(() => {});
          if (cat.slug) this.removeCategoryImage(cat.slug)?.catch?.(() => {});
        }
      } catch (err) {
        console.warn('[DataService] deleteCategory server error:', err?.message || err);
        if (this.isStaffAuthorized() && cat) {
          this.saveCategories(prevCategories);
          this.saveDishes(prevDishes);
          localStorage.setItem(STORAGE_KEYS.CATEGORY_IMAGES, JSON.stringify(prevCatImages));
          throw err;
        }
      }
      return true;
    })();

    const result = { success: true };
    result.then = (onF, onR) => serverPromise.then(onF, onR);
    result.catch = (onR) => serverPromise.catch(onR);
    return result;
  }

  _getCustomDishTimestamp(dish) {
    if (dish?.createdAt) {
      const t = new Date(dish.createdAt).getTime();
      if (Number.isFinite(t)) return t;
    }
    const m = /^(?:d_|item-)(\d{10,})$/.exec(String(dish?.id || ''));
    return m ? Number(m[1]) : 0;
  }

  _getDishComboPriority(dish) {
    if (!dish || typeof dish !== 'object') return 2;
    if (dish.isCombo === false || dish.is_combo === false) {
      return 2; // Explicitly disabled from being forced first
    }
    if (dish.isCombo === true || dish.is_combo === true || isComboCategory({ slug: dish.category, name: dish.categoryName })) {
      return 0; // Dedicated Combos category / explicitly flagged combos always appear first
    }
    if (/\bcombos?\b/i.test(String(dish.badge || ''))) {
      return 1; // Combo-badged dishes appear before regular dishes
    }
    return 2;
  }

  _sortDishesList(list) {
    if (!Array.isArray(list)) return [];
    const defaultDishOrderMap = new Map(DEFAULT_DISHES.map((dish, i) => [dish.id, i]));
    return list.slice().sort((a, b) => {
      const orderA = normalizeSortOrder(a?.sortOrder ?? a?.sort_order);
      const orderB = normalizeSortOrder(b?.sortOrder ?? b?.sort_order);
      if (orderA !== null && orderB !== null && orderA !== orderB) {
        return orderA - orderB;
      }
      if (orderA !== null && orderB === null) return -1;
      if (orderA === null && orderB !== null) return 1;

      const comboRankA = this._getDishComboPriority(a);
      const comboRankB = this._getDishComboPriority(b);
      if (comboRankA !== comboRankB) return comboRankA - comboRankB;

      const posA = defaultDishOrderMap.has(a.id) ? defaultDishOrderMap.get(a.id) : -1;
      const posB = defaultDishOrderMap.has(b.id) ? defaultDishOrderMap.get(b.id) : -1;
      if (posA !== posB) return posA - posB;
      if (posA === -1 && posB === -1) {
        const tsA = this._getCustomDishTimestamp(a);
        const tsB = this._getCustomDishTimestamp(b);
        if (tsA && tsB && tsA !== tsB) return tsB - tsA;
      }
      return 0;
    });
  }

  getDishes() {
    const currentSettings = this.getSettings();
    const todayKey = getOperationalDayKey();
    const settingsSig = `${Boolean(currentSettings?.returnStockEveryDay)}|${currentSettings?.returnStockEnabledDate || ''}|${todayKey}`;

    if (this.dishesCache && Array.isArray(this.dishesCache) && this.dishesCache.length > 0) {
      if (this._lastDishesEffectiveSig !== settingsSig) {
        let didChangeStock = false;
        this.dishesCache = this.dishesCache.map(d => {
          const rawInStock = d.rawInStock !== undefined ? d.rawInStock !== false : (d.in_stock !== false && d.inStock !== false);
          const stockOutDate = normalizeOperationalDayKey(d.stockOutDate ?? d.stock_out_date) || null;
          const stockOutMode = (d.stockOutMode ?? d.stock_out_mode) || null;
          const cornerId = (d.cornerId ?? d.corner_id) ? String(d.cornerId ?? d.corner_id).trim().toLowerCase() : null;
          const portionVariants = normalizePortionVariants(d.portionVariants ?? d.portion_variants);
          const effectiveDishStock = resolveEffectiveDishInStock({ inStock: rawInStock, stockOutDate, stockOutMode }, currentSettings);
          const effectiveInStock = resolveEffectivePortionsInStock({ portionVariants }, effectiveDishStock);
          if (Boolean(d.inStock !== false) !== effectiveInStock) {
            didChangeStock = true;
          }
          return {
            ...d,
            cornerId,
            rawInStock,
            stockOutDate,
            stockOutMode,
            ...(portionVariants ? { portionVariants } : { portionVariants: null }),
            inStock: effectiveInStock
          };
        });
        this._lastDishesEffectiveSig = settingsSig;
        if (didChangeStock) {
          try {
            localStorage.setItem(STORAGE_KEYS.DISHES, JSON.stringify(this.dishesCache));
          } catch {}
        }
      }
      return this.dishesCache;
    }
    let list = null;
    try {
      const data = localStorage.getItem(STORAGE_KEYS.DISHES);
      if (data) {
        list = JSON.parse(data);
      }
    } catch {}
    if (!Array.isArray(list) || list.length === 0) {
      list = [...DEFAULT_DISHES];
    }
    const defaultDishMap = new Map(DEFAULT_DISHES.map(d => [d.id, d]));
    list = list.map(d => {
      const def = defaultDishMap.get(d.id);
      if (def && (!d.image || (d.image.includes('unsplash.com') && !def.image.includes('unsplash.com')))) {
        d.image = def.image;
      }
      return d;
    });
    list = this._sortDishesList(list);
    this.dishesCache = list.map(d => {
      const rawInStock = d.rawInStock !== undefined ? d.rawInStock !== false : (d.in_stock !== false && d.inStock !== false);
      const stockOutDate = normalizeOperationalDayKey(d.stockOutDate ?? d.stock_out_date) || null;
      const stockOutMode = (d.stockOutMode ?? d.stock_out_mode) || null;
      const cornerId = (d.cornerId ?? d.corner_id) ? String(d.cornerId ?? d.corner_id).trim().toLowerCase() : null;
      const portionVariants = normalizePortionVariants(d.portionVariants ?? d.portion_variants);
      const detailOptions = normalizeDetailOptions(d.detailOptions ?? d.detail_options);
      const effectiveDishStock = resolveEffectiveDishInStock({ inStock: rawInStock, stockOutDate, stockOutMode }, currentSettings);
      return {
        ...d,
        cornerId,
        rawInStock,
        stockOutDate,
        stockOutMode,
        inStock: resolveEffectivePortionsInStock({ portionVariants }, effectiveDishStock),
        isCombo: isComboDish(d),
        comboItems: normalizeComboItems(d.comboItems ?? d.combo_items),
        ...(portionVariants ? { portionVariants } : { portionVariants: null }),
        ...(detailOptions ? { detailOptions } : { detailOptions: null }),
        sortOrder: normalizeSortOrder(d.sortOrder ?? d.sort_order),
        image: sanitizeDishImageUrl(d.image),
          availableDays: (Array.isArray(d.availableDays) && d.availableDays.length > 0) ? d.availableDays : ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
          timeRestricted: Boolean(d.timeRestricted),
          availableFrom: d.availableFrom || '',
          availableTo: d.availableTo || ''
      };
    });
    this._lastDishesEffectiveSig = settingsSig;
    return this.dishesCache;
  }

  getDishById(id) {
    if (!id) return null;
    const cleanId = String(id).replace(/^card-/, '').trim();
    const dishes = this.getDishes();
    return dishes.find(d => d.id === cleanId || d.id === id) || null;
  }

  saveDishes(dishes) {
    if (!Array.isArray(dishes)) return;
    const sorted = this._sortDishesList(dishes);
    const sanitizedDishes = sorted.map(d => ({
      ...d,
      image: sanitizeDishImageUrl(d.image)
    }));
    this.dishesCache = sanitizedDishes;

    // 1. Always persist complete high-resolution data to IndexedDB (No 5MB limit)
    idbSet('dishes', sanitizedDishes).catch(err => {
      console.warn('[DataService] idbSet dishes error:', err);
    });

    // 2. Try to persist to localStorage safely
    try {
      localStorage.setItem(STORAGE_KEYS.DISHES, JSON.stringify(sanitizedDishes));
    } catch (quotaErr) {
      console.warn('[DataService] LocalStorage quota reached for full dishes payload. Keeping full data in IndexedDB and saving optimized copy to localStorage:', quotaErr?.message || quotaErr);
      try {
        // Strip excessive base64 strings only for localStorage copy so localStorage doesn't throw QuotaExceededError
        const safeLocalDishes = sanitizedDishes.map(d => {
          if (d.image && d.image.startsWith('data:') && d.image.length > 40000) {
            return { ...d, image: '' };
          }
          return d;
        });
        localStorage.setItem(STORAGE_KEYS.DISHES, JSON.stringify(safeLocalDishes));
      } catch {
        // IndexedDB holds the authoritative data
      }
    }

    this.notifyChange('dishes');
  }

  // --- UPLOADED IMAGES GALLERY ---
  getUploadedImages() {
    if (this.uploadedImagesCache && Array.isArray(this.uploadedImagesCache)) {
      return this.uploadedImagesCache;
    }
    try {
      const stored = localStorage.getItem(STORAGE_KEYS.UPLOADED_IMAGES);
      if (stored) {
        this.uploadedImagesCache = JSON.parse(stored);
        return this.uploadedImagesCache;
      }
    } catch {}
    this.uploadedImagesCache = [];
    return this.uploadedImagesCache;
  }

  async saveUploadedImage(url, name = 'Custom Upload') {
    if (!url) return null;
    const uploads = [...this.getUploadedImages()];
    const existingIdx = uploads.findIndex(u => u.url === url);
    if (existingIdx !== -1) {
      const [item] = uploads.splice(existingIdx, 1);
      item.uploadedAt = Date.now();
      uploads.unshift(item);
    } else {
      const newItem = {
        id: 'upload-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        url: url,
        name: name || 'Uploaded Photo',
        uploadedAt: Date.now()
      };
      uploads.unshift(newItem);
    }

    const trimmed = uploads.slice(0, 50);
    this.uploadedImagesCache = trimmed;

    // 1. Persist to IndexedDB
    idbSet('uploaded_images', trimmed).catch(() => {});

    // 2. Persist to localStorage safely
    try {
      localStorage.setItem(STORAGE_KEYS.UPLOADED_IMAGES, JSON.stringify(trimmed));
    } catch (quotaErr) {
      try {
        localStorage.setItem(STORAGE_KEYS.UPLOADED_IMAGES, JSON.stringify(trimmed.slice(0, 5)));
      } catch {}
    }

    this.notifyChange('uploaded_images');
    return uploads[0];
  }

  async deleteUploadedImage(idOrUrl) {
    const uploads = this.getUploadedImages().filter(u => u.id !== idOrUrl && u.url !== idOrUrl);
    this.uploadedImagesCache = uploads;
    idbSet('uploaded_images', uploads).catch(() => {});
    try {
      localStorage.setItem(STORAGE_KEYS.UPLOADED_IMAGES, JSON.stringify(uploads));
    } catch {}
    this.notifyChange('uploaded_images');
    return true;
  }

  addDish(dishData) {
    const list = this.getDishes();
    const sanitizedImage = sanitizeDishImageUrl(dishData.image) || '/api/r2-image?key=dishes/crispy-chicken.jpg';
    const rawInStock = dishData.inStock !== false;
    const stockOutMode = rawInStock ? null : ((dishData.stockOutMode ?? dishData.stock_out_mode) || null);
    const stockOutDate = rawInStock
      ? null
      : (stockOutMode === 'manual' ? null : (normalizeOperationalDayKey(dishData.stockOutDate ?? dishData.stock_out_date) || getOperationalDayKey()));
    const cornerId = (dishData.cornerId ?? dishData.corner_id) ? String(dishData.cornerId ?? dishData.corner_id).trim().toLowerCase() : null;
    let dishIdTs = Date.now();
    while (list.some(d => d && d.id === ('item-' + dishIdTs))) {
      dishIdTs += 1;
    }
    const comboItems = normalizeComboItems(dishData.comboItems ?? dishData.combo_items);
    const portionVariants = normalizePortionVariants(dishData.portionVariants ?? dishData.portion_variants);
    const detailOptions = normalizeDetailOptions(dishData.detailOptions ?? dishData.detail_options);
    const effectiveRawInStock = portionVariants
      ? (rawInStock && portionVariants.portions.some(p => p.inStock !== false))
      : rawInStock;
    const trimmedDesc = typeof dishData.desc === 'string' ? dishData.desc.trim() : '';
    const rawCalInput = String(dishData.calories || '').trim();
    const resolvedCalories = rawCalInput
      ? (/\bkcal\b/i.test(rawCalInput) ? rawCalInput : formatCaloriesValue(rawCalInput))
      : estimateDishCalories(dishData);
    const newDish = {
      id: 'item-' + dishIdTs,
      createdAt: new Date().toISOString(),
      name: dishData.name.trim(),
      category: dishData.category,
      categoryName: dishData.categoryName || '',
      cornerId,
      ...(dishData.cornerPrice !== undefined ? { cornerPrice: Number(dishData.cornerPrice) } : {}),
      ...(dishData.ownerMarkup !== undefined ? { ownerMarkup: Number(dishData.ownerMarkup) } : {}),
      price: parseFloat(dishData.price) || 199,
      originalPrice: dishData.originalPrice !== undefined ? (parseFloat(dishData.originalPrice) || null) : null,
      isCombo: (typeof dishData.isCombo === 'boolean')
        ? dishData.isCombo
        : (isComboCategory({ slug: dishData.category, name: dishData.categoryName }) || /\bcombos?\b/i.test(String(dishData.badge || ''))),
      sortOrder: normalizeSortOrder(dishData.sortOrder ?? dishData.sort_order),
      rating: '',
      image: sanitizedImage,
      badge: dishData.badge !== undefined ? dishData.badge : '',
      r2Key: dishData.r2Key || '',
      time: dishData.time || '10 - 15 mins',
      calories: resolvedCalories,
      diet: dishData.diet || 'Fresh Daily',
      desc: trimmedDesc || (comboItems.length > 0 ? comboItems.join(' + ') : `${dishData.name} prepared fresh in our kitchen with premium ingredients.`),
      comboItems,
      ...(portionVariants ? { portionVariants } : { portionVariants: null }),
      ...(detailOptions ? { detailOptions } : { detailOptions: null }),
      rawInStock: effectiveRawInStock,
      stockOutDate,
      stockOutMode,
      inStock: effectiveRawInStock,
        availableDays: (Array.isArray(dishData.availableDays) && dishData.availableDays.length > 0) ? dishData.availableDays : ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
        timeRestricted: Boolean(dishData.timeRestricted),
        availableFrom: (dishData.availableFrom || '').trim(),
        availableTo: (dishData.availableTo || '').trim()
    };
    list.unshift(newDish);
    this.saveDishes(list);

    // Asynchronously insert into Supabase (Guard: NEVER save raw Base64 data to Supabase)
    const remoteDishImage = (newDish.image && !newDish.image.startsWith('data:'))
      ? sanitizeDishImageUrl(newDish.image)
      : '/api/r2-image?key=dishes/crispy-chicken.jpg';

    const dishPayload = {
      id: newDish.id,
      name: newDish.name,
      category: newDish.category,
      category_name: newDish.categoryName,
      corner_id: newDish.cornerId || null,
      price: newDish.price,
      original_price: newDish.originalPrice !== undefined ? newDish.originalPrice : null,
      is_combo: newDish.isCombo,
      sort_order: newDish.sortOrder,
      rating: newDish.rating,
      image: remoteDishImage,
      badge: newDish.badge,
      time: newDish.time,
      calories: newDish.calories,
      diet: newDish.diet,
      description: newDish.desc,
      combo_items: newDish.comboItems.length > 0 ? newDish.comboItems : null,
      portion_variants: newDish.portionVariants || null,
      detail_options: newDish.detailOptions || null,
      in_stock: newDish.inStock,
      stock_out_date: newDish.stockOutDate,
      stock_out_mode: newDish.stockOutMode,
      available_days: newDish.availableDays,
      time_restricted: newDish.timeRestricted,
      available_from: newDish.availableFrom,
      available_to: newDish.availableTo,
      r2_key: newDish.r2Key || '',
      ...(newDish.cornerPrice !== undefined ? { corner_price: newDish.cornerPrice } : {}),
      ...(newDish.ownerMarkup !== undefined ? { owner_markup: newDish.ownerMarkup } : {})
    };
    const serverPromise = (async () => {
      try {
        if (this.isStaffAuthorized() && typeof window !== 'undefined') {
          await this._adminStoreAction('add_dish', { dish: dishPayload });
        } else if (supabase) {
          const { error } = await supabase.from('dishes').insert([dishPayload]);
          if (error) console.warn('[DataService] Direct supabase addDish error:', error.message);
        }
        this._syncDishCornerPricingCache(newDish);
      } catch (err) {
        console.warn('[DataService] addDish server error:', err?.message || err);
        if (this.isStaffAuthorized()) {
          const currentList = this.getDishes();
          const filtered = currentList.filter(d => d.id !== newDish.id);
          this.saveDishes(filtered);
          throw err;
        }
      }
      return newDish;
    })();

    const result = { ...newDish };
    result.then = (onF, onR) => serverPromise.then(onF, onR);
    result.catch = (onR) => serverPromise.catch(onR);
    return result;
  }

  updateDish(id, updatedData) {
    const list = this.getDishes();
    const idx = list.findIndex(d => d.id === id);
    if (idx !== -1) {
      if (updatedData && updatedData.image) {
        updatedData.image = sanitizeDishImageUrl(updatedData.image);
      }
      const previousDish = { ...list[idx] };
      const normalizedUpdated = { ...updatedData };
      if (updatedData.comboItems !== undefined || updatedData.combo_items !== undefined) {
        normalizedUpdated.comboItems = normalizeComboItems(updatedData.comboItems ?? updatedData.combo_items);
        if ((normalizedUpdated.desc === undefined || String(normalizedUpdated.desc).trim() === '') && normalizedUpdated.comboItems.length > 0) {
          normalizedUpdated.desc = normalizedUpdated.comboItems.join(' + ');
        }
      }
      if (updatedData.portionVariants !== undefined || updatedData.portion_variants !== undefined) {
        normalizedUpdated.portionVariants = normalizePortionVariants(updatedData.portionVariants ?? updatedData.portion_variants);
      }
      if (updatedData.detailOptions !== undefined || updatedData.detail_options !== undefined) {
        normalizedUpdated.detailOptions = normalizeDetailOptions(updatedData.detailOptions ?? updatedData.detail_options);
      }
      if (updatedData.calories !== undefined) {
        const calRaw = String(updatedData.calories || '').trim();
        normalizedUpdated.calories = calRaw
          ? (/\bkcal\b/i.test(calRaw) ? calRaw : formatCaloriesValue(calRaw))
          : '';
      }
      if (updatedData.sortOrder !== undefined || updatedData.sort_order !== undefined) {
        normalizedUpdated.sortOrder = normalizeSortOrder(updatedData.sortOrder ?? updatedData.sort_order);
      }
      if (updatedData.cornerId !== undefined || updatedData.corner_id !== undefined) {
        const rawCid = updatedData.cornerId ?? updatedData.corner_id;
        normalizedUpdated.cornerId = rawCid && String(rawCid).trim() ? String(rawCid).trim().toLowerCase() : null;
      }
      if (updatedData.stockOutMode !== undefined || updatedData.stock_out_mode !== undefined) {
        normalizedUpdated.stockOutMode = updatedData.stockOutMode ?? updatedData.stock_out_mode ?? null;
      }
      if (updatedData.inStock !== undefined) {
        const nextStock = Boolean(updatedData.inStock !== false);
        normalizedUpdated.inStock = nextStock;
        normalizedUpdated.rawInStock = nextStock;
        if (nextStock) {
          normalizedUpdated.stockOutMode = null;
          normalizedUpdated.stockOutDate = null;
        } else {
          const effectiveMode = normalizedUpdated.stockOutMode ?? list[idx].stockOutMode ?? null;
          normalizedUpdated.stockOutDate = effectiveMode === 'manual'
            ? null
            : (normalizeOperationalDayKey(updatedData.stockOutDate ?? updatedData.stock_out_date) || getOperationalDayKey());
        }
      } else if (updatedData.stockOutDate !== undefined || updatedData.stock_out_date !== undefined) {
        normalizedUpdated.stockOutDate = normalizeOperationalDayKey(updatedData.stockOutDate ?? updatedData.stock_out_date);
      }
      list[idx] = { ...list[idx], ...normalizedUpdated };
      const finalPortions = normalizePortionVariants(list[idx].portionVariants ?? list[idx].portion_variants);
      if (finalPortions) {
        list[idx].portionVariants = finalPortions;
        if (!finalPortions.portions.some(p => p.inStock !== false)) {
          list[idx].inStock = false;
          list[idx].rawInStock = false;
        }
      }
      this.saveDishes(list);

      const d = list[idx];
      const dComboItems = normalizeComboItems(d.comboItems ?? d.combo_items);
      const dPortionVariants = normalizePortionVariants(d.portionVariants ?? d.portion_variants);
      const dDetailOptions = normalizeDetailOptions(d.detailOptions ?? d.detail_options);
      const updatePayload = {
        name: d.name,
        category: d.category,
        category_name: d.categoryName,
        corner_id: d.cornerId || null,
        price: d.price,
        original_price: d.originalPrice !== undefined ? d.originalPrice : null,
        is_combo: (typeof d.isCombo === 'boolean') ? d.isCombo : isComboDish(d),
        sort_order: normalizeSortOrder(d.sortOrder ?? d.sort_order),
        badge: d.badge,
        time: d.time,
        calories: d.calories,
        diet: d.diet,
        description: d.desc,
        combo_items: dComboItems.length > 0 ? dComboItems : null,
        portion_variants: dPortionVariants || null,
        detail_options: dDetailOptions || null,
        in_stock: d.rawInStock !== undefined ? d.rawInStock !== false : d.inStock,
        stock_out_date: normalizeOperationalDayKey(d.stockOutDate ?? d.stock_out_date) || null,
        stock_out_mode: d.stockOutMode || null,
        available_days: d.availableDays || ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
        time_restricted: Boolean(d.timeRestricted),
        available_from: d.availableFrom || '',
        available_to: d.availableTo || '',
        r2_key: d.r2Key || '',
        ...(d.cornerPrice !== undefined ? { corner_price: d.cornerPrice } : {}),
        ...(d.ownerMarkup !== undefined ? { owner_markup: d.ownerMarkup } : {})
      };
      if (d.image && !d.image.startsWith('data:')) {
        updatePayload.image = sanitizeDishImageUrl(d.image);
      }

      const serverPromise = (async () => {
        try {
          if (this.isStaffAuthorized() && typeof window !== 'undefined') {
            await this._adminStoreAction('update_dish', { id, updates: updatePayload });
          } else if (supabase) {
            const { error } = await supabase.from('dishes').update(updatePayload).eq('id', id);
            if (error) console.warn('[DataService] Direct supabase updateDish error:', error.message);
          }
          this._syncDishCornerPricingCache(list[idx]);
        } catch (err) {
          console.warn('[DataService] updateDish server error:', err?.message || err);
          if (this.isStaffAuthorized()) {
            list[idx] = previousDish;
            this.saveDishes(list);
            throw err;
          }
        }
        return list[idx];
      })();

      const result = { ...list[idx] };
      result.then = (onF, onR) => serverPromise.then(onF, onR);
      result.catch = (onR) => serverPromise.catch(onR);
      return result;
    }
    return null;
  }

  async reorderDishes(reorderedSubsetIds) {
    const prevDishes = this.getDishes().map(d => ({ ...d }));
    const nextList = applySubsetSlotOrder(prevDishes, reorderedSubsetIds);
    const prevOrderById = new Map(prevDishes.map(d => [String(d.id), normalizeSortOrder(d.sortOrder ?? d.sort_order)]));
    const changedItems = nextList
      .filter(d => d && d.id && prevOrderById.get(String(d.id)) !== d.sortOrder)
      .map(d => ({ id: d.id, sort_order: d.sortOrder }));

    if (changedItems.length === 0) {
      return prevDishes;
    }

    this._muteDishesRealtimeUntil = Date.now() + 3000;
    this.saveDishes(nextList);

    try {
      if (this.isStaffAuthorized() && typeof window !== 'undefined') {
        await this._adminStoreAction('reorder_dishes', { items: changedItems });
      } else if (supabase) {
        for (const item of changedItems) {
          const { error } = await supabase.from('dishes').update({ sort_order: item.sort_order }).eq('id', item.id);
          if (error) console.warn('[DataService] Direct supabase reorderDishes error:', error.message);
        }
      }
      this._lastDishesSyncTime = Date.now();
    } catch (err) {
      console.warn('[DataService] reorderDishes server error:', err?.message || err);
      if (this.isStaffAuthorized()) {
        this.saveDishes(prevDishes);
        throw err;
      }
    } finally {
      this._muteDishesRealtimeUntil = Date.now() + 1200;
    }
    return nextList;
  }

  async placeDishAtPosition(dishId, targetPos, scopeIds = null) {
    const currentDishes = this.getDishes();
    const ids = (Array.isArray(scopeIds) && scopeIds.length > 0)
      ? scopeIds
      : currentDishes.map(d => d.id);
    const nextIds = moveIdInOrderedList(ids, dishId, targetPos);
    return this.reorderDishes(nextIds);
  }

  toggleDishStock(id, stockMode = null) {
    const list = this.getDishes();
    const dish = list.find(d => d.id === id);
    if (dish) {
      const prevStock = dish.inStock;
      const prevRawStock = dish.rawInStock !== undefined ? dish.rawInStock !== false : (dish.inStock !== false);
      const prevStockOutDate = dish.stockOutDate || null;
      const prevStockOutMode = dish.stockOutMode || null;

      let nextInStock;
      let nextMode;
      let nextOutDate;
      if (stockMode === 'today') {
        nextInStock = false;
        nextMode = 'today';
        nextOutDate = getOperationalDayKey();
      } else if (stockMode === 'manual') {
        nextInStock = false;
        nextMode = 'manual';
        nextOutDate = null;
      } else if (stockMode === 'on') {
        nextInStock = true;
        nextMode = null;
        nextOutDate = null;
      } else {
        nextInStock = !(dish.inStock !== false);
        nextMode = null;
        nextOutDate = nextInStock ? null : getOperationalDayKey();
      }

      const prevPortionVariants = dish.portionVariants
        ? normalizePortionVariants(dish.portionVariants)
        : null;
      let portionsMutated = false;
      if (nextInStock && dish.portionVariants) {
        const normP = normalizePortionVariants(dish.portionVariants);
        if (normP && !normP.portions.some(p => p.inStock !== false)) {
          normP.portions = normP.portions.map(p => ({ ...p, inStock: true }));
          dish.portionVariants = normP;
          portionsMutated = true;
        }
      }

      dish.inStock = nextInStock;
      dish.rawInStock = nextInStock;
      dish.stockOutDate = nextOutDate;
      dish.stockOutMode = nextMode;
      this.saveDishes(list);

      const serverPromise = (async () => {
        try {
          if (this.isStaffAuthorized() && typeof window !== 'undefined') {
            if (portionsMutated) {
              await this._adminStoreAction('update_dish', {
                id,
                updates: {
                  in_stock: dish.inStock,
                  stock_out_date: dish.stockOutDate,
                  stock_out_mode: dish.stockOutMode,
                  portion_variants: dish.portionVariants
                }
              });
            } else {
              await this._adminStoreAction('toggle_stock', {
                id,
                in_stock: dish.inStock,
                stock_out_date: dish.stockOutDate,
                stock_out_mode: dish.stockOutMode,
                dish: { ...dish, in_stock: dish.inStock, stock_out_date: dish.stockOutDate, stock_out_mode: dish.stockOutMode }
              });
            }
          } else if (supabase) {
            let { error } = await supabase.from('dishes').update({
              in_stock: dish.inStock,
              stock_out_date: dish.stockOutDate,
              stock_out_mode: dish.stockOutMode
            }).eq('id', id);
            if (error && (error.code === '42703' || String(error.message || '').includes('stock_out'))) {
              const retry = await supabase.from('dishes').update({ in_stock: dish.inStock }).eq('id', id);
              error = retry.error;
            }
            if (error) console.warn('[DataService] Direct supabase toggleStock error:', error.message);
          }
        } catch (err) {
          console.warn('[DataService] toggleDishStock server error:', err?.message || err);
          if (this.isStaffAuthorized()) {
            dish.inStock = prevStock;
            dish.rawInStock = prevRawStock;
            dish.stockOutDate = prevStockOutDate;
            dish.stockOutMode = prevStockOutMode;
            dish.portionVariants = prevPortionVariants;
            this.saveDishes(list);
            throw err;
          }
        }
        return dish;
      })();

      const result = { ...dish };
      result.then = (onF, onR) => serverPromise.then(onF, onR);
      result.catch = (onR) => serverPromise.catch(onR);
      return result;
    }
    return null;
  }

  deleteDish(id) {
    const list = this.getDishes();
    const dish = list.find(d => d.id === id);
    const prevList = list.map(d => ({ ...d }));
    const filtered = list.filter(d => d.id !== id);
    this.saveDishes(filtered);

    const serverPromise = (async () => {
      try {
        if (this.isStaffAuthorized() && typeof window !== 'undefined') {
          await this._adminStoreAction('delete_dish', { id });
        } else if (supabase) {
          const { error } = await supabase.from('dishes').delete().eq('id', id);
          if (error) console.warn('[DataService] Direct supabase deleteDish error:', error.message);
        }
        this._syncDishCornerPricingCache({ id, cornerId: null }, true);
      } catch (err) {
        console.warn('[DataService] deleteDish server error:', err?.message || err);
        if (this.isStaffAuthorized() && dish) {
          this.saveDishes(prevList);
          throw err;
        }
      }
      return true;
    })();

    const result = { success: true };
    result.then = (onF, onR) => serverPromise.then(onF, onR);
    result.catch = (onR) => serverPromise.catch(onR);
    return result;
  }

  detectHalfFullPairs() {
    return detectHalfFullDishPairs(this.getDishes());
  }

  async mergeHalfFullPairs(fullIds = null) {
    const res = await this._adminStoreAction(
      'merge_half_full_pairs',
      Array.isArray(fullIds) && fullIds.length > 0 ? { fullIds } : {}
    );
    const mergedPairs = Array.isArray(res?.mergedPairs) ? res.mergedPairs : [];
    if (mergedPairs.length > 0) {
      const removedIds = new Set(mergedPairs.map(p => String(p.removedId || '')));
      const mergedById = new Map();
      mergedPairs.forEach(p => {
        if (p?.survivingId && p?.dish) {
          mergedById.set(String(p.survivingId), p.dish);
        }
      });
      const current = this.getDishes();
      const nextList = [];
      for (const item of current) {
        if (!item) continue;
        const sid = String(item.id || '');
        if (removedIds.has(sid)) continue;
        if (mergedById.has(sid)) {
          const srv = mergedById.get(sid);
          const mergedNorm = {
            ...item,
            name: srv.name ?? item.name,
            price: Number(srv.price ?? item.price) || item.price,
            originalPrice: srv.original_price !== undefined ? (srv.original_price ? Number(srv.original_price) : null) : (srv.originalPrice ?? null),
            image: sanitizeDishImageUrl(srv.image ?? item.image),
            r2Key: srv.r2_key ?? srv.r2Key ?? item.r2Key ?? '',
            desc: srv.description ?? srv.desc ?? item.desc ?? '',
            inStock: srv.in_stock !== undefined ? srv.in_stock !== false : (srv.inStock !== false),
            rawInStock: srv.in_stock !== undefined ? srv.in_stock !== false : (srv.rawInStock !== false),
            stockOutDate: srv.stock_out_date ?? srv.stockOutDate ?? null,
            stockOutMode: srv.stock_out_mode ?? srv.stockOutMode ?? null,
            portionVariants: normalizePortionVariants(srv.portion_variants ?? srv.portionVariants ?? item.portionVariants)
          };
          nextList.push(mergedNorm);
        } else {
          nextList.push(item);
        }
      }
      this.saveDishes(nextList);
      await this.syncDishesFromSupabase(true).catch(() => {});
    }
    return {
      success: true,
      mergedCount: Number(res?.mergedCount ?? mergedPairs.length) || 0,
      mergedPairs
    };
  }

  async splitHalfFullPair(dishId) {
    if (!dishId) throw new Error('Dish ID is required');
    const res = await this._adminStoreAction('split_half_full_pair', { id: dishId });
    const restoredList = Array.isArray(res?.restored) ? res.restored : [];
    if (restoredList.length > 0) {
      const current = this.getDishes().filter(d => d && String(d.id) !== String(dishId));
      for (const r of restoredList) {
        if (!r || !r.id) continue;
        const existingIdx = current.findIndex(d => d && String(d.id) === String(r.id));
        const normalized = {
          id: r.id,
          name: r.name,
          category: r.category,
          categoryName: r.category_name ?? r.categoryName ?? '',
          cornerId: (r.corner_id ?? r.cornerId) ? String(r.corner_id ?? r.cornerId).trim().toLowerCase() : null,
          price: Number(r.price) || 0,
          originalPrice: (r.original_price ?? r.originalPrice) ? Number(r.original_price ?? r.originalPrice) : null,
          sortOrder: normalizeSortOrder(r.sort_order ?? r.sortOrder),
          image: sanitizeDishImageUrl(r.image || ''),
          r2Key: r.r2_key ?? r.r2Key ?? '',
          badge: r.badge || '',
          time: r.time || '10 - 15 mins',
          calories: r.calories || '',
          diet: r.diet || '',
          desc: r.description ?? r.desc ?? '',
          inStock: r.in_stock !== undefined ? r.in_stock !== false : (r.inStock !== false),
          rawInStock: r.in_stock !== undefined ? r.in_stock !== false : (r.rawInStock !== false),
          stockOutDate: r.stock_out_date ?? r.stockOutDate ?? null,
          stockOutMode: r.stock_out_mode ?? r.stockOutMode ?? null,
          availableDays: Array.isArray(r.available_days ?? r.availableDays) ? (r.available_days ?? r.availableDays) : ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
          timeRestricted: Boolean(r.time_restricted ?? r.timeRestricted),
          availableFrom: r.available_from ?? r.availableFrom ?? '',
          availableTo: r.available_to ?? r.availableTo ?? '',
          portionVariants: null
        };
        if (existingIdx !== -1) current[existingIdx] = normalized;
        else current.push(normalized);
      }
      this.saveDishes(current);
      await this.syncDishesFromSupabase(true).catch(() => {});
    }
    return restoredList;
  }

  // --- ORDERS ---
  getOrders() {
    if (this.ordersCache && Array.isArray(this.ordersCache)) {
      return this.ordersCache;
    }
    try {
      const data = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEYS.ORDERS) : null;
      if (!data) {
        this.ordersCache = [];
        return this.ordersCache;
      }
      const list = JSON.parse(data);
      if (!Array.isArray(list)) {
        this.ordersCache = [];
        return this.ordersCache;
      }
      // Clean out any legacy mock test orders (#QB-8942, #QB-7419)
      const realOrders = list.filter(o => o && o.id !== '#QB-8942' && o.id !== '#QB-7419');

      // Auto-heal missing coordinates & customer phone on orders by matching with saved user addresses
      let rawAddrs = null;
      let hasHealed = false;

      realOrders.forEach(o => {
        if (!o) return;

        // Fast path: if order was already healed in this or past session, skip expensive address and regex lookups
        if (o._healed) return;

        if (!rawAddrs) {
          rawAddrs = this.getAllAddressesRaw();
        }

        // Auto-heal missing or invalid phone number on order
        if (!o.customerPhone || String(o.customerPhone).replace(/\D/g, '').length < 10) {
          const recoveredPhone = extractPhoneFromOrder(o, rawAddrs);
          if (recoveredPhone) {
            o.customerPhone = recoveredPhone;
            o.customer_phone = recoveredPhone;
            o.phone = recoveredPhone;
            hasHealed = true;
          }
        }

        const hasValidCoords = (o.addressDetails && !isNaN(Number(o.addressDetails.lat)) && Number(o.addressDetails.lat) !== 0) ||
                               (!isNaN(Number(o.lat)) && Number(o.lat) !== 0);

        if (!hasValidCoords && Array.isArray(rawAddrs) && rawAddrs.length > 0) {
          const matched = rawAddrs.find(a => 
            (o.userId && a.userId && o.userId === a.userId) ||
            (o.customerEmail && a.userEmail && o.customerEmail.toLowerCase() === a.userEmail.toLowerCase()) ||
            (o.customerPhone && a.phone && a.phone.replace(/\D/g, '').slice(-10) === (o.customerPhone || '').replace(/\D/g, '').slice(-10)) ||
            (o.deliveryAddress && a.flatNo && o.deliveryAddress.includes(a.flatNo))
          );

          if (matched && matched.lat && matched.lng && !isNaN(Number(matched.lat))) {
            o.lat = Number(matched.lat);
            o.lng = Number(matched.lng);
            if (!o.customerPhone && matched.phone) {
              o.customerPhone = matched.phone;
              o.phone = matched.phone;
              o.customer_phone = matched.phone;
            }
            if (!o.addressDetails) {
              o.addressDetails = {
                tag: matched.tag,
                flatNo: matched.flatNo,
                area: matched.area,
                city: matched.city,
                pincode: matched.pincode,
                phone: matched.phone || o.customerPhone || '',
                lat: Number(matched.lat),
                lng: Number(matched.lng),
                distanceKm: matched.distanceKm
              };
            } else {
              o.addressDetails.lat = Number(matched.lat);
              o.addressDetails.lng = Number(matched.lng);
              if (!o.addressDetails.phone && matched.phone) {
                o.addressDetails.phone = matched.phone;
              }
            }
            hasHealed = true;
          }
        }

        // Auto-heal 4-digit Bag Pickup Code from Order ID (e.g. 1797 from #QB-1797)
        if (!o.pickupCode && o.id) {
          const digits = String(o.id).replace(/\D/g, '');
          o.pickupCode = digits.length >= 4 ? digits.slice(-4) : (digits || '1001');
          hasHealed = true;
        }

        o._healed = true;
      });

      if (hasHealed || realOrders.length !== list.length) {
        localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(realOrders));
      }
      this.ordersCache = realOrders;
      return this.ordersCache;
    } catch {
      this.ordersCache = [];
      return this.ordersCache;
    }
  }

  getOrderById(orderId) {
    if (!orderId) return null;
    const list = this.getOrders();
    const norm = (id) => String(id || '').trim().replace(/^#/, '');
    const cleanTarget = norm(orderId);
    return list.find(o => o && norm(o.id) === cleanTarget) || null;
  }

  isOrderForCustomer(o, userId = null, email = null, phone = null) {
    if (!o) return false;
    const norm = (id) => String(id || '').trim().replace(/^#/, '');
    const cleanOrderId = norm(o.id);

    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPhone = (phone || '').replace(/\D/g, '').slice(-10);
    const orderEmail = (o.customerEmail || '').trim().toLowerCase();
    const orderPhone = (o.customerPhone || o.phone || o.customer_phone || '').replace(/\D/g, '').slice(-10);

    // Strict account isolation: never attach an order belonging to a different userId or email
    if (userId && o.userId && String(o.userId) !== String(userId)) {
      return false;
    }
    if (cleanEmail && orderEmail && orderEmail !== cleanEmail) {
      return false;
    }

    if (userId && o.userId && String(o.userId) === String(userId)) return true;
    if (cleanEmail && orderEmail && orderEmail === cleanEmail) return true;

    // Staff-synced orders from admin/delivery/owner/corner portals on the same browser
    // must never match guest browsers or match solely by saved guest address phone.
    if (o._staffSynced) {
      return false;
    }

    if (cleanPhone && cleanPhone.length === 10 && orderPhone === cleanPhone) return true;
    const myIds = this.getMyOrderIds();
    if (cleanOrderId && myIds.some(id => norm(id) === cleanOrderId)) return true;
    return false;
  }

  getCustomerOrders(userId = null, userEmail = null, userPhone = null) {
    const all = this.getOrders();
    return all.filter(o => this.isOrderForCustomer(o, userId, userEmail, userPhone));
  }

  getCustomerActiveOrders(userId = null, userEmail = null, userPhone = null) {
    const customerOrders = this.getCustomerOrders(userId, userEmail, userPhone);
    const now = Date.now();
    // Exclude delivered, cancelled, undelivered, pending_payment, and stale ghost orders (> 6 hours) so abandoned carts never lock out checkout
    const activeOrders = customerOrders.filter(o => {
      if (!o || o.status === 'delivered' || o.status === 'cancelled' || o.status === 'undelivered' || o.status === 'pending_payment') return false;
      const orderAge = now - Number(o.createdAt || 0);
      if (orderAge > 6 * 60 * 60 * 1000) return false;
      return true;
    });
    activeOrders.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return activeOrders;
  }

  getCustomerPastOrders(userId = null, userEmail = null, userPhone = null) {
    const customerOrders = this.getCustomerOrders(userId, userEmail, userPhone);
    return customerOrders.filter(o => o.status === 'delivered' || o.status === 'cancelled' || o.status === 'undelivered');
  }

  /**
   * Derives a customer's recently ordered live menu dishes strictly from cached/synced
   * customer orders belonging to a logged-in account (0 extra DB queries or log ingestion).
   */
  getRecentlyOrderedDishes(userId = null, userEmail = null, userPhone = null, limit = 8) {
    const cleanUserId = userId ? String(userId).trim() : '';
    const cleanEmail = (userEmail || '').trim().toLowerCase();
    const cleanPhone = (userPhone || '').replace(/\D/g, '').slice(-10);
    if (!cleanUserId && !cleanEmail) return [];

    const allOrders = this.getOrders();
    const customerOrders = Array.isArray(allOrders)
      ? allOrders.filter(o => {
          if (!o) return false;
          const orderUserId = o.userId ? String(o.userId).trim() : '';
          const orderEmail = (o.customerEmail || '').trim().toLowerCase();
          const orderPhone = (o.customerPhone || o.phone || o.customer_phone || '').replace(/\D/g, '').slice(-10);

          if (cleanUserId && orderUserId && orderUserId !== cleanUserId) return false;
          if (cleanEmail && orderEmail && orderEmail !== cleanEmail) return false;

          if (cleanUserId && orderUserId && orderUserId === cleanUserId) return true;
          if (cleanEmail && orderEmail && orderEmail === cleanEmail) return true;
          if (!orderUserId && !orderEmail && cleanPhone.length === 10 && orderPhone === cleanPhone) return true;
          return false;
        })
      : [];
    if (customerOrders.length === 0) return [];

    const getOrderTimeMs = (o) => {
      if (!o) return 0;
      const raw = o.createdAt ?? o.created_at;
      const num = Number(raw);
      if (Number.isFinite(num) && num > 0) return num;
      const parsed = raw ? Date.parse(String(raw)) : NaN;
      return Number.isFinite(parsed) ? parsed : 0;
    };

    const validOrders = customerOrders
      .filter(o => o && o.status !== 'cancelled' && o.status !== 'pending_payment' && Array.isArray(o.items) && o.items.length > 0)
      .slice()
      .sort((a, b) => getOrderTimeMs(b) - getOrderTimeMs(a));

    if (validOrders.length === 0) return [];

    const catalog = this.getDishes() || [];
    const byId = new Map();
    const byName = new Map();
    const byStrippedName = new Map();
    const legacyHalfAliasMap = new Map();
    catalog.forEach(d => {
      if (!d) return;
      if (d.id) byId.set(String(d.id).trim(), d);
      if (d.name) {
        byName.set(String(d.name).trim().toLowerCase(), d);
        const stripped = stripHalfFullFromDishName(d.name);
        if (stripped.normalizedKey) {
          byStrippedName.set(stripped.normalizedKey, d);
        }
      }
      const backupHalfId = d.portionVariants?.legacyPairBackup?.halfDish?.id;
      if (backupHalfId) legacyHalfAliasMap.set(String(backupHalfId).trim(), d);
    });

    const seenIds = new Set();
    const results = [];
    const maxItems = Math.max(1, Math.min(20, Number(limit) || 8));

    for (const order of validOrders) {
      const orderTimeMs = getOrderTimeMs(order);
      for (const item of order.items) {
        if (!item) continue;
        const rawId = String(item.id || '').replace(/^card-/, '').trim();
        const rawName = String(item.name || '').trim().toLowerCase();
        const strippedItemKey = rawName ? stripHalfFullFromDishName(item.name).normalizedKey : '';
        const liveDish = (rawId && (byId.get(rawId) || legacyHalfAliasMap.get(rawId))) ||
          (rawName && byName.get(rawName)) ||
          (strippedItemKey && byStrippedName.get(strippedItemKey)) ||
          null;
        if (!liveDish || !liveDish.id) continue;
        if (seenIds.has(liveDish.id)) continue;

        seenIds.add(liveDish.id);
        const orderedPortion = item.portion || stripHalfFullFromDishName(item.name || '').role || null;
        results.push({
          ...liveDish,
          ...(orderedPortion ? { lastOrderedPortion: orderedPortion } : {}),
          lastOrderedAt: orderTimeMs,
          lastOrderedQty: Number(item.qty ?? item.quantity) || 1
        });
        if (results.length >= maxItems) return results;
      }
    }

    return results;
  }

  _findCatalogDishEntry(item, dishes = null) {
    if (!item || typeof item !== 'object') return { dish: null, aliasPortion: '' };
    const list = Array.isArray(dishes) ? dishes : this.getDishes();
    const rawId = String(item.id || '');
    const rawName = String(item.name || '').trim().toLowerCase();
    const direct = list.find(d => d && ((rawId && d.id === rawId) || (rawName && String(d.name || '').trim().toLowerCase() === rawName)));
    if (direct) return { dish: direct, aliasPortion: '' };
    for (const candidate of list) {
      const halfSnap = candidate?.portionVariants?.legacyPairBackup?.halfDish;
      if (halfSnap && ((rawId && halfSnap.id === rawId) || (rawName && String(halfSnap.name || '').trim().toLowerCase() === rawName))) {
        return { dish: candidate, aliasPortion: 'half' };
      }
    }
    return { dish: null, aliasPortion: '' };
  }

  _resolveCatalogOrderItem(item, dishes, cornersMap, pricingMap) {
    const { dish, aliasPortion } = this._findCatalogDishEntry(item, dishes);
    const requestedPortion = item.portion ?? item.portionKey ?? item.variant ?? aliasPortion ?? '';
    const portionSel = dish ? resolveDishPortion(dish, requestedPortion, item.name || '', { preferInStock: false }) : null;
    const rawCid = dish?.cornerId ?? dish?.corner_id ?? item.cornerId ?? item.corner_id ?? null;
    const cornerId = rawCid && String(rawCid).trim() ? String(rawCid).trim().toLowerCase() : null;
    const corner = cornerId ? cornersMap.get(cornerId) : null;
    const cornerType = corner ? corner.cornerType : (item.cornerType || (cornerId ? 'outside' : null));
    const qty = Math.max(1, Math.min(50, Math.floor(Number(item.quantity ?? item.qty) || 1)));

    let cleanPrice = portionSel?.portion
      ? Math.max(1, Number(portionSel.portion.price) || 0)
      : (dish ? Math.max(1, Number(dish.price) || 0) : Math.max(1, Number(item.price) || 0));

    let cornerPrice = null;
    let ownerMarkup = 0;
    if (cornerType === 'outside') {
      const pRow = pricingMap instanceof Map
        ? pricingMap.get(String(dish?.id || item.id || ''))
        : null;
      if (portionSel?.portion && portionSel.portion.cornerPrice !== undefined) {
        cornerPrice = Math.max(0, Number(portionSel.portion.cornerPrice) || 0);
        ownerMarkup = Math.max(0, Number(portionSel.portion.ownerMarkup ?? 0) || 0);
        cleanPrice = Math.max(1, cornerPrice + ownerMarkup);
      } else if (pRow && !portionSel?.portion) {
        cornerPrice = Math.max(0, Number(pRow.corner_price ?? pRow.cornerPrice ?? 0));
        ownerMarkup = Math.max(0, Number(pRow.owner_markup ?? pRow.ownerMarkup ?? 0));
        cleanPrice = Math.max(1, cornerPrice + ownerMarkup);
      } else if (!portionSel?.portion && (dish?.cornerPrice !== undefined || dish?.corner_price !== undefined || item.cornerPrice !== undefined)) {
        cornerPrice = Math.max(0, Number(dish?.cornerPrice ?? dish?.corner_price ?? item.cornerPrice ?? cleanPrice));
        ownerMarkup = Math.max(0, Number(dish?.ownerMarkup ?? dish?.owner_markup ?? item.ownerMarkup ?? 0));
        cleanPrice = Math.max(1, cornerPrice + ownerMarkup);
      } else {
        cornerPrice = cleanPrice;
        ownerMarkup = 0;
      }
    }

    const cleanName = portionSel?.portion
      ? portionSel.formattedName
      : String(item.name || dish?.name || 'Special Dish');

    return {
      dish,
      portionSel,
      id: dish?.id || item.id,
      name: cleanName.slice(0, 100),
      price: cleanPrice,
      quantity: qty,
      total: cleanPrice * qty,
      cornerId,
      corner,
      cornerType,
      cornerPrice,
      ownerMarkup
    };
  }

  saveOrders(orders, extra = {}) {
    if (Array.isArray(orders)) {
      this.ordersCache = orders;
      localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(orders));
    } else {
      this.ordersCache = null;
      localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(orders));
    }
    this.notifyChange('orders', extra);
  }

  async addOrder(orderData) {
    if (!orderData) return { success: false, error: new Error('Missing order data') };

    // 1. Master Store Open / Closed & Maintenance Check
    const settings = this.getSettings();
    const maintState = this.getMaintenanceStatus();
    if (maintState.active && !orderData.bypassClosedCheck && !orderData.isDemo) {
      return {
        success: false,
        reason: 'maintenance',
        maintenanceMode: true,
        error: new Error(maintState.message),
        message: maintState.message
      };
    }
    if ((settings.storeOpen === false || !this.isStoreOpen()) && !orderData.bypassClosedCheck && !orderData.isDemo) {
      const msg = settings.storeClosedReason || 'The kitchen is currently closed for orders.';
      return {
        success: false,
        reason: 'store_closed',
        error: new Error(msg),
        message: msg
      };
    }

    // 1b. Global COD Toggle Guard: block customer COD order creation if kitchen turned COD off
    const isOrderPaidOnline = Boolean(
      orderData.isPaidOnline ||
      orderData.is_paid_online ||
      String(orderData.paymentMethod || orderData.payment_method || '').toLowerCase() === 'online'
    );
    if (
      settings.codEnabled === false &&
      !isOrderPaidOnline &&
      !orderData.isDemo &&
      !orderData.bypassCodCheck &&
      this.portalType === 'customer' &&
      !this.isStaffAuthorized()
    ) {
      const msg = 'Cash on Delivery is currently turned off by the kitchen. Please pay online via UPI/Cards to place your order.';
      return {
        success: false,
        reason: 'cod_disabled_global',
        code: 'COD_DISABLED_GLOBAL',
        codBlocked: true,
        codDisabledGlobal: true,
        error: new Error(msg),
        message: msg
      };
    }

    // 2. Dish & Portion Stock Integrity Check: reject if dish or selected portion is unavailable
    const dishes = this.getDishes();
    const rawItems = Array.isArray(orderData.items) ? orderData.items : [];
    for (const item of rawItems) {
      const { dish, aliasPortion } = this._findCatalogDishEntry(item, dishes);
      if (dish && dish.inStock === false) {
        const msg = `"${dish.name}" will be back soon and cannot be ordered right now.`;
        return {
          success: false,
          reason: 'out_of_stock',
          item: dish.name,
          error: new Error(msg),
          message: msg
        };
      }
      if (dish) {
        const pSel = resolveDishPortion(dish, item.portion ?? item.portionKey ?? item.variant ?? aliasPortion ?? '', item.name || '', { preferInStock: false });
        if (pSel?.invalid) {
          const msg = `Invalid portion selected for "${dish.name}".`;
          return {
            success: false,
            reason: 'invalid_portion',
            item: dish.name,
            error: new Error(msg),
            message: msg
          };
        }
        if (pSel?.portion && pSel.portion.inStock === false) {
          const msg = `"${dish.name} (${pSel.portion.label})" will be back soon and cannot be ordered right now.`;
          return {
            success: false,
            reason: 'out_of_stock',
            item: `${dish.name} (${pSel.portion.label})`,
            error: new Error(msg),
            message: msg
          };
        }
      }
    }

    // 3. Geofence Delivery Availability Check & Distance-based COD Check
    const isCodOrder = !isOrderPaidOnline &&
      !orderData.isDemo &&
      !orderData.bypassCodCheck &&
      this.portalType === 'customer' &&
      !this.isStaffAuthorized();

    if (orderData && (orderData.lat !== undefined || orderData.lng !== undefined) && !orderData.isDemo && !orderData.bypassGeofenceCheck) {
      const latNum = Number(orderData.lat);
      const lngNum = Number(orderData.lng);
      if (!Number.isFinite(latNum) || !Number.isFinite(lngNum) || (latNum === 0 && lngNum === 0)) {
        const msg = 'Delivery pin coordinates are required to verify delivery distance.';
        return {
          success: false,
          reason: 'unpinned',
          error: new Error(msg),
          message: msg
        };
      }
      const availability = this.checkDeliveryAvailability(latNum, lngNum, rawItems);
      if (availability && !availability.deliverable) {
        const msg = `Address is outside our delivery area (${availability.distanceKm} km exceeds our ${availability.maxRadiusKm} km limit).`;
        return {
          success: false,
          reason: 'out_of_zone',
          distance: availability.distanceKm,
          maxRadiusKm: availability.maxRadiusKm,
          error: new Error(msg),
          message: msg
        };
      }
      if (isCodOrder && availability && availability.codDisabledByDistance) {
        const originText = availability.distanceOriginType === 'corner'
          ? ` of ${availability.distanceOriginName}`
          : '';
        const msg = `Cash on Delivery is available only within ${availability.codMaxDistanceKm} km${originText}. Your location is ${availability.distanceKm} km away — please pay online via UPI/Cards.`;
        return {
          success: false,
          reason: 'cod_disabled_distance',
          code: 'COD_DISABLED_DISTANCE',
          codBlocked: true,
          codDisabledByDistance: true,
          codMaxDistanceKm: availability.codMaxDistanceKm,
          distance: availability.distanceKm,
          error: new Error(msg),
          message: msg
        };
      }
    }
    const rawAddrs = this.getAllAddressesRaw();
    // Guarantee customerPhone is populated
    if (!orderData.customerPhone || String(orderData.customerPhone).replace(/\D/g, '').length < 10) {
      orderData.customerPhone = extractPhoneFromOrder(orderData, rawAddrs) || orderData.customer_phone || orderData.phone || '';
    }
    const phoneDigits = String(orderData.customerPhone || '').replace(/\D/g, '').slice(-10);
    if (/^[6-9]\d{9}$/.test(phoneDigits)) {
      orderData.customerPhone = phoneDigits;
    }
    orderData.phone = orderData.customerPhone;
    orderData.customer_phone = orderData.customerPhone;

    // Ensure phone is embedded in deliveryAddress for cloud persistence across any schema
    if (orderData.customerPhone && orderData.deliveryAddress && !orderData.deliveryAddress.includes('[Phone:')) {
      orderData.deliveryAddress = `${orderData.deliveryAddress} [Phone: ${orderData.customerPhone}]`;
    }

    // Generate 4-digit Bag Pickup Code from Order ID (e.g. 1797 from #QB-1797)
    if (!orderData.pickupCode) {
      const digits = String(orderData.id || '').replace(/\D/g, '');
      orderData.pickupCode = digits.length >= 4 ? digits.slice(-4) : (digits || Math.floor(1000 + Math.random() * 9000).toString());
    }
    // FINANCIAL INTEGRITY: Authoritative Subtotal & Corner-Aware Delivery/Discount Recalculation
    const cornersMap = this.getCornersMap();
    const pricingMap = new Map();
    for (const pr of this.getCornerPricing()) {
      const pDishId = String(pr?.dish_id || pr?.dishId || '').trim();
      if (pDishId) pricingMap.set(pDishId, pr);
    }
    let computedSubtotal = 0;
    const sanitizedItems = (Array.isArray(orderData.items) ? orderData.items : []).map(item => {
      const resolved = this._resolveCatalogOrderItem(item, dishes, cornersMap, pricingMap);
      const dish = resolved.dish;
      const portionSel = resolved.portionSel;
      const cleanPrice = resolved.price;
      const cleanQty = resolved.quantity;
      const itemTotal = resolved.total;
      computedSubtotal += itemTotal;
      const safeSpice = (typeof item.spice === 'string' && item.spice.trim()) ? item.spice.trim().slice(0, 40) : undefined;
      const safeSauce = (typeof item.sauce === 'string' && item.sauce.trim()) ? item.sauce.trim().slice(0, 40) : undefined;
      const dishComboItems = normalizeComboItems(dish?.comboItems ?? dish?.combo_items);
      const itemComboItems = normalizeComboItems(item.comboItems ?? item.combo_items);
      const finalComboItems = dishComboItems.length > 0 ? dishComboItems : itemComboItems;
      const cornerId = resolved.cornerId;
      const corner = resolved.corner;
      const cornerType = resolved.cornerType;
      const cornerPrice = resolved.cornerPrice;
      const ownerMarkup = resolved.ownerMarkup;
      return {
        id: resolved.id,
        name: resolved.name,
        quantity: cleanQty,
        price: cleanPrice,
        total: itemTotal,
        ...(portionSel?.portion ? { portion: portionSel.portion.key, portionLabel: portionSel.portion.label } : {}),
        ...(cornerId ? { cornerId, cornerName: corner?.name || item.cornerName || cornerId, cornerType } : {}),
        ...(cornerType === 'outside' ? { cornerPrice, ownerMarkup } : {}),
        ...(safeSpice ? { spice: safeSpice } : {}),
        ...(safeSauce ? { sauce: safeSauce } : {}),
        ...(finalComboItems.length > 0 ? { comboItems: finalComboItems } : {})
      };
    });

    const offerFreeDeliveryGuard = settings.offerFreeDelivery !== false;
    const clampedOfferPctGuard = Math.min(50, Math.max(1, Number(settings.offerDiscountPercent || settings.offerDiscountAmount) || 20));
    const hasConfiguredThresholds = Array.isArray(settings.unlockedDealsThresholds) && settings.unlockedDealsThresholds.length > 0;
    const appliedCode = String(orderData.appliedPromo || orderData.promoCode || '').trim().toUpperCase() || null;
    const customerLat = Number(orderData.lat ?? orderData.addressDetails?.lat);
    const customerLng = Number(orderData.lng ?? orderData.addressDetails?.lng);
    const customerCoords = (Number.isFinite(customerLat) && Number.isFinite(customerLng) && (customerLat !== 0 || customerLng !== 0))
      ? { lat: customerLat, lng: customerLng }
      : null;
    const roadDist = customerCoords
      ? computeRoadDistanceKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, customerCoords.lat, customerCoords.lng)
      : null;

    const cornerEval = evaluateCornerAwareCheckout({
      verifiedItems: sanitizedItems,
      cornersMap,
      storeSettings: {
        ...settings,
        offerDiscountPercent: clampedOfferPctGuard,
        offerFreeDelivery: offerFreeDeliveryGuard,
        payoutConfig: this.getPayoutConfig()
      },
      activePromo: appliedCode,
      roadDistFromAnchor: roadDist,
      customerCoords
    });

    const discount = cornerEval.discount;
    const deliveryFee = cornerEval.deliveryFee;
    const platformFee = Number(orderData.platformFee || settings.platformFee || 0);
    const calculatedTotal = Math.max(0, computedSubtotal - discount + deliveryFee + platformFee);
    const authoritativeTotalString = `₹${Math.round(calculatedTotal)}`;

    orderData.items = sanitizedItems;
    orderData.subtotal = computedSubtotal;
    orderData.discount = discount;
    orderData.deliveryFee = deliveryFee;
    orderData.platformFee = platformFee;
    orderData.total = authoritativeTotalString;
    orderData.orderScope = cornerEval.routing.orderScope;
    orderData.cornerStatuses = cornerEval.routing.cornerStatuses;
    orderData.pickupLocationType = cornerEval.routing.pickupLocationType;
    orderData.pickupCornerId = cornerEval.routing.pickupCornerId;
    orderData.cornerAccounting = cornerEval.cornerAccounting;
    const isOutsideOnly = cornerEval.routing.orderScope === 'outside_only';
    orderData.status = isOutsideOnly ? 'pending' : 'accepted';
    orderData.statusLabel = isOutsideOnly ? 'Pending Corner Accept' : 'Accepted';
    orderData.stepIndex = 0;

    const list = this.getOrders();
    list.unshift(orderData);
    this.saveOrders(list, { action: 'new_order', order: orderData, timestamp: Date.now() });

    // Explicit localStorage trigger for cross-tab storage event with full order payload
    try {
      localStorage.setItem('quickbite_latest_incoming_order', JSON.stringify({
        ...orderData,
        order: orderData,
        timestamp: Date.now()
      }));
    } catch {}

    // Instant sub-50ms peer-to-peer WebSocket broadcast across kitchen POS, owner, and rider tablets
    try {
      await this._ensureBroadcastSubscribedAndSend('new_order', { order: orderData, timestamp: Date.now() });
    } catch {}

    // Direct clean insertion to Supabase cloud database
    const cleanPayload = {
      id: orderData.id,
      created_at: Number(orderData.createdAt) || Date.now(),
      customer_name: orderData.customerName || 'Online Guest',
      customer_phone: orderData.customerPhone || orderData.phone || null,
      customer_email: orderData.customerEmail || null,
      user_id: orderData.userId || null,
      delivery_address: orderData.deliveryAddress || 'Express Delivery',
      pickup_code: orderData.pickupCode || null,
      payment_method: orderData.paymentMethod || 'Cash on Delivery (COD)',
      payment_status: orderData.paymentStatus || 'Cash on Delivery',
      step_index: typeof orderData.stepIndex === 'number' ? orderData.stepIndex : 0,
      status: orderData.status || 'accepted',
      status_label: orderData.statusLabel || 'Accepted',
      eta: orderData.eta || '25 - 35 Minutes',
      items_summary: orderData.itemsSummary || '',
      items: orderData.items || [],
      total: orderData.total || '₹0',
      lat: (orderData.lat !== undefined && !isNaN(Number(orderData.lat))) ? Number(orderData.lat) : (orderData.addressDetails?.lat ? Number(orderData.addressDetails.lat) : null),
      lng: (orderData.lng !== undefined && !isNaN(Number(orderData.lng))) ? Number(orderData.lng) : (orderData.addressDetails?.lng ? Number(orderData.addressDetails.lng) : null),
      address_details: orderData.addressDetails || null,
      order_scope: orderData.orderScope || 'main_only',
      corner_statuses: orderData.cornerStatuses || null,
      pickup_location_type: orderData.pickupLocationType || 'savera_main',
      pickup_corner_id: orderData.pickupCornerId || null
    };

    // Skip remote database write during automated unit test runs or synthetic test IDs
    const isTestExecution = (
      Boolean(orderData.isTestOrder) ||
      String(orderData.id || '').startsWith('QB-TEST-') ||
      String(orderData.id || '').startsWith('QB-GEO-') ||
      (typeof process !== 'undefined' && (
        process.env.NODE_ENV === 'test' ||
        process.execArgv?.some(a => String(a).includes('test'))
      ))
    );

    if (isTestExecution) {
      orderData.trackingToken = 'test-token-' + Date.now();
      return { success: true, trackingToken: orderData.trackingToken, ...orderData };
    }

    try {
      let actionRes = null;
      let actionErr = null;
      try {
        actionRes = await this._orderAction('create_order', {
          order: cleanPayload,
          checkoutToken: orderData.checkoutSignature || orderData.checkoutToken || ''
        });
      } catch (err) {
        actionErr = err;
      }

      if (actionRes && (actionRes.success || actionRes.idempotent)) {
        if (actionRes.orderId && actionRes.orderId !== orderData.id) {
          const oldId = orderData.id;
          orderData.id = actionRes.orderId;
          try {
            const currentOrders = this.getOrders().map(o => o.id === oldId ? { ...o, id: actionRes.orderId } : o);
            this.saveOrders(currentOrders, { action: 'order_id_resolved', oldOrderId: oldId, orderId: actionRes.orderId });
          } catch {}
          try {
            const latest = JSON.parse(localStorage.getItem('quickbite_latest_incoming_order') || '{}');
            if (latest && (latest.id === oldId || latest.order?.id === oldId)) {
              latest.id = actionRes.orderId;
              if (latest.order) latest.order.id = actionRes.orderId;
              localStorage.setItem('quickbite_latest_incoming_order', JSON.stringify(latest));
            }
          } catch {}
          try {
            const myIds = JSON.parse(localStorage.getItem('quickbite_my_order_ids') || '[]');
            const updatedIds = myIds.map(id => id === oldId ? actionRes.orderId : id);
            if (!updatedIds.includes(actionRes.orderId)) updatedIds.push(actionRes.orderId);
            localStorage.setItem('quickbite_my_order_ids', JSON.stringify(updatedIds));
          } catch {}
        }
        if (actionRes.trackingToken) {
          orderData.trackingToken = actionRes.trackingToken;
          try {
            const tokens = JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}');
            tokens[orderData.id] = actionRes.trackingToken;
            localStorage.setItem('quickbite_tracking_tokens', JSON.stringify(tokens));
          } catch {}
        }
        console.log('[Supabase] addOrder saved to cloud database via secure order gateway:', orderData.id);

        // Re-broadcast new_order AFTER create_order succeeds with authoritative orderId
        // This guarantees Kitchen/Owner apps receive the confirmed order even if the
        // pre-create broadcast was dropped (channel not yet joined, or id changed)
        try {
          await this._ensureBroadcastSubscribedAndSend('new_order', { order: orderData, timestamp: Date.now() });
        } catch {}
      } else {
        const error = actionErr || new Error(actionRes?.error || 'Order creation rejected by security gateway');
        console.warn('[Supabase] addOrder gateway error:', error.message);

        // Offline-first PWA resilience: If error is due to network drop or offline status, preserve order locally
        const isNetworkError = (
          (typeof navigator !== 'undefined' && navigator.onLine === false) ||
          String(error?.message || '').toLowerCase().includes('fetch failed') ||
          String(error?.message || '').toLowerCase().includes('failed to fetch') ||
          String(error?.message || '').toLowerCase().includes('networkerror') ||
          String(error?.message || '').toLowerCase().includes('enotfound')
        );

        if (isNetworkError) {
          console.info('[DataService] Network offline during addOrder. Order preserved locally for fulfillment:', orderData.id);
          orderData.pendingRemoteSync = true;
          this.saveOrders(this.getOrders(), { action: 'order_offline_queued', orderId: orderData.id });
          return { success: true, pendingRemoteSync: true, ...orderData };
        }

        // Roll back optimistic local mutation on authoritative security/database rejection
        const rollbackList = this.getOrders().filter(o => o.id !== orderData.id);
        this.saveOrders(rollbackList, { action: 'order_rollback', orderId: orderData.id });
        try {
          if (this.sharedBroadcastChannel) {
            this.sharedBroadcastChannel.send({
              type: 'broadcast',
              event: 'order_status_updated',
              payload: { orderId: orderData.id, status: 'cancelled', source: 'rollback', timestamp: Date.now() }
            }).catch(() => {});
          }
        } catch {}
        try {
          const latest = JSON.parse(localStorage.getItem('quickbite_latest_incoming_order') || '{}');
          if (latest && (latest.id === orderData.id || latest.order?.id === orderData.id)) {
            localStorage.removeItem('quickbite_latest_incoming_order');
          }
        } catch {}
        return {
          success: false,
          error,
          code: actionErr?.data?.code || actionRes?.code || null,
          codBlocked: Boolean(actionErr?.data?.codBlocked || actionRes?.codBlocked),
          codDisabledGlobal: Boolean(actionErr?.data?.codDisabledGlobal || actionRes?.codDisabledGlobal)
        };
      }
    } catch (err) {
      console.warn('[Supabase] addOrder exception:', err);

      const isNetworkError = (
        (typeof navigator !== 'undefined' && navigator.onLine === false) ||
        String(err?.message || '').toLowerCase().includes('fetch failed') ||
        String(err?.message || '').toLowerCase().includes('failed to fetch') ||
        String(err?.message || '').toLowerCase().includes('networkerror') ||
        String(err?.message || '').toLowerCase().includes('enotfound')
      );

      if (isNetworkError) {
        console.info('[DataService] Network offline during addOrder exception. Order preserved locally:', orderData.id);
        orderData.pendingRemoteSync = true;
        this.saveOrders(this.getOrders(), { action: 'order_offline_queued', orderId: orderData.id });
        return { success: true, pendingRemoteSync: true, ...orderData };
      }

      // Roll back optimistic local mutation on database insertion exception
      const rollbackList = this.getOrders().filter(o => o.id !== orderData.id);
      this.saveOrders(rollbackList, { action: 'order_rollback', orderId: orderData.id });
      try {
        const latest = JSON.parse(localStorage.getItem('quickbite_latest_incoming_order') || '{}');
        if (latest && (latest.id === orderData.id || latest.order?.id === orderData.id)) {
          localStorage.removeItem('quickbite_latest_incoming_order');
        }
      } catch {}
      return {
        success: false,
        error: err,
        code: err?.data?.code || null,
        codBlocked: Boolean(err?.data?.codBlocked),
        codDisabledGlobal: Boolean(err?.data?.codDisabledGlobal)
      };
    }

    return {
      success: true,
      id: orderData.id,
      trackingToken: orderData.trackingToken,
      ...orderData
    };
  }

  async cancelCustomerOrder(orderId, reason = 'Cancelled by customer') {
    if (!orderId) {
      return { success: false, error: 'Order ID is required' };
    }
    const order = this.getOrderById(orderId);
    if (!order) {
      return { success: false, error: 'Order not found' };
    }

    const elapsedMs = Date.now() - Number(order.createdAt || 0);
    if (elapsedMs > 2 * 60 * 1000) {
      return {
        success: false,
        error: 'cancellation_window_expired',
        message: 'The 2-minute cancellation window has expired'
      };
    }

    if (order.status !== 'accepted' && order.status !== 'pending') {
      return {
        success: false,
        error: 'invalid_status',
        currentStatus: order.status,
        message: `Order cannot be cancelled in "${order.status}" status`
      };
    }

    const tokens = (typeof localStorage !== 'undefined')
      ? JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}')
      : {};
    const cleanId = String(order.id).replace(/^#/, '');
    const trackingToken = order.trackingToken || tokens[order.id] || tokens[cleanId] || tokens[`#${cleanId}`];

    if (!trackingToken) {
      return {
        success: false,
        error: 'missing_tracking_token',
        message: 'Tracking token required for customer cancellation'
      };
    }

    // Preserve tracking token across retries
    order.trackingToken = trackingToken;
    if (typeof localStorage !== 'undefined') {
      try {
        tokens[order.id] = trackingToken;
        tokens[cleanId] = trackingToken;
        localStorage.setItem('quickbite_tracking_tokens', JSON.stringify(tokens));
      } catch {}
    }

    // Save previous state before optimistic update so non-network server rejections roll back cleanly
    const list = this.getOrders();
    const idx = list.findIndex(o => String(o.id).replace(/^#/, '') === cleanId);
    const targetOrder = idx !== -1 ? list[idx] : order;

    const prevStatus = targetOrder.status;
    const prevStatusLabel = targetOrder.statusLabel;
    const prevStepIndex = targetOrder.stepIndex;
    const prevCancellationReason = targetOrder.cancellationReason;
    const prevCancelledBy = targetOrder.cancelledBy;

    targetOrder.status = 'cancelled';
    targetOrder.statusLabel = 'Order Cancelled';
    targetOrder.stepIndex = -1;
    targetOrder.cancellationReason = reason;
    targetOrder.cancelledBy = 'customer';
    targetOrder.pendingStatusSync = true;
    targetOrder._optimisticTimestamp = Date.now();
    targetOrder.trackingToken = trackingToken;
    this.saveOrders(list, { action: 'order_status_updated', orderId: targetOrder.id, status: 'cancelled' });

    try {
      const res = await this._orderAction('cancel_order', {
        orderId: targetOrder.id,
        trackingToken,
        reason
      });

      if (res && (res.success || res.order || res.idempotent)) {
        delete targetOrder.pendingStatusSync;
        if (res.order) {
          if (res.order.status) targetOrder.status = res.order.status;
          if (res.order.status_label) targetOrder.statusLabel = res.order.status_label;
          if (res.order.cf_payment_status) {
            targetOrder.cfPaymentStatus = res.order.cf_payment_status;
            targetOrder.cf_payment_status = res.order.cf_payment_status;
          }
          if (res.order.address_details && typeof res.order.address_details === 'object') {
            targetOrder.addressDetails = { ...(targetOrder.addressDetails || {}), ...res.order.address_details };
            targetOrder.address_details = targetOrder.addressDetails;
            if (res.order.address_details.refund_status) {
              targetOrder.refundStatus = res.order.address_details.refund_status;
            }
          }
        }
        this.saveOrders(list, { action: 'order_cancelled_confirmed', orderId: targetOrder.id });
        return { success: true, confirmed: true, order: targetOrder, idempotent: Boolean(res.idempotent) };
      }
      throw new Error(res?.error || 'Server rejected cancellation');
    } catch (err) {
      const errMsg = String(err?.message || '').toLowerCase();
      const isNetwork = errMsg.includes('fetch') || errMsg.includes('network') || (typeof navigator !== 'undefined' && navigator.onLine === false);
      if (isNetwork) {
        targetOrder.pendingStatusSync = true;
        this.saveOrders(list);
        return { success: true, confirmed: false, pendingOffline: true, order: targetOrder };
      }

      delete targetOrder.pendingStatusSync;
      delete targetOrder._optimisticTimestamp;
      if (/cooking|preparation|cannot cancel|ready_for_pickup|on_the_way|delivered|undelivered/.test(errMsg)) {
        const resolvedState = resolveCancelRejectionFallback(errMsg, prevStatus);
        targetOrder.status = resolvedState.status;
        targetOrder.statusLabel = resolvedState.statusLabel;
        targetOrder.stepIndex = resolvedState.stepIndex;
        targetOrder.cancellationReason = prevCancellationReason;
        targetOrder.cancelledBy = prevCancelledBy;
        this.saveOrders(list, { action: 'order_status_updated', orderId: targetOrder.id, status: resolvedState.status });
        this.syncOrdersFromSupabase(true).catch(() => {});
        return { success: false, error: 'cooking_started', message: err.message };
      }

      // Restore previous order state on any other authoritative rejection (e.g., invalid_token, window expired)
      targetOrder.status = prevStatus;
      targetOrder.statusLabel = prevStatusLabel;
      targetOrder.stepIndex = prevStepIndex;
      targetOrder.cancellationReason = prevCancellationReason;
      targetOrder.cancelledBy = prevCancelledBy;
      this.saveOrders(list);

      if (errMsg.includes('window') || errMsg.includes('expired')) {
        return { success: false, error: 'cancellation_window_expired', message: err.message };
      }
      if (errMsg.includes('forbidden') || errMsg.includes('token')) {
        return { success: false, error: 'invalid_token', message: err.message };
      }
      return { success: false, error: err.message || 'cancellation_failed', message: err.message };
    }
  }

  updateOrderStatus(orderId, newStatus, source = 'admin', extraData = {}) {
    if (typeof source === 'object' && source !== null) {
      extraData = source;
      source = 'admin';
    }
    const list = this.getOrders();
    const norm = (id) => String(id || '').trim().replace(/^#/, '');
    const cleanTarget = norm(orderId);
    const order = list.find(o => o && norm(o.id) === cleanTarget);
    if (!order) {
      console.warn(`[DataService] Order not found for updateOrderStatus: ${orderId}`);
      return null;
    }

    // Terminal state protection: Cancelled orders can NEVER transition to any other status
    if (order.status === 'cancelled') {
      console.warn(`[DataService] Action blocked: Order ${orderId} has already been cancelled and cannot be changed to "${newStatus}".`);
      return null;
    }

    // Order Cancellation handling
    if (newStatus === 'cancelled') {
      const isStaff = (source === 'admin' || source === 'owner');
      const hasReason = Boolean(extraData?.cancellationReason && String(extraData.cancellationReason).trim());
      const isReadyStaffCancel = isStaff && order.status === 'ready_for_pickup' && hasReason;
      const isCookingStaffCancel = isStaff && order.status === 'cooking';
      const isDispatchedStaffCancel = isStaff && order.status === 'on_the_way' && hasReason;

      if (['delivered', 'undelivered'].includes(order.status) ||
          (order.status === 'on_the_way' && !isDispatchedStaffCancel) ||
          (order.status === 'cooking' && !isCookingStaffCancel) ||
          (order.status === 'ready_for_pickup' && !isReadyStaffCancel)) {
        console.warn(`[DataService] Action blocked: Order ${orderId} cannot be cancelled once kitchen preparation has begun (current status: ${order.status}).`);
        return null;
      }
      if (order.status === 'delivered') {
        console.warn(`[DataService] Action blocked: Order ${orderId} has already been delivered.`);
        return null;
      }
      if (source === 'customer' && !['pending', 'accepted'].includes(order.status)) {
        console.warn(`[DataService] Action blocked: Customer can only cancel orders in 'pending' or 'accepted' status. Current status: ${order.status}`);
        return null;
      }
      const prevStatus = order.status;
      const prevStepIndex = order.stepIndex;
      const prevStatusLabel = order.statusLabel;
      const prevEta = order.eta;
      const prevAssignedRiderPin = order.assignedRiderPin;
      const prevAssignedRiderName = order.assignedRiderName;
      const prevAssignedRiderPhone = order.assignedRiderPhone;
      const prevAssignedRiderVehicle = order.assignedRiderVehicle;
      const prevRiderAssignedAt = order.riderAssignedAt;
      const prevRiderPickupStage = order.riderPickupStage;
      const prevWaitingStartedAt = order.waitingStartedAt;
      const prevRiderWaitingAtDoorstep = order.riderWaitingAtDoorstep;
      const prevCancelledBy = order.cancelledBy;
      const prevCfPaymentStatus = order.cf_payment_status;
      const prevCfPaymentStatusCamel = order.cfPaymentStatus;
      const prevRefundStatus = order.refundStatus;
      const prevRefundMessage = order.refundMessage;
      const prevAddressDetails = order.addressDetails ? { ...order.addressDetails } : null;
      const prevAddress_details = order.address_details ? { ...order.address_details } : null;
      const restoreCancelledMutations = () => {
        order.assignedRiderPin = prevAssignedRiderPin;
        order.assignedRiderName = prevAssignedRiderName;
        order.assignedRiderPhone = prevAssignedRiderPhone;
        order.assignedRiderVehicle = prevAssignedRiderVehicle;
        order.riderAssignedAt = prevRiderAssignedAt;
        order.riderPickupStage = prevRiderPickupStage;
        order.waitingStartedAt = prevWaitingStartedAt;
        order.riderWaitingAtDoorstep = prevRiderWaitingAtDoorstep;
        if (prevCancelledBy !== undefined) order.cancelledBy = prevCancelledBy;
        else delete order.cancelledBy;
        if (prevCfPaymentStatus !== undefined) order.cf_payment_status = prevCfPaymentStatus;
        else delete order.cf_payment_status;
        if (prevCfPaymentStatusCamel !== undefined) order.cfPaymentStatus = prevCfPaymentStatusCamel;
        else delete order.cfPaymentStatus;
        if (prevRefundStatus !== undefined) order.refundStatus = prevRefundStatus;
        else delete order.refundStatus;
        if (prevRefundMessage !== undefined) order.refundMessage = prevRefundMessage;
        else delete order.refundMessage;
        if (prevAddressDetails !== null) order.addressDetails = { ...prevAddressDetails };
        else delete order.addressDetails;
        if (prevAddress_details !== null) order.address_details = { ...prevAddress_details };
        else delete order.address_details;
      };
      order.status = 'cancelled';
      order.stepIndex = -1;
      order.statusLabel = 'Cancelled';
      order.eta = 'Order Cancelled';
      order.cancelledAt = Date.now();
      order._optimisticTimestamp = Date.now();
      order.pendingStatusSync = true;
      order.cancelledBy = extraData?.cancelledBy || source || 'admin';
      if (prevStatus === 'ready_for_pickup' || prevStatus === 'cooking' || prevStatus === 'on_the_way') {
        order.assignedRiderPin = null;
        order.assignedRiderName = null;
        order.assignedRiderPhone = null;
        order.assignedRiderVehicle = null;
        order.riderAssignedAt = null;
        order.riderPickupStage = null;
        order.waitingStartedAt = null;
        order.riderWaitingAtDoorstep = false;
        if (order.addressDetails) {
          delete order.addressDetails.riderPickupStage;
          delete order.addressDetails.riderAssignedAt;
          delete order.addressDetails.waitingStartedAt;
          order.addressDetails.riderWaitingAtDoorstep = false;
        }
        if (order.address_details && typeof order.address_details === 'object') {
          delete order.address_details.riderPickupStage;
          delete order.address_details.riderAssignedAt;
          delete order.address_details.waitingStartedAt;
          order.address_details.riderWaitingAtDoorstep = false;
        }
      }
      if (extraData?.cancellationReason) {
        order.cancellationReason = extraData.cancellationReason;
      }
      if (extraData && typeof extraData === 'object') {
        Object.assign(order, extraData);
      }

      const isOnline = Boolean(
        order.isPaidOnline ||
        order.is_paid_online ||
        order.payment_status === 'Paid' ||
        order.paymentStatus === 'Paid' ||
        order.cf_payment_id ||
        order.cfPaymentId ||
        String(order.cfPaymentStatus || order.cf_payment_status || '').toUpperCase() === 'SUCCESS' ||
        order.addressDetails?.paidMidDelivery ||
        order.address_details?.paidMidDelivery ||
        order.cf_order_id ||
        order.cfOrderId ||
        order.doorstep_upi ||
        order.doorstepUpi ||
        (order.paymentMethod && String(order.paymentMethod).toLowerCase().includes('online')) ||
        (order.payment_method && String(order.payment_method).toLowerCase().includes('online')) ||
        (order.paymentMethod && String(order.paymentMethod).toLowerCase().includes('cashfree')) ||
        (order.payment_method && String(order.payment_method).toLowerCase().includes('cashfree'))
      );
      if (isOnline) {
        order.cf_payment_status = 'REFUND_INITIATED';
        order.cfPaymentStatus = 'REFUND_INITIATED';
        order.refundStatus = 'INITIATED';
        order.refundMessage = 'Refund initiated — will be credited to your original payment method within an hour.';
        const existingAddr = {
          ...(order.addressDetails && typeof order.addressDetails === 'object' ? order.addressDetails : {}),
          ...(order.address_details && typeof order.address_details === 'object' ? order.address_details : {})
        };
        const updatedAddr = {
          ...existingAddr,
          refund_status: 'INITIATED',
          refund_initiated_at: Date.now(),
          refund_message: 'Refund initiated — will be credited to your original payment method within an hour.'
        };
        order.address_details = updatedAddr;
        order.addressDetails = updatedAddr;
      }
      this.saveOrders(list, { action: 'status_updated', orderId, order, prevStatus, source, timestamp: Date.now() });

      try {
        localStorage.setItem('quickbite_order_status_sync', JSON.stringify({
          orderId: order.id,
          status: 'cancelled',
          prevStatus,
          statusLabel: 'Cancelled',
          stepIndex: -1,
          eta: 'Order Cancelled',
          cancellationReason: order.cancellationReason,
          order,
          source,
          timestamp: Date.now()
        }));
      } catch {}

      const cleanId = String(orderId || '').replace(/^#/, '');
      const hashId = `#${cleanId}`;

      const doCancelUpdate = async (targetId) => {
        if (!targetId) return;
        try {
          const tokens = (typeof localStorage !== 'undefined')
            ? JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}')
            : {};
          const cleanTargetId = String(targetId).replace(/^#/, '');
          const trackingToken = order.trackingToken || tokens[targetId] || tokens[cleanTargetId] || tokens[`#${cleanTargetId}`];

          if (trackingToken && !order.trackingToken) {
            order.trackingToken = trackingToken;
          }
          if (trackingToken && typeof localStorage !== 'undefined') {
            try {
              tokens[targetId] = trackingToken;
              tokens[cleanTargetId] = trackingToken;
              localStorage.setItem('quickbite_tracking_tokens', JSON.stringify(tokens));
            } catch {}
          }

          // Authoritative Gateway Call: Cancel order via serverless function
          const res = await this._orderAction('cancel_order', {
            orderId: targetId,
            trackingToken,
            reason: order.cancellationReason || (source === 'customer' ? 'Cancelled by customer' : 'Cancelled by restaurant management')
          });

          if (res && (res.success || res.order || res.idempotent)) {
            delete order.pendingStatusSync;
            if (res.order && typeof res.order === 'object') {
              Object.assign(order, res.order);
              if (res.order.address_details && typeof res.order.address_details === 'object') {
                order.addressDetails = { ...(order.addressDetails || {}), ...res.order.address_details };
                order.address_details = order.addressDetails;
                if (res.order.address_details.refund_status) {
                  order.refundStatus = res.order.address_details.refund_status;
                } else {
                  delete order.refundStatus;
                }
              }
              if (res.order.cf_payment_status) {
                order.cfPaymentStatus = res.order.cf_payment_status;
              }
            }
            this.saveOrders(list);
            return order;
          }
          throw new Error(res?.error || 'Server rejected cancellation');
        } catch (gatewayErr) {
          const errMsg = String(gatewayErr?.message || '').toLowerCase();
          const isNetwork = errMsg.includes('fetch') || errMsg.includes('network') || (typeof navigator !== 'undefined' && navigator.onLine === false);
          if (isNetwork) {
            // Keep pendingStatusSync = true for background retry on reconnect
            order.pendingStatusSync = true;
            this.saveOrders(list);
          } else if (/cooking|preparation|cannot cancel|ready_for_pickup|on_the_way|delivered|undelivered/.test(errMsg)) {
            // Server rejected because preparation, dispatch, or delivery already progressed concurrently
            const resolvedState = resolveCancelRejectionFallback(errMsg, prevStatus);
            delete order.pendingStatusSync;
            delete order._optimisticTimestamp;
            order.status = resolvedState.status;
            order.statusLabel = resolvedState.statusLabel;
            order.stepIndex = resolvedState.stepIndex;
            delete order.cancellationReason;
            delete order.cancelledAt;
            restoreCancelledMutations();
            this.saveOrders(list);
            this.syncOrdersFromSupabase(true).catch(() => {});
            throw gatewayErr;
          } else {
            // Other server rejection (e.g. 401/403/400): roll back state!
            delete order.pendingStatusSync;
            order.status = prevStatus;
            order.stepIndex = prevStepIndex;
            order.statusLabel = prevStatusLabel;
            order.eta = prevEta;
            delete order.cancellationReason;
            delete order.cancelledAt;
            restoreCancelledMutations();
            this.saveOrders(list);
            throw gatewayErr;
          }
        }
      };

      const cancelPromise = doCancelUpdate(order.id);
      order.serverPromise = cancelPromise;

      // Broadcast cancellation across all connected devices via Supabase Realtime channel
      try {
        this._ensureBroadcastSubscribedAndSend('order_status_updated', {
          orderId: order.id,
          status: 'cancelled',
          prevStatus,
          statusLabel: 'Cancelled',
          stepIndex: -1,
          eta: 'Order Cancelled',
          cancellationReason: order.cancellationReason,
          order,
          source,
          timestamp: Date.now()
        }).catch(() => {});
      } catch {}

      return order;
    }

    // PIPELINE STATUS RANKINGS (Strictly monotonic & irreversible)
    // 0: Accepted -> 1: Preparing -> 2: Ready to Dispatch -> 3: Dispatched -> 4: Delivered / Undelivered
    const STATUS_RANKS = {
      'pending': -1, // Backwards compatibility for legacy orders
      'accepted': 0,
      'cooking': 1,
      'ready_for_pickup': 2,
      'on_the_way': 3,
      'delivered': 4,
      'undelivered': 4
    };

    const currentRank = STATUS_RANKS[order.status] !== undefined ? STATUS_RANKS[order.status] : 0;
    const targetRank = STATUS_RANKS[newStatus] !== undefined ? STATUS_RANKS[newStatus] : -1;

    // STRICT RULE: Once passed, order status CANNOT be reversed or set backwards
    if (targetRank <= currentRank) {
      console.warn(`[DataService] Action blocked: Order ${orderId} is currently "${order.status}" (step ${currentRank}). Status pipeline is permanent and cannot be reversed to "${newStatus}" (step ${targetRank}).`);
      return null;
    }

    // STRICT POLICY: Only the Delivery Boy / Rider (or Admin) can pick up ('on_the_way'), deliver ('delivered'), or mark 'undelivered'!
    if ((newStatus === 'on_the_way' || newStatus === 'delivered' || newStatus === 'undelivered') && source !== 'rider' && source !== 'admin') {
      console.warn(`[DataService] Action blocked: Order ${orderId} status "${newStatus}" cannot be set by ${source}. Only the Delivery Partner or Admin can set this status.`);
      return null;
    }

    const prevStatus = order.status;
    const prevStepIndex = order.stepIndex;
    const prevStatusLabel = order.statusLabel;
    const prevEta = order.eta;
    const prevRiderWaitingAtDoorstep = order.riderWaitingAtDoorstep;
    const prevWaitingStartedAt = order.waitingStartedAt;
    const prevCancellationReason = order.cancellationReason;
    const prevUndeliveredReason = order.undeliveredReason;
    const prevUndeliveredAt = order.undeliveredAt;
    const prevReturnToKitchen = order.returnToKitchen;
    const prevDeliveredAt = order.deliveredAt;
    const prevCashCollected = order.cashCollected;
    const prevCash_collected = order.cash_collected;
    order.status = newStatus;
    order._optimisticTimestamp = Date.now();
    if (newStatus === 'accepted') {
      order.stepIndex = 0;
      order.statusLabel = 'Accepted';
      order.eta = '25 - 35 Minutes';
    } else if (newStatus === 'cooking') {
      order.stepIndex = 1;
      order.statusLabel = 'Preparing';
      order.eta = '15 - 20 Minutes';
    } else if (newStatus === 'ready_for_pickup') {
      order.stepIndex = 2;
      order.statusLabel = 'Ready to Dispatch';
      order.eta = '10 - 15 Minutes';
      const readyTs = parseTimestampMs(order.readyAt || order.addressDetails?.readyAt || order.address_details?.readyAt) || Date.now();
      order.readyAt = readyTs;
      order.addressDetails = { ...(order.addressDetails || {}), readyAt: readyTs };
      if (order.address_details && typeof order.address_details === 'object') {
        order.address_details = { ...order.address_details, readyAt: readyTs };
      }
    } else if (newStatus === 'on_the_way') {
      order.stepIndex = 3;
      order.statusLabel = 'Dispatched for Delivery';
      order.eta = '5 - 10 Minutes';
    } else if (newStatus === 'delivered') {
      order.stepIndex = 4;
      order.statusLabel = 'Delivered';
      order.eta = 'Delivered 🎉';
      order.deliveredAt = order.deliveredAt || Date.now();
      if (order.cancellationReason && order.cancellationReason.startsWith('[DOORSTEP_WAIT]')) {
        order.cancellationReason = null;
      }
    } else if (newStatus === 'undelivered') {
      order.stepIndex = 4;
      order.statusLabel = 'Undelivered (Returned to Kitchen)';
      order.eta = 'Returned to Kitchen';
      order.undeliveredAt = order.undeliveredAt || Date.now();
      order.returnToKitchen = true;
      order.cashCollected = 0;
      order.cash_collected = 0;
      if (extraData?.undeliveredReason || extraData?.reason) {
        order.undeliveredReason = extraData.undeliveredReason || extraData.reason;
        order.cancellationReason = order.undeliveredReason;
      }
    }

    if (extraData && typeof extraData === 'object') {
      const { riderLat: _ignoredLat, riderLng: _ignoredLng, ...orderSafeExtras } = extraData;
      Object.assign(order, orderSafeExtras);
      const latNum = Number(_ignoredLat);
      const lngNum = Number(_ignoredLng);
      if (Number.isFinite(latNum) && Number.isFinite(lngNum) && !(latNum === 0 && lngNum === 0)) {
        order._pendingSyncRiderCoords = { riderLat: latNum, riderLng: lngNum };
      } else {
        delete order._pendingSyncRiderCoords;
      }
    }

    this.saveOrders(list, { action: 'status_updated', orderId, order, prevStatus, source, timestamp: Date.now() });

    try {
      localStorage.setItem('quickbite_order_status_sync', JSON.stringify({
        orderId: order.id,
        status: order.status,
        prevStatus: prevStatus,
        statusLabel: order.statusLabel,
        stepIndex: order.stepIndex,
        eta: order.eta,
        order: order,
        source: source,
        timestamp: Date.now()
      }));
    } catch {}

    // Broadcast across all connected devices via Supabase Realtime channel
    try {
      this._ensureBroadcastSubscribedAndSend('order_status_updated', {
        orderId: order.id,
        status: order.status,
        prevStatus: prevStatus,
        statusLabel: order.statusLabel,
        stepIndex: order.stepIndex,
        eta: order.eta,
        order: order,
        source: source,
        timestamp: Date.now()
      }).catch(() => {});
    } catch {}

    // Resilient Supabase database update
    try {
      const cleanId = String(orderId || '').replace(/^#/, '');
      const hashId = `#${cleanId}`;
      const fullPayload = {
        status: order.status,
        step_index: order.stepIndex,
        status_label: order.statusLabel,
        eta: order.eta
      };
      if (order.deliveredAt) fullPayload.delivered_at = Number(order.deliveredAt);
      if (order.undeliveredAt && !fullPayload.delivered_at) fullPayload.delivered_at = Number(order.undeliveredAt);
      if (order.status === 'delivered') {
        fullPayload.cancellation_reason = null;
      } else if (order.cancellationReason || order.undeliveredReason) {
        fullPayload.cancellation_reason = order.cancellationReason || order.undeliveredReason;
      }
      if (order.assignedRiderPin) fullPayload.assigned_rider_pin = order.assignedRiderPin;
      if (order.assignedRiderName) fullPayload.assigned_rider_name = order.assignedRiderName;
      if (order.assignedRiderPhone) fullPayload.assigned_rider_phone = order.assignedRiderPhone;
      if (order.paymentMethod) fullPayload.payment_method = order.paymentMethod;
      if (typeof order.isPaidOnline === 'boolean') fullPayload.is_paid_online = order.isPaidOnline;
      if (typeof order.doorstepUpi === 'boolean') fullPayload.doorstep_upi = order.doorstepUpi;
      if (order.status === 'delivered') {
        const hasPayment = order.doorstepUpi || order.isPaidOnline || (typeof extraData?.cashCollected === 'number' && extraData.cashCollected > 0);
        if (hasPayment) {
          fullPayload.payment_status = 'Paid';
          order.paymentStatus = 'Paid';
        }
      }
      if (typeof extraData?.cashCollected === 'number' || typeof order.cashCollected === 'number' || typeof order.cash_collected === 'number') {
        const cashAmt = typeof extraData?.cashCollected === 'number' ? extraData.cashCollected : (order.cashCollected || order.cash_collected || 0);
        fullPayload.cash_collected = cashAmt;
        order.cashCollected = cashAmt;
        order.cash_collected = cashAmt;
      }

      const basePayload = {
        status: order.status,
        step_index: order.stepIndex,
        status_label: order.statusLabel,
        eta: order.eta
      };

      const doUpdate = async (targetId) => {
        try {
          const tokens = (typeof localStorage !== 'undefined')
            ? JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}')
            : {};
          const cleanId = String(targetId).replace(/^#/, '');
          const trackingToken = order.trackingToken || tokens[targetId] || tokens[cleanId] || tokens[`#${cleanId}`];

          const res = await this._orderAction('update_status', {
            orderId: targetId,
            status: order.status,
            stepIndex: order.stepIndex,
            statusLabel: order.statusLabel,
            eta: order.eta,
            deliveredAt: order.deliveredAt || order.undeliveredAt,
            cancellationReason: order.cancellationReason || order.undeliveredReason,
            paymentStatus: order.paymentStatus,
            cashCollected: extraData?.cashCollected ?? order.cashCollected,
            isPaidOnline: order.isPaidOnline,
            doorstepUpi: order.doorstepUpi,
            safeDrop: extraData?.safeDrop ?? order.safeDrop,
            safeDropNote: extraData?.safeDropNote ?? order.safeDropNote,
            ...(Number.isFinite(Number(extraData?.riderLat)) && Number.isFinite(Number(extraData?.riderLng))
              ? { riderLat: Number(extraData.riderLat), riderLng: Number(extraData.riderLng) }
              : {})
          });

          const serverOrder = res && res.order && typeof res.order === 'object' ? res.order : null;
          if (serverOrder) {
            delete order.pendingStatusSync;
            delete order._pendingSyncRiderCoords;
            const serverStatus = serverOrder.status;
            const serverCornerStatuses = serverOrder.corner_statuses || serverOrder.cornerStatuses || serverOrder.address_details?.cornerStatuses;
            if (serverCornerStatuses) {
              order.cornerStatuses = serverCornerStatuses;
            }
            if (serverOrder.address_details && typeof serverOrder.address_details === 'object') {
              order.addressDetails = serverOrder.address_details;
              order.address_details = serverOrder.address_details;
              if (serverOrder.address_details.readyAt || serverOrder.ready_at) {
                order.readyAt = parseTimestampMs(serverOrder.address_details.readyAt || serverOrder.ready_at) || order.readyAt || null;
              }
              if (serverOrder.address_details.lastReleasedAt || serverOrder.last_released_at) {
                order.lastReleasedAt = parseTimestampMs(serverOrder.address_details.lastReleasedAt || serverOrder.last_released_at) || order.lastReleasedAt || null;
              }
            }
            if (typeof serverOrder.is_paid_online === 'boolean') {
              order.isPaidOnline = serverOrder.is_paid_online;
              order.is_paid_online = serverOrder.is_paid_online;
            }
            if (typeof serverOrder.doorstep_upi === 'boolean') {
              order.doorstepUpi = serverOrder.doorstep_upi;
            }
            if (serverOrder.payment_status) {
              order.paymentStatus = serverOrder.payment_status;
            }
            if (serverOrder.payment_method) {
              order.paymentMethod = serverOrder.payment_method;
            }
            if (serverOrder.cash_collected !== undefined && serverOrder.cash_collected !== null) {
              order.cashCollected = Number(serverOrder.cash_collected);
              order.cash_collected = Number(serverOrder.cash_collected);
            }
            if (res?.paidOnlineJustNow) {
              order._paidOnlineJustNow = true;
            }
            if (serverStatus && serverStatus !== order.status) {
              // Mixed-corner lobby reconciliation: server keeps overall status (e.g. 'cooking') while main kitchen is ready
              delete order._optimisticTimestamp;
              order.status = serverStatus;
              if (!['ready_for_pickup', 'on_the_way', 'delivered', 'undelivered'].includes(serverStatus) && !(serverOrder.address_details?.readyAt || serverOrder.ready_at)) {
                order.readyAt = null;
              }
              order.stepIndex = typeof serverOrder.step_index === 'number'
                ? serverOrder.step_index
                : (STATUS_TO_STEP_INDEX[serverStatus] !== undefined ? STATUS_TO_STEP_INDEX[serverStatus] : order.stepIndex);
              if (serverOrder.status_label || serverOrder.statusLabel) {
                order.statusLabel = serverOrder.status_label || serverOrder.statusLabel;
              }
              if (serverOrder.eta) {
                order.eta = serverOrder.eta;
              }
            } else {
              if (serverOrder.status_label || serverOrder.statusLabel) {
                order.statusLabel = serverOrder.status_label || serverOrder.statusLabel;
              }
              if (serverOrder.eta) {
                order.eta = serverOrder.eta;
              }
            }
            this.saveOrders(list, {
              action: 'status_updated',
              orderId: order.id,
              order,
              prevStatus,
              source: 'server_reconcile',
              timestamp: Date.now()
            });
          } else if (res && (res.success || res.idempotent)) {
            delete order.pendingStatusSync;
            delete order._pendingSyncRiderCoords;
            this.saveOrders(list);
          }

          if (serverOrder && res?.paidOnlineJustNow) {
            return { ...serverOrder, paidOnlineJustNow: true };
          }
          return serverOrder || order;
        } catch (actionErr) {
          console.warn('[DataService] updateOrderStatus server sync error:', actionErr?.message || actionErr);
          const httpStatus = Number(actionErr?.status || actionErr?.data?.status);
          const isAuthoritativeRejection = [400, 401, 403, 404, 409].includes(httpStatus);
          if (isAuthoritativeRejection) {
            delete order.pendingStatusSync;
            delete order._pendingSyncRiderCoords;
            delete order._optimisticTimestamp;
            order.status = prevStatus;
            order.stepIndex = prevStepIndex;
            order.statusLabel = prevStatusLabel;
            order.eta = prevEta;
            order.riderWaitingAtDoorstep = prevRiderWaitingAtDoorstep;
            if (prevWaitingStartedAt !== undefined) order.waitingStartedAt = prevWaitingStartedAt;
            else delete order.waitingStartedAt;
            if (prevCancellationReason !== undefined) order.cancellationReason = prevCancellationReason;
            else delete order.cancellationReason;
            if (prevUndeliveredReason !== undefined) order.undeliveredReason = prevUndeliveredReason;
            else delete order.undeliveredReason;
            if (prevUndeliveredAt !== undefined) order.undeliveredAt = prevUndeliveredAt;
            else delete order.undeliveredAt;
            if (prevReturnToKitchen !== undefined) order.returnToKitchen = prevReturnToKitchen;
            else delete order.returnToKitchen;
            if (prevDeliveredAt !== undefined) order.deliveredAt = prevDeliveredAt;
            else delete order.deliveredAt;
            if (prevCashCollected !== undefined) order.cashCollected = prevCashCollected;
            else delete order.cashCollected;
            if (prevCash_collected !== undefined) order.cash_collected = prevCash_collected;
            else delete order.cash_collected;
            this.saveOrders(list);
            this._lastOrdersSyncVersion = 0;
            this.syncOrdersFromSupabase(true).catch(() => {});
            throw actionErr;
          }
          order.pendingStatusSync = true;
          this.saveOrders(list);
          throw actionErr;
        }
      };

      const serverPromise = doUpdate(orderId).catch((err) => {
        const httpStatus = Number(err?.status || err?.data?.status);
        if (![400, 401, 403, 404, 409].includes(httpStatus)) {
          order.pendingStatusSync = true;
          this.saveOrders(list);
        }
        throw err;
      });
      order.serverPromise = serverPromise;
    } catch (err) {}

    return order;
  }

  applyMidDeliveryPaymentUpdate(serverOrder, fallbackOrderId = null) {
    const rawId = serverOrder?.id || fallbackOrderId;
    if (!rawId) return null;
    const norm = (id) => String(id || '').trim().replace(/^#/, '');
    const targetNorm = norm(rawId);
    const list = this.getOrders();
    const idx = list.findIndex(o => o && (o.id === rawId || norm(o.id) === targetNorm));
    if (idx === -1 && !serverOrder) return null;

    const existing = idx !== -1 ? list[idx] : {};
    const incomingAddr = (serverOrder?.address_details && typeof serverOrder.address_details === 'object')
      ? serverOrder.address_details
      : (serverOrder?.addressDetails && typeof serverOrder.addressDetails === 'object' ? serverOrder.addressDetails : {});
    const mergedAddr = {
      ...(existing.addressDetails || existing.address_details || {}),
      ...incomingAddr,
      paidMidDelivery: true,
      paidMidDeliveryAt: incomingAddr.paidMidDeliveryAt || Date.now()
    };

    const canonicalId = serverOrder?.id || existing.id || (String(rawId).startsWith('#') ? String(rawId) : `#${targetNorm}`);
    const parsedCreatedAt = typeof existing.createdAt === 'number'
      ? existing.createdAt
      : (Number(serverOrder?.created_at || 0) || Date.parse(serverOrder?.created_at || '') || Date.now());

    const updatedOrder = {
      ...existing,
      id: canonicalId,
      createdAt: parsedCreatedAt,
      status: serverOrder?.status || existing.status || 'accepted',
      statusLabel: serverOrder?.status_label || serverOrder?.statusLabel || existing.statusLabel || 'Accepted',
      stepIndex: typeof serverOrder?.step_index === 'number'
        ? serverOrder.step_index
        : (typeof existing.stepIndex === 'number' ? existing.stepIndex : 1),
      eta: serverOrder?.eta || existing.eta || '20 - 30 Minutes',
      total: serverOrder?.total || existing.total || '₹0',
      items: Array.isArray(serverOrder?.items) ? serverOrder.items : (existing.items || []),
      itemsSummary: serverOrder?.items_summary || serverOrder?.itemsSummary || existing.itemsSummary || '',
      deliveryAddress: serverOrder?.delivery_address || serverOrder?.deliveryAddress || existing.deliveryAddress || 'Express Delivery',
      deliveryType: serverOrder?.delivery_type || serverOrder?.deliveryType || existing.deliveryType || 'Delivery',
      customerName: serverOrder?.customer_name || serverOrder?.customerName || existing.customerName || 'Guest',
      customerEmail: serverOrder?.customer_email || serverOrder?.customerEmail || existing.customerEmail || '',
      customerPhone: serverOrder?.customer_phone || serverOrder?.customerPhone || existing.customerPhone || '',
      pickupCode: serverOrder?.pickup_code || serverOrder?.pickupCode || existing.pickupCode || '',
      trackingToken: serverOrder?.tracking_token || serverOrder?.trackingToken || existing.trackingToken || '',
      paymentMethod: serverOrder?.payment_method || serverOrder?.paymentMethod || 'Online',
      paymentStatus: serverOrder?.payment_status || serverOrder?.paymentStatus || 'Paid',
      isPaidOnline: true,
      is_paid_online: true,
      doorstepUpi: Boolean(serverOrder?.doorstep_upi ?? serverOrder?.doorstepUpi ?? false),
      cashCollected: 0,
      cash_collected: 0,
      cfOrderId: serverOrder?.cf_order_id || serverOrder?.cfOrderId || existing.cfOrderId || null,
      cfPaymentId: serverOrder?.cf_payment_id || serverOrder?.cfPaymentId || existing.cfPaymentId || null,
      cfPaymentStatus: 'SUCCESS',
      addressDetails: mergedAddr,
      address_details: mergedAddr,
      updatedAt: Date.now()
    };

    if (idx !== -1) {
      list[idx] = updatedOrder;
    } else {
      list.unshift(updatedOrder);
    }
    this.saveOrders(list, {
      action: 'status_updated',
      orderId: updatedOrder.id,
      order: updatedOrder,
      prevStatus: updatedOrder.status,
      paymentUpdated: true,
      paidMidDelivery: true,
      source: 'customer_midpay',
      timestamp: Date.now()
    });

    try {
      localStorage.setItem('quickbite_order_status_sync', JSON.stringify({
        orderId: updatedOrder.id,
        status: updatedOrder.status,
        prevStatus: updatedOrder.status,
        statusLabel: updatedOrder.statusLabel,
        stepIndex: updatedOrder.stepIndex,
        eta: updatedOrder.eta,
        order: updatedOrder,
        paymentUpdated: true,
        paidMidDelivery: true,
        source: 'customer_midpay',
        timestamp: Date.now()
      }));
    } catch {}

    try {
      this._ensureBroadcastSubscribedAndSend('order_payment_updated', {
        orderId: updatedOrder.id,
        order: updatedOrder,
        isPaidOnline: true,
        paidMidDelivery: true,
        timestamp: Date.now()
      }).catch(() => {});
    } catch {}

    return updatedOrder;
  }

  updateOrder(orderId, updatedOrderData) {
    if (!orderId) return null;
    const norm = (id) => String(id || '').trim().replace(/^#/, '');
    const targetNorm = norm(orderId);
    const list = this.getOrders();
    const idx = list.findIndex(o => o && (o.id === orderId || norm(o.id) === targetNorm));
    if (idx === -1) return null;

    // PIPELINE STATUS RANKINGS (Strictly monotonic & irreversible)
    const STATUS_RANKS = {
      'pending': -1,
      'accepted': 0,
      'cooking': 1,
      'ready_for_pickup': 2,
      'on_the_way': 3,
      'delivered': 4,
      'undelivered': 4
    };

    if (updatedOrderData.status === 'cancelled') {
      const isStaff = ['admin', 'owner', 'staff', 'system'].includes(updatedOrderData.source);
      const hasReason = Boolean(updatedOrderData.cancellationReason && String(updatedOrderData.cancellationReason).trim());
      const isReadyStaffCancel = isStaff && list[idx].status === 'ready_for_pickup' && hasReason;
      const isCookingStaffCancel = isStaff && list[idx].status === 'cooking';
      const isDispatchedStaffCancel = isStaff && list[idx].status === 'on_the_way' && hasReason;

      if (['delivered', 'undelivered'].includes(list[idx].status) ||
          (list[idx].status === 'on_the_way' && !isDispatchedStaffCancel) ||
          (list[idx].status === 'cooking' && !isCookingStaffCancel) ||
          (list[idx].status === 'ready_for_pickup' && !isReadyStaffCancel)) {
        console.warn(`[DataService] Action blocked in updateOrder: Order ${orderId} cannot be cancelled once kitchen preparation has begun (current status: ${list[idx].status}).`);
        return null;
      }
      if (list[idx].status === 'ready_for_pickup' || list[idx].status === 'cooking' || list[idx].status === 'on_the_way') {
        updatedOrderData.assignedRiderPin = null;
        updatedOrderData.assignedRiderName = null;
        updatedOrderData.assignedRiderPhone = null;
        updatedOrderData.assignedRiderVehicle = null;
        updatedOrderData.riderAssignedAt = null;
        updatedOrderData.riderPickupStage = null;
        updatedOrderData.waitingStartedAt = null;
        updatedOrderData.riderWaitingAtDoorstep = false;
        if (list[idx].addressDetails) {
          delete list[idx].addressDetails.riderPickupStage;
          delete list[idx].addressDetails.riderAssignedAt;
          delete list[idx].addressDetails.waitingStartedAt;
          list[idx].addressDetails.riderWaitingAtDoorstep = false;
        }
        if (list[idx].address_details && typeof list[idx].address_details === 'object') {
          delete list[idx].address_details.riderPickupStage;
          delete list[idx].address_details.riderAssignedAt;
          delete list[idx].address_details.waitingStartedAt;
          list[idx].address_details.riderWaitingAtDoorstep = false;
        }
      }
    } else if (updatedOrderData.status) {
      const currentRank = STATUS_RANKS[list[idx].status] !== undefined ? STATUS_RANKS[list[idx].status] : 0;
      const targetRank = STATUS_RANKS[updatedOrderData.status] !== undefined ? STATUS_RANKS[updatedOrderData.status] : -1;

      // STRICT RULE: Once passed, order status CANNOT be reversed or set backwards
      if (targetRank <= currentRank) {
        console.warn(`[DataService] Action blocked in updateOrder: Order ${orderId} is currently "${list[idx].status}" (step ${currentRank}). Status pipeline is permanent and cannot be reversed to "${updatedOrderData.status}" (step ${targetRank}).`);
        delete updatedOrderData.status;
      }
    }

    // Allow rider, manager, admin, and owner to update delivery pipeline states in updateOrder
    const allowedDeliverySources = ['rider', 'admin', 'owner', 'staff', 'system'];
    if ((updatedOrderData.status === 'on_the_way' || updatedOrderData.status === 'delivered' || updatedOrderData.status === 'undelivered') && updatedOrderData.source && !allowedDeliverySources.includes(updatedOrderData.source)) {
      console.warn(`[DataService] Action blocked: Order ${orderId} cannot be dispatched or delivered by source "${updatedOrderData.source}" in updateOrder.`);
      return null;
    }

    const prevStatus = list[idx].status;
    list[idx] = { ...list[idx], ...updatedOrderData };

    if (updatedOrderData.status) {
      const s = updatedOrderData.status;
      if (s === 'pending') {
        list[idx].stepIndex = 0;
        list[idx].statusLabel = 'Pending Approval';
      } else if (s === 'accepted') {
        list[idx].stepIndex = 0;
        list[idx].statusLabel = 'Accepted';
      } else if (s === 'cooking') {
        list[idx].stepIndex = 1;
        list[idx].statusLabel = 'Preparing';
      } else if (s === 'ready_for_pickup' || s === 'ready') {
        list[idx].stepIndex = 2;
        list[idx].statusLabel = 'Ready to Dispatch';
      } else if (s === 'on_the_way') {
        list[idx].stepIndex = 3;
        list[idx].statusLabel = 'On the way';
      } else if (s === 'delivered') {
        list[idx].stepIndex = 4;
        list[idx].statusLabel = 'Delivered';
      } else if (s === 'undelivered') {
        list[idx].stepIndex = 4;
        list[idx].statusLabel = 'Delivery Attempt Failed';
      } else if (s === 'cancelled') {
        list[idx].stepIndex = -1;
        list[idx].statusLabel = 'Cancelled';
        list[idx].eta = 'Order Cancelled';
      }
    }

    this.saveOrders(list, { action: 'status_updated', orderId, order: list[idx], prevStatus, source: updatedOrderData.source || 'admin', timestamp: Date.now() });

    try {
      localStorage.setItem('quickbite_order_status_sync', JSON.stringify({
        orderId: list[idx].id,
        status: list[idx].status,
        prevStatus: prevStatus,
        statusLabel: list[idx].statusLabel,
        stepIndex: list[idx].stepIndex,
        eta: list[idx].eta,
        order: list[idx],
        source: updatedOrderData.source || 'admin',
        timestamp: Date.now()
      }));
    } catch {}

    // Asynchronously update in Supabase (send mutable operational status only)
    try {
      const o = list[idx];
      const updatePayload = {
        status: o.status,
        stepIndex: o.stepIndex,
        step_index: o.stepIndex,
        statusLabel: o.statusLabel,
        status_label: o.statusLabel,
        eta: o.eta
      };
      if (o.cancellationReason) {
        updatePayload.cancellationReason = o.cancellationReason;
        updatePayload.cancellation_reason = o.cancellationReason;
      }
      if (o.deliveredAt) {
        updatePayload.deliveredAt = Number(o.deliveredAt);
        updatePayload.delivered_at = Number(o.deliveredAt);
      }
      this._orderAction('update_status', {
        orderId,
        ...updatePayload
      }).catch((err) => {
        const httpStatus = Number(err?.status || err?.data?.status || 0);
        if (![400, 401, 403, 404, 409].includes(httpStatus)) {
          o.pendingStatusSync = true;
          this.saveOrders(list);
        }
      });
    } catch (e) {}

    return list[idx];
  }

  deleteOrder(orderId) {
    // STRICT RULE: Individual orders are immutable legal & business records and cannot be deleted
    console.warn(`[DataService] Action blocked: Orders are permanent business records and cannot be deleted (Order ID: ${orderId}).`);
    return false;
  }

  async clearAllOrders() {
    // Security Hardening: Authorize and clear on server BEFORE wiping local state
    if (this.isStaffAuthorized()) {
      try {
        await this._adminStoreAction('clear_orders');
      } catch (e) {
        console.warn('[DataService] clearOrders server sync error:', e?.message);
        throw e;
      }
    }

    this._lastOrdersSyncVersion = 0;
    this._lastHistoryOrdersSyncVersion = 0;
    this._hasLoadedFullOrderHistory = false;
    this._hasLoadedUnsettledSettlements = false;
    this.ordersCache = [];
    try {
      localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify([]));
      localStorage.removeItem('quickbite_my_order_ids');
      localStorage.removeItem('quickbite_order_status_sync');
      localStorage.removeItem('quickbite_acknowledged_alarms');
      localStorage.removeItem('quickbite_last_notified_order');
      localStorage.removeItem('quickbite_rider_payouts');
      localStorage.removeItem('quickbite_owner_handover_reconciled');
      Object.keys(localStorage).forEach(k => {
        if (k.startsWith('quickbite_cnr_start_') || k.startsWith('quickbite_order_') || k.startsWith('quickbite_payout_')) {
          localStorage.removeItem(k);
        }
      });
    } catch {}

    this.notifyChange('orders', { action: 'orders_cleared' });
    return true;
  }

  restoreDefaultDishes() {
    this.dishesCache = [...DEFAULT_DISHES];
    localStorage.setItem(STORAGE_KEYS.DISHES, JSON.stringify(DEFAULT_DISHES));
    this.categoriesCache = [...DEFAULT_CATEGORIES];
    localStorage.setItem(STORAGE_KEYS.CATEGORIES, JSON.stringify(DEFAULT_CATEGORIES));
    this.notifyChange('dishes');
    this.notifyChange('categories');
    return true;
  }

  // --- STORE SETTINGS & RUSH CONTROL ---
  getSettings() {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.SETTINGS);
      const parsed = data ? { ...DEFAULT_SETTINGS, ...JSON.parse(data) } : { ...DEFAULT_SETTINGS };
      
      // Ensure fixed restaurant backend coordinates: 12°43'14.2"N 77°17'12.6"E
      parsed.restaurantLat = RESTAURANT_COORDINATES.lat;
      parsed.restaurantLng = RESTAURANT_COORDINATES.lng;
      // Minimum order value setting (0 = no minimum order limit)
      parsed.minOrderValue = Math.max(0, Number(parsed.minOrderValue !== undefined ? parsed.minOrderValue : (parsed.minOrder ?? 0)));
      parsed.minOrder = parsed.minOrderValue;
      parsed.codEnabled = parsed.codEnabled !== false;
      const normalizedPrep = getKitchenPrepTimeRange(parsed);
      parsed.kitchenPrepMinMins = normalizedPrep.minMins;
      parsed.kitchenPrepMaxMins = normalizedPrep.maxMins;
      const distRules = normalizeKitchenDistanceRules(parsed);
      parsed.deliveryRadiusKm = distRules.maxRadiusKm;
      parsed.deliveryBaseRadiusKm = distRules.baseRadiusKm;
      parsed.deliveryExtraPerKmFee = distRules.extraPerKmFee;
      parsed.codDistanceLimitEnabled = distRules.codDistanceLimitEnabled;
      parsed.codMaxDistanceKm = distRules.codMaxDistanceKm;

      // Auto-expire rush pause if timer elapsed
      if (parsed.isRushPaused && parsed.pauseUntil && Date.now() >= parsed.pauseUntil) {
        parsed.isRushPaused = false;
        parsed.pauseUntil = null;
        localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(parsed));
        this.notifyChange('settings');
      }
      return parsed;
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  _normalizePatchFields(partialFields) {
    const cleanPatch = this._stripUndefinedSettingsKeys(partialFields);
    if (!this._isPlainSettingsObject(cleanPatch)) return {};
    if (cleanPatch.restaurantPhone !== undefined || cleanPatch.helpline !== undefined) {
      const phone = cleanPatch.restaurantPhone || cleanPatch.helpline || DEFAULT_SETTINGS.restaurantPhone;
      cleanPatch.restaurantPhone = phone;
      cleanPatch.helpline = phone;
    }
    if (cleanPatch.directDispatchOnPrep !== undefined) {
      cleanPatch.directDispatchOnPrep = Boolean(cleanPatch.directDispatchOnPrep);
    }
    if (cleanPatch.codEnabled !== undefined) {
      cleanPatch.codEnabled = cleanPatch.codEnabled !== false;
    }
    if (cleanPatch.mainCornerImage !== undefined) {
      cleanPatch.mainCornerImage = (typeof cleanPatch.mainCornerImage === 'string' && cleanPatch.mainCornerImage.trim())
        ? sanitizeCornerImageUrl(cleanPatch.mainCornerImage, '/savera-logo.png')
        : '/savera-logo.png';
    }
    if (cleanPatch.kitchenPrepMinMins !== undefined || cleanPatch.kitchenPrepMaxMins !== undefined) {
      const current = typeof this.getSettings === 'function' ? this.getSettings() : { ...DEFAULT_SETTINGS };
      const normalizedPrep = getKitchenPrepTimeRange({ ...current, ...cleanPatch });
      cleanPatch.kitchenPrepMinMins = normalizedPrep.minMins;
      cleanPatch.kitchenPrepMaxMins = normalizedPrep.maxMins;
    }
    return cleanPatch;
  }

  _applyLocalSettingsMerge(cleanPatch) {
    if (this.portalType === 'owner' && cleanPatch &&
        Object.prototype.hasOwnProperty.call(cleanPatch, 'riderTestingModePin')) {
      const cleanPin = cleanPatch.riderTestingModePin ? String(cleanPatch.riderTestingModePin).trim() : null;
      this._ownerTestingModePin = cleanPin;
      try {
        if (typeof sessionStorage !== 'undefined') {
          if (cleanPin) sessionStorage.setItem('quickbite_owner_testing_pin', cleanPin);
          else sessionStorage.removeItem('quickbite_owner_testing_pin');
        }
      } catch {}
    }
    const existing = typeof this.getSettings === 'function' ? this.getSettings() : { ...DEFAULT_SETTINGS };
    const existingPayoutCfg = this._getStoredLivePayoutConfig();
    const mergedInput = this._deepMergeSettings(existing, cleanPatch);
    const effectivePayoutCfg = this._mergePayoutConfigLayers(existingPayoutCfg, mergedInput.payoutConfig);
    if (this._isMeaningfulPayoutConfig(effectivePayoutCfg)) {
      mergedInput.payoutConfig = effectivePayoutCfg;
    } else {
      delete mergedInput.payoutConfig;
    }
    if (typeof mergedInput.directDispatchOnPrep !== 'undefined') {
      this._directDispatchOnPrep = Boolean(mergedInput.directDispatchOnPrep);
    }
    if (typeof mergedInput.mainCornerImage === 'string' && mergedInput.mainCornerImage.trim()) {
      this.mainCornerImageCache = sanitizeCornerImageUrl(mergedInput.mainCornerImage, '/savera-logo.png');
    } else if (cleanPatch && Object.prototype.hasOwnProperty.call(cleanPatch, 'mainCornerImage')) {
      this.mainCornerImageCache = '/savera-logo.png';
    }
    const phone = mergedInput.restaurantPhone || mergedInput.helpline || DEFAULT_SETTINGS.restaurantPhone;
    const normalizedPrep = getKitchenPrepTimeRange(mergedInput);
    const distRules = normalizeKitchenDistanceRules(mergedInput);
    const toSave = {
      ...mergedInput,
      codEnabled: mergedInput.codEnabled !== false,
      restaurantLat: RESTAURANT_COORDINATES.lat,
      restaurantLng: RESTAURANT_COORDINATES.lng,
      restaurantPhone: phone,
      helpline: phone,
      kitchenPrepMinMins: normalizedPrep.minMins,
      kitchenPrepMaxMins: normalizedPrep.maxMins,
      deliveryRadiusKm: distRules.maxRadiusKm,
      deliveryBaseRadiusKm: distRules.baseRadiusKm,
      deliveryExtraPerKmFee: distRules.extraPerKmFee,
      codDistanceLimitEnabled: distRules.codDistanceLimitEnabled,
      codMaxDistanceKm: distRules.codMaxDistanceKm
    };
    delete toSave.riderTestingModePin;
    delete toSave.riderTestingModePinHmac;
    delete toSave.riderTestingModeIsMe;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(toSave));
      }
    } catch {}
    if (typeof this.refreshDishesEffectiveStock === 'function') {
      this.refreshDishesEffectiveStock(toSave);
    }
    const eventSettings = this.portalType === 'owner'
      ? { ...toSave, riderTestingModePin: this.getOwnerTestingModePin() }
      : toSave;
    this.notifyChange('settings', { settings: eventSettings });
    return eventSettings;
  }

  async patchSettings(partialFields, options = {}) {
    const cleanPatch = this._normalizePatchFields(partialFields);
    if (!this._isPlainSettingsObject(cleanPatch) || Object.keys(cleanPatch).length === 0) {
      return {
        ...this.getSettings(),
        _syncedToCloud: false,
        _localOnly: true,
        _error: 'Settings patch must contain at least one field'
      };
    }

    // Pre-sync lock in browser contexts: never allow a fresh/uninitialized tab to write before live settings load
    if (typeof window !== 'undefined' && !this._hasSyncedLiveSettings && !options.skipPreSync) {
      await this.syncSettingsFromSupabase(true).catch(() => null);
      if (!this._hasSyncedLiveSettings) {
        return {
          ...this.getSettings(),
          _syncedToCloud: false,
          _localOnly: true,
          _preSyncBlocked: true,
          _error: 'Loading latest store settings — please try saving again'
        };
      }
    }

    let prevRaw = null;
    try {
      if (typeof localStorage !== 'undefined') {
        prevRaw = localStorage.getItem(STORAGE_KEYS.SETTINGS);
      }
    } catch {}
    const prevSettings = this.getSettings();
    const prevDirectFlag = this._directDispatchOnPrep;
    const prevMainCornerImg = this.mainCornerImageCache;

    const toSave = this._applyLocalSettingsMerge(cleanPatch);
    if (typeof window === 'undefined') {
      return toSave;
    }

    const res = await this.syncSettingsPatchToSupabase(cleanPatch, { ...options, skipPreSync: true });
    if (!res || res._syncedToCloud === false || res._localOnly) {
      try {
        if (typeof localStorage !== 'undefined') {
          if (prevRaw === null) {
            localStorage.removeItem(STORAGE_KEYS.SETTINGS);
          } else {
            localStorage.setItem(STORAGE_KEYS.SETTINGS, prevRaw);
          }
        }
      } catch {}
      this._directDispatchOnPrep = prevDirectFlag;
      this.mainCornerImageCache = prevMainCornerImg;
      if (typeof this.refreshDishesEffectiveStock === 'function') {
        this.refreshDishesEffectiveStock(prevSettings);
      }
      this.notifyChange('settings', { settings: prevSettings, source: 'rollback' });
      return res;
    }
    return res;
  }

  saveSettings(settings, options = {}) {
    const cleanPatch = this._normalizePatchFields(settings && typeof settings === 'object' ? settings : {});
    let prevRaw = null;
    try {
      if (typeof localStorage !== 'undefined') {
        prevRaw = localStorage.getItem(STORAGE_KEYS.SETTINGS);
      }
    } catch {}
    const prevSettings = this.getSettings();
    const prevDirectFlag = this._directDispatchOnPrep;
    const prevMainCornerImg = this.mainCornerImageCache;

    const toSave = this._applyLocalSettingsMerge(cleanPatch);
    if (typeof window === 'undefined') {
      return toSave;
    }

    const patchToSend = Object.keys(cleanPatch).length > 0 ? cleanPatch : { storeOpen: toSave.storeOpen };
    return (async () => {
      if (!this._hasSyncedLiveSettings && !options.skipPreSync) {
        await this.syncSettingsFromSupabase(true).catch(() => null);
        if (!this._hasSyncedLiveSettings) {
          try {
            if (prevRaw === null) {
              localStorage.removeItem(STORAGE_KEYS.SETTINGS);
            } else {
              localStorage.setItem(STORAGE_KEYS.SETTINGS, prevRaw);
            }
          } catch {}
          this._directDispatchOnPrep = prevDirectFlag;
          this.mainCornerImageCache = prevMainCornerImg;
          if (typeof this.refreshDishesEffectiveStock === 'function') {
            this.refreshDishesEffectiveStock(prevSettings);
          }
          this.notifyChange('settings', { settings: prevSettings, source: 'pre_sync_abort' });
          return {
            ...prevSettings,
            _syncedToCloud: false,
            _localOnly: true,
            _preSyncBlocked: true,
            _error: 'Loading latest store settings — please try saving again'
          };
        }
      }
      const res = await this.syncSettingsPatchToSupabase(patchToSend, { ...options, skipPreSync: true });
      if (!res || res._syncedToCloud === false || res._localOnly) {
        try {
          if (prevRaw === null) {
            localStorage.removeItem(STORAGE_KEYS.SETTINGS);
          } else {
            localStorage.setItem(STORAGE_KEYS.SETTINGS, prevRaw);
          }
        } catch {}
        this._directDispatchOnPrep = prevDirectFlag;
        this.mainCornerImageCache = prevMainCornerImg;
        if (typeof this.refreshDishesEffectiveStock === 'function') {
          this.refreshDishesEffectiveStock(prevSettings);
        }
        this.notifyChange('settings', { settings: prevSettings, source: 'rollback' });
      }
      return res;
    })();
  }

  _wrapWithSettingsPromise(updated, syncPromise) {
    const result = { ...updated };
    if (syncPromise && typeof syncPromise.catch === 'function') {
      syncPromise.catch(() => {});
    }
    result.then = (onF, onR) => Promise.resolve(syncPromise).then(onF, onR);
    result.catch = (onR) => Promise.resolve(syncPromise).catch(onR);
    return result;
  }

  setRushPause(minutes, reason = 'High kitchen rush — orders temporarily paused') {
    const current = this.getSettings();
    const pauseUntil = Date.now() + minutes * 60 * 1000;
    const patchFields = {
      isRushPaused: true,
      pauseMinutes: minutes,
      pauseUntil: pauseUntil,
      pauseReason: reason
    };
    const updated = { ...current, ...patchFields };
    const syncPromise = this.patchSettings(patchFields);
    return this._wrapWithSettingsPromise(updated, syncPromise);
  }

  extendRushPause(additionalMinutes = 10) {
    const current = this.getSettings();
    const baseTime = (current.isRushPaused && current.pauseUntil && current.pauseUntil > Date.now())
      ? current.pauseUntil
      : Date.now();
    const newPauseUntil = baseTime + additionalMinutes * 60 * 1000;
    const remainingMins = Math.max(1, Math.round((newPauseUntil - Date.now()) / 60000));
    const patchFields = {
      isRushPaused: true,
      pauseMinutes: remainingMins,
      pauseUntil: newPauseUntil
    };
    const updated = { ...current, ...patchFields };
    const syncPromise = this.patchSettings(patchFields);
    return this._wrapWithSettingsPromise(updated, syncPromise);
  }

  getMaintenanceStatus(nowDate = null, options = {}) {
    const s = this.getSettings();
    const enforceInTest = Boolean(options?.enforceInTest || s?.enforceScheduleInTest);
    return getMaintenanceState(nowDate, { enforceInTest });
  }

  isUnderMaintenance(nowDate = null, options = {}) {
    return Boolean(this.getMaintenanceStatus(nowDate, options).active);
  }

  isStoreOpen(nowDate = null) {
    const s = this.getSettings();
    if (s.storeOpen === false) return false;

    // Guard: in Node automated test runner without explicit date, skip clock check unless explicitly requested
    const isNodeTest = typeof process !== 'undefined' && process.env && (process.env.NODE_ENV === 'test' || typeof process.env.NODE_TEST_CONTEXT !== 'undefined');
    if (isNodeTest && nowDate === null && !s.enforceScheduleInTest) {
      return true;
    }

    if (this.isUnderMaintenance(nowDate)) {
      return false;
    }

    const dateToUse = nowDate || new Date();
    const istNow = getNowInIST(dateToUse);
    const currentMinutes = istNow.getHours() * 60 + istNow.getMinutes();

    const openMinutes = parseTimeToMinutes(s.openTime, 660); // 11:00 AM default = 660
    const closeMinutes = parseTimeToMinutes(s.closeTime, 1380); // 11:00 PM default = 1380

    // Standard daytime window: e.g. 11:00 AM (660) to 11:00 PM (1380)
    if (openMinutes < closeMinutes) {
      return currentMinutes >= openMinutes && currentMinutes < closeMinutes;
    }
    // Overnight window: e.g. 9:00 PM (1260) to 2:00 AM (120)
    if (openMinutes > closeMinutes) {
      return currentMinutes >= openMinutes || currentMinutes < closeMinutes;
    }
    // 24 hours if openMinutes === closeMinutes
    return true;
  }

  setStoreOpen(isOpen, closedReason = null) {
    const current = this.getSettings();
    const patchFields = {
      storeOpen: Boolean(isOpen),
      ...(closedReason ? { storeClosedReason: String(closedReason).trim() } : {})
    };
    const updated = { ...current, ...patchFields };
    const syncPromise = this.patchSettings(patchFields);
    return this._wrapWithSettingsPromise(updated, syncPromise);
  }

  resumeOrders() {
    const current = this.getSettings();
    const patchFields = {
      isRushPaused: false,
      pauseUntil: null
    };
    const updated = { ...current, ...patchFields };
    const syncPromise = this.patchSettings(patchFields);
    return this._wrapWithSettingsPromise(updated, syncPromise);
  }

  setDeliveryRadius(kmOrConfig) {
    const current = this.getSettings();
    const isObj = kmOrConfig && typeof kmOrConfig === 'object';
    const rawMax = isObj
      ? (kmOrConfig.maxRadiusKm ?? kmOrConfig.deliveryRadiusKm ?? kmOrConfig.radiusKm ?? current.deliveryRadiusKm)
      : kmOrConfig;
    const maxKm = Math.max(1, Math.min(100, Number(rawMax) || 7));
    const rawBase = isObj
      ? (kmOrConfig.baseRadiusKm ?? kmOrConfig.deliveryBaseRadiusKm ?? kmOrConfig.baseKm ?? current.deliveryBaseRadiusKm)
      : Math.min(Number(current.deliveryBaseRadiusKm ?? maxKm), maxKm);
    const baseKm = Math.max(1, Math.min(maxKm, Number(rawBase) || Math.min(3, maxKm)));
    const rawExtra = isObj
      ? (kmOrConfig.extraPerKmFee ?? kmOrConfig.deliveryExtraPerKmFee ?? current.deliveryExtraPerKmFee)
      : current.deliveryExtraPerKmFee;
    const extraPerKmFee = Math.max(0, Math.min(500, Math.round((Number(rawExtra) || 0) * 100) / 100));
    const codLimitEnabled = isObj && kmOrConfig.codDistanceLimitEnabled !== undefined
      ? Boolean(kmOrConfig.codDistanceLimitEnabled)
      : Boolean(current.codDistanceLimitEnabled);
    const rawCodMax = isObj && kmOrConfig.codMaxDistanceKm !== undefined
      ? kmOrConfig.codMaxDistanceKm
      : (current.codMaxDistanceKm ?? 3);
    const codMaxKm = Math.max(1, Math.min(100, Number(rawCodMax) || 3));

    const patchFields = {
      restaurantLat: RESTAURANT_COORDINATES.lat,
      restaurantLng: RESTAURANT_COORDINATES.lng,
      deliveryRadiusKm: maxKm,
      deliveryBaseRadiusKm: baseKm,
      deliveryExtraPerKmFee: extraPerKmFee,
      codDistanceLimitEnabled: codLimitEnabled,
      codMaxDistanceKm: codMaxKm
    };
    const updated = { ...current, ...patchFields };
    const syncPromise = this.patchSettings(patchFields);
    return this._wrapWithSettingsPromise(updated, syncPromise);
  }

  // --- RESTAURANT BACKEND COORDINATES & ROAD ROUTING ENGINE ---
  getRestaurantCoordinates() {
    return RESTAURANT_COORDINATES;
  }

  // Straight aerial Haversine distance in kilometers from target coordinates (defaults to restaurant backend anchor)
  calculateStraightDistance(userLat, userLng, targetLat = RESTAURANT_COORDINATES.lat, targetLng = RESTAURANT_COORDINATES.lng) {
    const numLat = Number(userLat);
    const numLng = Number(userLng);
    const destLat = Number(targetLat);
    const destLng = Number(targetLng);
    if (!Number.isFinite(numLat) || !Number.isFinite(numLng) || (numLat === 0 && numLng === 0)) return null;
    if (!Number.isFinite(destLat) || !Number.isFinite(destLng) || (destLat === 0 && destLng === 0)) return null;
    const R = 6371; // Earth's mean radius in km
    const dLat = (numLat - destLat) * (Math.PI / 180);
    const dLng = (numLng - destLng) * (Math.PI / 180);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(destLat * (Math.PI / 180)) *
      Math.cos(numLat * (Math.PI / 180)) *
      Math.sin(dLng / 2) * Math.sin(dLng / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c * 1000) / 1000;
  }

  _resolveOrderPickupAnchor(order) {
    const fallback = {
      lat: RESTAURANT_COORDINATES.lat,
      lng: RESTAURANT_COORDINATES.lng,
      name: 'Savera Paradise',
      isOutsideCorner: false
    };
    if (!order) return fallback;
    const pickupType = String(order.pickupLocationType || order.pickup_location_type || 'savera_main');
    const accounting = order.addressDetails?.cornerAccounting || order.address_details?.cornerAccounting;
    let cornerId = String(order.pickupCornerId || order.pickup_corner_id || '').trim();
    if (!cornerId && (pickupType === 'outside_corner' || pickupType === 'multi_corner') && accounting && typeof accounting === 'object') {
      cornerId = Object.keys(accounting).find(k => k && k !== 'main') || '';
    }
    if ((pickupType === 'outside_corner' || pickupType === 'multi_corner') && cornerId && typeof this.getCornerById === 'function') {
      const corner = this.getCornerById(cornerId);
      const cLat = Number(corner?.lat);
      const cLng = Number(corner?.lng);
      if (corner && Number.isFinite(cLat) && Number.isFinite(cLng) && !(cLat === 0 && cLng === 0)) {
        return {
          lat: cLat,
          lng: cLng,
          name: corner.name || cornerId,
          isOutsideCorner: true
        };
      }
    }
    return fallback;
  }

  // Synchronous road network distance in KM using actual OSRM cached street routing or calibrated factor (1.55x)
  calculateRoadDistanceSync(userLat, userLng) {
    const numLat = Number(userLat);
    const numLng = Number(userLng);
    if (!Number.isFinite(numLat) || !Number.isFinite(numLng) || (numLat === 0 && numLng === 0)) return null;

    const cached = getCachedRoadRoute(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, numLat, numLng);
    if (cached && typeof cached.distanceMeters === 'number') {
      return cached.distanceMeters > 0 ? Math.round((cached.distanceMeters / 1000) * 100) / 100 : 0;
    }

    const straight = this.calculateStraightDistance(userLat, userLng);
    if (straight === null) return null;
    if (straight < 0.02) return 0;
    // Calibrated urban street routing fallback when live OSRM route is not yet cached
    return Math.round(straight * 1.55 * 100) / 100;
  }

  // Main distance calculation: returns actual road network distance (matching Google Maps driving routes)
  calculateDistanceToRestaurant(userLat, userLng) {
    return this.calculateRoadDistanceSync(userLat, userLng);
  }

  // Asynchronous real-time road routing via OSRM (matching Google Maps driving distance & ETA)
  async calculateRoadRoute(userLat, userLng, options = {}) {
    return fetchLiveRoadRoute(
      RESTAURANT_COORDINATES.lat,
      RESTAURANT_COORDINATES.lng,
      userLat,
      userLng,
      options
    );
  }

  async resolveRoadRouteForPair(originLat, originLng, destLat, destLng, options = {}) {
    return fetchLiveRoadRoute(originLat, originLng, destLat, destLng, options);
  }

  async resolveDeliveryAvailabilityAsync(userLat, userLng, items = null, options = {}) {
    const numLat = Number(userLat);
    const numLng = Number(userLng);
    if (!Number.isFinite(numLat) || !Number.isFinite(numLng) || (numLat === 0 && numLng === 0)) {
      return this.checkDeliveryAvailability(userLat, userLng, items);
    }

    const settings = this.getSettings();
    const cornersMap = typeof this.getCornersMap === 'function' ? this.getCornersMap() : new Map();
    const dishes = typeof this.getDishes === 'function' ? this.getDishes() : [];
    const enrichedItems = Array.isArray(items) && items.length > 0
      ? items.map(it => {
          if (!it || typeof it !== 'object') return it;
          const dish = dishes.find(d => d && (d.id === it.id || d.name === it.name));
          const rawCid = it.cornerId ?? it.corner_id ?? dish?.cornerId ?? dish?.corner_id ?? null;
          const cleanCid = rawCid && String(rawCid).trim() ? String(rawCid).trim().toLowerCase() : null;
          const corner = cleanCid ? cornersMap.get(cleanCid) : null;
          const cType = it.cornerType ?? it.corner_type ?? (corner ? corner.cornerType : (cleanCid ? 'outside' : null));
          return {
            ...it,
            ...(cleanCid ? { cornerId: cleanCid } : {}),
            ...(cType ? { cornerType: cType } : {})
          };
        })
      : [];

    await resolveOrderDistanceAndRulesAsync({
      items: enrichedItems,
      cornersMap,
      storeSettings: settings,
      customerCoords: { lat: numLat, lng: numLng },
      anchorCoords: RESTAURANT_COORDINATES,
      forceNetwork: options.forceNetwork,
      timeoutMs: options.timeoutMs
    });

    return this.checkDeliveryAvailability(numLat, numLng, items);
  }

  // Check if a customer location is within current admin-adjusted KM radius (fails closed on unpinned/invalid coordinates)
  checkDeliveryAvailability(userLat, userLng, items = null) {
    const settings = this.getSettings();
    const radius = Number(settings.deliveryRadiusKm || 7);
    const numLat = Number(userLat);
    const numLng = Number(userLng);
    if (!Number.isFinite(numLat) || !Number.isFinite(numLng) || (numLat === 0 && numLng === 0)) {
      return {
        deliverable: false,
        distanceKm: null,
        maxRadiusKm: radius,
        reason: 'unpinned'
      };
    }
    const straight = this.calculateStraightDistance(numLat, numLng);
    if (straight === null) {
      return {
        deliverable: false,
        distanceKm: null,
        maxRadiusKm: radius,
        reason: 'unpinned'
      };
    }
    const cornersMap = typeof this.getCornersMap === 'function' ? this.getCornersMap() : new Map();
    const dishes = typeof this.getDishes === 'function' ? this.getDishes() : [];
    const enrichedItems = Array.isArray(items) && items.length > 0
      ? items.map(it => {
          if (!it || typeof it !== 'object') return it;
          const dish = dishes.find(d => d && (d.id === it.id || d.name === it.name));
          const rawCid = it.cornerId ?? it.corner_id ?? dish?.cornerId ?? dish?.corner_id ?? null;
          const cleanCid = rawCid && String(rawCid).trim() ? String(rawCid).trim().toLowerCase() : null;
          const corner = cleanCid ? cornersMap.get(cleanCid) : null;
          const cType = it.cornerType ?? it.corner_type ?? (corner ? corner.cornerType : (cleanCid ? 'outside' : null));
          return {
            ...it,
            ...(cleanCid ? { cornerId: cleanCid } : {}),
            ...(cType ? { cornerType: cType } : {})
          };
        })
      : [];

    const distEval = resolveOrderDistanceAndRules({
      items: enrichedItems,
      cornersMap,
      storeSettings: settings,
      customerCoords: { lat: numLat, lng: numLng },
      anchorCoords: RESTAURANT_COORDINATES
    });
    const extendedDistanceFee = computeExtendedDistanceSurcharge(
      distEval.distanceKm,
      distEval.baseRadiusKm,
      distEval.extraPerKmFee
    );
    return {
      deliverable: distEval.deliverable,
      distanceKm: distEval.distanceKm,
      maxRadiusKm: distEval.maxRadiusKm,
      baseRadiusKm: distEval.baseRadiusKm,
      extraPerKmFee: distEval.extraPerKmFee,
      extendedDistanceFee,
      codDistanceLimitEnabled: distEval.codDistanceLimitEnabled,
      codMaxDistanceKm: distEval.codMaxDistanceKm,
      codDisabledByDistance: distEval.codDisabledByDistance,
      distanceOriginType: distEval.distanceOriginType,
      distanceOriginName: distEval.distanceOriginName,
      failingCornerName: distEval.failingCornerName,
      orderScope: distEval.orderScope,
      reason: distEval.deliverable ? 'in_zone' : 'out_of_zone'
    };
  }

  setUnlockedDeals(dealsData) {
    const current = this.getSettings();
    const rawMin = Number(dealsData.unlockedDealsMinOrder);
    const rawPct = Number(dealsData.unlockedDealsDiscountPct);
    const minOrder = Number.isFinite(rawMin) && rawMin >= 10 ? Math.round(rawMin) : 299;
    const discountPct = Number.isFinite(rawPct) && rawPct >= 1 ? Math.min(50, Math.round(rawPct)) : 15;
    const title = (dealsData.unlockedDealsTitle || 'Wholesale Club Deals').trim();
    const subtext = (dealsData.unlockedDealsSubtext || `Shop for ₹${minOrder} to unlock special menu prices!`).trim();
    const patchFields = {
      unlockedDealsEnabled: Boolean(dealsData.unlockedDealsEnabled),
      unlockedDealsMinOrder: minOrder,
      unlockedDealsDiscountPct: discountPct,
      unlockedDealsTitle: title,
      unlockedDealsSubtext: subtext,
      unlockedDealsThresholds: [
        {
          minSpend: minOrder,
          discountPercent: discountPct,
          label: title
        }
      ]
    };
    const updated = { ...current, ...patchFields };
    const syncPromise = this.patchSettings(patchFields);
    return this._wrapWithSettingsPromise(updated, syncPromise);
  }

  isDirectDispatchOnPrep() {
    if (this._directDispatchOnPrep !== undefined) {
      return this._directDispatchOnPrep;
    }
    const s = this.getSettings();
    return Boolean(s && s.directDispatchOnPrep === true);
  }

  setDirectDispatchOnPrep(enabled) {
    this._directDispatchOnPrep = Boolean(enabled);
    const current = this.getSettings();
    const patchFields = { directDispatchOnPrep: Boolean(enabled) };
    const updated = { ...current, ...patchFields };
    try {
      const syncPromise = this.patchSettings(patchFields);
      return this._wrapWithSettingsPromise ? this._wrapWithSettingsPromise(updated, syncPromise) : updated;
    } catch {
      return updated;
    }
  }

  isCodEnabled(settingsOverride = null) {
    const s = settingsOverride || this.getSettings();
    return Boolean(s?.codEnabled !== false);
  }

  setCodEnabled(enabled) {
    const current = this.getSettings();
    const patchFields = { codEnabled: Boolean(enabled) };
    const updated = { ...current, ...patchFields };
    try {
      const syncPromise = this.patchSettings(patchFields);
      return this._wrapWithSettingsPromise ? this._wrapWithSettingsPromise(updated, syncPromise) : updated;
    } catch {
      return updated;
    }
  }

  refreshDishesEffectiveStock(settingsOverride = null, refTime = Date.now()) {
    const activeSettings = settingsOverride || this.getSettings();
    const todayKey = getOperationalDayKey(refTime);
    const settingsSig = `${Boolean(activeSettings?.returnStockEveryDay)}|${activeSettings?.returnStockEnabledDate || ''}|${todayKey}`;

    let list = Array.isArray(this.dishesCache) && this.dishesCache.length > 0 ? this.dishesCache : null;
    if (!list) {
      try {
        const raw = localStorage.getItem(STORAGE_KEYS.DISHES);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.length > 0) list = parsed;
        }
      } catch {}
    }
    if (!list) return false;

    let didChange = false;
    const nextList = list.map(d => {
      const rawInStock = d.rawInStock !== undefined ? d.rawInStock !== false : (d.in_stock !== false && d.inStock !== false);
      const stockOutDate = normalizeOperationalDayKey(d.stockOutDate ?? d.stock_out_date) || null;
      const stockOutMode = d.stockOutMode ?? d.stock_out_mode ?? null;
      const effectiveInStock = resolveEffectiveDishInStock({ inStock: rawInStock, stockOutDate, stockOutMode }, activeSettings, refTime);
      if (Boolean(d.inStock !== false) !== effectiveInStock) {
        didChange = true;
      }
      return {
        ...d,
        rawInStock,
        stockOutDate,
        stockOutMode,
        inStock: effectiveInStock
      };
    });

    this.dishesCache = nextList;
    this._lastDishesEffectiveSig = settingsSig;
    if (didChange) {
      this.saveDishes(nextList);
    }
    return didChange;
  }

  async reconcileDailyStockIfNeeded(refTime = Date.now(), settingsOverride = null) {
    const settings = settingsOverride || this.getSettings();
    if (!settings || settings.returnStockEveryDay !== true) {
      return { restockedIds: [] };
    }
    const list = this.getDishes();
    if (!Array.isArray(list) || list.length === 0) {
      return { restockedIds: [] };
    }

    const restoreAllOutPortions = (dish) => {
      const normP = normalizePortionVariants(dish?.portionVariants ?? dish?.portion_variants);
      if (normP && !normP.portions.some(p => p.inStock !== false)) {
        return {
          ...normP,
          portions: normP.portions.map(p => ({ ...p, inStock: true }))
        };
      }
      return normP;
    };

    const expiredIds = [];
    const settledList = list.map(d => {
      const rawOut = d.rawInStock === false || d.in_stock === false;
      const stockOutDate = normalizeOperationalDayKey(d.stockOutDate ?? d.stock_out_date);
      const stockOutMode = d.stockOutMode ?? d.stock_out_mode ?? null;
      if (rawOut && resolveEffectiveDishInStock({ inStock: false, stockOutDate, stockOutMode }, settings, refTime)) {
        expiredIds.push(d.id);
        const nextPortions = restoreAllOutPortions(d);
        return {
          ...d,
          rawInStock: true,
          stockOutDate: null,
          stockOutMode: null,
          inStock: true,
          ...(nextPortions ? { portionVariants: nextPortions } : {})
        };
      }
      return d;
    });

    if (expiredIds.length === 0) {
      return { restockedIds: [] };
    }

    const todayKey = getOperationalDayKey(refTime);
    const batchKey = `${todayKey}|${expiredIds.join(',')}`;
    if (this.isStaffAuthorized() && typeof window !== 'undefined') {
      if (this._inFlightDailyReconcile && this._inFlightDailyReconcile.batchKey === batchKey) {
        return this._inFlightDailyReconcile.promise;
      }
      if (this._reconciledDailyBatchKey !== batchKey) {
        const promise = (async () => {
          try {
            await this._adminStoreAction('restock_daily', { ids: expiredIds });
            this._reconciledDailyBatchKey = batchKey;
            const expiredIdSet = new Set(expiredIds);
            const latestList = this.getDishes();
            const nextList = Array.isArray(latestList)
              ? latestList.map(d => {
                  if (!d || !expiredIdSet.has(d.id)) return d;
                  const nextPortions = restoreAllOutPortions(d);
                  return {
                    ...d,
                    rawInStock: true,
                    stockOutDate: null,
                    stockOutMode: null,
                    inStock: true,
                    ...(nextPortions ? { portionVariants: nextPortions } : {})
                  };
                })
              : settledList;
            this.saveDishes(nextList);
            return { restockedIds: expiredIds };
          } catch (err) {
            this._reconciledDailyBatchKey = null;
            console.warn('[DataService] reconcileDailyStockIfNeeded server error:', err?.message || err);
            return { restockedIds: [], error: err?.message || 'Daily restock failed' };
          } finally {
            if (this._inFlightDailyReconcile && this._inFlightDailyReconcile.promise === promise) {
              this._inFlightDailyReconcile = null;
            }
          }
        })();
        this._inFlightDailyReconcile = { batchKey, promise };
        return promise;
      }
    }

    this.saveDishes(settledList);
    return { restockedIds: expiredIds };
  }

  isReturnStockEveryDay() {
    const s = this.getSettings();
    return Boolean(s && s.returnStockEveryDay === true);
  }

  setReturnStockEveryDay(enabled, refTime = Date.now()) {
    const nextEnabled = Boolean(enabled);
    const todayKey = getOperationalDayKey(refTime);
    const current = this.getSettings();
    const shouldSettleExpired = !nextEnabled && current?.returnStockEveryDay === true;

    const patchFields = {
      returnStockEveryDay: nextEnabled,
      returnStockEnabledDate: nextEnabled ? todayKey : (current?.returnStockEnabledDate || null)
    };
    const updated = { ...current, ...patchFields };
    try {
      const isAuthorizedBrowser = typeof window !== 'undefined' && this.isStaffAuthorized();
      if (shouldSettleExpired && !isAuthorizedBrowser) {
        // Offline / unit-test context: settle in-memory immediately before disabling
        this.reconcileDailyStockIfNeeded(refTime, current).catch(() => {});
      }
      let syncPromise = this.saveSettings(patchFields);
      if (shouldSettleExpired && isAuthorizedBrowser) {
        syncPromise = Promise.resolve(syncPromise).then(async (res) => {
          if (res && res._syncedToCloud !== false) {
            await this.reconcileDailyStockIfNeeded(refTime, current).catch(() => {});
          }
          return res;
        });
      }
      return this._wrapWithSettingsPromise ? this._wrapWithSettingsPromise(updated, syncPromise) : updated;
    } catch {
      return updated;
    }
  }

  setOffer(offerData) {
    const current = this.getSettings();
    const discountType = offerData.offerDiscountType === 'flat' ? 'flat' : 'percent';
    const patchFields = {
      offerActive: Boolean(offerData.offerActive !== false),
      offerCode: (offerData.offerCode || 'SAVERA20').trim().toUpperCase(),
      offerDiscountType: discountType,
      offerDiscountPercent: Math.max(1, Math.min(100, Number(offerData.offerDiscountPercent || 20))),
      offerDiscountAmount: Math.max(1, Number(offerData.offerDiscountAmount || 100)),
      offerMinOrder: Math.max(0, Number(offerData.offerMinOrder || 0)),
      offerTitle: offerData.offerTitle || 'Craving Savera Paradise? Get Special Discount Today!',
      offerSubtext: offerData.offerSubtext || 'Use coupon code at checkout for special discount.',
      offerFreeDelivery: Boolean(offerData.offerFreeDelivery !== false),
      ...(offerData.freeDeliveryEnabled !== undefined && { freeDeliveryEnabled: Boolean(offerData.freeDeliveryEnabled) }),
      ...(offerData.freeDeliveryThreshold !== undefined && { freeDeliveryThreshold: Math.max(0, Number(offerData.freeDeliveryThreshold)) })
    };
    const updated = { ...current, ...patchFields };
    const syncPromise = this.patchSettings(patchFields);
    return this._wrapWithSettingsPromise(updated, syncPromise);
  }

  setDeliverySettings(delivData) {
    const current = this.getSettings();
    const patchFields = {
      freeDeliveryEnabled: Boolean(delivData.freeDeliveryEnabled !== false),
      freeDeliveryThreshold: Math.max(0, Number(delivData.freeDeliveryThreshold !== undefined ? delivData.freeDeliveryThreshold : (current.freeDeliveryThreshold ?? 250))),
      deliveryFeeStandard: Math.max(0, Number(delivData.deliveryFeeStandard !== undefined ? delivData.deliveryFeeStandard : (current.deliveryFeeStandard ?? 40))),
      ...(delivData.minOrderValue !== undefined && {
        minOrderValue: Math.max(0, Math.round(Number(delivData.minOrderValue))),
        minOrder: Math.max(0, Math.round(Number(delivData.minOrderValue)))
      }),
      ...(delivData.deliveryRadiusKm !== undefined && {
        deliveryRadiusKm: Math.max(1, Math.min(100, Number(delivData.deliveryRadiusKm)))
      }),
      ...(delivData.deliveryBaseRadiusKm !== undefined && {
        deliveryBaseRadiusKm: Math.max(1, Math.min(
          delivData.deliveryRadiusKm !== undefined ? Number(delivData.deliveryRadiusKm) : (current.deliveryRadiusKm || 7),
          Number(delivData.deliveryBaseRadiusKm) || 1
        ))
      }),
      ...(delivData.deliveryExtraPerKmFee !== undefined && {
        deliveryExtraPerKmFee: Math.max(0, Math.min(500, Math.round((Number(delivData.deliveryExtraPerKmFee) || 0) * 100) / 100))
      }),
      ...(delivData.codDistanceLimitEnabled !== undefined && {
        codDistanceLimitEnabled: Boolean(delivData.codDistanceLimitEnabled)
      }),
      ...(delivData.codMaxDistanceKm !== undefined && {
        codMaxDistanceKm: Math.max(1, Math.min(100, Number(delivData.codMaxDistanceKm) || 3))
      }),
      ...(delivData.maxActiveOrdersPerCustomer !== undefined && {
        maxActiveOrdersPerCustomer: Math.max(1, Math.min(10, Number(delivData.maxActiveOrdersPerCustomer)))
      })
    };
    const updated = { ...current, ...patchFields };
    const syncPromise = this.patchSettings(patchFields);
    return this._wrapWithSettingsPromise(updated, syncPromise);
  }

  // --- USER ADDRESSES & LOCATION ENGINE ---
  getSavedAddresses(userId = null, userEmail = null) {
    if (userId || userEmail) {
      return this.getUserAddresses(userId, userEmail);
    }
    return this.getAllAddressesRaw();
  }

  getAllAddressesRaw() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.ADDRESSES);
      if (!raw) return [];
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  getUserAddresses(userId = null, userEmail = null) {
    try {
      const list = this.getAllAddressesRaw();
      if (!Array.isArray(list) || list.length === 0) return [];

      const cleanEmail = (userEmail || '').trim().toLowerCase();
      const safeUserId = (userId || '').trim();

      // If user info is available (logged in / identified customer):
      if (safeUserId || cleanEmail) {
        let userAddrs = list.filter(a => {
          if (safeUserId && a.userId && a.userId === safeUserId) return true;
          if (cleanEmail && a.userEmail && a.userEmail.toLowerCase() === cleanEmail) return true;
          return false;
        });

        // AUTO-ADOPT: Automatically claim any unassigned / guest addresses saved on this device
        let hasAdoptions = false;
        list.forEach(a => {
          if (!a.userId && !a.userEmail) {
            a.userId = safeUserId || a.userId;
            a.userEmail = cleanEmail || a.userEmail;
            hasAdoptions = true;
            if (!userAddrs.some(m => m.id === a.id)) {
              userAddrs.push(a);
            }
          }
        });

        if (hasAdoptions) {
          try {
            localStorage.setItem(STORAGE_KEYS.ADDRESSES, JSON.stringify(list));
            userAddrs.forEach(addr => this.syncSingleAddressToSupabase(addr));
          } catch (e) {}
        }

        // If authenticated user has 0 matching addresses, only return unassigned guest addresses (never another user's addresses)
        if (userAddrs.length === 0) {
          const guestAddrs = list.filter(a => !a.userId && !a.userEmail);
          return guestAddrs;
        }

        return userAddrs;
      }

      // Guest mode (unauthenticated or initial page load before auth finishes)
      const guestAddrs = list.filter(a => !a.userId && !a.userEmail);
      return guestAddrs;
    } catch {
      return [];
    }
  }

  async syncSingleAddressToSupabase(addr) {
    if (!addr || !addr.id || !supabase) return;
    try {
      const session = await this._getAuthenticatedSupabaseSession();
      if (!session?.user?.id) return;
      const authUserId = String(session.user.id);
      const authEmail = session.user.email ? String(session.user.email).toLowerCase() : null;
      const payload = {
        id: String(addr.id),
        user_id: authUserId,
        user_email: addr.userEmail ? String(addr.userEmail).toLowerCase() : authEmail,
        name: addr.name || 'Customer',
        phone: addr.phone || '',
        tag: addr.tag || 'Home',
        flat_no: (addr.flatNo || addr.street || addr.details || 'Pinned Doorstep').slice(0, 100),
        area: (addr.area || addr.details || 'Ramanagara'),
        city: addr.city || 'Ramanagara',
        pincode: addr.pincode || '',
        lat: (addr.lat !== null && addr.lat !== undefined && !isNaN(Number(addr.lat)) && Number(addr.lat) !== 0) ? Number(addr.lat) : null,
        lng: (addr.lng !== null && addr.lng !== undefined && !isNaN(Number(addr.lng)) && Number(addr.lng) !== 0) ? Number(addr.lng) : null,
        distance_km: (addr.distanceKm !== null && addr.distanceKm !== undefined && !isNaN(Number(addr.distanceKm))) ? Number(addr.distanceKm) : null,
        is_default: Boolean(addr.isDefault)
      };

      const { error } = await supabase
        .from('user_addresses')
        .upsert([payload], { onConflict: 'id' });

      if (error && !error.message?.includes('schema cache') && !error.message?.includes('does not exist')) {
        console.warn('[DataService] Supabase user_addresses upsert error:', error.message);
      }
    } catch (err) {
      console.warn('[DataService] syncSingleAddressToSupabase exception:', err);
    }
  }

  saveUserAddress(addressData) {
    const list = this.getAllAddressesRaw();
    const id = addressData.id || `addr_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const hasLat = addressData.lat !== undefined && addressData.lat !== null && !isNaN(Number(addressData.lat));
    const hasLng = addressData.lng !== undefined && addressData.lng !== null && !isNaN(Number(addressData.lng));
    const numLat = hasLat ? Number(addressData.lat) : null;
    const numLng = hasLng ? Number(addressData.lng) : null;
    const isUnpinned = numLat === null || numLng === null || (numLat === 0 && numLng === 0);
    const lat = isUnpinned ? null : numLat;
    const lng = isUnpinned ? null : numLng;
    const explicitDist = (addressData.distanceKm !== undefined && addressData.distanceKm !== null && addressData.distanceKm !== '')
      ? Number(addressData.distanceKm)
      : null;
    const distanceKm = (explicitDist !== null && !isNaN(explicitDist) && explicitDist > 0)
      ? explicitDist
      : (!isUnpinned ? (this.calculateDistanceToRestaurant(lat, lng) ?? null) : null);

    const userAddresses = this.getUserAddresses(addressData.userId, addressData.userEmail);
    const isFirst = userAddresses.length === 0;
    const isDefault = addressData.isDefault || isFirst;

    const newAddress = {
      id,
      userId: addressData.userId || null,
      userEmail: (addressData.userEmail || '').trim().toLowerCase() || null,
      name: (addressData.name || '').trim(),
      phone: (addressData.phone || '').trim(),
      tag: addressData.tag || 'Home',
      flatNo: (addressData.flatNo || addressData.street || '').trim(),
      street: (addressData.street || addressData.flatNo || '').trim(),
      instructions: (addressData.instructions || '').trim(),
      area: (addressData.area || '').trim(),
      city: (addressData.city || '').trim(),
      pincode: (addressData.pincode || '').trim(),
      details: (addressData.details || addressData.fullText || `${addressData.flatNo || addressData.street || ''}, ${addressData.area || ''}`).trim(),
      fullText: (addressData.fullText || addressData.details || `${addressData.flatNo || addressData.street || ''}, ${addressData.area || ''}`).trim(),
      lat,
      lng,
      distanceKm: distanceKm !== null && !isNaN(distanceKm) ? Number(distanceKm) : null,
      isDefault: Boolean(isDefault),
      updatedAt: Date.now()
    };

    // If marked default, unset defaults for this user
    let updatedList = list.map(a => {
      const isThisUser = (newAddress.userId && a.userId === newAddress.userId) ||
                         (newAddress.userEmail && a.userEmail && a.userEmail.toLowerCase() === newAddress.userEmail);
      if (isDefault && isThisUser) {
        return { ...a, isDefault: false };
      }
      return a;
    });

    const existingIdx = updatedList.findIndex(a => a.id === id);
    if (existingIdx >= 0) {
      updatedList[existingIdx] = newAddress;
    } else {
      updatedList.push(newAddress);
    }

    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEYS.ADDRESSES, JSON.stringify(updatedList));
      }
    } catch (e) {
      console.warn('Could not save address to localStorage:', e);
    }

    // Two-way sync to Supabase
    this.syncSingleAddressToSupabase(newAddress);

    // Notify listeners across all tabs
    this.notifyChange('addresses', { action: 'saved', address: newAddress });

    return newAddress;
  }

  updateAddressRoadDistance(addressId, distanceKm) {
    if (!addressId) return false;
    const cleanKm = Number(distanceKm);
    if (!Number.isFinite(cleanKm) || cleanKm < 0) return false;
    const roundedKm = Math.round(cleanKm * 100) / 100;
    const list = this.getAllAddressesRaw();
    const idx = list.findIndex(a => a && a.id === addressId);
    if (idx < 0) return false;

    const existing = list[idx];
    const prevKm = Number(existing.distanceKm);
    if (Number.isFinite(prevKm) && Math.abs(prevKm - roundedKm) < 0.05) {
      return false;
    }

    const updatedAddr = { ...existing, distanceKm: roundedKm };
    list[idx] = updatedAddr;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEYS.ADDRESSES, JSON.stringify(list));
      }
    } catch {}
    this.syncSingleAddressToSupabase(updatedAddr);
    return true;
  }

  deleteUserAddress(addressId, userId = null, userEmail = null) {
    let list = this.getAllAddressesRaw();
    const cleanEmail = (userEmail || '').trim().toLowerCase();

    const target = list.find(a => a.id === addressId);
    const wasDefault = target?.isDefault;

    list = list.filter(a => a.id !== addressId);

    // If deleted address was default, set next address of THIS user as default
    if (wasDefault) {
      const remainingUserAddrs = list.filter(a => {
        if (userId && a.userId === userId) return true;
        if (cleanEmail && a.userEmail && a.userEmail.toLowerCase() === cleanEmail) return true;
        return false;
      });
      if (remainingUserAddrs.length > 0) {
        const nextId = remainingUserAddrs[0].id;
        list = list.map(a => a.id === nextId ? { ...a, isDefault: true } : a);
      }
    }

    try {
      localStorage.setItem(STORAGE_KEYS.ADDRESSES, JSON.stringify(list));
    } catch (e) {
      console.warn('Could not update addresses in localStorage:', e);
    }

    // Also remove from Supabase (authenticated session only — never anon)
    try {
      this._getAuthenticatedSupabaseSession().then((session) => {
        if (!session?.user?.id || !supabase) return;
        supabase.from('user_addresses').delete().eq('id', addressId).eq('user_id', String(session.user.id)).then(({ error }) => {
          if (error && !error.message?.includes('schema cache') && !error.message?.includes('does not exist')) {
            console.warn('Supabase address delete:', error.message);
          }
        });
      }).catch(() => {});
    } catch {}

    this.notifyChange('addresses', { action: 'deleted', addressId });

    return this.getUserAddresses(userId, userEmail);
  }

  setDefaultAddress(addressId, userId = null, userEmail = null) {
    const list = this.getAllAddressesRaw();
    const cleanEmail = (userEmail || '').trim().toLowerCase();

    const updatedList = list.map(a => {
      const isThisUser = (userId && a.userId === userId) ||
                         (cleanEmail && a.userEmail && a.userEmail.toLowerCase() === cleanEmail);
      if (isThisUser) {
        return { ...a, isDefault: a.id === addressId };
      }
      return a;
    });

    try {
      localStorage.setItem(STORAGE_KEYS.ADDRESSES, JSON.stringify(updatedList));
    } catch (e) {
      console.warn('Could not update default address in localStorage:', e);
    }

    // Sync default state to Supabase (authenticated session only — never anon)
    try {
      this._getAuthenticatedSupabaseSession().then((session) => {
        if (!session?.user?.id || !supabase) return;
        const safeUserId = String(session.user.id).replace(/[^a-zA-Z0-9_\-]/g, '');
        const sessionEmail = session.user.email ? String(session.user.email).trim().toLowerCase() : cleanEmail;
        const safeEmail = sessionEmail ? String(sessionEmail).replace(/[^\w@.-]/g, '') : '';
        const filters = [];
        if (safeUserId) filters.push(`user_id.eq.${safeUserId}`);
        if (safeEmail) filters.push(`user_email.eq.${safeEmail}`);

        const applyDefaultRow = () => {
          supabase
            .from('user_addresses')
            .update({ is_default: true })
            .eq('id', addressId)
            .eq('user_id', String(session.user.id))
            .then(({ error }) => {
              if (error && !error.message?.includes('schema cache') && !error.message?.includes('does not exist')) {
                console.warn('Supabase address set default:', error.message);
              }
            }, () => {});
        };

        if (filters.length > 0) {
          supabase
            .from('user_addresses')
            .update({ is_default: false })
            .or(filters.join(','))
            .then(({ error }) => {
              if (error && !error.message?.includes('schema cache') && !error.message?.includes('does not exist')) {
                console.warn('Supabase address clear default:', error.message);
              }
              applyDefaultRow();
            }, () => applyDefaultRow());
        } else {
          applyDefaultRow();
        }
      }).catch(() => {});
    } catch {}

    this.notifyChange('addresses', { action: 'set_default', addressId });

    return this.getUserAddresses(userId, userEmail);
  }

  // Fetch addresses from Supabase for this logged-in account and merge with local
  async syncUserAddressesFromSupabase(userId, userEmail) {
    const cleanEmail = (userEmail || '').trim().toLowerCase();
    const safeUserId = (userId || '').trim();

    // PRIVACY GUARD: Never query cloud addresses without an authentic customer identifier
    if (!safeUserId && !cleanEmail) {
      return this.getAllAddressesRaw();
    }

    if (this._lastUserAddressesSyncTime && Date.now() - this._lastUserAddressesSyncTime < 15000) {
      return this.getUserAddresses(safeUserId, cleanEmail);
    }
    if (this._isSyncingUserAddresses) {
      return this._isSyncingUserAddresses;
    }

    this._isSyncingUserAddresses = (async () => {
      try {
        const session = await this._getAuthenticatedSupabaseSession();
        if (!supabase || !session?.user?.id) {
          return this.getUserAddresses(safeUserId, cleanEmail);
        }
        const authUserId = String(session.user.id).trim();
        let query = supabase
          .from('user_addresses')
          .select('id,user_id,user_email,name,phone,tag,flat_no,area,city,pincode,lat,lng,distance_km,is_default,created_at');
        if (authUserId && cleanEmail) {
          query = query.or(`user_id.eq.${authUserId},user_email.eq.${cleanEmail}`);
        } else if (authUserId) {
          query = query.eq('user_id', authUserId);
        } else if (cleanEmail) {
          query = query.eq('user_email', cleanEmail);
        }

        const { data, error } = await query;
        let localList = this.getAllAddressesRaw();

        if (!error && Array.isArray(data) && data.length > 0) {
          data.forEach(row => {
            const rawFlat = (row.flat_no || 'Pinned Doorstep').trim();
            const rawArea = (row.area || 'Ramanagara').trim();
            const rawCity = (row.city || 'Ramanagara').trim();
            const rawPin = (row.pincode || '').trim();

            // Deduplicate overlapping segments (including legacy rows where flat_no === area)
            const cleanArea = (rawArea.toLowerCase() === rawFlat.toLowerCase()) ? 'Ramanagara' : rawArea;
            const fullParts = [];
            [rawFlat, cleanArea, rawCity, rawPin].forEach(part => {
              if (part && !fullParts.some(existing => existing.toLowerCase().includes(part.toLowerCase()))) {
                fullParts.push(part);
              }
            });
            const reconstructedFull = fullParts.join(', ') || 'Doorstep Delivery';

            const cloudAddr = {
              id: row.id,
              userId: row.user_id || safeUserId || null,
              userEmail: (row.user_email || cleanEmail || '').toLowerCase(),
              name: row.name,
              phone: row.phone,
              tag: row.tag || 'Home',
              flatNo: rawFlat,
              street: rawFlat,
              area: cleanArea,
              city: rawCity,
              pincode: rawPin,
              details: reconstructedFull,
              fullText: reconstructedFull,
              lat: (row.lat !== null && row.lat !== undefined && !isNaN(Number(row.lat)) && Number(row.lat) !== 0) ? Number(row.lat) : null,
              lng: (row.lng !== null && row.lng !== undefined && !isNaN(Number(row.lng)) && Number(row.lng) !== 0) ? Number(row.lng) : null,
              distanceKm: (row.distance_km !== null && row.distance_km !== undefined && !isNaN(Number(row.distance_km))) ? Number(row.distance_km) : null,
              isDefault: Boolean(row.is_default),
              updatedAt: row.created_at ? new Date(row.created_at).getTime() : Date.now()
            };

            const idx = localList.findIndex(a => a.id === cloudAddr.id);
            if (idx >= 0) {
              localList[idx] = { ...localList[idx], ...cloudAddr };
            } else {
              localList.push(cloudAddr);
            }
          });

          try {
            localStorage.setItem(STORAGE_KEYS.ADDRESSES, JSON.stringify(localList));
          } catch (e) {}
        }

        this._lastUserAddressesSyncTime = Date.now();

        // TWO-WAY CLOUD BACKUP: Only upload local addresses that are NOT yet in Supabase
        const remoteIds = new Set((data || []).map(r => String(r.id)));
        const userAddrs = this.getUserAddresses(safeUserId, cleanEmail);
        userAddrs.forEach(addr => {
          if (!remoteIds.has(String(addr.id))) {
            this.syncSingleAddressToSupabase(addr);
          }
        });

        return userAddrs;
      } catch (e) {
        console.warn('[DataService] Could not sync user addresses from Supabase:', e);
        return this.getUserAddresses(userId, userEmail);
      } finally {
        this._isSyncingUserAddresses = null;
      }
    })();

    return this._isSyncingUserAddresses;
  }

  // ========================================================
  // MULTI-RIDER FLEET MANAGEMENT & 4-DIGIT BAG PICKUP CODE
  // ========================================================

  getRiders() {
    if (this.ridersCache && Array.isArray(this.ridersCache)) {
      return this.ridersCache;
    }
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('quickbite_riders') : null;
      let riders = [];
      if (!raw) {
        riders = DEFAULT_RIDERS.map(r => ({ ...r }));
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('quickbite_riders', JSON.stringify(riders));
        }
      } else {
        const parsed = JSON.parse(raw);
        riders = Array.isArray(parsed) && parsed.length > 0 ? parsed : DEFAULT_RIDERS.map(r => ({ ...r }));
      }


      // Sanitize riders (clean broken image URLs mistakenly saved as name/avatar)
      let needsResave = false;
      riders = riders.map(r => {
        let avatar = r.avatar || '🏍️';
        if (avatar.startsWith('http')) {
          avatar = (r.vehicle && r.vehicle.includes('Scooter')) ? '🛵' : '🏍️';
          needsResave = true;
        }
        const avatarImg = resolveRiderAvatarUrl(r.avatarImg);
        if (avatarImg !== r.avatarImg) {
          needsResave = true;
        }
        let name = String(r.name || `Rider ${r.pin}`).replace(/^https?:\/\/[^\s]+/, '').trim();
        if (!name) name = `Rider ${r.pin}`;
        if (name !== r.name) needsResave = true;
        return {
          ...r,
          name,
          avatar,
          avatarImg,
          phone: r.phone || '',
          vehicle: r.vehicle || '🏍️ Bike',
          pin: String(r.pin || '').trim()
        };
      });

      if (needsResave && typeof localStorage !== 'undefined') {
        localStorage.setItem('quickbite_riders', JSON.stringify(riders));
      }
      this.ridersCache = riders;
      return this.ridersCache;
    } catch {
      this.ridersCache = DEFAULT_RIDERS.map(r => ({ ...r }));
      return this.ridersCache;
    }
  }

  async syncRidersFromSupabase(force = false) {
    if (!force && this._lastRidersSyncTime && (Date.now() - this._lastRidersSyncTime < 60000) && this.getRiders().length > 0) {
      return this.getRiders();
    }
    try {
      const syncStartedAt = Date.now();
      this._lastRidersSyncTime = syncStartedAt;
      let rawRiders = null;
      const hasAdminOrOwnerToken = (typeof sessionStorage !== 'undefined' && (sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem('quickbite_owner_token'))) ||
        (typeof localStorage !== 'undefined' && (localStorage.getItem('quickbite_admin_token') || localStorage.getItem('quickbite_owner_token')));
      const hasRiderToken = (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('quickbite_rider_token')) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('quickbite_rider_token'));

      if (this.isStaffAuthorized() || hasAdminOrOwnerToken || hasRiderToken) {
        try {
          if (this.portalType === 'delivery' && !hasAdminOrOwnerToken) {
            const activeRider = this.getActiveRider();
            const res = await this._orderAction('sync_rider_profile', { riderPin: activeRider?.pin, force });
            if (res && res.success && Array.isArray(res.riders)) {
              rawRiders = res.riders;
            }
          } else {
            const res = await this._adminStoreAction('list_riders');
            if (res && res.success && Array.isArray(res.riders)) {
              rawRiders = res.riders;
            }
          }
        } catch (apiErr) {
          console.warn('[DataService] syncRidersFromSupabase API error:', apiErr?.message);
        }
      }

      if (Array.isArray(rawRiders) && rawRiders.length > 0) {
        const localList = this.getRiders();
        const localMapByPin = new Map(localList.filter(r => r && r.pin).map(r => [String(r.pin).trim(), r]));
        const localMapById = new Map(localList.filter(r => r && r.id).map(r => [String(r.id).trim(), r]));
        const hasMaskedPins = rawRiders.some(r => r && (r.pin_masked || r.pin === undefined || r.pin === null));
        const existingHasUnmaskedPins = localList.some(r => r && r.pin && !r.pin_masked);
        const handoverTransitions = [];
        const mapped = rawRiders.map(r => {
          const isMasked = Boolean(r.pin_masked || r.pin === undefined || r.pin === null);
          const pin = !isMasked ? String(r.pin).trim() : '';
          const riderId = String(r.id || (pin ? `rider-${pin}` : '')).trim();
          const existing = (pin ? localMapByPin.get(pin) : null) || (riderId ? localMapById.get(riderId) : null);
          const hasNewerLocalDuty = Boolean(
            this._lastLocalDutyMutation &&
            this._lastLocalDutyMutation.ts >= (syncStartedAt - 3000) &&
            ((pin && this._lastLocalDutyMutation.pin === pin) || (riderId && `rider-${this._lastLocalDutyMutation.pin}` === riderId))
          );
          const remoteBroadcast = riderId && this._lastRemoteDutyUpdates ? this._lastRemoteDutyUpdates.get(riderId) : null;
          const hasRecentRemoteBroadcast = Boolean(
            remoteBroadcast &&
            (Date.now() - remoteBroadcast.ts < 8000) &&
            remoteBroadcast.ts >= (syncStartedAt - 5000)
          );
          const hasNewerLocalAvatar = Boolean(
            this._lastLocalAvatarMutation &&
            this._lastLocalAvatarMutation.ts >= (syncStartedAt - 3000) &&
            ((pin && this._lastLocalAvatarMutation.pin === pin) || (riderId && `rider-${this._lastLocalAvatarMutation.pin}` === riderId))
          );
          const resolvedStatus = (hasNewerLocalDuty && r.status !== 'inactive')
            ? this._lastLocalDutyMutation.status
            : ((hasRecentRemoteBroadcast && r.status !== 'inactive')
              ? remoteBroadcast.status
              : (r.status || existing?.status || 'online'));
          const resolvedAvatarImg = (hasNewerLocalAvatar && this._lastLocalAvatarMutation.avatarImg)
            ? resolveRiderAvatarUrl(this._lastLocalAvatarMutation.avatarImg)
            : resolveRiderAvatarUrl(r.avatar_img || existing?.avatarImg);
          const nextHandoverStatus = r.cash_handover_status || r.cashHandoverStatus || existing?.cashHandoverStatus || null;
          const nextHandoverAmount = Number(r.cash_handover_amount ?? r.cashHandoverAmount ?? existing?.cashHandoverAmount ?? 0);
          const nextHandoverRequestedAt = r.cash_handover_requested_at || r.cashHandoverRequestedAt || existing?.cashHandoverRequestedAt || null;
          const mappedRider = {
            ...(existing || {}),
            pin: isMasked ? (this.portalType === 'admin' ? '' : (existing?.pin || '')) : pin,
            ...(isMasked ? { pin_masked: true } : { pin_masked: false }),
            id: riderId || `rider-${pin}`,
            name: r.name || existing?.name || `Rider ${pin || riderId}`,
            phone: r.phone || existing?.phone || '',
            vehicle: r.vehicle || existing?.vehicle || '🏍️ Bike',
            status: resolvedStatus,
            avatar: r.avatar || existing?.avatar || (r.vehicle?.includes('Scooter') ? '🛵' : (r.vehicle?.includes('EV') ? '⚡' : '🏍️')),
            avatarImg: resolvedAvatarImg,
            earnings: Number(r.earnings ?? existing?.earnings ?? 0),
            trips: Number(r.trips ?? existing?.trips ?? 0),
            upiVpa: r.upi_vpa || r.upiVpa || existing?.upiVpa || null,
            bankAccountNo: r.bank_account_no || r.bankAccountNo || existing?.bankAccountNo || null,
            bankIfsc: r.bank_ifsc || r.bankIfsc || existing?.bankIfsc || null,
            payoutMethodPref: r.payout_method_pref || r.payoutMethodPref || existing?.payoutMethodPref || 'cash',
            lastPayoutMethod: r.payout_method_pref || r.payoutMethodPref || existing?.lastPayoutMethod || existing?.payoutMethodPref || 'cash',
            lastPayoutRef: existing?.lastPayoutRef || null,
            cashSettledAt: r.cash_settled_at || existing?.cashSettledAt || null,
            cashTakenAt: r.cash_settled_at || existing?.cashTakenAt || existing?.cashSettledAt || null,
            payoutPaidAt: r.payout_paid_at || existing?.payoutPaidAt || null,
            payoutAmountPaid: Number(r.payout_amount_paid || existing?.payoutAmountPaid || 0),
            maxActiveOrders: Math.max(1, Math.min(5, Number(r.max_active_orders ?? r.maxActiveOrders ?? existing?.maxActiveOrders ?? 1))),
            cashHandoverStatus: nextHandoverStatus,
            cashHandoverAmount: nextHandoverAmount,
            cashHandoverRequestedAt: nextHandoverRequestedAt
          };
          if (
            existing &&
            nextHandoverStatus === 'pending_owner_approval' &&
            (existing.cashHandoverStatus !== 'pending_owner_approval' ||
              (nextHandoverRequestedAt && nextHandoverRequestedAt !== existing.cashHandoverRequestedAt))
          ) {
            handoverTransitions.push({
              riderPin: pin || riderId,
              riderName: mappedRider.name,
              amount: nextHandoverAmount,
              requestedAt: nextHandoverRequestedAt || Date.now(),
              source: 'server_sync'
            });
          }
          const hasNewerLocalPayout = Boolean(
            this._lastLocalPayoutMutation &&
            this._lastLocalPayoutMutation.ts >= (syncStartedAt - 3000) &&
            ((pin && this._lastLocalPayoutMutation.pin === pin) || (riderId && `rider-${this._lastLocalPayoutMutation.pin}` === riderId))
          );
          if (!hasNewerLocalPayout && ('payout_paid_at' in r) && (r.payout_paid_at === null || r.payout_paid_at === 0)) {
            mappedRider.payoutPaidAt = null;
            mappedRider.payoutAmountPaid = Number(r.payout_amount_paid ?? 0) || 0;
            mappedRider.lastPayoutRef = null;
            try {
              if (pin && typeof localStorage !== 'undefined') {
                localStorage.removeItem(`quickbite_rider_payout_paid_${pin}`);
              }
            } catch {}
          }
          return mappedRider;
        });
        if (this.portalType === 'delivery' && rawRiders.length === 1) {
          const updatedPin = String(rawRiders[0].pin || '').trim();
          const targetRider = mapped[0];
          const existIdx = localList.findIndex(r => (updatedPin && String(r.pin || '').trim() === updatedPin) || (targetRider.id && r.id === targetRider.id));
          if (existIdx >= 0) {
            localList[existIdx] = targetRider;
          } else {
            localList.push(targetRider);
          }
          this.ridersCache = localList;
          localStorage.setItem('quickbite_riders', JSON.stringify(localList));
        } else {
          this.ridersCache = mapped;
          if (!hasMaskedPins) {
            localStorage.setItem('quickbite_riders', JSON.stringify(mapped));
          }
        }
        this.notifyChange('riders', { action: 'sync_riders', source: 'server' });
        handoverTransitions.forEach(t => this.notifyChange('cash_handover_requested', t));
        return mapped;
      }
    } catch (err) {
      console.warn('[DataService] syncRidersFromSupabase error:', err);
    }
    return this.getRiders();
  }

  async saveOrUpdateRiderAsync(riderData, originalPin) {
    if (!riderData || !riderData.pin) throw new Error('Invalid rider data: PIN is required');
    const cleanPin = String(riderData.pin).trim();
    const cleanOrigPin = originalPin ? String(originalPin).trim() : null;

    const res = await this._adminStoreAction('save_rider', {
      rider: riderData,
      originalPin: cleanOrigPin
    });

    if (!res || !res.success) {
      throw new Error(res?.error || 'Failed to save delivery partner to database');
    }

    if (cleanOrigPin && cleanOrigPin !== cleanPin) {
      const riders = this.getRiders().filter(r => r.pin !== cleanOrigPin);
      this.saveRiders(riders);
    }
    const updated = res.rider || riderData;
    const saved = this.saveOrUpdateRider(updated);
    if (this.portalType === 'owner') {
      const activeTestPin = this.getOwnerTestingModePin();
      const updatedStatus = String(updated?.status || riderData?.status || '').toLowerCase();
      if (activeTestPin && ((cleanOrigPin && cleanOrigPin === activeTestPin && cleanPin !== activeTestPin) || (cleanPin === activeTestPin && updatedStatus === 'inactive'))) {
        if (updatedStatus === 'inactive') {
          this._ownerTestingModePin = null;
          try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem('quickbite_owner_testing_pin'); } catch {}
        } else if (cleanPin) {
          this._ownerTestingModePin = cleanPin;
          try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('quickbite_owner_testing_pin', cleanPin); } catch {}
        }
        if (typeof this.syncSettingsFromSupabase === 'function') {
          this.syncSettingsFromSupabase('fresh').catch(() => {});
        }
      }
    }
    return saved;
  }

  async deleteRiderAsync(pin) {
    if (!pin) throw new Error('PIN is required');
    const cleanPin = String(pin).trim();

    const res = await this._adminStoreAction('delete_rider', { pin: cleanPin });
    if (!res || !res.success) {
      throw new Error(res?.error || 'Failed to delete delivery partner from database');
    }
    const deletedRes = this.deleteRider(cleanPin);
    if (this.portalType === 'owner') {
      const activeTestPin = this.getOwnerTestingModePin();
      if (activeTestPin && cleanPin === activeTestPin) {
        this._ownerTestingModePin = null;
        try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem('quickbite_owner_testing_pin'); } catch {}
        if (typeof this.syncSettingsFromSupabase === 'function') {
          this.syncSettingsFromSupabase('fresh').catch(() => {});
        }
      }
    }
    return deletedRes;
  }

  saveRiders(riders) {
    const normalized = Array.isArray(riders)
      ? riders.map(r => (r && typeof r === 'object'
        ? { ...r, avatarImg: resolveRiderAvatarUrl(r.avatarImg ?? r.avatar_img) }
        : r))
      : null;
    this.ridersCache = normalized;
    try {
      localStorage.setItem('quickbite_riders', JSON.stringify(normalized));
      this.notifyChange('riders', { action: 'update_riders', timestamp: Date.now() });

      // SECURITY HARDENING: Never write plaintext rider PINs or personal phone numbers
      // into public store_settings table. Riders roster is maintained locally or in private riders table.
    } catch (e) {
      console.warn('Could not save riders:', e);
    }
  }

  async verifyRiderPin(pin) {
    if (!pin) return null;
    const cleanPin = String(pin).trim();
    if (!cleanPin) return null;

// Note: Public verify_rider_pin RPC has been deprecated and revoked for security. Authentication goes through /api/admin-auth

    // 2. Local fallback if offline or RPC unconfigured
    let rider = this.getRiderByPin(cleanPin);
    if (!rider && Array.isArray(DEFAULT_RIDERS)) {
      rider = DEFAULT_RIDERS.find(r => String(r.pin).trim() === cleanPin);
      if (rider) {
        this.saveOrUpdateRider(rider);
      }
    }
    return rider || null;
  }

  getRiderByPin(pin) {
    if (!pin) return null;
    const cleanPin = String(pin).trim();
    const riders = this.getRiders();
    const found = riders.find(r => String(r.pin || '').trim() === cleanPin);
    if (found) return found;
    return DEFAULT_RIDERS.find(r => String(r.pin || '').trim() === cleanPin) || null;
  }

  saveOrUpdateRider(riderData) {
    if (!riderData || !riderData.pin) return null;
    const pin = String(riderData.pin).trim();
    const riders = this.getRiders();
    const idx = riders.findIndex(r => r.pin === pin);
    const existing = idx >= 0 ? riders[idx] : null;

    const vehicle = riderData.vehicle || existing?.vehicle || '🏍️ Bike';
    const vStr = String(vehicle || '') + ' ' + String(riderData.vehicleType || '');
    const avatarEmoji = (vStr.includes('🛵') || vStr.toLowerCase().includes('scooter')) ? '🛵'
      : (vStr.includes('🚗') || vStr.toLowerCase().includes('car')) ? '🚗'
      : (vStr.includes('🚲') || vStr.toLowerCase().includes('bicycle')) ? '🚲'
      : (vStr.includes('⚡') || vStr.toLowerCase().includes('electric') || vStr.toLowerCase().includes('ev')) ? '⚡'
      : '🏍️';

    const updatedRider = {
      ...(existing || {}),
      ...riderData,
      pin,
      id: existing?.id || `rider-${pin}`,
      name: (riderData.name || existing?.name || `Rider ${pin}`).trim(),
      phone: riderData.phone !== undefined ? String(riderData.phone).trim() : (existing?.phone || ''),
      vehicle,
      vehicleType: riderData.vehicleType || existing?.vehicleType || '',
      vehicleName: riderData.vehicleName || existing?.vehicleName || '',
      status: riderData.status || existing?.status || 'online',
      avatar: riderData.avatar && !riderData.avatar.startsWith('http') ? riderData.avatar : avatarEmoji,
      avatarImg: resolveRiderAvatarUrl(riderData.avatarImg || existing?.avatarImg),
      cashSettledAt: riderData.cashSettledAt !== undefined ? riderData.cashSettledAt : (riderData.cash_settled_at !== undefined ? riderData.cash_settled_at : (existing?.cashSettledAt || null)),
      payoutPaidAt: riderData.payoutPaidAt !== undefined ? riderData.payoutPaidAt : (riderData.payout_paid_at !== undefined ? riderData.payout_paid_at : (existing?.payoutPaidAt || null)),
      payoutAmountPaid: riderData.payoutAmountPaid !== undefined ? Number(riderData.payoutAmountPaid) : (riderData.payout_amount_paid !== undefined ? Number(riderData.payout_amount_paid) : (existing?.payoutAmountPaid || 0)),
      maxActiveOrders: Math.max(1, Math.min(5, Number(riderData.maxActiveOrders ?? riderData.max_active_orders ?? existing?.maxActiveOrders ?? 1)))
    };

    if (idx >= 0) {
      riders[idx] = updatedRider;
    } else {
      riders.push(updatedRider);
    }
    this.saveRiders(riders);
    this.notifyChange('rider_session', { pin: updatedRider.pin, rider: updatedRider, timestamp: Date.now() });

// Note: Supabase persistence for riders is handled securely by saveOrUpdateRiderAsync via /api/admin-store

    return updatedRider;
  }

  deleteRider(pin) {
    if (!pin) return false;
    const cleanPin = String(pin).trim();
    const riders = this.getRiders();
    const filtered = riders.filter(r => r.pin !== cleanPin);
    if (filtered.length === riders.length) return false;
    this.saveRiders(filtered);

    // If active session was for this deleted rider, clear it
    try {
      const activeId = localStorage.getItem('quickbite_active_rider_id');
      const legacyPin = localStorage.getItem('quickbite_active_rider_pin');
      if (activeId === `rider-${cleanPin}` || activeId === cleanPin || legacyPin === cleanPin) {
        localStorage.removeItem('quickbite_active_rider_id');
        localStorage.removeItem('quickbite_active_rider_pin');
        sessionStorage.removeItem('quickbite_rider_session_auth');
        if (typeof window !== 'undefined') {
          window.__lastVerifiedRider = null;
        }
      }
    } catch {}

    this.notifyChange('riders', { action: 'delete_rider', pin: cleanPin, timestamp: Date.now() });

// Note: Supabase deletion for riders is handled securely by deleteRiderAsync via /api/admin-store

    return true;
  }

  getActiveRider(requireActive = false) {
    try {
      const activeId = typeof localStorage !== 'undefined' ? localStorage.getItem('quickbite_active_rider_id') : null;
      const riders = this.getRiders();
      if (activeId && activeId !== 'undefined' && activeId !== 'null') {
        const found = riders.find(r => (r.id === activeId || r.pin === activeId || ('rider-' + r.pin) === activeId) && r.status !== 'inactive') ||
                      DEFAULT_RIDERS.find(r => (r.id === activeId || r.pin === activeId || ('rider-' + r.pin) === activeId) && r.status !== 'inactive');
        if (found) return found;
        if (typeof window !== 'undefined' && window.__lastVerifiedRider &&
            (window.__lastVerifiedRider.id === activeId || window.__lastVerifiedRider.pin === activeId || ('rider-' + window.__lastVerifiedRider.pin) === activeId) &&
            window.__lastVerifiedRider.status !== 'inactive') {
          return window.__lastVerifiedRider;
        }
      }
      // Migrate legacy plaintext PIN storage if present and remove it
      const legacyPin = typeof localStorage !== 'undefined' ? localStorage.getItem('quickbite_active_rider_pin') : null;
      if (legacyPin) {
        const rider = this.getRiderByPin(legacyPin);
        if (rider) {
          if (typeof localStorage !== 'undefined') {
            const rId = rider.id || ('rider-' + rider.pin);
            localStorage.setItem('quickbite_active_rider_id', rId);
            localStorage.removeItem('quickbite_active_rider_pin');
          }
          return rider;
        }
      }
      if (typeof window !== 'undefined' && window.__lastVerifiedRider && window.__lastVerifiedRider.status !== 'inactive') {
        return window.__lastVerifiedRider;
      }
      return null;
    } catch {
      return null;
    }
  }

  setActiveRiderPin(pin, explicitRider = null) {
    try {
      const cleanPin = String(pin).trim();
      const prevActivePin = String(this.getActiveRider()?.pin || '').trim();
      let rider = explicitRider || this.getRiderByPin(cleanPin) || (typeof window !== 'undefined' && window.__lastVerifiedRider ? window.__lastVerifiedRider : null);
      if (!rider) {
        rider = { pin: cleanPin, id: `rider-${cleanPin}`, name: 'Delivery Partner', vehicle: '🏍️ Bike', status: 'online' };
      }
      if (this.portalType === 'delivery' && prevActivePin && prevActivePin !== cleanPin) {
        this._lastSettingsSyncTime = 0;
        this._hasSyncedLiveSettings = false;
        this._lastOrdersSyncVersion = 0;
        const curSettings = this.getSettings();
        this._riderTestingModeState = curSettings?.riderTestingModeEnabled
          ? { enabled: true, isSelectedRider: false }
          : { enabled: false, isSelectedRider: true };
      }
      // Store rider ID before saveOrUpdateRider to prevent notifyChange('riders') race condition
      const riderId = rider.id || ('rider-' + cleanPin);
      if (!rider.id) rider.id = riderId;
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('quickbite_active_rider_id', riderId);
        localStorage.removeItem('quickbite_active_rider_pin');
      }
      this.saveOrUpdateRider(rider);
      this.notifyChange('rider_session', { pin: cleanPin, rider, timestamp: Date.now() });
      return rider;
    } catch {
      return null;
    }
  }

  generateUniqueRiderPin() {
    const existing = this.getRiders();
    const usedPins = new Set(existing.map(r => String(r.pin).trim()));
    usedPins.add('8899'); // Reserved for admin
    usedPins.add('9900'); // Reserved for master owner
    usedPins.add('0000');

    let attempts = 0;
    while (attempts < 1000) {
      const pin = String(Math.floor(1000 + Math.random() * 9000));
      if (!usedPins.has(pin)) {
        return pin;
      }
      attempts++;
    }
    for (let i = 1001; i <= 9999; i++) {
      const pin = String(i);
      if (!usedPins.has(pin)) return pin;
    }
    return '5566';
  }

  calculateDistanceKm(lat1, lon1, lat2, lon2) {
    if (!lat1 || !lon1 || !lat2 || !lon2) return null;
    const R = 6371; // Earth's radius in km
    const dLat = (lat2 - lat1) * (Math.PI / 180);
    const dLon = (lon2 - lon1) * (Math.PI / 180);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    const d = R * c;
    return Math.round(d * 10) / 10;
  }

  findOrderByBagCode(code) {
    if (!code) return null;
    const clean = String(code).trim().replace(/\D/g, '');
    if (!clean) return null;
    const orders = this.getOrders();

    const isMatch = (o) => {
      if (!o || !o.id) return false;
      const orderDigits = String(o.id).replace(/\D/g, '');
      const bagCode = o.pickupCode ? String(o.pickupCode).replace(/\D/g, '') : orderDigits.slice(-4);
      return bagCode === clean || String(o.id) === clean || orderDigits === clean || (clean.length >= 4 && orderDigits.endsWith(clean));
    };

    // Prioritize active/dispatchable orders first so older delivered orders don't mask new bags
    const activeMatch = orders.find(o => isMatch(o) && o.status !== 'delivered' && o.status !== 'cancelled' && o.status !== 'undelivered');
    if (activeMatch) return activeMatch;

    return orders.find(isMatch) || null;
  }

  getRiderMaxActiveOrders(riderPin) {
    const cleanPin = String(riderPin || '').trim();
    const rider = (cleanPin ? this.getRiderByPin(cleanPin) : null) || this.getActiveRider();
    const limit = Number(rider?.maxActiveOrders ?? rider?.max_active_orders ?? 1);
    return Number.isFinite(limit) && limit >= 1 ? Math.min(4, Math.round(limit)) : 1;
  }

  isOrderGoingToRestaurant(order) {
    if (!order || order.status === 'on_the_way' || order.status === 'delivered' || order.status === 'undelivered' || order.status === 'cancelled') return false;
    const hasRider = Boolean(String(order.assignedRiderPin || order.assigned_rider_pin || '').trim());
    if (!hasRider) return false;
    const stage = order.riderPickupStage || order.addressDetails?.riderPickupStage || order.address_details?.riderPickupStage;
    if (stage === 'going_to_restaurant') return true;
    return ['ready_for_pickup', 'cooking', 'accepted'].includes(order.status);
  }

  assignOrderToRider(orderId, riderPin, options = {}) {
    const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
    const cleanOrderNorm = normalizeId(orderId);
    if (!cleanOrderNorm) {
      return { success: false, reason: 'not_found', message: 'Invalid order ID.' };
    }
    const orders = this.getOrders();
    const order = orders.find(o => o && normalizeId(o.id) === cleanOrderNorm) || null;
    if (!order) {
      return { success: false, reason: 'not_found', message: `Order ${orderId} not found.` };
    }

    const cleanPin = riderPin ? String(riderPin).trim() : null;
    const rider = (cleanPin ? this.getRiderByPin(cleanPin) : null) || this.getActiveRider() || DEFAULT_RIDERS[0];
    if (!rider) {
      return { success: false, reason: 'no_rider', message: 'No active delivery rider session found. Please log in with your Rider PIN.' };
    }

    if (['delivered', 'undelivered', 'cancelled'].includes(order.status)) {
      return { success: false, reason: 'terminal_status', message: `Order ${order.id} is already ${order.status}.` };
    }

    const existingPin = String(order.assignedRiderPin || order.assigned_rider_pin || '').trim();
    if (existingPin && existingPin !== String(rider.pin).trim()) {
      return {
        success: false,
        reason: 'already_claimed',
        message: `Order ${order.id} is already assigned ${order.assignedRiderName ? `to ${order.assignedRiderName}` : 'to another rider'}.`
      };
    }

    if (order.status !== 'ready_for_pickup') {
      return {
        success: false,
        reason: 'not_ready',
        message: `Order ${order.id} is in status "${order.status}" and cannot be accepted right now.`
      };
    }

    const hasValidCoords = options &&
      options.riderLat !== undefined && options.riderLat !== null &&
      options.riderLng !== undefined && options.riderLng !== null &&
      Number.isFinite(Number(options.riderLat)) &&
      Number.isFinite(Number(options.riderLng));

    const maxAllowed = this.getRiderMaxActiveOrders(rider.pin);
    const activeOrdersForRider = orders.filter(o => {
      if (!o || normalizeId(o.id) === cleanOrderNorm) return false;
      const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      if (oPin !== String(rider.pin).trim()) return false;
      return o.status === 'on_the_way' || this.isOrderGoingToRestaurant(o);
    });

    if (activeOrdersForRider.length >= maxAllowed) {
      return {
        success: false,
        reason: 'active_order_limit',
        message: `You can only accept up to ${maxAllowed} order${maxAllowed > 1 ? 's' : ''} at a time. Complete or pick up your active orders first.`
      };
    }

    const onWayOrders = activeOrdersForRider.filter(o => o.status === 'on_the_way');
    if (onWayOrders.length > 0) {
      const distKm = hasValidCoords ? this.calculateStraightDistance(Number(options.riderLat), Number(options.riderLng)) : null;
      const withinCounterZone = distKm !== null && distKm <= 3.0;
      const allRecentPickup = onWayOrders.every(o => {
        const pickedTs = Number(o.pickedUpAt || o.addressDetails?.pickedUpAt || o.claimedAt || 0);
        return pickedTs > 0 && (Date.now() - pickedTs) <= 3 * 60 * 1000;
      });
      if (!(maxAllowed > 1 && (withinCounterZone || allRecentPickup))) {
        return {
          success: false,
          reason: 'active_order_limit',
          message: `Complete your active delivery (${onWayOrders[0].id}) on the road before accepting a new order.`
        };
      }
    }

    const distToRestKm = (hasValidCoords ? this.calculateStraightDistance(Number(options.riderLat), Number(options.riderLng)) : null) || 1.2;
    const minsToRest = Math.max(3, Math.round(distToRestKm * 3.2));

    const prevStatus = order.status || 'ready_for_pickup';
    const prevStateSnapshot = {
      status: order.status,
      statusLabel: order.statusLabel,
      eta: order.eta,
      assignedRiderPin: order.assignedRiderPin || null,
      assignedRiderName: order.assignedRiderName || null,
      assignedRiderPhone: order.assignedRiderPhone || null,
      assignedRiderVehicle: order.assignedRiderVehicle || null,
      riderPickupStage: order.riderPickupStage || null,
      addressDetails: order.addressDetails ? { ...order.addressDetails } : null
    };

    if (options.code) {
      const cleanCode = String(options.code).trim().replace(/\D/g, '');
      order.pickupCode = order.pickupCode || (cleanCode.length === 4 ? cleanCode : String(order.id).replace(/\D/g, '').slice(-4));
    }

    order.status = order.status || 'ready_for_pickup';
    order.statusLabel = 'Rider Going to Restaurant';
    order.eta = `${minsToRest} mins to reach restaurant`;
    order.assignedRiderPin = rider.pin;
    order.assignedRiderName = rider.name;
    order.assignedRiderPhone = rider.phone;
    order.assignedRiderVehicle = rider.vehicle;
    order.riderPickupStage = 'going_to_restaurant';
    order.addressDetails = {
      ...(order.addressDetails || {}),
      riderPickupStage: 'going_to_restaurant',
      riderAssignedAt: Date.now(),
      ...(hasValidCoords ? { riderLat: Number(options.riderLat), riderLng: Number(options.riderLng) } : {})
    };
    order._optimisticTimestamp = Date.now();

    const idx = orders.findIndex(o => o && normalizeId(o.id) === cleanOrderNorm);
    if (idx >= 0) orders[idx] = order;
    else orders.unshift(order);

    this.saveOrders(orders, { action: 'rider_assigned_order', orderId: order.id, riderPin: rider.pin, timestamp: Date.now() });

    const syncPayload = {
      orderId: order.id,
      status: order.status,
      prevStatus,
      statusLabel: order.statusLabel,
      stepIndex: order.stepIndex,
      eta: order.eta,
      order,
      source: 'rider',
      timestamp: Date.now()
    };
    try {
      localStorage.setItem('quickbite_order_status_sync', JSON.stringify(syncPayload));
    } catch {}

    const serverPromise = this._orderAction('assign_order', {
      orderId: order.id,
      riderPin: rider.pin,
      riderName: rider.name,
      riderPhone: rider.phone,
      riderVehicle: rider.vehicle,
      eta: order.eta,
      maxActiveOrders: maxAllowed,
      ...(hasValidCoords ? { riderLat: Number(options.riderLat), riderLng: Number(options.riderLng) } : {})
    }).then((serverRes) => {
      try {
        if (this.sharedBroadcastChannel) {
          if (this.sharedBroadcastChannel.state === 'joined' || typeof this.sharedBroadcastChannel.subscribe !== 'function') {
            this.sharedBroadcastChannel.send({
              type: 'broadcast',
              event: 'order_status_updated',
              payload: syncPayload
            }).catch(() => {});
          } else {
            this._ensureBroadcastSubscribedAndSend('order_status_updated', syncPayload).catch(() => {});
          }
        }
        if (hasValidCoords) {
          this.broadcastRiderLocation({
            orderId: order.id,
            orderIds: [order.id],
            riderPin: rider.pin,
            riderName: rider.name,
            lat: Number(options.riderLat),
            lng: Number(options.riderLng),
            accuracy: 15,
            timestamp: Date.now()
          });
        }
      } catch {}
      return { success: true, order: serverRes?.order || order };
    }).catch(async (actionErr) => {
      const claimedBy = actionErr?.data?.claimedBy ? String(actionErr.data.claimedBy).trim() : '';
      const errMsg = claimedBy
        ? `Order ${order.id} was just accepted by ${claimedBy}.`
        : (actionErr?.message || 'Accept rejected by server');
      try {
        const list = this.getOrders();
        const rIdx = list.findIndex(o => o && normalizeId(o.id) === cleanOrderNorm);
        if (rIdx >= 0 && String(list[rIdx].assignedRiderPin || '').trim() === String(rider.pin || '').trim()) {
          Object.assign(list[rIdx], prevStateSnapshot);
          delete list[rIdx]._optimisticTimestamp;
          delete list[rIdx].pendingStatusSync;
          this.saveOrders(list);
        }
        if (actionErr && [400, 401, 403, 409].includes(Number(actionErr.status))) {
          this._lastOrdersSyncVersion = 0;
          await this.syncOrdersFromSupabase(true);
        } else {
          this._lastOrdersSyncVersion = 0;
        }
      } catch {}
      this.notifyChange('orders', { action: 'claim_rejected', orderId: order.id, claimedBy: claimedBy || null, message: errMsg });
      return {
        success: false,
        status: Number(actionErr?.status) || 0,
        claimedBy: claimedBy || null,
        message: errMsg
      };
    });

    return { success: true, order, rider, serverPromise };
  }

  confirmOrderParcelPickup(orderId, riderPin, options = {}) {
    const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
    const cleanOrderNorm = normalizeId(orderId);
    if (!cleanOrderNorm) {
      return { success: false, reason: 'not_found', message: 'Invalid order ID.' };
    }
    const orders = this.getOrders();
    const order = orders.find(o => o && normalizeId(o.id) === cleanOrderNorm) || null;
    if (!order) {
      return { success: false, reason: 'not_found', message: `Order ${orderId} not found.` };
    }

    const cleanPin = riderPin ? String(riderPin).trim() : null;
    const rider = (cleanPin ? this.getRiderByPin(cleanPin) : null) || this.getActiveRider() || DEFAULT_RIDERS[0];
    if (!rider) {
      return { success: false, reason: 'no_rider', message: 'No active delivery rider session found. Please log in with your Rider PIN.' };
    }

    const existingPin = String(order.assignedRiderPin || order.assigned_rider_pin || '').trim();
    if (existingPin && existingPin !== String(rider.pin).trim()) {
      return {
        success: false,
        reason: 'already_claimed',
        message: `Order ${order.id} is assigned to another rider.`
      };
    }

    if (['delivered', 'undelivered', 'cancelled'].includes(order.status)) {
      return { success: false, reason: 'terminal_status', message: `Order ${order.id} is already ${order.status}.` };
    }

    if (order.status !== 'ready_for_pickup' && order.status !== 'on_the_way') {
      return {
        success: false,
        reason: 'not_ready',
        message: `Order ${order.id} is still "${order.status}" in kitchen and not packed for parcel pickup yet.`
      };
    }

    const maxAllowed = this.getRiderMaxActiveOrders(rider.pin);
    const activeOnTheWay = orders.filter(o =>
      o &&
      o.status === 'on_the_way' &&
      String(o.assignedRiderPin || o.assigned_rider_pin || '').trim() === String(rider.pin || '').trim() &&
      normalizeId(o.id) !== cleanOrderNorm
    );
    if (activeOnTheWay.length >= maxAllowed) {
      return {
        success: false,
        reason: 'active_order_limit',
        message: `You already have ${activeOnTheWay.length} active order${activeOnTheWay.length > 1 ? 's' : ''} out for delivery (max ${maxAllowed}).`
      };
    }

    const hasValidCoords = options &&
      options.riderLat !== undefined && options.riderLat !== null &&
      options.riderLng !== undefined && options.riderLng !== null &&
      Number.isFinite(Number(options.riderLat)) &&
      Number.isFinite(Number(options.riderLng));
    const rawLat = hasValidCoords ? Number(options.riderLat) : NaN;
    const rawLng = hasValidCoords ? Number(options.riderLng) : NaN;
    const nonZeroCoords = hasValidCoords && !(rawLat === 0 && rawLng === 0);
    if (!nonZeroCoords) {
      return {
        success: false,
        reason: 'outside_pickup_radius',
        message: 'Live GPS location is required to pick up the parcel at the restaurant.'
      };
    }
    const pickupAnchor = this._resolveOrderPickupAnchor(order);
    const distKm = this.calculateStraightDistance(rawLat, rawLng, pickupAnchor.lat, pickupAnchor.lng);
    if (distKm === null || distKm > 3.0) {
      return {
        success: false,
        reason: 'outside_pickup_radius',
        message: distKm === null
          ? 'Invalid live GPS coordinates. Please sync your live GPS location at the restaurant.'
          : `You are ${distKm.toFixed(2)} km from ${pickupAnchor.name}. Move within 3 km of the ${pickupAnchor.isOutsideCorner ? 'corner' : 'restaurant'} counter to pick up the parcel.`
      };
    }

    const prevStateSnapshot = {
      status: order.status,
      stepIndex: order.stepIndex,
      statusLabel: order.statusLabel,
      eta: order.eta,
      assignedRiderPin: order.assignedRiderPin || null,
      assignedRiderName: order.assignedRiderName || null,
      assignedRiderPhone: order.assignedRiderPhone || null,
      assignedRiderVehicle: order.assignedRiderVehicle || null,
      claimedAt: order.claimedAt || null,
      riderPickupStage: order.riderPickupStage || null,
      pickedUpAt: order.pickedUpAt || null,
      addressDetails: order.addressDetails ? { ...order.addressDetails } : null
    };

    const prevStatus = order.status || 'ready_for_pickup';
    const pickedUpAt = Date.now();
    order.status = 'on_the_way';
    order.stepIndex = 3;
    order.statusLabel = 'Rider is on the Way Towards You';
    order.eta = '10 - 15 Minutes';
    order.assignedRiderPin = rider.pin;
    order.assignedRiderName = rider.name;
    order.assignedRiderPhone = rider.phone;
    order.assignedRiderVehicle = rider.vehicle;
    order.riderPickupStage = 'picked_up';
    order.pickedUpAt = pickedUpAt;
    order.claimedAt = order.claimedAt || pickedUpAt;
    order.addressDetails = {
      ...(order.addressDetails || {}),
      riderPickupStage: 'picked_up',
      pickedUpAt,
      ...(nonZeroCoords ? { riderLat: rawLat, riderLng: rawLng } : {})
    };
    order._optimisticTimestamp = Date.now();

    const idx = orders.findIndex(o => o && normalizeId(o.id) === cleanOrderNorm);
    if (idx >= 0) orders[idx] = order;
    else orders.unshift(order);

    this.saveOrders(orders, { action: 'rider_claimed_order', orderId: order.id, riderPin: rider.pin, timestamp: Date.now() });

    const syncPayload = {
      orderId: order.id,
      status: 'on_the_way',
      prevStatus,
      statusLabel: order.statusLabel,
      stepIndex: 3,
      eta: order.eta,
      order,
      source: 'rider',
      timestamp: Date.now()
    };

    const serverPromise = this._orderAction('claim_order', {
      orderId: order.id,
      riderPin: rider.pin,
      riderName: rider.name,
      riderPhone: rider.phone,
      riderVehicle: rider.vehicle,
      maxActiveOrders: maxAllowed,
      enforceSingleActiveOrder: maxAllowed === 1,
      riderLat: rawLat,
      riderLng: rawLng
    }).then((serverRes) => {
      try {
        const list = this.getOrders();
        const cIdx = list.findIndex(o => o && normalizeId(o.id) === cleanOrderNorm);
        const srvOrder = serverRes?.order && typeof serverRes.order === 'object' ? serverRes.order : null;
        if (cIdx >= 0) {
          delete list[cIdx]._optimisticTimestamp;
          delete list[cIdx].pendingStatusSync;
          if (srvOrder) {
            if (srvOrder.status) list[cIdx].status = srvOrder.status;
            if (srvOrder.status_label || srvOrder.statusLabel) list[cIdx].statusLabel = srvOrder.status_label || srvOrder.statusLabel;
            if (typeof srvOrder.step_index === 'number') list[cIdx].stepIndex = srvOrder.step_index;
            if (srvOrder.eta) list[cIdx].eta = srvOrder.eta;
            if (srvOrder.assigned_rider_pin !== undefined) list[cIdx].assignedRiderPin = srvOrder.assigned_rider_pin;
            if (srvOrder.assigned_rider_name !== undefined) list[cIdx].assignedRiderName = srvOrder.assigned_rider_name;
            if (srvOrder.assigned_rider_phone !== undefined) list[cIdx].assignedRiderPhone = srvOrder.assigned_rider_phone;
            if (srvOrder.assigned_rider_vehicle !== undefined) list[cIdx].assignedRiderVehicle = srvOrder.assigned_rider_vehicle;
            const srvDetails = srvOrder.address_details && typeof srvOrder.address_details === 'object' ? srvOrder.address_details : null;
            if (srvDetails) {
              list[cIdx].addressDetails = { ...(list[cIdx].addressDetails || {}), ...srvDetails };
              list[cIdx].address_details = list[cIdx].addressDetails;
              if (srvDetails.riderPickupStage) list[cIdx].riderPickupStage = srvDetails.riderPickupStage;
              if (srvDetails.pickedUpAt) list[cIdx].pickedUpAt = srvDetails.pickedUpAt;
            }
          }
          syncPayload.order = list[cIdx];
          this.saveOrders(list, { action: 'rider_claimed_confirmed', orderId: order.id, riderPin: rider.pin, timestamp: Date.now() });
        }
      } catch {}
      try {
        localStorage.setItem('quickbite_order_status_sync', JSON.stringify(syncPayload));
      } catch {}
      try {
        if (this.sharedBroadcastChannel) {
          this.sharedBroadcastChannel.send({
            type: 'broadcast',
            event: 'order_status_updated',
            payload: syncPayload
          }).catch(() => {});
        }
      } catch {}
      return { success: true, order: serverRes?.order || order };
    }).catch(async (actionErr) => {
      const claimedBy = actionErr?.data?.claimedBy ? String(actionErr.data.claimedBy).trim() : '';
      const errMsg = claimedBy
        ? `Order ${order.id} was already claimed by ${claimedBy}.`
        : (actionErr?.message || 'Pickup rejected by server');
      try {
        const list = this.getOrders();
        const rIdx = list.findIndex(o => o && normalizeId(o.id) === cleanOrderNorm);
        if (rIdx >= 0 && String(list[rIdx].assignedRiderPin || '').trim() === String(rider.pin || '').trim()) {
          Object.assign(list[rIdx], prevStateSnapshot);
          delete list[rIdx]._optimisticTimestamp;
          delete list[rIdx].pendingStatusSync;
          this.saveOrders(list);
        }
        if (actionErr && [400, 401, 403, 409].includes(Number(actionErr.status))) {
          this._lastOrdersSyncVersion = 0;
          await this.syncOrdersFromSupabase(true);
        } else {
          this._lastOrdersSyncVersion = 0;
        }
      } catch {}
      const stillAssignedToRider = Boolean(
        prevStateSnapshot.assignedRiderPin &&
        String(prevStateSnapshot.assignedRiderPin).trim() === String(rider.pin || '').trim()
      );
      this.notifyChange('orders', { action: 'claim_rejected', orderId: order.id, claimedBy: claimedBy || null, stillAssignedToRider, message: errMsg });
      return {
        success: false,
        status: Number(actionErr?.status) || 0,
        claimedBy: claimedBy || null,
        message: errMsg
      };
    });

    return { success: true, order, rider, serverPromise };
  }

  claimOrderByBagCode(code, riderPin, explicitOrderId = null, options = {}) {
    const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
    const currentOrders = this.getOrders();
    let order = null;
    if (explicitOrderId) {
      const cleanExplicit = normalizeId(explicitOrderId);
      order = currentOrders.find(o => o && normalizeId(o.id) === cleanExplicit) || null;
    }
    if (!order) {
      order = this.findOrderByBagCode(code);
    }
    if (!order) {
      return { success: false, reason: 'not_found', message: `No order found matching order/bag code "${explicitOrderId || code}".` };
    }

    const cleanPin = riderPin ? String(riderPin).trim() : null;
    const rider = (cleanPin ? this.getRiderByPin(cleanPin) : null) || this.getActiveRider() || DEFAULT_RIDERS[0];

    // Atomic Claim Guards: Prevent claiming already claimed, delivered, or cancelled orders
    if (order.status === 'on_the_way') {
      const priorPin = String(order.assignedRiderPin || order.assigned_rider_pin || '').trim();
      if (!priorPin || priorPin === cleanPin) {
        const activeOther = this.getOrders().find(o =>
          o && o.status === 'on_the_way' &&
          String(o.assignedRiderPin || '').trim() === String(cleanPin || '').trim() &&
          normalizeId(o.id) !== normalizeId(order.id)
        );
        if (activeOther) {
          return {
            success: false,
            reason: 'active_order_limit',
            message: `You already have active order ${activeOther.id} out for delivery. Complete it before picking another order.`
          };
        }
        order.assignedRiderPin = cleanPin;
        const currentRider = (cleanPin ? this.getRiderByPin(cleanPin) : null) || this.getActiveRider() || DEFAULT_RIDERS[0];
        if (currentRider) {
          order.assignedRiderName = currentRider.name;
          order.assignedRiderPhone = currentRider.phone;
          order.assignedRiderVehicle = currentRider.vehicle;
        }
        this.saveOrders(this.getOrders(), { action: 'rider_claimed_order', orderId: order.id, riderPin: cleanPin });

        let serverPromise = null;
        if (!priorPin || priorPin !== cleanPin) {
          const rawLat = (options && Number.isFinite(Number(options.riderLat))) ? Number(options.riderLat) : 17.385044;
          const rawLng = (options && Number.isFinite(Number(options.riderLng))) ? Number(options.riderLng) : 78.486671;
          serverPromise = this._orderAction('claim_order', {
            orderId: order.id,
            pickupCode: order.pickupCode || String(code || '').trim(),
            riderPin: cleanPin,
            riderName: currentRider?.name,
            riderPhone: currentRider?.phone,
            riderVehicle: currentRider?.vehicle || 'Bike',
            riderLat: rawLat,
            riderLng: rawLng
          }).catch(err => {
            console.warn('[DataService] Server claim_order for unassigned on_the_way order failed:', err);
          });
        }
        return { success: true, order, rider: currentRider, serverPromise };
      }
      const riderName = order.assignedRiderName ? `by ${order.assignedRiderName}` : 'by another rider';
      return { success: false, reason: 'already_claimed', message: `Order ${order.id} is already out for delivery ${riderName}.` };
    }
    if (order.status === 'delivered') {
      return { success: false, reason: 'already_delivered', message: `Order ${order.id} has already been delivered.` };
    }
    if (order.status === 'cancelled') {
      return { success: false, reason: 'cancelled', message: `Order ${order.id} was cancelled.` };
    }

    if (order.status !== 'ready_for_pickup') {
      const statusMap = {
        placed: 'is newly placed and waiting for kitchen acceptance',
        pending: 'is newly placed and waiting for kitchen acceptance',
        accepted: 'is accepted by kitchen and waiting to cook',
        cooking: 'is currently cooking in the kitchen'
      };
      const statusDesc = statusMap[order.status] || `is in status "${order.status}"`;
      return {
        success: false,
        reason: 'not_ready',
        message: `Order ${order.id} ${statusDesc} and is not packed for pickup yet.`
      };
    }

    if (!rider) {
      return { success: false, reason: 'no_rider', message: 'No active delivery rider session found. Please log in with your Rider PIN.' };
    }

    const existingReadyPin = String(order.assignedRiderPin || order.assigned_rider_pin || '').trim();
    if (existingReadyPin && existingReadyPin !== String(rider.pin || '').trim()) {
      const riderName = order.assignedRiderName ? `by ${order.assignedRiderName}` : 'by another rider';
      return {
        success: false,
        reason: 'already_claimed',
        message: `Order ${order.id} is already accepted ${riderName}.`
      };
    }

    // Active Order Limit Guard: Respect owner-configured maxActiveOrders (default 1)
    const maxAllowed = this.getRiderMaxActiveOrders(rider.pin);
    const cleanOrderNorm = normalizeId(order.id);
    const activeOnTheWayOrders = this.getOrders().filter(o =>
      o &&
      o.status === 'on_the_way' &&
      String(o.assignedRiderPin || '').trim() === String(rider.pin || '').trim() &&
      normalizeId(o.id) !== cleanOrderNorm
    );
    if (activeOnTheWayOrders.length >= maxAllowed) {
      const alreadyActiveOrder = activeOnTheWayOrders[0];
      return {
        success: false,
        reason: 'active_order_limit',
        message: `You already have active order ${alreadyActiveOrder.id} out for delivery. Complete it before picking another order.`
      };
    }

    // 3 km Restaurant Pickup Radius Guard (mandatory non-zero live GPS coordinates)
    const hasValidCoords = options &&
      options.riderLat !== undefined && options.riderLat !== null &&
      options.riderLng !== undefined && options.riderLng !== null &&
      Number.isFinite(Number(options.riderLat)) &&
      Number.isFinite(Number(options.riderLng));
    const rawLat = hasValidCoords ? Number(options.riderLat) : NaN;
    const rawLng = hasValidCoords ? Number(options.riderLng) : NaN;
    const nonZeroCoords = hasValidCoords && !(rawLat === 0 && rawLng === 0);
    if (!nonZeroCoords) {
      return {
        success: false,
        reason: 'outside_pickup_radius',
        message: 'Live GPS location is required to pick an order.'
      };
    }
    const pickupAnchor = this._resolveOrderPickupAnchor(order);
    const distKm = this.calculateStraightDistance(rawLat, rawLng, pickupAnchor.lat, pickupAnchor.lng);
    if (distKm === null || distKm > 3.0) {
      return {
        success: false,
        reason: 'outside_pickup_radius',
        message: distKm === null
          ? 'Invalid live GPS coordinates. Please sync your live GPS location to pick an order.'
          : `You are ${distKm.toFixed(2)} km from ${pickupAnchor.name}. You must be within a 3 km radius of the ${pickupAnchor.isOutsideCorner ? 'corner' : 'restaurant'} to pick an order.`
      };
    }

    // Ensure pickupCode is firmly set and matches 4 digits
    const cleanCode = String(code || '').trim().replace(/\D/g, '');
    order.pickupCode = order.pickupCode || (cleanCode.length === 4 ? cleanCode : String(order.id).replace(/\D/g, '').slice(-4));

    // Assign to this rider and transition to 'on_the_way'
    const prevStatus = order.status || 'ready_for_pickup';
    const prevStateSnapshot = {
      status: prevStatus,
      stepIndex: order.stepIndex,
      statusLabel: order.statusLabel,
      eta: order.eta,
      assignedRiderPin: order.assignedRiderPin || null,
      assignedRiderName: order.assignedRiderName || null,
      assignedRiderPhone: order.assignedRiderPhone || null,
      assignedRiderVehicle: order.assignedRiderVehicle || null,
      riderPickupStage: order.riderPickupStage || null,
      pickedUpAt: order.pickedUpAt || null,
      claimedAt: order.claimedAt || null,
      addressDetails: order.addressDetails ? { ...order.addressDetails } : null
    };
    order.status = 'on_the_way';
    order.stepIndex = 3;
    order.statusLabel = 'Dispatched for Delivery';
    order.eta = '5 - 10 Minutes';
    order.assignedRiderPin = rider.pin;
    order.assignedRiderName = rider.name;
    order.assignedRiderPhone = rider.phone;
    order.assignedRiderVehicle = rider.vehicle;
    order.riderPickupStage = 'picked_up';
    order.pickedUpAt = Date.now();
    order.addressDetails = { ...(order.addressDetails || {}), riderPickupStage: 'picked_up', pickedUpAt: order.pickedUpAt };
    order.claimedAt = Date.now();
    order._optimisticTimestamp = Date.now();

    const orders = this.getOrders();
    const idx = orders.findIndex(o => o && normalizeId(o.id) === cleanOrderNorm);
    if (idx >= 0) {
      orders[idx] = order;
    } else {
      orders.unshift(order);
    }

    this.saveOrders(orders, { action: 'rider_claimed_order', orderId: order.id, riderPin: rider.pin, timestamp: Date.now() });

    const syncPayload = {
      orderId: order.id,
      status: 'on_the_way',
      prevStatus: prevStatus,
      statusLabel: 'Dispatched for Delivery',
      stepIndex: 3,
      eta: '5 - 10 Minutes',
      order: order,
      source: 'rider',
      timestamp: Date.now()
    };
    try {
      localStorage.setItem('quickbite_order_status_sync', JSON.stringify(syncPayload));
    } catch {}

    const rollbackClaim = async (actionErr, shouldSync) => {
      const claimedBy = actionErr?.data?.claimedBy ? String(actionErr.data.claimedBy).trim() : '';
      const errMsg = claimedBy
        ? `Order ${order.id} was already claimed by ${claimedBy}.`
        : (actionErr?.message || 'Claim rejected by server');
      try {
        const list = this.getOrders();
        const rIdx = list.findIndex(o => o && normalizeId(o.id) === cleanOrderNorm);
        if (rIdx >= 0 && list[rIdx].assignedRiderPin === rider.pin) {
          Object.assign(list[rIdx], prevStateSnapshot);
          delete list[rIdx]._optimisticTimestamp;
          delete list[rIdx].pendingStatusSync;
          this.saveOrders(list);
        }
        if (shouldSync) {
          this._lastOrdersSyncVersion = 0;
          await this.syncOrdersFromSupabase(true);
        }
      } catch {}
      this.notifyChange('orders', { action: 'claim_rejected', orderId: order.id, claimedBy: claimedBy || null, message: errMsg });
      return {
        success: false,
        status: Number(actionErr?.status) || 0,
        claimedBy: claimedBy || null,
        message: errMsg
      };
    };

    const emitConfirmedBroadcast = () => {
      try {
        if (this.sharedBroadcastChannel) {
          this.sharedBroadcastChannel.send({
            type: 'broadcast',
            event: 'order_status_updated',
            payload: syncPayload
          }).catch(() => {});
        }
      } catch {}
    };

    // Resilient Supabase update: route through authoritative /api/order-action gateway first
    const fullPayload = {
      status: 'on_the_way',
      step_index: 3,
      status_label: 'Dispatched for Delivery',
      eta: '10 - 15 Minutes',
      pickup_code: order.pickupCode || String(code || '').trim(),
      assigned_rider_pin: rider.pin,
      assigned_rider_name: rider.name,
      assigned_rider_phone: rider.phone,
      assigned_rider_vehicle: rider.vehicle || 'Bike',
      claimed_at: order.claimedAt || Date.now()
    };
    const basePayload = {
      status: 'on_the_way',
      step_index: 3,
      status_label: 'Dispatched for Delivery',
      eta: '10 - 15 Minutes'
    };

    const doUpdate = async (targetId) => {
      try {
        const serverRes = await this._orderAction('claim_order', {
          orderId: targetId,
          riderPin: rider.pin,
          riderName: rider.name,
          riderPhone: rider.phone,
          riderVehicle: rider.vehicle,
          maxActiveOrders: maxAllowed,
          enforceSingleActiveOrder: maxAllowed === 1,
          riderLat: rawLat,
          riderLng: rawLng
        });
        emitConfirmedBroadcast();
        return { success: true, order: serverRes?.order || order };
      } catch (actionErr) {
        if (actionErr && [400, 401, 403, 409].includes(Number(actionErr.status))) {
          // Authoritative server rejection (e.g., race conflict or 3 km geofence): revert optimistic claim
          return await rollbackClaim(actionErr, true);
        }
        order.pendingStatusSync = true;
        this.saveOrders(orders);
        emitConfirmedBroadcast();
        return { success: true, order, offlineQueued: true };
      }
    };

    const serverPromise = doUpdate(order.id).catch(async (err) => await rollbackClaim(err, false));

    return { success: true, order, rider, serverPromise };
  }

  _parseSettlementTs(val) {
    if (!val && val !== 0) return 0;
    if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
    const str = String(val).trim();
    if (!str) return 0;
    if (/^-?\d+(\.\d+)?$/.test(str)) {
      const n = Number(str);
      return Number.isFinite(n) ? n : 0;
    }
    const parsed = Date.parse(str);
    return Number.isNaN(parsed) ? (Number(str) || 0) : parsed;
  }

  needsRiderSettlementHistory(ridersOrPin = null, lookbackMs = 46 * 60 * 60 * 1000) {
    if (this._hasLoadedFullOrderHistory) return false;
    const targetList = Array.isArray(ridersOrPin)
      ? ridersOrPin
      : (ridersOrPin && typeof ridersOrPin === 'object'
          ? [ridersOrPin]
          : (typeof ridersOrPin === 'string' && ridersOrPin.trim()
              ? [this.getRiderByPin(ridersOrPin)].filter(Boolean)
              : (this.getRiders() || [])));
    if (!Array.isArray(targetList) || targetList.length === 0) return false;
    const cutoff = Date.now() - Math.max(0, Number(lookbackMs) || (46 * 60 * 60 * 1000));
    return targetList.some((r) => {
      if (!r || String(r.status || '').toLowerCase() === 'inactive') return false;
      const cashTs = this._parseSettlementTs(r.cashSettledAt ?? r.cash_settled_at ?? r.cashTakenAt);
      const payTs = this._parseSettlementTs(r.payoutPaidAt ?? r.payout_paid_at);
      return !cashTs || cashTs < cutoff || !payTs || payTs < cutoff;
    });
  }

  getRiderCashSummary(riderPin) {
    const cleanPin = String(riderPin || '').trim();
    const rider = this.getRiderByPin(cleanPin);
    if (!rider) return { cashInHand: 0, deliveredCount: 0, orders: [], codOrders: [] };

    const orders = this.getOrders();
    const settledAt = this._parseSettlementTs(rider.cashSettledAt ?? rider.cash_settled_at ?? rider.cashTakenAt);

    const riderPinStr = String(rider.pin || '').trim();
    const riderNameStr = String(rider.name || '').trim().toLowerCase();
    const riderDelivered = (orders || []).filter(o => {
      if (!o || String(o.status || '').toLowerCase() !== 'delivered') return false;
      const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      const oName = String(o.assignedRiderName || o.assigned_rider_name || '').trim().toLowerCase();
      const matchesPin = oPin && oPin === riderPinStr;
      const matchesName = !oPin && oName && riderNameStr && oName === riderNameStr;
      if (!matchesPin && !matchesName) return false;
      const deliveredTime = this._parseSettlementTs(o.deliveredAt || o.delivered_at || o.updatedAt || o.updated_at || o.claimedAt || o.claimed_at || o.createdAt || o.created_at);
      return deliveredTime > settledAt;
    });

    const codOrders = riderDelivered.filter(o => {
      if (!o) return false;
      if (o.doorstepUpi === true || o.doorstep_upi === true) return false;
      if (o.isPaidOnline === true || o.is_paid_online === true) return false;
      if (String(o.cfPaymentStatus || o.cf_payment_status || '').trim().toUpperCase() === 'SUCCESS') return false;
      if (o.addressDetails?.paidMidDelivery === true || o.address_details?.paidMidDelivery === true) return false;
      const pay = String(o.paymentMethod || o.payment_method || '').toLowerCase();
      if (pay.includes('online') || pay.includes('upi') || pay.includes('card') || pay.includes('prepaid')) {
        return false;
      }
      return pay.includes('cash') || pay.includes('cod') || !pay;
    });

    const cashInHand = codOrders.reduce((sum, o) => {
      const num = (typeof o.cashCollected === 'number' && o.cashCollected > 0)
        ? o.cashCollected
        : (Number(String(o.total || '0').replace(/[^0-9.]/g, '')) || 0);
      return Math.round((sum + num) * 100) / 100;
    }, 0);

    return {
      cashInHand,
      deliveredCount: riderDelivered.length,
      orders: riderDelivered,
      codOrders
    };
  }

  settleRiderCodCash(riderPin) {
    return this.confirmRiderCashTaken(riderPin);
  }

  settleRiderCash(riderPin) {
    return this.confirmRiderCashTaken(riderPin);
  }

  async setRiderDutyStatus(riderPin, onDuty, { syncRemote = true } = {}) {
    const cleanPin = String(riderPin || '').trim();
    if (!cleanPin) return { success: false, error: 'Rider PIN is required' };

    const isOnline = onDuty === true || String(onDuty).trim().toLowerCase() === 'online';
    const nextStatus = isOnline ? 'online' : 'offline';
    const mutationTs = Date.now();
    this._dutyMutationSeq = (this._dutyMutationSeq || 0) + 1;
    const mutationSeq = this._dutyMutationSeq;

    const riders = this.getRiders();
    const idx = riders.findIndex(r => r && String(r.pin || '').trim() === cleanPin);
    let targetRider = idx >= 0 ? riders[idx] : null;
    if (targetRider && targetRider.status === 'inactive') {
      return { success: false, statusCode: 403, error: 'Rider account is deactivated' };
    }

    const prevInFlight = this._dutySyncInFlightByPin ? this._dutySyncInFlightByPin.get(cleanPin) : null;
    const activePriorMutation = (prevInFlight && this._lastLocalDutyMutation && this._lastLocalDutyMutation.pin === cleanPin)
      ? this._lastLocalDutyMutation
      : null;

    const hadPriorEntry = idx >= 0;
    const prevStatus = activePriorMutation?.baseStatus || (targetRider ? (targetRider.status || 'online') : 'online');
    const prevIsOnline = prevStatus !== 'offline';
    let prevLsDuty = activePriorMutation ? activePriorMutation.baseLsDuty : null;
    if (!activePriorMutation) {
      try {
        if (typeof localStorage !== 'undefined') prevLsDuty = localStorage.getItem('quickbite_rider_duty_on');
      } catch {}
    }

    this._lastLocalDutyMutation = {
      pin: cleanPin,
      status: nextStatus,
      ts: mutationTs,
      seq: mutationSeq,
      baseStatus: prevStatus,
      baseLsDuty: prevLsDuty
    };

    if (idx >= 0) {
      riders[idx] = { ...riders[idx], status: nextStatus };
      targetRider = riders[idx];
      this.saveRiders(riders);
    } else {
      const baseRider = (typeof window !== 'undefined' && window.__lastVerifiedRider && String(window.__lastVerifiedRider.pin || '').trim() === cleanPin)
        ? window.__lastVerifiedRider
        : { pin: cleanPin, id: `rider-${cleanPin}`, name: 'Delivery Partner', vehicle: '🏍️ Bike' };
      targetRider = { ...baseRider, status: nextStatus };
      this.saveOrUpdateRider(targetRider);
    }

    if (typeof window !== 'undefined' && window.__lastVerifiedRider && String(window.__lastVerifiedRider.pin || '').trim() === cleanPin) {
      window.__lastVerifiedRider = { ...window.__lastVerifiedRider, status: nextStatus };
    }

    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('quickbite_rider_duty_on', String(isOnline));
      }
    } catch {}

    this.notifyChange('rider_session', { pin: cleanPin, rider: targetRider, timestamp: mutationTs });
    this.notifyChange('rider_duty_updated', {
      riderId: targetRider.id || `rider-${cleanPin}`,
      riderName: targetRider.name || '',
      status: nextStatus,
      onDuty: isOnline,
      timestamp: mutationTs
    });

    if (!syncRemote) {
      if (!isOnline && this.isRiderOnBreakIdle()) {
        this.teardownRealtime();
      }
      return { success: true, status: nextStatus, rider: targetRider };
    }

    const pendingKey = 'quickbite_rider_duty_pending_sync';
    const isSuperseded = () => Boolean(
      this._lastLocalDutyMutation &&
      this._lastLocalDutyMutation.pin === cleanPin &&
      this._lastLocalDutyMutation.seq !== mutationSeq
    );

    const rollbackDutyState = () => {
      if (isSuperseded()) return;
      if (this._lastLocalDutyMutation && this._lastLocalDutyMutation.seq === mutationSeq) {
        this._lastLocalDutyMutation = null;
      }
      const curList = this.getRiders();
      const curIdx = curList.findIndex(r => r && String(r.pin || '').trim() === cleanPin);
      if (curIdx >= 0 && hadPriorEntry) {
        curList[curIdx] = { ...curList[curIdx], status: prevStatus };
        this.saveRiders(curList);
      }
      if (typeof window !== 'undefined' && window.__lastVerifiedRider && String(window.__lastVerifiedRider.pin || '').trim() === cleanPin) {
        window.__lastVerifiedRider = { ...window.__lastVerifiedRider, status: prevStatus };
      }
      try {
        if (typeof localStorage !== 'undefined') {
          if (prevLsDuty === null) localStorage.removeItem('quickbite_rider_duty_on');
          else localStorage.setItem('quickbite_rider_duty_on', String(prevIsOnline));
          localStorage.removeItem(pendingKey);
        }
      } catch {}
      const rolledRider = curIdx >= 0 ? curList[curIdx] : { ...targetRider, status: prevStatus };
      this.notifyChange('rider_session', { pin: cleanPin, rider: rolledRider, timestamp: Date.now() });
      this.notifyChange('rider_duty_updated', {
        riderId: rolledRider.id || `rider-${cleanPin}`,
        riderName: rolledRider.name || '',
        status: prevStatus,
        onDuty: prevIsOnline,
        timestamp: Date.now()
      });
      if (!prevIsOnline && this.isRiderOnBreakIdle()) {
        this.teardownRealtime();
      } else if (prevIsOnline && !this.isRiderOnBreakIdle()) {
        this.resumeRiderDutySync();
      }
    };

    const executeDutySync = async () => {
      if (prevInFlight) {
        await prevInFlight.catch(() => {});
      }
      if (isSuperseded()) {
        return {
          success: true,
          superseded: true,
          status: this._lastLocalDutyMutation?.status || nextStatus,
          rider: targetRider
        };
      }
      try {
        const res = await this._orderAction('set_rider_duty', {
          riderPin: cleanPin,
          status: nextStatus,
          onDuty: isOnline
        });
        if (res && res.success) {
          if (this._lastLocalDutyMutation && this._lastLocalDutyMutation.pin === cleanPin) {
            this._lastLocalDutyMutation.baseStatus = nextStatus;
            this._lastLocalDutyMutation.baseLsDuty = String(isOnline);
          }
          if (!isSuperseded()) {
            try {
              if (typeof localStorage !== 'undefined') localStorage.removeItem(pendingKey);
            } catch {}
          }
          try {
            const broadcastPromise = this._ensureBroadcastSubscribedAndSend('rider_duty_updated', {
              riderId: res.rider?.id || targetRider.id || `rider-${cleanPin}`,
              riderName: res.rider?.name || targetRider.name || '',
              status: nextStatus,
              onDuty: isOnline,
              timestamp: Date.now()
            }).catch(() => {});
            if (!isOnline && this.isRiderOnBreakIdle()) {
              let raceTimer = null;
              await Promise.race([
                broadcastPromise,
                new Promise(resolve => {
                  raceTimer = setTimeout(resolve, 600);
                  if (raceTimer && typeof raceTimer.unref === 'function') raceTimer.unref();
                })
              ]);
              if (raceTimer) clearTimeout(raceTimer);
            }
          } catch {}
          if (!isOnline && this.isRiderOnBreakIdle()) {
            this.teardownRealtime();
          } else if (isOnline && !isSuperseded()) {
            this.resumeRiderDutySync();
          }
          return { success: true, status: nextStatus, rider: res.rider || targetRider };
        }
        rollbackDutyState();
        return { success: false, revertedStatus: prevStatus, error: res?.error || 'Failed to update duty status' };
      } catch (err) {
        const status = Number(err?.status || 0);
        const isHardReject = [400, 401, 403, 404].includes(status);
        if (isHardReject) {
          rollbackDutyState();
        } else if (!isSuperseded()) {
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(pendingKey, JSON.stringify({
                pin: cleanPin,
                onDuty: isOnline,
                status: nextStatus,
                timestamp: mutationTs
              }));
            }
          } catch {}
          if (!isOnline && this.isRiderOnBreakIdle()) {
            this.teardownRealtime();
          }
        }
        return {
          success: false,
          statusCode: status,
          ...(isHardReject && !isSuperseded() ? { revertedStatus: prevStatus } : {}),
          error: err?.message || 'Network error updating duty status',
          queued: !isHardReject
        };
      }
    };

    const syncPromise = executeDutySync();
    if (this._dutySyncInFlightByPin) {
      this._dutySyncInFlightByPin.set(cleanPin, syncPromise);
      syncPromise.finally(() => {
        if (this._dutySyncInFlightByPin.get(cleanPin) === syncPromise) {
          this._dutySyncInFlightByPin.delete(cleanPin);
        }
      });
    }
    return syncPromise;
  }

  async syncPendingRiderDutyStatus() {
    try {
      if (typeof localStorage === 'undefined') return;
      const raw = localStorage.getItem('quickbite_rider_duty_pending_sync');
      if (!raw) return;
      const pending = JSON.parse(raw);
      if (!pending || !pending.pin) {
        localStorage.removeItem('quickbite_rider_duty_pending_sync');
        return;
      }
      const activeRider = this.getActiveRider();
      if (this.portalType === 'delivery' && activeRider && String(activeRider.pin || '').trim() !== String(pending.pin).trim()) {
        localStorage.removeItem('quickbite_rider_duty_pending_sync');
        return;
      }
      await this.setRiderDutyStatus(pending.pin, pending.onDuty !== false, { syncRemote: true });
    } catch {}
  }

  async setRiderAvatar(riderPin, avatarImg, options = {}) {
    const cleanPin = String(riderPin || '').trim();
    if (!cleanPin) return { success: false, error: 'Rider PIN required' };

    const nextAvatar = resolveRiderAvatarUrl(avatarImg);
    const pendingKey = 'quickbite_rider_avatar_pending_sync';
    const riders = this.getRiders();
    const idx = riders.findIndex(r => String(r.pin || '').trim() === cleanPin);
    if (idx < 0) return { success: false, error: 'Rider not found' };

    const prevAvatar = riders[idx].avatarImg || DEFAULT_RIDER_AVATAR_URL;
    const mutationTs = Date.now();
    this._lastLocalAvatarMutation = { pin: cleanPin, avatarImg: nextAvatar, ts: mutationTs };

    riders[idx] = { ...riders[idx], avatarImg: nextAvatar };
    this.saveRiders(riders);
    this.notifyChange('rider_session', { pin: cleanPin, rider: riders[idx], timestamp: mutationTs });

    const targetRider = riders[idx];
    const hasRiderOrOwnerToken =
      (typeof sessionStorage !== 'undefined' && (sessionStorage.getItem('quickbite_rider_token') || sessionStorage.getItem('quickbite_owner_token'))) ||
      (typeof localStorage !== 'undefined' && (localStorage.getItem('quickbite_rider_token') || localStorage.getItem('quickbite_owner_token')));

    if (options.syncRemote === false || !hasRiderOrOwnerToken) {
      return { success: true, localOnly: true, avatarImg: nextAvatar, rider: targetRider };
    }

    const rollbackAvatarState = () => {
      if (this._lastLocalAvatarMutation && this._lastLocalAvatarMutation.ts > mutationTs) return;
      const curList = this.getRiders();
      const curIdx = curList.findIndex(r => String(r.pin || '').trim() === cleanPin);
      if (curIdx >= 0) {
        curList[curIdx] = { ...curList[curIdx], avatarImg: prevAvatar };
        this.saveRiders(curList);
        this.notifyChange('rider_session', { pin: cleanPin, rider: curList[curIdx], timestamp: Date.now() });
      }
      try {
        if (typeof localStorage !== 'undefined') localStorage.removeItem(pendingKey);
      } catch {}
    };

    try {
      const res = await this._orderAction('set_rider_avatar', {
        riderPin: cleanPin,
        avatarImg: nextAvatar
      });
      if (res && res.success) {
        try {
          if (typeof localStorage !== 'undefined') localStorage.removeItem(pendingKey);
        } catch {}
        return { success: true, avatarImg: nextAvatar, rider: res.rider || targetRider };
      }
      rollbackAvatarState();
      return { success: false, revertedAvatar: prevAvatar, error: res?.error || 'Failed to update rider avatar' };
    } catch (err) {
      const status = Number(err?.status || 0);
      const isHardReject = [400, 401, 403, 404].includes(status);
      if (isHardReject) {
        rollbackAvatarState();
      } else {
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(pendingKey, JSON.stringify({
              pin: cleanPin,
              avatarImg: nextAvatar,
              timestamp: mutationTs
            }));
          }
        } catch {}
      }
      return {
        success: false,
        statusCode: status,
        ...(isHardReject ? { revertedAvatar: prevAvatar } : {}),
        error: err?.message || 'Network error updating avatar',
        queued: !isHardReject
      };
    }
  }

  async syncPendingRiderAvatar() {
    try {
      if (typeof localStorage === 'undefined') return;
      const raw = localStorage.getItem('quickbite_rider_avatar_pending_sync');
      if (!raw) return;
      const pending = JSON.parse(raw);
      if (!pending || !pending.pin || !pending.avatarImg) {
        localStorage.removeItem('quickbite_rider_avatar_pending_sync');
        return;
      }
      const activeRider = this.getActiveRider();
      if (this.portalType === 'delivery' && activeRider && String(activeRider.pin || '').trim() !== String(pending.pin).trim()) {
        localStorage.removeItem('quickbite_rider_avatar_pending_sync');
        return;
      }
      await this.setRiderAvatar(pending.pin, pending.avatarImg, { syncRemote: true });
    } catch {}
  }

  requestRiderCashHandover(riderPin) {
    const cleanPin = String(riderPin || '').trim();
    const riders = this.getRiders();
    const idx = riders.findIndex(r => String(r.pin || '').trim() === cleanPin);
    if (idx >= 0) {
      const summary = this.getRiderCashSummary(cleanPin);
      const amount = summary.cashInHand;
      const requestedAt = Date.now();
      riders[idx].cashHandoverStatus = 'pending_owner_approval';
      riders[idx].cashHandoverAmount = amount;
      riders[idx].cashHandoverRequestedAt = requestedAt;
      this.saveRiders(riders);
      this.saveOrUpdateRider(riders[idx]);
      const riderToken = (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('quickbite_rider_token') : null) || (typeof localStorage !== 'undefined' ? localStorage.getItem('quickbite_rider_token') : null);
      if (riderToken) {
        this._orderAction('request_cash_handover', { riderPin: cleanPin, amount, requestedAt }).catch(err => {
          console.warn('[DataService] Background sync cash handover error:', err?.message || err);
        });
      } else if (this.isStaffAuthorized() || (typeof sessionStorage !== 'undefined' && (sessionStorage.getItem('quickbite_owner_token') || sessionStorage.getItem('quickbite_admin_token')))) {
        this.saveOrUpdateRiderAsync(riders[idx]).catch(err => {
          console.warn('[DataService] Background sync rider error:', err?.message || err);
        });
      }
      try {
        if (this.sharedBroadcastChannel) {
          this.sharedBroadcastChannel.send({
            type: 'broadcast',
            event: 'cash_handover_requested',
            payload: { riderPin: cleanPin, riderName: riders[idx].name, amount, requestedAt, rider: riders[idx] }
          }).catch(() => {});
        }
      } catch {}
      this.notifyChange('cash_handover_requested', { riderPin: cleanPin, riderName: riders[idx].name, amount, requestedAt });
      return { success: true, amount, requestedAt, rider: riders[idx] };
    }
    return { success: false };
  }

  confirmRiderCashTaken(riderPin) {
    const cleanPin = String(riderPin || '').trim();
    const riders = this.getRiders();
    const idx = riders.findIndex(r => String(r.pin || '').trim() === cleanPin);
    if (idx >= 0) {
      const summary = this.getRiderCashSummary(cleanPin);
      // Dynamic handover reconciliation: capture the full cash in hand even if a COD order was delivered mid-handover
      const amount = Math.max(Number(riders[idx].cashHandoverAmount || 0), Number(summary.cashInHand || 0));

      // Guard against device clock drift: ensure settledTime is strictly >= all delivered order timestamps
      const maxDeliveredTs = (summary.codOrders || []).reduce((max, o) => {
        const ts = this._parseSettlementTs(o.deliveredAt || o.delivered_at || o.updatedAt || o.updated_at || o.claimedAt || o.claimed_at || o.createdAt || o.created_at);
        return Math.max(max, ts);
      }, 0);
      const settledTime = Math.max(Date.now(), maxDeliveredTs + 1000);

      riders[idx].cashSettledAt = settledTime;
      riders[idx].cashHandoverStatus = 'taken';
      riders[idx].cashTakenAt = settledTime;
      riders[idx].cashHandoverAmount = 0;
      riders[idx].lastCashCollectedAmount = amount;
      this.saveRiders(riders);
      this.saveOrUpdateRider(riders[idx]);
      let serverPromise = null;
      if (this.isStaffAuthorized() || (typeof sessionStorage !== 'undefined' && (sessionStorage.getItem('quickbite_owner_token') || sessionStorage.getItem('quickbite_admin_token')))) {
        serverPromise = this._adminStoreAction('settle_rider_cash', {
          riderPin: cleanPin,
          settledAt: settledTime,
          amount
        }).catch(err => {
          console.warn('[DataService] Background settle_rider_cash error:', err?.message || err);
          throw err;
        });
        serverPromise.catch(() => {});
      }

      // Audit log into drawer transaction records
      try {
        const rawAudit = localStorage.getItem('quickbite_drawer_audit') || '[]';
        const auditLog = JSON.parse(rawAudit);
        auditLog.unshift({
          type: 'COD_TAKEN',
          riderPin: cleanPin,
          riderName: riders[idx].name,
          amount,
          timestamp: settledTime
        });
        localStorage.setItem('quickbite_drawer_audit', JSON.stringify(auditLog.slice(0, 100)));
      } catch {}

      try {
        if (this.sharedBroadcastChannel) {
          this.sharedBroadcastChannel.send({
            type: 'broadcast',
            event: 'cash_settled',
            payload: { riderPin: cleanPin, settledAt: settledTime, amount }
          }).catch(() => {});
        }
      } catch {}

      this.notifyChange('cash_settled', { riderPin: cleanPin, settledAt: settledTime, amount });
      return { success: true, settledAt: settledTime, amount, rider: riders[idx], serverPromise };
    }
    return { success: false };
  }

  getPayoutConfig() {
    const parseMinThreshold = (val) => {
      if (val === undefined || val === null || val === '') return DEFAULT_PAYOUT_CONFIG.minCashfreeUpiPayout;
      const n = Number(val);
      return Number.isFinite(n) ? Math.max(0, Math.min(25000, Math.round(n))) : DEFAULT_PAYOUT_CONFIG.minCashfreeUpiPayout;
    };
    const parseUpiMode = (val) => (val === 'cashfree_api' ? 'cashfree_api' : 'direct_upi');
    try {
      const s = this.getSettings();
      let hasStorageAnchor = false;
      let rawLsPayout = null;
      try {
        const sStr = localStorage.getItem(STORAGE_KEYS.SETTINGS);
        const pStr = localStorage.getItem('quickbite_payout_config');
        hasStorageAnchor = sStr !== null || pStr !== null;
        if (pStr) {
          const parsed = JSON.parse(pStr);
          if (this._isMeaningfulPayoutConfig(parsed)) rawLsPayout = parsed;
        }
      } catch {}
      const sPayout = this._isMeaningfulPayoutConfig(s?.payoutConfig) ? s.payoutConfig : null;
      const memPayout = hasStorageAnchor && this._isMeaningfulPayoutConfig(this._cachedLivePayoutConfig)
        ? this._cachedLivePayoutConfig
        : null;
      const resolvedLayer = this._mergePayoutConfigLayers(memPayout, rawLsPayout, sPayout);
      if (this._isMeaningfulPayoutConfig(resolvedLayer)) {
        const resolved = {
          activeMethod: resolvedLayer.activeMethod || 'tiered_standard',
          tieredStandard: { ...DEFAULT_PAYOUT_CONFIG.tieredStandard, ...(resolvedLayer.tieredStandard || {}) },
          tieredMilestone: { ...DEFAULT_PAYOUT_CONFIG.tieredMilestone, ...(resolvedLayer.tieredMilestone || {}) },
          flatLinear: { ...DEFAULT_PAYOUT_CONFIG.flatLinear, ...(resolvedLayer.flatLinear || {}) },
          undeliveredCompensation: { ...DEFAULT_PAYOUT_CONFIG.undeliveredCompensation, ...(resolvedLayer.undeliveredCompensation || {}) },
          minCashfreeUpiPayout: parseMinThreshold(resolvedLayer.minCashfreeUpiPayout),
          upiPayoutMode: parseUpiMode(resolvedLayer.upiPayoutMode)
        };
        this._cachedLivePayoutConfig = resolved;
        return resolved;
      }
    } catch {}

    const cfg = JSON.parse(JSON.stringify(DEFAULT_PAYOUT_CONFIG));
    try {
      const legacyRaw = localStorage.getItem('quickbite_owner_km_rate');
      const legacyVal = parseFloat(legacyRaw);
      if (!isNaN(legacyVal) && legacyVal > 0) {
        cfg.flatLinear.ratePerKm = legacyVal;
      }
    } catch {}
    return cfg;
  }

  savePayoutConfig(config) {
    if (!config || typeof config !== 'object') return DEFAULT_PAYOUT_CONFIG;
    const parseNum = (val, fallback, min = 0) => {
      const n = Number(val);
      return (val !== undefined && val !== null && !isNaN(n)) ? Math.max(min, n) : fallback;
    };

    const cleanConfig = {
      activeMethod: ['tiered_standard', 'tiered_milestone', 'flat_linear'].includes(config.activeMethod) 
        ? config.activeMethod 
        : 'tiered_standard',
      tieredStandard: {
        basePay: parseNum(config.tieredStandard?.basePay, 25, 0),
        baseKm: parseNum(config.tieredStandard?.baseKm, 1.0, 0.1),
        extraKmRate: parseNum(config.tieredStandard?.extraKmRate, 10, 0)
      },
      tieredMilestone: {
        basePay: parseNum(config.tieredMilestone?.basePay, 25, 0),
        baseKm: parseNum(config.tieredMilestone?.baseKm, 1.0, 0.1),
        extraKmRate: parseNum(config.tieredMilestone?.extraKmRate, 10, 0),
        milestoneOrders: Math.round(parseNum(config.tieredMilestone?.milestoneOrders, 10, 1)),
        surgeExtraKmRate: parseNum(config.tieredMilestone?.surgeExtraKmRate, 15, 0)
      },
      flatLinear: {
        ratePerKm: parseNum(config.flatLinear?.ratePerKm, 30, 1)
      },
      undeliveredCompensation: {
        mode: ['zero', 'half', 'base', 'full', 'custom'].includes(config.undeliveredCompensation?.mode)
          ? config.undeliveredCompensation.mode
          : 'zero',
        customAmount: parseNum(config.undeliveredCompensation?.customAmount, 20, 0)
      },
      minCashfreeUpiPayout: Math.min(25000, Math.round(parseNum(config.minCashfreeUpiPayout, DEFAULT_PAYOUT_CONFIG.minCashfreeUpiPayout, 0))),
      upiPayoutMode: config.upiPayoutMode === 'cashfree_api' ? 'cashfree_api' : 'direct_upi'
    };

    let syncPromise = null;
    try {
      this._cachedLivePayoutConfig = cleanConfig;
      localStorage.setItem('quickbite_payout_config', JSON.stringify(cleanConfig));
      localStorage.setItem('quickbite_owner_km_rate', String(cleanConfig.flatLinear.ratePerKm));
      syncPromise = this.patchSettings(
        {
          payoutConfig: cleanConfig,
          kmPayoutRate: cleanConfig.flatLinear.ratePerKm
        },
        { allowOverwriteDefaults: true }
      );
    } catch (err) {
      console.warn('[DataService] savePayoutConfig persistence error:', err);
    }

    try {
      if (this.sharedBroadcastChannel) {
        this.sharedBroadcastChannel.send({
          type: 'broadcast',
          event: 'payout_config_updated',
          payload: {
            payoutConfig: cleanConfig,
            kmPayoutRate: cleanConfig.flatLinear.ratePerKm,
            timestamp: Date.now()
          }
        }).catch(err => console.warn('[DataService] payout broadcast error:', err));
      }
    } catch {}

    this.notifyChange('payout_config_updated', cleanConfig);
    this.notifyChange('km_rate_updated', { rate: cleanConfig.flatLinear.ratePerKm });

    const result = { ...cleanConfig };
    result.then = (onF, onR) => Promise.resolve(syncPromise).then((syncRes) => ({
      ...cleanConfig,
      ...(typeof window !== 'undefined' && syncRes && typeof syncRes === 'object'
        ? {
            _syncedToCloud: syncRes._syncedToCloud !== false,
            _localOnly: Boolean(syncRes._localOnly),
            ...(syncRes._preSyncBlocked ? { _preSyncBlocked: true } : {}),
            ...(syncRes._error ? { _error: syncRes._error } : {})
          }
        : {})
    })).then(onF, onR);
    result.catch = (onR) => Promise.resolve(syncPromise).catch(onR);
    return result;
  }

  calculateStandardTripPayout(order, orderIndex, cfg, distanceKm) {
    if (cfg.activeMethod === 'tiered_milestone') {
      const tm = cfg.tieredMilestone || DEFAULT_PAYOUT_CONFIG.tieredMilestone;
      const { basePay, baseKm, extraKmRate, milestoneOrders, surgeExtraKmRate } = tm;
      const isSurge = orderIndex > milestoneOrders;
      const activeExtraRate = isSurge ? surgeExtraKmRate : extraKmRate;
      const extraKm = Math.max(0, distanceKm - baseKm);
      const amount = basePay + (extraKm * activeExtraRate);
      return { amount: Math.round(amount * 100) / 100, isSurge, formula: isSurge ? `₹${basePay} (first ${baseKm}km) + ₹${(extraKm * activeExtraRate).toFixed(2)} (${extraKm.toFixed(2)}km × ₹${activeExtraRate}/km surge 🔥)` : `₹${basePay} (first ${baseKm}km) + ₹${(extraKm * activeExtraRate).toFixed(2)} (${extraKm.toFixed(2)}km × ₹${activeExtraRate}/km)` };
    }
    if (cfg.activeMethod === 'flat_linear') {
      const fl = cfg.flatLinear || DEFAULT_PAYOUT_CONFIG.flatLinear;
      return { amount: Math.round((distanceKm * fl.ratePerKm) * 100) / 100, isSurge: false, formula: `${distanceKm.toFixed(2)}km × ₹${fl.ratePerKm}/km` };
    }
    const ts = cfg.tieredStandard || DEFAULT_PAYOUT_CONFIG.tieredStandard;
    const { basePay, baseKm, extraKmRate } = ts;
    const extraKm = Math.max(0, distanceKm - baseKm);
    const amount = basePay + (extraKm * extraKmRate);
    return { amount: Math.round(amount * 100) / 100, isSurge: false, formula: `₹${basePay} (first ${baseKm}km) + ₹${(extraKm * extraKmRate).toFixed(2)} (${extraKm.toFixed(2)}km × ₹${extraKmRate}/km)` };
  }

  calculateOrderPayout(order, orderIndex = 1, config = null) {
    const cfg = config || this.getPayoutConfig();
    let distanceKm = parseFloat(order?.addressDetails?.distanceKm || order?.distance_km || order?.distanceKm || 0);
    const lat = Number(order?.addressDetails?.lat || order?.lat || 0);
    const lng = Number(order?.addressDetails?.lng || order?.lng || 0);

    // If order has coordinates and distanceKm is missing or 0, calculate road distance from restaurant
    if (lat && lng) {
      if (!distanceKm || isNaN(distanceKm) || distanceKm <= 0) {
        const roadSync = this.calculateRoadDistanceSync(lat, lng);
        if (roadSync) distanceKm = roadSync;
      }
    } else if ((!distanceKm || isNaN(distanceKm) || distanceKm <= 0) && order) {
      // Auto-heal distance from user address records if coordinates were not embedded
      const rawAddrs = (typeof this.getAllAddressesRaw === 'function') ? this.getAllAddressesRaw() : [];
      if (Array.isArray(rawAddrs) && rawAddrs.length > 0) {
        const matched = rawAddrs.find(a => 
          (order?.userId && a.userId && order.userId === a.userId) ||
          (order?.customerPhone && a.phone && a.phone.replace(/\D/g, '').slice(-10) === String(order.customerPhone || '').replace(/\D/g, '').slice(-10)) ||
          (order?.deliveryAddress && a.flatNo && order.deliveryAddress.includes(a.flatNo))
        );
        if (matched) {
          if (matched.distanceKm) distanceKm = parseFloat(matched.distanceKm);
          else if (matched.lat && matched.lng) {
            const syncDist = this.calculateRoadDistanceSync(matched.lat, matched.lng);
            if (syncDist) distanceKm = syncDist;
          }
        }
      }
      if (!distanceKm || isNaN(distanceKm) || distanceKm <= 0) {
        distanceKm = 1.0;
      }
    }
    distanceKm = Math.max(0, Math.round(distanceKm * 100) / 100);

    // Customer Unreachable at Doorstep Compensation Handling
    const isUndelivered = String(order?.status || '').toLowerCase() === 'undelivered';
    if (isUndelivered) {
      const uCfg = cfg.undeliveredCompensation || DEFAULT_PAYOUT_CONFIG.undeliveredCompensation || { mode: 'zero', customAmount: 20 };
      const mode = uCfg.mode || 'zero';
      let compAmount = 0;
      let compFormula = '₹0 (Customer unreachable - No compensation policy)';

      if (mode === 'full') {
        const standardTrip = this.calculateStandardTripPayout(order, orderIndex, cfg, distanceKm);
        compAmount = standardTrip.amount;
        compFormula = `${standardTrip.formula} (100% Full pay - Returned to kitchen)`;
      } else if (mode === 'half') {
        const standardTrip = this.calculateStandardTripPayout(order, orderIndex, cfg, distanceKm);
        compAmount = Math.round((standardTrip.amount * 0.5) * 100) / 100;
        compFormula = `₹${standardTrip.amount.toFixed(2)} × 50% = ₹${compAmount.toFixed(2)} (Half pay - Customer unreachable)`;
      } else if (mode === 'base') {
        const basePay = (cfg.activeMethod === 'tiered_milestone' ? cfg.tieredMilestone?.basePay : cfg.tieredStandard?.basePay) || 25;
        compAmount = Number(basePay) || 25;
        compFormula = `₹${compAmount} (Base trip fare - Customer unreachable)`;
      } else if (mode === 'custom') {
        compAmount = Math.max(0, Number(uCfg.customAmount) || 20);
        compFormula = `₹${compAmount} (Fixed allowance - Customer unreachable)`;
      }

      return {
        orderId: order?.id || null,
        amount: compAmount,
        distanceKm,
        basePay: 0,
        baseKm: 0,
        extraKm: 0,
        extraKmRate: 0,
        isSurge: false,
        isUndelivered: true,
        orderIndex,
        method: cfg.activeMethod,
        formula: compFormula
      };
    }

    if (cfg.activeMethod === 'tiered_milestone') {
      const tm = cfg.tieredMilestone || DEFAULT_PAYOUT_CONFIG.tieredMilestone;
      const { basePay, baseKm, extraKmRate, milestoneOrders, surgeExtraKmRate } = tm;
      const isSurge = orderIndex > milestoneOrders;
      const activeExtraRate = isSurge ? surgeExtraKmRate : extraKmRate;
      const extraKm = Math.max(0, distanceKm - baseKm);
      const amount = basePay + (extraKm * activeExtraRate);
      return {
        orderId: order?.id || null,
        amount: Math.round(amount * 100) / 100,
        distanceKm: Math.round(distanceKm * 100) / 100,
        basePay,
        baseKm,
        extraKm: Math.round(extraKm * 100) / 100,
        extraKmRate: activeExtraRate,
        isSurge,
        orderIndex,
        method: 'tiered_milestone',
        formula: isSurge
          ? `₹${basePay} (first ${baseKm}km) + ₹${(extraKm * activeExtraRate).toFixed(2)} (${extraKm.toFixed(2)}km × ₹${activeExtraRate}/km surge 🔥)`
          : `₹${basePay} (first ${baseKm}km) + ₹${(extraKm * activeExtraRate).toFixed(2)} (${extraKm.toFixed(2)}km × ₹${activeExtraRate}/km)`
      };
    }

    if (cfg.activeMethod === 'flat_linear') {
      const fl = cfg.flatLinear || DEFAULT_PAYOUT_CONFIG.flatLinear;
      const { ratePerKm } = fl;
      const amount = distanceKm * ratePerKm;
      return {
        orderId: order?.id || null,
        amount: Math.round(amount * 100) / 100,
        distanceKm: Math.round(distanceKm * 100) / 100,
        basePay: 0,
        baseKm: 0,
        extraKm: Math.round(distanceKm * 100) / 100,
        ratePerKm,
        isSurge: false,
        orderIndex,
        method: 'flat_linear',
        formula: `${distanceKm.toFixed(2)}km × ₹${ratePerKm}/km`
      };
    }

    // Default: tiered_standard
    const ts = cfg.tieredStandard || DEFAULT_PAYOUT_CONFIG.tieredStandard;
    const { basePay, baseKm, extraKmRate } = ts;
    const extraKm = Math.max(0, distanceKm - baseKm);
    const amount = basePay + (extraKm * extraKmRate);
    return {
      orderId: order?.id || null,
      amount: Math.round(amount * 100) / 100,
      distanceKm: Math.round(distanceKm * 100) / 100,
      basePay,
      baseKm,
      extraKm: Math.round(extraKm * 100) / 100,
      extraKmRate,
      isSurge: false,
      orderIndex,
      method: 'tiered_standard',
      formula: `₹${basePay} (first ${baseKm}km) + ₹${(extraKm * extraKmRate).toFixed(2)} (${extraKm.toFixed(2)}km × ₹${extraKmRate}/km)`
    };
  }

  calculateRiderPayout(riderOrders, config = null, startIndex = 1) {
    const cfg = config || this.getPayoutConfig();
    const safeOrders = (riderOrders || []).filter(o => o && typeof o === 'object');
    const sorted = [...safeOrders].sort((a, b) => {
      const tA = parseTimestampMs(a.deliveredAt || a.delivered_at || a.undeliveredAt || a.createdAt || 0);
      const tB = parseTimestampMs(b.deliveredAt || b.delivered_at || b.undeliveredAt || b.createdAt || 0);
      return tA - tB;
    });

    let totalPayout = 0;
    let totalKms = 0;
    let surgeCount = 0;
    let deliveredTripCount = 0;
    const start = Number(startIndex) || 1;
    const details = sorted.map((order) => {
      const isUndelivered = String(order?.status || '').toLowerCase() === 'undelivered';
      const isDeliveredTrip = !isUndelivered;
      const orderIdx = isDeliveredTrip ? (start + deliveredTripCount++) : start;
      const item = this.calculateOrderPayout(order, orderIdx, cfg);
      totalPayout += (item?.amount || 0);
      totalKms += (item?.distanceKm || 0);
      if (item?.isSurge) surgeCount++;
      return item;
    });

    return {
      totalPayout: Math.round(totalPayout),
      exactPayout: Math.round(totalPayout * 100) / 100,
      totalKms: Math.round(totalKms * 100) / 100,
      orderCount: sorted.length,
      surgeCount,
      method: cfg.activeMethod,
      details
    };
  }

  getRiderPayoutSummary(riderPin) {
    const cleanPin = String(riderPin || '').trim();
    const rider = (cleanPin ? this.getRiderByPin(cleanPin) : null) || this.getActiveRider();
    const cfg = this.getPayoutConfig();
    if (!rider) {
      return {
        rider: null,
        payoutBalance: 0,
        exactBalance: 0,
        totalEarnings: 0,
        exactEarnings: 0,
        totalKms: 0,
        deliveredCount: 0,
        undeliveredCount: 0,
        todayDeliveredCount: 0,
        priorUnpaidCount: 0,
        priorUnpaidBalance: 0,
        hasUnpaidPriorShift: false,
        surgeCount: 0,
        isPaidToday: false,
        paidAmount: 0,
        paidTime: '',
        method: cfg.activeMethod,
        config: cfg,
        details: []
      };
    }

    const getOrderTs = (o) => this._parseSettlementTs(o?.deliveredAt || o?.delivered_at || o?.undeliveredAt || o?.undelivered_at || o?.updatedAt || o?.updated_at || o?.claimedAt || o?.claimed_at || o?.createdAt || o?.created_at);

    const orders = this.getOrders();
    const riderPinStr = String(rider.pin || '').trim();
    const riderNameStr = String(rider.name || '').trim().toLowerCase();
    const relevantOrders = (orders || []).filter(o => {
      if (!o) return false;
      const st = String(o.status || '').toLowerCase();
      if (st !== 'delivered' && st !== 'undelivered') return false;
      const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      const oName = String(o.assignedRiderName || o.assigned_rider_name || '').trim().toLowerCase();
      const matchesPin = oPin && oPin === riderPinStr;
      const matchesName = !oPin && oName && riderNameStr && oName === riderNameStr;
      return matchesPin || matchesName;
    });

    const shiftStartMs = getShiftStartTimeMs();
    const paidTs = this._parseSettlementTs(rider.payoutPaidAt ?? rider.payout_paid_at);
    const paidDate = paidTs ? new Date(paidTs) : null;
    const isPaidToday = Boolean(paidTs && paidTs >= shiftStartMs);
    const paidTime = (paidDate && !isNaN(paidDate.getTime())) ? paidDate.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '';
    const paidAmount = Number(rider.payoutAmountPaid) || 0;

    // Orders completed in current shift window (since 1:00 AM today)
    const shiftDelivered = relevantOrders.filter(o => getOrderTs(o) >= shiftStartMs);

    // Unpaid orders NEVER auto-settle across days: carry forward all orders completed after payoutPaidAt until Owner presses Settle
    const unpaidOrders = relevantOrders.filter(o => {
      const orderTime = getOrderTs(o);
      return !paidTs || orderTime > paidTs;
    });
    const priorUnpaidOrders = unpaidOrders.filter(o => getOrderTs(o) < shiftStartMs);

    const computeGroupedPayout = (list, countPaidOffsetInShift = false) => {
      if (!Array.isArray(list) || list.length === 0) {
        return { totalPayout: 0, exactPayout: 0, totalKms: 0, orderCount: 0, surgeCount: 0, details: [] };
      }
      const groups = new Map();
      list.forEach(o => {
        const t = getOrderTs(o);
        const key = t > 0 ? getShiftStartTimeMs(t) : 0;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(o);
      });
      const sortedKeys = Array.from(groups.keys()).sort((a, b) => a - b);
      let sumExact = 0;
      let sumKms = 0;
      let sumSurge = 0;
      const allDetails = [];

      for (const key of sortedKeys) {
        const groupOrders = groups.get(key);
        let startIdx = 1;
        if (countPaidOffsetInShift && paidTs && key > 0 && paidTs >= key) {
          const alreadyPaidInSameShift = relevantOrders.filter(ro => {
            const rt = getOrderTs(ro);
            return rt > 0 && getShiftStartTimeMs(rt) === key && rt <= paidTs;
          }).length;
          startIdx = alreadyPaidInSameShift + 1;
        }
        const res = this.calculateRiderPayout(groupOrders, cfg, startIdx);
        sumExact = Math.round((sumExact + (res.exactPayout || 0)) * 100) / 100;
        sumKms = Math.round((sumKms + (res.totalKms || 0)) * 100) / 100;
        sumSurge += (res.surgeCount || 0);
        if (Array.isArray(res.details)) allDetails.push(...res.details);
      }

      return {
        totalPayout: Math.round(sumExact),
        exactPayout: sumExact,
        totalKms: sumKms,
        orderCount: list.length,
        surgeCount: sumSurge,
        details: allDetails
      };
    };

    const activeOrders = priorUnpaidOrders.length > 0 ? [...priorUnpaidOrders, ...shiftDelivered] : shiftDelivered;
    const payoutResult = computeGroupedPayout(activeOrders, false);
    const unpaidPayout = computeGroupedPayout(unpaidOrders, true);
    const priorUnpaidPayout = computeGroupedPayout(priorUnpaidOrders, true);
    const settledShiftOrders = shiftDelivered.filter(o => paidTs && getOrderTs(o) <= paidTs);
    const settledShiftPayout = computeGroupedPayout(settledShiftOrders, false);
    const unpaidOrderIds = new Set(unpaidOrders.map(o => String(o.id || '').trim()).filter(Boolean));
    const annotateSettled = (detail, forceSettled = null) => ({
      ...detail,
      isSettled: forceSettled !== null
        ? forceSettled
        : Boolean(paidTs && !unpaidOrderIds.has(String(detail?.orderId || '').trim()))
    });
    const annotatedDetails = (payoutResult.details || []).map(d => annotateSettled(d));
    const unpaidDetails = (unpaidPayout.details || []).map(d => annotateSettled(d, false));
    const settledDetails = (settledShiftPayout.details || []).map(d => annotateSettled(d, true));

    const payoutBalance = unpaidPayout.exactPayout;
    const exactBalance = payoutBalance;
    const successfullyDeliveredCount = activeOrders.filter(o => String(o.status || '').toLowerCase() === 'delivered').length;
    const undeliveredCount = activeOrders.filter(o => String(o.status || '').toLowerCase() === 'undelivered').length;
    const todayDeliveredCount = shiftDelivered.filter(o => String(o.status || '').toLowerCase() === 'delivered').length;
    const unpaidDeliveredCount = unpaidOrders.filter(o => String(o.status || '').toLowerCase() === 'delivered').length;
    const unpaidUndeliveredCount = unpaidOrders.filter(o => String(o.status || '').toLowerCase() === 'undelivered').length;

    return {
      rider,
      payoutBalance,
      exactBalance,
      totalEarnings: payoutResult.totalPayout,
      exactEarnings: payoutResult.exactPayout,
      totalKms: payoutResult.totalKms,
      deliveredCount: successfullyDeliveredCount,
      undeliveredCount,
      todayDeliveredCount,
      unpaidCount: unpaidOrders.length,
      unpaidDeliveredCount,
      unpaidUndeliveredCount,
      unpaidKms: unpaidPayout.totalKms,
      unpaidDetails,
      settledDetails,
      priorUnpaidCount: priorUnpaidOrders.length,
      priorUnpaidBalance: priorUnpaidPayout.exactPayout,
      hasUnpaidPriorShift: priorUnpaidOrders.length > 0,
      surgeCount: payoutResult.surgeCount,
      isPaidToday,
      paidAmount,
      paidTime,
      method: cfg.activeMethod,
      config: cfg,
      details: annotatedDetails
    };
  }

  getKmPayoutRate() {
    try {
      const raw = localStorage.getItem('quickbite_owner_km_rate');
      const val = parseFloat(raw);
      if (!isNaN(val) && val > 0) return val;
      return 15;
    } catch {
      return 15;
    }
  }

  setKmPayoutRate(rate) {
    const parsed = parseFloat(rate);
    const num = (!isNaN(parsed) && parsed > 0) ? parsed : 15;
    const cfg = this.getPayoutConfig();
    try {
      localStorage.setItem('quickbite_owner_km_rate', String(num));
      const patchFields = { kmPayoutRate: num };
      if (cfg.activeMethod === 'flat_linear') {
        cfg.flatLinear.ratePerKm = num;
        localStorage.setItem('quickbite_payout_config', JSON.stringify(cfg));
        patchFields.payoutConfig = { flatLinear: { ratePerKm: num } };
      }
      const p = this.patchSettings(patchFields);
      if (p && typeof p.catch === 'function') {
        p.catch(() => {});
      }
    } catch {}

    try {
      if (this.sharedBroadcastChannel) {
        this.sharedBroadcastChannel.send({
          type: 'broadcast',
          event: 'payout_config_updated',
          payload: {
            payoutConfig: cfg,
            kmPayoutRate: num,
            timestamp: Date.now()
          }
        }).catch(() => {});
      }
    } catch {}

    this.notifyChange('km_rate_updated', { rate: num });
    this.notifyChange('payout_config_updated', cfg);
    return num;
  }

  markRiderPayoutPaid(riderPin, amount, options = {}) {
    const cleanPin = String(riderPin || '').trim();
    const rawMethod = String(options?.method || 'cash').trim().toLowerCase();
    const normalizedMethod = (rawMethod === 'upi' || rawMethod === 'upi_direct')
      ? 'upi_direct'
      : (rawMethod === 'cashfree_upi' || rawMethod === 'cashfree' ? 'cashfree_upi' : 'cash');
    const cleanUtr = String(options?.utr || '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
    const cleanUpiVpa = String(options?.upiVpa || '').trim().slice(0, 64);
    const deductsCashDrawer = normalizedMethod === 'cash';

    const riders = this.getRiders();
    const idx = riders.findIndex(r => String(r.pin || '').trim() === cleanPin);
    if (idx >= 0) {
      const riderOrders = (this.getOrders() || []).filter(o => {
        if (!o) return false;
        const st = String(o.status || '').toLowerCase();
        if (st !== 'delivered' && st !== 'undelivered') return false;
        return String(o.assignedRiderPin || o.assigned_rider_pin || '').trim() === cleanPin;
      });
      const getOrderSettlementTs = (o) => this._parseSettlementTs(
        o.deliveredAt || o.delivered_at || o.undeliveredAt || o.undelivered_at || o.updatedAt || o.updated_at || o.claimedAt || o.claimed_at || o.createdAt || o.created_at
      );
      const maxOrderTs = riderOrders.reduce((max, o) => Math.max(max, getOrderSettlementTs(o)), 0);
      const cutoffTs = Number(options?.settledUntilTs);
      const hasValidCutoff = Number.isFinite(cutoffTs) && cutoffTs > 0;
      const postCutoffTimestamps = hasValidCutoff
        ? riderOrders.map(getOrderSettlementTs).filter(ts => ts > cutoffTs)
        : [];
      const earliestPostCutoffTs = postCutoffTimestamps.length > 0 ? Math.min(...postCutoffTimestamps) : 0;
      const snapshotMaxTs = hasValidCutoff
        ? riderOrders.map(getOrderSettlementTs).filter(ts => ts <= cutoffTs).reduce((mx, ts) => Math.max(mx, ts), 0)
        : maxOrderTs;
      const shiftStartMs = typeof this.getShiftStartTimeMs === 'function' ? this.getShiftStartTimeMs() : 0;
      const prevPaidTs = this._parseSettlementTs(riders[idx].payoutPaidAt ?? riders[idx].payout_paid_at);
      const prePersistedPaidAt = Number(options?.prePersistedPaidAt);
      const hasPrePersistedPaidAt = Number.isFinite(prePersistedPaidAt) && prePersistedPaidAt > 0;
      // Guard against device clock drift so paidTime covers settled orders, while never swallowing post-modal deliveries
      let paidTime;
      if (hasPrePersistedPaidAt) {
        paidTime = prePersistedPaidAt;
      } else if (hasValidCutoff) {
        paidTime = earliestPostCutoffTs > 0
          ? Math.max(snapshotMaxTs, Math.min(cutoffTs, earliestPostCutoffTs - 1))
          : Math.max(snapshotMaxTs, cutoffTs);
        if (shiftStartMs > 0 && paidTime < shiftStartMs && prevPaidTs < shiftStartMs && earliestPostCutoffTs === 0) {
          paidTime = Math.min(Date.now(), shiftStartMs);
        }
      } else {
        paidTime = Math.max(Date.now(), maxOrderTs + 1000);
      }
      const isSameShift = Boolean(shiftStartMs && prevPaidTs >= shiftStartMs);
      const prevAmount = isSameShift ? Number(riders[idx].payoutAmountPaid || 0) : 0;
      const settledAmount = (amount !== undefined && amount !== null && amount !== '' && !isNaN(Number(amount)))
        ? Number(amount)
        : (Number(this.getRiderPayoutSummary(cleanPin)?.payoutBalance) || 0);
      const newPaidAmount = Math.round((prevAmount + settledAmount) * 100) / 100;

      riders[idx].payoutPaidAt = paidTime;
      riders[idx].payoutAmountPaid = newPaidAmount;
      riders[idx].payoutMethodPref = normalizedMethod;
      riders[idx].lastPayoutMethod = normalizedMethod;
      riders[idx].lastPayoutRef = cleanUtr || null;
      this._lastLocalPayoutMutation = { pin: cleanPin, ts: Date.now() };
      this.saveRiders(riders);
      this.saveOrUpdateRider(riders[idx]);
      let serverPromise = null;
      if (!hasPrePersistedPaidAt && (this.isStaffAuthorized() || (typeof sessionStorage !== 'undefined' && (sessionStorage.getItem('quickbite_owner_token') || sessionStorage.getItem('quickbite_admin_token'))))) {
        const casExpectedPaidAt = (options?.expectedLastPaidAt !== undefined && options?.expectedLastPaidAt !== null)
          ? Number(options.expectedLastPaidAt)
          : prevPaidTs;
        serverPromise = this._adminStoreAction('record_rider_payout', {
          riderPin: cleanPin,
          paidAt: paidTime,
          amount: newPaidAmount,
          payoutMethod: normalizedMethod,
          ...(Number.isFinite(casExpectedPaidAt) ? { expectedLastPaidAt: casExpectedPaidAt } : {}),
          ...(cleanUtr ? { utr: cleanUtr } : {})
        }).catch(err => {
          console.warn('[DataService] Background record_rider_payout error:', err?.message || err);
          throw err;
        });
        serverPromise.catch(() => {});
      }
      try {
        localStorage.setItem(`quickbite_rider_payout_paid_${cleanPin}`, JSON.stringify({
          paidAt: paidTime,
          amount: newPaidAmount,
          method: normalizedMethod,
          utr: cleanUtr || null
        }));
      } catch {}
      try {
        const rawAudit = localStorage.getItem('quickbite_drawer_audit') || '[]';
        const auditLog = JSON.parse(rawAudit);
        auditLog.unshift({
          type: normalizedMethod === 'cash'
            ? 'PAYOUT_CASH'
            : (normalizedMethod === 'cashfree_upi' ? 'PAYOUT_CASHFREE_UPI' : 'PAYOUT_UPI_DIRECT'),
          method: normalizedMethod,
          deductsCashDrawer,
          riderPin: cleanPin,
          riderName: riders[idx].name,
          amount: Math.round(settledAmount * 100) / 100,
          upiVpa: cleanUpiVpa || riders[idx].upiVpa || null,
          utr: cleanUtr || null,
          timestamp: paidTime
        });
        localStorage.setItem('quickbite_drawer_audit', JSON.stringify(auditLog.slice(0, 100)));
      } catch {}
      this.notifyChange('payout_paid', {
        riderPin: cleanPin,
        paidAt: paidTime,
        amount: newPaidAmount,
        method: normalizedMethod,
        deductsCashDrawer,
        utr: cleanUtr || null
      });
      if (this.sharedBroadcastChannel) {
        this.sharedBroadcastChannel.send({
          type: 'broadcast',
          event: 'payout_paid',
          payload: {
            riderPin: cleanPin,
            paidAt: paidTime,
            amount: newPaidAmount,
            method: normalizedMethod,
            deductsCashDrawer,
            utr: cleanUtr || null
          }
        }).catch(() => {});
      }
      return {
        success: true,
        paidAt: paidTime,
        amount: newPaidAmount,
        settledAmount: Math.round(settledAmount * 100) / 100,
        method: normalizedMethod,
        deductsCashDrawer,
        utr: cleanUtr || null,
        rider: riders[idx],
        serverPromise
      };
    }
    return { success: false };
  }

  cancelDoorstepWait(orderId, { riderPin = '' } = {}) {
    const list = this.getOrders();
    const norm = (id) => String(id || '').trim().replace(/^#/, '');
    const cleanTarget = norm(orderId);
    const order = list.find(o => o && norm(o.id) === cleanTarget);
    if (!order) return null;

    order.riderWaitingAtDoorstep = false;
    delete order.waitingStartedAt;

    if (order.cancellationReason && order.cancellationReason.startsWith('[DOORSTEP_WAIT]')) {
      order.cancellationReason = null;
    }

    this.saveOrders(list, {
      action: 'rider_waiting_cancelled',
      orderId: order.id,
      timestamp: Date.now()
    });

    try {
      localStorage.removeItem('quickbite_order_doorstep_wait');
      const cleanId = String(order.id || '').replace(/^#/, '');
      localStorage.removeItem(`quickbite_cnr_start_${cleanId}`);
    } catch {}

    // Resilient Server Gateway sync & Realtime Broadcast
    try {
      this._orderAction('update_status', {
        orderId: order.id,
        status: order.status || 'on_the_way',
        cancellationReason: null
      }).catch(() => {});

      if (typeof supabase !== 'undefined' && supabase) {
        if (this.sharedBroadcastChannel) {
          this.sharedBroadcastChannel.send({
            type: 'broadcast',
            event: 'rider_waiting_cancelled',
            payload: { orderId: order.id, riderPin, cancelledAt: Date.now() }
          }).catch(() => {});
        }
      }
    } catch (syncErr) {
      console.warn('[DataService] cancelDoorstepWait remote sync fallback:', syncErr);
    }

    return order;
  }

  // ========================================================
  // CUSTOMER UNREACHABLE AT DOORSTEP (CNR) PROTOCOL
  // ========================================================
  riderWaitingAtDoorstep(orderId, { riderPin = '', riderLat = undefined, riderLng = undefined, waitingStartedAt = Date.now() } = {}) {
    const list = this.getOrders();
    const norm = (id) => String(id || '').trim().replace(/^#/, '');
    const cleanTarget = norm(orderId);
    const order = list.find(o => o && norm(o.id) === cleanTarget);
    if (!order) return null;

    const prevWaitingAt = order.riderWaitingAtDoorstep;
    const prevStartedAt = order.waitingStartedAt;
    const prevCancelReason = order.cancellationReason;
    const prevAddrDetails = order.addressDetails ? { ...order.addressDetails } : null;
    const prevAddr_details = order.address_details ? { ...order.address_details } : null;

    const waitReason = `[DOORSTEP_WAIT] Rider waiting since ${new Date(waitingStartedAt).toLocaleTimeString()}`;
    order.riderWaitingAtDoorstep = true;
    order.waitingStartedAt = waitingStartedAt;
    order.cancellationReason = waitReason;
    order.addressDetails = {
      ...(order.addressDetails || {}),
      waitingStartedAt,
      riderWaitingAtDoorstep: true
    };
    if (riderPin) order.assignedRiderPin = riderPin;

    this.saveOrders(list, {
      action: 'rider_waiting_doorstep',
      orderId: order.id,
      waitingStartedAt,
      timestamp: Date.now()
    });

    try {
      localStorage.setItem('quickbite_order_doorstep_wait', JSON.stringify({
        orderId: order.id,
        riderPin,
        waitingStartedAt,
        timestamp: Date.now()
      }));
    } catch {}

    // Resilient Server Gateway sync & Realtime Broadcast to notify kitchen tablet and customer
    let serverPromise = Promise.resolve(order);
    try {
      const hasRiderCoords = Number.isFinite(Number(riderLat)) && Number.isFinite(Number(riderLng)) && !(Number(riderLat) === 0 && Number(riderLng) === 0);
      serverPromise = this._orderAction('update_status', {
        orderId: order.id,
        status: order.status || 'on_the_way',
        cancellationReason: waitReason,
        waitingStartedAt,
        ...(hasRiderCoords ? { riderLat: Number(riderLat), riderLng: Number(riderLng) } : {})
      }).then((res) => {
        const serverOrder = res && res.order && typeof res.order === 'object' ? res.order : null;
        if (serverOrder) {
          const authWaitTs = Number(serverOrder.address_details?.waitingStartedAt || 0);
          if (Number.isFinite(authWaitTs) && authWaitTs > 0) {
            order.waitingStartedAt = authWaitTs;
            order.riderWaitingAtDoorstep = true;
            try {
              localStorage.setItem(`quickbite_cnr_start_${cleanTarget}`, String(authWaitTs));
              localStorage.setItem('quickbite_order_doorstep_wait', JSON.stringify({
                orderId: order.id,
                riderPin,
                waitingStartedAt: authWaitTs,
                timestamp: Date.now()
              }));
            } catch {}
          }
          if (serverOrder.address_details && typeof serverOrder.address_details === 'object') {
            order.addressDetails = serverOrder.address_details;
            order.address_details = serverOrder.address_details;
          }
          this.saveOrders(list, {
            action: 'rider_waiting_doorstep_synced',
            orderId: order.id,
            waitingStartedAt: order.waitingStartedAt,
            timestamp: Date.now()
          });
        }
        return res;
      }).catch((err) => {
        const httpStatus = Number(err?.status || err?.data?.status);
        const isAuthoritativeRejection = [400, 401, 403, 404, 409].includes(httpStatus);
        if (isAuthoritativeRejection) {
          order.riderWaitingAtDoorstep = Boolean(prevWaitingAt);
          if (prevStartedAt !== undefined) order.waitingStartedAt = prevStartedAt;
          else delete order.waitingStartedAt;
          if (prevCancelReason !== undefined) order.cancellationReason = prevCancelReason;
          else delete order.cancellationReason;
          if (prevAddrDetails !== null) order.addressDetails = prevAddrDetails;
          else delete order.addressDetails;
          if (prevAddr_details !== null) order.address_details = prevAddr_details;
          else delete order.address_details;
          try {
            localStorage.removeItem(`quickbite_cnr_start_${cleanTarget}`);
            localStorage.removeItem('quickbite_order_doorstep_wait');
          } catch {}
          this.saveOrders(list, { action: 'rider_waiting_rejected', orderId: order.id, timestamp: Date.now() });
          throw err;
        }
        return null;
      });

      if (typeof supabase !== 'undefined' && supabase) {
        if (this.sharedBroadcastChannel) {
          this.sharedBroadcastChannel.send({
            type: 'broadcast',
            event: 'rider_waiting_doorstep',
            payload: { orderId: order.id, riderPin, waitingStartedAt }
          }).catch(() => {});
        }
      }
    } catch (syncErr) {
      console.warn('[DataService] riderWaitingAtDoorstep remote sync fallback:', syncErr);
    }

    try {
      Object.defineProperty(order, 'serverPromise', {
        value: serverPromise,
        enumerable: false,
        configurable: true,
        writable: true
      });
    } catch {}

    return order;
  }

  riderUndeliveredOrder(orderId, { reason = 'No customer response after 7 mins doorstep wait', riderPin = '', returnToKitchen = true, riderLat = undefined, riderLng = undefined } = {}) {
    return this.updateOrderStatus(orderId, 'undelivered', 'rider', {
      undeliveredReason: reason,
      cancellationReason: reason,
      returnToKitchen: Boolean(returnToKitchen),
      riderWaitingAtDoorstep: false,
      cashCollected: 0,
      cash_collected: 0,
      assignedRiderPin: riderPin || undefined,
      ...(Number.isFinite(Number(riderLat)) && Number.isFinite(Number(riderLng))
        ? { riderLat: Number(riderLat), riderLng: Number(riderLng) }
        : {})
    });
  }

  riderSafeDropPrepaid(orderId, { safeDropNote = 'Left at customer doorstep / security guard', riderPin = '', riderPayoutAmount = null, riderPayoutFormula = null } = {}) {
    const extra = {
      safeDrop: true,
      safeDropNote: String(safeDropNote).trim() || 'Left at doorstep/guard',
      riderWaitingAtDoorstep: false,
      cashCollected: 0,
      cash_collected: 0,
      assignedRiderPin: riderPin || undefined
    };
    if (riderPayoutAmount !== null && riderPayoutAmount !== undefined) {
      extra.riderPayoutAmount = riderPayoutAmount;
    }
    if (riderPayoutFormula) {
      extra.riderPayoutFormula = riderPayoutFormula;
    }
    return this.updateOrderStatus(orderId, 'delivered', 'rider', extra);
  }

  async releaseRiderFromOrder(orderId, reason = 'Released by kitchen staff') {
    if (!orderId) return { success: false, error: 'Order ID is required' };
    const cleanId = String(orderId).replace(/^#/, '');
    const list = this.getOrders();
    const order = list.find(o => o && String(o.id).replace(/^#/, '') === cleanId);

    try {
      const res = await this._orderAction('release_rider', { orderId: cleanId, reason });
      if (res && res.success) {
        const releaseTs = parseTimestampMs(res.order?.address_details?.lastReleasedAt || res.order?.last_released_at) || Date.now();
        if (order) {
          order.assignedRiderPin = null;
          order.assignedRiderName = null;
          order.assignedRiderPhone = null;
          order.assignedRiderVehicle = null;
          order.riderAssignedAt = null;
          order.riderPickupStage = null;
          order.lastReleasedAt = releaseTs;
          if (order.addressDetails) {
            delete order.addressDetails.riderPickupStage;
            delete order.addressDetails.riderAssignedAt;
            order.addressDetails.lastReleasedAt = releaseTs;
          } else {
            order.addressDetails = { lastReleasedAt: releaseTs };
          }
          if (order.address_details && typeof order.address_details === 'object') {
            delete order.address_details.riderPickupStage;
            delete order.address_details.riderAssignedAt;
            order.address_details.lastReleasedAt = releaseTs;
          }
          this.saveOrders(list, { action: 'rider_released', orderId: order.id });
        }
        try {
          localStorage.setItem('quickbite_order_status_sync', JSON.stringify({
            orderId: order?.id || orderId,
            action: 'rider_released',
            status: 'ready_for_pickup',
            lastReleasedAt: releaseTs,
            timestamp: Date.now()
          }));
        } catch {}
        if (this.syncBroadcastChannel) {
          try {
            this.syncBroadcastChannel.postMessage({
              type: 'order_status_updated',
              orderId: order?.id || orderId,
              status: 'ready_for_pickup',
              action: 'rider_released',
              lastReleasedAt: releaseTs,
              ...(order ? { order } : {}),
              timestamp: Date.now()
            });
          } catch {}
        }
        if (this.sharedBroadcastChannel && typeof this.sharedBroadcastChannel.send === 'function') {
          try {
            this.sharedBroadcastChannel.send({
              type: 'broadcast',
              event: 'order_status_updated',
              payload: { orderId: order?.id || orderId, status: 'ready_for_pickup', action: 'rider_released', lastReleasedAt: releaseTs }
            }).catch(() => {});
          } catch {}
        }
        return { success: true, order: res.order || order };
      }
      return { success: false, error: res?.error || 'Failed to release rider' };
    } catch (err) {
      console.error('[DataService] releaseRiderFromOrder error:', err);
      return { success: false, error: err?.message || 'Network error releasing rider' };
    }
  }

  async dropAssignedOrder(orderId, reason = 'Rider unable to pick up') {
    if (!orderId) return { success: false, error: 'Order ID is required' };
    const cleanId = String(orderId).replace(/^#/, '');
    const list = this.getOrders();
    const order = list.find(o => o && String(o.id).replace(/^#/, '') === cleanId);

    try {
      const res = await this._orderAction('rider_drop_order', { orderId: cleanId, reason });
      if (res && res.success) {
        const prevStatus = order?.status || 'ready_for_pickup';
        if (order) {
          const releaseTs = res.order?.address_details?.lastReleasedAt || Date.now();
          order.status = res.order?.status || 'ready_for_pickup';
          order.stepIndex = typeof res.order?.step_index === 'number' ? res.order.step_index : 2;
          order.statusLabel = res.order?.status_label || 'Ready to Dispatch';
          order.eta = res.order?.eta || '10 - 15 Minutes';
          order.assignedRiderPin = null;
          order.assignedRiderName = null;
          order.assignedRiderPhone = null;
          order.assignedRiderVehicle = null;
          order.riderAssignedAt = null;
          order.riderPickupStage = null;
          order.pickedUpAt = null;
          order.waitingStartedAt = null;
          order.riderWaitingAtDoorstep = false;
          order.lastReleasedAt = releaseTs;
          if (String(order.cancellationReason || '').includes('[DOORSTEP_WAIT]')) {
            order.cancellationReason = null;
          }
          if (Array.isArray(res.order?.dropped_rider_pins)) {
            order.droppedRiderPins = res.order.dropped_rider_pins;
          }
          delete order._optimisticTimestamp;
          delete order.pendingStatusSync;
          if (order.addressDetails) {
            delete order.addressDetails.riderPickupStage;
            delete order.addressDetails.riderAssignedAt;
            delete order.addressDetails.pickedUpAt;
            delete order.addressDetails.waitingStartedAt;
            order.addressDetails.riderWaitingAtDoorstep = false;
            order.addressDetails.lastReleasedAt = releaseTs;
          }
          if (order.address_details && typeof order.address_details === 'object') {
            delete order.address_details.riderPickupStage;
            delete order.address_details.riderAssignedAt;
            delete order.address_details.pickedUpAt;
            delete order.address_details.waitingStartedAt;
            order.address_details.riderWaitingAtDoorstep = false;
            order.address_details.lastReleasedAt = releaseTs;
          }
          this.saveOrders(list, { action: 'rider_dropped', orderId: order.id });
        }
        const syncPayload = {
          orderId: order?.id || orderId,
          action: 'rider_dropped',
          status: 'ready_for_pickup',
          prevStatus,
          statusLabel: order?.statusLabel || 'Ready to Dispatch',
          stepIndex: 2,
          eta: order?.eta || '10 - 15 Minutes',
          ...(order ? { order } : {}),
          timestamp: Date.now()
        };
        try {
          localStorage.setItem('quickbite_order_status_sync', JSON.stringify(syncPayload));
        } catch {}
        if (this.syncBroadcastChannel) {
          try {
            this.syncBroadcastChannel.postMessage({
              type: 'order_status_updated',
              ...syncPayload
            });
          } catch {}
        }
        if (this.sharedBroadcastChannel && typeof this.sharedBroadcastChannel.send === 'function') {
          try {
            this.sharedBroadcastChannel.send({
              type: 'broadcast',
              event: 'order_status_updated',
              payload: syncPayload
            }).catch(() => {});
          } catch {}
        }
        return { success: true, order: res.order || order };
      }
      return { success: false, error: res?.error || 'Failed to drop order' };
    } catch (err) {
      console.error('[DataService] dropAssignedOrder error:', err);
      return { success: false, error: err?.message || 'Network error dropping order' };
    }
  }

  // ========================================================
  // PERSONAL & OUTSIDE CORNERS HELPERS & API WRAPPERS
  // ========================================================
  sanitizeCornerImageUrl(url, fallback = '/savera-logo.png') {
    return sanitizeCornerImageUrl(url, fallback);
  }

  getMainCornerImage() {
    const s = typeof this.getSettings === 'function' ? this.getSettings() : {};
    const raw = this.mainCornerImageCache || s?.mainCornerImage || DEFAULT_SETTINGS.mainCornerImage || '/savera-logo.png';
    return sanitizeCornerImageUrl(raw, '/savera-logo.png');
  }

  async fetchPublicCorners(force = false) {
    if (typeof window === 'undefined') return this.getCorners();
    if (!force && this._lastCornersFetchAt && (Date.now() - this._lastCornersFetchAt < 60000) && Array.isArray(this.cornersCache)) {
      return this.cornersCache;
    }
    try {
      const url = `/api/admin-store?action=public_corners${force ? '&fresh=1' : ''}`;
      const res = await fetch(url, { cache: force ? 'no-store' : 'default' });
      if (!res.ok) return this.getCorners();
      const data = await res.json().catch(() => null);
      if (data && typeof data.mainCornerImage === 'string' && data.mainCornerImage.trim()) {
        this.mainCornerImageCache = sanitizeCornerImageUrl(data.mainCornerImage, '/savera-logo.png');
        try {
          if (this.settingsCache && typeof this.settingsCache === 'object') {
            this.settingsCache.mainCornerImage = this.mainCornerImageCache;
          }
          const cur = this.getSettings();
          if (cur && cur.mainCornerImage !== this.mainCornerImageCache) {
            cur.mainCornerImage = this.mainCornerImageCache;
            localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(cur));
          }
        } catch {}
      }
      if (data && Array.isArray(data.corners)) {
        this._lastCornersFetchAt = Date.now();
        return this.saveCornersCache(data.corners);
      }
    } catch {}
    return this.getCorners();
  }

  getCornerPricing() {
    if (Array.isArray(this.cornerPricingCache)) return this.cornerPricingCache;
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.CORNER_PRICING);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.cornerPricingCache = parsed;
          return parsed;
        }
      }
    } catch {}
    return [];
  }

  saveCornerPricingCache(rows = []) {
    const clean = Array.isArray(rows) ? rows : [];
    this.cornerPricingCache = clean;
    try {
      localStorage.setItem(STORAGE_KEYS.CORNER_PRICING, JSON.stringify(clean));
    } catch {}
    this.notifyChange('corner_pricing', clean);
    return clean;
  }

  _syncDishCornerPricingCache(dishObj, forceDelete = false) {
    if (!dishObj || !dishObj.id) return;
    const pricing = [...this.getCornerPricing()];
    const cid = dishObj.cornerId ? String(dishObj.cornerId).trim().toLowerCase() : null;
    const corner = cid ? this.getCornerById(cid) : null;
    const isOutside = !forceDelete && Boolean(cid && (!corner || corner.cornerType === 'outside') && (dishObj.cornerPrice !== undefined || dishObj.ownerMarkup !== undefined));
    const idx = pricing.findIndex(p => String(p?.dish_id || p?.dishId || '') === String(dishObj.id));

    if (!isOutside) {
      if (idx !== -1) {
        pricing.splice(idx, 1);
        this.saveCornerPricingCache(pricing);
      }
      return;
    }

    const cornerPrice = Math.max(0, Math.round(Number(dishObj.cornerPrice ?? dishObj.price ?? 0) || 0));
    const ownerMarkup = Math.max(0, Math.round(Number(dishObj.ownerMarkup ?? 0) || 0));
    const row = {
      dish_id: String(dishObj.id),
      corner_id: cid,
      corner_price: cornerPrice,
      owner_markup: ownerMarkup
    };
    if (idx !== -1) pricing[idx] = row;
    else pricing.push(row);
    this.saveCornerPricingCache(pricing);
  }

  async listCorners() {
    const res = await this._adminStoreAction('list_corners');
    if (res && Array.isArray(res.corners)) {
      this._lastCornersFetchAt = Date.now();
      this.saveCornersCache(res.corners);
    }
    if (res && Array.isArray(res.pricingRows)) {
      this.saveCornerPricingCache(res.pricingRows);
    }
    return {
      corners: this.getCorners(),
      pricingRows: this.getCornerPricing()
    };
  }

  async saveCorner(cornerPayload) {
    const res = await this._adminStoreAction('save_corner', { corner: cornerPayload });
    if (res && res.corner) {
      const norm = normalizeCornerRecord(res.corner);
      const list = this.getCorners().filter(c => c.id !== norm.id);
      list.push(norm);
      this._lastCornersFetchAt = Date.now();
      this.saveCornersCache(list);
      try {
        const curSettings = this.getSettings();
        const nextMap = (curSettings.cornerPrepTimes && typeof curSettings.cornerPrepTimes === 'object')
          ? { ...curSettings.cornerPrepTimes }
          : {};
        if (norm.prepMinMins !== null && norm.prepMinMins !== undefined) {
          nextMap[norm.id] = { minMins: norm.prepMinMins, maxMins: norm.prepMaxMins ?? norm.prepMinMins };
        } else {
          delete nextMap[norm.id];
        }
        curSettings.cornerPrepTimes = nextMap;
        this.settingsCache = curSettings;
        localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(curSettings));
      } catch {}
    }
    return res;
  }

  async deleteCorner(cornerId) {
    const cleanCid = String(cornerId || '').trim().toLowerCase();
    const res = await this._adminStoreAction('delete_corner', { id: cleanCid });
    const nextCorners = this.getCorners().filter(c => c.id !== cleanCid);
    this._lastCornersFetchAt = Date.now();
    this.saveCornersCache(nextCorners);
    try {
      const curSettings = this.getSettings();
      if (curSettings.cornerPrepTimes && typeof curSettings.cornerPrepTimes === 'object' && cleanCid in curSettings.cornerPrepTimes) {
        const nextMap = { ...curSettings.cornerPrepTimes };
        delete nextMap[cleanCid];
        curSettings.cornerPrepTimes = nextMap;
        this.settingsCache = curSettings;
        localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(curSettings));
      }
    } catch {}
    const cats = this.getCategories();
    let catsChanged = false;
    cats.forEach(c => {
      if (c && c.cornerId === cleanCid) {
        c.cornerId = null;
        catsChanged = true;
      }
    });
    if (catsChanged) this.saveCategories(cats);
    const dishes = this.getDishes();
    let dishesChanged = false;
    dishes.forEach(d => {
      if (d && d.cornerId === cleanCid) {
        d.cornerId = null;
        dishesChanged = true;
      }
    });
    if (dishesChanged) this.saveDishes(dishes);
    return res;
  }

  async saveCornerItemCuts(items = []) {
    const res = await this._adminStoreAction('save_corner_item_cuts', { items });
    if (res && Array.isArray(res.items)) {
      const dishes = this.getDishes();
      const pricing = [...this.getCornerPricing()];
      let dishesChanged = false;
      for (const updated of res.items) {
        const dIdx = dishes.findIndex(d => d.id === updated.dish_id);
        if (dIdx !== -1) {
          dishes[dIdx].price = updated.customer_price;
          dishes[dIdx].cornerPrice = updated.corner_price;
          dishes[dIdx].ownerMarkup = updated.owner_markup;
          if (updated.portion_variants !== undefined || updated.portionVariants !== undefined) {
            const nextVariants = updated.portion_variants ?? updated.portionVariants;
            dishes[dIdx].portionVariants = nextVariants;
            dishes[dIdx].portion_variants = nextVariants;
          }
          dishesChanged = true;
        }
        const pIdx = pricing.findIndex(p => (p.dish_id || p.dishId) === updated.dish_id);
        const pRow = {
          dish_id: updated.dish_id,
          corner_id: updated.corner_id,
          corner_price: updated.corner_price,
          owner_markup: updated.owner_markup
        };
        if (pIdx !== -1) pricing[pIdx] = pRow;
        else pricing.push(pRow);
      }
      if (dishesChanged) this.saveDishes(dishes);
      this.saveCornerPricingCache(pricing);
    }
    return res;
  }

  async listCornerPayouts() {
    return await this._adminStoreAction('list_corner_payouts');
  }

  async markCornerPaid({ cornerId, softwareFee, payoutRef = '', note = '' } = {}) {
    return await this._adminStoreAction('mark_corner_paid', {
      cornerId,
      ...(softwareFee !== undefined && softwareFee !== null ? { softwareFee } : {}),
      payoutRef,
      note
    });
  }

  async getCornerPortalData(cornerId = null) {
    return await this._adminStoreAction('corner_get_portal_data', cornerId ? { cornerId } : {});
  }

  async toggleCornerOpen(cornerId, isOpen) {
    return await this._adminStoreAction('corner_toggle_open', {
      ...(cornerId ? { cornerId } : {}),
      isOpen: Boolean(isOpen)
    });
  }

  async toggleCornerDishStock(cornerId, dishId, mode = 'today', portionKey = null) {
    return await this._adminStoreAction('corner_toggle_stock', {
      ...(cornerId ? { cornerId } : {}),
      id: dishId,
      mode,
      ...(portionKey ? { portionKey } : {})
    });
  }

  async cornerOrderAction({ cornerId = null, orderId, cornerStatus, prepMins = null, reason = '' } = {}) {
    return await this._orderAction('corner_order_action', {
      ...(cornerId ? { cornerId } : {}),
      orderId,
      cornerStatus,
      ...(prepMins !== undefined && prepMins !== null && prepMins !== '' ? { prepMins: Number(prepMins) } : {}),
      ...(reason ? { reason: String(reason).trim() } : {})
    });
  }

  getCorners() {
    if (Array.isArray(this.cornersCache)) {
      return this.cornersCache;
    }
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.CORNERS);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const cfgMap = typeof this.getSettings === 'function' ? this.getSettings()?.cornerDistanceConfigs : null;
          this.cornersCache = applyCornerDistanceConfigsMap(parsed, cfgMap)
            .map(c => normalizeCornerRecord(c))
            .filter(Boolean)
            .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name));
          return this.cornersCache;
        }
      }
    } catch {}
    return [];
  }

  getCornersMap() {
    const map = new Map();
    for (const c of this.getCorners()) {
      if (c && c.id) map.set(c.id, c);
    }
    return map;
  }

  saveCornersCache(corners) {
    const normalized = Array.isArray(corners)
      ? corners.map(c => normalizeCornerRecord(c)).filter(Boolean)
        .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name))
      : [];
    this.cornersCache = normalized;
    try {
      localStorage.setItem(STORAGE_KEYS.CORNERS, JSON.stringify(normalized));
    } catch {}
    this.notifyChange('corners', { corners: normalized });
    return normalized;
  }

  getCornerById(cornerId) {
    if (!cornerId) return null;
    const clean = String(cornerId).trim().toLowerCase();
    return this.getCorners().find(c => c.id === clean) || null;
  }

  getKitchenEnabledCorners() {
    return this.getCorners().filter(c => c.isEnabledByKitchen !== false);
  }

  isAnyCornerEnabledForStorefront() {
    return this.getKitchenEnabledCorners().length > 0;
  }

  calculateCartCheckoutPreview({ items = [], activePromo = null, customerCoords = null } = {}) {
    const dishes = this.getDishes();
    const settings = this.getSettings();
    const cornersMap = this.getCornersMap();
    const pricingList = this.getCornerPricing();
    const pricingMap = new Map();
    for (const pr of (Array.isArray(pricingList) ? pricingList : [])) {
      const pDishId = String(pr?.dish_id || pr?.dishId || '').trim();
      if (pDishId) pricingMap.set(pDishId, pr);
    }

    const verifiedItems = (Array.isArray(items) ? items : []).map(item => {
      const resolved = this._resolveCatalogOrderItem(item, dishes, cornersMap, pricingMap);
      return {
        id: resolved.id,
        name: resolved.name,
        price: resolved.price,
        quantity: resolved.quantity,
        total: resolved.total,
        ...(resolved.portionSel?.portion ? { portion: resolved.portionSel.portion.key, portionLabel: resolved.portionSel.portion.label } : {}),
        ...(resolved.cornerId ? { cornerId: resolved.cornerId, cornerName: resolved.corner?.name || resolved.cornerId, cornerType: resolved.cornerType } : {}),
        ...(resolved.cornerType === 'outside' ? { cornerPrice: resolved.cornerPrice, ownerMarkup: resolved.ownerMarkup } : {})
      };
    });

    const roadDist = customerCoords && Number.isFinite(Number(customerCoords.lat)) && Number.isFinite(Number(customerCoords.lng))
      ? computeRoadDistanceKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, customerCoords.lat, customerCoords.lng)
      : null;

    return evaluateCornerAwareCheckout({
      verifiedItems,
      cornersMap,
      storeSettings: {
        ...settings,
        payoutConfig: this.getPayoutConfig()
      },
      activePromo,
      roadDistFromAnchor: roadDist,
      customerCoords
    });
  }

  _normalizeCodPhone(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : '';
  }

  getCodBlocks() {
    if (this.portalType !== 'admin' && this.portalType !== 'owner' && !this.isStaffAuthorized()) {
      return [];
    }
    if (Array.isArray(this.codBlocksCache)) {
      return this.codBlocksCache;
    }
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEYS.COD_BLOCKS) : null;
      const parsed = raw ? JSON.parse(raw) : [];
      this.codBlocksCache = Array.isArray(parsed) ? parsed : [];
      return this.codBlocksCache;
    } catch {
      return [];
    }
  }

  saveCodBlocks(blocks, eventDetail = {}) {
    const clean = Array.isArray(blocks) ? blocks.filter(Boolean) : [];
    this.codBlocksCache = clean;
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(STORAGE_KEYS.COD_BLOCKS, JSON.stringify(clean));
      } catch {}
    }
    this.notifyChange('cod_blocks', { blocks: clean, ...eventDetail });
    return clean;
  }

  isCustomerCodBlocked({ phone = '', userId = '' } = {}) {
    const cleanPhone = this._normalizeCodPhone(phone);
    const cleanUid = String(userId || '').trim();
    if (!cleanPhone && !cleanUid) return null;
    const list = this.getCodBlocks();
    return list.find(b => {
      if (!b || b.isActive === false) return false;
      const bPhone = this._normalizeCodPhone(b.phone || b.blockKey || '');
      const bUid = String(b.userId || '').trim();
      if (cleanPhone && bPhone && bPhone === cleanPhone) return true;
      if (cleanUid && bUid && bUid === cleanUid) return true;
      if (cleanUid && b.blockKey === `uid:${cleanUid}`) return true;
      return false;
    }) || null;
  }

  async syncCodBlocksFromSupabase(force = false) {
    if (this.portalType !== 'admin' && this.portalType !== 'owner') return [];
    if (!this.isStaffAuthorized()) return this.getCodBlocks();
    if (!force && Date.now() - this._lastCodBlocksSyncTime < 30000 && Array.isArray(this.codBlocksCache)) {
      return this.codBlocksCache;
    }
    if (this._isSyncingCodBlocks) return this._isSyncingCodBlocks;

    this._isSyncingCodBlocks = (async () => {
      try {
        const res = await this._adminStoreAction('list_cod_blocks');
        if (res && res.success && Array.isArray(res.blocks)) {
          this._lastCodBlocksSyncTime = Date.now();
          return this.saveCodBlocks(res.blocks, { action: 'synced' });
        }
        return this.getCodBlocks();
      } catch (err) {
        console.warn('[DataService] syncCodBlocksFromSupabase warning:', err?.message || err);
        return this.getCodBlocks();
      }
    })().finally(() => {
      this._isSyncingCodBlocks = null;
    });

    return this._isSyncingCodBlocks;
  }

  async blockCustomerCod({ phone = '', userId = '', customerName = '', orderId = '', reason = '' } = {}) {
    const res = await this._adminStoreAction('block_customer_cod', {
      phone,
      userId,
      customerName,
      orderId,
      reason
    });
    if (res && res.success && res.block) {
      const current = this.getCodBlocks().filter(b => b && b.blockKey !== res.block.blockKey);
      this.saveCodBlocks([res.block, ...current], { action: 'blocked', block: res.block });
      try {
        this._ensureBroadcastSubscribedAndSend('cod_blocks_updated', {
          action: 'blocked',
          block: res.block,
          timestamp: Date.now()
        }).catch(() => {});
      } catch {}
      return { success: true, block: res.block };
    }
    throw new Error(res?.error || 'Could not block COD for this customer');
  }

  async unblockCustomerCod({ blockKey = '', phone = '', userId = '' } = {}) {
    const cleanPhone = this._normalizeCodPhone(phone);
    const cleanUid = String(userId || '').trim();
    const res = await this._adminStoreAction('unblock_customer_cod', {
      blockKey,
      phone: cleanPhone || phone,
      userId: cleanUid
    });
    if (res && res.success) {
      const remaining = this.getCodBlocks().filter(b => {
        if (!b) return false;
        if (blockKey && b.blockKey === blockKey) return false;
        const bPhone = this._normalizeCodPhone(b.phone || b.blockKey || '');
        if (cleanPhone && bPhone && bPhone === cleanPhone) return false;
        if (cleanUid && (b.userId === cleanUid || b.blockKey === `uid:${cleanUid}`)) return false;
        return true;
      });
      this.saveCodBlocks(remaining, { action: 'unblocked', blockKey, phone: cleanPhone, userId: cleanUid });
      try {
        this._ensureBroadcastSubscribedAndSend('cod_blocks_updated', {
          action: 'unblocked',
          blockKey,
          phone: cleanPhone,
          userId: cleanUid,
          timestamp: Date.now()
        }).catch(() => {});
      } catch {}
      return { success: true, updatedCount: res.updatedCount || 0 };
    }
    throw new Error(res?.error || 'Could not unblock COD for this customer');
  }

  async checkCustomerCodEligibility({ phone = '', userId = '', lat = null, lng = null, items = null } = {}) {
    const cleanItems = Array.isArray(items) && items.length > 0
      ? items.map(it => {
          const dish = (it?.id && typeof this.getDishById === 'function') ? this.getDishById(it.id) : null;
          const cid = it?.cornerId ?? it?.corner_id ?? dish?.cornerId ?? dish?.corner_id ?? null;
          return {
            id: it?.id || dish?.id || null,
            name: it?.name || dish?.name || '',
            ...(cid ? { cornerId: String(cid).trim().toLowerCase() } : {})
          };
        })
      : [];
    const hasCoords = lat !== null && lng !== null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && (Number(lat) !== 0 || Number(lng) !== 0);
    const localDistCheck = hasCoords ? this.checkDeliveryAvailability(Number(lat), Number(lng), cleanItems) : null;
    try {
      const res = await this._orderAction('check_cod_eligibility', {
        phone,
        userId,
        ...(hasCoords ? { lat: Number(lat), lng: Number(lng) } : {}),
        ...(cleanItems.length > 0 ? { items: cleanItems } : {})
      });
      const serverCodEnabled = res?.codEnabled !== false && res?.codDisabledGlobal !== true;
      return {
        success: true,
        codBlocked: Boolean(res?.codBlocked),
        codDisabledGlobal: Boolean(res?.codDisabledGlobal || !serverCodEnabled),
        codEnabled: serverCodEnabled,
        codDisabledByDistance: res?.codDisabledByDistance !== undefined
          ? Boolean(res.codDisabledByDistance)
          : Boolean(localDistCheck?.codDisabledByDistance),
        codMaxDistanceKm: res?.codMaxDistanceKm ?? localDistCheck?.codMaxDistanceKm ?? null,
        codDistanceKm: res?.codDistanceKm ?? localDistCheck?.distanceKm ?? null,
        codDistanceOriginType: res?.codDistanceOriginType ?? localDistCheck?.distanceOriginType ?? 'kitchen',
        codDistanceOriginName: res?.codDistanceOriginName ?? localDistCheck?.distanceOriginName ?? 'Savera Main Kitchen',
        codDistanceReason: res?.codDistanceReason ?? null,
        reason: res?.reason || null
      };
    } catch (err) {
      console.warn('[DataService] checkCustomerCodEligibility warning:', err?.message || err);
      const localCodEnabled = this.isCodEnabled();
      return {
        success: false,
        codBlocked: false,
        codDisabledGlobal: !localCodEnabled,
        codEnabled: localCodEnabled,
        codDisabledByDistance: Boolean(localDistCheck?.codDisabledByDistance),
        codMaxDistanceKm: localDistCheck?.codMaxDistanceKm ?? null,
        codDistanceKm: localDistCheck?.distanceKm ?? null,
        codDistanceOriginType: localDistCheck?.distanceOriginType ?? 'kitchen',
        codDistanceOriginName: localDistCheck?.distanceOriginName ?? 'Savera Main Kitchen',
        codDistanceReason: localDistCheck?.codDisabledByDistance
          ? `Cash on Delivery is available only within ${localDistCheck.codMaxDistanceKm} km. Your address is ${localDistCheck.distanceKm} km away.`
          : null,
        reason: null
      };
    }
  }

  async staffReturnOrderToKitchen(orderId, {
    reason = 'Returned to kitchen by staff on rider call',
    blockCod = false,
    blockCodReason = '',
    customerPhone = '',
    userId = '',
    customerName = ''
  } = {}) {
    if (!orderId) throw new Error('Order ID is required');
    const cleanTarget = String(orderId).trim().replace(/^#/, '');
    const res = await this._orderAction('return_to_kitchen', {
      orderId,
      reason,
      blockCod: Boolean(blockCod),
      blockCodReason,
      customerPhone,
      userId,
      customerName
    });
    if (!res || !res.success) {
      throw new Error(res?.error || 'Failed to mark order as Returned to Kitchen');
    }

    const list = this.getOrders();
    const idx = list.findIndex(o => o && String(o.id || '').trim().replace(/^#/, '') === cleanTarget);
    const nowTs = res.order?.delivered_at || Date.now();
    if (idx !== -1) {
      const ord = list[idx];
      const prevStatus = ord.status;
      ord.status = 'undelivered';
      ord.stepIndex = 4;
      ord.statusLabel = 'Undelivered (Returned to Kitchen)';
      ord.eta = 'Returned to Kitchen';
      ord.undeliveredAt = nowTs;
      ord.deliveredAt = nowTs;
      ord.returnToKitchen = true;
      ord.cashCollected = 0;
      ord.cash_collected = 0;
      ord.riderWaitingAtDoorstep = false;
      delete ord.waitingStartedAt;
      ord.undeliveredReason = reason;
      ord.cancellationReason = reason;
      ord._optimisticTimestamp = Date.now();
      this.saveOrders(list, {
        action: 'status_updated',
        orderId: ord.id,
        order: ord,
        prevStatus,
        source: this.portalType || 'admin',
        timestamp: Date.now()
      });
      try {
        localStorage.setItem('quickbite_order_status_sync', JSON.stringify({
          orderId: ord.id,
          status: 'undelivered',
          prevStatus,
          statusLabel: ord.statusLabel,
          stepIndex: 4,
          eta: ord.eta,
          order: ord,
          source: this.portalType || 'admin',
          timestamp: Date.now()
        }));
      } catch {}
      try {
        this._ensureBroadcastSubscribedAndSend('order_status_updated', {
          orderId: ord.id,
          status: 'undelivered',
          prevStatus,
          statusLabel: ord.statusLabel,
          stepIndex: 4,
          eta: ord.eta,
          order: ord,
          source: this.portalType || 'admin',
          timestamp: Date.now()
        }).catch(() => {});
      } catch {}
    }

    if (res.codBlocked && res.codBlock) {
      const currentBlocks = this.getCodBlocks().filter(b => b && b.blockKey !== res.codBlock.blockKey);
      this.saveCodBlocks([res.codBlock, ...currentBlocks], { action: 'blocked', block: res.codBlock });
      try {
        this._ensureBroadcastSubscribedAndSend('cod_blocks_updated', {
          action: 'blocked',
          block: res.codBlock,
          timestamp: Date.now()
        }).catch(() => {});
      } catch {}
    }

    return {
      success: true,
      order: res.order,
      codBlocked: Boolean(res.codBlocked),
      codBlock: res.codBlock || null,
      codBlockError: res.codBlockError || null
    };
  }
}

export const dataService = new QuickBiteDataService();

/**
 * Standardized order ID display formatter
 * Normalizes verbose internal/test order IDs (e.g. QB-TEST-FEE-1793732896403)
 * into clean, compact 4-digit codes matching the bag pickup tag (e.g. #QB-6403).
 */
export function formatDisplayOrderId(orderId, pickupCode) {
  if (!orderId) return '#QB-0000';
  const str = String(orderId).trim();
  const simpleMatch = str.match(/^#?QB-(\d{4})$/i);
  if (simpleMatch) {
    return `#QB-${simpleMatch[1]}`;
  }
  if (pickupCode) {
    const cleanPickup = String(pickupCode).replace(/\D/g, '');
    if (cleanPickup.length >= 4) {
      return `#QB-${cleanPickup.slice(-4)}`;
    }
  }
  const digits = str.replace(/\D/g, '');
  if (digits.length >= 4) {
    return `#QB-${digits.slice(-4)}`;
  }
  return str.startsWith('#') ? str : `#${str}`;
}

dataService.formatDisplayOrderId = formatDisplayOrderId;
dataService.getShiftStartTimeMs = getShiftStartTimeMs;

export function getKitchenPrepTimeRange(settings = null) {
  return normalizeKitchenPrepRange(settings);
}

export function computeEstimatedDeliveryEta(routeOrDistKm = null, settings = null, prepRangeOverride = null) {
  const prep = (prepRangeOverride && typeof prepRangeOverride === 'object' && prepRangeOverride.minMins !== null && prepRangeOverride.minMins !== undefined && Number.isFinite(Number(prepRangeOverride.minMins)))
    ? formatPrepTimeLabels(prepRangeOverride.minMins, prepRangeOverride.maxMins)
    : getKitchenPrepTimeRange(settings);
  let rideMinMins = 5;
  let rideMaxMins = 8;

  if (routeOrDistKm && typeof routeOrDistKm === 'object') {
    const dur = Number(routeOrDistKm.durationMins ?? routeOrDistKm.duration_mins);
    const distKm = Number(routeOrDistKm.distanceKm ?? routeOrDistKm.distance_km);
    if (Number.isFinite(dur) && dur > 0) {
      rideMinMins = Math.max(2, Math.round(dur));
      rideMaxMins = rideMinMins;
    } else if (Number.isFinite(distKm) && distKm >= 0) {
      rideMinMins = distKm <= 1.2 ? 4 : Math.max(3, Math.round(distKm * 2.8));
      rideMaxMins = rideMinMins;
    }
  } else if (routeOrDistKm !== null && routeOrDistKm !== undefined && routeOrDistKm !== '') {
    const distKm = Number(routeOrDistKm);
    if (Number.isFinite(distKm) && distKm >= 0) {
      rideMinMins = distKm <= 1.2 ? 4 : Math.max(3, Math.round(distKm * 2.8));
      rideMaxMins = rideMinMins;
    }
  }

  const totalMinMins = prep.minMins + rideMinMins;
  const totalMaxMins = Math.max(totalMinMins, prep.maxMins + rideMaxMins);
  const totalLabels = formatPrepTimeLabels(totalMinMins, totalMaxMins);
  const rideLabel = rideMinMins === rideMaxMins ? `~${rideMinMins} mins` : `${rideMinMins}–${rideMaxMins} mins`;

  return {
    prepMinMins: prep.minMins,
    prepMaxMins: prep.maxMins,
    prepLabel: prep.shortLabel,
    prepSource: prepRangeOverride?.source || 'main_hours',
    rideMinMins,
    rideMaxMins,
    rideLabel,
    totalMinMins,
    totalMaxMins,
    shortLabel: totalLabels.shortLabel,
    longLabel: totalLabels.longLabel
  };
}

dataService.getKitchenPrepTimeRange = function (settingsOverride = null) {
  return getKitchenPrepTimeRange(settingsOverride || this.getSettings());
};
dataService.parseDishPrepTimeRange = parseDishPrepTimeRange;
dataService.resolveCornerPrepTimeRange = resolveCornerPrepTimeRange;
dataService.computeBagPrepTimeRange = function (items = null, dishesOverride = null, cornersOverride = null, settingsOverride = null, activeCornerId = '') {
  return computeBagPrepTimeRange(
    Array.isArray(items) ? items : [],
    dishesOverride || this.getDishes(),
    cornersOverride || this.getCorners(),
    settingsOverride || this.getSettings(),
    activeCornerId
  );
};
dataService.computeEstimatedDeliveryEta = function (routeOrDistKm = null, settingsOverride = null, prepRangeOverride = null) {
  return computeEstimatedDeliveryEta(routeOrDistKm, settingsOverride || this.getSettings(), prepRangeOverride);
};

