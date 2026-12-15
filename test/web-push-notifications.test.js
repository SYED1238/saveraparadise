import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

process.env.NODE_ENV = 'test';
process.env.ADMIN_TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || 'test-admin-secret-for-push-suite-32chars';

import { generateVapidKeyPair } from '../scripts/generate-vapid-keys.mjs';
import * as apiWebPush from '../api/_webPush.js';
import * as cfWebPush from '../functions/api/_webPush.js';
import nodePushSubscribeHandler from '../api/push-subscribe.js';
import { onRequest as cfPushSubscribeHandler } from '../functions/api/push-subscribe.js';
import nodeOrderActionHandler from '../api/order-action.js';
import { onRequest as cfOrderActionHandler } from '../functions/api/order-action.js';
import { createAdminToken } from '../api/_auth.js';
import { createAdminToken as createCfAdminToken } from '../functions/api/_auth.js';
import {
  isIphoneSafariNonStandalone,
  subscribeOrderWebPush,
  syncActivePushSubscriptionForOrder
} from '../notificationService.js';

function createPushSubscriptionsMockSb(initialRows = []) {
  const rows = initialRows.map((r, idx) => ({
    id: r.id || `sub-uuid-${idx + 1}`,
    created_at: r.created_at || new Date().toISOString(),
    updated_at: r.updated_at || new Date().toISOString(),
    ...r
  }));

  const deletedEndpoints = [];
  const ordersMap = new Map([
    [
      'QB-8801',
      {
        id: '#QB-8801',
        status: 'accepted',
        step_index: 0,
        status_label: 'Accepted',
        eta: '25',
        customer_name: 'Ayaan Khan',
        customer_phone: '9876543210',
        payment_method: 'COD',
        payment_status: 'Unpaid',
        is_paid_online: false,
        total: '₹340',
        address_details: { orderScope: 'main_only' }
      }
    ],
    [
      'QB-8802',
      {
        id: '#QB-8802',
        status: 'ready_for_pickup',
        step_index: 2,
        status_label: 'Ready for Pickup',
        eta: '12',
        customer_name: 'Sara',
        customer_phone: '9123456789',
        payment_method: 'Online',
        payment_status: 'Paid',
        is_paid_online: true,
        cf_order_id: 'cf_ord_8802',
        cf_payment_id: 'cf_pay_8802',
        total: '₹590',
        address_details: { orderScope: 'main_only' }
      }
    ],
    [
      'QB-9910',
      {
        id: '#QB-9910',
        status: 'accepted',
        step_index: 0,
        status_label: 'Accepted',
        customer_name: 'Push Subscriber',
        customer_phone: '9876543210',
        customer_email: 'subscriber@example.com',
        tracking_token: 'tok-push-9910',
        payment_method: 'COD',
        payment_status: 'Unpaid',
        is_paid_online: false,
        total: '₹340',
        address_details: { orderScope: 'main_only', userId: 'cust-user-9910' }
      }
    ]
  ]);

  function findOrderByVariants(variants) {
    const cleanSet = new Set(variants.map((v) => String(v).replace(/^#/, '')));
    for (const [k, v] of ordersMap.entries()) {
      if (cleanSet.has(k) || cleanSet.has(String(v.id).replace(/^#/, ''))) {
        return v;
      }
    }
    return null;
  }

  function matchOrClause(row, clause) {
    const parts = String(clause || '').split(',').map((s) => s.trim()).filter(Boolean);
    return parts.some((p) => {
      const m = p.match(/^([a-zA-Z0-9_]+)\.eq\.(.+)$/);
      if (!m) return false;
      const [, col, val] = m;
      return String(row?.[col] ?? '') === val;
    });
  }

  const sb = {
    _rows: rows,
    _deletedEndpoints: deletedEndpoints,
    _ordersMap: ordersMap,
    from(table) {
      if (table === 'push_subscriptions') {
        return {
          upsert(payload) {
            const idx = rows.findIndex((r) => r.endpoint === payload.endpoint);
            let saved;
            if (idx >= 0) {
              rows[idx] = { ...rows[idx], ...payload };
              saved = rows[idx];
            } else {
              saved = {
                id: `sub-uuid-${rows.length + 1}`,
                customer_phone: null,
                order_id: null,
                user_agent: null,
                created_at: new Date().toISOString(),
                ...payload
              };
              rows.push(saved);
            }
            return {
              select() {
                return Promise.resolve({ data: [saved], error: null });
              }
            };
          },
          select() {
            return {
              or(clause) {
                const matched = rows.filter((r) => matchOrClause(r, clause));
                return Promise.resolve({ data: matched, error: null });
              },
              eq(col, val) {
                const matched = rows.filter((r) => String(r?.[col] ?? '') === String(val));
                return Promise.resolve({ data: matched, error: null });
              }
            };
          },
          delete() {
            return {
              eq(col, val) {
                for (let i = rows.length - 1; i >= 0; i -= 1) {
                  if (String(rows[i]?.[col] ?? '') === String(val)) {
                    deletedEndpoints.push(rows[i].endpoint);
                    rows.splice(i, 1);
                  }
                }
                return Promise.resolve({ data: null, error: null });
              }
            };
          }
        };
      }

      if (table === 'orders') {
        let mode = 'select';
        let updateData = null;
        const eqFilters = {};
        let orClause = '';
        let inFilter = null;

        const execute = () => {
          let targetOrders = [];
          if (orClause) {
            const idMatches = [];
            orClause.split(',').forEach((term) => {
              const m = term.match(/^id\.eq\.(.+)$/);
              if (m) idMatches.push(m[1]);
            });
            const found = findOrderByVariants(idMatches);
            if (found) targetOrders = [found];
          } else if (eqFilters.id) {
            const found = findOrderByVariants([eqFilters.id]);
            if (found) targetOrders = [found];
          } else {
            targetOrders = Array.from(ordersMap.values());
          }

          targetOrders = targetOrders.filter((o) => {
            for (const [k, v] of Object.entries(eqFilters)) {
              if (k === 'id') continue;
              if (String(o[k] ?? '') !== String(v)) return false;
            }
            if (inFilter && !inFilter.vals.includes(o[inFilter.col])) return false;
            return true;
          });

          if (mode === 'update') {
            const updatedRows = targetOrders.map((o) => {
              const merged = { ...o, ...updateData };
              ordersMap.set(String(merged.id).replace(/^#/, ''), merged);
              return merged;
            });
            return Promise.resolve({ data: updatedRows, error: null });
          }
          return Promise.resolve({ data: targetOrders, error: null });
        };

        const chain = {
          select() {
            if (mode === 'update') return execute();
            mode = 'select';
            return chain;
          },
          update(patch) {
            mode = 'update';
            updateData = patch;
            return chain;
          },
          eq(col, val) {
            eqFilters[col] = val;
            return chain;
          },
          neq() {
            return chain;
          },
          in(col, vals) {
            inFilter = { col, vals };
            return chain;
          },
          or(clause) {
            if (!orClause) orClause = clause;
            return chain;
          },
          maybeSingle() {
            return execute().then((r) => ({ data: r.data?.[0] || null, error: r.error }));
          },
          then(resolve, reject) {
            return execute().then(resolve, reject);
          }
        };
        return chain;
      }

      if (table === 'riders') {
        const chain = {
          select() { return chain; },
          eq() { return chain; },
          maybeSingle() {
            return Promise.resolve({ data: { pin: '1234', max_active_orders: 2 }, error: null });
          }
        };
        return chain;
      }

      if (table === 'corners' || table === 'corner_dish_pricing' || table === 'store_settings') {
        const chain = {
          select() { return chain; },
          eq() { return chain; },
          maybeSingle() { return Promise.resolve({ data: null, error: null }); },
          then(resolve) { return Promise.resolve({ data: [], error: null }).then(resolve); }
        };
        return chain;
      }

      const emptyChain = {
        select() { return emptyChain; },
        eq() { return emptyChain; },
        or() { return emptyChain; },
        maybeSingle() { return Promise.resolve({ data: null, error: null }); },
        then(resolve) { return Promise.resolve({ data: [], error: null }).then(resolve); }
      };
      return emptyChain;
    },
    rpc: undefined
  };

  return sb;
}

function createNodeMockRes() {
  const headers = {};
  const state = { statusCode: 200, jsonBody: null, ended: false };
  const res = {
    setHeader(k, v) {
      headers[String(k).toLowerCase()] = v;
    },
    status(code) {
      state.statusCode = code;
      return res;
    },
    json(data) {
      state.jsonBody = data;
      state.ended = true;
      return res;
    },
    end() {
      state.ended = true;
      return res;
    }
  };
  return { res, state, headers };
}

function generateSubscriberSubscription(endpoint = 'https://fcm.googleapis.com/fcm/send/device-token-123') {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const uaPub = ecdh.getPublicKey(); // 65-byte uncompressed point
  const authSecret = crypto.randomBytes(16);

  return {
    subscription: {
      endpoint,
      keys: {
        p256dh: uaPub.toString('base64url'),
        auth: authSecret.toString('base64url')
      }
    },
    ecdh,
    uaPub,
    authSecret
  };
}

function decryptAes128GcmPayload(encryptedBody, ecdh, uaPub, authSecret) {
  const buf = Buffer.from(encryptedBody);
  const salt = buf.subarray(0, 16);
  const rs = buf.readUInt32BE(16);
  const idlen = buf[20];
  assert.equal(idlen, 65, 'RFC 8188 keyid length must be 65 bytes');
  const asPub = buf.subarray(21, 21 + idlen);
  const ciphertextAndTag = buf.subarray(21 + idlen);
  assert.ok(ciphertextAndTag.length > 16, 'Ciphertext must include 16-byte GCM auth tag');

  const tag = ciphertextAndTag.subarray(ciphertextAndTag.length - 16);
  const ciphertext = ciphertextAndTag.subarray(0, ciphertextAndTag.length - 16);

  const ecdhSecret = ecdh.computeSecret(asPub);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPub, asPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  // Strip RFC 8188 final record delimiter 0x02 + trailing zero padding
  let end = decrypted.length - 1;
  while (end >= 0 && decrypted[end] === 0x00) end -= 1;
  assert.equal(decrypted[end], 0x02, 'Last non-zero byte of RFC 8188 record must be 0x02');
  assert.ok(rs >= 18);

  return decrypted.subarray(0, end).toString('utf8');
}

test('WEB PUSH LIVE LOCK-SCREEN ORDER TRACKING SUITE', async (t) => {
  const vapidKeys = generateVapidKeyPair();
  const validEnv = {
    VAPID_PUBLIC_KEY: vapidKeys.publicKey,
    VAPID_PRIVATE_KEY: vapidKeys.privateKey,
    VAPID_SUBJECT: 'mailto:support@saveraparadise.foodbliz.in'
  };

  await t.test('1. Migration 28 SQL, Rollback 28 SQL, .env.example, and scripts/generate-vapid-keys.mjs', () => {
    const migSql = fs.readFileSync(path.join(ROOT_DIR, 'supabase_migration_28_push_subscriptions.sql'), 'utf8');
    const rbSql = fs.readFileSync(path.join(ROOT_DIR, 'supabase_rollback_28_push_subscriptions.sql'), 'utf8');
    const envExample = fs.readFileSync(path.join(ROOT_DIR, '.env.example'), 'utf8');

    assert.match(migSql, /CREATE TABLE IF NOT EXISTS public\.push_subscriptions/i);
    for (const col of [
      'id UUID PRIMARY KEY',
      'endpoint TEXT UNIQUE NOT NULL',
      'p256dh TEXT NOT NULL',
      'auth TEXT NOT NULL',
      'customer_phone TEXT',
      'order_id TEXT',
      'user_agent TEXT',
      'created_at TIMESTAMPTZ',
      'updated_at TIMESTAMPTZ'
    ]) {
      assert.ok(migSql.includes(col), `Migration missing column definition: ${col}`);
    }
    assert.match(migSql, /CREATE INDEX IF NOT EXISTS idx_push_subscriptions_customer_phone/i);
    assert.match(migSql, /CREATE INDEX IF NOT EXISTS idx_push_subscriptions_order_id/i);
    assert.match(migSql, /ENABLE ROW LEVEL SECURITY/i);
    assert.match(migSql, /REVOKE ALL ON TABLE public\.push_subscriptions FROM anon/i);
    assert.match(migSql, /REVOKE ALL ON TABLE public\.push_subscriptions FROM authenticated/i);
    assert.match(migSql, /GRANT ALL ON TABLE public\.push_subscriptions TO service_role/i);
    assert.match(rbSql, /DROP TABLE IF EXISTS public\.push_subscriptions/i);

    assert.match(envExample, /VAPID_PUBLIC_KEY=/);
    assert.match(envExample, /VAPID_PRIVATE_KEY=/);
    assert.match(envExample, /VAPID_SUBJECT=mailto:support@saveraparadise\.foodbliz\.in/);

    const pubBytes = Buffer.from(vapidKeys.publicKey, 'base64url');
    const privBytes = Buffer.from(vapidKeys.privateKey, 'base64url');
    assert.equal(pubBytes.length, 65);
    assert.equal(pubBytes[0], 0x04);
    assert.equal(privBytes.length, 32);
    assert.equal(vapidKeys.subject, 'mailto:support@saveraparadise.foodbliz.in');
  });

  await t.test('2. Dual-API _webPush helper parity and RFC 8292 ES256 JWT + RFC 8291 aes128gcm round-trip', async () => {
    const nodeCode = fs.readFileSync(path.join(ROOT_DIR, 'api', '_webPush.js'), 'utf8');
    const cfCode = fs.readFileSync(path.join(ROOT_DIR, 'functions', 'api', '_webPush.js'), 'utf8');
    assert.equal(nodeCode, cfCode, 'api/_webPush.js and functions/api/_webPush.js must be byte-for-byte identical');

    const { authorization, jwt, publicKey, claims } = await apiWebPush.createVapidAuthHeader(
      'https://web.push.apple.com/QBaBcDef123',
      validEnv,
      { nowSeconds: 1750000000 }
    );
    assert.equal(publicKey, vapidKeys.publicKey);
    assert.ok(authorization.startsWith(`vapid t=${jwt}, k=${vapidKeys.publicKey}`));

    const [hdrB64, payB64, sigB64] = jwt.split('.');
    const header = JSON.parse(Buffer.from(hdrB64, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(payB64, 'base64url').toString('utf8'));
    assert.deepEqual(header, { typ: 'JWT', alg: 'ES256' });
    assert.equal(claims.aud, 'https://web.push.apple.com');
    assert.equal(payload.aud, 'https://web.push.apple.com');
    assert.equal(payload.sub, 'mailto:support@saveraparadise.foodbliz.in');
    assert.ok(payload.exp - 1750000000 <= 24 * 3600);

    // Independently verify ES256 signature using public key via Node crypto
    const pubRaw = Buffer.from(vapidKeys.publicKey, 'base64url');
    const verifyKey = crypto.createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: pubRaw.subarray(1, 33).toString('base64url'),
        y: pubRaw.subarray(33, 65).toString('base64url')
      },
      format: 'jwk'
    });
    const sigOk = crypto.verify(
      'sha256',
      Buffer.from(`${hdrB64}.${payB64}`, 'utf8'),
      { key: verifyKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(sigB64, 'base64url')
    );
    assert.equal(sigOk, true, 'VAPID JWT ES256 signature must verify cleanly against public key');

    // RFC 8291 aes128gcm round-trip decrypt check
    const subBundle = generateSubscriberSubscription();
    const pushMessage = {
      title: 'Arriving in 8 mins',
      body: 'Rider Imran is on the way with your order',
      tag: 'savera-order-QB-8801',
      renotify: true,
      silent: false,
      url: '/?trackOrder=QB-8801',
      orderId: 'QB-8801'
    };

    const encrypted = await cfWebPush.encryptWebPushPayload(subBundle.subscription, pushMessage);
    const decryptedJson = decryptAes128GcmPayload(
      encrypted.body,
      subBundle.ecdh,
      subBundle.uaPub,
      subBundle.authSecret
    );
    assert.deepEqual(JSON.parse(decryptedJson), pushMessage);
  });

  await t.test('3. Graceful no-op when unconfigured + 404/410 stale subscription auto-cleanup + endpoint deduplication', async () => {
    const subBundle = generateSubscriberSubscription('https://fcm.googleapis.com/fcm/send/stale-410');
    const sub404Bundle = generateSubscriberSubscription('https://updates.push.services.mozilla.com/wpush/v2/stale-404');
    const sb = createPushSubscriptionsMockSb([
      {
        endpoint: subBundle.subscription.endpoint,
        p256dh: subBundle.subscription.keys.p256dh,
        auth: subBundle.subscription.keys.auth,
        order_id: '#QB-8801',
        customer_phone: '9876543210'
      },
      {
        endpoint: sub404Bundle.subscription.endpoint,
        p256dh: sub404Bundle.subscription.keys.p256dh,
        auth: sub404Bundle.subscription.keys.auth,
        order_id: 'QB-8801',
        customer_phone: '9876543210'
      }
    ]);

    // Unconfigured VAPID env: must no-op cleanly without throwing or deleting
    const unconfiguredSend = await apiWebPush.sendWebPushToSubscription(
      subBundle.subscription,
      { title: 'Test' },
      { env: { VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' }, sb }
    );
    assert.equal(unconfiguredSend.skipped, true);
    assert.equal(unconfiguredSend.reason, 'vapid_not_configured');
    assert.equal(sb._rows.length, 2);

    // 410 Gone + 404 Not Found responses must auto-delete stale subscriptions
    const gatewayCalls = [];
    const mockFetch = async (url, init) => {
      gatewayCalls.push({ url, headers: init.headers, bodyLen: init.body?.byteLength });
      if (url.endsWith('stale-410')) return new Response('Gone', { status: 410 });
      if (url.endsWith('stale-404')) return new Response('Not Found', { status: 404 });
      return new Response('', { status: 201 });
    };

    const notifyResult = await apiWebPush.notifyOrderStatusPush({
      order: { id: '#QB-8801', customer_phone: '+91 98765 43210' },
      status: 'cooking',
      prevStatus: 'accepted',
      env: validEnv,
      sb,
      fetchFn: mockFetch
    });

    assert.equal(notifyResult.ok, true);
    assert.equal(notifyResult.total, 2, 'Deduplicated by endpoint across order_id and customer_phone matches');
    assert.equal(notifyResult.deleted, 2);
    assert.equal(gatewayCalls.length, 2);
    assert.equal(sb._rows.length, 0, 'Both 410 and 404 endpoints must be auto-deleted from push_subscriptions');
    assert.ok(sb._deletedEndpoints.includes(subBundle.subscription.endpoint));
    assert.ok(sb._deletedEndpoints.includes(sub404Bundle.subscription.endpoint));
  });

  await t.test('4. Dual-API /api/push-subscribe validation, upsert, delete, and worker/vite routing', async () => {
    const workerCode = fs.readFileSync(path.join(ROOT_DIR, 'worker.js'), 'utf8');
    const viteCode = fs.readFileSync(path.join(ROOT_DIR, 'vite.config.js'), 'utf8');
    assert.match(workerCode, /'\/api\/push-subscribe':\s*pushSubscribeHandler/);
    assert.match(viteCode, /'\/api\/push-subscribe':\s*'\.\/api\/push-subscribe\.js'/);

    const sbNode = createPushSubscriptionsMockSb();
    const sbCf = createPushSubscriptionsMockSb();
    const subBundle = generateSubscriberSubscription('https://fcm.googleapis.com/fcm/send/valid-endpoint-1');

    // GET unconfigured vs configured (Node + CF)
    {
      const { res, state } = createNodeMockRes();
      await nodePushSubscribeHandler({ method: 'GET', headers: {}, __testEnv: {}, __testSupabaseClient: sbNode }, res);
      assert.equal(state.statusCode, 200);
      assert.deepEqual(state.jsonBody, { enabled: false, publicKey: null });

      const { res: res2, state: state2 } = createNodeMockRes();
      await nodePushSubscribeHandler({ method: 'GET', headers: {}, __testEnv: validEnv, __testSupabaseClient: sbNode }, res2);
      assert.equal(state2.statusCode, 200);
      assert.deepEqual(state2.jsonBody, { enabled: true, publicKey: vapidKeys.publicKey });
      assert.equal(JSON.stringify(state2.jsonBody).includes(vapidKeys.privateKey), false, 'Private key must never be exposed');

      const cfRes = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', { method: 'GET' }),
        env: { ...validEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfRes.status, 200);
      assert.deepEqual(await cfRes.json(), { enabled: true, publicKey: vapidKeys.publicKey });
    }

    // POST rejects http:// endpoint & bad keys (Node + CF)
    for (const badBody of [
      { subscription: { endpoint: 'http://insecure.example.com/push', keys: subBundle.subscription.keys } },
      { subscription: { endpoint: subBundle.subscription.endpoint, keys: { p256dh: 'short', auth: subBundle.subscription.keys.auth } } },
      { subscription: { endpoint: subBundle.subscription.endpoint, keys: { p256dh: subBundle.subscription.keys.p256dh, auth: 'bad' } } }
    ]) {
      const { res, state } = createNodeMockRes();
      await nodePushSubscribeHandler(
        { method: 'POST', headers: {}, body: badBody, __testEnv: validEnv, __testSupabaseClient: sbNode },
        res
      );
      assert.equal(state.statusCode, 400);

      const cfRes = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(badBody)
        }),
        env: { ...validEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfRes.status, 400);
    }

    // POST valid upsert (with matching trackingToken) + DELETE cleanup (Node + CF)
    const validPost = {
      subscription: subBundle.subscription,
      orderId: '#QB-9910',
      customerPhone: '+91 98765 43210',
      trackingToken: 'tok-push-9910'
    };
    {
      const { res, state } = createNodeMockRes();
      await nodePushSubscribeHandler(
        { method: 'POST', headers: { 'user-agent': 'NodeTest/1.0' }, body: validPost, __testEnv: validEnv, __testSupabaseClient: sbNode },
        res
      );
      assert.equal(state.statusCode, 200);
      assert.equal(state.jsonBody.ok, true);
      assert.equal(sbNode._rows.length, 1);
      assert.equal(sbNode._rows[0].order_id, 'QB-9910');
      assert.equal(sbNode._rows[0].customer_phone, '9876543210');

      const cfRes = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'user-agent': 'CFTest/1.0' },
          body: JSON.stringify(validPost)
        }),
        env: { ...validEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfRes.status, 200);
      assert.equal(sbCf._rows.length, 1);

      const { res: delRes, state: delState } = createNodeMockRes();
      await nodePushSubscribeHandler(
        { method: 'DELETE', headers: {}, body: { endpoint: subBundle.subscription.endpoint }, __testEnv: validEnv, __testSupabaseClient: sbNode },
        delRes
      );
      assert.equal(delState.statusCode, 200);
      assert.equal(delState.jsonBody.deleted, true);
      assert.equal(sbNode._rows.length, 0);

      const cfDel = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: subBundle.subscription.endpoint })
        }),
        env: { ...validEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfDel.status, 200);
      assert.equal(sbCf._rows.length, 0);
    }
  });

  await t.test('5. Order-stage push payloads (all 6 stages + ETA silent refresh + in-place tag)', () => {
    const order = { id: '#QB-7744', payment_method: 'COD', is_paid_online: false };

    const accepted = apiWebPush.buildOrderStagePushPayload({ order, status: 'accepted', prevStatus: 'pending_payment' });
    assert.equal(accepted.title, 'Order Confirmed · Savera Paradise');
    assert.equal(accepted.body, 'Kitchen accepted your order #QB-7744');
    assert.equal(accepted.tag, 'savera-order-QB-7744');
    assert.equal(accepted.renotify, true);
    assert.equal(accepted.silent, false);
    assert.equal(accepted.url, '/?trackOrder=QB-7744');
    assert.equal(accepted.icon, '/icon-192.png');

    const cooking = apiWebPush.buildOrderStagePushPayload({ order, status: 'cooking', prevStatus: 'accepted' });
    assert.equal(cooking.title, 'Preparing your order · ~25 mins');
    assert.equal(cooking.body, 'Freshly cooking your items');
    assert.equal(cooking.tag, 'savera-order-QB-7744');
    assert.equal(cooking.renotify, true);

    const ready = apiWebPush.buildOrderStagePushPayload({ order, status: 'ready_for_pickup', prevStatus: 'cooking' });
    assert.equal(ready.title, 'Order Packed · Rider collecting');
    assert.equal(ready.body, 'Order will be picked up shortly');
    assert.equal(ready.tag, 'savera-order-QB-7744');
    assert.equal(ready.renotify, true);

    const onTheWay = apiWebPush.buildOrderStagePushPayload({
      order,
      status: 'on_the_way',
      prevStatus: 'ready_for_pickup',
      riderName: 'Imran Shaikh',
      etaMins: 14
    });
    assert.equal(onTheWay.title, 'Arriving in 14 mins');
    assert.equal(onTheWay.body, 'Rider Imran is on the way with your order');
    assert.equal(onTheWay.tag, 'savera-order-QB-7744');
    assert.equal(onTheWay.renotify, true);
    assert.equal(onTheWay.silent, false);

    // Minor ETA refresh stays IN-PLACE cleanly without vibrating/buzzing
    const etaRefresh = apiWebPush.buildOrderStagePushPayload({
      order,
      status: 'on_the_way',
      prevStatus: 'on_the_way',
      isEtaRefresh: true,
      riderName: 'Imran Shaikh',
      etaMins: 9
    });
    assert.equal(etaRefresh.title, 'Arriving in 9 mins');
    assert.equal(etaRefresh.tag, 'savera-order-QB-7744');
    assert.equal(etaRefresh.renotify, false);
    assert.equal(etaRefresh.silent, true);

    const delivered = apiWebPush.buildOrderStagePushPayload({ order, status: 'delivered', prevStatus: 'on_the_way' });
    assert.equal(delivered.title, 'Order Delivered!');
    assert.equal(delivered.body, 'Enjoy your meal from Savera Paradise');
    assert.equal(delivered.tag, 'savera-order-QB-7744');
    assert.equal(delivered.renotify, true);

    const cancelledCod = apiWebPush.buildOrderStagePushPayload({ order, status: 'cancelled', prevStatus: 'accepted' });
    assert.equal(cancelledCod.title, 'Order Cancelled');
    assert.equal(cancelledCod.body, 'Your order #QB-7744 was cancelled');

    const cancelledOnline = apiWebPush.buildOrderStagePushPayload({
      order: { id: '#QB-7745', payment_method: 'Online', is_paid_online: true },
      status: 'cancelled',
      prevStatus: 'accepted'
    });
    assert.equal(cancelledOnline.title, 'Order Cancelled');
    assert.match(cancelledOnline.body, /Your order #QB-7745 was cancelled/);
    assert.match(cancelledOnline.body, /refund/i);

    const doorstepWait = apiWebPush.buildOrderStagePushPayload({
      order,
      status: 'on_the_way',
      prevStatus: 'on_the_way',
      isDoorstepWait: true,
      riderName: 'Imran Shaikh'
    });
    assert.equal(doorstepWait.title, 'Rider at Your Door · #QB-7744');
    assert.match(doorstepWait.body, /waiting at your doorstep/i);
    assert.equal(doorstepWait.renotify, true);
    assert.equal(doorstepWait.silent, false);

    const undelivered = apiWebPush.buildOrderStagePushPayload({
      order,
      status: 'undelivered',
      prevStatus: 'on_the_way'
    });
    assert.equal(undelivered.title, 'Order Returned to Kitchen · #QB-7744');
    assert.match(undelivered.body, /7 mins/i);
    assert.equal(undelivered.renotify, true);
  });

  await t.test('6. Live order-action endpoints dispatch non-blocking push on stage transitions & survive push failure', async () => {
    const sub1 = generateSubscriberSubscription('https://fcm.googleapis.com/fcm/send/live-1');
    const sb = createPushSubscriptionsMockSb([
      {
        endpoint: sub1.subscription.endpoint,
        p256dh: sub1.subscription.keys.p256dh,
        auth: sub1.subscription.keys.auth,
        order_id: 'QB-8801',
        customer_phone: '9876543210'
      },
      {
        endpoint: sub1.subscription.endpoint,
        p256dh: sub1.subscription.keys.p256dh,
        auth: sub1.subscription.keys.auth,
        order_id: 'QB-8802',
        customer_phone: '9123456789'
      }
    ]);
    // Keep separate rows for 8801 and 8802 using distinct endpoints
    sb._rows[1].endpoint = 'https://fcm.googleapis.com/fcm/send/live-2';

    const adminToken = createAdminToken(3600_000, 'admin');
    const cfRiderToken = createCfAdminToken(3600_000, 'rider', null, { riderPin: '1234' });

    const sentPushes = [];
    const mockFetchSuccess = async (url, init) => {
      sentPushes.push({ url, body: init.body });
      return new Response('', { status: 201 });
    };

    // 6a. Node update_status -> cooking (non-blocking background task)
    const nodeBgTasks = [];
    const { res, state } = createNodeMockRes();
    await nodeOrderActionHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: { action: 'update_status', orderId: '#QB-8801', status: 'cooking', statusLabel: 'Preparing', stepIndex: 1 },
        sb,
        onBackgroundTask: (p) => nodeBgTasks.push(p),
        __testEnv: validEnv,
        __testFetchFn: mockFetchSuccess
      },
      res
    );
    assert.equal(state.statusCode, 200);
    assert.equal(state.jsonBody.order.status, 'cooking');
    await Promise.all(nodeBgTasks);
    assert.equal(sentPushes.length, 1);

    const decCooking = JSON.parse(
      decryptAes128GcmPayload(sentPushes[0].body, sub1.ecdh, sub1.uaPub, sub1.authSecret)
    );
    assert.equal(decCooking.title, 'Preparing your order · ~25 mins');
    assert.equal(decCooking.tag, 'savera-order-QB-8801');

    // 6b. Cloudflare claim_order -> on_the_way via waitUntil(), even if push gateway throws 500 error order mutation MUST still return 200
    const cfWaitUntilTasks = [];
    const failingFetch = async () => {
      throw new Error('Simulated push gateway outage');
    };
    const cfClaimRes = await cfOrderActionHandler({
      request: new Request('https://saveraparadise.foodbliz.in/api/order-action', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${cfRiderToken}`
        },
        body: JSON.stringify({
          action: 'claim_order',
          orderId: '#QB-8802',
          riderName: 'Vikram Rao',
          riderPin: '1234',
          riderLat: 12.725,
          riderLng: 77.281
        })
      }),
      env: { ...validEnv, __testFetchFn: failingFetch },
      sb,
      waitUntil: (p) => cfWaitUntilTasks.push(p)
    });
    assert.equal(cfClaimRes.status, 200);
    const cfClaimJson = await cfClaimRes.json();
    assert.equal(cfClaimJson.success, true);
    assert.equal(cfClaimJson.order.status, 'on_the_way');
    assert.equal(cfWaitUntilTasks.length, 1, 'Cloudflare Pages must dispatch push via waitUntil');
    await Promise.all(cfWaitUntilTasks);
  });

  await t.test('7. public/sw.js PNG icons, rich options, ?trackOrder click routing & Customer opt-in UI', async () => {
    const swCode = fs.readFileSync(path.join(ROOT_DIR, 'public', 'sw.js'), 'utf8');
    const htmlCode = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const mainCode = fs.readFileSync(path.join(ROOT_DIR, 'main.js'), 'utf8');

    // Verify public/sw.js uses PNG (never drops icons on iOS/Android)
    assert.equal(swCode.includes("icon: '/icon-192.svg'"), false, 'sw.js must not default push icon to .svg');
    assert.ok(swCode.includes('/icon-192.png'), 'sw.js must use real PNG icons');

    // Execute sw.js in an isolated ServiceWorker VM harness to verify push & click listeners
    const listeners = {};
    const shownNotifications = [];
    const openedUrls = [];
    const focusedClients = [];
    const postedMessages = [];

    const sandbox = {
      self: {
        location: { origin: 'https://saveraparadise.foodbliz.in' },
        addEventListener(type, fn) {
          listeners[type] = fn;
        },
        registration: {
          showNotification(title, options) {
            shownNotifications.push({ title, options });
            return Promise.resolve();
          }
        },
        skipWaiting() {}
      },
      clients: {
        matchAll() {
          return Promise.resolve(sandbox.__mockClients || []);
        },
        openWindow(url) {
          openedUrls.push(url);
          return Promise.resolve(null);
        }
      },
      URL,
      encodeURIComponent,
      caches: { open: () => Promise.resolve({ addAll: () => Promise.resolve() }), keys: () => Promise.resolve([]), delete: () => Promise.resolve() },
      fetch: () => Promise.resolve(new Response('ok')),
      Promise,
      Response,
      Headers,
      console
    };
    vm.runInNewContext(swCode, sandbox);

    assert.equal(typeof listeners.push, 'function');
    assert.equal(typeof listeners.notificationclick, 'function');

    // Rich stage notification test
    let pushWaitPromise = null;
    listeners.push({
      data: {
        json: () => ({
          title: 'Arriving in 6 mins',
          body: 'Rider Imran is on the way with your order',
          icon: '/apple-touch-icon.png',
          badge: '/icon-192.png',
          image: '/banner-preview.png',
          tag: 'savera-order-QB-101',
          renotify: true,
          silent: false,
          orderId: 'QB-101',
          url: '/?trackOrder=QB-101'
        })
      },
      waitUntil(p) { pushWaitPromise = p; }
    });
    await pushWaitPromise;
    assert.equal(shownNotifications.length, 1);
    assert.equal(shownNotifications[0].title, 'Arriving in 6 mins');
    assert.equal(shownNotifications[0].options.icon, '/apple-touch-icon.png');
    assert.equal(shownNotifications[0].options.tag, 'savera-order-QB-101');
    assert.equal(shownNotifications[0].options.renotify, true);
    assert.equal(shownNotifications[0].options.data.url, '/?trackOrder=QB-101');

    // Silent ETA update test (must NOT include vibrate)
    listeners.push({
      data: {
        json: () => ({
          title: 'Arriving in 4 mins',
          body: 'Rider Imran is nearby',
          tag: 'savera-order-QB-101',
          renotify: false,
          silent: true,
          orderId: 'QB-101'
        })
      },
      waitUntil(p) { pushWaitPromise = p; }
    });
    await pushWaitPromise;
    assert.equal(shownNotifications[1].options.silent, true);
    assert.equal(shownNotifications[1].options.renotify, false);
    assert.equal(shownNotifications[1].options.vibrate, undefined);

    // Notification click when closed -> openWindow /?trackOrder=QB-101
    let clickWait = null;
    sandbox.__mockClients = [];
    listeners.notificationclick({
      action: 'open_order',
      notification: {
        data: { url: '/?trackOrder=QB-101', orderId: 'QB-101' },
        close() {}
      },
      waitUntil(p) { clickWait = p; }
    });
    await clickWait;
    assert.equal(openedUrls[0], 'https://saveraparadise.foodbliz.in/?trackOrder=QB-101');

    // Notification click when open -> focuses window & posts OPEN_ORDER_TRACKER
    sandbox.__mockClients = [{
      url: 'https://saveraparadise.foodbliz.in/',
      focus() { focusedClients.push(true); return Promise.resolve(this); },
      postMessage(msg) { postedMessages.push(msg); }
    }];
    listeners.notificationclick({
      action: '',
      notification: {
        data: { url: '/?trackOrder=QB-101', orderId: 'QB-101' },
        close() {}
      },
      waitUntil(p) { clickWait = p; }
    });
    await clickWait;
    assert.equal(focusedClients.length, 1);
    assert.equal(postedMessages[0].type, 'OPEN_ORDER_TRACKER');
    assert.equal(postedMessages[0].orderId, 'QB-101');

    // Storefront UX assertions: non-intrusive opt-in banner + iOS helper + silent re-link
    assert.ok(htmlCode.includes('id="order-notif-optin-banner"'));
    assert.ok(htmlCode.includes('Get Live Lock-Screen Order Updates'));
    assert.ok(htmlCode.includes('On iPhone, tap Share → Add to Home Screen for live lock-screen alerts.'));
    assert.ok(mainCode.includes('subscribeOrderWebPush'));
    assert.ok(mainCode.includes('syncActivePushSubscriptionForOrder'));
    assert.ok(mainCode.includes("urlParams.has('trackOrder')"));
    assert.equal(mainCode.includes('Notification.requestPermission()'), false, 'main.js must route through user-triggered opt-in helpers');

    // iPhone Safari non-standalone detection check
    assert.equal(
      isIphoneSafariNonStandalone(
        { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1', standalone: false },
        { matchMedia: () => ({ matches: false }) }
      ),
      true
    );
    assert.equal(
      isIphoneSafariNonStandalone(
        { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1', standalone: true },
        { matchMedia: () => ({ matches: true }) }
      ),
      false
    );
    assert.equal(
      isIphoneSafariNonStandalone(
        { userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/125.0.0.0 Mobile Safari/537.36' },
        { matchMedia: () => ({ matches: false }) }
      ),
      false
    );
  });

  await t.test('8. Pre-Play-Store Audit Guards: Android TWA OEM fallback, Doze headers, customer isolation & iOS SW resilience', async () => {
    const swCode = fs.readFileSync(path.join(ROOT_DIR, 'public', 'sw.js'), 'utf8');
    const mainCode = fs.readFileSync(path.join(ROOT_DIR, 'main.js'), 'utf8');
    const javaSvc = fs.readFileSync(
      path.join(ROOT_DIR, 'android-customer-twa', 'app', 'src', 'main', 'java', 'com', 'saveraparadise', 'app', 'SaveraLiveNotificationService.java'),
      'utf8'
    );
    const manifestXml = fs.readFileSync(
      path.join(ROOT_DIR, 'android-customer-twa', 'app', 'src', 'main', 'AndroidManifest.xml'),
      'utf8'
    );
    const layoutXml = fs.readFileSync(
      path.join(ROOT_DIR, 'android-customer-twa', 'app', 'src', 'main', 'res', 'layout', 'notification_live_order.xml'),
      'utf8'
    );
    const statIconXml = fs.readFileSync(
      path.join(ROOT_DIR, 'android-customer-twa', 'app', 'src', 'main', 'res', 'drawable', 'ic_stat_savera.xml'),
      'utf8'
    );

    // 8a. Android TWA Delegation Service safety invariants
    assert.ok(javaSvc.includes('extends DelegationService'));
    assert.ok(javaSvc.includes('return true;'), 'Must return true when posting custom TWA notification so Chrome skips duplicate');
    assert.ok(javaSvc.includes('nm.notify(tag, id, notification)'), 'Must notify with exact platformTag and platformId');
    assert.ok(javaSvc.includes('super.onCancelNotification(platformTag, platformId)'));
    assert.ok(javaSvc.includes('Android 16 ProgressStyle failed on this ROM; falling back to RemoteViews card.'), 'Must fall back to RemoteViews card when OEM Android 16 ProgressStyle throws');
    assert.ok(javaSvc.includes('Math.max(0, Math.min(100, stage.progress))'), 'Progress must be clamped 0..100');
    assert.ok(javaSvc.includes('PendingIntent.FLAG_IMMUTABLE'));
    assert.ok(statIconXml.includes('#FFFFFFFF'), 'Status bar small icon must be monochrome white');
    assert.equal(layoutXml.includes('ConstraintLayout'), false, 'RemoteViews layout must not contain ConstraintLayout');
    assert.ok(manifestXml.includes('com.saveraparadise.app.SaveraLiveNotificationService'));
    assert.ok(manifestXml.includes('android.permission.POST_PROMOTED_NOTIFICATIONS'));
    for (const restrictedPerm of ['SYSTEM_ALERT_WINDOW', 'SCHEDULE_EXACT_ALARM', 'READ_PHONE_STATE', 'ACCESS_BACKGROUND_LOCATION']) {
      assert.equal(manifestXml.includes(restrictedPerm), false, `Restricted permission must not exist: ${restrictedPerm}`);
    }

    // 8b. Real-world FCM / Apple Doze & HTTP header check (Urgency: high on stage change, normal on silent refresh, TTL)
    const sentRequests = [];
    const subBundle = generateSubscriberSubscription('https://fcm.googleapis.com/fcm/send/doze-device-1');
    const mockFetch = async (url, init) => {
      sentRequests.push({ url, headers: init.headers });
      return new Response('', { status: 201 });
    };
    const stageRes = await apiWebPush.sendWebPushToSubscription(
      subBundle.subscription,
      { title: 'Arriving in 5 mins', body: 'Rider is near', tag: 'savera-order-QB-1', renotify: true, silent: false },
      { env: validEnv, fetchFn: mockFetch, ttlSeconds: 0 }
    );
    assert.equal(stageRes.ok, true);
    assert.equal(sentRequests[0].headers.Urgency, 'high');
    assert.equal(sentRequests[0].headers.TTL, '0', 'Explicit ttlSeconds: 0 must be preserved');
    assert.equal(sentRequests[0].headers['Content-Encoding'], 'aes128gcm');
    assert.equal(sentRequests[0].headers['Content-Type'], 'application/octet-stream');
    assert.ok(sentRequests[0].headers.Authorization.startsWith('vapid t='));

    const silentRes = await apiWebPush.sendWebPushToSubscription(
      subBundle.subscription,
      { title: 'Arriving in 4 mins', body: 'Nearby', tag: 'savera-order-QB-1', renotify: false, silent: true },
      { env: validEnv, fetchFn: mockFetch }
    );
    assert.equal(silentRes.ok, true);
    assert.equal(sentRequests[1].headers.Urgency, 'normal');
    assert.equal(sentRequests[1].headers.TTL, '3600');

    // 8c. Cross-customer isolation in findSubscriptionsForOrder + repeat-order matching
    const subVictim = generateSubscriberSubscription('https://fcm.googleapis.com/fcm/send/victim-1');
    const subWrongCustomer = generateSubscriberSubscription('https://fcm.googleapis.com/fcm/send/wrong-cust-2');
    const isoSb = createPushSubscriptionsMockSb([
      {
        endpoint: subVictim.subscription.endpoint,
        p256dh: subVictim.subscription.keys.p256dh,
        auth: subVictim.subscription.keys.auth,
        order_id: 'QB-8801',
        customer_phone: '9876543210'
      },
      {
        // Even if order_id somehow matched, different customer_phone must be blocked
        endpoint: subWrongCustomer.subscription.endpoint,
        p256dh: subWrongCustomer.subscription.keys.p256dh,
        auth: subWrongCustomer.subscription.keys.auth,
        order_id: '#QB-8801',
        customer_phone: '9999999999'
      }
    ]);
    const isolatedList = await apiWebPush.findSubscriptionsForOrder({
      orderId: '#QB-8801',
      customerPhone: '+91 98765 43210',
      sb: isoSb
    });
    assert.equal(isolatedList.length, 1);
    assert.equal(isolatedList[0].endpoint, subVictim.subscription.endpoint);

    // Repeat Order #2 on same customer phone still matches Victim's active endpoint cleanly
    const repeatOrderList = await apiWebPush.findSubscriptionsForOrder({
      orderId: '#QB-9999',
      customerPhone: '9876543210',
      sb: isoSb
    });
    assert.equal(repeatOrderList.length, 1);
    assert.equal(repeatOrderList[0].endpoint, subVictim.subscription.endpoint);

    // 8d. iOS Safari 16.4+ SW resilience: unsupported vibrate/actions omitted + throws fall back to safe showNotification
    const listeners = {};
    const shownCalls = [];
    let failFirst = true;
    const safariSandbox = {
      self: {
        location: { origin: 'https://saveraparadise.foodbliz.in' },
        addEventListener(type, fn) { listeners[type] = fn; },
        registration: {
          showNotification(title, opts) {
            if (failFirst) {
              failFirst = false;
              return Promise.reject(new TypeError('Simulated WebKit strict option error'));
            }
            shownCalls.push({ title, opts });
            return Promise.resolve();
          }
        },
        skipWaiting() {}
      },
      Notification: { prototype: {} }, // No actions, vibrate, or image supported on iOS Safari
      clients: { matchAll: () => Promise.resolve([]), openWindow: () => Promise.resolve(null) },
      URL,
      encodeURIComponent,
      caches: { open: () => Promise.resolve({ addAll: () => Promise.resolve() }), keys: () => Promise.resolve([]), delete: () => Promise.resolve() },
      fetch: () => Promise.resolve(new Response('ok')),
      Promise,
      Response,
      Headers,
      console
    };
    vm.runInNewContext(swCode, safariSandbox);
    let waitP = null;
    listeners.push({
      data: {
        json: () => ({
          title: 'Order Confirmed · Savera Paradise',
          body: 'Kitchen accepted your order #QB-222',
          image: '/banner.png',
          orderId: 'QB-222'
        })
      },
      waitUntil(p) { waitP = p; }
    });
    await waitP;
    assert.equal(shownCalls.length, 1, 'Safari fallback must guarantee showNotification succeeds so subscription is never revoked');
    assert.equal(shownCalls[0].opts.vibrate, undefined);
    assert.equal(shownCalls[0].opts.actions, undefined);
    assert.equal(shownCalls[0].opts.icon, '/icon-192.png');

    // 8e. Cold-start ?trackOrder uses syncCustomerActiveOrders & guards against Cashfree payment_return
    assert.ok(mainCode.includes("urlParams.has('trackOrder') && !urlParams.has('payment_return')"));
    assert.ok(mainCode.includes('dataService.syncCustomerActiveOrders(true)'));
    assert.equal(mainCode.includes('dataService.syncOrders'), false, 'Non-existent dataService.syncOrders must never be referenced');
    assert.ok(mainCode.includes('function resolveCustomerPhoneForOrder'));
    assert.ok(mainCode.includes('function resolveTrackingTokenForOrder'));
  });

  await t.test('9. Push subscription endpoint allowlist, 4096B cap, per-IP rate limit, binding authorization & client token forwarding', async () => {
    apiWebPush.resetPushSubscribeRateLimit();
    cfWebPush.resetPushSubscribeRateLimit();

    const keys = generateVapidKeyPair();
    const validEnv = { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey };
    const subBundle = generateSubscriberSubscription('https://fcm.googleapis.com/fcm/send/sec-test-1');

    // 9a. Endpoint hostname allowlist
    for (const allowedHostUrl of [
      'https://fcm.googleapis.com/fcm/send/a',
      'https://fcm.google.com/fcm/send/b',
      'https://updates.push.services.mozilla.com/wpush/v2/c',
      'https://web.push.apple.com/QBd',
      'https://sg2p.push.apple.com/QBe',
      'https://wns2-bl2p.notify.windows.com/w/?token=123'
    ]) {
      assert.ok(apiWebPush.sanitizeHttpsEndpoint(allowedHostUrl), `Allowed push host should pass: ${allowedHostUrl}`);
      assert.ok(cfWebPush.sanitizeHttpsEndpoint(allowedHostUrl), `CF allowed push host should pass: ${allowedHostUrl}`);
    }
    for (const disallowedHostUrl of [
      'https://evil-ssrf.example.com/push',
      'https://127.0.0.1/internal',
      'https://169.254.169.254/latest/meta-data',
      'https://fcm.googleapis.com:8443/fcm/send/port-trick',
      'https://user@fcm.googleapis.com/fcm/send/userinfo-trick',
      'https://notpush.apple.com/evil',
      'https://evilnotify.windows.com/evil'
    ]) {
      assert.equal(apiWebPush.sanitizeHttpsEndpoint(disallowedHostUrl), '', `Disallowed host must fail: ${disallowedHostUrl}`);
      assert.equal(cfWebPush.sanitizeHttpsEndpoint(disallowedHostUrl), '', `CF disallowed host must fail: ${disallowedHostUrl}`);
    }

    // Reject disallowed HTTPS endpoint at HTTP handler (Node + CF)
    const sbNode = createPushSubscriptionsMockSb();
    const sbCf = createPushSubscriptionsMockSb();
    const badHostPayload = {
      subscription: { endpoint: 'https://evil-webhook.attacker.io/leak', keys: subBundle.subscription.keys }
    };
    {
      const { res, state } = createNodeMockRes();
      await nodePushSubscribeHandler(
        { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.10' }, body: badHostPayload, __testEnv: validEnv, __testSupabaseClient: sbNode },
        res
      );
      assert.equal(state.statusCode, 400);

      const cfRes = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.11' },
          body: JSON.stringify(badHostPayload)
        }),
        env: { ...validEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfRes.status, 400);
    }

    // 9b. Enforce max request body size (4096 bytes -> 413)
    const oversizedPayload = JSON.stringify({
      subscription: subBundle.subscription,
      padding: 'x'.repeat(4200)
    });
    {
      const { res, state } = createNodeMockRes();
      await nodePushSubscribeHandler(
        { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.12' }, body: oversizedPayload, __testEnv: validEnv, __testSupabaseClient: sbNode },
        res
      );
      assert.equal(state.statusCode, 413);

      const cfRes = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.13' },
          body: oversizedPayload
        }),
        env: { ...validEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfRes.status, 413);
    }

    // 9c. Order/phone binding authorization (unauthenticated -> 401; bad token / phone hijack / corner -> 401/403; trackingToken / JWT / staff -> 200)
    {
      const unauthOrderPost = { subscription: subBundle.subscription, orderId: '#QB-9910', customerPhone: '9876543210' };
      const { res, state } = createNodeMockRes();
      await nodePushSubscribeHandler(
        { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.14' }, body: unauthOrderPost, __testEnv: validEnv, __testSupabaseClient: sbNode },
        res
      );
      assert.equal(state.statusCode, 401, 'Node must reject order binding lacking trackingToken/JWT/staff');

      const cfUnauth = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.15' },
          body: JSON.stringify(unauthOrderPost)
        }),
        env: { ...validEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfUnauth.status, 401, 'CF must reject order binding lacking trackingToken/JWT/staff');
    }

    {
      // Wrong trackingToken -> 403
      const wrongTokPost = { subscription: subBundle.subscription, orderId: '#QB-9910', trackingToken: 'wrong-token' };
      const { res, state } = createNodeMockRes();
      await nodePushSubscribeHandler(
        { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.16' }, body: wrongTokPost, __testEnv: validEnv, __testSupabaseClient: sbNode },
        res
      );
      assert.equal(state.statusCode, 403);

      const cfWrongTok = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.17' },
          body: JSON.stringify(wrongTokPost)
        }),
        env: { ...validEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfWrongTok.status, 403);
    }

    {
      // Lateral phone-hijack attempt using own order trackingToken + someone else's customerPhone -> 403
      const phoneHijackPost = {
        subscription: subBundle.subscription,
        orderId: '#QB-9910',
        trackingToken: 'tok-push-9910',
        customerPhone: '9999988888'
      };
      const { res, state } = createNodeMockRes();
      await nodePushSubscribeHandler(
        { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.18' }, body: phoneHijackPost, __testEnv: validEnv, __testSupabaseClient: sbNode },
        res
      );
      assert.equal(state.statusCode, 403);

      const cfPhoneHijack = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.19' },
          body: JSON.stringify(phoneHijackPost)
        }),
        env: { ...validEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfPhoneHijack.status, 403);
    }

    {
      // Verified Supabase JWT matching order customer_phone/userId succeeds (200)
      const jwtEnv = {
        ...validEnv,
        __testSupabaseUser: { id: 'cust-user-9910', email: 'subscriber@example.com', phone: '9876543210' }
      };
      const jwtPost = { subscription: subBundle.subscription, orderId: '#QB-9910', customerPhone: '9876543210' };
      const { res, state } = createNodeMockRes();
      await nodePushSubscribeHandler(
        {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.20', authorization: 'Bearer header.payload.signature' },
          body: jwtPost,
          __testEnv: jwtEnv,
          __testSupabaseClient: sbNode
        },
        res
      );
      assert.equal(state.statusCode, 200);

      const cfJwt = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'cf-connecting-ip': '203.0.113.21',
            Authorization: 'Bearer header.payload.signature'
          },
          body: JSON.stringify(jwtPost)
        }),
        env: { ...jwtEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfJwt.status, 200);
    }

    {
      // Bare device subscription without orderId/customerPhone succeeds (200)
      const barePost = { subscription: subBundle.subscription };
      const { res, state } = createNodeMockRes();
      await nodePushSubscribeHandler(
        { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.22' }, body: barePost, __testEnv: validEnv, __testSupabaseClient: sbNode },
        res
      );
      assert.equal(state.statusCode, 200);
    }

    {
      // Staff token allows order binding (corner token rejected)
      const riderTok = createAdminToken(3600000, 'rider', { riderPin: '2233' });
      const cornerTok = createCfAdminToken(3600000, 'corner', validEnv, { cornerId: 'c1' });
      const staffPost = { subscription: subBundle.subscription, orderId: '#QB-9910' };

      const { res: rRes, state: rState } = createNodeMockRes();
      await nodePushSubscribeHandler(
        { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.23', authorization: `Bearer ${riderTok}` }, body: staffPost, __testEnv: validEnv, __testSupabaseClient: sbNode },
        rRes
      );
      assert.equal(rState.statusCode, 200);

      const cfCorner = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'cf-connecting-ip': '203.0.113.24',
            Authorization: `Bearer ${cornerTok}`
          },
          body: JSON.stringify(staffPost)
        }),
        env: { ...validEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfCorner.status, 401);
    }

    // 9d. Per-IP rate limiting returns 429 + Retry-After after 15 POSTs
    {
      apiWebPush.resetPushSubscribeRateLimit();
      cfWebPush.resetPushSubscribeRateLimit();
      const barePost = { subscription: subBundle.subscription };
      for (let i = 0; i < 15; i += 1) {
        const { res, state } = createNodeMockRes();
        await nodePushSubscribeHandler(
          { method: 'POST', headers: { 'x-forwarded-for': '198.51.100.55' }, body: barePost, __testEnv: validEnv, __testSupabaseClient: sbNode },
          res
        );
        assert.equal(state.statusCode, 200, `Request #${i + 1} should succeed`);
      }
      const { res: limitedRes, state: limitedState, headers: limitedHeaders } = createNodeMockRes();
      await nodePushSubscribeHandler(
        { method: 'POST', headers: { 'x-forwarded-for': '198.51.100.55' }, body: barePost, __testEnv: validEnv, __testSupabaseClient: sbNode },
        limitedRes
      );
      assert.equal(limitedState.statusCode, 429);
      assert.ok(Number(limitedHeaders['retry-after']) >= 1);

      for (let i = 0; i < 15; i += 1) {
        const cfRes = await cfPushSubscribeHandler({
          request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.56' },
            body: JSON.stringify(barePost)
          }),
          env: { ...validEnv, __testSupabaseClient: sbCf }
        });
        assert.equal(cfRes.status, 200);
      }
      const cfLimited = await cfPushSubscribeHandler({
        request: new Request('https://saveraparadise.foodbliz.in/api/push-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.56' },
          body: JSON.stringify(barePost)
        }),
        env: { ...validEnv, __testSupabaseClient: sbCf }
      });
      assert.equal(cfLimited.status, 429);
      assert.ok(Number(cfLimited.headers.get('Retry-After')) >= 1);
      apiWebPush.resetPushSubscribeRateLimit();
      cfWebPush.resetPushSubscribeRateLimit();
    }

    // 9e. Client notificationService.js forwards trackingToken from localStorage + Authorization Bearer header
    {
      const savedDesc = {
        window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
        navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
        Notification: Object.getOwnPropertyDescriptor(globalThis, 'Notification'),
        localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
        fetch: Object.getOwnPropertyDescriptor(globalThis, 'fetch'),
        PushManager: Object.getOwnPropertyDescriptor(globalThis, 'PushManager')
      };
      const calls = [];
      try {
        const mockPushManager = function PushManager() {};
        Object.defineProperty(globalThis, 'PushManager', { value: mockPushManager, configurable: true, writable: true });
        Object.defineProperty(globalThis, 'Notification', { value: { permission: 'granted' }, configurable: true, writable: true });
        Object.defineProperty(globalThis, 'localStorage', {
          value: {
            getItem(k) {
              if (k === 'quickbite_tracking_tokens') {
                return JSON.stringify({ 'QB-9910': 'tok-push-9910' });
              }
              return null;
            }
          },
          configurable: true,
          writable: true
        });
        Object.defineProperty(globalThis, 'window', {
          value: { PushManager: mockPushManager, Notification: globalThis.Notification },
          configurable: true,
          writable: true
        });
        Object.defineProperty(globalThis, 'navigator', {
          value: {
            serviceWorker: {
              ready: Promise.resolve({
                pushManager: {
                  getSubscription: () => Promise.resolve({ toJSON: () => subBundle.subscription })
                }
              })
            }
          },
          configurable: true
        });
        Object.defineProperty(globalThis, 'fetch', {
          value: async (url, init) => {
            calls.push({ url: String(url), init });
            if (String(url).includes('/api/push-subscribe') && (!init || init.method !== 'POST')) {
              return { ok: true, json: async () => ({ enabled: true, publicKey: keys.publicKey }) };
            }
            return { ok: true, json: async () => ({ ok: true, orderId: 'QB-9910' }) };
          },
          configurable: true,
          writable: true
        });

        const syncRes = await syncActivePushSubscriptionForOrder({
          orderId: '#QB-9910',
          customerPhone: '9876543210',
          accessToken: 'jwt.cust.token'
        });
        assert.equal(syncRes.ok, true);
        const postCall = calls.find((c) => c.init?.method === 'POST');
        assert.ok(postCall, 'Expected POST /api/push-subscribe from client sync');
        assert.equal(postCall.init.headers['Authorization'], 'Bearer jwt.cust.token');
        const parsedPostBody = JSON.parse(postCall.init.body);
        assert.equal(parsedPostBody.trackingToken, 'tok-push-9910');
        assert.equal(parsedPostBody.orderId, 'QB-9910');
        assert.equal(parsedPostBody.customerPhone, '9876543210');
      } finally {
        for (const [k, desc] of Object.entries(savedDesc)) {
          if (!desc) delete globalThis[k];
          else Object.defineProperty(globalThis, k, desc);
        }
      }
    }
  });
});
