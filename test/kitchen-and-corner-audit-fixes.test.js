import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

if (typeof globalThis.localStorage === 'undefined') {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.get(String(k)) ?? null,
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(String(k)),
    clear: () => store.clear(),
    key: (i) => Array.from(store.keys())[i] ?? null,
    get length() { return store.size; }
  };
}
if (typeof globalThis.sessionStorage === 'undefined') {
  const store = new Map();
  globalThis.sessionStorage = {
    getItem: (k) => store.get(String(k)) ?? null,
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(String(k)),
    clear: () => store.clear()
  };
}

import { isPortalUnsafeToAutoReload, buildKitchenOrderSpeechText } from '../notificationService.js';
import { dataService } from '../dataService.js';
import { getOperationalDayKey } from '../api/_corners.js';
import { createAdminToken } from '../functions/api/_auth.js';
import nodeOrderActionHandler from '../api/order-action.js';
import { onRequest as edgeOrderActionHandler } from '../functions/api/order-action.js';
import nodeAdminStoreHandler from '../api/admin-store.js';
import { onRequest as edgeAdminStoreHandler } from '../functions/api/admin-store.js';

const ROOT_DIR = process.cwd();

function readProjectFile(relPath) {
  return fs.readFileSync(path.resolve(ROOT_DIR, relPath), 'utf8');
}

function createMockRes() {
  const headers = new Map();
  let statusCode = 200;
  let body = null;
  return {
    setHeader(k, v) { headers.set(String(k).toLowerCase(), String(v)); },
    status(code) { statusCode = code; return this; },
    json(data) { body = data; return this; },
    end() { return this; },
    get statusCode() { return statusCode; },
    get data() { return body; },
    get headers() { return headers; }
  };
}

describe('KITCHEN & CORNER AUDIT REGRESSION SUITE', () => {

  it('1. isPortalUnsafeToAutoReload blocks reload while alarm banner, kitchen-alarm-ringing class, or TTS speech is active', () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;

    try {
      const makeEnv = ({ hasAlarmClass = false, kitchenDisp = 'none', cornerDisp = '', speaking = false } = {}) => {
        const classes = new Set(hasAlarmClass ? ['kitchen-alarm-ringing'] : []);
        const elements = {
          'kitchen-alarm-banner': { style: { display: kitchenDisp } },
          'corner-alarm-banner': { style: { display: cornerDisp } }
        };
        globalThis.document = {
          body: { classList: { contains: (c) => classes.has(c) } },
          getElementById: (id) => elements[id] || null,
          querySelector: () => null,
          activeElement: { tagName: 'BODY' }
        };
        globalThis.window = {
          location: { search: '' },
          speechSynthesis: { speaking }
        };
      };

      makeEnv();
      assert.equal(isPortalUnsafeToAutoReload(), false, 'clean portal should permit reload');

      makeEnv({ hasAlarmClass: true });
      assert.equal(isPortalUnsafeToAutoReload(), true, 'kitchen-alarm-ringing body class must block auto-reload');

      makeEnv({ kitchenDisp: 'block' });
      assert.equal(isPortalUnsafeToAutoReload(), true, 'visible #kitchen-alarm-banner must block auto-reload');

      makeEnv({ cornerDisp: 'flex' });
      assert.equal(isPortalUnsafeToAutoReload(), true, 'visible #corner-alarm-banner must block auto-reload');

      makeEnv({ speaking: true });
      assert.equal(isPortalUnsafeToAutoReload(), true, 'active speechSynthesis readout must block auto-reload');
    } finally {
      if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
      if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    }
  });

  it('2. Edit Dish modal portion checkboxes and top stock pill stay synchronized for portioned dishes', () => {
    const adminJs = readProjectFile('admin.js');
    assert.match(adminJs, /function syncMainStockFromPortionToggles\(changedCheckbox = null\)/);
    assert.match(adminJs, /dishHalfInStock\.addEventListener\('change',[\s\S]*?syncMainStockFromPortionToggles\(dishHalfInStock\)/);
    assert.match(adminJs, /dishFullInStock\.addEventListener\('change',[\s\S]*?syncMainStockFromPortionToggles\(dishFullInStock\)/);
    assert.match(adminJs, /modalDishStockBtn\.addEventListener\('click',[\s\S]*?if \(nextStock && inputDishHasPortions\?\.checked\)[\s\S]*?if \(!halfOn && !fullOn\)/);
  });

  it('3. Customer spice, sauce, and comboItems customizations render in Kitchen cards, modal, KOT, Speech, and Corner cards', () => {
    // Backwards-compatibility when spice/sauce are absent
    const legacyText = buildKitchenOrderSpeechText({
      items: [
        { name: 'Biryani Rice & 2 Piece Kebab', quantity: 1, comboItems: ['Biryani Rice', '2 Piece Chicken Kebab'] },
        { name: 'Ceylon Parota', quantity: 2 }
      ],
      kitchenNotes: 'Less spicy'
    });
    assert.equal(
      legacyText,
      '1 Biryani Rice and 2 Piece Kebab, combo items: Biryani Rice, 2 Piece Chicken Kebab. 2 Ceylon Parota. Note: Less spicy'
    );

    // Announces spice & sauce when selected
    const customizedText = buildKitchenOrderSpeechText({
      items: [
        { name: 'Shawarma Roll', quantity: 2, spice: 'Extra Spicy', sauce: 'Garlic Mayo', comboItems: ['Roll', 'Fries'] }
      ]
    });
    assert.equal(
      customizedText,
      '2 Shawarma Roll, spice Extra Spicy, sauce Garlic Mayo, each combo includes: Roll, Fries'
    );

    const adminJs = readProjectFile('admin.js');
    const adminCss = readProjectFile('admin.css');
    const adminVibeCss = readProjectFile('admin-vibe.css');
    const cornerJs = readProjectFile('corner.js');
    const cornerCss = readProjectFile('corner.css');

    assert.match(adminJs, /function resolveOrderItemCustomizations\(it\)/);
    assert.match(adminJs, /function renderOrderItemModsHtml\(it,/);
    assert.match(adminJs, /Spice: \$\{escapeHtml\(spice\)\}/);
    assert.match(adminJs, /Sauce: \$\{escapeHtml\(sauce\)\}/);
    assert.match(adminCss, /\.order-item-mod-chip\.is-spice/);
    assert.match(adminCss, /\.order-item-mod-chip\.is-sauce/);
    assert.match(adminVibeCss, /\.order-item-mod-chip\.is-spice/);
    assert.match(cornerJs, /corner-item-mod-chip is-spice/);
    assert.match(cornerJs, /corner-item-mod-chip is-sauce/);
    assert.match(cornerJs, /corner-item-combo-chip/);
    assert.match(cornerCss, /\.corner-item-mod-chip\.is-spice/);
    assert.match(cornerCss, /\.corner-item-combo-chip/);
  });

  it('4. Dual-API projectOrderForCorner forwards cooking notes/instructions while protecting address privacy, and corner.js reads all note keys', async () => {
    const secret = 'test_session_secret_32_characters_long_secure_key!';
    const env = { SESSION_SECRET: secret, NODE_ENV: 'test', ENVIRONMENT: 'test' };
    const cornerToken = createAdminToken(12 * 60 * 60 * 1000, 'corner', env, { cornerId: 'shawarma-corner' });

    const simOrders = [{
      id: '#QB-CORNER-NOTE-1',
      created_at: Date.now(),
      status: 'pending',
      status_label: 'Pending',
      step_index: 0,
      customer_name: 'Ayaan Khan',
      customer_phone: '+91 99887 76655',
      delivery_address: 'Private Street 99, Secret Villa',
      order_scope: 'outside_only',
      corner_statuses: { 'shawarma-corner': { status: 'pending' } },
      address_details: {
        instructions: 'Make shawarma extra crispy, no onion',
        deliveryFee: 0
      },
      items: [{
        id: 'c-item-1',
        name: 'Chicken Shawarma (Half)',
        portion: 'half',
        portionLabel: 'Half',
        spice: 'Medium',
        sauce: 'Tahina',
        comboItems: ['Roll', 'Dip'],
        cornerId: 'shawarma-corner',
        cornerPrice: 90,
        price: 110,
        quantity: 1
      }]
    }];

    const prevEnv = { ...process.env };
    process.env.SESSION_SECRET = secret;
    process.env.NODE_ENV = 'test';
    try {
      const nodeRes = createMockRes();
      await nodeOrderActionHandler({
        method: 'POST',
        headers: { authorization: `Bearer ${cornerToken}`, origin: 'http://localhost:5173' },
        body: { action: 'corner_poll', cornerId: 'shawarma-corner', simulateOrders: simOrders }
      }, nodeRes);
      assert.equal(nodeRes.statusCode, 200);
      assert.equal(nodeRes.data.length, 1);
      assert.equal(nodeRes.data[0].notes, 'Make shawarma extra crispy, no onion');
      assert.equal(nodeRes.data[0].customer_notes, 'Make shawarma extra crispy, no onion');
      assert.equal(nodeRes.data[0].delivery_address, undefined, 'must not expose full private street address to corner');
      assert.equal(nodeRes.data[0].items[0].portion, 'half');
      assert.equal(nodeRes.data[0].items[0].spice, 'Medium');
      assert.equal(nodeRes.data[0].items[0].sauce, 'Tahina');

      const cfReq = new Request('http://localhost/api/order-action?action=corner_poll&corner_id=shawarma-corner', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cornerToken}`, origin: 'http://localhost:5173' },
        body: JSON.stringify({ action: 'corner_poll', simulateOrders: simOrders })
      });
      const cfResp = await edgeOrderActionHandler({ request: cfReq, env });
      assert.equal(cfResp.status, 200);
      const cfRows = await cfResp.json();
      assert.equal(cfRows.length, 1);
      assert.equal(cfRows[0].notes, 'Make shawarma extra crispy, no onion');
      assert.equal(cfRows[0].items[0].portion, 'half');
      assert.equal(cfRows[0].items[0].spice, 'Medium');
      assert.equal(cfRows[0].items[0].sauce, 'Tahina');
    } finally {
      process.env = prevEnv;
    }

    const cornerJs = readProjectFile('corner.js');
    assert.match(cornerJs, /order\.kitchenNotes[\s\S]*order\.addressDetails\?\.instructions/);
  });

  it('5. Warm dishesCache respects portion availability, reconcileDailyStockIfNeeded clears stockOutMode, and Dual-API restock_daily re-enables all-out portions', async () => {
    const prevDishesCache = dataService.dishesCache;
    const prevLastSig = dataService._lastDishesEffectiveSig;
    const prevPortal = dataService.portalType;
    const prevWin = globalThis.window;
    const prevFetch = globalThis.fetch;
    const prevSecret = process.env.SESSION_SECRET;
    const prevSbUrl = process.env.SUPABASE_URL;
    const prevSrvKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const origIsStaff = dataService.isStaffAuthorized;
    const origAdminStore = dataService._adminStoreAction;

    try {
      const dayKey = getOperationalDayKey(Date.now());
      const yesterdayKey = getOperationalDayKey(Date.now() - 24 * 60 * 60 * 1000);
      dataService._lastDishesEffectiveSig = 'old-sig';
      dataService.dishesCache = [{
        id: 'dish-pv-out',
        name: 'Tandoori Chicken',
        price: 420,
        category: 'tandoor',
        inStock: false,
        rawInStock: true,
        stockOutDate: null,
        stockOutMode: null,
        portionVariants: {
          enabled: true,
          defaultPortion: 'full',
          portions: [
            { key: 'half', label: 'Half', price: 230, inStock: false },
            { key: 'full', label: 'Full', price: 420, inStock: false }
          ]
        }
      }];
      localStorage.setItem('quickbite_settings', JSON.stringify({
        returnStockEveryDay: true,
        returnStockEnabledDate: dayKey
      }));

      const warmList = dataService.getDishes();
      assert.equal(warmList[0].inStock, false, 'warm cache recomputation must keep dish out-of-stock when all portions are false');

      // Reconcile daily restock on dish with stockOutMode='today' and all-out portions
      dataService.dishesCache = [{
        id: 'dish-pv-daily',
        name: 'Chicken Kebab',
        price: 320,
        category: 'kebab',
        inStock: false,
        rawInStock: false,
        stockOutDate: yesterdayKey,
        stockOutMode: 'today',
        portionVariants: {
          enabled: true,
          defaultPortion: 'full',
          portions: [
            { key: 'half', label: 'Half', price: 180, inStock: false },
            { key: 'full', label: 'Full', price: 320, inStock: false }
          ]
        }
      }];
      globalThis.window = globalThis;
      dataService.portalType = 'admin';
      dataService.isStaffAuthorized = () => true;
      dataService._adminStoreAction = async () => ({ success: true });
      dataService._reconciledDailyBatchKey = null;

      await dataService.reconcileDailyStockIfNeeded(Date.now(), {
        returnStockEveryDay: true,
        returnStockEnabledDate: yesterdayKey
      });
      const reconciled = dataService.getDishById('dish-pv-daily');
      assert.equal(reconciled.inStock, true);
      assert.equal(reconciled.stockOutDate, null);
      assert.equal(reconciled.stockOutMode, null);
      assert.equal(reconciled.portionVariants.portions.every(p => p.inStock === true), true);

      // Dual-API restock_daily also updates portion_variants when all portions were false
      const secret = 'test_session_secret_32_characters_long_secure_key!';
      process.env.SESSION_SECRET = secret;
      process.env.SUPABASE_URL = 'https://mock-project.supabase.co';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
      const mockEnv = {
        SESSION_SECRET: secret,
        SUPABASE_URL: 'https://mock-project.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role-key'
      };
      const adminToken = createAdminToken(12 * 60 * 60 * 1000, 'admin', mockEnv);
      const patchedPayloads = [];
      globalThis.fetch = async (url, init = {}) => {
        const m = String(init.method || 'GET').toUpperCase();
        const bodyObj = init.body ? JSON.parse(init.body) : null;
        if (m === 'PATCH' && String(url).includes('/dishes')) {
          patchedPayloads.push(bodyObj);
          if (bodyObj && Object.prototype.hasOwnProperty.call(bodyObj, 'in_stock')) {
            return new Response(JSON.stringify([{
              id: 'dish-pv-daily',
              in_stock: true,
              stock_out_date: null,
              stock_out_mode: null,
              portion_variants: {
                enabled: true,
                defaultPortion: 'full',
                portions: [
                  { key: 'half', label: 'Half', price: 180, inStock: false },
                  { key: 'full', label: 'Full', price: 320, inStock: false }
                ]
              }
            }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error(`Unexpected fetch: ${m} ${url}`);
      };

      const nodeRes = createMockRes();
      await nodeAdminStoreHandler({
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: { action: 'restock_daily', ids: ['dish-pv-daily'] }
      }, nodeRes);
      assert.equal(nodeRes.statusCode, 200);
      assert.equal(nodeRes.data.data[0].portion_variants.portions.every(p => p.inStock === true), true);
      assert.ok(patchedPayloads.some(p => p.portion_variants?.portions?.every(pr => pr.inStock === true)));

      patchedPayloads.length = 0;
      const cfResp = await edgeAdminStoreHandler({
        request: new Request('http://localhost/api/admin-store', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ action: 'restock_daily', ids: ['dish-pv-daily'] })
        }),
        env: mockEnv
      });
      assert.equal(cfResp.status, 200);
      const cfJson = await cfResp.json();
      assert.equal(cfJson.data[0].portion_variants.portions.every(p => p.inStock === true), true);
      assert.ok(patchedPayloads.some(p => p.portion_variants?.portions?.every(pr => pr.inStock === true)));
    } finally {
      dataService.dishesCache = prevDishesCache;
      dataService._lastDishesEffectiveSig = prevLastSig;
      dataService.portalType = prevPortal;
      dataService.isStaffAuthorized = origIsStaff;
      dataService._adminStoreAction = origAdminStore;
      if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
      globalThis.fetch = prevFetch;
      if (prevSecret !== undefined) process.env.SESSION_SECRET = prevSecret; else delete process.env.SESSION_SECRET;
      if (prevSbUrl !== undefined) process.env.SUPABASE_URL = prevSbUrl; else delete process.env.SUPABASE_URL;
      if (prevSrvKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevSrvKey; else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    }
  });

  it('6. Corner logout/401 resetCornerPortalState clears memory sets/maps and DOM; admin.js cleans public-domain corner R2 URLs; api/order-action matches cache & refund parity', () => {
    const cornerJs = readProjectFile('corner.js');
    assert.match(cornerJs, /function resetCornerPortalState\(\)/);
    assert.match(cornerJs, /acknowledgedOrderIds\.clear\(\)/);
    assert.match(cornerJs, /knownOrderIds\.clear\(\)/);
    assert.match(cornerJs, /selectedPrepMinsByOrder\.clear\(\)/);
    assert.match(cornerJs, /openRejectBoxOrderIds\.clear\(\)/);
    assert.match(cornerJs, /btn-corner-logout'\)\?\.addEventListener\('click',[\s\S]*?resetCornerPortalState\(\)/);

    const adminJs = readProjectFile('admin.js');
    assert.match(adminJs, /prevMainImg\.includes\('corners%2F'\) \|\| prevMainImg\.includes\('corners\/'\)/);
    assert.match(adminJs, /existingCornerObj\.image\.includes\('corners%2F'\) \|\| existingCornerObj\.image\.includes\('corners\/'\)/);

    const apiOrderAction = readProjectFile('api/order-action.js');
    assert.match(apiOrderAction, /if \(istHour >= 1 && istHour < 9[\s\S]{0,220}hasAuth && !isTestEnv \? 'private, no-store' : KITCHEN_POLL_CACHE_HEADER/);
    assert.match(apiOrderAction, /isKitchenScheduleOpenIST\(storeSettings\)[\s\S]{0,220}hasAuth && !isTestEnv \? 'private, no-store' : KITCHEN_POLL_CACHE_HEADER/);
    assert.match(apiOrderAction, /cancellationReason:\s*updatedOrder\.cancellation_reason \|\| 'Cancelled \(Corner Out of Stock\)',\s*\n\s*env:\s*req\?\.__testEnv/);

    const monitorJava = readProjectFile('android/app/src/main/java/com/sascrispy/portal/OrderMonitorService.java');
    assert.match(monitorJava, /tryRefreshStaffToken\(/);
    assert.match(monitorJava, /lastFailedRefreshToken/);
  });

  it('7. Dual-API corner_get_portal_data respects settings daily restock, projects stripped Half/Full portions, and corner_toggle_stock restores/toggles portions', async () => {
    const secret = 'test_session_secret_32_characters_long_secure_key!';
    const prevSecret = process.env.SESSION_SECRET;
    const prevSbUrl = process.env.SUPABASE_URL;
    const prevSrvKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevFetch = globalThis.fetch;

    try {
      process.env.SESSION_SECRET = secret;
      delete process.env.SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      const env = {
        SESSION_SECRET: secret,
        NODE_ENV: 'test',
        ENVIRONMENT: 'test'
      };
      const cornerToken = createAdminToken(12 * 60 * 60 * 1000, 'corner', env, { cornerId: 'kebab-hub' });
      const yesterdayKey = getOperationalDayKey(Date.now() - 24 * 60 * 60 * 1000);

      const simCorners = [{
        id: 'kebab-hub',
        name: 'Kebab Hub',
        corner_type: 'outside',
        is_open_by_corner: true,
        is_enabled_by_kitchen: true
      }];
      const simDishes = [
        {
          id: 'kh-legacy-null-mode',
          name: 'Legacy Roll',
          corner_id: 'kebab-hub',
          category: 'rolls',
          price: 120,
          in_stock: false,
          stock_out_mode: null,
          stock_out_date: yesterdayKey
        },
        {
          id: 'kh-portioned',
          name: 'Seekh Kebab Plate',
          corner_id: 'kebab-hub',
          category: 'kebabs',
          price: 220,
          in_stock: true,
          portion_variants: {
            enabled: true,
            defaultPortion: 'full',
            portions: [
              { key: 'half', label: 'Half', price: 130, cornerPrice: 100, ownerMarkup: 30, inStock: false },
              { key: 'full', label: 'Full', price: 220, cornerPrice: 170, ownerMarkup: 50, inStock: false }
            ],
            legacyPairBackup: { halfDish: { price: 130, ownerMarkup: 30 }, fullDish: { price: 220, ownerMarkup: 50 } }
          }
        }
      ];
      const simPricing = [
        { dish_id: 'kh-legacy-null-mode', corner_id: 'kebab-hub', corner_price: 90, owner_markup: 30 },
        { dish_id: 'kh-portioned', corner_id: 'kebab-hub', corner_price: 170, owner_markup: 50 }
      ];
      const simSettings = {
        returnStockEveryDay: true,
        returnStockEnabledDate: yesterdayKey
      };

      // 7a. Simulation mode: legacy stock_out_mode:null auto-restocks & portionVariants stripped of ownerMarkup
      const nodeRes = createMockRes();
      await nodeAdminStoreHandler({
        method: 'POST',
        headers: { authorization: `Bearer ${cornerToken}` },
        body: {
          action: 'corner_get_portal_data',
          simulateCorners: simCorners,
          simulateDishes: simDishes,
          simulatePricing: simPricing,
          simulateSettings: simSettings
        }
      }, nodeRes);
      assert.equal(nodeRes.statusCode, 200);

      const cfResp = await edgeAdminStoreHandler({
        request: new Request('http://localhost/api/admin-store', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cornerToken}` },
          body: JSON.stringify({
            action: 'corner_get_portal_data',
            simulateCorners: simCorners,
            simulateDishes: simDishes,
            simulatePricing: simPricing,
            simulateSettings: simSettings
          })
        }),
        env
      });
      assert.equal(cfResp.status, 200);
      const cfJson = await cfResp.json();

      for (const payload of [nodeRes.data, cfJson]) {
        const legacy = payload.dishes.find(d => d.id === 'kh-legacy-null-mode');
        const portioned = payload.dishes.find(d => d.id === 'kh-portioned');
        assert.equal(legacy.inStock, true, 'legacy null-mode dish must auto-restock when returnStockEveryDay is true');
        assert.equal(legacy.portionVariants, undefined);
        assert.equal(portioned.inStock, false, 'effective stock must be false when all portions are false');
        assert.equal(portioned.portionVariants.enabled, true);
        assert.equal(portioned.portionVariants.legacyPairBackup, undefined, 'must strip legacyPairBackup');
        assert.equal(portioned.portionVariants.portions[0].price, 100);
        assert.equal(portioned.portionVariants.portions[0].ownerMarkup, undefined, 'must strip portion ownerMarkup');
        assert.equal(portioned.portionVariants.portions[1].price, 170);
        assert.equal(portioned.portionVariants.portions[1].ownerMarkup, undefined);
      }

      // 7b. Live DB fetch mode: corner_toggle_stock restores all-out portions on 'on' & supports single-portion toggle
      let dishRowInDb = {
        id: 'kh-portioned',
        corner_id: 'kebab-hub',
        in_stock: false,
        stock_out_mode: 'today',
        stock_out_date: yesterdayKey,
        portion_variants: {
          enabled: true,
          defaultPortion: 'full',
          portions: [
            { key: 'half', label: 'Half', price: 130, cornerPrice: 100, ownerMarkup: 30, inStock: false },
            { key: 'full', label: 'Full', price: 220, cornerPrice: 170, ownerMarkup: 50, inStock: false }
          ]
        }
      };

      globalThis.fetch = async (url, init = {}) => {
        const urlStr = String(url);
        const method = String(init.method || 'GET').toUpperCase();
        if (urlStr.includes('/dishes') && method === 'GET') {
          return new Response(JSON.stringify(dishRowInDb), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (urlStr.includes('/dishes') && method === 'PATCH') {
          const patch = JSON.parse(init.body || '{}');
          dishRowInDb = { ...dishRowInDb, ...patch };
          return new Response(JSON.stringify([dishRowInDb]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error(`Unexpected fetch: ${method} ${urlStr}`);
      };

      const prevEnvTest = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      process.env.SUPABASE_URL = 'https://mock-project.supabase.co';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
      const prodEnv = {
        ...env,
        NODE_ENV: 'production',
        ENVIRONMENT: 'production',
        SUPABASE_URL: 'https://mock-project.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role-key'
      };
      try {
        // Turn stock ON when both portions were false -> restores Half & Full to true
        const onNodeRes = createMockRes();
        await nodeAdminStoreHandler({
          method: 'POST',
          headers: { authorization: `Bearer ${cornerToken}` },
          body: { action: 'corner_toggle_stock', id: 'kh-portioned', mode: 'on' }
        }, onNodeRes);
        assert.equal(onNodeRes.statusCode, 200);
        assert.equal(onNodeRes.data.dish.in_stock, true);
        assert.equal(onNodeRes.data.dish.portion_variants.portions.every(p => p.inStock === true), true);

        // Toggle ONLY Half off via CF handler -> keeps dish in_stock:true with half:false, full:true
        const halfOffCfResp = await edgeAdminStoreHandler({
          request: new Request('http://localhost/api/admin-store', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cornerToken}` },
            body: JSON.stringify({ action: 'corner_toggle_stock', id: 'kh-portioned', mode: 'today', portionKey: 'half' })
          }),
          env: prodEnv
        });
        assert.equal(halfOffCfResp.status, 200);
        const halfOffJson = await halfOffCfResp.json();
        assert.equal(halfOffJson.dish.in_stock, true);
        assert.equal(halfOffJson.dish.portion_variants.portions.find(p => p.key === 'half').inStock, false);
        assert.equal(halfOffJson.dish.portion_variants.portions.find(p => p.key === 'full').inStock, true);
      } finally {
        process.env.NODE_ENV = prevEnvTest;
      }
    } finally {
      globalThis.fetch = prevFetch;
      if (prevSecret !== undefined) process.env.SESSION_SECRET = prevSecret; else delete process.env.SESSION_SECRET;
      if (prevSbUrl !== undefined) process.env.SUPABASE_URL = prevSbUrl; else delete process.env.SUPABASE_URL;
      if (prevSrvKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevSrvKey; else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    }
  });

  it('8. Category corner reassignment cascades corner_id & corner_dish_pricing cleanly across dataService and Dual-API update_category', async () => {
    const prevCatsRaw = localStorage.getItem('quickbite_categories');
    const prevDishes = dataService.dishesCache;
    const prevDishesRaw = localStorage.getItem('quickbite_dishes');
    const prevPricing = dataService.cornerPricingCache;
    const prevPricingRaw = localStorage.getItem('savera_corner_dish_pricing');
    const prevWin = globalThis.window;
    const prevFetch = globalThis.fetch;
    const prevSecret = process.env.SESSION_SECRET;
    const prevSbUrl = process.env.SUPABASE_URL;
    const prevSrvKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const origIsStaff = dataService.isStaffAuthorized;
    const origAdminStore = dataService._adminStoreAction;

    try {
      globalThis.window = globalThis;
      dataService.isStaffAuthorized = () => true;
      dataService._adminStoreAction = async () => ({ success: true });
      dataService.saveCategories([
        { id: 'cat-momo', slug: 'momos', name: 'Momos', cornerId: 'corner-a', sortOrder: 1 }
      ], { skipImageSync: true });
      dataService.saveDishes([
        { id: 'dish-momo-1', name: 'Steam Momo', category: 'momos', cornerId: 'corner-a', price: 100 },
        { id: 'dish-other', name: 'Classic Biryani', category: 'biryani', cornerId: null, price: 220 }
      ]);
      dataService.saveCornerPricingCache([
        { dish_id: 'dish-momo-1', corner_id: 'corner-a', corner_price: 80, owner_markup: 20 }
      ]);

      // Move Corner A -> Corner B
      await dataService.updateCategory('cat-momo', { name: 'Momos', cornerId: 'corner-b' });
      assert.equal(dataService.getDishById('dish-momo-1').cornerId, 'corner-b');
      assert.equal(dataService.getDishById('dish-other').cornerId, null);
      assert.equal(dataService.getCornerPricing()[0].corner_id, 'corner-b');

      // Rollback preserves previous dish cornerId & pricing when server fails
      dataService._adminStoreAction = async () => { throw new Error('Simulated DB outage'); };
      await assert.rejects(
        () => dataService.updateCategory('cat-momo', { name: 'Momos', cornerId: null }),
        /Simulated DB outage/
      );
      assert.equal(dataService.getDishById('dish-momo-1').cornerId, 'corner-b');
      assert.equal(dataService.getCornerPricing()[0].corner_id, 'corner-b');

      // Move Corner B -> Main Kitchen (null) when server succeeds
      dataService._adminStoreAction = async () => ({ success: true });
      await dataService.updateCategory('cat-momo', { name: 'Momos', cornerId: null });
      assert.equal(dataService.getDishById('dish-momo-1').cornerId, null);
      assert.equal(dataService.getCornerPricing().length, 0);

      // Dual-API update_category DB cascade checks (Node & CF)
      const secret = 'test_session_secret_32_characters_long_secure_key!';
      process.env.SESSION_SECRET = secret;
      process.env.SUPABASE_URL = 'https://mock-project.supabase.co';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
      const prodEnv = {
        SESSION_SECRET: secret,
        NODE_ENV: 'production',
        ENVIRONMENT: 'production',
        SUPABASE_URL: 'https://mock-project.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role-key'
      };
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      const ownerToken = createAdminToken(12 * 60 * 60 * 1000, 'owner', prodEnv);
      const dbCalls = [];
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        const m = String(init.method || 'GET').toUpperCase();
        const b = init.body ? JSON.parse(init.body) : null;
        dbCalls.push({ url: u, method: m, body: b });
        if (u.includes('/categories') && m === 'PATCH') {
          return new Response(JSON.stringify([{ id: 'cat-momo', slug: 'momos', name: 'Momos', corner_id: null }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u.includes('/dishes') && m === 'PATCH') {
          return new Response(JSON.stringify([{ id: 'dish-momo-1', corner_id: null }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u.includes('/dishes') && m === 'GET') {
          return new Response(JSON.stringify([{ id: 'dish-momo-1' }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u.includes('/corner_dish_pricing') && m === 'DELETE') {
          return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error(`Unexpected fetch: ${m} ${u}`);
      };

      try {
        const nodeRes = createMockRes();
        await nodeAdminStoreHandler({
          method: 'POST',
          headers: { authorization: `Bearer ${ownerToken}` },
          body: { action: 'update_category', id: 'cat-momo', updates: { slug: 'momos', corner_id: null } }
        }, nodeRes);
        assert.equal(nodeRes.statusCode, 200);
        assert.ok(dbCalls.some(c => c.url.includes('/dishes') && c.method === 'PATCH' && c.body?.corner_id === null));
        assert.ok(dbCalls.some(c => c.url.includes('/corner_dish_pricing') && c.method === 'DELETE'));

        dbCalls.length = 0;
        const cfResp = await edgeAdminStoreHandler({
          request: new Request('http://localhost/api/admin-store', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
            body: JSON.stringify({ action: 'update_category', id: 'cat-momo', updates: { slug: 'momos', corner_id: null } })
          }),
          env: prodEnv
        });
        assert.equal(cfResp.status, 200);
        assert.ok(dbCalls.some(c => c.url.includes('/dishes') && c.method === 'PATCH' && c.body?.corner_id === null));
        assert.ok(dbCalls.some(c => c.url.includes('/corner_dish_pricing') && c.method === 'DELETE'));
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
      }
    } finally {
      if (prevCatsRaw !== null) localStorage.setItem('quickbite_categories', prevCatsRaw); else localStorage.removeItem('quickbite_categories');
      dataService.dishesCache = prevDishes;
      if (prevDishesRaw !== null) localStorage.setItem('quickbite_dishes', prevDishesRaw); else localStorage.removeItem('quickbite_dishes');
      dataService.cornerPricingCache = prevPricing;
      if (prevPricingRaw !== null) localStorage.setItem('savera_corner_dish_pricing', prevPricingRaw); else localStorage.removeItem('savera_corner_dish_pricing');
      dataService.isStaffAuthorized = origIsStaff;
      dataService._adminStoreAction = origAdminStore;
      if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
      globalThis.fetch = prevFetch;
      if (prevSecret !== undefined) process.env.SESSION_SECRET = prevSecret; else delete process.env.SESSION_SECRET;
      if (prevSbUrl !== undefined) process.env.SUPABASE_URL = prevSbUrl; else delete process.env.SUPABASE_URL;
      if (prevSrvKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevSrvKey; else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    }
  });

  it('9. admin.js cleans up backNav corner-menu-detail, supports Escape on all modals, and cleans deleted dish R2 keys on category deletion', () => {
    const adminJs = readProjectFile('admin.js');
    const cornerJs = readProjectFile('corner.js');

    assert.match(adminJs, /backNav\.removeStepDirect\('category-detail'\);\s*backNav\.removeStepDirect\('corner-menu-detail'\);/);
    assert.match(adminJs, /backNav\.registerFallbackChecker\(\{\s*isOpen:\s*\(\)\s*=>\s*cornerMenuPanel\s*&&\s*cornerMenuPanel\.style\.display\s*!==\s*'none'\s*&&\s*currentOpenedCornerMenuId/);
    assert.match(adminJs, /backNav\.registerFallbackChecker\(\{\s*isOpen:\s*\(\)\s*=>\s*modalQuickPlaceBackdrop\s*&&\s*modalQuickPlaceBackdrop\.classList\.contains\('open'\)/);
    assert.match(adminJs, /backNav\.registerFallbackChecker\(\{\s*isOpen:\s*\(\)\s*=>\s*modalMergePortionsBackdrop\s*&&\s*modalMergePortionsBackdrop\.classList\.contains\('open'\)/);
    assert.match(adminJs, /closeCornerModal\(false\)/);
    assert.match(adminJs, /closeQuickPlaceModal\(\)/);
    assert.match(adminJs, /closeMergePortionsModal\(\)/);
    assert.match(adminJs, /for \(const d of dishesInCat\)/);
    assert.match(cornerJs, /corner-portion-toggle-btn\[data-dish-id\]\[data-portion-key\]/);
  });
});
