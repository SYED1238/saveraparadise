import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS, DEFAULT_PAYOUT_CONFIG, dataService } from '../dataService.js';
import { createAdminToken } from '../api/_auth.js';
import { createAdminToken as createCloudflareAdminToken } from '../functions/api/_auth.js';
import nodeAdminStoreHandler from '../api/admin-store.js';
import { onRequest as cfAdminStoreHandler } from '../functions/api/admin-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function makeStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(String(k)),
    clear: () => map.clear(),
    key: (i) => Array.from(map.keys())[i] ?? null,
    get length() { return map.size; }
  };
}

function createMockReqRes({ method = 'POST', headers = {}, body = null, url = '/api/admin-store', query = {} } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};
  const req = { method, url, query, headers: { ...headers }, body };
  const res = {
    status(code) { statusCode = code; return this; },
    setHeader(k, v) { responseHeaders[k] = v; return this; },
    json(d) { responseData = d; return this; },
    end() { return this; },
    get statusCode() { return statusCode; },
    get responseData() { return responseData; },
    get responseHeaders() { return responseHeaders; }
  };
  return { req, res };
}

test('STORE SETTINGS MERGE-ONLY SAVE, FRESHNESS GUARD & PRE-SYNC LOCK SUITE', async (t) => {
  await t.test('1. Dual-API save_settings (patch) for Delivery Radius & Rush Pause preserves live payoutConfig, undeliveredCompensation, opening hours & cornerDistanceConfigs', async () => {
    const prevEnv = {
      SESSION_SECRET: process.env.SESSION_SECRET,
      SUPABASE_URL: process.env.SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
    };
    const prevFetch = globalThis.fetch;

    process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_key_9988';
    process.env.SUPABASE_URL = 'https://mock-settings-sb.local';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key-settings';
    const mockEnv = {
      SESSION_SECRET: process.env.SESSION_SECRET,
      SUPABASE_URL: process.env.SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
    };

    const initialLiveSettings = {
      storeOpen: true,
      openTime: '9:30 AM',
      closeTime: '11:45 PM',
      statusNotice: 'Open Now: 9:30 AM – 11:45 PM • Custom Schedule',
      deliveryRadiusKm: 8,
      deliveryBaseRadiusKm: 4,
      deliveryExtraPerKmFee: 12,
      codDistanceLimitEnabled: true,
      codMaxDistanceKm: 5,
      deliveryFeeStandard: 55,
      freeDeliveryEnabled: true,
      freeDeliveryThreshold: 399,
      mainCornerImage: '/api/r2-image?key=corners%2Fcustom-main.png',
      cornerPrepTimes: { 'fast-food': { minMins: 20, maxMins: 30 } },
      cornerDistanceConfigs: {
        'fast-food': {
          customDeliveryRulesEnabled: true,
          deliveryBaseRadiusKm: 2,
          deliveryMaxRadiusKm: 6,
          deliveryExtraPerKmFee: 10,
          codDistanceLimitEnabled: true,
          codMaxDistanceKm: 4
        }
      },
      kmPayoutRate: 22,
      payoutConfig: {
        activeMethod: 'tiered_milestone',
        tieredStandard: { basePay: 35, baseKm: 2, extraKmRate: 14 },
        tieredMilestone: { basePay: 35, baseKm: 2, extraKmRate: 14, milestoneOrders: 8, surgeExtraKmRate: 22 },
        flatLinear: { ratePerKm: 22 },
        undeliveredCompensation: { mode: 'custom', customAmount: 35 },
        minCashfreeUpiPayout: 750,
        upiPayoutMode: 'cashfree_api'
      }
    };

    let liveDbSettings = structuredClone(initialLiveSettings);

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      if (u.includes('/rest/v1/store_settings')) {
        if (method === 'GET') {
          const isSingle = String(init.headers?.accept || init.headers?.Accept || '').includes('vnd.pgrst.object');
          const row = { id: 'restaurant_config', settings: liveDbSettings };
          return new Response(JSON.stringify(isSingle ? row : [row]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
          const parsed = JSON.parse(String(init.body || '[]'));
          const first = Array.isArray(parsed) ? parsed[0] : parsed;
          liveDbSettings = structuredClone(first.settings);
          return new Response(JSON.stringify(parsed), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    try {
      const nodeAdminToken = createAdminToken('admin');
      const cfAdminToken = createCloudflareAdminToken(3600000, 'admin', mockEnv);
      const cfOwnerToken = createCloudflareAdminToken(3600000, 'owner', mockEnv);

      // 1a. Node API: Kitchen Admin patches Delivery Radius only
      const { req: radiusReq, res: radiusRes } = createMockReqRes({
        headers: { authorization: `Bearer ${nodeAdminToken}` },
        body: {
          action: 'save_settings',
          patch: {
            deliveryRadiusKm: 12,
            deliveryBaseRadiusKm: 5,
            deliveryExtraPerKmFee: 18,
            codDistanceLimitEnabled: false,
            codMaxDistanceKm: 6
          }
        }
      });
      await nodeAdminStoreHandler(radiusReq, radiusRes);
      assert.equal(radiusRes.statusCode, 200);
      assert.equal(liveDbSettings.deliveryRadiusKm, 12);
      assert.equal(liveDbSettings.deliveryBaseRadiusKm, 5);
      assert.equal(liveDbSettings.openTime, '9:30 AM');
      assert.equal(liveDbSettings.closeTime, '11:45 PM');
      assert.equal(liveDbSettings.statusNotice, initialLiveSettings.statusNotice);
      assert.deepEqual(liveDbSettings.cornerDistanceConfigs, initialLiveSettings.cornerDistanceConfigs);
      assert.deepEqual(liveDbSettings.cornerPrepTimes, initialLiveSettings.cornerPrepTimes);
      assert.equal(liveDbSettings.mainCornerImage, initialLiveSettings.mainCornerImage);
      assert.deepEqual(liveDbSettings.payoutConfig, initialLiveSettings.payoutConfig);
      assert.deepEqual(liveDbSettings.payoutConfig.undeliveredCompensation, { mode: 'custom', customAmount: 35 });

      // 1b. Cloudflare API: Kitchen Admin patches Rush Pause only
      const pauseUntil = Date.now() + 25 * 60 * 1000;
      const cfRushRes = await cfAdminStoreHandler({
        request: new Request('https://saveraparadise.com/api/admin-store', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfAdminToken}` },
          body: JSON.stringify({
            action: 'save_settings',
            patch: {
              isRushPaused: true,
              pauseMinutes: 25,
              pauseUntil,
              pauseReason: 'Festival dinner rush'
            }
          })
        }),
        env: mockEnv
      });
      assert.equal(cfRushRes.status, 200);
      assert.equal(liveDbSettings.isRushPaused, true);
      assert.equal(liveDbSettings.pauseMinutes, 25);
      assert.equal(liveDbSettings.deliveryRadiusKm, 12);
      assert.equal(liveDbSettings.openTime, '9:30 AM');
      assert.deepEqual(liveDbSettings.cornerDistanceConfigs, initialLiveSettings.cornerDistanceConfigs);
      assert.deepEqual(liveDbSettings.payoutConfig, initialLiveSettings.payoutConfig);
      assert.deepEqual(liveDbSettings.payoutConfig.undeliveredCompensation, { mode: 'custom', customAmount: 35 });

      // 1c. Owner patches only payoutConfig.undeliveredCompensation.mode -> sibling fields survive via deep-merge
      const cfSubPatchRes = await cfAdminStoreHandler({
        request: new Request('https://saveraparadise.com/api/admin-store', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfOwnerToken}` },
          body: JSON.stringify({
            action: 'save_settings',
            patch: {
              payoutConfig: {
                undeliveredCompensation: { mode: 'full' }
              }
            }
          })
        }),
        env: mockEnv
      });
      assert.equal(cfSubPatchRes.status, 200);
      assert.equal(liveDbSettings.payoutConfig.undeliveredCompensation.mode, 'full');
      assert.equal(liveDbSettings.payoutConfig.undeliveredCompensation.customAmount, 35, 'deep-merge must preserve customAmount');
      assert.deepEqual(liveDbSettings.payoutConfig.tieredStandard, initialLiveSettings.payoutConfig.tieredStandard, 'deep-merge must preserve tieredStandard');
      assert.equal(liveDbSettings.payoutConfig.minCashfreeUpiPayout, 750, 'deep-merge must preserve minCashfreeUpiPayout');

      // 1d. Legacy body.settings freshness guard: stale DEFAULT_SETTINGS + DEFAULT_PAYOUT_CONFIG blob without allowOverwriteDefaults
      //     must NOT overwrite customized live payoutConfig or delivery rules!
      const cfStaleLegacyRes = await cfAdminStoreHandler({
        request: new Request('https://saveraparadise.com/api/admin-store', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfOwnerToken}` },
          body: JSON.stringify({
            action: 'save_settings',
            settings: {
              ...DEFAULT_SETTINGS,
              payoutConfig: DEFAULT_PAYOUT_CONFIG,
              kmPayoutRate: 30,
              storeOpen: false,
              undefinedTestField: undefined
            }
          })
        }),
        env: mockEnv
      });
      assert.equal(cfStaleLegacyRes.status, 200);
      assert.equal(liveDbSettings.storeOpen, false, 'explicit non-default toggle in legacy payload still applies');
      assert.equal(liveDbSettings.deliveryRadiusKm, 12, 'stale default deliveryRadiusKm=7 must not overwrite customized 12km');
      assert.equal(liveDbSettings.deliveryFeeStandard, 55, 'stale default deliveryFeeStandard=40 must not overwrite customized 55');
      assert.equal(liveDbSettings.freeDeliveryThreshold, 399, 'stale default threshold=250 must not overwrite customized 399');
      assert.equal(liveDbSettings.openTime, '9:30 AM', 'stale default openTime must not overwrite customized 9:30 AM');
      assert.equal(liveDbSettings.payoutConfig.tieredStandard.basePay, 35, 'stale default payoutConfig must not overwrite customized basePay=35');
      assert.equal(liveDbSettings.payoutConfig.minCashfreeUpiPayout, 750, 'stale default payoutConfig must not overwrite minCashfreeUpiPayout');
    } finally {
      globalThis.fetch = prevFetch;
      if (prevEnv.SESSION_SECRET === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prevEnv.SESSION_SECRET;
      if (prevEnv.SUPABASE_URL === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = prevEnv.SUPABASE_URL;
      if (prevEnv.SUPABASE_SERVICE_ROLE_KEY === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = prevEnv.SUPABASE_SERVICE_ROLE_KEY;
    }
  });

  await t.test('2. Fresh/uninitialized client (_hasSyncedLiveSettings === false) cannot overwrite live settings when get_settings fails', async () => {
    const prevFetch = globalThis.fetch;
    const prevWindow = globalThis.window;
    const prevLS = globalThis.localStorage;
    const prevSS = globalThis.sessionStorage;
    const prevPortal = dataService.portalType;
    const prevHasSynced = dataService._hasSyncedLiveSettings;
    const prevLastSync = dataService._lastSettingsSyncTime;
    const prevCachedLivePayout = dataService._cachedLivePayoutConfig;
    const prevIsAuth = dataService.isStaffAuthorized;

    const ls = makeStorageMock();
    const ss = makeStorageMock();
    const ownerToken = createAdminToken('owner');
    ss.setItem('quickbite_owner_token', ownerToken);
    ss.setItem('quickbite_admin_token', ownerToken);

    globalThis.localStorage = ls;
    globalThis.sessionStorage = ss;
    globalThis.window = {
      location: { origin: 'https://saveraparadise.foodbliz.in', pathname: '/owner.html' },
      localStorage: ls,
      sessionStorage: ss,
      dispatchEvent: () => true
    };
    dataService.portalType = 'owner';
    dataService.isStaffAuthorized = () => true;
    dataService._hasSyncedLiveSettings = false;
    dataService._lastSettingsSyncTime = 0;
    dataService._cachedLivePayoutConfig = null;

    let getSettingsMode = 'fail_500';
    const saveSettingsPosts = [];
    const liveServerSettings = {
      storeOpen: true,
      openTime: '10:00 AM',
      closeTime: '11:30 PM',
      deliveryRadiusKm: 11,
      deliveryBaseRadiusKm: 4,
      deliveryExtraPerKmFee: 15,
      payoutConfig: {
        activeMethod: 'tiered_standard',
        tieredStandard: { basePay: 35, baseKm: 2, extraKmRate: 15 },
        undeliveredCompensation: { mode: 'full', customAmount: 30 },
        minCashfreeUpiPayout: 800,
        upiPayoutMode: 'cashfree_api'
      }
    };

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('action=get_settings')) {
        if (getSettingsMode === 'fail_500') {
          return new Response('Service Unavailable', { status: 500 });
        }
        if (getSettingsMode === 'empty_200') {
          return new Response(JSON.stringify({ success: true, settings: {} }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ success: true, settings: liveServerSettings }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (u.includes('/api/admin-store') && String(init.method || 'GET').toUpperCase() === 'POST') {
        const body = JSON.parse(String(init.body || '{}'));
        if (body.action === 'save_settings') {
          saveSettingsPosts.push(body);
          const merged = { ...liveServerSettings, ...(body.patch || body.settings || {}) };
          return new Response(JSON.stringify({ success: true, settings: merged }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      // 2a. When get_settings fails with 500, _hasSyncedLiveSettings remains false and ALL save attempts abort
      for (const mode of ['fail_500', 'empty_200']) {
        getSettingsMode = mode;
        const patchRes = await dataService.patchSettings({ deliveryRadiusKm: 7 });
        assert.equal(dataService._hasSyncedLiveSettings, false, `_hasSyncedLiveSettings must remain false on ${mode}`);
        assert.equal(patchRes._syncedToCloud, false);
        assert.equal(patchRes._preSyncBlocked, true);
        assert.equal(patchRes._error, 'Loading latest store settings — please try saving again');
        assert.equal(saveSettingsPosts.length, 0, `patchSettings must not POST save_settings when ${mode}`);

        const rushRes = await dataService.setRushPause(20, 'Test rush');
        assert.equal(rushRes._syncedToCloud, false);
        assert.equal(rushRes._preSyncBlocked, true);
        assert.equal(saveSettingsPosts.length, 0, `setRushPause must not POST save_settings when ${mode}`);

        const saveRes = await dataService.saveSettings({ ...DEFAULT_SETTINGS, deliveryRadiusKm: 7 });
        assert.equal(saveRes._syncedToCloud, false);
        assert.equal(saveRes._preSyncBlocked, true);
        assert.equal(saveSettingsPosts.length, 0, `saveSettings must not POST save_settings when ${mode}`);

        const payoutRes = await dataService.savePayoutConfig(DEFAULT_PAYOUT_CONFIG);
        assert.equal(payoutRes._syncedToCloud, false);
        assert.equal(payoutRes._preSyncBlocked, true);
        assert.equal(saveSettingsPosts.length, 0, `savePayoutConfig must not POST save_settings when ${mode}`);
      }

      // 2b. Once get_settings succeeds, _hasSyncedLiveSettings flips to true and card saves send ONLY partial patch
      getSettingsMode = 'live';
      const synced = await dataService.syncSettingsFromSupabase(true);
      assert.ok(synced, 'syncSettingsFromSupabase should succeed with live payload');
      assert.equal(dataService._hasSyncedLiveSettings, true, '_hasSyncedLiveSettings must flip to true on real server response');

      const rushOk = await dataService.setRushPause(15, 'Kitchen busy');
      assert.equal(rushOk._syncedToCloud, true);
      assert.equal(saveSettingsPosts.length, 1);
      assert.ok(saveSettingsPosts[0].patch, 'setRushPause must send body.patch');
      assert.equal(saveSettingsPosts[0].settings, undefined, 'setRushPause must not send legacy full settings blob');
      assert.deepEqual(Object.keys(saveSettingsPosts[0].patch).sort(), ['isRushPaused', 'pauseMinutes', 'pauseReason', 'pauseUntil']);

      // Verify admin.js and owner.js wire ensureLiveSettingsSyncedForSave and abort toast
      const adminJs = fs.readFileSync(path.join(rootDir, 'admin.js'), 'utf8');
      const ownerJs = fs.readFileSync(path.join(rootDir, 'owner.js'), 'utf8');
      assert.match(adminJs, /async function ensureLiveSettingsSyncedForSave\(\)/);
      assert.match(adminJs, /Loading latest store settings — please try saving again/);
      assert.match(ownerJs, /async function ensureLiveSettingsSyncedForSave\(\)/);
      assert.match(ownerJs, /Loading latest store settings — please try saving again/);
    } finally {
      if (typeof dataService.teardownRealtime === 'function') dataService.teardownRealtime();
      dataService.portalType = prevPortal;
      dataService._hasSyncedLiveSettings = prevHasSynced;
      dataService._lastSettingsSyncTime = prevLastSync;
      dataService._cachedLivePayoutConfig = prevCachedLivePayout;
      dataService.isStaffAuthorized = prevIsAuth;
      if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
      if (prevSS === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = prevSS;
    }
  });

  await t.test('3. Transient DB read failure inside Dual-API save_settings returns 503 instead of overwriting restaurant_config', async () => {
    const prevEnv = {
      SESSION_SECRET: process.env.SESSION_SECRET,
      SUPABASE_URL: process.env.SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
    };
    const prevFetch = globalThis.fetch;

    process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_key_9988';
    process.env.SUPABASE_URL = 'https://mock-503-sb.local';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key-503';
    const mockEnv = {
      SESSION_SECRET: process.env.SESSION_SECRET,
      SUPABASE_URL: process.env.SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
    };

    const writeAttempts = [];
    let readFailMode = 'primary_500';
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      if (u.includes('/rest/v1/store_settings')) {
        if (method === 'GET') {
          if (readFailMode === 'primary_500') {
            return new Response(JSON.stringify({ message: 'connection pool timeout' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          if (readFailMode === 'primary_throw') {
            throw new Error('ECONNRESET while reading restaurant_config');
          }
          if (readFailMode === 'fallback_500') {
            if (u.includes('restaurant_config')) {
              return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({ message: 'fallback read failed' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json' }
            });
          }
        }
        if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
          writeAttempts.push(JSON.parse(String(init.body || '[]')));
          return new Response(JSON.stringify([]), { status: 200 });
        }
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };

    try {
      const nodeAdminToken = createAdminToken('admin');
      const cfAdminToken = createCloudflareAdminToken(3600000, 'admin', mockEnv);

      for (const failMode of ['primary_500', 'primary_throw', 'fallback_500']) {
        readFailMode = failMode;

        const { req, res } = createMockReqRes({
          headers: { authorization: `Bearer ${nodeAdminToken}` },
          body: { action: 'save_settings', patch: { deliveryRadiusKm: 10 } }
        });
        await nodeAdminStoreHandler(req, res);
        assert.equal(res.statusCode, 503, `Node save_settings must return 503 on ${failMode}`);
        assert.match(res.responseData?.error || '', /Service Unavailable|Could not load existing store settings/i);

        const cfResp = await cfAdminStoreHandler({
          request: new Request('https://saveraparadise.com/api/admin-store', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfAdminToken}` },
            body: JSON.stringify({ action: 'save_settings', patch: { deliveryRadiusKm: 10 } })
          }),
          env: mockEnv
        });
        assert.equal(cfResp.status, 503, `Cloudflare save_settings must return 503 on ${failMode}`);
        const cfJson = await cfResp.json();
        assert.match(cfJson?.error || '', /Service Unavailable|Could not load existing store settings/i);
      }

      assert.equal(writeAttempts.length, 0, 'store_settings must NEVER be upserted/written when initial DB read fails');
    } finally {
      globalThis.fetch = prevFetch;
      if (prevEnv.SESSION_SECRET === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prevEnv.SESSION_SECRET;
      if (prevEnv.SUPABASE_URL === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = prevEnv.SUPABASE_URL;
      if (prevEnv.SUPABASE_SERVICE_ROLE_KEY === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = prevEnv.SUPABASE_SERVICE_ROLE_KEY;
    }
  });
});
