import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Lightweight in-memory localStorage mock before importing dataService.js
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => { store.clear(); },
  key: (i) => Array.from(store.keys())[i] ?? null,
  get length() { return store.size; }
};

let dataService;
let normalizeSortOrder;
let moveIdInOrderedList;
let applySubsetSlotOrder;
let supabaseClient;
let originalSupabaseFrom;

const createMockSupabaseChain = () => {
  const chain = {
    select: () => chain,
    insert: () => chain,
    upsert: () => chain,
    update: () => chain,
    delete: () => chain,
    eq: () => chain,
    neq: () => chain,
    in: () => chain,
    or: () => chain,
    order: () => chain,
    limit: () => chain,
    single: async () => ({ data: null, error: null }),
    maybeSingle: async () => ({ data: null, error: null }),
    then: (resolve, reject) => Promise.resolve({ data: [], error: null }).then(resolve, reject)
  };
  return chain;
};

const projectRoot = process.cwd();
const readProjectFile = (relPath) => fs.readFileSync(path.resolve(projectRoot, relPath), 'utf8');

describe('Menu Display Ordering & Customer Recently Ordered (Zero DB Log Ingestion)', () => {
  before(async () => {
    const sbMod = await import('../supabaseClient.js');
    supabaseClient = sbMod.supabase;
    if (supabaseClient && typeof supabaseClient.from === 'function') {
      originalSupabaseFrom = supabaseClient.from.bind(supabaseClient);
      supabaseClient.from = () => createMockSupabaseChain();
    }
    const mod = await import('../dataService.js');
    dataService = mod.dataService;
    normalizeSortOrder = mod.normalizeSortOrder;
    moveIdInOrderedList = mod.moveIdInOrderedList;
    applySubsetSlotOrder = mod.applySubsetSlotOrder;
  });

  after(() => {
    if (supabaseClient && originalSupabaseFrom) {
      supabaseClient.from = originalSupabaseFrom;
    }
  });

  afterEach(() => {
    store.clear();
    if (dataService) {
      dataService.dishesCache = null;
      dataService.categoriesCache = null;
      dataService._lastDishesEffectiveSig = null;
      dataService._reconciledDailyBatchKey = null;
    }
  });

  it('1. normalizeSortOrder validates positive integers 1+ and rejects 0, negative, empty, or NaN', () => {
    assert.equal(normalizeSortOrder(1), 1);
    assert.equal(normalizeSortOrder('2'), 2);
    assert.equal(normalizeSortOrder(5.9), 5);
    assert.equal(normalizeSortOrder(' 12 '), 12);
    assert.equal(normalizeSortOrder(null), null);
    assert.equal(normalizeSortOrder(undefined), null);
    assert.equal(normalizeSortOrder(''), null);
    assert.equal(normalizeSortOrder(0), null);
    assert.equal(normalizeSortOrder(-3), null);
    assert.equal(normalizeSortOrder('abc'), null);
  });

  it('2. _sortCategoriesList honors explicit sortOrder (#1, #2, #3...) and falls back to Combos first among unnumbered', () => {
    const categories = [
      { id: 'cat-biryani', name: 'Biryani', sortOrder: null },
      { id: 'cat-combos', name: 'Combos', isCombo: true, sortOrder: null },
      { id: 'cat-kebab', name: 'Kebab', sortOrder: 2 },
      { id: 'cat-starters', name: 'Starters', sortOrder: 1 },
      { id: 'cat-drinks', name: 'Drinks', sortOrder: null }
    ];

    const sorted = dataService._sortCategoriesList(categories);
    assert.deepEqual(
      sorted.map((c) => c.id),
      ['cat-starters', 'cat-kebab', 'cat-combos', 'cat-biryani', 'cat-drinks']
    );

    // Explicitly numbering Combos at #3 places it right after #1 and #2
    const comboAtThree = categories.map((c) => (c.id === 'cat-combos' ? { ...c, sortOrder: 3 } : c));
    const sortedWithCombo3 = dataService._sortCategoriesList(comboAtThree);
    assert.deepEqual(
      sortedWithCombo3.map((c) => c.id),
      ['cat-starters', 'cat-kebab', 'cat-combos', 'cat-biryani', 'cat-drinks']
    );
  });

  it('3. _sortDishesList places numbered sortOrder dishes at top of All Menu, keeping unnumbered combos ahead of regular dishes', () => {
    const dishes = [
      { id: 'dish-reg-a', name: 'Regular A', category: 'biryani', isCombo: false, sortOrder: null },
      { id: 'dish-combo-1', name: 'Combo Unnumbered', category: 'combos', isCombo: true, sortOrder: null },
      { id: 'dish-top-2', name: 'Featured Biryani #2', category: 'biryani', isCombo: false, sortOrder: 2 },
      { id: 'dish-top-1', name: 'Hero Kebab #1', category: 'kebab', isCombo: false, sortOrder: 1 }
    ];

    const sorted = dataService._sortDishesList(dishes);
    assert.deepEqual(
      sorted.map((d) => d.id),
      ['dish-top-1', 'dish-top-2', 'dish-combo-1', 'dish-reg-a']
    );
  });

  it('4. Category and dish sortOrder persistence helpers update local catalog cleanly', async () => {
    const cat = await dataService.addCategory({
      name: 'Chef Specials',
      emoji: '👑',
      sortOrder: 1
    });
    assert.equal(cat.sortOrder, 1);

    const updatedCat = await dataService.updateCategorySortOrder(cat.id, 3);
    assert.equal(updatedCat.sortOrder, 3);
    assert.equal(dataService.getCategories().find((c) => c.id === cat.id)?.sortOrder, 3);

    await dataService.updateCategorySortOrder(cat.id, null);
    assert.equal(dataService.getCategories().find((c) => c.id === cat.id)?.sortOrder, null);

    const dish = await dataService.addDish({
      name: 'Nawab Platter',
      price: 499,
      category: 'Chef Specials',
      sortOrder: 2
    });
    assert.equal(dish.sortOrder, 2);

    const updatedDish = await dataService.updateDish(dish.id, { sortOrder: 1 });
    assert.equal(updatedDish.sortOrder, 1);
    assert.equal(dataService.getDishById(dish.id)?.sortOrder, 1);
  });

  it('5. getRecentlyOrderedDishes strictly isolates customer orders, skips cancelled/pending_payment, deduplicates newest-first, and maps live catalog', async () => {
    const d1 = await dataService.addDish({ name: 'Hyderabadi Dum Biryani Test', price: 220, category: 'biryani', inStock: true });
    const d2 = await dataService.addDish({ name: 'Chicken Seekh Kebab Test', price: 180, category: 'kebab', inStock: false });
    const d3 = await dataService.addDish({ name: 'Deleted Special (Skip)', price: 150, category: 'biryani' });
    assert.ok(d1?.id && d2?.id && d3?.id);

    // Simulate updated price on live dish 1 after past order + remove d3 from catalog
    await dataService.updateDish(d1.id, { price: 240 });
    await dataService.deleteDish(d3.id);

    const orders = [
      {
        id: 'ORD-C1-OLD',
        userId: 'cust-1',
        customerEmail: 'a@example.com',
        customerPhone: '9876543210',
        status: 'delivered',
        createdAt: '2026-11-20T10:00:00Z',
        items: [
          { id: d1.id, name: d1.name, price: 199, qty: 1 },
          { id: d3.id, name: d3.name, price: 150, qty: 1 }
        ]
      },
      {
        id: 'ORD-C1-CANCELLED',
        userId: 'cust-1',
        status: 'cancelled',
        createdAt: '2026-11-25T12:00:00Z',
        items: [{ id: d2.id, name: d2.name, price: 180, qty: 2 }]
      },
      {
        id: 'ORD-C1-PENDING-PAY',
        userId: 'cust-1',
        status: 'pending_payment',
        createdAt: '2026-11-25T13:00:00Z',
        items: [{ id: d2.id, name: d2.name, price: 180, qty: 3 }]
      },
      {
        id: 'ORD-C1-NEWEST',
        userId: 'cust-1',
        customerEmail: 'a@example.com',
        customerPhone: '9876543210',
        status: 'cooking',
        createdAt: '2026-11-26T09:00:00Z',
        items: [
          { id: d2.id, name: d2.name, price: 180, qty: 2 },
          { id: d1.id, name: d1.name, price: 220, qty: 3 }
        ]
      },
      {
        id: 'ORD-OTHER-CUSTOMER',
        userId: 'cust-2',
        customerEmail: 'other@example.com',
        customerPhone: '9999999999',
        status: 'delivered',
        createdAt: '2026-11-26T11:00:00Z',
        items: [{ id: d1.id, name: d1.name, price: 99, qty: 5 }]
      }
    ];
    localStorage.setItem('quickbite_orders', JSON.stringify(orders));

    // Brand-new visitor gets 0 items (no cross-customer leak)
    const guestResult = dataService.getRecentlyOrderedDishes(null, '', '', 8);
    assert.equal(guestResult.length, 0);

    // cust-1 gets newest unique live dishes (ORD-C1-NEWEST order: Kebab then Biryani), live price 240, stock status preserved, deleted skipped
    const cust1Result = dataService.getRecentlyOrderedDishes('cust-1', 'a@example.com', '9876543210', 8);
    assert.deepEqual(cust1Result.map((d) => d.id), [d2.id, d1.id]);
    assert.equal(cust1Result[0].lastOrderedQty, 2);
    assert.equal(cust1Result[0].inStock, false);
    assert.equal(cust1Result[1].price, 240);
    assert.equal(cust1Result[1].lastOrderedQty, 3);
  });

  it('6. Dual-API parity and Migration 17 include sort_order and 42703 safe fallbacks', () => {
    const migSql = readProjectFile('supabase_migration_17_sort_order.sql');
    const rbSql = readProjectFile('supabase_rollback_17_sort_order.sql');
    const setupSql = readProjectFile('supabase_setup.sql');

    assert.match(migSql, /ALTER TABLE public\.categories ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT NULL/i);
    assert.match(migSql, /ALTER TABLE public\.dishes ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT NULL/i);
    assert.match(rbSql, /DROP COLUMN IF EXISTS sort_order/i);
    assert.match(setupSql, /public\.categories ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT NULL/i);
    assert.match(setupSql, /public\.dishes ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT NULL/i);

    for (const apiRel of ['api/admin-store.js', 'functions/api/admin-store.js']) {
      const apiSrc = readProjectFile(apiRel);
      assert.match(apiSrc, /ALLOWED_DISH_FIELDS\s*=\s*\[[\s\S]*?'sort_order'[\s\S]*?\];/, `${apiRel} whitelists dish sort_order`);
      assert.match(apiSrc, /ALLOWED_CATEGORY_FIELDS\s*=\s*\[[\s\S]*?'sort_order'[\s\S]*?\];/, `${apiRel} whitelists category sort_order`);
      assert.match(apiSrc, /delete (?:dish|updates|upsertPayload|catPayload|cleanUpdates)\.sort_order/, `${apiRel} handles 42703 missing sort_order fallback`);
      assert.match(apiSrc, /sb\.from\('categories'\)\.select\('\*'\)\.eq\('id', id\)/, `${apiRel} fetches existing category on 42703 empty cleanUpdates fallback`);
    }
  });

  it('7. Admin portal exposes category/dish sortOrder controls and All Items Order view without breaking menu area invariants', () => {
    const adminHtml = readProjectFile('admin.html');
    const adminJs = readProjectFile('admin.js');
    const adminCss = readProjectFile('admin.css');

    assert.match(adminHtml, /id="btn-admin-all-items-order"/);
    assert.match(adminHtml, /id="cat-sort-order-input"/);
    assert.match(adminHtml, /id="dish-sort-order-input"/);
    assert.match(adminCss, /\.cat-order-pill\b/);
    assert.match(adminCss, /\.dish-top-order-chip\b/);

    assert.match(adminJs, /normalizeSortOrder/);
    assert.match(adminJs, /updateCategory\(editId,\s*\{\s*name,\s*emoji,\s*image,\s*sortOrder\s*\}\)/);
    assert.match(adminJs, /showingAllItemsOrder/);
    assert.match(adminJs, /allPosMap\.get\(dish\.id\)/);
  });

  it('8. Storefront Recently Ordered renders in All view with zero extra Supabase queries and avoids recipe-card ID collisions', () => {
    const indexHtml = readProjectFile('index.html');
    const styleCss = readProjectFile('style.css');
    const mainJs = readProjectFile('main.js');
    const dataServiceJs = readProjectFile('dataService.js');

    assert.match(indexHtml, /id="recently-ordered-section"/);
    assert.match(indexHtml, /id="recently-ordered-track"/);
    assert.match(styleCss, /\.recently-ordered-track\s*\{/);
    assert.match(styleCss, /\[data-theme="dark"\]\s+\.recently-ordered-heading/);
    assert.match(styleCss, /\.recent-order-img:not\(\.img-is-ready\)/);
    assert.match(styleCss, /\.recent-order-img\.img-is-ready/);
    assert.match(styleCss, /\.recent-order-card-inner\.is-img-loading::after/);
    assert.match(styleCss, /\.recent-order-card\s+\.btn-glass-add\s*\{[\s\S]*?position:\s*static;/);
    assert.match(styleCss, /\.recent-order-card\s+\.dish-card-stepper\s*\{[\s\S]*?position:\s*static;/);
    assert.match(styleCss, /\.recent-order-card\.is-out-of-stock\s+\.dish-card-stepper/);

    assert.match(mainJs, /function renderRecentlyOrderedSection\(/);
    assert.match(mainJs, /function syncRecentlyOrderedDealUI\(/);
    assert.match(mainJs, /img\._skeletonHandlers/);
    assert.match(mainJs, /img\.closest\('\.recent-order-card-inner'\)/);
    assert.match(mainJs, /\.recent-order-img/);
    assert.match(mainJs, /querySelectorAll\('\.recipe-card,\s*\.recent-order-card'\)/);
    assert.match(mainJs, /closest\('\.recipe-card,\s*\.recent-order-card'\)/);

    // Ensure renderRecentlyOrderedSection NEVER triggers a Supabase sync / extra DB log ingestion
    const fnMatch = mainJs.match(/function renderRecentlyOrderedSection\([^)]*\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(fnMatch, 'renderRecentlyOrderedSection function body found');
    assert.doesNotMatch(fnMatch[0], /syncCustomerOrdersFromSupabase|from\(['"]orders['"]\)|fetch\(/);

    // Ensure getRecentlyOrderedDishes in dataService also stays purely synchronous/local
    const dsFnMatch = dataServiceJs.match(/getRecentlyOrderedDishes\([^)]*\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(dsFnMatch, 'getRecentlyOrderedDishes method body found');
    assert.doesNotMatch(dsFnMatch[0], /supabase|fetch\(/);
  });

  it('9. main.js declares selectedAddressId before getCurrentUserPhone() and filterDishes("all") to prevent startup TDZ freeze', () => {
    const mainJs = readProjectFile('main.js');
    const declMatches = [...mainJs.matchAll(/\b(?:let|const)\s+selectedAddressId\b/g)];
    assert.equal(declMatches.length, 1, 'main.js must declare selectedAddressId exactly once inside initStorefrontApp');

    const declIdx = declMatches[0].index;
    const phoneFnIdx = mainJs.indexOf('function getCurrentUserPhone(');
    const filterAllIdx = mainJs.indexOf("filterDishes('all');");
    const recentFnIdx = mainJs.indexOf('function renderRecentlyOrderedSection(');

    assert.ok(declIdx !== -1 && phoneFnIdx !== -1 && filterAllIdx !== -1 && recentFnIdx !== -1);
    assert.ok(declIdx < phoneFnIdx, 'selectedAddressId must be initialized before getCurrentUserPhone()');
    assert.ok(declIdx < filterAllIdx, 'selectedAddressId must be initialized before synchronous filterDishes("all") startup call');
  });

  it('10. Recently Ordered stays strictly hidden for guests/logged-out devices even with cached my_order_ids, tracking tokens, or staff orders', async () => {
    const d1 = await dataService.addDish({ name: 'Guest Leak Guard Biryani', price: 220, category: 'biryani', inStock: true });
    const d2 = await dataService.addDish({ name: 'Account Isolated Kebab', price: 180, category: 'kebab', inStock: true });
    assert.ok(d1?.id && d2?.id);

    const orders = [
      {
        id: 'ORD-CUST1',
        userId: 'cust-1',
        customerEmail: 'a@example.com',
        customerPhone: '9876543210',
        status: 'delivered',
        createdAt: '2026-11-26T10:00:00Z',
        items: [{ id: d1.id, name: d1.name, price: 220, qty: 2 }]
      },
      {
        id: 'ORD-DEVICE-LEFTOVER',
        userId: null,
        customerEmail: '',
        customerPhone: '8888888888',
        status: 'delivered',
        createdAt: '2026-11-26T11:00:00Z',
        items: [{ id: d2.id, name: d2.name, price: 180, qty: 1 }]
      }
    ];
    localStorage.setItem('quickbite_orders', JSON.stringify(orders));
    localStorage.setItem('quickbite_my_order_ids', JSON.stringify(['ORD-CUST1', 'ORD-DEVICE-LEFTOVER']));
    localStorage.setItem('quickbite_tracking_tokens', JSON.stringify({ 'ORD-CUST1': 'tok-1', 'ORD-DEVICE-LEFTOVER': 'tok-2' }));
    dataService.ordersCache = null;

    // 1. Logged-out / Guest visitor gets 0 items even when my_order_ids, tracking tokens, and a phone number exist
    assert.deepEqual(dataService.getRecentlyOrderedDishes(null, '', '', 8), []);
    assert.deepEqual(dataService.getRecentlyOrderedDishes(null, '', '9876543210', 8), []);
    assert.deepEqual(dataService.getRecentlyOrderedDishes(null, '', '8888888888', 8), []);

    // 2. Different logged-in account (cust-2) never inherits cust-1 or unowned device-leftover orders from my_order_ids
    assert.deepEqual(dataService.getRecentlyOrderedDishes('cust-2', 'other@example.com', '9876543210', 8), []);

    // 3. Logged-in cust-1 sees ONLY cust-1 orders (never unowned device-leftover order with a different phone)
    const cust1Dishes = dataService.getRecentlyOrderedDishes('cust-1', 'a@example.com', '9876543210', 8);
    assert.deepEqual(cust1Dishes.map(d => d.id), [d1.id]);

    // 4. main.js renderRecentlyOrderedSection explicitly gates on logged-in currentUser before calling getRecentlyOrderedDishes
    const mainJs = readProjectFile('main.js');
    const fnMatch = mainJs.match(/function renderRecentlyOrderedSection\([^)]*\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(fnMatch, 'renderRecentlyOrderedSection function body found');
    const loginGuardIdx = fnMatch[0].indexOf('if (!isLoggedInUser)');
    const fetchDishesIdx = fnMatch[0].indexOf('getRecentlyOrderedDishes(');
    assert.ok(loginGuardIdx !== -1 && fetchDishesIdx !== -1 && loginGuardIdx < fetchDishesIdx, 'renderRecentlyOrderedSection must hide & exit when user is not logged in');
  });

  it('11. moveIdInOrderedList settles moved item at target slot and pushes intervening items one number higher', () => {
    const ids = ['cat-1', 'cat-2', 'cat-3', 'cat-4', 'cat-5'];
    // Move #5 onto #2 -> old #2, #3, #4 shift to #3, #4, #5
    assert.deepEqual(moveIdInOrderedList(ids, 'cat-5', 2), ['cat-1', 'cat-5', 'cat-2', 'cat-3', 'cat-4']);
    // Move #2 down to #4 -> old #3, #4 shift to #2, #3
    assert.deepEqual(moveIdInOrderedList(ids, 'cat-2', 4), ['cat-1', 'cat-3', 'cat-4', 'cat-2', 'cat-5']);
    // Clamp out-of-range positions cleanly
    assert.deepEqual(moveIdInOrderedList(ids, 'cat-4', 0), ['cat-4', 'cat-1', 'cat-2', 'cat-3', 'cat-5']);
    assert.deepEqual(moveIdInOrderedList(ids, 'cat-1', 99), ['cat-2', 'cat-3', 'cat-4', 'cat-5', 'cat-1']);
  });

  it('12. applySubsetSlotOrder reorders dishes within a category into exact global slots while keeping Combos/other categories intact', () => {
    const allDishes = [
      { id: 'combo-1', name: 'Combo 1', category: 'combos', sortOrder: null },
      { id: 'biryani-1', name: 'Biryani 1', category: 'biryani', sortOrder: null },
      { id: 'kebab-1', name: 'Kebab 1', category: 'kebab', sortOrder: null },
      { id: 'biryani-2', name: 'Biryani 2', category: 'biryani', sortOrder: null },
      { id: 'biryani-3', name: 'Biryani 3', category: 'biryani', sortOrder: null }
    ];

    // Grab biryani-3 (#3 in Biryani) and place at #1 in Biryani -> [biryani-3, biryani-1, biryani-2]
    const nextBiryaniIds = moveIdInOrderedList(['biryani-1', 'biryani-2', 'biryani-3'], 'biryani-3', 1);
    const reordered = applySubsetSlotOrder(allDishes, nextBiryaniIds);

    assert.deepEqual(
      reordered.map(d => [d.id, d.sortOrder]),
      [
        ['combo-1', 1],
        ['biryani-3', 2],
        ['kebab-1', 3],
        ['biryani-1', 4],
        ['biryani-2', 5]
      ]
    );
  });

  it('13. reorderCategories, placeCategoryAtPosition, reorderDishes, and placeDishAtPosition persist order and roll back on server error', async () => {
    const initialCats = [
      { id: 'cat-combos', name: 'Combos', slug: 'combos', isCombo: true, sortOrder: null },
      { id: 'cat-biryani', name: 'Biryani', slug: 'biryani', sortOrder: null },
      { id: 'cat-kebab', name: 'Kebab', slug: 'kebab', sortOrder: null },
      { id: 'cat-drinks', name: 'Drinks', slug: 'drinks', sortOrder: null }
    ];
    localStorage.setItem('quickbite_categories', JSON.stringify(initialCats));

    const initialDishes = [
      { id: 'd-combo', name: 'Combo Meal', category: 'combos', isCombo: true, sortOrder: null },
      { id: 'd-b1', name: 'Veg Biryani', category: 'biryani', sortOrder: null },
      { id: 'd-b2', name: 'Chicken Biryani', category: 'biryani', sortOrder: null },
      { id: 'd-b3', name: 'Mutton Biryani', category: 'biryani', sortOrder: null }
    ];
    localStorage.setItem('quickbite_dishes', JSON.stringify(initialDishes));
    dataService.dishesCache = null;

    // Place 'cat-drinks' (#4) onto #2 -> pushes Biryani to #3 and Kebab to #4
    await dataService.placeCategoryAtPosition('cat-drinks', 2);
    assert.deepEqual(
      dataService.getCategories().map(c => [c.id, c.sortOrder]),
      [
        ['cat-combos', 1],
        ['cat-drinks', 2],
        ['cat-biryani', 3],
        ['cat-kebab', 4]
      ]
    );

    // Place 'd-b3' at #1 inside Biryani subset -> keeps Combo Meal at #1 globally, Biryani order becomes d-b3, d-b1, d-b2
    await dataService.placeDishAtPosition('d-b3', 1, ['d-b1', 'd-b2', 'd-b3']);
    assert.deepEqual(
      dataService.getDishes().map(d => [d.id, d.sortOrder]),
      [
        ['d-combo', 1],
        ['d-b3', 2],
        ['d-b1', 3],
        ['d-b2', 4]
      ]
    );

    // Verify rollback when staff-authorized batch save fails
    const origIsStaff = dataService.isStaffAuthorized;
    const origAdminAction = dataService._adminStoreAction;
    const hasWindow = typeof globalThis.window !== 'undefined';
    const prevWindow = globalThis.window;
    if (!hasWindow) globalThis.window = { dispatchEvent: () => {} };
    try {
      dataService.isStaffAuthorized = () => true;
      dataService._adminStoreAction = async () => { throw new Error('Simulated cloud outage'); };
      await assert.rejects(
        () => dataService.placeCategoryAtPosition('cat-kebab', 1),
        /Simulated cloud outage/
      );
      assert.deepEqual(
        dataService.getCategories().map(c => c.id),
        ['cat-combos', 'cat-drinks', 'cat-biryani', 'cat-kebab'],
        'Failed reorderCategories must cleanly roll back local catalog order'
      );

      await assert.rejects(
        () => dataService.placeDishAtPosition('d-b2', 1),
        /Simulated cloud outage/
      );
      assert.deepEqual(
        dataService.getDishes().map(d => d.id),
        ['d-combo', 'd-b3', 'd-b1', 'd-b2'],
        'Failed reorderDishes must cleanly roll back local dish order'
      );
    } finally {
      if (hasWindow) globalThis.window = prevWindow;
      else delete globalThis.window;
      dataService.isStaffAuthorized = origIsStaff;
      dataService._adminStoreAction = origAdminAction;
    }
  });

  it('14. Dual-API parity: reorder_categories & reorder_dishes enforce RBAC and execute 2-query batch upsert with 42703 guard', async () => {
    const [{ default: nodeHandler }, { onRequest: cfHandler }, authMod] = await Promise.all([
      import('../api/admin-store.js'),
      import('../functions/api/admin-store.js'),
      import('../api/_auth.js')
    ]);

    const prevSecret = process.env.SESSION_SECRET;
    const prevSbUrl = process.env.SUPABASE_URL;
    const prevSrvKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevFetch = globalThis.fetch;

    process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_secure_key!';
    const adminToken = authMod.createAdminToken('admin');
    const riderToken = authMod.createAdminToken('rider', { riderPin: '2233' });
    const cornerToken = authMod.createAdminToken('corner', { cornerId: 'c1' });
    const mockEnv = {
      SESSION_SECRET: process.env.SESSION_SECRET,
      SUPABASE_URL: 'https://mock-project.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role-key'
    };

    const runNode = async (token, body) => {
      const req = { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body };
      const res = {
        statusCode: 200,
        headers: {},
        payload: null,
        setHeader(k, v) { this.headers[k] = v; },
        status(code) { this.statusCode = code; return this; },
        json(data) { this.payload = data; return this; },
        end() { return this; }
      };
      await nodeHandler(req, res);
      return { status: res.statusCode, data: res.payload };
    };
    const runCf = async (token, body) => {
      const resp = await cfHandler({
        request: new Request('http://localhost/api/admin-store', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify(body)
        }),
        env: mockEnv
      });
      return { status: resp.status, data: await resp.json() };
    };

    try {
      // 1. RBAC rejection for unauthenticated, rider, and corner tokens
      delete process.env.SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;

      for (const act of ['reorder_categories', 'reorder_dishes']) {
        const unauthN = await runNode(null, { action: act, items: [{ id: 'x', sort_order: 1 }] });
        const unauthC = await runCf(null, { action: act, items: [{ id: 'x', sort_order: 1 }] });
        assert.equal(unauthN.status, 401);
        assert.equal(unauthC.status, 401);

        const riderN = await runNode(riderToken, { action: act, items: [{ id: 'x', sort_order: 1 }] });
        const riderC = await runCf(riderToken, { action: act, items: [{ id: 'x', sort_order: 1 }] });
        assert.equal(riderN.status, 401);
        assert.equal(riderC.status, 401);

        const cornerN = await runNode(cornerToken, { action: act, items: [{ id: 'x', sort_order: 1 }] });
        const cornerC = await runCf(cornerToken, { action: act, items: [{ id: 'x', sort_order: 1 }] });
        assert.equal(cornerN.status, 403);
        assert.equal(cornerC.status, 403);
      }

      // 2. Live Supabase batch path (1 SELECT + 1 UPSERT = 2 calls regardless of batch size)
      process.env.SUPABASE_URL = mockEnv.SUPABASE_URL;
      process.env.SUPABASE_SERVICE_ROLE_KEY = mockEnv.SUPABASE_SERVICE_ROLE_KEY;
      let capturedUpsertBody = null;
      const calls = [];

      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        const m = String(init.method || 'GET').toUpperCase();
        calls.push(`${m} ${u.split('?')[0].split('/').slice(-1)[0]}`);
        if (m === 'GET' && u.includes('/categories')) {
          return new Response(JSON.stringify([
            { id: 'cat-1', name: 'Combos', emoji: '🍱', slug: 'combos' },
            { id: 'cat-2', name: 'Biryani', emoji: '🍛', slug: 'biryani' }
          ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (m === 'POST' && u.includes('/categories')) {
          capturedUpsertBody = JSON.parse(init.body);
          return new Response(JSON.stringify([
            { id: 'cat-1', sort_order: 2 },
            { id: 'cat-2', sort_order: 1 }
          ]), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        if (m === 'GET' && u.includes('/dishes')) {
          return new Response(JSON.stringify([
            { id: 'd-1', name: 'Dish 1', category: 'biryani', price: 199, image: '/a.jpg' },
            { id: 'd-2', name: 'Dish 2', category: 'biryani', price: 249, image: '/b.jpg' }
          ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (m === 'POST' && u.includes('/dishes')) {
          capturedUpsertBody = JSON.parse(init.body);
          return new Response(JSON.stringify([
            { id: 'd-1', sort_order: 2 },
            { id: 'd-2', sort_order: 1 }
          ]), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error(`Unexpected Supabase call: ${m} ${u}`);
      };

      for (const runner of [runNode, runCf]) {
        calls.length = 0;
        const catRes = await runner(adminToken, {
          action: 'reorder_categories',
          items: [{ id: 'cat-2', sort_order: 1 }, { id: 'cat-1', sort_order: 2 }]
        });
        assert.equal(catRes.status, 200);
        assert.equal(catRes.data?.updatedCount, 2);
        assert.deepEqual(calls, ['GET categories', 'POST categories']);
        assert.equal(capturedUpsertBody.find(r => r.id === 'cat-2')?.sort_order, 1);
        assert.equal(capturedUpsertBody.find(r => r.id === 'cat-1')?.sort_order, 2);

        calls.length = 0;
        const dishRes = await runner(adminToken, {
          action: 'reorder_dishes',
          items: [{ id: 'd-2', sort_order: 1 }, { id: 'd-1', sort_order: 2 }]
        });
        assert.equal(dishRes.status, 200);
        assert.equal(dishRes.data?.updatedCount, 2);
        assert.deepEqual(calls, ['GET dishes', 'POST dishes']);
        assert.equal(capturedUpsertBody.find(r => r.id === 'd-2')?.sort_order, 1);
      }

      // 3. 42703 missing sort_order column returns clean 400 guidance on both Node and Cloudflare
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        const m = String(init.method || 'GET').toUpperCase();
        if (m === 'GET' && u.includes('/categories')) {
          return new Response(JSON.stringify([{ id: 'cat-1', name: 'Combos', emoji: '🍱', slug: 'combos' }]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (m === 'POST' && u.includes('/categories')) {
          return new Response(JSON.stringify({ code: '42703', message: 'column categories.sort_order does not exist' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error(`Unexpected call: ${m} ${u}`);
      };
      for (const runner of [runNode, runCf]) {
        const missingColRes = await runner(adminToken, {
          action: 'reorder_categories',
          items: [{ id: 'cat-1', sort_order: 1 }]
        });
        assert.equal(missingColRes.status, 400);
        assert.match(String(missingColRes.data?.error || ''), /Migration 17/i);
      }
    } finally {
      globalThis.fetch = prevFetch;
      if (prevSecret !== undefined) process.env.SESSION_SECRET = prevSecret; else delete process.env.SESSION_SECRET;
      if (prevSbUrl !== undefined) process.env.SUPABASE_URL = prevSbUrl; else delete process.env.SUPABASE_URL;
      if (prevSrvKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevSrvKey; else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    }
  });

  it('15. Admin portal exposes Grab & Place drag handles, Reorder toggles, and Quick-Place modal for categories and dishes', () => {
    const adminHtml = readProjectFile('admin.html');
    const adminJs = readProjectFile('admin.js');
    const adminCss = readProjectFile('admin.css');

    assert.match(adminHtml, /id="btn-reorder-categories-toggle"/);
    assert.match(adminHtml, /id="btn-reorder-cat-dishes-toggle"/);
    assert.match(adminHtml, /id="btn-reorder-global-dishes-toggle"/);
    assert.match(adminHtml, /id="btn-reorder-corner-dishes-toggle"/);
    assert.match(adminHtml, /id="modal-quick-place-backdrop"/);
    assert.match(adminHtml, /id="quick-place-grid"/);

    assert.match(adminJs, /function attachGridDragReorder\(/);
    assert.match(adminJs, /function openQuickPlaceModal\(/);
    assert.match(adminJs, /dataService\.reorderCategories\(/);
    assert.match(adminJs, /dataService\.reorderDishes\(/);
    assert.match(adminJs, /drag-reorder-handle/);

    assert.match(adminCss, /\.drag-reorder-handle\s*\{[\s\S]*?touch-action:\s*none;/);
    assert.match(adminCss, /\.reorder-drag-ghost\s*\{/);
    assert.match(adminCss, /\.is-drag-placeholder\s*\{/);
    assert.match(adminCss, /\.quick-place-numbers-grid\s*\{/);
  });

  it('16. Service Worker and portal auto-update monitor prevent stale pre-deploy Admin/Customer UI caching', () => {
    const swJs = readProjectFile('public/sw.js');
    const notifJs = readProjectFile('notificationService.js');

    const cacheMatch = swJs.match(/const CACHE_NAME\s*=\s*['"]crispy-pwa-v(\d+)['"]/);
    assert.ok(cacheMatch && Number(cacheMatch[1]) >= 31, 'sw.js CACHE_NAME must be bumped to >= v31');
    assert.match(swJs, /url\.pathname === '\/sw\.js'/);
    assert.match(swJs, /url\.pathname === '\/version\.json'/);
    assert.doesNotMatch(
      swJs,
      /mode === 'navigate'[\s\S]{0,160}fetch\(event\.request,\s*\{/,
      'sw.js must pass raw event.request on navigate (non-empty RequestInit throws TypeError in Fetch spec)'
    );

    assert.match(notifJs, /const PORTAL_BUILD_ID\s*=\s*typeof __APP_BUILD_ID__ !== 'undefined'/);
    assert.match(notifJs, /export async function checkPortalWebsiteUpdate\(/);
    assert.match(notifJs, /export function initAppAutoUpdateMonitor\(/);
    assert.match(notifJs, /fetch\(`\/version\.json\?_cb=\$\{now\}`/);
    assert.match(notifJs, /function isPortalUnsafeToAutoReload\(/);
    assert.match(notifJs, /is-grid-reordering/);
    assert.match(notifJs, /\.admin-modal-backdrop\.open/);
    assert.match(notifJs, /quickbite_portal_reloaded_build/);
    assert.match(notifJs, /k !== 'savera-map-tiles-v1'/);
    assert.match(notifJs, /path\.includes\('delivery'\)/);
  });

  it('17. Admin Menu strictly isolates Main Kitchen categories/dishes from Corner menus (Corners stay inside Corners tab)', () => {
    const adminJs = readProjectFile('admin.js');

    assert.match(adminJs, /function isCornerOwnedCategory\(cat\)/);
    assert.match(adminJs, /function getMainMenuCategories\(categoriesList\)/);
    assert.match(adminJs, /function isCornerOwnedDish\(dish,\s*cornerCatKeys/);
    assert.match(adminJs, /function getMainMenuDishes\(dishesList,\s*categoriesList\)/);

    const sliceFn = (sig, len = 600) => {
      const idx = adminJs.indexOf(sig);
      assert.ok(idx >= 0, `Missing ${sig}`);
      return adminJs.slice(idx, idx + len);
    };

    // renderCategories, renderCategoryDishes, renderGlobalDishes, syncOutOfStockBadgeCount & updateCategoryDropdowns must scope out corner menus
    assert.match(sliceFn('function syncOutOfStockBadgeCount('), /getMainMenuDishes\(/);
    assert.match(sliceFn('function renderCategories()'), /getMainMenuCategories\(/);
    assert.match(sliceFn('function renderCategoryDishes()', 800), /isCornerOwnedCategory\(cat\)[\s\S]*getMainMenuDishes\(/);
    assert.match(sliceFn('function renderGlobalDishes()'), /getMainMenuDishes\(/);
    assert.match(adminJs, /function updateCategoryDropdowns\(categories,\s*cornerIdFilter = ''\)/);
    assert.match(sliceFn('function openAddComboModal('), /getMainMenuCategories\(categories\)/);
  });
});
