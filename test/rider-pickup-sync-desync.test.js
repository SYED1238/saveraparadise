import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dataService } from '../dataService.js';

test('RIDER STAGE-2 PICKUP OPTIMISTIC DESYNC & SELF-HEALING REGRESSION SUITE', async (t) => {
  const deliveryJs = fs.readFileSync(path.join(process.cwd(), 'delivery.js'), 'utf8');

  const ensureStoragePolyfills = () => {
    const store = new Map();
    const hadLs = typeof globalThis.localStorage !== 'undefined';
    const hadSs = typeof globalThis.sessionStorage !== 'undefined';
    const origLs = globalThis.localStorage;
    const origSs = globalThis.sessionStorage;
    if (!hadLs) {
      globalThis.localStorage = {
        getItem: (k) => store.get(String(k)) ?? null,
        setItem: (k, v) => store.set(String(k), String(v)),
        removeItem: (k) => store.delete(String(k)),
        clear: () => store.clear(),
        key: (i) => Array.from(store.keys())[i] ?? null,
        get length() { return store.size; }
      };
    }
    if (!hadSs) {
      globalThis.sessionStorage = {
        getItem: (k) => store.get('sess_' + String(k)) ?? null,
        setItem: (k, v) => store.set('sess_' + String(k), String(v)),
        removeItem: (k) => store.delete('sess_' + String(k)),
        clear: () => {}
      };
    }
    return () => {
      if (hadLs) globalThis.localStorage = origLs;
      else delete globalThis.localStorage;
      if (hadSs) globalThis.sessionStorage = origSs;
      else delete globalThis.sessionStorage;
    };
  };

  await t.test('1. confirmOrderParcelPickup rolls back cleanly and resets _lastOrdersSyncVersion on network/500 failure', async () => {
    const restoreStorage = ensureStoragePolyfills();
    const origFetch = globalThis.fetch;
    const origWindow = globalThis.window;
    const prevSyncVer = dataService._lastOrdersSyncVersion;
    const prevChannel = dataService.sharedBroadcastChannel;

    try {
      globalThis.localStorage.clear();
      globalThis.window = new EventTarget();
      globalThis.sessionStorage.setItem('quickbite_rider_token', 'test-rider-token');
      dataService.sharedBroadcastChannel = { state: 'joined', send: async () => {} };

      dataService.saveRiders([
        { id: 'rider-2040', name: 'Mateen khan', pin: '2040', status: 'online', vehicle: 'Bike', maxActiveOrders: 3 }
      ]);
      dataService.setActiveRiderPin('2040');

      dataService.saveOrders([
        {
          id: '#QB-5680',
          pickupCode: '5680',
          status: 'ready_for_pickup',
          statusLabel: 'Rider Going to Restaurant',
          stepIndex: 2,
          assignedRiderPin: '2040',
          assignedRiderName: 'Mateen khan',
          riderPickupStage: 'going_to_restaurant',
          addressDetails: { riderPickupStage: 'going_to_restaurant', distanceKm: 0.3 },
          total: '₹199',
          createdAt: Date.now()
        },
        {
          id: '#QB-UNASSIGNED',
          pickupCode: '9999',
          status: 'ready_for_pickup',
          stepIndex: 2,
          total: '₹150',
          createdAt: Date.now()
        }
      ]);

      const rejectEvents = [];
      const onChange = (e) => {
        if (e?.detail?.type === 'orders' && e?.detail?.action === 'claim_rejected') {
          rejectEvents.push(e.detail);
        }
      };
      globalThis.window.addEventListener('quickbite_data_changed', onChange);

      dataService._lastOrdersSyncVersion = 'v-ready-1';
      globalThis.fetch = async () => ({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Internal Server Error' })
      });

      const assignedPickup = dataService.confirmOrderParcelPickup('#QB-5680', '2040', { riderLat: 12.7250, riderLng: 77.2810 });
      assert.equal(assignedPickup.success, true);
      const ackAssigned = await assignedPickup.serverPromise;
      assert.equal(ackAssigned.success, false);
      assert.equal(dataService._lastOrdersSyncVersion, 0, 'Network/500 rollback must reset _lastOrdersSyncVersion to 0');

      const rolledBackAssigned = dataService.getOrderById('#QB-5680');
      assert.equal(rolledBackAssigned.status, 'ready_for_pickup');
      assert.equal(rolledBackAssigned.riderPickupStage, 'going_to_restaurant');
      assert.equal(rolledBackAssigned.assignedRiderPin, '2040', 'Stage 1 rider assignment must be preserved on Stage 2 failure');
      assert.equal(rejectEvents[0]?.stillAssignedToRider, true, 'claim_rejected must flag stillAssignedToRider=true for Stage 1 orders');

      // Also verify unassigned order rollback clears assignedRiderPin back to null
      const unassignedPickup = dataService.confirmOrderParcelPickup('#QB-UNASSIGNED', '2040', { riderLat: 12.7250, riderLng: 77.2810 });
      const ackUnassigned = await unassignedPickup.serverPromise;
      assert.equal(ackUnassigned.success, false);
      const rolledBackUnassigned = dataService.getOrderById('#QB-UNASSIGNED');
      assert.equal(rolledBackUnassigned.status, 'ready_for_pickup');
      assert.equal(rolledBackUnassigned.assignedRiderPin, null, 'Unassigned Stage 2 rollback must clear assignedRiderPin');
      assert.equal(rejectEvents[1]?.stillAssignedToRider, false);

      globalThis.window.removeEventListener('quickbite_data_changed', onChange);
    } finally {
      dataService.sharedBroadcastChannel = prevChannel;
      dataService._lastOrdersSyncVersion = prevSyncVer;
      globalThis.fetch = origFetch;
      if (origWindow === undefined) delete globalThis.window;
      else globalThis.window = origWindow;
      globalThis.sessionStorage.removeItem('quickbite_rider_token');
      globalThis.localStorage.clear();
      restoreStorage();
    }
  });

  await t.test('2. syncOrdersFromSupabase does not latch _lastOrdersSyncVersion during 15s optimistic override and self-heals afterward', async () => {
    const restoreStorage = ensureStoragePolyfills();
    const origFetch = globalThis.fetch;
    const origWindow = globalThis.window;
    const prevSyncVer = dataService._lastOrdersSyncVersion;
    const prevSyncTime = dataService._lastOrdersSyncTime;
    const prevPortalType = dataService.portalType;
    const prevIsAuth = dataService.isStaffAuthorized;
    const prevChannel = dataService.sharedBroadcastChannel;

    try {
      globalThis.localStorage.clear();
      globalThis.window = new EventTarget();
      globalThis.sessionStorage.setItem('quickbite_rider_token', 'test-rider-token');
      dataService.sharedBroadcastChannel = { state: 'joined', send: async () => {} };
      dataService.portalType = 'delivery';
      dataService.isStaffAuthorized = () => true;
      dataService.saveRiders([{ id: 'rider-2040', name: 'Mateen khan', pin: '2040', status: 'online' }]);
      dataService.setActiveRiderPin('2040');

      const remoteReadyRow = {
        id: '#QB-5680',
        status: 'ready_for_pickup',
        status_label: 'Rider Going to Restaurant',
        step_index: 2,
        eta: '3 mins to reach restaurant',
        assigned_rider_pin: '2040',
        assigned_rider_name: 'Mateen khan',
        total: '₹199',
        is_paid_online: true,
        payment_status: 'Paid',
        payment_method: 'Online',
        address_details: { riderPickupStage: 'going_to_restaurant', distanceKm: 0.3 },
        created_at: Date.now() - 60000
      };

      // Local order has fresh _optimisticTimestamp pretending to be on_the_way while server still has ready_for_pickup
      dataService.saveOrders([{
        id: '#QB-5680',
        status: 'on_the_way',
        statusLabel: 'Rider is on the Way Towards You',
        stepIndex: 3,
        assignedRiderPin: '2040',
        assignedRiderName: 'Mateen khan',
        riderPickupStage: 'picked_up',
        _optimisticTimestamp: Date.now(),
        createdAt: Date.now() - 60000
      }]);

      const syncCalls = [];
      globalThis.fetch = async (_url, opts) => {
        const parsed = opts?.body ? JSON.parse(opts.body) : {};
        if (parsed.action === 'sync_orders') {
          syncCalls.push(parsed.sinceVersion);
          if (parsed.sinceVersion === 'v-ready-5680') {
            return { ok: true, status: 200, json: async () => ({ success: true, unchanged: true, version: 'v-ready-5680' }) };
          }
          return { ok: true, status: 200, json: async () => ({ success: true, orders: [remoteReadyRow], version: 'v-ready-5680', mode: 'recent' }) };
        }
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      };

      dataService._lastOrdersSyncVersion = 0;
      await dataService.syncOrdersFromSupabase(true);

      // During 15s optimistic window: local keeps on_the_way, AND _lastOrdersSyncVersion MUST stay 0!
      assert.equal(dataService.getOrderById('#QB-5680').status, 'on_the_way');
      assert.equal(dataService._lastOrdersSyncVersion, 0, '_lastOrdersSyncVersion must NOT be latched to v-ready-5680 while preserving optimistic local status');

      // Once 15s optimistic window expires, next sync must send sinceVersion: 0 and heal back to ready_for_pickup
      const list = dataService.getOrders();
      list[0]._optimisticTimestamp = Date.now() - 20000;
      dataService.saveOrders(list);

      await dataService.syncOrdersFromSupabase(true);
      assert.deepEqual(syncCalls, [0, 0], 'Both syncs must send sinceVersion: 0 so server does not short-circuit with unchanged: true');
      const healed = dataService.getOrderById('#QB-5680');
      assert.equal(healed.status, 'ready_for_pickup', 'Expired optimistic on_the_way must heal back to server ready_for_pickup');
      assert.equal(healed.riderPickupStage, 'going_to_restaurant');
      assert.equal(dataService._lastOrdersSyncVersion, 'v-ready-5680', 'Once reconciled with server, _lastOrdersSyncVersion can safely latch');
    } finally {
      dataService.sharedBroadcastChannel = prevChannel;
      dataService._lastOrdersSyncVersion = prevSyncVer;
      dataService._lastOrdersSyncTime = prevSyncTime;
      dataService.portalType = prevPortalType;
      dataService.isStaffAuthorized = prevIsAuth;
      globalThis.fetch = origFetch;
      if (origWindow === undefined) delete globalThis.window;
      else globalThis.window = origWindow;
      globalThis.sessionStorage.removeItem('quickbite_rider_token');
      globalThis.localStorage.clear();
      restoreStorage();
    }
  });

  await t.test('3. updateOrderStatus resets _lastOrdersSyncVersion = 0 on 400 claim_order rejection so sync heals ready_for_pickup', async () => {
    const restoreStorage = ensureStoragePolyfills();
    const origFetch = globalThis.fetch;
    const origWindow = globalThis.window;
    const prevSyncVer = dataService._lastOrdersSyncVersion;
    const prevPortalType = dataService.portalType;
    const prevIsAuth = dataService.isStaffAuthorized;
    const prevChannel = dataService.sharedBroadcastChannel;

    try {
      globalThis.localStorage.clear();
      globalThis.window = new EventTarget();
      globalThis.sessionStorage.setItem('quickbite_rider_token', 'test-rider-token');
      dataService.sharedBroadcastChannel = { state: 'joined', send: async () => {} };
      dataService.portalType = 'delivery';
      dataService.isStaffAuthorized = () => true;
      dataService.saveRiders([{ id: 'rider-2040', name: 'Mateen khan', pin: '2040', status: 'online' }]);
      dataService.setActiveRiderPin('2040');

      dataService.saveOrders([{
        id: '#QB-5680',
        status: 'on_the_way',
        statusLabel: 'Rider is on the Way Towards You',
        stepIndex: 3,
        assignedRiderPin: '2040',
        assignedRiderName: 'Mateen khan',
        riderPickupStage: 'picked_up',
        createdAt: Date.now() - 120000
      }]);

      dataService._lastOrdersSyncVersion = 'v-ready-5680';
      const capturedSinceVersions = [];
      globalThis.fetch = async (_url, opts) => {
        const parsed = opts?.body ? JSON.parse(opts.body) : {};
        if (parsed.action === 'update_status') {
          return {
            ok: false,
            status: 400,
            json: async () => ({ error: 'Forbidden: Use claim_order to pick up orders from the kitchen' })
          };
        }
        if (parsed.action === 'sync_orders') {
          capturedSinceVersions.push(parsed.sinceVersion);
          if (parsed.sinceVersion === 'v-ready-5680') {
            return { ok: true, status: 200, json: async () => ({ success: true, unchanged: true, version: 'v-ready-5680' }) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              version: 'v-ready-5680',
              mode: 'recent',
              orders: [{
                id: '#QB-5680',
                status: 'ready_for_pickup',
                status_label: 'Rider Going to Restaurant',
                step_index: 2,
                assigned_rider_pin: '2040',
                assigned_rider_name: 'Mateen khan',
                address_details: { riderPickupStage: 'going_to_restaurant' },
                created_at: Date.now() - 120000
              }]
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      };

      const updateRes = dataService.updateOrderStatus('#QB-5680', 'delivered', 'rider', {
        assignedRiderPin: '2040',
        cashCollected: 0,
        isPaidOnline: true
      });
      await assert.rejects(
        () => updateRes.serverPromise,
        /Use claim_order to pick up orders from the kitchen/
      );
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(capturedSinceVersions[0], 0, 'Rejection sync must send sinceVersion: 0 rather than cached version');
      const healed = dataService.getOrderById('#QB-5680');
      assert.equal(healed.status, 'ready_for_pickup', 'Rejected delivery must sync order back to ready_for_pickup');
      assert.equal(healed.riderPickupStage, 'going_to_restaurant');
    } finally {
      dataService.sharedBroadcastChannel = prevChannel;
      dataService._lastOrdersSyncVersion = prevSyncVer;
      dataService.portalType = prevPortalType;
      dataService.isStaffAuthorized = prevIsAuth;
      globalThis.fetch = origFetch;
      if (origWindow === undefined) delete globalThis.window;
      else globalThis.window = origWindow;
      globalThis.sessionStorage.removeItem('quickbite_rider_token');
      globalThis.localStorage.clear();
      restoreStorage();
    }
  });

  await t.test('4. delivery.js guards pickup transition, confirm modal opening, and manual refresh sync version', () => {
    assert.match(deliveryJs, /const\s+inFlightPickupOrderIds\s*=\s*new\s+Set\(\);/, 'delivery.js must track inFlightPickupOrderIds');
    assert.match(
      deliveryJs,
      /const\s+isConfirmingThisPickup\s*=\s*inFlightPickupOrderIds\.has\(normOrdId\(order\.id\)\);\s*if\s*\(dataService\.isOrderGoingToRestaurant\(order\)\s*\|\|\s*isConfirmingThisPickup\)/,
      'renderPortal must keep Stage 1 card visible with Confirming Pickup... while claim_order is in flight'
    );
    assert.match(
      deliveryJs,
      /\['delivered',\s*'undelivered',\s*'cancelled',\s*'ready_for_pickup'\]\.includes\(freshConfirm\.status\)/,
      'renderPortal must auto-close confirm modal if order reverts to ready_for_pickup'
    );
    assert.match(
      deliveryJs,
      /function\s+openDeliveryConfirmModal\(orderId\)[\s\S]*?if\s*\(order\.status\s*!==\s*'on_the_way'\)/,
      'openDeliveryConfirmModal must reject orders whose status is not on_the_way'
    );
    assert.match(
      deliveryJs,
      /errMsgLower\.includes\('claim_order'\)[\s\S]*?closeConfirmModal\(\);[\s\S]*?dataService\._lastOrdersSyncVersion\s*=\s*0;/,
      'formConfirmDelivered must close modal and reset _lastOrdersSyncVersion on claim_order rejection'
    );
  });
});
