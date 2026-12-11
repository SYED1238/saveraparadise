import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { dataService, getShiftStartTimeMs, resolveOrderDirectPickupStops } from '../dataService.js';
import { updateCounterCashDrawerSummary } from '../owner.js';
import { buildOrderCornerRouting as buildNodeRouting, resolveOrderDirectPickupStops as resolveNodeStops, normalizeCornerRecord } from '../api/_corners.js';
import { buildOrderCornerRouting as buildCfRouting, resolveOrderDirectPickupStops as resolveCfStops } from '../functions/api/_corners.js';
import { createAdminToken as createNodeAdminToken, verifySignedPayload as verifyNodeSigned } from '../api/_auth.js';
import { createAdminToken as createCfAdminToken, verifySignedPayload as verifyCfSigned } from '../functions/api/_auth.js';
import nodeOrderActionHandler, { invalidateOrderActionMemoryCache as invalidateNodeOrderCache } from '../api/order-action.js';
import { onRequest as cfOrderActionHandler, invalidateOrderActionMemoryCache as invalidateCfOrderCache } from '../functions/api/order-action.js';
import nodeAdminStoreHandler from '../api/admin-store.js';
import { onRequest as cfAdminStoreHandler } from '../functions/api/admin-store.js';
import nodeCheckoutHandler from '../api/checkout.js';
import { onRequest as cfCheckoutHandler } from '../functions/api/checkout.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function readProjectFile(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8');
}

function makeStorageMock() {
  const store = new Map();
  return {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    clear() { store.clear(); }
  };
}

function createMockReqRes({ method = 'POST', headers = {}, body = {}, query = {}, url = '/api/test', sb = null } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};
  const req = {
    method,
    headers: { ...headers },
    body,
    query,
    url,
    ...(sb ? { sb } : {})
  };
  const res = {
    setHeader(k, v) { responseHeaders[String(k).toLowerCase()] = v; return this; },
    status(c) { statusCode = c; return this; },
    json(d) { responseData = d; return this; },
    end() { return this; },
    get statusCode() { return statusCode; },
    get data() { return responseData; },
    get responseData() { return responseData; },
    get headers() { return responseHeaders; }
  };
  return { req, res };
}

function createCfContext({ url = 'https://saveraparadise.com/api/order-action', method = 'POST', headers = {}, body = null, env = {}, sb = null } = {}) {
  const init = {
    method,
    headers: { 'content-type': 'application/json', origin: 'https://saveraparadise.com', ...headers }
  };
  if (method !== 'GET' && method !== 'HEAD' && body !== null) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const context = {
    request: new Request(url, init),
    env: { NODE_ENV: 'test', ...env }
  };
  if (sb) context.env.__testSb = sb;
  return context;
}

describe('PHASE 2 WAVE 2 AUDIT BUG FIXES (BUG-005, 006, 007, 008, 011, 013, 014)', () => {
  test('BUG-005: getRiderPayoutSummary splits settled vs unpaid shift trips accurately and delivery.js separates Settled rows', () => {
    const prevLS = globalThis.localStorage;
    const prevSS = globalThis.sessionStorage;
    const ls = makeStorageMock();
    const ss = makeStorageMock();
    globalThis.localStorage = ls;
    globalThis.sessionStorage = ss;

    try {
      const shiftStart = getShiftStartTimeMs(Date.now());
      const paidAt = shiftStart + 2 * 60 * 60 * 1000;
      const o1Ts = shiftStart + 30 * 60 * 1000;
      const o2Ts = shiftStart + 3 * 60 * 60 * 1000;

      dataService.saveRiders([{
        id: 'rider-5501',
        pin: '5501',
        name: 'Imran',
        payoutPaidAt: paidAt,
        payoutAmountPaid: 35,
        status: 'online'
      }]);
      dataService.ordersCache = [
        {
          id: '#QB-SETTLED-1',
          status: 'delivered',
          assignedRiderPin: '5501',
          createdAt: o1Ts,
          deliveredAt: o1Ts,
          paymentMethod: 'Cash on Delivery (COD)',
          total: '₹300',
          distanceKm: 2.0
        },
        {
          id: '#QB-UNPAID-2',
          status: 'delivered',
          assignedRiderPin: '5501',
          createdAt: o2Ts,
          deliveredAt: o2Ts,
          paymentMethod: 'Online',
          total: '₹420',
          distanceKm: 3.0
        }
      ];
      ls.setItem('quickbite_orders', JSON.stringify(dataService.ordersCache));

      const summary = dataService.getRiderPayoutSummary('5501');
      assert.equal(summary.isPaidToday, true);
      assert.equal(summary.unpaidDeliveredCount, 1);
      assert.equal(summary.unpaidKms, 3);
      assert.equal(summary.unpaidDetails.length, 1);
      assert.equal(summary.unpaidDetails[0].orderId, '#QB-UNPAID-2');
      assert.equal(summary.unpaidDetails[0].isSettled, false);
      assert.equal(summary.settledDetails.length, 1);
      assert.equal(summary.settledDetails[0].orderId, '#QB-SETTLED-1');
      assert.equal(summary.settledDetails[0].isSettled, true);
      assert.equal(summary.payoutBalance, summary.unpaidDetails[0].amount);
      assert.ok(summary.deliveredCount === 2 && summary.totalKms === 5);

      const deliverySrc = readProjectFile('delivery.js');
      assert.match(deliverySrc, /hasMixedShiftSettlement/);
      assert.match(deliverySrc, /Settled Trips \(\$\{settledItems\.length\}\)/);
      assert.match(deliverySrc, /class="payout-status-settled"[^>]*>Settled</);
    } finally {
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
      if (prevSS === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = prevSS;
      dataService.ordersCache = null;
    }
  });

  test('BUG-006: updateCounterCashDrawerSummary forwards periodBounds to computePeriodPayoutDrawerSplit and renderDashboard passes bounds', () => {
    const prevLS = globalThis.localStorage;
    const prevSS = globalThis.sessionStorage;
    const ls = makeStorageMock();
    const ss = makeStorageMock();
    globalThis.localStorage = ls;
    globalThis.sessionStorage = ss;

    try {
      const yesterdayStart = new Date(Date.now() - 24 * 60 * 60 * 1000);
      yesterdayStart.setHours(0, 0, 0, 0);
      const yesterdayEnd = new Date(yesterdayStart.getTime());
      yesterdayEnd.setHours(23, 59, 59, 999);
      const yesterdayMid = yesterdayStart.getTime() + 14 * 60 * 60 * 1000;

      dataService.saveRiders([{
        id: 'rider-6601',
        pin: '6601',
        name: 'Faisal',
        payoutMethodPref: 'upi_direct',
        payoutPaidAt: yesterdayMid + 3600000,
        payoutAmountPaid: 45
      }]);
      ls.setItem('quickbite_drawer_audit', JSON.stringify([{
        type: 'PAYOUT_UPI_DIRECT',
        riderPin: '6601',
        amount: 45,
        method: 'upi_direct',
        deductsCashDrawer: false,
        timestamp: yesterdayMid + 3600000
      }]));

      const orders = [{
        id: '#QB-YEST-1',
        status: 'delivered',
        assignedRiderPin: '6601',
        paymentMethod: 'Cash on Delivery (COD)',
        total: '₹500',
        cashCollected: 500,
        deliveredAt: yesterdayMid,
        addressDetails: { distanceKm: 3.0 }
      }];

      const res = updateCounterCashDrawerSummary(orders, undefined, undefined, {
        start: yesterdayStart,
        end: yesterdayEnd
      });
      assert.equal(res.periodCodTotal, 500);
      assert.equal(res.periodPayoutTotal, 45);

      const ownerSrc = readProjectFile('owner.js');
      assert.match(ownerSrc, /export function updateCounterCashDrawerSummary\(orders,\s*codRevenue,\s*onlineRevenue,\s*periodBounds = null\)/);
      assert.match(ownerSrc, /computePeriodPayoutDrawerSplit\(payoutOrders,\s*registeredRiders,\s*payoutConfig,\s*periodBounds\)/);
      assert.match(ownerSrc, /updateCounterCashDrawerSummary\(orders,\s*undefined,\s*undefined,\s*bounds\)/);
    } finally {
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
      if (prevSS === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = prevSS;
    }
  });

  test('BUG-007: Dual-API corner_poll emits X-Corner-State-Version header and corner.js folds it into sig on 0-order polls', async () => {
    const cornerToken = createNodeAdminToken(undefined, 'corner', { cornerId: 'fast-food' });
    const cfCornerToken = createCfAdminToken(undefined, 'corner', {}, { cornerId: 'fast-food' });
    const openCorners = [{ id: 'fast-food', corner_type: 'outside', is_enabled_by_kitchen: true, is_open_by_corner: true, updated_at: '2026-12-11T10:00:00Z' }];
    const lockedCorners = [{ id: 'fast-food', corner_type: 'outside', is_enabled_by_kitchen: false, is_open_by_corner: true, updated_at: '2026-12-11T10:05:00Z' }];

    const nOpen = createMockReqRes({
      headers: { authorization: `Bearer ${cornerToken}` },
      body: { action: 'corner_poll', simulateOrders: [], simulateCorners: openCorners }
    });
    await nodeOrderActionHandler(nOpen.req, nOpen.res);
    const nLocked = createMockReqRes({
      headers: { authorization: `Bearer ${cornerToken}` },
      body: { action: 'corner_poll', simulateOrders: [], simulateCorners: lockedCorners }
    });
    await nodeOrderActionHandler(nLocked.req, nLocked.res);

    assert.equal(nOpen.res.statusCode, 200);
    assert.deepStrictEqual(nOpen.res.data, []);
    assert.deepStrictEqual(nLocked.res.data, []);
    const nOpenVer = nOpen.res.headers['x-corner-state-version'];
    const nLockedVer = nLocked.res.headers['x-corner-state-version'];
    assert.ok(nOpenVer && nLockedVer && nOpenVer !== nLockedVer, 'Node X-Corner-State-Version must change when corner is locked by Kitchen');

    const cfOpen = await cfOrderActionHandler(createCfContext({
      headers: { authorization: `Bearer ${cfCornerToken}` },
      body: { action: 'corner_poll', simulateOrders: [], simulateCorners: openCorners }
    }));
    const cfLocked = await cfOrderActionHandler(createCfContext({
      headers: { authorization: `Bearer ${cfCornerToken}` },
      body: { action: 'corner_poll', simulateOrders: [], simulateCorners: lockedCorners }
    }));
    const cfOpenVer = cfOpen.headers.get('X-Corner-State-Version');
    const cfLockedVer = cfLocked.headers.get('X-Corner-State-Version');
    assert.deepStrictEqual(await cfOpen.json(), []);
    assert.deepStrictEqual(await cfLocked.json(), []);
    assert.ok(cfOpenVer && cfLockedVer && cfOpenVer !== cfLockedVer, 'CF X-Corner-State-Version must change when corner is locked by Kitchen');

    const cornerJs = readProjectFile('corner.js');
    assert.match(cornerJs, /headers\.get\('X-Corner-State-Version'\)/);
    assert.match(cornerJs, /v:\s*stateVer/);
  });

  test('BUG-008: Owner Corner Item Cuts & Dual-API save_corner_item_cuts update Half/Full portion_variants alongside corner_dish_pricing', async () => {
    const ownerNodeToken = createNodeAdminToken(undefined, 'owner');
    const ownerCfToken = createCfAdminToken(undefined, 'owner');
    const simDishes = [{
      id: 'dish-noodles-1',
      corner_id: 'fast-food',
      name: 'Veg Noodles',
      price: 120,
      portion_variants: {
        enabled: true,
        defaultPortion: 'full',
        portions: [
          { key: 'half', label: 'Half', price: 70, cornerPrice: 55, ownerMarkup: 15, inStock: true },
          { key: 'full', label: 'Full', price: 120, cornerPrice: 95, ownerMarkup: 25, inStock: true }
        ]
      }
    }];
    const cutPayload = {
      action: 'save_corner_item_cuts',
      simulateDishes: simDishes,
      items: [{
        dishId: 'dish-noodles-1',
        cornerId: 'fast-food',
        cornerPrice: 100,
        ownerMarkup: 30,
        portionCuts: {
          half: { cornerPrice: 60, ownerMarkup: 20 },
          full: { cornerPrice: 100, ownerMarkup: 30 }
        }
      }]
    };

    const { req: nReq, res: nRes } = createMockReqRes({
      headers: { authorization: `Bearer ${ownerNodeToken}` },
      body: cutPayload
    });
    await nodeAdminStoreHandler(nReq, nRes);
    assert.equal(nRes.statusCode, 200);
    assert.equal(nRes.responseData.items[0].customer_price, 130);
    const nHalf = nRes.responseData.items[0].portion_variants.portions.find(p => p.key === 'half');
    const nFull = nRes.responseData.items[0].portion_variants.portions.find(p => p.key === 'full');
    assert.equal(nHalf.cornerPrice, 60);
    assert.equal(nHalf.ownerMarkup, 20);
    assert.equal(nHalf.price, 80);
    assert.equal(nFull.price, 130);

    const cfRes = await cfAdminStoreHandler(createCfContext({
      url: 'https://saveraparadise.com/api/admin-store',
      headers: { authorization: `Bearer ${ownerCfToken}` },
      body: cutPayload
    }));
    const cfData = await cfRes.json();
    assert.equal(cfRes.status, 200);
    assert.equal(cfData.items[0].customer_price, 130);
    assert.equal(cfData.items[0].portion_variants.portions[0].price, 80);
    assert.equal(cfData.items[0].portion_variants.portions[1].price, 130);

    // Verify checkout computes updated Half/Full cut prices immediately
    const updatedDish = {
      ...simDishes[0],
      price: cfData.items[0].customer_price,
      portion_variants: cfData.items[0].portion_variants
    };
    const ckRes = await cfCheckoutHandler(createCfContext({
      url: 'https://saveraparadise.com/api/checkout',
      headers: {},
      body: {
        items: [{ id: 'dish-noodles-1', portion: 'half', quantity: 2 }],
        catalogDishes: [updatedDish],
        simulateCorners: [{ id: 'fast-food', name: 'Fast Food', corner_type: 'outside', is_enabled_by_kitchen: true, is_open_by_corner: true }]
      }
    }));
    const ckData = await ckRes.json();
    assert.equal(ckRes.status, 200);
    assert.equal(ckData.items[0].price, 80);
    assert.equal(ckData.items[0].cornerPrice, 60);
    assert.equal(ckData.items[0].ownerMarkup, 20);

    const ownerSrc = readProjectFile('owner.js');
    assert.match(ownerSrc, /data-portion-key="/);
    assert.match(ownerSrc, /entry\.portionCuts/);
  });

  test('BUG-011: purge edge cache on settlement, riderProfileCache ts/rows fix, early unchanged check, no SELECT *, and Migration 31 SQL', async () => {
    const cfAdminStoreSrc = readProjectFile('functions/api/admin-store.js');
    const nodeAdminStoreSrc = readProjectFile('api/admin-store.js');
    const dataServiceSrc = readProjectFile('dataService.js');
    const cfOrderActionSrc = readProjectFile('functions/api/order-action.js');
    const nodeOrderActionSrc = readProjectFile('api/order-action.js');
    const migration31Sql = readProjectFile('supabase_migration_31_rls_initplan_optimization.sql');

    // 1. No preserveSyncOrders on settle_rider_cash or record_rider_payout
    const cfSettleMatch = cfAdminStoreSrc.match(/case 'settle_rider_cash':[\s\S]*?case 'record_rider_payout':[\s\S]*?return jsonResponse\(/);
    assert.ok(cfSettleMatch && !cfSettleMatch[0].includes('preserveSyncOrders'));
    const nodeSettleMatch = nodeAdminStoreSrc.match(/case 'settle_rider_cash':[\s\S]*?case 'record_rider_payout':[\s\S]*?return res\.status\(200\)/);
    assert.ok(nodeSettleMatch && !nodeSettleMatch[0].includes('preserveSyncOrders'));

    // 2. riderProfileCache fix & zero SELECT * in sync_orders / user_addresses
    assert.match(cfOrderActionSrc, /cachedProf\?\.cachedAt \?\? cachedProf\?\.ts/);
    assert.match(nodeOrderActionSrc, /cachedProf\?\.cachedAt \?\? cachedProf\?\.ts/);
    const cfSyncSlice = cfOrderActionSrc.slice(
      cfOrderActionSrc.indexOf("case 'sync_orders':"),
      cfOrderActionSrc.indexOf("case 'sync_rider_profile':", cfOrderActionSrc.indexOf("case 'sync_orders':"))
    );
    const nodeSyncSlice = nodeOrderActionSrc.slice(
      nodeOrderActionSrc.indexOf("case 'sync_orders':"),
      nodeOrderActionSrc.indexOf("case 'sync_rider_profile':", nodeOrderActionSrc.indexOf("case 'sync_orders':"))
    );
    assert.ok(cfSyncSlice.length > 100 && !cfSyncSlice.includes(".select('*')"), 'CF sync_orders must not use SELECT *');
    assert.ok(nodeSyncSlice.length > 100 && !nodeSyncSlice.includes(".select('*')"), 'Node sync_orders must not use SELECT *');
    assert.doesNotMatch(dataServiceSrc, /from\('user_addresses'\)\.select\('\*'\)/);

    // 3. Migration 31 initplan optimization
    assert.match(migration31Sql, /DROP POLICY IF EXISTS "authenticated_manage_own_addresses" ON public\.user_addresses/);
    assert.match(migration31Sql, /\(SELECT auth\.uid\(\)\) IS NOT NULL AND \(SELECT auth\.uid\(\)\)::text = user_id/);

    // 4. Runtime check: early unchanged check returns before calling fetchTargetedUnsettledOrders (0 DB calls on cache hit)
    const testSessionSecret = 'test-wave2-session-secret-min-32-characters-long';
    const prevSessionSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = testSessionSecret;
    const riderNodeToken = createNodeAdminToken(undefined, 'rider', { riderPin: '8801' });
    const riderCfToken = createCfAdminToken(undefined, 'rider', { SESSION_SECRET: testSessionSecret }, { riderPin: '8801' });
    const prevNodeEnv = process.env.NODE_ENV;
    const prevSbUrl = process.env.VITE_SUPABASE_URL;
    const prevSbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevFetch = globalThis.fetch;
    const prevCaches = globalThis.caches;
    process.env.NODE_ENV = 'production';
    process.env.VITE_SUPABASE_URL = 'https://mock-sb.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key-for-test';
    invalidateNodeOrderCache();
    invalidateCfOrderCache();

    try {
      const restCalls = [];
      const recentOrder = {
        id: '#QB-SYNC-1',
        status: 'delivered',
        assigned_rider_pin: '8801',
        created_at: Date.now() - 10000,
        delivered_at: Date.now() - 5000,
        total: '₹200'
      };
      const oldUnsettledOrder = {
        id: '#QB-OLD-1',
        status: 'delivered',
        assigned_rider_pin: '8801',
        created_at: Date.now() - 80 * 3600 * 1000,
        delivered_at: Date.now() - 79 * 3600 * 1000,
        total: '₹250'
      };
      globalThis.fetch = async (input) => {
        const rawUrl = typeof input === 'string' ? input : (input?.url || String(input));
        const u = new URL(rawUrl);
        const selectParam = u.searchParams.get('select') || '';
        restCalls.push({ pathname: u.pathname, select: selectParam });
        if (u.pathname.endsWith('/riders')) {
          const body = [{ pin: '8801', status: 'online', payout_paid_at: 0, cash_settled_at: 0 }];
          return new Response(JSON.stringify(u.search.includes('limit=') || !u.search.includes('eq.') ? body : body[0]), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (u.pathname.endsWith('/orders')) {
          if ((u.searchParams.get('status') || '') === 'eq.pending_payment') {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          const isUnsettledLt = (u.searchParams.get('created_at') || '').startsWith('lt.');
          const rows = isUnsettledLt ? [oldUnsettledOrder] : [recentOrder];
          return new Response(JSON.stringify(rows), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
      };

      const edgeStore = new Map();
      globalThis.caches = {
        default: {
          async match(req) {
            const hit = edgeStore.get(String(req?.url || req));
            return hit ? hit.clone() : null;
          },
          async put(req, res) { edgeStore.set(String(req?.url || req), res.clone()); },
          async delete(req) { return edgeStore.delete(String(req?.url || req)); }
        }
      };

      const first = createMockReqRes({
        headers: { authorization: `Bearer ${riderNodeToken}` },
        body: { action: 'sync_orders', mode: 'recent', limit: 100 }
      });
      await nodeOrderActionHandler(first.req, first.res);
      assert.equal(first.res.statusCode, 200);
      assert.ok(first.res.data.version, 'Must return version on cold sync_orders');
      assert.ok(first.res.data.orders.some(o => o.id === '#QB-OLD-1'), 'First sync must backfill old unsettled order');
      assert.ok(restCalls.some(c => c.pathname.endsWith('/orders')) && restCalls.every(c => c.select !== '*'), 'sync_orders must use explicit columns');

      const callsAfterFirst = restCalls.length;
      const second = createMockReqRes({
        headers: { authorization: `Bearer ${riderNodeToken}` },
        body: { action: 'sync_orders', mode: 'recent', limit: 100, sinceVersion: first.res.data.version }
      });
      await nodeOrderActionHandler(second.req, second.res);
      assert.equal(second.res.statusCode, 200);
      assert.equal(second.res.data.unchanged, true);
      assert.equal(restCalls.length, callsAfterFirst, 'Node valid sinceVersion early-return must make 0 DB calls');

      // CF Edge Cache check with cold RAM unsettled cache
      const cfFirstRes = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${riderCfToken}` },
        body: { action: 'sync_orders', mode: 'recent', limit: 100 },
        env: {
          NODE_ENV: 'production',
          SESSION_SECRET: testSessionSecret,
          VITE_SUPABASE_URL: 'https://mock-sb.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role-key-for-test'
        }
      }));
      const cfFirstData = await cfFirstRes.json();
      assert.equal(cfFirstRes.status, 200);
      assert.ok(cfFirstData.version, 'CF cold sync_orders must return version');

      // Clear RAM caches so only caches.default Edge Cache remains warm (simulating cross-isolate hit)
      invalidateCfOrderCache();
      const callsBeforeCfHit = restCalls.length;
      const cfSecondRes = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${riderCfToken}` },
        body: { action: 'sync_orders', mode: 'recent', limit: 100, sinceVersion: cfFirstData.version },
        env: {
          NODE_ENV: 'production',
          SESSION_SECRET: testSessionSecret,
          VITE_SUPABASE_URL: 'https://mock-sb.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role-key-for-test'
        }
      }));
      const cfSecondData = await cfSecondRes.json();
      assert.equal(cfSecondRes.status, 200);
      assert.equal(cfSecondData.unchanged, true);
      assert.equal(restCalls.length, callsBeforeCfHit, 'CF edgeHit early-return must NOT call fetchTargetedUnsettledOrders');
    } finally {
      if (prevSessionSecret === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prevSessionSecret;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
      if (prevSbUrl === undefined) delete process.env.VITE_SUPABASE_URL; else process.env.VITE_SUPABASE_URL = prevSbUrl;
      if (prevSbKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSbKey;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prevCaches === undefined) delete globalThis.caches; else globalThis.caches = prevCaches;
      invalidateNodeOrderCache();
      invalidateCfOrderCache();
    }
  });

  test('BUG-013: api/checkout.js and functions/api/checkout.js both return identical numeric total & HMAC signature schema', async () => {
    const body = {
      items: [{ id: 'dish-1', name: 'Biryani', price: 225, quantity: 1 }],
      catalogDishes: [{ id: 'dish-1', name: 'Biryani', price: 225, inStock: true }],
      storeSettings: { freeDeliveryEnabled: true, freeDeliveryThreshold: 250, deliveryFeeStandard: 40 }
    };
    const { req: nReq, res: nRes } = createMockReqRes({ body });
    await nodeCheckoutHandler(nReq, nRes);
    const cfRes = await cfCheckoutHandler(createCfContext({
      url: 'https://saveraparadise.com/api/checkout',
      body
    }));
    const cfData = await cfRes.json();

    assert.equal(nRes.statusCode, 200);
    assert.equal(cfRes.status, 200);
    assert.strictEqual(typeof nRes.data.total, 'number');
    assert.strictEqual(nRes.data.total, 265);
    assert.strictEqual(nRes.data.total, cfData.total);
    assert.strictEqual(nRes.data.numericTotal, 265);
    assert.strictEqual(nRes.data.numericTotal, cfData.numericTotal);

    const nDecoded = verifyNodeSigned(nRes.data.checkoutToken);
    const cfDecoded = verifyCfSigned(cfData.checkoutToken);
    assert.strictEqual(typeof nDecoded.total, 'number');
    assert.strictEqual(nDecoded.total, cfDecoded.total);
  });

  test('BUG-014: multi_corner rider_direct validates 3km pickup radius & navigation against ALL pending direct-pickup corners', async () => {
    const items = [
      { id: 'c1-d1', name: 'Momos', price: 100, quantity: 1, total: 100, cornerId: 'corner-a', cornerType: 'outside' },
      { id: 'c2-d1', name: 'Juice', price: 80, quantity: 1, total: 80, cornerId: 'corner-b', cornerType: 'outside' }
    ];
    const simCorners = [
      { id: 'corner-a', name: 'Corner Alpha', corner_type: 'outside', handover_mode: 'rider_direct', is_enabled_by_kitchen: true, is_open_by_corner: true, lat: 12.7208, lng: 77.2805 },
      { id: 'corner-b', name: 'Corner Beta', corner_type: 'outside', handover_mode: 'rider_direct', is_enabled_by_kitchen: true, is_open_by_corner: true, lat: 12.7650, lng: 77.3100 }
    ];
    const cornersMap = new Map(simCorners.map(c => {
      const norm = normalizeCornerRecord(c);
      return [norm.id, norm];
    }));
    const storeSettings = { multiCornerPickupMode: 'rider_direct' };
    const nodeRouting = buildNodeRouting(items, cornersMap, storeSettings);
    const cfRouting = buildCfRouting(items, cornersMap, storeSettings);

    assert.equal(nodeRouting.pickupLocationType, 'multi_corner');
    assert.deepStrictEqual(nodeRouting.directCornerIds, ['corner-a', 'corner-b']);
    assert.deepStrictEqual(cfRouting.directCornerIds, ['corner-a', 'corner-b']);

    const orderForClaim = {
      id: '#QB-MC-1',
      status: 'ready_for_pickup',
      pickup_location_type: nodeRouting.pickupLocationType,
      pickup_corner_id: nodeRouting.pickupCornerId,
      corner_statuses: {
        'corner-a': { ...nodeRouting.cornerStatuses['corner-a'], status: 'ready' },
        'corner-b': { ...nodeRouting.cornerStatuses['corner-b'], status: 'ready' }
      },
      address_details: { directCornerIds: nodeRouting.directCornerIds }
    };

    const stopsA = resolveNodeStops(orderForClaim);
    const stopsB = resolveCfStops(orderForClaim);
    const stopsClient = resolveOrderDirectPickupStops(orderForClaim);
    assert.deepStrictEqual(stopsA.directCornerIds, ['corner-a', 'corner-b']);
    assert.deepStrictEqual(stopsB.directCornerIds, ['corner-a', 'corner-b']);
    assert.deepStrictEqual(stopsClient.directCornerIds, ['corner-a', 'corner-b']);

    // Rider standing at Corner Beta (which is >5 km from Corner Alpha) MUST be allowed to claim!
    const riderNodeToken = createNodeAdminToken(undefined, 'rider', { riderPin: '2233' });
    const riderCfToken = createCfAdminToken(undefined, 'rider', {}, { riderPin: '2233' });

    const { req: nOkReq, res: nOkRes } = createMockReqRes({
      headers: { authorization: `Bearer ${riderNodeToken}` },
      body: {
        action: 'claim_order',
        orderId: '#QB-MC-1',
        riderLat: 12.7651,
        riderLng: 77.3101,
        simulateOrders: [orderForClaim],
        simulateCorners: simCorners
      }
    });
    await nodeOrderActionHandler(nOkReq, nOkRes);
    assert.equal(nOkRes.statusCode, 200, 'Node claim_order must permit pickup within 3km of second direct corner');

    const cfOkRes = await cfOrderActionHandler(createCfContext({
      headers: { authorization: `Bearer ${riderCfToken}` },
      body: {
        action: 'claim_order',
        orderId: '#QB-MC-1',
        riderLat: 12.7651,
        riderLng: 77.3101,
        simulateOrders: [orderForClaim],
        simulateCorners: simCorners
      }
    }));
    assert.equal(cfOkRes.status, 200, 'CF claim_order must permit pickup within 3km of second direct corner');

    // Rider > 3 km away from ALL pending direct corners MUST be blocked (403 OUTSIDE_PICKUP_RADIUS)
    const { req: nFarReq, res: nFarRes } = createMockReqRes({
      headers: { authorization: `Bearer ${riderNodeToken}` },
      body: {
        action: 'claim_order',
        orderId: '#QB-MC-1',
        riderLat: 12.8500,
        riderLng: 77.4500,
        simulateOrders: [orderForClaim],
        simulateCorners: simCorners
      }
    });
    await nodeOrderActionHandler(nFarReq, nFarRes);
    assert.equal(nFarRes.statusCode, 403);
    assert.equal(nFarRes.data.code, 'OUTSIDE_PICKUP_RADIUS');

    const cfFarRes = await cfOrderActionHandler(createCfContext({
      headers: { authorization: `Bearer ${riderCfToken}` },
      body: {
        action: 'claim_order',
        orderId: '#QB-MC-1',
        riderLat: 12.8500,
        riderLng: 77.4500,
        simulateOrders: [orderForClaim],
        simulateCorners: simCorners
      }
    }));
    assert.equal(cfFarRes.status, 403);
    assert.equal((await cfFarRes.json()).code, 'OUTSIDE_PICKUP_RADIUS');

    const deliverySrc = readProjectFile('delivery.js');
    assert.match(deliverySrc, /function getOrderPickupTargets\(order\)/);
    assert.match(deliverySrc, /Multi-Stop Direct Pickup/);
  });

  test('sync_orders & update_status avoid live DB 42703 on missing orders.tip_amount and empty local cache resets sinceVersion', async () => {
    const cfOrderActionSrc = readProjectFile('functions/api/order-action.js');
    const nodeOrderActionSrc = readProjectFile('api/order-action.js');

    const cfUnsettledMatch = cfOrderActionSrc.match(/const UNSETTLED_RIDER_ORDER_COLUMNS = '([^']+)';/);
    const nodeUnsettledMatch = nodeOrderActionSrc.match(/const UNSETTLED_RIDER_ORDER_COLUMNS = '([^']+)';/);
    const cfSyncColsMatch = cfOrderActionSrc.match(/const SYNC_ORDERS_COLUMNS = `([^`]+)`;/);
    const nodeSyncColsMatch = nodeOrderActionSrc.match(/const SYNC_ORDERS_COLUMNS = `([^`]+)`;/);
    assert.ok(cfUnsettledMatch && nodeUnsettledMatch, 'UNSETTLED_RIDER_ORDER_COLUMNS must be defined in both APIs');
    assert.equal(cfUnsettledMatch[1], nodeUnsettledMatch[1], 'UNSETTLED_RIDER_ORDER_COLUMNS must have Node/CF parity');
    assert.equal(cfSyncColsMatch?.[1], nodeSyncColsMatch?.[1], 'SYNC_ORDERS_COLUMNS must have Node/CF parity');
    assert.ok(!cfUnsettledMatch[1].split(',').includes('tip_amount'), 'UNSETTLED_RIDER_ORDER_COLUMNS must not reference un-migrated orders.tip_amount');
    assert.ok(!cfSyncColsMatch?.[1].split(',').includes('tip_amount'), 'SYNC_ORDERS_COLUMNS must not reference un-migrated orders.tip_amount');

    const testSessionSecret = 'test-wave2-session-secret-min-32-characters-long';
    const prevSessionSecret = process.env.SESSION_SECRET;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevSbUrl = process.env.VITE_SUPABASE_URL;
    const prevSbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevFetch = globalThis.fetch;
    const prevCaches = globalThis.caches;
    const prevLS = globalThis.localStorage;
    const prevSS = globalThis.sessionStorage;

    process.env.SESSION_SECRET = testSessionSecret;
    process.env.NODE_ENV = 'production';
    process.env.VITE_SUPABASE_URL = 'https://mock-sb.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key-for-test';
    const adminNodeToken = createNodeAdminToken(undefined, 'admin', { name: 'Kitchen' });
    const adminCfToken = createCfAdminToken(undefined, 'admin', { SESSION_SECRET: testSessionSecret }, { name: 'Kitchen' });
    const ownerNodeToken = createNodeAdminToken(undefined, 'owner', { name: 'Owner' });
    const ownerCfToken = createCfAdminToken(undefined, 'owner', { SESSION_SECRET: testSessionSecret }, { name: 'Owner' });
    invalidateNodeOrderCache();
    invalidateCfOrderCache();

    const patchPayloads = [];
    const liveKitchenOrder = {
      id: '#QB-LIVE-KITCHEN-1',
      status: 'accepted',
      status_label: 'Kitchen Accepted',
      step_index: 1,
      assigned_rider_pin: '8801',
      created_at: Date.now() - 5000,
      total: '₹250',
      payment_method: 'cod',
      payment_status: 'Pending',
      is_paid_online: false
    };
    const codTipOrder = {
      id: '#QB-COD-TIP-1',
      status: 'on_the_way',
      status_label: 'Out for Delivery',
      step_index: 2,
      assigned_rider_pin: '8801',
      created_at: Date.now() - 30000,
      total: '₹250',
      payment_method: 'cod',
      payment_status: 'Pending',
      is_paid_online: false
    };

    try {
      globalThis.caches = {
        default: {
          async match() { return null; },
          async put() {},
          async delete() { return true; }
        }
      };
      globalThis.fetch = async (input, init = {}) => {
        const rawUrl = typeof input === 'string' ? input : (input?.url || String(input));
        const method = String(init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
        const u = new URL(rawUrl);
        if (u.pathname.endsWith('/orders')) {
          const selectParam = u.searchParams.get('select') || '';
          if (selectParam.split(',').includes('tip_amount')) {
            return new Response(JSON.stringify({ code: '42703', message: 'column orders.tip_amount does not exist' }), {
              status: 400,
              headers: { 'content-type': 'application/json' }
            });
          }
          if (method === 'PATCH') {
            let parsedBody = {};
            try { parsedBody = JSON.parse(String(init?.body || '{}')); } catch {}
            patchPayloads.push(parsedBody);
            if (Object.prototype.hasOwnProperty.call(parsedBody, 'tip_amount')) {
              return new Response(JSON.stringify({ code: '42703', message: 'column orders.tip_amount does not exist' }), {
                status: 400,
                headers: { 'content-type': 'application/json' }
              });
            }
            const deliveredRow = { ...codTipOrder, ...parsedBody };
            return new Response(JSON.stringify([deliveredRow]), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          if ((u.searchParams.get('status') || '') === 'eq.pending_payment') {
            return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (u.search.includes('QB-COD-TIP-1')) {
            return new Response(JSON.stringify(u.search.includes('limit=1') || (u.headers?.get?.('accept') || '').includes('vnd.pgrst.object') ? codTipOrder : [codTipOrder]), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          return new Response(JSON.stringify([liveKitchenOrder]), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (u.pathname.endsWith('/riders')) {
          const body = [{ pin: '8801', status: 'online', payout_paid_at: 0, cash_settled_at: 0 }];
          return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
      };

      // 1. Node & CF sync_orders must succeed and deliver accepted order to Kitchen
      const nodeSync = createMockReqRes({
        headers: { authorization: `Bearer ${adminNodeToken}` },
        body: { action: 'sync_orders', mode: 'recent', limit: 100 }
      });
      await nodeOrderActionHandler(nodeSync.req, nodeSync.res);
      assert.equal(nodeSync.res.statusCode, 200);
      assert.ok(nodeSync.res.data.orders.some(o => o.id === '#QB-LIVE-KITCHEN-1'), 'Node sync_orders must return pending kitchen order');

      const cfSyncRes = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${adminCfToken}` },
        body: { action: 'sync_orders', mode: 'recent', limit: 100 },
        env: {
          NODE_ENV: 'production',
          SESSION_SECRET: testSessionSecret,
          VITE_SUPABASE_URL: 'https://mock-sb.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role-key-for-test'
        }
      }));
      assert.equal(cfSyncRes.status, 200);
      const cfSyncData = await cfSyncRes.json();
      assert.ok(cfSyncData.orders.some(o => o.id === '#QB-LIVE-KITCHEN-1'), 'CF sync_orders must return pending kitchen order');

      // 2. Node & CF update_status with cashCollected > orderTotal recovers on 42703 missing tip_amount
      const nodeUpd = createMockReqRes({
        headers: { authorization: `Bearer ${ownerNodeToken}` },
        body: { action: 'update_status', orderId: '#QB-COD-TIP-1', status: 'delivered', cashCollected: 300 }
      });
      await nodeOrderActionHandler(nodeUpd.req, nodeUpd.res);
      assert.equal(nodeUpd.res.statusCode, 200, 'Node update_status must retry without tip_amount on 42703');
      assert.equal(nodeUpd.res.data.order?.cash_collected, 300);

      const cfUpdRes = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${ownerCfToken}` },
        body: { action: 'update_status', orderId: '#QB-COD-TIP-1', status: 'delivered', cashCollected: 300 },
        env: {
          NODE_ENV: 'production',
          SESSION_SECRET: testSessionSecret,
          VITE_SUPABASE_URL: 'https://mock-sb.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role-key-for-test'
        }
      }));
      assert.equal(cfUpdRes.status, 200, 'CF update_status must retry without tip_amount on 42703');
      const cfUpdData = await cfUpdRes.json();
      assert.equal(cfUpdData.order?.cash_collected, 300);
      assert.ok(patchPayloads.some(p => !Object.prototype.hasOwnProperty.call(p, 'tip_amount')), 'Retry PATCH payload must strip missing tip_amount');

      // 3. Client dataService.syncOrdersFromSupabase must reset sinceVersion to 0 when local cache is empty
      globalThis.localStorage = makeStorageMock();
      globalThis.sessionStorage = makeStorageMock();
      const prevOrdersCache = dataService.ordersCache;
      const prevSyncVer = dataService._lastOrdersSyncVersion;
      const prevHistVer = dataService._lastHistoryOrdersSyncVersion;
      const prevStaffAuth = dataService.isStaffAuthorized;
      const prevOrderAction = dataService._orderAction;
      const prevSyncOffline = dataService.syncOfflinePendingOrders;
      const prevSyncLock = dataService._syncInFlightPromise;
      const prevSyncMode = dataService._syncInFlightMode;
      const capturedSyncPayloads = [];
      try {
        dataService.ordersCache = [];
        dataService._syncInFlightPromise = null;
        dataService._syncInFlightMode = null;
        dataService._lastOrdersSyncVersion = 'stale-version-99';
        dataService._lastHistoryOrdersSyncVersion = 'stale-history-99';
        dataService.isStaffAuthorized = () => true;
        dataService.syncOfflinePendingOrders = async () => {};
        dataService._orderAction = async (act, payload) => {
          if (act === 'sync_orders') {
            capturedSyncPayloads.push(payload);
            if (payload.sinceVersion && payload.sinceVersion !== 0) {
              return { unchanged: true, version: payload.sinceVersion };
            }
            return {
              orders: [{ ...liveKitchenOrder }],
              version: 'fresh-version-100'
            };
          }
          return {};
        };
        const synced = await dataService.syncOrdersFromSupabase('recent');
        assert.equal(capturedSyncPayloads.length, 1);
        assert.equal(capturedSyncPayloads[0].sinceVersion, 0, 'Empty local orders cache must force sinceVersion: 0');
        assert.ok(Array.isArray(synced) && synced.some(o => o.id === '#QB-LIVE-KITCHEN-1'), 'Empty cache sync must hydrate orders instead of silently returning []');
      } finally {
        dataService.ordersCache = prevOrdersCache;
        dataService._lastOrdersSyncVersion = prevSyncVer;
        dataService._lastHistoryOrdersSyncVersion = prevHistVer;
        dataService.isStaffAuthorized = prevStaffAuth;
        dataService._orderAction = prevOrderAction;
        dataService.syncOfflinePendingOrders = prevSyncOffline;
        dataService._syncInFlightPromise = prevSyncLock;
        dataService._syncInFlightMode = prevSyncMode;
      }
    } finally {
      invalidateNodeOrderCache();
      invalidateCfOrderCache();
      globalThis.fetch = prevFetch;
      globalThis.caches = prevCaches;
      globalThis.localStorage = prevLS;
      globalThis.sessionStorage = prevSS;
      if (prevSessionSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSessionSecret;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevSbUrl === undefined) delete process.env.VITE_SUPABASE_URL;
      else process.env.VITE_SUPABASE_URL = prevSbUrl;
      if (prevSbKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSbKey;
    }
  });
});
