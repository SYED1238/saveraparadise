import { dataService } from './dataService.js';
import { initIosPasscodeLock } from './passcodeLockService.js';
import {
  verifyStaffPin,
  isStaffSessionActive,
  clearStaffSession,
  ensureAdminToken,
  escapeHtml,
  sanitizeUrl,
  markPortalAppBooted
} from './securityUtils.js';
import {
  startKitchenAlarmAudio,
  stopKitchenAlarmAudio,
  playNotificationSound,
  sendSystemNotification,
  unlockAudioContext
} from './notificationService.js';
import { requestWakeLock, releaseWakeLock } from './wakeLockService.js';
import { createBackNavigationManager } from './navigationBackService.js';
import {
  RESTAURANT_ANCHOR,
  computeRoadDistanceKm,
  getOperationalDayKey,
  sanitizeStoreRulesForCorner
} from './api/_corners.js';

// Set portal identity BEFORE initialization so corner token/cache isolation holds
dataService.portalType = 'corner';

const CORNER_ID_KEY = 'savera_corner_active_id';
const POLL_INTERVAL_MS = 20000;
const backNav = createBackNavigationManager('corner');

let currentCornerId = '';
let currentCorner = null;
let cornerDishes = [];
let cornerCategories = [];
let currentStoreRules = sanitizeStoreRulesForCorner({});
let currentCornerLedger = null;

let currentView = 'orders';
let currentOrderFilter = 'active';
let currentMenuStockFilter = 'all';
let menuSearchQuery = '';
let currentLedgerTab = 'orders';

let soundEnabled = true;
let pollTimer = null;
let lastPollSignature = '';
let isPortalBooted = false;
let isTogglingOpen = false;
let isCornerAlarmRinging = false;
let cornerFallbackAlarmInterval = null;
let pendingCornerAudioUnlock = false;
const acknowledgedOrderIds = new Set();
const knownOrderIds = new Set();
const selectedPrepMinsByOrder = new Map();
const openRejectBoxOrderIds = new Set();

function normOrderKey(orderId) {
  return String(orderId || '').trim().replace(/^#+/, '');
}

function isOrderAcked(orderId) {
  const key = normOrderKey(orderId);
  if (!key) return false;
  if (acknowledgedOrderIds.has(key) || acknowledgedOrderIds.has(orderId) || acknowledgedOrderIds.has(`#${key}`)) {
    return true;
  }
  try {
    if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.isOrderAlarmAcknowledged === 'function') {
      if (window.AndroidNative.isOrderAlarmAcknowledged(key) || window.AndroidNative.isOrderAlarmAcknowledged(`#${key}`)) {
        acknowledgedOrderIds.add(key);
        return true;
      }
    }
  } catch {}
  return false;
}

function acknowledgeOrderAlarmLocallyAndNative(orderIds = [], { stopNative = true } = {}) {
  const list = Array.isArray(orderIds) ? orderIds : [orderIds];
  for (const id of list) {
    const key = normOrderKey(id);
    if (!key) continue;
    acknowledgedOrderIds.add(key);
    acknowledgedOrderIds.add(`#${key}`);
    try {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.acknowledgeOrderAlarm === 'function') {
        window.AndroidNative.acknowledgeOrderAlarm(key);
      }
    } catch {}
  }
  if (stopNative) {
    try {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.stopAlarm === 'function') {
        window.AndroidNative.stopAlarm();
      }
    } catch {}
  }
}

function stopFallbackAlarmInterval() {
  if (cornerFallbackAlarmInterval) {
    clearInterval(cornerFallbackAlarmInterval);
    cornerFallbackAlarmInterval = null;
  }
}

function stopAllCornerAlarms({ stopNative = false } = {}) {
  isCornerAlarmRinging = false;
  pendingCornerAudioUnlock = false;
  stopFallbackAlarmInterval();
  stopKitchenAlarmAudio();
  if (stopNative) {
    try {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.stopAlarm === 'function') {
        window.AndroidNative.stopAlarm();
      }
    } catch {}
  }
}

function startFallbackLoopIfStillRinging() {
  if (cornerFallbackAlarmInterval || !soundEnabled || !isCornerAlarmRinging) return;
  try {
    playNotificationSound('new_order');
  } catch {}
  cornerFallbackAlarmInterval = setInterval(() => {
    if (!soundEnabled || !isCornerAlarmRinging) {
      stopFallbackAlarmInterval();
      return;
    }
    try {
      playNotificationSound('new_order');
    } catch {}
  }, 3400);
}

function registerNativeAlarmCallbacks() {
  if (typeof window === 'undefined') return;
  window.__syncNativeAcknowledgedAlarms = (ackList) => {
    try {
      const list = Array.isArray(ackList) ? ackList : [];
      list.forEach(id => {
        const key = normOrderKey(id);
        if (key) {
          acknowledgedOrderIds.add(key);
          acknowledgedOrderIds.add(`#${key}`);
        }
      });
      if (isPortalBooted) renderCornerOrders();
    } catch {}
  };
  window.__stopKitchenAlarmFromNative = (ackList) => {
    try {
      const list = Array.isArray(ackList) ? ackList : [];
      list.forEach(id => {
        const key = normOrderKey(id);
        if (key) {
          acknowledgedOrderIds.add(key);
          acknowledgedOrderIds.add(`#${key}`);
        }
      });
      stopAllCornerAlarms({ stopNative: false });
      const banner = document.getElementById('corner-alarm-banner');
      if (banner) banner.style.display = 'none';
      if (isPortalBooted) renderCornerOrders();
    } catch {}
  };
}
registerNativeAlarmCallbacks();

function showToast(message, durationMs = 3200) {
  const container = document.getElementById('corner-toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = 'corner-toast';
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, durationMs);
}

function formatINR(amount, forceDecimals = false) {
  const num = Number(amount) || 0;
  const rounded = Math.round(num * 100) / 100;
  if (forceDecimals || Math.abs(rounded - Math.round(rounded)) > 0.001) {
    return `₹${rounded.toFixed(2)}`;
  }
  return `₹${Math.round(rounded).toLocaleString('en-IN')}`;
}

function decodeTokenCornerId(token) {
  try {
    const raw = String(token || '').trim();
    if (!raw || !raw.includes('.')) return '';
    const part = raw.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
    const padded = part + '='.repeat((4 - (part.length % 4)) % 4);
    const json = JSON.parse(atob(padded));
    return String(json?.cornerId || json?.corner_id || '').trim();
  } catch {
    return '';
  }
}

function readStoredCornerToken() {
  try {
    return sessionStorage.getItem('quickbite_corner_token') || localStorage.getItem('quickbite_corner_token') || '';
  } catch {
    return '';
  }
}

function resolveSessionCornerId() {
  if (currentCornerId) return currentCornerId;
  try {
    const fromStorage = sessionStorage.getItem(CORNER_ID_KEY) || localStorage.getItem(CORNER_ID_KEY);
    if (fromStorage) return fromStorage;
    const authMeta = sessionStorage.getItem('quickbite_corner_session_auth') || localStorage.getItem('quickbite_corner_session_auth');
    if (authMeta) {
      const parsed = JSON.parse(authMeta);
      if (parsed?.cornerId) return String(parsed.cornerId);
    }
  } catch {}
  const token = readStoredCornerToken();
  const fromToken = decodeTokenCornerId(token);
  if (fromToken) return fromToken;
  return '';
}

function persistCornerIdentity(cornerId, cornerObj = null) {
  if (!cornerId) return;
  currentCornerId = String(cornerId);
  if (cornerObj) currentCorner = cornerObj;
  try {
    sessionStorage.setItem(CORNER_ID_KEY, currentCornerId);
    localStorage.setItem(CORNER_ID_KEY, currentCornerId);
  } catch {}
  try {
    if (window.AndroidNative && typeof window.AndroidNative.setCornerId === 'function') {
      window.AndroidNative.setCornerId(currentCornerId);
    }
  } catch {}
}

async function syncAndroidToken() {
  try {
    if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setRestaurantBaseUrl === 'function') {
      const origin = window.location?.origin;
      if (origin && origin.startsWith('https://')) {
        window.AndroidNative.setRestaurantBaseUrl(origin);
      }
    }
    const token = (await ensureAdminToken('corner')) || readStoredCornerToken();
    if (token && window.AndroidNative && typeof window.AndroidNative.setStaffAuthToken === 'function') {
      window.AndroidNative.setStaffAuthToken(token);
    }
    if (currentCornerId && window.AndroidNative && typeof window.AndroidNative.setCornerId === 'function') {
      window.AndroidNative.setCornerId(currentCornerId);
    }
  } catch {}
}

function describeDeliveryModeShort(corner) {
  const mode = String(corner?.cornerOnlyDeliveryMode || 'free');
  if (mode === 'fixed') return `${formatINR(corner?.cornerOnlyDeliveryFee || 0)} Fixed Deliv`;
  if (mode === 'rider_distance') return 'Distance Delivery';
  return 'Free Corner Deliv';
}

function describeHandoverShort(corner) {
  const mode = String(corner?.handoverMode || 'auto');
  if (mode === 'always_savera') return 'Always Savera Lobby';
  if (mode === 'always_direct') return 'Always Direct Pickup';
  return 'Auto Dispatch';
}

function describeBearerMode(mode) {
  if (mode === 'corner') return '100% Corner Absorbs';
  if (mode === 'split_50_50') return '50 / 50 Split (Savera / Corner)';
  return '100% Savera Absorbs';
}

function renderCornerHeader() {
  const emojiEl = document.getElementById('corner-brand-emoji');
  const nameEl = document.getElementById('corner-portal-name');
  const subEl = document.getElementById('corner-portal-subtitle');
  const toggleBtn = document.getElementById('btn-corner-shop-toggle');
  const lockedBanner = document.getElementById('corner-locked-banner');
  const dayTextEl = document.getElementById('corner-ops-day-text');
  const routeTextEl = document.getElementById('corner-ops-route-text');

  const corner = currentCorner || {};
  if (emojiEl) {
    const cornerImgUrl = typeof dataService.sanitizeCornerImageUrl === 'function'
      ? dataService.sanitizeCornerImageUrl(corner.image, '')
      : String(corner.image || '').trim();
    if (cornerImgUrl) {
      emojiEl.innerHTML = `<img src="${escapeHtml(cornerImgUrl)}" alt="${escapeHtml(corner.name || 'Corner')}" class="corner-brand-img" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='inline';" /><span style="display:none;">${escapeHtml(corner.emoji || '🧁')}</span>`;
    } else {
      emojiEl.textContent = corner.emoji || '🧁';
    }
  }
  if (nameEl) nameEl.textContent = corner.name || 'Corner Partner';
  const dayKey = corner.operationalDayKey || getOperationalDayKey();
  if (subEl) {
    subEl.textContent = `Corner Rate • Live Dispatch`;
  }
  if (dayTextEl) {
    dayTextEl.textContent = `Day ${dayKey}`;
  }
  if (routeTextEl) {
    routeTextEl.textContent = `${describeHandoverShort(corner)} • ${describeDeliveryModeShort(corner)}`;
  }

  const lockedByKitchen = corner.isEnabledByKitchen === false;
  const isOpen = (corner.isOpenByCorner ?? corner.isOpen) !== false;

  if (lockedBanner) {
    lockedBanner.style.display = lockedByKitchen ? 'flex' : 'none';
  }
  if (toggleBtn) {
    toggleBtn.classList.remove('is-open', 'is-closed', 'is-locked');
    if (lockedByKitchen) {
      toggleBtn.classList.add('is-locked');
      toggleBtn.innerHTML = `<i class="fa-solid fa-lock"></i> <span id="corner-shop-toggle-label">Locked</span>`;
    } else if (isOpen) {
      toggleBtn.classList.add('is-open');
      toggleBtn.innerHTML = `<i class="fa-solid fa-circle-check"></i> <span id="corner-shop-toggle-label">Open</span>`;
    } else {
      toggleBtn.classList.add('is-closed');
      toggleBtn.innerHTML = `<i class="fa-solid fa-circle-pause"></i> <span id="corner-shop-toggle-label">Closed</span>`;
    }
  }
}

function extractCornerStatusValue(raw) {
  if (!raw) return '';
  if (typeof raw === 'object') return String(raw.status || '').trim();
  return String(raw).trim();
}

function getOrderCornerEntry(order, cid = currentCornerId) {
  if (!order || !cid || !order.cornerStatuses) return null;
  if (Object.prototype.hasOwnProperty.call(order.cornerStatuses, cid)) {
    return order.cornerStatuses[cid];
  }
  const lower = String(cid).trim().toLowerCase();
  const matchedKey = Object.keys(order.cornerStatuses).find(k => String(k).trim().toLowerCase() === lower);
  return matchedKey ? order.cornerStatuses[matchedKey] : null;
}

function getScopedOrders() {
  const all = dataService.getOrders() || [];
  const cid = String(currentCornerId || '').trim().toLowerCase();
  if (!cid) return [];
  return all.filter(o => {
    if (!o) return false;
    if (getOrderCornerEntry(o, cid)) return true;
    const items = Array.isArray(o.items) ? o.items : [];
    return items.some(it => String(it?.cornerId || it?.corner_id || '').trim().toLowerCase() === cid);
  });
}

function getOrderCornerStatus(order) {
  const cid = currentCornerId;
  if (!order || !cid) return 'pending';
  const raw = getOrderCornerEntry(order, cid);
  const flat = extractCornerStatusValue(raw);
  if (flat) return flat;
  if (order.status === 'delivered' || order.status === 'picked_up' || order.status === 'ready_for_pickup') {
    return 'ready';
  }
  if (order.status === 'cooking' || order.status === 'accepted') return String(order.status);
  return 'pending';
}

function getCornerLineItems(order) {
  const cid = String(currentCornerId || '').trim().toLowerCase();
  if (!cid) return [];
  const items = Array.isArray(order?.items) ? order.items : [];
  return items.filter(it => String(it?.cornerId || it?.corner_id || '').trim().toLowerCase() === cid);
}

function getCornerOrderFinancials(order) {
  const cid = String(currentCornerId || '').trim().toLowerCase();
  const items = getCornerLineItems(order);
  const computedBase = items.reduce((sum, it) => sum + ((Number(it.cornerPrice ?? it.price) || 0) * Math.max(1, Number(it.quantity ?? it.qty) || 1)), 0);
  const acct = order?.cornerAccounting?.[cid] || null;
  const baseTotal = acct
    ? (Number(acct.cornerBaseTotal) || computedBase)
    : (Number(order?.cornerSubtotal ?? computedBase) || computedBase);
  const cornerDeduction = acct
    ? Math.max(0, Number(acct.cornerDeduction) || 0)
    : Math.max(0, Number(order?.cornerDeduction ?? 0) || 0);
  const netShare = acct
    ? Math.max(0, Number(acct.netCornerShare ?? (baseTotal - cornerDeduction)))
    : Math.max(0, Number(order?.cornerNetShare ?? (baseTotal - cornerDeduction)));
  const settledMap = order?.settledCorners || order?.settled_corners || {};
  const settledPayoutId = (settledMap && typeof settledMap === 'object') ? (settledMap[cid] || null) : null;
  return {
    items,
    baseTotal,
    cornerDeduction,
    netShare,
    settledPayoutId
  };
}

function isOrderTerminalForCorner(order) {
  if (!order) return true;
  if (['delivered', 'cancelled', 'picked_up', 'rejected', 'undelivered'].includes(order.status)) return true;
  const cStatus = getOrderCornerStatus(order);
  if (cStatus === 'rejected') return true;
  return false;
}

function triggerCornerAlarmPlayback() {
  if (!soundEnabled || !isCornerAlarmRinging) return;
  startKitchenAlarmAudio({
    onFallback: () => startFallbackLoopIfStillRinging()
  }).then((res) => {
    if (res && res.needsGestureUnlock) {
      pendingCornerAudioUnlock = true;
    } else if (res && res.started) {
      pendingCornerAudioUnlock = false;
    }
  }).catch(() => {
    pendingCornerAudioUnlock = true;
    startFallbackLoopIfStillRinging();
  });
}

function checkCornerAlarm(orders) {
  const activeOrders = [];
  const clearedOrders = [];
  for (const o of (orders || [])) {
    if (!o) continue;
    const cStatus = getOrderCornerStatus(o);
    if (isOrderTerminalForCorner(o) || cStatus !== 'pending') {
      clearedOrders.push(o);
      continue;
    }
    if (!isOrderAcked(o.id)) {
      activeOrders.push(o);
    }
  }

  // Acknowledge any orders that transitioned out of pending (e.g. accepted elsewhere or cancelled by Kitchen)
  const newlyClearedIds = clearedOrders
    .map(o => o.id)
    .filter(id => knownOrderIds.has(normOrderKey(id)) && !isOrderAcked(id));
  if (newlyClearedIds.length > 0) {
    acknowledgeOrderAlarmLocallyAndNative(newlyClearedIds, { stopNative: activeOrders.length === 0 });
  }

  const banner = document.getElementById('corner-alarm-banner');
  const summaryEl = document.getElementById('corner-alarm-summary');

  if (activeOrders.length > 0) {
    if (banner) banner.style.display = 'flex';
    if (summaryEl) {
      summaryEl.textContent = `${activeOrders.length} new order${activeOrders.length > 1 ? 's' : ''} waiting for your acceptance!`;
    }
    if (soundEnabled && !isCornerAlarmRinging) {
      isCornerAlarmRinging = true;
      triggerCornerAlarmPlayback();
    } else if (!soundEnabled && isCornerAlarmRinging) {
      stopAllCornerAlarms({ stopNative: false });
    }
    activeOrders.forEach(o => {
      const key = normOrderKey(o.id);
      if (key && !knownOrderIds.has(key)) {
        knownOrderIds.add(key);
        sendSystemNotification({
          title: 'New FoodBliz Corner Order',
          body: `Order ${o.id} received. Tap to accept & prepare.`,
          tag: `corner-order-${o.id}`,
          soundType: 'kitchen_alarm'
        });
      }
    });
  } else {
    if (banner) banner.style.display = 'none';
    stopAllCornerAlarms({ stopNative: true });
  }
}

function isOrderBringToSavera(order) {
  const pickupType = String(order?.pickupLocationType || 'outside_corner');
  const myEntry = getOrderCornerEntry(order, currentCornerId);
  const entryHandover = (myEntry && typeof myEntry === 'object') ? String(myEntry.handoverMode || '').trim() : '';
  if (entryHandover === 'bring_to_savera') return true;
  if (entryHandover === 'rider_direct') return false;
  return pickupType === 'savera_main';
}

function formatHandoverContext(order) {
  const statuses = order.cornerStatuses || {};
  const entries = Object.entries(statuses);
  const myStatus = getOrderCornerStatus(order);
  const isBringToSavera = isOrderBringToSavera(order);
  const lowerCid = String(currentCornerId || '').trim().toLowerCase();

  if (isBringToSavera) {
    if (myStatus === 'handed_over' || myStatus === 'ready') {
      const stillPending = entries.filter(([k, st]) => {
        const statusVal = extractCornerStatusValue(st) || 'pending';
        return String(k).trim().toLowerCase() !== lowerCid && !['ready', 'handed_over'].includes(statusVal);
      });
      if (stillPending.length > 0) {
        return `Handed to Savera Main • Waiting for Main Kitchen (${stillPending.length} remaining)`;
      }
      return 'All Lobby Items Ready • Dispatched to Rider';
    }
    return 'Mixed Lobby Order: Prepare & Hand Over to Savera Main Kitchen';
  }

  if (myStatus === 'ready' || myStatus === 'handed_over') {
    return 'Ready at your counter • Rider notified for pickup';
  }
  return 'Direct Corner Pickup: Rider will collect directly from your shop';
}

function renderCornerOrders() {
  const orders = getScopedOrders();
  const activeOrders = orders.filter(o => !isOrderTerminalForCorner(o));

  const activeBadge = document.getElementById('corner-active-count');
  const filterActiveCount = document.getElementById('corner-filter-active-count');
  const filterAllCount = document.getElementById('corner-filter-all-count');
  if (activeBadge) {
    activeBadge.textContent = String(activeOrders.length);
    activeBadge.style.display = activeOrders.length > 0 ? 'inline-flex' : 'none';
  }
  if (filterActiveCount) filterActiveCount.textContent = `(${activeOrders.length})`;
  if (filterAllCount) filterAllCount.textContent = `(${orders.length})`;

  checkCornerAlarm(orders);

  const displayOrders = currentOrderFilter === 'active' ? activeOrders : orders;
  const grid = document.getElementById('corner-orders-grid');
  if (!grid) return;

  if (displayOrders.length === 0) {
    grid.innerHTML = `
      <div class="corner-empty">
        <i class="fa-solid fa-bell-concierge" style="font-size: 1.8rem; margin-bottom: 8px; opacity: 0.65;"></i>
        <div style="font-weight: 800; font-size: 0.96rem;">No ${currentOrderFilter === 'active' ? 'active ' : ''}corner orders right now</div>
        <div style="font-size: 0.8rem; margin-top: 4px;">Loud alarm will ring automatically when a customer orders your items.</div>
      </div>`;
    return;
  }

  grid.innerHTML = displayOrders.map(order => {
    const fin = getCornerOrderFinancials(order);
    const items = fin.items;
    const cStatus = getOrderCornerStatus(order);
    const isNew = cStatus === 'pending';
    const createdStr = order.createdAt
      ? new Date(order.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
      : '';
    const bagCodeVal = order.pickupCode || order.pickup_code || order.bagPin;
    const bagPinHtml = bagCodeVal
      ? `<span class="corner-bag-pill"><i class="fa-solid fa-shield"></i> Bag PIN: ${escapeHtml(String(bagCodeVal))}</span>`
      : '';

    const isBringToSavera = isOrderBringToSavera(order);
    const orderKey = normOrderKey(order.id);
    const mySlot = getOrderCornerEntry(order, currentCornerId);
    const myPrepMins = selectedPrepMinsByOrder.get(orderKey) ?? (mySlot?.prepMins ?? '');
    const isRejectOpen = openRejectBoxOrderIds.has(orderKey);
    let actionHtml = '';
    if (!isOrderTerminalForCorner(order)) {
      const rejectBoxHtml = isRejectOpen ? `
        <div class="corner-reject-box" data-reject-box="${escapeHtml(order.id)}">
          <div style="font-size:0.78rem; font-weight:800; color:#991B1B;">Reject / Out of Stock — Reason for Savera Kitchen</div>
          <select class="corner-reject-select" data-reject-reason-for="${escapeHtml(order.id)}">
            <option value="Item(s) Sold Out Today">Item(s) Sold Out Today</option>
            <option value="Raw Ingredient Unavailable">Raw Ingredient Unavailable</option>
            <option value="Shop Closing / Equipment Issue">Shop Closing / Equipment Issue</option>
          </select>
          <div class="corner-secondary-actions">
            <button type="button" class="corner-secondary-btn is-reject corner-confirm-reject-btn" data-order-id="${escapeHtml(order.id)}">
              <i class="fa-solid fa-ban"></i> Confirm Reject
            </button>
            <button type="button" class="corner-secondary-btn corner-cancel-reject-btn" data-order-id="${escapeHtml(order.id)}">
              Keep Order
            </button>
          </div>
        </div>` : '';

      if (cStatus === 'pending') {
        actionHtml = `
          <div class="corner-actions-stack">
            <div class="corner-prep-row">
              <span><i class="fa-regular fa-clock"></i> Prep Time</span>
              <select class="corner-prep-select" data-prep-order-id="${escapeHtml(order.id)}">
                <option value="" ${myPrepMins === '' ? 'selected' : ''}>Standard (${escapeHtml(currentCorner?.prepMaxMins || 15)}m)</option>
                <option value="10" ${String(myPrepMins) === '10' ? 'selected' : ''}>10 mins</option>
                <option value="15" ${String(myPrepMins) === '15' ? 'selected' : ''}>15 mins</option>
                <option value="20" ${String(myPrepMins) === '20' ? 'selected' : ''}>20 mins</option>
                <option value="30" ${String(myPrepMins) === '30' ? 'selected' : ''}>30 mins</option>
              </select>
            </div>
            <button type="button" class="corner-action-btn" data-order-id="${escapeHtml(order.id)}" data-next-status="cooking">
              <i class="fa-solid fa-fire-burner"></i> Accept &amp; Start Preparing
            </button>
            <div class="corner-secondary-actions">
              <button type="button" class="corner-secondary-btn corner-action-btn" data-order-id="${escapeHtml(order.id)}" data-next-status="accepted">
                <i class="fa-solid fa-check"></i> Accept Only
              </button>
              <button type="button" class="corner-secondary-btn is-reject corner-open-reject-btn" data-order-id="${escapeHtml(order.id)}">
                <i class="fa-solid fa-circle-xmark"></i> Reject / OOS
              </button>
            </div>
            ${rejectBoxHtml}
          </div>`;
      } else if (cStatus === 'accepted') {
        const targetStatus = isBringToSavera ? 'handed_over' : 'ready';
        const doneLabel = isBringToSavera
          ? '<i class="fa-solid fa-people-carry-box"></i> Hand Over to Savera Main'
          : '<i class="fa-solid fa-motorcycle"></i> Ready for Rider Dispatch';
        actionHtml = `
          <div class="corner-actions-stack">
            <button type="button" class="corner-action-btn" data-order-id="${escapeHtml(order.id)}" data-next-status="cooking">
              <i class="fa-solid fa-fire-burner"></i> Start Preparing${myPrepMins ? ` (${escapeHtml(String(myPrepMins))}m)` : ''}
            </button>
            <div class="corner-secondary-actions">
              <button type="button" class="corner-secondary-btn corner-action-btn" data-order-id="${escapeHtml(order.id)}" data-next-status="${targetStatus}">
                ${doneLabel}
              </button>
              <button type="button" class="corner-secondary-btn is-reject corner-open-reject-btn" data-order-id="${escapeHtml(order.id)}">
                <i class="fa-solid fa-circle-xmark"></i> Reject / OOS
              </button>
            </div>
            ${rejectBoxHtml}
          </div>`;
      } else if (cStatus === 'cooking') {
        const targetStatus = isBringToSavera ? 'handed_over' : 'ready';
        const btnLabel = isBringToSavera
          ? '<i class="fa-solid fa-people-carry-box"></i> Hand Over to Savera Main'
          : '<i class="fa-solid fa-motorcycle"></i> Ready for Rider Dispatch';
        actionHtml = `
          <div class="corner-actions-stack">
            <button type="button" class="corner-action-btn" data-order-id="${escapeHtml(order.id)}" data-next-status="${targetStatus}">
              ${btnLabel}
            </button>
            ${!isRejectOpen ? `
              <button type="button" class="corner-secondary-btn is-reject corner-open-reject-btn" data-order-id="${escapeHtml(order.id)}">
                <i class="fa-solid fa-circle-xmark"></i> Report Out of Stock
              </button>
            ` : ''}
            ${rejectBoxHtml}
          </div>`;
      } else {
        actionHtml = `
          <div class="corner-done-pill">
            <i class="fa-solid fa-check-double"></i> ${isBringToSavera ? 'Handed Over to Savera Main' : 'Ready for Rider'}
          </div>`;
      }
    } else {
      const rejectReason = mySlot?.rejectionReason || order.cancellationReason || order.cancellation_reason || '';
      const isRejected = cStatus === 'rejected';
      actionHtml = `
        <div class="corner-terminal-pill ${isRejected ? 'is-rejected' : ''}">
          ${isRejected ? 'Rejected (Out of Stock)' : `Order ${escapeHtml(String(order.status || 'completed').replace(/_/g, ' '))}`}
          ${rejectReason ? `<div style="font-size:0.72rem; font-weight:600; margin-top:3px; opacity:0.85;">${escapeHtml(String(rejectReason))}</div>` : ''}
        </div>`;
    }

    const note = (
      order.kitchenNotes ||
      order.kitchen_notes ||
      order.notes ||
      order.customerNotes ||
      order.customer_notes ||
      order.addressDetails?.instructions ||
      order.address_details?.instructions ||
      ''
    ).trim();
    const noteHtml = note
      ? `<div style="font-size: 0.78rem; background: #FFFBEB; border: 1px solid #FDE68A; padding: 7px 10px; border-radius: 10px; color: #92400E;">
           <strong>Note:</strong> ${escapeHtml(note)}
         </div>`
      : '';

    const scopeLabel = order.orderScope === 'mixed' ? 'Mixed Order' : 'Corner-Only';

    return `
      <article class="corner-order-card ${isNew ? 'is-new' : ''}" data-order-card="${escapeHtml(order.id)}">
        <div class="corner-order-head">
          <div style="min-width: 0;">
            <div class="corner-order-id">${escapeHtml(order.id)}</div>
            <div class="corner-order-meta">${escapeHtml(createdStr)} &bull; ${escapeHtml(cStatus.replace(/_/g, ' ').toUpperCase())} &bull; ${scopeLabel}</div>
          </div>
          ${bagPinHtml}
        </div>

        <div class="corner-items-list">
          ${items.map(it => {
            const qty = Math.max(1, Number(it.quantity) || 1);
            const lineRate = (Number(it.cornerPrice ?? it.price) || 0) * qty;
            const spice = typeof it.spice === 'string' ? it.spice.trim() : '';
            const sauce = typeof it.sauce === 'string' ? it.sauce.trim() : '';
            const modsHtml = (spice || sauce) ? `
              <div class="corner-item-mods">
                ${spice ? `<span class="corner-item-mod-chip is-spice">🌶️ ${escapeHtml(spice)}</span>` : ''}
                ${sauce ? `<span class="corner-item-mod-chip is-sauce">🥣 ${escapeHtml(sauce)}</span>` : ''}
              </div>
            ` : '';
            const rawCombo = it.comboItems ?? it.combo_items;
            let comboParts = [];
            if (Array.isArray(rawCombo)) {
              comboParts = rawCombo.map(v => String(v || '').trim()).filter(Boolean);
            } else if (typeof rawCombo === 'string' && rawCombo.trim()) {
              try {
                const parsed = JSON.parse(rawCombo);
                if (Array.isArray(parsed)) comboParts = parsed.map(v => String(v || '').trim()).filter(Boolean);
              } catch {}
            }
            const comboHtml = comboParts.length > 0 ? `
              <div class="corner-item-combo">
                <span class="corner-item-combo-label">🍱 Combo (${comboParts.length})${qty > 1 ? ` ×${qty}` : ''}:</span>
                ${comboParts.map(p => `<span class="corner-item-combo-chip">${escapeHtml(p)}</span>`).join('')}
              </div>
            ` : '';
            return `
              <div class="corner-item-block">
                <div class="corner-item-row">
                  <span>${qty} &times; ${escapeHtml(it.name || 'Item')}</span>
                  <span>${formatINR(lineRate)}</span>
                </div>
                ${modsHtml}
                ${comboHtml}
              </div>`;
          }).join('')}
        </div>

        <div class="corner-order-total-box">
          <div class="corner-order-total-row">
            <span>Corner Rate Total</span>
            <span class="corner-order-total-val">${formatINR(fin.baseTotal)}</span>
          </div>
          ${fin.cornerDeduction > 0 ? `
            <div class="corner-order-deduct-note">
              <span>Coupon/Deal Share (Bearer)</span>
              <span>−${formatINR(fin.cornerDeduction)}</span>
            </div>
            <div class="corner-order-total-row" style="font-size: 0.84rem; padding-top: 2px; border-top: 1px dashed #E5DCCB;">
              <span>Net Corner Share</span>
              <span class="corner-order-total-val">${formatINR(fin.netShare)}</span>
            </div>
          ` : ''}
        </div>

        ${noteHtml}

        <div class="corner-handover-badge">
          <i class="fa-solid ${isBringToSavera ? 'fa-right-left' : 'fa-motorcycle'}"></i>
          <span>${escapeHtml(formatHandoverContext(order))}</span>
        </div>

        ${actionHtml}
      </article>`;
  }).join('');

  grid.querySelectorAll('.corner-prep-select[data-prep-order-id]').forEach(sel => {
    sel.addEventListener('change', () => {
      const key = normOrderKey(sel.getAttribute('data-prep-order-id'));
      if (key) {
        if (sel.value) selectedPrepMinsByOrder.set(key, Number(sel.value));
        else selectedPrepMinsByOrder.delete(key);
      }
    });
  });

  grid.querySelectorAll('.corner-open-reject-btn[data-order-id]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = normOrderKey(btn.getAttribute('data-order-id'));
      if (key) {
        openRejectBoxOrderIds.add(key);
        renderCornerOrders();
      }
    });
  });

  grid.querySelectorAll('.corner-cancel-reject-btn[data-order-id]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = normOrderKey(btn.getAttribute('data-order-id'));
      if (key) {
        openRejectBoxOrderIds.delete(key);
        renderCornerOrders();
      }
    });
  });

  grid.querySelectorAll('.corner-confirm-reject-btn[data-order-id]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const orderId = btn.getAttribute('data-order-id');
      const key = normOrderKey(orderId);
      if (!orderId) return;
      btn.disabled = true;
      const reasonSel = grid.querySelector(`.corner-reject-select[data-reject-reason-for="${CSS.escape ? CSS.escape(orderId) : orderId}"]`);
      const reason = reasonSel ? reasonSel.value : 'Item(s) out of stock at corner';
      try {
        await dataService.cornerOrderAction({
          cornerId: currentCornerId,
          orderId,
          cornerStatus: 'rejected',
          reason
        });
        openRejectBoxOrderIds.delete(key);
        const hasOtherUnacked = getScopedOrders().some(
          o => o && normOrderKey(o.id) !== key && !isOrderTerminalForCorner(o) && getOrderCornerStatus(o) === 'pending' && !isOrderAcked(o.id)
        );
        acknowledgeOrderAlarmLocallyAndNative([orderId], { stopNative: !hasOtherUnacked });
        if (!hasOtherUnacked) {
          stopAllCornerAlarms({ stopNative: true });
        }
        showToast(`Order ${orderId} rejected & Savera Kitchen alerted`);
        await refreshPortalState(true);
      } catch (err) {
        btn.disabled = false;
        showToast(err?.message || 'Could not reject order');
        checkCornerAlarm(getScopedOrders());
      }
    });
  });

  grid.querySelectorAll('.corner-action-btn[data-order-id]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const orderId = btn.getAttribute('data-order-id');
      const nextStatus = btn.getAttribute('data-next-status');
      if (!orderId || !nextStatus) return;
      btn.disabled = true;
      const key = normOrderKey(orderId);
      const prepSel = grid.querySelector(`.corner-prep-select[data-prep-order-id="${CSS.escape ? CSS.escape(orderId) : orderId}"]`);
      const prepVal = prepSel?.value ? Number(prepSel.value) : (selectedPrepMinsByOrder.get(key) || null);
      if (prepVal) selectedPrepMinsByOrder.set(key, prepVal);
      try {
        await dataService.cornerOrderAction({
          cornerId: currentCornerId,
          orderId,
          cornerStatus: nextStatus,
          ...(prepVal ? { prepMins: prepVal } : {})
        });
        openRejectBoxOrderIds.delete(key);
        const hasOtherUnacked = getScopedOrders().some(
          o => o && normOrderKey(o.id) !== key && !isOrderTerminalForCorner(o) && getOrderCornerStatus(o) === 'pending' && !isOrderAcked(o.id)
        );
        acknowledgeOrderAlarmLocallyAndNative([orderId], { stopNative: !hasOtherUnacked });
        if (!hasOtherUnacked) {
          stopAllCornerAlarms({ stopNative: true });
        }
        showToast(`Order ${orderId} updated to ${nextStatus.replace(/_/g, ' ')}`);
        await refreshPortalState(true);
      } catch (err) {
        btn.disabled = false;
        showToast(err?.message || 'Could not update order status');
        checkCornerAlarm(getScopedOrders());
      }
    });
  });
}

function renderCornerMenu() {
  const grid = document.getElementById('corner-menu-grid');
  const allCountEl = document.getElementById('corner-menu-count-all');
  const inCountEl = document.getElementById('corner-menu-count-in');
  const outCountEl = document.getElementById('corner-menu-count-out');
  const oosBadgeEl = document.getElementById('corner-oos-count');

  const allDishes = Array.isArray(cornerDishes) ? cornerDishes : [];
  const inStockList = allDishes.filter(d => (d.inStock ?? d.in_stock ?? d.available) !== false);
  const outStockList = allDishes.filter(d => (d.inStock ?? d.in_stock ?? d.available) === false);

  if (allCountEl) allCountEl.textContent = `(${allDishes.length})`;
  if (inCountEl) inCountEl.textContent = `(${inStockList.length})`;
  if (outCountEl) outCountEl.textContent = `(${outStockList.length})`;
  if (oosBadgeEl) {
    oosBadgeEl.textContent = String(outStockList.length);
    oosBadgeEl.style.display = outStockList.length > 0 ? 'inline-flex' : 'none';
  }

  if (!grid) return;

  if (allDishes.length === 0) {
    grid.innerHTML = `
      <div class="corner-empty">
        <i class="fa-solid fa-utensils" style="font-size: 1.6rem; margin-bottom: 8px; opacity: 0.6;"></i>
        <div style="font-weight: 800;">No dishes assigned to your corner yet</div>
        <div style="font-size: 0.8rem; margin-top: 4px;">Savera Main Kitchen adds &amp; manages your corner menu items.</div>
      </div>`;
    return;
  }

  const query = menuSearchQuery.trim().toLowerCase();
  const filteredDishes = allDishes.filter(dish => {
    const isAvailable = (dish.inStock ?? dish.in_stock ?? dish.available) !== false;
    if (currentMenuStockFilter === 'in' && !isAvailable) return false;
    if (currentMenuStockFilter === 'out' && isAvailable) return false;
    if (query && !String(dish.name || '').toLowerCase().includes(query)) return false;
    return true;
  });

  if (filteredDishes.length === 0) {
    grid.innerHTML = `
      <div class="corner-empty">
        <i class="fa-solid fa-magnifying-glass" style="font-size: 1.4rem; margin-bottom: 8px; opacity: 0.6;"></i>
        <div style="font-weight: 800;">No matching dishes found</div>
        <div style="font-size: 0.8rem; margin-top: 4px;">Try clearing your search or switching stock filter.</div>
      </div>`;
    return;
  }

  const catMap = new Map();
  (cornerCategories || []).forEach(c => {
    if (c?.id) catMap.set(c.id, c.name);
    if (c?.slug) catMap.set(c.slug, c.name);
  });

  grid.innerHTML = filteredDishes.map(dish => {
    const portions = (dish.portionVariants && dish.portionVariants.enabled && Array.isArray(dish.portionVariants.portions) && dish.portionVariants.portions.length > 0)
      ? dish.portionVariants.portions
      : null;
    const rawDishStock = (dish.inStock ?? dish.in_stock ?? dish.available) !== false;
    const isAvailable = portions
      ? (rawDishStock && portions.some(p => p && p.inStock !== false))
      : rawDishStock;
    const stockMode = String(dish.stockOutMode || dish.stock_out_mode || (isAvailable ? 'in_stock' : 'manual'));
    const safeImg = sanitizeUrl(dish.image || '');
    const imgUrl = (safeImg && safeImg !== '#') ? safeImg : '/biryani-plate-1.png';
    const catName = catMap.get(dish.category) || 'Specials';
    const rateLabelHtml = portions
      ? `Corner Rate: ${portions.map(p => `${escapeHtml(p.label || (p.key === 'half' ? 'Half' : 'Full'))} ${formatINR(p.cornerPrice ?? p.price)}`).join(' &bull; ')}`
      : `Corner Rate: ${formatINR(dish.price)}`;

    let stockBadge = `<span style="background: #ECFDF5; border: 1px solid #A7F3D0; color: #065F46; padding: 3px 8px; border-radius: 9999px; font-size: 0.7rem; font-weight: 800;">In Stock</span>`;
    if (!isAvailable) {
      stockBadge = stockMode === 'today'
        ? `<span style="background: #FEF3C7; border: 1px solid #FCD34D; color: #92400E; padding: 3px 8px; border-radius: 9999px; font-size: 0.7rem; font-weight: 800;">Out Today (Auto-On 1 AM)</span>`
        : `<span style="background: #FEE2E2; border: 1px solid #FCA5A5; color: #991B1B; padding: 3px 8px; border-radius: 9999px; font-size: 0.7rem; font-weight: 800;">Out Until Pressed On</span>`;
    }

    const portionTogglesHtml = portions ? `
      <div class="corner-portion-toggles">
        ${portions.map(p => {
          const pOn = Boolean(rawDishStock && p.inStock !== false);
          const pLabel = escapeHtml(p.label || (p.key === 'half' ? 'Half' : 'Full'));
          return `
            <button type="button" class="corner-portion-toggle-btn ${pOn ? 'is-on' : 'is-out'}"
              data-dish-id="${escapeHtml(dish.id)}"
              data-portion-key="${escapeHtml(p.key)}"
              data-portion-on="${pOn ? '1' : '0'}"
              title="Tap to mark ${pLabel} ${pOn ? 'Out of Stock' : 'In Stock'}">
              <i class="fa-solid ${pOn ? 'fa-circle-check' : 'fa-circle-xmark'}"></i>
              <span>${pLabel}: ${pOn ? 'In Stock' : 'Out'}</span>
            </button>`;
        }).join('')}
      </div>` : '';

    return `
      <article class="corner-dish-card ${isAvailable ? '' : 'is-out'}" data-dish-id="${escapeHtml(dish.id)}">
        <div class="corner-dish-head">
          <img class="corner-dish-img" src="${escapeHtml(imgUrl)}" alt="${escapeHtml(dish.name || 'Dish')}" loading="lazy">
          <div style="flex: 1; min-width: 0;">
            <div style="font-weight: 800; font-size: 0.94rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(dish.name || '')}</div>
            <div style="font-size: 0.74rem; color: var(--fb-ink-muted); font-weight: 600;">${escapeHtml(catName)}</div>
            <div style="display: flex; align-items: center; gap: 6px; margin-top: 5px; flex-wrap: wrap;">
              <span style="font-weight: 800; color: var(--fb-charcoal); font-size: 0.86rem;">${rateLabelHtml}</span>
              ${stockBadge}
            </div>
          </div>
        </div>
        ${portionTogglesHtml}
        <div class="corner-stock-actions">
          ${!isAvailable ? `
            <button type="button" class="corner-stock-btn btn-stock-on" data-dish-id="${escapeHtml(dish.id)}" data-stock-mode="on">
              <i class="fa-solid fa-check"></i> Turn Stock On
            </button>
          ` : ''}
          <button type="button" class="corner-stock-btn btn-out-today" data-dish-id="${escapeHtml(dish.id)}" data-stock-mode="today" ${!isAvailable && stockMode === 'today' ? 'disabled' : ''}>
            <i class="fa-solid fa-moon"></i> Out for Today
          </button>
          <button type="button" class="corner-stock-btn btn-out-manual" data-dish-id="${escapeHtml(dish.id)}" data-stock-mode="manual" ${!isAvailable && stockMode === 'manual' ? 'disabled' : ''}>
            <i class="fa-solid fa-hand"></i> Out Until Pressed On
          </button>
        </div>
      </article>`;
  }).join('');

  grid.querySelectorAll('.corner-portion-toggle-btn[data-dish-id][data-portion-key]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const dishId = btn.getAttribute('data-dish-id');
      const portionKey = btn.getAttribute('data-portion-key');
      const isOnNow = btn.getAttribute('data-portion-on') === '1';
      if (!dishId || !portionKey) return;
      btn.disabled = true;
      const nextMode = isOnNow ? 'today' : 'on';
      try {
        await dataService.toggleCornerDishStock(currentCornerId, dishId, nextMode, portionKey);
        showToast(`${portionKey === 'half' ? 'Half' : 'Full'} marked ${isOnNow ? 'Out of Stock' : 'In Stock'}!`);
        await refreshPortalState(false);
      } catch (err) {
        btn.disabled = false;
        showToast(err?.message || 'Failed to update portion stock');
      }
    });
  });

  grid.querySelectorAll('.corner-stock-btn[data-dish-id]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const dishId = btn.getAttribute('data-dish-id');
      const mode = btn.getAttribute('data-stock-mode');
      if (!dishId || !mode) return;
      btn.disabled = true;
      try {
        await dataService.toggleCornerDishStock(currentCornerId, dishId, mode);
        const msg = mode === 'on'
          ? 'Item marked In Stock!'
          : (mode === 'today' ? 'Marked Out for Today (auto-restocks at 1 AM IST)' : 'Marked Out Until Pressed On');
        showToast(msg);
        await refreshPortalState(false);
      } catch (err) {
        btn.disabled = false;
        showToast(err?.message || 'Failed to update stock status');
      }
    });
  });
}

function resolveEffectiveCornerLedger() {
  const corner = currentCorner || {};
  const dailyRate = Math.max(0, Number(currentCornerLedger?.dailySoftwareFeeRate ?? corner.defaultSoftwareFee ?? 0) || 0);
  if (currentCornerLedger && typeof currentCornerLedger === 'object') {
    return {
      ...currentCornerLedger,
      unsettledCustomerDiscount: Math.max(0, Number(currentCornerLedger.unsettledCustomerDiscount) || 0),
      dailySoftwareFeeRate: dailyRate
    };
  }

  // Fallback local calculation from synced delivered orders if offline/before first ledger response
  const scoped = getScopedOrders();
  const delivered = scoped.filter(o => String(o.status || '').toLowerCase() === 'delivered');
  const cid = String(currentCornerId || '').trim().toLowerCase();
  const unsettledDaysSet = new Set();
  let unsettledCount = 0;
  let unsettledItems = 0;
  let unsettledGross = 0;
  let unsettledCustomerDisc = 0;
  let unsettledDed = 0;
  let unsettledNetShare = 0;

  for (const o of delivered) {
    const fin = getCornerOrderFinancials(o);
    if (!fin.settledPayoutId) {
      const acct = o?.cornerAccounting?.[cid] || null;
      const promoDisc = Number(o?.cornerPromoDiscount ?? o?.corner_promo_discount ?? acct?.promoDiscount ?? 0) || 0;
      const dealDisc = Number(o?.cornerDealDiscount ?? o?.corner_deal_discount ?? acct?.dealDiscount ?? 0) || 0;
      const orderCustDisc = Math.max(fin.cornerDeduction, Math.max(0, promoDisc + dealDisc));

      unsettledCount += 1;
      unsettledItems += fin.items.reduce((s, it) => s + Math.max(1, Number(it.quantity) || 1), 0);
      unsettledGross += fin.baseTotal;
      unsettledCustomerDisc += orderCustDisc;
      unsettledDed += fin.cornerDeduction;
      unsettledNetShare += fin.netShare;
      unsettledDaysSet.add(getOperationalDayKey(o.createdAt || Date.now()));
    }
  }
  const dayCount = unsettledDaysSet.size;
  const swFee = unsettledCount > 0 ? Math.round(dailyRate * dayCount * 100) / 100 : 0;
  const netPayable = Math.max(0, Math.round((unsettledNetShare - swFee) * 100) / 100);
  return {
    deliveredOrderCount: delivered.length,
    unsettledOrderCount: unsettledCount,
    unsettledItemCount: unsettledItems,
    unsettledGrossSales: unsettledGross,
    unsettledCustomerDiscount: unsettledCustomerDisc,
    unsettledCouponDeduction: unsettledDed,
    unsettledNetCornerShare: unsettledNetShare,
    dailySoftwareFeeRate: dailyRate,
    calculatedDailySoftwareFee: swFee,
    unsettledDayCount: dayCount,
    chargeableSoftwareFeeDayCount: dayCount,
    unsettledNetPayable: netPayable,
    totalPaidOut: 0,
    payoutHistory: []
  };
}

function renderCalculatedBreakdown(ledger) {
  const corner = currentCorner || {};
  const rules = currentStoreRules || sanitizeStoreRulesForCorner({});
  const effectiveLedger = ledger || resolveEffectiveCornerLedger();

  const baseSubtotal = Math.max(0, Number(effectiveLedger.unsettledGrossSales) || 0);
  const customerDiscount = Math.max(0, Number(effectiveLedger.unsettledCustomerDiscount) || 0);
  const cornerDeduction = Math.max(0, Number(effectiveLedger.unsettledCouponDeduction) || 0);
  const netBeforeSoftware = Math.max(
    0,
    Number(effectiveLedger.unsettledNetCornerShare ?? Math.max(0, baseSubtotal - cornerDeduction)) || 0
  );
  const dailyRate = Math.max(0, Number(effectiveLedger.dailySoftwareFeeRate ?? corner.defaultSoftwareFee ?? 0) || 0);
  const chargeableDays = Math.max(0, Number(effectiveLedger.chargeableSoftwareFeeDayCount) || 0);
  const softwareFee = Math.max(0, Number(effectiveLedger.calculatedDailySoftwareFee) || 0);
  const netPayout = Math.max(0, Number(effectiveLedger.unsettledNetPayable) || 0);
  const saveraAbsorbed = Math.max(0, customerDiscount - cornerDeduction);

  const outBase = document.getElementById('calc-out-base');
  const outCustDisc = document.getElementById('calc-out-cust-disc');
  const outBearerTag = document.getElementById('calc-out-bearer-tag');
  const outCornerDeduct = document.getElementById('calc-out-corner-deduct');
  const outBeforeSw = document.getElementById('calc-out-before-sw');
  const outSwFormula = document.getElementById('calc-out-sw-formula');
  const outSwFee = document.getElementById('calc-out-sw-fee');
  const outNetPayout = document.getElementById('calc-out-net-payout');
  const outNetNote = document.getElementById('calc-out-net-note');
  const outDelivFee = document.getElementById('calc-out-delivery-fee');
  const outDelivFormula = document.getElementById('calc-out-delivery-formula');
  const outRoute = document.getElementById('calc-out-route');

  if (outBase) outBase.textContent = formatINR(baseSubtotal);
  if (outCustDisc) {
    outCustDisc.textContent = customerDiscount > 0 ? `−${formatINR(customerDiscount)}` : '₹0';
  }
  if (outBearerTag) {
    outBearerTag.textContent = `(${describeBearerMode(corner.couponBearerMode)})`;
  }
  if (outCornerDeduct) {
    outCornerDeduct.textContent = cornerDeduction > 0 ? `−${formatINR(cornerDeduction)}` : '₹0';
  }
  if (outBeforeSw) outBeforeSw.textContent = formatINR(netBeforeSoftware);
  if (outSwFormula) {
    outSwFormula.textContent = `(${formatINR(dailyRate)}/day × ${chargeableDays}d)`;
  }
  if (outSwFee) {
    outSwFee.textContent = softwareFee > 0 ? `−${formatINR(softwareFee)}` : '₹0';
  }
  if (outNetPayout) outNetPayout.textContent = formatINR(netPayout);
  if (outNetNote) {
    const unsettledOrders = Math.max(0, Number(effectiveLedger.unsettledOrderCount) || 0);
    const noteParts = [];
    if (unsettledOrders > 0) {
      noteParts.push(`${unsettledOrders} unsettled delivered order${unsettledOrders === 1 ? '' : 's'}`);
    }
    if (saveraAbsorbed > 0) {
      noteParts.push(`Savera absorbs ${formatINR(saveraAbsorbed)} of customer discount`);
    }
    outNetNote.textContent = noteParts.length > 0
      ? `${noteParts.join(' • ')} • Paid directly to you in manual Owner settlement`
      : 'Paid directly to you in manual Owner settlement';
  }

  // Delivery Charge & Dispatch Route derived strictly from active Kitchen & Owner rules
  const delivMode = String(corner.cornerOnlyDeliveryMode || 'free');
  const payoutCfg = rules.payoutConfig || {};
  let delivBadge = 'FREE (₹0)';
  let delivFormula = 'Free Delivery (₹0)';
  if (delivMode === 'fixed') {
    const fixedFee = Math.max(0, Math.round(Number(corner.cornerOnlyDeliveryFee) || 0));
    delivBadge = fixedFee === 0 ? 'FREE (₹0)' : formatINR(fixedFee);
    delivFormula = fixedFee === 0
      ? 'Free Delivery (₹0)'
      : `Fixed Corner-Only Fee: ${formatINR(fixedFee)}`;
  } else if (delivMode === 'rider_distance') {
    if (payoutCfg.activeMethod === 'flat_linear') {
      const rate = Number(payoutCfg.flatLinear?.ratePerKm ?? 30);
      delivBadge = `${formatINR(rate)}/km`;
      delivFormula = `Flat Distance Formula: ${formatINR(rate)}/km from Corner GPS`;
    } else {
      const tier = payoutCfg.activeMethod === 'tiered_milestone'
        ? (payoutCfg.tieredMilestone || {})
        : (payoutCfg.tieredStandard || {});
      const basePay = Number(tier.basePay ?? 25);
      const baseKm = Number(tier.baseKm ?? 1.0);
      const extraKmRate = Number(tier.extraKmRate ?? 10);
      delivBadge = `From ${formatINR(basePay)}`;
      delivFormula = `Tiered: ${formatINR(basePay)} first ${baseKm} km + ${formatINR(extraKmRate)}/km (from Corner GPS)`;
    }
  }
  if (outDelivFee) outDelivFee.textContent = delivBadge;
  if (outDelivFormula) outDelivFormula.textContent = delivFormula;

  if (outRoute) {
    const handoverMode = String(corner.handoverMode || 'auto');
    const isBringToSavera = handoverMode === 'always_savera';
    const routeLabel = isBringToSavera
      ? 'Bring & Hand Over to Savera Main Kitchen Lobby'
      : 'Rider Direct Pickup from Your Corner Shop';
    outRoute.innerHTML = `<i class="fa-solid ${isBringToSavera ? 'fa-right-left' : 'fa-motorcycle'}"></i> Dispatch Route: ${escapeHtml(routeLabel)}`;
  }
}

function renderCornerRulesGrid() {
  const grid = document.getElementById('corner-rules-grid');
  if (!grid) return;
  const corner = currentCorner || {};
  const rules = currentStoreRules || sanitizeStoreRulesForCorner({});

  const dailySwRate = Math.max(0, Number(corner.defaultSoftwareFee) || 0);

  // Delivery rule label
  const delivMode = String(corner.cornerOnlyDeliveryMode || 'free');
  const payoutCfg = rules.payoutConfig || {};
  let delivTitle = 'Free Delivery (₹0)';
  let delivDesc = 'Corner-only orders ship free to customers.';
  if (delivMode === 'fixed') {
    delivTitle = `Fixed ${formatINR(corner.cornerOnlyDeliveryFee || 0)} Fee`;
    delivDesc = `Flat ${formatINR(corner.cornerOnlyDeliveryFee || 0)} charged to customers on Corner-only orders.`;
  } else if (delivMode === 'rider_distance') {
    if (payoutCfg.activeMethod === 'flat_linear') {
      const rate = payoutCfg.flatLinear?.ratePerKm ?? 30;
      delivTitle = `Distance Rate (₹${rate}/km)`;
      delivDesc = `Calculated from your Corner GPS pin using Owner's Flat Linear Rider formula (₹${rate}/km).`;
    } else {
      const tier = payoutCfg.activeMethod === 'tiered_milestone' ? (payoutCfg.tieredMilestone || {}) : (payoutCfg.tieredStandard || {});
      delivTitle = `Tiered Distance (₹${tier.basePay ?? 25} base)`;
      delivDesc = `From Corner GPS: ₹${tier.basePay ?? 25} for first ${tier.baseKm ?? 1} km + ₹${tier.extraKmRate ?? 10}/km extra (Owner formula).`;
    }
  }
  const mixedDelivNote = rules.freeDeliveryEnabled !== false
    ? `Mixed w/ Savera: Free at ${formatINR(rules.freeDeliveryThreshold ?? 250)}+, else ${formatINR(rules.deliveryFeeStandard ?? 40)}${Number(rules.deliveryExtraPerKmFee) > 0 ? ` (+₹${rules.deliveryExtraPerKmFee}/km beyond ${rules.deliveryBaseRadiusKm ?? rules.deliveryRadiusKm ?? 7} km)` : ''}.`
    : `Mixed w/ Savera: ${formatINR(rules.deliveryFeeStandard ?? 40)} standard fee${Number(rules.deliveryExtraPerKmFee) > 0 ? ` (+₹${rules.deliveryExtraPerKmFee}/km beyond ${rules.deliveryBaseRadiusKm ?? rules.deliveryRadiusKm ?? 7} km)` : ''}.`;

  // Effective Corner-only Dual-Dot & COD Distance limits (Custom or Inherited from Kitchen)
  const hasCustomDist = Boolean(corner.customDeliveryRulesEnabled);
  const effMaxKm = hasCustomDist ? (Number(corner.deliveryMaxRadiusKm) || Number(rules.deliveryRadiusKm) || 7) : (Number(rules.deliveryRadiusKm) || 7);
  const effBaseKm = hasCustomDist ? Math.min(effMaxKm, Number(corner.deliveryBaseRadiusKm) || effMaxKm) : Math.min(effMaxKm, Number(rules.deliveryBaseRadiusKm) || effMaxKm);
  const effExtraRate = hasCustomDist ? (Number(corner.deliveryExtraPerKmFee) || 0) : (Number(rules.deliveryExtraPerKmFee) || 0);
  const effCodOn = hasCustomDist ? Boolean(corner.codDistanceLimitEnabled) : Boolean(rules.codDistanceLimitEnabled);
  const effCodMaxKm = hasCustomDist ? (Number(corner.codMaxDistanceKm) || 3) : (Number(rules.codMaxDistanceKm) || 3);
  const cornerDistBadge = (effExtraRate > 0 && effMaxKm > effBaseKm)
    ? `${effBaseKm}–${effMaxKm} km (+₹${effExtraRate}/km)`
    : `${effMaxKm} km Zone`;
  const cornerZoneRuleNote = delivMode === 'rider_distance'
    ? `${hasCustomDist ? 'Custom Corner' : 'Kitchen-Inherited'} limit: ${effMaxKm} km${effCodOn ? ` • COD ≤ ${effCodMaxKm} km` : ' • COD all zones'}.`
    : `${hasCustomDist ? 'Custom Corner' : 'Kitchen-Inherited'} range: 0–${effBaseKm} km base${effExtraRate > 0 && effMaxKm > effBaseKm ? `, ${effBaseKm}–${effMaxKm} km +₹${effExtraRate}/km` : ''}, max ${effMaxKm} km${effCodOn ? ` • COD ≤ ${effCodMaxKm} km` : ''}.`;

  // Handover rule
  const handoverMode = String(corner.handoverMode || 'auto');
  const handoverTitle = handoverMode === 'always_savera'
    ? 'Always Bring to Savera Main'
    : (handoverMode === 'always_direct' ? 'Always Rider Direct Pickup' : 'Auto Smart Dispatch');
  const multiModeLabel = rules.multiCornerPickupMode === 'rider_direct'
    ? 'Rider Visits Corners Directly'
    : 'Corners Bring to Savera Main';

  // Coupons rule
  const couponsMaster = rules.cornersCouponsMasterEnabled !== false;
  const promoOn = Boolean(corner.promoAllowed && couponsMaster);
  const promoCaps = [];
  if (corner.promoMaxPercent) promoCaps.push(`${corner.promoMaxPercent}% cap`);
  if (corner.promoMaxAmount) promoCaps.push(`${formatINR(corner.promoMaxAmount)} cap`);

  // Dynamic deals rule
  const dealsMaster = rules.cornersDynamicPricingMasterEnabled !== false;
  const dealsOn = Boolean(corner.dynamicPricingEnabled && dealsMaster);
  const dealMin = corner.dynamicPricingMinOrder ?? rules.unlockedDealsMinOrder ?? 299;
  const dealPct = corner.dynamicPricingDiscountPct ?? rules.unlockedDealsDiscountPct ?? 15;

  // GPS distance from Savera Main
  const hasGps = Number.isFinite(Number(corner.lat)) && Number.isFinite(Number(corner.lng));
  const distFromSavera = hasGps
    ? computeRoadDistanceKm(RESTAURANT_ANCHOR.lat, RESTAURANT_ANCHOR.lng, corner.lat, corner.lng)
    : null;

  grid.innerHTML = `
    <article class="corner-rule-card">
      <div class="crc-head">
        <span class="crc-title"><i class="fa-solid fa-laptop-code"></i> Daily Software Cost</span>
        <span class="crc-badge ${dailySwRate > 0 ? 'is-info' : 'is-on'}">${dailySwRate > 0 ? `${formatINR(dailySwRate)}/day` : '₹0 / Free'}</span>
      </div>
      <div class="crc-val">${formatINR(dailySwRate)} per active day</div>
      <div class="crc-desc">Charged once per operational day (1:00 AM IST cutoff) that has delivered orders. Never double-charged on the same day.</div>
    </article>

    <article class="corner-rule-card">
      <div class="crc-head">
        <span class="crc-title"><i class="fa-solid fa-truck-fast"></i> Delivery Formula</span>
        <span class="crc-badge is-info">${escapeHtml(delivMode.replace(/_/g, ' ').toUpperCase())}</span>
      </div>
      <div class="crc-val">${escapeHtml(delivTitle)}</div>
      <div class="crc-desc">${escapeHtml(delivDesc)} ${escapeHtml(mixedDelivNote)}</div>
    </article>

    <article class="corner-rule-card">
      <div class="crc-head">
        <span class="crc-title"><i class="fa-solid fa-right-left"></i> Dispatch &amp; Handover</span>
        <span class="crc-badge is-info">${escapeHtml(handoverMode.toUpperCase())}</span>
      </div>
      <div class="crc-val">${escapeHtml(handoverTitle)}</div>
      <div class="crc-desc">Mixed w/ Main Kitchen goes to Savera Lobby unless set Always Direct. Multi-Corner setting: <strong>${escapeHtml(multiModeLabel)}</strong>.</div>
    </article>

    <article class="corner-rule-card">
      <div class="crc-head">
        <span class="crc-title"><i class="fa-solid fa-ticket"></i> Promo Coupons &amp; Bearer</span>
        <span class="crc-badge ${promoOn ? 'is-on' : 'is-off'}">${promoOn ? 'Active' : (!couponsMaster ? 'Owner Paused' : 'Disabled')}</span>
      </div>
      <div class="crc-val">${escapeHtml(describeBearerMode(corner.couponBearerMode))}</div>
      <div class="crc-desc">${promoOn ? `Code: <strong>${escapeHtml(corner.promoCode || rules.offerCode || 'Store Promo')}</strong>${promoCaps.length ? ` (${escapeHtml(promoCaps.join(', '))})` : ''}.` : 'Coupons do not apply to your items right now.'}</div>
    </article>

    <article class="corner-rule-card">
      <div class="crc-head">
        <span class="crc-title"><i class="fa-solid fa-bolt"></i> Dynamic Deals</span>
        <span class="crc-badge ${dealsOn ? 'is-on' : 'is-off'}">${dealsOn ? 'Active' : (!dealsMaster ? 'Owner Paused' : 'Disabled')}</span>
      </div>
      <div class="crc-val">${dealsOn ? `${dealPct}% OFF on ${formatINR(dealMin)}+` : 'No Auto Deal'}</div>
      <div class="crc-desc">${dealsOn ? `Unlocked automatically when your corner cart subtotal hits ${formatINR(dealMin)}. Follows ${escapeHtml(describeBearerMode(corner.couponBearerMode))}.` : 'Automatic threshold discounts are turned off.'}</div>
    </article>

    <article class="corner-rule-card">
      <div class="crc-head">
        <span class="crc-title"><i class="fa-solid fa-location-dot"></i> Corner GPS &amp; Zone</span>
        <span class="crc-badge is-on">${escapeHtml(cornerDistBadge)}</span>
      </div>
      <div class="crc-val">${distFromSavera !== null ? `${distFromSavera < 1 ? `${Math.round(distFromSavera * 1000)}m` : `${distFromSavera.toFixed(1)} km`} from Savera` : 'At Savera Main Anchor'}</div>
      <div class="crc-desc">${escapeHtml(cornerZoneRuleNote)} ${escapeHtml(corner.addressLabel || 'Riders navigate to this pin for direct pickup.')}</div>
    </article>
  `;
}

function renderCornerLedgerLists(ledger) {
  const ordersPanel = document.getElementById('corner-ledger-orders-panel');
  const payoutsPanel = document.getElementById('corner-ledger-payouts-panel');
  const ordersCountEl = document.getElementById('corner-ledger-orders-count');
  const payoutsCountEl = document.getElementById('corner-ledger-payouts-count');

  const deliveredOrders = getScopedOrders().filter(o => String(o.status || '').toLowerCase() === 'delivered');
  const payoutHistory = Array.isArray(ledger?.payoutHistory) ? ledger.payoutHistory : [];

  if (ordersCountEl) ordersCountEl.textContent = `(${deliveredOrders.length})`;
  if (payoutsCountEl) payoutsCountEl.textContent = `(${payoutHistory.length})`;

  if (ordersPanel) {
    if (deliveredOrders.length === 0) {
      ordersPanel.innerHTML = `<div class="corner-empty"><div style="font-weight:800;">No delivered orders yet</div><div style="font-size:0.78rem; margin-top:4px;">Delivered orders appear here with exact base &amp; net share math.</div></div>`;
    } else {
      ordersPanel.innerHTML = deliveredOrders.slice(0, 40).map(order => {
        const fin = getCornerOrderFinancials(order);
        const dtStr = order.createdAt
          ? new Date(order.createdAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
          : '--';
        const opDay = getOperationalDayKey(order.createdAt || Date.now());
        const isSettled = Boolean(fin.settledPayoutId);
        return `
          <article class="corner-ledger-card">
            <div class="clc-head">
              <div>
                <div class="corner-order-id">${escapeHtml(order.id)}</div>
                <div class="corner-order-meta">${escapeHtml(dtStr)} &bull; Day ${escapeHtml(opDay)}</div>
              </div>
              <span class="clc-badge ${isSettled ? 'is-paid' : 'is-pending'}">
                ${isSettled ? '<i class="fa-solid fa-check-double"></i> Settled' : '<i class="fa-regular fa-clock"></i> Pending Payout'}
              </span>
            </div>
            <div class="clc-math">
              <div class="clc-row">
                <span>Corner Base (${fin.items.reduce((s, it) => s + Math.max(1, Number(it.quantity) || 1), 0)} items)</span>
                <strong class="corner-ledger-amt">${formatINR(fin.baseTotal)}</strong>
              </div>
              ${fin.cornerDeduction > 0 ? `
                <div class="clc-row" style="color: #DC2626;">
                  <span>Coupon/Deal Share</span>
                  <strong class="corner-ledger-amt">−${formatINR(fin.cornerDeduction)}</strong>
                </div>
              ` : ''}
              <div class="clc-row" style="font-weight: 800; color: #059669; border-top: 1px dashed #EFE6D5; padding-top: 4px;">
                <span>Your Net Share</span>
                <strong class="corner-ledger-amt">${formatINR(fin.netShare)}</strong>
              </div>
            </div>
          </article>`;
      }).join('');
    }
  }

  if (payoutsPanel) {
    if (payoutHistory.length === 0) {
      payoutsPanel.innerHTML = `<div class="corner-empty"><div style="font-weight:800;">No payouts recorded yet</div><div style="font-size:0.78rem; margin-top:4px;">When the Owner settles your balance, receipts appear here with software fee deductions.</div></div>`;
    } else {
      payoutsPanel.innerHTML = payoutHistory.slice(0, 40).map(p => {
        const dtStr = p.paid_at ? new Date(p.paid_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '--';
        return `
          <article class="corner-ledger-card">
            <div class="clc-head">
              <div>
                <strong style="font-size: 0.9rem; color: var(--fb-charcoal);">${escapeHtml(dtStr)}</strong>
                <div class="corner-order-meta">${Number(p.order_count) || 0} orders &bull; ${Number(p.item_count) || 0} items &bull; ${escapeHtml(String(p.payment_method || 'manual').toUpperCase())}</div>
              </div>
              <span class="clc-badge is-paid"><i class="fa-solid fa-circle-check"></i> Paid</span>
            </div>
            <div class="clc-math">
              <div class="clc-row">
                <span>Corner Gross Sales</span>
                <strong class="corner-ledger-amt">${formatINR(p.corner_gross_sales)}</strong>
              </div>
              ${Number(p.coupon_deduction) > 0 ? `
                <div class="clc-row" style="color: #DC2626;">
                  <span>Coupon Share Deducted</span>
                  <strong class="corner-ledger-amt">−${formatINR(p.coupon_deduction)}</strong>
                </div>
              ` : ''}
              <div class="clc-row">
                <span>Corner Share Before Fee</span>
                <strong class="corner-ledger-amt">${formatINR(p.net_corner_share)}</strong>
              </div>
              <div class="clc-row" style="color: #DC2626;">
                <span>Daily Software Cost Deducted</span>
                <strong class="corner-ledger-amt">−${formatINR(p.software_fee)}</strong>
              </div>
              <div class="clc-row" style="font-weight: 800; color: #065F46; background: #ECFDF5; padding: 6px 8px; border-radius: 8px; margin-top: 2px;">
                <span>Net Paid to You</span>
                <strong class="corner-ledger-amt">${formatINR(p.net_paid)}</strong>
              </div>
              ${p.notes ? `<div style="font-size: 0.72rem; color: var(--fb-ink-muted); margin-top: 2px;"><strong>Ref:</strong> ${escapeHtml(p.notes)}</div>` : ''}
            </div>
          </article>`;
      }).join('');
    }
  }
}

function renderCornerPaymentsView() {
  const ledger = resolveEffectiveCornerLedger();
  const activeOrders = getScopedOrders().filter(o => !isOrderTerminalForCorner(o));
  const inFlightValue = activeOrders.reduce((s, o) => s + getCornerOrderFinancials(o).netShare, 0);

  const dueText = formatINR(ledger.unsettledNetPayable);
  const opsDueEl = document.getElementById('corner-ops-due-val');
  const tabDueBadge = document.getElementById('corner-payments-due-badge');
  if (opsDueEl) opsDueEl.textContent = dueText;
  if (tabDueBadge) {
    tabDueBadge.textContent = dueText;
    tabDueBadge.style.display = ledger.unsettledNetPayable > 0 ? 'inline-flex' : 'none';
  }

  const heroDueEl = document.getElementById('corner-pay-net-due');
  const heroSubEl = document.getElementById('corner-pay-hero-sub');
  const heroBaseEl = document.getElementById('corner-pay-base');
  const heroCouponEl = document.getElementById('corner-pay-coupon');
  const heroSwLabelEl = document.getElementById('corner-pay-software-label');
  const heroSwEl = document.getElementById('corner-pay-software');

  if (heroDueEl) heroDueEl.textContent = dueText;
  if (heroSubEl) {
    heroSubEl.textContent = ledger.unsettledOrderCount > 0
      ? `${ledger.unsettledOrderCount} unsettled delivered order${ledger.unsettledOrderCount === 1 ? '' : 's'} across ${ledger.chargeableSoftwareFeeDayCount} chargeable day${ledger.chargeableSoftwareFeeDayCount === 1 ? '' : 's'}`
      : 'All delivered orders settled • New orders accumulate here';
  }
  if (heroBaseEl) heroBaseEl.textContent = formatINR(ledger.unsettledGrossSales);
  if (heroCouponEl) heroCouponEl.textContent = ledger.unsettledCouponDeduction > 0 ? `−${formatINR(ledger.unsettledCouponDeduction)}` : '₹0';
  if (heroSwLabelEl) {
    heroSwLabelEl.textContent = `Software (${formatINR(ledger.dailySoftwareFeeRate)}×${ledger.chargeableSoftwareFeeDayCount}d)`;
  }
  if (heroSwEl) heroSwEl.textContent = ledger.calculatedDailySoftwareFee > 0 ? `−${formatINR(ledger.calculatedDailySoftwareFee)}` : '₹0';

  const kpiOrdersEl = document.getElementById('corner-kpi-unsettled-orders');
  const kpiItemsEl = document.getElementById('corner-kpi-unsettled-items');
  const kpiInflightEl = document.getElementById('corner-kpi-inflight');
  const kpiInflightCntEl = document.getElementById('corner-kpi-inflight-count');
  const kpiSwRateEl = document.getElementById('corner-kpi-software-rate');
  const kpiSwNoteEl = document.getElementById('corner-kpi-software-note');
  const kpiPaidTotalEl = document.getElementById('corner-kpi-paid-total');
  const kpiPaidCntEl = document.getElementById('corner-kpi-paid-count');

  if (kpiOrdersEl) kpiOrdersEl.textContent = `${ledger.unsettledOrderCount} order${ledger.unsettledOrderCount === 1 ? '' : 's'}`;
  if (kpiItemsEl) kpiItemsEl.textContent = `${ledger.unsettledItemCount} items pending payout`;
  if (kpiInflightEl) kpiInflightEl.textContent = formatINR(inFlightValue);
  if (kpiInflightCntEl) kpiInflightCntEl.textContent = `${activeOrders.length} active order${activeOrders.length === 1 ? '' : 's'} preparing`;
  if (kpiSwRateEl) kpiSwRateEl.textContent = `${formatINR(ledger.dailySoftwareFeeRate)}/day`;
  if (kpiSwNoteEl) kpiSwNoteEl.textContent = `${ledger.chargeableSoftwareFeeDayCount || 0} day(s) currently chargeable`;
  if (kpiPaidTotalEl) kpiPaidTotalEl.textContent = formatINR(ledger.totalPaidOut);
  if (kpiPaidCntEl) {
    const cnt = Array.isArray(ledger.payoutHistory) ? ledger.payoutHistory.length : 0;
    kpiPaidCntEl.textContent = `${cnt} settlement${cnt === 1 ? '' : 's'} received`;
  }

  renderCalculatedBreakdown(ledger);
  renderCornerRulesGrid();
  renderCornerLedgerLists(ledger);
}

async function refreshPortalState(includeOrders = true) {
  const cid = resolveSessionCornerId();
  if (!cid) return;

  try {
    const portalRes = await dataService.getCornerPortalData(cid);
    if (portalRes && portalRes.corner) {
      persistCornerIdentity(portalRes.corner.id || cid, {
        ...portalRes.corner,
        operationalDayKey: portalRes.operationalDayKey
      });
      cornerDishes = Array.isArray(portalRes.dishes) ? portalRes.dishes : [];
      cornerCategories = Array.isArray(portalRes.categories) ? portalRes.categories : [];
      if (portalRes.storeRules && typeof portalRes.storeRules === 'object') {
        currentStoreRules = sanitizeStoreRulesForCorner(portalRes.storeRules);
      }
      if (portalRes.ledger && typeof portalRes.ledger === 'object') {
        currentCornerLedger = portalRes.ledger;
      }
      renderCornerHeader();
      renderCornerMenu();
    }
  } catch (err) {
    console.warn('[Corner Portal] Failed to fetch corner data:', err?.message || err);
  }

  if (includeOrders) {
    try {
      await dataService.syncOrdersFromSupabase(true);
    } catch (err) {
      console.warn('[Corner Portal] Order sync warning:', err?.message || err);
    }
    renderCornerOrders();
  }
  renderCornerPaymentsView();
}

async function runLightweightCornerPoll() {
  if (!isStaffSessionActive('corner')) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

  const cid = resolveSessionCornerId();
  if (!cid) return;

  try {
    let token = await ensureAdminToken('corner');
    if (!token) return;
    let res = await fetch(`/api/order-action?action=corner_poll&corner_id=${encodeURIComponent(cid)}`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store'
    });
    if (res.status === 401) {
      token = await ensureAdminToken('corner', true);
      if (token) {
        res = await fetch(`/api/order-action?action=corner_poll&corner_id=${encodeURIComponent(cid)}`, {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store'
        });
      }
    }
    if (res.status === 401) {
      resetCornerPortalState();
      return;
    }
    if (res.status === 403) {
      let errData = {};
      try { errData = await res.json(); } catch {}
      if (errData?.lockedByKitchen || String(errData?.error || '').toLowerCase().includes('kitchen')) {
        if (currentCorner) {
          currentCorner.isEnabledByKitchen = false;
          currentCorner.isOpenByCorner = false;
          currentCorner.isOpen = false;
          renderCornerHeader();
        }
      }
      return;
    }
    if (!res.ok) return;
    const stateVer = (typeof res.headers?.get === 'function' ? res.headers.get('X-Corner-State-Version') : '') || '';
    const data = await res.json();
    if (!Array.isArray(data) && (data?.lockedByKitchen === true || data?.isEnabledByKitchen === false)) {
      if (currentCorner) {
        currentCorner.isEnabledByKitchen = false;
        currentCorner.isOpenByCorner = false;
        currentCorner.isOpen = false;
        renderCornerHeader();
      }
      return;
    }

    const pollOrders = Array.isArray(data) ? data : (Array.isArray(data?.orders) ? data.orders : []);
    const sig = Array.isArray(data)
      ? JSON.stringify({
          v: stateVer,
          o: pollOrders.map(o => `${o.id}:${o.my_corner_status || o.status || ''}`)
        })
      : JSON.stringify({
          v: stateVer,
          count: data?.count ?? pollOrders.length,
          latest: data?.latestUpdatedAt ?? data?.latestCreatedAt ?? '',
          open: data?.isOpen,
          enabled: data?.isEnabledByKitchen,
          ids: pollOrders.map(o => `${o.id}:${o.my_corner_status || o.status}`).join(',')
        });

    if (sig !== lastPollSignature) {
      lastPollSignature = sig;
      await refreshPortalState(true);
    }
  } catch (err) {
    console.warn('[Corner Poll] transient warning:', err?.message || err);
  }
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(runLightweightCornerPoll, POLL_INTERVAL_MS);
}

function switchTab(viewName, recordHistory = true) {
  const allowedViews = ['orders', 'menu', 'payments'];
  const nextView = allowedViews.includes(viewName) ? viewName : 'orders';
  currentView = nextView;

  document.querySelectorAll('.corner-view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.corner-nav-pill').forEach(p => p.classList.remove('active'));

  const targetView = document.getElementById(`corner-view-${currentView}`);
  const targetTab = document.getElementById(`corner-tab-${currentView}`);
  if (targetView) targetView.classList.add('active');
  if (targetTab) targetTab.classList.add('active');

  if (currentView === 'payments') {
    renderCornerPaymentsView();
  }

  if (recordHistory) {
    if (currentView === 'orders') {
      backNav.removeStepDirect('corner-subview');
    } else {
      backNav.pushStep('corner-subview', () => switchTab('orders', false));
    }
  }
}

function wirePortalControls() {
  document.getElementById('corner-tab-orders')?.addEventListener('click', () => switchTab('orders'));
  document.getElementById('corner-tab-menu')?.addEventListener('click', () => switchTab('menu'));
  document.getElementById('corner-tab-payments')?.addEventListener('click', () => switchTab('payments'));
  document.getElementById('btn-corner-ops-due')?.addEventListener('click', () => switchTab('payments'));

  document.querySelectorAll('#corner-orders-filters .corner-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      currentOrderFilter = btn.getAttribute('data-filter') || 'active';
      document.querySelectorAll('#corner-orders-filters .corner-filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      renderCornerOrders();
    });
  });

  document.getElementById('corner-menu-search')?.addEventListener('input', (e) => {
    menuSearchQuery = String(e.target?.value || '');
    renderCornerMenu();
  });

  document.querySelectorAll('#corner-menu-filters .corner-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      currentMenuStockFilter = btn.getAttribute('data-stock-filter') || 'all';
      document.querySelectorAll('#corner-menu-filters .corner-filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      renderCornerMenu();
    });
  });

  document.querySelectorAll('#corner-ledger-subtabs .corner-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      currentLedgerTab = btn.getAttribute('data-ledger-tab') || 'orders';
      document.querySelectorAll('#corner-ledger-subtabs .corner-filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const ordersPanel = document.getElementById('corner-ledger-orders-panel');
      const payoutsPanel = document.getElementById('corner-ledger-payouts-panel');
      if (ordersPanel) ordersPanel.style.display = currentLedgerTab === 'orders' ? 'grid' : 'none';
      if (payoutsPanel) payoutsPanel.style.display = currentLedgerTab === 'payouts' ? 'grid' : 'none';
    });
  });

  document.getElementById('btn-corner-stop-alarm')?.addEventListener('click', () => {
    const orders = getScopedOrders();
    const pendingIds = orders
      .filter(o => !isOrderTerminalForCorner(o) && getOrderCornerStatus(o) === 'pending')
      .map(o => o.id);
    acknowledgeOrderAlarmLocallyAndNative(pendingIds, { stopNative: true });
    stopAllCornerAlarms({ stopNative: true });
    const banner = document.getElementById('corner-alarm-banner');
    if (banner) banner.style.display = 'none';
    showToast('Alarm silenced. Please accept or start preparing orders.');
  });

  document.getElementById('btn-corner-shop-toggle')?.addEventListener('click', async () => {
    if (isTogglingOpen || !currentCornerId) return;
    if (currentCorner && currentCorner.isEnabledByKitchen === false) {
      showToast('Turned off by Savera Main Kitchen. Contact Savera Kitchen to re-enable.');
      return;
    }
    const currentlyOpen = currentCorner ? ((currentCorner.isOpenByCorner ?? currentCorner.isOpen) !== false) : false;
    const nextOpen = !currentlyOpen;
    isTogglingOpen = true;
    try {
      const res = await dataService.toggleCornerOpen(currentCornerId, nextOpen);
      if (res && res.corner) {
        currentCorner = { ...currentCorner, ...res.corner };
      } else if (currentCorner) {
        currentCorner.isOpenByCorner = nextOpen;
        currentCorner.isOpen = nextOpen;
      }
      renderCornerHeader();
      showToast(nextOpen ? 'Shop marked OPEN for orders' : 'Shop marked CLOSED');
    } catch (err) {
      if (String(err?.message || '').toLowerCase().includes('kitchen')) {
        if (currentCorner) {
          currentCorner.isEnabledByKitchen = false;
          currentCorner.isOpenByCorner = false;
          currentCorner.isOpen = false;
          renderCornerHeader();
        }
      }
      showToast(err?.message || 'Failed to update shop Open/Close status');
    } finally {
      isTogglingOpen = false;
    }
  });

  document.getElementById('btn-corner-sound')?.addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    unlockAudioContext();
    const btn = document.getElementById('btn-corner-sound');
    if (btn) {
      btn.innerHTML = soundEnabled
        ? '<i class="fa-solid fa-volume-high"></i>'
        : '<i class="fa-solid fa-volume-xmark" style="color: #DC2626;"></i>';
    }
    if (!soundEnabled) {
      stopAllCornerAlarms({ stopNative: true });
    } else {
      checkCornerAlarm(getScopedOrders());
    }
    showToast(soundEnabled ? 'Order siren sound ON' : 'Order siren sound MUTED');
  });

  document.getElementById('btn-corner-refresh')?.addEventListener('click', () => {
    refreshPortalState(true).then(() => showToast('Refreshed corner orders, stock & ledger'));
  });

  document.getElementById('btn-corner-refresh-ledger')?.addEventListener('click', () => {
    refreshPortalState(true).then(() => showToast('Synced latest payouts & rules'));
  });

function resetCornerPortalState() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  stopAllCornerAlarms({ stopNative: true });
  releaseWakeLock();
  clearStaffSession('corner');
  try {
    sessionStorage.removeItem(CORNER_ID_KEY);
    localStorage.removeItem(CORNER_ID_KEY);
    sessionStorage.removeItem('quickbite_corner_profile');
    localStorage.removeItem('quickbite_corner_profile');
    sessionStorage.removeItem('quickbite_corner_id');
    localStorage.removeItem('quickbite_corner_id');
  } catch {}
  try {
    if (typeof window !== 'undefined' && window.AndroidNative) {
      if (typeof window.AndroidNative.setCornerId === 'function') window.AndroidNative.setCornerId('');
      if (typeof window.AndroidNative.setStaffAuthToken === 'function') window.AndroidNative.setStaffAuthToken('');
    }
  } catch {}

  currentCornerId = '';
  currentCorner = null;
  cornerDishes = [];
  cornerCategories = [];
  currentStoreRules = sanitizeStoreRulesForCorner({});
  currentCornerLedger = null;
  lastPollSignature = '';
  menuSearchQuery = '';
  currentOrderFilter = 'active';
  currentMenuStockFilter = 'all';
  currentLedgerTab = 'orders';
  isPortalBooted = false;
  acknowledgedOrderIds.clear();
  knownOrderIds.clear();
  selectedPrepMinsByOrder.clear();
  openRejectBoxOrderIds.clear();

  const searchInput = document.getElementById('corner-menu-search');
  if (searchInput) searchInput.value = '';
  const clearIds = [
    'corner-orders-grid',
    'corner-menu-grid',
    'corner-rules-grid',
    'corner-ledger-orders-panel',
    'corner-ledger-payouts-panel'
  ];
  clearIds.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = '';
  });
  const portalNameEl = document.getElementById('corner-portal-name');
  if (portalNameEl) portalNameEl.textContent = 'Corner Partner';
  const emojiEl = document.getElementById('corner-brand-emoji');
  if (emojiEl) emojiEl.textContent = '🧁';
  ['corner-locked-banner', 'corner-alarm-banner', 'corner-active-count', 'corner-oos-count'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  });
  switchTab('orders', false);

  const overlay = document.getElementById('corner-lock-overlay');
  if (overlay) {
    overlay.classList.remove('unlocked');
    overlay.style.display = 'flex';
  }
}

  document.getElementById('btn-corner-logout')?.addEventListener('click', () => {
    resetCornerPortalState();
  });

  backNav.registerFallbackChecker({
    isOpen: () => currentView !== 'orders',
    close: () => switchTab('orders', false)
  });

  if (typeof document !== 'undefined') {
    const handleGestureAudioRecovery = () => {
      if (!isStaffSessionActive('corner') || !isPortalBooted) return;
      unlockAudioContext();
      if (pendingCornerAudioUnlock && soundEnabled && isCornerAlarmRinging) {
        pendingCornerAudioUnlock = false;
        triggerCornerAlarmPlayback();
      }
    };
    document.addEventListener('pointerdown', handleGestureAudioRecovery, { passive: true });
    document.addEventListener('touchstart', handleGestureAudioRecovery, { passive: true });
    document.addEventListener('keydown', handleGestureAudioRecovery, { passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && isStaffSessionActive('corner')) {
        requestWakeLock();
        unlockAudioContext();
        runLightweightCornerPoll();
        if (pendingCornerAudioUnlock && soundEnabled && isCornerAlarmRinging) {
          triggerCornerAlarmPlayback();
        }
      }
    });
  }
}

async function bootCornerPortal() {
  if (isPortalBooted) return;
  isPortalBooted = true;
  unlockAudioContext();
  syncAndroidToken();
  requestWakeLock();
  await dataService.init();
  await refreshPortalState(true);
  startPolling();
}

async function init() {
  wirePortalControls();

  const overlayEl = document.getElementById('corner-lock-overlay');
  const dotsEl = document.getElementById('corner-pin-dots');
  const keypadEl = document.getElementById('corner-keypad');
  const subtitleEl = document.getElementById('corner-pin-subtitle');
  const hintEl = document.getElementById('corner-pin-hint');

  initIosPasscodeLock({
    overlayEl,
    dotsEl,
    keypadEl,
    subtitleEl,
    hintEl,
    minLength: 4,
    maxLength: 6,
    onVerify: async (pin) => {
      const valid = await verifyStaffPin('corner', pin);
      if (valid === true && isStaffSessionActive('corner')) {
        let cornerObj = null;
        try {
          const rawProfile = sessionStorage.getItem('quickbite_corner_profile') || localStorage.getItem('quickbite_corner_profile');
          if (rawProfile) cornerObj = JSON.parse(rawProfile);
        } catch {}
        let cid = '';
        try {
          cid = sessionStorage.getItem('quickbite_corner_id') || localStorage.getItem('quickbite_corner_id') || '';
        } catch {}
        cid = cid || cornerObj?.id || resolveSessionCornerId();
        if (cid) {
          persistCornerIdentity(cid, cornerObj);
          unlockAudioContext();
          return true;
        }
      }
      return false;
    },
    onSuccess: async () => {
      await bootCornerPortal();
    }
  });
  markPortalAppBooted();

  if (isStaffSessionActive('corner')) {
    const validToken = await ensureAdminToken('corner');
    const cid = resolveSessionCornerId();
    if (validToken && cid) {
      persistCornerIdentity(cid);
      if (overlayEl) {
        overlayEl.classList.add('unlocked');
        overlayEl.style.display = 'none';
      }
      await bootCornerPortal();
    } else {
      clearStaffSession('corner');
    }
  }
}

init();
