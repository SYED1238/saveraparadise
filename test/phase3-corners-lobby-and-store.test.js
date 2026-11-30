import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import nodeAdminStoreHandler from '../api/admin-store.js';
import { onRequest as cfAdminStoreHandler } from '../functions/api/admin-store.js';
import nodeOrderActionHandler from '../api/order-action.js';
import { onRequest as cfOrderActionHandler } from '../functions/api/order-action.js';
import nodeCheckoutHandler from '../api/checkout.js';
import { onRequest as cfCheckoutHandler } from '../functions/api/checkout.js';
import {
  createAdminToken as createNodeAdminToken,
  hashCornerPin,
  generateCornerPinSalt
} from '../api/_auth.js';
import { createAdminToken as createCfAdminToken } from '../functions/api/_auth.js';

function createMockReqRes({ method = 'POST', headers = {}, body = {}, query = {}, url = '/api/test' } = {}) {
  const req = {
    method,
    headers: { ...headers },
    body,
    query,
    url
  };
  const res = {
    statusCode: 200,
    headers: {},
    responseData: null,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.responseData = data;
      return this;
    },
    end() {
      return this;
    }
  };
  return { req, res };
}

function createCfContext({ url, method = 'POST', headers = {}, body = null } = {}) {
  const init = {
    method,
    headers: { 'content-type': 'application/json', ...headers }
  };
  if (method !== 'GET' && method !== 'HEAD' && body !== null) {
    init.body = JSON.stringify(body);
  }
  return {
    request: new Request(url, init),
    env: { NODE_ENV: 'test' }
  };
}

describe('PHASE 3 CORNERS STORE, POLL SILENCE, PUBG LOBBY & LEDGER SUITE', () => {
  const adminToken = createNodeAdminToken(undefined, 'admin');
  const ownerToken = createNodeAdminToken(undefined, 'owner');
  const riderToken = createNodeAdminToken(undefined, 'rider', { riderPin: '2233' });
  const fastFoodToken = createNodeAdminToken(undefined, 'corner', { cornerId: 'fast-food' });
  const juiceToken = createNodeAdminToken(undefined, 'corner', { cornerId: 'fresh-juice' });

  const cfAdminToken = createCfAdminToken(undefined, 'admin');
  const cfOwnerToken = createCfAdminToken(undefined, 'owner');
  const cfFastFoodToken = createCfAdminToken(undefined, 'corner', {}, { cornerId: 'fast-food' });
  const cfJuiceToken = createCfAdminToken(undefined, 'corner', {}, { cornerId: 'fresh-juice' });

  const saltA = generateCornerPinSalt();
  const hashA = hashCornerPin('5151', saltA);

  const simCorners = [
    {
      id: 'fast-food',
      name: 'Fast Food Corner',
      corner_type: 'outside',
      is_enabled_by_kitchen: true,
      is_open_by_corner: true,
      handover_mode: 'auto',
      lat: 12.7212,
      lng: 77.2809,
      default_software_fee: 40,
      coupon_bearer_mode: 'split_50_50',
      pin_salt: saltA,
      pin_hash: hashA
    },
    {
      id: 'fresh-juice',
      name: 'Fresh Juice Corner',
      corner_type: 'outside',
      is_enabled_by_kitchen: false,
      is_open_by_corner: true,
      handover_mode: 'auto',
      lat: 12.7215,
      lng: 77.2810,
      default_software_fee: 25
    },
    {
      id: 'ice-cream',
      name: 'Ice Cream Corner',
      corner_type: 'personal',
      is_enabled_by_kitchen: true,
      offers_enabled: true
    }
  ];

  const simDishes = [
    { id: 'd-ff-1', name: 'Veg Roll', corner_id: 'fast-food', price: 100, in_stock: true },
    { id: 'd-ff-2', name: 'Yesterday OOS Roll', corner_id: 'fast-food', price: 120, in_stock: false, stock_out_date: '2025-01-01', stock_out_mode: 'today' },
    { id: 'd-ff-3', name: 'Manual OOS Roll', corner_id: 'fast-food', price: 130, in_stock: false, stock_out_date: null, stock_out_mode: 'manual' },
    { id: 'd-main-1', name: 'Chicken Biryani', corner_id: null, price: 180, in_stock: true }
  ];

  const simPricing = [
    { dish_id: 'd-ff-1', corner_id: 'fast-food', corner_price: 80, owner_markup: 20 },
    { dish_id: 'd-ff-2', corner_id: 'fast-food', corner_price: 95, owner_markup: 25 },
    { dish_id: 'd-ff-3', corner_id: 'fast-food', corner_price: 100, owner_markup: 30 }
  ];

  it('1. public_corners hides sensitive fields & save_corner rejects PIN collisions (Dual-API)', async () => {
    globalThis.__TEST_CORNERS__ = simCorners;
    try {
      const { req: pubReq, res: pubRes } = createMockReqRes({ method: 'GET', query: { action: 'public_corners' }, url: '/api/admin-store?action=public_corners' });
      await nodeAdminStoreHandler(pubReq, pubRes);
      assert.strictEqual(pubRes.statusCode, 200);
      assert.strictEqual(pubRes.responseData.corners.length, 3);
      assert.strictEqual(pubRes.responseData.corners[0].pin_hash, undefined);
      assert.strictEqual(pubRes.responseData.corners[0].defaultSoftwareFee, undefined);
      assert.strictEqual(pubRes.responseData.corners[0].couponBearerMode, undefined);

      const cfPub = await cfAdminStoreHandler(createCfContext({
        url: 'https://saveraparadise.foodbliz.in/api/admin-store?action=public_corners',
        method: 'GET'
      }));
      assert.strictEqual(cfPub.status, 200);
      const cfPubJson = await cfPub.json();
      assert.strictEqual(cfPubJson.corners.length, 3);
      assert.strictEqual(cfPubJson.corners[0].pin_hash, undefined);
    } finally {
      delete globalThis.__TEST_CORNERS__;
    }

    // Collision with other corner PIN ('5151') -> 409
    const { req: colReq, res: colRes } = createMockReqRes({
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        action: 'save_corner',
        simulateCorners: simCorners,
        corner: { id: 'fresh-juice', name: 'Fresh Juice', corner_type: 'outside', pin: '5151' }
      }
    });
    await nodeAdminStoreHandler(colReq, colRes);
    assert.strictEqual(colRes.statusCode, 409);

    // Collision with Main Kitchen default PIN ('8899') -> 409 on both
    const cfColRes = await cfAdminStoreHandler(createCfContext({
      url: 'https://saveraparadise.foodbliz.in/api/admin-store',
      headers: { authorization: `Bearer ${cfOwnerToken}` },
      body: {
        action: 'save_corner',
        simulateCorners: simCorners,
        corner: { id: 'fresh-juice', name: 'Fresh Juice', corner_type: 'outside', pin: '8899' }
      }
    }));
    assert.strictEqual(cfColRes.status, 409);
  });

  it('2. Corner portal RBAC, 403 on kitchen-locked toggle, 2-mode stock & stripped owner markup (Dual-API)', async () => {
    // corner_get_portal_data strips owner_markup and sets price = corner_price
    const { req: pReq, res: pRes } = createMockReqRes({
      headers: { authorization: `Bearer ${fastFoodToken}` },
      body: {
        action: 'corner_get_portal_data',
        simulateCorners: simCorners,
        simulateDishes: simDishes,
        simulatePricing: simPricing
      }
    });
    await nodeAdminStoreHandler(pReq, pRes);
    assert.strictEqual(pRes.statusCode, 200);
    const rDish1 = pRes.responseData.dishes.find(d => d.id === 'd-ff-1');
    const rDish2 = pRes.responseData.dishes.find(d => d.id === 'd-ff-2');
    const rDish3 = pRes.responseData.dishes.find(d => d.id === 'd-ff-3');
    assert.strictEqual(rDish1.price, 80);
    assert.strictEqual(rDish1.owner_markup, undefined);
    assert.strictEqual(rDish1.ownerMarkup, undefined);
    assert.strictEqual(rDish2.inStock, true, 'Prior-day today OOS auto-restocks');
    assert.strictEqual(rDish3.inStock, false, 'Manual OOS stays out of stock');

    // Cross-corner access blocked -> 403
    const cfCross = await cfAdminStoreHandler(createCfContext({
      url: 'https://saveraparadise.foodbliz.in/api/admin-store',
      headers: { authorization: `Bearer ${cfJuiceToken}` },
      body: { action: 'corner_get_portal_data', cornerId: 'fast-food', simulateCorners: simCorners }
    }));
    assert.strictEqual(cfCross.status, 403);

    // Kitchen hard-locked OFF corner cannot open itself -> 403
    const { req: lockReq, res: lockRes } = createMockReqRes({
      headers: { authorization: `Bearer ${juiceToken}` },
      body: { action: 'corner_toggle_open', isOpen: true, simulateCorners: simCorners }
    });
    await nodeAdminStoreHandler(lockReq, lockRes);
    assert.strictEqual(lockRes.statusCode, 403);
    assert.strictEqual(lockRes.responseData.lockedByKitchen, true);

    const cfLockRes = await cfAdminStoreHandler(createCfContext({
      url: 'https://saveraparadise.foodbliz.in/api/admin-store',
      headers: { authorization: `Bearer ${cfJuiceToken}` },
      body: { action: 'corner_toggle_open', isOpen: true, simulateCorners: simCorners }
    }));
    assert.strictEqual(cfLockRes.status, 403);

    // Stock toggle on Main Kitchen dish forbidden -> 403
    const { req: badStockReq, res: badStockRes } = createMockReqRes({
      headers: { authorization: `Bearer ${fastFoodToken}` },
      body: { action: 'corner_toggle_stock', id: 'd-main-1', mode: 'manual', simulateDishes: simDishes }
    });
    await nodeAdminStoreHandler(badStockReq, badStockRes);
    assert.strictEqual(badStockRes.statusCode, 403);

    // Valid stock toggle modes ('today' vs 'manual' vs 'on')
    const { req: tManualReq, res: tManualRes } = createMockReqRes({
      headers: { authorization: `Bearer ${fastFoodToken}` },
      body: { action: 'corner_toggle_stock', id: 'd-ff-1', mode: 'manual', simulateDishes: simDishes }
    });
    await nodeAdminStoreHandler(tManualReq, tManualRes);
    assert.strictEqual(tManualRes.statusCode, 200);
    assert.strictEqual(tManualRes.responseData.dish.stock_out_mode, 'manual');
    assert.strictEqual(tManualRes.responseData.dish.stock_out_date, null);
  });

  it('3. Admin vs Owner RBAC: save_corner_item_cuts, list_corner_payouts & mark_corner_paid strictly require Owner', async () => {
    for (const action of ['save_corner_item_cuts', 'list_corner_payouts', 'mark_corner_paid']) {
      const { req, res } = createMockReqRes({
        headers: { authorization: `Bearer ${adminToken}` },
        body: { action, cornerId: 'fast-food' }
      });
      await nodeAdminStoreHandler(req, res);
      assert.strictEqual(res.statusCode, 403, `Admin must get 403 for ${action}`);

      const cfRes = await cfAdminStoreHandler(createCfContext({
        url: 'https://saveraparadise.foodbliz.in/api/admin-store',
        headers: { authorization: `Bearer ${cfAdminToken}` },
        body: { action, cornerId: 'fast-food' }
      }));
      assert.strictEqual(cfRes.status, 403, `CF Admin must get 403 for ${action}`);
    }

    // Owner computes customer_price = corner_price + owner_markup
    const { req: cutReq, res: cutRes } = createMockReqRes({
      headers: { authorization: `Bearer ${ownerToken}` },
      body: {
        action: 'save_corner_item_cuts',
        items: [{ dishId: 'd-ff-1', cornerId: 'fast-food', cornerPrice: 80, ownerMarkup: 25 }]
      }
    });
    await nodeAdminStoreHandler(cutReq, cutRes);
    assert.strictEqual(cutRes.statusCode, 200);
    assert.strictEqual(cutRes.responseData.items[0].customer_price, 105);

    // Owner lists ledger and settles Fast Food Corner payout minus software fee
    const simOrders = [
      {
        id: '#OB-1',
        status: 'delivered',
        created_at: Date.now() - 10000,
        items: [
          { id: 'd-main-1', name: 'Chicken Biryani', price: 180, quantity: 1, total: 180 },
          { id: 'd-ff-1', name: 'Veg Roll', cornerId: 'fast-food', cornerType: 'outside', cornerPrice: 80, ownerMarkup: 20, price: 100, quantity: 2, total: 200 }
        ],
        address_details: {
          deliveryFee: 0,
          cornerAccounting: {
            'fast-food': { cornerBaseTotal: 160, ownerMarkupTotal: 40, cornerDeduction: 10, ownerDeduction: 10 }
          }
        },
        settled_corners: {}
      }
    ];

    const { req: payReq, res: payRes } = createMockReqRes({
      headers: { authorization: `Bearer ${ownerToken}` },
      body: {
        action: 'mark_corner_paid',
        cornerId: 'fast-food',
        softwareFee: 40,
        simulateOrders: simOrders,
        simulateCorners: simCorners,
        simulatePricing: simPricing,
        simulatePayouts: []
      }
    });
    await nodeAdminStoreHandler(payReq, payRes);
    assert.strictEqual(payRes.statusCode, 200);
    assert.strictEqual(payRes.responseData.payout.gross_corner_sales, 160);
    assert.strictEqual(payRes.responseData.payout.coupon_deduction_corner, 10);
    assert.strictEqual(payRes.responseData.payout.net_corner_share, 150);
    assert.strictEqual(payRes.responseData.payout.software_fee, 40);
    assert.strictEqual(payRes.responseData.payout.net_paid, 110);
    assert.deepStrictEqual(payRes.responseData.updatedOrderIds, ['#OB-1']);

    const cfLedger = await cfAdminStoreHandler(createCfContext({
      url: 'https://saveraparadise.foodbliz.in/api/admin-store',
      headers: { authorization: `Bearer ${cfOwnerToken}` },
      body: {
        action: 'list_corner_payouts',
        simulateOrders: simOrders,
        simulateCorners: simCorners,
        simulatePricing: simPricing,
        simulatePayouts: []
      }
    }));
    assert.strictEqual(cfLedger.status, 200);
    const cfLedgerJson = await cfLedger.json();
    assert.strictEqual(cfLedgerJson.mainKitchenSummary.mainKitchenSales, 180);
    assert.strictEqual(cfLedgerJson.mainKitchenSummary.totalOwnerMarkupAllTime, 30);
    assert.strictEqual(cfLedgerJson.mainKitchenSummary.totalOutsideCornerShareAllTime, 150);
  });

  it('4. Checkout -> create_order sets outside_only to pending, keeps Main Kitchen silent in kitchen_poll, and isolates corner_poll/sync_orders', async () => {
    const catalogCorners = [simCorners[0]];
    const catalogPricing = [simPricing[0]];
    const catalogDishes = [simDishes[0], simDishes[3]];

    // Checkout outside_only item on Node and Cloudflare
    const { req: chkReq, res: chkRes } = createMockReqRes({
      body: {
        items: [{ id: 'd-ff-1', quantity: 2 }],
        catalogDishes,
        catalogCorners,
        catalogCornerPricing: catalogPricing
      }
    });
    await nodeCheckoutHandler(chkReq, chkRes);
    assert.strictEqual(chkRes.statusCode, 200);
    const token = chkRes.responseData.checkoutToken;

    const cfChkRes = await cfCheckoutHandler(createCfContext({
      url: 'https://saveraparadise.foodbliz.in/api/checkout',
      body: {
        items: [{ id: 'd-ff-1', quantity: 2 }],
        catalogDishes,
        catalogCorners,
        catalogCornerPricing: catalogPricing
      }
    }));
    assert.strictEqual(cfChkRes.status, 200);
    const cfToken = (await cfChkRes.json()).checkoutToken;

    const { req: ordReq, res: ordRes } = createMockReqRes({
      body: {
        action: 'create_order',
        checkoutToken: token,
        order: { customer_name: 'Riya', delivery_address: 'BTM Layout' }
      }
    });
    await nodeOrderActionHandler(ordReq, ordRes);
    assert.strictEqual(ordRes.statusCode, 200);
    assert.strictEqual(ordRes.responseData.order.status, 'pending');
    assert.strictEqual(ordRes.responseData.order.order_scope, 'outside_only');
    assert.strictEqual(ordRes.responseData.order.pickup_location_type, 'outside_corner');
    assert.strictEqual(ordRes.responseData.order.pickup_corner_id, 'fast-food');

    const cfOrdRes = await cfOrderActionHandler(createCfContext({
      url: 'https://saveraparadise.foodbliz.in/api/order-action',
      body: {
        action: 'create_order',
        checkoutToken: cfToken,
        order: { customer_name: 'Riya' }
      }
    }));
    assert.strictEqual(cfOrdRes.status, 200);
    const cfOrdJson = await cfOrdRes.json();
    assert.strictEqual(cfOrdJson.order.status, 'pending');
    assert.strictEqual(cfOrdJson.order.order_scope, 'outside_only');

    // kitchen_poll stays silent for outside_only on admin, but alerts rider when ready_for_pickup
    const mixedAndOutside = [
      { id: '#OUT-1', status: 'pending', order_scope: 'outside_only', customer_name: 'Riya', total: '₹200', created_at: Date.now() },
      { id: '#OUT-2', status: 'ready_for_pickup', order_scope: 'outside_only', customer_name: 'Riya', total: '₹200', created_at: Date.now() },
      { id: '#MIX-1', status: 'cooking', order_scope: 'mixed', customer_name: 'Arun', total: '₹380', created_at: Date.now() }
    ];
    const { req: kReq, res: kRes } = createMockReqRes({
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { action: 'kitchen_poll', simulateOrders: mixedAndOutside }
    });
    await nodeOrderActionHandler(kReq, kRes);
    assert.strictEqual(kRes.statusCode, 200);
    assert.deepStrictEqual(kRes.responseData.map(o => o.id), ['#MIX-1']);

    const { req: rPollReq, res: rPollRes } = createMockReqRes({
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: { action: 'kitchen_poll', simulateOrders: mixedAndOutside }
    });
    await nodeOrderActionHandler(rPollReq, rPollRes);
    assert.strictEqual(rPollRes.responseData.length, 3);

    // sync_orders with corner token strips non-corner items and owner_markup
    const mixedOrder = {
      id: '#MIX-10',
      status: 'cooking',
      order_scope: 'mixed',
      customer_name: 'Arun Kumar',
      customer_phone: '+91 9999999999',
      tracking_token: 'secret-tok',
      items: [
        { id: 'd-main-1', name: 'Chicken Biryani', price: 180, quantity: 1, total: 180 },
        { id: 'd-ff-1', name: 'Veg Roll', cornerId: 'fast-food', cornerType: 'outside', cornerPrice: 80, ownerMarkup: 20, price: 100, quantity: 1, total: 100 }
      ],
      corner_statuses: {
        main: { status: 'cooking' },
        'fast-food': { cornerId: 'fast-food', status: 'pending', handoverMode: 'bring_to_savera' }
      }
    };
    const cfSyncCorner = await cfOrderActionHandler(createCfContext({
      url: 'https://saveraparadise.foodbliz.in/api/order-action',
      headers: { authorization: `Bearer ${cfFastFoodToken}` },
      body: { action: 'sync_orders', simulateOrders: [mixedOrder, ...mixedAndOutside] }
    }));
    assert.strictEqual(cfSyncCorner.status, 200);
    const cfSyncJson = await cfSyncCorner.json();
    assert.strictEqual(cfSyncJson.orders.length, 1);
    assert.strictEqual(cfSyncJson.orders[0].items.length, 1);
    assert.strictEqual(cfSyncJson.orders[0].items[0].price, 80);
    assert.strictEqual(cfSyncJson.orders[0].customer_phone, undefined);
    assert.strictEqual(cfSyncJson.orders[0].tracking_token, undefined);

    // corner_poll excludes orders already handed over
    const { req: cPollReq, res: cPollRes } = createMockReqRes({
      method: 'POST',
      headers: { authorization: `Bearer ${fastFoodToken}` },
      body: { action: 'corner_poll', simulateOrders: [mixedOrder] }
    });
    await nodeOrderActionHandler(cPollReq, cPollRes);
    assert.strictEqual(cPollRes.responseData.length, 1);
    assert.strictEqual(cPollRes.responseData[0].total, '₹80');
  });

  it('5. PUBG Lobby mixed order dispatch: order stays cooking until BOTH Main Kitchen & Outside Corner complete (Dual-API)', async () => {
    let sharedOrder = {
      id: '#MIX-99',
      status: 'cooking',
      status_label: 'Preparing',
      step_index: 1,
      order_scope: 'mixed',
      items: [
        { id: 'd-main-1', name: 'Chicken Biryani', price: 180, quantity: 1 },
        { id: 'd-ff-1', name: 'Veg Roll', cornerId: 'fast-food', cornerType: 'outside', cornerPrice: 80, ownerMarkup: 20, price: 100, quantity: 1 }
      ],
      corner_statuses: {
        main: { status: 'cooking' },
        'fast-food': { cornerId: 'fast-food', status: 'cooking', handoverMode: 'bring_to_savera' }
      }
    };

    // Main Kitchen taps ready_for_pickup first -> waits for corner
    const { req: mReq, res: mRes } = createMockReqRes({
      headers: { authorization: `Bearer ${adminToken}` },
      body: { action: 'update_status', orderId: '#MIX-99', status: 'ready_for_pickup', simulateOrders: [sharedOrder] }
    });
    await nodeOrderActionHandler(mReq, mRes);
    assert.strictEqual(mRes.statusCode, 200);
    assert.strictEqual(mRes.responseData.order.status, 'cooking');
    assert.match(mRes.responseData.order.status_label, /Waiting for/);
    sharedOrder = mRes.responseData.order;

    // Now Fast Food Corner hands over -> promotes to ready_for_pickup on Cloudflare & triggers rider dispatch!
    const cfHandover = await cfOrderActionHandler(createCfContext({
      url: 'https://saveraparadise.foodbliz.in/api/order-action',
      headers: { authorization: `Bearer ${cfFastFoodToken}` },
      body: { action: 'corner_order_action', orderId: '#MIX-99', cornerStatus: 'handed_over', simulateOrders: [sharedOrder] }
    }));
    assert.strictEqual(cfHandover.status, 200);
    const cfHandoverJson = await cfHandover.json();
    assert.strictEqual(cfHandoverJson.lobbyReady, true);
    assert.strictEqual(cfHandoverJson.order.status, 'ready_for_pickup');

    // Reversing status backwards rejected with 400
    const cfReverse = await cfOrderActionHandler(createCfContext({
      url: 'https://saveraparadise.foodbliz.in/api/order-action',
      headers: { authorization: `Bearer ${cfFastFoodToken}` },
      body: { action: 'corner_order_action', orderId: '#MIX-99', cornerStatus: 'cooking', simulateOrders: [cfHandoverJson.order] }
    }));
    assert.strictEqual(cfReverse.status, 400);
  });
});
