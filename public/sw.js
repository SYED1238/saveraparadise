/**
 * Savera Paradise - Advanced Background Service Worker
 * Handles:
 * 1. PWA Offline Caching & App Shell
 * 2. Background Notifications even when website/browser tabs are closed
 * 3. Web Push Events & OS Notification Click routing
 * 4. Background Supabase Order Polling & Sync Channel
 */

const CACHE_NAME = 'crispy-pwa-v33';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/admin.html',
  '/delivery.html',
  '/owner.html',
  '/corner.html',
  '/manifest.json',
  '/manifest-corner.json',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-192.png',
  '/icon-maskable-512.png',
  '/icon-192.svg',
  '/icon-512.svg'
];

// Install Event - Pre-cache App Shell & immediately take over
self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE).catch((err) => {
        console.warn('[SW] Pre-caching asset failed (ignorable):', err);
      });
    })
  );
});

// Activate Event - Purge All Outdated Caches Immediately
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if ((self.location && (self.location.hostname === 'localhost' || self.location.hostname === '127.0.0.1')) || (key !== CACHE_NAME && key !== 'savera-map-tiles-v1')) {
            console.log('[SW] Deleting stale cache:', key);
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// Fetch Event - Network First with Cache Fallback for PWA reliability
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);

  // Bypass SW caching on localhost/127.0.0.1 to avoid stale dev files
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
    return;
  }

  // Map Tiles Caching (Strict Google Maps) with Cache-First Strategy
  const isMapTile = (url.hostname.includes('google.com') || url.hostname.includes('googleapis.com')) &&
                    (url.pathname.includes('/vt/') || url.pathname.includes('/maps/vt'));

  if (isMapTile) {
    const MAP_CACHE_NAME = 'savera-map-tiles-v1';
    event.respondWith(
      caches.open(MAP_CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(event.request);
        if (cached) {
          return cached;
        }
        try {
          const networkRes = await fetch(event.request.clone());
          if (networkRes && (networkRes.status === 200 || networkRes.type === 'opaque')) {
            cache.put(event.request, networkRes.clone()).catch(() => {});
          }
          return networkRes;
        } catch (fetchErr) {
          return cached || new Response(null, { status: 504 });
        }
      })
    );
    return;
  }

  // Only handle same-origin requests in the service worker
  // Let the browser manage cross-origin CDNs, tile servers, and APIs natively
  if (url.origin !== self.location.origin) {
    return;
  }

  // Avoid caching Supabase REST, live APIs, Cloudflare storage, APK binaries, service worker, version manifest, or tokens
  if (url.origin.includes('supabase.co') || 
      url.origin.includes('cloudflarestorage.com') || 
      url.pathname === '/sw.js' ||
      url.pathname === '/version.json' ||
      url.pathname.startsWith('/api/') ||
      url.pathname.startsWith('/apk/') ||
      url.searchParams.has('tracking_token') ||
      url.searchParams.has('access_token')) {
    return;
  }

  // For HTML navigation, always fetch fresh from network when online to guarantee instant updates
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((networkResponse) => {
          const contentType = ((networkResponse && networkResponse.headers && networkResponse.headers.get('content-type')) || '').toLowerCase();
          if (networkResponse && networkResponse.status === 200 && contentType.includes('text/html')) {
            const responseToCache = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseToCache));
          }
          return networkResponse;
        })
        .catch(() => caches.match(event.request).then(cached => {
          if (cached) return cached;
          if (url.pathname.startsWith('/admin')) return caches.match('/admin.html');
          if (url.pathname.startsWith('/delivery')) return caches.match('/delivery.html');
          if (url.pathname.startsWith('/owner')) return caches.match('/owner.html');
          if (url.pathname.startsWith('/corner')) return caches.match('/corner.html');
          return caches.match('/index.html');
        }))
    );
    return;
  }

  const isNonHtmlAssetRequest = url.pathname.startsWith('/assets/') ||
    /\.(?:m?js|css|json|webmanifest|svg|png|jpe?g|webp|gif|ico|woff2?|ttf|eot)$/i.test(url.pathname);

  const purgeStaleHtmlShells = () => {
    caches.open(CACHE_NAME).then((cache) => {
      cache.delete(event.request).catch(() => {});
      ['/', '/index.html', '/admin.html', '/delivery.html', '/owner.html', '/corner.html'].forEach((shellPath) => {
        cache.delete(shellPath).catch(() => {});
      });
    }).catch(() => {});
  };

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        const respType = ((networkResponse && networkResponse.headers && networkResponse.headers.get('content-type')) || '').toLowerCase();
        const isHtmlFallback = Boolean(networkResponse && networkResponse.status === 200 && respType.includes('text/html'));

        if (isNonHtmlAssetRequest && (isHtmlFallback || (networkResponse && networkResponse.status === 404))) {
          purgeStaleHtmlShells();
          if (isHtmlFallback) {
            return new Response('Stale asset not found', {
              status: 404,
              headers: {
                'Content-Type': 'text/plain; charset=utf-8',
                'Cache-Control': 'no-store'
              }
            });
          }
          return networkResponse;
        }

        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseToCache));
        }
        return networkResponse;
      })
      .catch(() => caches.match(event.request).then(cached => {
        if (cached) {
          const cachedType = ((cached.headers && cached.headers.get('content-type')) || '').toLowerCase();
          if (isNonHtmlAssetRequest && cachedType.includes('text/html')) {
            purgeStaleHtmlShells();
            return new Response('Stale cached asset rejected', {
              status: 404,
              headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
            });
          }
          return cached;
        }
        return new Response('Offline: Asset not available in cache', { status: 503, statusText: 'Service Unavailable' });
      }))
  );
});

// Push Event - Receives Web Push when app is closed (Android TWA/Chrome, Desktop, iOS 16.4+ PWA)
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Savera Paradise Alert', body: event.data ? event.data.text() : 'New order update!' };
  }

  const cleanOrderId = String(data.orderId || data.data?.orderId || '').replace(/^#+/, '').trim();
  const resolvedUrl =
    data.url ||
    data.data?.url ||
    (cleanOrderId ? `/?trackOrder=${encodeURIComponent(cleanOrderId)}` : '/');
  const title = data.title || '🔔 Savera Paradise Order Update';
  const silent = Boolean(data.silent);
  const tag = data.tag || (cleanOrderId ? `savera-order-${cleanOrderId}` : 'savera-order-update');
  const renotify = silent
    ? false
    : (typeof data.renotify === 'boolean' ? data.renotify : true);

  const notifProto = typeof Notification !== 'undefined' && Notification.prototype ? Notification.prototype : null;
  const supportsActions = !notifProto || ('actions' in notifProto);
  const supportsVibrate = !notifProto || ('vibrate' in notifProto);
  const supportsImage = !notifProto || ('image' in notifProto);

  const body = data.body || 'Your order status has updated!';
  const notifData = {
    url: resolvedUrl,
    orderId: cleanOrderId
  };

  const options = {
    body,
    icon: data.icon || '/icon-192.png',
    badge: data.badge || '/icon-192.png',
    ...(data.image && supportsImage ? { image: data.image } : {}),
    tag,
    renotify,
    silent,
    data: notifData,
    ...(!silent && supportsVibrate ? { vibrate: [200, 100, 200] } : {}),
    requireInteraction: typeof data.requireInteraction === 'boolean' ? data.requireInteraction : false,
    ...(supportsActions
      ? {
          actions: [
            { action: 'open_order', title: '👀 Track Order' },
            { action: 'dismiss', title: '✕ Dismiss' }
          ]
        }
      : {})
  };

  event.waitUntil(
    Promise.resolve()
      .then(() => self.registration.showNotification(title, options))
      .catch(() =>
        self.registration.showNotification(title, {
          body,
          icon: '/icon-192.png',
          badge: '/icon-192.png',
          tag,
          data: notifData
        })
      )
  );
});

// Notification Click Event - Focus or Open /?trackOrder=<orderId>
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  if (event.action === 'dismiss') return;

  const notifData = event.notification.data || {};
  const cleanOrderId = String(notifData.orderId || '').replace(/^#+/, '').trim();
  const targetUrl = notifData.url || (cleanOrderId ? `/?trackOrder=${encodeURIComponent(cleanOrderId)}` : '/');

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      const normalize = (p) => { const c = (p || '/').replace(/\.html$/, '').replace(/\/$/, '') || '/'; return c === '/index' ? '/' : c; };
      const parsedTarget = new URL(targetUrl, self.location.origin);
      const normalizedTarget = normalize(parsedTarget.pathname);
      for (const client of windowClients) {
        if ('focus' in client) {
          const clientPath = new URL(client.url).pathname;
          if (normalize(clientPath) === normalizedTarget) {
            try {
              if (cleanOrderId) {
                client.postMessage({ type: 'OPEN_ORDER_TRACKER', orderId: cleanOrderId, url: targetUrl });
              }
            } catch {}
            return client.focus();
          }
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(parsedTarget.href);
      }
    })
  );
});

const trackedOrderIds = new Set();

// Message Listener from Web Pages (Allows background tabs to trigger notifications & track orders)
self.addEventListener('message', (event) => {
  if (!event.data) return;

  if (event.data.type === 'TRACK_ORDERS' && Array.isArray(event.data.orderIds)) {
    event.data.orderIds.forEach((id) => {
      if (id) trackedOrderIds.add(String(id));
    });
    return;
  }

  if (event.data.type === 'SHOW_NOTIFICATION') {
    const { title, options } = event.data;
    const defaultIcon = options?.icon || '/icon-192.png';
    self.registration.showNotification(title, {
      icon: defaultIcon,
      badge: defaultIcon,
      renotify: true,
      vibrate: [180, 90, 180, 90, 240],
      actions: [
        { action: 'open_app', title: '📍 Open App' },
        { action: 'dismiss', title: '✕ Dismiss' }
      ],
      ...options
    });
  }
});
