import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  WEEKLY_WELCOME_COOLDOWN_MS,
  normalizeCustomerEmail,
  escapeHtml,
  buildWelcomeEmail,
  buildOrderConfirmedEmail,
  buildPaymentReceiptEmail,
  buildDeliveredInvoiceEmail,
  sendWelcomeEmailIfEligible,
  sendOrderConfirmedEmail,
  sendCashfreeReceiptEmail,
  sendOrderDeliveredInvoiceEmail,
  resetTestEmailState,
  getTestEmailOutbox
} from '../functions/api/_resend.js';
import { recordVerifiedCashfreePayment } from '../functions/api/_cashfree.js';
import { onRequest as customerEmailEdgeHandler } from '../functions/api/customer-email.js';
import customerEmailNodeHandler from '../api/customer-email.js';
import { createAdminToken } from '../functions/api/_auth.js';

function createMockEmailSupabase({ initialOrders = [] } = {}) {
  const dispatchTable = new Map();
  const ordersTable = new Map();
  for (const ord of initialOrders) {
    ordersTable.set(ord.id, { ...ord });
  }

  return {
    dispatchTable,
    ordersTable,
    from(tableName) {
      if (tableName === 'email_dispatch_log') {
        return {
          select() {
            return {
              eq(col, val) {
                return {
                  async maybeSingle() {
                    const row = col === 'dispatch_key' ? dispatchTable.get(val) : null;
                    return { data: row ? { ...row } : null, error: null };
                  }
                };
              }
            };
          },
          async insert(rows) {
            const row = rows[0];
            if (dispatchTable.has(row.dispatch_key)) {
              return { error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
            }
            dispatchTable.set(row.dispatch_key, { ...row });
            return { data: [row], error: null };
          },
          update(patch) {
            const filters = [];
            const builder = {
              eq(col, val) {
                filters.push([col, val]);
                return builder;
              },
              async select() {
                const matched = [];
                for (const [k, row] of dispatchTable.entries()) {
                  const ok = filters.every(([col, val]) => row[col] === val);
                  if (ok) {
                    const next = { ...row, ...patch };
                    dispatchTable.set(k, next);
                    matched.push({ ...next });
                  }
                }
                return { data: matched, error: null };
              },
              then(resolve) {
                const matched = [];
                for (const [k, row] of dispatchTable.entries()) {
                  const ok = filters.every(([col, val]) => row[col] === val);
                  if (ok) {
                    const next = { ...row, ...patch };
                    dispatchTable.set(k, next);
                    matched.push({ ...next });
                  }
                }
                return Promise.resolve(resolve({ data: matched, error: null }));
              }
            };
            return builder;
          },
          delete() {
            const filters = [];
            const builder = {
              eq(col, val) {
                filters.push([col, val]);
                return builder;
              },
              then(resolve) {
                for (const [k, row] of dispatchTable.entries()) {
                  const ok = filters.every(([col, val]) => row[col] === val);
                  if (ok) dispatchTable.delete(k);
                }
                return Promise.resolve(resolve({ error: null }));
              }
            };
            return builder;
          }
        };
      }

      if (tableName === 'orders') {
        return {
          select() {
            const filters = [];
            return {
              eq(col, val) {
                filters.push({ type: 'eq', col, val });
                return this;
              },
              or(expr) {
                filters.push({ type: 'or', expr });
                return this;
              },
              async maybeSingle() {
                for (const row of ordersTable.values()) {
                  let matches = true;
                  for (const f of filters) {
                    if (f.type === 'eq' && row[f.col] !== f.val) matches = false;
                    if (f.type === 'or') {
                      const parts = f.expr.split(',').map(p => p.split('.eq.')[1]);
                      if (!parts.includes(row.id)) matches = false;
                    }
                  }
                  if (matches) return { data: { ...row }, error: null };
                }
                return { data: null, error: null };
              }
            };
          },
          update(patch) {
            const filters = [];
            return {
              eq(col, val) {
                filters.push([col, val]);
                return this;
              },
              select() {
                return {
                  async single() {
                    for (const [k, row] of ordersTable.entries()) {
                      const ok = filters.every(([col, val]) => row[col] === val);
                      if (ok) {
                        const next = { ...row, ...patch };
                        ordersTable.set(k, next);
                        return { data: { ...next }, error: null };
                      }
                    }
                    return { data: null, error: { message: 'Order not found' } };
                  }
                };
              }
            };
          }
        };
      }

      throw new Error(`Unexpected table ${tableName}`);
    }
  };
}

const mockEnv = {
  RESEND_API_KEY: 're_test_mock_key_123456',
  RESEND_FROM_EMAIL: 'Savera Paradise <orders@saveraparadise.foodbliz.in>',
  PUBLIC_APP_URL: 'https://saveraparadise.foodbliz.in',
  SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!',
  ADMIN_PIN: '8899',
  OWNER_PIN: '9900'
};

describe('RESEND TRANSACTIONAL EMAIL INTEGRATION SUITE', () => {
  beforeEach(() => {
    resetTestEmailState();
  });

  it('validates customer emails and rejects internal placeholder emails', () => {
    assert.equal(normalizeCustomerEmail('  Alice.User@Gmail.com '), 'alice.user@gmail.com');
    assert.equal(normalizeCustomerEmail('customer@saveraparadise.com'), '');
    assert.equal(normalizeCustomerEmail('foodie.google@gmail.com'), '');
    assert.equal(normalizeCustomerEmail('not-an-email'), '');
    assert.equal(normalizeCustomerEmail(''), '');
  });

  it('escapes HTML injection payloads in welcome, order confirmed, and invoice templates', () => {
    const xssName = '<script>alert("xss")</script>';
    const welcome = buildWelcomeEmail({ customerName: xssName, recipientEmail: 'user@example.com' });
    assert.ok(!welcome.html.includes('<script>'));
    assert.ok(welcome.html.includes('&lt;script&gt;'));

    const order = {
      id: '#QB-9012',
      customer_name: xssName,
      customer_email: 'user@example.com',
      delivery_address: '<img src=x onerror=alert(1)>',
      total: '₹420',
      items: [{ name: '<b>Biryani</b>', quantity: 2, price: 210, total: 420 }],
      address_details: { subtotal: 420, discount: 0, deliveryFee: 0, platformFee: 0 }
    };
    const confirmed = buildOrderConfirmedEmail({ order, isCashfreePaidReceipt: true });
    assert.ok(!confirmed.html.includes('<img src=x'));
    assert.ok(confirmed.html.includes('&lt;img src=x'));
    assert.ok(!confirmed.html.includes('<b>Biryani</b>'));
    assert.ok(confirmed.html.includes('&lt;b&gt;Biryani&lt;/b&gt;'));

    const invoice = buildDeliveredInvoiceEmail({ order });
    assert.ok(invoice.html.includes('INV-QB-9012'));
    assert.ok(!invoice.html.includes('<script>'));
    assert.equal(escapeHtml(`"a'&<>`), '&quot;a&#39;&amp;&lt;&gt;');
  });

  it('enforces strict 7-day weekly cooldown on login welcome emails and rolls back on failure', async () => {
    const sb = createMockEmailSupabase();
    const sentPayloads = [];
    const mockFetch = async (url, opts) => {
      sentPayloads.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ id: `re_msg_${sentPayloads.length}` }) };
    };

    const day0 = 1_765_000_000_000;

    // 1. First login sends welcome email
    const r1 = await sendWelcomeEmailIfEligible({
      email: 'Customer@Gmail.com',
      userId: 'uid_1',
      customerName: 'Aarav Kumar',
      env: mockEnv,
      sb,
      fetchFn: mockFetch,
      nowMs: day0
    });
    assert.equal(r1.sent, true);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].url, 'https://api.resend.com/emails');
    assert.equal(sentPayloads[0].body.from, 'Savera Paradise <orders@saveraparadise.foodbliz.in>');
    assert.deepEqual(sentPayloads[0].body.to, ['customer@gmail.com']);

    // 2. Second login 2 days later is throttled
    const r2 = await sendWelcomeEmailIfEligible({
      email: 'customer@gmail.com',
      userId: 'uid_1',
      customerName: 'Aarav Kumar',
      env: mockEnv,
      sb,
      fetchFn: mockFetch,
      nowMs: day0 + 2 * 24 * 60 * 60 * 1000
    });
    assert.equal(r2.sent, false);
    assert.equal(r2.throttled, true);
    assert.equal(sentPayloads.length, 1);

    // 3. Login at 6 days 23 hours is still throttled
    const r3 = await sendWelcomeEmailIfEligible({
      email: 'customer@gmail.com',
      userId: 'uid_1',
      customerName: 'Aarav Kumar',
      env: mockEnv,
      sb,
      fetchFn: mockFetch,
      nowMs: day0 + WEEKLY_WELCOME_COOLDOWN_MS - 1000
    });
    assert.equal(r3.sent, false);
    assert.equal(r3.throttled, true);
    assert.equal(sentPayloads.length, 1);

    // 4. Login after 7 days sends again!
    const r4 = await sendWelcomeEmailIfEligible({
      email: 'customer@gmail.com',
      userId: 'uid_1',
      customerName: 'Aarav Kumar',
      env: mockEnv,
      sb,
      fetchFn: mockFetch,
      nowMs: day0 + WEEKLY_WELCOME_COOLDOWN_MS
    });
    assert.equal(r4.sent, true);
    assert.equal(sentPayloads.length, 2);

    // 5. Failed Resend send rolls back slot so user isn't locked out for a week
    const failingFetch = async () => ({
      ok: false,
      status: 500,
      json: async () => ({ message: 'Temporary Resend outage' })
    });
    const rFail = await sendWelcomeEmailIfEligible({
      email: 'newuser@gmail.com',
      userId: 'uid_2',
      customerName: 'Zoya',
      env: mockEnv,
      sb,
      fetchFn: failingFetch,
      nowMs: day0
    });
    assert.equal(rFail.sent, false);
    assert.equal(sb.dispatchTable.has('welcome:newuser@gmail.com'), false);
  });

  it('sends idempotent Order Confirmed (COD & Cashfree), Cashfree Receipt, and Delivered Invoice emails', async () => {
    const sb = createMockEmailSupabase();
    const order = {
      id: '#QB-4411',
      customer_name: 'Rohan Sharma',
      customer_email: 'rohan@gmail.com',
      customer_phone: '9876543210',
      delivery_address: 'MG Road, Ramanagara 562159',
      pickup_code: '4411',
      payment_method: 'Online',
      payment_status: 'Paid',
      is_paid_online: true,
      cf_order_id: 'order_QB-4411_9911',
      cf_payment_id: 'cf_pay_98765',
      total: '₹525',
      cash_collected: 0,
      items: [
        { name: 'Mutton Biryani', quantity: 1, price: 320, total: 320 },
        { name: 'Tandoori Chicken (Half)', quantity: 1, price: 240, total: 240 }
      ],
      address_details: {
        subtotal: 560,
        discount: 50,
        appliedPromo: 'SAVE50',
        deliveryFee: 10,
        platformFee: 5
      }
    };

    // 1. Order Confirmed + Cashfree Payment Receipt
    const c1 = await sendOrderConfirmedEmail({ order, isCashfreePaidReceipt: true, env: mockEnv, sb });
    assert.equal(c1.sent, true);
    // Duplicate attempt is idempotent
    const c2 = await sendOrderConfirmedEmail({ order, isCashfreePaidReceipt: true, env: mockEnv, sb });
    assert.equal(c2.sent, false);
    assert.equal(c2.idempotent, true);

    // 2. Doorstep Cashfree Payment Receipt
    const p1 = await sendCashfreeReceiptEmail({
      order: { ...order, id: '#QB-4412', doorstep_upi: true, payment_method: 'doorstep_upi' },
      env: mockEnv,
      sb
    });
    assert.equal(p1.sent, true);

    // 3. Order Delivered + Itemized Payment Invoice
    const d1 = await sendOrderDeliveredInvoiceEmail({
      order: { ...order, status: 'delivered', delivered_at: Date.now() },
      env: mockEnv,
      sb
    });
    assert.equal(d1.sent, true);

    const outbox = getTestEmailOutbox();
    assert.equal(outbox.length, 3);
    assert.ok(outbox[0].subject.includes('Cashfree Receipt #QB-4411'));
    assert.ok(outbox[0].html.includes('cf_pay_98765'));
    assert.ok(outbox[0].html.includes('SAVE50'));
    assert.ok(outbox[1].subject.includes('Cashfree Payment Receipt #QB-4412'));
    assert.ok(outbox[2].subject.includes('Payment Invoice #QB-4411'));
    assert.ok(outbox[2].html.includes('INV-QB-4411'));
    assert.ok(outbox[2].html.includes('Mutton Biryani'));
    assert.ok(outbox[2].html.includes('PAID'));
  });

  it('recordVerifiedCashfreePayment dispatches Order Confirmed + Cashfree receipt email automatically', async () => {
    const sb = createMockEmailSupabase({
      initialOrders: [{
        id: '#QB-7788',
        customer_name: 'Neha Rao',
        customer_email: 'neha.rao@gmail.com',
        delivery_address: 'Station Road, Ramanagara',
        status: 'pending_payment',
        payment_status: 'Pending Payment',
        payment_method: 'Online',
        cf_order_id: 'order_QB-7788_1234',
        total: '₹300',
        items: [{ name: 'Paneer Tikka', quantity: 1, price: 300, total: 300 }]
      }]
    });

    const res = await recordVerifiedCashfreePayment({
      cfOrderId: 'order_QB-7788_1234',
      cfPaymentId: 'cf_pay_live_7788',
      paymentAmount: 300,
      cleanOrderId: 'QB-7788',
      env: mockEnv,
      sb
    });

    assert.equal(res.updated, true);
    assert.equal(res.order.payment_status, 'Paid');

    const outbox = getTestEmailOutbox();
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].to, 'neha.rao@gmail.com');
    assert.ok(outbox[0].subject.includes('#QB-7788'));
    assert.ok(outbox[0].html.includes('cf_pay_live_7788'));
  });

  it('POST /api/customer-email verifies Supabase customer session, protects owner test action, and maintains Edge/Node parity', async () => {
    const sb = createMockEmailSupabase();
    const calls = [];
    const mockFetch = async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ id: `re_api_${calls.length}` }) };
    };

    // 1. Rejects non-POST and missing Bearer token
    const getRes = await customerEmailEdgeHandler({
      request: new Request('https://saveraparadise.foodbliz.in/api/customer-email', { method: 'GET' }),
      env: mockEnv
    });
    assert.equal(getRes.status, 405);

    const unauthRes = await customerEmailEdgeHandler({
      request: new Request('https://saveraparadise.foodbliz.in/api/customer-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'send_welcome' })
      }),
      env: mockEnv
    });
    assert.equal(unauthRes.status, 401);

    // 2. Edge handler verifies session and sends weekly welcome once
    const testEnvEdge = {
      ...mockEnv,
      __testSupabaseClient: sb,
      __testFetchFn: mockFetch,
      __testNowMs: 1_765_100_000_000,
      __testVerifySupabaseUser: async (tok) => (
        tok === 'valid_sb_jwt_token_123456'
          ? { valid: true, user: { id: 'sb_u1', email: 'User@Foodbliz.in', user_metadata: { full_name: 'Sana Khan' } } }
          : { valid: false, error: 'Invalid token' }
      )
    };

    const okEdgeRes = await customerEmailEdgeHandler({
      request: new Request('https://saveraparadise.foodbliz.in/api/customer-email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid_sb_jwt_token_123456'
        },
        body: JSON.stringify({ action: 'send_welcome' })
      }),
      env: testEnvEdge
    });
    assert.equal(okEdgeRes.status, 200);
    const okEdgeData = await okEdgeRes.json();
    assert.equal(okEdgeData.sent, true);
    assert.equal(calls.length, 1);

    // 3. Node handler hits the same DB row and throttles within the same week
    let nodeStatus = 200;
    let nodeJson = null;
    await customerEmailNodeHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer valid_sb_jwt_token_123456' },
        body: { action: 'send_welcome' },
        __testEnv: testEnvEdge,
        __testSupabaseClient: sb,
        __testFetchFn: mockFetch,
        __testNowMs: 1_765_100_000_000 + 3600_000
      },
      {
        setHeader() {},
        status(c) { nodeStatus = c; return this; },
        json(d) { nodeJson = d; return this; },
        end() {}
      }
    );
    assert.equal(nodeStatus, 200);
    assert.equal(nodeJson.sent, false);
    assert.equal(nodeJson.throttled, true);
    assert.equal(calls.length, 1);

    // 4. send_test rejects admin token (owner only) and accepts owner token
    const adminToken = createAdminToken('admin', mockEnv);
    const adminDeniedRes = await customerEmailEdgeHandler({
      request: new Request('https://saveraparadise.foodbliz.in/api/customer-email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-token': adminToken
        },
        body: JSON.stringify({ action: 'send_test', to: 'motionauralis@gmail.com' })
      }),
      env: testEnvEdge
    });
    assert.equal(adminDeniedRes.status, 403);

    const ownerToken = createAdminToken('owner', mockEnv);
    const ownerAllowedRes = await customerEmailEdgeHandler({
      request: new Request('https://saveraparadise.foodbliz.in/api/customer-email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-token': ownerToken
        },
        body: JSON.stringify({ action: 'send_test', template: 'order_delivered_invoice', to: 'motionauralis@gmail.com' })
      }),
      env: testEnvEdge
    });
    assert.equal(ownerAllowedRes.status, 200);
    const ownerData = await ownerAllowedRes.json();
    assert.equal(ownerData.sent, true);
    assert.equal(calls.length, 2);
  });

  it('wires worker.js, vite.config.js, main.js, and maintains api/ <-> functions/api/ _resend.js parity', async () => {
    const workerModule = (await import('../worker.js')).default;
    const req = new Request('https://saveraparadise.foodbliz.in/api/customer-email', { method: 'GET' });
    const res = await workerModule.fetch(req, mockEnv);
    assert.equal(res.status, 405);

    const viteSrc = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.js'), 'utf8');
    assert.ok(viteSrc.includes("'/api/customer-email': './api/customer-email.js'"));

    const mainSrc = fs.readFileSync(path.resolve(process.cwd(), 'main.js'), 'utf8');
    assert.ok(mainSrc.includes("fetch('/api/customer-email'"));
    assert.ok(mainSrc.includes('WEEKLY_WELCOME_EMAIL_COOLDOWN_MS'));

    const edgeResend = fs.readFileSync(path.resolve(process.cwd(), 'functions/api/_resend.js'), 'utf8');
    const nodeResend = fs.readFileSync(path.resolve(process.cwd(), 'api/_resend.js'), 'utf8');
    assert.equal(edgeResend, nodeResend);

    const nodeCustomerEmailSrc = fs.readFileSync(path.resolve(process.cwd(), 'api/customer-email.js'), 'utf8');
    assert.ok(nodeCustomerEmailSrc.includes("'saveraparadise.pages.dev'") || nodeCustomerEmailSrc.includes('saveraparadise.pages.dev'));
  });
});
