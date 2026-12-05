import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as apiAdminStoreMod from '../api/admin-store.js';
import * as cfAdminStoreMod from '../functions/api/admin-store.js';
import * as apiOrderActionMod from '../api/order-action.js';
import * as cfOrderActionMod from '../functions/api/order-action.js';
import { createAdminToken as apiCreateToken } from '../api/_auth.js';
import { createAdminToken as cfCreateToken } from '../functions/api/_auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function createMockNodeReqRes({ method = 'GET', query = {}, url = '' } = {}) {
  const headersMap = {};
  let statusCode = 200;
  let bodyData = null;
  const req = {
    method,
    headers: {},
    query,
    url: url || `/api/admin-store?${new URLSearchParams(query).toString()}`
  };
  const res = {
    setHeader(k, v) { headersMap[String(k).toLowerCase()] = v; },
    getHeader(k) { return headersMap[String(k).toLowerCase()]; },
    status(code) { statusCode = code; return res; },
    json(data) { bodyData = data; return res; },
    end() { return res; },
    _getStatusCode() { return statusCode; },
    _getData() { return bodyData; },
    _getHeaders() { return headersMap; }
  };
  return { req, res };
}

function withMockEdgeCache() {
  const store = new Map();
  const prevCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(req) {
        const key = typeof req === 'string' ? req : req.url;
        const hit = store.get(key);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        const key = typeof req === 'string' ? req : req.url;
        store.set(key, res.clone());
      },
      async delete(req) {
        const key = typeof req === 'string' ? req : req.url;
        return store.delete(key);
      }
    }
  };
  return {
    store,
    restore() {
      if (prevCaches === undefined) delete globalThis.caches;
      else globalThis.caches = prevCaches;
    }
  };
}

describe('SUPABASE EGRESS REDUCTION & EDGE CACHING SUITE', () => {
  test('1. Edge cache purge helpers clear sync_orders, public_menu, get_settings, riders list, and corner delivered orders cleanly', async () => {
    const cacheMock = withMockEdgeCache();
    try {
      const baseReq = new Request('https://saveraparadise.com/api/admin-store', { method: 'POST' });
      const { store } = cacheMock;

      const sync100Key = 'https://saveraparadise.com/api/order-action?action=_sync_orders_cache&limit=100';
      const sync500Key = 'https://saveraparadise.com/api/order-action?action=_sync_orders_cache&limit=500';
      const syncRecentKey = 'https://saveraparadise.com/api/order-action?action=_sync_orders_cache&limit=100&mode=recent';
      const syncHistoryKey = 'https://saveraparadise.com/api/order-action?action=_sync_orders_cache&limit=500&mode=history';
      const kpAnonKey = 'https://saveraparadise.com/api/order-action?action=kitchen_poll';
      const kpAuthKey = 'https://saveraparadise.com/api/order-action?action=kitchen_poll&_auth=1';

      store.set(sync100Key, new Response(JSON.stringify({ version: '1_abc', orders: [] })));
      store.set(sync500Key, new Response(JSON.stringify({ version: '1_abc', orders: [] })));
      store.set(syncRecentKey, new Response(JSON.stringify({ version: '1_rec', orders: [] })));
      store.set(syncHistoryKey, new Response(JSON.stringify({ version: '1_his', orders: [] })));
      store.set(kpAnonKey, new Response('[]'));
      store.set(kpAuthKey, new Response('[]'));

      // Preserving sync_orders on non-order mutations must keep sync_orders keys warm
      await cfOrderActionMod.purgeKitchenPollEdgeCache(baseReq, {}, { preserveSyncOrders: true });
      assert.strictEqual(store.has(kpAnonKey), false, 'kitchen_poll anon key must purge');
      assert.strictEqual(store.has(kpAuthKey), false, 'kitchen_poll auth key must purge');
      assert.strictEqual(store.has(sync100Key), true, 'preserveSyncOrders must leave sync_orders(100) warm');
      assert.strictEqual(store.has(sync500Key), true, 'preserveSyncOrders must leave sync_orders(500) warm');
      assert.strictEqual(store.has(syncRecentKey), true, 'preserveSyncOrders must leave sync_orders(recent) warm');
      assert.strictEqual(store.has(syncHistoryKey), true, 'preserveSyncOrders must leave sync_orders(history) warm');

      // Order mutations purge both kitchen_poll and all sync_orders cache variants
      await cfOrderActionMod.purgeKitchenPollEdgeCache(baseReq, {});
      assert.strictEqual(store.has(sync100Key), false, 'purgeKitchenPollEdgeCache must purge sync_orders(100)');
      assert.strictEqual(store.has(sync500Key), false, 'purgeKitchenPollEdgeCache must purge sync_orders(500)');
      assert.strictEqual(store.has(syncRecentKey), false, 'purgeKitchenPollEdgeCache must purge sync_orders(recent)');
      assert.strictEqual(store.has(syncHistoryKey), false, 'purgeKitchenPollEdgeCache must purge sync_orders(history)');

      const menuKey = 'https://saveraparadise.com/api/admin-store?action=public_menu';
      const settingsKey = 'https://saveraparadise.com/api/admin-store?action=get_settings';
      const ridersOwnerKey = 'https://saveraparadise.com/api/admin-store?action=_list_riders_cache&role=owner';
      const ridersStaffKey = 'https://saveraparadise.com/api/admin-store?action=_list_riders_cache&role=staff';
      const riderPinKey = 'https://saveraparadise.com/api/order-action?action=_rider_profile_cache&pin=5566';
      const cornerOrdersKey = 'https://saveraparadise.com/api/admin-store?action=_corner_delivered_orders_cache';

      store.set(menuKey, new Response(JSON.stringify({ success: true, dishes: [], categories: [], categoryImages: {} })));
      store.set(settingsKey, new Response(JSON.stringify({ success: true, settings: { storeOpen: true } })));
      store.set(ridersOwnerKey, new Response(JSON.stringify({ success: true, riders: [] })));
      store.set(ridersStaffKey, new Response(JSON.stringify({ success: true, riders: [] })));
      store.set(riderPinKey, new Response(JSON.stringify({ riders: [] })));
      store.set(cornerOrdersKey, new Response(JSON.stringify({ orders: [] })));

      await cfAdminStoreMod.purgePublicMenuEdgeCache(baseReq, {});
      await cfAdminStoreMod.purgeAdminStoreSettingsEdgeCache(baseReq, {});
      await cfAdminStoreMod.purgeRidersListEdgeCache(baseReq, {}, '5566');
      await cfAdminStoreMod.purgeCornerDeliveredOrdersEdgeCache(baseReq, {});

      assert.strictEqual(store.has(menuKey), false, 'purgePublicMenuEdgeCache must delete public_menu cache');
      assert.strictEqual(store.has(settingsKey), false, 'purgeAdminStoreSettingsEdgeCache must delete get_settings cache');
      assert.strictEqual(store.has(ridersOwnerKey), false, 'purgeRidersListEdgeCache must delete owner riders key');
      assert.strictEqual(store.has(ridersStaffKey), false, 'purgeRidersListEdgeCache must delete staff riders key');
      assert.strictEqual(store.has(riderPinKey), false, 'purgeRidersListEdgeCache must delete specific rider profile key');
      assert.strictEqual(store.has(cornerOrdersKey), false, 'purgeCornerDeliveredOrdersEdgeCache must delete delivered orders cache');
    } finally {
      cacheMock.restore();
    }
  });

  test('2. Dual-API GET ?action=public_menu & ?action=get_settings handle unconfigured envs, edge hits, and cache headers cleanly', async () => {
    const prevUrl = process.env.SUPABASE_URL;
    const prevViteUrl = process.env.VITE_SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevAltKey = process.env.SUPABASE_SERVICE_KEY;
    const cacheMock = withMockEdgeCache();

    try {
      delete process.env.SUPABASE_URL;
      delete process.env.VITE_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_SERVICE_KEY;

      // public_menu unconfigured parity + headers
      const { req: nodeMenuReq, res: nodeMenuRes } = createMockNodeReqRes({
        method: 'GET',
        query: { action: 'public_menu' },
        url: '/api/admin-store?action=public_menu'
      });
      await apiAdminStoreMod.default(nodeMenuReq, nodeMenuRes);
      assert.strictEqual(nodeMenuRes._getStatusCode(), 200);
      assert.deepStrictEqual(nodeMenuRes._getData(), { success: true, dishes: [], categories: [], categoryImages: {} });
      assert.match(String(nodeMenuRes._getHeaders()['cache-control'] || ''), /s-maxage=120/);

      const cfMenuRes = await cfAdminStoreMod.onRequest({
        request: new Request('https://saveraparadise.com/api/admin-store?action=public_menu', { method: 'GET' }),
        env: {}
      });
      assert.strictEqual(cfMenuRes.status, 200);
      assert.deepStrictEqual(await cfMenuRes.json(), { success: true, dishes: [], categories: [], categoryImages: {} });
      assert.match(String(cfMenuRes.headers.get('cache-control') || ''), /s-maxage=120/);

      // public_menu edge cache hit without hitting Supabase when configured
      const menuCacheKey = 'https://saveraparadise.com/api/admin-store?action=public_menu';
      cacheMock.store.set(menuCacheKey, new Response(JSON.stringify({
        success: true,
        dishes: [{ id: 'd1', name: 'Crispy Chicken', price: 199 }],
        categories: [{ id: 'c1', name: 'Fried Chicken' }],
        categoryImages: { c1: '/images/chicken.jpg' }
      })));
      const cfMenuHit = await cfAdminStoreMod.onRequest({
        request: new Request(menuCacheKey, { method: 'GET' }),
        env: { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'dummy-key' }
      });
      assert.strictEqual(cfMenuHit.status, 200);
      const hitMenuJson = await cfMenuHit.json();
      assert.strictEqual(hitMenuJson.cached, true);
      assert.strictEqual(hitMenuJson.dishes.length, 1);

      // get_settings serves Cloudflare caches.default hit when configured, bypasses on ?fresh=1, keeps browser no-store header
      const settingsCacheKey = 'https://saveraparadise.com/api/admin-store?action=get_settings';
      cacheMock.store.set(settingsCacheKey, new Response(JSON.stringify({
        success: true,
        settings: { storeOpen: true, deliveryRadiusKm: 7 }
      })));
      const cfSettingsHit = await cfAdminStoreMod.onRequest({
        request: new Request(settingsCacheKey, { method: 'GET' }),
        env: { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'dummy-key' }
      });
      assert.strictEqual(cfSettingsHit.status, 200);
      assert.match(String(cfSettingsHit.headers.get('cache-control') || ''), /no-store/);
      const settingsHitJson = await cfSettingsHit.json();
      assert.strictEqual(settingsHitJson.cached, true);
      assert.strictEqual(settingsHitJson.settings.deliveryRadiusKm, 7);
    } finally {
      cacheMock.restore();
      if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
      if (prevViteUrl !== undefined) process.env.VITE_SUPABASE_URL = prevViteUrl;
      if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
      if (prevAltKey !== undefined) process.env.SUPABASE_SERVICE_KEY = prevAltKey;
    }
  });

  test('3. dataService catalog sync coalesces via public_menu into 1 request and falls back gracefully on failure', async () => {
    const store = new Map();
    const sStore = new Map();
    const prevLS = globalThis.localStorage;
    const prevSS = globalThis.sessionStorage;
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;

    globalThis.localStorage = {
      getItem: (k) => store.get(String(k)) ?? null,
      setItem: (k, v) => store.set(String(k), String(v)),
      removeItem: (k) => store.delete(String(k)),
      clear: () => store.clear(),
      key: (i) => Array.from(store.keys())[i] ?? null,
      get length() { return store.size; }
    };
    if (typeof globalThis.sessionStorage === 'undefined') {
      globalThis.sessionStorage = {
        getItem: (k) => sStore.get(String(k)) ?? null,
        setItem: (k, v) => sStore.set(String(k), String(v)),
        removeItem: (k) => sStore.delete(String(k)),
        clear: () => sStore.clear()
      };
    }

    const sbMod = await import('../supabaseClient.js');
    const supabaseClient = sbMod.supabase;
    const prevFrom = supabaseClient.from;
    supabaseClient.from = () => ({
      select: function () { return this; },
      eq: function () { return this; },
      order: function () { return this; },
      maybeSingle: async () => ({ data: null, error: null }),
      then: (res, rej) => Promise.resolve({ data: [], error: null }).then(res, rej)
    });

    const { dataService } = await import('../dataService.js');
    globalThis.window = globalThis;
    let publicMenuCalls = 0;

    try {
      dataService.dishesCache = null;
      dataService.categoriesCache = null;
      dataService._publicMenuBundleCache = null;
      dataService._publicMenuBundleCachedAt = 0;
      dataService._isFetchingPublicMenu = null;
      dataService._lastCategoryImagesSyncTime = 0;
      dataService._lastCategoriesSyncTime = 0;
      dataService._lastDishesSyncTime = 0;

      globalThis.fetch = async (url) => {
        if (String(url).includes('action=public_menu')) {
          publicMenuCalls++;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              dishes: [{ id: 'pm-1', name: 'Menu Proxy Biryani', category: 'biryani', category_name: 'Biryani', price: 220, in_stock: true }],
              categories: [{ id: 'biryani', name: 'Biryani', slug: 'biryani', sort_order: 1 }],
              categoryImages: { biryani: '/images/biryani.jpg' }
            })
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };

      await Promise.all([
        dataService.syncCategoryImagesFromSupabase(true),
        dataService.syncCategoriesFromSupabase(true),
        dataService.syncDishesFromSupabase(true)
      ]);

      assert.strictEqual(publicMenuCalls, 1, 'Concurrent catalog syncs must share a single public_menu request');
      assert.strictEqual(dataService.getDishes().some(d => d.id === 'pm-1'), true, 'syncDishesFromSupabase must ingest dishes from public_menu');
      assert.strictEqual(dataService.getCategories().some(c => c.id === 'biryani'), true, 'syncCategoriesFromSupabase must ingest categories from public_menu');

      // Fallback check when public_menu returns 500
      dataService._publicMenuBundleCache = null;
      dataService._publicMenuBundleCachedAt = 0;
      globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) });
      supabaseClient.from = (table) => {
        const chain = {
          select: () => chain,
          order: () => Promise.resolve({
            data: table === 'dishes'
              ? [{ id: 'fb-1', name: 'Fallback Dish', category: 'biryani', category_name: 'Biryani', price: 150, in_stock: true }]
              : [],
            error: null
          })
        };
        return chain;
      };

      await dataService.syncDishesFromSupabase(true);
      assert.strictEqual(dataService.getDishes().some(d => d.id === 'fb-1'), true, 'syncDishesFromSupabase must fall back to Supabase on proxy failure');
    } finally {
      if (typeof dataService.teardownRealtime === 'function') {
        dataService.teardownRealtime();
      }
      dataService.dishesCache = null;
      dataService.categoriesCache = null;
      supabaseClient.from = prevFrom;
      if (prevFetch === undefined) delete globalThis.fetch;
      else globalThis.fetch = prevFetch;
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevSS === undefined) delete globalThis.sessionStorage;
      else globalThis.sessionStorage = prevSS;
      if (prevLS === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevLS;
    }
  });

  test('4. Dual-API & client invariants: sync_orders edge cache, list_riders role isolation, ledger cache bypass on payout, calm resume', () => {
    const apiOrder = fs.readFileSync(path.join(ROOT, 'api', 'order-action.js'), 'utf8');
    const cfOrder = fs.readFileSync(path.join(ROOT, 'functions', 'api', 'order-action.js'), 'utf8');
    const apiStore = fs.readFileSync(path.join(ROOT, 'api', 'admin-store.js'), 'utf8');
    const cfStore = fs.readFileSync(path.join(ROOT, 'functions', 'api', 'admin-store.js'), 'utf8');
    const cfPayout = fs.readFileSync(path.join(ROOT, 'functions', 'api', 'cashfree-payout.js'), 'utf8');
    const apiPayout = fs.readFileSync(path.join(ROOT, 'api', 'cashfree-payout.js'), 'utf8');
    const ds = fs.readFileSync(path.join(ROOT, 'dataService.js'), 'utf8');

    // Fix 1 parity
    assert.match(cfOrder, /caches\.default\.match\(getSyncOrdersCacheRequest\(request,\s*cacheBucket,\s*syncMode\)\)/);
    assert.match(cfOrder, /'X-Orders-Version':\s*String\(payload\?\.version\s*\|\|\s*'0'\)/);
    assert.match(apiOrder, /SYNC_ORDERS_IDLE_CACHE_TTL_MS\s*=\s*60000/);
    assert.match(cfOrder, /SYNC_ORDERS_IDLE_CACHE_TTL_MS\s*=\s*60000/);
    assert.match(apiOrder, /RECENT_ORDERS_LOOKBACK_MS\s*=\s*52\s*\*\s*60\s*\*\s*60\s*\*\s*1000/);
    assert.match(cfOrder, /RECENT_ORDERS_LOOKBACK_MS\s*=\s*52\s*\*\s*60\s*\*\s*60\s*\*\s*1000/);
    assert.match(cfOrder, /if\s*\(status\s*===\s*['"]delivered['"]\)\s*\{\s*await\s+purgeCornerDeliveredOrdersEdgeCache\(request,\s*context\);/);

    // Fix 2 & 3 parity
    assert.match(cfStore, /STORE_SETTINGS_EDGE_CACHE_HEADER\s*=\s*'public,\s*s-maxage=120,\s*max-age=120'/);
    assert.match(cfStore, /getRidersListCacheRequest\(request,\s*cacheRole\)/);
    assert.match(cfStore, /userRole\s*===\s*'owner'\s*\?\s*'owner'\s*:\s*'staff'/);
    assert.match(cfPayout, /purgeRidersListEdgeCache\(request,\s*context,\s*cleanPin\)/);
    assert.match(apiPayout, /invalidateRidersListCache\(\)/);
    assert.doesNotMatch(ds, /action=get_settings[^\n]*_t=/);
    assert.match(ds, /_lastCategoriesSyncTime\s*\|\|\s*0\)\s*>\s*300000/);
    assert.match(ds, /_lastDishesSyncTime\s*\|\|\s*0\)\s*>\s*300000/);
    assert.match(ds, /_lastCornersFetchAt\s*\|\|\s*0\)\s*>\s*180000/);
    assert.match(ds, /this\._lastRidersSyncTime\s*<\s*60000/);

    // Fix 4 ledger cache + settlement bypass parity
    for (const [name, src] of [['api/admin-store.js', apiStore], ['functions/api/admin-store.js', cfStore]]) {
      const markPaidStart = src.indexOf("case 'mark_corner_paid':");
      assert.ok(markPaidStart !== -1, `${name} must contain mark_corner_paid`);
      const markPaidSlice = src.slice(markPaidStart, markPaidStart + 1200);
      assert.match(markPaidSlice, /getDeliveredOrdersForCornerLedger\([^)]*bypassCache:\s*true/, `${name} mark_corner_paid must bypass cache for money settlements`);
    }

    // 2-Day Window + On-Demand History UI wiring
    const adminHtml = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
    const adminJs = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');
    const ownerJs = fs.readFileSync(path.join(ROOT, 'owner.js'), 'utf8');
    assert.match(adminHtml, /id="btn-load-older-orders"/);
    assert.match(adminHtml, /Last 2 days: ₹0/);
    assert.match(adminJs, /btn-load-older-orders/);
    assert.match(adminJs, /dataService\.loadOrderHistory\(true\)/);
    assert.match(ownerJs, /ensureOwnerHistoricalOrdersLoaded/);
    assert.match(ownerJs, /OWNER_HISTORICAL_PERIODS\s*=\s*new Set\(\['week',\s*'month',\s*'all',\s*'custom'\]\)/);
    assert.match(ownerJs, /viewId\s*===\s*'view-reports'[\s\S]*?ensureOwnerHistoricalOrdersLoaded/);
  });

  test('5. Dual-API sync_orders recent (2-day + active) vs history modes & dataService non-destructive history merge', async () => {
    const prevSecret = process.env.SESSION_SECRET;
    const prevUrl = process.env.SUPABASE_URL;
    const prevViteUrl = process.env.VITE_SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevAltKey = process.env.SUPABASE_SERVICE_KEY;
    delete process.env.SUPABASE_URL;
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SUPABASE_SERVICE_KEY;
    process.env.SESSION_SECRET = 'test-session-secret-32-chars-minimum-len';
    const mockEnv = {
      SESSION_SECRET: process.env.SESSION_SECRET,
      NODE_ENV: 'test',
      ENVIRONMENT: 'test'
    };

    try {
      const now = Date.now();
      const sampleOrders = [
        { id: '#QB-OLD-ACTIVE', status: 'cooking', created_at: now - (4 * 24 * 60 * 60 * 1000), total: '₹300' },
        { id: '#QB-RECENT-DEL', status: 'delivered', created_at: now - (10 * 60 * 60 * 1000), total: '₹250' },
        { id: '#QB-OLD-DEL', status: 'delivered', created_at: now - (4 * 24 * 60 * 60 * 1000), total: '₹999' }
      ];

      // Node sync_orders mode: 'recent' vs 'history'
      const apiToken = apiCreateToken(undefined, 'owner');
      const nodeResRecent = {
        headers: {},
        statusCode: 200,
        data: null,
        setHeader() {},
        status(c) { this.statusCode = c; return this; },
        json(d) { this.data = d; return this; },
        end() { return this; }
      };
      await apiOrderActionMod.default({
        method: 'POST',
        headers: { authorization: `Bearer ${apiToken}` },
        body: { action: 'sync_orders', mode: 'recent', simulateOrders: sampleOrders }
      }, nodeResRecent);
      assert.strictEqual(nodeResRecent.statusCode, 200);
      assert.deepStrictEqual(nodeResRecent.data.orders.map(o => o.id), ['#QB-OLD-ACTIVE', '#QB-RECENT-DEL']);

      const nodeResHistory = {
        headers: {},
        statusCode: 200,
        data: null,
        setHeader() {},
        status(c) { this.statusCode = c; return this; },
        json(d) { this.data = d; return this; },
        end() { return this; }
      };
      await apiOrderActionMod.default({
        method: 'POST',
        headers: { authorization: `Bearer ${apiToken}` },
        body: { action: 'sync_orders', mode: 'history', simulateOrders: sampleOrders }
      }, nodeResHistory);
      assert.strictEqual(nodeResHistory.statusCode, 200);
      assert.deepStrictEqual(nodeResHistory.data.orders.map(o => o.id), ['#QB-OLD-ACTIVE', '#QB-RECENT-DEL', '#QB-OLD-DEL']);

      // Cloudflare sync_orders parity for mode: 'recent' vs 'history'
      const cfToken = cfCreateToken(undefined, 'owner', mockEnv);
      const cfRecentRes = await cfOrderActionMod.onRequest({
        request: new Request('https://saveraparadise.com/api/order-action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfToken}` },
          body: JSON.stringify({ action: 'sync_orders', mode: 'recent', simulateOrders: sampleOrders })
        }),
        env: mockEnv
      });
      const cfRecentJson = await cfRecentRes.json();
      assert.deepStrictEqual(cfRecentJson.orders.map(o => o.id), ['#QB-OLD-ACTIVE', '#QB-RECENT-DEL']);

      const cfHistRes = await cfOrderActionMod.onRequest({
        request: new Request('https://saveraparadise.com/api/order-action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfToken}` },
          body: JSON.stringify({ action: 'sync_orders', mode: 'history', simulateOrders: sampleOrders })
        }),
        env: mockEnv
      });
      const cfHistJson = await cfHistRes.json();
      assert.deepStrictEqual(cfHistJson.orders.map(o => o.id), ['#QB-OLD-ACTIVE', '#QB-RECENT-DEL', '#QB-OLD-DEL']);

      // dataService recent-vs-history merge & non-destructive retention test
      const lsStore = new Map();
      const ssStore = new Map();
      const prevLS = globalThis.localStorage;
      const prevSS = globalThis.sessionStorage;
      const prevWindow = globalThis.window;
      const prevFetch = globalThis.fetch;

      globalThis.localStorage = {
        getItem: (k) => lsStore.get(String(k)) ?? null,
        setItem: (k, v) => lsStore.set(String(k), String(v)),
        removeItem: (k) => lsStore.delete(String(k)),
        clear: () => lsStore.clear(),
        key: (i) => Array.from(lsStore.keys())[i] ?? null,
        get length() { return lsStore.size; }
      };
      globalThis.sessionStorage = {
        getItem: (k) => ssStore.get(String(k)) ?? null,
        setItem: (k, v) => ssStore.set(String(k), String(v)),
        removeItem: (k) => ssStore.delete(String(k)),
        clear: () => ssStore.clear()
      };
      globalThis.sessionStorage.setItem('quickbite_owner_token', apiToken);

      const { dataService } = await import('../dataService.js');
      const prevPortal = dataService.portalType;
      const prevIsAuth = dataService.isStaffAuthorized;
      dataService.portalType = 'owner';
      dataService.isStaffAuthorized = () => true;
      dataService.ordersCache = [];
      dataService._hasLoadedFullOrderHistory = false;
      dataService._lastOrdersSyncVersion = 0;
      dataService._lastHistoryOrdersSyncVersion = 0;
      globalThis.window = globalThis;

      const sentPayloads = [];
      try {
        globalThis.fetch = async (url, init = {}) => {
          if (String(url).includes('/api/order-action')) {
            const payload = JSON.parse(init.body || '{}');
            sentPayloads.push(payload);
            if (payload.mode === 'history') {
              return {
                ok: true,
                status: 200,
                json: async () => ({ success: true, orders: sampleOrders, version: 'hist_1', mode: 'history' })
              };
            }
            // Empty recent batch on subsequent quiet heartbeat
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                orders: sentPayloads.length === 1 ? sampleOrders.slice(0, 2) : [],
                version: `rec_${sentPayloads.length}`,
                mode: 'recent',
                cutoffMs: now - (52 * 60 * 60 * 1000)
              })
            };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        };

        await dataService.syncOrdersFromSupabase(true);
        assert.strictEqual(sentPayloads[0].mode, 'recent');
        assert.strictEqual(sentPayloads[0].limit, 100);
        assert.strictEqual(dataService.getOrders().length, 2);

        await dataService.loadOrderHistory(true);
        assert.strictEqual(sentPayloads[1].mode, 'history');
        assert.strictEqual(sentPayloads[1].limit, 500);
        assert.strictEqual(dataService.getOrders().length, 3);

        // Subsequent quiet 2-day heartbeat must NOT wipe previously loaded older history
        await dataService.syncOrdersFromSupabase(true);
        assert.strictEqual(dataService.getOrders().some(o => o.id === '#QB-OLD-DEL'), true, 'Loaded history order must survive subsequent 2-day heartbeat syncs');

        // needsRiderSettlementHistory & portal triggers guard >52h unsettled COD/payout balances
        dataService._hasLoadedFullOrderHistory = false;
        assert.strictEqual(
          dataService.needsRiderSettlementHistory({
            pin: '2233',
            status: 'online',
            cashSettledAt: now - (5 * 60 * 60 * 1000),
            payoutPaidAt: now - (8 * 60 * 60 * 1000)
          }),
          false,
          'Recently settled rider should stay on lightweight 52h sync'
        );
        assert.strictEqual(
          dataService.needsRiderSettlementHistory({
            pin: '4422',
            status: 'online',
            cashSettledAt: now - (60 * 60 * 60 * 1000),
            payoutPaidAt: now - (4 * 60 * 60 * 1000)
          }),
          true,
          'Rider with settlement older than 46h must trigger history sync'
        );
        assert.strictEqual(
          dataService.needsRiderSettlementHistory({
            pin: '4455',
            status: 'online',
            cashSettledAt: null,
            payoutPaidAt: now - (4 * 60 * 60 * 1000)
          }),
          true,
          'Unsettled rider with null cashSettledAt must trigger history sync'
        );
        assert.strictEqual(
          dataService.needsRiderSettlementHistory({
            pin: '8811',
            status: 'inactive',
            cashSettledAt: null,
            payoutPaidAt: null
          }),
          false,
          'Inactive rider should not force history sync'
        );
        dataService._hasLoadedFullOrderHistory = true;
        assert.strictEqual(
          dataService.needsRiderSettlementHistory({ pin: '4422', status: 'online', cashSettledAt: null }),
          false,
          'Should not re-trigger once full history has loaded in session'
        );

        const ownerSrc = fs.readFileSync(path.join(ROOT, 'owner.js'), 'utf8');
        const deliverySrc = fs.readFileSync(path.join(ROOT, 'delivery.js'), 'utf8');
        assert.match(ownerSrc, /needsRiderSettlementHistory\(dataService\.getRiders\(\)\)/);
        assert.match(ownerSrc, /viewId === 'view-fleet'\s*\|\|\s*viewId === 'view-cash'\s*\|\|\s*viewId === 'view-payouts'/);
        assert.match(deliverySrc, /maybeSyncRiderSettlementHistory\(/);
        assert.match(deliverySrc, /syncRiderSettlementModalData\(/);
        assert.match(deliverySrc, /dataService\.loadOrderHistory\(true\)/);

        const edgeOrderActionSrc = fs.readFileSync(path.join(ROOT, 'functions/api/order-action.js'), 'utf8');
        const sweepMatches = edgeOrderActionSrc.match(/if\s*\(sweep\?\.promotedIds\?\.length\s*>\s*0\)\s*\{\s*await\s+purgeKitchenPollEdgeCache\(request,\s*context\);/g) || [];
        assert.strictEqual(
          sweepMatches.length >= 2,
          true,
          'Both kitchen_poll and sync_orders must purge edge cache when Cashfree sweep promotes pending_payment orders'
        );
      } finally {
        if (typeof dataService.teardownRealtime === 'function') dataService.teardownRealtime();
        dataService.portalType = prevPortal;
        dataService.isStaffAuthorized = prevIsAuth;
        dataService.ordersCache = null;
        dataService._hasLoadedFullOrderHistory = false;
        if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
        if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
        if (prevSS === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = prevSS;
        if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
      }
    } finally {
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
      if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
      if (prevViteUrl !== undefined) process.env.VITE_SUPABASE_URL = prevViteUrl;
      if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
      if (prevAltKey !== undefined) process.env.SUPABASE_SERVICE_KEY = prevAltKey;
    }
  });
});
