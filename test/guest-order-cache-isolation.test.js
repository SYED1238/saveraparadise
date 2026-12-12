import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { dataService } from '../dataService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function makeStorageMock() {
  const store = new Map();
  return {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    clear() { store.clear(); },
    key(i) { return Array.from(store.keys())[i] ?? null; },
    get length() { return store.size; }
  };
}

describe('GUEST ORDER CACHE ISOLATION & STALE TRACKER RECONCILIATION', () => {
  test('1. Staff syncOrdersFromSupabase never writes tracking tokens to quickbite_tracking_tokens, tags _staffSynced, and scrubs pre-existing leaked tokens', async () => {
    const prevLS = globalThis.localStorage;
    const prevSS = globalThis.sessionStorage;
    const prevPortalType = dataService.portalType;
    const prevStaffAuth = dataService.isStaffAuthorized;
    const prevOrderAction = dataService._orderAction;
    const prevOrdersCache = dataService.ordersCache;
    const prevLastSync = dataService._lastOrdersSyncTime;
    const prevInFlight = dataService._isSyncingOrders;

    const ls = makeStorageMock();
    const ss = makeStorageMock();
    globalThis.localStorage = ls;
    globalThis.sessionStorage = ss;

    try {
      // Simulate pre-existing leaked token from old staff sync AND one genuine device-placed customer order
      ls.setItem('quickbite_my_order_ids', JSON.stringify(['#QB-MY-OWN']));
      ls.setItem('quickbite_tracking_tokens', JSON.stringify({
        '#QB-4922': 'leaked-token-4922',
        '#QB-MY-OWN': 'my-own-token'
      }));
      ls.setItem('quickbite_orders', JSON.stringify([
        { id: '#QB-MY-OWN', status: 'cooking', createdAt: Date.now() }
      ]));
      dataService.ordersCache = null;
      dataService.portalType = 'admin';
      dataService.isStaffAuthorized = () => true;
      dataService._lastOrdersSyncTime = 0;
      dataService._isSyncingOrders = null;

      dataService._orderAction = async (action) => {
        if (action === 'sync_orders') {
          return {
            success: true,
            orders: [
              {
                id: '#QB-4922',
                created_at: Date.now() - 3600000,
                user_id: 'uid-other-customer',
                customer_name: 'Other Customer',
                customer_phone: '9876543210',
                status: 'on_the_way',
                status_label: 'Out for Delivery',
                tracking_token: 'secret-token-4922'
              },
              {
                id: '#QB-MY-OWN',
                created_at: Date.now() - 600000,
                user_id: 'uid-admin-personal',
                customer_name: 'Admin Own Test',
                customer_phone: '9111111111',
                status: 'cooking',
                status_label: 'Preparing',
                tracking_token: 'my-own-token'
              }
            ]
          };
        }
        return { success: true };
      };

      await dataService.syncOrdersFromSupabase(true);

      const savedTokens = JSON.parse(ls.getItem('quickbite_tracking_tokens') || '{}');
      assert.equal(savedTokens['#QB-4922'], undefined, 'Staff sync must scrub leaked token for staff-discovered order');
      assert.equal(savedTokens['#QB-MY-OWN'], 'my-own-token', 'Staff sync must preserve genuine customer-placed token');

      const cachedOrders = dataService.getOrders();
      const staffDiscovered = cachedOrders.find(o => o.id === '#QB-4922');
      const ownOrder = cachedOrders.find(o => o.id === '#QB-MY-OWN');
      assert.equal(staffDiscovered?._staffSynced, true, 'Staff-discovered order must be tagged _staffSynced');
      assert.equal(staffDiscovered?.trackingToken, null, 'Staff-discovered order must not expose trackingToken');
      assert.ok(!ownOrder?._staffSynced, 'Order placed on this device must not be tagged _staffSynced');
    } finally {
      dataService.portalType = prevPortalType;
      dataService.isStaffAuthorized = prevStaffAuth;
      dataService._orderAction = prevOrderAction;
      dataService.ordersCache = prevOrdersCache;
      dataService._lastOrdersSyncTime = prevLastSync;
      dataService._isSyncingOrders = prevInFlight;
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
      if (prevSS === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = prevSS;
    }
  });

  test('2. isOrderForCustomer isolates _staffSynced orders from guests and phone matches while keeping logged-in owner access', () => {
    const prevLS = globalThis.localStorage;
    const ls = makeStorageMock();
    globalThis.localStorage = ls;

    try {
      ls.setItem('quickbite_my_order_ids', JSON.stringify(['#QB-4922']));
      ls.setItem('quickbite_tracking_tokens', JSON.stringify({ '#QB-4922': 'tok-4922' }));

      const staffSyncedOrder = {
        id: '#QB-4922',
        userId: 'uid-alice',
        customerEmail: 'alice@example.com',
        customerPhone: '9876543210',
        _staffSynced: true
      };

      // Guest (not logged in) must NEVER match _staffSynced order, even with matching phone or my_order_ids
      assert.equal(dataService.isOrderForCustomer(staffSyncedOrder, null, null, null), false);
      assert.equal(dataService.isOrderForCustomer(staffSyncedOrder, null, '', '9876543210'), false);

      // Different logged-in user must NEVER match
      assert.equal(dataService.isOrderForCustomer(staffSyncedOrder, 'uid-bob', 'bob@example.com', '9876543210'), false);

      // Actual logged-in customer DOES match
      assert.equal(dataService.isOrderForCustomer(staffSyncedOrder, 'uid-alice', 'alice@example.com', '9876543210'), true);
    } finally {
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
    }
  });

  test('3. getMyOrderIds prioritizes active and newest order IDs ahead of 60+ older tokens', () => {
    const prevLS = globalThis.localStorage;
    const prevOrdersCache = dataService.ordersCache;
    const ls = makeStorageMock();
    globalThis.localStorage = ls;

    try {
      const oldTokens = {};
      const oldIds = [];
      for (let i = 1; i <= 75; i++) {
        const id = `#QB-OLD-${i}`;
        oldIds.push(id);
        oldTokens[id] = `tok-${i}`;
      }
      // Put active order at the very end of localStorage maps
      oldIds.push('#QB-ACTIVE-99');
      oldTokens['#QB-ACTIVE-99'] = 'tok-99';

      ls.setItem('quickbite_my_order_ids', JSON.stringify(oldIds));
      ls.setItem('quickbite_tracking_tokens', JSON.stringify(oldTokens));
      ls.setItem('quickbite_orders', JSON.stringify([
        { id: '#QB-ACTIVE-99', status: 'on_the_way', createdAt: Date.now() }
      ]));
      dataService.ordersCache = null;

      const prioritized = dataService.getMyOrderIds();
      assert.equal(prioritized[0], '#QB-ACTIVE-99', 'Active order must be first so server .slice(0, 60) never truncates it');
      assert.equal(prioritized[1], '#QB-OLD-75', 'Newest historical IDs must follow active orders');
      assert.equal(prioritized.length, 76);
    } finally {
      dataService.ordersCache = prevOrdersCache;
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
    }
  });

  test('4. syncCustomerOrdersFromSupabase reconciles stale cached active orders to delivered with authoritative delivered_at timestamp', async () => {
    const prevLS = globalThis.localStorage;
    const prevPortalType = dataService.portalType;
    const prevOrdersCache = dataService.ordersCache;
    const prevOrderAction = dataService._orderAction;
    const prevGetSession = dataService._getAuthenticatedSupabaseSession;
    const prevSyncOffline = dataService.syncOfflinePendingOrders;
    const prevLastSync = dataService._lastCustomerOrdersSyncTime;
    const prevInFlight = dataService._isSyncingCustomerOrders;
    const prevNotify = dataService.notifyChange;

    const ls = makeStorageMock();
    globalThis.localStorage = ls;

    try {
      const createdTs = Date.now() - 3.6 * 60 * 60 * 1000;
      const deliveredTs = Date.now() - 3.2 * 60 * 60 * 1000;

      ls.setItem('quickbite_orders', JSON.stringify([
        {
          id: '#QB-4922',
          status: 'on_the_way',
          statusLabel: 'Out for Delivery',
          stepIndex: 3,
          createdAt: createdTs,
          trackingToken: 'tok-4922'
        }
      ]));
      ls.setItem('quickbite_my_order_ids', JSON.stringify(['#QB-4922']));
      ls.setItem('quickbite_tracking_tokens', JSON.stringify({ '#QB-4922': 'tok-4922' }));

      dataService.ordersCache = null;
      dataService.portalType = 'customer';
      dataService._lastCustomerOrdersSyncTime = 0;
      dataService._isSyncingCustomerOrders = null;
      dataService._getAuthenticatedSupabaseSession = async () => null;
      dataService.syncOfflinePendingOrders = async () => {};

      const emittedEvents = [];
      dataService.notifyChange = (type, extra = {}) => {
        emittedEvents.push({ type, ...extra });
      };

      dataService._orderAction = async (action) => {
        if (action === 'track_orders') {
          return {
            success: true,
            orders: [
              {
                id: '#QB-4922',
                created_at: createdTs,
                delivered_at: deliveredTs,
                updated_at: deliveredTs,
                status: 'delivered',
                status_label: 'Delivered',
                step_index: 4,
                tracking_token: 'tok-4922'
              }
            ]
          };
        }
        return { success: true };
      };

      await dataService.syncCustomerOrdersFromSupabase(null, null, null, true);

      const activeAfter = dataService.getCustomerActiveOrders(null, null, null);
      assert.equal(activeAfter.length, 0, 'Delivered order must be cleared from active customer orders');

      const updatedOrder = dataService.getOrderById('#QB-4922');
      assert.equal(updatedOrder?.status, 'delivered');
      assert.equal(updatedOrder?.deliveredAt, deliveredTs);

      const statusEvt = emittedEvents.find(e => e.action === 'status_updated' && e.orderId === '#QB-4922');
      assert.ok(statusEvt, 'status_updated notification should fire with authoritative server timestamp');
      assert.equal(statusEvt.timestamp, deliveredTs, 'Event timestamp must use delivered_at so stale confetti/toast is suppressed');
    } finally {
      dataService.portalType = prevPortalType;
      dataService.ordersCache = prevOrdersCache;
      dataService._orderAction = prevOrderAction;
      dataService._getAuthenticatedSupabaseSession = prevGetSession;
      dataService.syncOfflinePendingOrders = prevSyncOffline;
      dataService._lastCustomerOrdersSyncTime = prevLastSync;
      dataService._isSyncingCustomerOrders = prevInFlight;
      dataService.notifyChange = prevNotify;
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
    }
  });

  test('5. syncCustomerOrdersFromSupabase prunes stale unverified active orders when guest has no session or tracking tokens', async () => {
    const prevLS = globalThis.localStorage;
    const prevPortalType = dataService.portalType;
    const prevOrdersCache = dataService.ordersCache;
    const prevGetSession = dataService._getAuthenticatedSupabaseSession;
    const prevSyncOffline = dataService.syncOfflinePendingOrders;
    const prevLastSync = dataService._lastCustomerOrdersSyncTime;
    const prevInFlight = dataService._isSyncingCustomerOrders;
    const prevNotify = dataService.notifyChange;

    const ls = makeStorageMock();
    globalThis.localStorage = ls;

    try {
      ls.setItem('quickbite_orders', JSON.stringify([
        {
          id: '#QB-GHOST-1',
          status: 'on_the_way',
          customerPhone: '9876543210',
          createdAt: Date.now() - 10 * 60 * 1000
        }
      ]));
      dataService.ordersCache = null;
      dataService.portalType = 'customer';
      dataService._lastCustomerOrdersSyncTime = 0;
      dataService._isSyncingCustomerOrders = null;
      dataService._getAuthenticatedSupabaseSession = async () => null;
      dataService.syncOfflinePendingOrders = async () => {};
      dataService.notifyChange = () => {};

      await dataService.syncCustomerOrdersFromSupabase(null, null, '9876543210', true);

      assert.equal(dataService.getOrderById('#QB-GHOST-1'), null, 'Unverified stale active order must be pruned when guest has no session or tracking token');
    } finally {
      dataService.portalType = prevPortalType;
      dataService.ordersCache = prevOrdersCache;
      dataService._getAuthenticatedSupabaseSession = prevGetSession;
      dataService.syncOfflinePendingOrders = prevSyncOffline;
      dataService._lastCustomerOrdersSyncTime = prevLastSync;
      dataService._isSyncingCustomerOrders = prevInFlight;
      dataService.notifyChange = prevNotify;
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
    }
  });

  test('6. main.js wires guest startup sync, tracker background refresh, _staffSynced exclusion, and terminal alert suppression', () => {
    const mainJs = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
    assert.match(mainJs, /orders\.find\(o => o && !o\._staffSynced && String\(o\.id \|\| ''\)\.replace\(\/\^#\/, ''\) === cleanTargetId\)/);
    assert.match(mainJs, /orders\.find\(o => o && !o\._staffSynced && String\(o\.id \|\| ''\)\.replace\(\/\^#\/, ''\) === cleanOpenId\)/);
    assert.match(mainJs, /!options\?\.skipBackgroundSync/);
    assert.match(mainJs, /order\.status === 'delivered'\s*\?\s*\(order\.deliveredAt/);
    assert.match(mainJs, /const hasCachedActive = typeof dataService\.getCustomerActiveOrders === 'function'[\s\S]*?dataService\.syncCustomerActiveOrders\(false\)/);
  });
});
