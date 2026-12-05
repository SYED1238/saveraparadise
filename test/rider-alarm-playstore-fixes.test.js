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

test('Play Store Rider Alarm & Alert Reliability Fixes', async (t) => {
  const omsJava = fs.readFileSync(
    path.join(ROOT, 'android/app/src/main/java/com/sascrispy/portal/OrderMonitorService.java'),
    'utf8'
  );
  const webAppJava = fs.readFileSync(
    path.join(ROOT, 'android/app/src/main/java/com/sascrispy/portal/WebAppInterface.java'),
    'utf8'
  );
  const mainJava = fs.readFileSync(
    path.join(ROOT, 'android/app/src/main/java/com/sascrispy/portal/MainActivity.java'),
    'utf8'
  );
  const deliveryJs = fs.readFileSync(path.join(ROOT, 'delivery.js'), 'utf8');
  const deliveryHtml = fs.readFileSync(path.join(ROOT, 'delivery.html'), 'utf8');

  await t.test('1. OrderMonitorService decouples isAlarmRinging from vibrator and validates AudioTrack synchronously with bundled fallback', () => {
    assert.match(omsJava, /public\s+static\s+boolean\s+isAlarmAudioActive\(\)/);
    assert.match(
      omsJava,
      /public\s+static\s+boolean\s+isAlarmRinging\(\)\s*\{\s*return\s+isAlarmAudioActive\(\);\s*\}/,
      'isAlarmRinging must only report true when audio is actively playing so vibration cannot suppress JS fallback'
    );
    assert.match(omsJava, /track\.getState\(\)\s*!=\s*AudioTrack\.STATE_INITIALIZED/);
    assert.match(omsJava, /track\.getPlayState\(\)\s*!=\s*AudioTrack\.PLAYSTATE_PLAYING/);
    assert.match(omsJava, /resolveBestAlarmUsage\(/);
    assert.match(omsJava, /AudioAttributes\.USAGE_MEDIA/);
    assert.match(omsJava, /startBundledRawAlarmFallback\(/);
    assert.match(omsJava, /acquireAlarmWakeLock\(/);
    assert.match(omsJava, /releaseAlarmWakeLock\(/);
    assert.match(
      omsJava,
      /if\s*\(isRiderApp\s*&&\s*!audioStarted\)[\s\S]*?startProceduralSiren\(\)[\s\S]*?startBundledRawAlarmFallback[\s\S]*?audioStarted\s*=\s*true;/
    );
  });

  await t.test('2. OrderMonitorService clears claimed/non-ready IDs for re-pooled orders and does not dump notifiedReadyIds into acknowledgedAlarmIds', () => {
    const ackStart = omsJava.indexOf('public static void acknowledgeAllActiveAlarms()');
    const ackEnd = omsJava.indexOf('public static boolean isOrderAlarmAcknowledged(');
    assert.ok(ackStart !== -1 && ackEnd > ackStart);
    const ackBody = omsJava.slice(ackStart, ackEnd);
    assert.doesNotMatch(
      ackBody,
      /notifiedReadyIds/,
      'acknowledgeAllActiveAlarms must not bulk-dump notifiedReadyIds into acknowledgedAlarmIds'
    );
    assert.match(omsJava, /removeNormalizedOrderIdVariants\(/);
    assert.match(
      omsJava,
      /if\s*\(isRiderApp\s*&&\s*!claimedOrNonReadyIds\.isEmpty\(\)\)[\s\S]*?removeNormalizedOrderIdVariants\(notifiedReadyIds,\s*nonReadyId\)[\s\S]*?removeNormalizedOrderIdVariants\(acknowledgedAlarmIds,\s*nonReadyId\)/
    );
  });

  await t.test('3. WebAppInterface & MainActivity expose silenceAlarmWithoutAck, battery helpers, and permission callbacks', () => {
    assert.match(webAppJava, /@JavascriptInterface\s+public\s+void\s+silenceAlarmWithoutAck\(\)/);
    assert.match(webAppJava, /OrderMonitorService\.stopNativeAlarm\(false\);/);
    assert.match(webAppJava, /@JavascriptInterface\s+public\s+boolean\s+isBatteryOptimizationIgnored\(\)/);
    assert.match(webAppJava, /@JavascriptInterface\s+public\s+void\s+openBatteryOptimizationSettings\(\)/);
    assert.match(mainJava, /requestCode == PERMISSION_REQUEST_CODE \|\| requestCode == 1002/);
    assert.match(mainJava, /window\.__onNativePermissionResult/);
  });

  await t.test('4. delivery.js sets restaurant base URL for Play Store flavor, scans on startup/login/resume, and stops over-muting ready orders', () => {
    assert.match(deliveryJs, /function\s+syncNativeRestaurantBaseUrl\(\)[\s\S]*?AndroidNative\.setRestaurantBaseUrl\(window\.location\.origin\)/);
    assert.match(deliveryJs, /function\s+maybeProactivelyRefreshRiderToken\(\)/);
    assert.match(deliveryJs, /function\s+clearRiderStatusAlerted\(orderId,\s*status\)/);
    assert.match(deliveryJs, /function\s+stopRiderAlarm\(options = \{\}\)/);
    assert.match(deliveryJs, /silenceAlarmWithoutAck\(\)/);
    assert.doesNotMatch(
      deliveryJs,
      /function\s+stopRiderAlarm[\s\S]*?allOrders\.forEach\(o\s*=>/,
      'stopRiderAlarm must not mute unrelated ready_for_pickup orders globally'
    );
    assert.doesNotMatch(
      deliveryJs,
      /function\s+switchRiderTab\(target\)\s*\{[^}]*stopRiderAlarm\(/,
      'Switching tabs must not silently acknowledge ready parcel alarms'
    );
    assert.match(deliveryJs, /const\s+isFreshUnalertedReady\s*=/);
    assert.match(deliveryJs, /checkRiderSession[\s\S]*?scanRiderNewOrders\(\)/);
    assert.match(deliveryJs, /onSuccess:[\s\S]*?scanRiderNewOrders\(\)/);
    assert.match(omsJava, /private\s+static\s+volatile\s+AudioTrack\s+sirenAudioTrack/);
    assert.match(deliveryHtml, /id="rider-alert-health-banner"/);
    assert.match(deliveryHtml, /id="btn-rider-alert-health-fix"/);
    assert.match(deliveryHtml, /id="btn-rider-alert-health-dismiss"/);
    assert.match(deliveryJs, /function\s+updateRiderAlertHealthBanner\(\)/);
    const alertModeDeclIdx = deliveryJs.indexOf('let currentAlertHealthMode = null;');
    const firstApplyDutyIdx = deliveryJs.indexOf('applyRiderDutyUI(isDutyOn);');
    assert.ok(alertModeDeclIdx !== -1 && alertModeDeclIdx < firstApplyDutyIdx, 'currentAlertHealthMode must be declared before applyRiderDutyUI(isDutyOn) to avoid TDZ crash');
    assert.match(deliveryJs, /activeUnclaimedReadySet/);
  });

  await t.test('5. dataService.startLiveHeartbeat refreshes delivery store settings every 5 minutes when cached closed without querying orders', async () => {
    setupStorageMocks();
    const { dataService } = await import('../dataService.js');
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const origPortal = dataService.portalType;
    const origIsAuth = dataService.isStaffAuthorized;
    const origIsOpen = dataService.isStoreOpen;
    const origGetOrders = dataService.getOrders;
    const origSyncOrders = dataService.syncOrdersFromSupabase;
    const origSyncSettings = dataService.syncSettingsFromSupabase;
    const origOnBreak = dataService.isRiderOnBreakIdle;

    let capturedCb = null;
    let orderSyncs = 0;
    let settingSyncs = 0;

    try {
      globalThis.setInterval = (fn) => {
        capturedCb = fn;
        return { unref() {} };
      };
      globalThis.clearInterval = () => {};
      dataService.portalType = 'delivery';
      dataService.isStaffAuthorized = () => true;
      dataService.isRiderOnBreakIdle = () => false;
      dataService.isStoreOpen = () => false;
      dataService.getOrders = () => [];
      dataService._lastClosedDeliverySettingsAt = 0;
      dataService.syncOrdersFromSupabase = async () => { orderSyncs++; return []; };
      dataService.syncSettingsFromSupabase = async () => { settingSyncs++; return {}; };

      dataService.startLiveHeartbeat();
      assert.ok(typeof capturedCb === 'function');

      await capturedCb();
      assert.equal(orderSyncs, 0, 'Closed delivery heartbeat must skip syncOrdersFromSupabase');
      assert.equal(settingSyncs, 1, 'Closed delivery heartbeat must allow throttled settings refresh');

      // Immediate second tick within 5 minutes skips settings refresh too
      await capturedCb();
      assert.equal(settingSyncs, 1, 'Closed delivery settings refresh must be throttled for 5 minutes');
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      dataService.portalType = origPortal;
      dataService.isStaffAuthorized = origIsAuth;
      dataService.isStoreOpen = origIsOpen;
      dataService.getOrders = origGetOrders;
      dataService.syncOrdersFromSupabase = origSyncOrders;
      dataService.syncSettingsFromSupabase = origSyncSettings;
      dataService.isRiderOnBreakIdle = origOnBreak;
      dataService.heartbeatTimer = null;
    }
  });

  await t.test('6. notificationService exports isAudioAutoplayBlocked and tracks suspended AudioContext state', async () => {
    setupStorageMocks();
    const ns = await import('../notificationService.js');
    assert.equal(typeof ns.isAudioAutoplayBlocked, 'function');
    const origWindow = globalThis.window;
    const origAudioCtx = globalThis.AudioContext;
    try {
      globalThis.window = {
        dispatchEvent: () => {},
        AudioContext: class MockSuspendedAudioContext {
          constructor() {
            this.state = 'suspended';
            this.currentTime = 0;
          }
          resume() {
            return Promise.reject(new Error('NotAllowedError: play() failed because user did not interact'));
          }
          createGain() {
            return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
          }
          createOscillator() {
            return { type: 'sine', frequency: { setValueAtTime() {} }, connect() {}, start() {}, stop() {} };
          }
        }
      };
      ns.setSoundEnabled(true);
      ns.playNotificationSound('kitchen_alarm');
      await new Promise(r => setTimeout(r, 20));
      assert.equal(ns.isAudioAutoplayBlocked(), true, 'Rejected suspended AudioContext resume must report blocked');
    } finally {
      globalThis.window = origWindow;
      globalThis.AudioContext = origAudioCtx;
    }
  });
});
