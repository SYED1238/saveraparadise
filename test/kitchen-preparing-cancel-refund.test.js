import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createAdminToken as createNodeAdminToken } from '../api/_auth.js';
import { createAdminToken as createCfAdminToken } from '../functions/api/_auth.js';
import nodeOrderActionHandler from '../api/order-action.js';
import { onRequest as cfOrderActionHandler } from '../functions/api/order-action.js';
import { dataService } from '../dataService.js';

if (typeof global.localStorage === 'undefined') {
  const store = new Map();
  global.localStorage = {
    getItem: (key) => store.get(String(key)) ?? null,
    setItem: (key, val) => store.set(String(key), String(val)),
    removeItem: (key) => store.delete(String(key)),
    clear: () => store.clear()
  };
}

if (typeof global.window === 'undefined') {
  global.window = {
    location: { origin: 'http://localhost:3000' }
  };
}

function createMockReqRes({ method = 'POST', url = '/api/order-action', headers = {}, body = null, sb = null } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};

  const req = { method, url, headers: { ...headers }, body, ...(sb ? { sb } : {}) };
  const res = {
    status(code) { statusCode = code; return this; },
    setHeader(key, val) { responseHeaders[key.toLowerCase()] = val; return this; },
    json(data) { responseData = data; return this; },
    end() { return this; },
    get statusCode() { return statusCode; },
    get responseData() { return responseData; },
    get responseHeaders() { return responseHeaders; }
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

function makeMockSb(rowsRef) {
  return {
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
  };
}

test('KITCHEN PREPARING-STATUS CANCELLATION & AUTOMATIC REFUND SUITE', async (t) => {
  const prevSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_secure_key!';

  try {
    const nodeAdminToken = createNodeAdminToken(3600000, 'admin');
    const cfAdminToken = createCfAdminToken(3600000, 'admin', { SESSION_SECRET: process.env.SESSION_SECRET });

    await t.test('1. Dual-API Test Mode: Kitchen admin cancels paid online order in cooking (Preparing) status & triggers automatic refund', async () => {
      const paidCookingOrder = {
        id: '#QB-PREP-PAID-1',
        status: 'cooking',
        status_label: 'Preparing',
        payment_method: 'Online',
        payment_status: 'Paid',
        is_paid_online: true,
        cf_order_id: 'qb_QB-PREP-PAID-1_9999',
        cf_payment_id: 'pay_prep_112233',
        cf_payment_status: 'SUCCESS',
        total: '₹540',
        tracking_token: 'tok-prep-paid-1',
        address_details: { address: 'Test Lane, Ramanagara' }
      };

      // Node api/order-action.js
      const nodeSim = [JSON.parse(JSON.stringify(paidCookingOrder))];
      const { req: nReq, res: nRes } = createMockReqRes({
        headers: { authorization: `Bearer ${nodeAdminToken}` },
        body: {
          action: 'cancel_order',
          orderId: '#QB-PREP-PAID-1',
          reason: 'Item(s) Out of Stock',
          simulateOrders: nodeSim
        }
      });
      await nodeOrderActionHandler(nReq, nRes);
      assert.equal(nRes.statusCode, 200);
      assert.equal(nRes.responseData?.success, true);
      assert.equal(nRes.responseData?.order?.status, 'cancelled');
      assert.equal(nRes.responseData?.order?.status_label, 'Order Cancelled');
      assert.equal(nRes.responseData?.order?.cancellation_reason, 'Item(s) Out of Stock');
      assert.equal(nRes.responseData?.order?.cf_payment_status, 'REFUND_INITIATED');
      assert.equal(nRes.responseData?.order?.address_details?.refund_status, 'SUCCESS');
      assert.equal(nRes.responseData?.order?.address_details?.refund_amount, 540);
      assert.match(nRes.responseData?.order?.address_details?.refund_message || '', /within an hour/i);

      // Cloudflare functions/api/order-action.js
      const cfSim = [JSON.parse(JSON.stringify(paidCookingOrder))];
      const cfRes = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${cfAdminToken}` },
        body: {
          action: 'cancel_order',
          orderId: '#QB-PREP-PAID-1',
          reason: 'Item(s) Out of Stock',
          simulateOrders: cfSim
        }
      }));
      assert.equal(cfRes.status, 200);
      const cfData = await cfRes.json();
      assert.equal(cfData?.success, true);
      assert.equal(cfData?.order?.status, 'cancelled');
      assert.equal(cfData?.order?.cf_payment_status, 'REFUND_INITIATED');
      assert.equal(cfData?.order?.address_details?.refund_status, 'SUCCESS');
      assert.equal(cfData?.order?.address_details?.refund_amount, 540);
      assert.match(cfData?.order?.address_details?.refund_message || '', /within an hour/i);
    });

    await t.test('2. Dual-API Test Mode: Kitchen admin cancels unpaid COD order in cooking status without triggering refund', async () => {
      const codCookingOrder = {
        id: '#QB-PREP-COD-2',
        status: 'cooking',
        status_label: 'Preparing',
        payment_method: 'Cash on Delivery (COD)',
        payment_status: 'Cash on Delivery',
        is_paid_online: false,
        total: '₹320',
        tracking_token: 'tok-prep-cod-2'
      };

      const { req: nReq, res: nRes } = createMockReqRes({
        headers: { authorization: `Bearer ${nodeAdminToken}` },
        body: {
          action: 'cancel_order',
          orderId: '#QB-PREP-COD-2',
          simulateOrders: [JSON.parse(JSON.stringify(codCookingOrder))]
        }
      });
      await nodeOrderActionHandler(nReq, nRes);
      assert.equal(nRes.statusCode, 200);
      assert.equal(nRes.responseData?.order?.status, 'cancelled');
      assert.equal(nRes.responseData?.order?.cancellation_reason, 'Cancelled by restaurant management');
      assert.notEqual(nRes.responseData?.order?.cf_payment_status, 'REFUND_INITIATED');
      assert.equal(nRes.responseData?.order?.address_details?.refund_status, undefined);

      const cfRes = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${cfAdminToken}` },
        body: {
          action: 'cancel_order',
          orderId: '#QB-PREP-COD-2',
          simulateOrders: [JSON.parse(JSON.stringify(codCookingOrder))]
        }
      }));
      assert.equal(cfRes.status, 200);
      const cfData = await cfRes.json();
      assert.equal(cfData?.order?.status, 'cancelled');
      assert.notEqual(cfData?.order?.cf_payment_status, 'REFUND_INITIATED');
      assert.equal(cfData?.order?.address_details?.refund_status, undefined);
    });

    await t.test('3. Dual-API Mocked DB Mode: cancel_order atomically cancels cooking order and initiates Cashfree refund on paid orders', async () => {
      const basePaidCookingRow = {
        id: '#QB-DB-PREP-3',
        created_at: Date.now() - 180000,
        status: 'cooking',
        status_label: 'Preparing',
        step_index: 1,
        payment_method: 'Online',
        payment_status: 'Paid',
        is_paid_online: true,
        cf_order_id: 'midpay_QB-DB-PREP-3_4321',
        cf_payment_id: 'cf_pay_mid_7788',
        cf_payment_status: 'SUCCESS',
        total: '₹610',
        tracking_token: 'tok-db-prep-3',
        address_details: { address: 'MG Road', paidMidDelivery: true }
      };

      // Node mocked DB
      const nodeRows = [JSON.parse(JSON.stringify(basePaidCookingRow))];
      const nodeSb = makeMockSb(nodeRows);
      const { req: nReq, res: nRes } = createMockReqRes({
        headers: { authorization: `Bearer ${nodeAdminToken}` },
        body: {
          action: 'cancel_order',
          orderId: '#QB-DB-PREP-3',
          reason: 'Kitchen Rush / Overloaded'
        },
        sb: nodeSb
      });
      await nodeOrderActionHandler(nReq, nRes);
      assert.equal(nRes.statusCode, 200);
      assert.equal(nRes.responseData?.order?.status, 'cancelled');
      assert.equal(nRes.responseData?.order?.cf_payment_status, 'REFUND_INITIATED');
      assert.equal(nRes.responseData?.order?.address_details?.refund_status, 'SUCCESS');
      assert.equal(nRes.responseData?.order?.address_details?.refund_amount, 610);
      assert.equal(nodeRows[0].status, 'cancelled');
      assert.equal(nodeRows[0].cf_payment_status, 'REFUND_INITIATED');

      // Cloudflare mocked DB
      const cfRows = [JSON.parse(JSON.stringify(basePaidCookingRow))];
      const cfSb = makeMockSb(cfRows);
      const cfRes = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${cfAdminToken}` },
        body: {
          action: 'cancel_order',
          orderId: '#QB-DB-PREP-3',
          reason: 'Kitchen Rush / Overloaded'
        },
        sb: cfSb
      }));
      assert.equal(cfRes.status, 200);
      const cfData = await cfRes.json();
      assert.equal(cfData?.order?.status, 'cancelled');
      assert.equal(cfData?.order?.cf_payment_status, 'REFUND_INITIATED');
      assert.equal(cfData?.order?.address_details?.refund_status, 'SUCCESS');
      assert.equal(cfData?.order?.address_details?.refund_amount, 610);
      assert.equal(cfRows[0].status, 'cancelled');
    });

    await t.test('4. Security & Dispatched Cancel: Customers remain blocked; delivered/undelivered blocked; on_the_way requires reason & refunds prepaid', async () => {
      const cookingRow = {
        id: '#QB-SEC-PREP-4',
        created_at: Date.now() - 30000,
        status: 'cooking',
        tracking_token: 'cust-tok-4',
        total: '₹300'
      };

      // Customer with valid tracking token cannot cancel cooking or on_the_way order (Node + CF)
      const { req: cNodeReq, res: cNodeRes } = createMockReqRes({
        body: {
          action: 'cancel_order',
          orderId: '#QB-SEC-PREP-4',
          trackingToken: 'cust-tok-4',
          simulateOrders: [JSON.parse(JSON.stringify(cookingRow))]
        }
      });
      await nodeOrderActionHandler(cNodeReq, cNodeRes);
      assert.equal(cNodeRes.statusCode, 400);
      assert.match(cNodeRes.responseData?.error || '', /Cannot cancel order once kitchen preparation has begun/i);

      const cCfRes = await cfOrderActionHandler(createCfContext({
        body: {
          action: 'cancel_order',
          orderId: '#QB-SEC-PREP-4',
          trackingToken: 'cust-tok-4',
          simulateOrders: [JSON.parse(JSON.stringify(cookingRow))]
        }
      }));
      assert.equal(cCfRes.status, 400);

      const custOtwRow = { ...cookingRow, id: '#QB-SEC-OTW-CUST-4', status: 'on_the_way', tracking_token: 'cust-otw-4' };
      const { req: cOtwReq, res: cOtwRes } = createMockReqRes({
        body: {
          action: 'cancel_order',
          orderId: '#QB-SEC-OTW-CUST-4',
          trackingToken: 'cust-otw-4',
          reason: 'Customer Requested Cancellation',
          simulateOrders: [custOtwRow]
        }
      });
      await nodeOrderActionHandler(cOtwReq, cOtwRes);
      assert.equal(cOtwRes.statusCode, 400);

      // Terminal states (delivered & undelivered) remain strictly blocked for staff
      for (const terminalStatus of ['delivered', 'undelivered']) {
        const termRow = { id: `#QB-SEC-${terminalStatus.toUpperCase()}`, status: terminalStatus, total: '₹300' };
        const { req: tReq, res: tRes } = createMockReqRes({
          headers: { authorization: `Bearer ${nodeAdminToken}` },
          body: {
            action: 'cancel_order',
            orderId: termRow.id,
            reason: 'Test',
            simulateOrders: [JSON.parse(JSON.stringify(termRow))]
          }
        });
        await nodeOrderActionHandler(tReq, tRes);
        assert.equal(tRes.statusCode, 400, `Node must block cancelling ${terminalStatus} order`);

        const tCfRes = await cfOrderActionHandler(createCfContext({
          headers: { authorization: `Bearer ${cfAdminToken}` },
          body: {
            action: 'cancel_order',
            orderId: termRow.id,
            reason: 'Test',
            simulateOrders: [JSON.parse(JSON.stringify(termRow))]
          }
        }));
        assert.equal(tCfRes.status, 400, `CF must block cancelling ${terminalStatus} order`);
      }

      // Kitchen admin cancelling on_the_way without reason is blocked (400)
      const otwNoReasonRow = { id: '#QB-SEC-OTW-NOREASON', status: 'on_the_way', total: '₹300' };
      const { req: nrReq, res: nrRes } = createMockReqRes({
        headers: { authorization: `Bearer ${nodeAdminToken}` },
        body: {
          action: 'cancel_order',
          orderId: '#QB-SEC-OTW-NOREASON',
          reason: '   ',
          simulateOrders: [otwNoReasonRow]
        }
      });
      await nodeOrderActionHandler(nrReq, nrRes);
      assert.equal(nrRes.statusCode, 400);

      // Kitchen admin CAN cancel paid on_the_way order with a status-specific reason (Node + CF test mode + mocked DB)
      const otwPaidRow = {
        id: '#QB-DB-OTW-4',
        created_at: Date.now() - 600000,
        status: 'on_the_way',
        payment_method: 'Online',
        payment_status: 'Paid',
        is_paid_online: true,
        cf_order_id: 'qb_QB-DB-OTW-4_999',
        cf_payment_id: 'cf_pay_otw_4',
        cf_payment_status: 'SUCCESS',
        total: '₹520',
        assigned_rider_pin: '1111',
        assigned_rider_name: 'Raju',
        tracking_token: 'tok-db-otw-4',
        address_details: {
          address: 'Station Road',
          riderPickupStage: 'picked_up',
          riderAssignedAt: Date.now() - 300000,
          waitingStartedAt: Date.now() - 60000,
          riderWaitingAtDoorstep: true,
          paidMidDelivery: true
        }
      };

      const nodeOtwRows = [JSON.parse(JSON.stringify(otwPaidRow))];
      const { req: nOtwReq, res: nOtwRes } = createMockReqRes({
        headers: { authorization: `Bearer ${nodeAdminToken}` },
        body: {
          action: 'cancel_order',
          orderId: '#QB-DB-OTW-4',
          reason: 'Customer Refused Delivery'
        },
        sb: makeMockSb(nodeOtwRows)
      });
      await nodeOrderActionHandler(nOtwReq, nOtwRes);
      assert.equal(nOtwRes.statusCode, 200);
      assert.equal(nOtwRes.responseData?.order?.status, 'cancelled');
      assert.equal(nOtwRes.responseData?.order?.cf_payment_status, 'REFUND_INITIATED');
      assert.equal(nOtwRes.responseData?.order?.address_details?.refund_status, 'SUCCESS');
      assert.equal(nOtwRes.responseData?.order?.address_details?.refund_amount, 520);
      assert.equal(nOtwRes.responseData?.order?.assigned_rider_pin, null);
      assert.equal(nOtwRes.responseData?.order?.address_details?.waitingStartedAt, undefined);
      assert.equal(nOtwRes.responseData?.order?.address_details?.riderWaitingAtDoorstep, undefined);

      const cfOtwRows = [JSON.parse(JSON.stringify(otwPaidRow))];
      const cfOtwRes = await cfOrderActionHandler(createCfContext({
        headers: { authorization: `Bearer ${cfAdminToken}` },
        body: {
          action: 'cancel_order',
          orderId: '#QB-DB-OTW-4',
          reason: 'Customer Refused Delivery'
        },
        sb: makeMockSb(cfOtwRows)
      }));
      assert.equal(cfOtwRes.status, 200);
      const cfOtwData = await cfOtwRes.json();
      assert.equal(cfOtwData?.order?.status, 'cancelled');
      assert.equal(cfOtwData?.order?.cf_payment_status, 'REFUND_INITIATED');
      assert.equal(cfOtwData?.order?.address_details?.refund_status, 'SUCCESS');
      assert.equal(cfOtwData?.order?.assigned_rider_pin, null);
    });

    await t.test('5. dataService: Admin can cancel cooking & on_the_way paid orders & gets refund/rider release; delivered/undelivered stay blocked', async () => {
      const paidCookingLocal = {
        id: '#QB-DS-PREP-5',
        status: 'cooking',
        statusLabel: 'Preparing',
        stepIndex: 1,
        isPaidOnline: true,
        is_paid_online: true,
        paymentMethod: 'Online',
        paymentStatus: 'Paid',
        cfOrderId: 'qb_QB-DS-PREP-5_1234',
        cfPaymentId: 'pay_ds_5',
        cfPaymentStatus: 'SUCCESS',
        total: '₹420',
        createdAt: Date.now()
      };
      const paidOtwLocal = {
        id: '#QB-DS-OTW-5',
        status: 'on_the_way',
        statusLabel: 'Out for Delivery',
        stepIndex: 3,
        isPaidOnline: true,
        paymentMethod: 'Online',
        paymentStatus: 'Paid',
        cfPaymentId: 'pay_otw_5',
        cfPaymentStatus: 'SUCCESS',
        assignedRiderPin: '1111',
        assignedRiderName: 'Raju',
        riderPickupStage: 'picked_up',
        waitingStartedAt: Date.now() - 10000,
        riderWaitingAtDoorstep: true,
        total: '₹360',
        createdAt: Date.now() - 120000
      };
      const undeliveredLocal = {
        id: '#QB-DS-UNDELIV-5',
        status: 'undelivered',
        statusLabel: 'Undelivered',
        stepIndex: 4,
        total: '₹200',
        createdAt: Date.now() - 180000
      };

      dataService.ordersCache = [
        JSON.parse(JSON.stringify(paidCookingLocal)),
        JSON.parse(JSON.stringify(paidOtwLocal)),
        JSON.parse(JSON.stringify(undeliveredLocal))
      ];
      global.localStorage.setItem('quickbite_orders', JSON.stringify(dataService.ordersCache));

      // Customer source blocked
      const custAttempt = dataService.updateOrderStatus('#QB-DS-PREP-5', 'cancelled', 'customer', { cancellationReason: 'Changed mind' });
      assert.equal(custAttempt, null, 'Customer updateOrderStatus must remain blocked in cooking status');
      assert.equal(dataService.getOrderById('#QB-DS-PREP-5').status, 'cooking');

      const custDirect = await dataService.cancelCustomerOrder('#QB-DS-PREP-5', 'Changed mind');
      assert.equal(custDirect.success, false);
      assert.equal(custDirect.error, 'invalid_status');

      // Missing reason on on_the_way is blocked; undelivered is blocked
      assert.equal(dataService.updateOrderStatus('#QB-DS-OTW-5', 'cancelled', 'admin', {}), null);
      assert.equal(dataService.updateOrderStatus('#QB-DS-UNDELIV-5', 'cancelled', 'admin', { cancellationReason: 'Test' }), null);

      // Staff (admin) source allowed + triggers gateway cancel_order and reconciles refund metadata
      const origOrderAction = dataService._orderAction;
      const origBroadcast = dataService._ensureBroadcastSubscribedAndSend;
      let capturedAction = null;
      let capturedPayload = null;
      dataService._ensureBroadcastSubscribedAndSend = async () => true;
      dataService._orderAction = async (action, payload) => {
        capturedAction = action;
        capturedPayload = payload;
        const amt = payload.orderId === '#QB-DS-OTW-5' ? 360 : 420;
        return {
          success: true,
          order: {
            id: payload.orderId,
            status: 'cancelled',
            status_label: 'Order Cancelled',
            cancellation_reason: payload.reason,
            cf_payment_status: 'REFUND_INITIATED',
            address_details: {
              refund_status: 'SUCCESS',
              refund_amount: amt,
              refund_message: 'Refund initiated — will be credited to your original payment method within an hour.'
            }
          }
        };
      };

      try {
        const updated = dataService.updateOrderStatus('#QB-DS-PREP-5', 'cancelled', 'admin', { cancellationReason: 'Item(s) Out of Stock' });
        assert.ok(updated, 'Admin updateOrderStatus must allow cancelling cooking orders');
        assert.equal(updated.status, 'cancelled');
        assert.equal(updated.cancelledBy, 'admin');
        assert.equal(updated.cf_payment_status, 'REFUND_INITIATED');
        assert.equal(updated.refundStatus, 'INITIATED');

        await updated.serverPromise;
        assert.equal(capturedAction, 'cancel_order');
        assert.equal(capturedPayload?.orderId, '#QB-DS-PREP-5');
        assert.equal(capturedPayload?.reason, 'Item(s) Out of Stock');

        const synced = dataService.getOrderById('#QB-DS-PREP-5');
        assert.equal(synced.status, 'cancelled');
        assert.equal(synced.cfPaymentStatus, 'REFUND_INITIATED');
        assert.equal(synced.refundStatus, 'SUCCESS');
        assert.equal(synced.addressDetails?.refund_amount, 420);
        assert.equal(synced.pendingStatusSync, undefined);

        const updatedOtw = dataService.updateOrderStatus('#QB-DS-OTW-5', 'cancelled', 'admin', { cancellationReason: 'Customer Unreachable / No Answer' });
        assert.ok(updatedOtw, 'Admin updateOrderStatus must allow cancelling on_the_way orders with reason');
        assert.equal(updatedOtw.status, 'cancelled');
        assert.equal(updatedOtw.assignedRiderPin, null);
        assert.equal(updatedOtw.waitingStartedAt, null);
        assert.equal(updatedOtw.riderWaitingAtDoorstep, false);
        assert.equal(updatedOtw.refundStatus, 'INITIATED');

        await updatedOtw.serverPromise;
        const syncedOtw = dataService.getOrderById('#QB-DS-OTW-5');
        assert.equal(syncedOtw.status, 'cancelled');
        assert.equal(syncedOtw.refundStatus, 'SUCCESS');
        assert.equal(syncedOtw.addressDetails?.refund_amount, 360);
      } finally {
        dataService._orderAction = origOrderAction;
        dataService._ensureBroadcastSubscribedAndSend = origBroadcast;
      }
    });

    await t.test('6. admin.js & admin.html UI: Cancel anywhere on cards & modal with status-specific reason selection', () => {
      const adminJs = fs.readFileSync(path.join(process.cwd(), 'admin.js'), 'utf8');
      const adminHtml = fs.readFileSync(path.join(process.cwd(), 'admin.html'), 'utf8');
      const dataServiceJs = fs.readFileSync(path.join(process.cwd(), 'dataService.js'), 'utf8');

      assert.match(
        adminJs,
        /btnModalRejectOrder\.style\.display\s*=\s*\(status\s*===\s*'accepted'\s*\|\|\s*status\s*===\s*'pending'\s*\|\|\s*status\s*===\s*'cooking'\s*\|\|\s*status\s*===\s*'ready_for_pickup'\s*\|\|\s*status\s*===\s*'on_the_way'\)\s*\?\s*'inline-flex'\s*:\s*'none'/,
        'admin.js must show #btn-modal-reject-order for all non-terminal statuses including cooking and on_the_way'
      );
      assert.match(adminJs, /class="btn-card-cancel-order"/, 'admin.js must render card-level Cancel button on expanded order cards');
      assert.match(adminJs, /btn-card-cancel-order btn-compact-cancel/, 'admin.js must render compact Cancel button on collapsed order cards');
      assert.match(adminJs, /CANCEL_REASONS_BY_STATUS[\s\S]*pending:[\s\S]*accepted:[\s\S]*cooking:[\s\S]*ready_for_pickup:[\s\S]*on_the_way:/, 'admin.js must define tailored cancellation reasons for every active/dispatched status');
      assert.match(adminJs, /openCancelOrderModal[\s\S]*CANCEL_REASONS_BY_STATUS\[statusKey\][\s\S]*p\.setAttribute\('data-reason',\s*entry\.reason\)/, 'openCancelOrderModal must adapt reason pills to order.status');
      assert.match(adminHtml, /id="cancel-modal-subtitle"/, 'admin.html must expose #cancel-modal-subtitle for dynamic stage prompt');
      assert.doesNotMatch(
        adminJs,
        /canKitchenCancel\s*=\s*[^;\n]*\bisTerminalOrder\b/,
        'admin.js must not reference isTerminalOrder in canKitchenCancel before const isTerminalOrder initialization (TDZ guard)'
      );
      assert.match(
        dataServiceJs,
        /isStaffLocalCancel\s*=\s*local\?\.cancelledBy\s*===\s*'admin'\s*\|\|\s*local\?\.cancelledBy\s*===\s*'owner'/,
        'dataService.js sync must protect in-flight/offline staff cancellations from reverting across stages'
      );
    });

    await t.test('7. Rollback & Realtime Sync Safety: Rejected cancel restores rider & clears refund metadata; in-flight cancel resists stale on_the_way delta', async () => {
      const paidOtwRollback = {
        id: '#QB-DS-RB-7',
        status: 'on_the_way',
        statusLabel: 'Out for Delivery',
        stepIndex: 3,
        eta: '10 Mins',
        isPaidOnline: true,
        paymentMethod: 'Online',
        paymentStatus: 'Paid',
        cfPaymentId: 'pay_rb_7',
        cfPaymentStatus: 'SUCCESS',
        cf_payment_status: 'SUCCESS',
        assignedRiderPin: '2222',
        assignedRiderName: 'Amit',
        assignedRiderPhone: '9876543210',
        assignedRiderVehicle: 'Bike',
        riderAssignedAt: 1700000000000,
        riderPickupStage: 'picked_up',
        waitingStartedAt: 1700000100000,
        riderWaitingAtDoorstep: true,
        addressDetails: { address: 'Sector 4', riderPickupStage: 'picked_up', waitingStartedAt: 1700000100000, riderWaitingAtDoorstep: true },
        address_details: { address: 'Sector 4', riderPickupStage: 'picked_up', waitingStartedAt: 1700000100000, riderWaitingAtDoorstep: true },
        total: '₹490',
        createdAt: Date.now() - 120000
      };

      const staleSyncOrder = {
        id: '#QB-DS-SYNC-7',
        status: 'on_the_way',
        statusLabel: 'Out for Delivery',
        stepIndex: 3,
        isPaidOnline: true,
        paymentMethod: 'Online',
        paymentStatus: 'Paid',
        cfPaymentId: 'pay_sync_7',
        cfPaymentStatus: 'SUCCESS',
        assignedRiderPin: '3333',
        assignedRiderName: 'Vijay',
        riderPickupStage: 'picked_up',
        waitingStartedAt: 1700000200000,
        riderWaitingAtDoorstep: true,
        total: '₹310',
        createdAt: Date.now() - 90000
      };

      dataService.ordersCache = [
        JSON.parse(JSON.stringify(paidOtwRollback)),
        JSON.parse(JSON.stringify(staleSyncOrder))
      ];
      global.localStorage.setItem('quickbite_orders', JSON.stringify(dataService.ordersCache));

      const origOrderAction = dataService._orderAction;
      const origBroadcast = dataService._ensureBroadcastSubscribedAndSend;
      dataService._ensureBroadcastSubscribedAndSend = async () => true;

      try {
        // Case A: Server rejects cancellation (e.g. 401/500 or already delivered) -> rider & payment state must roll back cleanly
        dataService._orderAction = async () => {
          throw new Error('Unauthorized: Session expired');
        };
        const failedAttempt = dataService.updateOrderStatus('#QB-DS-RB-7', 'cancelled', 'admin', { cancellationReason: 'Customer Unreachable / No Answer' });
        assert.ok(failedAttempt);
        await assert.rejects(() => failedAttempt.serverPromise, /Session expired/);

        const rolledBack = dataService.getOrderById('#QB-DS-RB-7');
        assert.equal(rolledBack.status, 'on_the_way');
        assert.equal(rolledBack.assignedRiderPin, '2222');
        assert.equal(rolledBack.assignedRiderName, 'Amit');
        assert.equal(rolledBack.riderPickupStage, 'picked_up');
        assert.equal(rolledBack.waitingStartedAt, 1700000100000);
        assert.equal(rolledBack.riderWaitingAtDoorstep, true);
        assert.equal(rolledBack.cf_payment_status, 'SUCCESS');
        assert.equal(rolledBack.cfPaymentStatus, 'SUCCESS');
        assert.equal(rolledBack.refundStatus, undefined);
        assert.equal(rolledBack.addressDetails?.refund_status, undefined);

        // Case B: In-flight staff cancellation resists stale on_the_way realtime delta (no ghost rider, keeps refundStatus)
        let resolveCancel;
        dataService._orderAction = () => new Promise(res => { resolveCancel = res; });
        const inFlight = dataService.updateOrderStatus('#QB-DS-SYNC-7', 'cancelled', 'admin', { cancellationReason: 'Customer Refused Delivery' });
        assert.ok(inFlight);

        dataService.handleRealtimeOrderDelta({
          id: '#QB-DS-SYNC-7',
          status: 'on_the_way',
          status_label: 'Out for Delivery',
          eta: '8 Mins',
          total: '₹310',
          is_paid_online: true,
          cf_payment_status: 'SUCCESS',
          assigned_rider_pin: '3333',
          assigned_rider_name: 'Vijay',
          address_details: { riderPickupStage: 'picked_up', waitingStartedAt: 1700000200000, riderWaitingAtDoorstep: true }
        });

        const protectedOrder = dataService.getOrderById('#QB-DS-SYNC-7');
        assert.equal(protectedOrder.status, 'cancelled');
        assert.equal(protectedOrder.assignedRiderPin, null);
        assert.equal(protectedOrder.assignedRiderName, null);
        assert.equal(protectedOrder.waitingStartedAt, null);
        assert.equal(protectedOrder.riderWaitingAtDoorstep, false);
        assert.equal(protectedOrder.refundStatus, 'INITIATED');
        assert.equal(protectedOrder.cf_payment_status, 'REFUND_INITIATED');

        resolveCancel({ success: true, order: { id: '#QB-DS-SYNC-7', status: 'cancelled' } });
        await inFlight.serverPromise;
      } finally {
        dataService._orderAction = origOrderAction;
        dataService._ensureBroadcastSubscribedAndSend = origBroadcast;
      }
    });
  } finally {
    if (prevSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSecret;
  }
});
