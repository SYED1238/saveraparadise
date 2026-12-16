import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function setupStorageMocks() {
  const store = new Map();
  const sessStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.get(String(k)) ?? null,
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(String(k)),
    clear: () => store.clear()
  };
  globalThis.sessionStorage = {
    getItem: (k) => sessStore.get(String(k)) ?? null,
    setItem: (k, v) => sessStore.set(String(k), String(v)),
    removeItem: (k) => sessStore.delete(String(k)),
    clear: () => sessStore.clear()
  };
}

function createOrderActionHarnesses() {
  const mockEnv = {
    SESSION_SECRET: 'test-session-secret-32-chars-minimum-len',
    NODE_ENV: 'test',
    ENVIRONMENT: 'test',
    KITCHEN_POLL_SECRET: 'test-kitchen-poll-secret-123456'
  };
  return mockEnv;
}

test('No Auto-Release & 5-Min x 5-Wave Kitchen/Rider Reminder Suite', async (t) => {
  await t.test('1. Dual-API order-action runtime: no 15m auto-release or takeover; stamps ready_at & last_released_at', async () => {
    const { onRequest: cfOrderAction } = await import('../functions/api/order-action.js');
    const apiOrderActionMod = await import('../api/order-action.js');
    const apiOrderAction = apiOrderActionMod.default || apiOrderActionMod;
    const { createAdminToken: cfCreateToken } = await import('../functions/api/_auth.js');
    const { createAdminToken: apiCreateToken } = await import('../api/_auth.js');

    const mockEnv = createOrderActionHarnesses();
    const prevSecret = process.env.SESSION_SECRET;
    const prevPollSecret = process.env.KITCHEN_POLL_SECRET;
    process.env.SESSION_SECRET = mockEnv.SESSION_SECRET;
    process.env.KITCHEN_POLL_SECRET = mockEnv.KITCHEN_POLL_SECRET;

    try {
      const cfAdminToken = cfCreateToken(undefined, 'admin', mockEnv);
      const apiAdminToken = apiCreateToken(undefined, 'admin');
      const cfRider1Token = cfCreateToken(undefined, 'rider', mockEnv, { riderPin: '4422' });
      const apiRider1Token = apiCreateToken(undefined, 'rider', { riderPin: '4422' });
      const cfRider2Token = cfCreateToken(undefined, 'rider', mockEnv, { riderPin: '5566' });
      const apiRider2Token = apiCreateToken(undefined, 'rider', { riderPin: '5566' });

      const postNode = async (token, payload) => {
        const resState = { statusCode: 200, body: null };
        const headers = { origin: 'https://saveraparadise.com' };
        if (token) headers.authorization = `Bearer ${token}`;
        const req = { method: 'POST', headers, body: payload };
        const res = {
          setHeader: () => {},
          status: (c) => { resState.statusCode = c; return res; },
          json: (b) => { resState.body = b; return res; },
          end: () => res
        };
        await apiOrderAction(req, res);
        return resState;
      };

      const pollNode = async (token) => {
        const resState = { statusCode: 200, body: null };
        const headers = { origin: 'https://saveraparadise.com' };
        if (token) headers.authorization = `Bearer ${token}`;
        const req = { method: 'GET', url: '/api/order-action?action=kitchen_poll', query: { action: 'kitchen_poll' }, headers };
        const res = {
          setHeader: () => {},
          status: (c) => { resState.statusCode = c; return res; },
          json: (b) => { resState.body = b; return res; },
          end: () => res
        };
        await apiOrderAction(req, res);
        return resState;
      };

      const postCf = async (token, payload) => {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const req = new Request('https://saveraparadise.com/api/order-action', {
          method: 'POST',
          headers,
          body: JSON.stringify(payload)
        });
        const resp = await cfOrderAction({ request: req, env: mockEnv });
        return { statusCode: resp.status, body: await resp.json() };
      };

      const pollCf = async (token) => {
        const headers = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        const req = new Request('https://saveraparadise.com/api/order-action?action=kitchen_poll', {
          method: 'GET',
          headers
        });
        const resp = await cfOrderAction({ request: req, env: mockEnv });
        return { statusCode: resp.status, body: await resp.json() };
      };

      const orderId = `#ORD-NORELEASE-${Date.now()}`;
      const baseOrder = {
        id: orderId,
        customer_name: 'Aarav',
        customer_phone: '9876543210',
        delivery_address: 'MG Road, Ramanagara',
        total: '₹320',
        status: 'cooking',
        created_at: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
        pickup_code: '7123',
        order_scope: 'main_only',
        address_details: { deliveryType: 'Delivery', address: 'MG Road, Ramanagara' }
      };

      // 1. Kitchen marks order ready_for_pickup -> stamps address_details.readyAt
      const [nodeReady, cfReady] = await Promise.all([
        postNode(apiAdminToken, { action: 'update_status', orderId, status: 'ready_for_pickup', callerRole: 'admin', simulateOrders: [structuredClone(baseOrder)] }),
        postCf(cfAdminToken, { action: 'update_status', orderId, status: 'ready_for_pickup', callerRole: 'admin', simulateOrders: [structuredClone(baseOrder)] })
      ]);
      assert.equal(nodeReady.statusCode, 200);
      assert.equal(cfReady.statusCode, 200);
      assert.ok(Number(nodeReady.body.order?.address_details?.readyAt) > 0, 'Node must stamp address_details.readyAt on ready_for_pickup');
      assert.ok(Number(cfReady.body.order?.address_details?.readyAt) > 0, 'CF must stamp address_details.readyAt on ready_for_pickup');

      // 2. kitchen_poll exposes ready_at when authenticated
      const readyNodeOrder = structuredClone(nodeReady.body.order);
      const readyCfOrder = structuredClone(cfReady.body.order);
      const [nodePollReady, cfPollReady] = await Promise.all([
        postNode(apiAdminToken, { action: 'kitchen_poll', simulateOrders: [readyNodeOrder] }),
        postCf(cfAdminToken, { action: 'kitchen_poll', simulateOrders: [readyCfOrder] })
      ]);
      const nodeRowReady = nodePollReady.body.find(o => o.id === orderId);
      const cfRowReady = cfPollReady.body.find(o => o.id === orderId);
      assert.ok(nodeRowReady && Number(nodeRowReady.ready_at) > 0, 'Node kitchen_poll must expose ready_at');
      assert.ok(cfRowReady && Number(cfRowReady.ready_at) > 0, 'CF kitchen_poll must expose ready_at');

      // 3. Rider 1 claims order with an aged timestamp (>20 mins ago), verifying NO 15-min takeover or auto-release
      const oldAssignedAt = Date.now() - (22 * 60 * 1000);
      const agedAssignedNode = {
        ...structuredClone(readyNodeOrder),
        assigned_rider_pin: '4422',
        assigned_rider_name: 'Rider One',
        rider_assigned_at: oldAssignedAt,
        address_details: {
          ...readyNodeOrder.address_details,
          riderPickupStage: 'going_to_restaurant',
          riderAssignedAt: oldAssignedAt
        }
      };
      const agedAssignedCf = structuredClone(agedAssignedNode);

      // kitchen_poll must NEVER auto-release Rider 1 even after 22 mins
      const [nodePollAfterWait, cfPollAfterWait] = await Promise.all([
        postNode(apiAdminToken, { action: 'kitchen_poll', simulateOrders: [structuredClone(agedAssignedNode)] }),
        postCf(cfAdminToken, { action: 'kitchen_poll', simulateOrders: [structuredClone(agedAssignedCf)] })
      ]);
      assert.equal(nodePollAfterWait.body.find(o => o.id === orderId)?.assigned_rider_pin, 'ASSIGNED', 'Node kitchen_poll must keep rider assigned after 22 mins');
      assert.equal(cfPollAfterWait.body.find(o => o.id === orderId)?.assigned_rider_pin, 'ASSIGNED', 'CF kitchen_poll must keep rider assigned after 22 mins');

      // Rider 2 cannot hijack even after 22 mins (strictly 409 until Kitchen releases)
      const [nodeTakeover, cfTakeover] = await Promise.all([
        postNode(apiRider2Token, { action: 'assign_order', orderId, riderPin: '5566', riderName: 'Rider Two', simulateOrders: [structuredClone(agedAssignedNode)] }),
        postCf(cfRider2Token, { action: 'assign_order', orderId, riderPin: '5566', riderName: 'Rider Two', simulateOrders: [structuredClone(agedAssignedCf)] })
      ]);
      assert.equal(nodeTakeover.statusCode, 409, 'Node assign_order must reject takeover after 15+ mins');
      assert.equal(cfTakeover.statusCode, 409, 'CF assign_order must reject takeover after 15+ mins');

      // 4. Kitchen explicitly presses Release Rider -> clears assignment and stamps last_released_at
      const [nodeRelease, cfRelease] = await Promise.all([
        postNode(apiAdminToken, { action: 'release_rider', orderId, reason: 'No-show at counter', simulateOrders: [structuredClone(agedAssignedNode)] }),
        postCf(cfAdminToken, { action: 'release_rider', orderId, reason: 'No-show at counter', simulateOrders: [structuredClone(agedAssignedCf)] })
      ]);
      assert.equal(nodeRelease.statusCode, 200);
      assert.equal(cfRelease.statusCode, 200);
      assert.equal(nodeRelease.body.order.assigned_rider_pin, null);
      assert.equal(cfRelease.body.order.assigned_rider_pin, null);
      assert.ok(Number(nodeRelease.body.order.address_details?.lastReleasedAt) > 0, 'Node release_rider must stamp lastReleasedAt');
      assert.ok(Number(cfRelease.body.order.address_details?.lastReleasedAt) > 0, 'CF release_rider must stamp lastReleasedAt');
      assert.ok(Number(nodeRelease.body.order.address_details?.readyAt) > 0, 'Node release_rider must preserve readyAt');

      const [nodePollAfterRelease, cfPollAfterRelease] = await Promise.all([
        postNode(apiAdminToken, { action: 'kitchen_poll', simulateOrders: [structuredClone(nodeRelease.body.order)] }),
        postCf(cfAdminToken, { action: 'kitchen_poll', simulateOrders: [structuredClone(cfRelease.body.order)] })
      ]);
      assert.ok(Number(nodePollAfterRelease.body.find(o => o.id === orderId)?.last_released_at) > 0, 'Node kitchen_poll must expose last_released_at');
      assert.ok(Number(cfPollAfterRelease.body.find(o => o.id === orderId)?.last_released_at) > 0, 'CF kitchen_poll must expose last_released_at');

      // 5. After Kitchen release, Rider 2 can now claim immediately
      const [nodeRider2Claim, cfRider2Claim] = await Promise.all([
        postNode(apiRider2Token, { action: 'assign_order', orderId, riderPin: '5566', riderName: 'Rider Two', simulateOrders: [structuredClone(nodeRelease.body.order)] }),
        postCf(cfRider2Token, { action: 'assign_order', orderId, riderPin: '5566', riderName: 'Rider Two', simulateOrders: [structuredClone(cfRelease.body.order)] })
      ]);
      assert.equal(nodeRider2Claim.statusCode, 200);
      assert.equal(cfRider2Claim.statusCode, 200);
      assert.equal(nodeRider2Claim.body.order.assigned_rider_pin, '5566');
      assert.equal(cfRider2Claim.body.order.assigned_rider_pin, '5566');
    } finally {
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
      if (prevPollSecret === undefined) delete process.env.KITCHEN_POLL_SECRET;
      else process.env.KITCHEN_POLL_SECRET = prevPollSecret;
    }
  });

  await t.test('2. dataService preserves readyAt and lastReleasedAt across status updates, release, and sync merges', async () => {
    setupStorageMocks();
    const { dataService } = await import('../dataService.js');
    const origPortal = dataService.portalType;

    try {
      dataService.portalType = 'admin';
      const now = Date.now();
      const readyOrder = {
        id: '#DS-READY-1',
        status: 'cooking',
        createdAt: now - 10 * 60 * 1000,
        items: [],
        addressDetails: { deliveryType: 'Delivery' }
      };
      dataService.saveOrders([readyOrder], { silent: true });

      const updated = dataService.updateOrderStatus('#DS-READY-1', 'ready_for_pickup');
      assert.ok(Number(updated.readyAt) >= now, 'updateOrderStatus(ready_for_pickup) must set order.readyAt');
      assert.ok(Number(updated.addressDetails?.readyAt) >= now, 'updateOrderStatus(ready_for_pickup) must persist addressDetails.readyAt');

      const dsSrc = fs.readFileSync(path.join(ROOT, 'dataService.js'), 'utf8');
      assert.match(dsSrc, /readyAt:\s*\(remote\.ready_at\s*\?/);
      assert.match(dsSrc, /lastReleasedAt:\s*\(remote\.last_released_at\s*\?/);
      assert.match(dsSrc, /safeAllowedProps\s*=\s*\[[^\]]*'readyAt',\s*'lastReleasedAt'/);
      assert.match(dsSrc, /releaseRiderFromOrder[\s\S]*lastReleasedAt\s*=\s*releaseTs/);
      assert.match(dsSrc, /\(local\.readyAt \|\| null\) !== \(mergedOrder\.readyAt \|\| null\)/);
      assert.match(dsSrc, /\(local\.lastReleasedAt \|\| null\) !== \(mergedOrder\.lastReleasedAt \|\| null\)/);
      assert.match(dsSrc, /Mixed-corner lobby reconciliation[\s\S]*order\.readyAt\s*=\s*null;/);
    } finally {
      dataService.portalType = origPortal;
    }
  });

  await t.test('3. Kitchen UI & admin.js: 5-min x 5-wave 10-sec reminder alarm & no-rider banner without breaking active sirens', () => {
    const adminHtml = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
    const adminCss = fs.readFileSync(path.join(ROOT, 'admin.css'), 'utf8');
    const adminVibeCss = fs.readFileSync(path.join(ROOT, 'admin-vibe.css'), 'utf8');
    const adminJs = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');

    assert.match(adminHtml, /id="no-rider-alert-banner"/);
    assert.match(adminHtml, /id="btn-no-rider-stop-alarm"/);
    assert.match(adminCss, /\.no-rider-alert-banner/);
    assert.match(adminCss, /#no-rider-alert-banner,\s*\r?\n\s*#admin-cod-disabled-banner/);
    assert.match(adminVibeCss, /data-kitchen-theme="dim-black"\][\s\S]*\.no-rider-alert-banner/);

    assert.match(adminJs, /NO_RIDER_REMINDER_INTERVAL_MS\s*=\s*5\s*\*\s*60\s*\*\s*1000/);
    assert.match(adminJs, /NO_RIDER_MAX_WAVES\s*=\s*5/);
    assert.match(adminJs, /KITCHEN_NO_RIDER_ALARM_DURATION_MS\s*=\s*10\s*\*\s*1000/);
    assert.match(adminJs, /function checkReadyNoRiderOrders\(\)/);
    assert.match(adminJs, /function startKitchenNoRiderTenSecondAlarm\(\)/);
    assert.match(adminJs, /startKitchenNoRiderTenSecondAlarm[\s\S]*if\s*\(isKitchenAlarmRinging\)\s*return;/);
    assert.match(adminJs, /stopKitchenNoRiderAlarm[\s\S]*if\s*\(isKitchenAlarmRinging\)\s*return;/);
    assert.match(adminJs, /stopKitchenNoRiderAlarm[\s\S]*silenceAlarmWithoutAck/);
    assert.match(adminJs, /window\.AndroidNative\.startTimedAlarm\(KITCHEN_NO_RIDER_ALARM_DURATION_MS\)/);
    assert.match(adminJs, /checkOverduePendingOrders[\s\S]*checkReadyNoRiderOrders\(\)/);
  });

  await t.test('4. Rider delivery.js: 5-min x 5-wave re-ring respects on-duty, active limit, and drop cooldown', () => {
    const deliveryJs = fs.readFileSync(path.join(ROOT, 'delivery.js'), 'utf8');

    assert.match(deliveryJs, /RIDER_NO_RIDER_INTERVAL_MS\s*=\s*5\s*\*\s*60\s*\*\s*1000/);
    assert.match(deliveryJs, /RIDER_NO_RIDER_MAX_WAVES\s*=\s*5/);
    assert.match(deliveryJs, /function checkRiderNoRiderReRingWaves\(\)/);
    assert.match(deliveryJs, /function stopRiderNoRiderReRingLoop\(\)/);
    assert.match(deliveryJs, /function startRiderNoRiderReRingLoop\(\)/);
    assert.match(deliveryJs, /pauseRiderBreakActivity\(\)[\s\S]*stopRiderNoRiderReRingLoop\(\)/);
    assert.match(deliveryJs, /resumeRiderDutyActivity\(\)[\s\S]*startRiderNoRiderReRingLoop\(\)/);

    const waveFnStart = deliveryJs.indexOf('function checkRiderNoRiderReRingWaves()');
    assert.ok(waveFnStart !== -1, 'checkRiderNoRiderReRingWaves must be declared');
    const waveFnBlock = deliveryJs.slice(waveFnStart, waveFnStart + 3600);
    assert.match(waveFnBlock, /if\s*\(!isStaffSessionActive\('rider'\)\s*\|\|\s*!isDutyOn\s*\|\|\s*isRiderBreakSilenceActive\(\)\)\s*return;/);
    assert.match(waveFnBlock, /if\s*\(getRiderCurrentActiveOrder\(o\.id\)\)\s*continue;/);
    assert.match(waveFnBlock, /if\s*\(isRiderInDropCooldown\(o,\s*myPin,\s*now\)\)\s*continue;/);
    assert.match(waveFnBlock, /clearRiderStatusAlerted\(o\.id,\s*'ready_for_pickup'\)/);
    assert.match(waveFnBlock, /clearOrderAlarmAck/);
    assert.match(waveFnBlock, /startRiderAlarm\(o\)/);
    assert.match(waveFnBlock, /🔔 Reminder \(\$\{wave\}\/\$\{RIDER_NO_RIDER_MAX_WAVES\}\)/);
    assert.match(waveFnBlock, /triggeredWaveAlert\s*=\s*true/);
  });

  await t.test('5. Play Store Android Native (OrderMonitorService & WebAppInterface): 10s kitchen reminder & 5-wave rider re-ring', () => {
    const omsJava = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/sascrispy/portal/OrderMonitorService.java'), 'utf8');
    const bridgeJava = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/sascrispy/portal/WebAppInterface.java'), 'utf8');

    // WebAppInterface security & bridge methods
    assert.match(bridgeJava, /"kitchen_no_rider_reminder"\.equals\(soundType\)/);
    for (const methodName of ['startTimedAlarm', 'clearOrderAlarmAck', 'isNoRiderWaveAlerted', 'markNoRiderWaveAlerted']) {
      const idx = bridgeJava.indexOf(`public `);
      assert.ok(idx !== -1 && bridgeJava.includes(methodName), `WebAppInterface must expose ${methodName}`);
      const mIdx = bridgeJava.indexOf(methodName);
      const snippet = bridgeJava.slice(mIdx, mIdx + 240);
      assert.match(snippet, /if\s*\(!isCurrentOriginTrusted\(\)\)/, `WebAppInterface.${methodName} must verify isCurrentOriginTrusted()`);
    }

    // OrderMonitorService background waves + 10s native timed alarm
    assert.match(omsJava, /ACTION_DISMISS_REMINDER\s*=\s*"com\.sascrispy\.portal\.ACTION_DISMISS_REMINDER"/);
    assert.match(omsJava, /ACTION_DISMISS_REMINDER\.equals\(intent\.getAction\(\)\)[\s\S]*if\s*\(activeRingingOrderIds\.isEmpty\(\)\)\s*\{\s*stopNativeAlarm\(false\);/);
    assert.match(omsJava, /activeNoRiderNotifOrders\.remove\(/);
    assert.match(omsJava, /NO_RIDER_REMINDER_INTERVAL_MS\s*=\s*5\s*\*\s*60\s*\*\s*1000L/);
    assert.match(omsJava, /NO_RIDER_MAX_WAVES\s*=\s*5/);
    assert.match(omsJava, /KITCHEN_NO_RIDER_ALARM_DURATION_MS\s*=\s*10\s*\*\s*1000L/);
    assert.match(omsJava, /public static void startTimedNativeAlarm\(long durationMs\)/);
    assert.match(omsJava, /startTimedNativeAlarm[\s\S]*if\s*\(!activeRingingOrderIds\.isEmpty\(\)\s*&&\s*isAlarmAudioActive\(\)\)\s*\{\s*return;\s*\}/);
    assert.match(omsJava, /private void fireKitchenNoRiderReminder\(/);
    assert.match(omsJava, /startTimedNativeAlarm\(KITCHEN_NO_RIDER_ALARM_DURATION_MS\)/);
    assert.match(omsJava, /"no_rider_waves"/);
    assert.match(omsJava, /ALARM_AUTO_STOP_MS\s*=\s*3\s*\*\s*60\s*\*\s*1000L/);
    assert.match(omsJava, /alarmTimeoutRunnable\s*=\s*OrderMonitorService::stopNativeAlarm;/);
    assert.match(omsJava, /🔔 Reminder \(" \+ wave \+ "\/" \+ NO_RIDER_MAX_WAVES \+ "\)/);
  });

  await t.test('6. Postgres Migration 34 & Rollback 34 enforce no auto-takeover', () => {
    const mig34 = fs.readFileSync(path.join(ROOT, 'supabase_migration_34_no_auto_release_rider.sql'), 'utf8');
    const rb34 = fs.readFileSync(path.join(ROOT, 'supabase_rollback_34_no_auto_release_rider.sql'), 'utf8');
    assert.match(mig34, /CREATE OR REPLACE FUNCTION public\.rider_assign_or_claim_order/);
    assert.doesNotMatch(mig34, /900000/);
    assert.match(rb34, /CREATE OR REPLACE FUNCTION public\.rider_assign_or_claim_order/);
    assert.match(rb34, /900000/);
  });
});
