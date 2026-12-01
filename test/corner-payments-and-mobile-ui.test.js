import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  toStorefrontCorner as nodeToStorefrontCorner,
  toCornerPartnerProfile as nodeToCornerPartnerProfile,
  sanitizeStoreRulesForCorner as nodeSanitizeStoreRules,
  buildCornerPartnerLedger as nodeBuildLedger,
  simulateCornerPaymentBreakdown as nodeSimulatePayment
} from '../api/_corners.js';
import {
  toStorefrontCorner as cfToStorefrontCorner,
  toCornerPartnerProfile as cfToCornerPartnerProfile,
  sanitizeStoreRulesForCorner as cfSanitizeStoreRules,
  buildCornerPartnerLedger as cfBuildLedger,
  simulateCornerPaymentBreakdown as cfSimulatePayment
} from '../functions/api/_corners.js';
import { createAdminToken as createNodeAdminToken } from '../api/_auth.js';
import { createAdminToken as createCfAdminToken } from '../functions/api/_auth.js';
import nodeAdminStoreHandler from '../api/admin-store.js';
import { onRequest as cfAdminStoreHandler } from '../functions/api/admin-store.js';
import nodeOrderActionHandler from '../api/order-action.js';
import { onRequest as cfOrderActionHandler } from '../functions/api/order-action.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const MOCK_ENV = {
  NODE_ENV: 'test',
  SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!'
};

function readProjectFile(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8');
}

function createMockReqRes({ method = 'POST', headers = {}, body = {}, query = {}, url = '/api/test' } = {}) {
  let statusCode = 200;
  let responseData = null;
  const req = { method, headers: { ...headers }, body, query, url };
  const res = {
    setHeader() { return this; },
    status(code) { statusCode = code; return this; },
    json(data) { responseData = data; return this; },
    end() { return this; },
    get statusCode() { return statusCode; },
    get data() { return responseData; }
  };
  return { req, res };
}

function createCfContext({ url, method = 'POST', headers = {}, body = null } = {}) {
  return {
    request: new Request(url, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined
    }),
    env: MOCK_ENV
  };
}

test('CORNER PORTAL PAYMENTS TAB, RULES, CALCULATOR & MOBILE UI PARITY SUITE', async (t) => {
  const prevSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = MOCK_ENV.SESSION_SECRET;

  try {
    await t.test('1. _corners.js Dual-API payment simulator, store rules sanitizer & isolated partner ledger', () => {
      const rawCorner = {
        id: 'juice-hub',
        name: 'Fresh Juice Hub',
        corner_type: 'outside',
        is_enabled_by_kitchen: true,
        is_open_by_corner: true,
        handover_mode: 'auto',
        corner_only_delivery_mode: 'rider_distance',
        corner_only_delivery_fee: 0,
        promo_allowed: true,
        promo_code: 'JUICE15',
        promo_max_percent: 15,
        promo_max_amount: 40,
        coupon_bearer_mode: 'split_50_50',
        dynamic_pricing_enabled: true,
        dynamic_pricing_min_order: 200,
        dynamic_pricing_discount_pct: 10,
        default_software_fee: 35,
        lat: 12.7215,
        lng: 77.2810,
        pin_hash: 'secret-hash',
        pin_salt: 'secret-salt'
      };

      // public storefront strips defaultSoftwareFee & couponBearerMode; partner profile preserves them (without pin_hash)
      const pubNode = nodeToStorefrontCorner(rawCorner);
      const pubCf = cfToStorefrontCorner(rawCorner);
      assert.strictEqual(pubNode.defaultSoftwareFee, undefined);
      assert.strictEqual(pubCf.couponBearerMode, undefined);

      const partnerNode = nodeToCornerPartnerProfile(rawCorner);
      const partnerCf = cfToCornerPartnerProfile(rawCorner);
      assert.deepStrictEqual(partnerNode, partnerCf);
      assert.strictEqual(partnerNode.defaultSoftwareFee, 35);
      assert.strictEqual(partnerNode.couponBearerMode, 'split_50_50');
      assert.strictEqual('pin_hash' in partnerNode, false);

      const rulesNode = nodeSanitizeStoreRules({
        multiCornerPickupMode: 'rider_direct',
        cornersCouponsMasterEnabled: true,
        cornersDynamicPricingMasterEnabled: true,
        offerActive: true,
        offerCode: 'SAVERA20',
        offerMinOrder: 199,
        offerDiscountPercent: 20,
        payoutConfig: {
          activeMethod: 'tiered_standard',
          tieredStandard: { basePay: 25, baseKm: 1.0, extraKmRate: 10 }
        },
        secretApiKey: 'MUST_NOT_LEAK'
      });
      const rulesCf = cfSanitizeStoreRules({
        multiCornerPickupMode: 'rider_direct',
        cornersCouponsMasterEnabled: true,
        cornersDynamicPricingMasterEnabled: true,
        offerActive: true,
        offerCode: 'SAVERA20',
        offerMinOrder: 199,
        offerDiscountPercent: 20,
        payoutConfig: {
          activeMethod: 'tiered_standard',
          tieredStandard: { basePay: 25, baseKm: 1.0, extraKmRate: 10 }
        },
        secretApiKey: 'MUST_NOT_LEAK'
      });
      assert.deepStrictEqual(rulesNode, rulesCf);
      assert.strictEqual('secretApiKey' in rulesNode, false);

      // Simulate: ₹300 base, Corner promo (15% capped at ₹40 -> ₹40), Dynamic deal (10% -> ₹30)
      // Total customer disc = ₹70, split 50/50 => cornerDeduction = 20 + 15 = ₹35, saveraAbsorbed = ₹35
      // 2 active unsettled days (1 already charged today => 1 chargeable day * ₹35 = ₹35 software fee)
      // Net payout = 300 - 35 - 35 = ₹230; 2.5km tiered delivery = 25 + 1.5*10 = ₹40
      const simArgs = {
        corner: partnerNode,
        storeRules: rulesNode,
        cornerBaseSubtotal: 300,
        orderScope: 'outside_only',
        multiCorner: true,
        distanceKm: 2.5,
        promoChoice: 'corner_code',
        applyDynamicDeal: true,
        unsettledDays: 2,
        alreadyChargedToday: true
      };
      const simNode = nodeSimulatePayment(simArgs);
      const simCf = cfSimulatePayment(simArgs);
      assert.deepStrictEqual(simNode, simCf);
      assert.strictEqual(simNode.promoDiscount, 40);
      assert.strictEqual(simNode.dealDiscount, 30);
      assert.strictEqual(simNode.cornerDeduction, 35);
      assert.strictEqual(simNode.saveraAbsorbedDiscount, 35);
      assert.strictEqual(simNode.softwareFee, 35);
      assert.strictEqual(simNode.netCornerPayout, 230);
      assert.strictEqual(simNode.deliveryFee, 40);
      assert.strictEqual(simNode.handoverMode, 'rider_direct');

      // Owner master switches block promo & dynamic deals on corner
      const blockedSim = nodeSimulatePayment({
        ...simArgs,
        storeRules: { ...rulesNode, cornersCouponsMasterEnabled: false, cornersDynamicPricingMasterEnabled: false }
      });
      assert.strictEqual(blockedSim.promoDiscount, 0);
      assert.strictEqual(blockedSim.dealDiscount, 0);
      assert.strictEqual(blockedSim.cornerDeduction, 0);

      // Isolated ledger strips owner markup completely
      const simOrders = [
        {
          id: '#JH-1',
          status: 'delivered',
          created_at: Date.UTC(2026, 10, 30, 12, 0, 0),
          items: [{ id: 'j1', name: 'Mango Shake', cornerId: 'juice-hub', cornerType: 'outside', cornerPrice: 100, ownerMarkup: 30, price: 130, quantity: 2 }],
          address_details: {
            cornerAccounting: { 'juice-hub': { cornerBaseTotal: 200, ownerMarkupTotal: 60, cornerDeduction: 10, ownerDeduction: 10 } }
          },
          settled_corners: {}
        }
      ];
      const simPayouts = [
        {
          id: 'cpay_old',
          corner_id: 'juice-hub',
          order_count: 1,
          item_count: 1,
          corner_gross_sales: 100,
          coupon_deduction: 0,
          net_corner_share: 100,
          owner_markup_earned: 999,
          software_fee: 35,
          net_paid: 65,
          paid_at: '2026-11-29T10:00:00.000Z'
        }
      ];
      const lNode = nodeBuildLedger(simOrders, rawCorner, [], simPayouts);
      const lCf = cfBuildLedger(simOrders, rawCorner, [], simPayouts);
      assert.deepStrictEqual(lNode, lCf);
      assert.strictEqual(lNode.unsettledGrossSales, 200);
      assert.strictEqual(lNode.unsettledCustomerDiscount, 20);
      assert.strictEqual(lNode.unsettledCouponDeduction, 10);
      assert.strictEqual(lNode.unsettledNetCornerShare, 190);
      assert.strictEqual(lNode.calculatedDailySoftwareFee, 35);
      assert.strictEqual(lNode.unsettledNetPayable, 155);
      assert.strictEqual(lNode.totalPaidOut, 65);
      assert.strictEqual('unsettledOwnerMarkup' in lNode, false);
      assert.strictEqual('owner_markup_earned' in lNode.payoutHistory[0], false);
    });

    await t.test('2. Dual-API corner_get_portal_data & sync_orders return rules/ledger/settlements with zero markup or PII', async () => {
      const nodeCornerTok = createNodeAdminToken(undefined, 'corner', { cornerId: 'juice-hub' });
      const cfCornerTok = createCfAdminToken(undefined, 'corner', MOCK_ENV, { cornerId: 'juice-hub' });

      const payload = {
        action: 'corner_get_portal_data',
        simulateCorners: [
          {
            id: 'juice-hub',
            name: 'Fresh Juice Hub',
            corner_type: 'outside',
            default_software_fee: 45,
            coupon_bearer_mode: 'corner',
            corner_only_delivery_mode: 'fixed',
            corner_only_delivery_fee: 25
          }
        ],
        simulateDishes: [
          { id: 'j1', name: 'Mango Shake', corner_id: 'juice-hub', price: 130, in_stock: true }
        ],
        simulatePricing: [
          { dish_id: 'j1', corner_id: 'juice-hub', corner_price: 100, owner_markup: 30 }
        ],
        simulateSettings: {
          multiCornerPickupMode: 'rider_direct',
          cornersCouponsMasterEnabled: false,
          offerCode: 'SAVERA20',
          payoutConfig: { activeMethod: 'flat_linear', flatLinear: { ratePerKm: 28 } }
        },
        simulateOrders: [
          {
            id: '#JH-2',
            status: 'delivered',
            created_at: Date.UTC(2026, 10, 30, 14, 0, 0),
            items: [{ id: 'j1', name: 'Mango Shake', cornerId: 'juice-hub', cornerPrice: 100, ownerMarkup: 30, price: 130, quantity: 2 }],
            address_details: {
              cornerAccounting: { 'juice-hub': { cornerBaseTotal: 200, ownerMarkupTotal: 60, cornerDeduction: 0, ownerDeduction: 0 } }
            },
            settled_corners: {}
          }
        ],
        simulatePayouts: []
      };

      const { req, res } = createMockReqRes({
        headers: { authorization: `Bearer ${nodeCornerTok}` },
        body: payload
      });
      await nodeAdminStoreHandler(req, res);
      assert.strictEqual(res.statusCode, 200);

      const cfRes = await cfAdminStoreHandler(createCfContext({
        url: 'https://saveraparadise.foodbliz.in/api/admin-store',
        headers: { authorization: `Bearer ${cfCornerTok}` },
        body: payload
      }));
      assert.strictEqual(cfRes.status, 200);
      const cfJson = await cfRes.json();

      for (const body of [res.data, cfJson]) {
        assert.strictEqual(body.corner.defaultSoftwareFee, 45);
        assert.strictEqual(body.corner.couponBearerMode, 'corner');
        assert.strictEqual(body.storeRules.multiCornerPickupMode, 'rider_direct');
        assert.strictEqual(body.storeRules.cornersCouponsMasterEnabled, false);
        assert.strictEqual(body.storeRules.payoutConfig.flatLinear.ratePerKm, 28);
        assert.strictEqual(body.ledger.unsettledGrossSales, 200);
        assert.strictEqual(body.ledger.unsettledCustomerDiscount, 0);
        assert.strictEqual(body.ledger.calculatedDailySoftwareFee, 45);
        assert.strictEqual(body.ledger.unsettledNetPayable, 155);
        assert.strictEqual(body.dishes[0].price, 100);
        assert.strictEqual(body.dishes[0].owner_markup, undefined);
        assert.strictEqual(body.dishes[0].ownerMarkup, undefined);
        assert.strictEqual('unsettledOwnerMarkup' in body.ledger, false);
      }

      // sync_orders returns settled_corners & corner_deduction without PII or ownerMarkup
      const syncBody = {
        action: 'sync_orders',
        simulateOrders: [
          {
            id: '#JH-3',
            status: 'delivered',
            customer_name: 'Vikram Singh',
            customer_phone: '+91 9888877777',
            delivery_address: 'Secret Street 12',
            tracking_token: 'tok-secret',
            order_scope: 'outside_only',
            delivery_fee: 25,
            distance_km: 1.8,
            settled_corners: { 'juice-hub': 'cpay_123' },
            items: [{ id: 'j1', name: 'Mango Shake', cornerId: 'juice-hub', cornerPrice: 100, ownerMarkup: 30, price: 130, quantity: 1 }],
            address_details: {
              cornerAccounting: { 'juice-hub': { cornerBaseTotal: 100, ownerMarkupTotal: 30, cornerDeduction: 15, ownerDeduction: 0, netCornerShare: 85, bearerMode: 'corner' } }
            }
          }
        ]
      };
      const { req: sReq, res: sRes } = createMockReqRes({
        headers: { authorization: `Bearer ${nodeCornerTok}` },
        body: syncBody
      });
      await nodeOrderActionHandler(sReq, sRes);
      const cfSyncRes = await cfOrderActionHandler(createCfContext({
        url: 'https://saveraparadise.foodbliz.in/api/order-action',
        headers: { authorization: `Bearer ${cfCornerTok}` },
        body: syncBody
      }));
      const cfSyncJson = await cfSyncRes.json();

      for (const sData of [sRes.data, cfSyncJson]) {
        const ord = sData.orders[0];
        assert.deepStrictEqual(ord.settled_corners, { 'juice-hub': 'cpay_123' });
        assert.strictEqual(ord.corner_deduction, 15);
        assert.strictEqual(ord.corner_net_share, 85);
        assert.strictEqual(ord.delivery_fee, 25);
        assert.strictEqual(ord.distance_km, 1.8);
        assert.strictEqual(ord.customer_phone, undefined);
        assert.strictEqual(ord.delivery_address, undefined);
        assert.strictEqual(ord.tracking_token, undefined);
        assert.strictEqual(ord.items[0].ownerMarkup, undefined);
      }
    });

    await t.test('3. Corner HTML/CSS/JS implement 3rd Payments tab, FoodBliz ivory vibe & mobile ergonomics with zero PII/markup leaks', () => {
      const cornerHtml = readProjectFile('corner.html');
      const cornerCss = readProjectFile('corner.css');
      const cornerJs = readProjectFile('corner.js');

      // 3-tab floating capsule nav & Payments view
      assert.match(cornerHtml, /id="corner-tab-orders"/);
      assert.match(cornerHtml, /id="corner-tab-menu"/);
      assert.match(cornerHtml, /id="corner-tab-payments"/);
      assert.match(cornerHtml, /id="corner-view-payments"/);
      assert.match(cornerHtml, /id="corner-calc-section"/);
      assert.match(cornerHtml, /id="corner-calc-results"/);
      assert.match(cornerHtml, /Calculated Breakdown/);
      assert.doesNotMatch(cornerHtml, /class="corner-calc-controls"/);
      assert.doesNotMatch(cornerHtml, /id="calc-base-amount"/);
      assert.doesNotMatch(cornerHtml, /id="calc-unsettled-days"/);
      assert.doesNotMatch(cornerHtml, /id="calc-distance-slider"/);
      assert.doesNotMatch(cornerHtml, /id="calc-promo-mode"/);
      assert.doesNotMatch(cornerHtml, /id="calc-apply-deal"/);
      assert.doesNotMatch(cornerHtml, /Payment, Delivery &amp; Software Calculator/);
      assert.match(cornerHtml, /id="corner-rules-grid"/);
      assert.match(cornerHtml, /id="corner-ledger-orders-panel"/);
      assert.match(cornerHtml, /id="corner-ledger-payouts-panel"/);
      assert.match(cornerHtml, /content="#F5F0E7"/);

      // FoodBliz editorial hospitality design tokens & mobile-first rules
      assert.match(cornerCss, /--fb-ivory:\s*#F5F0E7/);
      assert.match(cornerCss, /--fb-ivory-elevated:\s*#FAF7F1/);
      assert.match(cornerCss, /box-sizing:\s*border-box/);
      assert.match(cornerCss, /\.corner-floating-capsule/);
      assert.match(cornerCss, /\.corner-pay-hero/);
      assert.match(cornerCss, /\.corner-calc-results/);
      assert.match(cornerCss, /flex-wrap:\s*nowrap/);

      // Live Calculated Breakdown + rules + ledger wired in corner.js (no manual calculator inputs)
      assert.match(cornerJs, /renderCalculatedBreakdown/);
      assert.match(cornerJs, /unsettledCustomerDiscount/);
      assert.match(cornerJs, /renderCornerPaymentsView/);
      assert.match(cornerJs, /renderCornerRulesGrid/);
      assert.doesNotMatch(cornerJs, /wireCalculatorControls/);
      assert.doesNotMatch(cornerJs, /updateCalculatorResults/);

      // Strict isolation invariants
      assert.ok(!cornerJs.includes('customerPhone'));
      assert.ok(!cornerJs.includes('deliveryAddress'));
      assert.ok(!cornerJs.includes('ownerMarkup'));
      assert.ok(!cornerJs.includes('owner_markup'));
    });
  } finally {
    if (prevSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSecret;
  }
});
