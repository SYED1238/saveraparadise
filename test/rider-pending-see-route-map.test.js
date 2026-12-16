import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => c && set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      if (typeof force === 'boolean') {
        if (force) set.add(c);
        else set.delete(c);
        return force;
      }
      if (set.has(c)) {
        set.delete(c);
        return false;
      }
      set.add(c);
      return true;
    },
    contains: (c) => set.has(c),
    toArray: () => Array.from(set)
  };
}

function makeMockEl(id = '', tag = 'div') {
  return {
    id,
    tagName: tag.toUpperCase(),
    textContent: '',
    innerHTML: '',
    disabled: false,
    className: '',
    style: {},
    dataset: {},
    classList: makeClassList()
  };
}

function extractRoutePreviewRuntime({
  orders = [],
  corners = {},
  gpsSynced = false,
  riderCoords = { lat: 0, lng: 0 },
  activeRider = { pin: '1234', name: 'Raju Rider' },
  existingActiveOrder = null,
  maxActiveOrders = 1,
  onLine = true,
  fetchImpl = null
} = {}) {
  const src = readText('delivery.js');
  const startMarker = '  // CACHED CUSTOMER-TRACKER-STYLE RIDER ROUTE PREVIEW MODAL';
  const endMarker = '  if (btnCloseRiderRoute) {';
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.notEqual(startIdx, -1, 'Could not find start of rider route modal section in delivery.js');
  assert.notEqual(endIdx, -1, 'Could not find end of rider route modal functions in delivery.js');
  const routeCode = src.slice(startIdx, endIdx);

  // Also grab getOrderPickupTargets for multi-stop ordering verification
  const targetsStart = src.indexOf('function getOrderPickupTargets(order)');
  const targetsEnd = src.indexOf('function getOrderPickupTarget(order)');
  const targetsCode = src.slice(targetsStart, targetsEnd);

  const elements = {
    modalRiderRouteBackdrop: makeMockEl('modal-rider-route-backdrop'),
    btnCloseRiderRoute: makeMockEl('btn-close-rider-route', 'button'),
    riderRouteOrderBadge: makeMockEl('rider-route-order-badge', 'span'),
    riderRouteModalTitle: makeMockEl('rider-route-modal-title', 'h3'),
    riderRoutePickupSub: makeMockEl('rider-route-pickup-sub', 'p'),
    riderRouteStatusPill: makeMockEl('rider-route-status-pill', 'span'),
    riderRouteStatusText: makeMockEl('rider-route-status-text', 'span'),
    btnRiderLayerStreet: makeMockEl('btn-rider-layer-street', 'button'),
    btnRiderLayerSat: makeMockEl('btn-rider-layer-sat', 'button'),
    btnRiderMapZoomIn: makeMockEl('btn-rider-map-zoom-in', 'button'),
    btnRiderMapZoomOut: makeMockEl('btn-rider-map-zoom-out', 'button'),
    btnRiderMapRecenter: makeMockEl('btn-rider-map-recenter', 'button'),
    riderRouteMapLoading: makeMockEl('rider-route-map-loading'),
    riderRouteLegendYou: makeMockEl('rider-route-legend-you', 'span'),
    riderRouteLegendPickup: makeMockEl('rider-route-legend-pickup', 'span'),
    riderRouteLegendDrop: makeMockEl('rider-route-legend-drop', 'span'),
    riderRouteDistanceBadge: makeMockEl('rider-route-distance-badge'),
    riderRouteAddressText: makeMockEl('rider-route-address-text', 'span'),
    riderRoutePayoutChip: makeMockEl('rider-route-payout-chip', 'span'),
    btnRiderRouteAction: makeMockEl('btn-rider-route-action', 'button'),
    riderRouteLeafletMap: makeMockEl('rider-route-leaflet-map')
  };

  const storageMap = new Map();
  const localStorageMock = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };

  const cacheStoreMap = new Map();
  const cachesMock = {
    open: async (name) => {
      if (!cacheStoreMap.has(name)) cacheStoreMap.set(name, new Map());
      const bucket = cacheStoreMap.get(name);
      return {
        match: async (url) => bucket.get(url) || undefined,
        put: async (url, res) => bucket.set(url, res)
      };
    }
  };

  const leafletState = {
    mapCreateCount: 0,
    mapRemoved: false,
    layersAdded: [],
    tileLayers: [],
    markers: [],
    polylines: [],
    fitBoundsCalls: [],
    invalidateCalls: 0,
    setViewCalls: []
  };

  const layerGroupMock = {
    _layers: [],
    addTo: () => layerGroupMock,
    clearLayers: () => {
      layerGroupMock._layers = [];
      leafletState.markers = [];
      leafletState.polylines = [];
    }
  };

  const mapInstanceMock = {
    _activeLayers: new Set(),
    setView: (center, zoom, opts) => {
      leafletState.setViewCalls.push({ center, zoom, opts });
      return mapInstanceMock;
    },
    hasLayer: (l) => mapInstanceMock._activeLayers.has(l),
    removeLayer: (l) => {
      mapInstanceMock._activeLayers.delete(l);
      return mapInstanceMock;
    },
    fitBounds: (b, opts) => {
      leafletState.fitBoundsCalls.push({ bounds: b, opts });
    },
    invalidateSize: () => {
      leafletState.invalidateCalls += 1;
    },
    zoomIn: () => {},
    zoomOut: () => {},
    remove: () => {
      leafletState.mapRemoved = true;
    }
  };

  const LMock = {
    map: (id, opts) => {
      leafletState.mapCreateCount += 1;
      leafletState.mapInitId = id;
      leafletState.mapInitOpts = opts;
      return mapInstanceMock;
    },
    tileLayer: (url, opts) => {
      const handlers = {};
      const layer = {
        url,
        opts,
        on: (evt, fn) => {
          handlers[evt] = fn;
        },
        emitTileError: (err) => handlers.tileerror && handlers.tileerror(err),
        addTo: (m) => {
          m._activeLayers.add(layer);
          if (!leafletState.layersAdded.includes(layer)) leafletState.layersAdded.push(layer);
          return layer;
        }
      };
      leafletState.tileLayers.push(layer);
      return layer;
    },
    layerGroup: () => ({
      ...layerGroupMock,
      addTo: () => layerGroupMock
    }),
    divIcon: (opts) => ({ type: 'divIcon', opts }),
    marker: (latlng, opts) => {
      const m = {
        latlng,
        opts,
        setLatLng: (next) => {
          m.latlng = next;
        },
        addTo: (grp) => {
          grp._layers.push(m);
          leafletState.markers.push(m);
          return m;
        }
      };
      return m;
    },
    polyline: (coords, opts) => {
      const p = {
        coords,
        opts,
        addTo: (grp) => {
          grp._layers.push(p);
          leafletState.polylines.push(p);
          return p;
        }
      };
      return p;
    },
    latLngBounds: (pts) => ({ pts })
  };

  const state = {
    gpsSynced,
    riderCoords: { ...riderCoords },
    activeRider: { ...activeRider },
    orders: orders.map((o) => ({ ...o })),
    existingActiveOrder,
    isDutyOn: true,
    onBreak: false,
    requestGpsCalls: 0,
    backNavSteps: [],
    toasts: []
  };

  const context = {
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Date,
    JSON,
    Promise,
    AbortSignal: typeof AbortSignal !== 'undefined' ? AbortSignal : undefined,
    localStorage: localStorageMock,
    navigator: {
      onLine,
      geolocation: {
        getCurrentPosition: () => { state.requestGpsCalls += 1; },
        watchPosition: () => { state.requestGpsCalls += 1; return 1; }
      }
    },
    window: { caches: cachesMock },
    caches: cachesMock,
    fetch: fetchImpl || (async () => ({ ok: false })),
    requestAnimationFrame: (fn) => fn(),
    L: LMock,
    document: {
      getElementById: (id) => {
        if (id === 'rider-route-leaflet-map') return elements.riderRouteLeafletMap;
        return null;
      }
    },
    RESTAURANT_COORDINATES: { lat: 12.715, lng: 77.281 },
    KITCHEN_INFO: { name: 'Savera Paradise', address: 'Ramanagara' },
    dataService: {
      getOrders: () => state.orders,
      getOrderById: (id) => state.orders.find((o) => o.id === id) || null,
      getActiveRider: () => state.activeRider,
      getRiderMaxActiveOrders: () => maxActiveOrders,
      getPayoutConfig: () => ({ model: 'fixed', fixedPerOrder: 25 }),
      calculateOrderPayout: () => ({ amount: 30, formula: 'Flat ₹30' }),
      calculateRoadDistanceSync: (lat, lng) => {
        const dLat = lat - 12.715;
        const dLng = lng - 77.281;
        return Math.round(Math.hypot(dLat, dLng) * 111 * 1.3 * 10) / 10 || 1.8;
      },
      getCornerById: (cid) => corners[cid] || null
    },
    resolveOrderDirectPickupStops: (order) => ({
      pickupLocationType: order.pickupLocationType || 'savera_main',
      directCornerIds: order.directCornerIds || [],
      includesMainKitchen: order.includesMainKitchen !== false
    }),
    getOrderDropCoordinates: (order) => {
      const lat = Number(order?.addressDetails?.lat ?? 0);
      const lng = Number(order?.addressDetails?.lng ?? 0);
      const valid = Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0);
      return {
        lat: valid ? lat : 12.715,
        lng: valid ? lng : 77.281,
        hasCustomerCoords: valid
      };
    },
    calculateDistanceKm: (lat1, lng1, lat2, lng2) => {
      const R = 6371;
      const dLat = (lat2 - lat1) * (Math.PI / 180);
      const dLng = (lng2 - lng1) * (Math.PI / 180);
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
      return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
    },
    isRiderGpsSyncedAndFresh: () => state.gpsSynced,
    getRiderCurrentActiveOrder: () => state.existingActiveOrder,
    isCashOnDelivery: (o) => String(o?.paymentMethod || 'cod').toLowerCase() === 'cod',
    extractCashAmount: (t) => Number(t || 0),
    cleanDeliveryAddress: (s) => String(s || 'Ramanagara'),
    formatDisplayOrderId: (id) => String(id || ''),
    escapeHtml: (s) => String(s ?? ''),
    getShiftStartTimeMs: () => 0,
    isRiderBreakSilenceActive: () => state.onBreak,
    showToast: (msg, type) => state.toasts.push({ msg, type }),
    backNav: {
      pushStep: (id, cb) => state.backNavSteps.push({ id, cb }),
      removeStep: (id) => {
        state.backNavSteps = state.backNavSteps.filter((s) => s.id !== id);
      }
    },
    get isDutyOn() { return state.isDutyOn; },
    isAcceptingOrder: false,
    riderLiveLocation: state.riderCoords,
    ...elements,
    RIDER_ROUTE_CACHE_KEY: 'quickbite_rider_route_cache_v1',
    RIDER_ROUTE_CACHE_TTL_MS: 7 * 24 * 60 * 60 * 1000,
    RIDER_ROUTE_CACHE_MAX_ENTRIES: 60,
    riderRouteGeometryCache: new Map(),
    riderPrecachedPointKeys: new Set(),
    routePreviewMap: null,
    routePreviewLayerGroup: null,
    routePreviewStreetLayer: null,
    routePreviewSatelliteLayer: null,
    routePreviewLayerMode: 'street',
    routePreviewRiderMarker: null,
    routePreviewFitPoints: [],
    activeRouteOrderId: null,
    routePreviewRenderSeq: 0,
    routePreviewHadGpsOnOpen: false
  };

  const wrappedCode = `
    ${targetsCode}
    ${routeCode}
    globalThis.__api = {
      openRiderRouteModal,
      closeRiderRouteModal,
      syncRiderRouteModalState,
      updateRiderRouteModalLivePosition,
      fetchCachedRiderRoadRoute,
      precacheRiderMapPoints,
      precacheRiderPendingMapTiles,
      ensureRiderRouteLeafletMap,
      applyRiderRouteMapLayer,
      getActiveRouteOrderId: () => activeRouteOrderId,
      getLayerMode: () => routePreviewLayerMode,
      getRouteCacheMap: () => riderRouteGeometryCache,
      getPrecachedKeys: () => riderPrecachedPointKeys
    };
  `;

  vm.createContext(context);
  vm.runInContext(wrappedCode, context);

  return {
    api: context.__api,
    elements,
    state,
    leafletState,
    storageMap,
    cacheStoreMap
  };
}

test('1. delivery.html contains the Customer-Live-Tracker-style Route Preview modal with unique IDs and single status CTA', () => {
  const html = readText('delivery.html');
  const requiredIds = [
    'modal-rider-route-backdrop',
    'btn-close-rider-route',
    'rider-route-order-badge',
    'rider-route-modal-title',
    'rider-route-pickup-sub',
    'rider-route-status-pill',
    'rider-route-status-text',
    'btn-rider-layer-street',
    'btn-rider-layer-sat',
    'btn-rider-map-zoom-in',
    'btn-rider-map-zoom-out',
    'btn-rider-map-recenter',
    'rider-route-leaflet-map',
    'rider-route-map-loading',
    'rider-route-legend-you',
    'rider-route-legend-pickup',
    'rider-route-legend-drop',
    'rider-route-distance-badge',
    'rider-route-address-text',
    'rider-route-payout-chip',
    'btn-rider-route-action'
  ];

  for (const id of requiredIds) {
    const matches = html.match(new RegExp(`id=["']${id}["']`, 'g')) || [];
    assert.equal(matches.length, 1, `Expected unique id="${id}" in delivery.html (found ${matches.length})`);
  }

  // Ensure the popup places the full-bleed map at the top before .rider-route-body with ONE action button inside .rider-route-single-action
  const modalStart = html.indexOf('id="modal-rider-route-backdrop"');
  const modalEnd = html.indexOf('id="modal-rider-drop-backdrop"');
  const modalSlice = html.slice(modalStart, modalEnd);
  assert.match(modalSlice, /id="rider-route-map-card"[\s\S]*class="rider-route-body"[\s\S]*class="rider-route-single-action"[\s\S]*id="btn-rider-route-action"/);
  assert.match(modalSlice, /class="tracker-map-floating-controls"/);
  assert.match(modalSlice, /class="rider-route-floating-top-left"/);
  assert.match(modalSlice, /class="rider-modal-close rider-route-floating-close"/);
});

test('2. delivery.css styles side-by-side Pending buttons and full-bleed Live-Tracker upper-border map cleanly', () => {
  const css = readText('delivery.css');
  assert.match(css, /\.row-kitchen-action\s*\{[\s\S]*display:\s*flex;/);
  assert.match(css, /\.btn-row-see-route\s*\{[\s\S]*min-height:\s*48px;/);
  assert.match(css, /\.row-kitchen-action\s+\.btn-row-pickup\s*\{[\s\S]*white-space:\s*normal;/);
  assert.match(css, /\.rider-route-modal-card\s*\{[\s\S]*padding:\s*0;/);
  assert.match(css, /\.tracker-live-map-card\s*\{[\s\S]*border-radius:\s*22px\s+22px\s+0\s+0;/);
  assert.match(css, /\.tracker-map-floating-controls\s*\{/);
  assert.match(css, /\.rider-modal-close\.rider-route-floating-close\s*\{/);
  assert.match(css, /\.btn-rider-route-action\.needs-gps-sync\s*\{/);
  assert.match(css, /\.btn-rider-route-action\.is-preparing\s*\{/);
  assert.match(css, /\.btn-rider-route-action\.is-locked\s*\{/);
  assert.match(css, /\.btn-rider-route-action\.is-claimed\s*\{/);
});

test('3. Pending cards render See Route beside every status button while Stage 1 Heading to Restaurant omits it', () => {
  const src = readText('delivery.js');

  // Verify Pending tab renders See Route alongside !isReady, existingActiveOrder, and ready_for_pickup
  const pendingStart = src.indexOf('riderOrdersList.innerHTML = sortedReadyOrders.map((order) => {');
  const pendingEnd = src.indexOf('      }).join(\'\');', pendingStart);
  assert.notEqual(pendingStart, -1);
  assert.notEqual(pendingEnd, -1);
  const pendingLoop = src.slice(pendingStart, pendingEnd + '      }).join(\'\');'.length);

  const runPendingWith = ({ status, gpsReady, existingActiveOrder = null }) => {
    const fnSrc = `(function() {
      const sortedReadyOrders = orders;
      const kitchenHtml = ${pendingLoop.slice('riderOrdersList.innerHTML = '.length)}
      return kitchenHtml;
    })()`;
    const context = {
      orders: [{
        id: '#QB-ROUTE-1',
        status,
        pickupCode: '9123',
        customerName: 'Asha',
        total: 240,
        paymentMethod: 'cod',
        addressDetails: { lat: 12.724, lng: 77.289, flatNo: '42', area: 'Ijoor' },
        items: [{ name: 'Masala Dosa', quantity: 2 }]
      }],
      successfulDeliveredCount: 0,
      payoutCfg: {},
      riderLiveLocation: { lat: 0, lng: 0 },
      RESTAURANT_COORDINATES: { lat: 12.715, lng: 77.281 },
      currentRider: { pin: '1234', name: 'Ravi' },
      existingActiveOrder,
      gpsReady,
      dataService: {
        getActiveRider: () => ({ pin: '1234', name: 'Ravi' }),
        getRiderMaxActiveOrders: () => 1,
        getAllAddressesRaw: () => [],
        getDishById: () => null,
        calculateRoadDistanceSync: () => 1.8,
        calculateOrderPayout: () => ({ amount: 30, formula: 'Flat 30' })
      },
      isCashOnDelivery: () => true,
      extractCashAmount: (t) => Number(t),
      escapeHtml: (s) => String(s ?? ''),
      formatDisplayOrderId: (id) => String(id),
      cleanDeliveryAddress: (s) => String(s),
      extractPhoneFromOrder: () => '',
      getOrderDropCoordinates: () => ({ lat: 12.724, lng: 77.289, hasCustomerCoords: true }),
      calculateDistanceKm: () => 1.5,
      getRiderCurrentActiveOrder: () => existingActiveOrder,
      isRiderGpsSyncedAndFresh: () => gpsReady,
      normalizeComboItems: () => [],
      getOrderPickupTargets: () => [{ isOutsideCorner: false, name: 'Savera Paradise', lat: 12.715, lng: 77.281 }],
      getNearestOrderPickupTarget: () => ({ isOutsideCorner: false, name: 'Savera Paradise', lat: 12.715, lng: 77.281 }),
      renderRiderCornerStatusChips: () => '',
      isPaidMidDeliveryOrder: () => false
    };
    return vm.runInNewContext(fnSrc, context);
  };

  for (const scenario of [
    { status: 'accepted', gpsReady: false },
    { status: 'cooking', gpsReady: false },
    { status: 'ready_for_pickup', gpsReady: false },
    { status: 'ready_for_pickup', gpsReady: true },
    { status: 'ready_for_pickup', gpsReady: true, existingActiveOrder: { id: '#QB-OLD' } }
  ]) {
    const html = runPendingWith(scenario);
    assert.match(html, /class="btn-row-see-route" data-action="see-route" data-id="#QB-ROUTE-1"/, `Missing See Route button for ${JSON.stringify(scenario)}`);
  }

  // Verify Stage 1 Heading to Restaurant section does NOT contain btn-row-see-route / see-route
  const stage1Start = src.indexOf('// Stage 1: Rider accepted order and is heading to Savera Paradise');
  const stage2Start = src.indexOf('const cnrKey = `quickbite_cnr_start_${cleanId}`;', stage1Start);
  assert.notEqual(stage1Start, -1);
  assert.notEqual(stage2Start, -1);
  const stage1Block = src.slice(stage1Start, stage2Start);
  assert.doesNotMatch(stage1Block, /see-route|btn-row-see-route/, 'Stage 1 cards must NOT show See Route button');
});

test('4. Persistent Leaflet map & caches: single map init, Google Street + Satellite + Ola fallback, CacheStorage tiles, and 7d OSRM route cache', async () => {
  let routeFetchCount = 0;
  let tileFetchCount = 0;
  const fetchMock = async (url) => {
    if (String(url).includes('router.project-osrm.org')) {
      routeFetchCount += 1;
      return {
        ok: true,
        json: async () => ({
          code: 'Ok',
          routes: [{
            distance: 2150,
            duration: 310,
            geometry: { coordinates: [[77.281, 12.715], [77.285, 12.720], [77.291, 12.726]] }
          }]
        })
      };
    }
    if (String(url).includes('google.com/vt/')) {
      tileFetchCount += 1;
      return { ok: true, type: 'opaque' };
    }
    return { ok: false };
  };

  const env = extractRoutePreviewRuntime({
    orders: [{
      id: '#QB-101',
      status: 'cooking',
      pickupCode: '4101',
      customerName: 'Karthik',
      total: 320,
      paymentMethod: 'cod',
      addressDetails: { lat: 12.726, lng: 77.291, flatNo: '12', area: 'MG Road' }
    }],
    gpsSynced: false,
    fetchImpl: fetchMock
  });

  // First open: initializes map once + fetches OSRM once + caches in localStorage
  await env.api.openRiderRouteModal('#QB-101');
  assert.equal(env.leafletState.mapCreateCount, 1);
  assert.equal(routeFetchCount, 1);
  assert.equal(env.state.requestGpsCalls, 0, 'Opening route popup must NEVER prompt or trigger GPS');
  assert.equal(env.leafletState.markers.length, 2, 'Pickup + Customer pins rendered without GPS');
  assert.equal(env.leafletState.polylines.length, 1, 'Delivery polyline rendered without GPS');

  // Verify Google Street (lyrs=m) + Satellite (lyrs=y) + Ola fallback on tileerror
  const streetLayer = env.leafletState.tileLayers.find((l) => l.url.includes('lyrs=m'));
  const satLayer = env.leafletState.tileLayers.find((l) => l.url.includes('lyrs=y'));
  assert.ok(streetLayer, 'Street layer must use Google vt lyrs=m');
  assert.ok(satLayer, 'Satellite layer must use Google vt lyrs=y');

  const fakeTile = { src: '', dataset: {} };
  streetLayer.emitTileError({ tile: fakeTile, coords: { x: 10, y: 20, z: 15 } });
  assert.equal(fakeTile.dataset.retried, 'true');
  streetLayer.emitTileError({ tile: fakeTile, coords: { x: 10, y: 20, z: 15 } });
  assert.equal(fakeTile.dataset.olaFallback, 'true');
  assert.equal(fakeTile.src, '/api/ola-maps?action=tile&z=15&x=10&y=20');

  // Layer switch toggles Street <-> Satellite
  env.api.applyRiderRouteMapLayer('satellite');
  assert.equal(env.api.getLayerMode(), 'satellite');
  env.api.applyRiderRouteMapLayer('street');
  assert.equal(env.api.getLayerMode(), 'street');

  // Verify route cache was persisted to localStorage
  const rawStored = JSON.parse(env.storageMap.get('quickbite_rider_route_cache_v1') || '{}');
  assert.equal(Object.keys(rawStored).length, 1);

  // Wait microtasks for background tile precache
  await new Promise((r) => setTimeout(r, 20));
  const tileBucket = env.cacheStoreMap.get('savera-map-tiles-v1');
  assert.ok(tileBucket && tileBucket.size > 0, 'Google tiles precached into savera-map-tiles-v1');
  const firstOpenTileFetches = tileFetchCount;
  assert.ok(firstOpenTileFetches > 0);

  // Close modal -> must NOT remove persistent map instance
  env.api.closeRiderRouteModal();
  assert.equal(env.leafletState.mapRemoved, false);
  assert.equal(env.api.getActiveRouteOrderId(), null);

  // Second open -> reuses same Leaflet map instance AND skips OSRM network fetch (0 new fetches)
  await env.api.openRiderRouteModal('#QB-101');
  assert.equal(env.leafletState.mapCreateCount, 1, 'Map instance must remain persistent across opens');
  assert.equal(routeFetchCount, 1, 'Cached route must NOT re-fetch OSRM');

  // Offline / new in-memory cache still hits localStorage route cache with 0 network calls
  env.api.getRouteCacheMap().clear();
  const offlineRoute = await env.api.fetchCachedRiderRoadRoute(12.715, 77.281, 12.726, 77.291);
  assert.equal(routeFetchCount, 1, 'Warm localStorage route cache serves coords without network');
  assert.equal(offlineRoute.coords.length, 3);

  // Check public/sw.js does NOT intercept /api/ola-maps (preserving universal-pwa-install-flow test #13)
  const swText = readText('public/sw.js');
  assert.doesNotMatch(swText, /ola-maps/);
});

test('5. Live status & accept button updates dynamically inside popup across cooking, ready (GPS off/on), limit lock, and rider claim', async () => {
  const env = extractRoutePreviewRuntime({
    orders: [{
      id: '#QB-202',
      status: 'accepted',
      pickupCode: '8202',
      customerName: 'Meena',
      total: 180,
      paymentMethod: 'online',
      addressDetails: { lat: 12.725, lng: 77.288, flatNo: '7', area: 'Vijayanagara' }
    }],
    gpsSynced: false
  });

  // 1) Accepted state populated immediately on open
  await env.api.openRiderRouteModal('#QB-202');
  assert.ok(env.elements.modalRiderRouteBackdrop.classList.contains('open'));
  assert.equal(env.elements.riderRouteStatusText.textContent, 'Accepted in Kitchen');
  assert.equal(env.elements.btnRiderRouteAction.disabled, true);
  assert.match(env.elements.btnRiderRouteAction.innerHTML, /Accepted in Kitchen/);

  // 2) Transitions to cooking while open
  env.state.orders[0].status = 'cooking';
  env.api.syncRiderRouteModalState();
  assert.equal(env.elements.riderRouteStatusText.textContent, 'Preparing in Kitchen');
  assert.equal(env.elements.btnRiderRouteAction.disabled, true);
  assert.match(env.elements.btnRiderRouteAction.innerHTML, /Preparing in Kitchen/);

  // 3) Transitions to ready_for_pickup while GPS is OFF -> Sync GPS & Take Order
  env.state.orders[0].status = 'ready_for_pickup';
  env.api.syncRiderRouteModalState();
  assert.equal(env.elements.riderRouteStatusText.textContent, 'Ready for Pickup');
  assert.equal(env.elements.btnRiderRouteAction.disabled, false);
  assert.match(env.elements.btnRiderRouteAction.innerHTML, /Sync GPS &amp; Take Order/);

  // 4) Rider enables GPS while modal is open -> draws You marker + approach leg and flips button to Take Order
  env.state.gpsSynced = true;
  env.state.riderCoords.lat = 12.712;
  env.state.riderCoords.lng = 77.279;
  env.api.syncRiderRouteModalState();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env.elements.btnRiderRouteAction.disabled, false);
  assert.match(env.elements.btnRiderRouteAction.innerHTML, /Take Order \(Bag #8202\)/);
  assert.equal(env.leafletState.markers.length, 3, 'Rider, Pickup, and Customer pins rendered after GPS sync');
  assert.equal(env.leafletState.polylines.length, 2, 'Both pickup approach and delivery leg rendered after GPS sync');

  // 5) Active order limit lock reflects live
  env.state.existingActiveOrder = { id: '#QB-OLD' };
  env.api.syncRiderRouteModalState();
  assert.equal(env.elements.btnRiderRouteAction.disabled, true);
  assert.match(env.elements.btnRiderRouteAction.innerHTML, /Limit 1 Order \(Active: #QB-OLD\)/);

  // 6) Another rider claims it
  env.state.existingActiveOrder = null;
  env.state.orders[0].assignedRiderPin = '9999';
  env.state.orders[0].assignedRiderName = 'Suresh';
  env.api.syncRiderRouteModalState();
  assert.equal(env.elements.btnRiderRouteAction.disabled, true);
  assert.match(env.elements.btnRiderRouteAction.innerHTML, /Accepted by Suresh/);

  // 7) Going On Break closes Route Preview modal cleanly
  env.state.orders[0].assignedRiderPin = '';
  await env.api.openRiderRouteModal('#QB-202');
  assert.equal(env.elements.modalRiderRouteBackdrop.classList.contains('open'), true);
  env.state.onBreak = true;
  env.api.syncRiderRouteModalState();
  assert.equal(env.elements.modalRiderRouteBackdrop.classList.contains('open'), false);
  env.state.onBreak = false;

  // 8) Claimed by current rider auto-closes modal
  await env.api.openRiderRouteModal('#QB-202');
  env.state.orders[0].assignedRiderPin = '1234';
  env.api.syncRiderRouteModalState();
  assert.equal(env.elements.modalRiderRouteBackdrop.classList.contains('open'), false);
  assert.equal(env.api.getActiveRouteOrderId(), null);

  // 9) OTA reload guard and post-transition invalidateSize guard exist in delivery.js
  const fullSrc = readText('delivery.js');
  assert.match(fullSrc, /#modal-rider-route-backdrop\.open/);
  assert.match(fullSrc, /seq === routePreviewRenderSeq && routePreviewMap/);
});
