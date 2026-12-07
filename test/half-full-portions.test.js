import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

if (typeof globalThis.localStorage === 'undefined') {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.get(String(k)) ?? null,
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(String(k)),
    clear: () => store.clear(),
    key: (i) => Array.from(store.keys())[i] ?? null,
    get length() { return store.size; }
  };
}
if (typeof globalThis.sessionStorage === 'undefined') {
  const store = new Map();
  globalThis.sessionStorage = {
    getItem: (k) => store.get(String(k)) ?? null,
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(String(k)),
    clear: () => store.clear()
  };
}

import {
  normalizePortionVariants,
  resolveDishPortion,
  formatDishNameWithPortion,
  stripHalfFullFromDishName,
  detectHalfFullDishPairs,
  buildMergedHalfFullDish,
  restoreLegacyHalfFullPair
} from '../api/_portions.js';
import nodeCheckoutHandler from '../api/checkout.js';
import { onRequest as edgeCheckoutHandler } from '../functions/api/checkout.js';
import nodeAdminStoreHandler from '../api/admin-store.js';
import { onRequest as edgeAdminStoreHandler } from '../functions/api/admin-store.js';
import { createAdminToken } from '../functions/api/_auth.js';
import { dataService } from '../dataService.js';

const ROOT_DIR = process.cwd();

function readProjectFile(relPath) {
  return fs.readFileSync(path.resolve(ROOT_DIR, relPath), 'utf8');
}

function createMockRes() {
  const headers = new Map();
  let statusCode = 200;
  let body = null;
  return {
    setHeader(k, v) { headers.set(String(k).toLowerCase(), String(v)); },
    status(code) { statusCode = code; return this; },
    json(data) { body = data; return this; },
    end() { return this; },
    get statusCode() { return statusCode; },
    get data() { return body; },
    get headers() { return headers; }
  };
}

async function invokeCheckout(mode, payload, envOverrides = {}) {
  const env = {
    SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!',
    PLATFORM_FEE: 5,
    NODE_ENV: 'test',
    ...envOverrides
  };
  if (mode === 'node') {
    const prevEnv = { ...process.env };
    Object.assign(process.env, env);
    try {
      const res = createMockRes();
      await nodeCheckoutHandler({
        method: 'POST',
        headers: { origin: 'http://localhost:5173' },
        body: payload
      }, res);
      return { status: res.statusCode, data: res.data };
    } finally {
      process.env = prevEnv;
    }
  }
  const req = new Request('http://localhost:5173/api/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin: 'http://localhost:5173' },
    body: JSON.stringify(payload)
  });
  const resp = await edgeCheckoutHandler({ request: req, env });
  const data = await resp.json().catch(() => null);
  return { status: resp.status, data };
}

async function invokeAdminStore(mode, payload, token) {
  const env = {
    ADMIN_PIN: '8899',
    OWNER_PIN: '9900',
    SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!',
    NODE_ENV: 'test'
  };
  if (mode === 'node') {
    const prevEnv = { ...process.env };
    Object.assign(process.env, env);
    try {
      const res = createMockRes();
      await nodeAdminStoreHandler({
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'x-admin-token': token
        },
        body: payload
      }, res);
      return { status: res.statusCode, data: res.data };
    } finally {
      process.env = prevEnv;
    }
  }
  const req = new Request('http://localhost:5173/api/admin-store', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      origin: 'http://localhost:5173',
      'x-admin-token': token
    },
    body: JSON.stringify(payload)
  });
  const resp = await edgeAdminStoreHandler({ request: req, env });
  const data = await resp.json().catch(() => null);
  return { status: resp.status, data };
}

describe('UNIFIED HALF / FULL PORTION VARIANTS SUITE', () => {
  beforeEach(() => {
    if (typeof localStorage !== 'undefined') localStorage.clear();
  });

  describe('1. Dual-API Parity & SQL Migration Safety', () => {
    it('keeps api/_portions.js and functions/api/_portions.js byte-for-byte identical', () => {
      assert.equal(readProjectFile('api/_portions.js'), readProjectFile('functions/api/_portions.js'));
    });

    it('Migration 27 and Rollback 27 add/drop nullable portion_variants safely', () => {
      const mig = readProjectFile('supabase_migration_27_dish_portion_variants.sql');
      assert.match(mig, /ALTER TABLE public\.dishes[\s\S]*ADD COLUMN IF NOT EXISTS portion_variants JSONB DEFAULT NULL/i);
      const rb = readProjectFile('supabase_rollback_27_dish_portion_variants.sql');
      assert.match(rb, /ALTER TABLE public\.dishes[\s\S]*DROP COLUMN IF EXISTS portion_variants/i);
    });
  });

  describe('2. Shared Helper Normalization, Pair Detection, Merge & Reversible Split', () => {
    it('normalizes Half/Full portion configs from map, array, and JSON strings safely', () => {
      const fromMap = normalizePortionVariants(JSON.stringify({
        enabled: true,
        defaultPortion: 'half',
        half: { price: 179, originalPrice: 210, inStock: true },
        full: { price: 259, originalPrice: 240, inStock: false } // orig <= price should clear
      }));
      assert.ok(fromMap);
      assert.equal(fromMap.enabled, true);
      assert.equal(fromMap.defaultPortion, 'half');
      assert.equal(fromMap.portions[0].key, 'half');
      assert.equal(fromMap.portions[0].price, 179);
      assert.equal(fromMap.portions[0].originalPrice, 210);
      assert.equal(fromMap.portions[1].key, 'full');
      assert.equal(fromMap.portions[1].price, 259);
      assert.equal(fromMap.portions[1].originalPrice, undefined);
      assert.equal(fromMap.portions[1].inStock, false);

      // Returns null when disabled or missing a portion
      assert.equal(normalizePortionVariants({ enabled: false, half: { price: 100 }, full: { price: 200 } }), null);
      assert.equal(normalizePortionVariants({ enabled: true, half: { price: 100 } }), null);
    });

    it('resolves dish portion selection with preferInStock fallback and prevents duplicate tags', () => {
      const dish = {
        id: 'dish-butter-chicken',
        name: 'Butter Chicken',
        price: 259,
        portionVariants: {
          enabled: true,
          defaultPortion: 'full',
          portions: [
            { key: 'half', label: 'Half', price: 179, inStock: true },
            { key: 'full', label: 'Full', price: 259, inStock: false }
          ]
        }
      };

      // Default full is out of stock -> UI prefers Half when preferInStock: true
      const autoPick = resolveDishPortion(dish, '', '', { preferInStock: true });
      assert.equal(autoPick.portion.key, 'half');
      assert.equal(autoPick.formattedName, 'Butter Chicken (Half)');

      // Explicit invalid portion flagged
      const invalid = resolveDishPortion(dish, 'jumbo');
      assert.equal(invalid.invalid, true);

      // Avoid double-tagging
      assert.equal(formatDishNameWithPortion('Butter Chicken (Half)', 'Half'), 'Butter Chicken (Half)');
    });

    it('detects true Half/Full pairs cleanly while ignoring Half & Half or schedule-unique names safely', () => {
      const sampleDishes = [
        { id: 'd1-f', name: 'Butter Chicken (Full)', category: 'chicken-gravy', price: 259, inStock: true, image: '/api/r2-image?key=dishes/bc.jpg' },
        { id: 'd1-h', name: 'Butter Chicken (Half)', category: 'chicken-gravy', price: 179, inStock: true, image: '/images/crispy-chicken.jpg' },
        { id: 'd2-f', name: 'Grilled Chicken (Full) (Starts 3 PM)', category: 'bbq-tandoori', price: 499, inStock: true, image: '/img/g.jpg' },
        { id: 'd2-h', name: 'Grilled Chicken (Half) (Starts 3 PM)', category: 'bbq-tandoori', price: 249, inStock: false, image: '/img/g.jpg' },
        { id: 'd3', name: 'Half & Half Pizza', category: 'pizza', price: 320, inStock: true },
        { id: 'd4-c', name: 'Combo Meal (Full)', category: 'combos', isCombo: true, price: 399, inStock: true },
        { id: 'd4-h', name: 'Combo Meal (Half)', category: 'combos', isCombo: true, price: 229, inStock: true }
      ];

      const pairs = detectHalfFullDishPairs(sampleDishes);
      assert.equal(pairs.length, 2);
      assert.deepEqual(pairs.map(p => p.baseName), ['Butter Chicken', 'Grilled Chicken (Starts 3 PM)']);

      // Verify clean merge + non-default photo retention + full reversible split
      const built = buildMergedHalfFullDish(pairs[0].halfDish, pairs[0].fullDish);
      assert.equal(built.survivingId, 'd1-f');
      assert.equal(built.removedId, 'd1-h');
      assert.equal(built.mergedDish.name, 'Butter Chicken');
      assert.equal(built.mergedDish.portionVariants.portions[0].price, 179);
      assert.equal(built.mergedDish.portionVariants.portions[1].price, 259);
      assert.ok(built.mergedDish.portionVariants.legacyPairBackup);

      const restored = restoreLegacyHalfFullPair(built.mergedDish);
      assert.ok(restored);
      assert.equal(restored.halfDish.id, 'd1-h');
      assert.equal(restored.halfDish.name, 'Butter Chicken (Half)');
      assert.equal(restored.halfDish.price, 179);
      assert.equal(restored.fullDish.id, 'd1-f');
      assert.equal(restored.fullDish.name, 'Butter Chicken (Full)');
      assert.equal(restored.fullDish.price, 259);
    });

    it('stripHalfFullFromDishName handles spacing variants without false matches', () => {
      assert.deepEqual(stripHalfFullFromDishName('Haryali kabab(Full)').baseName, 'Haryali kabab');
      assert.equal(stripHalfFullFromDishName('Half & Half Special').role, null);

      const hPairs = detectHalfFullDishPairs([
        { id: 'dish-hariyali-kebab-half', name: 'Hariyali Kebab (Half)', price: 140, inStock: true },
        { id: 'item-1793110516679', name: 'Haryali kabab(Full)', price: 249, inStock: true }
      ]);
      assert.equal(hPairs.length, 1);
      assert.equal(hPairs[0].baseName, 'Hariyali Kebab');
      const hMerged = buildMergedHalfFullDish(hPairs[0].halfDish, hPairs[0].fullDish);
      assert.equal(hMerged.mergedDish.name, 'Hariyali Kebab');
      assert.equal(hMerged.mergedDish.portionVariants.portions[0].price, 140);
      assert.equal(hMerged.mergedDish.portionVariants.portions[1].price, 249);
    });
  });

  describe('3. Authoritative Dual-API Checkout Portion Verification', () => {
    const unifiedCatalog = [
      {
        id: 'dish-chicken-biryani',
        name: 'Chicken Biryani',
        price: 249,
        in_stock: true,
        portion_variants: {
          enabled: true,
          defaultPortion: 'full',
          portions: [
            { key: 'half', label: 'Half', price: 159, inStock: true, cornerPrice: 120, ownerMarkup: 39 },
            { key: 'full', label: 'Full', price: 249, inStock: true, cornerPrice: 200, ownerMarkup: 49 }
          ],
          legacyPairBackup: {
            mergedAt: '2026-12-07T00:00:00.000Z',
            halfDish: { id: 'dish-chicken-biryani-half', name: 'Chicken Biryani (Half)', price: 159, inStock: true },
            fullDish: { id: 'dish-chicken-biryani', name: 'Chicken Biryani (Full)', price: 249, inStock: true }
          }
        }
      },
      {
        id: 'dish-butter-chicken',
        name: 'Butter Chicken',
        price: 259,
        in_stock: true,
        portion_variants: {
          enabled: true,
          defaultPortion: 'full',
          portions: [
            { key: 'half', label: 'Half', price: 179, inStock: false },
            { key: 'full', label: 'Full', price: 259, inStock: true }
          ]
        }
      }
    ];

    for (const mode of ['node', 'edge']) {
      it(`${mode}: overrides client-tampered prices using Half/Full prices cleanly and labels items (Half)/(Full)`, async () => {
        const res = await invokeCheckout(mode, {
          items: [
            { id: 'dish-chicken-biryani', name: 'Tampered', portion: 'half', price: 1, qty: 2 },
            { id: 'dish-chicken-biryani', name: 'Tampered Full', portion: 'full', price: 10, qty: 1 }
          ],
          catalogDishes: unifiedCatalog,
          deliveryMethod: 'pickup',
          paymentMethod: 'cash'
        });

        assert.equal(res.status, 200);
        assert.equal(res.data.subtotal, 159 * 2 + 249);
        assert.equal(res.data.items[0].name, 'Chicken Biryani (Half)');
        assert.equal(res.data.items[0].portion, 'half');
        assert.equal(res.data.items[0].price, 159);
        assert.equal(res.data.items[1].name, 'Chicken Biryani (Full)');
        assert.equal(res.data.items[1].portion, 'full');
        assert.equal(res.data.items[1].price, 249);
      });

      it(`${mode}: rejects out-of-stock Half portion while still allowing in-stock Full portion`, async () => {
        const halfBlocked = await invokeCheckout(mode, {
          items: [{ id: 'dish-butter-chicken', portion: 'half', qty: 1 }],
          catalogDishes: unifiedCatalog,
          deliveryMethod: 'pickup'
        });
        assert.equal(halfBlocked.status, 400);

        const fullAllowed = await invokeCheckout(mode, {
          items: [{ id: 'dish-butter-chicken', portion: 'full', qty: 1 }],
          catalogDishes: unifiedCatalog,
          deliveryMethod: 'pickup'
        });
        assert.equal(fullAllowed.status, 200);
        assert.equal(fullAllowed.data.subtotal, 259);
        assert.equal(fullAllowed.data.items[0].name, 'Butter Chicken (Full)');
      });

      it(`${mode}: rejects invalid portion keys and resolves stale merged halfDish aliases cleanly`, async () => {
        const badPortion = await invokeCheckout(mode, {
          items: [{ id: 'dish-chicken-biryani', portion: 'family_pack', qty: 1 }],
          catalogDishes: unifiedCatalog,
          deliveryMethod: 'pickup'
        });
        assert.equal(badPortion.status, 400);

        const legacyAlias = await invokeCheckout(mode, {
          items: [{ id: 'dish-chicken-biryani-half', name: 'Chicken Biryani (Half)', price: 159, qty: 1 }],
          catalogDishes: unifiedCatalog,
          deliveryMethod: 'pickup'
        });
        assert.equal(legacyAlias.status, 200);
        assert.equal(legacyAlias.data.subtotal, 159);
        assert.equal(legacyAlias.data.items[0].id, 'dish-chicken-biryani');
        assert.equal(legacyAlias.data.items[0].portion, 'half');
      });

      it(`${mode}: calculates outside-corner per-portion cornerPrice and ownerMarkup accurately`, async () => {
        const cornerCatalog = [
          {
            ...unifiedCatalog[0],
            id: 'corner-biryani',
            name: 'Corner Biryani',
            corner_id: 'shawarma-corner'
          }
        ];
        const cornerRes = await invokeCheckout(mode, {
          items: [
            { id: 'corner-biryani', portion: 'half', qty: 1 },
            { id: 'corner-biryani', portion: 'full', qty: 1 }
          ],
          catalogDishes: cornerCatalog,
          simulateCorners: [
            { id: 'shawarma-corner', name: 'Shawarma Corner', cornerType: 'outside', isOpen: true, deliveryRadiusKm: 7 }
          ],
          deliveryMethod: 'pickup'
        });
        assert.equal(cornerRes.status, 200);
        assert.equal(cornerRes.data.items[0].cornerPrice, 120);
        assert.equal(cornerRes.data.items[0].ownerMarkup, 39);
        assert.equal(cornerRes.data.items[1].cornerPrice, 200);
        assert.equal(cornerRes.data.items[1].ownerMarkup, 49);
      });
    }
  });

  describe('4. Dual-API Admin Store Merge, Split & Role Guards', () => {
    for (const mode of ['node', 'edge']) {
      it(`${mode}: guards merge/split actions against corner/rider tokens and permits admin/owner`, async () => {
        const secretEnv = { SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' };
        const cornerToken = createAdminToken(12 * 60 * 60 * 1000, 'corner', secretEnv, { cornerId: 'shawarma-corner' });
        const adminToken = createAdminToken(12 * 60 * 60 * 1000, 'admin', secretEnv);

        const forbidden = await invokeAdminStore(mode, { action: 'merge_half_full_pairs', simulateDishes: [] }, cornerToken);
        assert.equal(forbidden.status, 403);

        const dishes = [
          { id: 'd-f', name: 'Kadai Chicken (Full)', category: 'gravy', price: 259, inStock: true },
          { id: 'd-h', name: 'Kadai Chicken (Half)', category: 'gravy', price: 179, inStock: true }
        ];
        const merged = await invokeAdminStore(mode, { action: 'merge_half_full_pairs', simulateDishes: dishes }, adminToken);
        assert.equal(merged.status, 200);
        assert.equal(merged.data.mergedCount, 1);
        assert.equal(merged.data.mergedPairs[0].mergedDish.name, 'Kadai Chicken');

        const split = await invokeAdminStore(mode, { action: 'split_half_full_pair', dish: merged.data.mergedPairs[0].mergedDish }, adminToken);
        assert.equal(split.status, 200);
        assert.equal(split.data.restored.length, 2);
        assert.equal(split.data.restored[0].name, 'Kadai Chicken (Half)');
        assert.equal(split.data.restored[1].name, 'Kadai Chicken (Full)');
      });
    }
  });

  describe('5. dataService & Multi-Portal UI Wiring Invariants', () => {
    it('dataService.getRecentlyOrderedDishes maps merged Half orders seamlessly and preserves lastOrderedPortion', () => {
      dataService.saveDishes([
        {
          id: 'dish-butter-chicken',
          name: 'Butter Chicken',
          category: 'chicken-gravy',
          price: 259,
          inStock: true,
          portionVariants: {
            enabled: true,
            defaultPortion: 'full',
            portions: [
              { key: 'half', label: 'Half', price: 179, inStock: true },
              { key: 'full', label: 'Full', price: 259, inStock: true }
            ],
            legacyPairBackup: {
              halfDish: { id: 'dish-butter-chicken-half', name: 'Butter Chicken (Half)', price: 179, inStock: true },
              fullDish: { id: 'dish-butter-chicken', name: 'Butter Chicken (Full)', price: 259, inStock: true }
            }
          }
        }
      ]);
      dataService.ordersCache = [
        {
          id: 'ORD-55',
          userId: 'cust-1',
          customerEmail: 'cust@example.com',
          status: 'delivered',
          createdAt: Date.now() - 1000,
          items: [{ id: 'dish-butter-chicken-half', name: 'Butter Chicken (Half)', price: 179, quantity: 2 }]
        }
      ];

      const recent = dataService.getRecentlyOrderedDishes('cust-1', 'cust@example.com', '', 5);
      assert.equal(recent.length, 1);
      assert.equal(recent[0].id, 'dish-butter-chicken');
      assert.equal(recent[0].lastOrderedPortion, 'half');

      dataService.saveSettings({
        unlockedDealsEnabled: true,
        unlockedDealsMinOrder: 299,
        unlockedDealsDiscountPct: 20,
        freeDeliveryEnabled: true,
        freeDeliveryThreshold: 250
      });
      const preview = dataService.calculateCartCheckoutPreview({
        items: [
          { id: 'dish-butter-chicken', portion: 'half', quantity: 1, price: 1 },
          { id: 'dish-butter-chicken', portion: 'full', quantity: 1, price: 1 }
        ]
      });
      assert.equal(preview.subtotal, 438);
      assert.equal(preview.discount, 88);
      assert.equal(preview.deliveryFee, 0);
    });

    it('Admin and Storefront markup, styles, and scripts include all Half/Full controls', () => {
      const adminHtml = readProjectFile('admin.html');
      assert.ok(adminHtml.includes('id="input-dish-has-portions"'));
      assert.ok(adminHtml.includes('id="dish-portions-editor"'));
      assert.ok(adminHtml.includes('id="dish-half-price-input"'));
      assert.ok(adminHtml.includes('id="dish-full-price-input"'));
      assert.ok(adminHtml.includes('id="btn-merge-half-full-pairs"'));
      assert.ok(adminHtml.includes('id="modal-merge-portions-backdrop"'));
      assert.ok(adminHtml.includes('id="btn-split-dish-pair"'));

      const adminJs = readProjectFile('admin.js');
      assert.ok(adminJs.includes('normalizePortionVariants'));
      assert.ok(adminJs.includes('mergeHalfFullPairs'));
      assert.ok(adminJs.includes('splitHalfFullPair'));
      assert.ok(adminJs.includes('dish-portions-card-chip'));

      const indexHtml = readProjectFile('index.html');
      assert.ok(indexHtml.includes('id="detail-portion-group-wrap"'));
      assert.ok(indexHtml.includes('id="detail-portion-group"'));

      const styleCss = readProjectFile('style.css');
      assert.ok(styleCss.includes('.card-portion-pills'));
      assert.ok(styleCss.includes('.card-portion-pill.active'));

      const mainJs = readProjectFile('main.js');
      assert.ok(mainJs.includes('resolveDishPortion'));
      assert.ok(mainJs.includes('syncCardPortionDisplay'));
      assert.ok(mainJs.includes('handleCardStepperDelta'));
      assert.ok(mainJs.includes('activeDetailPortion'));
      assert.ok(mainJs.includes('syncCartItemWithLiveDish'));
      assert.ok(mainJs.includes('findLiveDishAndPortionAlias'));
    });
  });
});
