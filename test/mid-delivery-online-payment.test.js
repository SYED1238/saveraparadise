import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import vercelCreateOrderHandler from '../api/cashfree-create-order.js';
import { onRequest as cfCreateOrderOnRequest } from '../functions/api/cashfree-create-order.js';
import vercelWebhookHandler from '../api/cashfree-webhook.js';
import { onRequest as cfWebhookOnRequest } from '../functions/api/cashfree-webhook.js';
import vercelGenerateQrHandler from '../api/cashfree-generate-qr.js';
import { onRequest as cfGenerateQrOnRequest } from '../functions/api/cashfree-generate-qr.js';
import vercelOrderActionHandler, { invalidateOrderActionMemoryCache } from '../api/order-action.js';
import { onRequest as cfOrderActionOnRequest } from '../functions/api/order-action.js';
import { createAdminToken } from '../api/_auth.js';
import {
  recordVerifiedCashfreePayment as vercelRecordPayment,
  reconcilePendingCashfreeOrders as vercelReconcileOrders
} from '../api/_cashfree.js';
import {
  recordVerifiedCashfreePayment as cfRecordPayment,
  reconcilePendingCashfreeOrders as cfReconcileOrders
} from '../functions/api/_cashfree.js';
import { getTestEmailOutbox as getVercelEmailOutbox, resetTestEmailState as resetVercelEmailState } from '../api/_resend.js';
import { getTestEmailOutbox as getCfEmailOutbox, resetTestEmailState as resetCfEmailState } from '../functions/api/_resend.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[String(k).toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
    end() {
      return this;
    }
  };
  return res;
}

async function callVercelEndpoint(handler, { method = 'POST', body = null, headers = {}, sb = null, rawBody = null } = {}) {
  const req = {
    method,
    headers: { ...headers },
    body,
    rawBody,
    sb
  };
  const res = createMockRes();
  await handler(req, res);
  return { status: res.statusCode, data: res.body, headers: res.headers };
}

async function callCfEndpoint(onRequest, { method = 'POST', url = 'https://saveraparadise.foodbliz.in/api/test', body = null, headers = {}, env = {}, sb = null, rawBody = null } = {}) {
  const reqHeaders = new Headers(headers);
  const init = {
    method,
    headers: reqHeaders
  };
  if (method !== 'GET' && method !== 'HEAD') {
    if (rawBody !== null) {
      init.body = rawBody;
    } else if (body !== null) {
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
      if (!reqHeaders.has('Content-Type')) reqHeaders.set('Content-Type', 'application/json');
    }
  }
  const request = new Request(url, init);
  const response = await onRequest({ request, env, sb });
  const data = await response.json().catch(() => null);
  return { status: response.status, data, headers: Object.fromEntries(response.headers.entries()) };
}

function createSignedCashfreeWebhookHeaders(secret, payloadObj, timestampMs = Date.now()) {
  const rawBody = JSON.stringify(payloadObj);
  const timestamp = String(timestampMs);
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}${rawBody}`)
    .digest('base64');
  return {
    rawBody,
    headers: {
      'content-type': 'application/json',
      'x-webhook-timestamp': timestamp,
      'x-webhook-signature': signature
    }
  };
}

function matchesOrClause(row, expr) {
  const clauses = String(expr || '').split(',').map(s => s.trim()).filter(Boolean);
  return clauses.some(clause => {
    const eqIdx = clause.indexOf('.eq.');
    if (eqIdx !== -1) {
      const col = clause.slice(0, eqIdx).trim();
      const val = clause.slice(eqIdx + 4).trim();
      return String(row?.[col] ?? '') === val;
    }
    const csIdx = clause.indexOf('.cs.');
    if (csIdx !== -1) {
      const col = clause.slice(0, csIdx).trim();
      const rawVal = clause.slice(csIdx + 4).trim();
      try {
        const expectedObj = JSON.parse(rawVal);
        const colObj = row?.[col] || {};
        return Object.entries(expectedObj).every(([k, v]) => colObj[k] === v);
      } catch {
        return false;
      }
    }
    return false;
  });
}

function createStatefulMockSupabase(initialOrders = [], initialRiders = [], hooks = {}) {
  const orders = initialOrders.map(o => structuredClone(o));
  const riders = initialRiders.map(r => structuredClone(r));

  const getStore = (table) => {
    if (table === 'orders') return orders;
    if (table === 'riders') return riders;
    return [];
  };

  function makeQuery(table, initialMode = 'select', payload = null) {
    const filters = [];
    let isSingle = false;
    let isMaybeSingle = false;
    let orderCol = null;
    let orderAsc = true;
    let limitCount = null;
    const mode = initialMode;
    const writePayload = payload;

    const execute = async () => {
      const store = getStore(table);

      if (mode === 'insert') {
        const items = Array.isArray(writePayload) ? writePayload : [writePayload];
        const inserted = items.map(it => {
          const clone = structuredClone(it);
          store.push(clone);
          return clone;
        });
        const resData = (isSingle || isMaybeSingle) ? (inserted[0] || null) : inserted;
        return { data: resData, error: null };
      }

      if (typeof hooks.onBeforeQuery === 'function') {
        await hooks.onBeforeQuery({ table, mode, filters, store, writePayload });
      }

      let matched = store.filter(row => filters.every(fn => fn(row)));

      if (mode === 'update') {
        if (typeof hooks.onBeforeUpdate === 'function') {
          await hooks.onBeforeUpdate({ table, filters, store, matched, writePayload });
          matched = store.filter(row => filters.every(fn => fn(row)));
        }
        const updated = [];
        for (const row of matched) {
          Object.assign(row, structuredClone(writePayload));
          updated.push(structuredClone(row));
        }
        if (isSingle) {
          if (updated.length === 0) return { data: null, error: { message: 'Row not found' } };
          return { data: updated[0], error: null };
        }
        if (isMaybeSingle) {
          return { data: updated[0] || null, error: null };
        }
        return { data: updated, error: null };
      }

      if (orderCol) {
        matched = [...matched].sort((a, b) => {
          const av = String(a?.[orderCol] || '');
          const bv = String(b?.[orderCol] || '');
          return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      if (Number.isFinite(limitCount) && limitCount >= 0) {
        matched = matched.slice(0, limitCount);
      }
      const cloned = matched.map(r => structuredClone(r));
      if (isSingle) {
        if (cloned.length === 0) return { data: null, error: { message: 'Row not found' } };
        return { data: cloned[0], error: null };
      }
      if (isMaybeSingle) {
        return { data: cloned[0] || null, error: null };
      }
      return { data: cloned, error: null };
    };

    const builder = {
      select() {
        return builder;
      },
      eq(col, val) {
        filters.push(row => row?.[col] === val);
        return builder;
      },
      neq(col, val) {
        filters.push(row => row?.[col] !== val);
        return builder;
      },
      in(col, vals) {
        const arr = Array.isArray(vals) ? vals : [];
        filters.push(row => arr.includes(row?.[col]));
        return builder;
      },
      or(expr) {
        filters.push(row => matchesOrClause(row, expr));
        return builder;
      },
      like(col, pattern) {
        const prefix = String(pattern || '').replace(/%+$/, '');
        filters.push(row => String(row?.[col] || '').startsWith(prefix));
        return builder;
      },
      order(col, opts = {}) {
        orderCol = col;
        orderAsc = opts.ascending !== false;
        return builder;
      },
      limit(n) {
        limitCount = n;
        return builder;
      },
      single() {
        isSingle = true;
        return builder;
      },
      maybeSingle() {
        isMaybeSingle = true;
        return builder;
      },
      then(onFulfilled, onRejected) {
        return execute().then(onFulfilled, onRejected);
      }
    };
    return builder;
  }

  return {
    orders,
    riders,
    from(table) {
      return {
        select() {
          return makeQuery(table, 'select');
        },
        update(payload) {
          return makeQuery(table, 'update', payload);
        },
        insert(payload) {
          return makeQuery(table, 'insert', payload);
        },
        upsert(payload) {
          return makeQuery(table, 'insert', payload);
        }
      };
    }
  };
}

function buildActiveOrder(overrides = {}) {
  return {
    id: '#ORD_MID_101',
    created_at: new Date().toISOString(),
    status: 'on_the_way',
    status_label: 'On the way',
    step_index: 3,
    customer_name: 'Aarav Verma',
    customer_email: 'aarav@example.com',
    customer_phone: '9876543210',
    delivery_address: 'Flat 302, Green Park, New Delhi',
    delivery_type: 'Delivery',
    payment_method: 'COD (Cash on Delivery)',
    payment_status: 'Unpaid (COD)',
    is_paid_online: false,
    doorstep_upi: false,
    cash_collected: 0,
    total: '₹340',
    items: [{ name: 'Paneer Tikka Roll', qty: 2, price: '₹170' }],
    tracking_token: 'tok_mid_101',
    assigned_rider_pin: '2233',
    assigned_rider_name: 'Ramesh',
    cf_order_id: null,
    cf_payment_id: null,
    cf_payment_status: null,
    address_details: {
      deliveryFee: 20,
      doorstepCfOrderId: 'doorstep_ORD_MID_101_1111'
    },
    ...overrides
  };
}

describe('Mid-Delivery Online Payment Feature (Dual-API + UI Invariants)', () => {
  test('1. create_mid_delivery_pg allows all active unpaid statuses for Delivery COD & Takeaway, enforces authoritative total, and preserves existing doorstep QR metadata across both api/ and functions/api/', async () => {
    const prevSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'test_session_secret_32_characters_ok';
    try {
      const activeStatuses = ['pending', 'accepted', 'cooking', 'ready_for_pickup', 'on_the_way'];
      for (const apiVariant of ['vercel', 'cf']) {
        for (let idx = 0; idx < activeStatuses.length; idx++) {
          const st = activeStatuses[idx];
          const isTakeaway = idx % 2 === 1;
          const order = buildActiveOrder({
            id: `#ORD_${apiVariant}_${idx}`,
            status: st,
            delivery_type: isTakeaway ? 'Takeaway' : 'Delivery',
            payment_method: isTakeaway ? 'Pay at Counter' : 'COD (Cash on Delivery)',
            payment_status: isTakeaway ? 'Unpaid' : 'Unpaid (COD)',
            total: '₹425',
            tracking_token: `tok_${idx}`,
            address_details: { doorstepCfOrderId: 'doorstep_existing_999' }
          });
          const sb = createStatefulMockSupabase([order]);

          const reqPayload = {
            action: 'create_mid_delivery_pg',
            orderId: order.id,
            trackingToken: order.tracking_token,
            amount: 1, // Attempted price tamper must be ignored in favor of DB total ₹425
            returnUrl: 'https://saveraparadise.foodbliz.in/'
          };

          const res = apiVariant === 'vercel'
            ? await callVercelEndpoint(vercelCreateOrderHandler, { body: reqPayload, sb })
            : await callCfEndpoint(cfCreateOrderOnRequest, {
                body: reqPayload,
                env: { SESSION_SECRET: process.env.SESSION_SECRET },
                sb
              });

          assert.equal(res.status, 200, `${apiVariant} failed for status=${st}: ${JSON.stringify(res.data)}`);
          assert.equal(res.data.success, true);
          assert.equal(res.data.isMidDelivery, true);
          assert.equal(res.data.amount, 425, 'Must enforce authoritative DB order total, never client amount');
          assert.ok(String(res.data.cfOrderId).startsWith(`midpay_ORD_${apiVariant}_${idx}_`));
          assert.equal(sb.orders[0].address_details.midpayCfOrderId, res.data.cfOrderId);
          assert.equal(sb.orders[0].address_details.doorstepCfOrderId, 'doorstep_existing_999');
        }

        // Reject unauthorized token, pending_payment, already paid, and terminal statuses
        const badCases = [
          {
            name: 'wrong trackingToken',
            order: buildActiveOrder({ id: '#ORD_BAD_1', tracking_token: 'secret_tok' }),
            token: 'wrong_tok',
            expectedStatus: 403
          },
          {
            name: 'pending_payment checkout order',
            order: buildActiveOrder({ id: '#ORD_BAD_2', status: 'pending_payment', tracking_token: 'tok2' }),
            token: 'tok2',
            expectedStatus: 400
          },
          {
            name: 'already paid order',
            order: buildActiveOrder({ id: '#ORD_BAD_3', is_paid_online: true, payment_status: 'Paid', tracking_token: 'tok3' }),
            token: 'tok3',
            expectedStatus: 400,
            checkAlreadyPaid: true
          },
          {
            name: 'delivered terminal order',
            order: buildActiveOrder({ id: '#ORD_BAD_4', status: 'delivered', tracking_token: 'tok4' }),
            token: 'tok4',
            expectedStatus: 400
          }
        ];

        for (const c of badCases) {
          const sb = createStatefulMockSupabase([c.order]);
          const body = { action: 'create_mid_delivery_pg', orderId: c.order.id, trackingToken: c.token };
          const res = apiVariant === 'vercel'
            ? await callVercelEndpoint(vercelCreateOrderHandler, { body, sb })
            : await callCfEndpoint(cfCreateOrderOnRequest, {
                body,
                env: { SESSION_SECRET: process.env.SESSION_SECRET },
                sb
              });
          assert.equal(res.status, c.expectedStatus, `${apiVariant} ${c.name} returned ${res.status}`);
          if (c.checkAlreadyPaid) assert.equal(res.data.alreadyPaid, true);
        }
      }
    } finally {
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
    }
  });

  test('2. Verified midpay_ payment keeps kitchen/rider status untouched, clears doorstep_upi, sends receipt email (no duplicate Order Confirmed), and purges kitchen_poll cache', async () => {
    const origFetch = globalThis.fetch;
    const origCaches = globalThis.caches;
    const prevEnv = {
      CASHFREE_APP_ID: process.env.CASHFREE_APP_ID,
      CASHFREE_SECRET_KEY: process.env.CASHFREE_SECRET_KEY,
      CASHFREE_WEBHOOK_SECRET: process.env.CASHFREE_WEBHOOK_SECRET,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      SESSION_SECRET: process.env.SESSION_SECRET
    };

    try {
      process.env.CASHFREE_APP_ID = 'cf_app_test';
      process.env.CASHFREE_SECRET_KEY = 'cf_sec_test';
      process.env.CASHFREE_WEBHOOK_SECRET = 'wh_sec_midpay_123';
      process.env.RESEND_API_KEY = 're_test_key_123';
      process.env.SESSION_SECRET = 'test_session_secret_32_characters_ok';

      for (const apiVariant of ['vercel', 'cf']) {
        resetVercelEmailState();
        resetCfEmailState();
        const deletedCacheUrls = [];
        invalidateOrderActionMemoryCache();

        globalThis.fetch = async (url) => {
          throw new Error(`Unexpected fetch in test: ${String(url)}`);
        };

        globalThis.caches = {
          default: {
            async match() {
              return null;
            },
            async put() {},
            async delete(req) {
              deletedCacheUrls.push(typeof req === 'string' ? req : req?.url);
              return true;
            }
          }
        };

        const activeOrder = buildActiveOrder({
          id: `#ORD_COOK_${apiVariant}`,
          status: 'cooking',
          status_label: 'Preparing in Kitchen',
          step_index: 2,
          doorstep_upi: true,
          delivery_type: 'Takeaway',
          payment_method: 'Pay at Counter',
          payment_status: 'Unpaid',
          total: '₹340',
          cf_order_id: `doorstep_ORD_COOK_${apiVariant}_1001`,
          address_details: {
            doorstepCfOrderId: `doorstep_ORD_COOK_${apiVariant}_1001`,
            midpayCfOrderId: `midpay_ORD_COOK_${apiVariant}_4455`
          }
        });
        const sb = createStatefulMockSupabase([activeOrder]);

        const staffToken = createAdminToken('admin', { SESSION_SECRET: process.env.SESSION_SECRET });

        // Warm kitchen_poll memory cache before payment so we verify purge occurs on payment
        const warmPoll = apiVariant === 'vercel'
          ? await callVercelEndpoint(vercelOrderActionHandler, {
              body: { action: 'kitchen_poll' },
              headers: { authorization: `Bearer ${staffToken}` },
              sb
            })
          : await callCfEndpoint(cfOrderActionOnRequest, {
              body: { action: 'kitchen_poll' },
              headers: { authorization: `Bearer ${staffToken}` },
              env: { SESSION_SECRET: process.env.SESSION_SECRET },
              sb
            });
        assert.equal(warmPoll.status, 200);
        assert.equal(warmPoll.data[0].is_paid_online, false);

        // Deliver verified Cashfree PAYMENT_SUCCESS_WEBHOOK for midpay_
        const webhookPayload = {
          type: 'PAYMENT_SUCCESS_WEBHOOK',
          data: {
            order: {
              order_id: `midpay_ORD_COOK_${apiVariant}_4455`,
              order_amount: 340
            },
            payment: {
              cf_payment_id: `cf_pay_mid_${apiVariant}_1`,
              payment_amount: 340,
              payment_status: 'SUCCESS',
              payment_group: 'upi'
            }
          }
        };
        const signed = createSignedCashfreeWebhookHeaders(process.env.CASHFREE_WEBHOOK_SECRET, webhookPayload);
        const whRes = apiVariant === 'vercel'
          ? await callVercelEndpoint(vercelWebhookHandler, {
              headers: signed.headers,
              rawBody: signed.rawBody,
              sb
            })
          : await callCfEndpoint(cfWebhookOnRequest, {
              headers: signed.headers,
              rawBody: signed.rawBody,
              env: { ...process.env },
              sb
            });

        assert.equal(whRes.status, 200, `${apiVariant} webhook failed: ${JSON.stringify(whRes.data)}`);
        assert.equal(whRes.data.success, true);

        const saved = sb.orders[0];
        assert.equal(saved.status, 'cooking', 'Kitchen order status MUST stay untouched');
        assert.equal(saved.status_label, 'Preparing in Kitchen');
        assert.equal(saved.step_index, 2);
        assert.equal(saved.is_paid_online, true);
        assert.equal(saved.payment_status, 'Paid');
        assert.equal(saved.payment_method, 'Online');
        assert.equal(saved.doorstep_upi, false, 'Mid-delivery payment clears stale doorstep UPI flag');
        assert.equal(saved.cash_collected, 0);
        assert.equal(saved.address_details.paidMidDelivery, true);

        // Receipt email MUST be sent once and MUST NOT say "Order Confirmed"
        const sentEmails = apiVariant === 'vercel' ? getVercelEmailOutbox() : getCfEmailOutbox();
        assert.equal(sentEmails.length, 1, `${apiVariant} expected 1 receipt email`);
        assert.match(sentEmails[0].subject, /Payment Receipt/i);
        assert.doesNotMatch(sentEmails[0].subject, /Order Confirmed/i);

        // Cloudflare Workers must purge kitchen_poll edge cache
        if (apiVariant === 'cf') {
          assert.ok(
            deletedCacheUrls.some(u => String(u).includes('action=kitchen_poll')),
            `Expected CF edge cache delete for kitchen_poll, got: ${JSON.stringify(deletedCacheUrls)}`
          );
        }

        // Subsequent kitchen_poll must immediately reflect is_paid_online: true (not stale cache)
        const freshPoll = apiVariant === 'vercel'
          ? await callVercelEndpoint(vercelOrderActionHandler, {
              body: { action: 'kitchen_poll' },
              headers: { authorization: `Bearer ${staffToken}` },
              sb
            })
          : await callCfEndpoint(cfOrderActionOnRequest, {
              body: { action: 'kitchen_poll' },
              headers: { authorization: `Bearer ${staffToken}` },
              env: { SESSION_SECRET: process.env.SESSION_SECRET },
              sb
            });
        assert.equal(freshPoll.status, 200);
        assert.equal(freshPoll.data[0].is_paid_online, true);
        assert.equal(freshPoll.data[0].status, 'cooking');
      }
    } finally {
      globalThis.fetch = origFetch;
      globalThis.caches = origCaches;
      resetVercelEmailState();
      resetCfEmailState();
      invalidateOrderActionMemoryCache();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test('3. Handles midpay_ vs doorstep_ QR race conditions cleanly: QR generation rejects alreadyPaid, and late/dual payment triggers auto-refund without corrupting settled orders', async () => {
    const prevSecret = process.env.SESSION_SECRET;
    const prevCfApp = process.env.CASHFREE_APP_ID;
    const prevCfSec = process.env.CASHFREE_SECRET_KEY;
    const prevEnv = process.env.CASHFREE_ENV;
    process.env.SESSION_SECRET = 'test_session_secret_32_characters_ok';
    delete process.env.CASHFREE_APP_ID;
    delete process.env.CASHFREE_SECRET_KEY;
    delete process.env.CASHFREE_ENV;

    try {
      const riderToken = createAdminToken('rider', { SESSION_SECRET: process.env.SESSION_SECRET }, { riderPin: '2233' });

      // 3a. Rider attempts cashfree-generate-qr after customer paid via midpay_ -> 400 alreadyPaid: true
      for (const apiVariant of ['vercel', 'cf']) {
        const paidOrder = buildActiveOrder({
          id: `#ORD_QR_RACE_${apiVariant}`,
          is_paid_online: true,
          payment_status: 'Paid',
          payment_method: 'Online Paid',
          cf_payment_status: 'SUCCESS',
          total: '₹340'
        });
        const sb = createStatefulMockSupabase([paidOrder]);
        const res = apiVariant === 'vercel'
          ? await callVercelEndpoint(vercelGenerateQrHandler, {
              body: { orderId: paidOrder.id, amount: 340, customerName: 'Aarav' },
              headers: { authorization: `Bearer ${riderToken}` },
              sb
            })
          : await callCfEndpoint(cfGenerateQrOnRequest, {
              body: { orderId: paidOrder.id, amount: 340, customerName: 'Aarav' },
              headers: { authorization: `Bearer ${riderToken}` },
              env: { SESSION_SECRET: process.env.SESSION_SECRET },
              sb
            });
        assert.equal(res.status, 400, `${apiVariant} QR must fail on already paid order`);
        assert.equal(res.data.alreadyPaid, true);
      }

      // 3b. Rider generates doorstep_ QR BEFORE customer pays -> preserves existing midpayCfOrderId
      const waitingOrder = buildActiveOrder({
        id: '#ORD_QR_PRESERVE',
        is_paid_online: false,
        total: '₹340',
        address_details: { midpayCfOrderId: 'midpay_ORD_QR_PRESERVE_1111' }
      });
      const sbPreserve = createStatefulMockSupabase([waitingOrder]);
      const qrRes = await callCfEndpoint(cfGenerateQrOnRequest, {
        body: { orderId: waitingOrder.id, amount: 340, customerName: 'Aarav' },
        headers: { authorization: `Bearer ${riderToken}` },
        env: { SESSION_SECRET: process.env.SESSION_SECRET },
        sb: sbPreserve
      });
      assert.equal(qrRes.status, 200);
      assert.equal(sbPreserve.orders[0].address_details.midpayCfOrderId, 'midpay_ORD_QR_PRESERVE_1111');
      assert.ok(String(sbPreserve.orders[0].address_details.doorstepCfOrderId).startsWith('doorstep_ORD_QR_PRESERVE'));

      // 3c. Conflict refund when midpay_ succeeds AFTER order was delivered with Cash Collected,
      // or when doorstep_ succeeds after midpay_ already succeeded with a different cf_payment_id
      for (const fn of [vercelRecordPayment, cfRecordPayment]) {
        const cashSettledOrder = buildActiveOrder({
          id: '#ORD_CASH_DONE',
          status: 'delivered',
          is_paid_online: false,
          cash_collected: 340,
          payment_method: 'COD (Cash Collected)',
          total: '₹340'
        });
        const sbCash = createStatefulMockSupabase([cashSettledOrder]);
        const conflictCashRes = await fn({
          cfOrderId: 'midpay_ORD_CASH_DONE_8888',
          cfPaymentId: 'pay_late_mid_1',
          paymentAmount: 340,
          cleanOrderId: 'ORD_CASH_DONE',
          sb: sbCash
        });
        assert.equal(conflictCashRes.conflictRefundInitiated, true);
        assert.equal(conflictCashRes.updated, false);
        assert.equal(sbCash.orders[0].cash_collected, 340, 'Already collected cash must remain intact');
        assert.equal(sbCash.orders[0].is_paid_online, false);

        const dualPaidOrder = buildActiveOrder({
          id: '#ORD_DUAL_PAY',
          status: 'on_the_way',
          is_paid_online: true,
          payment_status: 'Paid',
          cf_payment_id: 'pay_first_mid_1',
          cf_payment_status: 'SUCCESS',
          total: '₹340'
        });
        const sbDual = createStatefulMockSupabase([dualPaidOrder]);
        const conflictDualRes = await fn({
          cfOrderId: 'doorstep_ORD_DUAL_PAY_7777',
          cfPaymentId: 'pay_second_door_2',
          paymentAmount: 340,
          cleanOrderId: 'ORD_DUAL_PAY',
          sb: sbDual
        });
        assert.equal(conflictDualRes.conflictRefundInitiated, true);
        assert.equal(conflictDualRes.updated, false);
        assert.equal(sbDual.orders[0].cf_payment_id, 'pay_first_mid_1', 'Original payment id must be preserved');
      }
    } finally {
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
      if (prevCfApp === undefined) delete process.env.CASHFREE_APP_ID;
      else process.env.CASHFREE_APP_ID = prevCfApp;
      if (prevCfSec === undefined) delete process.env.CASHFREE_SECRET_KEY;
      else process.env.CASHFREE_SECRET_KEY = prevCfSec;
      if (prevEnv === undefined) delete process.env.CASHFREE_ENV;
      else process.env.CASHFREE_ENV = prevEnv;
    }
  });

  test('4. mark_delivered re-reads is_paid_online from Postgres before saving, forces cash_collected=0 + paidOnlineJustNow=true, and handles atomic .neq race flips across both APIs', async () => {
    const prevSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'test_session_secret_32_characters_ok';

    try {
      const riderToken = createAdminToken('rider', { SESSION_SECRET: process.env.SESSION_SECRET }, { riderPin: '2233' });
      const adminToken = createAdminToken('owner', { SESSION_SECRET: process.env.SESSION_SECRET });

      for (const apiVariant of ['vercel', 'cf']) {
        // 4a. Postgres ALREADY has is_paid_online = true before mark_delivered runs with stale cashCollected: 340
        const prePaidOrder = buildActiveOrder({
          id: `#ORD_MARK_PREPAID_${apiVariant}`,
          status: 'on_the_way',
          is_paid_online: true,
          payment_status: 'Paid',
          payment_method: 'Online Paid',
          cf_payment_status: 'SUCCESS',
          doorstep_upi: false,
          cash_collected: 0,
          total: '₹340'
        });
        const sbPrePaid = createStatefulMockSupabase(
          [prePaidOrder],
          [{ pin: '2233', name: 'Ramesh', earnings: 0, trips: 0 }]
        );

        const markBody = {
          action: 'update_status',
          orderId: prePaidOrder.id,
          status: 'delivered',
          cashCollected: 340, // Stale client cash payload!
          doorstepUpi: false
        };

        const resA = apiVariant === 'vercel'
          ? await callVercelEndpoint(vercelOrderActionHandler, {
              body: markBody,
              headers: { authorization: `Bearer ${riderToken}` },
              sb: sbPrePaid
            })
          : await callCfEndpoint(cfOrderActionOnRequest, {
              body: markBody,
              headers: { authorization: `Bearer ${riderToken}` },
              env: { SESSION_SECRET: process.env.SESSION_SECRET },
              sb: sbPrePaid
            });

        assert.equal(resA.status, 200, `${apiVariant} prePaid failed: ${JSON.stringify(resA.data)}`);
        assert.equal(resA.data.success, true);
        assert.equal(resA.data.paidOnlineJustNow, true);
        assert.equal(sbPrePaid.orders[0].status, 'delivered');
        assert.equal(sbPrePaid.orders[0].cash_collected, 0, 'Must force cash_collected = 0');
        assert.equal(sbPrePaid.orders[0].payment_status, 'Paid');
        assert.equal(sbPrePaid.orders[0].payment_method, 'Online Paid');
        assert.equal(sbPrePaid.orders[0].doorstep_upi, false);

        // 4b. True race: Postgres has is_paid_online=false during pre-read, then flips to true right BEFORE .neq('is_paid_online', true) update executes!
        const racingOrder = buildActiveOrder({
          id: `#ORD_RACE_FLIP_${apiVariant}`,
          status: 'on_the_way',
          is_paid_online: false,
          payment_status: 'Unpaid (COD)',
          payment_method: 'COD (Cash on Delivery)',
          cash_collected: 0,
          total: '₹340'
        });
        let flippedOnce = false;
        const sbRace = createStatefulMockSupabase(
          [racingOrder],
          [{ pin: '2233', name: 'Ramesh', earnings: 0, trips: 0 }],
          {
            onBeforeUpdate({ table, filters, store }) {
              if (table === 'orders' && !flippedOnce && filters.length >= 2) {
                flippedOnce = true;
                // Concurrent mid-delivery webhook settles payment right before conditional COD save
                store[0].is_paid_online = true;
                store[0].payment_status = 'Paid';
                store[0].payment_method = 'Online Paid';
                store[0].cf_payment_status = 'SUCCESS';
              }
            }
          }
        );

        const resB = apiVariant === 'vercel'
          ? await callVercelEndpoint(vercelOrderActionHandler, {
              body: {
                action: 'update_status',
                orderId: racingOrder.id,
                status: 'delivered',
                cashCollected: 340,
                doorstepUpi: false
              },
              headers: { authorization: `Bearer ${adminToken}` },
              sb: sbRace
            })
          : await callCfEndpoint(cfOrderActionOnRequest, {
              body: {
                action: 'update_status',
                orderId: racingOrder.id,
                status: 'delivered',
                cashCollected: 340,
                doorstepUpi: false
              },
              headers: { authorization: `Bearer ${adminToken}` },
              env: { SESSION_SECRET: process.env.SESSION_SECRET },
              sb: sbRace
            });

        assert.equal(resB.status, 200, `${apiVariant} atomic race recovery failed: ${JSON.stringify(resB.data)}`);
        assert.equal(resB.data.success, true);
        assert.equal(resB.data.paidOnlineJustNow, true);
        assert.equal(sbRace.orders[0].status, 'delivered');
        assert.equal(sbRace.orders[0].cash_collected, 0, 'Atomic .neq recovery must force cash_collected = 0');
        assert.equal(sbRace.orders[0].is_paid_online, true);
        assert.equal(sbRace.orders[0].payment_method, 'Online Paid');
      }
    } finally {
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
    }
  });

  test('5. Self-healing reconcilePendingCashfreeOrders repairs active unpaid midpay_ orders without altering status', async () => {
    for (const [idx, reconcileFn] of [vercelReconcileOrders, cfReconcileOrders].entries()) {
      const order = buildActiveOrder({
        id: `#ORD_HEAL_MID_${idx}`,
        status: 'ready_for_pickup',
        status_label: 'Ready for Pickup',
        step_index: 2,
        delivery_type: 'Takeaway',
        payment_method: 'Pay at Counter',
        payment_status: 'Unpaid',
        is_paid_online: false,
        total: '₹340',
        address_details: { midpayCfOrderId: `midpay_ORD_HEAL_MID_${idx}_9001` }
      });
      const sb = createStatefulMockSupabase([order]);

      const healed = await reconcileFn({
        sb,
        orders: sb.orders,
        allowMock: true,
        cooldownMs: 0,
        verifyPaymentFn: async ({ cfOrderId }) => ({
          success: true,
          paid: true,
          cfOrderId,
          cfPaymentId: `cf_heal_mid_${idx}_1`,
          paymentAmount: 340
        })
      });

      assert.equal(healed.checked, 1);
      assert.equal(healed.promotedOrders.length, 1);
      assert.equal(healed.promotedOrders[0].status, 'ready_for_pickup', 'Self-healing must keep status untouched');
      assert.equal(healed.promotedOrders[0].is_paid_online, true);
      assert.equal(healed.promotedOrders[0].payment_status, 'Paid');
      assert.equal(healed.promotedOrders[0].payment_method, 'Online');
      assert.equal(healed.promotedOrders[0].address_details.paidMidDelivery, true);
    }
  });

  test('6. Frontend portals & dataService wire Pay Online Now UI, rider modal auto-flip, KOT Paid Mid-Delivery, and safe returnUrl redirect without cart clear', () => {
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const mainJs = fs.readFileSync(path.join(ROOT_DIR, 'main.js'), 'utf8');
    const deliveryJs = fs.readFileSync(path.join(ROOT_DIR, 'delivery.js'), 'utf8');
    const adminJs = fs.readFileSync(path.join(ROOT_DIR, 'admin.js'), 'utf8');
    const dataServiceJs = fs.readFileSync(path.join(ROOT_DIR, 'dataService.js'), 'utf8');

    assert.match(indexHtml, /id="tracker-midpay-card"/);
    assert.match(mainJs, /function\s+canPayOrderMidDelivery\s*\(/);
    assert.match(mainJs, /function\s+isTakeawayOrder\s*\(/);
    assert.match(mainJs, /async\s+function\s+startMidDeliveryOnlinePayment\s*\(/);
    assert.match(mainJs, /async\s+function\s+finalizeMidDeliveryOnlinePayment\s*\(/);
    assert.match(mainJs, /create_mid_delivery_pg/);
    assert.match(mainJs, /data-midpay-id/);
    assert.match(mainJs, /mid_pay=1|isMidPayReturn/);

    // Verify Delivery Portal auto-flip alert wording & paidOnlineJustNow handling
    assert.match(deliveryJs, /✅ Paid Online — ₹0 to collect/);
    assert.match(deliveryJs, /function\s+flipConfirmModalToPaidOnline\s*\(/);
    assert.match(deliveryJs, /alreadyPaid/);
    assert.match(deliveryJs, /paidOnlineJustNow/);
    assert.match(deliveryJs, /Paid Mid-Delivery/);

    // Verify Kitchen Admin badges / KOT & Realtime sync wiring
    assert.match(adminJs, /Paid Mid-Delivery/);
    assert.match(adminJs, /PAID ONLINE \(MID-DELIVERY\)/);
    assert.match(dataServiceJs, /order_payment_updated/);
    assert.match(dataServiceJs, /applyMidDeliveryPaymentUpdate/);
    assert.match(dataServiceJs, /list\.unshift\(updatedOrder\)/);

    // Verify Android TWA redirect, retry unlock, and delivered COD separation
    assert.match(mainJs, /function\s+resetMidPayButtonsState\s*\(/);
    assert.match(mainJs, /async\s+function\s+recoverPendingMidPayIfAny\s*\(/);
    assert.match(mainJs, /window\.addEventListener\('pageshow'/);
    assert.match(mainJs, /isMidPayRedirectMatch/);
    assert.match(mainJs, /savera_pending_mid_pay/);
    assert.match(mainJs, /window\.history\.replaceState\(/);
    assert.match(deliveryJs, /if \(modalConfirmBackdrop\) modalConfirmBackdrop\.classList\.remove\('open'\)/);
    assert.match(deliveryJs, /isOpeningDoorstepScanner = false/);
  });

  test('7. Owner accounting & Rider cash summary classify mid-delivery paid strictly as Online and never misclassify delivered COD orders as Online', async () => {
    const { isOnlineOrderPayment } = await import('../owner.js');

    const midPaidDelivered = {
      id: '#ORD_ACC_MID',
      status: 'delivered',
      payment_method: 'Online',
      payment_status: 'Paid',
      is_paid_online: true,
      doorstep_upi: false,
      cash_collected: 0,
      cf_payment_status: 'SUCCESS',
      address_details: { paidMidDelivery: true }
    };
    const codCashDelivered = {
      id: '#ORD_ACC_COD',
      status: 'delivered',
      payment_method: 'cod',
      payment_status: 'Paid', // order-action mark_delivered marks COD payment_status='Paid' on cash collection!
      is_paid_online: false,
      doorstep_upi: false,
      cash_collected: 340
    };

    assert.equal(isOnlineOrderPayment(midPaidDelivered), true, 'Mid-delivery paid order must count strictly as Online');
    assert.equal(isOnlineOrderPayment(codCashDelivered), false, 'Delivered COD cash order must NEVER be misclassified as Online');
  });
});
