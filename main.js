/**
 * Savera Paradise - Interactive Logic & Animation Engine
 */
import './performanceGovernor.js';
import './performanceTier.css';
import confetti from 'canvas-confetti';
import { dataService, RESTAURANT_COORDINATES, sanitizeDishImageUrl, getDishScheduleStatus, formatTime12h, formatDisplayOrderId, getNowInIST, isComboCategory, isComboDish, normalizeComboItems, parseComboItemsFromText, computeEstimatedDeliveryEta, computeBagPrepTimeRange, resolveCornerPrepTimeRange, getCachedRoadRoute, normalizePortionVariants, resolveDishPortion, formatDishNameWithPortion, resolveDishDetailPresentation } from './dataService.js';
import { supabase } from './supabaseClient.js';
import {
  playNotificationSound,
  sendSystemNotification,
  flashTabTitle,
  getSystemNotificationPermission,
  updateAppBadge,
  showSamsungToast,
  subscribeOrderWebPush,
  syncActivePushSubscriptionForOrder,
  isIphoneSafariNonStandalone
} from './notificationService.js';
import { setupAppDownloadButton } from './pwaInstallService.js';
import { createBackNavigationManager } from './navigationBackService.js';
import { createHeroQuoteCarousel, HERO_MEME_QUOTES } from './heroQuoteService.js';
import { escapeHtml, sanitizeUrl } from './securityUtils.js';
import './pwa.css';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

// Fix Leaflet default icon paths in bundler
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png',
  iconUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
  shadowUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png',
});

// Module-level Samsung One UI Toast Notification Dispatcher
export function showToast(message, type = 'info', options = {}) {
  return showSamsungToast(message, type, {
    appName: 'Savera Paradise',
    duration: 3800,
    ...options
  });
}

if (typeof window !== 'undefined') {
  window.showToast = showToast;
  window.showSamsungToast = showSamsungToast;
}

const SCROLL_LOCK_OVERLAY_SPECS = [
  { ids: ['cat-viewall-modal'], bodyClass: null, rootClass: null },
  { ids: ['food-detail-backdrop'], bodyClass: 'food-modal-open', rootClass: null },
  { ids: ['cart-drawer', 'cart-drawer-backdrop'], bodyClass: 'cart-drawer-open', rootClass: 'cart-drawer-open' },
  { ids: ['corners-modal-backdrop'], bodyClass: 'corners-modal-open', rootClass: null },
  { ids: ['corner-page-view'], bodyClass: 'corner-page-open', rootClass: null },
  { ids: ['offers-modal-backdrop'], bodyClass: null, rootClass: null },
  { ids: ['order-modal-backdrop'], bodyClass: 'order-modal-open', rootClass: null },
  { ids: ['modal-my-orders-backdrop'], bodyClass: 'my-orders-modal-open', rootClass: 'my-orders-modal-open' },
  { ids: ['modal-checkout-backdrop'], bodyClass: 'checkout-modal-open', rootClass: null },
  { ids: ['modal-address-backdrop'], bodyClass: null, rootClass: null },
  { ids: ['auth-modal-backdrop'], bodyClass: 'auth-modal-open', rootClass: 'auth-modal-open' },
  { ids: ['avatar-modal-backdrop'], bodyClass: 'avatar-modal-open', rootClass: 'avatar-modal-open' },
  { ids: ['gender-prompt-backdrop'], bodyClass: 'gender-prompt-open', rootClass: 'gender-prompt-open' },
  { ids: ['delete-account-modal-backdrop'], bodyClass: 'delete-account-modal-open', rootClass: 'delete-account-modal-open' },
  { ids: ['pwa-install-modal-backdrop'], bodyClass: null, rootClass: null }
];

const STALE_SCROLL_LOCK_CLASSES = [
  'auth-modal-open',
  'my-orders-modal-open',
  'cart-drawer-open',
  'avatar-modal-open',
  'delete-account-modal-open',
  'gender-prompt-open',
  'food-modal-open',
  'corners-modal-open',
  'corner-page-open',
  'checkout-modal-open',
  'order-modal-open'
];

function isOverlayElementOpen(el) {
  if (!el) return false;
  if (el.hidden === true) return false;
  if (el.style && el.style.display === 'none') return false;
  if (el.classList && el.classList.contains('open')) {
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        const cs = window.getComputedStyle(el);
        if (cs && cs.display === 'none') return false;
      } catch {}
    }
    return true;
  }
  return false;
}

export function syncPageScrollLock(doc = (typeof document !== 'undefined' ? document : null)) {
  if (!doc) return false;
  const body = doc.body;
  const root = doc.documentElement;
  let anyOverlayOpen = false;

  for (const spec of SCROLL_LOCK_OVERLAY_SPECS) {
    const isOpen = spec.ids.some((id) => isOverlayElementOpen(doc.getElementById(id)));
    if (isOpen) anyOverlayOpen = true;
    if (spec.bodyClass && body && body.classList) {
      body.classList.toggle(spec.bodyClass, isOpen);
    }
    if (spec.rootClass && root && root.classList) {
      root.classList.toggle(spec.rootClass, isOpen);
    }
  }

  if (!anyOverlayOpen && typeof doc.querySelectorAll === 'function') {
    try {
      const genericOpen = doc.querySelectorAll('.modal-backdrop.open, [role="dialog"].open');
      for (const el of genericOpen) {
        if (isOverlayElementOpen(el)) {
          anyOverlayOpen = true;
          break;
        }
      }
    } catch {}
  }

  if (anyOverlayOpen) {
    if (body && body.style) body.style.overflow = 'hidden';
    if (root && root.style) root.style.overflow = 'hidden';
  } else {
    if (body && body.style) body.style.overflow = '';
    if (root && root.style) root.style.overflow = '';
    for (const cls of STALE_SCROLL_LOCK_CLASSES) {
      if (body && body.classList) body.classList.remove(cls);
      if (root && root.classList) root.classList.remove(cls);
    }
    for (const target of [body, root]) {
      if (target && target.classList) {
        for (const cls of Array.from(target.classList)) {
          if (cls === 'cart-drawer-open' || cls.endsWith('-modal-open')) {
            target.classList.remove(cls);
          }
        }
      }
    }
  }
  return anyOverlayOpen;
}

if (typeof window !== 'undefined') {
  window.syncPageScrollLock = syncPageScrollLock;
}

// Adaptive Performance Confetti Dispatcher
export function triggerSafeConfetti(opts = {}) {
  if (typeof window !== 'undefined' && window.__perfTier === 'lite') {
    return; // Skip canvas calculation in Lite mode
  }
  try {
    const finalOpts = (typeof window !== 'undefined' && window.__perfTier === 'balanced' && opts.particleCount)
      ? { ...opts, particleCount: Math.min(35, opts.particleCount) }
      : opts;
    confetti(finalOpts);
  } catch (e) {}
}

function initStorefrontApp() {
  // Pre-cache nearby restaurant neighborhood map tiles in background idle time
  if (typeof window !== 'undefined') {
    setTimeout(() => {
      try { precacheNearbyMapTiles(); } catch {}
    }, 2500);
  }
  // Navigation Back Stack Controller (Single-step back navigation for storefront)
  const backNav = createBackNavigationManager('storefront');


  // ==========================================
  // IMAGE SKELETON LOADER & ALT-TEXT SYSTEM
  // ==========================================
  function setupImageSkeleton(img) {
    if (!img) return;
    const container = img.closest('.recipe-card-inner') ||
                      img.closest('.recent-order-card-inner') ||
                      img.closest('.dish-thumb-box') ||
                      img.closest('.food-modal-hero') ||
                      img.closest('.cart-item-img-wrap') ||
                      img.closest('.promo-visual') ||
                      img.closest('.offers-modal-body') ||
                      img.parentElement;

    if (img._skeletonHandlers) {
      img.removeEventListener('load', img._skeletonHandlers.onReady);
      img.removeEventListener('error', img._skeletonHandlers.onError);
    }

    const onReady = () => {
      img.classList.remove('img-has-error');
      img.classList.add('img-is-ready');
      if (container) {
        container.classList.add('is-img-loaded');
        container.classList.remove('is-img-loading');
        container.classList.remove('is-img-error-skeleton');
      }
    };

    const onError = () => {
      if (!img.getAttribute('data-fallback-tried')) {
        img.setAttribute('data-fallback-tried', 'true');
        img.src = '/biryani-plate-1.png';
        if (img.complete && img.naturalWidth > 0) {
          onReady();
        } else {
          img.addEventListener('load', onReady, { once: true });
          img.addEventListener('error', onError, { once: true });
        }
        return;
      }
      img.classList.remove('img-is-ready');
      img.classList.add('img-has-error');
      
      // Stop shimmering gradient and show clean, friendly thumbnail placeholder
      if (container) {
        container.classList.remove('is-img-loaded');
        container.classList.remove('is-img-loading');
        container.classList.add('is-img-error-skeleton');
      }
    };

    img._skeletonHandlers = { onReady, onError };

    if (img.complete) {
      if (img.naturalWidth > 0) {
        onReady();
      } else {
        onError();
      }
    } else {
      img.classList.remove('img-is-ready');
      if (container) {
        container.classList.remove('is-img-loaded');
        container.classList.add('is-img-loading');
      }
      img.addEventListener('load', onReady, { once: true });
      img.addEventListener('error', onError, { once: true });
    }
  }

  function initImageSkeletonSystem() {
    const selector = '.food-img, .recipe-img, .recent-order-img, .food-modal-img, .promo-food-img, .offers-modal-food-img, .dish-card-img, .cart-item-img';
    document.querySelectorAll(selector).forEach(setupImageSkeleton);

    if (window.MutationObserver && document.body) {
      const pendingImages = new Set();
      const pendingRoots = new Set();
      let flushRafId = 0;

      const flushPendingSkeletons = () => {
        flushRafId = 0;
        if (pendingImages.size > 0) {
          pendingImages.forEach((img) => {
            if (img && img.isConnected !== false) {
              setupImageSkeleton(img);
            }
          });
          pendingImages.clear();
        }
        if (pendingRoots.size > 0) {
          pendingRoots.forEach((root) => {
            if (!root || root.isConnected === false || !root.querySelectorAll) return;
            // Skip subtrees without any <img> elements (e.g. countdown timers, badges, text nodes)
            if (typeof root.getElementsByTagName === 'function' && root.getElementsByTagName('img').length === 0) {
              return;
            }
            root.querySelectorAll(selector).forEach(setupImageSkeleton);
          });
          pendingRoots.clear();
        }
      };

      const scheduleSkeletonFlush = () => {
        if (flushRafId) return;
        const raf = typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame.bind(window)
          : (cb) => setTimeout(cb, 16);
        flushRafId = raf(flushPendingSkeletons);
      };

      const observer = new MutationObserver((mutations) => {
        let queuedAny = false;
        for (const mut of mutations) {
          if (mut.type !== 'childList' || !mut.addedNodes || !mut.addedNodes.length) continue;
          for (let i = 0; i < mut.addedNodes.length; i++) {
            const node = mut.addedNodes[i];
            if (!node || node.nodeType !== 1) continue; // Ignore text/timer/comment nodes
            if (node.tagName === 'IMG') {
              if (node.matches && node.matches(selector)) {
                pendingImages.add(node);
                queuedAny = true;
              }
            } else if (node.firstElementChild !== null) {
              if (typeof node.getElementsByTagName !== 'function' || node.getElementsByTagName('img').length > 0) {
                pendingRoots.add(node);
                queuedAny = true;
              }
            }
          }
        }
        if (queuedAny) {
          scheduleSkeletonFlush();
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  // Developer & Tester Helper to simulate/demo skeleton loading anytime
  window.showSkeletonDemo = function(durationMs = 4000) {
    const containers = document.querySelectorAll('.dish-thumb-box, .food-modal-hero');
    const imgs = document.querySelectorAll('.food-img, .recipe-img, .food-modal-img');
    
    containers.forEach(c => {
      c.classList.remove('is-img-loaded');
      c.classList.add('is-img-loading');
    });
    imgs.forEach(i => i.classList.remove('img-is-ready'));

    console.info(`[Skeleton Demo] Simulating active image loading for ${durationMs}ms...`);

    setTimeout(() => {
      containers.forEach(c => {
        c.classList.add('is-img-loaded');
        c.classList.remove('is-img-loading');
      });
      imgs.forEach(i => i.classList.add('img-is-ready'));
      console.info('[Skeleton Demo] Images finished loading & transitioned gracefully.');
    }, durationMs);
  };
  window.setupImageSkeleton = setupImageSkeleton;

  // Run skeleton initialization immediately
  initImageSkeletonSystem();

  // If ?skeleton or ?demo_skeleton in query string, trigger demo for visual inspection
  try {
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.has('skeleton') || urlParams.has('demo_skeleton')) {
      setTimeout(() => {
        window.showSkeletonDemo(5000);
      }, 500);
    }
    if (urlParams.has('test_track')) {
      const trackState = urlParams.get('test_track') || 'ready_for_pickup';
      const statusMap = {
        'ready': 'ready_for_pickup',
        'ready_for_pickup': 'ready_for_pickup',
        'cooking': 'cooking',
        'preparing': 'cooking',
        'accepted': 'accepted',
        'dispatched': 'on_the_way',
        'on_the_way': 'on_the_way',
        'delivered': 'delivered'
      };
      const finalStatus = statusMap[trackState] || trackState;
      const stepIndexMap = {
        'accepted': 0,
        'cooking': 1,
        'ready_for_pickup': 2,
        'on_the_way': 3,
        'delivered': 4
      };
      setTimeout(() => {
        const testOrder = {
          id: '#QB-5678',
          status: finalStatus,
          statusLabel: finalStatus === 'ready_for_pickup' ? 'Ready to Dispatch' : (finalStatus === 'cooking' ? 'Preparing' : (finalStatus === 'on_the_way' ? 'Dispatched' : 'Accepted')),
          stepIndex: stepIndexMap[finalStatus] ?? 2,
          itemsSummary: '2x Chicken Biryani (Full)',
          total: '₹420',
          eta: finalStatus === 'on_the_way' ? '8 - 12 Minutes' : '18 - 24 Minutes',
          assignedRiderName: 'Rahul Kumar',
          assignedRiderPhone: '+91 98451 23456',
          assignedRiderVehicle: '🏍️ Express Bike',
          deliveryAddress: 'Railway Colony, Near Old Station, Ramanagara',
          addressDetails: { lat: 12.7275, lng: 77.2740, address: 'Railway Colony, Near Old Station, Ramanagara' },
          lat: 12.7275,
          lng: 77.2740,
          createdAt: Date.now()
        };
        const testOrder2 = {
          id: '#QB-5119',
          status: 'ready_for_pickup',
          statusLabel: 'Ready to Dispatch',
          stepIndex: 2,
          itemsSummary: '1x Crispy Chicken Wings (6 pcs)',
          total: '₹220',
          eta: '20 - 25 Minutes',
          createdAt: Date.now() - 300000
        };
        const curOrders = dataService.getOrders();
        [testOrder, testOrder2].forEach(ord => {
          const idx = curOrders.findIndex(o => o.id === ord.id);
          if (idx >= 0) curOrders[idx] = ord;
          else curOrders.unshift(ord);
        });
        try {
          const myIds = JSON.parse(localStorage.getItem('quickbite_my_order_ids') || '[]');
          ['#QB-5678', '#QB-5119'].forEach(id => {
            if (!myIds.includes(id)) myIds.unshift(id);
          });
          localStorage.setItem('quickbite_my_order_ids', JSON.stringify(myIds));
        } catch {}
        dataService.saveOrders(curOrders);
        openOrderModal(testOrder.id, false);
        if (urlParams.has('scroll')) {
          setTimeout(() => {
            const scrollEl = document.getElementById('order-modal-scroll-body');
            if (scrollEl) scrollEl.scrollTop = 250;
          }, 400);
        }
      }, 500);
    } else if (urlParams.has('trackOrder') && !urlParams.has('payment_return')) {
      const requestedTrackOrderId = String(urlParams.get('trackOrder') || '').trim().replace(/^#+/, '');
      try {
        urlParams.delete('trackOrder');
        const nextQs = urlParams.toString();
        const cleanUrl = `${window.location.pathname}${nextQs ? '?' + nextQs : ''}${window.location.hash || ''}`;
        window.history.replaceState({}, '', cleanUrl);
      } catch {}
      if (requestedTrackOrderId) {
        setTimeout(() => {
          openRequestedOrderTrackerWithSync(requestedTrackOrderId);
        }, 250);
      }
    }
  } catch (e) {}

  let isTrackingDeepLinkSyncing = false;
  function openRequestedOrderTrackerWithSync(requestedId) {
    const cleanTargetId = String(requestedId || '').trim().replace(/^#+/, '');
    const canSync = typeof dataService.syncCustomerActiveOrders === 'function';
    isTrackingDeepLinkSyncing = canSync;
    if (typeof window.openOrderModal === 'function') {
      window.openOrderModal(cleanTargetId || null, false, false, { isLoading: canSync });
    }
    if (canSync) {
      dataService.syncCustomerActiveOrders(true).catch(() => {}).finally(() => {
        isTrackingDeepLinkSyncing = false;
        const backdrop = document.getElementById('order-modal-backdrop');
        if (backdrop?.classList.contains('open') && typeof window.openOrderModal === 'function') {
          window.openOrderModal(cleanTargetId || null, false, true, { isLoading: false });
        }
      });
    }
  }

  try {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data?.type === 'OPEN_ORDER_TRACKER' && typeof window.openOrderModal === 'function') {
          const clickedOrderId = String(event.data.orderId || '').trim().replace(/^#+/, '');
          openRequestedOrderTrackerWithSync(clickedOrderId);
        }
      });
    }
  } catch {}

  // ==========================================
  // STATE MANAGEMENT
  // ==========================================
  let cart = [];
  let appliedPromo = null; // 'SAVERA20' gives 20% off
  try {
    const savedPromo = localStorage.getItem('quickbite_applied_promo');
    if (savedPromo && typeof savedPromo === 'string') {
      appliedPromo = savedPromo.trim().toUpperCase();
    }
  } catch (_) {}

  function setAppliedPromo(code) {
    appliedPromo = code ? String(code).trim().toUpperCase() : null;
    try {
      if (appliedPromo) {
        localStorage.setItem('quickbite_applied_promo', appliedPromo);
      } else {
        localStorage.removeItem('quickbite_applied_promo');
      }
    } catch (_) {}
  }
  let lastAutoPrefilledPromoCode = null;
  const FREE_SHIPPING_THRESHOLD = 25.00;
  let currentUser = null;
  let selectedAddressId = null; // Declared before getCurrentUserPhone() to avoid TDZ ReferenceError during initStorefrontApp()

  function getCurrentAddresses() {
    return dataService.getUserAddresses(currentUser?.id, currentUser?.email);
  }

  function getCurrentUserPhone() {
    const addrs = getCurrentAddresses();
    const sel = selectedAddressId
      ? addrs.find(a => a.id === selectedAddressId)
      : null;
    const def = addrs.find(a => a.isDefault) || addrs[0];
    const raw = currentUser?.user_metadata?.phone || currentUser?.phone || sel?.phone || def?.phone || '';
    return String(raw).trim();
  }

  function resolveCustomerPhoneForOrder(orderId = '') {
    const cleanId = String(orderId || '').trim().replace(/^#+/, '');
    if (cleanId && typeof dataService?.getOrders === 'function') {
      const ord = (dataService.getOrders() || []).find(
        (o) => o && String(o.id || '').replace(/^#/, '') === cleanId
      );
      if (ord) {
        const directPhone = String(
          ord.customerPhone ||
          ord.customer_phone ||
          ord.addressDetails?.phone ||
          ord.address_details?.phone ||
          ''
        ).trim();
        if (directPhone) return directPhone;
        const addrMatch = String(ord.deliveryAddress || ord.delivery_address || '').match(/\[Phone:\s*([+\d\s-]+)\]/i);
        if (addrMatch && addrMatch[1]) return addrMatch[1].trim();
      }
    }
    return getCurrentUserPhone() || String(document.getElementById('cust-phone')?.value || '').trim();
  }

  function resolveTrackingTokenForOrder(orderId = '') {
    const cleanId = String(orderId || '').trim().replace(/^#+/, '');
    if (!cleanId) return '';
    try {
      if (typeof dataService?.getOrders === 'function') {
        const ord = (dataService.getOrders() || []).find(
          (o) => o && String(o.id || '').replace(/^#/, '') === cleanId
        );
        const directToken = String(ord?.trackingToken || ord?.tracking_token || '').trim();
        if (directToken) return directToken;
      }
      if (typeof localStorage !== 'undefined') {
        const tokens = JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}');
        return String(tokens[cleanId] || tokens[`#${cleanId}`] || tokens[orderId] || '').trim();
      }
    } catch {}
    return '';
  }

  async function getCustomerAccessTokenSafe() {
    try {
      if (supabase?.auth && typeof supabase.auth.getSession === 'function') {
        const { data } = await supabase.auth.getSession();
        return String(data?.session?.access_token || '').trim();
      }
    } catch {}
    return '';
  }

  function syncActiveUserContextToStorage() {
    try {
      if (currentUser) {
        localStorage.setItem('quickbite_active_user_context', JSON.stringify({
          id: currentUser.id || null,
          email: currentUser.email || '',
          phone: getCurrentUserPhone()
        }));
      } else {
        localStorage.removeItem('quickbite_active_user_context');
      }
    } catch {}
  }

  // Pre-cache live tracker video in the background for zero-wait instant opening
  if (typeof window !== 'undefined') {
    setTimeout(() => {
      preloadTrackerVideo();
    }, 1000);
  }

  function findLiveDishAndPortionAlias(item, dishesList = null) {
    if (!item || typeof dataService === 'undefined') return { dish: null, aliasPortion: '' };
    const dishes = Array.isArray(dishesList)
      ? dishesList
      : (typeof dataService.getDishes === 'function' ? dataService.getDishes() : []);
    const itemId = String(item.id || '');
    const itemNameLower = String(item.name || '').trim().toLowerCase();
    const direct = (typeof dataService.getDishById === 'function' ? dataService.getDishById(itemId) : null) ||
      dishes.find(d => d && (d.id === itemId || (itemNameLower && String(d.name || '').trim().toLowerCase() === itemNameLower)));
    if (direct) {
      return { dish: direct, aliasPortion: '' };
    }
    for (const candidate of dishes) {
      const halfSnap = candidate?.portionVariants?.legacyPairBackup?.halfDish;
      if (halfSnap && ((itemId && halfSnap.id === itemId) || (itemNameLower && String(halfSnap.name || '').trim().toLowerCase() === itemNameLower))) {
        return { dish: candidate, aliasPortion: 'half' };
      }
    }
    return { dish: null, aliasPortion: '' };
  }

  function syncCartItemWithLiveDish(item, dishesList = null, { healImage = false } = {}) {
    if (!item || typeof item !== 'object') return false;
    const { dish: live, aliasPortion } = findLiveDishAndPortionAlias(item, dishesList);
    if (!live) return false;
    let changed = false;
    if (live.id && item.id !== live.id) {
      item.id = live.id;
      changed = true;
    }
    if (healImage && live.image && (!item.image || item.image.includes('undefined') || item.image.includes('null') || item.image === '/images/crispy-chicken.jpg' || live.image !== item.image)) {
      item.image = live.image;
      changed = true;
    }
    const requestedPortion = item.portion || item.portionKey || aliasPortion || '';
    const portionSel = resolveDishPortion(live, requestedPortion, item.name || '', { preferInStock: false });
    const expectedPrice = portionSel?.portion ? Number(portionSel.portion.price) : Number(live.price);
    const expectedName = portionSel?.portion ? portionSel.formattedName : live.name;
    if (portionSel?.portion) {
      if (item.portion !== portionSel.portion.key) {
        item.portion = portionSel.portion.key;
        changed = true;
      }
      if (item.portionLabel !== portionSel.portion.label) {
        item.portionLabel = portionSel.portion.label;
        changed = true;
      }
      if (item.baseName !== live.name) {
        item.baseName = live.name;
        changed = true;
      }
    }
    if (Number.isFinite(expectedPrice) && expectedPrice > 0 && Number(item.price) !== expectedPrice) {
      item.price = expectedPrice;
      changed = true;
    }
    if (expectedName && item.name !== expectedName) {
      item.name = expectedName;
      changed = true;
    }
    return changed;
  }

  // Load cart from localStorage if present
  try {
    const saved = localStorage.getItem('quickbite_cart');
    if (saved) {
      cart = JSON.parse(saved);
      // Auto-heal cart items with fresh images, portions & authoritative pricing from dataService
      if (Array.isArray(cart) && typeof dataService !== 'undefined') {
        const dishes = dataService.getDishes();
        let healed = false;
        cart.forEach(item => {
          if (syncCartItemWithLiveDish(item, dishes, { healImage: true })) {
            healed = true;
          }
        });
        if (healed) {
          try { localStorage.setItem('quickbite_cart', JSON.stringify(cart)); } catch {}
        }
      }
    }
  } catch (e) {
    console.warn('Could not read cart from localStorage', e);
  }

  // ==========================================
  // DOM ELEMENT REFERENCES
  // ==========================================
  const navbar = document.getElementById('navbar');
  const cartTriggerBtn = document.getElementById('cart-trigger-btn');
  const cartBadge = document.getElementById('cart-badge');
  const cartDrawer = document.getElementById('cart-drawer');
  const cartDrawerBackdrop = document.getElementById('cart-drawer-backdrop');
  const cartCloseBtn = document.getElementById('cart-close-btn');
  const cartItemsList = document.getElementById('cart-items-list');
  const cartItemsCount = document.getElementById('cart-items-count');
  const cartEmptyState = document.getElementById('cart-empty-state');
  const summarySubtotal = document.getElementById('summary-subtotal');
  const summaryDiscount = document.getElementById('summary-discount');
  const summaryDelivery = document.getElementById('summary-delivery');
  const summaryDeliveryDetail = document.getElementById('summary-delivery-detail');
  const summaryTotal = document.getElementById('summary-total');
  const checkoutBillDelivery = document.getElementById('checkout-bill-delivery');
  const discountLine = document.getElementById('discount-line');
  const meterFill = document.getElementById('meter-fill');
  const meterText = document.getElementById('meter-text');
  const cartPromoInput = document.getElementById('cart-promo-input');
  const btnApplyPromo = document.getElementById('btn-apply-promo');
  const promoStatusMsg = document.getElementById('promo-status-msg');
  const btnCheckout = document.getElementById('btn-checkout');
  const btnStartOrder = document.getElementById('btn-start-order');

  // Hero & Interactive elements
  const btnHeroOrder = document.getElementById('btn-hero-order');
  const heroSection = document.getElementById('hero-section');

  // Carousel
  const catTrack = document.getElementById('category-track');
  const catPrevBtn = document.getElementById('cat-prev-btn');
  const catNextBtn = document.getElementById('cat-next-btn');
  const categoryCards = document.querySelectorAll('.category-card');

  // Menu filters
  const filterTabs = document.querySelectorAll('.filter-tab');
  const foodCards = document.querySelectorAll('.food-card');

  // Mobile nav
  const mobileToggleBtn = document.getElementById('mobile-toggle-btn');
  const mobileNavDrawer = document.getElementById('mobile-nav-drawer');

  // Modals & Banners
  const orderModalBackdrop = document.getElementById('order-modal-backdrop');
  const modalCloseBtn = document.getElementById('modal-close-btn');
  const btnModalDone = document.getElementById('btn-modal-done');
  const promoCodeBtn = document.getElementById('promo-code-btn');
  const btnClaimOffer = document.getElementById('btn-claim-offer');
  const toastContainer = document.getElementById('toast-container');
  const flyContainer = document.getElementById('fly-container');

  // Special Offers Popup Modal
  const offersModalBackdrop = document.getElementById('offers-modal-backdrop');
  const offersModalClose = document.getElementById('offers-modal-close');
  const offersModalClaimBtn = document.getElementById('offers-modal-claim-btn');
  const offersModalCodeBtn = document.getElementById('offers-modal-code-btn');
  const mobileNavOffers = document.getElementById('mobile-nav-offers');

  // Storefront Corners Explorer Modal (Origin-Anchored Dark Sheet)
  const cornersModalBackdrop = document.getElementById('corners-modal-backdrop');
  const cornersModalCard = document.getElementById('corners-modal-card');
  const cornersModalClose = document.getElementById('corners-modal-close');
  const cornersModalScrollBody = document.getElementById('corners-modal-scroll-body');
  const cornersModalDirectory = document.getElementById('corners-modal-directory');
  const cornersModalList = document.getElementById('corners-modal-list');
  const cornersModalEmpty = document.getElementById('corners-modal-empty');
  const cornersModalDetail = document.getElementById('corners-modal-detail');
  const cornersModalCartBar = document.getElementById('corners-modal-cart-bar');
  const btnCornersViewCart = document.getElementById('btn-corners-view-cart');
  const btnCornersBrowseMain = document.getElementById('btn-corners-browse-main');
  let activeCornerModalId = null;
  let activeCornerModalCategory = 'all';
  let cornersModalAnimTimer = null;
  let cornersModalAnimGen = 0;

  // Dedicated Full-Screen Corner Storefront Page
  const cornerPageView = document.getElementById('corner-page-view');
  const cornerPageTopbarAvatar = document.getElementById('corner-page-topbar-avatar');
  const cornerPageTopbarName = document.getElementById('corner-page-topbar-name');
  const cornerPageTopbarSub = document.getElementById('corner-page-topbar-sub');
  const btnCornerPageBack = document.getElementById('btn-corner-page-back');
  const btnCornerPageSwitch = document.getElementById('btn-corner-page-switch');
  const btnCornerPageCart = document.getElementById('btn-corner-page-cart');
  const cornerPageTopbarCartCount = document.getElementById('corner-page-topbar-cart-count');
  const cornerPageScroll = document.getElementById('corner-page-scroll');
  const cornerPageHero = document.getElementById('corner-page-hero');
  const cornerPageSearchInput = document.getElementById('corner-page-search-input');
  const btnCornerPageClearSearch = document.getElementById('btn-corner-page-clear-search');
  const cornerPageCats = document.getElementById('corner-page-cats');
  const cornerPageGrid = document.getElementById('corner-page-grid');
  const cornerPageEmpty = document.getElementById('corner-page-empty');
  const cornerPageEmptyTitle = document.getElementById('corner-page-empty-title');
  const cornerPageEmptySub = document.getElementById('corner-page-empty-sub');
  const cornerPageCartBar = document.getElementById('corner-page-cart-bar');
  const cornerPageCartCount = document.getElementById('corner-page-cart-count');
  const cornerPageCartTotal = document.getElementById('corner-page-cart-total');
  const btnCornerPageViewCart = document.getElementById('btn-corner-page-view-cart');
  let activeCornerPageId = null;
  let activeCornerPageCategory = 'all';
  let activeCornerPageSearch = '';
  let cornerPageOpenedFromDirectory = false;

  // ==========================================
  // HIGH-PERFORMANCE THROTTLED SCROLL & NAVBAR
  // ==========================================
  let scrollRafPending = false;
  let isNavbarScrolled = false;

  function syncNavbarHeightVar() {
    if (navbar) {
      const h = navbar.offsetHeight;
      if (h > 0) {
        document.documentElement.style.setProperty('--navbar-height', `${h}px`);
      }
    }
  }
  syncNavbarHeightVar();
  window.addEventListener('resize', syncNavbarHeightVar, { passive: true });

  function onScrollFrame() {
    scrollRafPending = false;
    const currentY = window.scrollY;

    // 1. Throttled navbar shadow toggle
    const shouldBeScrolled = currentY > 40;
    if (shouldBeScrolled !== isNavbarScrolled) {
      isNavbarScrolled = shouldBeScrolled;
      if (navbar) {
        navbar.classList.toggle('scrolled', isNavbarScrolled);
      }
    }

    // 2. Throttled Capsule Nav ScrollSpy
    if (typeof syncCapsuleNavWithScroll === 'function') {
      syncCapsuleNavWithScroll();
    }
  }

  window.addEventListener('scroll', () => {
    if (!scrollRafPending) {
      scrollRafPending = true;
      requestAnimationFrame(onScrollFrame);
    }
  }, { passive: true });

  // ==========================================
  // MOBILE NAVIGATION DRAWER
  // ==========================================
  function closeMobileMenuInternal() {
    if (mobileToggleBtn && mobileNavDrawer) {
      mobileToggleBtn.classList.remove('open');
      mobileNavDrawer.classList.remove('open');
    }
  }

  function closeMobileMenu() {
    if (backNav.isTopStep('mobile-nav')) {
      backNav.stepBack();
    } else {
      closeMobileMenuInternal();
      backNav.removeStepDirect('mobile-nav');
    }
  }

  if (mobileToggleBtn && mobileNavDrawer) {
    mobileToggleBtn.addEventListener('click', () => {
      const isOpening = !mobileNavDrawer.classList.contains('open');
      mobileToggleBtn.classList.toggle('open');
      mobileNavDrawer.classList.toggle('open');
      if (isOpening) {
        backNav.pushStep('mobile-nav', () => closeMobileMenuInternal());
      } else {
        backNav.removeStep('mobile-nav');
      }
    });

    // Close mobile nav when clicking a link
    document.querySelectorAll('.mobile-nav-item').forEach(link => {
      link.addEventListener('click', () => {
        closeMobileMenu();
      });
    });
  }

  // (3D hero blob parallax removed along with floating dish collage)

  // Pause offscreen hero animations when scrolled down
  if (heroSection && typeof IntersectionObserver !== 'undefined') {
    const heroObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          heroSection.classList.remove('hero-paused');
        } else {
          heroSection.classList.add('hero-paused');
        }
      });
    }, { rootMargin: '100px 0px 100px 0px' });
    heroObserver.observe(heroSection);
  }

  // ==========================================
  // SINGLE RESTAURANT DIRECT ORDER ACTION
  // ==========================================
  if (btnHeroOrder) {
    btnHeroOrder.addEventListener('click', (e) => {
      e.preventDefault();
      const menuSection = document.getElementById('menu-section');
      if (menuSection) {
        menuSection.scrollIntoView({ behavior: 'smooth' });
        const settings = dataService.getSettings();
        const isMaintenanceNow = typeof dataService.isUnderMaintenance === 'function' && dataService.isUnderMaintenance();
        const isClosedNow = isMaintenanceNow || settings.storeOpen === false || (typeof dataService.isStoreOpen === 'function' && !dataService.isStoreOpen());
        const isPausedNow = !isClosedNow && settings.isRushPaused && settings.pauseUntil && Date.now() < settings.pauseUntil;
        if (isClosedNow) {
          const closedInfo = getStoreClosedDisplayInfo(settings);
          if (closedInfo.closedMode === 'maintenance') {
            showToast(`🛠️ We are under maintenance — please do not order till ${closedInfo.openTimeStr}. Save items to your basket for later!`, 'warning');
          } else {
            const reopenHint = closedInfo.closedMode === 'opening_soon'
              ? `when we open at ${closedInfo.openTimeStr}`
              : (closedInfo.closedMode === 'closed_night' ? `when we reopen tomorrow at ${closedInfo.openTimeStr}` : 'for when orders resume');
            showToast(`🍽️ Browsing Menu — save your favorites to basket ${reopenHint}!`, 'info');
          }
        } else if (isPausedNow) {
          showToast('⚡ High kitchen rush — browse the menu and save your basket while we catch up!', 'info');
        } else {
          showToast('🔥 Welcome! Explore our freshly prepared restaurant menu below.', 'success');
        }
      }
    });
  }

  // Hero Meme Quote & Moving Dots Carousel
  const heroQuoteText = document.getElementById('hero-quote-text');
  const heroQuoteDots = document.getElementById('hero-quote-dots');
  if (heroQuoteText && heroQuoteDots) {
    createHeroQuoteCarousel({
      quoteEl: heroQuoteText,
      dotsContainer: heroQuoteDots,
      quotes: HERO_MEME_QUOTES,
      onUserSelect: () => {
        if ('vibrate' in navigator) {
          try { navigator.vibrate(8); } catch {}
        }
      }
    });
  }

  // ==========================================
  // CATEGORY CAROUSEL & MENU FILTERING
  // ==========================================
  if (catTrack && catPrevBtn && catNextBtn) {
    catPrevBtn.addEventListener('click', () => {
      catTrack.scrollBy({ left: -260, behavior: 'smooth' });
    });

    catNextBtn.addEventListener('click', () => {
      catTrack.scrollBy({ left: 260, behavior: 'smooth' });
    });

    categoryCards.forEach(card => {
      card.addEventListener('click', () => {
        categoryCards.forEach(c => c.classList.remove('active'));
        card.classList.add('active');
        const cat = card.getAttribute('data-category');
        if (recipeSearchInput && recipeSearchInput.value) {
          recipeSearchInput.value = '';
          if (clearSearchBtn) clearSearchBtn.style.display = 'none';
        }
        filterDishes(cat);
      });
    });
  }

  // Category Filter Pills & Recipe Search Logic
  const pillsWrap = document.getElementById('category-pills-wrap');
  const recipeSearchInput = document.getElementById('recipe-search-input');
  const clearSearchBtn = document.getElementById('clear-search-btn');
  const btnCircleFilter = document.getElementById('btn-circle-filter');

  let isAllExpanded = false;
  const ALL_PREVIEW_LIMIT = 8;
  const menuViewMoreShade = document.getElementById('menu-view-more-shade');
  const btnViewMoreMenu = document.getElementById('btn-view-more-menu');
  const viewMoreCountEl = document.getElementById('view-more-count');
  const menuShowLessWrap = document.getElementById('menu-show-less-wrap');
  const btnShowLessMenu = document.getElementById('btn-show-less-menu');

  function updateViewMoreUI(currentFilter, totalVisibleCount) {
    if (!menuViewMoreShade) return;
    if (currentFilter === 'all') {
      if (!isAllExpanded && totalVisibleCount > ALL_PREVIEW_LIMIT) {
        menuViewMoreShade.style.display = 'flex';
        if (menuShowLessWrap) menuShowLessWrap.style.display = 'none';
        const remainingCount = totalVisibleCount - ALL_PREVIEW_LIMIT;
        if (viewMoreCountEl) {
          viewMoreCountEl.textContent = `+${remainingCount} More`;
        }
      } else {
        menuViewMoreShade.style.display = 'none';
        if (menuShowLessWrap) {
          menuShowLessWrap.style.display = isAllExpanded ? 'flex' : 'none';
        }
      }
    } else {
      menuViewMoreShade.style.display = 'none';
      if (menuShowLessWrap) menuShowLessWrap.style.display = 'none';
    }
  }

  const FAVORITE_DISHES_KEY = 'quickbite_favorite_dishes';

  class FavoriteDishesSet extends Set {
    constructor(entries, nameToIdMap, idToNameMap) {
      super(entries);
      this._nameToIdMap = nameToIdMap || new Map();
      this._idToNameMap = idToNameMap || new Map();
    }
    has(key) {
      if (super.has(key)) return true;
      const normalized = String(key || '').trim().toLowerCase();
      if (!normalized) return false;
      if (super.has(normalized)) return true;
      const mappedId = this._nameToIdMap.get(normalized);
      if (mappedId && super.has(mappedId)) return true;
      const mappedName = this._idToNameMap.get(normalized);
      if (mappedName && super.has(mappedName)) return true;
      return false;
    }
  }

  function getFavoriteDishIds() {
    try {
      const parsed = JSON.parse(localStorage.getItem(FAVORITE_DISHES_KEY) || '[]');
      const rawList = Array.isArray(parsed) ? parsed.map(s => String(s).trim().toLowerCase()).filter(Boolean) : [];

      const allDishes = (typeof dataService !== 'undefined' && typeof dataService.getDishes === 'function')
        ? dataService.getDishes()
        : [];

      const nameToIdMap = new Map();
      const idToNameMap = new Map();
      allDishes.forEach(d => {
        const dId = String(d.id || '').trim().toLowerCase();
        const dName = String(d.name || '').trim().toLowerCase();
        if (dId && dName) {
          nameToIdMap.set(dName, dId);
          idToNameMap.set(dId, dName);
        }
      });

      if (typeof document !== 'undefined') {
        document.querySelectorAll('.recipe-card').forEach(card => {
          const cId = String(card.getAttribute('data-id') || card.id?.replace(/^card-/, '') || '').trim().toLowerCase();
          const cName = String(card.querySelector('.recipe-title')?.textContent || '').trim().toLowerCase();
          if (cId && cName) {
            nameToIdMap.set(cName, cId);
            if (!idToNameMap.has(cId)) {
              idToNameMap.set(cId, cName);
            }
          }
        });
      }

      const cleanEntries = new Set();
      rawList.forEach(entry => {
        const canonical = nameToIdMap.get(entry) || entry;
        cleanEntries.add(canonical);
      });

      // Auto-migrate legacy pairs in localStorage if duplicates were pruned
      if (cleanEntries.size < rawList.length) {
        try {
          localStorage.setItem(FAVORITE_DISHES_KEY, JSON.stringify(Array.from(cleanEntries)));
        } catch (e) {}
      }

      return new FavoriteDishesSet(cleanEntries, nameToIdMap, idToNameMap);
    } catch (e) {
      return new Set();
    }
  }

  function toggleFavoriteDishId(dishId, dishName) {
    const favs = getFavoriteDishIds();
    const idKey = String(dishId || '').trim().toLowerCase();
    const nameKey = String(dishName || '').trim().toLowerCase();
    const primaryKey = idKey || nameKey;
    if (!primaryKey) return false;

    const isFav = (idKey && favs.has(idKey)) || (nameKey && favs.has(nameKey));
    const isNowFav = !isFav;
    if (isNowFav) {
      favs.add(primaryKey);
      if (idKey && nameKey && nameKey !== idKey) {
        favs.delete(nameKey);
      }
    } else {
      if (idKey) favs.delete(idKey);
      if (nameKey) favs.delete(nameKey);
      if (primaryKey) favs.delete(primaryKey);
    }
    try {
      localStorage.setItem(FAVORITE_DISHES_KEY, JSON.stringify(Array.from(favs)));
    } catch (e) {}

    document.querySelectorAll('.recipe-card').forEach(card => {
      const cId = String(card.getAttribute('data-id') || card.id?.replace(/^card-/, '') || '').trim().toLowerCase();
      const cName = String(card.querySelector('.recipe-title')?.textContent || '').trim().toLowerCase();
      if ((idKey && cId === idKey) || (nameKey && cName === nameKey)) {
        card.classList.toggle('is-favorite', isNowFav);
      }
    });

    if (foodModalFavBtn) {
      foodModalFavBtn.classList.toggle('active', isNowFav);
    }

    if (typeof updateProfileStats === 'function') {
      try { updateProfileStats(); } catch (e) {}
    }

    return isNowFav;
  }

  const STOREFRONT_CORNERS_PARKED = true; // Pre-launch: keep Corners completely hidden on Customer Front Store until launch (~15 days)
  let activeStorefrontCornerFilter = 'home';

  function getCornerNavButtons() {
    return {
      bar: document.getElementById('corners-storefront-bar'),
      banner: document.getElementById('active-corner-banner'),
      capsuleBtn: document.getElementById('nav-btn-corners'),
      drawerBtn: document.getElementById('mobile-nav-corners')
    };
  }

  function formatCornerDistanceLabel(corner) {
    const cLat = Number(corner?.lat);
    const cLng = Number(corner?.lng);
    if (!Number.isFinite(cLat) || !Number.isFinite(cLng) || (cLat === 0 && cLng === 0)) return '';
    const R = 6371000;
    const dLat = (cLat - RESTAURANT_COORDINATES.lat) * Math.PI / 180;
    const dLng = (cLng - RESTAURANT_COORDINATES.lng) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(RESTAURANT_COORDINATES.lat * Math.PI / 180) * Math.cos(cLat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    const meters = Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
    if (meters < 15) return 'Inside Savera Main';
    if (meters < 1000) return `${meters}m from Savera Main`;
    return `${(meters / 1000).toFixed(1)} km from Savera Main`;
  }

  function renderActiveCornerBanner(enabledCorners, mainImgUrl) {
    const { banner } = getCornerNavButtons();
    if (!banner) return;
    const selectedCorner = (
      activeStorefrontCornerFilter &&
      activeStorefrontCornerFilter !== 'home' &&
      activeStorefrontCornerFilter !== 'all' &&
      activeStorefrontCornerFilter !== 'main'
    ) ? enabledCorners.find(c => c.id === activeStorefrontCornerFilter) : null;

    if (!selectedCorner) {
      banner.style.display = 'none';
      banner.innerHTML = '';
      return;
    }

    const isPersonal = selectedCorner.cornerType === 'personal';
    const isOpen = isPersonal || ((selectedCorner.isOpenByCorner ?? selectedCorner.isOpen) !== false);
    const imgUrl = typeof dataService.sanitizeCornerImageUrl === 'function'
      ? dataService.sanitizeCornerImageUrl(selectedCorner.image, mainImgUrl)
      : (selectedCorner.image || mainImgUrl);
    const distText = isPersonal ? 'Inside Savera Kitchen' : (formatCornerDistanceLabel(selectedCorner) || 'Partner Outlet');
    const delivText = selectedCorner.cornerType === 'outside'
      ? (selectedCorner.cornerOnlyDeliveryMode === 'free'
        ? 'Free Corner Delivery'
        : (selectedCorner.cornerOnlyDeliveryMode === 'fixed'
          ? `₹${Math.round(Number(selectedCorner.cornerOnlyDeliveryFee) || 0)} Delivery`
          : 'Standard Delivery'))
      : 'Main Kitchen Menu';
    const cornerPrep = resolveCornerPrepTimeRange(
      selectedCorner,
      typeof dataService.getKitchenPrepTimeRange === 'function' ? dataService.getKitchenPrepTimeRange() : null
    );
    const prepBadge = cornerPrep
      ? `<span class="active-corner-meta-chip">${cornerPrep.minMins === 0 && cornerPrep.maxMins === 0 ? '⚡ Instant' : `⏱️ ${escapeHtml(cornerPrep.shortLabel)} prep`}</span>`
      : '';
    const promoBadge = (selectedCorner.promoAllowed && selectedCorner.promoCode)
      ? `<span class="active-corner-meta-chip is-promo">Promo: ${escapeHtml(selectedCorner.promoCode)}</span>`
      : '';

    banner.style.display = 'flex';
    banner.innerHTML = `
      <div class="active-corner-banner-left">
        <img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(selectedCorner.name || 'Corner')}" class="active-corner-banner-img" loading="lazy" onerror="if(this.src.indexOf('/savera-logo.png')===-1){this.src='/savera-logo.png';}" />
        <div class="active-corner-banner-info">
          <div class="active-corner-title-row">
            <strong class="active-corner-title">${escapeHtml(selectedCorner.name || 'Food Corner')}</strong>
            <span class="active-corner-state-badge ${isOpen ? 'is-open' : 'is-closed'}">${isOpen ? 'Open Now' : 'Closed Now'}</span>
          </div>
          <div class="active-corner-meta-row">
            <span class="active-corner-meta-chip">${escapeHtml(distText)}</span>
            <span class="active-corner-meta-chip">${escapeHtml(delivText)}</span>
            ${prepBadge}
            ${promoBadge}
          </div>
        </div>
      </div>
      <button type="button" class="active-corner-back-btn" id="btn-corner-back-home">
        <i class="fa-solid fa-arrow-left"></i> Savera Main
      </button>
    `;
    const backBtn = document.getElementById('btn-corner-back-home');
    if (backBtn) {
      backBtn.addEventListener('click', () => {
        activeStorefrontCornerFilter = 'home';
        syncCornerNavigationVisibility();
        const resolvedCat = syncStorefrontCategories();
        filterDishes(resolvedCat || 'all');
        if (typeof updateHeroDeliveryDistanceBadge === 'function') {
          try { updateHeroDeliveryDistanceBadge(); } catch {}
        }
      });
    }
  }

  function syncCornerNavigationVisibility() {
    const { bar, banner, capsuleBtn, drawerBtn } = getCornerNavButtons();
    const isAnyEnabled = typeof dataService.isAnyCornerEnabledForStorefront === 'function'
      ? dataService.isAnyCornerEnabledForStorefront()
      : false;
    const enabledCorners = typeof dataService.getKitchenEnabledCorners === 'function'
      ? dataService.getKitchenEnabledCorners()
      : [];

    if (STOREFRONT_CORNERS_PARKED || !isAnyEnabled || enabledCorners.length === 0) {
      if (capsuleBtn) capsuleBtn.style.display = '';
      if (drawerBtn) drawerBtn.style.display = 'none';
      if (bar) {
        bar.style.display = 'none';
        bar.innerHTML = '';
      }
      if (banner) {
        banner.style.display = 'none';
        banner.innerHTML = '';
      }
      if (activeStorefrontCornerFilter !== 'home') {
        activeStorefrontCornerFilter = 'home';
      }
      return false;
    }

    if (capsuleBtn) capsuleBtn.style.display = '';
    if (drawerBtn) drawerBtn.style.display = '';

    if (
      activeStorefrontCornerFilter !== 'home' &&
      activeStorefrontCornerFilter !== 'all' &&
      activeStorefrontCornerFilter !== 'main' &&
      !enabledCorners.some(c => c.id === activeStorefrontCornerFilter)
    ) {
      activeStorefrontCornerFilter = 'home';
    }

    const mainImgUrl = typeof dataService.getMainCornerImage === 'function'
      ? dataService.getMainCornerImage()
      : '/savera-logo.png';
    const allOutletsImgUrl = typeof dataService.getAllCategoryImage === 'function'
      ? dataService.getAllCategoryImage()
      : mainImgUrl;

    if (bar) {
      bar.style.display = 'flex';
      const tiles = [
        `
          <button type="button" class="corner-circle-item ${activeStorefrontCornerFilter === 'home' || activeStorefrontCornerFilter === 'main' ? 'active' : ''}" data-corner-filter="home" title="Savera Main Kitchen & Inside Counters">
            <div class="corner-circle-wrap">
              <img src="${escapeHtml(mainImgUrl)}" alt="Savera Main" class="corner-circle-img" loading="lazy" onerror="if(this.src.indexOf('/savera-logo.png')===-1){this.src='/savera-logo.png';}" />
              <span class="corner-status-pill is-main">Main</span>
              <span class="corner-check-badge"><i class="fa-solid fa-check"></i></span>
            </div>
            <span class="corner-circle-name">Savera Main</span>
          </button>
        `
      ];
      enabledCorners.forEach(corner => {
        const isPersonal = corner.cornerType === 'personal';
        const isOpen = isPersonal || ((corner.isOpenByCorner ?? corner.isOpen) !== false);
        const subText = isPersonal ? 'Inside' : (isOpen ? 'Open' : 'Closed');
        const statusClass = isPersonal ? 'is-inside' : (isOpen ? 'is-open' : 'is-closed');
        const cornerImgUrl = typeof dataService.sanitizeCornerImageUrl === 'function'
          ? dataService.sanitizeCornerImageUrl(corner.image, mainImgUrl)
          : (corner.image || mainImgUrl);
        tiles.push(`
          <button type="button" class="corner-circle-item ${activeStorefrontCornerFilter === corner.id ? 'active' : ''} ${!isOpen ? 'is-closed' : ''}" data-corner-filter="${escapeHtml(corner.id)}" title="${escapeHtml(corner.name || 'Corner')}">
            <div class="corner-circle-wrap">
              <img src="${escapeHtml(cornerImgUrl)}" alt="${escapeHtml(corner.name || 'Corner')}" class="corner-circle-img" loading="lazy" onerror="if(this.src.indexOf('/savera-logo.png')===-1){this.src='/savera-logo.png';}" />
              <span class="corner-status-pill ${statusClass}">${escapeHtml(subText)}</span>
              <span class="corner-check-badge"><i class="fa-solid fa-check"></i></span>
            </div>
            <span class="corner-circle-name">${escapeHtml(corner.name || 'Corner')}</span>
          </button>
        `);
      });
      tiles.push(`
        <button type="button" class="corner-circle-item ${activeStorefrontCornerFilter === 'all' ? 'active' : ''}" data-corner-filter="all" title="View Savera Main & All Corners">
          <div class="corner-circle-wrap">
            <img src="${escapeHtml(allOutletsImgUrl)}" alt="All Outlets" class="corner-circle-img" loading="lazy" onerror="if(this.src.indexOf('/savera-logo.png')===-1){this.src='/savera-logo.png';}" />
            <span class="corner-status-pill is-all">${enabledCorners.length + 1}</span>
            <span class="corner-check-badge"><i class="fa-solid fa-check"></i></span>
          </div>
          <span class="corner-circle-name">All Outlets</span>
        </button>
      `);
      bar.innerHTML = tiles.join('');
      bar.querySelectorAll('.corner-circle-item').forEach(btn => {
        btn.addEventListener('click', () => {
          activeStorefrontCornerFilter = btn.getAttribute('data-corner-filter') || 'home';
          syncCornerNavigationVisibility();
          const resolvedFilter = syncStorefrontCategories();
          filterDishes(resolvedFilter || 'all');
          if (typeof updateHeroDeliveryDistanceBadge === 'function') {
            try { updateHeroDeliveryDistanceBadge(); } catch {}
          }
          try { btn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' }); } catch {}
        });
      });
    }
    renderActiveCornerBanner(enabledCorners, mainImgUrl);
    return true;
  }

  function filterDishes(filter) {
    const cards = document.querySelectorAll('.recipe-card');
    let visibleIndex = 0;
    let totalMatches = 0;
    const normFilter = (filter || 'all').toLowerCase().trim();
    const favDishIds = (normFilter === 'favorites') ? getFavoriteDishIds() : null;
    const isHomeOrAllView = (activeStorefrontCornerFilter === 'home' || activeStorefrontCornerFilter === 'all');

    cards.forEach(card => {
      const cardCat = (card.getAttribute('data-category') || '').toLowerCase().trim();
      const cardTags = (card.getAttribute('data-tags') || '').toLowerCase().trim();
      const cardCornerId = String(card.getAttribute('data-corner-id') || '').trim();
      const badgeText = (card.querySelector('.recipe-card-badge-pill')?.textContent || '').toLowerCase().trim();
      let match = false;

      if (normFilter === 'all') {
        match = true;
      } else if (normFilter === 'popular') {
        match = cardTags.split(/[\s,]+/).includes('popular') || badgeText.includes('popular') || badgeText.includes('bestseller');
      } else if (normFilter === 'favorites') {
        const cId = String(card.getAttribute('data-id') || card.id?.replace(/^card-/, '') || '').trim().toLowerCase();
        const cName = String(card.querySelector('.recipe-title')?.textContent || '').trim().toLowerCase();
        match = cardTags.split(/[\s,]+/).includes('favorites') || card.classList.contains('is-favorite') || (cId && favDishIds.has(cId)) || (cName && favDishIds.has(cName));
      } else {
        const catTokens = cardCat.split(/[\s,]+/);
        match = catTokens.includes(normFilter) || cardCat === normFilter;
      }

      const cardCorner = (cardCornerId && typeof dataService.getCornerById === 'function')
        ? dataService.getCornerById(cardCornerId)
        : null;
      if (match && STOREFRONT_CORNERS_PARKED && cardCornerId) {
        match = false;
      }
      if (match && cardCorner && cardCorner.isEnabledByKitchen === false) {
        match = false;
      }
      if (match && activeStorefrontCornerFilter === 'home') {
        if (cardCornerId) {
          const isPersonalInside = Boolean(cardCorner && cardCorner.cornerType === 'personal' && cardCorner.isEnabledByKitchen !== false);
          if (!isPersonalInside) match = false;
        }
      } else if (match && activeStorefrontCornerFilter === 'main') {
        if (cardCornerId) match = false;
      } else if (match && activeStorefrontCornerFilter !== 'all') {
        if (cardCornerId !== activeStorefrontCornerFilter) match = false;
      }

      if (match) {
        totalMatches++;
        if (normFilter === 'all' && isHomeOrAllView && !isAllExpanded && visibleIndex >= ALL_PREVIEW_LIMIT) {
          card.style.display = 'none';
          card.classList.add('menu-item-collapsed');
        } else {
          card.style.display = 'block';
          card.classList.remove('menu-item-collapsed');
          card.style.animation = 'item-appear 0.35s var(--ease-spring)';
        }
        visibleIndex++;
      } else {
        card.style.display = 'none';
      }
    });

    updateViewMoreUI(isHomeOrAllView ? normFilter : 'corner', totalMatches);
    if (typeof renderRecentlyOrderedSection === 'function') {
      renderRecentlyOrderedSection(normFilter);
    }
  }

  if (btnViewMoreMenu) {
    btnViewMoreMenu.addEventListener('click', () => {
      isAllExpanded = true;
      filterDishes('all');
    });
  }

  if (btnShowLessMenu) {
    btnShowLessMenu.addEventListener('click', () => {
      isAllExpanded = false;
      filterDishes('all');
      const grid = document.getElementById('recipe-grid');
      if (grid) {
        grid.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  }

  function isRoundPhotoCategoryUrl(url) {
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

  function syncStorefrontCategories() {
    if (!pillsWrap) return;
    const categories = dataService.getCategories();
    if (!categories || categories.length === 0) return;

    const activePill = pillsWrap.querySelector('.category-pill.active');
    const activeFilter = activePill ? activePill.getAttribute('data-filter') : 'all';

    const allImg = (typeof dataService.getAllCategoryImage === 'function')
      ? dataService.getAllCategoryImage()
      : '/api/r2-image?key=categories%2Fcategory_1792937665372_e003a872-4cf0-4cde-8519-8970b8b3f8dd-removebg-preview.png';
    const allRoundClass = isRoundPhotoCategoryUrl(allImg) ? ' is-round-photo' : '';

    let html = `
      <button class="category-pill cuisine-circle-item ${activeFilter === 'all' ? 'active' : ''}" data-filter="all" title="View All Dishes">
        <div class="cuisine-circle-wrap">
          <img src="${escapeHtml(allImg)}" alt="All" class="cuisine-circle-img cuisine-circle-all-img${allRoundClass}" loading="lazy" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='flex';" />
          <span class="cuisine-circle-fallback" style="display:none;">🍽️</span>
          <span class="cuisine-check-badge"><i class="fa-solid fa-check"></i></span>
        </div>
        <span class="cuisine-circle-name">All</span>
      </button>
    `;

    const allDishes = (typeof dataService.getDishes === 'function') ? (dataService.getDishes() || []) : [];
    let matchedActiveSlug = (activeFilter === 'all');

    categories.forEach(cat => {
      const catCornerId = String(cat.cornerId || cat.corner_id || '').trim();
      const slug = cat.slug || cat.id.replace(/^cat-/, '');
      if (STOREFRONT_CORNERS_PARKED && catCornerId) return;
      const catCorner = (catCornerId && typeof dataService.getCornerById === 'function')
        ? dataService.getCornerById(catCornerId)
        : null;
      if (catCorner && catCorner.isEnabledByKitchen === false) return;

      if (activeStorefrontCornerFilter === 'home') {
        if (catCornerId && (!catCorner || catCorner.cornerType !== 'personal')) return;
      } else if (activeStorefrontCornerFilter === 'main') {
        if (catCornerId) return;
      } else if (activeStorefrontCornerFilter !== 'all') {
        const hasCornerDishesInCat = allDishes.some(d => {
          if (!d) return false;
          const dCid = String(d.cornerId || d.corner_id || '').trim();
          if (dCid !== activeStorefrontCornerFilter) return false;
          const dCatNorm = String(d.category || '').trim().toLowerCase();
          return dCatNorm === String(slug).toLowerCase() || d.category === cat.id;
        });
        if (catCornerId !== activeStorefrontCornerFilter && !hasCornerDishesInCat) return;
      }

      if (isComboCategory(cat)) {
        const comboCatCount = allDishes.filter(d =>
          d && (d.category === slug || d.category === cat.id || (d.categoryName && d.categoryName.toLowerCase().replace(/[^a-z0-9]/g, '-') === slug))
        ).length;
        if (comboCatCount === 0) return;
      }
      const isActive = activeFilter === slug;
      if (isActive) matchedActiveSlug = true;
      const rawImg = (cat.image || '').trim();
      const imgUrl = (typeof dataService.sanitizeCategoryImageUrl === 'function')
        ? dataService.sanitizeCategoryImageUrl(rawImg)
        : ((rawImg.startsWith('categories/') || rawImg.startsWith('dishes/') || rawImg.startsWith('corners/'))
          ? `/api/r2-image?key=${encodeURIComponent(rawImg)}`
          : rawImg);
      const emoji = cat.emoji || '🍽️';
      const safeName = escapeHtml(cat.name);
      const roundClass = isRoundPhotoCategoryUrl(imgUrl) ? ' is-round-photo' : '';

      html += `
        <button class="category-pill cuisine-circle-item ${isActive ? 'active' : ''}" data-filter="${escapeHtml(slug)}" title="${safeName}">
          <div class="cuisine-circle-wrap">
            ${imgUrl ? `
              <img src="${escapeHtml(imgUrl)}" alt="${safeName}" class="cuisine-circle-img${roundClass}" loading="lazy" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='flex';" />
              <span class="cuisine-circle-fallback" style="display:none;">${escapeHtml(emoji)}</span>
            ` : `
              <span class="cuisine-circle-fallback">${escapeHtml(emoji)}</span>
            `}
            <span class="cuisine-check-badge"><i class="fa-solid fa-check"></i></span>
          </div>
          <span class="cuisine-circle-name">${safeName}</span>
        </button>
      `;
    });

    pillsWrap.innerHTML = html;
    if (!matchedActiveSlug) {
      const allBtn = pillsWrap.querySelector('.category-pill[data-filter="all"]');
      if (allBtn) allBtn.classList.add('active');
    }
    if (typeof updateStorefrontPlatesRotation === 'function') {
      try { updateStorefrontPlatesRotation(); } catch (_) {}
    }
    if (typeof window.refreshCategoryViewAll === 'function') {
      try { window.refreshCategoryViewAll(); } catch (_) {}
    }
    return matchedActiveSlug ? activeFilter : 'all';
  }

  // ==========================================
  // CATEGORY EXPAND / COLLAPSE CONTROLLER
  // ==========================================
  const btnExpandCategories = document.getElementById('category-expand-btn');
  const catStickyBar = document.getElementById('category-sticky-bar');
  const catExpandBackdrop = document.getElementById('category-expand-backdrop');

  function setCategoryExpanded(expanded) {
    if (!catStickyBar) return;
    if (expanded) {
      catStickyBar.classList.add('is-expanded');
      if (btnExpandCategories) {
        btnExpandCategories.setAttribute('aria-expanded', 'true');
        btnExpandCategories.setAttribute('title', 'Collapse categories');
      }
      if (catExpandBackdrop) catExpandBackdrop.classList.add('open');
    } else {
      catStickyBar.classList.remove('is-expanded');
      if (btnExpandCategories) {
        btnExpandCategories.setAttribute('aria-expanded', 'false');
        btnExpandCategories.setAttribute('title', 'Show all categories');
      }
      if (catExpandBackdrop) catExpandBackdrop.classList.remove('open');
    }
  }

  if (btnExpandCategories && catStickyBar) {
    btnExpandCategories.addEventListener('click', (e) => {
      e.stopPropagation();
      const isExpanded = catStickyBar.classList.contains('is-expanded');
      setCategoryExpanded(!isExpanded);
    });

    if (catExpandBackdrop) {
      catExpandBackdrop.addEventListener('click', () => {
        setCategoryExpanded(false);
      });
    }

    document.addEventListener('click', (e) => {
      if (catStickyBar.classList.contains('is-expanded')) {
        if (!catStickyBar.contains(e.target) && (!catExpandBackdrop || !catExpandBackdrop.contains(e.target))) {
          setCategoryExpanded(false);
        }
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && catStickyBar.classList.contains('is-expanded')) {
        setCategoryExpanded(false);
      }
    });
  }

  // Delegated pill click listener
  if (pillsWrap) {
    pillsWrap.addEventListener('click', (e) => {
      const pill = e.target.closest('.category-pill');
      if (!pill) return;
      pillsWrap.querySelectorAll('.category-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      const filter = pill.getAttribute('data-filter');

      // Clear active search when selecting category pill
      if (recipeSearchInput && recipeSearchInput.value) {
        recipeSearchInput.value = '';
        if (clearSearchBtn) clearSearchBtn.style.display = 'none';
      }

      filterDishes(filter);

      // Auto-collapse expanded view on category selection
      setCategoryExpanded(false);

      // Smoothly center the active pill in horizontal scroll track after full name width expands
      setTimeout(() => {
        try {
          pill.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        } catch (_) {}
      }, 40);

      // Keep dishes and categories comfortably visible if scrolled past or if above on home page
      const catWrap = document.getElementById('category-sticky-wrapper') || document.getElementById('category-sticky-bar') || document.getElementById('category-header-row');
      if (catWrap) {
        const rect = catWrap.getBoundingClientRect();
        if (rect.top < -10 || rect.top > 80) {
          window.scrollTo({
            top: Math.max(0, window.scrollY + rect.top - 16),
            behavior: 'smooth'
          });
        }
      }

      // Sync active state on carousel if matching
      categoryCards.forEach(c => {
        if (c.getAttribute('data-category') === filter) {
          c.classList.add('active');
          c.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        } else {
          c.classList.remove('active');
        }
      });
    });
  }

  // ==========================================
  // STOREFRONT CATEGORY BAR KINETIC ROTATION
  // ==========================================
  let pillsScrollTicking = false;
  function updateStorefrontPlatesRotation() {
    if (!pillsWrap) return;
    const scrollLeft = pillsWrap.scrollLeft || 0;
    const windowY = window.scrollY || 0;
    const imgs = pillsWrap.querySelectorAll('.cuisine-circle-img');
    imgs.forEach((img, idx) => {
      // Rotation driven by horizontal swipe/scroll + subtle vertical page scroll
      const deg = (scrollLeft * 1.35) + (windowY * 0.12) + (idx * 26);
      img.style.transform = `rotate(${deg.toFixed(1)}deg)`;
    });
    pillsScrollTicking = false;
  }

  if (pillsWrap) {
    pillsWrap.addEventListener('scroll', () => {
      if (!pillsScrollTicking) {
        window.requestAnimationFrame(updateStorefrontPlatesRotation);
        pillsScrollTicking = true;
      }
    }, { passive: true });

    window.addEventListener('scroll', () => {
      if (!pillsScrollTicking) {
        window.requestAnimationFrame(updateStorefrontPlatesRotation);
        pillsScrollTicking = true;
      }
    }, { passive: true });
  }

  filterDishes('all');
  syncCornerNavigationVisibility();
  syncStorefrontCategories();
  if (typeof dataService.on === 'function') {
    dataService.on('categories', () => {
      syncStorefrontCategories();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
    });
    dataService.on('settings', () => {
      syncCornerNavigationVisibility();
      setTimeout(() => {
        try {
          if (typeof updateCartUI === 'function') updateCartUI();
          if (typeof renderCartAddresses === 'function') renderCartAddresses();
          if (typeof renderCheckoutAddresses === 'function') renderCheckoutAddresses();
          if (typeof syncCheckoutCodGlobalState === 'function') syncCheckoutCodGlobalState();
        } catch {}
      }, 0);
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
    });
    dataService.on('corners', () => {
      syncCornerNavigationVisibility();
      const resolvedCat = syncStorefrontCategories();
      syncStorefrontCardsWithDataService();
      filterDishes(resolvedCat || 'all');
      setTimeout(() => {
        try {
          if (typeof updateCartUI === 'function') updateCartUI();
          if (typeof renderCartAddresses === 'function') renderCartAddresses();
          if (typeof renderCheckoutAddresses === 'function') renderCheckoutAddresses();
          if (typeof syncCheckoutCodGlobalState === 'function') syncCheckoutCodGlobalState();
        } catch {}
      }, 0);
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
    });
  }
  if (typeof dataService.fetchPublicCorners === 'function') {
    dataService.fetchPublicCorners().then(() => {
      syncCornerNavigationVisibility();
      if (!STOREFRONT_CORNERS_PARKED) {
        const resolvedCat = syncStorefrontCategories();
        syncStorefrontCardsWithDataService();
        filterDishes(resolvedCat || 'all');
      } else {
        if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
          renderCornersModal();
        }
        if (cornerPageView && cornerPageView.classList.contains('open')) {
          renderCornerPage();
        }
      }
      const deepCornerId = typeof getCornerIdFromHash === 'function' ? getCornerIdFromHash() : '';
      if (deepCornerId && !(cornerPageView && cornerPageView.classList.contains('open')) && typeof openCornerPage === 'function') {
        openCornerPage(deepCornerId, { fromDirectory: false, skipHashUpdate: true });
      }
    }).catch(() => {});
  }
  document.addEventListener('DOMContentLoaded', () => {
    try { syncStorefrontCategories(); } catch {}
  });
  window.addEventListener('load', () => {
    try { syncStorefrontCategories(); } catch {}
  });

  // ==========================================
  // CATEGORY VIEW ALL MODAL & ROTATING PLATES
  // ==========================================
  let openCategoryModal = () => {};
  let closeCategoryModal = () => {};

  function initCategoryViewAll() {
    const btnViewAll = document.getElementById('btn-category-view-all');
    const modal = document.getElementById('cat-viewall-modal');
    const backdrop = document.getElementById('cat-viewall-backdrop');
    const closeBtn = document.getElementById('cat-viewall-close-btn');
    const scrollEl = document.getElementById('cat-viewall-scroll');
    const listEl = document.getElementById('cat-viewall-list');

    if (!btnViewAll || !modal || !scrollEl || !listEl) return;

    let isModalOpen = false;
    let ticking = false;

    // Helper: Compute dishes count per category
    function getDishCount(slug) {
      const rawDishes = (typeof dataService !== 'undefined' && typeof dataService.getDishes === 'function')
        ? (dataService.getDishes() || [])
        : [];
      const allDishes = STOREFRONT_CORNERS_PARKED
        ? rawDishes.filter(d => !String(d?.cornerId || d?.corner_id || '').trim())
        : rawDishes;
      if (slug === 'all') {
        return allDishes.length || document.querySelectorAll('.recipe-card').length;
      }
      if (allDishes.length > 0) {
        return allDishes.filter(d => (d.category === slug || (d.categoryName && d.categoryName.toLowerCase().replace(/[^a-z0-9]/g, '-') === slug))).length;
      }
      return document.querySelectorAll(`.recipe-card[data-category*="${slug}"]`).length;
    }

    // Helper: Render category items with accurate counts and active state
    function renderCategoryViewAllList() {
      const categories = (typeof dataService !== 'undefined' && typeof dataService.getCategories === 'function')
        ? dataService.getCategories()
        : [];

      // Find current active filter
      const activePill = pillsWrap ? pillsWrap.querySelector('.category-pill.active') : null;
      const currentFilter = activePill ? (activePill.getAttribute('data-filter') || 'all') : 'all';

      const allImg = (typeof dataService.getAllCategoryImage === 'function')
        ? dataService.getAllCategoryImage()
        : '/api/r2-image?key=categories%2Fcategory_1792937665372_e003a872-4cf0-4cde-8519-8970b8b3f8dd-removebg-preview.png';
      const allViewRoundClass = isRoundPhotoCategoryUrl(allImg) ? ' is-round-photo' : '';

      let itemsHtml = `
        <div class="cat-viewall-item ${currentFilter === 'all' ? 'active' : ''}" data-filter="all" role="button" tabindex="0">
          <div class="cat-viewall-info">
            <div class="cat-viewall-name-row">
              <span class="cat-viewall-name">All Cuisines</span>
              <span class="cat-viewall-active-pill">Selected</span>
            </div>
            <span class="cat-viewall-count"><i class="fa-solid fa-utensils"></i> ${getDishCount('all')} Dishes</span>
          </div>
          <div class="cat-viewall-img-pod">
            <div class="cat-viewall-img-glow"></div>
            <img src="${escapeHtml(allImg)}" alt="All Cuisines" class="cat-viewall-img${allViewRoundClass}" loading="eager" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='flex';" />
            <span class="cat-viewall-fallback" style="display:none;">🍽️</span>
          </div>
        </div>
      `;

      categories.forEach(cat => {
        const catCornerId = String(cat.cornerId || cat.corner_id || '').trim();
        if (STOREFRONT_CORNERS_PARKED && catCornerId) return;
        if (!STOREFRONT_CORNERS_PARKED && catCornerId) {
          const catCorner = typeof dataService.getCornerById === 'function' ? dataService.getCornerById(catCornerId) : null;
          if (catCorner && catCorner.isEnabledByKitchen === false) return;
          if (activeStorefrontCornerFilter === 'home' && (!catCorner || catCorner.cornerType !== 'personal')) return;
          if (activeStorefrontCornerFilter === 'main') return;
          if (activeStorefrontCornerFilter !== 'all' && activeStorefrontCornerFilter !== 'home' && catCornerId !== activeStorefrontCornerFilter) return;
        }
        const slug = cat.slug || cat.id.replace(/^cat-/, '');
        const isActive = currentFilter === slug;
        const count = getDishCount(slug);
        if (isComboCategory(cat) && count === 0) return;
        const rawImg = (cat.image || '').trim();
        const imgUrl = (typeof dataService.sanitizeCategoryImageUrl === 'function')
          ? dataService.sanitizeCategoryImageUrl(rawImg)
          : ((rawImg.startsWith('categories/') || rawImg.startsWith('dishes/') || rawImg.startsWith('corners/'))
            ? `/api/r2-image?key=${encodeURIComponent(rawImg)}`
            : rawImg);
        const emoji = cat.emoji || '🍽️';
        const safeName = escapeHtml(cat.name);
        const viewRoundClass = isRoundPhotoCategoryUrl(imgUrl) ? ' is-round-photo' : '';

        itemsHtml += `
          <div class="cat-viewall-item ${isActive ? 'active' : ''}" data-filter="${escapeHtml(slug)}" role="button" tabindex="0">
            <div class="cat-viewall-info">
              <div class="cat-viewall-name-row">
                <span class="cat-viewall-name">${safeName}</span>
                <span class="cat-viewall-active-pill">Selected</span>
              </div>
              <span class="cat-viewall-count"><i class="fa-solid fa-bowl-food"></i> ${count} Dishes</span>
            </div>
            <div class="cat-viewall-img-pod">
              <div class="cat-viewall-img-glow"></div>
              ${imgUrl ? `
                <img src="${escapeHtml(imgUrl)}" alt="${safeName}" class="cat-viewall-img${viewRoundClass}" loading="eager" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='flex';" />
                <span class="cat-viewall-fallback" style="display:none;">${escapeHtml(emoji)}</span>
              ` : `
                <span class="cat-viewall-fallback">${escapeHtml(emoji)}</span>
              `}
            </div>
          </div>
        `;
      });

      listEl.innerHTML = itemsHtml;
      updatePlatesRotation();
    }

    // Kinetic rotating plates update function
    function updatePlatesRotation() {
      const scrollOffset = scrollEl.scrollTop;
      const items = listEl.querySelectorAll('.cat-viewall-item');
      items.forEach((item, idx) => {
        const img = item.querySelector('.cat-viewall-img');
        if (img) {
          // Dynamic kinetic rotation: scroll delta + offset per plate index
          const deg = (scrollOffset * 0.5) + (idx * 28);
          img.style.transform = `rotate(${deg.toFixed(1)}deg)`;
        }
      });
      ticking = false;
    }

    // Scroll listener on category container
    scrollEl.addEventListener('scroll', () => {
      if (!ticking) {
        window.requestAnimationFrame(updatePlatesRotation);
        ticking = true;
      }
    }, { passive: true });

    // Open Modal
    openCategoryModal = function(triggerBackNav = true) {
      renderCategoryViewAllList();
      modal.hidden = false;
      isModalOpen = true;
      requestAnimationFrame(() => {
        if (!isModalOpen) return;
        modal.classList.add('open');
        syncPageScrollLock();

        const navCatBtn = document.getElementById('nav-btn-category') || document.getElementById('nav-btn-categories');
        if (navCatBtn) {
          document.querySelectorAll('.capsule-nav-btn').forEach(b => b.classList.remove('active'));
          navCatBtn.classList.add('active');
        }

        if (triggerBackNav && backNav && typeof backNav.pushStep === 'function') {
          backNav.pushStep('cat-viewall-modal', () => closeCategoryModalInternal());
        }

        // Auto-scroll to selected category if any
        const activeItem = listEl.querySelector('.cat-viewall-item.active');
        if (activeItem) {
          activeItem.scrollIntoView({ block: 'nearest', behavior: 'auto' });
        }
        updatePlatesRotation();
      });
    };

    function closeCategoryModalInternal() {
      if (!isModalOpen && !modal.classList.contains('open')) return;
      isModalOpen = false;
      modal.classList.remove('open');
      syncPageScrollLock();
      setTimeout(() => {
        if (!isModalOpen) {
          modal.hidden = true;
          syncPageScrollLock();
        }
      }, 350);
      try { btnViewAll.focus(); } catch (_) {}
      if (typeof syncCapsuleNavWithScroll === 'function') {
        try { syncCapsuleNavWithScroll(); } catch (_) {}
      }
    }

    // Close Modal
    closeCategoryModal = function(skipHistoryBack = false) {
      if (!isModalOpen) return;
      if (skipHistoryBack === true) {
        if (backNav && typeof backNav.removeStepDirect === 'function') {
          backNav.removeStepDirect('cat-viewall-modal');
        }
        closeCategoryModalInternal();
        return;
      }
      if (backNav) {
        if (backNav.isTopStep('cat-viewall-modal')) {
          backNav.stepBack();
          return;
        }
        backNav.removeStepDirect('cat-viewall-modal');
      }
      closeCategoryModalInternal();
    };

    btnViewAll.addEventListener('click', () => openCategoryModal(true));
    if (closeBtn) closeBtn.addEventListener('click', () => closeCategoryModal());
    if (backdrop) backdrop.addEventListener('click', () => closeCategoryModal());

    // Escape key listener
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isModalOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeCategoryModal();
      }
    });

    // Delegated Category Click in Modal
    listEl.addEventListener('click', (e) => {
      const item = e.target.closest('.cat-viewall-item');
      if (!item) return;

      const filter = item.getAttribute('data-filter') || 'all';

      // Mark active in modal
      listEl.querySelectorAll('.cat-viewall-item').forEach(el => el.classList.remove('active'));
      item.classList.add('active');

      // Clear active search query when picking category from modal
      if (recipeSearchInput && recipeSearchInput.value) {
        recipeSearchInput.value = '';
        if (clearSearchBtn) clearSearchBtn.style.display = 'none';
      }

      // Update main page filter
      filterDishes(filter);

      // Update horizontal pills in storefront
      if (pillsWrap) {
        pillsWrap.querySelectorAll('.category-pill').forEach(p => {
          const isMatch = p.getAttribute('data-filter') === filter;
          p.classList.toggle('active', isMatch);
          if (isMatch) {
            try {
              p.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
            } catch (_) {}
          }
        });
      }

      // Close modal without triggering history.back scroll restoration to home page
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('cat-viewall-modal');
      }
      if (typeof window !== 'undefined' && window.history && window.history.replaceState) {
        try {
          window.history.replaceState({ portal: (backNav && backNav.portalName) || 'storefront' }, '', window.location.href);
        } catch (_) {}
      }
      closeCategoryModalInternal();

      // Smoothly scroll down to menu/categories so the selected category dishes are shown
      requestAnimationFrame(() => {
        setTimeout(() => {
          const menuTarget = document.getElementById('category-header-row') || document.getElementById('category-sticky-wrapper') || document.getElementById('menu-section');
          if (menuTarget) {
            const targetY = menuTarget.getBoundingClientRect().top + window.pageYOffset - 16;
            window.scrollTo({
              top: Math.max(0, targetY),
              behavior: 'smooth'
            });
          }
        }, 30);
      });
    });

    // Support keyboard Enter/Space on items
    listEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const item = e.target.closest('.cat-viewall-item');
        if (item) {
          e.preventDefault();
          item.click();
        }
      }
    });

    // Expose functions to storefront
    window.refreshCategoryViewAll = renderCategoryViewAllList;
    window.openCategoryModal = openCategoryModal;
    window.closeCategoryModal = closeCategoryModal;
  }

  initCategoryViewAll();

  // Recipe Live Search Input with Debounce & Full Card Metadata Matching
  if (recipeSearchInput) {
    let searchDebounceTimer = null;

    recipeSearchInput.addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase().trim();
      if (clearSearchBtn) {
        clearSearchBtn.style.display = q ? 'block' : 'none';
      }

      if (!q) {
        if (searchDebounceTimer) {
          clearTimeout(searchDebounceTimer);
          searchDebounceTimer = null;
        }
        const activePill = pillsWrap ? pillsWrap.querySelector('.category-pill.active') : null;
        const activeCat = activePill ? (activePill.getAttribute('data-filter') || 'all') : 'all';
        filterDishes(activeCat);
        return;
      }

      if (menuViewMoreShade) menuViewMoreShade.style.display = 'none';
      if (menuShowLessWrap) menuShowLessWrap.style.display = 'none';
      const recentSectionEl = document.getElementById('recently-ordered-section');
      if (recentSectionEl) recentSectionEl.style.display = 'none';

      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
      }
      searchDebounceTimer = setTimeout(() => {
        const queryTokens = q.split(/\s+/).filter(Boolean);
        const cards = document.querySelectorAll('.recipe-card');
        cards.forEach(card => {
          const dishId = card.getAttribute('data-id');
          const dish = dishId && typeof dataService !== 'undefined' && typeof dataService.getDishById === 'function' ? dataService.getDishById(dishId) : null;
          const cardCornerId = String(card.getAttribute('data-corner-id') || dish?.cornerId || dish?.corner_id || '').trim();
          if (STOREFRONT_CORNERS_PARKED && cardCornerId) {
            card.style.display = 'none';
            return;
          }
          const title = (card.querySelector('.recipe-title')?.textContent || dish?.name || '').toLowerCase();
          const cat = (card.getAttribute('data-category') || dish?.category || '').toLowerCase();
          const tags = (card.getAttribute('data-tags') || (Array.isArray(dish?.tags) ? dish.tags.join(' ') : (dish?.tags || ''))).toLowerCase();
          const badge = (card.querySelector('.recipe-card-badge-pill')?.textContent || dish?.badge || '').toLowerCase();
          const comboHaystack = Array.isArray(dish?.comboItems) ? dish.comboItems.join(' ').toLowerCase() : '';
          const desc = (card.getAttribute('data-description') || card.querySelector('.recipe-desc')?.textContent || dish?.description || dish?.desc || comboHaystack || '').toLowerCase();

          const match = queryTokens.every(token =>
            title.includes(token) ||
            cat.includes(token) ||
            tags.includes(token) ||
            badge.includes(token) ||
            desc.includes(token) ||
            comboHaystack.includes(token)
          );

          if (match) {
            card.style.display = 'block';
            card.classList.remove('menu-item-collapsed');
          } else {
            card.style.display = 'none';
          }
        });
      }, 150);
    });

    if (clearSearchBtn) {
      clearSearchBtn.addEventListener('click', () => {
        if (searchDebounceTimer) {
          clearTimeout(searchDebounceTimer);
          searchDebounceTimer = null;
        }
        recipeSearchInput.value = '';
        clearSearchBtn.style.display = 'none';
        const activePill = pillsWrap ? pillsWrap.querySelector('.category-pill.active') : null;
        const activeCat = activePill ? (activePill.getAttribute('data-filter') || 'all') : 'all';
        filterDishes(activeCat);
      });
    }
  }

  if (btnCircleFilter) {
    btnCircleFilter.addEventListener('click', () => {
      const favCount = typeof getFavoriteDishIds === 'function' ? getFavoriteDishIds().size : 0;
      if (favCount === 0) {
        filterDishes('all');
        if (pillsWrap) {
          pillsWrap.querySelectorAll('.category-pill').forEach(p => {
            p.classList.toggle('active', p.getAttribute('data-filter') === 'all');
          });
        }
        showToast('No saved favorites yet! Tap ❤️ on any dish to save it.', 'info');
      } else {
        filterDishes('favorites');
        if (pillsWrap) {
          pillsWrap.querySelectorAll('.category-pill').forEach(p => p.classList.remove('active'));
        }
        showToast(`Showing ${favCount} favorite meal${favCount > 1 ? 's' : ''}! ❤️`, 'info');
      }
    });
  }

  // ==========================================
  // BALLISTIC FLY-TO-CART ANIMATION ENGINE
  // ==========================================
  function animateFlyToCart(startElement, imageUrl) {
    const navBtnCart = document.getElementById('nav-btn-cart');
    const navCircleAction = document.getElementById('nav-circle-action');
    const floatingBar = document.getElementById('unlocked-deals-floating-bar');
    const viewCartBtn = document.getElementById('unlocked-bar-view-btn');
    const targetElement = (floatingBar && floatingBar.classList.contains('is-visible') && viewCartBtn)
      ? viewCartBtn
      : (navBtnCart || navCircleAction || cartTriggerBtn);
    if (!startElement || !targetElement) return;

    // Lite Mode: Skip heavy DOM node creation & layout reflow for instant touch response
    if (window.__perfTier === 'lite') {
      if (cartBadge) {
        cartBadge.classList.add('bump');
        setTimeout(() => cartBadge.classList.remove('bump'), 200);
      }
      const capsuleCartBadge = document.getElementById('capsule-cart-badge');
      if (capsuleCartBadge) {
        capsuleCartBadge.classList.add('bump');
        setTimeout(() => capsuleCartBadge.classList.remove('bump'), 200);
      }
      if (floatingBar && floatingBar.classList.contains('is-visible')) {
        floatingBar.classList.add('bar-bump');
        setTimeout(() => floatingBar.classList.remove('bar-bump'), 200);
      }
      return;
    }

    if (!flyContainer) return;

    const startRect = startElement.getBoundingClientRect();
    const targetRect = targetElement.getBoundingClientRect();

    const startX = startRect.left + startRect.width / 2 - 25;
    const startY = startRect.top + startRect.height / 2 - 25;

    const targetX = targetRect.left + targetRect.width / 2 - 25;
    const targetY = targetRect.top + targetRect.height / 2 - 25;

    const flyer = document.createElement('img');
    flyer.src = imageUrl || '/images/crispy-chicken.jpg';
    flyer.onerror = () => { flyer.style.display = 'none'; };
    flyer.className = 'flying-food-particle';
    flyer.style.left = `${startX}px`;
    flyer.style.top = `${startY}px`;
    flyContainer.appendChild(flyer);

    // Force layout reflow
    void flyer.offsetWidth;

    // Ballistic curved trajectory
    flyer.style.transform = `translate(${targetX - startX}px, ${targetY - startY}px) scale(0.2) rotate(360deg)`;
    flyer.style.opacity = '0.4';

    setTimeout(() => {
      flyer.remove();
      // Cart bounce animation
      if (cartBadge) cartBadge.classList.add('bump');
      const capsuleCartBadge = document.getElementById('capsule-cart-badge');
      if (capsuleCartBadge) capsuleCartBadge.classList.add('bump');
      if (cartTriggerBtn) cartTriggerBtn.style.transform = 'scale(1.25)';
      if (navBtnCart) navBtnCart.style.transform = 'scale(1.25)';
      if (navCircleAction) navCircleAction.style.transform = 'scale(1.25)';
      if (floatingBar && floatingBar.classList.contains('is-visible')) {
        floatingBar.classList.add('bar-bump');
        setTimeout(() => floatingBar.classList.remove('bar-bump'), 320);
      }
      if ('vibrate' in navigator) {
        try { navigator.vibrate(12); } catch {}
      }
      setTimeout(() => {
        if (cartBadge) cartBadge.classList.remove('bump');
        if (capsuleCartBadge) capsuleCartBadge.classList.remove('bump');
        if (cartTriggerBtn) cartTriggerBtn.style.transform = '';
        if (navBtnCart) navBtnCart.style.transform = '';
        if (navCircleAction) navCircleAction.style.transform = '';
      }, 300);
    }, 750);
  }

  // ==========================================
  // CART OPERATIONS & UI SYNC
  // ==========================================
  function addToCart(item, triggerElement, qty = 1) {
    if (!item) return;

    // Verify live stock & serving schedule availability
    const allDishes = (typeof dataService !== 'undefined' && typeof dataService.getDishes === 'function') ? dataService.getDishes() : [];
    const liveDish = (typeof dataService !== 'undefined' && typeof dataService.getDishById === 'function' ? dataService.getDishById(item.id) : null) ||
                     allDishes.find(d => d.id === item.id || (item.name && d.name && d.name.toLowerCase() === item.name.toLowerCase()));

    let resolvedPortion = null;
    let normalizedCartItem = { ...item };

    if (liveDish) {
      if (liveDish.inStock === false) {
        showToast(`Sorry, "${liveDish.name || item.name}" will be back soon! ⏳`, 'info');
        return false;
      }
      const portionSel = resolveDishPortion(
        liveDish,
        item.portion ?? item.portionKey ?? '',
        item.name || '',
        { preferInStock: !(item.portion || item.portionKey) }
      );
      if (portionSel?.invalid) {
        return false;
      }
      if (portionSel?.portion) {
        resolvedPortion = portionSel.portion;
        if (resolvedPortion.inStock === false) {
          showToast(`Sorry, "${liveDish.name} (${resolvedPortion.label})" will be back soon! ⏳`, 'info');
          return false;
        }
        normalizedCartItem.portion = resolvedPortion.key;
        normalizedCartItem.portionLabel = resolvedPortion.label;
        normalizedCartItem.price = Number(resolvedPortion.price);
        normalizedCartItem.baseName = liveDish.name;
        normalizedCartItem.name = portionSel.formattedName;
      } else {
        delete normalizedCartItem.portion;
        delete normalizedCartItem.portionLabel;
      }

      const sched = getDishScheduleStatus(liveDish, new Date());
      if (!sched.isAvailable) {
        if (sched.status === 'countdown') {
          showToast(`🕒 "${liveDish.name}" serving starts in ${sched.countdownText.replace('Starts in ', '')} (at ${formatTime12h(liveDish.availableFrom)}).`, 'info');
        } else if (sched.status === 'ended_today') {
          showToast(`⛔ "${liveDish.name}" serving ended for today.`, 'info');
        } else if (sched.status === 'day_inactive') {
          showToast(`📅 "${liveDish.name}" is ${sched.message}.`, 'info');
        } else {
          showToast(`Sorry, "${liveDish.name}" is not currently available.`, 'info');
        }
        return false;
      }
    }

    const resolvedCornerId = liveDish?.cornerId || normalizedCartItem.cornerId || null;
    if (resolvedCornerId && typeof dataService.getCornerById === 'function') {
      const corner = dataService.getCornerById(resolvedCornerId);
      const isCornerClosed = corner && (corner.isOpenByCorner === false || corner.isOpen === false);
      if (corner && (corner.isEnabledByKitchen === false || (corner.cornerType !== 'personal' && isCornerClosed))) {
        showToast(`⏳ "${corner.name || 'Corner'}" is currently closed. Please try another outlet!`, 'info');
        return false;
      }
    }

    const liveComboItems = normalizeComboItems(liveDish?.comboItems ?? liveDish?.combo_items);
    const itemComboItems = normalizeComboItems(normalizedCartItem.comboItems ?? normalizedCartItem.combo_items);
    const resolvedComboItems = liveComboItems.length > 0 ? liveComboItems : itemComboItems;

    const normOpt = (v) => String(v || '').trim().toLowerCase();
    const hasCustomOptions = Boolean(item.spice || item.sauce);
    const targetPortionNorm = normOpt(normalizedCartItem.portion);
    const totalDishQty = cart.reduce((sum, i) => sum + (i && i.id === normalizedCartItem.id ? (Number(i.quantity) || 0) : 0), 0);
    if (totalDishQty + qty > 50) {
      showToast(`Maximum limit of 50 units reached for "${normalizedCartItem.name}"`, 'warning');
      return false;
    }

    const existing = hasCustomOptions
      ? cart.find(i =>
          i.id === normalizedCartItem.id &&
          normOpt(i.portion) === targetPortionNorm &&
          normOpt(i.spice) === normOpt(item.spice) &&
          normOpt(i.sauce) === normOpt(item.sauce)
        )
      : cart.find(i => i.id === normalizedCartItem.id && normOpt(i.portion) === targetPortionNorm);
    if (existing) {
      if (existing.quantity >= 50) {
        showToast(`Maximum limit of 50 units reached for "${normalizedCartItem.name}"`, 'warning');
        return false;
      }
      existing.quantity = Math.min(50, existing.quantity + qty);
      if (resolvedCornerId) existing.cornerId = resolvedCornerId;
      if (resolvedPortion) {
        existing.portion = resolvedPortion.key;
        existing.portionLabel = resolvedPortion.label;
        existing.baseName = liveDish?.name || existing.baseName;
      }
      if (item.spice) existing.spice = item.spice;
      if (item.sauce) existing.sauce = item.sauce;
      if (resolvedComboItems.length > 0) existing.comboItems = resolvedComboItems;
      if (Number.isFinite(Number(normalizedCartItem.price)) && Number(normalizedCartItem.price) > 0) {
        existing.price = Number(normalizedCartItem.price);
      }
      if (normalizedCartItem.name) existing.name = normalizedCartItem.name;
    } else {
      cart.push({
        ...normalizedCartItem,
        ...(resolvedCornerId ? { cornerId: resolvedCornerId } : {}),
        ...(resolvedComboItems.length > 0 ? { comboItems: resolvedComboItems } : {}),
        quantity: Math.min(50, qty)
      });
    }

    saveCart();

    // Trigger visual ballistic animation before hiding triggerElement on card
    animateFlyToCart(triggerElement, normalizedCartItem.image);

    renderCart();

    showToast(`Added ${qty > 1 ? qty + 'x ' : ''}${normalizedCartItem.name} to basket! 🛒`, 'success');
    if (typeof prewarmTurnstile === 'function') prewarmTurnstile();
    return true;
  }

  function getCartEntryKey(item) {
    if (!item) return '';
    return `${String(item.id || '')}::${String(item.portion || '').trim().toLowerCase()}::${String(item.spice || '').trim().toLowerCase()}::${String(item.sauce || '').trim().toLowerCase()}`;
  }

  function removeFromCart(id, targetKey = null) {
    cart = targetKey
      ? cart.filter(i => getCartEntryKey(i) !== targetKey)
      : cart.filter(i => i.id !== id);
    saveCart();
    renderCart();
  }

  function updateQuantity(id, delta, targetKey = null) {
    const item = targetKey
      ? cart.find(i => getCartEntryKey(i) === targetKey)
      : cart.find(i => i.id === id);
    if (!item) return;

    const totalDishQty = cart.reduce((sum, i) => sum + (i && i.id === item.id ? (Number(i.quantity) || 0) : 0), 0);
    if (delta > 0 && (item.quantity >= 50 || totalDishQty + delta > 50)) {
      showToast(`Maximum limit of 50 units reached for "${item.name}"`, 'warning');
      return;
    }

    if (delta > 0) {
      const liveDishes = (typeof dataService !== 'undefined' && dataService.getDishes) ? dataService.getDishes() : [];
      const liveDish = (typeof dataService !== 'undefined' && typeof dataService.getDishById === 'function' ? dataService.getDishById(id) : null) ||
                       liveDishes.find(d => d.id === id || d.name === item.name);
      if (liveDish) {
        if (liveDish.inStock === false) {
          showToast(`Sorry, "${liveDish.name || item.name}" will be back soon! 🍗`, 'info');
          return;
        }
        if (item.portion) {
          const portionInfo = resolveDishPortion(liveDish, item.portion, item.name);
          if (portionInfo?.portion && portionInfo.portion.inStock === false) {
            showToast(`Sorry, "${liveDish.name} (${portionInfo.portion.label})" will be back soon! 🍗`, 'info');
            return;
          }
        }
        const sched = getDishScheduleStatus(liveDish, new Date());
        if (!sched.isAvailable) {
          showToast(`🕒 "${liveDish.name || item.name}" is currently outside serving hours.`, 'info');
          return;
        }
      }
    }
    item.quantity += delta;
    if (item.quantity <= 0) {
      removeFromCart(id, targetKey || getCartEntryKey(item));
    } else {
      saveCart();
      renderCart();
    }
  }

  function saveCart() {
    try {
      localStorage.setItem('quickbite_cart', JSON.stringify(cart));
    } catch (e) {
      console.warn('LocalStorage error', e);
    }
    if (typeof updateHeroDeliveryDistanceBadge === 'function') {
      try { updateHeroDeliveryDistanceBadge(); } catch {}
    }
  }

  function updateMenuCardSteppers() {
    const cartQtyMap = new Map();
    const cartPortionQtyMap = new Map();
    if (Array.isArray(cart)) {
      for (let i = 0; i < cart.length; i++) {
        const item = cart[i];
        if (item && item.id) {
          const q = Number(item.quantity) || 0;
          cartQtyMap.set(item.id, (cartQtyMap.get(item.id) || 0) + q);
          const pKey = String(item.portion || '').trim().toLowerCase();
          if (pKey) {
            const k = `${item.id}::${pKey}`;
            cartPortionQtyMap.set(k, (cartPortionQtyMap.get(k) || 0) + q);
          }
        }
      }
    }

    const cards = [
      ...document.querySelectorAll('.recipe-card, .recent-order-card'),
      ...document.querySelectorAll('.corner-recipe-card')
    ];
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const addBtn = card.querySelector('.btn-add-cart');
      const dishId = card.getAttribute('data-id') || addBtn?.getAttribute('data-id');
      if (!dishId) continue;

      const selectedPortion = String(card.getAttribute('data-selected-portion') || addBtn?.getAttribute('data-portion') || '').trim().toLowerCase();
      const isUnavailableCard =
        card.classList.contains('is-out-of-stock') ||
        card.classList.contains('is-scheduled-countdown') ||
        card.classList.contains('is-scheduled-inactive') ||
        addBtn?.hasAttribute('disabled');
      const qty = isUnavailableCard
        ? 0
        : (selectedPortion ? (cartPortionQtyMap.get(`${dishId}::${selectedPortion}`) || 0) : (cartQtyMap.get(dishId) || 0));
      let stepper = card.querySelector('.dish-card-stepper');

      if (qty > 0) {
        if (addBtn && addBtn.style.display !== 'none') addBtn.style.display = 'none';

        if (!stepper) {
          stepper = document.createElement('div');
          stepper.className = 'dish-card-stepper';
          stepper.setAttribute('data-id', dishId);
          stepper.setAttribute('role', 'group');
          stepper.setAttribute('aria-label', `Quantity controls for ${addBtn?.getAttribute('data-name') || 'dish'}`);
          stepper.innerHTML = `
            <button type="button" class="card-stepper-btn card-stepper-minus" data-id="${escapeHtml(dishId)}" data-portion="${escapeHtml(selectedPortion)}" aria-label="Decrease quantity" title="Decrease">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
                <line x1="5" y1="12" x2="19" y2="12"></line>
              </svg>
            </button>
            <span class="card-stepper-qty" aria-live="polite">${qty}</span>
            <button type="button" class="card-stepper-btn card-stepper-plus" data-id="${escapeHtml(dishId)}" data-portion="${escapeHtml(selectedPortion)}" aria-label="Increase quantity" title="Increase">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
                <line x1="12" y1="5" x2="12" y2="19"></line>
                <line x1="5" y1="12" x2="19" y2="12"></line>
              </svg>
            </button>
          `;
          if (addBtn && addBtn.parentNode) {
            addBtn.parentNode.insertBefore(stepper, addBtn.nextSibling);
          } else {
            const inner = card.querySelector('.recipe-card-inner, .recent-order-card-inner') || card;
            inner.appendChild(stepper);
          }
        } else {
          if (stepper.style.display === 'none') stepper.style.display = 'inline-flex';
          const minusEl = stepper.querySelector('.card-stepper-minus');
          const plusEl = stepper.querySelector('.card-stepper-plus');
          if (minusEl) minusEl.setAttribute('data-portion', selectedPortion);
          if (plusEl) plusEl.setAttribute('data-portion', selectedPortion);
          const qtyEl = stepper.querySelector('.card-stepper-qty');
          if (qtyEl && qtyEl.textContent !== String(qty)) {
            qtyEl.textContent = String(qty);
            qtyEl.classList.remove('pop-anim');
            void qtyEl.offsetWidth;
            qtyEl.classList.add('pop-anim');
          }
        }
        if (!card.classList.contains('in-cart')) card.classList.add('in-cart');
      } else {
        if (stepper) {
          stepper.remove();
        }
        if (addBtn && !isUnavailableCard && addBtn.style.display === 'none') {
          addBtn.style.display = '';
        }
        if (card.classList.contains('in-cart')) card.classList.remove('in-cart');
      }
    }
  }

  /**
   * Authoritative promo-code evaluator.
   * Aligned with api/checkout.js and dataService.js:
   * - Store configured offer code (settings.offerCode, default SAVERA20)
   * - SAVERA20 (20% off, min order ₹199)
   * - SAVE10 (10% off, min order ₹149)
   * - FIRSTORDER (flat ₹50 off)
   * - WELCOME50 (flat ₹50 off)
   */
  function evaluatePromoCode(code, subtotal, settings = dataService.getSettings()) {
    if (!code || typeof code !== 'string') return null;
    const cleanCode = code.trim().toUpperCase();
    if (!cleanCode) return null;
    if (settings && settings.offerActive === false) return null;

    const settingsCode = String(settings.offerCode || 'SAVERA20').trim().toUpperCase();

    // 1. Store configured offer code
    if (settings.offerActive !== false && cleanCode === settingsCode) {
      const minOrder = (settings.offerMinOrder !== undefined) ? Number(settings.offerMinOrder) : 199;
      const discountType = settings.offerDiscountType || 'percent';
      const discountPct = Math.min(50, Math.max(1, Number(settings.offerDiscountPercent || 20)));
      const discountAmt = Number(settings.offerDiscountAmount || 50);
      const freeDeliv = settings.offerFreeDelivery !== false;
      const meetsMinOrder = subtotal >= minOrder;
      const discount = meetsMinOrder
        ? (discountType === 'flat' || discountType === 'fixed' || discountType === 'amount'
            ? Math.min(subtotal, discountAmt)
            : Math.round((subtotal * discountPct) / 100))
        : 0;
      const discTag = (discountType === 'flat' || discountType === 'fixed' || discountType === 'amount')
        ? `₹${Math.round(discountAmt)} OFF`
        : `${discountPct}% OFF`;
      return {
        code: cleanCode,
        valid: meetsMinOrder,
        minOrder,
        discount,
        discTag,
        freeDelivery: freeDeliv,
        meetsMinOrder
      };
    }

    // 2. SAVERA20 fallback (20% off, min order aligned with settings or ₹199)
    if (cleanCode === 'SAVERA20') {
      const minOrder = (settings && settings.offerMinOrder !== undefined) ? Number(settings.offerMinOrder) : 199;
      const meetsMinOrder = subtotal >= minOrder;
      const discount = meetsMinOrder ? Math.min(subtotal, Math.round((subtotal * 20) / 100)) : 0;
      return {
        code: cleanCode,
        valid: meetsMinOrder,
        minOrder,
        discount,
        discTag: '20% OFF',
        freeDelivery: false,
        meetsMinOrder
      };
    }

    // 3. SAVE10 (10% off, min order ₹149)
    if (cleanCode === 'SAVE10') {
      const minOrder = 149;
      const meetsMinOrder = subtotal >= minOrder;
      const discount = meetsMinOrder ? Math.min(subtotal, Math.round((subtotal * 10) / 100)) : 0;
      return {
        code: cleanCode,
        valid: meetsMinOrder,
        minOrder,
        discount,
        discTag: '10% OFF',
        freeDelivery: false,
        meetsMinOrder
      };
    }

    return null;
  }

  // 1-Second Master Interval Ticker for Live Countdown Timers & Schedule Transitions
  let dishScheduleTicker = null;
  function startDishScheduleTicker() {
    if (dishScheduleTicker) return; // Prevent duplicate tickers
    dishScheduleTicker = setInterval(() => {
      const now = new Date();
      const dishes = (typeof dataService !== 'undefined' && dataService.getDishes) ? dataService.getDishes() : [];
      const dishesMap = new Map(dishes.map(d => [d.id, d]));
      let needsReEvaluation = false;

      // 1. Ticker for countdown items
      document.querySelectorAll('.countdown-ticker[data-dish-id]').forEach(ticker => {
        const dishId = ticker.getAttribute('data-dish-id');
        const dish = dishesMap.get(dishId);
        if (dish) {
          const sched = getDishScheduleStatus(dish, now);
          if (sched.status === 'countdown') {
            ticker.textContent = sched.countdownText;
          } else {
            needsReEvaluation = true;
          }
        }
      });

      // 2. Active Window Expiry Check: Check cards currently displaying active window pill
      document.querySelectorAll('.recipe-card-schedule-pill.active-window-pill[data-dish-id]').forEach(pill => {
        const dishId = pill.getAttribute('data-dish-id');
        const dish = dishesMap.get(dishId);
        if (dish) {
          const sched = getDishScheduleStatus(dish, now);
          if (sched.status !== 'active_window') {
            needsReEvaluation = true;
          }
        }
      });

      // 3. Detail Modal live countdown & transition ticker
      if (activeDetailItem && foodDetailBackdrop && foodDetailBackdrop.classList.contains('open')) {
        const liveDish = dishesMap.get(activeDetailItem.id) || activeDetailItem;
        if (liveDish && liveDish !== activeDetailItem) {
          activeDetailItem = { ...activeDetailItem, ...liveDish };
        }
        const sched = getDishScheduleStatus(liveDish, now);
        const countdownBox = document.getElementById('food-detail-countdown-box');
        const countdownText = document.getElementById('food-detail-countdown-text');
        if (sched.status === 'countdown') {
          if (countdownBox) countdownBox.style.display = 'inline-flex';
          if (countdownText) countdownText.textContent = sched.countdownText;
        } else if (countdownBox) {
          countdownBox.style.display = 'none';
        }
        // Always refresh modal submit price/status so CTA unlocks/locks live on schedule boundary!
        updateModalSubmitPrice();
      }

      if (needsReEvaluation) {
        syncStorefrontCardsWithDataService();
        if (cornerPageView && cornerPageView.classList.contains('open') && typeof renderCornerPage === 'function') {
          renderCornerPage();
        }
        renderCart();
      }
    }, 1000);
  }

  function evaluateUnlockedDeals(subtotal, settings = dataService.getSettings()) {
    if (!settings || !settings.unlockedDealsEnabled) {
      return { isUnlocked: false, discountPct: 0, discount: 0, minSpend: 0, title: '' };
    }
    const defMin = (settings.unlockedDealsMinOrder !== null && settings.unlockedDealsMinOrder !== undefined && settings.unlockedDealsMinOrder !== '' && Number.isFinite(Number(settings.unlockedDealsMinOrder)))
      ? Math.max(10, Number(settings.unlockedDealsMinOrder))
      : 299;
    const defPct = (settings.unlockedDealsDiscountPct !== null && settings.unlockedDealsDiscountPct !== undefined && settings.unlockedDealsDiscountPct !== '' && Number.isFinite(Number(settings.unlockedDealsDiscountPct)))
      ? Math.min(50, Math.max(1, Number(settings.unlockedDealsDiscountPct)))
      : 15;
    const defTitle = settings.unlockedDealsTitle || 'Wholesale Club Deals';

    if (Array.isArray(settings.unlockedDealsThresholds) && settings.unlockedDealsThresholds.length > 0) {
      const sorted = [...settings.unlockedDealsThresholds].sort((a, b) => (Number(b.minSpend) || 0) - (Number(a.minSpend) || 0));
      const matched = sorted.find(t => subtotal >= (Number(t.minSpend) || 0));
      if (matched) {
        const rawTiersPct = Number(matched.discountPercent) || 0;
        const safeTiersPct = Math.min(Math.max(rawTiersPct, 0), 50);
        const discount = Math.round((subtotal * safeTiersPct) / 100);
        return {
          isUnlocked: true,
          discountPct: safeTiersPct,
          discount,
          minSpend: Number(matched.minSpend) || 0,
          title: matched.label || `${safeTiersPct}% Deal`
        };
      }
    }

    if (subtotal >= defMin && defPct > 0) {
      const safePct = Math.min(Math.max(defPct, 0), 50);
      const discount = Math.round((subtotal * safePct) / 100);
      return {
        isUnlocked: true,
        discountPct: safePct,
        discount,
        minSpend: defMin,
        title: defTitle
      };
    }

    return {
      isUnlocked: false,
      discountPct: defPct,
      discount: 0,
      minSpend: defMin,
      title: defTitle
    };
  }

  function renderCart() {
    if (Array.isArray(cart) && cart.length > 0 && typeof dataService !== 'undefined') {
      const liveDishesList = typeof dataService.getDishes === 'function' ? dataService.getDishes() : [];
      let cartChanged = false;
      cart.forEach(item => {
        if (syncCartItemWithLiveDish(item, liveDishesList, { healImage: false })) {
          cartChanged = true;
        }
      });
      if (cartChanged) {
        saveCart();
      }
    }

    updateMenuCardSteppers();
    startDishScheduleTicker();

    const totalCount = cart.reduce((acc, i) => acc + i.quantity, 0);
    if (cartBadge) cartBadge.textContent = totalCount;
    if (cartItemsCount) cartItemsCount.textContent = `(${totalCount} item${totalCount === 1 ? '' : 's'})`;

    const floatBagBadge = document.getElementById('float-bag-badge');
    if (floatBagBadge) floatBagBadge.textContent = totalCount;

    const capsuleCartBadge = document.getElementById('capsule-cart-badge');
    if (capsuleCartBadge) {
      if (totalCount > 0) {
        capsuleCartBadge.textContent = totalCount;
        capsuleCartBadge.style.display = 'inline-flex';
      } else {
        capsuleCartBadge.style.display = 'none';
      }
    }

    const circleActionBadge = document.getElementById('circle-action-badge');
    if (circleActionBadge) {
      if (totalCount > 0) {
        circleActionBadge.textContent = totalCount;
        circleActionBadge.style.display = 'flex';
      } else {
        circleActionBadge.style.display = 'none';
      }
    }

    const subtotal = cart.reduce((acc, i) => acc + (i.price * i.quantity), 0);
    const offerBreakdown = getCartOfferBreakdown(cart, appliedPromo, dataService.getSettings());
    syncRecentlyOrderedDealUI(offerBreakdown.mainDealEligibleSubtotal, dataService.getSettings());
    if (typeof syncCornersModalCartUI === 'function') {
      syncCornersModalCartUI();
    }
    if (typeof syncCornerPageCartUI === 'function') {
      syncCornerPageCartUI();
    }

    // Empty state handling
    if (cart.length === 0) {
      // Clean up promo state on empty cart so badges/messages do not linger
      setAppliedPromo(null);
      if (btnApplyPromo) {
        btnApplyPromo.textContent = 'Apply';
        btnApplyPromo.classList.remove('applied');
      }
      if (promoStatusMsg) {
        promoStatusMsg.textContent = '';
      }

      cartItemsList.innerHTML = '';
      cartItemsList.appendChild(cartEmptyState);
      cartEmptyState.style.display = 'block';
      summarySubtotal.textContent = '₹0';
      summaryTotal.textContent = '₹0';
      const settings = dataService.getSettings();
      const minOrderVal = Number(settings.minOrderValue !== undefined ? settings.minOrderValue : (settings.minOrder !== undefined ? settings.minOrder : 0));
      const currentThreshold = Number(settings.freeDeliveryThreshold !== undefined ? settings.freeDeliveryThreshold : 250);
      summaryDelivery.textContent = '₹0';
      if (summaryDeliveryDetail) {
        summaryDeliveryDetail.style.display = 'none';
        summaryDeliveryDetail.textContent = '';
      }
      const emptyBillDelivEl = checkoutBillDelivery || document.getElementById('checkout-bill-delivery');
      if (emptyBillDelivEl) emptyBillDelivEl.textContent = '₹0';
      discountLine.style.display = 'none';
      meterFill.style.width = '0%';
      meterText.innerHTML = minOrderVal > 0
        ? `Min order <strong>₹${minOrderVal}</strong> • FREE delivery above <strong>₹${Math.round(currentThreshold)}</strong>!`
        : `FREE delivery on orders above <strong>₹${Math.round(currentThreshold)}</strong>!`;
      if (btnCheckout) {
        btnCheckout.classList.remove('disabled-min-order', 'disabled-sold-out');
        if (!btnCheckout.classList.contains('disabled-limit') && !btnCheckout.classList.contains('disabled-closed')) {
          btnCheckout.disabled = false;
        }
        if (btnCheckoutLabel && !btnCheckout.classList.contains('disabled-limit') && !btnCheckout.classList.contains('disabled-closed')) {
          btnCheckoutLabel.textContent = 'Proceed to Checkout';
        }
        if (checkoutArrowIcon && !btnCheckout.classList.contains('disabled-limit') && !btnCheckout.classList.contains('disabled-closed')) {
          checkoutArrowIcon.style.display = 'inline';
        }
      }
      updateFloatingUnlockedDealsBar(0, settings);

      if (cartPromoInput) {
        const activeCode = (settings.offerCode || 'SAVERA20').trim().toUpperCase();
        cartPromoInput.value = (settings.offerActive !== false && activeCode) ? activeCode : '';
      }
      const platformFeeRow = document.getElementById('summary-platform-fee-row');
      if (platformFeeRow) platformFeeRow.style.display = 'none';
      updateStoreStatusUI();
      return;
    }

    cartEmptyState.style.display = 'none';
    cartItemsList.innerHTML = '';

    // Calculations & Dynamic Offer Settings
    const settings = dataService.getSettings();
    const dealsEval = offerBreakdown.mainDealsEval;
    const isUnlockedDealsEnabled = Boolean(settings.unlockedDealsEnabled);
    const unlockedMinOrder = dealsEval.minSpend;
    const unlockedDiscountPct = dealsEval.discountPct;
    const isDealsUnlocked = dealsEval.isUnlocked;

    cart.forEach(item => {
      const el = document.createElement('div');
      el.className = 'cart-item';
      const safeId = escapeHtml(item.id);
      const safeName = escapeHtml(item.name);

      // Auto-heal and retrieve authentic unique dish image from dataService
      const liveDish = (typeof dataService !== 'undefined' && typeof dataService.getDishById === 'function')
        ? (dataService.getDishById(item.id) || (dataService.getDishes && dataService.getDishes().find(d => d.name === item.name)))
        : null;
      let rawImg = (liveDish && liveDish.image) ? liveDish.image : item.image;
      if (typeof sanitizeDishImageUrl === 'function') {
        rawImg = sanitizeDishImageUrl(rawImg);
      }
      const safeImage = sanitizeUrl(rawImg, '');
      if (safeImage && item.image !== safeImage) {
        item.image = safeImage;
      }
      const livePortion = (liveDish && (item.portion || item.portionKey))
        ? resolveDishPortion(liveDish, item.portion || item.portionKey, item.name || '')?.portion
        : null;
      const isSoldOut = liveDish && (liveDish.inStock === false || (livePortion && livePortion.inStock === false));
      const sched = liveDish ? getDishScheduleStatus(liveDish, new Date()) : null;
      const isScheduleUnavailable = Boolean(sched && !sched.isAvailable && !isSoldOut);

      if (isSoldOut || isScheduleUnavailable) {
        el.classList.add('cart-item-sold-out');
      }
      const safePrice = Math.round((parseFloat(item.price) || 0) * (parseInt(item.quantity) || 1));
      let priceHTML = `₹${safePrice}`;
      const itemDealState = getDishDealVisualState(item, offerBreakdown, settings);
      if (itemDealState.showDeal && itemDealState.isUnlocked && itemDealState.discountPct > 0) {
        const dealPrice = Math.max(1, Math.round(safePrice * (1 - itemDealState.discountPct / 100)));
        priceHTML = `<span class="cart-item-deal-price">₹${dealPrice}</span><span class="cart-item-strike-price">₹${safePrice}</span>`;
      }

      let statusBadge = '';
      if (isSoldOut) {
        statusBadge = ' <span class="cart-sold-out-badge" style="color: #D97706; font-size: 0.72rem; font-weight: 700; background: rgba(245, 158, 11, 0.12); border: 1px solid rgba(245, 158, 11, 0.35); padding: 1px 6px; border-radius: 4px; margin-left: 4px;">Back Soon</span>';
      } else if (isScheduleUnavailable) {
        if (sched.status === 'countdown') {
          statusBadge = ` <span class="cart-schedule-badge" style="color: #D97706; font-size: 0.72rem; font-weight: 700; background: rgba(245, 158, 11, 0.12); border: 1px solid rgba(245, 158, 11, 0.35); padding: 1px 6px; border-radius: 4px; margin-left: 4px;">Starts ${formatTime12h(liveDish.availableFrom)}</span>`;
        } else if (sched.status === 'ended_today') {
          statusBadge = ' <span class="cart-schedule-badge" style="color: #DC2626; font-size: 0.72rem; font-weight: 700; background: rgba(239, 68, 68, 0.12); border: 1px solid rgba(239, 68, 68, 0.35); padding: 1px 6px; border-radius: 4px; margin-left: 4px;">Closed Today</span>';
        } else {
          statusBadge = ` <span class="cart-schedule-badge" style="color: #64748B; font-size: 0.72rem; font-weight: 700; background: rgba(100, 116, 139, 0.12); border: 1px solid rgba(100, 116, 139, 0.35); padding: 1px 6px; border-radius: 4px; margin-left: 4px;">${sched.badgeText || 'Not Serving'}</span>`;
        }
      }

      const customParts = [];
      if (item.spice && item.spice !== 'Medium') customParts.push(escapeHtml(item.spice));
      if (item.sauce && item.sauce !== 'Mint Chutney') customParts.push(escapeHtml(item.sauce));
      const customHtml = customParts.length > 0
        ? `<div class="cart-item-custom" style="font-size: 0.74rem; color: #64748B; margin-top: 2px;">${customParts.join(' • ')}</div>`
        : '';
      const cartComboItems = normalizeComboItems(liveDish?.comboItems ?? liveDish?.combo_items ?? item.comboItems ?? item.combo_items);
      const cartComboHtml = cartComboItems.length > 0
        ? `<div class="cart-item-combo-note">🍱 ${cartComboItems.map(c => escapeHtml(c)).join(' · ')}</div>`
        : '';

      el.innerHTML = `
        <div class="cart-item-img-wrap is-img-loading">
          <img src="${safeImage}" alt="${safeName}" class="cart-item-img" loading="eager" decoding="async"/>
        </div>
        <div class="cart-item-info">
          <div class="cart-item-title">${safeName}${statusBadge}</div>
          ${customHtml}
          ${cartComboHtml}
          <div class="cart-item-price">${priceHTML}</div>
        </div>
        <div class="cart-qty-ctrl">
          <button class="qty-btn btn-minus" data-id="${safeId}">-</button>
          <span class="qty-val">${parseInt(item.quantity) || 1}</span>
          <button class="qty-btn btn-plus" data-id="${safeId}">+</button>
        </div>
        <button class="cart-item-del" data-id="${safeId}" title="Remove item">✕</button>
      `;

      // Set up skeleton loader for the cart item image
      const cartImg = el.querySelector('.cart-item-img');
      if (cartImg) setupImageSkeleton(cartImg);

      // Events for quantity buttons (keyed by item variant so customized entries act independently)
      const entryKey = getCartEntryKey(item);
      el.querySelector('.btn-minus').addEventListener('click', () => updateQuantity(item.id, -1, entryKey));
      el.querySelector('.btn-plus').addEventListener('click', () => updateQuantity(item.id, 1, entryKey));
      el.querySelector('.cart-item-del').addEventListener('click', () => removeFromCart(item.id, entryKey));

      cartItemsList.appendChild(el);
    });

    // Dynamic Offer Sync (strictly separate Main Kitchen & Corner offer bases)
    const activeCode = (settings.offerCode || 'SAVERA20').trim().toUpperCase();
    const hasStorePromoEligible = !Array.isArray(cart) || cart.length === 0
      || offerBreakdown.mainCouponEligibleSubtotal > 0
      || offerBreakdown.outsideCornerIds.some((cid) => {
        const c = offerBreakdown.cornersMap?.get(cid);
        return Boolean(c && settings.cornersCouponsMasterEnabled !== false && c.promoAllowed && !c.promoCode);
      });

    const previewCustomerCoords = getSelectedCustomerCoords();
    const cartWithCorners = cart.map(it => {
      const dish = typeof dataService.getDishById === 'function' ? dataService.getDishById(it.id) : null;
      return { ...it, cornerId: it.cornerId || dish?.cornerId || null };
    });
    const cartHasCornerItems = cartWithCorners.some(it => Boolean(it.cornerId));
    const preview = (typeof dataService.calculateCartCheckoutPreview === 'function')
      ? dataService.calculateCartCheckoutPreview({
          items: cartWithCorners,
          activePromo: appliedPromo,
          customerCoords: previewCustomerCoords
        })
      : null;

    const mainPromoEval = appliedPromo ? evaluatePromoCode(appliedPromo, offerBreakdown.mainCouponEligibleSubtotal, settings) : null;
    const mainPromoValid = Boolean(mainPromoEval && mainPromoEval.valid && offerBreakdown.mainCouponEligibleSubtotal > 0);
    const isPromoValid = Boolean(
      offerBreakdown.appliedPromo && (
        offerBreakdown.promoDiscount > 0 ||
        (mainPromoValid && mainPromoEval.freeDelivery)
      )
    );
    const promoUnlockedFreeDelivery = Boolean(mainPromoValid && mainPromoEval.freeDelivery);

    // Free delivery calculation
    const isFreeDeliveryEnabled = settings.freeDeliveryEnabled !== false;
    const freeDeliveryThreshold = (settings.freeDeliveryThreshold !== undefined && settings.freeDeliveryThreshold !== null && !isNaN(Number(settings.freeDeliveryThreshold))) ? Number(settings.freeDeliveryThreshold) : 250;
    const standardDeliveryFee = (settings.deliveryFeeStandard !== undefined && settings.deliveryFeeStandard !== null && !isNaN(Number(settings.deliveryFeeStandard))) ? Number(settings.deliveryFeeStandard) : 40;

    const thresholdUnlockedFreeDelivery = isFreeDeliveryEnabled && (freeDeliveryThreshold === 0 || (freeDeliveryThreshold > 0 && subtotal >= freeDeliveryThreshold));
    const freeDeliveryUnlocked = thresholdUnlockedFreeDelivery || promoUnlockedFreeDelivery;
    let baseDeliveryFee = preview && Number.isFinite(Number(preview.baseDeliveryFee))
      ? Math.max(0, Number(preview.baseDeliveryFee))
      : (freeDeliveryUnlocked ? 0 : Math.max(0, standardDeliveryFee));
    let extendedDistanceFee = preview && Number.isFinite(Number(preview.extendedDistanceFee))
      ? Math.max(0, Number(preview.extendedDistanceFee))
      : 0;
    let deliveryFee = preview && Number.isFinite(Number(preview.deliveryFee))
      ? Math.max(0, Number(preview.deliveryFee))
      : (baseDeliveryFee + extendedDistanceFee);
    const previewDistKm = preview?.distanceEval?.feeDistanceKm ?? preview?.distanceEval?.distanceKm ?? null;
    const previewBaseRadiusKm = preview?.distanceEval?.feeBaseRadiusKm ?? preview?.distanceEval?.baseRadiusKm ?? null;
    const previewExtraPerKmFee = preview?.distanceEval?.feeExtraPerKmFee ?? preview?.distanceEval?.extraPerKmFee ?? 0;

    // Minimum Order & Free Delivery Meter
    const minOrderValue = Number(settings.minOrderValue !== undefined ? settings.minOrderValue : (settings.minOrder !== undefined ? settings.minOrder : 0));
    const safeActiveCode = escapeHtml(mainPromoEval ? mainPromoEval.code : activeCode);

    if (minOrderValue > 0 && subtotal < minOrderValue) {
      // Step 1: Customer needs to reach Minimum Order Value first
      const neededForMin = Math.round(minOrderValue - subtotal);
      const minPct = Math.min(100, Math.max(0, Math.round((subtotal / minOrderValue) * 100)));
      meterFill.style.width = `${minPct}%`;
      meterFill.style.background = 'linear-gradient(90deg, #F59E0B, #EF4444)';
      meterText.innerHTML = `🛒 Minimum order is <strong>₹${minOrderValue}</strong>. Add <strong>₹${neededForMin}</strong> more to checkout!`;
      if (btnCheckout) btnCheckout.classList.add('disabled-min-order');
      if (btnCheckoutLabel) btnCheckoutLabel.textContent = `Min Order ₹${minOrderValue} (Add ₹${neededForMin})`;
    } else {
      // Step 2: Minimum order satisfied! Enable checkout and show delivery progress
      if (btnCheckout) btnCheckout.classList.remove('disabled-min-order');
      if (btnCheckoutLabel && !btnCheckout.classList.contains('disabled-limit')) {
        btnCheckoutLabel.textContent = 'Proceed to Checkout';
      }

      if (offerBreakdown.orderScope === 'outside_only') {
        if (deliveryFee <= 0) {
          meterFill.style.width = '100%';
          meterFill.style.background = '#10B981';
          meterText.innerHTML = '🎉 <strong>FREE Partner Corner Delivery</strong> on this order!';
        } else if (extendedDistanceFee > 0 && baseDeliveryFee === 0) {
          meterFill.style.width = '100%';
          meterFill.style.background = '#F59E0B';
          meterText.innerHTML = `🛵 Corner base free • Extended distance fee: <strong>₹${Math.round(extendedDistanceFee)}</strong>`;
        } else {
          meterFill.style.width = '100%';
          meterFill.style.background = 'var(--brand-primary)';
          meterText.innerHTML = `Corner delivery fee: <strong>₹${Math.round(deliveryFee)}</strong>`;
        }
      } else if (isFreeDeliveryEnabled && freeDeliveryThreshold === 0) {
        meterFill.style.width = '100%';
        meterFill.style.background = extendedDistanceFee > 0 ? '#F59E0B' : '#10B981';
        meterText.innerHTML = extendedDistanceFee > 0
          ? `🎉 Base delivery FREE! Extended distance (${previewDistKm} km): <strong>₹${Math.round(extendedDistanceFee)}</strong>`
          : '🎉 <strong>FREE Priority Delivery</strong> on ALL orders!';
      } else if (isFreeDeliveryEnabled && freeDeliveryThreshold > 0) {
        const remainingForFree = freeDeliveryThreshold - subtotal;
        if (freeDeliveryUnlocked) {
          meterFill.style.width = '100%';
          meterFill.style.background = extendedDistanceFee > 0 ? '#F59E0B' : '#10B981';
          if (extendedDistanceFee > 0) {
            meterText.innerHTML = `🎉 Base delivery FREE! Extended distance (${previewDistKm} km): <strong>₹${Math.round(extendedDistanceFee)}</strong>`;
          } else if (promoUnlockedFreeDelivery && !thresholdUnlockedFreeDelivery) {
            meterText.innerHTML = `🎉 Coupon <strong>${safeActiveCode}</strong> unlocked <strong>FREE Priority Delivery</strong>!`;
          } else {
            meterText.innerHTML = `🎉 You unlocked <strong>FREE Priority Delivery</strong> (Orders over ₹${Math.round(freeDeliveryThreshold)})!`;
          }
        } else {
          const pct = Math.min(100, Math.max(0, Math.round((subtotal / freeDeliveryThreshold) * 100)));
          meterFill.style.width = `${pct}%`;
          meterFill.style.background = 'var(--brand-primary)';
          meterText.innerHTML = `Add <strong>₹${Math.round(remainingForFree)}</strong> more for <strong>FREE Base Delivery</strong>${extendedDistanceFee > 0 ? ` (+₹${Math.round(extendedDistanceFee)} ext. dist)` : ''}!`;
        }
      } else if (promoUnlockedFreeDelivery) {
        meterFill.style.width = '100%';
        meterFill.style.background = extendedDistanceFee > 0 ? '#F59E0B' : '#10B981';
        meterText.innerHTML = extendedDistanceFee > 0
          ? `🎉 Base delivery FREE via <strong>${safeActiveCode}</strong>! Extended distance: <strong>₹${Math.round(extendedDistanceFee)}</strong>`
          : `🎉 Coupon <strong>${safeActiveCode}</strong> unlocked <strong>FREE Priority Delivery</strong>!`;
      } else {
        meterFill.style.width = '100%';
        meterFill.style.background = '#10B981';
        meterText.textContent = '✓ Minimum Order Reached';
      }
    }

    // Separate-base Deal & Promo Breakdown Calculation
    const unlockedDealDiscount = offerBreakdown.dealDiscount;
    let discount = offerBreakdown.discount;
    const discountLabels = [];
    if (offerBreakdown.mainDealDiscount > 0) {
      const dealTitle = (dealsEval.title || settings.unlockedDealsTitle || 'Wholesale Deal').trim();
      discountLabels.push(`${dealTitle} -${unlockedDiscountPct}%`);
    }
    for (const cDeal of Object.values(offerBreakdown.cornerDeals || {})) {
      if (cDeal && cDeal.discount > 0) {
        discountLabels.push(cDeal.label);
      }
    }
    if (offerBreakdown.promoDiscount > 0 && offerBreakdown.appliedPromo) {
      if (offerBreakdown.mainPromoDiscount > 0 && offerBreakdown.cornerPromoDiscountTotal > 0) {
        discountLabels.push(`${offerBreakdown.appliedPromo} (₹${offerBreakdown.mainPromoDiscount} Main + ₹${offerBreakdown.cornerPromoDiscountTotal} Corner)`);
      } else if (offerBreakdown.cornerPromoDiscountTotal > 0 && offerBreakdown.mainPromoDiscount === 0) {
        discountLabels.push(`${offerBreakdown.appliedPromo} (Corner)`);
      } else if (mainPromoEval?.discTag) {
        discountLabels.push(`${offerBreakdown.appliedPromo} (${mainPromoEval.discTag})`);
      } else {
        discountLabels.push(offerBreakdown.appliedPromo);
      }
    }

    if (discount > 0) {
      discount = Math.min(subtotal, discount);
      discountLine.style.display = 'flex';
      summaryDiscount.textContent = `-₹${Math.round(discount)}`;
      const discountLabel = document.getElementById('summary-discount-label');
      if (discountLabel) {
        discountLabel.textContent = discountLabels.length > 0
          ? `Discount (${discountLabels.join(' + ')})`
          : 'Discount';
      }
    } else {
      discountLine.style.display = 'none';
    }

    // Auto-prefill active offer code only when the basket contains eligible Main/store-promo items
    if (cartPromoInput) {
      const isOfferActive = settings.offerActive !== false;
      const curInputVal = cartPromoInput.value.trim().toUpperCase();
      if (hasStorePromoEligible && isOfferActive && activeCode) {
        if (!appliedPromo && (!curInputVal || curInputVal === (lastAutoPrefilledPromoCode || activeCode))) {
          cartPromoInput.value = activeCode;
          lastAutoPrefilledPromoCode = activeCode;
        }
      } else if (!hasStorePromoEligible && !appliedPromo && curInputVal === (lastAutoPrefilledPromoCode || activeCode)) {
        cartPromoInput.value = '';
        lastAutoPrefilledPromoCode = null;
      }
    }

    if (btnApplyPromo) {
      if (appliedPromo && isPromoValid) {
        btnApplyPromo.textContent = 'Applied ✓';
        btnApplyPromo.classList.add('applied');
      } else {
        btnApplyPromo.textContent = 'Apply';
        btnApplyPromo.classList.remove('applied');
      }
    }

    // Dynamic warning or status in promo message area separated by outlet offer base
    if (promoStatusMsg) {
      if (isPromoValid && offerBreakdown.appliedPromo) {
        promoStatusMsg.style.color = '#059669';
        const discText = offerBreakdown.mainPromoDiscount > 0 && offerBreakdown.cornerPromoDiscountTotal > 0
          ? `₹${offerBreakdown.promoDiscount} OFF (₹${offerBreakdown.mainPromoDiscount} Main + ₹${offerBreakdown.cornerPromoDiscountTotal} Corner)`
          : (offerBreakdown.cornerPromoDiscountTotal > 0 && offerBreakdown.mainPromoDiscount === 0
              ? `₹${offerBreakdown.promoDiscount} OFF on Corner items`
              : `${mainPromoEval ? mainPromoEval.discTag : `₹${offerBreakdown.promoDiscount} OFF`}${promoUnlockedFreeDelivery ? ' + Free Delivery!' : ''}`);
        promoStatusMsg.innerHTML = `✓ Coupon <strong>${escapeHtml(offerBreakdown.appliedPromo)}</strong> applied: ${discText}`;
      } else if (appliedPromo && mainPromoEval && !mainPromoEval.meetsMinOrder && offerBreakdown.orderScope !== 'outside_only') {
        const needed = Math.max(1, Math.round(mainPromoEval.minOrder - offerBreakdown.mainCouponEligibleSubtotal));
        promoStatusMsg.style.color = '#DC2626';
        promoStatusMsg.innerHTML = offerBreakdown.hasOutsideCorners
          ? `⚠️ Coupon <strong>${escapeHtml(mainPromoEval.code)}</strong> requires ₹${Math.round(mainPromoEval.minOrder)} of Main Kitchen items (partner corners have separate offers). Add <strong>₹${needed}</strong> more from Main Kitchen!`
          : `⚠️ Coupon <strong>${escapeHtml(mainPromoEval.code)}</strong> requires minimum order of ₹${Math.round(mainPromoEval.minOrder)}. Add <strong>₹${needed}</strong> more to apply!`;
      } else if (appliedPromo && offerBreakdown.orderScope === 'outside_only') {
        promoStatusMsg.style.color = '#B45309';
        promoStatusMsg.textContent = 'ℹ️ Main store promo does not apply to these partner corner items (each corner uses separate offers).';
      } else if (!appliedPromo) {
        promoStatusMsg.textContent = '';
      }
    }

    // Packaging / Platform Fee
    let platformFee = Number(settings.platformFee || 0);
    let cornerPreviewTotal = null;
    if (cartHasCornerItems && preview && typeof preview === 'object') {
      if (Number.isFinite(Number(preview.discount))) discount = Math.min(subtotal, Math.max(0, Number(preview.discount)));
      if (Number.isFinite(Number(preview.baseDeliveryFee))) baseDeliveryFee = Math.max(0, Number(preview.baseDeliveryFee));
      if (Number.isFinite(Number(preview.extendedDistanceFee))) extendedDistanceFee = Math.max(0, Number(preview.extendedDistanceFee));
      if (Number.isFinite(Number(preview.deliveryFee))) deliveryFee = Math.max(0, Number(preview.deliveryFee));
      if (Number.isFinite(Number(preview.platformFee))) platformFee = Math.max(0, Number(preview.platformFee));
      const pTotal = Number.isFinite(Number(preview.grandTotal)) ? Number(preview.grandTotal) : Number(preview.total);
      if (Number.isFinite(pTotal)) cornerPreviewTotal = pTotal;
    }

    const platformFeeRow = document.getElementById('summary-platform-fee-row');
    const summaryPlatformFee = document.getElementById('summary-platform-fee');
    if (platformFeeRow) {
      if (platformFee > 0) {
        platformFeeRow.style.display = 'flex';
        if (summaryPlatformFee) summaryPlatformFee.textContent = `₹${Math.round(platformFee)}`;
      } else {
        platformFeeRow.style.display = 'none';
      }
    }

    const total = cornerPreviewTotal !== null
      ? Math.max(0, cornerPreviewTotal)
      : Math.max(0, subtotal - discount + deliveryFee + platformFee);

    summarySubtotal.textContent = `₹${Math.round(subtotal)}`;
    summaryDelivery.textContent = deliveryFee === 0 ? 'FREE' : `₹${Math.round(deliveryFee)}`;
    if (summaryDeliveryDetail) {
      if (extendedDistanceFee > 0 && previewDistKm !== null && previewBaseRadiusKm !== null) {
        const extraDistRounded = Math.max(0.1, Math.round((previewDistKm - previewBaseRadiusKm) * 10) / 10);
        summaryDeliveryDetail.style.display = 'inline';
        summaryDeliveryDetail.textContent = baseDeliveryFee > 0
          ? `(₹${Math.round(baseDeliveryFee)} base + ₹${Math.round(extendedDistanceFee)} for ${extraDistRounded} km)`
          : `(${extraDistRounded} km ext. @ ₹${previewExtraPerKmFee}/km)`;
      } else {
        summaryDeliveryDetail.style.display = 'none';
        summaryDeliveryDetail.textContent = '';
      }
    }
    summaryTotal.textContent = `₹${Math.round(total)}`;
    const billTotalEl = document.getElementById('checkout-bill-total');
    if (billTotalEl && summaryTotal) {
      billTotalEl.textContent = summaryTotal.textContent || '₹0';
    }
    const billDelivEl = checkoutBillDelivery || document.getElementById('checkout-bill-delivery');
    if (billDelivEl) {
      if (deliveryFee === 0) {
        billDelivEl.textContent = 'FREE';
      } else if (extendedDistanceFee > 0 && baseDeliveryFee > 0) {
        billDelivEl.textContent = `₹${Math.round(deliveryFee)} (₹${Math.round(baseDeliveryFee)} + ₹${Math.round(extendedDistanceFee)} ext.)`;
      } else if (extendedDistanceFee > 0) {
        billDelivEl.textContent = `₹${Math.round(deliveryFee)} (Extended Distance)`;
      } else {
        billDelivEl.textContent = `₹${Math.round(deliveryFee)}`;
      }
    }

    // Check if any cart item is currently marked Sold Out or Schedule-Unavailable
    const allDishes = (typeof dataService !== 'undefined' && typeof dataService.getDishes === 'function') ? dataService.getDishes() : [];
    const soldOutItem = cart.find(item => {
      const dish = allDishes.find(d => d.id === item.id || d.name === item.name);
      return dish && dish.inStock === false;
    });

    const unavailableScheduledItem = !soldOutItem ? cart.find(item => {
      const dish = allDishes.find(d => d.id === item.id || d.name === item.name);
      if (!dish || dish.inStock === false) return false;
      const sched = getDishScheduleStatus(dish, new Date());
      return !sched.isAvailable;
    }) : null;

    if (soldOutItem) {
      if (btnCheckout) {
        btnCheckout.classList.add('disabled-sold-out');
        btnCheckout.disabled = true;
      }
      if (btnCheckoutLabel) {
        btnCheckoutLabel.textContent = `⏳ "${soldOutItem.name}" Back Soon`;
      }
    } else if (unavailableScheduledItem) {
      if (btnCheckout) {
        btnCheckout.classList.add('disabled-sold-out');
        btnCheckout.disabled = true;
      }
      if (btnCheckoutLabel) {
        const dish = allDishes.find(d => d.id === unavailableScheduledItem.id || d.name === unavailableScheduledItem.name);
        const sched = dish ? getDishScheduleStatus(dish, new Date()) : null;
        if (sched && sched.status === 'countdown') {
          btnCheckoutLabel.textContent = `⏳ "${unavailableScheduledItem.name}" Starts at ${formatTime12h(dish.availableFrom)}`;
        } else if (sched && sched.status === 'ended_today') {
          btnCheckoutLabel.textContent = `⏳ "${unavailableScheduledItem.name}" Closed Today`;
        } else {
          btnCheckoutLabel.textContent = `⏳ "${unavailableScheduledItem.name}" Not Serving Now`;
        }
      }
    } else {
      if (btnCheckout) {
        btnCheckout.classList.remove('disabled-sold-out');
        if (!btnCheckout.classList.contains('disabled-limit') && !btnCheckout.classList.contains('disabled-closed')) {
          btnCheckout.disabled = false;
        }
      }
    }

    renderCartAddresses();
    renderCartOrderLimitUI();
    updateLiveOrderTrackPulse();
    updateFloatingUnlockedDealsBar(subtotal, settings, offerBreakdown);
    updateStoreStatusUI();
  }

  // Delegated click handler on #menu-section (handles all 40+ dishes with 1 listener)
  function attachAddToCartListeners() {
    // Kept for backward compatibility - delegated listener handles clicks
  }

  // ==========================================
  // DISH DETAILS DATABASE & INTERACTIVE MODAL
  // ==========================================
  function getEnrichedDishDetail(idOrDish) {
    const dish = (typeof idOrDish === 'object' && idOrDish !== null)
      ? idOrDish
      : (dataService.getDishById(idOrDish) || dataService.getDishes().find(d => d.id === idOrDish));

    if (!dish) return null;

    const resolved = resolveDishDetailPresentation(dish);

    return {
      ...dish,
      rating: dish.rating || '5.0 (200+ reviews)',
      badge: dish.badge || (dish.inStock === false ? 'Back Soon' : ''),
      category: dish.categoryName || dish.category,
      time: dish.time || '10 - 12 mins',
      calories: resolved.calories,
      diet: dish.diet || 'Fresh Daily',
      desc: dish.desc || `${dish.name} prepared fresh in our kitchen with authentic flavours.`,
      showSpice: resolved.showSpice,
      spiceLabel: resolved.spiceLabel,
      spices: resolved.spices,
      showSauce: resolved.showSauce,
      sauceLabel: resolved.sauceLabel,
      sauces: resolved.sauces,
      showIngredients: resolved.showIngredients,
      ingredients: resolved.ingredients
    };
  }

  const DISH_DETAILS = new Proxy({}, {
    get: (_, prop) => getEnrichedDishDetail(prop)
  });

  // Food Detail Sheet DOM Elements
  const foodDetailBackdrop = document.getElementById('food-detail-backdrop');
  const foodModalBody = document.getElementById('food-detail-body') || document.querySelector('#food-detail-sheet .food-modal-body');
  const foodModalClose = document.getElementById('food-modal-close');
  const foodModalFavBtn = document.getElementById('food-modal-fav-btn');
  const foodDetailImg = document.getElementById('food-detail-img');
  const foodDetailBadge = document.getElementById('food-detail-badge');
  const foodDetailRating = document.getElementById('food-detail-rating');
  const foodDetailCat = document.getElementById('food-detail-cat');
  const foodDetailTitle = document.getElementById('food-detail-title');
  const foodDetailPrice = document.getElementById('food-detail-price');
  const foodDetailDesc = document.getElementById('food-detail-desc');
  const foodDetailComboBox = document.getElementById('food-detail-combo-box');
  const foodDetailComboTitle = document.getElementById('food-detail-combo-title');
  const foodDetailComboChips = document.getElementById('food-detail-combo-chips');
  const foodDetailTime = document.getElementById('food-detail-time');
  const foodDetailCals = document.getElementById('food-detail-cals');
  const foodDetailDiet = document.getElementById('food-detail-diet');
  const foodDetailIngredientsWrap = document.getElementById('food-detail-ingredients-wrap');
  const foodDetailIngredients = document.getElementById('food-detail-ingredients');
  const modalQtyMinus = document.getElementById('modal-qty-minus');
  const modalQtyPlus = document.getElementById('modal-qty-plus');
  const modalQtyText = document.getElementById('modal-qty-text');
  const modalSubmitPrice = document.getElementById('modal-submit-price');
  const btnModalAddCart = document.getElementById('btn-modal-add-cart');
  const portionPillsWrap = document.getElementById('detail-portion-group-wrap');
  const portionPillsGroup = document.getElementById('detail-portion-group');
  const spicePillsWrap = document.getElementById('detail-spice-group-wrap');
  const spiceGroupLabel = document.getElementById('detail-spice-label');
  const spicePillsGroup = document.getElementById('detail-spice-group');
  const saucePillsWrap = document.getElementById('detail-sauce-group-wrap');
  const sauceGroupLabel = document.getElementById('detail-sauce-label');
  const saucePillsGroup = document.getElementById('detail-sauce-group');

  let activeDetailItem = null;
  let activeDetailQty = 1;
  let activeDetailPortion = null;

  function getActiveDetailPortionObj() {
    if (!activeDetailItem) return null;
    const sel = resolveDishPortion(activeDetailItem, activeDetailPortion || '', '', { preferInStock: !activeDetailPortion });
    return sel?.portion || null;
  }

  function getDishClosedCornerInfo(dish) {
    const cid = dish?.cornerId || dish?.corner_id || null;
    if (!cid || typeof dataService === 'undefined' || typeof dataService.getCornerById !== 'function') return null;
    const corner = dataService.getCornerById(cid);
    if (!corner) return null;
    const isCornerClosed = corner.isOpenByCorner === false || corner.isOpen === false;
    if (corner.isEnabledByKitchen === false || (corner.cornerType !== 'personal' && isCornerClosed)) {
      return corner;
    }
    return null;
  }

  function updateModalSubmitPrice() {
    if (!activeDetailItem) return;
    const portionObj = getActiveDetailPortionObj();
    const isOut = activeDetailItem.inStock === false || (portionObj && portionObj.inStock === false);
    const closedCorner = getDishClosedCornerInfo(activeDetailItem);
    const unitPrice = portionObj ? Number(portionObj.price) : Number(activeDetailItem.price || 0);
    const total = unitPrice * activeDetailQty;
    if (modalSubmitPrice) modalSubmitPrice.textContent = `₹${Math.round(total)}`;
    if (modalQtyText) modalQtyText.textContent = activeDetailQty;

    const sched = getDishScheduleStatus(activeDetailItem, new Date());
    if (btnModalAddCart) {
      let stateKey = '';
      let targetHtml = '';
      let targetDisabled = false;
      let targetOpacity = '';
      let targetCursor = '';

      if (isOut) {
        stateKey = 'out';
        targetDisabled = true;
        targetHtml = `<span>⏳ Back Soon</span>`;
        targetOpacity = '0.65';
        targetCursor = 'not-allowed';
      } else if (closedCorner) {
        stateKey = `corner_closed_${closedCorner.id}`;
        targetDisabled = true;
        targetHtml = `<span>⏳ ${escapeHtml(closedCorner.name || 'Corner')} Closed</span>`;
        targetOpacity = '0.65';
        targetCursor = 'not-allowed';
      } else if (!sched.isAvailable) {
        targetDisabled = true;
        targetOpacity = '0.75';
        targetCursor = 'not-allowed';
        if (sched.status === 'countdown') {
          stateKey = `countdown_${sched.countdownText}`;
          targetHtml = `<span><i class="fa-solid fa-clock"></i> ${sched.countdownText}</span>`;
        } else if (sched.status === 'day_inactive') {
          stateKey = `day_inactive_${sched.message}`;
          targetHtml = `<span><i class="fa-regular fa-calendar-day"></i> ${sched.message}</span>`;
        } else if (sched.status === 'ended_today') {
          stateKey = 'ended_today';
          targetHtml = `<span><i class="fa-solid fa-moon"></i> Service Ended Today</span>`;
        } else {
          stateKey = `unavailable_${sched.message}`;
          targetHtml = `<span>${sched.message || 'Unavailable'}</span>`;
        }
      } else {
        stateKey = `available_${total}`;
        targetDisabled = false;
        targetHtml = `<span>Add to Basket</span> <span class="submit-separator">•</span> <span id="modal-submit-price">₹${Math.round(total)}</span>`;
      }

      if (btnModalAddCart.dataset.stateKey !== stateKey) {
        btnModalAddCart.dataset.stateKey = stateKey;
        btnModalAddCart.disabled = targetDisabled;
        btnModalAddCart.innerHTML = targetHtml;
        btnModalAddCart.style.opacity = targetOpacity;
        btnModalAddCart.style.cursor = targetCursor;
      }
    }
  }

  function getSelectedCustomerCoords() {
    try {
      const addrs = typeof getCurrentAddresses === 'function' ? (getCurrentAddresses() || []) : [];
      const selAddr = (typeof selectedAddressId !== 'undefined' && selectedAddressId
        ? addrs.find(a => a && a.id === selectedAddressId)
        : null)
        || addrs.find(a => a && a.isDefault)
        || addrs[0]
        || null;
      if (selAddr && selAddr.lat !== undefined && selAddr.lng !== undefined) {
        const lat = Number(selAddr.lat);
        const lng = Number(selAddr.lng);
        if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
          return { lat, lng };
        }
      }
    } catch {}
    return null;
  }

  function resolveDishOutletOfferContext(dishOrItem, cornersMapOverride = null) {
    const liveDish = (dishOrItem?.id && typeof dataService !== 'undefined' && typeof dataService.getDishById === 'function')
      ? dataService.getDishById(dishOrItem.id)
      : null;
    const rawCornerId = dishOrItem?.cornerId || dishOrItem?.corner_id || liveDish?.cornerId || liveDish?.corner_id || null;
    const normalizedCornerId = rawCornerId ? String(rawCornerId).trim().toLowerCase() : null;
    if (!normalizedCornerId) {
      return { offerScope: 'main', cornerId: null, corner: null };
    }
    const cMap = cornersMapOverride instanceof Map
      ? cornersMapOverride
      : ((typeof dataService !== 'undefined' && typeof dataService.getCornersMap === 'function')
          ? dataService.getCornersMap()
          : new Map());
    const corner = cMap.get(normalizedCornerId) || null;
    if (!corner) {
      return { offerScope: 'outside', cornerId: normalizedCornerId, corner: null };
    }
    const cType = corner.cornerType || corner.corner_type || 'outside';
    if (cType === 'personal') {
      const offersOn = corner.offersEnabled !== undefined
        ? corner.offersEnabled !== false
        : corner.offers_enabled !== false;
      return {
        offerScope: offersOn ? 'main' : 'excluded',
        cornerId: corner.id,
        corner
      };
    }
    return {
      offerScope: 'outside',
      cornerId: corner.id,
      corner
    };
  }

  function getCartOfferBreakdown(cartItems = cart, promoCode = appliedPromo, settings = dataService.getSettings()) {
    const list = Array.isArray(cartItems) ? cartItems : [];
    const cornersMap = (typeof dataService !== 'undefined' && typeof dataService.getCornersMap === 'function')
      ? dataService.getCornersMap()
      : new Map();
    const enrichedItems = list.map((it) => {
      const ctx = resolveDishOutletOfferContext(it, cornersMap);
      return {
        id: it.id,
        name: it.name,
        price: Number(it.price) || 0,
        quantity: Math.max(1, Number(it.quantity) || 1),
        ...(ctx.cornerId ? { cornerId: ctx.cornerId } : {})
      };
    });

    let mainDealEligibleSubtotal = 0;
    let mainCouponEligibleSubtotal = 0;
    let mainRawSubtotal = 0;
    const outsideSubtotalsMap = {};
    for (const it of enrichedItems) {
      const lineSub = it.price * it.quantity;
      const ctx = resolveDishOutletOfferContext(it, cornersMap);
      if (ctx.offerScope === 'main') {
        mainDealEligibleSubtotal += lineSub;
        mainCouponEligibleSubtotal += lineSub;
        mainRawSubtotal += lineSub;
      } else if (ctx.offerScope === 'excluded') {
        if (ctx.corner && (ctx.corner.cornerType || ctx.corner.corner_type) === 'personal') {
          mainRawSubtotal += lineSub;
        }
      } else if (ctx.cornerId) {
        outsideSubtotalsMap[ctx.cornerId] = (outsideSubtotalsMap[ctx.cornerId] || 0) + lineSub;
      }
    }

    const preview = (typeof dataService !== 'undefined' && typeof dataService.calculateCartCheckoutPreview === 'function')
      ? dataService.calculateCartCheckoutPreview({
          items: enrichedItems,
          activePromo: promoCode || null,
          customerCoords: getSelectedCustomerCoords()
        })
      : null;

    const effectiveMainDealBase = preview && typeof preview.mainDealEligibleSubtotal === 'number'
      ? preview.mainDealEligibleSubtotal
      : mainDealEligibleSubtotal;
    const effectiveMainCouponBase = preview && typeof preview.mainCouponEligibleSubtotal === 'number'
      ? preview.mainCouponEligibleSubtotal
      : mainCouponEligibleSubtotal;
    const outsideSubtotals = (preview && preview.outsideSubtotals && typeof preview.outsideSubtotals === 'object')
      ? preview.outsideSubtotals
      : outsideSubtotalsMap;
    const subtotal = preview && typeof preview.subtotal === 'number'
      ? preview.subtotal
      : enrichedItems.reduce((acc, it) => acc + (it.price * it.quantity), 0);

    const mainDealsEval = evaluateUnlockedDeals(effectiveMainDealBase, settings);
    const outsideCornerIds = Object.keys(outsideSubtotals);
    const hasOutsideCorners = preview?.routing ? Boolean(preview.routing.hasOutsideCorners) : outsideCornerIds.length > 0;
    const hasMainOrPersonalItems = preview?.routing ? Boolean(preview.routing.hasMainOrPersonalItems) : (mainRawSubtotal > 0 || effectiveMainDealBase > 0 || !hasOutsideCorners);

    return {
      subtotal,
      mainDealEligibleSubtotal: effectiveMainDealBase,
      mainCouponEligibleSubtotal: effectiveMainCouponBase,
      outsideSubtotals,
      outsideCornerIds,
      hasOutsideCorners,
      hasMainOrPersonalItems,
      orderScope: preview?.routing?.orderScope || (hasOutsideCorners && hasMainOrPersonalItems ? 'mixed' : (hasOutsideCorners ? 'outside_only' : 'main_only')),
      mainDealsEval,
      mainDealDiscount: preview && typeof preview.mainDealDiscount === 'number' ? preview.mainDealDiscount : mainDealsEval.discount,
      cornerDealDiscountTotal: Number(preview?.cornerDealDiscountTotal || 0),
      cornerDeals: preview?.cornerDeals || {},
      dealDiscount: preview && typeof preview.dealDiscount === 'number' ? preview.dealDiscount : mainDealsEval.discount,
      mainPromoDiscount: Number(preview?.mainPromoDiscount || 0),
      cornerPromoDiscountTotal: Number(preview?.cornerPromoDiscountTotal || 0),
      promoDiscount: Number(preview?.promoDiscount || 0),
      discount: preview && typeof preview.discount === 'number' ? preview.discount : mainDealsEval.discount,
      appliedPromo: preview?.appliedPromo || null,
      appliedDeal: preview?.appliedDeal || mainDealsEval.appliedDeal || null,
      mainAppliedDeal: preview?.mainAppliedDeal || (mainDealsEval.isUnlocked ? mainDealsEval.appliedDeal : null),
      deliveryFee: preview && typeof preview.deliveryFee === 'number' ? preview.deliveryFee : 0,
      baseDeliveryFee: preview && typeof preview.baseDeliveryFee === 'number' ? preview.baseDeliveryFee : 0,
      extendedDistanceFee: preview && typeof preview.extendedDistanceFee === 'number' ? preview.extendedDistanceFee : 0,
      distanceEval: preview?.distanceEval || null,
      routing: preview?.routing || {
        orderScope: hasOutsideCorners && hasMainOrPersonalItems ? 'mixed' : (hasOutsideCorners ? 'outside_only' : 'main_only'),
        hasOutsideCorners,
        hasMainOrPersonalItems
      },
      cornerAccounting: preview?.cornerAccounting || {},
      cornersMap
    };
  }

  function getDishDealVisualState(dishOrItem, breakdown = null, settings = dataService.getSettings()) {
    const offerBreakdown = breakdown || getCartOfferBreakdown(cart, appliedPromo, settings);
    const ctx = resolveDishOutletOfferContext(dishOrItem, offerBreakdown.cornersMap);
    if (ctx.offerScope === 'excluded') {
      return { showDeal: false, isUnlocked: false, discountPct: 0, minOrder: 0, outletScope: 'excluded', cornerId: ctx.cornerId };
    }
    if (ctx.offerScope === 'outside') {
      const c = ctx.corner;
      const dynamicMasterOn = settings?.cornersDynamicPricingMasterEnabled !== false;
      if (!c || !dynamicMasterOn || !c.dynamicPricingEnabled) {
        return { showDeal: false, isUnlocked: false, discountPct: 0, minOrder: 0, outletScope: 'outside', cornerId: ctx.cornerId };
      }
      const cSub = Number(offerBreakdown.outsideSubtotals?.[c.id] || 0);
      const cMin = (c.dynamicPricingMinOrder !== null && c.dynamicPricingMinOrder !== undefined)
        ? Math.max(10, Number(c.dynamicPricingMinOrder))
        : (Number(settings?.unlockedDealsMinOrder) || 299);
      const cPct = (c.dynamicPricingDiscountPct !== null && c.dynamicPricingDiscountPct !== undefined)
        ? Math.min(50, Math.max(1, Number(c.dynamicPricingDiscountPct)))
        : Math.min(50, Math.max(1, Number(settings?.unlockedDealsDiscountPct) || 15));
      return {
        showDeal: true,
        isUnlocked: cSub >= cMin && cSub > 0,
        discountPct: cPct,
        minOrder: cMin,
        title: `${c.name} ${cPct}% Deal`,
        outletScope: 'outside',
        cornerId: c.id
      };
    }
    if (!settings?.unlockedDealsEnabled) {
      return { showDeal: false, isUnlocked: false, discountPct: 0, minOrder: 0, outletScope: 'main', cornerId: ctx.cornerId };
    }
    const dealsEval = offerBreakdown.mainDealsEval || evaluateUnlockedDeals(offerBreakdown.mainDealEligibleSubtotal || 0, settings);
    const discountPct = Number(dealsEval.discountPct || settings.unlockedDealsDiscountPct || 15);
    const minOrder = Number(dealsEval.minSpend || settings.unlockedDealsMinOrder || 299);
    return {
      showDeal: true,
      isUnlocked: Boolean(dealsEval.isUnlocked),
      discountPct,
      minOrder,
      title: dealsEval.title || settings.unlockedDealsTitle || 'Wholesale Deal',
      outletScope: 'main',
      cornerId: ctx.cornerId
    };
  }

  function renderFoodDetailPriceHtml(dish, liveSettings = dataService.getSettings(), portionKeyOverride = activeDetailPortion) {
    if (!foodDetailPrice || !dish) return;
    const portionSel = resolveDishPortion(dish, portionKeyOverride || '', '', { preferInStock: !portionKeyOverride });
    const activePortion = portionSel?.portion || null;
    const basePrice = activePortion ? Number(activePortion.price) : Number(dish.price);
    const origPrice = activePortion ? (activePortion.originalPrice ? Number(activePortion.originalPrice) : 0) : (dish.originalPrice ? Number(dish.originalPrice) : 0);
    const offerBreakdown = getCartOfferBreakdown(cart, appliedPromo, liveSettings);
    const dealState = getDishDealVisualState(dish, offerBreakdown, liveSettings);
    if (dealState.showDeal) {
      const lockIcon = dealState.isUnlocked ? 'fa-lock-open' : 'fa-lock';
      const discountPct = Math.min(50, Math.max(1, Number(dealState.discountPct) || 15));
      const dealPrice = Math.max(1, Math.round(basePrice * (1 - discountPct / 100)));
      foodDetailPrice.innerHTML = `<span class="meta-deal-price" title="Unlock on orders ₹${dealState.minOrder}+"><i class="fa-solid ${lockIcon}" style="font-size:0.75em; margin-right:3px;"></i>₹${dealPrice}</span> <span class="meta-strike-price" style="text-decoration: line-through; opacity: 0.6; font-size: 0.85em; margin-left: 6px;">₹${Math.round(basePrice)}</span>`;
    } else if (origPrice && origPrice > basePrice) {
      foodDetailPrice.innerHTML = `₹${Math.round(basePrice)} <span class="meta-strike-price" style="text-decoration: line-through; opacity: 0.6; font-size: 0.85em; margin-left: 6px;">₹${Math.round(origPrice)}</span>`;
    } else {
      foodDetailPrice.textContent = `₹${Math.round(basePrice)}`;
    }
  }

  function openFoodDetail(dish, preferredPortion = '') {
    activeDetailItem = dish;
    activeDetailQty = 1;
    const portionSel = resolveDishPortion(dish, preferredPortion || '', '', { preferInStock: true });
    activeDetailPortion = portionSel?.portion ? portionSel.portion.key : null;

    if (portionPillsWrap && portionPillsGroup) {
      if (portionSel?.variants?.enabled) {
        portionPillsWrap.style.display = '';
        portionPillsGroup.innerHTML = portionSel.variants.portions.map(p => {
          const isAct = p.key === activeDetailPortion;
          const isPortionOut = p.inStock === false;
          return `<button type="button" class="custom-choice-pill ${isAct ? 'active' : ''} ${isPortionOut ? 'is-portion-sold-out' : ''}" data-portion="${escapeHtml(p.key)}" ${isPortionOut ? 'disabled aria-disabled="true"' : ''}>${escapeHtml(p.label)} • ₹${Math.round(p.price)}${isPortionOut ? ' (Out)' : ''}</button>`;
        }).join('');

        portionPillsGroup.querySelectorAll('.custom-choice-pill').forEach(pill => {
          pill.addEventListener('click', () => {
            if (pill.disabled) return;
            const nextKey = pill.getAttribute('data-portion');
            if (!nextKey) return;
            activeDetailPortion = nextKey;
            portionPillsGroup.querySelectorAll('.custom-choice-pill').forEach(p => p.classList.toggle('active', p === pill));
            const liveSettings = (typeof dataService !== 'undefined' && dataService.getSettings) ? dataService.getSettings() : {};
            renderFoodDetailPriceHtml(activeDetailItem, liveSettings, activeDetailPortion);
            updateModalSubmitPrice();
          });
        });
      } else {
        portionPillsWrap.style.display = 'none';
        portionPillsGroup.innerHTML = '';
      }
    }

    if (foodDetailImg) {
      const modalHero = foodDetailImg.closest('.food-modal-hero');
      foodDetailImg.classList.remove('img-is-ready');
      if (modalHero) {
        modalHero.classList.remove('is-img-loaded');
        modalHero.classList.add('is-img-loading');
      }
      foodDetailImg.src = dish.image;
      foodDetailImg.alt = dish.name;
      setupImageSkeleton(foodDetailImg);
    }
    if (foodDetailTitle) foodDetailTitle.textContent = dish.name;
    if (foodDetailPrice) {
      const liveSettings = (typeof dataService !== 'undefined' && dataService.getSettings) ? dataService.getSettings() : {};
      renderFoodDetailPriceHtml(dish, liveSettings, activeDetailPortion);
    }
    if (foodDetailCat) foodDetailCat.textContent = dish.category;
    const rawComboItems = normalizeComboItems(dish.comboItems ?? dish.combo_items);
    const detailComboItems = rawComboItems.length > 0
      ? rawComboItems
      : ((isComboDish(dish) || isComboCategory({ slug: dish.category, name: dish.categoryName })) && dish.desc && (dish.desc.includes('+') || dish.desc.includes('\n'))
          ? parseComboItemsFromText(dish.desc)
          : []);
    if (foodDetailComboBox && foodDetailComboChips && detailComboItems.length > 0) {
      if (foodDetailDesc) foodDetailDesc.style.display = 'none';
      foodDetailComboBox.style.display = 'block';
      if (foodDetailComboTitle) {
        foodDetailComboTitle.textContent = `🍱 What's Included in This Combo (${detailComboItems.length} items)`;
      }
      foodDetailComboChips.innerHTML = detailComboItems
        .map(ci => `<span class="food-combo-chip"><span class="food-combo-chip-check">✓</span><span>${escapeHtml(ci)}</span></span>`)
        .join('');
    } else {
      if (foodDetailComboBox) foodDetailComboBox.style.display = 'none';
      if (foodDetailDesc) {
        foodDetailDesc.style.display = '';
        foodDetailDesc.textContent = dish.desc;
      }
    }
    if (foodDetailBadge) {
      if (dish.inStock === false) {
        foodDetailBadge.textContent = 'Back Soon';
        foodDetailBadge.style.display = '';
        foodDetailBadge.className = 'food-modal-badge recipe-card-stock-pill';
      } else if (dish.badge && dish.badge.trim()) {
        foodDetailBadge.textContent = dish.badge.trim();
        foodDetailBadge.style.display = '';
        foodDetailBadge.className = 'food-modal-badge';
      } else {
        foodDetailBadge.textContent = '';
        foodDetailBadge.style.display = 'none';
        foodDetailBadge.className = 'food-modal-badge';
      }
    }
    const detailPresentation = resolveDishDetailPresentation(dish);
    if (foodDetailRating) foodDetailRating.style.display = 'none';
    if (foodDetailTime) foodDetailTime.textContent = dish.time;
    if (foodDetailCals) foodDetailCals.textContent = detailPresentation.calories;
    if (foodDetailDiet) foodDetailDiet.textContent = dish.diet;

    // Ingredients tags
    const finalIngredients = (Array.isArray(dish.ingredients) && dish.ingredients.length > 0 && dish.showIngredients !== false)
      ? dish.ingredients
      : detailPresentation.ingredients;
    const showIngredients = dish.showIngredients !== undefined ? Boolean(dish.showIngredients) : detailPresentation.showIngredients;
    if (foodDetailIngredientsWrap) {
      foodDetailIngredientsWrap.style.display = (showIngredients && finalIngredients.length > 0) ? '' : 'none';
    }
    if (foodDetailIngredients) {
      foodDetailIngredients.innerHTML = (showIngredients && finalIngredients.length > 0)
        ? finalIngredients.map(ing => `<span class="ing-pill">${escapeHtml(ing)}</span>`).join('')
        : '';
    }

    // Spice customization pills
    const showSpice = dish.showSpice !== undefined ? Boolean(dish.showSpice) : detailPresentation.showSpice;
    const finalSpices = (Array.isArray(dish.spices) && dish.spices.length > 0) ? dish.spices : detailPresentation.spices;
    if (spicePillsWrap) {
      spicePillsWrap.style.display = (showSpice && finalSpices.length > 0) ? '' : 'none';
    }
    if (spiceGroupLabel) {
      spiceGroupLabel.textContent = dish.spiceLabel || detailPresentation.spiceLabel || 'Spice Level';
    }
    if (spicePillsGroup) {
      if (showSpice && finalSpices.length > 0) {
        spicePillsGroup.innerHTML = finalSpices
          .map((s, idx) => `<button type="button" class="custom-choice-pill ${idx === 0 ? 'active' : ''}">${escapeHtml(s)}</button>`)
          .join('');

        spicePillsGroup.querySelectorAll('.custom-choice-pill').forEach(pill => {
          pill.addEventListener('click', () => {
            spicePillsGroup.querySelectorAll('.custom-choice-pill').forEach(p => p.classList.remove('active'));
            pill.classList.add('active');
          });
        });
      } else {
        spicePillsGroup.innerHTML = '';
      }
    }

    // Sauce customization pills
    const showSauce = dish.showSauce !== undefined ? Boolean(dish.showSauce) : detailPresentation.showSauce;
    const finalSauces = (Array.isArray(dish.sauces) && dish.sauces.length > 0) ? dish.sauces : detailPresentation.sauces;
    if (saucePillsWrap) {
      saucePillsWrap.style.display = (showSauce && finalSauces.length > 0) ? '' : 'none';
    }
    if (sauceGroupLabel) {
      sauceGroupLabel.textContent = dish.sauceLabel || detailPresentation.sauceLabel || 'Complimentary Sauce / Dip';
    }
    if (saucePillsGroup) {
      if (showSauce && finalSauces.length > 0) {
        saucePillsGroup.innerHTML = finalSauces
          .map((s, idx) => `<button type="button" class="custom-choice-pill ${idx === 0 ? 'active' : ''}">${escapeHtml(s)}</button>`)
          .join('');

        saucePillsGroup.querySelectorAll('.custom-choice-pill').forEach(pill => {
          pill.addEventListener('click', () => {
            saucePillsGroup.querySelectorAll('.custom-choice-pill').forEach(p => p.classList.remove('active'));
            pill.classList.add('active');
          });
        });
      } else {
        saucePillsGroup.innerHTML = '';
      }
    }

    // Schedule & Availability Banner in Food Detail Modal
    const schedBanner = document.getElementById('food-detail-schedule-banner');
    const schedHeadline = document.getElementById('food-detail-schedule-headline');
    const schedHours = document.getElementById('food-detail-schedule-hours');
    const schedIcon = document.getElementById('food-detail-schedule-icon');
    const countdownBox = document.getElementById('food-detail-countdown-box');
    const countdownText = document.getElementById('food-detail-countdown-text');
    const daysStrip = document.getElementById('food-detail-days-strip');

    if (schedBanner) {
      const dishSched = getDishScheduleStatus(dish, new Date());
      const hasTime = Boolean(dish.timeRestricted && dish.availableFrom && dish.availableTo);
      const days = Array.isArray(dish.availableDays) && dish.availableDays.length > 0 ? dish.availableDays : ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
      const hasCustomDays = days.length < 7;

      if (hasTime || hasCustomDays) {
        schedBanner.style.display = 'block';
        if (hasTime) {
          schedHours.textContent = `${formatTime12h(dish.availableFrom)} – ${formatTime12h(dish.availableTo)}`;
          schedHeadline.textContent = 'Daily Serving Hours';
        } else {
          schedHours.textContent = 'Served on Scheduled Days';
          schedHeadline.textContent = 'Day Availability';
        }

        if (dishSched.status === 'countdown') {
          if (countdownBox) {
            countdownBox.style.display = 'inline-flex';
            countdownText.textContent = dishSched.countdownText;
          }
          if (schedIcon) {
            schedIcon.innerHTML = '<i class="fa-solid fa-hourglass-start" style="color:#D97706;"></i>';
            schedIcon.style.background = '#FEF3C7';
          }
        } else if (dishSched.status === 'active_window') {
          if (countdownBox) countdownBox.style.display = 'none';
          if (schedIcon) {
            schedIcon.innerHTML = '<i class="fa-solid fa-fire" style="color:#10B981;"></i>';
            schedIcon.style.background = '#D1FAE5';
          }
        } else if (dishSched.status === 'ended_today') {
          if (countdownBox) {
            countdownBox.style.display = 'inline-flex';
            countdownText.textContent = 'Closed for today';
          }
          if (schedIcon) {
            schedIcon.innerHTML = '<i class="fa-solid fa-moon" style="color:#64748B;"></i>';
            schedIcon.style.background = '#F1F5F9';
          }
        } else {
          if (countdownBox) countdownBox.style.display = 'none';
        }

        // Populate 7-day strip
        if (daysStrip) {
          const dayNames = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
          const dayLabels = { mon: 'M', tue: 'T', wed: 'W', thu: 'T', fri: 'F', sat: 'S', sun: 'S' };
          const istToday = (typeof getNowInIST === 'function') ? getNowInIST(new Date()) : new Date();
          const todayCode = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][istToday.getDay()];
          daysStrip.innerHTML = dayNames.map(d => {
            const isActive = days.includes(d);
            const isToday = d === todayCode;
            return `<span class="modal-day-dot ${isActive ? 'active' : ''} ${isToday ? 'is-today' : ''}" title="${d.toUpperCase()}">${dayLabels[d]}</span>`;
          }).join('');
        }
      } else {
        schedBanner.style.display = 'none';
      }
    }

    updateModalSubmitPrice();
    const favs = getFavoriteDishIds();
    const dId = String(dish.id || '').trim().toLowerCase();
    const dName = String(dish.name || '').trim().toLowerCase();
    const isFav = (dId && favs.has(dId)) || (dName && favs.has(dName));
    if (foodModalFavBtn) foodModalFavBtn.classList.toggle('active', isFav);

    if (foodDetailBackdrop) {
      if (foodModalBody) foodModalBody.scrollTop = 0;
      foodDetailBackdrop.classList.add('open');
      syncPageScrollLock();
      backNav.pushStep('food-detail', () => closeFoodDetailInternal());
    }
  }

  function closeFoodDetailInternal() {
    if (foodDetailBackdrop) {
      foodDetailBackdrop.classList.remove('open');
      syncPageScrollLock();
    }
  }

  function closeFoodDetail() {
    if (backNav.isTopStep('food-detail')) {
      backNav.stepBack();
    } else {
      closeFoodDetailInternal();
      backNav.removeStepDirect('food-detail');
    }
  }

  if (foodModalClose) foodModalClose.addEventListener('click', closeFoodDetail);
  if (foodDetailBackdrop) {
    foodDetailBackdrop.addEventListener('click', (e) => {
      if (e.target === foodDetailBackdrop) closeFoodDetail();
    });
  }

  if (foodModalFavBtn) {
    foodModalFavBtn.addEventListener('click', () => {
      if (!activeDetailItem) return;
      const isFav = toggleFavoriteDishId(activeDetailItem.id, activeDetailItem.name);
      showToast(isFav ? '❤️ Saved to your favorite dishes!' : 'Removed from favorites', 'info');
    });
  }

  if (modalQtyMinus) {
    modalQtyMinus.addEventListener('click', () => {
      if (!activeDetailItem) return;
      const portionObj = getActiveDetailPortionObj();
      if (activeDetailItem.inStock === false || (portionObj && portionObj.inStock === false)) return;
      const sched = getDishScheduleStatus(activeDetailItem, new Date());
      if (!sched.isAvailable) return;
      if (activeDetailQty > 1) {
        activeDetailQty -= 1;
        updateModalSubmitPrice();
      }
    });
  }

  if (modalQtyPlus) {
    modalQtyPlus.addEventListener('click', () => {
      if (!activeDetailItem) return;
      const portionObj = getActiveDetailPortionObj();
      if (activeDetailItem.inStock === false || (portionObj && portionObj.inStock === false)) {
        showToast(`Sorry, "${activeDetailItem.name}${portionObj ? ` (${portionObj.label})` : ''}" will be back soon! 🍗`, 'info');
        return;
      }
      const sched = getDishScheduleStatus(activeDetailItem, new Date());
      if (!sched.isAvailable) {
        showToast(`🕒 "${activeDetailItem.name}" is currently outside serving hours.`, 'info');
        return;
      }
      if (activeDetailQty >= 50) {
        showToast('Maximum 50 units allowed per item', 'warning');
        return;
      }
      activeDetailQty += 1;
      updateModalSubmitPrice();
    });
  }

  if (btnModalAddCart) {
    btnModalAddCart.addEventListener('click', () => {
      if (!activeDetailItem) return;
      const portionObj = getActiveDetailPortionObj();
      if (activeDetailItem.inStock === false || (portionObj && portionObj.inStock === false)) {
        showToast(`Sorry, "${activeDetailItem.name}${portionObj ? ` (${portionObj.label})` : ''}" will be back soon! 🍗`, 'info');
        return;
      }
      const closedCorner = getDishClosedCornerInfo(activeDetailItem);
      if (closedCorner) {
        showToast(`⏳ "${closedCorner.name || 'Corner'}" is currently closed. Please try another outlet!`, 'info');
        return;
      }
      const sched = getDishScheduleStatus(activeDetailItem, new Date());
      if (!sched.isAvailable) {
        if (sched.status === 'countdown') {
          showToast(`⏰ "${activeDetailItem.name}" serving starts in ${sched.countdownText.replace('Starts in ', '')} (at ${formatTime12h(activeDetailItem.availableFrom)}).`, 'info');
        } else if (sched.status === 'day_inactive') {
          showToast(`📅 "${activeDetailItem.name}" is ${sched.message}.`, 'info');
        } else if (sched.status === 'ended_today') {
          showToast(`🌙 "${activeDetailItem.name}" serving ended for today.`, 'info');
        } else {
          showToast(`Sorry, "${activeDetailItem.name}" is currently unavailable.`, 'info');
        }
        return;
      }
      const isSpiceVisible = spicePillsWrap ? spicePillsWrap.style.display !== 'none' : false;
      const isSauceVisible = saucePillsWrap ? saucePillsWrap.style.display !== 'none' : false;
      const selectedSpice = isSpiceVisible
        ? (spicePillsGroup?.querySelector('.custom-choice-pill.active')?.textContent?.trim() || '')
        : '';
      const selectedSauce = isSauceVisible
        ? (saucePillsGroup?.querySelector('.custom-choice-pill.active')?.textContent?.trim() || '')
        : '';
      const activeComboItems = normalizeComboItems(activeDetailItem.comboItems ?? activeDetailItem.combo_items);
      const added = addToCart({
        id: activeDetailItem.id,
        name: portionObj ? formatDishNameWithPortion(activeDetailItem.name, portionObj.label) : activeDetailItem.name,
        ...(portionObj ? { baseName: activeDetailItem.name, portion: portionObj.key, portionLabel: portionObj.label } : {}),
        price: portionObj ? Number(portionObj.price) : activeDetailItem.price,
        image: activeDetailItem.image,
        ...(activeDetailItem.cornerId ? { cornerId: activeDetailItem.cornerId } : {}),
        ...(selectedSpice ? { spice: selectedSpice } : {}),
        ...(selectedSauce ? { sauce: selectedSauce } : {}),
        ...(activeComboItems.length > 0 ? { comboItems: activeComboItems } : {})
      }, btnModalAddCart, activeDetailQty);

      if (added !== false) {
        closeFoodDetail();
      }
    });
  }

  function buildCardPortionPillsHtml(variants, activeKey = '') {
    if (!variants || !variants.enabled || !Array.isArray(variants.portions) || variants.portions.length < 2) {
      return '';
    }
    return `<div class="card-portion-pills" role="group" aria-label="Choose portion size">${variants.portions.map(p => {
      const isAct = p.key === activeKey;
      const isOut = p.inStock === false;
      return `<button type="button" class="card-portion-pill ${isAct ? 'active' : ''} ${isOut ? 'is-portion-sold-out' : ''}" data-portion="${escapeHtml(p.key)}" data-price="${Math.round(p.price)}" ${isOut ? 'disabled aria-disabled="true" title="Sold Out"' : ''}>${escapeHtml(p.label)} ₹${Math.round(p.price)}</button>`;
    }).join('')}</div>`;
  }

  function formatStorefrontCardPriceHtml(basePrice, origPrice, dish, offerBreakdown, settings) {
    const dealState = getDishDealVisualState(dish, offerBreakdown, settings);
    if (dealState.showDeal) {
      const lockIcon = dealState.isUnlocked ? 'fa-lock-open' : 'fa-lock';
      const discountPct = Number(dealState.discountPct || 15);
      const dealPrice = Math.max(1, Math.round(basePrice * (1 - discountPct / 100)));
      return `<span class="meta-deal-price" title="Unlock on orders ₹${dealState.minOrder}+"><i class="fa-solid ${lockIcon}" style="font-size:0.75em; margin-right:3px;"></i>₹${dealPrice}</span><span class="meta-strike-price">₹${Math.round(basePrice)}</span>`;
    }
    if (origPrice && Number(origPrice) > Number(basePrice)) {
      return `₹${Math.round(basePrice)} <span class="meta-strike-price">₹${Math.round(origPrice)}</span>`;
    }
    return `₹${Math.round(basePrice)}`;
  }

  function syncCardPortionDisplay(card, dish, offerBreakdown, settings) {
    if (!card || !dish) return;
    const requestedPortion = card.getAttribute('data-selected-portion') || '';
    const portionSel = resolveDishPortion(dish, requestedPortion, '', { preferInStock: true });
    const hasVariants = Boolean(portionSel?.variants?.enabled && portionSel.portion);
    const isRecentCard = card.classList.contains('recent-order-card');
    const infoContainer = isRecentCard
      ? card.querySelector('.recent-order-body')
      : card.querySelector('.recipe-bottom-info');
    const metaSubOrFooter = isRecentCard
      ? card.querySelector('.recent-order-footer')
      : card.querySelector('.recipe-meta-sub');
    let pillsWrap = card.querySelector('.card-portion-pills');

    if (hasVariants) {
      let activePortion = portionSel.portion;
      if (activePortion.inStock === false) {
        const alt = portionSel.variants.portions.find(p => p.inStock !== false);
        if (alt) activePortion = alt;
      }
      card.setAttribute('data-selected-portion', activePortion.key);
      const nextPillsHtml = buildCardPortionPillsHtml(portionSel.variants, activePortion.key);
      if (infoContainer && nextPillsHtml) {
        if (pillsWrap) {
          pillsWrap.outerHTML = nextPillsHtml;
        } else if (metaSubOrFooter) {
          metaSubOrFooter.insertAdjacentHTML('beforebegin', nextPillsHtml);
        } else {
          infoContainer.insertAdjacentHTML('beforeend', nextPillsHtml);
        }
      }

      const activePrice = Math.round(Number(activePortion.price) || Number(dish.price) || 0);
      const activeOrig = (activePortion.originalPrice && Number(activePortion.originalPrice) > activePrice)
        ? Math.round(Number(activePortion.originalPrice))
        : 0;
      const formattedName = formatDishNameWithPortion(dish.name, activePortion.label);
      card.setAttribute('data-base-price', String(activePrice));
      card.setAttribute('data-original-price', String(activeOrig));

      const priceEl = isRecentCard
        ? card.querySelector('.recent-order-price-wrap')
        : card.querySelector('.meta-price');
      if (priceEl) {
        priceEl.innerHTML = isRecentCard
          ? buildRecentOrderPriceHtml(activePrice, activeOrig, getDishDealVisualState(dish, offerBreakdown, settings), settings)
          : formatStorefrontCardPriceHtml(activePrice, activeOrig, dish, offerBreakdown, settings);
      }

      const addBtn = card.querySelector('.btn-add-cart');
      if (addBtn) {
        addBtn.setAttribute('data-price', String(activePrice));
        addBtn.setAttribute('data-name', formattedName);
        addBtn.setAttribute('data-portion', activePortion.key);
        addBtn.setAttribute('aria-label', `Add ${formattedName} to cart`);
      }
    } else {
      card.removeAttribute('data-selected-portion');
      if (pillsWrap) pillsWrap.remove();
      const basePrice = Math.round(Number(dish.price) || 0);
      const origPrice = (dish.originalPrice && Number(dish.originalPrice) > basePrice) ? Math.round(Number(dish.originalPrice)) : 0;
      const priceEl = isRecentCard
        ? card.querySelector('.recent-order-price-wrap')
        : card.querySelector('.meta-price');
      if (priceEl && !isRecentCard) {
        priceEl.innerHTML = formatStorefrontCardPriceHtml(basePrice, origPrice, dish, offerBreakdown, settings);
      }
      const addBtn = card.querySelector('.btn-add-cart');
      if (addBtn) {
        addBtn.removeAttribute('data-portion');
        addBtn.setAttribute('data-price', String(dish.price));
        addBtn.setAttribute('data-name', dish.name);
      }
    }
  }

  function handleCardStepperDelta(id, delta, btnEl, cardEl) {
    if (!id) return;
    const rawPortion = String(btnEl?.getAttribute('data-portion') || cardEl?.getAttribute('data-selected-portion') || '').trim().toLowerCase();
    const normOpt = (v) => String(v || '').trim().toLowerCase();
    const matched = rawPortion
      ? cart.find(i => i && i.id === id && normOpt(i.portion) === rawPortion)
      : cart.find(i => i && i.id === id);
    updateQuantity(id, delta, matched ? getCartEntryKey(matched) : null);
    if (typeof navigator !== 'undefined' && navigator.vibrate) {
      try { navigator.vibrate(12); } catch (_) {}
    }
  }

  // Unified High-Performance Delegated Menu Handler (Add-to-cart + Food Detail Modals + Stepper + Portions)
  const menuContainerEl = document.getElementById('menu-section');
  if (menuContainerEl) {
    menuContainerEl.addEventListener('click', (e) => {
      // 0. Check if a portion pill (Half / Full) on card was clicked
      const portionPill = e.target.closest('.card-portion-pill');
      if (portionPill) {
        e.stopPropagation();
        e.preventDefault();
        if (portionPill.disabled) return;
        const cardEl = portionPill.closest('.recipe-card, .recent-order-card');
        const dishId = cardEl?.getAttribute('data-id') || cardEl?.querySelector('.btn-add-cart')?.getAttribute('data-id');
        const nextPortion = portionPill.getAttribute('data-portion');
        const liveDish = (dishId && typeof dataService.getDishById === 'function' ? dataService.getDishById(dishId) : null) ||
          dataService.getDishes().find(d => d.id === dishId);
        if (cardEl && liveDish && nextPortion) {
          cardEl.setAttribute('data-selected-portion', nextPortion);
          const settings = dataService.getSettings();
          const offerBreakdown = getCartOfferBreakdown(cart, appliedPromo, settings);
          syncCardPortionDisplay(cardEl, liveDish, offerBreakdown, settings);
          updateMenuCardSteppers();
        }
        return;
      }

      // 1. Check if an add-to-cart button was clicked
      const addBtn = e.target.closest('.btn-add-cart');
      if (addBtn) {
        e.stopPropagation();
        const btnDishId = addBtn.getAttribute('data-id');
        const liveDish = (typeof dataService.getDishById === 'function' ? dataService.getDishById(btnDishId) : null) || dataService.getDishes().find(d => d.id === btnDishId);
        if (liveDish) {
          const dishSched = getDishScheduleStatus(liveDish, new Date());
          if (!dishSched.isAvailable) {
            if (dishSched.status === 'countdown') {
              showToast(`⏰ "${liveDish.name}" serving starts in ${dishSched.countdownText.replace('Starts in ', '')} (at ${formatTime12h(liveDish.availableFrom)}).`, 'info');
            } else if (dishSched.status === 'day_inactive') {
              showToast(`📅 "${liveDish.name}" is ${dishSched.message}.`, 'info');
            } else if (dishSched.status === 'ended_today') {
              showToast(`🌙 "${liveDish.name}" serving ended for today.`, 'info');
            } else {
              showToast(`Sorry, "${liveDish.name}" will be back soon!`, 'info');
            }
            return;
          }
        }
        if (addBtn.disabled || addBtn.hasAttribute('disabled')) {
          showToast('Sorry, this dish will be back soon! 🍗', 'info');
          return;
        }
        const cardEl = addBtn.closest('.recipe-card, .recent-order-card');
        const selectedPortion = addBtn.getAttribute('data-portion') || cardEl?.getAttribute('data-selected-portion') || '';
        const item = {
          id: addBtn.getAttribute('data-id'),
          name: addBtn.getAttribute('data-name'),
          ...(selectedPortion ? { portion: selectedPortion } : {}),
          price: parseFloat(addBtn.getAttribute('data-price')),
          image: addBtn.getAttribute('data-image')
        };
        addToCart(item, addBtn);
        return;
      }

      // 2. Stepper Plus button clicked
      const plusBtn = e.target.closest('.card-stepper-plus');
      if (plusBtn) {
        e.stopPropagation();
        const id = plusBtn.getAttribute('data-id');
        handleCardStepperDelta(id, 1, plusBtn, plusBtn.closest('.recipe-card, .recent-order-card'));
        return;
      }

      // 3. Stepper Minus button clicked
      const minusBtn = e.target.closest('.card-stepper-minus');
      if (minusBtn) {
        e.stopPropagation();
        const id = minusBtn.getAttribute('data-id');
        handleCardStepperDelta(id, -1, minusBtn, minusBtn.closest('.recipe-card, .recent-order-card'));
        return;
      }

      // 4. Stepper container tapped (prevent opening detail modal)
      if (e.target.closest('.dish-card-stepper')) {
        e.stopPropagation();
        return;
      }

      // 4. Check if food card was clicked (for detail modal)
      const card = e.target.closest('.recipe-card, .recent-order-card');
      if (card) {
        if (e.target.closest('.btn-glass-add') || e.target.closest('.btn-add-cart') || e.target.closest('.dish-action-slot') || e.target.closest('.dish-card-stepper') || e.target.closest('.card-portion-pills')) return;
        try {
          const btn = card.querySelector('.btn-add-cart') || card.querySelector('[data-id]');
          const id = btn?.getAttribute('data-id') || card.getAttribute('data-id') || card.id?.replace(/^card-/, '');
          const name = btn?.getAttribute('data-name') || card.querySelector('.recipe-title, .recent-order-title')?.textContent || 'Special Dish';
          const price = parseFloat(btn?.getAttribute('data-price') || card.querySelector('.meta-price')?.textContent?.replace(/[^\d.]/g, '') || '70');
          const image = btn?.getAttribute('data-image') || card.querySelector('.recipe-img, .recent-order-img')?.getAttribute('src') || '';
          const preferredPortion = card.getAttribute('data-selected-portion') || '';

          const liveDish = (typeof dataService.getDishById === 'function' ? dataService.getDishById(id) : null) || dataService.getDishes().find(d => d.id === id);
          const dish = getEnrichedDishDetail(liveDish || { id, name, price, image });

          if (dish) openFoodDetail(dish, preferredPortion);
        } catch (err) {
          console.warn('Could not open dish modal:', err);
        }
      }
    });
  }

  // Live sync of dish images, prices & stock status with dataService
  function syncStorefrontCardsWithDataService() {
    const dishes = dataService.getDishes();
    const settings = dataService.getSettings();
    const recipeGrid = document.getElementById('recipe-grid');
    const favDishIds = getFavoriteDishIds();
    let didChangeCards = false;

    dishes.forEach(dish => {
      const preCheckCornerId = String(dish?.cornerId || dish?.corner_id || '').trim();
      let card = document.getElementById(`card-${dish.id}`) || document.querySelector(`.recipe-card[data-id="${dish.id}"]`);
      if (STOREFRONT_CORNERS_PARKED && preCheckCornerId) {
        if (card) card.style.display = 'none';
        return;
      }

      // If card doesn't exist in DOM (new dish added from Admin), dynamically append it
      if (!card && recipeGrid) {
        didChangeCards = true;
        const rawCardImg = (typeof sanitizeDishImageUrl === 'function')
          ? sanitizeDishImageUrl(dish.image || '/api/r2-image?key=dishes/crispy-chicken.jpg')
          : (dish.image || '/api/r2-image?key=dishes/crispy-chicken.jpg');
        const safeCardImg = escapeHtml(rawCardImg);

        card = document.createElement('article');
        card.className = 'recipe-card food-card';
        card.setAttribute('data-category', dish.category || 'chicken');
        card.setAttribute('data-id', dish.id);
        card.id = `card-${dish.id}`;
        card.innerHTML = `
          <div class="recipe-card-inner is-img-loading">
            ${(dish.badge && dish.badge.trim()) ? `<span class="recipe-card-badge-pill">${escapeHtml(dish.badge.trim())}</span>` : ''}
            <img src="${safeCardImg}" alt="${escapeHtml(dish.name)}" class="recipe-img food-card-img" loading="lazy" decoding="async"/>
            <div class="recipe-overlay"></div>
            <button 
              class="btn-glass-add btn-add-cart" 
              data-id="${dish.id}"
              data-name="${escapeHtml(dish.name)}" 
              data-price="${dish.price}"
              data-image="${safeCardImg}"
              title="Add to basket"
              aria-label="Add ${escapeHtml(dish.name)} to cart"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
                <line x1="12" y1="5" x2="12" y2="19"></line>
                <line x1="5" y1="12" x2="19" y2="12"></line>
              </svg>
            </button>
            <div class="recipe-bottom-info">
              <h3 class="recipe-title">${escapeHtml(dish.name)}</h3>
              <div class="recipe-meta-sub">
                <span class="meta-price">₹${Math.round(dish.price)}</span>
              </div>
            </div>
          </div>
        `;
        recipeGrid.appendChild(card);
        const newImg = card.querySelector('.recipe-img');
        if (newImg) setupImageSkeleton(newImg);
      }

      if (!card) return;

      // 0. Live Sync Favorite, Combo & Corner Status
      const dId = String(dish.id || '').trim().toLowerCase();
      const dName = String(dish.name || '').trim().toLowerCase();
      const isFav = (dId && favDishIds.has(dId)) || (dName && favDishIds.has(dName));
      card.classList.toggle('is-favorite', Boolean(isFav));
      const isComboItem = isComboDish(dish);
      card.classList.toggle('is-combo-dish', isComboItem);
      card.setAttribute('data-combo', isComboItem ? 'true' : 'false');
      const dishCornerId = String(dish.cornerId || dish.corner_id || '').trim();
      card.setAttribute('data-corner-id', dishCornerId);
      const innerCardWrap = card.querySelector('.recipe-card-inner');
      let cornerChip = card.querySelector('.recipe-card-corner-chip');
      if (!STOREFRONT_CORNERS_PARKED && dishCornerId && typeof dataService.getCornerById === 'function') {
        const cornerObj = dataService.getCornerById(dishCornerId);
        if (cornerObj && cornerObj.isEnabledByKitchen !== false && innerCardWrap) {
          if (!cornerChip) {
            cornerChip = document.createElement('span');
            cornerChip.className = 'recipe-card-corner-chip';
            innerCardWrap.appendChild(cornerChip);
          }
          const mainFallbackImg = typeof dataService.getMainCornerImage === 'function'
            ? dataService.getMainCornerImage()
            : '/savera-logo.png';
          const chipImgUrl = typeof dataService.sanitizeCornerImageUrl === 'function'
            ? dataService.sanitizeCornerImageUrl(cornerObj.image, mainFallbackImg)
            : (cornerObj.image || mainFallbackImg);
          cornerChip.innerHTML = `<img src="${escapeHtml(chipImgUrl)}" alt="" class="recipe-card-corner-avatar" loading="lazy" onerror="this.style.display='none';" /><span>${escapeHtml(cornerObj.name || '')}</span>`;
          cornerChip.style.display = 'inline-flex';
        } else if (cornerChip) {
          cornerChip.style.display = 'none';
        }
      } else if (cornerChip) {
        cornerChip.style.display = 'none';
      }

      // 1. Live Sync Dish Image (Updates storefront whenever admin changes photo)
      const imgEl = card.querySelector('.recipe-img') || card.querySelector('img');
      if (imgEl && dish.image) {
        const curSrc = imgEl.getAttribute('src');
        if (curSrc !== dish.image) {
          imgEl.classList.remove('img-is-ready');
          const innerContainer = imgEl.closest('.recipe-card-inner');
          if (innerContainer) {
            innerContainer.classList.remove('is-img-loaded');
            innerContainer.classList.add('is-img-loading');
          }
          imgEl.src = dish.image;
          setupImageSkeleton(imgEl);
        } else if (imgEl.complete && imgEl.naturalWidth > 0) {
          imgEl.classList.add('img-is-ready');
          const innerContainer = imgEl.closest('.recipe-card-inner');
          if (innerContainer) {
            innerContainer.classList.add('is-img-loaded');
            innerContainer.classList.remove('is-img-loading');
          }
        }
        imgEl.alt = dish.name || 'Crispy Chicken Food';
      }

      // 2. Live Sync Title
      const titleEl = card.querySelector('.recipe-title');
      if (titleEl && dish.name) titleEl.textContent = dish.name;
      if (dish.category || dish.categoryName) {
        card.setAttribute('data-category', dish.category || dish.categoryName);
      }

      // 3. Live Sync Badge
      let badgeEl = card.querySelector('.recipe-card-badge-pill');
      if (dish.badge && dish.badge.trim()) {
        if (!badgeEl) {
          badgeEl = document.createElement('span');
          badgeEl.className = 'recipe-card-badge-pill';
          card.querySelector('.recipe-card-inner')?.prepend(badgeEl);
        }
        badgeEl.textContent = dish.badge;
        badgeEl.style.display = '';
      } else if (badgeEl) {
        badgeEl.textContent = '';
        badgeEl.style.display = 'none';
      }

      // 4. Live Sync Price, Half/Full Portion Pills & Add-to-Cart Data Attributes
      const offerBreakdown = getCartOfferBreakdown(cart, appliedPromo, settings);
      syncCardPortionDisplay(card, dish, offerBreakdown, settings);

      const addBtn = card.querySelector('.btn-add-cart');
      if (addBtn) {
        addBtn.setAttribute('data-image', dish.image);
        if (dish.inStock === false) {
          addBtn.setAttribute('disabled', 'true');
          addBtn.title = 'Back Soon';
        } else {
          addBtn.removeAttribute('disabled');
          addBtn.title = 'Add to basket';
        }
      }

      // 6. Live Sync Stock Status
      if (dish.inStock === false) {
        card.classList.add('is-out-of-stock');
        card.classList.remove('is-scheduled-countdown', 'is-scheduled-inactive');
        let stockPill = card.querySelector('.recipe-card-stock-pill');
        if (!stockPill) {
          stockPill = document.createElement('span');
          stockPill.className = 'recipe-card-stock-pill';
          stockPill.textContent = 'Back Soon';
          card.querySelector('.recipe-card-inner')?.prepend(stockPill);
        }
        const oldSchedPill = card.querySelector('.recipe-card-schedule-pill');
        if (oldSchedPill) oldSchedPill.remove();
      } else {
        card.classList.remove('is-out-of-stock');
        const stockPill = card.querySelector('.recipe-card-stock-pill');
        if (stockPill) stockPill.remove();

        // 6b. Live Sync Schedule & Serving Hours (Countdown & Days)
        const dishSchedule = getDishScheduleStatus(dish, new Date());
        const innerEl = card.querySelector('.recipe-card-inner');
        const oldSchedPill = card.querySelector('.recipe-card-schedule-pill');
        if (oldSchedPill) oldSchedPill.remove();

        if (!dishSchedule.isAvailable) {
          if (dishSchedule.status === 'countdown') {
            card.classList.add('is-scheduled-countdown');
            card.classList.remove('is-scheduled-inactive');
            const pill = document.createElement('span');
            pill.className = 'recipe-card-schedule-pill countdown-pill';
            pill.setAttribute('data-dish-id', dish.id);
            pill.innerHTML = `<i class="fa-solid fa-clock"></i> <span class="countdown-ticker" data-dish-id="${dish.id}">${dishSchedule.countdownText}</span>`;
            if (innerEl) innerEl.prepend(pill);
          } else if (dishSchedule.status === 'day_inactive') {
            card.classList.add('is-scheduled-inactive');
            card.classList.remove('is-scheduled-countdown');
            const pill = document.createElement('span');
            pill.className = 'recipe-card-schedule-pill day-pill';
            pill.setAttribute('data-dish-id', dish.id);
            pill.innerHTML = `<i class="fa-regular fa-calendar-day"></i> <span>${dishSchedule.badgeText || 'Special Days'}</span>`;
            if (innerEl) innerEl.prepend(pill);
          } else if (dishSchedule.status === 'ended_today') {
            card.classList.add('is-scheduled-inactive');
            card.classList.remove('is-scheduled-countdown');
            const pill = document.createElement('span');
            pill.className = 'recipe-card-schedule-pill ended-pill';
            pill.setAttribute('data-dish-id', dish.id);
            pill.innerHTML = `<i class="fa-solid fa-moon"></i> <span>Closed for Today</span>`;
            if (innerEl) innerEl.prepend(pill);
          }
        } else {
          card.classList.remove('is-scheduled-countdown', 'is-scheduled-inactive');
          if (dishSchedule.status === 'active_window' && dish.timeRestricted) {
            const pill = document.createElement('span');
            pill.className = 'recipe-card-schedule-pill active-window-pill';
            pill.setAttribute('data-dish-id', dish.id);
            pill.innerHTML = `<i class="fa-solid fa-fire"></i> <span>Till ${formatTime12h(dish.availableTo)}</span>`;
            if (innerEl) innerEl.prepend(pill);
          }
        }
      }
    });

    // Remove any card whose dish was deleted in admin
    const currentDishIds = new Set(dishes.map(d => `card-${d.id}`));
    document.querySelectorAll('.recipe-card').forEach(card => {
      if (card.id && card.id.startsWith('card-') && !currentDishIds.has(card.id)) {
        card.remove();
        didChangeCards = true;
      }
    });

    // Ensure DOM order in #recipe-grid matches sorted dishes order (Combos first in menu)
    if (recipeGrid) {
      const orderedCards = [];
      const seenCards = new Set();
      dishes.forEach(d => {
        const c = document.getElementById(`card-${d.id}`) || recipeGrid.querySelector(`.recipe-card[data-id="${d.id}"]`);
        if (c && !seenCards.has(c)) {
          seenCards.add(c);
          orderedCards.push(c);
        }
      });
      const currentChildren = Array.from(recipeGrid.children);
      const needsReorder = orderedCards.some((card, idx) => currentChildren[idx] !== card);
      if (needsReorder) {
        const frag = document.createDocumentFragment();
        orderedCards.forEach(card => frag.appendChild(card));
        currentChildren.forEach(c => {
          if (!seenCards.has(c)) frag.appendChild(c);
        });
        recipeGrid.appendChild(frag);
        didChangeCards = true;
      }
    }

    updateMenuCardSteppers();
    if (didChangeCards) {
      if (typeof syncStorefrontCategories === 'function') {
        try { syncStorefrontCategories(); } catch {}
      }
      if (typeof filterDishes === 'function') {
        const searchVal = (typeof recipeSearchInput !== 'undefined' && recipeSearchInput) ? recipeSearchInput.value.trim() : '';
        if (!searchVal) {
          const activePill = (typeof pillsWrap !== 'undefined' && pillsWrap) ? pillsWrap.querySelector('.category-pill.active') : null;
          const activeCat = activePill ? (activePill.getAttribute('data-filter') || 'all') : 'all';
          filterDishes(activeCat);
        }
      }
    }
    if (typeof renderRecentlyOrderedSection === 'function') {
      renderRecentlyOrderedSection();
    }
  }

  // Render customer-scoped "Your Recently Ordered" horizontal strip strictly from local cached/synced orders (0 extra DB queries)
  function renderRecentlyOrderedSection(activeFilterOverride) {
    const section = document.getElementById('recently-ordered-section');
    const track = document.getElementById('recently-ordered-track');
    const countEl = document.getElementById('recently-ordered-count');
    if (!section || !track) return;

    const isLoggedInUser = Boolean(currentUser && (currentUser.id || currentUser.email));
    if (!isLoggedInUser) {
      section.style.display = 'none';
      track.innerHTML = '';
      if (countEl) countEl.textContent = '';
      return;
    }

    const rawFilter = typeof activeFilterOverride === 'string'
      ? activeFilterOverride
      : ((typeof pillsWrap !== 'undefined' && pillsWrap)
          ? (pillsWrap.querySelector('.category-pill.active')?.getAttribute('data-filter') || 'all')
          : 'all');
    const normFilter = String(rawFilter || 'all').trim().toLowerCase() || 'all';
    const searchEl = (typeof recipeSearchInput !== 'undefined' && recipeSearchInput)
      ? recipeSearchInput
      : document.getElementById('recipe-search-input');
    const hasSearchQuery = Boolean(searchEl && searchEl.value.trim().length > 0);

    if (normFilter !== 'all' || hasSearchQuery) {
      section.style.display = 'none';
      return;
    }

    const rawRecentDishes = typeof dataService.getRecentlyOrderedDishes === 'function'
      ? dataService.getRecentlyOrderedDishes(
          currentUser.id || null,
          currentUser.email || '',
          typeof getCurrentUserPhone === 'function' ? getCurrentUserPhone() : '',
          8
        )
      : [];
    const recentDishes = STOREFRONT_CORNERS_PARKED
      ? rawRecentDishes.filter(d => !String(d?.cornerId || d?.corner_id || '').trim())
      : rawRecentDishes;

    if (!recentDishes.length) {
      section.style.display = 'none';
      track.innerHTML = '';
      if (countEl) countEl.textContent = '';
      return;
    }

    const settings = dataService.getSettings();
    const now = new Date();
    const offerBreakdown = getCartOfferBreakdown(cart, appliedPromo, settings);
    const cardsHtml = recentDishes.map((dish) => {
      const safeId = escapeHtml(dish.id);
      const safeCat = escapeHtml(dish.category || 'all');
      const safeName = escapeHtml(dish.name || 'Special Dish');
      const rawImg = sanitizeDishImageUrl(dish.image) || 'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?auto=format&fit=crop&w=600&q=80';
      const safeImg = escapeHtml(rawImg);
      const isComboItem = typeof dataService.isComboDish === 'function'
        ? dataService.isComboDish(dish)
        : Boolean(dish.isCombo || dish.category === 'combos');
      const isSoldOut = dish.inStock === false;
      const sched = typeof getDishScheduleStatus === 'function' ? getDishScheduleStatus(dish, now) : { isAvailable: true };
      const isSchedCountdown = Boolean(sched && !sched.isAvailable && sched.status === 'countdown');
      const isSchedInactive = Boolean(sched && !sched.isAvailable && sched.status !== 'countdown');
      const isUnavailable = isSoldOut || isSchedCountdown || isSchedInactive;

      const qtyBadgeNum = Math.max(1, Number(dish.lastOrderedQty) || 1);
      let badgeHtml = `<span class="recent-order-badge"><i class="fa-solid fa-rotate-left"></i> Last x${qtyBadgeNum}</span>`;
      if (isComboItem) {
        badgeHtml = `<span class="recent-order-badge"><i class="fa-solid fa-box-open"></i> Combo Deal</span>`;
      } else if (dish.badge) {
        badgeHtml = `<span class="recent-order-badge">${escapeHtml(dish.badge)}</span>`;
      }

      let statusHtml = '';
      if (isSoldOut) {
        statusHtml = '<span class="recent-order-status-pill">Sold Out</span>';
      } else if (isSchedCountdown) {
        statusHtml = `<span class="recent-order-status-pill">${escapeHtml(sched.countdownText || 'Opens soon')}</span>`;
      } else if (isSchedInactive) {
        statusHtml = `<span class="recent-order-status-pill">${escapeHtml(sched.message || 'Not serving now')}</span>`;
      }

      const recentPortionSel = resolveDishPortion(dish, dish.lastOrderedPortion || '', '', { preferInStock: true });
      const activeRecentPortion = recentPortionSel?.portion || null;
      const basePrice = Math.round(Number(activeRecentPortion ? activeRecentPortion.price : dish.price) || 0);
      const origRaw = activeRecentPortion ? activeRecentPortion.originalPrice : dish.originalPrice;
      const origPrice = (origRaw && Number(origRaw) > basePrice) ? Math.round(Number(origRaw)) : 0;
      const dishDealState = getDishDealVisualState(dish, offerBreakdown, settings);
      const priceHtml = buildRecentOrderPriceHtml(basePrice, origPrice, dishDealState, settings);
      const recentPortionPillsHtml = (recentPortionSel?.variants?.enabled && activeRecentPortion)
        ? buildCardPortionPillsHtml(recentPortionSel.variants, activeRecentPortion.key)
        : '';
      const recentPortionKey = activeRecentPortion ? activeRecentPortion.key : '';
      const recentAddName = escapeHtml(activeRecentPortion ? formatDishNameWithPortion(dish.name, activeRecentPortion.label) : (dish.name || 'Special Dish'));

      const btnLabel = isSoldOut ? 'Sold Out' : (isUnavailable ? 'Later' : 'Add +');
      const cardClass = [
        'recent-order-card',
        isComboItem ? 'is-combo-dish' : '',
        isSoldOut ? 'is-out-of-stock' : '',
        isSchedCountdown ? 'is-scheduled-countdown' : '',
        isSchedInactive ? 'is-scheduled-inactive' : ''
      ].filter(Boolean).join(' ');

      const safeCornerId = escapeHtml(dish.cornerId || '');

      return `
        <article class="${cardClass}" data-id="${safeId}" ${recentPortionKey ? `data-selected-portion="${escapeHtml(recentPortionKey)}"` : ''} data-corner-id="${safeCornerId}" data-category="${safeCat}" data-base-price="${basePrice}" data-original-price="${origPrice}">
          <div class="recent-order-card-inner">
            <img src="${safeImg}" alt="${safeName}" class="recent-order-img" loading="lazy" />
            <div class="recent-order-overlay"></div>
            <div class="recent-order-top-row">
              ${badgeHtml}
            </div>
            <div class="recent-order-body">
              ${statusHtml}
              <h4 class="recent-order-title">${safeName}</h4>
              ${recentPortionPillsHtml}
              <div class="recent-order-footer">
                <div class="recent-order-price-wrap">${priceHtml}</div>
                <div class="recent-order-action">
                  <button
                    type="button"
                    class="btn-glass-add btn-add-cart"
                    data-id="${safeId}"
                    data-name="${recentAddName}"
                    ${recentPortionKey ? `data-portion="${escapeHtml(recentPortionKey)}"` : ''}
                    data-price="${basePrice}"
                    data-image="${safeImg}"
                    ${isUnavailable ? 'disabled aria-disabled="true"' : ''}
                  >${btnLabel}</button>
                </div>
              </div>
            </div>
          </div>
        </article>
      `;
    }).join('');

    track.innerHTML = cardsHtml;
    if (typeof setupImageSkeleton === 'function') {
      track.querySelectorAll('.recent-order-img').forEach(setupImageSkeleton);
    }
    if (countEl) {
      countEl.textContent = `${recentDishes.length} ${recentDishes.length === 1 ? 'dish' : 'dishes'}`;
    }
    section.style.display = '';
    if (typeof updateMenuCardSteppers === 'function') {
      updateMenuCardSteppers();
    }
  }

  function buildRecentOrderPriceHtml(basePrice, origPrice, dealsEval, settings) {
    const showDeal = dealsEval && (dealsEval.showDeal !== undefined ? dealsEval.showDeal : Boolean(settings && settings.unlockedDealsEnabled));
    if (showDeal && dealsEval) {
      const discountPct = Number(dealsEval.discountPct || settings?.unlockedDealsDiscountPct || 15);
      const dealPrice = Math.max(1, Math.round(basePrice * (1 - discountPct / 100)));
      const minOrder = Number(dealsEval.minOrder ?? dealsEval.minSpend ?? settings?.unlockedDealsMinOrder ?? 299);
      const lockIcon = dealsEval.isUnlocked ? 'fa-lock-open' : 'fa-lock';
      const lockColorStyle = dealsEval.isUnlocked ? ' color:#10b981;' : '';
      return `<span class="meta-deal-price" title="Unlock on orders ₹${minOrder}+"><i class="fa-solid ${lockIcon}" style="font-size:0.75em; margin-right:3px;${lockColorStyle}"></i>₹${dealPrice}</span> <span class="meta-strike-price">₹${basePrice}</span>`;
    }
    if (origPrice > basePrice) {
      return `<span class="meta-price">₹${basePrice}</span> <span class="meta-strike-price">₹${origPrice}</span>`;
    }
    return `<span class="meta-price">₹${basePrice}</span>`;
  }

  function syncRecentlyOrderedDealUI(_subtotal = 0, settings = (typeof dataService !== 'undefined' && dataService.getSettings) ? dataService.getSettings() : {}) {
    const track = document.getElementById('recent-orders-track');
    if (!track) return;
    const offerBreakdown = getCartOfferBreakdown(cart, appliedPromo, settings);
    track.querySelectorAll('.recent-order-card').forEach(card => {
      const wrap = card.querySelector('.recent-order-price-wrap');
      if (!wrap) return;
      const basePrice = Math.round(Number(card.getAttribute('data-base-price')) || 0);
      const origPrice = Math.round(Number(card.getAttribute('data-original-price')) || 0);
      if (basePrice <= 0) return;
      const dishRef = {
        id: card.getAttribute('data-id') || '',
        cornerId: card.getAttribute('data-corner-id') || ''
      };
      const dishDealState = getDishDealVisualState(dishRef, offerBreakdown, settings);
      wrap.innerHTML = buildRecentOrderPriceHtml(basePrice, origPrice, dishDealState, settings);
    });
  }
  try {
    syncStorefrontCardsWithDataService();
    if (typeof dataService.on === 'function') {
      dataService.on('dishes', () => {
        syncStorefrontCardsWithDataService();
        if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
          renderCornersModal();
        }
      });
    }
    updateMenuCardSteppers();
  } catch (err) {
    console.warn('syncStorefrontCardsWithDataService error:', err);
  }


  // Update Floating Unlocking Deals & Sticky Cart Bar (Swiggy / Zomato / Zepto Style)
  function updateFloatingUnlockedDealsBar(subtotal, settings = dataService.getSettings(), precomputedBreakdown = null) {
    const floatingBar = document.getElementById('unlocked-deals-floating-bar');
    if (!floatingBar) return;

    const isEnabled = Boolean(settings.unlockedDealsEnabled);
    const totalItems = cart.reduce((acc, i) => acc + i.quantity, 0);
    const mobileFloatingBar = document.getElementById('mobile-floating-bar');

    const savedBadge = document.getElementById('unified-cart-saved-badge');

    if (totalItems === 0 || subtotal <= 0) {
      floatingBar.classList.remove('is-visible', 'bar-bump');
      floatingBar.style.display = 'none';
      if (mobileFloatingBar) mobileFloatingBar.classList.remove('cart-active');
      if (savedBadge) savedBadge.style.display = 'none';
      return;
    }

    floatingBar.style.display = 'block';
    floatingBar.classList.add('is-visible');
    if (mobileFloatingBar) mobileFloatingBar.classList.add('cart-active');

    // Update live cart summary line (count and subtotal)
    const cartCountEl = document.getElementById('unified-cart-count');
    if (cartCountEl) cartCountEl.textContent = `${totalItems} ITEM${totalItems === 1 ? '' : 'S'}`;
    const cartSubtotalEl = document.getElementById('unified-cart-subtotal');
    if (cartSubtotalEl) cartSubtotalEl.textContent = `₹${Math.round(subtotal)}`;
    const cartBtnText = document.getElementById('unified-cart-btn-text');
    if (cartBtnText) cartBtnText.textContent = 'VIEW CART';

    const offerBreakdown = precomputedBreakdown || getCartOfferBreakdown(cart, appliedPromo, settings);
    const mainBaseSubtotal = offerBreakdown.mainDealEligibleSubtotal;
    const dealsEval = offerBreakdown.mainDealsEval || evaluateUnlockedDeals(mainBaseSubtotal, settings);
    const minOrder = dealsEval.minSpend;
    const discountPct = dealsEval.discountPct;
    const barText = document.getElementById('unlocked-bar-text');
    const barFill = document.getElementById('unlocked-progress-fill');
    const barIcon = document.getElementById('unlocked-bar-icon');
    const trackEl = document.getElementById('unlocked-progress-track');

    const isUnlocked = dealsEval.isUnlocked;

    // Dynamically toggle lock icons strictly per outlet offer base
    const activeCornerDealUnlocked = Boolean(
      activeCornerPageId &&
      offerBreakdown.cornerDeals &&
      offerBreakdown.cornerDeals[activeCornerPageId]?.unlocked
    );
    document.querySelectorAll('.meta-deal-price i').forEach(icon => {
      const isCornerCardIcon = Boolean(icon.closest('.corner-recipe-card, #corner-page-grid'));
      const iconUnlocked = isCornerCardIcon ? activeCornerDealUnlocked : isUnlocked;
      if (iconUnlocked) {
        icon.classList.remove('fa-lock');
        icon.classList.add('fa-lock-open');
        icon.style.color = '#10b981';
      } else {
        icon.classList.remove('fa-lock-open');
        icon.classList.add('fa-lock');
        icon.style.color = '';
      }
    });

    if (offerBreakdown.orderScope === 'outside_only') {
      const activeCornerDeals = Object.values(offerBreakdown.cornerDeals || {}).filter(d => d && d.baseSubtotal > 0);
      if (activeCornerDeals.length === 1) {
        const cDeal = activeCornerDeals[0];
        if (trackEl) trackEl.style.display = '';
        if (cDeal.unlocked) {
          floatingBar.classList.add('is-unlocked');
          if (barIcon) barIcon.textContent = '🎉';
          if (savedBadge) {
            savedBadge.textContent = `Saved ₹${cDeal.discount}`;
            savedBadge.style.display = 'inline-flex';
          }
          if (barText) {
            barText.innerHTML = `🎉 <strong>${escapeHtml(cDeal.cornerName)} Deal Unlocked!</strong> Save <span class="unlocked-bar-highlight">₹${cDeal.discount}</span>`;
          }
          if (barFill) {
            barFill.style.width = '100%';
            barFill.classList.add('is-full');
          }
        } else {
          if (savedBadge) savedBadge.style.display = 'none';
          floatingBar.classList.remove('is-unlocked');
          if (barIcon) barIcon.textContent = '🔒';
          const cNeeded = Math.max(0, Math.round(cDeal.minOrder - cDeal.baseSubtotal));
          const cPct = Math.min(100, Math.max(8, Math.round((cDeal.baseSubtotal / cDeal.minOrder) * 100)));
          if (barText) {
            barText.innerHTML = `Add <strong>₹${cNeeded}</strong> more at ${escapeHtml(cDeal.cornerName)} to unlock <span class="unlocked-bar-highlight">${cDeal.discountPct}% OFF</span>!`;
          }
          if (barFill) {
            barFill.style.width = `${cPct}%`;
            barFill.classList.remove('is-full');
          }
        }
      } else {
        if (savedBadge) savedBadge.style.display = 'none';
        if (trackEl) trackEl.style.display = 'none';
        floatingBar.classList.remove('is-unlocked');
        if (barIcon) barIcon.textContent = '🏪';
        if (barText) {
          if (offerBreakdown.outsideCornerIds.length === 1) {
            const onlyCorner = offerBreakdown.cornersMap?.get(offerBreakdown.outsideCornerIds[0]);
            const cornerDelivFee = Number(offerBreakdown.deliveryFee || 0);
            barText.innerHTML = cornerDelivFee <= 0
              ? `${escapeHtml(onlyCorner?.name || 'Partner Corner')} • <span class="unlocked-bar-highlight">Free Corner Delivery</span>`
              : `${escapeHtml(onlyCorner?.name || 'Partner Corner')} • Separate corner basket`;
          } else {
            barText.innerHTML = 'Partner Corner Basket • Separate corner offers apply';
          }
        }
      }
      return;
    }

    if (isEnabled) {
      if (trackEl) trackEl.style.display = '';
      if (isUnlocked) {
        const wasUnlocked = floatingBar.classList.contains('is-unlocked');
        if (!wasUnlocked) {
          floatingBar.classList.add('bar-bump');
          setTimeout(() => floatingBar.classList.remove('bar-bump'), 320);
          if ('vibrate' in navigator) {
            try { navigator.vibrate([12, 35, 18]); } catch {}
          }
        }
        floatingBar.classList.add('is-unlocked');
        if (barIcon) barIcon.textContent = '🎉';
        const savings = Number(offerBreakdown.mainDealDiscount || Math.round((mainBaseSubtotal * discountPct) / 100));
        if (savedBadge) {
          savedBadge.textContent = `Saved ₹${savings}`;
          savedBadge.style.display = 'inline-flex';
        }
        if (barText) {
          barText.innerHTML = `🎉 <strong>Deals Unlocked!</strong> You save <span class="unlocked-bar-highlight">₹${savings}</span>${offerBreakdown.hasOutsideCorners ? ' (Main Kitchen)' : ''}`;
        }
        if (barFill) {
          barFill.style.width = '100%';
          barFill.classList.add('is-full');
        }
      } else {
        if (savedBadge) savedBadge.style.display = 'none';
        floatingBar.classList.remove('is-unlocked');
        if (barIcon) barIcon.textContent = '🔒';
        const needed = Math.max(0, Math.round(minOrder - mainBaseSubtotal));
        const pct = Math.min(100, Math.max(8, Math.round((mainBaseSubtotal / minOrder) * 100)));
        const customSubtext = (settings.unlockedDealsSubtext || '').trim();
        if (barText) {
          if (offerBreakdown.hasOutsideCorners) {
            barText.innerHTML = `Add <strong>₹${needed}</strong> more in Main Kitchen to unlock <span class="unlocked-bar-highlight">${discountPct}% OFF</span>!`;
          } else if (customSubtext && !/^Shop for ₹\d+ to unlock special menu prices!$/i.test(customSubtext)) {
            barText.innerHTML = `${escapeHtml(customSubtext)} (Add <strong>₹${needed}</strong> more for <span class="unlocked-bar-highlight">${discountPct}% OFF</span>!)`;
          } else {
            barText.innerHTML = `Add <strong>₹${needed}</strong> more to unlock <span class="unlocked-bar-highlight">${discountPct}% OFF</span> special prices!`;
          }
        }
        if (barFill) {
          barFill.style.width = `${pct}%`;
          barFill.classList.remove('is-full');
        }
      }
    } else {
      // Unlocked deals disabled in settings: Show Free Delivery progress or quality subtext
      if (savedBadge) savedBadge.style.display = 'none';
      if (trackEl) trackEl.style.display = 'none';
      floatingBar.classList.remove('is-unlocked');
      if (barIcon) barIcon.textContent = '🛒';

      const isFreeDeliveryEnabled = settings.freeDeliveryEnabled !== false;
      const freeDeliveryThreshold = Number(settings.freeDeliveryThreshold !== undefined ? settings.freeDeliveryThreshold : 250);
      if (barText) {
        if (isFreeDeliveryEnabled && freeDeliveryThreshold > 0 && subtotal < freeDeliveryThreshold) {
          const neededForFree = Math.round(freeDeliveryThreshold - subtotal);
          barText.innerHTML = `Add <strong>₹${neededForFree}</strong> more for <span class="unlocked-bar-highlight">FREE Delivery</span>!`;
        } else if (isFreeDeliveryEnabled && (freeDeliveryThreshold === 0 || subtotal >= freeDeliveryThreshold)) {
          barText.innerHTML = `🎉 <span class="unlocked-bar-highlight">FREE Delivery Unlocked!</span>`;
        } else {
          barText.innerHTML = `Fresh & hot • Handcrafted with care`;
        }
      }
    }
  }

  // Drawer Open/Close
  function openCartDrawerInternal() {
    if (cartDrawer) cartDrawer.classList.add('open');
    if (cartDrawerBackdrop) cartDrawerBackdrop.classList.add('open');
    syncPageScrollLock();
    if (typeof prewarmTurnstile === 'function') prewarmTurnstile();

    // Auto-prefill active offer code only when basket has Main/store-promo-eligible items
    const settings = dataService.getSettings();
    const isOfferActive = settings.offerActive !== false;
    const activeCode = (settings.offerCode || 'SAVERA20').trim().toUpperCase();
    const drawerBreakdown = getCartOfferBreakdown(cart, appliedPromo, settings);
    const canPrefillStorePromo = !Array.isArray(cart) || cart.length === 0
      || drawerBreakdown.mainCouponEligibleSubtotal > 0
      || drawerBreakdown.outsideCornerIds.some((cid) => {
        const c = drawerBreakdown.cornersMap?.get(cid);
        return Boolean(c && settings.cornersCouponsMasterEnabled !== false && c.promoAllowed && !c.promoCode);
      });
    if (cartPromoInput) {
      const curVal = cartPromoInput.value.trim().toUpperCase();
      if (canPrefillStorePromo && isOfferActive && activeCode) {
        if (!appliedPromo && (!curVal || curVal === (lastAutoPrefilledPromoCode || activeCode))) {
          cartPromoInput.value = activeCode;
          lastAutoPrefilledPromoCode = activeCode;
        }
      } else if (!canPrefillStorePromo && !appliedPromo && curVal === (lastAutoPrefilledPromoCode || activeCode)) {
        cartPromoInput.value = '';
        lastAutoPrefilledPromoCode = null;
      }
    }

    renderCartAddresses();
    if (typeof updateCartUI === 'function') updateCartUI();
  }

  function openCartDrawer() {
    openCartDrawerInternal();
    backNav.pushStep('cart-drawer', () => closeCartDrawerInternal(), () => openCartDrawerInternal());
  }

  function closeCartDrawerInternal() {
    if (cartDrawer) cartDrawer.classList.remove('open');
    if (cartDrawerBackdrop) cartDrawerBackdrop.classList.remove('open');
    syncPageScrollLock();
  }

  function closeCartDrawer() {
    if (backNav.isTopStep('cart-drawer')) {
      backNav.stepBack();
    } else {
      closeCartDrawerInternal();
      backNav.removeStepDirect('cart-drawer');
    }
  }

  if (cartTriggerBtn) cartTriggerBtn.addEventListener('click', openCartDrawer);
  if (cartCloseBtn) cartCloseBtn.addEventListener('click', closeCartDrawer);
  if (cartDrawerBackdrop) cartDrawerBackdrop.addEventListener('click', closeCartDrawer);

  // Floating Glass Bottom Navigation Listeners (Tailored for Web Food Ordering)
  const navBtnHome = document.getElementById('nav-btn-home');
  const navBtnMenu = document.getElementById('nav-btn-menu');
  const navBtnCorners = document.getElementById('nav-btn-corners');
  const mobileNavCorners = document.getElementById('mobile-nav-corners');
  const navBtnCategory = document.getElementById('nav-btn-category') || document.getElementById('nav-btn-categories');
  const navBtnOffers = document.getElementById('nav-btn-offers');
  const navBtnTrack = document.getElementById('nav-btn-track');
  const navBtnCart = document.getElementById('nav-btn-cart');
  const navBtnProfile = document.getElementById('nav-btn-profile');
  const capsuleProfileLabel = document.getElementById('capsule-profile-label');
  const navCircleProfile = document.getElementById('nav-circle-profile') || document.getElementById('nav-circle-action');
  const navCircleAction = document.getElementById('nav-circle-action');
  const capsuleBtns = document.querySelectorAll('.capsule-nav-btn');

  function setActiveCapsuleBtn(btn) {
    capsuleBtns.forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
  }

  let cachedMenuSectionOffset = null;
  window.addEventListener('resize', () => { cachedMenuSectionOffset = null; }, { passive: true });

  function syncCapsuleNavWithScroll() {
    // If a modal or drawer is open, keep its button active
    if (cartDrawer && cartDrawer.classList.contains('open')) {
      if (navBtnCart) setActiveCapsuleBtn(navBtnCart);
      return;
    }
    const catViewallModal = document.getElementById('cat-viewall-modal');
    if (catViewallModal && catViewallModal.classList.contains('open')) {
      if (navBtnCategory) setActiveCapsuleBtn(navBtnCategory);
      return;
    }
    if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) {
      if (navBtnOffers) setActiveCapsuleBtn(navBtnOffers);
      return;
    }
    if ((cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) ||
        (cornerPageView && cornerPageView.classList.contains('open'))) {
      if (navBtnCorners) setActiveCapsuleBtn(navBtnCorners);
      return;
    }
    if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) {
      setActiveCapsuleBtn(navBtnTrack);
      return;
    }
    if (modalMyOrdersBackdrop && modalMyOrdersBackdrop.classList.contains('open')) {
      setActiveCapsuleBtn(navBtnTrack);
      return;
    }
    if (authModalBackdrop && authModalBackdrop.classList.contains('open')) {
      if (navBtnProfile) setActiveCapsuleBtn(navBtnProfile);
      return;
    }
    if (cachedMenuSectionOffset === null) {
      const menuSec = document.getElementById('menu-section');
      cachedMenuSectionOffset = menuSec ? menuSec.offsetTop : 0;
    }
    const scrollPos = window.scrollY + 200;
    if (cachedMenuSectionOffset && scrollPos >= cachedMenuSectionOffset - 100) {
      setActiveCapsuleBtn(navBtnMenu);
    } else {
      setActiveCapsuleBtn(navBtnHome);
    }
  }

  // ==========================================
  // STOREFRONT CORNERS MODAL (Live Track Style Dialog)
  // ==========================================
  function getCornerModalCartQtyMap() {
    const map = new Map();
    if (Array.isArray(cart)) {
      for (let i = 0; i < cart.length; i++) {
        const it = cart[i];
        if (it && it.id) {
          map.set(String(it.id), (map.get(String(it.id)) || 0) + (Number(it.quantity) || 0));
        }
      }
    }
    return map;
  }

  function formatCornerPrepChipText(cornerPrep) {
    if (!cornerPrep) return '⏱️ 15–20 mins';
    if (cornerPrep.minMins === 0 && cornerPrep.maxMins === 0) return '⚡ Instant Ready';
    return `⏱️ ${cornerPrep.shortLabel}`;
  }

  function syncCornersModalCartUI() {
    if (!cornersModalBackdrop) return;
    const totalCount = Array.isArray(cart) ? cart.reduce((acc, i) => acc + (Number(i.quantity) || 0), 0) : 0;
    const subtotal = Array.isArray(cart) ? cart.reduce((acc, i) => acc + ((Number(i.price) || 0) * (Number(i.quantity) || 0)), 0) : 0;
    if (cornersModalCartBar) {
      if (totalCount > 0) {
        const cntEl = document.getElementById('corners-modal-cart-count');
        const totEl = document.getElementById('corners-modal-cart-total');
        if (cntEl) cntEl.textContent = `${totalCount} ${totalCount === 1 ? 'item' : 'items'} in basket`;
        if (totEl) totEl.textContent = `₹${Math.round(subtotal)}`;
        cornersModalCartBar.style.display = 'flex';
      } else {
        cornersModalCartBar.style.display = 'none';
      }
    }
    if (!cornersModalBackdrop.classList.contains('open') || !cornersModalDetail || cornersModalDetail.style.display === 'none') {
      return;
    }
    const qtyMap = getCornerModalCartQtyMap();
    const allDishes = typeof dataService.getDishes === 'function' ? (dataService.getDishes() || []) : [];
    const cornersMap = typeof dataService.getCornersMap === 'function' ? dataService.getCornersMap() : new Map();
    const activeCorner = activeCornerModalId ? cornersMap.get(String(activeCornerModalId).toLowerCase()) : null;
    const isCornerOpen = !activeCorner || activeCorner.cornerType === 'personal' || ((activeCorner.isOpenByCorner ?? activeCorner.isOpen) !== false);

    cornersModalDetail.querySelectorAll('.corner-dish-action-col[data-corner-dish-id]').forEach(col => {
      const dishId = col.getAttribute('data-corner-dish-id');
      if (!dishId) return;
      const dish = allDishes.find(d => String(d.id) === String(dishId));
      const qty = qtyMap.get(String(dishId)) || 0;
      const isSoldOut = dish ? (dish.inStock === false) : false;
      const sched = dish ? getDishScheduleStatus(dish, new Date()) : { isAvailable: true };
      const canAdd = isCornerOpen && !isSoldOut && sched.isAvailable;

      if (qty > 0) {
        col.innerHTML = `
          <div class="corner-dish-stepper">
            <button type="button" class="corner-dish-step-btn" data-step="-1" aria-label="Decrease quantity">−</button>
            <span class="corner-dish-step-qty">${qty}</span>
            <button type="button" class="corner-dish-step-btn" data-step="1" aria-label="Increase quantity">+</button>
          </div>
        `;
      } else {
        const label = !isCornerOpen ? 'Closed' : (isSoldOut ? 'Sold Out' : (!sched.isAvailable ? 'Later' : 'Add +'));
        col.innerHTML = `<button type="button" class="corner-dish-add-btn ${canAdd ? '' : 'is-disabled'}" data-corner-add="1">${label}</button>`;
      }
    });
  }

  function getCornerDishesForStorefront(cornerId, allDishes = [], allCats = []) {
    const cid = String(cornerId || '').trim().toLowerCase();
    if (!cid) return [];
    const cornerCats = (Array.isArray(allCats) ? allCats : []).filter(
      c => String(c?.cornerId || c?.corner_id || '').trim().toLowerCase() === cid
    );
    const cornerCatKeys = new Set();
    cornerCats.forEach(c => {
      if (c?.id) cornerCatKeys.add(String(c.id).trim().toLowerCase());
      if (c?.slug) cornerCatKeys.add(String(c.slug).trim().toLowerCase());
    });
    return (Array.isArray(allDishes) ? allDishes : []).filter(d => {
      if (!d) return false;
      const dCid = String(d.cornerId || d.corner_id || '').trim().toLowerCase();
      if (dCid) return dCid === cid;
      const dCat = String(d.category || '').trim().toLowerCase();
      return Boolean(dCat && cornerCatKeys.has(dCat));
    });
  }

  function renderCornersModal() {
    if (!cornersModalDirectory || !cornersModalList || !cornersModalDetail) return;
    const rawEnabled = typeof dataService.getKitchenEnabledCorners === 'function'
      ? dataService.getKitchenEnabledCorners()
      : [];
    const mainImgUrl = typeof dataService.getMainCornerImage === 'function'
      ? dataService.getMainCornerImage()
      : '/savera-logo.png';
    const mainPrepRange = typeof dataService.getKitchenPrepTimeRange === 'function'
      ? dataService.getKitchenPrepTimeRange()
      : null;
    const allDishes = typeof dataService.getDishes === 'function' ? (dataService.getDishes() || []) : [];
    const allCats = typeof dataService.getCategories === 'function' ? (dataService.getCategories() || []) : [];

    // Prioritize Open corners ahead of Closed corners while keeping admin sortOrder
    const enabledCorners = [...rawEnabled].sort((a, b) => {
      const aOpen = a.cornerType === 'personal' || ((a.isOpenByCorner ?? a.isOpen) !== false);
      const bOpen = b.cornerType === 'personal' || ((b.isOpenByCorner ?? b.isOpen) !== false);
      if (aOpen !== bOpen) return aOpen ? -1 : 1;
      return (Number(a.sortOrder || 0) - Number(b.sortOrder || 0)) || String(a.name || '').localeCompare(String(b.name || ''));
    });

    const selectedCorner = activeCornerModalId
      ? enabledCorners.find(c => String(c.id).toLowerCase() === String(activeCornerModalId).toLowerCase())
      : null;

    if (!selectedCorner) {
      activeCornerModalId = null;
      activeCornerModalCategory = 'all';
      cornersModalDetail.style.display = 'none';
      cornersModalDetail.innerHTML = '';
      cornersModalDirectory.style.display = 'block';

      if (enabledCorners.length === 0) {
        cornersModalList.innerHTML = '';
        delete cornersModalList.dataset.renderSig;
        if (cornersModalEmpty) cornersModalEmpty.style.display = 'block';
        syncCornersModalCartUI();
        return;
      }

      if (cornersModalEmpty) cornersModalEmpty.style.display = 'none';
      const cornerCardsData = enabledCorners.map(corner => {
        const cid = String(corner.id || '').trim().toLowerCase();
        const isPersonal = corner.cornerType === 'personal';
        const isOpen = isPersonal || ((corner.isOpenByCorner ?? corner.isOpen) !== false);
        const imgUrl = typeof dataService.sanitizeCornerImageUrl === 'function'
          ? dataService.sanitizeCornerImageUrl(corner.image, mainImgUrl)
          : (corner.image || mainImgUrl);
        const cornerPrep = resolveCornerPrepTimeRange(corner, mainPrepRange);
        const prepChipText = formatCornerPrepChipText(cornerPrep);
        const distLabel = isPersonal ? 'Inside Savera' : (formatCornerDistanceLabel(corner) || 'Partner Outlet');
        const delivChip = corner.cornerType === 'outside'
          ? (corner.cornerOnlyDeliveryMode === 'free'
              ? 'Free Delivery'
              : (corner.cornerOnlyDeliveryMode === 'fixed'
                  ? `₹${Math.round(Number(corner.cornerOnlyDeliveryFee) || 0)} Delivery`
                  : ''))
          : '';
        const cornerDishCount = getCornerDishesForStorefront(cid, allDishes, allCats).length;
        const promoCode = (corner.promoAllowed && corner.promoCode) ? String(corner.promoCode) : '';
        return {
          cid,
          isPersonal,
          isOpen,
          imgUrl,
          cornerPrep,
          prepChipText,
          distLabel,
          delivChip,
          cornerDishCount,
          promoCode,
          name: corner.name || 'Food Corner'
        };
      });

      const listRenderSig = cornerCardsData.map(c =>
        `${c.cid}|${c.name}|${c.isPersonal ? 1 : 0}|${c.isOpen ? 1 : 0}|${c.imgUrl}|${c.prepChipText}|${c.distLabel}|${c.delivChip}|${c.cornerDishCount}|${c.promoCode}`
      ).join(';;');

      if (cornersModalList.dataset.renderSig === listRenderSig && cornersModalList.children.length === cornerCardsData.length) {
        syncCornersModalCartUI();
        return;
      }
      cornersModalList.dataset.renderSig = listRenderSig;

      cornersModalList.innerHTML = cornerCardsData.map(c => {
        const promoHtml = c.promoCode
          ? `<span class="corner-showcase-promo">Promo: ${escapeHtml(c.promoCode)}</span>`
          : '';
        const safeName = escapeHtml(c.name);

        return `
          <button type="button" class="corner-showcase-card ${c.isOpen ? 'is-open' : 'is-closed'}" data-corner-open-id="${escapeHtml(c.cid)}" aria-label="Open ${safeName}">
            <div class="corner-showcase-media">
              <img src="${escapeHtml(c.imgUrl)}" alt="${safeName}" class="corner-showcase-img" loading="lazy" onerror="if(this.src.indexOf('/savera-logo.png')===-1){this.src='/savera-logo.png';}" />
              <div class="corner-showcase-scrim" aria-hidden="true"></div>
              <div class="corner-showcase-top-row">
                <span class="corner-showcase-type-pill ${c.isPersonal ? 'is-personal' : ''}">
                  <i class="fa-solid ${c.isPersonal ? 'fa-kitchen-set' : 'fa-location-dot'}"></i>
                  ${escapeHtml(c.distLabel)}
                </span>
                <span class="corner-showcase-status-pill ${c.isOpen ? 'is-open' : 'is-closed'}">${c.isOpen ? 'Open Now' : 'Closed'}</span>
              </div>
              <div class="corner-showcase-bottom-row">
                <span class="corner-showcase-prep-pill">${escapeHtml(c.prepChipText)}</span>
                ${c.delivChip ? `<span class="corner-showcase-deliv-pill">${escapeHtml(c.delivChip)}</span>` : ''}
              </div>
            </div>
            <div class="corner-showcase-body">
              <div class="corner-showcase-text">
                <h4 class="corner-showcase-name">${safeName}</h4>
                <div class="corner-showcase-meta">
                  <span>🍽️ ${c.cornerDishCount} ${c.cornerDishCount === 1 ? 'Dish' : 'Dishes'}</span>
                  <span class="corner-showcase-meta-dot">•</span>
                  <span>${escapeHtml(c.cornerPrep ? `Prep ${c.cornerPrep.shortLabel}` : 'Freshly Made')}</span>
                  ${promoHtml}
                </div>
              </div>
              <span class="corner-showcase-open-pill">
                ${c.isOpen ? 'Open' : 'View'} <i class="fa-solid fa-arrow-right"></i>
              </span>
            </div>
          </button>
        `;
      }).join('');

      cornersModalList.querySelectorAll('.corner-showcase-card[data-corner-open-id]').forEach(cardBtn => {
        cardBtn.addEventListener('click', () => {
          const targetCid = cardBtn.getAttribute('data-corner-open-id');
          if (!targetCid) return;
          if (typeof openCornerPage === 'function' && cornerPageView) {
            closeCornersModalInternal();
            if (backNav && typeof backNav.removeStepDirect === 'function') {
              backNav.removeStepDirect('corners-modal');
            }
            openCornerPage(targetCid, { fromDirectory: true });
            return;
          }
          activeCornerModalId = targetCid;
          activeCornerModalCategory = 'all';
          renderCornersModal();
          if (cornersModalScrollBody) cornersModalScrollBody.scrollTop = 0;
        });
      });

      syncCornersModalCartUI();
      return;
    }

    // View B: Fast In-Modal Corner Menu
    cornersModalDirectory.style.display = 'none';
    cornersModalDetail.style.display = 'block';

    const cid = String(selectedCorner.id || '').trim().toLowerCase();
    const isPersonal = selectedCorner.cornerType === 'personal';
    const isOpen = isPersonal || ((selectedCorner.isOpenByCorner ?? selectedCorner.isOpen) !== false);
    const imgUrl = typeof dataService.sanitizeCornerImageUrl === 'function'
      ? dataService.sanitizeCornerImageUrl(selectedCorner.image, mainImgUrl)
      : (selectedCorner.image || mainImgUrl);
    const cornerPrep = resolveCornerPrepTimeRange(selectedCorner, mainPrepRange);
    const prepChipText = formatCornerPrepChipText(cornerPrep);
    const distLabel = isPersonal ? 'Inside Savera Kitchen' : (formatCornerDistanceLabel(selectedCorner) || 'Partner Outlet');
    const delivText = selectedCorner.cornerType === 'outside'
      ? (selectedCorner.cornerOnlyDeliveryMode === 'free'
          ? 'Free Corner Delivery'
          : (selectedCorner.cornerOnlyDeliveryMode === 'fixed'
              ? `₹${Math.round(Number(selectedCorner.cornerOnlyDeliveryFee) || 0)} Delivery`
              : 'Standard Delivery'))
      : 'Main Kitchen Menu';

    const cornerDishes = getCornerDishesForStorefront(cid, allDishes, allCats);

    // Build category tabs from dishes in this corner
    const catMap = new Map();
    for (const d of cornerDishes) {
      const slug = String(d.category || 'other').trim().toLowerCase();
      if (!catMap.has(slug)) {
        const catObj = allCats.find(c => (c.slug || c.id?.replace(/^cat-/, '')) === slug || c.id === d.category);
        const label = catObj?.name || d.categoryName || (slug ? slug.replace(/-/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase()) : 'Menu');
        catMap.set(slug, { slug, label, count: 0 });
      }
      catMap.get(slug).count += 1;
    }
    const cornerCats = Array.from(catMap.values());
    if (activeCornerModalCategory !== 'all' && !catMap.has(activeCornerModalCategory)) {
      activeCornerModalCategory = 'all';
    }

    const filteredDishes = activeCornerModalCategory === 'all'
      ? cornerDishes
      : cornerDishes.filter(d => String(d.category || 'other').trim().toLowerCase() === activeCornerModalCategory);

    const qtyMap = getCornerModalCartQtyMap();
    const now = new Date();
    const safeName = escapeHtml(selectedCorner.name || 'Food Corner');

    const catTabsHtml = cornerCats.length > 1
      ? `
        <div class="corners-detail-cats" role="tablist" aria-label="Corner Categories">
          <button type="button" class="corners-cat-pill ${activeCornerModalCategory === 'all' ? 'active' : ''}" data-corner-cat="all">All (${cornerDishes.length})</button>
          ${cornerCats.map(cat => `
            <button type="button" class="corners-cat-pill ${activeCornerModalCategory === cat.slug ? 'active' : ''}" data-corner-cat="${escapeHtml(cat.slug)}">${escapeHtml(cat.label)} (${cat.count})</button>
          `).join('')}
        </div>
      `
      : '';

    const dishesHtml = filteredDishes.length > 0
      ? filteredDishes.map(dish => {
          const safeDishId = escapeHtml(String(dish.id));
          const dishName = escapeHtml(dish.name || 'Special Dish');
          const rawImg = (typeof sanitizeDishImageUrl === 'function')
            ? sanitizeDishImageUrl(dish.image || '/biryani-plate-1.png')
            : (dish.image || '/biryani-plate-1.png');
          const safeDishImg = escapeHtml(rawImg);
          const priceNum = Math.round(Number(dish.price) || 0);
          const origNum = (dish.originalPrice && Number(dish.originalPrice) > priceNum) ? Math.round(Number(dish.originalPrice)) : 0;
          const isSoldOut = dish.inStock === false;
          const sched = getDishScheduleStatus(dish, now);
          const isUnavailable = !isOpen || isSoldOut || !sched.isAvailable;
          const dishQty = qtyMap.get(String(dish.id)) || 0;
          const dishTime = String(dish.time || '').trim() || (cornerPrep ? cornerPrep.shortLabel : '');
          const statusSub = isSoldOut
            ? 'Sold Out'
            : (!sched.isAvailable ? (sched.countdownText || sched.message || 'Not serving now') : '');
          const descText = statusSub || String(dish.desc || dish.description || '').trim();
          const btnLabel = !isOpen ? 'Closed' : (isSoldOut ? 'Sold Out' : (!sched.isAvailable ? 'Later' : 'Add +'));

          return `
            <article class="corner-dish-row ${isUnavailable ? 'is-unavailable' : ''}" data-corner-dish-row="${safeDishId}">
              <div class="corner-dish-tap-area" role="button" tabindex="0" data-open-dish-id="${safeDishId}">
                <div class="corner-dish-thumb-wrap">
                  <img src="${safeDishImg}" alt="${dishName}" class="corner-dish-thumb" loading="lazy" onerror="if(this.src.indexOf('/biryani-plate-1.png')===-1){this.src='/biryani-plate-1.png';}" />
                </div>
                <div class="corner-dish-info">
                  ${dish.badge ? `<span class="corner-dish-badge">${escapeHtml(dish.badge)}</span>` : ''}
                  <h4 class="corner-dish-name">${dishName}</h4>
                  <div class="corner-dish-sub">
                    ${dishTime ? `<span>⏱️ ${escapeHtml(dishTime)}</span>` : ''}
                    ${descText ? `<span>${dishTime ? '• ' : ''}${escapeHtml(descText.slice(0, 48))}${descText.length > 48 ? '…' : ''}</span>` : ''}
                  </div>
                  <div class="corner-dish-price-row">
                    <span class="corner-dish-price">₹${priceNum}</span>
                    ${origNum ? `<span class="corner-dish-strike">₹${origNum}</span>` : ''}
                  </div>
                </div>
              </div>
              <div class="corner-dish-action-col" data-corner-dish-id="${safeDishId}">
                ${dishQty > 0 ? `
                  <div class="corner-dish-stepper">
                    <button type="button" class="corner-dish-step-btn" data-step="-1" aria-label="Decrease quantity">−</button>
                    <span class="corner-dish-step-qty">${dishQty}</span>
                    <button type="button" class="corner-dish-step-btn" data-step="1" aria-label="Increase quantity">+</button>
                  </div>
                ` : `
                  <button type="button" class="corner-dish-add-btn ${isUnavailable ? 'is-disabled' : ''}" data-corner-add="1">${btnLabel}</button>
                `}
              </div>
            </article>
          `;
        }).join('')
      : `<div class="corners-detail-empty">No items published in this corner yet.</div>`;

    cornersModalDetail.innerHTML = `
      <div class="corners-detail-topbar">
        <button type="button" class="corners-detail-back-btn" id="corners-modal-back-btn">
          <i class="fa-solid fa-arrow-left"></i> All Corners
        </button>
      </div>
      <div class="corners-detail-hero">
        <img src="${escapeHtml(imgUrl)}" alt="${safeName}" class="corners-detail-hero-img" loading="lazy" onerror="if(this.src.indexOf('/savera-logo.png')===-1){this.src='/savera-logo.png';}" />
        <div class="corners-detail-hero-scrim" aria-hidden="true"></div>
        <div class="corners-detail-hero-content">
          <div class="corners-detail-title-row">
            <h3 class="corners-detail-name">${safeName}</h3>
            <span class="corner-showcase-status-pill ${isOpen ? 'is-open' : 'is-closed'}">${isOpen ? 'Open Now' : 'Closed Now'}</span>
          </div>
          <div class="corners-detail-meta-chips">
            <span class="corners-detail-chip is-prep">${escapeHtml(prepChipText)}</span>
            <span class="corners-detail-chip">${escapeHtml(distLabel)}</span>
            <span class="corners-detail-chip">${escapeHtml(delivText)}</span>
          </div>
        </div>
      </div>
      ${catTabsHtml}
      <div class="corners-detail-dishes" id="corners-detail-dishes">
        ${dishesHtml}
      </div>
    `;

    const detailBackBtn = document.getElementById('corners-modal-back-btn');
    if (detailBackBtn) {
      detailBackBtn.addEventListener('click', () => {
        activeCornerModalId = null;
        activeCornerModalCategory = 'all';
        renderCornersModal();
        if (cornersModalScrollBody) cornersModalScrollBody.scrollTop = 0;
      });
    }

    cornersModalDetail.querySelectorAll('.corners-cat-pill[data-corner-cat]').forEach(catBtn => {
      catBtn.addEventListener('click', () => {
        activeCornerModalCategory = catBtn.getAttribute('data-corner-cat') || 'all';
        renderCornersModal();
      });
    });

    cornersModalDetail.querySelectorAll('.corner-dish-tap-area[data-open-dish-id]').forEach(tapEl => {
      const openTargetDish = () => {
        const dishId = tapEl.getAttribute('data-open-dish-id');
        const dish = cornerDishes.find(d => String(d.id) === String(dishId));
        if (dish && typeof openFoodDetail === 'function') {
          openFoodDetail(typeof getEnrichedDishDetail === 'function' ? getEnrichedDishDetail(dish) : dish);
        }
      };
      tapEl.addEventListener('click', openTargetDish);
      tapEl.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          openTargetDish();
        }
      });
    });

    cornersModalDetail.querySelectorAll('.corner-dish-action-col[data-corner-dish-id]').forEach(col => {
      col.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const dishId = col.getAttribute('data-corner-dish-id');
        const dish = cornerDishes.find(d => String(d.id) === String(dishId));
        if (!dish) return;
        const stepBtn = ev.target.closest('.corner-dish-step-btn');
        if (stepBtn) {
          const delta = Number(stepBtn.getAttribute('data-step')) || 0;
          if (delta) updateQuantity(dish.id, delta);
          return;
        }
        const addBtn = ev.target.closest('.corner-dish-add-btn');
        if (addBtn) {
          const dishImg = (typeof sanitizeDishImageUrl === 'function')
            ? sanitizeDishImageUrl(dish.image || '/biryani-plate-1.png')
            : (dish.image || '/biryani-plate-1.png');
          addToCart({
            id: dish.id,
            name: dish.name,
            price: Number(dish.price) || 0,
            image: dishImg,
            cornerId: selectedCorner.id,
            comboItems: dish.comboItems
          }, addBtn, 1);
        }
      });
    });

    syncCornersModalCartUI();
  }

  let lastCornersModalLiveSyncAt = 0;

  function finishCornersModalAnimation(resetInline = true) {
    if (cornersModalAnimTimer) {
      clearTimeout(cornersModalAnimTimer);
      cornersModalAnimTimer = null;
    }
    if (cornersModalBackdrop) {
      cornersModalBackdrop.classList.remove('is-animating');
    }
    if (cornersModalCard) {
      cornersModalCard.classList.remove('is-dragging');
      if (resetInline) {
        cornersModalCard.style.transform = '';
        cornersModalCard.style.opacity = '';
      }
    }
  }

  function beginCornersModalAnimation(resetInlineOnDone = true) {
    if (!cornersModalBackdrop) return;
    const gen = ++cornersModalAnimGen;
    if (cornersModalAnimTimer) {
      clearTimeout(cornersModalAnimTimer);
      cornersModalAnimTimer = null;
    }
    const reducedMotion = typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion || !cornersModalCard) {
      finishCornersModalAnimation(resetInlineOnDone);
      return;
    }
    cornersModalBackdrop.classList.add('is-animating');
    cornersModalAnimTimer = setTimeout(() => {
      if (gen !== cornersModalAnimGen) return;
      finishCornersModalAnimation(resetInlineOnDone);
    }, 300);
  }

  if (cornersModalCard) {
    cornersModalCard.addEventListener('transitionend', (ev) => {
      if (ev.target !== cornersModalCard) return;
      if (ev.propertyName !== 'transform' && ev.propertyName !== 'opacity') return;
      finishCornersModalAnimation(!cornersModalBackdrop?.classList.contains('open'));
    });
  }

  function openCornersModal(cornerIdToOpen = null, skipPushStep = false) {
    if (cornerIdToOpen && cornerPageView && typeof openCornerPage === 'function') {
      openCornerPage(cornerIdToOpen, { fromDirectory: false, skipPushStep });
      return;
    }
    if (!cornersModalBackdrop) return;
    if (cornerPageView && cornerPageView.classList.contains('open')) {
      closeCornerPageInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('corner-page');
    }
    if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) {
      closeOffersModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('offers-modal');
    }
    if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) {
      closeOrderModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('order-modal');
    }
    const myOrdersEl = document.getElementById('modal-my-orders-backdrop');
    if (myOrdersEl && myOrdersEl.classList.contains('open')) {
      closeMyOrdersModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('my-orders-modal');
    }
    const authEl = document.getElementById('auth-modal-backdrop');
    if (authEl && authEl.classList.contains('open')) {
      closeAuthModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('auth-modal');
    }
    if (typeof closeCategoryModal === 'function') {
      const catEl = document.getElementById('cat-viewall-modal');
      if (catEl && catEl.classList.contains('open')) {
        closeCategoryModal(true);
      }
    }

    finishCornersModalAnimation(true);
    activeCornerModalId = cornerIdToOpen || null;
    activeCornerModalCategory = 'all';
    renderCornersModal();

    beginCornersModalAnimation(false);
    cornersModalBackdrop.classList.add('open');
    syncPageScrollLock();
    if (cornersModalScrollBody) cornersModalScrollBody.scrollTop = 0;
    if (navBtnCorners) setActiveCapsuleBtn(navBtnCorners);

    if (!skipPushStep) {
      backNav.pushStep('corners-modal', () => closeCornersModalInternal());
    }

    const cachedCorners = typeof dataService.getKitchenEnabledCorners === 'function'
      ? dataService.getKitchenEnabledCorners()
      : [];
    const cachedDishes = typeof dataService.getDishes === 'function' ? (dataService.getDishes() || []) : [];
    const nowMs = Date.now();
    const shouldForceRefresh = cachedCorners.length === 0 || cachedDishes.length === 0 || (nowMs - lastCornersModalLiveSyncAt > 1500);
    if (shouldForceRefresh) {
      lastCornersModalLiveSyncAt = nowMs;
      Promise.allSettled([
        typeof dataService.fetchPublicCorners === 'function' ? dataService.fetchPublicCorners(true) : Promise.resolve(),
        typeof dataService.syncSettingsFromSupabase === 'function' ? dataService.syncSettingsFromSupabase(true) : Promise.resolve(),
        typeof dataService.syncCategoriesFromSupabase === 'function' ? dataService.syncCategoriesFromSupabase(true) : Promise.resolve(),
        typeof dataService.syncDishesFromSupabase === 'function' ? dataService.syncDishesFromSupabase(true) : Promise.resolve()
      ]).then(() => {
        if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
          renderCornersModal();
        }
      }).catch(() => {});
    }
  }
  window.openCornersModal = openCornersModal;

  function closeCornersModalInternal() {
    if (!cornersModalBackdrop) return;
    beginCornersModalAnimation(true);
    cornersModalBackdrop.classList.remove('open');
    activeCornerModalId = null;
    activeCornerModalCategory = 'all';
    syncPageScrollLock();
    syncCapsuleNavWithScroll();
  }

  function closeCornersModal() {
    if (backNav.isTopStep('corners-modal')) {
      backNav.stepBack();
    } else {
      closeCornersModalInternal();
      backNav.removeStepDirect('corners-modal');
    }
  }

  if (cornersModalClose) {
    cornersModalClose.addEventListener('click', closeCornersModal);
  }
  if (cornersModalBackdrop) {
    cornersModalBackdrop.addEventListener('click', (e) => {
      if (e.target === cornersModalBackdrop) closeCornersModal();
    });
    cornersModalBackdrop.addEventListener('touchmove', (e) => {
      if (e.target === cornersModalBackdrop && e.cancelable) {
        e.preventDefault();
      }
    }, { passive: false });
  }
  if (cornersModalCard) {
    let swipeTracking = false;
    let swipeDragging = false;
    let swipeStartY = 0;
    let swipeStartX = 0;
    let swipeStartTime = 0;
    let swipeDragY = 0;

    cornersModalCard.addEventListener('touchstart', (e) => {
      if (!cornersModalBackdrop || !cornersModalBackdrop.classList.contains('open')) return;
      if (!e.touches || e.touches.length !== 1) return;
      if (cornersModalScrollBody && cornersModalScrollBody.scrollTop !== 0) return;
      const target = e.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('button, a, input, [role="button"]')) return;
      if (!target.closest('#corners-sheet-drag-bar, .corners-modal-header, .corners-detail-topbar, .corners-detail-hero')) return;

      swipeTracking = true;
      swipeDragging = false;
      swipeStartY = e.touches[0].clientY;
      swipeStartX = e.touches[0].clientX;
      swipeStartTime = performance.now();
      swipeDragY = 0;
    }, { passive: true });

    cornersModalCard.addEventListener('touchmove', (e) => {
      if (!swipeTracking || !e.touches || e.touches.length !== 1) return;
      const dy = e.touches[0].clientY - swipeStartY;
      const dx = e.touches[0].clientX - swipeStartX;

      if (!swipeDragging) {
        if (cornersModalScrollBody && cornersModalScrollBody.scrollTop !== 0) {
          swipeTracking = false;
          return;
        }
        if (dy < -6 || Math.abs(dx) > Math.abs(dy) + 6) {
          swipeTracking = false;
          return;
        }
        if (dy <= 6) return;
        swipeDragging = true;
        cornersModalCard.classList.add('is-dragging');
      }

      if (e.cancelable) e.preventDefault();
      swipeDragY = Math.max(0, dy);
      cornersModalCard.style.transform = `translate3d(0, ${swipeDragY}px, 0)`;
    }, { passive: false });

    const finishSwipeGesture = () => {
      if (!swipeTracking) return;
      swipeTracking = false;
      if (!swipeDragging) return;
      swipeDragging = false;

      const elapsed = Math.max(16, performance.now() - swipeStartTime);
      const velocity = swipeDragY / elapsed;
      const shouldDismiss = swipeDragY > 88 || (swipeDragY > 36 && velocity > 0.45);
      cornersModalCard.classList.remove('is-dragging');

      if (shouldDismiss) {
        const reducedMotion = typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (!reducedMotion) {
          cornersModalCard.style.transform = `translate3d(0, ${Math.round(swipeDragY + 80)}px, 0)`;
          cornersModalCard.style.opacity = '0';
        } else {
          cornersModalCard.style.transform = '';
          cornersModalCard.style.opacity = '';
        }
        closeCornersModal();
      } else {
        beginCornersModalAnimation(true);
        cornersModalCard.style.transform = '';
      }
      swipeDragY = 0;
    };

    cornersModalCard.addEventListener('touchend', finishSwipeGesture, { passive: true });
    cornersModalCard.addEventListener('touchcancel', finishSwipeGesture, { passive: true });
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', () => {
        if (!swipeTracking && !swipeDragging) return;
        swipeTracking = false;
        swipeDragging = false;
        swipeDragY = 0;
        cornersModalCard.classList.remove('is-dragging');
        cornersModalCard.style.transform = '';
      });
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden || (!swipeTracking && !swipeDragging)) return;
        swipeTracking = false;
        swipeDragging = false;
        swipeDragY = 0;
        cornersModalCard.classList.remove('is-dragging');
        cornersModalCard.style.transform = '';
      });
    }
  }
  if (btnCornersViewCart) {
    btnCornersViewCart.addEventListener('click', () => {
      closeCornersModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('corners-modal');
      setActiveCapsuleBtn(navBtnCart);
      openCartDrawer();
    });
  }
  if (btnCornersBrowseMain) {
    btnCornersBrowseMain.addEventListener('click', () => {
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) closeCornersModal();
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        closeCornerPageInternal();
        if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('corner-page');
      }
      const menuSec = document.getElementById('menu-section');
      if (menuSec) menuSec.scrollIntoView({ behavior: 'smooth' });
    });
  }

  // ==========================================
  // DEDICATED FULL-SCREEN CORNER STOREFRONT PAGE
  // ==========================================
  function getCornerIdFromHash() {
    try {
      const match = String(window.location.hash || '').match(/^#corner=([^&#?]+)/i);
      return match ? decodeURIComponent(match[1]).trim().toLowerCase() : '';
    } catch {
      return '';
    }
  }

  function updateCornerUrlHash(cornerId) {
    try {
      const targetHash = cornerId ? `#corner=${encodeURIComponent(cornerId)}` : '';
      if (targetHash) {
        if (window.location.hash !== targetHash) {
          window.history.replaceState(window.history.state || {}, document.title, targetHash);
        }
      } else if (/^#corner=/i.test(window.location.hash || '')) {
        window.history.replaceState(
          window.history.state || {},
          document.title,
          window.location.pathname + window.location.search
        );
      }
    } catch {}
  }

  function syncCornerPageCartUI() {
    const totalCount = Array.isArray(cart) ? cart.reduce((acc, i) => acc + (Number(i.quantity) || 0), 0) : 0;
    const subtotal = Array.isArray(cart) ? cart.reduce((acc, i) => acc + ((Number(i.price) || 0) * (Number(i.quantity) || 0)), 0) : 0;
    if (cornerPageTopbarCartCount) {
      cornerPageTopbarCartCount.textContent = String(totalCount);
    }
    if (cornerPageCartBar) {
      if (totalCount > 0 && cornerPageView && cornerPageView.classList.contains('open')) {
        if (cornerPageCartCount) cornerPageCartCount.textContent = `${totalCount} ${totalCount === 1 ? 'item' : 'items'} in basket`;
        if (cornerPageCartTotal) cornerPageCartTotal.textContent = `₹${Math.round(subtotal)}`;
        cornerPageCartBar.style.display = 'block';
      } else {
        cornerPageCartBar.style.display = 'none';
      }
    }
  }

  function buildCornerDishTileHtml(dish, corner, isOpen, settings, now, favDishIds, subtotal, precomputedBreakdown = null) {
    const safeDishId = escapeHtml(String(dish.id));
    const dishName = String(dish.name || 'Special Dish');
    const safeDishName = escapeHtml(dishName);
    const rawCardImg = (typeof sanitizeDishImageUrl === 'function')
      ? sanitizeDishImageUrl(dish.image || '/biryani-plate-1.png')
      : (dish.image || '/biryani-plate-1.png');
    const safeCardImg = escapeHtml(rawCardImg);
    const cornerPortionSel = resolveDishPortion(dish, '', '', { preferInStock: true });
    const activeCornerPortion = cornerPortionSel?.portion || null;
    const rawPrice = Math.max(0, Math.round(Number(activeCornerPortion ? activeCornerPortion.price : dish.price) || 0));
    const origRaw = activeCornerPortion ? activeCornerPortion.originalPrice : dish.originalPrice;
    const origNum = (origRaw && Number(origRaw) > rawPrice) ? Math.round(Number(origRaw)) : 0;
    const cornerPortionPillsHtml = (cornerPortionSel?.variants?.enabled && activeCornerPortion)
      ? buildCardPortionPillsHtml(cornerPortionSel.variants, activeCornerPortion.key)
      : '';
    const cornerPortionKey = activeCornerPortion ? activeCornerPortion.key : '';
    const cornerAddName = escapeHtml(activeCornerPortion ? formatDishNameWithPortion(dishName, activeCornerPortion.label) : dishName);

    const offerBreakdown = precomputedBreakdown || getCartOfferBreakdown(cart, appliedPromo, settings);
    const cornerDishRef = corner?.id ? { ...dish, cornerId: corner.id } : dish;
    const dealState = getDishDealVisualState(cornerDishRef, offerBreakdown, settings);
    let priceHtml = `₹${rawPrice}`;
    if (dealState.showDeal) {
      const lockIcon = dealState.isUnlocked ? 'fa-lock-open' : 'fa-lock';
      const discountPct = Number(dealState.discountPct || 15);
      const dealPrice = Math.max(1, Math.round(rawPrice * (1 - discountPct / 100)));
      priceHtml = `<span class="meta-deal-price" title="Unlock on orders ₹${dealState.minOrder}+"><i class="fa-solid ${lockIcon}" style="font-size:0.75em; margin-right:3px;"></i>₹${dealPrice}</span><span class="meta-strike-price">₹${rawPrice}</span>`;
    } else if (origNum) {
      priceHtml = `₹${rawPrice} <span class="meta-strike-price">₹${origNum}</span>`;
    }

    const isSoldOut = dish.inStock === false;
    const sched = getDishScheduleStatus(dish, now);
    const isUnavailable = !isOpen || isSoldOut || !sched.isAvailable;
    const isComboItem = isComboDish(dish);
    const dIdLower = String(dish.id || '').trim().toLowerCase();
    const dNameLower = dishName.trim().toLowerCase();
    const isFav = Boolean((dIdLower && favDishIds.has(dIdLower)) || (dNameLower && favDishIds.has(dNameLower)));

    const extraClasses = [
      'corner-recipe-card',
      'food-card',
      isComboItem ? 'is-combo-dish' : '',
      isFav ? 'is-favorite' : '',
      !isOpen ? 'is-corner-closed' : '',
      isSoldOut ? 'is-out-of-stock' : '',
      (!isSoldOut && sched.status === 'countdown') ? 'is-scheduled-countdown' : '',
      (!isSoldOut && (sched.status === 'day_inactive' || sched.status === 'ended_today')) ? 'is-scheduled-inactive' : ''
    ].filter(Boolean).join(' ');

    let statusPillHtml = '';
    if (isSoldOut) {
      statusPillHtml = `<span class="recipe-card-stock-pill">Back Soon</span>`;
    } else if (!isOpen) {
      statusPillHtml = `<span class="recipe-card-stock-pill">Closed</span>`;
    } else if (!sched.isAvailable) {
      if (sched.status === 'countdown') {
        statusPillHtml = `<span class="recipe-card-schedule-pill countdown-pill" data-dish-id="${safeDishId}"><i class="fa-solid fa-clock"></i> <span class="countdown-ticker" data-dish-id="${safeDishId}">${escapeHtml(sched.countdownText || '')}</span></span>`;
      } else if (sched.status === 'day_inactive') {
        statusPillHtml = `<span class="recipe-card-schedule-pill day-pill" data-dish-id="${safeDishId}"><i class="fa-regular fa-calendar-day"></i> <span>${escapeHtml(sched.badgeText || 'Special Days')}</span></span>`;
      } else if (sched.status === 'ended_today') {
        statusPillHtml = `<span class="recipe-card-schedule-pill ended-pill" data-dish-id="${safeDishId}"><i class="fa-solid fa-moon"></i> <span>Closed for Today</span></span>`;
      }
    } else if (sched.status === 'active_window' && dish.timeRestricted) {
      statusPillHtml = `<span class="recipe-card-schedule-pill active-window-pill" data-dish-id="${safeDishId}"><i class="fa-solid fa-fire"></i> <span>Till ${escapeHtml(formatTime12h(dish.availableTo))}</span></span>`;
    }

    const badgeHtml = (dish.badge && String(dish.badge).trim())
      ? `<span class="recipe-card-badge-pill">${escapeHtml(String(dish.badge).trim())}</span>`
      : '';

    return `
      <article
        class="${extraClasses}"
        data-id="${safeDishId}"
        ${cornerPortionKey ? `data-selected-portion="${escapeHtml(cornerPortionKey)}"` : ''}
        data-category="${escapeHtml(String(dish.category || 'other'))}"
        data-corner-id="${escapeHtml(String(corner.id || ''))}"
        data-combo="${isComboItem ? 'true' : 'false'}"
        tabindex="0"
        aria-label="${safeDishName}"
      >
        <div class="recipe-card-inner is-img-loading">
          ${statusPillHtml}
          ${badgeHtml}
          <img src="${safeCardImg}" alt="${safeDishName}" class="recipe-img food-card-img" loading="lazy" decoding="async" onerror="if(this.src.indexOf('/biryani-plate-1.png')===-1){this.src='/biryani-plate-1.png';}" />
          <div class="recipe-overlay"></div>
          <button
            type="button"
            class="btn-glass-add btn-add-cart"
            data-id="${safeDishId}"
            data-name="${cornerAddName}"
            ${cornerPortionKey ? `data-portion="${escapeHtml(cornerPortionKey)}"` : ''}
            data-price="${rawPrice}"
            data-image="${safeCardImg}"
            data-corner-id="${escapeHtml(String(corner.id || ''))}"
            title="${isUnavailable ? (isSoldOut ? 'Back Soon' : (!isOpen ? 'Corner Closed' : 'Currently Unavailable')) : 'Add to basket'}"
            aria-label="Add ${cornerAddName} to cart"
            ${isUnavailable ? 'disabled' : ''}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
              <line x1="12" y1="5" x2="12" y2="19"></line>
              <line x1="5" y1="12" x2="19" y2="12"></line>
            </svg>
          </button>
          <div class="recipe-bottom-info">
            <h3 class="recipe-title">${safeDishName}</h3>
            ${cornerPortionPillsHtml}
            <div class="recipe-meta-sub">
              <span class="meta-price">${priceHtml}</span>
            </div>
          </div>
        </div>
      </article>
    `;
  }

  function renderCornerPage() {
    if (!cornerPageView || !cornerPageHero || !cornerPageGrid) return;
    const rawEnabled = typeof dataService.getKitchenEnabledCorners === 'function'
      ? dataService.getKitchenEnabledCorners()
      : [];
    const selectedCorner = activeCornerPageId
      ? rawEnabled.find(c => String(c.id).toLowerCase() === String(activeCornerPageId).toLowerCase())
      : null;

    if (!selectedCorner) {
      if (cornerPageView.classList.contains('open')) {
        closeCornerPage();
        showToast('This Corner counter is currently unavailable.', 'info');
      }
      return;
    }

    const cid = String(selectedCorner.id || '').trim().toLowerCase();
    const isPersonal = selectedCorner.cornerType === 'personal';
    const isOpen = isPersonal || ((selectedCorner.isOpenByCorner ?? selectedCorner.isOpen) !== false);
    const mainImgUrl = typeof dataService.getMainCornerImage === 'function'
      ? dataService.getMainCornerImage()
      : '/savera-logo.png';
    const imgUrl = typeof dataService.sanitizeCornerImageUrl === 'function'
      ? dataService.sanitizeCornerImageUrl(selectedCorner.image, mainImgUrl)
      : (selectedCorner.image || mainImgUrl);
    const mainPrepRange = typeof dataService.getKitchenPrepTimeRange === 'function'
      ? dataService.getKitchenPrepTimeRange()
      : null;
    const cornerPrep = resolveCornerPrepTimeRange(selectedCorner, mainPrepRange);
    const prepChipText = formatCornerPrepChipText(cornerPrep);
    const distLabel = isPersonal ? 'Inside Savera Kitchen' : (formatCornerDistanceLabel(selectedCorner) || 'Partner Outlet');
    const delivText = selectedCorner.cornerType === 'outside'
      ? (selectedCorner.cornerOnlyDeliveryMode === 'free'
          ? 'Free Corner Delivery'
          : (selectedCorner.cornerOnlyDeliveryMode === 'fixed'
              ? `₹${Math.round(Number(selectedCorner.cornerOnlyDeliveryFee) || 0)} Delivery`
              : 'Standard Delivery'))
      : 'Main Kitchen Menu';
    const safeName = escapeHtml(selectedCorner.name || 'Food Corner');

    const allDishes = typeof dataService.getDishes === 'function' ? (dataService.getDishes() || []) : [];
    const allCats = typeof dataService.getCategories === 'function' ? (dataService.getCategories() || []) : [];
    const cornerDishes = getCornerDishesForStorefront(cid, allDishes, allCats);

    if (cornerPageTopbarAvatar) cornerPageTopbarAvatar.src = imgUrl;
    if (cornerPageTopbarName) cornerPageTopbarName.textContent = selectedCorner.name || 'Food Corner';
    if (cornerPageTopbarSub) {
      cornerPageTopbarSub.textContent = isOpen
        ? `Open Now • ${cornerPrep ? cornerPrep.shortLabel : '15–20 mins'}`
        : 'Currently Closed';
      cornerPageTopbarSub.classList.toggle('is-closed', !isOpen);
    }

    const promoChipHtml = (selectedCorner.promoAllowed && selectedCorner.promoCode)
      ? `<span class="corners-detail-chip">🎟️ Code: ${escapeHtml(selectedCorner.promoCode)}</span>`
      : '';

    cornerPageHero.innerHTML = `
      <img src="${escapeHtml(imgUrl)}" alt="${safeName}" class="corner-page-hero-img" loading="eager" onerror="if(this.src.indexOf('/savera-logo.png')===-1){this.src='/savera-logo.png';}" />
      <div class="corner-page-hero-scrim" aria-hidden="true"></div>
      <div class="corner-page-hero-body">
        <div class="corners-detail-title-row">
          <h2 class="corners-detail-name">${safeName}</h2>
          <span class="corner-showcase-status-pill ${isOpen ? 'is-open' : 'is-closed'}">${isOpen ? 'Open Now' : 'Closed Now'}</span>
        </div>
        <div class="corners-detail-meta-chips">
          <span class="corners-detail-chip is-prep">${escapeHtml(prepChipText)}</span>
          <span class="corners-detail-chip">${escapeHtml(distLabel)}</span>
          <span class="corners-detail-chip">${escapeHtml(delivText)}</span>
          <span class="corners-detail-chip">🍽️ ${cornerDishes.length} ${cornerDishes.length === 1 ? 'Dish' : 'Dishes'}</span>
          ${promoChipHtml}
        </div>
      </div>
    `;

    // Round Category Balls inside this Corner page (matching Main Kitchen category visual language)
    const customCatImages = typeof dataService.getCategoryImages === 'function'
      ? (dataService.getCategoryImages() || {})
      : {};
    const findCornerCatObj = (dish) => {
      const dCatRaw = String(dish?.category || '').trim().toLowerCase();
      const dCatName = String(dish?.categoryName || '').trim().toLowerCase();
      return allCats.find(c => {
        if (!c) return false;
        const cId = String(c.id || '').trim().toLowerCase();
        const cSlug = String(c.slug || (c.id ? c.id.replace(/^cat-/i, '') : '')).trim().toLowerCase();
        const cName = String(c.name || '').trim().toLowerCase();
        return (dCatRaw && (cSlug === dCatRaw || cId === dCatRaw || cName === dCatRaw)) ||
               (dCatName && (cName === dCatName || cSlug === dCatName));
      }) || null;
    };
    const resolveCornerDishCatKey = (dish, catObj) => {
      if (catObj) {
        const canonical = String(catObj.slug || (catObj.id ? catObj.id.replace(/^cat-/i, '') : '')).trim().toLowerCase();
        if (canonical) return canonical;
      }
      return String(dish?.category || 'other').trim().toLowerCase() || 'other';
    };

    const catMap = new Map();
    for (const d of cornerDishes) {
      const catObj = findCornerCatObj(d);
      const slug = resolveCornerDishCatKey(d, catObj);
      const rawDishImg = (d.image || '').trim();
      const fallbackDishImg = rawDishImg ? sanitizeDishImageUrl(rawDishImg) : '';
      if (!catMap.has(slug)) {
        const label = catObj?.name || d.categoryName || (slug ? slug.replace(/-/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase()) : 'Menu');
        const rawCatImg = String(
          catObj?.image ||
          customCatImages[catObj?.id] ||
          customCatImages[slug] ||
          ''
        ).trim();
        const sanitizedCatImg = rawCatImg
          ? (typeof dataService.sanitizeCategoryImageUrl === 'function'
              ? dataService.sanitizeCategoryImageUrl(rawCatImg)
              : rawCatImg)
          : '';
        catMap.set(slug, {
          slug,
          label,
          count: 0,
          image: sanitizedCatImg || fallbackDishImg || '',
          hasCustomCatImg: Boolean(sanitizedCatImg),
          emoji: catObj?.emoji || '🍽️'
        });
      } else if (!catMap.get(slug).image && fallbackDishImg) {
        catMap.get(slug).image = fallbackDishImg;
      }
      catMap.get(slug).count += 1;
    }
    const cornerCats = Array.from(catMap.values());
    if (activeCornerPageCategory !== 'all' && !catMap.has(activeCornerPageCategory)) {
      activeCornerPageCategory = 'all';
    }

    const buildCornerCatCircleHtml = ({ slug, label, count, image, emoji, isActive, forceCoverPhoto = false }) => {
      const safeLabel = escapeHtml(label);
      const safeEmoji = escapeHtml(emoji || '🍽️');
      const roundClass = image && (forceCoverPhoto || isRoundPhotoCategoryUrl(image)) ? ' is-round-photo' : '';
      const visualHtml = image
        ? `<img src="${escapeHtml(image)}" alt="${safeLabel}" class="corner-cat-circle-img${roundClass}" loading="lazy" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='flex';" />
           <span class="corner-cat-circle-fallback" style="display:none;">${safeEmoji}</span>`
        : `<span class="corner-cat-circle-fallback">${safeEmoji}</span>`;
      return `
        <button
          type="button"
          role="tab"
          aria-selected="${isActive ? 'true' : 'false'}"
          class="corner-cat-circle-item ${isActive ? 'active' : ''}"
          data-corner-page-cat="${escapeHtml(slug)}"
          title="${safeLabel} (${count})"
        >
          <span class="corner-cat-circle-wrap">
            ${visualHtml}
            <span class="corner-cat-check-badge"><i class="fa-solid fa-check"></i></span>
          </span>
          <span class="corner-cat-circle-name">${safeLabel} <span class="corner-cat-count">(${count})</span></span>
        </button>
      `;
    };

    if (cornerPageCats) {
      if (cornerCats.length > 0) {
        const prevCatsScrollLeft = cornerPageCats.scrollLeft || 0;
        cornerPageCats.style.display = 'flex';
        const isDefaultLogo = /\/savera-logo\.png(?:$|\?)/i.test(String(imgUrl || ''));
        const allBtnHtml = buildCornerCatCircleHtml({
          slug: 'all',
          label: 'All',
          count: cornerDishes.length,
          image: imgUrl,
          emoji: selectedCorner.emoji || '🍽️',
          isActive: activeCornerPageCategory === 'all',
          forceCoverPhoto: !isDefaultLogo
        });
        const catBtnsHtml = cornerCats.map(cat => buildCornerCatCircleHtml({
          slug: cat.slug,
          label: cat.label,
          count: cat.count,
          image: cat.image,
          emoji: cat.emoji,
          isActive: activeCornerPageCategory === cat.slug,
          forceCoverPhoto: !cat.hasCustomCatImg
        })).join('');
        cornerPageCats.innerHTML = `${allBtnHtml}${catBtnsHtml}`;
        if (prevCatsScrollLeft > 0) cornerPageCats.scrollLeft = prevCatsScrollLeft;
        cornerPageCats.querySelectorAll('.corner-cat-circle-item[data-corner-page-cat]').forEach(btn => {
          btn.addEventListener('click', () => {
            activeCornerPageCategory = btn.getAttribute('data-corner-page-cat') || 'all';
            renderCornerPage();
          });
        });
      } else {
        cornerPageCats.innerHTML = '';
        cornerPageCats.style.display = 'none';
      }
    }

    const q = String(activeCornerPageSearch || '').trim().toLowerCase();
    const filteredDishes = cornerDishes.filter(d => {
      if (activeCornerPageCategory !== 'all' && resolveCornerDishCatKey(d, findCornerCatObj(d)) !== activeCornerPageCategory) {
        return false;
      }
      if (q) {
        const hay = `${d.name || ''} ${d.categoryName || ''} ${d.category || ''} ${d.description || d.desc || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (btnCornerPageClearSearch) {
      btnCornerPageClearSearch.style.display = q ? 'inline-flex' : 'none';
    }

    const settings = dataService.getSettings();
    const now = new Date();
    const favDishIds = getFavoriteDishIds();
    const subtotal = Array.isArray(cart) ? cart.reduce((acc, i) => acc + ((Number(i.price) || 0) * (Number(i.quantity) || 0)), 0) : 0;
    const cornerPageOfferBreakdown = getCartOfferBreakdown(cart, appliedPromo, settings);

    if (filteredDishes.length > 0) {
      if (cornerPageEmpty) cornerPageEmpty.style.display = 'none';
      cornerPageGrid.style.display = 'grid';
      cornerPageGrid.innerHTML = filteredDishes
        .map(d => buildCornerDishTileHtml(d, selectedCorner, isOpen, settings, now, favDishIds, subtotal, cornerPageOfferBreakdown))
        .join('');
      cornerPageGrid.querySelectorAll('.recipe-img').forEach(img => {
        if (typeof setupImageSkeleton === 'function') setupImageSkeleton(img);
      });
      if (typeof updateMenuCardSteppers === 'function') updateMenuCardSteppers();
    } else {
      cornerPageGrid.innerHTML = '';
      cornerPageGrid.style.display = 'none';
      if (cornerPageEmpty) {
        cornerPageEmpty.style.display = 'block';
        if (cornerPageEmptyTitle) {
          cornerPageEmptyTitle.textContent = q
            ? `No dishes matching "${activeCornerPageSearch.trim()}"`
            : 'No dishes published in this corner yet';
        }
        if (cornerPageEmptySub) {
          cornerPageEmptySub.textContent = q
            ? 'Try a different keyword or clear the search filter.'
            : 'Check back soon for fresh items from this Corner counter.';
        }
      }
    }

    syncCornerPageCartUI();
  }

  function closeCornerPageInternal() {
    if (!cornerPageView) return;
    cornerPageView.classList.remove('open');
    cornerPageView.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('corner-page-open');
    activeCornerPageId = null;
    activeCornerPageCategory = 'all';
    activeCornerPageSearch = '';
    cornerPageOpenedFromDirectory = false;
    if (cornerPageSearchInput) cornerPageSearchInput.value = '';
    if (btnCornerPageClearSearch) btnCornerPageClearSearch.style.display = 'none';
    if (cornerPageCartBar) cornerPageCartBar.style.display = 'none';
    updateCornerUrlHash('');
    syncPageScrollLock();
    syncCapsuleNavWithScroll();
  }

  function closeCornerPage() {
    if (backNav.isTopStep('corner-page')) {
      backNav.stepBack();
    } else {
      closeCornerPageInternal();
      backNav.removeStepDirect('corner-page');
    }
  }

  function openCornerPage(cornerId, { fromDirectory = false, skipPushStep = false, skipHashUpdate = false } = {}) {
    if (!cornerPageView || !cornerId) return;
    const targetCid = String(cornerId).trim().toLowerCase();
    const enabled = typeof dataService.getKitchenEnabledCorners === 'function'
      ? dataService.getKitchenEnabledCorners()
      : [];
    const found = enabled.find(c => String(c.id).toLowerCase() === targetCid);
    if (!found) return;

    if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
      closeCornersModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('corners-modal');
    }
    if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) {
      closeOffersModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('offers-modal');
    }
    if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) {
      closeOrderModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('order-modal');
    }
    const myOrdersEl = document.getElementById('modal-my-orders-backdrop');
    if (myOrdersEl && myOrdersEl.classList.contains('open')) {
      closeMyOrdersModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('my-orders-modal');
    }
    const authEl = document.getElementById('auth-modal-backdrop');
    if (authEl && authEl.classList.contains('open')) {
      closeAuthModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('auth-modal');
    }
    if (typeof closeCategoryModal === 'function') {
      const catEl = document.getElementById('cat-viewall-modal');
      if (catEl && catEl.classList.contains('open')) closeCategoryModal(true);
    }

    if (activeCornerPageId !== found.id) {
      activeCornerPageCategory = 'all';
      activeCornerPageSearch = '';
      if (cornerPageSearchInput) cornerPageSearchInput.value = '';
    }
    activeCornerPageId = found.id;
    cornerPageOpenedFromDirectory = Boolean(fromDirectory);

    renderCornerPage();
    cornerPageView.classList.add('open');
    cornerPageView.setAttribute('aria-hidden', 'false');
    syncPageScrollLock();
    if (cornerPageScroll) cornerPageScroll.scrollTop = 0;
    if (navBtnCorners) setActiveCapsuleBtn(navBtnCorners);

    if (!skipHashUpdate) {
      updateCornerUrlHash(found.id);
    }
    if (!skipPushStep) {
      backNav.pushStep('corner-page', () => closeCornerPageInternal());
    }
    syncCornerPageCartUI();

    const nowMs = Date.now();
    if (nowMs - lastCornersModalLiveSyncAt > 1500) {
      lastCornersModalLiveSyncAt = nowMs;
      Promise.allSettled([
        typeof dataService.fetchPublicCorners === 'function' ? dataService.fetchPublicCorners(true) : Promise.resolve(),
        typeof dataService.syncSettingsFromSupabase === 'function' ? dataService.syncSettingsFromSupabase(true) : Promise.resolve(),
        typeof dataService.syncCategoriesFromSupabase === 'function' ? dataService.syncCategoriesFromSupabase(true) : Promise.resolve(),
        typeof dataService.syncDishesFromSupabase === 'function' ? dataService.syncDishesFromSupabase(true) : Promise.resolve()
      ]).then(() => {
        if (cornerPageView && cornerPageView.classList.contains('open')) {
          renderCornerPage();
        }
      }).catch(() => {});
    }
  }
  window.openCornerPage = openCornerPage;

  if (cornerPageGrid) {
    cornerPageGrid.addEventListener('click', (e) => {
      const portionPill = e.target.closest('.card-portion-pill');
      if (portionPill) {
        e.stopPropagation();
        e.preventDefault();
        if (portionPill.disabled) return;
        const cardEl = portionPill.closest('.corner-recipe-card');
        const dishId = cardEl?.getAttribute('data-id') || cardEl?.querySelector('.btn-add-cart')?.getAttribute('data-id');
        const nextPortion = portionPill.getAttribute('data-portion');
        const allDishes = typeof dataService.getDishes === 'function' ? (dataService.getDishes() || []) : [];
        const liveDish = (typeof dataService.getDishById === 'function' ? dataService.getDishById(dishId) : null) || allDishes.find(d => d.id === dishId);
        if (cardEl && liveDish && nextPortion) {
          cardEl.setAttribute('data-selected-portion', nextPortion);
          const settings = dataService.getSettings();
          const offerBreakdown = getCartOfferBreakdown(cart, appliedPromo, settings);
          syncCardPortionDisplay(cardEl, liveDish, offerBreakdown, settings);
          updateMenuCardSteppers();
        }
        return;
      }

      const addBtn = e.target.closest('.btn-add-cart');
      if (addBtn) {
        e.stopPropagation();
        const btnDishId = addBtn.getAttribute('data-id');
        const allDishes = typeof dataService.getDishes === 'function' ? (dataService.getDishes() || []) : [];
        const liveDish = (typeof dataService.getDishById === 'function' ? dataService.getDishById(btnDishId) : null) || allDishes.find(d => d.id === btnDishId);
        if (liveDish) {
          const dishSched = getDishScheduleStatus(liveDish, new Date());
          if (!dishSched.isAvailable) {
            if (dishSched.status === 'countdown') {
              showToast(`⏰ "${liveDish.name}" serving starts in ${dishSched.countdownText.replace('Starts in ', '')} (at ${formatTime12h(liveDish.availableFrom)}).`, 'info');
            } else if (dishSched.status === 'day_inactive') {
              showToast(`📅 "${liveDish.name}" is ${dishSched.message}.`, 'info');
            } else if (dishSched.status === 'ended_today') {
              showToast(`🌙 "${liveDish.name}" serving ended for today.`, 'info');
            } else {
              showToast(`Sorry, "${liveDish.name}" is not currently available.`, 'info');
            }
            return;
          }
        }
        if (addBtn.disabled || addBtn.hasAttribute('disabled')) {
          const cardClosed = Boolean(addBtn.closest('.is-corner-closed'));
          showToast(cardClosed ? '⏳ This Corner counter is currently closed.' : 'Sorry, this dish will be back soon! ⏳', 'info');
          return;
        }
        const cardEl = addBtn.closest('.corner-recipe-card');
        const selectedPortion = addBtn.getAttribute('data-portion') || cardEl?.getAttribute('data-selected-portion') || '';
        const comboAttr = liveDish ? liveDish.comboItems : undefined;
        addToCart({
          id: addBtn.getAttribute('data-id'),
          name: addBtn.getAttribute('data-name'),
          ...(selectedPortion ? { portion: selectedPortion } : {}),
          price: parseFloat(addBtn.getAttribute('data-price')),
          image: addBtn.getAttribute('data-image'),
          cornerId: addBtn.getAttribute('data-corner-id') || activeCornerPageId || undefined,
          ...(comboAttr ? { comboItems: comboAttr } : {})
        }, addBtn, 1);
        return;
      }

      const plusBtn = e.target.closest('.card-stepper-plus');
      if (plusBtn) {
        e.stopPropagation();
        const id = plusBtn.getAttribute('data-id');
        handleCardStepperDelta(id, 1, plusBtn, plusBtn.closest('.corner-recipe-card'));
        return;
      }

      const minusBtn = e.target.closest('.card-stepper-minus');
      if (minusBtn) {
        e.stopPropagation();
        const id = minusBtn.getAttribute('data-id');
        handleCardStepperDelta(id, -1, minusBtn, minusBtn.closest('.corner-recipe-card'));
        return;
      }

      const card = e.target.closest('.corner-recipe-card');
      if (card) {
        if (e.target.closest('.card-portion-pills') || e.target.closest('.dish-card-stepper')) return;
        const btn = card.querySelector('.btn-add-cart');
        const id = card.getAttribute('data-id') || btn?.getAttribute('data-id');
        const preferredPortion = card.getAttribute('data-selected-portion') || '';
        const allDishes = typeof dataService.getDishes === 'function' ? (dataService.getDishes() || []) : [];
        const liveDish = (typeof dataService.getDishById === 'function' ? dataService.getDishById(id) : null) || allDishes.find(d => d.id === id);
        if (liveDish && typeof openFoodDetail === 'function') {
          openFoodDetail(getEnrichedDishDetail(liveDish), preferredPortion);
        }
      }
    });
    cornerPageGrid.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target.closest('button')) return;
      const card = e.target.closest('.corner-recipe-card');
      if (!card) return;
      e.preventDefault();
      const id = card.getAttribute('data-id');
      const allDishes = typeof dataService.getDishes === 'function' ? (dataService.getDishes() || []) : [];
      const liveDish = (typeof dataService.getDishById === 'function' ? dataService.getDishById(id) : null) || allDishes.find(d => d.id === id);
      if (liveDish && typeof openFoodDetail === 'function') {
        openFoodDetail(getEnrichedDishDetail(liveDish));
      }
    });
  }

  if (btnCornerPageBack) {
    btnCornerPageBack.addEventListener('click', () => {
      const returnToDir = cornerPageOpenedFromDirectory;
      if (returnToDir && cornersModalBackdrop) {
        closeCornerPageInternal();
        openCornersModal(null, false);
        if (backNav && typeof backNav.removeStepDirect === 'function') {
          backNav.removeStepDirect('corner-page');
        }
        return;
      }
      closeCornerPage();
    });
  }
  if (btnCornerPageSwitch) {
    btnCornerPageSwitch.addEventListener('click', () => {
      openCornersModal(null, false);
    });
  }
  const openCartFromCornerPage = () => {
    setActiveCapsuleBtn(navBtnCart);
    openCartDrawer();
  };
  if (btnCornerPageCart) {
    btnCornerPageCart.addEventListener('click', openCartFromCornerPage);
  }
  if (btnCornerPageViewCart) {
    btnCornerPageViewCart.addEventListener('click', openCartFromCornerPage);
  }
  if (cornerPageSearchInput) {
    cornerPageSearchInput.addEventListener('input', (e) => {
      activeCornerPageSearch = e.target.value || '';
      renderCornerPage();
    });
  }
  if (btnCornerPageClearSearch) {
    btnCornerPageClearSearch.addEventListener('click', () => {
      activeCornerPageSearch = '';
      if (cornerPageSearchInput) cornerPageSearchInput.value = '';
      renderCornerPage();
    });
  }
  window.addEventListener('hashchange', () => {
    const hashCid = getCornerIdFromHash();
    if (hashCid) {
      if (!(cornerPageView && cornerPageView.classList.contains('open')) || String(activeCornerPageId || '').toLowerCase() !== hashCid) {
        openCornerPage(hashCid, { fromDirectory: false, skipHashUpdate: true });
      }
    } else if (cornerPageView && cornerPageView.classList.contains('open')) {
      closeCornerPage();
    }
  });
  const initialCornerHashId = getCornerIdFromHash();
  if (initialCornerHashId) {
    openCornerPage(initialCornerHashId, { fromDirectory: false, skipHashUpdate: true });
  }

  // ==========================================
  // SPECIAL OFFERS POPUP MODAL
  // ==========================================
  function openOffersModal(skipPushStep = false) {
    if (cornerPageView && cornerPageView.classList.contains('open')) {
      closeCornerPageInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('corner-page');
      }
    }
    if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
      closeCornersModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('corners-modal');
      }
    }
    if (authModalBackdrop && authModalBackdrop.classList.contains('open')) {
      closeAuthModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('auth-modal');
      }
    }
    if (offersModalBackdrop) {
      offersModalBackdrop.classList.add('open');
      syncPageScrollLock();
      setActiveCapsuleBtn(navBtnOffers);
      if (!skipPushStep) {
        backNav.pushStep('offers-modal', () => closeOffersModalInternal());
      }
    }
  }

  function closeOffersModalInternal() {
    if (offersModalBackdrop) {
      offersModalBackdrop.classList.remove('open');
      syncPageScrollLock();
      syncCapsuleNavWithScroll();
    }
  }

  function closeOffersModal(skipHistoryBack = false) {
    if (skipHistoryBack === true) {
      closeOffersModalInternal();
      backNav.removeStepDirect('offers-modal');
      return;
    }
    if (backNav.isTopStep('offers-modal')) {
      backNav.stepBack();
    } else {
      closeOffersModalInternal();
      backNav.removeStepDirect('offers-modal');
    }
  }

  if (navBtnHome) {
    navBtnHome.addEventListener('click', () => {
      if (cornerPageView && cornerPageView.classList.contains('open')) closeCornerPage();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) closeCornersModal();
      if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) closeOffersModal();
      if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) closeOrderModal();
      if (typeof closeCategoryModal === 'function') closeCategoryModal();
      setActiveCapsuleBtn(navBtnHome);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  if (navBtnMenu) {
    navBtnMenu.addEventListener('click', () => {
      if (cornerPageView && cornerPageView.classList.contains('open')) closeCornerPage();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) closeCornersModal();
      if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) closeOffersModal();
      if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) closeOrderModal();
      if (typeof closeCategoryModal === 'function') closeCategoryModal();
      setActiveCapsuleBtn(navBtnMenu);
      const menuSec = document.getElementById('menu-section');
      if (menuSec) menuSec.scrollIntoView({ behavior: 'smooth' });
    });
  }

  // Category Button on Navigation Bar: Pop open full Category Explorer modal (toggleable)
  if (navBtnCategory) {
    navBtnCategory.addEventListener('click', (e) => {
      e.preventDefault();
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        closeCornerPageInternal();
        if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('corner-page');
      }
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        closeCornersModalInternal();
        if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('corners-modal');
      }
      if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) closeOffersModal(true);
      if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) closeOrderModal(true);

      const catModal = document.getElementById('cat-viewall-modal');
      const isAlreadyOpen = catModal && catModal.classList.contains('open');
      if (isAlreadyOpen) {
        if (typeof closeCategoryModal === 'function') closeCategoryModal();
        else if (typeof window.closeCategoryModal === 'function') window.closeCategoryModal();
      } else {
        if (typeof openCategoryModal === 'function') {
          openCategoryModal(true);
        } else if (typeof window.openCategoryModal === 'function') {
          window.openCategoryModal(true);
        } else {
          const catSection = document.getElementById('category-header-row') || document.getElementById('category-sticky-bar');
          if (catSection) catSection.scrollIntoView({ behavior: 'smooth' });
        }
        setActiveCapsuleBtn(navBtnCategory);
      }
    });
  }

  // Corners Button on Floating Bar & Mobile Drawer
  function handleCornersNavClick(e) {
    if (e) e.preventDefault();
    if (cornersModalBackdrop) {
      if (cornersModalBackdrop.classList.contains('open')) {
        closeCornersModal();
      } else {
        openCornersModal();
      }
      return;
    }
    if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) closeOffersModal(true);
    if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) closeOrderModal(true);
    if (typeof closeCategoryModal === 'function') closeCategoryModal(true);
    if (STOREFRONT_CORNERS_PARKED) {
      if (navBtnCorners) setActiveCapsuleBtn(navBtnCorners);
      return;
    }
    const enabledCorners = typeof dataService.getKitchenEnabledCorners === 'function'
      ? dataService.getKitchenEnabledCorners()
      : [];
    if (
      enabledCorners.length > 0 &&
      (activeStorefrontCornerFilter === 'home' || activeStorefrontCornerFilter === 'all' || activeStorefrontCornerFilter === 'main')
    ) {
      const preferredOutside = enabledCorners.find(c => c.cornerType === 'outside') || enabledCorners[0];
      activeStorefrontCornerFilter = preferredOutside.id;
    }
    syncCornerNavigationVisibility();
    const resolvedCat = syncStorefrontCategories();
    filterDishes(resolvedCat || 'all');
    const targetEl = document.getElementById('corners-storefront-bar') || document.getElementById('menu-section');
    if (targetEl) targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (navBtnCorners) setActiveCapsuleBtn(navBtnCorners);
  }
  if (navBtnCorners) {
    navBtnCorners.addEventListener('click', handleCornersNavClick);
  }
  if (mobileNavCorners) {
    mobileNavCorners.addEventListener('click', (e) => {
      closeMobileMenu();
      handleCornersNavClick(e);
    });
  }

  // Offers Button on Navigation Bar (fallback if present)
  if (navBtnOffers) {
    navBtnOffers.addEventListener('click', (e) => {
      e.preventDefault();
      if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) closeOrderModal(true);
      if (typeof closeCategoryModal === 'function') closeCategoryModal(true);
      openOffersModal();
    });
  }

  if (mobileNavOffers) {
    mobileNavOffers.addEventListener('click', (e) => {
      e.preventDefault();
      closeMobileMenu();
      openOffersModal();
    });
  }

  if (offersModalClose) {
    offersModalClose.addEventListener('click', closeOffersModal);
  }

  if (offersModalBackdrop) {
    offersModalBackdrop.addEventListener('click', (e) => {
      if (e.target === offersModalBackdrop) closeOffersModal();
    });
  }

  function getActivePromoCode() {
    const settings = dataService.getSettings();
    return (settings.offerCode || 'SAVERA20').trim().toUpperCase();
  }

  function copyActivePromoCode() {
    const code = getActivePromoCode();
    navigator.clipboard.writeText(code).then(() => {
      showToast(`📋 Coupon ${code} copied to clipboard!`, 'success');
    }).catch(() => {
      showToast(`Use code ${code} at checkout!`, 'info');
    });
  }

  function claimActivePromoCode() {
    const code = getActivePromoCode();
    if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) closeOffersModal(true);
    openCartDrawer();
    if (cartPromoInput) {
      cartPromoInput.value = code;
      applyPromoCode(code);
    }
  }

  if (offersModalCodeBtn) {
    offersModalCodeBtn.addEventListener('click', copyActivePromoCode);
  }

  if (offersModalClaimBtn) {
    offersModalClaimBtn.addEventListener('click', claimActivePromoCode);
  }

  if (navBtnTrack) {
    navBtnTrack.addEventListener('click', () => {
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        closeCornerPageInternal();
        if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('corner-page');
      }
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        closeCornersModalInternal();
        if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('corners-modal');
      }
      if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) closeOffersModal(true);
      if (typeof closeCategoryModal === 'function') closeCategoryModal(true);
      openOrderModal(null, false);
    });
  }

  // ==========================================
  // LIVE ACTIVE ORDER TRACKING BEACON / PULSE
  // ==========================================
  function updateLiveOrderTrackPulse() {
    const navBtnTrack = document.getElementById('nav-btn-track');
    const pulseDot = document.getElementById('nav-track-pulse-dot');
    if (!navBtnTrack) return;

    if (typeof dataService === 'undefined' || typeof dataService.getCustomerActiveOrders !== 'function') {
      navBtnTrack.classList.remove('has-live-order');
      if (pulseDot) pulseDot.style.display = 'none';
      return;
    }

    try {
      const userPhone = typeof getCurrentUserPhone === 'function' ? getCurrentUserPhone() : '';
      const userEmail = (typeof currentUser !== 'undefined' && currentUser?.email) || '';
      const userId = (typeof currentUser !== 'undefined' && currentUser?.id) || null;
      const activeOrders = dataService.getCustomerActiveOrders(userId, userEmail, userPhone);
      const hasLiveOrder = Boolean(activeOrders && activeOrders.length > 0);

      if (hasLiveOrder) {
        navBtnTrack.classList.add('has-live-order');
        navBtnTrack.setAttribute('aria-label', `Live Order in progress (${activeOrders.length}) - Tap to track`);
        if (pulseDot) pulseDot.style.display = 'block';
      } else {
        navBtnTrack.classList.remove('has-live-order');
        navBtnTrack.setAttribute('aria-label', 'Live Order Tracking');
        if (pulseDot) pulseDot.style.display = 'none';
      }
    } catch (err) {
      console.warn('[TrackPulse] update error:', err);
    }
  }
  window.updateLiveOrderTrackPulse = updateLiveOrderTrackPulse;

  if (typeof dataService.on === 'function') {
    dataService.on('change:orders', updateLiveOrderTrackPulse);
    dataService.on('orders', updateLiveOrderTrackPulse);
  }
  updateLiveOrderTrackPulse();

  if (navBtnProfile) {
    navBtnProfile.addEventListener('click', () => {
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        closeCornersModalInternal();
        if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('corners-modal');
      }
      if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) closeOffersModal(true);
      if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) closeOrderModal(true);
      if (typeof closeCategoryModal === 'function') closeCategoryModal(true);
      setActiveCapsuleBtn(navBtnProfile);
      openAuthModal();
    });
  }

  const navHeaderTrack = document.getElementById('nav-header-track');
  if (navHeaderTrack) {
    navHeaderTrack.addEventListener('click', (e) => {
      e.preventDefault();
      openOrderModal(null, false);
    });
  }

  const mobileNavTrack = document.getElementById('mobile-nav-track');
  if (mobileNavTrack) {
    mobileNavTrack.addEventListener('click', (e) => {
      e.preventDefault();
      closeMobileMenu();
      openOrderModal(null, false);
    });
  }

  if (navBtnCart) {
    navBtnCart.addEventListener('click', (e) => {
      e.preventDefault();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        closeCornersModalInternal();
        if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('corners-modal');
      }
      if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) closeOffersModal(true);
      if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) closeOrderModal(true);
      if (typeof closeCategoryModal === 'function') closeCategoryModal(true);
      setActiveCapsuleBtn(navBtnCart);
      openCartDrawer();
    });
  }

  if (navCircleProfile) {
    navCircleProfile.addEventListener('click', (e) => {
      e.preventDefault();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        closeCornersModalInternal();
        if (backNav && typeof backNav.removeStepDirect === 'function') backNav.removeStepDirect('corners-modal');
      }
      if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) closeOffersModal(true);
      if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) closeOrderModal(true);
      openAuthModal();
    });
  }

  if (navCircleAction && navCircleAction !== navCircleProfile) {
    navCircleAction.addEventListener('click', () => {
      openCartDrawer();
    });
  }


  // Escape key handler for all modals (guards against double stepBack bubbling)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (backNav && typeof backNav.hasActiveSteps === 'function' && backNav.hasActiveSteps()) {
        e.preventDefault();
        e.stopImmediatePropagation();
        backNav.stepBack();
        return;
      }
      if (deleteAccountModalBackdrop && deleteAccountModalBackdrop.classList.contains('open')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (typeof closeDeleteAccountModal === 'function') closeDeleteAccountModal();
        return;
      }
      if (cartDrawer && cartDrawer.classList.contains('open')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeCartDrawer();
      }
      if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeOffersModal();
      }
      if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeOrderModal();
      }
      if (foodDetailBackdrop && foodDetailBackdrop.classList.contains('open')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeFoodDetail();
      }
      if (modalAddressBackdrop && modalAddressBackdrop.classList.contains('open')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const swiggyStepForm = document.getElementById('swiggy-step-form');
        if (swiggyStepForm && swiggyStepForm.style.display !== 'none') {
          backToMapStep();
        } else {
          closeAddressModal();
        }
      }
    }
  });

  if (btnStartOrder) {
    btnStartOrder.addEventListener('click', () => {
      closeCartDrawer();
      document.getElementById('menu-section').scrollIntoView({ behavior: 'smooth' });
    });
  }

  // ==========================================
  // PROMO CODE SYSTEM & CONFETTI
  // ==========================================
  function applyPromoCode(code) {
    const settings = dataService.getSettings();
    const cleanCode = String(code || '').trim().toUpperCase();
    const activeCode = (settings.offerCode || 'SAVERA20').trim().toUpperCase();

    const offerBreakdown = getCartOfferBreakdown(cart, cleanCode, settings);
    const hasCornerCodeMatch = offerBreakdown.outsideCornerIds.some((cid) => {
      const c = offerBreakdown.cornersMap?.get(cid);
      return Boolean(c && settings.cornersCouponsMasterEnabled !== false && c.promoAllowed && c.promoCode && c.promoCode === cleanCode);
    });

    if (settings.offerActive === false && cleanCode === activeCode && !hasCornerCodeMatch) {
      promoStatusMsg.style.color = '#DC2626';
      promoStatusMsg.textContent = 'Special promotional offers are currently paused.';
      showToast('⚠️ No active promotional offer available at this moment.', 'warning');
      return;
    }

    const mainPromoEval = evaluatePromoCode(cleanCode, offerBreakdown.mainCouponEligibleSubtotal, settings);
    const mainQualifiesFreeDelivery = Boolean(mainPromoEval && mainPromoEval.valid && mainPromoEval.meetsMinOrder && mainPromoEval.freeDelivery && offerBreakdown.mainCouponEligibleSubtotal > 0);

    if ((offerBreakdown.appliedPromo && offerBreakdown.promoDiscount > 0) || mainQualifiesFreeDelivery) {
      const appliedCode = offerBreakdown.appliedPromo || cleanCode;
      setAppliedPromo(appliedCode);

      let discSummary = `₹${offerBreakdown.promoDiscount} OFF`;
      if (offerBreakdown.mainPromoDiscount > 0 && offerBreakdown.cornerPromoDiscountTotal > 0) {
        discSummary = `₹${offerBreakdown.promoDiscount} OFF (₹${offerBreakdown.mainPromoDiscount} Main + ₹${offerBreakdown.cornerPromoDiscountTotal} Corner)`;
      } else if (offerBreakdown.cornerPromoDiscountTotal > 0 && offerBreakdown.mainPromoDiscount === 0) {
        discSummary = `₹${offerBreakdown.promoDiscount} OFF on eligible Corner items`;
      } else if (mainPromoEval?.discTag) {
        discSummary = `${mainPromoEval.discTag}${mainQualifiesFreeDelivery ? ' + Free Delivery!' : ''}`;
      }

      promoStatusMsg.style.color = '#059669';
      promoStatusMsg.innerHTML = `✓ Coupon <strong>${escapeHtml(appliedCode)}</strong> applied: ${discSummary}`;
      renderCart();

      // Confetti burst!
      triggerSafeConfetti({
        particleCount: 80,
        spread: 60,
        origin: { y: 0.8 },
        colors: ['#FF5A26', '#F59E0B', '#10B981']
      });

      showToast(`🎉 ${discSummary} applied to your order!`, 'success');
      return;
    }

    if (mainPromoEval) {
      if (cart.length > 0 && offerBreakdown.orderScope === 'outside_only') {
        const promoAllowedNoCustomCorner = offerBreakdown.outsideCornerIds
          .map(cid => ({ cid, c: offerBreakdown.cornersMap?.get(cid), sub: Number(offerBreakdown.outsideSubtotals[cid] || 0) }))
          .find(e => e.c && settings.cornersCouponsMasterEnabled !== false && e.c.promoAllowed && !e.c.promoCode);
        if (promoAllowedNoCustomCorner) {
          const needed = Math.max(1, Math.round(mainPromoEval.minOrder - promoAllowedNoCustomCorner.sub));
          setAppliedPromo(mainPromoEval.code);
          promoStatusMsg.style.color = '#DC2626';
          promoStatusMsg.innerHTML = `⚠️ Coupon <strong>${escapeHtml(mainPromoEval.code)}</strong> requires ₹${Math.round(mainPromoEval.minOrder)} on ${escapeHtml(promoAllowedNoCustomCorner.c.name)}. Add <strong>₹${needed}</strong> more from ${escapeHtml(promoAllowedNoCustomCorner.c.name)}!`;
          showToast(`⚠️ Add ₹${needed} more on ${promoAllowedNoCustomCorner.c.name} to unlock ${mainPromoEval.discTag}!`, 'warning');
          renderCart();
          return;
        }
        promoStatusMsg.style.color = '#DC2626';
        promoStatusMsg.textContent = `Coupon ${cleanCode} is only valid on Main Kitchen dishes. Partner corners have separate offers.`;
        showToast(`⚠️ ${cleanCode} applies to Main Kitchen dishes only.`, 'warning');
        return;
      }

      setAppliedPromo(mainPromoEval.code);
      const needed = Math.max(1, Math.round(mainPromoEval.minOrder - offerBreakdown.mainCouponEligibleSubtotal));
      promoStatusMsg.style.color = '#DC2626';
      if (offerBreakdown.hasOutsideCorners) {
        promoStatusMsg.innerHTML = `⚠️ Coupon <strong>${escapeHtml(mainPromoEval.code)}</strong> requires ₹${Math.round(mainPromoEval.minOrder)} on Main Kitchen items (partner corners use separate offers). Add <strong>₹${needed}</strong> more from Main Kitchen!`;
        showToast(`⚠️ Add ₹${needed} more from Main Kitchen to unlock ${mainPromoEval.discTag}!`, 'warning');
      } else {
        promoStatusMsg.innerHTML = `⚠️ Coupon <strong>${escapeHtml(mainPromoEval.code)}</strong> requires a minimum order of ₹${Math.round(mainPromoEval.minOrder)}. Add <strong>₹${needed}</strong> more to your cart!`;
        showToast(`⚠️ Add ₹${needed} more to unlock ${mainPromoEval.discTag}!`, 'warning');
      }
      renderCart();
      return;
    }

    promoStatusMsg.style.color = '#DC2626';
    promoStatusMsg.textContent = `Invalid promo code. Try ${activeCode}`;
    showToast(`Invalid promo code. Try "${activeCode}"`, 'error');
  }

  if (btnApplyPromo && cartPromoInput) {
    btnApplyPromo.addEventListener('click', () => {
      const codeVal = cartPromoInput.value.trim().toUpperCase();
      if (!codeVal) {
        showToast('Please enter or select a promo code to apply', 'warning');
        return;
      }
      if (appliedPromo && codeVal === appliedPromo) {
        showToast(`Coupon ${appliedPromo} is already applied!`, 'info');
        return;
      }
      applyPromoCode(codeVal);
    });

    cartPromoInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') {
        const codeVal = cartPromoInput.value.trim().toUpperCase();
        if (!codeVal) return;
        if (appliedPromo && codeVal === appliedPromo) {
          showToast(`Coupon ${appliedPromo} is already applied!`, 'info');
          return;
        }
        applyPromoCode(codeVal);
      }
    });

    cartPromoInput.addEventListener('input', () => {
      if (!cartPromoInput.value.trim() && appliedPromo) {
        setAppliedPromo(null);
        if (promoStatusMsg) promoStatusMsg.textContent = '';
        renderCart();
      }
    });
  }

  // Copy promo code from banner
  if (promoCodeBtn) {
    promoCodeBtn.addEventListener('click', copyActivePromoCode);
  }

  // ==========================================
  // MULTI-ORDER MANAGEMENT & LIVE TRACKER
  // ==========================================
  const ORDERS_STORAGE_KEY = 'quickbite_orders';

  function getStoredOrders() {
    return dataService.getOrders();
  }

  let orders = getStoredOrders();
  let activeOrderId = orders && orders[0] ? orders[0].id : null;

  function saveOrders() {
    dataService.saveOrders(orders);
  }

  // ========================================================
  // SWIPE TO CALL GESTURE ENGINE (Touch & Mouse Drag Physics)
  // ========================================================
  function initSwipeToCall(trackEl) {
    if (!trackEl) return;
    const thumb = trackEl.querySelector('.swipe-to-call-thumb');
    const fill = trackEl.querySelector('.swipe-to-call-fill');
    const textEl = trackEl.querySelector('.swipe-to-call-text');
    const phone = trackEl.getAttribute('data-phone') || '';
    const label = trackEl.getAttribute('data-label') || 'Kitchen';
    if (!thumb || !fill) return;

    let isDragging = false;
    let startX = 0;
    let currentX = 0;
    let isCompleted = false;

    function getMaxSlide() {
      return Math.max(0, trackEl.offsetWidth - thumb.offsetWidth - 8);
    }

    function removeGlobalListeners() {
      window.removeEventListener('touchmove', onPointerMove);
      window.removeEventListener('touchend', onPointerUp);
      window.removeEventListener('touchcancel', onPointerUp);
      window.removeEventListener('mousemove', onPointerMove);
      window.removeEventListener('mouseup', onPointerUp);
      window.removeEventListener('blur', onDragInterrupted);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityInterrupted);
      }
    }

    function onDragInterrupted() {
      if (!isDragging && !isCompleted) {
        removeGlobalListeners();
        return;
      }
      isDragging = false;
      removeGlobalListeners();
      trackEl.classList.remove('is-dragging');
      if (!isCompleted) {
        thumb.style.transition = 'transform 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
        fill.style.transition = 'width 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
        if (textEl) textEl.style.transition = 'opacity 0.2s ease';
        thumb.style.transform = 'translateX(0px)';
        fill.style.width = '0px';
        if (textEl) textEl.style.opacity = '1';
        currentX = 0;
      }
    }

    function onVisibilityInterrupted() {
      if (typeof document !== 'undefined' && document.hidden) {
        onDragInterrupted();
      }
    }

    function onPointerDown(e) {
      if (isCompleted) return;
      isDragging = true;
      startX = e.type.includes('touch') ? e.touches[0].clientX : e.clientX;
      trackEl.classList.add('is-dragging');
      thumb.style.transition = 'none';
      fill.style.transition = 'none';
      if (textEl) textEl.style.transition = 'none';

      window.addEventListener('touchmove', onPointerMove, { passive: false });
      window.addEventListener('touchend', onPointerUp, { passive: true });
      window.addEventListener('touchcancel', onPointerUp, { passive: true });
      window.addEventListener('mousemove', onPointerMove);
      window.addEventListener('mouseup', onPointerUp);
      window.addEventListener('blur', onDragInterrupted);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityInterrupted);
      }
    }

    function onPointerMove(e) {
      if (!isDragging || isCompleted) return;
      if (trackEl.isConnected === false) {
        onDragInterrupted();
        return;
      }
      const clientX = e.type.includes('touch') ? e.touches[0].clientX : e.clientX;
      const deltaX = clientX - startX;
      const maxSlide = getMaxSlide();
      currentX = Math.max(0, Math.min(deltaX, maxSlide));

      thumb.style.transform = `translateX(${currentX}px)`;
      fill.style.width = `${currentX + (thumb.offsetWidth / 2)}px`;

      if (textEl) {
        const fadeRatio = currentX / (maxSlide * 0.65 || 1);
        textEl.style.opacity = String(Math.max(0, 1 - fadeRatio));
      }

      if (e.cancelable && e.type.includes('touch')) {
        e.preventDefault();
      }
    }

    function triggerCallSuccess() {
      if (isCompleted) return;
      isCompleted = true;
      isDragging = false;
      removeGlobalListeners();
      const maxSlide = getMaxSlide();

      thumb.style.transition = 'transform 0.24s cubic-bezier(0.16, 1, 0.3, 1)';
      fill.style.transition = 'width 0.24s cubic-bezier(0.16, 1, 0.3, 1)';
      if (textEl) textEl.style.transition = 'opacity 0.2s ease';

      thumb.style.transform = `translateX(${maxSlide}px)`;
      fill.style.width = '100%';
      trackEl.classList.add('is-completed');

      if (textEl) {
        textEl.innerHTML = `<i class="fa-solid fa-phone fa-shake"></i> Calling ${escapeHtml(label)}...`;
        textEl.style.opacity = '1';
      }

      const icon = thumb.querySelector('i');
      if (icon) {
        icon.className = 'fa-solid fa-phone fa-shake';
      }

      try {
        if ('vibrate' in navigator) navigator.vibrate([40, 60, 80]);
      } catch {}

      showToast(`📞 Connecting call to ${label}...`, 'success');

      // Initiate actual phone call
      setTimeout(() => {
        if (phone) {
          window.location.href = `tel:${phone}`;
        }
      }, 220);

      // Smoothly reset slider after 2.6s so user can re-call if needed
      setTimeout(() => {
        resetSlider();
      }, 2600);
    }

    function resetSlider() {
      isCompleted = false;
      isDragging = false;
      currentX = 0;
      trackEl.classList.remove('is-completed', 'is-dragging');

      thumb.style.transition = 'transform 0.35s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
      fill.style.transition = 'width 0.35s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
      if (textEl) textEl.style.transition = 'opacity 0.25s ease';

      thumb.style.transform = 'translateX(0px)';
      fill.style.width = '0px';

      if (textEl) {
        const isRider = trackEl.classList.contains('rider');
        const customText = trackEl.getAttribute('data-swipe-text');
        const textLabel = customText || (isRider ? 'Swipe to Call Delivery Boy' : 'Swipe to Call');
        textEl.innerHTML = `
          <span class="swipe-text-shimmer">${textLabel}</span>
          <span class="swipe-chevrons">
            <i class="fa-solid fa-chevron-right"></i>
            <i class="fa-solid fa-chevron-right"></i>
            <i class="fa-solid fa-chevron-right"></i>
          </span>
        `;
        textEl.style.opacity = '1';
      }

      const icon = thumb.querySelector('i');
      if (icon) {
        icon.className = 'fa-solid fa-phone';
      }
    }

    function onPointerUp() {
      if (!isDragging || isCompleted) return;
      isDragging = false;
      removeGlobalListeners();
      trackEl.classList.remove('is-dragging');

      const maxSlide = getMaxSlide();
      const threshold = maxSlide * 0.68; // 68% threshold

      if (currentX >= threshold) {
        triggerCallSuccess();
      } else {
        // Snap back
        thumb.style.transition = 'transform 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
        fill.style.transition = 'width 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
        if (textEl) textEl.style.transition = 'opacity 0.2s ease';

        thumb.style.transform = 'translateX(0px)';
        fill.style.width = '0px';
        if (textEl) textEl.style.opacity = '1';
        currentX = 0;
      }
    }

    // Touch & Mouse initial pointerdown listeners on thumb
    thumb.addEventListener('touchstart', onPointerDown, { passive: true });
    thumb.addEventListener('mousedown', onPointerDown);

    // Click/tap on thumb fallback
    thumb.addEventListener('click', (e) => {
      if (isCompleted) return;
      if (currentX < 10) {
        triggerCallSuccess();
      }
    });

    // Keyboard support (Space / Enter)
    thumb.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.code === 'Space') && !isCompleted) {
        e.preventDefault();
        triggerCallSuccess();
      }
    });
  }

  // ==============================================================
  // CACHE STORAGE & INSTANT BACKGROUND VIDEO PRELOADER
  // Pre-downloads video in background, primes browser media cache,
  // and enables instantaneous, zero-wait opening and playback.
  // ==============================================================
  const TRACKER_VIDEO_URL = '/api/r2-video';
  let isVideoPreloading = false;

  async function preloadTrackerVideo() {
    if (isVideoPreloading) return;
    isVideoPreloading = true;

    try {
      // Prime HTTP Range cache & R2 stream socket in background
      await fetch(TRACKER_VIDEO_URL, {
        headers: { Range: 'bytes=0-1048575' },
        priority: 'low'
      });
      const videoEl = document.getElementById('tracker-bg-video-el');
      if (videoEl && videoEl.readyState < 2) {
        videoEl.load();
      }
    } catch (err) {
      // Non-blocking fallback to on-demand video element streaming
    } finally {
      isVideoPreloading = false;
    }
  }

  const PRE_DISPATCH_ORDER_STATUSES = ['pending', 'accepted', 'cooking', 'ready_for_pickup'];

  function isPreDispatchOrderStatus(status) {
    return PRE_DISPATCH_ORDER_STATUSES.includes(status);
  }

  function syncTrackerVideoBackground(order, isGoingToStore = null) {
    const modalCard = document.querySelector('.order-modal-card');
    const videoWrap = document.getElementById('order-tracker-video-bg');
    const videoEl = document.getElementById('tracker-bg-video-el');

    const goingToStore = typeof isGoingToStore === 'boolean'
      ? isGoingToStore
      : (typeof isOrderRiderGoingToStore === 'function' ? isOrderRiderGoingToStore(order) : false);

    // Live video only plays during pre-dispatch food preparation BEFORE a rider is dispatched to store or delivery
    const shouldShowVideo = Boolean(order && isPreDispatchOrderStatus(order.status) && !goingToStore);

    if (shouldShowVideo) {
      if (modalCard) modalCard.classList.add('has-video-bg');
      if (videoWrap) videoWrap.style.display = 'block';
      if (videoEl) {
        videoEl.muted = true;
        // Instant non-blocking playback - modal opens on frame 0 without waiting
        const playPromise = videoEl.play();
        if (playPromise !== undefined) {
          playPromise.catch(() => {});
        }
      }
    } else {
      if (modalCard) modalCard.classList.remove('has-video-bg');
      if (videoWrap) videoWrap.style.display = 'none';
      if (videoEl && !videoEl.paused) {
        videoEl.pause();
      }
    }
  }

  function pauseTrackerVideo() {
    const videoEl = document.getElementById('tracker-bg-video-el');
    if (videoEl && !videoEl.paused) {
      videoEl.pause();
    }
  }

  // ==========================================
  // LIVE RIDER TRACKING MAP CONTROLLER
  // ==========================================
  let trackerLiveMap = null;
  let trackerRiderMarker = null;
  let trackerHomeMarker = null;
  let trackerKitchenMarker = null;
  let trackerRemainingLine = null;
  let activeTrackingOrderId = null;
  let trackerSimulationInterval = null;
  let lastRiderCoords = null;
  let riderAnimFrame = null;
  const trackerRouteCache = new Map();

  function calculateDistanceKm(lat1, lon1, lat2, lon2) {
    if (!lat1 || !lon1 || !lat2 || !lon2) return 1.5;
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c * 10) / 10;
  }

  function generateRoadAlignedPath(startLat, startLng, endLat, endLng) {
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

  // Slippy map tile coordinate math
  function lon2tile(lon, zoom) {
    return Math.floor(((lon + 180) / 360) * Math.pow(2, zoom));
  }
  function lat2tile(lat, zoom) {
    return Math.floor((1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * Math.pow(2, zoom));
  }

  // Pre-cache nearby map tiles (Hotel to Customer Home) in background CacheStorage
  async function precacheNearbyMapTiles(customerLat = null, customerLng = null) {
    if (typeof window === 'undefined' || !('caches' in window)) return;
    try {
      const cache = await caches.open('savera-map-tiles-v1');
      const restLat = RESTAURANT_COORDINATES.lat;
      const restLng = RESTAURANT_COORDINATES.lng;

      const points = [{ lat: restLat, lng: restLng }];
      if (customerLat && customerLng) {
        points.push({ lat: Number(customerLat), lng: Number(customerLng) });
      }

      // Pre-warm street zoom levels (14, 15, and 16)
      const zoomLevels = [14, 15, 16];
      const subdomains = ['mt0', 'mt1', 'mt2', 'mt3'];
      const urlsToPrecache = new Set();

      points.forEach(pt => {
        zoomLevels.forEach(z => {
          const centerX = lon2tile(pt.lng, z);
          const centerY = lat2tile(pt.lat, z);
          for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
              const x = centerX + dx;
              const y = centerY + dy;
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
            .then(res => {
              if (res.ok || res.type === 'opaque') cache.put(url, res);
            })
            .catch(() => {});
        }
      }
    } catch (e) {
      console.warn('Map tile pre-caching skipped:', e);
    }
  }

  // Persistent road route caching
  function getCachedRoadRoute(key) {
    if (trackerRouteCache.has(key)) return trackerRouteCache.get(key);
    try {
      const stored = sessionStorage.getItem(`savera_route_${key}`);
      if (stored) {
        const parsed = JSON.parse(stored);
        trackerRouteCache.set(key, parsed);
        return parsed;
      }
    } catch {}
    return null;
  }

  function setCachedRoadRoute(key, data) {
    trackerRouteCache.set(key, data);
    try {
      sessionStorage.setItem(`savera_route_${key}`, JSON.stringify(data));
    } catch {}
  }

  async function fetchRoadRoute(startLat, startLng, endLat, endLng) {
    if (!startLat || !startLng || !endLat || !endLng) return null;
    const key = `${startLat.toFixed(4)},${startLng.toFixed(4)}->${endLat.toFixed(4)},${endLng.toFixed(4)}`;
    const cached = getCachedRoadRoute(key);
    if (cached) {
      return cached;
    }

    // Try primary OSRM, then secondary OSM mirror
    const endpoints = [
      `https://router.project-osrm.org/route/v1/driving/${startLng},${startLat};${endLng},${endLat}?overview=full&geometries=geojson`,
      `https://routing.openstreetmap.de/routed-car/route/v1/driving/${startLng},${startLat};${endLng},${endLat}?overview=full&geometries=geojson`
    ];

    for (const url of endpoints) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(3500) });
        if (res.ok) {
          const data = await res.json();
          if (data.code === 'Ok' && data.routes && data.routes.length > 0) {
            const route = data.routes[0];
            const coords = route.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
            const result = {
              coords,
              distanceMeters: route.distance,
              durationSeconds: route.duration
            };
            setCachedRoadRoute(key, result);
            return result;
          }
        }
      } catch (err) {}
    }

    // Road-aligned grid fallback: Never draw a diagonal jump through houses
    const fallbackCoords = generateRoadAlignedPath(startLat, startLng, endLat, endLng);
    return {
      coords: fallbackCoords,
      distanceMeters: calculateDistanceKm(startLat, startLng, endLat, endLng) * 1000,
      durationSeconds: Math.ceil(calculateDistanceKm(startLat, startLng, endLat, endLng) * 180)
    };
  }

  function animateRiderMarker(fromLat, fromLng, toLat, toLng, durationMs = 800) {
    if (!trackerRiderMarker) return;
    if (riderAnimFrame) cancelAnimationFrame(riderAnimFrame);

    const startTime = performance.now();

    function step(now) {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / durationMs);
      const ease = 1 - (1 - progress) * (1 - progress);
      const curLat = fromLat + (toLat - fromLat) * ease;
      const curLng = fromLng + (toLng - fromLng) * ease;

      if (trackerRiderMarker) {
        trackerRiderMarker.setLatLng([curLat, curLng]);
      }

      if (progress < 1) {
        riderAnimFrame = requestAnimationFrame(step);
      } else {
        riderAnimFrame = null;
      }
    }

    riderAnimFrame = requestAnimationFrame(step);
  }

  function resolveOrderCustomerCoords(order) {
    const parseValidCoords = (rawLat, rawLng) => {
      if (rawLat === null || rawLat === undefined || rawLat === '') return null;
      if (rawLng === null || rawLng === undefined || rawLng === '') return null;
      const lat = Number(rawLat);
      const lng = Number(rawLng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
      return { lat, lng };
    };

    if (order?.addressDetails) {
      const fromDetails = parseValidCoords(order.addressDetails.lat, order.addressDetails.lng);
      if (fromDetails) return fromDetails;
    }
    const fromOrder = parseValidCoords(order?.lat, order?.lng);
    if (fromOrder) return fromOrder;
    try {
      const addrs = (typeof dataService.getSavedAddresses === 'function')
        ? dataService.getSavedAddresses(currentUser?.id, currentUser?.email)
        : (typeof dataService.getAllAddressesRaw === 'function' ? dataService.getAllAddressesRaw() : []);
      if (Array.isArray(addrs) && addrs.length > 0) {
        const found = addrs.find(a => {
          if (!order?.deliveryAddress) return false;
          const matchStr = a.details || a.fullText || a.street || a.area || a.address;
          return matchStr && order.deliveryAddress.includes(matchStr);
        }) || addrs[0];
        if (found) {
          const fromSaved = parseValidCoords(found.lat, found.lng);
          if (fromSaved) return fromSaved;
        }
      }
    } catch {}
    return { lat: 12.7275, lng: 77.2740 };
  }

  function destroyTrackerLiveMap() {
    if (trackerSimulationInterval) {
      clearInterval(trackerSimulationInterval);
      trackerSimulationInterval = null;
    }
    if (riderAnimFrame) {
      cancelAnimationFrame(riderAnimFrame);
      riderAnimFrame = null;
    }
    const trackerLoadingPill = document.getElementById('tracker-map-loading-indicator');
    if (trackerLoadingPill) {
      trackerLoadingPill.style.display = 'none';
      trackerLoadingPill.classList.remove('is-hidden');
    }
    const mapCard = document.getElementById('tracker-live-map-card');
    if (mapCard) {
      mapCard.style.display = 'none';
      mapCard.classList.remove('is-expanded');
    }

    if (trackerLiveMap) {
      try {
        trackerLiveMap.remove();
      } catch {}
      trackerLiveMap = null;
    }
    trackerRiderMarker = null;
    trackerHomeMarker = null;
    trackerKitchenMarker = null;
    trackerRemainingLine = null;
    activeTrackingOrderId = null;
    lastRiderCoords = null;
    lastRouteFetchTime = 0;
    lastRouteFetchPos = null;
  }

  function isOrderRiderGoingToStore(order) {
    if (!order || order.status === 'on_the_way' || order.status === 'delivered' || order.status === 'cancelled' || order.status === 'undelivered') {
      return false;
    }
    if (typeof dataService.isOrderGoingToRestaurant === 'function') {
      return dataService.isOrderGoingToRestaurant(order);
    }
    const stage = String(order.riderPickupStage || order.addressDetails?.riderPickupStage || '').trim();
    return Boolean(order.assignedRiderPin) && stage === 'going_to_restaurant';
  }

  function updateTrackerDistanceAndEta(distKm, estMins, isLiveGps = true, goingToStore = false) {
    const distBadge = document.getElementById('tracker-map-distance-badge');
    if (distBadge) {
      distBadge.innerHTML = goingToStore
        ? `<i class="fa-solid fa-store"></i> ${distKm} km to restaurant (~${estMins} mins)`
        : `<i class="fa-solid fa-route"></i> ${distKm} km away (~${estMins} mins)`;
    }

    const etaTimeEl = document.getElementById('tracker-eta-time');
    const etaBreakdownEl = document.getElementById('tracker-eta-breakdown');
    if (etaTimeEl) {
      etaTimeEl.textContent = goingToStore
        ? `Picking up parcel (~${estMins} - ${estMins + 5} mins)`
        : `${estMins} - ${estMins + 4} Minutes`;
    }
    if (etaBreakdownEl) {
      etaBreakdownEl.style.display = 'block';
      etaBreakdownEl.textContent = goingToStore
        ? '🛵 Rider approaching restaurant for parcel pickup'
        : '🛵 Live rider travel time to your doorstep';
    }

    const statusText = document.getElementById('tracker-map-status-text');
    if (statusText) {
      if (goingToStore) {
        statusText.textContent = isLiveGps ? `Rider going to restaurant • Live GPS` : `Rider heading to restaurant`;
      } else {
        statusText.textContent = isLiveGps ? `Rider on the way • Live GPS` : `Rider on the way • In Transit`;
      }
    }
  }

  let lastRouteFetchTime = 0;
  let lastRouteFetchPos = null;

  async function updateTrackerRouteLine(riderLat, riderLng, dropLat, dropLng, isLiveGps = true, force = false, goingToStore = false) {
    const now = Date.now();
    let movedMeters = 999;
    if (lastRouteFetchPos) {
      const dLat = (riderLat - lastRouteFetchPos.lat) * 111000;
      const dLng = (riderLng - lastRouteFetchPos.lng) * 111000 * Math.cos(riderLat * Math.PI / 180);
      movedMeters = Math.sqrt(dLat * dLat + dLng * dLng);
    }
    if (!force && lastRouteFetchTime > 0 && (now - lastRouteFetchTime < 10000) && movedMeters < 40) {
      const distKm = calculateDistanceKm(riderLat, riderLng, dropLat, dropLng);
      const estMins = Math.max(2, Math.ceil(distKm * 3.2));
      updateTrackerDistanceAndEta(distKm, estMins, isLiveGps, goingToStore);
      return;
    }
    lastRouteFetchTime = now;
    lastRouteFetchPos = { lat: riderLat, lng: riderLng };

    const routeData = await fetchRoadRoute(riderLat, riderLng, dropLat, dropLng);
    if (!routeData || !routeData.coords || routeData.coords.length === 0) return;

    if (trackerRemainingLine && trackerLiveMap) {
      trackerRemainingLine.setLatLngs(routeData.coords);
    }

    const distKm = Math.round((routeData.distanceMeters / 1000) * 10) / 10;
    const estMins = Math.max(2, Math.ceil(routeData.durationSeconds / 60));
    updateTrackerDistanceAndEta(distKm, estMins, isLiveGps, goingToStore);
  }

  function updateTrackerRiderPosition(payload) {
    if (!trackerLiveMap || !trackerRiderMarker || !payload?.lat || !payload?.lng) return;
    const newLat = Number(payload.lat);
    const newLng = Number(payload.lng);

    const activeOrd = payload.order || (activeTrackingOrderId ? dataService.getOrderById(activeTrackingOrderId) : null);
    const goingToStore = typeof payload.isGoingToStore === 'boolean'
      ? payload.isGoingToStore
      : isOrderRiderGoingToStore(activeOrd);

    const restCoords = (typeof dataService.getRestaurantCoordinates === 'function')
      ? dataService.getRestaurantCoordinates()
      : RESTAURANT_COORDINATES;
    const dropCoords = goingToStore
      ? { lat: restCoords.lat, lng: restCoords.lng }
      : (trackerHomeMarker ? trackerHomeMarker.getLatLng() : { lat: 12.7275, lng: 77.2740 });

    // Smoothly glide marker from previous coordinates to new coordinates (no jumping across blocks)
    if (lastRiderCoords && (lastRiderCoords.lat !== newLat || lastRiderCoords.lng !== newLng)) {
      animateRiderMarker(lastRiderCoords.lat, lastRiderCoords.lng, newLat, newLng, 800);
    } else {
      trackerRiderMarker.setLatLng([newLat, newLng]);
    }
    lastRiderCoords = { lat: newLat, lng: newLng };

    // Update real road route line along the street network if not already custom-sliced
    if (!payload.hasCustomRoute) {
      updateTrackerRouteLine(newLat, newLng, dropCoords.lat, dropCoords.lng, payload.isLiveGps !== false, false, goingToStore);
    }
  }

  function handleIncomingRiderGps(payload) {
    if (!payload || !payload.lat || !payload.lng) return;
    if (!activeTrackingOrderId) return;

    const norm = (val) => String(val || '').trim().replace(/^#/, '');
    const cleanActive = norm(activeTrackingOrderId);
    const activeOrder = dataService.getOrderById(activeTrackingOrderId);
    const matchesOrder = !payload.orderId ||
      norm(payload.orderId) === cleanActive ||
      (Array.isArray(payload.orderIds) && payload.orderIds.some(id => norm(id) === cleanActive));
    const matchesRider = Boolean(
      payload.riderPin &&
      activeOrder?.assignedRiderPin &&
      String(payload.riderPin).trim() === String(activeOrder.assignedRiderPin).trim()
    );
    const isMatch = matchesOrder || matchesRider;

    if (isMatch) {
      if (trackerSimulationInterval) {
        clearInterval(trackerSimulationInterval);
        trackerSimulationInterval = null;
      }
      updateTrackerRiderPosition({
        lat: Number(payload.lat),
        lng: Number(payload.lng),
        riderName: payload.riderName || 'Delivery Partner',
        isLiveGps: true,
        order: activeOrder,
        isGoingToStore: isOrderRiderGoingToStore(activeOrder)
      });
    }
  }

  // Cross-context live GPS connection to Rider Delivery App
  window.addEventListener('quickbite:rider_location', (e) => {
    handleIncomingRiderGps(e.detail);
  });

  window.addEventListener('storage', (e) => {
    if (e.key === 'quickbite_live_rider_location' || (e.key && e.key.startsWith('quickbite_rider_location_'))) {
      try {
        const parsed = JSON.parse(e.newValue);
        handleIncomingRiderGps(parsed);
      } catch {}
    }
  });

  dataService.subscribeToChanges((event, payload) => {
    if (event === 'rider_location') {
      handleIncomingRiderGps(payload);
    }
  });

  function initTrackerLiveMap(order) {
    const mapCard = document.getElementById('tracker-live-map-card');
    const mapView = document.getElementById('tracker-live-map-view');
    if (!mapCard || !mapView) return;

    const goingToStore = isOrderRiderGoingToStore(order);

    if (order.status !== 'on_the_way' && !goingToStore) {
      destroyTrackerLiveMap();
      return;
    }

    mapCard.style.display = 'block';
    mapCard.classList.add('is-expanded');
    activeTrackingOrderId = order.id;

    const restLat = RESTAURANT_COORDINATES.lat;
    const restLng = RESTAURANT_COORDINATES.lng;
    const dropCoords = resolveOrderCustomerCoords(order);
    const routeTargetLat = goingToStore ? restLat : dropCoords.lat;
    const routeTargetLng = goingToStore ? restLng : dropCoords.lng;
    precacheNearbyMapTiles(routeTargetLat, routeTargetLng);

    const liveRider = dataService.getRiderLiveLocation(order.id, order.assignedRiderPin);
    const details = order.addressDetails || order.address_details || {};
    const savedRiderLat = Number(details.riderLat ?? order.riderLat);
    const savedRiderLng = Number(details.riderLng ?? order.riderLng);
    const hasSavedRiderCoords = Number.isFinite(savedRiderLat) && Number.isFinite(savedRiderLng) && !(savedRiderLat === 0 && savedRiderLng === 0);
    const hasRealRiderGps = Boolean(liveRider) || hasSavedRiderCoords;

    let riderLat = liveRider?.lat ?? (hasSavedRiderCoords ? savedRiderLat : (goingToStore ? (restLat - 0.008) : (restLat + (dropCoords.lat - restLat) * 0.55)));
    let riderLng = liveRider?.lng ?? (hasSavedRiderCoords ? savedRiderLng : (goingToStore ? (restLng - 0.006) : (restLng + (dropCoords.lng - restLng) * 0.55)));
    lastRiderCoords = { lat: riderLat, lng: riderLng };

    if (trackerLiveMap) {
      if (trackerHomeMarker) {
        trackerHomeMarker.setLatLng([dropCoords.lat, dropCoords.lng]);
      }
      if (trackerSimulationInterval) {
        clearInterval(trackerSimulationInterval);
        trackerSimulationInterval = null;
      }
      lastRouteFetchTime = 0;
      lastRouteFetchPos = null;
      updateTrackerRiderPosition({
        lat: riderLat,
        lng: riderLng,
        riderName: order.assignedRiderName || 'Delivery Partner',
        isLiveGps: hasRealRiderGps,
        order,
        isGoingToStore: goingToStore
      });
      setTimeout(() => {
        if (trackerLiveMap && trackerRiderMarker) {
          trackerLiveMap.invalidateSize();
          const b = L.latLngBounds([[riderLat, riderLng], [routeTargetLat, routeTargetLng]]);
          trackerLiveMap.fitBounds(b, { padding: [45, 45], maxZoom: 17 });
        }
      }, 200);
      return;
    }

    try {
      trackerLiveMap = L.map('tracker-live-map-view', {
        zoomControl: false,
        attributionControl: false,
        dragging: true,
        touchZoom: true,
        scrollWheelZoom: true,
        doubleClickZoom: true,
        boxZoom: true,
        tap: true
      }).setView([riderLat, riderLng], 15);

      // High-resolution Google Maps Roadmap layer
      const streetLayer = L.tileLayer('https://{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}&hl=en&gl=IN', {
        subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
        maxZoom: 20,
        maxNativeZoom: 19,
        keepBuffer: 6,
        attribution: '&copy; Google Maps'
      });
      streetLayer.on('tileerror', (err) => {
        if (err.tile && !err.tile.dataset.retried) {
          err.tile.dataset.retried = 'true';
          const { x, y, z } = err.coords;
          const sub = ['mt0', 'mt1', 'mt2', 'mt3'][(x + y) % 4];
          err.tile.src = `https://${sub}.google.com/vt/lyrs=m&x=${x}&y=${y}&z=${z}&hl=en&gl=IN`;
        }
      });
      streetLayer.addTo(trackerLiveMap);

      // 0. Kitchen Origin Marker (Savera Paradise Restaurant)
      const restCoords = (typeof dataService.getRestaurantCoordinates === 'function')
        ? dataService.getRestaurantCoordinates()
        : { lat: 12.7208891, lng: 77.2805103 };
      const kitchenIcon = L.divIcon({
        className: 'tracker-custom-marker-wrap',
        html: `<div class="tracker-pin-marker rest"><span class="marker-emoji">🏪</span><span class="marker-tooltip">Savera Kitchen</span></div>`,
        iconSize: [38, 38],
        iconAnchor: [19, 19]
      });
      trackerKitchenMarker = L.marker([restCoords.lat, restCoords.lng], { icon: kitchenIcon }).addTo(trackerLiveMap);

      // 1. Delivery Location Marker (Doorstep destination)
      const homeIcon = L.divIcon({
        className: 'tracker-custom-marker-wrap',
        html: `<div class="tracker-pin-marker home"><span class="marker-emoji">📍</span><span class="marker-tooltip">Delivery Location</span></div>`,
        iconSize: [40, 40],
        iconAnchor: [20, 20]
      });
      trackerHomeMarker = L.marker([dropCoords.lat, dropCoords.lng], { icon: homeIcon }).addTo(trackerLiveMap);

      // 2. Rider Moving Marker
      const riderName = order.assignedRiderName || 'Delivery Partner';
      const riderIcon = L.divIcon({
        className: 'tracker-custom-marker-wrap',
        html: `
          <div class="tracker-pin-marker rider" id="tracker-rider-pin">
            <div class="rider-pulse-ring"></div>
            <span class="marker-emoji">🛵</span>
            <span class="marker-tooltip">${escapeHtml(riderName)}</span>
          </div>
        `,
        iconSize: [44, 44],
        iconAnchor: [22, 22]
      });
      trackerRiderMarker = L.marker([riderLat, riderLng], { icon: riderIcon, zIndexOffset: 1000 }).addTo(trackerLiveMap);

      // 3. Real Road Route Polyline (Following actual streets & turns)
      const routeKey = `${riderLat.toFixed(4)},${riderLng.toFixed(4)}->${routeTargetLat.toFixed(4)},${routeTargetLng.toFixed(4)}`;
      const cachedRoute = getCachedRoadRoute(routeKey);

      // Never draw a crude zigzag across houses before road data arrives!
      const initialRoadCoords = cachedRoute?.coords || [];
      trackerRemainingLine = L.polyline(initialRoadCoords, {
        color: '#FF5A26',
        weight: 5,
        opacity: cachedRoute ? 0.95 : 0, // Keep invisible until real road coordinates are ready
        lineCap: 'round',
        lineJoin: 'round'
      }).addTo(trackerLiveMap);

      // Show sleek loading pill while tiles & street route stream in
      const trackerLoadingPill = document.getElementById('tracker-map-loading-indicator');
      if (trackerLoadingPill) {
        trackerLoadingPill.style.display = cachedRoute ? 'none' : 'inline-flex';
        trackerLoadingPill.classList.remove('is-hidden');
      }

      // Immediately display road distance and ETA estimate so badge never displays "Calculating route..."
      if (cachedRoute) {
        const distKm = Math.round((cachedRoute.distanceMeters / 1000) * 10) / 10;
        const estMins = Math.max(2, Math.ceil(cachedRoute.durationSeconds / 60));
        updateTrackerDistanceAndEta(distKm, estMins, hasRealRiderGps, goingToStore);
      } else {
        const initDistKm = calculateDistanceKm(riderLat, riderLng, routeTargetLat, routeTargetLng);
        const initMins = Math.max(3, Math.ceil(initDistKm * 3.2 + 2));
        updateTrackerDistanceAndEta(initDistKm, initMins, hasRealRiderGps, goingToStore);
      }

      // Fetch turn-by-turn road route and fade in smoothly
      fetchRoadRoute(riderLat, riderLng, routeTargetLat, routeTargetLng).then(routeData => {
        if (!trackerLiveMap || activeTrackingOrderId !== order.id) return;
        if (trackerLoadingPill) {
          trackerLoadingPill.classList.add('is-hidden');
          setTimeout(() => { trackerLoadingPill.style.display = 'none'; }, 400);
        }
        if (routeData?.coords && routeData.coords.length > 0) {
          if (trackerRemainingLine) {
            trackerRemainingLine.setLatLngs(routeData.coords);
            trackerRemainingLine.setStyle({ opacity: 0.95 }); // Smoothly reveal real street turns
          }
          const b = L.latLngBounds(routeData.coords);
          trackerLiveMap.fitBounds(b, { padding: [45, 45], maxZoom: 17 });

          const distKm = Math.round((routeData.distanceMeters / 1000) * 10) / 10;
          const estMins = Math.max(2, Math.ceil(routeData.durationSeconds / 60));
          updateTrackerDistanceAndEta(distKm, estMins, hasRealRiderGps, goingToStore);
        }
      });

      // Fit bounds between Rider and current Target (Restaurant in Stage 1, Customer in Stage 2)
      const initialBounds = L.latLngBounds([
        [riderLat, riderLng],
        [routeTargetLat, routeTargetLng]
      ]);
      trackerLiveMap.fitBounds(initialBounds, { padding: [45, 45], maxZoom: 17 });

      // Interactive Zoom & Expand Controls
      const btnZoomIn = document.getElementById('tracker-map-zoom-in-btn');
      if (btnZoomIn) {
        btnZoomIn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (trackerLiveMap) trackerLiveMap.zoomIn();
        };
      }

      const btnZoomOut = document.getElementById('tracker-map-zoom-out-btn');
      if (btnZoomOut) {
        btnZoomOut.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (trackerLiveMap) trackerLiveMap.zoomOut();
        };
      }

      const btnRecenter = document.getElementById('tracker-map-recenter-btn');
      if (btnRecenter) {
        btnRecenter.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          const currentTracked = activeTrackingOrderId ? dataService.getOrderById(activeTrackingOrderId) : null;
          const targetMarker = isOrderRiderGoingToStore(currentTracked) ? trackerKitchenMarker : trackerHomeMarker;
          if (trackerLiveMap && trackerRiderMarker && targetMarker) {
            const rPos = trackerRiderMarker.getLatLng();
            const hPos = targetMarker.getLatLng();
            const b = L.latLngBounds([
              [rPos.lat, rPos.lng],
              [hPos.lat, hPos.lng]
            ]);
            trackerLiveMap.fitBounds(b, { padding: [45, 45], maxZoom: 17 });
          }
        };
      }

      // If no live rider GPS has arrived yet, simulate rider moving along actual street network
      if (!hasRealRiderGps) {
        const simOriginLat = goingToStore ? riderLat : restLat;
        const simOriginLng = goingToStore ? riderLng : restLng;
        fetchRoadRoute(simOriginLat, simOriginLng, routeTargetLat, routeTargetLng).then(fullRoute => {
          if (!trackerLiveMap || activeTrackingOrderId !== order.id) return;
          if (!fullRoute || !fullRoute.coords || fullRoute.coords.length < 2) return;
          const roadPts = fullRoute.coords;
          let currentIdx = Math.max(1, Math.floor(roadPts.length * (goingToStore ? 0.15 : 0.45)));

          trackerSimulationInterval = setInterval(() => {
            if (!trackerLiveMap || activeTrackingOrderId !== order.id) return;
            currentIdx++;
            if (currentIdx >= roadPts.length - 1) {
              currentIdx = Math.max(1, Math.floor(roadPts.length * (goingToStore ? 0.15 : 0.45)));
            }
            const [sLat, sLng] = roadPts[currentIdx];
            const remainingRoad = roadPts.slice(currentIdx);
            if (trackerRemainingLine) {
              trackerRemainingLine.setLatLngs(remainingRoad);
            }
            const distKm = calculateDistanceKm(sLat, sLng, routeTargetLat, routeTargetLng);
            const estMins = Math.max(2, Math.ceil(distKm * 3.2));
            updateTrackerDistanceAndEta(distKm, estMins, false, goingToStore);

            updateTrackerRiderPosition({
              lat: sLat,
              lng: sLng,
              riderName: order.assignedRiderName || 'Delivery Partner',
              isLiveGps: false,
              hasCustomRoute: true,
              order,
              isGoingToStore: goingToStore
            });
          }, 3500);
        });
      }

      setTimeout(() => {
        if (trackerLiveMap) trackerLiveMap.invalidateSize();
      }, 300);

    } catch (err) {
      console.warn('[Live Tracker Map] Initialization error:', err);
    }
  }

  function isOrderPaidOnline(order) {
    if (!order) return false;
    const status = String(order.payment_status || order.paymentStatus || '').toLowerCase();
    const orderStatus = String(order.status || '').toLowerCase();
    if (orderStatus === 'pending_payment' || status === 'pending payment') return false;
    const method = String(order.payment_method || order.paymentMethod || '').toLowerCase();
    const cfStatus = String(order.cf_payment_status || order.cfPaymentStatus || '').toLowerCase();
    const addr = (order.address_details && typeof order.address_details === 'object')
      ? order.address_details
      : ((order.addressDetails && typeof order.addressDetails === 'object') ? order.addressDetails : {});
    const isCodOrCashSettled = Boolean(
      (method.includes('cod') || method.includes('cash')) &&
      order.is_paid_online !== true &&
      order.isPaidOnline !== true &&
      cfStatus !== 'success' &&
      !addr.paidMidDelivery
    );
    return Boolean(
      order.is_paid_online ||
      order.isPaidOnline ||
      addr.paidMidDelivery ||
      (status === 'paid' && !isCodOrCashSettled && !(Number(order.cash_collected || order.cashCollected || 0) > 0)) ||
      cfStatus === 'success' ||
      cfStatus === 'refund_initiated' ||
      cfStatus === 'refunded' ||
      order.cf_payment_id ||
      order.cfPaymentId ||
      order.doorstep_upi ||
      order.doorstepUpi ||
      method === 'online' ||
      addr.refund_status ||
      addr.refund_initiated_at
    );
  }

  function isOrderPaidMidDelivery(order) {
    if (!order || !isOrderPaidOnline(order)) return false;
    const addr = (order.address_details && typeof order.address_details === 'object')
      ? order.address_details
      : ((order.addressDetails && typeof order.addressDetails === 'object') ? order.addressDetails : {});
    const cfId = String(order.cfOrderId || order.cf_order_id || '');
    return Boolean(addr.paidMidDelivery || cfId.startsWith('midpay_') || cfId.includes('_midpay_'));
  }

  function isTakeawayOrder(order) {
    if (!order) return false;
    const addr = (order.address_details && typeof order.address_details === 'object')
      ? order.address_details
      : ((order.addressDetails && typeof order.addressDetails === 'object') ? order.addressDetails : {});
    const tag = String(addr.tag || addr.fulfillmentType || order.orderType || order.fulfillmentType || order.deliveryMode || '').toLowerCase();
    const fullAddr = String(order.deliveryAddress || order.delivery_address || '').toLowerCase();
    const payMethod = String(order.paymentMethod || order.payment_method || '').toLowerCase();
    return Boolean(
      tag.includes('takeaway') ||
      tag.includes('pickup') ||
      fullAddr.includes('takeaway') ||
      fullAddr.includes('self pickup') ||
      fullAddr.includes('self-pickup') ||
      fullAddr.includes('counter pickup') ||
      payMethod.includes('takeaway')
    );
  }

  function getOrderTotalNumeric(order) {
    if (!order) return 0;
    const addr = (order.address_details && typeof order.address_details === 'object')
      ? order.address_details
      : ((order.addressDetails && typeof order.addressDetails === 'object') ? order.addressDetails : {});
    if (typeof addr.numericTotal === 'number' && Number.isFinite(addr.numericTotal) && addr.numericTotal > 0) {
      return Math.round(addr.numericTotal);
    }
    if (typeof order.numeric_total === 'number' && Number.isFinite(order.numeric_total) && order.numeric_total > 0) {
      return Math.round(order.numeric_total);
    }
    const parsed = parseFloat(String(order.total || '0').replace(/[^0-9.]/g, '')) || 0;
    return Math.round(parsed);
  }

  function canPayOrderMidDelivery(order) {
    if (!order) return false;
    const status = String(order.status || '').toLowerCase();
    if (!['pending', 'accepted', 'cooking', 'ready_for_pickup', 'on_the_way'].includes(status)) return false;
    if (isOrderPaidOnline(order)) return false;
    return getOrderTotalNumeric(order) > 0;
  }

  function getOrderRefundState(order) {
    if (!order) return { isOnline: false, isRefunded: false, isInitiated: false, arn: '', amount: '' };
    const addr = (order.address_details && typeof order.address_details === 'object')
      ? order.address_details
      : ((order.addressDetails && typeof order.addressDetails === 'object') ? order.addressDetails : {});
    const cfStatus = String(order.cf_payment_status || order.cfPaymentStatus || '').toUpperCase();
    const refundStatus = String(addr.refund_status || order.refundStatus || '').toUpperCase();
    const isOnline = isOrderPaidOnline(order);

    const isRefunded = isOnline && (
      cfStatus === 'REFUNDED' ||
      Boolean(addr.refund_completed_at) ||
      (order.status === 'cancelled' && refundStatus === 'SUCCESS' && (Boolean(addr.refund_arn) || Boolean(addr.refund_completed_at)))
    );

    const isFailed = refundStatus === 'FAILED';
    const isInitiated = isOnline && !isRefunded && !isFailed && (
      cfStatus === 'REFUND_INITIATED' ||
      refundStatus === 'INITIATED' ||
      refundStatus === 'PENDING' ||
      refundStatus === 'SUCCESS' ||
      Boolean(addr.refund_initiated_at) ||
      order.status === 'cancelled'
    );

    return {
      isOnline,
      isRefunded,
      isInitiated,
      arn: addr.refund_arn || '',
      amount: addr.refund_amount || order.total || ''
    };
  }

  function renderOrderTracker(orderId) {
    orders = dataService.getOrders();
    const userPhone = getCurrentUserPhone();
    const userEmail = currentUser?.email || '';
    const activeOrders = dataService.getCustomerActiveOrders(currentUser?.id, userEmail, userPhone);
    updateLiveOrderTrackPulse();
    const allUserOrders = dataService.getCustomerOrders(currentUser?.id, userEmail, userPhone);

    // Look for target order in customer's own orders (or explicit orderId), normalized across '#' prefix
    const cleanTargetId = orderId ? String(orderId).trim().replace(/^#/, '') : '';
    let order = cleanTargetId
      ? (allUserOrders.find(o => o && String(o.id || '').replace(/^#/, '') === cleanTargetId) ||
         orders.find(o => o && !o._staffSynced && String(o.id || '').replace(/^#/, '') === cleanTargetId))
      : null;
    if (!order) {
      order = activeOrders[0] || allUserOrders[0] || null;
    }
    if (!order) return;
    activeOrderId = order.id;

    const selectorWrap = document.getElementById('order-selector-wrap');
    const tabsContainer = document.getElementById('order-tabs-scroll');
    const countEl = document.getElementById('order-selector-count');
    const itemsPreview = document.getElementById('order-items-preview');
    const btnOrderMore = document.getElementById('btn-order-more');

    // Multi-order switcher visibility
    if (activeOrders.length <= 1) {
      if (selectorWrap) selectorWrap.style.display = 'none';
      if (btnOrderMore) btnOrderMore.style.display = 'none';
    } else {
      if (selectorWrap) selectorWrap.style.display = 'block';
      if (btnOrderMore) btnOrderMore.style.display = 'block';
      if (countEl) countEl.textContent = `${activeOrders.length} Active Orders`;

      // Render order tabs ONLY for active orders
      if (tabsContainer) {
        tabsContainer.innerHTML = activeOrders.map(ord => {
          const isActive = ord.id === activeOrderId;
          const statusClass = `status-${escapeHtml(ord.status || 'accepted')}`;
          const safeOrdId = escapeHtml(ord.id);
          return `
            <button class="order-tab-btn ${isActive ? 'active' : ''}" data-order-id="${safeOrdId}" type="button">
              <span class="order-tab-id">${safeOrdId}</span>
              <span class="order-tab-status ${statusClass}">
                <span class="status-dot"></span>
                <span>${escapeHtml(ord.statusLabel || 'Processing')}</span>
              </span>
            </button>
          `;
        }).join('');

        // Tab click events
        tabsContainer.querySelectorAll('.order-tab-btn').forEach(btn => {
          btn.addEventListener('click', () => {
            const clickedId = btn.getAttribute('data-order-id');
            if (clickedId && clickedId !== activeOrderId) {
              renderOrderTracker(clickedId);
            }
          });
        });
      }
    }

    // Always render order items summary, total, bag code, payment & address
    if (itemsPreview) itemsPreview.style.display = 'flex';
    const itemsTextEl = document.getElementById('items-preview-text');
    const itemsPriceEl = document.getElementById('items-preview-price');
    const itemsMetaEl = document.getElementById('items-preview-meta');
    if (itemsTextEl) {
      const formattedItemsList = Array.isArray(order.items) && order.items.length > 0
        ? order.items.map(i => {
            const cItems = normalizeComboItems(i.comboItems ?? i.combo_items);
            const base = `${i.quantity || 1}x ${i.name}`;
            return cItems.length > 0 ? `${base} (${cItems.join(', ')})` : base;
          }).join(', ')
        : '';
      itemsTextEl.textContent = formattedItemsList || order.itemsSummary || 'Delicious meal';
    }
    if (itemsPriceEl) itemsPriceEl.textContent = order.total || '₹0';
    if (itemsMetaEl) {
      const metaParts = [];
      if (order.pickupCode) {
        metaParts.push(`🏷️ Bag: <strong>${escapeHtml(order.pickupCode)}</strong>`);
      }
      if (isOrderPaidOnline(order)) {
        metaParts.push(isOrderPaidMidDelivery(order) ? '💳 Paid Online Mid-Delivery ✅ (₹0 due)' : '💳 Paid Online ✅ (₹0 due)');
      } else if (order.paymentMethod) {
        metaParts.push(`💵 ${escapeHtml(order.paymentMethod)}`);
      }
      if (order.deliveryAddress) {
        const cleanAddr = order.deliveryAddress.replace(/\[Phone:.*?\]/g, '').trim();
        metaParts.push(`📍 ${escapeHtml(cleanAddr)}`);
      }
      itemsMetaEl.innerHTML = metaParts.join(' • ');
    }

    // Update order ID
    const orderIdEl = document.getElementById('order-id-num');
    if (orderIdEl) orderIdEl.textContent = order.id;

    // Update title & icon based on status
    const goingToStore = isOrderRiderGoingToStore(order);
    const successIcon = document.getElementById('order-success-icon');
    const modalTitle = document.getElementById('order-modal-title');
    const modalCard = document.querySelector('.order-modal-card');
    if (modalCard) {
      if (order.status === 'on_the_way' || goingToStore) modalCard.classList.add('is-dispatched');
      else modalCard.classList.remove('is-dispatched');
    }

    const isPendingPayment = order.status === 'pending_payment';
    if (order.status === 'cancelled') {
      if (successIcon) successIcon.textContent = '❌';
      if (modalTitle) modalTitle.textContent = 'Order Cancelled';
    } else if (isPendingPayment) {
      if (successIcon) successIcon.textContent = '⏳';
      if (modalTitle) modalTitle.textContent = 'Awaiting Payment Confirmation';
    } else if (order.status === 'undelivered') {
      if (successIcon) successIcon.textContent = '📦';
      if (modalTitle) modalTitle.textContent = 'Order Undelivered (Returned)';
    } else if (order.status === 'on_the_way') {
      if (successIcon) successIcon.textContent = '🛵';
      if (modalTitle) modalTitle.textContent = 'Out for Delivery!';
    } else if (goingToStore) {
      if (successIcon) successIcon.textContent = '🏍️';
      if (modalTitle) modalTitle.textContent = 'Rider Going to Restaurant!';
    } else if (order.status === 'delivered') {
      if (successIcon) successIcon.textContent = '🎉';
      if (modalTitle) modalTitle.textContent = 'Order Delivered!';
    } else {
      if (successIcon) successIcon.textContent = '🔥';
      if (modalTitle) modalTitle.textContent = 'Order Confirmed & Sizzling!';
    }

    // Update Subtitle based on status
    const modalSub = document.getElementById('order-modal-sub');
    if (modalSub) {
      const safeOrderId = escapeHtml(order.id);
      if (order.status === 'cancelled') {
        const isCustomerCancelled = order.cancelledBy === 'customer' || order.cancellationReason === 'Cancelled by customer';
        const cancelActor = isCustomerCancelled ? 'you' : 'the kitchen';
        const reasonHtml = order.cancellationReason ? `<br><span style="color:#B91C1C; font-size:0.86rem; display:inline-flex; align-items:center; gap:6px; margin-top:6px; font-weight:600;"><i class="fa-solid fa-circle-exclamation"></i> Reason: ${escapeHtml(order.cancellationReason)}</span>` : '';
        const refundState = getOrderRefundState(order);
        let refundBannerHtml = '';
        if (refundState.isRefunded) {
          refundBannerHtml = `
            <div class="refund-alert-pill refund-completed" style="margin-top: 10px; background: #ECFDF5; border: 1px solid #10B981; border-radius: 8px; padding: 10px 14px; text-align: left; display: flex; align-items: flex-start; gap: 10px;">
              <div style="background: #10B981; color: #FFFFFF; width: 24px; height: 24px; border-radius: 50%; display: flex; align-items: center; justify-content: center; flex-shrink: 0; font-size: 0.8rem; margin-top: 2px;">
                <i class="fa-solid fa-check"></i>
              </div>
              <div>
                <div style="color: #065F46; font-weight: 700; font-size: 0.9rem; display: flex; align-items: center; gap: 8px;">
                  <span>Refund Completed</span>
                  <span style="background: #D1FAE5; color: #047857; font-size: 0.74rem; font-weight: 800; padding: 2px 8px; border-radius: 12px; border: 1px solid #6EE7B7;">Credited to Bank</span>
                </div>
                <div style="color: #047857; font-size: 0.82rem; margin-top: 3px; font-weight: 500; line-height: 1.4;">
                  100% refund has been processed and credited directly to your original payment account.${refundState.arn ? ` Bank Reference / UTR: <strong>${escapeHtml(refundState.arn)}</strong>` : ''}
                </div>
              </div>
            </div>
          `;
        } else if (refundState.isInitiated) {
          refundBannerHtml = `
            <div class="refund-alert-pill" style="margin-top: 10px; background: #ECFDF5; border: 1px solid #10B981; border-radius: 8px; padding: 10px 14px; text-align: left; display: flex; align-items: flex-start; gap: 10px;">
              <div style="background: #10B981; color: #FFFFFF; width: 24px; height: 24px; border-radius: 50%; display: flex; align-items: center; justify-content: center; flex-shrink: 0; font-size: 0.8rem; margin-top: 2px;">
                <i class="fa-solid fa-rotate-left"></i>
              </div>
              <div>
                <div style="color: #065F46; font-weight: 700; font-size: 0.9rem; display: flex; align-items: center; gap: 8px;">
                  <span>Refund Initiated</span>
                  <span style="background: #D1FAE5; color: #047857; font-size: 0.74rem; font-weight: 800; padding: 2px 8px; border-radius: 12px; border: 1px solid #6EE7B7;">Within 1 Hour</span>
                </div>
                <div style="color: #047857; font-size: 0.82rem; margin-top: 3px; font-weight: 500; line-height: 1.4;">
                  100% refund has been initiated automatically via Cashfree. It will be credited back to your original payment account within an hour.
                </div>
              </div>
            </div>
          `;
        }
        modalSub.innerHTML = `Order <strong id="order-id-num">${safeOrderId}</strong> was cancelled by ${cancelActor}.${reasonHtml}${refundBannerHtml}`;
      } else if (order.status === 'undelivered') {
        const rawUndelivReason = String(order.undeliveredReason || order.cancellationReason || '').trim();
        const reasonLower = rawUndelivReason.toLowerCase();
        const reasonHtml = rawUndelivReason ? `<br><span style="color:#B91C1C; font-size:0.86rem; display:inline-flex; align-items:center; gap:6px; margin-top:6px; font-weight:600;"><i class="fa-solid fa-triangle-exclamation"></i> Reason: ${escapeHtml(rawUndelivReason)}</span>` : '';
        const undelivDetail = reasonLower.includes('refused')
          ? 'Delivery was declined at the doorstep. Parcel returned to Savera Paradise kitchen.'
          : (reasonLower.includes('10 min') || reasonLower.includes('10-min')
              ? 'Our rider waited at your doorstep for 10 minutes but could not reach you. Parcel returned to Savera Paradise kitchen.'
              : (reasonLower.includes('7 min') || reasonLower.includes('7-min') || reasonLower.includes('no customer response') || reasonLower.includes('waited')
                  ? 'Our rider waited at your doorstep for 7 minutes with no response. Parcel returned to Savera Paradise kitchen.'
                  : 'Delivery could not be completed at the doorstep. Parcel returned to Savera Paradise kitchen.'));
        modalSub.innerHTML = `Order <strong id="order-id-num">${safeOrderId}</strong> was marked undelivered. ${undelivDetail}${reasonHtml}`;
      } else if (order.status === 'accepted' || order.status === 'pending') {
        modalSub.innerHTML = `Order <strong id="order-id-num">${safeOrderId}</strong> has been accepted by our kitchen.`;
      } else if (order.status === 'cooking') {
        modalSub.innerHTML = `Order <strong id="order-id-num">${safeOrderId}</strong> is being freshly prepared in our kitchen.`;
      } else if (goingToStore) {
        const rName = escapeHtml(order.assignedRiderName || 'Delivery partner');
        modalSub.innerHTML = `Order <strong id="order-id-num">${safeOrderId}</strong> accepted by ${rName} — heading to Savera Paradise to pick up your parcel!`;
      } else if (order.status === 'ready_for_pickup') {
        modalSub.innerHTML = `Order <strong id="order-id-num">${safeOrderId}</strong> is packed and ready to dispatch!`;
      } else if (order.status === 'on_the_way') {
        const waitingNotice = order.riderWaitingAtDoorstep ? `<br><span style="color:#D97706; font-size:0.9rem; font-weight:700; display:inline-flex; align-items:center; gap:6px; margin-top:8px; background:#FEF3C7; padding:6px 10px; border-radius:6px; border:1px solid #FCD34D;"><i class="fa-solid fa-bell fa-shake"></i> ⚠️ Your rider is at your doorstep right now! Please open the door or check your phone.</span>` : '';
        modalSub.innerHTML = `Order <strong id="order-id-num">${safeOrderId}</strong> is on the way to your doorstep!${waitingNotice}`;
      } else if (order.status === 'delivered') {
        modalSub.innerHTML = `Order <strong id="order-id-num">${safeOrderId}</strong> has arrived at your door! 🎉 Saved to <strong>My Orders</strong>.`;
      } else if (isPendingPayment) {
        modalSub.innerHTML = `Order <strong id="order-id-num">${safeOrderId}</strong> is awaiting payment confirmation from your bank/UPI app. It has not been sent to our kitchen yet.`;
      } else {
        modalSub.innerHTML = `Order <strong id="order-id-num">${safeOrderId}</strong> has been accepted by our kitchen.`;
      }
    }

    // Update ETA Time (Kitchen Preparing Time + Rider travel time)
    const etaEl = document.getElementById('tracker-eta-time');
    const etaBreakdownEl = document.getElementById('tracker-eta-breakdown');
    if (etaEl) {
      const liveSettings = dataService.getSettings();
      const orderLat = Number(order.lat ?? order.addressDetails?.lat);
      const orderLng = Number(order.lng ?? order.addressDetails?.lng);
      let orderDistKm = Number(order.addressDetails?.distanceKm);
      if ((!Number.isFinite(orderDistKm) || orderDistKm <= 0) && Number.isFinite(orderLat) && Number.isFinite(orderLng) && !(orderLat === 0 && orderLng === 0) && typeof dataService.calculateDistanceToRestaurant === 'function') {
        const calcDist = dataService.calculateDistanceToRestaurant(orderLat, orderLng);
        if (calcDist !== null && Number.isFinite(calcDist)) orderDistKm = calcDist;
      }
      const orderPrepMin = order.kitchenPrepMinMins ?? order.addressDetails?.kitchenPrepMinMins;
      const orderPrepMax = order.kitchenPrepMaxMins ?? order.addressDetails?.kitchenPrepMaxMins;
      const orderBagPrep = (orderPrepMin !== undefined && orderPrepMin !== null && orderPrepMin !== '' && Number.isFinite(Number(orderPrepMin)))
        ? { minMins: Number(orderPrepMin), maxMins: Number(orderPrepMax ?? orderPrepMin) }
        : computeBagPrepTimeRange(order.items, dataService.getDishes(), dataService.getCornersMap(), liveSettings);
      const etaInfo = computeEstimatedDeliveryEta(
        (Number.isFinite(orderDistKm) && orderDistKm > 0) ? orderDistKm : null,
        liveSettings,
        orderBagPrep
      );

      if (order.status === 'cancelled') {
        etaEl.textContent = 'Order Cancelled';
        if (etaBreakdownEl) etaBreakdownEl.style.display = 'none';
      } else if (order.status === 'delivered') {
        etaEl.textContent = order.eta || 'Delivered';
        if (etaBreakdownEl) etaBreakdownEl.style.display = 'none';
      } else if (order.status === 'undelivered') {
        etaEl.textContent = 'Undelivered';
        if (etaBreakdownEl) etaBreakdownEl.style.display = 'none';
      } else if (order.status === 'on_the_way') {
        etaEl.textContent = order.eta || `${etaInfo.rideMinMins} - ${etaInfo.rideMinMins + 5} Minutes`;
        if (etaBreakdownEl) {
          etaBreakdownEl.style.display = 'block';
          etaBreakdownEl.textContent = '🛵 Rider is on the way with your parcel';
        }
      } else if (order.status === 'ready_for_pickup') {
        if (goingToStore) {
          etaEl.textContent = 'Rider Going to Restaurant';
          if (etaBreakdownEl) {
            etaBreakdownEl.style.display = 'block';
            etaBreakdownEl.textContent = `📦 Food packed & ready • 🛵 Rider travel: ${etaInfo.rideLabel}`;
          }
        } else {
          etaEl.textContent = `${etaInfo.rideMinMins} - ${etaInfo.rideMinMins + 5} Minutes`;
          if (etaBreakdownEl) {
            etaBreakdownEl.style.display = 'block';
            etaBreakdownEl.textContent = `📦 Packed & ready for dispatch • 🛵 Rider travel: ${etaInfo.rideLabel}`;
          }
        }
      } else if (goingToStore) {
        etaEl.textContent = etaInfo.longLabel;
        if (etaBreakdownEl) {
          etaBreakdownEl.style.display = 'block';
          etaBreakdownEl.textContent = `🛵 Rider heading to kitchen • 🍳 Prep: ${etaInfo.prepLabel} + ${etaInfo.rideLabel} ride`;
        }
      } else {
        etaEl.textContent = etaInfo.longLabel;
        if (etaBreakdownEl) {
          etaBreakdownEl.style.display = 'block';
          etaBreakdownEl.textContent = `🍳 Prep: ${etaInfo.prepLabel} + 🛵 Delivery: ${etaInfo.rideLabel}`;
        }
      }
    }

    // Mid-Delivery Pay Online Card (Active unpaid Delivery COD & Takeaway orders)
    const trackerMidpayCard = document.getElementById('tracker-midpay-card');
    if (trackerMidpayCard) {
      const statusLower = String(order.status || '').toLowerCase();
      if (canPayOrderMidDelivery(order)) {
        const payableAmt = getOrderTotalNumeric(order);
        const takeaway = isTakeawayOrder(order);
        const headline = takeaway
          ? 'Pay Online Now — Express Pickup'
          : (statusLower === 'on_the_way' ? 'Pay Now for Hassle-Free Delivery' : 'Pay Online Now — Hassle-Free Handover');
        const subline = takeaway
          ? `Skip the counter billing wait — pay ₹${payableAmt} online via UPI or Card.`
          : (order.riderWaitingAtDoorstep
              ? `Rider is at your door! Pay ₹${payableAmt} online right now — no cash or QR scan needed.`
              : `No doorstep cash or QR wait — pay ₹${payableAmt} via UPI/Card and rider gets updated live.`);
        trackerMidpayCard.classList.remove('is-paid');
        trackerMidpayCard.style.display = 'flex';
        trackerMidpayCard.innerHTML = `
          <div class="tracker-midpay-top">
            <div class="tracker-midpay-icon"><i class="fa-solid fa-bolt"></i></div>
            <div>
              <div class="tracker-midpay-title">${headline}</div>
              <div class="tracker-midpay-sub">${subline}</div>
            </div>
          </div>
          <button type="button" class="btn-tracker-pay-mid-delivery" id="btn-tracker-pay-mid-delivery" data-order-id="${escapeHtml(order.id)}">
            <i class="fa-solid fa-credit-card"></i>
            <span>Pay ₹${payableAmt} Online Now</span>
          </button>
        `;
        const payBtn = document.getElementById('btn-tracker-pay-mid-delivery');
        if (payBtn) {
          payBtn.addEventListener('click', () => {
            startMidDeliveryOnlinePayment(order.id, payBtn);
          });
        }
      } else if (isOrderPaidMidDelivery(order) && !['cancelled', 'undelivered'].includes(statusLower)) {
        trackerMidpayCard.classList.add('is-paid');
        trackerMidpayCard.style.display = 'flex';
        trackerMidpayCard.innerHTML = `
          <div class="tracker-midpay-top">
            <div class="tracker-midpay-icon"><i class="fa-solid fa-circle-check"></i></div>
            <div>
              <div class="tracker-midpay-title">✅ Paid Online Mid-Delivery</div>
              <div class="tracker-midpay-sub">₹0 to collect at delivery — kitchen &amp; delivery partner updated live!</div>
            </div>
          </div>
        `;
      } else {
        trackerMidpayCard.style.display = 'none';
        trackerMidpayCard.innerHTML = '';
      }
    }

    // Update Dynamic Contextual Calling Card:
    // Before or while preparing: Call Restaurant Kitchen
    // After rider assignment or dispatch: Call Delivery Boy
    const contactCardEl = document.getElementById('tracker-contact-card');
    if (contactCardEl) {
      const isDispatched = order.status === 'on_the_way' || goingToStore;
      const isDelivered = order.status === 'delivered';
      const settings = dataService.getSettings();
      const restaurantPhone = settings?.restaurantPhone || settings?.helpline || '+91 98450 12345';
      const cleanRestDigits = restaurantPhone.replace(/\D/g, '');
      const dialerRestPhone = cleanRestDigits.length === 10 ? `+91${cleanRestDigits}` : `+${cleanRestDigits}`;

      if (order.status === 'cancelled') {
        const refundState = getOrderRefundState(order);
        const cleanTotal = order.total || '';
        let refundCardHtml = '';
        if (refundState.isRefunded) {
          refundCardHtml = `
            <div class="tracker-refund-status-card is-refunded" style="margin-top: 10px; margin-bottom: 12px; background: #F0FDF4; border: 1px solid #86EFAC; border-radius: 10px; padding: 12px 14px; display: flex; align-items: flex-start; gap: 10px; text-align: left;">
              <div style="background: #16A34A; color: #FFFFFF; border-radius: 50%; width: 28px; height: 28px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; font-size: 0.9rem;">
                <i class="fa-solid fa-check-double"></i>
              </div>
              <div style="flex: 1;">
                <div style="font-weight: 700; color: #15803D; font-size: 0.92rem; display: flex; align-items: center; justify-content: space-between;">
                  <span>100% Refund Completed</span>
                  <span style="font-size: 0.74rem; background: #DCFCE7; color: #15803D; font-weight: 800; padding: 2px 8px; border-radius: 12px; border: 1px solid #86EFAC;">Credited</span>
                </div>
                <div style="font-size: 0.82rem; color: #166534; margin-top: 3px; line-height: 1.4;">
                  Payment ${cleanTotal ? `of <strong>${escapeHtml(cleanTotal)}</strong> ` : ''}has been refunded and credited to your original payment account.
                  ${refundState.arn ? `<br><span style="font-size: 0.76rem; color: #065F46; font-weight: 600;">Bank Ref / ARN: ${escapeHtml(refundState.arn)}</span>` : ''}
                </div>
              </div>
            </div>
          `;
        } else if (refundState.isInitiated) {
          refundCardHtml = `
            <div class="tracker-refund-status-card" style="margin-top: 10px; margin-bottom: 12px; background: #F0FDF4; border: 1px solid #86EFAC; border-radius: 10px; padding: 12px 14px; display: flex; align-items: flex-start; gap: 10px; text-align: left;">
              <div style="background: #DCFCE7; color: #16A34A; border-radius: 50%; width: 28px; height: 28px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; font-size: 0.9rem;">
                <i class="fa-solid fa-check"></i>
              </div>
              <div style="flex: 1;">
                <div style="font-weight: 700; color: #15803D; font-size: 0.92rem; display: flex; align-items: center; justify-content: space-between;">
                  <span>100% Refund Initiated</span>
                  <span style="font-size: 0.74rem; background: #BBF7D0; color: #14532D; font-weight: 800; padding: 2px 8px; border-radius: 12px;">Within 1 Hour</span>
                </div>
                <div style="font-size: 0.82rem; color: #166534; margin-top: 3px; line-height: 1.4;">
                  Payment ${cleanTotal ? `of <strong>${escapeHtml(cleanTotal)}</strong> ` : ''}has been refunded via Cashfree. Funds will be credited to your original UPI/bank account within an hour.
                </div>
              </div>
            </div>
          `;
        }

        contactCardEl.innerHTML = `
          <div class="order-cancelled-notice-card">
            <div class="notice-icon"><i class="fa-solid fa-circle-xmark"></i></div>
            <div>
              <div class="notice-title">This Order Was Cancelled</div>
              <div class="notice-reason">${escapeHtml(order.cancellationReason || 'Kitchen was unable to fulfill this order at this time.')}</div>
            </div>
          </div>
          ${refundCardHtml}
          <div class="tracker-contact-header">
            <div class="tracker-contact-entity">
              <div class="tracker-contact-avatar kitchen" style="background:#FEF2F2; color:#DC2626; border-color:#FECACA;">
                <i class="fa-solid fa-store"></i>
              </div>
              <div class="tracker-contact-details">
                <span class="tracker-contact-name">Restaurant Kitchen</span>
                <span class="tracker-contact-role">Contact for support</span>
              </div>
            </div>
            <span class="tracker-contact-badge" style="background:#FEF2F2; color:#DC2626; border-color:#FECACA;">Cancelled</span>
          </div>
          <div class="swipe-to-call-track kitchen" id="swipe-track-kitchen" data-phone="${dialerRestPhone}" data-label="Kitchen">
            <div class="swipe-to-call-fill"></div>
            <div class="swipe-to-call-text">
              <i class="fa-solid fa-phone"></i> Slide to Call Kitchen (${escapeHtml(restaurantPhone)})
            </div>
            <div class="swipe-to-call-thumb">
              <i class="fa-solid fa-phone"></i>
            </div>
          </div>
        `;
        initSwipeToCall(contactCardEl.querySelector('.swipe-to-call-track'));
      } else if (isDispatched) {
        // After dispatch: Delivery Partner Calling Button
        const riderPin = order.assignedRiderPin;
        const rider = riderPin ? dataService.getRiderByPin(riderPin) : null;
        const riderName = order.assignedRiderName || rider?.name || 'Savera Paradise Delivery Partner';
        const riderVehicle = order.assignedRiderVehicle || rider?.vehicle || '🏍️ Express Bike';
        const rawRiderPhone = order.assignedRiderPhone || rider?.phone || '+91 98765 43210';
        const cleanRiderDigits = rawRiderPhone.replace(/\D/g, '');
        const dialerRiderPhone = cleanRiderDigits.length === 10 ? `+91${cleanRiderDigits}` : `+${cleanRiderDigits}`;
        const displayRiderPhone = cleanRiderDigits.length >= 10 ? `+91 ${cleanRiderDigits.slice(-10, -5)} ${cleanRiderDigits.slice(-5)}` : rawRiderPhone;

        const waText = encodeURIComponent(`Hi ${riderName}, I'm the customer for Order ${order.id}. Could you give an update on your delivery location?`);
        const waUrl = cleanRiderDigits.length >= 10 ? `https://wa.me/91${cleanRiderDigits.slice(-10)}?text=${waText}` : '#';

        contactCardEl.innerHTML = `
          <div class="tracker-contact-header">
            <div class="tracker-contact-entity">
              <div class="tracker-contact-avatar rider">
                <i class="fa-solid fa-motorcycle"></i>
              </div>
              <div class="tracker-contact-details">
                <h4>${escapeHtml(riderName)}</h4>
                <p><i class="fa-solid fa-route"></i> ${escapeHtml(riderVehicle)} • ${goingToStore ? 'Going to Restaurant to Pick Up' : 'Dispatched for Delivery'}</p>
              </div>
            </div>
            <span class="tracker-contact-badge rider">
              <i class="fa-solid fa-person-biking"></i> ${goingToStore ? 'Heading to Store' : 'On Delivery'}
            </span>
          </div>

          <div class="swipe-to-call-container">
            <div class="swipe-to-call-track rider" id="swipe-track-rider" data-phone="${dialerRiderPhone}" data-label="Delivery Partner">
              <div class="swipe-to-call-fill"></div>
              <div class="swipe-to-call-text">
                <span class="swipe-text-shimmer">Swipe to Call Delivery Boy</span>
                <span class="swipe-chevrons">
                  <i class="fa-solid fa-chevron-right"></i>
                  <i class="fa-solid fa-chevron-right"></i>
                  <i class="fa-solid fa-chevron-right"></i>
                </span>
              </div>
              <div class="swipe-to-call-thumb" role="button" aria-label="Swipe to Call Delivery Boy" tabindex="0">
                <div class="thumb-glow"></div>
                <i class="fa-solid fa-phone"></i>
              </div>
            </div>
          </div>

          <div class="tracker-secondary-wa-row">
            <a href="${waUrl}" target="_blank" rel="noopener noreferrer" class="tracker-contact-wa-link" title="WhatsApp Delivery Boy">
              <i class="fa-brands fa-whatsapp"></i> Need to text? Chat on WhatsApp
            </a>
          </div>

          <div class="tracker-contact-note">
            <i class="fa-solid fa-shield-halved"></i> Swipe right to call your delivery boy for live gate coordination and quick doorstep handover.
          </div>
        `;
        initSwipeToCall(contactCardEl.querySelector('.swipe-to-call-track'));
      } else if (isDelivered) {
        // Delivered: Completed status with support option
        contactCardEl.innerHTML = `
          <div class="tracker-contact-header">
            <div class="tracker-contact-entity">
              <div class="tracker-contact-avatar" style="background:#ECFDF5; border-color:#A7F3D0; color:#059669;">
                <i class="fa-solid fa-circle-check"></i>
              </div>
              <div class="tracker-contact-details">
                <h4>Order Delivered 🎉</h4>
                <p>Delivered by ${escapeHtml(order.assignedRiderName || 'Delivery Partner')}</p>
              </div>
            </div>
            <span class="tracker-contact-badge" style="background:#ECFDF5; color:#059669; border-color:#D1FAE5;">
              Completed
            </span>
          </div>

          <div class="swipe-to-call-container">
            <div class="swipe-to-call-track" id="swipe-track-restaurant" data-phone="${dialerRestPhone}" data-label="Restaurant Support">
              <div class="swipe-to-call-fill"></div>
              <div class="swipe-to-call-text">
                <span class="swipe-text-shimmer">Swipe to Call Support</span>
                <span class="swipe-chevrons">
                  <i class="fa-solid fa-chevron-right"></i>
                  <i class="fa-solid fa-chevron-right"></i>
                  <i class="fa-solid fa-chevron-right"></i>
                </span>
              </div>
              <div class="swipe-to-call-thumb" role="button" aria-label="Swipe to Call Restaurant Support" tabindex="0">
                <div class="thumb-glow"></div>
                <i class="fa-solid fa-phone"></i>
              </div>
            </div>
          </div>

          <div class="tracker-contact-note">
            <i class="fa-solid fa-heart"></i> Hope you loved your meal! Call us directly if you need any assistance with your order.
          </div>
        `;
        initSwipeToCall(contactCardEl.querySelector('.swipe-to-call-track'));
      } else if (order.status === 'undelivered') {
        // Undelivered: Delivery attempt failed, parcel at kitchen
        contactCardEl.innerHTML = `
          <div class="tracker-contact-header">
            <div class="tracker-contact-entity">
              <div class="tracker-contact-avatar" style="background:#FFFBEB; border-color:#FDE68A; color:#D97706;">
                <i class="fa-solid fa-box-open"></i>
              </div>
              <div class="tracker-contact-details">
                <h4>Parcel Returned to Kitchen</h4>
                <p><i class="fa-solid fa-store"></i> Counter Pickup / Re-dispatch Available</p>
              </div>
            </div>
            <span class="tracker-contact-badge" style="background:#FFFBEB; color:#D97706; border-color:#FDE68A;">
              Returned
            </span>
          </div>

          <div class="swipe-to-call-container">
            <div class="swipe-to-call-track kitchen" id="swipe-track-undelivered" data-phone="${dialerRestPhone}" data-label="Kitchen Support" data-swipe-text="Slide to Call Helpline">
              <div class="swipe-to-call-fill"></div>
              <div class="swipe-to-call-text">
                <span class="swipe-text-shimmer">Slide to Call Helpline</span>
                <span class="swipe-chevrons">
                  <i class="fa-solid fa-chevron-right"></i>
                  <i class="fa-solid fa-chevron-right"></i>
                  <i class="fa-solid fa-chevron-right"></i>
                </span>
              </div>
              <div class="swipe-to-call-thumb" role="button" aria-label="Slide to Call Helpline" tabindex="0">
                <div class="thumb-glow"></div>
                <i class="fa-solid fa-phone"></i>
              </div>
            </div>
          </div>

          <div class="tracker-contact-note">
            <i class="fa-solid fa-triangle-exclamation"></i> Our delivery partner waited at your doorstep for 7 minutes with no response. Please slide to call our kitchen counter to arrange immediate re-dispatch or pickup.
          </div>
        `;
        initSwipeToCall(contactCardEl.querySelector('.swipe-to-call-track'));
      } else {
        // Before dispatch (All 3 pre-dispatch steps: Accepted, Preparing, Ready to Dispatch): Restaurant Helpline Calling Card
        let statusBadgeLabel = '👨‍🍳 Accepted';
        let statusBadgeClass = 'accepted';

        if (order.status === 'pending_payment') {
          statusBadgeLabel = '⏳ Pending Payment';
          statusBadgeClass = 'pending-payment';
        } else if (order.status === 'cooking') {
          statusBadgeLabel = '🔥 Preparing';
          statusBadgeClass = 'cooking';
        } else if (order.status === 'ready_for_pickup') {
          statusBadgeLabel = '📦 Ready to Dispatch';
          statusBadgeClass = 'ready';
        }

        contactCardEl.innerHTML = `
          <div class="tracker-contact-header">
            <div class="tracker-contact-entity">
              <div class="tracker-contact-avatar kitchen">
                <i class="fa-solid fa-utensils"></i>
              </div>
              <div class="tracker-contact-details">
                <h4>Savera Paradise Support</h4>
                <p><i class="fa-solid fa-phone"></i> ${escapeHtml(restaurantPhone)} • Restaurant Helpline</p>
              </div>
            </div>
            <span class="tracker-contact-badge ${statusBadgeClass}">
              ${statusBadgeLabel}
            </span>
          </div>

          <div class="swipe-to-call-container">
            <div class="swipe-to-call-track kitchen" id="swipe-track-kitchen" data-phone="${dialerRestPhone}" data-label="Restaurant Support" data-swipe-text="Swipe to Call">
              <div class="swipe-to-call-fill"></div>
              <div class="swipe-to-call-text">
                <span class="swipe-text-shimmer">Swipe to Call</span>
                <span class="swipe-chevrons">
                  <i class="fa-solid fa-chevron-right"></i>
                  <i class="fa-solid fa-chevron-right"></i>
                  <i class="fa-solid fa-chevron-right"></i>
                </span>
              </div>
              <div class="swipe-to-call-thumb" role="button" aria-label="Swipe to Call" tabindex="0">
                <div class="thumb-glow"></div>
                <i class="fa-solid fa-phone"></i>
              </div>
            </div>
          </div>
        `;
        initSwipeToCall(contactCardEl.querySelector('.swipe-to-call-track'));
      }
    }

    // Update 5-step Timeline (Pending -> Accepted -> Cooking -> Dispatched -> Delivered)
    const STATUS_TO_STEP_INDEX = {
      'pending_payment': -3,
      'pending': 0,
      'accepted': 0,
      'cooking': 1,
      'ready_for_pickup': 2,
      'on_the_way': 3,
      'delivered': 4,
      'undelivered': -2,
      'cancelled': -1
    };
    const stepIndex = STATUS_TO_STEP_INDEX[order.status] !== undefined
      ? STATUS_TO_STEP_INDEX[order.status]
      : (typeof order.stepIndex === 'number' ? order.stepIndex : 0);
    const stepElements = [
      document.getElementById('track-step-0'),
      document.getElementById('track-step-1'),
      document.getElementById('track-step-2'),
      document.getElementById('track-step-3'),
      document.getElementById('track-step-4')
    ];

    const isCancelled = order.status === 'cancelled';
    const isUndelivered = order.status === 'undelivered';
    const isFailedOrCancelled = isCancelled || isUndelivered;
    const trackerTimelineEl = document.getElementById('order-tracker-timeline');
    if (trackerTimelineEl) {
      if (isFailedOrCancelled) {
        trackerTimelineEl.style.opacity = '0.35';
        trackerTimelineEl.style.filter = 'grayscale(1)';
      } else {
        trackerTimelineEl.style.opacity = '1';
        trackerTimelineEl.style.filter = 'none';
      }
    }

    // Update live status text badge above the timeline
    const STATUS_BADGE_MESSAGES = {
      0: 'Order Accepted & Sent to Kitchen',
      1: 'Chefs are Cooking Your Order Fresh',
      2: 'Food Packed & Ready to Dispatch',
      3: 'Rider Out for Delivery to Your Door',
      4: 'Order Successfully Delivered!'
    };
    const liveBadgeTextEl = document.getElementById('live-status-badge-text');
    if (liveBadgeTextEl) {
      if (isCancelled) {
        const refundState = getOrderRefundState(order);
        if (refundState.isRefunded) {
          liveBadgeTextEl.textContent = 'Order Cancelled • Refund Completed';
        } else if (refundState.isInitiated) {
          liveBadgeTextEl.textContent = 'Order Cancelled • Refund Initiated (Within 1 Hour)';
        } else {
          liveBadgeTextEl.textContent = 'Order Cancelled';
        }
      } else if (isUndelivered) {
        liveBadgeTextEl.textContent = 'Delivery Attempt Failed — Returned to Kitchen';
      } else if (isPendingPayment) {
        liveBadgeTextEl.textContent = 'Awaiting Online Payment Confirmation';
        for (let idx = 0; idx <= 4; idx++) {
          const stEl = document.getElementById(`track-step-${idx}`);
          if (stEl) stEl.classList.remove('active', 'current', 'completed', 'cancelled-step');
        }
        const waveFillEl = document.getElementById('tracker-wave-fill');
        if (waveFillEl) waveFillEl.style.strokeDashoffset = '100';
      } else if (goingToStore) {
        liveBadgeTextEl.textContent = 'Rider Going to Restaurant to Pick Up Parcel';
      } else {
        liveBadgeTextEl.textContent = STATUS_BADGE_MESSAGES[stepIndex] || 'Order in Progress';
      }
    }

    // Animate the connecting progress wave fill & fallback bar
    const waveFillEl = document.getElementById('tracker-wave-fill');
    const totalIntervals = stepElements.length - 1; // 4 segments (0%, 25%, 50%, 75%, 100%)
    const progressPercent = (!isFailedOrCancelled && stepIndex >= 0)
      ? Math.min(100, (stepIndex / totalIntervals) * 100)
      : 0;

    if (waveFillEl) {
      waveFillEl.style.strokeDashoffset = `${100 - progressPercent}`;
    }

    const progressFillEl = document.getElementById('tracker-progress-fill');
    if (progressFillEl) {
      progressFillEl.style.width = `${progressPercent}%`;
    }

    const DEFAULT_STEP_ICONS = ['✓', '🔥', '📦', '🛵', '🎉'];
    stepElements.forEach((el, idx) => {
      if (!el) return;
      el.classList.remove('active', 'current');
      const circle = el.querySelector('.track-circle');
      if (circle) {
        // Retain and preserve each step emoji permanently across all order stages (never wipe on dispatch)
        circle.textContent = DEFAULT_STEP_ICONS[idx] || circle.textContent;
      }
      if (!isFailedOrCancelled) {
        if (idx < stepIndex) {
          el.classList.add('active');
        } else if (idx === stepIndex) {
          el.classList.add('active', 'current');
        }
      }
    });

    // Customer Cancel Order button in live tracking modal
    // Strict Requirement: Customer can cancel when order is in 'pending' or 'accepted' status (not once cooking begins)
    const btnCustomerCancelOrder = document.getElementById('btn-customer-cancel-order');
    if (btnCustomerCancelOrder) {
      const elapsedMs = Date.now() - Number(order.createdAt || 0);
      const withinTwoMins = elapsedMs >= 0 && elapsedMs <= 2 * 60 * 1000;
      if ((order.status === 'accepted' || order.status === 'pending') && withinTwoMins) {
        btnCustomerCancelOrder.style.display = 'inline-flex';
        btnCustomerCancelOrder.onclick = () => {
          handleCustomerCancelOrder(order.id);
        };
        const remainingMs = Math.max(0, 120000 - elapsedMs);
        if (remainingMs > 0) {
          setTimeout(() => {
            if (activeOrderId === order.id && btnCustomerCancelOrder) {
              btnCustomerCancelOrder.style.display = 'none';
            }
          }, remainingMs);
        }
      } else {
        btnCustomerCancelOrder.style.display = 'none';
      }
    }

    // Synchronize live preparation background video with current order status
    syncTrackerVideoBackground(order, goingToStore);

    // Live interactive map for accepted/going-to-store & dispatched orders
    if (order.status === 'on_the_way' || goingToStore) {
      initTrackerLiveMap(order);
    } else {
      destroyTrackerLiveMap();
    }
  }

  async function handleCustomerCancelOrder(orderId) {
    if (!orderId) return;
    const order = dataService.getOrderById(orderId);
    if (!order) return;

    const elapsedMs = Date.now() - Number(order.createdAt || 0);
    if (elapsedMs > 2 * 60 * 1000) {
      showToast('⏱️ The 2-minute cancellation window has expired. Please call the kitchen for changes.', 'warning');
      renderOrderTracker(order.id);
      return;
    }

    // Strict Rule: Customers can ONLY cancel an order while it is in "pending" or "accepted" status
    if (order.status !== 'accepted' && order.status !== 'pending') {
      if (order.status === 'cooking' || order.status === 'ready_for_pickup') {
        showToast('🍳 Food Preparation Alert: Chefs have already started cooking your order fresh! Orders in preparation cannot be cancelled online. Please slide-to-call the kitchen below.', 'warning');
      } else if (order.status === 'on_the_way') {
        showToast('🛵 Out for Delivery: Your order is already dispatched and on the way, so it cannot be cancelled.', 'warning');
      } else if (order.status === 'delivered') {
        showToast('This order has already been delivered.', 'info');
      } else if (order.status === 'cancelled') {
        showToast('This order is already cancelled.', 'info');
      } else {
        showToast('Order cancellation is only allowed while the order is in "Accepted" status.', 'warning');
      }
      return;
    }

    const confirmCancel = window.confirm(`Are you sure you want to cancel Order ${order.id}?\n\nNote: Cancellation is only available while in "Accepted" status before kitchen preparation begins.`);
    if (!confirmCancel) return;

    // Provide visual loading indicator and disable cancellation button during gateway request
    const btnCancel = document.getElementById('btn-customer-cancel-order') ||
                      document.querySelector(`[data-cancel-id="${order.id}"]`);
    let originalBtnHtml = '';
    if (btnCancel) {
      originalBtnHtml = btnCancel.innerHTML;
      btnCancel.disabled = true;
      btnCancel.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Cancelling...';
    }

    try {
      const res = await dataService.cancelCustomerOrder(order.id, 'Cancelled by customer');
      if (res && res.success) {
        markCustomerAlerted(order.id, 'cancelled');
        if (res.confirmed) {
          showToast(`❌ Order ${order.id} has been cancelled.`, 'info');
        } else if (res.pendingOffline) {
          showToast(`📡 Network offline. Order ${order.id} cancellation is queued and will sync once connected.`, 'warning');
        }
        renderOrderTracker(order.id);
        renderMyOrdersList();
        renderCartOrderLimitUI();
    updateLiveOrderTrackPulse();
      } else {
        if (res?.error === 'cooking_started' || (res?.message && res.message.toLowerCase().includes('cooking'))) {
          showToast('🍳 Food Preparation Alert: Chefs have already started cooking your order fresh! Orders in preparation cannot be cancelled online.', 'warning');
        } else if (res?.error === 'cancellation_window_expired') {
          showToast('⏱️ The 2-minute cancellation window has expired. Please call the kitchen for changes.', 'warning');
        } else if (res?.error === 'invalid_token') {
          showToast('Authentication error: Unable to verify order cancellation token.', 'error');
        } else {
          showToast(res?.message || res?.error || 'Failed to cancel order. Please contact support.', 'error');
        }
        renderOrderTracker(order.id);
        renderMyOrdersList();
      }
    } catch (err) {
      showToast('An unexpected error occurred while cancelling order.', 'error');
      renderOrderTracker(order.id);
      renderMyOrdersList();
    } finally {
      if (btnCancel) {
        btnCancel.disabled = false;
        btnCancel.innerHTML = originalBtnHtml || 'Cancel Order';
      }
    }
  }

  function getOrCreateTrackerLoadingState() {
    let loadingEl = document.getElementById('tracker-loading-state');
    if (!loadingEl) {
      const scrollBody = document.getElementById('order-modal-scroll-body');
      const emptyStateEl = document.getElementById('tracker-empty-state');
      if (scrollBody) {
        loadingEl = document.createElement('div');
        loadingEl.id = 'tracker-loading-state';
        loadingEl.className = 'tracker-empty-state';
        loadingEl.style.display = 'none';
        loadingEl.innerHTML = `
          <div class="tracker-empty-icon"><i class="fa-solid fa-spinner fa-spin"></i></div>
          <h3 class="modal-title">Loading your live order...</h3>
          <p class="modal-sub">Syncing latest kitchen &amp; delivery updates.</p>
        `;
        scrollBody.insertBefore(loadingEl, emptyStateEl || scrollBody.firstChild);
      }
    }
    return loadingEl;
  }

  function openOrderModal(orderIdToOpen, isNewCheckout = false, skipPushStep = false, options = {}) {
    if (cornerPageView && cornerPageView.classList.contains('open')) {
      closeCornerPageInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('corner-page');
      }
    }
    if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
      closeCornersModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('corners-modal');
      }
    }
    const myOrdersEl = document.getElementById('modal-my-orders-backdrop');
    if (myOrdersEl && myOrdersEl.classList.contains('open')) {
      closeMyOrdersModalInternal();
      // Keep my-orders-modal in stack so back returns to order history
    }
    if (authModalBackdrop && authModalBackdrop.classList.contains('open')) {
      closeAuthModalInternal();
      // Keep auth-modal in stack so back returns to profile
    }
    orders = dataService.getOrders();
    const userPhone = getCurrentUserPhone();
    const userEmail = currentUser?.email || '';
    const activeOrders = dataService.getCustomerActiveOrders(currentUser?.id, userEmail, userPhone);
    updateLiveOrderTrackPulse();

    const trackerEmptyState = document.getElementById('tracker-empty-state');
    const trackerActiveContent = document.getElementById('tracker-active-content');
    const trackerLoadingState = getOrCreateTrackerLoadingState();
    const isSyncPending = Boolean(options?.isLoading || isTrackingDeepLinkSyncing);

    const allUserOrders = dataService.getCustomerOrders(currentUser?.id, userEmail, userPhone);
    const cleanOpenId = orderIdToOpen ? String(orderIdToOpen).trim().replace(/^#/, '') : '';
    let targetOrder = null;
    if (cleanOpenId) {
      targetOrder =
        allUserOrders.find(o => o && String(o.id || '').replace(/^#/, '') === cleanOpenId) ||
        orders.find(o => o && !o._staffSynced && String(o.id || '').replace(/^#/, '') === cleanOpenId);
    }
    if (!targetOrder) {
      targetOrder = activeOrders[0] || allUserOrders[0] || null;
    }

    if (
      !isNewCheckout &&
      !isTrackingDeepLinkSyncing &&
      !options?.skipBackgroundSync &&
      typeof dataService.syncCustomerActiveOrders === 'function'
    ) {
      const hasDeviceIds = typeof dataService.getMyOrderIds === 'function' && dataService.getMyOrderIds().length > 0;
      if (currentUser || hasDeviceIds || activeOrders.length > 0 || targetOrder) {
        const initialTargetSig = targetOrder
          ? `${targetOrder.id}:${targetOrder.status}:${targetOrder.riderPickupStage || ''}:${Boolean(targetOrder.riderWaitingAtDoorstep)}:${Boolean(targetOrder.isPaidOnline)}`
          : '';
        dataService.syncCustomerActiveOrders(false).then(() => {
          updateLiveOrderTrackPulse();
          if (orderModalBackdrop && orderModalBackdrop.classList.contains('open') && !isTrackingDeepLinkSyncing) {
            const latestPhone = getCurrentUserPhone();
            const latestEmail = currentUser?.email || '';
            const freshUserOrders = dataService.getCustomerOrders(currentUser?.id, latestEmail, latestPhone);
            const freshActive = dataService.getCustomerActiveOrders(currentUser?.id, latestEmail, latestPhone);
            const freshTarget = cleanOpenId
              ? (freshUserOrders.find(o => o && String(o.id || '').replace(/^#/, '') === cleanOpenId) ||
                 dataService.getOrders().find(o => o && !o._staffSynced && String(o.id || '').replace(/^#/, '') === cleanOpenId))
              : (freshActive[0] || freshUserOrders[0] || null);
            const freshSig = freshTarget
              ? `${freshTarget.id}:${freshTarget.status}:${freshTarget.riderPickupStage || ''}:${Boolean(freshTarget.riderWaitingAtDoorstep)}:${Boolean(freshTarget.isPaidOnline)}`
              : '';
            if (freshSig !== initialTargetSig) {
              openOrderModal(orderIdToOpen, false, true, { isLoading: false, skipBackgroundSync: true });
            }
          }
        }).catch(() => {});
      }
    }

    // If no target order is available locally yet, show loading spinner while deep-link sync runs,
    // or show the empty state once sync finishes with no matching order.
    if (!isNewCheckout && !targetOrder) {
      if (isSyncPending) {
        if (trackerLoadingState) trackerLoadingState.style.display = 'block';
        if (trackerEmptyState) trackerEmptyState.style.display = 'none';
      } else {
        if (trackerLoadingState) trackerLoadingState.style.display = 'none';
        if (trackerEmptyState) trackerEmptyState.style.display = 'block';
      }
      if (trackerActiveContent) trackerActiveContent.style.display = 'none';
      syncTrackerVideoBackground(null);
      orderModalBackdrop.classList.add('open');
      syncPageScrollLock();
      setActiveCapsuleBtn(navBtnTrack);
      if (!skipPushStep) {
        backNav.pushStep('order-modal', () => closeOrderModalInternal(), () => openOrderModal(orderIdToOpen, false));
      }
      return;
    }

    if (trackerLoadingState) trackerLoadingState.style.display = 'none';
    if (trackerEmptyState) trackerEmptyState.style.display = 'none';
    if (trackerActiveContent) trackerActiveContent.style.display = 'block';

    if (targetOrder) {
      renderOrderTracker(targetOrder.id);
    }

    // Live Notification permission prompt in tracker modal
    const notifBanner = document.getElementById('order-notif-optin-banner');
    const iosHelperEl = document.getElementById('order-notif-ios-helper');
    const enableNotifsBtn = document.getElementById('btn-enable-order-notifs');
    if (notifBanner) {
      const hasNotifApi = typeof Notification !== 'undefined';
      const perm = hasNotifApi ? Notification.permission : 'unsupported';
      const showIosHelper = isIphoneSafariNonStandalone();
      if (iosHelperEl) {
        iosHelperEl.style.display = showIosHelper ? 'block' : 'none';
      }
      if (perm === 'default' || (showIosHelper && perm !== 'granted' && perm !== 'denied')) {
        notifBanner.style.display = 'flex';
        if (enableNotifsBtn) {
          enableNotifsBtn.style.display = hasNotifApi ? 'inline-flex' : 'none';
        }
      } else {
        notifBanner.style.display = 'none';
      }
    }

    orderModalBackdrop.classList.add('open');
    syncPageScrollLock();
    setActiveCapsuleBtn(navBtnTrack);
    if (!skipPushStep) {
      backNav.pushStep('order-modal', () => closeOrderModalInternal());
    }

    if (isNewCheckout) {
      triggerSafeConfetti({
        particleCount: 120,
        spread: 90,
        origin: { y: 0.5 },
        colors: ['#FF5A26', '#F59E0B', '#10B981', '#3B82F6']
      });
    }
  }
  window.openOrderModal = openOrderModal;

  function closeOrderModalInternal() {
    pauseTrackerVideo();
    destroyTrackerLiveMap();
    const modalCard = document.querySelector('.order-modal-card');
    if (modalCard) modalCard.classList.remove('is-dispatched');
    orderModalBackdrop.classList.remove('open');
    const isParentModalInStack = backNav && typeof backNav.hasStep === 'function' &&
      (backNav.hasStep('auth-modal') || backNav.hasStep('my-orders-modal'));
    syncPageScrollLock();
    if (!isParentModalInStack) {
      syncCapsuleNavWithScroll();
    }
    updateLiveOrderTrackPulse();
  }

  function closeOrderModal(skipHistoryBack = false) {
    if (skipHistoryBack === true) {
      closeOrderModalInternal();
      backNav.removeStepDirect('order-modal');
      return;
    }
    if (backNav.isTopStep('order-modal')) {
      backNav.stepBack();
    } else {
      closeOrderModalInternal();
      backNav.removeStepDirect('order-modal');
    }
  }

  const btnEnableOrderNotifs = document.getElementById('btn-enable-order-notifs');
  if (btnEnableOrderNotifs) {
    btnEnableOrderNotifs.addEventListener('click', async () => {
      const orderIdText = activeOrderId || document.getElementById('order-id-num')?.textContent || '';
      const customerPhone = resolveCustomerPhoneForOrder(orderIdText);
      const trackingToken = resolveTrackingTokenForOrder(orderIdText);
      const accessToken = await getCustomerAccessTokenSafe();
      const subResult = await subscribeOrderWebPush({
        orderId: orderIdText,
        customerPhone,
        trackingToken,
        accessToken,
        requestPermission: true
      });
      const perm = getSystemNotificationPermission();
      const notifBanner = document.getElementById('order-notif-optin-banner');
      if (perm === 'granted') {
        if (notifBanner) notifBanner.style.display = 'none';
        showToast(
          subResult?.subscribed
            ? '🔔 Live lock-screen order alerts enabled!'
            : '🔔 Live order alerts enabled! You will receive real-time updates.',
          'success'
        );
        sendSystemNotification({
          title: '🍗 Live Alerts Activated!',
          body: 'We will notify you on your lock screen as your food is prepared and delivered!',
          tag: 'notif-optin-success'
        });
      } else if (perm === 'denied') {
        if (notifBanner) notifBanner.style.display = 'none';
        showToast('⚠️ Notifications are blocked in your browser settings.', 'warning');
      }
    });
  }

  // ==========================================
  // MY ORDERS (ORDER HISTORY & RECEIPTS) CONTROLLER
  // ==========================================
  const modalMyOrdersBackdrop = document.getElementById('modal-my-orders-backdrop');
  const modalMyOrdersClose = document.getElementById('modal-my-orders-close');
  const myOrdersList = document.getElementById('my-orders-list');
  const myOrdersEmptyState = document.getElementById('my-orders-empty-state');
  const myOrdersCountAll = document.getElementById('my-orders-count-all');
  const myOrdersCountActive = document.getElementById('my-orders-count-active');
  const myOrdersCountDelivered = document.getElementById('my-orders-count-delivered');
  const myOrdersFilterPills = document.querySelectorAll('.my-orders-filter-pill');
  const btnMyOrdersExplore = document.getElementById('btn-my-orders-explore');

  let activeMyOrdersFilter = 'all'; // 'all' | 'active' | 'delivered'

  function renderMyOrdersList() {
    if (!myOrdersList) return;

    const userPhone = getCurrentUserPhone();
    const userEmail = currentUser?.email || '';
    const allUserOrders = dataService.getCustomerOrders(currentUser?.id, userEmail, userPhone)
      .filter(o => o && o.status !== 'pending_payment');

    const activeList = allUserOrders.filter(o => o.status !== 'delivered' && o.status !== 'cancelled' && o.status !== 'undelivered');
    const deliveredList = allUserOrders.filter(o => o.status === 'delivered' || o.status === 'cancelled' || o.status === 'undelivered');

    if (myOrdersCountAll) myOrdersCountAll.textContent = allUserOrders.length;
    if (myOrdersCountActive) myOrdersCountActive.textContent = activeList.length;
    if (myOrdersCountDelivered) myOrdersCountDelivered.textContent = deliveredList.length;

    let filtered = allUserOrders;
    if (activeMyOrdersFilter === 'active') {
      filtered = activeList;
    } else if (activeMyOrdersFilter === 'delivered') {
      filtered = deliveredList;
    }

    if (filtered.length === 0) {
      myOrdersList.style.display = 'none';
      if (myOrdersEmptyState) myOrdersEmptyState.style.display = 'block';
      return;
    }

    myOrdersList.style.display = 'flex';
    if (myOrdersEmptyState) myOrdersEmptyState.style.display = 'none';

    myOrdersList.innerHTML = filtered.map(order => {
      const isDelivered = order.status === 'delivered';
      const isCancelled = order.status === 'cancelled';
      const isUndelivered = order.status === 'undelivered';
      const isPast = isDelivered || isCancelled || isUndelivered;
      const timeStr = order.createdAt ? new Date(order.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'Recent Order';

      let statusPillClass = `status-${escapeHtml(order.status || 'pending')}`;
      let statusLabel = order.statusLabel || (isCancelled ? 'Cancelled' : (isUndelivered ? 'Undelivered' : (isDelivered ? 'Delivered' : 'In Progress')));

      const safeId = escapeHtml(order.id);
      const safeSummary = escapeHtml(order.itemsSummary || (order.items && order.items.map(i => `${i.quantity}x ${i.name}`).join(', ')) || 'Crispy Chicken Food Package');
      const safeAddress = escapeHtml(order.deliveryAddress || 'Doorstep Delivery');
      const safeTotal = escapeHtml(order.total || '₹0');
      const paidOnline = isOrderPaidOnline(order);
      const paidMidDeliv = isOrderPaidMidDelivery(order);
      const safePayment = paidOnline
        ? (paidMidDeliv ? 'Paid Online Mid-Delivery ✅' : 'Paid Online ✅')
        : escapeHtml(order.paymentMethod || 'Cash on Delivery');
      const safeStatusLabel = escapeHtml(statusLabel);

      let cardCallBtnHtml = '';
      if (!isPast) {
        if (order.status === 'on_the_way' || isOrderRiderGoingToStore(order)) {
          const rider = order.assignedRiderPin ? dataService.getRiderByPin(order.assignedRiderPin) : null;
          const riderPhone = order.assignedRiderPhone || rider?.phone || '+91 98765 43210';
          const cleanPhone = riderPhone.replace(/\D/g, '');
          const dialerPhone = cleanPhone.length === 10 ? `+91${cleanPhone}` : `+${cleanPhone}`;
          cardCallBtnHtml = `
            <a href="tel:${dialerPhone}" class="btn-card-call-contact rider" title="Call Delivery Partner (${escapeHtml(riderPhone)})">
              <i class="fa-solid fa-phone"></i> Call Rider
            </a>
          `;
        } else {
          const settings = dataService.getSettings();
          const restPhone = settings?.restaurantPhone || settings?.helpline || '+91 98450 12345';
          const cleanRest = restPhone.replace(/\D/g, '');
          const dialerRest = cleanRest.length === 10 ? `+91${cleanRest}` : `+${cleanRest}`;
          cardCallBtnHtml = `
            <a href="tel:${dialerRest}" class="btn-card-call-contact kitchen" title="Call Restaurant (${escapeHtml(restPhone)})">
              <i class="fa-solid fa-phone"></i> Call
            </a>
          `;
        }
      }

      // Strict Rule: Customers can ONLY cancel an order when it is in 'pending' or 'accepted' status within 2 minutes
      const elapsedCancelMs = Date.now() - Number(order.createdAt || 0);
      const withinTwoMins = elapsedCancelMs >= 0 && elapsedCancelMs <= 2 * 60 * 1000;
      const canCancel = !isPast && (order.status === 'accepted' || order.status === 'pending') && withinTwoMins;
      const cancelBtnHtml = canCancel ? `
        <button type="button" class="btn-card-cancel-order" data-cancel-id="${safeId}" title="Cancel Order">
          <i class="fa-solid fa-xmark"></i> Cancel
        </button>
      ` : '';

      const canPayNow = !isPast && canPayOrderMidDelivery(order);
      const midPayBtnHtml = canPayNow ? `
        <button type="button" class="btn-card-midpay" data-midpay-id="${safeId}" title="Pay Online Now for hassle-free delivery">
          <i class="fa-solid fa-bolt"></i> Pay Now
        </button>
      ` : '';

      const actionBtnHtml = isPast ? `
        <button type="button" class="btn-card-reorder" data-reorder-id="${safeId}" title="Reorder these dishes">
          <i class="fa-solid fa-arrows-rotate"></i> Reorder Items
        </button>
      ` : `
        ${midPayBtnHtml}
        ${cardCallBtnHtml}
        ${cancelBtnHtml}
        <button type="button" class="btn-card-track" data-track-id="${safeId}" title="Live Track Order">
          <i class="fa-solid fa-motorcycle"></i> Track Live
        </button>
      `;

      const failureReason = order.cancellationReason || order.undeliveredReason;
      const refundState = getOrderRefundState(order);
      let refundPillHtml = '';
      if (isCancelled && refundState.isRefunded) {
        refundPillHtml = `
          <div class="my-orders-refund-pill is-completed" style="display: inline-flex; align-items: center; gap: 6px; font-size: 0.78rem; font-weight: 700; color: #047857; background: #D1FAE5; border: 1px solid #10B981; padding: 3px 8px; border-radius: 6px; margin-top: 4px;">
            <i class="fa-solid fa-check-double"></i> Refund Completed
          </div>
        `;
      } else if (isCancelled && refundState.isInitiated) {
        refundPillHtml = `
          <div class="my-orders-refund-pill" style="display: inline-flex; align-items: center; gap: 6px; font-size: 0.78rem; font-weight: 700; color: #047857; background: #D1FAE5; border: 1px solid #6EE7B7; padding: 3px 8px; border-radius: 6px; margin-top: 4px;">
            <i class="fa-solid fa-rotate-left"></i> Refund Initiated: Within 1 Hour
          </div>
        `;
      }
      const reasonHtml = ((isCancelled || isUndelivered) && failureReason) ? `
        <div class="cancellation-reason-badge">
          <i class="fa-solid fa-circle-exclamation"></i> Reason: ${escapeHtml(failureReason)}
        </div>
      ` : '';

      return `
        <div class="my-orders-card ${isPast ? 'is-delivered-order' : 'is-active-order'}" data-id="${safeId}">
          <div class="my-orders-card-top">
            <div class="my-orders-id-time">
              <span class="my-orders-id">${safeId}</span>
              <span class="my-orders-time"><i class="fa-regular fa-clock"></i> ${timeStr}</span>
            </div>
            <span class="my-orders-status-pill ${statusPillClass}">
              ${safeStatusLabel}
            </span>
          </div>

          <div class="my-orders-items-summary">
            ${safeSummary}
          </div>
          ${reasonHtml}
          ${refundPillHtml}

          <div style="font-size: 0.78rem; color: #6B7280; margin-bottom: 6px;">
            <i class="fa-solid fa-location-dot"></i> ${safeAddress}
          </div>

          <div class="my-orders-card-bottom">
            <div class="my-orders-pricing">
              <span class="my-orders-total">${safeTotal}</span>
              <span class="my-orders-payment-mode">${safePayment}</span>
            </div>
            <div class="my-orders-actions">
              ${actionBtnHtml}
            </div>
          </div>
        </div>
      `;
    }).join('');

    // Attach Track Live actions
    myOrdersList.querySelectorAll('[data-track-id]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-track-id');
        closeMyOrdersModalInternal();
        openOrderModal(id, false);
      });
    });

    // Attach Mid-Delivery Pay Now actions
    myOrdersList.querySelectorAll('[data-midpay-id]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-midpay-id');
        closeMyOrdersModalInternal();
        openOrderModal(id, false);
        startMidDeliveryOnlinePayment(id);
      });
    });

    // Attach Cancel actions
    myOrdersList.querySelectorAll('[data-cancel-id]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-cancel-id');
        handleCustomerCancelOrder(id);
      });
    });

    // Attach Reorder actions
    myOrdersList.querySelectorAll('[data-reorder-id]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-reorder-id');
        const orderToReorder = allUserOrders.find(o => o.id === id);
        if (orderToReorder && orderToReorder.items) {
          const catalogDishes = dataService.getDishes() || [];
          let addedCount = 0;
          const skippedDishes = [];
          orderToReorder.items.forEach(item => {
            const { dish: matchedCatalog, aliasPortion } = findLiveDishAndPortionAlias(item, catalogDishes);
            if (!matchedCatalog) {
              skippedDishes.push(`"${item.name || 'Item'}" (no longer on menu)`);
              return;
            }
            if (matchedCatalog.inStock === false) {
              skippedDishes.push(`"${matchedCatalog.name}" (currently sold out)`);
              return;
            }
            const closedCorner = typeof getDishClosedCornerInfo === 'function' ? getDishClosedCornerInfo(matchedCatalog) : null;
            if (closedCorner) {
              skippedDishes.push(`"${matchedCatalog.name}" (${closedCorner.name || 'corner'} currently closed)`);
              return;
            }
            const sched = getDishScheduleStatus(matchedCatalog, new Date());
            if (!sched.isAvailable) {
              skippedDishes.push(`"${matchedCatalog.name}" (${sched.badgeText || 'outside serving hours'})`);
              return;
            }
            const requestedReorderPortion = item.portion || item.portionKey || aliasPortion || '';
            const reorderPortionSel = resolveDishPortion(matchedCatalog, requestedReorderPortion, item.name || '', { preferInStock: !requestedReorderPortion });
            const activeReorderPortion = reorderPortionSel?.portion || null;
            if (activeReorderPortion && activeReorderPortion.inStock === false) {
              skippedDishes.push(`"${matchedCatalog.name} (${activeReorderPortion.label})" (currently sold out)`);
              return;
            }
            const cleanPrice = activeReorderPortion ? Number(activeReorderPortion.price) : Number(matchedCatalog.price);
            const cleanName = reorderPortionSel?.formattedName || matchedCatalog.name;
            const targetPortionKey = activeReorderPortion ? activeReorderPortion.key : '';
            const existingTotalQty = cart.reduce((sum, c) => sum + (c && c.id === matchedCatalog.id ? (Number(c.quantity) || 0) : 0), 0);
            const remainingCap = Math.max(0, 50 - existingTotalQty);
            const addQty = Math.min(remainingCap, Math.max(1, Math.min(50, Number(item.quantity) || 1)));
            if (addQty <= 0) {
              skippedDishes.push(`"${cleanName}" (50-unit basket limit reached)`);
              return;
            }
            const matchedComboItems = normalizeComboItems(matchedCatalog.comboItems ?? matchedCatalog.combo_items);
            const normReorderOpt = (v) => String(v || '').trim().toLowerCase();
            const hasReorderVariant = Boolean(item.spice || item.sauce || targetPortionKey);
            const foundInCart = hasReorderVariant
              ? cart.find(c =>
                  (c.id === matchedCatalog.id || (c.name && cleanName && c.name.toLowerCase() === cleanName.toLowerCase())) &&
                  normReorderOpt(c.portion) === normReorderOpt(targetPortionKey) &&
                  normReorderOpt(c.spice) === normReorderOpt(item.spice) &&
                  normReorderOpt(c.sauce) === normReorderOpt(item.sauce)
                )
              : cart.find(c => (c.id === matchedCatalog.id || (c.name && cleanName && c.name.toLowerCase() === cleanName.toLowerCase())) && normReorderOpt(c.portion) === '');
            if (foundInCart) {
              foundInCart.price = cleanPrice;
              foundInCart.name = cleanName;
              if (activeReorderPortion) {
                foundInCart.portion = activeReorderPortion.key;
                foundInCart.portionLabel = activeReorderPortion.label;
                foundInCart.baseName = matchedCatalog.name;
              }
              foundInCart.quantity = Math.min(50, foundInCart.quantity + addQty);
              if (matchedCatalog.cornerId) foundInCart.cornerId = matchedCatalog.cornerId;
              if (item.spice) foundInCart.spice = item.spice;
              if (item.sauce) foundInCart.sauce = item.sauce;
              if (matchedComboItems.length > 0) foundInCart.comboItems = matchedComboItems;
            } else {
              cart.push({
                id: matchedCatalog.id,
                name: cleanName,
                ...(activeReorderPortion ? { portion: activeReorderPortion.key, portionLabel: activeReorderPortion.label, baseName: matchedCatalog.name } : {}),
                price: cleanPrice,
                image: matchedCatalog.image || item.image || '/images/crispy-chicken.jpg',
                quantity: addQty,
                ...(matchedCatalog.cornerId ? { cornerId: matchedCatalog.cornerId } : {}),
                ...(item.spice ? { spice: item.spice } : {}),
                ...(item.sauce ? { sauce: item.sauce } : {}),
                ...(matchedComboItems.length > 0 ? { comboItems: matchedComboItems } : {})
              });
            }
            addedCount += addQty;
          });

          if (addedCount === 0) {
            if (skippedDishes.length > 0) {
              showToast(`⚠️ Unavailable right now: ${skippedDishes.join(', ')}`, 'info', 5000);
            } else {
              showToast('⚠️ Could not reorder items from this order.', 'info');
            }
            return;
          }

          saveCart();
          renderCart();
          closeMyOrdersModalInternal();
          backNav.removeStepDirect('my-orders-modal');
          openCartDrawer();
          if (skippedDishes.length > 0) {
            showToast(`⚠️ Added available items. Skipped: ${skippedDishes.join(', ')}`, 'info', 5000);
          } else {
            showToast(`🛍️ Added items from ${orderToReorder.id} to your basket!`, 'success');
          }
        }
      });
    });
  }

  function openMyOrdersModal(filter = 'all', skipPushStep = false) {
    // If order tracker modal is open, close it cleanly first to prevent overlay overlap and popstate collision
    if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) {
      closeOrderModalInternal();
      backNav.removeStepDirect('order-modal');
    }
    // Visually hide auth modal if open, but preserve 'auth-modal' in backNav stack
    // so pressing back returns directly to Profile!
    if (authModalBackdrop && authModalBackdrop.classList.contains('open')) {
      closeAuthModalInternal();
    }
    if (mobileNavDrawer && mobileNavDrawer.classList.contains('open')) {
      closeMobileMenuInternal();
      backNav.removeStepDirect('mobile-nav');
    }
    if (userDropdownCard) {
      userDropdownCard.classList.remove('show');
    }

    activeMyOrdersFilter = filter;
    myOrdersFilterPills.forEach(pill => {
      if (pill.getAttribute('data-filter') === activeMyOrdersFilter) {
        pill.classList.add('active');
      } else {
        pill.classList.remove('active');
      }
    });

    renderMyOrdersList();

    const isFromProfile = backNav && typeof backNav.hasStep === 'function' && backNav.hasStep('auth-modal');
    const btnOrdersBackProfile = document.getElementById('btn-orders-back-profile');
    if (btnOrdersBackProfile) {
      btnOrdersBackProfile.style.display = isFromProfile ? 'inline-flex' : 'none';
    }

    if (modalMyOrdersBackdrop) {
      modalMyOrdersBackdrop.classList.add('open');
      syncPageScrollLock();
      setActiveCapsuleBtn(navBtnTrack);
      if (!skipPushStep) {
        backNav.pushStep(
          'my-orders-modal',
          () => closeMyOrdersModalInternal(),
          () => openMyOrdersModal('all', true)
        );
      }
    }
  }

  function closeMyOrdersModalInternal() {
    if (modalMyOrdersBackdrop) {
      modalMyOrdersBackdrop.classList.remove('open');
      syncPageScrollLock();
      const isAuthStillOpen = (authModalBackdrop && authModalBackdrop.classList.contains('open')) ||
                              (backNav && typeof backNav.hasStep === 'function' && backNav.hasStep('auth-modal'));
      const isCornerOpen = (cornerPageView && cornerPageView.classList.contains('open')) ||
                           (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open'));
      if (!isAuthStillOpen && !isCornerOpen) {
        syncCapsuleNavWithScroll();
      }
    }
  }

  function closeMyOrdersModal() {
    if (backNav.isTopStep('my-orders-modal')) {
      backNav.stepBack();
    } else {
      closeMyOrdersModalInternal();
      backNav.removeStepDirect('my-orders-modal');
    }
  }

  const btnOrdersBackProfile = document.getElementById('btn-orders-back-profile');
  if (btnOrdersBackProfile) {
    btnOrdersBackProfile.addEventListener('click', (e) => {
      e.preventDefault();
      closeMyOrdersModal();
    });
  }

  if (modalMyOrdersClose) modalMyOrdersClose.addEventListener('click', closeMyOrdersModal);
  if (modalMyOrdersBackdrop) {
    modalMyOrdersBackdrop.addEventListener('click', (e) => {
      if (e.target === modalMyOrdersBackdrop) closeMyOrdersModal();
    });
  }

  myOrdersFilterPills.forEach(pill => {
    pill.addEventListener('click', () => {
      myOrdersFilterPills.forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      activeMyOrdersFilter = pill.getAttribute('data-filter') || 'all';
      renderMyOrdersList();
    });
  });

  // Wiring My Orders links:
  const dropLinkTrack = document.getElementById('drop-link-track');
  if (dropLinkTrack) {
    dropLinkTrack.addEventListener('click', (e) => {
      e.preventDefault();
      if (userDropdownCard) userDropdownCard.classList.remove('show');
      openMyOrdersModal('all');
    });
  }

  const btnTrackerOpenMyOrders = document.getElementById('btn-tracker-open-my-orders');
  if (btnTrackerOpenMyOrders) {
    btnTrackerOpenMyOrders.addEventListener('click', () => {
      closeOrderModalInternal();
      if (backNav.isTopStep('order-modal')) {
        backNav.replaceTopStep('my-orders-modal', () => closeMyOrdersModalInternal());
        openMyOrdersModal('all', true);
      } else {
        backNav.removeStepDirect('order-modal');
        openMyOrdersModal('all');
      }
    });
  }

  const btnEmptyViewHistory = document.getElementById('btn-empty-view-history');
  if (btnEmptyViewHistory) {
    btnEmptyViewHistory.addEventListener('click', () => {
      closeOrderModalInternal();
      if (backNav.isTopStep('order-modal')) {
        backNav.replaceTopStep('my-orders-modal', () => closeMyOrdersModalInternal());
        openMyOrdersModal('all', true);
      } else {
        backNav.removeStepDirect('order-modal');
        openMyOrdersModal('all');
      }
    });
  }

  const btnEmptyOrderNow = document.getElementById('btn-empty-order-now');
  if (btnEmptyOrderNow) {
    btnEmptyOrderNow.addEventListener('click', () => {
      closeOrderModal();
      const menuSec = document.getElementById('menu-section');
      if (menuSec) menuSec.scrollIntoView({ behavior: 'smooth' });
    });
  }

  if (btnMyOrdersExplore) {
    btnMyOrdersExplore.addEventListener('click', () => {
      closeMyOrdersModal();
      const menuSec = document.getElementById('menu-section');
      if (menuSec) menuSec.scrollIntoView({ behavior: 'smooth' });
    });
  }

  // ==========================================
  // CHECKOUT MODAL & PAYMENT METHOD CONTROLLER
  // ==========================================
  const modalCheckoutBackdrop = document.getElementById('modal-checkout-backdrop');
  const modalCheckoutCard = document.getElementById('modal-checkout-card');
  const modalCheckoutClose = document.getElementById('modal-checkout-close');
  const btnCheckoutAddAddr = document.getElementById('btn-checkout-add-addr');
  const btnCheckoutAddFirstAddr = document.getElementById('btn-checkout-add-first-addr');
  const checkoutAddrEmptyPrompt = document.getElementById('checkout-addr-empty-prompt');
  const checkoutAddressesList = document.getElementById('checkout-addresses-list');
  const checkoutAddressDistancePill = document.getElementById('checkout-address-distance-pill');
  const checkoutDistDot = document.getElementById('checkout-dist-dot');
  const checkoutDistText = document.getElementById('checkout-dist-text');
  const paymentCardCod = document.getElementById('payment-card-cod');
  const radioPaymentCod = document.getElementById('radio-payment-cod');
  const paymentBadgeCod = document.getElementById('payment-badge-cod');
  const codBlockedNotice = document.getElementById('cod-blocked-notice');
  const codBlockedNoticeText = document.getElementById('cod-blocked-notice-text');
  const paymentCardOnline = document.getElementById('payment-card-online');
  const radioPaymentOnline = document.getElementById('radio-payment-online');
  const checkoutBillAddress = document.getElementById('checkout-bill-address');
  const checkoutBillPayment = document.getElementById('checkout-bill-payment');
  const checkoutBillTotal = document.getElementById('checkout-bill-total');
  const btnPlaceOrderFinal = document.getElementById('btn-place-order-final');
  const btnPlaceOrderLabel = document.getElementById('btn-place-order-label');

  let selectedCheckoutPayment = 'cod'; // Cash on Delivery default
  let isCodBlockedForCheckout = false;
  let isCodBlockedForCustomer = false;
  let isCodDisabledGlobally = false;
  let isCodDisabledByDistance = false;
  let codBlockedCheckoutReason = '';
  let codDistanceCheckoutReason = '';
  let codDistanceLimitKm = null;
  let codEligibilityRequestSeq = 0;

  function applyCheckoutCodRestriction(blocked, reason = '', options = {}) {
    const hasGlobalOpt = Boolean(options && Object.prototype.hasOwnProperty.call(options, 'globalOff'));
    const hasCustomerOpt = Boolean(options && Object.prototype.hasOwnProperty.call(options, 'customerBlocked'));
    const hasDistanceOpt = Boolean(options && Object.prototype.hasOwnProperty.call(options, 'distanceBlocked'));
    if (hasGlobalOpt) {
      isCodDisabledGlobally = Boolean(options.globalOff);
    }
    if (hasCustomerOpt) {
      isCodBlockedForCustomer = Boolean(options.customerBlocked);
    } else if (!hasGlobalOpt && !hasDistanceOpt) {
      isCodBlockedForCustomer = Boolean(blocked);
    }
    if (hasDistanceOpt) {
      isCodDisabledByDistance = Boolean(options.distanceBlocked);
      codDistanceLimitKm = options.codMaxDistanceKm ?? codDistanceLimitKm;
      codDistanceCheckoutReason = String(options.distanceReason || '').trim();
    }
    const localGlobalOff = typeof dataService?.isCodEnabled === 'function'
      ? !dataService.isCodEnabled()
      : (dataService?.getSettings?.()?.codEnabled === false);
    if (!hasGlobalOpt && localGlobalOff) {
      isCodDisabledGlobally = true;
    }

    isCodBlockedForCheckout = Boolean(blocked || isCodDisabledGlobally || isCodBlockedForCustomer || isCodDisabledByDistance);
    codBlockedCheckoutReason = String(reason || '').trim();
    if (paymentCardCod) {
      paymentCardCod.classList.toggle('disabled', isCodBlockedForCheckout);
      paymentCardCod.setAttribute('aria-disabled', String(isCodBlockedForCheckout));
    }
    if (radioPaymentCod) {
      radioPaymentCod.disabled = isCodBlockedForCheckout;
    }
    if (paymentBadgeCod) {
      paymentBadgeCod.textContent = isCodDisabledGlobally
        ? 'Turned Off'
        : (isCodBlockedForCustomer
            ? 'Disabled'
            : (isCodDisabledByDistance
                ? (codDistanceLimitKm ? `Online Only (>${codDistanceLimitKm} km)` : 'Online Only')
                : (isCodBlockedForCheckout ? 'Disabled' : 'Pay at Doorstep')));
      paymentBadgeCod.style.background = isCodBlockedForCheckout ? '#FEE2E2' : '';
      paymentBadgeCod.style.color = isCodBlockedForCheckout ? '#DC2626' : '';
    }
    if (codBlockedNotice) {
      codBlockedNotice.style.display = isCodBlockedForCheckout ? 'block' : 'none';
    }
    if (codBlockedNoticeText && isCodBlockedForCheckout) {
      if (isCodDisabledGlobally) {
        codBlockedNoticeText.textContent = 'Cash on Delivery is currently turned off by the kitchen. Please pay online via UPI or Cards to place your order.';
      } else if (isCodBlockedForCustomer) {
        const reasonSuffix = codBlockedCheckoutReason ? ` (${codBlockedCheckoutReason})` : '';
        codBlockedNoticeText.textContent = `Cash on Delivery is disabled for your number${reasonSuffix}. Please pay online via UPI or Cards to place your order.`;
      } else if (isCodDisabledByDistance) {
        codBlockedNoticeText.textContent = codDistanceCheckoutReason || `Cash on Delivery is unavailable beyond ${codDistanceLimitKm || 3} km. Please pay online via UPI or Cards to place your order.`;
      } else {
        const reasonSuffix = codBlockedCheckoutReason ? ` (${codBlockedCheckoutReason})` : '';
        codBlockedNoticeText.textContent = `Cash on Delivery is disabled${reasonSuffix}. Please pay online via UPI or Cards to place your order.`;
      }
    }
    if (isCodBlockedForCheckout) {
      selectCheckoutPaymentMode('online');
    }
  }

  function getCheckoutDistanceCodCheck(addressOverride = null) {
    const addresses = getCurrentAddresses();
    const selAddr = addressOverride || addresses.find(a => a.id === selectedAddressId) || addresses[0] || null;
    if (!selAddr || typeof dataService?.checkDeliveryAvailability !== 'function') {
      return { distanceBlocked: false, codMaxDistanceKm: null, distanceReason: '', selAddr };
    }
    const check = dataService.checkDeliveryAvailability(selAddr.lat, selAddr.lng, cart);
    const distanceBlocked = Boolean(check?.codDisabledByDistance);
    const originText = check?.distanceOriginType === 'corner' && check?.distanceOriginName
      ? ` of ${check.distanceOriginName}`
      : '';
    const distanceReason = distanceBlocked
      ? `Cash on Delivery is available only within ${check.codMaxDistanceKm} km${originText}. Your address is ${check.distanceKm} km away — please pay online via UPI or Cards.`
      : '';
    return {
      distanceBlocked,
      codMaxDistanceKm: check?.codMaxDistanceKm ?? null,
      distanceReason,
      selAddr
    };
  }

  function syncCheckoutCodGlobalState() {
    const wasGlobalOff = isCodDisabledGlobally;
    const globalOff = typeof dataService?.isCodEnabled === 'function'
      ? !dataService.isCodEnabled()
      : (dataService?.getSettings?.()?.codEnabled === false);
    const distInfo = getCheckoutDistanceCodCheck();
    applyCheckoutCodRestriction(globalOff || isCodBlockedForCustomer || distInfo.distanceBlocked, codBlockedCheckoutReason, {
      globalOff,
      customerBlocked: isCodBlockedForCustomer,
      distanceBlocked: distInfo.distanceBlocked,
      codMaxDistanceKm: distInfo.codMaxDistanceKm,
      distanceReason: distInfo.distanceReason
    });
    if (!wasGlobalOff && globalOff && modalCheckoutBackdrop && modalCheckoutBackdrop.classList.contains('open')) {
      showToast('🚫 Cash on Delivery was turned off by the kitchen. Switched to Online Payment.', 'warning');
    }
  }

  async function refreshCheckoutCodEligibility(addressOverride = null) {
    const distInfo = getCheckoutDistanceCodCheck(addressOverride);
    const localGlobalOff = typeof dataService?.isCodEnabled === 'function'
      ? !dataService.isCodEnabled()
      : (dataService?.getSettings?.()?.codEnabled === false);
    applyCheckoutCodRestriction(localGlobalOff || isCodBlockedForCustomer || distInfo.distanceBlocked, codBlockedCheckoutReason, {
      globalOff: localGlobalOff,
      customerBlocked: isCodBlockedForCustomer,
      distanceBlocked: distInfo.distanceBlocked,
      codMaxDistanceKm: distInfo.codMaxDistanceKm,
      distanceReason: distInfo.distanceReason
    });

    if (typeof dataService?.checkCustomerCodEligibility !== 'function') {
      return;
    }
    const reqId = ++codEligibilityRequestSeq;
    const selAddr = distInfo.selAddr;
    const phone = selAddr?.phone || getCurrentUserPhone() || '';
    const userId = currentUser?.id || '';
    const [result] = await Promise.all([
      dataService.checkCustomerCodEligibility({
        phone,
        userId,
        lat: selAddr?.lat ?? null,
        lng: selAddr?.lng ?? null,
        items: cart
      }),
      (selAddr?.lat && selAddr?.lng && typeof dataService.resolveDeliveryAvailabilityAsync === 'function')
        ? dataService.resolveDeliveryAvailabilityAsync(selAddr.lat, selAddr.lng, cart).catch(() => null)
        : Promise.resolve(null)
    ]);
    if (reqId !== codEligibilityRequestSeq) return;
    const freshDistInfo = getCheckoutDistanceCodCheck(addressOverride);
    const freshLocalGlobalOff = typeof dataService?.isCodEnabled === 'function'
      ? !dataService.isCodEnabled()
      : (dataService?.getSettings?.()?.codEnabled === false);
    const globalOff = result?.success
      ? Boolean(result?.codDisabledGlobal || result?.codEnabled === false)
      : freshLocalGlobalOff;
    if (result?.success && globalOff !== freshLocalGlobalOff && typeof dataService?.syncSettingsFromSupabase === 'function') {
      dataService.syncSettingsFromSupabase('fresh').catch(() => {});
    }
    const customerBlocked = Boolean(result?.codBlocked);
    const serverDistanceBlocked = result?.codDisabledByDistance !== undefined
      ? Boolean(result.codDisabledByDistance)
      : freshDistInfo.distanceBlocked;
    const serverMaxKm = result?.codMaxDistanceKm ?? freshDistInfo.codMaxDistanceKm;
    const serverDistanceReason = result?.codDistanceReason || freshDistInfo.distanceReason;
    applyCheckoutCodRestriction(globalOff || customerBlocked || serverDistanceBlocked, result?.reason || '', {
      globalOff,
      customerBlocked,
      distanceBlocked: serverDistanceBlocked,
      codMaxDistanceKm: serverMaxKm,
      distanceReason: serverDistanceReason
    });
  }

  function renderCheckoutAddresses() {
    updateHeroDeliveryDistanceBadge();
    if (!checkoutAddressesList) return;

    const addresses = getCurrentAddresses();
    if (addresses.length === 0) {
      if (checkoutAddrEmptyPrompt) checkoutAddrEmptyPrompt.style.display = 'block';
      checkoutAddressesList.innerHTML = '';
      if (checkoutAddressDistancePill) checkoutAddressDistancePill.style.display = 'none';
      if (checkoutBillAddress) checkoutBillAddress.textContent = 'No Address Saved';
      if (btnPlaceOrderFinal) btnPlaceOrderFinal.disabled = true;
      return;
    }

    if (checkoutAddrEmptyPrompt) checkoutAddrEmptyPrompt.style.display = 'none';

    // Ensure valid selectedAddressId
    if (!selectedAddressId || !addresses.some(a => a.id === selectedAddressId)) {
      const def = addresses.find(a => a.isDefault);
      selectedAddressId = def ? def.id : addresses[0].id;
    }

    const selectedAddr = addresses.find(a => a.id === selectedAddressId) || addresses[0];

    // Render address cards with selection
    checkoutAddressesList.innerHTML = addresses.map(addr => {
      const isSel = addr.id === selectedAddressId;
      const tagEmoji = addr.tag === 'Work' ? '💼' : (addr.tag === 'Other' ? '📍' : '🏠');
      const safeId = escapeHtml(addr.id);
      const safeTag = escapeHtml(addr.tag || 'Home');
      const safeName = escapeHtml(addr.name || 'User');
      const safePhone = escapeHtml(addr.phone || '');
      const safeFlat = escapeHtml(addr.flatNo || '');
      const safeArea = escapeHtml(addr.area || '');
      const rawCity = addr.city ? ', ' + addr.city : '';
      const rawPincode = addr.pincode ? ' - ' + addr.pincode : '';
      const cardDistCheck = (typeof dataService?.checkDeliveryAvailability === 'function')
        ? dataService.checkDeliveryAvailability(addr.lat, addr.lng, cart)
        : null;
      const effectiveCardDist = (cardDistCheck && cardDistCheck.distanceKm !== null) ? cardDistCheck.distanceKm : (parseFloat(addr.distanceKm) || 0);
      const dist = Math.round(effectiveCardDist * 10) / 10;

      return `
        <div class="checkout-addr-card ${isSel ? 'selected' : ''}" data-id="${safeId}">
          <div class="checkout-addr-radio-wrap">
            <input type="radio" name="checkout_sel_addr" class="checkout-addr-radio" ${isSel ? 'checked' : ''} />
          </div>
          <div class="checkout-addr-details">
            <div class="checkout-addr-header-row">
              <span class="checkout-addr-tag-pill">${tagEmoji} ${safeTag}</span>
              ${addr.isDefault ? '<span class="checkout-addr-default-pill">Default</span>' : ''}
              <span class="checkout-addr-distance-tag">${dist} km</span>
            </div>
            <div class="checkout-addr-person">
              <strong>${safeName}</strong> • ${safePhone ? `📞 ${safePhone}` : '<span style="color:#DC2626; font-weight:700;">⚠️ Mobile number required</span>'}
            </div>
            <div class="checkout-addr-text">
              ${escapeHtml(addr.details || addr.fullText || `${addr.flatNo || ''}, ${addr.area || ''}${rawCity}${rawPincode}`)}
            </div>
          </div>
        </div>
      `;
    }).join('');

    // Attach click listeners to cards
    checkoutAddressesList.querySelectorAll('.checkout-addr-card').forEach(card => {
      card.addEventListener('click', () => {
        const id = card.getAttribute('data-id');
        if (id && id !== selectedAddressId) {
          selectedAddressId = id;
          renderCheckoutAddresses();
          updateCartUI();
          refreshCheckoutCodEligibility();
        }
      });
    });

    // Update bill Deliver-To text
    if (checkoutBillAddress && selectedAddr) {
      const billPhone = selectedAddr.phone ? ` (${selectedAddr.phone})` : '';
      checkoutBillAddress.textContent = `${selectedAddr.name}${billPhone} • ${selectedAddr.flatNo}, ${selectedAddr.area}`;
      checkoutBillAddress.title = `${selectedAddr.name}${billPhone} • ${selectedAddr.flatNo}, ${selectedAddr.area}`;
    }

    // Distance deliverability check
    if (checkoutAddressDistancePill && selectedAddr) {
      checkoutAddressDistancePill.style.display = 'flex';
      const check = dataService.checkDeliveryAvailability(selectedAddr.lat, selectedAddr.lng, cart);
      const originLabel = check.distanceOriginType === 'corner' && check.distanceOriginName
        ? check.distanceOriginName
        : 'kitchen';
      if (check.deliverable) {
        checkoutAddressDistancePill.className = 'checkout-address-distance-pill';
        if (checkoutDistDot) checkoutDistDot.className = 'distance-dot in-zone';
        const extBadge = check.extendedDistanceFee > 0 ? ` • +₹${Math.round(check.extendedDistanceFee)} ext. fee` : '';
        if (checkoutDistText) checkoutDistText.innerHTML = `<strong>${check.distanceKm} km</strong> from ${escapeHtml(originLabel)} • Ready for delivery${escapeHtml(extBadge)}`;
        if (btnPlaceOrderFinal) btnPlaceOrderFinal.disabled = false;
      } else {
        checkoutAddressDistancePill.className = 'checkout-address-distance-pill out-zone';
        if (checkoutDistDot) checkoutDistDot.className = 'distance-dot out-zone';
        if (check.reason === 'unpinned' || check.distanceKm === null) {
          if (checkoutDistText) checkoutDistText.innerHTML = '⚠️ <strong>Location not pinned</strong> • Click edit to pin on map';
        } else {
          if (checkoutDistText) checkoutDistText.innerHTML = `⚠️ <strong>${check.distanceKm} km</strong> from ${escapeHtml(originLabel)} • Outside our ${check.maxRadiusKm} km delivery zone`;
        }
        if (btnPlaceOrderFinal) btnPlaceOrderFinal.disabled = true;
      }
    }

    if (typeof warmAddressesRoadRoutes === 'function') {
      warmAddressesRoadRoutes(addresses, cart);
    }
  }

  // ==========================================
  // CLOUDFLARE TURNSTILE INVISIBLE BOT PROTECTION
  // (Velocity-gated: only shown/required when 2+ orders are placed within 60s)
  // ==========================================
  let turnstileWidgetId = null;
  let activeTurnstileToken = '';
  let turnstileChallengeForced = false;
  const TURNSTILE_VELOCITY_KEY = 'quickbite_recent_order_timestamps';
  const TURNSTILE_VELOCITY_WINDOW_MS = 60 * 1000;
  const TURNSTILE_FAST_ORDERS_LIMIT = 1; // 1st order in 60s is fast-lane; 2nd+ order in 60s requires verification
  const TURNSTILE_SITE_KEY = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_TURNSTILE_SITE_KEY)
    ? import.meta.env.VITE_TURNSTILE_SITE_KEY
    : '0x4AAAAAAFvMZe_e-NBz1a8W';

  function getRecentClientOrderCount(phone = '') {
    const now = Date.now();
    const cutoff = now - TURNSTILE_VELOCITY_WINDOW_MS;
    let storedTimestamps = [];
    try {
      const raw = JSON.parse(localStorage.getItem(TURNSTILE_VELOCITY_KEY) || '[]');
      if (Array.isArray(raw)) {
        storedTimestamps = raw.map(Number).filter(ts => Number.isFinite(ts) && ts > cutoff);
        if (storedTimestamps.length !== raw.length) {
          localStorage.setItem(TURNSTILE_VELOCITY_KEY, JSON.stringify(storedTimestamps));
        }
      }
    } catch (_) {}

    let recentOrdersCount = 0;
    try {
      const allOrders = (typeof dataService !== 'undefined' && typeof dataService.getOrders === 'function')
        ? dataService.getOrders()
        : [];
      const cleanPhone = String(phone || getCurrentUserPhone() || '').replace(/\D/g, '').slice(-10);
      recentOrdersCount = allOrders.filter(o => {
        if (!o) return false;
        const ts = typeof o.createdAt === 'number' ? o.createdAt : Date.parse(o.createdAt || '');
        if (!Number.isFinite(ts) || ts <= cutoff) return false;
        if (typeof isOrderBelongingToCurrentCustomer === 'function' && isOrderBelongingToCurrentCustomer(o)) {
          return true;
        }
        if (cleanPhone) {
          const orderPhone = String(o.customerPhone || o.phone || o.customer_phone || '').replace(/\D/g, '').slice(-10);
          if (orderPhone && orderPhone === cleanPhone) return true;
        }
        return false;
      }).length;
    } catch (_) {}

    return Math.max(storedTimestamps.length, recentOrdersCount);
  }

  function recordClientOrderTimestamp() {
    try {
      const now = Date.now();
      const cutoff = now - TURNSTILE_VELOCITY_WINDOW_MS;
      const raw = JSON.parse(localStorage.getItem(TURNSTILE_VELOCITY_KEY) || '[]');
      const active = Array.isArray(raw) ? raw.map(Number).filter(ts => Number.isFinite(ts) && ts > cutoff) : [];
      active.push(now);
      localStorage.setItem(TURNSTILE_VELOCITY_KEY, JSON.stringify(active));
    } catch (_) {}
  }

  function isTurnstileChallengeRequired(phone = '') {
    return Boolean(turnstileChallengeForced || getRecentClientOrderCount(phone) >= TURNSTILE_FAST_ORDERS_LIMIT);
  }

  function showTurnstileCheckoutWidget() {
    const container = document.getElementById('turnstile-checkout-widget');
    if (container) {
      container.style.display = 'flex';
    }
    initTurnstileCheckoutWidget();
  }

  function hideTurnstileCheckoutWidget() {
    const container = document.getElementById('turnstile-checkout-widget');
    if (container) {
      container.style.display = 'none';
    }
  }

  function initTurnstileCheckoutWidget() {
    const container = document.getElementById('turnstile-checkout-widget');
    if (!container || typeof window.turnstile === 'undefined') return;

    // Preserve already verified token if still valid
    if (activeTurnstileToken) {
      return;
    }

    if (turnstileWidgetId !== null) {
      try {
        const existingToken = window.turnstile.getResponse(turnstileWidgetId);
        if (existingToken) {
          activeTurnstileToken = existingToken;
          return;
        }
        window.turnstile.reset(turnstileWidgetId);
      } catch (_) {}
      return;
    }

    try {
      container.innerHTML = '';
      turnstileWidgetId = window.turnstile.render(container, {
        sitekey: TURNSTILE_SITE_KEY,
        theme: 'auto',
        size: 'flexible',
        callback: function(token) {
          activeTurnstileToken = token;
        },
        'expired-callback': function() {
          activeTurnstileToken = '';
        },
        'error-callback': function() {
          activeTurnstileToken = '';
        }
      });
    } catch (e) {
      console.warn('[Turnstile] Widget render error:', e);
    }
  }

  function prewarmTurnstile() {
    if (!isTurnstileChallengeRequired()) {
      hideTurnstileCheckoutWidget();
      return;
    }
    showTurnstileCheckoutWidget();
    if (activeTurnstileToken) return;
    if (typeof window.turnstile !== 'undefined') {
      initTurnstileCheckoutWidget();
    } else {
      let attempts = 0;
      const pollTimer = setInterval(() => {
        attempts++;
        if (typeof window.turnstile !== 'undefined') {
          clearInterval(pollTimer);
          initTurnstileCheckoutWidget();
        } else if (attempts >= 30) {
          clearInterval(pollTimer);
        }
      }, 150);
    }
  }

  async function getTurnstileToken(maxWaitMs = 3500) {
    if (activeTurnstileToken) return activeTurnstileToken;
    if (typeof window.turnstile !== 'undefined' && turnstileWidgetId !== null) {
      try {
        const resp = window.turnstile.getResponse(turnstileWidgetId);
        if (resp) {
          activeTurnstileToken = resp;
          return resp;
        }
      } catch (_) {}
    }
    const isLocalhost = Boolean(
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1' ||
      window.location.hostname.endsWith('.local')
    );
    if (isLocalhost) {
      return 'dev-turnstile-token-' + Date.now();
    }
    if (typeof window.turnstile === 'undefined') {
      console.warn('[Turnstile] Verification library blocked or unreachable. Permitting fallback token.');
      return 'client-fallback-turnstile-token';
    }

    if (turnstileWidgetId === null) {
      initTurnstileCheckoutWidget();
    }

    // Gracefully poll in background up to maxWaitMs
    const startWait = Date.now();
    const intervalMs = 100;
    while (Date.now() - startWait < maxWaitMs) {
      await new Promise(resolve => setTimeout(resolve, intervalMs));
      if (activeTurnstileToken) return activeTurnstileToken;
      if (typeof window.turnstile !== 'undefined' && turnstileWidgetId !== null) {
        try {
          const resp = window.turnstile.getResponse(turnstileWidgetId);
          if (resp) {
            activeTurnstileToken = resp;
            return resp;
          }
        } catch (_) {}
      }
    }
    console.warn('[Turnstile] Token wait elapsed (' + maxWaitMs + 'ms).');
    return '';
  }

  function openCheckoutModalInternal() {
    renderCheckoutAddresses();
    if (checkoutBillTotal && summaryTotal) {
      checkoutBillTotal.textContent = summaryTotal.textContent || '₹0';
    }
    if (isTurnstileChallengeRequired(getCurrentUserPhone())) {
      showTurnstileCheckoutWidget();
    } else {
      hideTurnstileCheckoutWidget();
    }
    if (modalCheckoutBackdrop) {
      modalCheckoutBackdrop.classList.add('open');
      syncPageScrollLock();
    }
    refreshCheckoutCodEligibility();
  }

  function openCheckoutModal() {
    // Check if cart is empty
    if (cart.length === 0) {
      showToast('Please add delicious food to your basket first!', 'warning');
      return;
    }

    // Mandatory Sign-in check
    if (!currentUser) {
      pendingCheckoutAfterAuth = true;
      openAuthModal();
      showToast('🔒 Please sign in before proceeding to checkout.', 'warning');
      return;
    }

    // Mandatory Address check
    const addresses = getCurrentAddresses();
    if (addresses.length === 0) {
      pendingCheckoutAfterAddress = true;
      openAddressModal();
      showToast('📍 Adding a delivery address is mandatory. Please pin your location on the map.', 'warning');
      return;
    }

    // Update order bill total from summaryTotal
    if (checkoutBillTotal && summaryTotal) {
      checkoutBillTotal.textContent = summaryTotal.textContent || '₹0';
    }

    // Reset payment selection (apply global & distance COD settings immediately, then refresh per-customer eligibility)
    const localGlobalCodOff = typeof dataService?.isCodEnabled === 'function'
      ? !dataService.isCodEnabled()
      : (dataService?.getSettings?.()?.codEnabled === false);
    const distInfo = getCheckoutDistanceCodCheck();
    isCodBlockedForCustomer = false;
    isCodDisabledGlobally = localGlobalCodOff;
    isCodDisabledByDistance = distInfo.distanceBlocked;
    applyCheckoutCodRestriction(localGlobalCodOff || distInfo.distanceBlocked, '', {
      globalOff: localGlobalCodOff,
      customerBlocked: false,
      distanceBlocked: distInfo.distanceBlocked,
      codMaxDistanceKm: distInfo.codMaxDistanceKm,
      distanceReason: distInfo.distanceReason
    });
    if (!localGlobalCodOff && !distInfo.distanceBlocked) {
      selectedCheckoutPayment = 'cod';
      if (radioPaymentCod) radioPaymentCod.checked = true;
      if (radioPaymentOnline) radioPaymentOnline.checked = false;
      if (paymentCardCod) paymentCardCod.classList.add('selected');
      if (paymentCardOnline) paymentCardOnline.classList.remove('selected');
      if (checkoutBillPayment) checkoutBillPayment.textContent = 'Cash on Delivery (COD)';
      const orderLbl = document.getElementById('btn-place-order-label') || btnPlaceOrderLabel;
      if (orderLbl) orderLbl.textContent = 'Place Order • Cash on Delivery';
    }

    openCheckoutModalInternal();
    backNav.pushStep(
      'checkout-modal',
      () => closeCheckoutModalInternal(),
      () => openCheckoutModalInternal()
    );
  }

  function closeCheckoutModalInternal() {
    if (modalCheckoutBackdrop) {
      modalCheckoutBackdrop.classList.remove('open');
      syncPageScrollLock();
    }
  }

  function closeCheckoutModal() {
    if (isSubmittingOrder) return;
    if (backNav.isTopStep('checkout-modal')) {
      backNav.stepBack();
    } else {
      closeCheckoutModalInternal();
      backNav.removeStepDirect('checkout-modal');
    }
  }

  if (modalCheckoutClose) {
    modalCheckoutClose.addEventListener('click', () => {
      if (isSubmittingOrder) return;
      closeCheckoutModal();
    });
  }

  if (modalCheckoutBackdrop) {
    modalCheckoutBackdrop.addEventListener('click', (e) => {
      if (e.target === modalCheckoutBackdrop) {
        if (isSubmittingOrder) return;
        closeCheckoutModal();
      }
    });
  }

  // Add New Address triggers from inside checkout modal
  if (btnCheckoutAddAddr) {
    btnCheckoutAddAddr.addEventListener('click', () => {
      pendingCheckoutAfterAddress = true;
      closeCheckoutModalInternal();
      openAddressModal();
    });
  }

  if (btnCheckoutAddFirstAddr) {
    btnCheckoutAddFirstAddr.addEventListener('click', () => {
      pendingCheckoutAfterAddress = true;
      closeCheckoutModalInternal();
      openAddressModal();
    });
  }

  // Payment Selection Handlers
  function selectCheckoutPaymentMode(mode) {
    if (mode !== 'online' && isCodBlockedForCheckout) {
      showToast(
        isCodDisabledGlobally
          ? '🚫 Cash on Delivery is currently turned off by the kitchen. Please pay online via UPI or Cards.'
          : (isCodDisabledByDistance
              ? `🚫 ${codDistanceCheckoutReason || `Cash on Delivery is available only within ${codDistanceLimitKm || 3} km. Please pay online via UPI or Cards.`}`
              : '🚫 Cash on Delivery is disabled for your number. Please pay online via UPI or Cards.'),
        'warning'
      );
      mode = 'online';
    }
    selectedCheckoutPayment = mode === 'online' ? 'online' : 'cod';
    if (radioPaymentCod) radioPaymentCod.checked = selectedCheckoutPayment === 'cod';
    if (radioPaymentOnline) radioPaymentOnline.checked = selectedCheckoutPayment === 'online';
    if (paymentCardCod) paymentCardCod.classList.toggle('selected', selectedCheckoutPayment === 'cod');
    if (paymentCardOnline) paymentCardOnline.classList.toggle('selected', selectedCheckoutPayment === 'online');
    if (checkoutBillPayment) {
      checkoutBillPayment.textContent = selectedCheckoutPayment === 'online'
        ? 'Online Payment (UPI / Cards / NetBanking)'
        : 'Cash on Delivery (COD)';
    }
    const orderLbl = document.getElementById('btn-place-order-label') || btnPlaceOrderLabel;
    if (orderLbl) {
      orderLbl.textContent = selectedCheckoutPayment === 'online'
        ? 'Place Order • Pay Online'
        : 'Place Order • Cash on Delivery';
    }
  }

  if (paymentCardCod) {
    paymentCardCod.addEventListener('click', () => selectCheckoutPaymentMode('cod'));
  }

  if (radioPaymentCod) {
    radioPaymentCod.addEventListener('change', () => {
      if (radioPaymentCod.checked) selectCheckoutPaymentMode('cod');
    });
  }

  if (paymentCardOnline) {
    paymentCardOnline.addEventListener('click', () => selectCheckoutPaymentMode('online'));
  }

  // 1. "Proceed to Checkout" from Cart Basket Drawer -> Opens Checkout Modal
  if (btnCheckout) {
    btnCheckout.addEventListener('click', () => {
      // 0. Kitchen Master Store Open / Closed & Maintenance Check
      const settings = dataService.getSettings();
      const isMaintenanceNow = typeof dataService.isUnderMaintenance === 'function' && dataService.isUnderMaintenance();
      if (isMaintenanceNow || settings.storeOpen === false || (typeof dataService.isStoreOpen === 'function' && !dataService.isStoreOpen())) {
        const closedInfo = getStoreClosedDisplayInfo(settings);
        showToast(closedInfo.toastText || closedInfo.bannerText || 'Kitchen is currently closed for orders.', 'warning');
        return;
      }

      // 1. Check if kitchen is in rush pause
      if (settings.isRushPaused && settings.pauseUntil && Date.now() < settings.pauseUntil) {
        const remainingMs = settings.pauseUntil - Date.now();
        const minsLeft = Math.ceil(remainingMs / 60000);
        showToast(`⚡ Kitchen Rush Alert: Orders are temporarily paused for another ${minsLeft} min${minsLeft === 1 ? '' : 's'}. You can still customize your basket!`, 'warning');
        return;
      }

      // 2. Check if cart is empty
      if (cart.length === 0) {
        showToast('Please add items to your basket before checkout!', 'warning');
        return;
      }

      // 2a. Check if any items in cart are Sold Out or Schedule-Unavailable
      const allDishes = dataService.getDishes();
      const soldOutInCart = cart.find(item => {
        const dish = allDishes.find(d => d.id === item.id || d.name === item.name);
        return dish && dish.inStock === false;
      });
      if (soldOutInCart) {
        showToast(`⏳ "${soldOutInCart.name}" will be back soon! Please remove it from your basket before proceeding to checkout.`, 'warning');
        return;
      }

      const unavailableInCart = cart.find(item => {
        const dish = allDishes.find(d => d.id === item.id || d.name === item.name);
        if (!dish || dish.inStock === false) return false;
        const sched = getDishScheduleStatus(dish, new Date());
        return !sched.isAvailable;
      });
      if (unavailableInCart) {
        const dish = allDishes.find(d => d.id === unavailableInCart.id || d.name === unavailableInCart.name);
        const sched = dish ? getDishScheduleStatus(dish, new Date()) : null;
        const reason = (sched && sched.status === 'countdown')
          ? `serving starts at ${formatTime12h(dish.availableFrom)}`
          : (sched && sched.status === 'ended_today' ? 'serving ended for today' : 'currently outside serving hours');
        showToast(`⏳ "${unavailableInCart.name}" is ${reason}. Please remove it from your basket before proceeding to checkout.`, 'warning');
        return;
      }

      // 2b. Check Minimum Order Value
      const minOrderVal = Number(settings.minOrderValue !== undefined ? settings.minOrderValue : (settings.minOrder !== undefined ? settings.minOrder : 0));
      const currentCartSubtotal = cart.reduce((acc, i) => acc + (i.price * i.quantity), 0);
      if (minOrderVal > 0 && currentCartSubtotal < minOrderVal) {
        const needed = Math.round(minOrderVal - currentCartSubtotal);
        showToast(`🛒 Minimum order value is ₹${minOrderVal}. Please add ₹${needed} more to proceed to checkout!`, 'warning');
        const meter = document.querySelector('.free-shipping-meter');
        if (meter) {
          meter.classList.remove('meter-shake');
          void meter.offsetWidth;
          meter.classList.add('meter-shake');
        }
        return;
      }

      // 3. MANDATORY SIGN-IN
      if (!currentUser) {
        pendingCheckoutAfterAuth = true;
        closeCartDrawerInternal();
        openAuthModal();
        showToast('🔒 Please sign in to continue to checkout.', 'warning');
        return;
      }

      // 4. ACTIVE ORDERS LIMIT CHECK
      const userPhone = getCurrentUserPhone();
      const userEmail = currentUser.email || '';
      const activeOrders = dataService.getCustomerActiveOrders(currentUser.id, userEmail, userPhone);
      const storeSettings = dataService.getSettings();
      const maxAllowed = storeSettings.maxActiveOrdersPerCustomer !== undefined ? storeSettings.maxActiveOrdersPerCustomer : 2;

      if (activeOrders.length >= maxAllowed) {
        const firstOrder = activeOrders[0];
        const activeIds = activeOrders.map(o => o.id).join(', ');
        showToast(`⚠️ Active Order Limit: You already have ${activeOrders.length} orders in progress (${activeIds}). You cannot place another order until your 1st order (${firstOrder.id}) is delivered!`, 'error');
        renderCartOrderLimitUI(activeOrders, maxAllowed);
        closeCartDrawerInternal();
        backNav.removeStepDirect('cart-drawer');
        openOrderModal(firstOrder.id, false);
        return;
      }

      // 5. MANDATORY DELIVERY ADDRESS CHECK
      const addresses = getCurrentAddresses();
      if (addresses.length === 0) {
        pendingCheckoutAfterAddress = true;
        closeCartDrawerInternal();
        openAddressModal();
        showToast('📍 Adding a delivery address is mandatory. Please pin your location on the map.', 'warning');
        return;
      }

      // All good -> Close cart drawer visually and open dedicated checkout modal!
      closeCartDrawerInternal();
      openCheckoutModal();
    });
  }

  async function waitForCashfreeSdk(timeoutMs = 3000) {
    if (typeof window.Cashfree === 'function') return window.Cashfree;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 100));
      if (typeof window.Cashfree === 'function') return window.Cashfree;
    }
    return null;
  }

  function completeOrderPlacementUI({ finalOrderId, finalTotal, trackingToken = '', isOnline = false }) {
    recordClientOrderTimestamp();
    turnstileChallengeForced = false;
    hideTurnstileCheckoutWidget();

    try {
      const myIds = JSON.parse(localStorage.getItem('quickbite_my_order_ids') || '[]');
      if (!myIds.includes(finalOrderId)) {
        myIds.push(finalOrderId);
        localStorage.setItem('quickbite_my_order_ids', JSON.stringify(myIds));
      }
    } catch {}

    if (trackingToken) {
      try {
        const tokens = JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}');
        tokens[finalOrderId] = trackingToken;
        localStorage.setItem('quickbite_tracking_tokens', JSON.stringify(tokens));
      } catch {}
    }

    try {
      navigator.serviceWorker?.controller?.postMessage({
        type: 'TRACK_ORDERS',
        orderIds: [finalOrderId]
      });
    } catch {}

    // Silently re-link active Web Push subscription to each newly placed orderId (zero extra prompts)
    try {
      const orderCustomerPhone = resolveCustomerPhoneForOrder(finalOrderId);
      const orderTrackingToken = trackingToken || resolveTrackingTokenForOrder(finalOrderId);
      getCustomerAccessTokenSafe().then((accessToken) =>
        syncActivePushSubscriptionForOrder({
          orderId: finalOrderId,
          customerPhone: orderCustomerPhone,
          trackingToken: orderTrackingToken,
          accessToken
        })
      ).catch(() => {});
    } catch {}

    orders = dataService.getOrders();
    activeOrderId = finalOrderId;

    closeCheckoutModalInternal();
    backNav.removeStepDirect('cart-drawer');
    if (backNav.isTopStep('checkout-modal')) {
      backNav.replaceTopStep('order-modal', () => closeOrderModalInternal());
      openOrderModal(finalOrderId, true, true);
    } else {
      backNav.removeStepDirect('checkout-modal');
      openOrderModal(finalOrderId, true);
    }

    cart = [];
    setAppliedPromo(null);
    saveCart();
    renderCart();

    playNotificationSound('order_placed');
    updateAppBadge(1);
    showToast(
      isOnline
        ? '🎉 Payment confirmed! Your order has been sent to the kitchen.'
        : '🎉 Order placed successfully! Paying via Cash on Delivery.',
      'success'
    );
    sendSystemNotification({
      title: `🎉 Order ${finalOrderId} Confirmed!`,
      body: `Total: ${finalTotal} • Kitchen has received your order and is reviewing it.`,
      tag: `order-${finalOrderId}`,
      data: { orderId: finalOrderId, url: '/' },
      onlyIfHidden: true
    });
    flashTabTitle(`🎉 ORDER CONFIRMED: ${finalOrderId}`);
  }

  let activeMidPayRecoveryTimer = null;
  let isProcessingMidPay = false;
  let isRedirectingMidPay = false;
  let activeMidPayBtnRef = null;

  function resetMidPayButtonsState() {
    isProcessingMidPay = false;
    isRedirectingMidPay = false;
    const refs = new Set();
    if (activeMidPayBtnRef && activeMidPayBtnRef.isConnected) refs.add(activeMidPayBtnRef);
    const trackerBtn = document.getElementById('btn-tracker-pay-mid-delivery');
    if (trackerBtn) refs.add(trackerBtn);
    document.querySelectorAll('[data-midpay-id]').forEach(el => refs.add(el));
    refs.forEach(btn => {
      if (!btn) return;
      btn.disabled = false;
      const ordIdAttr = btn.getAttribute('data-order-id') || btn.getAttribute('data-midpay-id') || '';
      const ord = ordIdAttr ? (dataService.getOrderById(ordIdAttr) || null) : null;
      const amt = ord ? getOrderTotalNumeric(ord) : 0;
      if (btn.id === 'btn-tracker-pay-mid-delivery') {
        btn.innerHTML = `<i class="fa-solid fa-credit-card"></i> <span>${amt > 0 ? `Pay ₹${amt} Online Now` : 'Pay Online Now'}</span>`;
      } else if (btn.hasAttribute('data-midpay-id')) {
        btn.innerHTML = `<i class="fa-solid fa-credit-card"></i> ${amt > 0 ? `Pay ₹${amt} Now` : 'Pay Now'}`;
      }
    });
    activeMidPayBtnRef = null;
  }

  async function finalizeMidDeliveryOnlinePayment(serverOrder, fallbackOrderId = null) {
    if (activeMidPayRecoveryTimer) {
      clearInterval(activeMidPayRecoveryTimer);
      activeMidPayRecoveryTimer = null;
    }
    const finalId = serverOrder?.id || fallbackOrderId;
    if (!finalId) return;

    try {
      sessionStorage.removeItem('savera_pending_mid_pay');
      localStorage.removeItem('savera_pending_mid_pay');
    } catch {}

    let resolvedOrder = serverOrder || null;
    const cleanId = String(finalId).replace(/^#/, '');
    const canonicalId = `#${cleanId}`;
    try {
      const myIds = JSON.parse(localStorage.getItem('quickbite_my_order_ids') || '[]');
      if (Array.isArray(myIds) && !myIds.some(id => String(id || '').replace(/^#/, '') === cleanId)) {
        myIds.push(serverOrder?.id || canonicalId);
        localStorage.setItem('quickbite_my_order_ids', JSON.stringify(myIds));
      }
    } catch {}
    if (!resolvedOrder) {
      let lookupToken = '';
      try {
        const tokens = JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}');
        lookupToken = tokens[finalId] || tokens[cleanId] || tokens[`#${cleanId}`] || '';
      } catch {}
      if (lookupToken) {
        try {
          const trackRes = await dataService._orderAction('track_orders', {
            orderIds: [finalId],
            trackingTokens: { [finalId]: lookupToken, [cleanId]: lookupToken }
          });
          if (trackRes && Array.isArray(trackRes.orders) && trackRes.orders.length > 0) {
            resolvedOrder = trackRes.orders[0];
          }
        } catch {}
      }
    }

    const updatedLocal = dataService.applyMidDeliveryPaymentUpdate(resolvedOrder, finalId);
    orders = dataService.getOrders();
    markCustomerAlerted(finalId, 'paid_online');

    try {
      triggerSafeConfetti({
        particleCount: 75,
        spread: 65,
        origin: { y: 0.65 }
      });
    } catch {}
    playNotificationSound('accepted');
    showToast('✅ Paid Online! ₹0 to collect at delivery — rider & kitchen updated live!', 'success');

    if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) {
      if (!activeOrderId || String(activeOrderId).replace(/^#/, '') === cleanId) {
        renderOrderTracker(updatedLocal?.id || finalId);
      }
    } else {
      openOrderModal(updatedLocal?.id || finalId, false);
    }
    if (modalMyOrdersBackdrop && modalMyOrdersBackdrop.classList.contains('open')) {
      renderMyOrdersList();
    }
    updateLiveOrderTrackPulse();
  }

  async function startMidDeliveryOnlinePayment(orderId, triggerBtn = null) {
    if (!orderId || isProcessingMidPay) return;
    const order = dataService.getOrderById(orderId) ||
      dataService.getOrders().find(o => o && String(o.id || '').replace(/^#/, '') === String(orderId).replace(/^#/, ''));
    if (!order) {
      showToast('Order details not found. Please refresh.', 'error');
      return;
    }
    if (!canPayOrderMidDelivery(order)) {
      renderOrderTracker(order.id);
      showToast(isOrderPaidOnline(order) ? '✅ This order is already paid online!' : 'This order can no longer be paid online.', 'info');
      return;
    }

    isProcessingMidPay = true;
    isRedirectingMidPay = false;
    const btnEl = triggerBtn || document.getElementById('btn-tracker-pay-mid-delivery');
    activeMidPayBtnRef = btnEl || null;
    const originalBtnHtml = btnEl ? btnEl.innerHTML : '';
    const restoreBtn = () => {
      if (btnEl && btnEl.isConnected && originalBtnHtml) {
        btnEl.disabled = false;
        btnEl.innerHTML = originalBtnHtml;
      }
      resetMidPayButtonsState();
    };
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Opening Cashfree Payment...';
    }

    try {
      let trackingToken = order.trackingToken || order.tracking_token || '';
      if (!trackingToken && typeof localStorage !== 'undefined') {
        try {
          const tokens = JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}');
          const cleanId = String(order.id).replace(/^#/, '');
          trackingToken = tokens[order.id] || tokens[cleanId] || tokens[`#${cleanId}`] || '';
        } catch {}
      }

      let accessToken = '';
      try {
        if (supabase && supabase.auth && typeof supabase.auth.getSession === 'function') {
          const { data: sessData } = await supabase.auth.getSession();
          accessToken = sessData?.session?.access_token || '';
        }
      } catch {}

      const cleanId = String(order.id).replace(/^#/, '');
      const returnUrl = `${window.location.origin}/?payment_return=1&mid_pay=1&order_id=${encodeURIComponent(cleanId)}&cf_order_id={order_id}`;
      const headers = { 'Content-Type': 'application/json' };
      if (accessToken) {
        headers['Authorization'] = `Bearer ${accessToken}`;
      }

      const pgResp = await fetch('/api/cashfree-create-order', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: 'create_mid_delivery_pg',
          orderId: order.id,
          trackingToken,
          returnUrl
        })
      });
      const pgData = await pgResp.json().catch(() => ({}));

      if (!pgResp.ok || !pgData?.success) {
        if (pgData?.alreadyPaid) {
          if (typeof dataService.syncCustomerActiveOrders === 'function') {
            await dataService.syncCustomerActiveOrders(true).catch(() => {});
          }
          renderOrderTracker(order.id);
          renderMyOrdersList();
          showToast('✅ This order is already paid online!', 'success');
          restoreBtn();
          return;
        }
        showToast(`⚠️ ${pgData?.message || pgData?.error || 'Could not start online payment.'}`, 'error');
        restoreBtn();
        return;
      }

      const pendingMeta = JSON.stringify({
        orderId: order.id,
        cfOrderId: pgData.cfOrderId,
        trackingToken: pgData.trackingToken || trackingToken,
        ts: Date.now()
      });
      try {
        sessionStorage.setItem('savera_pending_mid_pay', pendingMeta);
        localStorage.setItem('savera_pending_mid_pay', pendingMeta);
      } catch {}

      const verifyMidPayNow = async () => {
        const vResp = await fetch('/api/cashfree-create-order', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            action: 'verify_payment',
            cfOrderId: pgData.cfOrderId,
            orderId: order.id,
            trackingToken: pgData.trackingToken || trackingToken
          })
        });
        const vData = await vResp.json().catch(() => ({}));
        return { vResp, vData };
      };

      if (pgData.isMock) {
        const amt = pgData.amount || getOrderTotalNumeric(order);
        const simulatePaid = typeof window.confirm === 'function'
          ? window.confirm(`[Local Sandbox Mode] Simulate ₹${amt} mid-delivery online payment for Order ${order.id}?`)
          : true;
        if (!simulatePaid) {
          try {
            sessionStorage.removeItem('savera_pending_mid_pay');
            localStorage.removeItem('savera_pending_mid_pay');
          } catch {}
          showToast('Online payment cancelled. Order remains Cash on Delivery.', 'info');
          restoreBtn();
          return;
        }
      } else {
        const CashfreeFn = await waitForCashfreeSdk(3500);
        if (!CashfreeFn) {
          showToast('⚠️ Payment gateway is still loading. Please try again in a moment.', 'error');
          restoreBtn();
          return;
        }
        const cfMode = pgData.cashfreeMode || 'production';
        const cashfree = CashfreeFn({ mode: cfMode });
        const cfResult = await cashfree.checkout({
          paymentSessionId: pgData.paymentSessionId,
          redirectTarget: '_modal',
          mode: cfMode
        });

        if (cfResult && cfResult.redirect) {
          isRedirectingMidPay = true;
          return;
        }

        if (cfResult && cfResult.error) {
          let recovered = false;
          let lastData = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const { vResp, vData } = await verifyMidPayNow();
              lastData = vData;
              if (vResp.ok && vData?.conflictRefundInitiated) {
                try {
                  sessionStorage.removeItem('savera_pending_mid_pay');
                  localStorage.removeItem('savera_pending_mid_pay');
                } catch {}
                if (typeof dataService.syncCustomerActiveOrders === 'function') {
                  await dataService.syncCustomerActiveOrders(true).catch(() => {});
                }
                renderOrderTracker(order.id);
                showToast(`⚠️ ${vData.message || 'Order was already settled; an automatic refund was initiated.'}`, 'warning');
                restoreBtn();
                return;
              }
              if (vResp.ok && vData?.paid) {
                recovered = true;
                await finalizeMidDeliveryOnlinePayment(vData.order, order.id);
                restoreBtn();
                return;
              }
              const txStatus = String(vData?.paymentStatus || '').toUpperCase();
              if (['USER_DROPPED', 'FAILED', 'CANCELLED', 'TERMINATED', 'EXPIRED'].includes(txStatus)) {
                break;
              }
            } catch {}
            if (attempt < 2) await new Promise(r => setTimeout(r, 2000));
          }
          if (!recovered) {
            const finalTx = String(lastData?.paymentStatus || '').toUpperCase();
            if (['USER_DROPPED', 'FAILED', 'CANCELLED', 'TERMINATED', 'EXPIRED'].includes(finalTx)) {
              try {
                sessionStorage.removeItem('savera_pending_mid_pay');
                localStorage.removeItem('savera_pending_mid_pay');
              } catch {}
              showToast(`⚠️ ${cfResult.error.message || 'Online payment cancelled. Order remains unpaid / COD.'}`, 'warning');
            } else {
              showToast(`⏳ ${cfResult.error.message || 'Payment window closed. If money was debited, your order will update to Paid automatically.'}`, 'info');
            }
            restoreBtn();
            return;
          }
        }
      }

      if (btnEl && btnEl.isConnected) {
        btnEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Verifying Payment...';
      }

      const { vResp, vData } = await verifyMidPayNow();
      if (vResp.ok && vData?.conflictRefundInitiated) {
        try {
          sessionStorage.removeItem('savera_pending_mid_pay');
          localStorage.removeItem('savera_pending_mid_pay');
        } catch {}
        if (typeof dataService.syncCustomerActiveOrders === 'function') {
          await dataService.syncCustomerActiveOrders(true).catch(() => {});
        }
        renderOrderTracker(order.id);
        showToast(`⚠️ ${vData.message || 'Order was already settled; an automatic refund was initiated.'}`, 'warning');
        restoreBtn();
        return;
      }

      if (vResp.ok && vData?.success && vData?.paid) {
        await finalizeMidDeliveryOnlinePayment(vData.order, order.id);
        restoreBtn();
        return;
      }

      showToast('⏳ Payment not confirmed yet. If debited, your order will automatically update to Paid shortly.', 'warning');
      restoreBtn();

      if (activeMidPayRecoveryTimer) clearInterval(activeMidPayRecoveryTimer);
      const pollStart = Date.now();
      activeMidPayRecoveryTimer = setInterval(async () => {
        if (Date.now() - pollStart > 90000) {
          clearInterval(activeMidPayRecoveryTimer);
          activeMidPayRecoveryTimer = null;
          return;
        }
        try {
          const { vResp: pResp, vData: pData } = await verifyMidPayNow();
          if (pResp.ok && pData?.paid) {
            clearInterval(activeMidPayRecoveryTimer);
            activeMidPayRecoveryTimer = null;
            await finalizeMidDeliveryOnlinePayment(pData.order, order.id);
          } else if (pResp.ok && pData?.conflictRefundInitiated) {
            clearInterval(activeMidPayRecoveryTimer);
            activeMidPayRecoveryTimer = null;
            showToast(`⚠️ ${pData.message || 'Order already settled; automatic refund initiated.'}`, 'warning');
          }
        } catch {}
      }, 4000);
    } catch (err) {
      showToast(`⚠️ ${err?.message || 'Unable to process online payment right now.'}`, 'error');
      restoreBtn();
    }
  }

  async function finalizeVerifiedOnlineOrder(serverOrder, fallbackDraft = null, fallbackOrderId = null) {
    if (activePaymentRecoveryTimer) {
      clearInterval(activePaymentRecoveryTimer);
      activePaymentRecoveryTimer = null;
    }
    const draft = fallbackDraft || {};
    const finalId = serverOrder?.id || draft.id || fallbackOrderId;
    if (!finalId) return;

    let trackingToken = serverOrder?.tracking_token || draft.trackingToken || '';
    if (!trackingToken && typeof localStorage !== 'undefined') {
      try {
        const tokens = JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}');
        trackingToken = tokens[finalId] || tokens[String(finalId).replace(/^#/, '')] || '';
      } catch {}
    }

    let resolvedOrder = serverOrder;
    if (!resolvedOrder && (!draft.items || draft.items.length === 0) && trackingToken) {
      try {
        const trackRes = await dataService._orderAction('track_orders', {
          orderIds: [finalId],
          trackingTokens: { [finalId]: trackingToken, [String(finalId).replace(/^#/, '')]: trackingToken }
        });
        if (trackRes && Array.isArray(trackRes.orders) && trackRes.orders.length > 0) {
          resolvedOrder = trackRes.orders[0];
        }
      } catch {}
    }

    const localOrder = {
      ...draft,
      id: finalId,
      createdAt: Number(resolvedOrder?.created_at || draft.createdAt) || Date.now(),
      customerName: resolvedOrder?.customer_name || draft.customerName || 'Online Guest',
      customerPhone: resolvedOrder?.customer_phone || draft.customerPhone || '',
      customerEmail: resolvedOrder?.customer_email || draft.customerEmail || '',
      userId: resolvedOrder?.user_id || draft.userId || null,
      deliveryAddress: resolvedOrder?.delivery_address || draft.deliveryAddress || '',
      pickupCode: resolvedOrder?.pickup_code || draft.pickupCode || '',
      items: Array.isArray(resolvedOrder?.items) && resolvedOrder.items.length > 0 ? resolvedOrder.items : (draft.items || []),
      itemsSummary: resolvedOrder?.items_summary || draft.itemsSummary || '',
      total: resolvedOrder?.total || draft.total || '₹0',
      lat: resolvedOrder?.lat !== undefined && resolvedOrder?.lat !== null ? Number(resolvedOrder.lat) : draft.lat,
      lng: resolvedOrder?.lng !== undefined && resolvedOrder?.lng !== null ? Number(resolvedOrder.lng) : draft.lng,
      addressDetails: resolvedOrder?.address_details || draft.addressDetails || null,
      paymentMethod: 'Online',
      paymentStatus: 'Paid',
      isPaidOnline: true,
      doorstepUpi: false,
      cashCollected: 0,
      cfOrderId: resolvedOrder?.cf_order_id || draft.cfOrderId || null,
      cfPaymentId: resolvedOrder?.cf_payment_id || draft.cfPaymentId || null,
      orderScope: resolvedOrder?.order_scope || draft.orderScope || 'main_only',
      cornerStatuses: resolvedOrder?.corner_statuses || draft.cornerStatuses || null,
      pickupLocationType: resolvedOrder?.pickup_location_type || draft.pickupLocationType || 'savera_main',
      pickupCornerId: resolvedOrder?.pickup_corner_id || draft.pickupCornerId || null,
      status: (() => {
        if (resolvedOrder?.status && resolvedOrder.status !== 'pending_payment') return resolvedOrder.status;
        const resolvedScope = String(resolvedOrder?.order_scope || draft.orderScope || '');
        return resolvedScope === 'outside_only' ? 'pending' : 'accepted';
      })(),
      statusLabel: (() => {
        if (resolvedOrder?.status && resolvedOrder.status !== 'pending_payment') return resolvedOrder.status_label || 'Accepted';
        const resolvedScope = String(resolvedOrder?.order_scope || draft.orderScope || '');
        return resolvedScope === 'outside_only' ? 'Pending Corner Accept' : 'Accepted';
      })(),
      stepIndex: typeof resolvedOrder?.step_index === 'number' ? resolvedOrder.step_index : 0,
      eta: resolvedOrder?.eta || draft.eta || '25 - 35 Minutes',
      trackingToken
    };

    try {
      const existingList = dataService.getOrders().filter(o => o && o.id !== finalId);
      existingList.unshift(localOrder);
      dataService.saveOrders(existingList, { action: 'new_order', order: localOrder, timestamp: Date.now() });
      localStorage.setItem('quickbite_latest_incoming_order', JSON.stringify({
        ...localOrder,
        order: localOrder,
        timestamp: Date.now()
      }));
      await dataService._ensureBroadcastSubscribedAndSend('new_order', { order: localOrder, timestamp: Date.now() });
    } catch {}

    try {
      sessionStorage.removeItem('savera_pending_online_order');
      localStorage.removeItem('savera_pending_online_order');
    } catch {}

    completeOrderPlacementUI({
      finalOrderId: finalId,
      finalTotal: localOrder.total,
      trackingToken,
      isOnline: true
    });
  }

  // 2. Final "Place Order" Action inside Checkout Modal
  let activePaymentRecoveryTimer = null;
  let isSubmittingOrder = false;
  const defaultPlaceOrderBtnHtml = btnPlaceOrderFinal ? btnPlaceOrderFinal.innerHTML : '';
  let lastSavedPlaceOrderBtnHtml = defaultPlaceOrderBtnHtml;

  function resetCheckoutSubmitState(clearTurnstile = false) {
    isSubmittingOrder = false;
    if (btnPlaceOrderFinal) {
      btnPlaceOrderFinal.disabled = false;
      btnPlaceOrderFinal.innerHTML = lastSavedPlaceOrderBtnHtml || defaultPlaceOrderBtnHtml ||
        '<i class="fa-solid fa-bag-shopping"></i> <span id="btn-place-order-label">Place Order • Cash on Delivery</span> <span class="checkout-arrow">→</span>';
      const lbl = document.getElementById('btn-place-order-label') || btnPlaceOrderLabel;
      if (lbl) {
        lbl.textContent = selectedCheckoutPayment === 'online'
          ? 'Place Order • Pay Online'
          : 'Place Order • Cash on Delivery';
      }
    }
    if (clearTurnstile) {
      activeTurnstileToken = '';
      if (typeof window.turnstile !== 'undefined' && turnstileWidgetId !== null) {
        try {
          window.turnstile.reset(turnstileWidgetId);
        } catch (_) {}
      }
    }
  }

  function startOnlinePaymentRecoveryPoller(newOrder, recoveryOrderId, recoveryCfOrderId, recoveryToken = '') {
    if (!recoveryCfOrderId || !recoveryOrderId) return;
    if (activePaymentRecoveryTimer) {
      clearInterval(activePaymentRecoveryTimer);
      activePaymentRecoveryTimer = null;
    }
    const pollStart = Date.now();
    const recoveryTimer = setInterval(async () => {
      if (Date.now() - pollStart > 90000) {
        clearInterval(recoveryTimer);
        if (activePaymentRecoveryTimer === recoveryTimer) {
          activePaymentRecoveryTimer = null;
        }
        return;
      }
      try {
        const pResp = await fetch('/api/cashfree-create-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'verify_payment',
            cfOrderId: recoveryCfOrderId,
            orderId: recoveryOrderId,
            trackingToken: recoveryToken
          })
        });
        const pData = await pResp.json().catch(() => ({}));
        if (pResp.ok && pData.success && pData.paid) {
          clearInterval(recoveryTimer);
          if (activePaymentRecoveryTimer === recoveryTimer) {
            activePaymentRecoveryTimer = null;
          }
          await finalizeVerifiedOnlineOrder(pData.order, newOrder, recoveryOrderId);
          return;
        }
        const txStatus = String(pData?.paymentStatus || '').toUpperCase();
        if (pResp.ok && pData && pData.paid === false && ['USER_DROPPED', 'FAILED', 'CANCELLED', 'TERMINATED', 'EXPIRED'].includes(txStatus)) {
          clearInterval(recoveryTimer);
          if (activePaymentRecoveryTimer === recoveryTimer) {
            activePaymentRecoveryTimer = null;
          }
          try {
            sessionStorage.removeItem('savera_pending_online_order');
            localStorage.removeItem('savera_pending_online_order');
          } catch {}
        }
      } catch {}
    }, 4000);
    activePaymentRecoveryTimer = recoveryTimer;
  }

  if (btnPlaceOrderFinal) {
    btnPlaceOrderFinal.addEventListener('click', async () => {
      if (isSubmittingOrder) return;
      isSubmittingOrder = true;
      let isRedirectingToPayment = false;
      let shouldClearTurnstile = false;
      if (btnPlaceOrderFinal.innerHTML && !btnPlaceOrderFinal.innerHTML.includes('fa-spinner')) {
        lastSavedPlaceOrderBtnHtml = btnPlaceOrderFinal.innerHTML;
      }
      btnPlaceOrderFinal.disabled = true;
      btnPlaceOrderFinal.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Submitting Order...';

      const resetSubmitState = resetCheckoutSubmitState;

      try {
        // 0. Kitchen Master Store Open / Closed & Maintenance Check
        const settings = dataService.getSettings();
        const isMaintenanceNow = typeof dataService.isUnderMaintenance === 'function' && dataService.isUnderMaintenance();
        if (isMaintenanceNow || settings.storeOpen === false || (typeof dataService.isStoreOpen === 'function' && !dataService.isStoreOpen())) {
          const closedInfo = getStoreClosedDisplayInfo(settings);
          showToast(closedInfo.toastText || closedInfo.bannerText || 'Kitchen is currently closed for orders.', 'warning');
          resetSubmitState();
          return;
        }

        // 1. Kitchen rush pause check
        if (settings.isRushPaused && settings.pauseUntil && Date.now() < settings.pauseUntil) {
          const remainingMs = settings.pauseUntil - Date.now();
          const minsLeft = Math.ceil(remainingMs / 60000);
          showToast(`⚡ Kitchen Rush Alert: Orders are temporarily paused for another ${minsLeft} min${minsLeft === 1 ? '' : 's'}.`, 'warning');
          resetSubmitState();
          return;
        }

        // 1b. Global / per-customer / distance COD guard before checkout verification
        if (selectedCheckoutPayment !== 'online' && (settings.codEnabled === false || isCodBlockedForCheckout)) {
          const globalOff = Boolean(settings.codEnabled === false || isCodDisabledGlobally);
          const distInfo = !globalOff && !isCodBlockedForCustomer ? getCheckoutDistanceCodCheck() : { distanceBlocked: isCodDisabledByDistance, codMaxDistanceKm: codDistanceLimitKm, distanceReason: codDistanceCheckoutReason };
          const distanceBlocked = Boolean(isCodDisabledByDistance || distInfo.distanceBlocked);
          applyCheckoutCodRestriction(true, codBlockedCheckoutReason, {
            globalOff,
            customerBlocked: isCodBlockedForCustomer,
            distanceBlocked,
            codMaxDistanceKm: distInfo.codMaxDistanceKm ?? codDistanceLimitKm,
            distanceReason: distInfo.distanceReason || codDistanceCheckoutReason
          });
          showToast(
            globalOff
              ? '🚫 Cash on Delivery is currently turned off by the kitchen. Switched to Online Payment — tap Place Order to pay online.'
              : (isCodBlockedForCustomer
                  ? '🚫 Cash on Delivery is disabled for your number. Switched to Online Payment — tap Place Order to pay online.'
                  : `🚫 ${(distInfo.distanceReason || codDistanceCheckoutReason || `Cash on Delivery is unavailable beyond ${distInfo.codMaxDistanceKm || codDistanceLimitKm || 3} km.`)} Switched to Online Payment — tap Place Order to pay online.`),
            'warning'
          );
          resetSubmitState();
          return;
        }

        // 2. Cart empty check
        if (cart.length === 0) {
          showToast('Your basket is empty! Add items before placing order.', 'warning');
          resetSubmitState();
          closeCheckoutModal();
          return;
        }

        // 2b. Cart Sold Out & Schedule Items Check
        const allDishes = dataService.getDishes();
        const soldOutInCart = cart.find(item => {
          const dish = allDishes.find(d => d.id === item.id || d.name === item.name);
          return dish && dish.inStock === false;
        });
        if (soldOutInCart) {
          showToast(`⏳ "${soldOutInCart.name}" will be back soon! Please remove it from your basket to place your order.`, 'warning');
          resetSubmitState();
          return;
        }

        const unavailableInCart = cart.find(item => {
          const dish = allDishes.find(d => d.id === item.id || d.name === item.name);
          if (!dish || dish.inStock === false) return false;
          const sched = getDishScheduleStatus(dish, new Date());
          return !sched.isAvailable;
        });
        if (unavailableInCart) {
          const dish = allDishes.find(d => d.id === unavailableInCart.id || d.name === unavailableInCart.name);
          const sched = dish ? getDishScheduleStatus(dish, new Date()) : null;
          const reason = (sched && sched.status === 'countdown')
            ? `serving starts at ${formatTime12h(dish.availableFrom)}`
            : (sched && sched.status === 'ended_today' ? 'serving ended for today' : 'currently outside serving hours');
          showToast(`⏳ "${unavailableInCart.name}" is ${reason}. Please remove it from your basket to place your order.`, 'warning');
          resetSubmitState();
          return;
        }

        // 3. Authenticated check
        if (!currentUser) {
          pendingCheckoutAfterAuth = true;
          closeCheckoutModalInternal();
          openAuthModal();
          resetSubmitState();
          return;
        }

        // 4. Address check
        const addresses = getCurrentAddresses();
        const selectedAddr = addresses.find(a => a.id === selectedAddressId) || addresses.find(a => a.isDefault) || addresses[0];
        if (!selectedAddr) {
          pendingCheckoutAfterAddress = true;
          closeCheckoutModalInternal();
          openAddressModal();
          showToast('📍 Please pin your delivery address to place your order.', 'warning');
          resetSubmitState();
          return;
        }

        // 4b. Mandatory Customer Contact Phone Check (10-Digit Indian Mobile: starts with 6, 7, 8, or 9)
        const customerContactPhone = (selectedAddr.phone || currentUser?.user_metadata?.phone || '').trim();
        const phoneDigits = customerContactPhone.replace(/\D/g, '').slice(-10);
        if (!customerContactPhone || !/^[6-9]\d{9}$/.test(phoneDigits)) {
          pendingCheckoutAfterAddress = true;
          closeCheckoutModalInternal();
          openAddressModal(selectedAddr.id);
          showToast('📞 Please provide a valid 10-digit Indian mobile number (starting with 6-9) so our delivery partner can reach you!', 'warning');
          resetSubmitState();
          return;
        }

        // 5. Store / Corner Delivery Radius Check (resolve live OSRM road route first so distance & fees match Google Maps)
        if (typeof dataService.resolveDeliveryAvailabilityAsync === 'function' && selectedAddr?.lat && selectedAddr?.lng) {
          try {
            await dataService.resolveDeliveryAvailabilityAsync(selectedAddr.lat, selectedAddr.lng, cart);
          } catch {}
        }
        const delivCheck = dataService.checkDeliveryAvailability(selectedAddr.lat, selectedAddr.lng, cart);
        if (!delivCheck.deliverable) {
          if (delivCheck.reason === 'unpinned' || delivCheck.distanceKm === null) {
            showToast('📍 Please pin your delivery address location on the map so our kitchen can verify delivery distance!', 'warning');
            pendingCheckoutAfterAddress = true;
            closeCheckoutModalInternal();
            openAddressModal(selectedAddr.id);
            resetSubmitState();
            return;
          }
          const originName = delivCheck.distanceOriginType === 'corner' && delivCheck.distanceOriginName
            ? delivCheck.distanceOriginName
            : 'our kitchen';
          showToast(`⚠️ Address is ${delivCheck.distanceKm} km from ${originName}, which exceeds our ${delivCheck.maxRadiusKm} km delivery limit. Please select a closer address!`, 'error');
          resetSubmitState();
          return;
        }

        // 6. Active Orders Limit Check
        const userPhone = customerContactPhone || getCurrentUserPhone();
        const userEmail = currentUser.email || '';
        const storeSettings = dataService.getSettings();
        const maxAllowed = storeSettings.maxActiveOrdersPerCustomer !== undefined ? storeSettings.maxActiveOrdersPerCustomer : 2;

        // Always sync customer orders from Supabase first so active orders cannot be bypassed by clearing localStorage or opening new tabs
        if (currentUser.id || userEmail || userPhone) {
          try {
            await dataService.syncCustomerOrdersFromSupabase(currentUser.id, userEmail, userPhone);
          } catch {}
        }
        let activeOrders = dataService.getCustomerActiveOrders(currentUser.id, userEmail, userPhone);

        if (activeOrders.length >= maxAllowed) {
          const firstOrder = activeOrders[0];
          const activeIds = activeOrders.map(o => o.id).join(', ');
          showToast(`⚠️ Active Order Limit: You already have ${activeOrders.length} orders in progress (${activeIds}). You cannot place another order until your 1st order (${firstOrder.id}) is delivered!`, 'error');
          resetSubmitState();
          closeCheckoutModal();
          renderCartOrderLimitUI(activeOrders, maxAllowed);
          openOrderModal(firstOrder.id, false);
          return;
        }

        // 6b. Prevent creating a second #QB- order while a non-terminal Cashfree payment is still verifying/recovering
        let existingPendingDraft = null;
        try {
          const rawPendingDraft = sessionStorage.getItem('savera_pending_online_order') || localStorage.getItem('savera_pending_online_order');
          if (rawPendingDraft) {
            const parsedDraft = JSON.parse(rawPendingDraft);
            if (parsedDraft && parsedDraft.cfOrderId) {
              const draftAgeMs = parsedDraft.createdAt ? (Date.now() - Number(parsedDraft.createdAt)) : 0;
              if (draftAgeMs <= 2 * 60 * 60 * 1000) {
                existingPendingDraft = { draft: parsedDraft, ageMs: draftAgeMs };
              }
            }
          }
        } catch {}

        if (activePaymentRecoveryTimer || (existingPendingDraft && existingPendingDraft.ageMs < 90000)) {
          const pendingDraft = existingPendingDraft?.draft;
          if (pendingDraft?.cfOrderId) {
            if (btnPlaceOrderFinal) {
              btnPlaceOrderFinal.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Verifying Previous Payment...';
            }
            try {
              const preVerifyResp = await fetch('/api/cashfree-create-order', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  action: 'verify_payment',
                  cfOrderId: pendingDraft.cfOrderId,
                  orderId: pendingDraft.id,
                  trackingToken: pendingDraft.trackingToken || ''
                })
              });
              const preVerifyData = await preVerifyResp.json().catch(() => null);
              if (preVerifyResp.ok && preVerifyData?.paid) {
                await finalizeVerifiedOnlineOrder(preVerifyData.order, pendingDraft, pendingDraft.id);
                resetSubmitState(false);
                return;
              }
              const preStatus = String(preVerifyData?.paymentStatus || '').toUpperCase();
              const isPreTerminal = Boolean(
                preVerifyData &&
                preVerifyData.paid === false &&
                ['USER_DROPPED', 'FAILED', 'CANCELLED', 'TERMINATED', 'EXPIRED'].includes(preStatus)
              );
              if (isPreTerminal || preVerifyData?.conflictRefundInitiated) {
                if (activePaymentRecoveryTimer) {
                  clearInterval(activePaymentRecoveryTimer);
                  activePaymentRecoveryTimer = null;
                }
                try {
                  sessionStorage.removeItem('savera_pending_online_order');
                  localStorage.removeItem('savera_pending_online_order');
                } catch {}
              } else {
                if (!activePaymentRecoveryTimer) {
                  startOnlinePaymentRecoveryPoller(
                    pendingDraft,
                    pendingDraft.id,
                    pendingDraft.cfOrderId,
                    pendingDraft.trackingToken || ''
                  );
                }
                showToast(`⏳ Still verifying your previous online payment for ${pendingDraft.id}. Please wait a moment.`, 'warning');
                resetSubmitState(false);
                return;
              }
            } catch {
              if (activePaymentRecoveryTimer) {
                showToast('⏳ Verifying your previous online payment. Please wait a few seconds before trying again.', 'warning');
                resetSubmitState(false);
                return;
              }
            }
          } else if (activePaymentRecoveryTimer) {
            showToast('⏳ Verifying your previous online payment. Please wait a few seconds before trying again.', 'warning');
            resetSubmitState(false);
            return;
          }
        }

        // 7. PLACE ORDER WITH CASH ON DELIVERY (COD)
        const existingOrders = (typeof dataService !== 'undefined' && dataService.getOrders) ? dataService.getOrders() : [];
        const existingIds = new Set(existingOrders.map(o => o && o.id));
        let randomOrderNum = Math.floor(1000 + Math.random() * 9000);
        let newOrderId = `#QB-${randomOrderNum}`;
        while (existingIds.has(newOrderId)) {
          randomOrderNum = Math.floor(1000 + Math.random() * 9000);
          newOrderId = `#QB-${randomOrderNum}`;
        }
        const pickupCode = randomOrderNum.toString();
        const itemsSummary = cart.map(i => {
          const custom = [];
          if (i.spice && i.spice !== 'Medium') custom.push(i.spice);
          if (i.sauce && i.sauce !== 'Mint Chutney') custom.push(i.sauce);
          return `${i.quantity}x ${i.name}${custom.length ? ` (${custom.join(', ')})` : ''}`;
        }).join(', ');
        const checkoutOfferBreakdown = getCartOfferBreakdown(cart, appliedPromo, settings);
        const cartSubtotal = checkoutOfferBreakdown.subtotal;
        let calculatedDiscount = Math.min(cartSubtotal, Math.max(0, Number(checkoutOfferBreakdown.discount) || 0));
        let calculatedTotal = Math.max(0, cartSubtotal - calculatedDiscount);

        let rawDeliveryFee = 0;
        if (typeof dataService !== 'undefined' && typeof dataService.calculateCartCheckoutPreview === 'function') {
          rawDeliveryFee = Math.max(0, Number(checkoutOfferBreakdown.deliveryFee) || 0);
        } else {
          const isFreeDelivEnabled = settings.freeDeliveryEnabled !== false;
          const freeDelivThreshold = (settings.freeDeliveryThreshold !== undefined && settings.freeDeliveryThreshold !== null && !isNaN(Number(settings.freeDeliveryThreshold))) ? Number(settings.freeDeliveryThreshold) : 250;
          const standardDelivFee = (settings.deliveryFeeStandard !== undefined && settings.deliveryFeeStandard !== null && !isNaN(Number(settings.deliveryFeeStandard))) ? Number(settings.deliveryFeeStandard) : 40;
          const mainPromoEval = appliedPromo ? evaluatePromoCode(appliedPromo, checkoutOfferBreakdown.mainCouponEligibleSubtotal, settings) : null;
          const promoFreeDelivery = Boolean(mainPromoEval && mainPromoEval.valid && mainPromoEval.freeDelivery && checkoutOfferBreakdown.mainCouponEligibleSubtotal > 0);
          rawDeliveryFee = ((isFreeDelivEnabled && (freeDelivThreshold === 0 || (freeDelivThreshold > 0 && cartSubtotal >= freeDelivThreshold))) || promoFreeDelivery)
            ? 0
            : Math.max(0, standardDelivFee);
        }
        const platformFee = Number(settings.platformFee || 0);
        calculatedTotal += rawDeliveryFee + platformFee;
        const totalAmount = `₹${Math.round(calculatedTotal)}`;
        const customerAddressText = selectedAddr.details || selectedAddr.fullText || `${selectedAddr.flatNo}, ${selectedAddr.area}${selectedAddr.city ? ', ' + selectedAddr.city : ''}${selectedAddr.pincode ? ' - ' + selectedAddr.pincode : ''}`;
        const fullAddressText = `${selectedAddr.tag ? `[${selectedAddr.tag}] ` : ''}${customerAddressText} [Phone: ${customerContactPhone}]`;
        const orderDistanceKm = checkoutOfferBreakdown.distanceEval?.distanceKm ?? selectedAddr.distanceKm ?? null;
        const orderBaseDeliveryFee = Math.max(0, Number(checkoutOfferBreakdown.baseDeliveryFee || 0));
        const orderExtendedDistanceFee = Math.max(0, Number(checkoutOfferBreakdown.extendedDistanceFee || 0));

        const newOrder = {
          id: newOrderId,
          pickupCode: pickupCode,
          createdAt: Date.now(),
          userId: currentUser.id || null,
          customerEmail: currentUser.email || '',
          customerName: selectedAddr.name || (currentUser.user_metadata?.full_name || currentUser.user_metadata?.name || 'Savera Paradise Customer'),
          customerPhone: customerContactPhone,
          phone: customerContactPhone,
          customer_phone: customerContactPhone,
          deliveryAddress: fullAddressText,
          lat: Number(selectedAddr.lat),
          lng: Number(selectedAddr.lng),
          appliedPromo: appliedPromo || null,
          promoCode: appliedPromo || null,
          discount: calculatedDiscount,
          deliveryFee: rawDeliveryFee,
          platformFee: platformFee,
          addressDetails: {
            tag: selectedAddr.tag,
            details: customerAddressText,
            flatNo: selectedAddr.flatNo,
            area: selectedAddr.area,
            city: selectedAddr.city,
            pincode: selectedAddr.pincode,
            phone: customerContactPhone,
            lat: Number(selectedAddr.lat),
            lng: Number(selectedAddr.lng),
            distanceKm: orderDistanceKm,
            baseDeliveryFee: orderBaseDeliveryFee,
            extendedDistanceFee: orderExtendedDistanceFee,
            ...(checkoutOfferBreakdown.distanceEval?.distanceOriginType ? { distanceOriginType: checkoutOfferBreakdown.distanceEval.distanceOriginType } : {}),
            ...(checkoutOfferBreakdown.distanceEval?.distanceOriginName ? { distanceOriginName: checkoutOfferBreakdown.distanceEval.distanceOriginName } : {}),
            kitchenPrepMinMins: computeBagPrepTimeRange(cart, dataService.getDishes(), dataService.getCornersMap(), settings).minMins,
            kitchenPrepMaxMins: computeBagPrepTimeRange(cart, dataService.getDishes(), dataService.getCornersMap(), settings).maxMins
          },
          paymentMethod: 'Cash on Delivery (COD)',
          paymentStatus: 'Cash on Delivery',
          stepIndex: 0,
          status: 'accepted',
          statusLabel: 'Accepted',
          eta: computeEstimatedDeliveryEta(
            orderDistanceKm ?? (typeof dataService.calculateDistanceToRestaurant === 'function' ? dataService.calculateDistanceToRestaurant(selectedAddr.lat, selectedAddr.lng) : null),
            settings,
            computeBagPrepTimeRange(cart, dataService.getDishes(), dataService.getCornersMap(), settings)
          ).longLabel,
          itemsSummary: itemsSummary,
          items: cart.map(i => {
            const cItems = normalizeComboItems(i.comboItems ?? i.combo_items);
            const liveDish = typeof dataService.getDishById === 'function' ? dataService.getDishById(i.id) : null;
            const cId = i.cornerId || liveDish?.cornerId || null;
            return {
              id: i.id,
              name: i.name,
              quantity: i.quantity,
              price: i.price,
              ...(cId ? { cornerId: cId } : {}),
              ...(i.spice ? { spice: i.spice } : {}),
              ...(i.sauce ? { sauce: i.sauce } : {}),
              ...(cItems.length > 0 ? { comboItems: cItems } : {})
            };
          }),
          total: totalAmount
        };

        // Retrieve Cloudflare Turnstile bot verification token only when 2+ orders are placed within 60s
        let turnstileToken = activeTurnstileToken || '';
        const requiresTurnstile = isTurnstileChallengeRequired(customerContactPhone);
        if (requiresTurnstile) {
          showTurnstileCheckoutWidget();
          if (!activeTurnstileToken && btnPlaceOrderFinal) {
            btnPlaceOrderFinal.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Securing your order...';
          }
          turnstileToken = await getTurnstileToken(3500);
          if (!turnstileToken) {
            showToast('🔒 Please complete the security verification challenge before placing your order.', 'warning');
            resetSubmitState();
            return;
          }
        }
        if (btnPlaceOrderFinal) {
          btnPlaceOrderFinal.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Submitting Order...';
        }

        // Server-side verification & anti-price tampering check via /api/checkout
        try {
          const checkoutRes = await fetch('/api/checkout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              items: cart.map(i => {
                const cItems = normalizeComboItems(i.comboItems ?? i.combo_items);
                const liveDish = typeof dataService.getDishById === 'function' ? dataService.getDishById(i.id) : null;
                const cId = i.cornerId || liveDish?.cornerId || null;
                return {
                  id: i.id,
                  name: i.name,
                  quantity: i.quantity,
                  price: i.price,
                  ...(cId ? { cornerId: cId } : {}),
                  ...(i.spice ? { spice: i.spice } : {}),
                  ...(i.sauce ? { sauce: i.sauce } : {}),
                  ...(cItems.length > 0 ? { comboItems: cItems } : {})
                };
              }),
              catalogDishes: (typeof dataService !== 'undefined' && typeof dataService.getDishes === 'function')
                ? dataService.getDishes().map(d => ({
                    id: d.id,
                    name: d.name,
                    price: d.price,
                    ...(d.time ? { time: d.time } : {}),
                    ...(d.cornerId ? { cornerId: d.cornerId } : {}),
                    ...(Array.isArray(d.comboItems) && d.comboItems.length > 0 ? { comboItems: d.comboItems } : {})
                  }))
                : [],
              promoCode: appliedPromo || null,
              appliedPromo: appliedPromo || null,
              storeSettings: settings,
              turnstileToken: turnstileToken,
              userPhone: customerContactPhone,
              userId: currentUser?.id || '',
              lat: selectedAddr ? Number(selectedAddr.lat) : null,
              lng: selectedAddr ? Number(selectedAddr.lng) : null
            })
          });
          if (checkoutRes.status === 403) {
            const checkoutErr = await checkoutRes.json().catch(() => ({}));
            if (checkoutErr.challengeRequired) {
              turnstileChallengeForced = true;
              showToast('🔒 Rapid orders detected (2+ in 1 min). Please complete the Cloudflare check above.', 'warning');
              showTurnstileCheckoutWidget();
              const widget = document.getElementById('turnstile-checkout-widget');
              if (widget) {
                widget.scrollIntoView({ behavior: 'smooth', block: 'center' });
              }
              shouldClearTurnstile = false;
              resetSubmitState(false);
              return;
            }
            showToast(checkoutErr.error || 'Bot verification failed. Automated traffic blocked.', 'error');
            shouldClearTurnstile = true;
            resetSubmitState(true);
            return;
          }
          if (checkoutRes.ok) {
            shouldClearTurnstile = true;
            const checkoutData = await checkoutRes.json();
            if (checkoutData && (typeof checkoutData.numericTotal === 'number' || typeof checkoutData.total === 'number' || typeof checkoutData.total === 'string')) {
              const rawNum = typeof checkoutData.numericTotal === 'number'
                ? checkoutData.numericTotal
                : (typeof checkoutData.total === 'number'
                    ? checkoutData.total
                    : parseFloat(String(checkoutData.total).replace(/[^0-9.]/g, '')));
              if (!Number.isNaN(rawNum)) {
                newOrder.total = `₹${Math.round(rawNum)}`;
              }
              if (typeof checkoutData.discount === 'number') {
                newOrder.discount = checkoutData.discount;
              }
              if (typeof checkoutData.deliveryFee === 'number') {
                newOrder.deliveryFee = checkoutData.deliveryFee;
              }
              if (typeof checkoutData.baseDeliveryFee === 'number' && newOrder.addressDetails) {
                newOrder.addressDetails.baseDeliveryFee = checkoutData.baseDeliveryFee;
              }
              if (typeof checkoutData.extendedDistanceFee === 'number' && newOrder.addressDetails) {
                newOrder.addressDetails.extendedDistanceFee = checkoutData.extendedDistanceFee;
              }
              if (typeof checkoutData.distanceKm === 'number' && newOrder.addressDetails) {
                newOrder.addressDetails.distanceKm = checkoutData.distanceKm;
              }
              if (checkoutData.distanceOriginType && newOrder.addressDetails) {
                newOrder.addressDetails.distanceOriginType = checkoutData.distanceOriginType;
              }
              if (checkoutData.distanceOriginName && newOrder.addressDetails) {
                newOrder.addressDetails.distanceOriginName = checkoutData.distanceOriginName;
              }
              if (typeof checkoutData.platformFee === 'number') {
                newOrder.platformFee = checkoutData.platformFee;
              }
              if (checkoutData.orderScope) newOrder.orderScope = checkoutData.orderScope;
              if (checkoutData.cornerStatuses) newOrder.cornerStatuses = checkoutData.cornerStatuses;
              if (checkoutData.pickupLocationType) newOrder.pickupLocationType = checkoutData.pickupLocationType;
              if (checkoutData.pickupCornerId) newOrder.pickupCornerId = checkoutData.pickupCornerId;
              if (checkoutData.cornerAccounting) newOrder.cornerAccounting = checkoutData.cornerAccounting;
              if (Array.isArray(checkoutData.items) && checkoutData.items.length > 0) {
                newOrder.items = checkoutData.items;
              }
              if (checkoutData.status && checkoutData.orderScope === 'outside_only') {
                newOrder.status = checkoutData.status;
              }
              if (checkoutData.eta) {
                newOrder.eta = checkoutData.eta;
              }
              if (typeof checkoutData.kitchenPrepMinMins === 'number' && newOrder.addressDetails) {
                newOrder.addressDetails.kitchenPrepMinMins = checkoutData.kitchenPrepMinMins;
                newOrder.addressDetails.kitchenPrepMaxMins = typeof checkoutData.kitchenPrepMaxMins === 'number'
                  ? checkoutData.kitchenPrepMaxMins
                  : checkoutData.kitchenPrepMinMins;
              }
              newOrder.checkoutSignature = checkoutData.signature || checkoutData.checkoutToken || '';
            }
            if (checkoutData?.codDisabledGlobal || checkoutData?.codBlocked || checkoutData?.codDisabledByDistance) {
              const globalOff = Boolean(checkoutData?.codDisabledGlobal);
              const customerBlocked = Boolean(checkoutData?.codBlocked);
              const distanceBlocked = Boolean(checkoutData?.codDisabledByDistance);
              applyCheckoutCodRestriction(true, checkoutData.codBlockedReason || '', {
                globalOff,
                customerBlocked,
                distanceBlocked,
                codMaxDistanceKm: checkoutData?.codMaxDistanceKm ?? null,
                distanceReason: checkoutData?.codDistanceReason || ''
              });
              if (selectedCheckoutPayment !== 'online') {
                showToast(
                  globalOff
                    ? '🚫 Cash on Delivery is currently turned off by the kitchen. Switched to Online Payment — tap Place Order to pay online.'
                    : (customerBlocked
                        ? '🚫 Cash on Delivery is disabled for your number. Switched to Online Payment — tap Place Order to pay online.'
                        : `🚫 ${checkoutData?.codDistanceReason || 'Cash on Delivery is unavailable at this distance.'} Switched to Online Payment — tap Place Order to pay online.`),
                  'warning'
                );
                resetSubmitState();
                return;
              }
            }
          } else {
            const checkoutErr = await checkoutRes.json().catch(() => ({}));
            showToast(`⚠️ ${checkoutErr.error || checkoutErr.message || 'Order could not be verified. Please review your cart.'}`, 'error');
            resetSubmitState();
            return;
          }
        } catch (checkoutApiErr) {
          console.warn('[Checkout] /api/checkout verification error:', checkoutApiErr);
          const isLocalhost = Boolean(
            window.location.hostname === 'localhost' ||
            window.location.hostname === '127.0.0.1' ||
            window.location.hostname.endsWith('.local')
          );
          if (!isLocalhost) {
            showToast('⚠️ Unable to verify order with security service. Please check your connection and try again.', 'error');
            resetSubmitState();
            return;
          }
        }

        // If Online Payment (Cashfree PG) is selected, create PG order & open Cashfree Checkout BEFORE finalizing order
        if (selectedCheckoutPayment === 'online') {
          const verifiedNumericTotal = parseFloat(String(newOrder.total || '0').replace(/[^0-9.]/g, '')) || Math.round(calculatedTotal);
          newOrder.paymentMethod = 'Online';
          newOrder.paymentStatus = 'Pending Payment';

          if (btnPlaceOrderFinal) {
            btnPlaceOrderFinal.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Opening Cashfree Payment...';
          }

          const CashfreeFn = await waitForCashfreeSdk(3500);
          if (!CashfreeFn) {
            showToast(
              isCodBlockedForCheckout
                ? '⚠️ Payment gateway is still loading. Please try again in a moment.'
                : '⚠️ Payment gateway is still loading. Please try again in a moment or use Cash on Delivery.',
              'error'
            );
            resetSubmitState();
            return;
          }

          try {
            sessionStorage.setItem('savera_pending_online_order', JSON.stringify(newOrder));
            localStorage.setItem('savera_pending_online_order', JSON.stringify(newOrder));
          } catch {}

          const cleanOrderNum = String(newOrder.id || newOrderId).replace(/^#+/, '');
          const returnUrl = `${window.location.origin}/?payment_return=1&order_id=${encodeURIComponent(cleanOrderNum)}&cf_order_id={order_id}`;

          const pgResp = await fetch('/api/cashfree-create-order', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              orderId: newOrder.id,
              amount: verifiedNumericTotal,
              customerPhone: customerContactPhone,
              customerName: newOrder.customerName,
              customerEmail: newOrder.customerEmail || 'customer@saveraparadise.com',
              returnUrl,
              checkoutToken: newOrder.checkoutSignature,
              order: newOrder
            })
          });

          const pgData = await pgResp.json().catch(() => ({}));
          if (!pgResp.ok || !pgData.success || !pgData.paymentSessionId) {
            try {
              sessionStorage.removeItem('savera_pending_online_order');
              localStorage.removeItem('savera_pending_online_order');
            } catch {}
            showToast(`❌ ${pgData.message || pgData.error || (isCodBlockedForCheckout ? 'Could not initialize online payment. Please try again.' : 'Could not initialize online payment. Please try again or choose COD.')}`, 'error');
            resetSubmitState();
            return;
          }

          if (pgData.orderId) newOrder.id = pgData.orderId;
          if (pgData.trackingToken) newOrder.trackingToken = pgData.trackingToken;
          newOrder.cfOrderId = pgData.cfOrderId;
          try {
            sessionStorage.setItem('savera_pending_online_order', JSON.stringify(newOrder));
            localStorage.setItem('savera_pending_online_order', JSON.stringify(newOrder));
          } catch {}

          if (pgData.trackingToken && newOrder.id) {
            try {
              const tokens = JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}');
              tokens[newOrder.id] = pgData.trackingToken;
              tokens[String(newOrder.id).replace(/^#/, '')] = pgData.trackingToken;
              localStorage.setItem('quickbite_tracking_tokens', JSON.stringify(tokens));
            } catch {}
            try {
              const myIds = JSON.parse(localStorage.getItem('quickbite_my_order_ids') || '[]');
              if (!myIds.includes(newOrder.id)) {
                myIds.push(newOrder.id);
                localStorage.setItem('quickbite_my_order_ids', JSON.stringify(myIds));
              }
            } catch {}
          }

          if (pgData.isMock) {
            const simulatePaid = typeof window.confirm === 'function'
              ? window.confirm(`[Local Sandbox Mode] Cashfree API keys are not set in .env.local.\n\nClick OK to simulate a successful ₹${verifiedNumericTotal} online payment for ${newOrder.id}, or Cancel to abort.`)
              : true;
            if (!simulatePaid) {
              try {
                sessionStorage.removeItem('savera_pending_online_order');
                localStorage.removeItem('savera_pending_online_order');
              } catch {}
              showToast('⚠️ Local simulated online payment was cancelled. Your basket is still saved.', 'warning');
              resetSubmitState(true);
              return;
            }
          } else {
            const cfMode = pgData.cashfreeMode || 'production';
            const cashfree = CashfreeFn({ mode: cfMode });
            const cfResult = await cashfree.checkout({
              paymentSessionId: pgData.paymentSessionId,
              redirectTarget: '_modal',
              mode: cfMode
            });

            if (cfResult && cfResult.error) {
              // Cashfree modal can close or return an error even after an async UPI QR/App payment succeeded.
              // Always verify with Cashfree PG before discarding the pending online order or showing cancelled.
              let recoveredPaid = false;
              let lastVerifyData = null;
              const maxVerifyTries = 3;
              for (let tryIdx = 0; tryIdx < maxVerifyTries; tryIdx++) {
                try {
                  const vRes = await fetch('/api/cashfree-create-order', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      action: 'verify_payment',
                      cfOrderId: pgData.cfOrderId,
                      orderId: newOrder.id,
                      trackingToken: pgData.trackingToken
                    })
                  });
                  const vData = await vRes.json().catch(() => null);
                  lastVerifyData = vData;
                  if (vRes.ok && vData?.paid) {
                    recoveredPaid = true;
                    await finalizeVerifiedOnlineOrder(vData.order, newOrder, newOrder.id);
                    break;
                  }
                  const txStatus = String(vData?.paymentStatus || '').toUpperCase();
                  if (['USER_DROPPED', 'FAILED', 'CANCELLED', 'TERMINATED', 'EXPIRED'].includes(txStatus)) {
                    break;
                  }
                } catch {}
                if (tryIdx < maxVerifyTries - 1) {
                  await new Promise(resolve => setTimeout(resolve, 2000));
                }
              }

              if (recoveredPaid) {
                resetSubmitState(false);
                return;
              }

              const finalTxStatus = String(lastVerifyData?.paymentStatus || '').toUpperCase();
              const isExplicitTerminalFail = Boolean(
                lastVerifyData &&
                lastVerifyData.paid === false &&
                ['USER_DROPPED', 'FAILED', 'CANCELLED', 'TERMINATED', 'EXPIRED'].includes(finalTxStatus)
              );

              if (isExplicitTerminalFail) {
                try {
                  sessionStorage.removeItem('savera_pending_online_order');
                  localStorage.removeItem('savera_pending_online_order');
                } catch {}
                showToast(`⚠️ ${cfResult.error.message || 'Payment was cancelled or could not be completed. Your basket is still saved.'}`, 'warning');
              } else {
                showToast(`⏳ ${cfResult.error.message || 'Payment window closed. If money was debited, your order will auto-confirm shortly once verified.'}`, 'info');
                startOnlinePaymentRecoveryPoller(newOrder, newOrder.id, pgData.cfOrderId, newOrder.trackingToken || '');
              }
              resetSubmitState(true);
              return;
            }

            if (cfResult && cfResult.redirect) {
              // Browser is redirecting to Cashfree/bank/UPI return URL; return_url handler will complete verification.
              isRedirectingToPayment = true;
              return;
            }
          }

          if (btnPlaceOrderFinal) {
            btnPlaceOrderFinal.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Verifying Payment...';
          }

          const verifyResp = await fetch('/api/cashfree-create-order', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'verify_payment',
              cfOrderId: pgData.cfOrderId,
              orderId: newOrder.id,
              trackingToken: newOrder.trackingToken || ''
            })
          });
          const verifyData = await verifyResp.json().catch(() => ({}));

          if (verifyResp.ok && verifyData.success && verifyData.paid) {
            await finalizeVerifiedOnlineOrder(verifyData.order, newOrder, newOrder.id);
            return;
          }

          showToast('⏳ Payment not confirmed yet. If amount was debited, your order will auto-confirm shortly.', 'warning');
          resetSubmitState(true);

          // Background recovery poller for settling payments
          startOnlinePaymentRecoveryPoller(newOrder, newOrder.id, pgData.cfOrderId, newOrder.trackingToken || '');
          return;
        }

        // Add new COD order to dataService & Supabase Cloud
        const addResult = await dataService.addOrder(newOrder);
        if (addResult && addResult.success === false) {
          if (
            addResult.code === 'COD_DISABLED_GLOBAL' ||
            addResult.code === 'COD_BLOCKED' ||
            addResult.code === 'COD_DISABLED_DISTANCE' ||
            addResult.codBlocked ||
            addResult.codDisabledGlobal ||
            addResult.codDisabledByDistance
          ) {
            const globalOff = Boolean(addResult.code === 'COD_DISABLED_GLOBAL' || addResult.codDisabledGlobal);
            const distanceBlocked = Boolean(addResult.code === 'COD_DISABLED_DISTANCE' || addResult.codDisabledByDistance);
            const fallbackMsg = globalOff
              ? 'Cash on Delivery is turned off by the kitchen. Please pay online.'
              : (distanceBlocked
                  ? 'Cash on Delivery is unavailable at this delivery distance. Please pay online.'
                  : 'Cash on Delivery is disabled for your number. Please pay online.');
            applyCheckoutCodRestriction(true, addResult.error?.message || '', {
              globalOff,
              customerBlocked: !globalOff && !distanceBlocked && Boolean(addResult.codBlocked),
              distanceBlocked,
              codMaxDistanceKm: addResult.codMaxDistanceKm ?? null,
              distanceReason: addResult.error?.message || addResult.message || ''
            });
            showToast(`🚫 ${addResult.error?.message || addResult.message || fallbackMsg}`, 'error');
            resetSubmitState();
            return;
          }
          const errMsg = addResult.error?.message || addResult.message || 'Database error';
          console.error('[Checkout]: addOrder failed:', errMsg);
          showToast(`❌ Could not submit order: ${errMsg}. Please try again.`, 'error');
          resetSubmitState();
          return;
        }

        const finalOrderId = addResult?.id || addResult?.orderId || newOrder.id || newOrderId;
        completeOrderPlacementUI({
          finalOrderId,
          finalTotal: newOrder.total || totalAmount,
          trackingToken: addResult?.trackingToken || '',
          isOnline: false
        });
      } catch (submitErr) {
        console.error('[Checkout]: Uncaught error during order placement:', submitErr);
        showToast(`❌ Order submission issue: ${submitErr?.message || 'Please check your connection and try again'}.`, 'error');
      } finally {
        if (!isRedirectingToPayment) {
          resetSubmitState(shouldClearTurnstile);
        }
      }
    });
  }

  // PWA Web App Download / Installation Buttons
  const btnDownloadApp = document.getElementById('btn-download-app');
  if (btnDownloadApp) setupAppDownloadButton(btnDownloadApp);

  const btnMobileDownloadApp = document.getElementById('btn-mobile-download-app');
  if (btnMobileDownloadApp) setupAppDownloadButton(btnMobileDownloadApp);

  if (modalCloseBtn) modalCloseBtn.addEventListener('click', closeOrderModal);
  if (btnModalDone) btnModalDone.addEventListener('click', closeOrderModal);
  if (orderModalBackdrop) {
    orderModalBackdrop.addEventListener('click', (e) => {
      if (e.target === orderModalBackdrop) closeOrderModal();
    });
  }

  const btnOrderMore = document.getElementById('btn-order-more');
  if (btnOrderMore) {
    btnOrderMore.addEventListener('click', () => {
      closeOrderModal();
      const menuSec = document.getElementById('menu-section');
      if (menuSec) menuSec.scrollIntoView({ behavior: 'smooth' });
    });
  }

  // Verify if an order belongs to the currently active customer session or account
  function isOrderBelongingToCurrentCustomer(order) {
    return dataService.isOrderForCustomer(order, currentUser?.id, currentUser?.email || '', getCurrentUserPhone());
  }

  const CUSTOMER_ALERTED_STATUSES_KEY = 'quickbite_customer_alerted_statuses';

  function getCustomerAlertedMap() {
    try {
      const raw = localStorage.getItem(CUSTOMER_ALERTED_STATUSES_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function markCustomerAlerted(orderId, status) {
    if (!orderId || !status) return;
    try {
      const map = getCustomerAlertedMap();
      map[`${orderId}_${status}`] = Date.now();
      const now = Date.now();
      const entries = Object.entries(map).filter(([, ts]) => now - Number(ts || 0) < 24 * 60 * 60 * 1000);
      localStorage.setItem(CUSTOMER_ALERTED_STATUSES_KEY, JSON.stringify(Object.fromEntries(entries.slice(-100))));
    } catch {}
  }

  function hasCustomerBeenAlerted(orderId, status) {
    if (!orderId || !status) return false;
    try {
      const map = getCustomerAlertedMap();
      return Boolean(map[`${orderId}_${status}`]);
    } catch {
      return false;
    }
  }

  // Pre-seed ALL existing orders in local cache as acknowledged on startup
  // so opening/reloading the web app NEVER replays past notifications!
  try {
    const initOrders = dataService.getOrders();
    if (Array.isArray(initOrders)) {
      initOrders.forEach(o => {
        if (o && o.id && o.status) {
          markCustomerAlerted(o.id, o.status);
        }
      });
    }
  } catch {}

  // Purge any stale order status sync payload in localStorage older than 10 minutes
  try {
    const rawSync = localStorage.getItem('quickbite_order_status_sync');
    if (rawSync) {
      const parsedSync = JSON.parse(rawSync);
      if (Date.now() - (parsedSync.timestamp || 0) > 10 * 60 * 1000) {
        localStorage.removeItem('quickbite_order_status_sync');
      }
    }
  } catch {}

  // Real-time synchronization when Admin updates orders, statuses, or settings
  function handleStorefrontOrderStatusSync(updatedData) {
    orders = dataService.getOrders();
    const norm = (id) => String(id || '').trim().replace(/^#/, '');
    const orderId = updatedData?.orderId || updatedData?.order?.id;
    const targetNorm = norm(orderId);
    const order = orders.find(o => o && norm(o.id) === targetNorm);
    const dispId = order && order.id
      ? (String(order.id).startsWith('#') ? order.id : `#${order.id}`)
      : (targetNorm ? `#${targetNorm}` : '#QB-Order');

    if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) {
      if (!activeOrderId || norm(activeOrderId) === targetNorm) {
        renderOrderTracker(order ? order.id : activeOrderId);
      }
    }

    if (modalMyOrdersBackdrop && modalMyOrdersBackdrop.classList.contains('open')) {
      renderMyOrdersList();
    }

    renderCartOrderLimitUI();
    updateLiveOrderTrackPulse();

    // 1. Account Ownership Guard: Only alert if order belongs to THIS customer!
    if (!order || !isOrderBelongingToCurrentCustomer(order)) {
      return;
    }

    // 2. 24-Hour Expiration & Stale Order Age Guard:
    // Any order older than 24 hours must NEVER trigger notifications!
    // For delivered, cancelled, or undelivered orders, anything older than 20 minutes is also considered historical.
    const orderAgeMs = order.createdAt ? (Date.now() - Number(order.createdAt)) : 0;
    const terminalEventTs = order.status === 'delivered'
      ? (order.deliveredAt || order.updatedAt || updatedData?.timestamp || order.createdAt)
      : ((order.status === 'cancelled' || order.status === 'undelivered')
        ? (order.cancelledAt || order.undeliveredAt || order.updatedAt || updatedData?.timestamp || order.createdAt)
        : (updatedData?.timestamp || order.updatedAt || order.createdAt));
    const statusTimeMs = Number(terminalEventTs || Date.now());
    const statusAgeMs = Date.now() - statusTimeMs;
    if (orderAgeMs > 24 * 60 * 60 * 1000 || ((order.status === 'delivered' || order.status === 'cancelled' || order.status === 'undelivered') && statusAgeMs > 20 * 60 * 1000)) {
      markCustomerAlerted(order.id, order.status);
      return;
    }

    // 3. Status Transition Guard: If previous status matches current status, check if payment flipped online mid-delivery
    if (updatedData?.prevStatus && updatedData.prevStatus === order.status) {
      if ((updatedData?.paymentUpdated || isOrderPaidMidDelivery(order)) && isOrderPaidOnline(order) && !hasCustomerBeenAlerted(order.id, 'paid_online')) {
        markCustomerAlerted(order.id, 'paid_online');
        playNotificationSound('accepted');
        showToast(`✅ Paid Online! Order ${dispId} updated to ₹0 due at delivery.`, 'success');
      }
      return;
    }

    // 4. Persistent Deduplication Guard: Check if this status was ALREADY alerted across any past or present session
    if (hasCustomerBeenAlerted(order.id, order.status)) {
      return;
    }

    // 5. In-Memory Rapid Burst Guard (catches simultaneous Storage + BroadcastChannel events)
    const statusAlertKey = `${order.id}-${order.status}`;
    if (!window.__orderAlertsSeen) window.__orderAlertsSeen = new Set();
    if (window.__orderAlertsSeen.has(statusAlertKey)) {
      return;
    }
    window.__orderAlertsSeen.add(statusAlertKey);
    setTimeout(() => {
      if (window.__orderAlertsSeen) window.__orderAlertsSeen.delete(statusAlertKey);
    }, 15000);

    // Permanently record as alerted in localStorage BEFORE triggering UI alert
    markCustomerAlerted(order.id, order.status);

    if (order.status !== 'delivered' && order.status !== 'cancelled') {
      updateAppBadge(1);
    }

    if (order.status === 'pending') {
      playNotificationSound('accepted');
      showToast(`⏳ Order ${order.id}: Awaiting kitchen confirmation...`, 'info');
    } else if (order.status === 'accepted') {
      playNotificationSound('accepted');
      showToast(`✅ Kitchen Update: Order ${dispId} has been accepted!`, 'info');
      sendSystemNotification({
        title: `✅ Order ${dispId} Accepted!`,
        body: `Kitchen is preparing your delicious meal!`,
        tag: `customer-accepted-${order.id}`,
        data: { orderId: order.id, url: '/' }
      });
      flashTabTitle(`✅ ACCEPTED: ${order.id}`);
    } else if (order.status === 'cooking') {
      playNotificationSound('cooking');
      showToast(`👨‍🍳 Kitchen Update: Order ${dispId} is being prepared!`, 'info');
      sendSystemNotification({
        title: `👨‍🍳 Order ${dispId} is Cooking!`,
        body: `Our chefs are frying your crispy chicken fresh!`,
        tag: `customer-cooking-${order.id}`,
        data: { orderId: order.id, url: '/' }
      });
      flashTabTitle(`👨‍🍳 COOKING: ${order.id}`);
    } else if (order.status === 'ready' || order.status === 'ready_for_pickup') {
      playNotificationSound('cooking');
      showToast(`🍱 Kitchen Update: Order ${dispId} is packed & ready for pickup / delivery!`, 'info');
      sendSystemNotification({
        title: `🍱 Order ${dispId} is Ready!`,
        body: `Your crispy feast is packed and ready for delivery partner pickup!`,
        tag: `customer-ready-${order.id}`,
        data: { orderId: order.id, url: '/' }
      });
      flashTabTitle(`🍱 READY: ${order.id}`);
    } else if (order.status === 'on_the_way') {
      playNotificationSound('on_the_way');
      showToast(`🛵 Rider Update: Order ${dispId} is out for delivery! ETA: ${order.eta}`, 'info');
      sendSystemNotification({
        title: `🛵 Order ${dispId} is on the way!`,
        body: `Your rider is on the way with your food. ETA: ${order.eta}`,
        tag: `customer-dispatched-${order.id}`,
        data: { orderId: order.id, url: '/' }
      });
      flashTabTitle(`🛵 ON THE WAY: ${order.id}`);
    } else if (order.status === 'delivered') {
      updateAppBadge(0);
      playNotificationSound('delivered');
      try {
        triggerSafeConfetti({
          particleCount: 120,
          spread: 80,
          origin: { y: 0.6 }
        });
      } catch {}
      showToast(`🎉 Delivered: Order ${dispId} has arrived! Enjoy your meal! You can now place your next order.`, 'success');
      sendSystemNotification({
        title: `🎉 Order ${dispId} Delivered!`,
        body: `Your crispy feast has arrived! Bon Appétit!`,
        tag: `customer-delivered-${order.id}`,
        data: { orderId: order.id, url: '/' }
      });
      flashTabTitle(`🎉 DELIVERED: ${order.id}`);
    } else if (order.status === 'cancelled') {
      updateAppBadge(0);
      const isCustomerCancelled = order.cancelledBy === 'customer' || order.cancellationReason === 'Cancelled by customer';
      if (isCustomerCancelled) {
        return;
      }
      playNotificationSound('cancelled');
      const isOnline = isOrderPaidOnline(order);
      const reasonSuffix = order.cancellationReason ? `: ${order.cancellationReason}` : '';
      const refundToastSuffix = isOnline ? ' (100% refund initiated — will be credited within an hour)' : '';
      showToast(`❌ Order Cancelled: Order ${dispId} was cancelled by kitchen${reasonSuffix}${refundToastSuffix}`, 'error');
      sendSystemNotification({
        title: `❌ Order ${dispId} Cancelled${isOnline ? ' • Refund Initiated' : ''}`,
        body: isOnline
          ? `Your order was cancelled by the kitchen. 100% refund initiated — will be credited to your account within an hour.`
          : `Your order was cancelled by the kitchen.${reasonSuffix}`,
        tag: `customer-cancelled-${order.id}`,
        data: { orderId: order.id, url: '/' }
      });
      flashTabTitle(`❌ CANCELLED: ${order.id}`);
    } else if (order.status === 'undelivered') {
      updateAppBadge(0);
      playNotificationSound('cancelled');
      const reasonSuffix = order.undeliveredReason || order.cancellationReason ? `: ${order.undeliveredReason || order.cancellationReason}` : '';
      showToast(`⚠️ Order Undelivered: Delivery partner waited at your doorstep but could not reach you. Parcel returned to kitchen counter${reasonSuffix}`, 'error');
      sendSystemNotification({
        title: `⚠️ Order ${dispId} Undelivered`,
        body: `Rider waited 7 mins at your door with no response. Parcel returned to Savera Paradise.`,
        tag: `customer-undelivered-${order.id}`,
        data: { orderId: order.id, url: '/' }
      });
      flashTabTitle(`⚠️ UNDELIVERED: ${order.id}`);
    }
  }

  // Cleanup previously attached listeners on HMR (prevents duplicate listeners in Vite dev server)
  if (window.__quickbite_storage_handler) {
    window.removeEventListener('storage', window.__quickbite_storage_handler);
  }
  if (window.__quickbite_data_changed_handler) {
    window.removeEventListener('quickbite_data_changed', window.__quickbite_data_changed_handler);
  }
  if (window.__quickbite_sync_channel) {
    try { window.__quickbite_sync_channel.close(); } catch {}
  }

  window.__quickbite_storage_handler = (e) => {
    if (e.key === 'quickbite_order_status_sync' && e.newValue) {
      try {
        const payload = JSON.parse(e.newValue);
        if (payload.timestamp && (Date.now() - Number(payload.timestamp) > 10 * 60 * 1000)) {
          return; // Ignore stale sync event older than 10 mins
        }
        handleStorefrontOrderStatusSync(payload);
      } catch {}
    }
    if (e.key === 'quickbite_orders' || e.key === 'quickbite_orders_sync_ping') {
      orders = dataService.getOrders();
      if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) {
        renderOrderTracker(activeOrderId);
      }
      if (modalMyOrdersBackdrop && modalMyOrdersBackdrop.classList.contains('open')) {
        renderMyOrdersList();
      }
      if (foodDetailBackdrop && foodDetailBackdrop.classList.contains('open') && activeDetailItem) {
        if (foodDetailPrice) {
          renderFoodDetailPriceHtml(activeDetailItem, dataService.getSettings());
        }
      }
      renderCartOrderLimitUI();
    updateLiveOrderTrackPulse();
      if (typeof renderRecentlyOrderedSection === 'function') renderRecentlyOrderedSection();
    }
    if (e.key === 'quickbite_settings' || e.key === 'quickbite_settings_sync') {
      updateStoreStatusUI();
      updateStoreOfferUI();
      renderCartOrderLimitUI();
      updateLiveOrderTrackPulse();
      updateHeroDeliveryDistanceBadge();
      if (typeof syncCheckoutCodGlobalState === 'function') syncCheckoutCodGlobalState();
      if (typeof updateProfileHelpSupportUI === 'function') updateProfileHelpSupportUI();
      syncStorefrontCardsWithDataService();
      renderCart();
      if (orderModalBackdrop && orderModalBackdrop.classList.contains('open') && activeOrderId) {
        renderOrderTracker(activeOrderId);
      }
      if (modalMyOrdersBackdrop && modalMyOrdersBackdrop.classList.contains('open')) {
        renderMyOrdersList();
      }
      if (foodDetailBackdrop && foodDetailBackdrop.classList.contains('open') && activeDetailItem) {
        if (foodDetailPrice) {
          renderFoodDetailPriceHtml(activeDetailItem, dataService.getSettings());
        }
      }
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
    }
    if (e.key === 'quickbite_dishes') {
      syncStorefrontCardsWithDataService();
      renderCart();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
    }
    if (e.key === 'quickbite_categories' || e.key === 'quickbite_category_images' || e.key === 'quickbite_categories_sync') {
      syncStorefrontCategories();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
    }
    if (e.key === 'quickbite_corners' || e.key === 'quickbite_corners_sync') {
      syncCornerNavigationVisibility();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
    }
    if (e.key === 'quickbite_user_addresses' || e.key === 'quickbite_addresses_sync') {
      renderProfileAddresses();
      renderCheckoutAddresses();
      if (typeof updateCartUI === 'function') updateCartUI();
      else renderCartAddresses();
    }
    if (e.key === 'quickbite_cart') {
      try {
        const raw = e.newValue || '[]';
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          cart = parsed;
          renderCart();
        }
      } catch (_) {}
    }
    if (e.key === 'quickbite_applied_promo') {
      try {
        appliedPromo = e.newValue ? String(e.newValue).trim().toUpperCase() : null;
        renderCart();
      } catch (_) {}
    }
  };
  window.addEventListener('storage', window.__quickbite_storage_handler);

  window.__quickbite_data_changed_handler = (e) => {
    if (e.detail?.type === 'orders') {
      if (e.detail?.action === 'status_updated') {
        handleStorefrontOrderStatusSync(e.detail);
      } else {
        orders = dataService.getOrders();
        if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) {
          renderOrderTracker(activeOrderId);
        }
        if (modalMyOrdersBackdrop && modalMyOrdersBackdrop.classList.contains('open')) {
          renderMyOrdersList();
        }
      }
      renderCartOrderLimitUI();
    updateLiveOrderTrackPulse();
      if (typeof renderRecentlyOrderedSection === 'function') renderRecentlyOrderedSection();
    }
    if (e.detail?.type === 'settings') {
      updateStoreStatusUI();
      updateStoreOfferUI();
      renderCartOrderLimitUI();
      updateLiveOrderTrackPulse();
      updateHeroDeliveryDistanceBadge();
      if (typeof syncCheckoutCodGlobalState === 'function') syncCheckoutCodGlobalState();
      if (typeof updateProfileHelpSupportUI === 'function') updateProfileHelpSupportUI();
      syncStorefrontCardsWithDataService();
      renderCart();
      if (orderModalBackdrop && orderModalBackdrop.classList.contains('open') && activeOrderId) {
        renderOrderTracker(activeOrderId);
      }
      if (modalMyOrdersBackdrop && modalMyOrdersBackdrop.classList.contains('open')) {
        renderMyOrdersList();
      }
      if (foodDetailBackdrop && foodDetailBackdrop.classList.contains('open') && activeDetailItem) {
        if (foodDetailPrice) {
          renderFoodDetailPriceHtml(activeDetailItem, dataService.getSettings());
        }
      }
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
    }
    if (e.detail?.type === 'dishes') {
      syncStorefrontCardsWithDataService();
      renderCart();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
    }
    if (e.detail?.type === 'categories') {
      syncStorefrontCategories();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
    }
    if (e.detail?.type === 'corners') {
      syncCornerNavigationVisibility();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
    }
    if (e.detail?.type === 'addresses') {
      renderProfileAddresses();
      renderCheckoutAddresses();
      if (typeof updateCartUI === 'function') updateCartUI();
      else renderCartAddresses();
    }
  };
  window.addEventListener('quickbite_data_changed', window.__quickbite_data_changed_handler);

// Cross-tab synchronization handled via DataService quickbite_data_changed and storage listeners

  // Auto-refresh categories and dishes when user switches back to this tab from admin
  window.addEventListener('focus', () => {
    try {
      syncCornerNavigationVisibility();
      syncStorefrontCategories();
      syncStorefrontCardsWithDataService();
      if (cornersModalBackdrop && cornersModalBackdrop.classList.contains('open')) {
        renderCornersModal();
      }
      if (cornerPageView && cornerPageView.classList.contains('open')) {
        renderCornerPage();
      }
      if (typeof updateProfileHelpSupportUI === 'function') updateProfileHelpSupportUI();
    } catch {}
  });

  // ==========================================
  // TOAST NOTIFICATION ENGINE (Samsung One UI Top Floating Pill)
  // ==========================================
  function showToast(message, type = 'info', opts = {}) {
    const customDuration = typeof opts === 'number' ? opts : (opts && opts.duration ? opts.duration : 3800);
    return showSamsungToast(message, type, {
      container: toastContainer,
      appName: 'Savera Paradise',
      duration: customDuration,
      ...(typeof opts === 'object' ? opts : {})
    });
  }
  window.showToast = showToast;

  // ==========================================
  // GOOGLE & SUPABASE AUTHENTICATION ENGINE
  // ==========================================
  // SUPABASE AUTH & USER PROFILE
  // ==========================================
  const authModalBackdrop = document.getElementById('auth-modal-backdrop');
  const authModalClose = document.getElementById('auth-modal-close');
  const authGuestView = document.getElementById('auth-guest-view');
  const authLoggedInView = document.getElementById('auth-logged-in-view');
  const authModalAvatar = document.getElementById('auth-modal-avatar');
  const authModalUserName = document.getElementById('auth-modal-user-name');
  const authModalUserEmail = document.getElementById('auth-modal-user-email');
  const authModalUserPhone = document.getElementById('auth-modal-user-phone');
  const btnModalSignOut = document.getElementById('btn-modal-sign-out');
  const btnOpenDeleteAccount = document.getElementById('btn-open-delete-account');
  const deleteAccountModalBackdrop = document.getElementById('delete-account-modal-backdrop');
  const deleteAccountModalCard = document.getElementById('delete-account-modal-card');
  const deleteAccountModalClose = document.getElementById('delete-account-modal-close');
  const deleteAccountConfirmCheckbox = document.getElementById('delete-account-confirm-checkbox');
  const deleteAccountModalError = document.getElementById('delete-account-modal-error');
  const btnCancelDeleteAccount = document.getElementById('btn-cancel-delete-account');
  const btnConfirmDeleteAccount = document.getElementById('btn-confirm-delete-account');
  let isDeletingAccount = false;
  const btnGoogleSignin = document.getElementById('btn-google-signin');
  const btnGuestContinue = document.getElementById('btn-guest-continue');
  const authQuickNameForm = document.getElementById('auth-quick-name-form');
  const authInputName = document.getElementById('auth-input-name');
  const authInputPhone = document.getElementById('auth-input-phone');
  const btnLogin = document.getElementById('btn-login');
  const mobileLoginBtns = document.querySelectorAll('.mobile-login-btn');
  const userProfileMenu = document.getElementById('user-profile-menu');
  const btnUserProfile = document.getElementById('btn-user-profile');
  const userDropdownCard = document.getElementById('user-dropdown-card');
  const userAvatarImg = document.getElementById('user-avatar-img');
  const userAvatarLetter = document.getElementById('user-avatar-letter');
  const userDropAvatarImg = document.getElementById('user-drop-avatar-img');
  const userDropAvatarLetter = document.getElementById('user-drop-avatar-letter');
  const circleAvatarImg = document.getElementById('circle-avatar-img');
  const circleAvatarLetter = document.getElementById('circle-avatar-letter');
  const authModalLetter = document.getElementById('auth-modal-letter');
  const userNameText = document.getElementById('user-name-text');
  const userDropName = document.getElementById('user-drop-name');
  const userDropEmail = document.getElementById('user-drop-email');
  const btnSignOut = document.getElementById('btn-sign-out');
  const userGreetingTitle = document.getElementById('user-greeting-title');
  const userGreetingAvatarImg = document.getElementById('user-greeting-avatar-img');
  const userGreetingAvatarFallback = document.getElementById('user-greeting-avatar-fallback');
  const userGreetingWrap = document.querySelector('.user-greeting-wrap');
  const userAvatarStack = document.querySelector('.user-avatar-stack');

  // ==========================================
  // DELIVERY ADDRESS & MAP PINNING DOM ELEMENTS
  // ==========================================
  const modalAddressBackdrop = document.getElementById('modal-address-backdrop');
  const modalAddressCard = document.getElementById('modal-address-card');
  const modalAddressClose = document.getElementById('modal-address-close');
  const btnDetectGps = document.getElementById('btn-detect-gps');
  const btnDetectGpsText = document.getElementById('btn-detect-gps-text');
  const modalMapDistanceBadge = document.getElementById('modal-map-distance-badge');
  const modalDistanceDot = document.getElementById('modal-distance-dot');
  const modalDistanceText = document.getElementById('modal-distance-text');
  const formDeliveryAddress = document.getElementById('form-delivery-address');
  const addrInputLat = document.getElementById('addr-input-lat');
  const addrInputLng = document.getElementById('addr-input-lng');
  const addrInputTag = document.getElementById('addr-input-tag');
  const addrInputName = document.getElementById('addr-input-name');
  const addrInputPhone = document.getElementById('addr-input-phone');
  const addrInputFlat = document.getElementById('addr-input-flat');
  const addrInputArea = document.getElementById('addr-input-area');
  const addrInputCity = document.getElementById('addr-input-city');
  const addrInputPincode = document.getElementById('addr-input-pincode');
  const addrInputDefault = document.getElementById('addr-input-default');
  const addrTagPills = document.querySelectorAll('.addr-tag-pill');
  const addrInputDetails = document.getElementById('addr-input-details');
  const addrAutofillBadge = document.getElementById('addr-autofill-badge');
  const addrFieldHint = document.getElementById('addr-field-hint');

  if (addrInputDetails) {
    addrInputDetails.addEventListener('input', () => {
      if (addrAutofillBadge) {
        addrAutofillBadge.className = 'addr-autofill-badge edited';
        addrAutofillBadge.innerHTML = '<i class="fa-solid fa-pen-to-square"></i> Custom Address';
      }
    });
  }

  // Cart Delivery Section Elements
  const cartDeliverySection = document.getElementById('cart-delivery-section');
  const btnCartAddAddr = document.getElementById('btn-cart-add-addr');
  const cartAddrAuthPrompt = document.getElementById('cart-addr-auth-prompt');
  const btnCartPromptSignin = document.getElementById('btn-cart-prompt-signin');
  const cartAddrEmptyPrompt = document.getElementById('cart-addr-empty-prompt');
  const btnCartAddFirstAddr = document.getElementById('btn-cart-add-first-addr');
  const cartAddressesList = document.getElementById('cart-addresses-list');
  const cartAddressDistancePill = document.getElementById('cart-address-distance-pill');
  const cartDistDot = document.getElementById('cart-dist-dot');
  const cartDistText = document.getElementById('cart-dist-text');

  // Profile Addresses Elements
  const profileAddressesList = document.getElementById('profile-addresses-list');
  const btnProfileAddAddr = document.getElementById('btn-profile-add-addr');
  const dropLinkAddresses = document.getElementById('drop-link-addresses');
  const mobileNavAddresses = document.getElementById('mobile-nav-addresses');

  // Address and Map state
  let addressMap = null;
  let addressMarker = null;
  let currentAddressCoords = { lat: RESTAURANT_COORDINATES.lat, lng: RESTAURANT_COORDINATES.lng };
  // selectedAddressId is initialized in top-level state above so getCurrentUserPhone() never hits TDZ
  let pendingCheckoutAfterAuth = false;
  let pendingCheckoutAfterAddress = false;
  let activeEditingAddressId = null;
  let hasPinnedLocation = false; // Strictly tracks whether user has pinned on the map
  let hasDetectedLocation = false;
  let gpsWatchId = null;
  let bestGpsAccuracy = Infinity;
  let bestGpsCoords = null;
  let gpsSampleCount = 0;
  let gpsRefineTimeout = null;
  let accuracyCircle = null;
  let detectedAddressDetails = {
    flatNo: 'Pinned Doorstep',
    area: 'Ramanagara',
    city: 'Ramanagara',
    pincode: '',
    fullText: ''
  };

  function pulseDetectButton() {
    if (btnDetectGps) {
      btnDetectGps.classList.remove('btn-pulse-prompt');
      void btnDetectGps.offsetWidth;
      btnDetectGps.classList.add('btn-pulse-prompt');
      btnDetectGps.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function updateAccuracyCircle(lat, lng, accuracyMeters) {
    if (!addressMap) return;
    const rad = Math.max(accuracyMeters || 15, 6);
    if (!accuracyCircle) {
      accuracyCircle = L.circle([lat, lng], {
        radius: rad,
        color: '#FF5A26',
        weight: 1.5,
        opacity: 0.8,
        fillColor: '#FF5A26',
        fillOpacity: 0.12,
        dashArray: '4, 4'
      }).addTo(addressMap);
    } else {
      accuracyCircle.setLatLng([lat, lng]);
      accuracyCircle.setRadius(rad);
    }
  }

  function setDetectBtnRefinedUI(accuracy = null) {
    if (btnDetectGps) {
      btnDetectGps.classList.remove('detecting', 'btn-pulse-prompt');
      btnDetectGps.classList.add('refine');
      btnDetectGps.disabled = false;
    }
    const accStr = (accuracy && accuracy < 999) ? ` (±${accuracy}m)` : '';
    if (btnDetectGpsText) {
      btnDetectGpsText.innerHTML = `<i class="fa-solid fa-bullseye"></i> <strong>Tap to Refine Closer${accStr}</strong>`;
    }
    const helperTag = document.querySelector('.map-drag-helper-tag');
    if (helperTag) {
      helperTag.innerHTML = '<i class="fa-solid fa-arrows-up-down-left-right"></i> Drag pin or tap map to place directly on your doorstep / gate';
    }
  }

  function setDetectBtnSuccessUI() {
    setDetectBtnRefinedUI();
  }

  // Helper to update the live auto-detected address card in the modal
  function updateDetectedAddressUI(lat, lng, fullText = null, isReverseLoading = false) {
    const autoCard = document.getElementById('auto-detected-address-card');
    const autoTitle = document.getElementById('detected-addr-header-title');
    const autoDisplay = document.getElementById('detected-address-display');
    const autoSub = document.getElementById('detected-addr-sub');

    // Swiggy-Style Elements
    const swiggySheetAreaTitle = document.getElementById('swiggy-sheet-area-title');
    const swiggySheetFullAddr = document.getElementById('swiggy-sheet-full-addr');
    const swiggyCardLocalityText = document.getElementById('swiggy-card-locality-text');
    const swiggyDetailsTopbarTitle = document.getElementById('swiggy-details-topbar-title');

    if (!hasPinnedLocation && !hasDetectedLocation) {
      if (swiggySheetAreaTitle) {
        swiggySheetAreaTitle.textContent = 'Pin your location';
      }
      if (swiggySheetFullAddr) {
        swiggySheetFullAddr.textContent = 'Tap the map or drag the pin to your exact delivery doorstep';
      }
      if (swiggyCardLocalityText) {
        swiggyCardLocalityText.textContent = 'Pin location on map to proceed';
      }
      if (autoCard) autoCard.classList.add('unpinned');
      if (autoTitle) autoTitle.innerHTML = '<i class="fa-solid fa-location-crosshairs"></i> Compulsory Step 1: Detect Location';
      if (autoDisplay) autoDisplay.textContent = 'Please tap the map or press "Current location" first.';
      if (autoSub) autoSub.innerHTML = '<i class="fa-solid fa-circle-info"></i> Pinning and address will activate once location is detected.';
      return;
    }

    const areaName = (detectedAddressDetails.area || '').split(',')[0].trim() || 'Current Location';
    const resolvedText = fullText || detectedAddressDetails.fullText || `Pinned Doorstep (${lat.toFixed(5)}, ${lng.toFixed(5)})`;

    if (swiggySheetAreaTitle) {
      swiggySheetAreaTitle.textContent = isReverseLoading ? 'Detecting area...' : (areaName || 'Pinned Area');
    }
    if (swiggySheetFullAddr) {
      swiggySheetFullAddr.textContent = isReverseLoading ? 'Resolving street & locality...' : resolvedText;
    }
    if (swiggyCardLocalityText) {
      swiggyCardLocalityText.textContent = resolvedText;
    }
    if (swiggyDetailsTopbarTitle) {
      swiggyDetailsTopbarTitle.textContent = areaName || 'Location Details';
    }

    if (autoCard) autoCard.classList.remove('unpinned');
    if (isReverseLoading) {
      if (autoTitle) autoTitle.innerHTML = '<i class="fa-solid fa-location-dot"></i> Pinned Location (Fetching Address...):';
      if (autoDisplay) autoDisplay.textContent = `Resolving address for pin at ${lat.toFixed(5)}, ${lng.toFixed(5)}...`;
      if (addrAutofillBadge) {
        addrAutofillBadge.className = 'addr-autofill-badge';
        addrAutofillBadge.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Resolving Address...';
      }
    } else {
      if (autoTitle) autoTitle.innerHTML = '<i class="fa-solid fa-circle-check"></i> Exact Doorstep Location Pinned:';
      if (autoDisplay) autoDisplay.textContent = resolvedText;
      if (autoSub) autoSub.innerHTML = `<i class="fa-solid fa-route"></i> Coordinates: ${lat.toFixed(5)}, ${lng.toFixed(5)} • Address auto-filled`;
      if (addrInputDetails) {
        addrInputDetails.value = resolvedText;
      }
      if (addrAutofillBadge) {
        addrAutofillBadge.className = 'addr-autofill-badge autofilled';
        addrAutofillBadge.innerHTML = '<i class="fa-solid fa-circle-check"></i> Auto-Filled from Pin';
      }
      if (addrFieldHint) {
        addrFieldHint.innerHTML = '<i class="fa-solid fa-circle-check" style="color:#15803D;"></i> Address auto-filled from map pin. You can edit or add flat/floor details above.';
      }
    }
  }

  function fallbackDetectedAddress(lat, lng) {
    detectedAddressDetails = {
      flatNo: 'Pinned Doorstep',
      area: 'Ramanagara',
      city: 'Ramanagara',
      pincode: '',
      fullText: `Pinned Doorstep (${(Number(lat) || 0).toFixed(5)}, ${(Number(lng) || 0).toFixed(5)})`
    };
    if (addrInputFlat) addrInputFlat.value = detectedAddressDetails.flatNo;
    if (addrInputArea) addrInputArea.value = detectedAddressDetails.area;
    if (addrInputCity) addrInputCity.value = detectedAddressDetails.city;
    if (addrInputPincode) addrInputPincode.value = detectedAddressDetails.pincode;
    updateDetectedAddressUI(lat, lng, detectedAddressDetails.fullText, false);
  }

  // Custom Animated Map Pin Icon for Leaflet fallback
  const customPinIcon = L.divIcon({
    className: 'custom-delivery-pin',
    html: '<div class="delivery-pin-marker"><div class="pin-pulse"></div><div class="pin-icon">📍</div></div>',
    iconSize: [42, 42],
    iconAnchor: [21, 38]
  });

  function isGoogleMapsAvailable() {
    return typeof window.google !== 'undefined' && typeof window.google.maps !== 'undefined';
  }

  // Parse Google Address Components into Area, City, and Pincode
  function parseGoogleAddressComponents(components) {
    if (!Array.isArray(components)) return;

    let sublocality = '';
    let route = '';
    let locality = '';
    let postalCode = '';

    components.forEach(c => {
      const types = c.types || [];
      if (types.includes('sublocality_level_1') || types.includes('sublocality') || types.includes('neighborhood')) {
        if (!sublocality) sublocality = c.long_name;
      } else if (types.includes('route') || types.includes('premise') || types.includes('street_address')) {
        if (!route) route = c.long_name;
      } else if (types.includes('locality') || types.includes('administrative_area_level_2')) {
        if (!locality) locality = c.long_name;
      } else if (types.includes('postal_code')) {
        postalCode = c.long_name;
      }
    });

    const areaText = [route, sublocality].filter(Boolean).join(', ') || sublocality || route;

    detectedAddressDetails = {
      flatNo: 'Pinned Doorstep',
      area: areaText || 'Ramanagara',
      city: locality || 'Ramanagara',
      pincode: postalCode || '',
      fullText: [areaText, locality, postalCode].filter(Boolean).join(', ')
    };

    if (addrInputFlat) addrInputFlat.value = detectedAddressDetails.flatNo;
    if (addrInputArea) addrInputArea.value = detectedAddressDetails.area;
    if (addrInputCity) addrInputCity.value = detectedAddressDetails.city;
    if (addrInputPincode) addrInputPincode.value = detectedAddressDetails.pincode;
    updateDetectedAddressUI(currentAddressCoords.lat, currentAddressCoords.lng, detectedAddressDetails.fullText, false);
  }

  async function fetchOsmNominatim(lat, lng, seq = null, signal = null) {
    if (seq !== null && seq !== reverseGeocodeSeq) return;
    if (signal && signal.aborted) return;
    // 0. Primary: Secure Serverless Ola Maps Proxy (Keeps API key 100% hidden on server)
    try {
      let olaData = null;
      try {
        const proxyRes = await fetch(`/api/ola-maps?action=reverse&lat=${lat}&lng=${lng}`, {
          headers: { 'Accept': 'application/json' },
          signal: signal || ((typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(6000) : undefined)
        });
        if (proxyRes.ok) {
          olaData = await proxyRes.json();
        }
      } catch {}

      if (seq !== null && seq !== reverseGeocodeSeq) return;
      if (signal && signal.aborted) return;

      if (olaData && olaData.status === 'ok' && Array.isArray(olaData.results) && olaData.results.length > 0) {
        const top = olaData.results[0];
        const comps = top.address_components || [];

        let locality = '';
        let district = '';
        let sublocality = '';
        let neighborhood = '';
        let postalCode = '';
        let streetAddress = '';

        comps.forEach(c => {
          const types = c.types || [];
          if (types.includes('postal_code')) postalCode = c.long_name || c.short_name || '';
          else if (types.includes('neighborhood')) neighborhood = c.long_name || '';
          else if (types.includes('sublocality') || types.includes('sublocality_level_1')) sublocality = c.long_name || '';
          else if (types.includes('locality')) locality = c.long_name || '';
          else if (types.includes('administrative_area_level_2')) district = c.long_name || '';
          else if (types.includes('street_address') || types.includes('route')) streetAddress = c.long_name || '';
        });

        const premiseName = (top.name && top.name !== locality && top.name !== district) ? top.name : '';
        const areaParts = [streetAddress, neighborhood, sublocality].filter(Boolean);
        const areaText = areaParts.length > 0 ? [...new Set(areaParts)].join(', ') : (neighborhood || sublocality || 'Doorstep Area');
        const cityText = locality || district || 'Ramanagara';

        let fullFormatted = top.formatted_address || [premiseName, areaText, cityText, postalCode].filter(Boolean).join(', ');
        fullFormatted = fullFormatted.replace(/, India$/i, '').trim();

        detectedAddressDetails = {
          flatNo: premiseName || 'Pinned Doorstep',
          area: areaText,
          city: cityText,
          pincode: postalCode,
          fullText: fullFormatted
        };

        if (addrInputFlat) addrInputFlat.value = detectedAddressDetails.flatNo;
        if (addrInputArea) addrInputArea.value = detectedAddressDetails.area;
        if (addrInputCity) addrInputCity.value = detectedAddressDetails.city;
        if (addrInputPincode) addrInputPincode.value = detectedAddressDetails.pincode;

        updateDetectedAddressUI(lat, lng, detectedAddressDetails.fullText, false);
        return;
      }
    } catch (olaErr) {
      console.warn('Ola Maps reverse geocoding fallback:', olaErr);
    }
    try {
      // 1. Primary: OpenStreetMap Nominatim (high precision: house number, building, road, suburb)
      try {
        const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`, {
          headers: { 'Accept-Language': 'en' }
        });
        if (res.ok) {
          const data = await res.json();
          if (data && data.address) {
            const addr = data.address;
            const houseNo = addr.house_number || addr.building || '';
            const road = addr.road || addr.residential || addr.street || '';
            const suburb = addr.suburb || addr.neighbourhood || addr.quarter || addr.subdistrict || '';
            const city = addr.city || addr.town || addr.municipality || addr.village || addr.county || 'Ramanagara';
            const pincode = addr.postcode || '';

            const areaParts = [houseNo, road, suburb].filter(Boolean);
            const areaText = areaParts.length > 0 ? areaParts.join(', ') : (suburb || road || 'Doorstep Area');

            detectedAddressDetails = {
              flatNo: houseNo ? `House #${houseNo}` : 'Pinned Doorstep',
              area: areaText,
              city: city,
              pincode: pincode,
              fullText: [areaText, city, pincode].filter(Boolean).join(', ')
            };

            if (addrInputFlat) addrInputFlat.value = detectedAddressDetails.flatNo;
            if (addrInputArea) addrInputArea.value = detectedAddressDetails.area;
            if (addrInputCity) addrInputCity.value = detectedAddressDetails.city;
            if (addrInputPincode) addrInputPincode.value = detectedAddressDetails.pincode;

            updateDetectedAddressUI(lat, lng, detectedAddressDetails.fullText, false);
            return;
          }
        }
      } catch (_) {}

      // 2. Secondary fallback: BigDataCloud free client reverse geocoding
      const bdcRes = await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lng}&localityLanguage=en`);
      if (bdcRes.ok) {
        const bdcData = await bdcRes.json();
        if (bdcData) {
          const locality = bdcData.locality || bdcData.principalSubdivision || '';
          const city = bdcData.city || bdcData.locality || 'Ramanagara';
          const pincode = bdcData.postcode || '';
          const full = [locality, city, pincode].filter(Boolean).join(', ');
          if (full) {
            detectedAddressDetails = {
              flatNo: 'Pinned Doorstep',
              area: locality || 'Doorstep Area',
              city: city,
              pincode: pincode,
              fullText: full
            };
            if (addrInputFlat) addrInputFlat.value = detectedAddressDetails.flatNo;
            if (addrInputArea) addrInputArea.value = detectedAddressDetails.area;
            if (addrInputCity) addrInputCity.value = detectedAddressDetails.city;
            if (addrInputPincode) addrInputPincode.value = detectedAddressDetails.pincode;
            updateDetectedAddressUI(lat, lng, detectedAddressDetails.fullText, false);
            return;
          }
        }
      }
      fallbackDetectedAddress(lat, lng);
    } catch (e) {
      fallbackDetectedAddress(lat, lng);
    }
  }

  // Reverse Geocoding helper using OpenStreetMap Nominatim
  let reverseGeocodeTimer = null;
  let reverseGeocodeSeq = 0;
  let reverseGeocodeAbort = null;
  let modalRoadRouteTimer = null;
  let modalRoadRouteSeq = 0;

  function renderModalMapDistanceBadge(check) {
    if (!modalMapDistanceBadge || !modalDistanceText || !modalDistanceDot) return;
    modalMapDistanceBadge.style.display = 'flex';
    if (hasPinnedLocation) {
      const originLabel = check.distanceOriginName || (check.distanceOriginType === 'corner' ? 'corner' : 'kitchen');
      if (check.deliverable) {
        modalDistanceDot.className = 'distance-dot in-zone';
        const extNote = check.extendedDistanceFee > 0 ? ` (+₹${Math.round(check.extendedDistanceFee)} ext. fee)` : '';
        const codNote = check.codDisabledByDistance ? ` • Online Pay only (>${check.codMaxDistanceKm} km)` : '';
        modalDistanceText.innerHTML = `<strong>${check.distanceKm} km</strong> from <span class="dist-origin-name"></span> • Within delivery zone${extNote}${codNote}`;
      } else {
        modalDistanceDot.className = 'distance-dot out-zone';
        modalDistanceText.innerHTML = `<strong>${check.distanceKm} km</strong> from <span class="dist-origin-name"></span> • Outside ${check.maxRadiusKm} km zone`;
      }
      const originSpan = modalDistanceText.querySelector('.dist-origin-name');
      if (originSpan) originSpan.textContent = originLabel;
    } else {
      modalDistanceDot.className = 'distance-dot out-zone';
      modalDistanceText.innerHTML = `<strong>Compulsory:</strong> Please pin your location on map`;
    }
  }

  function reverseGeocode(lat, lng) {
    if (reverseGeocodeTimer) clearTimeout(reverseGeocodeTimer);
    if (reverseGeocodeAbort) {
      try { reverseGeocodeAbort.abort(); } catch {}
    }
    const currentSeq = ++reverseGeocodeSeq;
    const abortController = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    reverseGeocodeAbort = abortController;

    reverseGeocodeTimer = setTimeout(async () => {
      await fetchOsmNominatim(lat, lng, currentSeq, abortController?.signal);
    }, 350);
  }

  // Update Map Position, Pin Marker & Distance Badge
  function updateMapLocation(lat, lng, doReverseGeocode = true, isUserPin = true) {
    if (isUserPin) {
      hasPinnedLocation = true;
    }
    currentAddressCoords = { lat, lng };
    if (addrInputLat) addrInputLat.value = lat.toFixed(6);
    if (addrInputLng) addrInputLng.value = lng.toFixed(6);

    if (addressMarker) {
      addressMarker.setLatLng([lat, lng]);
    }

    const cartSnapshot = cart.length > 0 ? cart : null;
    const check = dataService.checkDeliveryAvailability(lat, lng, cartSnapshot);
    renderModalMapDistanceBadge(check);

    if (modalRoadRouteTimer) clearTimeout(modalRoadRouteTimer);
    if (hasPinnedLocation && typeof dataService.resolveDeliveryAvailabilityAsync === 'function') {
      const routeSeq = ++modalRoadRouteSeq;
      const runLiveRoute = async () => {
        try {
          const liveCheck = await dataService.resolveDeliveryAvailabilityAsync(lat, lng, cart.length > 0 ? cart : null);
          if (routeSeq !== modalRoadRouteSeq) return;
          if (Math.abs(Number(currentAddressCoords.lat) - lat) < 0.0001 && Math.abs(Number(currentAddressCoords.lng) - lng) < 0.0001) {
            renderModalMapDistanceBadge(liveCheck);
          }
        } catch {}
      };
      const isAlreadyCached = typeof getCachedRoadRoute === 'function' &&
        Boolean(getCachedRoadRoute(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, lat, lng));
      if (isAlreadyCached) {
        runLiveRoute();
      } else {
        modalRoadRouteTimer = setTimeout(runLiveRoute, 180);
      }
    }

    if (hasPinnedLocation) {
      updateDetectedAddressUI(lat, lng, null, true);
    } else {
      updateDetectedAddressUI(lat, lng, null, false);
    }

    if (doReverseGeocode && hasPinnedLocation) {
      detectedAddressDetails = {
        flatNo: 'Pinned Doorstep',
        area: 'Ramanagara',
        city: 'Ramanagara',
        pincode: '',
        fullText: `Pinned Doorstep (${lat.toFixed(5)}, ${lng.toFixed(5)})`
      };
      reverseGeocode(lat, lng);
    }
  }

  let currentLayerType = 'street';
  let streetLayer = null;
  let satelliteLayer = null;
  let searchDebounceTimer = null;

  function initLeafletMap(mapContainer, lat, lng) {
    if (!addressMap) {
      addressMap = L.map('address-leaflet-map', {
        zoomControl: true,
        attributionControl: false
      }).setView([lat, lng], 16);

      // 1. Street Map: Google Maps Roadmap
      streetLayer = L.tileLayer('https://{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}&hl=en&gl=IN', {
        subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
        maxZoom: 20,
        maxNativeZoom: 19,
        keepBuffer: 6,
        attribution: '&copy; Google Maps'
      });
      streetLayer.on('tileerror', (err) => {
        if (err.tile && !err.tile.dataset.retried) {
          err.tile.dataset.retried = 'true';
          const { x, y, z } = err.coords;
          const sub = ['mt0', 'mt1', 'mt2', 'mt3'][(x + y) % 4];
          err.tile.src = `https://${sub}.google.com/vt/lyrs=m&x=${x}&y=${y}&z=${z}&hl=en&gl=IN`;
        }
      });

      // 2. Google Satellite Hybrid: High-definition aerial photography with road & locality overlays
      satelliteLayer = L.tileLayer('https://{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}&hl=en&gl=IN', {
        subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
        maxZoom: 20,
        maxNativeZoom: 19,
        keepBuffer: 4,
        attribution: '&copy; Google Maps'
      });
      satelliteLayer.on('tileerror', (err) => {
        if (err.tile && !err.tile.dataset.retried) {
          err.tile.dataset.retried = 'true';
          const { x, y, z } = err.coords;
          const sub = ['mt0', 'mt1', 'mt2', 'mt3'][(x + y) % 4];
          err.tile.src = `https://${sub}.google.com/vt/lyrs=y&x=${x}&y=${y}&z=${z}&hl=en&gl=IN`;
        }
      });

      // Default active layer: Street
      streetLayer.addTo(addressMap);

      addressMarker = L.marker([lat, lng], {
        icon: customPinIcon,
        draggable: true
      }).addTo(addressMap);

      addressMarker.on('dragend', () => {
        hasDetectedLocation = true;
        hasPinnedLocation = true;
        const pos = addressMarker.getLatLng();
        setDetectBtnRefinedUI();
        if (accuracyCircle) {
          accuracyCircle.setLatLng(pos);
          accuracyCircle.setRadius(8);
        }
        updateMapLocation(pos.lat, pos.lng, true, true);
      });

      addressMap.on('click', (e) => {
        hasDetectedLocation = true;
        hasPinnedLocation = true;
        setDetectBtnRefinedUI();
        if (addressMarker) {
          addressMarker.setLatLng(e.latlng);
        }
        if (accuracyCircle) {
          accuracyCircle.setLatLng(e.latlng);
          accuracyCircle.setRadius(8);
        }
        updateMapLocation(e.latlng.lat, e.latlng.lng, true, true);
      });

      // Synchronize marker to center of map when user pans canvas (dragend only, not zoom)
      addressMap.on('dragend', () => {
        if (addressMap && addressMarker) {
          const center = addressMap.getCenter();
          const markerPos = addressMarker.getLatLng();
          const dist = Math.abs(center.lat - markerPos.lat) + Math.abs(center.lng - markerPos.lng);
          if (dist > 0.00005) {
            hasDetectedLocation = true;
            hasPinnedLocation = true;
            setDetectBtnRefinedUI();
            addressMarker.setLatLng(center);
            if (accuracyCircle) {
              accuracyCircle.setLatLng(center);
              accuracyCircle.setRadius(8);
            }
            updateMapLocation(center.lat, center.lng, true, true);
          }
        }
      });

      // Setup layer switch buttons [ Street | Satellite HD ]
      const btnStreet = document.getElementById('btn-layer-street');
      const btnSat = document.getElementById('btn-layer-sat');

      if (btnStreet && btnSat) {
        btnStreet.addEventListener('click', (e) => {
          e.stopPropagation();
          if (currentLayerType === 'street') return;
          currentLayerType = 'street';
          btnStreet.classList.add('active');
          btnSat.classList.remove('active');
          if (addressMap.hasLayer(satelliteLayer)) {
            addressMap.removeLayer(satelliteLayer);
          }
          streetLayer.addTo(addressMap);
        });

        btnSat.addEventListener('click', (e) => {
          e.stopPropagation();
          if (currentLayerType === 'satellite') return;
          currentLayerType = 'satellite';
          btnSat.classList.add('active');
          btnStreet.classList.remove('active');
          if (addressMap.hasLayer(streetLayer)) {
            addressMap.removeLayer(streetLayer);
          }
          satelliteLayer.addTo(addressMap);
        });
      }

      // Setup live autocomplete address search
      setupAddressSearch();
    } else {
      addressMap.setView([lat, lng], 16);
      if (addressMarker) {
        addressMarker.setLatLng([lat, lng]);
      }
    }

    setTimeout(() => {
      if (addressMap) {
        addressMap.invalidateSize();
      }
    }, 250);
  }

  function setupAddressSearch() {
    const searchInput = document.getElementById('map-address-search-input');
    const suggestionsBox = document.getElementById('map-search-suggestions');
    if (!searchInput || !suggestionsBox) return;

    searchInput.addEventListener('input', () => {
      const query = searchInput.value.trim();
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);

      if (query.length < 2) {
        suggestionsBox.classList.remove('open');
        suggestionsBox.innerHTML = '';
        return;
      }

      searchDebounceTimer = setTimeout(async () => {
        try {
          let items = [];

          // 1. Try Ola Maps Places Autocomplete first (high-precision Indian places & landmarks)
          try {
            let olaData = null;
            try {
              const proxyRes = await fetch(`/api/ola-maps?action=autocomplete&input=${encodeURIComponent(query)}`);
              if (proxyRes.ok) olaData = await proxyRes.json();
            } catch {}



            if (olaData && Array.isArray(olaData.predictions) && olaData.predictions.length > 0) {
              items = olaData.predictions.slice(0, 5).map((p, idx) => {
                const title = p.structured_formatting?.main_text || p.description || 'Location';
                const sub = p.structured_formatting?.secondary_text || '';
                return {
                  idx,
                  title,
                  sub,
                  full: p.description || title,
                  lat: p.geometry?.location?.lat,
                  lng: p.geometry?.location?.lng,
                  isOla: true
                };
              }).filter(it => it.lat && it.lng);
            }
          } catch (olaSearchErr) {
            console.warn('Ola autocomplete error, falling back:', olaSearchErr);
          }

          // 2. Fallback to Photon/Komoot if Ola Maps returns no results
          if (items.length === 0) {
            try {
              const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&lat=12.7208891&lon=77.2805103&limit=5`;
              const res = await fetch(url);
              if (res.ok) {
                const data = await res.json();
                const features = data.features || [];
                items = features.map((item, idx) => {
                  const p = item.properties || {};
                  const [lon, lat] = item.geometry.coordinates;
                  return {
                    idx,
                    title: p.name || p.street || p.district || 'Location',
                    sub: [p.district, p.city, p.state, p.postcode].filter(Boolean).join(', '),
                    full: [p.name, p.street, p.district, p.city, p.postcode].filter(Boolean).join(', '),
                    lat,
                    lng: lon,
                    isOla: false
                  };
                });
              }
            } catch {}
          }

          if (items.length === 0) {
            suggestionsBox.innerHTML = `
              <div class="map-search-item" style="cursor: default; color: #9CA3AF;">
                <i class="fa-solid fa-location-dot"></i>
                <div class="map-search-item-info">
                  <span class="map-search-item-title">No matching locations found</span>
                  <span class="map-search-item-sub">Try searching an area or drag pin on map</span>
                </div>
              </div>
            `;
            suggestionsBox.classList.add('open');
            return;
          }

          suggestionsBox.innerHTML = items.map((item, idx) => {
            const title = escapeHtml(item.title || 'Location');
            const sub = escapeHtml(item.sub || '');
            return `
              <div class="map-search-item" data-idx="${parseInt(idx) || 0}">
                <i class="fa-solid fa-location-dot" style="color: #E11D48;"></i>
                <div class="map-search-item-info">
                  <span class="map-search-item-title">${title}</span>
                  ${sub ? `<span class="map-search-item-sub">${sub}</span>` : ''}
                </div>
              </div>
            `;
          }).join('');
          suggestionsBox.classList.add('open');

          suggestionsBox.querySelectorAll('.map-search-item').forEach(el => {
            el.addEventListener('click', () => {
              const idx = parseInt(el.getAttribute('data-idx'));
              if (!isNaN(idx) && items[idx]) {
                const sel = items[idx];
                const lat = Number(sel.lat);
                const lon = Number(sel.lng);
                if (!lat || !lon) return;

                hasPinnedLocation = true;
                if (addressMap) {
                  addressMap.flyTo([lat, lon], 17, { duration: 1.2 });
                  if (addressMarker) addressMarker.setLatLng([lat, lon]);
                }
                updateMapLocation(lat, lon, true, true);
                searchInput.value = sel.title || sel.full;
                suggestionsBox.classList.remove('open');
              }
            });
          });
        } catch (e) {
          console.warn('Address search error:', e);
        }
      }, 300);
    });

    document.addEventListener('click', (e) => {
      if (!searchInput.contains(e.target) && !suggestionsBox.contains(e.target)) {
        suggestionsBox.classList.remove('open');
      }
    });
  }

  // Initialize or Re-center Interactive Map
  function initOrUpdateAddressMap(lat, lng) {
    lat = Number(lat) || RESTAURANT_COORDINATES.lat;
    lng = Number(lng) || RESTAURANT_COORDINATES.lng;

    const mapContainer = document.getElementById('address-leaflet-map');
    if (!mapContainer) return;

    initLeafletMap(mapContainer, lat, lng);
    updateMapLocation(lat, lng, false, hasPinnedLocation);

    // Invalidate size across the modal opening animation lifecycle to guarantee tile render
    const addressCard = document.querySelector('.modal-address-card');
    if (addressCard && !addressCard._hasTransitionEndListener) {
      addressCard._hasTransitionEndListener = true;
      addressCard.addEventListener('transitionend', () => {
        if (addressMap) addressMap.invalidateSize();
      });
    }
    requestAnimationFrame(() => {
      if (addressMap) addressMap.invalidateSize();
    });
    setTimeout(() => {
      if (addressMap) {
        addressMap.invalidateSize();
        addressMap.setView([lat, lng], addressMap.getZoom() || 16);
      }
    }, 150);
    setTimeout(() => {
      if (addressMap) {
        addressMap.invalidateSize();
      }
    }, 350);
    setTimeout(() => {
      if (addressMap) {
        addressMap.invalidateSize();
      }
    }, 600);

    if (!window._addressMapResizeListenerAdded) {
      window._addressMapResizeListenerAdded = true;
      window.addEventListener('resize', () => {
        if (addressMap && modalAddressBackdrop?.classList.contains('open')) {
          addressMap.invalidateSize();
        }
      }, { passive: true });
    }
  }

  // Open Interactive Address Pinning Modal
  function openAddressModal(editId = null) {
    if (!currentUser) {
      pendingCheckoutAfterAuth = true;
      openAuthModal();
      showToast('🔒 Please sign in before adding a delivery address', 'info');
      return;
    }

    activeEditingAddressId = editId;
    bestGpsAccuracy = Infinity;
    bestGpsCoords = null;
    gpsSampleCount = 0;
    if (gpsWatchId !== null && navigator.geolocation) {
      navigator.geolocation.clearWatch(gpsWatchId);
      gpsWatchId = null;
    }
    if (gpsRefineTimeout) {
      clearTimeout(gpsRefineTimeout);
      gpsRefineTimeout = null;
    }
    if (accuracyCircle && addressMap) {
      addressMap.removeLayer(accuracyCircle);
      accuracyCircle = null;
    }
    const addresses = getCurrentAddresses();
    const existing = editId ? addresses.find(a => a.id === editId) : null;

    const swiggyStepMap = document.getElementById('swiggy-step-map');
    const swiggyStepForm = document.getElementById('swiggy-step-form');
    if (swiggyStepMap) swiggyStepMap.style.display = 'flex';
    if (swiggyStepForm) swiggyStepForm.style.display = 'none';

    const swiggyInputStreet = document.getElementById('swiggy-input-street');
    const swiggySaveAsInput = document.getElementById('swiggy-save-as-input');
    const swiggyInputInstructions = document.getElementById('swiggy-input-instructions');
    const swiggyAccountDetailsPreview = document.getElementById('swiggy-account-details-preview');
    const addrInputName = document.getElementById('addr-input-name');
    const addrInputPhone = document.getElementById('addr-input-phone');

    const userName = (currentUser.user_metadata?.full_name || currentUser.user_metadata?.name || 'Customer').trim();
    const userPhone = (currentUser.user_metadata?.phone || '').trim();
    const userPhoneDigits = (userPhone || '').replace(/\D/g, '').slice(-10);
    const existingPhoneDigits = (existing?.phone || '').replace(/\D/g, '').slice(-10);
    const initialPhone = existingPhoneDigits || userPhoneDigits || '';

    if (swiggyAccountDetailsPreview) {
      swiggyAccountDetailsPreview.textContent = initialPhone ? `${userName}, +91 ${initialPhone}` : `${userName} (No mobile saved)`;
    }
    if (addrInputName) addrInputName.value = existing ? existing.name : userName;
    if (addrInputPhone) addrInputPhone.value = initialPhone;

    if (existing) {
      hasPinnedLocation = true;
      hasDetectedLocation = true;
      setDetectBtnSuccessUI();
      detectedAddressDetails = {
        flatNo: existing.flatNo || 'Pinned Doorstep',
        area: existing.area || 'Ramanagara',
        city: existing.city || 'Ramanagara',
        pincode: existing.pincode || '',
        fullText: [existing.area, existing.city, existing.pincode].filter(Boolean).join(', ')
      };
      if (swiggyInputStreet) swiggyInputStreet.value = existing.street || existing.flatNo || '';
      if (swiggySaveAsInput) swiggySaveAsInput.value = existing.tag || 'Home';
      if (swiggyInputInstructions) swiggyInputInstructions.value = existing.instructions || '';
      if (addrInputFlat) addrInputFlat.value = detectedAddressDetails.flatNo;
      if (addrInputArea) addrInputArea.value = detectedAddressDetails.area;
      if (addrInputCity) addrInputCity.value = detectedAddressDetails.city;
      if (addrInputPincode) addrInputPincode.value = detectedAddressDetails.pincode;
      updateDetectedAddressUI(existing.lat, existing.lng, detectedAddressDetails.fullText, false);
    } else {
      hasPinnedLocation = false;
      hasDetectedLocation = false;
      if (btnDetectGps) {
        btnDetectGps.classList.remove('detected', 'btn-pulse-prompt');
      }
      if (btnDetectGpsText) {
        btnDetectGpsText.textContent = 'Current location';
      }
      if (swiggyInputStreet) swiggyInputStreet.value = '';
      if (swiggySaveAsInput) swiggySaveAsInput.value = 'House';
      if (swiggyInputInstructions) swiggyInputInstructions.value = '';
      detectedAddressDetails = {
        flatNo: 'Pinned Doorstep',
        area: 'Ramanagara',
        city: 'Ramanagara',
        pincode: '',
        fullText: ''
      };
      if (addrInputFlat) addrInputFlat.value = '';
      if (addrInputArea) addrInputArea.value = '';
      if (addrInputCity) addrInputCity.value = 'Ramanagara';
      if (addrInputPincode) addrInputPincode.value = '';
      if (addrInputDetails) addrInputDetails.value = '';
      updateDetectedAddressUI(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, null, false);
    }

    // Contact details initialized at modal start
    if (addrInputDefault) {
      addrInputDefault.checked = existing ? Boolean(existing.isDefault) : (addresses.length === 0);
    }

    const tagToSet = existing ? existing.tag : 'Home';
    if (addrInputTag) addrInputTag.value = tagToSet;
    addrTagPills.forEach(p => {
      p.classList.toggle('active', p.getAttribute('data-tag') === tagToSet);
    });
    document.querySelectorAll('.swiggy-tag-chip').forEach(p => {
      p.classList.toggle('active', p.getAttribute('data-tag') === tagToSet);
    });

    const lat = existing ? existing.lat : RESTAURANT_COORDINATES.lat;
    const lng = existing ? existing.lng : RESTAURANT_COORDINATES.lng;

    if (modalAddressBackdrop) {
      modalAddressBackdrop.classList.add('open');
      syncPageScrollLock();
      backNav.pushStep(
        'address-modal',
        () => closeAddressModalInternal(),
        () => openAddressModalInternal()
      );
    }

    initOrUpdateAddressMap(lat, lng);
  }

  function openAddressModalInternal() {
    if (modalAddressBackdrop) {
      modalAddressBackdrop.classList.add('open');
      syncPageScrollLock();
    }
  }

  function closeAddressModalInternal() {
    if (gpsWatchId !== null && navigator.geolocation) {
      navigator.geolocation.clearWatch(gpsWatchId);
      gpsWatchId = null;
    }
    if (gpsRefineTimeout) {
      clearTimeout(gpsRefineTimeout);
      gpsRefineTimeout = null;
    }
    if (backNav) {
      backNav.removeStepDirect('address-step-2');
    }
    const swiggyStepMap = document.getElementById('swiggy-step-map');
    const swiggyStepForm = document.getElementById('swiggy-step-form');
    if (swiggyStepForm) swiggyStepForm.style.display = 'none';
    if (swiggyStepMap) swiggyStepMap.style.display = 'flex';

    if (modalAddressBackdrop) {
      modalAddressBackdrop.classList.remove('open');
      syncPageScrollLock();
    }
    activeEditingAddressId = null;
  }

  function closeAddressModal() {
    if (backNav) {
      if (backNav.isTopStep('address-step-2')) {
        backNav.removeStepDirect('address-step-2');
      }
      if (backNav.isTopStep('address-modal')) {
        backNav.stepBack();
        return;
      }
      backNav.removeStepDirect('address-modal');
    }
    closeAddressModalInternal();
  }

  if (modalAddressClose) modalAddressClose.addEventListener('click', closeAddressModal);
  const btnDetailsCloseModal = document.getElementById('btn-details-close-modal');
  if (btnDetailsCloseModal) btnDetailsCloseModal.addEventListener('click', closeAddressModal);

  // SWIGGY STEP 1 -> STEP 2 (Confirm & Proceed)
  const btnProceedToDetails = document.getElementById('btn-proceed-to-details');
  if (btnProceedToDetails) {
    btnProceedToDetails.addEventListener('click', async () => {
      if (!hasPinnedLocation && !hasDetectedLocation) {
        showToast('📍 Please tap "Use current location" or drag the map pin to your doorstep first!', 'warning');
        return;
      }

      const lat = Number(addrInputLat?.value) || currentAddressCoords.lat || RESTAURANT_COORDINATES.lat;
      const lng = Number(addrInputLng?.value) || currentAddressCoords.lng || RESTAURANT_COORDINATES.lng;
      const check = (typeof dataService.resolveDeliveryAvailabilityAsync === 'function')
        ? await dataService.resolveDeliveryAvailabilityAsync(lat, lng, cart.length > 0 ? cart : null)
        : dataService.checkDeliveryAvailability(lat, lng, cart.length > 0 ? cart : null);
      renderModalMapDistanceBadge(check);
      if (!check.deliverable) {
        const originLabel = check.distanceOriginName || (check.distanceOriginType === 'corner' ? 'corner' : 'kitchen');
        showToast(`⚠️ Location is ${check.distanceKm} km from ${originLabel}, exceeding our ${check.maxRadiusKm} km delivery limit. Please pin closer!`, 'error');
        return;
      }

      const swiggyStepMap = document.getElementById('swiggy-step-map');
      const swiggyStepForm = document.getElementById('swiggy-step-form');
      if (swiggyStepMap) swiggyStepMap.style.display = 'none';
      if (swiggyStepForm) swiggyStepForm.style.display = 'block';

      if (backNav) {
        backNav.pushStep('address-step-2', () => backToMapStepInternal());
      }

      const areaName = (detectedAddressDetails.area || '').split(',')[0].trim() || 'Location Details';
      const swiggyDetailsTopbarTitle = document.getElementById('swiggy-details-topbar-title');
      if (swiggyDetailsTopbarTitle) swiggyDetailsTopbarTitle.textContent = areaName;

      const swiggyCardLocalityText = document.getElementById('swiggy-card-locality-text');
      if (swiggyCardLocalityText) swiggyCardLocalityText.textContent = detectedAddressDetails.fullText || 'Pinned Doorstep, Ramanagara';

      const swiggyInputStreet = document.getElementById('swiggy-input-street');
      if (swiggyInputStreet && !swiggyInputStreet.value) {
        setTimeout(() => swiggyInputStreet.focus(), 150);
      }
    });
  }

  // SWIGGY STEP 2 -> STEP 1 (Back to Map)
  function backToMapStepInternal() {
    const swiggyStepMap = document.getElementById('swiggy-step-map');
    const swiggyStepForm = document.getElementById('swiggy-step-form');
    if (swiggyStepForm) swiggyStepForm.style.display = 'none';
    if (swiggyStepMap) swiggyStepMap.style.display = 'flex';
    setTimeout(() => {
      if (addressMap) addressMap.invalidateSize();
    }, 100);
  }

  function backToMapStep() {
    if (backNav && backNav.isTopStep('address-step-2')) {
      backNav.stepBack();
    } else {
      if (backNav) backNav.removeStepDirect('address-step-2');
      backToMapStepInternal();
    }
  }

  const btnBackToMap = document.getElementById('btn-back-to-map');
  const btnEditLocality = document.getElementById('btn-edit-locality');
  if (btnBackToMap) btnBackToMap.addEventListener('click', backToMapStep);
  if (btnEditLocality) btnEditLocality.addEventListener('click', backToMapStep);

  // SWIGGY TAG CHIPS (House, Office, Other)
  document.querySelectorAll('.swiggy-tag-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.swiggy-tag-chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      const tag = chip.getAttribute('data-tag');
      if (addrInputTag) addrInputTag.value = tag;
      const swiggySaveAsInput = document.getElementById('swiggy-save-as-input');
      if (swiggySaveAsInput) {
        swiggySaveAsInput.value = tag === 'Home' ? 'House' : (tag === 'Work' ? 'Office' : 'Other');
      }
    });
  });

  // SWIGGY RECEIVER "Use my account details" Toggle
  const swiggyUseAccountCheckbox = document.getElementById('swiggy-use-account-checkbox');
  const swiggyCustomContactFields = document.getElementById('swiggy-custom-contact-fields');
  if (swiggyUseAccountCheckbox && swiggyCustomContactFields) {
    swiggyUseAccountCheckbox.addEventListener('change', () => {
      if (swiggyUseAccountCheckbox.checked) {
        swiggyCustomContactFields.style.display = 'none';
        if (addrInputName) addrInputName.required = false;
      } else {
        swiggyCustomContactFields.style.display = 'block';
        if (addrInputName) {
          addrInputName.required = true;
          setTimeout(() => addrInputName.focus(), 100);
        }
      }
    });
  }

  // Live validation and sync on Mobile Number input
  if (addrInputPhone) {
    addrInputPhone.addEventListener('input', () => {
      addrInputPhone.value = addrInputPhone.value.replace(/\D/g, '').slice(0, 10);
      const digits = addrInputPhone.value;
      const userName = (currentUser?.user_metadata?.full_name || currentUser?.user_metadata?.name || 'Customer').trim();
      const swiggyAccountDetailsPreview = document.getElementById('swiggy-account-details-preview');
      if (swiggyAccountDetailsPreview) {
        swiggyAccountDetailsPreview.textContent = digits.length >= 10 
          ? `${userName}, +91 ${digits}` 
          : (digits.length > 0 ? `${userName}, +91 ${digits}...` : `${userName} (No mobile saved)`);
      }
    });
  }

  // SWIGGY PHOTO ATTACHMENT
  const swiggyPhotoDropBox = document.getElementById('swiggy-photo-drop-box');
  const swiggyDoorPhotoInput = document.getElementById('swiggy-door-photo-input');
  const swiggyPhotoPreviewWrap = document.getElementById('swiggy-photo-preview-wrap');
  const swiggyPhotoPreviewName = document.getElementById('swiggy-photo-preview-name');
  if (swiggyPhotoDropBox && swiggyDoorPhotoInput) {
    swiggyPhotoDropBox.addEventListener('click', () => swiggyDoorPhotoInput.click());
    swiggyDoorPhotoInput.addEventListener('change', () => {
      const file = swiggyDoorPhotoInput.files?.[0];
      if (file && swiggyPhotoPreviewWrap && swiggyPhotoPreviewName) {
        swiggyPhotoPreviewName.textContent = `✓ Attached: ${file.name}`;
        swiggyPhotoPreviewWrap.style.display = 'block';
      }
    });
  }
  if (modalAddressBackdrop) {
    modalAddressBackdrop.addEventListener('click', (e) => {
      if (e.target === modalAddressBackdrop) closeAddressModal();
    });
  }

  // GPS Multi-Sampling Dual-Pass Progressive Engine
  if (btnDetectGps) {
    btnDetectGps.addEventListener('click', () => {
      if (!navigator.geolocation) {
        showToast('Geolocation is not supported by your browser', 'warning');
        return;
      }

      // If already actively acquiring satellites, do not interrupt in-flight lock
      if (btnDetectGps.classList.contains('detecting') && gpsWatchId !== null) {
        return;
      }

      // Clean up any previous in-flight watch or timer
      if (gpsWatchId !== null) {
        navigator.geolocation.clearWatch(gpsWatchId);
        gpsWatchId = null;
      }
      if (gpsRefineTimeout) {
        clearTimeout(gpsRefineTimeout);
        gpsRefineTimeout = null;
      }

      gpsSampleCount = 0;
      bestGpsAccuracy = Infinity;
      bestGpsCoords = null;

      btnDetectGps.classList.remove('detected', 'refine', 'btn-pulse-prompt');
      btnDetectGps.classList.add('detecting');
      if (btnDetectGpsText) {
        btnDetectGpsText.innerHTML = '<i class="fa-solid fa-satellite-dish fa-spin"></i> Locating you...';
      }
      const helperTag = document.querySelector('.map-drag-helper-tag');
      if (helperTag) {
        helperTag.innerHTML = '<i class="fa-solid fa-crosshairs fa-spin"></i> Locking GPS satellites & Wi-Fi...';
      }

      const applyGpsFix = (pos, isFinal = false) => {
        const userLat = pos.coords.latitude;
        const userLng = pos.coords.longitude;
        const accuracy = Math.round(pos.coords.accuracy || 100);

        // Guard against rough ISP/network IP geolocation (e.g. Opera on laptop showing Bangalore ~50km away)
        const check = dataService.checkDeliveryAvailability(userLat, userLng);
        const isRoughNetworkIp = (accuracy > 3000) || (check.distanceKm !== null && check.distanceKm > 25 && accuracy > 500);

        if (isRoughNetworkIp) {
          console.warn('[Location] Rough IP geolocation detected:', { userLat, userLng, accuracy, distanceKm: check.distanceKm });
          if (gpsWatchId !== null) {
            navigator.geolocation.clearWatch(gpsWatchId);
            gpsWatchId = null;
          }
          if (gpsRefineTimeout) {
            clearTimeout(gpsRefineTimeout);
            gpsRefineTimeout = null;
          }
          btnDetectGps.classList.remove('detecting');
          if (btnDetectGpsText) {
            btnDetectGpsText.innerHTML = '<i class="fa-solid fa-location-crosshairs"></i> Drag Pin / Search';
          }
          const dragHelper = document.querySelector('.map-drag-helper-tag');
          if (dragHelper) {
            dragHelper.innerHTML = '<i class="fa-solid fa-arrows-up-down-left-right"></i> Drag map pin or use search bar above to set your delivery doorstep';
          }
          showToast(`⚠️ Approximate network location detected (~${Math.round(check.distanceKm || 50)}km away). Please drag the pin or search your address in Ramanagara!`, 'warning', 6000);

          // Keep map centered safely in Ramanagara so customer is not stranded in Bangalore
          if (addressMap) {
            addressMap.setView([RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng], 16);
            if (addressMarker) addressMarker.setLatLng([RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng]);
          }
          updateMapLocation(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, false, false);
          const searchInput = document.getElementById('map-address-search-input');
          if (searchInput) searchInput.focus();
          return;
        }

        hasDetectedLocation = true;
        hasPinnedLocation = true;

        if (addressMap) {
          // Zoom close in Street view (zoom level 19) for exact building/doorstep
          addressMap.flyTo([userLat, userLng], 19, { duration: 0.8 });
          if (addressMarker) addressMarker.setLatLng([userLat, userLng]);
          addressMap.invalidateSize();
        }
        updateMapLocation(userLat, userLng, true, true);
        updateAccuracyCircle(userLat, userLng, accuracy);

        if (isFinal) {
          setDetectBtnRefinedUI(accuracy);
        } else {
          if (btnDetectGpsText) {
            btnDetectGpsText.innerHTML = `<i class="fa-solid fa-crosshairs fa-spin"></i> Refining Doorstep (±${accuracy}m)...`;
          }
        }
      };

      // Listen for permission state changes (auto-detect if user allows location)
      if (navigator.permissions && navigator.permissions.query) {
        navigator.permissions.query({ name: 'geolocation' }).then(perm => {
          if (!window._geoPermissionListenerAttached) {
            window._geoPermissionListenerAttached = true;
            perm.onchange = () => {
              if (perm.state === 'granted') {
                showToast('✅ Location access allowed! Detecting your doorstep...', 'success');
                btnDetectGps?.click();
              }
            };
          }
        }).catch(() => {});
      }

            // Pass 1: Fast Cached Fix (Instant 50ms lock on phones with warm GPS / cached location)
      try {
        navigator.geolocation.getCurrentPosition(
          (cachedPos) => {
            const acc = Math.round(cachedPos.coords.accuracy || 100);
            const userLat = cachedPos.coords.latitude;
            const userLng = cachedPos.coords.longitude;
            const check = dataService.checkDeliveryAvailability(userLat, userLng);
            const isRough = (acc > 3000) || (check.distanceKm !== null && check.distanceKm > 25 && acc > 500);

            if (!isRough && (!bestGpsCoords || acc < bestGpsAccuracy)) {
              bestGpsAccuracy = acc;
              bestGpsCoords = cachedPos;
              applyGpsFix(cachedPos, false);
            }
          },
          () => {
            // No warm cache; proceed directly with live GNSS satellite watch
          },
          { enableHighAccuracy: false, timeout: 2500, maximumAge: 120000 }
        );
      } catch (cachedErr) {
        console.warn('Fast cached geolocation unavailable:', cachedErr);
      }

      // Pass 2: Deep High-Accuracy GNSS Satellite & Triangulation Watch (up to 12s for cold phone GPS like Poco F6)
      gpsWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          gpsSampleCount++;
          const acc = Math.round(pos.coords.accuracy || 100);

          if (acc <= bestGpsAccuracy || !bestGpsCoords) {
            bestGpsAccuracy = acc;
            bestGpsCoords = pos;
            applyGpsFix(pos, false);
          }

          // If we reach fine doorstep precision (<= 15m), finalize immediately
          if (acc <= 15) {
            if (gpsWatchId !== null) {
              navigator.geolocation.clearWatch(gpsWatchId);
              gpsWatchId = null;
            }
            if (gpsRefineTimeout) {
              clearTimeout(gpsRefineTimeout);
              gpsRefineTimeout = null;
            }
            applyGpsFix(pos, true);
            showToast(`🎯 Doorstep locked within ±${acc}m! Tap "Refine Closer" or drag pin to gate.`, 'success');
          }
        },
        (err) => {
          if (bestGpsCoords) {
            applyGpsFix(bestGpsCoords, true);
            return;
          }
          btnDetectGps.classList.remove('detecting');
          if (btnDetectGpsText) btnDetectGpsText.innerHTML = '<i class="fa-solid fa-location-crosshairs"></i> Detect My Location';
          console.warn('Geolocation error:', err);

const isMobileDevice = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 0 && window.innerWidth < 850);
          const isPhoneGpsOff = (err && err.code === 2) || (err?.message && /unavailable|disabled|settings|provider/i.test(err.message));
          const isPermissionDenied = (err && err.code === 1);

          if (isPhoneGpsOff) {
            showToast('📱 Phone Location is OFF: Please swipe down from the top of your phone and turn ON Location (GPS)!', 'warning', { duration: 6500 });
            const helperTag = document.querySelector('.map-drag-helper-tag');
            if (helperTag) {
              helperTag.innerHTML = '<i class="fa-solid fa-mobile-screen-button"></i> Turn ON Location (GPS) in phone settings, or drag pin / search street below';
            }
          } else if (isPermissionDenied) {
            if (isMobileDevice) {
              // On Android/iOS, code 1 is frequently triggered when the system location toggle is off
              showToast('📱 Location is OFF: Please swipe down and turn ON Location (GPS) on your phone, or tap 🔒 in browser to allow!', 'warning', { duration: 6500 });
              const helperTag = document.querySelector('.map-drag-helper-tag');
              if (helperTag) {
                helperTag.innerHTML = '<i class="fa-solid fa-mobile-screen-button"></i> Turn ON phone Location (GPS), tap 🔒 lock icon, or search street below';
              }
            } else {
              showToast('📍 Location permission denied: Tap the 🔒 lock icon in your browser address bar to Allow, or search your street below!', 'warning', { duration: 6500 });
              const helperTag = document.querySelector('.map-drag-helper-tag');
              if (helperTag) {
                helperTag.innerHTML = '<i class="fa-solid fa-lock"></i> Tap 🔒 lock icon at top to Allow Location, or drag pin / search street below';
              }
            }
          } else if (err && err.code === 3) {
            showToast('⏱️ Satellite GPS took too long. Please drag the pin on map or search your address above!', 'info', { duration: 5000 });
          } else {
            showToast('Could not access GPS. Please drag the pin on map or search your address above!', 'info');
          }

                    const searchInput = document.getElementById('map-address-search-input');
          if (searchInput && (isPhoneGpsOff || isPermissionDenied)) {
            setTimeout(() => {
              searchInput.focus();
            }, 300);
          }

          if (addrAutofillBadge) {
            addrAutofillBadge.className = 'addr-autofill-badge manual';
            addrAutofillBadge.innerHTML = '<i class="fa-solid fa-keyboard"></i> Type Address Below';
          }
          if (addrFieldHint) {
            addrFieldHint.innerHTML = '<i class="fa-solid fa-triangle-exclamation" style="color:#D97706;"></i> GPS not detected. Please type your complete delivery address below.';
          }
          if (addrInputDetails) {
            addrInputDetails.focus();
          }
        },
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
      );

      // Progressive sample window: allow up to 9.5s for cold satellite acquisition
      gpsRefineTimeout = setTimeout(() => {
        if (gpsWatchId !== null) {
          navigator.geolocation.clearWatch(gpsWatchId);
          gpsWatchId = null;
        }
        if (bestGpsCoords) {
          applyGpsFix(bestGpsCoords, true);
          showToast(`📍 Doorstep located (±${bestGpsAccuracy}m). Tap "Refine Closer" or drag pin to gate!`, 'success');
        } else {
          btnDetectGps.classList.remove('detecting');
          if (btnDetectGpsText) btnDetectGpsText.innerHTML = '<i class="fa-solid fa-location-crosshairs"></i> Detect My Location';
          showToast('GPS taking longer than usual. Please drag the pin on map or search your address above!', 'info');
        }
      }, 9500);
    });
  }

  // Address Tag Selection Pills (Home, Work, Other)
  addrTagPills.forEach(pill => {
    pill.addEventListener('click', () => {
      addrTagPills.forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      const tag = pill.getAttribute('data-tag');
      if (addrInputTag) addrInputTag.value = tag;
    });
  });

  // Save Permanent Delivery Address Form (Swiggy 2-Step Workflow)
  if (formDeliveryAddress) {
    formDeliveryAddress.addEventListener('submit', async (e) => {
      e.preventDefault();

      const swiggyInputStreet = document.getElementById('swiggy-input-street');
      const swiggySaveAsInput = document.getElementById('swiggy-save-as-input');
      const swiggyInputInstructions = document.getElementById('swiggy-input-instructions');
      const swiggyUseAccountCheckbox = document.getElementById('swiggy-use-account-checkbox');

      const streetVal = swiggyInputStreet?.value?.trim() || '';
      const instructionsVal = swiggyInputInstructions?.value?.trim() || '';
      const saveAsVal = swiggySaveAsInput?.value?.trim() || 'Home';

      if (!streetVal) {
        showToast('⚠️ Please enter House/Flat No, Building or Street name', 'warning');
        if (swiggyInputStreet) {
          swiggyInputStreet.focus();
          swiggyInputStreet.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        return;
      }

      // Determine Contact Name & Phone Number
      const addrInputName = document.getElementById('addr-input-name');
      const name = addrInputName?.value?.trim() || (currentUser?.user_metadata?.full_name || currentUser?.user_metadata?.name || '').trim();
      if (!name) {
        showToast('⚠️ Please enter receiver contact name', 'warning');
        if (addrInputName) {
          addrInputName.focus();
          addrInputName.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        return;
      }

      // Read phone directly from the visible mobile input or user metadata
      let phone = (addrInputPhone?.value || '').trim();
      if (!phone && currentUser?.user_metadata?.phone) {
        phone = String(currentUser.user_metadata.phone).trim();
      }
      const phoneDigits = phone.replace(/\D/g, '').slice(-10);

      if (!phoneDigits || !/^[6-9]\d{9}$/.test(phoneDigits)) {
        showToast('⚠️ Please enter a valid 10-digit Indian mobile number (starting with 6, 7, 8, or 9)', 'warning');
        if (addrInputPhone) {
          addrInputPhone.focus();
          addrInputPhone.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        return;
      }
      phone = phoneDigits;

      const lat = Number(addrInputLat?.value) || currentAddressCoords.lat || RESTAURANT_COORDINATES.lat;
      const lng = Number(addrInputLng?.value) || currentAddressCoords.lng || RESTAURANT_COORDINATES.lng;

      // Deliverability check (ensure live OSRM road route is resolved for both active origin and main restaurant)
      if (typeof dataService.calculateRoadRoute === 'function') {
        try {
          await dataService.calculateRoadRoute(lat, lng);
        } catch {}
      }
      const check = (typeof dataService.resolveDeliveryAvailabilityAsync === 'function')
        ? await dataService.resolveDeliveryAvailabilityAsync(lat, lng, cart.length > 0 ? cart : null)
        : dataService.checkDeliveryAvailability(lat, lng, cart.length > 0 ? cart : null);
      if (!check.deliverable) {
        const originLabel = check.distanceOriginName || (check.distanceOriginType === 'corner' ? 'corner' : 'kitchen');
        showToast(`⚠️ Location is ${check.distanceKm} km from ${originLabel}, which exceeds our ${check.maxRadiusKm} km delivery limit. Please pin closer!`, 'error');
        return;
      }

      // Construct formatted multi-part delivery address
      const localityText = (detectedAddressDetails.fullText || 'Ramanagara').trim();
      const startsWithStreet = localityText.toLowerCase().startsWith(streetVal.toLowerCase());
      const fullAddressParts = startsWithStreet
        ? [localityText]
        : [streetVal, localityText].filter(Boolean);
      const finalAddressText = fullAddressParts.join(', ');
      const area = detectedAddressDetails.area || 'Ramanagara';
      const city = detectedAddressDetails.city || 'Ramanagara';
      const pincode = detectedAddressDetails.pincode || '';
      const tag = addrInputTag?.value || saveAsVal || 'Home';
      const isDefault = addrInputDefault ? addrInputDefault.checked : true;

      const addressData = {
        id: activeEditingAddressId || undefined,
        userId: currentUser?.id || null,
        userEmail: currentUser?.email || null,
        name,
        phone,
        tag,
        flatNo: streetVal || detectedAddressDetails.flatNo || 'Pinned Doorstep',
        floor: '',
        street: streetVal,
        instructions: instructionsVal,
        area,
        city,
        pincode,
        details: finalAddressText,
        fullText: finalAddressText,
        lat,
        lng,
        isDefault
      };

      const saved = dataService.saveUserAddress(addressData);
      selectedAddressId = saved.id;

      // Update current user's profile phone so it persists permanently across the app
      if (currentUser) {
        if (!currentUser.user_metadata) currentUser.user_metadata = {};
        currentUser.user_metadata.phone = phone;
        try {
          localStorage.setItem('quickbite_custom_user', JSON.stringify(currentUser));
        } catch {}
        if (typeof supabase !== 'undefined' && supabase.auth) {
          supabase.auth.updateUser({ data: { phone } }).catch(() => {});
        }
        updateUserStateUI(currentUser);
      }

      renderProfileAddresses();
      renderCheckoutAddresses();
      if (typeof updateCartUI === 'function') updateCartUI();
      else renderCartAddresses();

      showToast(`📍 Doorstep location pinned & saved successfully!`, 'success');

      if (pendingCheckoutAfterAddress) {
        pendingCheckoutAfterAddress = false;
        closeAddressModalInternal();
        if (backNav.hasStep('checkout-modal')) {
          if (backNav.isTopStep('address-modal')) {
            backNav.stepBack();
            refreshCheckoutCodEligibility();
          } else {
            openCheckoutModalInternal();
          }
        } else {
          // Opened from cart drawer or standalone
          backNav.replaceTopStep(
            'checkout-modal',
            () => closeCheckoutModalInternal(),
            () => openCheckoutModalInternal()
          );
          openCheckoutModalInternal();
        }
        showToast('✅ Address saved! Please confirm your order with Cash on Delivery.', 'success');
      } else {
        closeAddressModal();
      }
    });
  }

  const attemptedRoadRouteKeys = new Set();
  let activeRoadWarmPromise = null;

  function warmAddressesRoadRoutes(addresses, cartItems = []) {
    if (!Array.isArray(addresses) || addresses.length === 0) return;
    if (typeof dataService.resolveDeliveryAvailabilityAsync !== 'function' && typeof dataService.calculateRoadRoute !== 'function') {
      return;
    }

    const scopeSig = Array.isArray(cartItems) && cartItems.length > 0
      ? Array.from(new Set(cartItems.map(i => String(i?.cornerId || i?.corner_id || 'main').toLowerCase()))).sort().join(',')
      : 'main';

    const missing = addresses.filter(addr => {
      const lat = Number(addr?.lat);
      const lng = Number(addr?.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return false;
      const attemptKey = `${lat.toFixed(4)},${lng.toFixed(4)}|${scopeSig}`;
      if (attemptedRoadRouteKeys.has(attemptKey)) return false;
      if (scopeSig === 'main' && typeof getCachedRoadRoute === 'function') {
        const cached = getCachedRoadRoute(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, lat, lng);
        if (cached) {
          attemptedRoadRouteKeys.add(attemptKey);
          return false;
        }
      }
      return true;
    });

    if (missing.length === 0 || activeRoadWarmPromise) return;

    missing.forEach(addr => {
      const attemptKey = `${Number(addr.lat).toFixed(4)},${Number(addr.lng).toFixed(4)}|${scopeSig}`;
      attemptedRoadRouteKeys.add(attemptKey);
    });

    activeRoadWarmPromise = (async () => {
      let didResolveAny = false;
      try {
        await Promise.all(missing.map(async (addr) => {
          const lat = Number(addr.lat);
          const lng = Number(addr.lng);
          try {
            const route = typeof dataService.calculateRoadRoute === 'function'
              ? await dataService.calculateRoadRoute(lat, lng)
              : null;
            if (Array.isArray(cartItems) && cartItems.length > 0 && typeof dataService.resolveDeliveryAvailabilityAsync === 'function') {
              await dataService.resolveDeliveryAvailabilityAsync(lat, lng, cartItems);
              didResolveAny = true;
            }
            if (route && route.source === 'osrm_live_road') {
              didResolveAny = true;
              if (addr.id && typeof dataService.updateAddressRoadDistance === 'function') {
                dataService.updateAddressRoadDistance(addr.id, route.distanceKm);
              }
            }
          } catch {}
        }));
      } finally {
        activeRoadWarmPromise = null;
      }
      if (didResolveAny) {
        if (typeof renderProfileAddresses === 'function') renderProfileAddresses();
        if (typeof renderCheckoutAddresses === 'function') renderCheckoutAddresses();
        if (typeof updateCartUI === 'function') updateCartUI();
        else if (typeof renderCartAddresses === 'function') renderCartAddresses();
        if (modalCheckoutBackdrop && modalCheckoutBackdrop.classList.contains('open') && typeof refreshCheckoutCodEligibility === 'function') {
          refreshCheckoutCodEligibility();
        }
      }
    })();
  }

  // Render Delivery Address Cards in Cart Drawer (Radio Selection for 2+ addresses)
  function renderCartAddresses() {
    updateHeroDeliveryDistanceBadge();
    if (!cartDeliverySection) return;

    const addresses = getCurrentAddresses();

    // 1. Unauthenticated and no saved address -> Show sign-in notice
    if (!currentUser && addresses.length === 0) {
      if (cartAddrAuthPrompt) cartAddrAuthPrompt.style.display = 'flex';
      if (cartAddrEmptyPrompt) cartAddrEmptyPrompt.style.display = 'none';
      if (cartAddressesList) cartAddressesList.innerHTML = '';
      if (cartAddressDistancePill) cartAddressDistancePill.style.display = 'none';
      return;
    }

    if (cartAddrAuthPrompt) {
      cartAddrAuthPrompt.style.display = !currentUser ? 'flex' : 'none';
    }

    // 2. Authenticated or guest with 0 addresses -> Show empty prompt
    if (addresses.length === 0) {
      if (cartAddrEmptyPrompt) cartAddrEmptyPrompt.style.display = 'block';
      if (cartAddressesList) cartAddressesList.innerHTML = '';
      if (cartAddressDistancePill) cartAddressDistancePill.style.display = 'none';
      return;
    }

    if (cartAddrEmptyPrompt) cartAddrEmptyPrompt.style.display = 'none';

    // Determine currently active selected address
    if (!selectedAddressId || !addresses.some(a => a.id === selectedAddressId)) {
      const def = addresses.find(a => a.isDefault);
      selectedAddressId = def ? def.id : addresses[0].id;
    }

    const selectedAddr = addresses.find(a => a.id === selectedAddressId) || addresses[0];

    // 3. Render address cards with radio selection
    if (cartAddressesList) {
      cartAddressesList.innerHTML = addresses.map(addr => {
        const isSel = addr.id === selectedAddressId;
        const tagEmoji = addr.tag === 'Work' ? '💼' : (addr.tag === 'Other' ? '📍' : '🏠');
        const safeId = escapeHtml(addr.id);
        const safeTag = escapeHtml(addr.tag || 'Home');
        const safeName = escapeHtml(addr.name || 'User');
        const safePhone = escapeHtml(addr.phone || '');
        const safeFlat = escapeHtml(addr.flatNo || '');
        const safeArea = escapeHtml(addr.area || '');
        const safeCity = addr.city ? ', ' + escapeHtml(addr.city) : '';
        const cardDistCheck = (typeof dataService?.checkDeliveryAvailability === 'function')
          ? dataService.checkDeliveryAvailability(addr.lat, addr.lng, cart)
          : null;
        const effectiveCardDist = (cardDistCheck && cardDistCheck.distanceKm !== null) ? cardDistCheck.distanceKm : (parseFloat(addr.distanceKm) || 0);
        const dist = Math.round(effectiveCardDist * 10) / 10;

        return `
          <div class="cart-addr-card ${isSel ? 'selected' : ''}" data-id="${safeId}">
            <div class="cart-addr-radio-wrap">
              <input type="radio" name="cart_delivery_addr" class="cart-addr-radio" ${isSel ? 'checked' : ''} />
            </div>
            <div class="cart-addr-details">
              <div class="cart-addr-header-row">
                <span class="cart-addr-tag-pill">${tagEmoji} ${safeTag}</span>
                ${addr.isDefault ? '<span class="cart-addr-default-pill">Default</span>' : ''}
                <span class="cart-addr-distance-tag">${dist} km</span>
              </div>
              <div class="cart-addr-person">
                <strong>${safeName}</strong> • ${safePhone}
              </div>
              <div class="cart-addr-text">
                ${escapeHtml(addr.details || addr.fullText || `${addr.flatNo || ''}, ${addr.area || ''}${safeCity}`)}
              </div>
            </div>
          </div>
        `;
      }).join('');

      cartAddressesList.querySelectorAll('.cart-addr-card').forEach(card => {
        card.addEventListener('click', () => {
          const id = card.getAttribute('data-id');
          if (id && id !== selectedAddressId) {
            selectedAddressId = id;
            renderCartAddresses();
            updateCartUI();
          }
        });
      });
    }

    // 4. Update distance badge & deliverability warning
    if (cartAddressDistancePill && selectedAddr) {
      cartAddressDistancePill.style.display = 'flex';
      const check = dataService.checkDeliveryAvailability(selectedAddr.lat, selectedAddr.lng, cart);
      const originLabel = check.distanceOriginName || (check.distanceOriginType === 'corner' ? 'corner' : 'kitchen');
      if (check.deliverable) {
        if (cartDistDot) cartDistDot.className = 'distance-dot in-zone';
        if (cartDistText) {
          const extNote = check.extendedDistanceFee > 0 ? ` • +₹${Math.round(check.extendedDistanceFee)} ext. fee` : '';
          const codNote = check.codDisabledByDistance ? ` • Online Pay only` : '';
          cartDistText.innerHTML = `<strong>${check.distanceKm} km</strong> from <span class="dist-origin-name"></span> • Ready for delivery${extNote}${codNote}`;
        }
      } else {
        if (cartDistDot) cartDistDot.className = 'distance-dot out-zone';
        if (check.reason === 'unpinned' || check.distanceKm === null) {
          if (cartDistText) cartDistText.innerHTML = '⚠️ <strong>Location not pinned</strong> • Click edit to pin on map';
        } else {
          if (cartDistText) cartDistText.innerHTML = `⚠️ <strong>${check.distanceKm} km</strong> from <span class="dist-origin-name"></span> • Outside our ${check.maxRadiusKm} km delivery zone`;
        }
      }
      if (cartDistText) {
        const originSpan = cartDistText.querySelector('.dist-origin-name');
        if (originSpan) originSpan.textContent = originLabel;
      }
    }

    warmAddressesRoadRoutes(addresses, cart);
  }

  // ==========================================
  // ACTIVE ORDERS LIMIT CONTROLLER
  // Rule: Customer cannot do more than maxActiveOrders (default 2) at a time.
  // Until 1st order is delivered, they cannot place their 3rd order.
  // ==========================================
  const cartOrderLimitBanner = document.getElementById('cart-order-limit-banner');
  const cartOrderLimitMsg = document.getElementById('cart-order-limit-msg');
  const cartOrderLimitFirstId = document.getElementById('cart-order-limit-first-id');
  const cartTrackFirstIdLabel = document.getElementById('cart-track-first-id-label');
  const btnCartTrackFirstOrder = document.getElementById('btn-cart-track-first-order');
  const btnCheckoutLabel = document.getElementById('btn-checkout-label');
  const checkoutArrowIcon = document.getElementById('checkout-arrow-icon');

  function renderCartOrderLimitUI(activeOrders = null, maxAllowed = null) {
    updateLiveOrderTrackPulse();
    const hasOtherBlock = Boolean(
      btnCheckout && (
        btnCheckout.classList.contains('disabled-sold-out') ||
        btnCheckout.classList.contains('disabled-min-order') ||
        btnCheckout.classList.contains('disabled-closed')
      )
    );

    if (!currentUser) {
      if (cartOrderLimitBanner) cartOrderLimitBanner.style.display = 'none';
      if (btnCheckout) btnCheckout.classList.remove('disabled-limit');
      if (!hasOtherBlock) {
        if (btnCheckoutLabel) btnCheckoutLabel.textContent = 'Proceed to Checkout';
        if (checkoutArrowIcon) checkoutArrowIcon.style.display = 'inline';
      }
      return;
    }

    const userPhone = getCurrentUserPhone();
    const userEmail = currentUser?.email || '';
    if (!activeOrders) {
      activeOrders = dataService.getCustomerActiveOrders(currentUser.id, userEmail, userPhone);
    }
    if (maxAllowed === null) {
      const storeSettings = dataService.getSettings();
      maxAllowed = storeSettings.maxActiveOrdersPerCustomer !== undefined ? storeSettings.maxActiveOrdersPerCustomer : 2;
    }

    if (activeOrders.length >= maxAllowed) {
      const firstOrder = activeOrders[0];
      const safeFirstOrderId = escapeHtml(firstOrder.id);
      const activeIds = activeOrders.map(o => escapeHtml(o.id)).join(', ');
      if (cartOrderLimitBanner) {
        cartOrderLimitBanner.style.display = 'block';
        if (cartOrderLimitMsg) {
          cartOrderLimitMsg.innerHTML = `You have <strong>${activeOrders.length} active order${activeOrders.length > 1 ? 's' : ''} in progress</strong> (${activeIds}). You cannot place another order until your 1st order (<strong>${safeFirstOrderId}</strong>) is delivered!`;
        }
        if (cartOrderLimitFirstId) cartOrderLimitFirstId.textContent = firstOrder.id;
        if (cartTrackFirstIdLabel) cartTrackFirstIdLabel.textContent = firstOrder.id;
      }
      if (btnCheckout) {
        btnCheckout.classList.add('disabled-limit');
      }
      if (btnCheckoutLabel) {
        btnCheckoutLabel.textContent = `Awaiting Delivery of ${firstOrder.id}`;
      }
      if (checkoutArrowIcon) {
        checkoutArrowIcon.style.display = 'none';
      }
    } else {
      if (cartOrderLimitBanner) cartOrderLimitBanner.style.display = 'none';
      if (btnCheckout) btnCheckout.classList.remove('disabled-limit');
      if (!hasOtherBlock) {
        if (btnCheckoutLabel) btnCheckoutLabel.textContent = 'Proceed to Checkout';
        if (checkoutArrowIcon) checkoutArrowIcon.style.display = 'inline';
      }
    }
  }

  if (btnCartTrackFirstOrder) {
    btnCartTrackFirstOrder.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();

      // 1. Resolve target order ID from label or customer active orders
      const bannerIdEl = document.getElementById('cart-track-first-id-label') || document.getElementById('cart-order-limit-first-id');
      let targetId = bannerIdEl ? bannerIdEl.textContent.trim() : null;

      if (!targetId || targetId === '#QB-0000') {
        const userPhone = getCurrentUserPhone();
        const userEmail = currentUser?.email || '';
        const activeOrders = dataService.getCustomerActiveOrders(currentUser?.id, userEmail, userPhone);
        targetId = activeOrders[0] ? activeOrders[0].id : null;
      }

      // 2. Close cart drawer seamlessly without history popstate race condition
      closeCartDrawerInternal();
      backNav.removeStepDirect('cart-drawer');

      // 3. Open tracker modal directly for this active order
      openOrderModal(targetId || null, false);
    });
  }

  // Render Saved Addresses in User Profile Modal
  function renderProfileAddresses() {
    updateHeroDeliveryDistanceBadge();
    if (!profileAddressesList) return;

    const addresses = getCurrentAddresses();
    if (addresses.length === 0) {
      profileAddressesList.innerHTML = `
        <div class="profile-addr-empty" style="text-align: center; padding: 18px 12px; color: var(--text-muted);">
          <p style="margin: 0 0 6px 0; font-weight: 600;"><i class="fa-solid fa-map-location-dot"></i> No delivery addresses saved yet.</p>
          <span style="font-size: 0.85rem;">Click "+ Add Address" above to pin your permanent location.</span>
        </div>
      `;
      return;
    }

    profileAddressesList.innerHTML = addresses.map(addr => {
      const tagEmoji = addr.tag === 'Work' ? '💼' : (addr.tag === 'Other' ? '📍' : '🏠');
      const safeId = escapeHtml(addr.id);
      const safeTag = escapeHtml(addr.tag || 'Home');
      const safeName = escapeHtml(addr.name || 'User');
      const safePhone = escapeHtml(addr.phone || '');
      const safeFlat = escapeHtml(addr.flatNo || '');
      const safeArea = escapeHtml(addr.area || '');
      const safeCity = addr.city ? ', ' + escapeHtml(addr.city) : '';
      const safePincode = addr.pincode ? ' - ' + escapeHtml(addr.pincode) : '';
      const liveRoadKm = (addr.lat && addr.lng && typeof dataService?.calculateDistanceToRestaurant === 'function')
        ? dataService.calculateDistanceToRestaurant(addr.lat, addr.lng)
        : null;
      const dist = Math.round(((liveRoadKm !== null && Number.isFinite(liveRoadKm)) ? liveRoadKm : (parseFloat(addr.distanceKm) || 0)) * 10) / 10;

      // Clean, concise address formatting (strips repetitive boilerplate like "Doorstep Area", "Ramanagara Taluk", pincodes, etc.)
      const fullAddrText = String(addr.details || addr.fullText || `${addr.flatNo || addr.street || ''}, ${addr.area || ''}${safeCity}${safePincode}`).trim();
      const formatDisplayAddress = (a, full) => {
        const cleanFlat = (a.flatNo || a.street || '').trim();
        const cleanArea = (a.area || '').trim();
        const isGenericArea = !cleanArea || cleanArea.toLowerCase() === 'doorstep area';

        if (cleanFlat && cleanArea && !isGenericArea) {
          if (cleanFlat.toLowerCase().includes(cleanArea.toLowerCase())) {
            return cleanFlat;
          }
          return `${cleanFlat}, ${cleanArea}`;
        }
        if (cleanFlat && isGenericArea) {
          return cleanFlat;
        }
        if (cleanArea && !isGenericArea) {
          return cleanArea;
        }
        const rawSegments = (full || '').split(',').map(s => s.trim()).filter(Boolean);
        const seen = new Set();
        const filtered = [];
        for (const seg of rawSegments) {
          const lower = seg.toLowerCase();
          if (
            lower === 'doorstep area' ||
            lower === 'india' ||
            lower === 'karnataka' ||
            lower === 'bengaluru south' ||
            lower === 'bangalore rural' ||
            lower.includes('taluk') ||
            /^\d{5,6}$/.test(seg)
          ) {
            continue;
          }
          if (!seen.has(lower)) {
            seen.add(lower);
            filtered.push(seg);
          }
        }
        return filtered.slice(0, 2).join(', ') || full || 'Saved Address';
      };
      const displayAddress = formatDisplayAddress(addr, fullAddrText);

      return `
        <div class="profile-addr-item ${addr.isDefault ? 'is-default' : ''}" data-id="${safeId}">
          <div class="profile-addr-top">
            <div class="profile-addr-tag-group">
              <span class="profile-tag-badge">${tagEmoji} ${safeTag}</span>
              ${addr.isDefault ? '<span class="profile-default-badge"><i class="fa-solid fa-star"></i> Default</span>' : ''}
            </div>
            <span class="profile-dist-badge" title="${dist} km from kitchen"><i class="fa-solid fa-location-dot"></i> ${dist} km</span>
          </div>
          <div class="profile-addr-contact">
            <strong>${safeName}</strong> • <span>${safePhone}</span>
          </div>
          <div class="profile-addr-street" title="${escapeHtml(fullAddrText)}">
            ${escapeHtml(displayAddress)}
          </div>
          <div class="profile-addr-actions">
            ${!addr.isDefault ? `<button type="button" class="btn-profile-set-default" data-id="${safeId}"><i class="fa-regular fa-star"></i> Set as Default</button>` : ''}
            <button type="button" class="btn-profile-edit-addr" data-id="${safeId}"><i class="fa-solid fa-pen"></i> Edit</button>
            <button type="button" class="btn-profile-del-addr" data-id="${safeId}"><i class="fa-solid fa-trash-can"></i> Delete</button>
          </div>
        </div>
      `;
    }).join('');

    profileAddressesList.querySelectorAll('.btn-profile-set-default').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-id');
        if (id) {
          dataService.setDefaultAddress(id, currentUser?.id, currentUser?.email);
          selectedAddressId = id;
          renderProfileAddresses();
          renderCheckoutAddresses();
          if (typeof updateCartUI === 'function') updateCartUI();
          else renderCartAddresses();
          showToast('⭐ Default delivery address updated!', 'success');
        }
      });
    });

    profileAddressesList.querySelectorAll('.btn-profile-edit-addr').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-id');
        if (id) {
          openAddressModal(id);
        }
      });
    });

    profileAddressesList.querySelectorAll('.btn-profile-del-addr').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-id');
        if (id && confirm('Delete this saved permanent address?')) {
          dataService.deleteUserAddress(id, currentUser?.id, currentUser?.email);
          if (selectedAddressId === id) {
            selectedAddressId = null;
          }
          renderProfileAddresses();
          renderCheckoutAddresses();
          if (typeof updateCartUI === 'function') updateCartUI();
          else renderCartAddresses();
          showToast('Delivery address removed', 'info');
        }
      });
    });

    warmAddressesRoadRoutes(addresses, cart);
  }

  // Address Triggers
  if (btnCartAddAddr) btnCartAddAddr.addEventListener('click', () => openAddressModal());
  if (btnCartAddFirstAddr) btnCartAddFirstAddr.addEventListener('click', () => openAddressModal());
  if (btnCartPromptSignin) btnCartPromptSignin.addEventListener('click', () => openAuthModal());
  if (btnProfileAddAddr) btnProfileAddAddr.addEventListener('click', () => openAddressModal());

  // Dropdown and mobile navigation links to addresses
  if (dropLinkAddresses) {
    dropLinkAddresses.addEventListener('click', (e) => {
      e.preventDefault();
      if (userDropdownCard) userDropdownCard.classList.remove('show');
      openAuthModal();
    });
  }

  if (mobileNavAddresses) {
    mobileNavAddresses.addEventListener('click', (e) => {
      e.preventDefault();
      closeMobileMenu();
      openAuthModal();
    });
  }

  // ==========================================
  // LIVE HERO DELIVERY DISTANCE & FRESH ETA PILL
  // Calculates actual road route distance & bike ETA (matching Google Maps street routes)
  // Strictly hidden before login and before adding an address
  // ==========================================
  async function updateHeroDeliveryDistanceBadge() {
    const heroDistanceBadge = document.getElementById('hero-distance-badge');
    const heroDistanceText = document.getElementById('hero-distance-text');
    const heroContent = document.querySelector('.hero-content');
    if (!heroDistanceBadge || !heroDistanceText) return;

    // 1. STRICT GUARD: Never show before customer login
    if (!currentUser) {
      heroDistanceBadge.style.display = 'none';
      heroDistanceText.innerHTML = '';
      if (heroContent) heroContent.classList.remove('has-distance-badge');
      return;
    }

    // 2. STRICT GUARD: Never show before adding delivery address
    const addresses = getCurrentAddresses();
    if (!Array.isArray(addresses) || addresses.length === 0) {
      heroDistanceBadge.style.display = 'none';
      heroDistanceText.innerHTML = '';
      if (heroContent) heroContent.classList.remove('has-distance-badge');
      return;
    }

    // 3. Determine currently active selected address
    const activeAddr = (selectedAddressId && addresses.find(a => a.id === selectedAddressId))
      || addresses.find(a => a.isDefault)
      || addresses[0];

    const lat = Number(activeAddr?.lat);
    const lng = Number(activeAddr?.lng);

    if (!activeAddr || isNaN(lat) || isNaN(lng) || (lat === 0 && lng === 0)) {
      heroDistanceBadge.style.display = 'none';
      heroDistanceText.innerHTML = '';
      if (heroContent) heroContent.classList.remove('has-distance-badge');
      return;
    }

    // 1. Instant synchronous road estimate for the logged-in user's actual address (0ms delay for zero layout shift)
    let syncRoadDist = (typeof dataService.calculateDistanceToRestaurant === 'function')
      ? dataService.calculateDistanceToRestaurant(lat, lng)
      : (Number(activeAddr.distanceKm) || 1.0);

    if (syncRoadDist === null || isNaN(syncRoadDist)) syncRoadDist = 1.0;

    const syncDistDisplay = (syncRoadDist < 1.0)
      ? `${Math.round(syncRoadDist * 1000)} m`
      : `${(Math.round(syncRoadDist * 10) / 10).toFixed(1)} km`;

    const activeSettings = typeof dataService.getSettings === 'function' ? dataService.getSettings() : {};
    const cleanActiveCidForPrep = (
      activeStorefrontCornerFilter &&
      activeStorefrontCornerFilter !== 'home' &&
      activeStorefrontCornerFilter !== 'all' &&
      activeStorefrontCornerFilter !== 'main'
    ) ? activeStorefrontCornerFilter : '';
    const syncBagPrep = computeBagPrepTimeRange(
      cart,
      dataService.getDishes(),
      dataService.getCornersMap(),
      activeSettings,
      cleanActiveCidForPrep
    );
    const syncEtaInfo = computeEstimatedDeliveryEta(syncRoadDist, activeSettings, syncBagPrep);
    const syncTimeStr = syncEtaInfo.shortLabel;

    const renderHeroDistanceHtml = (distDisplay, timeStr) => `
      <span class="hero-dist-segment">
        <svg class="hero-dist-icon dist-pin-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"></path>
          <circle cx="12" cy="10" r="3"></circle>
        </svg>
        <strong class="dist-highlight">${distDisplay}</strong>
        <span class="dist-label">away</span>
      </span>
      <span class="hero-dist-sep" aria-hidden="true">•</span>
      <span class="hero-dist-segment">
        <svg class="hero-dist-icon dist-bolt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9"></circle>
          <polyline points="12 7 12 12 15 14"></polyline>
        </svg>
        <strong class="eta-highlight">${timeStr}</strong>
      </span>`;

    heroDistanceText.innerHTML = renderHeroDistanceHtml(syncDistDisplay, syncTimeStr);
    heroDistanceBadge.title = `Includes ${syncEtaInfo.prepLabel} kitchen prep + ${syncEtaInfo.rideLabel} rider travel`;
    heroDistanceBadge.style.display = 'inline-flex';
    if (heroContent) heroContent.classList.add('has-distance-badge');

    // 2. Query actual turn-by-turn road route via street network (OSRM / OpenStreetMap)
    if (typeof dataService.calculateRoadRoute === 'function') {
      try {
        const roadRoute = await dataService.calculateRoadRoute(lat, lng);
        if (roadRoute && typeof roadRoute.distanceMeters === 'number') {
          if (roadRoute.source === 'osrm_live_road' && activeAddr.id && typeof dataService.updateAddressRoadDistance === 'function') {
            dataService.updateAddressRoadDistance(activeAddr.id, roadRoute.distanceKm);
          }
          // Verify user hasn't logged out or switched address while routing was fetching
          if (!currentUser) return;
          const freshAddresses = getCurrentAddresses();
          const currentCheck = (selectedAddressId && freshAddresses.find(a => a.id === selectedAddressId))
            || freshAddresses.find(a => a.isDefault)
            || freshAddresses[0];

          if (currentCheck && Math.abs(Number(currentCheck.lat) - lat) < 0.0001 && Math.abs(Number(currentCheck.lng) - lng) < 0.0001) {
            const meters = Math.round(roadRoute.distanceMeters);
            const liveDistDisplay = (meters < 1000)
              ? `${Math.round(meters / 10) * 10} m`
              : `${(Math.round((meters / 1000) * 10) / 10).toFixed(1)} km`;

            // Calculate total delivery ETA: Kitchen Preparing Time (configured in Hours) + bike transit minutes from road route
            const liveSettings = typeof dataService.getSettings === 'function' ? dataService.getSettings() : activeSettings;
            const liveActiveCid = (
              activeStorefrontCornerFilter &&
              activeStorefrontCornerFilter !== 'home' &&
              activeStorefrontCornerFilter !== 'all' &&
              activeStorefrontCornerFilter !== 'main'
            ) ? activeStorefrontCornerFilter : '';
            const liveBagPrep = computeBagPrepTimeRange(
              cart,
              dataService.getDishes(),
              dataService.getCornersMap(),
              liveSettings,
              liveActiveCid
            );
            const liveEtaInfo = computeEstimatedDeliveryEta({
              distanceKm: meters / 1000,
              durationMins: Math.max(3, roadRoute.durationMins || 4)
            }, liveSettings, liveBagPrep);
            const liveTimeStr = liveEtaInfo.shortLabel;

            heroDistanceText.innerHTML = renderHeroDistanceHtml(liveDistDisplay, liveTimeStr);
            heroDistanceBadge.title = `Includes ${liveEtaInfo.prepLabel} kitchen prep + ${liveEtaInfo.rideLabel} rider travel`;
          }
        }
      } catch (err) {
        // Keeps instant road estimate
      }
    }
  }

  // Hero delivery distance pill: subtle frosted pill with tactile jelly bounce (pure info)
  const heroDistanceBadge = document.getElementById('hero-distance-badge');
  if (heroDistanceBadge) {
    heroDistanceBadge.addEventListener('click', (e) => {
      e.preventDefault();
      heroDistanceBadge.classList.remove('jelly-pop');
      void heroDistanceBadge.offsetWidth;
      heroDistanceBadge.classList.add('jelly-pop');
    });
  }

  if (typeof dataService.on === 'function') {
    dataService.on('addresses', updateHeroDeliveryDistanceBadge);
  }

  const mobileNavMyOrders = document.getElementById('mobile-nav-my-orders');
  if (mobileNavMyOrders) {
    mobileNavMyOrders.addEventListener('click', (e) => {
      e.preventDefault();
      closeMobileMenuInternal();
      backNav.removeStepDirect('mobile-nav');
      openMyOrdersModal('all');
    });
  }

  function updateProfileStats() {
    const userPhone = getCurrentUserPhone();
    const userEmail = currentUser?.email || '';
    const userOrders = (typeof dataService.getCustomerOrders === 'function')
      ? dataService.getCustomerOrders(currentUser?.id, userEmail, userPhone).filter(o => o && o.status !== 'pending_payment')
      : [];
    const favCount = typeof getFavoriteDishIds === 'function' ? getFavoriteDishIds().size : 0;
    const addrs = typeof getCurrentAddresses === 'function' ? getCurrentAddresses() : [];

    const statOrdersCount = document.getElementById('profile-stat-orders-count');
    if (statOrdersCount) statOrdersCount.textContent = Array.isArray(userOrders) ? userOrders.length : 0;

    const statFavsCount = document.getElementById('profile-stat-favs-count');
    if (statFavsCount) statFavsCount.textContent = favCount;

    const addrSubText = document.getElementById('profile-addr-sub-text');
    if (addrSubText) {
      addrSubText.textContent = addrs.length > 0 
        ? `${addrs.length} saved address${addrs.length === 1 ? '' : 'es'}`
        : 'Manage your saved addresses';
    }

    const notifsSubText = document.getElementById('profile-notifs-sub-text');
    if (notifsSubText && 'Notification' in window) {
      if (Notification.permission === 'granted') {
        notifsSubText.textContent = 'Active (Live alerts enabled)';
      } else if (Notification.permission === 'denied') {
        notifsSubText.textContent = 'Blocked in browser settings';
      } else {
        notifsSubText.textContent = 'Tap to enable live order alerts';
      }
    }

    const activeOrders = (typeof dataService.getCustomerActiveOrders === 'function')
      ? dataService.getCustomerActiveOrders(currentUser?.id, userEmail, userPhone)
      : [];
    const profileTrackSubText = document.getElementById('profile-track-sub-text');
    if (profileTrackSubText) {
      if (activeOrders.length > 0) {
        profileTrackSubText.textContent = `${activeOrders.length} active delivery`;
      } else {
        profileTrackSubText.textContent = 'Live delivery status';
      }
    }

    if (typeof applyCustomAvatarToUI === 'function') {
      applyCustomAvatarToUI();
    }
  }

  function openAuthModalInternal() {
    if (authModalBackdrop) {
      authModalBackdrop.classList.add('open');
      syncPageScrollLock();
      updateProfileStats();
      if (typeof updateProfileHelpSupportUI === 'function') updateProfileHelpSupportUI();
    }
  }

  function openAuthModal() {
    if (modalMyOrdersBackdrop && modalMyOrdersBackdrop.classList.contains('open')) {
      closeMyOrdersModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('my-orders-modal');
      }
    }
    if (orderModalBackdrop && orderModalBackdrop.classList.contains('open')) {
      closeOrderModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('order-modal');
      }
    }
    if (offersModalBackdrop && offersModalBackdrop.classList.contains('open')) {
      closeOffersModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('offers-modal');
      }
    }
    if (mobileNavDrawer && mobileNavDrawer.classList.contains('open')) {
      closeMobileMenuInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('mobile-nav');
      }
    }
    openAuthModalInternal();
    backNav.pushStep('auth-modal', () => closeAuthModalInternal(), () => openAuthModalInternal());
  }

  function closeAuthModalInternal() {
    if (authModalBackdrop) {
      authModalBackdrop.classList.remove('open');
      syncPageScrollLock();
    }
  }

  function closeAuthModal(skipHistoryBack = false) {
    if (skipHistoryBack === true) {
      closeAuthModalInternal();
      backNav.removeStepDirect('auth-modal');
      return;
    }
    if (backNav.isTopStep('auth-modal')) {
      backNav.stepBack();
    } else {
      closeAuthModalInternal();
      backNav.removeStepDirect('auth-modal');
    }
  }

  if (authModalClose) authModalClose.addEventListener('click', closeAuthModal);
  if (btnGuestContinue) btnGuestContinue.addEventListener('click', closeAuthModal);
  if (authModalBackdrop) {
    authModalBackdrop.addEventListener('click', (e) => {
      if (e.target === authModalBackdrop) closeAuthModal();
    });
  }

  // Boundary scroll containment helper to prevent background scroll chaining on modals
  function attachModalScrollBoundaryGuard(backdropEl, cardEl) {
    if (!backdropEl || !cardEl) return;

    const resolveScrollTarget = (target) => {
      let node = target && target.nodeType === 1 ? target : target?.parentElement;
      while (node && node !== cardEl && node.nodeType === 1) {
        try {
          const overflowY = window.getComputedStyle(node).overflowY;
          if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) {
            return node;
          }
        } catch {}
        node = node.parentElement;
      }
      return (target && typeof target.closest === 'function' && target.closest('.profile-addresses-list, .cart-items-list, .cart-drawer-footer, .my-orders-list')) || cardEl;
    };

    // Prevent background scrolling when dragging outside the modal card
    backdropEl.addEventListener('touchmove', (e) => {
      if (!backdropEl.classList.contains('open')) return;
      if (e.target === backdropEl) {
        e.preventDefault();
      }
    }, { passive: false });

    // Prevent wheel overscroll chaining to window/body when hitting top or bottom boundary
    cardEl.addEventListener('wheel', (e) => {
      if (!backdropEl.classList.contains('open')) return;
      const scrollTarget = resolveScrollTarget(e.target);
      const atTop = scrollTarget.scrollTop <= 0;
      const atBottom = Math.ceil(scrollTarget.scrollTop + scrollTarget.clientHeight) >= scrollTarget.scrollHeight - 1;
      if ((atTop && e.deltaY < 0) || (atBottom && e.deltaY > 0)) {
        e.preventDefault();
      }
    }, { passive: false });

    // Prevent touch drag overscroll chaining to window/body when hitting boundaries
    let lastTouchY = 0;
    cardEl.addEventListener('touchstart', (e) => {
      if (!backdropEl.classList.contains('open')) return;
      if (e.touches && e.touches.length > 0) {
        lastTouchY = e.touches[0].clientY;
      }
    }, { passive: true });

    cardEl.addEventListener('touchmove', (e) => {
      if (!backdropEl.classList.contains('open')) return;
      if (!e.touches || e.touches.length === 0) return;
      const currentY = e.touches[0].clientY;
      const deltaY = currentY - lastTouchY;
      lastTouchY = currentY;

      const scrollTarget = resolveScrollTarget(e.target);
      const atTop = scrollTarget.scrollTop <= 0;
      const atBottom = Math.ceil(scrollTarget.scrollTop + scrollTarget.clientHeight) >= scrollTarget.scrollHeight - 1;

      if ((atTop && deltaY > 0) || (atBottom && deltaY < 0)) {
        e.preventDefault();
      }
    }, { passive: false });
  }

  attachModalScrollBoundaryGuard(authModalBackdrop, document.getElementById('auth-modal-card'));
  attachModalScrollBoundaryGuard(deleteAccountModalBackdrop, deleteAccountModalCard);
  attachModalScrollBoundaryGuard(modalMyOrdersBackdrop, document.getElementById('my-orders-modal-card') || document.querySelector('.my-orders-modal-card'));
  attachModalScrollBoundaryGuard(cartDrawerBackdrop, cartDrawer);

  // Profile Screen Action Listeners (Matching Reference Hub)
  const handleOpenMyOrdersFromProfile = (e) => {
    if (e) e.preventDefault();
    closeAuthModalInternal();
    openMyOrdersModal('all');
  };
  const profileStatOrdersBtn = document.getElementById('profile-stat-orders-btn');
  const profileQuickOrdersBtn = document.getElementById('profile-quick-orders-btn');
  if (profileStatOrdersBtn) profileStatOrdersBtn.addEventListener('click', handleOpenMyOrdersFromProfile);
  if (profileQuickOrdersBtn) profileQuickOrdersBtn.addEventListener('click', handleOpenMyOrdersFromProfile);

  const handleOpenFavoritesFromProfile = (e) => {
    if (e) e.preventDefault();
    closeAuthModal();
    const favCount = typeof getFavoriteDishIds === 'function' ? getFavoriteDishIds().size : 0;
    if (favCount === 0) {
      filterDishes('all');
      if (pillsWrap) {
        pillsWrap.querySelectorAll('.category-pill').forEach(p => {
          p.classList.toggle('active', p.getAttribute('data-filter') === 'all');
        });
      }
      showToast('No saved favorites yet! Tap ❤️ on any dish to save it.', 'info');
    } else {
      filterDishes('favorites');
      if (pillsWrap) {
        pillsWrap.querySelectorAll('.category-pill').forEach(p => p.classList.remove('active'));
      }
      showToast(`Showing ${favCount} favorite meal${favCount > 1 ? 's' : ''}! ❤️`, 'info');
    }
    const menuSec = document.getElementById('menu-section');
    if (menuSec) {
      setTimeout(() => {
        menuSec.scrollIntoView({ behavior: 'smooth' });
      }, 100);
    }
    setActiveCapsuleBtn(navBtnMenu);
  };
  const profileStatFavsBtn = document.getElementById('profile-stat-favs-btn');
  if (profileStatFavsBtn) profileStatFavsBtn.addEventListener('click', handleOpenFavoritesFromProfile);

  const handleOpenLiveTrackFromProfile = (e) => {
    if (e) e.preventDefault();
    closeAuthModalInternal();
    openOrderModal(null, false);
  };
  const profileQuickTrackBtn = document.getElementById('profile-quick-track-btn');
  if (profileQuickTrackBtn) profileQuickTrackBtn.addEventListener('click', handleOpenLiveTrackFromProfile);

  const profileItemAddressBtn = document.getElementById('profile-item-address-btn');
  const profileAddressesCard = document.getElementById('profile-addresses-card');
  const profileAddrChevron = document.getElementById('profile-addr-chevron');
  if (profileItemAddressBtn && profileAddressesCard) {
    profileItemAddressBtn.addEventListener('click', (e) => {
      e.preventDefault();
      const isHidden = profileAddressesCard.style.display === 'none' || getComputedStyle(profileAddressesCard).display === 'none';
      profileAddressesCard.style.display = isHidden ? 'block' : 'none';
      if (profileAddrChevron) {
        profileAddrChevron.style.transform = isHidden ? 'rotate(90deg)' : '';
        profileAddrChevron.style.color = isHidden ? '#FF5A26' : '';
      }
      if (isHidden) {
        renderProfileAddresses();
        profileAddressesCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  }

  const profileItemNotifsBtn = document.getElementById('profile-item-notifs-btn');
  if (profileItemNotifsBtn) {
    profileItemNotifsBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      if (!('Notification' in window)) {
        showToast('Push notifications are not supported on this browser.', 'info');
        return;
      }
      if (Notification.permission === 'granted') {
        const scopedOrderId = activeOrderId || '';
        const scopedPhone = scopedOrderId
          ? resolveCustomerPhoneForOrder(scopedOrderId)
          : String(currentUser?.phone || '').trim();
        const scopedTrackingToken = scopedOrderId ? resolveTrackingTokenForOrder(scopedOrderId) : '';
        getCustomerAccessTokenSafe().then((accessToken) =>
          syncActivePushSubscriptionForOrder({
            orderId: scopedOrderId,
            customerPhone: scopedPhone,
            trackingToken: scopedTrackingToken,
            accessToken
          })
        ).catch(() => {});
        showToast('🔔 Live order & delivery alerts are active!', 'success');
        updateProfileStats();
      } else if (Notification.permission === 'denied') {
        showToast('⚠️ Notifications are blocked in browser settings. Please allow notifications in site settings.', 'warning');
      } else {
        try {
          const scopedOrderId = activeOrderId || '';
          const scopedPhone = scopedOrderId
            ? resolveCustomerPhoneForOrder(scopedOrderId)
            : String(currentUser?.phone || '').trim();
          const scopedTrackingToken = scopedOrderId ? resolveTrackingTokenForOrder(scopedOrderId) : '';
          const accessToken = await getCustomerAccessTokenSafe();
          await subscribeOrderWebPush({
            orderId: scopedOrderId,
            customerPhone: scopedPhone,
            trackingToken: scopedTrackingToken,
            accessToken,
            requestPermission: true
          });
          if (getSystemNotificationPermission() === 'granted') {
            showToast('🔔 Notifications enabled! You will receive live order alerts.', 'success');
          } else {
            showToast('Notifications not enabled.', 'info');
          }
          updateProfileStats();
        } catch {
          showToast('Could not request notification permissions.', 'info');
        }
      }
    });
  }

  // Dynamically sync Help & Support phone number and WhatsApp links from Admin settings
  function updateProfileHelpSupportUI() {
    try {
      const settings = (typeof dataService !== 'undefined' && dataService.getSettings)
        ? dataService.getSettings()
        : {};
      const rawPhone = String(settings?.restaurantPhone || settings?.helpline || '+91 90366 24237').trim();
      const cleanDigits = rawPhone.replace(/\D/g, '');
      const waDigits = cleanDigits.length === 10
        ? `91${cleanDigits}`
        : (cleanDigits.startsWith('91') && cleanDigits.length === 12 ? cleanDigits : `91${cleanDigits.slice(-10)}`);
      const dialerPhone = cleanDigits.length === 10
        ? `+91${cleanDigits}`
        : (rawPhone.startsWith('+') ? rawPhone : `+${rawPhone}`);
      const displayPhone = (cleanDigits.length === 10 && !rawPhone.includes(' '))
        ? `+91 ${cleanDigits.slice(0, 5)} ${cleanDigits.slice(5)}`
        : rawPhone;
      const waUrl = `https://wa.me/${waDigits}?text=${encodeURIComponent('Hello Savera Paradise, I need help.')}`;
      const callUrl = `tel:${dialerPhone}`;

      // Update Authenticated Profile Help & Support
      const profileWaBtn = document.getElementById('profile-help-wa-btn');
      const profileWaNum = document.getElementById('profile-help-wa-number');
      const profileCallBtn = document.getElementById('profile-help-call-btn');
      const profileCallNum = document.getElementById('profile-help-call-number');

      if (profileWaBtn) {
        profileWaBtn.href = waUrl;
        profileWaBtn.setAttribute('aria-label', `Tap to WhatsApp ${displayPhone}`);
      }
      if (profileWaNum) profileWaNum.textContent = displayPhone;

      if (profileCallBtn) {
        profileCallBtn.href = callUrl;
        profileCallBtn.setAttribute('aria-label', `Tap to Call ${displayPhone}`);
      }
      if (profileCallNum) profileCallNum.textContent = displayPhone;

      // Update Guest Profile Help & Support
      const guestWaBtn = document.getElementById('guest-help-wa-btn');
      const guestWaNum = document.getElementById('guest-help-wa-number');
      const guestCallBtn = document.getElementById('guest-help-call-btn');
      const guestCallNum = document.getElementById('guest-help-call-number');

      if (guestWaBtn) {
        guestWaBtn.href = waUrl;
        guestWaBtn.setAttribute('aria-label', `Tap to WhatsApp ${displayPhone}`);
      }
      if (guestWaNum) guestWaNum.textContent = displayPhone;

      if (guestCallBtn) {
        guestCallBtn.href = callUrl;
        guestCallBtn.setAttribute('aria-label', `Tap to Call ${displayPhone}`);
      }
      if (guestCallNum) guestCallNum.textContent = displayPhone;
    } catch (err) {
      console.warn('[ProfileHelpSupport] Failed to sync help phone from settings:', err);
    }
  }

  // Collapsible Help & Support Dropdown (Authenticated Profile)
  const profileItemSupportBtn = document.getElementById('profile-item-support-btn');
  const profileSupportCard = document.getElementById('profile-support-card');
  const profileSupportChevron = document.getElementById('profile-support-chevron');
  if (profileItemSupportBtn && profileSupportCard) {
    profileItemSupportBtn.addEventListener('click', (e) => {
      e.preventDefault();
      const isHidden = profileSupportCard.style.display === 'none' || getComputedStyle(profileSupportCard).display === 'none';
      if (isHidden) {
        updateProfileHelpSupportUI();
      }
      profileSupportCard.style.display = isHidden ? 'block' : 'none';
      profileItemSupportBtn.setAttribute('aria-expanded', isHidden ? 'true' : 'false');
      if (profileSupportChevron) {
        profileSupportChevron.style.transform = isHidden ? 'rotate(90deg)' : '';
        profileSupportChevron.style.color = isHidden ? '#FF5A26' : '';
      }
      if (isHidden) {
        profileSupportCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  }

  const handleOpenAboutUs = (e) => {
    if (e) e.preventDefault();
    closeAuthModal();
    const aboutSec = document.getElementById('about-us');
    if (aboutSec) {
      setTimeout(() => {
        aboutSec.scrollIntoView({ behavior: 'smooth' });
      }, 150);
    }
  };
  const profileItemAboutBtn = document.getElementById('profile-item-about-btn');
  if (profileItemAboutBtn) profileItemAboutBtn.addEventListener('click', handleOpenAboutUs);

  const guestQuickTrackBtn = document.getElementById('guest-quick-track-btn');
  if (guestQuickTrackBtn) {
    guestQuickTrackBtn.addEventListener('click', (e) => {
      e.preventDefault();
      closeAuthModalInternal();
      if (backNav && typeof backNav.isTopStep === 'function' && backNav.isTopStep('auth-modal')) {
        backNav.replaceTopStep('order-modal', () => closeOrderModalInternal());
        openOrderModal(null, false, true);
      } else {
        if (backNav && typeof backNav.removeStepDirect === 'function') {
          backNav.removeStepDirect('auth-modal');
        }
        openOrderModal(null, false);
      }
    });
  }

  const guestQuickOffersBtn = document.getElementById('guest-quick-offers-btn');
  if (guestQuickOffersBtn) {
    guestQuickOffersBtn.addEventListener('click', (e) => {
      e.preventDefault();
      closeAuthModalInternal();
      if (backNav && typeof backNav.isTopStep === 'function' && backNav.isTopStep('auth-modal')) {
        backNav.replaceTopStep('offers-modal', () => closeOffersModalInternal());
        openOffersModal(true);
      } else {
        if (backNav && typeof backNav.removeStepDirect === 'function') {
          backNav.removeStepDirect('auth-modal');
        }
        openOffersModal();
      }
    });
  }

  // Collapsible Help & Support Dropdown (Guest Profile)
  const guestItemSupportBtn = document.getElementById('guest-item-support-btn');
  const guestSupportCard = document.getElementById('guest-support-card');
  const guestSupportChevron = document.getElementById('guest-support-chevron');
  if (guestItemSupportBtn && guestSupportCard) {
    guestItemSupportBtn.addEventListener('click', (e) => {
      e.preventDefault();
      const isHidden = guestSupportCard.style.display === 'none' || getComputedStyle(guestSupportCard).display === 'none';
      if (isHidden) {
        updateProfileHelpSupportUI();
      }
      guestSupportCard.style.display = isHidden ? 'block' : 'none';
      guestItemSupportBtn.setAttribute('aria-expanded', isHidden ? 'true' : 'false');
      if (guestSupportChevron) {
        guestSupportChevron.style.transform = isHidden ? 'rotate(90deg)' : '';
        guestSupportChevron.style.color = isHidden ? '#FF5A26' : '';
      }
      if (isHidden) {
        guestSupportCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  }

  const guestItemAboutBtn = document.getElementById('guest-item-about-btn');
  if (guestItemAboutBtn) guestItemAboutBtn.addEventListener('click', handleOpenAboutUs);

  // Initial sync of Help & Support action cards with restaurant helpline settings
  updateProfileHelpSupportUI();

  // ==========================================================================
  // 3D Profile Avatar & Gender Selector System (Cloudflare R2 smmtaj/profile)
  // ==========================================================================
  const R2_PROFILE_AVATARS = {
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
        key: 'profile/male/3D_Cowboy_Male_Avatar_Icon___Minimalist_Round_Profile_Picture-removebg-preview.png'
      },
      {
        id: 'male_orange',
        name: 'Orange Vibe',
        key: 'profile/male/3D_Male_Avatar_Icon_with_Orange_Hair___Minimalist_Round_Profile_Picture-removebg-preview.png'
      }
    ]
  };

  function getR2AvatarUrl(key) {
    if (!key) return '';
    return `/api/r2-image?key=${encodeURIComponent(key)}`;
  }

  const avatarModalBackdrop = document.getElementById('avatar-modal-backdrop');
  const avatarModalCard = document.getElementById('avatar-modal-card');
  const avatarModalClose = document.getElementById('avatar-modal-close');
  const avatarTabFemale = document.getElementById('avatar-tab-female');
  const avatarTabMale = document.getElementById('avatar-tab-male');
  const avatarGridFemale = document.getElementById('avatar-grid-female');
  const avatarGridMale = document.getElementById('avatar-grid-male');
  const btnSaveAvatar = document.getElementById('btn-save-avatar');
  const btnResetAvatar = document.getElementById('btn-reset-avatar');
  const profileItemAvatarBtn = document.getElementById('profile-item-avatar-btn');
  const profileHeroAvatarBtn = document.getElementById('profile-hero-avatar-btn');
  const guestItemAvatarBtn = document.getElementById('guest-item-avatar-btn');
  const profileGuestAvatarBtn = document.getElementById('profile-guest-avatar-btn');
  const profileAvatarSubText = document.getElementById('profile-avatar-sub-text');
  const guestAvatarSubText = document.getElementById('guest-avatar-sub-text');
  const profileAvatarPillPreview = document.getElementById('profile-avatar-pill-preview');
  const profileAvatarPillImg = document.getElementById('profile-avatar-pill-img');
  const authGuestAvatarImg = document.getElementById('auth-guest-avatar-img');

  let selectedGender = localStorage.getItem('savera_custom_gender') || 'female';
  let selectedAvatarKey = localStorage.getItem('savera_custom_avatar_key') || '';
  let selectedAvatarName = localStorage.getItem('savera_custom_avatar_name') || '';

  function renderAvatarGrids() {
    if (!avatarGridFemale || !avatarGridMale) return;

    function buildGridHTML(list, gender) {
      return list.map(item => {
        const isSelected = selectedAvatarKey === item.key;
        const imgUrl = getR2AvatarUrl(item.key);
        return `
          <div class="avatar-option-card ${isSelected ? 'selected' : ''}" data-key="${escapeHtml(item.key)}" data-gender="${gender}" data-name="${escapeHtml(item.name)}" role="button" tabindex="0">
            <div class="avatar-thumb-wrap">
              <img src="${imgUrl}" alt="${escapeHtml(item.name)}" class="avatar-thumb-img" loading="eager" decoding="async" onerror="this.onerror=null; this.src='/savera-logo.png';"/>
            </div>
            <span class="avatar-option-name">${escapeHtml(item.name)}</span>
            <div class="avatar-check-badge"><i class="fa-solid fa-check"></i></div>
          </div>
        `;
      }).join('');
    }

    avatarGridFemale.innerHTML = buildGridHTML(R2_PROFILE_AVATARS.female, 'female');
    avatarGridMale.innerHTML = buildGridHTML(R2_PROFILE_AVATARS.male, 'male');

    const allCards = [
      ...avatarGridFemale.querySelectorAll('.avatar-option-card'),
      ...avatarGridMale.querySelectorAll('.avatar-option-card')
    ];
    allCards.forEach(card => {
      const handleSelect = () => {
        allCards.forEach(c => c.classList.remove('selected'));
        card.classList.add('selected');
        selectedAvatarKey = card.getAttribute('data-key');
        selectedGender = card.getAttribute('data-gender');
        selectedAvatarName = card.getAttribute('data-name');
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

  function switchAvatarGenderTab(gender) {
    selectedGender = gender;
    if (avatarTabFemale) {
      avatarTabFemale.classList.toggle('active', gender === 'female');
      avatarTabFemale.setAttribute('aria-selected', gender === 'female' ? 'true' : 'false');
    }
    if (avatarTabMale) {
      avatarTabMale.classList.toggle('active', gender === 'male');
      avatarTabMale.setAttribute('aria-selected', gender === 'male' ? 'true' : 'false');
    }
    if (avatarGridFemale) avatarGridFemale.style.display = gender === 'female' ? 'grid' : 'none';
    if (avatarGridMale) avatarGridMale.style.display = gender === 'male' ? 'grid' : 'none';

    // When switching gender tab, if the current avatar is not in this tab, select default for this gender
    const currentList = R2_PROFILE_AVATARS[gender] || [];
    const belongsToTab = currentList.some(item => item.key === selectedAvatarKey);
    if (!belongsToTab && currentList.length > 0) {
      selectedAvatarKey = currentList[0].key;
      selectedAvatarName = currentList[0].name;
    }

    const allCards = [
      ...(avatarGridFemale ? avatarGridFemale.querySelectorAll('.avatar-option-card') : []),
      ...(avatarGridMale ? avatarGridMale.querySelectorAll('.avatar-option-card') : [])
    ];
    allCards.forEach(c => {
      c.classList.toggle('selected', c.getAttribute('data-key') === selectedAvatarKey);
    });
  }

  function applyCustomAvatarToUI() {
    const savedKey = localStorage.getItem('savera_custom_avatar_key');
    const savedGender = localStorage.getItem('savera_custom_gender');
    const savedName = localStorage.getItem('savera_custom_avatar_name');

    if (savedKey) {
      const avatarUrl = getR2AvatarUrl(savedKey);

      // 1. Profile modal hero avatar
      if (authModalAvatar) {
        authModalAvatar.src = avatarUrl;
        authModalAvatar.style.display = 'block';
        if (authModalLetter) authModalLetter.style.display = 'none';
      }

      // 2. Navigation bar header avatars
      if (userAvatarImg) {
        userAvatarImg.src = avatarUrl;
        userAvatarImg.style.display = 'block';
        if (userAvatarLetter) userAvatarLetter.style.display = 'none';
      }
      if (userDropAvatarImg) {
        userDropAvatarImg.src = avatarUrl;
        userDropAvatarImg.style.display = 'block';
        if (userDropAvatarLetter) userDropAvatarLetter.style.display = 'none';
      }

      // 3. Floating bottom capsule circle avatar
      if (circleAvatarImg) {
        circleAvatarImg.src = avatarUrl;
        circleAvatarImg.style.display = 'block';
        if (circleAvatarLetter) circleAvatarLetter.style.display = 'none';
      }

      // 3b. Header Greeting Avatar
      if (userGreetingAvatarImg) {
        userGreetingAvatarImg.src = avatarUrl;
        userGreetingAvatarImg.style.display = 'block';
        if (userGreetingAvatarFallback) userGreetingAvatarFallback.style.display = 'none';
      }

      // 4. Guest hero avatar
      if (authGuestAvatarImg) {
        authGuestAvatarImg.src = avatarUrl;
        authGuestAvatarImg.style.borderRadius = '50%';
        authGuestAvatarImg.style.objectFit = 'cover';
      }

      // 5. Preferences row
      if (profileAvatarSubText) {
        const genderLabel = (savedGender || '').charAt(0).toUpperCase() + (savedGender || '').slice(1);
        profileAvatarSubText.textContent = `${genderLabel} • ${savedName || '3D Avatar'}`;
      }
      if (guestAvatarSubText) {
        const genderLabel = (savedGender || '').charAt(0).toUpperCase() + (savedGender || '').slice(1);
        guestAvatarSubText.textContent = `${genderLabel} • ${savedName || '3D Avatar'}`;
      }
      if (profileAvatarPillPreview && profileAvatarPillImg) {
        profileAvatarPillImg.src = avatarUrl;
        profileAvatarPillPreview.style.display = 'inline-flex';
      }
    } else {
      if (profileAvatarSubText) profileAvatarSubText.textContent = 'Choose your 3D character';
      if (guestAvatarSubText) guestAvatarSubText.textContent = 'Choose your 3D character';
      if (profileAvatarPillPreview) profileAvatarPillPreview.style.display = 'none';
      if (authGuestAvatarImg) {
        authGuestAvatarImg.src = '/savera-logo.png';
        authGuestAvatarImg.style.borderRadius = '';
      }
    }
  }

  function openAvatarModalInternal() {
    if (avatarModalBackdrop) {
      selectedAvatarKey = localStorage.getItem('savera_custom_avatar_key') || '';
      selectedGender = localStorage.getItem('savera_custom_gender') || 'female';
      selectedAvatarName = localStorage.getItem('savera_custom_avatar_name') || '';

      renderAvatarGrids();
      switchAvatarGenderTab(selectedGender);

      if (btnResetAvatar) {
        const hasGooglePhoto = Boolean(currentUser && (
          currentUser.user_metadata?.avatar_url ||
          currentUser.user_metadata?.picture ||
          currentUser.avatar_url
        ));
        btnResetAvatar.style.display = (hasGooglePhoto && selectedAvatarKey) ? 'block' : 'none';
      }

      avatarModalBackdrop.classList.add('open');
      syncPageScrollLock();
    }
  }

  function openAvatarModal() {
    openAvatarModalInternal();
    backNav.pushStep('avatar-modal', () => closeAvatarModalInternal(), () => openAvatarModalInternal());
  }

  function closeAvatarModalInternal() {
    if (avatarModalBackdrop) {
      avatarModalBackdrop.classList.remove('open');
      syncPageScrollLock();
    }
  }

  function closeAvatarModal() {
    if (backNav && typeof backNav.isTopStep === 'function' && backNav.isTopStep('avatar-modal')) {
      backNav.stepBack();
    } else {
      closeAvatarModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('avatar-modal');
      }
    }
  }

  if (avatarModalClose) avatarModalClose.addEventListener('click', closeAvatarModal);
  if (avatarModalBackdrop) {
    avatarModalBackdrop.addEventListener('click', (e) => {
      if (e.target === avatarModalBackdrop) closeAvatarModal();
    });
  }

  if (avatarTabFemale) {
    avatarTabFemale.addEventListener('click', () => switchAvatarGenderTab('female'));
  }
  if (avatarTabMale) {
    avatarTabMale.addEventListener('click', () => switchAvatarGenderTab('male'));
  }

  if (btnSaveAvatar) {
    btnSaveAvatar.addEventListener('click', () => {
      if (!selectedAvatarKey) {
        const list = R2_PROFILE_AVATARS[selectedGender] || R2_PROFILE_AVATARS.female;
        const first = list[0];
        selectedAvatarKey = first.key;
        selectedAvatarName = first.name;
      }
      localStorage.setItem('savera_custom_avatar_key', selectedAvatarKey);
      localStorage.setItem('savera_custom_gender', selectedGender);
      localStorage.setItem('savera_custom_avatar_name', selectedAvatarName);
      applyCustomAvatarToUI();
      closeAvatarModal();
      showToast(`✨ Profile avatar updated: ${selectedAvatarName}!`, 'success');
    });
  }

  if (btnResetAvatar) {
    btnResetAvatar.addEventListener('click', () => {
      localStorage.removeItem('savera_custom_avatar_key');
      localStorage.removeItem('savera_custom_gender');
      localStorage.removeItem('savera_custom_avatar_name');
      selectedAvatarKey = '';
      applyCustomAvatarToUI();
      if (currentUser && typeof updateUserStateUI === 'function') {
        updateUserStateUI(currentUser);
      }
      if (currentUser && typeof updateProfileStats === 'function') {
        updateProfileStats();
      }
      closeAvatarModal();
      showToast('Reverted to your Google profile photo.', 'info');
    });
  }

  if (profileItemAvatarBtn) profileItemAvatarBtn.addEventListener('click', openAvatarModal);
  if (profileHeroAvatarBtn) profileHeroAvatarBtn.addEventListener('click', openAvatarModal);
  if (guestItemAvatarBtn) guestItemAvatarBtn.addEventListener('click', openAvatarModal);
  if (profileGuestAvatarBtn) profileGuestAvatarBtn.addEventListener('click', openAvatarModal);

  attachModalScrollBoundaryGuard(avatarModalBackdrop, avatarModalCard);

  // ==========================================================================
  // Post-Login Gender & 3D Avatar Onboarding Prompt Modal
  // ==========================================================================
  const genderPromptBackdrop = document.getElementById('gender-prompt-backdrop');
  const genderPromptCard = document.getElementById('gender-prompt-card');
  const genderPromptClose = document.getElementById('gender-prompt-close');
  const btnChooseFemale = document.getElementById('btn-choose-female');
  const btnChooseMale = document.getElementById('btn-choose-male');
  const btnSkipGender = document.getElementById('btn-skip-gender');

  function openGenderPromptModalInternal() {
    if (genderPromptBackdrop) {
      genderPromptBackdrop.classList.add('open');
      syncPageScrollLock();
    }
  }

  function openGenderPromptModal() {
    openGenderPromptModalInternal();
    if (backNav && typeof backNav.pushStep === 'function') {
      backNav.pushStep('gender-prompt', () => closeGenderPromptModalInternal(), () => openGenderPromptModalInternal());
    }
  }

  function closeGenderPromptModalInternal() {
    if (genderPromptBackdrop) {
      genderPromptBackdrop.classList.remove('open');
      syncPageScrollLock();
    }
  }

  function closeGenderPromptModal() {
    if (backNav && typeof backNav.isTopStep === 'function' && backNav.isTopStep('gender-prompt')) {
      backNav.stepBack();
    } else {
      closeGenderPromptModalInternal();
      if (backNav && typeof backNav.removeStepDirect === 'function') {
        backNav.removeStepDirect('gender-prompt');
      }
    }
  }

  function applyDefaultGenderAndAvatar(gender) {
    const isFemale = gender === 'female';
    const targetItem = isFemale ? R2_PROFILE_AVATARS.female[0] : R2_PROFILE_AVATARS.male[0];
    const targetGender = isFemale ? 'female' : 'male';

    localStorage.setItem('savera_custom_gender', targetGender);
    localStorage.setItem('savera_custom_avatar_key', targetItem.key);
    localStorage.setItem('savera_custom_avatar_name', targetItem.name);

    selectedGender = targetGender;
    selectedAvatarKey = targetItem.key;
    selectedAvatarName = targetItem.name;

    applyCustomAvatarToUI();
    if (currentUser && typeof updateUserStateUI === 'function') {
      updateUserStateUI(currentUser);
    }
    closeGenderPromptModal();

    const title = isFemale ? 'Female (Music Lover 🎧)' : 'Male (Audio Chill 🎧)';
    showToast(`✨ Profile avatar set to ${title}! You can change your avatar or gender preference anytime in Profile.`, 'success');
  }

  function checkAndShowGenderPrompt() {
    // If user already has chosen a gender, do not prompt
    if (localStorage.getItem('savera_custom_gender')) return;
    // If dismissed in this session, do not prompt again in same session
    if (sessionStorage.getItem('savera_gender_prompt_dismissed') === 'true') return;
    // Do not interrupt pending checkout
    if (pendingCheckoutAfterAuth || sessionStorage.getItem('quickbite_pending_checkout') === 'true') return;
    // If modal already open, skip
    if (genderPromptBackdrop && genderPromptBackdrop.classList.contains('open')) return;

    openGenderPromptModal();
  }

  if (btnChooseFemale) {
    btnChooseFemale.addEventListener('click', () => applyDefaultGenderAndAvatar('female'));
  }
  if (btnChooseMale) {
    btnChooseMale.addEventListener('click', () => applyDefaultGenderAndAvatar('male'));
  }
  if (btnSkipGender) {
    btnSkipGender.addEventListener('click', () => {
      sessionStorage.setItem('savera_gender_prompt_dismissed', 'true');
      closeGenderPromptModal();
      showToast('You can choose your 3D avatar anytime from Profile!', 'info');
    });
  }
  if (genderPromptClose) {
    genderPromptClose.addEventListener('click', () => {
      sessionStorage.setItem('savera_gender_prompt_dismissed', 'true');
      closeGenderPromptModal();
    });
  }
  if (genderPromptBackdrop) {
    genderPromptBackdrop.addEventListener('click', (e) => {
      if (e.target === genderPromptBackdrop) {
        sessionStorage.setItem('savera_gender_prompt_dismissed', 'true');
        closeGenderPromptModal();
      }
    });
  }

  attachModalScrollBoundaryGuard(genderPromptBackdrop, genderPromptCard);
  applyCustomAvatarToUI();

  // Open modal on Log In or Greeting / Avatar stack click
  if (btnLogin) btnLogin.addEventListener('click', openAuthModal);
  mobileLoginBtns.forEach(btn => btn.addEventListener('click', openAuthModal));
  if (userGreetingWrap) userGreetingWrap.addEventListener('click', openAuthModal);
  if (userAvatarStack) userAvatarStack.addEventListener('click', openAuthModal);

  // Toggle user profile dropdown (desktop navbar)
  if (btnUserProfile) {
    btnUserProfile.addEventListener('click', (e) => {
      e.stopPropagation();
      userDropdownCard.classList.toggle('show');
    });
  }

  // Close dropdown on click outside
  document.addEventListener('click', (e) => {
    if (userDropdownCard && !userDropdownCard.contains(e.target) && e.target !== btnUserProfile) {
      userDropdownCard.classList.remove('show');
    }
  });

  // Floating Marquee Handler for User Profile Name Pill
  function triggerNameFloatEffect() {
    const track = document.getElementById('user-name-track');
    const textEl = document.getElementById('user-name-text');
    if (!track || !textEl) return;

    // Reset first to accurately measure unconstrained text width
    track.classList.remove('floating');
    textEl.style.transform = '';
    track.style.removeProperty('--float-dist');
    track.style.removeProperty('--float-duration');

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const trackWidth = track.clientWidth;
        const textWidth = textEl.scrollWidth;
        const overflow = textWidth - trackWidth;

        if (overflow > 4) {
          track.classList.add('floating');
          const travelDist = overflow + 8;
          track.style.setProperty('--float-dist', `-${travelDist}px`);
          // Smooth travel speed (~18px/sec, clamped between 3.2s and 6.5s)
          const duration = Math.min(6.5, Math.max(3.2, 2.4 + (overflow / 18)));
          track.style.setProperty('--float-duration', `${duration.toFixed(1)}s`);
        } else {
          track.classList.remove('floating');
        }
      });
    });
  }

  window.addEventListener('resize', () => {
    if (currentUser) {
      triggerNameFloatEffect();
    }
  }, { passive: true });

  // Handle User UI State (Display User Name or Hi Guest)
  function updateUserStateUI(user) {
    currentUser = user;
    if (user) {
      if (btnLogin) btnLogin.style.display = 'none';
      if (userProfileMenu) userProfileMenu.style.display = 'none';

      const meta = user.user_metadata || {};
      const identities = Array.isArray(user.identities) ? user.identities : [];
      const googleIdentity = identities.find(i => i.provider === 'google') || identities[0];
      const identityData = googleIdentity?.identity_data || {};

      // Option 2: Smart Name Parser for email, OAuth, and custom profiles
      let resolvedFullName = (meta.full_name || meta.name || identityData.full_name || identityData.name || '').trim();

      if (!resolvedFullName && user.email) {
        const emailPrefix = (user.email.split('@')[0] || '').trim();
        // Remove numbers, clean punctuation separators like dots, underscores, hyphens
        const rawSegments = emailPrefix.replace(/[0-9]/g, '').split(/[._\-+]/).filter(s => s.length >= 2);
        if (rawSegments.length > 0) {
          resolvedFullName = rawSegments.map(s => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()).join(' ');
        } else {
          const rawLead = emailPrefix.split(/[._\-+]/)[0] || 'Foodie';
          resolvedFullName = rawLead.charAt(0).toUpperCase() + rawLead.slice(1);
        }
      }

      if (!resolvedFullName) resolvedFullName = 'Foodie';

      const nameParts = resolvedFullName.split(' ').filter(Boolean);
      const firstName = nameParts[0] || 'Foodie';
      const fullName = resolvedFullName;
      // In the fixed pill, display the full name (or first 2 parts if multi-word) so it floats smoothly
      const pillName = nameParts.length > 1 ? nameParts.slice(0, 2).join(' ') : firstName;
      const userInitial = (firstName || fullName || 'F').charAt(0).toUpperCase();
      const phone = (meta.phone || user.phone || identityData.phone || '').trim();

      // Retrieve Google avatar URL from all possible Supabase / Google OAuth fields
      const googleAvatarUrl = (
        meta.avatar_url ||
        meta.picture ||
        identityData.avatar_url ||
        identityData.picture ||
        user.avatar_url ||
        ''
      ).trim();

      const customAvatarKey = localStorage.getItem('savera_custom_avatar_key');
      const avatarUrl = customAvatarKey ? getR2AvatarUrl(customAvatarKey) : googleAvatarUrl;

      function updateAvatar(imgEl, letterEl, src, initial) {
        if (letterEl) {
          letterEl.textContent = initial;
        }
        if (!imgEl) return;
        imgEl.referrerPolicy = 'no-referrer';

        if (src) {
          imgEl.src = src;
          imgEl.onload = () => {
            imgEl.style.display = 'block';
            if (letterEl) letterEl.style.display = 'none';
          };
          imgEl.onerror = () => {
            console.warn('[Avatar] Failed to load image from:', src, '- using letter initial:', initial);
            imgEl.style.display = 'none';
            if (letterEl) letterEl.style.display = 'inline-flex';
          };
          imgEl.style.display = 'block';
          if (letterEl) letterEl.style.display = 'none';
        } else {
          imgEl.style.display = 'none';
          if (letterEl) letterEl.style.display = 'inline-flex';
        }
      }

      if (userNameText) {
        userNameText.textContent = pillName;
        triggerNameFloatEffect();
      }
      if (userDropName) userDropName.textContent = fullName;
      if (userDropEmail) userDropEmail.textContent = user.email || 'Savera Paradise Member';

      // 1. Header user profile button avatar
      updateAvatar(userAvatarImg, userAvatarLetter, avatarUrl, userInitial);

      // 2. Dropdown card avatar
      updateAvatar(userDropAvatarImg, userDropAvatarLetter, avatarUrl, userInitial);

      // 3. Auth modal avatar
      updateAvatar(authModalAvatar, authModalLetter, avatarUrl, userInitial);

      // 4. Update Menu Header Greeting & Avatar
      if (userGreetingTitle) {
        userGreetingTitle.textContent = `Hi ${firstName}`;
      }
      if (userGreetingAvatarImg) {
        userGreetingAvatarImg.referrerPolicy = 'no-referrer';
        if (avatarUrl) {
          userGreetingAvatarImg.src = avatarUrl;
        }
      }

      // 5. Standalone Floating Profile Action Button avatar (bottom bar)
      if (circleAvatarImg && circleAvatarLetter) {
        updateAvatar(circleAvatarImg, circleAvatarLetter, avatarUrl, userInitial);
        circleAvatarLetter.classList.add('has-name');
      }

      // Update Auth Modal View for Logged-In User
      if (authGuestView) authGuestView.style.display = 'none';
      if (authLoggedInView) authLoggedInView.style.display = 'block';
      if (authModalUserName) authModalUserName.textContent = `Hi, ${fullName}`;
      if (authModalUserEmail) authModalUserEmail.textContent = user.email || 'Savera Paradise Member';
      if (authModalUserPhone) {
        if (phone) {
          authModalUserPhone.style.display = 'inline-flex';
          authModalUserPhone.querySelector('span').textContent = phone;
        } else {
          authModalUserPhone.style.display = 'none';
        }
      }

      // Update mobile drawer button & bottom capsule profile label
      if (capsuleProfileLabel) capsuleProfileLabel.textContent = firstName || 'Profile';
      mobileLoginBtns.forEach(btn => {
        btn.textContent = `Hi, ${firstName} (Sign Out)`;
        btn.onclick = async (e) => {
          e.preventDefault();
          await handleSignOut();
        };
      });

      // Synchronize addresses & active order limits
      syncActiveUserContextToStorage();
      renderProfileAddresses();
      renderCheckoutAddresses();
      if (typeof updateCartUI === 'function') updateCartUI();
      else renderCartAddresses();
      renderCartOrderLimitUI();
      updateLiveOrderTrackPulse();
      updateProfileStats();

      // Trigger cloud sync if Supabase is connected
      dataService.syncUserAddressesFromSupabase(user.id, user.email).then(() => {
        syncActiveUserContextToStorage();
        renderProfileAddresses();
        renderCheckoutAddresses();
        if (typeof updateCartUI === 'function') updateCartUI();
        else renderCartAddresses();
        updateProfileStats();
        dataService.syncCustomerOrdersFromSupabase(user.id, user.email, getCurrentUserPhone()).then(() => {
          renderCartOrderLimitUI();
          updateLiveOrderTrackPulse();
          renderMyOrdersList();
          updateProfileStats();
          if (typeof renderRecentlyOrderedSection === 'function') renderRecentlyOrderedSection();
        });
      });
      dataService.syncCustomerOrdersFromSupabase(user.id, user.email, getCurrentUserPhone()).then(() => {
        renderCartOrderLimitUI();
        updateLiveOrderTrackPulse();
        renderMyOrdersList();
        updateProfileStats();
        if (typeof renderRecentlyOrderedSection === 'function') renderRecentlyOrderedSection();
      });
      if (typeof renderRecentlyOrderedSection === 'function') renderRecentlyOrderedSection();
    } else {
      syncActiveUserContextToStorage();
      updateProfileStats();
      if (typeof renderRecentlyOrderedSection === 'function') renderRecentlyOrderedSection();
      if (btnLogin) btnLogin.style.display = 'none';
      if (userProfileMenu) userProfileMenu.style.display = 'none';
      if (userDropdownCard) userDropdownCard.classList.remove('show');
      if (capsuleProfileLabel) capsuleProfileLabel.textContent = 'Profile';
      selectedAddressId = null;
      updateHeroDeliveryDistanceBadge();

      // Revert avatars to Guest
      if (userAvatarImg) userAvatarImg.style.display = 'none';
      if (userAvatarLetter) {
        userAvatarLetter.style.display = 'inline-flex';
        userAvatarLetter.textContent = 'G';
      }
      if (userDropAvatarImg) userDropAvatarImg.style.display = 'none';
      if (userDropAvatarLetter) {
        userDropAvatarLetter.style.display = 'inline-flex';
        userDropAvatarLetter.textContent = 'G';
      }
      if (authModalAvatar) authModalAvatar.style.display = 'none';
      if (authModalLetter) {
        authModalLetter.style.display = 'inline-flex';
        authModalLetter.textContent = 'G';
      }
      if (circleAvatarImg) circleAvatarImg.style.display = 'none';
      if (circleAvatarLetter) {
        circleAvatarLetter.style.display = 'inline-flex';
        circleAvatarLetter.classList.remove('has-name');
        circleAvatarLetter.innerHTML = `<svg class="circle-user-svg" viewBox="0 0 24 24" fill="currentColor" width="22" height="22">
          <path d="M12 12c2.7 0 4.8-2.1 4.8-4.8S14.7 2.4 12 2.4 7.2 4.5 7.2 7.2 9.3 12 12 12zm0 2.4c-3.2 0-9.6 1.6-9.6 4.8v2.4h19.2v-2.4c0-3.2-6.4-4.8-9.6-4.8z"/>
        </svg>`;
      }

      // Revert to Guest
      if (userGreetingTitle) {
        userGreetingTitle.textContent = 'Hi Guest';
      }
      const track = document.getElementById('user-name-track');
      if (track) {
        track.classList.remove('floating');
        track.style.removeProperty('--float-dist');
        track.style.removeProperty('--float-duration');
      }
      if (userGreetingAvatarImg) {
        userGreetingAvatarImg.src = 'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=100&auto=format&fit=crop&q=80';
      }

      // Revert Auth Modal View
      if (authGuestView) authGuestView.style.display = 'block';
      if (authLoggedInView) authLoggedInView.style.display = 'none';
      if (authModalUserPhone) authModalUserPhone.style.display = 'none';

      // Reset mobile drawer button
      mobileLoginBtns.forEach(btn => {
        btn.textContent = 'Log In / Sign Up';
        btn.onclick = openAuthModal;
      });

      renderProfileAddresses();
      renderCheckoutAddresses();
      if (typeof updateCartUI === 'function') updateCartUI();
      else renderCartAddresses();
      renderCartOrderLimitUI();
    updateLiveOrderTrackPulse();
      if (typeof dataService !== 'undefined' && typeof dataService.syncCustomerActiveOrders === 'function') {
        const guestPhone = typeof getCurrentUserPhone === 'function' ? getCurrentUserPhone() : '';
        const hasDeviceIds = typeof dataService.getMyOrderIds === 'function' && dataService.getMyOrderIds().length > 0;
        const hasCachedActive = typeof dataService.getCustomerActiveOrders === 'function'
          && dataService.getCustomerActiveOrders(null, '', guestPhone).length > 0;
        if (hasDeviceIds || hasCachedActive) {
          dataService.syncCustomerActiveOrders(false).then(() => {
            renderCartOrderLimitUI();
            updateLiveOrderTrackPulse();
            if (modalMyOrdersBackdrop && modalMyOrdersBackdrop.classList.contains('open')) {
              renderMyOrdersList();
            }
            if (orderModalBackdrop && orderModalBackdrop.classList.contains('open') && !isTrackingDeepLinkSyncing) {
              openOrderModal(activeOrderId || null, false, true, { isLoading: false, skipBackgroundSync: true });
            }
          }).catch(() => {});
        }
      }
    }
  }

  // Modal Sign Out Button Handler
  if (btnModalSignOut) {
    btnModalSignOut.addEventListener('click', async () => {
      await handleSignOut();
      closeAuthModal();
    });
  }

  function clearCustomerSessionAndStorage() {
    const customerLocalKeys = [
      'quickbite_custom_user',
      'quickbite_current_user',
      'quickbite_active_user_context',
      'quickbite_user_addresses',
      'quickbite_orders',
      'quickbite_my_order_ids',
      'quickbite_tracking_tokens',
      'quickbite_latest_incoming_order',
      'quickbite_order_status_sync',
      'quickbite_customer_alerted_statuses',
      'quickbite_cart',
      'quickbite_applied_promo',
      'quickbite_favorite_dishes',
      'quickbite_recent_order_timestamps',
      'savera_custom_gender',
      'savera_custom_avatar_key',
      'savera_custom_avatar_name',
      'savera_weekly_welcome_email_map',
      'savera_last_welcome_timestamp',
      'savera_pending_online_order'
    ];
    try {
      customerLocalKeys.forEach((key) => localStorage.removeItem(key));
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key && key.startsWith('sb-')) {
          localStorage.removeItem(key);
        }
      }
    } catch (storageErr) {
      console.warn('[Delete Account] localStorage cleanup warning:', storageErr);
    }

    const customerSessionKeys = [
      'savera_pending_online_order',
      'quickbite_pending_checkout',
      'savera_gender_prompt_dismissed'
    ];
    try {
      customerSessionKeys.forEach((key) => sessionStorage.removeItem(key));
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key && (key.startsWith('sb-') || key.startsWith('savera_route_'))) {
          sessionStorage.removeItem(key);
        }
      }
    } catch (sessionErr) {
      console.warn('[Delete Account] sessionStorage cleanup warning:', sessionErr);
    }

    cart = [];
    appliedPromo = null;
    selectedAddressId = null;
    currentUser = null;
    if (dataService) {
      dataService.ordersCache = null;
      dataService._lastUserAddressesSyncTime = 0;
    }
  }

  function resetDeleteAccountModalState() {
    if (deleteAccountConfirmCheckbox) {
      deleteAccountConfirmCheckbox.checked = false;
      deleteAccountConfirmCheckbox.disabled = false;
    }
    if (btnConfirmDeleteAccount) {
      btnConfirmDeleteAccount.disabled = true;
      btnConfirmDeleteAccount.innerHTML = '<i class="fa-solid fa-trash-can"></i><span>Delete Permanently</span>';
    }
    if (btnCancelDeleteAccount) btnCancelDeleteAccount.disabled = false;
    if (deleteAccountModalClose) deleteAccountModalClose.disabled = false;
    if (deleteAccountModalError) {
      deleteAccountModalError.textContent = '';
      deleteAccountModalError.style.display = 'none';
    }
  }

  function openDeleteAccountModalInternal() {
    if (!deleteAccountModalBackdrop) return;
    resetDeleteAccountModalState();
    deleteAccountModalBackdrop.classList.add('open');
    deleteAccountModalBackdrop.setAttribute('aria-hidden', 'false');
    syncPageScrollLock();
  }

  function openDeleteAccountModal() {
    if (!deleteAccountModalBackdrop) return;
    openDeleteAccountModalInternal();
    backNav.pushStep('delete-account-modal', () => closeDeleteAccountModalInternal(), () => openDeleteAccountModalInternal());
  }

  function closeDeleteAccountModalInternal() {
    if (!deleteAccountModalBackdrop) return;
    deleteAccountModalBackdrop.classList.remove('open');
    deleteAccountModalBackdrop.setAttribute('aria-hidden', 'true');
    syncPageScrollLock();
  }

  function closeDeleteAccountModal(skipHistoryBack = false) {
    if (isDeletingAccount && skipHistoryBack !== true) return;
    if (skipHistoryBack === true) {
      closeDeleteAccountModalInternal();
      backNav.removeStepDirect('delete-account-modal');
      return;
    }
    if (backNav.isTopStep('delete-account-modal')) {
      backNav.stepBack();
    } else {
      closeDeleteAccountModalInternal();
      backNav.removeStepDirect('delete-account-modal');
    }
  }

  if (btnOpenDeleteAccount) {
    btnOpenDeleteAccount.addEventListener('click', (e) => {
      e.preventDefault();
      openDeleteAccountModal();
    });
  }

  if (deleteAccountModalClose) {
    deleteAccountModalClose.addEventListener('click', () => {
      if (!isDeletingAccount) closeDeleteAccountModal();
    });
  }

  if (btnCancelDeleteAccount) {
    btnCancelDeleteAccount.addEventListener('click', () => {
      if (!isDeletingAccount) closeDeleteAccountModal();
    });
  }

  if (deleteAccountModalBackdrop) {
    deleteAccountModalBackdrop.addEventListener('click', (e) => {
      if (e.target === deleteAccountModalBackdrop && !isDeletingAccount) {
        closeDeleteAccountModal();
      }
    });
  }

  if (deleteAccountConfirmCheckbox) {
    deleteAccountConfirmCheckbox.addEventListener('change', () => {
      if (btnConfirmDeleteAccount && !isDeletingAccount) {
        btnConfirmDeleteAccount.disabled = !deleteAccountConfirmCheckbox.checked;
      }
      if (deleteAccountConfirmCheckbox.checked && deleteAccountModalError) {
        deleteAccountModalError.style.display = 'none';
      }
    });
  }

  if (btnConfirmDeleteAccount) {
    btnConfirmDeleteAccount.addEventListener('click', async () => {
      if (isDeletingAccount || !deleteAccountConfirmCheckbox || !deleteAccountConfirmCheckbox.checked) {
        return;
      }
      isDeletingAccount = true;
      btnConfirmDeleteAccount.disabled = true;
      btnConfirmDeleteAccount.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>Deleting Account...</span>';
      if (btnCancelDeleteAccount) btnCancelDeleteAccount.disabled = true;
      if (deleteAccountModalClose) deleteAccountModalClose.disabled = true;
      deleteAccountConfirmCheckbox.disabled = true;
      if (deleteAccountModalError) {
        deleteAccountModalError.textContent = '';
        deleteAccountModalError.style.display = 'none';
      }

      try {
        let session = null;
        try {
          const { data } = await supabase.auth.getSession();
          session = data?.session || null;
          if (!session?.access_token) {
            const { data: refreshed } = await supabase.auth.refreshSession();
            session = refreshed?.session || null;
          }
        } catch (sessionErr) {
          console.warn('[Delete Account] Failed to retrieve session:', sessionErr);
        }

        if (session?.access_token) {
          const resp = await fetch('/api/delete-account', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${session.access_token}`
            },
            body: JSON.stringify({
              action: 'delete_authenticated_account',
              confirm: true
            })
          });
          const payload = await resp.json().catch(() => ({}));
          if (!resp.ok || !payload?.success) {
            throw new Error(
              payload?.error || 'Could not delete your account right now. Please try again or email motionauralis@gmail.com.'
            );
          }
        } else if (!(isLocalhostEnv && (currentUser || localStorage.getItem('quickbite_custom_user')))) {
          throw new Error('Your login session expired. Please sign in again and retry account deletion.');
        }

        try {
          await supabase.auth.signOut({ scope: 'local' });
        } catch (signOutErr) {
          console.warn('[Delete Account SignOut]:', signOutErr);
        }

        clearCustomerSessionAndStorage();
        closeDeleteAccountModal(true);
        closeAuthModal(true);
        applyCustomAvatarToUI();
        updateUserStateUI(null);
        renderCart();
        showToast('Your Savera Paradise account has been permanently deleted.', 'info');
      } catch (err) {
        const message = err?.message || 'Unable to delete account right now. Please try again.';
        if (deleteAccountModalError) {
          deleteAccountModalError.textContent = message;
          deleteAccountModalError.style.display = 'block';
        }
        showToast(message, 'error');
      } finally {
        isDeletingAccount = false;
        if (deleteAccountConfirmCheckbox) deleteAccountConfirmCheckbox.disabled = false;
        if (btnCancelDeleteAccount) btnCancelDeleteAccount.disabled = false;
        if (deleteAccountModalClose) deleteAccountModalClose.disabled = false;
        if (btnConfirmDeleteAccount) {
          btnConfirmDeleteAccount.disabled = !(deleteAccountConfirmCheckbox && deleteAccountConfirmCheckbox.checked);
          btnConfirmDeleteAccount.innerHTML = '<i class="fa-solid fa-trash-can"></i><span>Delete Permanently</span>';
        }
      }
    });
  }

  const isLocalhostEnv = 
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1' ||
    window.location.hostname === '[::1]' ||
    window.location.hostname.includes('localhost');

  // Update button text and show cloud test link if on localhost
  const btnGoogleSigninText = document.getElementById('btn-google-signin-text');
  const authDevSwitchRow = document.getElementById('auth-dev-switch-row');
  const btnDevCloudOAuth = document.getElementById('btn-dev-cloud-oauth');

  if (isLocalhostEnv) {
    if (btnGoogleSigninText) {
      btnGoogleSigninText.textContent = 'Continue with Google (Localhost)';
    }
    if (authDevSwitchRow) {
      authDevSwitchRow.style.display = 'block';
    }
  }

  // 1-Click Google OAuth Trigger (Sign-In with Google)
  if (btnGoogleSignin) {
    btnGoogleSignin.addEventListener('click', async () => {
      // 1. LOCALHOST ENVIRONMENT: Stay on localhost, 0 external redirects to live site!
      if (isLocalhostEnv) {
        const googleUser = {
          id: `google_local_${Date.now()}`,
          email: 'foodie.google@gmail.com',
          user_metadata: {
            full_name: 'Local Customer',
            name: 'Local Customer',
            email: 'foodie.google@gmail.com',
            avatar_url: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=100&auto=format&fit=crop&q=80',
            provider: 'google'
          }
        };

        try {
          localStorage.setItem('quickbite_custom_user', JSON.stringify(googleUser));
        } catch {}

        updateUserStateUI(googleUser);
        const willResumeCheckout = Boolean(pendingCheckoutAfterAuth || sessionStorage.getItem('quickbite_pending_checkout') === 'true');
        closeAuthModal(willResumeCheckout);
        showToast('👋 Welcome! Signed in on Localhost.', 'success');

        if (willResumeCheckout) {
          pendingCheckoutAfterAuth = false;
          sessionStorage.removeItem('quickbite_pending_checkout');
          const addresses = getCurrentAddresses();
          if (addresses.length === 0) {
            pendingCheckoutAfterAddress = true;
            openAddressModal();
            showToast('📍 Adding a delivery address is mandatory. Please pin your location on the map.', 'info');
          } else {
            openCheckoutModal();
            showToast('✅ Signed in on Localhost! Please confirm your address & payment method to checkout.', 'success');
          }
        } else {
          setTimeout(() => {
            checkAndShowGenderPrompt();
          }, 500);
        }
        return;
      }

      // 2. LIVE PRODUCTION ENVIRONMENT: Stay on live site
      try {
        btnGoogleSignin.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Connecting to Google...';
        btnGoogleSignin.disabled = true;

        if (pendingCheckoutAfterAuth) {
          sessionStorage.setItem('quickbite_pending_checkout', 'true');
        }

        const targetRedirect = window.location.origin ? `${window.location.origin}/` : window.location.href;

        const { data, error } = await supabase.auth.signInWithOAuth({
          provider: 'google',
          options: {
            redirectTo: targetRedirect
          }
        });

        if (error) throw error;
      } catch (err) {
        console.warn('[Google Auth]: Supabase OAuth error:', err);
        showToast('Google Sign-In error. Please try again.', 'error');
        btnGoogleSignin.innerHTML = `
          <svg class="google-svg-icon" viewBox="0 0 24 24" width="22" height="22">
            <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
            <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
            <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/>
            <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/>
          </svg>
          <span id="btn-google-signin-text">Continue with Google</span>
        `;
        btnGoogleSignin.disabled = false;
      }
    });
  }

  // Cloud OAuth Trigger for optional real-account localhost testing
  if (btnDevCloudOAuth) {
    btnDevCloudOAuth.addEventListener('click', async () => {
      try {
        btnDevCloudOAuth.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Connecting to Cloud Google OAuth...';
        btnDevCloudOAuth.disabled = true;

        if (pendingCheckoutAfterAuth) {
          sessionStorage.setItem('quickbite_pending_checkout', 'true');
        }

        // Pass return_to so index.html forwards back to localhost with tokens
        const targetRedirect = window.location.origin ? `${window.location.origin}/` : window.location.href;

        const { data, error } = await supabase.auth.signInWithOAuth({
          provider: 'google',
          options: {
            redirectTo: targetRedirect
          }
        });

        if (error) throw error;
      } catch (err) {
        console.warn('[Cloud OAuth Error]:', err);
        showToast('Sign-in error. Please try again.', 'error');
        btnDevCloudOAuth.disabled = false;
        btnDevCloudOAuth.innerHTML = '<i class="fa-solid fa-cloud"></i> Test Real Google OAuth (Cloud)';
      }
    });
  }

  // Unified Sign Out Function
  async function handleSignOut() {
    try {
      await supabase.auth.signOut();
    } catch (err) {
      console.warn('[Auth SignOut Error]:', err);
    }
    localStorage.removeItem('quickbite_custom_user');
    localStorage.removeItem('quickbite_active_user_context');
    localStorage.removeItem('savera_custom_gender');
    localStorage.removeItem('savera_custom_avatar_key');
    localStorage.removeItem('savera_custom_avatar_name');
    sessionStorage.removeItem('savera_gender_prompt_dismissed');
    applyCustomAvatarToUI();
    // Preserve quickbite_my_order_ids and quickbite_tracking_tokens for ongoing order tracking on device
    updateUserStateUI(null);
    showToast('Signed out successfully. Browsing as Guest.', 'info');
  }

  // Sign out trigger
  if (btnSignOut) {
    btnSignOut.addEventListener('click', handleSignOut);
  }

  const WEEKLY_WELCOME_EMAIL_STORAGE_KEY = 'savera_weekly_welcome_email_map';
  const WEEKLY_WELCOME_EMAIL_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
  const welcomeEmailInFlight = new Set();

  async function triggerWeeklyWelcomeEmail(session) {
    try {
      const accessToken = session?.access_token;
      const email = String(session?.user?.email || '').trim().toLowerCase();
      if (!accessToken || !email || email === 'foodie.google@gmail.com' || email === 'customer@saveraparadise.com') {
        return;
      }
      if (welcomeEmailInFlight.has(email)) return;

      const now = Date.now();
      let cacheMap = {};
      try {
        cacheMap = JSON.parse(localStorage.getItem(WEEKLY_WELCOME_EMAIL_STORAGE_KEY) || '{}') || {};
      } catch {
        cacheMap = {};
      }
      const lastCheckedAt = Number(cacheMap[email] || 0);
      if (lastCheckedAt > 0 && (now - lastCheckedAt) < WEEKLY_WELCOME_EMAIL_COOLDOWN_MS) {
        return;
      }

      welcomeEmailInFlight.add(email);
      try {
        const resp = await fetch('/api/customer-email', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`
          },
          body: JSON.stringify({ action: 'send_welcome' })
        });
        if (resp.ok) {
          const data = await resp.json().catch(() => ({}));
          if (data?.sent || data?.throttled) {
            cacheMap[email] = now;
            try {
              localStorage.setItem(WEEKLY_WELCOME_EMAIL_STORAGE_KEY, JSON.stringify(cacheMap));
            } catch {}
          }
        }
      } finally {
        welcomeEmailInFlight.delete(email);
      }
    } catch {}
  }

  // Initialize Auth Session & Realtime State Listener
  async function initAuth() {
    try {
      const hadOAuthCallbackParams = Boolean(
        (window.location.hash && window.location.hash.includes('access_token=')) ||
        (window.location.search && window.location.search.includes('code='))
      );
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.user) {
        updateUserStateUI(session.user);
        if (hadOAuthCallbackParams) {
          triggerWeeklyWelcomeEmail(session);
        }
        if (sessionStorage.getItem('quickbite_pending_checkout') === 'true') {
          pendingCheckoutAfterAddress = false;
          sessionStorage.removeItem('quickbite_pending_checkout');
          try {
            await dataService.syncUserAddressesFromSupabase(session.user.id, session.user.email);
          } catch {}
          const addresses = getCurrentAddresses();
          if (addresses.length === 0) {
            pendingCheckoutAfterAddress = true;
            openAddressModal();
            showToast('📍 Adding a delivery address is mandatory. Please pin your location on the map.', 'info');
          } else {
            openCartDrawer();
          }
        } else {
          setTimeout(() => {
            checkAndShowGenderPrompt();
          }, 1200);
        }
      } else {
        const storedCustom = localStorage.getItem('quickbite_custom_user');
        if (storedCustom) {
          try {
            updateUserStateUI(JSON.parse(storedCustom));
          } catch {
            updateUserStateUI(null);
          }
        } else {
          updateUserStateUI(null);
        }
      }

      supabase.auth.onAuthStateChange((event, session) => {
        if ((event === 'SIGNED_IN' || event === 'USER_UPDATED') && session?.user) {
          localStorage.removeItem('quickbite_custom_user');
          const willResumeCheckout = Boolean(pendingCheckoutAfterAuth || sessionStorage.getItem('quickbite_pending_checkout') === 'true');
          updateUserStateUI(session.user);
          closeAuthModal(willResumeCheckout);

          // Clean up OAuth tokens from URL so mobile browsers maintain clean app state
          if (window.location.hash && (window.location.hash.includes('access_token=') || window.location.hash.includes('error='))) {
            try {
              window.history.replaceState(null, document.title, window.location.pathname + window.location.search);
            } catch {}
          }

          const name = session.user.user_metadata?.full_name?.split(' ')[0] || session.user.user_metadata?.name?.split(' ')[0] || 'Friend';
          const LAST_WELCOME_KEY = 'savera_last_welcome_timestamp';
          const WELCOME_COOLDOWN_MS = 48 * 60 * 60 * 1000; // 48 hours cooldown
          const lastWelcome = localStorage.getItem(LAST_WELCOME_KEY);
          const now = Date.now();
          if (!lastWelcome || (now - Number(lastWelcome)) >= WELCOME_COOLDOWN_MS) {
            showToast(`👋 Welcome back, ${name}!`, 'success');
            localStorage.setItem(LAST_WELCOME_KEY, String(now));
          }
          if (event === 'SIGNED_IN') {
            triggerWeeklyWelcomeEmail(session);
          }

          if (pendingCheckoutAfterAuth || sessionStorage.getItem('quickbite_pending_checkout') === 'true') {
            pendingCheckoutAfterAuth = false;
            sessionStorage.removeItem('quickbite_pending_checkout');
            (async () => {
              try {
                await dataService.syncUserAddressesFromSupabase(session.user.id, session.user.email);
              } catch {}
              const addresses = getCurrentAddresses();
              if (addresses.length === 0) {
                pendingCheckoutAfterAddress = true;
                openAddressModal();
                showToast('📍 Adding a delivery address is mandatory. Please pin your location on the map.', 'info');
              } else {
                openCheckoutModal();
                showToast('✅ Signed in with Google! Please confirm your address & payment method to checkout.', 'success');
              }
            })();
          } else if (event === 'SIGNED_IN') {
            setTimeout(() => {
              checkAndShowGenderPrompt();
            }, 600);
          }
        } else if (event === 'SIGNED_OUT') {
          localStorage.removeItem('quickbite_custom_user');
          updateUserStateUI(null);
        }
      });
    } catch (e) {
      console.warn('[Auth] Session check skipped:', e);
      const storedCustom = localStorage.getItem('quickbite_custom_user');
      if (storedCustom) {
        try {
          updateUserStateUI(JSON.parse(storedCustom));
        } catch {
          updateUserStateUI(null);
        }
      } else {
        updateUserStateUI(null);
      }
    }
  }

  initAuth();

  // Newsletter subscription
  const newsletterForm = document.getElementById('newsletter-form');
  if (newsletterForm) {
    newsletterForm.addEventListener('submit', (e) => {
      e.preventDefault();
      showToast('🎉 Thank you for subscribing! Your $5 off code is SENT to your inbox.', 'success');
      newsletterForm.reset();
    });
  }

  // ==========================================
  // STORE TIMINGS & KITCHEN RUSH SYNC (HOMEPAGE)
  // ==========================================
  const storeMaintenanceBanner = document.getElementById('store-maintenance-banner');
  const maintenanceBannerHeadline = document.getElementById('maintenance-banner-headline');
  const maintenanceBannerSub = document.getElementById('maintenance-banner-sub');
  const maintenanceBannerTimer = document.getElementById('maintenance-banner-timer');
  const storeRushBanner = document.getElementById('store-rush-banner');
  const rushBannerTimer = document.getElementById('rush-banner-timer');
  const rushBannerReason = document.getElementById('rush-banner-reason');
  const homeStatusTag = document.getElementById('restaurant-status-tag');
  const homeStatusDot = document.getElementById('home-status-dot');
  const homeStatusText = document.getElementById('home-status-text');
  const heroClosedTitleLine1 = document.getElementById('hero-closed-title-line1');
  const heroClosedTitleLine2 = document.getElementById('hero-closed-title-line2');
  const heroClosedHours = document.getElementById('hero-closed-hours');
  const heroClosedHint = document.getElementById('hero-closed-hint');
  const heroClosedIconBadge = document.getElementById('hero-closed-icon-badge');
  const heroCtaTextEl = btnHeroOrder ? btnHeroOrder.querySelector('.gs-cta-text') : null;
  const menuClosedStrip = document.getElementById('menu-closed-strip');
  const menuClosedStripIcon = document.getElementById('menu-closed-strip-icon');
  const menuClosedStripTitle = document.getElementById('menu-closed-strip-title');
  const menuClosedStripSub = document.getElementById('menu-closed-strip-sub');
  const menuClosedStripBadge = document.getElementById('menu-closed-strip-badge');

  function getClosedStateIconSvg(mode) {
    if (mode === 'maintenance') {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path></svg>';
    }
    if (mode === 'closed_night') {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"></path><path d="M19 3v4"></path><path d="M21 5h-4"></path></svg>';
    }
    if (mode === 'rush_paused') {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>';
    }
    if (mode === 'manual_paused') {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><line x1="10" y1="9" x2="10" y2="15"></line><line x1="14" y1="9" x2="14" y2="15"></line></svg>';
    }
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v4"></path><path d="m4.93 10.93 1.41 1.41"></path><path d="M2 18h2"></path><path d="M20 18h2"></path><path d="m19.07 10.93-1.41 1.41"></path><path d="M22 22H2"></path><path d="m8 6 4-4 4 4"></path><path d="M16 18a4 4 0 0 0-8 0"></path></svg>';
  }

  let storeStatusInterval = null;
  let storeClockInterval = null;
  let wasStoreClosedOnPreviousTick = null;

  function ensureStoreStatusTicker(shouldFastTick) {
    if (shouldFastTick) {
      if (storeClockInterval) {
        clearInterval(storeClockInterval);
        storeClockInterval = null;
      }
      if (!storeStatusInterval && !document.hidden) {
        storeStatusInterval = setInterval(updateStoreStatusUI, 1000);
      }
    } else {
      if (storeStatusInterval) {
        clearInterval(storeStatusInterval);
        storeStatusInterval = null;
      }
      // Clock schedule ticker: check every 30 seconds so storefront automatically flips between Open and Closed
      if (!storeClockInterval && !document.hidden) {
        storeClockInterval = setInterval(updateStoreStatusUI, 30000);
      }
    }
  }

  function getStoreClosedDisplayInfo(settings, maintenanceInfo = null) {
    const activeMaint = (maintenanceInfo && typeof maintenanceInfo === 'object')
      ? maintenanceInfo
      : ((typeof dataService.getMaintenanceStatus === 'function') ? dataService.getMaintenanceStatus() : { active: false });

    if (activeMaint && activeMaint.active) {
      const untilLabel = activeMaint.untilLabel || '12:30 PM';
      const safeUntilHtml = escapeHtml(untilLabel);
      const humanStr = activeMaint.humanStr || '0m 0s';
      const humanShort = activeMaint.humanShort || '0m';
      const clockStr = activeMaint.clockStr || untilLabel;
      return {
        closedMode: 'maintenance',
        headline: activeMaint.headline || 'We Are Under Maintenance',
        emoji: '🛠️',
        bannerText: activeMaint.message || `We are under maintenance. Please do not order till ${untilLabel}.`,
        pillText: `<span class="status-pill-lead">Under Maintenance</span><span class="status-pill-sep" aria-hidden="true">·</span><span class="status-pill-countdown">Resumes <strong>${safeUntilHtml}</strong> (${humanStr})</span>`,
        heroTitleLine1: activeMaint.heroTitleLine1 || 'We Are Under',
        heroTitleLine2: activeMaint.heroTitleLine2 || 'Maintenance',
        heroHoursText: activeMaint.shortNotice || `Do not order till ${untilLabel}`,
        heroHintText: activeMaint.subtext || `Browse our menu freely • Ordering resumes at ${untilLabel} IST`,
        menuStripSub: `${activeMaint.shortNotice || `Do not order till ${untilLabel}`} • Save items to your basket`,
        menuBadgeText: `Opens ${untilLabel} (${humanShort})`,
        buttonText: `🛠️ Maintenance — Do Not Order Till ${untilLabel}`,
        toastText: `🛠️ ${activeMaint.message || `We are under maintenance. Please do not order till ${untilLabel}.`}`,
        openTimeStr: untilLabel,
        closeTimeStr: (settings.closeTime || '11:00 PM').trim(),
        hasTimer: activeMaint.remainingSeconds > 0,
        showBannerTimer: false,
        clockStr,
        humanStr,
        humanShort,
        remainingSeconds: activeMaint.remainingSeconds
      };
    }

    const openTimeStr = (settings.openTime || '11:00 AM').trim();
    const closeTimeStr = (settings.closeTime || '11:00 PM').trim();

    function parseTimeToMinutes(str, defaultMins) {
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

    const openMinutes = parseTimeToMinutes(openTimeStr, 660);
    const closeMinutes = parseTimeToMinutes(closeTimeStr, 1380);

    const now = (typeof getNowInIST === 'function') ? getNowInIST(new Date()) : new Date();
    const currentMinutes = now.getHours() * 60 + now.getMinutes();
    const currentSeconds = now.getSeconds();

    let hasTimer = false;
    let remainingSeconds = 0;
    let closedMode = 'closed_night';
    let headline = 'Kitchen Closed';
    let emoji = '🌙';
    let bannerText = '';
    let pillText = '';
    let heroTitleLine1 = 'Kitchen is';
    let heroTitleLine2 = 'Closed Now';
    let heroHoursText = '';
    let heroHintText = 'Browse dishes & save your basket';
    let menuStripSub = '';
    let menuBadgeText = '';
    let buttonText = 'Kitchen Closed';
    let toastText = '';

    // Determine if store is closed due to clock schedule
    let isClockClosed = false;
    if (openMinutes < closeMinutes) {
      isClockClosed = currentMinutes < openMinutes || currentMinutes >= closeMinutes;
    } else if (openMinutes > closeMinutes) {
      isClockClosed = currentMinutes >= closeMinutes && currentMinutes < openMinutes;
    }

    const isMasterOff = settings.storeOpen === false;

    if (isClockClosed || isMasterOff) {
      // Calculate remaining minutes until next open window
      let minutesUntilOpen = 0;
      if (openMinutes < closeMinutes) {
        if (currentMinutes < openMinutes) {
          minutesUntilOpen = openMinutes - currentMinutes;
        } else {
          minutesUntilOpen = (1440 - currentMinutes) + openMinutes;
        }
      } else {
        // Overnight window (e.g. Open 9:00 PM, Close 2:00 AM)
        if (currentMinutes >= closeMinutes && currentMinutes < openMinutes) {
          minutesUntilOpen = openMinutes - currentMinutes;
        } else {
          minutesUntilOpen = (1440 - currentMinutes) + openMinutes;
        }
      }

      remainingSeconds = Math.max(0, minutesUntilOpen * 60 - currentSeconds);
      hasTimer = remainingSeconds > 0;

      const hrs = Math.floor(remainingSeconds / 3600);
      const mins = Math.floor((remainingSeconds % 3600) / 60);
      const secs = remainingSeconds % 60;

      const clockStr = hrs > 0
        ? `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
        : `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

      const humanStr = hrs > 0
        ? `${hrs}h ${mins}m ${secs}s`
        : `${mins}m ${secs}s`;

      const humanShort = hrs > 0
        ? `${hrs}h ${mins}m`
        : `${mins}m`;

      const hoursRangeText = `Open from ${openTimeStr} to ${closeTimeStr}`;
      const safeOpenHtml = escapeHtml(openTimeStr);

      // 1. Daytime / Before opening hours
      if (isClockClosed && currentMinutes < openMinutes && (openMinutes < closeMinutes || currentMinutes >= closeMinutes)) {
        closedMode = 'opening_soon';
        headline = 'Kitchen Opening Soon';
        emoji = '☀️';
        pillText = `<span class="status-pill-lead">Opening Soon</span><span class="status-pill-sep" aria-hidden="true">·</span><span class="status-pill-countdown">Reopens in <strong>${humanStr}</strong></span>`;
        heroTitleLine1 = 'Kitchen Opens';
        heroTitleLine2 = `at ${openTimeStr}`;
        heroHintText = 'Browse dishes & save your basket for opening time';
        menuBadgeText = `Opens in ${humanStr}`;
        buttonText = `⏳ Opens in ${humanStr} (${openTimeStr})`;
        toastText = `⏳ The kitchen opens today at ${openTimeStr} (in ${humanShort}). Your items will stay saved in your basket!`;
      }
      // 2. Overnight / After closeTime
      else if (isClockClosed) {
        closedMode = 'closed_night';
        headline = 'Kitchen Closed for the Night';
        emoji = '🌙';
        pillText = `<span class="status-pill-lead">Closed Tonight</span><span class="status-pill-sep" aria-hidden="true">·</span><span class="status-pill-countdown">Opens ${safeOpenHtml} (${humanShort})</span>`;
        heroTitleLine1 = 'Closed for';
        heroTitleLine2 = 'the Night';
        heroHintText = `Reopens tomorrow at ${openTimeStr} • Save dishes to basket`;
        menuBadgeText = `Opens ${openTimeStr}`;
        buttonText = `⏳ Reopens Tomorrow at ${openTimeStr} (${humanShort})`;
        toastText = `🌙 The kitchen reopens tomorrow at ${openTimeStr} (in ${humanShort}). You can customize your basket!`;
      }
      // 3. Within operating hours, but master toggle is switched OFF manually
      else {
        closedMode = 'manual_paused';
        headline = 'Kitchen Temporarily Closed';
        emoji = '🕒';
        pillText = `<span class="status-pill-lead">Kitchen Paused</span><span class="status-pill-sep" aria-hidden="true">·</span><span class="status-pill-countdown">Resuming Shortly</span>`;
        heroTitleLine1 = 'Temporarily';
        heroTitleLine2 = 'Closed Now';
        heroHintText = 'Browse our menu • Ordering resumes shortly';
        menuBadgeText = 'Resuming Shortly';
        buttonText = `⏸️ Orders Temporarily Paused`;
        toastText = settings.storeClosedReason || `Orders are temporarily paused. Our kitchen will resume taking orders shortly!`;
        hasTimer = false;
      }

      const rawClosedReason = (settings.storeClosedReason || '').trim();
      const hasCustomReason = Boolean(
        rawClosedReason &&
        !/^the kitchen is currently closed for orders\.?$/i.test(rawClosedReason) &&
        !rawClosedReason.toLowerCase().includes('closed for the night') &&
        !rawClosedReason.toLowerCase().includes('reopen tomorrow')
      );

      if (hasCustomReason) {
        bannerText = rawClosedReason.includes(openTimeStr) && rawClosedReason.includes(closeTimeStr)
          ? rawClosedReason
          : `${rawClosedReason} • ${hoursRangeText}.`;
        heroHoursText = rawClosedReason;
        heroHintText = hoursRangeText;
        menuStripSub = bannerText;
      } else {
        bannerText = `The kitchen is currently closed for orders. ${hoursRangeText}.`;
        heroHoursText = hoursRangeText;
        menuStripSub = `${hoursRangeText} • Save items to your basket`;
      }

      return {
        closedMode,
        headline,
        emoji,
        bannerText,
        pillText,
        heroTitleLine1,
        heroTitleLine2,
        heroHoursText,
        heroHintText,
        menuStripSub,
        menuBadgeText,
        buttonText,
        toastText,
        openTimeStr,
        closeTimeStr,
        hasTimer,
        showBannerTimer: false,
        clockStr,
        humanStr,
        humanShort,
        remainingSeconds
      };
    }

    return {
      closedMode,
      headline,
      emoji,
      bannerText,
      pillText,
      heroTitleLine1,
      heroTitleLine2,
      heroHoursText,
      heroHintText,
      menuStripSub,
      menuBadgeText,
      buttonText,
      toastText,
      openTimeStr,
      closeTimeStr,
      hasTimer: false,
      showBannerTimer: false
    };
  }

  function updateStoreStatusUI() {
    const settings = dataService.getSettings();
    const maintenanceInfo = (typeof dataService.getMaintenanceStatus === 'function')
      ? dataService.getMaintenanceStatus()
      : { active: false };
    const isMaintenance = Boolean(maintenanceInfo && maintenanceInfo.active);
    const isClosed = isMaintenance || settings.storeOpen === false || (typeof dataService.isStoreOpen === 'function' && !dataService.isStoreOpen());
    const isPaused = !isClosed && settings.isRushPaused && settings.pauseUntil && Date.now() < settings.pauseUntil;

    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.classList.toggle('savera-maintenance-active', isMaintenance);
    }

    const activeHeroSection = heroSection || document.getElementById('hero-section');
    if (activeHeroSection) {
      activeHeroSection.classList.toggle('is-kitchen-closed', Boolean(isClosed));
      activeHeroSection.classList.remove('closed-mode-opening', 'closed-mode-night', 'closed-mode-paused', 'closed-mode-maintenance');
    }

    // Toast customer when kitchen automatically flips from Closed -> Open
    if (wasStoreClosedOnPreviousTick === true && !isClosed && !isPaused) {
      if (typeof showToast === 'function') {
        showToast('🎉 The kitchen is now OPEN! You can proceed to checkout.', 'success');
      }
      renderCart();
    }
    wasStoreClosedOnPreviousTick = Boolean(isClosed || isPaused);

    if (isClosed) {
      const closedInfo = getStoreClosedDisplayInfo(settings, maintenanceInfo);
      ensureStoreStatusTicker(closedInfo.hasTimer);

      if (activeHeroSection) {
        if (closedInfo.closedMode === 'maintenance') activeHeroSection.classList.add('closed-mode-maintenance');
        else if (closedInfo.closedMode === 'opening_soon') activeHeroSection.classList.add('closed-mode-opening');
        else if (closedInfo.closedMode === 'closed_night') activeHeroSection.classList.add('closed-mode-night');
        else activeHeroSection.classList.add('closed-mode-paused');
      }

      if (storeMaintenanceBanner) {
        if (isMaintenance) {
          storeMaintenanceBanner.style.display = 'block';
          if (maintenanceBannerHeadline) {
            maintenanceBannerHeadline.textContent = `We are under maintenance — please do not order till ${closedInfo.openTimeStr}`;
          }
          if (maintenanceBannerSub) {
            maintenanceBannerSub.textContent = maintenanceInfo.subtext || `You can browse our menu freely. Ordering resumes automatically at ${closedInfo.openTimeStr} IST.`;
          }
          if (maintenanceBannerTimer) {
            maintenanceBannerTimer.textContent = closedInfo.clockStr || closedInfo.openTimeStr;
          }
        } else {
          storeMaintenanceBanner.style.display = 'none';
        }
      }

      if (storeRushBanner) {
        // Unified closed showcase renders cleanly inside the hero; keep top rush banner reserved for live rush pauses
        storeRushBanner.style.display = 'none';
        const headline = storeRushBanner.querySelector('.rush-banner-headline');
        const flame = storeRushBanner.querySelector('.rush-banner-flame');
        const countdown = storeRushBanner.querySelector('.rush-banner-countdown');
        if (headline) headline.textContent = closedInfo.headline;
        if (flame) flame.textContent = closedInfo.emoji;
        if (countdown) {
          if (closedInfo.showBannerTimer) {
            countdown.style.display = 'flex';
            if (rushBannerTimer) rushBannerTimer.textContent = closedInfo.clockStr;
          } else {
            countdown.style.display = 'none';
          }
        }
        if (rushBannerReason) {
          rushBannerReason.textContent = closedInfo.bannerText;
        }
      }
      if (homeStatusTag) {
        homeStatusTag.classList.toggle('is-opening-soon', closedInfo.closedMode === 'opening_soon');
        homeStatusTag.classList.toggle('is-closed-night', closedInfo.closedMode === 'closed_night');
        homeStatusTag.classList.toggle('is-manual-paused', closedInfo.closedMode === 'manual_paused' || closedInfo.closedMode === 'maintenance');
      }
      if (homeStatusDot) {
        homeStatusDot.classList.remove('paused');
        homeStatusDot.classList.add('closed');
      }
      if (homeStatusText) {
        homeStatusText.innerHTML = closedInfo.pillText;
      }

      if (heroClosedTitleLine1) heroClosedTitleLine1.textContent = closedInfo.heroTitleLine1;
      if (heroClosedTitleLine2) heroClosedTitleLine2.textContent = closedInfo.heroTitleLine2;
      if (heroClosedHours) heroClosedHours.textContent = closedInfo.heroHoursText;
      if (heroClosedHint) heroClosedHint.textContent = closedInfo.heroHintText;
      if (heroClosedIconBadge && heroClosedIconBadge.dataset.mode !== closedInfo.closedMode) {
        heroClosedIconBadge.dataset.mode = closedInfo.closedMode;
        heroClosedIconBadge.innerHTML = getClosedStateIconSvg(closedInfo.closedMode);
      }
      if (heroCtaTextEl) heroCtaTextEl.textContent = 'Browse Menu';

      if (menuClosedStrip) {
        menuClosedStrip.style.display = 'flex';
        menuClosedStrip.classList.toggle('is-closed-night', closedInfo.closedMode === 'closed_night');
        if (menuClosedStripIcon && menuClosedStripIcon.dataset.mode !== closedInfo.closedMode) {
          menuClosedStripIcon.dataset.mode = closedInfo.closedMode;
          menuClosedStripIcon.innerHTML = getClosedStateIconSvg(closedInfo.closedMode);
        }
        if (menuClosedStripTitle) menuClosedStripTitle.textContent = closedInfo.headline;
        if (menuClosedStripSub) menuClosedStripSub.textContent = closedInfo.menuStripSub;
        if (menuClosedStripBadge) menuClosedStripBadge.textContent = closedInfo.menuBadgeText;
      }

      // Update basket drawer checkout button to countdown state
      if (btnCheckout) {
        btnCheckout.classList.add('disabled-closed');
      }
      if (btnCheckoutLabel) {
        btnCheckoutLabel.textContent = closedInfo.buttonText;
      } else if (btnCheckout) {
        btnCheckout.textContent = closedInfo.buttonText;
      }
      if (checkoutArrowIcon) checkoutArrowIcon.style.display = 'none';
    } else if (isPaused) {
      ensureStoreStatusTicker(true);
      if (storeMaintenanceBanner) storeMaintenanceBanner.style.display = 'none';
      if (storeRushBanner) {
        const headline = storeRushBanner.querySelector('.rush-banner-headline');
        const flame = storeRushBanner.querySelector('.rush-banner-flame');
        const countdown = storeRushBanner.querySelector('.rush-banner-countdown');
        if (headline) headline.textContent = 'High Kitchen Rush in Progress!';
        if (flame) flame.textContent = '⚡';
        if (countdown) countdown.style.display = 'flex';
      }
      const remainingMs = Math.max(0, settings.pauseUntil - Date.now());
      const totalSecs = Math.floor(remainingMs / 1000);
      const mins = Math.floor(totalSecs / 60);
      const secs = totalSecs % 60;
      const timeStr = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

      // Show top rush banner
      if (storeRushBanner) storeRushBanner.style.display = 'block';
      if (rushBannerTimer) rushBannerTimer.textContent = timeStr;
      if (rushBannerReason) {
        rushBannerReason.textContent = settings.pauseReason || 'Orders are temporarily paused so our chefs can maintain peak quality. Resuming shortly:';
      }

      // Update hero status tag
      if (homeStatusTag) {
        homeStatusTag.classList.remove('is-opening-soon', 'is-closed-night', 'is-manual-paused');
      }
      if (homeStatusDot) {
        homeStatusDot.classList.remove('closed');
        homeStatusDot.classList.add('paused');
      }
      if (homeStatusText) {
        homeStatusText.innerHTML = `<strong>⚡ Kitchen Rush:</strong> Orders resume in <strong>${mins}m ${secs}s</strong>`;
      }
      if (heroCtaTextEl) heroCtaTextEl.textContent = 'Browse Menu';

      if (menuClosedStrip) {
        menuClosedStrip.style.display = 'flex';
        menuClosedStrip.classList.remove('is-closed-night');
        if (menuClosedStripIcon && menuClosedStripIcon.dataset.mode !== 'rush_paused') {
          menuClosedStripIcon.dataset.mode = 'rush_paused';
          menuClosedStripIcon.innerHTML = getClosedStateIconSvg('rush_paused');
        }
        if (menuClosedStripTitle) menuClosedStripTitle.textContent = 'High Kitchen Rush in Progress';
        if (menuClosedStripSub) menuClosedStripSub.textContent = settings.pauseReason || 'Orders are temporarily paused so our chefs maintain peak quality.';
        if (menuClosedStripBadge) menuClosedStripBadge.textContent = `Resumes in ${mins}m ${secs}s`;
      }

      // Update checkout button to rush paused state
      if (btnCheckout) {
        btnCheckout.classList.add('disabled-closed');
      }
      if (btnCheckoutLabel) {
        btnCheckoutLabel.textContent = `⏸️ Rush Paused (${mins}m ${secs}s left)`;
      } else if (btnCheckout) {
        btnCheckout.textContent = `⏸️ Rush Paused (${mins}m ${secs}s left)`;
      }
      if (checkoutArrowIcon) checkoutArrowIcon.style.display = 'none';
    } else {
      ensureStoreStatusTicker(false);
      // Hide top maintenance banner, rush banner & menu closed strip
      if (storeMaintenanceBanner) storeMaintenanceBanner.style.display = 'none';
      if (storeRushBanner) {
        storeRushBanner.style.display = 'none';
        const countdown = storeRushBanner.querySelector('.rush-banner-countdown');
        if (countdown) countdown.style.display = 'flex';
      }
      if (menuClosedStrip) {
        menuClosedStrip.style.display = 'none';
        menuClosedStrip.classList.remove('is-closed-night');
      }

      // Update hero status tag & CTA
      if (homeStatusTag) {
        homeStatusTag.classList.remove('is-opening-soon', 'is-closed-night', 'is-manual-paused');
      }
      if (homeStatusDot) {
        homeStatusDot.classList.remove('paused');
        homeStatusDot.classList.remove('closed');
      }
      if (heroCtaTextEl) heroCtaTextEl.textContent = 'Order Now';
      if (homeStatusText) {
        const openT = settings.openTime || '11:00 AM';
        const closeT = settings.closeTime || '11:00 PM';
        const defaultHoursNotice = `Open Now: ${openT} – ${closeT} • Delivery & Pickup`;
        let rawNotice = (settings.statusNotice && settings.statusNotice.trim()) || '';
        if (!rawNotice || /^Open Now(\s*[:–-].*)?$/i.test(rawNotice)) {
          rawNotice = defaultHoursNotice;
        }
        const colonIdx = rawNotice.indexOf(':');
        if (colonIdx !== -1) {
          const prefix = escapeHtml(rawNotice.slice(0, colonIdx).trim());
          const rest = escapeHtml(rawNotice.slice(colonIdx + 1).trim());
          homeStatusText.innerHTML = `<strong>${prefix}:</strong> ${rest}`;
        } else {
          homeStatusText.textContent = rawNotice;
        }
      }

      // Restore checkout button when open
      if (btnCheckout) {
        btnCheckout.classList.remove('disabled-closed');
      }
      if (checkoutArrowIcon) checkoutArrowIcon.style.display = 'inline';
      if (btnCheckoutLabel && !btnCheckout?.classList.contains('disabled-sold-out') && !btnCheckout?.classList.contains('disabled-min-order') && !btnCheckout?.classList.contains('disabled-limit')) {
        btnCheckoutLabel.textContent = 'Proceed to Checkout';
      } else if (btnCheckout && !btnCheckoutLabel && !btnCheckout?.classList.contains('disabled-sold-out') && !btnCheckout?.classList.contains('disabled-min-order') && !btnCheckout?.classList.contains('disabled-limit')) {
        btnCheckout.textContent = 'Proceed to Checkout';
      }
    }
  }

  let isRecoveringPendingPayment = false;
  let lastPendingRecoveryCheckAt = 0;
  let forceRecoveryPollerOnNextCheck = false;

  async function recoverPendingOnlinePaymentIfAny() {
    if (typeof window === 'undefined' || isRecoveringPendingPayment) return;
    const now = Date.now();
    if (now - lastPendingRecoveryCheckAt < 5000) return;
    const shouldStartPoller = forceRecoveryPollerOnNextCheck;
    forceRecoveryPollerOnNextCheck = false;

    let rawPending = null;
    try {
      rawPending = sessionStorage.getItem('savera_pending_online_order') || localStorage.getItem('savera_pending_online_order');
    } catch {}
    if (!rawPending) return;

    let pendingDraft = null;
    try {
      pendingDraft = JSON.parse(rawPending);
    } catch {
      try {
        sessionStorage.removeItem('savera_pending_online_order');
        localStorage.removeItem('savera_pending_online_order');
      } catch {}
      return;
    }

    const cfOrderId = String(pendingDraft?.cfOrderId || '').trim();
    const orderId = String(pendingDraft?.id || '').trim();
    const createdAtMs = Number(pendingDraft?.createdAt || 0);
    if (!cfOrderId || (createdAtMs > 0 && now - createdAtMs > 2 * 60 * 60 * 1000)) {
      try {
        sessionStorage.removeItem('savera_pending_online_order');
        localStorage.removeItem('savera_pending_online_order');
      } catch {}
      return;
    }

    const existingLocal = (typeof dataService?.getOrders === 'function' ? dataService.getOrders() : [])
      .find(o => o && String(o.id).replace(/^#/, '') === orderId.replace(/^#/, ''));
    if (existingLocal && existingLocal.status && existingLocal.status !== 'pending_payment') {
      try {
        sessionStorage.removeItem('savera_pending_online_order');
        localStorage.removeItem('savera_pending_online_order');
      } catch {}
      return;
    }

    try {
      const urlParams = new URLSearchParams(window.location.search);
      if (urlParams.get('payment_return') === '1' && urlParams.get('cf_order_id') === cfOrderId) {
        return;
      }
    } catch {}

    isRecoveringPendingPayment = true;
    lastPendingRecoveryCheckAt = now;
    try {
      const res = await fetch('/api/cashfree-create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'verify_payment',
          cfOrderId,
          orderId,
          trackingToken: pendingDraft.trackingToken
        })
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.paid) {
        await finalizeVerifiedOnlineOrder(data.order, pendingDraft, orderId);
      } else if (res.ok && data && !data.paid) {
        const txStatus = String(data.paymentStatus || '').toUpperCase();
        const checkoutBtnBusy = Boolean(typeof btnPlaceOrderFinal !== 'undefined' && btnPlaceOrderFinal && btnPlaceOrderFinal.disabled);
        if (!checkoutBtnBusy && ['USER_DROPPED', 'FAILED', 'CANCELLED', 'TERMINATED', 'EXPIRED'].includes(txStatus)) {
          try {
            sessionStorage.removeItem('savera_pending_online_order');
            localStorage.removeItem('savera_pending_online_order');
          } catch {}
        } else if (shouldStartPoller && !checkoutBtnBusy && !activePaymentRecoveryTimer && typeof startOnlinePaymentRecoveryPoller === 'function') {
          startOnlinePaymentRecoveryPoller(pendingDraft, orderId, cfOrderId, pendingDraft.trackingToken || '');
        }
      }
    } catch {} finally {
      isRecoveringPendingPayment = false;
    }
  }

  let isRecoveringMidPay = false;
  let lastMidPayRecoveryCheckAt = 0;

  async function recoverPendingMidPayIfAny() {
    if (typeof window === 'undefined' || isRecoveringMidPay) return;
    if (isRedirectingMidPay) {
      resetMidPayButtonsState();
    }
    const now = Date.now();
    if (now - lastMidPayRecoveryCheckAt < 3500) return;

    let rawMid = null;
    try {
      rawMid = sessionStorage.getItem('savera_pending_mid_pay') || localStorage.getItem('savera_pending_mid_pay');
    } catch {}
    if (!rawMid) return;

    let midDraft = null;
    try {
      midDraft = JSON.parse(rawMid);
    } catch {
      try {
        sessionStorage.removeItem('savera_pending_mid_pay');
        localStorage.removeItem('savera_pending_mid_pay');
      } catch {}
      return;
    }

    const cfOrderId = String(midDraft?.cfOrderId || '').trim();
    const orderId = String(midDraft?.orderId || '').trim();
    const ts = Number(midDraft?.ts || 0);
    if (!cfOrderId || (ts > 0 && now - ts > 2 * 60 * 60 * 1000)) {
      try {
        sessionStorage.removeItem('savera_pending_mid_pay');
        localStorage.removeItem('savera_pending_mid_pay');
      } catch {}
      resetMidPayButtonsState();
      return;
    }

    try {
      const urlParams = new URLSearchParams(window.location.search);
      if (urlParams.get('payment_return') === '1' && urlParams.get('cf_order_id') === cfOrderId) {
        return;
      }
    } catch {}

    const existingLocal = (typeof dataService?.getOrders === 'function' ? dataService.getOrders() : [])
      .find(o => o && String(o.id || '').replace(/^#/, '') === orderId.replace(/^#/, ''));
    if (existingLocal && isOrderPaidOnline(existingLocal)) {
      try {
        sessionStorage.removeItem('savera_pending_mid_pay');
        localStorage.removeItem('savera_pending_mid_pay');
      } catch {}
      resetMidPayButtonsState();
      return;
    }

    isRecoveringMidPay = true;
    lastMidPayRecoveryCheckAt = now;
    try {
      const headers = { 'Content-Type': 'application/json' };
      try {
        if (supabase && supabase.auth && typeof supabase.auth.getSession === 'function') {
          const { data: sessData } = await supabase.auth.getSession();
          if (sessData?.session?.access_token) headers['Authorization'] = `Bearer ${sessData.session.access_token}`;
        }
      } catch {}
      const res = await fetch('/api/cashfree-create-order', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: 'verify_payment',
          cfOrderId,
          orderId,
          trackingToken: midDraft.trackingToken || ''
        })
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.conflictRefundInitiated) {
        try {
          sessionStorage.removeItem('savera_pending_mid_pay');
          localStorage.removeItem('savera_pending_mid_pay');
        } catch {}
        resetMidPayButtonsState();
        showToast(`⚠️ ${data.message || 'Order was already settled; automatic refund initiated.'}`, 'warning');
      } else if (res.ok && data?.paid) {
        await finalizeMidDeliveryOnlinePayment(data.order, data.orderId || orderId);
        resetMidPayButtonsState();
      } else if (res.ok && data && !data.paid) {
        const txStatus = String(data.paymentStatus || '').toUpperCase();
        if (['USER_DROPPED', 'FAILED', 'CANCELLED', 'TERMINATED', 'EXPIRED'].includes(txStatus)) {
          try {
            sessionStorage.removeItem('savera_pending_mid_pay');
            localStorage.removeItem('savera_pending_mid_pay');
          } catch {}
        }
        resetMidPayButtonsState();
      }
    } catch {
      resetMidPayButtonsState();
    } finally {
      isRecoveringMidPay = false;
    }
  }

  // Auto-pause background timer when tab is hidden, resume on focus
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (storeStatusInterval) { clearInterval(storeStatusInterval); storeStatusInterval = null; }
      if (storeClockInterval) { clearInterval(storeClockInterval); storeClockInterval = null; }
    } else {
      syncPageScrollLock();
      updateStoreStatusUI();
      recoverPendingOnlinePaymentIfAny();
      recoverPendingMidPayIfAny();
    }
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('popstate', () => {
      syncPageScrollLock();
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => syncPageScrollLock());
      }
    });
    window.addEventListener('pageshow', (evt) => {
      syncPageScrollLock();
      let hasPendingOnlineDraft = false;
      try {
        hasPendingOnlineDraft = Boolean(
          sessionStorage.getItem('savera_pending_online_order') ||
          localStorage.getItem('savera_pending_online_order')
        );
      } catch {}
      if (evt?.persisted || isSubmittingOrder || hasPendingOnlineDraft) {
        if (evt?.persisted || isSubmittingOrder) {
          resetCheckoutSubmitState(Boolean(evt?.persisted));
        }
        lastPendingRecoveryCheckAt = 0;
        forceRecoveryPollerOnNextCheck = true;
        recoverPendingOnlinePaymentIfAny();
      }
      if (evt?.persisted || isRedirectingMidPay || isProcessingMidPay) {
        resetMidPayButtonsState();
        recoverPendingMidPayIfAny();
      }
    });
    setTimeout(() => {
      recoverPendingOnlinePaymentIfAny();
      recoverPendingMidPayIfAny();
    }, 800);
  }


  // ==========================================
  // DYNAMIC PROMOTIONAL OFFER & BANNER SYNC
  // ==========================================
  function updateStoreOfferUI() {
    const settings = dataService.getSettings();
    const isActive = settings.offerActive !== false;
    const code = (settings.offerCode || 'SAVERA20').trim().toUpperCase();
    const discountType = settings.offerDiscountType || 'percent';
    const discountPct = Number(settings.offerDiscountPercent) || 20;
    const discountAmt = Number(settings.offerDiscountAmount) || 50;
    const minOrder = (settings.offerMinOrder !== undefined && settings.offerMinOrder !== null && settings.offerMinOrder !== '')
      ? Number(settings.offerMinOrder)
      : 199;
    const freeDeliveryThreshold = Number(settings.freeDeliveryThreshold !== undefined ? settings.freeDeliveryThreshold : 250);
    const freeDeliveryEnabled = settings.freeDeliveryEnabled !== false;

    const isFlat = discountType === 'flat' || discountType === 'fixed' || discountType === 'amount';
    const discountTag = isFlat ? `₹${Math.round(discountAmt)} OFF` : `${discountPct}% OFF`;
    const minOrderStr = minOrder > 0 ? ` on orders above ₹${Math.round(minOrder)}` : '';
    const freeDelivWithCoupon = settings.offerFreeDelivery !== false;
    const freeDelivStr = freeDelivWithCoupon ? ' + Free Delivery' : (freeDeliveryEnabled && freeDeliveryThreshold > 0 ? ` + Free Delivery over ₹${Math.round(freeDeliveryThreshold)}` : '');

    const rawTitle = settings.offerTitle || `Craving Savera? Get ${discountTag} Today!`;
    const title = rawTitle.replace(/SMM Taj|SMM/gi, 'Savera');

    // 1. Top Announcement Bar
    const safeCode = escapeHtml(code);
    const announcementPromoWrap = document.getElementById('announcement-promo-wrap');
    if (announcementPromoWrap) {
      if (isActive) {
        announcementPromoWrap.style.display = '';
        announcementPromoWrap.innerHTML = `🎉 Welcome Offer: Use code <strong class="promo-pill" id="announcement-promo-code">${safeCode}</strong> for ${discountTag}${minOrderStr}!`;
        announcementPromoWrap.style.cursor = 'pointer';
        announcementPromoWrap.title = 'Click to copy coupon code';
        announcementPromoWrap.onclick = copyActivePromoCode;
      } else {
        announcementPromoWrap.style.display = 'none';
      }
    }

    // 2. Menu Promo Banner
    const specialOffersSection = document.getElementById('special-offers');
    const mobileNavOffers = document.getElementById('mobile-nav-offers');
    const navBtnOffers = document.getElementById('nav-btn-offers');
    const promoBannerCard = document.getElementById('promo-banner-card');
    const promoBannerHeadline = document.getElementById('promo-banner-headline');
    const promoBannerText = document.getElementById('promo-banner-text');
    const btnClaimOffer = document.getElementById('btn-claim-offer');

    if (specialOffersSection) {
      specialOffersSection.style.display = isActive ? '' : 'none';
    }
    if (mobileNavOffers) {
      mobileNavOffers.style.display = isActive ? '' : 'none';
    }
    if (navBtnOffers) {
      navBtnOffers.style.display = (isActive || Boolean(settings.unlockedDealsEnabled)) ? '' : 'none';
    }

    if (promoBannerCard) {
      if (isActive) {
        promoBannerCard.style.display = '';
        if (promoBannerHeadline) promoBannerHeadline.textContent = title;
        if (promoBannerText) {
          const promoDesc = `Use coupon code <strong class="copyable-code" id="promo-code-btn" title="Click to copy">${safeCode}</strong> at checkout for ${discountTag}${minOrderStr}${freeDelivStr}.`;
          promoBannerText.innerHTML = promoDesc;
          const newBtn = document.getElementById('promo-code-btn');
          if (newBtn) newBtn.addEventListener('click', copyActivePromoCode);
        }
        if (btnClaimOffer) {
          btnClaimOffer.innerHTML = `Claim ${discountTag} Now 🍗`;
          btnClaimOffer.onclick = claimActivePromoCode;
        }
      } else {
        promoBannerCard.style.display = 'none';
      }
    }

    // 3. Offers Modal
    const offersModalTag = document.getElementById('offers-modal-tag') || document.querySelector('.offers-modal-tag');
    const offersModalHeadline = document.getElementById('offers-modal-headline');
    const offersModalText = document.getElementById('offers-modal-text') || document.querySelector('.offers-modal-text');
    const offersModalClaimBtn = document.getElementById('offers-modal-claim-btn');
    const offersModalTimer = document.getElementById('offers-modal-timer') || document.querySelector('.offers-modal-timer');

    if (isActive) {
      if (offersModalTag) offersModalTag.textContent = 'LIMITED TIME SPECIAL';
      if (offersModalHeadline) offersModalHeadline.textContent = title;
      if (offersModalText) {
        const modalDesc = `Use coupon code <strong class="copyable-code offers-code-pill" id="offers-modal-code-btn" title="Click to copy">${safeCode}</strong> at checkout for ${discountTag}${minOrderStr}${freeDelivStr}.`;
        offersModalText.innerHTML = modalDesc;
        const newModalBtn = document.getElementById('offers-modal-code-btn');
        if (newModalBtn) newModalBtn.addEventListener('click', copyActivePromoCode);
      }
      if (offersModalClaimBtn) {
        offersModalClaimBtn.style.display = 'inline-flex';
        offersModalClaimBtn.innerHTML = `Claim ${discountTag} Discount 🍗`;
        offersModalClaimBtn.onclick = claimActivePromoCode;
      }
      if (offersModalTimer) offersModalTimer.style.display = 'inline';
    } else {
      if (offersModalTag) offersModalTag.textContent = 'COMING SOON';
      if (offersModalHeadline) offersModalHeadline.textContent = 'Currently No Offers • Coming Soon';
      if (offersModalText) {
        offersModalText.textContent = 'Currently no active offers. Exciting discounts & delicious promotions are coming soon!';
      }
      if (offersModalClaimBtn) offersModalClaimBtn.style.display = 'none';
      if (offersModalTimer) offersModalTimer.style.display = 'none';
    }

    // 4. Cart promo input placeholder & automatic prefill
    const offerSyncBreakdown = getCartOfferBreakdown(cart, appliedPromo, settings);
    const hasStorePromoEligible = !Array.isArray(cart) || cart.length === 0
      || offerSyncBreakdown.mainCouponEligibleSubtotal > 0
      || offerSyncBreakdown.outsideCornerIds.some((cid) => {
        const c = offerSyncBreakdown.cornersMap?.get(cid);
        return Boolean(c && settings.cornersCouponsMasterEnabled !== false && c.promoAllowed && !c.promoCode);
      });
    if (cartPromoInput) {
      cartPromoInput.placeholder = isActive ? `Promo code (${code})` : 'Promo code';
      const curInputVal = cartPromoInput.value.trim().toUpperCase();
      if (isActive && code && hasStorePromoEligible) {
        if (!appliedPromo && (!curInputVal || curInputVal === (lastAutoPrefilledPromoCode || code))) {
          cartPromoInput.value = code;
          lastAutoPrefilledPromoCode = code;
        }
      } else if (!isActive) {
        if (curInputVal === (lastAutoPrefilledPromoCode || code)) {
          cartPromoInput.value = '';
          lastAutoPrefilledPromoCode = null;
        }
      } else if (!hasStorePromoEligible && !appliedPromo && curInputVal === (lastAutoPrefilledPromoCode || code)) {
        cartPromoInput.value = '';
        lastAutoPrefilledPromoCode = null;
      }
    }

    // If active featured promo was disabled or changed, clean up appliedPromo if no longer valid on its outlet base
    if (appliedPromo) {
      const subtotal = offerSyncBreakdown.mainCouponEligibleSubtotal;
      const evalRes = evaluatePromoCode(appliedPromo, subtotal, settings);
      const hasValidCornerPromo = Boolean(offerSyncBreakdown.appliedPromo && offerSyncBreakdown.cornerPromoDiscountTotal > 0);
      if ((!evalRes || !evalRes.valid) && !hasValidCornerPromo) {
        setAppliedPromo(null);
        if (btnApplyPromo) {
          btnApplyPromo.textContent = 'Apply';
          btnApplyPromo.classList.remove('applied');
        }
        if (promoStatusMsg) {
          promoStatusMsg.textContent = '';
        }
      }
    }
    renderCart();
  }

  // Initialize store status and offers (ticker starts automatically only if kitchen rush is active)
  try { updateStoreStatusUI(); } catch (err) { console.warn('[Storefront] store status init skipped:', err); }
  try { updateStoreOfferUI(); } catch (err) { console.warn('[Storefront] store offer init skipped:', err); }

  // Brand Header Google Maps Location Trigger
  const brandAddressSubtitle = document.getElementById('brand-address-subtitle');
  if (brandAddressSubtitle) {
    brandAddressSubtitle.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      window.open('https://www.google.com/maps/place/Savera+Paradise/@12.7208854,77.2805119,17z', '_blank', 'noopener,noreferrer');
    });
  }

  // Register DOM fallback checkers for bulletproof single-step back navigation
  backNav.registerFallbackChecker({
    isOpen: () => {
      const swiggyStepForm = document.getElementById('swiggy-step-form');
      return modalAddressBackdrop && modalAddressBackdrop.classList.contains('open') && swiggyStepForm && swiggyStepForm.style.display !== 'none';
    },
    close: () => backToMapStep()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalAddressBackdrop && modalAddressBackdrop.classList.contains('open'),
    close: () => closeAddressModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalCheckoutBackdrop && modalCheckoutBackdrop.classList.contains('open'),
    close: () => closeCheckoutModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => deleteAccountModalBackdrop && deleteAccountModalBackdrop.classList.contains('open'),
    close: () => closeDeleteAccountModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => authModalBackdrop && authModalBackdrop.classList.contains('open'),
    close: () => closeAuthModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => avatarModalBackdrop && avatarModalBackdrop.classList.contains('open'),
    close: () => closeAvatarModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => genderPromptBackdrop && genderPromptBackdrop.classList.contains('open'),
    close: () => closeGenderPromptModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => modalMyOrdersBackdrop && modalMyOrdersBackdrop.classList.contains('open'),
    close: () => closeMyOrdersModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => orderModalBackdrop && orderModalBackdrop.classList.contains('open'),
    close: () => closeOrderModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => offersModalBackdrop && offersModalBackdrop.classList.contains('open'),
    close: () => closeOffersModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => cornersModalBackdrop && cornersModalBackdrop.classList.contains('open'),
    close: () => closeCornersModal()
  });
  backNav.registerFallbackChecker({
    isOpen: () => foodDetailBackdrop && foodDetailBackdrop.classList.contains('open'),
    close: () => closeFoodDetail()
  });
  backNav.registerFallbackChecker({
    isOpen: () => cartDrawer && cartDrawer.classList.contains('open'),
    close: () => closeCartDrawer()
  });
  backNav.registerFallbackChecker({
    isOpen: () => cornerPageView && cornerPageView.classList.contains('open'),
    close: () => closeCornerPage()
  });
  backNav.registerFallbackChecker({
    isOpen: () => mobileNavDrawer && mobileNavDrawer.classList.contains('open'),
    close: () => closeMobileMenu()
  });
  backNav.registerFallbackChecker({
    isOpen: () => {
      const modal = document.getElementById('cat-viewall-modal');
      return modal && modal.classList.contains('open');
    },
    close: () => closeCategoryModal()
  });
  // Prevent accidental exit when on main food menu
  backNav.setBaseBackHandler(() => {
    showToast('👋 Press back again to exit Savera Paradise', 'info');
  });

  // Initial render
  try { renderCart(); } catch (err) { console.warn('[Storefront] renderCart skipped during boot:', err); }
  try { updateHeroDeliveryDistanceBadge(); } catch (err) { console.warn('[Storefront] delivery badge skipped during boot:', err); }

  if (typeof window !== 'undefined') {
    window.__saveraAppBooted = true;
    try {
      const cleanParams = new URLSearchParams(window.location.search);
      if (cleanParams.has('_fresh')) {
        cleanParams.delete('_fresh');
        const nextSearch = cleanParams.toString();
        const cleanUrl = window.location.pathname + (nextSearch ? `?${nextSearch}` : '') + (window.location.hash || '');
        window.history.replaceState(window.history.state, '', cleanUrl);
      }
      if (window.sessionStorage) {
        window.sessionStorage.removeItem('savera_boot_recovery_state');
      }
    } catch {}
  }

  // Floating Unlocked Deals & Sticky Cart Bar Click & Keydown Listeners
  const floatingDealsBar = document.getElementById('unlocked-deals-floating-bar');
  if (floatingDealsBar) {
    floatingDealsBar.addEventListener('click', (e) => {
      e.preventDefault();
      if ('vibrate' in navigator) {
        try { navigator.vibrate(10); } catch {}
      }
      openCartDrawer();
    });
    floatingDealsBar.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if ('vibrate' in navigator) {
          try { navigator.vibrate(10); } catch {}
        }
        openCartDrawer();
      }
    });
  }



  // Handle Cashfree full-page redirect return (?payment_return=1&cf_order_id=...)
  try {
    const returnParams = new URLSearchParams(window.location.search);
    if (returnParams.get('payment_return') === '1' && returnParams.get('cf_order_id')) {
      const cfOrderIdParam = returnParams.get('cf_order_id');
      const isMidPayReturnParam = returnParams.get('mid_pay') === '1' || String(cfOrderIdParam || '').startsWith('midpay_');
      const orderIdParam = returnParams.get('order_id') || '';
      const cleanOrderParam = orderIdParam.replace(/^#+/, '');
      const normalizedOrderId = cleanOrderParam ? `#${cleanOrderParam}` : '';
      const clearReturnUrlParams = () => {
        try {
          window.history.replaceState(window.history.state || {}, document.title, window.location.pathname);
        } catch {}
      };

      let pendingMidPay = null;
      try {
        const rawMid = sessionStorage.getItem('savera_pending_mid_pay') || localStorage.getItem('savera_pending_mid_pay');
        if (rawMid) {
          const parsedMid = JSON.parse(rawMid);
          const ageMs = parsedMid?.ts ? (Date.now() - Number(parsedMid.ts)) : 0;
          if (!ageMs || ageMs <= 2 * 60 * 60 * 1000) {
            pendingMidPay = parsedMid;
          } else {
            sessionStorage.removeItem('savera_pending_mid_pay');
            localStorage.removeItem('savera_pending_mid_pay');
          }
        }
      } catch {}

      const isMidPayRedirectMatch = Boolean(
        isMidPayReturnParam ||
        (pendingMidPay && String(pendingMidPay.cfOrderId || '') === String(cfOrderIdParam))
      );

      let pendingDraft = null;
      if (!isMidPayRedirectMatch) {
        try {
          const rawDraft = sessionStorage.getItem('savera_pending_online_order') || localStorage.getItem('savera_pending_online_order');
          if (rawDraft) pendingDraft = JSON.parse(rawDraft);
        } catch {}
      }

      let lookupToken = (isMidPayRedirectMatch ? pendingMidPay?.trackingToken : pendingDraft?.trackingToken) || '';
      if (!lookupToken && typeof localStorage !== 'undefined') {
        try {
          const tokens = JSON.parse(localStorage.getItem('quickbite_tracking_tokens') || '{}');
          lookupToken = tokens[normalizedOrderId] || tokens[cleanOrderParam] || '';
        } catch {}
      }
      if (!lookupToken && cleanOrderParam) {
        const localOrd = dataService.getOrders().find(o => o && String(o.id || '').replace(/^#/, '') === cleanOrderParam);
        lookupToken = localOrd?.trackingToken || localOrd?.tracking_token || '';
      }

      showToast('⏳ Verifying your Cashfree payment...', 'info');
      const pollStart = Date.now();
      const verifyRedirectPayment = async () => {
        try {
          const headers = { 'Content-Type': 'application/json' };
          try {
            if (supabase && supabase.auth && typeof supabase.auth.getSession === 'function') {
              const { data: sessData } = await supabase.auth.getSession();
              if (sessData?.session?.access_token) {
                headers['Authorization'] = `Bearer ${sessData.session.access_token}`;
              }
            }
          } catch {}

          const resp = await fetch('/api/cashfree-create-order', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              action: 'verify_payment',
              cfOrderId: cfOrderIdParam,
              orderId: normalizedOrderId,
              trackingToken: lookupToken
            })
          });
          const data = await resp.json().catch(() => ({}));
          if (resp.ok && data?.conflictRefundInitiated) {
            clearReturnUrlParams();
            try {
              sessionStorage.removeItem('savera_pending_mid_pay');
              localStorage.removeItem('savera_pending_mid_pay');
            } catch {}
            showToast(`⚠️ ${data.message || 'Order was already completed; an automatic refund has been initiated.'}`, 'warning');
            return;
          }
          if (resp.ok && data?.success && data?.paid) {
            clearReturnUrlParams();
            const resolvedMidPay = Boolean(
              isMidPayReturnParam ||
              (pendingMidPay && String(pendingMidPay.cfOrderId || '') === String(cfOrderIdParam)) ||
              data?.isMidDelivery ||
              data?.order?.address_details?.paidMidDelivery
            );
            if (resolvedMidPay) {
              await finalizeMidDeliveryOnlinePayment(data.order, data.orderId || normalizedOrderId);
            } else {
              await finalizeVerifiedOnlineOrder(data.order, pendingDraft, data.orderId || normalizedOrderId);
            }
            return;
          }
          const statusUpper = String(data?.paymentStatus || '').toUpperCase();
          const isTerminalFailure = ['FAILED', 'CANCELLED', 'USER_DROPPED', 'EXPIRED', 'TERMINATED'].includes(statusUpper);
          if (!isTerminalFailure && (Date.now() - pollStart) < 90000) {
            setTimeout(verifyRedirectPayment, 4000);
            return;
          }
          clearReturnUrlParams();
          if (isMidPayRedirectMatch) {
            try {
              sessionStorage.removeItem('savera_pending_mid_pay');
              localStorage.removeItem('savera_pending_mid_pay');
            } catch {}
            resetMidPayButtonsState();
          }
          showToast(`⚠️ Payment not completed (${data?.paymentStatus || 'PENDING'}). If debited, check My Orders shortly.`, 'warning');
        } catch {
          if ((Date.now() - pollStart) < 90000) {
            setTimeout(verifyRedirectPayment, 4000);
          } else {
            clearReturnUrlParams();
            if (isMidPayRedirectMatch) {
              try {
                sessionStorage.removeItem('savera_pending_mid_pay');
                localStorage.removeItem('savera_pending_mid_pay');
              } catch {}
              resetMidPayButtonsState();
            }
            showToast('⚠️ Could not verify payment status immediately. Check My Orders shortly.', 'warning');
          }
        }
      };
      verifyRedirectPayment();
    }
  } catch {}
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initStorefrontApp);
  } else {
    initStorefrontApp();
  }
}
