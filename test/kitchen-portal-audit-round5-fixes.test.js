import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataService } from '../dataService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const adminJs = fs.readFileSync(path.join(rootDir, 'admin.js'), 'utf8');
const adminCss = fs.readFileSync(path.join(rootDir, 'admin.css'), 'utf8');
const notifJs = fs.readFileSync(path.join(rootDir, 'notificationService.js'), 'utf8');
const setupSql = fs.readFileSync(path.join(rootDir, 'supabase_setup.sql'), 'utf8');
const hardeningSql = fs.readFileSync(path.join(rootDir, 'supabase_production_security_hardening.sql'), 'utf8');
const mig25Sql = fs.readFileSync(path.join(rootDir, 'supabase_migration_25_security_advisor_cleanup.sql'), 'utf8');
const rollback25Sql = fs.readFileSync(path.join(rootDir, 'supabase_rollback_25_security_advisor_cleanup.sql'), 'utf8');

function setupBrowserPolyfills() {
  const store = new Map();
  const sStore = new Map();
  const prevLS = globalThis.localStorage;
  const prevSS = globalThis.sessionStorage;
  const prevWindow = globalThis.window;

  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear()
  };
  globalThis.sessionStorage = {
    getItem: (k) => (sStore.has(k) ? sStore.get(k) : null),
    setItem: (k, v) => sStore.set(k, String(v)),
    removeItem: (k) => sStore.delete(k),
    clear: () => sStore.clear()
  };
  const evt = new EventTarget();
  globalThis.window = {
    dispatchEvent: (e) => evt.dispatchEvent(e),
    addEventListener: (t, fn) => evt.addEventListener(t, fn),
    removeEventListener: (t, fn) => evt.removeEventListener(t, fn)
  };

  return () => {
    globalThis.localStorage = prevLS;
    globalThis.sessionStorage = prevSS;
    globalThis.window = prevWindow;
  };
}

test('KITCHEN PORTAL AUDIT ROUND 5 REGRESSION SUITE (#1-#11)', async (t) => {

  await t.test('1. [#1] updateOrderStatus reconciles mixed-order serverPromise response without keeping stale ready_for_pickup', async () => {
    const restoreEnv = setupBrowserPolyfills();
    const origOrderAction = dataService._orderAction;
    const origSync = dataService.syncOrdersFromSupabase;
    const origBroadcast = dataService._ensureBroadcastSubscribedAndSend;
    try {
      dataService.saveOrders([{
        id: 'QB-MIX-901',
        status: 'cooking',
        stepIndex: 1,
        statusLabel: 'Preparing',
        eta: '15 - 20 Minutes',
        orderScope: 'mixed',
        cornerStatuses: {
          main: { status: 'cooking' },
          'juice-hub': { status: 'cooking', cornerName: 'Juice Hub' }
        },
        createdAt: Date.now()
      }]);

      dataService._ensureBroadcastSubscribedAndSend = async () => true;
      dataService.syncOrdersFromSupabase = async () => [];
      dataService._orderAction = async (action) => {
        assert.equal(action, 'update_status');
        return {
          success: true,
          order: {
            id: 'QB-MIX-901',
            status: 'cooking',
            step_index: 1,
            status_label: 'Savera Packed • Waiting for Outside Corner',
            eta: '12 - 18 Minutes',
            order_scope: 'mixed',
            corner_statuses: {
              main: { status: 'ready' },
              'juice-hub': { status: 'cooking', cornerName: 'Juice Hub' }
            }
          }
        };
      };

      const updated = dataService.updateOrderStatus('QB-MIX-901', 'ready_for_pickup', 'admin');
      assert.ok(updated && updated.serverPromise, 'updateOrderStatus must return order with serverPromise');
      const resOrder = await updated.serverPromise;
      assert.equal(resOrder.status, 'cooking', 'Resolved serverPromise must expose authoritative cooking status');

      const persisted = dataService.getOrders().find(o => o.id === 'QB-MIX-901');
      assert.equal(persisted.status, 'cooking', 'Mixed order must reconcile back to cooking while corner cooks');
      assert.equal(persisted.stepIndex, 1);
      assert.equal(persisted.statusLabel, 'Savera Packed • Waiting for Outside Corner');
      assert.equal(persisted.cornerStatuses?.main?.status, 'ready');
      assert.equal(persisted._optimisticTimestamp, undefined, 'Stale optimistic protection must be cleared on server status reconciliation');
    } finally {
      dataService._orderAction = origOrderAction;
      dataService.syncOrdersFromSupabase = origSync;
      dataService._ensureBroadcastSubscribedAndSend = origBroadcast;
      restoreEnv();
    }
  });

  await t.test('2. [#1 UI] admin.js handles mixed-order waiting state cleanly via isMixedOrderMainReady & reconcileServerAdvanceUI', () => {
    assert.match(adminJs, /function\s+isMixedOrderMainReady\(order\)/, 'admin.js must define isMixedOrderMainReady');
    assert.match(adminJs, /function\s+reconcileServerAdvanceUI\(orderId,\s*targetNext,\s*resOrder/, 'admin.js must define reconcileServerAdvanceUI');
    assert.match(adminJs, /if\s*\(isMixedOrderMainReady\(order\)\)[\s\S]*?Waiting for Corner/, 'renderOrders must show Savera Packed • Waiting for Corner instead of Pack button');
    const calls = adminJs.match(/reconcileServerAdvanceUI\(/g) || [];
    assert.ok(calls.length >= 4, `All 4 status advance handlers must call reconcileServerAdvanceUI (found ${calls.length - 1})`);
  });

  await t.test('3. [#2] handleRealtimeOrderDelta maps all corner metadata and fires change events on cornerStatuses/settledCorners updates', () => {
    const restoreEnv = setupBrowserPolyfills();
    const origPortal = dataService.portalType;
    const origAuth = dataService.isStaffAuthorized;
    try {
      dataService.portalType = 'admin';
      dataService.isStaffAuthorized = () => true;

      dataService.saveOrders([{
        id: 'QB-RT-CORNER-1',
        status: 'cooking',
        stepIndex: 1,
        statusLabel: 'Preparing',
        eta: '15 - 20 Minutes',
        orderScope: 'mixed',
        cornerStatuses: { main: { status: 'ready' }, 'snack-bar': { status: 'cooking' } },
        settledCorners: {},
        createdAt: Date.now()
      }]);

      const emitted = [];
      const handler = (ev) => {
        emitted.push(ev.detail);
      };
      globalThis.window.addEventListener('quickbite_data_changed', handler);

      try {
        dataService.handleRealtimeOrderDelta({
          new: {
            id: 'QB-RT-CORNER-1',
            status: 'cooking',
            step_index: 1,
            status_label: 'Savera Ready • Corner Handed Over',
            eta: '10 Minutes',
            order_scope: 'mixed',
            pickup_location_type: 'savera_main',
            pickup_corner_id: null,
            corner_statuses: { main: { status: 'ready' }, 'snack-bar': { status: 'handed_over' } },
            settled_corners: { 'snack-bar': true },
            address_details: {
              cornerAccounting: { 'snack-bar': { netCornerShare: 180 } }
            },
            created_at: Date.now()
          }
        });
      } finally {
        globalThis.window.removeEventListener('quickbite_data_changed', handler);
      }

      const updated = dataService.getOrders().find(o => o.id === 'QB-RT-CORNER-1');
      assert.equal(updated.cornerStatuses?.['snack-bar']?.status, 'handed_over');
      assert.deepEqual(updated.settledCorners, { 'snack-bar': true });
      assert.equal(updated.orderScope, 'mixed');
      assert.equal(updated.pickupLocationType, 'savera_main');
      assert.equal(updated.cornerAccounting?.['snack-bar']?.netCornerShare, 180);
      assert.equal(emitted.length, 1, 'Corner metadata diff must trigger orders change notification even when top-level status stays cooking');
      assert.equal(emitted[0].type, 'orders');
      assert.equal(emitted[0].action, 'status_updated');
    } finally {
      dataService.portalType = origPortal;
      dataService.isStaffAuthorized = origAuth;
      restoreEnv();
    }
  });

  await t.test('4. [#3] Cancel rejection catch preserves ready_for_pickup / on_the_way / delivered / undelivered without forcing cooking', async () => {
    const restoreEnv = setupBrowserPolyfills();
    const origOrderAction = dataService._orderAction;
    const origSync = dataService.syncOrdersFromSupabase;
    const origBroadcast = dataService._ensureBroadcastSubscribedAndSend;
    try {
      dataService._ensureBroadcastSubscribedAndSend = async () => true;
      dataService.syncOrdersFromSupabase = async () => [];

      const cases = [
        { serverMsg: 'Cannot cancel order once kitchen preparation has begun (on_the_way)', expectedStatus: 'on_the_way', expectedStep: 3 },
        { serverMsg: 'Order cannot be cancelled: Current status is "ready_for_pickup"', expectedStatus: 'ready_for_pickup', expectedStep: 2 },
        { serverMsg: 'Cannot cancel order once kitchen preparation has begun (undelivered)', expectedStatus: 'undelivered', expectedStep: -2 },
        { serverMsg: 'Cannot cancel an order that is already delivered', expectedStatus: 'delivered', expectedStep: 4 },
        { serverMsg: 'Cannot cancel order once kitchen preparation has begun (cooking)', expectedStatus: 'cooking', expectedStep: 1 }
      ];

      for (let i = 0; i < cases.length; i++) {
        const tc = cases[i];
        const orderId = `QB-CANCEL-${i}`;
        dataService.saveOrders([{
          id: orderId,
          status: 'accepted',
          stepIndex: 0,
          statusLabel: 'Accepted',
          eta: '25 - 35 Minutes',
          createdAt: Date.now()
        }]);

        dataService._orderAction = async () => {
          const err = new Error(tc.serverMsg);
          err.status = 400;
          throw err;
        };

        const cancelled = dataService.updateOrderStatus(orderId, 'cancelled', 'customer');
        assert.ok(cancelled && cancelled.serverPromise);
        await assert.rejects(cancelled.serverPromise);

        const local = dataService.getOrders().find(o => o.id === orderId);
        assert.equal(local.status, tc.expectedStatus, `Expected "${tc.expectedStatus}" for rejection "${tc.serverMsg}"`);
        assert.equal(local.stepIndex, tc.expectedStep);
        assert.equal(local.cancellationReason, undefined);
      }
    } finally {
      dataService._orderAction = origOrderAction;
      dataService.syncOrdersFromSupabase = origSync;
      dataService._ensureBroadcastSubscribedAndSend = origBroadcast;
      restoreEnv();
    }
  });

  await t.test('5. [#4] Migration 25, Rollback 25, setup.sql, and hardening.sql eliminate DB security advisor gaps', () => {
    assert.match(mig25Sql, /DROP FUNCTION IF EXISTS public\.verify_rider_pin\(TEXT\)/i);
    assert.match(mig25Sql, /ALTER FUNCTION public\.prevent_order_deletion\(\) SET search_path = public, pg_temp/i);
    assert.match(mig25Sql, /ALTER FUNCTION public\.prevent_order_status_reversal\(\) SET search_path = public, pg_temp/i);
    assert.match(rollback25Sql, /ALTER FUNCTION public\.prevent_order_deletion\(\) RESET search_path/i);
    assert.match(rollback25Sql, /ALTER FUNCTION public\.prevent_order_status_reversal\(\) RESET search_path/i);
    assert.match(setupSql, /CREATE OR REPLACE FUNCTION public\.prevent_order_status_reversal\(\)[\s\S]*?SET search_path = public, pg_temp;[\s\S]*?DROP TRIGGER IF EXISTS trg_prevent_order_status_reversal ON public\.orders;/i);
    assert.match(setupSql, /CREATE OR REPLACE FUNCTION public\.prevent_order_deletion\(\)[\s\S]*?SET search_path = public, pg_temp;[\s\S]*?DROP TRIGGER IF EXISTS trg_prevent_order_deletion ON public\.orders;/i);
    assert.match(hardeningSql, /ALTER FUNCTION public\.prevent_order_deletion\(\) SET search_path = public, pg_temp/i);
    assert.match(hardeningSql, /ALTER FUNCTION public\.prevent_order_status_reversal\(\) SET search_path = public, pg_temp/i);
  });

  await t.test('6. [#5, #6, #7, #8, #9, #11] admin.js & notificationService.js portal reliability invariants', () => {
    // #5: staleShiftOrders excludes outside_only corner orders
    assert.match(adminJs, /const\s+staleShiftOrders\s*=\s*\(orders\s*\|\|\s*\[\]\)\.filter\(o\s*=>\s*\{\s*if\s*\(!o\s*\|\|\s*!isMainKitchenOrderVisible\(o\)\)\s*return\s+false;/);

    // #6: closeCornerModal guards strict skipR2Cleanup === true and listeners do not pass DOM Event
    assert.match(adminJs, /function\s+closeCornerModal\(skipR2Cleanup\s*=\s*false\)\s*\{\s*if\s*\(skipR2Cleanup\s*!==\s*true\s*&&\s*pendingCornerUploadedR2Key/);
    assert.doesNotMatch(adminJs, /addEventListener\(['"]click['"],\s*closeCornerModal\)/);
    assert.doesNotMatch(adminJs, /pushStep\(['"]modal-corner['"],\s*closeCornerModal\)/);

    // #7: category & dish hardware back steps invoke full close helpers & closeDishModal resets upload lock
    assert.doesNotMatch(adminJs, /backNav\.pushStep\(['"]modal-category['"],\s*\(\)\s*=>\s*modalCategoryBackdrop\.classList\.remove\(['"]open['"]\)\)/);
    assert.doesNotMatch(adminJs, /backNav\.pushStep\(['"]modal-dish['"],\s*\(\)\s*=>\s*modalDishBackdrop\.classList\.remove\(['"]open['"]\)\)/);
    assert.match(adminJs, /function\s+closeDishModal\(\)\s*\{\s*isUploadingDishPhoto\s*=\s*false;/);

    // #8: Cross-corner move passes editId inside targetOrdered*Ids
    assert.match(adminJs, /targetOrderedCatIds\s*=\s*prevOrderedCatIds\.includes\(editId\)\s*\?\s*prevOrderedCatIds\s*:\s*\[\.\.\.prevOrderedCatIds,\s*editId\]/);
    assert.match(adminJs, /targetOrderedDishIds\s*=\s*prevOrderedDishIds\.includes\(editId\)\s*\?\s*prevOrderedDishIds\s*:\s*\[\.\.\.prevOrderedDishIds,\s*editId\]/);

    // #9: formDish sets isSubmittingDish = true before await dataService.ensureCombosCategory()
    assert.match(adminJs, /isSubmittingDish\s*=\s*true;[\s\S]*?try\s*\{[\s\S]*?await\s+dataService\.ensureCombosCategory\(\)/);

    // #11: AndroidNative.speakText schedules onEnd reset and hidden #dish-image-url listener removed
    assert.doesNotMatch(adminJs, /dishImageUrl\.addEventListener\(['"]input['"]/);
    assert.match(notifJs, /window\.AndroidNative\.speakText\(clean\);[\s\S]*?pendingSpeakTimer\s*=\s*setTimeout\([\s\S]*?onEnd\(\)/);
  });

  await t.test('7. [#10] admin.css renders modals and drag ghost above sticky .admin-header while keeping alarm banner & lock hierarchy', () => {
    const extractZ = (regex, label) => {
      const m = adminCss.match(regex);
      assert.ok(m, `Missing z-index for ${label}`);
      return Number(m[1]);
    };
    const headerZ = extractZ(/\.admin-header\s*\{[^}]*z-index:\s*(\d+)/, '.admin-header');
    const dropdownZ = extractZ(/\.admin-menu-dropdown\s*\{[^}]*z-index:\s*(\d+)/, '.admin-menu-dropdown');
    const modalZ = extractZ(/\.admin-modal-backdrop\s*\{[^}]*z-index:\s*(\d+)/, '.admin-modal-backdrop');
    const cancelModalZ = extractZ(/#modal-cancel-order-backdrop\s*\{[^}]*z-index:\s*(\d+)/, '#modal-cancel-order-backdrop');
    const dragGhostZ = extractZ(/\.reorder-drag-ghost\s*\{[^}]*z-index:\s*(\d+)/, '.reorder-drag-ghost');
    const bannerZ = extractZ(/\.kitchen-alarm-banner\s*\{[^}]*z-index:\s*(\d+)/, '.kitchen-alarm-banner');
    const lockZ = extractZ(/\.portal-lock-overlay\s*\{[^}]*z-index:\s*(\d+)/, '.portal-lock-overlay');

    assert.ok(modalZ > headerZ, `modalZ (${modalZ}) must exceed headerZ (${headerZ})`);
    assert.ok(modalZ > dropdownZ, `modalZ (${modalZ}) must exceed dropdownZ (${dropdownZ})`);
    assert.ok(cancelModalZ > modalZ, `cancelModalZ (${cancelModalZ}) must exceed modalZ (${modalZ})`);
    assert.ok(dragGhostZ > headerZ, `dragGhostZ (${dragGhostZ}) must exceed headerZ (${headerZ})`);
    assert.ok(bannerZ > dropdownZ && bannerZ > headerZ && bannerZ < lockZ);
  });
});
