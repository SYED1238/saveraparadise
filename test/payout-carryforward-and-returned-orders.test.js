import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataService } from '../dataService.js';
import { createAdminToken } from '../api/_auth.js';
import { createAdminToken as createCloudflareAdminToken } from '../functions/api/_auth.js';
import adminStoreHandler from '../api/admin-store.js';
import { onRequest as cloudflareAdminStoreHandler } from '../functions/api/admin-store.js';
import orderActionHandler from '../api/order-action.js';
import { onRequest as cloudflareOrderActionHandler } from '../functions/api/order-action.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function createMockReqRes({ method = 'POST', headers = {}, body = null, url = '/api/admin-store' } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};
  const req = { method, url, query: {}, headers: { ...headers }, body };
  const res = {
    status(code) { statusCode = code; return this; },
    setHeader(k, v) { responseHeaders[k] = v; return this; },
    json(d) { responseData = d; return this; },
    end() { return this; },
    get statusCode() { return statusCode; },
    get responseData() { return responseData; }
  };
  return { req, res };
}

test('RIDER PAYOUT CARRY-FORWARD, FULL RETURN COMPENSATION & ADMIN-STORE PARITY SUITE', async (t) => {
  const storage = new Map();
  const mockLocalStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    clear: () => storage.clear()
  };

  t.beforeEach(() => {
    globalThis.localStorage = mockLocalStorage;
    mockLocalStorage.clear();
  });

  await t.test('1. Unpaid prior-day orders carry forward past 1:00 AM until Owner settles', () => {
    dataService.saveRiders([
      { pin: '4321', name: 'Hameed', phone: '9876543210', status: 'online', payoutPaidAt: null, payoutAmountPaid: 0, cashSettledAt: null }
    ]);
    dataService.savePayoutConfig({
      activeMethod: 'tiered_standard',
      tieredStandard: { basePay: 30, baseKm: 2, extraKmRate: 15 },
      undeliveredCompensation: { mode: 'full', customAmount: 20 }
    });

    const shiftStartMs = dataService.getShiftStartTimeMs();
    const yesterdayTs = shiftStartMs - (6 * 60 * 60 * 1000);
    const twoDaysAgoTs = shiftStartMs - (30 * 60 * 60 * 1000);

    dataService.saveOrders([
      {
        id: '#QB-9101',
        status: 'delivered',
        assignedRiderPin: '4321',
        paymentMethod: 'Online',
        total: '₹250',
        distanceKm: 4, // 30 + (4 - 2) * 15 = 60
        deliveredAt: twoDaysAgoTs,
        createdAt: twoDaysAgoTs - 900000
      },
      {
        id: '#QB-9102',
        status: 'delivered',
        assignedRiderPin: '4321',
        paymentMethod: 'Cash on Delivery (COD)',
        total: '₹300',
        distanceKm: 4, // 30 + (4 - 2) * 15 = 60
        deliveredAt: yesterdayTs,
        createdAt: yesterdayTs - 900000
      }
    ], { silent: true });

    const summary = dataService.getRiderPayoutSummary('4321');
    assert.equal(summary.hasUnpaidPriorShift, true, 'Must flag unpaid prior shift orders');
    assert.equal(summary.priorUnpaidCount, 2, 'Both prior-day trips must carry forward');
    assert.equal(summary.priorUnpaidBalance, 120);
    assert.equal(summary.payoutBalance, 120, 'Unpaid balance must not vanish after 1:00 AM rollover');
    assert.equal(summary.deliveredCount, 2);
    assert.equal(summary.todayDeliveredCount, 0);
    assert.equal(summary.isPaidToday, false);
  });

  await t.test('2. Tiered milestone order counts reset per operational shift while accumulating unpaid balance', () => {
    dataService.saveRiders([
      { pin: '4321', name: 'Hameed', status: 'online', payoutPaidAt: null, payoutAmountPaid: 0 }
    ]);
    dataService.savePayoutConfig({
      activeMethod: 'tiered_milestone',
      tieredMilestone: { basePay: 30, baseKm: 2, extraKmRate: 10, milestoneOrders: 2, surgeExtraKmRate: 20 },
      undeliveredCompensation: { mode: 'zero', customAmount: 20 }
    });

    const shiftStartMs = dataService.getShiftStartTimeMs();
    const yesterdayBase = shiftStartMs - (8 * 60 * 60 * 1000);
    const todayTs = shiftStartMs + (2 * 60 * 60 * 1000);

    dataService.saveOrders([
      {
        id: '#QB-9201',
        status: 'delivered',
        assignedRiderPin: '4321',
        distanceKm: 4, // Yesterday order #1 -> 30 + 2*10 = 50
        deliveredAt: yesterdayBase,
        createdAt: yesterdayBase - 600000
      },
      {
        id: '#QB-9202',
        status: 'delivered',
        assignedRiderPin: '4321',
        distanceKm: 4, // Yesterday order #2 -> 30 + 2*10 = 50
        deliveredAt: yesterdayBase + 1800000,
        createdAt: yesterdayBase + 1200000
      },
      {
        id: '#QB-9203',
        status: 'delivered',
        assignedRiderPin: '4321',
        distanceKm: 4, // Today order #1 -> resets shift index so still 30 + 2*10 = 50 (not surged)
        deliveredAt: todayTs,
        createdAt: todayTs - 600000
      }
    ], { silent: true });

    const summary = dataService.getRiderPayoutSummary('4321');
    assert.equal(summary.priorUnpaidCount, 2);
    assert.equal(summary.priorUnpaidBalance, 100);
    assert.equal(summary.todayDeliveredCount, 1);
    assert.equal(summary.payoutBalance, 150);
    assert.equal(summary.deliveredCount, 3);
  });

  await t.test('3. Customer-refused / returned (undelivered) order pays 100% in full mode with ₹0 COD cash liability', () => {
    dataService.saveRiders([
      { pin: '4321', name: 'Hameed', status: 'online', payoutPaidAt: null, cashSettledAt: null }
    ]);
    dataService.savePayoutConfig({
      activeMethod: 'tiered_standard',
      tieredStandard: { basePay: 30, baseKm: 2, extraKmRate: 15 },
      undeliveredCompensation: { mode: 'full', customAmount: 20 }
    });

    const shiftStartMs = dataService.getShiftStartTimeMs();
    const orderTs = shiftStartMs - (4 * 60 * 60 * 1000); // Carried from yesterday

    dataService.saveOrders([
      {
        id: '#QB-8027',
        status: 'undelivered',
        assignedRiderPin: '4321',
        paymentMethod: 'Cash on Delivery (COD)',
        total: '₹520',
        distanceKm: 5, // 30 + (5 - 2) * 15 = 75 full trip pay
        undeliveredAt: orderTs,
        updatedAt: orderTs,
        createdAt: orderTs - 1200000,
        cashCollected: 0,
        returnToKitchen: true
      }
    ], { silent: true });

    const payoutSummary = dataService.getRiderPayoutSummary('4321');
    assert.equal(payoutSummary.undeliveredCount, 1);
    assert.equal(payoutSummary.payoutBalance, 75, 'Full mode must award 100% of trip delivery pay');
    assert.equal(payoutSummary.hasUnpaidPriorShift, true);

    const cashSummary = dataService.getRiderCashSummary('4321');
    assert.equal(cashSummary.cashInHand, 0, 'Returned/undelivered order must hold ₹0 COD cash against rider');
  });

  await t.test('4. markRiderPayoutPaid and confirmRiderCashTaken guard clock drift and track post-settle orders', async () => {
    dataService.saveRiders([
      { pin: '4321', name: 'Hameed', status: 'online', payoutPaidAt: null, payoutAmountPaid: 0, cashSettledAt: null }
    ]);
    dataService.savePayoutConfig({
      activeMethod: 'tiered_standard',
      tieredStandard: { basePay: 30, baseKm: 2, extraKmRate: 15 },
      undeliveredCompensation: { mode: 'full', customAmount: 20 }
    });

    const skewedFutureTs = Date.now() + 90_000;
    dataService.saveOrders([
      {
        id: '#QB-9301',
        status: 'delivered',
        assignedRiderPin: '4321',
        paymentMethod: 'Cash on Delivery (COD)',
        total: '₹240',
        distanceKm: 4, // 60 payout
        deliveredAt: skewedFutureTs,
        createdAt: skewedFutureTs - 600000
      }
    ], { silent: true });

    const cashRes = dataService.confirmRiderCashTaken('4321');
    assert.equal(cashRes.success, true);
    if (cashRes.serverPromise) await cashRes.serverPromise.catch(() => {});
    const updatedCashRider = dataService.getRiders().find(r => r.pin === '4321');
    assert.ok(Number(updatedCashRider.cashSettledAt) > skewedFutureTs, 'cashSettledAt must advance past skewed order timestamp');
    assert.equal(dataService.getRiderCashSummary('4321').cashInHand, 0);

    const payRes = dataService.markRiderPayoutPaid('4321', '');
    assert.equal(payRes.success, true);
    if (payRes.serverPromise) await payRes.serverPromise.catch(() => {});
    const updatedPayRider = dataService.getRiders().find(r => r.pin === '4321');
    assert.ok(Number(updatedPayRider.payoutPaidAt) > skewedFutureTs, 'payoutPaidAt must advance past skewed order timestamp');
    assert.equal(updatedPayRider.payoutAmountPaid, 60);

    const summarySettled = dataService.getRiderPayoutSummary('4321');
    assert.equal(summarySettled.payoutBalance, 0);
    assert.equal(summarySettled.hasUnpaidPriorShift, false);
    assert.equal(summarySettled.isPaidToday, true);

    // Subsequent delivery after settlement accrues freshly without losing earlier paid status
    const postSettleTs = Number(updatedPayRider.payoutPaidAt) + 5000;
    const curOrders = dataService.getOrders();
    curOrders.push({
      id: '#QB-9302',
      status: 'delivered',
      assignedRiderPin: '4321',
      paymentMethod: 'Online',
      total: '₹190',
      deliveryDistanceKm: 2, // 30 payout
      deliveredAt: postSettleTs,
      createdAt: postSettleTs - 300000
    });
    dataService.saveOrders(curOrders, { silent: true });

    const summaryNext = dataService.getRiderPayoutSummary('4321');
    assert.equal(summaryNext.payoutBalance, 30);
    assert.equal(summaryNext.isPaidToday, true);
  });

  await t.test('5. Dual-API save_settings preserves Owner payoutConfig when Kitchen Admin saves partial/stale settings', async () => {
    const origUrl = process.env.SUPABASE_URL;
    const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const origFetch = globalThis.fetch;

    const existingOwnerSettings = {
      storeOpen: true,
      returnStockEveryDay: false,
      kmPayoutRate: 15,
      payoutConfig: {
        method: 'tiered_standard',
        tieredStandard: { basePay: 30, baseKm: 2, extraKmRate: 15 },
        undeliveredCompensation: { mode: 'full', customAmount: 20 }
      }
    };

    const upsertedPayloads = [];
    process.env.SUPABASE_URL = 'https://mock-sb.local';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';

    globalThis.fetch = async (url, init = {}) => {
      const urlStr = String(url);
      if (urlStr.includes('/rest/v1/store_settings')) {
        const method = String(init.method || 'GET').toUpperCase();
        if (method === 'GET') {
          return new Response(JSON.stringify({ settings: existingOwnerSettings }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
          const parsed = JSON.parse(init.body || '[]');
          upsertedPayloads.push(parsed);
          return new Response(JSON.stringify(parsed), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
      }
      if (urlStr.includes('/rest/v1/riders')) {
        const parsed = JSON.parse(init.body || '{}');
        upsertedPayloads.push({ riderPatch: parsed });
        return new Response(JSON.stringify([{ pin: '4321', ...parsed }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    try {
      const adminToken = createAdminToken('admin');
      const ownerToken = createAdminToken('owner');
      const cfAdminToken = createCloudflareAdminToken('admin', process.env);
      const cfOwnerToken = createCloudflareAdminToken('owner', process.env);

      // 5a. Node API: Admin saves returnStockEveryDay WITHOUT payoutConfig and with stale kmPayoutRate
      const { req: adminReq, res: adminRes } = createMockReqRes({
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: {
          action: 'save_settings',
          settings: { storeOpen: true, returnStockEveryDay: true, kmPayoutRate: 10 }
        }
      });
      await adminStoreHandler(adminReq, adminRes);
      assert.equal(adminRes.statusCode, 200);
      const nodeSaved = upsertedPayloads.pop()[0].settings;
      assert.equal(nodeSaved.returnStockEveryDay, true);
      assert.deepEqual(nodeSaved.payoutConfig, existingOwnerSettings.payoutConfig, 'Node API must preserve Owner payoutConfig on Admin save');
      assert.equal(nodeSaved.kmPayoutRate, 15, 'Node API must preserve Owner kmPayoutRate on Admin save');

      // 5b. Cloudflare Pages API: Admin save must behave identically
      const cfAdminReq = new Request('https://saveraparadise.com/api/admin-store', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${cfAdminToken}`
        },
        body: JSON.stringify({
          action: 'save_settings',
          settings: { storeOpen: false, returnStockEveryDay: true, kmPayoutRate: 10 }
        })
      });
      const cfAdminResp = await cloudflareAdminStoreHandler({ request: cfAdminReq, env: process.env });
      assert.equal(cfAdminResp.status, 200);
      const cfSaved = upsertedPayloads.pop()[0].settings;
      assert.equal(cfSaved.storeOpen, false);
      assert.deepEqual(cfSaved.payoutConfig, existingOwnerSettings.payoutConfig, 'CF Pages API must preserve Owner payoutConfig on Admin save');
      assert.equal(cfSaved.kmPayoutRate, 15, 'CF Pages API must preserve Owner kmPayoutRate on Admin save');

      // 5c. Owner role CAN update payoutConfig cleanly
      const newOwnerConfig = {
        activeMethod: 'tiered_standard',
        tieredStandard: { basePay: 35, baseKm: 2, extraKmRate: 18 },
        undeliveredCompensation: { mode: 'full', customAmount: 20 }
      };
      const cfOwnerReq = new Request('https://saveraparadise.com/api/admin-store', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${cfOwnerToken}`
        },
        body: JSON.stringify({
          action: 'save_settings',
          settings: { storeOpen: true, kmPayoutRate: 18, payoutConfig: newOwnerConfig }
        })
      });
      const cfOwnerResp = await cloudflareAdminStoreHandler({ request: cfOwnerReq, env: process.env });
      assert.equal(cfOwnerResp.status, 200);
      const cfOwnerSaved = upsertedPayloads.pop()[0].settings;
      assert.deepEqual(cfOwnerSaved.payoutConfig, newOwnerConfig, 'Owner role must update payoutConfig');
      assert.equal(cfOwnerSaved.kmPayoutRate, 18);

      // 5d. settle_rider_cash & record_rider_payout never overwrite riders.status
      const { req: settleReq, res: settleRes } = createMockReqRes({
        method: 'POST',
        headers: { authorization: `Bearer ${ownerToken}` },
        body: { action: 'settle_rider_cash', riderPin: '4321', settledAt: 1795000000000 }
      });
      await adminStoreHandler(settleReq, settleRes);
      assert.equal(settleRes.statusCode, 200);
      const cashPatch = upsertedPayloads.pop().riderPatch;
      assert.equal(cashPatch.cash_settled_at, 1795000000000);
      assert.equal(cashPatch.status, undefined, 'settle_rider_cash must not touch riders.status');

      const cfPayReq = new Request('https://saveraparadise.com/api/admin-store', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${cfOwnerToken}`
        },
        body: JSON.stringify({ action: 'record_rider_payout', riderPin: '4321', paidAt: 1795000005000, amount: 180 })
      });
      const cfPayResp = await cloudflareAdminStoreHandler({ request: cfPayReq, env: process.env });
      assert.equal(cfPayResp.status, 200);
      const payPatch = upsertedPayloads.pop().riderPatch;
      assert.equal(payPatch.payout_paid_at, 1795000005000);
      assert.equal(payPatch.payout_amount_paid, 180);
      assert.equal(payPatch.status, undefined, 'record_rider_payout must not touch riders.status');
    } finally {
      globalThis.fetch = origFetch;
      if (origUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = origUrl;
      if (origKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
    }
  });

  await t.test('6. Owner & Rider UI source contains full return option, settledLater check, and error recovery', () => {
    const ownerHtml = fs.readFileSync(path.resolve(rootDir, 'owner.html'), 'utf8');
    const ownerJs = fs.readFileSync(path.resolve(rootDir, 'owner.js'), 'utf8');
    const deliveryJs = fs.readFileSync(path.resolve(rootDir, 'delivery.js'), 'utf8');

    assert.match(ownerHtml, /<option value="full">/, 'owner.html must expose full 100% returned compensation option');
    assert.match(ownerJs, /const\s+settledLater\s*=/, 'owner.js historical view must track settlements made on a later day');
    assert.match(ownerJs, /hasUnpaidPriorShift/, 'owner.js must surface prior-shift unpaid payouts');
    assert.match(ownerJs, /res\.serverPromise\.catch/, 'owner.js must surface server errors if cash/payout persistence fails');
    assert.match(ownerJs, /prevCashSnapshot/, 'owner.js must roll back optimistic cash settlement if server rejects');
    assert.match(ownerJs, /prevPayoutSnapshot/, 'owner.js must roll back optimistic payout settlement if server rejects');
    assert.match(deliveryJs, /priorUnpaidCount/, 'delivery.js payout modal must note carried-forward unpaid trips');
    assert.match(deliveryJs, /summary\.isPaidToday\s*&&\s*summary\.payoutBalance\s*>\s*0/, 'delivery.js hero badge must show due balance when new orders accrue after settlement');
    assert.match(deliveryJs, /todayDeliveredCount/, 'delivery.js milestone badge must use current shift delivered count');
  });

  await t.test('7. End-to-end No Customer Response 7-min auto-return blocks early attempts, then forwards deliveredAt, clears doorstep wait, zeroes COD cash, and pays full fee across Dual-API', async () => {
    const origUrl = process.env.SUPABASE_URL;
    const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const origFetch = globalThis.fetch;
    const origWindow = globalThis.window;
    const origPortalType = dataService.portalType;
    const origSharedBroadcast = dataService.sharedBroadcastChannel;

    const nodeRiderToken = createAdminToken(3600000, 'rider', null, { riderPin: '4321' });
    globalThis.window = { location: { origin: 'https://saveraparadise.foodbliz.in' } };
    dataService.portalType = 'delivery';
    dataService.sharedBroadcastChannel = { send: async () => ({ status: 'ok' }) };
    mockLocalStorage.setItem('quickbite_rider_token', nodeRiderToken);

    dataService.saveRiders([
      { pin: '4321', name: 'Hameed', phone: '9876543210', status: 'online', payoutPaidAt: null, cashSettledAt: null }
    ]);
    dataService.savePayoutConfig({
      activeMethod: 'tiered_standard',
      tieredStandard: { basePay: 30, baseKm: 1, extraKmRate: 15 },
      undeliveredCompensation: { mode: 'full', customAmount: 20 }
    });
    const orderCreatedTs = Date.now() - 600_000;
    dataService.saveOrders([
      {
        id: '#QB-9401',
        status: 'on_the_way',
        assignedRiderPin: '4321',
        paymentMethod: 'Cash on Delivery (COD)',
        total: '₹450',
        distanceKm: 3.5, // 30 + (3.5 - 1) * 15 = 67.5
        riderWaitingAtDoorstep: true,
        waitingStartedAt: Date.now() - 5000,
        createdAt: orderCreatedTs
      }
    ], { silent: true });

    const clientPostedActions = [];
    const patchedOrderPayloads = [];
    const existingDbOrder = {
      id: '#QB-9401',
      status: 'on_the_way',
      step_index: 3,
      status_label: 'On the Way',
      assigned_rider_pin: '4321',
      payment_method: 'Cash on Delivery (COD)',
      payment_status: 'Pending',
      total: '₹450',
      numeric_total: 450,
      cash_collected: 0,
      is_paid_online: false,
      doorstep_upi: false,
      address_details: {
        distanceKm: 3.5,
        waitingStartedAt: Date.now() - 5000,
        riderWaitingAtDoorstep: true
      }
    };

    process.env.SUPABASE_URL = 'https://mock-sb.local';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';

    globalThis.fetch = async (url, init = {}) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/order-action')) {
        const payload = JSON.parse(init.body || '{}');
        clientPostedActions.push(payload);
        return new Response(JSON.stringify({ success: true, order: { id: '#QB-9401', status: 'undelivered' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (urlStr.includes('/rest/v1/orders')) {
        const method = String(init.method || 'GET').toUpperCase();
        if (method === 'GET') {
          return new Response(JSON.stringify(existingDbOrder), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (method === 'PATCH') {
          const patch = JSON.parse(init.body || '{}');
          patchedOrderPayloads.push(patch);
          return new Response(JSON.stringify([{ ...existingDbOrder, ...patch }]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    try {
      const updated = dataService.riderUndeliveredOrder('#QB-9401', {
        reason: 'No customer response after 7 mins doorstep wait',
        riderPin: '4321',
        returnToKitchen: true
      });
      assert.equal(updated.status, 'undelivered');
      assert.equal(updated.cashCollected, 0);
      assert.ok(Number(updated.undeliveredAt) > 0, 'undeliveredAt must be stamped');
      if (updated.serverPromise) await updated.serverPromise.catch(() => {});

      assert.equal(clientPostedActions.length, 1);
      assert.equal(clientPostedActions[0].status, 'undelivered');
      assert.equal(clientPostedActions[0].cancellationReason, 'No customer response after 7 mins doorstep wait');
      assert.equal(clientPostedActions[0].cashCollected, 0);
      assert.equal(clientPostedActions[0].deliveredAt, updated.undeliveredAt, 'deliveredAt must forward undeliveredAt');

      // Verify full compensation & ₹0 cash liability
      const payoutSummary = dataService.getRiderPayoutSummary('4321');
      assert.equal(payoutSummary.undeliveredCount, 1);
      assert.equal(payoutSummary.payoutBalance, 67.5);
      assert.equal(dataService.getRiderCashSummary('4321').cashInHand, 0);

      // Verify Node & Cloudflare Pages /api/order-action block early (<7 mins) rider undelivered and succeed after 7+ mins
      const cfRiderToken = createCloudflareAdminToken(3600000, 'rider', process.env, { riderPin: '4321' });

      const { req: earlyReq, res: earlyRes } = createMockReqRes({
        url: '/api/order-action',
        headers: { authorization: `Bearer ${nodeRiderToken}` },
        body: {
          action: 'update_status',
          orderId: '#QB-9401',
          status: 'undelivered',
          stepIndex: 4,
          deliveredAt: updated.undeliveredAt,
          cancellationReason: 'No customer response after 7 mins doorstep wait',
          cashCollected: 0
        }
      });
      await orderActionHandler(earlyReq, earlyRes);
      assert.equal(earlyRes.statusCode, 400);
      assert.equal(earlyRes.responseData?.code, 'DOORSTEP_WAIT_ACTIVE');

      existingDbOrder.address_details.waitingStartedAt = Date.now() - 425000;

      const { req: oaReq, res: oaRes } = createMockReqRes({
        url: '/api/order-action',
        headers: { authorization: `Bearer ${nodeRiderToken}` },
        body: {
          action: 'update_status',
          orderId: '#QB-9401',
          status: 'undelivered',
          stepIndex: 4,
          deliveredAt: updated.undeliveredAt,
          cancellationReason: 'No customer response after 7 mins doorstep wait',
          cashCollected: 0
        }
      });
      await orderActionHandler(oaReq, oaRes);
      assert.equal(oaRes.statusCode, 200);
      const nodePatch = patchedOrderPayloads.pop();
      assert.equal(nodePatch.status, 'undelivered');
      assert.equal(nodePatch.cash_collected, 0);
      assert.equal(nodePatch.delivered_at, updated.undeliveredAt);
      assert.equal(nodePatch.cancellation_reason, 'No customer response after 7 mins doorstep wait');
      assert.equal(nodePatch.address_details?.riderWaitingAtDoorstep, false);
      assert.equal(nodePatch.address_details?.waitingStartedAt, undefined);

      const cfOaReq = new Request('https://saveraparadise.foodbliz.in/api/order-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfRiderToken}` },
        body: JSON.stringify({
          action: 'update_status',
          orderId: '#QB-9401',
          status: 'undelivered',
          stepIndex: 4,
          deliveredAt: updated.undeliveredAt,
          cancellationReason: 'No customer response after 7 mins doorstep wait',
          cashCollected: 0
        })
      });
      const cfOaResp = await cloudflareOrderActionHandler({ request: cfOaReq, env: process.env });
      assert.equal(cfOaResp.status, 200);
      const cfPatch = patchedOrderPayloads.pop();
      assert.equal(cfPatch.status, 'undelivered');
      assert.equal(cfPatch.cash_collected, 0);
      assert.equal(cfPatch.delivered_at, updated.undeliveredAt);
      assert.equal(cfPatch.cancellation_reason, 'No customer response after 7 mins doorstep wait');
      assert.equal(cfPatch.address_details?.riderWaitingAtDoorstep, false);
      assert.equal(cfPatch.address_details?.waitingStartedAt, undefined);
    } finally {
      globalThis.fetch = origFetch;
      if (origWindow === undefined) delete globalThis.window;
      else globalThis.window = origWindow;
      dataService.portalType = origPortalType;
      dataService.sharedBroadcastChannel = origSharedBroadcast;
      if (origUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = origUrl;
      if (origKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
    }
  });

  await t.test('8. Concurrent recent sync + loadOrderHistory(true) awaits real history load and keeps >2-day unpaid orders', async () => {
    const origFetch = globalThis.fetch;
    const origWindow = globalThis.window;
    const origSessionStorage = globalThis.sessionStorage;
    const origPortalType = dataService.portalType;
    const origHasHist = dataService._hasLoadedFullOrderHistory;
    const origSync = dataService._isSyncingOrders;
    const origSyncMode = dataService._isSyncingOrderMode;
    const origPendingHist = dataService._pendingHistoryResync;
    const origPendingHistPromise = dataService._pendingHistoryResyncPromise;
    const origPendingOrders = dataService._pendingOrdersResync;
    const origLastSync = dataService._lastOrdersSyncTime;
    const origLastVer = dataService._lastOrdersSyncVersion;
    const origLastHistVer = dataService._lastHistoryOrdersSyncVersion;
    const origGetOrders = dataService.getOrders.bind(dataService);
    const origGetRiders = dataService.getRiders.bind(dataService);
    const origIsAuth = dataService.isStaffAuthorized.bind(dataService);
    const prevOrders = JSON.parse(JSON.stringify(dataService.getOrders() || []));
    const prevRiders = JSON.parse(JSON.stringify(dataService.getRiders() || []));
    const prevToken = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('quickbite_owner_token') : null;

    try {
      const sessMap = new Map();
      if (typeof globalThis.sessionStorage === 'undefined') {
        globalThis.sessionStorage = {
          getItem: (k) => sessMap.has(k) ? sessMap.get(k) : null,
          setItem: (k, v) => sessMap.set(k, String(v)),
          removeItem: (k) => sessMap.delete(k)
        };
      }
      globalThis.window = { location: { origin: 'https://saveraparadise.foodbliz.in', hostname: 'saveraparadise.foodbliz.in' }, sessionStorage: globalThis.sessionStorage };
      dataService.portalType = 'owner';
      dataService._hasLoadedFullOrderHistory = false;
      dataService._isSyncingOrders = null;
      dataService._isSyncingOrderMode = null;
      dataService._pendingHistoryResync = false;
      dataService._pendingHistoryResyncPromise = null;
      dataService._pendingOrdersResync = false;
      dataService._lastOrdersSyncTime = 0;
      dataService._lastOrdersSyncVersion = null;
      dataService._lastHistoryOrdersSyncVersion = null;
      dataService.isStaffAuthorized = () => true;
      sessionStorage.setItem('quickbite_owner_token', 'test-owner-token');

      const now = Date.now();
      const fiveDaysAgo = now - 5 * 24 * 60 * 60 * 1000;
      const riderPin = '1748';
      dataService.saveRiders([
        { pin: riderPin, name: 'Kiran N', status: 'offline', payoutPaidAt: null, cashSettledAt: null, cashTakenAt: null }
      ]);
      dataService.saveOrders([]);

      let resolveRecent;
      const recentGate = new Promise(r => { resolveRecent = r; });
      const callModes = [];

      globalThis.fetch = async (url, init = {}) => {
        const u = String(url || '');
        if (u.includes('/api/order-action')) {
          const body = JSON.parse(init.body || '{}');
          callModes.push(body.mode || 'unknown');
          if (body.mode === 'recent') {
            await recentGate;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                mode: 'recent',
                version: '1_abc',
                cutoffMs: now - 52 * 60 * 60 * 1000,
                orders: [{
                  id: '#QB-REC-1',
                  status: 'delivered',
                  created_at: now - 60 * 60 * 1000,
                  delivered_at: now - 30 * 60 * 1000,
                  assigned_rider_pin: riderPin,
                  assigned_rider_name: 'Kiran N',
                  payment_method: 'online',
                  is_paid_online: true,
                  total: 250,
                  address_details: { distanceKm: 3.5 }
                }]
              })
            };
          }
          if (body.mode === 'history') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                mode: 'history',
                version: '2_def',
                cutoffMs: null,
                orders: [
                  {
                    id: '#QB-REC-1',
                    status: 'delivered',
                    created_at: now - 60 * 60 * 1000,
                    delivered_at: now - 30 * 60 * 1000,
                    assigned_rider_pin: riderPin,
                    assigned_rider_name: 'Kiran N',
                    payment_method: 'online',
                    is_paid_online: true,
                    total: 250,
                    address_details: { distanceKm: 3.5 }
                  },
                  {
                    id: '#QB-HIST-5D',
                    status: 'delivered',
                    created_at: fiveDaysAgo,
                    delivered_at: fiveDaysAgo + 30 * 60 * 1000,
                    assigned_rider_pin: riderPin,
                    assigned_rider_name: 'Kiran N',
                    payment_method: 'cod',
                    is_paid_online: false,
                    total: 420,
                    address_details: { distanceKm: 5.0 }
                  }
                ]
              })
            };
          }
        }
        return { ok: true, status: 200, json: async () => ({ success: true, orders: [] }) };
      };

      const pRecent = dataService.syncOrdersFromSupabase(true);
      const pHistory = dataService.loadOrderHistory(true);
      let historyResolvedEarly = false;
      pHistory.then(() => { historyResolvedEarly = true; });
      await new Promise(r => setTimeout(r, 20));
      assert.equal(historyResolvedEarly, false, 'loadOrderHistory must wait until queued history request finishes');

      resolveRecent();
      const [recentRes, historyRes] = await Promise.all([pRecent, pHistory]);
      assert.ok(Array.isArray(recentRes));
      assert.ok(Array.isArray(historyRes));
      assert.deepEqual(callModes, ['recent', 'history']);
      assert.equal(dataService._hasLoadedFullOrderHistory, true);
      assert.ok(historyRes.some(o => o.id === '#QB-HIST-5D'), '5-day-old unpaid order must be in awaited history result');

      const payout = dataService.getRiderPayoutSummary(riderPin);
      assert.equal(payout.deliveredCount, 2, 'Both recent and 5-day-old unpaid orders must count toward rider payout');
      const cash = dataService.getRiderCashSummary(riderPin);
      assert.equal(cash.cashInHand, 420, '5-day-old unsettled COD must remain in rider cash-in-hand');
    } finally {
      globalThis.fetch = origFetch;
      if (origWindow === undefined) delete globalThis.window;
      else globalThis.window = origWindow;
      if (origSessionStorage === undefined) delete globalThis.sessionStorage;
      else globalThis.sessionStorage = origSessionStorage;
      dataService.portalType = origPortalType;
      dataService._hasLoadedFullOrderHistory = origHasHist;
      dataService._isSyncingOrders = origSync;
      dataService._isSyncingOrderMode = origSyncMode;
      dataService._pendingHistoryResync = origPendingHist;
      dataService._pendingHistoryResyncPromise = origPendingHistPromise;
      dataService._pendingOrdersResync = origPendingOrders;
      dataService._lastOrdersSyncTime = origLastSync;
      dataService._lastOrdersSyncVersion = origLastVer;
      dataService._lastHistoryOrdersSyncVersion = origLastHistVer;
      dataService.getOrders = origGetOrders;
      dataService.getRiders = origGetRiders;
      dataService.isStaffAuthorized = origIsAuth;
      dataService.saveOrders(prevOrders);
      dataService.saveRiders(prevRiders);
      if (typeof sessionStorage !== 'undefined') {
        if (prevToken === null) sessionStorage.removeItem('quickbite_owner_token');
        else sessionStorage.setItem('quickbite_owner_token', prevToken);
      }
    }
  });

  await t.test('9. Recent poll retains unsettled >2-day rider payout & COD orders across reloads until owner settles', async () => {
    const origFetch = globalThis.fetch;
    const origWindow = globalThis.window;
    const origSessionStorage = globalThis.sessionStorage;
    const origPortalType = dataService.portalType;
    const origHasHist = dataService._hasLoadedFullOrderHistory;
    const origLastSync = dataService._lastOrdersSyncTime;
    const origLastVer = dataService._lastOrdersSyncVersion;
    const origIsAuth = dataService.isStaffAuthorized.bind(dataService);
    const prevOrders = JSON.parse(JSON.stringify(dataService.getOrders() || []));
    const prevRiders = JSON.parse(JSON.stringify(dataService.getRiders() || []));
    const prevToken = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('quickbite_owner_token') : null;

    try {
      const sessMap = new Map();
      if (typeof globalThis.sessionStorage === 'undefined') {
        globalThis.sessionStorage = {
          getItem: (k) => sessMap.has(k) ? sessMap.get(k) : null,
          setItem: (k, v) => sessMap.set(k, String(v)),
          removeItem: (k) => sessMap.delete(k)
        };
      }
      globalThis.window = { location: { origin: 'https://saveraparadise.foodbliz.in', hostname: 'saveraparadise.foodbliz.in' }, sessionStorage: globalThis.sessionStorage };
      const now = Date.now();
      const fiveDaysAgo = now - 5 * 24 * 60 * 60 * 1000;
      const sixDaysAgo = now - 6 * 24 * 60 * 60 * 1000;
      const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
      const fourDaysAgo = now - 4 * 24 * 60 * 60 * 1000;

      dataService.portalType = 'owner';
      dataService._hasLoadedFullOrderHistory = false; // simulates page reload before loadOrderHistory completes
      dataService._lastOrdersSyncTime = 0;
      dataService._lastOrdersSyncVersion = null;
      dataService.isStaffAuthorized = () => true;
      sessionStorage.setItem('quickbite_owner_token', 'test-owner-token');

      dataService.saveRiders([
        { pin: '1748', name: 'Kiran N', status: 'offline', payoutPaidAt: null, cashSettledAt: null, cashTakenAt: null },
        { pin: '4041', name: 'Seenu', status: 'online', payoutPaidAt: fourDaysAgo, cashSettledAt: fourDaysAgo, cashTakenAt: fourDaysAgo }
      ]);

      dataService.saveOrders([
        {
          id: '#QB-UNPAID-COD-5D',
          status: 'delivered',
          createdAt: fiveDaysAgo,
          deliveredAt: fiveDaysAgo + 600000,
          assignedRiderPin: '1748',
          assignedRiderName: 'Kiran N',
          paymentMethod: 'cod',
          isPaidOnline: false,
          total: 350,
          addressDetails: { distanceKm: 4.0 }
        },
        {
          id: '#QB-UNPAID-PAY-6D',
          status: 'delivered',
          createdAt: sixDaysAgo,
          deliveredAt: sixDaysAgo + 600000,
          assignedRiderPin: '1748',
          assignedRiderName: 'Kiran N',
          paymentMethod: 'online',
          isPaidOnline: true,
          total: 200,
          addressDetails: { distanceKm: 3.0 }
        },
        {
          id: '#QB-SETTLED-7D',
          status: 'delivered',
          createdAt: sevenDaysAgo,
          deliveredAt: sevenDaysAgo + 600000,
          assignedRiderPin: '4041',
          assignedRiderName: 'Seenu',
          paymentMethod: 'cod',
          isPaidOnline: false,
          total: 180,
          addressDetails: { distanceKm: 2.0 }
        },
        {
          id: '#QB-CANCELLED-5D',
          status: 'cancelled',
          createdAt: fiveDaysAgo,
          assignedRiderPin: '1748',
          paymentMethod: 'cod',
          total: 100
        }
      ]);

      globalThis.fetch = async (url) => {
        if (String(url).includes('/api/order-action')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              mode: 'recent',
              version: '1_rec',
              cutoffMs: now - 52 * 60 * 60 * 1000,
              orders: [{
                id: '#QB-TODAY-ONLY',
                status: 'delivered',
                created_at: now - 600000,
                delivered_at: now - 300000,
                assigned_rider_pin: '4041',
                assigned_rider_name: 'Seenu',
                payment_method: 'online',
                is_paid_online: true,
                total: 150,
                address_details: { distanceKm: 2.5 }
              }]
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      };

      const merged = await dataService.syncOrdersFromSupabase(true);
      const ids = new Set(merged.map(o => o.id));
      assert.ok(ids.has('#QB-TODAY-ONLY'), 'Recent order from server should be included');
      assert.ok(ids.has('#QB-UNPAID-COD-5D'), '5-day-old unsettled COD order MUST NOT be wiped by recent poll');
      assert.ok(ids.has('#QB-UNPAID-PAY-6D'), '6-day-old unpaid payout order MUST NOT be wiped by recent poll');
      assert.equal(ids.has('#QB-SETTLED-7D'), false, 'Already-settled 7-day-old order can be pruned after 52h window');
      assert.equal(ids.has('#QB-CANCELLED-5D'), false, 'Old cancelled order should be pruned');

      // String epoch timestamps on payoutPaidAt / cashSettledAt must still work cleanly
      dataService.saveRiders([
        { pin: '1748', name: 'Kiran N', status: 'offline', payoutPaidAt: String(sixDaysAgo - 10000), cashSettledAt: String(fourDaysAgo), cashTakenAt: String(fourDaysAgo) }
      ]);
      const cashAfterTaken = dataService.getRiderCashSummary('1748');
      assert.equal(cashAfterTaken.cashInHand, 0, 'CashTaken numeric string timestamp older-than-check settles COD cleanly');
      const payoutStillDue = dataService.getRiderPayoutSummary('1748');
      assert.equal(payoutStillDue.deliveredCount, 2, 'Orders delivered AFTER string payoutPaidAt remain unpaid regardless of age');
    } finally {
      globalThis.fetch = origFetch;
      if (origWindow === undefined) delete globalThis.window;
      else globalThis.window = origWindow;
      if (origSessionStorage === undefined) delete globalThis.sessionStorage;
      else globalThis.sessionStorage = origSessionStorage;
      dataService.portalType = origPortalType;
      dataService._hasLoadedFullOrderHistory = origHasHist;
      dataService._lastOrdersSyncTime = origLastSync;
      dataService._lastOrdersSyncVersion = origLastVer;
      dataService.isStaffAuthorized = origIsAuth;
      dataService.saveOrders(prevOrders);
      dataService.saveRiders(prevRiders);
      if (typeof sessionStorage !== 'undefined') {
        if (prevToken === null) sessionStorage.removeItem('quickbite_owner_token');
        else sessionStorage.setItem('quickbite_owner_token', prevToken);
      }
    }
  });

  await t.test('10. Dual API order-action recent filter covers delivered_at and Owner/Rider code checks prevent false Settled', async () => {
    const apiOrderActionSrc = fs.readFileSync(path.resolve(rootDir, 'api/order-action.js'), 'utf8');
    const cfOrderActionSrc = fs.readFileSync(path.resolve(rootDir, 'functions/api/order-action.js'), 'utf8');
    const ownerJsSrc = fs.readFileSync(path.resolve(rootDir, 'owner.js'), 'utf8');
    const deliveryJsSrc = fs.readFileSync(path.resolve(rootDir, 'delivery.js'), 'utf8');

    for (const src of [apiOrderActionSrc, cfOrderActionSrc]) {
      assert.match(src, /created_at\.gte\.\$\{recentCutoffMs\},delivered_at\.gte\.\$\{recentCutoffMs\}/);
      assert.match(src, /o\.delivered_at \|\| ''/);
      assert.match(src, /supplementalHistoryFetched/);
      assert.match(src, /eq\('assigned_rider_pin', riderPin\)/);
    }

    assert.match(ownerJsSrc, /parseOrderTimestampMs\(r\.payoutPaidAt \?\? r\.payout_paid_at\)/);
    assert.match(ownerJsSrc, /\(!maxPeriodOrderTs \|\| paidTs >= maxPeriodOrderTs\)/);
    assert.match(ownerJsSrc, /const actuallyLoaded = hasTrackableFlag \? Boolean\(dataService\._hasLoadedFullOrderHistory\) : true;/);
    assert.match(ownerJsSrc, /Prior shifts unsynced/);

    assert.doesNotMatch(
      deliveryJsSrc.slice(deliveryJsSrc.indexOf('function maybeSyncRiderSettlementHistory'), deliveryJsSrc.indexOf('async function syncRiderSettlementModalData')),
      /!dataService\.isRiderOnBreakIdle\(\)/
    );
    assert.match(deliveryJsSrc, /async function syncRiderPortalDataWithHistory\(/);
    assert.match(deliveryJsSrc, /if \(target === 'earnings'\) \{\s*maybeSyncRiderSettlementHistory\(\);\s*\}/);
  });
});
