import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function readProjectFile(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

function parseXmlAttributes(tagSource) {
  const attrs = {};
  const attrRegex = /([a-zA-Z0-9_:.-]+)\s*=\s*"([^"]*)"/g;
  let match;
  while ((match = attrRegex.exec(tagSource)) !== null) {
    attrs[match[1]] = match[2];
  }
  return attrs;
}

function extractIntentFilterDataTags(manifestXml, activityName) {
  const activityRegex = new RegExp(
    `<activity[^>]*android:name="${activityName.replace(/\./g, '\\.')}"[^>]*>([\\s\\S]*?)<\\/activity>`
  );
  const activityMatch = manifestXml.match(activityRegex);
  assert.ok(activityMatch, `Activity ${activityName} must exist in AndroidManifest.xml`);

  const autoVerifyFilters = [...activityMatch[1].matchAll(/<intent-filter\b([^>]*)>([\s\S]*?)<\/intent-filter>/g)]
    .filter((m) => /android:autoVerify="true"/.test(m[1]));
  assert.equal(autoVerifyFilters.length, 1, `${activityName} must have exactly one autoVerify="true" intent-filter`);

  const filterBody = autoVerifyFilters[0][2];
  const dataTags = [...filterBody.matchAll(/<data\b([\s\S]*?)\/>/g)].map((m) => parseXmlAttributes(m[1]));
  return { filterBody, dataTags };
}

function matchesAndroidIntentFilterData(dataTags, rawUrl) {
  const parsed = new URL(rawUrl);
  const scheme = parsed.protocol.replace(/:$/, '');
  const host = parsed.hostname;
  const pathname = parsed.pathname;

  return dataTags.some((attrs) => {
    if (attrs['android:scheme'] && attrs['android:scheme'] !== scheme) return false;
    if (attrs['android:host'] && attrs['android:host'] !== host) return false;
    if (attrs['android:pathPrefix']) return pathname.startsWith(attrs['android:pathPrefix']);
    if (attrs['android:path']) return pathname === attrs['android:path'];
    // Host-only <data> without any path restriction matches every path on the host
    return true;
  });
}

describe('Android Customer TWA App Links Path Scoping', () => {
  it('1. SaveraLauncherActivity autoVerify intent-filter restricts saveraparadise.foodbliz.in to / and /index.html only', () => {
    const manifestXml = readProjectFile('android-customer-twa/app/src/main/AndroidManifest.xml');
    const { filterBody, dataTags } = extractIntentFilterDataTags(
      manifestXml,
      'com.saveraparadise.app.SaveraLauncherActivity'
    );

    assert.match(filterBody, /<action\s+android:name="android\.intent\.action\.VIEW"\s*\/>/);
    assert.match(filterBody, /<category\s+android:name="android\.intent\.category\.DEFAULT"\s*\/>/);
    assert.match(filterBody, /<category\s+android:name="android\.intent\.category\.BROWSABLE"\s*\/>/);

    assert.equal(dataTags.length, 2, 'autoVerify filter must declare exactly 2 path-scoped <data> entries');

    for (const attrs of dataTags) {
      assert.equal(attrs['android:scheme'], 'https');
      assert.equal(attrs['android:host'], 'saveraparadise.foodbliz.in');
      assert.equal(attrs['android:pathPrefix'], undefined, 'Must NOT use android:pathPrefix (would hijack /admin, /owner, /delivery, /corner, /api/*)');
      assert.equal(attrs['android:pathPattern'], undefined, 'Must NOT use android:pathPattern');
      assert.equal(attrs['android:pathSuffix'], undefined, 'Must NOT use android:pathSuffix');
      assert.equal(attrs['android:pathAdvancedPattern'], undefined, 'Must NOT use android:pathAdvancedPattern');
      assert.ok(attrs['android:path'], 'Every <data> tag must specify an explicit android:path');
    }

    const declaredPaths = dataTags.map((d) => d['android:path']).sort();
    assert.deepEqual(declaredPaths, ['/', '/index.html']);

    // Ensure no unrestricted host-only <data> tag exists anywhere else in the manifest
    const allManifestDataTags = [...manifestXml.matchAll(/<data\b([\s\S]*?)\/>/g)].map((m) => parseXmlAttributes(m[1]));
    const hostLevelTags = allManifestDataTags.filter((d) => d['android:host'] === 'saveraparadise.foodbliz.in');
    assert.equal(hostLevelTags.length, 2);
    for (const attrs of hostLevelTags) {
      assert.ok(attrs['android:path'] === '/' || attrs['android:path'] === '/index.html');
    }

    // Preserve SaveraLiveNotificationService and asset_statements invariants
    assert.match(manifestXml, /android:name="asset_statements"/);
    assert.match(manifestXml, /com\.saveraparadise\.app\.SaveraLiveNotificationService/);
  });

  it('2. Customer storefront URLs (including ?trackOrder=...) match while partner/admin/API routes do NOT hijack', () => {
    const manifestXml = readProjectFile('android-customer-twa/app/src/main/AndroidManifest.xml');
    const { dataTags } = extractIntentFilterDataTags(
      manifestXml,
      'com.saveraparadise.app.SaveraLauncherActivity'
    );

    for (const customerUrl of [
      'https://saveraparadise.foodbliz.in/',
      'https://saveraparadise.foodbliz.in/?trackOrder=SP-1042',
      'https://saveraparadise.foodbliz.in/index.html',
      'https://saveraparadise.foodbliz.in/index.html?trackOrder=SP-1042'
    ]) {
      assert.equal(
        matchesAndroidIntentFilterData(dataTags, customerUrl),
        true,
        `Customer storefront URL must match Customer TWA: ${customerUrl}`
      );
    }

    for (const nonCustomerUrl of [
      'https://saveraparadise.foodbliz.in/admin',
      'https://saveraparadise.foodbliz.in/admin.html',
      'https://saveraparadise.foodbliz.in/owner',
      'https://saveraparadise.foodbliz.in/owner.html',
      'https://saveraparadise.foodbliz.in/delivery',
      'https://saveraparadise.foodbliz.in/delivery.html',
      'https://saveraparadise.foodbliz.in/corner',
      'https://saveraparadise.foodbliz.in/corner.html',
      'https://saveraparadise.foodbliz.in/api/order-action',
      'https://saveraparadise.foodbliz.in/api/cashfree-webhook'
    ]) {
      assert.equal(
        matchesAndroidIntentFilterData(dataTags, nonCustomerUrl),
        false,
        `Non-customer URL must NOT be intercepted by Customer TWA: ${nonCustomerUrl}`
      );
    }
  });

  it('3. android-customer-twa/app/build.gradle keeps versionCode 7 / versionName 1.0.6 and adds play app-update:2.1.0', () => {
    const buildGradle = readProjectFile('android-customer-twa/app/build.gradle');
    assert.match(buildGradle, /applicationId\s+"com\.saveraparadise\.app"/);
    assert.match(buildGradle, /versionCode\s+7\b/);
    assert.match(buildGradle, /versionName\s+"1\.0\.6"/);
    assert.match(buildGradle, /com\.google\.android\.play:app-update:2\.1\.0/);
  });

  it('4. SaveraLauncherActivity guards against staff/API URLs (/admin, /owner, /delivery, /corner, /api) and launches external browser', () => {
    const launcherJava = readProjectFile(
      'android-customer-twa/app/src/main/java/com/saveraparadise/app/SaveraLauncherActivity.java'
    );
    const manifestXml = readProjectFile('android-customer-twa/app/src/main/AndroidManifest.xml');

    // Redirect guard checks all 5 staff/API prefixes case-insensitively
    assert.match(launcherJava, /toLowerCase\(Locale\.ROOT\)/);
    for (const prefix of ['/admin', '/owner', '/delivery', '/corner', '/api']) {
      assert.ok(
        launcherJava.includes(`"${prefix}"`),
        `SaveraLauncherActivity must guard ${prefix} path`
      );
    }

    // Prevents LauncherActivity.super.onCreate from calling launchTwa() on staff URLs
    assert.match(launcherJava, /shouldLaunchImmediately\(\)[\s\S]*?isStaffOrApiUri\(/);
    assert.match(launcherJava, /onCreate\([\s\S]*?if\s*\(redirectStaffPortal\)\s*\{[\s\S]*?launchExternalBrowserExcludingSelf\([\s\S]*?finish\(\);[\s\S]*?return;/);

    // Excludes self package and targets external browser (preferring Chrome)
    assert.match(launcherJava, /pkg\.equals\(selfPackage\)/);
    assert.match(launcherJava, /com\.android\.chrome/);
    assert.match(launcherJava, /EXTRA_EXCLUDE_COMPONENTS/);
    assert.match(manifestXml, /<queries>[\s\S]*?android\.intent\.action\.VIEW[\s\S]*?android:scheme="https"/);
  });

  it('5. SaveraLauncherActivity integrates non-blocking Google Play Flexible In-App Updates cleanly', () => {
    const launcherJava = readProjectFile(
      'android-customer-twa/app/src/main/java/com/saveraparadise/app/SaveraLauncherActivity.java'
    );

    assert.match(launcherJava, /AppUpdateManagerFactory\.create\(this\)/);
    assert.match(launcherJava, /getAppUpdateInfo\(\)/);
    assert.match(launcherJava, /UpdateAvailability\.UPDATE_AVAILABLE/);
    assert.match(launcherJava, /isUpdateTypeAllowed\(AppUpdateType\.FLEXIBLE\)/);
    assert.match(launcherJava, /AppUpdateOptions\.newBuilder\(AppUpdateType\.FLEXIBLE\)/);
    assert.match(launcherJava, /startUpdateFlowForResult\(/);
    assert.match(launcherJava, /InstallStatus\.DOWNLOADED/);
    assert.match(launcherJava, /completeUpdate\(\)/);
    assert.match(launcherJava, /unregisterListener\(/);
    assert.match(launcherJava, /addOnFailureListener\(/);
  });
});
