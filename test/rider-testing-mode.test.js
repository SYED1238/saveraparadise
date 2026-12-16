import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdminToken } from '../api/_auth.js';
import { createAdminToken as createCloudflareAdminToken } from '../functions/api/_auth.js';
import nodeAdminStoreHandler, { invalidateAdminStoreSettingsCache } from '../api/admin-store.js';
import { onRequest as cfAdminStoreHandler } from '../functions/api/admin-store.js';
import nodeOrderActionHandler, { invalidateOrderActionMemoryCache } from '../api/order-action.js';
import { onRequest as cfOrderActionHandler } from '../functions/api/order-action.js';
import { dataService } from '../dataService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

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

function createSupabaseFetchMock({ liveSettings = {}, riders = [], orders = [] } = {}) {
  let dbSettings = structuredClone(liveSettings);
  let dbRiders = structuredClone(riders);
  let dbOrders = structuredClone(orders);

  const jsonOk = (data, status = 200) => new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });

  const mockFetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    const url = new URL(urlStr);
    const method = String(init.method || 'GET').toUpperCase();
    const bodyText = init.body ? String(init.body) : '';
    const pathname = url.pathname;

    if (pathname.endsWith('/rest/v1/store_settings')) {
      if (method === 'GET') {
        const idEq = url.searchParams.get('id');
        if (idEq === 'eq.restaurant_config' || idEq === 'eq.main_settings') {
          return jsonOk(Object.keys(dbSettings).length > 0 ? { settings: dbSettings } : null);
        }
        return jsonOk([{ id: 'restaurant_config', settings: dbSettings }]);
      }
      if (method === 'POST' || method === 'PATCH' || method === 'PUT') {
        const parsed = bodyText ? JSON.parse(bodyText) : [];
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        if (rows[0]?.settings) {
          dbSettings = structuredClone(rows[0].settings);
        }
        return jsonOk(rows.map(r => ({ ...r, settings: dbSettings })));
      }
    }

    if (pathname.endsWith('/rest/v1/riders')) {
      const pinParam = url.searchParams.get('pin');
      const acceptHdr = String(init.headers?.Accept || init.headers?.accept || '');
      const wantsSingle = acceptHdr.includes('application/vnd.pgrst.object') || pinParam?.startsWith('eq.');

      if (method === 'GET') {
        if (pinParam && pinParam.startsWith('eq.')) {
          const targetPin = pinParam.slice(3);
          const found = dbRiders.find(r => String(r.pin) === targetPin) || null;
          if (wantsSingle) {
            return jsonOk(found);
          }
          return jsonOk(found ? [found] : []);
        }
        return jsonOk(dbRiders);
      }

      if (method === 'POST') {
        const parsed = bodyText ? JSON.parse(bodyText) : [];
        const row = Array.isArray(parsed) ? parsed[0] : parsed;
        if (row && row.pin) {
          const idx = dbRiders.findIndex(r => String(r.pin) === String(row.pin));
          if (idx >= 0) dbRiders[idx] = { ...dbRiders[idx], ...row };
          else dbRiders.push(row);
          return jsonOk([row]);
        }
        return jsonOk([]);
      }

      if (method === 'PATCH') {
        const patchObj = bodyText ? JSON.parse(bodyText) : {};
        const targetPin = pinParam?.startsWith('eq.') ? pinParam.slice(3) : null;
        const updated = [];
        dbRiders = dbRiders.map(r => {
          if (!targetPin || String(r.pin) === targetPin) {
            const next = { ...r, ...patchObj };
            updated.push(next);
            return next;
          }
          return r;
        });
        return jsonOk(updated);
      }

      if (method === 'DELETE') {
        const targetPin = pinParam?.startsWith('eq.') ? pinParam.slice(3) : null;
        if (targetPin) {
          dbRiders = dbRiders.filter(r => String(r.pin) !== targetPin);
        }
        return jsonOk([]);
      }
    }

    if (pathname.endsWith('/rest/v1/orders')) {
      if (method === 'PATCH') {
        const patchObj = bodyText ? JSON.parse(bodyText) : {};
        const assignedEq = url.searchParams.get('assigned_rider_pin');
        if (assignedEq && assignedEq.startsWith('eq.')) {
          const targetPin = assignedEq.slice(3);
          dbOrders = dbOrders.map(o => String(o.assigned_rider_pin || '') === targetPin ? { ...o, ...patchObj } : o);
        }
        return jsonOk([]);
      }
      return jsonOk(dbOrders);
    }

    if (pathname.endsWith('/rest/v1/corners')) {
      return jsonOk([]);
    }

    return jsonOk([]);
  };

  return {
    mockFetch,
    getSettings: () => dbSettings,
    getRiders: () => dbRiders
  };
}

test.describe('OWNER FLEET RIDER TESTING MODE SUITE', () => {
  test('1. Dual-API save_settings & get_settings store HMAC (never plaintext PIN), enforce owner-only control, and redact by caller role', async () => {
    const prevEnv = {
      SESSION_SECRET: process.env.SESSION_SECRET,
      SUPABASE_URL: process.env.SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
    };
    const prevFetch = globalThis.fetch;

    process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_key_9988';
    process.env.SUPABASE_URL = 'https://mock-testing-mode-sb.local';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key-tm';
    const mockEnv = {
      SESSION_SECRET: process.env.SESSION_SECRET,
      SUPABASE_URL: process.env.SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
    };

    const riders = [
      { pin: '2233', id: 'rider-2233', name: 'Zaid Khan', status: 'online' },
      { pin: '4422', id: 'rider-4422', name: 'Tanveer Ahmed', status: 'online' },
      { pin: '9911', id: 'rider-9911', name: 'Inactive Rider', status: 'inactive' }
    ];

    const invokeDual = async (runtime, { method = 'POST', queryAction = '', token = null, body = null } = {}) => {
      const url = queryAction ? `/api/admin-store?action=${queryAction}` : '/api/admin-store';
      const headers = {
        'Content-Type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {})
      };
      if (runtime === 'node') {
        const { req, res } = createMockReqRes({
          method,
          url,
          query: queryAction ? { action: queryAction } : {},
          headers,
          body
        });
        await nodeAdminStoreHandler(req, res);
        return { status: res.statusCode, data: res.responseData };
      }
      const cfRes = await cfAdminStoreHandler({
        request: new Request(`https://saveraparadise.com${url}`, {
          method,
          headers,
          ...(body ? { body: JSON.stringify(body) } : {})
        }),
        env: mockEnv,
        waitUntil: () => {}
      });
      return { status: cfRes.status, data: await cfRes.json() };
    };

    try {
      for (const runtime of ['node', 'cf']) {
        invalidateAdminStoreSettingsCache();
        const sbMock = createSupabaseFetchMock({
          liveSettings: { storeOpen: true, deliveryFeeStandard: 40 },
          riders
        });
        globalThis.fetch = sbMock.mockFetch;

        const makeTok = (role, extra = {}) => (
          runtime === 'node'
            ? createAdminToken(undefined, role, extra)
            : createCloudflareAdminToken(undefined, role, mockEnv, extra)
        );
        const ownerToken = makeTok('owner');
        const adminToken = makeTok('admin');
        const zaidToken = makeTok('rider', { riderPin: '2233' });
        const tanveerToken = makeTok('rider', { riderPin: '4422' });

        // A. Enabling without a rider PIN must return 400
        const missingPinRes = await invokeDual(runtime, {
          token: ownerToken,
          body: { action: 'save_settings', patch: { riderTestingModeEnabled: true } }
        });
        assert.equal(missingPinRes.status, 400, `[${runtime}] Must require selected rider PIN`);

        // B. Selecting inactive rider must return 400
        const inactiveRes = await invokeDual(runtime, {
          token: ownerToken,
          body: { action: 'save_settings', patch: { riderTestingModeEnabled: true, riderTestingModePin: '9911' } }
        });
        assert.equal(inactiveRes.status, 400, `[${runtime}] Must reject deactivated rider`);

        // C. Non-owner (admin) cannot turn ON Testing Mode or inject riderTestingModePinHmac
        await invokeDual(runtime, {
          token: adminToken,
          body: {
            action: 'save_settings',
            patch: { storeOpen: true, riderTestingModeEnabled: true, riderTestingModePin: '4422', riderTestingModePinHmac: 'forged' }
          }
        });
        assert.equal(Boolean(sbMock.getSettings().riderTestingModeEnabled), false, `[${runtime}] Admin cannot enable Testing Mode`);
        assert.equal(sbMock.getSettings().riderTestingModePinHmac, undefined, `[${runtime}] Admin cannot set Testing Mode HMAC`);

        // D. Owner enables Testing Mode for Zaid (2233)
        const enableRes = await invokeDual(runtime, {
          token: ownerToken,
          body: { action: 'save_settings', patch: { riderTestingModeEnabled: true, riderTestingModePin: '2233' } }
        });
        assert.equal(enableRes.status, 200);
        assert.equal(enableRes.data.settings.riderTestingModeEnabled, true);
        assert.equal(enableRes.data.settings.riderTestingModePin, '2233');
        assert.equal(enableRes.data.settings.riderTestingModePinHmac, undefined, 'Never return HMAC to client');

        // Verify stored DB row contains ONLY HMAC, zero plaintext PIN
        const persisted = sbMock.getSettings();
        assert.equal(persisted.riderTestingModeEnabled, true);
        assert.equal(typeof persisted.riderTestingModePinHmac, 'string');
        assert.ok(persisted.riderTestingModePinHmac.length > 20);
        assert.equal(persisted.riderTestingModePin, undefined, 'Plaintext rider PIN MUST NOT be stored in store_settings');

        // E. Role-specific projection on get_settings
        const ownerGet = await invokeDual(runtime, { method: 'GET', queryAction: 'get_settings', token: ownerToken });
        assert.equal(ownerGet.data.settings.riderTestingModeEnabled, true);
        assert.equal(ownerGet.data.settings.riderTestingModePin, '2233');
        assert.equal(ownerGet.data.settings.riderTestingModePinHmac, undefined);

        const zaidGet = await invokeDual(runtime, { method: 'GET', queryAction: 'get_settings', token: zaidToken });
        assert.equal(zaidGet.data.settings.riderTestingModeEnabled, true);
        assert.equal(zaidGet.data.settings.riderTestingModeIsMe, true);
        assert.equal(zaidGet.data.settings.riderTestingModePin, undefined, 'Rider response must never include PIN');
        assert.equal(zaidGet.data.settings.riderTestingModePinHmac, undefined);

        const tanveerGet = await invokeDual(runtime, { method: 'GET', queryAction: 'get_settings', token: tanveerToken });
        assert.equal(tanveerGet.data.settings.riderTestingModeEnabled, true);
        assert.equal(tanveerGet.data.settings.riderTestingModeIsMe, false);
        assert.equal(tanveerGet.data.settings.riderTestingModePin, undefined);

        const adminGet = await invokeDual(runtime, { method: 'GET', queryAction: 'get_settings', token: adminToken });
        assert.equal(adminGet.data.settings.riderTestingModeEnabled, true);
        assert.equal(adminGet.data.settings.riderTestingModePin, undefined);
        assert.equal(adminGet.data.settings.riderTestingModeIsMe, undefined);

        const anonGet = await invokeDual(runtime, { method: 'GET', queryAction: 'get_settings', token: null });
        assert.equal(anonGet.data.settings.riderTestingModeEnabled, undefined, 'Anon get_settings must strip testing config');
        assert.equal(anonGet.data.settings.riderTestingModePin, undefined);
        assert.equal(anonGet.data.settings.riderTestingModePinHmac, undefined);

        // F. Renaming test rider's PIN rotates HMAC transparently
        const renameRes = await invokeDual(runtime, {
          token: ownerToken,
          body: {
            action: 'save_rider',
            originalPin: '2233',
            rider: { pin: '2299', name: 'Zaid Khan', status: 'online' }
          }
        });
        assert.equal(renameRes.status, 200);
        const ownerAfterRename = await invokeDual(runtime, { method: 'GET', queryAction: 'get_settings', token: ownerToken });
        assert.equal(ownerAfterRename.data.settings.riderTestingModeEnabled, true);
        assert.equal(ownerAfterRename.data.settings.riderTestingModePin, '2299');

        // G. Deactivating test rider -> inactive auto-disables Testing Mode
        const deactivateRes = await invokeDual(runtime, {
          token: ownerToken,
          body: { action: 'toggle_rider_status', pin: '2299', status: 'inactive' }
        });
        assert.equal(deactivateRes.status, 200);
        assert.equal(sbMock.getSettings().riderTestingModeEnabled, false, `[${runtime}] Deactivating test rider disables Testing Mode`);
        assert.equal(sbMock.getSettings().riderTestingModePinHmac, undefined);

        // H. Re-enable and then delete active test rider -> auto-disables Testing Mode
        await invokeDual(runtime, {
          token: ownerToken,
          body: { action: 'save_rider', rider: { pin: '2299', name: 'Zaid Khan', status: 'online' } }
        });
        await invokeDual(runtime, {
          token: ownerToken,
          body: { action: 'save_settings', patch: { riderTestingModeEnabled: true, riderTestingModePin: '2299' } }
        });
        const delRes = await invokeDual(runtime, {
          token: ownerToken,
          body: { action: 'delete_rider', pin: '2299' }
        });
        assert.equal(delRes.status, 200);
        assert.equal(sbMock.getSettings().riderTestingModeEnabled, false, `[${runtime}] Deleting test rider disables Testing Mode`);
        assert.equal(sbMock.getSettings().riderTestingModePinHmac, undefined);
      }
    } finally {
      globalThis.fetch = prevFetch;
      if (prevEnv.SESSION_SECRET === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevEnv.SESSION_SECRET;
      if (prevEnv.SUPABASE_URL === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevEnv.SUPABASE_URL;
      if (prevEnv.SUPABASE_SERVICE_ROLE_KEY === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevEnv.SUPABASE_SERVICE_ROLE_KEY;
      invalidateAdminStoreSettingsCache();
    }
  });

  test('2. Dual-API order-action hides upcoming orders from other riders on sync_orders & kitchen_poll and blocks assign/claim with 403', async () => {
    const nowIso = new Date().toISOString();
    const simulateOrders = [
      { id: '#QB-701', status: 'ready_for_pickup', customer_name: 'Alice', total: '₹350', created_at: nowIso, assigned_rider_pin: null, pickup_code: '0701', pickup_location_type: 'savera' },
      { id: '#QB-702', status: 'cooking', customer_name: 'Bob', total: '₹220', created_at: nowIso, assigned_rider_pin: null, pickup_code: '0702', pickup_location_type: 'savera' },
      { id: '#QB-703', status: 'pending', customer_name: 'Cara', total: '₹190', created_at: nowIso, assigned_rider_pin: null, pickup_code: '0703', pickup_location_type: 'savera' },
      { id: '#QB-704', status: 'on_the_way', customer_name: 'Dan', total: '₹410', created_at: nowIso, assigned_rider_pin: '4422', pickup_code: '0704', pickup_location_type: 'savera' },
      { id: '#QB-705', status: 'delivered', customer_name: 'Eve', total: '₹280', created_at: nowIso, assigned_rider_pin: '4422', pickup_code: '0705', pickup_location_type: 'savera' }
    ];
    const testingOnForZaid = {
      riderTestingModeEnabled: true,
      riderTestingModePin: '2233'
    };

    for (const runtime of ['node', 'cf']) {
      invalidateOrderActionMemoryCache();
      const makeTok = (role, extra = {}) => (
        runtime === 'node'
          ? createAdminToken(undefined, role, extra)
          : createCloudflareAdminToken(undefined, role, null, extra)
      );
      const zaidToken = makeTok('rider', { riderPin: '2233' });
      const tanveerToken = makeTok('rider', { riderPin: '4422' });
      const adminToken = makeTok('admin');

      const invokeOrderApi = async ({ method = 'POST', queryAction = '', token = null, body = null } = {}) => {
        const url = queryAction ? `/api/order-action?action=${queryAction}` : '/api/order-action';
        const headers = {
          'Content-Type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        };
        if (runtime === 'node') {
          const { req, res } = createMockReqRes({
            method,
            url,
            query: queryAction ? { action: queryAction } : {},
            headers,
            body
          });
          await nodeOrderActionHandler(req, res);
          return { status: res.statusCode, data: res.responseData };
        }
        const cfRes = await cfOrderActionHandler({
          request: new Request(`https://saveraparadise.com${url}`, {
            method,
            headers,
            ...(body ? { body: JSON.stringify(body) } : {})
          }),
          env: {},
          waitUntil: () => {}
        });
        return { status: cfRes.status, data: await cfRes.json() };
      };

      // 1. sync_orders for selected rider (2233): sees all 3 unassigned upcoming parcels (#QB-701..703)
      const zaidSync = await invokeOrderApi({
        token: zaidToken,
        body: { action: 'sync_orders', simulateOrders, simulateStoreSettings: testingOnForZaid }
      });
      assert.equal(zaidSync.status, 200);
      assert.deepEqual(zaidSync.data.testingMode, { enabled: true, isSelectedRider: true });
      assert.deepEqual(zaidSync.data.orders.map(o => o.id), ['#QB-701', '#QB-702', '#QB-703']);

      // 2. sync_orders for other logged-in rider (4422): upcoming orders (#QB-701..703) hidden, ONLY 4422's own active/delivered orders remain!
      const tanveerSync = await invokeOrderApi({
        token: tanveerToken,
        body: { action: 'sync_orders', simulateOrders, simulateStoreSettings: testingOnForZaid }
      });
      assert.equal(tanveerSync.status, 200);
      assert.deepEqual(tanveerSync.data.testingMode, { enabled: true, isSelectedRider: false });
      assert.deepEqual(tanveerSync.data.orders.map(o => o.id), ['#QB-704', '#QB-705']);

      // 3. kitchen_poll (used by browser & Android OrderMonitorService.java)
      const zaidPoll = await invokeOrderApi({
        token: zaidToken,
        body: { action: 'kitchen_poll', simulateOrders, simulateStoreSettings: testingOnForZaid }
      });
      assert.equal(zaidPoll.status, 200);
      assert.ok(Array.isArray(zaidPoll.data) && zaidPoll.data.length === 5);

      const tanveerPoll = await invokeOrderApi({
        token: tanveerToken,
        body: { action: 'kitchen_poll', simulateOrders, simulateStoreSettings: testingOnForZaid }
      });
      assert.equal(tanveerPoll.status, 200);
      assert.deepEqual(tanveerPoll.data, [], `[${runtime}] Blocked rider kitchen_poll must return []`);

      const adminPoll = await invokeOrderApi({
        token: adminToken,
        body: { action: 'kitchen_poll', simulateOrders, simulateStoreSettings: testingOnForZaid }
      });
      assert.equal(adminPoll.status, 200);
      assert.ok(adminPoll.data.length === 5, `[${runtime}] Admin kitchen_poll remains unaffected`);

      // 4. assign_order & claim_order enforcement
      const tanveerAssign = await invokeOrderApi({
        token: tanveerToken,
        body: {
          action: 'assign_order',
          orderId: 'QB-701',
          riderLat: 12.7208891,
          riderLng: 77.2805103,
          simulateOrders: structuredClone(simulateOrders),
          simulateStoreSettings: testingOnForZaid
        }
      });
      assert.equal(tanveerAssign.status, 403);
      assert.equal(tanveerAssign.data.code, 'RIDER_TESTING_MODE_ACTIVE');

      const tanveerClaim = await invokeOrderApi({
        token: tanveerToken,
        body: {
          action: 'claim_order',
          orderId: 'QB-701',
          riderLat: 12.7208891,
          riderLng: 77.2805103,
          simulateOrders: structuredClone(simulateOrders),
          simulateStoreSettings: testingOnForZaid
        }
      });
      assert.equal(tanveerClaim.status, 403);
      assert.equal(tanveerClaim.data.code, 'RIDER_TESTING_MODE_ACTIVE');

      // Already-assigned order (#QB-704 owned by 4422) can still be idempotently confirmed by 4422
      const tanveerOwnClaim = await invokeOrderApi({
        token: tanveerToken,
        body: {
          action: 'claim_order',
          orderId: 'QB-704',
          riderLat: 12.7208891,
          riderLng: 77.2805103,
          simulateOrders: structuredClone(simulateOrders),
          simulateStoreSettings: testingOnForZaid
        }
      });
      assert.equal(tanveerOwnClaim.status, 200);

      // Selected rider (2233) can accept (#assign_order) normally
      const zaidAssign = await invokeOrderApi({
        token: zaidToken,
        body: {
          action: 'assign_order',
          orderId: 'QB-701',
          riderName: 'Zaid Khan',
          riderLat: 12.7208891,
          riderLng: 77.2805103,
          simulateOrders: structuredClone(simulateOrders),
          simulateStoreSettings: testingOnForZaid
        }
      });
      assert.equal(zaidAssign.status, 200);
      assert.equal(zaidAssign.data.order.assigned_rider_pin, '2233');
    }
  });

  test('3. DataService client isolation & UI structure checks', () => {
    const prevStorage = globalThis.localStorage;
    const prevPortalType = dataService.portalType;
    const prevTestingState = dataService._riderTestingModeState;
    const mockStorage = makeStorageMock();
    globalThis.localStorage = mockStorage;

    try {
      dataService.portalType = 'delivery';
      dataService._captureServerTestingModeState({
        riderTestingModeEnabled: true,
        riderTestingModeIsMe: false
      });

      assert.equal(dataService.isRiderBlockedByTestingMode(), true);
      assert.equal(
        dataService.isOrderHiddenByRiderTestingMode({ id: '#QB-900', status: 'ready_for_pickup', assignedRiderPin: null }, '4422'),
        true,
        'Unassigned upcoming order must be hidden from non-selected rider even if cached locally'
      );
      assert.equal(
        dataService.isOrderHiddenByRiderTestingMode({ id: '#QB-901', status: 'on_the_way', assignedRiderPin: '4422' }, '4422'),
        false,
        'Rider own already-assigned delivery remains visible'
      );

      // Switching active rider on the same device must fail-close testing mode state until verified by server
      dataService._captureServerTestingModeState({ riderTestingModeEnabled: true, riderTestingModeIsMe: true });
      dataService.saveSettings({ ...dataService.getSettings(), riderTestingModeEnabled: true });
      dataService.saveOrUpdateRider({ pin: '2233', id: 'rider-2233', name: 'Zaid' });
      dataService.saveOrUpdateRider({ pin: '4422', id: 'rider-4422', name: 'Tanveer' });
      dataService.setActiveRiderPin('2233', { pin: '2233', id: 'rider-2233', name: 'Zaid' });
      dataService._captureServerTestingModeState({ riderTestingModeEnabled: true, riderTestingModeIsMe: true });
      assert.equal(dataService.isRiderBlockedByTestingMode(), false);
      dataService.setActiveRiderPin('4422', { pin: '4422', id: 'rider-4422', name: 'Tanveer' });
      assert.equal(dataService.isRiderBlockedByTestingMode(), true, 'Switching to another rider must fail-close until server confirms riderTestingModeIsMe');

      // Verify Owner UI Testing Mode card placement above #fleet-duty-summary-bar
      const ownerHtml = fs.readFileSync(path.join(rootDir, 'owner.html'), 'utf8');
      const testingIdx = ownerHtml.indexOf('id="fleet-testing-mode-card"');
      const summaryIdx = ownerHtml.indexOf('id="fleet-duty-summary-bar"');
      const cardsIdx = ownerHtml.indexOf('id="rider-cards-container"');
      assert.ok(testingIdx > 0 && summaryIdx > 0 && cardsIdx > 0);
      assert.ok(testingIdx < summaryIdx && summaryIdx < cardsIdx, 'Testing Mode card must appear above riders summary & cards in Fleet section');
      assert.ok(ownerHtml.includes('id="fleet-testing-rider-select"'));
      assert.ok(ownerHtml.includes('id="fleet-testing-mode-toggle"'));
    } finally {
      globalThis.localStorage = prevStorage;
      dataService.portalType = prevPortalType;
      dataService._riderTestingModeState = prevTestingState;
    }
  });
});
