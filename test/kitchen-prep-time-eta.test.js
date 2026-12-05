import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

if (typeof global.localStorage === 'undefined') {
  const store = new Map();
  global.localStorage = {
    getItem: (key) => store.get(String(key)) ?? null,
    setItem: (key, val) => store.set(String(key), String(val)),
    removeItem: (key) => store.delete(String(key)),
    clear: () => store.clear(),
    key: (i) => Array.from(store.keys())[i] ?? null,
    get length() { return store.size; }
  };
}

import {
  dataService,
  DEFAULT_SETTINGS,
  getKitchenPrepTimeRange,
  computeEstimatedDeliveryEta,
  parseDishPrepTimeRange,
  resolveCornerPrepTimeRange,
  computeBagPrepTimeRange
} from '../dataService.js';
import nodeCheckoutHandler from '../api/checkout.js';
import { onRequest as cfCheckoutHandler } from '../functions/api/checkout.js';

function readProjectFile(relPath) {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

function createMockReqRes({ method = 'POST', url = '/api/checkout', headers = {}, body = null } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};

  const req = {
    method,
    url,
    headers: { 'x-forwarded-for': '127.0.0.1', ...headers },
    body,
    socket: { remoteAddress: '127.0.0.1' }
  };

  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    setHeader(key, val) {
      responseHeaders[key] = val;
      return this;
    },
    json(data) {
      responseData = data;
      return this;
    },
    end(payload) {
      if (payload && responseData === null) {
        try { responseData = JSON.parse(payload); } catch { responseData = payload; }
      }
      return this;
    },
    get statusCode() {
      return statusCode;
    },
    get data() {
      return responseData;
    }
  };

  return { req, res };
}

function createCfContext({ url = 'https://saveraparadise.foodbliz.in/api/checkout', method = 'POST', headers = {}, body = null } = {}) {
  const init = {
    method,
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.1', ...headers }
  };
  if (method !== 'GET' && method !== 'HEAD' && body !== null) {
    init.body = JSON.stringify(body);
  }
  return {
    request: new Request(url, init),
    env: { NODE_ENV: 'test' }
  };
}

test('DEFAULT_SETTINGS and helpers normalize Kitchen Preparing Time range and calculate Prep + Rider ETA', () => {
  assert.strictEqual(DEFAULT_SETTINGS.kitchenPrepMinMins, 15);
  assert.strictEqual(DEFAULT_SETTINGS.kitchenPrepMaxMins, 20);

  const defPrep = getKitchenPrepTimeRange();
  assert.deepStrictEqual(defPrep, {
    minMins: 15,
    maxMins: 20,
    shortLabel: '15–20 mins',
    longLabel: '15 - 20 Minutes'
  });

  // Clamping: invalid/zero values normalize cleanly and max >= min
  const clamped = getKitchenPrepTimeRange({ kitchenPrepMinMins: 35, kitchenPrepMaxMins: 20 });
  assert.strictEqual(clamped.minMins, 35);
  assert.strictEqual(clamped.maxMins, 35);
  assert.strictEqual(clamped.shortLabel, '35 mins');
  assert.strictEqual(clamped.longLabel, '35 Minutes');

  const capped = getKitchenPrepTimeRange({ kitchenPrepMinMins: 500, kitchenPrepMaxMins: 999 });
  assert.strictEqual(capped.minMins, 180);
  assert.strictEqual(capped.maxMins, 240);

  // Prep + Rider travel calculation with OSRM durationMins
  const etaWithRoute = computeEstimatedDeliveryEta(
    { distanceKm: 2.0, durationMins: 6 },
    { kitchenPrepMinMins: 15, kitchenPrepMaxMins: 20 }
  );
  assert.strictEqual(etaWithRoute.prepMinMins, 15);
  assert.strictEqual(etaWithRoute.prepMaxMins, 20);
  assert.strictEqual(etaWithRoute.rideMinMins, 6);
  assert.strictEqual(etaWithRoute.totalMinMins, 21);
  assert.strictEqual(etaWithRoute.totalMaxMins, 26);
  assert.strictEqual(etaWithRoute.shortLabel, '21–26 mins');
  assert.strictEqual(etaWithRoute.longLabel, '21 - 26 Minutes');
  assert.strictEqual(etaWithRoute.prepLabel, '15–20 mins');
  assert.strictEqual(etaWithRoute.rideLabel, '~6 mins');

  // dataService saveSettings / getSettings roundtrip clamps and retains prep range
  const prevSettings = { ...dataService.getSettings() };
  try {
    dataService.saveSettings({
      ...prevSettings,
      kitchenPrepMinMins: 25,
      kitchenPrepMaxMins: 35
    });
    const livePrep = dataService.getKitchenPrepTimeRange();
    assert.strictEqual(livePrep.minMins, 25);
    assert.strictEqual(livePrep.maxMins, 35);
    const liveEta = dataService.computeEstimatedDeliveryEta({ durationMins: 5 });
    assert.strictEqual(liveEta.shortLabel, '30–40 mins');
  } finally {
    dataService.saveSettings(prevSettings);
  }
});

test('Admin Hours tab exposes Kitchen Preparing Time settings card and sync handlers', () => {
  const adminHtml = readProjectFile('admin.html');
  const adminJs = readProjectFile('admin.js');

  assert.match(adminHtml, /id="hours-card-prep"/);
  assert.match(adminHtml, /id="hours-header-prep"/);
  assert.match(adminHtml, /id="hours-body-prep"/);
  assert.match(adminHtml, /id="btn-toggle-prep"/);
  assert.match(adminHtml, /id="form-kitchen-prep"/);
  assert.match(adminHtml, /id="input-prep-min-mins"/);
  assert.match(adminHtml, /id="input-prep-max-mins"/);
  assert.match(adminHtml, /id="prep-time-presets"/);
  assert.match(adminHtml, /id="kitchen-prep-live-preview"/);
  assert.match(adminHtml, /id="btn-save-kitchen-prep"/);
  assert.match(adminHtml, /id="summary-prep-range"/);
  assert.match(adminHtml, /data-target="hours-card-prep"/);

  assert.match(adminJs, /function\s+syncKitchenPrepPreview\s*\(/);
  assert.match(adminJs, /formKitchenPrep\.addEventListener\('submit'/);
  assert.match(adminJs, /kitchenPrepMinMins:\s*minMins/);
  assert.match(adminJs, /kitchenPrepMaxMins:\s*maxMins/);
  assert.match(adminJs, /id:\s*'hours-card-prep'/);
  assert.match(adminJs, /\.btn-close-hours-panel\[data-target="hours-card-prep"\]/);
});

test('Storefront hero distance badge and Live Order Tracker integrate Kitchen Prep Time + Rider travel time', () => {
  const indexHtml = readProjectFile('index.html');
  const mainJs = readProjectFile('main.js');

  assert.match(indexHtml, /id="tracker-eta-time"/);
  assert.match(indexHtml, /id="tracker-eta-breakdown"/);
  assert.match(mainJs, /computeEstimatedDeliveryEta/);
  assert.match(mainJs, /Includes \$\{syncEtaInfo\.prepLabel\} kitchen prep \+ \$\{syncEtaInfo\.rideLabel\} rider travel/);
  assert.match(mainJs, /Includes \$\{liveEtaInfo\.prepLabel\} kitchen prep \+ \$\{liveEtaInfo\.rideLabel\} rider travel/);
  assert.match(mainJs, /🍳 Prep: \$\{etaInfo\.prepLabel\} \+ 🛵 Delivery: \$\{etaInfo\.rideLabel\}/);
});

test('Dual-API checkout parity computes authoritative ETA from storeSettings kitchenPrepMinMins/MaxMins', async () => {
  const prevEnv = {
    SESSION_SECRET: process.env.SESSION_SECRET,
    NODE_ENV: process.env.NODE_ENV
  };
  process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_key_1234';
  process.env.NODE_ENV = 'test';

  try {
    const payload = {
      items: [{ id: 'crispy-chicken-burger', name: 'Crispy Chicken Burger', price: 149, quantity: 1 }],
      customerPhone: '9876543210',
      lat: 12.7215,
      lng: 77.2810,
      storeSettings: {
        kitchenPrepMinMins: 25,
        kitchenPrepMaxMins: 35,
        deliveryRadiusKm: 7,
        freeDeliveryEnabled: true,
        freeDeliveryThreshold: 250,
        deliveryFeeStandard: 40
      }
    };

    const { req, res } = createMockReqRes({ body: payload });
    await nodeCheckoutHandler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.kitchenPrepMinMins, 25);
    assert.strictEqual(res.data.kitchenPrepMaxMins, 35);
    assert.strictEqual(res.data.eta, '29 - 39 Minutes');

    const cfRes = await cfCheckoutHandler(createCfContext({ body: payload }));
    assert.strictEqual(cfRes.status, 200);
    const cfJson = await cfRes.json();
    assert.strictEqual(cfJson.kitchenPrepMinMins, 25);
    assert.strictEqual(cfJson.kitchenPrepMaxMins, 35);
    assert.strictEqual(cfJson.eta, '29 - 39 Minutes');
  } finally {
    process.env.SESSION_SECRET = prevEnv.SESSION_SECRET;
    process.env.NODE_ENV = prevEnv.NODE_ENV;
  }
});

test('Dual-API admin-store and order-action normalize prep mins and honor decoded ETA fallback', () => {
  const nodeAdminStore = readProjectFile('api/admin-store.js');
  const cfAdminStore = readProjectFile('functions/api/admin-store.js');
  const nodeOrderAction = readProjectFile('api/order-action.js');
  const cfOrderAction = readProjectFile('functions/api/order-action.js');

  for (const src of [nodeAdminStore, cfAdminStore]) {
    assert.match(src, /settings\.kitchenPrepMinMins\s*!==\s*undefined/);
    assert.match(src, /settings\.kitchenPrepMaxMins\s*=\s*maxMins/);
  }
  for (const src of [nodeOrderAction, cfOrderAction]) {
    assert.match(src, /let\s+enforcedEta\s*=/);
    assert.match(src, /if\s*\(decoded\.eta\)/);
    assert.match(src, /eta:\s*enforcedEta\s*\|\|\s*'25 - 35 Minutes'/);
  }
});

test('Supports 0-min Instant mode, Main Kitchen highest-item bag prep time, and Corner-level prep time override', () => {
  const instantPrep = getKitchenPrepTimeRange({ kitchenPrepMinMins: 0, kitchenPrepMaxMins: 0 });
  assert.deepStrictEqual(instantPrep, {
    minMins: 0,
    maxMins: 0,
    shortLabel: 'Instant',
    longLabel: 'Instant'
  });

  const instantWindow = getKitchenPrepTimeRange({ kitchenPrepMinMins: 0, kitchenPrepMaxMins: 5 });
  assert.strictEqual(instantWindow.minMins, 0);
  assert.strictEqual(instantWindow.maxMins, 5);
  assert.strictEqual(instantWindow.shortLabel, '0–5 mins');

  assert.deepStrictEqual(parseDishPrepTimeRange('12 - 15 mins'), {
    minMins: 12,
    maxMins: 15,
    shortLabel: '12–15 mins',
    longLabel: '12 - 15 Minutes'
  });
  assert.strictEqual(parseDishPrepTimeRange('1 hr 15 mins').minMins, 75);
  assert.strictEqual(parseDishPrepTimeRange('Instant').shortLabel, 'Instant');

  const dishes = [
    { id: 'd-fast', name: 'Quick Bite', time: '8 - 10 mins' },
    { id: 'd-slow', name: 'Handi Biryani', time: '25 - 30 mins' },
    { id: 'd-corner-pizza', name: 'Corner Pizza', cornerId: 'pizza_hub', time: '5 mins' },
    { id: 'd-ice', name: 'Vanilla Scoop', cornerId: 'ice_cream', time: '99 mins' },
    { id: 'd-default-corner', name: 'Tea Cup', cornerId: 'chai_stall', time: '99 mins' }
  ];
  const corners = [
    { id: 'pizza_hub', name: 'Pizza Hub', prepMinMins: 25, prepMaxMins: 25 },
    { id: 'ice_cream', name: 'Ice Cream Corner', prepMinMins: 0, prepMaxMins: 5 },
    { id: 'chai_stall', name: 'Chai Stall', prepMinMins: null, prepMaxMins: null }
  ];
  const settings = { kitchenPrepMinMins: 15, kitchenPrepMaxMins: 20 };

  // Main Kitchen: two items -> picks highest prep time (25-30 mins, NOT sum)
  const twoMain = computeBagPrepTimeRange(
    [{ id: 'd-fast', quantity: 2 }, { id: 'd-slow', quantity: 1 }],
    dishes,
    corners,
    settings
  );
  assert.strictEqual(twoMain.minMins, 25);
  assert.strictEqual(twoMain.maxMins, 30);
  assert.strictEqual(twoMain.source, 'dish_max');

  // Corner item ignores dish.time ('5 mins') and uses Corner setting (25 mins)
  const onlyCorner = computeBagPrepTimeRange(
    [{ id: 'd-corner-pizza', quantity: 1 }],
    dishes,
    corners,
    settings
  );
  assert.strictEqual(onlyCorner.minMins, 25);
  assert.strictEqual(onlyCorner.maxMins, 25);
  assert.strictEqual(onlyCorner.shortLabel, '25 mins');
  assert.strictEqual(onlyCorner.source, 'corner');

  // Instant Corner (0-5 mins) ignores dish.time ('99 mins')
  const instantCorner = computeBagPrepTimeRange(
    [{ id: 'd-ice', quantity: 1 }],
    dishes,
    corners,
    settings
  );
  assert.strictEqual(instantCorner.minMins, 0);
  assert.strictEqual(instantCorner.maxMins, 5);

  // Corner without custom prep falls back to Main Kitchen Hours (15-20 mins), ignoring dish.time ('99 mins')
  const fallbackCorner = computeBagPrepTimeRange(
    [{ id: 'd-default-corner', quantity: 1 }],
    dishes,
    corners,
    settings
  );
  assert.strictEqual(fallbackCorner.minMins, 15);
  assert.strictEqual(fallbackCorner.maxMins, 20);

  // Mixed Main + Corner bag -> max across fast Main dish (8-10m) and Corner (25m) = 25m
  const mixedBag = computeBagPrepTimeRange(
    [{ id: 'd-fast', quantity: 1 }, { id: 'd-corner-pizza', quantity: 1 }],
    dishes,
    corners,
    settings
  );
  assert.strictEqual(mixedBag.minMins, 25);
  assert.strictEqual(mixedBag.maxMins, 25);
  assert.strictEqual(mixedBag.source, 'mixed_max');

  // Empty bag while viewing an active Corner shows that Corner's prep range
  const activeTabPrep = computeBagPrepTimeRange([], dishes, corners, settings, 'ice_cream');
  assert.strictEqual(activeTabPrep.minMins, 0);
  assert.strictEqual(activeTabPrep.maxMins, 5);
  assert.strictEqual(activeTabPrep.source, 'corner');

  const nullCornerPrep = resolveCornerPrepTimeRange({ id: 'chai_stall', prepMinMins: null, prepMaxMins: null }, null);
  assert.strictEqual(nullCornerPrep, null);
});

test('Dual-API checkout enforces per-dish max for Main Kitchen and Corner-level prep override (including settings fallback)', async () => {
  const prevEnv = {
    SESSION_SECRET: process.env.SESSION_SECRET,
    NODE_ENV: process.env.NODE_ENV
  };
  process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_key_1234';
  process.env.NODE_ENV = 'test';

  try {
    const payload = {
      items: [
        { id: 'main-fast', name: 'Fast Snack', price: 99, quantity: 1 },
        { id: 'main-slow', name: 'Slow Curry', price: 249, quantity: 1 },
        { id: 'corner-shake', name: 'Mango Shake', price: 120, quantity: 1 }
      ],
      catalogDishes: [
        { id: 'main-fast', name: 'Fast Snack', price: 99, time: '6 mins', in_stock: true },
        { id: 'main-slow', name: 'Slow Curry', price: 249, time: '18 mins', in_stock: true },
        { id: 'corner-shake', name: 'Mango Shake', price: 120, corner_id: 'shake_bar', time: '3 mins', in_stock: true }
      ],
      simulateCorners: [
        { id: 'shake_bar', name: 'Shake Bar', corner_type: 'outside', is_open: true, is_enabled_by_kitchen: true }
      ],
      customerPhone: '9876543210',
      lat: 12.7215,
      lng: 77.2810,
      storeSettings: {
        kitchenPrepMinMins: 15,
        kitchenPrepMaxMins: 20,
        cornerPrepTimes: {
          shake_bar: { minMins: 25, maxMins: 25 }
        },
        deliveryRadiusKm: 7,
        freeDeliveryEnabled: true,
        freeDeliveryThreshold: 250,
        deliveryFeeStandard: 40
      }
    };

    const { req, res } = createMockReqRes({ body: payload });
    await nodeCheckoutHandler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.kitchenPrepMinMins, 25);
    assert.strictEqual(res.data.kitchenPrepMaxMins, 25);
    assert.strictEqual(res.data.eta, '29 Minutes');

    const cfRes = await cfCheckoutHandler(createCfContext({ body: payload }));
    assert.strictEqual(cfRes.status, 200);
    const cfJson = await cfRes.json();
    assert.strictEqual(cfJson.kitchenPrepMinMins, 25);
    assert.strictEqual(cfJson.kitchenPrepMaxMins, 25);
    assert.strictEqual(cfJson.eta, '29 Minutes');
  } finally {
    process.env.SESSION_SECRET = prevEnv.SESSION_SECRET;
    process.env.NODE_ENV = prevEnv.NODE_ENV;
  }
});

test('Admin UI hides per-dish prep for Corners, exposes Corner Preparing Time inputs, and preserves dual-API persistence guards', () => {
  const adminHtml = readProjectFile('admin.html');
  const adminJs = readProjectFile('admin.js');
  const mainJs = readProjectFile('main.js');
  const nodeAdminStore = readProjectFile('api/admin-store.js');
  const cfAdminStore = readProjectFile('functions/api/admin-store.js');

  assert.match(adminHtml, /id="corner-prep-min-input"/);
  assert.match(adminHtml, /id="corner-prep-max-input"/);
  assert.match(adminHtml, /id="corner-prep-presets"/);
  assert.match(adminHtml, /id="dish-time-group"/);
  assert.match(adminHtml, /id="dish-corner-prep-note"/);

  assert.match(adminJs, /dishTimeGroup\.style\.display\s*=\s*cid\s*\?\s*'none'\s*:\s*'block'/);
  assert.match(adminJs, /dishCornerPrepNote\.style\.display\s*=\s*cid\s*\?\s*'block'\s*:\s*'none'/);
  assert.match(adminJs, /const time = dishCornerId \? '' : dishTimeInput\.value\.trim\(\);/);
  assert.match(adminJs, /prep_min_mins:/);

  assert.match(mainJs, /computeBagPrepTimeRange/);
  assert.match(mainJs, /resolveCornerPrepTimeRange/);

  assert.match(mainJs, /checkoutData\.kitchenPrepMinMins/);
  assert.match(mainJs, /d\.time \? \{ time: d\.time \}/);

  const nodeCfCreate = readProjectFile('api/cashfree-create-order.js');
  const cfCfCreate = readProjectFile('functions/api/cashfree-create-order.js');
  const nodeOrderAction = readProjectFile('api/order-action.js');
  const cfOrderAction = readProjectFile('functions/api/order-action.js');

  for (const src of [nodeAdminStore, cfAdminStore]) {
    assert.match(src, /syncCornerPrepTimeInSettings/);
    assert.match(src, /delete upsertRow\.prep_min_mins/);
    assert.match(src, /applyCornerPrepTimesMap/);
    assert.match(src, /PGRST204/);
    assert.match(src, /msg\.includes\('prep_min_mins'\)/);
    assert.match(src, /settings\.cornerPrepTimes = existingSettings\.cornerPrepTimes;/);
  }
  for (const src of [nodeCfCreate, cfCfCreate]) {
    assert.match(src, /decodedPayload\.kitchenPrepMinMins/);
    assert.match(src, /eta:\s*decodedPayload\.eta\s*\|\|\s*orderDraft\.eta/);
  }
  for (const src of [nodeOrderAction, cfOrderAction]) {
    assert.match(src, /decoded\?\.kitchenPrepMinMins/);
    assert.match(src, /let decoded = null;/);
  }
});

test('Dual-API production create_order handles decoded scope safely (staff & COD) and prioritizes signed decoded.eta', async () => {
  const { signPayload, createAdminToken } = await import('../api/_auth.js');
  const { default: nodeOrderActionHandler } = await import('../api/order-action.js');
  const { onRequest: cfOrderActionHandler } = await import('../functions/api/order-action.js');

  const prevEnv = {
    SESSION_SECRET: process.env.SESSION_SECRET,
    NODE_ENV: process.env.NODE_ENV,
    ENVIRONMENT: process.env.ENVIRONMENT,
    SUPABASE_URL: process.env.SUPABASE_URL,
    VITE_SUPABASE_URL: process.env.VITE_SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    SUPABASE_SERVICE_KEY: process.env.SUPABASE_SERVICE_KEY
  };
  const prevFetch = globalThis.fetch;

  process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_key_1234';
  process.env.NODE_ENV = 'test';
  process.env.ENVIRONMENT = 'production';
  process.env.SUPABASE_URL = 'https://mock-supabase.local';
  process.env.VITE_SUPABASE_URL = 'https://mock-supabase.local';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key-for-unit-test';
  process.env.SUPABASE_SERVICE_KEY = 'mock-service-role-key-for-unit-test';

  const capturedInserts = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/rest/v1/cod_blocked_customers')) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u.includes('/rest/v1/orders') && String(init.method || 'GET').toUpperCase() === 'POST') {
      const bodyJson = init.body ? JSON.parse(String(init.body)) : null;
      const row = Array.isArray(bodyJson) ? bodyJson[0] : bodyJson;
      capturedInserts.push(row);
      return new Response(JSON.stringify({
        id: row?.id || '#QB-MOCK-1',
        tracking_token: row?.tracking_token || 'tok-1',
        status: row?.status || 'accepted',
        total: row?.total || '₹249',
        created_at: row?.created_at || Date.now()
      }), {
        status: 201,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  try {
    const signedToken = signPayload({
      numericTotal: 249,
      total: '₹249',
      discount: 0,
      deliveryFee: 0,
      platformFee: 0,
      eta: '29 Minutes',
      kitchenPrepMinMins: 25,
      kitchenPrepMaxMins: 25,
      items: [{ id: 'dish-1', name: 'Chicken Biryani', price: 249, quantity: 1 }],
      routing: { orderScope: 'main_only', cornerStatuses: null, pickupLocationType: 'savera_main', pickupCornerId: null },
      cornerAccounting: {},
      userPhone: '9876543210',
      verifiedAt: Date.now()
    });

    const codBody = {
      action: 'create_order',
      checkoutToken: signedToken,
      order: {
        id: '#QB-COD-REGR-1',
        customerName: 'Syed Hamza',
        customerPhone: '9876543210',
        deliveryAddress: '22 Test Street',
        eta: '1 Minute (Tampered)',
        total: '₹1',
        items: [{ id: 'dish-1', name: 'Chicken Biryani', price: 249, quantity: 1 }]
      }
    };

    const { req: nodeCodReq, res: nodeCodRes } = createMockReqRes({ url: '/api/order-action', body: codBody });
    await nodeOrderActionHandler(nodeCodReq, nodeCodRes);
    assert.strictEqual(nodeCodRes.statusCode, 200, `Node COD create_order must succeed, got: ${JSON.stringify(nodeCodRes.data)}`);

    const cfEnv = {
      SESSION_SECRET: process.env.SESSION_SECRET,
      NODE_ENV: 'test',
      ENVIRONMENT: 'production',
      SUPABASE_URL: process.env.SUPABASE_URL,
      VITE_SUPABASE_URL: process.env.VITE_SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
    };
    const cfCodRes = await cfOrderActionHandler({
      request: new Request('https://saveraparadise.foodbliz.in/api/order-action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(codBody)
      }),
      env: cfEnv
    });
    const cfCodJson = await cfCodRes.json();
    assert.strictEqual(cfCodRes.status, 200, `CF COD create_order must succeed, got: ${JSON.stringify(cfCodJson)}`);

    const staffToken = createAdminToken(undefined, 'admin');
    const staffBody = {
      action: 'create_order',
      order: {
        id: '#QB-STAFF-REGR-1',
        customerName: 'Counter Guest',
        customerPhone: '9876543210',
        eta: '20 Minutes',
        total: '₹199',
        items: [{ id: 'dish-1', name: 'Chicken Biryani', price: 199, quantity: 1 }]
      }
    };
    const { req: nodeStaffReq, res: nodeStaffRes } = createMockReqRes({
      url: '/api/order-action',
      headers: { authorization: `Bearer ${staffToken}` },
      body: staffBody
    });
    await nodeOrderActionHandler(nodeStaffReq, nodeStaffRes);
    assert.strictEqual(nodeStaffRes.statusCode, 200, `Node staff create_order must not crash when decoded is null`);

    const cfStaffRes = await cfOrderActionHandler({
      request: new Request('https://saveraparadise.foodbliz.in/api/order-action', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${staffToken}` },
        body: JSON.stringify(staffBody)
      }),
      env: cfEnv
    });
    assert.strictEqual(cfStaffRes.status, 200, `CF staff create_order must not crash when decoded is null`);

    assert.strictEqual(capturedInserts.length, 4);
    assert.strictEqual(capturedInserts[0].eta, '29 Minutes');
    assert.strictEqual(capturedInserts[0].address_details?.kitchenPrepMinMins, 25);
    assert.strictEqual(capturedInserts[1].eta, '29 Minutes');
    assert.strictEqual(capturedInserts[1].address_details?.kitchenPrepMinMins, 25);
    assert.strictEqual(capturedInserts[2].eta, '20 Minutes');
    assert.strictEqual(capturedInserts[3].eta, '20 Minutes');
  } finally {
    globalThis.fetch = prevFetch;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
