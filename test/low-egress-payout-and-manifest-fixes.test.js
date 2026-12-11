import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataService, DEFAULT_PAYOUT_CONFIG } from '../dataService.js';
import { createAdminToken as apiCreateToken } from '../api/_auth.js';
import { createAdminToken as cfCreateToken } from '../functions/api/_auth.js';
import * as apiOrderActionMod from '../api/order-action.js';
import * as cfOrderActionMod from '../functions/api/order-action.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function makeStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(String(k)),
    clear: () => map.clear()
  };
}

function makeMockNodeRes() {
  return {
    headers: {},
    statusCode: 200,
    data: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(d) { this.data = d; return this; },
    end() { return this; }
  };
}

test('LOW-EGRESS RIDER PAYOUT, PERSISTENT PAYOUT CONFIG & CANONICAL MANIFEST FIXES SUITE', async (t) => {
  await t.test('1. All secondary portal manifests and pwaInstallService use canonical non-307 routes', () => {
    const expected = [
      ['public/manifest-admin.json', '/admin'],
      ['public/manifest-delivery.json', '/delivery'],
      ['public/manifest-owner.json', '/owner'],
      ['public/manifest-corner.json', '/corner']
    ];
    for (const [relPath, canonicalRoute] of expected) {
      const mf = JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
      assert.equal(mf.start_url, canonicalRoute, `${relPath} start_url must avoid .html 307 redirects`);
      assert.equal(mf.scope, canonicalRoute, `${relPath} scope must match canonical route`);
    }
    const pwaInstallSrc = fs.readFileSync(path.join(ROOT, 'pwaInstallService.js'), 'utf8');
    assert.match(pwaInstallSrc, /startUrl:\s*'\/admin'/);
    assert.match(pwaInstallSrc, /startUrl:\s*'\/delivery'/);
    assert.match(pwaInstallSrc, /startUrl:\s*'\/owner'/);
  });

  await t.test('2. Dual-API sync_orders mode:recent includes rider >52h unpaid order (#QB-2367) and computes ₹61.50 without 500-row dump', async () => {
    const prevSecret = process.env.SESSION_SECRET;
    const prevUrl = process.env.SUPABASE_URL;
    const prevViteUrl = process.env.VITE_SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevAltKey = process.env.SUPABASE_SERVICE_KEY;
    const prevFetch = globalThis.fetch;
    const prevWindow = globalThis.window;
    const prevSS = globalThis.sessionStorage;
    const prevLS = globalThis.localStorage;
    const prevPortal = dataService.portalType;
    const prevHasHist = dataService._hasLoadedFullOrderHistory;
    const prevHasUnsettled = dataService._hasLoadedUnsettledSettlements;
    const prevLastSync = dataService._lastOrdersSyncTime;
    const prevLastVer = dataService._lastOrdersSyncVersion;
    const prevIsAuth = dataService.isStaffAuthorized;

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
      const ls = makeStorageMock();
      const ss = makeStorageMock();
      globalThis.localStorage = ls;
      globalThis.sessionStorage = ss;
      globalThis.window = {
        location: { origin: 'https://saveraparadise.foodbliz.in', hostname: 'saveraparadise.foodbliz.in' },
        sessionStorage: ss,
        localStorage: ls
      };

      const now = Date.now();
      const sixtyHoursAgo = now - 60 * 60 * 60 * 1000;
      const twelveHoursAgo = now - 12 * 60 * 60 * 1000;
      const eightyHoursAgo = now - 80 * 60 * 60 * 1000;
      const paidBeforeCutoff = now - 70 * 60 * 60 * 1000;

      const simulateRiders = [
        { pin: '2233', name: 'Zaid Khan', status: 'online', payout_paid_at: paidBeforeCutoff, cash_settled_at: paidBeforeCutoff },
        { pin: '4422', name: 'Tanveer', status: 'online', payout_paid_at: paidBeforeCutoff, cash_settled_at: paidBeforeCutoff }
      ];
      const simulateOrders = [
        {
          id: '#QB-5622',
          status: 'delivered',
          created_at: twelveHoursAgo,
          delivered_at: twelveHoursAgo + 900000,
          assigned_rider_pin: '2233',
          payment_method: 'online',
          is_paid_online: true,
          total: '₹280',
          address_details: { distanceKm: 1.15 }
        },
        {
          id: '#QB-2367',
          status: 'undelivered',
          created_at: sixtyHoursAgo,
          delivered_at: null,
          assigned_rider_pin: '2233',
          payment_method: 'cod',
          is_paid_online: false,
          total: '₹320',
          address_details: { distanceKm: 2.0, undeliveredAt: sixtyHoursAgo + 1200000 }
        },
        {
          id: '#QB-OLD-SETTLED',
          status: 'delivered',
          created_at: eightyHoursAgo,
          delivered_at: eightyHoursAgo + 600000,
          assigned_rider_pin: '2233',
          payment_method: 'cod',
          is_paid_online: false,
          total: '₹150',
          address_details: { distanceKm: 1.0 }
        },
        {
          id: '#QB-OTHER-UNPAID',
          status: 'undelivered',
          created_at: sixtyHoursAgo,
          assigned_rider_pin: '4422',
          payment_method: 'cod',
          total: '₹200',
          address_details: { distanceKm: 1.0, undeliveredAt: sixtyHoursAgo + 600000 }
        }
      ];

      // Node & CF Dual-API check for Rider mode: 'recent'
      const nodeRiderToken = apiCreateToken(undefined, 'rider', { riderPin: '2233' });
      const nodeRes = makeMockNodeRes();
      await apiOrderActionMod.default({
        method: 'POST',
        headers: { authorization: `Bearer ${nodeRiderToken}` },
        body: { action: 'sync_orders', mode: 'recent', limit: 100, simulateOrders, simulateRiders }
      }, nodeRes);
      assert.equal(nodeRes.statusCode, 200);
      assert.equal(nodeRes.data.mode, 'recent');
      assert.equal(nodeRes.data.unsettledBackfilled, true);
      assert.deepEqual(
        nodeRes.data.orders.map(o => o.id).sort(),
        ['#QB-2367', '#QB-5622']
      );

      const cfRiderToken = cfCreateToken(undefined, 'rider', mockEnv, { riderPin: '2233' });
      const cfRes = await cfOrderActionMod.onRequest({
        request: new Request('https://saveraparadise.com/api/order-action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfRiderToken}` },
          body: JSON.stringify({ action: 'sync_orders', mode: 'recent', limit: 100, simulateOrders, simulateRiders })
        }),
        env: mockEnv
      });
      const cfJson = await cfRes.json();
      assert.equal(cfRes.status, 200);
      assert.equal(cfJson.mode, 'recent');
      assert.equal(cfJson.unsettledBackfilled, true);
      assert.deepEqual(cfJson.orders.map(o => o.id).sort(), ['#QB-2367', '#QB-5622']);

      // Owner compact includeUnsettled in mode: 'recent' includes both riders' unpaid >52h orders without mode: 'history'
      const cfOwnerToken = cfCreateToken(undefined, 'owner', mockEnv);
      const cfOwnerRes = await cfOrderActionMod.onRequest({
        request: new Request('https://saveraparadise.com/api/order-action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfOwnerToken}` },
          body: JSON.stringify({ action: 'sync_orders', mode: 'recent', includeUnsettled: true, limit: 100, simulateOrders, simulateRiders })
        }),
        env: mockEnv
      });
      const cfOwnerJson = await cfOwnerRes.json();
      assert.equal(cfOwnerRes.status, 200);
      assert.equal(cfOwnerJson.unsettledBackfilled, true);
      assert.deepEqual(
        cfOwnerJson.orders.map(o => o.id).sort(),
        ['#QB-2367', '#QB-5622', '#QB-OTHER-UNPAID']
      );

      // End-to-end dataService calculation: ₹31.50 (1.15km @ ₹30 base + ₹10/km) + ₹30.00 (undelivered custom) = ₹61.50
      dataService.portalType = 'delivery';
      dataService._hasLoadedFullOrderHistory = false;
      dataService._hasLoadedUnsettledSettlements = false;
      dataService._lastOrdersSyncTime = 0;
      dataService._lastOrdersSyncVersion = null;
      dataService.isStaffAuthorized = () => true;
      ss.setItem('quickbite_rider_token', cfRiderToken);

      dataService.saveRiders([
        { pin: '2233', name: 'Zaid Khan', status: 'online', payoutPaidAt: paidBeforeCutoff, cashSettledAt: paidBeforeCutoff }
      ]);
      dataService.setActiveRiderPin('2233');
      dataService.savePayoutConfig({
        activeMethod: 'tiered_standard',
        tieredStandard: { basePay: 30, baseKm: 1.0, extraKmRate: 10 },
        undeliveredCompensation: { mode: 'custom', customAmount: 30 }
      });

      const recordedRequests = [];
      globalThis.fetch = async (url, init) => {
        if (String(url).includes('/api/order-action')) {
          const payload = JSON.parse(init.body);
          recordedRequests.push(payload);
          const handlerRes = await cfOrderActionMod.onRequest({
            request: new Request('https://saveraparadise.com/api/order-action', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfRiderToken}` },
              body: JSON.stringify({ ...payload, simulateOrders, simulateRiders })
            }),
            env: mockEnv
          });
          return handlerRes;
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      };

      await dataService.syncOrdersFromSupabase(true);
      assert.equal(recordedRequests.length, 1);
      assert.equal(recordedRequests[0].mode, 'recent', 'Rider startup sync must use compact mode: recent');
      assert.equal(recordedRequests[0].limit, 100, 'Rider startup sync must NOT trigger a 500-row dump');
      assert.equal(dataService._hasLoadedFullOrderHistory, false, 'Full 500-row history flag must remain false');
      assert.equal(dataService._hasLoadedUnsettledSettlements, true, 'Compact unsettled backfill flag must be set');

      const summary = dataService.getRiderPayoutSummary('2233');
      assert.equal(summary.payoutBalance, 61.5, 'Rider unpaid balance must equal ₹31.50 + ₹30 = ₹61.50');
      assert.equal(summary.deliveredCount, 1);
      assert.equal(summary.undeliveredCount, 1);
    } finally {
      dataService.portalType = prevPortal;
      dataService._hasLoadedFullOrderHistory = prevHasHist;
      dataService._hasLoadedUnsettledSettlements = prevHasUnsettled;
      dataService._lastOrdersSyncTime = prevLastSync;
      dataService._lastOrdersSyncVersion = prevLastVer;
      dataService.isStaffAuthorized = prevIsAuth;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevSS === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = prevSS;
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
      if (prevSecret === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prevSecret;
      if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
      if (prevViteUrl !== undefined) process.env.VITE_SUPABASE_URL = prevViteUrl;
      if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
      if (prevAltKey !== undefined) process.env.SUPABASE_SERVICE_KEY = prevAltKey;
    }
  });

  await t.test('3. Cached live payoutConfig survives transient 500, network failure, empty {}, and partial settings updates', async () => {
    const prevFetch = globalThis.fetch;
    const prevWindow = globalThis.window;
    const prevLS = globalThis.localStorage;
    const prevSS = globalThis.sessionStorage;
    const prevLastSettingsAt = dataService._lastSettingsSyncTime;
    const prevCachedLive = dataService._cachedLivePayoutConfig;

    try {
      const ls = makeStorageMock();
      const ss = makeStorageMock();
      globalThis.localStorage = ls;
      globalThis.sessionStorage = ss;
      globalThis.window = {
        location: { origin: 'https://saveraparadise.foodbliz.in', hostname: 'saveraparadise.foodbliz.in' },
        localStorage: ls,
        sessionStorage: ss
      };
      dataService._lastSettingsSyncTime = 0;
      dataService._cachedLivePayoutConfig = null;

      // 1) Initial successful live get_settings response with basePay: 30 and customAmount: 30
      let mode = 'live';
      globalThis.fetch = async (url) => {
        if (!String(url).includes('action=get_settings')) {
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        if (mode === 'live') {
          return new Response(JSON.stringify({
            success: true,
            settings: {
              restaurantName: 'Savera Paradise',
              storeOpen: true,
              payoutConfig: {
                activeMethod: 'tiered_standard',
                tieredStandard: { basePay: 30, baseKm: 1.0, extraKmRate: 10 },
                undeliveredCompensation: { mode: 'custom', customAmount: 30 }
              }
            }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (mode === '500') {
          return new Response('Internal Server Error', { status: 500 });
        }
        if (mode === 'network_error') {
          throw new Error('Network unreachable');
        }
        if (mode === 'partial_missing') {
          return new Response(JSON.stringify({
            success: true,
            settings: { restaurantName: 'Savera Paradise', storeOpen: false }
          }), { status: 200 });
        }
        if (mode === 'empty_payout') {
          return new Response(JSON.stringify({
            success: true,
            settings: { restaurantName: 'Savera Paradise', storeOpen: true, payoutConfig: {} }
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ success: false }), { status: 502 });
      };

      await dataService.syncSettingsFromSupabase(true);
      let cfg = dataService.getPayoutConfig();
      assert.equal(cfg.tieredStandard.basePay, 30);
      assert.equal(cfg.undeliveredCompensation.mode, 'custom');
      assert.equal(cfg.undeliveredCompensation.customAmount, 30);

      for (const transientMode of ['500', 'network_error', 'partial_missing', 'empty_payout']) {
        mode = transientMode;
        await dataService.syncSettingsFromSupabase(true);
        cfg = dataService.getPayoutConfig();
        assert.equal(
          cfg.tieredStandard.basePay,
          30,
          `basePay=30 must not reset to DEFAULT_PAYOUT_CONFIG (${DEFAULT_PAYOUT_CONFIG.tieredStandard.basePay}) after ${transientMode}`
        );
        assert.equal(cfg.undeliveredCompensation.mode, 'custom', `undelivered mode must remain 'custom' after ${transientMode}`);
        assert.equal(cfg.undeliveredCompensation.customAmount, 30, `customAmount=30 must survive ${transientMode}`);
      }

      // 2) Partial saveSettings mutation without payoutConfig also preserves cached live payoutConfig
      dataService.saveSettings({ storeOpen: true });
      cfg = dataService.getPayoutConfig();
      assert.equal(cfg.tieredStandard.basePay, 30);
      assert.equal(cfg.undeliveredCompensation.mode, 'custom');
      assert.equal(cfg.undeliveredCompensation.customAmount, 30);

      // 3) Even if SETTINGS storage key loses .payoutConfig during partial cache eviction, cached config survives
      const rawSettings = JSON.parse(ls.getItem('quickbite_settings'));
      delete rawSettings.payoutConfig;
      ls.setItem('quickbite_settings', JSON.stringify(rawSettings));
      cfg = dataService.getPayoutConfig();
      assert.equal(cfg.tieredStandard.basePay, 30);
      assert.equal(cfg.undeliveredCompensation.customAmount, 30);
    } finally {
      dataService._lastSettingsSyncTime = prevLastSettingsAt;
      dataService._cachedLivePayoutConfig = prevCachedLive;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
      if (prevSS === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = prevSS;
    }
  });

  await t.test('4. On-Break riders still sync unpaid balance on unlock/restore & wait before initial balance render while keeping heartbeat silent', async () => {
    const deliverySrc = fs.readFileSync(path.join(ROOT, 'delivery.js'), 'utf8');
    const ownerSrc = fs.readFileSync(path.join(ROOT, 'owner.js'), 'utf8');
    const dataServiceSrc = fs.readFileSync(path.join(ROOT, 'dataService.js'), 'utf8');

    // A. PIN unlock & session restore wait for orders+settings+riders BEFORE rendering final balance (even when On Break)
    const onSuccessSlice = deliverySrc.slice(
      deliverySrc.indexOf('onSuccess: async (pin)'),
      deliverySrc.indexOf('async function checkRiderSession()')
    );
    const checkSessionSlice = deliverySrc.slice(
      deliverySrc.indexOf('async function checkRiderSession()'),
      deliverySrc.indexOf('function updateRiderProfileHeader()')
    );

    for (const [label, slice] of [['onSuccess', onSuccessSlice], ['checkRiderSession', checkSessionSlice]]) {
      assert.match(slice, /isInitialRiderBalanceSyncing\s*=\s*isOnline/, `${label} must gate initial balance UI while startup sync runs`);
      assert.doesNotMatch(
        slice.slice(slice.indexOf('Promise.allSettled(['), slice.indexOf('.finally(() => {')),
        /if\s*\(\s*!dataService\.isRiderOnBreakIdle\(\)\s*\)\s*\{[\s\S]*syncOrdersFromSupabase/,
        `${label} must still sync unpaid balance even when rider is On Break`
      );
      assert.match(slice, /syncOrdersFromSupabase\(true,\s*\{\s*bypassUnsettledCache:\s*true\s*\}\)/, `${label} must bypass stale unsettled cache on unlock/restore`);
      assert.match(slice, /syncSettingsFromSupabase\(true\)/, `${label} must await live payoutConfig settings`);
      assert.match(slice, /syncRidersFromSupabase\(true\)/, `${label} must await live rider settlement timestamps`);
      assert.match(slice, /\.finally\(\(\)\s*=>\s*\{\s*isInitialRiderBalanceSyncing\s*=\s*false;/, `${label} must clear balance placeholder only after sync finishes`);
    }

    assert.match(deliverySrc, /function updateRiderEarningsUI\(currentRider\)\s*\{\s*if\s*\(isInitialRiderBalanceSyncing\)/, 'updateRiderEarningsUI must avoid flashing partial ₹31.50 balance during startup sync');
    assert.match(deliverySrc, /syncUnsettledSettlementOrders\(true,\s*\{\s*bypassCache:\s*true\s*\}\)/, 'delivery.js must use compact syncUnsettledSettlementOrders instead of 500-row dumps');

    // B. owner.js reserves loadOrderHistory (500 rows) for Reports/Analytics and uses compact unsettled sync on unlock/Fleet/Cash/Payouts
    assert.match(ownerSrc, /async function ensureOwnerSettlementOrdersLoaded\(/);
    assert.match(ownerSrc, /viewId\s*===\s*'view-reports'\)\s*\{\s*ensureOwnerHistoricalOrdersLoaded\(\)/);
    assert.match(ownerSrc, /else if\s*\(\s*viewId\s*===\s*'view-fleet'\s*\|\|\s*viewId\s*===\s*'view-cash'\s*\|\|\s*viewId\s*===\s*'view-payouts'\s*\)\s*\{\s*ensureOwnerSettlementOrdersLoaded\(\)/);

    // C. Continuous heartbeat in dataService.js still stays completely silent when rider is On Break and uses syncUnsettledSettlementOrders when active
    assert.match(dataServiceSrc, /startLiveHeartbeat\(\)[\s\S]*?if\s*\(this\.isRiderOnBreakIdle\(\)\)[\s\S]*?return;/);
    assert.match(dataServiceSrc, /await this\.syncUnsettledSettlementOrders\(true\)\.catch/);

    // D. Runtime check: while rider is On Break, explicit settlement sync succeeds while heartbeat makes 0 calls
    const prevFetch = globalThis.fetch;
    const prevWindow = globalThis.window;
    const prevSS = globalThis.sessionStorage;
    const prevLS = globalThis.localStorage;
    const prevPortal = dataService.portalType;
    const prevIsAuth = dataService.isStaffAuthorized;
    const prevHasUnsettled = dataService._hasLoadedUnsettledSettlements;

    try {
      const ls = makeStorageMock();
      const ss = makeStorageMock();
      globalThis.localStorage = ls;
      globalThis.sessionStorage = ss;
      globalThis.window = {
        location: { origin: 'https://saveraparadise.foodbliz.in', hostname: 'saveraparadise.foodbliz.in' },
        localStorage: ls,
        sessionStorage: ss
      };
      dataService.portalType = 'delivery';
      dataService.isStaffAuthorized = () => true;
      dataService._hasLoadedUnsettledSettlements = false;
      dataService.saveRiders([{ id: 'rider-2233', pin: '2233', name: 'Zaid Khan', status: 'offline', payoutPaidAt: null }]);
      dataService.setActiveRiderPin('2233');
      ls.setItem('quickbite_rider_duty_on', 'false');
      ss.setItem('quickbite_rider_token', 'test-rider-token');

      assert.equal(dataService.isRiderOnBreakIdle(), true);

      const syncCalls = [];
      globalThis.fetch = async (url, init) => {
        if (String(url).includes('/api/order-action')) {
          const payload = JSON.parse(init.body);
          syncCalls.push(payload);
          return new Response(JSON.stringify({
            success: true,
            mode: 'recent',
            unsettledBackfilled: true,
            version: '1_u:1',
            cutoffMs: Date.now() - 52 * 60 * 60 * 1000,
            orders: [{
              id: '#QB-2367',
              status: 'undelivered',
              created_at: Date.now() - 60 * 60 * 60 * 1000,
              assigned_rider_pin: '2233',
              payment_method: 'cod',
              total: '₹300',
              address_details: { distanceKm: 2, undeliveredAt: Date.now() - 59 * 60 * 60 * 1000 }
            }]
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      };

      await dataService.syncUnsettledSettlementOrders(true, { bypassCache: true });
      assert.equal(syncCalls.length, 1);
      assert.equal(syncCalls[0].action, 'sync_orders');
      assert.equal(syncCalls[0].mode, 'recent');
      assert.equal(syncCalls[0].bypassUnsettledCache, true);
      assert.equal(dataService.getOrders().some(o => o.id === '#QB-2367'), true);
    } finally {
      dataService.portalType = prevPortal;
      dataService.isStaffAuthorized = prevIsAuth;
      dataService._hasLoadedUnsettledSettlements = prevHasUnsettled;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevSS === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = prevSS;
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
    }
  });
});
