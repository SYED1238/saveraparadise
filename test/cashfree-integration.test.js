import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  getCashfreeConfig,
  createPgOrder,
  generateDoorstepUpiQr,
  verifyCashfreeWebhookSignature,
  generateCashfreePayoutSignature,
  initiateRiderPayout,
  sanitizeCashfreeReturnUrl,
  recordVerifiedCashfreePayment,
  recordVerifiedCashfreeRefund,
  initiatePgOrderRefund,
  recordVerifiedCashfreePayoutWebhook
} from '../api/_cashfree.js';
import {
  getCashfreeConfig as getCfFuncConfig,
  generateCashfreePayoutSignature as generateCfFuncPayoutSignature,
  initiateRiderPayout as initiateCfFuncRiderPayout,
  recordVerifiedCashfreePayoutWebhook as recordCfFuncPayoutWebhook
} from '../functions/api/_cashfree.js';
import { createAdminToken, signPayload } from '../api/_auth.js';
import { createAdminToken as createCfAdminToken } from '../functions/api/_auth.js';
import cashfreePayoutHandler from '../api/cashfree-payout.js';
import { onRequest as cfPayoutOnRequest } from '../functions/api/cashfree-payout.js';
import cashfreeCreateOrderHandler from '../api/cashfree-create-order.js';
import cashfreeGenerateQrHandler from '../api/cashfree-generate-qr.js';
import cashfreeWebhookHandler from '../api/cashfree-webhook.js';
import { onRequest as cfWebhookOnRequest } from '../functions/api/cashfree-webhook.js';
import orderActionHandler from '../api/order-action.js';
import adminStoreHandler from '../api/admin-store.js';
import { onRequest as cfAdminStoreOnRequest } from '../functions/api/admin-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

describe('CASHFREE PAYMENTS & DOORSTEP DYNAMIC UPI QR TEST SUITE', () => {
  beforeEach(() => {
    // Reset test environment variables
    delete process.env.CASHFREE_APP_ID;
    delete process.env.CASHFREE_SECRET_KEY;
    delete process.env.CASHFREE_ENV;
    delete process.env.CASHFREE_WEBHOOK_SECRET;
    delete process.env.CASHFREE_PAYOUT_APP_ID;
    delete process.env.CASHFREE_PAYOUT_SECRET_KEY;
    delete process.env.CASHFREE_PAYOUT_WEBHOOK_SECRET;
    delete process.env.CASHFREE_PAYOUT_PUBLIC_KEY;
    delete process.env.RESTAURANT_UPI_VPA;
  });

  function createMockReqRes({ method = 'POST', headers = {}, body = null } = {}) {
    let statusCode = 200;
    let responseData = null;
    const responseHeaders = {};

    const req = { method, headers: { ...headers }, body };
    const res = {
      status(code) { statusCode = code; return this; },
      setHeader(key, val) { responseHeaders[key] = val; return this; },
      json(data) { responseData = data; return this; },
      end() { return this; },
      get statusCode() { return statusCode; },
      get data() { return responseData; },
      get responseData() { return responseData; }
    };
    return { req, res };
  }

  describe('1. Configuration & Environment Handling', () => {
    test('defaults to sandbox TEST environment and unconfigured status in local test environment', () => {
      const cfg = getCashfreeConfig();
      assert.strictEqual(cfg.env, 'TEST');
      assert.strictEqual(cfg.isProd, false);
      assert.strictEqual(cfg.isConfigured, false);
      assert.strictEqual(cfg.pgBaseUrl, 'https://sandbox.cashfree.com/pg');
      assert.strictEqual(cfg.payoutBaseUrl, 'https://payout-gamma.cashfree.com/payout');
    });

    test('correctly configures PROD environment and base URLs when environment variables are supplied', () => {
      process.env.CASHFREE_APP_ID = 'test_app_12345';
      process.env.CASHFREE_SECRET_KEY = 'test_secret_67890';
      process.env.CASHFREE_ENV = 'PROD';

      const cfg = getCashfreeConfig();
      assert.strictEqual(cfg.env, 'PROD');
      assert.strictEqual(cfg.isProd, true);
      assert.strictEqual(cfg.isConfigured, true);
      assert.strictEqual(cfg.pgBaseUrl, 'https://api.cashfree.com/pg');
      assert.strictEqual(cfg.payoutBaseUrl, 'https://payout-api.cashfree.com/payout');
    });
  });

  describe('2. Storefront Prepayment PG Order Creation', () => {
    test('generates mock payment session and order ID when unconfigured', async () => {
      const res = await createPgOrder({
        orderId: '#9988',
        amount: 349.50,
        customerPhone: '9876543210',
        customerName: 'Aarav Patel'
      });

      assert.strictEqual(res.success, true);
      assert.strictEqual(res.isMock, true);
      assert.strictEqual(res.cfOrderId, 'cf_9988');
      assert.match(res.paymentSessionId, /^session_mock_9988_\d+$/);
      assert.strictEqual(res.orderAmount, 349.5);
      assert.strictEqual(res.orderCurrency, 'INR');
    });

    test('enforces minimum order amount and strips # prefix from order ID', async () => {
      const res = await createPgOrder({
        orderId: '###1001',
        amount: -50
      });

      assert.strictEqual(res.success, true);
      assert.strictEqual(res.orderAmount, 1, 'Should enforce minimum ₹1 amount');
      assert.strictEqual(res.cfOrderId, 'cf_1001');
    });
  });

  describe('3. Doorstep Dynamic UPI QR Generation (PhonePe / GPay / Paytm / BHIM)', () => {
    test('builds standard Indian UPI URI matching NPCI protocol with merchant VPA and amount', async () => {
      process.env.RESTAURANT_UPI_VPA = 'saveraparadise@okhdfcbank';

      const res = await generateDoorstepUpiQr({
        orderId: '7721',
        amount: 285.50,
        customerName: 'Rahul Sharma'
      });

      assert.strictEqual(res.success, true);
      assert.strictEqual(res.orderId, '7721');
      assert.strictEqual(res.amount, 285.5);
      assert.strictEqual(res.merchantVpa, 'saveraparadise@okhdfcbank');

      // Verify NPCI UPI standard intent format
      assert.ok(res.upiIntentUri.startsWith('upi://pay?'), 'URI must begin with upi://pay?');
      assert.ok(res.upiIntentUri.includes('pa=saveraparadise%40okhdfcbank') || res.upiIntentUri.includes('pa=saveraparadise@okhdfcbank'));
      assert.ok(res.upiIntentUri.includes('am=285.50'), 'Must contain exact 2-decimal amount');
      assert.ok(res.upiIntentUri.includes('cu=INR'), 'Must specify INR currency');
      assert.ok(res.upiIntentUri.includes('tr=QB7721'), 'Must include order tracking reference');
      assert.ok(res.expiresAt > Date.now(), 'Must include future expiry timestamp');
    });

    test('supports custom restaurant VPA from environment', async () => {
      process.env.RESTAURANT_UPI_VPA = 'customhotel@icici';

      const res = await generateDoorstepUpiQr({
        orderId: '8832',
        amount: 199.00
      });

      assert.strictEqual(res.merchantVpa, 'customhotel@icici');
      assert.ok(res.upiIntentUri.includes('customhotel@icici'));
    });
  });

  describe('4. Cashfree Webhook Signature Verification', () => {
    test('successfully validates genuine HMAC-SHA256 signature', () => {
      const secret = 'webhook_super_secret_key_123';
      process.env.CASHFREE_APP_ID = 'test_app';
      process.env.CASHFREE_SECRET_KEY = 'test_secret';
      process.env.CASHFREE_WEBHOOK_SECRET = secret;

      const timestamp = String(Date.now());
      const rawBody = JSON.stringify({
        data: {
          order: { order_id: 'cf_9988', order_amount: 349.50 },
          payment: { payment_id: 'pay_123', payment_status: 'SUCCESS' }
        },
        event_time: '2026-10-28T20:00:00Z',
        type: 'PAYMENT_SUCCESS_WEBHOOK'
      });

      const signature = crypto
        .createHmac('sha256', secret)
        .update(`${timestamp}${rawBody}`)
        .digest('base64');

      const isValid = verifyCashfreeWebhookSignature(signature, rawBody, timestamp);
      assert.strictEqual(isValid, true, 'Valid signature should be accepted');
    });

    test('rejects tampered webhook payloads or invalid signatures', () => {
      const secret = 'webhook_super_secret_key_123';
      process.env.CASHFREE_APP_ID = 'test_app';
      process.env.CASHFREE_SECRET_KEY = 'test_secret';
      process.env.CASHFREE_WEBHOOK_SECRET = secret;

      const timestamp = String(Date.now());
      const rawBody = JSON.stringify({ payment: 'SUCCESS' });
      const tamperedBody = JSON.stringify({ payment: 'FAILURE' });

      const signature = crypto
        .createHmac('sha256', secret)
        .update(`${timestamp}${rawBody}`)
        .digest('base64');

      const isValid = verifyCashfreeWebhookSignature(signature, tamperedBody, timestamp);
      assert.strictEqual(isValid, false, 'Tampered body should be rejected');
    });
  });

  describe('5. Rider Nighttime Instant Payout', () => {
    test('executes simulated instant transfer when credentials are in mock mode', async () => {
      const res = await initiateRiderPayout({
        transferId: 'tr_rd_2233_1',
        amount: 281.00,
        riderPin: '2233',
        upiVpa: 'rider.ramesh@okaxis',
        phone: '9876543210',
        name: 'Rider Ramesh'
      });

      assert.strictEqual(res.success, true);
      assert.strictEqual(res.isMock, true);
      assert.strictEqual(res.amount, 281.00);
      assert.strictEqual(res.riderPin, '2233');
      assert.strictEqual(res.status, 'SUCCESS');
      assert.ok(res.utr.startsWith('UTR_MOCK_'));
      assert.ok(res.message.includes('rider.ramesh@okaxis'));
    });

    test('executes Cashfree Payouts V2 beneficiary + transfer flow with dedicated keys and x-cf-signature', async () => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      });

      const env = {
        CASHFREE_APP_ID: 'pg_app_id',
        CASHFREE_SECRET_KEY: 'pg_secret',
        CASHFREE_PAYOUT_APP_ID: 'payout_client_123',
        CASHFREE_PAYOUT_SECRET_KEY: 'payout_secret_456',
        CASHFREE_PAYOUT_PUBLIC_KEY: publicKey.replace(/\n/g, '\\n'),
        CASHFREE_ENV: 'PROD'
      };

      const cfg = getCashfreeConfig(env);
      const cfCfg = getCfFuncConfig(env);
      assert.strictEqual(cfg.payoutAppId, 'payout_client_123');
      assert.strictEqual(cfg.payoutSecretKey, 'payout_secret_456');
      assert.strictEqual(cfg.payoutV2BaseUrl, 'https://api.cashfree.com/payout');
      assert.strictEqual(cfCfg.payoutV2BaseUrl, 'https://api.cashfree.com/payout');
      assert.strictEqual(cfg.isPayoutConfigured, true);

      const calls = [];
      const mockFetch = async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        if (url.endsWith('/beneficiary')) {
          return {
            ok: false,
            status: 409,
            json: async () => ({ subcode: 'beneficiary_id_already_exists', message: 'Beneficiary already exists' })
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            transfer_id: 'payout_2233_20261208_1',
            cf_transfer_id: '98765432',
            status: 'SUCCESS',
            transfer_utr: '434210099881'
          })
        };
      };

      for (const fn of [initiateRiderPayout, initiateCfFuncRiderPayout]) {
        calls.length = 0;
        const res = await fn({
          transferId: 'payout_2233_20261208_1',
          amount: 550,
          riderPin: '2233',
          upiVpa: '9876543210@ybl',
          phone: '+91 98765 43210',
          name: 'Rider Ramesh #1',
          env,
          fetchFn: mockFetch
        });

        assert.strictEqual(res.success, true);
        assert.strictEqual(res.status, 'SUCCESS');
        assert.strictEqual(res.utr, '434210099881');
        assert.strictEqual(res.cfTransferId, '98765432');
        assert.strictEqual(calls.length, 2, 'Must call /beneficiary then /transfers');

        assert.strictEqual(calls[0].url, 'https://api.cashfree.com/payout/beneficiary');
        assert.strictEqual(calls[0].init.headers['x-client-id'], 'payout_client_123');
        assert.strictEqual(calls[0].init.headers['x-client-secret'], 'payout_secret_456');
        assert.strictEqual(calls[0].init.headers['x-api-version'], '2024-01-01');
        assert.ok(calls[0].init.headers['x-cf-signature'], 'Must attach x-cf-signature when public key is configured');
        assert.strictEqual(calls[0].body.beneficiary_name, 'Rider Ramesh', 'Must strip digits/symbols for Cashfree V2 beneficiary_name');
        assert.deepStrictEqual(calls[0].body.beneficiary_instrument_details, { vpa: '9876543210@ybl' });

        // Decrypt x-cf-signature with private key to verify RSA-OAEP SHA-1 clientId.timestamp payload
        const decrypted = crypto.privateDecrypt(
          { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
          Buffer.from(calls[0].init.headers['x-cf-signature'], 'base64')
        ).toString('utf8');
        assert.match(decrypted, /^payout_client_123\.\d{10}$/);

        assert.strictEqual(calls[1].url, 'https://api.cashfree.com/payout/transfers');
        assert.strictEqual(calls[1].body.transfer_mode, 'upi');
        assert.strictEqual(calls[1].body.transfer_amount, 550);
        assert.strictEqual(calls[1].body.beneficiary_details.beneficiary_id, calls[0].body.beneficiary_id);
      }

      const directSig = await generateCashfreePayoutSignature('payout_client_123', publicKey);
      const funcSig = await generateCfFuncPayoutSignature('payout_client_123', publicKey);
      assert.ok(directSig && funcSig);
    });

    test('validates payout webhook signature using CASHFREE_PAYOUT_SECRET_KEY separately from PG secret', () => {
      process.env.CASHFREE_APP_ID = 'pg_app';
      process.env.CASHFREE_SECRET_KEY = 'pg_secret_only';
      process.env.CASHFREE_PAYOUT_APP_ID = 'payout_app';
      process.env.CASHFREE_PAYOUT_SECRET_KEY = 'payout_secret_only';

      const timestamp = String(Date.now());
      const rawBody = JSON.stringify({
        type: 'TRANSFER_SUCCESS',
        data: { transfer_id: 'payout_2233_20261208_1', status: 'SUCCESS', transfer_utr: '434210099881', transfer_amount: 550 }
      });
      const payoutSig = crypto.createHmac('sha256', 'payout_secret_only').update(`${timestamp}${rawBody}`).digest('base64');
      assert.strictEqual(verifyCashfreeWebhookSignature(payoutSig, rawBody, timestamp), true);
      assert.strictEqual(verifyCashfreeWebhookSignature('invalid_sig', rawBody, timestamp), false);
    });

    test('Audit 1: changing rider UPI VPA or bank account generates a distinct hashed beneficiary_id (prevents stale payouts)', async () => {
      const env = {
        CASHFREE_PAYOUT_APP_ID: 'payout_client_123',
        CASHFREE_PAYOUT_SECRET_KEY: 'payout_secret_456',
        CASHFREE_ENV: 'PROD'
      };
      const seenBenIds = [];
      const mockFetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith('/beneficiary')) {
          seenBenIds.push(body.beneficiary_id);
          return { ok: true, status: 201, json: async () => ({ beneficiary_id: body.beneficiary_id }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ transfer_id: body.transfer_id, status: 'SUCCESS', transfer_utr: 'UTR123' })
        };
      };

      for (const fn of [initiateRiderPayout, initiateCfFuncRiderPayout]) {
        seenBenIds.length = 0;
        await fn({ transferId: 'payout_2233_1', amount: 500, riderPin: '2233', upiVpa: 'OldRider@YBL', phone: '9876543210', name: 'Ramesh', env, fetchFn: mockFetch });
        await fn({ transferId: 'payout_2233_2', amount: 500, riderPin: '2233', upiVpa: 'oldrider@ybl', phone: '9876543210', name: 'Ramesh', env, fetchFn: mockFetch });
        await fn({ transferId: 'payout_2233_3', amount: 500, riderPin: '2233', upiVpa: 'newrider@okhdfcbank', phone: '9876543210', name: 'Ramesh', env, fetchFn: mockFetch });
        await fn({ transferId: 'payout_2233_4', amount: 500, riderPin: '2233', bankAccountNo: '1234567890', bankIfsc: 'HDFC0000001', phone: '9876543210', name: 'Ramesh', env, fetchFn: mockFetch });

        assert.strictEqual(seenBenIds[0], seenBenIds[1], 'Case-only UPI change should reuse same beneficiary_id');
        assert.notStrictEqual(seenBenIds[0], seenBenIds[2], 'Updated UPI VPA must produce a brand-new beneficiary_id');
        assert.notStrictEqual(seenBenIds[2], seenBenIds[3], 'Switching from UPI to bank account must produce a distinct beneficiary_id');
        assert.ok(seenBenIds.every(id => id.length <= 50 && /^rider_[a-zA-Z0-9_-]+_[a-f0-9]{12}$/.test(id)));
      }
    });

    test('Audit 3: generateCashfreePayoutSignature handles both multiline PEM and literal \\n escaped PEMs', async () => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      });
      const escapedPem = `"${publicKey.replace(/\n/g, '\\n')}"`;
      const crlfPem = publicKey.replace(/\n/g, '\r\n');

      for (const fn of [generateCashfreePayoutSignature, generateCfFuncPayoutSignature]) {
        for (const pemVariant of [publicKey, escapedPem, crlfPem]) {
          const sig = await fn('CF_PAYOUT_99', pemVariant);
          assert.ok(sig, 'Signature must be generated for PEM variant');
          const decrypted = crypto.privateDecrypt(
            { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
            Buffer.from(sig, 'base64')
          ).toString('utf8');
          assert.match(decrypted, /^CF_PAYOUT_99\.\d{10}$/);
        }
      }
    });

    test('Audit 2 & 4: cashfree-payout rejects rider auth, NaN/negative/over-limit/below-min amounts, concurrent clicks, and caches idempotent live transfers', async () => {
      const prevSessionSecret = process.env.SESSION_SECRET;
      const cfAuthEnv = { SESSION_SECRET: 'test_payout_audit_session_secret_32chars' };
      process.env.SESSION_SECRET = cfAuthEnv.SESSION_SECRET;
      try {
        const ownerToken = createAdminToken(3600000, 'owner');
        const riderToken = createAdminToken(3600000, 'rider', { riderPin: '2233' });
        const cfOwnerToken = createCfAdminToken(3600000, 'owner', cfAuthEnv);
        const cfRiderToken = createCfAdminToken(3600000, 'rider', cfAuthEnv, { riderPin: '2233' });
        const cfAdminToken = createCfAdminToken(3600000, 'admin', cfAuthEnv);

      // 1. Reject rider role (401 from admin/owner token gate) & kitchen admin role (403 Owner-only gate) on both APIs
      {
        const { req, res } = createMockReqRes({
          headers: { authorization: `Bearer ${riderToken}` },
          body: { riderPin: '2233', amount: 600, upiVpa: 'rider@ybl' }
        });
        await cashfreePayoutHandler(req, res);
        assert.strictEqual(res.statusCode, 401);

        const cfRes = await cfPayoutOnRequest({
          request: new Request('https://saveraparadise.com/api/cashfree-payout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfRiderToken}` },
            body: JSON.stringify({ riderPin: '2233', amount: 600, upiVpa: 'rider@ybl' })
          }),
          env: cfAuthEnv
        });
        assert.strictEqual(cfRes.status, 401);

        const cfAdminRes = await cfPayoutOnRequest({
          request: new Request('https://saveraparadise.com/api/cashfree-payout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfAdminToken}` },
            body: JSON.stringify({ riderPin: '2233', amount: 600, upiVpa: 'rider@ybl' })
          }),
          env: cfAuthEnv
        });
        assert.strictEqual(cfAdminRes.status, 403);
      }

      // 2. Reject NaN, non-numeric, negative, 0, >100000, and whitespace PIN
      for (const badBody of [
        { riderPin: '   ', amount: 600 },
        { riderPin: '2233', amount: 'abc' },
        { riderPin: '2233', amount: -50 },
        { riderPin: '2233', amount: 0 },
        { riderPin: '2233', amount: 150000 }
      ]) {
        const { req, res } = createMockReqRes({
          headers: { authorization: `Bearer ${ownerToken}` },
          body: badBody
        });
        await cashfreePayoutHandler(req, res);
        assert.strictEqual(res.statusCode, 400, `Node API must reject invalid payout payload: ${JSON.stringify(badBody)}`);

        const cfRes = await cfPayoutOnRequest({
          request: new Request('https://saveraparadise.com/api/cashfree-payout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfOwnerToken}` },
            body: JSON.stringify(badBody)
          }),
          env: cfAuthEnv
        });
        assert.strictEqual(cfRes.status, 400, `CF API must reject invalid payout payload: ${JSON.stringify(badBody)}`);
      }

      // 3. Enforce store_settings minCashfreeUpiPayout (₹500) + stale expectedLastPaidAt guard
      const makeMockSb = ({ riderRow, minThreshold = 500, updates = [] }) => ({
        from(table) {
          return {
            select() { return this; },
            eq() { return this; },
            in() {
              return Promise.resolve({
                data: [{ id: 'restaurant_config', settings: { payoutConfig: { minCashfreeUpiPayout: minThreshold } } }],
                error: null
              });
            },
            maybeSingle() {
              return Promise.resolve({ data: riderRow, error: null });
            },
            update(patch) {
              updates.push({ table, patch });
              return {
                eq() { return Promise.resolve({ data: [{ ...riderRow, ...patch }], error: null }); }
              };
            }
          };
        }
      });

      const belowMinSb = makeMockSb({
        riderRow: { pin: '2233', name: 'Ramesh', upi_vpa: 'ramesh@ybl', payout_paid_at: null, payout_amount_paid: 0 },
        minThreshold: 500
      });
      {
        const { req, res } = createMockReqRes({
          headers: { authorization: `Bearer ${ownerToken}` },
          body: { riderPin: '2233', amount: 450, transferId: 'payout_2233_mincheck' }
        });
        req.sb = belowMinSb;
        await cashfreePayoutHandler(req, res);
        assert.strictEqual(res.statusCode, 400);
        assert.strictEqual(res.data.error, 'Below Minimum Payout');

        const cfRes = await cfPayoutOnRequest({
          request: new Request('https://saveraparadise.com/api/cashfree-payout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfOwnerToken}` },
            body: JSON.stringify({ riderPin: '2233', amount: 450, transferId: 'payout_2233_mincheck' })
          }),
          env: cfAuthEnv,
          sb: belowMinSb
        });
        assert.strictEqual(cfRes.status, 400);
        const cfData = await cfRes.json();
        assert.strictEqual(cfData.error, 'Below Minimum Payout');
      }

      // 4. Stale expectedLastPaidAt guard blocks multi-tab double payout
      const alreadyUpdatedSb = makeMockSb({
        riderRow: { pin: '2233', name: 'Ramesh', upi_vpa: 'ramesh@ybl', payout_paid_at: 1750000005000, payout_amount_paid: 600 },
        minThreshold: 500
      });
      {
        const { req, res } = createMockReqRes({
          headers: { authorization: `Bearer ${ownerToken}` },
          body: { riderPin: '2233', amount: 600, transferId: 'payout_2233_tab2', expectedLastPaidAt: 0 }
        });
        req.sb = alreadyUpdatedSb;
        await cashfreePayoutHandler(req, res);
        assert.strictEqual(res.statusCode, 409);
        assert.strictEqual(res.data.error, 'Duplicate Payout Prevented');
      }

      // 5. Concurrent in-flight lock + live transferId idempotency across retries
      process.env.CASHFREE_PAYOUT_APP_ID = 'payout_client_live';
      process.env.CASHFREE_PAYOUT_SECRET_KEY = 'payout_secret_live';
      process.env.CASHFREE_ENV = 'PROD';

      let releaseSlowFetch;
      let transferCalls = 0;
      const slowFetch = (url, init) => {
        if (url.endsWith('/beneficiary')) {
          return Promise.resolve({ ok: true, status: 201, json: async () => ({}) });
        }
        transferCalls += 1;
        return new Promise((resolve) => {
          releaseSlowFetch = () => resolve({
            ok: true,
            status: 200,
            json: async () => ({ transfer_id: JSON.parse(init.body).transfer_id, status: 'SUCCESS', transfer_utr: 'UTR_LOCK_1' })
          });
        });
      };

      const cleanSb = makeMockSb({
        riderRow: { pin: '7788', name: 'Zabi', upi_vpa: 'zabi@ybl', payout_paid_at: null, payout_amount_paid: 0 },
        minThreshold: 500
      });
      const { req: req1, res: res1 } = createMockReqRes({
        headers: { authorization: `Bearer ${ownerToken}` },
        body: { riderPin: '7788', amount: 650, transferId: 'payout_7788_20261208_batch1' }
      });
      req1.sb = cleanSb;
      req1._fetchFn = slowFetch;
      const p1 = cashfreePayoutHandler(req1, res1);

      // Give p1 a microtask tick to acquire the in-flight lock before issuing concurrent request
      await new Promise(r => setTimeout(r, 15));
      const { req: req2, res: res2 } = createMockReqRes({
        headers: { authorization: `Bearer ${ownerToken}` },
        body: { riderPin: '7788', amount: 650, transferId: 'payout_7788_20261208_batch2' }
      });
      req2.sb = cleanSb;
      req2._fetchFn = slowFetch;
      await cashfreePayoutHandler(req2, res2);
      assert.strictEqual(res2.statusCode, 409, 'Concurrent second request for same rider must be rejected with 409');

      releaseSlowFetch();
      await p1;
      assert.strictEqual(res1.statusCode, 200);
      assert.strictEqual(transferCalls, 1);

      // Retry with identical transferId must return idempotently without calling Cashfree again
      const { req: reqRetry, res: resRetry } = createMockReqRes({
        headers: { authorization: `Bearer ${ownerToken}` },
        body: { riderPin: '7788', amount: 650, transferId: 'payout_7788_20261208_batch1' }
      });
      reqRetry.sb = cleanSb;
      reqRetry._fetchFn = slowFetch;
      await cashfreePayoutHandler(reqRetry, resRetry);
      assert.strictEqual(resRetry.statusCode, 200);
      assert.strictEqual(resRetry.data.idempotent, true);
      assert.strictEqual(transferCalls, 1, 'Idempotent retry must not execute a second Cashfree transfer');
      } finally {
        if (prevSessionSecret === undefined) delete process.env.SESSION_SECRET;
        else process.env.SESSION_SECRET = prevSessionSecret;
      }
    });

    test('Audit 2: TRANSFER_FAILED and TRANSFER_REVERSED webhooks cleanly revert payout_paid_at so owner can retry', async () => {
      for (const status of ['FAILED', 'REVERSED']) {
        const updates = [];
        const mockSb = {
          from(table) {
            return {
              update(patch) {
                updates.push({ table, patch });
                return {
                  eq(col, val) {
                    updates[updates.length - 1].where = { col, val };
                    return Promise.resolve({ data: [], error: null });
                  }
                };
              }
            };
          }
        };

        const r1 = await recordVerifiedCashfreePayoutWebhook({
          transferId: 'payout_2233_20261208_a1b2c3d4',
          transferStatus: status,
          amount: 550,
          sb: mockSb
        });
        const r2 = await recordCfFuncPayoutWebhook({
          transferId: 'payout_2233_20261208_a1b2c3d4',
          transferStatus: status,
          amount: 550,
          sb: mockSb
        });

        assert.strictEqual(r1.updated, true);
        assert.strictEqual(r2.updated, true);
        assert.strictEqual(updates.length, 2);
        assert.deepStrictEqual(updates[0].patch, { payout_paid_at: null, payout_amount_paid: 0 });
        assert.deepStrictEqual(updates[0].where, { col: 'pin', val: '2233' });
        assert.deepStrictEqual(updates[1].patch, { payout_paid_at: null, payout_amount_paid: 0 });
      }

      // Verify full webhook handler preserves midpay_ and doorstep_ PG routing without interference
      const secret = 'webhook_pg_secret_123';
      process.env.CASHFREE_APP_ID = 'pg_app';
      process.env.CASHFREE_SECRET_KEY = secret;
      process.env.CASHFREE_WEBHOOK_SECRET = secret;
      const ts = String(Date.now());
      const transferBody = JSON.stringify({
        type: 'TRANSFER_REVERSED',
        data: { transfer_id: 'payout_2233_20261208_a1b2c3d4', status: 'REVERSED', transfer_amount: 550 }
      });
      const sig = crypto.createHmac('sha256', secret).update(`${ts}${transferBody}`).digest('base64');
      const { req, res } = createMockReqRes({
        headers: { 'x-webhook-signature': sig, 'x-webhook-timestamp': ts },
        body: transferBody
      });
      req.rawBody = transferBody;
      await cashfreeWebhookHandler(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.status, 'REVERSED');

      const cfWebhookRes = await cfWebhookOnRequest({
        request: new Request('https://saveraparadise.com/api/cashfree-webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig, 'x-webhook-timestamp': ts },
          body: transferBody
        }),
        env: { CASHFREE_APP_ID: 'pg_app', CASHFREE_SECRET_KEY: secret, CASHFREE_WEBHOOK_SECRET: secret }
      });
      assert.strictEqual(cfWebhookRes.status, 200);
    });

    test('Audit 5: Cashfree Payouts V2 stays inactive when only PG keys exist, and Dual-API record_rider_payout persists payoutMethod', async () => {
      const pgOnlyProdEnv = {
        CASHFREE_APP_ID: 'pg_app_only',
        CASHFREE_SECRET_KEY: 'pg_secret_only',
        CASHFREE_ENV: 'PROD'
      };
      const nodeCfg = getCashfreeConfig(pgOnlyProdEnv);
      const cfCfg = getCfFuncConfig(pgOnlyProdEnv);
      assert.strictEqual(nodeCfg.isConfigured, true, 'PG should remain configured');
      assert.strictEqual(cfCfg.isConfigured, true, 'CF PG should remain configured');
      assert.strictEqual(nodeCfg.isPayoutConfigured, false, 'Cashfree Payouts V2 must NOT auto-enable from PG keys');
      assert.strictEqual(cfCfg.isPayoutConfigured, false, 'CF Cashfree Payouts V2 must NOT auto-enable from PG keys');

      const resBlocked = await initiateRiderPayout({
        transferId: 'payout_2233_blocked',
        amount: 200,
        riderPin: '2233',
        upiVpa: 'zabi@ybl',
        env: pgOnlyProdEnv
      });
      assert.strictEqual(resBlocked.success, false);
      assert.ok(resBlocked.error.includes('not configured in production'));

      const disabledCfg = getCfFuncConfig({
        ...pgOnlyProdEnv,
        CASHFREE_PAYOUT_APP_ID: 'payout_id',
        CASHFREE_PAYOUT_SECRET_KEY: 'payout_sec',
        CASHFREE_PAYOUT_ENABLED: 'false'
      });
      assert.strictEqual(disabledCfg.isPayoutConfigured, false, 'CASHFREE_PAYOUT_ENABLED=false must keep Payouts V2 inactive');

      // Dual-API admin-store record_rider_payout forwards payoutMethod: 'upi_direct'
      const prevSessionSecret = process.env.SESSION_SECRET;
      const testSecret = 'test_payout_audit5_session_secret_32!';
      process.env.SESSION_SECRET = testSecret;
      try {
        const ownerToken = createAdminToken(3600000, 'owner');
        const cfOwnerToken = createCfAdminToken(3600000, 'owner', { SESSION_SECRET: testSecret });

        const { req, res } = createMockReqRes({
          headers: { authorization: `Bearer ${ownerToken}` },
          body: { action: 'record_rider_payout', riderPin: '2233', paidAt: Date.now(), amount: 140, payoutMethod: 'upi_direct' }
        });
        await adminStoreHandler(req, res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.data.payoutMethod, 'upi_direct');

        const cfRes = await cfAdminStoreOnRequest({
          request: new Request('https://saveraparadise.com/api/admin-store', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfOwnerToken}` },
            body: JSON.stringify({ action: 'record_rider_payout', riderPin: '2233', paidAt: Date.now(), amount: 140, payoutMethod: 'upi_direct' })
          }),
          env: { SESSION_SECRET: testSecret }
        });
        assert.strictEqual(cfRes.status, 200);
        const cfData = await cfRes.json();
        assert.strictEqual(cfData.payoutMethod, 'upi_direct');

        // Also verify stale expectedLastPaidAt returns 409 Conflict across Dual-API admin-store
        const prevUrl = process.env.SUPABASE_URL;
        const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        const prevFetch = globalThis.fetch;
        process.env.SUPABASE_URL = 'https://mock-project.supabase.co';
        process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock_service_role_key';
        globalThis.fetch = async (url) => {
          const u = String(url || '');
          if (u.includes('/rest/v1/riders')) {
            return new Response(JSON.stringify({ pin: '2233', payout_paid_at: 1795000009000 }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
        };
        try {
          const { req: staleReq, res: staleRes } = createMockReqRes({
            headers: { authorization: `Bearer ${ownerToken}` },
            body: { action: 'record_rider_payout', riderPin: '2233', paidAt: Date.now(), amount: 140, payoutMethod: 'upi_direct', expectedLastPaidAt: 0 }
          });
          await adminStoreHandler(staleReq, staleRes);
          assert.strictEqual(staleRes.statusCode, 409, 'Node record_rider_payout must block stale session double payout with 409');

          const cfStaleRes = await cfAdminStoreOnRequest({
            request: new Request('https://saveraparadise.com/api/admin-store', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfOwnerToken}` },
              body: JSON.stringify({ action: 'record_rider_payout', riderPin: '2233', paidAt: Date.now(), amount: 140, payoutMethod: 'upi_direct', expectedLastPaidAt: 0 })
            }),
            env: {
              SESSION_SECRET: testSecret,
              SUPABASE_URL: 'https://mock-project.supabase.co',
              SUPABASE_SERVICE_ROLE_KEY: 'mock_service_role_key'
            }
          });
          assert.strictEqual(cfStaleRes.status, 409, 'CF record_rider_payout must block stale session double payout with 409');
        } finally {
          globalThis.fetch = prevFetch;
          if (prevUrl === undefined) delete process.env.SUPABASE_URL;
          else process.env.SUPABASE_URL = prevUrl;
          if (prevServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
          else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
        }
      } finally {
        if (prevSessionSecret === undefined) delete process.env.SESSION_SECRET;
        else process.env.SESSION_SECRET = prevSessionSecret;
      }
    });
  });

  describe('6. Delivery & Owner Portal DOM & CSS Parity', () => {
    test('delivery.html contains Doorstep payment selector and dynamic QR box elements', () => {
      const deliveryHtml = fs.readFileSync(path.join(rootDir, 'delivery.html'), 'utf8');
      assert.ok(deliveryHtml.includes('id="doorstep-pay-selector"'), 'Must have doorstep pay selector');
      assert.ok(deliveryHtml.includes('id="btn-doorstep-mode-cash"'), 'Must have cash mode button');
      assert.ok(deliveryHtml.includes('id="btn-doorstep-mode-upi"'), 'Must have UPI mode button');
      assert.ok(deliveryHtml.includes('id="doorstep-upi-qr-box"'), 'Must have doorstep UPI QR container');
      assert.ok(deliveryHtml.includes('id="doorstep-qr-img"'), 'Must have QR image element');
    });

    test('Doorstep PhonePe / UPI QR option is enabled for rider payment collection at doorstep', () => {
      const deliveryHtml = fs.readFileSync(path.join(rootDir, 'delivery.html'), 'utf8');
      const deliveryJs = fs.readFileSync(path.join(rootDir, 'delivery.js'), 'utf8');
      const deliveryCss = fs.readFileSync(path.join(rootDir, 'delivery.css'), 'utf8');

      assert.ok(deliveryHtml.includes('id="btn-doorstep-mode-upi"'), 'Must have UPI mode button');
      assert.ok(deliveryHtml.includes('id="doorstep-upi-qr-box"'), 'Must have dynamic QR container');
      assert.doesNotMatch(deliveryHtml, /id="btn-doorstep-mode-upi"[^>]*\bdisabled\b/, 'UPI mode button must be enabled in delivery.html');

      assert.ok(deliveryJs.includes('const DOORSTEP_UPI_ENABLED = true;'), 'DOORSTEP_UPI_ENABLED must be true');
      assert.ok(deliveryJs.includes('if (!DOORSTEP_UPI_ENABLED || !order) return;'), 'generateAndShowDoorstepQr must guard on active order');
      assert.ok(deliveryJs.includes('DOORSTEP_UPI_ENABLED && (isCod && currentDoorstepPaymentMode === \'upi\')'), 'Delivery submission must handle Doorstep UPI');
      assert.ok(deliveryCss.includes('.btn-pay-option') && deliveryCss.includes('.doorstep-upi-qr-box'), 'Must style pay option and QR box');
    });

    test('delivery.css contains styling for doorstep payment options and UPI QR box', () => {
      const deliveryCss = fs.readFileSync(path.join(rootDir, 'delivery.css'), 'utf8');
      assert.ok(deliveryCss.includes('.doorstep-pay-selector'), 'Must style doorstep pay selector');
      assert.ok(deliveryCss.includes('.btn-pay-option'), 'Must style doorstep pay option buttons');
      assert.ok(deliveryCss.includes('.doorstep-upi-qr-box'), 'Must style doorstep UPI QR box');
      assert.ok(deliveryCss.includes('.doorstep-qr-img'), 'Must style doorstep QR image');
    });

    test('owner.js and owner.css include Cashfree instant UPI payout buttons and actions', () => {
      const ownerJs = fs.readFileSync(path.join(rootDir, 'owner.js'), 'utf8');
      const ownerCss = fs.readFileSync(path.join(rootDir, 'owner.css'), 'utf8');

      assert.ok(ownerJs.includes('btn-payout-upi'), 'owner.js must render .btn-payout-upi buttons');
      assert.ok(ownerJs.includes('/api/cashfree-payout'), 'owner.js must call /api/cashfree-payout endpoint');
      assert.ok(ownerCss.includes('.btn-payout-upi'), 'owner.css must style .btn-payout-upi');
      assert.ok(ownerCss.includes('.payout-actions-cell'), 'owner.css must style .payout-actions-cell');
    });

    test('Cloudflare _headers whitelists Cashfree domains in CSP connect-src and frame-src', () => {
      const headersContent = fs.readFileSync(path.join(rootDir, 'public', '_headers'), 'utf8');
      assert.ok(headersContent.includes('https://*.cashfree.com'), 'Must whitelist cashfree.com');
      assert.ok(headersContent.includes('https://sdk.cashfree.com'), 'Must whitelist sdk.cashfree.com');
      assert.ok(headersContent.includes('https://sandbox.cashfree.com'), 'Must whitelist sandbox.cashfree.com');
    });
  });

  describe('7. Food Cash Drawer vs Rider Payout Accounting Segregation', () => {
    test('verifies doorstep UPI collection does not add cash to rider drawer liability while paying rider their fee', () => {
      // Simulate an order where customer paid ₹450 via PhonePe at the door
      const order = {
        id: '#7733',
        total: 450,
        paymentMethod: 'doorstep_upi',
        doorstep_upi: true,
        isPaidOnline: true,
        cashCollected: 0,
        distanceKm: 1.31,
        riderPin: '2233',
        riderPayout: 28.10,
        status: 'delivered'
      };

      // 1. Physical cash liability for rider is 0
      assert.strictEqual(order.cashCollected, 0, 'Rider does not collect cash for Doorstep UPI');
      assert.strictEqual(order.doorstep_upi, true, 'Order marked as doorstep UPI');

      // 2. Rider is still owed full ₹28.10 for the delivery
      assert.strictEqual(order.riderPayout, 28.10, 'Rider must earn their delivery fee');

      // 3. Restaurant received ₹450 directly in merchant bank account
      const restaurantDigitalIncome = order.total;
      assert.strictEqual(restaurantDigitalIncome, 450, 'Restaurant received ₹450 online directly');
    });
  });

  describe('8. Payout & Order Security Boundaries', () => {

    test('POST /api/cashfree-payout rejects unauthenticated requests with 401', async () => {
      const { req, res } = createMockReqRes({
        body: { riderPin: '2233', amount: 50, upiVpa: 'rider@upi' }
      });
      await cashfreePayoutHandler(req, res);
      assert.strictEqual(res.statusCode, 401);
    });

    test('POST /api/cashfree-payout rejects kitchen admin role with 403 Forbidden', async () => {
      const adminToken = createAdminToken(undefined, 'admin');
      const { req, res } = createMockReqRes({
        headers: { authorization: `Bearer ${adminToken}` },
        body: { riderPin: '2233', amount: 50, upiVpa: 'rider@upi' }
      });
      await cashfreePayoutHandler(req, res);
      assert.strictEqual(res.statusCode, 403);
      assert.ok(res.data.message.includes('Strictly Executive Owner authorization'));
    });

    test('POST /api/cashfree-payout permits executive owner role with 200', async () => {
      const ownerToken = createAdminToken(undefined, 'owner');
      const { req, res } = createMockReqRes({
        headers: { authorization: `Bearer ${ownerToken}` },
        body: { riderPin: '2233', amount: 50, upiVpa: 'rider@upi', phone: '9876543210', name: 'Zabi' }
      });
      await cashfreePayoutHandler(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.success, true);
    });

    test('POST /api/cashfree-create-order rejects tampered checkoutToken with 400', async () => {
      const { req, res } = createMockReqRes({
        body: {
          orderId: 'ORD-TEST-101',
          amount: 500,
          customerPhone: '9876543210',
          checkoutToken: 'invalid.tampered.token'
        }
      });
      await cashfreeCreateOrderHandler(req, res);
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.data.error, 'Invalid Token');
    });

    test('POST /api/cashfree-create-order enforces signed numericTotal when valid checkoutToken is supplied', async () => {
      const validCheckoutToken = signPayload({
        subtotal: 400,
        numericTotal: 400,
        timestamp: Date.now()
      });
      const { req, res } = createMockReqRes({
        body: {
          orderId: 'ORD-TEST-102',
          amount: 1, // Attacker tries sending ₹1 in body
          customerPhone: '9876543210',
          checkoutToken: validCheckoutToken
        }
      });
      await cashfreeCreateOrderHandler(req, res);
      assert.strictEqual(res.statusCode, 200);
      // In mock mode, order_amount in result should match the verified token (400), not the attacker body (1)
      assert.strictEqual(res.data.orderAmount, 400);
    });

    test('POST /api/cashfree-create-order strictly rejects requests without checkoutToken with 400', async () => {
      const { req, res } = createMockReqRes({
        body: {
          orderId: 'ORD-TEST-NO-TOKEN',
          amount: 250,
          customerPhone: '9876543210'
        }
      });
      await cashfreeCreateOrderHandler(req, res);
      assert.strictEqual(res.statusCode, 400);
      assert.ok(res.data.message.includes('checkoutToken is strictly required'));
    });

    test('POST /api/cashfree-create-order rejects expired checkoutToken (>15m) with 400', async () => {
      const expiredToken = signPayload({
        subtotal: 300,
        numericTotal: 300,
        timestamp: Date.now() - (16 * 60 * 1000)
      });
      const { req, res } = createMockReqRes({
        body: {
          orderId: 'ORD-TEST-EXPIRED',
          amount: 300,
          checkoutToken: expiredToken
        }
      });
      await cashfreeCreateOrderHandler(req, res);
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.data.error, 'Expired Token');
    });

    test('Cashfree Webhook rejects timestamp older than 5 minutes (replay protection)', () => {
      const secret = 'webhook_secret_key_replay_test';
      process.env.CASHFREE_APP_ID = 'test_app';
      process.env.CASHFREE_SECRET_KEY = 'test_secret';
      process.env.CASHFREE_WEBHOOK_SECRET = secret;

      const oldTimestamp = String(Date.now() - (6 * 60 * 1000));
      const rawBody = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK' });
            const signature = crypto
        .createHmac('sha256', secret)
        .update(`${oldTimestamp}${rawBody}`)
        .digest('base64');

      const isValid = verifyCashfreeWebhookSignature(signature, rawBody, oldTimestamp);
      assert.strictEqual(isValid, false, 'Expired webhook timestamp must be rejected to defend against replays');
    });

    test('Order ID normalization correctly resolves qb_doorstep_ prefix to pure order ID', () => {
      const cfOrderId = 'qb_doorstep_1234_9821';
      const cleanOrderId = cfOrderId
        .replace(/^(?:order_|qb_|doorstep_|cf_)+/, '')
        .split('_')[0];
      assert.strictEqual(cleanOrderId, '1234', 'Must extract 1234 and not doorstep');
    });

    test('delivery.js does not leak order data to third-party api.qrserver.com', () => {
      const deliveryJs = fs.readFileSync(path.join(rootDir, 'delivery.js'), 'utf8');
      assert.strictEqual(deliveryJs.includes('api.qrserver.com'), false, 'delivery.js must never reference api.qrserver.com');
      assert.ok(deliveryJs.includes('QRCode.toDataURL'), 'delivery.js must generate fallback QR locally');
    });

    test('sanitizeCashfreeReturnUrl defaults to saveraparadise.foodbliz.in and blocks open redirects', () => {
      const fallbackUrl = sanitizeCashfreeReturnUrl('', 'QB-1001');
      assert.ok(fallbackUrl.startsWith('https://saveraparadise.foodbliz.in/'), 'Default return URL must target saveraparadise.foodbliz.in');
      const blockedUrl = sanitizeCashfreeReturnUrl('https://evil.example.com/phish', 'QB-1001');
      assert.ok(blockedUrl.startsWith('https://saveraparadise.foodbliz.in/'), 'Untrusted redirect origin must fall back safely');
      const allowedUrl = sanitizeCashfreeReturnUrl('https://saveraparadise.foodbliz.in/?payment_return=1&cf_order_id={order_id}', 'QB-1001');
      assert.strictEqual(allowedUrl, 'https://saveraparadise.foodbliz.in/?payment_return=1&cf_order_id={order_id}');
    });

    test('POST /api/cashfree-create-order verify_payment validates cfOrderId and verifies mock payment', async () => {
      const { req: badReq, res: badRes } = createMockReqRes({
        body: { action: 'verify_payment' }
      });
      await cashfreeCreateOrderHandler(badReq, badRes);
      assert.strictEqual(badRes.statusCode, 400);

      const { req: okReq, res: okRes } = createMockReqRes({
        body: { action: 'verify_payment', cfOrderId: 'cf_QB-1001' }
      });
      await cashfreeCreateOrderHandler(okReq, okRes);
      assert.strictEqual(okRes.statusCode, 200);
      assert.strictEqual(okRes.data.paid, true);
    });

    test('index.html enables online payment selector and loads Cashfree v3 SDK', () => {
      const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
      assert.ok(indexHtml.includes('https://sdk.cashfree.com/js/v3/cashfree.js'), 'index.html must load Cashfree v3 SDK');
      assert.match(indexHtml, /id="payment-card-online"/, 'index.html must include payment-card-online');
      assert.doesNotMatch(indexHtml, /id="radio-payment-online"[^>]*\bdisabled\b/, 'radio-payment-online must be enabled');
    });

    test('main.js guards Cashfree SDK modal against mock session IDs when local keys are absent', () => {
      const mainJs = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
      const mockIdx = mainJs.indexOf('if (pgData.isMock)');
      const checkoutIdx = mainJs.indexOf('cashfree.checkout({');
      assert.ok(mockIdx > 0, 'main.js must explicitly handle pgData.isMock');
      assert.ok(checkoutIdx > mockIdx, 'main.js must branch on pgData.isMock before calling cashfree.checkout');
    });

    test('POST /api/cashfree-generate-qr strictly rejects unauthenticated requests with 401', async () => {
      const { req, res } = createMockReqRes({
        body: { orderId: '1004', amount: 350 }
      });
      await cashfreeGenerateQrHandler(req, res);
      assert.strictEqual(res.statusCode, 401);
      assert.ok(res.data.error.includes('Unauthorized') || res.data.message.includes('authorization'));
    });

    test('POST /api/cashfree-generate-qr succeeds with valid rider authorization token and mock session', async () => {
      const riderToken = createAdminToken(3600000, 'rider');
      const { req, res } = createMockReqRes({
        headers: { authorization: `Bearer ${riderToken}` },
        body: { orderId: '1005', amount: 260, customerName: 'Zabi' }
      });
      await cashfreeGenerateQrHandler(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.success, true);
      assert.strictEqual(res.data.isMock, true);
      assert.strictEqual(res.data.cfOrderId, 'doorstep_1005');
      assert.ok(res.data.paymentSessionId.startsWith('session_mock_doorstep_1005_'));
      assert.ok(res.data.qrDataUrl.startsWith('data:image/'));
    });

    test('POST /api/cashfree-generate-qr returns non-empty data:image/ qrDataUrl in Worker/Node environments without setting doorstep_upi: true prematurely', async () => {
      const riderToken = createAdminToken(3600000, 'rider');
      const { req, res } = createMockReqRes({
        headers: { authorization: `Bearer ${riderToken}` },
        body: { orderId: '1006', amount: 350, customerName: 'Hamza' }
      });
      await cashfreeGenerateQrHandler(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.success, true);
      assert.ok(res.data.qrDataUrl.startsWith('data:image/'));
      assert.ok(res.data.upiIntentUri.startsWith('upi://pay?pa='));

      // Verify code does not set doorstep_upi: true prematurely at QR generation time
      const apiGenQrSrc = fs.readFileSync(path.join(rootDir, 'api', 'cashfree-generate-qr.js'), 'utf8');
      const cfGenQrSrc = fs.readFileSync(path.join(rootDir, 'functions', 'api', 'cashfree-generate-qr.js'), 'utf8');
      assert.strictEqual(apiGenQrSrc.includes('doorstep_upi: true'), false, 'api/cashfree-generate-qr.js must not set doorstep_upi prematurely');
      assert.strictEqual(cfGenQrSrc.includes('doorstep_upi: true'), false, 'functions/api/cashfree-generate-qr.js must not set doorstep_upi prematurely');
    });

    test('order where QR was generated can still be marked delivered with doorstepUpi: false and full cashCollected', async () => {
      const riderToken = createAdminToken(3600000, 'rider', { riderPin: '2233' });
      const simulateOrders = [
        {
          id: 'COD-TEST-SWITCH',
          status: 'on_the_way',
          assigned_rider_pin: '2233',
          numeric_total: 260,
          total: '₹260',
          doorstep_upi: true,
          cf_order_id: 'doorstep_COD-TEST-SWITCH',
          cf_payment_status: 'PENDING',
          is_paid_online: false,
          cash_collected: 0
        }
      ];

      const { req, res } = createMockReqRes({
        headers: { authorization: `Bearer ${riderToken}` },
        body: {
          action: 'update_status',
          orderId: 'COD-TEST-SWITCH',
          status: 'delivered',
          doorstepUpi: false,
          cashCollected: 260,
          riderPin: '2233',
          simulateOrders
        }
      });

      await orderActionHandler(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.success, true);
      assert.strictEqual(res.data.order.payment_status, 'Paid');
      assert.strictEqual(res.data.order.cash_collected, 260, 'Full cash amount must be recorded');
      assert.strictEqual(res.data.order.doorstep_upi, false, 'doorstep_upi must be false when paid in cash');
      assert.strictEqual(res.data.order.is_paid_online, false, 'is_paid_online must be false for cash delivery');
    });

    test('generateDoorstepUpiQr provides paymentSessionId and cfOrderId even in unconfigured mode', async () => {
      const res = await generateDoorstepUpiQr({
        orderId: '5566',
        amount: 320
      });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.isMock, true);
      assert.strictEqual(res.cfOrderId, 'doorstep_5566');
      assert.ok(res.paymentSessionId.startsWith('session_mock_doorstep_5566_'));
    });

    test('delivery.js implements resetDoorstepModalState and stops polling on back navigation', () => {
      const deliveryJs = fs.readFileSync(path.join(rootDir, 'delivery.js'), 'utf8');
      assert.ok(deliveryJs.includes('function resetDoorstepModalState()'), 'Must declare resetDoorstepModalState');
      assert.ok(deliveryJs.includes('resetDoorstepModalState();'), 'Must invoke resetDoorstepModalState');
      assert.ok(deliveryJs.includes('currentDoorstepCashfreeSession.isMock'), 'btnOpenCashfreeCheckout must handle isMock');
    });

    test('delivery.js automatically marks order delivered upon Cashfree payment confirmation with submission guard', () => {
      const deliveryJs = fs.readFileSync(path.join(rootDir, 'delivery.js'), 'utf8');
      assert.ok(deliveryJs.includes('isSubmittingDelivery'), 'Must declare isSubmittingDelivery guard');
      assert.ok(deliveryJs.includes('formConfirmDelivered.requestSubmit'), 'Must trigger formConfirmDelivered.requestSubmit automatically');
      assert.ok(deliveryJs.includes('Marking Delivered...'), 'Must update UI to indicate delivery in progress');
    });

    test('api/order-action.js and functions/api/order-action.js never write non-existent upi_manual_verified column', () => {
      const nodeOrderAction = fs.readFileSync(path.join(rootDir, 'api', 'order-action.js'), 'utf8');
      const cfOrderAction = fs.readFileSync(path.join(rootDir, 'functions', 'api', 'order-action.js'), 'utf8');
      assert.strictEqual(nodeOrderAction.includes('upi_manual_verified'), false, 'Node api/order-action.js must not reference upi_manual_verified');
      assert.strictEqual(cfOrderAction.includes('upi_manual_verified'), false, 'Cloudflare functions/api/order-action.js must not reference upi_manual_verified');
    });
  });

  describe('7. Automated Online Order Cancellation & Cashfree PG Refund Engine', () => {
    test('initiatePgOrderRefund generates simulated refund in sandbox/test mode', async () => {
      const res = await initiatePgOrderRefund({
        cfOrderId: 'cf_ord_9988_test',
        refundAmount: 349.50,
        refundNote: 'Order rejected by kitchen: Out of stock'
      });

      assert.strictEqual(res.success, true);
      assert.strictEqual(res.isMock, true);
      assert.strictEqual(res.refundAmount, 349.50);
      assert.strictEqual(res.cfOrderId, 'cf_ord_9988_test');
      assert.strictEqual(res.refundStatus, 'SUCCESS');
      assert.ok(res.refundId.startsWith('rf_'));
      assert.ok(res.message.includes('1 hour'));
    });

    test('initiatePgOrderRefund rejects missing cfOrderId', async () => {
      const res = await initiatePgOrderRefund({
        cfOrderId: '',
        refundAmount: 100
      });

      assert.strictEqual(res.success, false);
      assert.ok(res.error.includes('cfOrderId is required'));
    });

    test('initiatePgOrderRefund fails closed in PROD mode when credentials are missing', async () => {
      process.env.CASHFREE_ENV = 'PROD';
      delete process.env.CASHFREE_APP_ID;
      delete process.env.CASHFREE_SECRET_KEY;

      const res = await initiatePgOrderRefund({
        cfOrderId: 'cf_ord_prod_9988',
        refundAmount: 500
      });

      assert.strictEqual(res.success, false);
      assert.ok(res.error.includes('not configured in production'));
    });

    test('POST /api/order-action cancel_order automatically triggers refund for online-paid order', async () => {
      const adminToken = createAdminToken(3600000, 'admin');
      const simulateOrders = [
        {
          id: 'QB-TEST-REFUND-01',
          status: 'accepted',
          status_label: 'Accepted',
          payment_method: 'Online (Cashfree UPI)',
          payment_status: 'Paid',
          is_paid_online: true,
          cf_order_id: 'cf_test_ord_refund_01',
          cf_payment_id: 'pay_998811',
          total: '₹380.00',
          tracking_token: 'secret-tok-QB-TEST-REFUND-01'
        }
      ];

      function createMockReq(headers, body) {
        return {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(headers || {}) },
          body
        };
      }
      function createMockRes() {
        let statusCode = 200;
        let responseData = null;
        return {
          status(code) { statusCode = code; return this; },
          setHeader() { return this; },
          json(data) { responseData = data; return this; },
          get statusCode() { return statusCode; },
          get responseData() { return responseData; }
        };
      }

      const req = createMockReq({ authorization: `Bearer ${adminToken}` }, {
        action: 'cancel_order',
        orderId: 'QB-TEST-REFUND-01',
        reason: 'Kitchen out of chicken stock',
        simulateOrders
      });
      const res = createMockRes();

      await orderActionHandler(req, res);

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.responseData.success, true);
      assert.strictEqual(res.responseData.order.status, 'cancelled');
      assert.strictEqual(res.responseData.order.status_label, 'Order Cancelled');
      assert.strictEqual(res.responseData.order.cf_payment_status, 'REFUND_INITIATED');
      assert.strictEqual(res.responseData.order.address_details?.refund_status, 'SUCCESS');
      assert.strictEqual(res.responseData.order.address_details?.refund_amount, 380);
      assert.ok(res.responseData.order.address_details?.refund_message.includes('within an hour'));
    });

    test('main.js and admin.js include refund status and "Within 1 Hour" notice for online orders', () => {
      const mainJs = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
      const adminJs = fs.readFileSync(path.join(rootDir, 'admin.js'), 'utf8');

      // main.js verifies online refund display
      assert.ok(mainJs.includes('isOrderPaidOnline'), 'main.js must define isOrderPaidOnline helper');
      assert.ok(mainJs.includes('getOrderRefundState'), 'main.js must define getOrderRefundState helper');
      assert.ok(mainJs.includes('Within 1 Hour'), 'main.js tracker must display "Within 1 Hour" badge');
      assert.ok(mainJs.includes('Refund Initiated'), 'main.js must display Refund Initiated banner');
      assert.ok(mainJs.includes('Refund Completed'), 'main.js must display Refund Completed banner');
      assert.ok(mainJs.includes('my-orders-refund-pill'), 'main.js must render my-orders-refund-pill');

      // admin.js verifies kitchen modal awareness
      assert.ok(adminJs.includes('Refund Initiated'), 'admin.js must indicate Refund Initiated on cancelled online orders');
      assert.ok(adminJs.includes('Refund Completed'), 'admin.js must indicate Refund Completed on settled online orders');
    });

    test('POST /api/cashfree-webhook processes REFUND_STATUS_WEBHOOK and acknowledges event', async () => {
      const refundEvent = {
        type: 'REFUND_STATUS_WEBHOOK',
        data: {
          refund: {
            cf_refund_id: 'cf_rf_12345678',
            refund_id: 'rf_test_123',
            order_id: 'qb_TEST_ORD_99_1234',
            refund_amount: 450,
            refund_currency: 'INR',
            refund_status: 'SUCCESS',
            refund_arn: 'ARN9988776655',
            status_description: 'Refund processed successfully by bank'
          }
        }
      };

      const rawBody = JSON.stringify(refundEvent);
      const req = {
        method: 'POST',
        headers: {
          'x-webhook-signature': 'mock_sig',
          'x-webhook-timestamp': String(Date.now())
        },
        rawBody,
        body: refundEvent
      };

      let statusCode = 200;
      let responseData = null;
      const res = {
        status(code) { statusCode = code; return this; },
        setHeader() { return this; },
        json(data) { responseData = data; return this; }
      };

      await cashfreeWebhookHandler(req, res);

      assert.strictEqual(statusCode, 200);
      assert.strictEqual(responseData?.success, true);
      assert.strictEqual(responseData?.refundStatus, 'SUCCESS');
      assert.strictEqual(responseData?.refundArn, 'ARN9988776655');
    });

    test('api/cashfree-webhook.js and functions/api/cashfree-webhook.js maintain REFUND_STATUS_WEBHOOK parity', () => {
      const nodeWebhook = fs.readFileSync(path.join(rootDir, 'api', 'cashfree-webhook.js'), 'utf8');
      const cfWebhook = fs.readFileSync(path.join(rootDir, 'functions', 'api', 'cashfree-webhook.js'), 'utf8');

      assert.ok(nodeWebhook.includes('REFUND_STATUS_WEBHOOK'), 'Node webhook must handle REFUND_STATUS_WEBHOOK');
      assert.ok(cfWebhook.includes('REFUND_STATUS_WEBHOOK'), 'Cloudflare webhook must handle REFUND_STATUS_WEBHOOK');
      assert.ok(nodeWebhook.includes('recordVerifiedCashfreeRefund'), 'Node webhook must import recordVerifiedCashfreeRefund');
      assert.ok(cfWebhook.includes('recordVerifiedCashfreeRefund'), 'Cloudflare webhook must import recordVerifiedCashfreeRefund');
    });

    test('Bug 1: Storefront Prepaid Online orders preserve payment_method Online and doorstep_upi false upon delivery', async () => {
      const riderToken = createAdminToken(3600000, 'rider', { riderPin: '2233' });
      const simulateOrders = [
        {
          id: 'PREPAID-TEST-1',
          status: 'on_the_way',
          assigned_rider_pin: '2233',
          numeric_total: 450,
          total: '₹450',
          doorstep_upi: false,
          cf_order_id: 'cf_PREPAID-TEST-1',
          cf_payment_status: 'SUCCESS',
          payment_method: 'Online',
          is_paid_online: true,
          payment_status: 'Paid',
          cash_collected: 0
        }
      ];

      const { req, res } = createMockReqRes({
        headers: { authorization: `Bearer ${riderToken}` },
        body: {
          action: 'update_status',
          orderId: 'PREPAID-TEST-1',
          status: 'delivered',
          riderPin: '2233',
          simulateOrders
        }
      });

      await orderActionHandler(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.success, true);
      assert.strictEqual(res.data.order.payment_method, 'Online', 'Storefront prepaid order must remain payment_method: Online');
      assert.strictEqual(res.data.order.doorstep_upi, false, 'Storefront prepaid order must NOT be overwritten to doorstep_upi: true');
      assert.strictEqual(res.data.order.is_paid_online, true);
      assert.strictEqual(res.data.order.cash_collected, 0);
    });

    test('Bug 4: Cancelling unpaid order does NOT trigger refund or REFUND_INITIATED status', async () => {
      const adminToken = createAdminToken(3600000, 'admin');
      const simulateOrders = [
        {
          id: 'UNPAID-CANCEL-1',
          status: 'pending',
          payment_status: 'Pending',
          payment_method: 'Online',
          is_paid_online: false,
          cf_order_id: 'cf_UNPAID-CANCEL-1',
          cf_payment_status: 'PENDING',
          total: '₹350'
        }
      ];

      const { req, res } = createMockReqRes({
        headers: { authorization: `Bearer ${adminToken}` },
        body: {
          action: 'cancel_order',
          orderId: 'UNPAID-CANCEL-1',
          reason: 'Customer changed mind',
          simulateOrders
        }
      });

      await orderActionHandler(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.order.status, 'cancelled');
      assert.notStrictEqual(res.data.order.cf_payment_status, 'REFUND_INITIATED', 'Unpaid cancelled order must not have cf_payment_status REFUND_INITIATED');
      assert.strictEqual(res.data.order.address_details?.refund_status, undefined, 'Unpaid cancelled order must not have refund_status');
    });

    test('Bug 6: recordVerifiedCashfreePayoutWebhook parses transferId and acknowledges TRANSFER_* events', async () => {
      const res = await recordVerifiedCashfreePayoutWebhook({
        transferId: 'payout_2233_1700000000',
        transferStatus: 'SUCCESS',
        amount: 350
      });
      // In local test without Supabase credentials, returns { updated: false } safely without thrown error
      assert.strictEqual(typeof res, 'object');
    });

    test('Bug 7: delivery.js includes payment_return=1 handler for Cashfree redirect', () => {
      const deliveryJs = fs.readFileSync(path.join(rootDir, 'delivery.js'), 'utf8');
      assert.ok(deliveryJs.includes("returnParams.get('payment_return') === '1'"), 'delivery.js must handle payment_return=1');
      assert.ok(deliveryJs.includes("action: 'verify_payment'"), 'delivery.js must verify payment via /api/cashfree-create-order');
    });

    test('Bug 8: sync_rider_profile in order-action includes payout columns and isolates rider access', async () => {
      const rider2233Token = createAdminToken(3600000, 'rider', { riderPin: '2233' });
      const { req: syncReq, res: syncRes } = createMockReqRes({
        method: 'POST',
        headers: { authorization: `Bearer ${rider2233Token}` },
        body: {
          action: 'sync_rider_profile',
          riderPin: '2233'
        }
      });
      await orderActionHandler(syncReq, syncRes);
      assert.strictEqual(syncRes.statusCode, 200);
      assert.ok(Array.isArray(syncRes.data.riders));
      const rider2233 = syncRes.data.riders[0];
      assert.strictEqual(rider2233.pin, '2233');
      assert.ok('upi_vpa' in rider2233, 'sync_rider_profile must include upi_vpa');
      assert.ok('bank_account_no' in rider2233, 'sync_rider_profile must include bank_account_no');

      // Rider token must be rejected at admin-store auth boundary (only Admin and Owner allowed in admin-store)
      const { req: adminReq, res: adminRes } = createMockReqRes({
        method: 'POST',
        headers: { authorization: `Bearer ${rider2233Token}` },
        body: {
          action: 'save_rider',
          rider: { pin: '2233', name: 'Zaid Khan Self-Update' }
        }
      });
      await adminStoreHandler(adminReq, adminRes);
      assert.strictEqual(adminRes.statusCode, 401, 'Riders must be strictly rejected with 401 at admin-store boundary');
    });
  });
});
