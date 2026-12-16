import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import vercelOrderActionHandler, {
  invalidateOrderActionMemoryCache as invalidateVercelCache,
  invalidateKitchenStoreSettingsCache as invalidateVercelSettingsCache
} from '../api/order-action.js';
import {
  onRequest as cfOrderActionOnRequest,
  invalidateOrderActionMemoryCache as invalidateCfCache,
  invalidateKitchenStoreSettingsCache as invalidateCfSettingsCache
} from '../functions/api/order-action.js';
import { createAdminToken as createVercelToken } from '../api/_auth.js';
import { createAdminToken as createCfToken } from '../functions/api/_auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function installSupabaseFetchMock({ orders = [], storeSettings = null, riders = [] } = {}) {
  const queryLog = [];
  globalThis.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : (input?.url || String(input));
    const u = new URL(rawUrl);
    const pathname = u.pathname;
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    const hdrs = init?.headers || input?.headers || {};
    const acceptHeader = typeof hdrs.get === 'function'
      ? (hdrs.get('accept') || '')
      : (hdrs.Accept || hdrs.accept || '');

    let table = 'unknown';
    if (pathname.endsWith('/orders')) table = 'orders';
    else if (pathname.endsWith('/riders')) table = 'riders';
    else if (pathname.endsWith('/store_settings')) table = 'store_settings';

    queryLog.push({ table, pathname, search: u.search, method });

    if (table === 'store_settings') {
      const row = storeSettings ? { id: 'restaurant_config', settings: structuredClone(storeSettings) } : null;
      const payload = acceptHeader.includes('vnd.pgrst.object+json')
        ? row
        : (row ? [row] : []);
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }

    if (table === 'riders') {
      let rows = riders.map((r) => structuredClone(r));
      const pinEq = u.searchParams.get('pin');
      if (pinEq && pinEq.startsWith('eq.')) {
        const targetPin = pinEq.slice(3);
        rows = rows.filter((r) => String(r.pin || '') === targetPin);
      }
      const payload = acceptHeader.includes('vnd.pgrst.object+json')
        ? (rows[0] || null)
        : rows;
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }

    if (table === 'orders') {
      if ((u.searchParams.get('status') || '') === 'eq.pending_payment') {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      let rows = orders.map((o) => structuredClone(o));
      const statusParam = u.searchParams.get('status') || '';
      if (statusParam.startsWith('in.(') && statusParam.endsWith(')')) {
        const allowed = statusParam.slice(4, -1).split(',').map((s) => s.trim());
        rows = rows.filter((r) => allowed.includes(r.status));
      }
      const neqStatus = u.searchParams.get('status') || '';
      if (neqStatus.startsWith('neq.')) {
        rows = rows.filter((r) => r.status !== neqStatus.slice(4));
      }
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }

    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  return { queryLog };
}

async function pollVercel({ headers = {}, env = {} } = {}) {
  const resState = { statusCode: 200, headers: {}, body: null };
  const req = {
    method: 'GET',
    url: '/api/order-action?action=kitchen_poll',
    query: { action: 'kitchen_poll' },
    headers: { ...headers },
    __testEnv: env
  };
  const res = {
    setHeader(k, v) { resState.headers[String(k).toLowerCase()] = v; },
    status(c) { resState.statusCode = c; return res; },
    json(b) { resState.body = b; return res; },
    end() { return res; }
  };
  await vercelOrderActionHandler(req, res);
  return resState;
}

async function pollCf({ headers = {}, env = {} } = {}) {
  const req = new Request('https://saveraparadise.foodbliz.in/api/order-action?action=kitchen_poll', {
    method: 'GET',
    headers
  });
  const resp = await cfOrderActionOnRequest({
    request: req,
    env: { ...env }
  });
  return {
    statusCode: resp.status,
    headers: Object.fromEntries(resp.headers.entries()),
    body: await resp.json().catch(() => null)
  };
}

describe('FoodBliz Rider Live Notification, Instant Accept GPS & Progress Bar Suite', () => {
  test('1. Dual-API kitchen_poll computes delivery_distance_km & estimated_rider_payout across payout models with zero extra queries', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevEnv = process.env.ENVIRONMENT;
    const prevSecret = process.env.SESSION_SECRET;
    const prevSbUrl = process.env.SUPABASE_URL;
    const prevViteUrl = process.env.VITE_SUPABASE_URL;
    const prevSbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevFetch = globalThis.fetch;
    const prevCaches = globalThis.caches;

    try {
      const secret = 'test-session-secret-32-chars-minimum-len';
      process.env.SESSION_SECRET = secret;
      process.env.NODE_ENV = 'production';
      process.env.ENVIRONMENT = 'production';
      process.env.SUPABASE_URL = 'https://mock-rider-notif-sb.local';
      process.env.VITE_SUPABASE_URL = 'https://mock-rider-notif-sb.local';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key-mock';

      const prodEnv = {
        NODE_ENV: 'production',
        ENVIRONMENT: 'production',
        SESSION_SECRET: secret,
        SUPABASE_URL: 'https://mock-rider-notif-sb.local',
        VITE_SUPABASE_URL: 'https://mock-rider-notif-sb.local',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-mock'
      };

      const vercelRiderToken = createVercelToken(undefined, 'rider', { riderPin: '4422' });
      const cfRiderToken = createCfToken(undefined, 'rider', prodEnv, { riderPin: '4422' });

      const nowIso = new Date().toISOString();
      const baseOrders = [
        {
          id: '#QB-501',
          status: 'ready_for_pickup',
          customer_name: 'Aarav',
          total: '₹320',
          pickup_code: '4821',
          created_at: nowIso,
          assigned_rider_pin: '',
          payment_status: 'Pending',
          is_paid_online: false,
          payment_method: 'COD',
          doorstep_upi: false,
          address_details: { distanceKm: 2.44 },
          order_scope: 'main_only'
        },
        {
          id: '#QB-502',
          status: 'ready_for_pickup',
          customer_name: 'Neha',
          total: '₹450',
          pickup_code: '9102',
          created_at: nowIso,
          assigned_rider_pin: '',
          payment_status: 'Paid',
          is_paid_online: true,
          payment_method: 'Online',
          doorstep_upi: false,
          address_details: {},
          order_scope: 'main_only'
        }
      ];

      const scenarios = [
        {
          name: 'tiered_standard',
          settings: {
            storeOpen: true,
            payoutConfig: {
              activeMethod: 'tiered_standard',
              tieredStandard: { basePay: 25, baseKm: 1.0, extraKmRate: 10 }
            }
          },
          expectedDist1: 2.4,
          expectedPayout1: 39,
          expectedDist2: null,
          expectedPayout2: null
        },
        {
          name: 'tiered_milestone',
          settings: {
            storeOpen: true,
            payoutConfig: {
              activeMethod: 'tiered_milestone',
              tieredMilestone: { basePay: 30, baseKm: 1.4, extraKmRate: 15, milestoneOrders: 10, surgeExtraKmRate: 20 }
            }
          },
          expectedDist1: 2.4,
          expectedPayout1: 45,
          expectedDist2: null,
          expectedPayout2: null
        },
        {
          name: 'flat_linear / per_km',
          settings: {
            storeOpen: true,
            payoutConfig: {
              activeMethod: 'per_km',
              flatLinear: { ratePerKm: 20 }
            }
          },
          expectedDist1: 2.4,
          expectedPayout1: 48,
          expectedDist2: null,
          expectedPayout2: null
        },
        {
          name: 'fixed',
          settings: {
            storeOpen: true,
            payoutConfig: {
              activeMethod: 'fixed',
              fixedAmount: 42
            }
          },
          expectedDist1: 2.4,
          expectedPayout1: 42,
          expectedDist2: null,
          expectedPayout2: 42
        },
        {
          name: 'percentage',
          settings: {
            storeOpen: true,
            payoutConfig: {
              activeMethod: 'percentage',
              percentage: 10
            }
          },
          expectedDist1: 2.4,
          expectedPayout1: 32,
          expectedDist2: null,
          expectedPayout2: 45
        }
      ];

      for (const sc of scenarios) {
        const edgeCacheStore = new Map();
        globalThis.caches = {
          default: {
            async match(req) {
              const key = typeof req === 'string' ? req : req.url;
              const val = edgeCacheStore.get(key);
              return val ? val.clone() : undefined;
            },
            async put(req, res) {
              const key = typeof req === 'string' ? req : req.url;
              edgeCacheStore.set(key, res.clone());
            },
            async delete(req) {
              const key = typeof req === 'string' ? req : req.url;
              edgeCacheStore.delete(key);
              return true;
            }
          }
        };

        invalidateVercelCache({ invalidateSettings: true });
        invalidateVercelSettingsCache();
        invalidateCfCache({ invalidateSettings: true });
        invalidateCfSettingsCache();

        const vercelMock = installSupabaseFetchMock({
          orders: baseOrders,
          storeSettings: sc.settings,
          riders: [{ pin: '4422', status: 'online' }]
        });
        const vRes = await pollVercel({ headers: { authorization: `Bearer ${vercelRiderToken}` }, env: prodEnv });

        assert.equal(vRes.statusCode, 200, `Vercel ${sc.name} failed`);
        assert.equal(vRes.body[0].delivery_distance_km, sc.expectedDist1, `${sc.name} order 1 distance`);
        assert.equal(vRes.body[0].estimated_rider_payout, sc.expectedPayout1, `${sc.name} order 1 payout`);
        assert.equal(vRes.body[1].delivery_distance_km, sc.expectedDist2, `${sc.name} order 2 distance`);
        assert.equal(vRes.body[1].estimated_rider_payout, sc.expectedPayout2, `${sc.name} order 2 payout`);

        // Confirm zero extra store_settings queries on subsequent warm poll
        const preSettingsCount = vercelMock.queryLog.filter((q) => q.table === 'store_settings').length;
        const preOrdersCount = vercelMock.queryLog.filter((q) => q.table === 'orders').length;
        assert.equal(preSettingsCount, 1, 'store_settings should only be queried once');

        const vCached = await pollVercel({ headers: { authorization: `Bearer ${vercelRiderToken}` }, env: prodEnv });
        assert.equal(vCached.statusCode, 200);
        assert.equal(vCached.body[0].estimated_rider_payout, sc.expectedPayout1);
        assert.equal(vercelMock.queryLog.filter((q) => q.table === 'store_settings').length, 1, 'Memory cache hit must not re-query store_settings');
        assert.equal(vercelMock.queryLog.filter((q) => q.table === 'orders').length, preOrdersCount, 'Memory cache hit must not re-query orders');

        // Confirm CF handler produces identical output and isolates public edge cache
        installSupabaseFetchMock({
          orders: baseOrders,
          storeSettings: sc.settings,
          riders: [{ pin: '4422', status: 'online' }]
        });
        const cfRes = await pollCf({ headers: { Authorization: `Bearer ${cfRiderToken}` }, env: prodEnv });
        assert.equal(cfRes.statusCode, 200, `CF ${sc.name} failed`);
        assert.deepStrictEqual(vRes.body, cfRes.body, `Dual-API parity mismatch for ${sc.name}`);

        const publicCachedRes = edgeCacheStore.get('https://saveraparadise.foodbliz.in/api/order-action?action=kitchen_poll');
        assert.ok(publicCachedRes, 'CF must store public edge cache entry');
        const publicCachedBody = await publicCachedRes.clone().json();
        assert.equal(publicCachedBody[0].delivery_distance_km, undefined, 'Public cache must never expose delivery_distance_km');
        assert.equal(publicCachedBody[0].estimated_rider_payout, undefined, 'Public cache must never expose estimated_rider_payout');
        assert.equal(publicCachedBody[0].pickup_code, '', 'Public cache must mask pickup_code');

        // Confirm unauthenticated production call is rejected with 401
        const [vUnauth, cfUnauth] = await Promise.all([
          pollVercel({ headers: {}, env: prodEnv }),
          pollCf({ headers: {}, env: prodEnv })
        ]);
        assert.equal(vUnauth.statusCode, 401);
        assert.equal(cfUnauth.statusCode, 401);
      }
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevEnv === undefined) delete process.env.ENVIRONMENT;
      else process.env.ENVIRONMENT = prevEnv;
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
      if (prevSbUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevSbUrl;
      if (prevViteUrl === undefined) delete process.env.VITE_SUPABASE_URL;
      else process.env.VITE_SUPABASE_URL = prevViteUrl;
      if (prevSbKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSbKey;
      globalThis.fetch = prevFetch;
      if (prevCaches === undefined) delete globalThis.caches;
      else globalThis.caches = prevCaches;
      invalidateVercelCache({ invalidateSettings: true });
      invalidateVercelSettingsCache();
      invalidateCfCache({ invalidateSettings: true });
      invalidateCfSettingsCache();
    }
  });

  test('2. Dual-API kitchen_poll hides delivery_distance_km and estimated_rider_payout when unauthenticated in non-prod projection', () => {
    const apiSrc = fs.readFileSync(path.join(ROOT, 'api/order-action.js'), 'utf8');
    const cfSrc = fs.readFileSync(path.join(ROOT, 'functions/api/order-action.js'), 'utf8');
    for (const [label, src] of [['api/order-action.js', apiSrc], ['functions/api/order-action.js', cfSrc]]) {
      const match = src.match(/const\s+projectPollRows\s*=\s*\(rows\)\s*=>\s*\(rows\s*\|\|\s*\[\]\)\.map\(row\s*=>\s*\(\{[\s\S]*?\}\)\);/);
      assert.ok(match, `${label} must define projectPollRows`);
      const body = match[0];
      const hasAuthIdx = body.indexOf('...(hasAuth ? {');
      assert.ok(hasAuthIdx !== -1, `${label} projectPollRows must gate fields behind hasAuth`);
      const beforeAuth = body.slice(0, hasAuthIdx);
      const insideAuth = body.slice(hasAuthIdx);
      assert.equal(beforeAuth.includes('delivery_distance_km'), false, `${label} must not expose delivery_distance_km outside hasAuth`);
      assert.equal(beforeAuth.includes('estimated_rider_payout'), false, `${label} must not expose estimated_rider_payout outside hasAuth`);
      assert.ok(insideAuth.includes('delivery_distance_km'), `${label} must include delivery_distance_km inside hasAuth`);
      assert.ok(insideAuth.includes('estimated_rider_payout'), `${label} must include estimated_rider_payout inside hasAuth`);
    }
  });

  test('3. Gradle bumps rider flavor to 21 / 1.2.9 and kitchenPlay to 5 / 1.0.4 while rider AndroidManifest stays Play-Store safe with POST_PROMOTED_NOTIFICATIONS', () => {
    const buildGradle = fs.readFileSync(path.join(ROOT, 'android/app/build.gradle'), 'utf8');
    const riderManifest = fs.readFileSync(path.join(ROOT, 'android/app/src/rider/AndroidManifest.xml'), 'utf8');

    // Rider bumped to 21 / 1.2.9
    assert.match(
      buildGradle,
      /rider\s*\{[\s\S]*?applicationId\s+"com\.foodbliz\.rider"[\s\S]*?versionCode\s+21[\s\S]*?versionName\s+"1\.2\.9"/
    );
    // kitchenPlay bumped to 5 / 1.0.4; other flavors untouched
    assert.match(buildGradle, /kitchenPlay\s*\{[\s\S]*?versionCode\s+5[\s\S]*?versionName\s+"1\.0\.4"/);
    assert.match(buildGradle, /cornerPlay\s*\{[\s\S]*?versionCode\s+1[\s\S]*?versionName\s+"1\.0\.0"/);
    assert.doesNotMatch(buildGradle, /admin\s*\{[^}]*versionCode/);
    assert.doesNotMatch(buildGradle, /owner\s*\{[^}]*versionCode/);

    // POST_PROMOTED_NOTIFICATIONS added cleanly
    assert.match(riderManifest, /<uses-permission\s+android:name="android\.permission\.POST_PROMOTED_NOTIFICATIONS"\s*\/>/);

    // Restricted permissions NEVER granted in rider manifest
    for (const banned of ['CALL_PHONE', 'ACCESS_BACKGROUND_LOCATION', 'FOREGROUND_SERVICE_LOCATION']) {
      assert.equal(riderManifest.includes(banned), false, `Rider manifest must never reference ${banned}`);
    }
    for (const removedPerm of ['USE_FULL_SCREEN_INTENT', 'REQUEST_IGNORE_BATTERY_OPTIMIZATIONS', 'SCHEDULE_EXACT_ALARM']) {
      const lines = riderManifest.split(/\r?\n/).filter((l) => l.includes(removedPerm));
      assert.ok(lines.length > 0, `${removedPerm} must remain stripped via tools:node="remove"`);
      for (const line of lines) {
        assert.match(line, /tools:node="remove"/, `${removedPerm} in rider manifest must strictly use tools:node="remove"`);
      }
    }
  });

  test('4. OrderMonitorService, WebAppInterface & notification_rider_trip.xml implement 1-tap Accept, Live Progress Bar, Actions & White-Label UI', () => {
    const omsJava = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/sascrispy/portal/OrderMonitorService.java'), 'utf8');
    const webAppJava = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/sascrispy/portal/WebAppInterface.java'), 'utf8');
    const tripLayoutXml = fs.readFileSync(path.join(ROOT, 'android/app/src/main/res/layout/notification_rider_trip.xml'), 'utf8');

    // ACTION_ACCEPT_ORDER & Accept button ordered BEFORE Stop Alarm
    assert.match(omsJava, /public static final String ACTION_ACCEPT_ORDER\s*=\s*"com\.sascrispy\.portal\.ACTION_ACCEPT_ORDER";/);
    assert.match(omsJava, /buildRiderReadyAlertCopy\(JSONObject order\)/);
    assert.match(omsJava, /estimated_rider_payout/);
    assert.match(omsJava, /delivery_distance_km/);
    assert.match(omsJava, /🛵 New Delivery/);
    assert.match(omsJava, /New Delivery Ready for Pickup/);
    assert.match(omsJava, /Tap Accept to take this order/);

    const fhnStart = omsJava.indexOf('private void fireHeadsUpNotification(');
    const fhnEnd = omsJava.indexOf('public int onStartCommand(', fhnStart);
    assert.ok(fhnStart !== -1 && fhnEnd > fhnStart);
    const fhnBody = omsJava.slice(fhnStart, fhnEnd);
    const acceptIdx = fhnBody.indexOf('✅ Accept Order');
    const stopIdx = fhnBody.indexOf('🛑 Stop Alarm');
    assert.ok(acceptIdx !== -1 && stopIdx !== -1 && acceptIdx < stopIdx, 'Accept Order action must appear BEFORE Stop Alarm');
    assert.match(fhnBody, /ACTION_ACCEPT_ORDER/);
    assert.match(fhnBody, /PendingIntent\.getActivity/);
    assert.match(fhnBody, /PendingIntent\.getService/);

    // Android 16 ProgressStyle + Android 8-15 DecoratedCustomViewStyle + Navigate & Call
    assert.match(omsJava, /Notification\.ProgressStyle/);
    assert.match(omsJava, /addProgressSegment\(new Notification\.ProgressStyle\.Segment\(34\)/);
    assert.match(omsJava, /addProgressSegment\(new Notification\.ProgressStyle\.Segment\(33\)/);
    assert.match(omsJava, /import android\.os\.Bundle;/);
    assert.match(omsJava, /EXTRA_REQUEST_PROMOTED_ONGOING\s*=\s*"android\.requestPromotedOngoing"/);
    assert.match(omsJava, /setShortCriticalText\(/);
    assert.match(omsJava, /promotedExtras\.putBoolean\(EXTRA_REQUEST_PROMOTED_ONGOING,\s*true\)[\s\S]*builder\.addExtras\(promotedExtras\)/);
    assert.doesNotMatch(omsJava, /setRequestPromotedOngoing/);
    assert.match(omsJava, /NotificationCompat\.DecoratedCustomViewStyle\(\)/);
    assert.match(omsJava, /R\.layout\.notification_rider_trip/);
    assert.match(omsJava, /geo:0,0\?q=/);
    assert.match(omsJava, /Intent\.ACTION_DIAL/);
    assert.match(omsJava, /"tel:"/);
    assert.match(omsJava, /"on_the_way"\.equals\(trip\.stage\)/);
    assert.doesNotMatch(omsJava, /CALL_PHONE/);

    // WebAppInterface bridge methods
    assert.match(webAppJava, /@JavascriptInterface\s+public void updateRiderTripNotification\(String tripJson\)[\s\S]*isCurrentOriginTrusted\(\)[\s\S]*pkg\.contains\("rider"\)[\s\S]*OrderMonitorService\.updateRiderTripState/);
    assert.match(webAppJava, /@JavascriptInterface\s+public void clearRiderTripNotification\(\)[\s\S]*isCurrentOriginTrusted\(\)[\s\S]*OrderMonitorService\.clearRiderTripState/);

    // White-label invariants: zero hardcoded "Savera Paradise" in Rider XML or Rider trip/alert helpers
    assert.equal(tripLayoutXml.includes('Savera Paradise'), false, 'notification_rider_trip.xml must be 100% white-label');
    assert.equal(tripLayoutXml.includes('ConstraintLayout'), false, 'RemoteViews layout must not use ConstraintLayout');
    assert.match(tripLayoutXml, /android:id="@\+id\/tv_trip_stage"/);
    assert.match(tripLayoutXml, /android:id="@\+id\/tv_trip_badge"/);
    assert.match(tripLayoutXml, /android:id="@\+id\/tv_trip_summary"/);
    assert.match(tripLayoutXml, /android:id="@\+id\/pb_trip_progress"[\s\S]*android:max="100"/);

    const riderTripStart = omsJava.indexOf('private static final class RiderTripState');
    const riderTripEnd = omsJava.indexOf('private void updateForegroundNotificationIfNeeded');
    assert.ok(riderTripStart !== -1 && riderTripEnd > riderTripStart);
    const riderTripBlock = omsJava.slice(riderTripStart, riderTripEnd);
    assert.equal(riderTripBlock.includes('Savera Paradise'), false, 'Rider trip notification helpers must be 100% white-label');

    const readyCopyStart = omsJava.indexOf('private static String[] buildRiderReadyAlertCopy');
    const readyCopyEnd = omsJava.indexOf('private void processIncomingOrders');
    assert.ok(readyCopyStart !== -1 && readyCopyEnd > readyCopyStart);
    const readyCopyBody = omsJava.slice(readyCopyStart, readyCopyEnd);
    assert.equal(readyCopyBody.includes('Savera Paradise'), false, 'Rider incoming alert copy must be 100% white-label');
    assert.equal(readyCopyBody.includes('pickup_code'), false, 'Rider incoming alert copy must never include 4-digit pickup_code before accept');
  });

  test('5. MainActivity handles ACTION_ACCEPT_ORDER with FusedLocationProviderClient instant GPS and keeps Play In-App Updates intact', () => {
    const mainJava = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/sascrispy/portal/MainActivity.java'), 'utf8');

    assert.match(mainJava, /onCreate[\s\S]*handleNativeAcceptOrderIntent\(getIntent\(\)\)/);
    assert.match(mainJava, /onNewIntent[\s\S]*ACTION_ACCEPT_ORDER[\s\S]*handleNativeAcceptOrderIntent\(intent\)/);
    assert.match(mainJava, /OrderMonitorService\.markOrderAlarmAcknowledged\(orderId\)/);
    assert.match(mainJava, /OrderMonitorService\.stopNativeAlarm\(\)/);
    assert.match(mainJava, /triggerWebAlarmStop\(\)/);
    assert.match(mainJava, /FusedLocationProviderClient/);
    assert.match(mainJava, /getLastLocation\(\)/);
    assert.match(mainJava, /45_000L/);
    assert.match(mainJava, /150\.0f/);
    assert.match(mainJava, /getCurrentLocation\(Priority\.PRIORITY_HIGH_ACCURACY/);
    assert.match(mainJava, /2500L/);
    assert.match(mainJava, /window\.__handleNativeAcceptOrder/);
    assert.match(mainJava, /onPageFinished[\s\S]*dispatchPendingNativeAcceptToWebViewIfReady\(\)/);
    assert.match(mainJava, /AppUpdateManager/);
    assert.match(mainJava, /AppUpdateType\.IMMEDIATE/);
    assert.doesNotMatch(mainJava, /ACCESS_BACKGROUND_LOCATION/);
  });

  test('6. delivery.js exposes __handleNativeAcceptOrder and deduped syncNativeRiderTripNotification across portal lifecycle', () => {
    const deliveryJs = fs.readFileSync(path.join(ROOT, 'delivery.js'), 'utf8');

    // TDZ check for lastNativeTripPayloadJson
    const tripCacheDecl = deliveryJs.indexOf('let lastNativeTripPayloadJson = null;');
    const firstApplyDuty = deliveryJs.indexOf('applyRiderDutyUI(isDutyOn);');
    assert.ok(tripCacheDecl !== -1 && tripCacheDecl < firstApplyDuty, 'lastNativeTripPayloadJson must be declared before applyRiderDutyUI(isDutyOn)');

    // __handleNativeAcceptOrder hydrates GPS, syncs missing order, calls handleStartDelivery
    assert.match(
      deliveryJs,
      /window\.__handleNativeAcceptOrder\s*=\s*async function\s*\(orderId,\s*nativeGps\s*=\s*null,\s*acceptSeq\s*=\s*null\)[\s\S]*processedNativeAcceptSeqs[\s\S]*stopRiderAlarm\(\{\s*acknowledge:\s*true\s*\}\)[\s\S]*isRiderGpsSyncedAndFresh\(\)[\s\S]*acceptPositionFix\([\s\S]*initialSessionBootPromise[\s\S]*handleStartDelivery\(/
    );

    // syncNativeRiderTripNotification builds deduped payload and calls AndroidNative bridge
    assert.match(deliveryJs, /function syncNativeRiderTripNotification\(\)/);
    assert.match(deliveryJs, /function clearNativeRiderTripNotification\(\)/);
    assert.match(deliveryJs, /if \(payloadJson === lastNativeTripPayloadJson\) return;/);
    assert.match(deliveryJs, /window\.AndroidNative\.updateRiderTripNotification\(payloadJson\)/);
    assert.match(deliveryJs, /window\.AndroidNative\.clearRiderTripNotification\(\)/);
    assert.match(deliveryJs, /getOrderPickupTarget\(primaryOrder,\s*riderLiveLocation\)/);
    assert.match(deliveryJs, /stage === 'on_the_way' \? 75 : \(stage === 'ready_for_pickup' \? 50 : 30\)/);
    assert.match(deliveryJs, /function renderPortal\(\)[\s\S]*syncNativeRiderTripNotification\(\)/);
    assert.match(deliveryJs, /function lockRiderPortalState[\s\S]*clearNativeRiderTripNotification\(\)/);
    assert.match(deliveryJs, /function pauseRiderBreakActivity[\s\S]*clearNativeRiderTripNotification\(\)/);
  });

  test('7. Dual-API kitchen_poll handles malformed totals, 0 km, NaN/empty configs & null storeSettings without NaN/Infinity or crash', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevEnv = process.env.ENVIRONMENT;
    const prevSecret = process.env.SESSION_SECRET;
    const prevSbUrl = process.env.SUPABASE_URL;
    const prevViteUrl = process.env.VITE_SUPABASE_URL;
    const prevSbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevFetch = globalThis.fetch;
    const prevCaches = globalThis.caches;

    try {
      const secret = 'test-session-secret-32-chars-minimum-len';
      process.env.SESSION_SECRET = secret;
      process.env.NODE_ENV = 'production';
      process.env.ENVIRONMENT = 'production';
      process.env.SUPABASE_URL = 'https://mock-rider-notif-sb.local';
      process.env.VITE_SUPABASE_URL = 'https://mock-rider-notif-sb.local';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key-mock';

      const prodEnv = {
        NODE_ENV: 'production',
        ENVIRONMENT: 'production',
        SESSION_SECRET: secret,
        SUPABASE_URL: 'https://mock-rider-notif-sb.local',
        VITE_SUPABASE_URL: 'https://mock-rider-notif-sb.local',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-mock'
      };

      const vercelRiderToken = createVercelToken(undefined, 'rider', { riderPin: '4422' });
      const cfRiderToken = createCfToken(undefined, 'rider', prodEnv, { riderPin: '4422' });
      const nowIso = new Date().toISOString();

      const edgeOrders = [
        {
          id: '#QB-EDGE-1',
          status: 'ready_for_pickup',
          customer_name: 'Edge1',
          total: '₹450',
          pickup_code: '1111',
          created_at: nowIso,
          assigned_rider_pin: '',
          address_details: { distanceKm: 0 }
        },
        {
          id: '#QB-EDGE-2',
          status: 'ready_for_pickup',
          customer_name: 'Edge2',
          total: 'free',
          pickup_code: '2222',
          created_at: nowIso,
          assigned_rider_pin: '',
          address_details: { distanceKm: 'not-a-num' }
        },
        {
          id: '#QB-EDGE-3',
          status: 'ready_for_pickup',
          customer_name: 'Edge3',
          total: '₹1,250.50',
          pickup_code: '3333',
          created_at: nowIso,
          assigned_rider_pin: '',
          address_details: null
        },
        {
          id: '#QB-EDGE-4',
          status: 'ready_for_pickup',
          customer_name: 'Edge4',
          total: '₹450',
          pickup_code: '4444',
          created_at: nowIso,
          assigned_rider_pin: '',
          address_details: { distanceKm: 2.5 }
        }
      ];

      const configs = [
        { name: 'null settings', settings: null, exp4: 40 },
        {
          name: 'empty-string overrides fallback cleanly',
          settings: {
            storeOpen: true,
            payoutConfig: {
              activeMethod: 'tiered_standard',
              tieredStandard: { basePay: '', baseKm: '', extraKmRate: '' }
            }
          },
          exp4: 40
        },
        {
          name: 'NaN percentage rejects safely',
          settings: {
            storeOpen: true,
            payoutConfig: {
              activeMethod: 'percentage',
              percentage: 'NaN'
            }
          },
          exp4: null
        },
        {
          name: 'valid percentage with comma total',
          settings: {
            storeOpen: true,
            payoutConfig: {
              activeMethod: 'percentage',
              percentage: 10
            }
          },
          exp3: 125.05,
          exp4: 45
        }
      ];

      for (const cfg of configs) {
        const edgeCacheStore = new Map();
        globalThis.caches = {
          default: {
            async match(req) {
              const hit = edgeCacheStore.get(typeof req === 'string' ? req : req.url);
              return hit ? hit.clone() : undefined;
            },
            async put(req, res) {
              edgeCacheStore.set(typeof req === 'string' ? req : req.url, res.clone());
            },
            async delete(req) {
              return edgeCacheStore.delete(typeof req === 'string' ? req : req.url);
            }
          }
        };

        invalidateVercelCache({ invalidateSettings: true });
        invalidateVercelSettingsCache();
        invalidateCfCache({ invalidateSettings: true });
        invalidateCfSettingsCache();

        installSupabaseFetchMock({
          orders: edgeOrders,
          storeSettings: cfg.settings,
          riders: [{ pin: '4422', status: 'online' }]
        });
        const vRes = await pollVercel({ headers: { authorization: `Bearer ${vercelRiderToken}` }, env: prodEnv });

        installSupabaseFetchMock({
          orders: edgeOrders,
          storeSettings: cfg.settings,
          riders: [{ pin: '4422', status: 'online' }]
        });
        const cfRes = await pollCf({ headers: { Authorization: `Bearer ${cfRiderToken}` }, env: prodEnv });

        assert.equal(vRes.statusCode, 200, `${cfg.name} vercel status`);
        assert.equal(cfRes.statusCode, 200, `${cfg.name} cf status`);
        assert.deepStrictEqual(vRes.body, cfRes.body, `${cfg.name} dual-API parity`);
        for (const item of vRes.body) {
          assert.ok(
            item.delivery_distance_km === null || Number.isFinite(item.delivery_distance_km),
            `${cfg.name} distance must never be NaN/Infinity`
          );
          assert.ok(
            item.estimated_rider_payout === null || Number.isFinite(item.estimated_rider_payout),
            `${cfg.name} payout must never be NaN/Infinity`
          );
        }
        assert.equal(vRes.body[0].delivery_distance_km, null, `${cfg.name} 0 km returns null`);
        assert.equal(vRes.body[1].delivery_distance_km, null, `${cfg.name} NaN km returns null`);
        assert.equal(vRes.body[1].estimated_rider_payout, null, `${cfg.name} non-numeric total returns null`);
        if (cfg.exp3 !== undefined) {
          assert.equal(vRes.body[2].estimated_rider_payout, cfg.exp3);
        }
        assert.equal(vRes.body[3].estimated_rider_payout, cfg.exp4);
      }
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevEnv === undefined) delete process.env.ENVIRONMENT;
      else process.env.ENVIRONMENT = prevEnv;
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
      if (prevSbUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevSbUrl;
      if (prevViteUrl === undefined) delete process.env.VITE_SUPABASE_URL;
      else process.env.VITE_SUPABASE_URL = prevViteUrl;
      if (prevSbKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSbKey;
      globalThis.fetch = prevFetch;
      if (prevCaches === undefined) delete globalThis.caches;
      else globalThis.caches = prevCaches;
      invalidateVercelCache({ invalidateSettings: true });
      invalidateVercelSettingsCache();
      invalidateCfCache({ invalidateSettings: true });
      invalidateCfSettingsCache();
    }
  });

  test('8. Audit Hardening: cold-start queue, AtomicBoolean GPS timeout, disjoint PendingIntents, coord bounds & flavor isolation', () => {
    const mainJava = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/sascrispy/portal/MainActivity.java'), 'utf8');
    const omsJava = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/sascrispy/portal/OrderMonitorService.java'), 'utf8');
    const webAppJava = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/sascrispy/portal/WebAppInterface.java'), 'utf8');
    const deliveryJs = fs.readFileSync(path.join(ROOT, 'delivery.js'), 'utf8');

    // MainActivity AtomicBoolean + cold-start queue + trusted portal host guard
    assert.match(mainJava, /import java\.util\.concurrent\.atomic\.AtomicBoolean;/);
    assert.match(mainJava, /AtomicBoolean finished = new AtomicBoolean\(false\);/);
    assert.match(mainJava, /finished\.compareAndSet\(false,\s*true\)/);
    assert.match(mainJava, /isTrustedPortalHost\(host\)/);
    assert.match(mainJava, /window\.__pendingNativeAccept\s*=/);
    assert.match(mainJava, /pendingNativeAcceptRetries\s*<\s*12/);

    // Disjoint PendingIntent bitmasks and hashCode & 0x7fffffff safety
    assert.match(omsJava, /orderId\.hashCode\(\)\s*&\s*0x7fffffff/);
    assert.match(omsJava, /0x10000000\s*\|\s*reqSlot/);
    assert.match(omsJava, /0x20000000\s*\|\s*reqSlot/);
    assert.match(omsJava, /0x30000000\s*\|\s*reqSlot/);
    assert.match(omsJava, /0x40000000\s*\|\s*orderSlot/);
    assert.match(omsJava, /0x50000000\s*\|\s*orderSlot/);
    assert.match(webAppJava, /tag\.hashCode\(\)\s*&\s*0x7fffffff/);
    assert.match(webAppJava, /0x10000000\s*\|\s*reqSlot/);
    assert.match(webAppJava, /0x20000000\s*\|\s*reqSlot/);
    assert.match(webAppJava, /0x30000000\s*\|\s*reqSlot/);

    // Coordinate range guards & On-Break / Off-Duty guards
    assert.match(omsJava, /navLat >= -90\.0 && navLat <= 90\.0/);
    assert.match(omsJava, /navLng >= -180\.0 && navLng <= 180\.0/);
    assert.match(omsJava, /hasPersistedRiderTripState\(ctx\)/);
    assert.match(omsJava, /private void updateForegroundNotificationIfNeeded[\s\S]*buildServiceNotification\(mode\)/);
    assert.match(omsJava, /if \(riderApp && isRiderOnDuty\(ctx\)\)\s*\{\s*RiderTripState trip = getActiveRiderTripState\(ctx\);/);
    assert.match(omsJava, /if \(isRiderApp && orderId != null && !orderId\.trim\(\)\.isEmpty\(\)\)/);

    // delivery.js cold-start drain & break silence guard & coordinate range validation
    assert.match(deliveryJs, /if \(!isStaffSessionActive\('rider'\) \|\| !isDutyOn \|\| isRiderBreakSilenceActive\(\)\)/);
    assert.match(deliveryJs, /initialSessionBootPromise = checkRiderSession\(\);[\s\S]*window\.__pendingNativeAccept/);
    assert.match(deliveryJs, /rawDropLat >= -90 && rawDropLat <= 90/);
    assert.match(deliveryJs, /rawPickupLng >= -180 && rawPickupLng <= 180/);
  });

  test('9. Pending tab renderPortal() renders Take Order CTA without ReferenceError when gpsReady is true (main, outside corner, multi-stop)', async () => {
    const deliveryJs = fs.readFileSync(path.join(ROOT, 'delivery.js'), 'utf8');
    const {
      RESTAURANT_COORDINATES,
      cleanDeliveryAddress,
      formatDisplayOrderId,
      normalizeComboItems,
      resolveOrderDirectPickupStops
    } = await import('../dataService.js');
    const { escapeHtml } = await import('../securityUtils.js');

    const helperStart = deliveryJs.indexOf('function getOrderPickupTargets(order)');
    const helperEnd = deliveryJs.indexOf('const initDeliveryApp = () => {');
    assert.ok(helperStart !== -1 && helperEnd > helperStart, 'Must locate pickup target helpers in delivery.js');
    const helperCode = deliveryJs.slice(helperStart, helperEnd);

    const mapMarker = 'riderOrdersList.innerHTML = sortedReadyOrders.map((order) => {';
    const mapStart = deliveryJs.indexOf(mapMarker);
    const mapEndMarker = '      }).join(\'\');';
    const mapEnd = deliveryJs.indexOf(mapEndMarker, mapStart);
    assert.ok(mapStart !== -1 && mapEnd > mapStart, 'Must locate sortedReadyOrders.map block in delivery.js');
    const mapExpression = deliveryJs
      .slice(mapStart + 'riderOrdersList.innerHTML = '.length, mapEnd + mapEndMarker.length - 1);

    const sandbox = {
      KITCHEN_INFO: {
        name: 'Savera Paradise Central Kitchen',
        address: 'Ramanagara Hub',
        lat: RESTAURANT_COORDINATES.lat,
        lng: RESTAURANT_COORDINATES.lng
      },
      RESTAURANT_COORDINATES,
      resolveOrderDirectPickupStops,
      escapeHtml,
      cleanDeliveryAddress,
      formatDisplayOrderId,
      normalizeComboItems,
      isCashOnDelivery: (o) => !o.isPaidOnline,
      extractCashAmount: (t) => Number(String(t || '').replace(/[^0-9.]/g, '')) || 0,
      getOrderDropCoordinates: (o) => ({
        lat: o.lat || 12.7245,
        lng: o.lng || 77.279,
        hasCustomerCoords: true
      }),
      calculateDistanceKm: () => 2.1,
      dataService: {
        getCornerById: (cid) => (
          cid === 'juice-1'
            ? { id: 'juice-1', name: 'Fresh Juice Corner', addressLabel: 'Station Road', lat: 12.725, lng: 77.281 }
            : null
        ),
        calculateRoadDistanceSync: () => 2.1,
        calculateOrderPayout: () => ({ amount: 35, formula: '₹25 base + ₹10/km' }),
        getDishById: () => null,
        getRiderMaxActiveOrders: () => 1
      },
      currentRider: { pin: '2233', name: 'Zaid Khan' },
      successfulDeliveredCount: 0,
      payoutCfg: {},
      existingActiveOrder: null,
      gpsReady: true,
      riderLiveLocation: { lat: RESTAURANT_COORDINATES.lat, lng: RESTAURANT_COORDINATES.lng, hasGps: true },
      sortedReadyOrders: [
        {
          id: '#QB-701',
          pickupCode: '4101',
          status: 'ready_for_pickup',
          customerName: 'Aarav',
          total: '₹280',
          items: [{ name: 'Chicken Roll', quantity: 1 }],
          pickupLocationType: 'savera_main',
          addressDetails: { distanceKm: 2.1 }
        },
        {
          id: '#QB-702',
          pickupCode: '4102',
          status: 'ready_for_pickup',
          customerName: 'Neha',
          total: '₹190',
          items: [{ name: 'Mango Shake', quantity: 1 }],
          pickupLocationType: 'outside_corner',
          addressDetails: {
            distanceKm: 1.8,
            cornerAccounting: { 'juice-1': { pickupMode: 'rider_direct' } }
          }
        },
        {
          id: '#QB-703',
          pickupCode: '4103',
          status: 'ready_for_pickup',
          customerName: 'Riya',
          total: '₹420',
          items: [{ name: 'Burger', quantity: 1 }],
          pickupLocationType: 'multi_corner',
          cornerStatuses: {
            main: { status: 'ready', type: 'main' },
            'juice-1': { status: 'ready', cornerId: 'juice-1', cornerName: 'Fresh Juice Corner', handoverMode: 'rider_direct' }
          },
          addressDetails: {
            distanceKm: 2.4,
            directCornerIds: ['juice-1']
          }
        },
        {
          id: '#QB-704',
          pickupCode: '4104',
          status: 'cooking',
          customerName: 'Kiran',
          total: '₹150',
          items: [{ name: 'Fries', quantity: 1 }],
          pickupLocationType: 'savera_main'
        }
      ]
    };

    const html = vm.runInNewContext(`${helperCode}\n${mapExpression}`, sandbox);
    assert.match(html, /data-action="start-delivery" data-id="#QB-701"[\s\S]*<span>Take Order<\/span>/);
    assert.match(html, /title="One-tap to take order and head to restaurant"/);
    assert.match(html, /data-action="start-delivery" data-id="#QB-702"[\s\S]*<span>Take Order<\/span>/);
    assert.match(html, /title="One-tap to take order and head to Fresh Juice Corner"/);
    assert.match(html, /data-action="start-delivery" data-id="#QB-703"[\s\S]*<span>Take Order<\/span>/);
    assert.match(html, /title="One-tap to take order and head to Fresh Juice Corner \+ Savera Main"/);
    assert.match(html, /<span>Preparing in Kitchen<\/span>/);

    // Also verify gpsReady === false renders Sync GPS & Take Order cleanly
    sandbox.gpsReady = false;
    const htmlNoGps = vm.runInNewContext(`${helperCode}\n${mapExpression}`, sandbox);
    assert.match(htmlNoGps, /data-action="start-delivery" data-id="#QB-701"[\s\S]*<span>Sync GPS & Take Order<\/span>/);

    // Also verify status-sync notification click navigates rider to Pending ('ready') tab
    assert.match(
      deliveryJs,
      /function handleRiderOrderStatusSync\(payload\)[\s\S]*sendSystemNotification\([\s\S]*onClick:\s*\(\)\s*=>\s*\{[\s\S]*stopRiderAlarm\(\);[\s\S]*cur\.status === 'ready_for_pickup'[\s\S]*activeTab = 'ready';/
    );
  });

  test('10. When GPS is already synced, ready CTA flips to Take Order and requestLiveGpsSyncForPickup short-circuits without requesting GPS', () => {
    const deliveryJs = fs.readFileSync(path.join(ROOT, 'delivery.js'), 'utf8');

    const extractFn = (src, fnName) => {
      const marker = `function ${fnName}(`;
      const start = src.indexOf(marker);
      assert.notEqual(start, -1, `Could not find ${marker}`);
      let pIdx = src.indexOf('(', start);
      let pDepth = 0;
      for (; pIdx < src.length; pIdx++) {
        if (src[pIdx] === '(') pDepth++;
        else if (src[pIdx] === ')') {
          pDepth--;
          if (pDepth === 0) break;
        }
      }
      let idx = src.indexOf('{', pIdx);
      let depth = 0;
      let inStr = null;
      let escaped = false;
      for (; idx < src.length; idx++) {
        const ch = src[idx];
        if (inStr) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === inStr) inStr = null;
          continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
          inStr = ch;
          continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) return src.slice(start, idx + 1);
        }
      }
      assert.fail(`Unclosed function ${fnName}`);
    };

    const syncButtonsCode = extractFn(deliveryJs, 'syncReadyPickupButtonsWithGpsState');
    const requestSyncCode = extractFn(deliveryJs, 'requestLiveGpsSyncForPickup');

    const makeMockButton = ({ disabled = false } = {}) => {
      const classes = new Set(['btn-row-pickup', 'needs-gps-sync']);
      const iconEl = { className: 'fa-solid fa-location-crosshairs' };
      const textEl = { textContent: 'Sync GPS & Take Order' };
      return {
        disabled,
        title: 'Tap to Sync Live GPS & Take Order',
        classList: {
          toggle: (cls, force) => (force ? classes.add(cls) : classes.delete(cls)),
          contains: (cls) => classes.has(cls)
        },
        getAttribute: (attr) => (attr === 'data-ready-title' ? 'One-tap to take order and head to restaurant' : null),
        querySelector: (sel) => (sel === 'i' ? iconEl : (sel === 'span' ? textEl : null)),
        _iconEl: iconEl,
        _textEl: textEl
      };
    };

    const readyBtn = makeMockButton({ disabled: false });
    const inFlightBtn = makeMockButton({ disabled: true });
    const toastLog = [];
    const badgeCalls = [];
    let geoCalls = 0;
    let onSyncedCalled = false;

    const sandbox = {
      activeTab: 'ready',
      riderOrdersList: {
        querySelectorAll: () => [readyBtn, inFlightBtn]
      },
      navigator: {
        geolocation: {
          getCurrentPosition: () => { geoCalls += 1; }
        }
      },
      riderLiveLocation: { lat: 12.72, lng: 77.28, accuracy: 9, hasGps: true, lastUpdated: Date.now() },
      gpsLastFailureReason: 'acquiring',
      pendingNativeResolutionCallback: () => {},
      isManualGpsSyncInFlight: false,
      stopGpsAutoRetryLoop: () => {},
      isRiderGpsSyncedAndFresh: () => true,
      updateGpsStatusBadge: (status, label) => { badgeCalls.push({ status, label }); },
      showToast: (msg, type) => { toastLog.push({ msg, type }); }
    };

    vm.runInNewContext(`${syncButtonsCode}\n${requestSyncCode}`, sandbox);

    // 1. syncReadyPickupButtonsWithGpsState(true) converts stale Sync GPS & Take Order button to Take Order
    sandbox.syncReadyPickupButtonsWithGpsState(true);
    assert.equal(readyBtn.classList.contains('needs-gps-sync'), false);
    assert.equal(readyBtn._iconEl.className, 'fa-solid fa-bolt');
    assert.equal(readyBtn._textEl.textContent, 'Take Order');
    assert.equal(readyBtn.title, 'One-tap to take order and head to restaurant');
    // Disabled button remains untouched while order acceptance is in progress
    assert.equal(inFlightBtn._textEl.textContent, 'Sync GPS & Take Order');

    // 2. requestLiveGpsSyncForPickup short-circuits cleanly when GPS is already synced
    sandbox.requestLiveGpsSyncForPickup(() => { onSyncedCalled = true; });
    assert.equal(onSyncedCalled, true, 'Must execute onSynced immediately when GPS is already synced');
    assert.equal(geoCalls, 0, 'Must not re-request geolocation when GPS is already synced');
    assert.equal(toastLog.length, 0, 'Must not show Requesting live GPS location toast when already synced');
    assert.deepEqual(badgeCalls, [{ status: 'active', label: 'Live GPS (±9m)' }]);

    // 3. Structural invariants: updatePickupGpsGateUI & handlers keep button synced and check cached native fix
    assert.match(deliveryJs, /function updatePickupGpsGateUI\(\)[\s\S]*syncReadyPickupButtonsWithGpsState\(gpsReady\);/);
    assert.match(deliveryJs, /function handleStartDelivery\([\s\S]*consumeNativeCachedLocationSnapshot\(\)/);
    assert.match(deliveryJs, /function executeOneTapOrderAccept\([\s\S]*consumeNativeCachedLocationSnapshot\(\)/);
  });
});
