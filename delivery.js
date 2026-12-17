import QRCode from 'qrcode';
/**
 * QuickBite Delivery Boy Portal Logic
 * Real-time pickup & drop locations, turn-by-turn navigation guide,
 * and high-visibility Cash on Delivery (COD) tracking.
 */

import confetti from 'canvas-confetti';
import { dataService, DOORSTEP_WAIT_SECONDS, RESTAURANT_COORDINATES, DEFAULT_RIDERS, DEFAULT_RIDER_AVATAR_URL, resolveRiderAvatarUrl, extractPhoneFromOrder, cleanDeliveryAddress, formatDisplayOrderId, getShiftStartTimeMs, normalizeComboItems, resolveOrderDirectPickupStops } from './dataService.js';
import {
  playNotificationSound,
  sendSystemNotification,
  flashTabTitle,
  requestSystemNotificationPermission,
  getSystemNotificationPermission,
  updateAppBadge,
  showSamsungToast,
  setSoundEnabled,
  isSoundEnabled,
  unlockAudioContext,
  isAudioAutoplayBlocked
} from './notificationService.js';
import { createBackNavigationManager } from './navigationBackService.js';
import {
  escapeHtml,
  sanitizeUrl,
  sanitizePhone,
  isStaffSessionActive,
  setStaffSessionActive,
  clearStaffSession,
  verifyStaffPin,
  ensureAdminToken,
  markPortalAppBooted
} from './securityUtils.js';
import { initIosPasscodeLock } from './passcodeLockService.js';
import { requestWakeLock, releaseWakeLock } from './wakeLockService.js';
import './pwa.css';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

// Fix Leaflet marker icons in Vite bundler
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png',
  iconUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
  shadowUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png',
});

// Fixed Kitchen Info
const KITCHEN_INFO = {
  name: 'Savera Paradise Central Kitchen',
  hub: 'Ramanagara Hub',
  address: 'Aga complex, Railway Station Road, opp. to UCO BANK, Mandipet, Agrahar, Ramanagara, Karnataka 562159',
  phone: '+91 98450 12345',
  pickupInstructions: 'Collect from Counter 1 • Verify hot bag seal',
  lat: RESTAURANT_COORDINATES.lat,
  lng: RESTAURANT_COORDINATES.lng
};

function getOrderPickupTargets(order) {
  const mainTarget = {
    isOutsideCorner: false,
    cornerId: null,
    name: KITCHEN_INFO.name,
    address: KITCHEN_INFO.address,
    lat: RESTAURANT_COORDINATES.lat,
    lng: RESTAURANT_COORDINATES.lng
  };
  if (!order) return [mainTarget];
  const pickupType = String(order?.pickupLocationType || order?.pickup_location_type || 'savera_main');
  const accounting = order?.addressDetails?.cornerAccounting || order?.address_details?.cornerAccounting;
  const resolved = resolveOrderDirectPickupStops(order);
  const pickupLocationType = resolved.pickupLocationType || pickupType;
  let directCornerIds = Array.isArray(resolved.directCornerIds) ? [...resolved.directCornerIds] : [];
  if (directCornerIds.length === 0 && (pickupType === 'outside_corner' || pickupType === 'multi_corner') && accounting && typeof accounting === 'object') {
    directCornerIds = Object.keys(accounting).filter((cId) => {
      if (!cId || cId === 'savera_main' || cId === 'main') return false;
      const entry = accounting[cId];
      const mode = String(entry?.pickupMode || entry?.pickup_mode || '');
      return !mode || mode === 'rider_direct';
    });
  }
  const includesMainKitchen = resolved.includesMainKitchen;
  if (pickupLocationType === 'savera_main' && directCornerIds.length === 0) {
    return [mainTarget];
  }

  const targets = [];
  if (typeof dataService.getCornerById === 'function') {
    for (const cid of directCornerIds) {
      const corner = dataService.getCornerById(cid);
      if (!corner) continue;
      const cLat = Number(corner.lat);
      const cLng = Number(corner.lng);
      const hasCornerCoords = Number.isFinite(cLat) && Number.isFinite(cLng) && !(cLat === 0 && cLng === 0);
      targets.push({
        isOutsideCorner: true,
        cornerId: cid,
        name: corner.name || cid || 'Partner Corner',
        address: corner.addressLabel || corner.address || 'Partner Corner Shop',
        lat: hasCornerCoords ? cLat : RESTAURANT_COORDINATES.lat,
        lng: hasCornerCoords ? cLng : RESTAURANT_COORDINATES.lng
      });
    }
  }
  if (includesMainKitchen || targets.length === 0) {
    targets.push(mainTarget);
  }
  return targets;
}

function getOrderPickupTarget(order) {
  return getNearestOrderPickupTarget(order, arguments[1] || null);
}

function getNearestOrderPickupTarget(order, riderCoords = null) {
  const targets = getOrderPickupTargets(order);
  if (targets.length <= 1 || !riderCoords || !Number.isFinite(Number(riderCoords.lat)) || !Number.isFinite(Number(riderCoords.lng))) {
    return targets[0];
  }
  const rLat = Number(riderCoords.lat);
  const rLng = Number(riderCoords.lng);
  if (rLat === 0 && rLng === 0) return targets[0];
  let best = targets[0];
  let bestDist = Infinity;
  for (const t of targets) {
    const dLat = (t.lat - rLat) * (Math.PI / 180);
    const dLng = (t.lng - rLng) * (Math.PI / 180);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(rLat * Math.PI / 180) * Math.cos(t.lat * Math.PI / 180) *
      Math.sin(dLng / 2) * Math.sin(dLng / 2);
    const dist = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    if (dist < bestDist) {
      bestDist = dist;
      best = t;
    }
  }
  return best;
}

function renderRiderCornerStatusChips(order) {
  const cs = order?.cornerStatuses || order?.corner_statuses || order?.addressDetails?.cornerStatuses;
  if (!cs || typeof cs !== 'object') return '';
  const entries = Object.entries(cs);
  if (entries.length === 0) return '';
  return entries.map(([key, slot]) => {
    const st = String(slot?.status || 'pending').toLowerCase();
    const label = key === 'main' ? 'Savera Main' : (slot?.cornerName || key);
    const prepSuffix = slot?.prepMins ? ` • ${Number(slot.prepMins)}m` : '';
    let badgeText = `⏳ Waiting`;
    let style = 'background:#FEF3C7; color:#92400E; border:1px solid #FDE68A;';
    if (st === 'ready' || st === 'handed_over') {
      badgeText = key === 'main' ? '✅ Main Ready' : (st === 'handed_over' ? '✅ Handed Over' : '✅ Ready');
      style = 'background:#DCFCE7; color:#166534; border:1px solid #86EFAC;';
    } else if (st === 'rejected') {
      badgeText = '❌ Rejected';
      style = 'background:#FEE2E2; color:#991B1B; border:1px solid #FCA5A5;';
    } else if (st === 'cooking') {
      badgeText = `🔥 Preparing${prepSuffix}`;
      style = 'background:#DBEAFE; color:#1E40AF; border:1px solid #93C5FD;';
    } else if (st === 'accepted') {
      badgeText = `👍 Accepted${prepSuffix}`;
      style = 'background:#E0F2FE; color:#075985; border:1px solid #7DD3FC;';
    }
    return `<span class="row-prep-badge" style="${style}">${escapeHtml(label)}: ${escapeHtml(badgeText)}</span>`;
  }).join('');
}

const initDeliveryApp = () => {
  // Navigation Back Stack Controller (Single-step back navigation)
  const backNav = createBackNavigationManager('delivery');

  function syncNativeRestaurantBaseUrl() {
    try {
      if (
        typeof window !== 'undefined' &&
        window.AndroidNative &&
        typeof window.AndroidNative.setRestaurantBaseUrl === 'function' &&
        typeof window.location?.origin === 'string' &&
        window.location.origin.startsWith('https://')
      ) {
        window.AndroidNative.setRestaurantBaseUrl(window.location.origin);
      }
    } catch {}
  }

  let _lastProactiveTokenRefreshAttemptAt = 0;
  async function maybeProactivelyRefreshRiderToken() {
    try {
      if (!isStaffSessionActive('rider')) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      const now = Date.now();
      if (now - _lastProactiveTokenRefreshAttemptAt < 30 * 60 * 1000) return;
      const tok = (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('quickbite_rider_token') : null)
        || (typeof localStorage !== 'undefined' ? localStorage.getItem('quickbite_rider_token') : null);
      if (!tok || !tok.includes('.')) return;
      const parts = tok.split('.');
      if (parts.length !== 2) return;
      const base64 = parts[0].replace(/-/g, '+').replace(/_/g, '/');
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
      const payload = JSON.parse(decodeURIComponent(atob(padded).split('').map(c => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)).join('')));
      const exp = Number(payload?.exp || 0);
      const iat = Number(payload?.iat || 0);
      // Only proactively refresh full-length (12h) shift tokens when < 4h remain so background service stays authenticated
      if (exp > now && (exp - iat) >= 6 * 60 * 60 * 1000 && (exp - now) < 4 * 60 * 60 * 1000) {
        _lastProactiveTokenRefreshAttemptAt = now;
        await ensureAdminToken('rider', true);
      }
    } catch {}
  }

  // ========================================================
  // STATE
  // ========================================================
  const RIDER_TAB_STORAGE_KEY = 'quickbite_rider_active_tab';
  function getPersistedRiderTab() {
    try {
      const saved = sessionStorage.getItem(RIDER_TAB_STORAGE_KEY);
      return (saved === 'ready' || saved === 'active' || saved === 'delivered' || saved === 'earnings') ? saved : null;
    } catch {
      return null;
    }
  }
  function persistRiderTab(tab) {
    try {
      if (tab) sessionStorage.setItem(RIDER_TAB_STORAGE_KEY, tab);
    } catch {}
  }

  let activeTab = getPersistedRiderTab() || 'ready'; // 'ready' (Kitchen), 'active' (Transit), 'delivered' (Done), 'earnings' (Payouts)
  let isDutyOn = typeof localStorage !== 'undefined' ? (localStorage.getItem('quickbite_rider_duty_on') !== 'false') : true;
  let activeConfirmOrder = null;
  let pendingBagOrder = null;
  const DOORSTEP_UPI_ENABLED = true; // Enabled for dynamic PhonePe / UPI QR collection at customer doorstep
  let currentDoorstepPaymentMode = 'cash';
  const miniMapInstances = new Map();
  let isRiderAlarmRinging = false;
  let riderAlarmInterval = null;
  let riderNoRiderReRingInterval = null;
  const ringingParcelsQueue = [];
  const knownDeliveryIds = new Set();
  let currentAlertHealthMode = null;
  let lastNativeTripPayloadJson = null;
  let pendingWebsiteUpdateBuildId = null;
  let isCheckingWebsiteUpdate = false;
  let lastWebsiteUpdateCheckAt = 0;
  let isReloadingForUpdate = false;

  // Rider Live GPS Coordinates (Default to Crispy Chicken Central Hub until phone GPS fix)
  const RIDER_GPS_STORAGE_KEY = 'quickbite_rider_gps_state';
  const riderLiveLocation = {
    lat: RESTAURANT_COORDINATES.lat,
    lng: RESTAURANT_COORDINATES.lng,
    accuracy: 25,
    hasGps: false,
    lastUpdated: 0
  };

  function persistRiderGpsState() {
    try {
      if (typeof localStorage !== 'undefined' && riderLiveLocation.hasGps) {
        localStorage.setItem(RIDER_GPS_STORAGE_KEY, JSON.stringify({
          lat: riderLiveLocation.lat,
          lng: riderLiveLocation.lng,
          accuracy: riderLiveLocation.accuracy,
          hasGps: true,
          lastUpdated: riderLiveLocation.lastUpdated || Date.now()
        }));
      }
    } catch {}
  }

  function clearPersistedRiderGpsState() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(RIDER_GPS_STORAGE_KEY);
      }
    } catch {}
  }

  function restoreRiderGpsState() {
    try {
      if (typeof localStorage === 'undefined') return false;
      const raw = localStorage.getItem(RIDER_GPS_STORAGE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.hasGps && Number.isFinite(Number(parsed.lat)) && Number.isFinite(Number(parsed.lng))) {
        const savedTime = Number(parsed.lastUpdated) || 0;
        const isFresh = (Date.now() - savedTime) <= 30 * 60 * 1000; // 30-minute freshness safeguard
        if (isFresh) {
          riderLiveLocation.lat = Number(parsed.lat);
          riderLiveLocation.lng = Number(parsed.lng);
          riderLiveLocation.accuracy = Math.round(Number(parsed.accuracy) || 15);
          riderLiveLocation.hasGps = true;
          // Keep restored fix valid while background watchPosition acquires a fresh satellite lock
          riderLiveLocation.lastUpdated = Date.now();
          return true;
        }
      }
    } catch {}
    return false;
  }

  // ========================================================
  // ALL DOM ELEMENTS (DECLARED FIRST TO PREVENT TDZ ERRORS)
  // ========================================================
  // Passcode & Lock
  const riderLockOverlay = document.getElementById('rider-lock-overlay');
  const btnRiderLogout = document.getElementById('btn-rider-logout');

  // Active Profile
  const riderNameDisplay = document.getElementById('rider-name-display');
  const riderPinBadge = document.getElementById('rider-pin-badge');
  const riderPhoneDisplay = document.getElementById('rider-phone-display');
  const riderVehicleTag = document.getElementById('rider-vehicle-tag');
  const riderIdDisplay = document.getElementById('rider-id-display');
  const riderAvatarImg = document.getElementById('rider-avatar-img');
  const riderAvatarBadge = document.getElementById('rider-avatar-badge');
  const modalRiderAvatarBackdrop = document.getElementById('modal-rider-avatar-backdrop');
  const btnCloseRiderAvatar = document.getElementById('btn-close-rider-avatar');
  const riderAvatarTabFemale = document.getElementById('rider-avatar-tab-female');
  const riderAvatarTabMale = document.getElementById('rider-avatar-tab-male');
  const riderAvatarGridFemale = document.getElementById('rider-avatar-grid-female');
  const riderAvatarGridMale = document.getElementById('rider-avatar-grid-male');
  const btnSaveRiderAvatar = document.getElementById('btn-save-rider-avatar');
  const btnResetRiderAvatar = document.getElementById('btn-reset-rider-avatar');
  const btnOpenRiderProfile = document.getElementById('btn-open-rider-profile');
  const modalRiderFullProfileBackdrop = document.getElementById('modal-rider-full-profile-backdrop');
  const btnCloseRiderFullProfile = document.getElementById('btn-close-rider-full-profile');
  const btnCloseRiderFullProfileDone = document.getElementById('btn-close-rider-full-profile-done');
  const btnProfileToAvatar = document.getElementById('btn-profile-to-avatar');
  const fullProfileAvatarImg = document.getElementById('full-profile-avatar-img');
  const fullProfileNameDisplay = document.getElementById('full-profile-name-display');
  const fullProfileDutyPill = document.getElementById('full-profile-duty-pill');
  const fullProfileDutyText = document.getElementById('full-profile-duty-text');
  const fullProfileLimit = document.getElementById('full-profile-limit');
  const fullProfileGps = document.getElementById('full-profile-gps');

  // Duty & GPS
  const riderDutyToggle = document.getElementById('rider-duty-toggle');
  const riderStatusPill = document.getElementById('rider-status-pill');
  const riderStatusText = document.getElementById('rider-status-text');
  const riderGpsPill = document.getElementById('rider-gps-pill');
  const gpsStatusText = document.getElementById('gps-status-text');

  // Top Header Amounts
  const topCashAmount = document.getElementById('top-cash-amount');
  const btnRiderCashSummary = document.getElementById('btn-rider-cash-summary');
  const topPayoutAmount = document.getElementById('top-payout-amount');
  const btnRiderPayoutSummary = document.getElementById('btn-rider-payout-summary');

  // Dedicated Shift Earnings & Payout Section Elements
  const riderEarningsSection = document.getElementById('rider-earnings-section');
  const parcelPickupBannerSection = document.getElementById('parcel-pickup-banner-section');
  const earningsCashAmount = document.getElementById('earnings-cash-amount');
  const earningsCashSub = document.getElementById('earnings-cash-sub');
  const btnEarningsHandover = document.getElementById('btn-earnings-handover');
  const earningsTripsCount = document.getElementById('earnings-trips-count');
  const earningsTripsList = document.getElementById('earnings-trips-list');
  const btnRefreshEarnings = document.getElementById('btn-refresh-earnings');
  const capsuleEarningsBadge = document.getElementById('capsule-earnings-badge');

  // Hero Earnings Strip Elements
  const riderEarningsStrip = document.getElementById('rider-earnings-strip');
  const heroPayoutAmount = document.getElementById('hero-payout-amount');
  const heroPayoutStatus = document.getElementById('hero-payout-status');
  const heroPayoutKms = document.getElementById('hero-payout-kms');
  const heroDeliveryCount = document.getElementById('hero-delivery-count');
  const heroPayoutSub = document.getElementById('hero-payout-sub');
  const heroModelPill = document.getElementById('hero-model-pill');
  const heroModelTitle = document.getElementById('hero-model-title');
  const heroModelFormula = document.getElementById('hero-model-formula');

  // KPIs
  const kpiActiveCount = document.getElementById('kpi-active-count');
  const kpiReadyCount = document.getElementById('kpi-ready-count');
  const kpiDeliveredCount = document.getElementById('kpi-delivered-count');
  const kpiCashTotal = document.getElementById('kpi-cash-total');

  // Tabs
  const tabBadgeActive = document.getElementById('tab-badge-active');
  const tabBadgeReady = document.getElementById('tab-badge-ready');
  const tabBadgeDelivered = document.getElementById('tab-badge-delivered');
  const tabButtons = document.querySelectorAll('.rider-tab-btn');

  // Lists, Toast & Bag Input
  const riderOrdersList = document.getElementById('rider-orders-list');
  const btnManualRefresh = document.getElementById('btn-manual-refresh');
  const toastContainer = document.getElementById('rider-toast-container');
  const bagPickupForm = document.getElementById('bag-pickup-form');
  const inputBagCode = document.getElementById('input-bag-code');
  const btnClaimBag = document.getElementById('btn-claim-bag');
  const btnDemo = document.getElementById('btn-create-demo-order');

  // Confirmation Modal Elements
  const modalConfirmBackdrop = document.getElementById('modal-confirm-delivery-backdrop');
  const modalConfirmClose = document.getElementById('modal-confirm-close');
  const formConfirmDelivered = document.getElementById('form-confirm-delivered');
  const confirmOrderId = document.getElementById('confirm-order-id');
  const confirmOrderDetails = document.getElementById('confirm-order-details');
  const confirmCashBox = document.getElementById('confirm-cash-box');
  const confirmCashValue = document.getElementById('confirm-cash-value');
  const confirmPayoutBox = document.getElementById('confirm-payout-box');
  const confirmPayoutValue = document.getElementById('confirm-payout-value');
  const confirmPayoutSub = document.getElementById('confirm-payout-sub');
  const checkCashReceived = document.getElementById('check-cash-received');
  const btnCancelDelivery = document.getElementById('btn-cancel-delivery');

  // Doorstep Collection Mode & Cashfree Dynamic UPI Elements
  const doorstepPaySelector = document.getElementById('doorstep-pay-selector');
  const btnDoorstepModeCash = document.getElementById('btn-doorstep-mode-cash');
  const btnDoorstepModeUpi = document.getElementById('btn-doorstep-mode-upi');
  const doorstepUpiQrBox = document.getElementById('doorstep-upi-qr-box');
  const doorstepUpiAmountBadge = document.getElementById('doorstep-upi-amount-badge');
  const doorstepQrImg = document.getElementById('doorstep-qr-img');
  const doorstepQrLoader = document.getElementById('doorstep-qr-loader');
  const doorstepVpaDisplay = document.getElementById('doorstep-vpa-display');
  const checkUpiVerified = document.getElementById('check-upi-verified');
  const btnOpenCashfreeCheckout = document.getElementById('btn-open-cashfree-checkout');
  const doorstepUpiLiveStatus = document.getElementById('doorstep-upi-live-status');
  let currentDoorstepCashfreeSession = null;
  let doorstepPollTimer = null;
  let isSubmittingDelivery = false;
  let isInitialRiderBalanceSyncing = false;
  const inFlightPickupOrderIds = new Set();

  // Cash Summary Modal Elements
  const modalCashBackdrop = document.getElementById('modal-cash-summary-backdrop');
  const modalCashClose = document.getElementById('modal-cash-close');
  const modalCashLargeTotal = document.getElementById('modal-cash-large-total');
  const modalCashOrdersCount = document.getElementById('modal-cash-orders-count');
  const cashOrdersBreakdownList = document.getElementById('cash-orders-breakdown-list');
  const btnHandoverCash = document.getElementById('btn-handover-cash');

  // Shift Payout & Earnings Modal Elements
  const modalPayoutBackdrop = document.getElementById('modal-payout-summary-backdrop');
  const modalPayoutClose = document.getElementById('modal-payout-close');
  const btnClosePayoutModal = document.getElementById('btn-close-payout-modal');
  const modalPayoutLargeTotal = document.getElementById('modal-payout-large-total');
  const modalPayoutStatusText = document.getElementById('modal-payout-status-text');
  const modalPayoutStatusPill = document.getElementById('modal-payout-status-pill');
  const modalPayoutOrdersCount = document.getElementById('modal-payout-orders-count');
  const modalSchemeTitle = document.getElementById('modal-scheme-title');
  const modalSchemeDesc = document.getElementById('modal-scheme-desc');
  const payoutOrdersBreakdownList = document.getElementById('payout-orders-breakdown-list');
  const modalPayoutRiderSub = document.getElementById('modal-payout-rider-sub');

  // No Customer Response (7-Min Auto-Return) Modal Elements
  const modalUnreachableBackdrop = document.getElementById('modal-unreachable-backdrop');
  const modalUnreachableClose = document.getElementById('modal-unreachable-close');
  const btnCloseUnreachableModal = document.getElementById('btn-close-unreachable-modal');
  const unreachableOrderBadge = document.getElementById('unreachable-order-badge');
  const cnrClockDisplay = document.getElementById('cnr-clock-display');
  const cnrClockSub = document.getElementById('cnr-clock-sub');
  const cnrTimerStatusBadge = document.getElementById('cnr-timer-status-badge');
  const cnrProgressFill = document.getElementById('cnr-progress-fill');
  const cnrBtnCallCustomer = document.getElementById('cnr-btn-call-customer');
  const cnrCustomerPhoneDisplay = document.getElementById('cnr-customer-phone-display');
  const cnrBtnWhatsapp = document.getElementById('cnr-btn-whatsapp');
  const cnrBtnCallManager = document.getElementById('cnr-btn-call-manager');
  const cnrManagerPhoneDisplay = document.getElementById('cnr-manager-phone-display');
  const DOORSTEP_WAIT_TOTAL_SECONDS = Number(DOORSTEP_WAIT_SECONDS) || 420;

  // 4-Digit Bag Code Verification & Route Preview Modal Elements
  const modalBagPreviewBackdrop = document.getElementById('modal-bag-preview-backdrop');
  const btnCloseBagPreview = document.getElementById('btn-close-bag-preview');
  const previewBagCodePill = document.getElementById('preview-bag-code-pill');
  const previewOrderId = document.getElementById('preview-order-id');
  const previewDistVal = document.getElementById('preview-dist-val');
  const previewEtaVal = document.getElementById('preview-eta-val');
  const previewDistRouteDesc = document.getElementById('preview-dist-route-desc');
  const previewRouteArea = document.getElementById('preview-route-area');
  const previewCustomerName = document.getElementById('preview-customer-name');
  const previewCustomerPhone = document.getElementById('preview-customer-phone');
  const previewDropAddress = document.getElementById('preview-drop-address');
  const previewItemsSummary = document.getElementById('preview-items-summary');
  const previewPaymentPill = document.getElementById('preview-payment-pill');
  const previewPayoutPill = document.getElementById('preview-payout-pill');
  const previewPayoutFormula = document.getElementById('preview-payout-formula');
  const btnCancelBagClaim = document.getElementById('btn-cancel-bag-claim');
  const btnConfirmBagClaim = document.getElementById('btn-confirm-bag-claim');
  let pendingClaimOrder = null;
  let pendingClaimCode = null;

  // Cached Customer-Live-Tracker-Style Order Route Preview Modal Elements
  const modalRiderRouteBackdrop = document.getElementById('modal-rider-route-backdrop');
  const btnCloseRiderRoute = document.getElementById('btn-close-rider-route');
  const riderRouteOrderBadge = document.getElementById('rider-route-order-badge');
  const riderRouteModalTitle = document.getElementById('rider-route-modal-title');
  const riderRoutePickupSub = document.getElementById('rider-route-pickup-sub');
  const riderRouteStatusPill = document.getElementById('rider-route-status-pill');
  const riderRouteStatusText = document.getElementById('rider-route-status-text');
  const btnRiderLayerStreet = document.getElementById('btn-rider-layer-street');
  const btnRiderLayerSat = document.getElementById('btn-rider-layer-sat');
  const btnRiderMapZoomIn = document.getElementById('btn-rider-map-zoom-in');
  const btnRiderMapZoomOut = document.getElementById('btn-rider-map-zoom-out');
  const btnRiderMapRecenter = document.getElementById('btn-rider-map-recenter');
  const riderRouteMapLoading = document.getElementById('rider-route-map-loading');
  const riderRouteLegendYou = document.getElementById('rider-route-legend-you');
  const riderRouteLegendPickup = document.getElementById('rider-route-legend-pickup');
  const riderRouteLegendDrop = document.getElementById('rider-route-legend-drop');
  const riderRouteDistanceBadge = document.getElementById('rider-route-distance-badge');
  const riderRouteAddressText = document.getElementById('rider-route-address-text');
  const riderRoutePayoutChip = document.getElementById('rider-route-payout-chip');
  const btnRiderRouteAction = document.getElementById('btn-rider-route-action');
  const RIDER_ROUTE_CACHE_KEY = 'quickbite_rider_route_cache_v1';
  const RIDER_ROUTE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const RIDER_ROUTE_CACHE_MAX_ENTRIES = 60;
  const riderRouteGeometryCache = new Map();
  const riderPrecachedPointKeys = new Set();
  let routePreviewMap = null;
  let routePreviewLayerGroup = null;
  let routePreviewStreetLayer = null;
  let routePreviewSatelliteLayer = null;
  let routePreviewLayerMode = 'street';
  let routePreviewRiderMarker = null;
  let routePreviewFitPoints = [];
  let activeRouteOrderId = null;
  let routePreviewRenderSeq = 0;
  let routePreviewHadGpsOnOpen = false;

  // ========================================================
  // RIDER SECURITY GATE: iOS PASSCODE KEYPAD CONTROLLER
  // ========================================================

  const riderPasscodeLock = initIosPasscodeLock({
    overlayEl: riderLockOverlay,
    dotsEl: document.getElementById('rider-passcode-dots'),
    keypadEl: document.getElementById('rider-keypad'),
    subtitleEl: document.getElementById('rider-lock-subtitle'),
    hintEl: document.getElementById('rider-passcode-hint'),
    defaultCode: '',
    onVerify: async (pin) => {
      const cleanPin = String(pin).trim();
      try {
        const res = await fetch('/api/admin-auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ pin: cleanPin })
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          if (errData?.error && typeof showToast === 'function') {
            showToast(errData.error, 'error');
          }
          return false;
        }
        const data = await res.json();
        if (data && data.success && data.role === 'rider' && data.token) {
          if (typeof sessionStorage !== 'undefined') {
            sessionStorage.setItem('quickbite_rider_token', data.token);
          }
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem('quickbite_rider_token', data.token);
          }
          window.__verifiedRiderToken = data.token;
          const rider = data.rider || { pin: cleanPin, name: 'Delivery Partner', id: `rider-${cleanPin}`, vehicle: '🏍️ Bike', status: 'online' };
          window.__lastVerifiedRider = rider;
          setStaffSessionActive('rider');
          dataService.setActiveRiderPin(cleanPin, rider);
          if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setStaffAuthToken === 'function') {
            try { window.AndroidNative.setStaffAuthToken(data.token); } catch {}
          }
          return true;
        }
        return false;
      } catch (err) {
        console.warn('[Delivery] Passcode verification network error:', err);
        return false;
      }
    },
    onSuccess: async (pin) => {
      const cleanPin = String(pin).trim();
      const token = window.__verifiedRiderToken || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('quickbite_rider_token') : null) || (typeof localStorage !== 'undefined' ? localStorage.getItem('quickbite_rider_token') : null);
      if (token) {
        if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('quickbite_rider_token', token);
        if (typeof localStorage !== 'undefined') localStorage.setItem('quickbite_rider_token', token);
      }
      const rider = window.__lastVerifiedRider || dataService.getRiderByPin(cleanPin) || { pin: cleanPin, name: 'Delivery Partner' };

      setStaffSessionActive('rider');
      syncNativeRestaurantBaseUrl();
      if (token && typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setStaffAuthToken === 'function') {
        try { window.AndroidNative.setStaffAuthToken(token); } catch {}
      }
      const isOnlineStartup = typeof navigator === 'undefined' || navigator.onLine !== false;
      isInitialRiderBalanceSyncing = isOnlineStartup;
      dataService.setActiveRiderPin(cleanPin, rider);
      syncDutyStateFromRiderProfile(rider);
      updateRiderProfileHeader();
      if (isRiderBreakSilenceActive()) {
        pauseRiderBreakActivity();
      } else {
        requestWakeLock();
        if (restoreRiderGpsState() && isRiderGpsSyncedAndFresh()) {
          updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
        }
        if (getSystemNotificationPermission() === 'default') {
          requestSystemNotificationPermission().catch(() => {});
        } else if (getSystemNotificationPermission() === 'denied') {
          showToast('🔕 Order alerts are disabled! Allow notifications in phone Settings so new order alarms ring.', 'warning');
        }
        if (!checkAndHandlePendingGpsResync()) {
          initRiderLiveGeolocation(true);
        }
      }
      if (typeof updateRiderAlertHealthBanner === 'function') updateRiderAlertHealthBanner();
      showToast(`🛵 Welcome back, ${rider.name}!`, 'success');
      (async () => {
        await Promise.allSettled([
          dataService.syncPendingRiderDutyStatus(),
          dataService.syncPendingRiderAvatar(),
          dataService.syncOrdersFromSupabase(true, { bypassUnsettledCache: true }),
          dataService.syncSettingsFromSupabase(true),
          dataService.syncRidersFromSupabase(true)
        ]);
      })().finally(() => {
        isInitialRiderBalanceSyncing = false;
        const latestRider = dataService.getActiveRider();
        syncDutyStateFromRiderProfile(latestRider);
        updateRiderProfileHeader();
        if (isRiderBreakSilenceActive()) {
          pauseRiderBreakActivity();
        }
        syncNativeAcknowledgedRiderAlarms();
        renderPortal();
        if (!isRiderBreakSilenceActive()) {
          scanRiderNewOrders();
        }
        if (!dataService._hasLoadedUnsettledSettlements && !dataService._hasLoadedFullOrderHistory) {
          maybeSyncRiderSettlementHistory(latestRider);
        }
        if (typeof updateRiderAlertHealthBanner === 'function') updateRiderAlertHealthBanner();
      });
    }
  });

  async function checkRiderSession() {
    if (isStaffSessionActive('rider')) {
      const token = (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('quickbite_rider_token') : null) || (typeof localStorage !== 'undefined' ? localStorage.getItem('quickbite_rider_token') : null);
      if (token) {
        if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('quickbite_rider_token', token);
        if (typeof localStorage !== 'undefined') localStorage.setItem('quickbite_rider_token', token);
      }
      let activeRider = dataService.getActiveRider();
      if (!activeRider) {
        clearStaffSession('rider');
        if (riderLockOverlay) {
          riderLockOverlay.classList.remove('unlocked');
          riderLockOverlay.style.display = 'flex';
        }
        if (riderPasscodeLock) riderPasscodeLock.reset();
        return;
      }

      // Authoritative token check via ensureAdminToken('rider')
      let validToken = null;
      try {
        validToken = await ensureAdminToken('rider');
      } catch {}

      if ((validToken || token) && typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setStaffAuthToken === 'function') {
        try { window.AndroidNative.setStaffAuthToken(validToken || token); } catch {}
      }

      // If online and token could not be verified/refreshed, session has expired -> show lock screen
      if (typeof navigator !== 'undefined' && navigator.onLine && !validToken) {
        clearStaffSession('rider');
        releaseWakeLock();
        if (riderLockOverlay) {
          riderLockOverlay.classList.remove('unlocked');
          riderLockOverlay.style.display = 'flex';
        }
        if (riderPasscodeLock) riderPasscodeLock.reset();
        return;
      }

      if (riderLockOverlay) {
        riderLockOverlay.classList.add('unlocked');
        riderLockOverlay.style.display = 'none';
      }
      const isOnlineRestore = typeof navigator === 'undefined' || navigator.onLine !== false;
      isInitialRiderBalanceSyncing = isOnlineRestore;
      syncNativeRestaurantBaseUrl();
      syncDutyStateFromRiderProfile(activeRider);
      updateRiderProfileHeader();
      if (isRiderBreakSilenceActive()) {
        pauseRiderBreakActivity();
      } else {
        requestWakeLock();
        if (restoreRiderGpsState() && isRiderGpsSyncedAndFresh()) {
          updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
        }
        if (!checkAndHandlePendingGpsResync()) {
          initRiderLiveGeolocation(true);
        }
      }
      syncNativeAcknowledgedRiderAlarms();
      renderPortal();
      if (!isRiderBreakSilenceActive()) {
        scanRiderNewOrders();
      }
      if (typeof updateRiderAlertHealthBanner === 'function') updateRiderAlertHealthBanner();
      (async () => {
        await Promise.allSettled([
          dataService.syncPendingRiderDutyStatus(),
          dataService.syncPendingRiderAvatar(),
          dataService.syncOrdersFromSupabase(true, { bypassUnsettledCache: true }),
          dataService.syncSettingsFromSupabase(true),
          dataService.syncRidersFromSupabase(true)
        ]);
        await maybeProactivelyRefreshRiderToken();
      })().finally(() => {
        isInitialRiderBalanceSyncing = false;
        const latestRider = dataService.getActiveRider();
        syncDutyStateFromRiderProfile(latestRider);
        updateRiderProfileHeader();
        if (isRiderBreakSilenceActive()) {
          pauseRiderBreakActivity();
        }
        syncNativeAcknowledgedRiderAlarms();
        renderPortal();
        if (!isRiderBreakSilenceActive()) {
          scanRiderNewOrders();
        }
        if (!dataService._hasLoadedUnsettledSettlements && !dataService._hasLoadedFullOrderHistory) {
          maybeSyncRiderSettlementHistory(latestRider);
        }
        if (typeof updateRiderAlertHealthBanner === 'function') updateRiderAlertHealthBanner();
      });
    } else {
      if (riderLockOverlay) {
        riderLockOverlay.classList.remove('unlocked');
        riderLockOverlay.style.display = 'flex';
        if (riderPasscodeLock) riderPasscodeLock.reset();
      }
    }
  }

  function lockRiderPortalState({ clearCachedOrders = false, toastMessage = '', toastType = 'info' } = {}) {
    stopRiderAlarm({ acknowledge: false });
    if (riderNoRiderReRingInterval) {
      clearInterval(riderNoRiderReRingInterval);
      riderNoRiderReRingInterval = null;
    }
    clearNativeRiderTripNotification();
    if (typeof window !== 'undefined') {
      window.__lastVerifiedRider = null;
      window.__verifiedRiderToken = null;
    }
    try {
      localStorage.removeItem('quickbite_active_rider_id');
      if (clearCachedOrders) {
        localStorage.removeItem('quickbite_orders');
        localStorage.removeItem('quickbite_rider_duty_on');
        isDutyOn = false;
      }
    } catch {}
    if (clearCachedOrders) {
      dataService._lastOrdersSyncVersion = 0;
      dataService._lastOrdersSyncTime = 0;
      dataService.ordersCache = null;
      if (typeof knownDeliveryIds !== 'undefined') knownDeliveryIds.clear();
      inFlightPickupOrderIds.clear();
    }
    if (activeGpsWatchId !== null && 'geolocation' in navigator) {
      try { navigator.geolocation.clearWatch(activeGpsWatchId); } catch {}
      activeGpsWatchId = null;
    }
    stopGpsAutoRetryLoop();
    pendingGpsSyncCallback = null;
    pendingNativeResolutionCallback = null;
    isGpsProbeInFlight = false;
    isManualGpsSyncInFlight = false;
    shouldRestartGpsWatch = false;
    gpsProbeSeq += 1;
    gpsLastFailureReason = 'none';
    riderLiveLocation.hasGps = false;
    riderLiveLocation.lastUpdated = 0;
    clearPersistedRiderGpsState();
    clearStaffSession('rider');
    releaseWakeLock();
    if (typeof updateRiderAlertHealthBanner === 'function') updateRiderAlertHealthBanner();
    if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setDutyStatus === 'function') {
      try { window.AndroidNative.setDutyStatus(false); } catch {}
    }
    if (typeof closeRiderRouteModal === 'function') {
      closeRiderRouteModal();
    }
    if (typeof dataService.teardownRealtime === 'function') {
      dataService.teardownRealtime();
    }
    if (riderLockOverlay) {
      riderLockOverlay.classList.remove('unlocked');
      riderLockOverlay.style.display = 'flex';
    }
    if (riderPasscodeLock) riderPasscodeLock.reset();
    if (toastMessage) {
      showToast(toastMessage, toastType);
    }
  }

  if (btnRiderLogout) {
    btnRiderLogout.addEventListener('click', () => {
      lockRiderPortalState({
        clearCachedOrders: true,
        toastMessage: '🔒 Rider Portal Locked',
        toastType: 'info'
      });
    });
  }

  // Handle server-side 401 session expiration cleanly
  if (typeof window !== 'undefined') {
    window.addEventListener('quickbite:auth-expired', (e) => {
      const expiredRole = e?.detail?.role;
      if (expiredRole && expiredRole !== 'rider') return;
      lockRiderPortalState({
        clearCachedOrders: true,
        toastMessage: '🔒 Session expired. Please re-enter PIN.',
        toastType: 'warning'
      });
    });
  }

  // ========================================================
  // RIDER ACTIVE PROFILE CONTROLLER
  // ========================================================
  function updateRiderProfileHeader() {
    if (!isStaffSessionActive('rider')) {
      if (riderNameDisplay) riderNameDisplay.textContent = 'Delivery Partner';
      if (riderPinBadge) riderPinBadge.textContent = 'PIN: ----';
      if (riderPhoneDisplay) riderPhoneDisplay.textContent = '--';
      if (riderVehicleTag) riderVehicleTag.textContent = '🏍️ Bike';
      if (riderIdDisplay) riderIdDisplay.textContent = 'ID: ----';
      if (topPayoutAmount) topPayoutAmount.textContent = '₹0.00';
      if (heroPayoutAmount) heroPayoutAmount.textContent = '₹0.00';
      return;
    }
    const currentRider = dataService.getActiveRider();
    if (!currentRider) {
      if (riderNameDisplay) riderNameDisplay.textContent = 'Delivery Partner';
      if (riderPinBadge) riderPinBadge.textContent = 'PIN: ----';
      if (riderPhoneDisplay) riderPhoneDisplay.textContent = '--';
      if (riderVehicleTag) riderVehicleTag.textContent = '🏍️ Bike';
      if (riderIdDisplay) riderIdDisplay.textContent = 'ID: ----';
      if (topPayoutAmount) topPayoutAmount.textContent = '₹0.00';
      if (heroPayoutAmount) heroPayoutAmount.textContent = '₹0.00';
      return;
    }

    if (riderNameDisplay) riderNameDisplay.textContent = currentRider.name;
    if (riderPinBadge) riderPinBadge.textContent = `PIN: ${currentRider.pin}`;
    if (riderPhoneDisplay) riderPhoneDisplay.textContent = currentRider.phone || 'No phone set';
    if (riderVehicleTag) riderVehicleTag.textContent = currentRider.vehicle || '🏍️ Bike';
    if (riderIdDisplay) riderIdDisplay.textContent = `ID: #RD-${currentRider.pin}`;
    const resolvedAvatar = resolveRiderAvatarUrl(currentRider.avatarImg);
    if (riderAvatarImg) {
      riderAvatarImg.src = resolvedAvatar;
      riderAvatarImg.onerror = function() {
        this.onerror = null;
        this.src = '/avatars/rider-1.svg';
      };
    }
    if (fullProfileAvatarImg) {
      fullProfileAvatarImg.src = resolvedAvatar;
      fullProfileAvatarImg.onerror = function() {
        this.onerror = null;
        this.src = '/avatars/rider-1.svg';
      };
    }
    if (fullProfileNameDisplay) fullProfileNameDisplay.textContent = currentRider.name;
    const maxOrdersCount = dataService.getRiderMaxActiveOrders(currentRider.pin);
    if (fullProfileLimit) fullProfileLimit.textContent = `Max ${maxOrdersCount} active order${maxOrdersCount === 1 ? '' : 's'} • 3 km Zone`;
    const isDutyOn = String(currentRider.status || 'online').toLowerCase() === 'online';
    if (fullProfileDutyPill) {
      fullProfileDutyPill.classList.toggle('online', isDutyOn);
      fullProfileDutyPill.classList.toggle('offline', !isDutyOn);
    }
    if (fullProfileDutyText) fullProfileDutyText.textContent = isDutyOn ? 'On Duty' : 'On Break';

    // Immediately calculate and display payout balance upon login
    syncDutyStateFromRiderProfile(currentRider);
    updateRiderEarningsUI(currentRider);
  }

  function updateRiderEarningsUI(currentRider) {
    if (isInitialRiderBalanceSyncing) {
      if (topPayoutAmount) topPayoutAmount.textContent = '₹...';
      if (heroPayoutAmount) heroPayoutAmount.textContent = '₹...';
      if (heroPayoutStatus) {
        heroPayoutStatus.className = 'earnings-status-badge badge-unpaid';
        heroPayoutStatus.innerHTML = `<i class="fa-regular fa-clock"></i> Syncing...`;
      }
      return null;
    }
    const rider = currentRider || dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
    const summary = dataService.getRiderPayoutSummary(rider.pin);

    // Top Header Pill
    if (topPayoutAmount) {
      topPayoutAmount.textContent = `₹${summary.payoutBalance.toFixed(2)}`;
    }

    // Hero Strip Balance
    if (heroPayoutAmount) {
      heroPayoutAmount.textContent = `₹${summary.payoutBalance.toFixed(2)}`;
    }

    // Hero Status
    if (heroPayoutStatus) {
      if (summary.isPaidToday && summary.payoutBalance <= 0) {
        heroPayoutStatus.className = 'earnings-status-badge badge-paid';
        heroPayoutStatus.innerHTML = `<i class="fa-solid fa-circle-check"></i> Paid ₹${summary.paidAmount.toLocaleString('en-IN')}`;
      } else if (summary.isPaidToday && summary.payoutBalance > 0) {
        heroPayoutStatus.className = 'earnings-status-badge badge-unpaid';
        heroPayoutStatus.innerHTML = `<i class="fa-regular fa-clock"></i> ₹${summary.payoutBalance.toLocaleString('en-IN')} Due (Paid ₹${summary.paidAmount.toLocaleString('en-IN')})`;
      } else if (summary.hasUnpaidPriorShift) {
        heroPayoutStatus.className = 'earnings-status-badge badge-unpaid';
        heroPayoutStatus.innerHTML = `<i class="fa-regular fa-clock"></i> Unsettled (${summary.priorUnpaidCount || 1} prior)`;
      } else {
        heroPayoutStatus.className = 'earnings-status-badge badge-unpaid';
        heroPayoutStatus.innerHTML = `<i class="fa-regular fa-clock"></i> Unsettled`;
      }
    }

    // Hero KMs & Delivery Count (align with unpaid balance when mid-shift trips are settled + new unpaid trips exist)
    const hasMixedShiftSettlement = Boolean(
      summary.isPaidToday &&
      summary.payoutBalance > 0 &&
      Array.isArray(summary.settledDetails) &&
      summary.settledDetails.length > 0
    );
    const heroDelivered = hasMixedShiftSettlement
      ? (summary.unpaidDeliveredCount ?? summary.deliveredCount)
      : summary.deliveredCount;
    const heroUndelivered = hasMixedShiftSettlement
      ? (summary.unpaidUndeliveredCount ?? summary.undeliveredCount)
      : summary.undeliveredCount;
    const heroKmsVal = hasMixedShiftSettlement
      ? (summary.unpaidKms ?? summary.totalKms)
      : summary.totalKms;
    if (heroPayoutKms) {
      heroPayoutKms.textContent = `${heroKmsVal.toFixed(1)} km`;
    }
    const retCountBadge = (heroUndelivered > 0) ? ` (+${heroUndelivered} ret)` : '';
    const retSubNote = (heroUndelivered > 0) ? ` + ${heroUndelivered} returned` : '';
    if (heroDeliveryCount) {
      heroDeliveryCount.textContent = hasMixedShiftSettlement
        ? `${heroDelivered} Unpaid Deliver${heroDelivered === 1 ? 'y' : 'ies'}${retCountBadge}`
        : `${heroDelivered} Deliver${heroDelivered === 1 ? 'y' : 'ies'}${retCountBadge}`;
    }
    if (heroPayoutSub) {
      heroPayoutSub.textContent = hasMixedShiftSettlement
        ? `From ${heroDelivered} unpaid deliver${heroDelivered === 1 ? 'y' : 'ies'}${retSubNote}`
        : `From ${heroDelivered} completed deliver${heroDelivered === 1 ? 'y' : 'ies'}${retSubNote}`;
    }

    // Hero Compensation Model
    if (summary.method === 'tiered_milestone') {
      const cfg = summary.config.tieredMilestone;
      if (heroModelPill) heroModelPill.textContent = 'Milestone';
      if (heroModelTitle) heroModelTitle.textContent = 'Tiered + Milestone Incentive';
      const todayShiftDelivered = summary.todayDeliveredCount !== undefined ? summary.todayDeliveredCount : summary.deliveredCount;
      const isSurgeNow = todayShiftDelivered >= cfg.milestoneOrders;
      if (heroModelFormula) {
        heroModelFormula.innerHTML = `₹${cfg.basePay} base + ₹${cfg.extraKmRate}/km (Orders 1–${cfg.milestoneOrders})<br>${isSurgeNow ? '<strong style="color:#DC2626;">🔥 Surge Active (+₹' + cfg.surgeExtraKmRate + '/km)</strong>' : '🔥 ₹' + cfg.surgeExtraKmRate + '/km from order ' + (cfg.milestoneOrders + 1) + '+'}`;
      }
    } else if (summary.method === 'flat_linear') {
      const cfg = summary.config.flatLinear;
      if (heroModelPill) heroModelPill.textContent = 'Flat Rate';
      if (heroModelTitle) heroModelTitle.textContent = 'Flat Linear Rate';
      if (heroModelFormula) heroModelFormula.textContent = `₹${cfg.ratePerKm} per km road distance`;
    } else {
      const cfg = summary.config.tieredStandard;
      if (heroModelPill) heroModelPill.textContent = 'Tiered Base';
      if (heroModelTitle) heroModelTitle.textContent = 'Tiered Standard Base Pay';
      if (heroModelFormula) heroModelFormula.textContent = `₹${cfg.basePay} (first ${cfg.baseKm}km) + ₹${cfg.extraKmRate}/km extra`;
    }

    // Update Capsule Earnings Badge
    if (capsuleEarningsBadge) {
      if (summary.payoutBalance > 0) {
        capsuleEarningsBadge.textContent = `₹${Math.round(summary.payoutBalance)}`;
        capsuleEarningsBadge.style.display = 'inline-block';
      } else {
        capsuleEarningsBadge.style.display = 'none';
      }
    }

    return summary;
  }

  // ========================================================
  // DEDICATED SHIFT EARNINGS & TRIP BREAKDOWN CONTROLLER
  // ========================================================
  function renderEarningsTrips(summary, currentRider, allOrders) {
    const rider = currentRider || dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
    const pSummary = summary || dataService.getRiderPayoutSummary(rider.pin);

    // Update Cash Collection Banner
    const cashSummary = dataService.getRiderCashSummary(rider.pin);
    if (earningsCashAmount) {
      earningsCashAmount.textContent = `₹${(cashSummary.cashInHand || 0).toLocaleString('en-IN')}`;
    }
    if (earningsCashSub) {
      const codCount = cashSummary.codOrders ? cashSummary.codOrders.length : 0;
      earningsCashSub.textContent = `Owed to kitchen drawer (${codCount} COD order${codCount === 1 ? '' : 's'})`;
    }

    if (btnEarningsHandover) {
      const isHandoverPending = rider?.cashHandoverStatus === 'pending_owner_approval' && (cashSummary.cashInHand || 0) > 0;
      if (isHandoverPending) {
        btnEarningsHandover.textContent = '⏳ Handover Pending Approval';
        btnEarningsHandover.disabled = true;
      } else {
        btnEarningsHandover.textContent = 'Hand Over Cash';
        btnEarningsHandover.disabled = (cashSummary.cashInHand || 0) <= 0;
      }
    }

    if (earningsTripsCount) {
      earningsTripsCount.textContent = `${pSummary.deliveredCount} Trip${pSummary.deliveredCount === 1 ? '' : 's'}`;
    }

    if (!earningsTripsList) return;

    const details = pSummary.details || [];
    if (details.length === 0) {
      earningsTripsList.innerHTML = `
        <div class="earnings-empty-trips">
          <div class="empty-icon-wrap"><i class="fa-solid fa-receipt"></i></div>
          <h4>No Deliveries Completed Yet Today</h4>
          <p>Your calculated earnings, road distances, and payout credits will appear here itemized per delivery.</p>
        </div>
      `;
      return;
    }

    const orders = allOrders || dataService.getOrders();
    const reversedDetails = [...details].reverse();
    earningsTripsList.innerHTML = reversedDetails.map((item, revIdx) => {
      const tripNumber = details.length - revIdx;
      const matchedOrder = orders.find(o => o.id === item.orderId) || {};
      const isUndelivered = matchedOrder.status === 'undelivered';
      const isCod = isCashOnDelivery(matchedOrder);
      const cashAmt = extractCashAmount(matchedOrder.total);
      let payBadge = '';
      if (isUndelivered) {
        payBadge = `<span class="trip-pay-badge cod"><i class="fa-solid fa-box-archive"></i> 📦 Returned to Kitchen (₹0 Collected)</span>`;
      } else if (isCod) {
        payBadge = `<span class="trip-pay-badge cod"><i class="fa-solid fa-money-bill-wave"></i> COD: ₹${cashAmt} Collected</span>`;
      } else {
        payBadge = `<span class="trip-pay-badge online"><i class="fa-solid fa-credit-card"></i> Prepaid / UPI</span>`;
      }
      const surgeBadge = item.isSurge 
        ? `<span class="trip-surge-badge"><i class="fa-solid fa-bolt"></i> Surge</span>` 
        : '';
      const rawDropAddr = matchedOrder.deliveryAddress || `${matchedOrder.addressDetails?.flatNo || 'House'}, ${matchedOrder.addressDetails?.area || 'Ramanagara'}`;
      const safeDropAddr = escapeHtml(cleanDeliveryAddress(rawDropAddr));
      const rawOrderTs = matchedOrder.deliveredAt || matchedOrder.undeliveredAt || matchedOrder.updatedAt || matchedOrder.claimedAt || matchedOrder.createdAt;
      let timeStr = 'Delivered';
      if (rawOrderTs) {
        const orderDt = new Date(Number(rawOrderTs) || rawOrderTs);
        if (!isNaN(orderDt.getTime())) {
          const tPart = orderDt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          const nowDt = new Date();
          const sameDay = orderDt.getFullYear() === nowDt.getFullYear() &&
            orderDt.getMonth() === nowDt.getMonth() &&
            orderDt.getDate() === nowDt.getDate();
          timeStr = sameDay ? tPart : `${orderDt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}, ${tPart}`;
        }
      }

      return `
        <div class="earnings-trip-card">
          <div class="trip-card-header">
            <div class="trip-id-wrap">
              <span class="trip-index">#${tripNumber}</span>
              <strong class="trip-order-id">${escapeHtml(item.orderId || `Trip ${tripNumber}`)}</strong>
              ${surgeBadge}
            </div>
            <div class="trip-payout-val">
              <span class="trip-amount">+₹${item.amount.toFixed(2)}</span>
              ${item.isSettled
                ? '<span class="trip-credit-tag" style="background:#F1F5F9; color:#475569;"><i class="fa-solid fa-circle-check"></i> Settled</span>'
                : '<span class="trip-credit-tag"><i class="fa-solid fa-check"></i> Credited</span>'}
            </div>
          </div>
          <div class="trip-card-body">
            <div class="trip-address"><i class="fa-solid fa-location-dot"></i> ${safeDropAddr}</div>
            <div class="trip-meta-row">
              <span class="trip-dist"><i class="fa-solid fa-route"></i> ${item.distanceKm.toFixed(2)} km road</span>
              <span class="trip-dot">•</span>
              <span class="trip-time"><i class="fa-regular fa-clock"></i> ${timeStr}</span>
              <span class="trip-dot">•</span>
              ${payBadge}
            </div>
            <div class="trip-formula-box">
              <i class="fa-solid fa-calculator"></i> ${escapeHtml(item.formula || 'Base + distance pay')}
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  // ========================================================
  // RIDER REAL-TIME GEOLOCATION WATCH
  // ========================================================
  let activeGpsWatchId = null;
  let lastGpsBroadcastTime = 0;
  let lastGpsBroadcastLat = 0;
  let lastGpsBroadcastLng = 0;
  let gpsLastFailureReason = 'none'; // 'none' | 'gps_off' | 'permission_denied' | 'acquiring'
  let gpsAutoRetryTimer = null;
  let pendingGpsSyncCallback = null;
  let pendingNativeResolutionCallback = null;
  let isGpsProbeInFlight = false;
  let isManualGpsSyncInFlight = false;
  let lastGpsProbeAt = 0;
  let shouldRestartGpsWatch = false;
  let gpsProbeSeq = 0;

  function stopGpsAutoRetryLoop() {
    if (gpsAutoRetryTimer !== null) {
      clearInterval(gpsAutoRetryTimer);
      gpsAutoRetryTimer = null;
    }
  }

  let nativeOsLocationMonitorTimer = null;

  function stopNativeOsLocationMonitor() {
    if (nativeOsLocationMonitorTimer !== null) {
      clearInterval(nativeOsLocationMonitorTimer);
      nativeOsLocationMonitorTimer = null;
    }
  }

  function startNativeOsLocationMonitor() {
    if (!isNativeAndroidBridgeAvailable() || nativeOsLocationMonitorTimer !== null) return;
    lastObservedNativeOsReady = isNativeOsLocationReady();
    nativeOsLocationMonitorTimer = setInterval(() => {
      if (isRiderBreakSilenceActive() || !isStaffSessionActive('rider')) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      const hasPerm = typeof window.AndroidNative.hasLocationPermission === 'function'
        ? Boolean(window.AndroidNative.hasLocationPermission())
        : true;
      const gpsOn = typeof window.AndroidNative.isLocationEnabled === 'function'
        ? Boolean(window.AndroidNative.isLocationEnabled())
        : true;
      const ready = hasPerm && gpsOn;

      if (!hasPerm) {
        if (lastObservedNativeOsReady !== false || gpsLastFailureReason !== 'permission_denied') {
          lastObservedNativeOsReady = false;
          riderLiveLocation.hasGps = false;
          riderLiveLocation.lastUpdated = 0;
          clearPersistedRiderGpsState();
          applyGpsFailureState('permission_denied');
        }
        return;
      }

      if (!gpsOn) {
        if (lastObservedNativeOsReady !== false || gpsLastFailureReason !== 'gps_off' || riderLiveLocation.hasGps) {
          lastObservedNativeOsReady = false;
          if (typeof window.__onNativeGpsDisabled === 'function') {
            window.__onNativeGpsDisabled();
          }
        }
        return;
      }

      if (lastObservedNativeOsReady === false && ready) {
        lastObservedNativeOsReady = true;
        if (typeof window.__onNativeGpsEnabled === 'function') {
          window.__onNativeGpsEnabled();
        }
        return;
      }

      lastObservedNativeOsReady = ready;
      if (ready && !riderLiveLocation.hasGps) {
        startGpsAutoRetryLoop();
        return;
      }
      // Keep stationary indoor paired timestamp refreshed via native FusedLocation while OS Location remains ON
      if (ready && riderLiveLocation.hasGps && (Date.now() - (riderLiveLocation.lastUpdated || 0)) >= 90000) {
        if (!consumeNativeCachedLocationSnapshot()) {
          triggerNativeSingleLocationFix();
        }
      }
    }, 4000);
  }

  function startGpsAutoRetryLoop() {
    if (isRiderBreakSilenceActive()) {
      stopGpsAutoRetryLoop();
      return;
    }
    startNativeOsLocationMonitor();
    if (gpsAutoRetryTimer !== null) return;
    gpsAutoRetryTimer = setInterval(() => {
      if (isRiderBreakSilenceActive()) {
        stopGpsAutoRetryLoop();
        return;
      }
      if (riderLiveLocation.hasGps && isRiderGpsSyncedAndFresh()) {
        stopGpsAutoRetryLoop();
        return;
      }
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!isStaffSessionActive('rider')) return;
      if (isGpsProbeInFlight || isManualGpsSyncInFlight) return;
      initRiderLiveGeolocation(true);
    }, 10000);
  }

  function isNativeAndroidBridgeAvailable() {
    return typeof window !== 'undefined' && Boolean(window.AndroidNative);
  }

  function isNativeOsLocationReady() {
    if (!isNativeAndroidBridgeAvailable()) return false;
    try {
      const hasPerm = typeof window.AndroidNative.hasLocationPermission === 'function'
        ? Boolean(window.AndroidNative.hasLocationPermission())
        : false;
      const gpsOn = typeof window.AndroidNative.isLocationEnabled === 'function'
        ? Boolean(window.AndroidNative.isLocationEnabled())
        : false;
      return hasPerm && gpsOn;
    } catch {
      return false;
    }
  }

  function isNativeOsLocationExplicitlyDisabled() {
    if (!isNativeAndroidBridgeAvailable()) return false;
    try {
      if (typeof window.AndroidNative.hasLocationPermission === 'function' && !window.AndroidNative.hasLocationPermission()) {
        return true;
      }
      if (typeof window.AndroidNative.isLocationEnabled === 'function' && !window.AndroidNative.isLocationEnabled()) {
        return true;
      }
    } catch {}
    return false;
  }

  let browserGeoPermStatus = null;
  let lastObservedNativeOsReady = null;

  function triggerNativeSingleLocationFix() {
    if (!isNativeAndroidBridgeAvailable()) return false;
    try {
      if (typeof window.AndroidNative.requestNativeLocationFix === 'function') {
        window.AndroidNative.requestNativeLocationFix();
        return true;
      }
    } catch {}
    return false;
  }

  function consumeNativeCachedLocationSnapshot() {
    if (!isNativeAndroidBridgeAvailable() || isRiderBreakSilenceActive()) return false;
    try {
      if (typeof window.AndroidNative.getLastNativeLocationJson !== 'function') return false;
      const raw = window.AndroidNative.getLastNativeLocationJson();
      if (!raw) return false;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const lat = Number(parsed?.lat);
      const lng = Number(parsed?.lng);
      const accuracy = Number(parsed?.accuracy || 25);
      const rawTs = Number(parsed?.timestamp);
      const ts = (Number.isFinite(rawTs) && rawTs > 0) ? Math.min(Date.now(), rawTs) : 0;
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return false;
      if (!ts || Date.now() - ts > 10 * 60 * 1000) return false;
      if (riderLiveLocation.hasGps && (Number(riderLiveLocation.lastUpdated) || 0) >= ts) return false;
      return acceptPositionFix({
        coords: { latitude: lat, longitude: lng, accuracy: Number.isFinite(accuracy) ? accuracy : 25 },
        timestamp: ts,
        _isCachedSnapshot: true
      });
    } catch {
      return false;
    }
  }

  function initBrowserGeoPermissionWatcher() {
    if (browserGeoPermStatus || typeof navigator === 'undefined' || !navigator.permissions || typeof navigator.permissions.query !== 'function') {
      return;
    }
    try {
      navigator.permissions.query({ name: 'geolocation' }).then((status) => {
        if (!status || browserGeoPermStatus === status) return;
        browserGeoPermStatus = status;
        status.onchange = () => {
          if (isRiderBreakSilenceActive() || !isStaffSessionActive('rider')) return;
          if (status.state === 'granted') {
            gpsLastFailureReason = 'none';
            shouldRestartGpsWatch = true;
            ensureRiderGpsWatch();
            initRiderLiveGeolocation(true);
            triggerNativeSingleLocationFix();
          } else if (status.state === 'denied') {
            riderLiveLocation.hasGps = false;
            riderLiveLocation.lastUpdated = 0;
            applyGpsFailureState('permission_denied');
          }
        };
      }).catch(() => {});
    } catch {}
  }

  function triggerNativeGpsResolutionPrompt() {
    if (!isNativeAndroidBridgeAvailable()) return false;
    try {
      if (typeof window.AndroidNative.requestEnableGps === 'function') {
        window.AndroidNative.requestEnableGps();
        return true;
      }
    } catch (e) {
      console.warn('[Rider GPS] Native requestEnableGps bridge error:', e);
    }
    return false;
  }

  async function classifyGeolocationFailure(err) {
    const code = err && typeof err.code === 'number' ? err.code : 0;
    const msg = String((err && err.message) || '').toLowerCase();

    if (isNativeAndroidBridgeAvailable()) {
      try {
        if (
          typeof window.AndroidNative.hasLocationPermission === 'function' &&
          !window.AndroidNative.hasLocationPermission()
        ) {
          return 'permission_denied';
        }
        if (
          typeof window.AndroidNative.isLocationEnabled === 'function' &&
          !window.AndroidNative.isLocationEnabled()
        ) {
          return 'gps_off';
        }
        if (
          typeof window.AndroidNative.hasLocationPermission === 'function' &&
          window.AndroidNative.hasLocationPermission() &&
          typeof window.AndroidNative.isLocationEnabled === 'function' &&
          window.AndroidNative.isLocationEnabled()
        ) {
          return 'acquiring';
        }
      } catch {}
    }

    // Code 2 (POSITION_UNAVAILABLE) or Code 3 (TIMEOUT) means device GPS/Location switch is OFF or acquiring lock
    if (code === 2 || code === 3) {
      return 'gps_off';
    }

    // Some Android WebViews/browsers emit code 1 when system-wide Location toggle is disabled
    if (/location.*disabled|provider|location services|turned off|system location/i.test(msg)) {
      return 'gps_off';
    }

    if (code === 1) {
      if (typeof navigator !== 'undefined' && navigator.permissions && typeof navigator.permissions.query === 'function') {
        try {
          const status = await navigator.permissions.query({ name: 'geolocation' });
          if (status && (status.state === 'granted' || status.state === 'prompt')) {
            return 'gps_off';
          }
        } catch {}
      }
      return 'permission_denied';
    }

    return 'gps_off';
  }

  // Global callbacks invoked by MainActivity.java when OS location permission/toggle/FusedLocation updates
  if (typeof window !== 'undefined') {
    window.__onNativeGpsEnabled = () => {
      if (isRiderBreakSilenceActive()) {
        pendingGpsSyncCallback = null;
        pendingNativeResolutionCallback = null;
        return;
      }
      if (isManualGpsSyncInFlight) {
        shouldRestartGpsWatch = true;
        ensureRiderGpsWatch();
      }
      if (isManualGpsSyncInFlight || isGpsProbeInFlight) {
        return;
      }
      if (
        !pendingGpsSyncCallback &&
        !pendingNativeResolutionCallback &&
        riderLiveLocation.hasGps &&
        isRiderGpsSyncedAndFresh() &&
        activeGpsWatchId !== null &&
        (Date.now() - (riderLiveLocation.lastUpdated || 0) < 15000)
      ) {
        return;
      }
      if (!pendingGpsSyncCallback && pendingNativeResolutionCallback) {
        const deferred = pendingNativeResolutionCallback;
        pendingNativeResolutionCallback = null;
        if (deferred && typeof deferred.fn === 'function' && Date.now() <= deferred.expiresAt) {
          pendingGpsSyncCallback = deferred.fn;
        }
      }
      gpsLastFailureReason = 'none';
      shouldRestartGpsWatch = true;
      consumeNativeCachedLocationSnapshot();
      triggerNativeSingleLocationFix();
      if (!riderLiveLocation.hasGps) {
        updateGpsStatusBadge('inactive', '📍 Acquiring GPS lock...');
      }
      if (pendingGpsSyncCallback) {
        const cb = pendingGpsSyncCallback;
        pendingGpsSyncCallback = null;
        requestLiveGpsSyncForPickup(cb, { skipNativePrompt: true });
      } else {
        initRiderLiveGeolocation(true);
      }
    };

    window.__onNativeGpsDisabled = () => {
      if (isRiderBreakSilenceActive()) return;
      isManualGpsSyncInFlight = false;
      isGpsProbeInFlight = false;
      gpsProbeSeq += 1;
      clearTimeout(gpsFallbackTimeout);
      pendingGpsSyncCallback = null;
      pendingNativeResolutionCallback = null;
      riderLiveLocation.hasGps = false;
      riderLiveLocation.lastUpdated = 0;
      lastGpsBroadcastTime = 0;
      clearPersistedRiderGpsState();
      shouldRestartGpsWatch = true;
      lastObservedNativeOsReady = false;
      applyGpsFailureState('gps_off');
      renderPortal();
    };

    window.__onNativeLocationFix = (fix) => {
      if (!fix || isRiderBreakSilenceActive() || !isStaffSessionActive('rider')) return;
      const lat = Number(fix.lat ?? fix.latitude);
      const lng = Number(fix.lng ?? fix.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return;
      const accuracy = Number(fix.accuracy || 20);
      lastObservedNativeOsReady = true;
      acceptPositionFix({
        coords: {
          latitude: lat,
          longitude: lng,
          accuracy: Number.isFinite(accuracy) && accuracy > 0 ? accuracy : 20,
          heading: fix.heading ?? null,
          speed: fix.speed ?? null
        },
        timestamp: Number(fix.timestamp) || Date.now()
      });
    };

    window.__onNativePermissionResult = () => {
      if (typeof updateRiderAlertHealthBanner === 'function') updateRiderAlertHealthBanner();
      if (isRiderBreakSilenceActive() || !isStaffSessionActive('rider')) return;
      if (isNativeOsLocationReady()) {
        lastObservedNativeOsReady = true;
        window.__onNativeGpsEnabled();
      } else if (isNativeAndroidBridgeAvailable() && typeof window.AndroidNative.hasLocationPermission === 'function' && !window.AndroidNative.hasLocationPermission()) {
        applyGpsFailureState('permission_denied');
      }
    };
  }

  function updateGpsStatusBadge(status, label) {
    if (riderGpsPill && gpsStatusText) {
      riderGpsPill.className = `gps-status-pill ${status}`;
      gpsStatusText.textContent = label;
    }
    if (typeof updatePickupGpsGateUI === 'function') {
      updatePickupGpsGateUI();
    }
  }

  function resolvePositionFixTimestamp(pos) {
    const rawTs = Number(pos?.timestamp);
    if (Number.isFinite(rawTs) && rawTs > 0) {
      return Math.min(Date.now(), rawTs);
    }
    return Date.now();
  }

  function commitCoarseRiderLocation(pos, accuracy) {
    const prevGpsReady = isRiderGpsSyncedAndFresh();
    const prevWithinZone = isRiderWithinRestaurantPickupRadius();
    const fixTs = resolvePositionFixTimestamp(pos);

    gpsLastFailureReason = 'none';
    pendingNativeResolutionCallback = null;
    stopGpsAutoRetryLoop();

    riderLiveLocation.lat = pos.coords.latitude;
    riderLiveLocation.lng = pos.coords.longitude;
    riderLiveLocation.accuracy = Math.round(accuracy);
    riderLiveLocation.hasGps = true;
    riderLiveLocation.lastUpdated = fixTs;
    persistRiderGpsState();

    updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
    updatePickupGpsGateUI();
    updateLivePositionsOnMiniMaps();

    if (typeof pendingGpsSyncCallback === 'function') {
      const cb = pendingGpsSyncCallback;
      pendingGpsSyncCallback = null;
      try { cb(); } catch (e) { console.warn('[Rider GPS] Pending sync callback error:', e); }
    }

    if (
      activeTab === 'ready' &&
      (prevGpsReady !== isRiderGpsSyncedAndFresh() ||
        prevWithinZone !== isRiderWithinRestaurantPickupRadius())
    ) {
      renderPortal();
    }
  }

  function acceptPositionFix(pos) {
    if (!pos || !pos.coords) return false;
    if (isNativeOsLocationExplicitlyDisabled()) return false;
    const rawTs = Number(pos.timestamp);
    const hasValidRawTs = Number.isFinite(rawTs) && rawTs > 0;
    const fixTs = hasValidRawTs ? Math.min(Date.now(), rawTs) : Date.now();
    if (riderLiveLocation.hasGps && (pos._isCachedSnapshot || hasValidRawTs)) {
      const prevTs = Number(riderLiveLocation.lastUpdated) || 0;
      if (fixTs < prevTs || (pos._isCachedSnapshot && fixTs <= prevTs)) {
        return false;
      }
    }
    const accuracy = Number(pos.coords.accuracy || 0);
    if (!accuracy || accuracy <= 150) {
      handleGpsPosition(pos);
      return true;
    }
    // Preserve fresh accurate fixes (<=150m): never let coarse 151m-1000m fixes overwrite them
    const prevAccuracy = Number(riderLiveLocation.accuracy || 0);
    const hasFreshAccurateFix =
      riderLiveLocation.hasGps &&
      prevAccuracy > 0 &&
      prevAccuracy <= 150 &&
      isRiderGpsSyncedAndFresh() &&
      ((Date.now() - (Number(riderLiveLocation.lastUpdated) || 0)) <= 120000);
    if (hasFreshAccurateFix) {
      return false;
    }
    if (!riderLiveLocation.hasGps && accuracy <= 500) {
      commitCoarseRiderLocation(pos, accuracy);
      return true;
    }
    // Indoors with OS Location ON, accept steady Fused/network fixes up to 1000m so pairing stays locked without jittering live maps (<=150m stays in handleGpsPosition)
    if (accuracy <= 1000 && (isNativeOsLocationReady() || riderLiveLocation.hasGps || gpsLastFailureReason === 'acquiring')) {
      commitCoarseRiderLocation(pos, accuracy);
      return true;
    }
    return false;
  }

  function handleGpsPosition(pos) {
    if (pos.coords && pos.coords.accuracy && pos.coords.accuracy > 150) {
      // Discard excessively coarse GPS fixes (>150m) to prevent erratic tracker map jitter
      return;
    }
    const prevGpsReady = isRiderGpsSyncedAndFresh();
    const prevWithinZone = isRiderWithinRestaurantPickupRadius();
    const fixTs = resolvePositionFixTimestamp(pos);

    gpsLastFailureReason = 'none';
    pendingNativeResolutionCallback = null;
    stopGpsAutoRetryLoop();

    riderLiveLocation.lat = pos.coords.latitude;
    riderLiveLocation.lng = pos.coords.longitude;
    riderLiveLocation.accuracy = Math.round(pos.coords.accuracy || 10);
    riderLiveLocation.hasGps = true;
    riderLiveLocation.lastUpdated = fixTs;
    persistRiderGpsState();

    updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
    updatePickupGpsGateUI();
    updateLivePositionsOnMiniMaps();

    if (typeof pendingGpsSyncCallback === 'function') {
      const cb = pendingGpsSyncCallback;
      pendingGpsSyncCallback = null;
      try { cb(); } catch (e) { console.warn('[Rider GPS] Pending sync callback error:', e); }
    }

    if (
      activeTab === 'ready' &&
      (prevGpsReady !== isRiderGpsSyncedAndFresh() ||
        prevWithinZone !== isRiderWithinRestaurantPickupRadius())
    ) {
      renderPortal();
    }

    // Broadcast live rider location for customer map tracking sync
    try {
      const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
      const myPin = String(currentRider.pin || '').trim();
      const activeOrders = dataService.getOrders().filter(o => {
        if (!o) return false;
        const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
        return (o.status === 'on_the_way' || dataService.isOrderGoingToRestaurant(o)) &&
          (oPin === myPin || !oPin);
      });
      if (activeOrders.length === 0) return;

      // Throttle micro-jitter broadcasts if stationary (< 5m displacement and < 3s elapsed)
      const now = Date.now();
      const timeDelta = now - lastGpsBroadcastTime;
      let distanceMoved = 999;
      if (lastGpsBroadcastLat && lastGpsBroadcastLng) {
        distanceMoved = calculateStraightDistanceMeters(
          lastGpsBroadcastLat,
          lastGpsBroadcastLng,
          pos.coords.latitude,
          pos.coords.longitude
        );
      }
      if (timeDelta < 3000 && distanceMoved < 5 && lastGpsBroadcastTime > 0) {
        return;
      }
      lastGpsBroadcastTime = now;
      lastGpsBroadcastLat = pos.coords.latitude;
      lastGpsBroadcastLng = pos.coords.longitude;

      const orderIds = activeOrders.map(o => o.id);
      const activeOrderId = activeOrders[0] ? activeOrders[0].id : null;
      dataService.broadcastRiderLocation({
        orderId: activeOrderId,
        orderIds: orderIds,
        riderPin: currentRider.pin,
        riderName: currentRider.name,
        lat: riderLiveLocation.lat,
        lng: riderLiveLocation.lng,
        heading: pos.coords.heading || null,
        speed: pos.coords.speed || null,
        accuracy: riderLiveLocation.accuracy,
        timestamp: Date.now()
      });
    } catch (e) {
      console.warn('[Rider GPS] Broadcast failed:', e);
    }
  }

  let gpsFallbackTimeout = null;

  function applyGpsFailureState(reason) {
    if (isRiderBreakSilenceActive()) {
      pauseRiderBreakActivity();
      return;
    }
    gpsLastFailureReason = reason;
    if (reason === 'permission_denied') {
      riderLiveLocation.hasGps = false;
      clearPersistedRiderGpsState();
      updateGpsStatusBadge('error', '⚠️ GPS Permission Blocked');
      startGpsAutoRetryLoop();
    } else if (reason === 'acquiring') {
      // Device Location & permissions are ON, just waiting on weak/cold GPS signal
      if (!riderLiveLocation.hasGps) {
        updateGpsStatusBadge('inactive', '📍 Acquiring GPS...');
      } else if (isRiderGpsSyncedAndFresh()) {
        updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
      }
      startGpsAutoRetryLoop();
    } else {
      // 'gps_off': Device GPS switch is turned off or signal is temporarily unavailable — do NOT show Permission Blocked!
      if (!riderLiveLocation.hasGps) {
        updateGpsStatusBadge('inactive', '📍 GPS Off — Tap to Turn On');
      } else if (isRiderGpsSyncedAndFresh()) {
        updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
      }
      startGpsAutoRetryLoop();
    }
    updatePickupGpsGateUI();
  }

  function ensureRiderGpsWatch() {
    if (!('geolocation' in navigator)) return;
    if (activeGpsWatchId !== null && !shouldRestartGpsWatch) return;
    shouldRestartGpsWatch = false;
    if (activeGpsWatchId !== null && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(activeGpsWatchId);
      activeGpsWatchId = null;
    }
    try {
      activeGpsWatchId = navigator.geolocation.watchPosition(
        (pos) => acceptPositionFix(pos),
        async (err) => {
          console.warn('[Rider GPS] Watch update error:', err.message);
          if (err && (err.code === 1 || err.code === 2)) {
            shouldRestartGpsWatch = true;
          }
          if (isManualGpsSyncInFlight || isGpsProbeInFlight) {
            return;
          }
          const reason = await classifyGeolocationFailure(err);
          if (!riderLiveLocation.hasGps || reason === 'gps_off' || reason === 'permission_denied') {
            if (reason === 'gps_off' || reason === 'permission_denied') {
              riderLiveLocation.hasGps = false;
              riderLiveLocation.lastUpdated = 0;
              clearPersistedRiderGpsState();
            }
            applyGpsFailureState(reason);
          }
        },
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 5000 }
      );
    } catch {}
  }

  function initRiderLiveGeolocation(forceRetry = false) {
    if (isRiderBreakSilenceActive()) {
      pauseRiderBreakActivity();
      return;
    }
    initBrowserGeoPermissionWatcher();
    startNativeOsLocationMonitor();
    if (!('geolocation' in navigator)) {
      updateGpsStatusBadge('error', '⚠️ GPS Not Supported');
      return;
    }

    ensureRiderGpsWatch();
    consumeNativeCachedLocationSnapshot();
    triggerNativeSingleLocationFix();

    const now = Date.now();
    if (isGpsProbeInFlight) {
      return;
    }
    if (
      forceRetry &&
      riderLiveLocation.hasGps &&
      isRiderGpsSyncedAndFresh() &&
      activeGpsWatchId !== null &&
      (now - (riderLiveLocation.lastUpdated || 0) < 15000)
    ) {
      return;
    }
    if (forceRetry && activeGpsWatchId !== null && (now - lastGpsProbeAt < 2500)) {
      return;
    }
    isGpsProbeInFlight = true;
    lastGpsProbeAt = now;
    const probeSeq = ++gpsProbeSeq;

    if (riderLiveLocation.hasGps && isRiderGpsSyncedAndFresh()) {
      updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
    } else if (gpsLastFailureReason === 'gps_off') {
      updateGpsStatusBadge('inactive', '📍 GPS Off — Tap to Turn On');
    } else if (gpsLastFailureReason === 'acquiring') {
      updateGpsStatusBadge('inactive', '📍 Acquiring GPS...');
    } else {
      updateGpsStatusBadge('inactive', '📍 Waiting for GPS...');
    }

    // Safety fallback timer
    clearTimeout(gpsFallbackTimeout);
    gpsFallbackTimeout = setTimeout(() => {
      if (!riderLiveLocation.hasGps) {
        updateGpsStatusBadge(
          'inactive',
          gpsLastFailureReason === 'gps_off'
            ? '📍 GPS Off — Tap to Turn On'
            : (gpsLastFailureReason === 'acquiring' ? '📍 Acquiring GPS...' : '📍 Waiting for GPS...')
        );
      }
    }, 2000);

    // Attempt high accuracy position first (allowing recent OS cache so cold WebView doesn't stall)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (probeSeq !== gpsProbeSeq) return;
        isGpsProbeInFlight = false;
        clearTimeout(gpsFallbackTimeout);
        if (isRiderBreakSilenceActive()) return;
        acceptPositionFix(pos);
      },
      (err) => {
        if (probeSeq !== gpsProbeSeq) return;
        console.warn('[Rider GPS] High-accuracy fix standby:', err.message);
        if (isRiderBreakSilenceActive()) {
          isGpsProbeInFlight = false;
          clearTimeout(gpsFallbackTimeout);
          return;
        }
        // Fallback attempt: low accuracy (resolves via network/Wi-Fi or confirms GPS state)
        navigator.geolocation.getCurrentPosition(
          async (pos) => {
            if (probeSeq !== gpsProbeSeq) return;
            isGpsProbeInFlight = false;
            clearTimeout(gpsFallbackTimeout);
            if (isRiderBreakSilenceActive()) return;
            if (!acceptPositionFix(pos)) {
              // Coordinates were returned, so device Location & permission are ON — just too coarse (>1000m)
              applyGpsFailureState('acquiring');
            }
          },
          async (fallbackErr) => {
            if (probeSeq !== gpsProbeSeq) return;
            isGpsProbeInFlight = false;
            clearTimeout(gpsFallbackTimeout);
            if (isRiderBreakSilenceActive()) return;
            // Do not overwrite if native FusedLocation or watchPosition already locked during fallback window
            if (riderLiveLocation.hasGps && isRiderGpsSyncedAndFresh()) {
              updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
              return;
            }
            const reason = await classifyGeolocationFailure(fallbackErr || err);
            applyGpsFailureState(reason);
          },
          { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
        );
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 20000 }
    );
  }

  // Auto refresh GPS fix on tab visibility resume (e.g. returning from Google Maps)
  // Uses force=false so the 4s client throttle in dataService deduplicates simultaneous visibilitychange + focus events
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isStaffSessionActive('rider')) {
      initRiderLiveGeolocation(true);
      syncNativeRestaurantBaseUrl();
      if (typeof updateRiderAlertHealthBanner === 'function') updateRiderAlertHealthBanner();
      if (isRiderBreakSilenceActive()) return;
      syncNativeAcknowledgedRiderAlarms();
      maybeProactivelyRefreshRiderToken();
      try {
        Promise.resolve(dataService.syncOrdersFromSupabase(false)).then(() => {
          if (!isRiderBreakSilenceActive()) {
            syncNativeAcknowledgedRiderAlarms();
            scanRiderNewOrders();
          }
          checkExpiredDoorstepWaits();
        }).catch(() => {});
      } catch {}
    }
  });
  window.addEventListener('focus', () => {
    if (isStaffSessionActive('rider')) {
      initRiderLiveGeolocation(true);
      syncNativeRestaurantBaseUrl();
      if (typeof updateRiderAlertHealthBanner === 'function') updateRiderAlertHealthBanner();
      if (isRiderBreakSilenceActive()) return;
      syncNativeAcknowledgedRiderAlarms();
      maybeProactivelyRefreshRiderToken();
      try {
        Promise.resolve(dataService.syncOrdersFromSupabase(false)).then(() => {
          if (!isRiderBreakSilenceActive()) {
            syncNativeAcknowledgedRiderAlarms();
            scanRiderNewOrders();
          }
          checkExpiredDoorstepWaits();
        }).catch(() => {});
      } catch {}
    }
  });

  // Make GPS status pill interactive
  if (riderGpsPill) {
    riderGpsPill.style.cursor = 'pointer';
    riderGpsPill.title = 'Click to refresh GPS location fix';
    riderGpsPill.onclick = () => {
      if (riderLiveLocation.hasGps && isRiderGpsSyncedAndFresh()) {
        if (isRiderBreakSilenceActive()) {
          showToast('⏸️ GPS paused while On Break — toggle On Duty to resume live tracking.', 'info');
          return;
        }
        showToast(`📍 Location: ${riderLiveLocation.lat.toFixed(4)}, ${riderLiveLocation.lng.toFixed(4)} (Accuracy ±${riderLiveLocation.accuracy || 10}m)`, 'info');
        triggerRiderApkRefreshAndGpsSync();
      } else {
        if (isRiderBreakSilenceActive()) {
          showToast('⏸️ GPS paused while On Break — toggle On Duty to resume live tracking.', 'info');
          return;
        }
        triggerRiderApkRefreshAndGpsSync();
      }
    };
  }

  function updateLivePositionsOnMiniMaps() {
    const activeRows = document.querySelectorAll('.rider-order-row.row-active');
    activeRows.forEach(row => {
      try {
        const cleanId = row.getAttribute('data-cleanid');
        const stage = row.getAttribute('data-stage');
        if (stage === 'going_to_restaurant') {
          const pLat = Number(row.getAttribute('data-pickuplat'));
          const pLng = Number(row.getAttribute('data-pickuplng'));
          const targetLat = Number.isFinite(pLat) && pLat !== 0 ? pLat : RESTAURANT_COORDINATES.lat;
          const targetLng = Number.isFinite(pLng) && pLng !== 0 ? pLng : RESTAURANT_COORDINATES.lng;
          const isCornerPickup = row.getAttribute('data-pickupoutside') === 'true';
          const pickupLabel = isCornerPickup ? (row.getAttribute('data-pickupname') || 'corner') : 'restaurant';
          const distToRest = calculateDistanceKm(
            riderLiveLocation.lat,
            riderLiveLocation.lng,
            targetLat,
            targetLng
          );
          const distEl = document.getElementById(`dist-badge-${cleanId}`);
          if (distEl) {
            distEl.innerHTML = `<i class="fa-solid fa-store"></i> ${distToRest} km to ${escapeHtml(pickupLabel)}`;
          }
          const navBtn = document.getElementById(`btn-nav-${cleanId}`);
          if (navBtn) {
            navBtn.href = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(targetLat)},${encodeURIComponent(targetLng)}&travelmode=driving&dir_action=navigate`;
          }
          return;
        }
        const dropLat = parseFloat(row.getAttribute('data-droplat'));
        const dropLng = parseFloat(row.getAttribute('data-droplng'));
        if (!isNaN(dropLat) && !isNaN(dropLng)) {
          const d = calculateDistanceKm(riderLiveLocation.lat, riderLiveLocation.lng, dropLat, dropLng);
          const distEl = document.getElementById(`dist-badge-${cleanId}`);
          if (distEl) {
            distEl.innerHTML = `<i class="fa-solid fa-route"></i> ${d} km`;
          }
          const navBtn = document.getElementById(`btn-nav-${cleanId}`);
          if (navBtn) {
            const hasCustomerCoords = row.getAttribute('data-hascustomercoords') !== 'false';
            const dropAddress = row.getAttribute('data-dropaddr') || 'Ramanagara, Karnataka';
            navBtn.href = hasCustomerCoords
              ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dropLat)},${encodeURIComponent(dropLng)}&travelmode=driving&dir_action=navigate`
              : `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(cleanDeliveryAddress(dropAddress) + ', Ramanagara, Karnataka')}&travelmode=driving&dir_action=navigate`;
          }
        }
      } catch (err) {
        console.warn('Error updating live GPS navigation URLs:', err);
      }
    });
    if (typeof updateRiderRouteModalLivePosition === 'function') {
      updateRiderRouteModalLivePosition();
    }
  }

  // ========================================================
  // TOAST NOTIFICATION HELPER
  // ========================================================
  // TOAST NOTIFICATION ENGINE (Samsung One UI Top Floating Pill)
  // ========================================================
  function showToast(message, type = 'info') {
    return showSamsungToast(message, type, {
      container: toastContainer,
      appName: 'Delivery Fleet',
      duration: 3800
    });
  }
  window.showToast = showToast;

  // ========================================================
  // DUTY TOGGLE & OFF-DUTY / ON-BREAK SILENCE
  // ========================================================
  function isRiderBreakSilenceActive() {
    if (isDutyOn) return false;
    try {
      return !(typeof dataService.hasRiderActiveAssignedOrder === 'function' && dataService.hasRiderActiveAssignedOrder());
    } catch {
      return true;
    }
  }

  function stopRiderNoRiderReRingLoop() {
    if (riderNoRiderReRingInterval) {
      clearInterval(riderNoRiderReRingInterval);
      riderNoRiderReRingInterval = null;
    }
  }

  function startRiderNoRiderReRingLoop() {
    if (isRiderBreakSilenceActive() || !isStaffSessionActive('rider') || !isDutyOn) return;
    if (!riderNoRiderReRingInterval && typeof setInterval === 'function') {
      riderNoRiderReRingInterval = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        if (isRiderBreakSilenceActive() || !isStaffSessionActive('rider') || !isDutyOn) {
          stopRiderNoRiderReRingLoop();
          return;
        }
        checkRiderNoRiderReRingWaves();
      }, 10000);
    }
  }

  function pauseRiderBreakActivity() {
    stopRiderAlarm({ acknowledge: false });
    stopRiderNoRiderReRingLoop();
    clearNativeRiderTripNotification();
    stopGpsAutoRetryLoop();
    stopNativeOsLocationMonitor();
    if (gpsFallbackTimeout !== null) {
      clearTimeout(gpsFallbackTimeout);
      gpsFallbackTimeout = null;
    }
    if (activeGpsWatchId !== null && typeof navigator !== 'undefined' && 'geolocation' in navigator) {
      try { navigator.geolocation.clearWatch(activeGpsWatchId); } catch {}
      activeGpsWatchId = null;
    }
    pendingGpsSyncCallback = null;
    pendingNativeResolutionCallback = null;
    isGpsProbeInFlight = false;
    isManualGpsSyncInFlight = false;
    shouldRestartGpsWatch = false;
    gpsProbeSeq += 1;
    gpsLastFailureReason = 'none';
    releaseWakeLock();
    if (riderGpsPill && gpsStatusText) {
      riderGpsPill.className = 'gps-status-pill inactive';
      gpsStatusText.textContent = 'GPS Paused (On Break)';
    }
    if (typeof document !== 'undefined') {
      const gateBar = document.getElementById('rider-pickup-gps-gate');
      const gateText = document.getElementById('pickup-gps-gate-text');
      const gateBtnLabel = document.getElementById('btn-sync-live-gps-label');
      const btnSync = document.getElementById('btn-sync-live-gps');
      if (gateBar && gateText) {
        gateBar.className = 'pickup-gps-gate-bar gps-inactive';
        gateText.textContent = 'Paused (On Break) — Toggle On Duty';
        if (gateBtnLabel) gateBtnLabel.textContent = 'Re-Sync GPS';
        if (btnSync) btnSync.classList.remove('needs-gps');
      }
    }
    if (fullProfileGps) {
      fullProfileGps.textContent = 'GPS paused while On Break';
    }
    if (typeof closeRiderRouteModal === 'function') {
      closeRiderRouteModal();
    }
    if (typeof dataService.teardownRealtime === 'function') {
      dataService.teardownRealtime();
    }
  }

  function resumeRiderDutyActivity() {
    if (!isStaffSessionActive('rider')) return;
    requestWakeLock();
    if (restoreRiderGpsState() && isRiderGpsSyncedAndFresh()) {
      updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
    }
    initRiderLiveGeolocation(true);
    if (typeof dataService.resumeRiderDutySync === 'function') {
      dataService.resumeRiderDutySync();
    }
    startRiderNoRiderReRingLoop();
    checkRiderNoRiderReRingWaves();
  }

  function applyRiderDutyUI(onDuty) {
    isDutyOn = Boolean(onDuty);
    try { localStorage.setItem('quickbite_rider_duty_on', String(isDutyOn)); } catch {}
    if (riderDutyToggle) riderDutyToggle.checked = isDutyOn;
    const dutyLabel = document.getElementById('duty-toggle-label');
    if (dutyLabel) dutyLabel.textContent = isDutyOn ? 'On Duty' : 'On Break';
    if (isDutyOn) {
      if (riderStatusPill) riderStatusPill.className = 'rider-badge-status online';
      if (riderStatusText) riderStatusText.textContent = 'Online • Active';
      if (isStaffSessionActive('rider')) {
        startRiderNoRiderReRingLoop();
      }
    } else {
      stopRiderAlarm({ acknowledge: false });
      stopRiderNoRiderReRingLoop();
      if (riderStatusPill) riderStatusPill.className = 'rider-badge-status offline';
      if (riderStatusText) riderStatusText.textContent = 'Offline • On Break';
      if (isRiderBreakSilenceActive()) {
        pauseRiderBreakActivity();
      }
    }
    const shouldRunNativeService = isDutyOn && isStaffSessionActive('rider');
    if (shouldRunNativeService) {
      syncNativeRestaurantBaseUrl();
    }
    if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setDutyStatus === 'function') {
      try { window.AndroidNative.setDutyStatus(shouldRunNativeService); } catch {}
    }
    if (!shouldRunNativeService) {
      clearNativeRiderTripNotification();
    }
    if (typeof updateRiderAlertHealthBanner === 'function') updateRiderAlertHealthBanner();
  }

  function syncDutyStateFromRiderProfile(rider) {
    if (!rider) return;
    const cleanPin = String(rider.pin || '').trim();
    try {
      const pendingRaw = localStorage.getItem('quickbite_rider_duty_pending_sync');
      if (pendingRaw) {
        const pending = JSON.parse(pendingRaw);
        if (pending && String(pending.pin || '').trim() === cleanPin) {
          return;
        }
      }
    } catch {}
    if (rider.status === 'online' || rider.status === 'offline') {
      const serverDutyOn = rider.status !== 'offline';
      const wasDutyOn = isDutyOn;
      const missingLsDuty = typeof localStorage !== 'undefined' && localStorage.getItem('quickbite_rider_duty_on') === null;
      if (serverDutyOn !== isDutyOn || missingLsDuty) {
        applyRiderDutyUI(serverDutyOn);
        if (!wasDutyOn && serverDutyOn && isStaffSessionActive('rider')) {
          resumeRiderDutyActivity();
        }
      } else if (isStaffSessionActive('rider')) {
        if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setDutyStatus === 'function') {
          try { window.AndroidNative.setDutyStatus(Boolean(isDutyOn)); } catch {}
        }
      }
    } else if (isStaffSessionActive('rider')) {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setDutyStatus === 'function') {
        try { window.AndroidNative.setDutyStatus(Boolean(isDutyOn)); } catch {}
      }
    }
  }

  let dutyToggleSeq = 0;

  if (riderDutyToggle) {
    applyRiderDutyUI(isDutyOn);

    riderDutyToggle.addEventListener('change', (e) => {
      const nextDutyOn = Boolean(e.target.checked);
      const activeRider = dataService.getActiveRider();
      if (!activeRider || !activeRider.pin) {
        applyRiderDutyUI(!nextDutyOn);
        showToast('⚠️ Please unlock the Rider Portal with your PIN first.', 'warning');
        return;
      }

      const mySeq = ++dutyToggleSeq;
      applyRiderDutyUI(nextDutyOn);
      if (nextDutyOn) {
        if (getSystemNotificationPermission() === 'default') {
          requestSystemNotificationPermission().catch(() => {});
        } else if (getSystemNotificationPermission() === 'denied') {
          showToast('🔕 Order notifications are blocked! Enable notifications in Settings so order alarms ring.', 'warning');
          try {
            const promptKey = 'rider_notif_settings_prompted';
            if (!sessionStorage.getItem(promptKey) && typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.requestNotificationPermission === 'function') {
              sessionStorage.setItem(promptKey, '1');
              setTimeout(() => {
                try { window.AndroidNative.requestNotificationPermission(); } catch {}
              }, 600);
            }
          } catch {}
        }
        resumeRiderDutyActivity();
        syncNativeRiderTripNotification();
        showToast('🟢 You are now Online and receiving delivery tasks!', 'success');
      } else {
        clearNativeRiderTripNotification();
        showToast('⏸️ You are now Offline. Orders, GPS & alarms paused.', 'info');
      }

      dataService.setRiderDutyStatus(activeRider.pin, nextDutyOn).then((res) => {
        if (mySeq !== dutyToggleSeq) return;
        if (res && !res.success) {
          if (!res.queued) {
            applyRiderDutyUI(!nextDutyOn);
            if (!nextDutyOn) resumeRiderDutyActivity();
            showToast(`⚠️ ${res.error || 'Unable to update duty status on server'}`, 'warning');
          } else {
            showToast('⏳ Offline: Duty status saved locally and will sync when connected.', 'info');
          }
        }
      }).catch(() => {});
    });
  }

  // ========================================================
  // PARSE NUMERIC CASH AMOUNT
  // ========================================================
  function extractCashAmount(totalStr) {
    if (typeof totalStr === 'number') return totalStr;
    if (!totalStr) return 0;
    const cleaned = String(totalStr).replace(/[^0-9.]/g, '');
    const num = parseFloat(cleaned);
    return isNaN(num) ? 0 : Math.round(num);
  }

  // Determine if order is COD or Prepaid
  function isCashOnDelivery(order) {
    if (!order) return true;
    const payStatus = String(order.paymentStatus || order.payment_status || '').toLowerCase();
    const cfPayStatus = String(order.cfPaymentStatus || order.cf_payment_status || '').toUpperCase();
    const method = (order.paymentMethod || order.payment_method || '').toLowerCase();
    const isCodMethod = method === 'cod' || method.includes('cash on delivery') || method.includes('pay on delivery') || method.includes('cash');
    const isMidPaidFlag = Boolean(order.addressDetails?.paidMidDelivery || order.address_details?.paidMidDelivery);
    if (
      order.isPaidOnline === true ||
      order.is_paid_online === true ||
      cfPayStatus === 'SUCCESS' ||
      isMidPaidFlag ||
      (payStatus === 'paid' && !isCodMethod && !(Number(order.cashCollected || order.cash_collected || 0) > 0))
    ) {
      return false;
    }
    const methodOrStatus = (order.paymentMethod || order.payment_method || order.paymentStatus || '').toLowerCase();
    if (methodOrStatus.includes('online') || methodOrStatus.includes('card') || methodOrStatus.includes('upi') || methodOrStatus.includes('prepaid')) {
      return false;
    }
    return true; // Default to COD in QuickBite
  }

  function isPaidMidDeliveryOrder(order) {
    if (!order || isCashOnDelivery(order)) return false;
    const addr = (order.addressDetails && typeof order.addressDetails === 'object')
      ? order.addressDetails
      : ((order.address_details && typeof order.address_details === 'object') ? order.address_details : {});
    const cfId = String(order.cfOrderId || order.cf_order_id || '');
    return Boolean(addr.paidMidDelivery || cfId.startsWith('midpay_') || cfId.includes('_midpay_'));
  }

  const knownRiderCodOrderIds = new Set();
  const alertedRiderMidPayIds = new Set();

  // Calculate road network distance between two lat/lng points in KM (calibrated for street routing)
  function calculateDistanceKm(lat1, lon1, lat2, lon2) {
    if (!lat1 || !lon1 || !lat2 || !lon2) return 1.8;
    const R = 6371; // km
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    const straightKm = R * c;
    const roadKm = straightKm * 1.35;
    return parseFloat(roadKm.toFixed(1));
  }

  // Maximum allowed radius from customer drop location to mark order delivered (Anti-Arbitrage Defense)
  const MAX_DOORSTEP_GEOFENCE_METERS = 500;
  // Maximum allowed radius from Savera Paradise restaurant to pick/claim an order (3 km = 3000m)
  const MAX_RESTAURANT_PICKUP_RADIUS_METERS = 3000;

  // Direct straight-line distance in meters between two lat/lng coordinates for geofence validation
  function calculateStraightDistanceMeters(lat1, lon1, lat2, lon2) {
    if (!lat1 || !lon1 || !lat2 || !lon2) return Infinity;
    const R = 6371000; // Earth radius in meters
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c);
  }

  function isRiderGpsSyncedAndFresh() {
    if (!riderLiveLocation.hasGps || !riderLiveLocation.lat || !riderLiveLocation.lng) {
      return false;
    }
    if (isNativeAndroidBridgeAvailable()) {
      try {
        if (typeof window.AndroidNative.hasLocationPermission === 'function' && !window.AndroidNative.hasLocationPermission()) {
          return false;
        }
        if (typeof window.AndroidNative.isLocationEnabled === 'function' && !window.AndroidNative.isLocationEnabled()) {
          return false;
        }
      } catch {}
    }
    const maxWindowMs = isNativeOsLocationReady() ? (30 * 60 * 1000) : (10 * 60 * 1000);
    return (Date.now() - (riderLiveLocation.lastUpdated || 0) <= maxWindowMs);
  }

  function getRiderDistanceFromPickupTargetMeters(order = null) {
    if (!isRiderGpsSyncedAndFresh()) return Infinity;
    const targets = order
      ? getOrderPickupTargets(order)
      : [{ lat: RESTAURANT_COORDINATES.lat, lng: RESTAURANT_COORDINATES.lng }];
    let minMeters = Infinity;
    for (const target of targets) {
      const dist = calculateStraightDistanceMeters(
        riderLiveLocation.lat,
        riderLiveLocation.lng,
        target.lat,
        target.lng
      );
      if (Number.isFinite(dist) && dist < minMeters) {
        minMeters = dist;
      }
    }
    return minMeters;
  }

  function getRiderDistanceFromRestaurantMeters() {
    return getRiderDistanceFromPickupTargetMeters(null);
  }

  function isRiderWithinRestaurantPickupRadius(order = null) {
    const distMeters = getRiderDistanceFromPickupTargetMeters(order);
    return Number.isFinite(distMeters) && distMeters <= MAX_RESTAURANT_PICKUP_RADIUS_METERS;
  }

  function getRiderActiveOrdersList() {
    const currentRider = dataService.getActiveRider();
    if (!currentRider || !currentRider.pin) return [];
    const pin = String(currentRider.pin).trim();
    return dataService.getOrders().filter(o => {
      if (!o) return false;
      const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      if (oPin !== pin) return false;
      return o.status === 'on_the_way' || dataService.isOrderGoingToRestaurant(o);
    });
  }

  function getRiderCurrentActiveOrder(excludeOrderId = null) {
    const currentRider = dataService.getActiveRider();
    if (!currentRider || !currentRider.pin) return null;
    const cleanExclude = excludeOrderId ? String(excludeOrderId).trim().replace(/^#/, '') : '';
    const maxOrders = dataService.getRiderMaxActiveOrders(currentRider.pin);
    const activeList = getRiderActiveOrdersList().filter(
      o => !cleanExclude || String(o.id || '').trim().replace(/^#/, '') !== cleanExclude
    );
    const otwOrders = activeList.filter(o => o.status === 'on_the_way');
    if (otwOrders.length > 0) {
      const withinCounterZone = isRiderGpsSyncedAndFresh() &&
        (isRiderWithinRestaurantPickupRadius(otwOrders[0]) || isRiderWithinRestaurantPickupRadius());
      const now = Date.now();
      const allRecentPickup = otwOrders.every(o => {
        const pickedAt = Number(o?.addressDetails?.pickedUpAt || o?.pickedUpAt || 0);
        return pickedAt > 0 && (now - pickedAt) <= 3 * 60 * 1000;
      });
      if (maxOrders > 1 && activeList.length < maxOrders && (withinCounterZone || allRecentPickup)) {
        return null;
      }
      return otwOrders[0];
    }
    if (activeList.length >= maxOrders) return activeList[0];
    return null;
  }

  function syncReadyPickupButtonsWithGpsState(gpsReady) {
    if (!riderOrdersList || activeTab !== 'ready') return;
    const buttons = riderOrdersList.querySelectorAll(
      '.btn-row-pickup[data-action="start-delivery"]:not(.btn-row-pickup-locked):not(.btn-row-pickup-waiting):not(.btn-row-pickup-out-of-range)'
    );
    buttons.forEach((btn) => {
      if (!btn || btn.disabled) return;
      btn.classList.toggle('needs-gps-sync', !gpsReady);
      const iconEl = btn.querySelector('i');
      if (iconEl) {
        iconEl.className = `fa-solid ${gpsReady ? 'fa-bolt' : 'fa-location-crosshairs'}`;
      }
      const textEl = btn.querySelector('span');
      if (textEl) {
        textEl.textContent = gpsReady ? 'Take Order' : 'Sync GPS & Take Order';
      }
      const readyTitle = btn.getAttribute('data-ready-title') || 'One-tap to take order and head to restaurant';
      btn.title = gpsReady ? readyTitle : 'Tap to Sync Live GPS & Take Order';
    });
  }

  function updatePickupGpsGateUI() {
    const gateBar = document.getElementById('rider-pickup-gps-gate');
    const gateText = document.getElementById('pickup-gps-gate-text');
    const gateBtnLabel = document.getElementById('btn-sync-live-gps-label');
    const btnSync = document.getElementById('btn-sync-live-gps');
    if (!gateBar || !gateText) return;

    if (isRiderBreakSilenceActive()) {
      gateBar.className = 'pickup-gps-gate-bar gps-inactive';
      gateText.textContent = 'Paused (On Break) — Toggle On Duty';
      if (gateBtnLabel) gateBtnLabel.textContent = 'Re-Sync GPS';
      if (btnSync) btnSync.classList.remove('needs-gps');
      if (fullProfileGps) fullProfileGps.textContent = 'GPS paused while On Break';
      syncReadyPickupButtonsWithGpsState(isRiderGpsSyncedAndFresh());
      return;
    }

    const currentRider = dataService.getActiveRider();
    const maxOrders = dataService.getRiderMaxActiveOrders(currentRider?.pin);

    const gpsReady = isRiderGpsSyncedAndFresh();
    if (btnSync) {
      btnSync.classList.toggle('needs-gps', !gpsReady);
    }
    syncReadyPickupButtonsWithGpsState(gpsReady);
    if (typeof syncRiderRouteModalState === 'function') {
      syncRiderRouteModalState();
    }

    if (!gpsReady) {
      gateBar.className = 'pickup-gps-gate-bar gps-required';
      if (gpsLastFailureReason === 'gps_off') {
        gateText.textContent = 'GPS OFF — Tap Sync above';
        if (gateBtnLabel) gateBtnLabel.textContent = 'Turn On Device GPS';
        if (fullProfileGps) fullProfileGps.textContent = 'Device GPS turned off — tap Sync GPS';
      } else if (gpsLastFailureReason === 'permission_denied') {
        gateText.textContent = 'Location blocked — Allow GPS';
        if (gateBtnLabel) gateBtnLabel.textContent = 'Allow Location';
        if (fullProfileGps) fullProfileGps.textContent = 'Location permission blocked in browser/app';
      } else if (gpsLastFailureReason === 'acquiring') {
        gateText.textContent = 'Weak GPS — Move to open area';
        if (gateBtnLabel) gateBtnLabel.textContent = 'Retry GPS';
        if (fullProfileGps) fullProfileGps.textContent = 'Location ON — waiting for stronger GPS lock...';
      } else {
        gateText.textContent = 'Turn on GPS within 3 km';
        if (gateBtnLabel) gateBtnLabel.textContent = 'Sync Live GPS';
        if (fullProfileGps) fullProfileGps.textContent = 'Acquiring live GPS fix...';
      }
      return;
    }

    const distMeters = getRiderDistanceFromRestaurantMeters();
    const distLabel = Number.isFinite(distMeters)
      ? (distMeters >= 1000 ? `${(distMeters / 1000).toFixed(2)} km` : `${distMeters}m`)
      : 'synced';
    const withinZone = Number.isFinite(distMeters) && distMeters <= MAX_RESTAURANT_PICKUP_RADIUS_METERS;
    gateBar.className = withinZone ? 'pickup-gps-gate-bar gps-synced' : 'pickup-gps-gate-bar gps-out-of-zone';
    gateText.textContent = withinZone
      ? `${distLabel} • Max ${maxOrders} active`
      : `${distLabel} away (>3 km)`;
    if (fullProfileGps) {
      const acc = Number.isFinite(Number(riderLiveLocation?.accuracy)) ? ` (±${Math.round(riderLiveLocation.accuracy)}m)` : '';
      fullProfileGps.textContent = withinZone
        ? `${distLabel} from hub${acc} • Within 3 km pickup zone`
        : `${distLabel} from hub${acc} • Move within 3 km for pickup`;
    }
    if (gateBtnLabel) gateBtnLabel.textContent = 'Re-Sync GPS';
  }

  // ========================================================
  // RIDER APK RE-SYNC & LIVE GPS SYNCHRONIZATION CONTROLLER
  // Guarantees the APK is refreshed first before syncing GPS
  // ========================================================
  function triggerRiderApkRefreshAndGpsSync() {
    try {
      const now = Date.now().toString();
      if (typeof localStorage !== 'undefined') localStorage.setItem('quickbite_pending_gps_resync', now);
      if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('quickbite_pending_gps_resync', now);
    } catch {}

    const btnSyncLiveGps = document.getElementById('btn-sync-live-gps');
    if (btnSyncLiveGps) {
      btnSyncLiveGps.classList.add('refreshing');
      const icon = btnSyncLiveGps.querySelector('i');
      if (icon) icon.className = 'fa-solid fa-arrows-rotate fa-spin';
      const label = document.getElementById('btn-sync-live-gps-label');
      if (label) label.textContent = 'Syncing...';
    }

    if (riderGpsPill && gpsStatusText) {
      riderGpsPill.className = 'gps-status-pill inactive';
      gpsStatusText.textContent = '🔄 Refreshing App...';
    }

    if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.triggerVibration === 'function') {
      try { window.AndroidNative.triggerVibration(); } catch {}
    } else if (typeof navigator !== 'undefined' && navigator.vibrate) {
      try { navigator.vibrate([30, 40, 30]); } catch {}
    }

    showToast('🔄 Refreshing App & syncing GPS...', 'info');

    // Trigger full APK / WebView refresh first
    setTimeout(() => {
      if (isNativeAndroidBridgeAvailable() && typeof window.AndroidNative.reloadApp === 'function') {
        try {
          window.AndroidNative.reloadApp();
          return;
        } catch (e) {
          console.warn('[Rider GPS] Native reloadApp error:', e);
        }
      }
      try {
        if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
          window.location.reload();
          return;
        }
      } catch (err) {
        console.warn('[Rider GPS] window.location.reload fallback:', err);
      }
      // Non-browser fallback: directly sync GPS if reload is unavailable
      checkAndHandlePendingGpsResync();
    }, 200);
  }

  function checkAndHandlePendingGpsResync() {
    let hasPending = false;
    try {
      const rawResync = (typeof localStorage !== 'undefined' ? localStorage.getItem('quickbite_pending_gps_resync') : null) ||
                        (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('quickbite_pending_gps_resync') : null);
      if (rawResync) {
        if (typeof localStorage !== 'undefined') localStorage.removeItem('quickbite_pending_gps_resync');
        if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem('quickbite_pending_gps_resync');
        const elapsed = Date.now() - Number(rawResync);
        if (Number.isFinite(elapsed) && elapsed < 30000) {
          hasPending = true;
        }
      }
    } catch {}

    if (hasPending) {
      // Clear restored cache flag so explicit Re-Sync failure doesn't masquerade as freshly synced
      riderLiveLocation.hasGps = false;
      riderLiveLocation.lastUpdated = 0;
      showToast('📍 App refreshed! Acquiring live GPS...', 'info');
      updateGpsStatusBadge('inactive', '📍 Syncing GPS...');
      setTimeout(() => {
        requestLiveGpsSyncForPickup();
      }, 250);
    }
    return hasPending;
  }

  function requestLiveGpsSyncForPickup(onSynced, options = {}) {
    if (!('geolocation' in navigator)) {
      showToast('⚠️ Location Required: GPS is not supported on this device.', 'error');
      return;
    }

    if (!options.force && isRiderGpsSyncedAndFresh()) {
      gpsLastFailureReason = 'none';
      pendingNativeResolutionCallback = null;
      stopGpsAutoRetryLoop();
      updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
      if (typeof onSynced === 'function') {
        onSynced();
      }
      return;
    }

    const hadOnSyncedCallback = typeof onSynced === 'function';
    if (hadOnSyncedCallback) {
      pendingGpsSyncCallback = onSynced;
    }
    pendingNativeResolutionCallback = null;

    if (isManualGpsSyncInFlight) {
      return;
    }
    isManualGpsSyncInFlight = true;
    stopGpsAutoRetryLoop();
    const syncStartedAt = Date.now();
    ensureRiderGpsWatch();
    triggerNativeSingleLocationFix();

    // If inside the Native Android Rider APK and OS GPS or permission is off, immediately trigger the native system Turn-On-Location popup
    let nativePromptTriggered = false;
    if (!options.skipNativePrompt && isNativeAndroidBridgeAvailable()) {
      try {
        const hasPerm = typeof window.AndroidNative.hasLocationPermission === 'function'
          ? Boolean(window.AndroidNative.hasLocationPermission())
          : true;
        const gpsOn = typeof window.AndroidNative.isLocationEnabled === 'function'
          ? Boolean(window.AndroidNative.isLocationEnabled())
          : true;
        if (!hasPerm || !gpsOn) {
          nativePromptTriggered = triggerNativeGpsResolutionPrompt();
        }
      } catch {}
    }

    showToast('📍 Requesting live GPS location...', 'info');
    updateGpsStatusBadge('inactive', '📍 Requesting GPS...');

    const handleSuccess = (pos) => {
      if (isNativeOsLocationExplicitlyDisabled()) {
        handleFailure({ code: 2, message: 'Device location disabled' });
        return;
      }
      isManualGpsSyncInFlight = false;
      gpsLastFailureReason = 'none';
      pendingNativeResolutionCallback = null;
      stopGpsAutoRetryLoop();
      const cb = pendingGpsSyncCallback;
      pendingGpsSyncCallback = null;

      // Accept explicit user sync even if coarse up to 1000m, preferring handleGpsPosition when accurate
      if (pos?.coords) {
        if (!pos.coords.accuracy || pos.coords.accuracy <= 150) {
          handleGpsPosition(pos);
        } else if (pos.coords.accuracy <= 1000) {
          commitCoarseRiderLocation(pos, pos.coords.accuracy);
        } else {
          ensureRiderGpsWatch();
          applyGpsFailureState('acquiring');
          showToast('📡 GPS signal weak: Still acquiring lock in background — step toward an open area and try again.', 'warning');
          return;
        }
      }
      ensureRiderGpsWatch();
      renderPortal();
      try {
        dataService.syncOrdersFromSupabase(true).then(() => {
          renderPortal();
        });
      } catch {}
      if (typeof cb === 'function') {
        cb();
      } else if (!hadOnSyncedCallback) {
        const distMeters = getRiderDistanceFromRestaurantMeters();
        const distLabel = Number.isFinite(distMeters)
          ? (distMeters >= 1000 ? `${(distMeters / 1000).toFixed(2)} km` : `${distMeters}m`)
          : '--';
        if (isRiderWithinRestaurantPickupRadius()) {
          showToast(`✅ Live GPS synced (${distLabel} from Savera Paradise — within 3 km zone).`, 'success');
        } else {
          showToast(`📍 GPS synced (${distLabel} away) — Move within 3 km of Savera Paradise to pick an order.`, 'warning');
        }
      }
    };

    const handleFailure = async (err) => {
      isManualGpsSyncInFlight = false;
      pendingGpsSyncCallback = null;
      if (
        riderLiveLocation.hasGps &&
        isRiderGpsSyncedAndFresh() &&
        (riderLiveLocation.lastUpdated || 0) >= syncStartedAt
      ) {
        gpsLastFailureReason = 'none';
        pendingNativeResolutionCallback = null;
        stopGpsAutoRetryLoop();
        updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
        updatePickupGpsGateUI();
        renderPortal();
        if (!hadOnSyncedCallback) {
          const distMeters = getRiderDistanceFromRestaurantMeters();
          const distLabel = Number.isFinite(distMeters)
            ? (distMeters >= 1000 ? `${(distMeters / 1000).toFixed(2)} km` : `${distMeters}m`)
            : '--';
          if (isRiderWithinRestaurantPickupRadius()) {
            showToast(`✅ Live GPS synced (${distLabel} from Savera Paradise — within 3 km zone).`, 'success');
          } else {
            showToast(`📍 GPS synced (${distLabel} away) — Move within 3 km of Savera Paradise to pick an order.`, 'warning');
          }
        }
        return;
      }
      const reason = await classifyGeolocationFailure(err);
      ensureRiderGpsWatch();
      applyGpsFailureState(reason);

      if (reason === 'permission_denied') {
        if (!options.skipNativePrompt) {
          triggerNativeGpsResolutionPrompt();
        }
        showToast('⚠️ Location Permission Blocked: Please allow Location access in your browser or app settings.', 'error');
      } else if (reason === 'acquiring') {
        // Location & permission are already ON; do not bounce into Play Services resolution dialog
        showToast('📡 GPS signal weak: Still acquiring lock in background — step toward an open area and try again.', 'warning');
      } else {
        // Device GPS hardware toggle is OFF — prompt system dialog & preserve deferred callback for native OK
        let prompted = nativePromptTriggered;
        if (!options.skipNativePrompt && !prompted) {
          prompted = triggerNativeGpsResolutionPrompt();
        }
        if (hadOnSyncedCallback && prompted) {
          pendingNativeResolutionCallback = { fn: onSynced, expiresAt: Date.now() + 20000 };
        }
        showToast('📍 Device GPS is OFF: Please turn on Location in the system popup or top settings shade — retrying automatically...', 'warning');
      }
    };

    // Use maximumAge: 0 on explicit user tap so Mobile Chrome / WebView triggers the OS "Turn on device location" prompt
    navigator.geolocation.getCurrentPosition(
      handleSuccess,
      (err) => {
        navigator.geolocation.getCurrentPosition(
          handleSuccess,
          (fallbackErr) => handleFailure(fallbackErr || err),
          { enableHighAccuracy: false, timeout: 6000, maximumAge: 30000 }
        );
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 }
    );
  }

  const btnSyncLiveGps = document.getElementById('btn-sync-live-gps');
  if (btnSyncLiveGps) {
    btnSyncLiveGps.addEventListener('click', () => {
      triggerRiderApkRefreshAndGpsSync();
    });
  }

  // Intelligent coordinate resolver: guarantees rider navigates to customer's exact pinned doorstep
  function getOrderDropCoordinates(order) {
    // 1. Direct addressDetails
    if (order && order.addressDetails &&
        !isNaN(Number(order.addressDetails.lat)) && Number(order.addressDetails.lat) !== 0 &&
        !isNaN(Number(order.addressDetails.lng)) && Number(order.addressDetails.lng) !== 0) {
      return {
        lat: Number(order.addressDetails.lat),
        lng: Number(order.addressDetails.lng),
        hasCustomerCoords: true,
        source: 'addressDetails'
      };
    }

    // 2. Direct top-level lat / lng
    if (order && !isNaN(Number(order.lat)) && Number(order.lat) !== 0 && !isNaN(Number(order.lng)) && Number(order.lng) !== 0) {
      return {
        lat: Number(order.lat),
        lng: Number(order.lng),
        hasCustomerCoords: true,
        source: 'order'
      };
    }

    // 3. Fallback: restaurant central coordinates
    return {
      lat: RESTAURANT_COORDINATES.lat,
      lng: RESTAURANT_COORDINATES.lng,
      hasCustomerCoords: false,
      source: 'restaurant'
    };
  }

  // ========================================================
  // NATIVE LIVE DELIVERY PROGRESS NOTIFICATION SYNC
  // ========================================================
  function clearNativeRiderTripNotification() {
    if (lastNativeTripPayloadJson === '') return;
    lastNativeTripPayloadJson = '';
    if (
      typeof window !== 'undefined' &&
      window.AndroidNative &&
      typeof window.AndroidNative.clearRiderTripNotification === 'function'
    ) {
      try {
        window.AndroidNative.clearRiderTripNotification();
      } catch {}
    }
  }

  function syncNativeRiderTripNotification() {
    if (typeof window === 'undefined' || !window.AndroidNative) return;
    if (!isStaffSessionActive('rider') || !isDutyOn || isRiderBreakSilenceActive()) {
      clearNativeRiderTripNotification();
      return;
    }
    const currentRider = dataService.getActiveRider();
    const riderPinStr = String(currentRider?.pin || '').trim();
    if (!currentRider || !riderPinStr) {
      clearNativeRiderTripNotification();
      return;
    }

    const allOrders = dataService.getOrders() || [];
    const myActiveOrders = allOrders.filter((o) => {
      if (!o) return false;
      const assignedPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      if (!assignedPin || assignedPin !== riderPinStr) return false;
      if (o.status === 'on_the_way') return true;
      return dataService.isOrderGoingToRestaurant(o) || o.status === 'ready_for_pickup';
    });

    if (myActiveOrders.length === 0) {
      clearNativeRiderTripNotification();
      return;
    }

    const stageRank = (o) => {
      if (o.status === 'on_the_way') return 0;
      if (o.status === 'ready_for_pickup') return 1;
      return 2;
    };
    myActiveOrders.sort((a, b) => {
      const ra = stageRank(a);
      const rb = stageRank(b);
      if (ra !== rb) return ra - rb;
      return Number(a.createdAt || 0) - Number(b.createdAt || 0);
    });

    const primaryOrder = myActiveOrders[0];
    const stage = primaryOrder.status === 'on_the_way'
      ? 'on_the_way'
      : (primaryOrder.status === 'ready_for_pickup' ? 'ready_for_pickup' : 'heading_to_pickup');
    const progress = stage === 'on_the_way' ? 75 : (stage === 'ready_for_pickup' ? 50 : 30);

    const pickupTarget = getOrderPickupTarget(primaryOrder, riderLiveLocation);
    const storeSettings = typeof dataService.getSettings === 'function' ? (dataService.getSettings() || {}) : {};
    const pickupName = pickupTarget?.isOutsideCorner
      ? (String(pickupTarget.name || '').trim() || 'Pickup Point')
      : (String(storeSettings.restaurantName || '').trim() || 'Pickup Point');

    const pickupCode = String(
      primaryOrder.pickupCode ||
      primaryOrder.pickup_code ||
      (primaryOrder.id ? String(primaryOrder.id).replace(/\D/g, '').slice(-4) : '')
    ).trim();

    const customerName = String(primaryOrder.customerName || primaryOrder.customer_name || 'Customer').trim() || 'Customer';
    const rawAddrs = typeof dataService.getAllAddressesRaw === 'function' ? dataService.getAllAddressesRaw() : [];
    const rawPhone = extractPhoneFromOrder(primaryOrder, rawAddrs) || primaryOrder.customerPhone || primaryOrder.customer_phone || primaryOrder.phone || '';
    const phoneDigits = String(rawPhone).replace(/\D/g, '');
    const customerPhone = phoneDigits.length >= 10 ? `+91${phoneDigits.slice(-10)}` : '';

    const rawDropAddr = primaryOrder.deliveryAddress || `${primaryOrder.addressDetails?.flatNo || ''} ${primaryOrder.addressDetails?.area || ''}`.trim();
    const shortAddress = cleanDeliveryAddress(rawDropAddr).slice(0, 90);

    const dropCoords = getOrderDropCoordinates(primaryOrder);
    const savedDist = parseFloat(primaryOrder?.addressDetails?.distanceKm || primaryOrder?.distance_km || primaryOrder?.distanceKm || 0);
    const roadDistToDrop = dropCoords.hasCustomerCoords
      ? ((typeof dataService.calculateRoadDistanceSync === 'function' ? dataService.calculateRoadDistanceSync(dropCoords.lat, dropCoords.lng) : 0) ||
         calculateDistanceKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, dropCoords.lat, dropCoords.lng))
      : 0;
    const payoutBaseDist = (savedDist > 0 ? savedDist : roadDistToDrop) || null;

    let displayDistKm = payoutBaseDist;
    if (stage === 'on_the_way' && riderLiveLocation.hasGps && riderLiveLocation.lat && riderLiveLocation.lng && dropCoords.hasCustomerCoords) {
      displayDistKm = calculateDistanceKm(riderLiveLocation.lat, riderLiveLocation.lng, dropCoords.lat, dropCoords.lng);
    } else if (stage !== 'on_the_way' && riderLiveLocation.hasGps && riderLiveLocation.lat && riderLiveLocation.lng && pickupTarget?.lat && pickupTarget?.lng) {
      displayDistKm = calculateDistanceKm(riderLiveLocation.lat, riderLiveLocation.lng, pickupTarget.lat, pickupTarget.lng);
    }
    const distanceKm = (Number.isFinite(Number(displayDistKm)) && Number(displayDistKm) > 0)
      ? Math.round(Number(displayDistKm) * 10) / 10
      : null;

    let estimatedPayout = null;
    try {
      const shiftStartMs = typeof getShiftStartTimeMs === 'function' ? getShiftStartTimeMs() : 0;
      const deliveredCount = allOrders.filter((o) => {
        if (!o || o.status !== 'delivered') return false;
        const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
        if (oPin !== riderPinStr) return false;
        const oTs = Number(o.deliveredAt || o.updatedAt || o.claimedAt || o.createdAt || 0);
        return !oTs || !shiftStartMs || oTs >= shiftStartMs;
      }).length;
      const payoutCfg = typeof dataService.getPayoutConfig === 'function' ? dataService.getPayoutConfig() : null;
      const payoutInput = payoutBaseDist > 0
        ? { ...primaryOrder, addressDetails: { ...(primaryOrder.addressDetails || {}), distanceKm: payoutBaseDist } }
        : primaryOrder;
      const payoutRes = dataService.calculateOrderPayout(payoutInput, deliveredCount + 1, payoutCfg);
      if (payoutRes && Number.isFinite(Number(payoutRes.amount)) && Number(payoutRes.amount) > 0) {
        estimatedPayout = Math.round(Number(payoutRes.amount) * 100) / 100;
      }
    } catch {}

    const isCod = isCashOnDelivery(primaryOrder);
    const paymentMode = isCod
      ? 'cod'
      : ((primaryOrder.doorstepUpi || primaryOrder.doorstep_upi)
        ? 'doorstep_upi'
        : (isPaidMidDeliveryOrder(primaryOrder) ? 'mid_paid' : 'paid'));
    const codAmount = isCod ? extractCashAmount(primaryOrder.total) : 0;

    const rawDropLat = Number(dropCoords.lat);
    const rawDropLng = Number(dropCoords.lng);
    const hasValidDrop = Boolean(
      dropCoords.hasCustomerCoords &&
      Number.isFinite(rawDropLat) && Number.isFinite(rawDropLng) &&
      rawDropLat >= -90 && rawDropLat <= 90 &&
      rawDropLng >= -180 && rawDropLng <= 180 &&
      !(rawDropLat === 0 && rawDropLng === 0)
    );
    const rawPickupLat = Number(pickupTarget?.lat);
    const rawPickupLng = Number(pickupTarget?.lng);
    const hasValidPickup = Boolean(
      Number.isFinite(rawPickupLat) && Number.isFinite(rawPickupLng) &&
      rawPickupLat >= -90 && rawPickupLat <= 90 &&
      rawPickupLng >= -180 && rawPickupLng <= 180 &&
      !(rawPickupLat === 0 && rawPickupLng === 0)
    );
    const navLat = stage === 'on_the_way' ? (hasValidDrop ? rawDropLat : null) : (hasValidPickup ? rawPickupLat : null);
    const navLng = stage === 'on_the_way' ? (hasValidDrop ? rawDropLng : null) : (hasValidPickup ? rawPickupLng : null);

    const payload = {
      orderId: String(primaryOrder.id || ''),
      stage,
      progress,
      pickupName,
      pickupCode,
      customerName,
      customerPhone,
      shortAddress,
      distanceKm,
      estimatedPayout,
      paymentMode,
      codAmount,
      navLat,
      navLng,
      extraActiveCount: Math.max(0, myActiveOrders.length - 1)
    };

    const payloadJson = JSON.stringify(payload);
    if (payloadJson === lastNativeTripPayloadJson) return;
    lastNativeTripPayloadJson = payloadJson;
    if (typeof window.AndroidNative.updateRiderTripNotification === 'function') {
      try {
        window.AndroidNative.updateRiderTripNotification(payloadJson);
      } catch {}
    }
  }

  function isOrderHiddenByTestingMode(order, riderOverride = null) {
    if (!order || typeof dataService.isOrderHiddenByRiderTestingMode !== 'function') return false;
    const activeRider = riderOverride || dataService.getActiveRider();
    return dataService.isOrderHiddenByRiderTestingMode(order, activeRider?.pin || null);
  }

  // ========================================================
  // RENDER ORDERS & KPIS
  // ========================================================
  function renderPortal() {
    if (!isStaffSessionActive('rider')) {
      clearNativeRiderTripNotification();
      if (riderOrdersList) riderOrdersList.innerHTML = '';
      return;
    }
    if (isRiderBreakSilenceActive()) {
      pauseRiderBreakActivity();
    }
    syncNativeRiderTripNotification();
    // Clean up previous Leaflet map instances to avoid leaks
    miniMapInstances.forEach(map => {
      try {
        map.remove();
      } catch {}
    });
    miniMapInstances.clear();

    const orders = dataService.getOrders();
    const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner', vehicle: '🏍️ Bike' };

    // Auto-close open CNR or Return-to-Kitchen modals if Kitchen/Owner already resolved or reassigned the order remotely
    const normOrdId = (val) => String(val || '').trim().replace(/^#/, '');
    if (!isSubmittingDelivery && activeConfirmOrder && modalConfirmBackdrop && modalConfirmBackdrop.classList.contains('open')) {
      const targetConfirmId = normOrdId(activeConfirmOrder.id);
      const freshConfirm = orders.find(o => o && normOrdId(o.id) === targetConfirmId);
      const assignedPin = String(freshConfirm?.assignedRiderPin || freshConfirm?.assigned_rider_pin || '').trim();
      if (!freshConfirm || ['delivered', 'undelivered', 'cancelled', 'ready_for_pickup'].includes(freshConfirm.status) || (assignedPin && assignedPin !== String(currentRider.pin || '').trim())) {
        closeConfirmModal();
        if (freshConfirm && freshConfirm.status === 'delivered') {
          showToast(`✅ Order #${targetConfirmId} was already completed.`, 'info');
        }
      } else if (isCashOnDelivery(activeConfirmOrder) && !isCashOnDelivery(freshConfirm)) {
        flipConfirmModalToPaidOnline(freshConfirm, { announce: true });
      } else {
        activeConfirmOrder = freshConfirm;
      }
    }
    if (activeCnrOrder) {
      const targetId = normOrdId(activeCnrOrder.id);
      const freshCnr = orders.find(o => o && normOrdId(o.id) === targetId);
      const assignedPin = String(freshCnr?.assignedRiderPin || freshCnr?.assigned_rider_pin || '').trim();
      if (!freshCnr || ['delivered', 'undelivered', 'cancelled'].includes(freshCnr.status) || (assignedPin && assignedPin !== String(currentRider.pin || '').trim())) {
        if (cnrTimerInterval) {
          clearInterval(cnrTimerInterval);
          cnrTimerInterval = null;
        }
        try { localStorage.removeItem(`quickbite_cnr_start_${targetId}`); } catch {}
        if (modalUnreachableBackdrop) modalUnreachableBackdrop.classList.remove('open');
        backNav.removeStep('modal-unreachable');
        activeCnrOrder = null;
        isSubmittingCnr = false;
        if (freshCnr && freshCnr.status === 'undelivered') {
          showToast(`📦 Order #${targetId} was marked Returned to Kitchen.`, 'info');
        }
      } else {
        activeCnrOrder = freshCnr;
      }
    }
    if (activeRiderReturnOrder) {
      const targetId = normOrdId(activeRiderReturnOrder.id);
      const freshRet = orders.find(o => o && normOrdId(o.id) === targetId);
      const assignedPin = String(freshRet?.assignedRiderPin || freshRet?.assigned_rider_pin || '').trim();
      if (!freshRet || freshRet.status !== 'on_the_way' || !assignedPin || assignedPin !== String(currentRider.pin || '').trim()) {
        try { localStorage.removeItem(`quickbite_cnr_start_${targetId}`); } catch {}
        if (modalRiderReturnBackdrop) modalRiderReturnBackdrop.classList.remove('open');
        backNav.removeStep('modal-rider-return');
        activeRiderReturnOrder = null;
        isSubmittingRiderReturn = false;
        if (freshRet && freshRet.status === 'undelivered') {
          showToast(`📦 Order #${targetId} was marked Returned to Kitchen.`, 'info');
        } else if (freshRet && freshRet.status === 'ready_for_pickup' && !assignedPin) {
          showToast(`✅ Order #${targetId} was released back to Ready for Pickup.`, 'info');
        }
      }
    }
    if (typeof syncRiderRouteModalState === 'function') {
      syncRiderRouteModalState();
    }
    const payoutCfg = dataService.getPayoutConfig();

    // Update Rider shift earnings and payout summary
    updateRiderEarningsUI(currentRider);

    // 1. Calculate Metrics (Segregated per Delivery Partner)
    // ready: Cooking / preparing orders in kitchen queue (pending, accepted, cooking) available for pickup
    // readyForPickup: Only orders packed and waiting on kitchen counter
    // active: Out for delivery tasks assigned to this specific rider or awaiting fleet claim
    // delivered: Delivered orders completed by this specific rider
    const readyOrders = orders.filter(o => {
      if (isOrderHiddenByTestingMode(o, currentRider)) return false;
      const assignedPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      if (assignedPin) return false;
      return (o.status === 'ready_for_pickup' || o.status === 'cooking' || o.status === 'accepted' || o.status === 'pending');
    });
    const readyForPickupOrders = orders.filter(o =>
      !isOrderHiddenByTestingMode(o, currentRider) &&
      o.status === 'ready_for_pickup' &&
      !String(o.assignedRiderPin || o.assigned_rider_pin || '').trim()
    );
    const riderPinStr = String(currentRider.pin || '').trim();
    const activeOrders = orders.filter(o => {
      if (isOrderHiddenByTestingMode(o, currentRider)) return false;
      const assignedPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      if (o.status === 'on_the_way') {
        return assignedPin === riderPinStr || !assignedPin;
      }
      return assignedPin === riderPinStr && dataService.isOrderGoingToRestaurant(o);
    });
    activeOrders.forEach(ao => {
      if (!ao || !ao.id) return;
      const aoClean = normOrdId(ao.id);
      const aoCod = isCashOnDelivery(ao);
      if (aoCod) {
        knownRiderCodOrderIds.add(aoClean);
      } else if ((knownRiderCodOrderIds.has(aoClean) || isPaidMidDeliveryOrder(ao)) && !alertedRiderMidPayIds.has(aoClean)) {
        knownRiderCodOrderIds.delete(aoClean);
        alertedRiderMidPayIds.add(aoClean);
        if (!isRiderBreakSilenceActive()) {
          try { playNotificationSound('accepted'); } catch {}
          try { if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate([120, 60, 120]); } catch {}
        }
        showToast(`✅ Paid Online — ₹0 to collect for Order #${aoClean}!`, 'success');
      }
    });
    const shiftStartMs = typeof getShiftStartTimeMs === 'function' ? getShiftStartTimeMs() : Date.now();
    const deliveredOrders = orders.filter(o => {
      if (o.status !== 'delivered' && o.status !== 'undelivered') return false;
      const assignedPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      if (assignedPin !== riderPinStr) return false;
      const orderTs = Number(o.deliveredAt || o.undeliveredAt || o.updatedAt || o.claimedAt || o.createdAt || 0);
      return !orderTs || orderTs >= shiftStartMs;
    }).sort((a, b) => {
      const tsA = Number(a.deliveredAt || a.undeliveredAt || a.updatedAt || a.claimedAt || a.createdAt || 0);
      const tsB = Number(b.deliveredAt || b.undeliveredAt || b.updatedAt || b.claimedAt || b.createdAt || 0);
      return tsB - tsA;
    });
    const successfulDeliveredCount = deliveredOrders.filter(o => o.status === 'delivered').length;

    // Get rider-specific segregated COD cash in hand
    const cashSummary = dataService.getRiderCashSummary(currentRider.pin);
    const totalCashCollected = cashSummary.cashInHand;

    // Update KPI Displays (Kitchen Queue 1st, Active Deliveries 2nd, Delivered 3rd)
    if (kpiReadyCount) kpiReadyCount.textContent = readyOrders.length;
    if (kpiActiveCount) kpiActiveCount.textContent = activeOrders.length;
    if (kpiDeliveredCount) kpiDeliveredCount.textContent = deliveredOrders.length;
    if (kpiCashTotal) kpiCashTotal.textContent = `₹${totalCashCollected.toLocaleString('en-IN')}`;
    if (topCashAmount) topCashAmount.textContent = `₹${totalCashCollected.toLocaleString('en-IN')}`;

    // Update In-Page Navigation Bar Tab Badges (Kitchen Queue 1st, Active 2nd, Delivered 3rd)
    if (tabBadgeReady) tabBadgeReady.textContent = readyOrders.length;
    if (tabBadgeActive) tabBadgeActive.textContent = activeOrders.length;
    if (tabBadgeDelivered) tabBadgeDelivered.textContent = deliveredOrders.length;

    // Update Floating Capsule Navigation Bar Badges (Matching Main & Admin)
    const capsuleReadyBadge = document.getElementById('capsule-ready-badge');
    const capsuleActiveBadge = document.getElementById('capsule-active-badge');
    const capsuleDeliveredBadge = document.getElementById('capsule-delivered-badge');
    const setCapsuleBadgeCount = (el, count) => {
      if (!el) return;
      const n = Number(count) || 0;
      el.textContent = n;
      el.classList.toggle('is-zero', n <= 0);
    };
    setCapsuleBadgeCount(capsuleReadyBadge, readyOrders.length);
    setCapsuleBadgeCount(capsuleActiveBadge, activeOrders.length);
    setCapsuleBadgeCount(capsuleDeliveredBadge, deliveredOrders.length);

    // Update native PWA icon badge counter for rider
    updateAppBadge(readyOrders.length + activeOrders.length);

    // Update Live Ready Parcels Chips on the permanent pickup card strictly for counter-ready orders
    renderParcelReadyChips(readyForPickupOrders);

    // Smart auto-tab switch:
    // If rider has active orders on the road, show Active tab
    // If rider has 0 active orders and tab was left on 'delivered', default to 'ready' so they see the kitchen counter
    // Note: Do not auto-switch tab away from 'ready' while rider is picking multiple bags from kitchen counter
    const persistedTab = getPersistedRiderTab();
    if (activeTab !== 'earnings') {
      if (activeOrders.length === 0 && activeTab === 'delivered') {
        activeTab = 'ready';
        persistRiderTab('ready');
        updateActiveTabUI();
      } else if (!persistedTab && activeOrders.length > 0 && activeTab === 'ready') {
        activeTab = 'active';
        persistRiderTab('active');
        updateActiveTabUI();
      }
    }

    // Toggle Section Views: Earnings vs Standard Orders
    const riderEarningsSec = document.getElementById('rider-earnings-section');
    const parcelPickupBannerSec = document.getElementById('parcel-pickup-banner-section');
    const riderOrdersSec = document.querySelector('.rider-orders-section');

    if (activeTab === 'earnings') {
      if (riderEarningsSec) riderEarningsSec.style.display = 'flex';
      if (parcelPickupBannerSec) parcelPickupBannerSec.style.display = 'none';
      if (riderOrdersSec) riderOrdersSec.style.display = 'none';
      const summary = updateRiderEarningsUI(currentRider);
      renderEarningsTrips(summary, currentRider, orders);
      return;
    } else {
      if (riderEarningsSec) riderEarningsSec.style.display = 'none';
      // Enter parcel number option is strictly and ONLY available in the Pending ('ready') tab
      if (parcelPickupBannerSec) {
        parcelPickupBannerSec.style.display = (activeTab === 'ready') ? 'block' : 'none';
      }
      if (riderOrdersSec) riderOrdersSec.style.display = 'block';
    }

    // 2. Filter orders by current active tab - 100% STRICT CATEGORY SEPARATION
    if (activeTab === 'ready') {
      updatePickupGpsGateUI();

      if (readyOrders.length === 0) {
        riderOrdersList.innerHTML = `
          <div class="kitchen-pending-card empty">
            <div class="pending-count-badge zero">
              <i class="fa-solid fa-circle-check"></i>
            </div>
            <div class="pending-text-wrap">
              <div class="pending-pill-tag"><i class="fa-solid fa-kitchen-set"></i> Kitchen Counter Status</div>
              <h3 class="pending-headline">Kitchen Counter is Clear</h3>
              <p class="pending-subtext">No orders waiting right now. Incoming orders will appear here automatically with live distance and payout.</p>
            </div>
          </div>
        `;
        attachBagInputListeners();
        return;
      }

      const statusPriority = { ready_for_pickup: 0, cooking: 1, accepted: 2, pending: 3 };
      const sortedReadyOrders = [...readyOrders].sort((a, b) => {
        const pa = statusPriority[a.status] ?? 9;
        const pb = statusPriority[b.status] ?? 9;
        if (pa !== pb) return pa - pb;
        return Number(a.createdAt || 0) - Number(b.createdAt || 0);
      });

      const existingActiveOrder = getRiderCurrentActiveOrder();
      const gpsReady = isRiderGpsSyncedAndFresh();
      const distFromRestMeters = getRiderDistanceFromRestaurantMeters();
      const within3KmZone = isRiderWithinRestaurantPickupRadius();

      riderOrdersList.innerHTML = sortedReadyOrders.map((order) => {
        const isCod = isCashOnDelivery(order);
        const cashAmount = extractCashAmount(order.total);
        const cleanId = escapeHtml(String(order.id || '').replace(/^#+/, ''));
        const safeId = escapeHtml(String(order.id || ''));
        const safeCustomerName = escapeHtml(order.customerName || 'Online Guest');
        const bagCode = escapeHtml(order.pickupCode || (order.id ? String(order.id).replace(/\D/g, '').slice(-4) : '0000'));
        const displayId = escapeHtml(formatDisplayOrderId(order.id, bagCode));

        const dropCoords = getOrderDropCoordinates(order);
        const computedDist = dropCoords.hasCustomerCoords
          ? ((typeof dataService.calculateRoadDistanceSync === 'function' ? dataService.calculateRoadDistanceSync(dropCoords.lat, dropCoords.lng) : 0) || calculateDistanceKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, dropCoords.lat, dropCoords.lng))
          : 0;
        const savedDist = parseFloat(order?.addressDetails?.distanceKm || order?.distance_km || order?.distanceKm || 0);
        const distanceKm = (savedDist > 0 ? savedDist : computedDist) || 1.8;
        const estimatedMins = Math.max(5, Math.round(distanceKm * 3.5));

        const payoutOrder = {
          ...order,
          addressDetails: { ...(order.addressDetails || {}), distanceKm }
        };
        const orderPayout = dataService.calculateOrderPayout(payoutOrder, successfulDeliveredCount + 1, payoutCfg);

        const rawDropAddress = order.deliveryAddress || `${order.addressDetails?.flatNo || 'House'}, ${order.addressDetails?.area || 'Ramanagara'}`;
        const safeDropAddress = escapeHtml(cleanDeliveryAddress(rawDropAddress));

        let itemsSummary = 'Food Items';
        if (Array.isArray(order.items) && order.items.length > 0) {
          itemsSummary = order.items.map(it => {
            const snapCombo = normalizeComboItems(it.comboItems ?? it.combo_items);
            const catDish = snapCombo.length === 0 && it.id && typeof dataService.getDishById === 'function' ? dataService.getDishById(it.id) : null;
            const comboParts = snapCombo.length > 0 ? snapCombo : normalizeComboItems(catDish?.comboItems ?? catDish?.combo_items);
            const base = `${it.quantity || 1}x ${it.name || 'Item'}`;
            return comboParts.length > 0 ? `${base} [${comboParts.join(', ')}]` : base;
          }).join(', ');
        } else if (order.itemsSummary) {
          itemsSummary = String(order.itemsSummary);
        } else if (order.itemCount) {
          itemsSummary = `${order.itemCount} items`;
        }
        const safeItemsSummary = escapeHtml(itemsSummary);

        const isReady = order.status === 'ready_for_pickup';
        const pickupTargets = getOrderPickupTargets(order);
        const pickupTarget = getNearestOrderPickupTarget(order, riderLiveLocation);
        const outsidePickupStops = pickupTargets.filter(t => t.isOutsideCorner);
        const cornerPickupBadgeHtml = outsidePickupStops.length > 0
          ? `<span class="row-prep-badge" style="background:#FFF7ED; color:#C2410C; border:1px solid #FDBA74;">🏪 ${pickupTargets.length > 1 ? 'Pickups' : 'Pickup'}: ${pickupTargets.map(t => escapeHtml(t.isOutsideCorner ? t.name : 'Savera Main')).join(' + ')}</span>`
          : '';
        const cornerReadinessChipsHtml = renderRiderCornerStatusChips(order);
        let prepBadgeHtml = '<span class="row-prep-badge status-accepted">⏳ Accepted in Queue</span>';
        if (isReady) {
          prepBadgeHtml = '<span class="row-prep-badge status-ready">✅ Ready for Pickup</span>';
        } else if (order.status === 'cooking') {
          prepBadgeHtml = '<span class="row-prep-badge status-cooking">🍳 Cooking in Kitchen</span>';
        }

        const seeRouteBtnHtml = `
          <button type="button" class="btn-row-see-route" data-action="see-route" data-id="${safeId}" title="See pickup &amp; delivery route map">
            <i class="fa-solid fa-map-location-dot"></i>
            <span>See Route</span>
          </button>
        `;
        const maxRiderOrders = dataService.getRiderMaxActiveOrders(currentRider?.pin);
        let actionHtml = '';
        if (!isReady) {
          actionHtml = `
            <div class="row-kitchen-action">
              ${seeRouteBtnHtml}
              <button type="button" class="btn-row-pickup btn-row-pickup-waiting" disabled title="Wait until kitchen marks order Ready for Pickup">
                <i class="fa-solid fa-fire-burner"></i>
                <span>Preparing in Kitchen</span>
              </button>
            </div>
          `;
        } else if (existingActiveOrder) {
          actionHtml = `
            <div class="row-kitchen-action">
              ${seeRouteBtnHtml}
              <button type="button" class="btn-row-pickup btn-row-pickup-locked" data-action="start-delivery" data-id="${safeId}" title="Complete or deliver your active order(s) before accepting another">
                <i class="fa-solid fa-lock"></i>
                <span>Limit ${maxRiderOrders} Order${maxRiderOrders > 1 ? 's' : ''} (Active: ${escapeHtml(existingActiveOrder.id)})</span>
              </button>
            </div>
          `;
        } else {
          const takeOrderTitle = pickupTargets.length > 1
            ? `One-tap to take order and head to ${pickupTargets.map(t => escapeHtml(t.isOutsideCorner ? t.name : 'Savera Main')).join(' + ')}`
            : (pickupTarget?.isOutsideCorner
              ? `One-tap to take order and head to ${escapeHtml(pickupTarget.name)}`
              : 'One-tap to take order and head to restaurant');
          const readyBtnTitle = gpsReady
            ? takeOrderTitle
            : 'Tap to Sync Live GPS & Take Order';
          actionHtml = `
            <div class="row-kitchen-action">
              ${seeRouteBtnHtml}
              <button type="button" class="btn-row-pickup ${!gpsReady ? 'needs-gps-sync' : ''}" data-action="start-delivery" data-id="${safeId}" data-ready-title="${takeOrderTitle}" title="${readyBtnTitle}">
                <i class="fa-solid ${gpsReady ? 'fa-bolt' : 'fa-location-crosshairs'}"></i>
                <span>${gpsReady ? 'Take Order' : 'Sync GPS & Take Order'}</span>
              </button>
            </div>
          `;
        }

        return `
          <article class="rider-order-row row-kitchen ${isReady ? 'is-ready-pickup' : 'is-cooking-order'}" data-order-id="${safeId}" data-droplat="${dropCoords.lat}" data-droplng="${dropCoords.lng}" data-cleanid="${cleanId}">
            <div class="row-top-bar">
              <div class="row-id-meta-group">
                <span class="row-order-id">${displayId}</span>
                <span class="row-bag-badge"><i class="fa-solid fa-box"></i> Bag <strong>#${bagCode}</strong></span>
                ${prepBadgeHtml}
                ${cornerPickupBadgeHtml}
                ${cornerReadinessChipsHtml}
                <span class="row-live-dist" id="dist-badge-${cleanId}" title="Estimated road distance from pickup hub">
                  <i class="fa-solid fa-route"></i> ${distanceKm} km • ~${estimatedMins} mins
                </span>
              </div>

              <div class="row-finance-badges">
                <div class="row-price-badge ${isCod ? 'cod' : 'prepaid'}">
                  <span class="price-badge-label">${isCod ? 'Cash to Collect' : (isPaidMidDeliveryOrder(order) ? 'Paid Mid-Delivery' : 'Paid Online')}</span>
                  <strong class="price-badge-val">${isCod ? `₹${cashAmount}` : '₹0'}</strong>
                </div>
                <div class="row-payout-badge" title="${escapeHtml(orderPayout.formula)}">
                  <span class="payout-badge-label">Your Payout</span>
                  <strong class="payout-badge-val">+₹${orderPayout.amount.toFixed(2)}</strong>
                </div>
              </div>
            </div>

            <div class="row-customer-info">
              <h4 class="row-customer-name">${safeCustomerName}</h4>
              <div class="row-addr-text">
                <i class="fa-solid fa-location-dot" style="color: var(--brand-primary, #FF5A26); margin-top: 3px;"></i>
                <span>${safeDropAddress}</span>
              </div>
              <div class="row-items-preview">
                <i class="fa-solid fa-utensils"></i>
                <span>${safeItemsSummary}</span>
              </div>
            </div>

            ${actionHtml}
          </article>
        `;
      }).join('');

      attachBagInputListeners();
      if (typeof precacheRiderPendingMapTiles === 'function') {
        precacheRiderPendingMapTiles(sortedReadyOrders);
      }
      return;
    }

    let displayList = [];
    if (activeTab === 'active') {
      // Active Tasks: ONLY orders out on the road for delivery (zero kitchen orders)
      displayList = activeOrders;
    } else if (activeTab === 'delivered') {
      // Delivered Today: ONLY completed deliveries
      displayList = deliveredOrders;
    }

    if (!displayList || displayList.length === 0) {
      let emptyIcon = '🛵';
      let emptyMsg = 'No active delivery tasks out on the road right now.';
      let emptySub = 'Pick an available order from the Pending tab (within 3 km of the restaurant with live GPS synced) to start delivery.';
      if (activeTab === 'delivered') {
        emptyIcon = '✅';
        emptyMsg = 'No completed deliveries recorded yet for today.';
        emptySub = 'Deliveries you complete will appear here with cash collection receipts and earnings details. Pick an order from the Pending tab to start your shift!';
      }

      riderOrdersList.innerHTML = `
        <div class="rider-empty-state">
          <div class="rider-empty-icon">${emptyIcon}</div>
          <h3>${emptyMsg}</h3>
          <p>${emptySub}</p>
        </div>
      `;
      attachBagInputListeners();
      if (typeof precacheRiderPendingMapTiles === 'function') {
        precacheRiderPendingMapTiles(sortedReadyOrders);
      }
      return;
    }

    // 3. Render Streamlined Order Rows
    riderOrdersList.innerHTML = displayList.map((order, orderIdx) => {
      const isCod = isCashOnDelivery(order);
      const cashAmount = extractCashAmount(order.total);
      const cleanId = escapeHtml(String(order.id || '').replace(/^#+/, ''));
      const safeId = escapeHtml(String(order.id || ''));
      const safeCustomerName = escapeHtml(order.customerName || 'Online Guest');

      // Customer exact pinned drop location coordinates
      const dropCoords = getOrderDropCoordinates(order);
      const dropLat = dropCoords.lat;
      const dropLng = dropCoords.lng;
      // Real-time distance calculated from rider's current live device coordinates
      const distance = calculateDistanceKm(riderLiveLocation.lat, riderLiveLocation.lng, dropLat, dropLng);

      // Retrieve customer real phone with multi-tier extraction
      const rawAddrs = dataService.getAllAddressesRaw();
      const rawPhone = extractPhoneFromOrder(order, rawAddrs) || order.customerPhone || order.customer_phone || order.phone || '';
      const cleanPhoneDigits = rawPhone.replace(/\D/g, '');
      const validTenDigits = cleanPhoneDigits.length >= 10 ? cleanPhoneDigits.slice(-10) : '';
      const hasRealPhone = Boolean(validTenDigits);

      // Clean phone formatted for dialer (+91 format)
      const dialerPhone = hasRealPhone ? `+91${validTenDigits}` : '';
      const displayPhone = hasRealPhone
        ? `+91 ${validTenDigits.slice(0, 5)} ${validTenDigits.slice(5)}`
        : 'No phone number';

      const rawDropAddress = order.deliveryAddress || `${order.addressDetails?.flatNo || 'House'}, ${order.addressDetails?.area || 'Ramanagara'}`;
      const safeDropAddress = escapeHtml(cleanDeliveryAddress(rawDropAddress));

      // Direct Turn-by-Turn GPS Driving Navigation to Customer Location
      const googleMapsNavUrl = dropCoords.hasCustomerCoords
        ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dropLat)},${encodeURIComponent(dropLng)}&travelmode=driving&dir_action=navigate`
        : `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(cleanDeliveryAddress(rawDropAddress) + ', Ramanagara, Karnataka')}&travelmode=driving&dir_action=navigate`;

      const bagCode = escapeHtml(order.pickupCode || (order.id ? String(order.id).replace(/\D/g, '').slice(-4) : '0000'));
      const displayId = escapeHtml(formatDisplayOrderId(order.id, bagCode));
      const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner', vehicle: '🏍️ Bike' };

      const whatsappText = `Hello ${order.customerName || 'Customer'}, I am your Savera Paradise delivery partner ${currentRider.name} on my way with your order ${order.id}.`;
      const waDigits = hasRealPhone ? cleanPhoneDigits.slice(-10) : '';
      const whatsappUrl = waDigits
        ? `https://wa.me/91${waDigits}?text=${encodeURIComponent(whatsappText)}`
        : 'javascript:void(0)';

      const timeStr = order.createdAt ? new Date(order.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Recent';

      // ==========================================
      // TAB 2: ACTIVE TASKS ('active')
      // Requirement: "navigation button call button and whatsapp button and price to collect and able to mark dilivered"
      // ==========================================
      if (activeTab === 'active') {
        const parcelBadge = displayList.length > 1
          ? `<span class="parcel-step-pill"><i class="fa-solid fa-box"></i> Parcel ${orderIdx + 1} of ${displayList.length}</span>`
          : '';

        const orderPayout = dataService.calculateOrderPayout(order, successfulDeliveredCount + 1 + orderIdx, payoutCfg);

        // Stage 1: Rider accepted order and is heading to Savera Paradise (or Outside Corner) to pick up parcel
        const isConfirmingThisPickup = inFlightPickupOrderIds.has(normOrdId(order.id));
        if (dataService.isOrderGoingToRestaurant(order) || isConfirmingThisPickup) {
          const pickupTargets = getOrderPickupTargets(order);
          const pickupTarget = getNearestOrderPickupTarget(order, riderLiveLocation);
          const isMultiStopPickup = pickupTargets.length > 1;
          const restDistKm = (riderLiveLocation.lat && riderLiveLocation.lng)
            ? calculateDistanceKm(riderLiveLocation.lat, riderLiveLocation.lng, pickupTarget.lat, pickupTarget.lng)
            : 1.5;
          const restEtaMins = Math.max(3, Math.round((Number(restDistKm) || 1.5) * 3.5));
          const restNavUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(pickupTarget.lat)},${encodeURIComponent(pickupTarget.lng)}&travelmode=driving&dir_action=navigate`;
          const pickupTitle = isMultiStopPickup
            ? `🏪 Multi-Stop Direct Pickup (${pickupTargets.length} Stops)`
            : (pickupTarget.isOutsideCorner
              ? `🏪 Heading to Corner: ${escapeHtml(pickupTarget.name)}`
              : '🏪 Heading to Restaurant to Pick Up Parcel');
          const pickupSub = isMultiStopPickup
            ? `Stops: ${pickupTargets.map(t => escapeHtml(t.isOutsideCorner ? t.name : 'Savera Main')).join(' • ')} • Nearest ~${restEtaMins} mins`
            : (pickupTarget.isOutsideCorner
              ? `${escapeHtml(pickupTarget.address)} • ~${restEtaMins} mins ride to corner • Live GPS shared`
              : `Savera Paradise Restaurant • ~${restEtaMins} mins ride to counter • Live GPS shared with customer`);
          const navBtnText = isMultiStopPickup
            ? (pickupTarget.isOutsideCorner ? `Navigate to ${escapeHtml(pickupTarget.name)}` : 'Navigate to Restaurant')
            : (pickupTarget.isOutsideCorner ? 'Navigate to Corner' : 'Navigate to Restaurant');
          const pickupDistLabel = pickupTarget.isOutsideCorner ? pickupTarget.name : 'restaurant';
          const extraStopNavLinks = isMultiStopPickup
            ? pickupTargets
                .filter(t => t !== pickupTarget)
                .map(t => {
                  const sUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(t.lat)},${encodeURIComponent(t.lng)}&travelmode=driving&dir_action=navigate`;
                  const sLabel = t.isOutsideCorner ? t.name : 'Savera Main';
                  return `<a href="${sUrl}" target="_blank" rel="noopener noreferrer" class="btn-action-pill btn-action-nav" title="Navigate to ${escapeHtml(sLabel)}" style="display:inline-flex; align-items:center; gap:6px; padding:10px 12px; text-decoration:none;"><i class="fa-solid fa-route"></i><span>Nav: ${escapeHtml(sLabel)}</span></a>`;
                })
                .join('')
            : '';

          return `
            <article class="rider-order-row row-active row-going-to-restaurant" data-order-id="${safeId}" data-stage="going_to_restaurant" data-pickuplat="${pickupTarget.lat}" data-pickuplng="${pickupTarget.lng}" data-pickupname="${escapeHtml(pickupTarget.name)}" data-pickupoutside="${pickupTarget.isOutsideCorner ? 'true' : 'false'}" data-droplat="${dropLat}" data-droplng="${dropLng}" data-hascustomercoords="${dropCoords.hasCustomerCoords}" data-dropaddr="${safeDropAddress}" data-cleanid="${cleanId}">
              <div class="row-top-bar">
                <div class="row-id-meta-group">
                  <span class="row-order-id active">${displayId}</span>
                  ${parcelBadge}
                  <span class="row-bag-badge"><i class="fa-solid fa-box"></i> Bag <strong>#${bagCode}</strong></span>
                  <span class="row-live-dist" id="dist-badge-${cleanId}" title="Rider live GPS distance to pickup point">
                    <i class="fa-solid fa-store"></i> ${restDistKm} km to ${escapeHtml(pickupDistLabel)}
                  </span>
                </div>
                <div class="row-finance-badges">
                  <div class="row-price-badge ${isCod ? 'cod' : 'prepaid'}">
                    <span class="price-badge-label">${isCod ? 'Cash on Delivery' : (isPaidMidDeliveryOrder(order) ? 'Paid Mid-Delivery' : 'Paid Online')}</span>
                    <strong class="price-badge-val">${isCod ? `₹${cashAmount}` : '₹0'}</strong>
                  </div>
                  <div class="row-payout-badge" title="${escapeHtml(orderPayout.formula)}">
                    <span class="payout-badge-label">Your Payout</span>
                    <strong class="payout-badge-val">₹${orderPayout.amount.toFixed(2)}</strong>
                  </div>
                </div>
              </div>

              <div class="row-going-store-banner">
                <div>
                  <div class="going-store-title">${pickupTitle}</div>
                  <div class="going-store-sub">${pickupSub}</div>
                  ${renderRiderCornerStatusChips(order) ? `<div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:6px;">${renderRiderCornerStatusChips(order)}</div>` : ''}
                </div>
              </div>

              <div class="row-customer-info">
                <div class="row-customer-name-bar">
                  <h4 class="row-customer-name">Drop: ${safeCustomerName}</h4>
                </div>
                <div class="row-addr-text" style="display:flex; align-items:flex-start; gap:8px;">
                  <i class="fa-solid fa-location-dot" style="color: var(--brand-primary, #FF5A26); margin-top: 3px;"></i>
                  <span>${safeDropAddress}</span>
                </div>
              </div>

              <div class="row-actions-group">
                <div class="row-actions-comms" style="display:flex; flex-wrap:wrap; gap:6px;">
                  <a href="${restNavUrl}" id="btn-nav-${cleanId}" target="_blank" rel="noopener noreferrer" class="btn-action-pill btn-action-nav" title="Navigate to ${escapeHtml(pickupTarget.name)}" aria-label="${navBtnText}" style="display:inline-flex; align-items:center; gap:6px; padding:10px 14px; text-decoration:none;">
                    <i class="fa-solid fa-route"></i>
                    <span>${navBtnText}</span>
                  </a>
                  ${extraStopNavLinks}
                </div>
                <div class="row-actions-resolution">
                  <button type="button" class="btn-action-pill btn-action-deliver" data-action="pickup-parcel" data-id="${safeId}" ${isConfirmingThisPickup ? 'disabled' : ''} title="Tap once you collect food bag #${bagCode} from ${escapeHtml(pickupTarget.name)}">
                    ${isConfirmingThisPickup
                      ? '<i class="fa-solid fa-spinner fa-spin" style="margin-right: 6px; pointer-events: none;"></i><span style="pointer-events: none;">Confirming Pickup...</span>'
                      : `<i class="fa-solid fa-bag-shopping" style="margin-right: 6px; pointer-events: none;"></i><span style="pointer-events: none;">Pick Up Parcel (Bag #${bagCode})</span>`}
                  </button>
                </div>
                <div class="row-actions-release" style="width: 100%; margin-top: 8px;">
                  <button type="button" class="btn-rider-drop-order" data-id="${safeId}" ${isConfirmingThisPickup ? 'disabled' : ''} title="Unable to reach pickup point? Tap to release order back to available list">
                    <i class="fa-solid fa-triangle-exclamation"></i>
                    <span>Unable to Pick Up (Release Order)</span>
                  </button>
                </div>
              </div>
            </article>
          `;
        }

        const cnrKey = `quickbite_cnr_start_${cleanId}`;
        if (!order.waitingStartedAt && order.riderWaitingAtDoorstep === false) {
          try { localStorage.removeItem(cnrKey); } catch {}
        }
        let cnrStartTime = Number(order.waitingStartedAt) || Number(localStorage.getItem(cnrKey) || 0) || null;
        if (order.waitingStartedAt && localStorage.getItem(cnrKey) !== String(order.waitingStartedAt)) {
          try { localStorage.setItem(cnrKey, String(order.waitingStartedAt)); } catch {}
        }
        let isWaiting = false;
        let formattedTimer = '07:00';
        if (cnrStartTime) {
          isWaiting = true;
          const elapsedSecs = Math.floor((Date.now() - Number(cnrStartTime)) / 1000);
          const remSecs = Math.max(0, DOORSTEP_WAIT_TOTAL_SECONDS - elapsedSecs);
          const m = Math.floor(remSecs / 60);
          const s = remSecs % 60;
          formattedTimer = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
        }

        return `
          <article class="rider-order-row row-active" data-order-id="${safeId}" data-droplat="${dropLat}" data-droplng="${dropLng}" data-hascustomercoords="${dropCoords.hasCustomerCoords}" data-dropaddr="${safeDropAddress}" data-cleanid="${cleanId}">
            <!-- Top Bar: Order ID, Live Distance & Cash to Collect -->
            <div class="row-top-bar">
              <div class="row-id-meta-group">
                <span class="row-order-id active">${displayId}</span>
                ${parcelBadge}
                <span class="row-bag-badge"><i class="fa-solid fa-box"></i> Bag <strong>#${bagCode}</strong></span>
                <span class="row-live-dist" id="dist-badge-${cleanId}" title="Rider live GPS distance to customer">
                  <i class="fa-solid fa-location-arrow"></i> ${distance} km
                </span>
              </div>

              <!-- Price to Collect & Rider Payout Badges -->
              <div class="row-finance-badges">
                <div class="row-price-badge ${isCod ? 'cod' : 'prepaid'}">
                  <span class="price-badge-label">${isCod ? 'Cash to Collect' : (isPaidMidDeliveryOrder(order) ? 'Paid Mid-Delivery' : 'Paid Online')}</span>
                  <strong class="price-badge-val">${isCod ? `₹${cashAmount}` : '₹0'}</strong>
                </div>
                <div class="row-payout-badge" title="${escapeHtml(orderPayout.formula)}">
                  <span class="payout-badge-label">Your Payout</span>
                  <strong class="payout-badge-val">₹${orderPayout.amount.toFixed(2)}</strong>
                </div>
              </div>
            </div>

            <!-- Customer & Destination (Full Width on Mobile - Never Truncated) -->
            <div class="row-customer-info">
              <div class="row-customer-name-bar">
                <h4 class="row-customer-name">${safeCustomerName}</h4>
                <a href="${hasRealPhone ? `tel:${dialerPhone}` : 'javascript:void(0)'}" class="row-customer-phone-pill ${hasRealPhone ? 'active' : 'missing'}" title="${hasRealPhone ? `Call Customer: ${escapeHtml(displayPhone)}` : 'Customer phone not provided'}">
                  <i class="fa-solid fa-phone"></i>
                  <span>${escapeHtml(displayPhone)}</span>
                </a>
              </div>
              <a href="${googleMapsNavUrl}" target="_blank" rel="noopener noreferrer" class="row-addr-text" title="Open Customer Delivery Location in Google Maps" style="text-decoration: none; color: inherit; display: flex; align-items: flex-start; gap: 8px;">
                <i class="fa-solid fa-location-dot" style="color: var(--brand-primary, #FF5A26); margin-top: 3px;"></i>
                <span>${safeDropAddress}</span>
              </a>
            </div>

            <!-- Action Buttons Group -->
            <div class="row-actions-group">
              <div class="row-actions-comms">
                <!-- 1. Navigation Button (Symbol Only) -->
                <a href="${googleMapsNavUrl}" id="btn-nav-${cleanId}" target="_blank" rel="noopener noreferrer" class="btn-action-pill btn-action-icon btn-action-nav" title="Start Turn-by-Turn GPS Driving Navigation" aria-label="Start Navigation">
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="#FFFFFF" aria-hidden="true" style="display: block;">
                    <path d="M21.71 11.29l-9-9a1 1 0 0 0-1.42 0l-9 9a1 1 0 0 0 0 1.42l9 9a1 1 0 0 0 1.42 0l9-9a1 1 0 0 0 0-1.42zM14 14.5V12h-4v3H8v-4a1 1 0 0 1 1-1h5V7.5l3.5 3.5-3.5 3.5z"/>
                  </svg>
                </a>

                <!-- 2. Call Button (Symbol Only) -->
                <a href="${hasRealPhone ? `tel:${dialerPhone}` : 'javascript:void(0)'}" class="btn-action-pill btn-action-icon btn-action-call ${!hasRealPhone ? 'disabled' : ''}" title="${hasRealPhone ? `Call Customer: ${escapeHtml(displayPhone)}` : 'Customer phone not provided'}" aria-label="Call Customer">
                  <svg viewBox="0 0 24 24" width="20" height="20" fill="#FFFFFF" aria-hidden="true" style="display: block;">
                    <path d="M20.01 15.38c-1.23 0-2.42-.2-3.53-.56a.977.977 0 0 0-1.01.24l-2.2 2.2a15.053 15.053 0 0 1-6.59-6.59l2.2-2.21a.96.96 0 0 0 .25-1.01A11.36 11.36 0 0 1 8.5 3.92c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1 0 9.39 7.61 17 17 17 .55 0 1-.45 1-1v-3.54c0-.55-.45-1-.99-1z"/>
                  </svg>
                </a>

                <!-- 3. WhatsApp Button (Symbol Only) -->
                <a href="${whatsappUrl}" ${hasRealPhone ? 'target="_blank" rel="noopener noreferrer"' : ''} class="btn-action-pill btn-action-icon btn-action-wa ${!hasRealPhone ? 'disabled' : ''}" title="${hasRealPhone ? `WhatsApp Customer: ${escapeHtml(displayPhone)}` : 'Customer phone not provided'}" aria-label="WhatsApp Customer">
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="#FFFFFF" aria-hidden="true" style="display: block;">
                    <path d="M12.04 2c-5.46 0-9.91 4.45-9.91 9.91 0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.82 9.82 0 0 0 12.04 2m.01 1.67c2.2 0 4.26.86 5.82 2.41a8.19 8.19 0 0 1 2.41 5.83c0 4.54-3.7 8.24-8.24 8.24-1.48 0-2.93-.4-4.2-1.15l-.3-.18-3.12.82.83-3.04-.2-.31a8.19 8.19 0 0 1-1.26-4.38c0-4.54 3.7-8.24 8.24-8.24m4.52 11.66c-.25-.13-1.47-.72-1.7-.81-.23-.08-.39-.13-.56.13-.17.25-.64.81-.79.97-.14.17-.29.19-.54.06-.25-.13-1.06-.39-2.02-1.25-.75-.67-1.26-1.5-1.41-1.75-.15-.25-.02-.39.11-.51.11-.11.25-.29.37-.44.13-.14.17-.25.25-.42.08-.17.04-.31-.02-.44-.06-.13-.56-1.34-.76-1.84-.2-.49-.4-.42-.56-.43h-.47c-.17 0-.44.06-.67.31-.23.25-.88.86-.88 2.1 0 1.24.9 2.44 1.03 2.61.13.17 1.77 2.7 4.29 3.79.6.26 1.07.41 1.43.53.6.19 1.15.16 1.58.1.48-.07 1.47-.6 1.68-1.18.21-.58.21-1.07.15-1.18-.07-.12-.23-.19-.48-.31z"/>
                  </svg>
                </a>
              </div>

              <div class="row-actions-resolution">
                <!-- 4. No Customer Response (Starts 7-Min Doorstep Auto-Return Timer) -->
                <button type="button" class="btn-action-pill btn-action-unreachable ${isWaiting ? 'is-waiting' : ''}" data-action="open-unreachable-modal" data-id="${safeId}" title="No customer response at doorstep (starts 7-min auto-return timer)" aria-label="No Customer Response">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true" style="margin-right: 4px; flex-shrink: 0;">
                    <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/>
                  </svg>
                  <span>${isWaiting ? `⏱️ ${formattedTimer}` : 'No Customer Response'}</span>
                </button>

                <!-- 5. Mark Delivered Button -->
                <button type="button" class="btn-action-pill btn-action-deliver" data-action="open-delivered-modal" data-id="${safeId}" title="Mark Delivered & Collect Cash">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="#FFFFFF" aria-hidden="true" style="margin-right: 6px; flex-shrink: 0; pointer-events: none;">
                    <path d="m18 7-1.41-1.41-6.34 6.34 1.41 1.41L18 7zm4.24-1.41L11.66 16.17 7.48 12l-1.41 1.41L11.66 19l12-12-1.42-1.41zM.41 13.41 6 19l1.41-1.41L1.83 12 .41 13.41z"/>
                  </svg>
                  <span style="pointer-events: none;">Delivered</span>
                </button>
              </div>
              <div class="row-actions-return-wrap">
                <button type="button" class="btn-action-pill btn-action-return-kitchen" data-action="open-rider-return-modal" data-id="${safeId}" title="Release order back to available pool (₹0 payout)">
                  <i class="fa-solid fa-rotate-left" aria-hidden="true"></i>
                  <span>Release Order</span>
                </button>
              </div>
            </div>

            ${isWaiting ? `
              <div class="cnr-waiting-indicator" data-action="open-unreachable-modal" data-id="${safeId}" title="Tap to view waiting countdown and resolution options">
                <span class="cnr-indicator-pulse"></span>
                <span class="cnr-indicator-text"><i class="fa-solid fa-hourglass-half fa-spin"></i> Rider waiting at doorstep: <strong>${formattedTimer} remaining</strong></span>
                <span class="cnr-indicator-tap">View Modal &gt;</span>
              </div>
            ` : ''}
          </article>
        `;
      }

      // ==========================================
      // TAB 3: DELIVERED TODAY ('delivered')
      // ==========================================
      const isUndelivered = order.status === 'undelivered';
      const priorDeliveredCount = displayList.slice(orderIdx + 1).filter(o => o && o.status === 'delivered').length;
      const chronologicalIndex = priorDeliveredCount + 1;
      const orderPayout = dataService.calculateOrderPayout(order, chronologicalIndex, payoutCfg);

      return `
        <article class="rider-order-row row-delivered ${isUndelivered ? 'row-undelivered' : ''}" data-order-id="${safeId}">
          <div class="row-top-bar">
            <div class="row-id-meta-group">
              <span class="row-order-id ${isUndelivered ? 'undelivered' : 'delivered'}">${displayId}</span>
              ${isUndelivered ? `
                <span class="row-returned-badge"><i class="fa-solid fa-box-archive"></i> Returned to Kitchen</span>
              ` : (order.safeDrop ? `
                <span class="row-returned-badge safe-drop"><i class="fa-solid fa-door-open"></i> Safe Drop</span>
              ` : '')}
              <span class="row-delivered-time"><i class="fa-regular fa-clock"></i> ${timeStr}</span>
            </div>

            <!-- Price & Rider Payout Badges -->
            <div class="row-finance-badges">
              <div class="row-price-badge ${isUndelivered ? 'cod' : (isCod ? 'cod' : 'prepaid')}">
                <span class="price-badge-label">${isUndelivered ? 'Returned' : (isCod ? 'Cash Collected' : 'Paid Online')}</span>
                <strong class="price-badge-val">${isUndelivered ? '₹0' : (isCod ? `₹${cashAmount}` : '₹0')}</strong>
              </div>
              ${(!isUndelivered || orderPayout.amount > 0) ? `
                <div class="row-payout-badge delivered" title="${escapeHtml(orderPayout.formula)}">
                  <span class="payout-badge-label">Payout Added</span>
                  <strong class="payout-badge-val">+₹${orderPayout.amount.toFixed(2)}</strong>
                </div>
              ` : ''}
            </div>
          </div>

          <div class="row-customer-info">
            <h4 class="row-customer-name">${safeCustomerName}</h4>
            <div class="row-addr-text">
              <i class="fa-solid fa-location-dot"></i>
              <span>${safeDropAddress}</span>
            </div>
            ${(!isUndelivered || orderPayout.amount > 0) ? `
              <div class="row-payout-calc-strip delivered">
                <span class="payout-calc-icon">✅</span>
                <span class="payout-calc-text"><strong>Credited +₹${orderPayout.amount.toFixed(2)} to Balance</strong> (${orderPayout.distanceKm} km • ${escapeHtml(orderPayout.formula)})</span>
              </div>
            ` : ''}
            ${isUndelivered ? `
              <div class="row-delivered-note returned">
                <i class="fa-solid fa-triangle-exclamation"></i> Returned: ${escapeHtml(order.undeliveredReason || order.cancellationReason || 'Returned to kitchen')}
              </div>
            ` : (order.safeDropNote ? `
              <div class="row-delivered-note safe-drop">
                <i class="fa-solid fa-circle-info"></i> Safe Drop Note: ${escapeHtml(order.safeDropNote)}
              </div>
            ` : '')}
          </div>

          <div class="row-delivered-action">
            <span class="badge-delivered-done ${isUndelivered ? 'is-undelivered' : ''}">
              <i class="fa-solid ${isUndelivered ? 'fa-box-archive' : 'fa-circle-check'}"></i> ${isUndelivered ? 'Returned to Kitchen Counter' : 'Delivered & Settled'}
            </span>
          </div>
        </article>
      `;
    }).join('');

    // Attach Bag Claim Input Listeners on current tab (Pending & Active)
    attachBagInputListeners();

    // Ensure live ticker runs for any active doorstep waiting cards even when modal is closed
    if (riderOrdersList.querySelectorAll('.btn-action-unreachable.is-waiting').length > 0) {
      if (!cardCountdownInterval) {
        cardCountdownInterval = setInterval(updateCardWaitingCountdowns, 1000);
      }
    } else if (cardCountdownInterval) {
      clearInterval(cardCountdownInterval);
      cardCountdownInterval = null;
    }

    queueMicrotask(() => {
      checkExpiredDoorstepWaits();
    });
  }

  let cardCountdownInterval = null;

  function updateCardWaitingCountdowns() {
    const waitingButtons = document.querySelectorAll('.btn-action-unreachable.is-waiting');
    if (waitingButtons.length === 0) {
      if (cardCountdownInterval) {
        clearInterval(cardCountdownInterval);
        cardCountdownInterval = null;
      }
      return;
    }

    const ordersList = dataService.getOrders();
    waitingButtons.forEach(btn => {
      const orderId = btn.getAttribute('data-id');
      if (!orderId) return;
      const cleanId = String(orderId).trim().replace(/^#/, '');
      const matchingOrder = ordersList.find(o => o && String(o.id || '').trim().replace(/^#/, '') === cleanId);
      const cnrKey = `quickbite_cnr_start_${cleanId}`;
      const cnrStartTime = Number(matchingOrder?.waitingStartedAt) || Number(localStorage.getItem(cnrKey) || 0);
      if (!cnrStartTime) return;

      const elapsedSecs = Math.floor((Date.now() - cnrStartTime) / 1000);
      const remSecs = Math.max(0, DOORSTEP_WAIT_TOTAL_SECONDS - elapsedSecs);
      const m = Math.floor(remSecs / 60);
      const s = remSecs % 60;
      const formatted = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;

      const textSpan = btn.querySelector('span');
      if (textSpan) textSpan.textContent = remSecs === 0 ? '🔄 Returning...' : `⏱️ ${formatted}`;

      const parentArticle = btn.closest('article');
      if (parentArticle) {
        const strongEl = parentArticle.querySelector('.cnr-waiting-indicator strong');
        if (strongEl) strongEl.textContent = remSecs === 0 ? 'Auto-returning...' : `${formatted} remaining`;
      }

      if (remSecs === 0 && matchingOrder && matchingOrder.status === 'on_the_way') {
        autoReturnUnreachableOrder(matchingOrder);
      }
    });
  }

  // ========================================================
  // STATUS TRANSITION ACTIONS
  // ========================================================
  let isAcceptingOrder = false;

  async function executeOneTapOrderAccept(order, code, triggerBtn = null) {
    if (!order || !order.id) return;
    if (isAcceptingOrder) return;
    if (triggerBtn && triggerBtn.disabled) return;

    const latestOrder = dataService.getOrderById(order.id) || order;
    const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner', vehicle: '🏍️ Bike' };

    if (latestOrder.status !== 'ready_for_pickup') {
      showToast(`⏳ Order ${latestOrder.id} is no longer awaiting pickup.`, 'warning');
      renderPortal();
      return;
    }

    if (isOrderHiddenByTestingMode(latestOrder, currentRider)) {
      stopRiderAlarm({ acknowledge: false });
      showToast('🧪 Testing mode is active — upcoming orders are restricted to the selected test rider.', 'warning');
      renderPortal();
      return;
    }

    const orderRiderPin = String(latestOrder.assignedRiderPin || latestOrder.assigned_rider_pin || '').trim();
    if (orderRiderPin && orderRiderPin !== String(currentRider.pin || '').trim()) {
      showToast(`⚠️ Order ${latestOrder.id} was already accepted by ${latestOrder.assignedRiderName || 'another rider'}.`, 'warning');
      renderPortal();
      return;
    }

    const existingActive = getRiderCurrentActiveOrder(latestOrder.id);
    if (existingActive) {
      const maxOrders = dataService.getRiderMaxActiveOrders(currentRider.pin);
      showToast(`⚠️ Active Order Limit (${maxOrders}): Complete or deliver ${existingActive.id} before accepting another order.`, 'warning');
      renderPortal();
      return;
    }

    if (!isRiderGpsSyncedAndFresh()) {
      consumeNativeCachedLocationSnapshot();
    }
    if (!isRiderGpsSyncedAndFresh()) {
      showToast('⚠️ Location Required: Please turn on and sync your Live GPS Location to accept an order.', 'error');
      requestLiveGpsSyncForPickup(() => executeOneTapOrderAccept(latestOrder, code, triggerBtn));
      return;
    }

    isAcceptingOrder = true;
    let activeBtn = triggerBtn;
    if (activeBtn && !activeBtn.isConnected && riderOrdersList) {
      try {
        const cleanEsc = String(latestOrder.id).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        activeBtn = riderOrdersList.querySelector(`[data-action="start-delivery"][data-id="${cleanEsc}"]`) || triggerBtn;
      } catch {}
    }
    const origBtnHtml = activeBtn ? activeBtn.innerHTML : '';
    if (activeBtn) {
      activeBtn.disabled = true;
      activeBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> <span>Accepting Order...</span>';
    }

    let finalResult = null;
    try {
      const res = dataService.assignOrderToRider(latestOrder.id, currentRider.pin, {
        code,
        riderLat: riderLiveLocation.lat,
        riderLng: riderLiveLocation.lng
      });
      if (!res.success) {
        finalResult = res;
      } else {
        finalResult = res.serverPromise ? await res.serverPromise : res;
      }
    } finally {
      isAcceptingOrder = false;
      if (activeBtn) {
        activeBtn.disabled = false;
        activeBtn.innerHTML = origBtnHtml;
      }
    }

    if (finalResult && finalResult.success) {
      const inputBagCode = document.getElementById('input-bag-code');
      if (inputBagCode) inputBagCode.value = '';

      const maxOrders = dataService.getRiderMaxActiveOrders(currentRider.pin);
      const curOrders = dataService.getOrders();
      const activeCount = curOrders.filter(o => {
        if (!o) return false;
        const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
        if (oPin !== String(currentRider.pin).trim()) return false;
        return o.status === 'on_the_way' || dataService.isOrderGoingToRestaurant(o);
      }).length;

      if (maxOrders > 1 && activeCount < maxOrders) {
        activeTab = 'ready';
      } else {
        activeTab = 'active';
      }
      persistRiderTab(activeTab);
      updateActiveTabUI();
      renderPortal();

      const acceptedTarget = getOrderPickupTarget(latestOrder);
      showToast(`🏪 Order ${latestOrder.id} (Bag #${code}) accepted! Head to ${acceptedTarget.name} to pick up your parcel.`, 'success');
      playNotificationSound('rider_new_task');
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        try { navigator.vibrate([100, 50, 100]); } catch {}
      }

      try {
        dataService.broadcastRiderLocation({
          orderId: latestOrder.id,
          riderPin: currentRider.pin,
          riderName: currentRider.name,
          lat: riderLiveLocation.lat,
          lng: riderLiveLocation.lng,
          accuracy: riderLiveLocation.accuracy,
          timestamp: Date.now()
        });
      } catch {}
    } else {
      if (!finalResult?.status) {
        showToast(`❌ ${finalResult?.message || 'Cannot accept order ' + latestOrder.id}`, 'error');
      }
      renderPortal();
    }
  }

  // Stage 1: One-Tap Take Order (from any location) & head to Savera Paradise
  function handleStartDelivery(orderId, triggerBtn = null) {
    if (!orderId) return;
    stopRiderAlarm();
    const cleanId = String(orderId).trim().replace(/^#/, '');
    const allOrders = dataService.getOrders();
    const order = dataService.getOrderById(orderId) ||
      allOrders.find(o => o && String(o.id || '').trim().replace(/^#/, '') === cleanId);
    if (!order) {
      showToast('❌ Order details not found.', 'error');
      return;
    }
    const pickupRider = dataService.getActiveRider() || { pin: '0000' };
    if (isOrderHiddenByTestingMode(order, pickupRider)) {
      showToast('🧪 Testing mode is active — upcoming orders are restricted to the selected test rider.', 'warning');
      renderPortal();
      return;
    }

    // Gate 1: Order must be ready for pickup and not already accepted by another rider
    if (order.status !== 'ready_for_pickup') {
      const currentRiderPin = String((dataService.getActiveRider() || {}).pin || '').trim();
      const assignedPin = String(order.assignedRiderPin || order.assigned_rider_pin || '').trim();
      if (['delivered', 'undelivered', 'cancelled'].includes(order.status)) {
        showToast(`⚠️ Order ${order.id} is already ${order.status}.`, 'warning');
      } else if (order.status === 'on_the_way') {
        const msg = (assignedPin && currentRiderPin && assignedPin === currentRiderPin)
          ? `🛵 You have already picked up Order ${order.id}.`
          : `⚠️ Order ${order.id} was already picked up by ${order.assignedRiderName || 'another rider'}.`;
        showToast(msg, 'warning');
      } else {
        showToast(`⏳ Order ${order.id} is still being prepared in the kitchen. You can accept it once marked Ready for Pickup.`, 'warning');
      }
      renderPortal();
      return;
    }
    const currentRider = dataService.getActiveRider() || { pin: '0000' };
    if (isOrderHiddenByTestingMode(order, currentRider)) {
      showToast('🧪 Testing mode is active — upcoming orders are restricted to the selected test rider.', 'warning');
      renderPortal();
      return;
    }
    const orderRiderPin = String(order.assignedRiderPin || order.assigned_rider_pin || '').trim();
    if (orderRiderPin && orderRiderPin !== String(currentRider.pin || '').trim()) {
      showToast(`⚠️ Order ${order.id} was already accepted by ${order.assignedRiderName || 'another rider'}.`, 'warning');
      renderPortal();
      return;
    }

    // Gate 2: Per-rider active order limit (Owner-configurable 1-4)
    const existingActive = getRiderCurrentActiveOrder(order.id);
    if (existingActive) {
      const maxOrders = dataService.getRiderMaxActiveOrders(currentRider?.pin);
      showToast(`⚠️ Active Order Limit (${maxOrders}): Complete or deliver ${existingActive.id} before accepting another order.`, 'warning');
      return;
    }

    const code = order.pickupCode || String(order.id).replace(/\D/g, '').slice(-4) || cleanId.slice(-4);

    // Gate 3: Mandatory Live GPS Location Turn-On & Sync before accepting (works from any distance)
    if (!isRiderGpsSyncedAndFresh()) {
      consumeNativeCachedLocationSnapshot();
    }
    if (!isRiderGpsSyncedAndFresh()) {
      requestLiveGpsSyncForPickup(() => executeOneTapOrderAccept(order, code, triggerBtn));
      return;
    }

    executeOneTapOrderAccept(order, code, triggerBtn);
  }

  // Stage 2: Rider arrives at Savera Paradise counter and picks up the parcel
  async function handleConfirmParcelPickup(orderId, triggerBtn = null) {
    if (!orderId) return;
    stopRiderAlarm();
    if (triggerBtn && triggerBtn.disabled) return;
    const cleanId = String(orderId).trim().replace(/^#/, '');
    if (inFlightPickupOrderIds.has(cleanId)) return;
    const allOrders = dataService.getOrders();
    const order = dataService.getOrderById(orderId) ||
      allOrders.find(o => o && String(o.id || '').trim().replace(/^#/, '') === cleanId);
    if (!order) {
      showToast('❌ Order details not found.', 'error');
      return;
    }
    const pickupRider = dataService.getActiveRider() || { pin: '0000' };
    if (isOrderHiddenByTestingMode(order, pickupRider)) {
      showToast('🧪 Testing mode is active — upcoming orders are restricted to the selected test rider.', 'warning');
      renderPortal();
      return;
    }
    if (order.status === 'on_the_way') {
      showToast(`🛵 Order ${order.id} is already picked up and on the way!`, 'info');
      renderPortal();
      return;
    }

    if (!isRiderGpsSyncedAndFresh()) {
      requestLiveGpsSyncForPickup(() => handleConfirmParcelPickup(orderId, triggerBtn));
      return;
    }

    const pickupTarget = getOrderPickupTarget(order, riderLiveLocation);
    if (!isRiderWithinRestaurantPickupRadius(order)) {
      const distMeters = getRiderDistanceFromPickupTargetMeters(order);
      const kmAway = Number.isFinite(distMeters) ? (distMeters / 1000).toFixed(2) : 'unknown';
      const arriveLabel = pickupTarget.isOutsideCorner ? pickupTarget.name : 'Restaurant';
      showToast(`📍 Arrive at ${arriveLabel} to Pick Up Parcel: You are ${kmAway} km away from ${pickupTarget.name} (must be within 3 km).`, 'error');
      updatePickupGpsGateUI();
      renderPortal();
      return;
    }

    const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
    const code = order.pickupCode || String(order.id).replace(/\D/g, '').slice(-4) || cleanId.slice(-4);
    const origBtnHtml = triggerBtn ? triggerBtn.innerHTML : null;
    inFlightPickupOrderIds.add(cleanId);
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Confirming Pickup...';
    }

    let finalResult = null;
    try {
      const res = dataService.confirmOrderParcelPickup(order.id, currentRider.pin, {
        code,
        riderLat: riderLiveLocation.lat,
        riderLng: riderLiveLocation.lng
      });
      if (!res.success) {
        finalResult = res;
      } else {
        finalResult = res.serverPromise ? await res.serverPromise : res;
      }
    } finally {
      inFlightPickupOrderIds.delete(cleanId);
      if (triggerBtn && origBtnHtml !== null) {
        triggerBtn.disabled = false;
        triggerBtn.innerHTML = origBtnHtml;
      }
    }

    if (finalResult && finalResult.success) {
      renderPortal();
      showToast(`🚀 Parcel #${code} picked up! Now delivering ${order.id} to ${order.customerName || 'customer'}.`, 'success');
      playNotificationSound('rider_new_task');
      if (navigator.vibrate) navigator.vibrate([100, 50, 100]);
      try {
        dataService.broadcastRiderLocation({
          orderId: order.id,
          riderPin: currentRider.pin,
          riderName: currentRider.name,
          lat: riderLiveLocation.lat,
          lng: riderLiveLocation.lng,
          accuracy: riderLiveLocation.accuracy,
          timestamp: Date.now()
        });
      } catch {}
    } else {
      showToast(`❌ ${finalResult?.message || 'Cannot pick up parcel ' + order.id}`, 'error');
      renderPortal();
    }
  }

  // Open confirmation modal for delivery & cash collection
  function openDeliveryConfirmModal(orderId) {
    if (!orderId) return;
    const cleanId = String(orderId).trim().replace(/^#/, '');
    const orders = dataService.getOrders();
    const order = dataService.getOrderById(orderId) ||
      orders.find(o => o && String(o.id || '').trim().replace(/^#/, '') === cleanId);

    if (!order) {
      console.warn('[Delivery] Order not found for delivery confirmation:', orderId);
      showToast('❌ Order details not found. Please refresh.', 'error');
      return;
    }

    if (order.status !== 'on_the_way') {
      if (order.status === 'ready_for_pickup') {
        showToast('📦 Please tap "Pick Up Parcel" at the kitchen first before marking this order delivered.', 'warning');
      } else {
        showToast(`⚠️ Order ${order.id} cannot be marked delivered (status: ${order.status}).`, 'warning');
      }
      dataService._lastOrdersSyncVersion = 0;
      if (typeof dataService.syncOrdersFromSupabase === 'function') {
        dataService.syncOrdersFromSupabase(true).then(() => renderPortal()).catch(() => {});
      }
      renderPortal();
      return;
    }

    // 500-Meter Doorstep Geofence Check (Anti-Delivery Arbitrage Defense)
    const dropCoords = getOrderDropCoordinates(order);
    const hasCustomerCoords = Boolean(dropCoords.hasCustomerCoords && dropCoords.lat && dropCoords.lng);
    let distMeters = 0;

    if (hasCustomerCoords) {
      if (!isRiderGpsSyncedAndFresh()) {
        triggerNativeSingleLocationFix();
        initRiderLiveGeolocation(true);
        showToast('📍 Live GPS required: Please wait for GPS signal to verify you are at the customer doorstep.', 'warning');
        return;
      }
      distMeters = calculateStraightDistanceMeters(riderLiveLocation.lat, riderLiveLocation.lng, dropCoords.lat, dropCoords.lng);
      if (distMeters > MAX_DOORSTEP_GEOFENCE_METERS) {
        activeConfirmOrder = null;
        if (confirmOrderId) confirmOrderId.value = '';
        const distDisplay = distMeters >= 1000 ? `${(distMeters / 1000).toFixed(1)} km` : `${distMeters}m`;
        showToast(`📍 Doorstep Geofence: You are ${distDisplay} away from the customer's delivery doorstep. You must be within a 500m radius of the delivery location to mark this order delivered.`, 'error');

        // Trigger high-accuracy native + browser GPS update so location syncs within 1-2s if rider just arrived
        triggerNativeSingleLocationFix();
        if ('geolocation' in navigator) {
          navigator.geolocation.getCurrentPosition(
            (pos) => acceptPositionFix(pos),
            () => {},
            { enableHighAccuracy: true, timeout: 3000, maximumAge: 0 }
          );
        }
        return;
      }
    }

    resetDoorstepModalState();
    activeConfirmOrder = order;
    confirmOrderId.value = order.id;

    const isCod = isCashOnDelivery(order);
    const cash = extractCashAmount(order.total);

    const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
    const myPin = String(currentRider.pin || '').trim();
    const payoutCfg = dataService.getPayoutConfig();
    const shiftStart = typeof getShiftStartTimeMs === 'function' ? getShiftStartTimeMs() : Date.now();
    const deliveredCount = orders.filter(o => {
      if (!o) return false;
      const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      if (o.status !== 'delivered' || oPin !== myPin) return false;
      const ts = Number(o.deliveredAt || o.undeliveredAt || o.updatedAt || o.claimedAt || o.createdAt || 0);
      return !ts || ts >= shiftStart;
    }).length;
    const orderPayout = dataService.calculateOrderPayout(order, deliveredCount + 1, payoutCfg);

    if (confirmPayoutValue) {
      confirmPayoutValue.textContent = `+₹${orderPayout.amount.toFixed(2)}`;
    }
    if (confirmPayoutSub) {
      confirmPayoutSub.textContent = `Trip distance: ${orderPayout.distanceKm} km • ${orderPayout.formula} • Added directly to your balance upon delivery`;
    }

    const rawAddrs = dataService.getAllAddressesRaw();
    const rawPhone = extractPhoneFromOrder(order, rawAddrs) || order.customerPhone || '';
    const cleanDigits = rawPhone.replace(/\D/g, '');
    const validTen = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : '';
    const displayPhone = validTen
      ? `+91 ${validTen.slice(0, 5)} ${validTen.slice(5)}`
      : 'Phone not provided';

    const proximityHtml = hasCustomerCoords
      ? `<div class="doorstep-geofence-badge in-range">
           <span><i class="fa-solid fa-location-crosshairs"></i> Doorstep Proximity:</span>
           <span>✓ Within 500m Radius (${distMeters}m away)</span>
         </div>`
      : `<div class="doorstep-geofence-badge manual-verify">
           <span><i class="fa-solid fa-map-pin"></i> Doorstep Verification:</span>
           <span>Manual Address Verified</span>
         </div>`;

    confirmOrderDetails.innerHTML = `
      ${proximityHtml}
      <div style="display:flex; justify-content:space-between; margin-bottom:8px;">
        <strong>Order ID:</strong> <span>${escapeHtml(order.id)}</span>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:8px;">
        <strong>Customer:</strong> <span>${escapeHtml(order.customerName || 'Customer')}</span>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:8px;">
        <strong>Phone Number:</strong> <span style="color:#059669; font-weight:700;">📞 ${escapeHtml(displayPhone)}</span>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:8px;">
        <strong>Address:</strong> <span style="text-align:right; max-width:60%;">${escapeHtml(cleanDeliveryAddress(order.deliveryAddress || 'Doorstep'))}</span>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:8px;">
        <strong>Customer Payment:</strong> <span>${isCod ? `Cash on Delivery (Collect ₹${cash})` : 'Prepaid Online (₹0 to collect)'}</span>
      </div>
      <div style="display:flex; justify-content:space-between;">
        <strong style="color:#047857;"><i class="fa-solid fa-coins"></i> Your Delivery Payout:</strong> <strong style="color:#047857;">+₹${orderPayout.amount.toFixed(2)}</strong>
      </div>
    `;

    if (isCod) {
      if (doorstepPaySelector) doorstepPaySelector.style.display = 'block';
      if (btnDoorstepModeUpi) {
        btnDoorstepModeUpi.disabled = !DOORSTEP_UPI_ENABLED;
        btnDoorstepModeUpi.setAttribute('aria-disabled', String(!DOORSTEP_UPI_ENABLED));
        btnDoorstepModeUpi.classList.toggle('disabled', !DOORSTEP_UPI_ENABLED);
      }
      setDoorstepPaymentMode('cash');
      confirmCashValue.textContent = `₹${cash}`;
      checkCashReceived.checked = false;
      checkCashReceived.required = true;
      if (checkUpiVerified) {
        checkUpiVerified.checked = false;
        checkUpiVerified.required = false;
      }
      const checkboxRow = document.querySelector('.custom-checkbox-row');
      if (checkboxRow) checkboxRow.style.display = 'flex';
    } else {
      if (doorstepPaySelector) doorstepPaySelector.style.display = 'none';
      if (doorstepUpiQrBox) doorstepUpiQrBox.style.display = 'none';
      confirmCashValue.textContent = '₹0 (Paid Online)';
      checkCashReceived.checked = true;
      checkCashReceived.required = false;
      if (checkUpiVerified) checkUpiVerified.required = false;
      const checkboxRow = document.querySelector('.custom-checkbox-row');
      if (checkboxRow) checkboxRow.style.display = 'none';
    }

    modalConfirmBackdrop.classList.add('open');
    backNav.pushStep('modal-delivery-confirm', () => {
      resetDoorstepModalState();
      modalConfirmBackdrop.classList.remove('open');
      activeConfirmOrder = null;
    });
  }

  function flipConfirmModalToPaidOnline(freshOrder, { announce = true } = {}) {
    if (!freshOrder) return;
    stopDoorstepPaymentPolling();
    isOpeningDoorstepScanner = false;
    currentDoorstepCashfreeSession = null;
    currentDoorstepPaymentMode = 'cash';
    activeConfirmOrder = freshOrder;

    if (doorstepPaySelector) doorstepPaySelector.style.display = 'none';
    if (doorstepUpiQrBox) doorstepUpiQrBox.style.display = 'none';
    if (confirmCashBox) confirmCashBox.style.display = 'block';
    if (confirmCashValue) confirmCashValue.textContent = '₹0 (Paid Online)';
    if (checkCashReceived) {
      checkCashReceived.checked = true;
      checkCashReceived.required = false;
    }
    if (checkUpiVerified) {
      checkUpiVerified.checked = false;
      checkUpiVerified.required = false;
    }
    const checkboxRow = document.querySelector('.custom-checkbox-row');
    if (checkboxRow) checkboxRow.style.display = 'none';

    if (confirmOrderDetails) {
      let bannerEl = document.getElementById('confirm-midpay-alert-banner');
      if (!bannerEl) {
        bannerEl = document.createElement('div');
        bannerEl.id = 'confirm-midpay-alert-banner';
        bannerEl.style.cssText = 'background:#ECFDF5;border:1.5px solid #10B981;color:#065F46;border-radius:10px;padding:10px 12px;margin-bottom:10px;font-weight:800;font-size:0.86rem;display:flex;align-items:center;gap:8px;';
        confirmOrderDetails.prepend(bannerEl);
      }
      bannerEl.innerHTML = '<i class="fa-solid fa-circle-check" style="color:#059669;font-size:1.05rem;"></i> <span>✅ Paid Online — ₹0 to collect! Do not collect cash or scan QR.</span>';

      const rows = confirmOrderDetails.querySelectorAll('div');
      rows.forEach(row => {
        if (row.textContent && row.textContent.includes('Customer Payment:')) {
          const spans = row.querySelectorAll('span');
          if (spans.length > 0) {
            spans[spans.length - 1].textContent = '✅ Paid Online — ₹0 to collect';
            spans[spans.length - 1].style.color = '#059669';
            spans[spans.length - 1].style.fontWeight = '800';
          }
        }
      });
    }

    if (announce) {
      if (!isRiderBreakSilenceActive()) {
        try { playNotificationSound('accepted'); } catch {}
        try { if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate([120, 60, 120]); } catch {}
      }
      const cleanOrd = String(freshOrder.id || '').replace(/^#/, '');
      alertedRiderMidPayIds.add(cleanOrd);
      knownRiderCodOrderIds.delete(cleanOrd);
      showToast(`✅ Paid Online — ₹0 to collect for Order #${cleanOrd}!`, 'success');
    }
  }

  function resetDoorstepModalState() {
    stopDoorstepPaymentPolling();
    currentDoorstepCashfreeSession = null;
    isSubmittingDelivery = false;
    if (doorstepUpiAmountBadge) {
      doorstepUpiAmountBadge.textContent = '';
      doorstepUpiAmountBadge.style.background = '';
      doorstepUpiAmountBadge.style.color = '';
    }
    if (doorstepUpiLiveStatus) {
      doorstepUpiLiveStatus.innerHTML = '<i class="fa-solid fa-circle-dot fa-fade" style="color: #10B981;"></i> Waiting for Payment...';
      doorstepUpiLiveStatus.style.color = '#059669';
    }
    const btnCashfreeText = document.getElementById('btn-cashfree-text');
    if (btnCashfreeText) {
      btnCashfreeText.textContent = 'Check Payment Status';
    }
    if (btnOpenCashfreeCheckout) {
      btnOpenCashfreeCheckout.style.background = '#191817';
    }
    const btnSubmitDelivered = document.getElementById('btn-submit-delivered');
    if (btnSubmitDelivered) {
      btnSubmitDelivered.innerHTML = '<i class="fa-solid fa-check-double"></i> Mark Order Delivered';
      btnSubmitDelivered.style.background = '';
      btnSubmitDelivered.disabled = false;
    }
    if (doorstepQrImg) {
      doorstepQrImg.src = '';
      doorstepQrImg.style.display = 'none';
    }
    if (doorstepQrLoader) {
      doorstepQrLoader.style.display = 'none';
    }
    if (checkUpiVerified) {
      checkUpiVerified.checked = false;
      checkUpiVerified.required = false;
    }
  }

  // Switch between Cash and PhonePe/UPI Doorstep Modes
  function setDoorstepPaymentMode(mode) {
    if (mode === 'upi' && !DOORSTEP_UPI_ENABLED) {
      mode = 'cash';
      showToast('💵 Doorstep UPI QR is temporarily closed until rider-account settlement is integrated. Please collect Cash in Hand.', 'warning');
    }
    currentDoorstepPaymentMode = mode;
    if (mode === 'upi') {
      if (btnDoorstepModeUpi) btnDoorstepModeUpi.classList.add('active');
      if (btnDoorstepModeCash) btnDoorstepModeCash.classList.remove('active');
      if (confirmCashBox) confirmCashBox.style.display = 'none';
      if (doorstepUpiQrBox) doorstepUpiQrBox.style.display = 'block';
      if (checkCashReceived) checkCashReceived.required = false;
      if (checkUpiVerified) checkUpiVerified.required = false;

      if (activeConfirmOrder) {
        generateAndShowDoorstepQr(activeConfirmOrder);
      }
    } else {
      stopDoorstepPaymentPolling();
      if (btnDoorstepModeCash) btnDoorstepModeCash.classList.add('active');
      if (btnDoorstepModeUpi) btnDoorstepModeUpi.classList.remove('active');
      if (confirmCashBox) confirmCashBox.style.display = 'block';
      if (doorstepUpiQrBox) doorstepUpiQrBox.style.display = 'none';
      if (checkCashReceived) checkCashReceived.required = true;
      if (checkUpiVerified) checkUpiVerified.required = false;
    }
  }

  function stopDoorstepPaymentPolling() {
    if (doorstepPollTimer) {
      clearInterval(doorstepPollTimer);
      doorstepPollTimer = null;
    }
  }

  function startDoorstepPaymentPolling(cfOrderId, orderId) {
    stopDoorstepPaymentPolling();
    if (!cfOrderId) return;
    const pollStart = Date.now();
    doorstepPollTimer = setInterval(async () => {
      if (!activeConfirmOrder || currentDoorstepPaymentMode !== 'upi') {
        stopDoorstepPaymentPolling();
        return;
      }
      if (Date.now() - pollStart > 180000) {
        stopDoorstepPaymentPolling();
        return;
      }
      await verifyDoorstepPaymentStatus(cfOrderId, orderId, false);
    }, 3500);
  }

  async function verifyDoorstepPaymentStatus(cfOrderId, orderId, announce = false) {
    if (!cfOrderId) return;
    try {
      let riderToken = (typeof ensureAdminToken === 'function')
        ? await ensureAdminToken('rider').catch(() => null)
        : null;
      if (!riderToken && typeof sessionStorage !== 'undefined') {
        riderToken = sessionStorage.getItem('quickbite_rider_token') || sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem('quickbite_owner_token') || (typeof localStorage !== 'undefined' ? localStorage.getItem('quickbite_rider_token') : null);
      }
      const headers = { 'Content-Type': 'application/json' };
      if (riderToken) headers['Authorization'] = `Bearer ${riderToken}`;

      const resp = await fetch('/api/cashfree-create-order', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: 'verify_payment',
          cfOrderId: cfOrderId,
          orderId: orderId
        })
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data.success && data.paid) {
        stopDoorstepPaymentPolling();
        if (currentDoorstepCashfreeSession) {
          currentDoorstepCashfreeSession.isPaid = true;
        }
        if (activeConfirmOrder) {
          activeConfirmOrder.paymentStatus = 'Paid';
          activeConfirmOrder.payment_status = 'Paid';
          activeConfirmOrder.cf_payment_status = 'SUCCESS';
          activeConfirmOrder.doorstep_upi = true;
          activeConfirmOrder.is_paid_online = true;
          if (data.order) {
            Object.assign(activeConfirmOrder, data.order);
          }
        }
        if (checkUpiVerified) {
          checkUpiVerified.checked = true;
        }
        if (doorstepUpiLiveStatus) {
          doorstepUpiLiveStatus.innerHTML = '<i class="fa-solid fa-circle-check" style="color: #10B981;"></i> Payment Confirmed by Cashfree!';
          doorstepUpiLiveStatus.style.color = '#065F46';
        }
        if (doorstepUpiAmountBadge) {
          doorstepUpiAmountBadge.textContent = '✓ Paid';
          doorstepUpiAmountBadge.style.background = '#D1FAE5';
          doorstepUpiAmountBadge.style.color = '#065F46';
        }
        const btnCashfreeText = document.getElementById('btn-cashfree-text');
        if (btnCashfreeText) {
          btnCashfreeText.textContent = '✓ Payment Confirmed by Cashfree';
        }
        if (btnOpenCashfreeCheckout) {
          btnOpenCashfreeCheckout.style.background = '#059669';
        }
        const btnSubmitDelivered = document.getElementById('btn-submit-delivered');
        if (btnSubmitDelivered) {
          btnSubmitDelivered.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Marking Delivered...';
          btnSubmitDelivered.style.background = '#059669';
        }
        showToast('🎉 Cashfree payment received! Automatically marking order as delivered...', 'success');

        // Automatically mark delivered immediately upon payment confirmation
        setTimeout(() => {
          if (formConfirmDelivered && activeConfirmOrder && !isSubmittingDelivery) {
            if (typeof formConfirmDelivered.requestSubmit === 'function') {
              formConfirmDelivered.requestSubmit();
            } else {
              formConfirmDelivered.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
            }
          }
        }, 500);
      } else if (announce) {
        showToast('⏳ Cashfree has not received payment yet. Customer can scan the QR code in the Cashfree scanner.', 'info');
      }
    } catch {}
  }

  let isOpeningDoorstepScanner = false;

  async function openCashfreeDoorstepScanner(order) {
    if (!DOORSTEP_UPI_ENABLED || !order) return;
    if (isOpeningDoorstepScanner) return;
    isOpeningDoorstepScanner = true;
    const cash = extractCashAmount(order.total);
    if (doorstepUpiAmountBadge) doorstepUpiAmountBadge.textContent = `₹${cash}`;
    if (doorstepQrImg) doorstepQrImg.style.display = 'none';
    if (doorstepQrLoader) doorstepQrLoader.style.display = 'flex';
    if (doorstepUpiLiveStatus) {
      doorstepUpiLiveStatus.innerHTML = '<i class="fa-solid fa-circle-dot fa-fade" style="color: #10B981;"></i> Generating UPI QR...';
      doorstepUpiLiveStatus.style.color = '#059669';
    }

    try {
      if (!currentDoorstepCashfreeSession || String(currentDoorstepCashfreeSession.orderId || '').replace(/^#/, '') !== String(order.id || '').replace(/^#/, '')) {
        let riderToken = (typeof ensureAdminToken === 'function')
          ? await ensureAdminToken('rider').catch(() => null)
          : null;
        if (!riderToken && typeof sessionStorage !== 'undefined') {
          riderToken = sessionStorage.getItem('quickbite_rider_token') || sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem('quickbite_owner_token');
        }
        const headers = { 'Content-Type': 'application/json' };
        if (riderToken) headers['Authorization'] = `Bearer ${riderToken}`;

        const resp = await fetch('/api/cashfree-generate-qr', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            orderId: order.id,
            amount: Number(cash),
            customerName: order.customerName || 'Customer'
          })
        });
        const data = await resp.json().catch(() => ({}));
        if (data && data.alreadyPaid) {
          const paidOrder = {
            ...order,
            paymentMethod: 'Online',
            paymentStatus: 'Paid',
            isPaidOnline: true,
            is_paid_online: true,
            doorstepUpi: false,
            cashCollected: 0
          };
          flipConfirmModalToPaidOnline(paidOrder, { announce: true });
          if (typeof dataService.syncOrdersFromSupabase === 'function') {
            dataService.syncOrdersFromSupabase(true).catch(() => {});
          }
          return;
        }
        if (!data || !data.success || !data.paymentSessionId) {
          throw new Error(data?.message || data?.error || 'Could not generate UPI QR');
        }
        currentDoorstepCashfreeSession = data;
      }

      // If Cashfree Seamless UPI QR is not enabled on the merchant account in production,
      // fall back cleanly to Cashfree Checkout instead of showing an untracked VPA QR.
      if (currentDoorstepCashfreeSession.isCashfreeQr === false && !currentDoorstepCashfreeSession.isMock) {
        if (doorstepQrLoader) doorstepQrLoader.style.display = 'none';
        if (currentDoorstepCashfreeSession.cfOrderId) {
          startDoorstepPaymentPolling(currentDoorstepCashfreeSession.cfOrderId, order.id);
        }
        const CashfreeFn = (typeof window !== 'undefined' && window.Cashfree) ? window.Cashfree : null;
        if (CashfreeFn) {
          const cfMode = currentDoorstepCashfreeSession.cashfreeMode || 'production';
          const cashfree = CashfreeFn({ mode: cfMode });
          const cfResult = await cashfree.checkout({
            paymentSessionId: currentDoorstepCashfreeSession.paymentSessionId,
            redirectTarget: '_modal',
            mode: cfMode
          });
          if (!cfResult?.error && activeConfirmOrder && isCashOnDelivery(activeConfirmOrder)) {
            await verifyDoorstepPaymentStatus(currentDoorstepCashfreeSession.cfOrderId, order.id, true);
          }
          return;
        }
      }

      // Render QR directly (prefer server qrDataUrl, fallback to local QRCode canvas)
      let qrSrc = currentDoorstepCashfreeSession.qrDataUrl || '';
      if (!qrSrc && typeof QRCode !== 'undefined' && typeof QRCode.toDataURL === 'function') {
        const qrPayload = currentDoorstepCashfreeSession.qrPayload || currentDoorstepCashfreeSession.upiIntentUri || '';
        if (qrPayload) {
          qrSrc = await QRCode.toDataURL(qrPayload, { width: 280, margin: 2 });
        }
      }

      if (!qrSrc) {
        throw new Error('QR image could not be generated. Please retry.');
      }

      if (doorstepQrLoader) doorstepQrLoader.style.display = 'none';
      if (doorstepQrImg) {
        doorstepQrImg.src = qrSrc;
        doorstepQrImg.style.display = 'block';
      }

      if (currentDoorstepCashfreeSession.cfOrderId) {
        startDoorstepPaymentPolling(currentDoorstepCashfreeSession.cfOrderId, order.id);
      }

      if (doorstepUpiLiveStatus) {
        doorstepUpiLiveStatus.innerHTML = '<i class="fa-solid fa-circle-dot fa-fade" style="color: #10B981;"></i> Ready • Scan QR to Pay';
        doorstepUpiLiveStatus.style.color = '#059669';
      }

      // Preserve local sandbox mock simulation
      if (currentDoorstepCashfreeSession.isMock) {
        const simulatePaid = typeof window.confirm === 'function'
          ? window.confirm(`[Local Sandbox Mode] Cashfree API keys are in mock mode.\n\nSimulate successful doorstep payment for Order #${order.id}?`)
          : true;
        if (simulatePaid) {
          await verifyDoorstepPaymentStatus(currentDoorstepCashfreeSession.cfOrderId, order.id, true);
        }
      }
    } catch (err) {
      stopDoorstepPaymentPolling();
      if (doorstepQrLoader) doorstepQrLoader.style.display = 'none';
      if (doorstepUpiLiveStatus) {
        doorstepUpiLiveStatus.innerHTML = '<i class="fa-solid fa-triangle-exclamation" style="color: #EF4444;"></i> QR failed. Tap below to retry.';
        doorstepUpiLiveStatus.style.color = '#EF4444';
      }
      showToast(`⚠️ ${err.message || 'Could not generate UPI QR'}`, 'error');
    } finally {
      isOpeningDoorstepScanner = false;
    }
  }

  // Alias for backward compatibility with existing callers and tests
  const generateAndShowDoorstepQr = openCashfreeDoorstepScanner;

  if (btnOpenCashfreeCheckout) {
    btnOpenCashfreeCheckout.addEventListener('click', async () => {
      if (!activeConfirmOrder) return;
      if (currentDoorstepCashfreeSession?.cfOrderId) {
        await verifyDoorstepPaymentStatus(currentDoorstepCashfreeSession.cfOrderId, activeConfirmOrder.id, true);
      } else {
        await openCashfreeDoorstepScanner(activeConfirmOrder);
      }
    });
  }

  if (btnDoorstepModeCash) {
    btnDoorstepModeCash.addEventListener('click', () => setDoorstepPaymentMode('cash'));
  }
  if (btnDoorstepModeUpi) {
    btnDoorstepModeUpi.addEventListener('click', (e) => {
      if (!DOORSTEP_UPI_ENABLED) {
        e.preventDefault();
        setDoorstepPaymentMode('cash');
        return;
      }
      setDoorstepPaymentMode('upi');
    });
  }

  function closeConfirmModal() {
    isSubmittingDelivery = false;
    resetDoorstepModalState();
    if (modalConfirmBackdrop) modalConfirmBackdrop.classList.remove('open');
    activeConfirmOrder = null;
    backNav.removeStep('modal-delivery-confirm');
  }

  if (modalConfirmClose) modalConfirmClose.addEventListener('click', closeConfirmModal);
  if (btnCancelDelivery) btnCancelDelivery.addEventListener('click', closeConfirmModal);
  if (modalConfirmBackdrop) {
    modalConfirmBackdrop.addEventListener('click', (e) => {
      if (e.target === modalConfirmBackdrop) closeConfirmModal();
    });
  }

  // Delegated click listener on riderOrdersList for robust mobile touch & click handling
  if (riderOrdersList) {
    riderOrdersList.addEventListener('click', (e) => {
      const deliverBtn = e.target.closest('[data-action="open-delivered-modal"]');
      if (deliverBtn) {
        e.preventDefault();
        const id = deliverBtn.getAttribute('data-id');
        openDeliveryConfirmModal(id);
        return;
      }
      const unreachableBtn = e.target.closest('[data-action="open-unreachable-modal"]');
      if (unreachableBtn) {
        e.preventDefault();
        const id = unreachableBtn.getAttribute('data-id');
        openUnreachableModal(id);
        return;
      }
      const returnKitchenBtn = e.target.closest('[data-action="open-rider-return-modal"]');
      if (returnKitchenBtn) {
        e.preventDefault();
        const id = returnKitchenBtn.getAttribute('data-id');
        openRiderReturnModal(id);
        return;
      }
      const dropBtn = e.target.closest('.btn-rider-drop-order');
      if (dropBtn) {
        e.preventDefault();
        const id = dropBtn.getAttribute('data-id');
        openRiderDropModal(id);
        return;
      }
      const pickupBtn = e.target.closest('[data-action="pickup-parcel"]');
      if (pickupBtn) {
        e.preventDefault();
        const id = pickupBtn.getAttribute('data-id');
        handleConfirmParcelPickup(id, pickupBtn);
        return;
      }
      const startBtn = e.target.closest('[data-action="start-delivery"]');
      if (startBtn) {
        e.preventDefault();
        const id = startBtn.getAttribute('data-id');
        handleStartDelivery(id, startBtn);
        return;
      }
      const routeBtn = e.target.closest('[data-action="see-route"]');
      if (routeBtn) {
        e.preventDefault();
        const id = routeBtn.getAttribute('data-id');
        openRiderRouteModal(id);
        return;
      }
    });
  }

  // Handle Delivery Form Submission
  if (formConfirmDelivered) {
    formConfirmDelivered.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!activeConfirmOrder || isSubmittingDelivery) return;
      isSubmittingDelivery = true;

      const btnSubmitDelivered = document.getElementById('btn-submit-delivered');
      if (btnSubmitDelivered) {
        btnSubmitDelivered.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Completing Delivery...';
        btnSubmitDelivered.disabled = true;
      }

      const orderId = activeConfirmOrder.id;
      const isAlreadyVerifiedDoorstepUpi = Boolean(
        activeConfirmOrder?.doorstepUpi ||
        activeConfirmOrder?.doorstep_upi ||
        String(activeConfirmOrder?.paymentMethod || activeConfirmOrder?.payment_method || '').toLowerCase() === 'doorstep_upi' ||
        (String(activeConfirmOrder?.cfOrderId || activeConfirmOrder?.cf_order_id || '').includes('doorstep_') &&
          String(activeConfirmOrder?.cfPaymentStatus || activeConfirmOrder?.cf_payment_status || '').toUpperCase() === 'SUCCESS')
      );
      const isCod = isCashOnDelivery(activeConfirmOrder);
      const cash = extractCashAmount(activeConfirmOrder.total);

      if (isCod && !DOORSTEP_UPI_ENABLED && currentDoorstepPaymentMode !== 'cash') {
        setDoorstepPaymentMode('cash');
      }

      // Explicit confirmation check: ensure rider confirmed collection
      if (isCod && !isAlreadyVerifiedDoorstepUpi) {
        if (currentDoorstepPaymentMode === 'cash' && checkCashReceived && !checkCashReceived.checked) {
          showToast('⚠️ Please confirm cash collection by checking the box.', 'warning');
          isSubmittingDelivery = false;
          if (btnSubmitDelivered) {
            btnSubmitDelivered.innerHTML = '<i class="fa-solid fa-check-double"></i> Mark Order Delivered';
            btnSubmitDelivered.style.background = '';
            btnSubmitDelivered.disabled = false;
          }
          return;
        }
        const hasVerifiedCashfreeSession = Boolean(
          currentDoorstepCashfreeSession &&
          String(currentDoorstepCashfreeSession.orderId || '').replace(/^#/, '') === String(orderId || '').replace(/^#/, '') &&
          currentDoorstepCashfreeSession.isPaid
        );
        const isDoorstepUpi = DOORSTEP_UPI_ENABLED && currentDoorstepPaymentMode === 'upi' && (
          hasVerifiedCashfreeSession || Boolean(activeConfirmOrder?.doorstepUpi || activeConfirmOrder?.doorstep_upi || String(activeConfirmOrder?.cfPaymentStatus || activeConfirmOrder?.cf_payment_status || '').toUpperCase() === 'SUCCESS')
        );
        if (currentDoorstepPaymentMode === 'upi' && !isDoorstepUpi) {
          showToast('Please verify the customer UPI QR payment via Cashfree first, or switch to Cash Collected.', 'warning');
          isSubmittingDelivery = false;
          if (btnSubmitDelivered) {
            btnSubmitDelivered.innerHTML = '<i class="fa-solid fa-check-double"></i> Mark Order Delivered';
            btnSubmitDelivered.style.background = '';
            btnSubmitDelivered.disabled = false;
          }
          return;
        }
      }

      const hasVerifiedCf = Boolean(
        currentDoorstepCashfreeSession &&
        String(currentDoorstepCashfreeSession.orderId || '').replace(/^#/, '') === String(orderId || '').replace(/^#/, '') &&
        currentDoorstepCashfreeSession.isPaid
      );
      const isDoorstepUpi = DOORSTEP_UPI_ENABLED && (isCod && currentDoorstepPaymentMode === 'upi') && (
        hasVerifiedCf || Boolean(activeConfirmOrder?.doorstepUpi || activeConfirmOrder?.doorstep_upi || String(activeConfirmOrder?.cfPaymentStatus || activeConfirmOrder?.cf_payment_status || '').toUpperCase() === 'SUCCESS')
      ) || Boolean(DOORSTEP_UPI_ENABLED && isAlreadyVerifiedDoorstepUpi);
      const cashCollected = isDoorstepUpi ? 0 : (isCod ? Number(cash) : 0);
      const finalPaymentMethod = isDoorstepUpi ? 'doorstep_upi' : (isCod ? 'cod' : 'online');

      // 500-Meter Doorstep Geofence Enforcement Defense
      const dropCoords = getOrderDropCoordinates(activeConfirmOrder);
      const hasCustomerCoords = Boolean(dropCoords.hasCustomerCoords && dropCoords.lat && dropCoords.lng);
      let distMeters = 0;

      if (hasCustomerCoords) {
        if (!isRiderGpsSyncedAndFresh()) {
          triggerNativeSingleLocationFix();
          initRiderLiveGeolocation(true);
          showToast('📍 GPS Location Required: Please enable GPS to confirm doorstep delivery.', 'error');
          isSubmittingDelivery = false;
          if (btnSubmitDelivered) {
            btnSubmitDelivered.innerHTML = '<i class="fa-solid fa-check-double"></i> Mark Order Delivered';
            btnSubmitDelivered.style.background = '';
            btnSubmitDelivered.disabled = false;
          }
          return;
        }
        distMeters = calculateStraightDistanceMeters(riderLiveLocation.lat, riderLiveLocation.lng, dropCoords.lat, dropCoords.lng);
        if (distMeters > MAX_DOORSTEP_GEOFENCE_METERS) {
          const distDisplay = distMeters >= 1000 ? `${(distMeters / 1000).toFixed(1)} km` : `${distMeters}m`;
          showToast(`⚠️ Delivery Blocked: You are ${distDisplay} away from customer doorstep. You must stay within a 500m radius to complete delivery.`, 'error');
          triggerNativeSingleLocationFix();
          initRiderLiveGeolocation(true);
          isSubmittingDelivery = false;
          if (btnSubmitDelivered) {
            btnSubmitDelivered.innerHTML = '<i class="fa-solid fa-check-double"></i> Mark Order Delivered';
            btnSubmitDelivered.style.background = '';
            btnSubmitDelivered.disabled = false;
          }
          return;
        }
      }

      // Clear any active doorstep waiting countdown for this order
      const cleanOrderId = String(orderId).trim().replace(/^#/, '');
      localStorage.removeItem(`quickbite_cnr_start_${cleanOrderId}`);

      const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
      const priorAssignedPin = String(activeConfirmOrder.assignedRiderPin || activeConfirmOrder.assigned_rider_pin || '').trim();
      if (!priorAssignedPin) {
        try {
          const claimRes = dataService.claimOrderByBagCode(
            activeConfirmOrder.pickupCode || activeConfirmOrder.bagCode || '',
            currentRider.pin,
            activeConfirmOrder.id,
            { riderLat: riderLiveLocation.lat, riderLng: riderLiveLocation.lng }
          );
          if (claimRes?.serverPromise) {
            await claimRes.serverPromise;
          }
        } catch (claimErr) {
          console.warn('[Rider Confirm] Claiming unassigned order before delivery failed:', claimErr);
        }
      }
      activeConfirmOrder.assignedRiderPin = activeConfirmOrder.assignedRiderPin || currentRider.pin;
      activeConfirmOrder.assignedRiderName = activeConfirmOrder.assignedRiderName || currentRider.name;
      activeConfirmOrder.deliveredAt = Date.now();

      // Calculate order payout for this order
      const payoutCfg = dataService.getPayoutConfig();
      const shiftStart = typeof getShiftStartTimeMs === 'function' ? getShiftStartTimeMs() : Date.now();
      const myPin = String(currentRider.pin || '').trim();
      const currentDelivered = dataService.getOrders().filter(o => {
        if (!o) return false;
        const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
        if (o.status !== 'delivered' || oPin !== myPin) return false;
        const ts = Number(o.deliveredAt || o.undeliveredAt || o.updatedAt || o.claimedAt || o.createdAt || 0);
        return !ts || ts >= shiftStart;
      });
      const orderPayout = dataService.calculateOrderPayout(activeConfirmOrder, currentDelivered.length + 1, payoutCfg);

      // Update in dataService with rider authorization
      let updateResult = null;
      let serverDeliveryRes = null;
      try {
        const hasValidRiderCoords =
          Number.isFinite(Number(riderLiveLocation.lat)) &&
          Number.isFinite(Number(riderLiveLocation.lng)) &&
          !(Number(riderLiveLocation.lat) === 0 && Number(riderLiveLocation.lng) === 0);
        updateResult = dataService.updateOrderStatus(orderId, 'delivered', 'rider', {
          assignedRiderPin: activeConfirmOrder.assignedRiderPin,
          assignedRiderName: activeConfirmOrder.assignedRiderName,
          deliveredAt: activeConfirmOrder.deliveredAt,
          cashCollected,
          paymentMethod: finalPaymentMethod,
          isPaidOnline: isDoorstepUpi || !isCod,
          doorstepUpi: isDoorstepUpi,
          upiManualVerified: isDoorstepUpi,
          riderPayoutAmount: orderPayout.amount,
          riderPayoutFormula: orderPayout.formula,
          ...(hasValidRiderCoords ? { riderLat: riderLiveLocation.lat, riderLng: riderLiveLocation.lng } : {})
        });
        if (updateResult && updateResult.serverPromise) {
          serverDeliveryRes = await updateResult.serverPromise;
        }
      } catch (actionErr) {
        isSubmittingDelivery = false;
        if (btnSubmitDelivered) {
          btnSubmitDelivered.innerHTML = '<i class="fa-solid fa-check-double"></i> Mark Order Delivered';
          btnSubmitDelivered.style.background = '';
          btnSubmitDelivered.disabled = false;
        }
        showToast(`❌ Could not complete delivery: ${actionErr?.message || 'Server error'}`, 'error');
        const errMsgLower = String(actionErr?.message || '').toLowerCase();
        const errStatusCode = Number(actionErr?.status || actionErr?.data?.status || 0);
        if (
          errMsgLower.includes('claim_order') ||
          errMsgLower.includes('terminal state') ||
          errMsgLower.includes('another rider') ||
          errStatusCode === 404 ||
          errStatusCode === 409
        ) {
          closeConfirmModal();
          dataService._lastOrdersSyncVersion = 0;
          if (typeof dataService.syncOrdersFromSupabase === 'function') {
            await dataService.syncOrdersFromSupabase(true).catch(() => {});
          }
        }
        renderPortal();
        return;
      }
      isSubmittingDelivery = false;

      const paidOnlineJustNow = Boolean(serverDeliveryRes?.paidOnlineJustNow || updateResult?._paidOnlineJustNow);
      const effectiveIsCod = paidOnlineJustNow ? false : isCod;
      const effectiveIsDoorstepUpi = paidOnlineJustNow ? false : isDoorstepUpi;
      const effectiveCash = paidOnlineJustNow ? 0 : cash;

      // Trigger Confetti Celebration!
      try {
        confetti({
          particleCount: 90,
          spread: 70,
          origin: { y: 0.6 }
        });
      } catch {}

      // Check remaining active parcels on this delivery run (both in transit and accepted going to restaurant)
      const remainingParcels = dataService.getOrders().filter(o => {
        if (!o) return false;
        const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
        const oCleanId = String(o.id || '').trim().replace(/^#/, '');
        return (o.status === 'on_the_way' || dataService.isOrderGoingToRestaurant(o)) && 
          (oPin === myPin || !oPin) &&
          oCleanId !== cleanOrderId;
      });

      closeConfirmModal();

      const updatedSummary = dataService.getRiderPayoutSummary(currentRider.pin);

      if (paidOnlineJustNow) {
        if (!isRiderBreakSilenceActive()) {
          try { playNotificationSound('accepted'); } catch {}
        }
        showToast(`✅ Paid Online Just Now for ${orderId} — ₹0 to collect! Do NOT collect cash from customer. +₹${orderPayout.amount.toFixed(2)} added to your payout balance.`, 'warning');
      } else if (remainingParcels.length > 0) {
        activeTab = 'active';
        persistRiderTab('active');
        showToast(`🎉 Parcel ${orderId} delivered! +₹${orderPayout.amount.toFixed(2)} added to your payout balance! (Total balance: ₹${updatedSummary.payoutBalance.toFixed(2)}). ${remainingParcels.length} parcel${remainingParcels.length > 1 ? 's' : ''} remaining.`, 'success');
      } else {
        activeTab = 'delivered';
        persistRiderTab('delivered');
        const paymentMsg = effectiveIsDoorstepUpi
          ? `Customer paid ₹${cash} via PhonePe/UPI directly to restaurant (Cash in hand: ₹0).`
          : (effectiveIsCod ? `₹${effectiveCash} added to Cash in Hand.` : 'Paid Online.');
        showToast(`🎉 All parcels delivered! +₹${orderPayout.amount.toFixed(2)} added to your payout balance! (Total balance: ₹${updatedSummary.payoutBalance.toFixed(2)}) • ${paymentMsg}`, 'success');
      }

      if (paidOnlineJustNow && remainingParcels.length === 0) {
        activeTab = 'delivered';
        persistRiderTab('delivered');
      } else if (paidOnlineJustNow) {
        activeTab = 'active';
        persistRiderTab('active');
      }

      updateActiveTabUI();
      renderPortal();

      // Broadcast update
      try {
        localStorage.setItem('quickbite_order_status_sync', JSON.stringify({
          orderId,
          status: 'delivered',
          statusLabel: 'Delivered',
          stepIndex: 4,
          eta: 'Delivered 🎉',
          timestamp: Date.now()
        }));
      } catch {}
    });
  }

  // ========================================================
  // RIDER DROP ASSIGNED ORDER (STAGE 1) MODAL CONTROLLER
  // ========================================================
  let activeDropOrderId = null;
  let selectedDropReason = 'Vehicle issue / Puncture';

  const modalRiderDropBackdrop = document.getElementById('modal-rider-drop-backdrop');
  const btnCloseRiderDrop = document.getElementById('btn-close-rider-drop');
  const btnCancelRiderDrop = document.getElementById('btn-cancel-rider-drop');
  const btnConfirmRiderDrop = document.getElementById('btn-confirm-rider-drop');
  const dropReasonPills = document.querySelectorAll('.btn-drop-reason-pill');

  dropReasonPills.forEach(pill => {
    pill.addEventListener('click', () => {
      dropReasonPills.forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      selectedDropReason = pill.getAttribute('data-reason') || 'Unable to pick up';
    });
  });

  function openRiderDropModal(orderId) {
    if (!modalRiderDropBackdrop) return;
    activeDropOrderId = orderId;
    selectedDropReason = 'Vehicle issue / Puncture';
    dropReasonPills.forEach((p, idx) => {
      p.classList.toggle('active', idx === 0);
      if (idx === 0) selectedDropReason = p.getAttribute('data-reason') || 'Vehicle issue / Puncture';
    });
    modalRiderDropBackdrop.classList.add('open');
    modalRiderDropBackdrop.style.display = 'flex';
    backNav.pushStep('modal-rider-drop', () => closeRiderDropModal());
  }

  function closeRiderDropModal() {
    if (!modalRiderDropBackdrop) return;
    modalRiderDropBackdrop.classList.remove('open');
    modalRiderDropBackdrop.style.display = 'none';
    activeDropOrderId = null;
    if (typeof backNav.removeStep === 'function') {
      backNav.removeStep('modal-rider-drop');
    }
  }

  if (btnCloseRiderDrop) btnCloseRiderDrop.addEventListener('click', closeRiderDropModal);
  if (btnCancelRiderDrop) btnCancelRiderDrop.addEventListener('click', closeRiderDropModal);
  if (modalRiderDropBackdrop) {
    modalRiderDropBackdrop.addEventListener('click', (e) => {
      if (e.target === modalRiderDropBackdrop) closeRiderDropModal();
    });
  }

  if (btnConfirmRiderDrop) {
    btnConfirmRiderDrop.addEventListener('click', async () => {
      if (!activeDropOrderId) return;
      const orderId = activeDropOrderId;
      btnConfirmRiderDrop.disabled = true;
      btnConfirmRiderDrop.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Releasing...';
      try {
        const res = await dataService.dropAssignedOrder(orderId, selectedDropReason);
        if (res && res.success) {
          showToast(`✅ Order ${orderId} released. Returned to available pool.`, 'success');
          closeRiderDropModal();
          renderPortal();
        } else {
          showToast(res?.error || 'Failed to release order', 'warning');
        }
      } catch (err) {
        showToast(`⚠️ Error releasing order: ${err?.message || err}`, 'error');
      } finally {
        btnConfirmRiderDrop.disabled = false;
        btnConfirmRiderDrop.innerHTML = 'Release Order';
      }
    });
  }

  // ========================================================
  // NO CUSTOMER RESPONSE (7-MIN AUTO-RETURN TO KITCHEN) PROTOCOL
  // ========================================================
  let activeCnrOrder = null;
  let cnrTimerInterval = null;
  let isSubmittingCnr = false;
  const autoReturningOrderIds = new Set();
  const autoReturnBackoffUntil = new Map();

  async function autoReturnUnreachableOrder(order) {
    if (!order || order.status !== 'on_the_way') return;
    const cleanId = String(order.id || '').trim().replace(/^#/, '');
    if (!cleanId || autoReturningOrderIds.has(cleanId)) return;
    const blockedUntil = autoReturnBackoffUntil.get(cleanId) || 0;
    if (Date.now() < blockedUntil) return;

    // Never auto-return an order while rider is actively completing payment in the Delivered modal
    if (
      modalConfirmBackdrop &&
      modalConfirmBackdrop.classList.contains('open') &&
      activeConfirmOrder &&
      String(activeConfirmOrder.id || '').trim().replace(/^#/, '') === cleanId
    ) {
      return;
    }

    const startTime = Number(order.waitingStartedAt) || Number(localStorage.getItem(`quickbite_cnr_start_${cleanId}`) || 0);
    if (!startTime || (Date.now() - startTime) < DOORSTEP_WAIT_TOTAL_SECONDS * 1000) {
      return;
    }

    autoReturningOrderIds.add(cleanId);
    const isModalForThisOrder = Boolean(
      activeCnrOrder && String(activeCnrOrder.id || '').trim().replace(/^#/, '') === cleanId
    );
    if (isModalForThisOrder) {
      isSubmittingCnr = true;
    }

    const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
    try {
      const hasCoords = Boolean(riderLiveLocation.hasGps && riderLiveLocation.lat && riderLiveLocation.lng);
      const updateResult = dataService.riderUndeliveredOrder(order.id, {
        reason: 'No customer response after 7 mins doorstep wait',
        riderPin: currentRider.pin,
        returnToKitchen: true,
        ...(hasCoords ? { riderLat: riderLiveLocation.lat, riderLng: riderLiveLocation.lng } : {})
      });
      if (updateResult && updateResult.serverPromise) {
        await updateResult.serverPromise;
      }

      autoReturnBackoffUntil.delete(cleanId);
      try {
        localStorage.removeItem(`quickbite_cnr_start_${cleanId}`);
        localStorage.removeItem('quickbite_order_doorstep_wait');
      } catch {}

      if (isModalForThisOrder) {
        closeUnreachableModal();
      }
      showToast(`📦 7-min timer finished — Order ${order.id} returned to kitchen (No customer response). ₹0 cash liability.`, 'info');

      const remainingParcels = getRiderActiveOrdersList();
      activeTab = remainingParcels.length > 0 ? 'active' : 'delivered';
      persistRiderTab(activeTab);
      updateActiveTabUI();
      renderPortal();
    } catch (err) {
      const errCode = err?.data?.code || err?.code;
      const remSec = Number(err?.data?.remainingSeconds || err?.remainingSeconds || 0);
      if (errCode === 'DOORSTEP_WAIT_ACTIVE') {
        if (remSec > 0) {
          autoReturnBackoffUntil.delete(cleanId);
          const syncedStart = Date.now() - Math.max(0, (DOORSTEP_WAIT_TOTAL_SECONDS - remSec) * 1000);
          try { localStorage.setItem(`quickbite_cnr_start_${cleanId}`, String(syncedStart)); } catch {}
          order.waitingStartedAt = syncedStart;
          if (isModalForThisOrder && activeCnrOrder) activeCnrOrder.waitingStartedAt = syncedStart;
          renderPortal();
        } else {
          autoReturnBackoffUntil.set(cleanId, Date.now() + 20000);
        }
      } else if (errCode === 'DOORSTEP_WAIT_NOT_STARTED') {
        autoReturnBackoffUntil.set(cleanId, Date.now() + 60000);
        try {
          localStorage.removeItem(`quickbite_cnr_start_${cleanId}`);
          localStorage.removeItem('quickbite_order_doorstep_wait');
        } catch {}
        if (isModalForThisOrder) closeUnreachableModal();
        showToast(`⚠️ Doorstep timer was not active on server for ${order.id}.`, 'warning');
        renderPortal();
      } else {
        autoReturnBackoffUntil.set(cleanId, Date.now() + 20000);
        showToast(`⚠️ Auto-return error: ${err?.message || 'Will retry automatically'}`, 'error');
      }
    } finally {
      autoReturningOrderIds.delete(cleanId);
      if (isModalForThisOrder) {
        isSubmittingCnr = false;
      }
    }
  }

  function checkExpiredDoorstepWaits() {
    const currentRider = dataService.getActiveRider();
    const myPin = String(currentRider?.pin || '').trim();
    if (!myPin) return;
    const now = Date.now();
    const orders = dataService.getOrders();
    orders.forEach((order) => {
      if (!order || order.status !== 'on_the_way') return;
      const oPin = String(order.assignedRiderPin || order.assigned_rider_pin || '').trim();
      if (oPin !== myPin) return;
      const cleanId = String(order.id || '').trim().replace(/^#/, '');
      const startTime = Number(order.waitingStartedAt) || Number(localStorage.getItem(`quickbite_cnr_start_${cleanId}`) || 0);
      if (startTime > 0 && (now - startTime) >= DOORSTEP_WAIT_TOTAL_SECONDS * 1000) {
        autoReturnUnreachableOrder(order);
      }
    });
  }

  function openUnreachableModal(orderId) {
    const list = dataService.getOrders();
    const cleanId = String(orderId || '').trim().replace(/^#/, '');
    const order = list.find(o => o && String(o.id || '').trim().replace(/^#/, '') === cleanId);
    if (!order || order.status !== 'on_the_way') return;

    isSubmittingCnr = false;
    const timerStorageKey = `quickbite_cnr_start_${cleanId}`;
    const existingStart = Number(order.waitingStartedAt) || Number(localStorage.getItem(timerStorageKey) || 0);

    // 500-Meter Doorstep Geofence Check when starting a fresh doorstep wait timer
    const dropCoords = getOrderDropCoordinates(order);
    const hasCustomerCoords = Boolean(dropCoords.hasCustomerCoords && dropCoords.lat && dropCoords.lng);
    if (!existingStart && hasCustomerCoords) {
      if (!riderLiveLocation.hasGps || (Date.now() - (riderLiveLocation.lastUpdated || 0) > 180000)) {
        showToast('📍 Live GPS required: Please wait for a GPS signal to verify you are at the customer doorstep.', 'warning');
        initRiderLiveGeolocation(true);
        return;
      }
      const distMeters = calculateStraightDistanceMeters(
        riderLiveLocation.lat,
        riderLiveLocation.lng,
        dropCoords.lat,
        dropCoords.lng
      );
      if (distMeters > MAX_DOORSTEP_GEOFENCE_METERS) {
        const distDisplay = distMeters >= 1000 ? `${(distMeters / 1000).toFixed(1)} km` : `${distMeters}m`;
        showToast(`📍 Geofence Alert: You are ${distDisplay} away from customer doorstep. The 7-minute waiting protocol can only be started when you have arrived at the customer doorstep (within 500m).`, 'error');
        return;
      }
    }

    activeCnrOrder = order;

    const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
    const safeId = String(order?.id || '').startsWith('#') ? String(order.id) : `#${order?.id || '0000'}`;

    // Persistent 7-Minute Waiting Countdown Timer
    let startTime = existingStart;
    if (!startTime) {
      startTime = Date.now();
      localStorage.setItem(timerStorageKey, String(startTime));
      const hasRiderGps = Boolean(riderLiveLocation.hasGps && riderLiveLocation.lat && riderLiveLocation.lng);
      const waitRes = dataService.riderWaitingAtDoorstep(order.id, {
        riderPin: currentRider.pin,
        waitingStartedAt: startTime,
        ...(hasRiderGps ? { riderLat: riderLiveLocation.lat, riderLng: riderLiveLocation.lng } : {})
      });
      if (waitRes && waitRes.serverPromise) {
        waitRes.serverPromise.catch((err) => {
          if (activeCnrOrder && String(activeCnrOrder.id || '').trim().replace(/^#/, '') === cleanId) {
            closeUnreachableModal();
          }
          showToast(`❌ ${err?.message || 'Could not start doorstep wait timer'}`, 'error');
          renderPortal();
        });
      }
      showToast(`⏱️ 7-Minute doorstep waiting timer started for ${safeId}. Customer & kitchen alerted.`, 'info');
    } else if (localStorage.getItem(timerStorageKey) !== String(startTime)) {
      try { localStorage.setItem(timerStorageKey, String(startTime)); } catch {}
    }

    // Show "Customer Answered / Cancel Wait" button if customer answers or rider tapped accidentally
    const btnRevertUnreachable = document.getElementById('btn-revert-unreachable');
    if (btnRevertUnreachable) {
      btnRevertUnreachable.style.display = 'inline-flex';
    }

    if (unreachableOrderBadge) unreachableOrderBadge.textContent = `ORDER ${safeId}`;

    // Extract customer phone
    const rawAddrs = dataService.getAllAddressesRaw();
    const rawCustomerPhone = extractPhoneFromOrder(order, rawAddrs) || order.customerPhone || '';
    const cleanPhoneDigits = String(rawCustomerPhone || '').replace(/\D/g, '');
    const validTenDigits = cleanPhoneDigits.length >= 10 ? cleanPhoneDigits.slice(-10) : '';
    const hasRealPhone = Boolean(validTenDigits);
    const dialerPhone = hasRealPhone ? `+91${validTenDigits}` : '';
    const displayPhone = hasRealPhone
      ? `+91 ${validTenDigits.slice(0, 5)} ${validTenDigits.slice(5)}`
      : 'Phone not provided';

    if (cnrCustomerPhoneDisplay) cnrCustomerPhoneDisplay.textContent = displayPhone;
    if (cnrBtnCallCustomer) {
      cnrBtnCallCustomer.href = hasRealPhone ? `tel:${dialerPhone}` : 'javascript:void(0)';
      cnrBtnCallCustomer.classList.toggle('disabled', !hasRealPhone);
    }

    // Urgent Doorstep WhatsApp
    if (cnrBtnWhatsapp) {
      const urgentWaMsg = `Hello ${order.customerName || 'Customer'}, this is your Savera Paradise delivery partner. I have reached your doorstep with Order ${safeId}. I tried calling you on ${displayPhone} but could not reach you. Please open the door or call me back immediately. Thank you!`;
      const waDigits = hasRealPhone ? `91${validTenDigits}` : '';
      cnrBtnWhatsapp.href = hasRealPhone ? `https://wa.me/${waDigits}?text=${encodeURIComponent(urgentWaMsg)}` : 'javascript:void(0)';
      cnrBtnWhatsapp.classList.toggle('disabled', !hasRealPhone);
    }

    // Kitchen Manager Direct Phone
    const settings = dataService.getSettings();
    const managerPhone = settings?.restaurantPhone || settings?.helpline || '+91 98450 12345';
    if (cnrManagerPhoneDisplay) cnrManagerPhoneDisplay.textContent = managerPhone;
    if (cnrBtnCallManager) {
      cnrBtnCallManager.href = `tel:${String(managerPhone).replace(/[^0-9+]/g, '')}`;
    }

    // Start live countdown ticker
    if (cnrTimerInterval) clearInterval(cnrTimerInterval);
    updateCnrCountdown();
    cnrTimerInterval = setInterval(updateCnrCountdown, 1000);

    if (modalUnreachableBackdrop) {
      modalUnreachableBackdrop.classList.add('open');
      backNav.pushStep('modal-unreachable', () => closeUnreachableModal());
    }
  }

  function updateCnrCountdown() {
    if (!activeCnrOrder) return;
    const cleanId = String(activeCnrOrder.id || '').trim().replace(/^#/, '');
    const startTime = Number(activeCnrOrder.waitingStartedAt) || Number(localStorage.getItem(`quickbite_cnr_start_${cleanId}`) || 0);
    if (!startTime) return;

    const elapsedSeconds = Math.floor((Date.now() - startTime) / 1000);
    const totalDuration = DOORSTEP_WAIT_TOTAL_SECONDS; // 7 minutes (420 seconds)
    const remainingSeconds = Math.max(0, totalDuration - elapsedSeconds);

    const minutes = Math.floor(remainingSeconds / 60);
    const seconds = remainingSeconds % 60;
    const formatted = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;

    if (cnrClockDisplay) {
      cnrClockDisplay.textContent = formatted;
      if (remainingSeconds === 0) {
        cnrClockDisplay.classList.add('expired');
      } else {
        cnrClockDisplay.classList.remove('expired');
      }
    }

    const pct = Math.max(0, Math.min(100, (remainingSeconds / totalDuration) * 100));
    if (cnrProgressFill) {
      cnrProgressFill.style.width = `${pct}%`;
      if (remainingSeconds === 0) {
        cnrProgressFill.style.background = '#EF4444';
      } else if (remainingSeconds < 120) {
        cnrProgressFill.style.background = 'linear-gradient(90deg, #EF4444, #F59E0B)';
      } else {
        cnrProgressFill.style.background = 'linear-gradient(90deg, #F59E0B, #10B981)';
      }
    }

    if (cnrTimerStatusBadge) {
      if (remainingSeconds === 0) {
        cnrTimerStatusBadge.textContent = '🔄 Auto-Returning to Kitchen...';
        cnrTimerStatusBadge.style.background = 'rgba(239, 68, 68, 0.2)';
        cnrTimerStatusBadge.style.color = '#F87171';
        cnrTimerStatusBadge.style.borderColor = 'rgba(239, 68, 68, 0.4)';
      } else {
        cnrTimerStatusBadge.textContent = `⏱️ ${Math.ceil(remainingSeconds / 60)} Mins Left`;
        cnrTimerStatusBadge.style.background = 'rgba(245, 158, 11, 0.2)';
        cnrTimerStatusBadge.style.color = '#FCD34D';
        cnrTimerStatusBadge.style.borderColor = 'rgba(245, 158, 11, 0.4)';
      }
    }

    if (cnrClockSub) {
      if (remainingSeconds === 0) {
        cnrClockSub.textContent = '7-minute timer completed. Automatically returning parcel to kitchen (No customer response)...';
        cnrClockSub.style.color = '#FCA5A5';
      } else {
        cnrClockSub.textContent = 'Customer & kitchen alerted. Wait 7 mins at the doorstep — at 00:00 the order automatically returns to kitchen.';
        cnrClockSub.style.color = '#CBD5E1';
      }
    }

    if (remainingSeconds === 0 && !isSubmittingCnr && activeCnrOrder.status === 'on_the_way') {
      autoReturnUnreachableOrder(activeCnrOrder);
    }
  }

  function closeUnreachableModal() {
    if (cnrTimerInterval) {
      clearInterval(cnrTimerInterval);
      cnrTimerInterval = null;
    }
    if (modalUnreachableBackdrop) {
      modalUnreachableBackdrop.classList.remove('open');
    }
    backNav.removeStep('modal-unreachable');
    activeCnrOrder = null;
    isSubmittingCnr = false;
    renderPortal();
  }

  if (modalUnreachableClose) modalUnreachableClose.addEventListener('click', closeUnreachableModal);
  if (btnCloseUnreachableModal) btnCloseUnreachableModal.addEventListener('click', closeUnreachableModal);
  if (modalUnreachableBackdrop) {
    modalUnreachableBackdrop.addEventListener('click', (e) => {
      if (e.target === modalUnreachableBackdrop) closeUnreachableModal();
    });
  }

  // Revert Accidental Unreachable Wait Button ("Customer Answered / Cancel Wait")
  const btnRevertUnreachable = document.getElementById('btn-revert-unreachable');
  if (btnRevertUnreachable) {
    btnRevertUnreachable.addEventListener('click', () => {
      if (!activeCnrOrder) return;
      const targetOrder = activeCnrOrder;
      const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
      const cleanId = String(targetOrder.id || '').trim().replace(/^#/, '');

      autoReturnBackoffUntil.delete(cleanId);
      // Clean local timer
      if (cnrTimerInterval) {
        clearInterval(cnrTimerInterval);
        cnrTimerInterval = null;
      }
      localStorage.removeItem(`quickbite_cnr_start_${cleanId}`);
      closeUnreachableModal();

      // Revert wait in dataService and Supabase
      dataService.cancelDoorstepWait(targetOrder.id, { riderPin: currentRider.pin });

      showToast('✓ Customer answered! Wait timer cancelled.', 'success');
    });
  }

  // ========================================================
  // RIDER RELEASE ORDER (STAGE 2 -> READY FOR PICKUP POOL) MODAL CONTROLLER
  // ========================================================
  const modalRiderReturnBackdrop = document.getElementById('modal-rider-return-backdrop');
  const modalRiderReturnClose = document.getElementById('modal-rider-return-close');
  const btnCancelRiderReturn = document.getElementById('btn-cancel-rider-return');
  const btnConfirmRiderReturn = document.getElementById('btn-confirm-rider-return');
  const riderReturnOrderBadge = document.getElementById('rider-return-order-badge');
  const riderReturnCustomerInfo = document.getElementById('rider-return-customer-info');
  const riderReturnReasonSelect = document.getElementById('rider-return-reason');
  const riderReturnNoteInput = document.getElementById('rider-return-note');
  let activeRiderReturnOrder = null;
  let isSubmittingRiderReturn = false;

  function openRiderReturnModal(orderId) {
    if (!modalRiderReturnBackdrop) return;
    const list = dataService.getOrders();
    const cleanId = String(orderId || '').trim().replace(/^#/, '');
    const order = list.find(o => o && String(o.id || '').trim().replace(/^#/, '') === cleanId);
    if (!order) return;

    activeRiderReturnOrder = order;
    isSubmittingRiderReturn = false;
    const safeId = String(order.id || '').startsWith('#') ? String(order.id) : `#${order.id || '0000'}`;
    if (riderReturnOrderBadge) riderReturnOrderBadge.textContent = `ORDER ${safeId}`;
    const rawAddrs = dataService.getAllAddressesRaw();
    const phone = extractPhoneFromOrder(order, rawAddrs) || order.customerPhone || '';
    if (riderReturnCustomerInfo) {
      riderReturnCustomerInfo.textContent = `${order.customerName || 'Customer'}${phone ? ` (${phone})` : ''} • ${order.paymentMethod || 'Order'} ${order.total || ''}`;
    }
    if (riderReturnReasonSelect) riderReturnReasonSelect.selectedIndex = 0;
    if (riderReturnNoteInput) riderReturnNoteInput.value = '';
    if (btnConfirmRiderReturn) btnConfirmRiderReturn.disabled = false;

    modalRiderReturnBackdrop.classList.add('open');
    backNav.pushStep('modal-rider-return', () => closeRiderReturnModal());
  }

  function closeRiderReturnModal() {
    if (modalRiderReturnBackdrop) modalRiderReturnBackdrop.classList.remove('open');
    activeRiderReturnOrder = null;
    backNav.removeStep('modal-rider-return');
  }

  if (modalRiderReturnClose) modalRiderReturnClose.addEventListener('click', closeRiderReturnModal);
  if (btnCancelRiderReturn) btnCancelRiderReturn.addEventListener('click', closeRiderReturnModal);
  if (modalRiderReturnBackdrop) {
    modalRiderReturnBackdrop.addEventListener('click', (e) => {
      if (e.target === modalRiderReturnBackdrop) closeRiderReturnModal();
    });
  }

  if (btnConfirmRiderReturn) {
    btnConfirmRiderReturn.addEventListener('click', async () => {
      if (isSubmittingRiderReturn || !activeRiderReturnOrder) return;
      const orderId = activeRiderReturnOrder.id;
      const cleanId = String(orderId || '').trim().replace(/^#/, '');
      const baseReason = riderReturnReasonSelect ? riderReturnReasonSelect.value : 'Vehicle issue / Puncture';
      const note = riderReturnNoteInput ? riderReturnNoteInput.value.trim() : '';
      const fullReason = note ? `${baseReason}: ${note}` : baseReason;

      isSubmittingRiderReturn = true;
      const origHtml = btnConfirmRiderReturn.innerHTML;
      btnConfirmRiderReturn.disabled = true;
      btnConfirmRiderReturn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Releasing...';

      try {
        const res = await dataService.dropAssignedOrder(orderId, fullReason);
        if (!res || !res.success) {
          showToast(res?.error || 'Failed to release order', 'warning');
          renderPortal();
          return;
        }
        try { localStorage.removeItem(`quickbite_cnr_start_${cleanId}`); } catch {}
        if (cnrTimerInterval) {
          clearInterval(cnrTimerInterval);
          cnrTimerInterval = null;
        }
        markRiderStatusAlerted(orderId, 'ready_for_pickup', true);
        closeRiderReturnModal();
        showToast(`✅ Order ${orderId} released back to Ready for Pickup (₹0 payout).`, 'success');
        const remainingParcels = getRiderActiveOrdersList();
        activeTab = remainingParcels.length > 0 ? 'active' : 'ready';
        persistRiderTab(activeTab);
        updateActiveTabUI();
        renderPortal();
      } catch (err) {
        showToast(`❌ Could not release order: ${err?.message || 'Server error'}`, 'error');
        renderPortal();
      } finally {
        isSubmittingRiderReturn = false;
        btnConfirmRiderReturn.disabled = false;
        btnConfirmRiderReturn.innerHTML = origHtml;
      }
    });
  }

  // ========================================================
  // CASH IN HAND BREAKDOWN MODAL (SEGREGATED PER RIDER)
  // ========================================================
  async function maybeSyncRiderSettlementHistory(riderObj = null) {
    let targetRider = riderObj || dataService.getActiveRider();
    if ((!targetRider || dataService.isRiderOnBreakIdle()) && typeof dataService.syncRidersFromSupabase === 'function') {
      try {
        await dataService.syncRidersFromSupabase(true);
        targetRider = dataService.getActiveRider() || targetRider;
      } catch {}
    }
    const alreadySyncedUnsettled = Boolean(dataService._hasLoadedUnsettledSettlements || dataService._hasLoadedFullOrderHistory);
    if (
      targetRider &&
      !alreadySyncedUnsettled &&
      typeof dataService.needsRiderSettlementHistory === 'function' &&
      dataService.needsRiderSettlementHistory(targetRider)
    ) {
      if (typeof dataService.syncUnsettledSettlementOrders === 'function') {
        return dataService.syncUnsettledSettlementOrders(true, { bypassCache: true }).then(() => renderPortal()).catch(() => {});
      }
      if (typeof dataService.loadOrderHistory === 'function') {
        return dataService.loadOrderHistory(true).then(() => renderPortal()).catch(() => {});
      }
    }
    if (targetRider && dataService.isRiderOnBreakIdle() && typeof dataService.syncOrdersFromSupabase === 'function') {
      return dataService.syncOrdersFromSupabase(true, { bypassUnsettledCache: true }).then(() => renderPortal()).catch(() => {});
    }
    return Promise.resolve();
  }

  async function syncRiderSettlementModalData() {
    try {
      await dataService.syncRidersFromSupabase(true);
      const activeR = dataService.getActiveRider();
      const needsHist = Boolean(
        activeR &&
        typeof dataService.needsRiderSettlementHistory === 'function' &&
        dataService.needsRiderSettlementHistory(activeR)
      );
      if (needsHist && typeof dataService.syncUnsettledSettlementOrders === 'function') {
        await dataService.syncUnsettledSettlementOrders(true, { bypassCache: true });
      } else if (needsHist && typeof dataService.loadOrderHistory === 'function') {
        await dataService.loadOrderHistory(true);
      } else {
        await dataService.syncOrdersFromSupabase(true, { bypassUnsettledCache: true });
      }
    } catch {}
  }

  async function openCashSummaryModal() {
    await syncRiderSettlementModalData();
    const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
    const cashSummary = dataService.getRiderCashSummary(currentRider.pin);
    const grandTotal = cashSummary.cashInHand;
    const deliveredCodOrders = cashSummary.codOrders;

    if (modalCashLargeTotal) {
      modalCashLargeTotal.textContent = `₹${grandTotal.toLocaleString('en-IN')}`;
    }
    if (modalCashOrdersCount) {
      modalCashOrdersCount.textContent = `Rider: ${currentRider.name} (PIN: ${currentRider.pin}) • ${deliveredCodOrders.length} cash order${deliveredCodOrders.length === 1 ? '' : 's'}`;
    }

    if (cashOrdersBreakdownList) {
      if (deliveredCodOrders.length === 0) {
        cashOrdersBreakdownList.innerHTML = `
          <div style="text-align: center; padding: 20px; color: #64748B;">
            No cash collected yet for this shift.
          </div>
        `;
      } else {
        cashOrdersBreakdownList.innerHTML = deliveredCodOrders.map(o => {
          const cash = extractCashAmount(o.total);
          const time = o.createdAt ? new Date(o.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
          return `
            <div class="cash-breakdown-item">
              <div>
                <strong>${escapeHtml(o.id)}</strong> — <span>${escapeHtml(o.customerName || 'Customer')}</span>
                <div style="font-size: 0.72rem; color: #64748B;">Delivered at ${time}</div>
              </div>
              <strong>+ ₹${cash}</strong>
            </div>
          `;
        }).join('');
      }
    }

    if (btnHandoverCash) {
      const isHandoverPending = currentRider?.cashHandoverStatus === 'pending_owner_approval' && grandTotal > 0;
      if (isHandoverPending) {
        btnHandoverCash.textContent = '⏳ Handover Pending Approval';
        btnHandoverCash.disabled = true;
      } else {
        btnHandoverCash.textContent = 'Hand Over Cash to Manager';
        btnHandoverCash.disabled = grandTotal <= 0;
      }
    }

    modalCashBackdrop.classList.add('open');
    backNav.pushStep('modal-cash-summary', () => modalCashBackdrop.classList.remove('open'));
  }

  function closeCashSummaryModal() {
    modalCashBackdrop.classList.remove('open');
    backNav.removeStep('modal-cash-summary');
  }

  if (btnRiderCashSummary) btnRiderCashSummary.addEventListener('click', openCashSummaryModal);
  if (modalCashClose) modalCashClose.addEventListener('click', closeCashSummaryModal);
  if (modalCashBackdrop) {
    modalCashBackdrop.addEventListener('click', (e) => {
      if (e.target === modalCashBackdrop) closeCashSummaryModal();
    });
  }

  if (btnHandoverCash) {
    btnHandoverCash.addEventListener('click', () => {
      const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
      const cashSummary = dataService.getRiderCashSummary(currentRider.pin);
      const amount = cashSummary.cashInHand;
      if (amount <= 0) {
        showToast('ℹ️ No cash in hand to submit.', 'info');
        return;
      }
      const res = dataService.requestRiderCashHandover(currentRider.pin);
      if (res.success) {
        showToast(`💵 Handover of ₹${amount.toLocaleString('en-IN')} submitted to Kitchen/Owner! Awaiting verification.`, 'success');
        closeCashSummaryModal();
        renderPortal();
      }
    });
  }

  // Realtime notification when Owner confirms cash taken
  dataService.subscribeToChanges('cash_settled', (detail) => {
    const activeRider = dataService.getActiveRider();
    if (!detail?.riderPin || (activeRider && String(activeRider.pin) === String(detail.riderPin))) {
      playNotificationSound('accepted');
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        navigator.vibrate([100, 50, 100]);
      }
      const amtStr = detail?.amount ? `₹${Number(detail.amount).toLocaleString('en-IN')} ` : '';
      showToast(`💵 Cash Settled: Restaurant manager confirmed ${amtStr}cash receipt!`, 'success');
      sendSystemNotification({
        title: '💵 Cash Handover Confirmed!',
        body: `Restaurant received ${amtStr}cash deposit. Your drawer liability is now cleared!`,
        tag: 'rider-cash-settled',
        data: { url: '/delivery.html' }
      });
      flashTabTitle('💵 CASH SETTLED');
    }
    renderPortal();
  });

  // Realtime notification when Owner updates payout model, rates, or marks payout paid
  dataService.subscribeToChanges('payout_config_updated', () => renderPortal());
  dataService.subscribeToChanges('km_rate_updated', () => renderPortal());
  dataService.subscribeToChanges('settings', (detail) => {
    if (typeof dataService.isRiderBlockedByTestingMode === 'function' && dataService.isRiderBlockedByTestingMode()) {
      ringingParcelsQueue.length = 0;
      if (isRiderAlarmRinging) {
        stopRiderAlarm({ acknowledge: false });
      }
      if (pendingClaimOrder && isOrderHiddenByTestingMode(pendingClaimOrder)) {
        closeBagPreviewModal();
      }
      if (typeof dataService._pruneBlockedTestingModeOrdersLocal === 'function') {
        dataService._pruneBlockedTestingModeOrdersLocal();
      }
      renderPortal();
      return;
    }
    if (detail?.settings?.payoutConfig || detail?.settings?.kmPayoutRate || detail?.settings?.riderTestingModeEnabled !== undefined) {
      renderPortal();
    }
  });
  dataService.subscribeToChanges('payout_paid', (detail) => {
    const activeRider = dataService.getActiveRider();
    if (!detail?.riderPin || (activeRider && String(activeRider.pin) === String(detail.riderPin))) {
      playNotificationSound('payout_received');
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        navigator.vibrate([150, 80, 150, 80, 250]);
      }
      const amtStr = detail?.amount ? `₹${Number(detail.amount).toLocaleString('en-IN')}` : 'Your shift earnings';
      showToast(`💰 Payout Received: ${amtStr} has been transferred!`, 'success');
      sendSystemNotification({
        title: '💰 Payout Received!',
        body: `${amtStr} has been transferred to your account!`,
        tag: 'rider-payout-paid',
        data: { url: '/delivery.html' }
      });
      flashTabTitle('💰 PAYOUT RECEIVED!');
    }
    renderPortal();
  });

  // ========================================================
  // SHIFT PAYOUT & EARNINGS BREAKDOWN MODAL
  // ========================================================
  async function openPayoutModal() {
    await syncRiderSettlementModalData();
    const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
    const summary = dataService.getRiderPayoutSummary(currentRider.pin);

    const hasSettledShiftTrips = Boolean(
      summary.isPaidToday &&
      Array.isArray(summary.settledDetails) &&
      summary.settledDetails.length > 0
    );
    const unpaidItems = Array.isArray(summary.unpaidDetails)
      ? summary.unpaidDetails
      : (summary.details || []).filter(d => !d.isSettled);
    const settledItems = Array.isArray(summary.settledDetails)
      ? summary.settledDetails
      : (summary.details || []).filter(d => d.isSettled);

    const displayDelivered = summary.payoutBalance > 0
      ? (summary.unpaidDeliveredCount ?? summary.deliveredCount)
      : summary.deliveredCount;
    const displayUndelivered = summary.payoutBalance > 0
      ? (summary.unpaidUndeliveredCount ?? summary.undeliveredCount)
      : summary.undeliveredCount;
    const displayKms = summary.payoutBalance > 0
      ? (summary.unpaidKms ?? summary.totalKms)
      : summary.totalKms;

    if (modalPayoutLargeTotal) {
      modalPayoutLargeTotal.textContent = `₹${summary.payoutBalance.toFixed(2)}`;
    }
    if (modalPayoutOrdersCount) {
      const retModalNote = displayUndelivered > 0 ? ` (+${displayUndelivered} returned)` : '';
      if (summary.payoutBalance <= 0 && hasSettledShiftTrips) {
        modalPayoutOrdersCount.textContent = `From ${displayDelivered} settled order${displayDelivered === 1 ? '' : 's'}${retModalNote} • ${displayKms.toFixed(1)} km settled`;
      } else if (hasSettledShiftTrips) {
        modalPayoutOrdersCount.textContent = `From ${displayDelivered} unpaid order${displayDelivered === 1 ? '' : 's'}${retModalNote} • ${displayKms.toFixed(1)} km unpaid`;
      } else {
        modalPayoutOrdersCount.textContent = `From ${displayDelivered} delivered order${displayDelivered === 1 ? '' : 's'}${retModalNote} • ${displayKms.toFixed(1)} km total`;
      }
    }
    if (modalPayoutRiderSub) {
      modalPayoutRiderSub.textContent = `Rider: ${currentRider.name} (PIN: ${currentRider.pin})`;
    }

    if (modalPayoutStatusText) {
      modalPayoutStatusText.textContent = summary.isPaidToday && summary.payoutBalance <= 0
        ? `Paid by Owner: ₹${summary.paidAmount.toLocaleString('en-IN')} (${summary.paidTime})`
        : (summary.hasUnpaidPriorShift
          ? `Unsettled Balance (Includes ${summary.priorUnpaidCount} prior trip${summary.priorUnpaidCount === 1 ? '' : 's'})`
          : (hasSettledShiftTrips
            ? `Unsettled Balance (Owed • Already Paid ₹${summary.paidAmount.toLocaleString('en-IN')})`
            : 'Unsettled Balance (Owed to You)'));
    }

    // Scheme Info
    if (summary.method === 'tiered_milestone') {
      const cfg = summary.config.tieredMilestone;
      if (modalSchemeTitle) modalSchemeTitle.textContent = 'Tiered + Milestone Volume Incentive';
      if (modalSchemeDesc) modalSchemeDesc.textContent = `₹${cfg.basePay} base (first ${cfg.baseKm}km) + ₹${cfg.extraKmRate}/km for orders 1–${cfg.milestoneOrders}; surges to ₹${cfg.surgeExtraKmRate}/km from order ${cfg.milestoneOrders + 1} onward.`;
    } else if (summary.method === 'flat_linear') {
      const cfg = summary.config.flatLinear;
      if (modalSchemeTitle) modalSchemeTitle.textContent = 'Flat Linear Rate';
      if (modalSchemeDesc) modalSchemeDesc.textContent = `Straight ₹${cfg.ratePerKm}/km road distance driven per delivery without base fare.`;
    } else {
      const cfg = summary.config.tieredStandard;
      if (modalSchemeTitle) modalSchemeTitle.textContent = 'Tiered Standard Base Pay';
      if (modalSchemeDesc) modalSchemeDesc.textContent = `Guaranteed fixed base pay of ₹${cfg.basePay} (first ${cfg.baseKm}km) + ₹${cfg.extraKmRate}/km for extra distance.`;
    }

    // Breakdown list
    if (payoutOrdersBreakdownList) {
      if (!summary.details || summary.details.length === 0) {
        payoutOrdersBreakdownList.innerHTML = `
          <div style="text-align:center; padding:20px; color:#64748B; font-size:0.88rem;">
            <i class="fa-solid fa-receipt" style="font-size:1.8rem; margin-bottom:8px; display:block; color:#CBD5E1;"></i>
            No completed deliveries recorded yet for today's shift.<br>
            As you deliver orders, your calculated payout will appear here and add to your balance automatically!
          </div>
        `;
      } else {
        const orders = dataService.getOrders();
        const renderBreakdownRow = (item, idx, isSettledRow) => {
          const matchedOrder = orders.find(o => o.id === item.orderId) || {};
          const isUndelivered = matchedOrder.status === 'undelivered';
          const isCod = isCashOnDelivery(matchedOrder);
          const cashAmt = extractCashAmount(matchedOrder.total);
          const payLabel = isUndelivered
            ? `📦 Returned to Kitchen (₹0 Collected)`
            : (isCod ? `💵 COD: ₹${cashAmt}` : `💳 Paid Online`);
          const surgeTag = item.isSurge ? '<span style="color:#DC2626; font-weight:800; margin-left:4px;">🔥 Surge</span>' : '';
          const statusTag = isSettledRow
            ? '<span class="payout-status-settled" style="font-size:0.68rem; color:#64748B; font-weight:700;">Settled</span>'
            : '<span class="payout-status-credited" style="font-size:0.68rem; color:#059669; font-weight:700;">Credited ✓</span>';

          return `
            <div class="payout-breakdown-item${isSettledRow ? ' is-settled' : ''}"${isSettledRow ? ' style="opacity:0.78;"' : ''}>
              <div class="payout-item-left">
                <div class="payout-item-id">
                  <span>${escapeHtml(item.orderId || `Order #${idx + 1}`)}</span>
                  ${surgeTag}
                </div>
                <div class="payout-item-sub">
                  ${payLabel} • ${item.distanceKm.toFixed(1)} km • ${escapeHtml(item.formula || '')}
                </div>
              </div>
              <div class="payout-item-right">
                <strong class="payout-item-amount">+₹${item.amount.toFixed(2)}</strong>
                ${statusTag}
              </div>
            </div>
          `;
        };

        const parts = [];
        if (unpaidItems.length > 0 && settledItems.length > 0) {
          parts.push(`<div class="payout-breakdown-section-label" style="font-size:0.74rem; font-weight:800; text-transform:uppercase; color:#B45309; margin:4px 0 6px;">Unpaid Trips Owed (${unpaidItems.length})</div>`);
          parts.push(unpaidItems.map((item, idx) => renderBreakdownRow(item, idx, false)).join(''));
          parts.push(`<div class="payout-breakdown-section-label" style="font-size:0.74rem; font-weight:800; text-transform:uppercase; color:#64748B; margin:12px 0 6px; padding-top:8px; border-top:1px dashed #CBD5E1;">Settled Trips (${settledItems.length})</div>`);
          parts.push(settledItems.map((item, idx) => renderBreakdownRow(item, idx, true)).join(''));
        } else if (settledItems.length > 0) {
          parts.push(`<div class="payout-breakdown-section-label" style="font-size:0.74rem; font-weight:800; text-transform:uppercase; color:#64748B; margin:4px 0 6px;">Settled Shift Trips (${settledItems.length})</div>`);
          parts.push(settledItems.map((item, idx) => renderBreakdownRow(item, idx, true)).join(''));
        } else {
          parts.push(unpaidItems.map((item, idx) => renderBreakdownRow(item, idx, false)).join(''));
        }
        payoutOrdersBreakdownList.innerHTML = parts.join('');
      }
    }

    if (modalPayoutBackdrop) {
      modalPayoutBackdrop.classList.add('open');
      backNav.pushStep('modal-payout-summary', () => {
        modalPayoutBackdrop.classList.remove('open');
      });
    }
  }

  function closePayoutModal() {
    if (modalPayoutBackdrop) modalPayoutBackdrop.classList.remove('open');
    backNav.removeStep('modal-payout-summary');
  }

  if (modalPayoutClose) modalPayoutClose.addEventListener('click', closePayoutModal);
  if (btnClosePayoutModal) btnClosePayoutModal.addEventListener('click', closePayoutModal);
  if (modalPayoutBackdrop) {
    modalPayoutBackdrop.addEventListener('click', (e) => {
      if (e.target === modalPayoutBackdrop) closePayoutModal();
    });
  }
  if (btnRiderPayoutSummary) {
    btnRiderPayoutSummary.addEventListener('click', () => {
      switchRiderTab('earnings');
    });
  }
  if (riderEarningsStrip) riderEarningsStrip.addEventListener('click', openPayoutModal);
  if (btnEarningsHandover) btnEarningsHandover.addEventListener('click', openCashSummaryModal);
  async function syncRiderPortalDataWithHistory(forceRecent = true) {
    await Promise.allSettled([
      dataService.syncSettingsFromSupabase(true),
      dataService.syncRidersFromSupabase(true)
    ]);
    const activeR = dataService.getActiveRider();
    const needsHist = Boolean(
      activeR &&
      typeof dataService.needsRiderSettlementHistory === 'function' &&
      dataService.needsRiderSettlementHistory(activeR)
    );
    if (needsHist && typeof dataService.syncUnsettledSettlementOrders === 'function') {
      await dataService.syncUnsettledSettlementOrders(true, { bypassCache: true });
    } else if (needsHist && typeof dataService.loadOrderHistory === 'function') {
      await dataService.loadOrderHistory(true);
    } else {
      await dataService.syncOrdersFromSupabase(forceRecent, { bypassUnsettledCache: Boolean(forceRecent) });
    }
  }

  if (btnRefreshEarnings) {
    btnRefreshEarnings.addEventListener('click', async () => {
      btnRefreshEarnings.classList.add('spinning');
      try {
        dataService._lastOrdersSyncVersion = 0;
        await syncRiderPortalDataWithHistory(true);
      } catch {}
      renderPortal();
      showToast('🔄 Shift earnings refreshed!', 'info');
      setTimeout(() => {
        btnRefreshEarnings.classList.remove('spinning');
      }, 500);
    });
  }

  // ========================================================
  // TABS & NAVIGATION BAR
  // ========================================================
  function updateActiveTabUI() {
    const allNavButtons = document.querySelectorAll('.rider-tab-btn, .rider-nav-btn');
    allNavButtons.forEach(btn => {
      if (btn.getAttribute('data-tab') === activeTab) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });
  }

  function switchRiderTab(target) {
    if (!target) return;
    activeTab = target;
    persistRiderTab(target);
    updateActiveTabUI();
    renderPortal();
    if (target === 'earnings') {
      maybeSyncRiderSettlementHistory();
    }
  }

  // Handle clicks on both in-page capsule navigation bar and bottom floating capsule navigation bar
  const allNavButtons = document.querySelectorAll('.rider-tab-btn, .rider-nav-btn');
  allNavButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-tab');
      if (target) switchRiderTab(target);
    });
  });

  // Manual Refresh Button
  if (btnManualRefresh) {
    btnManualRefresh.addEventListener('click', async () => {
      btnManualRefresh.classList.add('spinning');
      try {
        await Promise.allSettled([
          dataService.syncPendingRiderDutyStatus(),
          dataService.syncPendingRiderAvatar()
        ]);
        dataService._lastOrdersSyncVersion = 0;
        await syncRiderPortalDataWithHistory(true);
      } catch {}
      syncDutyStateFromRiderProfile(dataService.getActiveRider());
      renderPortal();
      showToast('🔄 Live orders updated!', 'info');
      setTimeout(() => {
        btnManualRefresh.classList.remove('spinning');
      }, 500);
    });
  }


  // ========================================================
  // REAL-TIME SYNC & NOTIFICATION LISTENERS
  // ========================================================
  function parseNativeRiderAcknowledgedIds(rawInput) {
    const collected = [];
    const appendInput = (val) => {
      if (!val) return;
      if (Array.isArray(val)) {
        val.forEach(item => {
          if (item) collected.push(String(item).trim());
        });
      } else if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) return;
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
              parsed.forEach(item => {
                if (item) collected.push(String(item).trim());
              });
            }
          } catch {}
        } else {
          collected.push(trimmed);
        }
      }
    };
    appendInput(rawInput);
    try {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.getAcknowledgedAlarmIds === 'function') {
        appendInput(window.AndroidNative.getAcknowledgedAlarmIds());
      }
    } catch {}
    return collected.filter(Boolean);
  }

  function isRiderStatusAlerted(orderId, status) {
    try {
      const cleanId = String(orderId || '').trim().replace(/^#/, '');
      if (!cleanId) return false;
      const stored = JSON.parse(localStorage.getItem('quickbite_rider_alerted_statuses') || '{}');
      if (Boolean(stored[`${cleanId}:${status}`] || stored[`#${cleanId}:${status}`])) {
        return true;
      }
      if (status === 'ready_for_pickup' && typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.isOrderAlarmAcknowledged === 'function') {
        if (window.AndroidNative.isOrderAlarmAcknowledged(cleanId)) {
          markRiderStatusAlerted(cleanId, 'ready_for_pickup', false);
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  function markRiderStatusAlerted(orderId, status, syncToNative = true) {
    try {
      const cleanId = String(orderId || '').trim().replace(/^#/, '');
      if (!cleanId) return;
      const stored = JSON.parse(localStorage.getItem('quickbite_rider_alerted_statuses') || '{}');
      const now = Date.now();
      stored[`${cleanId}:${status}`] = now;
      stored[`#${cleanId}:${status}`] = now;
      // Prune entries older than 12 hours
      const pruned = {};
      Object.entries(stored).forEach(([k, ts]) => {
        if (now - Number(ts) < 12 * 60 * 60 * 1000) {
          pruned[k] = ts;
        }
      });
      localStorage.setItem('quickbite_rider_alerted_statuses', JSON.stringify(pruned));
      if (syncToNative && status === 'ready_for_pickup') {
        try {
          if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.acknowledgeOrderAlarm === 'function') {
            window.AndroidNative.acknowledgeOrderAlarm(`#${cleanId}`);
          }
        } catch {}
      }
    } catch {}
  }

  function clearRiderStatusAlerted(orderId, status) {
    try {
      const cleanId = String(orderId || '').trim().replace(/^#/, '');
      if (!cleanId) return;
      const stored = JSON.parse(localStorage.getItem('quickbite_rider_alerted_statuses') || '{}');
      const k1 = `${cleanId}:${status}`;
      const k2 = `#${cleanId}:${status}`;
      if (stored[k1] || stored[k2]) {
        delete stored[k1];
        delete stored[k2];
        localStorage.setItem('quickbite_rider_alerted_statuses', JSON.stringify(stored));
      }
    } catch {}
  }

  // Alarm state variables declared at top of initDeliveryApp to avoid TDZ in applyRiderDutyUI / lockRiderPortalState

  function syncNativeAcknowledgedRiderAlarms(extraIds = null) {
    const nativeIds = parseNativeRiderAcknowledgedIds(extraIds);
    if (nativeIds.length > 0) {
      const normSet = new Set();
      nativeIds.forEach(id => {
        const clean = String(id || '').trim().replace(/^(rider-ready-|rider-task-|rider-|admin-order-|order-)/, '').replace(/^#/, '');
        if (clean) {
          normSet.add(clean);
          markRiderStatusAlerted(clean, 'ready_for_pickup', false);
        }
      });
      for (let i = ringingParcelsQueue.length - 1; i >= 0; i--) {
        const qId = String(ringingParcelsQueue[i]?.id || '').trim().replace(/^#/, '');
        if (normSet.has(qId)) {
          ringingParcelsQueue.splice(i, 1);
        }
      }
    }
    if (isRiderAlarmRinging) {
      let nativeStopped = false;
      try {
        if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.isAlarmRinging === 'function') {
          nativeStopped = !window.AndroidNative.isAlarmRinging();
        }
      } catch {}
      if (ringingParcelsQueue.length === 0 || nativeStopped) {
        stopRiderAlarm();
      }
    }
    return nativeIds;
  }

  syncNativeAcknowledgedRiderAlarms();

  function startRiderAlarm(order) {
    if (!order || !order.id) return;
    if (!isStaffSessionActive('rider')) return;
    if (!isDutyOn) return;

    // Do not ring alarm if rider has already reached their active order concurrency limit
    if (getRiderCurrentActiveOrder(order.id)) return;

    // Suppress audio alerts for stale/historical orders (>2 hours old from ready/release/update or creation)
    const refTimestamp = Number(order.lastReleasedAt || order.readyAt || order.updatedAt || order.createdAt || 0);
    const orderAge = refTimestamp > 0 ? (Date.now() - refTimestamp) : 0;
    if (orderAge > 2 * 60 * 60 * 1000) return;

    // Never re-ring if parcel alarm was already acknowledged natively or in localStorage
    if (isRiderStatusAlerted(order.id, 'ready_for_pickup')) return;

    const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
    const cleanId = normalizeId(order.id);

    if (!ringingParcelsQueue.some(o => normalizeId(o.id) === cleanId)) {
      ringingParcelsQueue.push(order);
    }

    isRiderAlarmRinging = true;

    // Show Alarm Banner in delivery.html
    const banner = document.getElementById('rider-alarm-banner');
    if (banner) {
      const titleEl = document.getElementById('rider-alarm-title');
      const subEl = document.getElementById('rider-alarm-sub');
      const bagCode = order.pickupCode || (order.id ? String(order.id).replace(/\D/g, '').slice(-4) : '0000');
      const count = ringingParcelsQueue.length;
      if (titleEl) {
        titleEl.textContent = count > 1
          ? `🚨 ${count} PARCELS READY FOR PICKUP!`
          : `Parcel #${bagCode} Ready (#${cleanId})`;
      }
      if (subEl) {
        subEl.textContent = `Food is packed on Savera Paradise kitchen counter • Tap Pick Up to start delivery`;
      }
      banner.style.display = 'block';
    }

    document.body.classList.add('rider-alarm-ringing');
    flashTabTitle(`🚨 PARCEL READY ON COUNTER!`);

    // Trigger native Android background alarm loop if running inside Android APK
    const hasAndroidNative = typeof window !== 'undefined' && Boolean(window.AndroidNative);
    let nativeAlarmActive = false;
    if (hasAndroidNative && typeof window.AndroidNative.startAlarm === 'function') {
      try {
        window.AndroidNative.startAlarm();
        nativeAlarmActive = typeof window.AndroidNative.isAlarmRinging === 'function'
          ? Boolean(window.AndroidNative.isAlarmRinging())
          : true;
      } catch (e) {
        console.warn('[RiderAlarm] Native startAlarm bridge error:', e);
      }
    }
    if (!hasAndroidNative || !nativeAlarmActive) {
      playNotificationSound('kitchen_alarm');
    }

    // Loop classic chime repeatedly every 1.8s UNTIL rider clicks STOP button or accepts order
    if (riderAlarmInterval) clearInterval(riderAlarmInterval);
    if (!hasAndroidNative || !nativeAlarmActive) {
      riderAlarmInterval = setInterval(() => {
        if (isRiderAlarmRinging) {
          playNotificationSound('kitchen_alarm');
        } else {
          clearInterval(riderAlarmInterval);
          riderAlarmInterval = null;
        }
      }, 1800);
    }
  }

  function stopRiderAlarm(options = {}) {
    const acknowledge = options?.acknowledge !== false;
    if (acknowledge) {
      try {
        ringingParcelsQueue.forEach(o => {
          if (o && o.id) markRiderStatusAlerted(o.id, 'ready_for_pickup');
        });
      } catch {}
    }

    isRiderAlarmRinging = false;
    ringingParcelsQueue.length = 0;
    if (riderAlarmInterval) {
      clearInterval(riderAlarmInterval);
      riderAlarmInterval = null;
    }

    const banner = document.getElementById('rider-alarm-banner');
    if (banner) banner.style.display = 'none';
    document.body.classList.remove('rider-alarm-ringing');

    // Trigger native Android stop (with or without acknowledging ready IDs)
    if (typeof window !== 'undefined' && window.AndroidNative) {
      try {
        if (!acknowledge && typeof window.AndroidNative.silenceAlarmWithoutAck === 'function') {
          window.AndroidNative.silenceAlarmWithoutAck();
        } else if (acknowledge && typeof window.AndroidNative.stopAlarm === 'function') {
          window.AndroidNative.stopAlarm();
        }
      } catch (e) {
        console.warn('[RiderAlarm] Native stopAlarm bridge error:', e);
      }
    }
  }

  const processedNativeAcceptSeqs = new Set();
  const recentNativeAcceptAtByOrder = new Map();
  let initialSessionBootPromise = Promise.resolve();

  // Expose to window for Android WebView bridge and native background calls
  if (typeof window !== 'undefined') {
    window.__syncNativeAcknowledgedAlarms = function (nativeIds) {
      syncNativeAcknowledgedRiderAlarms(nativeIds);
    };
    window.__stopRiderAlarmFromNative = function () {
      const ackList = syncNativeAcknowledgedRiderAlarms(arguments[0]);
      stopRiderAlarm({ acknowledge: ackList.length > 0 });
    };
    window.__handleNativeAcceptOrder = async function (orderId, nativeGps = null, acceptSeq = null) {
      const cleanTargetId = String(orderId || '').trim().replace(/^#/, '');
      if (!cleanTargetId) return;

      if (acceptSeq !== null && acceptSeq !== undefined && processedNativeAcceptSeqs.has(acceptSeq)) {
        return;
      }
      const nowMs = Date.now();
      const prevTapMs = recentNativeAcceptAtByOrder.get(cleanTargetId) || 0;
      if (nowMs - prevTapMs < 4000) {
        if (acceptSeq !== null && acceptSeq !== undefined) processedNativeAcceptSeqs.add(acceptSeq);
        return;
      }
      if (acceptSeq !== null && acceptSeq !== undefined) {
        processedNativeAcceptSeqs.add(acceptSeq);
      }
      recentNativeAcceptAtByOrder.set(cleanTargetId, nowMs);

      markRiderStatusAlerted(cleanTargetId, 'ready_for_pickup', true);
      stopRiderAlarm({ acknowledge: true });

      if (
        nativeGps &&
        typeof nativeGps === 'object' &&
        Number.isFinite(Number(nativeGps.lat)) &&
        Number.isFinite(Number(nativeGps.lng)) &&
        Number(nativeGps.lat) >= -90 &&
        Number(nativeGps.lat) <= 90 &&
        Number(nativeGps.lng) >= -180 &&
        Number(nativeGps.lng) <= 180 &&
        !(Number(nativeGps.lat) === 0 && Number(nativeGps.lng) === 0)
      ) {
        const numLat = Number(nativeGps.lat);
        const numLng = Number(nativeGps.lng);
        const rawAcc = Number(nativeGps.accuracy);
        const accuracy = Number.isFinite(rawAcc) && rawAcc > 0 ? rawAcc : 25;
        if (!isRiderGpsSyncedAndFresh()) {
          riderLiveLocation.hasGps = false;
        }
        const accepted = acceptPositionFix({
          coords: {
            latitude: numLat,
            longitude: numLng,
            accuracy
          },
          timestamp: Number(nativeGps.timestamp) || Date.now()
        });
        if (!accepted && !riderLiveLocation.hasGps && accuracy <= 1000) {
          riderLiveLocation.lat = numLat;
          riderLiveLocation.lng = numLng;
          riderLiveLocation.accuracy = Math.round(accuracy);
          riderLiveLocation.hasGps = true;
          riderLiveLocation.lastUpdated = resolvePositionFixTimestamp({ timestamp: nativeGps.timestamp });
          persistRiderGpsState();
          updateGpsStatusBadge('active', `Live GPS (±${riderLiveLocation.accuracy}m)`);
          updatePickupGpsGateUI();
        }
      }

      try {
        await initialSessionBootPromise;
      } catch {}

      if (!isStaffSessionActive('rider')) {
        showToast('🔓 Unlock Rider Portal to accept this order.', 'info');
        return;
      }

      const findTargetOrder = () => {
        const ordersList = dataService.getOrders() || [];
        return (
          dataService.getOrderById(orderId) ||
          ordersList.find((o) => o && String(o.id || '').trim().replace(/^#/, '') === cleanTargetId) ||
          null
        );
      };

      if (!findTargetOrder()) {
        try {
          if (typeof dataService.syncFromServer === 'function') {
            await dataService.syncFromServer();
          } else if (typeof dataService.syncOrdersFromSupabase === 'function') {
            await dataService.syncOrdersFromSupabase(true);
          }
        } catch {}
      }

      const resolvedOrder = findTargetOrder();
      handleStartDelivery(resolvedOrder ? resolvedOrder.id : orderId);
    };
  }

  function formatRiderIncomingAlertCopy(order) {
    const rawDist = parseFloat(
      order?.delivery_distance_km ??
      order?.addressDetails?.distanceKm ??
      order?.address_details?.distanceKm ??
      order?.distance_km ??
      order?.distanceKm ??
      0
    );
    const distKm = Number.isFinite(rawDist) && rawDist > 0 ? Math.round(rawDist * 10) / 10 : null;
    let payoutAmt = null;
    const rawEstPayout = Number(order?.estimated_rider_payout);
    if (Number.isFinite(rawEstPayout) && rawEstPayout > 0) {
      payoutAmt = Math.round(rawEstPayout * 100) / 100;
    } else if (distKm) {
      try {
        const payoutCfg = typeof dataService.getPayoutConfig === 'function' ? dataService.getPayoutConfig() : null;
        const payoutRes = dataService.calculateOrderPayout(
          { ...(order || {}), addressDetails: { ...(order?.addressDetails || {}), distanceKm: distKm } },
          1,
          payoutCfg
        );
        if (payoutRes && Number.isFinite(Number(payoutRes.amount)) && Number(payoutRes.amount) > 0) {
          payoutAmt = Math.round(Number(payoutRes.amount) * 100) / 100;
        }
      } catch {}
    }
    const parts = ['🛵 New Delivery'];
    if (payoutAmt !== null) {
      parts.push(`Earn ₹${Number.isInteger(payoutAmt) ? payoutAmt : payoutAmt.toFixed(2)}`);
    }
    if (distKm !== null) {
      parts.push(`${distKm.toFixed(1)} km`);
    }
    const title = parts.length > 1 ? parts.join(' • ') : '🛵 New Delivery Ready for Pickup';
    const isCod = isCashOnDelivery(order);
    const cashAmt = extractCashAmount(order?.total);
    const payText = (order?.doorstepUpi || order?.doorstep_upi)
      ? 'Doorstep UPI'
      : (!isCod ? 'Paid Online' : (cashAmt > 0 ? `COD ₹${cashAmt}` : 'COD'));
    const body = `Pickup ready • ${payText} — Tap Accept to take this order`;
    return { title, body };
  }

  // knownDeliveryIds initialized at top of initDeliveryApp
  // Leave fresh unalerted ready_for_pickup parcels out of knownDeliveryIds so startup/reload scans still alert
  const initOrders = dataService.getOrders();
  const nowInitDelivery = Date.now();
  if (Array.isArray(initOrders)) {
    initOrders.forEach(o => { 
      if (o && o.id) {
        const assignedPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
        const refTs = Number(o.updatedAt || o.createdAt || 0);
        const isFreshUnalertedReady =
          o.status === 'ready_for_pickup' &&
          !assignedPin &&
          (!refTs || (nowInitDelivery - refTs) < 2 * 60 * 60 * 1000) &&
          !isRiderStatusAlerted(o.id, 'ready_for_pickup');
        if (!isFreshUnalertedReady || !isStaffSessionActive('rider')) {
          const clean = String(o.id).trim().replace(/^#/, '');
          knownDeliveryIds.add(o.id);
          knownDeliveryIds.add(clean);
          knownDeliveryIds.add(`#${clean}`);
        }
      }
    });
  }

  function handleRiderIncomingOrder(order) {
    if (!order || !order.id) return;
    if (!isStaffSessionActive('rider')) return;
    const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
    const cleanId = normalizeId(order.id);
    knownDeliveryIds.add(order.id);
    knownDeliveryIds.add(cleanId);
    knownDeliveryIds.add(`#${cleanId}`);

    // If assigned to another rider or hidden by Owner Testing Mode, do NOT alarm or alert this rider!
    const assignedPin = String(order.assignedRiderPin || order.assigned_rider_pin || '').trim();
    const currentRider = dataService.getActiveRider();
    const myPin = String(currentRider?.pin || '').trim();
    if (isOrderHiddenByTestingMode(order, currentRider)) {
      renderPortal();
      return;
    }
    if (assignedPin && myPin && assignedPin !== myPin) {
      renderPortal();
      return;
    }

    // If order is already active (on_the_way) or delivered, NEVER treat as incoming ready order!
    const allOrders = dataService.getOrders();
    const existing = allOrders.find(o => normalizeId(o.id) === cleanId);
    if (existing) {
      const existPin = String(existing.assignedRiderPin || existing.assigned_rider_pin || '').trim();
      if (existPin && myPin && existPin !== myPin) {
        renderPortal();
        return;
      }
      if (existing.status === 'on_the_way' || existing.status === 'delivered') {
        renderPortal();
        return;
      }
    }

    // Delivery partner / rider ONLY gets notified when the order is READY FOR DISPATCH!
    if (order.status !== 'ready_for_pickup') {
      renderPortal();
      return;
    }

    // Suppress audio alerts for stale/historical orders (>2 hours old)
    const refTimestamp = Number(order.updatedAt || order.createdAt || 0);
    const orderAge = refTimestamp > 0 ? (Date.now() - refTimestamp) : 0;
    if (orderAge > 2 * 60 * 60 * 1000) {
      renderPortal();
      return;
    }

    // Suppress notification sounds and alerts when rider is offline, on break, or at active order limit
    if (!isDutyOn || getRiderCurrentActiveOrder(order.id)) {
      renderPortal();
      return;
    }

    if (isRiderStatusAlerted(order.id, order.status)) {
      renderPortal();
      return;
    }
    const isAlreadyRinging = ringingParcelsQueue.some(o => normalizeId(o.id) === cleanId);
    if (isAlreadyRinging) {
      renderPortal();
      return;
    }

    startRiderAlarm(order);
    const alertCopy = formatRiderIncomingAlertCopy(order);
    showToast(`📦 ${alertCopy.title}`, 'success');

    sendSystemNotification({
      title: alertCopy.title,
      body: alertCopy.body,
      tag: `rider-ready-${cleanId}`,
      soundType: 'kitchen_alarm',
      data: { orderId: order.id, url: '/delivery.html' },
      onClick: () => {
        stopRiderAlarm();
        const curOrders = dataService.getOrders();
        const cur = curOrders.find(o => normalizeId(o.id) === cleanId);
        if (cur && cur.status === 'ready_for_pickup') {
          activeTab = 'ready';
          persistRiderTab('ready');
          updateActiveTabUI();
          renderPortal();
        }
      }
    });

    flashTabTitle(`📦 NEW PARCEL READY ON COUNTER!`);
    renderPortal();
  }

  const recentRiderStatusSyncs = new Map();

  function handleRiderOrderStatusSync(payload) {
    if (!payload) return;
    if (!isStaffSessionActive('rider')) return;
    const orderId = payload.orderId || payload.order?.id;
    const status = payload.status || payload.order?.status;
    if (!orderId || !status) return;

    const allOrders = dataService.getOrders();
    const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
    const cleanId = normalizeId(orderId);
    const order = payload.order || allOrders.find(o => normalizeId(o.id) === cleanId);

    const currentRider = dataService.getActiveRider();
    const myPin = String(currentRider?.pin || '').trim();
    const assignedPin = String(order?.assignedRiderPin || order?.assigned_rider_pin || payload.assignedRiderPin || '').trim();
    if (order && isOrderHiddenByTestingMode(order, currentRider)) {
      const qIdx = ringingParcelsQueue.findIndex(p => normalizeId(p.id) === cleanId);
      if (qIdx >= 0) {
        ringingParcelsQueue.splice(qIdx, 1);
        if (ringingParcelsQueue.length === 0) {
          stopRiderAlarm({ acknowledge: false });
        }
      }
      renderPortal();
      return;
    }
    const pickupStage = String(order?.riderPickupStage || order?.addressDetails?.riderPickupStage || payload.riderPickupStage || '').trim();

    if (payload.action === 'rider_released' || payload.action === 'rider_dropped') {
      clearRiderStatusAlerted(cleanId, 'ready_for_pickup');
      try {
        if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.clearOrderAlarmAck === 'function') {
          window.AndroidNative.clearOrderAlarmAck(`#${cleanId}`);
        }
      } catch {}
    }

    const isPaidSyncFlag = Boolean(order?.isPaidOnline || order?.is_paid_online || String(order?.paymentStatus || order?.payment_status || '').toLowerCase() === 'paid');
    const syncKey = `${cleanId}:${status}:${assignedPin}:${pickupStage}`;
    const paymentSyncKey = `${syncKey}:${isPaidSyncFlag ? 1 : 0}:${payload.action || ''}`;
    const now = Date.now();
    if (now - (recentRiderStatusSyncs.get(paymentSyncKey) || 0) < 3000) return;
    recentRiderStatusSyncs.set(paymentSyncKey, now);

    // If order leaves ready_for_pickup or is claimed by another rider, remove from ringingParcelsQueue
    if (status !== 'ready_for_pickup' || (assignedPin && myPin && assignedPin !== myPin)) {
      const qIdx = ringingParcelsQueue.findIndex(p => normalizeId(p.id) === cleanId);
      if (qIdx >= 0) {
        ringingParcelsQueue.splice(qIdx, 1);
        if (ringingParcelsQueue.length === 0) {
          stopRiderAlarm({ acknowledge: false });
        }
      }
      if (
        (assignedPin && myPin && assignedPin !== myPin) ||
        status === 'accepted' ||
        status === 'cooking' ||
        (status === 'on_the_way' && (!assignedPin || !myPin || assignedPin !== myPin))
      ) {
        clearRiderStatusAlerted(cleanId, 'ready_for_pickup');
      }
      if (pendingClaimOrder && normalizeId(pendingClaimOrder.id) === cleanId && assignedPin && myPin && assignedPin !== myPin) {
        closeBagPreviewModal();
        showToast(`⚠️ Order ${order?.id || orderId} was just accepted by ${order?.assignedRiderName || 'another rider'}.`, 'warning');
      }
    }

    // If order has already been accepted/claimed (assignedRiderPin/on_the_way) or delivered, NEVER re-alert as ready!
    const currentOrder = allOrders.find(o => normalizeId(o.id) === cleanId);
    const currAssignedPin = String(currentOrder?.assignedRiderPin || currentOrder?.assigned_rider_pin || assignedPin || '').trim();
    if (
      (currentOrder && (currentOrder.status === 'on_the_way' || currentOrder.status === 'delivered')) ||
      (currAssignedPin && myPin && currAssignedPin !== myPin) ||
      (currAssignedPin && (!myPin || currAssignedPin === myPin) && dataService.isOrderGoingToRestaurant(currentOrder || order))
    ) {
      renderPortal();
      return;
    }

    // Delivery partner only gets notified when order is READY FOR DISPATCH ('ready_for_pickup')!
    if (status === 'ready_for_pickup') {
      if (!isDutyOn || getRiderCurrentActiveOrder(orderId)) {
        renderPortal();
        return;
      }
      if (isRiderStatusAlerted(orderId, status)) {
        renderPortal();
        return;
      }
      const isAlreadyRinging = ringingParcelsQueue.some(o => normalizeId(o.id) === cleanId);
      if (isAlreadyRinging) {
        renderPortal();
        return;
      }

      startRiderAlarm(order || { id: orderId, status });
      const alertCopy = formatRiderIncomingAlertCopy(order || { id: orderId, status });
      showToast(`📦 ${alertCopy.title}`, 'success');
      sendSystemNotification({
        title: alertCopy.title,
        body: alertCopy.body,
        tag: `rider-ready-${cleanId}`,
        soundType: 'kitchen_alarm',
        data: { orderId, url: '/delivery.html' },
        onClick: () => {
          stopRiderAlarm();
          const curOrders = dataService.getOrders();
          const cur = curOrders.find(o => normalizeId(o.id) === cleanId);
          if (cur && cur.status === 'ready_for_pickup') {
            activeTab = 'ready';
            persistRiderTab('ready');
            updateActiveTabUI();
            renderPortal();
          }
        }
      });
      flashTabTitle(`📦 NEW PARCEL READY ON COUNTER!`);
    } else {
      if (orderId) {
        knownDeliveryIds.add(orderId);
        knownDeliveryIds.add(cleanId);
      }
    }
    renderPortal();
  }

  function scanRiderNewOrders() {
    if (!isStaffSessionActive('rider')) return;
    const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
    const latestList = dataService.getOrders();
    const currentRider = dataService.getActiveRider();
    const myPin = String(currentRider?.pin || '').trim();

    // Prune any ringing parcels that were claimed by another rider, left ready_for_pickup, or were pruned from latestList
    if (ringingParcelsQueue.length > 0) {
      for (let i = ringingParcelsQueue.length - 1; i >= 0; i--) {
        const rId = normalizeId(ringingParcelsQueue[i]?.id);
        const liveOrd = latestList.find(o => o && normalizeId(o.id) === rId);
        const livePin = String(liveOrd?.assignedRiderPin || liveOrd?.assigned_rider_pin || '').trim();
        if (liveOrd && isOrderHiddenByTestingMode(liveOrd, currentRider)) {
          ringingParcelsQueue.splice(i, 1);
          clearRiderStatusAlerted(rId, 'ready_for_pickup');
          continue;
        }
        if (!liveOrd || liveOrd.status !== 'ready_for_pickup' || (livePin && (!myPin || livePin !== myPin))) {
          ringingParcelsQueue.splice(i, 1);
          if (!liveOrd || (livePin && (!myPin || livePin !== myPin)) || liveOrd.status !== 'ready_for_pickup') {
            clearRiderStatusAlerted(rId, 'ready_for_pickup');
          }
        }
      }
      if (ringingParcelsQueue.length === 0 && isRiderAlarmRinging) {
        stopRiderAlarm({ acknowledge: false });
      }
    }

    // Clear stale ready-alert locks on orders claimed by another rider, pruned after claim, or returned to prep
    // so dropped/re-pooled orders trigger a fresh ready alarm cleanly.
    if (Array.isArray(latestList)) {
      const activeUnclaimedReadySet = new Set();
      latestList.forEach(o => {
        if (!o || !o.id) return;
        const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
        const cleanOrdId = normalizeId(o.id);
        const claimedByOther = Boolean(oPin && (!myPin || oPin !== myPin));
        const hiddenByTestMode = isOrderHiddenByTestingMode(o, currentRider);
        if (o.status === 'ready_for_pickup' && !oPin && !hiddenByTestMode) {
          activeUnclaimedReadySet.add(cleanOrdId);
        }
        if (
          hiddenByTestMode ||
          (o.status === 'ready_for_pickup' && claimedByOther) ||
          (o.status === 'on_the_way' && claimedByOther) ||
          o.status === 'accepted' ||
          o.status === 'cooking'
        ) {
          clearRiderStatusAlerted(o.id, 'ready_for_pickup');
        }
      });

      // Also clear ready_for_pickup alert keys for orders pruned out by filterOrdersForRider after claim
      if (Number(dataService._lastOrdersSyncTime || 0) > 0) {
        try {
          const rawAlerted = localStorage.getItem('quickbite_rider_alerted_statuses');
          if (rawAlerted) {
            const parsedAlerted = JSON.parse(rawAlerted);
            let removedPruned = false;
            Object.keys(parsedAlerted).forEach(k => {
              if (!k.endsWith(':ready_for_pickup')) return;
              const ordId = normalizeId(k.slice(0, -':ready_for_pickup'.length));
              if (ordId && !activeUnclaimedReadySet.has(ordId)) {
                delete parsedAlerted[k];
                removedPruned = true;
              }
            });
            if (removedPruned) {
              localStorage.setItem('quickbite_rider_alerted_statuses', JSON.stringify(parsedAlerted));
            }
          }
        } catch {}
      }
    }

    if (pendingClaimOrder) {
      const pendingClean = normalizeId(pendingClaimOrder.id);
      const livePending = latestList.find(o => o && normalizeId(o.id) === pendingClean);
      const livePendingPin = String(livePending?.assignedRiderPin || livePending?.assigned_rider_pin || '').trim();
      if (!livePending || isOrderHiddenByTestingMode(livePending, currentRider) || (livePendingPin && myPin && livePendingPin !== myPin)) {
        closeBagPreviewModal();
      }
    }

    const newArrivals = latestList.filter(o => o && o.id && !knownDeliveryIds.has(o.id) && !knownDeliveryIds.has(normalizeId(o.id)));
    if (newArrivals.length > 0) {
      newArrivals.forEach(o => {
        knownDeliveryIds.add(o.id);
        knownDeliveryIds.add(normalizeId(o.id));
      });
      const nowScan = Date.now();
      const readyArrivals = newArrivals.filter(o => {
        if (isOrderHiddenByTestingMode(o, currentRider)) return false;
        const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
        const refTs = Number(o.updatedAt || o.createdAt || 0);
        return o.status === 'ready_for_pickup' && !oPin && (!refTs || (nowScan - refTs) < 2 * 60 * 60 * 1000);
      });
      if (readyArrivals.length > 0 && isDutyOn) {
        handleRiderIncomingOrder(readyArrivals[0]);
      } else {
        if (!isDutyOn && isRiderAlarmRinging) {
          stopRiderAlarm({ acknowledge: false });
        }
        renderPortal();
      }
    } else {
      if (!isDutyOn) {
        if (isRiderAlarmRinging) stopRiderAlarm({ acknowledge: false });
        return;
      }
      const nowScan = Date.now();
      const unalertedReady = latestList.find(o => {
        if (!o || o.status !== 'ready_for_pickup') return false;
        if (isOrderHiddenByTestingMode(o, currentRider)) return false;
        const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
        if (oPin) return false;
        const refTs = Number(o.updatedAt || o.createdAt || 0);
        return !isRiderStatusAlerted(o.id, 'ready_for_pickup') &&
          !ringingParcelsQueue.some(p => normalizeId(p.id) === normalizeId(o.id)) &&
          (!refTs || (nowScan - refTs) < 2 * 60 * 60 * 1000);
      });
      if (unalertedReady) {
        handleRiderIncomingOrder(unalertedReady);
      }
    }
    if (isDutyOn) {
      checkRiderNoRiderReRingWaves();
    }
  }

  const RIDER_NO_RIDER_WAVES_KEY = 'quickbite_rider_rering_waves';
  const RIDER_NO_RIDER_INTERVAL_MS = 5 * 60 * 1000;
  const RIDER_NO_RIDER_MAX_WAVES = 5;

  function parseTimestampFlexibleRider(val) {
    if (!val) return 0;
    const num = Number(val);
    if (Number.isFinite(num) && num > 1000000000) return num;
    const parsed = new Date(val).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function loadRiderNoRiderWavesMap() {
    try {
      const raw = JSON.parse(localStorage.getItem(RIDER_NO_RIDER_WAVES_KEY) || '{}');
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const now = Date.now();
      const cleaned = {};
      Object.keys(raw).forEach((k) => {
        if (now - Number(raw[k] || 0) < 24 * 60 * 60 * 1000) {
          cleaned[k] = Number(raw[k]);
        }
      });
      return cleaned;
    } catch {
      return {};
    }
  }

  function isRiderNoRiderWaveAlerted(cleanId, anchorMs, wave) {
    if (!cleanId || !anchorMs || wave <= 0) return false;
    try {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.isNoRiderWaveAlerted === 'function') {
        if (window.AndroidNative.isNoRiderWaveAlerted(cleanId, Number(anchorMs), Number(wave))) {
          return true;
        }
      }
    } catch {}
    const key = `${cleanId}:${anchorMs}:${wave}`;
    const map = loadRiderNoRiderWavesMap();
    return Boolean(map[key]);
  }

  function markRiderNoRiderWaveAlerted(cleanId, anchorMs, wave) {
    if (!cleanId || !anchorMs || wave <= 0) return;
    const key = `${cleanId}:${anchorMs}:${wave}`;
    try {
      const map = loadRiderNoRiderWavesMap();
      map[key] = Date.now();
      localStorage.setItem(RIDER_NO_RIDER_WAVES_KEY, JSON.stringify(map));
    } catch {}
    try {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.markNoRiderWaveAlerted === 'function') {
        window.AndroidNative.markNoRiderWaveAlerted(cleanId, Number(anchorMs), Number(wave));
      }
    } catch {}
  }

  function isRiderInDropCooldown(order, riderPin, nowMs) {
    if (!order || !riderPin) return false;
    const drops = Array.isArray(order.droppedRiderPins)
      ? order.droppedRiderPins
      : (Array.isArray(order.dropped_rider_pins)
        ? order.dropped_rider_pins
        : (Array.isArray(order.addressDetails?.droppedPins) ? order.addressDetails.droppedPins : []));
    return drops.some((d) => {
      const dPin = String(d?.pin || d || '').trim();
      const dTs = parseTimestampFlexibleRider(d?.droppedAt || d?.dropped_at);
      return dPin === riderPin && dTs > 0 && (nowMs - dTs) < 3 * 60 * 1000;
    });
  }

  function checkRiderNoRiderReRingWaves() {
    if (!isStaffSessionActive('rider') || !isDutyOn || isRiderBreakSilenceActive()) return;
    if (typeof dataService.isRiderBlockedByTestingMode === 'function' && dataService.isRiderBlockedByTestingMode()) return;
    syncNativeAcknowledgedRiderAlarms();
    const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
    const latestList = dataService.getOrders();
    const currentRider = dataService.getActiveRider();
    const myPin = String(currentRider?.pin || '').trim();
    const now = Date.now();
    let triggeredWaveAlert = false;
    for (const o of latestList) {
      if (!o || !o.id || o.status !== 'ready_for_pickup') continue;
      if (isOrderHiddenByTestingMode(o, currentRider)) continue;
      const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      if (oPin) continue;
      if (getRiderCurrentActiveOrder(o.id)) continue;
      if (isRiderInDropCooldown(o, myPin, now)) continue;
      const cleanId = normalizeId(o.id);
      const readyAtMs = parseTimestampFlexibleRider(o.readyAt || o.ready_at || o.addressDetails?.readyAt || o.address_details?.readyAt);
      const relAtMs = parseTimestampFlexibleRider(o.lastReleasedAt || o.last_released_at || o.addressDetails?.lastReleasedAt || o.address_details?.lastReleasedAt);
      const anchorMs = Math.max(readyAtMs, relAtMs);
      if (!anchorMs || now < anchorMs) continue;
      const elapsedMs = now - anchorMs;
      if (elapsedMs < RIDER_NO_RIDER_INTERVAL_MS || elapsedMs > 2 * 60 * 60 * 1000) continue;
      const wave = Math.min(RIDER_NO_RIDER_MAX_WAVES, Math.floor(elapsedMs / RIDER_NO_RIDER_INTERVAL_MS));
      if (wave < 1) continue;
      if (isRiderNoRiderWaveAlerted(cleanId, anchorMs, wave)) continue;
      markRiderNoRiderWaveAlerted(cleanId, anchorMs, wave);
      if (ringingParcelsQueue.some(p => normalizeId(p.id) === cleanId)) continue;
      clearRiderStatusAlerted(o.id, 'ready_for_pickup');
      try { window.AndroidNative?.clearOrderAlarmAck?.(`#${cleanId}`); } catch {}
      if (!triggeredWaveAlert) {
        startRiderAlarm(o);
      } else {
        ringingParcelsQueue.push(o);
        const titleEl = document.getElementById('rider-alarm-title');
        if (titleEl && ringingParcelsQueue.length > 1) {
          titleEl.textContent = `🚨 ${ringingParcelsQueue.length} PARCELS READY FOR PICKUP!`;
        }
      }
      const waitMins = Math.max(5, Math.floor(elapsedMs / 60000));
      const alertCopy = formatRiderIncomingAlertCopy(o);
      if (!triggeredWaveAlert) {
        showToast(`🔔 Reminder (${wave}/${RIDER_NO_RIDER_MAX_WAVES}): Parcel waiting ${waitMins}m — tap Accept!`, 'warning');
        flashTabTitle(`🔔 PARCEL WAITING (${wave}/${RIDER_NO_RIDER_MAX_WAVES})!`);
      }
      sendSystemNotification({
        title: `🔔 Reminder (${wave}/${RIDER_NO_RIDER_MAX_WAVES}) • ${alertCopy.title}`,
        body: `Waiting ${waitMins}m • ${alertCopy.body}`,
        tag: `rider-ready-${cleanId}`,
        soundType: 'kitchen_alarm',
        data: { orderId: o.id, url: '/delivery.html' },
        onClick: () => {
          stopRiderAlarm();
          const cur = dataService.getOrders().find(x => normalizeId(x.id) === cleanId);
          if (cur && cur.status === 'ready_for_pickup') {
            activeTab = 'ready';
            persistRiderTab('ready');
            updateActiveTabUI();
            renderPortal();
          }
        }
      });
      triggeredWaveAlert = true;
    }
  }

  // 1. Storage event from Admin or Storefront tabs
  window.addEventListener('storage', (e) => {
    if (e.key === 'quickbite_latest_incoming_order' && e.newValue) {
      try {
        const orderData = JSON.parse(e.newValue);
        handleRiderIncomingOrder(orderData);
      } catch {}
    }
    if (e.key === 'quickbite_order_status_sync' && e.newValue) {
      try {
        const payload = JSON.parse(e.newValue);
        handleRiderOrderStatusSync(payload);
      } catch {}
    }
    if (e.key === 'quickbite_orders' || e.key === 'quickbite_orders_sync_ping') {
      scanRiderNewOrders();
      renderPortal();
    }
    if (e.key === 'quickbite_payout_config' || e.key === 'quickbite_owner_km_rate' || e.key === 'quickbite_riders') {
      renderPortal();
    }
  });

// Cross-tab broadcasts handled via DataService subscribeToChanges and storage events

  // 3. DataService In-Memory Subscription
  dataService.subscribeToChanges((entity, detail) => {
    if (entity === 'orders') {
      if (detail?.action === 'claim_rejected') {
        showToast(`⚠️ ${detail.message || 'Order could not be claimed. Refreshing queue...'}`, 'warning');
        if (detail?.stillAssignedToRider) {
          activeTab = 'active';
          persistRiderTab('active');
        } else {
          activeTab = 'ready';
          persistRiderTab('ready');
        }
        updateActiveTabUI();
        renderPortal();
      } else if (detail?.action === 'new_order' && detail.order) {
        handleRiderIncomingOrder(detail.order);
      } else if (detail?.action === 'status_updated') {
        handleRiderOrderStatusSync(detail);
      } else {
        scanRiderNewOrders();
        renderPortal();
      }
    } else if (entity === 'payout_config_updated' || entity === 'km_rate_updated' || entity === 'payout_paid' || entity === 'cash_settled') {
      renderPortal();
    }
  });

  // ========================================================
  // 4-DIGIT KITCHEN BAG CODE CLAIM CONTROLLER
  // ========================================================
  let isClaimingBag = false;
  async function startDeliveryByBagCode(rawCode) {
    if (isClaimingBag) return;
    stopRiderAlarm();

    const inputBagCode = document.getElementById('input-bag-code');
    const code = String(rawCode || (inputBagCode ? inputBagCode.value : '')).trim().replace(/\D/g, '');

    if (!code) {
      showToast('⚠️ Please enter the 4-digit code written on the food bag', 'warning');
      if (inputBagCode) inputBagCode.focus();
      return;
    }

    if (code.length < 4) {
      showToast('⚠️ Food bag codes have 4 digits (e.g. #4941). Please enter all 4 digits.', 'warning');
      if (inputBagCode) inputBagCode.focus();
      return;
    }

    const currentRider = dataService.getActiveRider() || { pin: '', name: 'Rider', vehicle: '🏍️ Bike' };

    // Prevent confusing rider login PIN with parcel order number
    const allRosterPins = (dataService.getRiders() || []).map(r => r && r.pin).filter(Boolean);
    const knownRiderPins = Array.from(new Set([...allRosterPins, currentRider.pin].filter(Boolean)));
    const existingOrderWithCode = dataService.findOrderByBagCode(code);
    if (!existingOrderWithCode && knownRiderPins.includes(code)) {
      showToast(`⚠️ PIN ${code} is a Rider Login PIN! Enter the 4-digit food bag number (e.g. #1001 or #4941) to claim a parcel.`, 'warning');
      if (inputBagCode) {
        inputBagCode.classList.add('shake');
        setTimeout(() => inputBagCode.classList.remove('shake'), 500);
        inputBagCode.select();
      }
      return;
    }

    isClaimingBag = true;
    try {
      // 1. Proactively ensure latest payout configuration & orders are synchronized from Supabase
      try {
        await Promise.allSettled([
          dataService.syncSettingsFromSupabase(true),
          dataService.syncOrdersFromSupabase(true)
        ]);
      } catch {}

      // 2. Check if order exists in freshly synchronized local orders first
      let order = dataService.findOrderByBagCode(code) || existingOrderWithCode;

      // Resilient check directly from localStorage in case of cross-tab sync latency
      if (!order) {
        try {
          const rawStored = localStorage.getItem('quickbite_orders');
          if (rawStored) {
            const parsed = JSON.parse(rawStored);
            if (Array.isArray(parsed)) {
              const clean = String(code).trim().replace(/\D/g, '');
              const matchedLocal = parsed.find(o => {
                if (!o || !o.id) return false;
                const digits = String(o.id).replace(/\D/g, '');
                const bag = o.pickupCode ? String(o.pickupCode).replace(/\D/g, '') : digits.slice(-4);
                return bag === clean || digits === clean || (clean.length >= 4 && digits.endsWith(clean));
              });
              if (matchedLocal && !isOrderHiddenByTestingMode(matchedLocal, currentRider)) {
                order = matchedLocal;
                dataService.saveOrders(parsed);
              }
            }
          }
        } catch {}
      }

      if (order && isOrderHiddenByTestingMode(order, currentRider)) {
        showToast('🧪 Testing mode is active — upcoming parcels are restricted to the selected test rider.', 'warning');
        return;
      }

      const orderRiderPin = String(order?.assignedRiderPin || order?.assigned_rider_pin || '').trim();
      const myRiderPin = String(currentRider.pin || '').trim();

      // 2. If order already claimed by this rider or unassigned on the way, ensure server-backed claim and navigate to active tab
      if (order && order.status === 'on_the_way' && (!orderRiderPin || orderRiderPin === myRiderPin)) {
        if (!orderRiderPin) {
          // Authoritative server claim to prevent 403 Forbidden on update_status
          const claimRes = dataService.claimOrderByBagCode(code, currentRider.pin, order.id, {
            riderLat: riderLiveLocation.lat,
            riderLng: riderLiveLocation.lng
          });
          if (claimRes && claimRes.serverPromise) {
            claimRes.serverPromise.catch(err => {
              console.warn('[Rider] Claim unassigned on_the_way error:', err);
            });
          }
        }
        activeTab = 'active';
        persistRiderTab('active');
        updateActiveTabUI();
        renderPortal();
        if (inputBagCode) inputBagCode.value = '';
        showToast(`🛵 Parcel #${code} is on your active delivery run!`, 'info');
        return;
      }

      // 3. Fallback sync from Supabase before rejecting unknown bag code
      if (!order) {
        try {
          await Promise.allSettled([
          dataService.syncOrdersFromSupabase(true),
          dataService.syncSettingsFromSupabase(true)
        ]);
          order = dataService.findOrderByBagCode(code);
          if (order && isOrderHiddenByTestingMode(order, currentRider)) {
            showToast('🧪 Testing mode is active — upcoming parcels are restricted to the selected test rider.', 'warning');
            return;
          }
        } catch {}
      }

      // 4. Reject unknown or terminal bag codes instead of fabricating a demo order in production
      if (!order) {
        showToast(`❌ No active order found with 4-digit bag code #${code}. Please check the receipt code.`, 'error');
        if (inputBagCode) {
          inputBagCode.classList.add('shake');
          setTimeout(() => inputBagCode.classList.remove('shake'), 500);
          inputBagCode.select();
        }
        return;
      }
      const checkedOrderRiderPin = String(order.assignedRiderPin || order.assigned_rider_pin || '').trim();
      if (checkedOrderRiderPin && checkedOrderRiderPin !== myRiderPin) {
        showToast(`⚠️ Order ${order.id} is already accepted by ${order.assignedRiderName || 'another rider'}.`, 'warning');
        renderPortal();
        return;
      }
      if (order.status === 'delivered' || order.status === 'cancelled' || order.status === 'undelivered') {
        showToast(`⚠️ Order ${order.id} is already marked as ${order.status}.`, 'warning');
        return;
      }
      if (order.status !== 'ready_for_pickup') {
        const statusMap = {
          placed: 'is newly placed and awaiting kitchen acceptance',
          pending: 'is newly placed and awaiting kitchen acceptance',
          accepted: 'is accepted by kitchen and in queue',
          cooking: 'is currently cooking in the kitchen'
        };
        const statusDesc = statusMap[order.status] || `is currently in status "${order.status}"`;
        showToast(`⏳ Order ${order.id} ${statusDesc}. Please wait until the kitchen marks it "Ready for Pickup".`, 'warning');
        return;
      }

      // Stage 2: If order is already accepted by this rider (Going to Restaurant), bag scan confirms parcel pickup!
      if (order && dataService.isOrderGoingToRestaurant(order) && (!checkedOrderRiderPin || checkedOrderRiderPin === myRiderPin)) {
        if (inputBagCode) inputBagCode.value = '';
        activeTab = 'active';
        persistRiderTab('active');
        updateActiveTabUI();
        handleConfirmParcelPickup(order.id);
        return;
      }

      // 4. Open Route & Distance Preview Modal - Rider reviews route details and presses "Accept"
      openBagPreviewModal(order, code);
    } finally {
      setTimeout(() => { isClaimingBag = false; }, 300);
    }
  }

  // ========================================================
  // 4-DIGIT BAG CODE VERIFICATION & ROUTE PREVIEW MODAL
  // ========================================================
  function openBagPreviewModal(order, code) {
    if (!order) return;
    pendingClaimOrder = order;
    pendingClaimCode = code;

    const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner', vehicle: '🏍️ Bike' };
    const myRiderPin = String(currentRider.pin || '').trim();
    const payoutCfg = dataService.getPayoutConfig();
    const allOrders = dataService.getOrders();
    const shiftStart = typeof getShiftStartTimeMs === 'function' ? getShiftStartTimeMs() : Date.now();
    const deliveredCount = allOrders.filter(o => {
      if (!o) return false;
      const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      if (o.status !== 'delivered' || oPin !== myRiderPin) return false;
      const ts = Number(o.deliveredAt || o.undeliveredAt || o.updatedAt || o.claimedAt || o.createdAt || 0);
      return !ts || ts >= shiftStart;
    }).length;

    const dropCoords = getOrderDropCoordinates(order);
    const savedDist = parseFloat(order?.distanceKm || order?.distance_km || order?.addressDetails?.distanceKm || 0);
    const rawDistanceKm = (typeof dataService.calculateRoadDistanceSync === 'function'
      ? dataService.calculateRoadDistanceSync(dropCoords.lat, dropCoords.lng)
      : 0) || calculateDistanceKm(
      RESTAURANT_COORDINATES.lat,
      RESTAURANT_COORDINATES.lng,
      dropCoords.lat,
      dropCoords.lng
    );
    const distanceKm = (savedDist > 0 && !isNaN(savedDist))
      ? savedDist
      : ((!rawDistanceKm || isNaN(rawDistanceKm) || rawDistanceKm <= 0) ? 1.8 : Math.round(rawDistanceKm * 100) / 100);

    // Ensure order.addressDetails has the authoritative distance before payout calculation
    if (!order.addressDetails) order.addressDetails = {};
    if (!order.addressDetails.distanceKm || isNaN(order.addressDetails.distanceKm)) {
      order.addressDetails.distanceKm = distanceKm;
    }

    const payout = dataService.calculateOrderPayout(order, deliveredCount + 1, payoutCfg);
    const estimatedMins = Math.max(5, Math.round(distanceKm * 3.5));

    const rawAddrs = dataService.getAllAddressesRaw();
    const rawPhone = extractPhoneFromOrder(order, rawAddrs) || order.customerPhone || order.customer_phone || order.phone || '';
    const cleanPhoneDigits = rawPhone.replace(/\D/g, '');
    const validTenDigits = cleanPhoneDigits.length >= 10 ? cleanPhoneDigits.slice(-10) : '';
    const hasRealPhone = Boolean(validTenDigits);
    const displayPhone = hasRealPhone 
      ? `+91 ${validTenDigits.slice(0, 5)} ${validTenDigits.slice(5)}`
      : 'Phone not provided';

    const rawDropAddress = order.deliveryAddress || `${order.addressDetails?.flatNo || 'House'}, ${order.addressDetails?.area || 'Ramanagara'}`;
    const safeDropAddress = cleanDeliveryAddress(rawDropAddress);

    // Extract area / landmark route description
    const rawAreaName = order.addressDetails?.area || 
      (order.addressDetails?.landmark ? `${order.addressDetails.landmark}, ` : '') + (order.addressDetails?.city || '') ||
      safeDropAddress.split(',').slice(-3, -1).join(',').trim() || 
      safeDropAddress.split(',')[0] || 'Ramanagara';
    const areaName = rawAreaName.replace(/,\s*$/, '').trim() || 'Ramanagara';

    let itemsSummary = 'Food Items';
    if (Array.isArray(order.items) && order.items.length > 0) {
      itemsSummary = order.items.map(it => {
        const snapCombo = normalizeComboItems(it.comboItems ?? it.combo_items);
        const catDish = snapCombo.length === 0 && it.id && typeof dataService.getDishById === 'function' ? dataService.getDishById(it.id) : null;
        const comboParts = snapCombo.length > 0 ? snapCombo : normalizeComboItems(catDish?.comboItems ?? catDish?.combo_items);
        const base = `${it.quantity || 1}x ${it.name || 'Item'}`;
        return comboParts.length > 0 ? `${base} [${comboParts.join(', ')}]` : base;
      }).join(', ');
    } else if (order.itemCount) {
      itemsSummary = `${order.itemCount} items`;
    }

    const isCod = isCashOnDelivery(order);
    const cashAmount = extractCashAmount(order.total);
    const paymentText = isCod ? `💵 COD: Collect ₹${cashAmount}` : `💳 Prepaid Online (₹0 to collect)`;

    if (previewBagCodePill) previewBagCodePill.textContent = `BAG CODE: #${code}`;
    if (previewOrderId) previewOrderId.textContent = `Order #${String(order.id || code).replace(/^#/, '')}`;
    if (previewDistVal) previewDistVal.textContent = `${distanceKm} km away`;
    if (previewEtaVal) previewEtaVal.textContent = `~${estimatedMins} mins ride`;

    if (
      (!savedDist || isNaN(savedDist) || savedDist <= 0) &&
      dropCoords.hasCustomerCoords &&
      typeof dataService.calculateRoadRoute === 'function'
    ) {
      const targetOrderId = String(order.id || code);
      dataService.calculateRoadRoute(dropCoords.lat, dropCoords.lng).then((route) => {
        if (!route || route.source !== 'osrm_live_road') return;
        const liveDistKm = Math.round((route.distanceMeters / 1000) * 10) / 10;
        const currentModalOrderText = previewOrderId ? previewOrderId.textContent : '';
        if (currentModalOrderText && !currentModalOrderText.includes(targetOrderId.replace(/^#/, ''))) return;
        if (previewDistVal) previewDistVal.textContent = `${liveDistKm} km away`;
        if (previewEtaVal) previewEtaVal.textContent = `~${Math.max(3, route.durationMins || Math.round(liveDistKm * 3.5))} mins ride`;
      }).catch(() => {});
    }
    if (previewDistRouteDesc) {
      previewDistRouteDesc.textContent = `Direct distance to customer destination`;
    }
    if (previewRouteArea) {
      previewRouteArea.textContent = areaName;
    }
    if (previewCustomerName) previewCustomerName.textContent = order.customerName || 'Online Guest';
    if (previewCustomerPhone) previewCustomerPhone.textContent = displayPhone;
    if (previewDropAddress) previewDropAddress.textContent = safeDropAddress;
    if (previewItemsSummary) previewItemsSummary.textContent = itemsSummary;
    if (previewPaymentPill) previewPaymentPill.textContent = paymentText;
    if (previewPayoutPill) previewPayoutPill.textContent = `+₹${payout.amount.toFixed(2)}`;
    if (previewPayoutFormula) previewPayoutFormula.textContent = payout.formula || 'Base pay + distance';
    if (btnConfirmBagClaim) {
      const previewTargets = getOrderPickupTargets(order);
      const previewTarget = getOrderPickupTarget(order, riderLiveLocation);
      const destLabel = previewTargets.length > 1
        ? `${previewTargets.length} Pickup Stops`
        : (previewTarget.isOutsideCorner ? escapeHtml(previewTarget.name) : 'Restaurant');
      btnConfirmBagClaim.innerHTML = `<i class="fa-solid fa-motorcycle"></i> <span>Accept & Go to ${destLabel}</span>`;
    }

    if (modalBagPreviewBackdrop) {
      modalBagPreviewBackdrop.classList.add('open');
    }
    backNav.pushStep('modal-bag-preview', () => closeBagPreviewModal());
  }

  function closeBagPreviewModal() {
    if (modalBagPreviewBackdrop) {
      modalBagPreviewBackdrop.classList.remove('open');
    }
    pendingClaimOrder = null;
    pendingClaimCode = null;
    backNav.removeStep('modal-bag-preview');
  }

  if (btnCloseBagPreview) {
    btnCloseBagPreview.addEventListener('click', closeBagPreviewModal);
  }
  if (btnCancelBagClaim) {
    btnCancelBagClaim.addEventListener('click', () => {
      closeBagPreviewModal();
      const inputBagCode = document.getElementById('input-bag-code');
      if (inputBagCode) inputBagCode.select();
      showToast('Parcel not claimed. Food bag remains at kitchen counter.', 'info');
    });
  }
  if (modalBagPreviewBackdrop) {
    modalBagPreviewBackdrop.addEventListener('click', (e) => {
      if (e.target === modalBagPreviewBackdrop) closeBagPreviewModal();
    });
  }

  if (btnConfirmBagClaim) {
    btnConfirmBagClaim.addEventListener('click', async () => {
      if (btnConfirmBagClaim.disabled) return;
      if (!pendingClaimOrder || !pendingClaimCode) {
        closeBagPreviewModal();
        return;
      }
      const code = pendingClaimCode;
      const order = dataService.getOrderById(pendingClaimOrder.id) || pendingClaimOrder;
      try {
        await executeOneTapOrderAccept(order, code, btnConfirmBagClaim);
      } finally {
        closeBagPreviewModal();
      }
    });
  }

  // ========================================================
  // CACHED CUSTOMER-TRACKER-STYLE RIDER ROUTE PREVIEW MODAL
  // ========================================================
  function generateRiderRoadAlignedPath(startLat, startLng, endLat, endLng) {
    const dLat = endLat - startLat;
    const dLng = endLng - startLng;
    const midLat = startLat + dLat * 0.45;
    const midLng = startLng + dLng * 0.55;
    return [
      [startLat, startLng],
      [midLat, startLng],
      [midLat, midLng],
      [endLat, midLng],
      [endLat, endLng]
    ];
  }

  function lon2RiderTile(lon, zoom) {
    return Math.floor(((lon + 180) / 360) * Math.pow(2, zoom));
  }

  function lat2RiderTile(lat, zoom) {
    const rad = (lat * Math.PI) / 180;
    return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, zoom));
  }

  async function precacheRiderMapPoints(points = []) {
    if (typeof window === 'undefined' || !('caches' in window) || typeof fetch !== 'function') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const validPoints = [];
    (Array.isArray(points) ? points : []).forEach((pt) => {
      const lat = Number(pt?.lat);
      const lng = Number(pt?.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return;
      const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
      if (!riderPrecachedPointKeys.has(key)) {
        riderPrecachedPointKeys.add(key);
        if (riderPrecachedPointKeys.size > 80) {
          const oldestKey = riderPrecachedPointKeys.values().next().value;
          if (oldestKey) riderPrecachedPointKeys.delete(oldestKey);
        }
        validPoints.push({ lat, lng });
      }
    });
    if (validPoints.length === 0) return;

    try {
      const cache = await caches.open('savera-map-tiles-v1');
      const zoomLevels = [14, 15, 16];
      const subdomains = ['mt0', 'mt1', 'mt2', 'mt3'];
      const urlsToPrecache = new Set();

      validPoints.forEach((pt) => {
        zoomLevels.forEach((z) => {
          const centerX = lon2RiderTile(pt.lng, z);
          const centerY = lat2RiderTile(pt.lat, z);
          for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
              const x = centerX + dx;
              const y = centerY + dy;
              if (x < 0 || y < 0) continue;
              const s = subdomains[(x + y) % subdomains.length];
              urlsToPrecache.add(`https://${s}.google.com/vt/lyrs=m&x=${x}&y=${y}&z=${z}&hl=en&gl=IN`);
            }
          }
        });
      });

      const urls = Array.from(urlsToPrecache).slice(0, 36);
      for (const url of urls) {
        const existing = await cache.match(url);
        if (!existing) {
          fetch(url)
            .then((res) => {
              if (res && (res.ok || res.type === 'opaque')) {
                cache.put(url, res).catch(() => {});
              }
            })
            .catch(() => {});
        }
      }
    } catch {}
  }

  function precacheRiderPendingMapTiles(ordersList = []) {
    if (!isDutyOn || isRiderBreakSilenceActive()) return;
    const pts = [{ lat: RESTAURANT_COORDINATES.lat, lng: RESTAURANT_COORDINATES.lng }];
    (Array.isArray(ordersList) ? ordersList.slice(0, 4) : []).forEach((order) => {
      if (typeof getOrderPickupTargets === 'function') {
        getOrderPickupTargets(order).forEach((stop) => {
          if (stop && Number.isFinite(Number(stop.lat)) && Number.isFinite(Number(stop.lng))) {
            pts.push({ lat: stop.lat, lng: stop.lng });
          }
        });
      }
      const dropCoords = getOrderDropCoordinates(order);
      if (dropCoords.hasCustomerCoords) {
        pts.push({ lat: dropCoords.lat, lng: dropCoords.lng });
      }
    });
    precacheRiderMapPoints(pts);
  }

  function loadRiderRouteCacheStore() {
    try {
      const raw = JSON.parse(localStorage.getItem(RIDER_ROUTE_CACHE_KEY) || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch {
      return {};
    }
  }

  function getCachedRiderRoadRoute(key) {
    const now = Date.now();
    const mem = riderRouteGeometryCache.get(key);
    if (mem && (now - Number(mem.cachedAt || 0) < RIDER_ROUTE_CACHE_TTL_MS)) {
      return mem;
    }
    try {
      const store = loadRiderRouteCacheStore();
      const entry = store[key];
      if (entry && Array.isArray(entry.coords) && entry.coords.length > 0 && (now - Number(entry.cachedAt || 0) < RIDER_ROUTE_CACHE_TTL_MS)) {
        riderRouteGeometryCache.set(key, entry);
        return entry;
      }
    } catch {}
    return null;
  }

  function saveCachedRiderRoadRoute(key, routeObj) {
    if (!key || !routeObj || !Array.isArray(routeObj.coords) || routeObj.coords.length === 0) return;
    const entry = {
      coords: routeObj.coords,
      distanceMeters: Number(routeObj.distanceMeters || 0),
      durationSeconds: Number(routeObj.durationSeconds || 0),
      cachedAt: Date.now()
    };
    riderRouteGeometryCache.set(key, entry);
    try {
      const store = loadRiderRouteCacheStore();
      store[key] = entry;
      const entries = Object.entries(store)
        .filter(([, v]) => v && Array.isArray(v.coords) && (Date.now() - Number(v.cachedAt || 0) < RIDER_ROUTE_CACHE_TTL_MS))
        .sort((a, b) => Number(a[1].cachedAt || 0) - Number(b[1].cachedAt || 0));
      const trimmed = entries.slice(-RIDER_ROUTE_CACHE_MAX_ENTRIES);
      localStorage.setItem(RIDER_ROUTE_CACHE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
    } catch {}
  }

  async function fetchCachedRiderRoadRoute(startLat, startLng, endLat, endLng) {
    const sLat = Number(startLat);
    const sLng = Number(startLng);
    const eLat = Number(endLat);
    const eLng = Number(endLng);
    if (!Number.isFinite(sLat) || !Number.isFinite(sLng) || !Number.isFinite(eLat) || !Number.isFinite(eLng)) {
      return null;
    }
    const key = `${sLat.toFixed(4)},${sLng.toFixed(4)}->${eLat.toFixed(4)},${eLng.toFixed(4)}`;
    const cached = getCachedRiderRoadRoute(key);
    if (cached) {
      return cached;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return {
        coords: generateRiderRoadAlignedPath(sLat, sLng, eLat, eLng),
        distanceMeters: calculateDistanceKm(sLat, sLng, eLat, eLng) * 1000,
        durationSeconds: Math.ceil(calculateDistanceKm(sLat, sLng, eLat, eLng) * 180),
        isFallback: true
      };
    }

    const endpoints = [
      `https://router.project-osrm.org/route/v1/driving/${sLng},${sLat};${eLng},${eLat}?overview=full&geometries=geojson`,
      `https://routing.openstreetmap.de/routed-car/route/v1/driving/${sLng},${sLat};${eLng},${eLat}?overview=full&geometries=geojson`
    ];

    for (const url of endpoints) {
      try {
        const res = await fetch(url, {
          signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(3500) : undefined
        });
        if (res && res.ok) {
          const data = await res.json();
          if (data?.code === 'Ok' && Array.isArray(data.routes) && data.routes.length > 0) {
            const route = data.routes[0];
            const coords = route.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
            const result = {
              coords,
              distanceMeters: Number(route.distance || 0),
              durationSeconds: Number(route.duration || 0),
              isFallback: false
            };
            saveCachedRiderRoadRoute(key, result);
            return result;
          }
        }
      } catch {}
    }

    const fallbackKm = calculateDistanceKm(sLat, sLng, eLat, eLng);
    return {
      coords: generateRiderRoadAlignedPath(sLat, sLng, eLat, eLng),
      distanceMeters: fallbackKm * 1000,
      durationSeconds: Math.ceil(fallbackKm * 180),
      isFallback: true
    };
  }

  function applyRiderRouteMapLayer(mode) {
    routePreviewLayerMode = mode === 'satellite' ? 'satellite' : 'street';
    if (btnRiderLayerStreet) btnRiderLayerStreet.classList.toggle('active', routePreviewLayerMode === 'street');
    if (btnRiderLayerSat) btnRiderLayerSat.classList.toggle('active', routePreviewLayerMode === 'satellite');
    if (!routePreviewMap || !routePreviewStreetLayer || !routePreviewSatelliteLayer) return;
    if (routePreviewLayerMode === 'satellite') {
      if (routePreviewMap.hasLayer(routePreviewStreetLayer)) {
        routePreviewMap.removeLayer(routePreviewStreetLayer);
      }
      if (!routePreviewMap.hasLayer(routePreviewSatelliteLayer)) {
        routePreviewSatelliteLayer.addTo(routePreviewMap);
      }
    } else {
      if (routePreviewMap.hasLayer(routePreviewSatelliteLayer)) {
        routePreviewMap.removeLayer(routePreviewSatelliteLayer);
      }
      if (!routePreviewMap.hasLayer(routePreviewStreetLayer)) {
        routePreviewStreetLayer.addTo(routePreviewMap);
      }
    }
  }

  function ensureRiderRouteLeafletMap(centerLat, centerLng) {
    if (typeof L === 'undefined') return null;
    const mapEl = document.getElementById('rider-route-leaflet-map');
    if (!mapEl) return null;

    if (!routePreviewMap) {
      routePreviewMap = L.map('rider-route-leaflet-map', {
        zoomControl: false,
        attributionControl: false,
        dragging: true,
        touchZoom: true,
        scrollWheelZoom: true,
        doubleClickZoom: true,
        boxZoom: true
      }).setView([centerLat, centerLng], 15);

      const attachGoogleTileFallback = (layer, lyrsCode, useOlaFallback) => {
        layer.on('tileerror', (err) => {
          const tile = err?.tile;
          const coords = err?.coords;
          if (!tile || !coords) return;
          if (!tile.dataset.retried) {
            tile.dataset.retried = 'true';
            const sub = ['mt0', 'mt1', 'mt2', 'mt3'][(coords.x + coords.y) % 4];
            tile.src = `https://${sub}.google.com/vt/lyrs=${lyrsCode}&x=${coords.x}&y=${coords.y}&z=${coords.z}&hl=en&gl=IN`;
            return;
          }
          if (useOlaFallback && tile.dataset.olaFallback !== 'true') {
            tile.dataset.olaFallback = 'true';
            tile.src = `/api/ola-maps?action=tile&z=${coords.z}&x=${coords.x}&y=${coords.y}`;
          }
        });
      };

      // Exact Google Street layer from customer delivery address picker (with Ola Maps proxy fallback)
      routePreviewStreetLayer = L.tileLayer('https://{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}&hl=en&gl=IN', {
        subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
        maxZoom: 20,
        maxNativeZoom: 19,
        keepBuffer: 6,
        attribution: '&copy; Google Maps'
      });
      attachGoogleTileFallback(routePreviewStreetLayer, 'm', true);

      // Exact Google Satellite Hybrid layer from customer delivery address picker
      routePreviewSatelliteLayer = L.tileLayer('https://{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}&hl=en&gl=IN', {
        subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
        maxZoom: 20,
        maxNativeZoom: 19,
        keepBuffer: 4,
        attribution: '&copy; Google Maps'
      });
      attachGoogleTileFallback(routePreviewSatelliteLayer, 'y', false);

      routePreviewStreetLayer.addTo(routePreviewMap);
      routePreviewLayerGroup = L.layerGroup().addTo(routePreviewMap);
    }

    applyRiderRouteMapLayer(routePreviewLayerMode);
    return routePreviewMap;
  }

  function fitRiderRouteBoundsNow(animate = true) {
    if (!routePreviewMap || !Array.isArray(routePreviewFitPoints) || routePreviewFitPoints.length === 0) return;
    if (routePreviewFitPoints.length === 1) {
      routePreviewMap.setView(routePreviewFitPoints[0], 15, { animate });
      return;
    }
    const bounds = L.latLngBounds(routePreviewFitPoints);
    routePreviewMap.fitBounds(bounds, {
      paddingTopLeft: [24, 68],
      paddingBottomRight: [50, 26],
      maxZoom: 17,
      animate
    });
  }

  function updateRiderRouteModalLivePosition() {
    if (!activeRouteOrderId || !modalRiderRouteBackdrop || !modalRiderRouteBackdrop.classList.contains('open')) return;
    if (!routePreviewMap || !routePreviewLayerGroup) return;
    const hasRiderGps = isRiderGpsSyncedAndFresh() &&
      Number.isFinite(Number(riderLiveLocation?.lat)) &&
      Number.isFinite(Number(riderLiveLocation?.lng)) &&
      !(riderLiveLocation.lat === 0 && riderLiveLocation.lng === 0);
    if (!hasRiderGps) return;
    const lat = Number(riderLiveLocation.lat);
    const lng = Number(riderLiveLocation.lng);
    if (riderRouteLegendYou) riderRouteLegendYou.style.display = 'inline-flex';
    if (routePreviewRiderMarker) {
      routePreviewRiderMarker.setLatLng([lat, lng]);
    } else if (typeof L !== 'undefined') {
      const youIcon = L.divIcon({
        className: 'tracker-custom-marker-wrap',
        html: `<div class="tracker-pin-marker rider"><div class="rider-pulse-ring"></div><span>🛵</span><span class="marker-tooltip">You</span></div>`,
        iconSize: [40, 40],
        iconAnchor: [20, 20]
      });
      routePreviewRiderMarker = L.marker([lat, lng], { icon: youIcon, zIndexOffset: 1000 }).addTo(routePreviewLayerGroup);
    }
  }

  function syncRiderRouteModalState() {
    if (!activeRouteOrderId || !modalRiderRouteBackdrop || !modalRiderRouteBackdrop.classList.contains('open')) return;
    if (typeof isRiderBreakSilenceActive === 'function' && isRiderBreakSilenceActive()) {
      closeRiderRouteModal();
      return;
    }
    const norm = (val) => String(val || '').trim().replace(/^#/, '');
    const targetClean = norm(activeRouteOrderId);
    const allOrders = dataService.getOrders();
    const order = dataService.getOrderById(activeRouteOrderId) ||
      allOrders.find(o => o && norm(o.id) === targetClean);

    if (!order) {
      closeRiderRouteModal();
      return;
    }

    const currentRider = dataService.getActiveRider() || { pin: '0000' };
    const myPin = String(currentRider.pin || '').trim();
    const assignedPin = String(order.assignedRiderPin || order.assigned_rider_pin || '').trim();

    // Auto-close once this rider successfully accepts/claims the order
    if (assignedPin && myPin && assignedPin === myPin) {
      closeRiderRouteModal();
      return;
    }

    const status = String(order.status || 'accepted');
    const bagCode = order.pickupCode || String(order.id || '').replace(/\D/g, '').slice(-4) || '0000';
    const gpsReady = isRiderGpsSyncedAndFresh();
    const existingActiveOrder = getRiderCurrentActiveOrder(order.id);
    const maxRiderOrders = dataService.getRiderMaxActiveOrders(currentRider?.pin);

    if (riderRouteStatusPill && riderRouteStatusText) {
      riderRouteStatusPill.classList.remove('is-prep', 'is-done');
      if (status === 'ready_for_pickup' && !assignedPin) {
        riderRouteStatusText.textContent = 'Ready for Pickup';
      } else if (status === 'cooking') {
        riderRouteStatusPill.classList.add('is-prep');
        riderRouteStatusText.textContent = 'Preparing in Kitchen';
      } else if (status === 'accepted' || status === 'pending') {
        riderRouteStatusPill.classList.add('is-prep');
        riderRouteStatusText.textContent = 'Accepted in Kitchen';
      } else if (status === 'ready_for_pickup' && assignedPin) {
        riderRouteStatusPill.classList.add('is-done');
        riderRouteStatusText.textContent = `Claimed by ${order.assignedRiderName || 'Rider'}`;
      } else {
        riderRouteStatusPill.classList.add('is-done');
        riderRouteStatusText.textContent = order.statusLabel || status.replace(/_/g, ' ');
      }
    }

    const hasLiveRiderGps = gpsReady &&
      Number.isFinite(Number(riderLiveLocation?.lat)) &&
      Number.isFinite(Number(riderLiveLocation?.lng)) &&
      !(riderLiveLocation.lat === 0 && riderLiveLocation.lng === 0);
    if (hasLiveRiderGps && !routePreviewHadGpsOnOpen) {
      openRiderRouteModal(activeRouteOrderId, { skipHistoryPush: true });
      return;
    }

    if (!btnRiderRouteAction) return;
    if (isAcceptingOrder && btnRiderRouteAction.disabled && btnRiderRouteAction.textContent.includes('Accepting')) {
      return;
    }
    btnRiderRouteAction.className = 'btn-rider-route-action';

    if (assignedPin && myPin && assignedPin !== myPin) {
      btnRiderRouteAction.disabled = true;
      btnRiderRouteAction.classList.add('is-claimed');
      btnRiderRouteAction.innerHTML = `<i class="fa-solid fa-user-check"></i><span>Accepted by ${escapeHtml(order.assignedRiderName || 'Another Rider')}</span>`;
      return;
    }

    if (status === 'ready_for_pickup') {
      if (existingActiveOrder) {
        btnRiderRouteAction.disabled = true;
        btnRiderRouteAction.classList.add('is-locked');
        btnRiderRouteAction.innerHTML = `<i class="fa-solid fa-lock"></i><span>Limit ${maxRiderOrders} Order${maxRiderOrders > 1 ? 's' : ''} (Active: ${escapeHtml(existingActiveOrder.id)})</span>`;
        return;
      }
      btnRiderRouteAction.disabled = false;
      if (!gpsReady) {
        btnRiderRouteAction.classList.add('needs-gps-sync');
        btnRiderRouteAction.innerHTML = `<i class="fa-solid fa-location-crosshairs"></i><span>Sync GPS &amp; Take Order</span>`;
      } else {
        btnRiderRouteAction.innerHTML = `<i class="fa-solid fa-bolt"></i><span>Take Order (Bag #${escapeHtml(bagCode)})</span>`;
      }
      return;
    }

    if (status === 'cooking') {
      btnRiderRouteAction.disabled = true;
      btnRiderRouteAction.classList.add('is-preparing');
      btnRiderRouteAction.innerHTML = `<i class="fa-solid fa-fire-burner"></i><span>Preparing in Kitchen — Accept When Ready</span>`;
      return;
    }

    if (status === 'accepted' || status === 'pending') {
      btnRiderRouteAction.disabled = true;
      btnRiderRouteAction.classList.add('is-preparing');
      btnRiderRouteAction.innerHTML = `<i class="fa-solid fa-clock"></i><span>Accepted in Kitchen — Waiting to Prepare</span>`;
      return;
    }

    btnRiderRouteAction.disabled = true;
    btnRiderRouteAction.classList.add('is-claimed');
    btnRiderRouteAction.innerHTML = `<i class="fa-solid fa-circle-info"></i><span>Status: ${escapeHtml(order.statusLabel || status)}</span>`;
  }

  function closeRiderRouteModal() {
    routePreviewRenderSeq += 1;
    activeRouteOrderId = null;
    routePreviewHadGpsOnOpen = false;
    if (modalRiderRouteBackdrop) {
      modalRiderRouteBackdrop.classList.remove('open');
    }
    if (riderRouteMapLoading) {
      riderRouteMapLoading.style.display = 'none';
    }
    if (typeof backNav.removeStep === 'function') {
      backNav.removeStep('modal-rider-route');
    }
  }

  async function openRiderRouteModal(orderId, options = {}) {
    if (!orderId || !modalRiderRouteBackdrop) return;
    const cleanId = String(orderId).trim().replace(/^#/, '');
    const allOrders = dataService.getOrders();
    const order = dataService.getOrderById(orderId) ||
      allOrders.find(o => o && String(o.id || '').trim().replace(/^#/, '') === cleanId);

    if (!order) {
      showToast('❌ Order details not found.', 'error');
      return;
    }

    activeRouteOrderId = order.id;
    const seq = ++routePreviewRenderSeq;

    const currentRider = dataService.getActiveRider() || { pin: '0000', name: 'Delivery Partner' };
    const myRiderPin = String(currentRider.pin || '').trim();
    const payoutCfg = dataService.getPayoutConfig();
    const shiftStart = typeof getShiftStartTimeMs === 'function' ? getShiftStartTimeMs() : Date.now();
    const deliveredCount = allOrders.filter(o => {
      if (!o) return false;
      const oPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      if (o.status !== 'delivered' || oPin !== myRiderPin) return false;
      const ts = Number(o.deliveredAt || o.undeliveredAt || o.updatedAt || o.claimedAt || o.createdAt || 0);
      return !ts || ts >= shiftStart;
    }).length;

    const dropCoords = getOrderDropCoordinates(order);
    const savedDist = parseFloat(order?.distanceKm || order?.distance_km || order?.addressDetails?.distanceKm || 0);
    const computedDropDistKm = dropCoords.hasCustomerCoords
      ? ((typeof dataService.calculateRoadDistanceSync === 'function' ? dataService.calculateRoadDistanceSync(dropCoords.lat, dropCoords.lng) : 0) || calculateDistanceKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, dropCoords.lat, dropCoords.lng))
      : 1.8;
    const dropDistKm = (savedDist > 0 && !isNaN(savedDist)) ? savedDist : (computedDropDistKm || 1.8);
    const payoutOrder = {
      ...order,
      addressDetails: { ...(order.addressDetails || {}), distanceKm: dropDistKm }
    };
    const payout = dataService.calculateOrderPayout(payoutOrder, deliveredCount + 1, payoutCfg);

    const bagCode = order.pickupCode || (order.id ? String(order.id).replace(/\D/g, '').slice(-4) : '0000');
    const isCod = isCashOnDelivery(order);
    const cashAmount = extractCashAmount(order.total);
    const pickupTargets = getOrderPickupTargets(order);
    const pickupSummaryLabel = pickupTargets.map(t => t.isOutsideCorner ? t.name : 'Savera Main').join(' → ');
    const rawDropAddress = order.deliveryAddress || `${order.addressDetails?.flatNo || 'House'}, ${order.addressDetails?.area || 'Ramanagara'}`;
    const safeDropAddr = cleanDeliveryAddress(rawDropAddress);

    if (riderRouteOrderBadge) riderRouteOrderBadge.textContent = formatDisplayOrderId(order.id, bagCode);
    if (riderRouteModalTitle) riderRouteModalTitle.textContent = `Order Route (${order.customerName || 'Customer'})`;
    if (riderRoutePickupSub) {
      riderRoutePickupSub.textContent = `Pickup: ${pickupSummaryLabel} • ${isCod ? `Collect ₹${cashAmount}` : 'Paid Online'}`;
    }
    if (riderRouteAddressText) {
      riderRouteAddressText.textContent = dropCoords.hasCustomerCoords
        ? safeDropAddr
        : `${safeDropAddr} (Customer map pin unavailable — address only)`;
    }
    if (riderRoutePayoutChip) riderRoutePayoutChip.textContent = `+₹${payout.amount.toFixed(2)}`;

    const estMins = Math.max(4, Math.round(dropDistKm * 3.5));
    if (riderRouteDistanceBadge) {
      riderRouteDistanceBadge.innerHTML = `<i class="fa-solid fa-route"></i> <span>${dropCoords.hasCustomerCoords ? `${dropDistKm} km • ~${estMins} mins` : 'Pickup Hub Preview'}</span>`;
    }

    // Render cached Leaflet map & street route (works WITHOUT turning on Rider GPS)
    const primaryPickup = pickupTargets[0] || { lat: RESTAURANT_COORDINATES.lat, lng: RESTAURANT_COORDINATES.lng, name: 'Savera Kitchen', isOutsideCorner: false };
    const hasRiderGps = isRiderGpsSyncedAndFresh() &&
      Number.isFinite(Number(riderLiveLocation?.lat)) &&
      Number.isFinite(Number(riderLiveLocation?.lng)) &&
      !(riderLiveLocation.lat === 0 && riderLiveLocation.lng === 0);
    routePreviewHadGpsOnOpen = hasRiderGps;

    modalRiderRouteBackdrop.classList.add('open');
    syncRiderRouteModalState();
    if (!options?.skipHistoryPush && modalRiderRouteBackdrop.classList.contains('open')) {
      backNav.pushStep('modal-rider-route', () => closeRiderRouteModal());
    }
    if (!modalRiderRouteBackdrop.classList.contains('open')) return;

    if (riderRouteLegendYou) riderRouteLegendYou.style.display = hasRiderGps ? 'inline-flex' : 'none';
    if (riderRouteLegendPickup) riderRouteLegendPickup.style.display = 'inline-flex';
    if (riderRouteLegendDrop) riderRouteLegendDrop.style.display = dropCoords.hasCustomerCoords ? 'inline-flex' : 'none';

    const map = ensureRiderRouteLeafletMap(primaryPickup.lat, primaryPickup.lng);
    if (!map || !routePreviewLayerGroup) return;

    routePreviewLayerGroup.clearLayers();
    routePreviewRiderMarker = null;
    const fitPts = [];

    // 1. Add Pickup Stop Pin(s)
    pickupTargets.forEach((stop, stopIdx) => {
      const stopTitle = stop.isOutsideCorner ? stop.name : 'Savera Kitchen';
      const stopBadgeText = pickupTargets.length > 1 ? `Stop ${stopIdx + 1}: ${stopTitle}` : stopTitle;
      const stopIcon = L.divIcon({
        className: 'tracker-custom-marker-wrap',
        html: `<div class="tracker-pin-marker rest"><span>🏪</span><span class="marker-tooltip">${escapeHtml(stopBadgeText)}</span></div>`,
        iconSize: [36, 36],
        iconAnchor: [18, 18]
      });
      L.marker([stop.lat, stop.lng], { icon: stopIcon, zIndexOffset: 700 }).addTo(routePreviewLayerGroup);
      fitPts.push([stop.lat, stop.lng]);
    });

    // 2. Add Customer Delivery Pin (if present)
    if (dropCoords.hasCustomerCoords) {
      const homeIcon = L.divIcon({
        className: 'tracker-custom-marker-wrap',
        html: `<div class="tracker-pin-marker home"><span>📍</span><span class="marker-tooltip">Drop: ${escapeHtml(order.customerName || 'Customer')}</span></div>`,
        iconSize: [36, 36],
        iconAnchor: [18, 18]
      });
      L.marker([dropCoords.lat, dropCoords.lng], { icon: homeIcon, zIndexOffset: 800 }).addTo(routePreviewLayerGroup);
      fitPts.push([dropCoords.lat, dropCoords.lng]);
    }

    // 3. Add Rider GPS Pin ONLY when GPS is already synced (never force/prompt GPS to view route)
    const riderLat = Number(riderLiveLocation?.lat);
    const riderLng = Number(riderLiveLocation?.lng);
    if (hasRiderGps) {
      const youIcon = L.divIcon({
        className: 'tracker-custom-marker-wrap',
        html: `<div class="tracker-pin-marker rider"><div class="rider-pulse-ring"></div><span>🛵</span><span class="marker-tooltip">You</span></div>`,
        iconSize: [40, 40],
        iconAnchor: [20, 20]
      });
      routePreviewRiderMarker = L.marker([riderLat, riderLng], { icon: youIcon, zIndexOffset: 1000 }).addTo(routePreviewLayerGroup);
      fitPts.push([riderLat, riderLng]);
    }

    routePreviewFitPoints = fitPts;
    requestAnimationFrame(() => {
      if (routePreviewMap) {
        routePreviewMap.invalidateSize(false);
        fitRiderRouteBoundsNow(false);
      }
    });
    if (typeof setTimeout === 'function') {
      setTimeout(() => {
        if (seq === routePreviewRenderSeq && routePreviewMap && modalRiderRouteBackdrop?.classList.contains('open')) {
          routePreviewMap.invalidateSize(false);
          fitRiderRouteBoundsNow(false);
        }
      }, 310);
    }

    // Build ordered route legs: [You ->] Stop 1 [-> Stop N] -> Customer Drop
    const legs = [];
    const orderedStops = hasRiderGps
      ? (() => {
          const remaining = [...pickupTargets];
          const sorted = [];
          let cur = { lat: riderLat, lng: riderLng };
          while (remaining.length > 0) {
            remaining.sort((a, b) => calculateDistanceKm(cur.lat, cur.lng, a.lat, a.lng) - calculateDistanceKm(cur.lat, cur.lng, b.lat, b.lng));
            const nextStop = remaining.shift();
            sorted.push(nextStop);
            cur = nextStop;
          }
          return sorted;
        })()
      : pickupTargets;

    if (hasRiderGps && orderedStops.length > 0) {
      legs.push({
        kind: 'pickup_approach',
        from: [riderLat, riderLng],
        to: [orderedStops[0].lat, orderedStops[0].lng]
      });
    }
    for (let i = 0; i < orderedStops.length - 1; i++) {
      legs.push({
        kind: 'delivery_leg',
        from: [orderedStops[i].lat, orderedStops[i].lng],
        to: [orderedStops[i + 1].lat, orderedStops[i + 1].lng]
      });
    }
    if (dropCoords.hasCustomerCoords && orderedStops.length > 0) {
      const lastStop = orderedStops[orderedStops.length - 1];
      legs.push({
        kind: 'delivery_leg',
        from: [lastStop.lat, lastStop.lng],
        to: [dropCoords.lat, dropCoords.lng]
      });
    }

    // Warm tile cache for this route in background so repeat opens never reload tiles
    precacheRiderMapPoints([
      ...orderedStops,
      ...(dropCoords.hasCustomerCoords ? [{ lat: dropCoords.lat, lng: dropCoords.lng }] : [])
    ]);

    if (legs.length === 0) {
      if (riderRouteMapLoading) riderRouteMapLoading.style.display = 'none';
      return;
    }

    // Check if all leg routes are already cached to avoid showing loading pill unnecessarily
    const allLegsCached = legs.every((leg) => {
      const k = `${leg.from[0].toFixed(4)},${leg.from[1].toFixed(4)}->${leg.to[0].toFixed(4)},${leg.to[1].toFixed(4)}`;
      return Boolean(getCachedRiderRoadRoute(k));
    });
    if (riderRouteMapLoading) {
      riderRouteMapLoading.style.display = allLegsCached ? 'none' : 'inline-flex';
    }

    const legResults = await Promise.all(
      legs.map((leg) => fetchCachedRiderRoadRoute(leg.from[0], leg.from[1], leg.to[0], leg.to[1]))
    );

    if (seq !== routePreviewRenderSeq || !activeRouteOrderId || !modalRiderRouteBackdrop.classList.contains('open')) {
      return;
    }

    if (riderRouteMapLoading) riderRouteMapLoading.style.display = 'none';

    let deliveryMeters = 0;
    let deliverySecs = 0;
    let toPickupMeters = 0;
    const allRouteCoords = [];

    legs.forEach((leg, idx) => {
      const res = legResults[idx];
      if (!res || !Array.isArray(res.coords) || res.coords.length === 0) return;
      const isPickupLeg = leg.kind === 'pickup_approach';
      L.polyline(res.coords, isPickupLeg
        ? {
            color: '#0EA5E9',
            weight: 4,
            opacity: 0.9,
            dashArray: '7, 7',
            lineCap: 'round',
            lineJoin: 'round'
          }
        : {
            color: '#FF5A26',
            weight: 5,
            opacity: 0.95,
            lineCap: 'round',
            lineJoin: 'round',
            ...(res.isFallback ? { dashArray: '6, 8' } : {})
          }
      ).addTo(routePreviewLayerGroup);

      res.coords.forEach(c => allRouteCoords.push(c));
      if (isPickupLeg) {
        toPickupMeters += Number(res.distanceMeters || 0);
      } else {
        deliveryMeters += Number(res.distanceMeters || 0);
        deliverySecs += Number(res.durationSeconds || 0);
      }
    });

    if (allRouteCoords.length > 1) {
      routePreviewFitPoints = [...fitPts, ...allRouteCoords];
      routePreviewMap.invalidateSize(false);
      fitRiderRouteBoundsNow(true);
    }

    if (riderRouteDistanceBadge) {
      if (dropCoords.hasCustomerCoords && deliveryMeters > 0) {
        const dropRoadKm = Math.round((deliveryMeters / 1000) * 10) / 10;
        const dropMins = Math.max(3, Math.ceil(deliverySecs / 60));
        if (hasRiderGps && toPickupMeters > 0) {
          const toPickKm = Math.round((toPickupMeters / 1000) * 10) / 10;
          riderRouteDistanceBadge.innerHTML = `<i class="fa-solid fa-route"></i> <span>Pickup ${toPickKm} km + Drop ${dropRoadKm} km (~${dropMins}m)</span>`;
        } else {
          riderRouteDistanceBadge.innerHTML = `<i class="fa-solid fa-route"></i> <span>Drop ${dropRoadKm} km • ~${dropMins} mins</span>`;
        }
      } else if (hasRiderGps && toPickupMeters > 0) {
        const toPickKm = Math.round((toPickupMeters / 1000) * 10) / 10;
        riderRouteDistanceBadge.innerHTML = `<i class="fa-solid fa-store"></i> <span>${toPickKm} km to pickup</span>`;
      }
    }
  }

  if (btnCloseRiderRoute) {
    btnCloseRiderRoute.addEventListener('click', closeRiderRouteModal);
  }
  if (modalRiderRouteBackdrop) {
    modalRiderRouteBackdrop.addEventListener('click', (e) => {
      if (e.target === modalRiderRouteBackdrop) closeRiderRouteModal();
    });
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modalRiderRouteBackdrop && modalRiderRouteBackdrop.classList.contains('open')) {
        closeRiderRouteModal();
      }
    });
  }
  if (btnRiderLayerStreet) {
    btnRiderLayerStreet.addEventListener('click', (e) => {
      e.stopPropagation();
      applyRiderRouteMapLayer('street');
    });
  }
  if (btnRiderLayerSat) {
    btnRiderLayerSat.addEventListener('click', (e) => {
      e.stopPropagation();
      applyRiderRouteMapLayer('satellite');
    });
  }
  if (btnRiderMapZoomIn) {
    btnRiderMapZoomIn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (routePreviewMap) routePreviewMap.zoomIn();
    });
  }
  if (btnRiderMapZoomOut) {
    btnRiderMapZoomOut.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (routePreviewMap) routePreviewMap.zoomOut();
    });
  }
  if (btnRiderMapRecenter) {
    btnRiderMapRecenter.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (routePreviewMap) {
        routePreviewMap.invalidateSize(false);
        fitRiderRouteBoundsNow(true);
      }
    });
  }
  if (btnRiderRouteAction) {
    btnRiderRouteAction.addEventListener('click', () => {
      if (btnRiderRouteAction.disabled || !activeRouteOrderId) return;
      handleStartDelivery(activeRouteOrderId, btnRiderRouteAction);
    });
  }

  function renderParcelReadyChips(readyOrders = []) {
    const container = document.getElementById('parcel-ready-chips-container');
    if (!container) return;

    const currentRider = dataService.getActiveRider();
    const maxOrders = dataService.getRiderMaxActiveOrders(currentRider?.pin);
    const activeCount = getRiderActiveOrdersList().length;
    const existingActive = getRiderCurrentActiveOrder();
    if (existingActive) {
      container.innerHTML = `
        <span class="dispatch-status-chip locked" title="Active limit reached (${escapeHtml(existingActive.id)})">
          <i class="fa-solid fa-lock"></i> ${activeCount}/${maxOrders} Active
        </span>
      `;
      return;
    }

    const tmState = typeof dataService.getRiderTestingModeState === 'function'
      ? dataService.getRiderTestingModeState()
      : { enabled: false, isBlocked: false };
    const testModeChip = (tmState.enabled && !tmState.isBlocked)
      ? '<span class="dispatch-status-chip" style="background:rgba(245,158,11,0.14);color:#b45309;border:1px solid rgba(245,158,11,0.35);">🧪 Test Mode</span>'
      : '';
    if (readyOrders.length > 0) {
      const count = readyOrders.length;
      container.innerHTML = `
        <span class="dispatch-status-chip active">
          <i class="fa-solid fa-bell fa-shake"></i> ${count} Ready
        </span>${testModeChip}
      `;
    } else {
      container.innerHTML = `
        <span class="dispatch-status-chip clear">
          <i class="fa-solid fa-circle-check"></i> Clear
        </span>${testModeChip}
      `;
    }
  }

  function createDemoDeliveryOrder(customCode = '1001') {
    const rawCode = String(customCode || '1001').trim().replace(/\D/g, '');
    const codeStr = rawCode.length >= 4 ? rawCode.slice(-4) : (rawCode || '1001');
    const orderId = `#QB-${codeStr}`;

    const currentRider = dataService.getActiveRider() || { pin: '2233', name: 'Zaid Khan', vehicle: '🏍️ Bike' };

    const demoOrder = {
      id: orderId,
      pickupCode: codeStr,
      status: 'ready_for_pickup',
      items: [
        { name: 'Crispy Fried Chicken (2 Pcs)', price: 180, quantity: 1 },
        { name: 'Classic Chicken Burger', price: 120, quantity: 1 }
      ],
      subtotal: 300,
      deliveryFee: 40,
      discount: 0,
      total: 340,
      paymentMethod: 'COD',
      customerName: 'Local Customer',
      customerPhone: '+91 98765 43210',
      deliveryAddress: 'Aga Complex, Railway Station Road, Mandipet, Ramanagara',
      lat: 12.7245,
      lng: 77.2790,
      customerLat: 12.7245,
      customerLng: 77.2790,
      distanceKm: 1.31,
      createdAt: Date.now()
    };

    const existingOrders = dataService.getOrders();
    const filtered = existingOrders.filter(o => o.id !== orderId && o.id !== `#${codeStr}`);
    dataService.saveOrders([demoOrder, ...filtered]);

    // Open route preview modal so rider can review distance & route and press Accept
    openBagPreviewModal(demoOrder, codeStr);
  }

  function attachBagInputListeners() {
    const bagPickupForm = document.getElementById('bag-pickup-form');
    const inputBagCode = document.getElementById('input-bag-code');
    const btnClaimBag = document.getElementById('btn-claim-bag');
    const btnDemo = document.getElementById('btn-create-demo-order');

    if (bagPickupForm) {
      bagPickupForm.onsubmit = (e) => {
        e.preventDefault();
        const input = document.getElementById('input-bag-code');
        startDeliveryByBagCode(input ? input.value : '');
      };
    }

    if (inputBagCode) {
      inputBagCode.oninput = () => {
        const val = inputBagCode.value.replace(/\D/g, '');
        inputBagCode.value = val;
        if (val.length === 4) {
          startDeliveryByBagCode(val);
        }
      };
    }

    if (btnClaimBag) {
      btnClaimBag.onclick = (e) => {
        e.preventDefault();
        const input = document.getElementById('input-bag-code');
        startDeliveryByBagCode(input ? input.value : '');
      };
    }

    if (btnDemo) {
      btnDemo.onclick = (e) => {
        e.preventDefault();
        createDemoDeliveryOrder('1001');
      };
    }

    const btnStopRiderAlarm = document.getElementById('btn-stop-rider-alarm');
    if (btnStopRiderAlarm) {
      btnStopRiderAlarm.onclick = (e) => {
        e.preventDefault();
        stopRiderAlarm();
        showToast('🔕 Parcel alarm silenced.', 'info');
      };
    }
  }

  // ========================================================
  // RIDER 3D CHARACTER AVATAR PICKER (Default: Cowboy Hat)
  // ========================================================
  const RIDER_PROFILE_AVATARS = {
    female: [
      {
        id: 'female_headphones',
        name: 'Music Lover',
        key: 'profile/female/3D_Female_Avatar_Icon_with_Headphones___Minimalist_Round_Profile_Picture-removebg-preview.png'
      },
      {
        id: 'female_blonde',
        name: 'Blonde Style',
        key: 'profile/female/3D_Female_Avatar_Icon_with_Blonde_Hair___Minimalist_Round_Profile_Picture-removebg-preview.png'
      },
      {
        id: 'female_hat',
        name: 'Summer Hat',
        key: 'profile/female/3D_Female_Avatar_Icon_with_Hat___Minimalist_Round_Profile_Picture-removebg-preview.png'
      },
      {
        id: 'female_curly',
        name: 'Curly & Glasses',
        key: 'profile/female/3D_Female_Avatar_Icon_with_Curly_Puff_Hair_and_Glasses___Minimalist_Round_Profile_Picture-removebg-preview.png'
      }
    ],
    male: [
      {
        id: 'male_headphones',
        name: 'Audio Chill',
        key: 'profile/male/3D_Male_Avatar_Icon_with_Headphones___Minimalist_Round_Profile_Picture-removebg-preview.png'
      },
      {
        id: 'male_cap',
        name: 'Urban Cap',
        key: 'profile/male/3D_Male_Avatar_Icon_with_Black_Cap___Minimalist_Round_Profile_Picture-removebg-preview.png'
      },
      {
        id: 'male_cowboy',
        name: 'Cowboy Hat',
        key: 'profile/male/3D_Cowboy_Male_Avatar_Icon___Minimalist_Round_Profile_Picture-removebg-preview.png',
        isDefault: true
      },
      {
        id: 'male_orange',
        name: 'Orange Vibe',
        key: 'profile/male/3D_Male_Avatar_Icon_with_Orange_Hair___Minimalist_Round_Profile_Picture-removebg-preview.png'
      }
    ]
  };

  function getRiderR2AvatarUrl(key) {
    return key ? `/api/r2-image?key=${encodeURIComponent(key)}` : DEFAULT_RIDER_AVATAR_URL;
  }

  function findRiderAvatarMeta(rawUrl) {
    const resolvedUrl = resolveRiderAvatarUrl(rawUrl);
    for (const gender of ['male', 'female']) {
      for (const item of RIDER_PROFILE_AVATARS[gender]) {
        if (getRiderR2AvatarUrl(item.key) === resolvedUrl) {
          return { gender, item, url: resolvedUrl };
        }
      }
    }
    const cowboy = RIDER_PROFILE_AVATARS.male.find(item => item.isDefault) || RIDER_PROFILE_AVATARS.male[0];
    return { gender: 'male', item: cowboy, url: DEFAULT_RIDER_AVATAR_URL };
  }

  let pickerGender = 'male';
  let pickerAvatarUrl = DEFAULT_RIDER_AVATAR_URL;
  let pickerAvatarName = 'Cowboy Hat';

  function updateAvatarResetVisibility() {
    if (!btnResetRiderAvatar) return;
    btnResetRiderAvatar.style.display = pickerAvatarUrl === DEFAULT_RIDER_AVATAR_URL ? 'none' : 'block';
  }

  function renderRiderAvatarGrids() {
    if (!riderAvatarGridFemale || !riderAvatarGridMale) return;

    function buildGrid(list, gender) {
      return list.map(item => {
        const url = getRiderR2AvatarUrl(item.key);
        const isSelected = pickerAvatarUrl === url;
        return `
          <div class="avatar-option-card ${isSelected ? 'selected' : ''}" data-url="${escapeHtml(url)}" data-gender="${gender}" data-name="${escapeHtml(item.name)}" role="button" tabindex="0">
            <div class="avatar-thumb-wrap">
              <img src="${url}" alt="${escapeHtml(item.name)}" class="avatar-thumb-img" loading="eager" decoding="async" onerror="this.onerror=null; this.src='/avatars/rider-1.svg';" />
            </div>
            <span class="avatar-option-name">${escapeHtml(item.name)}</span>
            ${item.isDefault ? '<span class="avatar-default-tag">Default</span>' : ''}
            <div class="avatar-check-badge"><i class="fa-solid fa-check"></i></div>
          </div>
        `;
      }).join('');
    }

    riderAvatarGridFemale.innerHTML = buildGrid(RIDER_PROFILE_AVATARS.female, 'female');
    riderAvatarGridMale.innerHTML = buildGrid(RIDER_PROFILE_AVATARS.male, 'male');

    const allCards = [
      ...riderAvatarGridFemale.querySelectorAll('.avatar-option-card'),
      ...riderAvatarGridMale.querySelectorAll('.avatar-option-card')
    ];
    allCards.forEach(card => {
      const handleSelect = () => {
        allCards.forEach(c => c.classList.remove('selected'));
        card.classList.add('selected');
        pickerAvatarUrl = card.getAttribute('data-url') || DEFAULT_RIDER_AVATAR_URL;
        pickerGender = card.getAttribute('data-gender') || 'male';
        pickerAvatarName = card.getAttribute('data-name') || 'Cowboy Hat';
        updateAvatarResetVisibility();
      };
      card.addEventListener('click', handleSelect);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleSelect();
        }
      });
    });
  }

  function switchRiderAvatarGenderTab(gender) {
    pickerGender = gender === 'female' ? 'female' : 'male';
    if (riderAvatarTabFemale) {
      riderAvatarTabFemale.classList.toggle('active', pickerGender === 'female');
      riderAvatarTabFemale.setAttribute('aria-selected', pickerGender === 'female' ? 'true' : 'false');
    }
    if (riderAvatarTabMale) {
      riderAvatarTabMale.classList.toggle('active', pickerGender === 'male');
      riderAvatarTabMale.setAttribute('aria-selected', pickerGender === 'male' ? 'true' : 'false');
    }
    if (riderAvatarGridFemale) riderAvatarGridFemale.style.display = pickerGender === 'female' ? 'grid' : 'none';
    if (riderAvatarGridMale) riderAvatarGridMale.style.display = pickerGender === 'male' ? 'grid' : 'none';

    const list = RIDER_PROFILE_AVATARS[pickerGender] || RIDER_PROFILE_AVATARS.male;
    const belongsToTab = list.some(item => getRiderR2AvatarUrl(item.key) === pickerAvatarUrl);
    if (!belongsToTab && list.length > 0) {
      const preferred = list.find(item => item.isDefault) || list[0];
      pickerAvatarUrl = getRiderR2AvatarUrl(preferred.key);
      pickerAvatarName = preferred.name;
    }

    const allCards = [
      ...(riderAvatarGridFemale ? riderAvatarGridFemale.querySelectorAll('.avatar-option-card') : []),
      ...(riderAvatarGridMale ? riderAvatarGridMale.querySelectorAll('.avatar-option-card') : [])
    ];
    allCards.forEach(c => {
      c.classList.toggle('selected', c.getAttribute('data-url') === pickerAvatarUrl);
    });
    updateAvatarResetVisibility();
  }

  function openRiderAvatarModalInternal() {
    if (!modalRiderAvatarBackdrop) return;
    const activeRider = dataService.getActiveRider();
    const meta = findRiderAvatarMeta(activeRider?.avatarImg);
    pickerGender = meta.gender;
    pickerAvatarUrl = meta.url;
    pickerAvatarName = meta.item.name;
    renderRiderAvatarGrids();
    switchRiderAvatarGenderTab(pickerGender);
    modalRiderAvatarBackdrop.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  function closeRiderAvatarModalInternal() {
    if (!modalRiderAvatarBackdrop) return;
    modalRiderAvatarBackdrop.classList.remove('open');
    document.body.style.overflow = '';
  }

  function openRiderAvatarModal() {
    if (!isStaffSessionActive('rider')) return;
    openRiderAvatarModalInternal();
    backNav.pushStep('modal-rider-avatar', () => closeRiderAvatarModalInternal(), () => openRiderAvatarModalInternal());
  }

  function closeRiderAvatarModal() {
    closeRiderAvatarModalInternal();
    backNav.removeStep('modal-rider-avatar');
  }

  async function applyRiderAvatarSelection(targetUrl, targetName) {
    const activeRider = dataService.getActiveRider();
    if (!activeRider || !activeRider.pin) return;

    const prevDisabled = btnSaveRiderAvatar ? btnSaveRiderAvatar.disabled : false;
    if (btnSaveRiderAvatar) btnSaveRiderAvatar.disabled = true;
    try {
      const res = await dataService.setRiderAvatar(activeRider.pin, targetUrl);
      updateRiderProfileHeader();
      if (res && res.success) {
        closeRiderAvatarModal();
        showToast(`✨ Character avatar updated: ${targetName}!`, 'success');
      } else if (res && res.queued) {
        closeRiderAvatarModal();
        showToast(`✨ Avatar set to ${targetName} (will sync when online).`, 'info');
      } else {
        showToast(res?.error || 'Could not save avatar right now.', 'error');
      }
    } finally {
      if (btnSaveRiderAvatar) btnSaveRiderAvatar.disabled = prevDisabled;
    }
  }

  if (riderAvatarBadge) {
    riderAvatarBadge.addEventListener('click', () => openRiderAvatarModal());
  }
  if (btnCloseRiderAvatar) {
    btnCloseRiderAvatar.addEventListener('click', () => closeRiderAvatarModal());
  }
  if (modalRiderAvatarBackdrop) {
    modalRiderAvatarBackdrop.addEventListener('click', (e) => {
      if (e.target === modalRiderAvatarBackdrop) closeRiderAvatarModal();
    });
  }
  if (riderAvatarTabFemale) {
    riderAvatarTabFemale.addEventListener('click', () => switchRiderAvatarGenderTab('female'));
  }
  if (riderAvatarTabMale) {
    riderAvatarTabMale.addEventListener('click', () => switchRiderAvatarGenderTab('male'));
  }
  if (btnSaveRiderAvatar) {
    btnSaveRiderAvatar.addEventListener('click', () => {
      applyRiderAvatarSelection(pickerAvatarUrl || DEFAULT_RIDER_AVATAR_URL, pickerAvatarName || 'Cowboy Hat');
    });
  }
  if (btnResetRiderAvatar) {
    btnResetRiderAvatar.addEventListener('click', () => {
      applyRiderAvatarSelection(DEFAULT_RIDER_AVATAR_URL, 'Cowboy Hat');
    });
  }

  // ========================================================
  // FULL RIDER PROFILE DETAILS MODAL (Click Profile to View All)
  // ========================================================
  function openRiderFullProfileInternal() {
    if (!modalRiderFullProfileBackdrop) return;
    updateRiderProfileHeader();
    updatePickupGpsGateUI();
    modalRiderFullProfileBackdrop.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  function closeRiderFullProfileInternal() {
    if (!modalRiderFullProfileBackdrop) return;
    modalRiderFullProfileBackdrop.classList.remove('open');
    document.body.style.overflow = '';
  }

  function openRiderFullProfileModal() {
    if (!isStaffSessionActive('rider')) return;
    openRiderFullProfileInternal();
    backNav.pushStep('modal-rider-full-profile', () => closeRiderFullProfileInternal(), () => openRiderFullProfileInternal());
  }

  function closeRiderFullProfileModal() {
    closeRiderFullProfileInternal();
    backNav.removeStep('modal-rider-full-profile');
  }

  if (btnOpenRiderProfile) {
    btnOpenRiderProfile.addEventListener('click', () => openRiderFullProfileModal());
  }
  if (btnCloseRiderFullProfile) {
    btnCloseRiderFullProfile.addEventListener('click', () => closeRiderFullProfileModal());
  }
  if (btnCloseRiderFullProfileDone) {
    btnCloseRiderFullProfileDone.addEventListener('click', () => closeRiderFullProfileModal());
  }
  if (modalRiderFullProfileBackdrop) {
    modalRiderFullProfileBackdrop.addEventListener('click', (e) => {
      if (e.target === modalRiderFullProfileBackdrop) closeRiderFullProfileModal();
    });
  }
  if (btnProfileToAvatar) {
    btnProfileToAvatar.addEventListener('click', () => {
      closeRiderFullProfileModal();
      openRiderAvatarModal();
    });
  }

  // Register DOM fallback checkers for bulletproof single-step back navigation (modals only)
  backNav.registerFallbackChecker({
    isOpen: () => modalRiderFullProfileBackdrop && modalRiderFullProfileBackdrop.classList.contains('open'),
    close: () => closeRiderFullProfileModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalRiderAvatarBackdrop && modalRiderAvatarBackdrop.classList.contains('open'),
    close: () => closeRiderAvatarModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalRiderRouteBackdrop && modalRiderRouteBackdrop.classList.contains('open'),
    close: () => closeRiderRouteModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalBagPreviewBackdrop && modalBagPreviewBackdrop.classList.contains('open'),
    close: () => closeBagPreviewModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalConfirmBackdrop && modalConfirmBackdrop.classList.contains('open'),
    close: () => closeConfirmModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalCashBackdrop && modalCashBackdrop.classList.contains('open'),
    close: () => closeCashSummaryModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalUnreachableBackdrop && modalUnreachableBackdrop.classList.contains('open'),
    close: () => closeUnreachableModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalRiderReturnBackdrop && modalRiderReturnBackdrop.classList.contains('open'),
    close: () => closeRiderReturnModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalPayoutBackdrop && modalPayoutBackdrop.classList.contains('open'),
    close: () => closePayoutModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalRiderDropBackdrop && modalRiderDropBackdrop.classList.contains('open'),
    close: () => closeRiderDropModal()
  });

  // Hydrate Corner coordinates for Outside Corner direct pickups
  if (typeof dataService.fetchPublicCorners === 'function') {
    dataService.fetchPublicCorners().then(() => renderPortal()).catch(() => {});
  }

  // Listen to rider session / settlement / claim / corners events
  dataService.subscribeToChanges((entity, detail) => {
    if (
      entity === 'corners' ||
      entity === 'rider_session' || 
      entity === 'cash_settled' || 
      entity === 'riders' || 
      detail?.action === 'rider_claimed_order' || 
      detail?.action === 'update_riders' || 
      detail?.action === 'sync_riders' ||
      detail?.action === 'delete_rider'
    ) {
      if (detail?.action === 'delete_rider') {
        const currentRider = dataService.getActiveRider();
        const deletedPin = String(detail?.pin || '').trim();
        if (currentRider && deletedPin && String(currentRider.pin).trim() === deletedPin) {
          stopRiderAlarm();
          clearStaffSession('rider');
          if (typeof window !== 'undefined') {
            window.__lastVerifiedRider = null;
            window.__verifiedRiderToken = null;
          }
          if (riderLockOverlay) {
            riderLockOverlay.classList.remove('unlocked');
            riderLockOverlay.style.display = 'flex';
          }
          if (riderPasscodeLock) riderPasscodeLock.reset();
        }
      }
      updateRiderProfileHeader();
      renderPortal();
    }
  });

  // ========================================================
  // AUTOMATIC WEBSITE UPDATE & WEBVIEW AUTO-REFRESH MONITOR
  // ========================================================
  const CURRENT_APP_BUILD_ID = typeof __APP_BUILD_ID__ !== 'undefined' ? String(__APP_BUILD_ID__).trim() : '';
  let deferredUpdateTimer = null;

  function isUnsafeToAutoReload() {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    if (isSubmittingDelivery || isClaimingBag || isSubmittingCnr) return true;
    if (typeof window !== 'undefined' && window.location && String(window.location.search || '').includes('payment_return=1')) {
      return true;
    }
    if (typeof document !== 'undefined') {
      const openModal = document.querySelector(
        '#modal-confirm-delivery-backdrop.open, #modal-unreachable-backdrop.open, #modal-rider-return-backdrop.open, #modal-bag-preview-backdrop.open, #modal-rider-route-backdrop.open, #modal-rider-avatar-backdrop.open, #modal-rider-full-profile-backdrop.open, #modal-cash-summary-backdrop.open, #modal-payout-summary-backdrop.open, #modal-rider-drop-backdrop.open'
      );
      if (openModal) return true;
    }
    return false;
  }

  function scheduleDeferredUpdateCheck() {
    if (deferredUpdateTimer) return;
    deferredUpdateTimer = setTimeout(() => {
      deferredUpdateTimer = null;
      if (!pendingWebsiteUpdateBuildId || isReloadingForUpdate) return;
      if (isUnsafeToAutoReload()) {
        scheduleDeferredUpdateCheck();
        return;
      }
      executeWebsiteUpdateReload(pendingWebsiteUpdateBuildId);
    }, 3000);
  }

  function executeWebsiteUpdateReload(remoteBuildId) {
    if (isReloadingForUpdate || !remoteBuildId) return;
    if (isUnsafeToAutoReload()) {
      pendingWebsiteUpdateBuildId = remoteBuildId;
      scheduleDeferredUpdateCheck();
      return;
    }
    try {
      const lastBuild = sessionStorage.getItem('quickbite_auto_reloaded_build');
      const lastAt = Number(sessionStorage.getItem('quickbite_auto_reloaded_at') || 0);
      if (lastBuild === remoteBuildId && (Date.now() - lastAt) < 120000) {
        return;
      }
      sessionStorage.setItem('quickbite_auto_reloaded_build', remoteBuildId);
      sessionStorage.setItem('quickbite_auto_reloaded_at', String(Date.now()));
    } catch {}

    isReloadingForUpdate = true;
    pendingWebsiteUpdateBuildId = null;
    if (deferredUpdateTimer) {
      clearTimeout(deferredUpdateTimer);
      deferredUpdateTimer = null;
    }

    try {
      showToast('🔄 New app update detected — refreshing...', 'info');
    } catch {}

    const cleanupTasks = [];
    try {
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof navigator.serviceWorker.getRegistration === 'function') {
        cleanupTasks.push(
          navigator.serviceWorker.getRegistration().then(reg => (reg && typeof reg.update === 'function' ? reg.update() : null)).catch(() => {})
        );
      }
      if (typeof caches !== 'undefined' && typeof caches.keys === 'function') {
        cleanupTasks.push(
          caches.keys().then(keys =>
            Promise.all(
              keys.map(k => (k !== 'savera-map-tiles-v1' ? caches.delete(k).catch(() => {}) : Promise.resolve()))
            )
          ).catch(() => {})
        );
      }
    } catch {}

    const triggerReload = () => {
      if (isNativeAndroidBridgeAvailable() && typeof window.AndroidNative.reloadApp === 'function') {
        try {
          window.AndroidNative.reloadApp();
          return;
        } catch (e) {
          console.warn('[Rider AutoUpdate] Native reloadApp error:', e);
        }
      }
      try {
        if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
          window.location.reload();
        }
      } catch {}
    };

    Promise.race([
      Promise.allSettled(cleanupTasks),
      new Promise(resolve => setTimeout(resolve, 250))
    ]).finally(() => {
      setTimeout(triggerReload, 250);
    });
  }

  async function checkRiderWebsiteUpdate({ force = false } = {}) {
    if (isReloadingForUpdate || isCheckingWebsiteUpdate) return false;
    if (typeof window === 'undefined' || typeof fetch !== 'function') return false;
    const host = String(window.location?.hostname || '').toLowerCase();
    if (!CURRENT_APP_BUILD_ID || host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
      return false;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;

    const now = Date.now();
    if (!force && (now - lastWebsiteUpdateCheckAt) < 15000) {
      return false;
    }
    lastWebsiteUpdateCheckAt = now;
    isCheckingWebsiteUpdate = true;

    try {
      const res = await fetch(`/version.json?_cb=${now}`, { cache: 'no-store' });
      if (!res || !res.ok) return false;
      const data = await res.json().catch(() => null);
      const remoteBuildId = String(data?.buildId || '').trim();
      if (!remoteBuildId || remoteBuildId === 'dev' || remoteBuildId === CURRENT_APP_BUILD_ID) {
        return false;
      }
      if (isUnsafeToAutoReload()) {
        pendingWebsiteUpdateBuildId = remoteBuildId;
        scheduleDeferredUpdateCheck();
        return false;
      }
      executeWebsiteUpdateReload(remoteBuildId);
      return true;
    } catch {
      return false;
    } finally {
      isCheckingWebsiteUpdate = false;
    }
  }

  function initRiderAutoUpdateMonitor() {
    if (typeof window === 'undefined') return;
    window.__checkRiderAppUpdate = () => checkRiderWebsiteUpdate({ force: false });

    const host = String(window.location?.hostname || '').toLowerCase();
    if (!CURRENT_APP_BUILD_ID || host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
      return;
    }

    setTimeout(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        checkRiderWebsiteUpdate({ force: false });
      }
    }, 4000);

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
          checkRiderWebsiteUpdate({ force: false });
        }
      });
    }
    window.addEventListener('focus', () => {
      checkRiderWebsiteUpdate({ force: false });
    });
    window.addEventListener('online', () => {
      checkRiderWebsiteUpdate({ force: true });
      if (isNativeAndroidBridgeAvailable() && typeof window.AndroidNative.checkPlayStoreUpdate === 'function') {
        try { window.AndroidNative.checkPlayStoreUpdate(); } catch {}
      }
    });

    setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      checkRiderWebsiteUpdate({ force: false });
      maybeProactivelyRefreshRiderToken();
    }, 60000);
  }

  function updateRiderAlertHealthBanner() {
    const bannerEl = document.getElementById('rider-alert-health-banner');
    const iconEl = document.getElementById('rider-alert-health-icon');
    const textEl = document.getElementById('rider-alert-health-text');
    const fixBtn = document.getElementById('btn-rider-alert-health-fix');
    const dismissBtn = document.getElementById('btn-rider-alert-health-dismiss');
    if (!bannerEl || !textEl || !fixBtn) return;

    if (!isStaffSessionActive('rider') || !isDutyOn) {
      currentAlertHealthMode = null;
      bannerEl.style.display = 'none';
      return;
    }

    const hasNative = isNativeAndroidBridgeAvailable();
    const notifPerm = getSystemNotificationPermission();

    if (notifPerm === 'denied') {
      currentAlertHealthMode = 'notif-denied';
      bannerEl.classList.remove('is-battery-tip');
      if (iconEl) iconEl.className = 'fa-solid fa-bell-slash';
      textEl.textContent = 'Order notifications are blocked — alarms may stay silent.';
      fixBtn.textContent = 'Allow Alerts';
      if (dismissBtn) dismissBtn.style.display = 'none';
      bannerEl.style.display = 'flex';
      return;
    }

    if (!hasNative && (!isSoundEnabled() || isAudioAutoplayBlocked())) {
      currentAlertHealthMode = 'sound-blocked';
      bannerEl.classList.remove('is-battery-tip');
      if (iconEl) iconEl.className = 'fa-solid fa-volume-xmark';
      textEl.textContent = !isSoundEnabled()
        ? 'Alarm sound is muted on this device.'
        : 'Tap to enable loud order alarm sound in browser.';
      fixBtn.textContent = 'Enable Sound';
      if (dismissBtn) dismissBtn.style.display = 'none';
      bannerEl.style.display = 'flex';
      return;
    }

    let batteryRestricted = false;
    try {
      if (
        hasNative &&
        typeof window.AndroidNative.isBatteryOptimizationIgnored === 'function' &&
        !window.AndroidNative.isBatteryOptimizationIgnored() &&
        !(typeof localStorage !== 'undefined' && localStorage.getItem('quickbite_rider_battery_tip_dismissed') === '1')
      ) {
        batteryRestricted = true;
      }
    } catch {}

    if (batteryRestricted) {
      currentAlertHealthMode = 'battery-opt';
      bannerEl.classList.add('is-battery-tip');
      if (iconEl) iconEl.className = 'fa-solid fa-battery-half';
      textEl.textContent = 'Set Battery to Unrestricted so screen-off alarms stay active.';
      fixBtn.textContent = 'Battery Settings';
      if (dismissBtn) dismissBtn.style.display = 'inline-flex';
      bannerEl.style.display = 'flex';
      return;
    }

    currentAlertHealthMode = null;
    bannerEl.style.display = 'none';
  }

  function attachAlertHealthListeners() {
    const fixBtn = document.getElementById('btn-rider-alert-health-fix');
    const dismissBtn = document.getElementById('btn-rider-alert-health-dismiss');

    if (fixBtn) {
      fixBtn.addEventListener('click', async () => {
        if (currentAlertHealthMode === 'notif-denied') {
          if (isNativeAndroidBridgeAvailable()) {
            if (typeof window.AndroidNative.openNotificationSettings === 'function') {
              try { window.AndroidNative.openNotificationSettings(); } catch {}
            } else if (typeof window.AndroidNative.requestNotificationPermission === 'function') {
              try { window.AndroidNative.requestNotificationPermission(); } catch {}
            }
          } else {
            await requestSystemNotificationPermission().catch(() => {});
          }
          setTimeout(updateRiderAlertHealthBanner, 600);
        } else if (currentAlertHealthMode === 'sound-blocked') {
          setSoundEnabled(true);
          await unlockAudioContext().catch(() => {});
          playNotificationSound('test');
          updateRiderAlertHealthBanner();
          showToast('🔊 Order alarm sound enabled!', 'success');
        } else if (currentAlertHealthMode === 'battery-opt') {
          if (isNativeAndroidBridgeAvailable() && typeof window.AndroidNative.openBatteryOptimizationSettings === 'function') {
            try { window.AndroidNative.openBatteryOptimizationSettings(); } catch {}
          }
          setTimeout(updateRiderAlertHealthBanner, 800);
        }
      });
    }

    if (dismissBtn) {
      dismissBtn.addEventListener('click', () => {
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem('quickbite_rider_battery_tip_dismissed', '1');
          }
        } catch {}
        updateRiderAlertHealthBanner();
      });
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('qb-audio-state-changed', () => {
        updateRiderAlertHealthBanner();
      });
    }
  }

  // Initial render & Live Geolocation tracking start
  attachAlertHealthListeners();
  initRiderAutoUpdateMonitor();
  initialSessionBootPromise = checkRiderSession();
  attachBagInputListeners();
  startRiderNoRiderReRingLoop();
  markPortalAppBooted();
  if (typeof window !== 'undefined' && window.__pendingNativeAccept && window.__pendingNativeAccept.orderId) {
    const queuedAccept = window.__pendingNativeAccept;
    window.__pendingNativeAccept = null;
    if (!queuedAccept.ts || (Date.now() - Number(queuedAccept.ts)) < 120000) {
      window.__handleNativeAcceptOrder(queuedAccept.orderId, queuedAccept.gps || null, queuedAccept.seq ?? null);
    }
  }

  // Handle Cashfree doorstep UPI redirect return (?payment_return=1&cf_order_id=...)
  try {
    const returnParams = new URLSearchParams(window.location.search);
    if (returnParams.get('payment_return') === '1' && returnParams.get('cf_order_id')) {
      const cfOrderIdParam = returnParams.get('cf_order_id');
      const orderIdParam = returnParams.get('order_id') || '';
      window.history.replaceState({}, document.title, window.location.pathname);
      showToast('⏳ Verifying doorstep Cashfree payment...', 'info');
      (async () => {
        let riderToken = (typeof ensureAdminToken === 'function')
          ? await ensureAdminToken('rider').catch(() => null)
          : null;
        if (!riderToken && typeof sessionStorage !== 'undefined') {
          riderToken = sessionStorage.getItem('quickbite_rider_token') || sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem('quickbite_owner_token') || (typeof localStorage !== 'undefined' ? localStorage.getItem('quickbite_rider_token') : null);
        }
        const headers = { 'Content-Type': 'application/json' };
        if (riderToken) headers['Authorization'] = `Bearer ${riderToken}`;

        fetch('/api/cashfree-create-order', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            action: 'verify_payment',
            cfOrderId: cfOrderIdParam,
            orderId: orderIdParam ? `#${orderIdParam.replace(/^#+/, '')}` : ''
          })
        })
          .then(r => r.json().then(d => ({ ok: r.ok, data: d })))
          .then(async ({ ok, data }) => {
            if (ok && data?.success && data?.paid) {
              showToast('🎉 Doorstep UPI payment confirmed by Cashfree!', 'success');
              await dataService.syncOrdersFromSupabase(true);
              renderPortal();
            } else {
              showToast(`⚠️ Doorstep payment not completed (${data?.paymentStatus || 'PENDING'}).`, 'warning');
            }
          })
          .catch(() => {});
      })();
    }
  } catch {}
};

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDeliveryApp);
  } else {
    initDeliveryApp();
  }
}
