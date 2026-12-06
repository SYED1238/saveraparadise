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

import { dataService, RESTAURANT_COORDINATES } from '../dataService.js';
import nodeCheckoutHandler from '../api/checkout.js';
import { onRequest as cfCheckoutHandler } from '../functions/api/checkout.js';
import nodeOrderActionHandler from '../api/order-action.js';
import { onRequest as cfOrderActionHandler } from '../functions/api/order-action.js';
import { createAdminToken, signPayload as signNodePayload } from '../api/_auth.js';
import { signPayload as signCfPayload } from '../functions/api/_auth.js';
import {
  computeRoadDistanceKm,
  computeExtendedDistanceSurcharge as nodeComputeExtSurcharge,
  evaluateCornerAwareCheckout as nodeEvalCornerCheckout,
  normalizeCornerRecord as normalizeNodeCornerRecord,
  resolveOrderDistanceAndRules as nodeResolveDistanceAndRules
} from '../api/_corners.js';
import {
  computeExtendedDistanceSurcharge as cfComputeExtSurcharge,
  evaluateCornerAwareCheckout as cfEvalCornerCheckout,
  normalizeCornerRecord as normalizeCfCornerRecord,
  resolveOrderDistanceAndRules as cfResolveDistanceAndRules
} from '../functions/api/_corners.js';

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
    get data() { return responseData; },
    get responseData() { return responseData; },
    get headers() { return responseHeaders; }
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

// Continuous road distance before 0.1 km quantization so binary search lands dead-center in the target km bucket
function unroundedRoadKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLng = (lng2 - lng1) * (Math.PI / 180);
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) *
      Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return R * c * 1.55;
}

function findPointAtRoadKm(anchorLat, anchorLng, targetKm, south = false) {
  let lo = 0;
  let hi = 0.35;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    const candidateLat = south ? anchorLat - mid : anchorLat + mid;
    if (unroundedRoadKm(anchorLat, anchorLng, candidateLat, anchorLng) < targetKm) lo = mid;
    else hi = mid;
  }
  const lat = Number((south ? anchorLat - (lo + hi) / 2 : anchorLat + (lo + hi) / 2).toFixed(6));
  const lng = Number(anchorLng.toFixed(6));
  return {
    lat,
    lng,
    measuredKm: computeRoadDistanceKm(anchorLat, anchorLng, lat, lng)
  };
}

test('DUAL-DOT EXTENDED DISTANCE FEE, COD DISTANCE LIMIT & CORNER SEPARATION SUITE', async (t) => {
  const mockCfEnv = {
    SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!'
  };
  if (!process.env.SESSION_SECRET) {
    process.env.SESSION_SECRET = mockCfEnv.SESSION_SECRET;
  }

  const origSettingsCache = dataService.settingsCache;
  const origCornersCache = dataService.cornersCache;
  const origDishesCache = dataService.dishesCache;
  const origAddressesCache = dataService.addressesCache;

  const CORNER_PIN = findPointAtRoadKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, 4.0, false);

  const catalogDishes = [
    { id: 'main-1', name: 'Main Dum Biryani', price: 200, inStock: true, cornerId: null },
    { id: 'main-roti', name: 'Tandoori Roti', price: 30, inStock: true, cornerId: null },
    { id: 'sc-sweet', name: 'Hot Jalebi Box', price: 150, inStock: true, cornerId: 'sweet-corner' },
    { id: 'jc-shake', name: 'Mango Thick Shake', price: 120, inStock: true, cornerId: 'juice-corner' },
    { id: 'pc-ice', name: 'Personal Scoop', price: 80, inStock: true, cornerId: 'personal-ice' }
  ];

  const simulateCorners = [
    {
      id: 'sweet-corner',
      name: 'Sweet Corner',
      corner_type: 'outside',
      is_enabled_by_kitchen: true,
      is_open_by_corner: true,
      handover_mode: 'auto',
      corner_only_delivery_mode: 'fixed',
      corner_only_delivery_fee: 25,
      custom_delivery_rules_enabled: true,
      delivery_base_radius_km: 2,
      delivery_max_radius_km: 5,
      delivery_extra_per_km_fee: 20,
      cod_distance_limit_enabled: true,
      cod_max_distance_km: 2.5,
      promo_allowed: false,
      dynamic_pricing_enabled: false,
      lat: CORNER_PIN.lat,
      lng: CORNER_PIN.lng
    },
    {
      id: 'juice-corner',
      name: 'Juice Corner',
      corner_type: 'outside',
      is_enabled_by_kitchen: true,
      is_open_by_corner: true,
      handover_mode: 'auto',
      corner_only_delivery_mode: 'rider_distance',
      corner_only_delivery_fee: 0,
      custom_delivery_rules_enabled: true,
      delivery_base_radius_km: 2,
      delivery_max_radius_km: 5,
      delivery_extra_per_km_fee: 20,
      cod_distance_limit_enabled: true,
      cod_max_distance_km: 2.0,
      promo_allowed: false,
      dynamic_pricing_enabled: false,
      lat: CORNER_PIN.lat,
      lng: CORNER_PIN.lng
    },
    {
      id: 'personal-ice',
      name: 'Personal Ice Cream',
      corner_type: 'personal',
      is_enabled_by_kitchen: true,
      is_open_by_corner: true,
      handover_mode: 'bring_to_savera',
      promo_allowed: false,
      dynamic_pricing_enabled: false
    }
  ];

  const baseKitchenSettings = {
    minOrderValue: 0,
    freeDeliveryEnabled: true,
    freeDeliveryThreshold: 0,
    deliveryFeeStandard: 40,
    platformFee: 0,
    deliveryBaseRadiusKm: 3,
    deliveryRadiusKm: 6,
    deliveryExtraPerKmFee: 15,
    codEnabled: true,
    codDistanceLimitEnabled: true,
    codMaxDistanceKm: 3,
    payoutConfig: {
      activeMethod: 'tiered_standard',
      tieredStandard: { basePay: 25, baseKm: 1.0, extraKmRate: 10 }
    }
  };

  function seedClientState(settings = baseKitchenSettings, corners = simulateCorners) {
    const normalizedCorners = corners.map(c => normalizeNodeCornerRecord(c));
    dataService.settingsCache = { ...settings };
    dataService.cornersCache = normalizedCorners;
    dataService.dishesCache = [...catalogDishes];
    globalThis.localStorage.setItem('quickbite_settings', JSON.stringify(settings));
    globalThis.localStorage.setItem('quickbite_corners', JSON.stringify(normalizedCorners));
    globalThis.localStorage.setItem('quickbite_dishes', JSON.stringify(catalogDishes));
  }

  t.beforeEach(() => {
    globalThis.localStorage.clear();
    seedClientState(baseKitchenSettings, simulateCorners);
  });

  t.after(() => {
    dataService.settingsCache = origSettingsCache;
    dataService.cornersCache = origCornersCache;
    dataService.dishesCache = origDishesCache;
    dataService.addressesCache = origAddressesCache;
  });

  await t.test('1. Dual-dot Kitchen pricing: Free-for-All + decimal extended ₹/km + out-of-zone > Dot 2 (Node, CF, dataService)', async () => {
    assert.strictEqual(nodeComputeExtSurcharge(3.0, 3, 15), 0);
    assert.strictEqual(nodeComputeExtSurcharge(4.2, 3, 15), 18);
    assert.strictEqual(nodeComputeExtSurcharge(6.0, 3, 15), 45);
    assert.strictEqual(cfComputeExtSurcharge(4.2, 3, 15), 18);

    const cases = [
      { targetKm: 2.5, expectedBase: 0, expectedExt: 0, expectedTotalFee: 0 },
      { targetKm: 3.0, expectedBase: 0, expectedExt: 0, expectedTotalFee: 0 },
      { targetKm: 4.2, expectedBase: 0, expectedExt: 18, expectedTotalFee: 18 },
      { targetKm: 6.0, expectedBase: 0, expectedExt: 45, expectedTotalFee: 45 }
    ];

    for (const c of cases) {
      const pt = findPointAtRoadKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, c.targetKm, true);
      assert.strictEqual(pt.measuredKm, c.targetKm);

      const clientCheck = dataService.checkDeliveryAvailability(pt.lat, pt.lng, [{ id: 'main-1', qty: 1 }]);
      assert.strictEqual(clientCheck.deliverable, true, `Client should allow ${c.targetKm} km`);
      assert.strictEqual(clientCheck.extendedDistanceFee, c.expectedExt, `Client ext fee at ${c.targetKm} km`);

      const body = {
        items: [{ id: 'main-1', qty: 1 }],
        catalogDishes,
        simulateCorners,
        lat: pt.lat,
        lng: pt.lng,
        storeSettings: { ...baseKitchenSettings }
      };

      const { req, res } = createMockReqRes({ body });
      await nodeCheckoutHandler(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.baseDeliveryFee, c.expectedBase);
      assert.strictEqual(res.data.extendedDistanceFee, c.expectedExt);
      assert.strictEqual(res.data.deliveryFee, c.expectedTotalFee);
      assert.strictEqual(res.data.distanceOriginType, 'kitchen');

      const cfRes = await cfCheckoutHandler({ request: createCfRequest('/api/checkout', body), env: mockCfEnv });
      assert.strictEqual(cfRes.status, 200);
      const cfJson = await cfRes.json();
      assert.strictEqual(cfJson.deliveryFee, c.expectedTotalFee);
      assert.strictEqual(cfJson.extendedDistanceFee, c.expectedExt);
      assert.strictEqual(cfJson.baseDeliveryFee, c.expectedBase);
    }

    // Beyond Dot 2 (6.1 km) -> rejected
    const outPt = findPointAtRoadKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, 6.1, true);
    const outCheck = dataService.checkDeliveryAvailability(outPt.lat, outPt.lng, [{ id: 'main-1', qty: 1 }]);
    assert.strictEqual(outCheck.deliverable, false);
    assert.strictEqual(outCheck.reason, 'out_of_zone');

    const outBody = {
      items: [{ id: 'main-1', qty: 1 }],
      catalogDishes,
      simulateCorners,
      lat: outPt.lat,
      lng: outPt.lng,
      storeSettings: { ...baseKitchenSettings }
    };
    const { req: oReq, res: oRes } = createMockReqRes({ body: outBody });
    await nodeCheckoutHandler(oReq, oRes);
    assert.strictEqual(oRes.statusCode, 400);
    assert.match(oRes.data.error, /outside our delivery area/i);

    const cfOutRes = await cfCheckoutHandler({ request: createCfRequest('/api/checkout', outBody), env: mockCfEnv });
    assert.strictEqual(cfOutRes.status, 400);
  });

  await t.test('2. Kitchen Standard Fee (₹40) adds extended ₹/km on top: ₹58 at 4.2 km, ₹85 at 6.0 km', async () => {
    const paidSettings = {
      ...baseKitchenSettings,
      freeDeliveryThreshold: 500, // order ₹200 -> Card 1 charges ₹40 standard fee
      deliveryFeeStandard: 40
    };
    seedClientState(paidSettings, simulateCorners);

    const pt42 = findPointAtRoadKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, 4.2, true);
    const body42 = {
      items: [{ id: 'main-1', qty: 1 }], // ₹200
      catalogDishes,
      simulateCorners,
      lat: pt42.lat,
      lng: pt42.lng,
      storeSettings: paidSettings
    };
    const { req: req42, res: res42 } = createMockReqRes({ body: body42 });
    await nodeCheckoutHandler(req42, res42);
    assert.strictEqual(res42.statusCode, 200);
    assert.strictEqual(res42.data.baseDeliveryFee, 40);
    assert.strictEqual(res42.data.extendedDistanceFee, 18);
    assert.strictEqual(res42.data.deliveryFee, 58);
    assert.strictEqual(res42.data.numericTotal, 258);

    const preview42 = dataService.calculateCartCheckoutPreview({
      items: [{ id: 'main-1', quantity: 1, price: 200 }],
      activePromo: null,
      customerCoords: { lat: pt42.lat, lng: pt42.lng }
    });
    assert.strictEqual(preview42.baseDeliveryFee, 40);
    assert.strictEqual(preview42.extendedDistanceFee, 18);
    assert.strictEqual(preview42.deliveryFee, 58);

    const pt60 = findPointAtRoadKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, 6.0, true);
    const body60 = { ...body42, lat: pt60.lat, lng: pt60.lng };
    const cfRes60 = await cfCheckoutHandler({ request: createCfRequest('/api/checkout', body60), env: mockCfEnv });
    const cfJson60 = await cfRes60.json();
    assert.strictEqual(cfRes60.status, 200);
    assert.strictEqual(cfJson60.baseDeliveryFee, 40);
    assert.strictEqual(cfJson60.extendedDistanceFee, 45);
    assert.strictEqual(cfJson60.deliveryFee, 85);
    assert.strictEqual(cfJson60.numericTotal, 285);
  });

  await t.test('3. Kitchen COD distance cutoff: <= 3 km allowed, > 3 km disables COD & returns 403 COD_DISABLED_DISTANCE while Online Pay works', async () => {
    const ptInside = findPointAtRoadKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, 3.0, true);
    const ptBeyond = findPointAtRoadKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, 3.2, true);

    // 3.0 km allowed
    const bodyOk = {
      items: [{ id: 'main-1', qty: 1 }],
      catalogDishes,
      simulateCorners,
      lat: ptInside.lat,
      lng: ptInside.lng,
      storeSettings: { ...baseKitchenSettings }
    };
    const { req: okReq, res: okRes } = createMockReqRes({ body: bodyOk });
    await nodeCheckoutHandler(okReq, okRes);
    assert.strictEqual(okRes.statusCode, 200);
    assert.strictEqual(okRes.data.codDisabledByDistance, false);

    // 3.2 km disabled in /api/checkout + check_cod_eligibility + create_order
    const bodyFar = { ...bodyOk, lat: ptBeyond.lat, lng: ptBeyond.lng };
    const { req: farReq, res: farRes } = createMockReqRes({ body: bodyFar });
    await nodeCheckoutHandler(farReq, farRes);
    assert.strictEqual(farRes.statusCode, 200);
    assert.strictEqual(farRes.data.codDisabledByDistance, true);
    assert.strictEqual(farRes.data.codMaxDistanceKm, 3);

    const { req: eligReq, res: eligRes } = createMockReqRes({
      url: '/api/order-action',
      body: {
        action: 'check_cod_eligibility',
        phone: '9876543210',
        lat: ptBeyond.lat,
        lng: ptBeyond.lng,
        items: [{ id: 'main-1', qty: 1 }],
        simulateCorners,
        storeSettings: { ...baseKitchenSettings }
      }
    });
    await nodeOrderActionHandler(eligReq, eligRes);
    assert.strictEqual(eligRes.statusCode, 200);
    assert.strictEqual(eligRes.data.codDisabledByDistance, true);
    assert.strictEqual(eligRes.data.codMaxDistanceKm, 3);

    const cfEligRes = await cfOrderActionHandler({
      request: createCfRequest('/api/order-action', {
        action: 'check_cod_eligibility',
        phone: '9876543210',
        lat: ptBeyond.lat,
        lng: ptBeyond.lng,
        items: [{ id: 'main-1', qty: 1 }],
        simulateCorners,
        storeSettings: { ...baseKitchenSettings }
      }),
      env: mockCfEnv
    });
    const cfEligJson = await cfEligRes.json();
    assert.strictEqual(cfEligJson.codDisabledByDistance, true);
    assert.strictEqual(cfEligJson.codMaxDistanceKm, 3);

    // Signed token carrying codDisabledByDistance must block customer COD create_order with 403
    const nodeCodToken = signNodePayload({
      items: [{ id: 'main-1', name: 'Main Dum Biryani', price: 200, quantity: 1 }],
      numericTotal: 203,
      deliveryFee: 3,
      discount: 0,
      platformFee: 0,
      codDisabledByDistance: true,
      codMaxDistanceKm: 3,
      codDistanceReason: 'COD unavailable beyond 3 km',
      timestamp: Date.now()
    });
    const { req: createCodReq, res: createCodRes } = createMockReqRes({
      url: '/api/order-action',
      body: {
        action: 'create_order',
        checkoutToken: nodeCodToken,
        order: {
          id: '#QB-DIST-1',
          customerPhone: '9876543210',
          lat: ptBeyond.lat,
          lng: ptBeyond.lng,
          paymentMethod: 'Cash on Delivery (COD)',
          isPaidOnline: false,
          items: [{ id: 'main-1', quantity: 1, price: 200 }]
        }
      }
    });
    await nodeOrderActionHandler(createCodReq, createCodRes);
    assert.strictEqual(createCodRes.statusCode, 403);
    assert.strictEqual(createCodRes.data.code, 'COD_DISABLED_DISTANCE');

    const cfCodToken = signCfPayload({
      items: [{ id: 'main-1', name: 'Main Dum Biryani', price: 200, quantity: 1 }],
      numericTotal: 203,
      deliveryFee: 3,
      discount: 0,
      platformFee: 0,
      codDisabledByDistance: true,
      codMaxDistanceKm: 3,
      codDistanceReason: 'COD unavailable beyond 3 km',
      timestamp: Date.now()
    }, mockCfEnv);
    const cfCreateCodRes = await cfOrderActionHandler({
      request: createCfRequest('/api/order-action', {
        action: 'create_order',
        checkoutToken: cfCodToken,
        order: {
          id: '#QB-DIST-2',
          customerPhone: '9876543210',
          lat: ptBeyond.lat,
          lng: ptBeyond.lng,
          paymentMethod: 'Cash on Delivery (COD)',
          isPaidOnline: false,
          items: [{ id: 'main-1', quantity: 1, price: 200 }]
        }
      }),
      env: mockCfEnv
    });
    assert.strictEqual(cfCreateCodRes.status, 403);
    const cfCreateCodJson = await cfCreateCodRes.json();
    assert.strictEqual(cfCreateCodJson.code, 'COD_DISABLED_DISTANCE');

    // Online payment / staff-verified paid order at the exact same 3.2 km address MUST succeed!
    const adminToken = createAdminToken('admin');
    const { req: onlineReq, res: onlineRes } = createMockReqRes({
      url: '/api/order-action',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        action: 'create_order',
        checkoutToken: nodeCodToken,
        order: {
          id: '#QB-DIST-ONL1',
          customerPhone: '9876543210',
          lat: ptBeyond.lat,
          lng: ptBeyond.lng,
          paymentMethod: 'Online (Cashfree UPI/Cards)',
          paymentStatus: 'Paid',
          isPaidOnline: true,
          items: [{ id: 'main-1', quantity: 1, price: 200 }]
        }
      }
    });
    await nodeOrderActionHandler(onlineReq, onlineRes);
    assert.strictEqual(onlineRes.statusCode, 200);
    assert.strictEqual(onlineRes.data.success, true);

    // Client dataService.checkCustomerCodEligibility & addOrder return COD_DISABLED_DISTANCE at 3.2 km
    const clientCodCheck = await dataService.checkCustomerCodEligibility({
      phone: '9876543210',
      lat: ptBeyond.lat,
      lng: ptBeyond.lng,
      items: [{ id: 'main-1', qty: 1 }]
    });
    assert.strictEqual(clientCodCheck.codDisabledByDistance, true);

    const offlineAddRes = await dataService.addOrder({
      id: '#QB-OFF-DIST',
      customerPhone: '9876543210',
      lat: ptBeyond.lat,
      lng: ptBeyond.lng,
      paymentMethod: 'Cash on Delivery (COD)',
      items: [{ id: 'main-1', quantity: 1, price: 200 }]
    });
    assert.strictEqual(offlineAddRes.success, false);
    assert.strictEqual(offlineAddRes.code, 'COD_DISABLED_DISTANCE');
  });

  await t.test('4. Outside-Corner-Only order uses Corner GPS pin & custom Dual-Dot + COD rules even if outside Kitchen 6km zone', async () => {
    // 3.5 km north of Sweet Corner (which is ~7.5 km north of Main Kitchen -> would fail Kitchen 6 km cap!)
    const ptNearCorner = findPointAtRoadKm(CORNER_PIN.lat, CORNER_PIN.lng, 3.5, false);

    // Sweet Corner rules: Dot1 = 2 km, Dot2 = 5 km, +₹20/km, fixed ₹25, COD max = 2.5 km
    const outsideBody = {
      items: [{ id: 'sc-sweet', qty: 1 }],
      catalogDishes,
      simulateCorners,
      lat: ptNearCorner.lat,
      lng: ptNearCorner.lng,
      storeSettings: { ...baseKitchenSettings }
    };
    const { req, res } = createMockReqRes({ body: outsideBody });
    await nodeCheckoutHandler(req, res);
    assert.strictEqual(res.statusCode, 200, '3.5 km from Sweet Corner must stay deliverable despite being ~7.5 km from Kitchen');
    assert.strictEqual(res.data.orderScope, 'outside_only');
    assert.strictEqual(res.data.distanceOriginType, 'corner');
    assert.strictEqual(res.data.distanceOriginName, 'Sweet Corner');
    assert.ok(Math.abs(res.data.distanceKm - 3.5) <= 0.1);
    assert.strictEqual(res.data.baseDeliveryFee, 25);
    assert.strictEqual(res.data.extendedDistanceFee, 30); // (3.5 - 2) * 20
    assert.strictEqual(res.data.deliveryFee, 55);
    assert.strictEqual(res.data.codDisabledByDistance, true);
    assert.strictEqual(res.data.codMaxDistanceKm, 2.5);

    const cfRes = await cfCheckoutHandler({ request: createCfRequest('/api/checkout', outsideBody), env: mockCfEnv });
    const cfJson = await cfRes.json();
    assert.strictEqual(cfRes.status, 200);
    assert.strictEqual(cfJson.deliveryFee, 55);
    assert.strictEqual(cfJson.codDisabledByDistance, true);

    // Same corner at 2.2 km (<= 2.5 km COD limit) -> COD allowed & fee ₹25 + (2.2 - 2)*20 = ₹29
    const ptCodOk = findPointAtRoadKm(CORNER_PIN.lat, CORNER_PIN.lng, 2.2, false);
    const { req: okReq, res: okRes } = createMockReqRes({
      body: { ...outsideBody, lat: ptCodOk.lat, lng: ptCodOk.lng }
    });
    await nodeCheckoutHandler(okReq, okRes);
    assert.strictEqual(okRes.statusCode, 200);
    assert.strictEqual(okRes.data.baseDeliveryFee, 25);
    assert.strictEqual(okRes.data.extendedDistanceFee, 4); // (2.2 - 2.0) * 20
    assert.strictEqual(okRes.data.deliveryFee, 29);
    assert.strictEqual(okRes.data.codDisabledByDistance, false);

    // rider_distance corner uses Owner tiered payout from Corner anchor without double-charging extendedDistanceFee
    const riderDistBody = {
      items: [{ id: 'jc-shake', qty: 1 }],
      catalogDishes,
      simulateCorners,
      lat: ptNearCorner.lat,
      lng: ptNearCorner.lng,
      storeSettings: { ...baseKitchenSettings }
    };
    const { req: rdReq, res: rdRes } = createMockReqRes({ body: riderDistBody });
    await nodeCheckoutHandler(rdReq, rdRes);
    assert.strictEqual(rdRes.statusCode, 200);
    assert.strictEqual(rdRes.data.extendedDistanceFee, 0);
    assert.ok(rdRes.data.deliveryFee >= 45 && rdRes.data.deliveryFee <= 55);
    assert.strictEqual(rdRes.data.codDisabledByDistance, true);
    assert.strictEqual(rdRes.data.codMaxDistanceKm, 2);
  });

  await t.test('5. Outside Corner with customDeliveryRulesEnabled=false inherits Kitchen sliders/rate/COD while measuring from Corner pin', async () => {
    const inheritedCorners = simulateCorners.map(c =>
      c.id === 'sweet-corner'
        ? normalizeNodeCornerRecord({ ...c, custom_delivery_rules_enabled: false })
        : normalizeNodeCornerRecord(c)
    );
    const cfInheritedCorners = simulateCorners.map(c =>
      c.id === 'sweet-corner'
        ? normalizeCfCornerRecord({ ...c, custom_delivery_rules_enabled: false })
        : normalizeCfCornerRecord(c)
    );
    const cornersMap = new Map(inheritedCorners.map(c => [c.id, c]));
    const cfCornersMap = new Map(cfInheritedCorners.map(c => [c.id, c]));
    const pt35 = findPointAtRoadKm(CORNER_PIN.lat, CORNER_PIN.lng, 3.5, false);

    const nodeEval = nodeResolveDistanceAndRules({
      items: [{ id: 'sc-sweet', cornerId: 'sweet-corner', quantity: 1 }],
      cornersMap,
      storeSettings: baseKitchenSettings,
      customerCoords: { lat: pt35.lat, lng: pt35.lng }
    });
    const cfEval = cfResolveDistanceAndRules({
      items: [{ id: 'sc-sweet', cornerId: 'sweet-corner', quantity: 1 }],
      cornersMap: cfCornersMap,
      storeSettings: baseKitchenSettings,
      customerCoords: { lat: pt35.lat, lng: pt35.lng }
    });
    assert.deepStrictEqual(nodeEval, cfEval);
    assert.strictEqual(nodeEval.distanceOriginType, 'corner');
    assert.strictEqual(nodeEval.baseRadiusKm, 3); // Inherited from Kitchen
    assert.strictEqual(nodeEval.maxRadiusKm, 6);
    assert.strictEqual(nodeEval.extraPerKmFee, 15);
    assert.strictEqual(nodeEval.codDisabledByDistance, true);
    assert.strictEqual(nodeEval.codMaxDistanceKm, 3);
    assert.strictEqual(nodeComputeExtSurcharge(nodeEval.distanceKm, nodeEval.baseRadiusKm, nodeEval.extraPerKmFee), 8);
  });

  await t.test('6. Mixed order (even 1 Main Kitchen or Personal item added) MUST measure from Savera Main Kitchen & apply Kitchen rules only', async () => {
    // Location is 2.2 km from Sweet Corner, which happens to be ~6.2 km from Main Kitchen (outside Kitchen's 6.0 km limit)
    const ptFarFromKitchen = findPointAtRoadKm(CORNER_PIN.lat, CORNER_PIN.lng, 2.2, false);
    const mixedOutOfKitchenBody = {
      items: [
        { id: 'sc-sweet', qty: 1 }, // Outside Corner ₹150
        { id: 'main-roti', qty: 1 } // Even 1 Main Kitchen item ₹30 -> switches entire order to Main Kitchen!
      ],
      catalogDishes,
      simulateCorners,
      lat: ptFarFromKitchen.lat,
      lng: ptFarFromKitchen.lng,
      storeSettings: { ...baseKitchenSettings }
    };
    const { req: mixFailReq, res: mixFailRes } = createMockReqRes({ body: mixedOutOfKitchenBody });
    await nodeCheckoutHandler(mixFailReq, mixFailRes);
    assert.strictEqual(mixFailRes.statusCode, 400, 'Mixed order must enforce Kitchen 6 km radius from Main Kitchen');
    assert.match(mixFailRes.data.error, /outside our delivery area/i);

    // Location 4.2 km south of Main Kitchen: Mixed uses Kitchen ₹15/km & 3 km COD, NOT Sweet Corner's ₹20/km & 2.5 km COD
    const ptKitchen42 = findPointAtRoadKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, 4.2, true);
    const mixedOkBody = {
      items: [
        { id: 'sc-sweet', qty: 1 },
        { id: 'main-roti', qty: 1 }
      ],
      catalogDishes,
      simulateCorners,
      lat: ptKitchen42.lat,
      lng: ptKitchen42.lng,
      storeSettings: { ...baseKitchenSettings }
    };
    const { req: mixOkReq, res: mixOkRes } = createMockReqRes({ body: mixedOkBody });
    await nodeCheckoutHandler(mixOkReq, mixOkRes);
    assert.strictEqual(mixOkRes.statusCode, 200);
    assert.strictEqual(mixOkRes.data.orderScope, 'mixed');
    assert.strictEqual(mixOkRes.data.distanceOriginType, 'kitchen');
    assert.strictEqual(mixOkRes.data.baseDeliveryFee, 0);
    assert.strictEqual(mixOkRes.data.extendedDistanceFee, 18); // Kitchen (4.2 - 3) * 15
    assert.strictEqual(mixOkRes.data.codMaxDistanceKm, 3);
    assert.strictEqual(mixOkRes.data.codDisabledByDistance, true);

    // Outside corner + Personal corner also resolves as mixed / Main Kitchen origin
    const outsidePlusPersonal = {
      items: [
        { id: 'sc-sweet', qty: 1 },
        { id: 'pc-ice', qty: 1 }
      ],
      catalogDishes,
      simulateCorners,
      lat: ptKitchen42.lat,
      lng: ptKitchen42.lng,
      storeSettings: { ...baseKitchenSettings }
    };
    const { req: opReq, res: opRes } = createMockReqRes({ body: outsidePlusPersonal });
    await nodeCheckoutHandler(opReq, opRes);
    assert.strictEqual(opRes.statusCode, 200);
    assert.strictEqual(opRes.data.distanceOriginType, 'kitchen');
    assert.strictEqual(opRes.data.extendedDistanceFee, 18);
  });

  await t.test('7. Migration 24 SQL, Rollback 24, setup SQL, dual _corners parity & portal UI contracts stay intact', () => {
    const nodeCorners = fs.readFileSync(path.join(rootDir, 'api/_corners.js'), 'utf8');
    const cfCorners = fs.readFileSync(path.join(rootDir, 'functions/api/_corners.js'), 'utf8');
    assert.strictEqual(nodeCorners, cfCorners, 'api/_corners.js and functions/api/_corners.js must be identical');

    const mig24 = fs.readFileSync(path.join(rootDir, 'supabase_migration_24_extended_distance_and_cod_limits.sql'), 'utf8');
    const rb24 = fs.readFileSync(path.join(rootDir, 'supabase_rollback_24_extended_distance_and_cod_limits.sql'), 'utf8');
    const setupSql = fs.readFileSync(path.join(rootDir, 'supabase_setup.sql'), 'utf8');

    for (const col of [
      'custom_delivery_rules_enabled',
      'delivery_base_radius_km',
      'delivery_max_radius_km',
      'delivery_extra_per_km_fee',
      'cod_distance_limit_enabled',
      'cod_max_distance_km'
    ]) {
      assert.ok(mig24.includes(col), `Migration 24 missing column ${col}`);
      assert.ok(rb24.includes(col), `Rollback 24 missing column ${col}`);
      assert.ok(setupSql.includes(col), `supabase_setup.sql missing column ${col}`);
    }

    const adminHtml = fs.readFileSync(path.join(rootDir, 'admin.html'), 'utf8');
    const adminJs = fs.readFileSync(path.join(rootDir, 'admin.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
    const mainJs = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
    const cornerJs = fs.readFileSync(path.join(rootDir, 'corner.js'), 'utf8');

    assert.ok(adminHtml.includes('delivery-base-radius-slider'));
    assert.ok(adminHtml.includes('delivery-radius-slider'));
    assert.ok(adminHtml.includes('input-delivery-extra-per-km'));
    assert.ok(adminHtml.includes('cod-distance-limit-slider'));
    assert.ok(adminHtml.includes('corner-distance-rules-box'));
    assert.ok(adminJs.includes('syncDualZoneSliderUI'));
    assert.ok(adminJs.includes('syncCodDistanceSliderUI'));
    assert.ok(indexHtml.includes('checkout-bill-delivery-row'));
    assert.ok(indexHtml.includes('summary-delivery-detail'));
    assert.ok(mainJs.includes('codDisabledByDistance'));
    assert.ok(mainJs.includes('COD_DISABLED_DISTANCE'));
    assert.ok(cornerJs.includes('Custom Corner'));
    assert.ok(cornerJs.includes('Kitchen-Inherited'));
    assert.ok(cornerJs.includes('Mixed w/ Savera'));
  });

  await t.test('8. Multi-outside-corner extended fee metadata (feeDistanceKm/feeBaseRadiusKm/feeExtraPerKmFee) matches winning corner on Node & CF', () => {
    const scPin = findPointAtRoadKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, 1.0, false);
    const jcPin = findPointAtRoadKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, 3.5, true);
    // Customer sits at Main Kitchen anchor -> 1.0 km from Sweet Corner (₹0 ext, ₹25 base) & 3.5 km from Juice Corner (₹20 base + ₹15 ext = ₹35)
    const twoCorners = [
      normalizeNodeCornerRecord({
        id: 'sweet-corner',
        name: 'Sweet Corner',
        corner_type: 'outside',
        is_enabled_by_kitchen: true,
        is_open_by_corner: true,
        corner_only_delivery_mode: 'fixed',
        corner_only_delivery_fee: 25,
        custom_delivery_rules_enabled: true,
        delivery_base_radius_km: 2,
        delivery_max_radius_km: 5,
        delivery_extra_per_km_fee: 20,
        lat: scPin.lat,
        lng: scPin.lng
      }),
      normalizeNodeCornerRecord({
        id: 'juice-corner',
        name: 'Juice Corner',
        corner_type: 'outside',
        is_enabled_by_kitchen: true,
        is_open_by_corner: true,
        corner_only_delivery_mode: 'fixed',
        corner_only_delivery_fee: 20,
        custom_delivery_rules_enabled: true,
        delivery_base_radius_km: 2,
        delivery_max_radius_km: 5,
        delivery_extra_per_km_fee: 10,
        lat: jcPin.lat,
        lng: jcPin.lng
      })
    ];
    const nodeMap = new Map(twoCorners.map(c => [c.id, c]));
    const cfMap = new Map(twoCorners.map(c => [c.id, normalizeCfCornerRecord(c)]));
    const multiItems = [
      { id: 'sc-sweet', name: 'Hot Jalebi Box', price: 150, quantity: 1, cornerId: 'sweet-corner', cornerType: 'outside' },
      { id: 'jc-shake', name: 'Mango Thick Shake', price: 120, quantity: 1, cornerId: 'juice-corner', cornerType: 'outside' }
    ];
    const customerCoords = { lat: RESTAURANT_COORDINATES.lat, lng: RESTAURANT_COORDINATES.lng };

    const nodeEval = nodeEvalCornerCheckout({
      verifiedItems: multiItems,
      cornersMap: nodeMap,
      storeSettings: baseKitchenSettings,
      customerCoords
    });
    const cfEval = cfEvalCornerCheckout({
      verifiedItems: multiItems,
      cornersMap: cfMap,
      storeSettings: baseKitchenSettings,
      customerCoords
    });
    assert.strictEqual(nodeEval.baseDeliveryFee, 20);
    assert.strictEqual(nodeEval.extendedDistanceFee, 15);
    assert.strictEqual(nodeEval.deliveryFee, 35);
    assert.strictEqual(nodeEval.distanceEval.feeDistanceKm, 3.5);
    assert.strictEqual(nodeEval.distanceEval.feeBaseRadiusKm, 2);
    assert.strictEqual(nodeEval.distanceEval.feeExtraPerKmFee, 10);
    assert.deepStrictEqual(nodeEval.distanceEval, cfEval.distanceEval);
  });

  await t.test('9. Promo Free Delivery clears only baseDeliveryFee (₹0) while retaining extendedDistanceFee beyond Dot 1, and unpinned corner falls back cleanly', async () => {
    const promoSettings = {
      ...baseKitchenSettings,
      freeDeliveryEnabled: true,
      freeDeliveryThreshold: 999,
      deliveryFeeStandard: 40,
      offerActive: true,
      offerCode: 'FREEDEL',
      offerMinOrder: 100,
      offerDiscountType: 'percent',
      offerDiscountPercent: 10,
      offerFreeDelivery: true
    };
    const pt42 = findPointAtRoadKm(RESTAURANT_COORDINATES.lat, RESTAURANT_COORDINATES.lng, 4.2, true);
    const body = {
      items: [{ id: 'main-1', qty: 1 }],
      promoCode: 'FREEDEL',
      catalogDishes,
      simulateCorners,
      lat: pt42.lat,
      lng: pt42.lng,
      storeSettings: promoSettings
    };
    const { req, res } = createMockReqRes({ body });
    await nodeCheckoutHandler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.baseDeliveryFee, 0);
    assert.strictEqual(res.data.extendedDistanceFee, 18);
    assert.strictEqual(res.data.deliveryFee, 18);

    const cfRes = await cfCheckoutHandler({ request: createCfRequest('/api/checkout', body), env: mockCfEnv });
    const cfJson = await cfRes.json();
    assert.strictEqual(cfRes.status, 200);
    assert.strictEqual(cfJson.baseDeliveryFee, 0);
    assert.strictEqual(cfJson.extendedDistanceFee, 18);
    assert.strictEqual(cfJson.deliveryFee, 18);

    // Unpinned Outside Corner falls back cleanly to Kitchen coordinates while keeping Corner rules
    const unpinnedCorners = [
      normalizeNodeCornerRecord({
        id: 'unpinned-corner',
        name: 'No Pin Corner',
        corner_type: 'outside',
        is_enabled_by_kitchen: true,
        is_open_by_corner: true,
        custom_delivery_rules_enabled: true,
        delivery_base_radius_km: 2,
        delivery_max_radius_km: 5,
        delivery_extra_per_km_fee: 10
      })
    ];
    const unpinnedEval = nodeResolveDistanceAndRules({
      items: [{ id: 'u1', cornerId: 'unpinned-corner', cornerType: 'outside', quantity: 1 }],
      cornersMap: new Map(unpinnedCorners.map(c => [c.id, c])),
      storeSettings: baseKitchenSettings,
      customerCoords: { lat: pt42.lat, lng: pt42.lng }
    });
    assert.strictEqual(unpinnedEval.distanceOriginType, 'corner');
    assert.strictEqual(unpinnedEval.deliverable, true);
    assert.strictEqual(unpinnedEval.distanceKm, 4.2);
  });

  await t.test('10. Bug-hunter regression guards: empty-cart summary clear, contextual address card distance, COD distance toast & admin Card 1/Card 2 isolation', () => {
    const mainJs = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
    const adminJs = fs.readFileSync(path.join(rootDir, 'admin.js'), 'utf8');
    const fnAdminStoreJs = fs.readFileSync(path.join(rootDir, 'functions', 'api', 'admin-store.js'), 'utf8');

    assert.match(mainJs, /summaryDelivery\.textContent\s*=\s*'₹0';[\s\S]*?summaryDeliveryDetail\.style\.display\s*=\s*'none'/);
    assert.match(mainJs, /preview\?\.distanceEval\?\.feeDistanceKm\s*\?\?\s*preview\?\.distanceEval\?\.distanceKm/);
    assert.match(mainJs, /getCheckoutDistanceCodCheck\(\)[\s\S]*?codDistanceCheckoutReason/);
    assert.match(mainJs, /checkDeliveryAvailability\(addr\.lat,\s*addr\.lng,\s*cart\)/);
    assert.match(mainJs, /function openCartDrawerInternal\(\)[\s\S]*?updateCartUI\(\)/);
    assert.match(mainJs, /syncUserAddressesFromSupabase\(user\.id,\s*user\.email\)\.then\(\(\)\s*=>\s*\{[\s\S]*?updateCartUI\(\)/);
    assert.match(mainJs, /dataService\.setDefaultAddress\(id,[\s\S]*?selectedAddressId\s*=\s*id;[\s\S]*?updateCartUI\(\)/);
    assert.match(adminJs, /if\s*\(!shouldOpen\s*&&\s*wasOpen\s*&&\s*card\s*===\s*radiusCard[\s\S]*?renderDeliveryOptions\(\)/);
    assert.doesNotMatch(adminJs, /formStoreDelivery\.addEventListener\('submit'[\s\S]*?deliveryRadiusSlider\?\.value/);
    assert.match(fnAdminStoreJs, /case 'save_corner':[\s\S]*?purgeKitchenStoreSettingsEdgeCache\(request,\s*context\)/);
    assert.match(fnAdminStoreJs, /case 'delete_corner':[\s\S]*?purgeKitchenStoreSettingsEdgeCache\(request,\s*context\)/);
  });
});
