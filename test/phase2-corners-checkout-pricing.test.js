import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolveEffectiveDishInStock as resolveNodeStock,
  evaluateCornerAwareCheckout as evalNodeCheckout,
  getOperationalDayKey
} from '../api/_corners.js';
import {
  resolveEffectiveDishInStock as resolveCfStock,
  evaluateCornerAwareCheckout as evalCfCheckout
} from '../functions/api/_corners.js';
import nodeCheckoutHandler from '../api/checkout.js';
import { onRequest as cfCheckoutHandler } from '../functions/api/checkout.js';
import { verifySignedPayload } from '../api/_auth.js';
import { dataService } from '../dataService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function createMockReqRes({ method = 'POST', url = '/api/checkout', headers = {}, body = null } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};

  const req = {
    method,
    url,
    headers: { ...headers },
    body
  };

  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    setHeader(key, val) {
      responseHeaders[key] = val;
      return this;
    },
    json(data) {
      responseData = data;
      return this;
    },
    end(payload) {
      if (payload && responseData === null) {
        try { responseData = JSON.parse(payload); } catch { responseData = payload; }
      }
      return this;
    },
    get statusCode() {
      return statusCode;
    },
    get data() {
      return responseData;
    },
    get headers() {
      return responseHeaders;
    }
  };

  return { req, res };
}

function createCfRequest(body) {
  return new Request('https://saveraparadise.foodbliz.in/api/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

test('PHASE 2 CORNERS TWO-PRICE, OFFERS, STOCK MODES & DELIVERY ENGINE SUITE', async (t) => {
  await t.test('1. api/_corners.js and functions/api/_corners.js remain byte-for-byte identical', () => {
    const a = fs.readFileSync(path.join(rootDir, 'api', '_corners.js'), 'utf8');
    const b = fs.readFileSync(path.join(rootDir, 'functions', 'api', '_corners.js'), 'utf8');
    assert.strictEqual(a, b);
    assert.strictEqual(typeof resolveCfStock, 'function');
    assert.strictEqual(typeof evalCfCheckout, 'function');
    assert.strictEqual(typeof evalNodeCheckout, 'function');
  });

  await t.test('2. 2-mode out-of-stock: today auto-restocks next IST day even when global toggle OFF; manual never auto-restocks', () => {
    const todayMs = Date.UTC(2026, 10, 30, 10, 0, 0); // 2026-11-30 15:30 IST
    const tomorrowMs = Date.UTC(2026, 10, 30, 20, 0, 0); // 2026-12-01 01:30 IST (past 1 AM shift)
    const todayKey = getOperationalDayKey(todayMs);

    const oosTodayDish = { id: 'd1', in_stock: false, stock_out_date: todayKey, stock_out_mode: 'today' };
    const oosManualDish = { id: 'd2', in_stock: false, stock_out_date: null, stock_out_mode: 'manual' };
    const oosManualWithDate = { id: 'd3', in_stock: false, stock_out_date: todayKey, stock_out_mode: 'manual' };

    assert.strictEqual(resolveNodeStock(oosTodayDish, { returnStockEveryDay: false }, todayMs), false);
    assert.strictEqual(resolveNodeStock(oosTodayDish, { returnStockEveryDay: false }, tomorrowMs), true);
    assert.strictEqual(resolveCfStock(oosTodayDish, { returnStockEveryDay: false }, tomorrowMs), true);

    // Manual stays off even when global returnStockEveryDay is ON
    assert.strictEqual(resolveNodeStock(oosManualDish, { returnStockEveryDay: true }, tomorrowMs), false);
    assert.strictEqual(resolveNodeStock(oosManualWithDate, { returnStockEveryDay: true }, tomorrowMs), false);
    assert.strictEqual(resolveCfStock(oosManualDish, { returnStockEveryDay: true }, tomorrowMs), false);
  });

  const simulateCorners = [
    {
      id: 'fast-food',
      name: 'Fast Food Corner',
      corner_type: 'outside',
      is_enabled_by_kitchen: true,
      is_open_by_corner: true,
      handover_mode: 'auto',
      corner_only_delivery_mode: 'fixed',
      corner_only_delivery_fee: 25,
      promo_allowed: true,
      promo_max_percent: 10,
      promo_max_amount: 30,
      coupon_bearer_mode: 'split_50_50',
      dynamic_pricing_enabled: false,
      lat: 12.7213,
      lng: 77.2809
    },
    {
      id: 'fresh-juice',
      name: 'Fresh Juice Corner',
      corner_type: 'outside',
      is_enabled_by_kitchen: true,
      is_open_by_corner: true,
      handover_mode: 'auto',
      corner_only_delivery_mode: 'rider_distance',
      promo_allowed: true,
      promo_code: 'JUICE15',
      promo_max_percent: 15,
      promo_max_amount: 40,
      coupon_bearer_mode: 'corner',
      dynamic_pricing_enabled: true,
      dynamic_pricing_min_order: 200,
      dynamic_pricing_discount_pct: 10,
      lat: 12.7210,
      lng: 77.2810
    },
    {
      id: 'ice-cream',
      name: 'Ice Cream Corner',
      corner_type: 'personal',
      is_enabled_by_kitchen: true,
      offers_enabled: false
    }
  ];

  const catalogDishes = [
    { id: 'main-biryani', name: 'Chicken Biryani', price: 220, in_stock: true, corner_id: null },
    { id: 'ff-momos', name: 'Crispy Momos', price: 100, in_stock: true, corner_id: 'fast-food' },
    { id: 'fj-mango', name: 'Fresh Mango Juice', price: 120, in_stock: true, corner_id: 'fresh-juice' },
    { id: 'ic-cone', name: 'Choco Cone', price: 60, in_stock: true, corner_id: 'ice-cream' }
  ];

  const simulateCornerPricing = [
    { dish_id: 'ff-momos', corner_id: 'fast-food', corner_price: 80, owner_markup: 20 },
    { dish_id: 'fj-mango', corner_id: 'fresh-juice', corner_price: 95, owner_markup: 25 }
  ];

  await t.test('3. Dual checkout enforces two-price model (corner_price + owner_markup), coupon caps, and 3-way split', async () => {
    const reqBody = {
      items: [
        { id: 'ff-momos', name: 'Crispy Momos', qty: 2, price: 1 } // Client tries tampering price to ₹1
      ],
      promoCode: 'SAVERA20', // Store promo is 20%, min 199 (subtotal 200 >= 199)
      catalogDishes,
      simulateCorners,
      simulateCornerPricing,
      storeSettings: {
        offerActive: true,
        offerCode: 'SAVERA20',
        offerMinOrder: 199,
        offerDiscountPercent: 20,
        offerFreeDelivery: false,
        freeDeliveryEnabled: true,
        freeDeliveryThreshold: 250,
        deliveryFeeStandard: 40
      }
    };

    const { req, res } = createMockReqRes({ body: reqBody });
    await nodeCheckoutHandler(req, res);
    assert.strictEqual(res.statusCode, 200);

    const cfRes = await cfCheckoutHandler({ request: createCfRequest(reqBody), env: {} });
    const cfData = await cfRes.json();
    assert.strictEqual(cfRes.status, 200);

    // 2 x (80 + 20) = 200 subtotal; SAVERA20 is 20% (40), capped at fast-food max 10% = 20 (and maxAmt 30 -> 20)
    // split_50_50 -> 10 cornerDeduction, 10 ownerDeduction
    // outside_only delivery mode = fixed 25 -> total = 200 - 20 + 25 = 205
    for (const payload of [res.data, cfData]) {
      assert.strictEqual(payload.subtotal, 200);
      assert.strictEqual(payload.discount, 20);
      assert.strictEqual(payload.deliveryFee, 25);
      assert.strictEqual(payload.numericTotal, 205);
      assert.strictEqual(payload.orderScope, 'outside_only');
      assert.strictEqual(payload.pickupLocationType, 'outside_corner');
      assert.strictEqual(payload.pickupCornerId, 'fast-food');
      assert.strictEqual(payload.items[0].price, 100);
      assert.strictEqual(payload.items[0].cornerPrice, 80);
      assert.strictEqual(payload.items[0].ownerMarkup, 20);
      assert.strictEqual(payload.cornerAccounting['fast-food'].cornerBaseTotal, 160);
      assert.strictEqual(payload.cornerAccounting['fast-food'].ownerMarkupTotal, 40);
      assert.strictEqual(payload.cornerAccounting['fast-food'].cornerDeduction, 10);
      assert.strictEqual(payload.cornerAccounting['fast-food'].ownerDeduction, 10);
      assert.strictEqual(payload.cornerAccounting['fast-food'].netCornerShare, 150);
      assert.strictEqual(payload.cornerAccounting['fast-food'].netOwnerMarkup, 30);
    }

    const decoded = verifySignedPayload(res.data.checkoutToken);
    assert.strictEqual(decoded.orderScope, 'outside_only');
    assert.strictEqual(decoded.cornerAccounting['fast-food'].netCornerShare, 150);
  });

  await t.test('4. Closed corner (locked by Kitchen or closed by Corner) rejects checkout cleanly', async () => {
    const lockedCorners = simulateCorners.map(c =>
      c.id === 'fast-food' ? { ...c, is_enabled_by_kitchen: false } : c
    );
    const body = {
      items: [{ id: 'ff-momos', qty: 1 }],
      catalogDishes,
      simulateCorners: lockedCorners,
      simulateCornerPricing
    };
    const { req, res } = createMockReqRes({ body });
    await nodeCheckoutHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.data.cornerClosed, true);
    assert.strictEqual(res.data.cornerId, 'fast-food');

    const cfRes = await cfCheckoutHandler({ request: createCfRequest(body), env: {} });
    assert.strictEqual(cfRes.status, 400);
    const cfJson = await cfRes.json();
    assert.strictEqual(cfJson.cornerClosed, true);
  });

  await t.test('5. Owner can disable coupons/dynamic pricing for corners while keeping them active on Main outlet; Personal corner respects offers_enabled', async () => {
    const body = {
      items: [
        { id: 'main-biryani', qty: 1 }, // ₹220 Main (eligible)
        { id: 'ff-momos', qty: 1 },     // ₹100 Outside Corner (blocked by master switch)
        { id: 'ic-cone', qty: 1 }       // ₹60 Personal Corner (offers_enabled: false)
      ],
      promoCode: 'SAVERA20',
      catalogDishes,
      simulateCorners,
      simulateCornerPricing,
      storeSettings: {
        offerActive: true,
        offerCode: 'SAVERA20',
        offerMinOrder: 199,
        offerDiscountPercent: 20,
        offerFreeDelivery: true,
        unlockedDealsEnabled: true,
        unlockedDealsMinOrder: 200,
        unlockedDealsDiscountPct: 10,
        cornersCouponsMasterEnabled: false,
        cornersDynamicPricingMasterEnabled: false
      }
    };

    const { req, res } = createMockReqRes({ body });
    await nodeCheckoutHandler(req, res);
    assert.strictEqual(res.statusCode, 200);
    // Main eligible = 220; ff-momos excluded (master false), ic-cone excluded (offers_enabled false)
    // Promo = 20% of 220 = 44; Deal = 10% of 220 = 22 -> total discount = 66; mixed order free delivery above 250 (380) -> 0
    assert.strictEqual(res.data.subtotal, 380);
    assert.strictEqual(res.data.discount, 66);
    assert.strictEqual(res.data.deliveryFee, 0);
    assert.strictEqual(res.data.orderScope, 'mixed');
    assert.strictEqual(res.data.pickupLocationType, 'savera_main');
    assert.strictEqual(res.data.cornerStatuses['fast-food'].handoverMode, 'bring_to_savera');
    assert.strictEqual(res.data.cornerAccounting['fast-food'].cornerDeduction, 0);
  });

  await t.test('6. Corner-only rider_distance fee uses Corner coordinates & 2+ outside corners default to bring_to_savera unless toggled rider_direct', async () => {
    // 6a. Single corner rider_distance
    const singleCornerBody = {
      items: [{ id: 'fj-mango', qty: 2 }], // ₹240 Fresh Juice (outside_only, rider_distance)
      promoCode: 'JUICE15', // Corner-specific coupon: 15% of 240 = 36, borne 100% by corner
      lat: 12.7420,
      lng: 77.2950,
      catalogDishes,
      simulateCorners,
      simulateCornerPricing,
      storeSettings: {
        offerActive: false, // Even when main store promo is off or different code, corner code JUICE15 works if corner promo_allowed=true
        unlockedDealsEnabled: false,
        payoutConfig: {
          activeMethod: 'tiered_standard',
          tieredStandard: { basePay: 25, baseKm: 1.0, extraKmRate: 10 }
        }
      }
    };
    const { req, res } = createMockReqRes({ body: singleCornerBody });
    await nodeCheckoutHandler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.subtotal, 240);
    // Corner independent dynamic pricing (10% of 240 = 24) + Corner promo JUICE15 (15% of 240 = 36) = 60
    assert.strictEqual(res.data.discount, 60);
    assert.ok(res.data.deliveryFee >= 25, 'Rider-distance delivery fee must be computed from corner GPS pin');
    assert.strictEqual(res.data.cornerAccounting['fresh-juice'].dealDiscount, 24);
    assert.strictEqual(res.data.cornerAccounting['fresh-juice'].promoDiscount, 36);
    assert.strictEqual(res.data.cornerAccounting['fresh-juice'].cornerDeduction, 60);
    assert.strictEqual(res.data.cornerAccounting['fresh-juice'].ownerDeduction, 0);

    // 6b. 2+ outside corners default bring_to_savera vs rider_direct
    const twoCornerDefault = {
      items: [{ id: 'ff-momos', qty: 1 }, { id: 'fj-mango', qty: 1 }],
      catalogDishes,
      simulateCorners,
      simulateCornerPricing,
      storeSettings: { multiCornerPickupMode: 'bring_to_savera' }
    };
    const { req: req2, res: res2 } = createMockReqRes({ body: twoCornerDefault });
    await nodeCheckoutHandler(req2, res2);
    assert.strictEqual(res2.statusCode, 200);
    assert.strictEqual(res2.data.orderScope, 'outside_only');
    assert.strictEqual(res2.data.pickupLocationType, 'savera_main');
    assert.strictEqual(res2.data.cornerStatuses['fast-food'].handoverMode, 'bring_to_savera');
    assert.strictEqual(res2.data.cornerStatuses['fresh-juice'].handoverMode, 'bring_to_savera');

    const twoCornerDirect = {
      ...twoCornerDefault,
      storeSettings: { multiCornerPickupMode: 'rider_direct' }
    };
    const { req: req3, res: res3 } = createMockReqRes({ body: twoCornerDirect });
    await nodeCheckoutHandler(req3, res3);
    assert.strictEqual(res3.statusCode, 200);
    assert.strictEqual(res3.data.pickupLocationType, 'multi_corner');
    assert.strictEqual(res3.data.cornerStatuses['fast-food'].handoverMode, 'rider_direct');
    assert.strictEqual(res3.data.cornerStatuses['fresh-juice'].handoverMode, 'rider_direct');
  });

  await t.test('7. dataService corner helpers and calculateCartCheckoutPreview match server checkout math', () => {
    const origCorners = dataService.getCorners();
    try {
      dataService.saveCornersCache(simulateCorners);
      assert.strictEqual(dataService.isAnyCornerEnabledForStorefront(), true);
      assert.strictEqual(dataService.getKitchenEnabledCorners().length, 3);

      // Turn all corners off by kitchen -> storefront corner nav disappears
      dataService.saveCornersCache(simulateCorners.map(c => ({ ...c, is_enabled_by_kitchen: false })));
      assert.strictEqual(dataService.isAnyCornerEnabledForStorefront(), false);
      assert.strictEqual(dataService.getKitchenEnabledCorners().length, 0);

      // Re-enable and check cart preview math matches server
      dataService.saveCornersCache(simulateCorners);
      const preview = dataService.calculateCartCheckoutPreview({
        items: [{ id: 'ff-momos', name: 'Crispy Momos', price: 100, quantity: 2, cornerId: 'fast-food' }],
        activePromo: 'SAVERA20'
      });
      assert.strictEqual(preview.subtotal, 200);
      assert.strictEqual(preview.discount, 20);
      assert.strictEqual(preview.deliveryFee, 25);
      assert.strictEqual(preview.routing.orderScope, 'outside_only');
    } finally {
      dataService.saveCornersCache(origCorners);
    }
  });
});
