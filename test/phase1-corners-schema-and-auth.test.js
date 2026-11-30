import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createAdminToken as createNodeAdminToken,
  verifyAdminToken as verifyNodeAdminToken,
  generateCornerPinSalt as generateNodeSalt,
  hashCornerPin as hashNodeCornerPin,
  verifyCornerPinHash as verifyNodeCornerPinHash,
  buildSafeCornerAuthProfile as buildNodeCornerProfile
} from '../api/_auth.js';
import {
  createAdminToken as createCfAdminToken,
  verifyAdminToken as verifyCfAdminToken,
  generateCornerPinSalt as generateCfSalt,
  hashCornerPin as hashCfCornerPin,
  verifyCornerPinHash as verifyCfCornerPinHash,
  buildSafeCornerAuthProfile as buildCfCornerProfile
} from '../functions/api/_auth.js';
import nodeAdminAuthHandler from '../api/admin-auth.js';
import { onRequest as cfAdminAuthHandler } from '../functions/api/admin-auth.js';
import nodeAdminStoreHandler from '../api/admin-store.js';
import { onRequest as cfAdminStoreHandler } from '../functions/api/admin-store.js';
import nodePayoutHandler from '../api/cashfree-payout.js';
import { onRequest as cfPayoutHandler } from '../functions/api/cashfree-payout.js';
import {
  verifyStaffPin,
  isStaffSessionActive,
  setStaffSessionActive,
  clearStaffSession,
  getAdminAuthHeaders,
  ensureAdminToken
} from '../securityUtils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function createMockReqRes({ method = 'POST', url = '/api/admin-auth', headers = {}, body = null } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};

  const req = {
    method,
    url,
    headers: { ...headers },
    body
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
    },
    get headers() {
      return responseHeaders;
    }
  };

  return { req, res };
}

function createCfRequest({ method = 'POST', url = 'https://saveraparadise.foodbliz.in/api/admin-auth', headers = {}, body = null } = {}) {
  const reqHeaders = new Headers(headers);
  if (body && !reqHeaders.has('content-type')) {
    reqHeaders.set('content-type', 'application/json');
  }
  return new Request(url, {
    method,
    headers: reqHeaders,
    body: body ? JSON.stringify(body) : undefined
  });
}

test('PHASE 1 CORNERS SCHEMA, ROLLBACK & RBAC AUTH SUITE', async (t) => {
  await t.test('1. Migration 20, Rollback 20, and supabase_setup.sql define corners tables, columns, and strict RLS', () => {
    const mig20 = fs.readFileSync(path.join(rootDir, 'supabase_migration_20_corners_architecture.sql'), 'utf8');
    const rollback20 = fs.readFileSync(path.join(rootDir, 'supabase_rollback_20_corners_architecture.sql'), 'utf8');
    const setupSql = fs.readFileSync(path.join(rootDir, 'supabase_setup.sql'), 'utf8');

    assert.match(mig20, /^BEGIN;/m);
    assert.match(mig20, /COMMIT;$/m);
    assert.match(rollback20, /^BEGIN;/m);
    assert.match(rollback20, /COMMIT;$/m);

    for (const table of ['corners', 'corner_dish_pricing', 'corner_payouts']) {
      assert.match(mig20, new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+public\\.${table}\\b`, 'i'));
      assert.match(mig20, new RegExp(`ALTER\\s+TABLE\\s+public\\.${table}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i'));
      assert.match(mig20, new RegExp(`REVOKE\\s+ALL\\s+ON\\s+TABLE\\s+public\\.${table}\\s+FROM\\s+anon`, 'i'));
      assert.match(mig20, new RegExp(`GRANT\\s+ALL\\s+ON\\s+TABLE\\s+public\\.${table}\\s+TO\\s+service_role`, 'i'));
      assert.match(rollback20, new RegExp(`DROP\\s+TABLE\\s+IF\\s+EXISTS\\s+public\\.${table}\\b`, 'i'));
      assert.match(setupSql, new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+public\\.${table}\\b`, 'i'));
    }

    assert.match(mig20, /ALTER\s+TABLE\s+public\.categories\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+corner_id/i);
    assert.match(mig20, /ALTER\s+TABLE\s+public\.dishes\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+corner_id/i);
    assert.match(mig20, /ALTER\s+TABLE\s+public\.dishes\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+stock_out_mode/i);
    assert.match(mig20, /ALTER\s+TABLE\s+public\.orders\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+order_scope/i);
    assert.match(mig20, /ALTER\s+TABLE\s+public\.orders\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+corner_statuses/i);
    assert.match(mig20, /ALTER\s+TABLE\s+public\.orders\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+pickup_location_type/i);
    assert.match(mig20, /ALTER\s+TABLE\s+public\.orders\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+pickup_corner_id/i);
    assert.match(mig20, /ALTER\s+TABLE\s+public\.orders\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+settled_corners/i);

    assert.match(rollback20, /ALTER\s+TABLE\s+public\.orders\s+DROP\s+COLUMN\s+IF\s+EXISTS\s+settled_corners/i);
    assert.match(rollback20, /ALTER\s+TABLE\s+public\.dishes\s+DROP\s+COLUMN\s+IF\s+EXISTS\s+stock_out_mode/i);
    assert.match(rollback20, /ALTER\s+TABLE\s+public\.categories\s+DROP\s+COLUMN\s+IF\s+EXISTS\s+corner_id/i);
  });

  await t.test('2. Dual _auth helpers generate/verify Corner PIN hashes and isolate role: corner tokens', () => {
    const saltNode = generateNodeSalt();
    const saltCf = generateCfSalt();
    assert.ok(saltNode.length >= 32);
    assert.ok(saltCf.length >= 32);

    const hashNode = hashNodeCornerPin('7711', saltNode);
    const hashCf = hashCfCornerPin('7711', saltNode);
    assert.strictEqual(hashNode, hashCf, 'Node and Cloudflare corner PIN hash algorithms must match identically');
    assert.strictEqual(verifyNodeCornerPinHash('7711', saltNode, hashNode), true);
    assert.strictEqual(verifyCfCornerPinHash('7711', saltNode, hashCf), true);
    assert.strictEqual(verifyNodeCornerPinHash('0000', saltNode, hashNode), false);
    assert.strictEqual(verifyCfCornerPinHash('abc', saltNode, hashCf), false);

    const safeProfileNode = buildNodeCornerProfile({
      id: 'fast-food',
      name: 'Fast Food Corner',
      corner_type: 'outside',
      pin_hash: 'secret_hash',
      pin_salt: 'secret_salt',
      is_enabled_by_kitchen: true,
      is_open_by_corner: false
    });
    const safeProfileCf = buildCfCornerProfile({
      id: 'fast-food',
      name: 'Fast Food Corner',
      corner_type: 'outside',
      pin_hash: 'secret_hash',
      pin_salt: 'secret_salt',
      is_enabled_by_kitchen: true,
      is_open_by_corner: false
    });
    assert.deepStrictEqual(safeProfileNode, safeProfileCf);
    assert.strictEqual('pin_hash' in safeProfileNode, false);
    assert.strictEqual('pin_salt' in safeProfileNode, false);
    assert.strictEqual(safeProfileNode.isOpenByCorner, false);

    const nodeCornerToken = createNodeAdminToken(undefined, 'corner', { cornerId: 'fast-food' });
    const cfCornerToken = createCfAdminToken(undefined, 'corner', { cornerId: 'fast-food' });

    assert.strictEqual(verifyNodeAdminToken({ headers: { authorization: `Bearer ${nodeCornerToken}` } }, ['admin', 'owner']).valid, false);
    assert.strictEqual(verifyNodeAdminToken({ headers: { authorization: `Bearer ${nodeCornerToken}` } }, ['admin', 'owner', 'rider']).valid, false);
    assert.strictEqual(verifyCfAdminToken(new Request('https://x.test', { headers: { authorization: `Bearer ${cfCornerToken}` } }), null, ['admin', 'owner']).valid, false);

    const nodeCheck = verifyNodeAdminToken({ headers: { authorization: `Bearer ${nodeCornerToken}` } }, ['corner']);
    const cfCheck = verifyCfAdminToken(new Request('https://x.test', { headers: { authorization: `Bearer ${cfCornerToken}` } }), null, ['corner']);
    assert.strictEqual(nodeCheck.valid, true);
    assert.strictEqual(nodeCheck.payload.cornerId, 'fast-food');
    assert.strictEqual(cfCheck.valid, true);
    assert.strictEqual(cfCheck.payload.cornerId, 'fast-food');
  });

  await t.test('3. Dual /api/admin-auth authenticates Outside Corner PINs, enforces cornerId scope, and supports refresh', async () => {
    const salt = generateNodeSalt();
    const fastFoodHash = hashNodeCornerPin('7711', salt);
    const juiceHash = hashNodeCornerPin('7722', salt);
    const simulateCorners = [
      {
        id: 'fast-food',
        name: 'Fast Food Corner',
        corner_type: 'outside',
        pin_salt: salt,
        pin_hash: fastFoodHash,
        is_enabled_by_kitchen: true,
        is_open_by_corner: true
      },
      {
        id: 'fresh-juice',
        name: 'Fresh Juice Corner',
        corner_type: 'outside',
        pin_salt: salt,
        pin_hash: juiceHash,
        is_enabled_by_kitchen: false,
        is_open_by_corner: true
      },
      {
        id: 'ice-cream',
        name: 'Ice Cream Corner',
        corner_type: 'personal',
        pin_salt: salt,
        pin_hash: hashNodeCornerPin('7733', salt),
        is_enabled_by_kitchen: true
      }
    ];

    // 3a. Valid Fast Food corner login (Node)
    const { req: reqOk, res: resOk } = createMockReqRes({
      method: 'POST',
      headers: { 'x-forwarded-for': '10.0.0.201' },
      body: { pin: '7711', portal: 'corner', cornerId: 'fast-food', simulateCorners }
    });
    await nodeAdminAuthHandler(reqOk, resOk);
    assert.strictEqual(resOk.statusCode, 200);
    assert.strictEqual(resOk.data.role, 'corner');
    assert.strictEqual(resOk.data.cornerId, 'fast-food');
    assert.strictEqual(resOk.data.corner.name, 'Fast Food Corner');
    assert.strictEqual('pin_hash' in resOk.data.corner, false);

    // 3b. Valid Fresh Juice login even when Kitchen locked it off (CF) so Corner UI can display "Contact Main Kitchen"
    const cfResOk = await cfAdminAuthHandler({
      request: createCfRequest({
        headers: { 'cf-connecting-ip': '10.0.0.202' },
        body: { pin: '7722', portal: 'corner', cornerId: 'fresh-juice', simulateCorners }
      }),
      env: {}
    });
    const cfJsonOk = await cfResOk.json();
    assert.strictEqual(cfResOk.status, 200);
    assert.strictEqual(cfJsonOk.role, 'corner');
    assert.strictEqual(cfJsonOk.cornerId, 'fresh-juice');
    assert.strictEqual(cfJsonOk.corner.isEnabledByKitchen, false);

    // 3c. Personal corner must NOT authenticate as an outside corner portal
    const { req: reqPersonal, res: resPersonal } = createMockReqRes({
      method: 'POST',
      headers: { 'x-forwarded-for': '10.0.0.203' },
      body: { pin: '7733', portal: 'corner', simulateCorners }
    });
    await nodeAdminAuthHandler(reqPersonal, resPersonal);
    assert.strictEqual(resPersonal.statusCode, 401);

    // 3d. Mismatched cornerId (Fresh Juice PIN used on Fast Food URL) is rejected
    const cfMismatch = await cfAdminAuthHandler({
      request: createCfRequest({
        headers: { 'cf-connecting-ip': '10.0.0.204' },
        body: { pin: '7722', portal: 'corner', cornerId: 'fast-food', simulateCorners }
      }),
      env: {}
    });
    assert.strictEqual(cfMismatch.status, 401);

    // 3e. Refresh preserves cornerId and fails when corner removed
    const { req: reqRefresh, res: resRefresh } = createMockReqRes({
      method: 'POST',
      headers: { authorization: `Bearer ${resOk.data.token}`, 'x-forwarded-for': '10.0.0.205' },
      body: { action: 'refresh', simulateCorners }
    });
    await nodeAdminAuthHandler(reqRefresh, resRefresh);
    assert.strictEqual(resRefresh.statusCode, 200);
    assert.strictEqual(resRefresh.data.role, 'corner');
    assert.strictEqual(resRefresh.data.cornerId, 'fast-food');

    const cfRefreshMissing = await cfAdminAuthHandler({
      request: createCfRequest({
        headers: { authorization: `Bearer ${cfJsonOk.token}`, 'cf-connecting-ip': '10.0.0.206' },
        body: { action: 'refresh', simulateCorners: [simulateCorners[0]] } // fresh-juice removed
      }),
      env: {}
    });
    assert.strictEqual(cfRefreshMissing.status, 401);
  });

  await t.test('4. Existing privileged endpoints strictly reject role: corner tokens', async () => {
    const cornerToken = createNodeAdminToken(undefined, 'corner', { cornerId: 'fast-food' });
    const cfCornerToken = createCfAdminToken(undefined, 'corner', {}, { cornerId: 'fast-food' });

    const { req: reqStore, res: resStore } = createMockReqRes({
      method: 'POST',
      headers: { authorization: `Bearer ${cornerToken}` },
      body: { action: 'save_settings', settings: { storeOpen: false } }
    });
    await nodeAdminStoreHandler(reqStore, resStore);
    assert.strictEqual(resStore.statusCode, 403);

    const cfStoreRes = await cfAdminStoreHandler({
      request: createCfRequest({
        url: 'https://saveraparadise.foodbliz.in/api/admin-store',
        headers: { authorization: `Bearer ${cfCornerToken}` },
        body: { action: 'save_settings', settings: { storeOpen: false } }
      }),
      env: {}
    });
    assert.strictEqual(cfStoreRes.status, 403);

    const { req: reqPayout, res: resPayout } = createMockReqRes({
      method: 'POST',
      headers: { authorization: `Bearer ${cornerToken}` },
      body: { riderPin: '2233', amount: 100 }
    });
    await nodePayoutHandler(reqPayout, resPayout);
    assert.strictEqual(resPayout.statusCode, 401);

    const cfPayoutRes = await cfPayoutHandler({
      request: createCfRequest({
        url: 'https://saveraparadise.foodbliz.in/api/cashfree-payout',
        headers: { authorization: `Bearer ${cfCornerToken}` },
        body: { riderPin: '2233', amount: 100 }
      }),
      env: {}
    });
    assert.strictEqual(cfPayoutRes.status, 401);
  });

  await t.test('5. securityUtils client session lifecycle supports role: corner fail-closed without disturbing admin/owner', async () => {
    const sessMap = new Map();
    const localMap = new Map();
    const origSess = globalThis.sessionStorage;
    const origLocal = globalThis.localStorage;
    const origFetch = globalThis.fetch;

    globalThis.sessionStorage = {
      getItem: (k) => sessMap.get(k) ?? null,
      setItem: (k, v) => sessMap.set(k, String(v)),
      removeItem: (k) => sessMap.delete(k),
      clear: () => sessMap.clear()
    };
    globalThis.localStorage = {
      getItem: (k) => localMap.get(k) ?? null,
      setItem: (k, v) => localMap.set(k, String(v)),
      removeItem: (k) => localMap.delete(k),
      clear: () => localMap.clear()
    };

    try {
      setStaffSessionActive('admin');
      sessionStorage.setItem('quickbite_admin_token', 'admin_tok');

      const signedCornerTok = createNodeAdminToken(undefined, 'corner', { cornerId: 'fast-food' });
      globalThis.fetch = async (url, init) => {
        const parsedBody = JSON.parse(init.body);
        assert.strictEqual(parsedBody.portal, 'corner');
        assert.strictEqual(parsedBody.cornerId, 'fast-food');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            token: signedCornerTok,
            role: 'corner',
            cornerId: 'fast-food',
            corner: { id: 'fast-food', name: 'Fast Food Corner' }
          })
        };
      };

      const ok = await verifyStaffPin('corner', '7711', { cornerId: 'fast-food' });
      assert.strictEqual(ok, true);
      assert.strictEqual(isStaffSessionActive('corner'), true);
      assert.strictEqual(sessionStorage.getItem('quickbite_corner_id'), 'fast-food');
      assert.deepStrictEqual(getAdminAuthHeaders('corner'), { Authorization: `Bearer ${signedCornerTok}` });
      assert.strictEqual(await ensureAdminToken('corner'), signedCornerTok);

      clearStaffSession('corner');
      assert.strictEqual(isStaffSessionActive('corner'), false);
      assert.strictEqual(sessionStorage.getItem('quickbite_corner_token'), null);
      assert.strictEqual(localStorage.getItem('quickbite_corner_token'), null);
      assert.strictEqual(isStaffSessionActive('admin'), true, 'Clearing corner session must not clear admin session');

      // Fail closed on network failure
      globalThis.fetch = async () => {
        throw new Error('offline');
      };
      assert.strictEqual(await verifyStaffPin('corner', '7711', { cornerId: 'fast-food' }), false);
      assert.strictEqual(isStaffSessionActive('corner'), false);
    } finally {
      globalThis.sessionStorage = origSess;
      globalThis.localStorage = origLocal;
      globalThis.fetch = origFetch;
    }
  });
});
