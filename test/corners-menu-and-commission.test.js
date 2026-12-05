import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createAdminToken as createNodeAdminToken } from '../api/_auth.js';
import { createAdminToken as createCfAdminToken } from '../functions/api/_auth.js';
import nodeAdminStoreHandler from '../api/admin-store.js';
import { onRequest as cfAdminStoreHandler } from '../functions/api/admin-store.js';
import nodeOrderActionHandler from '../api/order-action.js';
import { onRequest as cfOrderActionHandler } from '../functions/api/order-action.js';
import { dataService } from '../dataService.js';

function readProjectFile(relPath) {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

function createMockReqRes({ method = 'POST', url = '/api/test', headers = {}, body = null, query = {} } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};

  const req = {
    method,
    url,
    headers: { ...headers },
    body,
    query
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

function createCfContext({ url = 'https://saveraparadise.foodbliz.in/api/test', method = 'POST', headers = {}, body = null } = {}) {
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

test('Corner Menu Management UI & Side-by-Side Main Price + Commission Inputs exist in Admin Portal', () => {
  const adminHtml = readProjectFile('admin.html');
  const adminJs = readProjectFile('admin.js');
  const adminCss = readProjectFile('admin.css');

  // Kitchen -> Corners tab includes Corner Menu Management Panel
  assert.match(adminHtml, /id="corners-overview-panel"/);
  assert.match(adminHtml, /id="corner-menu-panel"/);
  assert.match(adminHtml, /id="btn-back-to-corners"/);
  assert.match(adminHtml, /id="btn-corner-add-cat"/);
  assert.match(adminHtml, /id="btn-corner-add-combo"/);
  assert.match(adminHtml, /id="btn-corner-add-dish"/);
  assert.match(adminHtml, /id="btn-corner-empty-add-dish"/);
  assert.match(adminHtml, /id="corner-menu-categories-list"/);
  assert.match(adminHtml, /id="corner-dishes-grid"/);

  // Dish modal pairs Main Price and Commission side-by-side with live Customer Price summary
  assert.match(adminHtml, /id="dish-two-price-row"/);
  assert.match(adminHtml, /id="dish-corner-price-input"/);
  assert.match(adminHtml, /id="dish-owner-markup-input"/);
  assert.match(adminHtml, /id="dish-two-price-summary"/);
  assert.match(adminHtml, /id="dish-summary-customer-price"/);
  assert.match(adminHtml, /id="dish-summary-corner-price"/);
  assert.match(adminHtml, /id="dish-summary-commission"/);

  // admin.js wires corner card Menu button, panel navigation, and category->corner inheritance
  assert.match(adminJs, /btn-manage-corner-menu/);
  assert.match(adminJs, /function openCornerMenuDetail/);
  assert.match(adminJs, /function renderCornerMenuPanel/);
  assert.match(adminJs, /updateDishTwoPriceSummary/);
  assert.match(adminJs, /dish-price-breakdown-chip/);

  // admin.css defines styles for corner menu categories & breakdown chip
  assert.match(adminCss, /\.corner-menu-categories-box/);
  assert.match(adminCss, /\.dish-price-breakdown-chip/);
});

test('dataService calculates Customer (Main + Commission) vs Corner (Main only) cleanly in preview & cache', () => {
  const prevCorners = dataService.getCorners();
  const prevDishes = dataService.getDishes();
  const prevPricing = dataService.getCornerPricing();

  try {
    dataService.saveCornersCache([
      {
        id: 'snack-corner',
        name: 'Snack Corner',
        cornerType: 'outside',
        isEnabledByKitchen: true,
        isOpenByCorner: true,
        couponBearerMode: 'savera'
      }
    ]);

    dataService.saveCornerPricingCache([
      { dish_id: 'dish-snack-1', corner_id: 'snack-corner', corner_price: 80, owner_markup: 20 }
    ]);

    dataService.saveDishes([
      {
        id: 'dish-snack-1',
        name: 'Masala Fries',
        category: 'snacks',
        cornerId: 'snack-corner',
        price: 100
      }
    ]);

    const preview = dataService.calculateCartCheckoutPreview({
      items: [{ id: 'dish-snack-1', name: 'Masala Fries', quantity: 2, price: 100 }]
    });

    assert.strictEqual(preview.subtotal, 200, 'Customer pays Main Price + Commission (2 x 100)');
    assert.strictEqual(preview.cornerAccounting['snack-corner'].customerSales, 200);
    assert.strictEqual(preview.cornerAccounting['snack-corner'].cornerBaseTotal, 160, 'Corner calculation uses Main Price only (2 x 80)');
    assert.strictEqual(preview.cornerAccounting['snack-corner'].ownerMarkupTotal, 40, 'Commission tracked separately (2 x 20)');
    assert.strictEqual(preview.cornerAccounting['snack-corner'].netCornerShare, 160);

    // Sync helper updates cornerPricingCache when dish pricing changes or clears
    dataService._syncDishCornerPricingCache({
      id: 'dish-snack-2',
      cornerId: 'snack-corner',
      cornerPrice: 150,
      ownerMarkup: 30,
      price: 180
    });
    const updatedPricing = dataService.getCornerPricing().find(p => p.dish_id === 'dish-snack-2');
    assert.ok(updatedPricing);
    assert.strictEqual(updatedPricing.corner_price, 150);
    assert.strictEqual(updatedPricing.owner_markup, 30);

    dataService._syncDishCornerPricingCache({ id: 'dish-snack-2', cornerId: null }, true);
    assert.strictEqual(dataService.getCornerPricing().some(p => p.dish_id === 'dish-snack-2'), false);
  } finally {
    dataService.saveCornersCache(prevCorners);
    dataService.saveDishes(prevDishes);
    dataService.saveCornerPricingCache(prevPricing);
  }
});

test('Dual-API admin-store & corner_poll enforce Main Price + Commission on save and strip Commission when Corner gets order', async () => {
  const adminToken = createNodeAdminToken(undefined, 'admin');
  const cfAdminToken = createCfAdminToken(undefined, 'admin');
  const cornerToken = createNodeAdminToken(undefined, 'corner', { cornerId: 'fast-food' });
  const cfCornerToken = createCfAdminToken(undefined, 'corner', {}, { cornerId: 'fast-food' });

  const dishBody = {
    action: 'add_dish',
    dish: {
      id: 'item-corner-test-1',
      name: 'Corner Paneer Roll',
      category: 'rolls',
      corner_id: 'fast-food',
      corner_price: 90,
      owner_markup: 25,
      price: 115
    }
  };

  const { req: addReq, res: addRes } = createMockReqRes({
    headers: { authorization: `Bearer ${adminToken}` },
    body: dishBody
  });
  await nodeAdminStoreHandler(addReq, addRes);
  assert.strictEqual(addRes.statusCode, 200);
  assert.strictEqual(addRes.data.data[0].price, 115);
  assert.strictEqual(addRes.data.data[0].corner_price, 90);
  assert.strictEqual(addRes.data.data[0].owner_markup, 25);

  const cfAddRes = await cfAdminStoreHandler(createCfContext({
    headers: { authorization: `Bearer ${cfAdminToken}` },
    body: dishBody
  }));
  assert.strictEqual(cfAddRes.status, 200);
  const cfAddJson = await cfAddRes.json();
  assert.strictEqual(cfAddJson.data[0].price, 115);
  assert.strictEqual(cfAddJson.data[0].corner_price, 90);
  assert.strictEqual(cfAddJson.data[0].owner_markup, 25);

  // Corner receives order via corner_poll: even if order item lacked inline cornerPrice,
  // pricing lookup returns Main Price (90) to Corner, never Customer Price (115).
  const pollOrders = [
    {
      id: '#QB-9911',
      status: 'pending',
      order_scope: 'outside_only',
      corner_statuses: { 'fast-food': { status: 'pending', cornerId: 'fast-food' } },
      items: [
        { id: 'item-corner-test-1', name: 'Corner Paneer Roll', cornerId: 'fast-food', quantity: 2, price: 115 }
      ],
      total: '₹230',
      created_at: Date.now()
    }
  ];
  const pollPricing = [
    { dish_id: 'item-corner-test-1', corner_id: 'fast-food', corner_price: 90, owner_markup: 25 }
  ];

  const { req: pollReq, res: pollRes } = createMockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${cornerToken}` },
    body: { action: 'corner_poll', simulateOrders: pollOrders, simulatePricing: pollPricing }
  });
  await nodeOrderActionHandler(pollReq, pollRes);
  assert.strictEqual(pollRes.statusCode, 200);
  assert.strictEqual(pollRes.data.length, 1);
  assert.strictEqual(pollRes.data[0].items[0].price, 90);
  assert.strictEqual(pollRes.data[0].items[0].cornerPrice, 90);
  assert.strictEqual(pollRes.data[0].items[0].total, 180);
  assert.strictEqual(pollRes.data[0].corner_subtotal, 180);
  assert.strictEqual(pollRes.data[0].total, '₹180');
  assert.strictEqual(pollRes.data[0].items[0].ownerMarkup, undefined);

  const cfPollRes = await cfOrderActionHandler(createCfContext({
    headers: { authorization: `Bearer ${cfCornerToken}` },
    body: { action: 'corner_poll', simulateOrders: pollOrders, simulatePricing: pollPricing }
  }));
  assert.strictEqual(cfPollRes.status, 200);
  const cfPollJson = await cfPollRes.json();
  assert.strictEqual(cfPollJson.length, 1);
  assert.strictEqual(cfPollJson[0].items[0].price, 90);
  assert.strictEqual(cfPollJson[0].corner_subtotal, 180);
  assert.strictEqual(cfPollJson[0].total, '₹180');
});

test('Corner/category image compression preserves alpha transparency and avoids black borders', () => {
  const adminJs = readProjectFile('admin.js');
  const compressStart = adminJs.indexOf('function compressImageFile(file');
  const compressEnd = adminJs.indexOf('dishFileUpload.addEventListener');
  assert.ok(compressStart !== -1 && compressEnd > compressStart, 'compressImageFile block must exist in admin.js');
  const compressBlock = adminJs.slice(compressStart, compressEnd);

  assert.match(compressBlock, /ctx\.clearRect\(0,\s*0,\s*width,\s*height\)/, 'Must clear canvas alpha before drawing');
  assert.match(compressBlock, /ctx\.getImageData\(0,\s*0,\s*width,\s*height\)\.data/, 'Must inspect pixel alpha channel');
  assert.match(compressBlock, /if\s*\(hasAlpha\)\s*\{[\s\S]*?toDataURL\('image\/png'\)/, 'Transparent PNG/WebP must export as image/png instead of flattening to black JPEG');
  assert.match(compressBlock, /toDataURL\('image\/webp'/, 'Large transparent images should support alpha-preserving WebP fallback');
  assert.match(compressBlock, /toDataURL\('image\/jpeg',\s*quality\)/, 'Opaque photos continue compact JPEG compression');
});

test('Storefront category images render full-round for opaque photos while preserving transparent cutouts', () => {
  const mainJs = readProjectFile('main.js');
  const styleCss = readProjectFile('style.css');

  const helperMatch = mainJs.match(/function isRoundPhotoCategoryUrl\(url\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(helperMatch, 'isRoundPhotoCategoryUrl helper must exist in main.js');
  const isRoundPhotoCategoryUrl = new Function(`${helperMatch[0]}; return isRoundPhotoCategoryUrl;`)();

  // Transparent cutouts stay uncaged (false)
  assert.strictEqual(isRoundPhotoCategoryUrl('/api/r2-image?key=categories%2FGemini_Generated_Image_bm077mbm077mbm07-removebg-preview.png'), false);
  assert.strictEqual(isRoundPhotoCategoryUrl('/api/r2-image?key=categories%2Fice-cream-cutout.webp'), false);
  assert.strictEqual(isRoundPhotoCategoryUrl('data:image/png;base64,iVBORw0KGgo='), false);
  assert.strictEqual(isRoundPhotoCategoryUrl('/savera-logo.png'), false);

  // Opaque JPEG/external photos render full round (true)
  assert.strictEqual(isRoundPhotoCategoryUrl('/api/r2-image?key=categories%2Fcategory_1796278740916_Ice_cream.jpeg'), true);
  assert.strictEqual(isRoundPhotoCategoryUrl('data:image/jpeg;base64,/9j/4AAQ='), true);
  assert.strictEqual(isRoundPhotoCategoryUrl('https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?w=500'), true);

  assert.match(mainJs, /cuisine-circle-img\$\{roundClass\}/, 'syncStorefrontCategories must apply is-round-photo class');
  assert.match(mainJs, /cat-viewall-img\$\{viewRoundClass\}/, 'renderCategoryViewAllList must apply is-round-photo class');
  assert.match(styleCss, /\.cuisine-circle-img\.is-round-photo\s*\{[^}]*border-radius:\s*50%\s*!important;[^}]*object-fit:\s*cover\s*!important;/s);
  assert.match(styleCss, /\.cat-viewall-img\.is-round-photo\s*\{[^}]*border-radius:\s*50%;[^}]*object-fit:\s*cover;/s);
});
