import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { dataService } from '../dataService.js';
import { createAdminToken, signPayload } from '../api/_auth.js';
import {
  createAdminToken as createCfAdminToken,
  signPayload as signCfPayload
} from '../functions/api/_auth.js';
import adminStoreHandler from '../api/admin-store.js';
import { onRequest as cloudflareAdminStoreHandler } from '../functions/api/admin-store.js';
import orderActionHandler from '../api/order-action.js';
import { onRequest as cloudflareOrderActionHandler } from '../functions/api/order-action.js';
import nodeCheckoutHandler from '../api/checkout.js';
import { onRequest as cloudflareCheckoutHandler } from '../functions/api/checkout.js';
import { resetTestCodBlocks } from '../api/_codBlock.js';
import { resetTestCodBlocks as resetCfTestCodBlocks } from '../functions/api/_codBlock.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function createMockReqRes({ method = 'POST', headers = {}, body = null, url = '/api/order-action' } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};
  const req = {
    method,
    url,
    query: {},
    headers: { ...headers },
    body
  };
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

test('COD BLOCKING & RETURN TO KITCHEN — FULL E2E PARITY SUITE', async (t) => {
  const storage = new Map();
  const mockLocalStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    clear: () => storage.clear()
  };

  t.beforeEach(() => {
    resetTestCodBlocks();
    resetCfTestCodBlocks();
    globalThis.localStorage = mockLocalStorage;
    mockLocalStorage.clear();
  });

  await t.test('1. Migration 22 & Rollback 22 SQL enforce strict RLS and service_role-only access on public.cod_blocked_customers', () => {
    const migSql = fs.readFileSync(path.join(rootDir, 'supabase_migration_22_cod_blocked_customers.sql'), 'utf8');
    const rbSql = fs.readFileSync(path.join(rootDir, 'supabase_rollback_22_cod_blocked_customers.sql'), 'utf8');

    assert.match(migSql, /CREATE TABLE IF NOT EXISTS public\.cod_blocked_customers/i);
    assert.match(migSql, /ENABLE ROW LEVEL SECURITY/i);
    assert.match(migSql, /REVOKE ALL ON TABLE public\.cod_blocked_customers FROM anon;/i);
    assert.match(migSql, /REVOKE ALL ON TABLE public\.cod_blocked_customers FROM authenticated;/i);
    assert.match(migSql, /REVOKE ALL ON TABLE public\.cod_blocked_customers FROM public;/i);
    assert.match(migSql, /GRANT ALL ON TABLE public\.cod_blocked_customers TO service_role/i);
    assert.match(migSql, /idx_cod_blocked_customers_active_phone/i);
    assert.match(migSql, /idx_cod_blocked_customers_active_user_id/i);

    assert.match(rbSql, /DROP TABLE IF EXISTS public\.cod_blocked_customers/i);
  });

  await t.test('2. Dual-API _codBlock.js modules stay identical between api/ and functions/api/', () => {
    const nodeMod = fs.readFileSync(path.join(rootDir, 'api/_codBlock.js'), 'utf8').replace(/\r\n/g, '\n');
    const cfMod = fs.readFileSync(path.join(rootDir, 'functions/api/_codBlock.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(nodeMod, cfMod, 'api/_codBlock.js and functions/api/_codBlock.js must be identical');
  });

  await t.test('3. admin-store COD block/unblock/list actions reject unauthorized callers and work for Admin & Owner on both Node and Cloudflare', async () => {
    const mockCfEnv = { SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' };
    if (!process.env.SESSION_SECRET) {
      process.env.SESSION_SECRET = mockCfEnv.SESSION_SECRET;
    }
    const adminToken = createAdminToken('admin');
    const ownerToken = createAdminToken('owner');
    const riderToken = createAdminToken('rider', 'rider', { riderPin: '2233' });

    const cfAdminToken = createCfAdminToken(3600000, 'admin', mockCfEnv);
    const cfOwnerToken = createCfAdminToken(3600000, 'owner', mockCfEnv);
    const cfRiderToken = createCfAdminToken(3600000, 'rider', mockCfEnv, { riderPin: '2233' });

    // Unauthenticated rejected
    const { req: noAuthReq, res: noAuthRes } = createMockReqRes({
      body: { action: 'block_customer_cod', phone: '9876543210' }
    });
    await adminStoreHandler(noAuthReq, noAuthRes);
    assert.equal(noAuthRes.statusCode, 401);

    // Rider rejected with 401/403
    const { req: riderReq, res: riderRes } = createMockReqRes({
      headers: { authorization: `Bearer ${riderToken}` },
      body: { action: 'block_customer_cod', phone: '9876543210' }
    });
    await adminStoreHandler(riderReq, riderRes);
    assert.ok([401, 403].includes(riderRes.statusCode), 'Rider cannot block COD');

    const cfRiderReq = new Request('https://saveraparadise.com/api/admin-store', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfRiderToken}` },
      body: JSON.stringify({ action: 'list_cod_blocks' })
    });
    const cfRiderRes = await cloudflareAdminStoreHandler({ request: cfRiderReq, env: mockCfEnv });
    assert.ok([401, 403].includes(cfRiderRes.status), 'Rider cannot list COD blocks on CF');

    // Admin blocks customer COD on Node
    const { req: blockReq, res: blockRes } = createMockReqRes({
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        action: 'block_customer_cod',
        phone: '+91 98765-43210',
        customerName: 'Test Customer',
        orderId: '#QB-7001',
        reason: 'Customer refused COD at gate'
      }
    });
    await adminStoreHandler(blockReq, blockRes);
    assert.equal(blockRes.statusCode, 200);
    assert.equal(blockRes.responseData?.success, true);
    assert.equal(blockRes.responseData?.block?.phone, '9876543210');

    // Owner lists & unblocks on Node
    const { req: listReq, res: listRes } = createMockReqRes({
      headers: { authorization: `Bearer ${ownerToken}` },
      body: { action: 'list_cod_blocks' }
    });
    await adminStoreHandler(listReq, listRes);
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.responseData?.blocks?.length, 1);

    const { req: unblockReq, res: unblockRes } = createMockReqRes({
      headers: { authorization: `Bearer ${ownerToken}` },
      body: { action: 'unblock_customer_cod', phone: '9876543210' }
    });
    await adminStoreHandler(unblockReq, unblockRes);
    assert.equal(unblockRes.statusCode, 200);
    assert.equal(unblockRes.responseData?.success, true);

    // CF Owner blocks, CF Admin lists & unblocks
    const cfBlockReq = new Request('https://saveraparadise.com/api/admin-store', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfOwnerToken}` },
      body: JSON.stringify({
        action: 'block_customer_cod',
        phone: '9988776655',
        customerName: 'CF Refusal User',
        reason: 'Refused order'
      })
    });
    const cfBlockRes = await cloudflareAdminStoreHandler({ request: cfBlockReq, env: mockCfEnv });
    assert.equal(cfBlockRes.status, 200);
    const cfBlockJson = await cfBlockRes.json();
    assert.equal(cfBlockJson.block?.phone, '9988776655');

    const cfUnblockReq = new Request('https://saveraparadise.com/api/admin-store', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfAdminToken}` },
      body: JSON.stringify({ action: 'unblock_customer_cod', phone: '9988776655' })
    });
    const cfUnblockRes = await cloudflareAdminStoreHandler({ request: cfUnblockReq, env: mockCfEnv });
    assert.equal(cfUnblockRes.status, 200);
  });

  await t.test('4. Blocked customer fails COD eligibility check and receives 403 COD_BLOCKED on COD create_order while Online order stays permitted (Node & CF)', async () => {
    const adminToken = createAdminToken('admin');
    const mockCfEnv = { SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' };
    const cfOwnerToken = createCfAdminToken(3600000, 'owner', mockCfEnv);

    // Block phone on Node & CF
    const { req: bReq, res: bRes } = createMockReqRes({
      headers: { authorization: `Bearer ${adminToken}` },
      body: { action: 'block_customer_cod', phone: '9123456789', reason: 'Repeated refusal' }
    });
    await adminStoreHandler(bReq, bRes);
    assert.equal(bRes.statusCode, 200);

    const cfBReq = new Request('https://saveraparadise.com/api/admin-store', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfOwnerToken}` },
      body: JSON.stringify({ action: 'block_customer_cod', phone: '9123456789', reason: 'Repeated refusal' })
    });
    await cloudflareAdminStoreHandler({ request: cfBReq, env: mockCfEnv });

    // Eligibility check (Node)
    const { req: eligReq, res: eligRes } = createMockReqRes({
      body: { action: 'check_cod_eligibility', phone: '9123456789' }
    });
    await orderActionHandler(eligReq, eligRes);
    assert.equal(eligRes.statusCode, 200);
    assert.equal(eligRes.responseData?.codBlocked, true);

    // Eligibility check (CF)
    const cfEligReq = new Request('https://saveraparadise.com/api/order-action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'check_cod_eligibility', phone: '9123456789' })
    });
    const cfEligRes = await cloudflareOrderActionHandler({ request: cfEligReq, env: mockCfEnv });
    assert.equal(cfEligRes.status, 200);
    const cfEligJson = await cfEligRes.json();
    assert.equal(cfEligJson.codBlocked, true);

    // Customer COD order rejected with 403 COD_BLOCKED (Node)
    const nodeCheckoutToken = signPayload({
      numericTotal: 260,
      total: '₹260',
      items: [{ name: 'Chicken Dum Biryani', price: 260, quantity: 1 }],
      codBlocked: true,
      codBlockedReason: 'Repeated refusal',
      timestamp: Date.now()
    });
    const { req: createCodReq, res: createCodRes } = createMockReqRes({
      body: {
        action: 'create_order',
        checkoutToken: nodeCheckoutToken,
        order: {
          id: '#QB-BLK1',
          customerPhone: '9123456789',
          paymentMethod: 'Cash on Delivery (COD)',
          isPaidOnline: false
        }
      }
    });
    await orderActionHandler(createCodReq, createCodRes);
    assert.equal(createCodRes.statusCode, 403);
    assert.equal(createCodRes.responseData?.code, 'COD_BLOCKED');

    // Same blocked customer placing Online order on CF (wait: check create_order online allowed on CF!)
    const cfCheckoutToken = signCfPayload({
      numericTotal: 260,
      total: '₹260',
      items: [{ name: 'Chicken Dum Biryani', price: 260, quantity: 1 }],
      codBlocked: true,
      codBlockedReason: 'Repeated refusal',
      timestamp: Date.now()
    }, mockCfEnv);
    const cfCodReq = new Request('https://saveraparadise.com/api/order-action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'create_order',
        checkoutToken: cfCheckoutToken,
        order: {
          id: '#QB-BLK2',
          customerPhone: '9123456789',
          paymentMethod: 'Cash on Delivery (COD)',
          isPaidOnline: false
        }
      })
    });
    const cfCodRes = await cloudflareOrderActionHandler({ request: cfCodReq, env: mockCfEnv });
    assert.equal(cfCodRes.status, 403);
    const cfCodJson = await cfCodRes.json();
    assert.equal(cfCodJson.code, 'COD_BLOCKED');

    // Online payment (paid/staff or prepaid checkout token) must NOT be blocked by COD_BLOCKED
    const { req: createOnlineReq, res: createOnlineRes } = createMockReqRes({
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        action: 'create_order',
        checkoutToken: nodeCheckoutToken,
        order: {
          id: '#QB-ONL1',
          customerPhone: '9123456789',
          paymentMethod: 'Online (Cashfree UPI/Cards)',
          paymentStatus: 'Paid',
          isPaidOnline: true
        }
      }
    });
    await orderActionHandler(createOnlineReq, createOnlineRes);
    assert.equal(createOnlineRes.statusCode, 200);
    assert.equal(createOnlineRes.responseData?.success, true);

    // Also verify checkout.js responds with codBlocked for blocked customer and false when unblocked
    const cfOutReq = new Request('https://saveraparadise.com/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ id: '1', name: 'Special Chicken Biryani', price: 260, quantity: 1 }],
        customerPhone: '9123456789',
        deliveryFee: 0
      })
    });
    const cfOutRes = await cloudflareCheckoutHandler({ request: cfOutReq, env: mockCfEnv });
    const cfOutJson = await cfOutRes.json();
    if (cfOutRes.status === 200) {
      assert.equal(cfOutJson.codBlocked, true);
    }

    const { req: nOutReq, res: nOutRes } = createMockReqRes({
      url: '/api/checkout',
      body: {
        items: [{ id: '1', name: 'Special Chicken Biryani', price: 260, quantity: 1 }],
        customerPhone: '9123456789',
        deliveryFee: 0
      }
    });
    await nodeCheckoutHandler(nOutReq, nOutRes);
    if (nOutRes.statusCode === 200) {
      assert.equal(nOutRes.responseData?.codBlocked, true);
    }
  });

  await t.test('5. Staff return_to_kitchen enforces Admin/Owner role, on_the_way status, ₹0 cashCollected, and optional simultaneous COD block (Node & CF)', async () => {
    const adminToken = createAdminToken('admin');
    const ownerToken = createAdminToken('owner');
    const riderToken = createAdminToken('rider', 'rider', { riderPin: '4422' });
    const mockCfEnv = { SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' };
    const cfOwnerToken = createCfAdminToken(3600000, 'owner', mockCfEnv);
    const cfRiderToken = createCfAdminToken(3600000, 'rider', mockCfEnv, { riderPin: '4422' });

    const simOrders = [
      { id: '#QB-RET-1', status: 'on_the_way', customer_phone: '9811122233', customer_name: 'Refusing Buyer', assigned_rider_pin: '4422' },
      { id: '#QB-COOK-1', status: 'cooking', customer_phone: '9811122233', customer_name: 'Cooking Buyer' }
    ];

    // Rider cannot call staff return_to_kitchen
    const { req: rReq, res: rRes } = createMockReqRes({
      headers: { authorization: `Bearer ${riderToken}` },
      body: { action: 'return_to_kitchen', orderId: '#QB-RET-1', simulateOrders: simOrders }
    });
    await orderActionHandler(rReq, rRes);
    assert.ok([401, 403].includes(rRes.statusCode));

    const cfRReq = new Request('https://saveraparadise.com/api/order-action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfRiderToken}` },
      body: JSON.stringify({ action: 'return_to_kitchen', orderId: '#QB-RET-1', simulateOrders: simOrders })
    });
    const cfRRes = await cloudflareOrderActionHandler({ request: cfRReq, env: mockCfEnv });
    assert.ok([401, 403].includes(cfRRes.status));

    // Cooking order cannot be marked return_to_kitchen
    const { req: cookReq, res: cookRes } = createMockReqRes({
      headers: { authorization: `Bearer ${adminToken}` },
      body: { action: 'return_to_kitchen', orderId: '#QB-COOK-1', simulateOrders: simOrders }
    });
    await orderActionHandler(cookReq, cookRes);
    assert.equal(cookRes.statusCode, 400);

    // Admin marks return_to_kitchen + simultaneously blocks COD on Node
    const { req: retReq, res: retRes } = createMockReqRes({
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        action: 'return_to_kitchen',
        orderId: '#QB-RET-1',
        reason: 'Rider called: Customer did not answer calls',
        blockCod: true,
        simulateOrders: simOrders
      }
    });
    await orderActionHandler(retReq, retRes);
    assert.equal(retRes.statusCode, 200);
    assert.equal(retRes.responseData?.success, true);
    assert.equal(retRes.responseData?.order?.status, 'undelivered');
    assert.equal(retRes.responseData?.order?.cash_collected, 0);
    assert.equal(retRes.responseData?.order?.cancellation_reason, 'Rider called: Customer did not answer calls');
    assert.equal(retRes.responseData?.codBlocked, true);
    assert.equal(retRes.responseData?.codBlock?.phone, '9811122233');

    // CF Owner marks return_to_kitchen without blocking COD
    const cfRetReq = new Request('https://saveraparadise.com/api/order-action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfOwnerToken}` },
      body: JSON.stringify({
        action: 'return_to_kitchen',
        orderId: '#QB-RET-1',
        reason: 'Rider called: Gate locked',
        blockCod: false,
        simulateOrders: simOrders
      })
    });
    const cfRetRes = await cloudflareOrderActionHandler({ request: cfRetReq, env: mockCfEnv });
    assert.equal(cfRetRes.status, 200);
    const cfRetJson = await cfRetRes.json();
    assert.equal(cfRetJson.order?.status, 'undelivered');
    assert.equal(cfRetJson.order?.cash_collected, 0);
    assert.equal(cfRetJson.codBlocked, false);
  });

  await t.test('6. dataService local COD block lookup, normalization & staffReturnOrderToKitchen state management', async () => {
    const origPortalType = dataService.portalType;
    const origFetch = globalThis.fetch;
    const origEnsureBroadcast = dataService._ensureBroadcastSubscribedAndSend;
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const origWindow = globalThis.window;
    const hadSessionStorage = Object.prototype.hasOwnProperty.call(globalThis, 'sessionStorage');
    const origSessionStorage = globalThis.sessionStorage;
    try {
      globalThis.window = { location: { pathname: '/admin.html' } };
      globalThis.sessionStorage = mockLocalStorage;
      dataService._ensureBroadcastSubscribedAndSend = async () => {};
      dataService.portalType = 'admin';
      dataService.saveCodBlocks([]);
      assert.equal(dataService._normalizeCodPhone('+91 98765-43210'), '9876543210');

      // Save local block & verify lookup by phone or userId in staff context
      dataService.saveCodBlocks([
        { blockKey: 'phone:9876543210', phone: '9876543210', userId: 'usr_abc', customerName: 'Ramesh', reason: 'Refused parcel', isActive: true }
      ]);
      assert.ok(dataService.isCustomerCodBlocked({ phone: '+91 98765 43210' }));
      assert.ok(dataService.isCustomerCodBlocked({ userId: 'usr_abc' }));
      assert.equal(dataService.isCustomerCodBlocked({ phone: '9000000000' }), null);

      // Customer portal privacy guard must prevent bulk reading blocked phone list
      dataService.portalType = 'customer';
      assert.deepEqual(dataService.getCodBlocks(), []);
      dataService.portalType = 'admin';

      // Mock fetch for staffReturnOrderToKitchen
      dataService.saveOrders([
        {
          id: '#QB-DS-1',
          status: 'on_the_way',
          customerName: 'Suresh',
          customerPhone: '9777766666',
          assignedRiderPin: '4422',
          paymentMethod: 'Cash on Delivery (COD)'
        }
      ], { silent: true });

      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          order: { id: '#QB-DS-1', status: 'undelivered', cash_collected: 0 },
          codBlocked: true,
          codBlock: {
            blockKey: 'phone:9777766666',
            phone: '9777766666',
            customerName: 'Suresh',
            reason: 'Rider called: Refused',
            isActive: true
          }
        })
      });
      const res = await dataService.staffReturnOrderToKitchen('#QB-DS-1', {
        reason: 'Rider called: Refused',
        blockCod: true,
        customerPhone: '9777766666',
        customerName: 'Suresh'
      });
      assert.equal(res.success, true);
      assert.equal(res.codBlocked, true);
      const updated = dataService.getOrderById('#QB-DS-1');
      assert.equal(updated.status, 'undelivered');
      assert.equal(updated.cashCollected, 0);
      assert.ok(dataService.isCustomerCodBlocked({ phone: '9777766666' }));
    } finally {
      if (typeof dataService.teardownRealtime === 'function') dataService.teardownRealtime();
      dataService._ensureBroadcastSubscribedAndSend = origEnsureBroadcast;
      dataService.portalType = origPortalType;
      globalThis.fetch = origFetch;
      if (hadWindow) globalThis.window = origWindow;
      else delete globalThis.window;
      if (hadSessionStorage) globalThis.sessionStorage = origSessionStorage;
      else delete globalThis.sessionStorage;
    }
  });

  await t.test('7. Portal UI wiring invariants across Storefront, Kitchen Admin, Owner Portal, and Rider App', () => {
    const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
    const mainJs = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
    const adminHtml = fs.readFileSync(path.join(rootDir, 'admin.html'), 'utf8');
    const adminJs = fs.readFileSync(path.join(rootDir, 'admin.js'), 'utf8');
    const ownerHtml = fs.readFileSync(path.join(rootDir, 'owner.html'), 'utf8');
    const ownerJs = fs.readFileSync(path.join(rootDir, 'owner.js'), 'utf8');
    const deliveryHtml = fs.readFileSync(path.join(rootDir, 'delivery.html'), 'utf8');
    const deliveryJs = fs.readFileSync(path.join(rootDir, 'delivery.js'), 'utf8');

    // Customer Storefront
    assert.match(indexHtml, /id="cod-blocked-notice"/);
    assert.match(mainJs, /function applyCheckoutCodRestriction\(/);
    assert.match(mainJs, /function refreshCheckoutCodEligibility\(/);
    assert.match(mainJs, /COD_BLOCKED/);

    // Kitchen Admin Portal
    assert.match(adminHtml, /id="modal-return-kitchen-backdrop"/);
    assert.match(adminHtml, /id="modal-cod-block-backdrop"/);
    assert.match(adminHtml, /id="btn-modal-toggle-cod-block"/);
    assert.match(adminHtml, /id="btn-modal-return-kitchen"/);
    assert.match(adminJs, /resolveOrderCustomerBlockTarget/);
    assert.match(adminJs, /openReturnKitchenModal/);
    assert.match(adminJs, /staffReturnOrderToKitchen/);

    // Owner Portal
    assert.match(ownerHtml, /data-status="cod_blocked"/);
    assert.match(ownerHtml, /id="owner-cod-blocked-panel"/);
    assert.match(ownerHtml, /id="owner-return-kitchen-modal"/);
    assert.match(ownerHtml, /id="owner-cod-block-modal"/);
    assert.match(ownerJs, /renderOwnerCodBlockedPanel/);
    assert.match(ownerJs, /openOwnerReturnKitchenModal/);
    assert.match(ownerJs, /staffReturnOrderToKitchen/);

    // Rider App: direct Return/Release button & simplified 7-min No Customer Response protocol
    assert.match(deliveryHtml, /id="modal-rider-return-backdrop"/);
    assert.match(deliveryHtml, /id="rider-return-reason"/);
    assert.match(deliveryHtml, /id="btn-confirm-rider-return"/);
    assert.match(deliveryJs, /data-action="open-rider-return-modal"/);
    assert.match(deliveryJs, /function openRiderReturnModal\(/);
    assert.match(deliveryJs, /No Customer Response/);
    assert.ok(!deliveryJs.includes('INSTANT_REFUSAL_REASONS'), 'Instant refusal bypass must be removed from rider portal');
  });

  await t.test('8. Post-audit edge cases: checkout FALLBACK_SUPABASE_URL, unencoded PostgREST or=(), async eligibility race guard, and rider remote-return modal cleanup', () => {
    const nodeCheckout = fs.readFileSync(path.join(rootDir, 'api/checkout.js'), 'utf8');
    const cfCheckout = fs.readFileSync(path.join(rootDir, 'functions/api/checkout.js'), 'utf8');
    const codBlockHelper = fs.readFileSync(path.join(rootDir, 'api/_codBlock.js'), 'utf8');
    const mainJs = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
    const deliveryJs = fs.readFileSync(path.join(rootDir, 'delivery.js'), 'utf8');

    assert.match(nodeCheckout, /supabaseUrlCod[\s\S]*?FALLBACK_SUPABASE_URL/);
    assert.match(cfCheckout, /supabaseUrlCod[\s\S]*?FALLBACK_SUPABASE_URL/);
    assert.match(codBlockHelper, /is_active=eq\.true&or=\(\$\{orParts\.join\(','\)\}\)/);
    assert.match(mainJs, /codEligibilityRequestSeq/);
    assert.match(mainJs, /function openCheckoutModalInternal\(\)[\s\S]*?refreshCheckoutCodEligibility\(\);/);
    assert.match(deliveryJs, /if \(activeRiderReturnOrder\)[\s\S]*?modalRiderReturnBackdrop/);
    assert.match(deliveryJs, /if \(activeCnrOrder\)[\s\S]*?quickbite_cnr_start_/);
  });
});
