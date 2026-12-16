import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const deliveryJs = fs.readFileSync(path.join(rootDir, 'delivery.js'), 'utf8');
const buildGradle = fs.readFileSync(path.join(rootDir, 'android', 'app', 'build.gradle'), 'utf8');
const mainActivityJava = fs.readFileSync(
  path.join(rootDir, 'android', 'app', 'src', 'main', 'java', 'com', 'sascrispy', 'portal', 'MainActivity.java'),
  'utf8'
);
const webAppInterfaceJava = fs.readFileSync(
  path.join(rootDir, 'android', 'app', 'src', 'main', 'java', 'com', 'sascrispy', 'portal', 'WebAppInterface.java'),
  'utf8'
);

test('RIDER LIVE GPS TURN-ON PROMPT, ERROR CLASSIFICATION & AUTO-RETRY SUITE', async (t) => {
  await t.test('1. delivery.js classifies GPS off (code 2/3) separately from permission_denied (code 1)', () => {
    assert.match(deliveryJs, /async function classifyGeolocationFailure\(err\)/, 'Must define classifyGeolocationFailure');
    assert.match(deliveryJs, /if \(code === 2 \|\| code === 3\) \{\s*return 'gps_off';\s*\}/, 'Code 2 and 3 must map to gps_off');
    assert.match(deliveryJs, /navigator\.permissions\.query\(\{ name: 'geolocation' \}\)/, 'Must query Permissions API before blaming permission_denied');
  });

  await t.test('2. requestLiveGpsSyncForPickup uses maximumAge: 0 and prompts to turn on GPS instead of unconditional Permission Blocked', () => {
    assert.match(deliveryJs, /function requestLiveGpsSyncForPickup\(onSynced, options = \{\}\)/, 'requestLiveGpsSyncForPickup must support options');
    assert.match(deliveryJs, /maximumAge:\s*0/, 'Explicit GPS sync tap must use maximumAge: 0 to force OS location prompt');
    assert.match(deliveryJs, /Device GPS is OFF: Please turn on Location/, 'Must toast clear Device GPS is OFF message when location switch is off');
    assert.match(deliveryJs, /Turn On Device GPS/, 'Pickup GPS gate button must prompt to Turn On Device GPS when GPS is off');
  });

  await t.test('3. Auto-retry loop polls every 3s while GPS is off and stops automatically once GPS locks', () => {
    assert.match(deliveryJs, /function startGpsAutoRetryLoop\(\)/, 'Must define startGpsAutoRetryLoop');
    assert.match(deliveryJs, /function stopGpsAutoRetryLoop\(\)/, 'Must define stopGpsAutoRetryLoop');
    assert.match(deliveryJs, /window\.__onNativeGpsEnabled = \(\) =>/, 'Must register window.__onNativeGpsEnabled callback for native APK resolution');
  });

  await t.test('4. Top #rider-gps-pill click triggers requestLiveGpsSyncForPickup when GPS is not yet synced', () => {
    assert.match(
      deliveryJs,
      /riderGpsPill\.onclick = \(\) => \{\s*if \(riderLiveLocation\.hasGps && isRiderGpsSyncedAndFresh\(\)\)/,
      'riderGpsPill click must verify hasGps before showing coordinates toast'
    );
  });

  await t.test('5. Android native wrapper wires Google Play Services LocationSettingsRequest & JS bridge', () => {
    assert.match(buildGradle, /com\.google\.android\.gms:play-services-location:21\.2\.0/, 'build.gradle must include play-services-location');
    assert.match(mainActivityJava, /LocationSettingsRequest/, 'MainActivity must build LocationSettingsRequest');
    assert.match(mainActivityJava, /startResolutionForResult\(MainActivity\.this, GPS_ENABLE_REQUEST_CODE\)/, 'MainActivity must launch system resolution dialog for GPS');
    assert.match(mainActivityJava, /window\.__onNativeGpsEnabled/, 'MainActivity must notify WebView when GPS is enabled');
    assert.match(webAppInterfaceJava, /public void requestEnableGps\(\)/, 'WebAppInterface must expose requestEnableGps()');
    assert.match(webAppInterfaceJava, /public boolean isLocationEnabled\(\)/, 'WebAppInterface must expose isLocationEnabled()');
    assert.match(webAppInterfaceJava, /public boolean hasLocationPermission\(\)/, 'WebAppInterface must expose hasLocationPermission()');
  });

  await t.test('6. Rider Re-Sync refreshes the APK first and then syncs with live GPS', () => {
    assert.match(deliveryJs, /function triggerRiderApkRefreshAndGpsSync\(\)/, 'delivery.js must define triggerRiderApkRefreshAndGpsSync');
    assert.match(deliveryJs, /function checkAndHandlePendingGpsResync\(\)/, 'delivery.js must define checkAndHandlePendingGpsResync');
    assert.match(deliveryJs, /localStorage\.setItem\('quickbite_pending_gps_resync'/, 'Must persist pending GPS re-sync flag across APK refresh');
    assert.match(deliveryJs, /btnSyncLiveGps\.addEventListener\('click',\s*\(\)\s*=>\s*\{\s*triggerRiderApkRefreshAndGpsSync\(\);/, 'Clicking sync button must trigger APK refresh before GPS sync');
    assert.match(mainActivityJava, /public void reloadPortalWebView\(\)/, 'MainActivity must expose reloadPortalWebView');
    assert.match(webAppInterfaceJava, /public void reloadApp\(\)/, 'WebAppInterface must expose reloadApp JavascriptInterface');
  });

  await t.test('7. Native Location ON + timeout/signal failure classifies as acquiring instead of false Device GPS is OFF', () => {
    assert.match(
      deliveryJs,
      /window\.AndroidNative\.hasLocationPermission\(\)\s*&&[\s\S]*window\.AndroidNative\.isLocationEnabled\(\)\s*\)\s*\{\s*return 'acquiring';/s,
      'Must classify timeout/unavailable as acquiring when native permission and location are both ON'
    );
    assert.match(
      deliveryJs,
      /else if \(reason === 'acquiring'\)\s*\{[\s\S]*updateGpsStatusBadge\('inactive',\s*'📍 Acquiring GPS\.\.\.'\)/s,
      'applyGpsFailureState must display Acquiring GPS instead of GPS Off when reason is acquiring'
    );
    assert.match(
      deliveryJs,
      /else if \(reason === 'acquiring'\)\s*\{[\s\S]*GPS signal weak: Still acquiring lock in background/s,
      'requestLiveGpsSyncForPickup handleFailure must show weak-signal message without triggering native GPS popup'
    );
    assert.match(
      deliveryJs,
      /gpsLastFailureReason === 'acquiring'[\s\S]*Retry GPS/s,
      'updatePickupGpsGateUI must display Retry GPS state when acquiring'
    );
  });

  await t.test('8. Retry loop uses non-destructive 10s interval, in-flight guards, and preserves active watchPosition', () => {
    assert.match(
      deliveryJs,
      /function startGpsAutoRetryLoop\(\)[\s\S]*if \(isGpsProbeInFlight \|\| isManualGpsSyncInFlight\) return;\s*initRiderLiveGeolocation\(true\);\s*\}, 10000\);/s,
      'startGpsAutoRetryLoop must guard against in-flight requests and use >= 10s interval'
    );
    assert.match(
      deliveryJs,
      /function ensureRiderGpsWatch\(\)\s*\{[\s\S]*if \(activeGpsWatchId !== null && !shouldRestartGpsWatch\) return;/s,
      'ensureRiderGpsWatch must keep active watchPosition alive across retries instead of aborting every tick'
    );
    assert.match(
      deliveryJs,
      /if \(isGpsProbeInFlight\)\s*\{\s*return;\s*\}/s,
      'initRiderLiveGeolocation must guard against overlapping probes'
    );
  });

  await t.test('9. Initial coarse fixes up to 500m unlock GPS cleanly while handleGpsPosition still guards >150m map broadcasts', () => {
    assert.match(
      deliveryJs,
      /function acceptPositionFix\(pos\)[\s\S]*if \(!riderLiveLocation\.hasGps && accuracy <= 500\)/s,
      'acceptPositionFix must accept initial coarse fix up to 500m when GPS is not yet synced'
    );
    assert.match(
      deliveryJs,
      /if \(pos\.coords && pos\.coords\.accuracy && pos\.coords\.accuracy > 150\)\s*\{\s*\/\/[^\n]*\s*return;\s*\}/s,
      'handleGpsPosition must preserve >150m accuracy filter for tracker map stability'
    );
  });

  await t.test('10. Boot resync, manual sync, and __onNativeGpsEnabled deduplicate concurrent calls and clear failed callbacks', () => {
    assert.match(
      deliveryJs,
      /if \(!checkAndHandlePendingGpsResync\(\)\)\s*\{\s*initRiderLiveGeolocation\(true\);\s*\}/s,
      'Boot/login flows must avoid running initRiderLiveGeolocation concurrently when checkAndHandlePendingGpsResync schedules sync'
    );
    assert.match(
      deliveryJs,
      /if \(isManualGpsSyncInFlight\)\s*\{\s*return;\s*\}\s*isManualGpsSyncInFlight = true;\s*stopGpsAutoRetryLoop\(\);/s,
      'requestLiveGpsSyncForPickup must deduplicate in-flight manual syncs and pause auto-retry loop'
    );
    assert.match(
      deliveryJs,
      /const handleFailure = async \(err\) => \{\s*isManualGpsSyncInFlight = false;\s*pendingGpsSyncCallback = null;/s,
      'requestLiveGpsSyncForPickup handleFailure must reset in-flight flag and clear stale pendingGpsSyncCallback'
    );
    assert.match(
      deliveryJs,
      /window\.__onNativeGpsEnabled = \(\) => \{[\s\S]*if \(isManualGpsSyncInFlight \|\| isGpsProbeInFlight\)\s*\{\s*return;\s*\}/s,
      '__onNativeGpsEnabled must ignore redundant invocations while sync or probe is active or GPS is already fresh'
    );
  });

  await t.test('11. Edge-case guards: native OK resumes deferred claim, watch ignores mid-flight timeouts, Re-Sync clears stale cache, and coarse browser fixes classify as acquiring', () => {
    assert.match(
      deliveryJs,
      /if \(!pendingGpsSyncCallback && pendingNativeResolutionCallback\)[\s\S]*pendingNativeResolutionCallback = \{ fn: onSynced, expiresAt: Date\.now\(\) \+ 20000 \};/s,
      'Must preserve deferred order callback only when native GPS dialog was triggered for gps_off'
    );
    assert.match(
      deliveryJs,
      /function ensureRiderGpsWatch\(\)[\s\S]*if \(isManualGpsSyncInFlight \|\| isGpsProbeInFlight\)\s*\{\s*return;\s*\}/s,
      'ensureRiderGpsWatch error handler must not overwrite UI or restart loop while manual sync or probe is in flight'
    );
    assert.match(
      deliveryJs,
      /if \(hasPending\) \{\s*\/\/[^\n]*\s*riderLiveLocation\.hasGps = false;\s*riderLiveLocation\.lastUpdated = 0;/s,
      'checkAndHandlePendingGpsResync must clear restored cache flags so failed explicit Re-Sync cannot masquerade as synced'
    );
    assert.match(
      deliveryJs,
      /if \(!acceptPositionFix\(pos\)\)\s*\{\s*\/\/[^\n]*\s*applyGpsFailureState\('acquiring'\);\s*\}/s,
      'Coarse >1000m fallback fixes must classify as acquiring instead of gps_off in browser/PWA'
    );
  });

  await t.test('12. Persistent auto-pair: Android FusedLocation streaming, PROVIDERS_CHANGED BroadcastReceiver, indoor stability & Play Store auto-update', () => {
    // 1. MainActivity streams FusedLocationProviderClient in foreground & tracks OS Location toggle in real time
    assert.match(mainActivityJava, /LocationManager\.PROVIDERS_CHANGED_ACTION/, 'MainActivity must subscribe to LocationManager.PROVIDERS_CHANGED_ACTION');
    assert.match(mainActivityJava, /Context\.RECEIVER_NOT_EXPORTED/, 'Android 13+ BroadcastReceiver must specify RECEIVER_NOT_EXPORTED');
    assert.match(mainActivityJava, /startRiderFusedLocationUpdates\s*\(/, 'MainActivity must start continuous FusedLocation updates');
    assert.match(mainActivityJava, /stopRiderFusedLocationUpdates\s*\(/, 'MainActivity must pause FusedLocation updates in onPause / off-duty');
    assert.match(mainActivityJava, /window\.__onNativeLocationFix/, 'MainActivity must dispatch FusedLocation fixes into WebView');
    assert.match(mainActivityJava, /window\.__onNativeGpsDisabled/, 'MainActivity must immediately notify WebView when Location toggle turns OFF');
    assert.match(mainActivityJava, /triggerPlayStoreUpdateCheck\s*\(/, 'MainActivity must expose Play Store update trigger');
    assert.match(mainActivityJava, /AppUpdateType\.FLEXIBLE/, 'MainActivity must support FLEXIBLE Play update fallback');

    // 2. WebAppInterface exposes native FusedLocation snapshot/trigger, version helpers & Play update trigger cleanly
    assert.match(webAppInterfaceJava, /@JavascriptInterface\s+public\s+String\s+getLastNativeLocationJson\(\)/);
    assert.match(webAppInterfaceJava, /@JavascriptInterface\s+public\s+void\s+requestNativeLocationFix\(\)/);
    assert.match(webAppInterfaceJava, /@JavascriptInterface\s+public\s+int\s+getAppVersionCode\(\)/);
    assert.match(webAppInterfaceJava, /@JavascriptInterface\s+public\s+String\s+getAppVersionName\(\)/);
    assert.match(webAppInterfaceJava, /@JavascriptInterface\s+public\s+void\s+checkPlayStoreUpdate\(\)/);

    // 3. delivery.js auto-pairs on permission/toggle changes, stays paired indoors (<=1000m) and disconnects cleanly when Location turns OFF
    assert.match(deliveryJs, /window\.__onNativeLocationFix\s*=/);
    assert.match(deliveryJs, /window\.__onNativeGpsDisabled\s*=/);
    assert.match(deliveryJs, /window\.__onNativePermissionResult\s*=/);
    assert.match(deliveryJs, /function\s+initBrowserGeoPermissionWatcher\(\)/);
    assert.match(deliveryJs, /function\s+startNativeOsLocationMonitor\(\)/);
    assert.match(deliveryJs, /function\s+isNativeOsLocationReady\(\)/);
    assert.match(deliveryJs, /accuracy\s*<=\s*1000\s*&&\s*\(isNativeOsLocationReady\(\)/);
    assert.match(deliveryJs, /window\.AndroidNative\.checkPlayStoreUpdate\(\)/);

    // 4. build.gradle bumps rider versionCode to 21 (1.2.9) so existing Play Store installs auto-update cleanly
    assert.match(buildGradle, /applicationId "com\.foodbliz\.rider"[\s\S]*versionCode 21[\s\S]*versionName "1\.2\.9"/);
  });
});
