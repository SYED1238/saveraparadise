/**
 * Deep Audit Regression Suite for Corners Multi-Counter Architecture Fixes
 * Verifies Dual-API parity (api/ <-> functions/api/), corner settlement SQL schema,
 * checkout token routing, Cashfree payment promotion, Outside Corner rider pickup geofence,
 * dataService offline/merge/distance fixes, 4-6 digit passcode lock, and Android/Portal guards.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const MOCK_ENV = {
  SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!',
  ADMIN_PIN: '8899',
  OWNER_PIN: '9900'
};

function createNodeCaller() {
  return async (handler, token, payload) => {
    const resState = { statusCode: 200, body: null };
    const req = {
      method: 'POST',
      headers: {
        origin: 'https://saveraparadise.com',
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: payload
    };
    const res = {
      setHeader: () => {},
      status: (c) => { resState.statusCode = c; return res; },
      json: (b) => { resState.body = b; return res; },
      end: () => res
    };
    await handler(req, res);
    return resState;
  };
}

function createCfCaller(env = MOCK_ENV) {
  return async (handler, url, token, payload) => {
    const req = new Request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://saveraparadise.com',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
      },
      body: JSON.stringify(payload)
    });
    const resp = await handler({ request: req, env });
    return { statusCode: resp.status, body: await resp.json() };
  };
}

function createStorageMock(prefix = '') {
  const map = new Map();
  return {
    getItem: (k) => (map.has(prefix + String(k)) ? map.get(prefix + String(k)) : null),
    setItem: (k, v) => map.set(prefix + String(k), String(v)),
    removeItem: (k) => map.delete(prefix + String(k)),
    clear: () => map.clear(),
    key: (i) => Array.from(map.keys())[i]?.slice(prefix.length) ?? null,
    get length() { return map.size; }
  };
}

test('DEEP AUDIT REGRESSION SUITE: CORNERS MULTI-COUNTER & DUAL-API FIXES', async (t) => {
  const prevSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = MOCK_ENV.SESSION_SECRET;

  try {
    await t.test('1. Dual-API admin-store: mark_corner_paid exact SQL columns & corner_get_portal_data daily auto-restock', async () => {
      const apiAdminStore = (await import('../api/admin-store.js')).default;
      const { onRequest: cfAdminStore } = await import('../functions/api/admin-store.js');
      const { createAdminToken: apiCreateToken } = await import('../api/_auth.js');
      const { createAdminToken: cfCreateToken } = await import('../functions/api/_auth.js');

      const apiOwnerToken = apiCreateToken(undefined, 'owner');
      const cfOwnerToken = cfCreateToken(undefined, 'owner', MOCK_ENV);
      const apiCornerToken = apiCreateToken(undefined, 'corner', { cornerId: 'fast-food' });
      const cfCornerToken = cfCreateToken(undefined, 'corner', MOCK_ENV, { cornerId: 'fast-food' });

      const callNode = createNodeCaller();
      const callCf = createCfCaller();

      const markPaidPayload = {
        action: 'mark_corner_paid',
        cornerId: 'fast-food',
        paymentMethod: 'upi',
        payoutRef: 'UTR9988',
        note: 'Evening settlement',
        simulateCorners: [
          {
            id: 'fast-food',
            name: 'Fast Food Corner',
            corner_type: 'outside',
            default_software_fee: 50
          }
        ],
        simulateOrders: [
          {
            id: '#QB-901',
            status: 'delivered',
            created_at: 1700000000000,
            items: [
              { id: 'ff-momo', name: 'Momos', quantity: 2, price: 100, cornerId: 'fast-food', cornerPrice: 80, ownerMarkup: 20 }
            ],
            address_details: {
              cornerAccounting: {
                'fast-food': {
                  cornerBaseTotal: 160,
                  ownerMarkupTotal: 40,
                  cornerDeduction: 10,
                  ownerDeduction: 10,
                  netCornerShare: 150,
                  netOwnerMarkup: 30
                }
              }
            },
            settled_corners: {}
          }
        ],
        simulatePricing: [],
        simulatePayouts: []
      };

      const [nodePaid, cfPaid] = await Promise.all([
        callNode(apiAdminStore, apiOwnerToken, markPaidPayload),
        callCf(cfAdminStore, 'https://saveraparadise.com/api/admin-store', cfOwnerToken, markPaidPayload)
      ]);

      for (const res of [nodePaid, cfPaid]) {
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        const p = res.body.payout;
        // Exact live PostgreSQL public.corner_payouts column names
        assert.equal(p.corner_id, 'fast-food');
        assert.equal(p.period_from, 1700000000000);
        assert.equal(p.period_to, 1700000000000);
        assert.deepEqual(p.order_ids, ['#QB-901']);
        assert.equal(p.order_count, 1);
        assert.equal(p.item_count, 2);
        assert.equal(p.corner_gross_sales, 160);
        assert.equal(p.coupon_deduction, 10);
        assert.equal(p.net_corner_share, 150);
        assert.equal(p.owner_markup_earned, 30);
        assert.equal(p.software_fee, 50);
        assert.equal(p.net_paid, 100);
        assert.equal(p.payment_method, 'upi');
        assert.equal(p.notes, 'Ref: UTR9988 • Evening settlement');
        // Backwards-compatible aliases kept on HTTP response
        assert.equal(p.gross_corner_sales, 160);
        assert.equal(p.coupon_deduction_corner, 10);
        // Non-existent SQL columns must NOT be emitted
        assert.equal(p.period_start, undefined);
        assert.equal(p.period_end, undefined);
        assert.equal(p.payout_ref, undefined);
        assert.equal(p.note, undefined);
      }

      const portalDataPayload = {
        action: 'corner_get_portal_data',
        cornerId: 'fast-food',
        simulateCorners: [
          { id: 'fast-food', name: 'Fast Food Corner', corner_type: 'outside', is_open_by_corner: true, is_enabled_by_kitchen: true }
        ],
        simulateDishes: [
          {
            id: 'ff-today-stale',
            corner_id: 'fast-food',
            name: 'Stale Today Out Dish',
            in_stock: false,
            stock_out_mode: 'today',
            stock_out_date: '2020-01-01',
            corner_price: 80
          },
          {
            id: 'ff-manual',
            corner_id: 'fast-food',
            name: 'Manual Out Dish',
            in_stock: false,
            stock_out_mode: 'manual',
            corner_price: 90
          }
        ],
        simulatePricing: [
          { dish_id: 'ff-today-stale', corner_id: 'fast-food', corner_price: 80, owner_markup: 20 },
          { dish_id: 'ff-manual', corner_id: 'fast-food', corner_price: 90, owner_markup: 20 }
        ]
      };

      const [nodePortal, cfPortal] = await Promise.all([
        callNode(apiAdminStore, apiCornerToken, portalDataPayload),
        callCf(cfAdminStore, 'https://saveraparadise.com/api/admin-store', cfCornerToken, portalDataPayload)
      ]);

      for (const res of [nodePortal, cfPortal]) {
        assert.equal(res.statusCode, 200);
        const staleDish = res.body.dishes.find(d => d.id === 'ff-today-stale');
        const manualDish = res.body.dishes.find(d => d.id === 'ff-manual');
        assert.equal(staleDish.inStock, true, 'Stale "today" stock-out must auto-restock when resolveEffectiveDishInStock receives null');
        assert.equal(manualDish.inStock, false, '"manual" stock-out must remain out of stock');
      }
    });

    await t.test('2. Dual-API checkout token routing & _cashfree recordVerifiedCashfreePayment outside_only -> pending', async () => {
      const apiCheckout = (await import('../api/checkout.js')).default;
      const { onRequest: cfCheckout } = await import('../functions/api/checkout.js');
      const { verifySignedPayload: apiVerifySigned } = await import('../api/_auth.js');
      const { verifySignedPayload: cfVerifySigned } = await import('../functions/api/_auth.js');
      const { recordVerifiedCashfreePayment: apiRecordPayment } = await import('../api/_cashfree.js');
      const { recordVerifiedCashfreePayment: cfRecordPayment } = await import('../functions/api/_cashfree.js');

      const callNode = createNodeCaller();
      const callCf = createCfCaller();

      const checkoutPayload = {
        items: [{ id: 'ff-momos', name: 'Momos', quantity: 2, price: 100 }],
        deliveryLat: 12.7300,
        deliveryLng: 77.2850,
        catalogDishes: [{ id: 'ff-momos', name: 'Momos', price: 100, in_stock: true, corner_id: 'fast-food' }],
        simulateCorners: [
          {
            id: 'fast-food',
            name: 'Fast Food Corner',
            corner_type: 'outside',
            is_enabled_by_kitchen: true,
            is_open_by_corner: true,
            lat: 12.7260,
            lng: 77.2820
          }
        ],
        simulateCornerPricing: [{ dish_id: 'ff-momos', corner_id: 'fast-food', corner_price: 80, owner_markup: 20 }]
      };

      const [nodeRes, cfRes] = await Promise.all([
        callNode(apiCheckout, null, checkoutPayload),
        callCf(cfCheckout, 'https://saveraparadise.com/api/checkout', null, checkoutPayload)
      ]);

      assert.equal(nodeRes.statusCode, 200);
      assert.equal(cfRes.statusCode, 200);

      const nodeDecoded = apiVerifySigned(nodeRes.body.checkoutToken);
      const cfDecoded = cfVerifySigned(cfRes.body.checkoutToken, MOCK_ENV);

      for (const decoded of [nodeDecoded, cfDecoded]) {
        assert.ok(decoded.routing, 'checkoutToken payload must include routing metadata');
        assert.equal(decoded.routing.orderScope, 'outside_only');
        assert.equal(decoded.routing.pickupLocationType, 'outside_corner');
        assert.equal(decoded.routing.pickupCornerId, 'fast-food');
        assert.equal(decoded.routing.hasMainOrPersonalItems, false);
        assert.deepEqual(decoded.routing.outsideCornerIds, ['fast-food']);
        assert.equal(decoded.routing.cornerStatuses['fast-food']?.status, 'pending');
      }

      // Mock Supabase client for recordVerifiedCashfreePayment across both api/ and functions/api/
      const createMockSb = (rows) => {
        const state = rows.map(r => ({ ...r }));
        return {
          state,
          from(table) {
            assert.equal(table, 'orders');
            const ctx = { filters: {}, orExpr: '', updatePayload: null };
            const matchRow = () => state.find(r => {
              const eqOk = Object.entries(ctx.filters).every(([k, v]) => r[k] === v);
              if (!eqOk) return false;
              if (!ctx.orExpr) return true;
              return ctx.orExpr.split(',').some(clause => {
                const m = clause.trim().match(/^([^.]+)\.eq\.(.+)$/);
                return m ? String(r[m[1]] ?? '') === m[2] : false;
              });
            }) || null;
            const builder = {
              select() { return builder; },
              update(payload) { ctx.updatePayload = payload; return builder; },
              eq(col, val) { ctx.filters[col] = val; return builder; },
              or(expr) { ctx.orExpr = String(expr || ''); return builder; },
              limit() { return builder; },
              order() { return builder; },
              async maybeSingle() {
                const match = matchRow();
                if (ctx.updatePayload && match) {
                  Object.assign(match, ctx.updatePayload);
                }
                return { data: match ? { ...match } : null, error: null };
              },
              async single() {
                return builder.maybeSingle();
              }
            };
            return builder;
          }
        };
      };

      for (const fn of [apiRecordPayment, cfRecordPayment]) {
        const mockSb = createMockSb([
          {
            id: '#QB-550',
            cf_order_id: 'cf_550',
            status: 'pending_payment',
            order_scope: 'outside_only',
            corner_statuses: { 'fast-food': { status: 'pending' } }
          },
          {
            id: '#QB-551',
            cf_order_id: 'cf_551',
            status: 'pending_payment',
            order_scope: 'main_only'
          }
        ]);

        const rOutside = await fn({
          cfOrderId: 'cf_550',
          cfPaymentId: 'pay_550',
          paymentAmount: 200,
          cleanOrderId: '#QB-550',
          env: MOCK_ENV,
          sb: mockSb
        });
        assert.equal(rOutside.updated, true);
        assert.equal(rOutside.order.status, 'pending', 'outside_only online orders must promote from pending_payment to pending (waiting corner acceptance)');
        assert.equal(rOutside.order.status_label, 'Waiting for Corner Acceptance');

        const rMain = await fn({
          cfOrderId: 'cf_551',
          cfPaymentId: 'pay_551',
          paymentAmount: 220,
          cleanOrderId: '#QB-551',
          env: MOCK_ENV,
          sb: mockSb
        });
        assert.equal(rMain.updated, true);
        assert.equal(rMain.order.status, 'accepted', 'main_only online orders must still promote from pending_payment to accepted');
      }
    });

    await t.test('3. Dual-API order-action claim_order enforces 3km pickup geofence around Outside Corner coordinates', async () => {
      const apiOrderAction = (await import('../api/order-action.js')).default;
      const { onRequest: cfOrderAction } = await import('../functions/api/order-action.js');
      const { createAdminToken: apiCreateToken } = await import('../api/_auth.js');
      const { createAdminToken: cfCreateToken } = await import('../functions/api/_auth.js');

      const apiRiderToken = apiCreateToken(undefined, 'rider', { riderPin: '2233' });
      const cfRiderToken = cfCreateToken(undefined, 'rider', MOCK_ENV, { riderPin: '2233' });
      const callNode = createNodeCaller();
      const callCf = createCfCaller();

      // Corner ~5.58km north of Savera Restaurant (12.7248, 77.2812)
      const outsideCorners = [
        { id: 'fast-food', name: 'Remote Fast Food Corner', corner_type: 'outside', lat: 12.7750, lng: 77.2812 }
      ];
      const baseOrders = [
        {
          id: '#QB-910',
          status: 'ready_for_pickup',
          pickup_location_type: 'outside_corner',
          pickup_corner_id: 'fast-food',
          order_scope: 'outside_only',
          assigned_rider_pin: '2233',
          assigned_rider_name: 'Rider One',
          pickup_code: '9101',
          items: [{ id: 'ff-momo', name: 'Momos', quantity: 1, price: 100, cornerId: 'fast-food' }]
        }
      ];

      // At Savera Restaurant coords (5.58km away from corner) -> 403 blocked!
      const farPayload = {
        action: 'claim_order',
        orderId: '#QB-910',
        riderLat: 12.7248,
        riderLng: 77.2812,
        simulateOrders: baseOrders.map(o => ({ ...o })),
        simulateCorners: outsideCorners
      };

      const [nodeFar, cfFar] = await Promise.all([
        callNode(apiOrderAction, apiRiderToken, farPayload),
        callCf(cfOrderAction, 'https://saveraparadise.com/api/order-action', cfRiderToken, farPayload)
      ]);
      assert.equal(nodeFar.statusCode, 403, 'Node claim_order must reject rider at restaurant when order pickup is far Outside Corner');
      assert.equal(cfFar.statusCode, 403, 'CF claim_order must reject rider at restaurant when order pickup is far Outside Corner');

      // Near Outside Corner (5.59km from Savera Restaurant, ~11m from corner) -> 200 allowed!
      const nearPayload = {
        action: 'claim_order',
        orderId: '#QB-910',
        riderLat: 12.7751,
        riderLng: 77.2812,
        simulateOrders: baseOrders.map(o => ({ ...o })),
        simulateCorners: outsideCorners
      };

      const [nodeNear, cfNear] = await Promise.all([
        callNode(apiOrderAction, apiRiderToken, nearPayload),
        callCf(cfOrderAction, 'https://saveraparadise.com/api/order-action', cfRiderToken, nearPayload)
      ]);
      assert.equal(nodeNear.statusCode, 200, 'Node claim_order must allow rider within 3km of Outside Corner');
      assert.equal(cfNear.statusCode, 200, 'CF claim_order must allow rider within 3km of Outside Corner');
      assert.equal(nodeNear.body.order.status, 'on_the_way');
      assert.equal(cfNear.body.order.status, 'on_the_way');
    });

    await t.test('4. dataService fixes: Outside Corner pickup geofence, custom straight distance target, saveSettings merge, outside_only addOrder', async () => {
      const origLocal = globalThis.localStorage;
      const origSess = globalThis.sessionStorage;
      const origFetch = globalThis.fetch;
      const origWindow = globalThis.window;

      globalThis.localStorage = createStorageMock();
      globalThis.sessionStorage = createStorageMock('sess_');
      // Import dataService before setting globalThis.window
      const { dataService } = await import('../dataService.js');
      const { supabase } = await import('../supabaseClient.js');
      globalThis.window = new EventTarget();
      globalThis.fetch = async (_url, opts) => {
        const body = opts?.body ? JSON.parse(opts.body) : {};
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            order: { id: body.orderId || '#QB-NEW', status: body.status || 'on_the_way' }
          })
        };
      };

      try {
        globalThis.localStorage.clear();
        globalThis.sessionStorage.setItem('quickbite_rider_token', 'test-rider-token');

        // Custom target distance vs restaurant default
        const toCornerDist = dataService.calculateStraightDistance(12.7751, 77.2812, 12.7750, 77.2812);
        const toRestaurantDist = dataService.calculateStraightDistance(12.7751, 77.2812);
        assert.ok(toCornerDist < 0.05, 'Distance to explicit Outside Corner coordinates should be < 50m');
        assert.ok(toRestaurantDist > 5.0, 'Default restaurant distance from corner coords should be > 5km');

        // Outside Corner pickup geofence via confirmOrderParcelPickup
        localStorage.setItem('quickbite_corners', JSON.stringify([
          { id: 'fast-food', name: 'Remote Fast Food Corner', cornerType: 'outside', isEnabledByKitchen: true, isOpenByCorner: true, lat: 12.7750, lng: 77.2812 }
        ]));
        localStorage.setItem('quickbite_dishes', JSON.stringify([
          { id: 'ff-momo', name: 'Momos', price: 100, cornerId: 'fast-food', inStock: true }
        ]));
        dataService.saveRiders([
          { id: 'rider-2233', name: 'Rider One', pin: '2233', status: 'online', vehicle: 'Bike', maxActiveOrders: 2 }
        ]);
        dataService.saveOrders([
          {
            id: '#QB-911',
            pickupCode: '9111',
            status: 'ready_for_pickup',
            orderScope: 'outside_only',
            pickupLocationType: 'outside_corner',
            pickupCornerId: 'fast-food',
            assignedRiderPin: '2233',
            riderPickupStage: 'going_to_restaurant',
            items: [{ id: 'ff-momo', name: 'Momos', price: 100, quantity: 1, cornerId: 'fast-food' }],
            total: '₹100',
            createdAt: Date.now()
          }
        ]);

        const atRestaurant = dataService.confirmOrderParcelPickup('#QB-911', '2233', { riderLat: 12.7248, riderLng: 77.2812 });
        assert.equal(atRestaurant.success, false);
        assert.equal(atRestaurant.reason, 'outside_pickup_radius');

        const atCorner = dataService.confirmOrderParcelPickup('#QB-911', '2233', { riderLat: 12.7751, riderLng: 77.2812 });
        assert.equal(atCorner.success, true);
        assert.equal(dataService.getOrderById('#QB-911').status, 'on_the_way');

        // saveSettings merges rather than wiping existing fields
        dataService.saveSettings({ offerCode: 'FEST20', offerDiscountPercent: 20, storeOpen: true });
        dataService.saveSettings({ deliveryFeeStandard: 35 });
        const mergedSettings = dataService.getSettings();
        assert.equal(mergedSettings.offerCode, 'FEST20');
        assert.equal(mergedSettings.offerDiscountPercent, 20);
        assert.equal(mergedSettings.storeOpen, true);
        assert.equal(mergedSettings.deliveryFeeStandard, 35);

        // addOrder preserves 'pending' for online paid outside_only orders
        const added = await dataService.addOrder({
          id: '#QB-912',
          customerName: 'Asha',
          customerPhone: '9876543210',
          paymentMethod: 'Online (UPI/Card)',
          paymentStatus: 'paid',
          orderScope: 'outside_only',
          pickupLocationType: 'outside_corner',
          pickupCornerId: 'fast-food',
          items: [{ id: 'ff-momo', name: 'Momos', quantity: 1, price: 100, cornerId: 'fast-food' }]
        });
        assert.equal(added.status, 'pending', 'outside_only online orders added via addOrder must start pending for Corner acceptance');
      } finally {
        if (dataService.heartbeatTimer) {
          clearInterval(dataService.heartbeatTimer);
          dataService.heartbeatTimer = null;
        }
        try { await supabase.removeAllChannels(); } catch {}
        try { supabase.realtime?.disconnect?.(); } catch {}
        dataService.sharedBroadcastChannel = null;
        dataService.realtimeChannel = null;
        globalThis.fetch = origFetch;
        if (origLocal === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = origLocal;
        if (origSess === undefined) delete globalThis.sessionStorage;
        else globalThis.sessionStorage = origSess;
        if (origWindow === undefined) delete globalThis.window;
        else globalThis.window = origWindow;
      }
    });

    await t.test('5. passcodeLockService supports 4-digit auto-submit and 4-6 digit manual submit + Corner/Android source invariants', async () => {
      const { initIosPasscodeLock } = await import('../passcodeLockService.js');

      const origDoc = globalThis.document;
      const origWin = globalThis.window;
      const docListeners = {};
      const createClassList = (initial = []) => {
        const set = new Set(initial);
        return {
          add: (...c) => c.forEach(x => set.add(x)),
          remove: (...c) => c.forEach(x => set.delete(x)),
          toggle: (c, force) => {
            if (force === undefined) {
              if (set.has(c)) { set.delete(c); return false; }
              set.add(c); return true;
            }
            if (force) set.add(c);
            else set.delete(c);
            return Boolean(force);
          },
          contains: (c) => set.has(c)
        };
      };
      const makeEl = (attrs = {}, classes = []) => {
        const el = {
          ...attrs,
          classList: createClassList(classes),
          children: [],
          textContent: '',
          style: {},
          _listeners: {},
          focus: () => {},
          blur: () => {},
          getAttribute: (name) => {
            if (name === 'data-key') return el.dataset?.key ?? null;
            if (name === 'data-action') return el.dataset?.action ?? null;
            return null;
          },
          addEventListener: (ev, fn) => {
            if (!el._listeners[ev]) el._listeners[ev] = [];
            el._listeners[ev].push(fn);
          },
          querySelectorAll: (sel) => sel === '.ios-dot' ? el.children.filter(c => c.classList.contains('ios-dot')) : [],
          closest: (sel) => {
            if (!sel) return null;
            if ((sel.includes('data-key') || sel.includes('ios-key') || sel.includes('button')) && el.dataset?.key !== undefined) return el;
            if ((sel.includes('data-action') || sel.includes('ios-key') || sel.includes('button')) && el.dataset?.action !== undefined) return el;
            return null;
          }
        };
        return el;
      };

      const clickBtn = (keypad, btn) => {
        const evt = { target: btn, preventDefault: () => {}, stopPropagation: () => {} };
        for (const fn of (keypad._listeners.click || [])) fn(evt);
      };

      globalThis.window = new EventTarget();
      globalThis.document = {
        addEventListener: (ev, fn) => { docListeners[ev] = fn; },
        removeEventListener: (ev, fn) => { if (docListeners[ev] === fn) delete docListeners[ev]; }
      };

      try {
        // Case A: default 4-digit auto-submit
        const dots4 = makeEl();
        for (let i = 0; i < 4; i++) dots4.children.push(makeEl({}, ['ios-dot']));
        const keypad4 = makeEl();
        let verified4 = null;
        initIosPasscodeLock({
          overlayEl: makeEl(),
          dotsEl: dots4,
          keypadEl: keypad4,
          onVerify: async (pin) => { verified4 = pin; return true; }
        });
        for (const d of ['8', '8', '9', '9']) {
          clickBtn(keypad4, makeEl({ dataset: { key: d } }));
        }
        await new Promise(r => setTimeout(r, 250));
        assert.equal(verified4, '8899', 'Default 4-digit passcode must auto-submit on 4th digit');

        // Case B: Corner 4-6 digit manual submit via OK / Enter
        const dots6 = makeEl();
        for (let i = 0; i < 6; i++) {
          const d = makeEl({}, ['ios-dot']);
          if (i >= 4) d.style.display = 'none';
          dots6.children.push(d);
        }
        const keypad6 = makeEl();
        let verified6 = null;
        initIosPasscodeLock({
          overlayEl: makeEl(),
          dotsEl: dots6,
          keypadEl: keypad6,
          minLength: 4,
          maxLength: 6,
          onVerify: async (pin) => { verified6 = pin; return true; }
        });

        for (const d of ['1', '2', '3', '4']) {
          clickBtn(keypad6, makeEl({ dataset: { key: d } }));
        }
        await new Promise(r => setTimeout(r, 250));
        assert.equal(verified6, null, 'maxLength=6 mode must NOT auto-submit on 4th digit');
        assert.equal(dots6.children[4].style.display, 'none', '5th dot must stay hidden until 5th digit entered');

        clickBtn(keypad6, makeEl({ dataset: { key: '5' } }));
        assert.equal(dots6.children[4].style.display, '', '5th dot must become visible when 5th digit entered');
        assert.equal(dots6.children[4].classList.contains('filled'), true, '5th dot must be marked filled');

        clickBtn(keypad6, makeEl({ dataset: { action: 'submit' } }));
        await new Promise(r => setTimeout(r, 150));
        assert.equal(verified6, '12345', 'Clicking OK must submit valid 5-digit PIN');
      } finally {
        if (origDoc === undefined) delete globalThis.document;
        else globalThis.document = origDoc;
        if (origWin === undefined) delete globalThis.window;
        else globalThis.window = origWin;
      }

      // Source invariant verification for fixed portal, backend parity, & Android paths
      const root = process.cwd();
      const cornerJs = fs.readFileSync(path.join(root, 'corner.js'), 'utf8');
      const cornerHtml = fs.readFileSync(path.join(root, 'corner.html'), 'utf8');
      const deliveryJs = fs.readFileSync(path.join(root, 'delivery.js'), 'utf8');
      const nodeCashfreeCreate = fs.readFileSync(path.join(root, 'api/cashfree-create-order.js'), 'utf8');
      const cfCashfreeCreate = fs.readFileSync(path.join(root, 'functions/api/cashfree-create-order.js'), 'utf8');
      const nodeAdminStore = fs.readFileSync(path.join(root, 'api/admin-store.js'), 'utf8');
      const cfAdminStore = fs.readFileSync(path.join(root, 'functions/api/admin-store.js'), 'utf8');
      const orderMonitorJava = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/sascrispy/portal/OrderMonitorService.java'), 'utf8');
      const webAppJava = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/sascrispy/portal/WebAppInterface.java'), 'utf8');

      assert.ok(cornerHtml.includes('4–6 digit'), 'corner.html must indicate 4-6 digit passcode support');
      assert.ok(cornerHtml.includes('data-action="submit"'), 'corner.html keypad must expose OK submit button');
      assert.ok(cornerJs.includes('minLength: 4') && cornerJs.includes('maxLength: 6'), 'corner.js must configure 4-6 digit lock');
      assert.ok(cornerJs.includes('extractCornerStatusValue'), 'corner.js must unwrap cornerStatuses object entries cleanly');
      assert.ok(cornerJs.includes('isOrderBringToSavera'), 'corner.js must handle handoverMode bring_to_savera');
      assert.ok(cornerJs.includes("'undelivered'"), 'corner.js must exclude terminal undelivered orders from active view');
      assert.ok(cornerJs.includes('lockedByKitchen'), 'corner.js poll must detect 403 lockedByKitchen cleanly');
      assert.ok(deliveryJs.includes('multi_corner') && deliveryJs.includes('cornerAccounting'), 'delivery.js getOrderPickupTarget must resolve outside corner even under multi_corner fallback');

      for (const src of [nodeCashfreeCreate, cfCashfreeCreate]) {
        assert.ok(src.includes('decodedPayload.cornerAccounting') && src.includes('settled_corners: {}'), 'cashfree-create-order must persist corner metadata');
      }
      for (const src of [nodeAdminStore, cfAdminStore]) {
        assert.ok(src.includes('resolveEffectiveDishInStock(d, rawSettings || null)'), 'admin-store corner_get_portal_data must forward store settings to resolveEffectiveDishInStock');
        assert.ok(src.includes('.replace(/[^a-zA-Z0-9_-]/g'), 'admin-store update_category must sanitize .or() identifiers');
      }
      assert.ok(orderMonitorJava.includes('Corner Monitor') && orderMonitorJava.includes('my_corner_status') && orderMonitorJava.includes('isMultiTenantFoodBlizApp'), 'OrderMonitorService must track corner status, label Corner notifications, and guard FSI on multi-tenant Play variants');
      assert.ok(webAppJava.includes('isPlayStoreFlavor') && webAppJava.includes('com.foodbliz.'), 'WebAppInterface must guard setFullScreenIntent on com.foodbliz.* Play Store variants');
    });

    await t.test('6. Admin Portal Corner DOM declarations & Add Corner button bindings precede initial renderCategories/renderDishes', () => {
      const root = process.cwd();
      const adminJs = fs.readFileSync(path.join(root, 'admin.js'), 'utf8');
      const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');

      // Verify Add Corner buttons & modal exist in admin.html
      assert.ok(adminHtml.includes('id="btn-open-add-corner"'), 'admin.html must expose #btn-open-add-corner');
      assert.ok(adminHtml.includes('id="btn-empty-add-corner"'), 'admin.html must expose #btn-empty-add-corner');
      assert.ok(adminHtml.includes('id="modal-corner-backdrop"'), 'admin.html must expose #modal-corner-backdrop');
      assert.ok(adminHtml.includes('id="form-corner"'), 'admin.html must expose #form-corner');

      // Guard against Temporal Dead Zone crash: Corner DOM refs and event bindings must execute
      // BEFORE the initial top-level renderCategories() / renderDishes() calls in initAdminApp().
      const mainPreviewDeclIdx = adminJs.indexOf("const mainCornerImgPreview = document.getElementById('admin-main-corner-img-preview');");
      const btnAddCornerBindIdx = adminJs.indexOf("if (btnOpenAddCorner) btnOpenAddCorner.addEventListener('click', openAddCornerModal);");
      const btnEmptyBindIdx = adminJs.indexOf("if (btnEmptyAddCorner) btnEmptyAddCorner.addEventListener('click', openAddCornerModal);");
      const formCornerBindIdx = adminJs.indexOf("if (formCorner) {");
      const initSectionIdx = adminJs.indexOf('// INITIALIZATION & TAB RESTORATION');
      const initialRenderDishesIdx = adminJs.indexOf('renderDishes();', initSectionIdx);

      assert.ok(mainPreviewDeclIdx > 0, 'mainCornerImgPreview declaration must exist');
      assert.ok(btnAddCornerBindIdx > 0, 'btnOpenAddCorner click listener must exist');
      assert.ok(btnEmptyBindIdx > 0, 'btnEmptyAddCorner click listener must exist');
      assert.ok(formCornerBindIdx > 0, 'formCorner submit listener must exist');
      assert.ok(initSectionIdx > 0, 'INITIALIZATION & TAB RESTORATION block must exist');
      assert.ok(initialRenderDishesIdx > initSectionIdx, 'initial renderDishes() call must exist inside initialization block');

      assert.ok(
        mainPreviewDeclIdx < initSectionIdx,
        'Corner DOM const declarations must precede INITIALIZATION & TAB RESTORATION so renderDishes()->renderCorners() cannot throw ReferenceError'
      );
      assert.ok(
        btnAddCornerBindIdx < initSectionIdx && btnEmptyBindIdx < initSectionIdx && formCornerBindIdx < initSectionIdx,
        'Add Corner button & form listeners must be wired before initial render calls'
      );
    });

    await t.test('7. Circular corner photo pixel cleanup eliminates black borders & padding gaps without affecting dish photos', async () => {
      const {
        inspectImagePixels,
        stripCircularBlackBorder,
        computeTrimmedSquareRect
      } = await import('../imagePixelUtils.js');

      // 7a. Transparent round PNG with outer padding & subtle 252 alpha edge detects alpha and crops edge-to-edge (pad = 0)
      const size = 64;
      const transPixels = new Uint8ClampedArray(size * size * 4);
      const cx = 31.5;
      const cy = 31.5;
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const dist = Math.hypot(x - cx, y - cy);
          const idx = (y * size + x) * 4;
          if (dist <= 20) {
            transPixels[idx] = 250;
            transPixels[idx + 1] = 240;
            transPixels[idx + 2] = 230;
            transPixels[idx + 3] = dist > 19.2 ? 252 : 255;
          } else {
            transPixels[idx] = 0;
            transPixels[idx + 1] = 0;
            transPixels[idx + 2] = 0;
            transPixels[idx + 3] = 0;
          }
        }
      }
      const alphaInfo = inspectImagePixels(transPixels, size, size, { circularIcon: true });
      assert.equal(alphaInfo.hasAlpha, true, 'Subtle edge alpha < 255 must be detected');
      const rectCircular = computeTrimmedSquareRect(alphaInfo, 640, true);
      assert.equal(rectCircular.dx, 0, 'Circular icon crop must have zero horizontal margin gap');
      assert.equal(rectCircular.dy, 0, 'Circular icon crop must have zero vertical margin gap');
      assert.equal(rectCircular.drawW, rectCircular.outSize, 'Circular icon must span full container diameter');

      // 7b. Opaque square JPEG with black outer ring + charcoal JPEG halo around a centered round circle
      const opaqueRoundPixels = new Uint8ClampedArray(size * size * 4);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const dist = Math.hypot(x - cx, y - cy);
          const idx = (y * size + x) * 4;
          opaqueRoundPixels[idx + 3] = 255;
          if (dist <= 19) {
            opaqueRoundPixels[idx] = 246;
            opaqueRoundPixels[idx + 1] = 236;
            opaqueRoundPixels[idx + 2] = 228;
          } else if (dist <= 20.4) {
            // Simulate charcoal JPEG anti-alias halo
            opaqueRoundPixels[idx] = 68;
            opaqueRoundPixels[idx + 1] = 66;
            opaqueRoundPixels[idx + 2] = 64;
          } else {
            opaqueRoundPixels[idx] = 0;
            opaqueRoundPixels[idx + 1] = 0;
            opaqueRoundPixels[idx + 2] = 0;
          }
        }
      }
      const stripRes = stripCircularBlackBorder(opaqueRoundPixels, size, size);
      assert.equal(stripRes.modified, true, 'Black outer corners + halo around circular graphic must be stripped');
      assert.equal(opaqueRoundPixels[3], 0, 'Top-left black corner pixel must become transparent');
      assert.equal(opaqueRoundPixels[((size - 1) * size + (size - 1)) * 4 + 3], 0, 'Bottom-right black corner pixel must become transparent');
      const centerIdx = (32 * size + 32) * 4;
      assert.equal(opaqueRoundPixels[centerIdx + 3], 255, 'Center bright subject must remain fully opaque');
      assert.ok(stripRes.minX >= 11 && stripRes.maxX <= 52, 'Trimmed bounding box must hug inner circular disc');

      // 7c. Normal bright photo must NOT be altered
      const photoPixels = new Uint8ClampedArray(size * size * 4);
      for (let i = 0; i < photoPixels.length; i += 4) {
        photoPixels[i] = 220;
        photoPixels[i + 1] = 160;
        photoPixels[i + 2] = 110;
        photoPixels[i + 3] = 255;
      }
      const photoStrip = stripCircularBlackBorder(photoPixels, size, size);
      assert.equal(photoStrip.modified, false, 'Regular non-black-corner photo must remain untouched');

      // 7d. Intentional dark-mode circular badge already on transparent corners must NOT be eaten
      const darkBadgePixels = new Uint8ClampedArray(size * size * 4);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const dist = Math.hypot(x - cx, y - cy);
          const idx = (y * size + x) * 4;
          if (dist <= 20) {
            darkBadgePixels[idx] = 15;
            darkBadgePixels[idx + 1] = 15;
            darkBadgePixels[idx + 2] = 15;
            darkBadgePixels[idx + 3] = 255;
          }
        }
      }
      const darkBadgeStrip = stripCircularBlackBorder(darkBadgePixels, size, size);
      assert.equal(darkBadgeStrip.modified, false, 'Intentional dark circular badge with transparent corners must not be stripped');

      // 7e. admin.js & corner.css wiring checks
      const root = process.cwd();
      const adminJs = fs.readFileSync(path.join(root, 'admin.js'), 'utf8');
      const cornerCss = fs.readFileSync(path.join(root, 'corner.css'), 'utf8');
      assert.match(adminJs, /fillStyle\s*=\s*'#FFFFFF'[\s\S]*?toDataURL\('image\/jpeg',\s*quality\)/, 'JPEG fallback must composite over white to prevent black fill');
      assert.match(adminJs, /compressImageFile\(file,\s*640,\s*0\.72,\s*\{\s*circularIcon:\s*true\s*\}\)/, 'Corner circular uploaders must enable circularIcon mode');
      assert.match(cornerCss, /\.corner-emoji-badge:has\(>\s*\.corner-brand-img/, 'corner.css must clear dark gradient behind corner brand images');
    });
  } finally {
    if (prevSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSecret;
  }
});
