import { dataService } from './dataService.js';
import { initIosPasscodeLock } from './passcodeLockService.js';
import {
  verifyStaffPin,
  isStaffSessionActive,
  clearStaffSession,
  ensureAdminToken,
  escapeHtml,
  sanitizeUrl
} from './securityUtils.js';
import {
  startKitchenAlarmAudio,
  stopKitchenAlarmAudio,
  playNotificationSound,
  sendSystemNotification,
  unlockAudioContext
} from './notificationService.js';
import { requestWakeLock, releaseWakeLock } from './wakeLockService.js';

// Set portal identity BEFORE initialization so corner token/cache isolation holds
dataService.portalType = 'corner';

const CORNER_ID_KEY = 'savera_corner_active_id';
const POLL_INTERVAL_MS = 20000;

let currentCornerId = '';
let currentCorner = null;
let cornerDishes = [];
let cornerCategories = [];
let currentView = 'orders';
let currentOrderFilter = 'active';
let soundEnabled = true;
let pollTimer = null;
let lastPollSignature = '';
let isPortalBooted = false;
let isTogglingOpen = false;
const acknowledgedOrderIds = new Set();
const knownOrderIds = new Set();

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

function formatINR(amount) {
  const num = Number(amount) || 0;
  return `₹${Math.round(num * 100) / 100}`;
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
    const token = (await ensureAdminToken('corner')) || readStoredCornerToken();
    if (token && window.AndroidNative && typeof window.AndroidNative.setStaffAuthToken === 'function') {
      window.AndroidNative.setStaffAuthToken(token);
    }
    if (currentCornerId && window.AndroidNative && typeof window.AndroidNative.setCornerId === 'function') {
      window.AndroidNative.setCornerId(currentCornerId);
    }
  } catch {}
}

function renderCornerHeader() {
  const emojiEl = document.getElementById('corner-brand-emoji');
  const nameEl = document.getElementById('corner-portal-name');
  const subEl = document.getElementById('corner-portal-subtitle');
  const toggleBtn = document.getElementById('btn-corner-shop-toggle');
  const toggleLabel = document.getElementById('corner-shop-toggle-label');
  const lockedBanner = document.getElementById('corner-locked-banner');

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
  if (subEl) {
    const dayStr = corner.operationalDayKey ? ` • Day ${corner.operationalDayKey}` : '';
    subEl.textContent = `Corner Rate View • Live Dispatch${dayStr}`;
  }

  const lockedByKitchen = corner.isEnabledByKitchen === false;
  const isOpen = corner.isOpen !== false;

  if (lockedBanner) {
    lockedBanner.style.display = lockedByKitchen ? 'block' : 'none';
  }
  if (toggleBtn && toggleLabel) {
    toggleBtn.classList.remove('is-open', 'is-closed', 'is-locked');
    if (lockedByKitchen) {
      toggleBtn.classList.add('is-locked');
      toggleLabel.textContent = 'Locked by Kitchen';
      toggleBtn.innerHTML = `<i class="fa-solid fa-lock"></i> <span id="corner-shop-toggle-label">Locked by Kitchen</span>`;
    } else if (isOpen) {
      toggleBtn.classList.add('is-open');
      toggleBtn.innerHTML = `<i class="fa-solid fa-circle-check"></i> <span id="corner-shop-toggle-label">Shop Open</span>`;
    } else {
      toggleBtn.classList.add('is-closed');
      toggleBtn.innerHTML = `<i class="fa-solid fa-circle-pause"></i> <span id="corner-shop-toggle-label">Shop Closed</span>`;
    }
  }
}

function getScopedOrders() {
  const all = dataService.getOrders() || [];
  const cid = currentCornerId;
  if (!cid) return [];
  return all.filter(o => {
    if (!o) return false;
    if (o.cornerStatuses && Object.prototype.hasOwnProperty.call(o.cornerStatuses, cid)) return true;
    const items = Array.isArray(o.items) ? o.items : [];
    return items.some(it => String(it?.cornerId || it?.corner_id || '') === cid);
  });
}

function getOrderCornerStatus(order) {
  const cid = currentCornerId;
  if (!order || !cid) return 'pending';
  const raw = order.cornerStatuses && order.cornerStatuses[cid];
  if (raw) return String(raw);
  if (order.status === 'delivered' || order.status === 'picked_up' || order.status === 'ready_for_pickup') {
    return 'ready';
  }
  if (order.status === 'cooking' || order.status === 'accepted') return String(order.status);
  return 'pending';
}

function getCornerLineItems(order) {
  const cid = currentCornerId;
  const items = Array.isArray(order?.items) ? order.items : [];
  return items.filter(it => !cid || !it.cornerId || String(it.cornerId) === cid);
}

function isOrderTerminalForCorner(order) {
  if (!order) return true;
  if (['delivered', 'cancelled', 'picked_up', 'rejected'].includes(order.status)) return true;
  return false;
}

function checkCornerAlarm(orders) {
  const pendingOrders = orders.filter(o => {
    if (isOrderTerminalForCorner(o)) return false;
    const cStatus = getOrderCornerStatus(o);
    return cStatus === 'pending' && !acknowledgedOrderIds.has(o.id);
  });

  const banner = document.getElementById('corner-alarm-banner');
  const summaryEl = document.getElementById('corner-alarm-summary');

  if (pendingOrders.length > 0) {
    if (banner) banner.style.display = 'flex';
    if (summaryEl) {
      summaryEl.textContent = `${pendingOrders.length} new order${pendingOrders.length > 1 ? 's' : ''} waiting for your acceptance!`;
    }
    if (soundEnabled) {
      startKitchenAlarmAudio({
        onFallback: () => playNotificationSound('new_order', true)
      }).catch(() => playNotificationSound('new_order', true));
    }
    pendingOrders.forEach(o => {
      if (!knownOrderIds.has(o.id)) {
        knownOrderIds.add(o.id);
        sendSystemNotification('New FoodBliz Corner Order', `Order ${o.id} received. Tap to accept & prepare.`);
      }
    });
  } else {
    if (banner) banner.style.display = 'none';
    stopKitchenAlarmAudio();
  }
}

function formatHandoverContext(order) {
  const pickupType = String(order.pickupLocationType || 'outside_corner');
  const statuses = order.cornerStatuses || {};
  const entries = Object.entries(statuses);
  const myStatus = getOrderCornerStatus(order);

  if (pickupType === 'savera_main') {
    if (myStatus === 'handed_over' || myStatus === 'ready') {
      const stillPending = entries.filter(([k, st]) => k !== currentCornerId && !['ready', 'handed_over'].includes(st));
      if (stillPending.length > 0) {
        return `Handed to Savera Main • PUBG Lobby waiting for Main Kitchen (${stillPending.length} remaining)`;
      }
      return 'All Lobby Items Ready • Dispatched to Rider';
    }
    return 'PUBG Lobby (Mixed Order): Prepare & Hand Over to Savera Main Kitchen';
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
  if (activeBadge) activeBadge.textContent = String(activeOrders.length);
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
    const items = getCornerLineItems(order);
    const cStatus = getOrderCornerStatus(order);
    const pickupType = String(order.pickupLocationType || 'outside_corner');
    const isNew = cStatus === 'pending';
    const cornerTotal = items.reduce((sum, it) => sum + ((Number(it.price) || 0) * Math.max(1, Number(it.quantity) || 1)), 0);
    const createdStr = order.createdAt
      ? new Date(order.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
      : '';
    const bagPinHtml = order.bagPin
      ? `<span class="corner-bag-pill"><i class="fa-solid fa-shield"></i> Bag PIN: ${escapeHtml(String(order.bagPin))}</span>`
      : '';

    let actionHtml = '';
    if (!isOrderTerminalForCorner(order)) {
      if (cStatus === 'pending') {
        actionHtml = `
          <button type="button" class="corner-action-btn" data-order-id="${escapeHtml(order.id)}" data-next-status="cooking">
            <i class="fa-solid fa-fire-burner"></i> Accept &amp; Start Preparing
          </button>`;
      } else if (cStatus === 'accepted' || cStatus === 'cooking') {
        const targetStatus = pickupType === 'savera_main' ? 'handed_over' : 'ready';
        const btnLabel = pickupType === 'savera_main'
          ? '<i class="fa-solid fa-people-carry-box"></i> Hand Over to Savera Main'
          : '<i class="fa-solid fa-motorcycle"></i> Ready for Rider Dispatch';
        actionHtml = `
          <button type="button" class="corner-action-btn" data-order-id="${escapeHtml(order.id)}" data-next-status="${targetStatus}">
            ${btnLabel}
          </button>`;
      } else {
        actionHtml = `
          <div style="padding: 10px 12px; border-radius: 10px; background: #D1FAE5; color: #065F46; font-weight: 800; font-size: 0.84rem; text-align: center;">
            <i class="fa-solid fa-check-double"></i> ${pickupType === 'savera_main' ? 'Handed Over to Savera Main' : 'Ready for Rider'}
          </div>`;
      }
    } else {
      actionHtml = `
        <div style="padding: 8px 12px; border-radius: 10px; background: #F3F4F6; color: #4B5563; font-weight: 800; font-size: 0.82rem; text-align: center; text-transform: capitalize;">
          Order ${escapeHtml(String(order.status || 'completed').replace(/_/g, ' '))}
        </div>`;
    }

    const note = order.notes || order.customerNotes || '';
    const noteHtml = note
      ? `<div style="font-size: 0.78rem; background: #FFFBEB; border: 1px solid #FDE68A; padding: 6px 8px; border-radius: 8px; color: #92400E;">
           <strong>Note:</strong> ${escapeHtml(note)}
         </div>`
      : '';

    return `
      <article class="corner-order-card ${isNew ? 'is-new' : ''}" data-order-card="${escapeHtml(order.id)}">
        <div class="corner-order-head">
          <div>
            <div class="corner-order-id">${escapeHtml(order.id)}</div>
            <div style="font-size: 0.74rem; color: var(--corner-muted); font-weight: 600;">${escapeHtml(createdStr)} &bull; ${escapeHtml(cStatus.replace(/_/g, ' ').toUpperCase())}</div>
          </div>
          ${bagPinHtml}
        </div>

        <div class="corner-items-list">
          ${items.map(it => {
            const qty = Math.max(1, Number(it.quantity) || 1);
            const lineRate = (Number(it.price) || 0) * qty;
            return `
              <div class="corner-item-row">
                <span>${qty} &times; ${escapeHtml(it.name || 'Item')}</span>
                <span>${formatINR(lineRate)}</span>
              </div>`;
          }).join('')}
        </div>

        <div style="display: flex; justify-content: space-between; align-items: center; font-weight: 800; font-size: 0.96rem;">
          <span>Corner Rate Total</span>
          <span style="color: #059669;">${formatINR(cornerTotal)}</span>
        </div>

        ${noteHtml}

        <div class="corner-handover-badge">
          <i class="fa-solid ${pickupType === 'savera_main' ? 'fa-right-left' : 'fa-motorcycle'}"></i>
          ${escapeHtml(formatHandoverContext(order))}
        </div>

        ${actionHtml}
      </article>`;
  }).join('');

  grid.querySelectorAll('.corner-action-btn[data-order-id]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const orderId = btn.getAttribute('data-order-id');
      const nextStatus = btn.getAttribute('data-next-status');
      if (!orderId || !nextStatus) return;
      btn.disabled = true;
      acknowledgedOrderIds.add(orderId);
      try {
        await dataService.cornerOrderAction({
          cornerId: currentCornerId,
          orderId,
          cornerStatus: nextStatus
        });
        showToast(`Order ${orderId} updated to ${nextStatus.replace(/_/g, ' ')}`);
        await refreshPortalState(true);
      } catch (err) {
        btn.disabled = false;
        showToast(err?.message || 'Could not update order status');
      }
    });
  });
}

function renderCornerMenu() {
  const grid = document.getElementById('corner-menu-grid');
  if (!grid) return;

  if (!Array.isArray(cornerDishes) || cornerDishes.length === 0) {
    grid.innerHTML = `
      <div class="corner-empty">
        <i class="fa-solid fa-utensils" style="font-size: 1.6rem; margin-bottom: 8px; opacity: 0.6;"></i>
        <div style="font-weight: 800;">No dishes assigned to your corner yet</div>
        <div style="font-size: 0.8rem; margin-top: 4px;">Savera Main Kitchen adds &amp; manages your corner menu items.</div>
      </div>`;
    return;
  }

  const catMap = new Map((cornerCategories || []).map(c => [c.id, c.name]));

  grid.innerHTML = cornerDishes.map(dish => {
    const isAvailable = dish.available !== false;
    const stockMode = String(dish.stockOutMode || dish.stock_out_mode || (isAvailable ? 'in_stock' : 'manual'));
    const imgUrl = sanitizeUrl(dish.image || '') || '/biryani-plate-1.png';
    const catName = catMap.get(dish.category) || 'Specials';

    let stockBadge = `<span style="background: #D1FAE5; color: #065F46; padding: 3px 8px; border-radius: 9999px; font-size: 0.72rem; font-weight: 800;">In Stock</span>`;
    if (!isAvailable) {
      stockBadge = stockMode === 'today'
        ? `<span style="background: #FEF3C7; color: #92400E; padding: 3px 8px; border-radius: 9999px; font-size: 0.72rem; font-weight: 800;">Out Today (Auto-On 1 AM)</span>`
        : `<span style="background: #FEE2E2; color: #991B1B; padding: 3px 8px; border-radius: 9999px; font-size: 0.72rem; font-weight: 800;">Out Until Pressed On</span>`;
    }

    return `
      <article class="corner-dish-card ${isAvailable ? '' : 'is-out'}" data-dish-id="${escapeHtml(dish.id)}">
        <div class="corner-dish-head">
          <img class="corner-dish-img" src="${escapeHtml(imgUrl)}" alt="${escapeHtml(dish.name || 'Dish')}" loading="lazy">
          <div style="flex: 1; min-width: 0;">
            <div style="font-weight: 800; font-size: 0.96rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(dish.name || '')}</div>
            <div style="font-size: 0.75rem; color: var(--corner-muted); font-weight: 600;">${escapeHtml(catName)}</div>
            <div style="display: flex; align-items: center; gap: 8px; margin-top: 4px; flex-wrap: wrap;">
              <span style="font-weight: 800; color: #191817; font-size: 0.9rem;">Corner Rate: ${formatINR(dish.price)}</span>
              ${stockBadge}
            </div>
          </div>
        </div>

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
}

async function runLightweightCornerPoll() {
  if (!isStaffSessionActive('corner')) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

  const cid = resolveSessionCornerId();
  if (!cid) return;

  try {
    const token = await ensureAdminToken('corner');
    if (!token) return;
    const res = await fetch(`/api/order-action?action=corner_poll&corner_id=${encodeURIComponent(cid)}`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store'
    });
    if (!res.ok) return;
    const data = await res.json();
    if (data?.lockedByKitchen === true || data?.isEnabledByKitchen === false) {
      if (currentCorner) {
        currentCorner.isEnabledByKitchen = false;
        currentCorner.isOpen = false;
        renderCornerHeader();
      }
      return;
    }

    const sig = JSON.stringify({
      count: data?.count ?? 0,
      latest: data?.latestUpdatedAt ?? data?.latestCreatedAt ?? '',
      open: data?.isOpen,
      enabled: data?.isEnabledByKitchen,
      ids: Array.isArray(data?.orders) ? data.orders.map(o => `${o.id}:${o.status}`).join(',') : ''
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

function switchTab(viewName) {
  currentView = viewName === 'menu' ? 'menu' : 'orders';
  document.querySelectorAll('.corner-view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.corner-nav-pill').forEach(p => p.classList.remove('active'));

  const targetView = document.getElementById(`corner-view-${currentView}`);
  const targetTab = document.getElementById(`corner-tab-${currentView}`);
  if (targetView) targetView.classList.add('active');
  if (targetTab) targetTab.classList.add('active');
}

function wirePortalControls() {
  document.getElementById('corner-tab-orders')?.addEventListener('click', () => switchTab('orders'));
  document.getElementById('corner-tab-menu')?.addEventListener('click', () => switchTab('menu'));

  document.querySelectorAll('#corner-orders-filters .corner-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      currentOrderFilter = btn.getAttribute('data-filter') || 'active';
      document.querySelectorAll('#corner-orders-filters .corner-filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      renderCornerOrders();
    });
  });

  document.getElementById('btn-corner-stop-alarm')?.addEventListener('click', () => {
    const orders = getScopedOrders();
    orders.forEach(o => {
      if (getOrderCornerStatus(o) === 'pending') {
        acknowledgedOrderIds.add(o.id);
      }
    });
    stopKitchenAlarmAudio();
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
    const nextOpen = currentCorner ? (currentCorner.isOpen === false) : false;
    isTogglingOpen = true;
    try {
      const res = await dataService.toggleCornerOpen(currentCornerId, nextOpen);
      if (res && res.corner) {
        currentCorner = { ...currentCorner, ...res.corner };
      } else if (currentCorner) {
        currentCorner.isOpen = nextOpen;
      }
      renderCornerHeader();
      showToast(nextOpen ? 'Shop marked OPEN for orders' : 'Shop marked CLOSED');
    } catch (err) {
      if (String(err?.message || '').toLowerCase().includes('kitchen')) {
        if (currentCorner) {
          currentCorner.isEnabledByKitchen = false;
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
    if (!soundEnabled) stopKitchenAlarmAudio();
    showToast(soundEnabled ? 'Order siren sound ON' : 'Order siren sound MUTED');
  });

  document.getElementById('btn-corner-refresh')?.addEventListener('click', () => {
    refreshPortalState(true).then(() => showToast('Refreshed corner orders & stock'));
  });

  document.getElementById('btn-corner-logout')?.addEventListener('click', () => {
    if (pollTimer) clearInterval(pollTimer);
    stopKitchenAlarmAudio();
    releaseWakeLock();
    clearStaffSession('corner');
    try {
      sessionStorage.removeItem(CORNER_ID_KEY);
      localStorage.removeItem(CORNER_ID_KEY);
    } catch {}
    currentCornerId = '';
    currentCorner = null;
    isPortalBooted = false;
    const overlay = document.getElementById('corner-lock-overlay');
    if (overlay) {
      overlay.classList.remove('unlocked');
      overlay.style.display = 'flex';
    }
  });

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && isStaffSessionActive('corner')) {
        requestWakeLock();
        runLightweightCornerPoll();
      }
    });
  }
}

async function bootCornerPortal() {
  if (isPortalBooted) return;
  isPortalBooted = true;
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
    onVerify: async (pin) => {
      const res = await verifyStaffPin('corner', pin);
      if (res && res.valid === true && res.role === 'corner' && res.cornerId) {
        persistCornerIdentity(res.cornerId, res.corner || null);
        unlockAudioContext();
        return true;
      }
      return false;
    },
    onSuccess: async () => {
      await bootCornerPortal();
    }
  });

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
