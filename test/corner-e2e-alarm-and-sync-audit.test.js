import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createAdminToken as createNodeAdminToken } from '../api/_auth.js';
import { createAdminToken as createCfAdminToken } from '../functions/api/_auth.js';
import nodeOrderActionHandler from '../api/order-action.js';
import { onRequest as cfOrderActionHandler } from '../functions/api/order-action.js';
import nodeAdminStoreHandler, { invalidatePublicMenuCache as nodeInvalidatePublicMenuCache } from '../api/admin-store.js';
import { onRequest as cfAdminStoreHandler, invalidatePublicMenuCache as cfInvalidatePublicMenuCache } from '../functions/api/admin-store.js';
import {
  applyCornerLobbyTransition,
  mergeMonotonicCornerStatuses,
  computeCornerUnsettledAndLedger
} from '../api/_corners.js';
import {
  applyCornerLobbyTransition as cfApplyCornerLobbyTransition,
  mergeMonotonicCornerStatuses as cfMergeMonotonicCornerStatuses,
  computeCornerUnsettledAndLedger as cfComputeCornerUnsettledAndLedger
} from '../functions/api/_corners.js';
import { clearStaffSession } from '../securityUtils.js';
import { splitOrderMainVsCornerAmount } from '../owner.js';

const rootDir = process.cwd();

function readProjectFile(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8');
}

function createMockReqRes({ method = 'POST', headers = {}, body = {}, query = {}, url = '/api/order-action', sb = null } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};
  const req = { method, headers: { ...headers }, body, query, url, ...(sb ? { sb } : {}) };
  const res = {
    setHeader(k, v) { responseHeaders[k.toLowerCase()] = v; return this; },
    status(c) { statusCode = c; return this; },
    json(d) { responseData = d; return this; },
    end() { return this; },
    get statusCode() { return statusCode; },
    get data() { return responseData; },
    get headers() { return responseHeaders; }
  };
  return { req, res };
}

function createCfContext({ url = 'https://saveraparadise.foodbliz.in/api/order-action', method = 'POST', headers = {}, body = null, sb = null } = {}) {
  return {
    request: new Request(url, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: method !== 'GET' && body !== null ? JSON.stringify(body) : undefined
    }),
    env: { NODE_ENV: 'test', SESSION_SECRET: process.env.SESSION_SECRET },
    ...(sb ? { sb } : {})
  };
}

test('CORNER E2E ALARM, ANDROID FGS, KITCHEN/RIDER SYNC & DUAL-API AUDIT SUITE', async (t) => {
  const prevSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_secure_key!';

  try {
    const adminToken = createNodeAdminToken(undefined, 'admin');
    const cfAdminToken = createCfAdminToken(undefined, 'admin', { SESSION_SECRET: process.env.SESSION_SECRET });
    const riderToken = createNodeAdminToken(undefined, 'rider', { riderPin: '2233' });
    const cfRiderToken = createCfAdminToken(undefined, 'rider', { SESSION_SECRET: process.env.SESSION_SECRET }, { riderPin: '2233' });
    const fastFoodToken = createNodeAdminToken(undefined, 'corner', { cornerId: 'fast-food' });
    const cfFastFoodToken = createCfAdminToken(undefined, 'corner', { SESSION_SECRET: process.env.SESSION_SECRET }, { cornerId: 'fast-food' });
    const juiceToken = createNodeAdminToken(undefined, 'corner', { cornerId: 'fresh-juice' });

    await t.test('1. Logout clearStaffSession(corner) clears AndroidNative active_corner_id, token, and stops ringing alarm', () => {
      const origWindow = globalThis.window;
      const calls = [];
      globalThis.window = {
        AndroidNative: {
          setStaffAuthToken: (v) => calls.push(['token', v]),
          setCornerId: (v) => calls.push(['cornerId', v]),
          stopAlarm: () => calls.push(['stopAlarm'])
        }
      };
      try {
        clearStaffSession('corner');
        assert.deepStrictEqual(calls, [
          ['token', ''],
          ['cornerId', ''],
          ['stopAlarm']
        ]);
      } finally {
        if (origWindow === undefined) delete globalThis.window;
        else globalThis.window = origWindow;
      }
    });

    await t.test('2. corner.js & Android native classes wire FGS alarm stop/ack, corner-order prefix, gesture recovery & auth cleanup', () => {
      const cornerJs = readProjectFile('corner.js');
      const monitorSvc = readProjectFile('android/app/src/main/java/com/sascrispy/portal/OrderMonitorService.java');
      const webAppIf = readProjectFile('android/app/src/main/java/com/sascrispy/portal/WebAppInterface.java');
      const adminJs = readProjectFile('admin.js');
      const deliveryJs = readProjectFile('delivery.js');

      assert.match(cornerJs, /window\.__syncNativeAcknowledgedAlarms\s*=/);
      assert.match(cornerJs, /window\.__stopKitchenAlarmFromNative\s*=/);
      assert.match(cornerJs, /window\.AndroidNative\.acknowledgeOrderAlarm/);
      assert.match(cornerJs, /window\.AndroidNative\.stopAlarm/);
      assert.match(cornerJs, /window\.AndroidNative\.setRestaurantBaseUrl/);
      assert.match(cornerJs, /cornerFallbackAlarmInterval/);
      assert.match(cornerJs, /pendingCornerAudioUnlock/);
      assert.match(cornerJs, /unlockAudioContext\(\)/);
      assert.match(cornerJs, /if\s*\(soundEnabled\s*&&\s*!isCornerAlarmRinging\)/);
      assert.match(cornerJs, /data-next-status="accepted"/);
      assert.match(cornerJs, /corner-confirm-reject-btn/);
      assert.match(cornerJs, /res\.status === 401/);

      // Security/privacy guard preserved
      assert.ok(!cornerJs.includes('customerPhone'));
      assert.ok(!cornerJs.includes('deliveryAddress'));
      assert.ok(!cornerJs.includes('ownerMarkup'));
      assert.ok(!cornerJs.includes('owner_markup'));

      // Android native corner alarm & session hygiene
      assert.ok(monitorSvc.includes('"corner-order-"'), 'OrderMonitorService stripNotificationPrefix must include corner-order-');
      assert.match(monitorSvc, /String normalized = stripNotificationPrefix\(rawTag\);/);
      assert.match(monitorSvc, /savedCornerId == null \|\| savedCornerId\.trim\(\)\.isEmpty\(\) \|\| staffTok == null \|\| staffTok\.trim\(\)\.isEmpty\(\)/);
      assert.match(monitorSvc, /responseCode == 401 \|\| responseCode == 403/);
      assert.ok(webAppIf.includes('tag.startsWith("corner-order-")'), 'WebAppInterface isKitchenAlert must recognize corner-order- tags');
      assert.match(webAppIf, /if \(cornerId == null \|\| cornerId\.trim\(\)\.isEmpty\(\)\)[\s\S]*?stopNativeAlarm/);

      // Kitchen & Rider corner feedback wiring
      assert.match(adminJs, /getOrderRejectedCornerSlots/);
      assert.match(adminJs, /btn-cancel-rejected-corner/);
      assert.match(deliveryJs, /renderRiderCornerStatusChips/);
    });

    await t.test('3. Dual-API corner_poll enforces closed-corner silence even in snapshot/simulateCorners & clears rejected/cancelled orders', async () => {
      const closedCorners = [
        { id: 'fast-food', name: 'Fast Food', corner_type: 'outside', is_enabled_by_kitchen: false, is_open_by_corner: true }
      ];
      const pendingOrder = {
        id: '#CP-101',
        status: 'pending',
        order_scope: 'outside_only',
        corner_statuses: { 'fast-food': { status: 'pending', cornerId: 'fast-food' } },
        items: [{ id: 'd1', name: 'Momos', cornerId: 'fast-food', cornerPrice: 80, ownerMarkup: 20, price: 100, quantity: 1 }],
        created_at: Date.now()
      };

      const { req: nReq, res: nRes } = createMockReqRes({
        headers: { authorization: `Bearer ${fastFoodToken}` },
        body: { action: 'corner_poll', simulateOrders: [pendingOrder], simulateCorners: closedCorners }
      });
      await nodeOrderActionHandler(nReq, nRes);
      assert.strictEqual(nRes.statusCode, 200);
      assert.deepStrictEqual(nRes.data, [], 'Node corner_poll must return [] when corner is closed/disabled');

      const cfRes = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${cfFastFoodToken}` },
        body: { action: 'corner_poll', simulateOrders: [pendingOrder], simulateCorners: closedCorners }
      }));
      assert.strictEqual(cfRes.status, 200);
      assert.deepStrictEqual(await cfRes.json(), [], 'CF corner_poll must return [] when corner is closed/disabled');

      // Rejected / cancelled orders never trigger corner_poll alerts
      const rejectedOrder = {
        ...pendingOrder,
        corner_statuses: { 'fast-food': { status: 'rejected', cornerId: 'fast-food', rejectionReason: 'Sold out' } }
      };
      const { req: nRejReq, res: nRejRes } = createMockReqRes({
        headers: { authorization: `Bearer ${fastFoodToken}` },
        body: { action: 'corner_poll', simulateOrders: [rejectedOrder] }
      });
      await nodeOrderActionHandler(nRejReq, nRejRes);
      assert.deepStrictEqual(nRejRes.data, []);
    });

    await t.test('4. Dual-API _corners accept+prepMins, multi-corner monotonic merge & mixed rejection exclusion from payouts', () => {
      const mixedOrder = {
        id: '#MX-500',
        status: 'cooking',
        order_scope: 'mixed',
        corner_statuses: {
          main: { status: 'cooking', updatedAt: 1000 },
          'fast-food': { status: 'pending', cornerName: 'Fast Food', handoverMode: 'bring_to_savera', updatedAt: 1000 }
        }
      };

      const nodeAcc = applyCornerLobbyTransition(mixedOrder, 'fast-food', 'accepted', 2000, { prepMins: 20 });
      const cfAcc = cfApplyCornerLobbyTransition(mixedOrder, 'fast-food', 'accepted', 2000, { prepMins: 20 });
      assert.deepStrictEqual(nodeAcc, cfAcc);
      assert.strictEqual(nodeAcc.cornerStatuses['fast-food'].status, 'accepted');
      assert.strictEqual(nodeAcc.cornerStatuses['fast-food'].prepMins, 20);
      assert.strictEqual(nodeAcc.nextOrderStatus, 'cooking');

      // Concurrent update: main finished first (ready @ 2500), fast-food accepted (@ 2000) -> monotonic merge keeps BOTH!
      const mainReady = {
        main: { status: 'ready', updatedAt: 2500 },
        'fast-food': { status: 'pending', cornerName: 'Fast Food', updatedAt: 1000 }
      };
      const mergedNode = mergeMonotonicCornerStatuses(mainReady, nodeAcc.cornerStatuses);
      const mergedCf = cfMergeMonotonicCornerStatuses(mainReady, cfAcc.cornerStatuses);
      assert.deepStrictEqual(mergedNode, mergedCf);
      assert.strictEqual(mergedNode.main.status, 'ready', 'Main ready status must not be clobbered by concurrent corner update');
      assert.strictEqual(mergedNode['fast-food'].status, 'accepted', 'Corner accepted status must not be lost');
      assert.strictEqual(mergedNode['fast-food'].prepMins, 20);

      // Rejection on outside_only auto-cancels; rejection on mixed blocks ready_for_pickup
      const rejMixed = applyCornerLobbyTransition(mixedOrder, 'fast-food', 'rejected', 3000, { reason: 'Out of paneer' });
      assert.strictEqual(rejMixed.hasRejection, true);
      assert.strictEqual(rejMixed.isFullCornerCancellation, false);
      assert.strictEqual(rejMixed.lobbyReady, false);
      assert.notStrictEqual(rejMixed.nextOrderStatus, 'ready_for_pickup');

      const deliveredWithRejectedSlot = [
        {
          id: '#MX-REJ-DELIV',
          status: 'delivered',
          created_at: Date.now(),
          order_scope: 'mixed',
          corner_statuses: {
            main: { status: 'ready' },
            'fast-food': { status: 'rejected', rejectionReason: 'Sold out' }
          },
          items: [
            { id: 'm1', name: 'Biryani', price: 200, quantity: 1 },
            { id: 'c1', name: 'Roll', cornerId: 'fast-food', cornerType: 'outside', cornerPrice: 80, ownerMarkup: 20, price: 100, quantity: 1 }
          ],
          address_details: {
            cornerAccounting: {
              'fast-food': { cornerType: 'outside', cornerBaseTotal: 80, ownerMarkupTotal: 20, cornerDeduction: 0, netCornerShare: 80 }
            }
          },
          total: '₹200'
        }
      ];
      const ledgerNode = computeCornerUnsettledAndLedger(deliveredWithRejectedSlot, [{ id: 'fast-food', name: 'Fast Food', corner_type: 'outside', default_software_fee: 30 }], [], []);
      const ledgerCf = cfComputeCornerUnsettledAndLedger(deliveredWithRejectedSlot, [{ id: 'fast-food', name: 'Fast Food', corner_type: 'outside', default_software_fee: 30 }], [], []);
      assert.strictEqual(ledgerNode.corners[0].unsettledOrderCount, 0, 'Rejected corner must never be credited in payouts');
      assert.strictEqual(ledgerCf.corners[0].unsettledOrderCount, 0);

      const ownerSplit = splitOrderMainVsCornerAmount(deliveredWithRejectedSlot[0]);
      assert.strictEqual(ownerSplit.outsidePassThrough, 0, 'Owner splitOrderMainVsCornerAmount must exclude rejected corner slot');
    });

    await t.test('5. Dual-API corner_order_action handles outside_only reject + online refund & multi_corner rider geofence parity', async () => {
      const paidOutsideOrder = {
        id: '#OUT-REJ-1',
        status: 'pending',
        order_scope: 'outside_only',
        pickup_location_type: 'outside_corner',
        pickup_corner_id: 'fast-food',
        is_paid_online: true,
        payment_status: 'Paid',
        cf_order_id: 'cf_out_1',
        items: [{ id: 'd1', name: 'Momos', cornerId: 'fast-food', cornerType: 'outside', cornerPrice: 90, ownerMarkup: 20, price: 110, quantity: 1 }],
        corner_statuses: { 'fast-food': { status: 'pending', cornerId: 'fast-food', cornerName: 'Fast Food' } }
      };

      const { req: nRejReq, res: nRejRes } = createMockReqRes({
        headers: { authorization: `Bearer ${fastFoodToken}` },
        body: {
          action: 'corner_order_action',
          orderId: '#OUT-REJ-1',
          cornerStatus: 'rejected',
          reason: 'Stove maintenance',
          simulateOrders: [{ ...paidOutsideOrder }]
        }
      });
      await nodeOrderActionHandler(nRejReq, nRejRes);
      assert.strictEqual(nRejRes.statusCode, 200);
      assert.strictEqual(nRejRes.data.isFullCornerCancellation, true);
      assert.strictEqual(nRejRes.data.order.status, 'cancelled');
      assert.strictEqual(nRejRes.data.rawOrder.cf_payment_status, 'REFUND_INITIATED');

      const cfRejRes = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${cfFastFoodToken}` },
        body: {
          action: 'corner_order_action',
          orderId: '#OUT-REJ-1',
          cornerStatus: 'rejected',
          reason: 'Stove maintenance',
          simulateOrders: [{ ...paidOutsideOrder }]
        }
      }));
      assert.strictEqual(cfRejRes.status, 200);
      const cfRejJson = await cfRejRes.json();
      assert.strictEqual(cfRejJson.isFullCornerCancellation, true);
      assert.strictEqual(cfRejJson.order.status, 'cancelled');
      assert.strictEqual(cfRejJson.rawOrder.cf_payment_status, 'REFUND_INITIATED');

      // Cross-corner isolation: juice corner cannot reject fast-food order -> 403
      const { req: crossReq, res: crossRes } = createMockReqRes({
        headers: { authorization: `Bearer ${juiceToken}` },
        body: { action: 'corner_order_action', orderId: '#OUT-REJ-1', cornerStatus: 'rejected', simulateOrders: [{ ...paidOutsideOrder }] }
      });
      await nodeOrderActionHandler(crossReq, crossRes);
      assert.strictEqual(crossRes.statusCode, 403);

      // multi_corner pickup_corner_id geofence alignment (5.5km away from restaurant at corner coords)
      const remoteCorners = [
        { id: 'fast-food', name: 'Remote Fast Food', corner_type: 'outside', lat: 12.7750, lng: 77.2812 }
      ];
      const multiCornerOrder = {
        id: '#MC-501',
        status: 'ready_for_pickup',
        order_scope: 'outside_only',
        pickup_location_type: 'multi_corner',
        pickup_corner_id: 'fast-food',
        pickup_code: '5010',
        total: '₹220',
        items: [{ id: 'd1', name: 'Momos', cornerId: 'fast-food', quantity: 2 }]
      };

      const { req: nFarReq, res: nFarRes } = createMockReqRes({
        headers: { authorization: `Bearer ${riderToken}` },
        body: {
          action: 'claim_order',
          orderId: '#MC-501',
          riderLat: 12.7209,
          riderLng: 77.2805,
          simulateOrders: [{ ...multiCornerOrder }],
          simulateCorners: remoteCorners
        }
      });
      await nodeOrderActionHandler(nFarReq, nFarRes);
      assert.strictEqual(nFarRes.statusCode, 403, 'multi_corner pickup must reject rider still at restaurant');

      const cfNearRes = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${cfRiderToken}` },
        body: {
          action: 'claim_order',
          orderId: '#MC-501',
          riderLat: 12.7751,
          riderLng: 77.2812,
          simulateOrders: [{ ...multiCornerOrder }],
          simulateCorners: remoteCorners
        }
      }));
      assert.strictEqual(cfNearRes.status, 200, 'multi_corner pickup must succeed near pickupCornerId');
      const cfNearJson = await cfNearRes.json();
      assert.strictEqual(cfNearJson.order.status, 'on_the_way');
    });

    await t.test('6. Mocked DB sync_orders detects corner_statuses version change, cancel_order permits rejected cooking order & stock invalidates checkout cache', async () => {
      // Build an in-memory mock sb row store to verify sync_orders version bump & cancel_order on cooking with corner rejection
      const orderRow = {
        id: '#MIX-VERSION-1',
        created_at: Date.now(),
        status: 'cooking',
        status_label: 'Preparing',
        step_index: 1,
        order_scope: 'mixed',
        corner_statuses: {
          main: { status: 'cooking', updatedAt: 1000 },
          'fast-food': { status: 'pending', cornerId: 'fast-food', cornerName: 'Fast Food', updatedAt: 1000 }
        },
        items: [
          { id: 'm1', name: 'Biryani', price: 180, quantity: 1 },
          { id: 'c1', name: 'Roll', cornerId: 'fast-food', cornerPrice: 80, ownerMarkup: 20, price: 100, quantity: 1 }
        ],
        total: '₹280',
        address_details: { cornerStatuses: { main: { status: 'cooking' }, 'fast-food': { status: 'pending' } } },
        is_paid_online: false
      };

      const makeMockSb = (rowsRef) => ({
        from(table) {
          const state = { filters: [], updatePayload: null };
          const builder = {
            select() { return builder; },
            update(p) { state.updatePayload = p; return builder; },
            eq(k, v) { state.filters.push({ op: 'eq', k, v }); return builder; },
            neq(k, v) { state.filters.push({ op: 'neq', k, v }); return builder; },
            in(k, v) { state.filters.push({ op: 'in', k, v }); return builder; },
            or() { return builder; },
            order() { return builder; },
            limit() { return builder; },
            async maybeSingle() {
              const found = table === 'orders' ? rowsRef[0] : null;
              return { data: found ? JSON.parse(JSON.stringify(found)) : null, error: null };
            },
            then(resolve, reject) {
              try {
                if (table === 'orders' && state.updatePayload) {
                  const row = rowsRef[0];
                  const matches = state.filters.every(f => {
                    if (f.op === 'eq') return row[f.k] === f.v;
                    if (f.op === 'neq') return row[f.k] !== f.v;
                    if (f.op === 'in') return f.v.includes(row[f.k]);
                    return true;
                  });
                  if (!matches) return resolve({ data: [], error: null });
                  Object.assign(row, state.updatePayload);
                  return resolve({ data: [JSON.parse(JSON.stringify(row))], error: null });
                }
                if (table === 'orders') {
                  return resolve({ data: rowsRef.map(r => JSON.parse(JSON.stringify(r))), error: null });
                }
                return resolve({ data: [], error: null });
              } catch (e) {
                reject(e);
              }
            }
          };
          return builder;
        }
      });

      const nodeRows = [JSON.parse(JSON.stringify(orderRow))];
      const nodeSb = makeMockSb(nodeRows);

      // 1) Initial sync_orders gets v1
      const sync1 = createMockReqRes({
        headers: { authorization: `Bearer ${adminToken}` },
        body: { action: 'sync_orders', mode: 'full' },
        sb: nodeSb
      });
      await nodeOrderActionHandler(sync1.req, sync1.res);
      assert.strictEqual(sync1.res.statusCode, 200);
      const v1 = sync1.res.data.version;
      assert.ok(v1);

      // 2) Corner marks rejected -> status remains 'cooking', version MUST change so sync_orders doesn't return unchanged:true!
      const rejCall = createMockReqRes({
        headers: { authorization: `Bearer ${fastFoodToken}` },
        body: { action: 'corner_order_action', orderId: '#MIX-VERSION-1', cornerStatus: 'rejected', reason: 'Sold out' },
        sb: nodeSb
      });
      await nodeOrderActionHandler(rejCall.req, rejCall.res);
      assert.strictEqual(rejCall.res.statusCode, 200);

      const sync2 = createMockReqRes({
        headers: { authorization: `Bearer ${adminToken}` },
        body: { action: 'sync_orders', mode: 'full', sinceVersion: v1 },
        sb: nodeSb
      });
      await nodeOrderActionHandler(sync2.req, sync2.res);
      assert.strictEqual(sync2.res.statusCode, 200);
      assert.notStrictEqual(sync2.res.data.unchanged, true, 'sync_orders must NEVER return unchanged:true after corner_statuses change');
      assert.strictEqual(sync2.res.data.orders[0].corner_statuses['fast-food'].status, 'rejected');

      // 3) Admin (non-owner) cancels 'cooking' mixed order because Corner rejected it
      const cancelCall = createMockReqRes({
        headers: { authorization: `Bearer ${adminToken}` },
        body: { action: 'cancel_order', orderId: '#MIX-VERSION-1', reason: 'Partner corner out of stock' },
        sb: nodeSb
      });
      await nodeOrderActionHandler(cancelCall.req, cancelCall.res);
      assert.strictEqual(cancelCall.res.statusCode, 200, 'Admin must be permitted to cancel cooking order when a corner rejected');
      assert.strictEqual(cancelCall.res.data.order.status, 'cancelled');

      // Verify identical real-path behavior on Cloudflare functions/api/order-action.js
      const cfRows = [JSON.parse(JSON.stringify(orderRow))];
      const cfSb = makeMockSb(cfRows);

      const cfSync1 = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${cfAdminToken}` },
        body: { action: 'sync_orders', mode: 'full' },
        sb: cfSb
      }));
      assert.strictEqual(cfSync1.status, 200);
      const cfV1 = (await cfSync1.json()).version;
      assert.ok(cfV1);

      const cfRej = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${cfFastFoodToken}` },
        body: { action: 'corner_order_action', orderId: '#MIX-VERSION-1', cornerStatus: 'rejected', reason: 'Sold out' },
        sb: cfSb
      }));
      assert.strictEqual(cfRej.status, 200);

      const cfSync2 = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${cfAdminToken}` },
        body: { action: 'sync_orders', mode: 'full', sinceVersion: cfV1 },
        sb: cfSb
      }));
      const cfSync2Json = await cfSync2.json();
      assert.strictEqual(cfSync2.status, 200);
      assert.notStrictEqual(cfSync2Json.unchanged, true);
      assert.strictEqual(cfSync2Json.orders[0].corner_statuses['fast-food'].status, 'rejected');

      const cfCancel = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${cfAdminToken}` },
        body: { action: 'cancel_order', orderId: '#MIX-VERSION-1', reason: 'Partner corner out of stock' },
        sb: cfSb
      }));
      assert.strictEqual(cfCancel.status, 200);
      assert.strictEqual((await cfCancel.json()).order.status, 'cancelled');

      // 4) Checkout menu cache invalidation helpers exported & callable on both Node and CF
      assert.strictEqual(typeof nodeInvalidatePublicMenuCache, 'function');
      assert.strictEqual(typeof cfInvalidatePublicMenuCache, 'function');
      nodeInvalidatePublicMenuCache();
      cfInvalidatePublicMenuCache();
      const apiCheckoutSrc = readProjectFile('api/checkout.js');
      const cfCheckoutSrc = readProjectFile('functions/api/checkout.js');
      const apiAdminStoreSrc = readProjectFile('api/admin-store.js');
      const cfAdminStoreSrc = readProjectFile('functions/api/admin-store.js');
      assert.match(apiCheckoutSrc, /export function invalidateCheckoutMenuCaches/);
      assert.match(cfCheckoutSrc, /export function invalidateCheckoutMenuCaches/);
      assert.match(apiAdminStoreSrc, /invalidateCheckoutMenuCaches\(\)/);
      assert.match(cfAdminStoreSrc, /invalidateCheckoutMenuCaches\(\)/);
    });

    await t.test('7. Concurrent update_status (Main) and corner_order_action (Corner) preserve both slots atomically via withOrderLock + monotonic merge (Dual-API)', async () => {
      const baseMixedRow = {
        id: '#MIX-CONC-1',
        created_at: Date.now(),
        status: 'cooking',
        status_label: 'Preparing',
        step_index: 1,
        order_scope: 'mixed',
        corner_statuses: {
          main: { status: 'cooking', updatedAt: 1000 },
          'fast-food': { status: 'pending', cornerId: 'fast-food', cornerName: 'Fast Food', handoverMode: 'bring_to_savera', updatedAt: 1000 }
        },
        items: [
          { id: 'm1', name: 'Biryani', price: 180, quantity: 1 },
          { id: 'c1', name: 'Roll', cornerId: 'fast-food', cornerPrice: 80, ownerMarkup: 20, price: 100, quantity: 1 }
        ],
        total: '₹280',
        address_details: { cornerStatuses: { main: { status: 'cooking' }, 'fast-food': { status: 'pending' } } }
      };

      const makeConcurrentSb = (rowRef) => ({
        from(table) {
          const state = { filters: [], updatePayload: null };
          const builder = {
            select() { return builder; },
            update(p) { state.updatePayload = p; return builder; },
            eq(k, v) { state.filters.push({ op: 'eq', k, v }); return builder; },
            neq(k, v) { state.filters.push({ op: 'neq', k, v }); return builder; },
            or() { return builder; },
            async maybeSingle() {
              await new Promise(r => setTimeout(r, 10));
              return { data: table === 'orders' ? JSON.parse(JSON.stringify(rowRef[0])) : null, error: null };
            },
            then(resolve, reject) {
              Promise.resolve().then(async () => {
                if (table === 'orders' && state.updatePayload) {
                  await new Promise(r => setTimeout(r, 10));
                  const row = rowRef[0];
                  const matches = state.filters.every(f => f.op !== 'eq' || row[f.k] === f.v);
                  if (!matches) return resolve({ data: [], error: null });
                  Object.assign(row, state.updatePayload);
                  return resolve({ data: [JSON.parse(JSON.stringify(row))], error: null });
                }
                return resolve({ data: [], error: null });
              }).catch(reject);
            }
          };
          return builder;
        }
      });

      const nRows = [JSON.parse(JSON.stringify(baseMixedRow))];
      const nSb = makeConcurrentSb(nRows);
      const uReq = createMockReqRes({
        headers: { authorization: `Bearer ${adminToken}` },
        body: { action: 'update_status', orderId: '#MIX-CONC-1', status: 'ready_for_pickup' },
        sb: nSb
      });
      const cReq = createMockReqRes({
        headers: { authorization: `Bearer ${fastFoodToken}` },
        body: { action: 'corner_order_action', orderId: '#MIX-CONC-1', cornerStatus: 'accepted', prepMins: 18 },
        sb: nSb
      });
      await Promise.all([
        nodeOrderActionHandler(uReq.req, uReq.res),
        nodeOrderActionHandler(cReq.req, cReq.res)
      ]);
      assert.strictEqual(uReq.res.statusCode, 200);
      assert.strictEqual(cReq.res.statusCode, 200);
      assert.strictEqual(nRows[0].corner_statuses.main.status, 'ready', 'Node: Main ready must not be wiped');
      assert.strictEqual(nRows[0].corner_statuses['fast-food'].status, 'accepted', 'Node: Corner accepted must not be wiped');
      assert.strictEqual(nRows[0].corner_statuses['fast-food'].prepMins, 18);

      const cfRows = [JSON.parse(JSON.stringify(baseMixedRow))];
      const cfSb = makeConcurrentSb(cfRows);
      const [cfU, cfC] = await Promise.all([
        cfOrderActionHandler(createCfContext({
          headers: { authorization: `Bearer ${cfAdminToken}` },
          body: { action: 'update_status', orderId: '#MIX-CONC-1', status: 'ready_for_pickup' },
          sb: cfSb
        })),
        cfOrderActionHandler(createCfContext({
          headers: { authorization: `Bearer ${cfFastFoodToken}` },
          body: { action: 'corner_order_action', orderId: '#MIX-CONC-1', cornerStatus: 'accepted', prepMins: 18 },
          sb: cfSb
        }))
      ]);
      assert.strictEqual(cfU.status, 200);
      assert.strictEqual(cfC.status, 200);
      assert.strictEqual(cfRows[0].corner_statuses.main.status, 'ready', 'CF: Main ready must not be wiped');
      assert.strictEqual(cfRows[0].corner_statuses['fast-food'].status, 'accepted', 'CF: Corner accepted must not be wiped');
      assert.strictEqual(cfRows[0].corner_statuses['fast-food'].prepMins, 18);
    });
  } finally {
    if (prevSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSecret;
  }
});
