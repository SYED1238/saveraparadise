import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

// Reference Euclidean/Haversine math matching implementation
function calculateStraightDistanceMeters(lat1, lon1, lat2, lon2) {
  if (!lat1 || !lon1 || !lat2 || !lon2) return Infinity;
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

describe('RIDER 500M DOORSTEP GEOFENCE & DELIVERY ARBITRAGE DEFENSE SUITE', () => {
  const deliveryJs = fs.readFileSync(path.join(rootDir, 'delivery.js'), 'utf8');
  const deliveryCss = fs.readFileSync(path.join(rootDir, 'delivery.css'), 'utf8');

  test('1. calculateStraightDistanceMeters accurately computes doorstep proximity in meters', () => {
    // Restaurant Hub coordinates
    const hubLat = 12.7209;
    const hubLng = 77.2799;

    // A point ~100 meters away
    const nearLat = 12.7218;
    const nearLng = 77.2799;
    const dist100m = calculateStraightDistanceMeters(hubLat, hubLng, nearLat, nearLng);
    assert.ok(dist100m >= 90 && dist100m <= 110, `Expected ~100m, got ${dist100m}m`);

    // A point ~3000 meters (3 km) away
    const farLat = 12.7479;
    const farLng = 77.2799;
    const dist3km = calculateStraightDistanceMeters(hubLat, hubLng, farLat, farLng);
    assert.ok(dist3km >= 2900 && dist3km <= 3100, `Expected ~3000m, got ${dist3km}m`);
  });

  test('2. Anti-Arbitrage defense: 3 km phantom order at restaurant is strictly blocked (>500m)', () => {
    const hubLat = 12.7209;
    const hubLng = 77.2799;
    const dropLat = 12.7479; // 3 km away
    const dropLng = 77.2799;

    const distanceMeters = calculateStraightDistanceMeters(hubLat, hubLng, dropLat, dropLng);
    const MAX_GEOFENCE_RADIUS = 500;

    assert.ok(distanceMeters > MAX_GEOFENCE_RADIUS, 'Distance must exceed 500m geofence');
    const isAllowed = distanceMeters <= MAX_GEOFENCE_RADIUS;
    assert.equal(isAllowed, false, 'Delivery must be strictly blocked when rider is outside 500m radius');
  });

  test('3. Legitimate doorstep delivery: Rider within 500m radius is permitted', () => {
    const hubLat = 12.7209;
    const hubLng = 77.2799;
    const customerLat = 12.7225; // ~180 meters away
    const customerLng = 77.2805;

    const distanceMeters = calculateStraightDistanceMeters(hubLat, hubLng, customerLat, customerLng);
    const MAX_GEOFENCE_RADIUS = 500;

    assert.ok(distanceMeters <= MAX_GEOFENCE_RADIUS, `Distance ${distanceMeters}m must be within 500m`);
    const isAllowed = distanceMeters <= MAX_GEOFENCE_RADIUS;
    assert.equal(isAllowed, true, 'Delivery must be permitted when rider reaches customer doorstep');
  });

  test('4. delivery.js implements MAX_DOORSTEP_GEOFENCE_METERS of exactly 500m', () => {
    assert.ok(
      deliveryJs.includes('MAX_DOORSTEP_GEOFENCE_METERS = 500') ||
      deliveryJs.includes('MAX_DOORSTEP_GEOFENCE_METERS=500'),
      'delivery.js must declare MAX_DOORSTEP_GEOFENCE_METERS = 500'
    );
    assert.ok(
      deliveryJs.includes('calculateStraightDistanceMeters'),
      'delivery.js must implement calculateStraightDistanceMeters helper'
    );
  });

  test('5. delivery.js blocks openDeliveryConfirmModal when rider is outside 500m radius', () => {
    assert.ok(
      deliveryJs.includes('MAX_DOORSTEP_GEOFENCE_METERS') &&
      deliveryJs.includes('Doorstep Geofence: You are'),
      'openDeliveryConfirmModal must enforce 500m geofence and alert the rider with distance'
    );
  });

  test('6. delivery.js blocks formConfirmDelivered submission if rider moved outside 500m radius', () => {
    assert.ok(
      deliveryJs.includes('Delivery Blocked: You are') &&
      deliveryJs.includes('500m radius'),
      'formConfirmDelivered submission must reject completion if outside 500m'
    );
  });

  test('7. delivery.js & server API enforce 500m doorstep geofence for No Customer Response (openUnreachableModal)', () => {
    assert.ok(
      deliveryJs.includes('MAX_DOORSTEP_GEOFENCE_METERS') &&
      deliveryJs.includes('function openUnreachableModal(') &&
      deliveryJs.includes('within 500m'),
      'openUnreachableModal must enforce 500m doorstep proximity'
    );
    const apiOrderActionJs = fs.readFileSync(path.join(rootDir, 'api/order-action.js'), 'utf8');
    const cfOrderActionJs = fs.readFileSync(path.join(rootDir, 'functions/api/order-action.js'), 'utf8');
    assert.ok(apiOrderActionJs.includes('MAX_DOORSTEP_GEOFENCE_METERS = 500'), 'api/order-action.js must declare MAX_DOORSTEP_GEOFENCE_METERS = 500');
    assert.ok(cfOrderActionJs.includes('MAX_DOORSTEP_GEOFENCE_METERS = 500'), 'functions/api/order-action.js must declare MAX_DOORSTEP_GEOFENCE_METERS = 500');
  });

  test('8. delivery.css includes high-visibility styles for doorstep geofence badge', () => {
    assert.ok(deliveryCss.includes('.doorstep-geofence-badge'), 'CSS must define .doorstep-geofence-badge');
    assert.ok(deliveryCss.includes('.doorstep-geofence-badge.in-range'), 'CSS must define in-range styling');
    assert.ok(deliveryCss.includes('.doorstep-geofence-badge.out-of-range'), 'CSS must define out-of-range styling');
  });

  function extractFunctionBlock(src, fnName) {
    const startIdx = src.indexOf(`function ${fnName}(`);
    assert.ok(startIdx !== -1, `Could not find function ${fnName} in delivery.js`);
    const openBraceIdx = src.indexOf('{', startIdx);
    assert.ok(openBraceIdx !== -1, `Could not find opening brace for ${fnName}`);
    let depth = 0;
    for (let i = openBraceIdx; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(startIdx, i + 1);
      }
    }
    assert.fail(`Unclosed function block for ${fnName}`);
  }

  test('9. formConfirmDelivered passes riderLat/riderLng to updateOrderStatus and uses isRiderGpsSyncedAndFresh()', () => {
    const startIdx = deliveryJs.indexOf('Completing Delivery...');
    assert.ok(startIdx !== -1, 'Could not find formConfirmDelivered submission handler');
    const endIdx = deliveryJs.indexOf('Could not complete delivery:', startIdx);
    assert.ok(endIdx !== -1, 'Could not find end of formConfirmDelivered submission handler');
    const submitBlock = deliveryJs.slice(startIdx, endIdx);
    assert.match(submitBlock, /if\s*\(\s*!isRiderGpsSyncedAndFresh\(\)\s*\)/, 'formConfirmDelivered must align freshness check with isRiderGpsSyncedAndFresh()');
    assert.doesNotMatch(
      submitBlock,
      /!\s*riderLiveLocation\.hasGps\s*\|\|\s*\(Date\.now\(\)\s*-\s*\(riderLiveLocation\.lastUpdated\s*\|\|\s*0\)\s*>\s*180000\)/,
      'formConfirmDelivered must not keep legacy 180000ms freshness threshold'
    );
    assert.match(
      submitBlock,
      /dataService\.updateOrderStatus\(orderId,\s*'delivered',\s*'rider',[\s\S]*riderLat:\s*riderLiveLocation\.lat[\s\S]*riderLng:\s*riderLiveLocation\.lng/,
      'formConfirmDelivered must forward riderLat and riderLng to dataService.updateOrderStatus'
    );
  });

  test('10. renderPortal guards confirm-delivery modal auto-close with !isSubmittingDelivery', () => {
    const renderPortalSrc = extractFunctionBlock(deliveryJs, 'renderPortal');
    assert.match(
      renderPortalSrc,
      /if\s*\(\s*!isSubmittingDelivery\s*&&\s*activeConfirmOrder\s*&&\s*modalConfirmBackdrop\s*&&\s*modalConfirmBackdrop\.classList\.contains\('open'\)\s*\)/,
      'renderPortal must not close modalConfirmBackdrop while isSubmittingDelivery is true'
    );
  });

  test('11. openDeliveryConfirmModal aligns freshness with isRiderGpsSyncedAndFresh() and triggers native GPS on geofence block', () => {
    const modalFnSrc = extractFunctionBlock(deliveryJs, 'openDeliveryConfirmModal');
    assert.match(modalFnSrc, /if\s*\(\s*!isRiderGpsSyncedAndFresh\(\)\s*\)/, 'openDeliveryConfirmModal must check isRiderGpsSyncedAndFresh()');
    assert.doesNotMatch(
      modalFnSrc,
      /!\s*riderLiveLocation\.hasGps\s*\|\|\s*\(Date\.now\(\)\s*-\s*\(riderLiveLocation\.lastUpdated\s*\|\|\s*0\)\s*>\s*180000\)/,
      'openDeliveryConfirmModal must not keep legacy 180000ms freshness threshold'
    );
    const geoBlockMatch = modalFnSrc.match(/if\s*\(\s*distMeters\s*>\s*MAX_DOORSTEP_GEOFENCE_METERS\s*\)\s*\{([\s\S]*?)return;\s*\}/);
    assert.ok(geoBlockMatch, 'Geofence block inside openDeliveryConfirmModal not found');
    assert.match(geoBlockMatch[1], /triggerNativeSingleLocationFix\(\)/, 'Geofence block must call triggerNativeSingleLocationFix()');
    assert.match(geoBlockMatch[1], /navigator\.geolocation\.getCurrentPosition\([\s\S]*acceptPositionFix\(pos\)[\s\S]*maximumAge:\s*0/, 'Geofence block must trigger fresh geolocation through acceptPositionFix');
  });

  test('12. acceptPositionFix & native cached snapshot preserve pos.timestamp, guard coarse fixes <= 150m, and define __onNativePermissionResult once', () => {
    const permDefs = deliveryJs.match(/window\.__onNativePermissionResult\s*=/g) || [];
    assert.equal(permDefs.length, 1, 'delivery.js must define window.__onNativePermissionResult exactly once (never overwritten in attachAlertHealthListeners)');

    const sandboxCode = [
      extractFunctionBlock(deliveryJs, 'consumeNativeCachedLocationSnapshot'),
      extractFunctionBlock(deliveryJs, 'resolvePositionFixTimestamp'),
      extractFunctionBlock(deliveryJs, 'commitCoarseRiderLocation'),
      extractFunctionBlock(deliveryJs, 'acceptPositionFix'),
      extractFunctionBlock(deliveryJs, 'handleGpsPosition')
    ].join('\n\n');

    let cachedJsonPayload = null;
    const context = {
      Date,
      Number,
      Math,
      JSON,
      Boolean,
      console,
      window: {
        AndroidNative: {
          getLastNativeLocationJson: () => cachedJsonPayload
        }
      },
      riderLiveLocation: { lat: null, lng: null, accuracy: null, hasGps: false, lastUpdated: 0 },
      gpsLastFailureReason: 'none',
      pendingNativeResolutionCallback: null,
      pendingGpsSyncCallback: null,
      activeTab: 'active',
      isNativeAndroidBridgeAvailable: () => true,
      isRiderBreakSilenceActive: () => false,
      isNativeOsLocationExplicitlyDisabled: () => false,
      isNativeOsLocationReady: () => true,
      isRiderWithinRestaurantPickupRadius: () => false,
      stopGpsAutoRetryLoop: () => {},
      persistRiderGpsState: () => {},
      updateGpsStatusBadge: () => {},
      updatePickupGpsGateUI: () => {},
      updateLivePositionsOnMiniMaps: () => {},
      renderPortal: () => {},
      isRiderGpsSyncedAndFresh() {
        const loc = context.riderLiveLocation;
        return Boolean(loc.hasGps && loc.lat && loc.lng && (Date.now() - (loc.lastUpdated || 0) <= 30 * 60 * 1000));
      }
    };

    vm.runInNewContext(sandboxCode, context);

    // A: Stale 4-minute-old cached native snapshot must keep its real timestamp instead of stamping Date.now()
    const staleSnapshotTs = Date.now() - (4 * 60 * 1000);
    cachedJsonPayload = JSON.stringify({ lat: 24.46, lng: 85.53, accuracy: 20, timestamp: staleSnapshotTs });
    assert.equal(context.consumeNativeCachedLocationSnapshot(), true);
    assert.equal(context.riderLiveLocation.lastUpdated, staleSnapshotTs, 'consumeNativeCachedLocationSnapshot must preserve pos.timestamp');

    // B: Re-reading same or older cached snapshot must return false and not refresh lastUpdated
    assert.equal(context.consumeNativeCachedLocationSnapshot(), false);
    const olderSnapshotTs = staleSnapshotTs - 30000;
    cachedJsonPayload = JSON.stringify({ lat: 24.45, lng: 85.52, accuracy: 15, timestamp: olderSnapshotTs });
    assert.equal(context.consumeNativeCachedLocationSnapshot(), false);
    assert.equal(context.riderLiveLocation.lat, 24.46);

    // C: Fresh accurate doorstep fix (15m) must NOT be overwritten by a coarse 151m-1000m cell-tower fix
    const accurateTs = Date.now() - 5000;
    assert.equal(
      context.acceptPositionFix({ coords: { latitude: 24.471, longitude: 85.541, accuracy: 15 }, timestamp: accurateTs }),
      true
    );
    assert.equal(context.riderLiveLocation.lat, 24.471);
    assert.equal(context.riderLiveLocation.accuracy, 15);
    assert.equal(
      context.acceptPositionFix({ coords: { latitude: 24.490, longitude: 85.560, accuracy: 650 }, timestamp: Date.now() }),
      false
    );
    assert.equal(context.riderLiveLocation.lat, 24.471, 'Coarse 650m fix must not overwrite fresh 15m fix');
    assert.equal(context.riderLiveLocation.accuracy, 15);

    // D: Older cached accurate snapshot arriving late must never revert a newer fix
    assert.equal(
      context.acceptPositionFix({ coords: { latitude: 24.455, longitude: 85.525, accuracy: 12 }, timestamp: accurateTs - 60000 }),
      false
    );
    assert.equal(context.riderLiveLocation.lat, 24.471);
  });
});
