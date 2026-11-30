import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function readProjectFile(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8');
}

test('Phase 4: Admin Portal includes Corners management modal, Ola/Leaflet map picker, two-price row & silent outside_only filter', () => {
  const adminHtml = readProjectFile('admin.html');
  const adminJs = readProjectFile('admin.js');

  assert.match(adminHtml, /id="capsule-btn-corners"/);
  assert.match(adminHtml, /id="view-corners"/);
  assert.match(adminHtml, /id="modal-corner-backdrop"/);
  assert.match(adminHtml, /id="corner-leaflet-map"/);
  assert.match(adminHtml, /id="cat-corner-select"/);
  assert.match(adminHtml, /id="dish-corner-select"/);
  assert.match(adminHtml, /id="dish-two-price-row"/);

  // Main kitchen silence & PUBG lobby wiring
  assert.match(adminJs, /isMainKitchenOrderVisible/);
  assert.match(adminJs, /outside_only/);
  assert.match(adminJs, /multiCornerPickupMode/);
  assert.match(adminJs, /initCornerMapPicker/);
});

test('Phase 5: /corner partner portal routing, 2-mode stock UI, isolation & Play Store PWA manifest', () => {
  const cornerHtml = readProjectFile('corner.html');
  const cornerJs = readProjectFile('corner.js');
  const workerJs = readProjectFile('worker.js');
  const viteConfig = readProjectFile('vite.config.js');
  const swJs = readProjectFile('public/sw.js');
  const manifestCorner = JSON.parse(readProjectFile('public/manifest-corner.json'));

  // Routing & PWA
  assert.match(workerJs, /'\/corner':\s*'\/corner\.html'/);
  assert.match(viteConfig, /'\/corner':\s*'\/corner\.html'/);
  assert.match(viteConfig, /corner:\s*resolve\(__dirname,\s*'corner\.html'\)/);
  assert.ok(swJs.includes("'/corner.html'"));
  assert.equal(manifestCorner.start_url, '/corner.html');
  assert.ok(manifestCorner.icons.every(i => i.purpose === 'any' || i.purpose === 'maskable'));

  // Strict UI minimalism & two out-of-stock modes
  assert.match(cornerHtml, /id="corner-lock-overlay"/);
  assert.match(cornerHtml, /id="btn-corner-shop-toggle"/);
  assert.match(cornerHtml, /id="corner-locked-banner"/);
  assert.match(cornerHtml, /id="corner-alarm-banner"/);
  assert.match(cornerHtml, /id="corner-view-orders"/);
  assert.match(cornerHtml, /id="corner-view-menu"/);

  assert.match(cornerJs, /action=corner_poll&corner_id=/);
  assert.match(cornerJs, /toggleCornerDishStock\(currentCornerId,\s*dishId,\s*mode\)/);
  assert.match(cornerJs, /data-stock-mode="today"/);
  assert.match(cornerJs, /data-stock-mode="manual"/);
  assert.match(cornerJs, /data-stock-mode="on"/);
  assert.match(cornerJs, /Hand Over to Savera Main/);
  assert.match(cornerJs, /Ready for Rider Dispatch/);

  // Corner portal must never expose customer PII or owner markup
  assert.ok(!cornerJs.includes('customerPhone'));
  assert.ok(!cornerJs.includes('deliveryAddress'));
  assert.ok(!cornerJs.includes('ownerMarkup'));
});

test('Phase 6a: Customer Storefront auto-hides Corners navigation when all corners are disabled & guards closed corners', async () => {
  const indexHtml = readProjectFile('index.html');
  const mainJs = readProjectFile('main.js');
  const { dataService } = await import('../dataService.js');

  assert.match(indexHtml, /id="nav-btn-corners"/);
  assert.match(indexHtml, /id="mobile-nav-corners"/);
  assert.match(indexHtml, /id="corners-storefront-bar"/);
  assert.match(mainJs, /syncCornerNavigationVisibility/);
  assert.match(mainJs, /isAnyCornerEnabledForStorefront/);
  assert.match(mainJs, /calculateCartCheckoutPreview/);

  // Simulate state: 0 corners or all kitchen-disabled -> storefront corners must auto-hide
  dataService.saveCornersCache([
    { id: 'c_off_1', name: 'Juice Shop', cornerType: 'outside', isEnabledByKitchen: false, isOpen: true },
    { id: 'c_off_2', name: 'Ice Cream', cornerType: 'personal', isEnabledByKitchen: false, isOpen: true }
  ]);
  assert.equal(dataService.isAnyCornerEnabledForStorefront(), false);

  // Enable 1 corner -> storefront corners nav reveals
  dataService.saveCornersCache([
    { id: 'c_off_1', name: 'Juice Shop', cornerType: 'outside', isEnabledByKitchen: true, isOpen: false }
  ]);
  assert.equal(dataService.isAnyCornerEnabledForStorefront(), true);
});

test('Phase 6b: Rider Portal directs pickup GPS navigation & label directly to Outside Corner when pickupLocationType is outside_corner', () => {
  const deliveryJs = readProjectFile('delivery.js');

  assert.match(deliveryJs, /function getOrderPickupTarget\(order\)/);
  assert.match(deliveryJs, /pickupType === 'outside_corner'/);
  assert.match(deliveryJs, /Navigate to Corner/);
  assert.match(deliveryJs, /data-pickuplat="\$\{pickupTarget\.lat\}"/);
  assert.match(deliveryJs, /data-pickuplng="\$\{pickupTarget\.lng\}"/);
  assert.match(deliveryJs, /Heading to Corner:/);
});

test('Phase 7: Owner Portal Corners view separates ledgers, calculates Software Fee deduction & publishes item cuts', async () => {
  const ownerHtml = readProjectFile('owner.html');
  const ownerJs = readProjectFile('owner.js');
  const { splitOrderMainVsCornerAmount } = await import('../owner.js');

  assert.match(ownerHtml, /id="owner-nav-corners"/);
  assert.match(ownerHtml, /id="view-owner-corners"/);
  assert.match(ownerHtml, /id="owner-toggle-corners-coupons"/);
  assert.match(ownerHtml, /id="owner-toggle-corners-dynamic"/);
  assert.match(ownerHtml, /id="btn-publish-corner-cuts"/);
  assert.match(ownerJs, /renderOwnerCornersView/);
  assert.match(ownerJs, /dataService\.markCornerPaid/);
  assert.match(ownerJs, /dataService\.saveCornerItemCuts/);

  // 1. Legacy / Main-only order keeps 100% revenue in mainShare
  const mainOrder = splitOrderMainVsCornerAmount({
    id: '#QB-1001',
    orderScope: 'main_only',
    total: '₹420'
  });
  assert.equal(mainOrder.mainShare, 420);
  assert.equal(mainOrder.outsidePassThrough, 0);

  // 2. Mixed order: customer paid ₹350 (₹200 Main + ₹100 Corner Base + ₹20 Owner Cut + ₹30 Delivery)
  // Main share kept by Savera = ₹250, Outside Corner pass-through excluded = ₹100
  const mixedOrder = splitOrderMainVsCornerAmount({
    id: '#QB-1002',
    orderScope: 'mixed',
    total: '₹350',
    cornerAccounting: {
      ownerMarkupTotal: 20,
      corners: {
        corner_juice: {
          cornerType: 'outside',
          cornerSubtotal: 100,
          ownerMarkupTotal: 20,
          couponCornerBearerShare: 0,
          netCornerShare: 100
        }
      }
    }
  });
  assert.equal(mixedOrder.outsidePassThrough, 100);
  assert.equal(mixedOrder.ownerMarkup, 20);
  assert.equal(mixedOrder.mainShare, 250);

  // 3. Outside-only order with 50/50 coupon split:
  // Base ₹100 + ₹20 cut = ₹120; ₹20 coupon split 50/50 => ₹10 corner bearer => Net Corner Share = ₹90
  // Customer paid ₹100 (assuming free delivery). Main keeps ₹10 (₹20 cut - ₹10 Savera coupon share); Outside Share = ₹90.
  const splitOrder = splitOrderMainVsCornerAmount({
    id: '#QB-1003',
    orderScope: 'outside_only',
    total: '₹100',
    cornerAccounting: {
      ownerMarkupTotal: 20,
      corners: {
        corner_fastfood: {
          cornerType: 'outside',
          cornerSubtotal: 100,
          ownerMarkupTotal: 20,
          couponCornerBearerShare: 10,
          netCornerShare: 90
        }
      }
    }
  });
  assert.equal(splitOrder.outsidePassThrough, 90);
  assert.equal(splitOrder.mainShare, 10);
});

test('Phase 8: Android cornerPlay Play Store flavor, WebAppInterface setCornerId, OrderMonitorService corner_poll & launcher template', () => {
  const buildGradle = readProjectFile('android/app/build.gradle');
  const cornerManifest = readProjectFile('android/app/src/cornerPlay/AndroidManifest.xml');
  const webAppIf = readProjectFile('android/app/src/main/java/com/sascrispy/portal/WebAppInterface.java');
  const mainAct = readProjectFile('android/app/src/main/java/com/sascrispy/portal/MainActivity.java');
  const monitorSvc = readProjectFile('android/app/src/main/java/com/sascrispy/portal/OrderMonitorService.java');
  const receiver = readProjectFile('android/app/src/main/java/com/sascrispy/portal/OrderMonitorReceiver.java');
  const launcherHtml = readProjectFile('public/corner-launcher-template/index.html');
  const launcherJson = JSON.parse(readProjectFile('public/corner-launcher-template/corners.json'));
  const buildApkYml = readProjectFile('.github/workflows/build-apk.yml');

  assert.match(buildGradle, /cornerPlay\s*\{[\s\S]*applicationId\s+"com\.foodbliz\.corner"[\s\S]*https:\/\/corner\.foodbliz\.in/);
  assert.ok(cornerManifest.includes('OrderMonitorService'));
  assert.ok(cornerManifest.includes('USE_FULL_SCREEN_INTENT') && cornerManifest.includes('tools:node="remove"'));
  assert.match(webAppIf, /public void setCornerId\(String cornerId\)/);
  assert.match(mainAct, /foodbliz\.corner/);
  assert.match(receiver, /pkg\.contains\("corner"\)/);
  assert.match(monitorSvc, /action=corner_poll&corner_id=/);
  assert.match(launcherHtml, /setRestaurantBaseUrl/);
  assert.ok(Array.isArray(launcherJson.restaurants) && launcherJson.restaurants.length >= 1);
  assert.match(buildApkYml, /\.\/gradlew\s+bundleCornerPlayRelease/);
  assert.match(buildApkYml, /android\/app\/build\/outputs\/bundle\/cornerPlayRelease\/app-cornerPlay-release\.aab/);
});
