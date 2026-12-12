import { escapeHtml } from './securityUtils.js';

/**
 * QuickBite Unified Cross-Portal Notification & Sound Service
 * Provides:
 * 1. Zero-dependency Web Audio API sound synthesizer (reliable offline, no external MP3 failures)
 * 2. Browser Desktop / Mobile Push Notifications (Notification API)
 * 3. Browser Tab Title Flashing (alerts user across inactive tabs)
 * 4. Cross-Portal Event Synchronization & Toast Triggering
 */

const STORAGE_KEYS = {
  SOUND_ENABLED: 'quickbite_sound_enabled',
  NOTIFICATIONS_REQUESTED: 'quickbite_notifications_requested'
};

// Global AudioContext singleton
let globalAudioCtx = null;
let soundEnabled = true;
let _lastAudioAutoplayBlocked = false;
let _fallbackKitchenAudio = null;

function emitAudioStateChanged(blocked) {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('qb-audio-state-changed', {
        detail: { blocked: Boolean(blocked), soundEnabled: Boolean(soundEnabled) }
      }));
    }
  } catch {}
}

export function isAudioAutoplayBlocked() {
  return Boolean(_lastAudioAutoplayBlocked || (globalAudioCtx && globalAudioCtx.state === 'suspended'));
}

try {
  const savedSound = localStorage.getItem(STORAGE_KEYS.SOUND_ENABLED);
  if (savedSound !== null) {
    soundEnabled = savedSound === 'true';
  }
} catch {}

/**
 * Initializes or returns the active Web AudioContext.
 * Automatically handles browser autoplay suspension policies.
 */
export function getAudioContext() {
  if (!globalAudioCtx) {
    const AudioCtxClass = typeof window !== 'undefined'
      ? (window.AudioContext || window.webkitAudioContext)
      : (typeof globalThis !== 'undefined' ? (globalThis.AudioContext || globalThis.webkitAudioContext) : null);
    if (AudioCtxClass) {
      globalAudioCtx = new AudioCtxClass();
    }
  }
  if (globalAudioCtx && globalAudioCtx.state === 'suspended') {
    globalAudioCtx.resume().catch(() => {});
  }
  return globalAudioCtx;
}

/**
 * Auto-unlock Web Audio on first user interaction anywhere on the window.
 */
export function unlockAudioContext() {
  const ctx = getAudioContext();
  if (ctx && ctx.state === 'suspended') {
    return Promise.resolve(ctx.resume())
      .then(() => {
        if (ctx.state === 'running') {
          _lastAudioAutoplayBlocked = false;
          emitAudioStateChanged(false);
        }
      })
      .catch(() => {});
  }
  if (ctx && ctx.state === 'running') {
    _lastAudioAutoplayBlocked = false;
    emitAudioStateChanged(false);
  }
  return Promise.resolve();
}

function autoUnlockAudio() {
  const unlock = () => {
    const ctx = getAudioContext();
    if (ctx && ctx.state === 'suspended') {
      Promise.resolve(ctx.resume())
        .then(() => {
          if (ctx.state === 'running') {
            _lastAudioAutoplayBlocked = false;
            emitAudioStateChanged(false);
          }
        })
        .catch(() => {});
    } else if (ctx && ctx.state === 'running') {
      _lastAudioAutoplayBlocked = false;
      emitAudioStateChanged(false);
    }
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
    window.removeEventListener('touchstart', unlock);
    window.removeEventListener('click', unlock);
  };
  window.addEventListener('pointerdown', unlock, { passive: true });
  window.addEventListener('keydown', unlock, { passive: true });
  window.addEventListener('touchstart', unlock, { passive: true });
  window.addEventListener('click', unlock, { passive: true });

  // Passive persistent tap resume to recover instantly if mobile browser suspends audio
  window.addEventListener('pointerdown', () => {
    if (globalAudioCtx && globalAudioCtx.state === 'suspended') {
      globalAudioCtx.resume().catch(() => {});
    }
  }, { passive: true });

  // Mobile background visibility restore
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && globalAudioCtx && globalAudioCtx.state === 'suspended') {
        globalAudioCtx.resume().catch(() => {});
      }
    }, { passive: true });
  }
}

if (typeof window !== 'undefined') {
  autoUnlockAudio();
}

/**
 * Toggle sound effects on/off
 */
export function setSoundEnabled(enabled) {
  soundEnabled = !!enabled;
  try {
    localStorage.setItem(STORAGE_KEYS.SOUND_ENABLED, String(soundEnabled));
  } catch {}
  emitAudioStateChanged(_lastAudioAutoplayBlocked);
}

export function isSoundEnabled() {
  return soundEnabled;
}

/**
 * Synthesizes crystal-clear notification tones using pure Web Audio API oscillators.
 * Zero external MP3 downloads, zero CORS issues, 100% offline-ready.
 */
export function playNotificationSound(type = 'general_alert') {
  if (!soundEnabled) return;

  try {
    const ctx = getAudioContext();
    if (!ctx) return;

    const scheduleToneBurst = () => {
      if (ctx.state === 'suspended') {
        _lastAudioAutoplayBlocked = true;
        emitAudioStateChanged(true);
        if (type === 'kitchen_alarm' && typeof Audio !== 'undefined') {
          try {
            if (!_fallbackKitchenAudio) {
              _fallbackKitchenAudio = new Audio('/audio/kitchen-alarm.mp3');
              _fallbackKitchenAudio.volume = 0.85;
            } else {
              _fallbackKitchenAudio.currentTime = 0;
            }
            Promise.resolve(_fallbackKitchenAudio.play()).then(() => {
              _lastAudioAutoplayBlocked = false;
              emitAudioStateChanged(false);
            }).catch(() => {});
          } catch {}
        }
      } else {
        if (_lastAudioAutoplayBlocked) {
          _lastAudioAutoplayBlocked = false;
          emitAudioStateChanged(false);
        }
      }
      const now = ctx.currentTime || 0;

      // Master volume
      const masterGain = ctx.createGain();
      masterGain.gain.setValueAtTime(0.7, now);

      // Dynamics Compressor (brickwall limiter & leveler to prevent mobile speaker distortion/clipping)
      let outputNode = ctx.destination;
      if (typeof ctx.createDynamicsCompressor === 'function') {
        const compressor = ctx.createDynamicsCompressor();
        compressor.threshold.setValueAtTime(-6, now);
        compressor.knee.setValueAtTime(10, now);
        compressor.ratio.setValueAtTime(12, now);
        compressor.attack.setValueAtTime(0.003, now);
        compressor.release.setValueAtTime(0.15, now);
        compressor.connect(ctx.destination);
        outputNode = compressor;
      }
      masterGain.connect(outputNode);

      // Tone definitions for different notification events
      let notes = [];

      switch (type) {
      case 'custom_r2':
      case 'silent':
      case 'none':
        // Handled by dedicated looping kitchen alarm controller (startKitchenAlarmAudio)
        return;

      case 'new_order':
      case 'order_incoming':
      case 'kitchen_alarm':
        // Piercing POS kitchen dual melody (880Hz, 1174Hz, 1760Hz twice)
        notes = [
          { freq: 880.00, start: 0.00, dur: 0.12, gain: 0.50, type: 'triangle' },
          { freq: 1174.66, start: 0.13, dur: 0.12, gain: 0.55, type: 'triangle' },
          { freq: 1760.00, start: 0.26, dur: 0.30, gain: 0.65, type: 'triangle' },
          { freq: 880.00, start: 0.55, dur: 0.12, gain: 0.50, type: 'triangle' },
          { freq: 1174.66, start: 0.68, dur: 0.12, gain: 0.55, type: 'triangle' },
          { freq: 1760.00, start: 0.81, dur: 0.40, gain: 0.70, type: 'triangle' }
        ];
        break;

      case 'rider_new_task':
        // Crisp high-priority delivery bell alert (two rapid energetic bursts)
        notes = [
          { freq: 698.46, start: 0.00, dur: 0.10, gain: 0.55, type: 'sine' },
          { freq: 880.00, start: 0.11, dur: 0.12, gain: 0.60, type: 'sine' },
          { freq: 1046.50, start: 0.24, dur: 0.28, gain: 0.70, type: 'sine' },
          { freq: 1318.51, start: 0.38, dur: 0.35, gain: 0.65, type: 'triangle' }
        ];
        break;

      case 'order_placed':
        // Warm ascending major triad for customer order confirmation (C5 -> E5 -> G5)
        notes = [
          { freq: 523.25, start: 0.00, dur: 0.14, gain: 0.50, type: 'sine' },
          { freq: 659.25, start: 0.12, dur: 0.14, gain: 0.55, type: 'sine' },
          { freq: 783.99, start: 0.24, dur: 0.45, gain: 0.65, type: 'sine' }
        ];
        break;

      case 'accepted':
        // Warm affirmative two-tone chime (D5 -> A5)
        notes = [
          { freq: 587.33, start: 0.00, dur: 0.14, gain: 0.50, type: 'sine' },
          { freq: 880.00, start: 0.15, dur: 0.38, gain: 0.60, type: 'sine' }
        ];
        break;

      case 'cooking':
        // Soft kitchen notification (E5 -> G5 -> C6)
        notes = [
          { freq: 659.25, start: 0.00, dur: 0.12, gain: 0.45, type: 'sine' },
          { freq: 783.99, start: 0.13, dur: 0.12, gain: 0.50, type: 'sine' },
          { freq: 1046.50, start: 0.26, dur: 0.35, gain: 0.60, type: 'sine' }
        ];
        break;

      case 'on_the_way':
      case 'dispatched':
        // Energetic motorcycle/delivery dispatch pulse (G5 -> C6 twice)
        notes = [
          { freq: 783.99, start: 0.00, dur: 0.10, gain: 0.55, type: 'triangle' },
          { freq: 1046.50, start: 0.11, dur: 0.18, gain: 0.65, type: 'triangle' },
          { freq: 783.99, start: 0.32, dur: 0.10, gain: 0.55, type: 'triangle' },
          { freq: 1046.50, start: 0.43, dur: 0.30, gain: 0.70, type: 'triangle' }
        ];
        break;

      case 'ready':
      case 'ready_for_pickup':
        // Vibrant dispatch-ready chime (F5 -> A5 -> C6 ascending burst)
        notes = [
          { freq: 698.46, start: 0.00, dur: 0.12, gain: 0.50, type: 'sine' },
          { freq: 880.00, start: 0.12, dur: 0.14, gain: 0.55, type: 'sine' },
          { freq: 1046.50, start: 0.25, dur: 0.40, gain: 0.65, type: 'triangle' }
        ];
        break;

      case 'delivered':
        // Joyous celebratory arpeggio (C5 -> E5 -> G5 -> B5 -> C6)
        notes = [
          { freq: 523.25, start: 0.00, dur: 0.11, gain: 0.45, type: 'sine' },
          { freq: 659.25, start: 0.10, dur: 0.11, gain: 0.50, type: 'sine' },
          { freq: 783.99, start: 0.20, dur: 0.11, gain: 0.55, type: 'sine' },
          { freq: 987.77, start: 0.30, dur: 0.12, gain: 0.60, type: 'sine' },
          { freq: 1046.50, start: 0.42, dur: 0.50, gain: 0.70, type: 'sine' }
        ];
        break;

      case 'cancelled':
      case 'rejected':
        // Distinct descending warning tones (G4 -> Eb4 -> C4)
        notes = [
          { freq: 392.00, start: 0.00, dur: 0.16, gain: 0.55, type: 'triangle' },
          { freq: 311.13, start: 0.18, dur: 0.18, gain: 0.60, type: 'triangle' },
          { freq: 261.63, start: 0.38, dur: 0.40, gain: 0.65, type: 'triangle' }
        ];
        break;

      case 'payout_received':
      case 'cash_received':
      case 'cash_register':
      case 'cod_collected':
        // Crisp, sparkling celebratory cash register chime (C6 -> E6 -> G6 -> C7 sparkle)
        notes = [
          { freq: 1046.50, start: 0.00, dur: 0.09, gain: 0.50, type: 'sine' },
          { freq: 1318.51, start: 0.08, dur: 0.09, gain: 0.55, type: 'sine' },
          { freq: 1567.98, start: 0.16, dur: 0.12, gain: 0.60, type: 'sine' },
          { freq: 2093.00, start: 0.26, dur: 0.35, gain: 0.65, type: 'triangle' }
        ];
        break;

      case 'urgent_alarm':
      case 'warning_alarm':
        // Rapid pulsing high alert chime (1200Hz - 900Hz alternating)
        notes = [
          { freq: 1200.00, start: 0.00, dur: 0.10, gain: 0.60, type: 'triangle' },
          { freq: 900.00, start: 0.12, dur: 0.10, gain: 0.60, type: 'triangle' },
          { freq: 1200.00, start: 0.24, dur: 0.10, gain: 0.65, type: 'triangle' },
          { freq: 900.00, start: 0.36, dur: 0.20, gain: 0.65, type: 'triangle' }
        ];
        break;

      case 'test':
      default:
        // Clean pleasant test chime
        notes = [
          { freq: 587.33, start: 0.00, dur: 0.12, gain: 0.45, type: 'sine' },
          { freq: 880.00, start: 0.12, dur: 0.30, gain: 0.55, type: 'sine' }
        ];
        break;
      }

      notes.forEach(note => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();

        osc.type = note.type || 'sine';
        osc.frequency.setValueAtTime(note.freq, now + note.start);

        // Smooth envelope ramp to eliminate audio clicks
        gain.gain.setValueAtTime(0.0001, now + note.start);
        gain.gain.exponentialRampToValueAtTime(note.gain, now + note.start + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + note.start + note.dur);

        osc.connect(gain);
        gain.connect(masterGain);

        osc.start(now + note.start);
        osc.stop(now + note.start + note.dur + 0.04);
      });
    };

    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      Promise.resolve(ctx.resume())
        .then(() => { scheduleToneBurst(); })
        .catch(() => { try { scheduleToneBurst(); } catch {} });
      return;
    }

    scheduleToneBurst();

  } catch (err) {
    console.warn('[NotificationService] Web Audio error:', err);
  }
}

/**
 * Web Desktop / System Push Notifications
 */

function getNotificationClass() {
  if (typeof window !== 'undefined' && window.Notification) {
    return window.Notification;
  }
  if (typeof Notification !== 'undefined') {
    return Notification;
  }
  return null;
}

export function isSystemNotificationSupported() {
  if (typeof window !== 'undefined' && window.AndroidNative) return true;
  return getNotificationClass() !== null;
}

export function getSystemNotificationPermission() {
  if (typeof window !== 'undefined' && window.AndroidNative) {
    try {
      if (typeof window.AndroidNative.areNotificationsEnabled === 'function') {
        return window.AndroidNative.areNotificationsEnabled() ? 'granted' : 'denied';
      }
    } catch {}
    return 'granted';
  }
  const Notif = getNotificationClass();
  if (!Notif) return 'unsupported';
  return Notif.permission || 'default';
}

export async function requestSystemNotificationPermission() {
  if (typeof window !== 'undefined' && window.AndroidNative) {
    if (typeof window.AndroidNative.requestNotificationPermission === 'function') {
      window.AndroidNative.requestNotificationPermission();
    }
    return getSystemNotificationPermission();
  }
  const Notif = getNotificationClass();
  if (!Notif) return 'unsupported';
  if (Notif.permission === 'granted' || Notif.permission === 'denied') {
    return Notif.permission;
  }
  try {
    const perm = await Notif.requestPermission();
    try {
      localStorage.setItem(STORAGE_KEYS.NOTIFICATIONS_REQUESTED, 'true');
    } catch {}
    return perm;
  } catch (e) {
    return Notif.permission || 'default';
  }
}

const PORTAL_BUILD_ID = typeof __APP_BUILD_ID__ !== 'undefined' ? String(__APP_BUILD_ID__).trim() : '';
let portalUpdateReloading = false;
let portalUpdateCheckInFlight = false;
let portalUpdateRetryTimer = null;
let lastPortalUpdateCheckAt = 0;
let appAutoUpdateMonitorStarted = false;

function isPortalLocalDevHost() {
  if (typeof window === 'undefined' || !window.location) return true;
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

function isPortalUnsafeToAutoReload() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return true;
  if (document.body?.classList?.contains('is-grid-reordering')) return true;
  if (document.body?.classList?.contains('kitchen-alarm-ringing')) return true;
  if ((window.location?.search || '').includes('payment_return=1')) return true;
  const isAlarmBannerShown = (id) => {
    const disp = document.getElementById(id)?.style?.display;
    return Boolean(disp && disp !== 'none');
  };
  if (isAlarmBannerShown('kitchen-alarm-banner') || isAlarmBannerShown('corner-alarm-banner')) return true;
  if (typeof window.speechSynthesis !== 'undefined' && window.speechSynthesis?.speaking === true) return true;
  if (document.querySelector('.admin-modal-backdrop.open, .modal-backdrop.open, .drawer.open, #cart-drawer.open, .checkout-overlay.open, [aria-busy="true"]')) {
    return true;
  }
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return true;
  return false;
}

export { isPortalUnsafeToAutoReload };

async function executePortalUpdateReload(newBuildId) {
  if (portalUpdateReloading || typeof window === 'undefined') return;
  portalUpdateReloading = true;

  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem('quickbite_portal_reloaded_build', newBuildId);
      sessionStorage.setItem('quickbite_portal_reloaded_at', String(Date.now()));
    }
  } catch {}

  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k !== 'savera-map-tiles-v1')
          .map((k) => caches.delete(k))
      );
    }
  } catch {}

  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.update().catch(() => {})));
    }
  } catch {}

  if (window.AndroidNative && typeof window.AndroidNative.reloadApp === 'function') {
    try {
      window.AndroidNative.reloadApp();
      return;
    } catch {}
  }

  try {
    window.location.reload();
  } catch {}
}

export async function checkPortalWebsiteUpdate({ force = false } = {}) {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof fetch !== 'function') return;
  if (!PORTAL_BUILD_ID || isPortalLocalDevHost()) return;
  const path = (window.location?.pathname || '').toLowerCase();
  if (path.includes('delivery') || typeof window.__checkRiderAppUpdate === 'function') return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (portalUpdateCheckInFlight || portalUpdateReloading) return;

  const now = Date.now();
  if (!force && (now - lastPortalUpdateCheckAt) < 15000) return;

  portalUpdateCheckInFlight = true;
  lastPortalUpdateCheckAt = now;

  try {
    const res = await fetch(`/version.json?_cb=${now}`, { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    const serverBuildId = data && typeof data.buildId === 'string' ? data.buildId.trim() : '';
    if (!serverBuildId || serverBuildId === PORTAL_BUILD_ID) return;

    try {
      if (typeof sessionStorage !== 'undefined') {
        const lastAttemptBuild = sessionStorage.getItem('quickbite_portal_reloaded_build');
        const lastAttemptAt = Number(sessionStorage.getItem('quickbite_portal_reloaded_at') || 0);
        if (lastAttemptBuild === serverBuildId && (Date.now() - lastAttemptAt) < 120000) {
          return;
        }
      }
    } catch {}

    if (isPortalUnsafeToAutoReload()) {
      clearTimeout(portalUpdateRetryTimer);
      portalUpdateRetryTimer = setTimeout(() => {
        checkPortalWebsiteUpdate({ force: true });
      }, 30000);
      return;
    }

    await executePortalUpdateReload(serverBuildId);
  } catch {
    // Silent fallback when offline or server unreachable
  } finally {
    portalUpdateCheckInFlight = false;
  }
}

export function initAppAutoUpdateMonitor() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (appAutoUpdateMonitorStarted) return;
  if (!PORTAL_BUILD_ID || isPortalLocalDevHost()) return;
  const path = (window.location?.pathname || '').toLowerCase();
  if (path.includes('delivery') || typeof window.__checkRiderAppUpdate === 'function') return;

  appAutoUpdateMonitorStarted = true;
  window.__checkPortalAppUpdate = () => checkPortalWebsiteUpdate({ force: true });

  setTimeout(() => {
    checkPortalWebsiteUpdate({ force: true });
  }, 4000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      checkPortalWebsiteUpdate({ force: false });
    }
  });

  window.addEventListener('pageshow', (event) => {
    if (event?.persisted) {
      checkPortalWebsiteUpdate({ force: true });
    }
  });

  setInterval(() => {
    if (!document.hidden) {
      checkPortalWebsiteUpdate({ force: false });
    }
  }, 5 * 60 * 1000);
}

export function registerServiceWorker() {
  if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
    const isDev = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' || window.location.hostname === '[::1]';
    // In local dev, clear existing SW & cache storage to avoid stale dev views
    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
      try {
        navigator.serviceWorker.getRegistrations().then((regs) => { for (const r of regs) r.unregister(); });
        if ('caches' in window) caches.keys().then((keys) => { for (const k of keys) caches.delete(k); });
      } catch (e) {}
    }

    navigator.serviceWorker.register('/sw.js', { scope: '/' })
      .then((reg) => {
        // Force check for newest service worker build on server
        try { reg.update(); } catch {}
      })
      .catch((err) => {
        console.warn('[SW] Registration failed:', err);
      });

    // When new service worker activates and purges stale caches, refresh page seamlessly once (only for existing updates, not 1st visit)
    const hadController = Boolean(navigator.serviceWorker.controller);
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !refreshing) {
        if (isDev || portalUpdateReloading) return;
        refreshing = true;
        window.location.reload();
      }
    });
  }
}

if (typeof window !== 'undefined') {
  const startPortalSync = () => {
    registerServiceWorker();
    initAppAutoUpdateMonitor();
  };
  if (typeof document !== 'undefined' && document.readyState === 'complete') {
    startPortalSync();
  } else {
    window.addEventListener('load', startPortalSync);
  }
}

export function isNotificationGranted() {
  if (typeof window !== 'undefined' && window.AndroidNative) {
    return getSystemNotificationPermission() === 'granted';
  }
  const Notif = getNotificationClass();
  return isSystemNotificationSupported() && Notif?.permission === 'granted';
}

/**
 * Updates the native OS App Icon Badge Counter (home screen / taskbar badge).
 * Supported in Chrome, Edge, Android PWA standalone windows.
 */
export function updateAppBadge(count = 0) {
  try {
    if (typeof navigator !== 'undefined' && 'setAppBadge' in navigator) {
      if (count > 0) {
        navigator.setAppBadge(count).catch(() => {});
      } else {
        navigator.clearAppBadge().catch(() => {});
      }
    }
  } catch {}
}

/**
 * Native Device Vibration (haptic buzz like a real mobile app)
 */
export function triggerDeviceVibration(pattern = [180, 90, 180, 90, 240]) {
  try {
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      navigator.vibrate(pattern);
    }
  } catch {}
}

/**
 * Returns portal-specific meta (icon, default url, title)
 */
export function getDefaultPortalMeta() {
  if (typeof window !== 'undefined') {
    const path = window.location.pathname.toLowerCase();
    if (path.includes('owner')) {
      return { icon: '/icon-owner-192.svg', url: '/owner.html', title: 'Savera Paradise Owner' };
    }
    if (path.includes('admin')) {
      return { icon: '/icon-admin-192.svg', url: '/admin.html', title: 'Savera Paradise Kitchen' };
    }
    if (path.includes('delivery')) {
      return { icon: '/icon-rider-192.svg', url: '/delivery.html', title: 'Savera Paradise Rider' };
    }
  }
  return { icon: '/icon-192.svg', url: '/', title: 'Savera Paradise' };
}

const recentNotifications = new Map();

/**
 * Fires a native OS / browser desktop notification (managed by Service Worker or window fallback).
 * Matches real native app behaviors: haptic vibration, audible chime, renotify, and actionable buttons.
 */
export function sendSystemNotification({ 
  title, 
  body, 
  icon = null, 
  tag = 'quickbite-order', 
  onClick = null, 
  data = {},
  soundType = null,
  onlyIfHidden = false
}) {
  // 1. Direct Native Android Heads-Up Notification Bridge (Heads-up popup banner like WhatsApp)
  if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.showNotification === 'function') {
    try {
      window.AndroidNative.showNotification(String(title), String(body || ''), String(tag || 'order'), String(soundType || ''));
      if (typeof window.AndroidNative.triggerVibration === 'function') {
        window.AndroidNative.triggerVibration();
      }
      return true;
    } catch (e) {
      console.warn('[NotificationService] AndroidNative notification error:', e);
    }
  }

  if (!isSystemNotificationSupported()) return null;
  const Notif = getNotificationClass();
  if (!Notif || Notif.permission !== 'granted') return null;

  // If onlyIfHidden is requested, suppress OS notification if tab is actively focused
  if (onlyIfHidden && typeof document !== 'undefined' && !document.hidden && document.hasFocus && document.hasFocus()) {
    return null;
  }

  // Deduplicate rapid identical notifications within 2 seconds
  const notifKey = `${tag || 'default'}:${title}`;
  const now = Date.now();
  const lastSent = recentNotifications.get(notifKey) || 0;
  if (now - lastSent < 2000) {
    return null;
  }
  recentNotifications.set(notifKey, now);
  setTimeout(() => recentNotifications.delete(notifKey), 5000);

  const portalMeta = getDefaultPortalMeta();
  const effectiveIcon = icon || portalMeta.icon;
  const defaultUrl = (typeof window !== 'undefined' && window.location && window.location.pathname) ? window.location.pathname : (portalMeta.url || '/');
  const notifData = { url: defaultUrl, ...(data && typeof data === 'object' ? data : {}) };
  const effectiveData = notifData;

  // Real app haptic feedback
  triggerDeviceVibration([180, 90, 180, 90, 240]);

  // Optional matching audio chime
  if (soundType) {
    playNotificationSound(soundType);
  }

  function fallbackWindowNotification() {
    try {
      const Notif = getNotificationClass();
      if (!Notif) return null;
      const notif = new Notif(title, {
        body: body || '',
        icon: effectiveIcon,
        badge: effectiveIcon,
        tag: tag,
        renotify: true,
        data: effectiveData,
        requireInteraction: false
      });

      notif.onclick = function (e) {
        try {
          window.focus();
          if (typeof onClick === 'function') onClick(e);
          this.close();
        } catch {}
      };

      return notif;
    } catch (err) {
      console.warn('[NotificationService] Window notification error:', err);
      return null;
    }
  }

  // Primary: Show through Service Worker registration with rich actions and vibration
  if ('serviceWorker' in navigator) {
    let swCompleted = false;
    let fallbackFired = false;
    let fallbackTimer = null;

    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (!swCompleted && !fallbackFired && typeof window !== 'undefined' && 'Notification' in window) {
        fallbackFired = true;
        fallbackWindowNotification();
      }
    }, 250);

    navigator.serviceWorker.ready.then((reg) => {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (fallbackFired) {
        // Fallback window notification already fired; prevent duplicate
        return;
      }
      swCompleted = true;
      reg.showNotification(title, {
        body: body || '',
        icon: effectiveIcon,
        badge: effectiveIcon,
        tag: tag,
        renotify: true,
        vibrate: [180, 90, 180, 90, 240],
        data: effectiveData,
        requireInteraction: false,
        actions: [
          { action: 'open_app', title: '📍 View Details' },
          { action: 'dismiss', title: '✕ Dismiss' }
        ]
      }).catch(() => {
        if (!fallbackFired) {
          fallbackFired = true;
          fallbackWindowNotification();
        }
      });
    }).catch(() => {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (!fallbackFired) {
        fallbackFired = true;
        fallbackWindowNotification();
      }
    });

    return true;
  }

  return fallbackWindowNotification();
}

/**
 * Flashes browser tab title back and forth so user notices even when multitasking in another tab or application.
 */
let activeTitleFlashTimer = null;
let activeFocusHandler = null;
let activeStopTimeout = null;
let originalDocumentTitle = '';

export function flashTabTitle(alertText, durationMs = 12000) {
  if (typeof document === 'undefined') return;

  // 1. Capture original title only when not currently in an active flash cycle
  if (!activeTitleFlashTimer) {
    originalDocumentTitle = document.title || '';
  }

  // 2. Clear any active interval, auto-stop timeout, and focus listener
  if (activeTitleFlashTimer) {
    clearInterval(activeTitleFlashTimer);
    activeTitleFlashTimer = null;
  }
  if (activeStopTimeout) {
    clearTimeout(activeStopTimeout);
    activeStopTimeout = null;
  }
  if (activeFocusHandler && typeof window !== 'undefined') {
    window.removeEventListener('focus', activeFocusHandler);
    activeFocusHandler = null;
  }

  let toggle = false;
  activeTitleFlashTimer = setInterval(() => {
    toggle = !toggle;
    document.title = toggle ? alertText : originalDocumentTitle;
  }, 650);

  // 3. Stop flashing and clean up when window regains focus
  activeFocusHandler = () => {
    stopFlashingTabTitle();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', activeFocusHandler);
  }

  // 4. Auto-stop after specified duration
  activeStopTimeout = setTimeout(() => {
    stopFlashingTabTitle();
  }, durationMs);
}

export function stopFlashingTabTitle() {
  if (activeTitleFlashTimer) {
    clearInterval(activeTitleFlashTimer);
    activeTitleFlashTimer = null;
  }
  if (activeStopTimeout) {
    clearTimeout(activeStopTimeout);
    activeStopTimeout = null;
  }
  if (activeFocusHandler && typeof window !== 'undefined') {
    window.removeEventListener('focus', activeFocusHandler);
    activeFocusHandler = null;
  }
  if (originalDocumentTitle && typeof document !== 'undefined') {
    document.title = originalDocumentTitle;
  }
  originalDocumentTitle = '';
}

/**
 * High-level unified dispatcher that triggers Sound + Desktop Push Notification + Tab Title Flash
 */
export function dispatchPortalNotification({
  portal = 'storefront', // 'storefront' | 'admin' | 'delivery'
  title,
  message,
  soundType = 'general_alert',
  orderId = '',
  onClick = null
}) {
  // 1. Play Synthesized Sound
  playNotificationSound(soundType);

  // 2. Flash Browser Tab Title if document is hidden or inactive
  const alertHeadline = orderId ? `${title} (${orderId})` : title;
  flashTabTitle(`🔔 ${alertHeadline}`);

  // 3. Send OS / Desktop Notification
  sendSystemNotification({
    title: title,
    body: message,
    tag: orderId || `qb-${Date.now()}`,
    onClick: onClick
  });
}

// ============================================================================
// SAMSUNG ONE UI TOP FLOATING PILL NOTIFICATION ENGINE
// ============================================================================
const recentSamsungToasts = new Map();

/**
 * High-performance, tactile Samsung One UI pop-up pill notification:
 * - Drops down smoothly from above (top-center, safe-area aware)
 * - Round pill corners (28px) with frosted acrylic glass & Edge Lighting glow
 * - Real fluid gesture physics: swipe UP into top bar to dismiss, or swipe LEFT/RIGHT
 * - Auto-dismiss timer that pauses on hover/touch
 * - Tactile vibration tick on mobile
 */
export function showSamsungToast(message, type = 'info', options = {}) {
  if (typeof document === 'undefined' || !message) return null;

  const rawMsg = String(message).trim();
  if (!rawMsg) return null;

  const appName = options.appName || 'SAVERA PARADISE';
  const duration = typeof options.duration === 'number' ? options.duration : 3800;
  const key = `${type}:${rawMsg}`;
  const now = Date.now();

  // 1. Anti-spam debounce: avoid repeating identical notifications within 1.5s
  const lastShown = recentSamsungToasts.get(key) || 0;
  if (now - lastShown < 1500) {
    return null;
  }
  recentSamsungToasts.set(key, now);
  setTimeout(() => recentSamsungToasts.delete(key), 3000);

  // 2. Resolve or create top-level toast container
  let container = options.container;
  if (typeof container === 'string' && typeof document.querySelector === 'function') {
    container = document.querySelector(container);
  }
  if (!container || !container.appendChild) {
    container = (typeof document.getElementById === 'function' ? (document.getElementById('toast-container') || document.getElementById('rider-toast-container')) : null) ||
                (typeof document.querySelector === 'function' ? document.querySelector('.toast-container') : null);
    if (!container && typeof document.createElement === 'function' && document.body && typeof document.body.appendChild === 'function') {
      container = document.createElement('div');
      container.className = 'toast-container';
      container.id = 'toast-container';
      document.body.appendChild(container);
    }
  }
  if (!container || typeof container.appendChild !== 'function') return null;

  // 3. Highlight existing visible toast if identical message is already onscreen
  const existingToasts = typeof container.querySelectorAll === 'function' ? container.querySelectorAll('.toast') : [];
  for (const existing of existingToasts) {
    const textEl = existing.querySelector('.toast-message-text') || existing;
    if (textEl && textEl.textContent && textEl.textContent.trim() === rawMsg) {
      existing.style.animation = 'none';
      void existing.offsetHeight;
      existing.style.animation = 'samsungToastPulse 0.35s cubic-bezier(0.16, 1, 0.3, 1)';
      return existing;
    }
  }

  // Cap visible toasts to maximum 1 to prevent screen clutter / full interface takeover
  if (existingToasts.length >= 1) {
    for (const existing of existingToasts) {
      if (typeof existing._dismissToast === 'function') {
        existing._dismissToast('up');
      } else if (existing) {
        existing.remove();
      }
    }
  }

  // 4. Construct Samsung One UI Toast element
  const toast = document.createElement('div');
  toast.className = `toast toast-${type} toast-samsung`;
  toast.setAttribute('role', 'alert');
  toast.setAttribute('aria-live', 'assertive');

  let iconSvg = '';
  if (type === 'success') {
    iconSvg = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
  } else if (type === 'error') {
    iconSvg = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>';
  } else if (type === 'warning') {
    iconSvg = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
  } else {
    iconSvg = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
  }

  toast.innerHTML = `
    <div class="toast-card-inner">
      <div class="toast-badge-wrap">
        <div class="toast-badge-circle toast-badge-${type}">
          ${iconSvg}
        </div>
      </div>
      <div class="toast-body-wrap">
        <div class="toast-header-row">
          <span class="toast-app-pill">${escapeHtml(appName)}</span>
          <span class="toast-time-meta">now</span>
        </div>
        <div class="toast-message-text">${escapeHtml(rawMsg)}</div>
      </div>
      <button class="toast-close-btn" type="button" aria-label="Dismiss">
        <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2.2" fill="none"><path d="M18 6L6 18M6 6l12 12"/></svg>
      </button>
    </div>
    <div class="toast-swipe-notch" aria-hidden="true"></div>
  `;

  // Pre-set entrance transform
  toast.style.transform = 'translateY(-140%) scale(0.92)';
  toast.style.opacity = '0';
  container.appendChild(toast);

  // Tactile haptic feedback on mobile
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(10);
    }
  } catch {}

  // 5. Entrance transition: Drop down from top
  const rAF = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 16);
  rAF(() => {
    rAF(() => {
      toast.style.transition = 'transform 0.42s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.28s ease';
      toast.style.transform = 'translateY(0) scale(1)';
      toast.style.opacity = '1';
    });
  });

  // 6. Dismissal engine
  let dismissTimer = null;
  let remainingMs = duration;
  let timerStart = Date.now();
  let isDismissed = false;

  const dismiss = (direction = 'up') => {
    if (isDismissed) return;
    isDismissed = true;
    clearTimeout(dismissTimer);

    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pointermove', onDragMove);
      window.removeEventListener('pointerup', onDragEnd);
      window.removeEventListener('pointercancel', onDragEnd);
    }

    toast.classList.add('toast-dismissing');
    if (direction === 'left') {
      toast.style.transition = 'transform 0.26s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.22s ease';
      toast.style.transform = 'translateX(-130%) rotate(-10deg)';
      toast.style.opacity = '0';
    } else if (direction === 'right') {
      toast.style.transition = 'transform 0.26s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.22s ease';
      toast.style.transform = 'translateX(130%) rotate(10deg)';
      toast.style.opacity = '0';
    } else {
      toast.style.transition = 'transform 0.24s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s ease';
      toast.style.transform = 'translateY(-140%) scale(0.9)';
      toast.style.opacity = '0';
    }

    setTimeout(() => {
      if (toast.parentNode) {
        toast.remove();
      }
    }, 280);
  };

  toast._dismissToast = dismiss;

  const startTimer = (ms) => {
    clearTimeout(dismissTimer);
    timerStart = Date.now();
    remainingMs = ms;
    dismissTimer = setTimeout(() => dismiss('up'), ms);
  };

  const pauseTimer = () => {
    clearTimeout(dismissTimer);
    const elapsed = Date.now() - timerStart;
    remainingMs = Math.max(800, remainingMs - elapsed);
  };

  const resumeTimer = () => {
    startTimer(remainingMs);
  };

  startTimer(duration);

  // Close button trigger
  const closeBtn = toast.querySelector('.toast-close-btn');
  if (closeBtn) {
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      dismiss('up');
    });
  }

  // 7. Interactive Physics Swipe Gesture (Touch & Pointer)
  let startX = 0;
  let startY = 0;
  let currentX = 0;
  let currentY = 0;
  let isDragging = false;
  let isHorizontal = false;

  const onDragStart = (e) => {
    if (e.target && e.target.closest && e.target.closest('.toast-close-btn')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    isDragging = true;
    isHorizontal = false;
    const pt = e.touches ? e.touches[0] : e;
    startX = pt.clientX;
    startY = pt.clientY;
    currentX = startX;
    currentY = startY;

    pauseTimer();
    toast.style.transition = 'none';
  };

  const onDragMove = (e) => {
    if (!isDragging) return;
    const pt = e.touches ? e.touches[0] : e;
    currentX = pt.clientX;
    currentY = pt.clientY;

    const deltaX = currentX - startX;
    const deltaY = currentY - startY;

    if (!isHorizontal && Math.abs(deltaX) > Math.abs(deltaY) + 5) {
      isHorizontal = true;
    }

    if (deltaY < 0) {
      // Swiping UP: direct slide up with slight fade
      const progress = Math.min(1, Math.abs(deltaY) / 100);
      toast.style.transform = `translateY(${deltaY}px) scale(${1 - progress * 0.08})`;
      toast.style.opacity = `${1 - progress * 0.75}`;
    } else if (deltaY > 0 && Math.abs(deltaX) < 14) {
      // Swiping DOWN: rubber-band elastic tension
      const dampedY = deltaY * 0.22;
      toast.style.transform = `translateY(${dampedY}px)`;
      toast.style.opacity = '1';
    }

    if (Math.abs(deltaX) > 8) {
      // Swiping HORIZONTALLY: fling with tilt angle
      const rot = deltaX * 0.05;
      const dampedY = deltaY < 0 ? deltaY : deltaY * 0.2;
      const progress = Math.min(1, Math.abs(deltaX) / 180);
      toast.style.transform = `translate(${deltaX}px, ${dampedY}px) rotate(${rot}deg)`;
      toast.style.opacity = `${1 - progress * 0.75}`;
    }
  };

  const onDragEnd = (e) => {
    if (!isDragging) return;
    isDragging = false;

    const pt = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0] : (e.touches && e.touches[0]) ? e.touches[0] : e;
    const endX = pt ? pt.clientX : currentX;
    const endY = pt ? pt.clientY : currentY;
    const deltaX = endX - startX;
    const deltaY = endY - startY;

    // A. Swiped UP past threshold: dismiss up!
    if (deltaY < -28) {
      dismiss('up');
      return;
    }

    // B. Swiped RIGHT past threshold: dismiss right!
    if (deltaX > 55) {
      dismiss('right');
      return;
    }

    // C. Swiped LEFT past threshold: dismiss left!
    if (deltaX < -55) {
      dismiss('left');
      return;
    }

    // D. Not swiped far enough: snap back into resting position with spring bounce!
    toast.style.transition = 'transform 0.35s cubic-bezier(0.175, 0.885, 0.32, 1.275), opacity 0.25s ease';
    toast.style.transform = 'translate(0, 0) rotate(0deg) scale(1)';
    toast.style.opacity = '1';
    resumeTimer();
  };

  // Pointer events (Mobile Touch + Desktop Mouse)
  toast.addEventListener('pointerdown', onDragStart, { passive: true });
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pointermove', onDragMove, { passive: true });
    window.addEventListener('pointerup', onDragEnd, { passive: true });
    window.addEventListener('pointercancel', onDragEnd, { passive: true });
  }

  // Hover pause on desktop
  toast.addEventListener('mouseenter', pauseTimer);
  toast.addEventListener('mouseleave', resumeTimer);

  return toast;
}

if (typeof window !== 'undefined') {
  window.showSamsungToast = showSamsungToast;
  window.showToast = (msg, type = 'info', opts = {}) => showSamsungToast(msg, type, opts);
}


// ============================================================================
// KITCHEN ORDER ALARM SOUND ENGINE (CUSTOM R2 AUDIO VS CLASSIC CHIME)
// ============================================================================
export const KITCHEN_ALARM_MODES = {
  R2_CUSTOM: 'r2_custom',
  CLASSIC_CHIME: 'classic_chime'
};

const KITCHEN_ALARM_MODE_KEY = 'quickbite_kitchen_alarm_sound_mode';
export const STATIC_KITCHEN_ALARM_URL = '/audio/kitchen-alarm.mp3';
export const DEFAULT_KITCHEN_ALARM_URL = '/api/r2-audio';

let activeKitchenAudio = null;
let currentSoundMode = null;
let wasKitchenAlarmStoppedExplicitly = false;

export function getKitchenAlarmSoundMode() {
  if (currentSoundMode !== null) return currentSoundMode;
  try {
    if (typeof localStorage !== 'undefined') {
      const mode = localStorage.getItem(KITCHEN_ALARM_MODE_KEY);
      if (mode === KITCHEN_ALARM_MODES.CLASSIC_CHIME || mode === KITCHEN_ALARM_MODES.R2_CUSTOM) {
        currentSoundMode = mode;
        return mode;
      }
    }
  } catch {}
  return KITCHEN_ALARM_MODES.R2_CUSTOM;
}

export function setKitchenAlarmSoundMode(mode) {
  const targetMode = mode === KITCHEN_ALARM_MODES.CLASSIC_CHIME
    ? KITCHEN_ALARM_MODES.CLASSIC_CHIME
    : KITCHEN_ALARM_MODES.R2_CUSTOM;
  currentSoundMode = targetMode;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(KITCHEN_ALARM_MODE_KEY, targetMode);
    }
  } catch {}
  try {
    if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setKitchenAlarmMode === 'function') {
      window.AndroidNative.setKitchenAlarmMode(targetMode);
    }
  } catch {}
  return targetMode;
}

export function toggleKitchenAlarmSoundMode() {
  const current = getKitchenAlarmSoundMode();
  const next = current === KITCHEN_ALARM_MODES.R2_CUSTOM
    ? KITCHEN_ALARM_MODES.CLASSIC_CHIME
    : KITCHEN_ALARM_MODES.R2_CUSTOM;
  return setKitchenAlarmSoundMode(next);
}

export function getKitchenAlarmAudio() {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') return null;
  if (!activeKitchenAudio) {
    activeKitchenAudio = new Audio(STATIC_KITCHEN_ALARM_URL);
    activeKitchenAudio.loop = true;
    activeKitchenAudio.preload = 'auto';
    activeKitchenAudio.onerror = () => {
      if (activeKitchenAudio && activeKitchenAudio.src && !activeKitchenAudio.src.includes(DEFAULT_KITCHEN_ALARM_URL)) {
        activeKitchenAudio.src = DEFAULT_KITCHEN_ALARM_URL;
        activeKitchenAudio.load();
        if (!wasKitchenAlarmStoppedExplicitly) {
          try {
            const fallbackPlay = activeKitchenAudio.play();
            if (fallbackPlay && typeof fallbackPlay.catch === 'function') {
              fallbackPlay.catch(() => {});
            }
          } catch {}
        }
      }
    };
  }
  return activeKitchenAudio;
}

export async function startKitchenAlarmAudio({ onFallback = null } = {}) {
  wasKitchenAlarmStoppedExplicitly = false;
  const mode = getKitchenAlarmSoundMode();
  if (mode === KITCHEN_ALARM_MODES.CLASSIC_CHIME) {
    if (typeof onFallback === 'function') onFallback();
    return KITCHEN_ALARM_MODES.CLASSIC_CHIME;
  }

  try {
    const audio = getKitchenAlarmAudio();
    if (!audio) throw new Error('Audio element not supported');
    audio.currentTime = 0;

    audio.onplay = () => {
      if (typeof window !== 'undefined' && typeof window._stopKitchenChimeFallback === 'function') {
        window._stopKitchenChimeFallback();
      }
    };

    const playPromise = audio.play();
    if (playPromise !== undefined) {
      await playPromise;
    }
    if (typeof window !== 'undefined' && typeof window._stopKitchenChimeFallback === 'function') {
      window._stopKitchenChimeFallback();
    }
    return KITCHEN_ALARM_MODES.R2_CUSTOM;
  } catch (err) {
    console.warn('[NotificationService] Custom R2 alarm playback failed, falling back to classic chime:', err);
    const audio = getKitchenAlarmAudio();
    if (!audio || audio.paused) {
      if (typeof onFallback === 'function') onFallback();
    }
    return 'fallback_chime';
  }
}

export function stopKitchenAlarmAudio() {
  wasKitchenAlarmStoppedExplicitly = true;
  try {
    if (activeKitchenAudio) {
      activeKitchenAudio.pause();
      activeKitchenAudio.currentTime = 0;
    }
    if (typeof window !== 'undefined' && typeof window._stopKitchenChimeFallback === 'function') {
      window._stopKitchenChimeFallback();
    }
  } catch (err) {
    console.warn('[NotificationService] Error stopping kitchen alarm audio:', err);
  }
}

export function cleanSpeechText(raw) {
  return String(raw || '')
    .replace(/&/g, ' and ')
    .replace(/[•|]+/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

function defaultExtractComboParts(it) {
  if (!it || typeof it !== 'object') return [];
  const raw = it.comboItems ?? it.combo_items;
  if (Array.isArray(raw)) {
    return raw.map(v => String(v || '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(v => String(v || '').trim()).filter(Boolean);
    } catch {}
  }
  return [];
}

export function buildKitchenOrderSpeechText(order, { resolveComboParts = null } = {}) {
  if (!order || typeof order !== 'object') return '';
  const getCombo = typeof resolveComboParts === 'function' ? resolveComboParts : defaultExtractComboParts;
  const parts = [];

  if (Array.isArray(order.items) && order.items.length > 0) {
    order.items.forEach(it => {
      if (!it) return;
      const qty = Math.max(1, parseInt(it.quantity, 10) || 1);
      const itemName = cleanSpeechText(it.name || '');
      if (!itemName) return;
      const spiceMod = cleanSpeechText(it.spice || '');
      const sauceMod = cleanSpeechText(it.sauce || '');
      const modsText = [
        spiceMod ? `spice ${spiceMod}` : '',
        sauceMod ? `sauce ${sauceMod}` : ''
      ].filter(Boolean).join(', ');
      const comboParts = (getCombo(it) || []).map(cleanSpeechText).filter(Boolean);
      const itemPrefix = modsText ? `${qty} ${itemName}, ${modsText}` : `${qty} ${itemName}`;
      if (comboParts.length > 0) {
        const prefix = qty > 1 ? 'each combo includes' : 'combo items';
        parts.push(`${itemPrefix}, ${prefix}: ${comboParts.join(', ')}`);
      } else {
        parts.push(itemPrefix);
      }
    });
  }

  if (parts.length === 0 && order.itemsSummary) {
    const summaryText = cleanSpeechText(order.itemsSummary);
    if (summaryText) parts.push(summaryText);
  }

  const note = cleanSpeechText(
    order.kitchenNotes ||
    order.notes ||
    order.customerNotes ||
    (order.addressDetails && order.addressDetails.instructions) ||
    ''
  );
  if (note) {
    parts.push(`Note: ${note}`);
  }

  return parts.join('. ');
}

let pendingSpeakTimer = null;

function setKitchenAlarmAudioDuck(isDucked) {
  try {
    if (activeKitchenAudio) {
      activeKitchenAudio.volume = isDucked ? 0.12 : 1.0;
    }
  } catch {}
}

export function stopOrderSpeech() {
  if (pendingSpeakTimer) {
    clearTimeout(pendingSpeakTimer);
    pendingSpeakTimer = null;
  }
  setKitchenAlarmAudioDuck(false);
  try {
    if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.stopSpeaking === 'function') {
      window.AndroidNative.stopSpeaking();
    }
  } catch {}
  try {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
  } catch {}
}

function getPreferredSpeechVoice() {
  try {
    if (typeof window === 'undefined' || !window.speechSynthesis || typeof window.speechSynthesis.getVoices !== 'function') {
      return null;
    }
    const voices = window.speechSynthesis.getVoices() || [];
    if (voices.length === 0) return null;
    return (
      voices.find(v => /en[-_]in/i.test(v.lang)) ||
      voices.find(v => /^en[-_](gb|au)/i.test(v.lang)) ||
      voices.find(v => /^en/i.test(v.lang)) ||
      voices[0]
    );
  } catch {
    return null;
  }
}

export function speakOrderSpeechText(text, { onStart = null, onEnd = null, onError = null } = {}) {
  const clean = cleanSpeechText(text);
  if (!clean) {
    if (typeof onEnd === 'function') onEnd();
    return false;
  }

  if (pendingSpeakTimer) {
    clearTimeout(pendingSpeakTimer);
    pendingSpeakTimer = null;
  }

  try {
    if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.speakText === 'function') {
      if (typeof onStart === 'function') onStart();
      window.AndroidNative.speakText(clean);
      // Native WebView TTS has no JS completion callback; reset speech UI state cleanly after estimated readout
      const wordCount = clean.split(/\s+/).filter(Boolean).length;
      const estimatedMs = Math.max(2500, Math.min(18000, wordCount * 480 + 1200));
      pendingSpeakTimer = setTimeout(() => {
        pendingSpeakTimer = null;
        if (typeof onEnd === 'function') onEnd();
      }, estimatedMs);
      return true;
    }
  } catch {}

  if (typeof window === 'undefined' || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
    if (typeof onError === 'function') onError(new Error('Speech synthesis unavailable'));
    return false;
  }

  try {
    const synth = window.speechSynthesis;
    const startUtterance = () => {
      const utterance = new SpeechSynthesisUtterance(clean);
      const voice = getPreferredSpeechVoice();
      if (voice) {
        utterance.voice = voice;
        utterance.lang = voice.lang || 'en-IN';
      } else {
        utterance.lang = 'en-IN';
      }
      utterance.rate = 0.92;
      utterance.pitch = 1.05;
      utterance.volume = 1.0;
      utterance.onstart = () => {
        setKitchenAlarmAudioDuck(true);
        if (typeof onStart === 'function') onStart();
      };
      utterance.onend = () => {
        setKitchenAlarmAudioDuck(false);
        if (typeof onEnd === 'function') onEnd();
      };
      utterance.onerror = (ev) => {
        setKitchenAlarmAudioDuck(false);
        if (typeof onError === 'function') onError(ev);
      };
      setKitchenAlarmAudioDuck(true);
      if (typeof onStart === 'function') onStart();
      synth.speak(utterance);
      if (synth.paused && typeof synth.resume === 'function') {
        synth.resume();
      }
    };

    if (synth.speaking || synth.pending) {
      synth.cancel();
      pendingSpeakTimer = setTimeout(() => {
        pendingSpeakTimer = null;
        startUtterance();
      }, 60);
    } else {
      startUtterance();
    }
    return true;
  } catch (err) {
    if (typeof onError === 'function') onError(err);
    return false;
  }
}

/**
 * Converts a base64url VAPID public key into a Uint8Array for PushManager.subscribe.
 */
export function urlBase64ToUint8Array(base64String) {
  const clean = String(base64String || '').trim();
  const padding = '='.repeat((4 - (clean.length % 4)) % 4);
  const base64 = (clean + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

/**
 * Detects iPhone/iPad Safari browsers not currently running as a Home Screen PWA.
 */
export function isIphoneSafariNonStandalone(nav = typeof navigator !== 'undefined' ? navigator : null, win = typeof window !== 'undefined' ? window : null) {
  if (!nav || !win) return false;
  const ua = String(nav.userAgent || '');
  const isIphone = /iPhone/i.test(ua);
  if (!isIphone) return false;
  const isStandalone =
    nav.standalone === true ||
    Boolean(win.matchMedia && win.matchMedia('(display-mode: standalone)').matches);
  return !isStandalone;
}

let cachedVapidPublicKeyPromise = null;

export async function fetchWebPushPublicKey(fetchFn = null) {
  const doFetch = fetchFn || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) return { enabled: false, publicKey: null };
  try {
    if (!cachedVapidPublicKeyPromise) {
      cachedVapidPublicKeyPromise = doFetch('/api/push-subscribe', {
        method: 'GET',
        cache: 'no-store'
      })
        .then((res) => (res && res.ok ? res.json() : null))
        .then((data) => {
          if (data && data.enabled && data.publicKey) {
            return { enabled: true, publicKey: String(data.publicKey).trim() };
          }
          cachedVapidPublicKeyPromise = null;
          return { enabled: false, publicKey: null };
        })
        .catch(() => {
          cachedVapidPublicKeyPromise = null;
          return { enabled: false, publicKey: null };
        });
    }
    return await cachedVapidPublicKeyPromise;
  } catch {
    cachedVapidPublicKeyPromise = null;
    return { enabled: false, publicKey: null };
  }
}

function resolveLocalTrackingToken(orderId = '') {
  const cleanId = String(orderId || '').replace(/^#+/, '').trim();
  if (!cleanId || typeof localStorage === 'undefined') return '';
  try {
    const raw = localStorage.getItem('quickbite_tracking_tokens');
    if (!raw) return '';
    const tokens = JSON.parse(raw);
    if (!tokens || typeof tokens !== 'object') return '';
    return String(tokens[cleanId] || tokens[`#${cleanId}`] || tokens[orderId] || '').trim();
  } catch {
    return '';
  }
}

/**
 * Registers or re-links the device's Web Push subscription for live lock-screen order tracking.
 */
export async function subscribeOrderWebPush({
  orderId = '',
  customerPhone = '',
  trackingToken = '',
  accessToken = '',
  requestPermission = false
} = {}) {
  try {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') {
      return { ok: false, unsupported: true };
    }

    if (requestPermission && getSystemNotificationPermission() === 'default') {
      const perm = await requestSystemNotificationPermission();
      if (perm !== 'granted') {
        return { ok: false, permission: perm };
      }
    }

    if (getSystemNotificationPermission() !== 'granted') {
      return { ok: false, permission: getSystemNotificationPermission() };
    }

    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      return { ok: false, unsupported: true };
    }

    const vapid = await fetchWebPushPublicKey();
    if (!vapid.enabled || !vapid.publicKey) {
      return { ok: false, disabled: true };
    }

    const reg = await navigator.serviceWorker.ready;
    if (!reg || !reg.pushManager) {
      return { ok: false, unsupported: true };
    }

    const appServerKey = urlBase64ToUint8Array(vapid.publicKey);
    let subscription = await reg.pushManager.getSubscription();
    if (!subscription) {
      try {
        subscription = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey
        });
      } catch (subErr) {
        if (subErr && subErr.name === 'InvalidStateError') {
          const stale = await reg.pushManager.getSubscription();
          if (stale) await stale.unsubscribe().catch(() => {});
          subscription = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: appServerKey
          });
        } else {
          throw subErr;
        }
      }
    }

    if (!subscription) {
      return { ok: false, error: 'Push subscription unavailable' };
    }

    const subJson = typeof subscription.toJSON === 'function' ? subscription.toJSON() : subscription;
    const cleanOrderId = String(orderId || '').replace(/^#+/, '').trim();
    const resolvedTrackingToken = String(trackingToken || '').trim() || resolveLocalTrackingToken(cleanOrderId);
    const headers = { 'Content-Type': 'application/json' };
    const cleanAccessToken = String(accessToken || '').trim();
    if (cleanAccessToken) {
      headers['Authorization'] = `Bearer ${cleanAccessToken}`;
    }
    const res = await fetch('/api/push-subscribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        subscription: subJson,
        orderId: cleanOrderId || undefined,
        customerPhone: customerPhone ? String(customerPhone).trim() : undefined,
        trackingToken: resolvedTrackingToken || undefined
      })
    });

    const data = await res.json().catch(() => ({}));
    return {
      ok: Boolean(res.ok && data?.ok !== false),
      subscribed: Boolean(res.ok),
      orderId: cleanOrderId || null
    };
  } catch (err) {
    console.warn('[WebPush] Subscribe skipped/failed:', err?.message || err);
    return { ok: false, error: err?.message || 'Push subscription failed' };
  }
}

/**
 * Silently binds an already-granted browser/PWA push subscription to a newly placed orderId.
 */
export async function syncActivePushSubscriptionForOrder({
  orderId = '',
  customerPhone = '',
  trackingToken = '',
  accessToken = ''
} = {}) {
  try {
    if (getSystemNotificationPermission() !== 'granted') {
      return { ok: false, skipped: true };
    }
    return await subscribeOrderWebPush({
      orderId,
      customerPhone,
      trackingToken,
      accessToken,
      requestPermission: false
    });
  } catch {
    return { ok: false };
  }
}

