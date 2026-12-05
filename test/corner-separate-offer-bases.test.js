import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateCornerAwareCheckout as evalNodeCheckout,
  normalizeCornerRecord as normalizeNodeCorner
} from '../api/_corners.js';
import {
  evaluateCornerAwareCheckout as evalCfCheckout
} from '../functions/api/_corners.js';
import nodeCheckoutHandler from '../api/checkout.js';
import { onRequest as cfCheckoutHandler } from '../functions/api/checkout.js';
import { dataService } from '../dataService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function createNodeReqRes(body) {
  let statusCode = 200;
  let responseData = null;
  const req = {
    method: 'POST',
    url: '/api/checkout',
    headers: { origin: 'https://saveraparadise.foodbliz.in' },
    body
  };
  const res = {
    status(code) { statusCode = code; return this; },
    setHeader() { return this; },
    json(data) { responseData = data; return this; },
    end(payload) {
      if (payload && responseData === null) {
        try { responseData = JSON.parse(payload); } catch { responseData = payload; }
      }
      return this;
    },
    get statusCode() { return statusCode; },
    get data() { return responseData; }
  };
  return { req, res };
}

function createCfContext(body) {
  return {
    request: new Request('https://saveraparadise.foodbliz.in/api/checkout', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://saveraparadise.foodbliz.in'
      },
      body: JSON.stringify(body)
    }),
    env: {}
  };
}

test('SEPARATE OFFER BASES: MAIN KITCHEN VS PARTNER & PERSONAL CORNERS', async (t) => {
  const sampleCorners = [
    {
      id: 'ice-creame',
      name: 'ice creame',
      corner_type: 'outside',
      is_open: true,
      is_enabled_by_kitchen: true,
      offers_enabled: false,
      promo_allowed: false,
      promo_code: null,
      promo_max_percent: null,
      promo_max_amount: null,
      dynamic_pricing_enabled: false,
      dynamic_pricing_min_order: null,
      dynamic_pricing_discount_pct: null,
      corner_only_delivery_mode: 'free',
      corner_only_delivery_fee: 0
    },
    {
      id: 'fast-food',
      name: 'Fast Food Corner',
      corner_type: 'outside',
      is_open: true,
      is_enabled_by_kitchen: true,
      offers_enabled: false,
      promo_allowed: true,
      promo_code: null,
      promo_max_percent: 10,
      promo_max_amount: 30,
      coupon_bearer_mode: 'savera',
      dynamic_pricing_enabled: false,
      corner_only_delivery_mode: 'free',
      corner_only_delivery_fee: 0
    },
    {
      id: 'fresh-juice',
      name: 'Fresh Juice Corner',
      corner_type: 'outside',
      is_open: true,
      is_enabled_by_kitchen: true,
      offers_enabled: false,
      promo_allowed: true,
      promo_code: 'JUICE15',
      promo_max_percent: 15,
      promo_max_amount: 50,
      coupon_bearer_mode: 'corner',
      dynamic_pricing_enabled: true,
      dynamic_pricing_min_order: 200,
      dynamic_pricing_discount_pct: 10,
      corner_only_delivery_mode: 'fixed',
      corner_only_delivery_fee: 25
    }
  ];

  const cornersMap = new Map(sampleCorners.map(c => {
    const norm = normalizeNodeCorner(c);
    return [norm.id, norm];
  }));

  await t.test('1. Outside Corner items never add to Main Kitchen Wholesale Deals threshold (Node + CF + dataService)', async () => {
    const verifiedItems = [
      { id: 'main-d1', name: 'Paneer Roll', price: 130, quantity: 1, cornerId: null },
      { id: 'ice-1', name: 'Red Velvet', price: 219, quantity: 1, cornerId: 'ice-creame' }
    ];
    const storeSettings = {
      unlockedDealsEnabled: true,
      unlockedDealsMinOrder: 299,
      unlockedDealsDiscountPct: 20,
      offerActive: false,
      freeDeliveryEnabled: true,
      freeDeliveryThreshold: 250,
      deliveryFeeStandard: 40,
      cornersCouponsMasterEnabled: true,
      cornersDynamicPricingMasterEnabled: true
    };

    const nodeEval = evalNodeCheckout({ verifiedItems, cornersMap, storeSettings });
    const cfEval = evalCfCheckout({ verifiedItems, cornersMap, storeSettings });
    assert.deepStrictEqual(
      { ...nodeEval, routing: { ...nodeEval.routing, cornerStatuses: Object.keys(nodeEval.routing.cornerStatuses || {}) } },
      { ...cfEval, routing: { ...cfEval.routing, cornerStatuses: Object.keys(cfEval.routing.cornerStatuses || {}) } }
    );
    assert.strictEqual(nodeEval.subtotal, 349);
    assert.strictEqual(nodeEval.mainDealEligibleSubtotal, 130);
    assert.strictEqual(nodeEval.mainDealDiscount, 0);
    assert.strictEqual(nodeEval.cornerDealDiscountTotal, 0);
    assert.strictEqual(nodeEval.dealDiscount, 0);
    assert.strictEqual(nodeEval.discount, 0);
    assert.strictEqual(nodeEval.appliedDeal, null);
    assert.strictEqual(nodeEval.mainAppliedDeal, null);

    // Verify full HTTP checkout handlers (Node & CF) reject mixing 130 + 219 >= 299
    const bodyPayload = {
      items: verifiedItems,
      corners: sampleCorners,
      storeSettings: {
        ...storeSettings,
        storeOpen: true,
        openTime: '00:00 AM',
        closeTime: '11:59 PM'
      },
      lat: 12.7209,
      lng: 77.2806
    };
    const { req, res } = createNodeReqRes(bodyPayload);
    await nodeCheckoutHandler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.discount, 0);
    assert.strictEqual(res.data.appliedDeal, null);

    const cfRes = await cfCheckoutHandler(createCfContext(bodyPayload));
    assert.strictEqual(cfRes.status, 200);
    const cfJson = await cfRes.json();
    assert.strictEqual(cfJson.discount, 0);
    assert.strictEqual(cfJson.appliedDeal, null);

    // Verify dataService.calculateCartCheckoutPreview matches
    const hadLocalStorage = 'localStorage' in globalThis;
    const prevLocalStorage = globalThis.localStorage;
    if (!globalThis.localStorage) {
      const mem = new Map();
      globalThis.localStorage = {
        getItem: (k) => (mem.has(k) ? mem.get(k) : null),
        setItem: (k, v) => { mem.set(k, String(v)); },
        removeItem: (k) => { mem.delete(k); },
        clear: () => { mem.clear(); }
      };
    }
    const origCorners = dataService.getCorners();
    const origDishes = dataService.getDishes();
    const origSettings = dataService.getSettings();
    try {
      dataService.saveCornersCache(sampleCorners);
      dataService.saveDishes([
        { id: 'main-d1', name: 'Paneer Roll', price: 130, inStock: true },
        { id: 'ice-1', name: 'Red Velvet', price: 219, cornerId: 'ice-creame', inStock: true }
      ]);
      dataService.saveSettings(storeSettings);
      const preview = dataService.calculateCartCheckoutPreview({
        items: verifiedItems,
        activePromo: null
      });
      assert.strictEqual(preview.subtotal, 349);
      assert.strictEqual(preview.mainDealEligibleSubtotal, 130);
      assert.strictEqual(preview.dealDiscount, 0);
      assert.strictEqual(preview.discount, 0);
    } finally {
      dataService.saveCornersCache(origCorners);
      dataService.saveDishes(origDishes);
      dataService.saveSettings(origSettings);
      if (!hadLocalStorage) {
        delete globalThis.localStorage;
      } else {
        globalThis.localStorage = prevLocalStorage;
      }
    }
  });

  await t.test('2. Promo minOrder never combines Main Kitchen + promo-allowed Outside Corner subtotals', () => {
    const storeSettings = {
      unlockedDealsEnabled: false,
      offerActive: true,
      offerCode: 'SAVERA20',
      offerMinOrder: 199,
      offerDiscountType: 'percent',
      offerDiscountPercent: 20,
      offerFreeDelivery: true,
      freeDeliveryEnabled: true,
      freeDeliveryThreshold: 500,
      deliveryFeeStandard: 40,
      cornersCouponsMasterEnabled: true,
      cornersDynamicPricingMasterEnabled: true
    };

    // ₹100 Main + ₹100 Fast Food Corner = ₹200 combined (< 199 individually -> ZERO promo)
    const splitLowRes = evalNodeCheckout({
      verifiedItems: [
        { id: 'main-1', name: 'Roll', price: 100, quantity: 1, cornerId: null },
        { id: 'ff-1', name: 'Momos', price: 100, quantity: 1, cornerId: 'fast-food' }
      ],
      cornersMap,
      activePromo: 'SAVERA20',
      storeSettings
    });
    assert.strictEqual(splitLowRes.promoDiscount, 0);
    assert.strictEqual(splitLowRes.mainPromoDiscount, 0);
    assert.strictEqual(splitLowRes.cornerPromoDiscountTotal, 0);
    assert.strictEqual(splitLowRes.appliedPromo, null);
    assert.strictEqual(splitLowRes.deliveryFee, 40);

    // ₹220 Main (qualifies) + ₹100 Fast Food Corner (does NOT qualify on its own base)
    const mainOnlyQualRes = evalNodeCheckout({
      verifiedItems: [
        { id: 'main-1', name: 'Biryani', price: 220, quantity: 1, cornerId: null },
        { id: 'ff-1', name: 'Momos', price: 100, quantity: 1, cornerId: 'fast-food' }
      ],
      cornersMap,
      activePromo: 'SAVERA20',
      storeSettings
    });
    assert.strictEqual(mainOnlyQualRes.mainPromoDiscount, 44);
    assert.strictEqual(mainOnlyQualRes.cornerPromoDiscountTotal, 0);
    assert.strictEqual(mainOnlyQualRes.promoDiscount, 44);
    assert.strictEqual(mainOnlyQualRes.deliveryFee, 0);

    // ₹100 Main (does NOT qualify) + ₹200 Fast Food Corner (qualifies independently, capped at 10%)
    // Promo freeDelivery for Main store must NOT unlock just because Corner qualified
    const cornerOnlyQualRes = evalCfCheckout({
      verifiedItems: [
        { id: 'main-1', name: 'Roll', price: 100, quantity: 1, cornerId: null },
        { id: 'ff-1', name: 'Momos', price: 200, quantity: 1, cornerId: 'fast-food' }
      ],
      cornersMap,
      activePromo: 'SAVERA20',
      storeSettings
    });
    assert.strictEqual(cornerOnlyQualRes.mainPromoDiscount, 0);
    assert.strictEqual(cornerOnlyQualRes.cornerPromoDiscountTotal, 20);
    assert.strictEqual(cornerOnlyQualRes.promoDiscount, 20);
    assert.strictEqual(cornerOnlyQualRes.deliveryFee, 40);
  });

  await t.test('3. Custom Corner promoCode & Dynamic Deals stay independent of Main Kitchen offers and Flat store coupons do not pool non-qualifying corners', () => {
    const storeSettings = {
      unlockedDealsEnabled: true,
      unlockedDealsMinOrder: 299,
      unlockedDealsDiscountPct: 20,
      offerActive: true,
      offerCode: 'FLAT50',
      offerMinOrder: 199,
      offerDiscountType: 'flat',
      offerDiscountAmount: 50,
      cornersCouponsMasterEnabled: true,
      cornersDynamicPricingMasterEnabled: true
    };

    // Main ₹250 + Fresh Juice ₹240 (own promoCode JUICE15, dynamic 10% @ 200)
    // Apply FLAT50 -> applies ONLY to Main (₹50), NOT Fresh Juice; Main deal 0 (250 < 299), Fresh Juice deal 24 (240 >= 200)
    const flatRes = evalNodeCheckout({
      verifiedItems: [
        { id: 'main-1', name: 'Thali', price: 250, quantity: 1, cornerId: null },
        { id: 'fj-1', name: 'Berry Smoothie', price: 240, quantity: 1, cornerId: 'fresh-juice' }
      ],
      cornersMap,
      activePromo: 'FLAT50',
      storeSettings
    });
    assert.strictEqual(flatRes.mainDealDiscount, 0);
    assert.strictEqual(flatRes.cornerDealDiscountTotal, 24);
    assert.strictEqual(flatRes.cornerDeals['fresh-juice'].unlocked, true);
    assert.strictEqual(flatRes.mainPromoDiscount, 50);
    assert.strictEqual(flatRes.cornerPromoDiscountTotal, 0);
    assert.strictEqual(flatRes.discount, 74);

    // Apply Fresh Juice custom code JUICE15 -> applies ONLY to Fresh Juice (15% of 240 = 36), Main gets ₹0 promo
    const cornerCodeRes = evalCfCheckout({
      verifiedItems: [
        { id: 'main-1', name: 'Thali', price: 250, quantity: 1, cornerId: null },
        { id: 'fj-1', name: 'Berry Smoothie', price: 240, quantity: 1, cornerId: 'fresh-juice' }
      ],
      cornersMap,
      activePromo: 'JUICE15',
      storeSettings
    });
    assert.strictEqual(cornerCodeRes.mainPromoDiscount, 0);
    assert.strictEqual(cornerCodeRes.cornerPromoDiscountTotal, 36);
    assert.strictEqual(cornerCodeRes.appliedPromo, 'JUICE15');
    assert.strictEqual(cornerCodeRes.mainDealDiscount, 0);
    assert.strictEqual(cornerCodeRes.cornerDealDiscountTotal, 24);
  });

  await t.test('4. main.js UI offer rendering, deals bar & promo prefill isolate Main vs Corner bases', () => {
    const mainJs = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
    const nodeCorners = fs.readFileSync(path.join(rootDir, 'api', '_corners.js'), 'utf8');
    const cfCorners = fs.readFileSync(path.join(rootDir, 'functions', 'api', '_corners.js'), 'utf8');

    assert.strictEqual(nodeCorners, cfCorners);
    assert.match(mainJs, /function\s+resolveDishOutletOfferContext\(/);
    assert.match(mainJs, /function\s+getCartOfferBreakdown\(/);
    assert.match(mainJs, /function\s+getDishDealVisualState\(/);
    assert.match(mainJs, /function\s+renderFoodDetailPriceHtml\(/);

    // Corner Page tiles must read per-corner deal state, not blind Main Kitchen unlockedDealsEnabled
    assert.match(mainJs, /function\s+buildCornerDishTileHtml\([\s\S]*?getDishDealVisualState\(cornerDishRef,\s*offerBreakdown,\s*settings\)/);
    // Floating deals bar must isolate .corner-recipe-card icons and handle outside_only without Main threshold text
    assert.match(mainJs, /function\s+updateFloatingUnlockedDealsBar\([\s\S]*?offerBreakdown\.mainDealEligibleSubtotal[\s\S]*?activeCornerDealUnlocked[\s\S]*?offerBreakdown\.orderScope\s*===\s*'outside_only'/);
    // Cart drawer and promo prefill must check mainCouponEligibleSubtotal / hasStorePromoEligible
    assert.match(mainJs, /offerBreakdown\.mainDealsEval/);
    assert.match(mainJs, /hasStorePromoEligible/);
    assert.match(mainJs, /canPrefillStorePromo/);
    assert.match(mainJs, /evaluatePromoCode\(cleanCode,\s*offerBreakdown\.mainCouponEligibleSubtotal,\s*settings\)/);
  });
});
