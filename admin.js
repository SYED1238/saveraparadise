/**
 * QuickBite Admin Portal Logic
 * Implements 2-button navigation, Category & Food management, Live Orders tracking,
 * and data synchronization with dataService.
 */

import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { dataService, RESTAURANT_COORDINATES, CANONICAL_CATEGORY_IMAGES, PRESET_FOOD_IMAGES, extractPhoneFromOrder, cleanDeliveryAddress, formatTime12h, getDishScheduleStatus, formatDisplayOrderId, getShiftStartTimeMs, isComboCategory, isComboDish, normalizeSortOrder, moveIdInOrderedList, normalizeComboItems, parseComboItemsFromText, getKitchenPrepTimeRange, computeEstimatedDeliveryEta, normalizePortionVariants, parseCaloriesNumber, formatCaloriesValue, estimateDishCalories, getDefaultDetailPresetForDish, normalizeDetailOptions } from './dataService.js';
import { computeRoadDistanceKm } from './api/_corners.js';
import { cloudflareR2Service } from './cloudflareR2Service.js';
import { inspectImagePixels, stripCircularBlackBorder, stripUniformOuterBackground, computeTrimmedSquareRect } from './imagePixelUtils.js';
import {
  playNotificationSound,
  sendSystemNotification,
  flashTabTitle,
  stopFlashingTabTitle,
  getAudioContext,
  unlockAudioContext,
  requestSystemNotificationPermission,
  getSystemNotificationPermission,
  updateAppBadge,
  getKitchenAlarmSoundMode,
  setKitchenAlarmSoundMode,
  toggleKitchenAlarmSoundMode,
  startKitchenAlarmAudio,
  stopKitchenAlarmAudio,
  getKitchenAlarmAudio,
  buildKitchenOrderSpeechText,
  speakOrderSpeechText,
  stopOrderSpeech,
  KITCHEN_ALARM_MODES
} from './notificationService.js';
import { createBackNavigationManager } from './navigationBackService.js';
import {
  escapeHtml,
  sanitizeUrl,
  isStaffSessionActive,
  setStaffSessionActive,
  clearStaffSession,
  verifyStaffPin,
  ensureAdminToken,
  markPortalAppBooted
} from './securityUtils.js';
import { initIosPasscodeLock } from './passcodeLockService.js';
import { requestWakeLock, releaseWakeLock, isWakeLockActive, onWakeLockChange } from './wakeLockService.js';
import {
  toAdminLocalDateKey,
  parseAdminOrderTimestampMs,
  getAdminOrderCreatedMs,
  getAdminOrderNumericTotal,
  getAdminOrderDateBounds,
  filterOrdersByAdminDate,
  sortAdminOrders,
  formatAdminOrderDateTime
} from './adminOrderUtils.js';
import './pwa.css';

const initAdminApp = () => {
  // Navigation Back Stack Controller (Single-step back navigation)
  const backNav = createBackNavigationManager('admin');

  // ==============================================================
  // KITCHEN ADMIN HEADER DROPDOWN MENU (3-LINES OVERFLOW MENU)
  // ==============================================================
  const btnAdminMenuToggle = document.getElementById('btn-admin-menu-toggle');
  const adminMenuDropdown = document.getElementById('admin-menu-dropdown');
  const adminMenuBackdrop = document.getElementById('admin-menu-backdrop');
  const adminMenuIcon = document.getElementById('admin-menu-icon');

  function openAdminMenuDropdown() {
    if (!adminMenuDropdown || !btnAdminMenuToggle) return;
    adminMenuDropdown.style.display = 'block';
    if (adminMenuBackdrop) adminMenuBackdrop.style.display = 'block';
    btnAdminMenuToggle.classList.add('active');
    btnAdminMenuToggle.setAttribute('aria-expanded', 'true');
    if (adminMenuIcon) {
      adminMenuIcon.classList.remove('fa-bars');
      adminMenuIcon.classList.add('fa-xmark');
    }
    backNav.pushStep('admin-dropdown-menu', () => closeAdminMenuDropdown());
  }

  function closeAdminMenuDropdown() {
    if (!adminMenuDropdown || !btnAdminMenuToggle) return;
    adminMenuDropdown.style.display = 'none';
    if (adminMenuBackdrop) adminMenuBackdrop.style.display = 'none';
    btnAdminMenuToggle.classList.remove('active');
    btnAdminMenuToggle.setAttribute('aria-expanded', 'false');
    if (adminMenuIcon) {
      adminMenuIcon.classList.remove('fa-xmark');
      adminMenuIcon.classList.add('fa-bars');
    }
    backNav.removeStep('admin-dropdown-menu');
  }

  function toggleAdminMenuDropdown(e) {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    const isOpen = adminMenuDropdown && adminMenuDropdown.style.display !== 'none';
    if (isOpen) closeAdminMenuDropdown();
    else openAdminMenuDropdown();
  }

  if (btnAdminMenuToggle && adminMenuDropdown) {
    btnAdminMenuToggle.addEventListener('click', toggleAdminMenuDropdown);

    if (adminMenuBackdrop) {
      adminMenuBackdrop.addEventListener('click', (e) => {
        e.stopPropagation();
        closeAdminMenuDropdown();
      });
      adminMenuBackdrop.addEventListener('touchstart', (e) => {
        e.stopPropagation();
        closeAdminMenuDropdown();
      }, { passive: true });
    }

    // Explicit close on lock or refresh actions
    const btnLogout = document.getElementById('btn-admin-logout');
    if (btnLogout) {
      btnLogout.addEventListener('click', () => {
        closeAdminMenuDropdown();
      });
    }

    document.addEventListener('click', (e) => {
      if (adminMenuDropdown.style.display === 'none') return;
      if (btnAdminMenuToggle.contains(e.target) || e.target.closest('#btn-admin-menu-toggle')) return;
      if (adminMenuDropdown.contains(e.target) || e.target.closest('#admin-menu-dropdown')) return;
      closeAdminMenuDropdown();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const alarmBanner = document.getElementById('kitchen-alarm-banner');
      if (alarmBanner && alarmBanner.style.display !== 'none') return;
      if (adminMenuDropdown.style.display !== 'none') {
        closeAdminMenuDropdown();
        return;
      }
      const quickPlaceEl = document.getElementById('modal-quick-place-backdrop');
      if (quickPlaceEl && quickPlaceEl.classList.contains('open')) {
        closeQuickPlaceModal();
        return;
      }
      const mergePortionsEl = document.getElementById('modal-merge-portions-backdrop');
      if (mergePortionsEl && mergePortionsEl.classList.contains('open')) {
        closeMergePortionsModal();
        return;
      }
      const codBlockEl = document.getElementById('modal-cod-block-backdrop');
      if (codBlockEl && codBlockEl.classList.contains('open')) {
        closeCodBlockModal();
        return;
      }
      const returnKitchenEl = document.getElementById('modal-return-kitchen-backdrop');
      if (returnKitchenEl && returnKitchenEl.classList.contains('open')) {
        closeReturnKitchenModal();
        return;
      }
      const cancelModalEl = document.getElementById('modal-cancel-order-backdrop');
      if (cancelModalEl && cancelModalEl.classList.contains('open')) {
        closeCancelOrderModal();
        return;
      }
      if (typeof modalOrderBackdrop !== 'undefined' && modalOrderBackdrop?.classList.contains('open')) {
        closeOrderManageModal();
        return;
      }
      const cornerModalEl = document.getElementById('modal-corner-backdrop');
      if (cornerModalEl && cornerModalEl.classList.contains('open')) {
        closeCornerModal(false);
        return;
      }
      if (typeof modalDishBackdrop !== 'undefined' && modalDishBackdrop?.classList.contains('open')) {
        closeDishModal();
        return;
      }
      if (typeof modalCategoryBackdrop !== 'undefined' && modalCategoryBackdrop?.classList.contains('open')) {
        closeCategoryModal();
      }
    });
  }

  // Dropdown Menu: Live Orders Refresh Button
  const btnAdminMenuRefresh = document.getElementById('btn-admin-menu-refresh');
  if (btnAdminMenuRefresh) {
    btnAdminMenuRefresh.addEventListener('click', async () => {
      closeAdminMenuDropdown();
      const refreshIcon = document.getElementById('admin-menu-refresh-icon');
      if (refreshIcon) refreshIcon.classList.add('fa-spin');
      try {
        await Promise.allSettled([
          dataService.syncOrdersFromSupabase(true),
          dataService.syncRidersFromSupabase(true),
          dataService.syncCodBlocksFromSupabase ? dataService.syncCodBlocksFromSupabase(true) : Promise.resolve([])
        ]);
        renderOrders();
        renderAdminRidersFleet();
        updateOrderBadges();
        showToast('🟢 Orders & connection synchronized', 'success');
      } finally {
        if (refreshIcon) refreshIcon.classList.remove('fa-spin');
      }
    });
  }

  // Screen WakeLock Controller (Keeps kitchen tablet display awake)
  const btnAdminWakeLock = document.getElementById('btn-admin-wakelock');
  const wakeLockStatusText = document.getElementById('wakelock-status-text');

  if (btnAdminWakeLock) {
    onWakeLockChange((isActive) => {
      if (isActive) {
        btnAdminWakeLock.classList.add('active');
        btnAdminWakeLock.classList.remove('disabled');
        if (wakeLockStatusText) wakeLockStatusText.textContent = 'Screen Awake (Always on)';
        btnAdminWakeLock.title = 'Screen kept awake for kitchen tablet (Click to disable)';
      } else {
        btnAdminWakeLock.classList.remove('active');
        btnAdminWakeLock.classList.add('disabled');
        if (wakeLockStatusText) wakeLockStatusText.textContent = 'Screen Normal (Tap to keep awake)';
        btnAdminWakeLock.title = 'Screen lock disabled (Click to keep screen awake)';
      }
    });

    btnAdminWakeLock.addEventListener('click', async () => {
      if (isWakeLockActive()) {
        await releaseWakeLock();
        showToast('💤 Screen sleep allowed', 'info');
      } else {
        const ok = await requestWakeLock();
        if (ok) {
          showToast('☀️ Kitchen screen will stay awake', 'success');
        } else {
          showToast('⚠️ Wake lock not supported by browser', 'info');
        }
      }
    });
  }

  // ========================================================
  // SECURITY GATE: iOS PASSCODE KEYPAD CONTROLLER
  // ========================================================
  const adminLockOverlay = document.getElementById('admin-lock-overlay');
  const btnAdminLogout = document.getElementById('btn-admin-logout');

  const adminPasscodeLock = initIosPasscodeLock({
    overlayEl: adminLockOverlay,
    dotsEl: document.getElementById('admin-passcode-dots'),
    keypadEl: document.getElementById('admin-keypad'),
    subtitleEl: document.getElementById('admin-lock-subtitle'),
    hintEl: document.getElementById('admin-passcode-hint'),
    defaultCode: '8899',
    onVerify: async (pin) => {
      return await verifyStaffPin('admin', pin);
    },
    onSuccess: () => {
      requestWakeLock();
      showToast('🔓 Manager Access Granted', 'success');
      resetIdleLockTimer();
      checkOverduePendingOrders();
      // In Android APK, persist token in localStorage so WebView reloads retain staff session
      if (typeof window !== 'undefined' && Boolean(window.AndroidNative)) {
        try {
          const ADMIN_AUTH_KEY = 'quickbite_admin_session_auth';
          const tok = sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem(ADMIN_AUTH_KEY);
          if (tok) {
            localStorage.setItem('quickbite_admin_token', tok);
            localStorage.setItem(ADMIN_AUTH_KEY, tok);
            if (typeof window.AndroidNative.setStaffAuthToken === 'function') {
              window.AndroidNative.setStaffAuthToken(tok);
            }
          }
        } catch {}
      }
      dataService.syncOrdersFromSupabase(true).then(() => {
        scanAndDetectNewOrders();
        renderOrders();
        updateOrderBadges();
      }).catch(() => {});
      dataService.syncSettingsFromSupabase(true).catch(() => {});
      dataService.syncRidersFromSupabase().catch(() => {});
      if (dataService.syncCodBlocksFromSupabase) {
        dataService.syncCodBlocksFromSupabase().then(() => renderOrders()).catch(() => {});
      }
      syncAdminCorners();
      if (typeof modalDishBackdrop !== 'undefined' && modalDishBackdrop?.classList.contains('open') && typeof renderPresetGalleryStrip === 'function') {
        renderPresetGalleryStrip(dishImageUrl?.value || dishPreviewImg?.src || '').catch(() => {});
      }
    }
  });

  function syncAdminCorners() {
    if (typeof dataService.listCorners !== 'function') return;
    dataService.listCorners().then(() => {
      if (typeof renderCorners === 'function') renderCorners();
      if (typeof populateCornerSelects === 'function') populateCornerSelects();
      updateOrderBadges();
    }).catch(() => {});
  }

  async function checkAdminSession() {
    // In Android APK, recover session from localStorage across WebView reloads
    const isNativeApk = typeof window !== 'undefined' && Boolean(window.AndroidNative);
    if (isNativeApk) {
      try {
        const ADMIN_AUTH_KEY = 'quickbite_admin_session_auth';
        const savedTok = localStorage.getItem('quickbite_admin_token') || localStorage.getItem(ADMIN_AUTH_KEY);
        if (savedTok && typeof sessionStorage !== 'undefined') {
          if (!sessionStorage.getItem('quickbite_admin_token')) {
            sessionStorage.setItem('quickbite_admin_token', savedTok);
          }
          if (!sessionStorage.getItem(ADMIN_AUTH_KEY)) {
            sessionStorage.setItem(ADMIN_AUTH_KEY, savedTok.startsWith('qb_sess_') ? savedTok : `qb_sess_${savedTok.slice(0, 32)}`);
          }
        }
      } catch {}
    }

    const hasLocalAuth = isStaffSessionActive('admin') || isStaffSessionActive('owner');
    let validToken = null;

    if (hasLocalAuth) {
      validToken = await ensureAdminToken('admin').catch(() => null);
    }

    if (hasLocalAuth && validToken) {
      if (typeof window !== 'undefined' && Boolean(window.AndroidNative)) {
        try {
          localStorage.setItem('quickbite_admin_token', validToken);
          localStorage.setItem('quickbite_admin_session_auth', validToken);
          if (typeof window.AndroidNative.setStaffAuthToken === 'function') {
            window.AndroidNative.setStaffAuthToken(validToken);
          }
        } catch {}
      }
      if (adminLockOverlay) {
        adminLockOverlay.classList.add('unlocked');
        adminLockOverlay.style.display = 'none';
      }
      requestWakeLock();
      resetIdleLockTimer();
      checkOverduePendingOrders();
      dataService.syncOrdersFromSupabase().then(() => {
        scanAndDetectNewOrders();
        renderOrders();
        updateOrderBadges();
      }).catch(() => {});
      dataService.syncSettingsFromSupabase(true).catch(() => {});
      dataService.syncRidersFromSupabase().catch(() => {});
      if (dataService.syncCodBlocksFromSupabase) {
        dataService.syncCodBlocksFromSupabase().then(() => renderOrders()).catch(() => {});
      }
      syncAdminCorners();
    } else {
      clearStaffSession('admin');
      clearStaffSession('owner');
      releaseWakeLock();
      if (adminLockOverlay) {
        adminLockOverlay.classList.remove('unlocked');
        adminLockOverlay.style.display = 'flex';
        if (adminPasscodeLock) adminPasscodeLock.reset();
      }
    }
  }

  let speakingOrderId = '';
  function stopActiveOrderSpeech() {
    speakingOrderId = '';
    stopOrderSpeech();
    if (typeof syncSpeakOrderButtons === 'function') syncSpeakOrderButtons();
  }

  if (btnAdminLogout) {
    btnAdminLogout.addEventListener('click', () => {
      clearStaffSession('admin');
      clearStaffSession('owner');
      try {
        localStorage.removeItem('quickbite_admin_token');
        localStorage.removeItem('quickbite_admin_session_auth');
      } catch {}
      if (isKitchenAlarmRinging) {
        stopKitchenAlarm(false);
      }
      if (pendingOverdueAlertBanner) pendingOverdueAlertBanner.style.display = 'none';
      if (noRiderAlertBanner) noRiderAlertBanner.style.display = 'none';
      stopKitchenNoRiderAlarm(false);
      stopActiveOrderSpeech();
      releaseWakeLock();
      if (adminLockOverlay) {
        adminLockOverlay.classList.remove('unlocked');
        adminLockOverlay.style.display = 'flex';
      }
      if (adminPasscodeLock) adminPasscodeLock.reset();
      showToast('🔒 Admin Portal Locked', 'info');
    });
  }

  // Handle server-side 401 session expiration cleanly
  window.addEventListener('quickbite:auth-expired', () => {
    clearStaffSession('admin');
    clearStaffSession('owner');
    try {
      localStorage.removeItem('quickbite_admin_token');
      localStorage.removeItem('quickbite_admin_session_auth');
    } catch {}
    if (isKitchenAlarmRinging) {
      stopKitchenAlarm(false);
    }
    if (pendingOverdueAlertBanner) pendingOverdueAlertBanner.style.display = 'none';
    if (noRiderAlertBanner) noRiderAlertBanner.style.display = 'none';
    stopKitchenNoRiderAlarm(false);
    stopActiveOrderSpeech();
    releaseWakeLock();
    if (adminLockOverlay) {
      adminLockOverlay.classList.remove('unlocked');
      adminLockOverlay.style.display = 'flex';
    }
    if (adminPasscodeLock) adminPasscodeLock.reset();
    showToast('🔒 Session expired. Please re-enter PIN.', 'warning');
  });

  // Idle auto-lock: Locks the screen after 30 minutes of inactivity for counter security
  let idleLockTimer = null;
  function resetIdleLockTimer() {
    if (idleLockTimer) clearTimeout(idleLockTimer);
    if (isStaffSessionActive('admin') || isStaffSessionActive('owner')) {
      idleLockTimer = setTimeout(() => {
        if (isStaffSessionActive('admin') || isStaffSessionActive('owner')) {
          // Keep Kitchen session alive while store is open, active orders exist, alarm is ringing, or running in Kitchen Android APK
          const isStoreOpen = typeof dataService !== 'undefined' && typeof dataService.isStoreOpen === 'function' && dataService.isStoreOpen();
          const isNativeApk = typeof window !== 'undefined' && Boolean(window.AndroidNative);
          const hasActiveOrders = typeof dataService !== 'undefined' && typeof dataService.getOrders === 'function' &&
            dataService.getOrders().some(o => o && ['pending', 'accepted', 'cooking'].includes(o.status));
          if (isStoreOpen || isKitchenAlarmRinging || isNativeApk || hasActiveOrders) {
            resetIdleLockTimer();
            return;
          }

          clearStaffSession('admin');
          clearStaffSession('owner');
          try {
            localStorage.removeItem('quickbite_admin_token');
            localStorage.removeItem('quickbite_admin_session_auth');
          } catch {}
          if (isKitchenAlarmRinging) {
            stopKitchenAlarm(false);
          }
          if (pendingOverdueAlertBanner) pendingOverdueAlertBanner.style.display = 'none';
          if (noRiderAlertBanner) noRiderAlertBanner.style.display = 'none';
          stopKitchenNoRiderAlarm(false);
          stopActiveOrderSpeech();
          releaseWakeLock();
          if (adminLockOverlay) {
            adminLockOverlay.classList.remove('unlocked');
            adminLockOverlay.style.display = 'flex';
          }
          if (adminPasscodeLock) adminPasscodeLock.reset();
          showToast('🔒 Session timed out due to inactivity. Admin Portal Locked.', 'info');
        }
      }, 30 * 60 * 1000);
    }
  }
  ['pointerdown', 'keydown', 'touchstart'].forEach(evt => {
    window.addEventListener(evt, resetIdleLockTimer, { passive: true });
  });
  resetIdleLockTimer();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && (isStaffSessionActive('admin') || isStaffSessionActive('owner'))) {
        ensureAdminToken('admin').catch(() => null);
      }
    });
  }

  const btnClearDemo = document.getElementById('btn-clear-demo');
  if (btnClearDemo) {
    btnClearDemo.addEventListener('click', () => {
      const orders = dataService.getOrders();
      const isDemoOrder = (o) => Boolean(o && (o.isDemo === true || o.is_demo === true || String(o.id || '').startsWith('#DEMO')));
      const demoOrders = orders.filter(isDemoOrder);
      if (demoOrders.length === 0) {
        showToast('No demo orders found', 'info');
        return;
      }
      const keptOrders = orders.filter(o => !isDemoOrder(o));
      dataService.saveOrders(keptOrders, { action: 'demo_orders_cleared' });
      renderOrders();
      calculateOrderKPIs(keptOrders);
      showToast(`Cleared ${demoOrders.length} demo order(s)`, 'success');
    });
  }

  // Safe fallback for test order clearing (if present)
  const btnClearAllOrders = document.getElementById('btn-clear-all-orders');
  if (btnClearAllOrders) {
    btnClearAllOrders.addEventListener('click', async () => {
      const ownerToken = (typeof sessionStorage !== 'undefined') ? sessionStorage.getItem('quickbite_owner_token') : null;
      if (!ownerToken) {
        showToast('⚠️ Clearing all orders requires Executive Owner authentication.', 'error');
        return;
      }
      const confirmed = confirm('⚠️ Are you sure you want to permanently clear all test orders?');
      if (!confirmed) return;
      try {
        await dataService.clearAllOrders();
        renderOrders();
        calculateOrderKPIs([]);
        showToast('✓ All test orders cleared successfully!', 'success');
      } catch (err) {
        console.error('[Admin] Failed to clear orders:', err);
        showToast(`⚠️ Failed to clear orders: ${err?.message || 'Owner permission required'}`, 'error');
      }
    });
  }

  // Live Kitchen Connectivity & Offline Monitor
  const connectionBanner = document.getElementById('admin-connection-banner');
  const connectionBannerText = document.getElementById('connection-banner-text');
  const connectionBannerIcon = document.getElementById('connection-banner-icon');
  const btnReconnectNow = document.getElementById('btn-reconnect-now');

  function updateKitchenConnectionUI(isOnline) {
    if (!connectionBanner) return;
    if (!isOnline) {
      connectionBanner.className = 'admin-connection-banner offline';
      connectionBanner.style.display = 'block';
      if (connectionBannerIcon) connectionBannerIcon.className = 'fa-solid fa-triangle-exclamation fa-beat';
      if (connectionBannerText) connectionBannerText.textContent = 'Kitchen Offline: Internet disconnected. Reconnecting to live orders...';
      if (btnReconnectNow) btnReconnectNow.style.display = 'inline-block';
    } else {
      connectionBanner.className = 'admin-connection-banner online';
      if (connectionBannerIcon) connectionBannerIcon.className = 'fa-solid fa-circle-check';
      if (connectionBannerText) connectionBannerText.textContent = '🟢 Connected: Live Kitchen Stream Active';
      if (btnReconnectNow) btnReconnectNow.style.display = 'none';
      setTimeout(() => {
        if (navigator.onLine && connectionBanner) {
          connectionBanner.style.display = 'none';
        }
      }, 3500);
    }
  }

  window.addEventListener('online', () => {
    updateKitchenConnectionUI(true);
    dataService.syncOrdersFromSupabase(true).then(() => {
      renderOrders();
      updateOrderBadges();
    }).catch(() => {});
    dataService.syncDishesFromSupabase().then(() => {
      renderDishes();
    }).catch(() => {});
  });

  window.addEventListener('offline', () => {
    updateKitchenConnectionUI(false);
  });

  if (btnReconnectNow) {
    btnReconnectNow.addEventListener('click', async () => {
      btnReconnectNow.disabled = true;
      btnReconnectNow.textContent = 'Retrying...';
      try {
        await dataService.syncOrdersFromSupabase(true);
        updateKitchenConnectionUI(navigator.onLine);
        renderOrders();
        showToast('🟢 Connection verified & orders synchronized!', 'success');
      } catch {
        showToast('⚠️ Could not connect to server. Check Wi-Fi.', 'error');
      } finally {
        btnReconnectNow.disabled = false;
        btnReconnectNow.textContent = 'Retry Connection';
      }
    });
  }

  if (!navigator.onLine) {
    updateKitchenConnectionUI(false);
  }

  // Initial gate check
  checkAdminSession();

  // ========================================================
  // STATE
  // ========================================================
  let activeView = 'view-orders'; // 'view-orders' | 'view-menu'
  let activeCategoryFilter = 'all';
  let dishSearchQuery = '';
  let activeOrderFilter = 'accepted';
  let activeOrderDateFilter = 'today'; // 'today' | 'yesterday' | 'custom' | 'all'
  let activeOrderDateKey = toAdminLocalDateKey(new Date());
  let activeOrderSort = 'newest'; // 'newest' | 'oldest' | 'amount_desc' | 'amount_asc' | 'status'
  let isLoadingOlderHistoryForDate = false;
  let orderSearchQuery = '';
  let adminOrdersPage = 1;
  const ADMIN_ORDERS_PER_PAGE = 25;
  let currentDishGdriveFileId = '';

  // DOM Elements - Navigation
  const viewMenu = document.getElementById('view-menu');
  const viewOrders = document.getElementById('view-orders');
  const viewHours = document.getElementById('view-hours');
  const viewOffers = document.getElementById('view-offers');
  const viewDelivery = document.getElementById('view-delivery');
  const viewCorners = document.getElementById('view-corners');
  const topBtnMenu = document.getElementById('top-btn-menu');
  const topBtnOrders = document.getElementById('top-btn-orders');
  const topBtnHours = document.getElementById('top-btn-hours');
  const capsuleBtnMenu = document.getElementById('capsule-btn-menu');
  const capsuleBtnOrders = document.getElementById('capsule-btn-orders');
  const capsuleBtnHours = document.getElementById('capsule-btn-hours');
  const capsuleBtnOffers = document.getElementById('capsule-btn-offers');
  const capsuleBtnDelivery = document.getElementById('capsule-btn-delivery');
  const capsuleBtnCorners = document.getElementById('capsule-btn-corners');
  const topOrderCounter = document.getElementById('top-order-counter');
  const capsuleOrderBadge = document.getElementById('capsule-order-badge');
  const topRushBadge = document.getElementById('top-rush-badge');
  const capsuleRushBadge = document.getElementById('capsule-rush-badge');
  const capsuleOfferBadge = document.getElementById('capsule-offer-badge');

  // DOM Elements - Category
  const categoriesGrid = document.getElementById('categories-admin-grid');
  const categoriesCountBadge = document.getElementById('categories-count-badge');
  const modalCategoryBackdrop = document.getElementById('modal-category-backdrop');
  const formCategory = document.getElementById('form-category');
  const catModalTitle = document.getElementById('cat-modal-title');
  const catEditId = document.getElementById('cat-edit-id');
  const catNameInput = document.getElementById('cat-name-input');
  const catSortOrderGroup = document.getElementById('cat-sort-order-group');
  const catSortOrderInput = document.getElementById('cat-sort-order-input');
  const catEmojiInput = document.getElementById('cat-emoji-input');
  const catImageInput = document.getElementById('cat-image-input');
  const catImagePreview = document.getElementById('cat-image-preview');
  const catImageFallbackEmoji = document.getElementById('cat-image-fallback-emoji');
  const catFileUpload = document.getElementById('cat-file-upload');
  const catUploadStatus = document.getElementById('cat-upload-status');
  const btnOpenAddCat = document.getElementById('btn-open-add-cat');
  const btnOpenAddCombo = document.getElementById('btn-open-add-combo');
  const btnOpenEditAllCat = document.getElementById('btn-open-edit-all-cat');
  const modalCatClose = document.getElementById('modal-cat-close');
  const btnCancelCat = document.getElementById('btn-cancel-cat');
  const btnSaveCat = document.getElementById('btn-save-cat');
  let isSubmittingCat = false;
  let isUploadingCatPhoto = false;

  // DOM Elements - Category Overview & Detail View
  const categoriesOverviewPanel = document.getElementById('categories-overview-panel');
  const categoryDetailPanel = document.getElementById('category-detail-panel');
  const btnBackToCategories = document.getElementById('btn-back-to-categories');
  const catDetailEmoji = document.getElementById('cat-detail-emoji');
  const catDetailName = document.getElementById('cat-detail-name');
  const catDetailCount = document.getElementById('cat-detail-count');
  const btnCatAddDish = document.getElementById('btn-cat-add-dish');
  const btnCatEmptyAddDish = document.getElementById('btn-cat-empty-add-dish');
  const catDishSearchInput = document.getElementById('cat-dish-search-input');
  const btnClearCatDishSearch = document.getElementById('btn-clear-cat-dish-search');
  const categoryDishesGrid = document.getElementById('category-dishes-grid');
  const catDishesEmptyState = document.getElementById('cat-dishes-empty-state');
  const catEmptyTitle = document.getElementById('cat-empty-title');

  // DOM Elements - Global Menu Dish Search Across All Categories
  const globalDishSearchInput = document.getElementById('global-dish-search-input');
  const btnClearGlobalDishSearch = document.getElementById('btn-clear-global-dish-search');
  const btnAdminOutOfStockFilter = document.getElementById('btn-admin-out-of-stock-filter');
  const adminOutOfStockCount = document.getElementById('admin-out-of-stock-count');
  const btnAdminAllItemsOrder = document.getElementById('btn-admin-all-items-order');
  const adminDailyRestockBar = document.getElementById('admin-daily-restock-bar');
  const btnAdminReturnStockDaily = document.getElementById('btn-admin-return-stock-daily');
  const adminReturnStockPill = document.getElementById('admin-return-stock-pill');
  const adminReturnStockSub = document.getElementById('admin-return-stock-sub');
  const globalDishSearchResultsPanel = document.getElementById('global-dish-search-results-panel');
  const globalDishesResultsGrid = document.getElementById('global-dishes-results-grid');
  const globalSearchCountBadge = document.getElementById('global-search-count-badge');
  const globalResultsIcon = document.getElementById('global-results-icon');
  const globalResultsTitle = document.getElementById('global-results-title');
  const globalResultsHint = document.getElementById('global-results-hint');
  const categoriesGridTitleBar = document.getElementById('categories-grid-title-bar');
  const categoriesAdminGrid = document.getElementById('categories-admin-grid');
  const btnReorderCategoriesToggle = document.getElementById('btn-reorder-categories-toggle');
  const btnReorderCatDishesToggle = document.getElementById('btn-reorder-cat-dishes-toggle');
  const btnReorderGlobalDishesToggle = document.getElementById('btn-reorder-global-dishes-toggle');
  const modalQuickPlaceBackdrop = document.getElementById('modal-quick-place-backdrop');
  const modalQuickPlaceClose = document.getElementById('modal-quick-place-close');
  const btnQuickPlaceCancel = document.getElementById('btn-quick-place-cancel');
  const formQuickPlace = document.getElementById('form-quick-place');
  const quickPlaceTitle = document.getElementById('quick-place-title');
  const quickPlaceSub = document.getElementById('quick-place-sub');
  const quickPlaceGrid = document.getElementById('quick-place-grid');
  const quickPlaceInput = document.getElementById('quick-place-input');
  let globalDishSearchQuery = '';
  let showingAllItemsOrder = false;
  let showingOutOfStockOnly = false;
  let currentOpenedCornerMenuId = null;
  let currentCornerCatFilter = 'all';
  let cornerDishSearchQuery = '';
  const expandedOrderIds = new Set();

  // ========================================================
  // MOBILE & DESKTOP GRAB-AND-PLACE REORDER ENGINE
  // ========================================================
  let activeReorderDrag = null;
  let suppressReorderClickUntil = 0;
  let pendingDeferredMenuRender = false;
  let quickPlaceContext = null;
  const reorderModeState = {
    categories: false,
    categoryDishes: false,
    globalDishes: false,
    cornerDishes: false
  };

  function syncReorderToggleUI(modeKey, toggleBtn, gridEl, canReorder) {
    if (!canReorder && reorderModeState[modeKey]) {
      reorderModeState[modeKey] = false;
    }
    const isOn = Boolean(canReorder && reorderModeState[modeKey]);
    if (gridEl) {
      gridEl.classList.toggle('is-reorder-mode', isOn);
    }
    if (toggleBtn) {
      toggleBtn.style.display = canReorder ? 'inline-flex' : 'none';
      toggleBtn.classList.toggle('active', isOn);
      toggleBtn.setAttribute('aria-pressed', isOn ? 'true' : 'false');
      const labelSpan = toggleBtn.querySelector('span');
      if (labelSpan) {
        labelSpan.textContent = isOn ? 'Done' : 'Reorder';
      }
    }
  }

  function exitAllReorderModes() {
    let changed = false;
    for (const k of Object.keys(reorderModeState)) {
      if (reorderModeState[k]) {
        reorderModeState[k] = false;
        changed = true;
      }
    }
    if (changed) {
      syncReorderToggleUI('categories', btnReorderCategoriesToggle, categoriesGrid, getMainMenuCategories().length > 1);
      syncReorderToggleUI('categoryDishes', btnReorderCatDishesToggle, categoryDishesGrid, false);
      syncReorderToggleUI('globalDishes', btnReorderGlobalDishesToggle, globalDishesResultsGrid, false);
      const cornerToggle = document.getElementById('btn-reorder-corner-dishes-toggle');
      const cornerGrid = document.getElementById('corner-dishes-grid');
      syncReorderToggleUI('cornerDishes', cornerToggle, cornerGrid, false);
    }
  }

  function closeQuickPlaceModal() {
    quickPlaceContext = null;
    if (modalQuickPlaceBackdrop) modalQuickPlaceBackdrop.classList.remove('open');
    backNav.removeStep('modal-quick-place');
  }

  function openQuickPlaceModal({ itemId, itemName, orderedIds, currentPos, totalCount, onPlaceAt }) {
    if (!modalQuickPlaceBackdrop || !quickPlaceGrid) return;
    const total = Math.max(1, Number(totalCount) || (Array.isArray(orderedIds) ? orderedIds.length : 1));
    const cur = Math.max(1, Math.min(total, Number(currentPos) || 1));
    quickPlaceContext = { itemId, itemName, orderedIds, currentPos: cur, totalCount: total, onPlaceAt };

    if (quickPlaceTitle) {
      quickPlaceTitle.textContent = `Place "${itemName || 'Item'}" at #`;
    }
    if (quickPlaceSub) {
      quickPlaceSub.textContent = `Currently #${cur} of ${total}. Pick any number — items from that slot onward shift one number higher.`;
    }
    if (quickPlaceInput) {
      quickPlaceInput.value = String(cur);
      quickPlaceInput.max = String(total);
    }

    const maxButtons = Math.min(total, 80);
    let btnsHtml = '';
    for (let pos = 1; pos <= maxButtons; pos++) {
      const isCur = pos === cur;
      const isFirst = pos === 1;
      btnsHtml += `
        <button type="button"
                class="btn-quick-place-num ${isCur ? 'is-current' : ''} ${isFirst ? 'is-top' : ''}"
                data-pos="${pos}">
          <span class="qp-num">#${pos}</span>
          ${isCur ? '<span class="qp-tag">Now</span>' : (isFirst ? '<span class="qp-tag">First</span>' : '')}
        </button>
      `;
    }
    quickPlaceGrid.innerHTML = btnsHtml;

    quickPlaceGrid.querySelectorAll('.btn-quick-place-num').forEach(btn => {
      btn.addEventListener('click', async () => {
        const targetPos = parseInt(btn.getAttribute('data-pos') || '1', 10);
        const ctx = quickPlaceContext;
        closeQuickPlaceModal();
        if (ctx && typeof ctx.onPlaceAt === 'function') {
          await ctx.onPlaceAt(targetPos);
        }
      });
    });

    modalQuickPlaceBackdrop.classList.add('open');
    backNav.pushStep('modal-quick-place', () => closeQuickPlaceModal());
  }

  if (modalQuickPlaceClose) modalQuickPlaceClose.addEventListener('click', closeQuickPlaceModal);
  if (btnQuickPlaceCancel) btnQuickPlaceCancel.addEventListener('click', closeQuickPlaceModal);
  if (modalQuickPlaceBackdrop) {
    modalQuickPlaceBackdrop.addEventListener('click', (e) => {
      if (e.target === modalQuickPlaceBackdrop) closeQuickPlaceModal();
    });
  }
  if (formQuickPlace) {
    formQuickPlace.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!quickPlaceContext) return;
      const total = quickPlaceContext.totalCount || 1;
      const parsed = parseInt(quickPlaceInput ? quickPlaceInput.value.trim() : '', 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        showToast(`Please enter a valid number between 1 and ${total}.`, 'warning');
        if (quickPlaceInput) quickPlaceInput.focus();
        return;
      }
      const targetPos = Math.max(1, Math.min(total, parsed));
      const ctx = quickPlaceContext;
      closeQuickPlaceModal();
      if (typeof ctx.onPlaceAt === 'function') {
        await ctx.onPlaceAt(targetPos);
      }
    });
  }

  function refreshLiveReorderBadges(gridEl) {
    if (!gridEl) return;
    const cards = Array.from(gridEl.querySelectorAll('.is-reorderable-card'));
    cards.forEach((card, idx) => {
      const pos = idx + 1;
      card.setAttribute('data-reorder-pos', String(pos));
      const handle = card.querySelector('.drag-reorder-handle');
      if (handle) {
        handle.setAttribute('data-pos', String(pos));
        handle.classList.toggle('is-top-rank', pos <= 3);
      }
      const catPill = card.querySelector('.cat-order-pill');
      if (catPill) catPill.textContent = `#${pos}`;
      const dishPill = card.querySelector('.dish-pos-pill');
      if (dishPill) dishPill.textContent = `#${pos}`;
    });
  }

  function findDropTargetIndex(gridEl, cards, clientX, clientY) {
    if (!gridEl || !Array.isArray(cards) || cards.length === 0) return -1;
    const gridRect = gridEl.getBoundingClientRect();
    const pad = 48;
    if (
      clientX < gridRect.left - pad ||
      clientX > gridRect.right + pad ||
      clientY < gridRect.top - pad ||
      clientY > gridRect.bottom + pad
    ) {
      return -1;
    }

    const relX = clientX - gridRect.left;
    const relY = clientY - gridRect.top;

    // 1. Direct hit against transform-free layout slot boxes
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const left = card.offsetLeft;
      const top = card.offsetTop;
      const right = left + card.offsetWidth;
      const bottom = top + card.offsetHeight;
      if (relX >= left && relX <= right && relY >= top && relY <= bottom) {
        return i;
      }
    }

    // 2. Fallback to nearest slot center (e.g. pointer inside grid gap or slightly above/below)
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const cx = card.offsetLeft + card.offsetWidth / 2;
      const cy = card.offsetTop + card.offsetHeight / 2;
      const dist = Math.hypot(relX - cx, relY - cy);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function attachGridDragReorder(gridEl, options = {}) {
    if (!gridEl) return;
    gridEl._reorderOptions = options;
    if (gridEl._reorderBound) return;
    gridEl._reorderBound = true;

    gridEl.addEventListener('click', (e) => {
      const handle = e.target.closest('.drag-reorder-handle');
      if (handle && gridEl.contains(handle)) {
        e.preventDefault();
        e.stopPropagation();
        if (Date.now() < suppressReorderClickUntil) return;
        const opts = gridEl._reorderOptions || {};
        if (!opts.enabled) return;
        const card = handle.closest('.is-reorderable-card');
        const id = card?.getAttribute('data-reorder-id') || handle.getAttribute('data-id');
        const name = card?.getAttribute('data-reorder-name') || 'Item';
        const cards = Array.from(gridEl.querySelectorAll('.is-reorderable-card'));
        const orderedIds = cards.map(c => c.getAttribute('data-reorder-id')).filter(Boolean);
        const currentPos = Math.max(1, orderedIds.indexOf(id) + 1);
        if (!id || orderedIds.length < 2) return;
        openQuickPlaceModal({
          itemId: id,
          itemName: name,
          orderedIds,
          currentPos,
          totalCount: orderedIds.length,
          onPlaceAt: async (targetPos) => {
            if (targetPos === currentPos) return;
            const nextIds = moveIdInOrderedList(orderedIds, id, targetPos);
            if (typeof opts.onCommitOrder === 'function') {
              await opts.onCommitOrder(nextIds, {
                movedId: id,
                movedName: name,
                fromPos: currentPos,
                toPos: targetPos
              });
            }
          }
        });
        return;
      }

      if (Date.now() < suppressReorderClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    gridEl.addEventListener('pointerdown', (e) => {
      const opts = gridEl._reorderOptions || {};
      if (!opts.enabled || activeReorderDrag) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      const handle = e.target.closest('.drag-reorder-handle');
      const isActionControl = e.target.closest('button:not(.drag-reorder-handle), a, input, select, textarea, label, .btn-stock-toggle, .edit-cat-btn, .delete-cat-btn, .btn-dish-card-action');
      if (isActionControl) return;

      const card = e.target.closest('.is-reorderable-card');
      if (!card || !gridEl.contains(card)) return;

      const cardsAtStart = Array.from(gridEl.querySelectorAll('.is-reorderable-card'));
      if (cardsAtStart.length < 2) return;

      const startedOnHandle = Boolean(handle && gridEl.contains(handle));
      const inReorderMode = Boolean(opts.modeKey && reorderModeState[opts.modeKey]);
      const isTouch = e.pointerType === 'touch' || e.pointerType === 'pen';

      if (startedOnHandle) {
        e.preventDefault();
      }

      const startX = e.clientX;
      const startY = e.clientY;
      let lastX = startX;
      let lastY = startY;
      let dragSession = null;
      let longPressTimer = null;
      let cleanedUp = false;

      const clearPendingListeners = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (longPressTimer) {
          clearTimeout(longPressTimer);
          longPressTimer = null;
        }
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('touchmove', onTouchMoveGuard);
        window.removeEventListener('keydown', onKeyDown);
      };

      const startDragging = () => {
        if (dragSession || cleanedUp) return;
        const cards = Array.from(gridEl.querySelectorAll('.is-reorderable-card'));
        const originIndex = cards.indexOf(card);
        if (originIndex === -1 || cards.length < 2) {
          clearPendingListeners();
          return;
        }
        const movedId = card.getAttribute('data-reorder-id') || '';
        const movedName = card.getAttribute('data-reorder-name') || 'Item';
        const sourceRect = card.getBoundingClientRect();
        const pointerOffsetX = lastX - sourceRect.left;
        const pointerOffsetY = lastY - sourceRect.top;

        const ghost = card.cloneNode(true);
        ghost.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
        ghost.classList.remove('is-just-settled', 'is-drag-placeholder');
        ghost.classList.add('reorder-drag-ghost');
        ghost.style.width = `${sourceRect.width}px`;
        ghost.style.height = `${sourceRect.height}px`;
        ghost.style.left = `${sourceRect.left}px`;
        ghost.style.top = `${sourceRect.top}px`;

        const ghostBadge = document.createElement('div');
        ghostBadge.className = 'drag-ghost-pos-pill';
        ghostBadge.textContent = `Moving → #${originIndex + 1}`;
        ghost.appendChild(ghostBadge);
        document.body.appendChild(ghost);

        const placeholderOverlay = document.createElement('div');
        placeholderOverlay.className = 'drag-placeholder-overlay';
        placeholderOverlay.innerHTML = `<span>Settle at #${originIndex + 1}</span>`;
        card.classList.add('is-drag-placeholder');
        card.appendChild(placeholderOverlay);

        document.body.classList.add('is-grid-reordering');
        suppressReorderClickUntil = Date.now() + 600;
        try { if (navigator.vibrate) navigator.vibrate(16); } catch {}

        dragSession = {
          gridEl,
          card,
          movedId,
          movedName,
          originIndex,
          sourceRect,
          pointerOffsetX,
          pointerOffsetY,
          ghost,
          ghostBadge,
          placeholderOverlay,
          scrollRaf: 0
        };
        activeReorderDrag = dragSession;

        const updateGhostAndSlot = (cx, cy) => {
          if (!dragSession) return;
          const dx = cx - dragSession.pointerOffsetX - dragSession.sourceRect.left;
          const dy = cy - dragSession.pointerOffsetY - dragSession.sourceRect.top;
          dragSession.ghost.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1.04)`;

          const curCards = Array.from(gridEl.querySelectorAll('.is-reorderable-card'));
          const currentIdx = curCards.indexOf(card);
          const targetIdx = findDropTargetIndex(gridEl, curCards, cx, cy);

          if (targetIdx !== -1 && targetIdx !== currentIdx) {
            const oldRects = new Map();
            curCards.forEach(c => {
              if (c !== card) oldRects.set(c, c.getBoundingClientRect());
            });

            if (targetIdx > currentIdx) {
              gridEl.insertBefore(card, curCards[targetIdx].nextSibling);
            } else {
              gridEl.insertBefore(card, curCards[targetIdx]);
            }

            refreshLiveReorderBadges(gridEl);
            const newPos = targetIdx + 1;
            dragSession.ghostBadge.textContent = `Moving → #${newPos}`;
            const spanEl = dragSession.placeholderOverlay.querySelector('span');
            if (spanEl) spanEl.textContent = `Settle at #${newPos}`;

            const animatedCards = [];
            curCards.forEach(c => {
              if (c === card) return;
              const oldR = oldRects.get(c);
              const newR = c.getBoundingClientRect();
              if (!oldR) return;
              const shiftX = oldR.left - newR.left;
              const shiftY = oldR.top - newR.top;
              if (Math.abs(shiftX) > 0.5 || Math.abs(shiftY) > 0.5) {
                c.style.transition = 'none';
                c.style.transform = `translate3d(${shiftX}px, ${shiftY}px, 0)`;
                animatedCards.push(c);
              }
            });

            if (animatedCards.length > 0) {
              void gridEl.offsetHeight;
              requestAnimationFrame(() => {
                animatedCards.forEach(c => {
                  c.style.transition = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
                  c.style.transform = 'translate3d(0, 0, 0)';
                });
                setTimeout(() => {
                  animatedCards.forEach(c => {
                    if (!c.classList.contains('is-drag-placeholder')) {
                      c.style.transition = '';
                      c.style.transform = '';
                    }
                  });
                }, 240);
              });
            }

            try { if (navigator.vibrate) navigator.vibrate(10); } catch {}
          }
        };

        const runAutoScroll = () => {
          if (!dragSession) return;
          const vh = window.innerHeight || document.documentElement.clientHeight || 720;
          const edgeZone = 84;
          let delta = 0;
          if (lastY < edgeZone) {
            delta = -Math.ceil(((edgeZone - lastY) / edgeZone) * 14);
          } else if (lastY > vh - edgeZone) {
            delta = Math.ceil(((lastY - (vh - edgeZone)) / edgeZone) * 14);
          }
          if (delta !== 0) {
            window.scrollBy(0, delta);
            updateGhostAndSlot(lastX, lastY);
          }
          dragSession.scrollRaf = requestAnimationFrame(runAutoScroll);
        };

        dragSession.updateGhostAndSlot = updateGhostAndSlot;
        dragSession.scrollRaf = requestAnimationFrame(runAutoScroll);
        updateGhostAndSlot(lastX, lastY);
      };

      const finishDrag = async (commit) => {
        const session = dragSession;
        dragSession = null;
        clearPendingListeners();

        if (!session) return;
        if (session.scrollRaf) cancelAnimationFrame(session.scrollRaf);
        document.body.classList.remove('is-grid-reordering');
        suppressReorderClickUntil = Date.now() + 450;

        if (session.ghost && session.ghost.parentNode) {
          session.ghost.parentNode.removeChild(session.ghost);
        }
        if (session.placeholderOverlay && session.placeholderOverlay.parentNode) {
          session.placeholderOverlay.parentNode.removeChild(session.placeholderOverlay);
        }
        session.card.classList.remove('is-drag-placeholder');

        if (!commit) {
          // Restore original DOM slot
          const curCards = Array.from(gridEl.querySelectorAll('.is-reorderable-card')).filter(c => c !== session.card);
          const refNode = curCards[session.originIndex] || null;
          gridEl.insertBefore(session.card, refNode);
          refreshLiveReorderBadges(gridEl);
          activeReorderDrag = null;
          if (pendingDeferredMenuRender) {
            pendingDeferredMenuRender = false;
            renderCategories();
            renderDishes();
          }
          return;
        }

        const finalCards = Array.from(gridEl.querySelectorAll('.is-reorderable-card'));
        const orderedIds = finalCards.map(c => c.getAttribute('data-reorder-id')).filter(Boolean);
        const finalIndex = orderedIds.indexOf(session.movedId);

        session.card.classList.add('is-just-settled');
        setTimeout(() => session.card.classList.remove('is-just-settled'), 380);
        activeReorderDrag = null;

        if (finalIndex !== -1 && finalIndex !== session.originIndex && typeof opts.onCommitOrder === 'function') {
          try {
            await opts.onCommitOrder(orderedIds, {
              movedId: session.movedId,
              movedName: session.movedName,
              fromPos: session.originIndex + 1,
              toPos: finalIndex + 1
            });
          } catch {}
        } else if (pendingDeferredMenuRender) {
          pendingDeferredMenuRender = false;
          renderCategories();
          renderDishes();
        }
      };

      const onPointerMove = (ev) => {
        lastX = ev.clientX;
        lastY = ev.clientY;
        const dist = Math.hypot(lastX - startX, lastY - startY);
        if (!dragSession) {
          if (startedOnHandle || inReorderMode || !isTouch) {
            const threshold = startedOnHandle || inReorderMode ? 5 : 9;
            if (dist > threshold) {
              startDragging();
            }
          } else if (dist > 8) {
            // Touch user is scrolling the page: cancel long-press immediately
            clearPendingListeners();
          }
          return;
        }
        dragSession.updateGhostAndSlot(lastX, lastY);
      };

      const onTouchMoveGuard = (ev) => {
        if (dragSession) {
          ev.preventDefault();
        } else if (ev.touches && ev.touches[0]) {
          const dist = Math.hypot(ev.touches[0].clientX - startX, ev.touches[0].clientY - startY);
          if (!startedOnHandle && !inReorderMode && dist > 8) {
            clearPendingListeners();
          } else if (startedOnHandle || inReorderMode) {
            ev.preventDefault();
          }
        }
      };

      const onPointerUp = () => {
        if (dragSession) {
          finishDrag(true);
        } else {
          clearPendingListeners();
        }
      };

      const onPointerCancel = () => {
        if (dragSession) {
          finishDrag(false);
        } else {
          clearPendingListeners();
        }
      };

      const onKeyDown = (ev) => {
        if (ev.key === 'Escape' && dragSession) {
          ev.preventDefault();
          finishDrag(false);
        }
      };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('keydown', onKeyDown);
      if (isTouch) {
        window.addEventListener('touchmove', onTouchMoveGuard, { passive: false });
      }

      if (startedOnHandle || inReorderMode || isTouch) {
        const delayMs = (startedOnHandle || inReorderMode) ? 210 : 270;
        longPressTimer = setTimeout(() => {
          startDragging();
        }, delayMs);
      }
    });
  }

  async function commitCategoryReorder(orderedIds, meta) {
    try {
      await dataService.reorderCategories(orderedIds);
      renderCategories();
      renderDishes();
      if (typeof renderCorners === 'function') renderCorners();
      if (meta && meta.fromPos !== meta.toPos) {
        const msg = meta.toPos < meta.fromPos
          ? `✅ "${meta.movedName}" placed at #${meta.toPos} (pushed #${meta.toPos}–#${meta.fromPos - 1} one # higher)`
          : `✅ "${meta.movedName}" settled at #${meta.toPos}`;
        showToast(msg, 'success');
      }
    } catch (err) {
      renderCategories();
      showToast(`⚠️ Could not save category order: ${err?.message || err}`, 'error');
    }
  }

  async function commitDishReorder(orderedIds, meta) {
    try {
      await dataService.reorderDishes(orderedIds);
      renderDishes();
      renderCategories();
      if (meta && meta.fromPos !== meta.toPos) {
        const msg = meta.toPos < meta.fromPos
          ? `✅ "${meta.movedName}" placed at #${meta.toPos} (shifted others one # higher)`
          : `✅ "${meta.movedName}" settled at #${meta.toPos}`;
        showToast(msg, 'success');
      }
    } catch (err) {
      renderDishes();
      showToast(`⚠️ Could not save dish order: ${err?.message || err}`, 'error');
    }
  }

  if (btnReorderCategoriesToggle) {
    btnReorderCategoriesToggle.addEventListener('click', () => {
      reorderModeState.categories = !reorderModeState.categories;
      syncReorderToggleUI('categories', btnReorderCategoriesToggle, categoriesGrid, getMainMenuCategories().length > 1);
      if (reorderModeState.categories) {
        showToast('↕️ Drag any category card and drop it at the # you want. Tap Done when finished.', 'info');
      }
    });
  }
  if (btnReorderCatDishesToggle) {
    btnReorderCatDishesToggle.addEventListener('click', () => {
      reorderModeState.categoryDishes = !reorderModeState.categoryDishes;
      syncReorderToggleUI('categoryDishes', btnReorderCatDishesToggle, categoryDishesGrid, !catDishSearchQuery);
      if (reorderModeState.categoryDishes) {
        showToast('↕️ Drag any dish card and drop it at the # you want. Tap Done when finished.', 'info');
      }
    });
  }
  if (btnReorderGlobalDishesToggle) {
    btnReorderGlobalDishesToggle.addEventListener('click', () => {
      reorderModeState.globalDishes = !reorderModeState.globalDishes;
      syncReorderToggleUI(
        'globalDishes',
        btnReorderGlobalDishesToggle,
        globalDishesResultsGrid,
        Boolean(showingAllItemsOrder && !globalDishSearchQuery && !showingOutOfStockOnly)
      );
      if (reorderModeState.globalDishes) {
        showToast('↕️ Drag any dish card and drop it at the # you want. Tap Done when finished.', 'info');
      }
    });
  }

  function syncSpeakOrderButtons() {
    if (!ordersContainer) return;
    ordersContainer.querySelectorAll('.btn-speak-order').forEach(btn => {
      const btnNormId = String(btn.getAttribute('data-id') || '').trim().replace(/^#/, '');
      const active = Boolean(speakingOrderId && btnNormId === speakingOrderId);
      btn.classList.toggle('is-speaking', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.title = active ? 'Stop reading items' : 'Speak item names aloud';
      const icon = btn.querySelector('i');
      if (icon) {
        icon.className = `fa-solid ${active ? 'fa-volume-xmark' : 'fa-volume-high'}`;
      }
    });
  }

  function toggleSpeakOrder(order) {
    if (!order) return;
    const normId = String(order.id || '').trim().replace(/^#/, '');
    if (speakingOrderId && speakingOrderId === normId) {
      speakingOrderId = '';
      stopOrderSpeech();
      syncSpeakOrderButtons();
      return;
    }

    const speechText = buildKitchenOrderSpeechText(order, { resolveComboParts: resolveOrderItemComboItems });
    if (!speechText) {
      showToast('No items available to read aloud.', 'info');
      return;
    }

    speakingOrderId = normId;
    syncSpeakOrderButtons();

    const started = speakOrderSpeechText(speechText, {
      onEnd: () => {
        if (speakingOrderId === normId) {
          speakingOrderId = '';
          syncSpeakOrderButtons();
        }
      },
      onError: () => {
        if (speakingOrderId === normId) {
          speakingOrderId = '';
          syncSpeakOrderButtons();
        }
      }
    });

    if (!started) {
      speakingOrderId = '';
      syncSpeakOrderButtons();
      showToast('Voice readout is not supported on this browser.', 'info');
    }
  }

  // Separate Savera Main Menu categories & dishes from Corner-owned menus (Corners stay strictly inside #view-corners)
  function isCornerOwnedCategory(cat) {
    return Boolean(cat && String(cat.cornerId || cat.corner_id || '').trim());
  }

  function getMainMenuCategories(categoriesList) {
    const list = Array.isArray(categoriesList) ? categoriesList : (dataService.getCategories() || []);
    return list.filter(c => !isCornerOwnedCategory(c));
  }

  function getCornerCategoryKeysSet(categoriesList) {
    const list = Array.isArray(categoriesList) ? categoriesList : (dataService.getCategories() || []);
    const keys = new Set();
    list.forEach(c => {
      if (!isCornerOwnedCategory(c)) return;
      if (c.id) keys.add(String(c.id).trim().toLowerCase());
      if (c.slug) keys.add(String(c.slug).trim().toLowerCase());
    });
    return keys;
  }

  function isCornerOwnedDish(dish, cornerCatKeys = null) {
    if (!dish) return false;
    if (String(dish.cornerId || dish.corner_id || '').trim()) return true;
    const keys = cornerCatKeys || getCornerCategoryKeysSet();
    const dCat = String(dish.category || '').trim().toLowerCase();
    return Boolean(dCat && keys.has(dCat));
  }

  function getMainMenuDishes(dishesList, categoriesList) {
    const list = Array.isArray(dishesList) ? dishesList : (dataService.getDishes() || []);
    const keys = getCornerCategoryKeysSet(categoriesList);
    return list.filter(d => !isCornerOwnedDish(d, keys));
  }

  function syncOutOfStockBadgeCount(dishesList) {
    const rawList = Array.isArray(dishesList) ? dishesList : (dataService.getDishes() || []);
    const list = getMainMenuDishes(rawList);
    const outCount = list.filter(d => d && d.inStock === false).length;
    if (adminOutOfStockCount) adminOutOfStockCount.textContent = String(outCount);
    if (btnAdminOutOfStockFilter) {
      btnAdminOutOfStockFilter.classList.toggle('has-out-of-stock', outCount > 0);
    }
    return outCount;
  }

  let currentOpenedCategorySlug = null;
  let catDishSearchQuery = '';

  // Safe fallback bindings
  const dishesGrid = categoryDishesGrid;
  const dishesCountBadge = catDetailCount;
  const dishSearchInput = catDishSearchInput;
  const btnClearDishSearch = btnClearCatDishSearch;
  const dishCategoryFilter = document.getElementById('dish-category-filter');
  const categoryFilterPills = document.getElementById('category-filter-pills');
  const dishesEmptyState = catDishesEmptyState;
  const btnOpenAddDish = btnCatAddDish;
  const btnEmptyAddDish = btnCatEmptyAddDish;

  // Dish Modal Elements
  const modalDishBackdrop = document.getElementById('modal-dish-backdrop');
  const formDish = document.getElementById('form-dish');
  const btnSaveDish = document.getElementById('btn-save-dish');
  let isSubmittingDish = false;
  let isUploadingDishPhoto = false;
  const dishModalTitle = document.getElementById('dish-modal-title');
  const dishModalIcon = document.getElementById('dish-modal-icon');
  const dishModalSub = document.getElementById('dish-modal-sub');
  const dishEditId = document.getElementById('dish-edit-id');
  const dishIsComboInput = document.getElementById('input-dish-is-combo');
  const dishNameInput = document.getElementById('dish-name-input');
  const dishCategorySelect = document.getElementById('dish-category-select');
  const dishCornerSelect = document.getElementById('dish-corner-select');
  const dishTwoPriceRow = document.getElementById('dish-two-price-row');
  const dishCornerPriceInput = document.getElementById('dish-corner-price-input');
  const dishOwnerMarkupInput = document.getElementById('dish-owner-markup-input');
  const dishSummaryCustomerPrice = document.getElementById('dish-summary-customer-price');
  const dishSummaryCornerPrice = document.getElementById('dish-summary-corner-price');
  const dishSummaryCommission = document.getElementById('dish-summary-commission');
  const dishPriceLabelText = document.getElementById('dish-price-label-text');
  const dishPriceHint = document.getElementById('dish-price-hint');
  const dishPriceInput = document.getElementById('dish-price-input');
  const inputDishHasPortions = document.getElementById('input-dish-has-portions');
  const dishPortionsEditor = document.getElementById('dish-portions-editor');
  const dishSinglePriceRow = document.getElementById('dish-single-price-row');
  const dishDefaultPortionSelect = document.getElementById('dish-default-portion-select');
  const dishHalfBox = document.getElementById('dish-portion-box-half');
  const dishHalfInStock = document.getElementById('dish-half-instock');
  const dishHalfInStockLabel = document.getElementById('dish-half-instock-label');
  const dishHalfCornerRow = document.getElementById('dish-half-corner-row');
  const dishHalfCornerPriceInput = document.getElementById('dish-half-corner-price-input');
  const dishHalfOwnerMarkupInput = document.getElementById('dish-half-owner-markup-input');
  const dishHalfPriceInput = document.getElementById('dish-half-price-input');
  const dishHalfOriginalPriceInput = document.getElementById('dish-half-original-price-input');
  const dishFullBox = document.getElementById('dish-portion-box-full');
  const dishFullInStock = document.getElementById('dish-full-instock');
  const dishFullInStockLabel = document.getElementById('dish-full-instock-label');
  const dishFullCornerRow = document.getElementById('dish-full-corner-row');
  const dishFullCornerPriceInput = document.getElementById('dish-full-corner-price-input');
  const dishFullOwnerMarkupInput = document.getElementById('dish-full-owner-markup-input');
  const dishFullPriceInput = document.getElementById('dish-full-price-input');
  const dishFullOriginalPriceInput = document.getElementById('dish-full-original-price-input');
  const dishSplitPairBar = document.getElementById('dish-split-pair-bar');
  const dishSplitPairSummary = document.getElementById('dish-split-pair-summary');
  const btnSplitDishPair = document.getElementById('btn-split-dish-pair');
  const btnMergeHalfFullPairs = document.getElementById('btn-merge-half-full-pairs');
  const mergePairsCountBadge = document.getElementById('merge-pairs-count-badge');
  const modalMergePortionsBackdrop = document.getElementById('modal-merge-portions-backdrop');
  const modalMergePortionsClose = document.getElementById('modal-merge-portions-close');
  const mergePairsStatusNote = document.getElementById('merge-pairs-status-note');
  const mergePairsList = document.getElementById('merge-pairs-list');
  const mergePairsEmpty = document.getElementById('merge-pairs-empty');
  const btnCancelMergePortions = document.getElementById('btn-cancel-merge-portions');
  const btnConfirmMergePortions = document.getElementById('btn-confirm-merge-portions');
  const catCornerSelect = document.getElementById('cat-corner-select');
  const dishOriginalPriceInput = document.getElementById('dish-original-price-input');
  const dishSortOrderInput = document.getElementById('dish-sort-order-input');
  const dishBadgeInput = document.getElementById('dish-badge-input');
  const dishBadgeCustomInput = document.getElementById('dish-badge-custom-input');
  const dishTimeGroup = document.getElementById('dish-time-group');
  const dishCornerPrepNote = document.getElementById('dish-corner-prep-note');
  const dishTimeInput = document.getElementById('dish-time-input');
  const dishCaloriesInput = document.getElementById('dish-calories-input');
  const btnDishKcalAuto = document.getElementById('btn-dish-kcal-auto');
  const dishDietInput = document.getElementById('dish-diet-input');
  const dishSpiceModeInput = document.getElementById('dish-spice-mode');
  const dishSpiceLabelInput = document.getElementById('dish-spice-label-input');
  const dishSpiceOptionsInput = document.getElementById('dish-spice-options-input');
  const dishSpiceInputsWrap = document.getElementById('dish-spice-inputs-wrap');
  const dishSauceModeInput = document.getElementById('dish-sauce-mode');
  const dishSauceLabelInput = document.getElementById('dish-sauce-label-input');
  const dishSauceOptionsInput = document.getElementById('dish-sauce-options-input');
  const dishSauceInputsWrap = document.getElementById('dish-sauce-inputs-wrap');
  const dishIngredientsModeInput = document.getElementById('dish-ingredients-mode');
  const dishIngredientsInput = document.getElementById('dish-ingredients-input');
  const dishIngredientsInputsWrap = document.getElementById('dish-ingredients-inputs-wrap');
  const adminDishOptionsSummary = document.getElementById('admin-dish-options-summary');
  const btnDishOptionsReset = document.getElementById('btn-dish-options-reset');
  let dishCaloriesManuallyEdited = false;
  const dishDescGroup = document.getElementById('dish-desc-group');
  const dishDescInput = document.getElementById('dish-desc-input');
  const dishComboItemsGroup = document.getElementById('dish-combo-items-group');
  const dishComboItemInput = document.getElementById('dish-combo-item-input');
  const btnAddComboItem = document.getElementById('btn-add-combo-item');
  const dishComboChipsList = document.getElementById('dish-combo-chips-list');
  const comboItemsCountPill = document.getElementById('combo-items-count-pill');
  const comboLegacyConvertBar = document.getElementById('combo-legacy-convert-bar');
  const btnSplitComboDesc = document.getElementById('btn-split-combo-desc');
  let currentComboItems = [];
  let editingComboChipIndex = -1;
  const dishPreviewImg = document.getElementById('dish-preview-img');
  const dishImageUrl = document.getElementById('dish-image-url');
  const dishFileUpload = document.getElementById('dish-file-upload');
  const fileChosenText = document.getElementById('file-chosen-text');
  const presetImagesStrip = document.getElementById('preset-images-strip');
  const modalDishClose = document.getElementById('modal-dish-close');
  const btnCancelDish = document.getElementById('btn-cancel-dish');
  const btnModalDeleteDish = document.getElementById('btn-modal-delete-dish');
  const modalDishStockBtn = document.getElementById('modal-dish-stock-btn');
  const modalDishStockDot = document.getElementById('modal-dish-stock-dot');
  const modalDishStockLabel = document.getElementById('modal-dish-stock-label');
  const dishStockHidden = document.getElementById('dish-stock-hidden');

  // DOM Elements - Order Modal (Pop up from below - Read-only ticket receipt)
  const modalOrderBackdrop = document.getElementById('modal-order-backdrop');
  const modalOrderClose = document.getElementById('modal-order-close');
  const btnCancelOrder = document.getElementById('btn-cancel-order');
  const btnModalAdvanceStatus = document.getElementById('btn-modal-advance-status');
  const btnModalAdvanceText = document.getElementById('btn-modal-advance-text');
  const orderModalTitle = document.getElementById('order-modal-title');
  const orderModalStatusBadge = document.getElementById('order-modal-status-badge');
  const orderModalTimeSub = document.getElementById('order-modal-time-sub');
  const orderEditId = document.getElementById('order-edit-id');
  const orderDetailCustomer = document.getElementById('order-detail-customer');
  const orderDetailEta = document.getElementById('order-detail-eta');
  const orderDetailAddress = document.getElementById('order-detail-address');
  const orderDetailNotesCard = document.getElementById('order-detail-notes-card');
  const orderDetailNotes = document.getElementById('order-detail-notes');
  const orderEditItemsCount = document.getElementById('order-edit-items-count');
  const orderItemsReadonlyList = document.getElementById('order-items-readonly-list');
  const orderDetailTotal = document.getElementById('order-detail-total');
  const orderStatusStepPills = document.querySelectorAll('.order-status-step-pill');

  // DOM Elements - Orders
  const ordersContainer = document.getElementById('orders-cards-container');
  const ordersEmptyState = document.getElementById('orders-empty-state');
  const ordersEmptyTitle = document.getElementById('orders-empty-title');
  const ordersEmptyDesc = document.getElementById('orders-empty-desc');
  const ordersEmptyActions = document.getElementById('orders-empty-actions');
  const orderSearchInput = document.getElementById('order-search-input');
  const ordersStatusTabs = document.getElementById('orders-status-tabs');
  const ordersDateBar = document.getElementById('orders-date-bar');
  const adminOrderDateInput = document.getElementById('admin-order-date-input');
  const btnOrderDatePrev = document.getElementById('btn-order-date-prev');
  const btnOrderDateNext = document.getElementById('btn-order-date-next');
  const ordersDateSummaryPill = document.getElementById('orders-date-summary-pill');
  const ordersDateSummaryText = document.getElementById('orders-date-summary-text');
  const adminOrderSortSelect = document.getElementById('admin-order-sort-select');
  const btnRefreshOrders = document.getElementById('btn-refresh-orders');
  const btnCreateOrderDemo = document.getElementById('btn-create-order-demo');
  const btnMockOrderHeader = document.getElementById('btn-mock-order');
  const btnEmptyMakeOrder = document.getElementById('btn-empty-make-order');
  const pendingOverdueAlertBanner = document.getElementById('pending-overdue-alert-banner');
  const overdueBannerTitle = document.getElementById('overdue-banner-title');
  const overdueBannerSub = document.getElementById('overdue-banner-sub');
  const btnOverdueQuickAccept = document.getElementById('btn-overdue-quick-accept');
  const btnOverdueQuickView = document.getElementById('btn-overdue-quick-view');
  const noRiderAlertBanner = document.getElementById('no-rider-alert-banner');
  const noRiderBannerTitle = document.getElementById('no-rider-banner-title');
  const noRiderBannerSub = document.getElementById('no-rider-banner-sub');
  const btnNoRiderStopAlarm = document.getElementById('btn-no-rider-stop-alarm');
  const btnNoRiderView = document.getElementById('btn-no-rider-view');

  // KPI Elements
  const kpiTotalOrders = document.getElementById('kpi-total-orders');
  const kpiAcceptedOrders = document.getElementById('kpi-accepted-orders');
  const kpiCookingOrders = document.getElementById('kpi-cooking-orders');
  const kpiReadyOrders = document.getElementById('kpi-ready-orders');
  const kpiOutOrders = document.getElementById('kpi-out-orders');
  const kpiDeliveredOrders = document.getElementById('kpi-delivered-orders');
  const kpiTotalRevenue = document.getElementById('kpi-total-revenue');

  // Toast Container
  const toastContainer = document.getElementById('toast-container');

  // ========================================================
  // 1. FOUR-BUTTON SIGNATURE CAPSULE NAVIGATION SYSTEM
  // ========================================================
  function switchView(targetView, recordStep = true) {
    const previousView = activeView;
    activeView = targetView;
    if (previousView !== targetView) {
      exitAllReorderModes();
    }

    // Remove active state from all views and buttons
    [viewMenu, viewOrders, viewHours, viewOffers, viewDelivery, viewCorners].forEach(v => v && v.classList.remove('active'));
    [topBtnMenu, topBtnOrders, topBtnHours].forEach(b => b && b.classList.remove('active'));
    [capsuleBtnMenu, capsuleBtnOrders, capsuleBtnHours, capsuleBtnOffers, capsuleBtnDelivery, capsuleBtnCorners].forEach(b => b && b.classList.remove('active'));

    if (targetView === 'view-orders') {
      if (viewOrders) viewOrders.classList.add('active');
      if (topBtnOrders) topBtnOrders.classList.add('active');
      if (capsuleBtnOrders) capsuleBtnOrders.classList.add('active');
      renderOrders();
      dataService.syncOrdersFromSupabase().then(() => {
        scanAndDetectNewOrders();
        renderOrders();
        updateOrderBadges();
      }).catch(() => {});
      // Remove other view steps from back stack
      ['view-menu', 'view-hours', 'view-offers', 'view-delivery', 'view-corners'].forEach(v => backNav.removeStep('admin-view-' + v));
      backNav.removeStepDirect('category-detail');
      backNav.removeStepDirect('corner-menu-detail');
    } else if (targetView === 'view-menu') {
      if (viewMenu) viewMenu.classList.add('active');
      if (topBtnMenu) topBtnMenu.classList.add('active');
      if (capsuleBtnMenu) capsuleBtnMenu.classList.add('active');
      if (typeof updateReturnStockDailyUI === 'function') updateReturnStockDailyUI();
      if (typeof dataService.reconcileDailyStockIfNeeded === 'function') {
        dataService.reconcileDailyStockIfNeeded().catch(() => {});
      }
      renderCategories();
      renderDishes();
    } else if (targetView === 'view-hours') {
      if (viewHours) viewHours.classList.add('active');
      if (topBtnHours) topBtnHours.classList.add('active');
      if (capsuleBtnHours) capsuleBtnHours.classList.add('active');
      renderHoursAndRush();
    } else if (targetView === 'view-offers') {
      if (viewOffers) viewOffers.classList.add('active');
      if (capsuleBtnOffers) capsuleBtnOffers.classList.add('active');
      renderOffers();
    } else if (targetView === 'view-delivery') {
      if (viewDelivery) viewDelivery.classList.add('active');
      if (capsuleBtnDelivery) capsuleBtnDelivery.classList.add('active');
      renderDeliveryOptions();
    } else if (targetView === 'view-corners') {
      if (viewCorners) viewCorners.classList.add('active');
      if (capsuleBtnCorners) capsuleBtnCorners.classList.add('active');
      if (typeof renderCorners === 'function') renderCorners();
      if (typeof renderCornerMenuPanel === 'function' && currentOpenedCornerMenuId) renderCornerMenuPanel();
      if (typeof dataService.listCorners === 'function') {
        dataService.listCorners().then(() => {
          if (typeof renderCorners === 'function') renderCorners();
          if (typeof renderCornerMenuPanel === 'function' && currentOpenedCornerMenuId) renderCornerMenuPanel();
        }).catch(() => {});
      }
    }

    if (targetView !== 'view-orders') {
      ['view-menu', 'view-hours', 'view-offers', 'view-delivery', 'view-corners'].forEach(v => {
        if (v !== targetView) backNav.removeStepDirect('admin-view-' + v);
      });
      if (targetView !== 'view-menu') {
        backNav.removeStepDirect('category-detail');
      }
      if (targetView !== 'view-corners') {
        backNav.removeStepDirect('corner-menu-detail');
      }
      if (recordStep) {
        backNav.pushStep('admin-view-' + targetView, () => switchView('view-orders', false));
      }
    }

    try {
      sessionStorage.setItem('quickbite_admin_tab', targetView);
    } catch {}

    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  if (topBtnMenu) topBtnMenu.addEventListener('click', () => switchView('view-menu'));
  if (topBtnOrders) topBtnOrders.addEventListener('click', () => switchView('view-orders'));
  if (topBtnHours) topBtnHours.addEventListener('click', () => switchView('view-hours'));

  document.querySelectorAll('.capsule-nav-btn[data-target]').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-target');
      if (target) switchView(target);
    });
  });

  // Update order count badges (strictly active orders in kitchen pipeline)
  function isMainKitchenOrderVisible(order) {
    if (!order) return false;
    const scope = String(order.orderScope || order.order_scope || order.addressDetails?.orderScope || 'main_only').toLowerCase();
    return scope !== 'outside_only';
  }

  function isMixedOrderMainReady(order) {
    if (!order) return false;
    const scope = String(order.orderScope || order.order_scope || order.addressDetails?.orderScope || 'main_only').toLowerCase();
    if (scope !== 'mixed') return false;
    const cs = order.cornerStatuses || order.corner_statuses || order.addressDetails?.cornerStatuses;
    return String(cs?.main?.status || '').toLowerCase() === 'ready';
  }

  function getOrderRejectedCornerSlots(order) {
    if (!order) return [];
    const cs = order.cornerStatuses || order.corner_statuses || order.addressDetails?.cornerStatuses;
    if (!cs || typeof cs !== 'object') return [];
    const out = [];
    for (const [key, slot] of Object.entries(cs)) {
      if (String(slot?.status || '').toLowerCase() === 'rejected') {
        out.push({
          key,
          cornerName: slot?.cornerName || key,
          reason: slot?.rejectionReason || 'Out of stock'
        });
      }
    }
    return out;
  }

  function reconcileServerAdvanceUI(orderId, targetNext, resOrder, { isModal = false } = {}) {
    const effStatus = resOrder?.status || targetNext;
    const effLabel = resOrder?.status_label || resOrder?.statusLabel || '';
    if (effStatus === 'cooking' && targetNext === 'ready_for_pickup') {
      showToast(`⏳ Savera items packed! ${effLabel || 'Waiting for Outside Corner handover before notifying riders.'}`, 'info');
      const latestOrder = (dataService.getOrderById ? dataService.getOrderById(orderId) : null) || dataService.getOrders().find(o => o.id === orderId);
      if (latestOrder && (isModal || (orderEditId && orderEditId.value === orderId))) {
        updateModalStatusUI(latestOrder);
      }
      renderOrders();
      checkOverduePendingOrders();
      updateOrderBadges();
    }
  }

  function updateOrderBadges() {
    const orders = dataService.getOrders();
    const activeCount = orders.filter(o => isMainKitchenOrderVisible(o) && ['pending', 'accepted', 'cooking', 'ready_for_pickup', 'on_the_way'].includes(o.status)).length;
    if (topOrderCounter) topOrderCounter.textContent = activeCount;
    if (capsuleOrderBadge) capsuleOrderBadge.textContent = activeCount;
    if (capsuleBtnOrders && capsuleBtnOrders.classList) {
      capsuleBtnOrders.classList.toggle('has-live-orders', activeCount > 0);
    }
    updateAppBadge(activeCount);

    // Update capsule offer, delivery & corners badges
    const settings = dataService.getSettings();
    if (capsuleOfferBadge) {
      capsuleOfferBadge.style.display = (settings.offerActive || settings.unlockedDealsEnabled) ? 'inline-block' : 'none';
    }
    const capsuleDeliveryBadge = document.getElementById('capsule-delivery-badge');
    if (capsuleDeliveryBadge) {
      capsuleDeliveryBadge.style.display = (settings.freeDeliveryEnabled) ? 'inline-block' : 'none';
    }
    const capsuleCornersBadge = document.getElementById('capsule-corners-badge');
    if (capsuleCornersBadge && typeof dataService.getKitchenEnabledCorners === 'function') {
      const enabledCount = dataService.getKitchenEnabledCorners().length;
      capsuleCornersBadge.textContent = enabledCount;
      capsuleCornersBadge.style.display = enabledCount > 0 ? 'inline-block' : 'none';
    }
  }

  // ========================================================
  // 2. CATEGORY MANAGEMENT
  // ========================================================
  function renderCategories() {
    if (activeReorderDrag && activeReorderDrag.gridEl === categoriesGrid) {
      pendingDeferredMenuRender = true;
      return;
    }
    const allCategories = dataService.getCategories();
    const rawDishes = dataService.getDishes();
    const categories = getMainMenuCategories(allCategories);
    const dishes = getMainMenuDishes(rawDishes, allCategories);
    syncOutOfStockBadgeCount(rawDishes);

    if (categoriesCountBadge) {
      categoriesCountBadge.textContent = `${categories.length} Categories`;
    }

    // Render category cards (touch to open category, drag ⋮⋮ or long-press to reorder)
    if (categoriesGrid) {
      const hasComboCategory = categories.some(c => isComboCategory(c));
      const starterComboCardHtml = !hasComboCategory ? `
        <div class="category-admin-card combo-starter-card" id="btn-quick-create-combo-card" title="Click to add your first Combo Meal (shown first in menu)">
          <div class="cat-card-top">
            <div class="cat-emoji-badge">🍱</div>
            <span class="cat-first-pill">FIRST IN MENU</span>
          </div>
          <div class="cat-card-info">
            <h3 class="cat-info-title">Combos</h3>
            <span class="cat-info-count">Tap to add your first combo</span>
          </div>
          <div class="cat-card-touch-indicator">
            <span>+ Add Combo Meal</span>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="5" y1="12" x2="19" y2="12"></line>
              <polyline points="12 5 19 12 12 19"></polyline>
            </svg>
          </div>
        </div>
      ` : '';

      const canReorderCats = categories.length > 1;
      const regularCardsHtml = categories.map((cat, idx) => {
        const catPos = idx + 1;
        const dishCount = dishes.filter(d => d.category === cat.slug || d.category === cat.id).length;
        const isComboCat = isComboCategory(cat);
        const showFirstInMenuPill = isComboCat && catPos === 1;
        const catFirstBadgeHtml = showFirstInMenuPill
          ? '<span class="cat-first-pill">FIRST IN MENU</span>'
          : (isComboCat ? '<span class="cat-first-pill is-combo-tag">COMBO</span>' : '');
        const catCornerId = (cat.cornerId || cat.corner_id) ? String(cat.cornerId || cat.corner_id).trim().toLowerCase() : '';
        const catCornerObj = catCornerId && typeof dataService.getCornerById === 'function' ? dataService.getCornerById(catCornerId) : null;
        const catCornerBadgeHtml = catCornerObj
          ? `<span class="cat-corner-badge ${catCornerObj.cornerType === 'personal' ? 'is-personal' : 'is-outside'}">${catCornerObj.cornerType === 'personal' ? '❄️' : '🏪'} ${escapeHtml(catCornerObj.name)}</span>`
          : '';
        const safeName = escapeHtml(cat.name);
        const safeEmoji = escapeHtml(cat.emoji || '🍽️');
        const safeId = escapeHtml(cat.id);
        const safeSlug = escapeHtml(cat.slug);
        const resolvedImg = resolveAdminCategoryImageUrl(cat);
        const safeImg = escapeHtml(resolvedImg);
        const isRoundPhoto = isAdminRoundPhotoCategoryUrl(resolvedImg);
        const thumbHtml = resolvedImg
          ? `<div class="cat-emoji-badge cat-admin-thumb${isRoundPhoto ? ' is-round-photo' : ''}" style="width: 44px; height: 44px; min-width: 44px; border-radius: ${isRoundPhoto ? '50%' : '0'}; overflow: ${isRoundPhoto ? 'hidden' : 'visible'}; border: none; padding: 0; display: flex; align-items: center; justify-content: center; background: transparent;${isRoundPhoto ? ' box-shadow: 0 3px 8px rgba(0, 0, 0, 0.14);' : ''}">
               <img src="${safeImg}" alt="${safeName}" style="width: 100%; height: 100%; object-fit: ${isRoundPhoto ? 'cover' : 'contain'}; border-radius: ${isRoundPhoto ? '50%' : '0'}; background: transparent;${isRoundPhoto ? '' : ' filter: drop-shadow(0 3px 6px rgba(0, 0, 0, 0.16));'}" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';" />
               <span style="display: none; width: 100%; height: 100%; align-items: center; justify-content: center; font-size: 1.4rem;">${safeEmoji}</span>
             </div>`
          : `<div class="cat-emoji-badge">${safeEmoji}</div>`;

        return `
          <div class="category-admin-card is-reorderable-card ${isComboCat ? 'is-combo-cat' : ''}" data-id="${safeId}" data-slug="${safeSlug}" data-reorder-id="${safeId}" data-reorder-pos="${catPos}" data-reorder-name="${safeName}" title="Touch or click to open ${safeName} • Drag ⋮⋮ to place at any #">
            <div class="cat-card-top">
              ${thumbHtml}
              <div class="cat-action-btns">
                <button class="btn-icon-admin edit-cat-btn" data-id="${safeId}" title="Edit Category" aria-label="Edit Category">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
                  </svg>
                </button>
                <button class="btn-icon-admin delete delete-cat-btn" data-id="${safeId}" title="Delete Category" aria-label="Delete Category">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="3 6 5 6 21 6"></polyline>
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                    <line x1="10" y1="11" x2="10" y2="17"></line>
                    <line x1="14" y1="11" x2="14" y2="17"></line>
                  </svg>
                </button>
              </div>
            </div>
            <div class="cat-reorder-row">
              <button type="button"
                      class="drag-reorder-handle cat-drag-handle ${catPos <= 3 ? 'is-top-rank' : ''}"
                      data-id="${safeId}"
                      data-pos="${catPos}"
                      title="Grab &amp; drag to reorder, or tap to place at #"
                      aria-label="Reorder ${safeName}, position #${catPos}">
                <span class="drag-grip-dots" aria-hidden="true">⋮⋮</span>
                <span class="cat-order-pill">#${catPos}</span>
                <span class="drag-handle-hint">${canReorderCats ? 'Drag' : ''}</span>
              </button>
            </div>
            <div class="cat-card-info">
              <h3 class="cat-info-title">${safeName}${catFirstBadgeHtml}${catCornerBadgeHtml}</h3>
              <span class="cat-info-count">${dishCount} dish${dishCount === 1 ? '' : 'es'}</span>
            </div>
            <div class="cat-card-touch-indicator">
              <span>
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block; vertical-align:middle; margin-right:4px;">
                  <path d="M18 2v8"></path>
                  <path d="M14 2v4a4 4 0 0 0 8 0V2"></path>
                  <path d="M2 2v20"></path>
                  <path d="M2 2a4 4 0 0 1 4 4v4H2"></path>
                </svg>
                Open Category
              </span>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="5" y1="12" x2="19" y2="12"></line>
                <polyline points="12 5 19 12 12 19"></polyline>
              </svg>
            </div>
          </div>
        `;
      }).join('');

      categoriesGrid.innerHTML = starterComboCardHtml + regularCardsHtml;

      const quickComboCard = document.getElementById('btn-quick-create-combo-card');
      if (quickComboCard) {
        quickComboCard.addEventListener('click', (e) => {
          e.stopPropagation();
          openAddComboModal();
        });
      }

      // Attach Category Event Listeners
      categoriesGrid.querySelectorAll('.edit-cat-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = btn.getAttribute('data-id');
          openEditCategoryModal(id);
        });
      });

      categoriesGrid.querySelectorAll('.delete-cat-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = btn.getAttribute('data-id');
          deleteCategoryPrompt(id);
        });
      });

      // Touching/clicking category card opens it to add/remove food inside
      categoriesGrid.querySelectorAll('.category-admin-card').forEach(card => {
        if (card.id === 'btn-quick-create-combo-card') return;
        card.addEventListener('click', () => {
          if (Date.now() < suppressReorderClickUntil || reorderModeState.categories) return;
          const slug = card.getAttribute('data-slug');
          if (slug) {
            openCategoryDetail(slug);
          }
        });
      });

      syncReorderToggleUI('categories', btnReorderCategoriesToggle, categoriesGrid, canReorderCats);
      attachGridDragReorder(categoriesGrid, {
        enabled: canReorderCats,
        modeKey: 'categories',
        onCommitOrder: commitCategoryReorder
      });
    }

    // Update category dropdown in Add/Edit Dish Modal
    updateCategoryDropdowns(allCategories, dishCornerSelect?.value || '');
  }

  function populateCornerSelects() {
    const corners = typeof dataService.getCorners === 'function' ? dataService.getCorners() : [];
    const optsHtml = '<option value="">🍽️ Savera Main Kitchen</option>' + corners.map(c => {
      const tag = c.cornerType === 'personal' ? 'Inside Corner' : 'Outside Corner';
      return `<option value="${escapeHtml(c.id)}">${escapeHtml(c.emoji || '🏪')} ${escapeHtml(c.name)} (${tag})</option>`;
    }).join('');
    if (catCornerSelect) {
      const prev = catCornerSelect.value;
      catCornerSelect.innerHTML = optsHtml;
      catCornerSelect.value = prev || '';
    }
    if (dishCornerSelect) {
      const prev = dishCornerSelect.value;
      dishCornerSelect.innerHTML = optsHtml;
      dishCornerSelect.value = prev || '';
    }
  }

  function updateDishTwoPriceSummary(mainPrice, commission) {
    const safeMain = Math.max(0, Math.round(Number(mainPrice) || 0));
    const safeComm = Math.max(0, Math.round(Number(commission) || 0));
    const custTotal = safeMain + safeComm;
    if (dishSummaryCustomerPrice) dishSummaryCustomerPrice.textContent = `₹${custTotal}`;
    if (dishSummaryCornerPrice) dishSummaryCornerPrice.textContent = `₹${safeMain}`;
    if (dishSummaryCommission) dishSummaryCommission.textContent = `₹${safeComm}`;
  }

  function syncPortionBoxStockUI(checkboxEl, boxEl, labelEl) {
    const isInStock = !checkboxEl || checkboxEl.checked !== false;
    if (boxEl) boxEl.classList.toggle('is-portion-out', !isInStock);
    if (labelEl) labelEl.textContent = isInStock ? 'In Stock' : 'Out of Stock';
  }

  function recalcPortionCornerPrices() {
    const cid = String(dishCornerSelect?.value || '').trim().toLowerCase();
    const corner = cid && typeof dataService.getCornerById === 'function' ? dataService.getCornerById(cid) : null;
    const isOutside = Boolean(corner && corner.cornerType === 'outside');
    if (!isOutside) return;
    if (dishHalfCornerPriceInput && dishHalfOwnerMarkupInput && dishHalfPriceInput) {
      const hBase = Math.max(0, Math.round(Number(dishHalfCornerPriceInput.value) || 0));
      const hCut = Math.max(0, Math.round(Number(dishHalfOwnerMarkupInput.value) || 0));
      if (hBase > 0 || hCut > 0) dishHalfPriceInput.value = hBase + hCut;
    }
    if (dishFullCornerPriceInput && dishFullOwnerMarkupInput && dishFullPriceInput) {
      const fBase = Math.max(0, Math.round(Number(dishFullCornerPriceInput.value) || 0));
      const fCut = Math.max(0, Math.round(Number(dishFullOwnerMarkupInput.value) || 0));
      if (fBase > 0 || fCut > 0) dishFullPriceInput.value = fBase + fCut;
    }
  }

  function syncDishTwoPriceMode(cornerIdOverride = null) {
    const cid = String(cornerIdOverride !== null ? cornerIdOverride : (dishCornerSelect?.value || '')).trim().toLowerCase();
    if (dishTimeGroup) {
      dishTimeGroup.style.display = cid ? 'none' : 'block';
    }
    if (dishCornerPrepNote) {
      dishCornerPrepNote.style.display = cid ? 'block' : 'none';
    }
    if (!dishCornerSelect || !dishTwoPriceRow) return;
    const corner = cid && typeof dataService.getCornerById === 'function' ? dataService.getCornerById(cid) : null;
    const isOutside = Boolean(corner && corner.cornerType === 'outside');
    const hasPortions = Boolean(inputDishHasPortions?.checked);

    if (dishPortionsEditor) dishPortionsEditor.style.display = hasPortions ? 'block' : 'none';
    if (dishSinglePriceRow) dishSinglePriceRow.style.display = hasPortions ? 'none' : '';
    if (dishPriceInput) {
      dishPriceInput.required = !hasPortions;
      dishPriceInput.readOnly = isOutside;
      dishPriceInput.style.background = isOutside ? '#F9FAFB' : '';
    }
    if (dishHalfPriceInput) {
      dishHalfPriceInput.required = hasPortions;
      dishHalfPriceInput.readOnly = isOutside;
      dishHalfPriceInput.style.background = isOutside ? '#F9FAFB' : '';
    }
    if (dishFullPriceInput) {
      dishFullPriceInput.required = hasPortions;
      dishFullPriceInput.readOnly = isOutside;
      dishFullPriceInput.style.background = isOutside ? '#F9FAFB' : '';
    }
    if (dishHalfCornerRow) dishHalfCornerRow.style.display = (hasPortions && isOutside) ? '' : 'none';
    if (dishFullCornerRow) dishFullCornerRow.style.display = (hasPortions && isOutside) ? '' : 'none';

    dishTwoPriceRow.style.display = (!hasPortions && isOutside) ? 'block' : 'none';
    if (dishPriceLabelText) {
      dishPriceLabelText.textContent = isOutside ? 'Customer Price (Main + Commission) (₹) *' : 'Price (₹) *';
    }
    if (dishPriceHint) {
      dishPriceHint.textContent = isOutside ? '(Auto: Main + Commission)' : '';
    }
    if (!hasPortions && isOutside && dishCornerPriceInput && dishOwnerMarkupInput) {
      const base = Math.max(0, Math.round(Number(dishCornerPriceInput.value) || 0));
      const cut = Math.max(0, Math.round(Number(dishOwnerMarkupInput.value) || 0));
      if (dishPriceInput && (base > 0 || cut > 0)) {
        dishPriceInput.value = base + cut;
      }
      updateDishTwoPriceSummary(base, cut);
    }
    if (hasPortions) {
      if (isOutside) recalcPortionCornerPrices();
      syncPortionBoxStockUI(dishHalfInStock, dishHalfBox, dishHalfInStockLabel);
      syncPortionBoxStockUI(dishFullInStock, dishFullBox, dishFullInStockLabel);
    }
  }

  if (inputDishHasPortions) {
    inputDishHasPortions.addEventListener('change', () => {
      const hasPortions = Boolean(inputDishHasPortions.checked);
      if (hasPortions) {
        const curFullPrice = Number(dishPriceInput?.value || 0);
        if (dishFullPriceInput && !dishFullPriceInput.value && curFullPrice > 0) {
          dishFullPriceInput.value = Math.round(curFullPrice);
        }
        if (dishHalfPriceInput && !dishHalfPriceInput.value && curFullPrice > 0) {
          dishHalfPriceInput.value = Math.max(1, Math.round(curFullPrice * 0.6));
        }
        if (dishFullCornerPriceInput && !dishFullCornerPriceInput.value && Number(dishCornerPriceInput?.value || 0) > 0) {
          dishFullCornerPriceInput.value = Math.round(Number(dishCornerPriceInput.value));
        }
        if (dishFullOwnerMarkupInput && !dishFullOwnerMarkupInput.value && dishOwnerMarkupInput?.value !== undefined) {
          dishFullOwnerMarkupInput.value = Math.max(0, Math.round(Number(dishOwnerMarkupInput.value) || 0));
        }
        if (dishHalfCornerPriceInput && !dishHalfCornerPriceInput.value && Number(dishCornerPriceInput?.value || 0) > 0) {
          dishHalfCornerPriceInput.value = Math.max(1, Math.round(Number(dishCornerPriceInput.value) * 0.6));
        }
        if (dishHalfOwnerMarkupInput && !dishHalfOwnerMarkupInput.value && dishOwnerMarkupInput?.value !== undefined) {
          dishHalfOwnerMarkupInput.value = Math.max(0, Math.round(Number(dishOwnerMarkupInput.value) || 0));
        }
      }
      syncDishTwoPriceMode();
    });
  }

  function syncMainStockFromPortionToggles(changedCheckbox = null) {
    if (!inputDishHasPortions?.checked) return;
    const halfOn = dishHalfInStock ? Boolean(dishHalfInStock.checked) : true;
    const fullOn = dishFullInStock ? Boolean(dishFullInStock.checked) : true;
    if (!halfOn && !fullOn) {
      setModalDishStock(false);
    } else if (changedCheckbox?.checked) {
      setModalDishStock(true);
    }
  }

  if (dishHalfInStock) {
    dishHalfInStock.addEventListener('change', () => {
      syncPortionBoxStockUI(dishHalfInStock, dishHalfBox, dishHalfInStockLabel);
      syncMainStockFromPortionToggles(dishHalfInStock);
    });
  }
  if (dishFullInStock) {
    dishFullInStock.addEventListener('change', () => {
      syncPortionBoxStockUI(dishFullInStock, dishFullBox, dishFullInStockLabel);
      syncMainStockFromPortionToggles(dishFullInStock);
    });
  }
  [dishHalfCornerPriceInput, dishHalfOwnerMarkupInput, dishFullCornerPriceInput, dishFullOwnerMarkupInput].forEach(el => {
    if (el) el.addEventListener('input', recalcPortionCornerPrices);
  });

  if (dishCornerSelect) {
    dishCornerSelect.addEventListener('change', () => {
      const cid = String(dishCornerSelect.value || '').trim().toLowerCase();
      const corner = cid && typeof dataService.getCornerById === 'function' ? dataService.getCornerById(cid) : null;
      if (corner && corner.cornerType === 'outside' && dishCornerPriceInput && dishOwnerMarkupInput && dishPriceInput) {
        if (!dishCornerPriceInput.value) {
          dishCornerPriceInput.value = Math.max(0, Math.round(parseFloat(dishPriceInput.value) || 0));
        }
        if (!dishOwnerMarkupInput.value) {
          dishOwnerMarkupInput.value = '0';
        }
        const base = Math.max(0, Math.round(Number(dishCornerPriceInput.value) || 0));
        const cut = Math.max(0, Math.round(Number(dishOwnerMarkupInput.value) || 0));
        dishPriceInput.value = base + cut;
      } else if (dishPriceInput && dishCornerPriceInput && dishCornerPriceInput.value) {
        const prevBase = Math.max(0, Math.round(Number(dishCornerPriceInput.value) || 0));
        if (prevBase > 0) dishPriceInput.value = prevBase;
      }
      syncDishTwoPriceMode(cid);
      const prevCatVal = dishCategorySelect ? dishCategorySelect.value : '';
      updateCategoryDropdowns(dataService.getCategories(), cid);
      if (dishCategorySelect && prevCatVal && Array.from(dishCategorySelect.options).some(o => o.value === prevCatVal)) {
        dishCategorySelect.value = prevCatVal;
      }
    });
  }

  const recalcCustomerDishPrice = () => {
    if (!dishCornerSelect || !dishCornerPriceInput || !dishOwnerMarkupInput || !dishPriceInput) return;
    const cid = String(dishCornerSelect.value || '').trim().toLowerCase();
    const corner = cid && typeof dataService.getCornerById === 'function' ? dataService.getCornerById(cid) : null;
    if (corner && corner.cornerType === 'outside') {
      const base = Math.max(0, Math.round(Number(dishCornerPriceInput.value) || 0));
      const cut = Math.max(0, Math.round(Number(dishOwnerMarkupInput.value) || 0));
      dishPriceInput.value = base + cut;
      updateDishTwoPriceSummary(base, cut);
    }
  };
  if (dishCornerPriceInput) dishCornerPriceInput.addEventListener('input', recalcCustomerDishPrice);
  if (dishOwnerMarkupInput) dishOwnerMarkupInput.addEventListener('input', recalcCustomerDishPrice);

  function updateCategoryDropdowns(categories, cornerIdFilter = '') {
    if (dishCategorySelect) {
      const cleanCorner = String(cornerIdFilter || '').trim().toLowerCase();
      const allCats = Array.isArray(categories) ? categories : [];
      const scopedCats = cleanCorner
        ? allCats.filter(c => String(c.cornerId || c.corner_id || '').trim().toLowerCase() === cleanCorner)
        : getMainMenuCategories(allCats);
      const hasComboCat = scopedCats.some(c => isComboCategory(c));
      const comboOpt = (hasComboCat || (cleanCorner && scopedCats.length > 0))
        ? ''
        : '<option value="combos">🍱 Combos</option>';
      dishCategorySelect.innerHTML = comboOpt + scopedCats.map(c => {
        return `<option value="${escapeHtml(c.slug)}">${escapeHtml(c.emoji)} ${escapeHtml(c.name)}</option>`;
      }).join('');
    }
    populateCornerSelects();
  }

  function resolveAdminCategoryImageUrl(cat) {
    if (!cat) return '';
    const rawImg = String(cat.image || '').trim();
    if (!rawImg) return '';
    if (typeof dataService.sanitizeCategoryImageUrl === 'function') {
      return dataService.sanitizeCategoryImageUrl(rawImg);
    }
    if (rawImg.startsWith('categories/') || rawImg.startsWith('dishes/') || rawImg.startsWith('corners/')) {
      return `/api/r2-image?key=${encodeURIComponent(rawImg)}`;
    }
    return rawImg;
  }

  function isAdminRoundPhotoCategoryUrl(url) {
    const raw = String(url || '').trim();
    if (!raw) return false;
    if (/^data:image\/(png|webp|gif|svg\+xml)/i.test(raw)) return false;
    if (/^data:image\/jpe?g/i.test(raw)) return true;
    let target = raw;
    if (raw.includes('key=')) {
      try {
        target = decodeURIComponent(raw.split('key=')[1].split('&')[0]);
      } catch {
        target = raw;
      }
    } else {
      target = raw.split('?')[0].split('#')[0];
    }
    return !/\.(png|webp|gif|svg)$/i.test(target.trim());
  }

  function updateCatModalImagePreview(url, emoji) {
    if (!catImagePreview || !catImageFallbackEmoji) return;
    const previewCircle = catImagePreview.parentElement;
    const cleanUrl = (url || '').trim();
    const applyFallbackBoxStyle = () => {
      if (!previewCircle) return;
      previewCircle.style.borderRadius = '50%';
      previewCircle.style.overflow = 'hidden';
      previewCircle.style.border = '2px dashed #D1D5DB';
      previewCircle.style.background = '#F3F4F6';
      previewCircle.style.boxShadow = 'none';
    };
    if (cleanUrl) {
      const isRoundPhoto = isAdminRoundPhotoCategoryUrl(cleanUrl);
      if (previewCircle) {
        previewCircle.style.border = 'none';
        previewCircle.style.background = 'transparent';
        previewCircle.style.borderRadius = isRoundPhoto ? '50%' : '0';
        previewCircle.style.overflow = isRoundPhoto ? 'hidden' : 'visible';
        previewCircle.style.boxShadow = isRoundPhoto ? '0 4px 12px rgba(0, 0, 0, 0.14)' : 'none';
      }
      catImagePreview.src = cleanUrl;
      catImagePreview.style.display = 'block';
      catImagePreview.style.objectFit = isRoundPhoto ? 'cover' : 'contain';
      catImagePreview.style.borderRadius = isRoundPhoto ? '50%' : '0';
      catImagePreview.style.background = 'transparent';
      catImagePreview.style.filter = isRoundPhoto ? 'none' : 'drop-shadow(0 4px 8px rgba(0, 0, 0, 0.18))';
      catImageFallbackEmoji.style.display = 'none';
      catImagePreview.onerror = () => {
        catImagePreview.style.display = 'none';
        catImageFallbackEmoji.style.display = 'flex';
        applyFallbackBoxStyle();
      };
    } else {
      catImagePreview.style.display = 'none';
      catImageFallbackEmoji.style.display = 'flex';
      catImageFallbackEmoji.textContent = emoji || (catEmojiInput ? catEmojiInput.value.trim() : '🍗') || '🍗';
      applyFallbackBoxStyle();
    }
  }

  let pendingCategoryUploadedR2Key = '';
  let initialCategoryModalImage = '';
  let categoryModalSaved = false;

  function syncOrderPresetActiveState(selector, valStr) {
    const cleanVal = String(valStr ?? '').trim();
    document.querySelectorAll(selector).forEach(btn => {
      btn.classList.toggle('active', String(btn.getAttribute('data-order') ?? '') === cleanVal);
    });
  }

  function openAddCategoryModal(defaultCornerId = '') {
    populateCornerSelects();
    const preselectedCornerId = (typeof defaultCornerId === 'string') ? defaultCornerId.trim().toLowerCase() : '';
    catNameInput.disabled = false;
    if (catCornerSelect) catCornerSelect.disabled = false;
    if (catCornerSelect) catCornerSelect.value = preselectedCornerId;
    if (catSortOrderGroup) catSortOrderGroup.style.display = '';
    if (catSortOrderInput) catSortOrderInput.value = '';
    syncOrderPresetActiveState('.btn-cat-order-preset', '');
    catModalTitle.textContent = 'Add New Category';
    catEditId.value = '';
    catNameInput.value = '';
    catEmojiInput.value = '🍗';
    if (catImageInput) catImageInput.value = '';
    if (catUploadStatus) catUploadStatus.style.display = 'none';
    pendingCategoryUploadedR2Key = '';
    initialCategoryModalImage = '';
    categoryModalSaved = false;
    updateCatModalImagePreview('', '🍗');
    modalCategoryBackdrop.classList.add('open');
    backNav.pushStep('modal-category', () => closeCategoryModal());
    catNameInput.focus();
  }

  function openEditCategoryModal(id) {
    populateCornerSelects();
    if (id === 'all' || id === 'cat-all') {
      const allImg = (typeof dataService.getAllCategoryImage === 'function')
        ? dataService.getAllCategoryImage()
        : '/api/r2-image?key=categories%2Fcategory_1792937665372_e003a872-4cf0-4cde-8519-8970b8b3f8dd-removebg-preview.png';
      catModalTitle.textContent = 'Edit "All" Category Photo';
      catEditId.value = 'all';
      catNameInput.value = 'All Categories (Storefront Circle)';
      catNameInput.disabled = true;
      if (catCornerSelect) {
        catCornerSelect.value = '';
        catCornerSelect.disabled = true;
      }
      if (catSortOrderGroup) catSortOrderGroup.style.display = 'none';
      if (catSortOrderInput) catSortOrderInput.value = '';
      catEmojiInput.value = '🍽️';
      if (catImageInput) catImageInput.value = allImg;
      if (catUploadStatus) catUploadStatus.style.display = 'none';
      pendingCategoryUploadedR2Key = '';
      initialCategoryModalImage = allImg || '';
      categoryModalSaved = false;
      updateCatModalImagePreview(allImg, '🍽️');
      modalCategoryBackdrop.classList.add('open');
      backNav.pushStep('modal-category', () => closeCategoryModal());
      return;
    }

    catNameInput.disabled = false;
    if (catCornerSelect) catCornerSelect.disabled = false;
    if (catSortOrderGroup) catSortOrderGroup.style.display = '';
    const categories = dataService.getCategories();
    const cat = categories.find(c => c.id === id || c.slug === id);
    if (!cat) return;

    catModalTitle.textContent = 'Edit Category';
    catEditId.value = cat.id;
    catNameInput.value = cat.name;
    if (catCornerSelect) {
      catCornerSelect.value = cat.cornerId || cat.corner_id || '';
    }
    const currentCatOrder = normalizeSortOrder(cat.sortOrder ?? cat.sort_order);
    if (catSortOrderInput) catSortOrderInput.value = currentCatOrder || '';
    syncOrderPresetActiveState('.btn-cat-order-preset', currentCatOrder || '');
    catEmojiInput.value = cat.emoji || '🍽️';
    if (catImageInput) catImageInput.value = cat.image || '';
    if (catUploadStatus) catUploadStatus.style.display = 'none';
    pendingCategoryUploadedR2Key = '';
    initialCategoryModalImage = cat.image || '';
    categoryModalSaved = false;
    updateCatModalImagePreview(cat.image || '', cat.emoji || '🍽️');
    modalCategoryBackdrop.classList.add('open');
    backNav.pushStep('modal-category', () => closeCategoryModal());
    catNameInput.focus();
  }

  function closeCategoryModal() {
    isUploadingCatPhoto = false;
    if (btnSaveCat) btnSaveCat.disabled = false;
    if (catUploadStatus) catUploadStatus.style.display = 'none';
    if (catFileUpload) catFileUpload.value = '';
    if (!categoryModalSaved && pendingCategoryUploadedR2Key) {
      const orphanKey = pendingCategoryUploadedR2Key;
      pendingCategoryUploadedR2Key = '';
      if (typeof cloudflareR2Service !== 'undefined' && cloudflareR2Service && typeof cloudflareR2Service.deleteImage === 'function') {
        cloudflareR2Service.deleteImage(orphanKey).catch(() => {});
      }
    } else {
      pendingCategoryUploadedR2Key = '';
    }
    categoryModalSaved = false;
    catNameInput.disabled = false;
    modalCategoryBackdrop.classList.remove('open');
    backNav.removeStep('modal-category');
  }

  async function deleteCategoryPrompt(id) {
    if (id === 'all' || id === 'cat-all') {
      showToast('The "All" category is the storefront master filter and cannot be deleted.', 'info');
      return;
    }
    const categories = dataService.getCategories();
    const cat = categories.find(c => c.id === id);
    if (!cat) return;

    const dishes = dataService.getDishes();
    const dishesInCat = dishes.filter(d => d && (d.category === cat.slug || d.category === cat.id));
    const dishCount = dishesInCat.length;
    const confirmMsg = dishCount > 0
      ? `Category "${cat.name}" contains ${dishCount} food dish(es). Deleting this category will also remove all ${dishCount} dish(es) inside it. Are you sure you want to delete it?`
      : `Are you sure you want to delete category "${cat.name}"?`;

    if (confirm(confirmMsg)) {
      try {
        const catImgUrl = cat.image || '';
        const catR2Key = catImgUrl.includes('key=')
          ? decodeURIComponent(catImgUrl.split('key=')[1].split('&')[0])
          : '';
        await dataService.deleteCategory(id);

        const canonicalImages = Object.values(dataService.CANONICAL_CATEGORY_IMAGES || CANONICAL_CATEGORY_IMAGES || {});
        const isCanonical = canonicalImages.some(img => img === catImgUrl || (catR2Key && img.includes(catR2Key)));
        const remainingCategories = dataService.getCategories();
        const remainingDishes = dataService.getDishes();
        const isShared = remainingCategories.some(c => c.image === catImgUrl) || remainingDishes.some(d => d.image === catImgUrl);

        if (catR2Key && !isCanonical && !isShared && typeof cloudflareR2Service !== 'undefined' && cloudflareR2Service && typeof cloudflareR2Service.deleteImage === 'function') {
          cloudflareR2Service.deleteImage(catR2Key).catch(() => {});
        }

        const presetFoodUrls = Array.isArray(PRESET_FOOD_IMAGES)
          ? PRESET_FOOD_IMAGES.map(p => (typeof p === 'string' ? p : p?.path))
          : Object.values(PRESET_FOOD_IMAGES || {});
        const protectedUrls = [
          ...canonicalImages,
          ...presetFoodUrls,
          '/api/r2-image?key=dishes/crispy-chicken.jpg'
        ].filter(v => typeof v === 'string' && v.trim().length > 0);
        const orphanDishKeys = new Set();
        for (const d of dishesInCat) {
          const dImgUrl = d?.image || '';
          const extractedDishKey = (!d?.r2Key && dImgUrl.includes('key='))
            ? decodeURIComponent(dImgUrl.split('key=')[1].split('&')[0])
            : '';
          const targetKey = d?.r2Key || d?.gdriveFileId || extractedDishKey;
          if (!targetKey) continue;
          const isProtected = protectedUrls.some(img => (dImgUrl && img === dImgUrl) || img.includes(targetKey));
          const usedByCat = remainingCategories.some(c => (dImgUrl && c.image === dImgUrl) || (c.image && c.image.includes(targetKey)));
          const usedByDish = remainingDishes.some(rd => rd.r2Key === targetKey || rd.gdriveFileId === targetKey || (dImgUrl && rd.image === dImgUrl) || (rd.image && rd.image.includes(targetKey)));
          if (!isProtected && !usedByCat && !usedByDish) {
            orphanDishKeys.add(targetKey);
          }
        }
        if (orphanDishKeys.size > 0 && typeof cloudflareR2Service !== 'undefined' && cloudflareR2Service && typeof cloudflareR2Service.deleteImage === 'function') {
          for (const orphanKey of orphanDishKeys) {
            cloudflareR2Service.deleteImage(orphanKey).catch(() => {});
          }
        }
        renderCategories();
        renderDishes();
        showToast(`Category "${cat.name}" removed!`, 'info');
      } catch (err) {
        showToast(`Error deleting category: ${err?.message || err}`, 'error');
      }
    }
  }

  btnOpenAddCat.addEventListener('click', openAddCategoryModal);
  if (btnOpenAddCombo) {
    btnOpenAddCombo.addEventListener('click', openAddComboModal);
  }
  if (btnOpenEditAllCat) {
    btnOpenEditAllCat.addEventListener('click', () => openEditCategoryModal('all'));
  }
  modalCatClose.addEventListener('click', closeCategoryModal);
  btnCancelCat.addEventListener('click', closeCategoryModal);
  modalCategoryBackdrop.addEventListener('click', (e) => {
    if (e.target === modalCategoryBackdrop) closeCategoryModal();
  });

  document.querySelectorAll('.btn-cat-order-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      const orderVal = btn.getAttribute('data-order') || '';
      if (catSortOrderInput) catSortOrderInput.value = orderVal;
      syncOrderPresetActiveState('.btn-cat-order-preset', orderVal);
    });
  });

  if (catSortOrderInput) {
    catSortOrderInput.addEventListener('input', () => {
      syncOrderPresetActiveState('.btn-cat-order-preset', catSortOrderInput.value.trim());
    });
  }

  document.querySelectorAll('.btn-dish-order-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      const orderVal = btn.getAttribute('data-order') || '';
      if (dishSortOrderInput) dishSortOrderInput.value = orderVal;
      syncOrderPresetActiveState('.btn-dish-order-preset', orderVal);
    });
  });

  if (dishSortOrderInput) {
    dishSortOrderInput.addEventListener('input', () => {
      syncOrderPresetActiveState('.btn-dish-order-preset', dishSortOrderInput.value.trim());
    });
  }

  // Quick emoji clickers in category modal
  document.querySelectorAll('.btn-quick-emoji').forEach(btn => {
    btn.addEventListener('click', () => {
      catEmojiInput.value = btn.textContent.trim();
      if (!catImageInput || !catImageInput.value.trim()) {
        updateCatModalImagePreview('', catEmojiInput.value.trim());
      }
    });
  });

  if (catEmojiInput) {
    catEmojiInput.addEventListener('input', () => {
      if (!catImageInput || !catImageInput.value.trim()) {
        updateCatModalImagePreview('', catEmojiInput.value.trim());
      }
    });
  }

  if (catImageInput) {
    catImageInput.addEventListener('input', () => {
      updateCatModalImagePreview(catImageInput.value.trim());
    });
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (ev) => resolve(ev?.target?.result || '');
      reader.onerror = () => reject(reader.error || new Error('Failed to read image file'));
      reader.onabort = () => reject(new Error('Image file read aborted'));
      reader.readAsDataURL(file);
    });
  }

  let processCategoryUploadFile = null;

  // Upload category image from device / mobile (shared by file picker, Ctrl+V paste, Paste button, and drag-and-drop)
  if (catFileUpload) {
    processCategoryUploadFile = async (file) => {
      if (!file) return;
      if (isUploadingCatPhoto) {
        showToast('A category photo upload is already in progress, please wait.', 'warning');
        return;
      }

      isUploadingCatPhoto = true;
      if (btnSaveCat) btnSaveCat.disabled = true;

      if (catUploadStatus) {
        catUploadStatus.style.display = 'inline-flex';
        catUploadStatus.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin"></i> Processing category photo...`;
      }

      try {
        const safeOrigName = file.name || `pasted_category_${Date.now()}.png`;
        let dataUrl = await compressImageFile(file, 640, 0.72);
        if (!dataUrl) {
          dataUrl = await readFileAsDataUrl(file);
        }
        if (!dataUrl || !modalCategoryBackdrop?.classList.contains('open')) {
          return;
        }
        dataUrl = await cleanCategoryIconDataUrl(dataUrl, 640, 0.72);
        if (!dataUrl || !modalCategoryBackdrop?.classList.contains('open')) {
          return;
        }

        // Set visual preview immediately
        updateCatModalImagePreview(dataUrl);
        if (catImageInput) catImageInput.value = dataUrl;

        // Upload directly to Cloudflare R2 (preserves PNG/WebP alpha transparency or compressed JPEG)
        try {
          if (typeof cloudflareR2Service !== 'undefined' && cloudflareR2Service && cloudflareR2Service.uploadImage) {
            if (catUploadStatus) {
              catUploadStatus.innerHTML = `<i class="fa-solid fa-cloud-arrow-up fa-bounce"></i> Uploading photo...`;
            }
            const catFileName = `category_${safeOrigName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
            const r2Res = await cloudflareR2Service.uploadImage(dataUrl, catFileName, 'categories');
            if (!modalCategoryBackdrop?.classList.contains('open')) {
              if (r2Res?.key && typeof cloudflareR2Service.deleteImage === 'function') {
                cloudflareR2Service.deleteImage(r2Res.key).catch(() => {});
              }
              return;
            }
            if (r2Res && r2Res.success && (r2Res.key || r2Res.url)) {
              if (pendingCategoryUploadedR2Key && typeof cloudflareR2Service.deleteImage === 'function') {
                cloudflareR2Service.deleteImage(pendingCategoryUploadedR2Key).catch(() => {});
              }
              pendingCategoryUploadedR2Key = r2Res.key || '';
              const finalImg = r2Res.key
                ? `/api/r2-image?key=${encodeURIComponent(r2Res.key)}`
                : (typeof dataService.sanitizeCategoryImageUrl === 'function'
                  ? dataService.sanitizeCategoryImageUrl(r2Res.url)
                  : r2Res.url);

              if (catImageInput) catImageInput.value = finalImg;
              updateCatModalImagePreview(finalImg);
              showToast('✓ Category photo uploaded! Click Save Category to publish.', 'success');
            } else {
              updateCatModalImagePreview(catImageInput?.value || '');
              if (!r2Res?.authExpired) {
                showToast(`⚠️ ${r2Res?.error || 'Could not save photo to cloud. Please retry.'}`, 'error');
              }
            }
          }
        } catch (r2Err) {
          console.warn('[CategoryUpload] R2 storage note:', r2Err);
          if (modalCategoryBackdrop?.classList.contains('open')) {
            showToast(`⚠️ ${r2Err?.message || 'Photo upload error. Please retry.'}`, 'error');
          }
        }
      } catch (err) {
        console.error('Category photo upload failed:', err);
        if (modalCategoryBackdrop?.classList.contains('open')) {
          showToast('Could not load image file', 'error');
        }
      } finally {
        if (catUploadStatus) catUploadStatus.style.display = 'none';
        isUploadingCatPhoto = false;
        if (btnSaveCat) btnSaveCat.disabled = false;
        if (catFileUpload) catFileUpload.value = '';
      }
    };

    catFileUpload.addEventListener('change', (e) => {
      processCategoryUploadFile(e.target.files && e.target.files[0]);
    });
  }

  formCategory.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isSubmittingCat) return;
    if (isUploadingCatPhoto) {
      showToast('⚠️ Category photo is still uploading. Please wait a moment...', 'warning');
      return;
    }

    const name = catNameInput.value.trim();
    if (!name) {
      showToast('Please enter a category name.', 'warning');
      catNameInput.focus();
      return;
    }

    isSubmittingCat = true;
    if (btnSaveCat) btnSaveCat.disabled = true;

    try {
      const previousImageUrl = initialCategoryModalImage;
      const emoji = catEmojiInput.value.trim() || '🍽️';
      let image = catImageInput ? catImageInput.value.trim() : '';
      const editId = catEditId.value;

      // If image is a Base64 data URI, automatically upload to Cloudflare R2 first
      if (image && image.startsWith('data:image/')) {
        try {
          if (catUploadStatus) {
            catUploadStatus.style.display = 'inline-flex';
            catUploadStatus.innerHTML = `<i class="fa-solid fa-cloud-arrow-up fa-bounce"></i> Saving photo...`;
          }
          const fileName = `category_${editId || 'custom'}_${Date.now()}.png`;
          const r2Res = await cloudflareR2Service.uploadImage(image, fileName, 'categories');
          if (r2Res && r2Res.success && (r2Res.key || r2Res.url)) {
            image = r2Res.key
              ? `/api/r2-image?key=${encodeURIComponent(r2Res.key)}`
              : r2Res.url;
            if (catImageInput) catImageInput.value = image;
          }
        } catch (err) {
          console.warn('[CategoryUpload] Base64 R2 upload fallback warning:', err);
        } finally {
          if (catUploadStatus) catUploadStatus.style.display = 'none';
        }
      }

      const sortOrder = catSortOrderInput ? normalizeSortOrder(catSortOrderInput.value.trim()) : null;
      const catCornerId = catCornerSelect ? (String(catCornerSelect.value || '').trim().toLowerCase() || null) : null;
      const prevOrderedCatIds = dataService.getCategories()
        .filter(c => catCornerId
          ? String(c.cornerId || c.corner_id || '').trim().toLowerCase() === catCornerId
          : !isCornerOwnedCategory(c))
        .map(c => c.id);

      if (editId === 'all' || editId === 'cat-all') {
        const saveRes = (typeof dataService.setAllCategoryImage === 'function')
          ? await dataService.setAllCategoryImage(image)
          : await dataService.saveCategoryImage('all', image);
        if (saveRes?._localOnly) {
          showToast('⚠️ "All" category photo saved locally (Cloud sync requires Staff session).', 'warning');
        } else {
          showToast('"All" category photo updated successfully!', 'success');
        }
      } else if (editId) {
        const prevCat = dataService.getCategories().find(c => c.id === editId);
        const prevSortOrder = prevCat ? normalizeSortOrder(prevCat.sortOrder ?? prevCat.sort_order) : null;
        const prevCornerId = prevCat ? ((prevCat.cornerId || prevCat.corner_id) ? String(prevCat.cornerId || prevCat.corner_id).trim().toLowerCase() : null) : null;
        const movedCorners = catCornerId !== prevCornerId;
        if (movedCorners) {
          await dataService.updateCategory(editId, { name, emoji, image, sortOrder, cornerId: catCornerId });
        } else if (sortOrder !== prevSortOrder) {
          await dataService.updateCategory(editId, { name, emoji, image, sortOrder });
        } else {
          await dataService.updateCategory(editId, { name, emoji, image });
        }
        if (sortOrder !== null && (sortOrder !== prevSortOrder || movedCorners) && typeof dataService.placeCategoryAtPosition === 'function') {
          const targetOrderedCatIds = prevOrderedCatIds.includes(editId)
            ? prevOrderedCatIds
            : [...prevOrderedCatIds, editId];
          await dataService.placeCategoryAtPosition(editId, sortOrder, targetOrderedCatIds);
        }
        showToast(`Category updated to "${name}"!`, 'success');
      } else {
        const createdCat = await dataService.addCategory({ name, emoji, image, sortOrder, cornerId: catCornerId });
        if (sortOrder !== null && createdCat?.id && typeof dataService.placeCategoryAtPosition === 'function') {
          await dataService.placeCategoryAtPosition(createdCat.id, sortOrder, [...prevOrderedCatIds, createdCat.id]);
        }
        showToast(`Category "${name}" created!`, 'success');
      }

      categoryModalSaved = true;
      pendingCategoryUploadedR2Key = '';
      closeCategoryModal();
      renderCategories();
      renderDishes();
      if (typeof renderCorners === 'function') renderCorners();
      if (typeof renderCornerMenuPanel === 'function' && currentOpenedCornerMenuId) renderCornerMenuPanel();

      // Clean up old R2 image if replaced and not shared or canonical
      if (previousImageUrl && previousImageUrl !== image && previousImageUrl.includes('key=')) {
        const oldR2Key = decodeURIComponent(previousImageUrl.split('key=')[1].split('&')[0]);
        const canonicalImages = Object.values(dataService.CANONICAL_CATEGORY_IMAGES || {});
        const isCanonical = canonicalImages.some(img => img === previousImageUrl || (oldR2Key && img.includes(oldR2Key)));
        const remainingCategories = dataService.getCategories();
        const remainingDishes = dataService.getDishes();
        const isShared = remainingCategories.some(c => c.id !== editId && c.image === previousImageUrl) || remainingDishes.some(d => d.image === previousImageUrl);
        if (oldR2Key && !isCanonical && !isShared && typeof cloudflareR2Service !== 'undefined' && cloudflareR2Service && typeof cloudflareR2Service.deleteImage === 'function') {
          cloudflareR2Service.deleteImage(oldR2Key).catch(() => {});
        }
      }
    } catch (err) {
      console.error('[Category Save Error]:', err);
      showToast(`Error saving category: ${err?.message || err}`, 'error');
    } finally {
      isSubmittingCat = false;
      if (btnSaveCat) btnSaveCat.disabled = false;
    }
  });

  // ========================================================
  // 3. CATEGORY DETAIL VIEW & FOOD DISHES MANAGEMENT
  // ========================================================
  function openCategoryDetail(categorySlug) {
    currentOpenedCategorySlug = categorySlug;
    catDishSearchQuery = '';
    if (catDishSearchInput) catDishSearchInput.value = '';
    if (btnClearCatDishSearch) btnClearCatDishSearch.style.display = 'none';

    if (categoriesOverviewPanel) categoriesOverviewPanel.style.display = 'none';
    if (categoryDetailPanel) {
      categoryDetailPanel.style.display = 'block';
      categoryDetailPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    renderCategoryDishes();
    backNav.pushStep('category-detail', () => closeCategoryDetailInternal());
  }

  function closeCategoryDetailInternal() {
    currentOpenedCategorySlug = null;
    catDishSearchQuery = '';
    reorderModeState.categoryDishes = false;
    syncReorderToggleUI('categoryDishes', btnReorderCatDishesToggle, categoryDishesGrid, false);
    if (categoryDetailPanel) categoryDetailPanel.style.display = 'none';
    if (categoriesOverviewPanel) categoriesOverviewPanel.style.display = 'block';
    renderCategories();
  }

  function closeCategoryDetail() {
    closeCategoryDetailInternal();
    backNav.removeStep('category-detail');
  }

  function buildAdminDishCardHtml(dish, options = {}) {
    const { showCategoryChip = false, posNumber = 0, reorderPos = 0, reorderEnabled = false } = options;
    const isStock = dish.inStock !== false;
    const safeId = escapeHtml(dish.id);
    const safeName = escapeHtml(dish.name);
    const safeImage = sanitizeUrl(dish.image, '/images/crispy-chicken.jpg');
    const safeBadge = dish.badge ? escapeHtml(dish.badge) : '';
    const dishOrderNum = normalizeSortOrder(dish.sortOrder ?? dish.sort_order);
    const effectiveReorderPos = reorderEnabled && reorderPos > 0 ? reorderPos : 0;
    const comboItemsArr = normalizeComboItems(dish.comboItems ?? dish.combo_items);
    const safeCategory = escapeHtml(dish.categoryName || dish.category || 'Menu');
    const pv = normalizePortionVariants(dish.portionVariants ?? dish.portion_variants);
    const halfPortion = pv?.portions?.[0] || null;
    const fullPortion = pv?.portions?.[1] || null;
    const safePrice = Math.round(parseFloat(dish.price) || 0);
    const safeOrigPrice = (dish.originalPrice && parseFloat(dish.originalPrice) > safePrice) ? Math.round(parseFloat(dish.originalPrice)) : 0;
    const dishCornerId = (dish.cornerId || dish.corner_id) ? String(dish.cornerId || dish.corner_id).trim().toLowerCase() : null;
    const dishCorner = dishCornerId && typeof dataService.getCornerById === 'function' ? dataService.getCornerById(dishCornerId) : null;
    const isOutsideCorner = Boolean(dishCorner && dishCorner.cornerType === 'outside');
    let cornerPriceBreakdownHtml = '';
    if (isOutsideCorner) {
      const pricingRows = typeof dataService.getCornerPricing === 'function' ? dataService.getCornerPricing() : [];
      const pRow = pricingRows.find(p => String(p?.dish_id || p?.dishId || '') === String(dish.id));
      const baseRate = pRow
        ? Math.max(0, Math.round(Number(pRow.corner_price ?? pRow.cornerPrice ?? 0) || 0))
        : (dish.cornerPrice !== undefined ? Math.max(0, Math.round(Number(dish.cornerPrice) || 0)) : safePrice);
      const commRate = pRow
        ? Math.max(0, Math.round(Number(pRow.owner_markup ?? pRow.ownerMarkup ?? 0) || 0))
        : (dish.ownerMarkup !== undefined ? Math.max(0, Math.round(Number(dish.ownerMarkup) || 0)) : Math.max(0, safePrice - baseRate));
      cornerPriceBreakdownHtml = `<div class="dish-price-breakdown-chip">Main ₹${baseRate} + Comm ₹${commRate}</div>`;
    }
    const portionChipHtml = (pv && halfPortion && fullPortion)
      ? `<div class="dish-portions-card-chip"><span>Half ₹${Math.round(halfPortion.price)}${halfPortion.inStock === false ? ' (Out)' : ''}</span><span>•</span><span>Full ₹${Math.round(fullPortion.price)}${fullPortion.inStock === false ? ' (Out)' : ''}</span></div>`
      : '';
    const cornerChipHtml = dishCorner
      ? `<div class="dish-category-badge-chip" style="background:${dishCorner.cornerType === 'personal' ? 'rgba(14,165,233,0.85)' : 'rgba(234,88,12,0.88)'}; color:#FFFFFF; font-weight:700; margin-bottom:4px;">${dishCorner.cornerType === 'personal' ? '❄️ Inside' : '🏪 Corner'}: ${escapeHtml(dishCorner.name)}</div>`
      : '';
    const dragHandleHtml = effectiveReorderPos > 0
      ? `<button type="button"
                 class="drag-reorder-handle dish-drag-handle ${effectiveReorderPos <= 3 ? 'is-top-rank' : ''}"
                 data-id="${safeId}"
                 data-pos="${effectiveReorderPos}"
                 title="Grab &amp; drag to place at any #, or tap to pick #"
                 aria-label="Reorder ${safeName}, position #${effectiveReorderPos}">
           <span class="drag-grip-dots" aria-hidden="true">⋮⋮</span>
           <span class="dish-pos-pill">#${effectiveReorderPos}</span>
         </button>`
      : '';

    return `
      <article class="dish-admin-card app-style-card ${effectiveReorderPos > 0 ? 'is-reorderable-card' : ''} ${!isStock ? 'sold-out' : ''}" data-id="${safeId}" ${effectiveReorderPos > 0 ? `data-reorder-id="${safeId}" data-reorder-pos="${effectiveReorderPos}" data-reorder-name="${safeName}"` : ''}>
        <div class="dish-card-inner">
          <img src="${safeImage}" alt="${safeName}" class="dish-card-img img-is-ready" loading="lazy" onload="this.classList.add('img-is-ready')" onerror="this.src='/images/crispy-chicken.jpg'; this.classList.add('img-is-ready');">
          <div class="dish-overlay"></div>

          <!-- Top Bar: Left = 1-Tap Stock Toggle, Right = Edit & Delete Buttons (Zero Overlap) -->
          <div class="dish-card-top-bar">
            <button type="button" 
                    class="btn-stock-toggle ${isStock ? 'in-stock' : 'out-of-stock'}" 
                    data-id="${safeId}" 
                    title="1-Tap: Click to mark ${isStock ? 'Out of Stock' : 'In Stock'}">
              <span class="stock-toggle-dot"></span>
              <span class="stock-toggle-label">${isStock ? 'In Stock' : 'Out of Stock'}</span>
            </button>

            <div class="dish-card-top-actions">
              <button type="button" class="btn-dish-card-action btn-dish-card-edit btn-manage-dish-trigger" data-id="${safeId}" title="Edit ${safeName}" aria-label="Edit dish">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
                </svg>
              </button>
              <button type="button" class="btn-dish-card-action btn-dish-card-delete btn-quick-remove-dish" data-id="${safeId}" title="Remove ${safeName} from menu" aria-label="Delete dish">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="3 6 5 6 21 6"></polyline>
                  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                  <line x1="10" y1="11" x2="10" y2="17"></line>
                  <line x1="14" y1="11" x2="14" y2="17"></line>
                </svg>
              </button>
            </div>
          </div>

          ${dragHandleHtml}

          <!-- Bottom Content Info -->
          <div class="dish-bottom-info">
            ${(!effectiveReorderPos && dishOrderNum) ? `<div class="dish-top-order-chip">📌 #${dishOrderNum} Top</div>` : ((!effectiveReorderPos && posNumber) ? `<div class="dish-category-badge-chip" style="background: rgba(15, 23, 42, 0.72); color: #FDE68A; font-weight: 700; margin-bottom: 4px;">Pos #${posNumber}</div>` : '')}
            ${cornerChipHtml}
            ${showCategoryChip ? `<div class="dish-category-badge-chip" style="background: rgba(0,0,0,0.55); backdrop-filter: blur(4px); color: #FFFFFF; font-weight: 600; margin-bottom: 4px;">📂 ${safeCategory}</div>` : ''}
            ${safeBadge ? `<div class="dish-category-badge-chip">${safeBadge}</div>` : ''}
            ${(dish.timeRestricted && dish.availableFrom && dish.availableTo) ? `<div class="dish-schedule-badge time-badge"><i class="fa-regular fa-clock"></i> ${formatTime12h(dish.availableFrom)} - ${formatTime12h(dish.availableTo)}</div>` : ''}
            ${(Array.isArray(dish.availableDays) && dish.availableDays.length < 7) ? `<div class="dish-schedule-badge days-badge"><i class="fa-regular fa-calendar-day"></i> ${dish.availableDays.map(d => d.slice(0,3).toUpperCase()).join(', ')}</div>` : ''}
            <h3 class="dish-title" title="${safeName}">${safeName}</h3>
            ${comboItemsArr.length > 0 ? `<div class="dish-combo-items-count-badge">🍱 ${comboItemsArr.length} combo item${comboItemsArr.length === 1 ? '' : 's'}</div>` : ''}
            ${portionChipHtml}
            <div class="dish-meta-sub">
              <span class="meta-price">₹${safePrice}${safeOrigPrice ? ` <span style="text-decoration:line-through; opacity:0.65; font-size:0.82em; margin-left:4px;">₹${safeOrigPrice}</span>` : ''}</span>
              ${!isStock ? '<span class="meta-dot">•</span><span class="meta-sold-tag">Sold Out</span>' : ''}
            </div>
            ${cornerPriceBreakdownHtml}
          </div>
        </div>
      </article>
    `;
  }

  function bindAdminDishGridEvents(gridEl, { verboseStockToast = false, modeKey = '' } = {}) {
    if (!gridEl) return;

    gridEl.querySelectorAll('.dish-admin-card').forEach(card => {
      card.addEventListener('click', () => {
        if (Date.now() < suppressReorderClickUntil || (modeKey && reorderModeState[modeKey])) return;
        const id = card.getAttribute('data-id');
        if (id) openEditDishModal(id);
      });
    });

    gridEl.querySelectorAll('.btn-stock-toggle').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        if (!id) return;
        btn.disabled = true;
        try {
          const updatedDish = await dataService.toggleDishStock(id);
          if (updatedDish) {
            const isNowInStock = updatedDish.inStock !== false;
            if (verboseStockToast) {
              showToast(
                isNowInStock
                  ? `✅ "${updatedDish.name}" is now Back in Stock!`
                  : `⚠️ "${updatedDish.name}" marked Out of Stock!`,
                isNowInStock ? 'success' : 'info'
              );
            } else {
              showToast(`${updatedDish.name} marked ${isNowInStock ? 'In Stock' : 'Out of Stock'}!`, isNowInStock ? 'success' : 'info');
            }
            if (typeof renderGlobalDishes === 'function') renderGlobalDishes();
            if (typeof renderCategoryDishes === 'function') renderCategoryDishes();
            if (typeof renderCornerMenuPanel === 'function' && currentOpenedCornerMenuId) renderCornerMenuPanel();
            renderCategories();
          }
        } catch (err) {
          showToast(`Error toggling stock: ${err?.message || err}`, 'error');
        } finally {
          btn.disabled = false;
        }
      });
    });

    gridEl.querySelectorAll('.btn-manage-dish-trigger').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        if (id) openEditDishModal(id);
      });
    });

    gridEl.querySelectorAll('.btn-quick-remove-dish').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        if (id) deleteDishPrompt(id);
      });
    });
  }

  function renderCategoryDishes() {
    if (!currentOpenedCategorySlug) return;
    if (activeReorderDrag && activeReorderDrag.gridEl === categoryDishesGrid) {
      pendingDeferredMenuRender = true;
      return;
    }
    const categories = dataService.getCategories();
    const cat = categories.find(c => c.slug === currentOpenedCategorySlug || c.id === currentOpenedCategorySlug);
    if (!cat || isCornerOwnedCategory(cat)) {
      closeCategoryDetail();
      return;
    }

    const rawDishes = dataService.getDishes();
    const allDishes = getMainMenuDishes(rawDishes, categories);
    const categoryDishes = allDishes.filter(d => d.category === cat.slug || d.category === cat.id);

    // Update Category Detail Header
    const isComboCatDetail = isComboCategory(cat);
    if (catDetailEmoji) catDetailEmoji.textContent = cat.emoji || '🍽️';
    if (catDetailName) catDetailName.textContent = cat.name;
    if (catDetailCount) catDetailCount.textContent = `${categoryDishes.length} ${isComboCatDetail ? 'Combo' : 'Dish'}${categoryDishes.length === 1 ? '' : (isComboCatDetail ? 's' : 'es')}`;
    if (btnCatAddDish) {
      btnCatAddDish.innerHTML = isComboCatDetail
        ? '<i class="fa-solid fa-layer-group"></i> + Add Combo'
        : '<i class="fa-solid fa-burger"></i> + Add Food Dish';
    }
    if (btnCatEmptyAddDish) {
      btnCatEmptyAddDish.innerHTML = isComboCatDetail
        ? '<i class="fa-solid fa-layer-group"></i> + Add Combo'
        : '<i class="fa-solid fa-burger"></i> + Add Food Dish';
    }

    // Filter by search query within this category
    let filteredDishes = categoryDishes;
    if (catDishSearchQuery) {
      const tokens = catDishSearchQuery.toLowerCase().split(/\s+/).filter(Boolean);
      filteredDishes = filteredDishes.filter(d => {
        const comboStr = Array.isArray(d.comboItems) ? d.comboItems.join(' ') : '';
        const fullText = `${d.name || ''} ${d.desc || ''} ${comboStr} ${d.badge || ''} ${d.diet || ''}`.toLowerCase();
        return tokens.every(token => fullText.includes(token));
      });
    }

    if (!categoryDishesGrid) return;

    if (filteredDishes.length === 0) {
      categoryDishesGrid.innerHTML = '';
      syncReorderToggleUI('categoryDishes', btnReorderCatDishesToggle, categoryDishesGrid, false);
      attachGridDragReorder(categoryDishesGrid, { enabled: false, modeKey: 'categoryDishes' });
      if (catDishesEmptyState) {
        catDishesEmptyState.style.display = 'block';
        if (catEmptyTitle) {
          catEmptyTitle.textContent = catDishSearchQuery
            ? `No dishes matching "${catDishSearchQuery}"`
            : `No dishes in "${cat.name}" yet`;
        }
      }
      return;
    }

    if (catDishesEmptyState) catDishesEmptyState.style.display = 'none';

    const showHandles = !catDishSearchQuery;
    const canReorderCatDishes = showHandles && filteredDishes.length > 1;
    categoryDishesGrid.innerHTML = filteredDishes
      .map((dish, idx) => buildAdminDishCardHtml(dish, { reorderPos: showHandles ? (idx + 1) : 0, reorderEnabled: showHandles }))
      .join('');
    bindAdminDishGridEvents(categoryDishesGrid, { verboseStockToast: true, modeKey: 'categoryDishes' });
    syncReorderToggleUI('categoryDishes', btnReorderCatDishesToggle, categoryDishesGrid, canReorderCatDishes);
    attachGridDragReorder(categoryDishesGrid, {
      enabled: canReorderCatDishes,
      modeKey: 'categoryDishes',
      onCommitOrder: commitDishReorder
    });
  }

  function updateMergeHalfFullBadge() {
    if (!btnMergeHalfFullPairs || !mergePairsCountBadge || typeof dataService.detectHalfFullPairs !== 'function') return;
    const pairs = dataService.detectHalfFullPairs();
    if (pairs.length > 0) {
      mergePairsCountBadge.textContent = String(pairs.length);
      mergePairsCountBadge.style.display = 'inline-flex';
    } else {
      mergePairsCountBadge.textContent = '0';
      mergePairsCountBadge.style.display = 'none';
    }
  }

  // Safe wrapper for global render calls
  function renderDishes() {
    syncOutOfStockBadgeCount();
    updateMergeHalfFullBadge();
    if (currentOpenedCategorySlug) {
      renderCategoryDishes();
    }
    if ((globalDishSearchQuery || showingAllItemsOrder || showingOutOfStockOnly) && typeof renderGlobalDishes === 'function') {
      renderGlobalDishes();
    }
    if (typeof renderCorners === 'function') renderCorners();
    if (typeof renderCornerMenuPanel === 'function' && currentOpenedCornerMenuId) {
      renderCornerMenuPanel();
    }
  }

  // Preset & Uploaded gallery images in dish modal
  let presetGalleryRenderSeq = 0;

  function extractGalleryR2Key(url, explicitKey = '') {
    if (explicitKey) return String(explicitKey).trim().replace(/^\/+/, '');
    const raw = String(url || '').trim();
    if (!raw.includes('key=')) return '';
    try {
      return decodeURIComponent(raw.split('key=')[1].split('&')[0]).replace(/^\/+/, '');
    } catch {
      return '';
    }
  }

  function normalizeGalleryDedupKey(url, explicitKey = '') {
    const r2Key = extractGalleryR2Key(url, explicitKey);
    if (r2Key) return `r2:${r2Key}`;
    return String(url || '').trim();
  }

  async function renderPresetGalleryStrip(selectedImg) {
    const renderSeq = ++presetGalleryRenderSeq;
    const uploaded = (typeof dataService.getUploadedImages === 'function') ? dataService.getUploadedImages() : [];
    const presetUrls = new Set((Array.isArray(PRESET_FOOD_IMAGES) ? PRESET_FOOD_IMAGES : []).map(p => normalizeGalleryDedupKey(p.path)));
    let candidateImages = [];

    // 1. All Custom Uploaded Photos (Persistently remembered; exclude built-in presets)
    if (Array.isArray(uploaded) && uploaded.length > 0) {
      uploaded.forEach(u => {
        if (!u || !u.url) return;
        if (presetUrls.has(normalizeGalleryDedupKey(u.url))) return;
        candidateImages.push({
          name: u.name || 'Uploaded Photo',
          path: u.url,
          r2Key: extractGalleryR2Key(u.url, u.r2Key),
          isUploaded: true,
          uploadId: u.id
        });
      });
    }

    // 2. If the current selected image is custom/uploaded and not yet in images list, add it first!
    if (selectedImg && !candidateImages.some(img => normalizeGalleryDedupKey(img.path, img.r2Key) === normalizeGalleryDedupKey(selectedImg))) {
      if (selectedImg.startsWith('data:') || selectedImg.startsWith('blob:') || (selectedImg.startsWith('http') && !selectedImg.includes('unsplash')) || selectedImg.includes('key=')) {
        candidateImages.unshift({
          name: 'Current Dish Photo',
          path: selectedImg,
          r2Key: extractGalleryR2Key(selectedImg),
          isUploaded: true,
          uploadId: 'current-dish-img'
        });
      }
    }

    // 3. Cloudflare R2 bucket images
    try {
      const r2Files = await cloudflareR2Service.listImages();
      if (renderSeq !== presetGalleryRenderSeq) return;
      if (r2Files && r2Files.length > 0) {
        const r2Items = r2Files.map(rf => ({
          name: `☁️ ${rf.name}`,
          path: rf.url || rf.directUrl,
          r2Key: rf.key,
          isUploaded: true
        }));
        candidateImages = [...r2Items, ...candidateImages];
      }
    } catch (e) {
      if (renderSeq !== presetGalleryRenderSeq) return;
      console.warn('[Admin] Cloudflare R2 list skipped:', e);
    }

    if (renderSeq !== presetGalleryRenderSeq) return;

    // 4. Restaurant Presets & Deduplicate by normalized URL / R2 key
    candidateImages = [...candidateImages, ...PRESET_FOOD_IMAGES];
    const seenKeys = new Set();
    const images = [];
    for (const item of candidateImages) {
      if (!item || !item.path) continue;
      const dedupKey = normalizeGalleryDedupKey(item.path, item.r2Key);
      if (!dedupKey || seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      images.push(item);
    }

    const selectedDedupKey = normalizeGalleryDedupKey(selectedImg);
    presetImagesStrip.innerHTML = images.map(p => {
      const isSel = Boolean(selectedDedupKey && selectedDedupKey === normalizeGalleryDedupKey(p.path, p.r2Key));
      const safePath = sanitizeUrl(p.path, '/images/crispy-chicken.jpg');
      const safeName = escapeHtml(p.name || 'Dish Photo');
      const safeR2 = escapeHtml(p.r2Key || '');
      const safeUpId = escapeHtml(p.uploadId || '');
      return `
        <button type="button" class="preset-thumb-btn ${isSel ? 'active' : ''} ${p.isUploaded ? 'uploaded-thumb' : ''}" data-path="${safePath}" data-r2="${safeR2}" data-upload-id="${safeUpId}" title="${safeName}">
          <img src="${safePath}" alt="${safeName}" onerror="this.src='/images/crispy-chicken.jpg'">
          ${p.isUploaded ? '<span class="thumb-badge-up" title="Uploaded Photo"><i class="fa-solid fa-camera"></i></span>' : ''}
        </button>
      `;
    }).join('');

    presetImagesStrip.querySelectorAll('.preset-thumb-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const path = btn.getAttribute('data-path');
        const r2Key = btn.getAttribute('data-r2');
        const uploadId = btn.getAttribute('data-upload-id');
        if (pendingDishUploadedR2Key && pendingDishUploadedR2Key !== r2Key && typeof cloudflareR2Service !== 'undefined' && typeof cloudflareR2Service.deleteImage === 'function') {
          cloudflareR2Service.deleteImage(pendingDishUploadedR2Key).catch(() => {});
          pendingDishUploadedR2Key = '';
        }
        dishImageUrl.value = path;
        dishPreviewImg.src = path;
        currentDishGdriveFileId = r2Key || '';
        fileChosenText.textContent = uploadId ? 'Selected from uploaded photos' : (r2Key ? 'Selected from photo gallery' : 'Selected from gallery');
        fileChosenText.style.display = 'inline';
        renderPresetGalleryStrip(path);
      });
    });
  }

  function setModalDishStock(isInStock) {
    if (modalDishStockBtn) {
      modalDishStockBtn.className = 'btn-modal-stock-pill ' + (isInStock ? 'in-stock' : 'sold-out');
    }
    if (modalDishStockDot) {
      modalDishStockDot.style.background = isInStock ? '#10B981' : '#EF4444';
    }
    if (modalDishStockLabel) {
      modalDishStockLabel.textContent = isInStock ? 'In Stock (Accepting Orders)' : 'Sold Out / Unavailable';
    }
    if (dishStockHidden) {
      dishStockHidden.value = isInStock ? 'true' : 'false';
    }
  }

  if (modalDishStockBtn) {
    modalDishStockBtn.addEventListener('click', () => {
      const isCurrentlyStock = dishStockHidden ? dishStockHidden.value === 'true' : true;
      const nextStock = !isCurrentlyStock;
      setModalDishStock(nextStock);
      if (nextStock && inputDishHasPortions?.checked) {
        const halfOn = dishHalfInStock ? Boolean(dishHalfInStock.checked) : true;
        const fullOn = dishFullInStock ? Boolean(dishFullInStock.checked) : true;
        if (!halfOn && !fullOn) {
          if (dishHalfInStock) {
            dishHalfInStock.checked = true;
            syncPortionBoxStockUI(dishHalfInStock, dishHalfBox, dishHalfInStockLabel);
          }
          if (dishFullInStock) {
            dishFullInStock.checked = true;
            syncPortionBoxStockUI(dishFullInStock, dishFullBox, dishFullInStockLabel);
          }
        }
      }
    });
  }

  
  // Dish Schedule & Availability Controls
  const dishDaysPicker = document.getElementById('dish-days-picker');
  const dishTimeRestricted = document.getElementById('input-dish-time-restricted');
  const dishTimeContainer = document.getElementById('dish-time-inputs-container');
  const dishAvailableFrom = document.getElementById('input-dish-available-from');
  const dishAvailableTo = document.getElementById('input-dish-available-to');
  const dishScheduleSummary = document.getElementById('admin-dish-schedule-summary');

  function getSelectedDishDays() {
    if (!dishDaysPicker) return ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
    const activePills = dishDaysPicker.querySelectorAll('.dish-day-pill.active');
    const days = Array.from(activePills).map(p => p.getAttribute('data-day')).filter(Boolean);
    return days.length > 0 ? days : ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  }

  function setSelectedDishDays(days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']) {
    if (!dishDaysPicker) return;
    const lowerDays = (Array.isArray(days) ? days : ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']).map(d => String(d).toLowerCase().trim());
    dishDaysPicker.querySelectorAll('.dish-day-pill').forEach(pill => {
      const day = pill.getAttribute('data-day');
      if (lowerDays.includes(day)) {
        pill.classList.add('active');
      } else {
        pill.classList.remove('active');
      }
    });
    updateDishScheduleSummary();
  }

  function updateDishScheduleSummary() {
    if (!dishScheduleSummary) return;
    const selectedDays = getSelectedDishDays();
    const isRestricted = dishTimeRestricted ? dishTimeRestricted.checked : false;
    const fromVal = dishAvailableFrom ? dishAvailableFrom.value : '12:00';
    const toVal = dishAvailableTo ? dishAvailableTo.value : '23:30';

    let dayText = 'All 7 Days';
    if (selectedDays.length === 7) {
      dayText = 'All 7 Days';
    } else if (selectedDays.length === 5 && !selectedDays.includes('sat') && !selectedDays.includes('sun')) {
      dayText = 'Mon - Fri (Weekdays)';
    } else if (selectedDays.length === 2 && selectedDays.includes('sat') && selectedDays.includes('sun')) {
      dayText = 'Sat - Sun (Weekends)';
    } else {
      const labels = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
      dayText = selectedDays.map(d => labels[d] || d).join(', ');
    }

    if (isRestricted && fromVal && toVal) {
      dishScheduleSummary.textContent = `${dayText} · ${formatTime12h(fromVal)} - ${formatTime12h(toVal)}`;
      dishScheduleSummary.style.background = '#FEF3C7';
      dishScheduleSummary.style.color = '#92400E';
      dishScheduleSummary.style.borderColor = '#FDE68A';
    } else {
      dishScheduleSummary.textContent = `${dayText} · All Day`;
      dishScheduleSummary.style.background = '#D1FAE5';
      dishScheduleSummary.style.color = '#065F46';
      dishScheduleSummary.style.borderColor = '#A7F3D0';
    }
  }

  // Set up click handlers for Day Pills & Shortcuts
  if (dishDaysPicker) {
    dishDaysPicker.addEventListener('click', (e) => {
      const pill = e.target.closest('.dish-day-pill');
      if (!pill) return;
      const wasActive = pill.classList.contains('active');
      const activeCount = dishDaysPicker.querySelectorAll('.dish-day-pill.active').length;
      if (wasActive && activeCount === 1) {
        showToast('At least 1 day must remain selected for dish availability.', 'info');
        return;
      }
      pill.classList.toggle('active');
      updateDishScheduleSummary();
    });
  }

  document.querySelectorAll('.btn-day-quick').forEach(btn => {
    btn.addEventListener('click', () => {
      const type = btn.getAttribute('data-days');
      if (type === 'all') {
        setSelectedDishDays(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
      } else if (type === 'weekdays') {
        setSelectedDishDays(['mon', 'tue', 'wed', 'thu', 'fri']);
      } else if (type === 'weekends') {
        setSelectedDishDays(['sat', 'sun']);
      }
    });
  });

  if (dishTimeRestricted) {
    dishTimeRestricted.addEventListener('change', () => {
      if (dishTimeContainer) {
        dishTimeContainer.style.display = dishTimeRestricted.checked ? 'block' : 'none';
      }
      updateDishScheduleSummary();
    });

    const scheduleTimeToggleRow = document.querySelector('.schedule-time-toggle-row');
    if (scheduleTimeToggleRow) {
      scheduleTimeToggleRow.addEventListener('click', (e) => {
        if (e.target === dishTimeRestricted || e.target.closest('.admin-switch')) return;
        dishTimeRestricted.checked = !dishTimeRestricted.checked;
        dishTimeRestricted.dispatchEvent(new Event('change'));
      });
    }
  }

  if (dishAvailableFrom) dishAvailableFrom.addEventListener('input', updateDishScheduleSummary);
  if (dishAvailableTo) dishAvailableTo.addEventListener('input', updateDishScheduleSummary);

  document.querySelectorAll('.btn-time-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      const from = btn.getAttribute('data-from');
      const to = btn.getAttribute('data-to');
      if (dishAvailableFrom) dishAvailableFrom.value = from;
      if (dishAvailableTo) dishAvailableTo.value = to;
      updateDishScheduleSummary();
    });
  });

  function isComboEditorModeActive() {
    const toggleOn = Boolean(dishIsComboInput?.checked);
    const catCombo = isComboCategory(dishCategorySelect?.value || '');
    return toggleOn || catCombo;
  }

  function renderComboChipsBuilder() {
    if (!dishComboChipsList) return;
    const count = currentComboItems.length;
    if (comboItemsCountPill) {
      comboItemsCountPill.textContent = `${count} item${count === 1 ? '' : 's'}`;
    }

    const legacyRaw = (dishDescInput?.value || '').trim();
    if (comboLegacyConvertBar) {
      const showLegacyBar = count === 0 && isComboEditorModeActive() && (legacyRaw.includes('+') || legacyRaw.includes('\n'));
      comboLegacyConvertBar.style.display = showLegacyBar ? 'flex' : 'none';
    }

    if (count === 0) {
      dishComboChipsList.innerHTML = '<div class="combo-chips-empty">No combo items added yet — type 1 item above and press <strong>Enter</strong>.</div>';
      return;
    }

    dishComboChipsList.innerHTML = currentComboItems.map((itemText, idx) => {
      const safeText = escapeHtml(itemText);
      if (editingComboChipIndex === idx) {
        return `
          <div class="combo-item-chip is-editing" data-index="${idx}">
            <span class="combo-chip-num">${idx + 1}</span>
            <input type="text" class="combo-chip-inline-input" data-index="${idx}" value="${safeText}" maxlength="120" aria-label="Edit combo item ${idx + 1}" />
            <button type="button" class="combo-chip-btn combo-chip-save" data-index="${idx}" title="Save item"><i class="fa-solid fa-check"></i></button>
          </div>
        `;
      }
      return `
        <div class="combo-item-chip" data-index="${idx}">
          <span class="combo-chip-num">${idx + 1}</span>
          <span class="combo-chip-text" data-index="${idx}" title="Click to edit item">${safeText}</span>
          <div class="combo-chip-actions">
            ${idx > 0 ? `<button type="button" class="combo-chip-btn combo-chip-up" data-index="${idx}" title="Move up" aria-label="Move item up"><i class="fa-solid fa-arrow-up"></i></button>` : ''}
            ${idx < count - 1 ? `<button type="button" class="combo-chip-btn combo-chip-down" data-index="${idx}" title="Move down" aria-label="Move item down"><i class="fa-solid fa-arrow-down"></i></button>` : ''}
            <button type="button" class="combo-chip-btn combo-chip-edit" data-index="${idx}" title="Edit item" aria-label="Edit item"><i class="fa-solid fa-pen"></i></button>
            <button type="button" class="combo-chip-btn combo-chip-remove" data-index="${idx}" title="Remove item" aria-label="Remove item">✕</button>
          </div>
        </div>
      `;
    }).join('');

    dishComboChipsList.querySelectorAll('.combo-chip-text, .combo-chip-edit').forEach(el => {
      el.addEventListener('click', () => {
        const idx = parseInt(el.getAttribute('data-index'), 10);
        if (Number.isInteger(idx)) {
          editingComboChipIndex = idx;
          renderComboChipsBuilder();
          const inlineInp = dishComboChipsList.querySelector(`.combo-chip-inline-input[data-index="${idx}"]`);
          if (inlineInp) {
            inlineInp.focus();
            inlineInp.select();
          }
        }
      });
    });

    dishComboChipsList.querySelectorAll('.combo-chip-inline-input').forEach(inp => {
      let isInlineSettled = false;
      const saveInline = () => {
        if (isInlineSettled) return;
        const idx = parseInt(inp.getAttribute('data-index'), 10);
        if (editingComboChipIndex !== idx || !Number.isInteger(idx) || idx < 0 || idx >= currentComboItems.length) return;
        isInlineSettled = true;
        const val = inp.value.replace(/\s+/g, ' ').trim().slice(0, 120);
        if (!val) {
          currentComboItems.splice(idx, 1);
        } else {
          currentComboItems[idx] = val;
        }
        editingComboChipIndex = -1;
        renderComboChipsBuilder();
      };
      inp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          ev.stopPropagation();
          saveInline();
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          isInlineSettled = true;
          editingComboChipIndex = -1;
          renderComboChipsBuilder();
        }
      });
      inp.addEventListener('blur', saveInline);
    });

    dishComboChipsList.querySelectorAll('.combo-chip-up').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.getAttribute('data-index'), 10);
        if (idx > 0 && idx < currentComboItems.length) {
          [currentComboItems[idx - 1], currentComboItems[idx]] = [currentComboItems[idx], currentComboItems[idx - 1]];
          editingComboChipIndex = -1;
          renderComboChipsBuilder();
        }
      });
    });

    dishComboChipsList.querySelectorAll('.combo-chip-down').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.getAttribute('data-index'), 10);
        if (idx >= 0 && idx < currentComboItems.length - 1) {
          [currentComboItems[idx], currentComboItems[idx + 1]] = [currentComboItems[idx + 1], currentComboItems[idx]];
          editingComboChipIndex = -1;
          renderComboChipsBuilder();
        }
      });
    });

    dishComboChipsList.querySelectorAll('.combo-chip-remove').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.getAttribute('data-index'), 10);
        if (Number.isInteger(idx) && idx >= 0 && idx < currentComboItems.length) {
          currentComboItems.splice(idx, 1);
          editingComboChipIndex = -1;
          renderComboChipsBuilder();
        }
      });
    });
  }

  function syncDishEditorComboFieldMode() {
    const comboActive = isComboEditorModeActive();
    if (dishDescGroup) {
      dishDescGroup.style.display = comboActive ? 'none' : '';
    }
    if (dishComboItemsGroup) {
      dishComboItemsGroup.style.display = comboActive ? 'block' : 'none';
    }
    if (comboActive && currentComboItems.length === 0) {
      const legacyDesc = (dishDescInput?.value || '').trim();
      if (legacyDesc.includes('+') || legacyDesc.includes('\n')) {
        const parsed = parseComboItemsFromText(legacyDesc);
        if (parsed.length > 0) currentComboItems = parsed;
      }
    }
    renderComboChipsBuilder();
  }

  function commitComboItemInput({ silent = false } = {}) {
    if (!dishComboItemInput) return false;
    const raw = dishComboItemInput.value;
    if (!raw || !raw.trim()) return false;

    const parts = (raw.includes('+') || raw.includes('\n'))
      ? parseComboItemsFromText(raw)
      : [raw.replace(/\s+/g, ' ').trim().slice(0, 120)];

    let addedAny = false;
    for (const part of parts) {
      if (!part) continue;
      const isDup = currentComboItems.some(x => x.toLowerCase() === part.toLowerCase());
      if (isDup) {
        if (!silent && parts.length === 1) {
          showToast(`"${part}" is already in this combo list.`, 'info');
        }
        continue;
      }
      if (currentComboItems.length >= 40) {
        if (!silent) showToast('Maximum 40 items allowed per combo.', 'warning');
        break;
      }
      currentComboItems.push(part);
      addedAny = true;
    }

    dishComboItemInput.value = '';
    editingComboChipIndex = -1;
    renderComboChipsBuilder();
    return addedAny;
  }

  if (dishComboItemInput) {
    dishComboItemInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        commitComboItemInput();
      }
    });
  }
  if (btnAddComboItem) {
    btnAddComboItem.addEventListener('click', () => {
      commitComboItemInput();
      if (dishComboItemInput) dishComboItemInput.focus();
    });
  }
  if (btnSplitComboDesc) {
    btnSplitComboDesc.addEventListener('click', () => {
      const parsed = parseComboItemsFromText(dishDescInput?.value || '');
      if (parsed.length > 0) {
        currentComboItems = parsed;
        renderComboChipsBuilder();
        showToast(`Split into ${parsed.length} combo boxes!`, 'success');
      }
    });
  }

  function buildCurrentDishFormPreview() {
    const catSlug = dishCategorySelect ? dishCategorySelect.value : '';
    const cats = typeof dataService.getCategories === 'function' ? dataService.getCategories() : [];
    const catObj = cats.find(c => c.slug === catSlug || c.id === catSlug);
    const isComboChecked = dishIsComboInput ? Boolean(dishIsComboInput.checked) : isComboCategory(catSlug);
    return {
      name: dishNameInput ? dishNameInput.value.trim() : '',
      category: catSlug,
      categoryName: catObj ? catObj.name : catSlug,
      diet: dishDietInput ? dishDietInput.value.trim() : '',
      isCombo: isComboChecked,
      comboItems: normalizeComboItems(currentComboItems)
    };
  }

  function setDetailOptionMode(target, mode) {
    const cleanMode = (mode === 'show' || mode === 'hide') ? mode : 'auto';
    const hiddenMap = {
      spice: dishSpiceModeInput,
      sauce: dishSauceModeInput,
      ingredients: dishIngredientsModeInput
    };
    const wrapMap = {
      spice: dishSpiceInputsWrap,
      sauce: dishSauceInputsWrap,
      ingredients: dishIngredientsInputsWrap
    };
    if (hiddenMap[target]) hiddenMap[target].value = cleanMode;
    if (wrapMap[target]) wrapMap[target].classList.toggle('is-hidden-mode', cleanMode === 'hide');
    document.querySelectorAll(`.detail-mode-pill[data-detail-target="${target}"]`).forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-detail-mode') === cleanMode);
    });
  }

  function refreshDishDetailOptionsPreview() {
    const previewDish = buildCurrentDishFormPreview();
    const preset = getDefaultDetailPresetForDish(previewDish);

    if (dishSpiceOptionsInput) {
      dishSpiceOptionsInput.placeholder = preset.spices.length > 0
        ? `Auto: ${preset.spices.join(', ')}`
        : 'Auto-hidden for this item (or enter custom pills)';
    }
    if (dishSauceOptionsInput) {
      dishSauceOptionsInput.placeholder = preset.sauces.length > 0
        ? `Auto: ${preset.sauces.join(', ')}`
        : 'Auto-hidden for this item (or enter custom pills)';
    }
    if (dishIngredientsInput) {
      dishIngredientsInput.placeholder = `Auto: ${preset.ingredients.join(', ')}`;
    }
    if (dishCaloriesInput && !dishCaloriesManuallyEdited) {
      const guessed = estimateDishCalories(previewDish);
      dishCaloriesInput.placeholder = `Auto: ${guessed}`;
    }

    const spiceMode = dishSpiceModeInput?.value || 'auto';
    const sauceMode = dishSauceModeInput?.value || 'auto';
    const ingMode = dishIngredientsModeInput?.value || 'auto';
    const effSpice = spiceMode === 'show' ? true : (spiceMode === 'hide' ? false : preset.showSpice);
    const effSauce = sauceMode === 'show' ? true : (sauceMode === 'hide' ? false : preset.showSauce);
    const effIng = ingMode !== 'hide';

    if (adminDishOptionsSummary) {
      adminDishOptionsSummary.textContent =
        `Spice ${effSpice ? 'ON' : 'OFF'} · Dip ${effSauce ? 'ON' : 'OFF'} · Tags ${effIng ? 'ON' : 'OFF'}`;
    }
  }

  function populateDishDetailOptionsEditor(rawDetailOptions, previewDish) {
    const opts = normalizeDetailOptions(rawDetailOptions);
    const spiceMode = opts && typeof opts.showSpice === 'boolean' ? (opts.showSpice ? 'show' : 'hide') : 'auto';
    const sauceMode = opts && typeof opts.showSauce === 'boolean' ? (opts.showSauce ? 'show' : 'hide') : 'auto';
    const ingMode = opts && typeof opts.showIngredients === 'boolean' ? (opts.showIngredients ? 'show' : 'hide') : 'auto';

    setDetailOptionMode('spice', spiceMode);
    setDetailOptionMode('sauce', sauceMode);
    setDetailOptionMode('ingredients', ingMode);

    if (dishSpiceLabelInput) dishSpiceLabelInput.value = opts?.spiceLabel || '';
    if (dishSpiceOptionsInput) dishSpiceOptionsInput.value = Array.isArray(opts?.spiceOptions) ? opts.spiceOptions.join(', ') : '';
    if (dishSauceLabelInput) dishSauceLabelInput.value = opts?.sauceLabel || '';
    if (dishSauceOptionsInput) dishSauceOptionsInput.value = Array.isArray(opts?.sauceOptions) ? opts.sauceOptions.join(', ') : '';
    if (dishIngredientsInput) dishIngredientsInput.value = Array.isArray(opts?.ingredients) ? opts.ingredients.join(', ') : '';

    if (previewDish) {
      const preset = getDefaultDetailPresetForDish(previewDish);
      if (dishSpiceOptionsInput) {
        dishSpiceOptionsInput.placeholder = preset.spices.length > 0
          ? `Auto: ${preset.spices.join(', ')}`
          : 'Auto-hidden for this item (or enter custom pills)';
      }
      if (dishSauceOptionsInput) {
        dishSauceOptionsInput.placeholder = preset.sauces.length > 0
          ? `Auto: ${preset.sauces.join(', ')}`
          : 'Auto-hidden for this item (or enter custom pills)';
      }
      if (dishIngredientsInput) {
        dishIngredientsInput.placeholder = `Auto: ${preset.ingredients.join(', ')}`;
      }
    }
    refreshDishDetailOptionsPreview();
  }

  function readDishDetailOptionsFromEditor() {
    const spiceMode = dishSpiceModeInput?.value || 'auto';
    const sauceMode = dishSauceModeInput?.value || 'auto';
    const ingMode = dishIngredientsModeInput?.value || 'auto';
    return normalizeDetailOptions({
      showSpice: spiceMode === 'show' ? true : (spiceMode === 'hide' ? false : null),
      spiceLabel: dishSpiceLabelInput ? dishSpiceLabelInput.value.trim() : '',
      spiceOptions: dishSpiceOptionsInput ? dishSpiceOptionsInput.value : '',
      showSauce: sauceMode === 'show' ? true : (sauceMode === 'hide' ? false : null),
      sauceLabel: dishSauceLabelInput ? dishSauceLabelInput.value.trim() : '',
      sauceOptions: dishSauceOptionsInput ? dishSauceOptionsInput.value : '',
      showIngredients: ingMode === 'show' ? true : (ingMode === 'hide' ? false : null),
      ingredients: dishIngredientsInput ? dishIngredientsInput.value : ''
    });
  }

  document.querySelectorAll('.detail-mode-pill[data-detail-target]').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-detail-target');
      const mode = btn.getAttribute('data-detail-mode');
      if (!target || !mode) return;
      setDetailOptionMode(target, mode);
      refreshDishDetailOptionsPreview();
    });
  });

  if (btnDishOptionsReset) {
    btnDishOptionsReset.addEventListener('click', () => {
      populateDishDetailOptionsEditor(null, buildCurrentDishFormPreview());
      showToast('Food Detail buttons reset to Smart Auto mode.', 'info');
    });
  }

  if (btnDishKcalAuto) {
    btnDishKcalAuto.addEventListener('click', () => {
      const guessed = estimateDishCalories(buildCurrentDishFormPreview());
      if (dishCaloriesInput) dishCaloriesInput.value = guessed;
      dishCaloriesManuallyEdited = false;
      showToast(`Guessed ${guessed} for this dish.`, 'info');
    });
  }

  document.querySelectorAll('.btn-kcal-chip[data-kcal-delta]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!dishCaloriesInput) return;
      const delta = Number(btn.getAttribute('data-kcal-delta')) || 0;
      const fallbackNum = parseCaloriesNumber(estimateDishCalories(buildCurrentDishFormPreview())) || 250;
      const currentNum = parseCaloriesNumber(dishCaloriesInput.value) ?? fallbackNum;
      const nextNum = Math.max(20, Math.min(9999, currentNum + delta));
      dishCaloriesInput.value = formatCaloriesValue(nextNum, nextNum);
      dishCaloriesManuallyEdited = true;
    });
  });

  document.querySelectorAll('.btn-kcal-chip[data-kcal-preset]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!dishCaloriesInput) return;
      const preset = Number(btn.getAttribute('data-kcal-preset')) || 250;
      dishCaloriesInput.value = formatCaloriesValue(preset, preset);
      dishCaloriesManuallyEdited = true;
    });
  });

  if (dishCaloriesInput) {
    dishCaloriesInput.addEventListener('input', () => {
      dishCaloriesManuallyEdited = Boolean(dishCaloriesInput.value.trim());
    });
  }

  if (dishNameInput) {
    dishNameInput.addEventListener('input', () => {
      if (!dishEditId?.value && !dishCaloriesManuallyEdited && dishCaloriesInput) {
        dishCaloriesInput.value = estimateDishCalories(buildCurrentDishFormPreview());
      }
      refreshDishDetailOptionsPreview();
    });
  }

  if (dishCategorySelect) {
    dishCategorySelect.addEventListener('change', () => {
      if (!dishEditId?.value && !dishCaloriesManuallyEdited && dishCaloriesInput) {
        dishCaloriesInput.value = estimateDishCalories(buildCurrentDishFormPreview());
      }
      refreshDishDetailOptionsPreview();
    });
  }

  function openAddDishModal(defaultCategorySlug = '', opts = {}) {
    const targetSlug = defaultCategorySlug || (currentOpenedCategorySlug && currentOpenedCategorySlug !== 'all' ? currentOpenedCategorySlug : '');
    const isComboMode = Boolean(opts.isCombo) || isComboCategory(targetSlug);

    dishModalTitle.textContent = isComboMode ? 'Add New Combo Meal' : 'Add New Food Dish';
    if (dishModalIcon) dishModalIcon.textContent = isComboMode ? '🍱' : '🍔';
    if (dishModalSub) {
      dishModalSub.textContent = isComboMode
        ? 'Create a value combo meal — automatically featured first at the top of the storefront menu.'
        : 'Fill out the dish details, pricing, and choose or upload a food image.';
    }
    dishEditId.value = '';
    dishNameInput.value = '';
    dishNameInput.placeholder = isComboMode ? 'e.g. Chicken Biryani + 2pc Kebab Combo' : 'e.g. Signature Double Smash Burger';
    currentDishGdriveFileId = '';
    
    const allCategories = dataService.getCategories();
    const fallbackCatObj = defaultCategorySlug
      ? allCategories.find(c => c.slug === defaultCategorySlug || c.id === defaultCategorySlug)
      : (currentOpenedCategorySlug && currentOpenedCategorySlug !== 'all'
        ? allCategories.find(c => c.slug === currentOpenedCategorySlug || c.id === currentOpenedCategorySlug)
        : null);
    const defaultCornerId = (opts && typeof opts.cornerId === 'string')
      ? opts.cornerId.trim().toLowerCase()
      : String(fallbackCatObj?.cornerId || fallbackCatObj?.corner_id || '').trim().toLowerCase();

    updateCategoryDropdowns(allCategories, defaultCornerId);
    if (dishCornerSelect) dishCornerSelect.value = defaultCornerId;

    let targetCategorySlug = defaultCategorySlug || '';
    if (!targetCategorySlug && defaultCornerId) {
      const cornerCat = allCategories.find(c => String(c.cornerId || c.corner_id || '').trim().toLowerCase() === defaultCornerId);
      if (cornerCat) targetCategorySlug = cornerCat.slug || cornerCat.id;
    } else if (currentOpenedCategorySlug && currentOpenedCategorySlug !== 'all') {
      if (!targetCategorySlug && !defaultCornerId) targetCategorySlug = currentOpenedCategorySlug;
    }
    if (dishCategorySelect && targetCategorySlug) {
      if (!Array.from(dishCategorySelect.options).some(o => o.value === targetCategorySlug)) {
        const opt = document.createElement('option');
        opt.value = targetCategorySlug;
        opt.textContent = fallbackCatObj
          ? `${fallbackCatObj.emoji || '🍽️'} ${fallbackCatObj.name}`
          : (targetCategorySlug === 'combos' ? '🍱 Combos' : targetCategorySlug);
        dishCategorySelect.appendChild(opt);
      }
      dishCategorySelect.value = targetCategorySlug;
    }

    dishPriceInput.value = isComboMode ? '249' : '199';
    if (dishCornerPriceInput) dishCornerPriceInput.value = dishPriceInput.value;
    if (dishOwnerMarkupInput) dishOwnerMarkupInput.value = '0';
    if (inputDishHasPortions) inputDishHasPortions.checked = false;
    if (dishDefaultPortionSelect) dishDefaultPortionSelect.value = 'full';
    if (dishHalfInStock) dishHalfInStock.checked = true;
    if (dishFullInStock) dishFullInStock.checked = true;
    if (dishHalfPriceInput) dishHalfPriceInput.value = '';
    if (dishHalfOriginalPriceInput) dishHalfOriginalPriceInput.value = '';
    if (dishHalfCornerPriceInput) dishHalfCornerPriceInput.value = '';
    if (dishHalfOwnerMarkupInput) dishHalfOwnerMarkupInput.value = '0';
    if (dishFullPriceInput) dishFullPriceInput.value = '';
    if (dishFullOriginalPriceInput) dishFullOriginalPriceInput.value = '';
    if (dishFullCornerPriceInput) dishFullCornerPriceInput.value = '';
    if (dishFullOwnerMarkupInput) dishFullOwnerMarkupInput.value = '0';
    if (dishSplitPairBar) dishSplitPairBar.style.display = 'none';
    syncDishTwoPriceMode(defaultCornerId);
    if (dishOriginalPriceInput) dishOriginalPriceInput.value = '';
    if (dishSortOrderInput) dishSortOrderInput.value = '';
    syncOrderPresetActiveState('.btn-dish-order-preset', '');
    if (dishIsComboInput) dishIsComboInput.checked = isComboMode;

    dishBadgeInput.value = isComboMode ? '🔥 Value Combo' : '';
    if (dishBadgeCustomInput) {
      dishBadgeCustomInput.style.display = 'none';
      dishBadgeCustomInput.value = '';
    }
    dishTimeInput.value = '12 - 15 mins';
    dishCaloriesManuallyEdited = false;
    const newDishPreview = buildCurrentDishFormPreview();
    if (dishCaloriesInput) {
      dishCaloriesInput.value = estimateDishCalories(newDishPreview);
    }
    dishDietInput.value = 'Fresh Daily';
    dishDescInput.value = '';
    dishDescInput.placeholder = isComboMode
      ? 'List everything included in this combo (e.g. 1 Chicken Biryani + 2 Kebabs + Cold Drink)...'
      : 'Describe the flavors, seasoning, and texture...';
    currentComboItems = [];
    editingComboChipIndex = -1;
    if (dishComboItemInput) dishComboItemInput.value = '';
    syncDishEditorComboFieldMode();
    populateDishDetailOptionsEditor(null, newDishPreview);

    setModalDishStock(true);
    if (btnModalDeleteDish) btnModalDeleteDish.style.display = 'none';
    setSelectedDishDays(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
    if (dishTimeRestricted) dishTimeRestricted.checked = false;
    if (dishTimeContainer) dishTimeContainer.style.display = 'none';
    if (dishAvailableFrom) dishAvailableFrom.value = '12:00';
    if (dishAvailableTo) dishAvailableTo.value = '23:30';
    updateDishScheduleSummary();

    const defaultImg = '/images/crispy-chicken.jpg';
    dishImageUrl.value = defaultImg;
    dishPreviewImg.src = defaultImg;
    fileChosenText.textContent = 'No custom file chosen';
    pendingDishUploadedR2Key = '';

    renderPresetGalleryStrip(defaultImg);
    modalDishBackdrop.classList.add('open');
    backNav.pushStep('modal-dish', () => closeDishModal());
    dishNameInput.focus();
  }

  function openAddComboModal(opts = {}) {
    const categories = dataService.getCategories();
    const explicitCornerId = (opts && typeof opts.cornerId === 'string') ? opts.cornerId.trim().toLowerCase() : '';
    const scopedCats = explicitCornerId
      ? categories.filter(c => String(c.cornerId || c.corner_id || '').trim().toLowerCase() === explicitCornerId)
      : getMainMenuCategories(categories);
    updateCategoryDropdowns(categories, explicitCornerId);
    const comboCat = scopedCats.find(c => isComboCategory(c));
    const targetSlug = comboCat ? (comboCat.slug || comboCat.id) : 'combos';
    openAddDishModal(targetSlug, {
      isCombo: true,
      ...(typeof opts?.cornerId === 'string' ? { cornerId: opts.cornerId } : {})
    });
  }

  function openEditDishModal(id) {
    const dishes = dataService.getDishes();
    const dish = dishes.find(d => d.id === id);
    if (!dish) return;

    const isComboItem = isComboDish(dish);
    dishModalTitle.textContent = isComboItem ? 'Edit Combo Meal' : 'Edit Food Dish';
    if (dishModalIcon) dishModalIcon.textContent = isComboItem ? '🍱' : '🍔';
    if (dishModalSub) {
      dishModalSub.textContent = isComboItem
        ? 'Update combo meal details — combos are shown first at the top of the menu.'
        : 'Fill out the dish details, pricing, and choose or upload a food image.';
    }
    dishEditId.value = dish.id;
    dishNameInput.value = dish.name;

    const categories = dataService.getCategories();
    const matchedCategory = categories.find(c => c.slug === dish.category || c.id === dish.category);
    const currentDishCornerId = (dish.cornerId || dish.corner_id)
      ? String(dish.cornerId || dish.corner_id).trim().toLowerCase()
      : String(matchedCategory?.cornerId || matchedCategory?.corner_id || '').trim().toLowerCase();
    updateCategoryDropdowns(categories, currentDishCornerId);
    if (dishCornerSelect) dishCornerSelect.value = currentDishCornerId;
    if (dishCategorySelect) {
      const targetCatValue = matchedCategory ? (matchedCategory.slug || matchedCategory.id) : dish.category;
      if (targetCatValue && !Array.from(dishCategorySelect.options).some(o => o.value === targetCatValue)) {
        const opt = document.createElement('option');
        opt.value = targetCatValue;
        opt.textContent = matchedCategory
          ? `${matchedCategory.emoji || '🍽️'} ${matchedCategory.name}`
          : (targetCatValue === 'combos' ? '🍱 Combos' : targetCatValue);
        dishCategorySelect.appendChild(opt);
      }
      dishCategorySelect.value = targetCatValue;
    }
    const pricingList = typeof dataService.getCornerPricing === 'function' ? dataService.getCornerPricing() : [];
    const pRow = pricingList.find(p => (p.dish_id || p.dishId) === dish.id);
    const resolvedBasePrice = pRow ? Number(pRow.corner_price ?? pRow.cornerPrice ?? dish.price) : (dish.cornerPrice !== undefined ? Number(dish.cornerPrice) : Number(dish.price || 0));
    const resolvedMarkup = pRow ? Number(pRow.owner_markup ?? pRow.ownerMarkup ?? 0) : (dish.ownerMarkup !== undefined ? Number(dish.ownerMarkup) : Math.max(0, Number(dish.price || 0) - resolvedBasePrice));
    if (dishCornerPriceInput) dishCornerPriceInput.value = Math.max(0, Math.round(resolvedBasePrice || 0));
    if (dishOwnerMarkupInput) dishOwnerMarkupInput.value = Math.max(0, Math.round(resolvedMarkup || 0));

    dishPriceInput.value = dish.price;
    const pvEdit = normalizePortionVariants(dish.portionVariants ?? dish.portion_variants);
    if (pvEdit && pvEdit.enabled) {
      const halfP = pvEdit.portions[0];
      const fullP = pvEdit.portions[1];
      if (inputDishHasPortions) inputDishHasPortions.checked = true;
      if (dishDefaultPortionSelect) dishDefaultPortionSelect.value = pvEdit.defaultPortion || 'full';
      if (dishHalfInStock) dishHalfInStock.checked = halfP?.inStock !== false;
      if (dishFullInStock) dishFullInStock.checked = fullP?.inStock !== false;
      if (dishHalfPriceInput) dishHalfPriceInput.value = halfP?.price ? Math.round(halfP.price) : '';
      if (dishHalfOriginalPriceInput) dishHalfOriginalPriceInput.value = (halfP?.originalPrice && halfP.originalPrice > halfP.price) ? Math.round(halfP.originalPrice) : '';
      if (dishHalfCornerPriceInput) dishHalfCornerPriceInput.value = halfP?.cornerPrice !== undefined ? Math.round(halfP.cornerPrice) : Math.max(0, Math.round((halfP?.price || 0) - resolvedMarkup));
      if (dishHalfOwnerMarkupInput) dishHalfOwnerMarkupInput.value = halfP?.ownerMarkup !== undefined ? Math.round(halfP.ownerMarkup) : Math.max(0, Math.round(resolvedMarkup || 0));
      if (dishFullPriceInput) dishFullPriceInput.value = fullP?.price ? Math.round(fullP.price) : Math.round(dish.price || 0);
      if (dishFullOriginalPriceInput) dishFullOriginalPriceInput.value = (fullP?.originalPrice && fullP.originalPrice > fullP.price) ? Math.round(fullP.originalPrice) : '';
      if (dishFullCornerPriceInput) dishFullCornerPriceInput.value = fullP?.cornerPrice !== undefined ? Math.round(fullP.cornerPrice) : Math.max(0, Math.round(resolvedBasePrice || 0));
      if (dishFullOwnerMarkupInput) dishFullOwnerMarkupInput.value = fullP?.ownerMarkup !== undefined ? Math.round(fullP.ownerMarkup) : Math.max(0, Math.round(resolvedMarkup || 0));
      if (dishSplitPairBar) {
        if (pvEdit.legacyPairBackup?.halfDish && pvEdit.legacyPairBackup?.fullDish) {
          dishSplitPairBar.style.display = 'flex';
          if (dishSplitPairSummary) {
            dishSplitPairSummary.textContent = `Half: "${pvEdit.legacyPairBackup.halfDish.name}" (₹${pvEdit.legacyPairBackup.halfDish.price}) • Full: "${pvEdit.legacyPairBackup.fullDish.name}" (₹${pvEdit.legacyPairBackup.fullDish.price})`;
          }
        } else {
          dishSplitPairBar.style.display = 'none';
        }
      }
    } else {
      if (inputDishHasPortions) inputDishHasPortions.checked = false;
      if (dishDefaultPortionSelect) dishDefaultPortionSelect.value = 'full';
      if (dishHalfInStock) dishHalfInStock.checked = true;
      if (dishFullInStock) dishFullInStock.checked = true;
      if (dishHalfPriceInput) dishHalfPriceInput.value = '';
      if (dishHalfOriginalPriceInput) dishHalfOriginalPriceInput.value = '';
      if (dishHalfCornerPriceInput) dishHalfCornerPriceInput.value = '';
      if (dishHalfOwnerMarkupInput) dishHalfOwnerMarkupInput.value = '0';
      if (dishFullPriceInput) dishFullPriceInput.value = '';
      if (dishFullOriginalPriceInput) dishFullOriginalPriceInput.value = '';
      if (dishFullCornerPriceInput) dishFullCornerPriceInput.value = '';
      if (dishFullOwnerMarkupInput) dishFullOwnerMarkupInput.value = '0';
      if (dishSplitPairBar) dishSplitPairBar.style.display = 'none';
    }
    syncDishTwoPriceMode(currentDishCornerId);
    if (dishOriginalPriceInput) {
      dishOriginalPriceInput.value = (dish.originalPrice && Number(dish.originalPrice) > Number(dish.price)) ? dish.originalPrice : '';
    }
    const currentDishOrder = normalizeSortOrder(dish.sortOrder ?? dish.sort_order);
    if (dishSortOrderInput) {
      dishSortOrderInput.value = currentDishOrder || '';
    }
    syncOrderPresetActiveState('.btn-dish-order-preset', currentDishOrder || '');
    if (dishIsComboInput) {
      dishIsComboInput.checked = isComboItem;
    }

    const rawBadge = (dish.badge || '').trim();
    const hasOption = Array.from(dishBadgeInput.options).some(o => o.value === rawBadge);

    if (!rawBadge) {
      dishBadgeInput.value = '';
      if (dishBadgeCustomInput) {
        dishBadgeCustomInput.style.display = 'none';
        dishBadgeCustomInput.value = '';
      }
    } else if (hasOption) {
      dishBadgeInput.value = rawBadge;
      if (dishBadgeCustomInput) {
        dishBadgeCustomInput.style.display = 'none';
        dishBadgeCustomInput.value = '';
      }
    } else {
      dishBadgeInput.value = 'Custom';
      if (dishBadgeCustomInput) {
        dishBadgeCustomInput.style.display = 'block';
        dishBadgeCustomInput.value = rawBadge;
      }
    }

    dishTimeInput.value = dish.time || '12 - 15 mins';
    const existingCaloriesStr = String(dish.calories || '').trim();
    dishCaloriesManuallyEdited = Boolean(existingCaloriesStr);
    if (dishCaloriesInput) {
      dishCaloriesInput.value = existingCaloriesStr || estimateDishCalories(dish);
    }
    dishDietInput.value = dish.diet || 'Fresh Daily';
    dishDescInput.value = dish.desc || '';
    const existingComboItems = normalizeComboItems(dish.comboItems ?? dish.combo_items);
    const isCatCombo = isComboCategory({ slug: dish.category, name: dish.categoryName });
    if (existingComboItems.length > 0) {
      currentComboItems = existingComboItems;
    } else if ((isComboItem || isCatCombo) && dish.desc && (dish.desc.includes('+') || dish.desc.includes('\n'))) {
      currentComboItems = parseComboItemsFromText(dish.desc);
    } else {
      currentComboItems = [];
    }
    editingComboChipIndex = -1;
    if (dishComboItemInput) dishComboItemInput.value = '';
    syncDishEditorComboFieldMode();
    populateDishDetailOptionsEditor(dish.detailOptions ?? dish.detail_options, dish);
    currentDishGdriveFileId = dish.r2Key || dish.gdriveFileId || '';
    setSelectedDishDays(dish.availableDays || ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
    if (dishTimeRestricted) dishTimeRestricted.checked = Boolean(dish.timeRestricted);
    if (dishTimeContainer) dishTimeContainer.style.display = dish.timeRestricted ? 'block' : 'none';
    if (dishAvailableFrom) dishAvailableFrom.value = dish.availableFrom || '12:00';
    if (dishAvailableTo) dishAvailableTo.value = dish.availableTo || '23:30';
    updateDishScheduleSummary();

    setModalDishStock(dish.inStock !== false);
    if (btnModalDeleteDish) btnModalDeleteDish.style.display = 'inline-flex';

    const currentImg = dish.image || '/api/r2-image?key=dishes/crispy-chicken.jpg';
    dishImageUrl.value = currentImg.startsWith('data:') ? '' : currentImg;
    dishPreviewImg.src = currentImg;
    fileChosenText.textContent = currentImg.startsWith('data:') ? 'Photo upload required' : 'Current active dish photo';
    pendingDishUploadedR2Key = '';

    renderPresetGalleryStrip(currentImg);
    modalDishBackdrop.classList.add('open');
    backNav.pushStep('modal-dish', () => closeDishModal());
    dishNameInput.focus();
  }

  let pendingDishUploadedR2Key = '';

  function closeDishModal() {
    isUploadingDishPhoto = false;
    if (btnSaveDish) btnSaveDish.disabled = false;
    const dishUploadSpinnerEl = document.getElementById('dish-upload-spinner');
    if (dishUploadSpinnerEl) dishUploadSpinnerEl.style.display = 'none';
    if (dishFileUpload) dishFileUpload.value = '';
    if (pendingDishUploadedR2Key) {
      const orphanKey = pendingDishUploadedR2Key;
      pendingDishUploadedR2Key = '';
      if (typeof cloudflareR2Service !== 'undefined' && cloudflareR2Service && typeof cloudflareR2Service.deleteImage === 'function') {
        cloudflareR2Service.deleteImage(orphanKey).catch(() => {});
      }
    }
    modalDishBackdrop.classList.remove('open');
    backNav.removeStep('modal-dish');
  }

  async function deleteDishPrompt(id) {
    const dishes = dataService.getDishes();
    const dish = dishes.find(d => d.id === id);
    if (!dish) return false;

    if (confirm(`Are you sure you want to remove dish "${dish.name}" from your restaurant menu?`)) {
      try {
        await dataService.deleteDish(id);
        renderDishes();
        renderCategories();
        showToast(`Dish "${dish.name}" removed from menu!`, 'info');

        // Only delete the R2 image asset after DB deletion succeeds and if no other dish shares it
        const extractedR2Key = (!dish.r2Key && dish.image && dish.image.includes('key='))
          ? decodeURIComponent(dish.image.split('key=')[1].split('&')[0])
          : '';
        if (dish.r2Key || dish.gdriveFileId || extractedR2Key) {
          const remainingDishes = dataService.getDishes();
          const targetKey = dish.r2Key || dish.gdriveFileId || extractedR2Key;
          const isShared = remainingDishes.some(d => d.id !== id && (d.r2Key === targetKey || (dish.image && d.image === dish.image)));
          if (!isShared) {
            try {
              await cloudflareR2Service.deleteImage(targetKey);
            } catch (e) {
              console.warn('[Cloudflare R2] delete error:', e);
            }
          }
        }
        return true;
      } catch (err) {
        showToast(`Error deleting dish: ${err?.message || err}`, 'error');
        return false;
      }
    }
    return false;
  }

  if (btnModalDeleteDish) {
    btnModalDeleteDish.addEventListener('click', async () => {
      const id = dishEditId.value;
      if (id) {
        const deleted = await deleteDishPrompt(id);
        if (deleted) {
          closeDishModal();
        }
      }
    });
  }

  if (btnCatAddDish) {
    btnCatAddDish.addEventListener('click', () => {
      openAddDishModal(currentOpenedCategorySlug || '');
    });
  }
  if (btnCatEmptyAddDish) {
    btnCatEmptyAddDish.addEventListener('click', () => {
      openAddDishModal(currentOpenedCategorySlug || '');
    });
  }
  if (btnBackToCategories) {
    btnBackToCategories.addEventListener('click', closeCategoryDetail);
  }
  if (catDishSearchInput) {
    catDishSearchInput.addEventListener('input', (e) => {
      catDishSearchQuery = e.target.value.toLowerCase().trim();
      if (btnClearCatDishSearch) {
        btnClearCatDishSearch.style.display = catDishSearchQuery.length > 0 ? 'block' : 'none';
      }
      renderCategoryDishes();
    });
  }
  if (btnClearCatDishSearch) {
    btnClearCatDishSearch.addEventListener('click', () => {
      catDishSearchInput.value = '';
      catDishSearchQuery = '';
      btnClearCatDishSearch.style.display = 'none';
      renderCategoryDishes();
    });
  }

  // Global Menu Search, Out-of-Stock & All Items Display Order Controller
  function renderGlobalDishes() {
    if (!globalDishesResultsGrid || !globalDishSearchResultsPanel) return;
    if (activeReorderDrag && activeReorderDrag.gridEl === globalDishesResultsGrid) {
      pendingDeferredMenuRender = true;
      return;
    }
    const rawDishes = dataService.getDishes() || [];
    const allCategories = dataService.getCategories() || [];
    syncOutOfStockBadgeCount(rawDishes);
    const allDishes = getMainMenuDishes(rawDishes, allCategories);

    if (!globalDishSearchQuery && !showingAllItemsOrder && !showingOutOfStockOnly) {
      globalDishSearchResultsPanel.style.display = 'none';
      syncReorderToggleUI('globalDishes', btnReorderGlobalDishesToggle, globalDishesResultsGrid, false);
      if (categoriesGridTitleBar) categoriesGridTitleBar.style.display = 'flex';
      if (categoriesAdminGrid) categoriesAdminGrid.style.display = 'grid';
      return;
    }

    const allPosMap = new Map(allDishes.map((d, i) => [d.id, i + 1]));
    const tokens = globalDishSearchQuery ? globalDishSearchQuery.toLowerCase().split(/\s+/).filter(Boolean) : [];
    let matched = tokens.length > 0
      ? allDishes.filter(d => {
          const comboStr = Array.isArray(d.comboItems) ? d.comboItems.join(' ') : '';
          const fullText = `${d.name || ''} ${d.categoryName || ''} ${d.category || ''} ${d.desc || ''} ${comboStr} ${d.badge || ''}`.toLowerCase();
          return tokens.every(token => fullText.includes(token));
        })
      : allDishes;

    if (showingOutOfStockOnly) {
      matched = matched.filter(d => d && d.inStock === false);
    }

    if (categoriesGridTitleBar) categoriesGridTitleBar.style.display = 'none';
    if (categoriesAdminGrid) categoriesAdminGrid.style.display = 'none';
    globalDishSearchResultsPanel.style.display = 'block';

    const isPureAllOrderMode = Boolean(showingAllItemsOrder && !globalDishSearchQuery && !showingOutOfStockOnly);
    const canReorderGlobal = Boolean(isPureAllOrderMode && matched.length > 1);

    if (globalResultsIcon) {
      globalResultsIcon.textContent = showingOutOfStockOnly ? '🚫' : (tokens.length > 0 ? '🔍' : '📌');
    }
    if (globalResultsTitle) {
      if (showingOutOfStockOnly) {
        globalResultsTitle.textContent = tokens.length > 0 ? 'Out-of-Stock Search Results' : 'Out-of-Stock (86\'d) Dishes';
      } else {
        globalResultsTitle.textContent = tokens.length > 0 ? 'Menu Search Results' : 'All Items Display Order';
      }
    }
    if (globalResultsHint) {
      if (showingOutOfStockOnly) {
        globalResultsHint.textContent = '1-tap In Stock to restore any item back onto your live storefront';
      } else {
        globalResultsHint.textContent = tokens.length > 0
          ? 'Instant 1-tap in-stock toggle or edit dish'
          : 'Grab ⋮⋮ (or hold any card) and place at any # — others shift automatically';
      }
    }

    if (globalSearchCountBadge) {
      globalSearchCountBadge.textContent = `${matched.length} Dish${matched.length === 1 ? '' : 'es'}`;
    }

    if (matched.length === 0) {
      syncReorderToggleUI('globalDishes', btnReorderGlobalDishesToggle, globalDishesResultsGrid, false);
      attachGridDragReorder(globalDishesResultsGrid, { enabled: false, modeKey: 'globalDishes' });
      const emptyIcon = showingOutOfStockOnly ? '🎉' : '🔍';
      const emptyHeading = showingOutOfStockOnly
        ? (tokens.length > 0 ? `No out-of-stock dishes match "${escapeHtml(globalDishSearchQuery)}"` : 'All dishes are currently In Stock!')
        : `No dishes match "${escapeHtml(globalDishSearchQuery)}"`;
      const emptyDesc = showingOutOfStockOnly
        ? 'Every dish on your menu is currently available for customers.'
        : 'Check your spelling or search by another keyword.';
      globalDishesResultsGrid.innerHTML = `
        <div style="grid-column: 1 / -1; text-align: center; padding: 32px 16px; background: #FFFFFF; border-radius: 14px; border: 1.5px dashed #E5DCCB;">
          <div style="font-size: 2rem; margin-bottom: 8px;">${emptyIcon}</div>
          <h3 style="margin: 0 0 6px; font-size: 1.1rem; color: var(--admin-text-main);">${emptyHeading}</h3>
          <p style="margin: 0; font-size: 0.88rem; color: var(--admin-text-muted);">${emptyDesc}</p>
        </div>
      `;
      return;
    }

    globalDishesResultsGrid.innerHTML = matched.map((dish, idx) => {
      const dishOrderNum = normalizeSortOrder(dish.sortOrder ?? dish.sort_order);
      const mappedAllPos = allPosMap.get(dish.id) ?? (idx + 1);
      const posNumber = (!dishOrderNum && showingAllItemsOrder) ? mappedAllPos : 0;
      return buildAdminDishCardHtml(dish, {
        showCategoryChip: true,
        posNumber,
        reorderPos: isPureAllOrderMode ? mappedAllPos : 0,
        reorderEnabled: isPureAllOrderMode
      });
    }).join('');

    bindAdminDishGridEvents(globalDishesResultsGrid, { modeKey: 'globalDishes' });
    syncReorderToggleUI('globalDishes', btnReorderGlobalDishesToggle, globalDishesResultsGrid, canReorderGlobal);
    attachGridDragReorder(globalDishesResultsGrid, {
      enabled: canReorderGlobal,
      modeKey: 'globalDishes',
      onCommitOrder: commitDishReorder
    });
  }

  if (globalDishSearchInput) {
    globalDishSearchInput.addEventListener('input', (e) => {
      globalDishSearchQuery = e.target.value.toLowerCase().trim();
      if (btnClearGlobalDishSearch) {
        btnClearGlobalDishSearch.style.display = globalDishSearchQuery.length > 0 ? 'inline-flex' : 'none';
      }
      renderGlobalDishes();
    });
  }

  if (btnClearGlobalDishSearch) {
    btnClearGlobalDishSearch.addEventListener('click', () => {
      globalDishSearchInput.value = '';
      globalDishSearchQuery = '';
      btnClearGlobalDishSearch.style.display = 'none';
      renderGlobalDishes();
    });
  }
  if (btnAdminOutOfStockFilter) {
    btnAdminOutOfStockFilter.addEventListener('click', () => {
      showingOutOfStockOnly = !showingOutOfStockOnly;
      if (showingOutOfStockOnly && showingAllItemsOrder) {
        showingAllItemsOrder = false;
        if (btnAdminAllItemsOrder) btnAdminAllItemsOrder.classList.remove('active');
      }
      btnAdminOutOfStockFilter.classList.toggle('active', showingOutOfStockOnly);
      renderGlobalDishes();
    });
  }
  if (btnAdminAllItemsOrder) {
    btnAdminAllItemsOrder.addEventListener('click', () => {
      showingAllItemsOrder = !showingAllItemsOrder;
      if (showingAllItemsOrder && showingOutOfStockOnly) {
        showingOutOfStockOnly = false;
        if (btnAdminOutOfStockFilter) btnAdminOutOfStockFilter.classList.remove('active');
      }
      btnAdminAllItemsOrder.classList.toggle('active', showingAllItemsOrder);
      renderGlobalDishes();
    });
  }
  modalDishClose.addEventListener('click', closeDishModal);
  btnCancelDish.addEventListener('click', closeDishModal);
  modalDishBackdrop.addEventListener('click', (e) => {
    if (e.target === modalDishBackdrop) closeDishModal();
  });

  // (Image URL is stored in hidden #dish-image-url via upload / gallery selection)

  // Compress image file: preserve alpha transparency (PNG/WebP) with empty margin trim so transparent category/corner icons never turn black, strip accidental black corners on circular icons, while compressing opaque photos to lightweight JPEG
  function compressImageFile(file, maxWidth = 640, quality = 0.72, options = {}) {
    return new Promise((resolve) => {
      if (!file || (typeof file.size === 'number' && file.size === 0)) {
        resolve('');
        return;
      }
      const reader = new FileReader();
      reader.onload = (e) => {
        const rawResult = e?.target?.result || '';
        const isGif = file && (file.type === 'image/gif' || /\.gif$/i.test(file.name || ''));
        if (isGif && file.size <= 2 * 1024 * 1024 && rawResult) {
          resolve(rawResult);
          return;
        }
        compressImageDataUrl(rawResult, file, maxWidth, quality, options).then(resolve);
      };
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    });
  }

  // Strip accidental solid outer backgrounds (black, white, or uniform studio borders) from category icon uploads while leaving clean transparent cutouts and normal photos untouched
  function cleanCategoryIconDataUrl(dataUrl, maxWidth = 640, quality = 0.72) {
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/') || dataUrl.startsWith('data:image/gif')) {
      return Promise.resolve(dataUrl);
    }
    return compressImageDataUrl(dataUrl, null, maxWidth, quality, {
      circularIcon: true,
      onlyOnBlackBorderStrip: true,
      stripUniformBg: true
    });
  }

  function compressImageDataUrl(rawResult, fileMeta = null, maxWidth = 640, quality = 0.72, options = {}) {
    const circularIcon = options?.circularIcon === true;
    const onlyOnBlackBorderStrip = options?.onlyOnBlackBorderStrip === true;
    const stripUniformBg = options?.stripUniformBg === true;
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (!width || !height) {
          resolve(rawResult);
          return;
        }
        const maxDim = Math.max(width, height);
        if (maxDim > maxWidth) {
          const scale = maxWidth / maxDim;
          width = Math.max(1, Math.round(width * scale));
          height = Math.max(1, Math.round(height * scale));
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        let hasAlpha = false;
        let stripModified = false;
        let minX = width;
        let minY = height;
        let maxX = -1;
        let maxY = -1;
        try {
          const pixels = ctx.getImageData(0, 0, width, height).data;
          const info = inspectImagePixels(pixels, width, height, { circularIcon });
          hasAlpha = info.hasAlpha;
          minX = info.minX;
          minY = info.minY;
          maxX = info.maxX;
          maxY = info.maxY;

          if (circularIcon) {
            const stripRegion = (hasAlpha && maxX >= minX && maxY >= minY)
              ? { minX, minY, maxX, maxY }
              : null;
            let stripRes = stripCircularBlackBorder(pixels, width, height, stripRegion);
            if (!stripRes.modified && stripUniformBg && !hasAlpha) {
              stripRes = stripUniformOuterBackground(pixels, width, height, stripRegion);
            }
            if (stripRes.modified) {
              const patchedData = ctx.createImageData(width, height);
              patchedData.data.set(pixels);
              ctx.putImageData(patchedData, 0, 0);
              hasAlpha = true;
              stripModified = true;
              minX = stripRes.minX;
              minY = stripRes.minY;
              maxX = stripRes.maxX;
              maxY = stripRes.maxY;
            }
          }
        } catch {
          const nameOrType = `${fileMeta?.type || ''} ${fileMeta?.name || ''}`.toLowerCase();
          hasAlpha = nameOrType.includes('png') || nameOrType.includes('webp');
        }

        if (onlyOnBlackBorderStrip && !stripModified) {
          resolve(rawResult);
          return;
        }

        if (hasAlpha) {
          let exportCanvas = canvas;
          if (maxX >= minX && maxY >= minY) {
            const { trimW, trimH, outSize, drawW, drawH, dx, dy } = computeTrimmedSquareRect(
              { minX, minY, maxX, maxY },
              maxWidth,
              circularIcon
            );
            const outCanvas = document.createElement('canvas');
            outCanvas.width = outSize;
            outCanvas.height = outSize;
            const outCtx = outCanvas.getContext('2d');
            outCtx.clearRect(0, 0, outSize, outSize);
            outCtx.drawImage(canvas, minX, minY, trimW, trimH, dx, dy, drawW, drawH);
            exportCanvas = outCanvas;
          }
          let pngDataUrl = exportCanvas.toDataURL('image/png');
          if (pngDataUrl.length > 2000000) {
            const webpDataUrl = exportCanvas.toDataURL('image/webp', Math.max(quality, 0.85));
            if (webpDataUrl && webpDataUrl.startsWith('data:image/webp')) {
              pngDataUrl = webpDataUrl;
            }
          }
          resolve(pngDataUrl);
          return;
        }

        // Composite opaque fallback over crisp white so any edge alpha never turns black in JPEG
        ctx.save();
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, width, height);
        ctx.restore();
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => resolve(typeof rawResult === 'string' ? rawResult.replace(/^data:image\/jpg;/i, 'data:image/jpeg;') : rawResult);
      img.src = rawResult;
    });
  }

  // Image File Upload reader & Cloud Sync (Upload From Device, Paste Ctrl+V, Paste Button, Drag & Drop)
  dishFileUpload.addEventListener('change', (e) => {
    processDishUploadFiles(e.target.files);
  });

  async function processDishUploadFiles(rawFiles) {
    const files = Array.from(rawFiles || []).filter(Boolean);
    if (!files.length) return;
    if (isUploadingDishPhoto) {
      showToast('A photo upload is already in progress, please wait.', 'warning');
      return;
    }

    isUploadingDishPhoto = true;
    if (btnSaveDish) btnSaveDish.disabled = true;

    const uploadSpinner = document.getElementById('dish-upload-spinner');
    if (uploadSpinner) {
      uploadSpinner.style.display = 'inline-flex';
      uploadSpinner.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin"></i> Processing ${files.length > 1 ? files.length + ' photos' : 'photo'}...`;
    }

    try {
      let firstUploadedUrl = null;
      let successCount = 0;
      let lastUploadErrorMsg = '';
      let lastUploadAuthExpired = false;

      for (const file of files) {
        try {
          const safeFileName = file.name || `pasted_dish_${Date.now()}.png`;
          // 1. Immediately compress & render image preview locally (optimized 640px, 0.72 ~35KB)
          const compressedDataUrl = await compressImageFile(file, 640, 0.72);
          if (!compressedDataUrl) {
            lastUploadErrorMsg = 'Could not read that image file. Please try a JPG, PNG, WebP, or GIF image.';
            continue;
          }

          let finalUrl = compressedDataUrl;
          let finalFileId = '';

          // 2. Set UI preview immediately so user NEVER waits
          if (!firstUploadedUrl) {
            firstUploadedUrl = compressedDataUrl;
            dishPreviewImg.src = compressedDataUrl;
            // DO NOT write Base64 into dishImageUrl.value! Keep input reserved for permanent R2 URL.
            fileChosenText.textContent = `Uploading ${safeFileName}...`;
            fileChosenText.style.display = 'inline';
          }

          // 3. Cloud photo upload
          let uploadSucceeded = false;
          const uploadController = typeof AbortController === 'function' ? new AbortController() : null;
          let timeoutId = null;
          try {
            const timeoutPromise = new Promise((_, reject) => {
              timeoutId = setTimeout(() => {
                if (uploadController) {
                  try { uploadController.abort(); } catch {}
                }
                reject(new Error('TIMEOUT'));
              }, 25000);
            });
            const r2Res = await Promise.race([
              cloudflareR2Service.uploadImage(
                compressedDataUrl || file,
                safeFileName,
                'dishes',
                uploadController ? { signal: uploadController.signal } : {}
              ),
              timeoutPromise
            ]);
            if (!modalDishBackdrop?.classList.contains('open')) {
              if (r2Res?.key && typeof cloudflareR2Service.deleteImage === 'function') {
                cloudflareR2Service.deleteImage(r2Res.key).catch(() => {});
              }
              return;
            }
            if (r2Res?.url) {
              if (files.length === 1 && pendingDishUploadedR2Key && typeof cloudflareR2Service.deleteImage === 'function') {
                cloudflareR2Service.deleteImage(pendingDishUploadedR2Key).catch(() => {});
              }
              finalUrl = r2Res.url;
              finalFileId = r2Res.key || '';
              pendingDishUploadedR2Key = files.length === 1 ? finalFileId : '';
              await dataService.saveUploadedImage(finalUrl, safeFileName);
              dishPreviewImg.src = finalUrl;
              dishImageUrl.value = finalUrl;
              currentDishGdriveFileId = finalFileId;
              fileChosenText.textContent = `✓ Saved photo: ${safeFileName}`;
              uploadSucceeded = true;
              successCount++;
            } else {
              lastUploadErrorMsg = r2Res?.error || 'Cloud photo upload could not be completed. Please retry.';
              lastUploadAuthExpired = Boolean(r2Res?.authExpired || r2Res?.status === 401);
              fileChosenText.textContent = `⚠️ ${lastUploadErrorMsg}`;
            }
          } catch (r2Err) {
            console.warn('[Upload] Photo storage notice:', r2Err?.message || r2Err);
            lastUploadErrorMsg = r2Err?.message === 'TIMEOUT'
              ? 'Image upload timed out. Please verify connection and retry.'
              : (r2Err?.message || 'Photo upload issue. Please retry.');
            fileChosenText.textContent = `⚠️ ${lastUploadErrorMsg}`;
          } finally {
            if (timeoutId) clearTimeout(timeoutId);
          }

          if (!uploadSucceeded) {
            dishPreviewImg.src = dishImageUrl.value || '/images/crispy-chicken.jpg';
          }
        } catch (err) {
          console.error('Error processing upload file:', file?.name, err);
          if (!lastUploadErrorMsg) {
            lastUploadErrorMsg = err?.message || 'Could not process the selected image file.';
          }
        }
      }

      if (firstUploadedUrl && successCount > 0) {
        await renderPresetGalleryStrip(dishImageUrl.value || firstUploadedUrl);
        showToast(
          successCount > 1
            ? `✓ ${successCount} photos ready and saved to gallery! Click Save Food Dish to publish.`
            : '✓ Photo ready and saved to gallery! Click Save Food Dish to publish.',
          'success'
        );
      } else if (files.length > 0 && successCount === 0) {
        if (!lastUploadAuthExpired) {
          showToast(`⚠️ ${lastUploadErrorMsg || 'Image upload failed. Please verify connection and retry.'}`, 'error');
        }
      }
    } finally {
      isUploadingDishPhoto = false;
      if (btnSaveDish) btnSaveDish.disabled = false;
      if (uploadSpinner) uploadSpinner.style.display = 'none';
      if (dishFileUpload) dishFileUpload.value = '';
    }
  }

  function isAllowedRasterImageType(mime) {
    const normalized = String(mime || '').split(';')[0].trim().toLowerCase();
    return normalized.startsWith('image/') && normalized !== 'image/svg+xml';
  }

  function isAllowedRasterFile(file) {
    if (!file) return false;
    if (isAllowedRasterImageType(file.type)) return true;
    return !file.type && /\.(png|jpe?g|webp|gif)$/i.test(String(file.name || ''));
  }

  function dataUrlToImageFile(dataUrl, prefix = 'pasted_dish') {
    const raw = String(dataUrl || '').trim();
    const match = raw.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif))(?:;[^,]*)?;base64,([a-z0-9+/=\s]+)$/i);
    if (!match) return null;
    const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    try {
      const binaryString = atob(match[2].replace(/\s+/g, ''));
      const bytes = new Uint8Array(binaryString.length);
      for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }
      const ext = (mimeType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
      return new File([bytes], `${prefix}_${Date.now()}.${ext}`, { type: mimeType });
    } catch {
      return null;
    }
  }

  // Clipboard Paste (Ctrl+V / Cmd+V anywhere inside the open Food Dish or Category modal)
  function extractClipboardImageFiles(clipboardData, prefix = 'pasted_dish') {
    if (!clipboardData) return [];
    const extracted = [];
    const items = Array.from(clipboardData.items || []);
    for (const item of items) {
      if (isAllowedRasterImageType(item.type)) {
        const blob = item.getAsFile();
        if (blob) {
          const ext = (item.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
          extracted.push(
            blob instanceof File && blob.name
              ? blob
              : new File([blob], `${prefix}_${Date.now()}.${ext}`, { type: item.type })
          );
        }
      }
    }
    if (extracted.length === 0 && clipboardData.files?.length) {
      for (const f of Array.from(clipboardData.files)) {
        if (isAllowedRasterFile(f)) extracted.push(f);
      }
    }
    return extracted;
  }

  async function readClipboardImageFilesWithPrompt(prefix, onFiles) {
    if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
      showToast('Press Ctrl+V (or Cmd+V) anywhere here to paste your copied image.', 'info');
      return;
    }
    try {
      const items = await navigator.clipboard.read();
      const foundFiles = [];
      for (const item of items) {
        const types = item.types || [];
        const imgType = types.find((t) => isAllowedRasterImageType(t));
        if (imgType) {
          const blob = await item.getType(imgType);
          const ext = (imgType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
          foundFiles.push(new File([blob], `${prefix}_${Date.now()}.${ext}`, { type: imgType }));
        } else if (types.includes('text/plain')) {
          const txtBlob = await item.getType('text/plain');
          const txt = (await txtBlob.text()).trim();
          const dataFile = dataUrlToImageFile(txt, prefix);
          if (dataFile) foundFiles.push(dataFile);
        }
      }
      if (foundFiles.length > 0) {
        await onFiles(foundFiles);
      } else {
        showToast('No image found in clipboard. Copy an image first or press Ctrl+V.', 'warning');
      }
    } catch {
      showToast('Press Ctrl+V (or Cmd+V) to paste your copied image directly.', 'info');
    }
  }

  function wireImageDropzone(dropEl, onDropFiles) {
    if (!dropEl) return;
    ['dragenter', 'dragover'].forEach((evt) => {
      dropEl.addEventListener(evt, (e) => {
        if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault();
          dropEl.classList.add('paste-drop-active');
        }
      });
    });
    dropEl.addEventListener('dragleave', (e) => {
      if (!e.relatedTarget || !dropEl.contains(e.relatedTarget)) {
        dropEl.classList.remove('paste-drop-active');
      }
    });
    dropEl.addEventListener('drop', async (e) => {
      dropEl.classList.remove('paste-drop-active');
      const allFiles = Array.from(e.dataTransfer?.files || []);
      const files = allFiles.filter((f) => isAllowedRasterFile(f));
      if (files.length > 0) {
        e.preventDefault();
        await onDropFiles(files);
      } else if (allFiles.length > 0) {
        e.preventDefault();
        showToast('Please drop a JPG, PNG, WebP, or GIF image file.', 'warning');
      }
    });
  }

  document.addEventListener('paste', async (e) => {
    const isDishOpen = Boolean(modalDishBackdrop && modalDishBackdrop.classList.contains('open'));
    const isCatOpen = Boolean(modalCategoryBackdrop && modalCategoryBackdrop.classList.contains('open'));
    if (!isDishOpen && !isCatOpen) return;

    const prefix = isDishOpen ? 'pasted_dish' : 'pasted_category';
    const files = extractClipboardImageFiles(e.clipboardData, prefix);
    if (files.length > 0) {
      e.preventDefault();
      if (isDishOpen) {
        await processDishUploadFiles(files);
      } else if (typeof processCategoryUploadFile === 'function') {
        await processCategoryUploadFile(files[0]);
      }
      return;
    }

    const textVal = (e.clipboardData?.getData('text/plain') || '').trim();
    if (textVal.startsWith('data:image/')) {
      e.preventDefault();
      const file = dataUrlToImageFile(textVal, prefix);
      if (!file) {
        showToast('⚠️ Could not read pasted image data.', 'warning');
        return;
      }
      if (isDishOpen) {
        await processDishUploadFiles([file]);
      } else if (typeof processCategoryUploadFile === 'function') {
        await processCategoryUploadFile(file);
      }
    }
  });

  const btnPasteDishImage = document.getElementById('btn-paste-dish-image');
  if (btnPasteDishImage) {
    btnPasteDishImage.addEventListener('click', () => {
      readClipboardImageFilesWithPrompt('pasted_dish', (files) => processDishUploadFiles(files));
    });
  }

  const btnPasteCatImage = document.getElementById('btn-paste-cat-image');
  if (btnPasteCatImage) {
    btnPasteCatImage.addEventListener('click', () => {
      readClipboardImageFilesWithPrompt('pasted_category', (files) => {
        if (typeof processCategoryUploadFile === 'function' && files[0]) {
          return processCategoryUploadFile(files[0]);
        }
      });
    });
  }

  wireImageDropzone(document.getElementById('dish-image-selection-group'), (files) => processDishUploadFiles(files));
  wireImageDropzone(document.getElementById('cat-image-group'), (files) => {
    if (typeof processCategoryUploadFile === 'function' && files[0]) {
      return processCategoryUploadFile(files[0]);
    }
  });

  if (dishBadgeInput) {
    dishBadgeInput.addEventListener('change', () => {
      if (dishBadgeInput.value === 'Custom') {
        if (dishBadgeCustomInput) {
          dishBadgeCustomInput.style.display = 'block';
          dishBadgeCustomInput.focus();
        }
      } else {
        if (dishBadgeCustomInput) {
          dishBadgeCustomInput.style.display = 'none';
        }
      }
      if (dishIsComboInput && /\bcombos?\b/i.test(dishBadgeInput.value)) {
        dishIsComboInput.checked = true;
        if (dishModalTitle) dishModalTitle.textContent = dishEditId?.value ? 'Edit Combo Meal' : 'Add New Combo Meal';
        if (dishModalIcon) dishModalIcon.textContent = '🍱';
        syncDishEditorComboFieldMode();
      }
    });
  }

  if (dishIsComboInput) {
    dishIsComboInput.addEventListener('change', () => {
      const isEditing = Boolean(dishEditId?.value);
      if (dishIsComboInput.checked) {
        if (dishBadgeInput && !dishBadgeInput.value) {
          dishBadgeInput.value = '🔥 Value Combo';
          if (dishBadgeCustomInput) dishBadgeCustomInput.style.display = 'none';
        }
        if (dishModalTitle) dishModalTitle.textContent = isEditing ? 'Edit Combo Meal' : 'Add New Combo Meal';
        if (dishModalIcon) dishModalIcon.textContent = '🍱';
      } else {
        if (dishBadgeInput && dishBadgeInput.value === '🔥 Value Combo') {
          dishBadgeInput.value = '';
        }
        if (dishModalTitle) dishModalTitle.textContent = isEditing ? 'Edit Food Dish' : 'Add New Food Dish';
        if (dishModalIcon) dishModalIcon.textContent = '🍔';
      }
      syncDishEditorComboFieldMode();
    });
  }

  if (dishCategorySelect) {
    dishCategorySelect.addEventListener('change', () => {
      if (isComboCategory(dishCategorySelect.value)) {
        if (dishIsComboInput) dishIsComboInput.checked = true;
        if (dishBadgeInput && !dishBadgeInput.value) {
          dishBadgeInput.value = '🔥 Value Combo';
          if (dishBadgeCustomInput) dishBadgeCustomInput.style.display = 'none';
        }
        if (dishModalTitle) dishModalTitle.textContent = dishEditId?.value ? 'Edit Combo Meal' : 'Add New Combo Meal';
        if (dishModalIcon) dishModalIcon.textContent = '🍱';
      }
      if (!dishEditId?.value && dishCornerSelect) {
        const selCat = dataService.getCategories().find(c => c.slug === dishCategorySelect.value || c.id === dishCategorySelect.value);
        const catCid = selCat ? String(selCat.cornerId || selCat.corner_id || '').trim().toLowerCase() : '';
        if (catCid && !dishCornerSelect.value) {
          dishCornerSelect.value = catCid;
          dishCornerSelect.dispatchEvent(new Event('change'));
        }
      }
      syncDishEditorComboFieldMode();
    });
  }

  formDish.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isSubmittingDish) return;
    if (isUploadingDishPhoto) {
      showToast('⚠️ Photo is still uploading. Please wait a moment...', 'warning');
      return;
    }

    const name = dishNameInput.value.trim();
    if (!name) {
      showToast('Please enter a dish title / name.', 'warning');
      dishNameInput.focus();
      return;
    }

    const category = dishCategorySelect.value;
    const dishCornerId = dishCornerSelect ? (String(dishCornerSelect.value || '').trim().toLowerCase() || null) : null;
    const selectedCornerObj = dishCornerId && typeof dataService.getCornerById === 'function' ? dataService.getCornerById(dishCornerId) : null;
    const isOutsideCornerDish = Boolean(selectedCornerObj && selectedCornerObj.cornerType === 'outside');
    const hasPortions = Boolean(inputDishHasPortions?.checked);

    let price = 0;
    let originalPrice = null;
    let parsedCornerBase = null;
    let parsedOwnerMarkup = null;
    let portionVariants = null;
    let portionsHaveAnyInStock = true;

    if (hasPortions) {
      let halfPrice = 0;
      let fullPrice = 0;
      let halfCornerBase;
      let halfCornerCut;
      let fullCornerBase;
      let fullCornerCut;

      if (isOutsideCornerDish) {
        halfCornerBase = dishHalfCornerPriceInput ? Math.round(Number(dishHalfCornerPriceInput.value)) : NaN;
        halfCornerCut = dishHalfOwnerMarkupInput ? Math.max(0, Math.round(Number(dishHalfOwnerMarkupInput.value) || 0)) : 0;
        fullCornerBase = dishFullCornerPriceInput ? Math.round(Number(dishFullCornerPriceInput.value)) : NaN;
        fullCornerCut = dishFullOwnerMarkupInput ? Math.max(0, Math.round(Number(dishFullOwnerMarkupInput.value) || 0)) : 0;

        if (isNaN(halfCornerBase) || halfCornerBase <= 0) {
          showToast('Please enter a valid Half Main Price (₹) for this corner dish.', 'warning');
          if (dishHalfCornerPriceInput) dishHalfCornerPriceInput.focus();
          return;
        }
        if (isNaN(fullCornerBase) || fullCornerBase <= 0) {
          showToast('Please enter a valid Full Main Price (₹) for this corner dish.', 'warning');
          if (dishFullCornerPriceInput) dishFullCornerPriceInput.focus();
          return;
        }
        halfPrice = halfCornerBase + halfCornerCut;
        fullPrice = fullCornerBase + fullCornerCut;
        parsedCornerBase = fullCornerBase;
        parsedOwnerMarkup = fullCornerCut;
      } else {
        const rawHalfP = dishHalfPriceInput ? parseFloat(dishHalfPriceInput.value) : NaN;
        const rawFullP = dishFullPriceInput ? parseFloat(dishFullPriceInput.value) : NaN;
        if (isNaN(rawHalfP) || rawHalfP < 1) {
          showToast('Please enter a valid Half Price (₹).', 'warning');
          if (dishHalfPriceInput) dishHalfPriceInput.focus();
          return;
        }
        if (isNaN(rawFullP) || rawFullP < 1) {
          showToast('Please enter a valid Full Price (₹).', 'warning');
          if (dishFullPriceInput) dishFullPriceInput.focus();
          return;
        }
        halfPrice = Math.round(rawHalfP);
        fullPrice = Math.round(rawFullP);
      }

      const rawHalfOrig = dishHalfOriginalPriceInput ? parseFloat(dishHalfOriginalPriceInput.value) : NaN;
      const halfOrig = (!isNaN(rawHalfOrig) && rawHalfOrig > halfPrice) ? Math.round(rawHalfOrig) : null;
      const rawFullOrig = dishFullOriginalPriceInput ? parseFloat(dishFullOriginalPriceInput.value) : NaN;
      const fullOrig = (!isNaN(rawFullOrig) && rawFullOrig > fullPrice) ? Math.round(rawFullOrig) : null;

      const halfInStock = dishHalfInStock ? Boolean(dishHalfInStock.checked) : true;
      const fullInStock = dishFullInStock ? Boolean(dishFullInStock.checked) : true;
      portionsHaveAnyInStock = Boolean(halfInStock || fullInStock);

      const editDishIdVal = dishEditId?.value || '';
      const existingPrevDish = editDishIdVal ? dataService.getDishes().find(d => d && d.id === editDishIdVal) : null;
      const existingLegacyBackup = existingPrevDish?.portionVariants?.legacyPairBackup || null;

      portionVariants = normalizePortionVariants({
        enabled: true,
        defaultPortion: dishDefaultPortionSelect?.value === 'half' ? 'half' : 'full',
        portions: [
          {
            key: 'half',
            label: 'Half',
            price: halfPrice,
            ...(halfOrig ? { originalPrice: halfOrig } : {}),
            ...(halfCornerBase !== undefined ? { cornerPrice: halfCornerBase, ownerMarkup: halfCornerCut } : {}),
            inStock: halfInStock
          },
          {
            key: 'full',
            label: 'Full',
            price: fullPrice,
            ...(fullOrig ? { originalPrice: fullOrig } : {}),
            ...(fullCornerBase !== undefined ? { cornerPrice: fullCornerBase, ownerMarkup: fullCornerCut } : {}),
            inStock: fullInStock
          }
        ],
        ...(existingLegacyBackup ? { legacyPairBackup: existingLegacyBackup } : {})
      });
      price = fullPrice;
      originalPrice = fullOrig;
      if (dishPriceInput) dishPriceInput.value = String(fullPrice);
    } else {
      parsedCornerBase = isOutsideCornerDish && dishCornerPriceInput ? Math.round(Number(dishCornerPriceInput.value)) : null;
      parsedOwnerMarkup = isOutsideCornerDish && dishOwnerMarkupInput
        ? Math.max(0, Math.round(Number(dishOwnerMarkupInput.value) || 0))
        : null;
      if (isOutsideCornerDish) {
        if (isNaN(parsedCornerBase) || parsedCornerBase <= 0) {
          showToast('Please enter a valid Main Price (₹) for this corner dish.', 'warning');
          if (dishCornerPriceInput) dishCornerPriceInput.focus();
          return;
        }
        if (dishPriceInput) {
          dishPriceInput.value = parsedCornerBase + parsedOwnerMarkup;
        }
      }
      const parsedPrice = parseFloat(dishPriceInput.value);
      if (isNaN(parsedPrice) || parsedPrice <= 0) {
        showToast('Please enter a valid price for the dish.', 'warning');
        dishPriceInput.focus();
        return;
      }
      price = Math.round(parsedPrice);

      const parsedOrigPrice = dishOriginalPriceInput ? parseFloat(dishOriginalPriceInput.value) : NaN;
      originalPrice = (!isNaN(parsedOrigPrice) && parsedOrigPrice > price) ? Math.round(parsedOrigPrice) : null;
    }

    const isCombo = dishIsComboInput ? Boolean(dishIsComboInput.checked) : isComboCategory(category);
    const isComboEditorMode = isCombo || isComboCategory(category);
    if (isComboEditorMode) {
      commitComboItemInput({ silent: true });
      if (currentComboItems.length === 0) {
        showToast('Please add at least 1 combo item box (type item name and press Enter).', 'warning');
        if (dishComboItemInput) dishComboItemInput.focus();
        return;
      }
    }

    const sortOrder = dishSortOrderInput ? normalizeSortOrder(dishSortOrderInput.value.trim()) : null;
    let badge = dishBadgeInput.value.trim();
    if (badge === 'Custom') {
      badge = dishBadgeCustomInput ? dishBadgeCustomInput.value.trim() : '';
    }
    if (isCombo && !badge) {
      badge = '🔥 Value Combo';
    } else if (!isCombo && badge === '🔥 Value Combo') {
      badge = '';
    }
    const time = dishCornerId ? '' : dishTimeInput.value.trim();
    const rawCaloriesInput = dishCaloriesInput ? dishCaloriesInput.value.trim() : '';
    const diet = dishDietInput.value.trim();
    const comboItems = isComboEditorMode ? normalizeComboItems(currentComboItems) : [];
    const detailOptions = readDishDetailOptionsFromEditor();
    const calories = rawCaloriesInput
      ? (/\bkcal\b/i.test(rawCaloriesInput) ? rawCaloriesInput : formatCaloriesValue(rawCaloriesInput))
      : estimateDishCalories({
          name,
          category,
          diet,
          isCombo,
          comboItems
        });
    const desc = (isComboEditorMode && comboItems.length > 0)
      ? comboItems.join(' + ')
      : dishDescInput.value.trim();
    if (isComboEditorMode && dishDescInput && desc) {
      dishDescInput.value = desc;
    }
    let image = dishImageUrl.value.trim();
    const rawFormInStock = dishStockHidden ? dishStockHidden.value === 'true' : true;
    const inStock = hasPortions ? (rawFormInStock && portionsHaveAnyInStock) : rawFormInStock;
    const gdriveFileId = currentDishGdriveFileId || '';
    const editId = dishEditId.value;

    const availableDays = getSelectedDishDays();
    const timeRestricted = dishTimeRestricted ? dishTimeRestricted.checked : false;
    const availableFrom = (dishAvailableFrom ? dishAvailableFrom.value : '12:00').trim();
    const availableTo = (dishAvailableTo ? dishAvailableTo.value : '23:30').trim();

    if (image.startsWith('data:')) {
      showToast('⚠️ Photo is still uploading. Please wait a moment...', 'warning');
      return;
    }

    if (!image) {
      if (editId) {
        const existing = dataService.getDishes().find(d => d.id === editId);
        image = (existing?.image && !existing.image.startsWith('data:'))
          ? existing.image
          : '/api/r2-image?key=dishes/crispy-chicken.jpg';
      } else {
        image = '/api/r2-image?key=dishes/crispy-chicken.jpg';
      }
    }

    isSubmittingDish = true;
    const submitBtn = formDish.querySelector('button[type="submit"]') || btnSaveDish;
    const origBtnContent = submitBtn ? submitBtn.innerHTML : '';
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
    }

    try {
      // Ensure Combos category exists in database/storage when saving a dish into Combos
      if (isComboCategory(category) && typeof dataService.ensureCombosCategory === 'function') {
        await dataService.ensureCombosCategory();
      }

      const categories = dataService.getCategories();
      const catObj = categories.find(c => c.slug === category || c.id === category);
      const categoryName = catObj ? catObj.name : (isComboCategory(category) ? 'Combos' : category);

      // Ensure custom uploaded image is saved in the gallery (never pollute uploaded_images with built-in presets/defaults)
      const isBuiltInPresetImg = Array.isArray(PRESET_FOOD_IMAGES) && PRESET_FOOD_IMAGES.some(p => p.path === image);
      const isDefaultFallbackImg = image === '/images/crispy-chicken.jpg' || image === '/api/r2-image?key=dishes/crispy-chicken.jpg';
      if (image && !image.startsWith('data:') && !isBuiltInPresetImg && !isDefaultFallbackImg) {
        dataService.saveUploadedImage(image, name);
      }

      const allDishesSnapshot = dataService.getDishes() || [];
      const prevOrderedDishIds = (dishCornerId
        ? allDishesSnapshot.filter(d => String(d?.cornerId || d?.corner_id || '').trim().toLowerCase() === dishCornerId)
        : getMainMenuDishes(allDishesSnapshot)
      ).map(d => d.id);
      if (editId) {
        const prevDish = dataService.getDishes().find(d => d.id === editId);
        const prevSortOrder = prevDish ? normalizeSortOrder(prevDish.sortOrder ?? prevDish.sort_order) : null;
        const prevDishMatchedCat = prevDish ? categories.find(c => c.slug === prevDish.category || c.id === prevDish.category) : null;
        const prevDishCornerId = prevDish
          ? (String(prevDish.cornerId || prevDish.corner_id || '').trim().toLowerCase() || String(prevDishMatchedCat?.cornerId || prevDishMatchedCat?.corner_id || '').trim().toLowerCase())
          : '';
        const movedDishCorners = String(dishCornerId || '') !== prevDishCornerId;
        const prevImg = prevDish?.image || '';
        const prevR2Key = prevDish?.r2Key || prevDish?.gdriveFileId || (prevImg.includes('key=') ? decodeURIComponent(prevImg.split('key=')[1].split('&')[0]) : '');
        await dataService.updateDish(editId, {
          name,
          category,
          categoryName,
          cornerId: dishCornerId,
          ...(isOutsideCornerDish ? { cornerPrice: parsedCornerBase, ownerMarkup: parsedOwnerMarkup } : {}),
          price,
          originalPrice,
          portionVariants,
          detailOptions,
          isCombo,
          sortOrder,
          badge,
          time,
          calories,
          diet,
          desc,
          comboItems,
          image,
          inStock,
          availableDays,
          timeRestricted,
          availableFrom,
          availableTo,
          r2Key: currentDishGdriveFileId,
          gdriveFileId
        });
        if (sortOrder !== null && (sortOrder !== prevSortOrder || movedDishCorners) && typeof dataService.placeDishAtPosition === 'function') {
          const targetOrderedDishIds = prevOrderedDishIds.includes(editId)
            ? prevOrderedDishIds
            : [...prevOrderedDishIds, editId];
          await dataService.placeDishAtPosition(editId, sortOrder, targetOrderedDishIds);
        }
        if (prevR2Key && prevImg !== image) {
          const remaining = dataService.getDishes();
          const isShared = remaining.some(d => d.id !== editId && (d.r2Key === prevR2Key || d.image === prevImg));
          if (!isShared && typeof cloudflareR2Service !== 'undefined' && typeof cloudflareR2Service.deleteImage === 'function') {
            cloudflareR2Service.deleteImage(prevR2Key).catch(() => {});
          }
        }
        showToast(`${isCombo ? 'Combo' : 'Dish'} "${name}" updated successfully!`, 'success');
      } else {
        const createdDish = await dataService.addDish({
          name,
          category,
          categoryName,
          cornerId: dishCornerId,
          ...(isOutsideCornerDish ? { cornerPrice: parsedCornerBase, ownerMarkup: parsedOwnerMarkup } : {}),
          price,
          originalPrice,
          portionVariants,
          detailOptions,
          isCombo,
          sortOrder,
          badge,
          time,
          calories,
          diet,
          desc,
          comboItems,
          image,
          inStock,
          availableDays,
          timeRestricted,
          availableFrom,
          availableTo,
          r2Key: currentDishGdriveFileId,
          gdriveFileId
        });
        if (sortOrder !== null && createdDish?.id && typeof dataService.placeDishAtPosition === 'function') {
          await dataService.placeDishAtPosition(createdDish.id, sortOrder, [...prevOrderedDishIds, createdDish.id]);
        }
        showToast(`New ${isCombo ? 'combo' : 'dish'} "${name}" added to menu!`, 'success');
      }

      pendingDishUploadedR2Key = '';
      closeDishModal();
      renderDishes();
      renderCategories();
    } catch (err) {
      console.error('[Dish Save Error]:', err);
      showToast(`Error saving dish: ${err?.message || err}`, 'error');
    } finally {
      isSubmittingDish = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = origBtnContent;
      }
    }
  });

  if (btnSplitDishPair) {
    btnSplitDishPair.addEventListener('click', async () => {
      const targetId = dishEditId?.value || '';
      if (!targetId) return;
      if (!confirm('Split this merged dish back into its original two separate Half and Full menu cards?')) {
        return;
      }
      btnSplitDishPair.disabled = true;
      const origTxt = btnSplitDishPair.innerHTML;
      btnSplitDishPair.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Splitting...';
      try {
        await dataService.splitHalfFullPair(targetId);
        closeDishModal();
        renderDishes();
        renderCategories();
        showToast('✓ Restored separate Half & Full dishes!', 'success');
      } catch (err) {
        showToast(`Could not split pair: ${err?.message || err}`, 'error');
      } finally {
        btnSplitDishPair.disabled = false;
        btnSplitDishPair.innerHTML = origTxt;
      }
    });
  }

  let isMergingPairs = false;
  function openMergePortionsModal() {
    if (!modalMergePortionsBackdrop) return;
    if (mergePairsStatusNote) {
      mergePairsStatusNote.textContent = '';
      mergePairsStatusNote.style.display = 'none';
    }
    const pairs = typeof dataService.detectHalfFullPairs === 'function' ? dataService.detectHalfFullPairs() : [];
    if (pairs.length === 0) {
      if (mergePairsList) mergePairsList.innerHTML = '';
      if (mergePairsEmpty) mergePairsEmpty.style.display = 'block';
      if (btnConfirmMergePortions) btnConfirmMergePortions.disabled = true;
    } else {
      if (mergePairsEmpty) mergePairsEmpty.style.display = 'none';
      if (btnConfirmMergePortions) btnConfirmMergePortions.disabled = false;
      if (mergePairsList) {
        mergePairsList.innerHTML = pairs.map(p => `
          <label class="merge-pair-item">
            <input type="checkbox" class="merge-pair-checkbox" value="${escapeHtml(p.fullDish.id)}" checked>
            <div class="merge-pair-meta">
              <div class="merge-pair-title">${escapeHtml(p.baseName)}</div>
              <div class="merge-pair-prices">
                Half: <strong>₹${Math.round(Number(p.halfDish.price) || 0)}</strong> (${escapeHtml(p.halfDish.name)})
                &bull;
                Full: <strong>₹${Math.round(Number(p.fullDish.price) || 0)}</strong> (${escapeHtml(p.fullDish.name)})
              </div>
            </div>
          </label>
        `).join('');
      }
    }
    modalMergePortionsBackdrop.classList.add('open');
    backNav.pushStep('modal-merge-portions', () => closeMergePortionsModal());
  }

  function closeMergePortionsModal() {
    if (!modalMergePortionsBackdrop || isMergingPairs) return;
    modalMergePortionsBackdrop.classList.remove('open');
    backNav.removeStep('modal-merge-portions');
  }

  if (btnMergeHalfFullPairs) btnMergeHalfFullPairs.addEventListener('click', openMergePortionsModal);
  if (modalMergePortionsClose) modalMergePortionsClose.addEventListener('click', closeMergePortionsModal);
  if (btnCancelMergePortions) btnCancelMergePortions.addEventListener('click', closeMergePortionsModal);
  if (modalMergePortionsBackdrop) {
    modalMergePortionsBackdrop.addEventListener('click', (e) => {
      if (e.target === modalMergePortionsBackdrop) closeMergePortionsModal();
    });
  }
  if (btnConfirmMergePortions) {
    btnConfirmMergePortions.addEventListener('click', async () => {
      if (isMergingPairs || !mergePairsList) return;
      const selectedFullIds = Array.from(mergePairsList.querySelectorAll('.merge-pair-checkbox:checked'))
        .map(cb => String(cb.value || '').trim())
        .filter(Boolean);
      if (selectedFullIds.length === 0) {
        showToast('Please select at least 1 Half/Full pair to merge.', 'warning');
        return;
      }
      isMergingPairs = true;
      btnConfirmMergePortions.disabled = true;
      const origHtml = btnConfirmMergePortions.innerHTML;
      btnConfirmMergePortions.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Merging...';
      if (mergePairsStatusNote) mergePairsStatusNote.style.display = 'none';
      try {
        const res = await dataService.mergeHalfFullPairs(selectedFullIds);
        isMergingPairs = false;
        closeMergePortionsModal();
        renderDishes();
        renderCategories();
        showToast(`✓ Merged ${res.mergedCount} Half/Full dish pair${res.mergedCount === 1 ? '' : 's'}!`, 'success');
      } catch (err) {
        const msg = err?.message || 'Failed to merge pairs';
        if (mergePairsStatusNote) {
          mergePairsStatusNote.textContent = msg;
          mergePairsStatusNote.style.display = 'block';
        }
        showToast(msg, 'error');
      } finally {
        isMergingPairs = false;
        btnConfirmMergePortions.disabled = false;
        btnConfirmMergePortions.innerHTML = origHtml;
      }
    });
  }

  // ========================================================
  // GOOGLE DRIVE SETTINGS MODAL
  // ========================================================
  // CLOUDFLARE R2 OBJECT STORAGE STATUS & SYNC
  // ========================================================
  console.log('[Cloudflare R2] Active Bucket: cryspychiken | Endpoint: https://ac8ec178ff831995f9cc03213674c306.r2.cloudflarestorage.com');

  // ========================================================
  // 4. LIVE ORDERS MANAGEMENT & TRACKING
  // ========================================================
  function calculateOrderKPIs(orders) {
    const list = Array.isArray(orders) ? orders.filter(Boolean) : [];
    const visibleOrders = list.filter(o => o.status !== 'pending_payment' && isMainKitchenOrderVisible(o));

    let totalRevenue = 0;
    let todayRevenue = 0;
    const now = new Date();
    const todayStart = getAdminOrderDateBounds('today', '', now.getTime()).startMs;

    visibleOrders.forEach(o => {
      // Exclude cancelled and undelivered returned orders from revenue
      if (o.status !== 'cancelled' && o.status !== 'undelivered') {
        const num = parseFloat(String(o.total ?? '0').replace(/[^0-9.]/g, ''));
        if (!isNaN(num)) {
          totalRevenue += num;
          const createdMs = getAdminOrderCreatedMs(o);
          if (createdMs > 0 && createdMs >= todayStart) {
            todayRevenue += num;
          }
        }
      }
    });

    // Scope status KPI counts and All Orders pill to the active date filter (default: Today)
    const dateScopedOrders = filterOrdersByAdminDate(visibleOrders, activeOrderDateFilter, activeOrderDateKey, now.getTime());
    const total = dateScopedOrders.length;
    const accepted = dateScopedOrders.filter(o => o.status === 'accepted' || o.status === 'pending').length;
    const cooking = dateScopedOrders.filter(o => o.status === 'cooking').length;
    const ready = dateScopedOrders.filter(o => o.status === 'ready_for_pickup').length;
    const outForDelivery = dateScopedOrders.filter(o => o.status === 'on_the_way').length;
    const delivered = dateScopedOrders.filter(o => o.status === 'delivered').length;
    const undelivered = dateScopedOrders.filter(o => o.status === 'undelivered').length;
    const cancelled = dateScopedOrders.filter(o => o.status === 'cancelled').length;

    let dateRevenue = 0;
    dateScopedOrders.forEach(o => {
      if (o.status !== 'cancelled' && o.status !== 'undelivered') {
        const num = getAdminOrderNumericTotal(o);
        if (Number.isFinite(num)) dateRevenue += num;
      }
    });

    const kpiCancelledOrders = document.getElementById('kpi-cancelled-orders');
    const kpiUndeliveredOrders = document.getElementById('kpi-undelivered-orders');
    const kpiAlltimeRevenue = document.getElementById('kpi-alltime-revenue');
    if (kpiTotalOrders) kpiTotalOrders.textContent = total;
    if (kpiAcceptedOrders) kpiAcceptedOrders.textContent = accepted;
    if (kpiCookingOrders) kpiCookingOrders.textContent = cooking;
    if (kpiReadyOrders) kpiReadyOrders.textContent = ready;
    if (kpiOutOrders) kpiOutOrders.textContent = outForDelivery;
    if (kpiDeliveredOrders) kpiDeliveredOrders.textContent = delivered;
    if (kpiUndeliveredOrders) kpiUndeliveredOrders.textContent = undelivered;
    if (kpiCancelledOrders) kpiCancelledOrders.textContent = cancelled;

    // Highlight active pipeline stage KPI cards dynamically when they hold live orders (> 0)
    const liveStageFlags = [
      [kpiAcceptedOrders, accepted > 0],
      [kpiCookingOrders, cooking > 0],
      [kpiReadyOrders, ready > 0],
      [kpiOutOrders, outForDelivery > 0]
    ];
    liveStageFlags.forEach(([valueEl, hasOrders]) => {
      const cardEl = valueEl && typeof valueEl.closest === 'function' ? valueEl.closest('.kpi-card') : null;
      if (cardEl && cardEl.classList) {
        cardEl.classList.toggle('kpi-has-orders', Boolean(hasOrders));
      }
    });
    [kpiDeliveredOrders, kpiUndeliveredOrders, kpiCancelledOrders].forEach((valueEl) => {
      const cardEl = valueEl && typeof valueEl.closest === 'function' ? valueEl.closest('.kpi-card') : null;
      if (cardEl && cardEl.classList) {
        cardEl.classList.remove('kpi-has-orders');
      }
    });

    if (kpiTotalRevenue) kpiTotalRevenue.textContent = `₹${Math.round(todayRevenue)}`;
    const revScopeLabel = dataService._hasLoadedFullOrderHistory ? 'Recent History' : 'Last 2 days';
    if (kpiAlltimeRevenue) kpiAlltimeRevenue.textContent = `(${revScopeLabel}: ₹${Math.round(totalRevenue)})`;

    if (typeof syncOrderDateAndSortControlsUI === 'function') {
      syncOrderDateAndSortControlsUI({ dateTotalCount: total, dateTotalRevenue: dateRevenue });
    }

    updateOrderBadges();
  }

  // ========================================================
  // ACCEPTED ORDERS > 5 MINUTES ALERT ENGINE (UNSTARTED ORDERS)
  // ========================================================
  const alertedOverdueOrderIds = new Set();
  let lastRelativeTimestampRenderAt = Date.now();

  // ========================================================
  // READY ORDERS WITH NO RIDER > 5 MINUTES (10s ALARM x 5 WAVES)
  // ========================================================
  const KITCHEN_NO_RIDER_WAVES_KEY = 'quickbite_kitchen_no_rider_waves';
  const NO_RIDER_REMINDER_INTERVAL_MS = 5 * 60 * 1000;
  const NO_RIDER_MAX_WAVES = 5;
  const KITCHEN_NO_RIDER_ALARM_DURATION_MS = 10 * 1000;
  let kitchenNoRiderTimeout = null;
  let kitchenNoRiderChimeInterval = null;
  let isKitchenNoRiderAlarmActive = false;

  function parseTimestampFlexibleAdmin(val) {
    if (!val) return 0;
    const num = Number(val);
    if (Number.isFinite(num) && num > 1000000000) return num;
    const parsed = new Date(val).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function loadKitchenNoRiderWavesMap() {
    try {
      const raw = JSON.parse(localStorage.getItem(KITCHEN_NO_RIDER_WAVES_KEY) || '{}');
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

  function isKitchenNoRiderWaveAlerted(cleanId, anchorMs, wave) {
    if (!cleanId || !anchorMs || wave <= 0) return false;
    try {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.isNoRiderWaveAlerted === 'function') {
        if (window.AndroidNative.isNoRiderWaveAlerted(cleanId, Number(anchorMs), Number(wave))) {
          return true;
        }
      }
    } catch {}
    const key = `${cleanId}:${anchorMs}:${wave}`;
    const map = loadKitchenNoRiderWavesMap();
    return Boolean(map[key]);
  }

  function markKitchenNoRiderWaveAlerted(cleanId, anchorMs, wave) {
    if (!cleanId || !anchorMs || wave <= 0) return;
    const key = `${cleanId}:${anchorMs}:${wave}`;
    try {
      const map = loadKitchenNoRiderWavesMap();
      map[key] = Date.now();
      localStorage.setItem(KITCHEN_NO_RIDER_WAVES_KEY, JSON.stringify(map));
    } catch {}
    try {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.markNoRiderWaveAlerted === 'function') {
        window.AndroidNative.markNoRiderWaveAlerted(cleanId, Number(anchorMs), Number(wave));
      }
    } catch {}
  }

  function clearNoRiderReminderTimersOnly() {
    if (kitchenNoRiderTimeout) {
      clearTimeout(kitchenNoRiderTimeout);
      kitchenNoRiderTimeout = null;
    }
    if (kitchenNoRiderChimeInterval) {
      clearInterval(kitchenNoRiderChimeInterval);
      kitchenNoRiderChimeInterval = null;
    }
    isKitchenNoRiderAlarmActive = false;
    if (btnNoRiderStopAlarm) {
      btnNoRiderStopAlarm.style.display = 'none';
    }
  }

  function stopKitchenNoRiderAlarm(fromUserClick = false) {
    const wasActive = isKitchenNoRiderAlarmActive;
    clearNoRiderReminderTimersOnly();
    // Never silence a continuous new-order alarm if one is actively ringing
    if (isKitchenAlarmRinging) return;
    if (wasActive || fromUserClick) {
      stopKitchenAlarmAudio();
      if (fromUserClick) {
        try {
          if (typeof window !== 'undefined' && window.AndroidNative) {
            if (typeof window.AndroidNative.silenceAlarmWithoutAck === 'function') {
              window.AndroidNative.silenceAlarmWithoutAck();
            } else if (typeof window.AndroidNative.stopAlarm === 'function') {
              window.AndroidNative.stopAlarm();
            }
          }
        } catch {}
      }
    }
  }

  function startKitchenNoRiderTenSecondAlarm() {
    // Do not interrupt or shorten a continuous incoming-order siren
    if (isKitchenAlarmRinging) return;
    try {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.isAlarmRinging === 'function') {
        if (window.AndroidNative.isAlarmRinging() && ringingOrdersQueue.length > 0) return;
      }
    } catch {}

    clearNoRiderReminderTimersOnly();
    isKitchenNoRiderAlarmActive = true;
    if (btnNoRiderStopAlarm) {
      btnNoRiderStopAlarm.style.display = 'inline-flex';
    }

    const hasAndroidNative = typeof window !== 'undefined' && Boolean(window.AndroidNative);
    let nativeStarted = false;
    if (hasAndroidNative && typeof window.AndroidNative.startTimedAlarm === 'function') {
      try {
        window.AndroidNative.startTimedAlarm(KITCHEN_NO_RIDER_ALARM_DURATION_MS);
        nativeStarted = true;
      } catch (e) {
        console.warn('[Admin] Native startTimedAlarm failed:', e);
      }
    }

    if (!nativeStarted) {
      const soundMode = getKitchenAlarmSoundMode();
      if (soundMode === KITCHEN_ALARM_MODES.CLASSIC_CHIME) {
        stopKitchenAlarmAudio();
        playKitchenChime();
        kitchenNoRiderChimeInterval = setInterval(() => {
          if (isKitchenNoRiderAlarmActive && !isKitchenAlarmRinging) {
            playKitchenChime();
          } else {
            clearInterval(kitchenNoRiderChimeInterval);
            kitchenNoRiderChimeInterval = null;
          }
        }, 1600);
      } else {
        startKitchenAlarmAudio({
          onFallback: () => {
            if (!isKitchenNoRiderAlarmActive || isKitchenAlarmRinging) return;
            playKitchenChime();
            if (kitchenNoRiderChimeInterval) clearInterval(kitchenNoRiderChimeInterval);
            kitchenNoRiderChimeInterval = setInterval(() => {
              if (isKitchenNoRiderAlarmActive && !isKitchenAlarmRinging) {
                playKitchenChime();
              } else {
                clearInterval(kitchenNoRiderChimeInterval);
                kitchenNoRiderChimeInterval = null;
              }
            }, 1600);
          }
        });
      }
    }

    kitchenNoRiderTimeout = setTimeout(() => {
      stopKitchenNoRiderAlarm(false);
    }, KITCHEN_NO_RIDER_ALARM_DURATION_MS);
  }

  function updateNoRiderBanner(noRiderEntries) {
    if (!noRiderAlertBanner) return;
    if (!Array.isArray(noRiderEntries) || noRiderEntries.length === 0) {
      noRiderAlertBanner.style.display = 'none';
      return;
    }

    const sorted = [...noRiderEntries].sort((a, b) => b.elapsedMs - a.elapsedMs);
    const firstEntry = sorted[0];
    const first = firstEntry.order;
    const firstDisplayId = formatDisplayOrderId(first.id, first.pickupCode);
    const waitMins = Math.max(5, Math.floor(firstEntry.elapsedMs / 60000));

    noRiderAlertBanner.style.display = 'flex';
    if (noRiderBannerTitle) {
      noRiderBannerTitle.textContent = sorted.length === 1
        ? `⏳ No Rider Assigned • Order ${firstDisplayId} (${waitMins}m wait • alert ${firstEntry.wave}/${NO_RIDER_MAX_WAVES})`
        : `⏳ ${sorted.length} Ready Orders Waiting With No Rider (${waitMins}m oldest)`;
    }
    if (noRiderBannerSub) {
      noRiderBannerSub.textContent = `Re-ringing all on-duty riders every 5 mins (max 5 alerts). If a rider claims & delays pickup, press Release Rider on the card.`;
    }
    if (btnNoRiderStopAlarm) {
      btnNoRiderStopAlarm.style.display = isKitchenNoRiderAlarmActive ? 'inline-flex' : 'none';
      btnNoRiderStopAlarm.onclick = (e) => {
        e.stopPropagation();
        stopKitchenNoRiderAlarm(true);
      };
    }
    if (btnNoRiderView) {
      btnNoRiderView.onclick = (e) => {
        e.stopPropagation();
        switchView('view-orders');
        openOrderManageModal(first.id);
      };
    }
  }

  function checkReadyNoRiderOrders() {
    if (!isStaffSessionActive('admin') && !isStaffSessionActive('owner')) {
      if (noRiderAlertBanner) noRiderAlertBanner.style.display = 'none';
      stopKitchenNoRiderAlarm(false);
      return false;
    }

    const orders = dataService.getOrders();
    const now = Date.now();
    const noRiderEntries = [];

    orders.forEach((o) => {
      if (!o || !isMainKitchenOrderVisible(o)) return;
      if (o.status !== 'ready_for_pickup') return;
      const assignedPin = String(o.assignedRiderPin || o.assigned_rider_pin || '').trim();
      if (assignedPin) return;

      const readyAtMs = parseTimestampFlexibleAdmin(o.readyAt || o.ready_at || o.addressDetails?.readyAt || o.address_details?.readyAt);
      const relAtMs = parseTimestampFlexibleAdmin(o.lastReleasedAt || o.last_released_at || o.addressDetails?.lastReleasedAt || o.address_details?.lastReleasedAt);
      const anchorMs = Math.max(readyAtMs, relAtMs);
      if (!anchorMs || now < anchorMs) return;

      const elapsedMs = now - anchorMs;
      if (elapsedMs < NO_RIDER_REMINDER_INTERVAL_MS || elapsedMs > 2 * 60 * 60 * 1000) return;

      const wave = Math.min(NO_RIDER_MAX_WAVES, Math.floor(elapsedMs / NO_RIDER_REMINDER_INTERVAL_MS));
      if (wave < 1) return;

      noRiderEntries.push({
        order: o,
        cleanId: String(o.id || '').replace(/^#/, ''),
        anchorMs,
        elapsedMs,
        wave
      });
    });

    if (noRiderEntries.length === 0 && isKitchenNoRiderAlarmActive) {
      stopKitchenNoRiderAlarm(false);
    }

    let newlyTriggeredWave = false;
    noRiderEntries.forEach((entry) => {
      if (!isKitchenNoRiderWaveAlerted(entry.cleanId, entry.anchorMs, entry.wave)) {
        markKitchenNoRiderWaveAlerted(entry.cleanId, entry.anchorMs, entry.wave);
        newlyTriggeredWave = true;

        const dispId = formatDisplayOrderId(entry.order.id, entry.order.pickupCode);
        const waitMins = Math.max(5, Math.floor(entry.elapsedMs / 60000));
        sendSystemNotification({
          title: `⏰ No Rider Assigned (${entry.wave}/${NO_RIDER_MAX_WAVES}) • Order ${dispId}`,
          body: `Ready parcel waiting ${waitMins}m for a rider (${entry.order.customerName || 'Guest'}) — re-ringing on-duty riders.`,
          tag: `kitchen-no-rider-${entry.cleanId}-w${entry.wave}`,
          soundType: 'kitchen_no_rider_reminder',
          onClick: () => {
            switchView('view-orders');
            openOrderManageModal(entry.order.id);
          }
        });
        showToast(`⏰ No rider for ${dispId} (${waitMins}m • ${entry.wave}/${NO_RIDER_MAX_WAVES}). 10s Kitchen reminder + re-ringing riders.`, 'warning');
      }
    });

    if (newlyTriggeredWave) {
      startKitchenNoRiderTenSecondAlarm();
    }

    updateNoRiderBanner(noRiderEntries);
    return newlyTriggeredWave;
  }

  function checkOverduePendingOrders() {
    if (!isStaffSessionActive('admin') && !isStaffSessionActive('owner')) {
      if (pendingOverdueAlertBanner) pendingOverdueAlertBanner.style.display = 'none';
      if (noRiderAlertBanner) noRiderAlertBanner.style.display = 'none';
      stopKitchenNoRiderAlarm(false);
      return;
    }

    const orders = dataService.getOrders();
    const now = Date.now();
    const overdueOrders = orders.filter(o => {
      if (!o || !isMainKitchenOrderVisible(o)) return false;
      if ((o.status || 'accepted') !== 'accepted' && o.status !== 'pending') return false;
      const rawCreated = o.createdAt ?? o.created_at;
      const created = typeof rawCreated === 'number' ? rawCreated : new Date(rawCreated).getTime();
      return !isNaN(created) && created > 0 && (now - created) >= 5 * 60 * 1000;
    });

    let newlyTriggered = false;
    overdueOrders.forEach(o => {
      const cleanId = String(o.id || '').replace(/^#/, '');
      if (!alertedOverdueOrderIds.has(cleanId)) {
        alertedOverdueOrderIds.add(cleanId);
        newlyTriggered = true;

        const rawCreated = o.createdAt ?? o.created_at;
        const created = typeof rawCreated === 'number' ? rawCreated : new Date(rawCreated).getTime();
        const waitMins = Math.max(5, Math.floor((now - created) / 60000));

        // Audible chime alert
        playKitchenChime();

        // Push / Desktop notification
        const dispId = formatDisplayOrderId(o.id, o.pickupCode);
        sendSystemNotification({
          title: `⚠️ Alert: Order ${dispId} Accepted > ${waitMins} Mins!`,
          body: `Order ${dispId} (${o.customerName || 'Guest'}) has been accepted for ${waitMins}m without kitchen preparation!`,
          tag: `admin-overdue-${cleanId}`,
          onClick: () => {
            switchView('view-orders');
            openOrderManageModal(o.id);
          }
        });

        // Flash title & toast
        flashTabTitle(`⚠️ WAITING > 5M: ${dispId}!`);
        showToast(`⚠️ URGENT: Order ${dispId} has been waiting for ${waitMins} minutes! Start preparation.`, 'warning');
      }
    });

    // Clean up any alerted orders that are no longer unstarted
    alertedOverdueOrderIds.forEach(id => {
      const stillUnstarted = orders.some(o => o && String(o.id || '').replace(/^#/, '') === id && ((o.status || 'accepted') === 'accepted' || o.status === 'pending'));
      if (!stillUnstarted) {
        alertedOverdueOrderIds.delete(id);
      }
    });

    // Update banner UI
    updateOverdueBanner(overdueOrders);
    const noRiderNewlyTriggered = checkReadyNoRiderOrders();

    // If active view is orders and newly triggered (or periodic 60s ticker), re-render
    const shouldPeriodicRender = (now - lastRelativeTimestampRenderAt >= 60000) && orders.some(o => ['pending', 'accepted', 'cooking', 'ready_for_pickup', 'on_the_way'].includes(o.status));
    if ((newlyTriggered || noRiderNewlyTriggered || shouldPeriodicRender) && activeView === 'view-orders') {
      lastRelativeTimestampRenderAt = now;
      renderOrders();
    }
  }

  function updateOverdueBanner(overdueList) {
    if (!pendingOverdueAlertBanner) return;
    if (!Array.isArray(overdueList) || overdueList.length === 0) {
      pendingOverdueAlertBanner.style.display = 'none';
      return;
    }

    pendingOverdueAlertBanner.style.display = 'flex';
    const first = overdueList[0];
    const firstDisplayId = formatDisplayOrderId(first.id, first.pickupCode);
    const rawCreated = first.createdAt ?? first.created_at;
    const created = typeof rawCreated === 'number' ? rawCreated : new Date(rawCreated).getTime();
    const waitMins = Math.max(5, Math.floor((Date.now() - created) / 60000));

    if (overdueBannerTitle) {
      overdueBannerTitle.textContent = overdueList.length === 1
        ? `⚠️ Order ${firstDisplayId} Accepted > ${waitMins} Minutes!`
        : `⚠️ ${overdueList.length} Orders Waiting for Preparation > 5 Mins!`;
    }
    if (overdueBannerSub) {
      overdueBannerSub.textContent = `Action required: ${first.customerName || 'Customer'} is waiting. Please start kitchen preparation now.`;
    }

    if (btnOverdueQuickAccept) {
      btnOverdueQuickAccept.onclick = (e) => {
        e.stopPropagation();
        const isDirectDispatch = dataService.isDirectDispatchOnPrep
          ? dataService.isDirectDispatchOnPrep()
          : Boolean(dataService.getSettings()?.directDispatchOnPrep === true);
        const nextTarget = first.status === 'pending'
          ? 'accepted'
          : (isDirectDispatch ? 'ready_for_pickup' : 'cooking');
        const updated = dataService.updateOrderStatus(first.id, nextTarget);
        if (updated) {
          if (isKitchenAlarmRinging) {
            stopKitchenAlarm(true, { orderId: first.id });
          }
          const label = nextTarget === 'accepted'
            ? 'Accepted'
            : (nextTarget === 'ready_for_pickup' ? 'Ready to Dispatch' : 'Preparing');
          showToast(`🔥 Order ${firstDisplayId} moved to ${label}!`, 'success');
          checkOverduePendingOrders();
          renderOrders();
          if (updated.serverPromise) {
            updated.serverPromise.then(
              resOrder => reconcileServerAdvanceUI(first.id, nextTarget, resOrder),
              () => {}
            );
            updated.serverPromise.catch(err => {
              showToast(`⚠️ Could not update order ${firstDisplayId}: ${err?.message || 'Server rejected transition'}`, 'error');
              renderOrders();
              checkOverduePendingOrders();
            });
          }
        }
      };
    }

    if (btnOverdueQuickView) {
      btnOverdueQuickView.onclick = (e) => {
        e.stopPropagation();
        switchView('view-orders');
        openOrderManageModal(first.id);
      };
    }
  }

  function resolveOrderItemComboItems(it) {
    if (!it || typeof it !== 'object') return [];
    const snapshotItems = normalizeComboItems(it.comboItems ?? it.combo_items);
    if (snapshotItems.length > 0) return snapshotItems;
    const allDishes = (typeof dataService.getDishes === 'function') ? dataService.getDishes() : [];
    const matched = (it.id && typeof dataService.getDishById === 'function' ? dataService.getDishById(it.id) : null)
      || allDishes.find(d => d && it.name && String(d.name).trim().toLowerCase() === String(it.name).trim().toLowerCase());
    if (!matched) return [];
    const catalogCombo = normalizeComboItems(matched.comboItems ?? matched.combo_items);
    if (catalogCombo.length > 0) return catalogCombo;
    if ((isComboDish(matched) || isComboCategory({ slug: matched.category, name: matched.categoryName })) && matched.desc && (matched.desc.includes('+') || matched.desc.includes('\n'))) {
      return parseComboItemsFromText(matched.desc);
    }
    return [];
  }

  function resolveOrderItemCustomizations(it) {
    if (!it || typeof it !== 'object') return { spice: '', sauce: '' };
    const spice = typeof it.spice === 'string' ? it.spice.trim() : '';
    const sauce = typeof it.sauce === 'string' ? it.sauce.trim() : '';
    return { spice, sauce };
  }

  function renderOrderItemModsHtml(it, chipClass = 'order-item-mod-chip', rowClass = 'order-item-mods-row') {
    const { spice, sauce } = resolveOrderItemCustomizations(it);
    if (!spice && !sauce) return '';
    const chips = [];
    if (spice) chips.push(`<span class="${chipClass} is-spice">🌶️ ${escapeHtml(spice)}</span>`);
    if (sauce) chips.push(`<span class="${chipClass} is-sauce">🥣 ${escapeHtml(sauce)}</span>`);
    return `<div class="${rowClass}">${chips.join('')}</div>`;
  }

  function renderOrders() {
    const orders = dataService.getOrders();
    calculateOrderKPIs(orders);

    // Check for stale unresolved orders from prior shift
    const now = new Date();
    const todayStart = getShiftStartTimeMs(now);
    const staleShiftOrders = (orders || []).filter(o => {
      if (!o || !isMainKitchenOrderVisible(o)) return false;
      const isUnresolved = ['pending', 'accepted', 'cooking', 'ready', 'ready_for_pickup'].includes(o.status);
      if (!isUnresolved) return false;
      const rawCreated = o.createdAt ?? o.created_at;
      const createdMs = typeof rawCreated === 'number' ? rawCreated : new Date(rawCreated).getTime();
      return !isNaN(createdMs) && createdMs > 0 && createdMs < todayStart;
    });

    const staleBanner = document.getElementById('stale-shift-orders-banner');
    const staleCountEl = document.getElementById('stale-orders-count');
    const btnStaleFilter = document.getElementById('btn-stale-orders-filter');
    const btnStaleDismiss = document.getElementById('btn-stale-orders-dismiss');

    if (staleBanner && staleCountEl) {
      if (staleShiftOrders.length > 0 && !sessionStorage.getItem('dismiss_stale_shift_banner')) {
        staleBanner.style.display = 'flex';
        staleCountEl.textContent = staleShiftOrders.length;
        if (btnStaleFilter) {
          const firstRawId = staleShiftOrders[0]?.id ? String(staleShiftOrders[0].id) : '';
          const firstDigits = firstRawId.replace(/\D/g, '').slice(-4);
          btnStaleFilter.dataset.firstStaleId = firstDigits || firstRawId.replace(/^#/, '').trim();
          if (!btnStaleFilter.dataset.bound) {
            btnStaleFilter.dataset.bound = '1';
            btnStaleFilter.addEventListener('click', () => {
              const staleId = (btnStaleFilter.dataset.firstStaleId || '').trim();
              if (!staleId) return;
              orderSearchQuery = staleId.toLowerCase();
              if (orderSearchInput) orderSearchInput.value = staleId;
              const clearAdminSearchBtn = document.getElementById('btn-clear-admin-order-search');
              if (clearAdminSearchBtn) clearAdminSearchBtn.style.display = 'inline-flex';
              if (typeof setAdminOrderDateFilter === 'function') {
                setAdminOrderDateFilter('all', '', { skipRender: true, skipAutoHistory: true });
              } else {
                activeOrderDateFilter = 'all';
              }
              if (typeof setActiveOrderFilter === 'function') {
                setActiveOrderFilter('all');
              } else {
                activeOrderFilter = 'all';
                adminOrdersPage = 1;
                renderOrders();
              }
            });
          }
        }
        if (btnStaleDismiss && !btnStaleDismiss.dataset.bound) {
          btnStaleDismiss.dataset.bound = '1';
          btnStaleDismiss.addEventListener('click', () => {
            sessionStorage.setItem('dismiss_stale_shift_banner', '1');
            staleBanner.style.display = 'none';
          });
        }
      } else {
        staleBanner.style.display = 'none';
      }
    }

    let filtered = Array.isArray(orders) ? orders.filter(Boolean) : [];
    const allVisibleOrders = filtered.filter(o => o.status !== 'pending_payment' && isMainKitchenOrderVisible(o));

    // Date filter (defaults to Today's orders)
    const dateScopedOrders = filterOrdersByAdminDate(allVisibleOrders, activeOrderDateFilter, activeOrderDateKey, now.getTime());
    filtered = dateScopedOrders;

    // Status filter
    if (activeOrderFilter && activeOrderFilter !== 'all') {
      filtered = filtered.filter(o => {
        if (!o) return false;
        const st = o.status || 'accepted';
        if (activeOrderFilter === 'accepted') {
          return st === 'accepted' || st === 'pending';
        }
        return st === activeOrderFilter;
      });
    }

    // Search query
    const matchesOrderSearch = (o, q) => {
      if (!o) return false;
      const oid = String(o.id || '').toLowerCase();
      const dispId = formatDisplayOrderId(o.id, o.pickupCode).toLowerCase();
      const itemsFromArr = Array.isArray(o.items) ? o.items.map(it => it?.name || '').join(' ').toLowerCase() : '';
      const items = `${String(o.itemsSummary || '').toLowerCase()} ${itemsFromArr}`;
      const cname = String(o.customerName || '').toLowerCase();
      const cphone = String(o.customerPhone || o.phone || '').toLowerCase();
      const pcode = String(o.pickupCode || '').toLowerCase();
      const payMethod = (o.paymentMethod || (o.isPaidOnline ? 'online paid' : (o.doorstepUpi ? 'doorstep upi' : 'cod cash'))).toLowerCase();
      return oid.includes(q) ||
             dispId.includes(q) ||
             items.includes(q) ||
             cname.includes(q) ||
             cphone.includes(q) ||
             pcode.includes(q) ||
             payMethod.includes(q);
    };

    if (orderSearchQuery) {
      const q = String(orderSearchQuery).toLowerCase().trim();
      filtered = filtered.filter(o => matchesOrderSearch(o, q));
    }

    // Order sorter (newest first by default)
    filtered = sortAdminOrders(filtered, activeOrderSort);

    if (filtered.length === 0) {
      ordersContainer.innerHTML = '';
      ordersEmptyState.style.display = 'block';
      if (typeof renderAdminOrdersEmptyState === 'function') {
        renderAdminOrdersEmptyState(allVisibleOrders, dateScopedOrders, matchesOrderSearch);
      }
      const oldPagination = document.getElementById('admin-orders-pagination');
      if (oldPagination) oldPagination.style.display = 'none';
      checkOverduePendingOrders();
      return;
    }

    ordersEmptyState.style.display = 'none';

    // Calculate pagination (25 orders per page)
    const totalOrders = filtered.length;
    const totalPages = Math.ceil(totalOrders / ADMIN_ORDERS_PER_PAGE) || 1;
    if (adminOrdersPage > totalPages) adminOrdersPage = totalPages;
    if (adminOrdersPage < 1) adminOrdersPage = 1;
    const startIndex = (adminOrdersPage - 1) * ADMIN_ORDERS_PER_PAGE;
    const endIndex = Math.min(startIndex + ADMIN_ORDERS_PER_PAGE, totalOrders);
    const pageOrders = filtered.slice(startIndex, endIndex);

    ordersContainer.innerHTML = pageOrders.map(order => {
      const orderCreatedTs = getAdminOrderCreatedMs(order) || order.createdAt || order.created_at;
      const timeAgo = formatTimeAgo(orderCreatedTs);
      const dateTimeMeta = formatAdminOrderDateTime(orderCreatedTs, now.getTime());
      const statusClass = `status-${order.status || 'accepted'}`;
      let statusLabel = '';
      const rawStatusLabelStr = String(order.statusLabel || '');
      if (order.status === 'cancelled') statusLabel = 'Cancelled';
      else if (order.status === 'undelivered') statusLabel = 'Undelivered (Returned)';
      else if (order.status === 'cooking') statusLabel = (rawStatusLabelStr.includes('Waiting for') || isMixedOrderMainReady(order)) ? (rawStatusLabelStr.includes('Waiting for') ? rawStatusLabelStr : 'Savera Ready • Waiting for Corner') : 'Preparing';
      else if (order.status === 'ready_for_pickup') statusLabel = 'Ready to Dispatch';
      else if (order.status === 'on_the_way') statusLabel = 'Dispatched';
      else if (order.status === 'delivered') statusLabel = 'Delivered';
      else if (order.status === 'accepted') statusLabel = 'Accepted';
      else if (order.status === 'pending') statusLabel = 'Pending Acceptance';
      else statusLabel = order.statusLabel || 'Accepted';

      const orderCornerStatuses = order.cornerStatuses || order.corner_statuses || order.addressDetails?.cornerStatuses || null;
      const orderScopeVal = String(order.orderScope || order.order_scope || order.addressDetails?.orderScope || 'main_only');
      const rejectedCornerSlots = getOrderRejectedCornerSlots(order);
      if (rejectedCornerSlots.length > 0 && !['cancelled', 'delivered', 'undelivered'].includes(order.status)) {
        statusLabel = `Rejected by ${rejectedCornerSlots.map(s => s.cornerName).join(', ')}`;
      }
      let pubgLobbyHtml = '';
      if (orderScopeVal === 'mixed' && orderCornerStatuses && typeof orderCornerStatuses === 'object') {
        const lobbyChips = Object.entries(orderCornerStatuses).map(([key, slot]) => {
          const st = String(slot?.status || 'pending').toLowerCase();
          const label = key === 'main' ? '🏠 Savera Main' : `🏪 ${escapeHtml(slot?.cornerName || key)}`;
          const isReady = st === 'ready' || st === 'handed_over';
          const isRejected = st === 'rejected';
          const prepSuffix = (!isReady && !isRejected && slot?.prepMins) ? ` • ⏱️ ${Number(slot.prepMins)}m` : '';
          const stateText = isRejected
            ? `❌ Rejected${slot?.rejectionReason ? ` (${escapeHtml(slot.rejectionReason)})` : ''}`
            : (isReady
              ? (key === 'main' ? '✅ Ready' : '✅ Handed Over')
              : (st === 'cooking' ? `🔥 Cooking${prepSuffix}` : (st === 'accepted' ? `👍 Accepted${prepSuffix}` : '⏳ Waiting')));
          const chipStyle = isRejected ? ' style="background:#FEE2E2; color:#991B1B; border-color:#FCA5A5;"' : '';
          return `<span class="pubg-lobby-chip ${isReady ? 'is-ready' : ''}"${chipStyle}>${label}: ${stateText}</span>`;
        }).join('');
        if (lobbyChips) {
          pubgLobbyHtml = `
            <div class="pubg-lobby-banner">
              <div class="pubg-lobby-title">${rejectedCornerSlots.length > 0 ? '⚠️ Corner Rejection Alert (Cancel &amp; Refund Required)' : '🎮 PUBG Dispatch Lobby (Rider notifies when ALL ready)'}</div>
              <div class="pubg-lobby-chips">${lobbyChips}</div>
            </div>
          `;
        }
      }

      // Check if order has been waiting without cooking for > 5 minutes
      const isUnstarted = (order.status || 'accepted') === 'accepted' || order.status === 'pending';
      const createdMs = getAdminOrderCreatedMs(order);
      const ageMs = createdMs > 0 ? Math.max(0, Date.now() - createdMs) : 0;
      const actualAgeMins = Math.floor(ageMs / 60000);
      const isOverdue = isUnstarted && ageMs >= 5 * 60 * 1000;
      const overdueMins = Math.max(5, actualAgeMins);
      const cardOverdueClass = isOverdue ? 'order-card-overdue' : '';
      const overdueBadgeHtml = isOverdue ? `
        <div class="badge-pending-overdue">
          <i class="fa-solid fa-triangle-exclamation fa-beat"></i> ⚠️ WAITING: Accepted ${overdueMins}m ago!
        </div>
      ` : '';

      // Next status action: Accepted -> Preparing -> Ready to Dispatch -> Dispatched -> Delivered
      const safeOrderId = escapeHtml(String(order.id || ''));
      let nextActionBtn = '';
      if (order.status === 'cancelled') {
        const reasonText = order.cancellationReason ? escapeHtml(order.cancellationReason) : 'Cancelled by Kitchen';
        nextActionBtn = `<span class="btn-advance-status" style="background:#FEE2E2; color:#DC2626; border:1px solid #FECACA; cursor:default;" title="${reasonText}">❌ Cancelled</span>`;
      } else if (order.status === 'undelivered') {
        const reasonText = order.undeliveredReason || order.cancellationReason || 'Customer unreachable at doorstep';
        nextActionBtn = `<span class="btn-advance-status" style="background:#FFF7ED; color:#C2410C; border:1.5px solid #FDBA74; cursor:default;" title="${escapeHtml(reasonText)}"><i class="fa-solid fa-box-archive"></i> Returned to Kitchen</span>`;
      } else if (rejectedCornerSlots.length > 0 && ['pending', 'accepted', 'cooking'].includes(order.status)) {
        nextActionBtn = `<button type="button" class="btn-advance-status btn-cancel-rejected-corner" data-cancel-id="${safeOrderId}" style="background:#DC2626; color:#FFFFFF;">❌ Cancel &amp; Refund</button>`;
      } else if (order.status === 'pending') {
        nextActionBtn = `<button class="btn-advance-status" data-id="${safeOrderId}" data-next="accepted">✅ Accept Order</button>`;
      } else if (order.status === 'accepted') {
        const isDirectDispatch = dataService.isDirectDispatchOnPrep ? dataService.isDirectDispatchOnPrep() : Boolean(dataService.getSettings()?.directDispatchOnPrep === true);
        if (isDirectDispatch) {
          nextActionBtn = `<button class="btn-advance-status" data-id="${safeOrderId}" data-next="ready_for_pickup" title="Advance directly to Ready to Dispatch & alarm all delivery riders">📦 Ready to Dispatch</button>`;
        } else {
          nextActionBtn = `<button class="btn-advance-status" data-id="${safeOrderId}" data-next="cooking">🔥 Start Preparing</button>`;
        }
      } else if (order.status === 'cooking') {
        if (isMixedOrderMainReady(order)) {
          nextActionBtn = `<span class="btn-advance-status" style="background:#EEF2FF; color:#4338CA; border:1px solid #C7D2FE; cursor:default;" title="Savera Main Kitchen items are packed. Waiting for Outside Corner handover before riders are alerted.">⏳ Savera Packed • Waiting for Corner</span>`;
        } else {
          nextActionBtn = `<button class="btn-advance-status" data-id="${safeOrderId}" data-next="ready_for_pickup">📦 Pack & Ready to Dispatch</button>`;
        }
      } else if (order.status === 'ready_for_pickup') {
        const bagCode = order.pickupCode || (order.id ? String(order.id).replace(/\D/g, '').slice(-4) : '0000');
        const safeBagCode = escapeHtml(String(bagCode));
        nextActionBtn = `<span class="btn-advance-status rider-only-pill" title="Food packed and ready on shelf. Rider enters 4-digit code to dispatch."><i class="fa-solid fa-box"></i> Ready on Shelf (Bag #${safeBagCode})</span>`;
      } else if (order.status === 'on_the_way') {
        nextActionBtn = `<span class="btn-advance-status rider-only-pill" title="Only the Delivery Partner can mark this order as delivered at customer doorstep"><i class="fa-solid fa-motorcycle"></i> Rider Delivering</span>`;
      } else {
        nextActionBtn = `<button class="btn-advance-status" style="background:#10B981;" disabled>✓ Delivered</button>`;
      }

      const canKitchenCancel = ['pending', 'accepted', 'cooking', 'ready_for_pickup', 'on_the_way'].includes(order.status);
      const hasCornerRejectCancelBtn = rejectedCornerSlots.length > 0 && ['pending', 'accepted', 'cooking'].includes(order.status);
      const cardCancelBtnHtml = (canKitchenCancel && !hasCornerRejectCancelBtn)
        ? `<button type="button" class="btn-card-cancel-order" data-id="${safeOrderId}" title="Cancel Order &amp; Refund (if paid)"><i class="fa-solid fa-xmark"></i> Cancel</button>`
        : '';
      const compactCancelBtnHtml = (canKitchenCancel && !hasCornerRejectCancelBtn)
        ? `<button type="button" class="btn-card-cancel-order btn-compact-cancel" data-id="${safeOrderId}" title="Cancel Order"><i class="fa-solid fa-xmark"></i> Cancel</button>`
        : '';

      // Items list
      let itemsHtml = '';
      if (Array.isArray(order.items) && order.items.length > 0) {
        itemsHtml = order.items.map(it => {
          const itemQty = parseInt(it.quantity, 10) || 1;
          const comboParts = resolveOrderItemComboItems(it);
          const comboBoxHtml = comboParts.length > 0 ? `
            <div class="order-item-combo-breakdown">
              <div class="combo-breakdown-head">
                <span><i class="fa-solid fa-layer-group"></i> Combo Items (${comboParts.length})</span>
                ${itemQty > 1 ? `<span class="combo-qty-multiplier">×${itemQty} COMBOS</span>` : ''}
              </div>
              <div class="combo-breakdown-chips">
                ${comboParts.map(part => `<span class="combo-breakdown-chip">${escapeHtml(part)}</span>`).join('')}
              </div>
            </div>
          ` : '';
          const itemCid = it.cornerId || it.corner_id;
          const itemCornerObj = itemCid && typeof dataService.getCornerById === 'function' ? dataService.getCornerById(itemCid) : null;
          const itemCType = it.cornerType || itemCornerObj?.cornerType || null;
          const itemCornerBadge = itemCType === 'personal'
            ? `<span class="inside-corner-item-tag">❄️ Inside: ${escapeHtml(it.cornerName || itemCornerObj?.name || itemCid)}</span>`
            : (itemCType === 'outside'
              ? `<span class="outside-corner-item-tag">🏪 ${escapeHtml(it.cornerName || itemCornerObj?.name || itemCid)}</span>`
              : '');
          const modsHtml = renderOrderItemModsHtml(it);
          return `
            <div class="order-item-block ${comboParts.length > 0 ? 'has-combo-breakdown' : ''}">
              <div class="order-item-row">
                <span class="item-qty-name">${itemQty}x ${escapeHtml(it.name)}${itemCornerBadge}</span>
                <span class="item-subtotal">₹${Math.round((parseFloat(it.price) || 0) * itemQty)}</span>
              </div>
              ${modsHtml}
              ${comboBoxHtml}
            </div>
          `;
        }).join('');
      } else {
        itemsHtml = `
          <div class="order-item-row">
            <span class="item-qty-name">${escapeHtml(order.itemsSummary || 'Standard Food Combo')}</span>
            <span class="item-subtotal">${escapeHtml(order.total || '₹330')}</span>
          </div>
        `;
      }

      const bagCode = order.pickupCode || (order.id ? String(order.id).replace(/\D/g, '').slice(-4) : '0000');
      const displayOrderId = formatDisplayOrderId(order.id, bagCode);
      const safeCustomerName = escapeHtml(order.customerName || 'Online Order');
      const rawAddrs = dataService.getAllAddressesRaw();
      const extractedPhone = extractPhoneFromOrder(order, rawAddrs) || order.customerPhone || '';
      const safePhone = extractedPhone ? escapeHtml(extractedPhone) : '';
      const safeAddress = escapeHtml(cleanDeliveryAddress(order.deliveryAddress || 'Priority Food Delivery'));
      const safeTotal = escapeHtml(order.total || '₹0');
      const safeStatusLabel = escapeHtml(statusLabel);
      const cleanPhoneDigits = (extractedPhone || '').replace(/\D/g, '');
      const hasRealPhone = cleanPhoneDigits.length >= 10;
      const dialerPhone = hasRealPhone ? cleanPhoneDigits.slice(-10) : '';
      const displayPhone = hasRealPhone ? `+91 ${dialerPhone.slice(0, 5)} ${dialerPhone.slice(5)}` : safePhone;
      const whatsappText = `Hello ${order.customerName || 'Customer'}, regarding your Savera Paradise order ${order.id}.`;
      const whatsappUrl = hasRealPhone ? `https://wa.me/91${dialerPhone}?text=${encodeURIComponent(whatsappText)}` : '#';

      const isTerminalOrder = order.status === 'delivered' || order.status === 'cancelled' || order.status === 'undelivered';
      const isCardExpanded = expandedOrderIds.has(String(order.id || ''));
      const codBlockTarget = resolveOrderCustomerBlockTarget(order, dialerPhone);
      const codBlockedBadgeHtml = codBlockTarget.existingBlock
        ? `<span class="cod-blocked-cust-pill" title="COD Blocked: ${escapeHtml(codBlockTarget.existingBlock.reason || 'Blocked')}"><i class="fa-solid fa-ban"></i> COD Blocked</span>`
        : '';
      const codBlockBtnHtml = renderCodBlockButtonHtml(codBlockTarget, safeOrderId, false);
      const codBlockCompactBtnHtml = renderCodBlockButtonHtml(codBlockTarget, safeOrderId, true);
      const returnKitchenBtnHtml = order.status === 'on_the_way'
        ? `<button type="button" class="btn-return-kitchen" data-id="${safeOrderId}" title="Rider called? Mark order as Returned to Kitchen with reason"><i class="fa-solid fa-rotate-left"></i> Return to Kitchen</button>`
        : '';
      const returnKitchenCompactBtnHtml = order.status === 'on_the_way'
        ? `<button type="button" class="btn-return-kitchen is-compact" data-id="${safeOrderId}" title="Rider called? Mark order as Returned to Kitchen with reason"><i class="fa-solid fa-rotate-left"></i> Return to Kitchen</button>`
        : '';
      const compactCodUtilityRowHtml = (codBlockCompactBtnHtml || returnKitchenCompactBtnHtml) ? `
        <div class="compact-cod-utility-row" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:6px;">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">${codBlockCompactBtnHtml}</div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">${returnKitchenCompactBtnHtml}</div>
        </div>
      ` : '';

      let riderTagHtml = '';
      if (order.assignedRiderName) {
        const isGoingToStore = !isTerminalOrder && typeof dataService.isOrderGoingToRestaurant === 'function' && dataService.isOrderGoingToRestaurant(order);
        let stageText = 'Assigned Rider';
        if (isTerminalOrder) {
          stageText = order.status === 'delivered'
            ? 'Delivered by Rider'
            : (order.status === 'cancelled' ? 'Order Cancelled' : 'Returned to Kitchen');
        } else if (isGoingToStore) {
          stageText = `Going to Restaurant to Pick Up Bag #${escapeHtml(bagCode)}`;
        } else if (order.status === 'on_the_way') {
          stageText = 'On the Way to Customer';
        }

        const assignedAt = Number(order.riderAssignedAt || order.rider_assigned_at || (order.addressDetails && order.addressDetails.riderAssignedAt) || 0);
        let waitText = '';
        if (!isTerminalOrder && assignedAt > 0) {
          const waitMins = Math.max(1, Math.floor((Date.now() - assignedAt) / 60000));
          waitText = ` <span class="rider-wait-badge" title="Rider claimed ${waitMins}m ago">⏳ ${waitMins}m wait</span>`;
        }
        const releaseBtn = order.status === 'ready_for_pickup' ? `
          <button type="button" class="btn-release-rider" data-id="${safeOrderId}" data-rider-name="${escapeHtml(order.assignedRiderName || 'Rider')}" title="Release rider from this order and return to broadcast pool">
            <i class="fa-solid fa-user-xmark"></i> Release Rider
          </button>
        ` : '';

        riderTagHtml = `
          <div class="order-rider-status-bar" style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px;">
            <span class="rider-assigned-chip ${isGoingToStore ? 'going-to-restaurant' : ''}" title="${stageText} — ${escapeHtml(order.assignedRiderName)}">
              <i class="fa-solid ${isGoingToStore ? 'fa-store' : 'fa-motorcycle'}"></i> <strong>${escapeHtml(order.assignedRiderName)}</strong> • ${stageText}${waitText}
            </span>
            ${releaseBtn}
          </div>
        `;
      } else if (order.status === 'ready_for_pickup') {
        riderTagHtml = `
          <div class="order-rider-status-bar">
            <span class="rider-unassigned-chip ready-shelf">
              <i class="fa-solid fa-box-open"></i> Kitchen Shelf • Awaiting Rider Pickup
            </span>
          </div>
        `;
      } else if (order.status === 'cooking') {
        riderTagHtml = `
          <div class="order-rider-status-bar">
            <span class="rider-unassigned-chip kitchen-cooking" style="background:#FEF3C7; color:#B45309; border:1px solid #FDE68A;">
              <i class="fa-solid fa-fire-burner"></i> Chef Preparing • Cooking in Kitchen
            </span>
          </div>
        `;
      } else if (order.status === 'accepted' || order.status === 'pending') {
        riderTagHtml = `
          <div class="order-rider-status-bar">
            <span class="rider-unassigned-chip order-accepted" style="background:#EFF6FF; color:#1D4ED8; border:1px solid #BFDBFE;">
              <i class="fa-solid fa-clock"></i> Order Accepted • Awaiting Kitchen Cooking
            </span>
          </div>
        `;
      } else if (order.status === 'cancelled') {
        riderTagHtml = `
          <div class="order-rider-status-bar">
            <span class="rider-unassigned-chip order-cancelled" style="background:#FEF2F2; color:#DC2626; border:1px solid #FECACA;">
              <i class="fa-solid fa-circle-xmark"></i> Order Cancelled
            </span>
          </div>
        `;
      } else if (order.status === 'undelivered') {
        riderTagHtml = `
          <div class="order-rider-status-bar">
            <span class="rider-unassigned-chip order-undelivered" style="background:#FFF7ED; color:#C2410C; border:1px solid #FFEDD5;">
              <i class="fa-solid fa-box-archive"></i> Returned to Kitchen
            </span>
          </div>
        `;
      }

      const isDoorstepWaiting = order.status === 'on_the_way' && order.riderWaitingAtDoorstep;
      const addrDetails = order.addressDetails || order.address_details || {};
      const isBagReturnRequired = order.status === 'ready_for_pickup' && Boolean(addrDetails.bagReturnRequired || addrDetails.releasedAfterPickupBy || addrDetails.lastReleasedFromStatus === 'on_the_way');
      const releasedByName = String(addrDetails.lastReleasedBy || '').trim();
      const bagReturnAlertHtml = isBagReturnRequired ? `
        <div class="badge-bag-return-required" style="background:#FFFBEB; border:1.5px solid #F59E0B; color:#92400E; padding:8px 12px; border-radius:8px; margin:8px 0; font-size:0.82rem; font-weight:700; display:flex; align-items:center; gap:6px;">
          <i class="fa-solid fa-triangle-exclamation" style="color:#D97706;"></i>
          <span>Bag Released On-The-Road${releasedByName ? ` (${escapeHtml(releasedByName)})` : ''} — Verify Parcel Returned</span>
        </div>
      ` : '';
      const doorstepWaitingBadgeHtml = isDoorstepWaiting ? `
        <div class="badge-doorstep-waiting" style="background:#FFFBEB; border:1.5px solid #FDE68A; color:#92400E; padding:8px 12px; border-radius:8px; margin:8px 0; font-size:0.82rem; font-weight:700; display:flex; align-items:center; justify-content:space-between; gap:8px;">
          <span><i class="fa-solid fa-hourglass-half fa-spin" style="color:#D97706; margin-right:4px;"></i> ⚠️ Rider Waiting at Doorstep (Customer Unreachable)</span>
          ${hasRealPhone ? `<a href="tel:${dialerPhone}" class="btn-kitchen-call-cust" onclick="event.stopPropagation();" style="background:#D97706; color:#FFF; padding:4px 10px; border-radius:6px; text-decoration:none; font-size:0.75rem; font-weight:800; display:inline-flex; align-items:center; gap:4px;"><i class="fa-solid fa-phone"></i> Call Customer</a>` : ''}
        </div>
      ` : '';

      const undeliveredReasonHtml = order.status === 'undelivered' ? `
        <div class="badge-undelivered-notice" style="background:#FFF7ED; border:1.5px solid #FDBA74; color:#C2410C; padding:8px 12px; border-radius:8px; margin:8px 0; font-size:0.8rem; font-weight:700;">
          <i class="fa-solid fa-box-archive"></i> Returned to Kitchen: ${escapeHtml(order.undeliveredReason || order.cancellationReason || 'Customer unreachable at doorstep')}
        </div>
      ` : '';

      // Special cooking / packaging note callout directly on card
      const customerNotes = (order.kitchenNotes || order.notes || order.customerNotes || (order.addressDetails && order.addressDetails.instructions) || '').trim();
      const chefNoteHtml = customerNotes ? `
        <div class="order-chef-note-box">
          <div class="chef-note-title">
            <i class="fa-solid fa-bell-concierge"></i> Special Cooking / Packing Note
          </div>
          <div class="chef-note-text">
            "${escapeHtml(customerNotes)}"
          </div>
        </div>
      ` : '';

      // Distance chip
      const distanceKm = order.addressDetails?.distanceKm || '';
      const distanceBadgeHtml = distanceKm ? `<span class="cust-distance-chip" title="Distance from restaurant"><i class="fa-solid fa-route"></i> ${escapeHtml(distanceKm)} km</span>` : '';

      // Payment Method distinction (COD vs Online vs Doorstep UPI)
      let paymentStatusBadge = '';
      let totalLabel = 'Total Paid';
      const rawPayMethodCard = String(order.paymentMethod || order.payment_method || '').toLowerCase();
      const isDoorstepUpiCard = Boolean(
        order.doorstepUpi === true ||
        order.doorstep_upi === true ||
        rawPayMethodCard === 'doorstep_upi' ||
        rawPayMethodCard.includes('doorstep')
      );
      const isExplicitCodCard = /cash|cod|pay on delivery/i.test(rawPayMethodCard) && !isDoorstepUpiCard;
      const isPaidOnline = Boolean(
        !isDoorstepUpiCard &&
        !isExplicitCodCard && (
          order.isPaidOnline === true ||
          order.is_paid_online === true ||
          order.paymentMethod === 'online' ||
          order.payment_method === 'online' ||
          rawPayMethodCard.includes('online') ||
          rawPayMethodCard.includes('cashfree') ||
          String(order.paymentStatus || order.payment_status || '').toLowerCase() === 'paid' ||
          order.cf_payment_id ||
          order.cfPaymentId
        )
      );
      const isPaidMidDelivery = Boolean(
        isPaidOnline &&
        (order.addressDetails?.paidMidDelivery || order.address_details?.paidMidDelivery || String(order.cfOrderId || order.cf_order_id || '').startsWith('midpay_'))
      );
      if (isPaidOnline) {
        paymentStatusBadge = `
          <span class="order-payment-pill is-online" title="Customer paid online via UPI/Card">
            <i class="fa-solid fa-circle-check"></i> ${isPaidMidDelivery ? 'Paid Online (Mid-Delivery)' : 'Paid Online'}
          </span>
        `;
        totalLabel = 'Total Paid';
      } else if (isDoorstepUpiCard) {
        paymentStatusBadge = `
          <span class="order-payment-pill is-doorstep-upi" title="Payment to be collected via Doorstep Dynamic UPI QR">
            <i class="fa-solid fa-qrcode"></i> Doorstep UPI QR
          </span>
        `;
        totalLabel = order.status === 'delivered' ? 'Total Paid' : 'To Collect';
      } else {
        paymentStatusBadge = `
          <span class="order-payment-pill is-cod" title="Cash to be collected upon doorstep delivery">
            <i class="fa-solid fa-hand-holding-dollar"></i> Collect Cash (COD)
          </span>
        `;
        totalLabel = order.status === 'delivered' ? 'Total Paid' : 'To Collect';
      }

      // Kitchen Urgency Timer & Order Date/Time Display
      let timeClass = 'order-time-tag';
      let timeDisplay = `${dateTimeMeta.dateTimeCompact} · ${timeAgo}`;
      if (isUnstarted) {
        if (actualAgeMins >= 5) {
          timeClass = 'order-time-tag time-urgent';
          timeDisplay = `⚠️ Waiting ${actualAgeMins}m! · ${dateTimeMeta.dateTimeCompact}`;
        } else if (actualAgeMins >= 3) {
          timeClass = 'order-time-tag time-warning';
          timeDisplay = `🕒 ${dateTimeMeta.dateTimeCompact} · ${timeAgo} (Prepare soon)`;
        }
      }

      const compactPayLabel = isPaidOnline
        ? (isPaidMidDelivery ? 'Paid Mid-Delivery' : 'Paid Online')
        : (isDoorstepUpiCard ? 'Doorstep UPI' : 'Cash (COD)');
      const compactPayClass = isPaidOnline
        ? 'is-online'
        : (isDoorstepUpiCard ? 'is-doorstep-upi' : 'is-cod');

      const displayEndsWithBag = bagCode && String(displayOrderId || '').endsWith(String(bagCode));
      const compactBagBadgeHtml = (isTerminalOrder || displayEndsWithBag)
        ? ''
        : `<span class="order-pickup-code-badge compact-bag-badge" title="Write this 4-digit token on the food delivery bag/box"><i class="fa-solid fa-tag"></i> <strong>#${escapeHtml(String(bagCode))}</strong></span>`;

      const isGoingToStoreCompact = !isTerminalOrder && typeof dataService.isOrderGoingToRestaurant === 'function' && dataService.isOrderGoingToRestaurant(order);
      const compactAssignedAt = Number(order.riderAssignedAt || order.rider_assigned_at || (order.addressDetails && order.addressDetails.riderAssignedAt) || 0);
      const compactWaitMins = (!isTerminalOrder && compactAssignedAt > 0) ? Math.max(1, Math.floor((Date.now() - compactAssignedAt) / 60000)) : 0;

      const compactTerminalRiderPillHtml = (isTerminalOrder && order.assignedRiderName) ? `
        <span class="compact-meta-pill compact-rider-pill">
          <i class="fa-solid fa-motorcycle"></i>
          <span>${escapeHtml(order.assignedRiderName)}</span>
        </span>
      ` : '';

      const compactActiveRiderRowHtml = (!isTerminalOrder && order.assignedRiderName) ? `
        <div class="compact-rider-row ${isGoingToStoreCompact ? 'is-going-store' : ''}">
          <div class="compact-rider-info">
            <i class="fa-solid ${isGoingToStoreCompact ? 'fa-store' : 'fa-motorcycle'}"></i>
            <strong>${escapeHtml(order.assignedRiderName)}</strong>
            ${isGoingToStoreCompact ? '<span class="compact-rider-stage">• Going to Pickup</span>' : (order.status === 'on_the_way' ? '<span class="compact-rider-stage">• On the Way</span>' : '')}
            ${compactWaitMins > 0 ? `<span class="rider-wait-badge">⏳ ${compactWaitMins}m wait</span>` : ''}
          </div>
          ${order.status === 'ready_for_pickup' ? `
            <button type="button" class="btn-release-rider btn-compact-release" data-id="${safeOrderId}" data-rider-name="${escapeHtml(order.assignedRiderName || 'Rider')}" title="Release rider from this order and return to broadcast pool">
              <i class="fa-solid fa-user-xmark"></i> Release Rider
            </button>
          ` : ''}
        </div>
      ` : '';

      const compactChefNoteHtml = customerNotes ? `
        <div class="compact-chef-note">
          <i class="fa-solid fa-bell-concierge"></i> <span>"${escapeHtml(customerNotes)}"</span>
        </div>
      ` : '';

      const normSpeakId = String(order.id || '').trim().replace(/^#/, '');
      const isSpeakingThisOrder = Boolean(speakingOrderId && speakingOrderId === normSpeakId);
      const speakOrderBtnHtml = `<button type="button" class="btn-speak-order ${isSpeakingThisOrder ? 'is-speaking' : ''}" data-id="${safeOrderId}" title="${isSpeakingThisOrder ? 'Stop reading items' : 'Speak item names aloud'}" aria-label="Speak items for ${escapeHtml(displayOrderId)}" aria-pressed="${isSpeakingThisOrder ? 'true' : 'false'}"><i class="fa-solid ${isSpeakingThisOrder ? 'fa-volume-xmark' : 'fa-volume-high'}"></i></button>`;

      if (!isCardExpanded) {
        return `
          <div class="order-card-admin ${cardOverdueClass} ${isTerminalOrder ? 'is-terminal-order' : 'is-active-order'} is-collapsed ${statusClass}" data-id="${safeOrderId}">
            <div class="order-terminal-compact-row">
              <div class="order-terminal-compact-left">
                <div class="order-terminal-top-meta">
                  <span class="order-id-label">${escapeHtml(displayOrderId)}</span>
                  ${compactBagBadgeHtml}
                  <span class="order-status-badge ${statusClass}">
                    <span class="status-pulse-dot"></span>
                    ${safeStatusLabel}
                  </span>
                  <span class="${timeClass}" title="Placed ${escapeHtml(dateTimeMeta.fullLabel)}"><i class="fa-regular fa-clock"></i> ${timeDisplay}</span>
                </div>
                ${overdueBadgeHtml}
              </div>
              <div class="order-terminal-compact-actions">
                <div class="compact-actions-top">
                  ${speakOrderBtnHtml}
                  <button type="button" class="btn-toggle-order-expand" data-id="${safeOrderId}" aria-expanded="false" aria-label="Expand order ${escapeHtml(displayOrderId)}" title="Expand full order details">
                    <i class="fa-solid fa-chevron-down"></i>
                  </button>
                </div>
                ${hasRealPhone ? `
                  <a href="tel:${dialerPhone}" class="btn-admin-call btn-terminal-call" title="Call Customer (${displayPhone})" onclick="event.stopPropagation();">
                    <i class="fa-solid fa-phone"></i> Call
                  </a>
                ` : ''}
              </div>
            </div>

            <div class="order-terminal-summary-line">
              <div class="compact-summary-left">
                <span class="terminal-customer-name">${safeCustomerName}</span>
                <span class="compact-meta-pill ${compactPayClass}">${compactPayLabel}</span>
                ${codBlockedBadgeHtml}
                ${compactTerminalRiderPillHtml}
              </div>
              <span class="terminal-total-amount">${safeTotal}</span>
            </div>

            ${compactActiveRiderRowHtml}
            ${bagReturnAlertHtml}
            ${doorstepWaitingBadgeHtml}
            ${undeliveredReasonHtml}
            ${compactCodUtilityRowHtml}

            <div class="order-items-scroll-box compact-items-scroll-box">
              ${itemsHtml}
            </div>

            ${compactChefNoteHtml}

            ${!isTerminalOrder ? `
              <div class="compact-order-actions">
                <button type="button" class="btn-quick-kot btn-compact-kot" data-id="${safeOrderId}" title="Print Kitchen Order Ticket (KOT)">
                  <i class="fa-solid fa-print"></i> KOT
                </button>
                ${compactCancelBtnHtml}
                <div class="compact-primary-action-wrap">
                  ${nextActionBtn}
                </div>
              </div>
            ` : ''}
          </div>
        `;
      }

      const terminalCardClass = isTerminalOrder ? 'is-terminal-order is-expanded' : 'is-active-order is-expanded';
      const bagBadgeHtml = isTerminalOrder
        ? `<div class="order-pickup-code-badge is-terminal-bag" title="Order Bag Tag #${escapeHtml(String(bagCode))}"><i class="fa-solid fa-tag"></i> <span>Bag</span> <strong>#${escapeHtml(String(bagCode))}</strong></div>`
        : `<div class="order-pickup-code-badge" title="Write this 4-digit token on the food delivery bag/box"><i class="fa-solid fa-tag"></i> <span>Write on Bag:</span> <strong>#${escapeHtml(String(bagCode))}</strong></div>`;
      const collapseToggleHtml = `<button type="button" class="btn-toggle-order-expand is-expanded" data-id="${safeOrderId}" aria-expanded="true" aria-label="Collapse order ${escapeHtml(displayOrderId)}" title="Collapse card"><i class="fa-solid fa-chevron-up"></i></button>`;

      return `
        <div class="order-card-admin ${cardOverdueClass} ${terminalCardClass}" data-id="${safeOrderId}">
          <div class="order-card-header">
            <div class="order-card-header-left">
              <div class="order-id-label">${escapeHtml(displayOrderId)}</div>
              ${bagBadgeHtml}
              <div class="${timeClass}" title="Placed ${escapeHtml(dateTimeMeta.fullLabel)}"><i class="fa-regular fa-clock"></i> ${timeDisplay}</div>
              ${overdueBadgeHtml}
            </div>
            <div class="order-card-header-right">
              <span class="order-status-badge ${statusClass}">
                <span class="status-pulse-dot"></span>
                ${safeStatusLabel}
              </span>
              <div class="expanded-header-tools">
                ${speakOrderBtnHtml}
                ${collapseToggleHtml}
              </div>
            </div>
          </div>

          ${riderTagHtml}
          ${bagReturnAlertHtml}
          ${doorstepWaitingBadgeHtml}
          ${undeliveredReasonHtml}

          <div class="order-customer-box">
            <div class="order-customer-header">
              <span class="customer-name"><i class="fa-regular fa-user"></i> ${safeCustomerName} ${codBlockedBadgeHtml}</span>
              ${hasRealPhone ? `
                <div class="admin-customer-contact-actions">
                  <a href="tel:${dialerPhone}" class="btn-admin-call" title="Call Customer (${displayPhone})" onclick="event.stopPropagation();">
                    <i class="fa-solid fa-phone"></i> Call
                  </a>
                  <a href="${whatsappUrl}" target="_blank" rel="noopener noreferrer" class="btn-admin-wa" title="WhatsApp Customer (${displayPhone})" onclick="event.stopPropagation();">
                    <i class="fa-brands fa-whatsapp"></i> Chat
                  </a>
                  ${codBlockBtnHtml}
                </div>
              ` : `<div class="admin-customer-contact-actions">${codBlockBtnHtml}<span class="no-phone-tag">No phone</span></div>`}
            </div>
            ${hasRealPhone ? `<div class="customer-phone-line"><i class="fa-solid fa-phone"></i> ${escapeHtml(displayPhone)}</div>` : ''}
            <span>📍 ${safeAddress}${distanceBadgeHtml}</span>
          </div>

          <div class="order-items-scroll-box">
            ${itemsHtml}
          </div>

          ${pubgLobbyHtml}

          ${chefNoteHtml}

          ${(order.status === 'cancelled' && order.cancellationReason) ? `
            <div style="background:#FEF2F2; color:#B91C1C; padding:6px 10px; border-radius:8px; font-size:0.78rem; font-weight:600; margin-bottom:8px; border:1px solid #FECACA;">
              <i class="fa-solid fa-ban"></i> Reason: ${escapeHtml(order.cancellationReason)}
            </div>
          ` : ''}

          <div class="order-total-row">
            <div class="order-payment-col">
              ${paymentStatusBadge}
            </div>
            <div class="order-amount-col">
              <span class="order-total-title">${totalLabel}</span>
              <span class="order-total-val">${safeTotal}</span>
            </div>
          </div>

          <div class="order-card-actions-bar">
            <div class="order-actions-secondary-row${cardCancelBtnHtml ? ' has-cancel-action' : ''}">
              <button type="button" class="btn-manage-order" data-id="${safeOrderId}">
                <i class="fa-solid fa-receipt"></i> View Order
              </button>
              <button type="button" class="btn-quick-kot" data-id="${safeOrderId}" title="Quick Print Kitchen Order Ticket (KOT)">
                <i class="fa-solid fa-print"></i> Print KOT
              </button>
              ${cardCancelBtnHtml}
            </div>
            <div class="order-actions-primary-row">
              ${returnKitchenBtnHtml}
              ${nextActionBtn}
            </div>
          </div>
        </div>
      `;
    }).join('');

    // Attach Order Event Listeners
    // 0. Collapsible order card expand/collapse & tap-to-speak items buttons
    ordersContainer.querySelectorAll('.btn-speak-order').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        const order = (dataService.getOrderById ? dataService.getOrderById(id) : null) || dataService.getOrders().find(o => o.id === id);
        if (order) toggleSpeakOrder(order);
      });
    });

    ordersContainer.querySelectorAll('.btn-toggle-order-expand').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        if (!id) return;
        if (expandedOrderIds.has(id)) {
          expandedOrderIds.delete(id);
        } else {
          expandedOrderIds.add(id);
        }
        renderOrders();
      });
    });

    // 1. Collapsed cards expand in-place; expanded cards open Bottom Sheet Receipt Modal
    ordersContainer.querySelectorAll('.order-card-admin').forEach(card => {
      card.addEventListener('click', () => {
        const id = card.getAttribute('data-id');
        if (!id) return;
        if (card.classList.contains('is-collapsed')) {
          expandedOrderIds.add(id);
          renderOrders();
          return;
        }
        openOrderManageModal(id);
      });
    });

    ordersContainer.querySelectorAll('.btn-manage-order').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        openOrderManageModal(id);
      });
    });

    // 1B. Quick KOT Thermal Print
    ordersContainer.querySelectorAll('.btn-quick-kot').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        const order = (dataService.getOrderById ? dataService.getOrderById(id) : null) || dataService.getOrders().find(o => o.id === id);
        if (order) {
          printOrderKOT(order);
        } else {
          showToast('Order details not found.', 'warning');
        }
      });
    });

    // 1C. Release Rider from Order Button
    ordersContainer.querySelectorAll('.btn-release-rider').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        const riderName = btn.getAttribute('data-rider-name') || 'assigned rider';
        if (!id) return;
        if (!confirm(`Release ${riderName} from order ${id}? This will return the order to the rider broadcast pool so another delivery partner can accept it.`)) {
          return;
        }
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Releasing...';
        try {
          const res = await dataService.releaseRiderFromOrder(id, 'Kitchen released rider');
          if (res && res.success) {
            showToast(`✅ Rider released from order ${id}. Order returned to broadcast pool.`, 'success');
          } else {
            showToast(res?.error || 'Failed to release rider', 'warning');
          }
        } catch (err) {
          showToast(`⚠️ Error releasing rider: ${err?.message || err}`, 'error');
        }
        renderOrders();
      });
    });

    // 1D. COD Block / Unblock Toggle Button (Live, Delivered, Undelivered & Cancelled Cards)
    ordersContainer.querySelectorAll('.btn-admin-cod-block').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleAdminCodBlockToggleButton(btn);
      });
    });

    // 1E. Return to Kitchen Button (Dispatched 'on_the_way' Orders when Rider Calls)
    ordersContainer.querySelectorAll('.btn-return-kitchen').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        if (id) openReturnKitchenModal(id);
      });
    });

    // 2. Quick Advance Next Status Button
    ordersContainer.querySelectorAll('.btn-cancel-rejected-corner').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const cancelId = btn.getAttribute('data-cancel-id');
        if (cancelId) openCancelOrderModal(cancelId);
      });
    });

    ordersContainer.querySelectorAll('.btn-card-cancel-order').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        if (id) openCancelOrderModal(id);
      });
    });

    ordersContainer.querySelectorAll('.btn-advance-status').forEach(btn => {
      if (btn.classList.contains('btn-cancel-rejected-corner')) return;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        const next = btn.getAttribute('data-next');
        if (id && next) {
          if (next === 'on_the_way' || next === 'delivered') {
            showToast('🛵 Rider Privilege: Only the assigned Delivery Partner can pick up and deliver orders!', 'warning');
            return;
          }
          const updated = dataService.updateOrderStatus(id, next);
          if (updated) {
            if (next !== 'pending' && isKitchenAlarmRinging) {
              stopKitchenAlarm(true, { orderId: id });
            }
            const dispId = formatDisplayOrderId(id, updated.pickupCode);
            showToast(`Order ${dispId} advanced to "${next.replace(/_/g, ' ')}"!`, 'success');
            checkOverduePendingOrders();
            renderOrders();
            if (updated.serverPromise) {
              updated.serverPromise.then(
                resOrder => reconcileServerAdvanceUI(id, next, resOrder),
                () => {}
              );
              updated.serverPromise.catch(err => {
                showToast(`⚠️ Could not advance order ${dispId}: ${err?.message || 'Server rejected transition'}`, 'error');
                renderOrders();
                checkOverduePendingOrders();
              });
            }
          }
        }
      });
    });

    checkOverduePendingOrders();
    renderAdminPagination(totalOrders, totalPages, adminOrdersPage, startIndex, endIndex);
  }

  function renderAdminPagination(totalOrders, totalPages, currentPage, startIndex, endIndex) {
    let paginationEl = document.getElementById('admin-orders-pagination');
    if (!paginationEl) {
      if (!ordersContainer || !ordersContainer.parentNode) return;
      paginationEl = document.createElement('div');
      paginationEl.id = 'admin-orders-pagination';
      ordersContainer.parentNode.insertBefore(paginationEl, ordersContainer.nextSibling);
    }

    if (totalPages <= 1) {
      paginationEl.innerHTML = '';
      paginationEl.style.display = 'none';
      return;
    }

    paginationEl.style.display = 'block';
    paginationEl.innerHTML = `
      <div class="admin-pagination-bar">
        <div>
          Showing <strong>${startIndex + 1}–${endIndex}</strong> of <strong>${totalOrders}</strong> orders
        </div>
        <div class="admin-pagination-actions">
          <button type="button" id="btn-admin-prev-page" class="btn-admin-pagination" ${currentPage <= 1 ? 'disabled style="opacity:0.4; cursor:not-allowed;"' : 'style="cursor:pointer;"'}>
            <i class="fa-solid fa-chevron-left"></i> Prev
          </button>
          <span class="admin-pagination-page-label">Page ${currentPage} of ${totalPages}</span>
          <button type="button" id="btn-admin-next-page" class="btn-admin-pagination" ${currentPage >= totalPages ? 'disabled style="opacity:0.4; cursor:not-allowed;"' : 'style="cursor:pointer;"'}>
            Next <i class="fa-solid fa-chevron-right"></i>
          </button>
        </div>
      </div>
    `;

    const btnPrev = document.getElementById('btn-admin-prev-page');
    const btnNext = document.getElementById('btn-admin-next-page');
    if (btnPrev && currentPage > 1) {
      btnPrev.addEventListener('click', () => {
        adminOrdersPage--;
        renderOrders();
        ordersContainer.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
    if (btnNext && currentPage < totalPages) {
      btnNext.addEventListener('click', () => {
        adminOrdersPage++;
        renderOrders();
        ordersContainer.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  }

  // ========================================================
  // 4B. ORDER EDIT & MANAGE MODAL (POP UP FROM BELOW)
  // ========================================================
  // ========================================================
  // 4B. ORDER DETAILS & RECEIPT MODAL (READ-ONLY)
  // ========================================================
  function openOrderManageModal(orderId) {
    const orders = dataService.getOrders();
    const norm = (id) => String(id || '').trim().replace(/^#/, '');
    const cleanTarget = norm(orderId);
    const order = orders.find(o => o && norm(o.id) === cleanTarget);
    if (!order) return;

    if (orderEditId) orderEditId.value = order.id;
    const bagCode = order.pickupCode || (order.id ? String(order.id).replace(/\D/g, '').slice(-4) : '0000');
    const displayOrderId = formatDisplayOrderId(order.id, bagCode);
    if (orderModalTitle) orderModalTitle.textContent = `Order Receipt ${displayOrderId} • Bag #${bagCode}`;

    if (orderModalTimeSub) {
      const riderStr = order.assignedRiderName ? ` • 🏍️ Rider: ${order.assignedRiderName}` : ' • 📦 Waiting for Rider Pickup';
      const orderCreatedTs = getAdminOrderCreatedMs(order) || order.createdAt || order.created_at;
      const placedDateStr = formatAdminOrderDateTime(orderCreatedTs).fullLabel;
      orderModalTimeSub.textContent = `Placed ${placedDateStr} (${formatTimeAgo(orderCreatedTs)})${riderStr}`;
    }

    const rawAddrs = dataService.getAllAddressesRaw();
    const phone = extractPhoneFromOrder(order, rawAddrs) || order.customerPhone || '';
    if (orderDetailCustomer) orderDetailCustomer.textContent = `${order.customerName || 'Online Guest'}${phone ? ` (📞 ${phone})` : ''}`;

    const modalPhoneActions = document.getElementById('order-detail-phone-actions');
    const btnModalCall = document.getElementById('btn-modal-call-customer');
    const btnModalWa = document.getElementById('btn-modal-wa-customer');
    const modalDigits = (phone || '').replace(/\D/g, '');
    if (modalDigits.length >= 10 && modalPhoneActions && btnModalCall && btnModalWa) {
      const dialer = modalDigits.slice(-10);
      btnModalCall.href = `tel:${dialer}`;
      btnModalCall.title = `Call Customer (${dialer})`;
      const waMsg = `Hello ${order.customerName || 'Customer'}, regarding your Savera Paradise order ${order.id}.`;
      btnModalWa.href = `https://wa.me/91${dialer}?text=${encodeURIComponent(waMsg)}`;
      modalPhoneActions.style.display = 'inline-flex';
    } else if (modalPhoneActions) {
      modalPhoneActions.style.display = 'none';
    }
    updateModalCodActionsUI(order, phone);
    if (orderDetailEta) orderDetailEta.textContent = order.eta || (order.status === 'delivered' ? 'Delivered' : '30 - 40 Minutes');
    if (orderDetailAddress) orderDetailAddress.textContent = cleanDeliveryAddress(order.deliveryAddress || 'Express Street Food Delivery');

    if (orderDetailNotesCard) {
      const notes = (order.kitchenNotes || order.notes || order.customerNotes || (order.addressDetails && order.addressDetails.instructions) || '').trim();
      if (notes) {
        orderDetailNotesCard.style.display = 'block';
        if (orderDetailNotes) orderDetailNotes.textContent = notes;
      } else {
        orderDetailNotesCard.style.display = 'none';
      }
    }

    renderOrderModalReadonlyItems(order);

    const rawModalPayMethod = String(order.paymentMethod || order.payment_method || '').toLowerCase();
    const isModalDoorstepUpi = Boolean(
      order.doorstepUpi === true ||
      order.doorstep_upi === true ||
      order.paymentMethod === 'doorstep_upi' ||
      rawModalPayMethod === 'doorstep_upi' ||
      rawModalPayMethod.includes('doorstep')
    );
    const isModalExplicitCod = /cash|cod|pay on delivery/i.test(rawModalPayMethod) && !isModalDoorstepUpi;
    const isModalOnline = Boolean(
      !isModalDoorstepUpi &&
      !isModalExplicitCod && (
        order.isPaidOnline === true ||
        order.is_paid_online === true ||
        order.paymentMethod === 'online' ||
        rawModalPayMethod === 'online' ||
        rawModalPayMethod.includes('online') ||
        rawModalPayMethod.includes('cashfree') ||
        order.cf_payment_id ||
        order.cfPaymentId
      )
    );
    const isPaid = Boolean(order.isPaidOnline || order.is_paid_online || isModalOnline || String(order.paymentStatus || order.payment_status || '').toLowerCase() === 'paid' || order.status === 'delivered');

    if (orderDetailTotal) {
      orderDetailTotal.textContent = order.total || '₹0';
    }

    const totalLabelEl = document.getElementById('order-detail-total-label') || (modalOrderBackdrop && modalOrderBackdrop.querySelector('.readonly-total-label'));
    if (totalLabelEl) {
      totalLabelEl.textContent = isPaid ? 'Total Amount Paid' : 'Amount to Collect';
    }

    const isModalMidDelivery = Boolean(
      (order.isPaidOnline === true || order.is_paid_online === true || isModalOnline) &&
      (order.addressDetails?.paidMidDelivery || order.address_details?.paidMidDelivery || String(order.cfOrderId || order.cf_order_id || '').startsWith('midpay_'))
    );
    const orderDetailPaymentTag = document.getElementById('order-detail-payment-tag');
    if (orderDetailPaymentTag) {
      if (order.isPaidOnline === true || order.paymentMethod === 'online' || isModalOnline) {
        orderDetailPaymentTag.className = 'readonly-payment-tag payment-online';
        orderDetailPaymentTag.innerHTML = '<i class="fa-solid fa-circle-check"></i> Paid Online';
        if (isModalMidDelivery) {
          orderDetailPaymentTag.innerHTML = '<i class="fa-solid fa-circle-check"></i> Paid Online (Mid-Delivery)';
        }
      } else if (order.doorstepUpi === true || order.paymentMethod === 'doorstep_upi' || isModalDoorstepUpi) {
        orderDetailPaymentTag.className = 'readonly-payment-tag payment-upi';
        if (isPaid) {
          orderDetailPaymentTag.innerHTML = '<i class="fa-solid fa-qrcode"></i> Paid via Doorstep UPI';
        } else {
          orderDetailPaymentTag.innerHTML = '<i class="fa-solid fa-qrcode"></i> Collect via UPI QR (Unpaid)';
        }
      } else {
        orderDetailPaymentTag.className = 'readonly-payment-tag payment-cod';
        orderDetailPaymentTag.innerHTML = '<i class="fa-solid fa-money-bill-wave"></i> Cash on Delivery (COD)';
      }
    }

    updateModalStatusUI(order);

    if (modalOrderBackdrop) {
      modalOrderBackdrop.classList.add('open');
      backNav.pushStep('modal-order', () => modalOrderBackdrop.classList.remove('open'));
    }
  }

  function closeOrderManageModal() {
    if (modalOrderBackdrop) modalOrderBackdrop.classList.remove('open');
    backNav.removeStep('modal-order');
  }

  function renderOrderModalReadonlyItems(order) {
    if (!orderItemsReadonlyList) return;

    let items = [];
    if (Array.isArray(order.items) && order.items.length > 0) {
      items = order.items.map(it => ({
        id: it.id,
        name: it.name || 'Dish Item',
        quantity: Math.max(1, Number(it.quantity) || 1),
        price: parseFloat(it.price) || 0,
        spice: typeof it.spice === 'string' ? it.spice.trim() : '',
        sauce: typeof it.sauce === 'string' ? it.sauce.trim() : '',
        comboItems: resolveOrderItemComboItems(it)
      }));
    } else if (order.itemsSummary) {
      const parsedPrice = parseFloat(String(order.total || '0').replace(/[^0-9.]/g, '')) || 0;
      items = [{
        name: order.itemsSummary,
        quantity: 1,
        price: parsedPrice,
        comboItems: []
      }];
    }

    const totalQty = items.reduce((acc, it) => acc + it.quantity, 0);
    if (orderEditItemsCount) {
      orderEditItemsCount.textContent = `${totalQty} item${totalQty === 1 ? '' : 's'}`;
    }

    if (items.length === 0) {
      orderItemsReadonlyList.innerHTML = `
        <div style="padding: 14px 8px; color: var(--admin-text-muted); font-size: 0.88rem; text-align: center;">
          No items listed in this order receipt.
        </div>
      `;
      return;
    }

    orderItemsReadonlyList.innerHTML = items.map(it => {
      const lineSubtotal = Math.round(it.price * it.quantity);
      const unitPriceStr = it.price > 0 && it.quantity > 1 ? `₹${Math.round(it.price)} ea` : '';
      const safeName = escapeHtml(it.name);
      const comboParts = Array.isArray(it.comboItems) ? it.comboItems : [];
      const comboReadonlyHtml = comboParts.length > 0 ? `
        <div class="order-item-readonly-combo-box">
          <div class="combo-readonly-label">🍱 Included in combo (${comboParts.length} items)${it.quantity > 1 ? ` · Pack ×${it.quantity} sets` : ''}:</div>
          <div class="combo-readonly-chips">
            ${comboParts.map(part => `<span class="combo-readonly-chip">${escapeHtml(part)}</span>`).join('')}
          </div>
        </div>
      ` : '';
      const modsReadonlyHtml = renderOrderItemModsHtml(it, 'order-item-mod-chip is-readonly', 'order-item-mods-row is-readonly');
      return `
        <div class="order-item-readonly-wrapper">
          <div class="order-item-readonly-row">
            <div class="item-readonly-left">
              <span class="item-readonly-qty-badge">${parseInt(it.quantity) || 1}x</span>
              <span class="item-readonly-name" title="${safeName}">${safeName}</span>
            </div>
            <div class="item-readonly-pricing">
              ${unitPriceStr ? `<span class="item-readonly-unit-price">${unitPriceStr}</span>` : ''}
              <span class="item-readonly-subtotal">₹${lineSubtotal}</span>
            </div>
          </div>
          ${modsReadonlyHtml}
          ${comboReadonlyHtml}
        </div>
      `;
    }).join('');
  }

  function updateModalStatusUI(order) {
    const status = order.status || 'accepted';
    const cfStatusLower = String(order.cf_payment_status || order.cfPaymentStatus || '').toLowerCase();
    const rawModalStatusPayMethod = String(order.paymentMethod || order.payment_method || '').toLowerCase();
    const isModalStatusDoorstepOrCod = Boolean(
      order.doorstepUpi === true ||
      order.doorstep_upi === true ||
      rawModalStatusPayMethod.includes('doorstep') ||
      /cash|cod|pay on delivery/i.test(rawModalStatusPayMethod)
    );
    const isOnline = Boolean(
      !isModalStatusDoorstepOrCod && (
        order.isPaidOnline === true ||
        order.is_paid_online === true ||
        order.cf_payment_id ||
        order.cfPaymentId ||
        cfStatusLower === 'success' ||
        String(order.paymentStatus || order.payment_status || '').toLowerCase() === 'paid' ||
        rawModalStatusPayMethod.includes('online') ||
        rawModalStatusPayMethod.includes('cashfree') ||
        cfStatusLower === 'refund_initiated' ||
        cfStatusLower === 'refunded'
      )
    );
    const isRefundCompleted = isOnline && (
      cfStatusLower === 'refunded' ||
      Boolean(order.address_details?.refund_completed_at) ||
      (order.address_details?.refund_status === 'SUCCESS' && Boolean(order.address_details?.refund_arn))
    );
    let statusLabel = '';
    if (status === 'cancelled') {
      statusLabel = isRefundCompleted ? 'Cancelled • Refund Completed' : (isOnline ? 'Cancelled • Refund Initiated' : 'Cancelled');
    }
    else if (status === 'undelivered') statusLabel = 'Undelivered (Returned)';
    else if (getOrderRejectedCornerSlots(order).length > 0 && ['pending', 'accepted', 'cooking'].includes(status)) statusLabel = 'Rejected by Corner — Cancel or Review';
    else if (status === 'cooking') statusLabel = isMixedOrderMainReady(order) ? (String(order.statusLabel || '').includes('Waiting for') ? order.statusLabel : 'Savera Ready • Waiting for Corner') : 'Preparing';
    else if (status === 'ready_for_pickup') statusLabel = 'Ready to Dispatch';
    else if (status === 'on_the_way') statusLabel = 'Dispatched';
    else if (status === 'delivered') statusLabel = 'Delivered';
    else if (status === 'accepted' || status === 'pending') statusLabel = 'Accepted';
    else statusLabel = order.statusLabel || status;

    if (orderModalStatusBadge) {
      orderModalStatusBadge.className = `order-modal-status-badge status-${status}`;
      orderModalStatusBadge.innerHTML = `<span class="status-pulse-dot"></span> ${escapeHtml(statusLabel)}`;
    }

    // Pipeline ranks for status progression (Irreversible forward-only)
    // 0: Accepted -> 1: Preparing -> 2: Ready to Dispatch -> 3: Dispatched -> 4: Delivered
    const STATUS_RANKS = {
      'pending': -1,
      'accepted': 0,
      'cooking': 1,
      'ready_for_pickup': 2,
      'on_the_way': 3,
      'delivered': 4,
      'undelivered': 4
    };
    const currentRank = STATUS_RANKS[status] !== undefined ? STATUS_RANKS[status] : 0;

    // Update active and locked status pills
    orderStatusStepPills.forEach(pill => {
      const pillStatus = pill.getAttribute('data-status');
      const pillRank = STATUS_RANKS[pillStatus] !== undefined ? STATUS_RANKS[pillStatus] : 0;
      
      const isActive = pillStatus === status;
      pill.classList.toggle('active', isActive);

      // Lock passed steps so admins clearly see completed stages cannot be reversed
      if (pillRank < currentRank) {
        pill.classList.add('status-passed-locked');
        pill.setAttribute('disabled', 'true');
        pill.setAttribute('title', `Step "${pillStatus.replace(/_/g, ' ')}" already passed • Cannot be reversed`);
      } else if (pillRank === currentRank) {
        pill.classList.remove('status-passed-locked');
        pill.removeAttribute('disabled');
        pill.setAttribute('title', `Current order status: ${statusLabel}`);
      } else {
        pill.classList.remove('status-passed-locked');
        pill.removeAttribute('disabled');
        pill.setAttribute('title', `Advance order to ${pillStatus.replace(/_/g, ' ')}`);
      }
    });

    if (orderDetailEta && order.eta) {
      orderDetailEta.textContent = order.eta;
    }

    const modalPayTag = document.getElementById('order-detail-payment-tag');
    if (modalPayTag) {
      const isLiveMidPay = Boolean(isOnline && (order.addressDetails?.paidMidDelivery || order.address_details?.paidMidDelivery || String(order.cfOrderId || order.cf_order_id || '').startsWith('midpay_')));
      if (isOnline) {
        modalPayTag.className = 'readonly-payment-tag payment-online';
        modalPayTag.innerHTML = `<i class="fa-solid fa-circle-check"></i> ${isLiveMidPay ? 'Paid Online (Mid-Delivery)' : 'Paid Online'}`;
      }
      const totalLbl = document.getElementById('order-detail-total-label') || (modalOrderBackdrop && modalOrderBackdrop.querySelector('.readonly-total-label'));
      if (totalLbl && (isOnline || status === 'delivered')) {
        totalLbl.textContent = 'Total Amount Paid';
      }
    }

    // Configure the Advance Status action button
    if (btnModalAdvanceStatus && btnModalAdvanceText) {
      if (status === 'cancelled' || status === 'undelivered') {
        btnModalAdvanceStatus.disabled = true;
        btnModalAdvanceStatus.removeAttribute('data-next');
        btnModalAdvanceStatus.style.background = '#FEE2E2';
        btnModalAdvanceStatus.style.color = '#DC2626';
        btnModalAdvanceStatus.style.border = '1px solid #FECACA';
        btnModalAdvanceText.textContent = status === 'cancelled'
          ? (isRefundCompleted ? '❌ Cancelled (Refund Credited)' : (isOnline ? '❌ Cancelled (Refund Initiated)' : '❌ Order Cancelled'))
          : '⚠️ Undelivered (Returned)';
        if (btnModalRejectOrder) btnModalRejectOrder.style.display = 'none';
        if (btnModalReturnKitchen) btnModalReturnKitchen.style.display = 'none';
      } else {
        btnModalAdvanceStatus.style.background = '';
        btnModalAdvanceStatus.style.color = '';
        btnModalAdvanceStatus.style.border = '';
        if (btnModalRejectOrder) {
          btnModalRejectOrder.style.display = (status === 'accepted' || status === 'pending' || status === 'cooking' || status === 'ready_for_pickup' || status === 'on_the_way') ? 'inline-flex' : 'none';
        }
        if (btnModalReturnKitchen) {
          btnModalReturnKitchen.style.display = status === 'on_the_way' ? 'inline-flex' : 'none';
        }

        if (status === 'pending') {
          btnModalAdvanceStatus.disabled = false;
          btnModalAdvanceStatus.setAttribute('data-next', 'accepted');
          btnModalAdvanceText.textContent = '✅ Accept Order';
        } else if (status === 'accepted') {
          btnModalAdvanceStatus.disabled = false;
          const isDirectDispatch = dataService.isDirectDispatchOnPrep ? dataService.isDirectDispatchOnPrep() : Boolean(dataService.getSettings()?.directDispatchOnPrep === true);
          if (isDirectDispatch) {
            btnModalAdvanceStatus.setAttribute('data-next', 'ready_for_pickup');
            btnModalAdvanceText.textContent = '📦 Ready to Dispatch';
          } else {
            btnModalAdvanceStatus.setAttribute('data-next', 'cooking');
            btnModalAdvanceText.textContent = '🔥 Start Preparing';
          }
        } else if (status === 'cooking') {
          if (isMixedOrderMainReady(order)) {
            btnModalAdvanceStatus.disabled = true;
            btnModalAdvanceStatus.removeAttribute('data-next');
            btnModalAdvanceText.textContent = '⏳ Savera Packed • Waiting for Corner';
          } else {
            btnModalAdvanceStatus.disabled = false;
            btnModalAdvanceStatus.setAttribute('data-next', 'ready_for_pickup');
            btnModalAdvanceText.textContent = '📦 Pack & Ready to Dispatch';
          }
        } else if (status === 'ready_for_pickup') {
          btnModalAdvanceStatus.disabled = true;
          btnModalAdvanceStatus.removeAttribute('data-next');
          btnModalAdvanceText.innerHTML = '<i class="fa-solid fa-box"></i> Ready on Shelf • Enter Code on Bag to Dispatch';
        } else if (status === 'on_the_way') {
          btnModalAdvanceStatus.disabled = true;
          btnModalAdvanceStatus.removeAttribute('data-next');
          btnModalAdvanceText.innerHTML = '<i class="fa-solid fa-motorcycle"></i> Out for Delivery (Rider Task)';
        } else if (status === 'delivered') {
          btnModalAdvanceStatus.disabled = true;
          btnModalAdvanceStatus.removeAttribute('data-next');
          btnModalAdvanceText.textContent = 'Order Delivered 🎉';
        }
      }
    }
  }

  // Quick 1-Click Status Pipeline Pills Click Handlers
  orderStatusStepPills.forEach(pill => {
    pill.addEventListener('click', () => {
      const orderId = orderEditId ? orderEditId.value : null;
      if (!orderId) return;

      const targetStatus = pill.getAttribute('data-status');
      if (!targetStatus) return;

      const STATUS_RANKS = {
        'pending': -1,
        'accepted': 0,
        'cooking': 1,
        'ready_for_pickup': 2,
        'on_the_way': 3,
        'delivered': 4,
        'undelivered': 4
      };

      const order = (dataService.getOrderById ? dataService.getOrderById(orderId) : null) || dataService.getOrders().find(o => o.id === orderId);
      if (order && order.status === 'cancelled') {
        showToast('🔒 Cancelled Order: Cannot modify status of a cancelled order!', 'warning');
        return;
      }
      if (order && (order.status === 'delivered' || order.status === 'undelivered')) {
        showToast('🔒 Finalized Order: Order has reached its final delivery state!', 'warning');
        return;
      }
      const currentRank = order && STATUS_RANKS[order.status] !== undefined ? STATUS_RANKS[order.status] : 0;
      const targetRank = STATUS_RANKS[targetStatus] !== undefined ? STATUS_RANKS[targetStatus] : -1;

      // STEP-BY-STEP FORWARD PROGRESSION: Must move to Preparing before Ready to Dispatch (unless Direct Dispatch Mode is ON)
      if (targetStatus === 'ready_for_pickup' && (order?.status === 'accepted' || order?.status === 'pending')) {
        if (order?.status === 'pending') {
          showToast('✅ Accept Order first: Move the order to "Accepted" before dispatching!', 'warning');
          return;
        }
        const isDirectDispatch = dataService.isDirectDispatchOnPrep ? dataService.isDirectDispatchOnPrep() : Boolean(dataService.getSettings()?.directDispatchOnPrep === true);
        if (!isDirectDispatch) {
          showToast('🔥 Start Preparing first: Move the order to "Preparing" before packing for dispatch!', 'warning');
          return;
        }
      }

      // STRICT CHECK: Cannot reverse or set to previous/current status
      if (targetRank <= currentRank) {
        showToast('🔒 Cannot Reverse Status: Order status pipeline is permanent and forward-only!', 'warning');
        return;
      }

      // STRICT: Only Delivery Boy / Rider can pick up (on_the_way) and mark delivered (delivered)!
      if (targetStatus === 'on_the_way') {
        showToast('🛵 Rider Privilege: Only the assigned Delivery Partner can pick up and dispatch orders from the kitchen shelf!', 'warning');
        return;
      }
      if (targetStatus === 'delivered') {
        showToast('🛵 Delivery Partner Privilege: Only the assigned Delivery Partner can mark an order Delivered at the customer doorstep!', 'warning');
        return;
      }

      const updated = dataService.updateOrderStatus(orderId, targetStatus);

      if (updated) {
        if (targetStatus !== 'pending' && isKitchenAlarmRinging) {
          stopKitchenAlarm(true, { orderId });
        }
        updateModalStatusUI(updated);
        showToast(`Order status updated to "${updated.statusLabel || targetStatus}"!`, 'success');
        renderOrders();
        if (updated.serverPromise) {
          updated.serverPromise.then(
            resOrder => reconcileServerAdvanceUI(orderId, targetStatus, resOrder, { isModal: true }),
            () => {}
          );
          updated.serverPromise.catch(err => {
            showToast(`⚠️ Could not update order ${orderId}: ${err?.message || 'Server rejected transition'}`, 'error');
            const latestOrder = (dataService.getOrderById ? dataService.getOrderById(orderId) : null) || dataService.getOrders().find(o => o.id === orderId);
            if (latestOrder) updateModalStatusUI(latestOrder);
            renderOrders();
          });
        }
      }
    });
  });

  // Advance Status Modal Action Button Click Handler
  if (btnModalAdvanceStatus) {
    btnModalAdvanceStatus.addEventListener('click', () => {
      const orderId = orderEditId ? orderEditId.value : null;
      const nextStatus = btnModalAdvanceStatus.getAttribute('data-next');
      if (!orderId || !nextStatus) return;

      const order = (dataService.getOrderById ? dataService.getOrderById(orderId) : null) || dataService.getOrders().find(o => o.id === orderId);
      if (order && (order.status === 'cancelled' || order.status === 'delivered' || order.status === 'undelivered')) {
        showToast('🔒 Finalized Order: Cannot advance a finalized or cancelled order!', 'warning');
        return;
      }

      // STRICT: Only Delivery Boy / Rider can pick up (on_the_way) and mark delivered (delivered)!
      if (nextStatus === 'on_the_way') {
        showToast('🛵 Rider Privilege: Only the assigned Delivery Partner can pick up and dispatch orders from the kitchen shelf!', 'warning');
        return;
      }
      if (nextStatus === 'delivered') {
        showToast('🛵 Delivery Partner Privilege: Only the assigned Delivery Partner can mark an order Delivered at the customer doorstep!', 'warning');
        return;
      }

      if (btnModalAdvanceStatus.disabled) return;
      btnModalAdvanceStatus.disabled = true;

      const updated = dataService.updateOrderStatus(orderId, nextStatus);

      if (updated) {
        if (nextStatus !== 'pending' && isKitchenAlarmRinging) {
          stopKitchenAlarm(true, { orderId });
        }
        updateModalStatusUI(updated);
        showToast(`Order advanced to "${updated.statusLabel || nextStatus}"!`, 'success');
        renderOrders();
        if (updated.serverPromise) {
          const resetModalAdvanceBtn = () => {
            btnModalAdvanceStatus.disabled = false;
            const latestOrder = (dataService.getOrderById ? dataService.getOrderById(orderId) : null) || dataService.getOrders().find(o => o.id === orderId);
            if (latestOrder && isMixedOrderMainReady(latestOrder)) {
              btnModalAdvanceStatus.disabled = true;
            }
          };
          updated.serverPromise.then(resOrder => {
            resetModalAdvanceBtn();
            reconcileServerAdvanceUI(orderId, nextStatus, resOrder, { isModal: true });
          }, () => {});
          updated.serverPromise.catch(err => {
            resetModalAdvanceBtn();
            showToast(`⚠️ Could not advance order ${orderId}: ${err?.message || 'Server rejected transition'}`, 'error');
            const latestOrder = (dataService.getOrderById ? dataService.getOrderById(orderId) : null) || dataService.getOrders().find(o => o.id === orderId);
            if (latestOrder) updateModalStatusUI(latestOrder);
            renderOrders();
          });
        } else {
          btnModalAdvanceStatus.disabled = false;
        }
      } else {
        btnModalAdvanceStatus.disabled = false;
      }
    });
  }

  // Close Order Modal Handlers
  if (modalOrderClose) modalOrderClose.addEventListener('click', closeOrderManageModal);
  if (btnCancelOrder) btnCancelOrder.addEventListener('click', closeOrderManageModal);
  if (modalOrderBackdrop) {
    modalOrderBackdrop.addEventListener('click', (e) => {
      if (e.target === modalOrderBackdrop) closeOrderManageModal();
    });
  }

  // 1-Click KOT & Thermal Receipt Printing (58mm / 80mm)
  const btnModalPrintKot = document.getElementById('btn-modal-print-kot');
  if (btnModalPrintKot) {
    btnModalPrintKot.addEventListener('click', () => {
      const orderId = orderEditId ? orderEditId.value : null;
      if (!orderId) return;
      const order = (dataService.getOrderById ? dataService.getOrderById(orderId) : null) || dataService.getOrders().find(o => o.id === orderId);
      if (order) {
        printOrderKOT(order);
      }
    });
  }

  function printOrderKOT(order) {
    if (!order) return;
    const printArea = document.getElementById('kot-print-area');
    if (!printArea) return;

    const rawPhone = extractPhoneFromOrder(order, dataService.getAllAddressesRaw()) || order.customerPhone || order.phone || 'N/A';
    const cleanAddr = cleanDeliveryAddress(order.address || order.deliveryAddress || 'Doorstep Delivery');
    const bagCode = String(order.pickupCode || (order.id ? String(order.id).replace(/\D/g, '').slice(-4) : '0000')).padStart(4, '0');
    const displayOrderId = formatDisplayOrderId(order.id, bagCode);
    const noteText = (order.notes || order.kitchenNotes || order.customerNotes || (order.addressDetails && order.addressDetails.instructions) || '').trim();

    let paymentLabel = 'CASH ON DELIVERY (COD)';
    const rawKotPayMethod = String(order.paymentMethod || order.payment_method || '').toLowerCase();
    const isDoorstepUpiKOT = Boolean(
      order.doorstepUpi === true ||
      order.doorstep_upi === true ||
      order.paymentMethod === 'doorstep_upi' ||
      order.payment_method === 'doorstep_upi' ||
      rawKotPayMethod.includes('doorstep')
    );
    const isExplicitCodKOT = /cash|cod|pay on delivery/i.test(rawKotPayMethod) && !isDoorstepUpiKOT;
    const isPaidOnlineKOT = Boolean(
      !isDoorstepUpiKOT &&
      !isExplicitCodKOT && (
        order.isPaidOnline === true ||
        order.is_paid_online === true ||
        order.paymentMethod === 'online' ||
        order.payment_method === 'online' ||
        rawKotPayMethod.includes('online') ||
        rawKotPayMethod.includes('cashfree') ||
        String(order.paymentStatus || order.payment_status || '').toLowerCase() === 'paid' ||
        order.cf_payment_id ||
        order.cfPaymentId
      )
    );
    if (isPaidOnlineKOT) {
      const isKotMidPay = Boolean(order.addressDetails?.paidMidDelivery || order.address_details?.paidMidDelivery || String(order.cfOrderId || order.cf_order_id || '').startsWith('midpay_'));
      paymentLabel = 'PAID ONLINE';
      if (isKotMidPay) paymentLabel = 'PAID ONLINE (MID-DELIVERY)';
    } else if (isDoorstepUpiKOT) {
      paymentLabel = 'DOORSTEP UPI';
    }

    const dateStr = new Date(order.createdAt ?? order.created_at ?? Date.now()).toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    });

    const items = Array.isArray(order.items) ? order.items : [];
    const itemsRows = items.length > 0 ? items.map(item => {
      const itemQty = parseInt(item.quantity, 10) || 1;
      const { spice, sauce } = resolveOrderItemCustomizations(item);
      const modSubRows = [
        spice ? `Spice: ${escapeHtml(spice)}` : '',
        sauce ? `Sauce: ${escapeHtml(sauce)}` : ''
      ].filter(Boolean).map(label => `
        <tr>
          <td style="text-align: left; padding: 1px 0 1px 6px; font-size: 11px;">•</td>
          <td colspan="2" style="text-align: left; padding: 1px 0; font-size: 11px; font-weight: 700;">${label}</td>
        </tr>
      `).join('');
      const comboParts = resolveOrderItemComboItems(item);
      const comboSubRows = comboParts.length > 0 ? comboParts.map(part => `
        <tr>
          <td style="text-align: left; padding: 1px 0 1px 6px; font-size: 11px;">•</td>
          <td colspan="2" style="text-align: left; padding: 1px 0; font-size: 11px; font-weight: 600;">${itemQty > 1 ? `(${itemQty}x) ` : ''}${escapeHtml(part)}</td>
        </tr>
      `).join('') : '';
      return `
        <tr>
          <td style="text-align: left; padding: 3px 0; font-weight: 700; width: 15%;">${itemQty}x</td>
          <td style="text-align: left; padding: 3px 0; width: 60%;">${escapeHtml(item.name || 'Food Item')}</td>
          <td style="text-align: right; padding: 3px 0; font-weight: 700; width: 25%;">₹${Math.round((item.price || 0) * (item.quantity || 1))}</td>
        </tr>
        ${modSubRows}
        ${comboSubRows}
      `;
    }).join('') : `
      <tr>
        <td style="text-align: left; padding: 3px 0; font-weight: 700; width: 15%;">1x</td>
        <td style="text-align: left; padding: 3px 0; width: 60%;">${escapeHtml(order.itemsSummary || 'Assorted Dishes')}</td>
        <td style="text-align: right; padding: 3px 0; font-weight: 700; width: 25%;">${escapeHtml(order.total || '₹0')}</td>
      </tr>
    `;

    printArea.innerHTML = `
      <div class="kot-receipt-ticket">
        <div class="kot-center">
          <h2 style="margin: 0; font-size: 16px; font-weight: 900; letter-spacing: 1px;">SAVERA PARADISE</h2>
          <div style="font-size: 11px; margin-top: 2px;">*** KITCHEN ORDER TICKET (KOT) ***</div>
        </div>
        <div class="kot-divider">================================</div>
        <div class="kot-row"><span>ORDER NO:</span> <strong>${escapeHtml(displayOrderId)}</strong></div>
        <div class="kot-row"><span>BAG PICKUP CODE:</span> <strong style="font-size:15px; letter-spacing: 1px;">#${escapeHtml(bagCode)}</strong></div>
        <div class="kot-row"><span>DATE/TIME:</span> <span>${dateStr}</span></div>
        <div class="kot-row"><span>PAYMENT:</span> <strong>${paymentLabel}</strong></div>
        <div class="kot-divider">--------------------------------</div>
        <div class="kot-section-title">CUSTOMER DETAILS:</div>
        <div class="kot-row"><span>Name:</span> <strong>${escapeHtml(order.customerName || 'Online Guest')}</strong></div>
        <div class="kot-row"><span>Phone:</span> <strong>${escapeHtml(rawPhone)}</strong></div>
        <div style="margin-top: 4px; font-size: 11px;">
          <strong>Address:</strong><br>${escapeHtml(cleanAddr)}
        </div>
        ${noteText ? `<div style="margin-top: 4px; font-size: 11px; background: #e5e7eb; padding: 4px; border-radius: 4px;"><strong>Note:</strong> ${escapeHtml(noteText)}</div>` : ''}
        <div class="kot-divider">--------------------------------</div>
        <table style="width: 100%; border-collapse: collapse; font-size: 12px;">
          <thead>
            <tr style="border-bottom: 1px dashed #000;">
              <th style="text-align: left;">QTY</th>
              <th style="text-align: left;">ITEM</th>
              <th style="text-align: right;">AMT</th>
            </tr>
          </thead>
          <tbody>
            ${itemsRows}
          </tbody>
        </table>
        <div class="kot-divider">--------------------------------</div>
        ${Number(order.packagingFee || order.packingCharge || (order.addressDetails && (order.addressDetails.platformFee || order.addressDetails.packagingFee)) || 0) > 0 ? `<div class="kot-row"><span>Packaging Fee:</span> <span>₹${Number(order.packagingFee || order.packingCharge || (order.addressDetails && (order.addressDetails.platformFee || order.addressDetails.packagingFee)) || 0)}</span></div>` : ''}
        ${Number(order.deliveryFee || (order.addressDetails && order.addressDetails.deliveryFee) || 0) > 0 ? `<div class="kot-row"><span>Delivery Fee:</span> <span>₹${Number(order.deliveryFee || (order.addressDetails && order.addressDetails.deliveryFee) || 0)}</span></div>` : ''}
        ${Number(order.discount || order.discountAmount || order.couponDiscount || (order.addressDetails && order.addressDetails.discount) || 0) > 0 ? `<div class="kot-row"><span>Coupon Discount:</span> <span>-₹${Number(order.discount || order.discountAmount || order.couponDiscount || (order.addressDetails && order.addressDetails.discount) || 0)}</span></div>` : ''}
        <div class="kot-row" style="font-size: 13px; font-weight: 900;">
          <span>TOTAL AMOUNT:</span>
          <span>${escapeHtml(order.total || `₹${order.totalAmount || 0}`)}</span>
        </div>
        <div class="kot-divider">================================</div>
        <div class="kot-center" style="font-size: 10px; margin-top: 6px;">
          PREPARE FRESH & DELIVER HOT<br>
          Thank you for ordering with Savera Paradise!
        </div>
      </div>
    `;

    setTimeout(() => {
      window.print();
    }, 80);
  }

  // Order Cancellation Controller
  const btnModalRejectOrder = document.getElementById('btn-modal-reject-order');
  const modalCancelOrderBackdrop = document.getElementById('modal-cancel-order-backdrop');
  const modalCancelOrderClose = document.getElementById('modal-cancel-order-close');
  const btnDismissCancelModal = document.getElementById('btn-dismiss-cancel-modal');
  const btnConfirmCancelOrder = document.getElementById('btn-confirm-cancel-order');
  const cancelOrderIdLabel = document.getElementById('cancel-order-id-label');
  const cancelOrderNote = document.getElementById('cancel-order-note');
  const CANCEL_REASONS_BY_STATUS = {
    pending: {
      subtitle: 'New order — choose why you are rejecting it. The customer will be alerted immediately.',
      reasons: [
        { reason: 'Item(s) Out of Stock', label: '🍲 Item(s) Out of Stock' },
        { reason: 'Kitchen Rush / Overloaded', label: '🔥 Kitchen Rush / Overloaded' },
        { reason: 'Store Closing Early', label: '🌙 Store Closing Early' },
        { reason: 'Delivery Address Out of Reach', label: '📍 Address Out of Reach' },
        { reason: 'Customer Requested Cancellation', label: '📞 Customer Requested' },
        { reason: 'Suspicious / Unverified Order', label: '🛡️ Unverified / Duplicate Order' },
        { reason: 'Other Reason', label: '✏️ Other Reason' }
      ]
    },
    accepted: {
      subtitle: 'Accepted order — select a reason to cancel before kitchen preparation starts.',
      reasons: [
        { reason: 'Item(s) Out of Stock', label: '🍲 Item(s) Out of Stock' },
        { reason: 'Kitchen Rush / Overloaded', label: '🔥 Kitchen Rush / Overloaded' },
        { reason: 'Kitchen Closing', label: '🕒 Kitchen Closing' },
        { reason: 'Customer Requested Cancellation', label: '📞 Customer Requested' },
        { reason: 'Delivery Address Out of Reach', label: '📍 Address Out of Reach' },
        { reason: 'Store Closing Early', label: '🌙 Store Closing Early' },
        { reason: 'Other Reason', label: '✏️ Other Reason' }
      ]
    },
    cooking: {
      subtitle: 'Order is Preparing — select a kitchen prep reason. Any paid amount will be refunded.',
      reasons: [
        { reason: 'Ingredient / Dish Ran Out Mid-Prep', label: '🥘 Ingredient Ran Out Mid-Prep' },
        { reason: 'Kitchen Equipment / Prep Issue', label: '🍳 Equipment / Prep Issue' },
        { reason: 'Kitchen Rush / Too Delayed', label: '⏱️ Kitchen Overloaded / Delayed' },
        { reason: 'Outside Corner Item Rejected', label: '🍽️ Corner Item Rejected' },
        { reason: 'Customer Requested Cancellation', label: '📞 Customer Requested' },
        { reason: 'Kitchen Closing', label: '🕒 Kitchen Closing' },
        { reason: 'Other Reason', label: '✏️ Other Reason' }
      ]
    },
    ready_for_pickup: {
      subtitle: 'Order is Ready to Dispatch — select a dispatch reason. Assigned rider will be released.',
      reasons: [
        { reason: 'Rider No-Show', label: '🛵 Rider No-Show' },
        { reason: 'Order Waited Too Long / Food Cold', label: '🧊 Food Cold / Spoiled on Shelf' },
        { reason: 'Customer Requested Cancellation', label: '📞 Customer Requested' },
        { reason: 'Delivery Address Out of Reach', label: '📍 Address Out of Reach' },
        { reason: 'Kitchen Closing', label: '🕒 Kitchen Closing' },
        { reason: 'Wrong / Incomplete Order Packed', label: '📦 Wrong / Incomplete Pack' },
        { reason: 'Other Reason', label: '✏️ Other Reason' }
      ]
    },
    on_the_way: {
      subtitle: 'Order is Out for Delivery — select a transit/doorstep reason. Rider will be alerted & released.',
      reasons: [
        { reason: 'Customer Requested Cancellation', label: '📞 Customer Requested' },
        { reason: 'Customer Refused Delivery', label: '🚫 Customer Refused Delivery' },
        { reason: 'Customer Unreachable / No Answer', label: '📵 Customer Unreachable' },
        { reason: 'Delivery Address Unreachable / Wrong PIN', label: '📍 Address Wrong / Unreachable' },
        { reason: 'Rider Vehicle / Emergency Issue', label: '🛵 Rider Breakdown / Emergency' },
        { reason: 'Order Damaged / Spilled in Transit', label: '💥 Food Spilled in Transit' },
        { reason: 'Other Reason', label: '✏️ Other Reason' }
      ]
    }
  };

  let selectedCancelReason = 'Item(s) Out of Stock';
  let activeCancellingOrderId = null;

  const cancelReasonPills = document.querySelectorAll('.cancel-reason-pill');
  const cancelModalSubtitle = document.getElementById('cancel-modal-subtitle');
  cancelReasonPills.forEach(pill => {
    pill.addEventListener('click', () => {
      cancelReasonPills.forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      selectedCancelReason = pill.getAttribute('data-reason') || 'Cancelled by Kitchen';
      if (selectedCancelReason === 'Other Reason' && cancelOrderNote) {
        cancelOrderNote.focus();
      }
    });
  });

  function openCancelOrderModal(orderId) {
    if (!modalCancelOrderBackdrop) return;
    activeCancellingOrderId = orderId;
    if (orderEditId && orderId) orderEditId.value = orderId;
    if (cancelOrderIdLabel) cancelOrderIdLabel.textContent = formatDisplayOrderId(orderId);
    if (cancelOrderNote) cancelOrderNote.value = '';

    const cancelPrepaidWarning = document.getElementById('cancel-prepaid-warning');
    const cancelPrepaidConfirmCheck = document.getElementById('cancel-prepaid-confirm-check');
    const normTargetId = String(orderId || '').trim().replace(/^#/, '');
    const order = (typeof dataService.getOrderById === 'function' ? dataService.getOrderById(orderId) : null) ||
      (dataService.getOrders() || []).find(o => o && (o.id === orderId || String(o.id || '').trim().replace(/^#/, '') === normTargetId));
    const statusKey = String(order?.status || 'accepted').trim();
    const statusConfig = CANCEL_REASONS_BY_STATUS[statusKey] || CANCEL_REASONS_BY_STATUS.accepted;
    const hasRejectedCorner = Boolean(order && getOrderRejectedCornerSlots(order).length > 0);
    let resolvedReasons = statusConfig.reasons;
    if (hasRejectedCorner) {
      const cornerFirst = { reason: 'Outside Corner Item Rejected', label: '🍽️ Corner Item Rejected' };
      resolvedReasons = [
        cornerFirst,
        ...statusConfig.reasons.filter(r => r.reason !== cornerFirst.reason)
      ].slice(0, cancelReasonPills.length);
    }

    if (cancelModalSubtitle && statusConfig.subtitle) {
      cancelModalSubtitle.textContent = hasRejectedCorner
        ? 'An outside corner rejected item(s) on this order. Select a reason to cancel & refund.'
        : statusConfig.subtitle;
    }

    cancelReasonPills.forEach((p, idx) => {
      const entry = resolvedReasons[idx];
      if (entry) {
        p.style.display = '';
        p.setAttribute('data-reason', entry.reason);
        p.textContent = entry.label;
      } else {
        p.style.display = 'none';
        p.removeAttribute('data-reason');
      }
    });

    selectedCancelReason = resolvedReasons[0]?.reason || 'Item(s) Out of Stock';
    cancelReasonPills.forEach((p, idx) => {
      if (idx === 0) {
        p.classList.add('active');
        selectedCancelReason = p.getAttribute('data-reason') || selectedCancelReason;
      } else {
        p.classList.remove('active');
      }
    });

    const payMethodStr = String(order?.paymentMethod || order?.payment_method || '').toLowerCase();
    const isPrepaid = Boolean(
      order && (
        order.isPaidOnline ||
        order.is_paid_online ||
        payMethodStr === 'online' ||
        payMethodStr.includes('cashfree') ||
        (payMethodStr.includes('online') && !payMethodStr.includes('doorstep')) ||
        String(order.paymentStatus || order.payment_status || '').toLowerCase() === 'paid' ||
        order.cf_payment_id ||
        order.cfPaymentId ||
        String(order.cf_payment_status || order.cfPaymentStatus || '').toUpperCase() === 'SUCCESS' ||
        order.addressDetails?.paidMidDelivery ||
        order.address_details?.paidMidDelivery
      )
    );

    if (cancelPrepaidWarning && cancelPrepaidConfirmCheck) {
      if (isPrepaid) {
        cancelPrepaidWarning.style.display = 'block';
        cancelPrepaidConfirmCheck.checked = false;
        if (btnConfirmCancelOrder) {
          btnConfirmCancelOrder.disabled = true;
          btnConfirmCancelOrder.style.opacity = '0.5';
          btnConfirmCancelOrder.style.cursor = 'not-allowed';
        }
        if (!cancelPrepaidConfirmCheck.dataset.bound) {
          cancelPrepaidConfirmCheck.dataset.bound = '1';
          cancelPrepaidConfirmCheck.addEventListener('change', () => {
            if (btnConfirmCancelOrder) {
              btnConfirmCancelOrder.disabled = !cancelPrepaidConfirmCheck.checked;
              btnConfirmCancelOrder.style.opacity = cancelPrepaidConfirmCheck.checked ? '1' : '0.5';
              btnConfirmCancelOrder.style.cursor = cancelPrepaidConfirmCheck.checked ? 'pointer' : 'not-allowed';
            }
          });
        }
      } else {
        cancelPrepaidWarning.style.display = 'none';
        if (btnConfirmCancelOrder) {
          btnConfirmCancelOrder.disabled = false;
          btnConfirmCancelOrder.style.opacity = '1';
          btnConfirmCancelOrder.style.cursor = 'pointer';
        }
      }
    }

    modalCancelOrderBackdrop.classList.add('open');
    modalCancelOrderBackdrop.style.display = 'flex';
    backNav.pushStep('modal-cancel-order', () => {
      if (modalCancelOrderBackdrop) {
        modalCancelOrderBackdrop.classList.remove('open');
        modalCancelOrderBackdrop.style.display = 'none';
      }
    });
  }

  function closeCancelOrderModal() {
    if (modalCancelOrderBackdrop) {
      modalCancelOrderBackdrop.classList.remove('open');
      modalCancelOrderBackdrop.style.display = 'none';
    }
    if (typeof backNav.removeStep === 'function') {
      backNav.removeStep('modal-cancel-order');
    } else {
      backNav.removeStepDirect('modal-cancel-order');
    }
  }

  if (btnModalRejectOrder) {
    btnModalRejectOrder.addEventListener('click', () => {
      const orderId = orderEditId ? orderEditId.value : null;
      if (!orderId) {
        showToast('No order selected to cancel.', 'warning');
        return;
      }
      openCancelOrderModal(orderId);
    });
  }

  if (modalCancelOrderClose) modalCancelOrderClose.addEventListener('click', closeCancelOrderModal);
  if (btnDismissCancelModal) btnDismissCancelModal.addEventListener('click', closeCancelOrderModal);
  if (modalCancelOrderBackdrop) {
    modalCancelOrderBackdrop.addEventListener('click', (e) => {
      if (e.target === modalCancelOrderBackdrop) closeCancelOrderModal();
    });
  }

  if (btnConfirmCancelOrder) {
    btnConfirmCancelOrder.addEventListener('click', async () => {
      const orderId = activeCancellingOrderId || (orderEditId ? orderEditId.value : null);
      if (!orderId) return;

      const customNote = cancelOrderNote ? cancelOrderNote.value.trim() : '';
      const fullReason = customNote ? `${selectedCancelReason}: ${customNote}` : selectedCancelReason;

      const updated = dataService.updateOrderStatus(orderId, 'cancelled', 'admin', { cancellationReason: fullReason });
      if (!updated) {
        showToast(`⚠️ Order ${formatDisplayOrderId(orderId)} cannot be cancelled because it is already delivered or finalized.`, 'warning');
        closeCancelOrderModal();
        return;
      }
      if (isKitchenAlarmRinging) {
        stopKitchenAlarm(true, { orderId });
      }

      closeCancelOrderModal();
      closeOrderManageModal();
      showToast(`❌ Order ${formatDisplayOrderId(orderId, updated.pickupCode)} has been cancelled.`, 'info');
      renderOrders();

      if (updated && updated.serverPromise) {
        try {
          await updated.serverPromise;
          renderOrders();
        } catch (err) {
          console.error('[Admin] Order cancellation rejected by server:', err);
          showToast(`⚠️ Order cancellation failed on server: ${err?.message || 'Error'}`, 'warning');
          renderOrders();
        }
      }
    });
  }

  // ========================================================
  // COD BLOCKING & RETURN TO KITCHEN CONTROLLERS (ADMIN)
  // ========================================================
  const btnModalReturnKitchen = document.getElementById('btn-modal-return-kitchen');
  const btnModalToggleCodBlock = document.getElementById('btn-modal-toggle-cod-block');
  const orderDetailCodActions = document.getElementById('order-detail-cod-actions');

  const modalReturnKitchenBackdrop = document.getElementById('modal-return-kitchen-backdrop');
  const modalReturnKitchenClose = document.getElementById('modal-return-kitchen-close');
  const btnDismissReturnKitchen = document.getElementById('btn-dismiss-return-kitchen');
  const btnConfirmReturnKitchen = document.getElementById('btn-confirm-return-kitchen');
  const returnKitchenOrderIdLabel = document.getElementById('return-kitchen-order-id-label');
  const returnKitchenCustomerSub = document.getElementById('return-kitchen-customer-sub');
  const returnKitchenNote = document.getElementById('return-kitchen-note');
  const returnKitchenBlockCodWrap = document.getElementById('return-kitchen-block-cod-wrap');
  const returnKitchenBlockCodCheckbox = document.getElementById('return-kitchen-block-cod');
  const returnReasonPills = document.querySelectorAll('.return-reason-pill');
  let selectedReturnReason = 'Rider called: Customer did not answer calls';
  let activeReturnKitchenOrderId = null;
  let isSubmittingReturnKitchen = false;

  const modalCodBlockBackdrop = document.getElementById('modal-cod-block-backdrop');
  const modalCodBlockClose = document.getElementById('modal-cod-block-close');
  const btnDismissCodBlock = document.getElementById('btn-dismiss-cod-block');
  const btnConfirmCodBlock = document.getElementById('btn-confirm-cod-block');
  const codBlockCustomerSummary = document.getElementById('cod-block-customer-summary');
  const codBlockNote = document.getElementById('cod-block-note');
  const codBlockReasonPills = document.querySelectorAll('.cod-block-reason-pill');
  let selectedCodBlockReason = 'Customer refused COD order at doorstep';
  let activeCodBlockTarget = null;
  let isSubmittingCodBlock = false;

  function resolveOrderCustomerBlockTarget(order, preExtractedPhone = '') {
    const rawAddrs = dataService.getAllAddressesRaw ? dataService.getAllAddressesRaw() : [];
    const rawPhone = preExtractedPhone || extractPhoneFromOrder(order, rawAddrs) || order?.customerPhone || order?.phone || '';
    const phone = dataService._normalizeCodPhone ? dataService._normalizeCodPhone(rawPhone) : String(rawPhone || '').replace(/\D/g, '').slice(-10);
    const userId = String(order?.userId || order?.user_id || order?.addressDetails?.userId || '').trim();
    const customerName = String(order?.customerName || 'Customer').trim() || 'Customer';
    const existingBlock = (dataService.isCustomerCodBlocked && (phone || userId))
      ? dataService.isCustomerCodBlocked({ phone, userId })
      : null;
    return {
      orderId: order?.id || '',
      phone,
      userId,
      customerName,
      canBlock: Boolean(phone || userId),
      existingBlock
    };
  }

  function renderCodBlockButtonHtml(target, safeOrderId, isCompact = false) {
    if (!target || !target.canBlock) return '';
    const compactCls = isCompact ? ' is-compact' : '';
    if (target.existingBlock) {
      return `
        <button type="button" class="btn-admin-cod-block is-blocked${compactCls}"
          data-action="unblock"
          data-id="${safeOrderId}"
          data-phone="${escapeHtml(target.phone)}"
          data-user-id="${escapeHtml(target.userId)}"
          data-customer-name="${escapeHtml(target.customerName)}"
          data-block-key="${escapeHtml(target.existingBlock.blockKey || '')}"
          title="Unblock Cash on Delivery for ${escapeHtml(target.customerName)}">
          <i class="fa-solid fa-unlock"></i> Unblock COD
        </button>
      `;
    }
    return `
      <button type="button" class="btn-admin-cod-block${compactCls}"
        data-action="block"
        data-id="${safeOrderId}"
        data-phone="${escapeHtml(target.phone)}"
        data-user-id="${escapeHtml(target.userId)}"
        data-customer-name="${escapeHtml(target.customerName)}"
        title="Block Cash on Delivery for ${escapeHtml(target.customerName)} (Online payment remains enabled)">
        <i class="fa-solid fa-ban"></i> Block COD
      </button>
    `;
  }

  function updateModalCodActionsUI(order, preExtractedPhone = '') {
    if (!orderDetailCodActions || !btnModalToggleCodBlock) return;
    if (!order) {
      orderDetailCodActions.style.display = 'none';
      return;
    }
    const target = resolveOrderCustomerBlockTarget(order, preExtractedPhone);
    if (!target.canBlock) {
      orderDetailCodActions.style.display = 'none';
      return;
    }
    orderDetailCodActions.style.display = 'flex';
    btnModalToggleCodBlock.setAttribute('data-id', target.orderId);
    btnModalToggleCodBlock.setAttribute('data-phone', target.phone);
    btnModalToggleCodBlock.setAttribute('data-user-id', target.userId);
    btnModalToggleCodBlock.setAttribute('data-customer-name', target.customerName);
    if (target.existingBlock) {
      btnModalToggleCodBlock.setAttribute('data-action', 'unblock');
      btnModalToggleCodBlock.setAttribute('data-block-key', target.existingBlock.blockKey || '');
      btnModalToggleCodBlock.classList.add('is-blocked');
      btnModalToggleCodBlock.innerHTML = '<i class="fa-solid fa-unlock"></i> Unblock COD for Customer';
    } else {
      btnModalToggleCodBlock.setAttribute('data-action', 'block');
      btnModalToggleCodBlock.removeAttribute('data-block-key');
      btnModalToggleCodBlock.classList.remove('is-blocked');
      btnModalToggleCodBlock.innerHTML = '<i class="fa-solid fa-ban"></i> Block COD for Customer';
    }
  }

  async function handleAdminCodBlockToggleButton(btn) {
    if (!btn) return;
    const action = btn.getAttribute('data-action') || 'block';
    const orderId = btn.getAttribute('data-id') || '';
    const phone = btn.getAttribute('data-phone') || '';
    const userId = btn.getAttribute('data-user-id') || '';
    const customerName = btn.getAttribute('data-customer-name') || 'Customer';
    const blockKey = btn.getAttribute('data-block-key') || '';

    if (action === 'unblock') {
      const displayTarget = phone ? `+91 ${phone}` : customerName;
      if (!confirm(`Unblock Cash on Delivery (COD) for ${displayTarget}? They will be able to pay by Cash on Delivery again.`)) {
        return;
      }
      const prevHtml = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Unblocking...';
      try {
        await dataService.unblockCustomerCod({ blockKey, phone, userId });
        showToast(`✅ COD unblocked for ${displayTarget}.`, 'success');
        renderOrders();
        const openOrderId = orderEditId ? orderEditId.value : null;
        if (modalOrderBackdrop && modalOrderBackdrop.classList.contains('open') && openOrderId) {
          const openOrder = (dataService.getOrderById ? dataService.getOrderById(openOrderId) : null)
            || dataService.getOrders().find(o => o && String(o.id || '').replace(/^#/, '') === String(openOrderId).replace(/^#/, ''));
          if (openOrder) updateModalCodActionsUI(openOrder);
        }
      } catch (err) {
        showToast(`⚠️ Could not unblock COD: ${err?.message || 'Error'}`, 'error');
        btn.innerHTML = prevHtml;
      } finally {
        btn.disabled = false;
      }
      return;
    }

    openCodBlockModal({ orderId, phone, userId, customerName });
  }

  returnReasonPills.forEach(pill => {
    pill.addEventListener('click', () => {
      returnReasonPills.forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      selectedReturnReason = pill.getAttribute('data-reason') || 'Rider called: Customer did not answer calls';
    });
  });

  codBlockReasonPills.forEach(pill => {
    pill.addEventListener('click', () => {
      codBlockReasonPills.forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      selectedCodBlockReason = pill.getAttribute('data-reason') || 'Customer refused COD order at doorstep';
    });
  });

  function openReturnKitchenModal(orderId) {
    if (!modalReturnKitchenBackdrop) return;
    const norm = (v) => String(v || '').trim().replace(/^#/, '');
    const order = (dataService.getOrderById ? dataService.getOrderById(orderId) : null)
      || dataService.getOrders().find(o => o && norm(o.id) === norm(orderId));
    if (!order || order.status !== 'on_the_way') {
      showToast('Only orders currently Out for Delivery can be returned to kitchen.', 'warning');
      return;
    }

    activeReturnKitchenOrderId = order.id;
    const bagCode = order.pickupCode || (order.id ? String(order.id).replace(/\D/g, '').slice(-4) : '0000');
    if (returnKitchenOrderIdLabel) returnKitchenOrderIdLabel.textContent = formatDisplayOrderId(order.id, bagCode);
    const target = resolveOrderCustomerBlockTarget(order);
    if (returnKitchenCustomerSub) {
      const phoneStr = target.phone ? ` (+91 ${target.phone})` : '';
      const riderStr = order.assignedRiderName ? ` • Rider: ${order.assignedRiderName}` : '';
      returnKitchenCustomerSub.textContent = `${target.customerName}${phoneStr}${riderStr}`;
    }
    if (returnKitchenNote) returnKitchenNote.value = '';
    if (returnKitchenBlockCodCheckbox) returnKitchenBlockCodCheckbox.checked = false;
    if (returnKitchenBlockCodWrap) {
      returnKitchenBlockCodWrap.style.display = (target.canBlock && !target.existingBlock) ? 'block' : 'none';
    }
    returnReasonPills.forEach((p, idx) => {
      if (idx === 0) {
        p.classList.add('active');
        selectedReturnReason = p.getAttribute('data-reason') || 'Rider called: Customer did not answer calls';
      } else {
        p.classList.remove('active');
      }
    });

    modalReturnKitchenBackdrop.classList.add('open');
    modalReturnKitchenBackdrop.style.display = 'flex';
    backNav.pushStep('modal-return-kitchen', () => closeReturnKitchenModal());
  }

  function closeReturnKitchenModal() {
    if (modalReturnKitchenBackdrop) {
      modalReturnKitchenBackdrop.classList.remove('open');
      modalReturnKitchenBackdrop.style.display = 'none';
    }
    activeReturnKitchenOrderId = null;
    if (typeof backNav.removeStep === 'function') {
      backNav.removeStep('modal-return-kitchen');
    } else if (typeof backNav.removeStepDirect === 'function') {
      backNav.removeStepDirect('modal-return-kitchen');
    }
  }

  function openCodBlockModal(target = {}) {
    if (!modalCodBlockBackdrop) return;
    if (!target.phone && !target.userId) {
      showToast('No customer phone number or account ID found on this order.', 'warning');
      return;
    }
    activeCodBlockTarget = target;
    if (codBlockCustomerSummary) {
      const phoneStr = target.phone ? `+91 ${target.phone}` : 'Guest Account';
      const orderStr = target.orderId ? ` • Order ${target.orderId}` : '';
      codBlockCustomerSummary.textContent = `Customer: ${target.customerName || 'Customer'} (${phoneStr})${orderStr}. Future orders must be Paid Online.`;
    }
    if (codBlockNote) codBlockNote.value = '';
    codBlockReasonPills.forEach((p, idx) => {
      if (idx === 0) {
        p.classList.add('active');
        selectedCodBlockReason = p.getAttribute('data-reason') || 'Customer refused COD order at doorstep';
      } else {
        p.classList.remove('active');
      }
    });

    modalCodBlockBackdrop.classList.add('open');
    modalCodBlockBackdrop.style.display = 'flex';
    backNav.pushStep('modal-cod-block', () => closeCodBlockModal());
  }

  function closeCodBlockModal() {
    if (modalCodBlockBackdrop) {
      modalCodBlockBackdrop.classList.remove('open');
      modalCodBlockBackdrop.style.display = 'none';
    }
    activeCodBlockTarget = null;
    if (typeof backNav.removeStep === 'function') {
      backNav.removeStep('modal-cod-block');
    } else if (typeof backNav.removeStepDirect === 'function') {
      backNav.removeStepDirect('modal-cod-block');
    }
  }

  if (btnModalReturnKitchen) {
    btnModalReturnKitchen.addEventListener('click', () => {
      const orderId = orderEditId ? orderEditId.value : null;
      if (orderId) openReturnKitchenModal(orderId);
    });
  }

  if (btnModalToggleCodBlock) {
    btnModalToggleCodBlock.addEventListener('click', () => {
      handleAdminCodBlockToggleButton(btnModalToggleCodBlock);
    });
  }

  if (modalReturnKitchenClose) modalReturnKitchenClose.addEventListener('click', closeReturnKitchenModal);
  if (btnDismissReturnKitchen) btnDismissReturnKitchen.addEventListener('click', closeReturnKitchenModal);
  if (modalReturnKitchenBackdrop) {
    modalReturnKitchenBackdrop.addEventListener('click', (e) => {
      if (e.target === modalReturnKitchenBackdrop) closeReturnKitchenModal();
    });
  }

  if (modalCodBlockClose) modalCodBlockClose.addEventListener('click', closeCodBlockModal);
  if (btnDismissCodBlock) btnDismissCodBlock.addEventListener('click', closeCodBlockModal);
  if (modalCodBlockBackdrop) {
    modalCodBlockBackdrop.addEventListener('click', (e) => {
      if (e.target === modalCodBlockBackdrop) closeCodBlockModal();
    });
  }

  if (btnConfirmReturnKitchen) {
    btnConfirmReturnKitchen.addEventListener('click', async () => {
      if (isSubmittingReturnKitchen) return;
      const orderId = activeReturnKitchenOrderId || (orderEditId ? orderEditId.value : null);
      if (!orderId) return;

      const norm = (v) => String(v || '').trim().replace(/^#/, '');
      const order = (dataService.getOrderById ? dataService.getOrderById(orderId) : null)
        || dataService.getOrders().find(o => o && norm(o.id) === norm(orderId));
      const target = resolveOrderCustomerBlockTarget(order);

      const note = returnKitchenNote ? returnKitchenNote.value.trim() : '';
      const fullReason = note ? `${selectedReturnReason}: ${note}` : selectedReturnReason;
      const shouldBlockCod = Boolean(returnKitchenBlockCodCheckbox && returnKitchenBlockCodCheckbox.checked && target.canBlock);

      isSubmittingReturnKitchen = true;
      const origHtml = btnConfirmReturnKitchen.innerHTML;
      btnConfirmReturnKitchen.disabled = true;
      btnConfirmReturnKitchen.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Returning...';

      try {
        const res = await dataService.staffReturnOrderToKitchen(orderId, {
          reason: fullReason,
          blockCod: shouldBlockCod,
          blockCodReason: fullReason,
          customerPhone: target.phone,
          userId: target.userId,
          customerName: target.customerName
        });

        if (isKitchenAlarmRinging) {
          stopKitchenAlarm(true, { orderId });
        }

        closeReturnKitchenModal();
        closeOrderManageModal();
        renderOrders();
        updateOrderBadges();

        if (res.codBlocked) {
          showToast(`↩️ Order ${orderId} marked Undelivered (₹0 cash) & COD blocked for customer.`, 'success');
        } else if (res.codBlockError) {
          showToast(`↩️ Order ${orderId} marked Undelivered, but COD block failed: ${res.codBlockError}`, 'warning');
        } else {
          showToast(`↩️ Order ${orderId} returned to kitchen & marked Undelivered.`, 'info');
        }
      } catch (err) {
        showToast(`⚠️ Could not return order to kitchen: ${err?.message || 'Error'}`, 'error');
      } finally {
        isSubmittingReturnKitchen = false;
        btnConfirmReturnKitchen.disabled = false;
        btnConfirmReturnKitchen.innerHTML = origHtml;
      }
    });
  }

  if (btnConfirmCodBlock) {
    btnConfirmCodBlock.addEventListener('click', async () => {
      if (isSubmittingCodBlock || !activeCodBlockTarget) return;
      const note = codBlockNote ? codBlockNote.value.trim() : '';
      const fullReason = note ? `${selectedCodBlockReason}: ${note}` : selectedCodBlockReason;

      isSubmittingCodBlock = true;
      const origHtml = btnConfirmCodBlock.innerHTML;
      btnConfirmCodBlock.disabled = true;
      btnConfirmCodBlock.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Blocking...';

      try {
        await dataService.blockCustomerCod({
          phone: activeCodBlockTarget.phone,
          userId: activeCodBlockTarget.userId,
          customerName: activeCodBlockTarget.customerName,
          orderId: activeCodBlockTarget.orderId,
          reason: fullReason
        });

        const label = activeCodBlockTarget.phone ? `+91 ${activeCodBlockTarget.phone}` : activeCodBlockTarget.customerName;
        closeCodBlockModal();
        renderOrders();
        const openOrderId = orderEditId ? orderEditId.value : null;
        if (modalOrderBackdrop && modalOrderBackdrop.classList.contains('open') && openOrderId) {
          const openOrder = (dataService.getOrderById ? dataService.getOrderById(openOrderId) : null)
            || dataService.getOrders().find(o => o && String(o.id || '').replace(/^#/, '') === String(openOrderId).replace(/^#/, ''));
          if (openOrder) updateModalCodActionsUI(openOrder);
        }
        showToast(`🚫 Cash on Delivery blocked for ${label}.`, 'success');
      } catch (err) {
        showToast(`⚠️ Could not block COD: ${err?.message || 'Error'}`, 'error');
      } finally {
        isSubmittingCodBlock = false;
        btnConfirmCodBlock.disabled = false;
        btnConfirmCodBlock.innerHTML = origHtml;
      }
    });
  }

  function parseTimestampMs(val) {
    if (!val) return Date.now();
    if (typeof val === 'number') return isNaN(val) ? Date.now() : val;
    const parsed = new Date(val).getTime();
    return isNaN(parsed) ? Date.now() : parsed;
  }

  function formatTimeAgo(timestamp) {
    if (!timestamp) return 'Just now';
    const timeMs = parseTimestampMs(timestamp);
    const seconds = Math.floor((Date.now() - timeMs) / 1000);
    if (seconds < 60) return 'Just now';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  function syncOrderDateAndSortControlsUI({ dateTotalCount = 0, dateTotalRevenue = 0 } = {}) {
    const now = Date.now();
    const todayKey = toAdminLocalDateKey(now);
    const yesterdayDate = new Date(now);
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterdayKey = toAdminLocalDateKey(yesterdayDate);

    if (activeOrderDateFilter === 'today') {
      activeOrderDateKey = todayKey;
    } else if (activeOrderDateFilter === 'yesterday') {
      activeOrderDateKey = yesterdayKey;
    }

    if (ordersDateBar) {
      ordersDateBar.querySelectorAll('.orders-date-pill[data-date-mode]').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-date-mode') === activeOrderDateFilter);
      });
    }

    if (adminOrderDateInput) {
      adminOrderDateInput.max = todayKey;
      const targetVal = activeOrderDateFilter === 'all'
        ? ''
        : (activeOrderDateFilter === 'today'
          ? todayKey
          : (activeOrderDateFilter === 'yesterday' ? yesterdayKey : activeOrderDateKey));
      if (document.activeElement !== adminOrderDateInput && adminOrderDateInput.value !== targetVal) {
        adminOrderDateInput.value = targetVal;
      }
      adminOrderDateInput.classList.toggle('is-custom-date', activeOrderDateFilter === 'custom');
    }

    if (btnOrderDateNext) {
      const atOrPastToday = activeOrderDateFilter === 'today' ||
        activeOrderDateFilter === 'all' ||
        (activeOrderDateFilter === 'custom' && activeOrderDateKey >= todayKey);
      btnOrderDateNext.disabled = atOrPastToday;
    }

    if (adminOrderSortSelect && adminOrderSortSelect.value !== activeOrderSort) {
      adminOrderSortSelect.value = activeOrderSort;
    }

    if (ordersDateSummaryText) {
      if (isLoadingOlderHistoryForDate) {
        ordersDateSummaryText.textContent = 'Loading older history...';
        if (ordersDateSummaryPill) ordersDateSummaryPill.classList.add('is-loading');
      } else {
        if (ordersDateSummaryPill) ordersDateSummaryPill.classList.remove('is-loading');
        const bounds = getAdminOrderDateBounds(activeOrderDateFilter, activeOrderDateKey, now);
        const scopeLabel = activeOrderDateFilter === 'all'
          ? (dataService._hasLoadedFullOrderHistory ? 'All Loaded Dates' : 'Last 2 Days')
          : bounds.shortLabel;
        const countWord = dateTotalCount === 1 ? 'order' : 'orders';
        const revNum = Math.round(Number(dateTotalRevenue) || 0);
        ordersDateSummaryText.textContent = `${scopeLabel} • ${dateTotalCount} ${countWord} • ₹${revNum.toLocaleString('en-IN')}`;
      }
    }
  }

  function autoPromoteHistoricalEmptyAcceptedFilter() {
    if (activeOrderFilter !== 'accepted' || activeOrderDateFilter === 'today') return;
    const allOrders = dataService.getOrders();
    const visibleOrders = (Array.isArray(allOrders) ? allOrders.filter(Boolean) : [])
      .filter(o => o.status !== 'pending_payment' && isMainKitchenOrderVisible(o));
    const dateScoped = filterOrdersByAdminDate(visibleOrders, activeOrderDateFilter, activeOrderDateKey, Date.now());
    const hasAcceptedOrPending = dateScoped.some(o => o.status === 'accepted' || o.status === 'pending');
    if (dateScoped.length > 0 && !hasAcceptedOrPending) {
      activeOrderFilter = 'all';
      document.querySelectorAll('.orders-kpi-grid .kpi-card[data-filter]').forEach(c => {
        c.classList.toggle('active', c.getAttribute('data-filter') === 'all');
      });
      const btnAllOrdersEl = document.getElementById('btn-filter-all-orders');
      if (btnAllOrdersEl) btnAllOrdersEl.classList.add('active');
      if (ordersStatusTabs) {
        ordersStatusTabs.querySelectorAll('.order-filter-tab').forEach(t => {
          t.classList.toggle('active', t.getAttribute('data-filter') === 'all');
        });
      }
    }
  }

  function maybeAutoLoadHistoryForDate(mode, dateKey) {
    if (mode !== 'custom' && mode !== 'yesterday') return;
    if (dataService._hasLoadedFullOrderHistory || typeof dataService.loadOrderHistory !== 'function') return;
    if (isLoadingOlderHistoryForDate) return;
    const now = Date.now();
    const bounds = getAdminOrderDateBounds(mode, dateKey, now);
    // Live recent sync covers ~52 hours; auto-load full history when browsing older dates
    if (bounds.startMs < (now - 50 * 60 * 60 * 1000)) {
      isLoadingOlderHistoryForDate = true;
      syncOrderDateAndSortControlsUI();
      dataService.loadOrderHistory(true)
        .then(() => {
          if (dataService._hasLoadedFullOrderHistory) {
            const histBtn = document.getElementById('btn-load-older-orders');
            if (histBtn) {
              histBtn.disabled = true;
              histBtn.innerHTML = '<i class="fa-solid fa-check"></i> History Loaded';
            }
            autoPromoteHistoricalEmptyAcceptedFilter();
          } else {
            showToast('Could not reach server to load older history.', 'warning');
          }
        })
        .catch(() => {
          showToast('Could not load older history for this date.', 'warning');
        })
        .finally(() => {
          isLoadingOlderHistoryForDate = false;
          renderOrders();
          updateOrderBadges();
        });
    }
  }

  function setAdminOrderDateFilter(mode, customDateKey = '', { skipRender = false, skipAutoHistory = false } = {}) {
    const now = Date.now();
    const todayKey = toAdminLocalDateKey(now);
    const yestDate = new Date(now);
    yestDate.setDate(yestDate.getDate() - 1);
    const yesterdayKey = toAdminLocalDateKey(yestDate);

    let nextMode = ['today', 'yesterday', 'custom', 'all'].includes(mode) ? mode : 'today';
    let nextKey = String(customDateKey || '').trim();

    if (nextMode === 'custom') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(nextKey)) {
        nextMode = 'today';
        nextKey = todayKey;
      } else if (nextKey === todayKey) {
        nextMode = 'today';
      } else if (nextKey === yesterdayKey) {
        nextMode = 'yesterday';
      } else if (nextKey > todayKey) {
        nextMode = 'today';
        nextKey = todayKey;
      }
    } else if (nextMode === 'today') {
      nextKey = todayKey;
    } else if (nextMode === 'yesterday') {
      nextKey = yesterdayKey;
    } else {
      nextKey = '';
    }

    activeOrderDateFilter = nextMode;
    activeOrderDateKey = nextKey;
    adminOrdersPage = 1;

    if (activeOrderDateFilter !== 'today' && !skipRender) {
      autoPromoteHistoricalEmptyAcceptedFilter();
    }

    if (!skipAutoHistory) {
      maybeAutoLoadHistoryForDate(activeOrderDateFilter, activeOrderDateKey);
    }

    if (!skipRender) {
      renderOrders();
    } else {
      syncOrderDateAndSortControlsUI();
    }
  }

  function stepAdminOrderDate(deltaDays) {
    const nowDate = new Date();
    const todayKey = toAdminLocalDateKey(nowDate);
    if (activeOrderDateFilter === 'all') {
      setAdminOrderDateFilter(deltaDays < 0 ? 'yesterday' : 'today');
      return;
    }
    const yestDate = new Date(nowDate);
    yestDate.setDate(yestDate.getDate() - 1);
    const baseKey = activeOrderDateFilter === 'today'
      ? todayKey
      : (activeOrderDateFilter === 'yesterday'
        ? toAdminLocalDateKey(yestDate)
        : (activeOrderDateKey || todayKey));
    const [yyyy, mm, dd] = baseKey.split('-').map(Number);
    if (!yyyy || !mm || !dd) {
      setAdminOrderDateFilter('today');
      return;
    }
    const stepped = new Date(yyyy, mm - 1, dd + deltaDays);
    const nextKey = toAdminLocalDateKey(stepped);
    if (deltaDays > 0 && nextKey > todayKey) return;
    if (nextKey > todayKey) {
      setAdminOrderDateFilter('today');
      return;
    }
    setAdminOrderDateFilter('custom', nextKey);
  }

  function renderAdminOrdersEmptyState(allVisibleOrders, dateScopedOrders, matchesSearchFn) {
    if (!ordersEmptyTitle || !ordersEmptyDesc || !ordersEmptyActions) return;
    const now = Date.now();
    const bounds = getAdminOrderDateBounds(activeOrderDateFilter, activeOrderDateKey, now);
    const statusNames = {
      all: 'All',
      accepted: 'Accepted',
      cooking: 'Preparing',
      ready_for_pickup: 'Ready to Dispatch',
      on_the_way: 'Dispatched',
      delivered: 'Delivered',
      undelivered: 'Undelivered',
      cancelled: 'Cancelled'
    };
    const filterName = statusNames[activeOrderFilter] || 'Selected';
    const actionsHtml = [];

    if (isLoadingOlderHistoryForDate) {
      ordersEmptyTitle.textContent = `Loading Orders for ${bounds.label}...`;
      ordersEmptyDesc.textContent = 'Fetching older order history from the server. Please wait a moment.';
      ordersEmptyActions.innerHTML = '';
      ordersEmptyActions.style.display = 'none';
      return;
    }

    if (orderSearchQuery) {
      const q = String(orderSearchQuery).toLowerCase().trim();
      const crossMatches = allVisibleOrders.filter(o => matchesSearchFn(o, q)).length;
      ordersEmptyTitle.textContent = 'No Matching Orders Found';
      if (crossMatches > 0 && (activeOrderDateFilter !== 'all' || activeOrderFilter !== 'all')) {
        ordersEmptyDesc.textContent = `No matches for "${orderSearchQuery}" in ${bounds.shortLabel} (${filterName}), but ${crossMatches} match${crossMatches === 1 ? '' : 'es'} exist across all dates & statuses.`;
        actionsHtml.push(`<button type="button" class="btn-empty-reset-filter" data-empty-action="show-all-matches"><i class="fa-solid fa-magnifying-glass"></i> Show All Matches (${crossMatches})</button>`);
      } else {
        ordersEmptyDesc.textContent = `No orders matched "${orderSearchQuery}". Try another Order ID, customer name, or clear search.`;
      }
      actionsHtml.push(`<button type="button" class="btn-empty-reset-filter is-secondary" data-empty-action="clear-search"><i class="fa-solid fa-xmark"></i> Clear Search</button>`);
    } else if (activeOrderFilter !== 'all' && dateScopedOrders.length > 0) {
      ordersEmptyTitle.textContent = `No ${filterName} Orders • ${bounds.shortLabel}`;
      ordersEmptyDesc.textContent = `${dateScopedOrders.length} order${dateScopedOrders.length === 1 ? ' is' : 's are'} in other statuses for ${bounds.shortLabel}.`;
      actionsHtml.push(`<button type="button" class="btn-empty-reset-filter" data-empty-action="show-all-status"><i class="fa-solid fa-layer-group"></i> View All ${bounds.shortLabel} Orders (${dateScopedOrders.length})</button>`);
    } else if (activeOrderDateFilter === 'today') {
      ordersEmptyTitle.textContent = 'No Orders Today Yet';
      if (allVisibleOrders.length > 0) {
        ordersEmptyDesc.textContent = `Showing today's orders by default. ${allVisibleOrders.length} recent order${allVisibleOrders.length === 1 ? '' : 's'} are available in previous days.`;
        actionsHtml.push(`<button type="button" class="btn-empty-reset-filter" data-empty-action="show-yesterday"><i class="fa-solid fa-clock-rotate-left"></i> View Yesterday</button>`);
        actionsHtml.push(`<button type="button" class="btn-empty-reset-filter is-secondary" data-empty-action="show-all-dates">Show All Loaded (${allVisibleOrders.length})</button>`);
      } else {
        ordersEmptyDesc.textContent = 'Live customer orders placed on your storefront will appear here automatically in real time.';
      }
    } else {
      ordersEmptyTitle.textContent = `No Orders • ${bounds.label}`;
      ordersEmptyDesc.textContent = activeOrderDateFilter === 'all'
        ? 'No orders found in loaded history.'
        : `No orders were recorded on ${bounds.label}.`;
      actionsHtml.push(`<button type="button" class="btn-empty-reset-filter" data-empty-action="show-today"><i class="fa-solid fa-calendar-day"></i> Back to Today</button>`);
    }

    if (actionsHtml.length > 0) {
      ordersEmptyActions.innerHTML = actionsHtml.join('');
      ordersEmptyActions.style.display = 'flex';
      ordersEmptyActions.querySelectorAll('[data-empty-action]').forEach(btn => {
        btn.addEventListener('click', () => {
          const act = btn.getAttribute('data-empty-action');
          if (act === 'show-all-status') {
            setActiveOrderFilter('all');
          } else if (act === 'show-yesterday') {
            setAdminOrderDateFilter('yesterday', '', { skipRender: true });
            setActiveOrderFilter('all');
          } else if (act === 'show-all-dates') {
            setAdminOrderDateFilter('all', '', { skipRender: true });
            setActiveOrderFilter('all');
          } else if (act === 'show-today') {
            setAdminOrderDateFilter('today');
          } else if (act === 'show-all-matches') {
            setAdminOrderDateFilter('all', '', { skipRender: true, skipAutoHistory: true });
            setActiveOrderFilter('all');
          } else if (act === 'clear-search') {
            if (orderSearchInput) orderSearchInput.value = '';
            orderSearchQuery = '';
            const clearBtn = document.getElementById('btn-clear-admin-order-search');
            if (clearBtn) clearBtn.style.display = 'none';
            adminOrdersPage = 1;
            renderOrders();
          }
        });
      });
    } else {
      ordersEmptyActions.innerHTML = '';
      ordersEmptyActions.style.display = 'none';
    }
  }

  function setActiveOrderFilter(targetFilter) {
    activeOrderFilter = targetFilter || 'accepted';
    adminOrdersPage = 1;

    // Highlight matching KPI card
    document.querySelectorAll('.orders-kpi-grid .kpi-card[data-filter]').forEach(c => {
      c.classList.toggle('active', c.getAttribute('data-filter') === activeOrderFilter);
    });

    // Highlight All Orders pill button if filter is 'all'
    const btnAllOrders = document.getElementById('btn-filter-all-orders');
    if (btnAllOrders) {
      btnAllOrders.classList.toggle('active', activeOrderFilter === 'all');
    }

    // Keep tabs synced if present
    if (ordersStatusTabs) {
      ordersStatusTabs.querySelectorAll('.order-filter-tab').forEach(t => {
        t.classList.toggle('active', t.getAttribute('data-filter') === activeOrderFilter);
      });
    }

    renderOrders();
  }

  // Date selector controls (Today / Yesterday / All Dates + Date Input + Prev/Next)
  if (ordersDateBar) {
    ordersDateBar.querySelectorAll('.orders-date-pill[data-date-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-date-mode');
        if (mode) setAdminOrderDateFilter(mode);
      });
    });
  }
  if (adminOrderDateInput) {
    adminOrderDateInput.value = activeOrderDateKey;
    adminOrderDateInput.max = toAdminLocalDateKey(Date.now());
    const dateInputWrap = adminOrderDateInput.closest('.orders-date-input-wrap');
    if (dateInputWrap) {
      dateInputWrap.addEventListener('click', (e) => {
        if (e.target !== adminOrderDateInput && typeof adminOrderDateInput.showPicker === 'function') {
          try { adminOrderDateInput.showPicker(); } catch {}
        }
      });
    }
    adminOrderDateInput.addEventListener('change', () => {
      const picked = (adminOrderDateInput.value || '').trim();
      if (!picked) {
        setAdminOrderDateFilter('all');
      } else {
        setAdminOrderDateFilter('custom', picked);
      }
    });
  }
  if (btnOrderDatePrev) {
    btnOrderDatePrev.addEventListener('click', () => stepAdminOrderDate(-1));
  }
  if (btnOrderDateNext) {
    btnOrderDateNext.addEventListener('click', () => stepAdminOrderDate(1));
  }
  if (adminOrderSortSelect) {
    adminOrderSortSelect.value = activeOrderSort;
    adminOrderSortSelect.addEventListener('change', () => {
      activeOrderSort = adminOrderSortSelect.value || 'newest';
      adminOrdersPage = 1;
      renderOrders();
    });
  }

  // Interactive KPI Cards: Tap any KPI card (Accepted, Preparing, Ready, Dispatched, Delivered, Cancelled)
  document.querySelectorAll('.orders-kpi-grid .kpi-card[data-filter]').forEach(card => {
    card.addEventListener('click', () => {
      const targetFilter = card.getAttribute('data-filter');
      if (targetFilter) {
        setActiveOrderFilter(targetFilter);
      }
    });
  });

  // All Orders Pill Button
  const btnAllOrders = document.getElementById('btn-filter-all-orders');
  if (btnAllOrders) {
    btnAllOrders.addEventListener('click', () => {
      setActiveOrderFilter('all');
    });
  }

  // Order Filters with Auto-Center Scroll (for backward compatibility if tabs are present)
  if (ordersStatusTabs) {
    ordersStatusTabs.querySelectorAll('.order-filter-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        const target = tab.getAttribute('data-filter');
        setActiveOrderFilter(target);
      });
    });

    ordersStatusTabs.addEventListener('wheel', (e) => {
      if (e.deltaY !== 0 && ordersStatusTabs.scrollWidth > ordersStatusTabs.clientWidth) {
        e.preventDefault();
        ordersStatusTabs.scrollLeft += e.deltaY;
      }
    }, { passive: false });
  }

  const btnClearAdminOrderSearch = document.getElementById('btn-clear-admin-order-search');
  if (orderSearchInput) {
    const syncClearOrderSearchBtn = () => {
      if (btnClearAdminOrderSearch) {
        btnClearAdminOrderSearch.style.display = (orderSearchInput.value || '').length > 0 ? 'inline-flex' : 'none';
      }
    };
    orderSearchInput.addEventListener('input', (e) => {
      orderSearchQuery = (e.target.value || '').toLowerCase().trim();
      adminOrdersPage = 1;
      syncClearOrderSearchBtn();
      renderOrders();
    });
    if (btnClearAdminOrderSearch) {
      btnClearAdminOrderSearch.addEventListener('click', () => {
        orderSearchInput.value = '';
        orderSearchQuery = '';
        adminOrdersPage = 1;
        syncClearOrderSearchBtn();
        renderOrders();
        orderSearchInput.focus();
      });
    }
  }

  const refreshOrderButtons = document.querySelectorAll('#btn-refresh-orders, #btn-refresh-orders-pill, .btn-refresh-orders');
  if (refreshOrderButtons.length > 0) {
    refreshOrderButtons.forEach(btn => {
      if (btn.id === 'btn-load-older-orders') return;
      btn.addEventListener('click', async () => {
        refreshOrderButtons.forEach(b => {
          if (b.id !== 'btn-load-older-orders') b.classList.add('rotating');
        });
        try {
          const orderSyncPromise = (dataService._hasLoadedFullOrderHistory && typeof dataService.loadOrderHistory === 'function')
            ? dataService.loadOrderHistory(true)
            : dataService.syncOrdersFromSupabase(true);
          await Promise.allSettled([
            orderSyncPromise,
            dataService.syncCodBlocksFromSupabase ? dataService.syncCodBlocksFromSupabase(true) : Promise.resolve([])
          ]);
        } catch {}
        renderOrders();
        updateOrderBadges();
        refreshOrderButtons.forEach(b => b.classList.remove('rotating'));
        showToast('🔄 Orders updated!', 'info');
      });
    });
  }

  const btnLoadOlderOrders = document.getElementById('btn-load-older-orders');
  if (btnLoadOlderOrders) {
    btnLoadOlderOrders.addEventListener('click', async () => {
      if (typeof dataService.loadOrderHistory !== 'function') return;
      btnLoadOlderOrders.disabled = true;
      const origHtml = btnLoadOlderOrders.innerHTML;
      btnLoadOlderOrders.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Loading...';
      try {
        await dataService.loadOrderHistory(true);
        if (activeOrderDateFilter === 'today') {
          setAdminOrderDateFilter('all', '', { skipRender: true, skipAutoHistory: true });
        }
        autoPromoteHistoricalEmptyAcceptedFilter();
        renderOrders();
        updateOrderBadges();
        if (dataService._hasLoadedFullOrderHistory) {
          btnLoadOlderOrders.innerHTML = '<i class="fa-solid fa-check"></i> History Loaded';
          showToast(`📜 Loaded ${dataService.getOrders().length} orders (showing all loaded dates)`, 'success');
        } else {
          btnLoadOlderOrders.disabled = false;
          btnLoadOlderOrders.innerHTML = origHtml;
          showToast('Could not load older history from server right now.', 'warning');
        }
      } catch {
        btnLoadOlderOrders.disabled = false;
        btnLoadOlderOrders.innerHTML = origHtml;
        showToast('Could not load older history right now.', 'error');
      }
    });
  }

  // ========================================================
  // 4C. KITCHEN ORDER PERSISTENT BEEPING ALARM & STOP ENGINE
  // ========================================================
  let kitchenAlarmInterval = null;
  let isKitchenAlarmRinging = false;
  let ringingOrdersQueue = [];
  const originalDocTitle = document.title || 'Savera Paradise Admin Portal';

  // Alarm Banner DOM Elements
  const kitchenAlarmBanner = document.getElementById('kitchen-alarm-banner');
  const alarmBannerOrderId = document.getElementById('alarm-banner-order-id');
  const alarmBannerBagCode = document.getElementById('alarm-banner-bag-code');
  const alarmOrdersCountBadge = document.getElementById('alarm-orders-count-badge');
  const alarmBannerCustomer = document.getElementById('alarm-banner-customer');
  const alarmBannerTotal = document.getElementById('alarm-banner-total');
  const alarmBannerItems = document.getElementById('alarm-banner-items');

  function formatAlarmBannerItems(order) {
    if (order?.itemsSummary && String(order.itemsSummary).trim()) {
      return String(order.itemsSummary).trim();
    }
    if (Array.isArray(order?.items) && order.items.length > 0) {
      return order.items.map(it => `${parseInt(it.quantity, 10) || 1}x ${it.name || 'Item'}`).join(', ');
    }
    return 'Customer Meal Order';
  }

  function syncAlarmBannerFields(order) {
    if (!order) return;
    const rawBagCode = order.pickupCode || (order.id ? String(order.id).replace(/\D/g, '').slice(-4) : '');
    const bagCode = String(rawBagCode).replace(/^#/, '').trim();
    if (alarmBannerBagCode) {
      alarmBannerBagCode.textContent = bagCode ? `· Bag #${bagCode}` : '';
      alarmBannerBagCode.style.display = bagCode ? 'inline' : 'none';
    }
    if (alarmBannerCustomer) alarmBannerCustomer.textContent = order.customerName || 'Online Guest';
    const rawTotal = order.total !== undefined && order.total !== null ? String(order.total).trim() : '';
    const formattedTotal = !rawTotal ? '₹0' : (rawTotal.startsWith('₹') ? rawTotal : `₹${rawTotal}`);
    if (alarmBannerTotal) alarmBannerTotal.textContent = formattedTotal;
    if (alarmBannerItems) alarmBannerItems.textContent = formatAlarmBannerItems(order);
    if (alarmOrdersCountBadge) {
      if (ringingOrdersQueue.length > 1) {
        alarmOrdersCountBadge.style.display = 'inline-block';
        alarmOrdersCountBadge.textContent = `${ringingOrdersQueue.length} Orders`;
      } else {
        alarmOrdersCountBadge.style.display = 'none';
      }
    }
  }
  const btnStopAlarm = document.getElementById('btn-stop-alarm');
  const btnViewAlarmOrder = document.getElementById('btn-view-alarm-order');
  const btnAdminSoundTest = document.getElementById('btn-admin-sound-test');
  const soundPillText = document.getElementById('sound-pill-text');
  const soundPillIcon = document.getElementById('sound-pill-icon');
  const btnAdminAlarmToggle = document.getElementById('btn-admin-alarm-toggle');
  const alarmToggleIcon = document.getElementById('alarm-toggle-icon');
  const alarmToggleLabel = document.getElementById('alarm-toggle-label');

  function updateAlarmToggleUI() {
    const mode = getKitchenAlarmSoundMode();
    const alarmToggleDesc = document.getElementById('alarm-toggle-desc');
    const alarmToggleIconWrap = document.getElementById('alarm-toggle-icon-wrap');
    if (alarmToggleIcon) {
      if (mode === KITCHEN_ALARM_MODES.R2_CUSTOM) {
        alarmToggleIcon.className = 'fa-solid fa-music';
        if (btnAdminAlarmToggle) {
          btnAdminAlarmToggle.title = 'Current Kitchen Alarm: Funk Criminal (Custom R2 Track) - Click to revert to Classic Chime';
        }
        if (alarmToggleLabel) alarmToggleLabel.textContent = 'Alarm: Funk Criminal';
        if (alarmToggleDesc) alarmToggleDesc.textContent = 'Custom R2 audio (Click for Classic)';
        if (alarmToggleIconWrap) {
          alarmToggleIconWrap.className = 'adi-icon adi-purple';
        }
      } else {
        alarmToggleIcon.className = 'fa-solid fa-bell';
        if (btnAdminAlarmToggle) {
          btnAdminAlarmToggle.title = 'Current Kitchen Alarm: Classic Chime - Click to switch to Funk Criminal (R2)';
        }
        if (alarmToggleLabel) alarmToggleLabel.textContent = 'Alarm: Classic Chime';
        if (alarmToggleDesc) alarmToggleDesc.textContent = 'Classic chime (Click for Funk Criminal)';
        if (alarmToggleIconWrap) {
          alarmToggleIconWrap.className = 'adi-icon adi-amber';
        }
      }
    }
  }
  const initialSettings = dataService.getSettings();
  if (initialSettings && initialSettings.kitchenAlarmMode) {
    setKitchenAlarmSoundMode(initialSettings.kitchenAlarmMode);
  }
  updateAlarmToggleUI();
  try {
    if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setKitchenAlarmMode === 'function') {
      window.AndroidNative.setKitchenAlarmMode(getKitchenAlarmSoundMode());
    }
  } catch {}

  // Direct Dispatch Mode UI & Controls
  const btnAdminDirectDispatchToggle = document.getElementById('btn-admin-direct-dispatch-toggle');
  const directDispatchToggleLabel = document.getElementById('direct-dispatch-toggle-label');
  const directDispatchToggleDesc = document.getElementById('direct-dispatch-toggle-desc');
  const directDispatchIconWrap = document.getElementById('direct-dispatch-icon-wrap');
  const toggleDirectDispatch = document.getElementById('toggle-direct-dispatch');
  const dispatchModeBadge = document.getElementById('dispatch-mode-badge');
  const summaryDispatchMode = document.getElementById('summary-dispatch-mode');
  const summaryDispatchAlarm = document.getElementById('summary-dispatch-alarm');
  const dispatchToggleStatusIcon = document.getElementById('dispatch-toggle-status-icon');
  const dispatchToggleStatusLabel = document.getElementById('dispatch-toggle-status-label');
  const formDispatchWorkflow = document.getElementById('form-dispatch-workflow');

  function updateDirectDispatchUI() {
    const isDirect = dataService.isDirectDispatchOnPrep ? dataService.isDirectDispatchOnPrep() : Boolean(dataService.getSettings()?.directDispatchOnPrep === true);
    if (directDispatchToggleLabel) {
      directDispatchToggleLabel.textContent = isDirect ? 'Direct Dispatch: ON' : 'Direct Dispatch: OFF';
    }
    if (directDispatchToggleDesc) {
      directDispatchToggleDesc.textContent = isDirect ? 'Prep click marks Ready & alarms riders' : '2-Step: Prep -> Ready (Standard)';
    }
    if (directDispatchIconWrap) {
      directDispatchIconWrap.className = isDirect ? 'adi-icon adi-emerald' : 'adi-icon adi-amber';
    }
    if (btnAdminDirectDispatchToggle) {
      btnAdminDirectDispatchToggle.title = isDirect
        ? 'Direct Dispatch is ON (Prep marks Ready & alarms riders) - Click to switch to 2-step'
        : 'Direct Dispatch is OFF (2-Step Cooking -> Ready) - Click to enable Direct Dispatch';
    }
    if (toggleDirectDispatch) {
      toggleDirectDispatch.checked = isDirect;
    }
    if (dispatchModeBadge) {
      dispatchModeBadge.textContent = isDirect ? 'Direct Dispatch Active' : 'Two-Step Active';
      dispatchModeBadge.className = isDirect ? 'count-pill offer-status-pill' : 'count-pill offer-status-pill paused';
    }
    if (summaryDispatchMode) {
      summaryDispatchMode.textContent = isDirect ? 'Direct Ready to Dispatch' : 'Two-Stage (Preparing first)';
    }
    if (summaryDispatchAlarm) {
      summaryDispatchAlarm.textContent = isDirect ? 'Auto on Prep Click' : 'Manual on Pack & Ready';
    }
    if (dispatchToggleStatusIcon) {
      dispatchToggleStatusIcon.textContent = isDirect ? '⚡' : '⏳';
    }
    if (dispatchToggleStatusLabel) {
      dispatchToggleStatusLabel.textContent = isDirect ? 'Enabled (Skip Preparing Step)' : 'Disabled (Standard 2-Step)';
      dispatchToggleStatusLabel.style.color = isDirect ? 'var(--color-success, #16a34a)' : 'var(--color-text-muted, #64748b)';
    }
  }

  updateDirectDispatchUI();

  // Cash on Delivery (COD) Global Toggle UI & Controls
  const btnAdminCodToggle = document.getElementById('btn-admin-cod-toggle');
  const codToggleLabel = document.getElementById('cod-toggle-label');
  const codToggleDesc = document.getElementById('cod-toggle-desc');
  const codToggleIconWrap = document.getElementById('cod-toggle-icon-wrap');
  const codToggleIcon = document.getElementById('cod-toggle-icon');
  const toggleCodEnabled = document.getElementById('toggle-cod-enabled');
  const codModeBadge = document.getElementById('cod-mode-badge');
  const summaryCodStatus = document.getElementById('summary-cod-status');
  const summaryCodCheckout = document.getElementById('summary-cod-checkout');
  const codCardStatusIcon = document.getElementById('cod-card-status-icon');
  const codCardStatusLabel = document.getElementById('cod-card-status-label');
  const formCodControl = document.getElementById('form-cod-control');
  const adminCodDisabledBanner = document.getElementById('admin-cod-disabled-banner');
  const btnBannerEnableCod = document.getElementById('btn-banner-enable-cod');

  function updateCodControlUI() {
    const isCodOn = dataService.isCodEnabled
      ? dataService.isCodEnabled()
      : (dataService.getSettings()?.codEnabled !== false);
    if (codToggleLabel) {
      codToggleLabel.textContent = isCodOn ? 'Cash on Delivery: ON' : 'Cash on Delivery: OFF';
    }
    if (codToggleDesc) {
      codToggleDesc.textContent = isCodOn ? 'COD & Online UPI/Cards enabled' : 'Turned OFF — Online UPI/Cards only';
    }
    if (codToggleIconWrap) {
      codToggleIconWrap.className = isCodOn ? 'adi-icon adi-emerald' : 'adi-icon adi-rose';
    }
    if (codToggleIcon) {
      codToggleIcon.className = isCodOn ? 'fa-solid fa-money-bill-wave' : 'fa-solid fa-ban';
    }
    if (btnAdminCodToggle) {
      btnAdminCodToggle.title = isCodOn
        ? 'Cash on Delivery is ON — Click to turn OFF COD for all storefront orders'
        : 'Cash on Delivery is OFF (Online UPI/Cards only) — Click to turn COD back ON';
    }
    if (toggleCodEnabled) {
      toggleCodEnabled.checked = isCodOn;
    }
    if (codModeBadge) {
      codModeBadge.textContent = isCodOn ? 'COD Active' : 'COD Turned Off';
      codModeBadge.className = isCodOn ? 'count-pill offer-status-pill' : 'count-pill offer-status-pill paused';
      codModeBadge.style.background = isCodOn ? '' : '#FEE2E2';
      codModeBadge.style.color = isCodOn ? '' : '#991B1B';
    }
    if (summaryCodStatus) {
      summaryCodStatus.textContent = isCodOn ? 'Accepting COD' : 'Turned Off';
      summaryCodStatus.style.color = isCodOn ? '' : '#DC2626';
    }
    if (summaryCodCheckout) {
      summaryCodCheckout.textContent = isCodOn ? 'COD + Online UPI/Cards' : 'Online UPI/Cards Only';
    }
    if (codCardStatusIcon) {
      codCardStatusIcon.textContent = isCodOn ? '💵' : '🚫';
    }
    if (codCardStatusLabel) {
      codCardStatusLabel.textContent = isCodOn ? 'Enabled (COD & Online Active)' : 'Disabled (Online UPI/Cards Only)';
      codCardStatusLabel.style.color = isCodOn ? 'var(--color-success, #16a34a)' : '#DC2626';
    }
    if (adminCodDisabledBanner) {
      adminCodDisabledBanner.style.display = isCodOn ? 'none' : 'flex';
    }
  }

  updateCodControlUI();

  function updateReturnStockDailyUI() {
    const isEnabled = dataService.isReturnStockEveryDay
      ? dataService.isReturnStockEveryDay()
      : Boolean(dataService.getSettings()?.returnStockEveryDay === true);
    if (adminDailyRestockBar) {
      adminDailyRestockBar.classList.toggle('is-enabled', isEnabled);
    }
    if (btnAdminReturnStockDaily) {
      btnAdminReturnStockDaily.classList.toggle('is-enabled', isEnabled);
      btnAdminReturnStockDaily.setAttribute('aria-checked', isEnabled ? 'true' : 'false');
      btnAdminReturnStockDaily.title = isEnabled
        ? 'Return Stock Every Day is ON — Out-of-stock dishes return In Stock every day at 1:00 AM IST'
        : 'Return Stock Every Day is OFF — Out-of-stock dishes stay off until manually marked In Stock';
    }
    if (adminReturnStockPill) {
      adminReturnStockPill.textContent = isEnabled ? 'ON' : 'OFF';
    }
    if (adminReturnStockSub) {
      adminReturnStockSub.textContent = isEnabled
        ? 'ON — Any dish marked Out of Stock today automatically returns In Stock next day (1:00 AM IST)'
        : 'OFF — Out-of-stock dishes stay off until you manually turn them back On';
    }
  }

  updateReturnStockDailyUI();

  // Delegated to notificationService with DynamicsCompressor and volume safeguards
  function playKitchenChime() {
    try {
      playNotificationSound('kitchen_alarm');
    } catch (err) {
      console.warn('[KitchenAlarm] Chime error:', err);
    }
  }

  // ========================================================
  // PERSISTENT ALARM ACKNOWLEDGEMENT & DEDUPLICATION STORE
  // ========================================================
  const ACKNOWLEDGED_ALARMS_KEY = 'quickbite_acknowledged_alarms';

  function getAcknowledgedAlarms() {
    try {
      const stored = JSON.parse(localStorage.getItem(ACKNOWLEDGED_ALARMS_KEY) || '[]');
      const now = Date.now();
      // Keep acknowledged records for 24 hours
      const filtered = stored.filter(item => item && (now - Number(item.timestamp || 0) < 24 * 60 * 60 * 1000));
      return new Map(filtered.map(item => [item.id, Number(item.timestamp || 0)]));
    } catch {
      return new Map();
    }
  }

  function parseNativeAcknowledgedIds(rawInput) {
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

  function markAlarmAcknowledged(orderIds, syncToNative = true) {
    if (!orderIds) return;
    const ids = Array.isArray(orderIds) ? orderIds : [orderIds];
    const map = getAcknowledgedAlarms();
    const now = Date.now();
    ids.filter(Boolean).forEach(id => {
      const clean = String(id).trim();
      const bare = clean.replace(/^#/, '');
      if (!bare) return;
      map.set(clean, now);
      map.set(bare, now);
      map.set(`#${bare}`, now);
      if (syncToNative) {
        try {
          if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.acknowledgeOrderAlarm === 'function') {
            window.AndroidNative.acknowledgeOrderAlarm(clean);
          }
        } catch {}
      }
    });
    try {
      const list = Array.from(map.entries()).map(([id, timestamp]) => ({ id, timestamp }));
      localStorage.setItem(ACKNOWLEDGED_ALARMS_KEY, JSON.stringify(list));
    } catch {}
  }

  function syncNativeAcknowledgedKitchenAlarms(extraIds = null) {
    const nativeIds = parseNativeAcknowledgedIds(extraIds);
    if (nativeIds.length > 0) {
      markAlarmAcknowledged(nativeIds, false);
      const normSet = new Set(nativeIds.map(id => String(id).trim().replace(/^#/, '')));
      ringingOrdersQueue = ringingOrdersQueue.filter(o => o && !normSet.has(String(o.id || '').trim().replace(/^#/, '')));
    }
    if (isKitchenAlarmRinging) {
      let nativeStopped = false;
      try {
        if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.isAlarmRinging === 'function') {
          nativeStopped = !window.AndroidNative.isAlarmRinging();
        }
      } catch {}
      if (ringingOrdersQueue.length === 0 || nativeStopped) {
        stopKitchenAlarm(false);
      }
    }
    return nativeIds;
  }

  function isAlarmAcknowledged(orderId) {
    if (!orderId) return false;
    const clean = String(orderId).trim();
    const bare = clean.replace(/^#/, '');
    const map = getAcknowledgedAlarms();
    if (map.has(clean) || map.has(bare) || map.has(`#${bare}`)) {
      return true;
    }
    try {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.isOrderAlarmAcknowledged === 'function') {
        if (window.AndroidNative.isOrderAlarmAcknowledged(clean)) {
          markAlarmAcknowledged([clean], false);
          return true;
        }
      }
    } catch {}
    return false;
  }

  syncNativeAcknowledgedKitchenAlarms();

  function startKitchenAlarm(order) {
    if (soundTestTimeout) {
      clearTimeout(soundTestTimeout);
      soundTestTimeout = null;
    }
    clearNoRiderReminderTimersOnly();
    if (!order || !order.id) return;
    const cleanId = String(order.id).trim();

    // CRITICAL: NEVER ring alarm for orders that are already cooking or delivered
    if (order.status && order.status !== 'accepted' && order.status !== 'pending') {
      return;
    }
    // CRITICAL: If alarm was already acknowledged/stopped on another device or locally, do not ring
    if (isAlarmAcknowledged(cleanId) || order.alarmAcknowledged || order.alarmStoppedAt) {
      return;
    }
    // CRITICAL: Reject stale orders (>15 mins old) from triggering loud sirens on reconnect/refresh
    const orderAge = order.createdAt ? (Date.now() - parseTimestampMs(order.createdAt)) : 0;
    if (orderAge > 15 * 60 * 1000) {
      return;
    }

    const normIncomingId = String(order.id || '').trim().replace(/^#/, '');
    if (!ringingOrdersQueue.some(o => o && String(o.id || '').trim().replace(/^#/, '') === normIncomingId)) {
      ringingOrdersQueue.push(order);
    }

    isKitchenAlarmRinging = true;

    // Update banner UI details (always display front of FIFO queue to match btnViewAlarmOrder)
    const latestOrder = ringingOrdersQueue[0] || order || {};
    if (alarmBannerOrderId) {
      alarmBannerOrderId.dataset.orderId = latestOrder.id || '';
      alarmBannerOrderId.textContent = latestOrder.id || '#QB-NEW';
    }
    syncAlarmBannerFields(latestOrder);

    if (kitchenAlarmBanner) {
      kitchenAlarmBanner.style.display = 'block';
    }

    document.body.classList.add('kitchen-alarm-ringing');

    if (btnAdminSoundTest) {
      btnAdminSoundTest.classList.add('sounding');
    }
    if (soundPillText) {
      soundPillText.textContent = 'ALARM RINGING!';
    }
    if (soundPillIcon) {
      soundPillIcon.className = 'fa-solid fa-bell fa-shake';
    }

    // Flash browser tab title via centralized notificationService
    flashTabTitle(`🚨 NEW ORDER ${latestOrder.id || ''}!`);

    // Setup global callback to kill chime interval when custom music starts
    window._stopKitchenChimeFallback = () => {
      if (kitchenAlarmInterval) {
        clearInterval(kitchenAlarmInterval);
        kitchenAlarmInterval = null;
      }
    };

    const soundMode = getKitchenAlarmSoundMode();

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
        console.warn('[Admin] Native startAlarm failed:', e);
      }
    }

    // In native Android APK, OrderMonitorService handles the continuous native alarm loop
    // (playing R.raw.kitchen_alarm Funk Criminal or Procedural POS Chime without web autoplay barriers).
    // In standard Web/PWA browsers (or if native bridge failed to start ringing), run HTML5 Audio / WebAudio chime engine.
    if (!hasAndroidNative) {
      if (soundMode === KITCHEN_ALARM_MODES.CLASSIC_CHIME) {
        stopKitchenAlarmAudio();
        playKitchenChime();
        if (kitchenAlarmInterval) clearInterval(kitchenAlarmInterval);
        kitchenAlarmInterval = setInterval(() => {
          if (isKitchenAlarmRinging) {
            playKitchenChime();
          } else {
            clearInterval(kitchenAlarmInterval);
            kitchenAlarmInterval = null;
          }
        }, 1600);
      } else {
        // In Custom R2 Music mode: ensure chime interval is completely dead
        if (kitchenAlarmInterval) {
          clearInterval(kitchenAlarmInterval);
          kitchenAlarmInterval = null;
        }

        startKitchenAlarmAudio({
          onFallback: () => {
            // Only fall back to chime if custom music is paused/failed AND alarm is still ringing
            const audio = getKitchenAlarmAudio();
            if (isKitchenAlarmRinging && (!audio || audio.paused)) {
              playKitchenChime();
              if (kitchenAlarmInterval) clearInterval(kitchenAlarmInterval);
              kitchenAlarmInterval = setInterval(() => {
                if (isKitchenAlarmRinging) {
                  playKitchenChime();
                } else {
                  clearInterval(kitchenAlarmInterval);
                  kitchenAlarmInterval = null;
                }
              }, 1600);
            }
          }
        });
      }
    } else if (!nativeAlarmActive) {
      stopKitchenAlarmAudio();
      playKitchenChime();
      if (kitchenAlarmInterval) clearInterval(kitchenAlarmInterval);
      kitchenAlarmInterval = setInterval(() => {
        if (isKitchenAlarmRinging) {
          playKitchenChime();
        } else {
          clearInterval(kitchenAlarmInterval);
          kitchenAlarmInterval = null;
        }
      }, 1600);
    }
  }

  function refreshActiveKitchenAlarmAudio() {
    if (!isKitchenAlarmRinging) return;
    const soundMode = getKitchenAlarmSoundMode();
    const hasAndroidNative = typeof window !== 'undefined' && Boolean(window.AndroidNative);

    if (hasAndroidNative && typeof window.AndroidNative.startAlarm === 'function') {
      try {
        window.AndroidNative.startAlarm();
      } catch (e) {
        console.warn('[Admin] Native startAlarm refresh failed:', e);
      }
      return;
    }

    if (soundMode === KITCHEN_ALARM_MODES.CLASSIC_CHIME) {
      stopKitchenAlarmAudio();
      playKitchenChime();
      if (kitchenAlarmInterval) clearInterval(kitchenAlarmInterval);
      kitchenAlarmInterval = setInterval(() => {
        if (isKitchenAlarmRinging) {
          playKitchenChime();
        } else {
          clearInterval(kitchenAlarmInterval);
          kitchenAlarmInterval = null;
        }
      }, 1600);
    } else {
      if (kitchenAlarmInterval) {
        clearInterval(kitchenAlarmInterval);
        kitchenAlarmInterval = null;
      }
      startKitchenAlarmAudio({
        onFallback: () => {
          const audio = getKitchenAlarmAudio();
          if (isKitchenAlarmRinging && (!audio || audio.paused)) {
            playKitchenChime();
            if (kitchenAlarmInterval) clearInterval(kitchenAlarmInterval);
            kitchenAlarmInterval = setInterval(() => {
              if (isKitchenAlarmRinging) {
                playKitchenChime();
              } else {
                clearInterval(kitchenAlarmInterval);
                kitchenAlarmInterval = null;
              }
            }, 1600);
          }
        }
      });
    }
  }

  function stopKitchenAlarm(shouldBroadcast = true, extra = {}) {
    // Individual order progression: Acknowledge only specific order(s) and keep ringing if others remain in queue
    const partialIds = (extra && !extra.all)
      ? (extra.orderId
          ? [extra.orderId]
          : (extra.partial && Array.isArray(extra.orderIds) && extra.orderIds.length > 0 ? extra.orderIds : null))
      : null;

    if (partialIds && partialIds.length > 0) {
      const targetId = partialIds[0];
      markAlarmAcknowledged(partialIds);
      const normTargetId = String(targetId).replace(/^#/, '');
      const normPartialSet = new Set(partialIds.map(id => String(id || '').trim().replace(/^#/, '')).filter(Boolean));
      normPartialSet.add(normTargetId);
      ringingOrdersQueue = ringingOrdersQueue.filter(o => o && !normPartialSet.has(String(o.id || '').trim().replace(/^#/, '')));

      if (ringingOrdersQueue.length > 0) {
        const nextOrder = ringingOrdersQueue[0];
        if (alarmBannerOrderId) alarmBannerOrderId.textContent = nextOrder.id;
        if (alarmBannerOrderId && nextOrder) alarmBannerOrderId.dataset.orderId = nextOrder.id;
        syncAlarmBannerFields(nextOrder);
        if (shouldBroadcast && typeof dataService !== 'undefined' && dataService.broadcastStopAlarm) {
          try {
            dataService.broadcastStopAlarm({
              orderId: targetId,
              orderIds: partialIds,
              partial: true,
              timestamp: Date.now(),
              sourceDevice: 'admin_portal'
            });
          } catch {}
        }
        return; // Retain alarm loop active for remaining orders
      }
    }

    const wasRinging = isKitchenAlarmRinging || ringingOrdersQueue.length > 0;
    const orderIds = ringingOrdersQueue.map(o => o?.id).filter(Boolean);
    if (extra && extra.orderId && !orderIds.includes(extra.orderId)) {
      orderIds.push(extra.orderId);
    }
    if (extra && Array.isArray(extra.orderIds)) {
      extra.orderIds.forEach(id => {
        if (id && !orderIds.includes(id)) orderIds.push(id);
      });
    }
    const nativeAckIds = parseNativeAcknowledgedIds(extra?.nativeOrderIds);
    nativeAckIds.forEach(id => {
      if (id && !orderIds.includes(id)) orderIds.push(id);
    });
    if (orderIds.length === 0) {
      const allOrders = dataService.getOrders();
      allOrders.filter(o => ((o.status || 'accepted') === 'accepted' || o.status === 'pending')).forEach(o => {
        if (o && o.id && !orderIds.includes(o.id)) orderIds.push(o.id);
      });
    }

    // Persist to acknowledged alarms set so no future reload or sync can replay
    markAlarmAcknowledged(orderIds);

    stopKitchenAlarmAudio();
    isKitchenAlarmRinging = false;
    if (kitchenAlarmInterval) {
      clearInterval(kitchenAlarmInterval);
      kitchenAlarmInterval = null;
    }

    try {
      if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.stopAlarm === 'function') {
        window.AndroidNative.stopAlarm();
      }
    } catch {}

    stopFlashingTabTitle();
    ringingOrdersQueue = [];

    if (kitchenAlarmBanner) {
      kitchenAlarmBanner.style.display = 'none';
    }

    document.body.classList.remove('kitchen-alarm-ringing');

    if (btnAdminSoundTest) {
      btnAdminSoundTest.classList.remove('sounding');
    }
    if (soundPillText) {
      soundPillText.textContent = 'Test Kitchen Alarm';
    }
    if (soundPillIcon) {
      soundPillIcon.className = 'fa-solid fa-volume-high';
    }

    if (shouldBroadcast) {
      // Broadcast to all other devices & tabs over Supabase Realtime WebSocket and BroadcastChannel
      try {
        if (typeof dataService !== 'undefined' && dataService.broadcastStopAlarm) {
          dataService.broadcastStopAlarm({
            orderIds,
            timestamp: Date.now(),
            sourceDevice: 'admin_portal'
          });
        }
      } catch (err) {
        console.warn('[KitchenAlarm] Broadcast stop failed:', err);
      }
      showToast('🛑 Kitchen alarm stopped. Synced to all devices!', 'info');
    } else {
      if (wasRinging) {
        showToast('🛑 Kitchen alarm silenced (acknowledged from another device).', 'info');
      }
    }
  }

  if (typeof window !== 'undefined') {
    window.__syncNativeAcknowledgedAlarms = function (nativeIds) {
      syncNativeAcknowledgedKitchenAlarms(nativeIds);
    };
    window.__stopKitchenAlarmFromNative = function () {
      syncNativeAcknowledgedKitchenAlarms(arguments[0]);
      stopKitchenAlarm(true);
    };
  }

  // Stop Alarm Button Event Listener
  if (btnStopAlarm) {
    btnStopAlarm.addEventListener('click', (e) => {
      e.stopPropagation();
      stopKitchenAlarm(true);
    });
  }

  // View Order Button Event Listener
  if (btnViewAlarmOrder) {
    btnViewAlarmOrder.addEventListener('click', (e) => {
      e.stopPropagation();
      const displayedId = alarmBannerOrderId ? alarmBannerOrderId.textContent.trim() : null;
      const rawBannerId = alarmBannerOrderId ? (alarmBannerOrderId.dataset.orderId || displayedId) : null;
      const normDisplayedId = (rawBannerId || displayedId) ? String(rawBannerId || displayedId).trim().replace(/^#/, '') : null;
      const targetOrder = (normDisplayedId && ringingOrdersQueue.find(o => o && String(o.id || '').trim().replace(/^#/, '') === normDisplayedId)) || ringingOrdersQueue[0] || ringingOrdersQueue[ringingOrdersQueue.length - 1];
      const targetId = targetOrder?.id || rawBannerId || displayedId;
      stopKitchenAlarm(true, { orderId: targetId });
      if (activeOrderDateFilter !== 'today') {
        setAdminOrderDateFilter('today', '', { skipRender: true, skipAutoHistory: true });
      }
      switchView('view-orders');
      if (targetId) {
        setTimeout(() => {
          openOrderManageModal(targetId);
        }, 120);
      }
    });
  }

  // Keyboard shortcut: Pressing Escape or Spacebar anywhere in Admin stops active alarm
  window.addEventListener('keydown', (e) => {
    if (isKitchenAlarmRinging && (e.key === 'Escape' || e.code === 'Space')) {
      const activeEl = document.activeElement;
      const isInput = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT');
      if (!isInput) {
        e.preventDefault();
        e.stopImmediatePropagation();
        stopKitchenAlarm(true);
      }
    }
  }, true);

  let soundTestTimeout = null;

  // Header sound test button
  if (btnAdminSoundTest) {
    btnAdminSoundTest.addEventListener('click', async () => {
      if (isKitchenAlarmRinging) {
        stopKitchenAlarm(true);
      } else {
        const ctx = getAudioContext();
        if (ctx && ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
        if (getSystemNotificationPermission() === 'default') {
          await requestSystemNotificationPermission();
        } else if (getSystemNotificationPermission() === 'denied') {
          showToast('🔕 Notification alerts are blocked! Enable notifications in app settings so kitchen alarms work reliably.', 'warning');
          if (typeof window !== 'undefined' && window.AndroidNative) {
            await requestSystemNotificationPermission();
          }
        }

        const mode = getKitchenAlarmSoundMode();
        const hasAndroidNative = typeof window !== 'undefined' && Boolean(window.AndroidNative);

        if (hasAndroidNative && typeof window.AndroidNative.startAlarm === 'function') {
          if (soundTestTimeout) {
            clearTimeout(soundTestTimeout);
            soundTestTimeout = null;
            if (typeof window.AndroidNative.stopAlarm === 'function') {
              window.AndroidNative.stopAlarm();
            }
            showToast('⏹️ Audio test stopped.', 'info');
            return;
          }
          window.AndroidNative.startAlarm();
          const modeName = mode === KITCHEN_ALARM_MODES.R2_CUSTOM ? 'Funk Criminal' : 'Classic Chime';
          showToast(`🎵 Testing native ${modeName} alarm (5s)... Tap bell again to stop.`, 'success');
          soundTestTimeout = setTimeout(() => {
            if (!isKitchenAlarmRinging && typeof window.AndroidNative.stopAlarm === 'function') {
              window.AndroidNative.stopAlarm();
            }
            soundTestTimeout = null;
          }, 5000);
        } else if (mode === KITCHEN_ALARM_MODES.R2_CUSTOM) {
          if (soundTestTimeout) {
            clearTimeout(soundTestTimeout);
            soundTestTimeout = null;
            stopKitchenAlarmAudio();
            showToast('⏹️ Audio test stopped.', 'info');
            return;
          }
          if (kitchenAlarmInterval) {
            clearInterval(kitchenAlarmInterval);
            kitchenAlarmInterval = null;
          }
          await startKitchenAlarmAudio();
          showToast('🎵 Testing Funk Criminal alarm (5s)... Tap bell again to stop.', 'success');
          soundTestTimeout = setTimeout(() => {
            if (!isKitchenAlarmRinging) {
              stopKitchenAlarmAudio();
            }
            soundTestTimeout = null;
          }, 5000);
        } else {
          stopKitchenAlarmAudio();
          playNotificationSound('new_order');
          showToast('🔊 Classic kitchen order chime tested! Volume & notifications active.', 'success');
        }

        sendSystemNotification({
          title: '🍗 Kitchen Alert System Active',
          body: 'Savera Paradise Admin Portal is connected and ready for live orders.',
          tag: 'admin-test-alert',
          soundType: 'silent'
        });
      }
    });
  }

  // Header alarm sound mode toggle (Custom R2 vs Classic Chime)
  if (btnAdminAlarmToggle) {
    btnAdminAlarmToggle.addEventListener('click', async () => {
      if (!(await ensureLiveSettingsSyncedForSave())) return;
      if (soundTestTimeout) {
        clearTimeout(soundTestTimeout);
        soundTestTimeout = null;
        stopKitchenAlarmAudio();
        if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.stopAlarm === 'function') {
          window.AndroidNative.stopAlarm();
        }
      }
      const newMode = toggleKitchenAlarmSoundMode();
      updateAlarmToggleUI();
      refreshActiveKitchenAlarmAudio();
      if (newMode === KITCHEN_ALARM_MODES.R2_CUSTOM) {
        showToast('🎵 Kitchen Alarm set to: Funk Criminal (Custom R2 Track)', 'success');
      } else {
        stopKitchenAlarmAudio();
        showToast('🔔 Kitchen Alarm reverted to: Classic POS Chime', 'info');
      }

      const prevMode = (newMode === KITCHEN_ALARM_MODES.R2_CUSTOM) ? KITCHEN_ALARM_MODES.CLASSIC_CHIME : KITCHEN_ALARM_MODES.R2_CUSTOM;
      const curSettings = { ...(dataService.getSettings() || {}) };
      try {
        const res = await dataService.patchSettings({ kitchenAlarmMode: newMode });
        assertCloudSettingsSynced(res);
      } catch (err) {
        console.warn('[Admin] Failed to persist kitchenAlarmMode to cloud settings:', err);
        const rollbackSettings = { ...curSettings, kitchenAlarmMode: curSettings.kitchenAlarmMode || prevMode };
        dataService.settingsCache = rollbackSettings;
        localStorage.setItem('quickbite_settings', JSON.stringify(rollbackSettings));
        setKitchenAlarmSoundMode(curSettings.kitchenAlarmMode || prevMode);
        updateAlarmToggleUI();
        refreshActiveKitchenAlarmAudio();
        showToast(`⚠️ Could not save alarm mode to cloud: ${err?.message || 'Check connection'}`, 'error');
      }
    });
  }

  // Direct Dispatch Mode Toggle Controller
  let isSavingDirectDispatch = false;
  async function toggleDirectDispatchMode(forcedVal = null) {
    if (isSavingDirectDispatch) return;
    const current = dataService.isDirectDispatchOnPrep ? dataService.isDirectDispatchOnPrep() : Boolean(dataService.getSettings()?.directDispatchOnPrep === true);
    const newVal = (forcedVal !== null) ? Boolean(forcedVal) : !current;
    if (forcedVal !== null && newVal === current) {
      updateDirectDispatchUI();
      return;
    }

    isSavingDirectDispatch = true;
    try {
      if (!(await ensureLiveSettingsSyncedForSave())) {
        if (toggleDirectDispatch) toggleDirectDispatch.checked = current;
        updateDirectDispatchUI();
        return;
      }

      const prevSettings = { ...(dataService.getSettings() || {}) };
      const prevDirectFlag = dataService._directDispatchOnPrep;
      const curSettings = { ...prevSettings, directDispatchOnPrep: newVal };
      dataService.settingsCache = curSettings;
      if (typeof dataService.setDirectDispatchOnPrep === 'function') {
        dataService._directDispatchOnPrep = newVal;
      }
      localStorage.setItem('quickbite_settings', JSON.stringify(curSettings));

      updateDirectDispatchUI();
      renderOrders(); // Re-render order cards so button actions (Start Preparing vs Ready to Dispatch) update immediately

      try {
        const res = await dataService.patchSettings({ directDispatchOnPrep: newVal });
        assertCloudSettingsSynced(res);
        if (newVal) {
          showToast('⚡ Direct Dispatch Enabled: Prep click marks orders Ready & alarms riders immediately!', 'success');
        } else {
          showToast('⏳ Two-Step Mode Enabled: Orders will move to Preparing first before Ready.', 'info');
        }
      } catch (err) {
        console.warn('[Admin] Failed to persist directDispatchOnPrep to cloud settings:', err);
        dataService.settingsCache = prevSettings;
        dataService._directDispatchOnPrep = prevDirectFlag !== undefined ? prevDirectFlag : Boolean(prevSettings.directDispatchOnPrep === true);
        try {
          localStorage.setItem('quickbite_settings', JSON.stringify(prevSettings));
        } catch (_) {}
        updateDirectDispatchUI();
        renderOrders();
        showToast(`⚠️ Could not sync Direct Dispatch Mode to cloud: ${err?.message || 'Check connection'}`, 'error');
      }
    } finally {
      isSavingDirectDispatch = false;
    }
  }

  if (btnAdminDirectDispatchToggle) {
    btnAdminDirectDispatchToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleDirectDispatchMode();
    });
  }

  // Daily Auto-Restock Toggle Controller
  let isSavingReturnStockDaily = false;
  async function toggleReturnStockEveryDay(forcedVal = null) {
    if (isSavingReturnStockDaily) return;
    const current = dataService.isReturnStockEveryDay
      ? dataService.isReturnStockEveryDay()
      : Boolean(dataService.getSettings()?.returnStockEveryDay === true);
    const newVal = (forcedVal !== null) ? Boolean(forcedVal) : !current;
    if (forcedVal !== null && newVal === current) {
      updateReturnStockDailyUI();
      return;
    }

    isSavingReturnStockDaily = true;
    if (btnAdminReturnStockDaily) btnAdminReturnStockDaily.disabled = true;

    try {
      if (!(await ensureLiveSettingsSyncedForSave())) {
        updateReturnStockDailyUI();
        return;
      }
      const prevSettings = { ...(dataService.getSettings() || {}) };
      try {
        const savePromise = typeof dataService.setReturnStockEveryDay === 'function'
          ? dataService.setReturnStockEveryDay(newVal)
          : dataService.patchSettings({ returnStockEveryDay: newVal });

        updateReturnStockDailyUI();
        renderCategories();
        if (typeof renderGlobalDishes === 'function') renderGlobalDishes();
        if (typeof renderCategoryDishes === 'function') renderCategoryDishes();

        const res = await savePromise;
        assertCloudSettingsSynced(res);
        showToast(
          newVal
            ? '🔄 Return Stock Every Day ON: Out-of-stock items will automatically return In Stock tomorrow (1:00 AM IST).'
            : '⏸️ Return Stock Every Day OFF: Out-of-stock items will stay off until turned back In Stock.',
          newVal ? 'success' : 'info'
        );
      } catch (err) {
        console.warn('[Admin] Failed to persist returnStockEveryDay to cloud settings:', err);
        dataService.settingsCache = prevSettings;
        try {
          localStorage.setItem('quickbite_settings', JSON.stringify(prevSettings));
        } catch (_) {}
        if (typeof dataService.refreshDishesEffectiveStock === 'function') {
          dataService.refreshDishesEffectiveStock(prevSettings);
        }
        updateReturnStockDailyUI();
        renderCategories();
        if (typeof renderGlobalDishes === 'function') renderGlobalDishes();
        if (typeof renderCategoryDishes === 'function') renderCategoryDishes();
        showToast(`⚠️ Could not save Return Stock Every Day setting: ${err?.message || 'Check connection'}`, 'error');
      }
    } finally {
      isSavingReturnStockDaily = false;
      if (btnAdminReturnStockDaily) btnAdminReturnStockDaily.disabled = false;
    }
  }

  if (btnAdminReturnStockDaily) {
    btnAdminReturnStockDaily.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleReturnStockEveryDay();
    });
  }

  if (toggleDirectDispatch) {
    toggleDirectDispatch.addEventListener('change', () => {
      toggleDirectDispatchMode(toggleDirectDispatch.checked);
    });
  }

  if (formDispatchWorkflow) {
    formDispatchWorkflow.addEventListener('submit', (e) => {
      e.preventDefault();
      const isChecked = toggleDirectDispatch ? toggleDirectDispatch.checked : true;
      toggleDirectDispatchMode(isChecked);
      document.querySelector('.btn-close-hours-panel[data-target="hours-card-dispatch"]')?.click();
    });
  }

  // Cash on Delivery (COD) Global Toggle Controller
  let isSavingGlobalCod = false;
  const btnSaveCodMode = document.getElementById('btn-save-cod-mode');
  async function toggleGlobalCodMode(forcedVal = null, { notifyIfUnchanged = false } = {}) {
    if (isSavingGlobalCod) {
      updateCodControlUI();
      return;
    }
    const current = dataService.isCodEnabled
      ? dataService.isCodEnabled()
      : (dataService.getSettings()?.codEnabled !== false);
    const newVal = (forcedVal !== null) ? Boolean(forcedVal) : !current;
    if (forcedVal !== null && newVal === current) {
      updateCodControlUI();
      if (notifyIfUnchanged) {
        showToast(
          newVal
            ? '💵 Cash on Delivery (COD) is ON.'
            : '🚫 Cash on Delivery (COD) is OFF (Online UPI/Cards only).',
          'success'
        );
      }
      return;
    }

    isSavingGlobalCod = true;
    if (btnAdminCodToggle) btnAdminCodToggle.disabled = true;
    if (btnBannerEnableCod) btnBannerEnableCod.disabled = true;
    if (toggleCodEnabled) toggleCodEnabled.disabled = true;
    if (btnSaveCodMode) btnSaveCodMode.disabled = true;

    try {
      if (!(await ensureLiveSettingsSyncedForSave())) {
        if (toggleCodEnabled) toggleCodEnabled.checked = current;
        updateCodControlUI();
        return;
      }
      const prevSettings = { ...(dataService.getSettings() || {}) };
      const curSettings = { ...prevSettings, codEnabled: newVal };
      dataService.settingsCache = curSettings;
      try {
        localStorage.setItem('quickbite_settings', JSON.stringify(curSettings));
      } catch (_) {}

      updateCodControlUI();

      try {
        const res = typeof dataService.setCodEnabled === 'function'
          ? await dataService.setCodEnabled(newVal)
          : await dataService.patchSettings({ codEnabled: newVal });
        assertCloudSettingsSynced(res);
        if (newVal) {
          showToast('💵 Cash on Delivery (COD) turned ON: Customers can now pay via COD or Online.', 'success');
        } else {
          showToast('🚫 Cash on Delivery (COD) turned OFF: Customers can only pay Online (UPI/Cards).', 'warning');
        }
      } catch (err) {
        console.warn('[Admin] Failed to persist codEnabled to cloud settings:', err);
        dataService.settingsCache = prevSettings;
        try {
          localStorage.setItem('quickbite_settings', JSON.stringify(prevSettings));
        } catch (_) {}
        updateCodControlUI();
        showToast(`⚠️ Could not sync COD setting to cloud: ${err?.message || 'Check connection'}`, 'error');
      }
    } finally {
      isSavingGlobalCod = false;
      if (btnAdminCodToggle) btnAdminCodToggle.disabled = false;
      if (btnBannerEnableCod) btnBannerEnableCod.disabled = false;
      if (toggleCodEnabled) toggleCodEnabled.disabled = false;
      if (btnSaveCodMode) btnSaveCodMode.disabled = false;
    }
  }

  if (btnAdminCodToggle) {
    btnAdminCodToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleGlobalCodMode();
    });
  }

  if (btnBannerEnableCod) {
    btnBannerEnableCod.addEventListener('click', () => {
      toggleGlobalCodMode(true);
    });
  }

  if (toggleCodEnabled) {
    toggleCodEnabled.addEventListener('change', () => {
      toggleGlobalCodMode(toggleCodEnabled.checked);
    });
  }

  if (formCodControl) {
    formCodControl.addEventListener('submit', (e) => {
      e.preventDefault();
      const isChecked = toggleCodEnabled ? toggleCodEnabled.checked : true;
      toggleGlobalCodMode(isChecked, { notifyIfUnchanged: true });
      document.querySelector('.btn-close-hours-panel[data-target="hours-card-cod"]')?.click();
    });
  }

  // Kitchen Theme Switcher (Pearl Glass default <-> Dim Black Glassmorphic Backlit)
  const KITCHEN_THEME_STORAGE_KEY = 'savera_kitchen_theme';
  const btnAdminThemeToggle = document.getElementById('btn-admin-theme-toggle');
  const themeToggleIconWrap = document.getElementById('theme-toggle-icon-wrap');
  const themeToggleIcon = document.getElementById('theme-toggle-icon');
  const themeToggleLabel = document.getElementById('theme-toggle-label');
  const themeToggleDesc = document.getElementById('theme-toggle-desc');

  function getSavedKitchenTheme() {
    try {
      return localStorage.getItem(KITCHEN_THEME_STORAGE_KEY) === 'dim-black' ? 'dim-black' : 'pearl';
    } catch {
      return document.documentElement?.dataset?.kitchenTheme === 'dim-black' ? 'dim-black' : 'pearl';
    }
  }

  function applyKitchenTheme(themeName) {
    const isDimBlack = themeName === 'dim-black';
    if (isDimBlack) {
      document.documentElement.dataset.kitchenTheme = 'dim-black';
    } else {
      delete document.documentElement.dataset.kitchenTheme;
    }
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute('content', isDimBlack ? '#06070B' : '#F5F0E7');
    }
    try {
      localStorage.setItem(KITCHEN_THEME_STORAGE_KEY, isDimBlack ? 'dim-black' : 'pearl');
    } catch {}
    updateKitchenThemeUI(isDimBlack ? 'dim-black' : 'pearl');
  }

  function updateKitchenThemeUI(explicitTheme) {
    const activeTheme = explicitTheme || getSavedKitchenTheme();
    const isDimBlack = activeTheme === 'dim-black';
    if (themeToggleIcon) {
      themeToggleIcon.className = isDimBlack ? 'fa-solid fa-moon' : 'fa-solid fa-sun';
    }
    if (themeToggleIconWrap) {
      themeToggleIconWrap.className = isDimBlack ? 'adi-icon adi-purple' : 'adi-icon adi-amber';
    }
    if (themeToggleLabel) {
      themeToggleLabel.textContent = isDimBlack ? 'Theme: Dim Black' : 'Theme: Pearl Glass';
    }
    if (themeToggleDesc) {
      themeToggleDesc.textContent = isDimBlack ? 'Tap for Pearl Glass' : 'Tap for Dim Black Glass';
    }
    if (btnAdminThemeToggle) {
      btnAdminThemeToggle.setAttribute('aria-pressed', isDimBlack ? 'true' : 'false');
      btnAdminThemeToggle.title = isDimBlack
        ? 'Dim Black Glass active — Click to switch to Pearl Glass'
        : 'Pearl Glass active — Click to switch to Dim Black Glass';
    }
  }

  function toggleKitchenTheme() {
    const nextTheme = getSavedKitchenTheme() === 'dim-black' ? 'pearl' : 'dim-black';
    applyKitchenTheme(nextTheme);
    showToast(
      nextTheme === 'dim-black'
        ? '🌙 Kitchen Theme: Dim Black Glass active'
        : '☀️ Kitchen Theme: Pearl Glass active',
      'info'
    );
  }

  applyKitchenTheme(getSavedKitchenTheme());

  if (btnAdminThemeToggle) {
    btnAdminThemeToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleKitchenTheme();
    });
  }

  window.addEventListener('storage', (e) => {
    if (e.key === KITCHEN_THEME_STORAGE_KEY) {
      applyKitchenTheme(e.newValue === 'dim-black' ? 'dim-black' : 'pearl');
    }
  });

  // Unlock audio on any user gesture across the admin portal (persists across gestures for iPad/tablet longevity)
  const unlockAudioOnGesture = () => {
    const ctx = getAudioContext();
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    const audio = getKitchenAlarmAudio();
    if (audio) {
      if (isKitchenAlarmRinging && getKitchenAlarmSoundMode() === KITCHEN_ALARM_MODES.R2_CUSTOM) {
        if (kitchenAlarmInterval) {
          clearInterval(kitchenAlarmInterval);
          kitchenAlarmInterval = null;
        }
        if (audio.paused) {
          audio.play().catch(() => {});
        }
      }
    }
  };
  window.addEventListener('pointerdown', unlockAudioOnGesture, { passive: true });
  window.addEventListener('keydown', unlockAudioOnGesture, { passive: true });
  window.addEventListener('touchstart', unlockAudioOnGesture, { passive: true });
  window.addEventListener('touchend', unlockAudioOnGesture, { passive: true });
  window.addEventListener('click', unlockAudioOnGesture, { passive: true });

  // Known order IDs set initialized at startup (only pre-seed unacknowledged fresh orders if session is already active, or pre-seed non-ringable orders)
  const knownOrderIds = new Set();
  const existingOrders = dataService.getOrders();
  if (Array.isArray(existingOrders)) {
    const nowInit = Date.now();
    existingOrders.forEach(o => {
      if (!o || !o.id) return;
      const isFreshUnack = ((o.status || 'accepted') === 'accepted' || o.status === 'pending') &&
        !o.alarmAcknowledged &&
        !o.alarmStoppedAt &&
        !isAlarmAcknowledged(o.id) &&
        (!o.createdAt || (nowInit - parseTimestampMs(o.createdAt) < 15 * 60 * 1000));
      if (!isFreshUnack || isStaffSessionActive('admin') || isStaffSessionActive('owner')) {
        knownOrderIds.add(o.id);
      }
    });
  }

  const recentAlertedOrderIds = new Map();

  function handleIncomingOrderAlert(orderData) {
    if (!orderData || !orderData.id) return;
    const cleanId = String(orderData.id).trim();
    const now = Date.now();

    // 1. Only ring alarm and push notifications if admin or owner session is actively unlocked!
    // Do NOT add fresh unacknowledged orders to knownOrderIds while locked so they ring upon PIN unlock.
    // Native APK Exception: In the dedicated Kitchen Android APK (window.AndroidNative), allow alarm alerting
    // even while locked so the counter tablet never sits in a foreground dead zone without alarming!
    if (!isStaffSessionActive('admin') && !isStaffSessionActive('owner')) {
      const isNativeApk = typeof window !== 'undefined' && Boolean(window.AndroidNative);
      if (!isNativeApk) {
        renderOrders();
        updateOrderBadges();
        return;
      }
    }

    knownOrderIds.add(orderData.id);
    knownOrderIds.add(cleanId);

    // 2. Deduplicate rapid duplicate events across storage, customEvent, and BroadcastChannel
    const lastAlerted = recentAlertedOrderIds.get(cleanId) || 0;
    if (now - lastAlerted < 5000) {
      return;
    }
    recentAlertedOrderIds.set(cleanId, now);

    // 3. Reject stale orders (>15 mins old) from ringing kitchen siren on reconnect/refresh
    const orderAge = orderData.createdAt ? (now - parseTimestampMs(orderData.createdAt)) : 0;
    if (orderAge > 15 * 60 * 1000) {
      renderOrders();
      updateOrderBadges();
      return;
    }

    // 4. CRITICAL: NEVER ring alarm or notify as a new order if it was already cooking or delivered elsewhere!
    if (orderData.status && orderData.status !== 'accepted' && orderData.status !== 'pending') {
      return;
    }

    // 5. CRITICAL: If alarm was already acknowledged/stopped locally or remotely, do not ring!
    if (isAlarmAcknowledged(cleanId) || orderData.alarmAcknowledged || orderData.alarmStoppedAt) {
      renderOrders();
      updateOrderBadges();
      return;
    }

    // 5b. Silence Main Kitchen on outside-only orders (Outside Corner tablet handles its own siren)
    if (!isMainKitchenOrderVisible(orderData)) {
      renderOrders();
      updateOrderBadges();
      return;
    }

    startKitchenAlarm(orderData);

    // Desktop Push Notification
    const dispId = formatDisplayOrderId(orderData.id, orderData.pickupCode);
    sendSystemNotification({
      title: `🚨 Savera Paradise Kitchen: New Order ${dispId}!`,
      body: `${orderData.customerName || 'Customer'} • ${orderData.itemsSummary || 'Food order'} (Total: ${orderData.total || ''})`,
      tag: `admin-order-${orderData.id}`,
      soundType: getKitchenAlarmSoundMode() === KITCHEN_ALARM_MODES.R2_CUSTOM ? 'custom_r2' : 'kitchen_alarm',
      data: { orderId: orderData.id, url: '/admin.html' },
      onClick: () => {
        switchView('view-orders');
      }
    });
    flashTabTitle(`🚨 NEW ORDER ${dispId}!`);
    showToast(`🔔 New incoming order ${dispId} received! (${orderData.customerName || 'Guest'} - ${orderData.total || ''})`, 'success');

    renderOrders();
    updateOrderBadges();
  }

  const ADMIN_ALERTED_STATUSES_KEY = 'quickbite_admin_alerted_statuses';

  function getAdminAlertedMap() {
    try {
      const raw = localStorage.getItem(ADMIN_ALERTED_STATUSES_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function markAdminAlerted(orderId, status) {
    if (!orderId || !status) return;
    try {
      const map = getAdminAlertedMap();
      map[`${orderId}_${status}`] = Date.now();
      const now = Date.now();
      const entries = Object.entries(map).filter(([, ts]) => now - Number(ts || 0) < 7 * 24 * 60 * 60 * 1000);
      localStorage.setItem(ADMIN_ALERTED_STATUSES_KEY, JSON.stringify(Object.fromEntries(entries.slice(-200))));
    } catch {}
  }

  function hasAdminBeenAlerted(orderId, status) {
    if (!orderId || !status) return false;
    try {
      const map = getAdminAlertedMap();
      return Boolean(map[`${orderId}_${status}`]);
    } catch {
      return false;
    }
  }

  // Pre-seed any existing completed orders as alerted on admin startup
  try {
    const initOrders = dataService.getOrders();
    if (Array.isArray(initOrders)) {
      initOrders.forEach(o => {
        if (o && o.id && (o.status === 'delivered' || o.status === 'cancelled' || o.status === 'undelivered')) {
          markAdminAlerted(o.id, o.status);
        }
      });
    }
  } catch {}

  const recentAdminStatusSyncs = new Map();

  function handleAdminOrderStatusSync(payload) {
    if (!payload) return;

    const orderId = payload.orderId || payload.order?.id;
    const status = payload.status || payload.order?.status;
    if (!orderId || !status) return;

    const normOrderId = String(orderId).replace(/^#/, '');
    const allOrders = dataService.getOrders();
    const order = payload.order || allOrders.find(o => String(o.id || '').replace(/^#/, '') === normOrderId);
    const isPaidFlag = Boolean(order?.isPaidOnline || order?.is_paid_online || String(order?.paymentStatus || order?.payment_status || '').toLowerCase() === 'paid');

    // Deduplicate identical status+payment transitions across channels within 3 seconds
    const syncKey = `${normOrderId}:${status}:${isPaidFlag ? 1 : 0}`;
    const now = Date.now();
    const lastSync = recentAdminStatusSyncs.get(syncKey) || 0;
    if (now - lastSync < 3000) {
      return;
    }
    recentAdminStatusSyncs.set(syncKey, now);

    if (order && !isMainKitchenOrderVisible(order)) return;
    const customer = order?.customerName || payload.customerName || 'Customer';

    // If order was in the ringing queue but has now been moved to cooking or beyond, dismiss it
    if (status !== 'accepted' && status !== 'pending') {
      const ringIdx = ringingOrdersQueue.findIndex(o => o && String(o.id || '').replace(/^#/, '') === normOrderId);
      if (ringIdx !== -1) {
        ringingOrdersQueue.splice(ringIdx, 1);
        if (ringingOrdersQueue.length === 0 && isKitchenAlarmRinging) {
          stopKitchenAlarm(false);
        } else if (ringingOrdersQueue.length > 0 && isKitchenAlarmRinging) {
          const nextOrder = ringingOrdersQueue[0];
          if (alarmBannerOrderId) alarmBannerOrderId.textContent = nextOrder.id;
          if (alarmBannerOrderId && nextOrder) alarmBannerOrderId.dataset.orderId = nextOrder.id;
          syncAlarmBannerFields(nextOrder);
        }
      }
    }

    // If order manage modal is open for this order, update modal live
    if (modalOrderBackdrop && modalOrderBackdrop.classList.contains('open') && orderEditId && String(orderEditId.value || '').replace(/^#/, '') === normOrderId && order) {
      updateModalStatusUI(order);
    }

    // Prevent alerting admin about actions admin themselves performed in this panel
    if (payload.source === 'admin') {
      renderOrders();
      updateOrderBadges();
      return;
    }

    // 1. Stale Order Age Guard: If order is older than 20 minutes and status is delivered or cancelled,
    // NEVER alert it to the admin tab on reconnect, refresh, or tab restore!
    const orderAgeMs = order?.createdAt ? (Date.now() - parseTimestampMs(order.createdAt)) : 0;
    if ((status === 'delivered' || status === 'cancelled' || status === 'undelivered') && orderAgeMs > 20 * 60 * 1000) {
      markAdminAlerted(orderId, status);
      renderOrders();
      updateOrderBadges();
      return;
    }

    // 2. Status Transition Guard: If previous status matches current status, handle corner rejections & payment updates cleanly
    if (payload.prevStatus && payload.prevStatus === status) {
      const rejectedSlots = order ? getOrderRejectedCornerSlots(order) : [];
      if (rejectedSlots.length > 0) {
        for (const rSlot of rejectedSlots) {
          const alertKey = `corner_rejected:${rSlot.key}`;
          if (!hasAdminBeenAlerted(orderId, alertKey)) {
            markAdminAlerted(orderId, alertKey);
            playNotificationSound('new_order');
            const dispIdRej = formatDisplayOrderId(orderId);
            showToast(`⚠️ Corner Rejected (${rSlot.cornerName}): Order ${dispIdRej} (${rSlot.reason}) — Cancel & Refund!`, 'error');
          }
        }
      }
      if (payload.paymentUpdated && isPaidFlag && !hasAdminBeenAlerted(orderId, 'paid_online')) {
        markAdminAlerted(orderId, 'paid_online');
        const dispIdPaid = formatDisplayOrderId(orderId);
        showToast(`💳 Payment Received: Order ${dispIdPaid} paid online mid-delivery! (${customer})`, 'success');
      }
      renderOrders();
      updateOrderBadges();
      return;
    }

    // 3. Persistent Deduplication Guard: Check if admin was ALREADY alerted for this status
    if (hasAdminBeenAlerted(orderId, status)) {
      renderOrders();
      updateOrderBadges();
      return;
    }

    // Mark as alerted in persistent localStorage BEFORE triggering UI alert
    markAdminAlerted(orderId, status);
    const dispId = formatDisplayOrderId(orderId);

    if (status === 'on_the_way') {
      playNotificationSound('on_the_way');
      showToast(`🛵 Rider Dispatched: Order ${dispId} is out for delivery! (${customer})`, 'info');
      sendSystemNotification({
        title: `🛵 Order ${dispId} Out for Delivery!`,
        body: `Rider has picked up order for ${customer}. En route now.`,
        tag: `admin-dispatched-${orderId}`
      });
      flashTabTitle(`🛵 DISPATCHED: ${dispId}`);
    } else if (status === 'delivered') {
      playNotificationSound('delivered');
      showToast(`🎉 Order ${dispId} marked DELIVERED by Rider! (${customer})`, 'success');
      sendSystemNotification({
        title: `🎉 Order ${dispId} Delivered!`,
        body: `Order for ${customer} has been delivered successfully.`,
        tag: `admin-delivered-${orderId}`
      });
      flashTabTitle(`🎉 DELIVERED: ${dispId}`);
    } else if (status === 'undelivered') {
      playNotificationSound('cancelled');
      const undelivReason = String(payload.order?.undeliveredReason || payload.order?.cancellationReason || payload.undeliveredReason || payload.cancellationReason || '').trim();
      const shortCause = undelivReason.toLowerCase().includes('refused') ? 'Customer refused parcel' : 'Customer unreachable';
      showToast(`⚠️ Order ${dispId} marked UNDELIVERED by Rider: ${shortCause}. Returning to kitchen.`, 'error');
      sendSystemNotification({
        title: `⚠️ Order ${dispId} Returning to Kitchen!`,
        body: `${shortCause} at doorstep. Rider returning parcel to counter.`,
        tag: `admin-undelivered-${orderId}`
      });
      flashTabTitle(`⚠️ UNDELIVERED: ${dispId}`);
    } else if (status === 'cancelled') {
      playNotificationSound('cancelled');
      const actorLabel = payload.source === 'customer' || payload.actor === 'customer' ? 'Customer' : 'Staff';
      showToast(`❌ Order ${orderId} was CANCELLED by ${actorLabel}! (${customer})`, 'error');
      sendSystemNotification({
        title: `❌ Order ${dispId} Cancelled!`,
        body: `Order for ${customer} has been cancelled. Do not prepare.`,
        tag: `admin-cancelled-${orderId}`
      });
      flashTabTitle(`❌ CANCELLED: ${dispId}`);
    }

    renderOrders();
    updateOrderBadges();
  }

  function scanAndDetectNewOrders() {
    const normalizeId = (id) => String(id || '').trim().replace(/^#/, '');
    const latestList = dataService.getOrders();

    // 1. Prune ringingOrdersQueue if any order moved past accepted/pending, was acknowledged, or was removed
    if (ringingOrdersQueue.length > 0) {
      let queueChanged = false;
      for (let i = ringingOrdersQueue.length - 1; i >= 0; i--) {
        const queued = ringingOrdersQueue[i];
        const qNorm = normalizeId(queued?.id);
        const liveOrd = latestList.find(o => o && normalizeId(o.id) === qNorm);
        const liveStatus = liveOrd?.status || 'accepted';
        if (
          !liveOrd ||
          (liveStatus !== 'accepted' && liveStatus !== 'pending') ||
          liveOrd.alarmAcknowledged ||
          liveOrd.alarmStoppedAt ||
          isAlarmAcknowledged(liveOrd.id)
        ) {
          ringingOrdersQueue.splice(i, 1);
          queueChanged = true;
        }
      }
      if (ringingOrdersQueue.length === 0 && isKitchenAlarmRinging) {
        stopKitchenAlarm(false);
      } else if (queueChanged && ringingOrdersQueue.length > 0 && isKitchenAlarmRinging) {
        const nextOrder = ringingOrdersQueue[0];
        if (alarmBannerOrderId) alarmBannerOrderId.textContent = nextOrder.id;
        if (alarmBannerOrderId && nextOrder) alarmBannerOrderId.dataset.orderId = nextOrder.id;
        syncAlarmBannerFields(nextOrder);
      }
    }

    const isNativeApk = typeof window !== 'undefined' && Boolean(window.AndroidNative);
    const sessionUnlocked = isStaffSessionActive('admin') || isStaffSessionActive('owner') || isNativeApk;
    const newArrivals = latestList.filter(o => o && o.id && !knownOrderIds.has(o.id) && !knownOrderIds.has(String(o.id).trim()));
    if (newArrivals.length > 0) {
      const now = Date.now();
      newArrivals.forEach(o => {
        const isFreshActive = ((o.status || 'accepted') === 'accepted' || o.status === 'pending') &&
          !o.alarmAcknowledged &&
          !o.alarmStoppedAt &&
          !isAlarmAcknowledged(o.id) &&
          (!o.createdAt || (now - parseTimestampMs(o.createdAt) < 15 * 60 * 1000));
        if (sessionUnlocked || !isFreshActive) {
          knownOrderIds.add(o.id);
          knownOrderIds.add(String(o.id).trim());
        }
      });

      // Trigger kitchen alarm for newly arrived orders that are NOT yet acknowledged and < 15 mins old
      const freshAcceptedList = newArrivals.filter(o =>
        isMainKitchenOrderVisible(o) &&
        ((o.status || 'accepted') === 'accepted' || o.status === 'pending') &&
        !o.alarmAcknowledged &&
        !o.alarmStoppedAt &&
        !isAlarmAcknowledged(o.id) &&
        (!o.createdAt || (now - parseTimestampMs(o.createdAt) < 15 * 60 * 1000))
      );
      if (freshAcceptedList.length > 0 && sessionUnlocked) {
        freshAcceptedList.forEach(freshAccepted => {
          const normId = String(freshAccepted.id).trim();
          const lastAlert = recentAlertedOrderIds.get(normId) || 0;
          if (sessionUnlocked && (now - lastAlert >= 5000)) {
            recentAlertedOrderIds.set(normId, now);
            startKitchenAlarm(freshAccepted);

            const freshDispId = formatDisplayOrderId(freshAccepted.id, freshAccepted.pickupCode);
            sendSystemNotification({
              title: `🚨 Savera Paradise Kitchen: New Order ${freshDispId}! `,
              body: `${freshAccepted.customerName || 'Customer'} • ${freshAccepted.itemsSummary || 'Food order'} (Total: ${freshAccepted.total || ''})`,
              tag: `admin-order-${freshAccepted.id}`,
              soundType: getKitchenAlarmSoundMode() === KITCHEN_ALARM_MODES.R2_CUSTOM ? 'custom_r2' : 'kitchen_alarm'
            });
            flashTabTitle(`🚨 NEW ORDER ${freshDispId}!`);
          }
        });
      }

      renderOrders();
      updateOrderBadges();
    }
  }

  // Simulated Test Order Generator (Simulates customer order placement with full alarm)
  async function generateTestOrder() {
    const rawDishes = dataService.getDishes();
    const mainMenuDishes = getMainMenuDishes(rawDishes);
    const dishes = mainMenuDishes.length > 0 ? mainMenuDishes : rawDishes;
    const availableDishes = dishes.filter(d => d.inStock !== false);
    const list = availableDishes.length > 0 ? availableDishes : dishes;
    const randomDish1 = list[Math.floor(Math.random() * list.length)] || { name: 'Signature Double Burger', price: 12.99 };
    const randomDish2 = list[Math.floor(Math.random() * list.length)] || { name: 'Crispy Golden Fries', price: 5.99 };

    const total = randomDish1.price + randomDish2.price;
    const randomNum = Math.floor(1000 + Math.random() * 9000);
    const newOrderId = `#QB-${randomNum}`;

    const names = ['Liam Walker', 'Olivia Diaz', 'Noah Bennett', 'Emma Watson', 'James Anderson'];
    const addresses = ['712 Hilltop St, Unit 4', '180 Ocean Ave', '95 Cedar Blvd', '302 Pine St, Apt 2B'];

    const newOrder = {
      id: newOrderId,
      createdAt: Date.now(),
      customerName: names[Math.floor(Math.random() * names.length)],
      deliveryAddress: addresses[Math.floor(Math.random() * addresses.length)],
      stepIndex: 0,
      status: 'accepted',
      statusLabel: 'Accepted',
      eta: '25 - 35 Minutes',
      isDemo: true,
      bypassClosedCheck: true,
      bypassGeofenceCheck: true,
      itemsSummary: `1x ${randomDish1.name}, 1x ${randomDish2.name}`,
      items: [
        { name: randomDish1.name, quantity: 1, price: randomDish1.price },
        { name: randomDish2.name, quantity: 1, price: randomDish2.price }
      ],
      total: `₹${Math.round(total)}`
    };

    knownOrderIds.add(newOrderId);
    await dataService.addOrder(newOrder);
    renderOrders();
  }

  if (btnCreateOrderDemo) btnCreateOrderDemo.addEventListener('click', generateTestOrder);
  if (btnMockOrderHeader) btnMockOrderHeader.addEventListener('click', generateTestOrder);
  if (btnEmptyMakeOrder) btnEmptyMakeOrder.addEventListener('click', generateTestOrder);

  // Listen for storage events across tabs (Sync customer order placement with admin in real time)
  window.addEventListener('storage', (e) => {
    if (e.key === 'quickbite_alarm_stopped_sync' && e.newValue) {
      try {
        const payload = JSON.parse(e.newValue);
        stopKitchenAlarm(false, payload);
      } catch {
        stopKitchenAlarm(false);
      }
    }
    if (e.key === 'quickbite_latest_incoming_order' && e.newValue) {
      try {
        const orderData = JSON.parse(e.newValue);
        handleIncomingOrderAlert(orderData);
      } catch {}
    }
    if (e.key === 'quickbite_order_status_sync' && e.newValue) {
      try {
        const payload = JSON.parse(e.newValue);
        handleAdminOrderStatusSync(payload);
      } catch {}
    }
    if (e.key === 'quickbite_orders' || e.key === 'quickbite_orders_sync_ping') {
      scanAndDetectNewOrders();
      renderOrders();
      updateOrderBadges();
    }
    if (e.key === 'quickbite_categories') {
      if (activeReorderDrag) {
        pendingDeferredMenuRender = true;
      } else {
        renderCategories();
      }
    }
    if (e.key === 'quickbite_dishes') {
      if (activeReorderDrag) {
        pendingDeferredMenuRender = true;
      } else {
        renderDishes();
      }
    }
    if (e.key === 'quickbite_settings' || e.key === 'quickbite_settings_sync') {
      renderHoursAndRush();
      renderOffers();
      renderDeliveryOptions();
      updateRushUI();
      const st = dataService.getSettings();
      if (st && st.kitchenAlarmMode) {
        setKitchenAlarmSoundMode(st.kitchenAlarmMode);
        updateAlarmToggleUI();
        refreshActiveKitchenAlarmAudio();
      }
      updateDirectDispatchUI();
      if (typeof updateCodControlUI === 'function') updateCodControlUI();
      if (typeof updateReturnStockDailyUI === 'function') updateReturnStockDailyUI();
    }
  });

  // Custom event listener within same window
  window.addEventListener('quickbite_data_changed', (e) => {
    if (e.detail?.type === 'settings') {
      const st = e.detail?.settings || dataService.getSettings();
      if (st && st.kitchenAlarmMode) {
        setKitchenAlarmSoundMode(st.kitchenAlarmMode);
        updateAlarmToggleUI();
        refreshActiveKitchenAlarmAudio();
      }
      updateDirectDispatchUI();
      if (typeof updateCodControlUI === 'function') updateCodControlUI();
      if (typeof updateReturnStockDailyUI === 'function') updateReturnStockDailyUI();
    }
    if (e.detail?.type === 'kitchen_alarm') {
      if (e.detail?.action === 'stop_alarm') {
        stopKitchenAlarm(false, e.detail);
      }
    }
    if (e.detail?.type === 'orders') {
      if (e.detail?.action === 'new_order' && e.detail.order) {
        handleIncomingOrderAlert(e.detail.order);
      } else if (e.detail?.action === 'status_updated') {
        handleAdminOrderStatusSync(e.detail);
      } else {
        scanAndDetectNewOrders();
      }
      renderOrders();
      updateOrderBadges();
    }
    if (e.detail?.type === 'riders' || e.detail?.type === 'cash_settled' || e.detail?.type === 'rider_session' || e.detail?.type === 'rider_duty_updated') {
      renderOrders();
      renderAdminRidersFleet();
    }
    if (e.detail?.type === 'categories') {
      if (activeReorderDrag) {
        pendingDeferredMenuRender = true;
      } else {
        renderCategories();
      }
    }
    if (e.detail?.type === 'dishes') {
      if (activeReorderDrag) {
        pendingDeferredMenuRender = true;
      } else {
        renderDishes();
      }
    }
    if (e.detail?.type === 'corners' || e.detail?.type === 'corner_pricing') {
      if (typeof populateCornerSelects === 'function') populateCornerSelects();
      if (typeof renderCorners === 'function') renderCorners();
    }
    if (e.detail?.type === 'cod_blocks') {
      renderOrders();
      const openOrderId = orderEditId ? orderEditId.value : null;
      if (modalOrderBackdrop && modalOrderBackdrop.classList.contains('open') && openOrderId) {
        const norm = (v) => String(v || '').trim().replace(/^#/, '');
        const openOrder = (dataService.getOrderById ? dataService.getOrderById(openOrderId) : null)
          || dataService.getOrders().find(o => o && norm(o.id) === norm(openOrderId));
        if (openOrder) updateModalCodActionsUI(openOrder);
      }
    }
    if (e.detail?.type === 'settings') {
      renderHoursAndRush();
      renderOffers();
      renderDeliveryOptions();
      updateRushUI();
    }
    updateOrderBadges();
  });

// Cross-tab sync handled via DataService quickbite_data_changed event listener and storage triggers

  // ========================================================
  // 5. TOAST NOTIFICATION ENGINE (Clean FoodBliz Bottom Toast)
  // ========================================================
  const recentKitchenToasts = new Map();

  function showToast(message, type = 'info', opts = {}) {
    const rawMsg = String(message || '').trim();
    if (!rawMsg) return null;

    const now = Date.now();
    const dedupeKey = `${type}:${rawMsg}`;
    if (now - (recentKitchenToasts.get(dedupeKey) || 0) < 1500) {
      return null;
    }
    recentKitchenToasts.set(dedupeKey, now);
    setTimeout(() => recentKitchenToasts.delete(dedupeKey), 3000);

    const container = opts.container || toastContainer || document.getElementById('toast-container');
    if (!container) return null;

    container.querySelectorAll('.kitchen-toast').forEach((existing) => existing.remove());

    const toast = document.createElement('div');
    toast.className = `kitchen-toast kitchen-toast-${type}`;
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');

    const msgSpan = document.createElement('span');
    msgSpan.className = 'kitchen-toast-msg';
    msgSpan.textContent = rawMsg;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'kitchen-toast-close';
    closeBtn.setAttribute('aria-label', 'Dismiss');
    closeBtn.textContent = '×';

    toast.appendChild(msgSpan);
    toast.appendChild(closeBtn);
    container.appendChild(toast);

    let dismissed = false;
    let timer = null;
    const dismiss = () => {
      if (dismissed) return;
      dismissed = true;
      clearTimeout(timer);
      toast.classList.remove('is-visible');
      setTimeout(() => {
        if (toast.parentNode) toast.remove();
      }, 220);
    };

    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      dismiss();
    });

    requestAnimationFrame(() => {
      toast.classList.add('is-visible');
    });

    const duration = typeof opts === 'number' ? opts : (opts?.duration || 3200);
    timer = setTimeout(dismiss, duration);
    toast.addEventListener('mouseenter', () => clearTimeout(timer));
    toast.addEventListener('mouseleave', () => {
      if (dismissed) return;
      clearTimeout(timer);
      timer = setTimeout(dismiss, 1600);
    });

    return toast;
  }
  window.showToast = showToast;

  // ========================================================
  // 6. STORE TIMINGS & KITCHEN RUSH CONTROL
  // ========================================================
  const adminStoreStatusPill = document.getElementById('admin-store-status-pill');
  const headerStatusDot = document.getElementById('header-status-dot');
  const headerStatusText = document.getElementById('header-status-text');
  const adminLiveRushChip = document.getElementById('admin-live-rush-chip');
  const rushStatusDot = document.getElementById('rush-status-dot');
  const rushStatusChipText = document.getElementById('rush-status-chip-text');
  const rushModeBadge = document.getElementById('rush-mode-badge');

  // Rush Active Box elements
  const rushActiveStateBox = document.getElementById('rush-active-state-box');
  const rushActiveReason = document.getElementById('rush-active-reason');
  const rushTimerMin = document.getElementById('rush-timer-min');
  const rushTimerSec = document.getElementById('rush-timer-sec');
  const btnExtendRush10 = document.getElementById('btn-extend-rush-10');
  const btnResumeOrders = document.getElementById('btn-resume-orders');

  // Rush Setter Box elements
  const rushSetterBox = document.getElementById('rush-setter-box');
  const rushSliderVal = document.getElementById('rush-slider-val');
  const btnPauseTargetMins = document.getElementById('btn-pause-target-mins');
  const rushRangeSlider = document.getElementById('rush-range-slider');
  const rushPresetBtns = document.querySelectorAll('.rush-preset-btn');
  const rushReasonInput = document.getElementById('rush-reason-input');
  const btnTriggerRush = document.getElementById('btn-trigger-rush');

  // Operating Hours Form
  const formStoreHours = document.getElementById('form-store-hours');
  const formKitchenPrep = document.getElementById('form-kitchen-prep');
  const inputPrepMinMins = document.getElementById('input-prep-min-mins');
  const inputPrepMaxMins = document.getElementById('input-prep-max-mins');
  const kitchenPrepLivePreview = document.getElementById('kitchen-prep-live-preview');
  const prepTimePresets = document.querySelectorAll('.btn-prep-preset');
  const inputOpenTime = document.getElementById('input-open-time');
  const inputCloseTime = document.getElementById('input-close-time');
  const inputRestaurantPhone = document.getElementById('input-restaurant-phone');
  const inputStatusNotice = document.getElementById('input-status-notice');
  const inputStoreOpen = document.getElementById('input-store-open');
  const inputStoreClosedReason = document.getElementById('input-store-closed-reason');
  const groupStoreClosedReason = document.getElementById('group-store-closed-reason');
  const storeOpenStatusIcon = document.getElementById('store-open-status-icon');
  const storeOpenStatusLabel = document.getElementById('store-open-status-label');

  // Auto-sync customer status notice text with Opening & Closing times
  function syncStatusNoticeWithTimes() {
    if (!inputStatusNotice) return;
    const currentVal = inputStatusNotice.value.trim();
    if (!currentVal || /^Open Now(\s*[:–-].*)?$/i.test(currentVal)) {
      const oT = inputOpenTime?.value?.trim() || '11:00 AM';
      const cT = inputCloseTime?.value?.trim() || '11:00 PM';
      inputStatusNotice.value = `Open Now: ${oT} – ${cT} • Delivery & Pickup`;
    }
  }
  inputOpenTime?.addEventListener('input', () => {
    syncStatusNoticeWithTimes();
    if (typeof syncHoursSummaryChips === 'function') syncHoursSummaryChips();
  });
  inputCloseTime?.addEventListener('input', () => {
    syncStatusNoticeWithTimes();
    if (typeof syncHoursSummaryChips === 'function') syncHoursSummaryChips();
  });
  inputRestaurantPhone?.addEventListener('input', () => {
    if (typeof syncHoursSummaryChips === 'function') syncHoursSummaryChips();
  });
  inputStoreOpen?.addEventListener('change', () => {
    if (typeof syncHoursSummaryChips === 'function') syncHoursSummaryChips();
  });

  // Operating Hours Preset Click Handlers
  document.querySelectorAll('.btn-time-quick-open').forEach(btn => {
    btn.addEventListener('click', () => {
      const t = btn.getAttribute('data-time');
      if (inputOpenTime && t) {
        inputOpenTime.value = t;
        inputOpenTime.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
  });

  document.querySelectorAll('.btn-time-quick-close').forEach(btn => {
    btn.addEventListener('click', () => {
      const t = btn.getAttribute('data-time');
      if (inputCloseTime && t) {
        inputCloseTime.value = t;
        inputCloseTime.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
  });

  function updateStoreOpenToggleUI(isOpen) {
    if (storeOpenStatusIcon) storeOpenStatusIcon.textContent = isOpen ? '🟢' : '🌙';
    if (storeOpenStatusLabel) {
      storeOpenStatusLabel.textContent = isOpen ? 'Store Open (Accepting Orders)' : 'Store Closed (Orders Blocked)';
      storeOpenStatusLabel.style.color = isOpen ? 'var(--color-success, #16a34a)' : '#ef4444';
    }
    if (groupStoreClosedReason) {
      groupStoreClosedReason.style.display = isOpen ? 'none' : 'block';
    }
    if (typeof syncHoursSummaryChips === 'function') {
      syncHoursSummaryChips();
    }
  }

  if (inputStoreOpen) {
    inputStoreOpen.addEventListener('change', () => {
      updateStoreOpenToggleUI(inputStoreOpen.checked);
    });
  }

  function syncKitchenPrepPreview(settingsOverride = null) {
    const rawSettings = settingsOverride || dataService.getSettings();
    const minRaw = inputPrepMinMins && inputPrepMinMins.value !== '' ? Number(inputPrepMinMins.value) : rawSettings.kitchenPrepMinMins;
    const maxRaw = inputPrepMaxMins && inputPrepMaxMins.value !== '' ? Number(inputPrepMaxMins.value) : rawSettings.kitchenPrepMaxMins;
    const prep = getKitchenPrepTimeRange({ kitchenPrepMinMins: minRaw, kitchenPrepMaxMins: maxRaw });

    prepTimePresets.forEach(btn => {
      const pMin = Number(btn.getAttribute('data-min'));
      const pMax = Number(btn.getAttribute('data-max'));
      btn.classList.toggle('active', pMin === prep.minMins && pMax === prep.maxMins);
    });

    if (kitchenPrepLivePreview) {
      const sampleEta = computeEstimatedDeliveryEta({ durationMins: 6 }, {
        kitchenPrepMinMins: prep.minMins,
        kitchenPrepMaxMins: prep.maxMins
      });
      kitchenPrepLivePreview.textContent = `${prep.shortLabel} prep + ~6 mins ride = ${sampleEta.shortLabel} total ETA`;
    }

    const summaryPrepRange = document.getElementById('summary-prep-range');
    const summaryPrepEta = document.getElementById('summary-prep-eta');
    const prepTimeBadge = document.getElementById('prep-time-status-badge');
    const capLabel = (prep.minMins === 0 && prep.maxMins === 0)
      ? '⚡ Instant'
      : (prep.minMins === prep.maxMins ? `${prep.minMins} Mins` : `${prep.minMins}–${prep.maxMins} Mins`);
    if (summaryPrepRange) summaryPrepRange.textContent = capLabel;
    if (summaryPrepEta) summaryPrepEta.textContent = `${capLabel} + Rider Travel`;
    if (prepTimeBadge) prepTimeBadge.textContent = capLabel;
    return prep;
  }

  prepTimePresets.forEach(btn => {
    btn.addEventListener('click', () => {
      const pMin = Number(btn.getAttribute('data-min'));
      const pMax = Number(btn.getAttribute('data-max'));
      if (inputPrepMinMins && Number.isFinite(pMin) && pMin >= 0) inputPrepMinMins.value = String(pMin);
      if (inputPrepMaxMins && Number.isFinite(pMax) && pMax >= 0) inputPrepMaxMins.value = String(Math.max(pMin, pMax));
      syncKitchenPrepPreview();
      if (typeof syncHoursSummaryChips === 'function') syncHoursSummaryChips();
    });
  });

  [inputPrepMinMins, inputPrepMaxMins].forEach(el => {
    el?.addEventListener('input', () => {
      syncKitchenPrepPreview();
      if (typeof syncHoursSummaryChips === 'function') syncHoursSummaryChips();
    });
  });

  if (formKitchenPrep) {
    formKitchenPrep.addEventListener('submit', async (e) => {
      e.preventDefault();
      const saveBtn = document.getElementById('btn-save-kitchen-prep');
      if (saveBtn?.disabled) return;

      const rawMinStr = inputPrepMinMins?.value;
      const rawMaxStr = inputPrepMaxMins?.value;
      const parsedMin = (rawMinStr !== undefined && rawMinStr !== null && String(rawMinStr).trim() !== '') ? Number(rawMinStr) : NaN;
      const parsedMax = (rawMaxStr !== undefined && rawMaxStr !== null && String(rawMaxStr).trim() !== '') ? Number(rawMaxStr) : NaN;
      const minMins = (Number.isFinite(parsedMin) && parsedMin >= 0) ? Math.min(180, Math.round(parsedMin)) : 15;
      const maxMins = (Number.isFinite(parsedMax) && parsedMax >= 0) ? Math.min(240, Math.max(minMins, Math.round(parsedMax))) : (minMins === 0 ? 0 : Math.max(minMins, 20));
      if (inputPrepMinMins) inputPrepMinMins.value = String(minMins);
      if (inputPrepMaxMins) inputPrepMaxMins.value = String(maxMins);

      const originalBtnHtml = saveBtn ? saveBtn.innerHTML : '';
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
      }

      if (!(await ensureLiveSettingsSyncedForSave())) {
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.innerHTML = originalBtnHtml;
        }
        return;
      }

      const prevSettings = { ...(dataService.getSettings() || {}) };
      const prepPatch = {
        kitchenPrepMinMins: minMins,
        kitchenPrepMaxMins: maxMins
      };
      const updated = {
        ...prevSettings,
        ...prepPatch
      };

      try {
        const res = await dataService.patchSettings(prepPatch);
        assertCloudSettingsSynced(res);
        syncKitchenPrepPreview(updated);
        if (typeof syncHoursSummaryChips === 'function') syncHoursSummaryChips();
        document.querySelector('.btn-close-hours-panel[data-target="hours-card-prep"]')?.click();
        const toastLabel = (minMins === 0 && maxMins === 0) ? '⚡ Instant (0 mins)' : (minMins === maxMins ? `${minMins} mins` : `${minMins}–${maxMins} mins`);
        showToast(`⏱️ Kitchen preparing time set to ${toastLabel}!`, 'success');
        if (saveBtn) {
          saveBtn.innerHTML = '<i class="fa-solid fa-check"></i> Saved!';
          setTimeout(() => {
            saveBtn.disabled = false;
            saveBtn.innerHTML = originalBtnHtml;
          }, 1500);
        }
      } catch (err) {
        console.warn('[Admin] Failed to save kitchen prep time:', err);
        dataService.settingsCache = prevSettings;
        try { localStorage.setItem('quickbite_settings', JSON.stringify(prevSettings)); } catch (_) {}
        syncKitchenPrepPreview(prevSettings);
        if (typeof syncHoursSummaryChips === 'function') syncHoursSummaryChips();
        showToast(`⚠️ Failed to save preparing time: ${err?.message || 'Check connection'}`, 'error');
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.innerHTML = originalBtnHtml;
        }
      }
    });
  }

  // ========================================================
  // 5. PROMOTIONAL OFFERS & COUPONS MANAGEMENT
  // ========================================================
  const formStoreOffer = document.getElementById('form-store-offer');
  const inputOfferActive = document.getElementById('input-offer-active');
  const btnTypePercent = document.getElementById('btn-type-percent');
  const btnTypeFlat = document.getElementById('btn-type-flat');
  const inputOfferType = document.getElementById('input-offer-type');
  const labelDiscountVal = document.getElementById('label-discount-val');
  const inputOfferCode = document.getElementById('input-offer-code');
  const inputOfferDiscount = document.getElementById('input-offer-discount');
  const discountPresetsContainer = document.getElementById('discount-presets-container');
  const presetDiscountLabel = document.getElementById('preset-discount-label');
  const inputOfferMinOrder = document.getElementById('input-offer-min-order');
  const minOrderPresetsContainer = document.getElementById('min-order-presets-container');
  const inputOfferTitle = document.getElementById('input-offer-title');
  const inputOfferSubtext = document.getElementById('input-offer-subtext');
  const inputOfferFreeDelivery = document.getElementById('input-offer-free-delivery');
  const offerStatusBadge = document.getElementById('offer-status-badge');
  const previewOfferStatus = document.getElementById('preview-offer-status');
  const previewOfferTitle = document.getElementById('preview-offer-title');
  const previewOfferDesc = document.getElementById('preview-offer-desc');
  const previewOfferCode = document.getElementById('preview-offer-code');
  const previewBadgeCodeDisplay = document.getElementById('preview-badge-code-display');
  const previewBadgeDiscountDisplay = document.getElementById('preview-badge-discount-display');
  const previewMinOrderPill = document.getElementById('preview-min-order-pill');
  const previewCouponFreePill = document.getElementById('preview-coupon-free-pill') || document.getElementById('preview-free-deliv-pill');
  const btnSaveOffer = document.getElementById('btn-save-offer');

  // Unlocked Deals (Threshold Pricing) Elements
  const formUnlockedDeals = document.getElementById('form-unlocked-deals');
  const inputUnlockedDealsActive = document.getElementById('input-unlocked-deals-active');
  const inputUnlockedDealsMin = document.getElementById('input-unlocked-deals-min');
  const inputUnlockedDealsPct = document.getElementById('input-unlocked-deals-pct');
  const inputUnlockedDealsTitle = document.getElementById('input-unlocked-deals-title');
  const inputUnlockedDealsSubtext = document.getElementById('input-unlocked-deals-subtext');
  const unlockedDealsStatusBadge = document.getElementById('unlocked-deals-status-badge');
  const previewUnlockedStatus = document.getElementById('preview-unlocked-status');
  const previewUnlockedTitle = document.getElementById('preview-unlocked-title');
  const previewUnlockedCalc = document.getElementById('preview-unlocked-calc');
  const previewUnlockedMinPill = document.getElementById('preview-unlocked-min-pill');
  const previewUnlockedPctPill = document.getElementById('preview-unlocked-pct-pill');
  const previewUnlockedBadgeDisplay = document.getElementById('preview-unlocked-badge-display');
  const btnSaveUnlockedDeals = document.getElementById('btn-save-unlocked-deals');

  // ========================================================
  // 6. DELIVERY OPTIONS & RADIUS MANAGEMENT
  // ========================================================
  const formStoreDelivery = document.getElementById('form-store-delivery');
  const inputFreeDeliveryEnabled = document.getElementById('input-free-delivery-enabled');
  const inputFreeDeliveryThreshold = document.getElementById('input-free-delivery-threshold');
  const thresholdPresetsContainer = document.getElementById('threshold-presets-container');
  const inputMinOrderValue = document.getElementById('input-min-order-value');
  const movPresetsContainer = document.getElementById('mov-presets-container');
  const inputDeliveryFeeStandard = document.getElementById('input-delivery-fee-standard');
  const inputMaxActiveOrders = document.getElementById('input-max-active-orders');
  const maxOrdersPresetsContainer = document.getElementById('max-orders-presets-container');
  const deliveryStatusBadge = document.getElementById('delivery-status-badge');
  const adminDeliveryStatusChip = document.getElementById('admin-delivery-status-chip');
  const deliveryStatusDot = document.getElementById('delivery-status-dot');
  const deliveryStatusChipText = document.getElementById('delivery-status-chip-text');
  const previewDeliveryStatus = document.getElementById('preview-delivery-status');
  const previewDeliveryTitle = document.getElementById('preview-delivery-title');
  const previewDeliveryBar = document.getElementById('preview-delivery-bar');
  const previewDeliveryDesc = document.getElementById('preview-delivery-desc');
  const previewDeliveryThreshDisplay = document.getElementById('preview-delivery-thresh-display');
  const btnSaveDelivery = document.getElementById('btn-save-delivery');

  // Delivery Radius Dual-Dot & COD Distance Limit Elements
  const deliveryBaseRadiusSlider = document.getElementById('delivery-base-radius-slider');
  const deliveryRadiusSlider = document.getElementById('delivery-radius-slider');
  const baseRadiusSliderVal = document.getElementById('base-radius-slider-val');
  const radiusSliderVal = document.getElementById('radius-slider-val');
  const btnBaseKmMinus = document.getElementById('btn-base-km-minus');
  const btnBaseKmPlus = document.getElementById('btn-base-km-plus');
  const btnMaxKmMinus = document.getElementById('btn-max-km-minus');
  const btnMaxKmPlus = document.getElementById('btn-max-km-plus');
  const inputDeliveryExtraPerKm = document.getElementById('input-delivery-extra-per-km');
  const dualRangeFillBase = document.getElementById('dual-range-fill-base');
  const dualRangeFillExt = document.getElementById('dual-range-fill-ext');
  const deliveryDistanceBreakdownMsg = document.getElementById('delivery-distance-breakdown-msg');
  const radiusInfoKm = document.getElementById('radius-info-km');
  const radiusPresetBtns = document.querySelectorAll('.radius-preset-btn');
  const inputCodDistanceLimitEnabled = document.getElementById('input-cod-distance-limit-enabled');
  const kitchenCodControlsWrap = document.getElementById('kitchen-cod-controls-wrap');
  const codDistanceLimitSlider = document.getElementById('cod-distance-limit-slider');
  const codSliderVal = document.getElementById('cod-slider-val');
  const codPresetBtns = document.querySelectorAll('.cod-preset-btn');
  const codDistanceInfoText = document.getElementById('cod-distance-info-text');
  const btnSaveRadius = document.getElementById('btn-save-radius');

  function syncDualZoneSliderUI({
    baseInput,
    maxInput,
    baseValEl,
    maxValEl,
    fillBaseEl,
    fillExtEl,
    rateInput,
    breakdownEl,
    presetBtns = null,
    originLabel = 'Card 1',
    maxCap = 30
  }) {
    if (!baseInput || !maxInput) return { baseKm: 3, maxKm: 7, extraRate: 0 };
    let maxKm = Math.max(1, Math.min(maxCap, Math.round(Number(maxInput.value) || 7)));
    let baseKm = Math.max(1, Math.min(maxKm, Math.round(Number(baseInput.value) || Math.min(3, maxKm))));
    baseInput.value = baseKm;
    maxInput.value = maxKm;

    // Ensure overlapping thumbs stay separable
    if (baseKm === maxKm) {
      if (maxKm >= maxCap) {
        baseInput.style.zIndex = '4';
        maxInput.style.zIndex = '3';
      } else {
        baseInput.style.zIndex = '3';
        maxInput.style.zIndex = '4';
      }
    } else {
      baseInput.style.zIndex = '3';
      maxInput.style.zIndex = '3';
    }

    const basePct = ((baseKm - 1) / Math.max(1, maxCap - 1)) * 100;
    const maxPct = ((maxKm - 1) / Math.max(1, maxCap - 1)) * 100;
    if (fillBaseEl) fillBaseEl.style.width = `${basePct}%`;
    if (fillExtEl) {
      fillExtEl.style.left = `${basePct}%`;
      fillExtEl.style.width = `${Math.max(0, maxPct - basePct)}%`;
    }

    if (baseValEl) baseValEl.textContent = baseKm;
    if (maxValEl) maxValEl.textContent = maxKm;
    if (presetBtns) {
      presetBtns.forEach(btn => {
        btn.classList.toggle('active', Number(btn.getAttribute('data-km')) === maxKm);
      });
    }

    const extraRate = Math.max(0, Math.min(500, Math.round((Number(rateInput?.value) || 0) * 100) / 100));
    if (breakdownEl) {
      if (maxKm > baseKm && extraRate > 0) {
        const sampleMaxExtra = Math.round((maxKm - baseKm) * extraRate);
        breakdownEl.innerHTML = `<span>0–<strong>${baseKm} km</strong>: ${escapeHtml(originLabel)} fee • <strong>${baseKm}–${maxKm} km</strong>: +₹${extraRate}/km (at ${maxKm} km = <strong>+₹${sampleMaxExtra}</strong>) • &gt;${maxKm} km: Blocked</span>`;
      } else {
        breakdownEl.innerHTML = `Delivery available within <strong id="${breakdownEl === deliveryDistanceBreakdownMsg ? 'radius-info-km' : ''}" style="color: var(--brand-primary); font-weight: 800;">${maxKm} km</strong> radius`;
      }
    }
    return { baseKm, maxKm, extraRate };
  }

  function syncCodDistanceSliderUI({
    toggleEl,
    controlsWrapEl,
    sliderEl,
    valEl,
    infoEl,
    presetBtns = null,
    maxDeliveryKm = 7,
    scopeLabel = 'kitchen'
  }) {
    const enabled = Boolean(toggleEl?.checked);
    const codKm = Math.max(1, Math.min(30, Math.round(Number(sliderEl?.value) || 3)));
    if (sliderEl) sliderEl.value = codKm;
    if (valEl) valEl.textContent = codKm;
    if (controlsWrapEl) controlsWrapEl.classList.toggle('is-disabled', !enabled);
    if (presetBtns) {
      presetBtns.forEach(btn => {
        btn.classList.toggle('active', Number(btn.getAttribute('data-km')) === codKm);
      });
    }
    if (infoEl) {
      if (!enabled) {
        infoEl.innerHTML = `<i class="fa-solid fa-shield-halved" style="color: #6B7280;"></i><span>COD distance cutoff is OFF — COD allowed anywhere within ${maxDeliveryKm} km.</span>`;
      } else if (codKm >= maxDeliveryKm) {
        infoEl.innerHTML = `<i class="fa-solid fa-circle-check" style="color: var(--admin-success);"></i><span>COD allowed up to <strong>${codKm} km</strong> (covers entire ${maxDeliveryKm} km ${scopeLabel} zone).</span>`;
      } else {
        infoEl.innerHTML = `<i class="fa-solid fa-circle-exclamation" style="color: var(--brand-primary);"></i><span>💵 COD allowed up to <strong>${codKm} km</strong> • Online Payment only from <strong>${codKm}.1–${maxDeliveryKm} km</strong>.</span>`;
      }
    }
    return { codEnabled: enabled, codMaxKm: codKm };
  }

  const PERCENT_PRESETS = [10, 15, 20, 25, 30, 50];
  const FLAT_PRESETS = [50, 100, 150, 200, 250, 300];

  function renderDiscountPresets(type, activeVal) {
    if (!discountPresetsContainer) return;
    const presets = type === 'flat' ? FLAT_PRESETS : PERCENT_PRESETS;
    discountPresetsContainer.innerHTML = presets.map(val => {
      const label = type === 'flat' ? `₹${val} OFF` : `${val}% OFF`;
      const isActive = Number(activeVal) === val;
      return `<button type="button" class="offer-preset-btn ${isActive ? 'active' : ''}" data-val="${val}">${label}</button>`;
    }).join('');

    discountPresetsContainer.querySelectorAll('.offer-preset-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const val = Number(btn.getAttribute('data-val'));
        if (inputOfferDiscount) inputOfferDiscount.value = val;
        discountPresetsContainer.querySelectorAll('.offer-preset-btn').forEach(b => b.classList.toggle('active', b === btn));
        
        if (inputOfferTitle && /Get .* OFF/i.test(inputOfferTitle.value)) {
          const typeStr = type === 'flat' ? `₹${val} OFF` : `${val}% OFF`;
          inputOfferTitle.value = `Craving Savera? Get ${typeStr} Today!`;
        }
        updateOfferPreview();
      });
    });
  }

  function setDiscountType(type, { preserveValue = false } = {}) {
    if (inputOfferType) inputOfferType.value = type;
    if (btnTypePercent) btnTypePercent.classList.toggle('active', type === 'percent');
    if (btnTypeFlat) btnTypeFlat.classList.toggle('active', type === 'flat');

    if (labelDiscountVal) {
      labelDiscountVal.innerHTML = type === 'flat'
        ? `<i class="fa-solid fa-money-bill-wave"></i> Flat Discount Amount (₹)`
        : `<i class="fa-solid fa-percent"></i> Discount Percentage (%)`;
    }

    if (presetDiscountLabel) {
      presetDiscountLabel.textContent = type === 'flat'
        ? 'Quick Flat Presets:'
        : 'Quick Percentage Presets:';
    }

    const currentVal = Number(inputOfferDiscount?.value) || (type === 'flat' ? 100 : 20);
    let nextVal = currentVal;
    if (!preserveValue && type === 'flat' && currentVal < 30) {
      nextVal = 100;
      if (inputOfferDiscount) inputOfferDiscount.value = 100;
    } else if (type === 'percent' && currentVal > 100) {
      nextVal = 20;
      if (inputOfferDiscount) inputOfferDiscount.value = 20;
    }

    renderDiscountPresets(type, nextVal);
    updateOfferPreview();

  }

  function updateOfferPreview() {
    const isActive = inputOfferActive ? inputOfferActive.checked : true;
    const code = (inputOfferCode?.value || 'SAVERA20').trim().toUpperCase() || 'SAVERA20';
    const type = inputOfferType?.value === 'flat' ? 'flat' : 'percent';
    const rawVal = Number(inputOfferDiscount?.value || (type === 'flat' ? 100 : 20));
    const discountVal = type === 'flat' ? Math.max(1, rawVal) : Math.max(1, Math.min(100, rawVal));
    const minOrder = Math.max(0, Number(inputOfferMinOrder?.value || 0));
    const freeDelivWithCoupon = inputOfferFreeDelivery ? inputOfferFreeDelivery.checked : true;
    const rawTitle = inputOfferTitle?.value?.trim() || 'Craving Savera? Special Discount Today!';
    const title = rawTitle.replace(/SMM Taj|SMM/gi, 'Savera');

    const discountTagText = type === 'flat' ? `₹${discountVal} OFF` : `${discountVal}% OFF`;

    if (offerStatusBadge) {
      offerStatusBadge.textContent = isActive ? 'Active' : 'No Offer (Coming Soon)';
      offerStatusBadge.classList.toggle('paused', !isActive);
    }
    if (previewOfferStatus) {
      previewOfferStatus.textContent = isActive ? 'Active on Storefront' : 'Currently No Offer • Coming Soon';
      previewOfferStatus.classList.toggle('paused', !isActive);
    }
    if (previewOfferTitle) previewOfferTitle.textContent = isActive ? title : 'Currently No Offers • Coming Soon';
    if (previewOfferDesc) {
      if (isActive) {
        let desc = `Use coupon code <strong class="preview-code-tag">${escapeHtml(code)}</strong> for <strong>${escapeHtml(discountTagText)}</strong>`;
        if (minOrder > 0) {
          desc += ` on orders above ₹${minOrder}`;
        }
        if (freeDelivWithCoupon) {
          desc += ` + Free Priority Delivery!`;
        } else {
          desc += `!`;
        }
        previewOfferDesc.innerHTML = desc;
      } else {
        previewOfferDesc.innerHTML = 'Currently no active promotional offer. Exciting discounts and deals are coming soon!';
      }
    }
    if (previewBadgeCodeDisplay) previewBadgeCodeDisplay.textContent = code;
    if (previewBadgeDiscountDisplay) previewBadgeDiscountDisplay.textContent = discountTagText;

    if (previewMinOrderPill) {
      if (minOrder > 0) {
        previewMinOrderPill.style.display = 'inline-flex';
        previewMinOrderPill.innerHTML = `<i class="fa-solid fa-cart-shopping"></i> Min Order: ₹${minOrder}`;
      } else {
        previewMinOrderPill.style.display = 'none';
      }
    }

    const couponPill = document.getElementById('preview-coupon-free-pill') || document.getElementById('preview-free-deliv-pill');
    if (couponPill) {
      couponPill.style.display = freeDelivWithCoupon ? 'inline-flex' : 'none';
    }

    // Sync collapsed summary chips on card header
    const summaryPromoCode = document.getElementById('summary-promo-code');
    const summaryPromoDiscount = document.getElementById('summary-promo-discount');
    const summaryPromoMinChip = document.getElementById('summary-promo-min-chip');
    const summaryPromoDeliveryChip = document.getElementById('summary-promo-delivery-chip');
    if (summaryPromoCode) summaryPromoCode.textContent = code;
    if (summaryPromoDiscount) summaryPromoDiscount.textContent = discountTagText;
    if (summaryPromoMinChip) {
      if (minOrder > 0) {
        summaryPromoMinChip.style.display = 'inline-flex';
        summaryPromoMinChip.innerHTML = `<i class="fa-solid fa-cart-shopping"></i> Above ₹${minOrder}`;
      } else {
        summaryPromoMinChip.style.display = 'none';
      }
    }
    if (summaryPromoDeliveryChip) {
      summaryPromoDeliveryChip.style.display = freeDelivWithCoupon ? 'inline-flex' : 'none';
    }

    const adminOfferStatusChip = document.getElementById('admin-offer-status-chip');
    const offerStatusDot = document.getElementById('offer-status-dot');
    const offerStatusChipText = document.getElementById('offer-status-chip-text');
    if (adminOfferStatusChip) adminOfferStatusChip.classList.toggle('paused', !isActive);
    if (offerStatusDot) offerStatusDot.classList.toggle('paused', !isActive);
    if (offerStatusChipText) offerStatusChipText.textContent = isActive ? 'Offer Active' : 'No Offer (Coming Soon)';
  }

  function updateDeliveryPreview() {
    const isFreeEnabled = inputFreeDeliveryEnabled ? inputFreeDeliveryEnabled.checked : true;
    const thresh = Math.max(0, Number(inputFreeDeliveryThreshold?.value !== '' ? inputFreeDeliveryThreshold.value : 250));
    const stdFee = Math.max(0, Number(inputDeliveryFeeStandard?.value !== '' ? inputDeliveryFeeStandard.value : 40));
    const movVal = Math.max(0, Number(inputMinOrderValue?.value || 0));

    if (deliveryStatusBadge) {
      deliveryStatusBadge.textContent = isFreeEnabled ? 'Active' : 'Disabled';
      deliveryStatusBadge.classList.toggle('paused', !isFreeEnabled);
    }
    if (adminDeliveryStatusChip) adminDeliveryStatusChip.classList.toggle('paused', !isFreeEnabled);
    if (deliveryStatusDot) deliveryStatusDot.classList.toggle('paused', !isFreeEnabled);
    if (deliveryStatusChipText) {
      let chipMsg = isFreeEnabled ? (thresh === 0 ? 'Free Delivery (All Orders)' : `Free Delivery (Above ₹${thresh})`) : `Flat ₹${Math.round(stdFee)}`;
      if (movVal > 0) chipMsg += ` • Min Order ₹${movVal}`;
      deliveryStatusChipText.textContent = chipMsg;
    }

    if (previewDeliveryStatus) {
      previewDeliveryStatus.textContent = isFreeEnabled ? 'Live in Customer Basket' : 'Standard Delivery Only';
      previewDeliveryStatus.classList.toggle('paused', !isFreeEnabled);
    }
    if (previewDeliveryThreshDisplay) {
      previewDeliveryThreshDisplay.textContent = thresh;
    }
    if (previewDeliveryTitle) {
      if (isFreeEnabled && thresh > 0) {
        const sampleRemaining = Math.max(0, Math.round(thresh * 0.4));
        previewDeliveryTitle.innerHTML = `Add <strong>₹${sampleRemaining}</strong> more for <strong>FREE Priority Delivery</strong>!`;
      } else if (isFreeEnabled && thresh === 0) {
        previewDeliveryTitle.innerHTML = '🎉 <strong>100% FREE Priority Delivery</strong> on ALL Orders!';
      } else {
        previewDeliveryTitle.textContent = `Standard Delivery Fee: ₹${Math.round(stdFee)}`;
      }
    }
    if (previewDeliveryBar) {
      previewDeliveryBar.style.width = isFreeEnabled ? '100%' : '0%';
      previewDeliveryBar.style.background = isFreeEnabled ? (thresh === 0 ? '#10B981' : 'var(--brand-primary)') : '#9CA3AF';
    }
    if (previewDeliveryDesc) {
      let desc = '';
      if (isFreeEnabled && thresh > 0) {
        desc = `Orders above <strong style="color: var(--admin-accent);">${thresh}</strong> qualify for 100% Free Doorstep Delivery. Below that: ₹${Math.round(stdFee)}.`;
      } else if (isFreeEnabled && thresh === 0) {
        desc = '100% Free Doorstep Delivery applied automatically to all customer orders.';
      } else {
        desc = `All orders charged standard delivery fee of <strong>₹${Math.round(stdFee)}</strong>.`;
      }
      if (movVal > 0) {
        desc += ` <span style="display:block; margin-top:4px; color:var(--admin-accent); font-weight:600;">🛒 Checkout Minimum Order: ₹${movVal}</span>`;
      }
      previewDeliveryDesc.innerHTML = desc;
    }

    if (typeof syncDeliverySummaryChips === 'function') {
      syncDeliverySummaryChips();
    }
  }

  function updateUnlockedDealsPreview() {
    const isEnabled = inputUnlockedDealsActive ? inputUnlockedDealsActive.checked : false;
    const rawMin = Number(inputUnlockedDealsMin?.value);
    const minOrder = Number.isFinite(rawMin) && rawMin >= 10 ? Math.round(rawMin) : 199;
    const rawPct = Number(inputUnlockedDealsPct?.value);
    const discountPct = Number.isFinite(rawPct) && rawPct >= 1 ? Math.min(50, Math.round(rawPct)) : 15;
    const title = inputUnlockedDealsTitle?.value?.trim() || 'Wholesale Club Deals';

    if (unlockedDealsStatusBadge) {
      unlockedDealsStatusBadge.textContent = isEnabled ? 'Active' : 'Disabled';
      unlockedDealsStatusBadge.classList.toggle('paused', !isEnabled);
    }
    if (previewUnlockedStatus) {
      previewUnlockedStatus.textContent = isEnabled ? 'Enabled on Storefront' : 'Currently Disabled (Hidden)';
      previewUnlockedStatus.classList.toggle('paused', !isEnabled);
    }
    if (previewUnlockedTitle) previewUnlockedTitle.textContent = title;
    if (previewUnlockedBadgeDisplay) previewUnlockedBadgeDisplay.textContent = `${discountPct}% OFF`;

    // Sync collapsed summary chips on card header
    const summaryUnlockedMin = document.getElementById('summary-unlocked-min');
    const summaryUnlockedDiscount = document.getElementById('summary-unlocked-discount');
    if (summaryUnlockedMin) summaryUnlockedMin.textContent = `₹${minOrder}`;
    if (summaryUnlockedDiscount) summaryUnlockedDiscount.textContent = `${discountPct}% OFF`;
    if (previewUnlockedMinPill) {
      previewUnlockedMinPill.innerHTML = `<i class="fa-solid fa-lock-open"></i> Unlocks at ₹${minOrder}+`;
    }
    if (previewUnlockedPctPill) {
      previewUnlockedPctPill.innerHTML = `<i class="fa-solid fa-tags"></i> ${discountPct}% Automatic Discount`;
    }
    if (previewUnlockedCalc) {
      const sampleOriginal = 200;
      const sampleDiscounted = Math.round(sampleOriginal * (1 - discountPct / 100));
      if (isEnabled) {
        previewUnlockedCalc.innerHTML = `Sample: Dish of <strong>₹${sampleOriginal}</strong> ➔ Drops to <strong style="color: #10b981;">₹${sampleDiscounted}</strong> (${discountPct}% OFF) when cart hits ₹${minOrder}!`;
      } else {
        previewUnlockedCalc.innerHTML = `<span style="color:#9CA3AF;">Deals are disabled. Dishes will show regular prices without threshold discounts.</span>`;
      }
    }
  }

  let rushTickerInterval = null;

  function updateRushUI() {
    const settings = dataService.getSettings();
    const isClosed = settings.storeOpen === false || (typeof dataService.isStoreOpen === 'function' && !dataService.isStoreOpen());
    const isPaused = !isClosed && settings.isRushPaused && settings.pauseUntil && Date.now() < settings.pauseUntil;

    if (isClosed) {
      if (rushActiveStateBox) rushActiveStateBox.style.display = 'none';
      if (rushSetterBox) rushSetterBox.style.display = 'block';

      // Header status pill
      const openTime = settings.openTime || '11:00 AM';
      const isManualClosed = settings.storeOpen === false;
      const isMaintenance = typeof dataService.isUnderMaintenance === 'function' && dataService.isUnderMaintenance();
      if (headerStatusDot) {
        headerStatusDot.style.background = isManualClosed ? '#EF4444' : '#F59E0B';
        headerStatusDot.style.boxShadow = isManualClosed ? '0 0 0 3px rgba(239, 68, 68, 0.35)' : '0 0 0 3px rgba(245, 158, 11, 0.35)';
      }
      if (headerStatusText) {
        headerStatusText.textContent = isMaintenance
          ? '🛠️ Under Maintenance (Till 12:30 PM)'
          : (isManualClosed ? '🌙 Store Closed for Night' : `🕒 Scheduled Closed (Opens ${openTime})`);
      }
      if (adminStoreStatusPill) {
        adminStoreStatusPill.style.display = 'inline-flex';
        adminStoreStatusPill.style.background = isManualClosed ? '#FEF2F2' : '#FEF3C7';
        adminStoreStatusPill.style.borderColor = isManualClosed ? '#FECACA' : '#FDE68A';
        adminStoreStatusPill.style.color = isManualClosed ? '#991B1B' : '#92400E';
      }

      // View chips
      if (rushStatusDot) rushStatusDot.style.background = isManualClosed ? '#EF4444' : '#F59E0B';
      if (rushStatusChipText) {
        rushStatusChipText.textContent = isMaintenance
          ? 'Maintenance (Till 12:30 PM)'
          : (isManualClosed ? 'Store Closed (Night)' : `Scheduled Closed (Opens ${openTime})`);
      }
      if (adminLiveRushChip) {
        adminLiveRushChip.classList.remove('paused');
      }
      if (rushModeBadge) {
        rushModeBadge.textContent = isMaintenance
          ? '🛠️ Maintenance Till 12:30 PM'
          : (isManualClosed ? '🌙 Store Closed' : `🕒 Opens ${openTime}`);
        rushModeBadge.className = 'count-pill rush-mode-pill';
        rushModeBadge.style.background = isManualClosed ? '#EF4444' : '#F59E0B';
        rushModeBadge.style.color = '#FFFFFF';
      }

      // Badges
      if (topRushBadge) topRushBadge.style.display = 'none';
      if (capsuleRushBadge) capsuleRushBadge.style.display = 'none';
      if (typeof syncHoursSummaryChips === 'function') {
        syncHoursSummaryChips();
      }
      return;
    }

    if (isPaused) {
      const remainingMs = Math.max(0, settings.pauseUntil - Date.now());
      const totalSecs = Math.floor(remainingMs / 1000);
      const mins = Math.floor(totalSecs / 60);
      const secs = totalSecs % 60;

      if (rushActiveStateBox) rushActiveStateBox.style.display = 'block';
      if (rushSetterBox) rushSetterBox.style.display = 'none';

      if (rushTimerMin) rushTimerMin.textContent = String(mins).padStart(2, '0');
      if (rushTimerSec) rushTimerSec.textContent = String(secs).padStart(2, '0');
      if (rushActiveReason) rushActiveReason.textContent = settings.pauseReason || 'High kitchen rush — orders temporarily paused';

      // Header status pill
      if (headerStatusDot) {
        headerStatusDot.style.background = '#F59E0B';
        headerStatusDot.style.boxShadow = '0 0 0 3px rgba(245, 158, 11, 0.35)';
      }
      if (headerStatusText) headerStatusText.textContent = `⚡ Rush (${mins}m ${secs}s)`;
      if (adminStoreStatusPill) {
        adminStoreStatusPill.style.display = 'inline-flex';
        adminStoreStatusPill.style.background = '#FFFBEB';
        adminStoreStatusPill.style.borderColor = '#FDE68A';
        adminStoreStatusPill.style.color = '#B45309';
      }

      // View chips
      if (rushStatusDot) rushStatusDot.style.background = '#F59E0B';
      if (rushStatusChipText) rushStatusChipText.textContent = `Paused (${mins}m left)`;
      if (adminLiveRushChip) {
        adminLiveRushChip.classList.add('paused');
      }
      if (rushModeBadge) {
        rushModeBadge.style.background = '';
        rushModeBadge.style.color = '';
        rushModeBadge.style.borderColor = '';
        rushModeBadge.textContent = '⏸️ Rush Paused';
        rushModeBadge.className = 'count-pill rush-mode-pill paused';
      }

      // Badges
      if (topRushBadge) topRushBadge.style.display = 'inline-block';
      if (capsuleRushBadge) capsuleRushBadge.style.display = 'inline-block';
    } else {
      if (rushActiveStateBox) rushActiveStateBox.style.display = 'none';
      if (rushSetterBox) rushSetterBox.style.display = 'block';

      // Header status pill
      if (headerStatusDot) {
        headerStatusDot.style.background = 'var(--admin-success)';
        headerStatusDot.style.boxShadow = '0 0 0 3px rgba(16, 185, 129, 0.25)';
      }
      if (headerStatusText) headerStatusText.textContent = 'Live Kitchen Online';
      if (adminStoreStatusPill) {
        adminStoreStatusPill.style.display = 'inline-flex';
        adminStoreStatusPill.style.background = '#ECFDF5';
        adminStoreStatusPill.style.borderColor = '#A7F3D0';
        adminStoreStatusPill.style.color = '#065F46';
      }

      // View chips
      if (rushStatusDot) rushStatusDot.style.background = 'var(--admin-success)';
      if (rushStatusChipText) rushStatusChipText.textContent = 'Kitchen Online';
      if (adminLiveRushChip) {
        adminLiveRushChip.classList.remove('paused');
      }
      if (rushModeBadge) {
        rushModeBadge.style.background = '';
        rushModeBadge.style.color = '';
        rushModeBadge.style.borderColor = '';
        rushModeBadge.textContent = '🟢 Taking Orders';
        rushModeBadge.className = 'count-pill rush-mode-pill';
      }

      // Badges
      if (topRushBadge) topRushBadge.style.display = 'none';
      if (capsuleRushBadge) capsuleRushBadge.style.display = 'none';
    }

    if (typeof syncHoursSummaryChips === 'function') {
      syncHoursSummaryChips();
    }
  }

  function startRushTicker() {
    if (rushTickerInterval) clearInterval(rushTickerInterval);
    updateRushUI();
    rushTickerInterval = setInterval(() => {
      updateRushUI();
    }, 1000);
  }

  function renderHoursAndRush() {
    const settings = dataService.getSettings();

    // Populate store open status
    const isStoreCurrentlyOpen = settings.storeOpen !== false;
    if (inputStoreOpen) inputStoreOpen.checked = isStoreCurrentlyOpen;
    if (inputStoreClosedReason) {
      inputStoreClosedReason.value = settings.storeClosedReason || '';
    }
    updateStoreOpenToggleUI(isStoreCurrentlyOpen);

    // Populate operating hours form
    if (inputOpenTime && document.activeElement !== inputOpenTime) inputOpenTime.value = settings.openTime || '11:00 AM';
    if (inputCloseTime && document.activeElement !== inputCloseTime) inputCloseTime.value = settings.closeTime || '11:00 PM';
    if (inputRestaurantPhone && document.activeElement !== inputRestaurantPhone) {
      inputRestaurantPhone.value = settings.restaurantPhone || settings.helpline || '+91 98450 12345';
    }
    if (inputStatusNotice && document.activeElement !== inputStatusNotice) {
      const openT = settings.openTime || '11:00 AM';
      const closeT = settings.closeTime || '11:00 PM';
      const rawNotice = (settings.statusNotice || '').trim();
      if (!rawNotice || /^Open Now(\s*[:–-].*)?$/i.test(rawNotice)) {
        inputStatusNotice.value = `Open Now: ${openT} – ${closeT} • Delivery & Pickup`;
      } else {
        inputStatusNotice.value = rawNotice;
      }
    }

    // Populate slider
    const currentMins = settings.pauseMinutes || 20;
    if (rushRangeSlider) rushRangeSlider.value = currentMins;
    if (rushSliderVal) rushSliderVal.textContent = currentMins;
    if (btnPauseTargetMins) btnPauseTargetMins.textContent = currentMins;

    rushPresetBtns.forEach(btn => {
      const mins = Number(btn.getAttribute('data-mins'));
      btn.classList.toggle('active', mins === currentMins);
    });

    startRushTicker();
    updateDirectDispatchUI();
    if (typeof updateCodControlUI === 'function') updateCodControlUI();
    if (typeof updateReturnStockDailyUI === 'function') updateReturnStockDailyUI();
    const prepRange = getKitchenPrepTimeRange(settings);
    if (inputPrepMinMins && document.activeElement !== inputPrepMinMins) {
      inputPrepMinMins.value = String(prepRange.minMins);
    }
    if (inputPrepMaxMins && document.activeElement !== inputPrepMaxMins) {
      inputPrepMaxMins.value = String(prepRange.maxMins);
    }
    if (typeof syncKitchenPrepPreview === 'function') {
      syncKitchenPrepPreview(settings);
    }
    if (typeof syncHoursSummaryChips === 'function') {
      syncHoursSummaryChips();
    }
  }

  function renderOffers() {
    const settings = dataService.getSettings();

    // Populate promotional offer
    if (inputOfferActive && document.activeElement !== inputOfferActive) inputOfferActive.checked = settings.offerActive !== false;
    if (inputOfferCode && document.activeElement !== inputOfferCode) inputOfferCode.value = (settings.offerCode || 'SAVERA20').toUpperCase();
    const offerType = settings.offerDiscountType === 'flat' ? 'flat' : 'percent';
    const currentDiscount = offerType === 'flat' ? (settings.offerDiscountAmount || 100) : (settings.offerDiscountPercent || 20);
    if (inputOfferDiscount && document.activeElement !== inputOfferDiscount) inputOfferDiscount.value = currentDiscount;
    if (inputOfferMinOrder && document.activeElement !== inputOfferMinOrder) inputOfferMinOrder.value = settings.offerMinOrder !== undefined ? settings.offerMinOrder : 300;
    if (inputOfferTitle && document.activeElement !== inputOfferTitle) inputOfferTitle.value = (settings.offerTitle || 'Craving Savera? Get 20% OFF Today!').replace(/SMM Taj|SMM/gi, 'Savera');
    if (inputOfferSubtext && document.activeElement !== inputOfferSubtext) inputOfferSubtext.value = settings.offerSubtext || 'Use coupon code at checkout for special discount.';
    if (inputOfferFreeDelivery && document.activeElement !== inputOfferFreeDelivery) inputOfferFreeDelivery.checked = settings.offerFreeDelivery !== false;

    setDiscountType(offerType, { preserveValue: true });

    // Min order presets active state
    minOrderPresetsContainer?.querySelectorAll('.min-order-preset-btn').forEach(btn => {
      const min = Number(btn.getAttribute('data-min'));
      btn.classList.toggle('active', min === Number(inputOfferMinOrder?.value));
    });

    updateOfferPreview();

    // Populate unlocked deals
    if (inputUnlockedDealsActive && document.activeElement !== inputUnlockedDealsActive) inputUnlockedDealsActive.checked = Boolean(settings.unlockedDealsEnabled);
    if (inputUnlockedDealsMin && document.activeElement !== inputUnlockedDealsMin) inputUnlockedDealsMin.value = settings.unlockedDealsMinOrder || 299;
    if (inputUnlockedDealsPct && document.activeElement !== inputUnlockedDealsPct) inputUnlockedDealsPct.value = settings.unlockedDealsDiscountPct || 15;
    if (inputUnlockedDealsTitle && document.activeElement !== inputUnlockedDealsTitle) inputUnlockedDealsTitle.value = settings.unlockedDealsTitle || 'Wholesale Club Deals';
    if (inputUnlockedDealsSubtext && document.activeElement !== inputUnlockedDealsSubtext) inputUnlockedDealsSubtext.value = settings.unlockedDealsSubtext || 'Shop for ₹299 to unlock special menu prices!';

    document.querySelectorAll('#unlocked-min-presets .unlocked-min-btn').forEach(btn => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-val')) === Number(inputUnlockedDealsMin?.value));
    });
    document.querySelectorAll('#unlocked-pct-presets .unlocked-pct-btn').forEach(btn => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-val')) === Number(inputUnlockedDealsPct?.value));
    });

    updateUnlockedDealsPreview();
  }

  function renderDeliveryOptions() {
    const settings = dataService.getSettings();

    // Populate free delivery settings
    if (inputFreeDeliveryEnabled) inputFreeDeliveryEnabled.checked = settings.freeDeliveryEnabled !== false;
    if (inputFreeDeliveryThreshold) inputFreeDeliveryThreshold.value = settings.freeDeliveryThreshold !== undefined ? settings.freeDeliveryThreshold : 250;
    if (inputDeliveryFeeStandard) inputDeliveryFeeStandard.value = settings.deliveryFeeStandard !== undefined ? settings.deliveryFeeStandard : 40;

    const wrap = document.getElementById('free-delivery-threshold-wrap');
    if (wrap && inputFreeDeliveryEnabled) {
      wrap.style.opacity = inputFreeDeliveryEnabled.checked ? '1' : '0.4';
    }

    // Threshold presets active state
    thresholdPresetsContainer?.querySelectorAll('.threshold-preset-btn').forEach(btn => {
      const th = Number(btn.getAttribute('data-thresh'));
      btn.classList.toggle('active', th === Number(inputFreeDeliveryThreshold?.value));
    });

    // Populate Minimum Order Value (MOV) to Checkout
    if (inputMinOrderValue) {
      const movVal = Number(settings.minOrderValue !== undefined ? settings.minOrderValue : (settings.minOrder ?? 0));
      inputMinOrderValue.value = movVal;
      movPresetsContainer?.querySelectorAll('.mov-preset-btn').forEach(btn => {
        btn.classList.toggle('active', Number(btn.getAttribute('data-mov')) === movVal);
      });
    }

    // Populate Dual-Dot delivery distance & COD distance limit sliders
    const currentRadius = Math.max(1, Math.min(30, Math.round(Number(settings.deliveryRadiusKm || 7))));
    const currentBaseRadius = Math.max(1, Math.min(currentRadius, Math.round(Number(settings.deliveryBaseRadiusKm ?? Math.min(3, currentRadius)))));
    const currentExtraPerKm = Math.max(0, Number(settings.deliveryExtraPerKmFee || 0));
    const currentCodLimitEnabled = Boolean(settings.codDistanceLimitEnabled === true);
    const currentCodMaxKm = Math.max(1, Math.min(30, Math.round(Number(settings.codMaxDistanceKm || 3))));

    if (deliveryBaseRadiusSlider) deliveryBaseRadiusSlider.value = currentBaseRadius;
    if (deliveryRadiusSlider) deliveryRadiusSlider.value = currentRadius;
    if (inputDeliveryExtraPerKm) inputDeliveryExtraPerKm.value = currentExtraPerKm;
    if (inputCodDistanceLimitEnabled) inputCodDistanceLimitEnabled.checked = currentCodLimitEnabled;
    if (codDistanceLimitSlider) codDistanceLimitSlider.value = currentCodMaxKm;

    syncDualZoneSliderUI({
      baseInput: deliveryBaseRadiusSlider,
      maxInput: deliveryRadiusSlider,
      baseValEl: baseRadiusSliderVal,
      maxValEl: radiusSliderVal,
      fillBaseEl: dualRangeFillBase,
      fillExtEl: dualRangeFillExt,
      rateInput: inputDeliveryExtraPerKm,
      breakdownEl: deliveryDistanceBreakdownMsg,
      presetBtns: radiusPresetBtns,
      originLabel: 'Card 1'
    });
    syncCodDistanceSliderUI({
      toggleEl: inputCodDistanceLimitEnabled,
      controlsWrapEl: kitchenCodControlsWrap,
      sliderEl: codDistanceLimitSlider,
      valEl: codSliderVal,
      infoEl: codDistanceInfoText,
      presetBtns: codPresetBtns,
      maxDeliveryKm: currentRadius,
      scopeLabel: 'kitchen'
    });

    // Populate Max Active Orders Per Customer
    if (inputMaxActiveOrders) inputMaxActiveOrders.value = settings.maxActiveOrdersPerCustomer !== undefined ? settings.maxActiveOrdersPerCustomer : 2;

    updateDeliveryPreview();
    renderAdminRidersFleet();
    if (typeof syncDeliverySummaryChips === 'function') {
      syncDeliverySummaryChips();
    }
  }

  // Range slider change
  if (rushRangeSlider) {
    rushRangeSlider.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      if (rushSliderVal) rushSliderVal.textContent = val;
      if (btnPauseTargetMins) btnPauseTargetMins.textContent = val;

      rushPresetBtns.forEach(btn => {
        const mins = Number(btn.getAttribute('data-mins'));
        btn.classList.toggle('active', mins === val);
      });
      if (typeof syncHoursSummaryChips === 'function') syncHoursSummaryChips();
    });
  }

  // Preset button clicks
  rushPresetBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const mins = Number(btn.getAttribute('data-mins'));
      if (rushRangeSlider) rushRangeSlider.value = mins;
      if (rushSliderVal) rushSliderVal.textContent = mins;
      if (btnPauseTargetMins) btnPauseTargetMins.textContent = mins;

      rushPresetBtns.forEach(b => b.classList.toggle('active', b === btn));
      if (typeof syncHoursSummaryChips === 'function') syncHoursSummaryChips();
    });
  });

  rushReasonInput?.addEventListener('input', () => {
    if (typeof syncHoursSummaryChips === 'function') syncHoursSummaryChips();
  });

  async function ensureLiveSettingsSyncedForSave() {
    if (dataService._hasSyncedLiveSettings === true) return true;
    try {
      await dataService.syncSettingsFromSupabase(true);
    } catch {}
    if (dataService._hasSyncedLiveSettings !== true) {
      showToast('Loading latest store settings — please try saving again', 'warning');
      return false;
    }
    return true;
  }

  function assertCloudSettingsSynced(res) {
    if (res && (res._localOnly || res._syncedToCloud === false)) {
      throw new Error(res._preSyncBlocked ? (res._error || 'Loading latest store settings — please try saving again') : 'Could not sync settings to cloud. Please check your connection or re-login.');
    }
  }

  // Trigger rush pause
  if (btnTriggerRush) {
    btnTriggerRush.addEventListener('click', async () => {
      const mins = Number(rushRangeSlider?.value || 20);
      const reason = rushReasonInput?.value?.trim() || 'High kitchen rush — orders temporarily paused';
      if (!(await ensureLiveSettingsSyncedForSave())) return;
      const prevSettings = { ...(dataService.getSettings() || {}) };

      try {
        const res = await dataService.setRushPause(mins, reason);
        assertCloudSettingsSynced(res);
        updateRushUI();
        showToast(`⚡ Orders paused for ${mins} minutes! Homepage customer notice is now live.`, 'warning');
      } catch (err) {
        console.error('[Admin] setRushPause error:', err);
        dataService.settingsCache = prevSettings;
        localStorage.setItem('quickbite_settings', JSON.stringify(prevSettings));
        updateRushUI();
        showToast(`⚠️ Rush pause error: ${err?.message || 'Failed to sync to cloud'}`, 'error');
      }
    });
  }

  // Extend rush by 10 mins
  if (btnExtendRush10) {
    btnExtendRush10.addEventListener('click', async () => {
      if (!(await ensureLiveSettingsSyncedForSave())) return;
      const prevSettings = { ...(dataService.getSettings() || {}) };
      try {
        const res = await dataService.extendRushPause(10);
        assertCloudSettingsSynced(res);
        updateRushUI();
        showToast('➕ Rush extended by 10 minutes!', 'info');
      } catch (err) {
        console.error('[Admin] extendRushPause error:', err);
        dataService.settingsCache = prevSettings;
        localStorage.setItem('quickbite_settings', JSON.stringify(prevSettings));
        updateRushUI();
        showToast(`⚠️ Rush extend error: ${err?.message || 'Failed to sync to cloud'}`, 'error');
      }
    });
  }

  // Resume orders now
  if (btnResumeOrders) {
    btnResumeOrders.addEventListener('click', async () => {
      if (!(await ensureLiveSettingsSyncedForSave())) return;
      const prevSettings = { ...(dataService.getSettings() || {}) };
      try {
        const res = await dataService.resumeOrders();
        assertCloudSettingsSynced(res);
        updateRushUI();
        showToast('🟢 Kitchen reopened! Customers can now place orders on the homepage.', 'success');
      } catch (err) {
        console.error('[Admin] resumeOrders error:', err);
        dataService.settingsCache = prevSettings;
        localStorage.setItem('quickbite_settings', JSON.stringify(prevSettings));
        updateRushUI();
        showToast(`⚠️ Resume orders error: ${err?.message || 'Failed to sync to cloud'}`, 'error');
      }
    });
  }

  function formatStorePhoneNumber(raw) {
    if (!raw) return '';
    const digits = String(raw).replace(/\D/g, '');
    if (digits.length === 10) {
      return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
    }
    if (digits.length === 11 && digits.startsWith('0')) {
      return `+91 ${digits.slice(1, 6)} ${digits.slice(6)}`;
    }
    if (digits.length === 12 && digits.startsWith('91')) {
      return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`;
    }
    return String(raw).trim();
  }

  // Save store hours form
  if (formStoreHours) {
    formStoreHours.addEventListener('submit', async (e) => {
      e.preventDefault();

      function normalizeTimeStr(val, defaultVal) {
        if (!val) return defaultVal;
        const str = String(val).trim();
        const m = str.match(/^(\d{1,2}):?(\d{2})?\s*(am|pm)?$/i);
        if (!m) return defaultVal;
        let h = parseInt(m[1], 10);
        let mins = m[2] ? parseInt(m[2], 10) : 0;
        if (isNaN(h) || isNaN(mins) || mins < 0 || mins > 59) return defaultVal;
        let period = m[3] ? m[3].toUpperCase() : null;
        if (period) {
          if (h < 1 || h > 12) return defaultVal;
        } else {
          if (h < 0 || h > 23) return defaultVal;
          if (h >= 12) {
            period = 'PM';
            if (h > 12) h -= 12;
          } else {
            period = 'AM';
            if (h === 0) h = 12;
          }
        }
        return `${h}:${String(mins).padStart(2, '0')} ${period}`;
      }

      const openT = normalizeTimeStr(inputOpenTime?.value?.trim(), '11:00 AM');
      const closeT = normalizeTimeStr(inputCloseTime?.value?.trim(), '11:00 PM');
      if (inputOpenTime) inputOpenTime.value = openT;
      if (inputCloseTime) inputCloseTime.value = closeT;
      const typedRawPhone = inputRestaurantPhone?.value?.trim() || '';
      const rawNotice = inputStatusNotice?.value?.trim() || '';
      const noticeT = (!rawNotice || /^Open Now(\s*[:–-].*)?$/i.test(rawNotice))
        ? `Open Now: ${openT} – ${closeT} • Delivery & Pickup`
        : rawNotice;
      const hasStoreOpenInput = Boolean(inputStoreOpen);
      const typedStoreIsOpen = inputStoreOpen ? inputStoreOpen.checked : undefined;
      const storeReason = inputStoreClosedReason?.value?.trim() || '';

      const saveBtn = document.getElementById('btn-save-hours');
      if (saveBtn?.disabled) return;
      const originalBtnHtml = saveBtn ? saveBtn.innerHTML : '';
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
      }

      if (!(await ensureLiveSettingsSyncedForSave())) {
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.innerHTML = originalBtnHtml;
        }
        return;
      }

      const current = dataService.getSettings();
      const rawPhone = typedRawPhone || current.restaurantPhone || current.helpline || '+91 98450 12345';
      const restPhone = formatStorePhoneNumber(rawPhone);
      if (inputRestaurantPhone) inputRestaurantPhone.value = restPhone;
      const radiusKm = Number(current.deliveryRadiusKm || 7);
      const storeIsOpen = hasStoreOpenInput ? typedStoreIsOpen : (current.storeOpen !== false);

      const hoursPatch = {
        storeOpen: storeIsOpen,
        storeClosedReason: storeReason,
        openTime: openT,
        closeTime: closeT,
        restaurantPhone: restPhone,
        helpline: restPhone,
        statusNotice: noticeT
      };

      try {
        const res = await dataService.patchSettings(hoursPatch);
        assertCloudSettingsSynced(res);
        if (typeof syncHoursSummaryChips === 'function') {
          syncHoursSummaryChips();
        }
        // Auto-close operating timings panel on save
        document.querySelector('.btn-close-hours-panel[data-target="hours-card-schedule"]')?.click();
        showToast('💾 Store operating timings, notice & helpline updated!', 'success');
        if (saveBtn) {
          saveBtn.innerHTML = '<i class="fa-solid fa-check"></i> Saved!';
          setTimeout(() => {
            saveBtn.disabled = false;
            saveBtn.innerHTML = originalBtnHtml;
          }, 1500);
        }
      } catch (err) {
        console.error('[Admin] Error saving store settings:', err);
        dataService.settingsCache = current;
        localStorage.setItem('quickbite_settings', JSON.stringify(current));
        if (typeof syncHoursSummaryChips === 'function') {
          syncHoursSummaryChips();
        }
        showToast(`⚠️ Settings error: ${err?.message || 'Failed to persist to cloud'}`, 'error');
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.innerHTML = originalBtnHtml;
        }
      }
    });
  }

  function refreshKitchenDualZoneControls() {
    const zoneState = syncDualZoneSliderUI({
      baseInput: deliveryBaseRadiusSlider,
      maxInput: deliveryRadiusSlider,
      baseValEl: baseRadiusSliderVal,
      maxValEl: radiusSliderVal,
      fillBaseEl: dualRangeFillBase,
      fillExtEl: dualRangeFillExt,
      rateInput: inputDeliveryExtraPerKm,
      breakdownEl: deliveryDistanceBreakdownMsg,
      presetBtns: radiusPresetBtns,
      originLabel: 'Card 1'
    });
    syncCodDistanceSliderUI({
      toggleEl: inputCodDistanceLimitEnabled,
      controlsWrapEl: kitchenCodControlsWrap,
      sliderEl: codDistanceLimitSlider,
      valEl: codSliderVal,
      infoEl: codDistanceInfoText,
      presetBtns: codPresetBtns,
      maxDeliveryKm: zoneState.maxKm,
      scopeLabel: 'kitchen'
    });
    if (typeof syncDeliverySummaryChips === 'function') {
      syncDeliverySummaryChips();
    }
    return zoneState;
  }

  // Dual-Dot Delivery Distance Slider Listeners
  if (deliveryBaseRadiusSlider) {
    deliveryBaseRadiusSlider.addEventListener('input', () => {
      const maxKm = Number(deliveryRadiusSlider?.value || 7);
      if (Number(deliveryBaseRadiusSlider.value) > maxKm) {
        deliveryBaseRadiusSlider.value = maxKm;
      }
      refreshKitchenDualZoneControls();
    });
  }
  if (deliveryRadiusSlider) {
    deliveryRadiusSlider.addEventListener('input', () => {
      const maxKm = Number(deliveryRadiusSlider.value || 7);
      if (deliveryBaseRadiusSlider && Number(deliveryBaseRadiusSlider.value) > maxKm) {
        deliveryBaseRadiusSlider.value = maxKm;
      }
      refreshKitchenDualZoneControls();
    });
  }
  if (btnBaseKmMinus) {
    btnBaseKmMinus.addEventListener('click', () => {
      if (!deliveryBaseRadiusSlider) return;
      deliveryBaseRadiusSlider.value = Math.max(1, Number(deliveryBaseRadiusSlider.value || 1) - 1);
      refreshKitchenDualZoneControls();
    });
  }
  if (btnBaseKmPlus) {
    btnBaseKmPlus.addEventListener('click', () => {
      if (!deliveryBaseRadiusSlider || !deliveryRadiusSlider) return;
      const maxKm = Number(deliveryRadiusSlider.value || 7);
      deliveryBaseRadiusSlider.value = Math.min(maxKm, Number(deliveryBaseRadiusSlider.value || 1) + 1);
      refreshKitchenDualZoneControls();
    });
  }
  if (btnMaxKmMinus) {
    btnMaxKmMinus.addEventListener('click', () => {
      if (!deliveryRadiusSlider) return;
      const nextMax = Math.max(1, Number(deliveryRadiusSlider.value || 7) - 1);
      deliveryRadiusSlider.value = nextMax;
      if (deliveryBaseRadiusSlider && Number(deliveryBaseRadiusSlider.value) > nextMax) {
        deliveryBaseRadiusSlider.value = nextMax;
      }
      refreshKitchenDualZoneControls();
    });
  }
  if (btnMaxKmPlus) {
    btnMaxKmPlus.addEventListener('click', () => {
      if (!deliveryRadiusSlider) return;
      deliveryRadiusSlider.value = Math.min(30, Number(deliveryRadiusSlider.value || 7) + 1);
      refreshKitchenDualZoneControls();
    });
  }
  if (inputDeliveryExtraPerKm) {
    inputDeliveryExtraPerKm.addEventListener('input', refreshKitchenDualZoneControls);
  }
  if (inputCodDistanceLimitEnabled) {
    inputCodDistanceLimitEnabled.addEventListener('change', refreshKitchenDualZoneControls);
  }
  if (codDistanceLimitSlider) {
    codDistanceLimitSlider.addEventListener('input', refreshKitchenDualZoneControls);
  }
  codPresetBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const km = Number(btn.getAttribute('data-km'));
      if (codDistanceLimitSlider) codDistanceLimitSlider.value = km;
      if (inputCodDistanceLimitEnabled && !inputCodDistanceLimitEnabled.checked) {
        inputCodDistanceLimitEnabled.checked = true;
      }
      refreshKitchenDualZoneControls();
    });
  });

  // Delivery Radius Preset Buttons (Max Limit)
  radiusPresetBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const km = Number(btn.getAttribute('data-km'));
      if (deliveryRadiusSlider) deliveryRadiusSlider.value = km;
      if (deliveryBaseRadiusSlider && Number(deliveryBaseRadiusSlider.value) > km) {
        deliveryBaseRadiusSlider.value = km;
      }
      refreshKitchenDualZoneControls();
    });
  });

  // Save Delivery Radius Button
  if (btnSaveRadius) {
    btnSaveRadius.addEventListener('click', async () => {
      const km = Number(deliveryRadiusSlider?.value || 7);
      const baseKm = Math.min(km, Math.max(1, Number(deliveryBaseRadiusSlider?.value || Math.min(3, km))));
      const extraPerKmFee = Math.max(0, Math.round((Number(inputDeliveryExtraPerKm?.value) || 0) * 100) / 100);
      const codDistanceLimitEnabled = Boolean(inputCodDistanceLimitEnabled?.checked);
      const codMaxDistanceKm = Math.max(1, Math.min(30, Number(codDistanceLimitSlider?.value || 3)));
      if (!(await ensureLiveSettingsSyncedForSave())) return;
      const prevSettings = { ...(dataService.getSettings() || {}) };
      try {
        const res = await dataService.setDeliveryRadius({
          baseRadiusKm: baseKm,
          maxRadiusKm: km,
          extraPerKmFee,
          codDistanceLimitEnabled,
          codMaxDistanceKm
        });
        assertCloudSettingsSynced(res);
        if (typeof syncDeliverySummaryChips === 'function') {
          syncDeliverySummaryChips();
        }
        // Auto-close delivery radius panel on save
        document.querySelector('.btn-close-delivery-panel[data-target="delivery-card-radius"]')?.click();
        const extraStr = extraPerKmFee > 0 && km > baseKm ? ` (${baseKm} km base, +₹${extraPerKmFee}/km up to ${km} km)` : '';
        const codStr = codDistanceLimitEnabled ? ` • COD ≤ ${codMaxDistanceKm} km` : '';
        showToast(`🛵 Maximum delivery radius saved: Up to ${km} km${extraStr}${codStr}!`, 'success');
      } catch (err) {
        console.error('[Admin] setDeliveryRadius error:', err);
        dataService.settingsCache = prevSettings;
        localStorage.setItem('quickbite_settings', JSON.stringify(prevSettings));
        if (typeof syncDeliverySummaryChips === 'function') {
          syncDeliverySummaryChips();
        }
        showToast(`⚠️ Delivery radius error: ${err?.message || 'Failed to sync to cloud'}`, 'error');
      }
    });
  }

  // Discount Type tab clicks
  if (btnTypePercent) {
    btnTypePercent.addEventListener('click', () => setDiscountType('percent'));
  }
  if (btnTypeFlat) {
    btnTypeFlat.addEventListener('click', () => setDiscountType('flat'));
  }

  // Min Order preset button clicks
  minOrderPresetsContainer?.querySelectorAll('.min-order-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const min = Number(btn.getAttribute('data-min'));
      if (inputOfferMinOrder) inputOfferMinOrder.value = min;
      minOrderPresetsContainer.querySelectorAll('.min-order-preset-btn').forEach(b => b.classList.toggle('active', b === btn));
      updateOfferPreview();
    });
  });

  // Free delivery threshold preset button clicks
  thresholdPresetsContainer?.querySelectorAll('.threshold-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const th = Number(btn.getAttribute('data-thresh'));
      if (inputFreeDeliveryThreshold) inputFreeDeliveryThreshold.value = th;
      thresholdPresetsContainer.querySelectorAll('.threshold-preset-btn').forEach(b => b.classList.toggle('active', b === btn));
      updateDeliveryPreview();
    });
  });

  // Minimum Order Value (MOV) preset button clicks
  movPresetsContainer?.querySelectorAll('.mov-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const mov = Number(btn.getAttribute('data-mov'));
      if (inputMinOrderValue) inputMinOrderValue.value = mov;
      movPresetsContainer.querySelectorAll('.mov-preset-btn').forEach(b => b.classList.toggle('active', b === btn));
      updateDeliveryPreview();
    });
  });

  // Toggle Free Delivery Threshold content opacity
  if (inputFreeDeliveryEnabled) {
    inputFreeDeliveryEnabled.addEventListener('change', () => {
      const wrap = document.getElementById('free-delivery-threshold-wrap');
      if (wrap) wrap.style.opacity = inputFreeDeliveryEnabled.checked ? '1' : '0.4';
      updateDeliveryPreview();
    });
  }

  // Real-time input updates for offer preview
  [inputOfferActive, inputOfferCode, inputOfferDiscount, inputOfferMinOrder, inputOfferTitle, inputOfferSubtext, inputOfferFreeDelivery].forEach(input => {
    if (input) {
      input.addEventListener('input', () => {
        if (input === inputOfferCode && inputOfferCode.value) {
          inputOfferCode.value = inputOfferCode.value.toUpperCase();
        }
        if (input === inputOfferDiscount) {
          const val = Number(inputOfferDiscount.value);
          discountPresetsContainer?.querySelectorAll('.offer-preset-btn').forEach(b => b.classList.toggle('active', Number(b.getAttribute('data-val')) === val));
        }
        if (input === inputOfferMinOrder) {
          const val = Number(inputOfferMinOrder.value);
          minOrderPresetsContainer?.querySelectorAll('.min-order-preset-btn').forEach(b => b.classList.toggle('active', Number(b.getAttribute('data-min')) === val));
        }
        updateOfferPreview();
      });
      input.addEventListener('change', updateOfferPreview);
    }
  });

  // Real-time input updates for delivery preview
  [inputFreeDeliveryEnabled, inputFreeDeliveryThreshold, inputMinOrderValue, inputDeliveryFeeStandard, inputMaxActiveOrders].forEach(input => {
    if (input) {
      input.addEventListener('input', () => {
        if (input === inputFreeDeliveryThreshold) {
          const val = Number(inputFreeDeliveryThreshold.value);
          thresholdPresetsContainer?.querySelectorAll('.threshold-preset-btn').forEach(b => b.classList.toggle('active', Number(b.getAttribute('data-thresh')) === val));
        }
        if (input === inputMinOrderValue) {
          const val = Number(inputMinOrderValue.value);
          movPresetsContainer?.querySelectorAll('.mov-preset-btn').forEach(b => b.classList.toggle('active', Number(b.getAttribute('data-mov')) === val));
        }
        if (input === inputMaxActiveOrders) {
          const val = Number(inputMaxActiveOrders.value);
          maxOrdersPresetsContainer?.querySelectorAll('.max-orders-preset-btn').forEach(b => b.classList.toggle('active', Number(b.getAttribute('data-limit')) === val));
        }
        updateDeliveryPreview();
      });
      input.addEventListener('change', updateDeliveryPreview);
    }
  });

  // Save promotional offer form
  if (formStoreOffer) {
    formStoreOffer.addEventListener('submit', async (e) => {
      e.preventDefault();
      const active = inputOfferActive ? inputOfferActive.checked : true;
      const code = (inputOfferCode?.value || 'SAVERA20').trim().toUpperCase() || 'SAVERA20';
      const type = inputOfferType?.value === 'flat' ? 'flat' : 'percent';
      const rawDiscount = Number(inputOfferDiscount?.value || (type === 'flat' ? 100 : 20));
      const discount = type === 'flat' ? Math.max(1, Math.min(10000, rawDiscount)) : Math.max(1, Math.min(100, rawDiscount));
      const minOrder = Math.max(0, Number(inputOfferMinOrder?.value || 0));
      const title = inputOfferTitle?.value?.trim() || 'Craving Savera Paradise? Get Special Discount Today!';
      const subtext = inputOfferSubtext?.value?.trim() || 'Use coupon code at checkout for special discount.';
      const freeDelivWithCoupon = inputOfferFreeDelivery ? inputOfferFreeDelivery.checked : true;

      const saveBtn = document.getElementById('btn-save-offer');
      const origHtml = saveBtn ? saveBtn.innerHTML : '';
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
      }

      if (!(await ensureLiveSettingsSyncedForSave())) {
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.innerHTML = origHtml;
        }
        return;
      }

      const prevSettings = { ...(dataService.getSettings() || {}) };
      try {
        const res = await dataService.setOffer({
          offerActive: active,
          offerCode: code,
          offerDiscountType: type,
          offerDiscountPercent: type === 'percent' ? discount : 20,
          offerDiscountAmount: type === 'flat' ? discount : 100,
          offerMinOrder: minOrder,
          offerTitle: title,
          offerSubtext: subtext,
          offerFreeDelivery: freeDelivWithCoupon
        });
        assertCloudSettingsSynced(res);

        updateOfferPreview();
        const discLabel = type === 'flat' ? `₹${discount} OFF` : `${discount}% OFF`;
        const minMsg = minOrder > 0 ? ` on orders above ₹${minOrder}` : '';
        // Auto-close promo offer panel on save
        document.querySelector('.btn-close-offer-panel[data-target="offer-card-promo"]')?.click();
        showToast(`🎉 Settings saved! Coupon ${code} (${discLabel}${minMsg}) is now active.`, 'success');
        if (saveBtn) {
          saveBtn.innerHTML = '<i class="fa-solid fa-check"></i> Saved!';
          setTimeout(() => {
            saveBtn.disabled = false;
            saveBtn.innerHTML = origHtml;
          }, 1500);
        }
      } catch (err) {
        console.error('[Admin] Error saving offer settings:', err);
        dataService.settingsCache = prevSettings;
        try { localStorage.setItem('quickbite_settings', JSON.stringify(prevSettings)); } catch (_) {}
        updateOfferPreview();
        showToast(`⚠️ Could not sync settings to cloud: ${err?.message || 'Check connection'}`, 'error');
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.innerHTML = origHtml;
        }
      }
    });
  }

  if (btnSaveOffer && formStoreOffer) {
    btnSaveOffer.addEventListener('click', (e) => {
      e.preventDefault();
      if (typeof formStoreOffer.requestSubmit === 'function') {
        formStoreOffer.requestSubmit();
      } else {
        formStoreOffer.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      }
    });
  }

  // Save unlocked deals form
  if (formUnlockedDeals) {
    formUnlockedDeals.addEventListener('submit', async (e) => {
      e.preventDefault();
      const isEnabled = inputUnlockedDealsActive ? inputUnlockedDealsActive.checked : false;
      const rawMin = Number(inputUnlockedDealsMin?.value);
      const minOrder = Number.isFinite(rawMin) && rawMin >= 10 ? Math.round(rawMin) : 199;
      const rawPct = Number(inputUnlockedDealsPct?.value);
      const discountPct = Number.isFinite(rawPct) && rawPct >= 1 ? Math.min(50, Math.round(rawPct)) : 15;
      const title = inputUnlockedDealsTitle?.value?.trim() || 'Wholesale Club Deals';
      const subtext = inputUnlockedDealsSubtext?.value?.trim() || `Shop for ₹${minOrder} to unlock special menu prices!`;

      const saveBtn = document.getElementById('btn-save-unlocked-deals');
      const origHtml = saveBtn ? saveBtn.innerHTML : '';
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
      }

      if (!(await ensureLiveSettingsSyncedForSave())) {
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.innerHTML = origHtml;
        }
        return;
      }

      const prevSettings = { ...(dataService.getSettings() || {}) };
      try {
        const res = await dataService.setUnlockedDeals({
          unlockedDealsEnabled: isEnabled,
          unlockedDealsMinOrder: minOrder,
          unlockedDealsDiscountPct: discountPct,
          unlockedDealsTitle: title,
          unlockedDealsSubtext: subtext
        });
        assertCloudSettingsSynced(res);

        updateUnlockedDealsPreview();
        const statusMsg = isEnabled ? `Active (${discountPct}% OFF above ₹${minOrder})` : 'Disabled';
        // Auto-close unlocked deals panel on save
        document.querySelector('.btn-close-offer-panel[data-target="offer-card-unlocked"]')?.click();
        showToast(`🎉 Unlocked Deals saved! Status: ${statusMsg}`, 'success');
        if (saveBtn) {
          saveBtn.innerHTML = '<i class="fa-solid fa-check"></i> Saved!';
          setTimeout(() => {
            saveBtn.disabled = false;
            saveBtn.innerHTML = origHtml;
          }, 1500);
        }
      } catch (err) {
        console.error('[Admin] Error saving unlocked deals settings:', err);
        dataService.settingsCache = prevSettings;
        try { localStorage.setItem('quickbite_settings', JSON.stringify(prevSettings)); } catch (_) {}
        updateUnlockedDealsPreview();
        showToast(`⚠️ Could not sync deals settings to cloud: ${err?.message || 'Check connection'}`, 'error');
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.innerHTML = origHtml;
        }
      }
    });

    [inputUnlockedDealsActive, inputUnlockedDealsMin, inputUnlockedDealsPct, inputUnlockedDealsTitle, inputUnlockedDealsSubtext].forEach(input => {
      if (input) {
        input.addEventListener('input', updateUnlockedDealsPreview);
        input.addEventListener('change', updateUnlockedDealsPreview);
      }
    });

    document.querySelectorAll('#unlocked-min-presets .unlocked-min-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const val = Number(btn.getAttribute('data-val'));
        if (inputUnlockedDealsMin) inputUnlockedDealsMin.value = val;
        document.querySelectorAll('#unlocked-min-presets .unlocked-min-btn').forEach(b => b.classList.toggle('active', b === btn));
        if (inputUnlockedDealsSubtext) {
          const cur = inputUnlockedDealsSubtext.value || '';
          if (!cur || /^Shop for ₹\d+ to unlock special menu prices!$/i.test(cur)) {
            inputUnlockedDealsSubtext.value = `Shop for ₹${val} to unlock special menu prices!`;
          }
        }
        updateUnlockedDealsPreview();
      });
    });

    document.querySelectorAll('#unlocked-pct-presets .unlocked-pct-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const val = Number(btn.getAttribute('data-val'));
        if (inputUnlockedDealsPct) inputUnlockedDealsPct.value = val;
        document.querySelectorAll('#unlocked-pct-presets .unlocked-pct-btn').forEach(b => b.classList.toggle('active', b === btn));
        updateUnlockedDealsPreview();
      });
    });
  }

  if (btnSaveUnlockedDeals && formUnlockedDeals) {
    btnSaveUnlockedDeals.addEventListener('click', (e) => {
      e.preventDefault();
      formUnlockedDeals.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
  }

  // ========================================================
  // 5B. COLLAPSIBLE ACCORDION FOR OFFERS SETTINGS HUB
  // ========================================================
  function initOffersAccordion() {
    const promoCard = document.getElementById('offer-card-promo');
    const unlockedCard = document.getElementById('offer-card-unlocked');
    const btnPromo = document.getElementById('btn-toggle-promo-offer');
    const btnUnlocked = document.getElementById('btn-toggle-unlocked-deals');
    const bodyPromo = document.getElementById('offer-body-promo');
    const bodyUnlocked = document.getElementById('offer-body-unlocked');
    const headerPromo = document.getElementById('offer-header-promo');
    const headerUnlocked = document.getElementById('offer-header-unlocked');

    function toggleOfferCard(card, body, btn, forceOpen = null) {
      if (!card || !body || !btn) return;
      const isOpen = card.classList.contains('is-open');
      const shouldOpen = forceOpen !== null ? forceOpen : !isOpen;

      if (shouldOpen) {
        // When opening one card, collapse the other to save viewport space and avoid scrolling
        if (card === promoCard) {
          toggleOfferCard(unlockedCard, bodyUnlocked, btnUnlocked, false);
        } else if (card === unlockedCard) {
          toggleOfferCard(promoCard, bodyPromo, btnPromo, false);
        }
      }

      card.classList.toggle('is-open', shouldOpen);
      btn.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
      const header = card.querySelector('.offer-collapsible-header');
      if (header) {
        header.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
      }
      const textSpan = btn.querySelector('.toggle-btn-text');
      if (textSpan) {
        textSpan.textContent = shouldOpen ? 'Close Settings' : 'Edit Settings';
      }
      body.style.display = shouldOpen ? 'block' : 'none';
    }

    if (btnPromo) {
      btnPromo.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleOfferCard(promoCard, bodyPromo, btnPromo);
      });
    }
    if (headerPromo) {
      headerPromo.addEventListener('click', (e) => {
        if (e.target.closest('button, input, select, a, label')) return;
        toggleOfferCard(promoCard, bodyPromo, btnPromo);
      });
      headerPromo.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          if (e.target.closest('button, input, select, a, label')) return;
          e.preventDefault();
          toggleOfferCard(promoCard, bodyPromo, btnPromo);
        }
      });
    }

    if (btnUnlocked) {
      btnUnlocked.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleOfferCard(unlockedCard, bodyUnlocked, btnUnlocked);
      });
    }
    if (headerUnlocked) {
      headerUnlocked.addEventListener('click', (e) => {
        if (e.target.closest('button, input, select, a, label')) return;
        toggleOfferCard(unlockedCard, bodyUnlocked, btnUnlocked);
      });
      headerUnlocked.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          if (e.target.closest('button, input, select, a, label')) return;
          e.preventDefault();
          toggleOfferCard(unlockedCard, bodyUnlocked, btnUnlocked);
        }
      });
    }

    // Close buttons inside expanded forms
    document.querySelectorAll('.btn-close-offer-panel').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const targetId = btn.getAttribute('data-target');
        if (targetId === 'offer-card-promo') {
          toggleOfferCard(promoCard, bodyPromo, btnPromo, false);
        } else if (targetId === 'offer-card-unlocked') {
          toggleOfferCard(unlockedCard, bodyUnlocked, btnUnlocked, false);
        }
      });
    });

    // Initialize both cards collapsed by default so view is compact and fits without scrolling
    toggleOfferCard(promoCard, bodyPromo, btnPromo, false);
    toggleOfferCard(unlockedCard, bodyUnlocked, btnUnlocked, false);
  }

  initOffersAccordion();

  // ========================================================
  // 5C. SUMMARY CHIPS SYNCHRONIZERS FOR HOURS & DELIVERY
  // ========================================================
  function syncHoursSummaryChips() {
    const settings = dataService.getSettings();
    const isClosed = settings.storeOpen === false || (typeof dataService.isStoreOpen === 'function' && !dataService.isStoreOpen());
    const isPaused = !isClosed && settings.isRushPaused && settings.pauseUntil && Date.now() < settings.pauseUntil;

    const isMaintenance = typeof dataService.isUnderMaintenance === 'function' && dataService.isUnderMaintenance();

    // 1. Kitchen Rush Snooze chips
    const summaryRushStatus = document.getElementById('summary-rush-status');
    const summaryRushMins = document.getElementById('summary-rush-mins');
    const summaryRushReason = document.getElementById('summary-rush-reason');

    if (summaryRushStatus) {
      if (isMaintenance) {
        summaryRushStatus.textContent = 'Maintenance Till 12:30 PM';
      } else if (isClosed) {
        summaryRushStatus.textContent = 'Store Closed';
      } else if (isPaused) {
        const remainingMs = Math.max(0, settings.pauseUntil - Date.now());
        const mins = Math.ceil(remainingMs / 60000);
        summaryRushStatus.textContent = `Paused (${mins}m left)`;
      } else {
        summaryRushStatus.textContent = 'Kitchen Online';
      }
    }

    if (summaryRushMins) {
      const minsVal = Number(rushRangeSlider?.value || settings.pauseMinutes || 20);
      summaryRushMins.textContent = `${minsVal} Mins`;
    }

    if (summaryRushReason) {
      const reasonText = (rushReasonInput?.value || settings.pauseReason || 'High kitchen rush').trim();
      summaryRushReason.textContent = reasonText.length > 30 ? reasonText.slice(0, 27) + '...' : reasonText;
    }

    // 2. Daily Operating Timings & Helpline chips
    const summaryScheduleStatus = document.getElementById('summary-schedule-status');
    const summaryScheduleHours = document.getElementById('summary-schedule-hours');
    const summarySchedulePhone = document.getElementById('summary-schedule-phone');
    const scheduleStatusBadge = document.getElementById('schedule-status-badge');

    const masterToggleOn = inputStoreOpen ? inputStoreOpen.checked : (settings.storeOpen !== false);
    const clockOpen = typeof dataService.isStoreOpen === 'function' ? dataService.isStoreOpen() : masterToggleOn;
    const storeIsOpen = masterToggleOn && clockOpen;
    const openTime = inputOpenTime?.value?.trim() || settings.openTime || '11:00 AM';
    const closeTime = inputCloseTime?.value?.trim() || settings.closeTime || '11:00 PM';
    const rawPhone = inputRestaurantPhone?.value?.trim() || settings.restaurantPhone || settings.helpline || '+91 98450 12345';
    const phoneFormatted = formatStorePhoneNumber(rawPhone);

    if (summaryScheduleStatus) {
      if (!masterToggleOn) {
        summaryScheduleStatus.textContent = 'Store Closed';
        summaryScheduleStatus.style.color = '#ef4444';
      } else if (isMaintenance) {
        summaryScheduleStatus.textContent = 'Under Maintenance (Till 12:30 PM)';
        summaryScheduleStatus.style.color = '#f59e0b';
      } else if (!clockOpen) {
        summaryScheduleStatus.textContent = `Scheduled Closed (Opens ${openTime})`;
        summaryScheduleStatus.style.color = '#f59e0b';
      } else {
        summaryScheduleStatus.textContent = 'Store Open';
        summaryScheduleStatus.style.color = 'var(--color-success, #16a34a)';
      }
    }

    if (summaryScheduleHours) {
      summaryScheduleHours.textContent = `${openTime} – ${closeTime}`;
    }

    if (summarySchedulePhone) {
      summarySchedulePhone.textContent = phoneFormatted;
    }

    if (scheduleStatusBadge) {
      if (!masterToggleOn) {
        scheduleStatusBadge.textContent = 'Closed';
        scheduleStatusBadge.style.background = '#FEE2E2';
        scheduleStatusBadge.style.color = '#991B1B';
      } else if (isMaintenance) {
        scheduleStatusBadge.textContent = 'Maintenance Till 12:30 PM';
        scheduleStatusBadge.style.background = '#FEF3C7';
        scheduleStatusBadge.style.color = '#92400E';
      } else if (!clockOpen) {
        scheduleStatusBadge.textContent = `Opens ${openTime}`;
        scheduleStatusBadge.style.background = '#FEF3C7';
        scheduleStatusBadge.style.color = '#92400E';
      } else {
        scheduleStatusBadge.textContent = 'Open';
        scheduleStatusBadge.style.background = '#D1FAE5';
        scheduleStatusBadge.style.color = '#065F46';
      }
    }

    // 3. Kitchen Dispatch Mode chips
    if (typeof updateDirectDispatchUI === 'function') {
      updateDirectDispatchUI();
    }

    // 3b. Cash on Delivery (COD) Global Control chips
    if (typeof updateCodControlUI === 'function') {
      updateCodControlUI();
    }

    // 4. Kitchen Preparing Time chips
    if (typeof syncKitchenPrepPreview === 'function') {
      syncKitchenPrepPreview(settings);
    }
  }

  function syncDeliverySummaryChips() {
    const settings = dataService.getSettings();

    // 1. Delivery Options & Minimum Order Requirements chips
    const summaryFree = document.getElementById('summary-delivery-free');
    const summaryFee = document.getElementById('summary-delivery-fee');
    const summaryMov = document.getElementById('summary-delivery-mov');
    const summaryMaxOrders = document.getElementById('summary-delivery-max-orders');
    const deliveryStatusBadge = document.getElementById('delivery-status-badge');

    const freeEnabled = inputFreeDeliveryEnabled ? inputFreeDeliveryEnabled.checked : (settings.freeDeliveryEnabled !== false);
    const freeThreshold = inputFreeDeliveryThreshold && inputFreeDeliveryThreshold.value !== '' ? Math.max(0, Number(inputFreeDeliveryThreshold.value)) : (settings.freeDeliveryThreshold !== undefined ? settings.freeDeliveryThreshold : 250);
    const stdFee = inputDeliveryFeeStandard && inputDeliveryFeeStandard.value !== '' ? Math.max(0, Number(inputDeliveryFeeStandard.value)) : (settings.deliveryFeeStandard !== undefined ? settings.deliveryFeeStandard : 40);
    const mov = inputMinOrderValue && inputMinOrderValue.value !== '' ? Math.max(0, Number(inputMinOrderValue.value)) : (settings.minOrderValue !== undefined ? settings.minOrderValue : (settings.minOrder ?? 0));
    const maxActive = inputMaxActiveOrders ? Number(inputMaxActiveOrders.value || 2) : (settings.maxActiveOrdersPerCustomer !== undefined ? settings.maxActiveOrdersPerCustomer : 2);

    if (summaryFree) {
      if (!freeEnabled) {
        summaryFree.textContent = 'Disabled';
      } else if (freeThreshold === 0) {
        summaryFree.textContent = 'Free for All (₹0)';
      } else {
        summaryFree.textContent = `₹${freeThreshold}`;
      }
    }
    if (summaryFee) {
      summaryFee.textContent = `₹${stdFee}`;
    }
    if (summaryMov) {
      summaryMov.textContent = mov > 0 ? `₹${mov}` : '₹0 (No Limit)';
    }
    if (summaryMaxOrders) {
      summaryMaxOrders.textContent = `${maxActive} Active`;
    }
    if (deliveryStatusBadge) {
      deliveryStatusBadge.textContent = freeEnabled ? 'Active' : 'Disabled';
      if (freeEnabled) {
        deliveryStatusBadge.style.background = '#D1FAE5';
        deliveryStatusBadge.style.color = '#065F46';
        deliveryStatusBadge.classList.remove('paused');
      } else {
        deliveryStatusBadge.style.background = '#F3F4F6';
        deliveryStatusBadge.style.color = '#6B7280';
        deliveryStatusBadge.classList.add('paused');
      }
    }

    // 2. Delivery Radius & COD Limit chips
    const currentRadius = Number(deliveryRadiusSlider?.value || settings.deliveryRadiusKm || 7);
    const currentBaseRadius = Math.min(currentRadius, Number(deliveryBaseRadiusSlider?.value || settings.deliveryBaseRadiusKm || Math.min(3, currentRadius)));
    const currentExtraRate = Math.max(0, Number(inputDeliveryExtraPerKm?.value !== undefined && inputDeliveryExtraPerKm?.value !== '' ? inputDeliveryExtraPerKm.value : (settings.deliveryExtraPerKmFee || 0)));
    const currentCodOn = inputCodDistanceLimitEnabled ? Boolean(inputCodDistanceLimitEnabled.checked) : Boolean(settings.codDistanceLimitEnabled);
    const currentCodKm = Number(codDistanceLimitSlider?.value || settings.codMaxDistanceKm || 3);

    const summaryBaseRadius = document.getElementById('summary-delivery-base-radius');
    const summaryRadius = document.getElementById('summary-delivery-radius');
    const summaryExtraRate = document.getElementById('summary-delivery-extra-rate');
    const summaryCodLimit = document.getElementById('summary-delivery-cod-limit');
    const deliveryRadiusBadge = document.getElementById('delivery-radius-badge');
    if (summaryBaseRadius) summaryBaseRadius.textContent = `${currentBaseRadius} km`;
    if (summaryRadius) summaryRadius.textContent = `${currentRadius} km`;
    if (summaryExtraRate) summaryExtraRate.textContent = currentExtraRate > 0 ? `₹${currentExtraRate}/km` : '₹0/km';
    if (summaryCodLimit) summaryCodLimit.textContent = currentCodOn ? `Up to ${currentCodKm} km` : 'All Zones';
    if (deliveryRadiusBadge) {
      deliveryRadiusBadge.textContent = (currentExtraRate > 0 && currentRadius > currentBaseRadius)
        ? `${currentBaseRadius}–${currentRadius} KM • +₹${currentExtraRate}/km`
        : `${currentRadius} KM Limit`;
    }

    // 3. Delivery Fleet chip
    const riders = (typeof dataService.getRiders === 'function' ? dataService.getRiders() : []) || [];
    const activeRoster = riders.filter(r => r && String(r.status || 'online').toLowerCase() !== 'inactive');
    const onDutyCount = activeRoster.filter(r => String(r.status || 'online').toLowerCase() !== 'offline').length;
    const summaryFleetActive = document.getElementById('summary-fleet-active');
    const fleetBadge = document.getElementById('admin-riders-count-badge');
    if (summaryFleetActive) {
      summaryFleetActive.textContent = activeRoster.length > 0 ? `${onDutyCount}/${activeRoster.length} On Duty` : '0 Riders';
    }
    if (fleetBadge) {
      fleetBadge.textContent = activeRoster.length > 0 ? `${onDutyCount}/${activeRoster.length} On Duty` : '0 Riders';
    }
  }

  // ========================================================
  // 5D. COLLAPSIBLE ACCORDION FOR STORE HOURS & RUSH
  // ========================================================
  function initHoursAccordion() {
    const hoursCards = [
      {
        id: 'hours-card-rush',
        card: document.getElementById('hours-card-rush'),
        btn: document.getElementById('btn-toggle-rush'),
        body: document.getElementById('hours-body-rush'),
        header: document.getElementById('hours-header-rush')
      },
      {
        id: 'hours-card-schedule',
        card: document.getElementById('hours-card-schedule'),
        btn: document.getElementById('btn-toggle-schedule'),
        body: document.getElementById('hours-body-schedule'),
        header: document.getElementById('hours-header-schedule')
      },
      {
        id: 'hours-card-dispatch',
        card: document.getElementById('hours-card-dispatch'),
        btn: document.getElementById('btn-toggle-dispatch'),
        body: document.getElementById('hours-body-dispatch'),
        header: document.getElementById('hours-header-dispatch')
      },
      {
        id: 'hours-card-cod',
        card: document.getElementById('hours-card-cod'),
        btn: document.getElementById('btn-toggle-cod'),
        body: document.getElementById('hours-body-cod'),
        header: document.getElementById('hours-header-cod')
      },
      {
        id: 'hours-card-prep',
        card: document.getElementById('hours-card-prep'),
        btn: document.getElementById('btn-toggle-prep'),
        body: document.getElementById('hours-body-prep'),
        header: document.getElementById('hours-header-prep')
      }
    ];

    function toggleHoursCard(card, body, btn, forceOpen = null, header = null) {
      if (!card || !body || !btn) return;
      const isOpen = card.classList.contains('is-open');
      const shouldOpen = forceOpen !== null ? forceOpen : !isOpen;

      if (shouldOpen) {
        // When opening one card, collapse the other cards to save viewport space
        hoursCards.forEach(item => {
          if (item.card && item.card !== card) {
            toggleHoursCard(item.card, item.body, item.btn, false, item.header);
          }
        });
      }

      card.classList.toggle('is-open', shouldOpen);
      btn.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
      if (header) {
        header.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
      }
      const textSpan = btn.querySelector('.toggle-btn-text');
      if (textSpan) {
        textSpan.textContent = shouldOpen ? 'Close Settings' : 'Edit Settings';
      }
      body.style.display = shouldOpen ? 'block' : 'none';
    }

    hoursCards.forEach(item => {
      if (item.btn) {
        item.btn.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleHoursCard(item.card, item.body, item.btn, null, item.header);
        });
      }
      if (item.header) {
        item.header.addEventListener('click', (e) => {
          if (e.target.closest('button, input, select, a, label')) return;
          toggleHoursCard(item.card, item.body, item.btn, null, item.header);
        });
        item.header.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            if (e.target.closest('button, input, select, a, label')) return;
            e.preventDefault();
            toggleHoursCard(item.card, item.body, item.btn, null, item.header);
          }
        });
      }
    });

    // Close buttons inside expanded panels
    document.querySelectorAll('.btn-close-hours-panel').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const targetId = btn.getAttribute('data-target');
        const target = hoursCards.find(item => item.id === targetId);
        if (target) {
          toggleHoursCard(target.card, target.body, target.btn, false, target.header);
        }
      });
    });

    // Initialize cards collapsed by default so view is compact and fits without scrolling
    hoursCards.forEach(item => {
      toggleHoursCard(item.card, item.body, item.btn, false, item.header);
    });
  }

  // ========================================================
  // 5E. COLLAPSIBLE ACCORDION FOR DELIVERY OPTIONS HUB
  // ========================================================
  function initDeliveryAccordion() {
    const optionsCard = document.getElementById('delivery-card-options');
    const radiusCard = document.getElementById('delivery-card-radius');
    const fleetCard = document.getElementById('delivery-card-fleet');

    const btnOptions = document.getElementById('btn-toggle-delivery-options');
    const btnRadius = document.getElementById('btn-toggle-delivery-radius');
    const btnFleet = document.getElementById('btn-toggle-delivery-fleet');

    const bodyOptions = document.getElementById('delivery-body-options');
    const bodyRadius = document.getElementById('delivery-body-radius');
    const bodyFleet = document.getElementById('delivery-body-fleet');

    const headerOptions = document.getElementById('delivery-header-options');
    const headerRadius = document.getElementById('delivery-header-radius');
    const headerFleet = document.getElementById('delivery-header-fleet');

    function toggleDeliveryCard(card, body, btn, forceOpen = null) {
      if (!card || !body || !btn) return;
      const isOpen = card.classList.contains('is-open');
      const shouldOpen = forceOpen !== null ? forceOpen : !isOpen;

      if (shouldOpen) {
        // Mutual exclusion: when opening one card, collapse the others to save viewport space
        if (card === optionsCard) {
          toggleDeliveryCard(radiusCard, bodyRadius, btnRadius, false);
          toggleDeliveryCard(fleetCard, bodyFleet, btnFleet, false);
        } else if (card === radiusCard) {
          toggleDeliveryCard(optionsCard, bodyOptions, btnOptions, false);
          toggleDeliveryCard(fleetCard, bodyFleet, btnFleet, false);
        } else if (card === fleetCard) {
          toggleDeliveryCard(optionsCard, bodyOptions, btnOptions, false);
          toggleDeliveryCard(radiusCard, bodyRadius, btnRadius, false);
        }
      }

      const wasOpen = card.classList.contains('is-open');
      card.classList.toggle('is-open', shouldOpen);
      btn.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
      const header = card.querySelector('.offer-collapsible-header');
      if (header) {
        header.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
      }
      const textSpan = btn.querySelector('.toggle-btn-text');
      if (textSpan) {
        if (card === fleetCard) {
          textSpan.textContent = shouldOpen ? 'Close Fleet' : 'View Fleet';
        } else {
          textSpan.textContent = shouldOpen ? 'Close Settings' : 'Edit Settings';
        }
      }
      body.style.display = shouldOpen ? 'block' : 'none';
      if (!shouldOpen && wasOpen && card === radiusCard && typeof renderDeliveryOptions === 'function') {
        renderDeliveryOptions();
      }
      if (card === fleetCard && shouldOpen && typeof dataService.syncRidersFromSupabase === 'function') {
        dataService.syncRidersFromSupabase(true).catch(() => {});
      }
    }

    if (btnOptions) {
      btnOptions.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleDeliveryCard(optionsCard, bodyOptions, btnOptions);
      });
    }
    if (headerOptions) {
      headerOptions.addEventListener('click', (e) => {
        if (e.target.closest('button, input, select, a, label')) return;
        toggleDeliveryCard(optionsCard, bodyOptions, btnOptions);
      });
      headerOptions.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          if (e.target.closest('button, input, select, a, label')) return;
          e.preventDefault();
          toggleDeliveryCard(optionsCard, bodyOptions, btnOptions);
        }
      });
    }

    if (btnRadius) {
      btnRadius.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleDeliveryCard(radiusCard, bodyRadius, btnRadius);
      });
    }
    if (headerRadius) {
      headerRadius.addEventListener('click', (e) => {
        if (e.target.closest('button, input, select, a, label')) return;
        toggleDeliveryCard(radiusCard, bodyRadius, btnRadius);
      });
      headerRadius.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          if (e.target.closest('button, input, select, a, label')) return;
          e.preventDefault();
          toggleDeliveryCard(radiusCard, bodyRadius, btnRadius);
        }
      });
    }

    if (btnFleet) {
      btnFleet.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleDeliveryCard(fleetCard, bodyFleet, btnFleet);
      });
    }
    if (headerFleet) {
      headerFleet.addEventListener('click', (e) => {
        if (e.target.closest('button, input, select, a, label')) return;
        toggleDeliveryCard(fleetCard, bodyFleet, btnFleet);
      });
      headerFleet.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          if (e.target.closest('button, input, select, a, label')) return;
          e.preventDefault();
          toggleDeliveryCard(fleetCard, bodyFleet, btnFleet);
        }
      });
    }

    // Close buttons inside expanded panels
    document.querySelectorAll('.btn-close-delivery-panel').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const targetId = btn.getAttribute('data-target');
        if (targetId === 'delivery-card-options') {
          toggleDeliveryCard(optionsCard, bodyOptions, btnOptions, false);
        } else if (targetId === 'delivery-card-radius') {
          toggleDeliveryCard(radiusCard, bodyRadius, btnRadius, false);
        } else if (targetId === 'delivery-card-fleet') {
          toggleDeliveryCard(fleetCard, bodyFleet, btnFleet, false);
        }
      });
    });

    // Initialize all 3 cards collapsed by default
    toggleDeliveryCard(optionsCard, bodyOptions, btnOptions, false);
    toggleDeliveryCard(radiusCard, bodyRadius, btnRadius, false);
    toggleDeliveryCard(fleetCard, bodyFleet, btnFleet, false);
  }

  // Initialize Hours & Delivery Accordions and initial chip values
  initHoursAccordion();
  initDeliveryAccordion();
  syncHoursSummaryChips();
  syncDeliverySummaryChips();


  // Save delivery options form
  if (formStoreDelivery) {
    formStoreDelivery.addEventListener('submit', async (e) => {
      e.preventDefault();
      const freeDelivEnabled = inputFreeDeliveryEnabled ? inputFreeDeliveryEnabled.checked : true;
      const freeDelivThreshold = Math.max(0, Number(inputFreeDeliveryThreshold?.value !== '' ? inputFreeDeliveryThreshold.value : 250));
      const minOrderVal = Math.max(0, Number(inputMinOrderValue?.value !== '' ? inputMinOrderValue.value : 0));
      const stdFee = Math.max(0, Number(inputDeliveryFeeStandard?.value !== '' ? inputDeliveryFeeStandard.value : 40));
      const maxActive = Math.max(1, Number(inputMaxActiveOrders?.value || 2));

      const saveBtn = document.getElementById('btn-save-delivery');
      const origHtml = saveBtn ? saveBtn.innerHTML : '';
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
      }

      if (!(await ensureLiveSettingsSyncedForSave())) {
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.innerHTML = origHtml;
        }
        return;
      }

      const prevSettings = { ...(dataService.getSettings() || {}) };
      try {
        const res = await dataService.setDeliverySettings({
          freeDeliveryEnabled: freeDelivEnabled,
          freeDeliveryThreshold: freeDelivThreshold,
          minOrderValue: minOrderVal,
          deliveryFeeStandard: stdFee,
          maxActiveOrdersPerCustomer: maxActive
        });
        assertCloudSettingsSynced(res);

        updateDeliveryPreview();
        if (typeof syncDeliverySummaryChips === 'function') {
          syncDeliverySummaryChips();
        }
        const freeMsg = freeDelivEnabled
          ? (freeDelivThreshold === 0 ? 'Free delivery on ALL orders is active!' : `Free delivery on orders above ₹${freeDelivThreshold} is active!`)
          : `Flat delivery fee of ₹${Math.round(stdFee)} is active!`;
        const movMsg = minOrderVal > 0 ? ` Minimum order: ₹${minOrderVal}.` : ' No minimum order limit.';
        // Auto-close delivery options panel on save
        document.querySelector('.btn-close-delivery-panel[data-target="delivery-card-options"]')?.click();
        showToast(`🚚 Delivery settings saved!${movMsg} Max active orders: ${maxActive} at a time. ${freeMsg}`, 'success');
        if (saveBtn) {
          saveBtn.innerHTML = '<i class="fa-solid fa-check"></i> Saved!';
          setTimeout(() => {
            saveBtn.disabled = false;
            saveBtn.innerHTML = origHtml;
          }, 1500);
        }
      } catch (err) {
        console.error('[Admin] Error saving delivery settings:', err);
        dataService.settingsCache = prevSettings;
        try { localStorage.setItem('quickbite_settings', JSON.stringify(prevSettings)); } catch (_) {}
        updateDeliveryPreview();
        if (typeof syncDeliverySummaryChips === 'function') syncDeliverySummaryChips();
        showToast(`⚠️ Could not sync delivery settings to cloud: ${err?.message || 'Check connection'}`, 'error');
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.innerHTML = origHtml;
        }
      }
    });
  }

  if (btnSaveDelivery && formStoreDelivery) {
    btnSaveDelivery.addEventListener('click', (e) => {
      e.preventDefault();
      if (typeof formStoreDelivery.requestSubmit === 'function') {
        formStoreDelivery.requestSubmit();
      } else {
        formStoreDelivery.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      }
    });
  }

  // ========================================================
  // DELIVERY BOY FLEET DIRECTORY CONTROLLER (Read-Only)
  // Fleet onboarding and PIN management are securely isolated in Owner Portal
  // ========================================================
  const adminRidersGrid = document.getElementById('admin-riders-grid');
  const adminRidersCountBadge = document.getElementById('admin-riders-count-badge');

  function renderAdminRidersFleet() {
    if (!adminRidersGrid) return;
    const riders = dataService.getRiders();
    const activeRoster = (riders || []).filter(r => r && String(r.status || 'online').toLowerCase() !== 'inactive');
    const onDutyCount = activeRoster.filter(r => String(r.status || 'online').toLowerCase() !== 'offline').length;

    if (adminRidersCountBadge) {
      adminRidersCountBadge.textContent = activeRoster.length > 0 ? `${onDutyCount}/${activeRoster.length} On Duty` : '0 Riders';
    }
    if (typeof syncDeliverySummaryChips === 'function') {
      syncDeliverySummaryChips();
    }

    if (!riders || riders.length === 0) {
      adminRidersGrid.innerHTML = `
        <div style="grid-column: 1 / -1; padding: 30px; text-align: center; background: rgba(255,255,255,0.03); border: 1px dashed var(--admin-border); border-radius: 12px; color: var(--admin-text-muted);">
          <i class="fa-solid fa-motorcycle" style="font-size: 2rem; margin-bottom: 8px; opacity: 0.5;"></i>
          <p style="margin: 0; font-weight: 700;">No delivery boys registered yet.</p>
          <p style="margin: 4px 0 0 0; font-size: 0.85rem;">Delivery boys and their secret login PINs are onboarded and managed securely in the Owner Portal.</p>
        </div>
      `;
      return;
    }

    adminRidersGrid.innerHTML = riders.map(r => {
      const riderId = escapeHtml(r.id || r.phone || '');
      const name = escapeHtml(r.name || 'Delivery Partner');
      const rawPhone = (r.phone || '').trim();
      const phoneDigits = rawPhone.replace(/\D/g, '');
      const hasRealPhone = phoneDigits.length >= 10;
      const dialerPhone = hasRealPhone ? phoneDigits.slice(-10) : '';
      const formattedPhone = hasRealPhone ? `+91 ${dialerPhone.slice(0, 5)} ${dialerPhone.slice(5)}` : escapeHtml(rawPhone);
      const callLink = hasRealPhone ? `tel:+91${dialerPhone}` : '#';
      const waLink = hasRealPhone ? `https://wa.me/91${dialerPhone}?text=${encodeURIComponent(`Hello ${r.name || 'Rider'}, regarding Savera Paradise food delivery.`)}` : '#';

      const vehicle = escapeHtml(r.vehicle || '🏍️ Bike');
      const rawAvatar = r.avatar || ((vehicle.includes('🛵') || vehicle.toLowerCase().includes('scooter')) ? '🛵' : ((vehicle.includes('🚗') || vehicle.toLowerCase().includes('car')) ? '🚗' : ((vehicle.includes('🚲') || vehicle.toLowerCase().includes('bicycle')) ? '🚲' : ((vehicle.includes('⚡') || vehicle.toLowerCase().includes('electric') || vehicle.toLowerCase().includes('ev')) ? '⚡' : '🏍️'))));
      const avatar = escapeHtml(rawAvatar);
      const rawStatus = String(r.status || 'online').trim().toLowerCase();
      const dutyClass = rawStatus === 'inactive' ? 'inactive' : (rawStatus === 'offline' ? 'offline' : 'online');
      const dutyLabel = rawStatus === 'inactive' ? 'Deactivated' : (rawStatus === 'offline' ? 'Off Duty • On Break' : 'On Duty • Online');

      return `
        <div class="admin-rider-card" data-rider-id="${riderId}">
          <div class="admin-rider-card-top">
            <div class="admin-rider-identity">
              <div class="admin-rider-avatar-wrap">
                <span>${avatar}</span>
              </div>
              <div class="admin-rider-meta">
                <h3 class="admin-rider-name" title="${name}">${name}</h3>
                <div class="admin-rider-vehicle-pill" title="${vehicle}">
                  <span>${vehicle}</span>
                </div>
              </div>
            </div>
            <div class="admin-rider-pin-badge" title="Secret login PIN is protected and managed in the Owner Portal">
              <small><i class="fa-solid fa-shield-halved"></i> PIN</small>
              <span class="pin-masked-dots">••••</span>
            </div>
          </div>

          <div class="admin-rider-phone-row">
            ${hasRealPhone ? `
              <a href="${callLink}" class="admin-rider-phone-link" title="Call ${name}">
                <i class="fa-solid fa-phone"></i> ${formattedPhone}
              </a>
            ` : `
              <span class="admin-rider-no-phone">
                <i class="fa-solid fa-phone-slash"></i> No phone added
              </span>
            `}
          </div>

          <div class="admin-rider-card-footer">
            <span class="admin-rider-status-tag ${dutyClass}">
              <span class="status-dot"></span>
              <span>${dutyLabel}</span>
            </span>
            <div class="admin-rider-actions">
              ${hasRealPhone ? `
                <a href="${waLink}" target="_blank" rel="noopener noreferrer" class="btn-rider-wa" title="WhatsApp ${name}">
                  <i class="fa-brands fa-whatsapp"></i>
                </a>
                <a href="${callLink}" class="btn-rider-call" title="Call ${name}">
                  <i class="fa-solid fa-phone"></i> Call
                </a>
              ` : ''}
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  // Subscribe to rider fleet changes across tabs/portals
  dataService.subscribeToChanges('riders', () => {
    renderAdminRidersFleet();
  });
  dataService.subscribeToChanges('rider_duty_updated', () => {
    renderAdminRidersFleet();
  });

  // ========================================================
  // 7. FOOD CORNERS & INSIDE COUNTERS CONTROLLER + GPS MAP PICKER
  // ========================================================
  const cornersOverviewPanel = document.getElementById('corners-overview-panel');
  const cornerMenuPanel = document.getElementById('corner-menu-panel');
  const btnBackToCorners = document.getElementById('btn-back-to-corners');
  const cornerMenuAvatar = document.getElementById('corner-menu-avatar');
  const cornerMenuTitle = document.getElementById('corner-menu-title');
  const cornerMenuTypeBadge = document.getElementById('corner-menu-type-badge');
  const cornerMenuDishCount = document.getElementById('corner-menu-dish-count');
  const cornerMenuHint = document.getElementById('corner-menu-hint');
  const btnCornerAddCat = document.getElementById('btn-corner-add-cat');
  const btnCornerAddCombo = document.getElementById('btn-corner-add-combo');
  const btnCornerAddDish = document.getElementById('btn-corner-add-dish');
  const btnCornerEmptyAddDish = document.getElementById('btn-corner-empty-add-dish');
  const cornerMenuCatCount = document.getElementById('corner-menu-cat-count');
  const cornerMenuCategoriesList = document.getElementById('corner-menu-categories-list');
  const cornerDishSearchInput = document.getElementById('corner-dish-search-input');
  const btnClearCornerDishSearch = document.getElementById('btn-clear-corner-dish-search');
  const btnReorderCornerDishesToggle = document.getElementById('btn-reorder-corner-dishes-toggle');
  const cornerDishesGrid = document.getElementById('corner-dishes-grid');
  const cornerDishesEmptyState = document.getElementById('corner-dishes-empty-state');
  const cornerDishesEmptyTitle = document.getElementById('corner-dishes-empty-title');
  const cornerDishesEmptyDesc = document.getElementById('corner-dishes-empty-desc');
  const adminCornersGrid = document.getElementById('admin-corners-grid');
  const cornersCountBadge = document.getElementById('corners-count-badge');
  const cornersEmptyState = document.getElementById('corners-empty-state');
  const btnOpenAddCorner = document.getElementById('btn-open-add-corner');
  const btnEmptyAddCorner = document.getElementById('btn-empty-add-corner');
  const adminMultiCornerMode = document.getElementById('admin-multi-corner-mode');
  const btnSaveMultiCornerMode = document.getElementById('btn-save-multi-corner-mode');

  const modalCornerBackdrop = document.getElementById('modal-corner-backdrop');
  const modalCornerClose = document.getElementById('modal-corner-close');
  const btnCancelCorner = document.getElementById('btn-cancel-corner');
  const formCorner = document.getElementById('form-corner');
  const btnSaveCorner = document.getElementById('btn-save-corner');
  const cornerEditId = document.getElementById('corner-edit-id');
  const cornerModalTitle = document.getElementById('corner-modal-title');
  const cornerModalIcon = document.getElementById('corner-modal-icon');
  const cornerTypeOutsideRadio = document.getElementById('corner-type-outside');
  const cornerTypePersonalRadio = document.getElementById('corner-type-personal');
  const cornerNameInput = document.getElementById('corner-name-input');
  const cornerEmojiInput = document.getElementById('corner-emoji-input');
  const cornerImageInput = document.getElementById('corner-image-input');
  const cornerSortOrderInput = document.getElementById('corner-sort-order-input');
  const cornerKitchenEnabledToggle = document.getElementById('corner-kitchen-enabled-toggle');
  const cornerPrepMinInput = document.getElementById('corner-prep-min-input');
  const cornerPrepMaxInput = document.getElementById('corner-prep-max-input');
  const cornerPrepPresetBtns = document.querySelectorAll('.btn-corner-prep-preset');
  cornerPrepPresetBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const pMin = btn.getAttribute('data-min') ?? '';
      const pMax = btn.getAttribute('data-max') ?? '';
      if (cornerPrepMinInput) cornerPrepMinInput.value = pMin;
      if (cornerPrepMaxInput) cornerPrepMaxInput.value = pMax;
    });
  });
  const cornerPersonalSection = document.getElementById('corner-personal-section');
  const cornerOutsideSection = document.getElementById('corner-outside-section');
  const cornerPersonalOffersToggle = document.getElementById('corner-personal-offers-toggle');
  const cornerPinInput = document.getElementById('corner-pin-input');
  const cornerSoftwareFeeInput = document.getElementById('corner-software-fee-input');
  const cornerLatInput = document.getElementById('corner-lat-input');
  const cornerLngInput = document.getElementById('corner-lng-input');
  const cornerAddressInput = document.getElementById('corner-address-input');
  const cornerDistanceBadge = document.getElementById('corner-distance-badge');
  const cornerMapSearchInput = document.getElementById('corner-map-search-input');
  const btnCornerMapSearch = document.getElementById('btn-corner-map-search');
  const btnCornerMapAnchor = document.getElementById('btn-corner-map-anchor');
  const cornerMapSearchResults = document.getElementById('corner-map-search-results');
  const cornerHandoverMode = document.getElementById('corner-handover-mode');
  const cornerDeliveryMode = document.getElementById('corner-delivery-mode');
  const cornerFixedFeeGroup = document.getElementById('corner-fixed-fee-group');
  const cornerDeliveryFeeInput = document.getElementById('corner-delivery-fee-input');
  const cornerCustomDeliveryRules = document.getElementById('corner-custom-delivery-rules');
  const cornerCustomRulesBody = document.getElementById('corner-custom-rules-body');
  const cornerBaseRadiusSlider = document.getElementById('corner-base-radius-slider');
  const cornerMaxRadiusSlider = document.getElementById('corner-max-radius-slider');
  const cornerBaseSliderVal = document.getElementById('corner-base-slider-val');
  const cornerMaxSliderVal = document.getElementById('corner-max-slider-val');
  const btnCornerBaseMinus = document.getElementById('btn-corner-base-minus');
  const btnCornerBasePlus = document.getElementById('btn-corner-base-plus');
  const btnCornerMaxMinus = document.getElementById('btn-corner-max-minus');
  const btnCornerMaxPlus = document.getElementById('btn-corner-max-plus');
  const cornerExtraPerKmInput = document.getElementById('corner-extra-per-km-input');
  const cornerDualFillBase = document.getElementById('corner-dual-fill-base');
  const cornerDualFillExt = document.getElementById('corner-dual-fill-ext');
  const cornerDistanceFormulaPreview = document.getElementById('corner-distance-formula-preview');
  const cornerCodLimitEnabled = document.getElementById('corner-cod-limit-enabled');
  const cornerCodControlsWrap = document.getElementById('corner-cod-controls-wrap');
  const cornerCodMaxSlider = document.getElementById('corner-cod-max-slider');
  const cornerCodSliderVal = document.getElementById('corner-cod-slider-val');
  const cornerCodInfoText = document.getElementById('corner-cod-info-text');
  const cornerPromoAllowed = document.getElementById('corner-promo-allowed');
  const cornerPromoCode = document.getElementById('corner-promo-code');
  const cornerCouponBearer = document.getElementById('corner-coupon-bearer');
  const cornerPromoMaxPct = document.getElementById('corner-promo-max-pct');
  const cornerPromoMaxAmt = document.getElementById('corner-promo-max-amt');
  const cornerDynamicEnabled = document.getElementById('corner-dynamic-enabled');
  const cornerDynamicMin = document.getElementById('corner-dynamic-min');
  const cornerDynamicPct = document.getElementById('corner-dynamic-pct');
  const cornerImagePreview = document.getElementById('corner-image-preview');
  const cornerFileUpload = document.getElementById('corner-file-upload');
  const cornerUploadStatus = document.getElementById('corner-upload-status');
  const btnClearCornerImg = document.getElementById('btn-clear-corner-img');
  const btnCornerDetectGps = document.getElementById('btn-corner-detect-gps');
  const btnCornerDetectGpsText = document.getElementById('btn-corner-detect-gps-text');
  const btnCornerLayerStreet = document.getElementById('btn-corner-layer-street');
  const btnCornerLayerSat = document.getElementById('btn-corner-layer-sat');
  const cornerMapLiveAddrPreview = document.getElementById('corner-map-live-address-preview');
  const mainCornerImgPreview = document.getElementById('admin-main-corner-img-preview');
  const mainCornerFileUpload = document.getElementById('admin-main-corner-file-upload');
  const mainCornerUploadStatus = document.getElementById('admin-main-corner-upload-status');
  const btnResetMainCornerImg = document.getElementById('btn-reset-main-corner-img');

  let cornerLeafletMap = null;
  let cornerLeafletMarker = null;
  let saveraAnchorMarker = null;
  let cornerStreetLayer = null;
  let cornerSatLayer = null;
  let cornerLayerType = 'street';
  let cornerMapSearchTimer = null;
  let cornerUserEditedAddr = false;
  let isSavingCorner = false;
  let isUploadingCornerPhoto = false;
  let pendingCornerUploadedR2Key = '';

  function updateCornerModalImagePreview(rawUrl) {
    if (!cornerImagePreview) return;
    const clean = typeof dataService.sanitizeCornerImageUrl === 'function'
      ? dataService.sanitizeCornerImageUrl(rawUrl, '/savera-logo.png')
      : (rawUrl || '/savera-logo.png');
    cornerImagePreview.src = clean || '/savera-logo.png';
  }

  let cornerDistanceRouteSeq = 0;

  function updateCornerDistanceReadout(lat, lng) {
    if (!cornerDistanceBadge) return;
    const pLat = Number(lat);
    const pLng = Number(lng);
    if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) {
      cornerDistanceBadge.textContent = '📍 Tap map to set pin';
      return;
    }
    const formatBadge = (distKm) => {
      const meters = Math.round(distKm * 1000);
      return meters < 1000
        ? `📍 ${meters} m from Savera Main`
        : `📍 ${distKm.toFixed(1)} km from Savera Main`;
    };
    const km = computeRoadDistanceKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, pLat, pLng);
    if (km === null) {
      cornerDistanceBadge.textContent = '📍 Custom GPS Pin';
      return;
    }
    cornerDistanceBadge.textContent = formatBadge(km);

    if (typeof dataService.calculateRoadRoute === 'function') {
      const seq = ++cornerDistanceRouteSeq;
      dataService.calculateRoadRoute(pLat, pLng).then((route) => {
        if (seq !== cornerDistanceRouteSeq || !cornerDistanceBadge) return;
        if (route && route.source === 'osrm_live_road') {
          const liveKm = Math.round((route.distanceMeters / 1000) * 10) / 10;
          cornerDistanceBadge.textContent = formatBadge(liveKm);
        }
      }).catch(() => {});
    }
  }

  let cornerReverseGeocodeSeq = 0;
  let cornerSearchSeq = 0;

  async function reverseGeocodeCornerCoords(lat, lng, autoFillInput = true) {
    const reqSeq = ++cornerReverseGeocodeSeq;
    if (cornerMapLiveAddrPreview) {
      cornerMapLiveAddrPreview.textContent = 'Detecting landmark & street address...';
    }
    let resolvedAddr = '';
    try {
      const olaRes = await fetch(`/api/ola-maps?action=reverse&lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`);
      if (reqSeq !== cornerReverseGeocodeSeq) return;
      if (olaRes.ok) {
        const olaData = await olaRes.json().catch(() => null);
        const first = olaData?.results?.[0];
        if (first?.formatted_address) {
          resolvedAddr = String(first.formatted_address).trim();
        }
      }
    } catch {}
    if (reqSeq !== cornerReverseGeocodeSeq) return;
    if (!resolvedAddr) {
      try {
        const nomRes = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=18&addressdetails=1`);
        if (reqSeq !== cornerReverseGeocodeSeq) return;
        if (nomRes.ok) {
          const nomData = await nomRes.json().catch(() => null);
          if (nomData?.display_name) {
            resolvedAddr = String(nomData.display_name).split(',').slice(0, 4).join(',').trim();
          }
        }
      } catch {}
    }
    if (reqSeq !== cornerReverseGeocodeSeq) return;
    const fallbackLabel = `Pinned Location (${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)})`;
    const finalText = resolvedAddr || fallbackLabel;
    if (cornerMapLiveAddrPreview) {
      cornerMapLiveAddrPreview.textContent = finalText;
    }
    if (autoFillInput && !cornerUserEditedAddr && cornerAddressInput && resolvedAddr) {
      cornerAddressInput.value = resolvedAddr.slice(0, 195);
    }
  }

  function setCornerPinCoords(lat, lng, recenter = false, shouldReverse = true) {
    const cleanLat = Number(Number(lat).toFixed(7));
    const cleanLng = Number(Number(lng).toFixed(7));
    if (cornerLatInput) cornerLatInput.value = cleanLat;
    if (cornerLngInput) cornerLngInput.value = cleanLng;
    updateCornerDistanceReadout(cleanLat, cleanLng);
    if (cornerLeafletMarker) {
      cornerLeafletMarker.setLatLng([cleanLat, cleanLng]);
    }
    if (cornerLeafletMap && recenter) {
      cornerLeafletMap.setView([cleanLat, cleanLng], 18);
    }
    if (shouldReverse) {
      reverseGeocodeCornerCoords(cleanLat, cleanLng, true);
    }
  }

  function initCornerMapPicker(lat = RESTAURANT_COORDINATES.lat, lng = RESTAURANT_COORDINATES.lng) {
    const mapContainer = document.getElementById('corner-leaflet-map');
    if (!mapContainer) return;
    const initLat = Number.isFinite(Number(lat)) ? Number(lat) : RESTAURANT_COORDINATES.lat;
    const initLng = Number.isFinite(Number(lng)) ? Number(lng) : RESTAURANT_COORDINATES.lng;

    if (!cornerLeafletMap) {
      try {
        cornerLeafletMap = L.map(mapContainer, {
          center: [initLat, initLng],
          zoom: 18,
          zoomControl: true,
          attributionControl: false
        });

        // Exact Customer Portal Google Maps Street & Google Satellite Hybrid layers
        cornerStreetLayer = L.tileLayer('https://{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}&hl=en&gl=IN', {
          subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
          maxZoom: 20,
          maxNativeZoom: 19,
          keepBuffer: 4
        });
        cornerSatLayer = L.tileLayer('https://{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}&hl=en&gl=IN', {
          subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
          maxZoom: 20,
          maxNativeZoom: 19,
          keepBuffer: 4
        });
        cornerStreetLayer.addTo(cornerLeafletMap);

        const anchorIcon = L.divIcon({
          className: 'custom-savera-anchor-pin',
          html: '<div style="background:#191817;color:#FDE68A;padding:3px 7px;border-radius:9999px;font-size:11px;font-weight:800;border:2px solid #FFF;box-shadow:0 3px 10px rgba(0,0,0,0.35);white-space:nowrap;">Savera Main</div>',
          iconSize: [86, 24],
          iconAnchor: [43, 12]
        });
        saveraAnchorMarker = L.marker([RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng], {
          icon: anchorIcon,
          interactive: false
        }).addTo(cornerLeafletMap);

        const cornerPinIcon = L.divIcon({
          className: 'custom-corner-drag-pin',
          html: '<div style="position:relative;display:flex;flex-direction:column;align-items:center;"><div style="width:32px;height:32px;background:#FF5A26;border:3px solid #FFF;border-radius:50% 50% 50% 0;transform:rotate(-45deg);box-shadow:0 4px 12px rgba(255,90,38,0.45);display:flex;align-items:center;justify-content:center;"><div style="width:10px;height:10px;background:#FFF;border-radius:50%;transform:rotate(45deg);"></div></div></div>',
          iconSize: [34, 40],
          iconAnchor: [17, 36]
        });
        cornerLeafletMarker = L.marker([initLat, initLng], {
          draggable: true,
          icon: cornerPinIcon
        }).addTo(cornerLeafletMap);

        cornerLeafletMarker.on('dragend', () => {
          cornerUserEditedAddr = false;
          const pos = cornerLeafletMarker.getLatLng();
          setCornerPinCoords(pos.lat, pos.lng, false, true);
        });
        cornerLeafletMap.on('click', (ev) => {
          cornerUserEditedAddr = false;
          setCornerPinCoords(ev.latlng.lat, ev.latlng.lng, false, true);
        });
        cornerLeafletMap.on('dragend', () => {
          if (cornerLeafletMap && cornerLeafletMarker) {
            cornerUserEditedAddr = false;
            const c = cornerLeafletMap.getCenter();
            setCornerPinCoords(c.lat, c.lng, false, true);
          }
        });
      } catch (err) {
        console.warn('[CornerMap] Leaflet init warning:', err?.message || err);
        cornerLeafletMap = null;
      }
    }

    setTimeout(() => {
      try { cornerLeafletMap?.invalidateSize(); } catch {}
    }, 220);
    setCornerPinCoords(initLat, initLng, true, !cornerAddressInput?.value?.trim());
  }

  if (btnCornerLayerStreet && btnCornerLayerSat) {
    btnCornerLayerStreet.addEventListener('click', (e) => {
      e.stopPropagation();
      if (cornerLayerType === 'street' || !cornerLeafletMap) return;
      cornerLayerType = 'street';
      btnCornerLayerStreet.classList.add('active');
      btnCornerLayerSat.classList.remove('active');
      if (cornerSatLayer && cornerLeafletMap.hasLayer(cornerSatLayer)) cornerLeafletMap.removeLayer(cornerSatLayer);
      if (cornerStreetLayer) cornerStreetLayer.addTo(cornerLeafletMap);
    });
    btnCornerLayerSat.addEventListener('click', (e) => {
      e.stopPropagation();
      if (cornerLayerType === 'satellite' || !cornerLeafletMap) return;
      cornerLayerType = 'satellite';
      btnCornerLayerSat.classList.add('active');
      btnCornerLayerStreet.classList.remove('active');
      if (cornerStreetLayer && cornerLeafletMap.hasLayer(cornerStreetLayer)) cornerLeafletMap.removeLayer(cornerStreetLayer);
      if (cornerSatLayer) cornerSatLayer.addTo(cornerLeafletMap);
    });
  }

  if (btnCornerDetectGps) {
    btnCornerDetectGps.addEventListener('click', () => {
      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        showToast('GPS location is not available on this device.', 'warning');
        return;
      }
      if (btnCornerDetectGpsText) btnCornerDetectGpsText.textContent = 'Detecting...';
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          cornerUserEditedAddr = false;
          setCornerPinCoords(pos.coords.latitude, pos.coords.longitude, true, true);
          if (btnCornerDetectGpsText) btnCornerDetectGpsText.textContent = 'Current location';
          showToast('📍 Corner GPS pinned to your current location!', 'success');
        },
        () => {
          if (btnCornerDetectGpsText) btnCornerDetectGpsText.textContent = 'Current location';
          showToast('Could not acquire GPS fix. Drag the orange pin manually.', 'warning');
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
      );
    });
  }

  if (cornerAddressInput) {
    cornerAddressInput.addEventListener('input', () => {
      cornerUserEditedAddr = true;
    });
  }

  if (cornerImageInput) {
    cornerImageInput.addEventListener('input', () => {
      updateCornerModalImagePreview(cornerImageInput.value.trim());
    });
  }

  if (btnClearCornerImg) {
    btnClearCornerImg.addEventListener('click', () => {
      if (cornerImageInput) cornerImageInput.value = '';
      updateCornerModalImagePreview('');
    });
  }

  if (cornerFileUpload) {
    cornerFileUpload.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      isUploadingCornerPhoto = true;
      if (btnSaveCorner) btnSaveCorner.disabled = true;
      if (cornerUploadStatus) {
        cornerUploadStatus.style.display = 'inline-flex';
        cornerUploadStatus.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Processing & compressing photo...';
      }
      const prevPreviewVal = cornerImageInput ? cornerImageInput.value.trim() : '';
      try {
        let dataUrl = await compressImageFile(file, 640, 0.72, { circularIcon: true });
        if (!dataUrl) dataUrl = await readFileAsDataUrl(file);
        if (!dataUrl || !modalCornerBackdrop?.classList.contains('open')) return;
        updateCornerModalImagePreview(dataUrl);
        if (cornerUploadStatus) {
          cornerUploadStatus.innerHTML = '<i class="fa-solid fa-cloud-arrow-up fa-bounce"></i> Uploading to Cloudflare R2...';
        }
        const safeFileName = `corner_${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const r2Res = await cloudflareR2Service.uploadImage(dataUrl, safeFileName, 'corners');
        if (!modalCornerBackdrop?.classList.contains('open')) {
          if (r2Res?.key && typeof cloudflareR2Service.deleteImage === 'function') {
            cloudflareR2Service.deleteImage(r2Res.key).catch(() => {});
          }
          return;
        }
        if (r2Res && r2Res.success && (r2Res.key || r2Res.url)) {
          if (pendingCornerUploadedR2Key && typeof cloudflareR2Service.deleteImage === 'function') {
            cloudflareR2Service.deleteImage(pendingCornerUploadedR2Key).catch(() => {});
          }
          pendingCornerUploadedR2Key = r2Res.key || '';
          const finalImg = r2Res.key
            ? `/api/r2-image?key=${encodeURIComponent(r2Res.key)}`
            : r2Res.url;
          if (cornerImageInput) cornerImageInput.value = finalImg;
          updateCornerModalImagePreview(finalImg);
          showToast('✓ Corner photo uploaded to R2! Click Save Corner to publish.', 'success');
        } else {
          updateCornerModalImagePreview(prevPreviewVal);
          if (!r2Res?.authExpired) {
            showToast(`⚠️ ${r2Res?.error || 'R2 upload failed. Please retry or check R2 configuration.'}`, 'error');
          }
        }
      } catch (err) {
        updateCornerModalImagePreview(prevPreviewVal);
        console.warn('[CornerUpload] error:', err);
        showToast(`⚠️ ${err?.message || 'Failed to upload corner image.'}`, 'error');
      } finally {
        if (cornerUploadStatus) cornerUploadStatus.style.display = 'none';
        isUploadingCornerPhoto = false;
        if (btnSaveCorner) btnSaveCorner.disabled = false;
        if (cornerFileUpload) cornerFileUpload.value = '';
      }
    });
  }

  if (mainCornerFileUpload) {
    mainCornerFileUpload.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      if (mainCornerUploadStatus) {
        mainCornerUploadStatus.style.display = 'inline-flex';
        mainCornerUploadStatus.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Uploading Savera Main image to R2...';
      }
      try {
        let dataUrl = await compressImageFile(file, 640, 0.72, { circularIcon: true });
        if (!dataUrl) dataUrl = await readFileAsDataUrl(file);
        if (!dataUrl) return;
        const safeName = `main_corner_${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const r2Res = await cloudflareR2Service.uploadImage(dataUrl, safeName, 'corners');
        if (r2Res && r2Res.success && (r2Res.key || r2Res.url)) {
          if (!(await ensureLiveSettingsSyncedForSave())) return;
          const prevMainImg = dataService.getSettings()?.mainCornerImage || '';
          const finalImg = r2Res.key ? `/api/r2-image?key=${encodeURIComponent(r2Res.key)}` : r2Res.url;
          const saveRes = await dataService.patchSettings({ mainCornerImage: finalImg });
          assertCloudSettingsSynced(saveRes);
          if (mainCornerImgPreview) mainCornerImgPreview.src = finalImg;
          if (prevMainImg && prevMainImg !== finalImg && (prevMainImg.includes('corners%2F') || prevMainImg.includes('corners/')) && typeof cloudflareR2Service.deleteImage === 'function') {
            cloudflareR2Service.deleteImage(prevMainImg).catch(() => {});
          }
          showToast('✓ Savera Main cover image uploaded to R2 & saved!', 'success');
        } else {
          if (!r2Res?.authExpired) {
            showToast(`⚠️ ${r2Res?.error || 'Failed to upload Savera Main image to R2.'}`, 'error');
          }
        }
      } catch (err) {
        showToast(`⚠️ Savera Main image upload error: ${err?.message || err}`, 'error');
      } finally {
        if (mainCornerUploadStatus) mainCornerUploadStatus.style.display = 'none';
        if (mainCornerFileUpload) mainCornerFileUpload.value = '';
      }
    });
  }

  if (btnResetMainCornerImg) {
    btnResetMainCornerImg.addEventListener('click', async () => {
      if (!(await ensureLiveSettingsSyncedForSave())) return;
      const prevMainImg = dataService.getSettings()?.mainCornerImage || '';
      try {
        const res = await dataService.patchSettings({ mainCornerImage: '/savera-logo.png' });
        assertCloudSettingsSynced(res);
        if (mainCornerImgPreview) mainCornerImgPreview.src = '/savera-logo.png';
        if (prevMainImg && (prevMainImg.includes('corners%2F') || prevMainImg.includes('corners/')) && typeof cloudflareR2Service.deleteImage === 'function') {
          cloudflareR2Service.deleteImage(prevMainImg).catch(() => {});
        }
        showToast('Reset Savera Main image to default Savera logo.', 'info');
      } catch (err) {
        showToast(`Failed to reset image: ${err?.message || err}`, 'error');
      }
    });
  }

  function refreshCornerDualZoneControls() {
    const customOn = Boolean(cornerCustomDeliveryRules?.checked);
    if (cornerCustomRulesBody) cornerCustomRulesBody.style.display = customOn ? 'block' : 'none';
    const modeVal = cornerDeliveryMode?.value || 'free';
    const modeOriginLabel = modeVal === 'fixed'
      ? `Fixed ₹${Math.max(0, Math.round(Number(cornerDeliveryFeeInput?.value) || 0))}`
      : (modeVal === 'rider_distance' ? 'Rider Formula' : 'Corner Free');
    const zoneState = syncDualZoneSliderUI({
      baseInput: cornerBaseRadiusSlider,
      maxInput: cornerMaxRadiusSlider,
      baseValEl: cornerBaseSliderVal,
      maxValEl: cornerMaxSliderVal,
      fillBaseEl: cornerDualFillBase,
      fillExtEl: cornerDualFillExt,
      rateInput: cornerExtraPerKmInput,
      breakdownEl: cornerDistanceFormulaPreview,
      originLabel: modeOriginLabel
    });
    if (modeVal === 'rider_distance' && cornerDistanceFormulaPreview && customOn) {
      cornerDistanceFormulaPreview.innerHTML = `Max Radius: <strong>${zoneState.maxKm} km</strong> from Corner GPS • Fee uses Owner Rider Distance Formula.`;
    }
    syncCodDistanceSliderUI({
      toggleEl: cornerCodLimitEnabled,
      controlsWrapEl: cornerCodControlsWrap,
      sliderEl: cornerCodMaxSlider,
      valEl: cornerCodSliderVal,
      infoEl: cornerCodInfoText,
      maxDeliveryKm: zoneState.maxKm,
      scopeLabel: 'corner'
    });
  }

  function syncCornerFormTypeUI() {
    const isPersonal = Boolean(cornerTypePersonalRadio && cornerTypePersonalRadio.checked);
    if (cornerPersonalSection) cornerPersonalSection.style.display = isPersonal ? 'block' : 'none';
    if (cornerOutsideSection) cornerOutsideSection.style.display = isPersonal ? 'none' : 'block';
    if (!isPersonal) {
      if (cornerFixedFeeGroup && cornerDeliveryMode) {
        cornerFixedFeeGroup.style.display = cornerDeliveryMode.value === 'fixed' ? 'block' : 'none';
      }
      refreshCornerDualZoneControls();
      setTimeout(() => {
        try { cornerLeafletMap?.invalidateSize(); } catch {}
      }, 160);
    }
  }

  if (cornerTypeOutsideRadio) cornerTypeOutsideRadio.addEventListener('change', syncCornerFormTypeUI);
  if (cornerTypePersonalRadio) cornerTypePersonalRadio.addEventListener('change', syncCornerFormTypeUI);
  if (cornerDeliveryMode) {
    cornerDeliveryMode.addEventListener('change', () => {
      if (cornerFixedFeeGroup) cornerFixedFeeGroup.style.display = cornerDeliveryMode.value === 'fixed' ? 'block' : 'none';
      refreshCornerDualZoneControls();
    });
  }
  if (cornerDeliveryFeeInput) cornerDeliveryFeeInput.addEventListener('input', refreshCornerDualZoneControls);
  if (cornerCustomDeliveryRules) cornerCustomDeliveryRules.addEventListener('change', refreshCornerDualZoneControls);
  if (cornerBaseRadiusSlider) {
    cornerBaseRadiusSlider.addEventListener('input', () => {
      const maxKm = Number(cornerMaxRadiusSlider?.value || 7);
      if (Number(cornerBaseRadiusSlider.value) > maxKm) cornerBaseRadiusSlider.value = maxKm;
      refreshCornerDualZoneControls();
    });
  }
  if (cornerMaxRadiusSlider) {
    cornerMaxRadiusSlider.addEventListener('input', () => {
      const maxKm = Number(cornerMaxRadiusSlider.value || 7);
      if (cornerBaseRadiusSlider && Number(cornerBaseRadiusSlider.value) > maxKm) cornerBaseRadiusSlider.value = maxKm;
      refreshCornerDualZoneControls();
    });
  }
  if (btnCornerBaseMinus) {
    btnCornerBaseMinus.addEventListener('click', () => {
      if (!cornerBaseRadiusSlider) return;
      cornerBaseRadiusSlider.value = Math.max(1, Number(cornerBaseRadiusSlider.value || 1) - 1);
      refreshCornerDualZoneControls();
    });
  }
  if (btnCornerBasePlus) {
    btnCornerBasePlus.addEventListener('click', () => {
      if (!cornerBaseRadiusSlider || !cornerMaxRadiusSlider) return;
      cornerBaseRadiusSlider.value = Math.min(Number(cornerMaxRadiusSlider.value || 7), Number(cornerBaseRadiusSlider.value || 1) + 1);
      refreshCornerDualZoneControls();
    });
  }
  if (btnCornerMaxMinus) {
    btnCornerMaxMinus.addEventListener('click', () => {
      if (!cornerMaxRadiusSlider) return;
      const nextMax = Math.max(1, Number(cornerMaxRadiusSlider.value || 7) - 1);
      cornerMaxRadiusSlider.value = nextMax;
      if (cornerBaseRadiusSlider && Number(cornerBaseRadiusSlider.value) > nextMax) cornerBaseRadiusSlider.value = nextMax;
      refreshCornerDualZoneControls();
    });
  }
  if (btnCornerMaxPlus) {
    btnCornerMaxPlus.addEventListener('click', () => {
      if (!cornerMaxRadiusSlider) return;
      cornerMaxRadiusSlider.value = Math.min(30, Number(cornerMaxRadiusSlider.value || 7) + 1);
      refreshCornerDualZoneControls();
    });
  }
  if (cornerExtraPerKmInput) cornerExtraPerKmInput.addEventListener('input', refreshCornerDualZoneControls);
  if (cornerCodLimitEnabled) cornerCodLimitEnabled.addEventListener('change', refreshCornerDualZoneControls);
  if (cornerCodMaxSlider) cornerCodMaxSlider.addEventListener('input', refreshCornerDualZoneControls);
  if (btnCornerMapAnchor) {
    btnCornerMapAnchor.addEventListener('click', () => {
      cornerUserEditedAddr = false;
      setCornerPinCoords(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, true, true);
    });
  }
  if (cornerLatInput && cornerLngInput) {
    const onCoordInput = () => {
      const latVal = parseFloat(cornerLatInput.value);
      const lngVal = parseFloat(cornerLngInput.value);
      if (Number.isFinite(latVal) && Number.isFinite(lngVal)) {
        updateCornerDistanceReadout(latVal, lngVal);
        if (cornerLeafletMarker) cornerLeafletMarker.setLatLng([latVal, lngVal]);
        if (cornerLeafletMap) cornerLeafletMap.setView([latVal, lngVal], 18);
        reverseGeocodeCornerCoords(latVal, lngVal, false);
      }
    };
    cornerLatInput.addEventListener('change', onCoordInput);
    cornerLngInput.addEventListener('change', onCoordInput);
  }
  if (cornerMapSearchInput) {
    const runCornerMapSearch = async (showShortWarning = false) => {
      const searchSeq = ++cornerSearchSeq;
      const query = cornerMapSearchInput.value.trim();
      if (!query || query.length < 2) {
        if (cornerMapSearchResults) {
          cornerMapSearchResults.style.display = 'none';
          cornerMapSearchResults.innerHTML = '';
        }
        if (showShortWarning) {
          showToast('Enter at least 2 characters to search corner location.', 'info');
        }
        return;
      }
      if (cornerMapSearchResults) {
        cornerMapSearchResults.style.display = 'block';
        cornerMapSearchResults.innerHTML = '<div style="padding:8px 10px; font-size:0.82rem; color:#6B7280;">Searching maps...</div>';
      }
      try {
        let items = [];
        try {
          const res = await fetch(`/api/ola-maps?action=autocomplete&input=${encodeURIComponent(query)}&location=${RESTAURANT_COORDINATES.lat},${RESTAURANT_COORDINATES.lng}`);
          if (searchSeq !== cornerSearchSeq) return;
          const data = res.ok ? await res.json().catch(() => null) : null;
          const predictions = data?.predictions || data?.results || [];
          if (Array.isArray(predictions) && predictions.length > 0) {
            items = predictions.slice(0, 5).map(p => ({
              lat: p.geometry?.location?.lat ?? p.lat,
              lng: p.geometry?.location?.lng ?? p.lng,
              title: p.structured_formatting?.main_text || p.description || p.display_name || 'Location',
              sub: p.structured_formatting?.secondary_text || '',
              desc: p.description || p.structured_formatting?.main_text || p.display_name || 'Location'
            })).filter(it => {
              const pLat = it.lat === null || it.lat === undefined || it.lat === '' ? NaN : Number(it.lat);
              const pLng = it.lng === null || it.lng === undefined || it.lng === '' ? NaN : Number(it.lng);
              return Number.isFinite(pLat) && Number.isFinite(pLng) && (pLat !== 0 || pLng !== 0);
            });
          }
        } catch {}

        if (searchSeq !== cornerSearchSeq) return;
        if (items.length === 0) {
          try {
            const pRes = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&lat=${RESTAURANT_COORDINATES.lat}&lon=${RESTAURANT_COORDINATES.lng}&limit=5`);
            if (searchSeq !== cornerSearchSeq) return;
            if (pRes.ok) {
              const pData = await pRes.json().catch(() => null);
              if (Array.isArray(pData?.features)) {
                items = pData.features.map(f => {
                  const coords = f.geometry?.coordinates || [];
                  const props = f.properties || {};
                  const title = props.name || props.street || props.city || query;
                  const sub = [props.city, props.state].filter(Boolean).join(', ');
                  return {
                    lat: Number(coords[1]),
                    lng: Number(coords[0]),
                    title,
                    sub,
                    desc: [title, sub].filter(Boolean).join(', ')
                  };
                }).filter(it => Number.isFinite(it.lat) && Number.isFinite(it.lng) && (it.lat !== 0 || it.lng !== 0));
              }
            }
          } catch {}
        }

        if (searchSeq !== cornerSearchSeq) return;
        if (items.length > 0 && cornerMapSearchResults) {
          cornerMapSearchResults.innerHTML = items.map((it, i) => `
            <button type="button" class="corner-map-search-item" data-idx="${i}" data-lat="${it.lat}" data-lng="${it.lng}" data-desc="${escapeHtml(it.desc)}">
              <div style="font-weight:700; color:#191817;">📍 ${escapeHtml(it.title)}</div>
              ${it.sub ? `<div style="font-size:0.74rem; color:#6B7280;">${escapeHtml(it.sub)}</div>` : ''}
            </button>
          `).join('');
          cornerMapSearchResults.querySelectorAll('.corner-map-search-item').forEach(btn => {
            btn.addEventListener('click', () => {
              const pLat = parseFloat(btn.getAttribute('data-lat'));
              const pLng = parseFloat(btn.getAttribute('data-lng'));
              const desc = btn.getAttribute('data-desc') || '';
              cornerReverseGeocodeSeq++;
              cornerUserEditedAddr = Boolean(desc);
              if (cornerAddressInput && desc) cornerAddressInput.value = desc.slice(0, 195);
              if (cornerMapLiveAddrPreview && desc) cornerMapLiveAddrPreview.textContent = desc;
              if (Number.isFinite(pLat) && Number.isFinite(pLng)) {
                setCornerPinCoords(pLat, pLng, true, !desc);
              }
              if (cornerMapSearchInput) cornerMapSearchInput.value = desc;
              cornerMapSearchResults.style.display = 'none';
            });
          });
        } else if (cornerMapSearchResults) {
          cornerMapSearchResults.innerHTML = '<div style="padding:8px 10px; font-size:0.82rem; color:#6B7280;">No suggestions found. Tap or drag orange pin directly on the map.</div>';
        }
      } catch {
        if (cornerMapSearchResults) {
          cornerMapSearchResults.innerHTML = '<div style="padding:8px 10px; font-size:0.82rem; color:#DC2626;">Map lookup failed. Tap map or type coordinates manually.</div>';
        }
      }
    };
    btnCornerMapSearch?.addEventListener('click', () => runCornerMapSearch(true));
    cornerMapSearchInput.addEventListener('input', () => {
      if (cornerMapSearchTimer) clearTimeout(cornerMapSearchTimer);
      cornerMapSearchTimer = setTimeout(() => runCornerMapSearch(false), 320);
    });
    cornerMapSearchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runCornerMapSearch(true);
      }
    });
  }

  function closeCornerModal(skipR2Cleanup = false) {
    if (skipR2Cleanup !== true && pendingCornerUploadedR2Key && typeof cloudflareR2Service.deleteImage === 'function') {
      cloudflareR2Service.deleteImage(pendingCornerUploadedR2Key).catch(() => {});
    }
    pendingCornerUploadedR2Key = '';
    if (modalCornerBackdrop) modalCornerBackdrop.classList.remove('open');
    backNav.removeStep('modal-corner');
    if (cornerMapSearchResults) cornerMapSearchResults.style.display = 'none';
  }

  function openAddCornerModal() {
    if (!modalCornerBackdrop) return;
    pendingCornerUploadedR2Key = '';
    cornerUserEditedAddr = false;
    if (cornerModalTitle) cornerModalTitle.textContent = 'Add Food Corner';
    if (cornerModalIcon) cornerModalIcon.textContent = '🏪';
    if (cornerEditId) cornerEditId.value = '';
    if (cornerTypeOutsideRadio) cornerTypeOutsideRadio.checked = true;
    if (cornerTypePersonalRadio) cornerTypePersonalRadio.checked = false;
    if (cornerNameInput) cornerNameInput.value = '';
    if (cornerEmojiInput) cornerEmojiInput.value = '🏪';
    if (cornerImageInput) cornerImageInput.value = '';
    updateCornerModalImagePreview('');
    if (cornerMapSearchInput) cornerMapSearchInput.value = '';
    if (cornerSortOrderInput) cornerSortOrderInput.value = String((dataService.getCorners()?.length || 0) + 1);
    if (cornerKitchenEnabledToggle) cornerKitchenEnabledToggle.checked = true;
    if (cornerPrepMinInput) cornerPrepMinInput.value = '';
    if (cornerPrepMaxInput) cornerPrepMaxInput.value = '';
    if (cornerPersonalOffersToggle) cornerPersonalOffersToggle.checked = true;
    if (cornerPinInput) cornerPinInput.value = '';
    if (cornerSoftwareFeeInput) cornerSoftwareFeeInput.value = '0';
    if (cornerAddressInput) cornerAddressInput.value = '';
    if (cornerHandoverMode) cornerHandoverMode.value = 'auto';
    if (cornerDeliveryMode) cornerDeliveryMode.value = 'free';
    if (cornerDeliveryFeeInput) cornerDeliveryFeeInput.value = '20';
    const defSettings = dataService.getSettings();
    const defMax = Math.max(1, Math.min(30, Math.round(Number(defSettings?.deliveryRadiusKm || 7))));
    const defBase = Math.max(1, Math.min(defMax, Math.round(Number(defSettings?.deliveryBaseRadiusKm ?? Math.min(3, defMax)))));
    if (cornerCustomDeliveryRules) cornerCustomDeliveryRules.checked = false;
    if (cornerBaseRadiusSlider) cornerBaseRadiusSlider.value = defBase;
    if (cornerMaxRadiusSlider) cornerMaxRadiusSlider.value = defMax;
    if (cornerExtraPerKmInput) cornerExtraPerKmInput.value = String(defSettings?.deliveryExtraPerKmFee || 0);
    if (cornerCodLimitEnabled) cornerCodLimitEnabled.checked = Boolean(defSettings?.codDistanceLimitEnabled);
    if (cornerCodMaxSlider) cornerCodMaxSlider.value = Math.max(1, Math.min(30, Math.round(Number(defSettings?.codMaxDistanceKm || 3))));
    if (cornerPromoAllowed) cornerPromoAllowed.checked = false;
    if (cornerPromoCode) cornerPromoCode.value = '';
    if (cornerCouponBearer) cornerCouponBearer.value = 'savera';
    if (cornerPromoMaxPct) cornerPromoMaxPct.value = '';
    if (cornerPromoMaxAmt) cornerPromoMaxAmt.value = '';
    if (cornerDynamicEnabled) cornerDynamicEnabled.checked = false;
    if (cornerDynamicMin) cornerDynamicMin.value = '';
    if (cornerDynamicPct) cornerDynamicPct.value = '';

    modalCornerBackdrop.classList.add('open');
    backNav.pushStep('modal-corner', () => closeCornerModal(false));
    syncCornerFormTypeUI();
    initCornerMapPicker(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng);
  }

  function openEditCornerModal(cornerId) {
    const corner = dataService.getCornerById(cornerId);
    if (!corner || !modalCornerBackdrop) return;
    pendingCornerUploadedR2Key = '';
    cornerUserEditedAddr = Boolean(corner.addressLabel);
    if (cornerModalTitle) cornerModalTitle.textContent = `Edit Corner: ${corner.name}`;
    if (cornerModalIcon) cornerModalIcon.textContent = corner.emoji || '🏪';
    if (cornerEditId) cornerEditId.value = corner.id;
    const isPersonal = corner.cornerType === 'personal';
    if (cornerTypeOutsideRadio) cornerTypeOutsideRadio.checked = !isPersonal;
    if (cornerTypePersonalRadio) cornerTypePersonalRadio.checked = isPersonal;
    if (cornerNameInput) cornerNameInput.value = corner.name || '';
    if (cornerEmojiInput) cornerEmojiInput.value = corner.emoji || (isPersonal ? '🍨' : '🏪');
    if (cornerImageInput) cornerImageInput.value = corner.image || '';
    updateCornerModalImagePreview(corner.image || '');
    if (cornerMapSearchInput) cornerMapSearchInput.value = '';
    if (cornerSortOrderInput) cornerSortOrderInput.value = String(corner.sortOrder ?? 1);
    if (cornerKitchenEnabledToggle) cornerKitchenEnabledToggle.checked = corner.isEnabledByKitchen !== false;
    const hasCornerPrepMin = corner.prepMinMins !== undefined && corner.prepMinMins !== null && corner.prepMinMins !== '';
    const hasCornerPrepMax = corner.prepMaxMins !== undefined && corner.prepMaxMins !== null && corner.prepMaxMins !== '';
    if (cornerPrepMinInput) cornerPrepMinInput.value = hasCornerPrepMin ? String(corner.prepMinMins) : '';
    if (cornerPrepMaxInput) cornerPrepMaxInput.value = hasCornerPrepMax ? String(corner.prepMaxMins) : '';
    if (cornerPersonalOffersToggle) cornerPersonalOffersToggle.checked = corner.offersEnabled !== false;
    if (cornerPinInput) cornerPinInput.value = '';
    if (cornerSoftwareFeeInput) cornerSoftwareFeeInput.value = String(corner.defaultSoftwareFee ?? 0);
    if (cornerAddressInput) cornerAddressInput.value = corner.addressLabel || '';
    if (cornerMapLiveAddrPreview) {
      cornerMapLiveAddrPreview.textContent = corner.addressLabel || 'Drag pin or search landmark to update address';
    }
    if (cornerHandoverMode) cornerHandoverMode.value = corner.handoverMode || 'auto';
    if (cornerDeliveryMode) cornerDeliveryMode.value = corner.cornerOnlyDeliveryMode || 'free';
    if (cornerDeliveryFeeInput) cornerDeliveryFeeInput.value = String(corner.cornerOnlyDeliveryFee ?? 20);
    const kSet = dataService.getSettings();
    const kMax = Math.max(1, Math.min(30, Math.round(Number(kSet?.deliveryRadiusKm || 7))));
    const kBase = Math.max(1, Math.min(kMax, Math.round(Number(kSet?.deliveryBaseRadiusKm ?? Math.min(3, kMax)))));
    const hasCustomDist = Boolean(corner.customDeliveryRulesEnabled);
    const cMax = hasCustomDist ? Math.max(1, Math.min(30, Math.round(Number(corner.deliveryMaxRadiusKm || kMax)))) : kMax;
    const cBase = hasCustomDist ? Math.max(1, Math.min(cMax, Math.round(Number(corner.deliveryBaseRadiusKm ?? Math.min(3, cMax))))) : kBase;
    const cRate = hasCustomDist ? Math.max(0, Number(corner.deliveryExtraPerKmFee ?? 0)) : Math.max(0, Number(kSet?.deliveryExtraPerKmFee || 0));
    const cCodOn = hasCustomDist ? Boolean(corner.codDistanceLimitEnabled) : Boolean(kSet?.codDistanceLimitEnabled);
    const cCodKm = hasCustomDist ? Math.max(1, Math.min(30, Math.round(Number(corner.codMaxDistanceKm || 3)))) : Math.max(1, Math.min(30, Math.round(Number(kSet?.codMaxDistanceKm || 3))));
    if (cornerCustomDeliveryRules) cornerCustomDeliveryRules.checked = hasCustomDist;
    if (cornerBaseRadiusSlider) cornerBaseRadiusSlider.value = cBase;
    if (cornerMaxRadiusSlider) cornerMaxRadiusSlider.value = cMax;
    if (cornerExtraPerKmInput) cornerExtraPerKmInput.value = String(cRate);
    if (cornerCodLimitEnabled) cornerCodLimitEnabled.checked = cCodOn;
    if (cornerCodMaxSlider) cornerCodMaxSlider.value = cCodKm;
    if (cornerPromoAllowed) cornerPromoAllowed.checked = Boolean(corner.promoAllowed);
    if (cornerPromoCode) cornerPromoCode.value = corner.promoCode || '';
    if (cornerCouponBearer) cornerCouponBearer.value = corner.couponBearerMode || 'savera';
    if (cornerPromoMaxPct) cornerPromoMaxPct.value = corner.promoMaxPercent ?? '';
    if (cornerPromoMaxAmt) cornerPromoMaxAmt.value = corner.promoMaxAmount ?? '';
    if (cornerDynamicEnabled) cornerDynamicEnabled.checked = Boolean(corner.dynamicPricingEnabled);
    if (cornerDynamicMin) cornerDynamicMin.value = corner.dynamicPricingMinOrder ?? '';
    if (cornerDynamicPct) cornerDynamicPct.value = corner.dynamicPricingDiscountPct ?? '';

    modalCornerBackdrop.classList.add('open');
    backNav.pushStep('modal-corner', () => closeCornerModal(false));
    syncCornerFormTypeUI();
    initCornerMapPicker(corner.lat ?? RESTAURANT_COORDINATES.lat, corner.lng ?? RESTAURANT_COORDINATES.lng);
  }

  function getCornerMenuCounts(cornerId) {
    const cid = String(cornerId || '').trim().toLowerCase();
    const categories = typeof dataService.getCategories === 'function' ? (dataService.getCategories() || []) : [];
    const dishes = typeof dataService.getDishes === 'function' ? (dataService.getDishes() || []) : [];
    const cornerCats = categories.filter(c => String(c?.cornerId || c?.corner_id || '').trim().toLowerCase() === cid);
    const cornerCatKeys = new Set();
    cornerCats.forEach(c => {
      if (c?.id) cornerCatKeys.add(String(c.id).trim().toLowerCase());
      if (c?.slug) cornerCatKeys.add(String(c.slug).trim().toLowerCase());
    });
    const cornerDishes = dishes.filter(d => {
      if (!d) return false;
      const dCid = String(d.cornerId || d.corner_id || '').trim().toLowerCase();
      if (dCid) return dCid === cid;
      const dCat = String(d.category || '').trim().toLowerCase();
      return Boolean(dCat && cornerCatKeys.has(dCat));
    });
    return { categories: cornerCats, dishes: cornerDishes };
  }

  function closeCornerMenuDetailInternal() {
    currentOpenedCornerMenuId = null;
    currentCornerCatFilter = 'all';
    cornerDishSearchQuery = '';
    reorderModeState.cornerDishes = false;
    syncReorderToggleUI('cornerDishes', btnReorderCornerDishesToggle, cornerDishesGrid, false);
    if (cornerDishSearchInput) cornerDishSearchInput.value = '';
    if (btnClearCornerDishSearch) btnClearCornerDishSearch.style.display = 'none';
    if (cornerMenuPanel) cornerMenuPanel.style.display = 'none';
    if (cornersOverviewPanel) cornersOverviewPanel.style.display = 'block';
    renderCorners();
  }

  function closeCornerMenuDetail() {
    closeCornerMenuDetailInternal();
    backNav.removeStep('corner-menu-detail');
  }

  if (btnReorderCornerDishesToggle) {
    btnReorderCornerDishesToggle.addEventListener('click', () => {
      reorderModeState.cornerDishes = !reorderModeState.cornerDishes;
      syncReorderToggleUI('cornerDishes', btnReorderCornerDishesToggle, cornerDishesGrid, !cornerDishSearchQuery);
      if (reorderModeState.cornerDishes) {
        showToast('↕️ Drag any corner dish card and drop it at the # you want. Tap Done when finished.', 'info');
      }
    });
  }

  function renderCornerMenuPanel() {
    if (!currentOpenedCornerMenuId) return;
    if (activeReorderDrag && activeReorderDrag.gridEl === cornerDishesGrid) {
      pendingDeferredMenuRender = true;
      return;
    }
    const corner = typeof dataService.getCornerById === 'function'
      ? dataService.getCornerById(currentOpenedCornerMenuId)
      : null;
    if (!corner) {
      closeCornerMenuDetail();
      return;
    }

    const isPersonal = corner.cornerType === 'personal';
    const cornerImg = typeof dataService.sanitizeCornerImageUrl === 'function'
      ? dataService.sanitizeCornerImageUrl(corner.image || '', '/savera-logo.png')
      : (corner.image || '/savera-logo.png');

    if (cornerMenuAvatar) cornerMenuAvatar.src = cornerImg;
    if (cornerMenuTitle) cornerMenuTitle.textContent = `${corner.name} — Menu`;
    if (cornerMenuTypeBadge) {
      cornerMenuTypeBadge.className = `corner-type-pill-badge ${isPersonal ? 'type-personal' : 'type-outside'}`;
      cornerMenuTypeBadge.textContent = isPersonal ? '❄️ Personal / Inside Counter' : '🏪 Outside Corner Shop';
    }
    if (cornerMenuHint) {
      cornerMenuHint.textContent = isPersonal
        ? 'Inside Counter items go straight to Savera Main Kitchen queue with Main Menu pricing.'
        : 'Outside Corner items use Main Price (shown to Corner & payout) + Commission (added for Customers).';
    }

    const { categories: cornerCats, dishes: cornerDishes } = getCornerMenuCounts(corner.id);
    if (cornerMenuDishCount) {
      cornerMenuDishCount.textContent = `${cornerDishes.length} Dish${cornerDishes.length === 1 ? '' : 'es'}`;
    }
    if (cornerMenuCatCount) {
      cornerMenuCatCount.textContent = String(cornerCats.length);
    }

    if (
      currentCornerCatFilter !== 'all' &&
      !cornerCats.some(c => c.slug === currentCornerCatFilter || c.id === currentCornerCatFilter)
    ) {
      currentCornerCatFilter = 'all';
    }

    if (cornerMenuCategoriesList) {
      const allPillHtml = `
        <div class="corner-cat-pill-wrap ${currentCornerCatFilter === 'all' ? 'active' : ''}">
          <button type="button" class="corner-cat-pill-btn js-corner-cat-filter" data-cat="all">
            🍽️ All (${cornerDishes.length})
          </button>
        </div>`;
      const catPillsHtml = cornerCats.map(cat => {
        const slug = cat.slug || cat.id;
        const count = cornerDishes.filter(d => d.category === slug || d.category === cat.id).length;
        const isActive = currentCornerCatFilter === slug || currentCornerCatFilter === cat.id;
        const resolvedImg = resolveAdminCategoryImageUrl(cat);
        const safeImg = escapeHtml(resolvedImg);
        const safeEmoji = escapeHtml(cat.emoji || '🍽️');
        const safeName = escapeHtml(cat.name);
        const isRoundPhoto = isAdminRoundPhotoCategoryUrl(resolvedImg);
        const visualHtml = resolvedImg
          ? `<span class="corner-cat-pill-thumb${isRoundPhoto ? ' is-round-photo' : ''}">
               <img src="${safeImg}" alt="${safeName}" class="corner-cat-pill-img${isRoundPhoto ? ' is-round-photo' : ''}" loading="lazy" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='inline-flex';" />
               <span class="corner-cat-pill-emoji" style="display:none;">${safeEmoji}</span>
             </span>`
          : `<span class="corner-cat-pill-emoji">${safeEmoji}</span>`;
        return `
          <div class="corner-cat-pill-wrap ${isActive ? 'active' : ''}">
            <button type="button" class="corner-cat-pill-btn js-corner-cat-filter" data-cat="${escapeHtml(slug)}">
              ${visualHtml} <span>${safeName} (${count})</span>
            </button>
            <button type="button" class="corner-cat-pill-icon js-corner-edit-cat" data-id="${escapeHtml(cat.id)}" title="Edit category">
              <i class="fa-solid fa-pen"></i>
            </button>
            <button type="button" class="corner-cat-pill-icon is-danger js-corner-delete-cat" data-id="${escapeHtml(cat.id)}" title="Delete category">
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>`;
      }).join('');
      cornerMenuCategoriesList.innerHTML = allPillHtml + catPillsHtml;

      cornerMenuCategoriesList.querySelectorAll('.js-corner-cat-filter').forEach(btn => {
        btn.addEventListener('click', () => {
          currentCornerCatFilter = btn.getAttribute('data-cat') || 'all';
          renderCornerMenuPanel();
        });
      });
      cornerMenuCategoriesList.querySelectorAll('.js-corner-edit-cat').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          openEditCategoryModal(btn.getAttribute('data-id'));
        });
      });
      cornerMenuCategoriesList.querySelectorAll('.js-corner-delete-cat').forEach(btn => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          await deleteCategoryPrompt(btn.getAttribute('data-id'));
          renderCornerMenuPanel();
        });
      });
    }

    let filteredDishes = cornerDishes;
    if (currentCornerCatFilter !== 'all') {
      const catObj = cornerCats.find(c => c.slug === currentCornerCatFilter || c.id === currentCornerCatFilter);
      filteredDishes = filteredDishes.filter(d =>
        d.category === currentCornerCatFilter || (catObj && (d.category === catObj.slug || d.category === catObj.id))
      );
    }
    if (cornerDishSearchQuery) {
      const tokens = cornerDishSearchQuery.toLowerCase().split(/\s+/).filter(Boolean);
      filteredDishes = filteredDishes.filter(d => {
        const comboStr = Array.isArray(d.comboItems) ? d.comboItems.join(' ') : '';
        const fullText = `${d.name || ''} ${d.desc || ''} ${comboStr} ${d.badge || ''} ${d.diet || ''}`.toLowerCase();
        return tokens.every(token => fullText.includes(token));
      });
    }

    if (!cornerDishesGrid) return;
    if (filteredDishes.length === 0) {
      cornerDishesGrid.innerHTML = '';
      syncReorderToggleUI('cornerDishes', btnReorderCornerDishesToggle, cornerDishesGrid, false);
      attachGridDragReorder(cornerDishesGrid, { enabled: false, modeKey: 'cornerDishes' });
      if (cornerDishesEmptyState) {
        cornerDishesEmptyState.style.display = 'block';
        if (cornerDishesEmptyTitle) {
          cornerDishesEmptyTitle.textContent = cornerDishSearchQuery
            ? `No dishes matching "${cornerDishSearchQuery}" in ${corner.name}`
            : `No menu items added to "${corner.name}" yet`;
        }
        if (cornerDishesEmptyDesc) {
          cornerDishesEmptyDesc.textContent = isPersonal
            ? `Add dishes for ${corner.name} to make them available on your menu.`
            : `Add your first dish for ${corner.name} with Main Price (shown to Corner) and Commission (added for Customers).`;
        }
      }
      return;
    }

    if (cornerDishesEmptyState) cornerDishesEmptyState.style.display = 'none';
    const showCornerHandles = !cornerDishSearchQuery;
    const canReorderCorner = showCornerHandles && filteredDishes.length > 1;
    cornerDishesGrid.innerHTML = filteredDishes
      .map((dish, idx) => buildAdminDishCardHtml(dish, {
        showCategoryChip: true,
        reorderPos: showCornerHandles ? (idx + 1) : 0,
        reorderEnabled: showCornerHandles
      }))
      .join('');
    bindAdminDishGridEvents(cornerDishesGrid, { verboseStockToast: true, modeKey: 'cornerDishes' });
    syncReorderToggleUI('cornerDishes', btnReorderCornerDishesToggle, cornerDishesGrid, canReorderCorner);
    attachGridDragReorder(cornerDishesGrid, {
      enabled: canReorderCorner,
      modeKey: 'cornerDishes',
      onCommitOrder: commitDishReorder
    });
  }

  function openCornerMenuDetail(cornerId) {
    const cid = String(cornerId || '').trim().toLowerCase();
    const corner = cid && typeof dataService.getCornerById === 'function' ? dataService.getCornerById(cid) : null;
    if (!corner) return;
    currentOpenedCornerMenuId = corner.id;
    currentCornerCatFilter = 'all';
    cornerDishSearchQuery = '';
    if (cornerDishSearchInput) cornerDishSearchInput.value = '';
    if (btnClearCornerDishSearch) btnClearCornerDishSearch.style.display = 'none';

    if (cornersOverviewPanel) cornersOverviewPanel.style.display = 'none';
    if (cornerMenuPanel) {
      cornerMenuPanel.style.display = 'block';
      cornerMenuPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    renderCornerMenuPanel();
    backNav.pushStep('corner-menu-detail', () => closeCornerMenuDetailInternal());
  }

  if (btnBackToCorners) {
    btnBackToCorners.addEventListener('click', closeCornerMenuDetail);
  }
  if (btnCornerAddCat) {
    btnCornerAddCat.addEventListener('click', () => {
      openAddCategoryModal(currentOpenedCornerMenuId || '');
    });
  }
  if (btnCornerAddCombo) {
    btnCornerAddCombo.addEventListener('click', () => {
      openAddComboModal({ cornerId: currentOpenedCornerMenuId || '' });
    });
  }
  if (btnCornerAddDish) {
    btnCornerAddDish.addEventListener('click', () => {
      const catFilter = currentCornerCatFilter !== 'all' ? currentCornerCatFilter : '';
      openAddDishModal(catFilter, { cornerId: currentOpenedCornerMenuId || '' });
    });
  }
  if (btnCornerEmptyAddDish) {
    btnCornerEmptyAddDish.addEventListener('click', () => {
      const catFilter = currentCornerCatFilter !== 'all' ? currentCornerCatFilter : '';
      openAddDishModal(catFilter, { cornerId: currentOpenedCornerMenuId || '' });
    });
  }
  if (cornerDishSearchInput) {
    cornerDishSearchInput.addEventListener('input', (e) => {
      cornerDishSearchQuery = e.target.value.toLowerCase().trim();
      if (btnClearCornerDishSearch) {
        btnClearCornerDishSearch.style.display = cornerDishSearchQuery.length > 0 ? 'block' : 'none';
      }
      renderCornerMenuPanel();
    });
  }
  if (btnClearCornerDishSearch) {
    btnClearCornerDishSearch.addEventListener('click', () => {
      if (cornerDishSearchInput) cornerDishSearchInput.value = '';
      cornerDishSearchQuery = '';
      btnClearCornerDishSearch.style.display = 'none';
      renderCornerMenuPanel();
    });
  }

  function renderCorners() {
    const corners = typeof dataService.getCorners === 'function' ? dataService.getCorners() : [];
    const settings = dataService.getSettings();
    if (mainCornerImgPreview && typeof dataService.getMainCornerImage === 'function') {
      mainCornerImgPreview.src = dataService.getMainCornerImage();
    }
    if (adminMultiCornerMode) {
      adminMultiCornerMode.value = settings?.multiCornerPickupMode === 'rider_direct' ? 'rider_direct' : 'bring_to_savera';
    }
    if (cornersCountBadge) cornersCountBadge.textContent = `${corners.length} Corner${corners.length === 1 ? '' : 's'}`;
    if (!adminCornersGrid) return;

    if (corners.length === 0) {
      adminCornersGrid.innerHTML = '';
      if (cornersEmptyState) cornersEmptyState.style.display = 'block';
      populateCornerSelects();
      updateOrderBadges();
      return;
    }

    if (cornersEmptyState) cornersEmptyState.style.display = 'none';
    adminCornersGrid.innerHTML = corners.map(c => {
      const isPersonal = c.cornerType === 'personal';
      const isKitchenOn = c.isEnabledByKitchen !== false;
      const isShopOpen = c.isOpenByCorner !== false;
      const menuCounts = getCornerMenuCounts(c.id);
      const dishTotal = menuCounts.dishes.length;
      const catTotal = menuCounts.categories.length;
      const cPrep = typeof dataService.resolveCornerPrepTimeRange === 'function'
        ? dataService.resolveCornerPrepTimeRange(c, null)
        : null;
      const prepChipHtml = cPrep
        ? `<span class="corner-chip">${cPrep.minMins === 0 && cPrep.maxMins === 0 ? '⚡ Instant' : `⏱️ ${escapeHtml(cPrep.shortLabel)} prep`}</span>`
        : `<span class="corner-chip" style="opacity:0.8;">⏱️ Main Hours Prep</span>`;
      const menuCountChip = `<span class="corner-chip">🍽️ ${dishTotal} Dish${dishTotal === 1 ? '' : 'es'} &bull; ${catTotal} Cat${catTotal === 1 ? '' : 's'}</span>${prepChipHtml}`;
      const distKm = !isPersonal && c.lat !== null && c.lng !== null
        ? computeRoadDistanceKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, c.lat, c.lng)
        : null;
      const distChip = distKm !== null
        ? `<span class="corner-chip">📍 ${distKm < 1 ? `${Math.round(distKm * 1000)}m` : `${distKm.toFixed(1)}km`} from Savera</span>`
        : (!isPersonal ? `<span class="corner-chip">📍 At Savera Main</span>` : '');
      const delivChip = !isPersonal
        ? `<span class="corner-chip">🚚 ${c.cornerOnlyDeliveryMode === 'fixed' ? `₹${c.cornerOnlyDeliveryFee} Fixed` : (c.cornerOnlyDeliveryMode === 'rider_distance' ? 'Distance Fee' : 'Free Delivery')}</span>`
        : `<span class="corner-chip">🎁 Offers: ${c.offersEnabled ? 'ON' : 'OFF'}</span>`;
      const customDistChip = !isPersonal
        ? (c.customDeliveryRulesEnabled
            ? `<span class="corner-chip">🛵 ${c.deliveryBaseRadiusKm ?? c.deliveryMaxRadiusKm ?? 7}–${c.deliveryMaxRadiusKm ?? 7} km${Number(c.deliveryExtraPerKmFee) > 0 ? ` (+₹${c.deliveryExtraPerKmFee}/km)` : ''}${c.codDistanceLimitEnabled ? ` • COD ≤${c.codMaxDistanceKm ?? 3} km` : ''}</span>`
            : `<span class="corner-chip" style="opacity:0.8;">🛵 Kitchen Zone/COD</span>`)
        : '';
      const couponChip = !isPersonal && c.promoAllowed
        ? `<span class="corner-chip">🎟️ ${c.promoCode ? escapeHtml(c.promoCode) : 'Store Coupons'} (${c.couponBearerMode === 'split_50_50' ? '50/50 Split' : (c.couponBearerMode === 'corner' ? 'Corner Pays' : 'Savera Pays')})</span>`
        : '';
      const cornerImg = typeof dataService.sanitizeCornerImageUrl === 'function'
        ? dataService.sanitizeCornerImageUrl(c.image || '', '/savera-logo.png')
        : (c.image || '/savera-logo.png');

      return `
        <article class="corner-admin-card ${!isKitchenOn ? 'is-kitchen-locked' : ''}" data-id="${escapeHtml(c.id)}">
          <div class="corner-card-head">
            <div class="corner-card-title-row">
              <div class="corner-emoji-circle" style="overflow:hidden; padding:0; background:#FFF7ED; border:2px solid #FDBA74;">
                <img src="${escapeHtml(cornerImg)}" alt="${escapeHtml(c.name)}" style="width:100%; height:100%; object-fit:cover;" onerror="this.src='/savera-logo.png';">
              </div>
              <div>
                <h3 style="margin:0; font-size:1.05rem;">${escapeHtml(c.name)}</h3>
                <span class="corner-type-pill-badge ${isPersonal ? 'type-personal' : 'type-outside'}">
                  ${isPersonal ? '❄️ Personal / Inside Counter' : '🏪 Outside Corner Shop'}
                </span>
              </div>
            </div>
          </div>

          <div class="corner-status-chips">
            <span class="corner-chip ${isKitchenOn ? 'chip-open' : 'chip-locked'}">
              ${isKitchenOn ? '🟢 Kitchen Enabled' : '🔒 Locked OFF by Kitchen'}
            </span>
            ${!isPersonal && isKitchenOn ? `
              <span class="corner-chip ${isShopOpen ? 'chip-open' : 'chip-self-closed'}">
                ${isShopOpen ? '🟢 Corner Shop Open' : '🟡 Self-Closed by Corner'}
              </span>
            ` : ''}
            ${menuCountChip}
            ${distChip}
            ${delivChip}
            ${customDistChip}
            ${couponChip}
          </div>

          <div class="corner-lock-row">
            <div>
              <strong style="font-size:0.84rem;">Kitchen Master Power</strong>
              <div style="font-size:0.74rem; color:#6B7280;">${isKitchenOn ? 'Live to customers & portal' : 'Blocked: corner cannot open'}</div>
            </div>
            <label class="admin-switch">
              <input type="checkbox" class="corner-kitchen-lock-switch" data-id="${escapeHtml(c.id)}" ${isKitchenOn ? 'checked' : ''}>
              <span class="admin-slider"></span>
            </label>
          </div>

          <div class="corner-card-actions" style="flex-wrap:wrap;">
            <button type="button" class="btn btn-brand-primary btn-manage-corner-menu" data-id="${escapeHtml(c.id)}" style="flex:1; min-width:130px;">
              <i class="fa-solid fa-utensils"></i> Menu (${dishTotal})
            </button>
            <button type="button" class="btn btn-secondary btn-edit-corner" data-id="${escapeHtml(c.id)}" style="flex:1; min-width:130px;">
              <i class="fa-solid fa-pen-to-square"></i> Settings / Map
            </button>
            <button type="button" class="btn btn-modal-cancel btn-delete-corner" data-id="${escapeHtml(c.id)}" title="Delete Corner">
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>
        </article>
      `;
    }).join('');

    adminCornersGrid.querySelectorAll('.btn-manage-corner-menu').forEach(btn => {
      btn.addEventListener('click', () => openCornerMenuDetail(btn.getAttribute('data-id')));
    });
    adminCornersGrid.querySelectorAll('.btn-edit-corner').forEach(btn => {
      btn.addEventListener('click', () => openEditCornerModal(btn.getAttribute('data-id')));
    });
    adminCornersGrid.querySelectorAll('.btn-delete-corner').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-id');
        const c = dataService.getCornerById(id);
        if (!c || !confirm(`Delete corner "${c.name}"? Its dishes/categories will move back to Savera Main Menu.`)) return;
        try {
          await dataService.deleteCorner(id);
          renderCorners();
          renderCategories();
          renderDishes();
          showToast(`Corner "${c.name}" deleted.`, 'info');
        } catch (err) {
          showToast(`Failed to delete corner: ${err?.message || err}`, 'error');
        }
      });
    });
    adminCornersGrid.querySelectorAll('.corner-kitchen-lock-switch').forEach(chk => {
      chk.addEventListener('change', async () => {
        const id = chk.getAttribute('data-id');
        const c = dataService.getCornerById(id);
        if (!c) return;
        const nextEnabled = Boolean(chk.checked);
        chk.disabled = true;
        try {
          await dataService.saveCorner({
            ...c,
            is_enabled_by_kitchen: nextEnabled
          });
          renderCorners();
          showToast(
            nextEnabled
              ? `🟢 "${c.name}" unlocked & enabled by Main Kitchen.`
              : `🔒 "${c.name}" locked OFF by Main Kitchen. Corner portal cannot turn it back on.`,
            nextEnabled ? 'success' : 'warning'
          );
        } catch (err) {
          chk.checked = !nextEnabled;
          showToast(`Error updating lock: ${err?.message || err}`, 'error');
        } finally {
          chk.disabled = false;
        }
      });
    });
    populateCornerSelects();
    updateOrderBadges();
  }

  if (btnSaveMultiCornerMode && adminMultiCornerMode) {
    btnSaveMultiCornerMode.addEventListener('click', async () => {
      const mode = adminMultiCornerMode.value === 'rider_direct' ? 'rider_direct' : 'bring_to_savera';
      btnSaveMultiCornerMode.disabled = true;
      try {
        if (!(await ensureLiveSettingsSyncedForSave())) return;
        const res = await dataService.patchSettings({ multiCornerPickupMode: mode });
        assertCloudSettingsSynced(res);
        showToast(
          mode === 'bring_to_savera'
            ? '🏃 Multi-corner orders set to Bring to Savera Main.'
            : '🛵 Riders set to visit multi-corners directly.',
          'success'
        );
      } catch (err) {
        showToast(`Failed to save pickup rule: ${err?.message || err}`, 'error');
      } finally {
        btnSaveMultiCornerMode.disabled = false;
      }
    });
  }

  if (btnOpenAddCorner) btnOpenAddCorner.addEventListener('click', openAddCornerModal);
  if (btnEmptyAddCorner) btnEmptyAddCorner.addEventListener('click', openAddCornerModal);
  if (modalCornerClose) modalCornerClose.addEventListener('click', () => closeCornerModal(false));
  if (btnCancelCorner) btnCancelCorner.addEventListener('click', () => closeCornerModal(false));
  if (modalCornerBackdrop) {
    modalCornerBackdrop.addEventListener('click', (e) => {
      if (e.target === modalCornerBackdrop) closeCornerModal(false);
    });
  }

  if (formCorner) {
    formCorner.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (isSavingCorner) return;
      if (isUploadingCornerPhoto) {
        showToast('⚠️ Corner photo is still uploading to R2. Please wait...', 'warning');
        return;
      }
      const name = cornerNameInput ? cornerNameInput.value.trim() : '';
      if (!name) {
        showToast('Corner name is required.', 'warning');
        if (cornerNameInput) cornerNameInput.focus();
        return;
      }
      const existingId = cornerEditId ? cornerEditId.value.trim() : '';
      const existingCornerObj = existingId ? dataService.getCornerById(existingId) : null;
      let slugId = existingId;
      if (!slugId) {
        const baseSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 44) || `corner-${Date.now()}`;
        slugId = baseSlug;
        const allCurCorners = typeof dataService.getCorners === 'function' ? (dataService.getCorners() || []) : [];
        let suffix = 2;
        while (allCurCorners.some(c => c && String(c.id).toLowerCase() === slugId)) {
          slugId = `${baseSlug.slice(0, 40)}-${suffix++}`;
        }
      }
      const isPersonal = Boolean(cornerTypePersonalRadio && cornerTypePersonalRadio.checked);
      const rawPin = cornerPinInput ? cornerPinInput.value.trim() : '';
      if (!isPersonal && rawPin && !/^\d{4,6}$/.test(rawPin)) {
        showToast('Corner login PIN must be 4 to 6 digits.', 'warning');
        if (cornerPinInput) cornerPinInput.focus();
        return;
      }
      const rawImgVal = cornerImageInput ? cornerImageInput.value.trim() : '';
      const cleanImg = rawImgVal && typeof dataService.sanitizeCornerImageUrl === 'function'
        ? dataService.sanitizeCornerImageUrl(rawImgVal, '')
        : rawImgVal;

      const payload = {
        id: slugId,
        name,
        emoji: (cornerEmojiInput ? cornerEmojiInput.value.trim() : '') || (isPersonal ? '🍨' : '🏪'),
        image: cleanImg,
        sort_order: cornerSortOrderInput ? (parseInt(cornerSortOrderInput.value, 10) || 1) : 1,
        corner_type: isPersonal ? 'personal' : 'outside',
        is_enabled_by_kitchen: cornerKitchenEnabledToggle ? cornerKitchenEnabledToggle.checked : true,
        prep_min_mins: dataService.resolveCornerPrepTimeRange({
          prepMinMins: cornerPrepMinInput?.value?.trim(),
          prepMaxMins: cornerPrepMaxInput?.value?.trim()
        }, null)?.minMins ?? null,
        prep_max_mins: dataService.resolveCornerPrepTimeRange({
          prepMinMins: cornerPrepMinInput?.value?.trim(),
          prepMaxMins: cornerPrepMaxInput?.value?.trim()
        }, null)?.maxMins ?? null,
        offers_enabled: isPersonal ? (cornerPersonalOffersToggle ? cornerPersonalOffersToggle.checked : true) : Boolean(cornerPromoAllowed?.checked || cornerDynamicEnabled?.checked),
        ...(!isPersonal ? {
          ...(rawPin ? { pin: rawPin } : {}),
          lat: cornerLatInput && cornerLatInput.value !== '' ? Number(cornerLatInput.value) : RESTAURANT_COORDINATES.lat,
          lng: cornerLngInput && cornerLngInput.value !== '' ? Number(cornerLngInput.value) : RESTAURANT_COORDINATES.lng,
          address_label: cornerAddressInput ? cornerAddressInput.value.trim() : '',
          handover_mode: cornerHandoverMode ? cornerHandoverMode.value : 'auto',
          corner_only_delivery_mode: cornerDeliveryMode ? cornerDeliveryMode.value : 'free',
          corner_only_delivery_fee: cornerDeliveryFeeInput ? Math.max(0, Math.round(Number(cornerDeliveryFeeInput.value) || 0)) : 0,
          custom_delivery_rules_enabled: Boolean(cornerCustomDeliveryRules?.checked),
          ...(cornerCustomDeliveryRules?.checked ? (() => {
            const cMax = Math.max(1, Math.min(30, Math.round(Number(cornerMaxRadiusSlider?.value || 7))));
            const cBase = Math.max(1, Math.min(cMax, Math.round(Number(cornerBaseRadiusSlider?.value || Math.min(3, cMax)))));
            const cExtra = Math.max(0, Math.round((Number(cornerExtraPerKmInput?.value) || 0) * 100) / 100);
            const cCodOn = Boolean(cornerCodLimitEnabled?.checked);
            const cCodKm = Math.max(1, Math.min(30, Math.round(Number(cornerCodMaxSlider?.value || 3))));
            return {
              delivery_base_radius_km: cBase,
              delivery_max_radius_km: cMax,
              delivery_extra_per_km_fee: cExtra,
              cod_distance_limit_enabled: cCodOn,
              cod_max_distance_km: cCodKm
            };
          })() : {
            delivery_base_radius_km: null,
            delivery_max_radius_km: null,
            delivery_extra_per_km_fee: null,
            cod_distance_limit_enabled: null,
            cod_max_distance_km: null
          }),
          default_software_fee: cornerSoftwareFeeInput ? Math.max(0, Math.round(Number(cornerSoftwareFeeInput.value) || 0)) : 0,
          promo_allowed: cornerPromoAllowed ? cornerPromoAllowed.checked : false,
          promo_code: cornerPromoCode && cornerPromoCode.value.trim() ? cornerPromoCode.value.trim().toUpperCase() : null,
          coupon_bearer_mode: cornerCouponBearer ? cornerCouponBearer.value : 'savera',
          promo_max_percent: cornerPromoMaxPct && cornerPromoMaxPct.value !== '' ? Number(cornerPromoMaxPct.value) : null,
          promo_max_amount: cornerPromoMaxAmt && cornerPromoMaxAmt.value !== '' ? Number(cornerPromoMaxAmt.value) : null,
          dynamic_pricing_enabled: cornerDynamicEnabled ? cornerDynamicEnabled.checked : false,
          dynamic_pricing_min_order: cornerDynamicMin && cornerDynamicMin.value !== '' ? Number(cornerDynamicMin.value) : null,
          dynamic_pricing_discount_pct: cornerDynamicPct && cornerDynamicPct.value !== '' ? Number(cornerDynamicPct.value) : null
        } : {})
      };

      isSavingCorner = true;
      if (btnSaveCorner) btnSaveCorner.disabled = true;
      try {
        await dataService.saveCorner(payload);
        if (existingCornerObj?.image && existingCornerObj.image !== cleanImg && (existingCornerObj.image.includes('corners%2F') || existingCornerObj.image.includes('corners/')) && typeof cloudflareR2Service.deleteImage === 'function') {
          cloudflareR2Service.deleteImage(existingCornerObj.image).catch(() => {});
        }
        pendingCornerUploadedR2Key = '';
        closeCornerModal(true);
        renderCorners();
        renderCategories();
        if (currentOpenedCornerMenuId) renderCornerMenuPanel();
        showToast(`✅ Corner "${name}" saved successfully!`, 'success');
      } catch (err) {
        showToast(`⚠️ Error saving corner: ${err?.message || err}`, 'error');
      } finally {
        isSavingCorner = false;
        if (btnSaveCorner) btnSaveCorner.disabled = false;
      }
    });
  }

  // ========================================================
  // INITIALIZATION & TAB RESTORATION
  // ========================================================
  renderCategories();
  renderDishes();
  renderOrders();
  renderHoursAndRush();
  renderOffers();
  renderDeliveryOptions();
  updateOrderBadges();
  let overdueCheckInterval = null;
  function startOverdueChecker() {
    if (!overdueCheckInterval && !document.hidden) {
      overdueCheckInterval = setInterval(checkOverduePendingOrders, 10000);
    }
  }
  function stopOverdueChecker() {
    if (overdueCheckInterval) {
      clearInterval(overdueCheckInterval);
      overdueCheckInterval = null;
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopOverdueChecker();
    } else {
      syncNativeAcknowledgedKitchenAlarms();
      checkOverduePendingOrders();
      startOverdueChecker();
    }
  });
  window.addEventListener('focus', () => {
    syncNativeAcknowledgedKitchenAlarms();
  });
  checkOverduePendingOrders();
  startOverdueChecker();

  const initialHash = window.location.hash.toLowerCase();
  if (initialHash === '#hours' || initialHash === '#rush') {
    switchView('view-hours');
  } else if (initialHash === '#delivery' || initialHash === '#deliv' || initialHash === '#delivery-options') {
    switchView('view-delivery');
  } else if (initialHash === '#offers' || initialHash === '#offer' || initialHash === '#promo') {
    switchView('view-offers');
  } else if (initialHash === '#corners') {
    switchView('view-corners');
  } else if (initialHash === '#menu') {
    switchView('view-menu');
  } else if (initialHash === '#orders') {
    switchView('view-orders');
  } else {
    try {
      const savedTab = sessionStorage.getItem('quickbite_admin_tab');
      if (savedTab && (savedTab === 'view-hours' || savedTab === 'view-menu' || savedTab === 'view-offers' || savedTab === 'view-delivery' || savedTab === 'view-corners' || savedTab === 'view-orders')) {
        switchView(savedTab);
      } else {
        switchView('view-orders');
      }
    } catch {
      switchView('view-orders');
    }
  }

  window.addEventListener('hashchange', () => {
    const hash = window.location.hash.toLowerCase();
    if (hash === '#hours' || hash === '#rush') switchView('view-hours');
    else if (hash === '#delivery' || hash === '#deliv' || hash === '#delivery-options') switchView('view-delivery');
    else if (hash === '#offers' || hash === '#offer' || hash === '#promo') switchView('view-offers');
    else if (hash === '#corners') switchView('view-corners');
    else if (hash === '#orders') switchView('view-orders');
    else if (hash === '#menu') switchView('view-menu');
  });

  // Register DOM fallback checkers for bulletproof single-step back navigation
  backNav.registerFallbackChecker({
    isOpen: () => modalQuickPlaceBackdrop && modalQuickPlaceBackdrop.classList.contains('open'),
    close: () => closeQuickPlaceModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalMergePortionsBackdrop && modalMergePortionsBackdrop.classList.contains('open'),
    close: () => closeMergePortionsModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalCornerBackdrop && modalCornerBackdrop.classList.contains('open'),
    close: () => closeCornerModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => adminMenuDropdown && adminMenuDropdown.style.display !== 'none',
    close: () => closeAdminMenuDropdown()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalDishBackdrop && modalDishBackdrop.classList.contains('open'),
    close: () => closeDishModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalCategoryBackdrop && modalCategoryBackdrop.classList.contains('open'),
    close: () => closeCategoryModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalCodBlockBackdrop && modalCodBlockBackdrop.classList.contains('open'),
    close: () => closeCodBlockModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalReturnKitchenBackdrop && modalReturnKitchenBackdrop.classList.contains('open'),
    close: () => closeReturnKitchenModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalCancelOrderBackdrop && modalCancelOrderBackdrop.classList.contains('open'),
    close: () => closeCancelOrderModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalOrderBackdrop && modalOrderBackdrop.classList.contains('open'),
    close: () => closeOrderManageModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => cornerMenuPanel && cornerMenuPanel.style.display !== 'none' && currentOpenedCornerMenuId,
    close: () => closeCornerMenuDetailInternal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => categoryDetailPanel && categoryDetailPanel.style.display !== 'none' && currentOpenedCategorySlug,
    close: () => closeCategoryDetailInternal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => activeView && activeView !== 'view-orders',
    close: () => switchView('view-orders', false)
  });
  markPortalAppBooted();
};

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAdminApp);
  } else {
    initAdminApp();
  }
}
