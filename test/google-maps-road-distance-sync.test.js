import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (typeof globalThis.localStorage === 'undefined') {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(String(key)) ? store.get(String(key)) : null),
    setItem: (key, val) => store.set(String(key), String(val)),
    removeItem: (key) => store.delete(String(key)),
    clear: () => store.clear(),
    key: (i) => Array.from(store.keys())[i] ?? null,
    get length() { return store.size; }
  };
}
if (typeof globalThis.sessionStorage === 'undefined') {
  const store = new Map();
  globalThis.sessionStorage = {
    getItem: (key) => (store.has(String(key)) ? store.get(String(key)) : null),
    setItem: (key, val) => store.set(String(key), String(val)),
    removeItem: (key) => store.delete(String(key)),
    clear: () => store.clear()
  };
}

import {
  dataService,
  RESTAURANT_COORDINATES
} from '../dataService.js';
import {
  RESTAURANT_ANCHOR,
  computeRoadDistanceKm,
  fetchLiveRoadRoute,
  clearRoadRouteCache,
  resolveOrderDistanceAndRulesAsync,
  normalizeCornerRecord as normalizeNodeCornerRecord
} from '../api/_corners.js';
import {
  clearRoadRouteCache as clearCfRoadRouteCache,
  normalizeCornerRecord as normalizeCfCornerRecord
} from '../functions/api/_corners.js';
import nodeCheckoutHandler from '../api/checkout.js';
import { onRequest as cfCheckoutHandler } from '../functions/api/checkout.js';
import nodeOrderActionHandler from '../api/order-action.js';
import { onRequest as cfOrderActionHandler } from '../functions/api/order-action.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function createMockReqRes({ method = 'POST', url = '/api/checkout', headers = {}, body = null } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};
  const req = { method, url, query: {}, headers: { ...headers }, body };
  const res = {
    status(code) { statusCode = code; return this; },
    setHeader(key, val) { responseHeaders[key] = val; return this; },
    json(data) { responseData = data; return this; },
    end(payload) {
      if (payload && responseData === null) {
        try { responseData = JSON.parse(payload); } catch { responseData = payload; }
      }
      return this;
    },
    get statusCode() { return statusCode; },
    get data() { return responseData; }
  };
  return { req, res };
}

function createCfRequest(urlPath, body, headers = {}) {
  return new Request(`https://saveraparadise.foodbliz.in${urlPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
}

test('GOOGLE MAPS ROAD DISTANCE UNIFICATION & DUAL-API PARITY SUITE', async (t) => {
  const origFetch = globalThis.fetch;
  const origSettingsCache = dataService.settingsCache;
  const origDishesCache = dataService.dishesCache;
  const origCornersCache = dataService.cornersCache;
  const mockCfEnv = {
    SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!'
  };
  if (!process.env.SESSION_SECRET) {
    process.env.SESSION_SECRET = mockCfEnv.SESSION_SECRET;
  }

  // Coordinates from the reported Channapattana / Bengaluru-Mysuru Rd address
  // Straight-line = 6.82 km -> 1.55x = 10.6 km; Live OSRM road route = 7,155.7 m -> 7.2 km
  const HIGHWAY_ADDR = { lat: 12.682396, lng: 77.231561 };

  t.beforeEach(() => {
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
    clearRoadRouteCache();
    clearCfRoadRouteCache();
  });

  t.afterEach(() => {
    globalThis.fetch = origFetch;
    clearRoadRouteCache();
    clearCfRoadRouteCache();
  });

  t.after(() => {
    globalThis.fetch = origFetch;
    dataService.settingsCache = origSettingsCache;
    dataService.dishesCache = origDishesCache;
    dataService.cornersCache = origCornersCache;
  });

  await t.test('1. fetchLiveRoadRoute aligns computeRoadDistanceKm to OSRM driving route (10.6 km -> 7.2 km) and deduplicates concurrent fetches', async () => {
    assert.strictEqual(
      computeRoadDistanceKm(RESTAURANT_ANCHOR.lat, RESTAURANT_ANCHOR.lng, HIGHWAY_ADDR.lat, HIGHWAY_ADDR.lng),
      10.6,
      'Uncached fallback should remain 10.6 km'
    );

    let fetchCount = 0;
    globalThis.fetch = async (url) => {
      fetchCount++;
      assert.ok(String(url).includes('router.project-osrm.org/route/v1/driving/'));
      return {
        ok: true,
        async json() {
          return {
            code: 'Ok',
            routes: [{ distance: 7155.7, duration: 571.5 }]
          };
        }
      };
    };

    const [r1, r2] = await Promise.all([
      fetchLiveRoadRoute(RESTAURANT_ANCHOR.lat, RESTAURANT_ANCHOR.lng, HIGHWAY_ADDR.lat, HIGHWAY_ADDR.lng, { forceNetwork: true }),
      fetchLiveRoadRoute(RESTAURANT_ANCHOR.lat, RESTAURANT_ANCHOR.lng, HIGHWAY_ADDR.lat, HIGHWAY_ADDR.lng, { forceNetwork: true })
    ]);

    assert.strictEqual(fetchCount, 1, 'Concurrent identical route requests must deduplicate');
    assert.strictEqual(r1.source, 'osrm_live_road');
    assert.strictEqual(r1.distanceMeters, 7156);
    assert.strictEqual(r1.distanceKm, 7.16);
    assert.strictEqual(r1.roundedKm, 7.2);
    assert.strictEqual(r1.durationMins, 11);
    assert.deepStrictEqual(r1, r2);

    assert.strictEqual(
      computeRoadDistanceKm(RESTAURANT_ANCHOR.lat, RESTAURANT_ANCHOR.lng, HIGHWAY_ADDR.lat, HIGHWAY_ADDR.lng),
      7.2,
      'computeRoadDistanceKm must return cached live road route distance (7.2 km)'
    );
  });

  await t.test('2. Mirror fallback (routing.openstreetmap.de) recovers when primary OSRM fails, and bogus/failed calls do not poison cache', async () => {
    const calledUrls = [];
    globalThis.fetch = async (url) => {
      const sUrl = String(url);
      calledUrls.push(sUrl);
      if (sUrl.includes('router.project-osrm.org')) {
        throw new Error('Primary OSRM timeout');
      }
      return {
        ok: true,
        async json() {
          return {
            code: 'Ok',
            routes: [{ distance: 7155.7, duration: 571.5 }]
          };
        }
      };
    };

    const mirrorRes = await fetchLiveRoadRoute(RESTAURANT_ANCHOR.lat, RESTAURANT_ANCHOR.lng, HIGHWAY_ADDR.lat, HIGHWAY_ADDR.lng, { forceNetwork: true });
    assert.strictEqual(mirrorRes.source, 'osrm_live_road');
    assert.strictEqual(mirrorRes.roundedKm, 7.2);
    assert.strictEqual(calledUrls.length, 2);
    assert.ok(calledUrls[1].includes('routing.openstreetmap.de/routed-car/route/v1/driving/'));

    // Reject impossible short snap & total outage without poisoning cache
    clearRoadRouteCache();
    globalThis.sessionStorage.clear();
    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return { code: 'Ok', routes: [{ distance: 200, duration: 30 }] };
      }
    });
    const badSnap = await fetchLiveRoadRoute(RESTAURANT_ANCHOR.lat, RESTAURANT_ANCHOR.lng, HIGHWAY_ADDR.lat, HIGHWAY_ADDR.lng, { forceNetwork: true });
    assert.strictEqual(badSnap.source, 'calibrated_road');
    assert.strictEqual(
      computeRoadDistanceKm(RESTAURANT_ANCHOR.lat, RESTAURANT_ANCHOR.lng, HIGHWAY_ADDR.lat, HIGHWAY_ADDR.lng),
      10.6,
      'Failed/rejected route must not poison cache'
    );
  });

  await t.test('3. dataService resolves live road availability, saves accurate distanceKm, and heals stale saved address distance (10.57 -> 7.16)', async () => {
    const settings = {
      deliveryRadiusKm: 9,
      deliveryBaseRadiusKm: 3,
      deliveryExtraPerKmFee: 15,
      codEnabled: true,
      codDistanceLimitEnabled: true,
      codMaxDistanceKm: 8
    };
    dataService.settingsCache = settings;
    dataService.dishesCache = [{ id: 'd1', name: 'Biryani', price: 200, inStock: true }];
    dataService.cornersCache = [];
    localStorage.setItem('quickbite_settings', JSON.stringify(settings));

    globalThis.fetch = async (url) => {
      const sUrl = String(url);
      if (sUrl.includes('osrm') || sUrl.includes('openstreetmap')) {
        return {
          ok: true,
          async json() {
            return { code: 'Ok', routes: [{ distance: 7155.7, duration: 571.5 }] };
          }
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        async text() { return '[]'; },
        async json() { return []; }
      };
    };

    // Save legacy address first with stale 10.57 km
    const legacy = dataService.saveUserAddress({
      id: 'addr_legacy_test',
      userId: 'u1',
      name: 'Syed Hamza',
      phone: '7975463051',
      street: '22, Bengaluru - Mysuru Road',
      area: 'Bengaluru - Mysuru Road',
      lat: HIGHWAY_ADDR.lat,
      lng: HIGHWAY_ADDR.lng,
      distanceKm: 10.57,
      isDefault: true
    });
    assert.strictEqual(legacy.distanceKm, 10.57);

    // Resolve live road route -> availability changes from out-of-zone (10.6 > 9) to deliverable (7.2 <= 9) and fee ₹63
    const liveAvail = await dataService.resolveDeliveryAvailabilityAsync(
      HIGHWAY_ADDR.lat,
      HIGHWAY_ADDR.lng,
      [{ id: 'd1', qty: 1 }],
      { forceNetwork: true }
    );
    assert.strictEqual(liveAvail.distanceKm, 7.2);
    assert.strictEqual(liveAvail.deliverable, true);
    assert.strictEqual(liveAvail.extendedDistanceFee, 63); // (7.2 - 3) * 15
    assert.strictEqual(liveAvail.codDisabledByDistance, false); // 7.2 <= 8
    assert.strictEqual(dataService.calculateDistanceToRestaurant(HIGHWAY_ADDR.lat, HIGHWAY_ADDR.lng), 7.16);

    // Self-heal stale saved address distance
    const healed = dataService.updateAddressRoadDistance('addr_legacy_test', 7.16);
    assert.strictEqual(healed, true);
    const updatedAddrs = dataService.getUserAddresses('u1', null);
    assert.strictEqual(updatedAddrs[0].distanceKm, 7.16);

    // Saving a new address after route resolution stores live 7.16 km
    const freshSaved = dataService.saveUserAddress({
      userId: 'u1',
      name: 'Syed Hamza',
      phone: '7975463051',
      street: '22B, Bengaluru - Mysuru Road',
      area: 'Bengaluru - Mysuru Road',
      lat: HIGHWAY_ADDR.lat,
      lng: HIGHWAY_ADDR.lng
    });
    assert.strictEqual(freshSaved.distanceKm, 7.16);
  });

  await t.test('4. Outside-Corner-Only order resolves live road route from Corner anchor coordinates', async () => {
    globalThis.fetch = async (url) => {
      const sUrl = String(url);
      assert.ok(sUrl.includes('77.26,12.705'), `Expected corner coords in OSRM URL, got: ${sUrl}`);
      return {
        ok: true,
        async json() {
          return { code: 'Ok', routes: [{ distance: 4320, duration: 420 }] };
        }
      };
    };

    const corner = normalizeNodeCornerRecord({
      id: 'highway-corner',
      name: 'Highway Corner',
      corner_type: 'outside',
      is_enabled_by_kitchen: true,
      is_open_by_corner: true,
      custom_delivery_rules_enabled: true,
      delivery_base_radius_km: 2,
      delivery_max_radius_km: 6,
      delivery_extra_per_km_fee: 10,
      lat: 12.705,
      lng: 77.26
    });
    const cornersMap = new Map([[corner.id, corner]]);
    const evalRes = await resolveOrderDistanceAndRulesAsync({
      items: [{ id: 'c1', cornerId: 'highway-corner', cornerType: 'outside', quantity: 1 }],
      cornersMap,
      storeSettings: { deliveryRadiusKm: 7 },
      customerCoords: HIGHWAY_ADDR,
      forceNetwork: true
    });

    assert.strictEqual(evalRes.orderScope, 'outside_only');
    assert.strictEqual(evalRes.distanceOriginType, 'corner');
    assert.strictEqual(evalRes.distanceKm, 4.3);
    assert.strictEqual(evalRes.deliverable, true);
  });

  await t.test('5. Dual-API /api/checkout and /api/order-action (Node & CF) use live road distance when enabled', async () => {
    globalThis.fetch = async (url) => {
      const sUrl = String(url);
      if (sUrl.includes('osrm') || sUrl.includes('openstreetmap')) {
        return {
          ok: true,
          async json() {
            return { code: 'Ok', routes: [{ distance: 7155.7, duration: 571.5 }] };
          }
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        async text() { return '[]'; },
        async json() { return []; }
      };
    };

    const settings = {
      minOrderValue: 0,
      freeDeliveryEnabled: true,
      freeDeliveryThreshold: 0,
      deliveryFeeStandard: 40,
      platformFee: 0,
      deliveryBaseRadiusKm: 3,
      deliveryRadiusKm: 9, // Would fail at 10.6 km (1.55x), MUST pass at 7.2 km (OSRM)!
      deliveryExtraPerKmFee: 15,
      codEnabled: true,
      codDistanceLimitEnabled: true,
      codMaxDistanceKm: 8,
      kitchenPrepMinMins: 5,
      kitchenPrepMaxMins: 8
    };

    const checkoutBody = {
      items: [{ id: 'main-1', name: 'Biryani', price: 200, qty: 1 }],
      catalogDishes: [{ id: 'main-1', name: 'Biryani', price: 200, inStock: true }],
      simulateCorners: [],
      lat: HIGHWAY_ADDR.lat,
      lng: HIGHWAY_ADDR.lng,
      storeSettings: settings,
      __testLiveRoadRouting: true
    };

    // Node checkout
    const { req, res } = createMockReqRes({ body: checkoutBody });
    await nodeCheckoutHandler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.distanceKm, 7.2);
    assert.strictEqual(res.data.extendedDistanceFee, 63);
    assert.strictEqual(res.data.codDisabledByDistance, false);
    assert.strictEqual(res.data.eta, '16 - 19 Minutes');

    // Clear caches and run CF checkout
    clearRoadRouteCache();
    clearCfRoadRouteCache();
    const cfRes = await cfCheckoutHandler({
      request: createCfRequest('/api/checkout', checkoutBody),
      env: mockCfEnv
    });
    assert.strictEqual(cfRes.status, 200);
    const cfJson = await cfRes.json();
    assert.strictEqual(cfJson.distanceKm, 7.2);
    assert.strictEqual(cfJson.extendedDistanceFee, 63);
    assert.strictEqual(cfJson.codDisabledByDistance, false);
    assert.strictEqual(cfJson.eta, '16 - 19 Minutes');

    // Node & CF order-action check_cod_eligibility at 7.2 km with codMaxDistanceKm = 5 (blocked) vs 8 (allowed)
    clearRoadRouteCache();
    clearCfRoadRouteCache();
    const codBodyBlocked = {
      action: 'check_cod_eligibility',
      phone: '9876543210',
      lat: HIGHWAY_ADDR.lat,
      lng: HIGHWAY_ADDR.lng,
      items: [{ id: 'main-1', qty: 1 }],
      storeSettings: { ...settings, codMaxDistanceKm: 5 },
      __testLiveRoadRouting: true
    };
    const { req: nEligReq, res: nEligRes } = createMockReqRes({ url: '/api/order-action', body: codBodyBlocked });
    await nodeOrderActionHandler(nEligReq, nEligRes);
    assert.strictEqual(nEligRes.statusCode, 200);
    assert.strictEqual(nEligRes.data.codDistanceKm, 7.2);
    assert.strictEqual(nEligRes.data.codDisabledByDistance, true);

    clearRoadRouteCache();
    clearCfRoadRouteCache();
    const cfEligRes = await cfOrderActionHandler({
      request: createCfRequest('/api/order-action', codBodyBlocked),
      env: mockCfEnv
    });
    assert.strictEqual(cfEligRes.status, 200);
    const cfEligJson = await cfEligRes.json();
    assert.strictEqual(cfEligJson.codDistanceKm, 7.2);
    assert.strictEqual(cfEligJson.codDisabledByDistance, true);

    // Ensure normalizeCfCornerRecord export was exercised cleanly
    assert.strictEqual(normalizeCfCornerRecord({ id: 'c1', corner_type: 'outside' }).id, 'c1');
  });

  await t.test('6. Storefront, Admin & Rider UI wiring ensures live Google-Maps-like road routing across all views', () => {
    const mainJs = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
    const adminJs = fs.readFileSync(path.join(rootDir, 'admin.js'), 'utf8');
    const deliveryJs = fs.readFileSync(path.join(rootDir, 'delivery.js'), 'utf8');

    assert.match(mainJs, /function renderModalMapDistanceBadge\(check\)/);
    assert.match(mainJs, /function updateMapLocation[\s\S]*?resolveDeliveryAvailabilityAsync/);
    assert.match(mainJs, /btnProceedToDetails\.addEventListener\('click',\s*async/);
    assert.match(mainJs, /formDeliveryAddress\.addEventListener\('submit',\s*async/);
    assert.match(mainJs, /function warmAddressesRoadRoutes\(/);
    assert.match(mainJs, /function renderProfileAddresses\(\)[\s\S]*?calculateDistanceToRestaurant\(addr\.lat,\s*addr\.lng\)/);
    assert.match(mainJs, /function renderProfileAddresses\(\)[\s\S]*?warmAddressesRoadRoutes\(addresses,\s*cart\)/);
    assert.match(mainJs, /function renderCartAddresses\(\)[\s\S]*?warmAddressesRoadRoutes\(addresses,\s*cart\)/);
    assert.match(mainJs, /function renderCheckoutAddresses\(\)[\s\S]*?warmAddressesRoadRoutes\(addresses,\s*cart\)/);
    assert.match(mainJs, /updateHeroDeliveryDistanceBadge[\s\S]*?updateAddressRoadDistance\(activeAddr\.id,\s*roadRoute\.distanceKm\)/);
    assert.match(adminJs, /function updateCornerDistanceReadout[\s\S]*?dataService\.calculateRoadRoute\(pLat,\s*pLng\)/);
    assert.match(deliveryJs, /openBagPreviewModal[\s\S]*?dataService\.calculateRoadRoute\(dropCoords\.lat,\s*dropCoords\.lng\)/);
  });
});
