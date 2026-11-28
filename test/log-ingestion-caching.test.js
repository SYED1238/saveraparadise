import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcilePendingCashfreeOrders as nodeReconcilePending } from '../api/_cashfree.js';
import { reconcilePendingCashfreeOrders as cfReconcilePending } from '../functions/api/_cashfree.js';
import * as apiOrderActionMod from '../api/order-action.js';
import * as cfOrderActionMod from '../functions/api/order-action.js';
import { createAdminToken as cfCreateToken } from '../functions/api/_auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function createMockSupabase(initialOrders = [], queryLog = []) {
  const rows = initialOrders.map(o => ({ ...o }));

  function makeQuery() {
    const state = { filters: [], limitCount: null, updatePayload: null, mode: 'select', selectedCols: '*' };
    const exec = () => {
      queryLog.push({ mode: state.mode, selectedCols: state.selectedCols });
      let matched = rows.filter(r => state.filters.every(fn => fn(r)));
      if (state.mode === 'update' && state.updatePayload) {
        matched = matched.map(r => {
          Object.assign(r, state.updatePayload);
          return { ...r };
        });
      }
      if (typeof state.limitCount === 'number') {
        matched = matched.slice(0, state.limitCount);
      }
      return { data: matched, error: null };
    };

    const builder = {
      select(cols = '*') {
        state.selectedCols = cols;
        return builder;
      },
      eq(col, val) {
        state.filters.push(r => r[col] === val);
        return builder;
      },
      or(expr) {
        const parts = String(expr || '').split(',');
        state.filters.push(r => parts.some(p => {
          const [c, op, ...rest] = p.split('.');
          if (op === 'eq') return String(r[c]) === rest.join('.');
          return false;
        }));
        return builder;
      },
      order(col, opts = {}) {
        const asc = opts.ascending !== false;
        rows.sort((a, b) => asc ? (a[col] - b[col]) : (b[col] - a[col]));
        return builder;
      },
      limit(n) {
        state.limitCount = n;
        return builder;
      },
      update(payload) {
        state.mode = 'update';
        state.updatePayload = payload;
        return builder;
      },
      async maybeSingle() {
        const res = exec();
        return { data: res.data[0] || null, error: null };
      },
      async single() {
        const res = exec();
        return { data: res.data[0] || null, error: res.data[0] ? null : { message: 'Not found' } };
      },
      then(resolve, reject) {
        try {
          resolve(exec());
        } catch (err) {
          if (reject) reject(err);
        }
      }
    };
    return builder;
  }

  return {
    rows,
    from(table) {
      assert.strictEqual(table, 'orders');
      return makeQuery();
    }
  };
}

describe('LOG INGESTION OPTIMIZATION & CACHE INTEGRITY', () => {
  for (const [label, reconcileFn] of [
    ['api/_cashfree.js', nodeReconcilePending],
    ['functions/api/_cashfree.js', cfReconcilePending]
  ]) {
    test(`${label}: signals hasActivePending=false for stale/doorstep-only pending_payment rows and projects lightweight columns`, async () => {
      const now = Date.now();
      const queryLog = [];
      const sb = createMockSupabase([
        {
          id: '#QB-STALE',
          status: 'pending_payment',
          cf_order_id: 'qb_QB-STALE_1',
          created_at: now - 4 * 60 * 60 * 1000
        },
        {
          id: '#QB-DOOR',
          status: 'pending_payment',
          cf_order_id: 'doorstep_QB-DOOR_1',
          created_at: now - 2 * 60 * 1000
        }
      ], queryLog);

      const res = await reconcileFn({
        sb,
        orders: null,
        maxChecks: 3,
        cooldownMs: 30000,
        maxAgeMs: 2 * 60 * 60 * 1000,
        verifyPaymentFn: async () => {
          throw new Error('Should not verify stale or doorstep pending orders');
        }
      });

      assert.strictEqual(res.checked, 0);
      assert.strictEqual(res.hasActivePending, false);
      assert.strictEqual(queryLog.length, 1);
      assert.strictEqual(queryLog[0].selectedCols, 'id, status, cf_order_id, created_at');
    });

    test(`${label}: keeps hasActivePending=true while an eligible online order is in per-order cooldown or unpromoted`, async () => {
      const now = Date.now();
      const sb = createMockSupabase([
        {
          id: '#QB-COOL',
          status: 'pending_payment',
          total: '₹240',
          cf_order_id: `qb_QB-COOL_${now}`,
          created_at: now - 60 * 1000
        }
      ]);

      let calls = 0;
      const verifyPaymentFn = async ({ cfOrderId }) => {
        calls += 1;
        return { success: true, paid: false, cfOrderId, paymentStatus: 'PENDING' };
      };

      const first = await reconcileFn({
        sb,
        orders: null,
        maxChecks: 3,
        cooldownMs: 30000,
        maxAgeMs: 2 * 60 * 60 * 1000,
        verifyPaymentFn
      });
      assert.strictEqual(calls, 1);
      assert.strictEqual(first.hasActivePending, true);

      const second = await reconcileFn({
        sb,
        orders: null,
        maxChecks: 3,
        cooldownMs: 30000,
        maxAgeMs: 2 * 60 * 60 * 1000,
        verifyPaymentFn
      });
      assert.strictEqual(calls, 1);
      assert.strictEqual(second.checked, 0);
      assert.strictEqual(second.hasActivePending, true, 'Must NOT treat cooled-down active pending order as empty DB');
    });

    test(`${label}: clears hasActivePending once the only active pending order is promoted`, async () => {
      const now = Date.now();
      const cfOrderId = `qb_QB-PROMOTE_${now}`;
      const sb = createMockSupabase([
        {
          id: '#QB-PROMOTE',
          status: 'pending_payment',
          payment_status: 'Pending Payment',
          is_paid_online: false,
          total: '₹300',
          cf_order_id: cfOrderId,
          created_at: now - 30 * 1000
        }
      ]);

      const res = await reconcileFn({
        sb,
        orders: null,
        maxChecks: 3,
        cooldownMs: 30000,
        maxAgeMs: 2 * 60 * 60 * 1000,
        verifyPaymentFn: async () => ({
          success: true,
          paid: true,
          cfOrderId,
          cfPaymentId: `cf_pay_${now}`,
          paymentStatus: 'SUCCESS',
          paymentAmount: 300
        })
      });

      assert.deepStrictEqual(res.promotedIds, ['#QB-PROMOTE']);
      assert.strictEqual(res.hasActivePending, false);
    });

    test(`${label}: skippedUnconfigured returns hasActivePending=false without touching orders`, async () => {
      let fromCalled = false;
      const sb = {
        from() {
          fromCalled = true;
          throw new Error('Should not query Supabase when Cashfree is unconfigured');
        }
      };
      const res = await reconcileFn({ sb, orders: null, env: {} });
      assert.strictEqual(fromCalled, false);
      assert.strictEqual(res.checked, 0);
      assert.strictEqual(res.hasActivePending, false);
      assert.strictEqual(res.skippedUnconfigured, true);
    });
  }

  test('Cloudflare edge cache helpers store and purge rider duty status cleanly via caches.default', async () => {
    const store = new Map();
    const prevCaches = globalThis.caches;
    const prevSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'test-session-secret-32-chars-minimum-len';

    globalThis.caches = {
      default: {
        async match(req) {
          const key = typeof req === 'string' ? req : req.url;
          const hit = store.get(key);
          return hit ? hit.clone() : undefined;
        },
        async put(req, res) {
          const key = typeof req === 'string' ? req : req.url;
          store.set(key, res.clone());
        },
        async delete(req) {
          const key = typeof req === 'string' ? req : req.url;
          return store.delete(key);
        }
      }
    };

    try {
      const mockEnv = {
        SESSION_SECRET: process.env.SESSION_SECRET,
        NODE_ENV: 'test',
        ENVIRONMENT: 'test'
      };
      const riderToken = cfCreateToken(undefined, 'rider', mockEnv, { riderPin: '4422' });

      const setDutyReq = new Request('https://saveraparadise.com/api/order-action', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${riderToken}`
        },
        body: JSON.stringify({ action: 'set_rider_duty', riderPin: '4422', onDuty: false })
      });
      const resp = await cfOrderActionMod.onRequest({ request: setDutyReq, env: mockEnv });
      assert.strictEqual(resp.status, 200);

      const dutyKey = 'https://saveraparadise.com/api/order-action?action=_rider_duty_cache&pin=4422';
      assert.ok(store.has(dutyKey), 'set_rider_duty must populate Cloudflare edge cache for rider pin');
      const cachedPayload = await store.get(dutyKey).clone().json();
      assert.strictEqual(cachedPayload.status, 'offline');

      await cfOrderActionMod.purgeRiderDutyEdgeCache(setDutyReq, {}, '4422');
      assert.strictEqual(store.has(dutyKey), false, 'purgeRiderDutyEdgeCache must delete cached rider duty key');

      // Verify store settings and pending sweep edge cache purges clear matching caches.default keys
      const settingsKey = 'https://saveraparadise.com/api/order-action?action=_kitchen_store_settings_cache';
      const pendingKey = 'https://saveraparadise.com/api/order-action?action=_pending_cashfree_empty_cache';
      store.set(settingsKey, new Response(JSON.stringify({ storeOpen: false })));
      store.set(pendingKey, new Response(JSON.stringify({ emptyUntil: Date.now() + 180000 })));

      await cfOrderActionMod.purgeKitchenStoreSettingsEdgeCache(setDutyReq, {});
      await cfOrderActionMod.purgePendingCashfreeSweepCache(setDutyReq, {});
      assert.strictEqual(store.has(settingsKey), false, 'purgeKitchenStoreSettingsEdgeCache must delete cached store settings key');
      assert.strictEqual(store.has(pendingKey), false, 'purgePendingCashfreeSweepCache must delete cached pending sweep key');
    } finally {
      if (prevCaches === undefined) delete globalThis.caches;
      else globalThis.caches = prevCaches;
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
    }
  });

  test('Dual-API structural parity: cache TTLs, edge-first precedence, non-destructive invalidation, and purges across api/ and functions/api/', () => {
    for (const mod of [apiOrderActionMod, cfOrderActionMod]) {
      assert.strictEqual(typeof mod.invalidateKitchenStoreSettingsCache, 'function');
      assert.strictEqual(typeof mod.purgeKitchenStoreSettingsEdgeCache, 'function');
      assert.strictEqual(typeof mod.invalidateRiderDutyCache, 'function');
      assert.strictEqual(typeof mod.purgeRiderDutyEdgeCache, 'function');
      assert.strictEqual(typeof mod.invalidatePendingCashfreeSweepMemoryCache, 'function');
      assert.strictEqual(typeof mod.purgePendingCashfreeSweepCache, 'function');
    }

    const apiOrderAction = fs.readFileSync(path.join(ROOT, 'api', 'order-action.js'), 'utf8');
    const cfOrderAction = fs.readFileSync(path.join(ROOT, 'functions', 'api', 'order-action.js'), 'utf8');
    const apiAdminStore = fs.readFileSync(path.join(ROOT, 'api', 'admin-store.js'), 'utf8');
    const cfAdminStore = fs.readFileSync(path.join(ROOT, 'functions', 'api', 'admin-store.js'), 'utf8');
    const apiCfCreate = fs.readFileSync(path.join(ROOT, 'api', 'cashfree-create-order.js'), 'utf8');
    const cfCfCreate = fs.readFileSync(path.join(ROOT, 'functions', 'api', 'cashfree-create-order.js'), 'utf8');

    for (const [name, src] of [['api/order-action.js', apiOrderAction], ['functions/api/order-action.js', cfOrderAction]]) {
      assert.match(src, /STORE_SETTINGS_CACHE_TTL_MS\s*=\s*300000/, `${name} must bound RAM settings cache TTL to 300s`);
      assert.match(src, /RIDER_DUTY_POLL_CACHE_TTL_MS\s*=\s*15000/, `${name} must bound RAM rider duty cache TTL to 15s`);
      assert.match(src, /PENDING_CASHFREE_EMPTY_TTL_MS\s*=\s*180000/, `${name} must use 180s empty pending sweep TTL`);
      assert.match(src, /if\s*\(options\?\.invalidateSettings\s*===\s*true\)/, `${name} must not clear kitchenPollStoreSettingsCache on order mutations`);
      assert.match(src, /if\s*\(options\?\.invalidateRiderDuty\s*===\s*true\)/, `${name} must not clear riderDutyPollCache on order mutations`);
      assert.match(src, /kitchenPollCache\.length\s*>\s*0\s*&&\s*isRiderCaller\s*&&\s*await\s+isAuthenticatedRiderOffDuty/, `${name} must skip rider duty lookup when kitchen_poll is empty`);
      assert.match(src, /shouldSkipPendingCashfreeSweep/, `${name} must check empty pending sweep cache before querying pending_payment`);
      assert.match(src, /recordPendingCashfreeSweepOutcome/, `${name} must record empty pending sweep outcome`);
    }

    // Cloudflare edge cache must take precedence over per-isolate RAM in all 3 helpers so cross-isolate purges apply immediately
    assert.match(cfOrderAction, /async function shouldSkipPendingCashfreeSweep[\s\S]*?caches\.default\.match\(getPendingCashfreeEmptyCacheRequest[\s\S]*?pendingCashfreeEmptyUntil\s*=\s*0;\s*return false;/);
    assert.match(cfOrderAction, /async function isAuthenticatedRiderOffDuty[\s\S]*?if\s*\(hasEdgeCache\)\s*\{[\s\S]*?caches\.default\.match\(getRiderDutyCacheRequest[\s\S]*?\}\s*else\s*\{\s*const cached = riderDutyPollCache\.get/);
    assert.match(cfOrderAction, /async function getCachedKitchenStoreSettings[\s\S]*?if\s*\(hasEdgeCache\)\s*\{[\s\S]*?caches\.default\.match\(getKitchenStoreSettingsCacheRequest[\s\S]*?\}\s*else if\s*\(kitchenPollStoreSettingsCache/);

    assert.match(cfOrderAction, /cachedText\.trim\(\)\s*!==\s*'\[\]'\s*&&\s*isRiderCaller\s*&&\s*await\s+isAuthenticatedRiderOffDuty/);
    assert.match(cfOrderAction, /_kitchen_store_settings_cache/);
    assert.match(cfOrderAction, /_pending_cashfree_empty_cache/);

    assert.match(apiAdminStore, /invalidateKitchenStoreSettingsCache\(\)/);
    assert.match(apiAdminStore, /invalidateRiderDutyCache\(pin\)/);
    assert.match(apiAdminStore, /\.delete\(\)\.eq\('pin',\s*originalPin\);[\s\S]*?invalidateRiderDutyCache\(originalPin\)/);
    assert.match(cfAdminStore, /purgeKitchenStoreSettingsEdgeCache\(request,\s*context\)/);
    assert.match(cfAdminStore, /purgeRiderDutyEdgeCache\(request,\s*context,\s*pin\)/);
    assert.match(cfAdminStore, /\.delete\(\)\.eq\('pin',\s*originalPin\);[\s\S]*?purgeRiderDutyEdgeCache\(request,\s*context,\s*originalPin\)/);

    assert.match(apiCfCreate, /invalidatePendingCashfreeSweepMemoryCache\(\)/);
    assert.match(cfCfCreate, /purgePendingCashfreeSweepCache\(request,\s*context\)/);
  });
});
